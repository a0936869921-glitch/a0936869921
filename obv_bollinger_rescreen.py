#!/usr/bin/env python3
"""OBV 上升 / 布林上下緣全市場重篩（每日收盤後）。

資料：TWSE MI_INDEX 每日收盤行情 + TPEx 上櫃每日收盤行情（官方、免金鑰）。
逐日抓取並快取於 daily_cache/（hidden_files 下），每日更新只需抓最新 1 天。
定義與 2026-12-11 原版一致：
- 4 碼普通股（排除 ETF/ETN/權證/TDR），近 20 日平均成交量 >= 200 張
- OBV 上升：最新 OBV > 20 交易日前、> OBV 20 日均線、> 5 交易日前（55 交易日窗）
- 布林：20 日 SMA ± 2 母體標準差；下緣 close <= lower*1.01；上緣 close >= upper*0.99
更新流程：驗證通過才取代 staging indicators.json；舊名單先存
indicators_history/<as_of>.json，保留 30 天並更新 index.json。
失敗（資料未齊/檔數異常）不動舊名單，exit 非 0 並印 JSON 說明。
"""
import argparse, json, math, os, re, sys, time, urllib.request
from datetime import date, datetime, timedelta, timezone

BASE = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(BASE, "daily_cache")
STAGING = os.path.expanduser("~/workspace/github/tw-stock-large-order-monitor")
CODE_RE = re.compile(r"^[1-9][0-9]{3}$")
TW_TZ = timezone(timedelta(hours=8))
WINDOW = 55
RETENTION_DAYS = 30

def http_get(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")

def num(v):
    try:
        return float(str(v).replace(",", "").strip())
    except (TypeError, ValueError):
        return None

def fetch_day(d):
    """回傳 {code: [name, market, close, lots]}；休市回空 dict。快取優先。"""
    os.makedirs(CACHE_DIR, exist_ok=True)
    cache = os.path.join(CACHE_DIR, d.isoformat() + ".json")
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as f:
            return json.load(f)
    out = {}
    # TWSE
    url = (f"https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json"
           f"&date={d:%Y%m%d}&type=ALLBUT0999")
    for attempt in range(3):
        try:
            j = json.loads(http_get(url))
            break
        except Exception as e:
            if attempt == 2:
                raise RuntimeError(f"TWSE {d} fetch failed: {e}")
            time.sleep(2 * (attempt + 1))
    if j.get("stat") == "OK":
        for tb in j.get("tables", []):
            fields = tb.get("fields") or []
            if "證券代號" not in fields:
                continue
            for r in tb.get("data") or []:
                code, name = str(r[0]).strip(), str(r[1]).strip()
                close, shares = num(r[8]), num(r[2])
                if CODE_RE.match(code) and not name.endswith("-DR") and close:
                    out[code] = [name, "TWSE", close, round((shares or 0) / 1000, 1)]
    time.sleep(0.4)
    # TPEx
    url = (f"https://www.tpex.org.tw/www/zh-tw/afterTrading/otc"
           f"?date={d:%Y/%m/%d}&type=EW&response=json")
    for attempt in range(3):
        try:
            j = json.loads(http_get(url))
            break
        except Exception as e:
            if attempt == 2:
                raise RuntimeError(f"TPEx {d} fetch failed: {e}")
            time.sleep(2 * (attempt + 1))
    if j.get("stat") == "ok":
        for tb in j.get("tables", []):
            for r in tb.get("data") or []:
                code, name = str(r[0]).strip(), str(r[1]).strip()
                close, shares = num(r[2]), num(r[7])
                if CODE_RE.match(code) and not name.endswith("-DR") and close and code not in out:
                    out[code] = [name, "TPEx", close, round((shares or 0) / 1000, 1)]
    # 休市空值只快取過去日期（今天資料未齊不快取，避免誤判休市）
    if out or d < datetime.now(TW_TZ).date() - timedelta(days=1):
        with open(cache, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False)
    return out

def collect(target):
    """由 target 往回收集 WINDOW 個交易日。target 當日無資料 -> 視為未齊/休市。"""
    days = []  # [(date, dict)] 新到舊
    d = target
    first = True
    while len(days) < WINDOW and (target - d).days < 130:
        if d.weekday() < 5:
            data = fetch_day(d)
            if data:
                days.append((d, data))
            elif first:
                return None, f"{target} 官方收盤資料尚未齊全或休市（無資料），保留舊名單"
            time.sleep(0.3)
        first = False
        d -= timedelta(days=1)
    if len(days) < WINDOW:
        return None, f"交易日資料不足（{len(days)}/{WINDOW}），保留舊名單"
    days.reverse()
    return days, None

def screen(days):
    dates = [d for d, _ in days]
    latest = days[-1][1]
    series = {}
    for idx, (d, data) in enumerate(days):
        for code, (name, market, close, lots) in data.items():
            s = series.setdefault(code, {"name": name, "market": market, "pts": []})
            s["name"], s["market"] = name, market
            s["pts"].append((idx, close, lots))
    obv_list, lower_list, upper_list = [], [], []
    metrics = {}
    scanned = {"TWSE": 0, "TPEx": 0}
    for code, s in series.items():
        pts = s["pts"]
        if pts[-1][0] != WINDOW - 1 or len(pts) < 50:
            continue
        scanned[s["market"]] += 1
        closes = [p[1] for p in pts]
        lots = [p[2] for p in pts]
        avg_vol20 = sum(lots[-20:]) / 20
        # OBV
        obv, acc = [], 0.0
        for i in range(len(pts)):
            if i > 0:
                diff = closes[i] - closes[i - 1]
                acc += (1 if diff > 0 else -1 if diff < 0 else 0) * lots[i]
            obv.append(acc)
        last = len(obv) - 1
        sma20_obv = sum(obv[last - 19:last + 1]) / 20
        obv_up = obv[last] > obv[last - 20] and obv[last] > sma20_obv and obv[last] > obv[last - 5]
        # Bollinger
        c20 = closes[-20:]
        sma = sum(c20) / 20
        sd = math.sqrt(sum((c - sma) ** 2 for c in c20) / 20)
        upper, lower = sma + 2 * sd, sma - 2 * sd
        close = closes[-1]
        # 通道開口角度：中軌近5日斜率（%/日）換算角度 atan(|斜率|/0.5)，
        # 0.35%/日≈35度、0.50%/日≈45度；且帶寬較5日前擴大（開口放大）才分類
        c20_5 = closes[-25:-5]
        sma_5 = sum(c20_5) / 20
        sd_5 = math.sqrt(sum((c - sma_5) ** 2 for c in c20_5) / 20)
        slope = ((sma / sma_5) ** (1 / 5) - 1) * 100 if sma_5 else 0.0
        angle = math.degrees(math.atan(abs(slope) / 0.5))
        bw_now = (upper - lower) / sma * 100 if sma else 0.0
        bw_5 = (4 * sd_5) / sma_5 * 100 if sma_5 else 0.0
        opening = bw_now > bw_5
        if opening and slope >= 0.50: angle_class, angle_label = "up45", "開口向上45度"
        elif opening and slope >= 0.35: angle_class, angle_label = "up35", "開口向上35度"
        elif opening and slope <= -0.50: angle_class, angle_label = "down45", "開口向下45度"
        elif opening and slope <= -0.35: angle_class, angle_label = "down35", "開口向下35度"
        else: angle_class, angle_label = None, None
        angle_fields = {"mid_slope_pct_day": round(slope, 3),
                        "angle_deg": round(angle, 1),
                        "bandwidth_pct": round(bw_now, 1),
                        "bandwidth_change_5d": round(bw_now - bw_5, 2),
                        "angle_class": angle_class, "angle_label": angle_label}
        pct_b = (close - lower) / (upper - lower) if upper > lower else 0
        base = {"market": s["market"], "code": code, "name": s["name"],
                "close": close, "avg_volume_lots_20d": round(avg_vol20, 1)}
        fails = []
        if not obv[last] > obv[last - 20]: fails.append("最新 OBV 未高於 20 個交易日前")
        if not obv[last] > sma20_obv: fails.append("最新 OBV 未高於 OBV 20 日均線")
        if not obv[last] > obv[last - 5]: fails.append("最新 OBV 未高於 5 個交易日前")
        metrics[code] = {**base, "obv_up": obv_up, "obv_fails": fails,
                         "sma20": round(sma, 2), "upper": round(upper, 2),
                         "lower": round(lower, 2), "pct_b": round(pct_b, 3),
                         "liquid": avg_vol20 >= 200}
        if avg_vol20 < 200:
            continue
        if obv_up:
            strength = (obv[last] - obv[last - 20]) / (20 * avg_vol20) * 10 if avg_vol20 else 0
            obv_list.append({**base,
                "price_pct_20d": round((close / closes[-21] - 1) * 100, 2),
                "obv_strength": round(strength, 2)})
        if close <= lower * 1.01:
            lower_list.append({**base, "sma20": round(sma, 2), "upper": round(upper, 2),
                "lower": round(lower, 2), "pct_b": round(pct_b, 3), "obv_uptrend": obv_up,
                **angle_fields})
        if close >= upper * 0.99:
            upper_list.append({**base, "sma20": round(sma, 2), "upper": round(upper, 2),
                "lower": round(lower, 2), "pct_b": round(pct_b, 3), "obv_uptrend": obv_up,
                **angle_fields})
    obv_list.sort(key=lambda r: -r["obv_strength"])
    lower_list.sort(key=lambda r: r["pct_b"])
    upper_list.sort(key=lambda r: -r["pct_b"])
    return scanned, obv_list, lower_list, upper_list, metrics

def angle_summary(lower_list, upper_list):
    """開口角度分類檔數與45度清單（每日報告通知用，歷史隨名單保留30天）。"""
    counts = {"up45": 0, "up35": 0, "down45": 0, "down35": 0}
    by_list = {}
    strong = {"up45": [], "down45": []}
    for key, rows in (("bollinger_upper", upper_list), ("bollinger_lower", lower_list)):
        c = {"up45": 0, "up35": 0, "down45": 0, "down35": 0}
        for r in rows:
            ac = r.get("angle_class")
            if ac in counts:
                counts[ac] += 1; c[ac] += 1
                if ac in strong:
                    strong[ac].append({"code": r["code"], "name": r["name"], "list": key,
                                       "angle_deg": r["angle_deg"],
                                       "mid_slope_pct_day": r["mid_slope_pct_day"]})
        by_list[key] = c
    for v in strong.values():
        v.sort(key=lambda x: -x["angle_deg"])
    return {"counts": counts, "by_list": by_list, "strong45": strong}

def diff_lists(prev, payload_lists, metrics, prev_as_of, as_of):
    """與前一份名單比對：移出（含白話原因）與新進。"""
    removed, added = {}, {}
    for key in ("obv_uptrend", "bollinger_lower", "bollinger_upper"):
        prev_rows = {r["code"]: r for r in (prev or {}).get(key, [])}
        new_codes = {r["code"] for r in payload_lists[key]}
        added[key] = sorted(new_codes - set(prev_rows)) if prev else []
        rows = []
        for code, prow in prev_rows.items():
            if code in new_codes:
                continue
            m = metrics.get(code)
            if m is None:
                reason = "當日資料缺漏或已下市/停牌，無法判定指標，暫時移出"
                rows.append({"code": code, "name": prow.get("name"), "market": prow.get("market"),
                             "close": None, "reason": reason})
                continue
            if not m["liquid"]:
                reason = f"20 日均量降至 {m['avg_volume_lots_20d']} 張（<200 張流動性門檻），移出"
            elif key == "bollinger_lower":
                reason = (f"已沒碰觸下緣：收盤 {m['close']} 元，高於下緣 {m['lower']} 元"
                          f"（%B {m['pct_b']}，碰觸條件為收盤 ≤ 下緣×1.01）")
            elif key == "bollinger_upper":
                reason = (f"已沒碰觸上緣：收盤 {m['close']} 元，低於上緣 {m['upper']} 元"
                          f"（%B {m['pct_b']}，碰觸條件為收盤 ≥ 上緣×0.99）")
            else:
                reason = "OBV 不再正成長趨勢：" + "、".join(m["obv_fails"] or ["條件不符"])
            rows.append({"code": code, "name": m["name"], "market": m["market"],
                         "close": m["close"], "lower": m["lower"], "upper": m["upper"],
                         "pct_b": m["pct_b"], "avg_volume_lots_20d": m["avg_volume_lots_20d"],
                         "reason": reason})
        removed[key] = rows
    return {"compared_to": prev_as_of, "as_of": as_of, "removed": removed, "added": added}

CATEGORY_LABELS = {"obv_uptrend": "OBV", "bollinger_lower": "布林下", "bollinger_upper": "布林上"}

def removed_duplicates(today_removed, as_of, prior_payloads):
    """移出重複核對：當日跨類別重複 + 30 天累計重複移出（>=2 次）。

    prior_payloads 為歷史/現有 payload 清單（各含 as_of 與 removed），
    以 as_of 去重、只計 as_of 前 30 天內且早於今日者，再加今日移出。
    """
    def collect(removed):
        by_code = {}
        for key, rows in (removed or {}).items():
            for r in rows or []:
                e = by_code.setdefault(r["code"], {"code": r["code"], "name": r.get("name"),
                                                   "categories": [], "reasons": {}})
                if key not in e["categories"]:
                    e["categories"].append(key)
                e["reasons"][key] = r.get("reason")
        return by_code
    same_day = []
    for e in collect(today_removed).values():
        if len(e["categories"]) >= 2:
            same_day.append({"code": e["code"], "name": e["name"],
                             "count": len(e["categories"]),
                             "categories": e["categories"],
                             "category_labels": [CATEGORY_LABELS.get(c, c) for c in e["categories"]],
                             "reasons": e["reasons"]})
    same_day.sort(key=lambda x: (-x["count"], x["code"]))
    # 跨日累計：今日 + 30 天內歷史 payload 的 removed
    target = date.fromisoformat(as_of)
    cutoff = target - timedelta(days=RETENTION_DAYS)
    by_date = {}
    for p in prior_payloads or []:
        d = p.get("as_of")
        if d and d < as_of and date.fromisoformat(d) >= cutoff and p.get("removed"):
            by_date.setdefault(d, p["removed"])
    records = {as_of: today_removed, **by_date}
    agg = {}
    for d in sorted(records):
        for key, rows in (records[d] or {}).items():
            for r in rows or []:
                a = agg.setdefault(r["code"], {"code": r["code"], "name": r.get("name"),
                                               "count": 0, "events": []})
                a["count"] += 1
                # 累計事件緊湊字串 "MM-DD:category,..."（原因在各日 removed 內），
                # 避免檔案膨脹到無法部署上傳
                a["events"].append(f"{d[5:]}:{key}")
    for a in agg.values():
        a["events"] = ",".join(a["events"])
    cumulative = [a for a in agg.values() if a["count"] >= 2]
    cumulative.sort(key=lambda x: (-x["count"], x["code"]))
    return {"as_of": as_of, "retention_days": RETENTION_DAYS,
            "records_days": len(records),
            "records_from": min(records) if records else None,
            "records_to": max(records) if records else None,
            "same_day": same_day, "cumulative_30d": cumulative}

def archive_and_prune(staging, new_as_of):
    """舊名單存歷史、清理 >30 天、更新 index。回傳歷史日期清單。"""
    hist_dir = os.path.join(staging, "indicators_history")
    os.makedirs(hist_dir, exist_ok=True)
    cur_path = os.path.join(staging, "indicators.json")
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
        d = date.fromisoformat(fn[:-5])
        if d < cutoff:
            os.remove(os.path.join(hist_dir, fn))
        else:
            dates.append(fn[:-5])
    with open(os.path.join(hist_dir, "index.json"), "w", encoding="utf-8") as f:
        json.dump({"retention_days": RETENTION_DAYS, "dates": dates,
                   "note": "歷史名單保留 30 天，超過自動刪除；最新名單在 /indicators.json"},
                  f, ensure_ascii=False)
    return dates

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--as-of", default=None, help="篩選日期 YYYY-MM-DD，預設今天（台北）")
    ap.add_argument("--staging", default=STAGING)
    ap.add_argument("--dry-run", action="store_true", help="只篩選不寫入 staging")
    args = ap.parse_args()
    target = date.fromisoformat(args.as_of) if args.as_of else datetime.now(TW_TZ).date()
    days, err = collect(target)
    if err:
        print(json.dumps({"ok": False, "as_of": str(target), "error": err}, ensure_ascii=False))
        return 2
    scanned, obv_list, lower_list, upper_list, metrics = screen(days)
    counts = {"obv_uptrend": len(obv_list), "bollinger_lower": len(lower_list),
              "bollinger_upper": len(upper_list)}
    total_scanned = sum(scanned.values())
    # 合理性驗證：避免半套/空名單取代舊名單（上限放寬：2026-12-21 大漲日 OBV 551 檔為真實突破舊 500 上限）
    if not (total_scanned > 1500 and 20 <= counts["obv_uptrend"] <= 900
            and 5 <= counts["bollinger_lower"] <= 500 and 3 <= counts["bollinger_upper"] <= 500):
        print(json.dumps({"ok": False, "as_of": str(target), "counts": counts,
                          "scanned": scanned, "error": "檔數異常，保留舊名單"}, ensure_ascii=False))
        return 3
    payload = {
        "as_of": target.isoformat(),
        "note": f"盤後篩選結果，以 {target} 收盤為準，每個交易日收盤後自動更新。非投資建議。",
        "source": "TWSE MI_INDEX + TPEx 每日收盤行情（官方、免金鑰）",
        "generated_at": datetime.now(TW_TZ).isoformat(timespec="seconds"),
        "definitions": {
            "scope": f"4 碼普通股（排除 ETF/ETN/權證），近 20 日平均成交量 >= 200 張；掃描上市 {scanned['TWSE']} 檔、上櫃 {scanned['TPEx']} 檔，資料窗 {days[0][0]} 至 {days[-1][0]} 共 {WINDOW} 個交易日。",
            "obv_uptrend": "OBV 上升：最新 OBV > 20 個交易日前、> OBV 20 日均線、且 > 5 個交易日前。",
            "bollinger": "布林通道：20 日收盤均線 ± 2 倍母體標準差。下緣觸及：收盤 <= 下軌 x 1.01；上緣觸及：收盤 >= 上軌 x 0.99。%B = (收盤-下軌)/(上軌-下軌)。",
            "bollinger_angle": "通道開口角度：中軌（20日均線）近5日斜率以每日漲跌幅%量化，角度=atan(|斜率|/0.5)，斜率0.35%/日≈35度、0.50%/日≈45度（依價格%校正，不受股價高低影響）；同時帶寬（上軌-下軌)/中軌較5日前擴大（開口放大）才分類為開口向上/向下35度或45度。",
        },
        "counts": counts,
        "obv_uptrend": obv_list,
        "bollinger_lower": lower_list,
        "bollinger_upper": upper_list,
        "bollinger_angle": angle_summary(lower_list, upper_list),
    }
    # 與前一份名單比對移出/新進（讀 staging 現有名單；同日重跑則與歷史中前一份比）
    prev, prev_as_of = None, None
    cur_path = os.path.join(args.staging, "indicators.json")
    hist_dir = os.path.join(args.staging, "indicators_history")
    candidates_prev = []
    if os.path.exists(cur_path):
        with open(cur_path, encoding="utf-8") as f:
            candidates_prev.append(json.load(f))
    if os.path.isdir(hist_dir):
        for fn in sorted(os.listdir(hist_dir), reverse=True):
            if re.match(r"^\d{4}-\d{2}-\d{2}\.json$", fn):
                with open(os.path.join(hist_dir, fn), encoding="utf-8") as f:
                    candidates_prev.append(json.load(f))
    for cand in candidates_prev:
        if cand.get("as_of") and cand["as_of"] < target.isoformat():
            prev, prev_as_of = cand, cand["as_of"]
            break
    diff = diff_lists(prev, {"obv_uptrend": obv_list, "bollinger_lower": lower_list,
                             "bollinger_upper": upper_list}, metrics, prev_as_of, target.isoformat())
    payload["removed"] = diff["removed"]
    payload["added"] = diff["added"]
    payload["compared_to"] = prev_as_of
    payload["removed_duplicates"] = removed_duplicates(
        diff["removed"], target.isoformat(), candidates_prev)
    result = {"ok": True, "as_of": target.isoformat(), "counts": counts,
              "compared_to": prev_as_of,
              "removed_counts": {k: len(v) for k, v in diff["removed"].items()},
              "added_counts": {k: len(v) for k, v in diff["added"].items()},
              "removed_duplicates": payload["removed_duplicates"],
              "scanned": scanned, "window": [str(days[0][0]), str(days[-1][0])],
              "bollinger_angle": payload["bollinger_angle"],
              "candidates_dedup": len({r["code"] for r in obv_list + lower_list + upper_list})}
    if args.dry_run:
        result["dry_run"] = True
        print(json.dumps(result, ensure_ascii=False))
        return 0
    hist_dates = archive_and_prune(args.staging, target.isoformat())
    tmp = os.path.join(args.staging, "indicators.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(args.staging, "indicators.json"))
    result["history_dates"] = hist_dates
    # 當沖推薦基準檔同步再生（失敗不擋名單更新，保留舊基準）
    try:
        sys.path.insert(0, BASE)
        sys.path.insert(0, args.staging)
        import daytrade_baseline
        result["daytrade_baseline"] = daytrade_baseline.generate(
            args.staging, target.isoformat())
    except Exception as e:
        result["daytrade_baseline"] = {"ok": False, "error": str(e)}
    # DMI 黃金/死亡交叉名單同步再生（失敗不擋名單更新，保留舊 DMI 名單）
    try:
        sys.path.insert(0, BASE)
        sys.path.insert(0, args.staging)
        import dmi_lists
        result["dmi"] = dmi_lists.generate(args.staging, target.isoformat())
    except Exception as e:
        result["dmi"] = {"ok": False, "error": str(e)}
    # 訊號績效追蹤同步更新（記錄當日盤中訊號+回算1/3/5日，失敗不擋）
    try:
        sys.path.insert(0, BASE)
        sys.path.insert(0, args.staging)
        import signal_performance
        result["signal_performance"] = signal_performance.generate(
            args.staging, target.isoformat(), record=True)
    except Exception as e:
        result["signal_performance"] = {"ok": False, "error": str(e)}
    print(json.dumps(result, ensure_ascii=False))
    return 0

if __name__ == "__main__":
    sys.exit(main())
