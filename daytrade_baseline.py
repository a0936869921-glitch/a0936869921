#!/usr/bin/env python3
"""當沖推薦基準資料產生器（盤後/每日更新）。

基準 = 最近一個收盤日往前 20 個交易日：
- 20 日均量、昨日量、昨收：官方日線快取 daily_cache（TWSE MI_INDEX +
  TPEx 每日收盤行情，免金鑰；由 obv_bollinger_rescreen.py 維護）
- 20 日平均振幅：官方每日行情高/低價，逐日快取於 daily_ohlc_cache/
- 發行股數（市值用）：TWSE/TPEx OpenAPI 公司基本資料（免金鑰）
輸出 staging/daytrade_baseline.json，供 api/daytrade.js 盤中評分。
失敗時保留舊基準檔、不覆蓋。
"""
import argparse, json, os, re, sys, time, urllib.request
from datetime import date, datetime, timedelta, timezone

BASE = os.path.dirname(os.path.abspath(__file__))
STAGING = os.path.expanduser("~/workspace/github/tw-stock-large-order-monitor")
HIDDEN = os.path.expanduser("~/workspace/goals/300/hidden_files")
CODE_RE = re.compile(r"^[1-9][0-9]{3}$")
TW_TZ = timezone(timedelta(hours=8))


def find_cache_dir():
    for cand in (os.environ.get("DAILY_CACHE_DIR"),
                 os.path.join(HIDDEN, "daily_cache"),
                 os.path.join(BASE, "daily_cache")):
        if cand and os.path.isdir(cand):
            return cand
    return os.path.join(HIDDEN, "daily_cache")


def http_get(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def num(v):
    try:
        return float(str(v).replace(",", "").strip())
    except (TypeError, ValueError):
        return None


def fetch_ohlc_day(d, cache_dir):
    """回傳 {code: [high, low]}；快取優先，休市回空 dict。"""
    os.makedirs(cache_dir, exist_ok=True)
    cache = os.path.join(cache_dir, d.isoformat() + ".json")
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as f:
            return json.load(f)
    out = {}
    url = (f"https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json"
           f"&date={d:%Y%m%d}&type=ALLBUT0999")
    j = None
    for attempt in range(3):
        try:
            j = json.loads(http_get(url))
            break
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2 * (attempt + 1))
    if j and j.get("stat") == "OK":
        for tb in j.get("tables", []):
            fields = tb.get("fields") or []
            if "證券代號" not in fields or "最高價" not in fields:
                continue
            hi_i, lo_i = fields.index("最高價"), fields.index("最低價")
            for r in tb.get("data") or []:
                code = str(r[0]).strip()
                hi, lo = num(r[hi_i]), num(r[lo_i])
                if CODE_RE.match(code) and hi and lo:
                    out[code] = [hi, lo]
    time.sleep(0.4)
    url = (f"https://www.tpex.org.tw/www/zh-tw/afterTrading/otc"
           f"?date={d:%Y/%m/%d}&type=EW&response=json")
    j = None
    for attempt in range(3):
        try:
            j = json.loads(http_get(url))
            break
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2 * (attempt + 1))
    if j and j.get("stat") == "ok":
        for tb in j.get("tables", []):
            fields = tb.get("fields") or []
            # TPEx 欄位：代號,名稱,收盤,漲跌,開盤,最高,最低,均價,成交股數,...
            for r in tb.get("data") or []:
                code = str(r[0]).strip()
                hi, lo = num(r[5]), num(r[6])
                if CODE_RE.match(code) and hi and lo and code not in out:
                    out[code] = [hi, lo]
    if out or d < datetime.now(TW_TZ).date() - timedelta(days=1):
        with open(cache, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False)
    return out


def fetch_shares(existing):
    """官方 OpenAPI 發行股數；失敗沿用舊基準的股數。"""
    shares = dict(existing or {})
    try:
        tw = json.loads(http_get(
            "https://openapi.twse.com.tw/v1/opendata/t187ap03_L", timeout=30))
        for r in tw:
            code, sh = str(r.get("公司代號", "")).strip(), num(r.get("已發行普通股數或TDR原股發行股數"))
            if CODE_RE.match(code) and sh:
                shares[code] = int(sh)
        tp = json.loads(http_get(
            "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", timeout=30))
        for r in tp:
            code, sh = str(r.get("SecuritiesCompanyCode", "")).strip(), num(r.get("IssueShares"))
            if CODE_RE.match(code) and sh and code not in shares:
                shares[code] = int(sh)
    except Exception as e:
        print(f"shares fetch failed, reuse existing: {e}", file=sys.stderr)
    return shares


def generate(staging=STAGING, target=None):
    cache_dir = find_cache_dir()
    ohlc_dir = os.path.join(os.path.dirname(cache_dir), "daily_ohlc_cache")
    days = sorted(fn[:-5] for fn in os.listdir(cache_dir)
                  if re.match(r"^\d{4}-\d{2}-\d{2}\.json$", fn)
                  and os.path.getsize(os.path.join(cache_dir, fn)) > 100)
    if target:
        days = [d for d in days if d <= target]
    if len(days) < 20:
        raise RuntimeError(f"日線快取不足 20 天（{len(days)}）")
    window = days[-20:]
    as_of = window[-1]
    daily, ohlc = [], []
    for ds in window:
        with open(os.path.join(cache_dir, ds + ".json"), encoding="utf-8") as f:
            daily.append(json.load(f))
        ohlc.append(fetch_ohlc_day(date.fromisoformat(ds), ohlc_dir))
    out_path = os.path.join(staging, "daytrade_baseline.json")
    existing_shares = {}
    if os.path.exists(out_path):
        try:
            with open(out_path, encoding="utf-8") as f:
                old = json.load(f)
            existing_shares = {r[0]: r[7] for r in old.get("rows", []) if len(r) > 7 and r[7]}
        except Exception:
            pass
    shares = fetch_shares(existing_shares)
    rows = []
    for code, (name, market, close, lots) in daily[-1].items():
        if not CODE_RE.match(code) or name.endswith("-DR"):
            continue
        vols, amps = [], []
        for i in range(20):
            rec = daily[i].get(code)
            if not rec:
                continue
            vols.append(rec[3])
            hl = ohlc[i].get(code)
            prev_close = daily[i - 1][code][2] if i > 0 and code in daily[i - 1] else rec[2]
            if hl and prev_close:
                amps.append((hl[0] - hl[1]) / prev_close * 100)
        if len(vols) < 15:
            continue
        avg_lots = sum(vols) / len(vols)
        if avg_lots < 200:
            continue
        rows.append([code, name, market, close, lots, round(avg_lots, 1),
                     round(sum(amps) / len(amps), 2) if amps else None,
                     shares.get(code)])
    rows.sort(key=lambda r: -r[5])
    payload = {
        "as_of": as_of,
        "window": [window[0], window[-1]],
        "source": "TWSE MI_INDEX + TPEx 每日收盤行情（官方、免金鑰）；股數 TWSE/TPEx OpenAPI 公司基本資料",
        "note": "當沖推薦基準：最近收盤日往前20個交易日均量/平均振幅、昨日量/昨收、發行股數。rows=[code,name,market,prevClose,prevLots,avgLots20,avgAmp20,shares]",
        "count": len(rows),
        "rows": rows,
    }
    tmp = out_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, out_path)
    return {"ok": True, "as_of": as_of, "count": len(rows),
            "with_shares": sum(1 for r in rows if r[7]),
            "with_amp": sum(1 for r in rows if r[6] is not None)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--staging", default=STAGING)
    ap.add_argument("--as-of", default=None)
    args = ap.parse_args()
    try:
        print(json.dumps(generate(args.staging, args.as_of), ensure_ascii=False))
        return 0
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    sys.exit(main())
