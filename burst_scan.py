#!/usr/bin/env python3
"""
單沖量能即時回報 — 1 分鐘 / 5 分鐘爆量掃描與排行
- 範圍：全市場上市+上櫃 4 碼普通股（排除 ETF/ETN/權證/TDR），約 1,983 檔，
  股票清單沿用 volume_surge_baseline.json（每日自動更新）。
- 頻率：由 hook 每 60 秒輪詢一次（週一至週五 09:00-13:30 台北時間），
  無命中安靜；命中才喚醒 agent 通知。
- 資料：證交所 MIS 批次（80 檔/批、開盤 6 路/其餘 4 路並行）。
  整輪有時間預算（2026-12-15 修復開盤晚報）：開盤 MIS 38 秒、Yahoo 到
  第 46 秒、Fugle 到第 50 秒、補價到第 56 秒為止，超時用已取得資料先
  判定並標缺漏，不讓單批逾時/重試拖住整輪（舊版一輪可跑逾 2 分鐘被
  hook timeout 殺掉、lock 跳過後續輪次，第一份排行拖到 09:13）。
  MIS 缺漏且昨日量 >= 200 張的股票，用 Yahoo Finance 備援補累積量/價格
  （免註冊免 key，開盤上限 40 次/其餘 60 次、4 路並行），標 source=yahoo。
  Yahoo 是逐檔請求，只補缺漏、不當主來源；補不完的計入 missing 並註明。
- 排除：銀行/證券等金融保險業（官方產業別 17，含金控/保險/期貨/票券，
  名單 financial_excluded.json 由官方公司資料產生、每週更新）不進排行，
  判定前排除、後名遞補；取樣序列仍保留。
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
from concurrent.futures import ThreadPoolExecutor, as_completed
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
EXCLUDED_PATH = os.path.join(BASE_DIR, "financial_excluded.json")
# 整輪時間預算（秒，自本輪開始）：開盤每分鐘一輪，必須 <60 秒收尾
BUDGET_OPENING = {"mis": 40, "yahoo": 48, "fugle": 52, "price": 57}
BUDGET_NORMAL = {"mis": 50, "yahoo": 70, "fugle": 80, "price": 90}

sys.path.insert(0, BASE_DIR)
from volume_surge_scan import load_baseline  # noqa: E402
from yahoo_fallback import fetch_yahoo_many  # noqa: E402


def http_get(url, timeout=10):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8")


def fetch_mis_batch(batch, attempts=2, timeout=7, deadline_mono=None):
    """回傳 (msgArray or None, http_status or None)。

    2026-12-15 開盤速度修復：舊版 timeout 12 秒 x 重試 3 次 + 失敗批
    補打，MIS 開盤尖峰整批逾時時一輪可跑逾 2 分鐘（被 hook 120 秒
    timeout 殺掉、該輪資料全失，lock 又跳過後續輪次）。
    改為短 timeout、最多 2 次、且受整輪 deadline 約束；403/429 不重試。
    """
    ex_ch = "|".join(f"{ex}_{code}.tw" for ex, code in batch)
    url = f"https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={ex_ch}&json=1&delay=0"
    last_status = None
    for attempt in range(attempts):
        remain = (deadline_mono - time.monotonic()) if deadline_mono else timeout
        if remain < 1:
            return None, last_status
        try:
            data = json.loads(http_get(url, timeout=max(1.0, min(timeout, remain))))
            return data.get("msgArray", []), 200
        except urllib.error.HTTPError as e:
            last_status = e.code
            if e.code in (403, 429):
                return None, e.code  # 限流，不重試、不硬打
        except Exception:
            last_status = None
        if attempt < attempts - 1:
            nap = 0.5 + random.uniform(0, 0.4)
            if deadline_mono:
                nap = min(nap, max(0.0, deadline_mono - time.monotonic() - 1))
            if nap > 0:
                time.sleep(nap)
    return None, last_status


def fetch_mis(items, opening, deadline_mono):
    """回傳 (msgs, failed_batch_count, statuses, stats)。deadline 到先回已取得。"""
    batch_size = 150 if opening else 80
    batches = [items[i:i + batch_size] for i in range(0, len(items), batch_size)]
    out, statuses, failed_batches = [], [], []
    # MIS 單批延遲開盤可達 8-15 秒且與批大小弱相關，並行是主要槓桿；
    # 開盤 8 路 + 單次嘗試（失敗批靠 deadline 內補打），避免重試占住 worker
    workers = 14 if opening else 6
    timeout = 15 if opening else 12
    attempts = 1 if opening else 2
    pool = ThreadPoolExecutor(max_workers=workers)
    futures = {}
    try:
        for batch in batches:
            fut = pool.submit(fetch_mis_batch, batch, attempts, timeout, deadline_mono)
            futures[fut] = batch
            time.sleep(0.03 + random.uniform(0, 0.04))  # 錯峰抖動
        try:
            for fut in as_completed(futures,
                                    timeout=max(0.0, deadline_mono - time.monotonic())):
                msgs, status = fut.result()
                if msgs is None:
                    failed_batches.append(futures[fut])
                    if status:
                        statuses.append(status)
                else:
                    out.extend(msgs)
        except TimeoutError:
            for fut, batch in futures.items():
                if not fut.done():
                    failed_batches.append(batch)
                    fut.cancel()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    # 失敗批次補打：拆半（25檔）低並行重抓，預算內盡量補齊；限流不補打
    remain = deadline_mono - time.monotonic()
    if failed_batches and remain > 6 \
            and not any(s in (403, 429) for s in statuses):
        retry_items = [it for b in failed_batches for it in b]
        # 熱門優先：items 本已依昨日量降冪，失敗子集維持原順序
        order = {code: i for i, (_ex, code) in enumerate(items)}
        retry_items.sort(key=lambda it: order.get(it[1], 99999))
        sub = [retry_items[i:i + 75] for i in range(0, len(retry_items), 75)]
        still_items = []
        pool = ThreadPoolExecutor(max_workers=10)
        futs = {}
        for b in sub:
            if deadline_mono - time.monotonic() < 3:
                still_items.extend(b); continue
            futs[pool.submit(fetch_mis_batch, b, 1, 12, deadline_mono)] = b
            time.sleep(0.02 + random.uniform(0, 0.03))
        try:
            for fut in as_completed(futs, timeout=max(0.0, deadline_mono - time.monotonic())):
                msgs, status = fut.result()
                if msgs is None:
                    still_items.extend(futs[fut])
                    if status:
                        statuses.append(status)
                else:
                    out.extend(msgs)
        except TimeoutError:
            for f, b in futs.items():
                if not f.done():
                    still_items.extend(b); f.cancel()
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
        failed_batches = [still_items] if still_items else []
    stats = {"batches": len(batches),
             "completed_batches": len(batches) - len(failed_batches),
             "deadline_hit": bool(failed_batches)
             and time.monotonic() >= deadline_mono - 0.5}
    return out, len(failed_batches), statuses, stats


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _to_price(v):
    try:
        p = float(v)
    except (TypeError, ValueError):
        return None
    return p if p > 0 else None


def fugle_quote(symbol, timeout=6):
    """經 custom.fugle surrogate 認證抓報價（total.tradeVolume 單位: 張）。"""
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request, read_json_response
    url = f"https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/{symbol}"
    req = urllib.request.Request(url)
    add_surrogate_to_request(req, "custom.fugle", allowed_hosts=["api.fugle.tw"])
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), _NoRedirect())
    with opener.open(req, timeout=timeout) as r:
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


def fill_top5_prices(top5, deadline_mono=None):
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
        if stats["fugle_stopped_reason"] or (
                deadline_mono and time.monotonic() >= deadline_mono):
            remaining.append(h)
            continue
        try:
            q = fugle_quote(h["code"], timeout=4)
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
            max_requests=len(remaining), max_workers=4, timeout=4,
            deadline_mono=deadline_mono)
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


def fetch_fugle_many(codes, deadline_mono=None, cap=FUGLE_MAX_PER_RUN):
    """第三層備援。回傳 (quotes, stats)。401/403/429 立即停，deadline 到先回。"""
    stats = {"attempted": 0, "succeeded": 0, "failed": 0,
             "skipped_over_cap": max(0, len(codes) - cap),
             "stopped_reason": None, "deadline_hit": False}
    todo = codes[:cap]
    quotes = {}
    if not todo:
        return quotes, stats
    if deadline_mono and time.monotonic() >= deadline_mono:
        stats["deadline_hit"] = True
        stats["skipped_over_cap"] += len(todo)
        return quotes, stats
    # 先單獨打第一檔驗證認證/額度，失敗即停不浪費
    stats["attempted"] += 1
    try:
        q = fugle_quote(todo[0], timeout=4)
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
    if rest and deadline_mono and time.monotonic() >= deadline_mono:
        stats["deadline_hit"] = True
        stats["skipped_over_cap"] += len(rest)
        rest = []
    if rest:
        stats["attempted"] += len(rest)
        def _one(code):
            try:
                return code, fugle_quote(code, timeout=4), None
            except urllib.error.HTTPError as e:
                return code, None, e.code
            except Exception:
                return code, None, None
        # Fugle 額度預留大單逐筆優先：第三層補量 2 並行（2026-12-15）
        pool = ThreadPoolExecutor(max_workers=2)
        futs = [pool.submit(_one, c) for c in rest]
        try:
            timeout = (max(0.0, deadline_mono - time.monotonic())
                       if deadline_mono else None)
            for fut in as_completed(futs, timeout=timeout):
                code, q, status = fut.result()
                if q and q.get("total_lots") is not None:
                    quotes[code] = q
                    stats["succeeded"] += 1
                else:
                    stats["failed"] += 1
                    if status in (401, 403, 429):
                        stats["stopped_reason"] = f"http_{status}"
        except TimeoutError:
            stats["deadline_hit"] = True
            stats["failed"] += sum(1 for f in futs if not f.done())
            for f in futs:
                f.cancel()
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
    return quotes, stats


def load_excluded(today_iso, allow_refresh):
    """銀行/證券等金融保險業排除名單（官方產業別 17）。

    讀 financial_excluded.json 快取；超過 7 天且非開盤尖峰時嘗試更新
    （官方檔抓取慢，開盤絕不即時抓）。回傳 (codes set, meta dict)。
    """
    cache = None
    try:
        with open(EXCLUDED_PATH, "r", encoding="utf-8") as f:
            cache = json.load(f)
    except Exception:
        cache = None
    stale = True
    if cache and cache.get("stocks"):
        try:
            age = (datetime.strptime(today_iso, "%Y-%m-%d")
                   - datetime.strptime(cache["as_of"], "%Y-%m-%d")).days
            stale = age > 7
        except Exception:
            stale = True
    if stale and allow_refresh:
        try:
            stocks = []
            tw = json.loads(http_get(
                "https://openapi.twse.com.tw/v1/opendata/t187ap03_L", timeout=20))
            tp = json.loads(http_get(
                "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", timeout=20))
            for r in tw:
                if r.get("產業別") == "17":
                    stocks.append({"code": r["公司代號"], "name": r["公司簡稱"],
                                   "market": "TWSE", "industry_code": "17"})
            for r in tp:
                if r.get("SecuritiesIndustryCode") == "17":
                    stocks.append({"code": r["SecuritiesCompanyCode"],
                                   "name": r["CompanyAbbreviation"],
                                   "market": "TPEx", "industry_code": "17"})
            if len(stocks) >= 20:
                stocks.sort(key=lambda x: x["code"])
                cache = {"as_of": today_iso,
                         "source": "TWSE/TPEx OpenAPI 官方公司基本資料 產業別17",
                         "industry_code": "17", "count": len(stocks),
                         "stocks": stocks}
                with open(EXCLUDED_PATH, "w", encoding="utf-8") as f:
                    json.dump(cache, f, ensure_ascii=False, indent=1)
        except Exception:
            pass  # 更新失敗用舊快取，不影響本輪
    if not cache or not cache.get("stocks"):
        return set(), {"count": 0, "as_of": None, "source": "unavailable"}
    return ({s["code"] for s in cache["stocks"]},
            {"count": len(cache["stocks"]), "as_of": cache.get("as_of"),
             "source": cache.get("source")})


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
    """回傳 dict(vol_1m, vol_5m, ratio_1m, ratio_5m, burst) 或 None（歷史不足）。

    取樣間隔不齊時窗口量依實際間隔正規化並標 window_estimated，
    不假裝精確 1/5 分鐘；開盤早期 avg_5m 可用 avg_1m x5 推估並標示。
    """
    if not series:
        return None
    span = now_ts - series[0][0]
    if span < MIN_HISTORY_SECS:
        return None
    cur_lots = series[-1][1]
    estimated = False

    p1 = point_at(series, now_ts - 60, source, 50, 40)
    p5 = point_at(series, now_ts - 300, source, 120, 75)
    vol_1m = vol_5m = None
    if p1:
        dt = now_ts - p1[0]
        vol_1m = max(0.0, cur_lots - p1[1])
        if dt and not (50 <= dt <= 75):
            vol_1m = vol_1m * 60.0 / dt
            estimated = True
    if p5:
        dt = now_ts - p5[0]
        vol_5m = max(0.0, cur_lots - p5[1])
        if dt and not (270 <= dt <= 330):
            vol_5m = vol_5m * 300.0 / dt
            estimated = True

    # 前20分鐘平均1分量：[t-21m, t-1m] 內相鄰點差正規化為每分鐘量
    rates = []
    pts = [p for p in series if p[3] == source and now_ts - 21 * 60 <= p[0] <= now_ts - 55]
    for a, b in zip(pts, pts[1:]):
        dt = b[0] - a[0]
        if 20 <= dt <= 240 and b[1] >= a[1]:
            rates.append((b[1] - a[1]) / (dt / 60.0))
    avg_1m = sum(rates) / len(rates) if len(rates) >= 2 else None

    # 前30分鐘平均5分量：[t-35m, t-5m] 總量 / 6
    avg_5m = None
    avg_5m_estimated = False
    p35 = point_at(series, now_ts - 35 * 60, source, 180, 120)
    if p5 and p35 and p5[1] >= p35[1]:
        avg_5m = (p5[1] - p35[1]) / 6.0
    elif p5:
        # 歷史不足35分鐘：用 [序列起點, t-5m] 平均推估5分量
        first = next((p for p in series if p[3] == source), None)
        if first and p5[0] - first[0] >= 300 and p5[1] >= first[1]:
            avg_5m = (p5[1] - first[1]) / ((p5[0] - first[0]) / 300.0)
            avg_5m_estimated = True
        elif avg_1m:
            # 開盤早期（約09:05）：以開盤後平均1分量 x5 推估平均5分量，
            # 含開盤量故偏保守；標示推估，不降低爆量門檻
            avg_5m = avg_1m * 5.0
            avg_5m_estimated = True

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
        "window_estimated": estimated or avg_5m_estimated,
        "burst_type": ("1m+5m" if burst_1m and burst_5m else
                       "1m" if burst_1m else "5m" if burst_5m else None),
    }


def surge_of(mom5_pct, vol_ratio, high, low, price):
    """急拉/急跌（1分線主要判讀的取樣版）：近5分移動>=門檻（振幅%*0.25，
    夾0.6%~1.5%）且爆量倍數>=2.5（大單湧進）。回 'up'/'down'/None。"""
    if mom5_pct is None or not price or not high or not low:
        return None
    thresh = min(1.5, max(0.6, (high - low) / price * 100 * 0.18))
    if abs(mom5_pct) >= thresh and (vol_ratio or 0) >= 2.5:
        return "up" if mom5_pct > 0 else "down"
    return None


def market_filter():
    """大盤濾網：加權指數 Yahoo ^TWII 1分線漲跌幅/VWAP/開盤區間各±1，
    >=2偏多、<=-2偏空、其餘中性。失敗回中性不調整。"""
    try:
        import urllib.request as _u
        req = _u.Request("https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1m&range=1d",
                         headers={"User-Agent": "Mozilla/5.0"})
        with _u.urlopen(req, timeout=5) as r:
            data = json.load(r)
        res = data["chart"]["result"][0]
        ind = res["indicators"]["quote"][0]
        bars = [(ind["high"][i], ind["low"][i], ind["close"][i], ind["volume"][i] or 0)
                for i in range(len(res["timestamp"])) if ind["close"][i] is not None]
        if len(bars) < 5:
            return {"state": "neutral", "label": "大盤中性", "score": 0, "available": False}
        last = bars[-1][2]
        prev = res["meta"].get("chartPreviousClose")
        pv = sum((h + l + c) / 3 * v for h, l, c, v in bars)
        vv = sum(v for _, _, _, v in bars)
        vwap = pv / vv if vv else sum(c for _, _, c, _ in bars) / len(bars)
        seg = bars[:30]
        score = 0
        chg = (last - prev) / prev * 100 if prev else 0
        score += 1 if chg >= 0.5 else -1 if chg <= -0.5 else 0
        dist = (last - vwap) / vwap * 100
        score += 1 if dist >= 0.15 else -1 if dist <= -0.15 else 0
        score += 1 if last > max(h for h, _, _, _ in seg) else -1 if last < min(l for _, l, _, _ in seg) else 0
        state = "bullish" if score >= 2 else "bearish" if score <= -2 else "neutral"
        return {"state": state, "score": score, "available": True,
                "label": {"bullish": "大盤偏多", "bearish": "大盤偏空", "neutral": "大盤中性"}[state],
                "change_pct": round(chg, 2), "vwap_dist_pct": round(dist, 2)}
    except Exception:
        return {"state": "neutral", "label": "大盤中性", "score": 0, "available": False}


_market = None
def _market_cache():
    global _market
    if _market is None:
        _market = market_filter()
    return _market


def direction_of(price, prev_close, open_price, high, low, interval_pct=None,
                 vwap=None, mom5_pct=None, surge=None, market=None):
    """方向判讀 v2（只用盤中因子，OBV/布林日線不計分，非買賣建議）：
    取樣VWAP位置/5分動能/漲跌幅/相對開盤/振幅位置/爆量區間漲跌；
    ⚡急拉/急跌（45度陡峭+量增）加權±2並標示，留意追高殺低風險。
    >=3 偏多・買進方向、<=-3 偏空・賣空方向、其餘中性觀察。"""
    score0, reasons0 = 0, []
    if surge == "up":
        score0 += 2; reasons0.append("⚡急拉中（留意追高風險）")
    elif surge == "down":
        score0 -= 2; reasons0.append("⚡急跌中（留意殺低/回補風險）")
    score, reasons = score0, reasons0
    if price and prev_close:
        chg = (price - prev_close) / prev_close * 100
        if chg >= 2: score += 2; reasons.append(f"漲幅{chg:.1f}%")
        elif chg >= 0.5: score += 1; reasons.append(f"上漲{chg:.1f}%")
        elif chg <= -2: score -= 2; reasons.append(f"跌幅{abs(chg):.1f}%")
        elif chg <= -0.5: score -= 1; reasons.append(f"下跌{abs(chg):.1f}%")
    if price and open_price:
        rel = (price - open_price) / open_price * 100
        if rel >= 0.5: score += 1; reasons.append("站上開盤價")
        elif rel <= -0.5: score -= 1; reasons.append("跌破開盤價")
    if price and high and low and high > low:
        pos = (price - low) / (high - low)
        if pos >= 0.7: score += 1; reasons.append("接近今日高點")
        elif pos <= 0.3: score -= 1; reasons.append("接近今日低點")
    if interval_pct is not None:
        if interval_pct >= 0.3: score += 2; reasons.append("爆量同時價格上攻")
        elif interval_pct <= -0.3: score -= 2; reasons.append("爆量同時價格下殺")
    if price and vwap:
        dist = (price - vwap) / vwap * 100
        if dist >= 0.3: score += 2; reasons.append(f"站上VWAP{dist:.1f}%")
        elif dist > 0: score += 1; reasons.append("VWAP之上")
        elif dist <= -0.3: score -= 2; reasons.append(f"跌破VWAP{abs(dist):.1f}%")
        elif dist < 0: score -= 1; reasons.append("VWAP之下")
    if mom5_pct is not None:
        if mom5_pct >= 0.5: score += 1; reasons.append("5分動能向上")
        elif mom5_pct <= -0.5: score -= 1; reasons.append("5分動能向下")
    # 大盤濾網：順勢+1加權、逆勢-1降權（聊天版分數尺度較小）
    mf = (market or {}).get("state")
    if mf == "bullish":
        score += 1; reasons.append("大盤偏多順勢加權")
    elif mf == "bearish":
        score -= 1; reasons.append("大盤偏空順勢加權")
    if score >= 3:
        label, key = "偏多・買進方向", "long"
    elif score <= -3:
        label, key = "偏空・賣空方向", "short"
    else:
        label, key = "中性觀察", "neutral"
    counter = (key == "long" and mf == "bearish") or (key == "short" and mf == "bullish")
    if counter:
        label += "（逆勢）"; reasons.append("逆勢標的，大盤方向相反")
    return {"direction": key, "direction_label": label, "counter_trend": counter, "surge": surge,
            "surge_label": ("⚡急拉中" if surge == "up" else
                            "⚡急跌中" if surge == "down" else None),
            "direction_score": score, "direction_reasons": reasons}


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
    # 開盤早期：09:00起每分鐘取樣，第5分鐘5分量爆（avg_5m推估）
    early = [[base + i * 60, 1000 + 20 * i, 100.0, "mis"] for i in range(5)]
    early.append([base + 300, 1000 + 80 + 400, 101.0, "mis"])
    de = detect(early, base + 300, "mis")
    assert de and de["burst"] and de["vol_5m"] == 480, de
    assert de["window_estimated"], de
    # 取樣間隔不齊：前一點在90秒前，1分量正規化
    gap = [[base + i * 60, 1000 + 20 * i, 100.0, "mis"] for i in range(10)]
    gap.append([base + 540 + 90, 1000 + 180 + 450, 101.0, "mis"])
    dg = detect(gap, base + 630, "mis")
    assert dg and dg["vol_1m"] == 300 and dg["window_estimated"], dg
    # 金融股排除名單可載入且含銀行/證券/金控代表
    codes, meta = load_excluded("2026-12-15", allow_refresh=False)
    assert {"2834", "6005", "5864", "2889", "2881"} <= codes, meta
    assert "2330" not in codes
    assert direction_of(105, 100, 101, 106, 100, 0.5, 102, 0.8)["direction"] == "long"
    assert direction_of(95, 100, 99, 100, 94, -0.5, 98, -0.8)["direction"] == "short"
    assert direction_of(100.2, 100, 100.1, 101, 99, 0.0)["direction"] == "neutral"
    assert surge_of(1.5, 3.0, 106, 100, 105) == "up"
    assert surge_of(-1.8, 3.0, 100, 94, 95) == "down"
    assert surge_of(0.3, 3.0, 106, 100, 105) is None
    assert direction_of(105, 100, 101, 106, 100, 0.5, 102, 1.5, "up")["surge_label"] == "⚡急拉中"
    assert direction_of(105, 100, 101, 106, 100, 0.5, 102, 0.8, None,
                        {"state": "bearish"})["direction_score"] == \
        direction_of(105, 100, 101, 106, 100, 0.5, 102, 0.8)["direction_score"] - 1
    print("self-test OK", json.dumps(d, ensure_ascii=False),
          "excluded", meta["count"])
    return 0


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    if "--self-test" in argv:
        return self_test()
    dry_run = "--dry-run" in argv
    force = "--force" in argv
    now = datetime.now(TW_TZ)
    # 聊天回報只到 09:15（使用者 2026-12-15 指定）：09:00-09:15 每分鐘掃描回報；
    # 09:15 後停止取樣與回報（省 MIS/Fugle 額度），最新標的改由天書單沖分頁更新按鈕查詢。
    # state 跨日重置，隔日開盤照常。--force 僅供手動測試，不受此 gate。
    start_mono = time.monotonic()
    mins = now.hour * 60 + now.minute
    opening = mins < 9 * 60 + 15 or os.environ.get("BURST_OPENING_TEST") == "1"
    sampling_mode = "1m_opening" if opening else "after_0915_off"
    budget = BUDGET_OPENING if opening else BUDGET_NORMAL
    if not force and not opening:
        print(json.dumps({"wake": False, "reason": "after_0915_chat_report_off",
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
    excluded_codes, excluded_meta = load_excluded(today_iso,
                                                  allow_refresh=not opening)
    # 金融股不抓（省批次）；批次依昨日量降冪，deadline 截止時
    # 已取得的是流動性最高的子集，排行仍有意義並標缺漏
    effective = {c: i for c, i in stocks.items() if c not in excluded_codes}
    items = [(("tse" if code in MIS_TSE_EXCEPTIONS or info["market"] == "TWSE"
               else "otc"), code)
             for code, info in sorted(effective.items(),
                                      key=lambda kv: kv[1]["prev_lots"],
                                      reverse=True)]
    msgs, failed_batches, statuses, mis_stats = fetch_mis(
        items, opening, start_mono + budget["mis"])
    by_code = {m.get("c", ""): m for m in msgs if m.get("c")}

    mis_missing = [c for c in effective if c not in by_code]
    fallback_candidates = sorted(
        (c for c in mis_missing if stocks[c]["prev_lots"] >= MIN_PREV_LOTS_FOR_YAHOO),
        key=lambda c: stocks[c]["prev_lots"], reverse=True)
    yahoo_quotes, fb_stats = {}, {"attempted": 0, "succeeded": 0, "failed": 0,
                                  "skipped_over_cap": 0}
    if fallback_candidates:
        yahoo_quotes, fb_stats = fetch_yahoo_many(
            [(c, stocks[c]["market"]) for c in fallback_candidates],
            max_requests=80 if opening else YAHOO_MAX_REQUESTS,
            max_workers=6 if opening else 4, timeout=3 if opening else 6,
            deadline_mono=start_mono + budget["yahoo"])

    # 第三層備援 Fugle：Yahoo 仍缺、昨日量達門檻者，依昨日量優先補子集
    still_missing = [c for c in fallback_candidates if c not in yahoo_quotes]
    fugle_candidates = sorted(still_missing,
                              key=lambda c: stocks[c]["prev_lots"], reverse=True)
    fugle_quotes, fugle_stats = {}, {"attempted": 0, "succeeded": 0, "failed": 0,
                                     "skipped_over_cap": 0, "stopped_reason": None}
    if fugle_candidates:
        fugle_quotes, fugle_stats = fetch_fugle_many(
            fugle_candidates, deadline_mono=start_mono + budget["fugle"],
            cap=8 if opening else FUGLE_MAX_PER_RUN)

    judging = now.hour * 60 + now.minute < 13 * 60 + 29  # 13:29 後不判定
    hits, checked, excluded_checked = [], 0, 0
    source_counts = {"mis": 0, "yahoo": 0, "fugle": 0}
    series_all = state["series"]
    for code, info in effective.items():
        m, yq, fq = by_code.get(code), yahoo_quotes.get(code), fugle_quotes.get(code)
        if m:
            try:
                lots = float(m.get("v") or 0)
            except (TypeError, ValueError):
                continue
            source, name = "mis", m.get("n") or info["name"]
            open_price, high, low = _to_price(m.get("o")), _to_price(m.get("h")), _to_price(m.get("l"))
            price_raw = m.get("z") or (m.get("trade") or {}).get("z")
            try:
                price = float(price_raw)
            except (TypeError, ValueError):
                price = None
        elif yq:
            lots, source, name, price = yq["total_lots"], "yahoo", info["name"], yq["price"]
            open_price = high = low = None
        elif fq:
            lots, source = fq["total_lots"], "fugle"
            name, price = fq.get("name") or info["name"], fq["price"]
            open_price = high = low = None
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
        interval_pct = None
        past = [p for p in series_all[code]
                if p[3] == source and p[2] and now_ts - 330 <= p[0] <= now_ts - 40]
        if past and price:
            interval_pct = round((price - past[0][2]) / past[0][2] * 100, 2)
        # 取樣VWAP：同來源取樣點量差x價格加權（近似，標示於理由）
        sample_vwap, mom5_pct = None, None
        pts = [p for p in series_all[code] if p[3] == source and p[2]]
        if len(pts) >= 3:
            pv = vv = 0.0
            for a, bb in zip(pts, pts[1:]):
                dv = bb[1] - a[1]
                if dv > 0:
                    pv += dv * bb[2]; vv += dv
            if vv > 0:
                sample_vwap = pv / vv
            past5 = [p for p in pts if now_ts - 360 <= p[0] <= now_ts - 240]
            if past5 and price:
                mom5_pct = round((price - past5[0][2]) / past5[0][2] * 100, 2)
        surge = surge_of(mom5_pct, max(d["ratio_1m"] or 0, d["ratio_5m"] or 0),
                         high, low, price)
        hits.append({
            **direction_of(price, prev_close, open_price, high, low, interval_pct,
                           sample_vwap, mom5_pct, surge, _market_cache()),
            "interval_pct": interval_pct,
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

    price_fill = fill_top5_prices(
        fresh[:5], deadline_mono=start_mono + budget["price"]) if fresh else {
        "needed": 0, "filled_fugle": 0, "filled_yahoo": 0,
        "still_missing": 0, "fugle_stopped_reason": None}

    missing = len(effective) - checked
    missing_ratio = missing / len(effective) if effective else 0
    rate_limited = any(s in (403, 429) for s in statuses)
    quota_warn = False
    if rate_limited or missing_ratio > MISSING_DEGRADE_RATIO:
        # 開盤每分鐘取樣不因缺漏跳輪（deadline 已保護）；限流才退避60秒
        if rate_limited:
            state["degrade_until"] = now_ts + 60
        elif not opening:
            state["degrade_until"] = now_ts + 120
        if now_ts - state.get("last_quota_warn", 0) > QUOTA_WARN_COOLDOWN:
            quota_warn = True
            if not dry_run:
                state["last_quota_warn"] = now_ts

    duration = round(time.monotonic() - start_mono, 1)
    result = {
        "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "finished_at": datetime.now(TW_TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "duration_secs": duration, "mis_stats": mis_stats,
        "excluded_financial": {**excluded_meta,
                               "in_universe": sum(1 for c in stocks
                                                  if c in excluded_codes),
                               "checked": 0},
        "universe_count": len(effective), "checked_count": checked,
        "missing_count": missing, "mis_missing_count": len(mis_missing),
        "failed_batches": failed_batches, "http_statuses": statuses,
        "source_counts": source_counts,
        "fallback": {"candidate_count": len(fallback_candidates), **fb_stats},
        "fugle_fallback": {"candidate_count": len(fugle_candidates), **fugle_stats},
        "judging": judging, "dry_run": dry_run, "sampling_mode": sampling_mode,
        "hits_total": len(hits), "hits_fresh": len(fresh),
        "market_filter": _market_cache() if judging else None,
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
        "duration_secs": duration,
        "excluded_financial_count": result["excluded_financial"]["in_universe"],
        "missing": missing, "source_counts": source_counts,
        "fallback": result["fallback"], "fugle_fallback": result["fugle_fallback"],
        "rate_limited": rate_limited,
        "top5": fresh[:5], "hits_fresh": len(fresh), "sampling_mode": sampling_mode,
        "market_filter": result["market_filter"],
        "price_fill": price_fill,
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
