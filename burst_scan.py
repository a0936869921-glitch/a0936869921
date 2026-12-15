#!/usr/bin/env python3
"""
單沖量能即時回報 — 1 分鐘 / 5 分鐘爆量掃描與排行
- 範圍：全市場上市+上櫃 4 碼普通股（排除 ETF/ETN/權證/TDR），約 1,983 檔，
  股票清單沿用 volume_surge_baseline.json（每日自動更新）。
- 頻率：由 hook 每 60 秒輪詢一次（週一至週五 09:00-13:30 台北時間），
  無命中安靜；命中才喚醒 agent 通知。
- 資料：證交所 MIS 批次（80 檔/批、5 路並行、失敗批次只重試 1 次）。
  MIS 缺漏且昨日量 >= 200 張的股票，用 Yahoo Finance 備援補累積量/價格
  （免註冊免 key，單輪上限 60 次、4 路並行，依昨日量優先），標 source=yahoo。
  Yahoo 是逐檔請求，只補缺漏、不當主來源；補不完的計入 missing 並註明。
- 計算：保存每檔當日累積量時間序列（state，跨日重置、只留最近 45 分鐘）。
  1 分鐘量 = 最近約 1 分鐘累積量差；5 分鐘量 = 最近約 5 分鐘差。
  爆量：1分量 >= 前20分鐘平均1分量 x3 且 >=100張；
        或 5分量 >= 前30分鐘平均5分量 x2.5 且 >=300張。
  歷史不足（開盤初期）先累積，序列跨度 <5 分鐘不判定（約 09:05 後開始）。
  來源切換（MIS<->Yahoo）時量口徑不同，該窗口不計算，避免假爆量。
  13:29 後不判定，排除 13:30 收盤集合競價。
- 排行：命中依爆量倍數與量能強度綜合分數排名，通知附前 5 名。
  量能強弱排行，不保證獲利、非買賣建議。
- 去重：同一檔 15 分鐘冷卻；冷卻內倍數再放大到上次 1.5 倍以上可再報。
- 額度保護：403/429 或缺漏 >30% 時降級跳過下一輪並發一次額度警告
  （30 分鐘內不重複警告），不硬打。
"""
import fcntl
import json
import random
import math
import os
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
OUT_PATH = os.path.join(BASE_DIR, "burst_latest.json")
STATE_DIR = os.environ.get(
    "BURST_STATE_DIR", os.path.expanduser("~/hooks/state/tw-burst-monitor"))
TW_TZ = timezone(timedelta(hours=8))
MIS_TSE_EXCEPTIONS = {"6446", "6515", "6805"}

YAHOO_MAX_REQUESTS = 60     # 單輪 Yahoo 備援上限（每分鐘一輪，保護非官方介面）
MIN_PREV_LOTS_FOR_YAHOO = 200
RATIO_1M = 3.0
MIN_LOTS_1M = 100
RATIO_5M = 2.5
MIN_LOTS_5M = 300
COOLDOWN_SECS = 15 * 60
RENOTIFY_RATIO_MULT = 1.5
SERIES_KEEP_SECS = 45 * 60
MIN_HISTORY_SECS = 3 * 60   # 序列跨度不足不判定（開盤初期用可用窗口並標示）
MISSING_DEGRADE_RATIO = 0.30
QUOTA_WARN_COOLDOWN = 30 * 60
FUGLE_MAX_PER_RUN = 20  # 第三層備援上限（免費60次/分，保留給大單逐筆確認）

sys.path.insert(0, BASE_DIR)
from volume_surge_scan import load_baseline  # noqa: E402
from yahoo_fallback import fetch_yahoo_many  # noqa: E402


def http_get(url, timeout=10):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8")


def fetch_mis_batch(batch, attempts=3):
    """回傳 (msgArray or None, http_status or None)。

    2026-12-14 改善：舊版 8 並行 + timeout 5 秒，MIS 慢/502 時整批失敗
    （11:20/11:40 全 25 批失敗、MIS 0 檔），而 volume_surge 用
    5 並行 + timeout 15 秒 + 每批重試 3 次同時間 missing 0。
    改為 timeout 12 秒、502/逾時退避重試（1s/2s），403/429 限流不重試。
    """
    ex_ch = "|".join(f"{ex}_{code}.tw" for ex, code in batch)
    url = f"https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={ex_ch}&json=1&delay=0"
    last_status = None
    for attempt in range(attempts):
        try:
            data = json.loads(http_get(url, timeout=12))
            return data.get("msgArray", []), 200
        except urllib.error.HTTPError as e:
            last_status = e.code
            if e.code in (403, 429):
                return None, e.code  # 限流，不重試、不硬打
        except Exception:
            last_status = None
        if attempt < attempts - 1:
            time.sleep((attempt + 1) + random.uniform(0, 0.5))
    return None, last_status


def fetch_mis(items):
    batches = [items[i:i + 80] for i in range(0, len(items), 80)]
    out, statuses, failed_batches = [], [], []
    # 4 路並行（舊版 8 路易觸發 MIS 502），批次啟動錯開 0.15 秒
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = []
        for batch in batches:
            futures.append(pool.submit(fetch_mis_batch, batch))
            time.sleep(0.15 + random.uniform(0, 0.1))
        for batch, fut in zip(batches, futures):
            msgs, status = fut.result()
            if msgs is None:
                failed_batches.append(batch)
                if status:
                    statuses.append(status)
            else:
                out.extend(msgs)
    # 失敗批次（非限流）低並行補打一輪，不設批數上限：
    # 部分成功保留已取得，補打只打缺的批次
    if failed_batches and not any(s in (403, 429) for s in statuses):
        time.sleep(2)
        still = []
        with ThreadPoolExecutor(max_workers=2) as pool:
            for batch, (msgs, status) in zip(
                    failed_batches,
                    pool.map(lambda b: fetch_mis_batch(b, attempts=2),
                             failed_batches)):
                if msgs is None:
                    still.append(batch)
                    if status:
                        statuses.append(status)
                else:
                    out.extend(msgs)
        failed_batches = still
    return out, len(failed_batches), statuses


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _to_price(v):
    try:
        p = float(v)
    except (TypeError, ValueError):
        return None
    return p if p > 0 else None


def fugle_quote(symbol):
    """經 custom.fugle surrogate 認證抓報價（total.tradeVolume 單位: 張）。"""
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request, read_json_response
    url = f"https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/{symbol}"
    req = urllib.request.Request(url)
    add_surrogate_to_request(req, "custom.fugle", allowed_hosts=["api.fugle.tw"])
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), _NoRedirect())
    with opener.open(req, timeout=10) as r:
        data = read_json_response(r)
    total = (data.get("total") or {}).get("tradeVolume")
    price = _to_price(data.get("lastPrice") or data.get("closePrice"))
    if total is None and price is None:
        return None
    return {"code": symbol,
            "total_lots": float(total) if total is not None else None,
            "price": price, "change_pct": data.get("changePercent"),
            "prev_close": _to_price(data.get("previousClose")),
            "name": data.get("name"), "source": "fugle"}


def _apply_price(hit, price, change_pct, source):
    """把補到的價格/漲跌幅寫入 hit；回傳是否成功補價。"""
    price = _to_price(price)
    if price is None:
        return False
    hit["price"] = price
    hit["price_source"] = source
    if change_pct is not None:
        try:
            hit["change_pct"] = round(float(change_pct), 2)
        except (TypeError, ValueError):
            pass
    if hit.get("change_pct") is None and _to_price(hit.get("prev_close")):
        pc = float(hit["prev_close"])
        hit["change_pct"] = round((price - pc) / pc * 100, 2)
    return True


def fill_top5_prices(top5):
    """排行前5缺價補價：MIS 已有價直接用；缺者 Fugle quote（≤5次）
    → Yahoo 備援。只補排行名單，不增加全市場抓取負擔。
    MIS 成交價欄 z 常間歇回 '-'（2026-12-14 實測），故需補價。
    回傳 stats。"""
    stats = {"needed": 0, "filled_fugle": 0, "filled_yahoo": 0,
             "still_missing": 0, "fugle_stopped_reason": None}
    todo = []
    for h in top5:
        if _to_price(h.get("price")) is not None:
            h.setdefault("price_source", h.get("source"))
            if h.get("change_pct") is None:
                _apply_price(h, h["price"], None, h["price_source"])
        else:
            todo.append(h)
    stats["needed"] = len(todo)
    # Fugle 先補（逐檔、最多5次，401/403/429 立即停）
    remaining = []
    for h in todo:
        if stats["fugle_stopped_reason"]:
            remaining.append(h)
            continue
        try:
            q = fugle_quote(h["code"])
        except urllib.error.HTTPError as e:
            q = None
            if e.code in (401, 403, 429):
                stats["fugle_stopped_reason"] = f"http_{e.code}"
        except Exception:
            q = None
        if q and _apply_price(h, q.get("price"), q.get("change_pct"), "fugle"):
            if q.get("prev_close") and not h.get("prev_close"):
                h["prev_close"] = q["prev_close"]
                _apply_price(h, h["price"], q.get("change_pct"), "fugle")
            stats["filled_fugle"] += 1
        else:
            remaining.append(h)
    # Yahoo 再補
    if remaining:
        quotes, _ = fetch_yahoo_many(
            [(h["code"], h["market"]) for h in remaining],
            max_requests=len(remaining), max_workers=4, timeout=8)
        still = []
        for h in remaining:
            q = quotes.get(h["code"])
            if q and _apply_price(h, q.get("price"), None, "yahoo"):
                stats["filled_yahoo"] += 1
            else:
                still.append(h)
        remaining = still
    for h in remaining:
        h["price_source"] = None
        h["price_note"] = "價格未知（MIS成交價缺漏，Fugle/Yahoo補價失敗）"
    stats["still_missing"] = len(remaining)
    return stats


def fetch_fugle_many(codes):
    """第三層備援。回傳 (quotes, stats)。401/403/429 立即停。"""
    stats = {"attempted": 0, "succeeded": 0, "failed": 0,
             "skipped_over_cap": max(0, len(codes) - FUGLE_MAX_PER_RUN),
             "stopped_reason": None}
    todo = codes[:FUGLE_MAX_PER_RUN]
    quotes = {}
    if not todo:
        return quotes, stats
    # 先單獨打第一檔驗證認證/額度，失敗即停不浪費
    stats["attempted"] += 1
    try:
        q = fugle_quote(todo[0])
        if q and q.get("total_lots") is not None:
            quotes[todo[0]] = q
            stats["succeeded"] += 1
        else:
            stats["failed"] += 1
    except urllib.error.HTTPError as e:
        stats["failed"] += 1
        if e.code in (401, 403, 429):
            stats["stopped_reason"] = f"http_{e.code}"
            stats["skipped_over_cap"] += len(todo) - 1
            return quotes, stats
    except Exception:
        stats["failed"] += 1
    rest = todo[1:]
    if rest:
        stats["attempted"] += len(rest)
        def _one(code):
            try:
                return code, fugle_quote(code), None
            except urllib.error.HTTPError as e:
                return code, None, e.code
            except Exception:
                return code, None, None
        # Fugle 額度預留大單逐筆優先：第三層補量降為 2 並行（2026-12-15）
        with ThreadPoolExecutor(max_workers=2) as pool:
            for code, q, status in pool.map(_one, rest):
                if q and q.get("total_lots") is not None:
                    quotes[code] = q
                    stats["succeeded"] += 1
                else:
                    stats["failed"] += 1
                    if status in (401, 403, 429):
                        stats["stopped_reason"] = f"http_{status}"
    return quotes, stats


def load_state(path, today_iso):
    try:
        with open(path, "r", encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        state = {}
    if state.get("date") != today_iso:
        state = {"date": today_iso, "series": {}, "notified": {},
                 "degrade_until": 0, "last_quota_warn": 0}
    state.setdefault("series", {})
    state.setdefault("notified", {})
    return state


def save_state(path, state):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False)
    os.replace(tmp, path)


def point_at(series, target_ts, source, tol_before, tol_after):
    """找最接近 target_ts 且同來源的點（窗口 [target-tol_before, target+tol_after]）。"""
    best = None
    for ts, lots, _price, src in series:
        if src != source:
            continue
        if target_ts - tol_before <= ts <= target_ts + tol_after:
            if best is None or abs(ts - target_ts) < abs(best[0] - target_ts):
                best = (ts, lots)
    return best


def detect(series, now_ts, source):
    """回傳 dict(vol_1m, vol_5m, ratio_1m, ratio_5m, burst) 或 None（歷史不足）。"""
    if not series:
        return None
    span = now_ts - series[0][0]
    if span < MIN_HISTORY_SECS:
        return None
    cur_lots = series[-1][1]

    p1 = point_at(series, now_ts - 60, source, 45, 30)
    p5 = point_at(series, now_ts - 300, source, 90, 60)
    vol_1m = max(0.0, cur_lots - p1[1]) if p1 else None
    vol_5m = max(0.0, cur_lots - p5[1]) if p5 else None

    # 前20分鐘平均1分量：[t-21m, t-1m] 內相鄰點差正規化為每分鐘量
    rates = []
    pts = [p for p in series if p[3] == source and now_ts - 21 * 60 <= p[0] <= now_ts - 55]
    for a, b in zip(pts, pts[1:]):
        dt = b[0] - a[0]
        if 20 <= dt <= 180 and b[1] >= a[1]:
            rates.append((b[1] - a[1]) / (dt / 60.0))
    avg_1m = sum(rates) / len(rates) if len(rates) >= 2 else None

    # 前30分鐘平均5分量：[t-35m, t-5m] 總量 / 6
    avg_5m = None
    p35 = point_at(series, now_ts - 35 * 60, source, 180, 120)
    if p5 and p35 and p5[1] >= p35[1]:
        avg_5m = (p5[1] - p35[1]) / 6.0
    elif p5:
        # 歷史不足35分鐘：用 [序列起點, t-5m] 平均推估5分量
        first = next((p for p in series if p[3] == source), None)
        if first and p5[0] - first[0] >= 300 and p5[1] >= first[1]:
            avg_5m = (p5[1] - first[1]) / ((p5[0] - first[0]) / 300.0)

    ratio_1m = (vol_1m / avg_1m) if (vol_1m is not None and avg_1m and avg_1m > 0) else None
    ratio_5m = (vol_5m / avg_5m) if (vol_5m is not None and avg_5m and avg_5m > 0) else None
    burst_1m = bool(ratio_1m and ratio_1m >= RATIO_1M and vol_1m >= MIN_LOTS_1M)
    burst_5m = bool(ratio_5m and ratio_5m >= RATIO_5M and vol_5m >= MIN_LOTS_5M)
    if vol_1m is None and vol_5m is None:
        return None
    return {
        "vol_1m": round(vol_1m, 1) if vol_1m is not None else None,
        "vol_5m": round(vol_5m, 1) if vol_5m is not None else None,
        "avg_1m": round(avg_1m, 1) if avg_1m else None,
        "avg_5m": round(avg_5m, 1) if avg_5m else None,
        "ratio_1m": round(ratio_1m, 2) if ratio_1m else None,
        "ratio_5m": round(ratio_5m, 2) if ratio_5m else None,
        "burst": burst_1m or burst_5m,
        "history_mins": round(span / 60, 1),
        "burst_type": ("1m+5m" if burst_1m and burst_5m else
                       "1m" if burst_1m else "5m" if burst_5m else None),
    }


def score_of(d):
    """綜合分數：倍數強度 x 量能規模（log），供排行。"""
    strength = max((d["ratio_1m"] or 0) / RATIO_1M, (d["ratio_5m"] or 0) / RATIO_5M)
    scale = math.log10(1 + (d["vol_5m"] or 0) + 5 * (d["vol_1m"] or 0))
    return round(strength * scale, 3)


def self_test():
    base = 1_000_000
    series = []
    lots = 1000.0
    # 前35分鐘每分鐘+20張，之後1分鐘爆+300張
    for i in range(36):
        series.append([base + i * 60, lots, 100.0, "mis"])
        lots += 20
    series.append([base + 36 * 60, lots + 280, 103.0, "mis"])
    d = detect(series, base + 36 * 60, "mis")
    assert d and d["burst"] and d["vol_1m"] == 300, d
    assert d["ratio_1m"] >= 3, d
    # 平穩量不爆
    series2 = [[base + i * 60, 1000 + 20 * i, 100.0, "mis"] for i in range(37)]
    d2 = detect(series2, base + 36 * 60, "mis")
    assert d2 and not d2["burst"], d2
    # 歷史不足不判定
    assert detect(series2[:3], base + 120, "mis") is None
    # 來源切換窗口不算
    series3 = [[base + i * 60, 1000 + 20 * i, 100.0, "mis"] for i in range(36)]
    series3.append([base + 36 * 60, 99999, 100.0, "yahoo"])
    assert detect(series3, base + 36 * 60, "yahoo") is None
    print("self-test OK", json.dumps(d, ensure_ascii=False))
    return 0


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    if "--self-test" in argv:
        return self_test()
    dry_run = "--dry-run" in argv
    force = "--force" in argv
    now = datetime.now(TW_TZ)
    # 頻率：09:00-09:15 每分鐘；09:15 後每5分鐘（整5分，與既有監控錯開）
    mins = now.hour * 60 + now.minute
    sampling_mode = "1m_opening" if mins < 9 * 60 + 15 else "5m"
    if not force and sampling_mode == "5m" and now.minute % 5 != 0:
        print(json.dumps({"wake": False, "reason": "gated_5min",
                          "sampling_mode": sampling_mode}, ensure_ascii=False))
        return 0
    now_ts = int(now.timestamp())
    today_iso = now.strftime("%Y-%m-%d")

    os.makedirs(STATE_DIR, exist_ok=True)
    lock_f = open(os.path.join(STATE_DIR, "burst.lock"), "w")
    try:
        fcntl.flock(lock_f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(json.dumps({"wake": False, "reason": "previous_run_still_running"},
                         ensure_ascii=False))
        return 0

    state_path = os.path.join(STATE_DIR, "state.dry.json" if dry_run else "state.json")
    state = load_state(state_path, today_iso)

    # 降級中：跳過本輪（額度保護）
    if now_ts < state.get("degrade_until", 0):
        print(json.dumps({"wake": False, "reason": "degraded_skip",
                          "degrade_until": state["degrade_until"]}, ensure_ascii=False))
        return 0

    baseline, _ = load_baseline(today_iso)
    stocks = baseline["stocks"]
    items = [(("tse" if code in MIS_TSE_EXCEPTIONS or info["market"] == "TWSE"
               else "otc"), code) for code, info in stocks.items()]

    msgs, failed_batches, statuses = fetch_mis(items)
    by_code = {m.get("c", ""): m for m in msgs if m.get("c")}

    mis_missing = [c for c in stocks if c not in by_code]
    fallback_candidates = sorted(
        (c for c in mis_missing if stocks[c]["prev_lots"] >= MIN_PREV_LOTS_FOR_YAHOO),
        key=lambda c: stocks[c]["prev_lots"], reverse=True)
    yahoo_quotes, fb_stats = {}, {"attempted": 0, "succeeded": 0, "failed": 0,
                                  "skipped_over_cap": 0}
    if fallback_candidates:
        yahoo_quotes, fb_stats = fetch_yahoo_many(
            [(c, stocks[c]["market"]) for c in fallback_candidates],
            max_requests=YAHOO_MAX_REQUESTS, max_workers=4, timeout=8)

    # 第三層備援 Fugle：Yahoo 仍缺、昨日量達門檻者，依昨日量優先補子集
    still_missing = [c for c in fallback_candidates if c not in yahoo_quotes]
    fugle_candidates = sorted(still_missing,
                              key=lambda c: stocks[c]["prev_lots"], reverse=True)
    fugle_quotes, fugle_stats = {}, {"attempted": 0, "succeeded": 0, "failed": 0,
                                     "skipped_over_cap": 0, "stopped_reason": None}
    if fugle_candidates:
        fugle_quotes, fugle_stats = fetch_fugle_many(fugle_candidates)

    judging = now.hour * 60 + now.minute < 13 * 60 + 29  # 13:29 後不判定
    hits, checked, source_counts = [], 0, {"mis": 0, "yahoo": 0, "fugle": 0}
    series_all = state["series"]
    for code, info in stocks.items():
        m, yq, fq = by_code.get(code), yahoo_quotes.get(code), fugle_quotes.get(code)
        if m:
            try:
                lots = float(m.get("v") or 0)
            except (TypeError, ValueError):
                continue
            source, name = "mis", m.get("n") or info["name"]
            price_raw = m.get("z") or (m.get("trade") or {}).get("z")
            try:
                price = float(price_raw)
            except (TypeError, ValueError):
                price = None
        elif yq:
            lots, source, name, price = yq["total_lots"], "yahoo", info["name"], yq["price"]
        elif fq:
            lots, source = fq["total_lots"], "fugle"
            name, price = fq.get("name") or info["name"], fq["price"]
        else:
            continue
        checked += 1
        source_counts[source] += 1
        series = series_all.setdefault(code, [])
        if not series or now_ts - series[-1][0] >= 20:
            series.append([now_ts, lots, price, source])
        else:
            series[-1] = [now_ts, lots, price, source]
        series_all[code] = [p for p in series if now_ts - p[0] <= SERIES_KEEP_SECS]
        if not judging:
            continue
        d = detect(series_all[code], now_ts, source)
        if not d or not d["burst"]:
            continue
        prev_close = _to_price(m.get("y")) if m else None
        if prev_close is None:
            prev_close = _to_price(info.get("prev_close"))
        change_pct = (round((price - prev_close) / prev_close * 100, 2)
                      if price and prev_close else None)
        hits.append({
            "code": code, "name": name, "market": info["market"],
            "price": price, "change_pct": change_pct, "prev_close": prev_close,
            "price_source": source if price else None,
            "today_lots": lots, "prev_lots": info["prev_lots"],
            "source": source, "score": score_of(d), **d,
        })

    hits.sort(key=lambda h: h["score"], reverse=True)

    # 冷卻去重
    notified = state["notified"]
    fresh = []
    for h in hits:
        ratio = max(h["ratio_1m"] or 0, h["ratio_5m"] or 0)
        last = notified.get(h["code"])
        if last and now_ts - last["ts"] < COOLDOWN_SECS \
                and ratio < last["ratio"] * RENOTIFY_RATIO_MULT:
            continue
        fresh.append(h)
        if not dry_run:
            notified[h["code"]] = {"ts": now_ts, "ratio": ratio}
    state["notified"] = {c: v for c, v in notified.items()
                         if now_ts - v["ts"] < 3600}

    price_fill = fill_top5_prices(fresh[:5]) if fresh else {
        "needed": 0, "filled_fugle": 0, "filled_yahoo": 0,
        "still_missing": 0, "fugle_stopped_reason": None}

    missing = len(stocks) - checked
    missing_ratio = missing / len(stocks) if stocks else 0
    rate_limited = any(s in (403, 429) for s in statuses)
    quota_warn = False
    if rate_limited or missing_ratio > MISSING_DEGRADE_RATIO:
        state["degrade_until"] = now_ts + 120  # 跳過下一輪，降頻保護
        if now_ts - state.get("last_quota_warn", 0) > QUOTA_WARN_COOLDOWN:
            quota_warn = True
            if not dry_run:
                state["last_quota_warn"] = now_ts

    result = {
        "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "universe_count": len(stocks), "checked_count": checked,
        "missing_count": missing, "mis_missing_count": len(mis_missing),
        "failed_batches": failed_batches, "http_statuses": statuses,
        "source_counts": source_counts,
        "fallback": {"candidate_count": len(fallback_candidates), **fb_stats},
        "fugle_fallback": {"candidate_count": len(fugle_candidates), **fugle_stats},
        "judging": judging, "dry_run": dry_run, "sampling_mode": sampling_mode,
        "hits_total": len(hits), "hits_fresh": len(fresh),
        "top5": fresh[:5], "hits": fresh, "price_fill": price_fill,
        "quota_warn": quota_warn, "rate_limited": rate_limited,
        "note": "1分量>=前20分平均x3且>=100張，或5分量>=前30分平均x2.5且>=300張；"
                "排行依爆量倍數與量能強度，量能強弱排行非買賣建議；"
                "source=yahoo 為 MIS 缺漏備援。",
    }
    save_state(state_path, state)
    if not dry_run:
        with open(OUT_PATH, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)

    wake = bool(fresh) or quota_warn
    payload = {
        "wake": wake,
        "type": "burst" if fresh else ("quota" if quota_warn else "none"),
        "checked_at": result["checked_at"], "checked": checked,
        "missing": missing, "source_counts": source_counts,
        "fallback": result["fallback"], "fugle_fallback": result["fugle_fallback"],
        "rate_limited": rate_limited,
        "top5": fresh[:5], "hits_fresh": len(fresh), "sampling_mode": sampling_mode,
        "price_fill": price_fill,
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
