#!/usr/bin/env python3
"""
台股盤中大單監控 — 單筆 300 張以上
- 資料來源：證交所 MIS 即時行情 (免金鑰) 為主；MIS 抓不到的股票用
  Yahoo Finance 備援補價格與累積總量（yahoo_fallback.py，免金鑰）。
  Yahoo 沒有最新一筆張數，備援只能用「5 分鐘總量增加」分支判斷，
  命中標示 source=yahoo。Fugle 逐筆 (有金鑰時用來確認)。
- 300 張 = 300,000 股。MIS 的 trade.v 單位是「張」，Fugle trades 的 volume 單位是「股」。
- 注意：13:30 收盤集合競價的 trade.v 是集合撮合量，不是單筆，要排除。
- 監控方式是取樣：每 5 分鐘抓一次當下最新一筆成交量 + 總量變化，會漏掉兩次取樣之間的大單。
  要完整逐筆才需要 Fugle WebSocket (Developer 方案以上) 或券商看盤軟體。
"""
import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from yahoo_fallback import fetch_yahoo_many

STATE_PATH = os.path.join(os.path.dirname(__file__), "large_order_state.json")
OUT_PATH = os.path.join(os.path.dirname(__file__), "large_order_latest.json")
THRESHOLD_LOTS = 300  # 張
THRESHOLD_SHARES = 300_000  # 股

# 先鎖定最常出現 300 張以上單筆的標的 + ETF，避免一次掃 1700 檔超過 MIS 上限。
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
    ("tse", "1326"), ("tse", "2412"), ("tse", "2881"), ("tse", "2882"),
    ("tse", "2886"), ("tse", "2891"), ("tse", "2892"), ("tse", "2883"),
    # ETF / 正反向
    ("tse", "0050"), ("tse", "0056"), ("tse", "00878"), ("tse", "00919"),
    ("tse", "00631L"), ("tse", "00632R"), ("tse", "00685L"), ("tse", "00940"),
    ("tse", "00929"), ("tse", "00981A"), ("tse", "00406A"),
    # 上櫃熱門
    ("otc", "8299"), ("tse", "6446"), ("tse", "6515"), ("otc", "6223"),
    ("otc", "5274"), ("otc", "3081"), ("tse", "6805"), ("otc", "3491"),
]

def fetch_mis(items):
    """items: list of (ex, code). Return msgArray list."""
    out = []
    # MIS 一次最多約 100 檔，分批
    for i in range(0, len(items), 80):
        batch = items[i:i+80]
        ex_ch = "|".join(f"{ex}_{code}.tw" for ex, code in batch)
        url = f"https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={ex_ch}&json=1&delay=0"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.loads(r.read().decode("utf-8"))
            out.extend(data.get("msgArray", []))
        except Exception as e:
            print(f"MIS batch {i} error: {e}", file=sys.stderr)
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

def fugle_confirm(api_key, symbol, min_shares=THRESHOLD_SHARES):
    """有金鑰時，用 Fugle /intraday/trades 確認最近逐筆有無單筆 >=300 張。"""
    try:
        url = f"https://api.fugle.tw/marketdata/v1.0/stock/intraday/trades/{symbol}"
        req = urllib.request.Request(url, headers={"X-API-KEY": api_key, "User-Agent": "Muse/1.0"})
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.loads(r.read().decode("utf-8"))
        hits = []
        for t in data.get("data", {}).get("trades", []) if isinstance(data.get("data"), dict) else []:
            vol = t.get("volume") or t.get("size") or 0
            if vol >= min_shares:
                hits.append({
                    "time": t.get("time") or t.get("at"),
                    "price": t.get("price"),
                    "volume_shares": vol,
                    "volume_lots": vol / 1000,
                    "bid_ask": t.get("bidAsk"),
                })
        return hits
    except Exception as e:
        return [{"error": str(e)}]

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

    msgs = [] if force_yahoo_test else fetch_mis(WATCHLIST)
    by_code = {m.get("c", ""): m for m in msgs if m.get("c")}
    missing = [(ex, code) for ex, code in WATCHLIST if code not in by_code]

    # MIS 缺漏才啟動 Yahoo 備援（55 檔全補，上限 55 次請求）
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
    api_key = os.environ.get("FUGLE_API_KEY", "").strip()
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
        elif yq:
            source = "yahoo"
            name = ""
            last_time = yq["time"]
            total_lots = yq["total_lots"]
            last_lots = None  # Yahoo 沒有最新一筆張數
            last_price = yq["price"]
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
                "last_lots": last_lots,
                "total_lots": total_lots,
                "delta_lots_5m": delta,
                "reason": reason,
                "source": source,
                "is_close_auction": is_close_auction,
                "fugle_confirmed": None,
            }
            if api_key:
                item["fugle_confirmed"] = fugle_confirm(api_key, code)
            if key not in seen:
                hits.append(item)
                seen.add(key)

    result = {
        "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "universe_count": len(WATCHLIST),
        "checked_count": checked,
        "missing_count": len(WATCHLIST) - checked,
        "source_counts": source_counts,
        "fallback": fallback,
        "hits": hits,
        "note": "取樣監控：每 5 分鐘抓一次最新一筆，兩次取樣之間的大單可能漏掉。13:30 收盤集合競價已排除。source=yahoo 為備援資料，無最新一筆張數，只能看總量變化。",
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
