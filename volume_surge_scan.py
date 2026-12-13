#!/usr/bin/env python3
"""
全市場盤中量能爆增監控 — 今日累積量 > 昨日成交量 2 倍
- 範圍：上市+上櫃 4 碼普通股（排除 ETF/ETN/權證/TDR），約 1,900 多檔。
- 基準：前一交易日成交量，來自證交所 STOCK_DAY_ALL 與櫃買中心
  tpex_mainboard_daily_close_quotes 的最新收盤行情，每日第一次執行時抓取並快取，
  同日重跑直接用快取，跨日自動更新。盤中執行時最新收盤行情即前一交易日。
- 盤中：證交所 MIS 即時行情批次抓取今日累積量（80 檔一批），免金鑰。
  MIS 缺漏且昨日量達門檻的股票，用 Yahoo Finance 備援補價格與累積總量
  （yahoo_fallback.py，免金鑰；單輪上限 200 次請求、4 路並行，
  優先補昨日量大的股票），命中標示 source=yahoo。
- 噪音控制：昨日量 >= 200 張且今日量 >= 500 張才通知，避免冷門股小量假爆量
  （昨日量中位數約 207 張，門檻約篩掉一半冷門股）。
- 同一檔同一天只通知一次（state 去重，跨日重置）。
- 取樣監控：配合排程每 5 分鐘檢查一次，通知延遲上限約 5 分鐘，非逐筆即時。
"""
import csv
import io
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone, timedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BASELINE_PATH = os.path.join(BASE_DIR, "volume_surge_baseline.json")
STATE_PATH = os.path.join(BASE_DIR, "volume_surge_state.json")
OUT_PATH = os.path.join(BASE_DIR, "volume_surge_latest.json")

RATIO_THRESHOLD = 2.0
MIN_PREV_LOTS = 200   # 昨日量門檻（張）
MIN_TODAY_LOTS = 500  # 今日量門檻（張）
CODE_RE = re.compile(r"^[1-9][0-9]{3}$")  # 4 碼普通股，排除 00 開頭 ETF/ETN
# 這 3 檔雖在櫃買清單，MIS 實際用 tse_ 前綴（2026-12-12 驗證）
MIS_TSE_EXCEPTIONS = {"6446", "6515", "6805"}
TW_TZ = timezone(timedelta(hours=8))
YAHOO_MAX_REQUESTS = 200  # 單輪 Yahoo 備援請求上限，避免打爆非官方介面

sys.path.insert(0, BASE_DIR)
from yahoo_fallback import fetch_yahoo_many


def http_get(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8")


def roc_to_iso(roc_date):
    """1151211 -> 2026-12-11"""
    roc_date = str(roc_date).strip()
    year = int(roc_date[:-4]) + 1911
    return f"{year:04d}-{roc_date[-4:-2]}-{roc_date[-2:]}"


def fetch_baseline():
    """抓最新收盤行情作為昨日量基準。回傳 (baseline_date, stocks dict)。"""
    stocks = {}
    dates = []

    # 上市：證交所 STOCK_DAY_ALL（CSV，成交股數）
    text = http_get("https://www.twse.com.tw/exchangeReport/STOCK_DAY_ALL?response=open_data")
    for row in csv.DictReader(io.StringIO(text)):
        code = (row.get("證券代號") or "").strip()
        name = (row.get("證券名稱") or "").strip()
        if not CODE_RE.match(code) or name.endswith("-DR"):
            continue
        try:
            shares = float((row.get("成交股數") or "0").replace(",", ""))
        except ValueError:
            continue
        stocks[code] = {
            "name": name,
            "market": "TWSE",
            "prev_lots": round(shares / 1000, 1),
            "prev_close": row.get("收盤價"),
        }
        dates.append(row.get("日期"))

    # 上櫃：櫃買中心每日收盤行情（JSON，TradingShares）
    data = json.loads(http_get("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes"))
    for row in data:
        code = (row.get("SecuritiesCompanyCode") or "").strip()
        name = (row.get("CompanyName") or "").strip()
        if not CODE_RE.match(code) or name.endswith("-DR") or code in stocks:
            continue
        try:
            shares = float(str(row.get("TradingShares") or "0").replace(",", ""))
        except ValueError:
            continue
        stocks[code] = {
            "name": name,
            "market": "TPEx",
            "prev_lots": round(shares / 1000, 1),
            "prev_close": row.get("Close"),
        }
        dates.append(row.get("Date"))

    if not stocks or not dates:
        raise RuntimeError("baseline fetch returned no stocks")
    # 兩邊日期應一致，取最常見的
    roc_date = max(set(dates), key=dates.count)
    return roc_to_iso(roc_date), stocks


def load_baseline(today_iso):
    """同日快取直接用；跨日或無快取時重新抓。抓失敗時退回舊快取。"""
    cached = None
    try:
        with open(BASELINE_PATH, "r", encoding="utf-8") as f:
            cached = json.load(f)
    except Exception:
        cached = None
    if cached and cached.get("fetched_for_date") == today_iso and cached.get("stocks"):
        return cached, False
    try:
        baseline_date, stocks = fetch_baseline()
        fresh = {
            "fetched_for_date": today_iso,
            "baseline_date": baseline_date,
            "source": "TWSE STOCK_DAY_ALL + TPEx tpex_mainboard_daily_close_quotes",
            "stock_count": len(stocks),
            "stocks": stocks,
        }
        with open(BASELINE_PATH, "w", encoding="utf-8") as f:
            json.dump(fresh, f, ensure_ascii=False)
        return fresh, True
    except Exception as e:
        if cached and cached.get("stocks"):
            print(f"baseline fetch failed, using stale cache: {e}", file=sys.stderr)
            cached["stale"] = True
            return cached, False
        raise


def _fetch_mis_batch(batch):
    ex_ch = "|".join(f"{ex}_{code}.tw" for ex, code in batch)
    url = f"https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={ex_ch}&json=1&delay=0"
    last_err = None
    for attempt in range(3):
        try:
            data = json.loads(http_get(url, timeout=15))
            return data.get("msgArray", [])
        except Exception as e:
            last_err = e
            time.sleep(0.5 * (attempt + 1))
    print(f"MIS batch {batch[0][1]}.. error: {last_err}", file=sys.stderr)
    return None


def fetch_mis(items):
    """items: list of (ex, code)。回傳 (msgArray, failed_batch_count)。"""
    from concurrent.futures import ThreadPoolExecutor
    batches = [items[i:i + 80] for i in range(0, len(items), 80)]
    out = []
    failed = 0
    with ThreadPoolExecutor(max_workers=5) as pool:
        for result in pool.map(_fetch_mis_batch, batches):
            if result is None:
                failed += 1
            else:
                out.extend(result)
    return out, failed


def load_state(today_iso):
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        state = {}
    if state.get("date") != today_iso:
        state = {"date": today_iso, "notified": []}
    return state


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    # 測試模式：模擬 MIS 全缺漏，只對指定/前幾檔走 Yahoo fallback，
    # 不寫 state/output，避免污染正式監控狀態。
    force_yahoo_test = "--force-yahoo-test" in argv
    test_limit = 5
    for a in argv:
        if a.startswith("--test-limit="):
            test_limit = int(a.split("=", 1)[1])

    now = datetime.now(TW_TZ)
    today_iso = now.strftime("%Y-%m-%d")

    baseline, refreshed = load_baseline(today_iso)
    stocks = baseline["stocks"]

    items = []
    for code, info in stocks.items():
        if code in MIS_TSE_EXCEPTIONS or info["market"] == "TWSE":
            ex = "tse"
        else:
            ex = "otc"
        items.append((ex, code))

    if force_yahoo_test:
        msgs, failed_batches = [], 0
    else:
        msgs, failed_batches = fetch_mis(items)
    by_code = {m.get("c", ""): m for m in msgs}

    # MIS 缺漏、且昨日量達門檻（才可能命中）的股票才用 Yahoo 補，
    # 依昨日量由大到小優先，單輪上限 YAHOO_MAX_REQUESTS 次。
    mis_missing = [c for c in stocks if c not in by_code]
    fallback_candidates = sorted(
        (c for c in mis_missing if stocks[c]["prev_lots"] >= MIN_PREV_LOTS),
        key=lambda c: stocks[c]["prev_lots"], reverse=True)
    if force_yahoo_test:
        # 測試只抓前 test_limit 檔候選（必含上市與上櫃代表時由呼叫端挑選）
        fallback_candidates = fallback_candidates[:test_limit]
    fallback = {"used": False, "reason": None, "attempted": 0,
                "succeeded": 0, "failed": 0, "skipped_over_cap": 0,
                "candidate_count": len(fallback_candidates)}
    yahoo_quotes = {}
    if fallback_candidates:
        fallback["used"] = True
        fallback["reason"] = ("force_yahoo_test" if force_yahoo_test
                              else f"mis_missing_{len(mis_missing)}_of_{len(stocks)}")
        yahoo_quotes, stats = fetch_yahoo_many(
            [(c, stocks[c]["market"]) for c in fallback_candidates],
            max_requests=YAHOO_MAX_REQUESTS)
        fallback.update(stats)

    state = load_state(today_iso)
    notified = set(state.get("notified", []))
    hits = []
    checked = 0
    source_counts = {"mis": 0, "yahoo": 0}
    for code, info in stocks.items():
        m = by_code.get(code)
        yq = yahoo_quotes.get(code)
        if m:
            try:
                today_lots = float(m.get("v") or 0)
            except (TypeError, ValueError):
                continue
            source = "mis"
            name = m.get("n") or info["name"]
            time_str = m.get("t", "")
            price = m.get("z") or (m.get("trade") or {}).get("z")
        elif yq:
            today_lots = yq["total_lots"]
            source = "yahoo"
            name = info["name"]
            time_str = yq["time"]
            price = yq["price"]
        else:
            continue
        checked += 1
        source_counts[source] += 1
        prev_lots = info["prev_lots"]
        if prev_lots < MIN_PREV_LOTS or today_lots < MIN_TODAY_LOTS:
            continue
        ratio = today_lots / prev_lots if prev_lots else 0
        if ratio > RATIO_THRESHOLD and code not in notified:
            hits.append({
                "code": code,
                "name": name,
                "market": info["market"],
                "time": time_str,
                "price": price,
                "today_lots": today_lots,
                "prev_lots": prev_lots,
                "ratio": round(ratio, 2),
                "source": source,
            })
            notified.add(code)

    hits.sort(key=lambda h: h["ratio"], reverse=True)
    result = {
        "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "baseline_date": baseline.get("baseline_date"),
        "baseline_refreshed": refreshed,
        "baseline_stale": bool(baseline.get("stale")),
        "universe_count": len(stocks),
        "checked_count": checked,
        "missing_count": len(stocks) - checked,
        "mis_missing_count": len(mis_missing),
        "failed_batches": failed_batches,
        "source_counts": source_counts,
        "fallback": fallback,
        "thresholds": {
            "ratio_gt": RATIO_THRESHOLD,
            "min_prev_lots": MIN_PREV_LOTS,
            "min_today_lots": MIN_TODAY_LOTS,
        },
        "hits": hits,
        "note": "取樣監控：每 5 分鐘檢查一次，今日累積量 > 昨日量 2 倍才命中，同一檔同一天只通知一次；通知延遲上限約 5 分鐘，非逐筆即時。source=yahoo 為 MIS 缺漏時的備援資料。",
    }
    if force_yahoo_test:
        result["test_mode"] = "force_yahoo_dry_run_no_state_written"
        # 測試模式附上實際抓到的 Yahoo 報價供驗證
        result["yahoo_test_quotes"] = yahoo_quotes
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result

    state["notified"] = sorted(notified)
    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result


if __name__ == "__main__":
    main()
