#!/usr/bin/env python3
"""訊號績效追蹤：各訊號出現後 1/3/5 交易日報酬與勝率。

回算來源：indicators_history/ + indicators.json（OBV/布林上/下、布林開口45度
以官方日收盤重算角度）、dmi_history/ + dmi.json、量能爆增以 daily_cache
官方收盤量價重算（3倍+OBV正成長）、⚡急拉/急跌與當沖偏多/偏空為盤中訊號
無歷史，自 signal_log.json 開始每日累積（14:30 抓 /api/daytrade 記錄當日
方向與急拉急跌名單，收盤價為基準）。
報酬 = 訊號日收盤 -> N 交易日後收盤。勝率 = 報酬>0 比例（偏空/死亡/
急跌/開口向下類訊號勝率 = 報酬<0 比例，平均報酬仍顯示原始漲跌）。
樣本 <30 標樣本不足。歷史績效非未來保證。
"""
import json, math, os, statistics, urllib.request
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.abspath(__file__))
STAGING = os.path.expanduser("~/workspace/github/tw-stock-large-order-monitor")
CACHE = os.path.join(BASE, "daily_cache")
TAIPEI = timezone(timedelta(hours=8))

SIGNALS = [
    ("surge_up", "⚡急拉", "long"), ("surge_down", "⚡急跌", "short"),
    ("daytrade_long", "當沖偏多", "long"), ("daytrade_short", "當沖偏空", "short"),
    ("dmi_golden", "DMI黃金交叉", "long"), ("dmi_death", "DMI死亡交叉", "short"),
    ("dmi_near_golden", "DMI即將黃金", "long"), ("dmi_near_death", "DMI即將死亡", "short"),
    ("angle_up45", "布林開口向上45度", "long"), ("angle_down45", "布林開口向下45度", "short"),
    ("obv", "OBV名單", "long"), ("boll_upper", "布林上", "long"),
    ("boll_lower", "布林下", "long"), ("volume_surge", "量能爆增(3倍+OBV)", "long"),
]

def load_cache():
    days = {}  # date -> {code: (close, vol_lots)}
    if not os.path.isdir(CACHE):
        return days
    for fn in sorted(os.listdir(CACHE)):
        if not fn.endswith(".json"):
            continue
        try:
            d = json.load(open(os.path.join(CACHE, fn), encoding="utf-8"))
        except Exception:
            continue
        days[fn[:-5]] = {c: (v[2], v[3]) for c, v in d.items()
                         if isinstance(v, list) and len(v) >= 4 and v[2]}
    return days

def angle_class(closes):
    """closes: 由舊到新收盤（>=25）。回傳 up45/down45/None，同天書定義。"""
    if len(closes) < 25:
        return None
    def sma_sd(xs):
        m = statistics.fmean(xs)
        return m, statistics.pstdev(xs)
    m_now, sd_now = sma_sd(closes[-20:])
    m_5, sd_5 = sma_sd(closes[-25:-5])
    if not m_now or not m_5:
        return None
    slope = (m_now / m_5 - 1) * 100 / 5  # %/日
    bw_now, bw_5 = 4 * sd_now / m_now, 4 * sd_5 / m_5
    if bw_now <= bw_5:
        return None
    deg = math.degrees(math.atan(abs(slope) / 0.5))
    if deg < 45:
        return None
    return "up45" if slope > 0 else "down45"

def collect_events(staging, days):
    """回傳 {signal_key: [(date, code), ...]}，同檔同日同訊號去重。"""
    ev = {k: set() for k, _, _ in SIGNALS}
    dates_sorted = sorted(days)
    closes_by_code = {}
    for dt in dates_sorted:
        for code, (close, vol) in days[dt].items():
            closes_by_code.setdefault(code, []).append((dt, close, vol))

    def add_indicators(payload):
        as_of = payload.get("as_of")
        if not as_of:
            return
        for key, field in [("obv", "obv_uptrend"), ("boll_upper", "bollinger_upper"),
                           ("boll_lower", "bollinger_lower")]:
            for r in payload.get(field, []):
                ev[key].add((as_of, r["code"]))
        # 開口45度：布林上/下成員以官方收盤重算（歷史名單無角度欄位時適用）
        for field in ["bollinger_upper", "bollinger_lower"]:
            for r in payload.get(field, []):
                series = [c for dt, c, v in closes_by_code.get(r["code"], []) if dt <= as_of]
                cls = r.get("angle_class") or angle_class(series)
                if cls == "up45":
                    ev["angle_up45"].add((as_of, r["code"]))
                elif cls == "down45":
                    ev["angle_down45"].add((as_of, r["code"]))

    hist = os.path.join(staging, "indicators_history")
    if os.path.isdir(hist):
        for fn in sorted(os.listdir(hist)):
            if fn.endswith(".json") and fn != "index.json":
                try:
                    add_indicators(json.load(open(os.path.join(hist, fn), encoding="utf-8")))
                except Exception:
                    pass
    cur = os.path.join(staging, "indicators.json")
    if os.path.exists(cur):
        add_indicators(json.load(open(cur, encoding="utf-8")))

    def add_dmi(payload):
        as_of = payload.get("as_of")
        if not as_of:
            return
        for key, field in [("dmi_golden", "golden"), ("dmi_death", "death"),
                           ("dmi_near_golden", "near_golden"), ("dmi_near_death", "near_death")]:
            for r in payload.get(field, []):
                ev[key].add((as_of, r["code"]))
    dhist = os.path.join(staging, "dmi_history")
    if os.path.isdir(dhist):
        for fn in sorted(os.listdir(dhist)):
            if fn.endswith(".json") and fn != "index.json":
                try:
                    add_dmi(json.load(open(os.path.join(dhist, fn), encoding="utf-8")))
                except Exception:
                    pass
    dcur = os.path.join(staging, "dmi.json")
    if os.path.exists(dcur):
        add_dmi(json.load(open(dcur, encoding="utf-8")))

    # 量能爆增：12月起逐日重算（量>=昨日3倍、昨日>=200張、今日>=500張、OBV正成長）
    obv_series = {}
    for code, series in closes_by_code.items():
        obv, out = 0.0, []
        prev = None
        for dt, close, vol in series:
            if prev is not None:
                obv += (1 if close > prev else -1 if close < prev else 0) * (vol or 0)
            out.append((dt, obv))
            prev = close
        obv_series[code] = out
    dec_dates = [d for d in dates_sorted if d >= "2026-12-01"]
    for dt in dec_dates:
        idx = dates_sorted.index(dt)
        if idx == 0:
            continue
        prev_dt = dates_sorted[idx - 1]
        for code, (close, vol) in days[dt].items():
            p = days[prev_dt].get(code)
            if not p or not vol or not p[1]:
                continue
            if vol < 500 or p[1] < 200 or vol < 3 * p[1]:
                continue
            series = [(d, o) for d, o in obv_series.get(code, []) if d <= dt]
            if len(series) < 21:
                continue
            vals = [o for _, o in series]
            if vals[-1] > vals[-21] and vals[-1] > statistics.fmean(vals[-20:]) and vals[-1] > vals[-6]:
                ev["volume_surge"].add((dt, code))

    # 盤中訊號累積紀錄
    log_path = os.path.join(staging, "signal_log.json")
    if os.path.exists(log_path):
        try:
            for rec in json.load(open(log_path, encoding="utf-8")).get("records", []):
                for key in ["surge_up", "surge_down", "daytrade_long", "daytrade_short"]:
                    for code in rec.get(key, []):
                        ev[key].add((rec["date"], code))
        except Exception:
            pass
    return ev

def record_intraday(staging, target_date):
    """14:30 記錄當日當沖方向/急拉急跌名單（best-effort，失敗不擋）。"""
    try:
        req = urllib.request.Request(
            "https://tw-stock-large-order-monitor.vercel.app/api/daytrade",
            headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.load(r)
    except Exception as e:
        return {"ok": False, "error": str(e)}
    rows = (data.get("burst") or []) + (data.get("ranked") or [])
    rec = {"date": target_date,
           "surge_up": sorted({q["code"] for q in rows if q.get("surge") == "up"}),
           "surge_down": sorted({q["code"] for q in rows if q.get("surge") == "down"}),
           "daytrade_long": sorted({q["code"] for q in rows if q.get("direction") == "long"}),
           "daytrade_short": sorted({q["code"] for q in rows if q.get("direction") == "short"})}
    log_path = os.path.join(staging, "signal_log.json")
    log = {"records": []}
    if os.path.exists(log_path):
        try:
            log = json.load(open(log_path, encoding="utf-8"))
        except Exception:
            pass
    log["records"] = [r for r in log.get("records", []) if r.get("date") != target_date] + [rec]
    log["records"].sort(key=lambda r: r["date"])
    log["note"] = "盤中訊號每日14:30記錄（當沖方向/急拉急跌），收盤價為績效基準。"
    with open(log_path, "w", encoding="utf-8") as f:
        json.dump(log, f, ensure_ascii=False)
    return {"ok": True, "recorded": {k: len(v) for k, v in rec.items() if isinstance(v, list)}}

def generate(staging=STAGING, target_date=None, record=False):
    days = load_cache()
    dates_sorted = sorted(days)
    date_idx = {d: i for i, d in enumerate(dates_sorted)}
    rec_result = record_intraday(staging, target_date) if record and target_date else None
    events = collect_events(staging, days)
    out_signals = []
    for key, label, direction in SIGNALS:
        evs = sorted(events[key])
        horizons = {}
        for h in (1, 3, 5):
            rets = []
            for dt, code in evs:
                i = date_idx.get(dt)
                if i is None or i + h >= len(dates_sorted):
                    continue
                base = days[dt].get(code)
                fut = days[dates_sorted[i + h]].get(code)
                if base and fut and base[0]:
                    rets.append((fut[0] / base[0] - 1) * 100)
            if rets:
                wins = sum(1 for r in rets if (r > 0 if direction == "long" else r < 0))
                horizons[str(h)] = {
                    "n": len(rets),
                    "avg_pct": round(statistics.fmean(rets), 2),
                    "median_pct": round(statistics.median(rets), 2),
                    "win_rate": round(wins / len(rets) * 100, 1),
                    "sample_insufficient": len(rets) < 30,
                }
            else:
                horizons[str(h)] = {"n": 0, "avg_pct": None, "median_pct": None,
                                    "win_rate": None, "sample_insufficient": True}
        sig_dates = [d for d, _ in evs]
        out_signals.append({
            "key": key, "label": label, "direction": direction,
            "events": len(evs),
            "first_date": min(sig_dates) if sig_dates else None,
            "last_date": max(sig_dates) if sig_dates else None,
            "horizons": horizons,
        })
    dec = [d for d in dates_sorted if d >= "2026-12-01"]
    payload = {
        "as_of": target_date or (dec[-1] if dec else None),
        "generated_at": datetime.now(TAIPEI).isoformat(timespec="seconds"),
        "sample_period": f"{dec[0]} ~ {dec[-1]}" if dec else None,
        "note": "訊號日收盤後1/3/5交易日報酬；勝率=方向正確比例（偏空類為下跌比例）。"
                "樣本<30標樣本不足。12月樣本短、盤中訊號自記錄日起累積，歷史績效非未來保證、非買賣建議。",
        "signals": out_signals,
    }
    with open(os.path.join(staging, "signal_performance.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    return {"ok": True, "as_of": payload["as_of"], "record": rec_result,
            "signals": {s["key"]: {"events": s["events"],
                                   "h1": s["horizons"]["1"], "h3": s["horizons"]["3"],
                                   "h5": s["horizons"]["5"]} for s in out_signals}}

if __name__ == "__main__":
    import sys
    print(json.dumps(generate(record="--record" in sys.argv,
                              target_date=sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else None),
                     ensure_ascii=False))
