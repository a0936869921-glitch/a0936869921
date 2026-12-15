#!/usr/bin/env python3
"""
全市場盤中量能爆增監控 — 定時回報（--report）：今日累積量 >= 昨日量 3 倍且 OBV 正成長
- 2026-12-14 起取消每 5 分鐘即時通知，改為開盤前 08:50 報前一交易日結果（--report-prev）與收盤前 10 分鐘（13:20）報當日
  各回報一次（--report 模式，輸出 volume_surge_report_latest.json）；
  OBV 正成長 = 最新 OBV > 20 日前、> OBV 20 日均線、> 5 日前，今日盤中估算。
  無 --report 的舊模式（>2 倍、同檔一天一次）保留供記錄，不再通知。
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
import random
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone, timedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BASELINE_PATH = os.path.join(BASE_DIR, "volume_surge_baseline.json")
STATE_PATH = os.path.join(BASE_DIR, "volume_surge_state.json")
OUT_PATH = os.path.join(BASE_DIR, "volume_surge_latest.json")
REPORT_OUT_PATH = os.path.join(BASE_DIR, "volume_surge_report_latest.json")
REPORT_PREV_OUT_PATH = os.path.join(BASE_DIR, "volume_surge_report_prev_latest.json")
REPORT_RATIO_THRESHOLD = 3.0  # 定時回報：今日總量 >= 昨日量 3 倍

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
            data = json.loads(http_get(url, timeout=12))
            return data.get("msgArray", [])
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (403, 429):
                break  # 限流不重試、不硬打（2026-12-15 防撞牆）
            if attempt < 2:
                time.sleep((attempt + 1) + random.uniform(0, 0.5))
        except Exception as e:
            last_err = e
            if attempt < 2:
                time.sleep((attempt + 1) + random.uniform(0, 0.5))
    print(f"MIS batch {batch[0][1]}.. error: {last_err}", file=sys.stderr)
    return None


def fetch_mis(items):
    """items: list of (ex, code)。回傳 (msgArray, failed_batch_count)。"""
    from concurrent.futures import ThreadPoolExecutor
    batches = [items[i:i + 80] for i in range(0, len(items), 80)]
    out = []
    failed = 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = []
        for batch in batches:  # 錯峰+抖動啟動，避免同秒齊打 MIS
            futures.append(pool.submit(_fetch_mis_batch, batch))
            time.sleep(0.15 + random.uniform(0, 0.1))
        for result in (f.result() for f in futures):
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



def _num(v):
    try:
        return float(str(v).replace(",", ""))
    except (TypeError, ValueError):
        return None


def fetch_yahoo_daily(code, market):
    """Yahoo 日K（免金鑰）近6個月，供候選股 OBV 計算。回傳 candles 或 None。"""
    suffix = ".TW" if market == "TWSE" or code in MIS_TSE_EXCEPTIONS else ".TWO"
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{code}{suffix}"
           "?interval=1d&range=6mo")
    try:
        data = json.loads(http_get(url, timeout=15))
    except Exception as e:
        print(f"Yahoo daily {code} error: {e}", file=sys.stderr)
        return None
    result = (data.get("chart") or {}).get("result") or []
    if not result:
        return None
    r0 = result[0]
    quote = ((r0.get("indicators") or {}).get("quote") or [{}])[0]
    candles = []
    for i, ts in enumerate(r0.get("timestamp") or []):
        close = (quote.get("close") or [None] * (i + 1))[i]
        vol = (quote.get("volume") or [None] * (i + 1))[i]
        if close is None:
            continue
        candles.append({
            "date": datetime.fromtimestamp(ts, TW_TZ).strftime("%Y-%m-%d"),
            "close": float(close),
            "volume_lots": round((vol or 0) / 1000, 1),
        })
    return candles or None


def fetch_official_daily(code, market, now):
    """官方月歷史日K（近3個月）備援：上市 STOCK_DAY、上櫃 tradingStock。"""
    candles = []
    for back in (2, 1, 0):
        y = now.year + (now.month - 1 - back) // 12
        m = (now.month - 1 - back) % 12 + 1
        try:
            if market == "TWSE":
                url = ("https://www.twse.com.tw/exchangeReport/STOCK_DAY"
                       f"?response=json&date={y}{m:02d}01&stockNo={code}")
                rows = json.loads(http_get(url, timeout=15)).get("data") or []
                for r in rows:
                    close, shares = _num(r[6]), _num(r[1])
                    if close is None:
                        continue
                    d = r[0].split("/")
                    candles.append({"date": f"{int(d[0]) + 1911}-{d[1]}-{d[2]}",
                                    "close": close,
                                    "volume_lots": round((shares or 0) / 1000, 1)})
            else:
                url = ("https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock"
                       f"?code={code}&date={y}/{m:02d}/01&id=&response=json")
                data = json.loads(http_get(url, timeout=15))
                rows = ((data.get("tables") or [{}])[0].get("data")) or []
                for r in rows:
                    close, lots = _num(r[6]), _num(r[1])
                    if close is None:
                        continue
                    d = r[0].split("/")
                    candles.append({"date": f"{int(d[0]) + 1911}-{d[1]}-{d[2]}",
                                    "close": close, "volume_lots": lots or 0})
        except Exception as e:
            print(f"official daily {code} {y}-{m:02d} error: {e}", file=sys.stderr)
    by_date = {c["date"]: c for c in candles}
    return [by_date[d] for d in sorted(by_date)] or None


def obv_trend(code, market, today_iso, price, today_lots, now, intraday=True):
    """OBV 正成長判定：最新 > 20日前、> OBV 20日均線、> 5日前。
    今日以盤中現價/累積量估算（標示 intraday_estimate）。"""
    candles = fetch_yahoo_daily(code, market)
    source = "yahoo_daily"
    if not candles or len(candles) < 41:
        official = fetch_official_daily(code, market, now)
        if official and (not candles or len(official) > len(candles)):
            candles, source = official, "official_daily"
    if not candles or len(candles) < 41 or price is None:
        return {"obv_ok": None, "obv_source": source,
                "obv_note": "日線資料不足，無法判定 OBV 趨勢"}
    candles = [c for c in candles if c["date"] <= today_iso]
    if len(candles) < 41:
        return {"obv_ok": None, "obv_source": source,
                "obv_note": "日線資料不足，無法判定 OBV 趨勢"}
    if candles[-1]["date"] == today_iso:
        candles[-1] = {"date": today_iso, "close": price, "volume_lots": today_lots}
    elif candles[-1]["date"] < today_iso:
        candles.append({"date": today_iso, "close": price, "volume_lots": today_lots})
    obv, acc = [], 0.0
    for i, c in enumerate(candles):
        if i > 0:
            acc += (1 if c["close"] > candles[i - 1]["close"]
                    else -1 if c["close"] < candles[i - 1]["close"] else 0) * (c["volume_lots"] or 0)
        obv.append(acc)
    last = len(obv) - 1
    sma20 = sum(obv[last - 19:last + 1]) / 20
    ok = obv[last] > obv[last - 20] and obv[last] > sma20 and obv[last] > obv[last - 5]
    return {
        "obv_ok": ok, "obv_source": source, "intraday_estimate": intraday,
        "obv_value": round(obv[last], 1), "obv_20d_ago": round(obv[last - 20], 1),
        "obv_5d_ago": round(obv[last - 5], 1), "obv_sma20": round(sma20, 1),
        "obv_note": ("OBV 正成長（最新 > 20日前、> 20日均線、> 5日前"
                     + ("；今日盤中估算）" if intraday else "；日線收盤計算）")
                     if ok else "OBV 未呈正成長趨勢"
                     + ("（今日盤中估算）" if intraday else "（日線收盤計算）")),
    }



def fetch_market_day(date_iso):
    """官方全市場單日收盤行情：上市 MI_INDEX、上櫃 afterTrading/otc。
    回傳 {code: {name, market, lots, close}}；非交易日回傳空 dict。"""
    y, m, d = date_iso.split("-")
    out = {}
    try:
        url = ("https://www.twse.com.tw/exchangeReport/MI_INDEX"
               f"?response=json&date={y}{m}{d}&type=ALLBUT0999")
        data = json.loads(http_get(url, timeout=30))
        for t in data.get("tables") or []:
            fields = t.get("fields") or []
            if "證券代號" in fields and "成交股數" in fields:
                ci, ni = fields.index("證券代號"), fields.index("證券名稱")
                vi, pi = fields.index("成交股數"), fields.index("收盤價")
                for r in t.get("data") or []:
                    code = str(r[ci]).strip()
                    if not CODE_RE.match(code) or str(r[ni]).endswith("-DR"):
                        continue
                    shares, close = _num(r[vi]), _num(r[pi])
                    if shares is None:
                        continue
                    out[code] = {"name": str(r[ni]).strip(), "market": "TWSE",
                                 "lots": round(shares / 1000, 1), "close": close}
    except Exception as e:
        print(f"MI_INDEX {date_iso} error: {e}", file=sys.stderr)
    try:
        url = ("https://www.tpex.org.tw/www/zh-tw/afterTrading/otc"
               f"?date={y}/{m}/{d}&type=EW&response=json")
        data = json.loads(http_get(url, timeout=30))
        for t in data.get("tables") or []:
            fields = [str(f).strip() for f in (t.get("fields") or [])]
            if "代號" in fields and "成交股數" in fields:
                ci, ni = fields.index("代號"), fields.index("名稱")
                vi, pi = fields.index("成交股數"), fields.index("收盤")
                for r in t.get("data") or []:
                    code = str(r[ci]).strip()
                    if not CODE_RE.match(code) or code in out or str(r[ni]).endswith("-DR"):
                        continue
                    shares, close = _num(r[vi]), _num(r[pi])
                    if shares is None:
                        continue
                    out[code] = {"name": str(r[ni]).strip(), "market": "TPEx",
                                 "lots": round(shares / 1000, 1), "close": close}
    except Exception as e:
        print(f"TPEx otc {date_iso} error: {e}", file=sys.stderr)
    return out


def run_report_prev(now):
    """08:50 前一交易日回報：前日總量 >= 再前日 3 倍且 OBV 正成長（收盤計算）。"""
    today_iso = now.strftime("%Y-%m-%d")
    baseline, _ = load_baseline(today_iso)
    report_date = baseline.get("baseline_date")
    stocks = baseline["stocks"]
    # 再前一交易日：由 report_date 往前找第一個有全市場資料的日子
    from datetime import date as _date
    base_date, base = None, {}
    cursor = _date.fromisoformat(report_date)
    for _ in range(10):
        cursor -= timedelta(days=1)
        if cursor.weekday() >= 5:
            continue
        base = fetch_market_day(cursor.isoformat())
        if len(base) > 500:
            base_date = cursor.isoformat()
            break
    hits = []
    for code, info in stocks.items():
        b = base.get(code)
        if not b:
            continue
        report_lots, base_lots = info["prev_lots"], b["lots"]
        if base_lots < MIN_PREV_LOTS or report_lots < MIN_TODAY_LOTS:
            continue
        ratio = report_lots / base_lots if base_lots else 0
        if ratio < REPORT_RATIO_THRESHOLD:
            continue
        price = _num(info.get("prev_close"))
        change_pct = (round((price - b["close"]) / b["close"] * 100, 2)
                      if price and b.get("close") else None)
        hits.append({
            "code": code, "name": info["name"], "market": info["market"],
            "time": report_date, "price": price, "change_pct": change_pct,
            "today_lots": report_lots, "prev_lots": base_lots,
            "ratio": round(ratio, 2), "source": "official_daily",
        })
    hits.sort(key=lambda h: h["ratio"], reverse=True)
    from concurrent.futures import ThreadPoolExecutor
    def _obv(h):
        return obv_trend(h["code"], h["market"], report_date,
                         h["price"], h["today_lots"], now, intraday=False)
    if hits:
        with ThreadPoolExecutor(max_workers=4) as pool:
            for h, o in zip(hits, pool.map(_obv, hits)):
                h.update(o)
    result = {
        "mode": "report_prev",
        "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "report_date": report_date,
        "baseline_date": base_date,
        "universe_count": len(stocks),
        "checked_count": len(base),
        "missing_count": len(stocks) - len(base),
        "thresholds": {
            "ratio_gte": REPORT_RATIO_THRESHOLD,
            "min_prev_lots": MIN_PREV_LOTS,
            "min_today_lots": MIN_TODAY_LOTS,
            "obv": "最新OBV > 20日前 且 > OBV 20日均線 且 > 5日前（日線收盤計算）",
        },
        "candidates_3x": hits,
        "hits": [h for h in hits if h.get("obv_ok")],
        "note": f"前一交易日（{report_date}）回報：總量 >= 再前一交易日（{base_date}）3 倍（再前日量>=200張、前日量>=500張）且 OBV 正成長才列入 hits；價格為前日收盤，OBV 以日線收盤計算。非投資建議。",
    }
    with open(REPORT_PREV_OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    # 測試模式：模擬 MIS 全缺漏，只對指定/前幾檔走 Yahoo fallback，
    # 不寫 state/output，避免污染正式監控狀態。
    force_yahoo_test = "--force-yahoo-test" in argv
    report_mode = "--report" in argv
    test_limit = 5
    for a in argv:
        if a.startswith("--test-limit="):
            test_limit = int(a.split("=", 1)[1])

    now = datetime.now(TW_TZ)
    if "--report-prev" in argv:
        return run_report_prev(now)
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
            price = _num(m.get("z")) or _num((m.get("trade") or {}).get("z"))
            prev_close = _num(m.get("y")) or _num(info.get("prev_close"))
        elif yq:
            today_lots = yq["total_lots"]
            source = "yahoo"
            name = info["name"]
            time_str = yq["time"]
            price = yq["price"]
            prev_close = _num(info.get("prev_close"))
        else:
            continue
        checked += 1
        source_counts[source] += 1
        prev_lots = info["prev_lots"]
        if prev_lots < MIN_PREV_LOTS or today_lots < MIN_TODAY_LOTS:
            continue
        ratio = today_lots / prev_lots if prev_lots else 0
        if report_mode:
            if ratio >= REPORT_RATIO_THRESHOLD:
                change_pct = (round((price - prev_close) / prev_close * 100, 2)
                              if price and prev_close else None)
                hits.append({
                    "code": code, "name": name, "market": info["market"],
                    "time": time_str, "price": price, "change_pct": change_pct,
                    "today_lots": today_lots, "prev_lots": prev_lots,
                    "ratio": round(ratio, 2), "source": source,
                })
            continue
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
    if report_mode:
        # 只對通過 3 倍量能的候選股算 OBV，控制請求量（4 路並行）
        from concurrent.futures import ThreadPoolExecutor
        def _obv(h):
            return obv_trend(h["code"], h["market"], today_iso,
                             h["price"], h["today_lots"], now)
        if hits:
            with ThreadPoolExecutor(max_workers=4) as pool:
                for h, o in zip(hits, pool.map(_obv, hits)):
                    h.update(o)
        matched = [h for h in hits if h.get("obv_ok")]
        result = {
            "mode": "report",
            "checked_at": now.strftime("%Y-%m-%d %H:%M:%S"),
            "baseline_date": baseline.get("baseline_date"),
            "baseline_stale": bool(baseline.get("stale")),
            "universe_count": len(stocks),
            "checked_count": checked,
            "missing_count": len(stocks) - checked,
            "failed_batches": failed_batches,
            "source_counts": source_counts,
            "fallback": fallback,
            "thresholds": {
                "ratio_gte": REPORT_RATIO_THRESHOLD,
                "min_prev_lots": MIN_PREV_LOTS,
                "min_today_lots": MIN_TODAY_LOTS,
                "obv": "最新OBV > 20日前 且 > OBV 20日均線 且 > 5日前（今日盤中估算）",
            },
            "candidates_3x": hits,
            "hits": matched,
            "note": "定時回報模式：今日累積總量 >= 昨日量 3 倍（昨日量>=200張、今日量>=500張）且 OBV 正成長才列入 hits；OBV 今日以現價/累積量盤中估算，正式以收盤為準。非投資建議。",
        }
        with open(REPORT_OUT_PATH, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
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
