#!/usr/bin/env python3
"""訊號績效追蹤：各訊號出現後 1/3/5 交易日報酬與勝率（近半年回算）。

回算來源：官方日線快取 daily_cache（收盤/量）+ daily_ohlc_cache（高/低），
逐日重建近半年（as_of 往前 183 天）各訊號，定義與天書名單一致：
- OBV名單/布林上/下：55 交易日窗、20 日均量>=200 張；OBV 最新>20 日前、
  >OBV 20 日均線、>5 日前；布林 20 日 SMA±2 母體標準差，下緣
  close<=lower*1.01、上緣 close>=upper*0.99（每日名單成員為一檔次）。
- 布林開口45度上下：布林上/下成員中，中軌 5 日斜率>=0.50%/日（約45度）
  且帶寬較 5 日前擴大。
- DMI黃金/死亡：交叉發生當日為一檔次（排除金融保險業、20 日均量>=200 張，
  DMI(14,6) 同天書）；即將黃金/死亡：每日符合推估條件者為一檔次。
- 量能爆增：量>=昨日 3 倍、昨日>=200 張、今日>=500 張、OBV 正成長。
- ⚡急拉/急跌與當沖偏多/偏空為盤中訊號無歷史，自 signal_log.json
  記錄日（2026-12-16）起每日累積（14:30 抓 /api/daytrade 記錄當日名單）。
報酬 = 訊號日收盤 -> N 交易日後收盤。勝率 = 報酬>0 比例（偏空/死亡/
急跌/開口向下類訊號勝率 = 報酬<0 比例，平均報酬仍顯示原始漲跌）。
樣本 <30 標樣本不足。歷史績效非未來保證。
"""
import bisect, json, math, os, statistics, urllib.request
from datetime import date, datetime, timezone, timedelta

BASE = os.path.dirname(os.path.abspath(__file__))
STAGING = os.path.expanduser("~/workspace/github/tw-stock-large-order-monitor")
HIDDEN = os.path.expanduser("~/workspace/goals/300/hidden_files")
TAIPEI = timezone(timedelta(hours=8))
SAMPLE_DAYS = 183  # 近半年

SIGNALS = [
    ("surge_up", "⚡急拉", "long"), ("surge_down", "⚡急跌", "short"),
    ("daytrade_long", "當沖偏多", "long"), ("daytrade_short", "當沖偏空", "short"),
    ("dmi_golden", "DMI黃金交叉", "long"), ("dmi_death", "DMI死亡交叉", "short"),
    ("dmi_near_golden", "DMI即將黃金", "long"), ("dmi_near_death", "DMI即將死亡", "short"),
    ("angle_up45", "布林開口向上45度", "long"), ("angle_down45", "布林開口向下45度", "short"),
    ("obv", "OBV名單", "long"), ("boll_upper", "布林上", "long"),
    ("boll_lower", "布林下", "long"), ("volume_surge", "量能爆增(3倍+OBV)", "long"),
]

def cache_dir(name):
    for cand in (os.path.join(HIDDEN, name), os.path.join(BASE, name)):
        if os.path.isdir(cand):
            return cand
    return os.path.join(HIDDEN, name)

def load_days():
    """回傳 (dates, daily, ohlc)：dates 為有資料交易日（舊到新），
    daily[i]={code:(close,vol)}，ohlc[i]={code:[high,low]}。"""
    dc, oc = cache_dir("daily_cache"), cache_dir("daily_ohlc_cache")
    dates = []
    if os.path.isdir(dc):
        for fn in sorted(os.listdir(dc)):
            if fn.endswith(".json") and os.path.getsize(os.path.join(dc, fn)) > 100:
                dates.append(fn[:-5])
    daily, ohlc = [], []
    for ds in dates:
        try:
            raw = json.load(open(os.path.join(dc, ds + ".json"), encoding="utf-8"))
        except Exception:
            raw = {}
        daily.append({c: (v[2], v[3]) for c, v in raw.items()
                      if isinstance(v, list) and len(v) >= 4 and v[2]})
        try:
            ohlc.append(json.load(open(os.path.join(oc, ds + ".json"), encoding="utf-8")))
        except Exception:
            ohlc.append({})
    return dates, daily, ohlc

def load_financial_excluded(staging):
    for cand in (os.path.join(staging, "financial_excluded.json"),
                 os.path.join(HIDDEN, "financial_excluded.json")):
        if os.path.exists(cand):
            try:
                codes = {s["code"] for s in json.load(open(cand, encoding="utf-8")).get("stocks", [])}
                if codes:
                    return codes
            except Exception:
                pass
    return set()

def dmi_series(highs, lows, closes, period=14, adx_ema=6):
    """DMI(14,6)，與 dmi_lists.py / kchart.js 一致。回傳 [(+DI,-DI,ADX)|None]。"""
    n = len(closes)
    tr, pdm, mdm = [], [], []
    for i in range(n):
        if i == 0:
            tr.append(highs[0] - lows[0]); pdm.append(0.0); mdm.append(0.0)
            continue
        tr.append(max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]),
                      abs(lows[i] - closes[i - 1])))
        up = highs[i] - highs[i - 1]; dn = lows[i - 1] - lows[i]
        pdm.append(up if up > dn and up > 0 else 0.0)
        mdm.append(dn if dn > up and dn > 0 else 0.0)
    def smooth(a):
        out, s = [], None
        for i, v in enumerate(a):
            if i < period:
                out.append(None)
                if i == period - 1:
                    s = sum(a[:period])
                continue
            s = s - s / period + v
            out.append(s)
        return out
    str_, sp, sm = smooth(tr), smooth(pdm), smooth(mdm)
    pdi = [100.0 * sp[i] / str_[i] if str_[i] else None for i in range(n)]
    mdi = [100.0 * sm[i] / str_[i] if str_[i] else None for i in range(n)]
    dx = [100.0 * abs(pdi[i] - mdi[i]) / (pdi[i] + mdi[i])
          if pdi[i] is not None and mdi[i] is not None and (pdi[i] + mdi[i]) > 0
          else None for i in range(n)]
    k = 2.0 / (adx_ema + 1)
    dx0 = [v or 0.0 for v in dx]
    ema, p = [], None
    for i, v in enumerate(dx0):
        if i < adx_ema - 1:
            ema.append(None); continue
        p = sum(dx0[:adx_ema]) / adx_ema if p is None else v * k + p * (1 - k)
        ema.append(p)
    return [(pdi[i], mdi[i], ema[i] if dx[i] is not None else None)
            if pdi[i] is not None and mdi[i] is not None else None
            for i in range(n)]

def prefix(xs):
    out = [0.0]
    for x in xs:
        out.append(out[-1] + x)
    return out

def collect_events(staging, dates, daily, ohlc, start_idx):
    """逐日重建 start_idx..最後一日各訊號。回傳 {key: [(date_idx, code)]}。"""
    ev = {k: [] for k, _, _ in SIGNALS}
    excluded = load_financial_excluded(staging)
    n_days = len(dates)
    # 每檔觀測序列
    series = {}
    for idx in range(n_days):
        for code, (close, vol) in daily[idx].items():
            hl = ohlc[idx].get(code)
            series.setdefault(code, []).append(
                (idx, close, vol or 0.0, hl[0] if hl else None, hl[1] if hl else None))
    for code, obs in series.items():
        idxs = [o[0] for o in obs]
        closes = [o[1] for o in obs]
        vols = [o[2] for o in obs]
        pos_of = {idx: p for p, idx in enumerate(idxs)}
        # 累積 OBV（全序列）與其前綴和
        cum_obv, acc = [], 0.0
        for p in range(len(obs)):
            if p > 0:
                diff = closes[p] - closes[p - 1]
                acc += (1 if diff > 0 else -1 if diff < 0 else 0) * vols[p]
            cum_obv.append(acc)
        cum_obv_pre = prefix(cum_obv)
        close_pre = prefix(closes)
        close2_pre = prefix([c * c for c in closes])
        vol_pre = prefix(vols)
        # DMI（高/低/收齊全子序列）
        dmi_pos = {}
        dmi_vals = []
        if code not in excluded:
            hl_obs = [o for o in obs if o[3] and o[4]]
            if len(hl_obs) >= 60:
                dmi_vals = dmi_series([o[3] for o in hl_obs], [o[4] for o in hl_obs],
                                      [o[1] for o in hl_obs])
                dmi_pos = {o[0]: p for p, o in enumerate(hl_obs)}
                hl_idxs = [o[0] for o in hl_obs]
        for t in range(start_idx, n_days):
            p = pos_of.get(t)
            if p is None:
                continue
            close, vol = closes[p], vols[p]
            # ---- 量能爆增（獨立門檻）----
            if t > 0:
                prev = daily[t - 1].get(code)
                if prev and prev[1] and vol >= 500 and prev[1] >= 200 and vol >= 3 * prev[1] \
                        and p >= 20:
                    if cum_obv[p] > cum_obv[p - 20] and cum_obv[p] > cum_obv[p - 5] \
                            and cum_obv[p] > (cum_obv_pre[p + 1] - cum_obv_pre[p - 19]) / 20:
                        ev["volume_surge"].append((t, code))
            # ---- 20 日均量 ----
            if p < 19:
                continue
            avg_vol20 = (vol_pre[p + 1] - vol_pre[p - 19]) / 20
            if avg_vol20 < 200:
                continue
            # ---- OBV / 布林 / 開口角度（55 日窗、窗內觀測>=50）----
            win_start_pos = bisect.bisect_left(idxs, t - 54)
            if p - win_start_pos + 1 >= 50 and p >= 24:
                base_obv = cum_obv[win_start_pos]
                obv_now = cum_obv[p] - base_obv
                sma20_obv = (cum_obv_pre[p + 1] - cum_obv_pre[p - 19]) / 20 - base_obv
                if obv_now > cum_obv[p - 20] - base_obv and obv_now > sma20_obv \
                        and obv_now > cum_obv[p - 5] - base_obv:
                    ev["obv"].append((t, code))
                def sma_sd(end_p):  # obs[end_p-19..end_p] 的 20 日 SMA/母體SD
                    s = close_pre[end_p + 1] - close_pre[end_p - 19]
                    s2 = close2_pre[end_p + 1] - close2_pre[end_p - 19]
                    m = s / 20
                    var = max(s2 / 20 - m * m, 0.0)
                    return m, math.sqrt(var)
                sma, sd = sma_sd(p)
                upper, lower = sma + 2 * sd, sma - 2 * sd
                is_upper = close >= upper * 0.99
                is_lower = close <= lower * 1.01
                if is_upper:
                    ev["boll_upper"].append((t, code))
                if is_lower:
                    ev["boll_lower"].append((t, code))
                if is_upper or is_lower:
                    sma5, sd5 = sma_sd(p - 5)
                    if sma and sma5:
                        slope = ((sma / sma5) ** (1 / 5) - 1) * 100
                        bw_now = 4 * sd / sma * 100
                        bw_5 = 4 * sd5 / sma5 * 100
                        if bw_now > bw_5 and slope >= 0.50:
                            ev["angle_up45"].append((t, code))
                        elif bw_now > bw_5 and slope <= -0.50:
                            ev["angle_down45"].append((t, code))
            # ---- DMI ----
            dp = dmi_pos.get(t)
            if dp is not None and dp >= 1:
                # 近 120 交易日內觀測>=60（同 dmi_lists 窗口要求）
                cnt120 = dp - bisect.bisect_left(hl_idxs, t - 119) + 1
                cur = dmi_vals[dp]
                if cnt120 >= 60 and cur is not None and cur[2] is not None:
                    crossed = None
                    if hl_idxs[dp - 1] == t - 1 and dmi_vals[dp - 1] is not None:
                        p_now, m_now = cur[0], cur[1]
                        p_prev, m_prev = dmi_vals[dp - 1][0], dmi_vals[dp - 1][1]
                        if p_prev <= m_prev and p_now > m_now:
                            crossed = "dmi_golden"
                        elif p_prev >= m_prev and p_now < m_now:
                            crossed = "dmi_death"
                    if crossed:
                        ev[crossed].append((t, code))
                    elif dp >= 5 and all(hl_idxs[dp - 5 + k] == t - 5 + k
                                         and dmi_vals[dp - 5 + k] is not None
                                         for k in range(6)):
                        diffs = [dmi_vals[dp - 5 + k][0] - dmi_vals[dp - 5 + k][1]
                                 for k in range(6)]
                        slope = (diffs[-1] - diffs[0]) / 5
                        gap = abs(diffs[-1])
                        up_steps = sum(1 for a, b in zip(diffs, diffs[1:]) if b > a)
                        dn_steps = sum(1 for a, b in zip(diffs, diffs[1:]) if b < a)
                        kind = None
                        if diffs[-1] < 0 and slope > 0 and up_steps >= 3:
                            kind = "dmi_near_golden"
                        elif diffs[-1] > 0 and slope < 0 and dn_steps >= 3:
                            kind = "dmi_near_death"
                        if kind and gap <= 8 and slope != 0 and gap / abs(slope) <= 5:
                            ev[kind].append((t, code))
    # 盤中訊號累積紀錄
    date_idx = {d: i for i, d in enumerate(dates)}
    log_path = os.path.join(staging, "signal_log.json")
    if os.path.exists(log_path):
        try:
            for rec in json.load(open(log_path, encoding="utf-8")).get("records", []):
                i = date_idx.get(rec.get("date"))
                if i is None:
                    continue
                for key in ["surge_up", "surge_down", "daytrade_long", "daytrade_short"]:
                    for code in rec.get(key, []):
                        ev[key].append((i, code))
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
    dates, daily, ohlc = load_days()
    if not dates:
        raise RuntimeError("官方日線快取為空，保留舊訊號績效")
    as_of = target_date or dates[-1]
    # 樣本期間：as_of 往前近半年（183 天），交易日為準
    start_date = (date.fromisoformat(as_of) - timedelta(days=SAMPLE_DAYS)).isoformat()
    start_idx = bisect.bisect_left(dates, start_date)
    rec_result = record_intraday(staging, target_date) if record and target_date else None
    events = collect_events(staging, dates, daily, ohlc, start_idx)
    out_signals = []
    for key, label, direction in SIGNALS:
        evs = sorted(set(events[key]))
        horizons = {}
        for h in (1, 3, 5):
            rets = []
            for i, code in evs:
                if i + h >= len(dates):
                    continue
                base = daily[i].get(code)
                fut = daily[i + h].get(code)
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
        sig_dates = [dates[i] for i, _ in evs]
        out_signals.append({
            "key": key, "label": label, "direction": direction,
            "events": len(evs),
            "first_date": min(sig_dates) if sig_dates else None,
            "last_date": max(sig_dates) if sig_dates else None,
            "horizons": horizons,
        })
    trading_days = len(dates) - start_idx
    payload = {
        "as_of": as_of,
        "generated_at": datetime.now(TAIPEI).isoformat(timespec="seconds"),
        "sample_period": f"{dates[start_idx]} ~ {dates[-1]}（近半年，共 {trading_days} 個交易日）",
        "sample_start": dates[start_idx],
        "sample_end": dates[-1],
        "trading_days": trading_days,
        "note": "訊號日收盤後1/3/5交易日報酬；勝率=方向正確比例（偏空類為下跌比例）。"
                "日線訊號以官方日線逐日重建近半年（DMI黃金/死亡以交叉當日計、"
                "即將交叉與OBV/布林以每日名單成員計）；⚡急拉/急跌、當沖偏多/偏空"
                "為盤中訊號無歷史，自2026-12-16記錄日起累積。樣本<30標樣本不足。"
                "歷史績效非未來保證、非買賣建議。",
        "signals": out_signals,
    }
    with open(os.path.join(staging, "signal_performance.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    return {"ok": True, "as_of": payload["as_of"], "sample_period": payload["sample_period"],
            "record": rec_result,
            "signals": {s["key"]: {"events": s["events"],
                                   "h1": s["horizons"]["1"], "h3": s["horizons"]["3"],
                                   "h5": s["horizons"]["5"]} for s in out_signals}}

if __name__ == "__main__":
    import sys
    print(json.dumps(generate(record="--record" in sys.argv,
                              target_date=sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else None),
                     ensure_ascii=False))
