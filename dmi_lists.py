#!/usr/bin/env python3
"""DMI 黃金交叉 / 死亡交叉 / 即將交叉名單產生器（每日收盤後）。

資料：官方日線快取 daily_cache（收盤/量）+ daily_ohlc_cache（高/低），
來源 TWSE MI_INDEX + TPEx 每日收盤行情（官方、免金鑰）；OHLC 快取不足時
逐日補抓（快取優先、節流；403/429 立即停止不硬打）。
DMI(14,6) 口徑，與天書 kchart.js 技術分析 DMI 參數 [14,6,14] 完全一致：
TR、+DM/-DM 以 Wilder 平滑 14（含第 0 根 TR=H-L、DM=0 一起平滑，
首個 +DI/-DI 在第 14 根），ADX 為 DX 的 EMA 平滑 6（emaArr，k=2/7，
DX 未定義處補 0 參與 EMA）。
名單：交叉發生在最近 3 個交易日內（含 as_of 當日）；
黃金交叉 +DI 由下往上穿越 -DI，死亡交叉反之；同檔取最近一次交叉。
即將黃金/死亡交叉：尚未交叉，差距 |+DI - -DI| <= 8，且差值近 5 個交易日
斜率朝交叉方向、5 步中至少 3 步同向，依斜率推估 5 個交易日內可能交叉；
已在黃金/死亡名單者不重複列入即將類。推估非保證。
範圍：4 碼普通股、排除金融保險業（financial_excluded.json）、
20 日均量 >= 200 張；依 ADX 由高到低排序。
輸出 staging/dmi.json；舊名單先存 dmi_history/<as_of>.json，保留 30 天。
失敗不覆蓋舊名單（raise，由呼叫端記錄）。
"""
import argparse, json, os, random, re, sys, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone

BASE = os.path.dirname(os.path.abspath(__file__))
STAGING = os.path.expanduser("~/workspace/github/tw-stock-large-order-monitor")
HIDDEN = os.path.expanduser("~/workspace/goals/300/hidden_files")
CODE_RE = re.compile(r"^[1-9][0-9]{3}$")
TW_TZ = timezone(timedelta(hours=8))
PERIOD = 14
ADX_EMA = 6
MIN_DAYS = 60
MAX_WINDOW = 120
CROSS_WINDOW = 3
NEAR_GAP_MAX = 8.0
NEAR_EST_DAYS = 5.0
NEAR_SLOPE_DAYS = 5
NEAR_CONSISTENT_STEPS = 3
RETENTION_DAYS = 30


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


def _get_json(url, label):
    for attempt in range(3):
        try:
            return json.loads(http_get(url))
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                raise RuntimeError(f"{label} HTTP {e.code}（限流/阻擋），停止補抓不硬打")
            if attempt == 2:
                raise RuntimeError(f"{label} fetch failed: HTTP {e.code}")
            time.sleep(2 * (attempt + 1))
        except Exception as e:
            if attempt == 2:
                raise RuntimeError(f"{label} fetch failed: {e}")
            time.sleep(2 * (attempt + 1))


def fetch_ohlc_day(d, cache_dir):
    """回傳 {code: [high, low]}；快取優先。邏輯同 daytrade_baseline.fetch_ohlc_day。"""
    os.makedirs(cache_dir, exist_ok=True)
    cache = os.path.join(cache_dir, d.isoformat() + ".json")
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as f:
            return json.load(f)
    time.sleep(random.uniform(0, 0.6))  # 並行錯峰抖動
    out = {}
    j = _get_json(f"https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json"
                  f"&date={d:%Y%m%d}&type=ALLBUT0999", f"TWSE OHLC {d}")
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
    time.sleep(0.2)
    j = _get_json(f"https://www.tpex.org.tw/www/zh-tw/afterTrading/otc"
                  f"?date={d:%Y/%m/%d}&type=EW&response=json", f"TPEx OHLC {d}")
    if j and j.get("stat") == "ok":
        for tb in j.get("tables", []):
            # TPEx 欄位：代號,名稱,收盤,漲跌,開盤,最高,最低,均價,成交股數,...
            for r in tb.get("data") or []:
                code = str(r[0]).strip()
                hi, lo = num(r[5]), num(r[6])
                if CODE_RE.match(code) and hi and lo and code not in out:
                    out[code] = [hi, lo]
    if len(out) < 1000:
        raise RuntimeError(f"{d} OHLC 資料異常（僅 {len(out)} 檔），不快取、保留舊 DMI 名單")
    with open(cache, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    return out


def prefetch_ohlc(window, ohlc_dir, workers=4):
    """缺日並行補抓（快取優先）；任一 403/429 立即取消未開始工作並 raise。"""
    missing = [ds for ds in window
               if not os.path.exists(os.path.join(ohlc_dir, ds + ".json"))]
    if not missing:
        return 0
    errors = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(fetch_ohlc_day, date.fromisoformat(ds), ohlc_dir): ds
                for ds in missing}
        for fut in as_completed(futs):
            try:
                fut.result()
            except Exception as e:
                errors.append(f"{futs[fut]}: {e}")
                if "403" in str(e) or "429" in str(e):
                    for f in futs:
                        f.cancel()
                    break
    if errors:
        raise RuntimeError("OHLC 補抓失敗（已抓到的保留快取，下次續抓）："
                           + "; ".join(errors[:3]))
    return len(missing)


def load_financial_excluded(staging):
    for cand in (os.path.join(staging, "financial_excluded.json"),
                 os.path.join(HIDDEN, "financial_excluded.json"),
                 os.path.join(BASE, "financial_excluded.json")):
        if os.path.exists(cand):
            with open(cand, encoding="utf-8") as f:
                data = json.load(f)
            codes = {s["code"] for s in data.get("stocks", [])}
            if codes:
                return codes
    raise RuntimeError("找不到 financial_excluded.json，無法排除金融股，保留舊 DMI 名單")


def dmi_series(highs, lows, closes, period=PERIOD, adx_ema=ADX_EMA):
    """DMI(14,6)，與 kchart.js dmi case 完全一致。

    回傳與輸入等長的 [(plus_di, minus_di, adx)|None]。
    TR/DM 含第 0 根（TR=H-L、DM=0）；Wilder 平滑首值為前 period 個總和
    （第 period-1 根），第 period 根起 s = s - s/period + x，DI 自此定義；
    ADX = emaArr(DX 補 0, adx_ema)，DX 未定義處 ADX 為 None。
    """
    n = len(closes)
    tr, pdm, mdm = [], [], []
    for i in range(n):
        if i == 0:
            tr.append(highs[0] - lows[0]); pdm.append(0.0); mdm.append(0.0)
            continue
        tr.append(max(highs[i] - lows[i],
                      abs(highs[i] - closes[i - 1]),
                      abs(lows[i] - closes[i - 1])))
        up = highs[i] - highs[i - 1]
        dn = lows[i - 1] - lows[i]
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
    # emaArr(dx 補 0, adx_ema)：k=2/(n+1)，首值前 n 個平均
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


def strength_label(adx):
    if adx >= 25:
        return "趨勢強"
    if adx >= 20:
        return "趨勢形成"
    return "趨勢弱"


def archive_and_prune(staging, new_as_of):
    """舊名單存歷史、清理 >30 天、更新 index。回傳歷史日期清單。"""
    hist_dir = os.path.join(staging, "dmi_history")
    os.makedirs(hist_dir, exist_ok=True)
    cur_path = os.path.join(staging, "dmi.json")
    if os.path.exists(cur_path):
        with open(cur_path, encoding="utf-8") as f:
            cur = json.load(f)
        old_as_of = cur.get("as_of")
        if old_as_of and old_as_of != new_as_of:
            with open(os.path.join(hist_dir, old_as_of + ".json"), "w", encoding="utf-8") as f:
                json.dump(cur, f, ensure_ascii=False)
    cutoff = date.fromisoformat(new_as_of) - timedelta(days=RETENTION_DAYS)
    dates = []
    for fn in sorted(os.listdir(hist_dir)):
        if not re.match(r"^\d{4}-\d{2}-\d{2}\.json$", fn):
            continue
        if date.fromisoformat(fn[:-5]) < cutoff:
            os.remove(os.path.join(hist_dir, fn))
        else:
            dates.append(fn[:-5])
    with open(os.path.join(hist_dir, "index.json"), "w", encoding="utf-8") as f:
        json.dump({"retention_days": RETENTION_DAYS, "dates": dates,
                   "note": "DMI 歷史名單保留 30 天，超過自動刪除；最新名單在 /dmi.json"},
                  f, ensure_ascii=False)
    return dates


def generate(staging=STAGING, target=None, window_days=MAX_WINDOW):
    cache_dir = find_cache_dir()
    ohlc_dir = os.path.join(os.path.dirname(cache_dir), "daily_ohlc_cache")
    days = sorted(fn[:-5] for fn in os.listdir(cache_dir)
                  if re.match(r"^\d{4}-\d{2}-\d{2}\.json$", fn)
                  and os.path.getsize(os.path.join(cache_dir, fn)) > 100)
    if target:
        if target not in days:
            raise RuntimeError(f"日線快取無 {target}，保留舊 DMI 名單")
        days = [d for d in days if d <= target]
    if len(days) < MIN_DAYS:
        raise RuntimeError(f"日線快取不足 {MIN_DAYS} 天（{len(days)}），保留舊 DMI 名單")
    window = days[-window_days:]
    as_of = window[-1]
    prefetch_ohlc(window, ohlc_dir)
    daily, ohlc = [], []
    for ds in window:
        with open(os.path.join(cache_dir, ds + ".json"), encoding="utf-8") as f:
            daily.append(json.load(f))
        ohlc.append(fetch_ohlc_day(date.fromisoformat(ds), ohlc_dir))
    excluded = load_financial_excluded(staging)

    # 組每檔序列（只取高/低/收齊全的交易日）
    series = {}
    for idx, ds in enumerate(window):
        for code, rec in daily[idx].items():
            if not CODE_RE.match(code) or code in excluded:
                continue
            name, market, close, lots = rec
            if name.endswith("-DR") or not close:
                continue
            hl = ohlc[idx].get(code)
            if not hl:
                continue
            s = series.setdefault(code, {"name": name, "market": market, "pts": []})
            s["name"], s["market"] = name, market
            s["pts"].append((idx, hl[0], hl[1], close))
    last_idx = len(window) - 1
    golden, death = [], []
    near_golden, near_death = [], []
    scanned = 0
    for code, s in series.items():
        pts = s["pts"]
        if pts[-1][0] != last_idx or len(pts) < MIN_DAYS:
            continue
        # 20 日均量（最近 20 個交易日，至少 15 日有資料）
        vols = [daily[i][code][3] for i in range(last_idx - 19, last_idx + 1)
                if code in daily[i]]
        if len(vols) < 15:
            continue
        avg_vol20 = sum(vols) / len(vols)
        if avg_vol20 < 200:
            continue
        prev_rec = daily[last_idx - 1].get(code)
        if not prev_rec or not prev_rec[2]:
            continue
        scanned += 1
        dmi = dmi_series([p[1] for p in pts], [p[2] for p in pts],
                         [p[3] for p in pts])
        if dmi[-1] is None or dmi[-1][2] is None:
            continue
        # 最近 3 個交易日內找最近一次交叉（pts 尾端須與交易日對齊）
        cross = None
        for back in range(CROSS_WINDOW):
            j = len(pts) - 1 - back
            if j < 1 or pts[j][0] != last_idx - back or pts[j - 1][0] != last_idx - back - 1:
                continue
            if dmi[j] is None or dmi[j - 1] is None:
                continue
            p_now, m_now = dmi[j][0], dmi[j][1]
            p_prev, m_prev = dmi[j - 1][0], dmi[j - 1][1]
            if p_prev <= m_prev and p_now > m_now:
                cross = ("golden", back, j)
                break
            if p_prev >= m_prev and p_now < m_now:
                cross = ("death", back, j)
                break
        close = pts[-1][3]
        pdi, mdi, adx = dmi[-1]
        base = {
            "code": code, "name": s["name"], "market": s["market"],
            "close": close,
            "change_pct": round((close / prev_rec[2] - 1) * 100, 2),
            "plus_di": round(pdi, 2), "minus_di": round(mdi, 2),
            "adx": round(adx, 2),
            "strength": strength_label(adx),
            "avg_volume_lots_20d": round(avg_vol20, 1),
        }
        if not cross:
            # 即將交叉：差值近 5 日斜率推估（須與交易日逐日對齊）
            n = NEAR_SLOPE_DAYS + 1
            if len(pts) >= n and all(pts[len(pts) - n + k][0] == last_idx - NEAR_SLOPE_DAYS + k
                                     for k in range(n)) and all(
                    dmi[len(pts) - n + k] is not None for k in range(n)):
                diffs = [dmi[len(pts) - n + k][0] - dmi[len(pts) - n + k][1]
                         for k in range(n)]
                slope = (diffs[-1] - diffs[0]) / NEAR_SLOPE_DAYS
                gap = abs(diffs[-1])
                up_steps = sum(1 for a, b in zip(diffs, diffs[1:]) if b > a)
                dn_steps = sum(1 for a, b in zip(diffs, diffs[1:]) if b < a)
                kind = None
                if diffs[-1] < 0 and slope > 0 and up_steps >= NEAR_CONSISTENT_STEPS:
                    kind = "near_golden"
                elif diffs[-1] > 0 and slope < 0 and dn_steps >= NEAR_CONSISTENT_STEPS:
                    kind = "near_death"
                if kind and gap <= NEAR_GAP_MAX and slope != 0:
                    est = gap / abs(slope)
                    if est <= NEAR_EST_DAYS:
                        row = dict(base)
                        row.update({
                            "gap": round(gap, 2),
                            "diff_5d_ago": round(diffs[0], 2),
                            "slope_per_day": round(slope, 2),
                            "consistent_steps": up_steps if kind == "near_golden" else dn_steps,
                            "est_days": round(max(est, 0.1), 1),
                            "trend_note": (
                                f"差距由 5 日前 {abs(diffs[0]):.2f} 縮小到 {gap:.2f}，"
                                f"近 5 日差值平均每日{'上升' if slope > 0 else '下降'} {abs(slope):.2f}，"
                                f"照此趨勢推估約 {max(est, 0.1):.1f} 個交易日內可能"
                                f"{'黃金' if kind == 'near_golden' else '死亡'}交叉（推估非保證）"),
                        })
                        (near_golden if kind == "near_golden" else near_death).append(row)
            continue
        kind, days_ago, j = cross
        row = dict(base)
        row.update({
            "cross_date": window[last_idx - days_ago],
            "days_ago": days_ago,
            "cross_plus_di": round(dmi[j][0], 2),
            "cross_minus_di": round(dmi[j][1], 2),
            "prev_plus_di": round(dmi[j - 1][0], 2),
            "prev_minus_di": round(dmi[j - 1][1], 2),
        })
        (golden if kind == "golden" else death).append(row)
    crossed_codes = {r["code"] for r in golden + death}
    near_golden = [r for r in near_golden if r["code"] not in crossed_codes]
    near_death = [r for r in near_death if r["code"] not in crossed_codes]
    golden.sort(key=lambda r: -r["adx"])
    death.sort(key=lambda r: -r["adx"])
    near_golden.sort(key=lambda r: (r["est_days"], r["gap"], -r["adx"]))
    near_death.sort(key=lambda r: (r["est_days"], r["gap"], -r["adx"]))
    total = len(golden) + len(death) + len(near_golden) + len(near_death)
    if scanned < 500 or not (0 < len(golden) + len(death) <= 600) or total > 900:
        raise RuntimeError(f"DMI 檔數異常（掃描 {scanned}、黃金 {len(golden)}、"
                           f"死亡 {len(death)}、即將黃金 {len(near_golden)}、"
                           f"即將死亡 {len(near_death)}），保留舊名單")
    payload = {
        "as_of": as_of,
        "generated_at": datetime.now(TW_TZ).isoformat(timespec="seconds"),
        "source": "TWSE MI_INDEX + TPEx 每日收盤行情（官方、免金鑰）日線高/低/收",
        "definitions": {
            "scope": (f"4 碼普通股（排除 ETF/ETN/權證與金融保險業 {len(excluded)} 檔），"
                      f"20 日均量 >= 200 張；資料窗 {window[0]} 至 {window[-1]} "
                      f"共 {len(window)} 個交易日，掃描 {scanned} 檔。"),
            "dmi": "DMI(14,6)，與天書技術分析 DMI 同口徑：+DI/-DI 為 14 日 Wilder 平滑（+DI 看多方力道、-DI 看空方力道），ADX 為 DX 的 EMA6 平滑，看趨勢強弱（不分方向）。",
            "golden_cross": "黃金交叉：+DI 由下往上穿越 -DI，多方力道剛轉強於空方；交叉發生在最近 3 個交易日內（含當日）。",
            "death_cross": "死亡交叉：+DI 由上往下穿越 -DI，空方力道剛轉強於多方；交叉發生在最近 3 個交易日內（含當日）。",
            "near_golden_cross": "即將黃金交叉：尚未交叉（+DI 仍低於 -DI），差距 <= 8，差值（+DI - -DI）近 5 個交易日平均斜率向上、5 步中至少 3 步上升，依斜率推估 5 個交易日內可能黃金交叉；依推估天數近到遠排序。推估非保證，趨勢一變就可能不交叉。",
            "near_death_cross": "即將死亡交叉：尚未交叉（+DI 仍高於 -DI），差距 <= 8，差值（+DI - -DI）近 5 個交易日平均斜率向下、5 步中至少 3 步下降，依斜率推估 5 個交易日內可能死亡交叉；依推估天數近到遠排序。推估非保證，趨勢一變就可能不交叉。",
            "strength": "ADX >= 25 趨勢強；20-25 趨勢形成；< 20 趨勢弱（盤整中交叉較易反覆）。名單依 ADX 由高到低排序。",
            "days_ago": "days_ago 0 = as_of 當日交叉，1 = 前一交易日，2 = 前二交易日；cross_plus_di/cross_minus_di 為交叉日數值，prev_* 為交叉前一交易日數值。",
        },
        "counts": {"golden": len(golden), "death": len(death), "near_golden": len(near_golden), "near_death": len(near_death)},
        "golden": golden,
        "death": death,
        "near_golden": near_golden,
        "near_death": near_death,
    }
    hist_dates = archive_and_prune(staging, as_of)
    out_path = os.path.join(staging, "dmi.json")
    tmp = out_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, out_path)
    return {"ok": True, "as_of": as_of, "counts": payload["counts"],
            "scanned": scanned, "window": [window[0], window[-1]],
            "history_dates": hist_dates}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--staging", default=STAGING)
    ap.add_argument("--as-of", default=None)
    ap.add_argument("--window-days", type=int, default=MAX_WINDOW)
    args = ap.parse_args()
    try:
        print(json.dumps(generate(args.staging, args.as_of, args.window_days), ensure_ascii=False))
        return 0
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    sys.exit(main())
