#!/usr/bin/env python3
"""
歷史日資料備援 / 交叉驗證（全部免註冊、免金鑰）。

使用者限制（2026-12-12）：只用免註冊、免 API key 的備用來源。
- FinMind TaiwanStockPrice：2026-12-12 實測免 token 可抓日收盤價/量，
  故保留為非關鍵路徑的交叉驗證來源。本 script 不讀取、不需要任何
  token；若 FinMind 之後改為必須註冊/token 才能用，應停用本來源，
  不要要求使用者註冊。
- 證交所 STOCK_DAY（上市個股各日成交資訊）與櫃買中心
  afterTrading/tradingStock（上櫃個股日成交資訊）：官方開放資料，
  免金鑰，可作為 OBV/布林篩選與量能基準的官方歷史備援。

用途：
- 供 OBV/布林篩選抓日收盤價/量（逐檔請求，適合候選股子集，
  不適合免費額度下一次掃全市場 1,900 多檔）。
- 與 volume_surge_baseline.json 的昨日量/收盤價交叉驗證一致性。

用法：
  python3 finmind_backup.py 2330 8299 [--start=2026-09-01] [--end=2026-12-12]
  python3 finmind_backup.py --compare-baseline 2330 8299 6446 5274
"""
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BASELINE_PATH = os.path.join(BASE_DIR, "volume_surge_baseline.json")
TW_TZ = timezone(timedelta(hours=8))


def http_get_json(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_finmind_daily(code, start_date, end_date):
    """FinMind 日資料（免 token）。回傳 list of dict，失敗回傳 []。"""
    url = ("https://api.finmindtrade.com/api/v4/data"
           f"?dataset=TaiwanStockPrice&data_id={code}"
           f"&start_date={start_date}&end_date={end_date}")
    try:
        data = http_get_json(url)
    except Exception as e:
        print(f"FinMind {code} error: {e}", file=sys.stderr)
        return []
    rows = []
    for r in data.get("data") or []:
        rows.append({
            "date": r.get("date"),
            "code": code,
            "open": r.get("open"),
            "high": r.get("max"),
            "low": r.get("min"),
            "close": r.get("close"),
            "volume_shares": r.get("Trading_Volume"),
            "volume_lots": round((r.get("Trading_Volume") or 0) / 1000, 1),
            "source": "finmind_no_token",
        })
    return rows


def fetch_twse_daily(code, yyyymm):
    """證交所 STOCK_DAY：上市個股某月各日成交資訊（官方，免金鑰）。"""
    url = ("https://www.twse.com.tw/exchangeReport/STOCK_DAY"
           f"?response=json&date={yyyymm}01&stockNo={code}")
    try:
        data = http_get_json(url)
    except Exception as e:
        print(f"TWSE STOCK_DAY {code} error: {e}", file=sys.stderr)
        return []
    rows = []
    for r in data.get("data") or []:
        # [日期(民國), 成交股數, 成交金額, 開盤, 最高, 最低, 收盤, 漲跌, 成交筆數, 註記]
        roc = r[0].split("/")
        iso = f"{int(roc[0]) + 1911:04d}-{roc[1]}-{roc[2]}"
        shares = float(r[1].replace(",", ""))
        rows.append({
            "date": iso, "code": code,
            "open": float(r[3].replace(",", "")),
            "high": float(r[4].replace(",", "")),
            "low": float(r[5].replace(",", "")),
            "close": float(r[6].replace(",", "")),
            "volume_shares": shares,
            "volume_lots": round(shares / 1000, 1),
            "source": "twse_stock_day",
        })
    return rows


def fetch_tpex_daily(code, yyyymm):
    """櫃買中心個股日成交資訊（官方，免金鑰）。量單位為張。"""
    url = ("https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock"
           f"?code={code}&date={yyyymm[:4]}/{yyyymm[4:]}/01&id=&response=json")
    try:
        data = http_get_json(url)
    except Exception as e:
        print(f"TPEx tradingStock {code} error: {e}", file=sys.stderr)
        return []
    rows = []
    for table in data.get("tables") or []:
        for r in table.get("data") or []:
            # [日期(民國), 成交張數, 成交金額(千元), 開盤, 最高, 最低, 收盤, 漲跌, 成交筆數]
            roc = r[0].split("/")
            iso = f"{int(roc[0]) + 1911:04d}-{roc[1]}-{roc[2]}"
            lots = float(r[1].replace(",", ""))
            rows.append({
                "date": iso, "code": code,
                "open": float(r[3].replace(",", "")),
                "high": float(r[4].replace(",", "")),
                "low": float(r[5].replace(",", "")),
                "close": float(r[6].replace(",", "")),
                "volume_shares": lots * 1000,
                "volume_lots": lots,
                "source": "tpex_trading_stock",
            })
    return rows


def compare_baseline(codes):
    """用 FinMind 與官方歷史端點，跟量能基準（昨日量/收盤）比對。"""
    with open(BASELINE_PATH, encoding="utf-8") as f:
        baseline = json.load(f)
    bdate = baseline["baseline_date"]
    yyyymm = bdate.replace("-", "")[:6]
    out = {"baseline_date": bdate, "comparisons": []}
    for code in codes:
        info = baseline["stocks"].get(code)
        if not info:
            out["comparisons"].append({"code": code, "error": "not in baseline"})
            continue
        fm = [r for r in fetch_finmind_daily(code, bdate, bdate) if r["date"] == bdate]
        time.sleep(0.3)
        official = (fetch_twse_daily(code, yyyymm) if info["market"] == "TWSE"
                    else fetch_tpex_daily(code, yyyymm))
        off = [r for r in official if r["date"] == bdate]
        entry = {
            "code": code, "name": info["name"], "market": info["market"],
            "baseline_prev_lots": info["prev_lots"],
            "baseline_prev_close": info["prev_close"],
            "finmind": fm[0] if fm else None,
            "official": off[0] if off else None,
        }
        for key in ("finmind", "official"):
            r = entry[key]
            entry[f"{key}_lots_match"] = bool(
                r and abs(r["volume_lots"] - info["prev_lots"]) < 1.0)
            entry[f"{key}_close_match"] = bool(
                r and abs(r["close"] - float(info["prev_close"])) < 0.01)
        out["comparisons"].append(entry)
        time.sleep(0.3)
    return out


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    codes = [a for a in argv if not a.startswith("--")]
    if "--compare-baseline" in argv:
        print(json.dumps(compare_baseline(codes or ["2330", "8299"]),
                         ensure_ascii=False, indent=2))
        return
    today = datetime.now(TW_TZ).date()
    start = next((a.split("=", 1)[1] for a in argv if a.startswith("--start=")),
                 (today - timedelta(days=90)).isoformat())
    end = next((a.split("=", 1)[1] for a in argv if a.startswith("--end=")),
               today.isoformat())
    result = {}
    for code in codes or ["2330"]:
        result[code] = fetch_finmind_daily(code, start, end)
        time.sleep(0.3)  # 禮貌間隔，避免打爆免 token 額度
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
