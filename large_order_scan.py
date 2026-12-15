#!/usr/bin/env python3
"""
台股盤中大單監控 — 單筆 300 張以上
- 資料來源：證交所 MIS 即時行情 (免金鑰) 為主；MIS 抓不到的股票用
  Yahoo Finance 備援補價格與累積總量（yahoo_fallback.py，免金鑰）。
  Yahoo 沒有最新一筆張數，備援只能用「5 分鐘總量增加」分支判斷，
  命中標示 source=yahoo。Fugle 逐筆確認走 custom.fugle 連接器
  (surrogate 認證，金鑰不在程式/環境變數裡)，只確認本輪候選股。
- MIS 的 trade.v、Fugle trades 的 size/volume 單位都是「張」
  (2026-12-14 實測)。Fugle trades 只回最近 50 筆，確認窗口有限。
- 注意：13:30 收盤集合競價的 trade.v 是集合撮合量，不是單筆，要排除。
- 監控方式是取樣：每 5 分鐘抓一次當下最新一筆成交量 + 總量變化，會漏掉兩次取樣之間的大單。
  要完整逐筆才需要 Fugle WebSocket (Developer 方案以上) 或券商看盤軟體。
"""
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from yahoo_fallback import fetch_yahoo_many

STATE_PATH = os.path.join(os.path.dirname(__file__), "large_order_state.json")
OUT_PATH = os.path.join(os.path.dirname(__file__), "large_order_latest.json")
THRESHOLD_LOTS = 300  # 張
FUGLE_MAX_PER_RUN = 20  # 每輪最多確認檔數 (免費 60 次/分，節流保護額度)
FUGLE_INTERVAL_SEC = 1.1
# 使用者2026-12-15: 銀行/金控股完全排除；價格分三類報告
# (300元以下 / 300-800元 / 800元以上)；市值>100億元才能編入排榜。
MARKET_CAP_MIN_YI = 100  # 億元，須「超過」100億
SHARES_PATH = os.path.join(os.path.dirname(__file__), "market_shares.json")

def price_group(p):
    if p is None: return None
    if p <= 300: return "300元以下"
    if p <= 800: return "300-800元"
    return "800元以上"

def load_shares():
    """發行股數：market_shares.json（TWSE/TPEx OpenAPI 官方，免金鑰）。"""
    try:
        d=json.load(open(SHARES_PATH,encoding="utf-8"))
        return {c:v["shares"] for c,v in d.get("shares",{}).items()}
    except Exception:
        return {}

# 38 檔個股（排除 ETF 11 檔、2026-12-15 再排除銀行/金控股 6 檔）。
# 之後有 Fugle 金鑰時，改用 Fugle /intraday/tickers 一次拿全市場。
WATCHLIST = [
    # 權值 / AI / 半導體
    ("tse", "2330"), ("tse", "2317"), ("tse", "2454"), ("tse", "2308"),
    ("tse", "2382"), ("tse", "3231"), ("tse", "3037"), ("tse", "3443"),
    ("tse", "3034"), ("tse", "3035"), ("tse", "3017"), ("tse", "2345"),
    ("tse", "3711"), ("tse", "2383"), ("tse", "3008"), ("tse", "3661"),
    ("tse", "6669"), ("tse", "2357"), ("tse", "2376"), ("tse", "2408"),
    ("tse", "2409"), ("tse", "2603"), ("tse", "2609"), ("tse", "2618"),
    ("tse", "1301"), ("tse", "1303"), ("tse", "2002"), ("tse", "1101"),
    ("tse", "1326"), ("tse", "2412"),
    # 上櫃熱門
    ("otc", "8299"), ("tse", "6446"), ("tse", "6515"), ("otc", "6223"),
    ("otc", "5274"), ("otc", "3081"), ("tse", "6805"), ("otc", "3491"),
]

def fetch_mis(items, stats=None):
    """items: list of (ex, code). Return msgArray list.

    防撞牆（2026-12-15）：44 檔單批優先必抓；502/逾時退避重試
    （1s/2s + 抖動，最多 3 次），403/429 限流不重試、立即停並記錄。
    """
    out = []
    for i in range(0, len(items), 80):
        batch = items[i:i+80]
        ex_ch = "|".join(f"{ex}_{code}.tw" for ex, code in batch)
        url = f"https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={ex_ch}&json=1&delay=0"
        for attempt in range(3):
            if stats is not None:
                stats["attempted"] = stats.get("attempted", 0) + 1
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            try:
                with urllib.request.urlopen(req, timeout=12) as r:
                    data = json.loads(r.read().decode("utf-8"))
                out.extend(data.get("msgArray", []))
                if stats is not None:
                    stats["succeeded"] = stats.get("succeeded", 0) + 1
                break
            except urllib.error.HTTPError as e:
                print(f"MIS batch {i} HTTP {e.code}", file=sys.stderr)
                if stats is not None:
                    stats.setdefault("http_statuses", []).append(e.code)
                if e.code in (403, 429):
                    if stats is not None:
                        stats["stopped_reason"] = f"http_{e.code}"
                    return out
            except Exception as e:
                print(f"MIS batch {i} error: {e}", file=sys.stderr)
            if attempt < 2:
                time.sleep((attempt + 1) + random.uniform(0, 0.5))
        else:
            if stats is not None:
                stats["failed_batches"] = stats.get("failed_batches", 0) + 1
    return out

def load_state(today_iso):
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        state = {}
    # 跨日重置 prev_total_lots：今日累積量不能跟前一交易日總量相減，
    # 否則週一第一輪會把開盤累積量誤算成「5 分鐘總量暴增」。
    # 當日第一輪只建立基準（delta=0），從第二輪起才比較 5 分鐘變化。
    if state.get("date") != today_iso:
        state = {"date": today_iso, "prev_total_lots": {}, "seen": state.get("seen", [])}
    return state

def save_state(state):
    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

def fugle_trades(symbol):
    """經 custom.fugle surrogate 認證抓最近逐筆 (size 單位: 張)。"""
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request, read_json_response
    url = f"https://api.fugle.tw/marketdata/v1.0/stock/intraday/trades/{symbol}"
    req = urllib.request.Request(url)
    add_surrogate_to_request(req, "custom.fugle", allowed_hosts=["api.fugle.tw"])
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), _NoRedirect())
    with opener.open(req, timeout=15) as r:
        data = read_json_response(r)
    trades = data.get("data") if isinstance(data, dict) else None
    return trades if isinstance(trades, list) else []

def fugle_quote_price(symbol):
    """價格未知時用 Fugle quote 補價（lastPrice/closePrice）。"""
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request, read_json_response
    url = f"https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/{symbol}"
    req = urllib.request.Request(url)
    add_surrogate_to_request(req, "custom.fugle", allowed_hosts=["api.fugle.tw"])
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), _NoRedirect())
    with opener.open(req, timeout=10) as r:
        data = read_json_response(r)
    return (data.get("lastPrice") or data.get("closePrice"),
            data.get("changePercent"))


def _to_price(v):
    try:
        p = float(v)
        return p if p > 0 else None
    except (TypeError, ValueError):
        return None


def fugle_confirm_hits(hits):
    """只確認候選股: 查最近逐筆有無單筆 >=300 張。回傳 fugle_status。
    額度保護: 每輪最多 20 檔、間隔 1.1 秒; 401/429 立即停止本輪 Fugle。
    Fugle 失敗不影響 MIS 主監控, 未確認的 hit fugle_confirmed=None。"""
    status = {"attempted": 0, "succeeded": 0, "failed": 0,
              "skipped_over_cap": 0, "stopped_reason": None,
              "note": "Fugle trades 只回最近50筆，確認窗口有限"}
    codes = []
    for h in hits:
        if h["code"] not in codes:
            codes.append(h["code"])
    results = {}
    for i, code in enumerate(codes):
        if status["stopped_reason"]:
            results[code] = (None, None, None, None, "Fugle本輪已停止，未確認")
            continue
        if status["attempted"] >= FUGLE_MAX_PER_RUN:
            status["skipped_over_cap"] += 1
            results[code] = (None, None, None, None, "超過每輪確認上限，未確認")
            continue
        if i:
            time.sleep(FUGLE_INTERVAL_SEC)
        status["attempted"] += 1
        try:
            trades = fugle_trades(code)
            status["succeeded"] += 1
            if not trades:
                results[code] = (None, None, None, None, "Fugle無逐筆資料，查不到")
                continue
            top = max(trades, key=lambda t: t.get("size") or 0)
            max_lots = top.get("size") or 0
            ts = top.get("time")
            max_time = (datetime.fromtimestamp(ts / 1e6, timezone(timedelta(hours=8)))
                        .strftime("%H:%M:%S") if isinstance(ts, (int, float)) else None)
            results[code] = (max_lots >= THRESHOLD_LOTS, max_lots, max_time,
                             top.get("price"),
                             f"最近{len(trades)}筆最大單筆{max_lots}張")
        except urllib.error.HTTPError as e:
            status["failed"] += 1
            if e.code in (401, 403, 429):
                status["stopped_reason"] = f"http_{e.code}"
            results[code] = (None, None, None, None, f"Fugle查詢失敗 HTTP {e.code}，未確認")
        except Exception as e:
            status["failed"] += 1
            results[code] = (None, None, None, None, f"Fugle查詢失敗({type(e).__name__})，未確認")
    for h in hits:
        conf, max_lots, max_time, max_price, note = results.get(
            h["code"], (None, None, None, None, "未確認"))
        h["fugle_confirmed"] = conf
        h["fugle_max_lots"] = max_lots
        h["fugle_max_time"] = max_time
        h["fugle_max_price"] = max_price
        h["fugle_note"] = note
    return status

def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    # 測試模式：跳過 MIS、強制走 Yahoo fallback，只印結果，
    # 不寫 state/output，避免污染正式監控狀態。
    force_yahoo_test = "--force-yahoo-test" in argv

    now = datetime.now(timezone(timedelta(hours=8)))
    state = load_state(now.strftime("%Y-%m-%d"))
    prev = state.get("prev_total_lots", {})
    prev_source = state.get("prev_source", {})
    seen = set(state.get("seen", []))

    mis_stats = {"attempted": 0, "succeeded": 0, "failed_batches": 0, "http_statuses": [], "stopped_reason": None}
    msgs = [] if force_yahoo_test else fetch_mis(WATCHLIST, mis_stats)
    by_code = {m.get("c", ""): m for m in msgs if m.get("c")}
    missing = [(ex, code) for ex, code in WATCHLIST if code not in by_code]

    # MIS 缺漏才啟動 Yahoo 備援（全補）
    fallback = {"used": False, "reason": None, "attempted": 0,
                "succeeded": 0, "failed": 0, "skipped_over_cap": 0}
    yahoo_quotes = {}
    if missing:
        fallback["used"] = True
        fallback["reason"] = ("force_yahoo_test" if force_yahoo_test
                              else f"mis_missing_{len(missing)}_of_{len(WATCHLIST)}")
        yahoo_quotes, stats = fetch_yahoo_many(
            [(code, ex) for ex, code in missing], max_requests=len(WATCHLIST))
        fallback.update(stats)

    hits = []
    new_prev = dict(prev)
    new_prev_source = dict(prev_source)
    checked = 0
    source_counts = {"mis": 0, "yahoo": 0}

    for ex, code in WATCHLIST:
        m = by_code.get(code)
        yq = yahoo_quotes.get(code)
        if m:
            source = "mis"
            name = m.get("n", "")
            last_time = m.get("t", "")
            try:
                total_lots = int(float(m.get("v", "0") or 0))
            except Exception:
                total_lots = 0
            try:
                last_lots = int(float((m.get("trade") or {}).get("v", 0) or 0))
            except Exception:
                last_lots = 0
            last_price = m.get("z") or (m.get("trade") or {}).get("z")
            prev_close = m.get("y")
        elif yq:
            source = "yahoo"
            name = ""
            last_time = yq["time"]
            total_lots = yq["total_lots"]
            last_lots = None  # Yahoo 沒有最新一筆張數
            last_price = yq["price"]
            prev_close = None
        else:
            continue
        checked += 1
        source_counts[source] += 1

        # 13:30 是收盤集合競價，不算單筆
        is_close_auction = last_time in ("13:30:00", "13:30")
        # 總量口徑因來源而異：來源切換的那一輪不算 delta，避免假暴增，
        # 只建立新基準，下一輪同來源才比較。
        same_source = prev_source.get(code, "mis") == source
        delta = (total_lots - prev.get(code, total_lots)
                 if code in prev and same_source else 0)
        new_prev[code] = total_lots
        new_prev_source[code] = source

        reason = None
        if not is_close_auction and last_lots is not None and last_lots >= THRESHOLD_LOTS:
            reason = f"最新一筆 {last_lots} 張"
        elif not is_close_auction and delta >= THRESHOLD_LOTS:
            reason = f"5分鐘內總量增加 {delta} 張"
            if source == "yahoo":
                reason += "（Yahoo 備援，無最新一筆張數）"

        if reason:
            key = f"{now.strftime('%Y%m%d')}-{code}-{last_time}-{last_lots}-{round(delta)}-{source}"
            item = {
                "date": now.strftime("%Y-%m-%d"),
                "time": last_time,
                "code": code,
                "name": name,
                "price": last_price,
                "prev_close": prev_close,
                "change_pct": (round((float(last_price) - float(prev_close))
                                      / float(prev_close) * 100, 2)
                               if _to_price(last_price) and _to_price(prev_close)
                               else None),
                "last_lots": last_lots,
                "total_lots": total_lots,
                "delta_lots_5m": delta,
                "reason": reason,
                "source": source,
                "is_close_auction": is_close_auction,
                "fugle_confirmed": None,
                "fugle_max_lots": None,
                "fugle_max_time": None,
                "fugle_max_price": None,
                "fugle_note": "未確認",
            }
            if key not in seen:
                hits.append(item)
                seen.add(key)

    # 價格三類分組＋市值門檻：價格未知者確認後用 fugle_max_price，
    # 仍未知用 Fugle quote 補價，補不到不通知並記錄 suppressed。
    suppressed = []
    candidates = list(hits)
    for h in candidates:
        h["price_value"] = _to_price(h.get("price"))
    SHARES = load_shares()
    fugle_status = fugle_confirm_hits(candidates) if candidates else {
        "attempted": 0, "succeeded": 0, "failed": 0,
        "skipped_over_cap": 0, "stopped_reason": None,
        "note": "本輪無候選股，未呼叫 Fugle"}
    hits = []
    for h in candidates:
        p = h["price_value"] or _to_price(h.get("fugle_max_price"))
        if p is None and not fugle_status.get("stopped_reason"):
            try:
                qp, qchg = fugle_quote_price(h["code"])
                p = _to_price(qp)
                if qchg is not None:
                    h["change_pct"] = qchg
                fugle_status["attempted"] += 1
                if p is not None:
                    h["price"] = p
            except Exception:
                fugle_status["failed"] += 1
        h["price_value"] = p
        if h.get("change_pct") is None and p and _to_price(h.get("prev_close")):
            h["change_pct"] = round((p - float(h["prev_close"]))
                                    / float(h["prev_close"]) * 100, 2)
        h["price_group"] = price_group(p)
        shares = SHARES.get(h["code"])
        h["shares"] = shares
        h["market_cap_yi"] = round(p * shares / 1e8, 1) if (p and shares) else None
        if p is None:
            h["suppressed_reason"] = "價格未知且補不到，不通知"
            suppressed.append(h)
        elif h["market_cap_yi"] is None:
            h["suppressed_reason"] = "市值查不到（無發行股數），保守不編入排榜"
            suppressed.append(h)
        elif h["market_cap_yi"] <= MARKET_CAP_MIN_YI:
            h["suppressed_reason"] = f"市值{h['market_cap_yi']}億元未超過100億元，不編入排榜"
            suppressed.append(h)
        else:
            hits.append(h)

    result = {
        "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "fugle_status": fugle_status,
        "universe_count": len(WATCHLIST),
        "checked_count": checked,
        "missing_count": len(WATCHLIST) - checked,
        "source_counts": source_counts,
        "mis_status": mis_stats,
        "fallback": fallback,
        "price_groups": ["300元以下", "300-800元", "800元以上"],
        "market_cap_min_yi": MARKET_CAP_MIN_YI,
        "hits_by_group": {g: [h for h in hits if h.get("price_group") == g]
                          for g in ["300元以下", "300-800元", "800元以上"]},
        "hits": hits,
        "suppressed": suppressed,
        "note": "取樣監控：每 5 分鐘抓一次最新一筆，兩次取樣之間的大單可能漏掉。13:30 收盤集合競價已排除。source=yahoo 為備援資料，無最新一筆張數，只能看總量變化。銀行/金控股完全排除；通知依價格分三類（300元以下/300-800元/800元以上）分組，市值須超過100億元才編入，價格未知或市值未過門檻記錄於 suppressed。",
    }
    if force_yahoo_test:
        result["test_mode"] = "force_yahoo_dry_run_no_state_written"
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result

    state["prev_total_lots"] = new_prev
    state["prev_source"] = new_prev_source
    state["seen"] = list(seen)[-500:]
    save_state(state)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result

if __name__ == "__main__":
    main()
