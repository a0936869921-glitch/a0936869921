#!/usr/bin/env python3
"""
Yahoo Finance 備援行情（免金鑰、非官方介面）。

用途：證交所 MIS 抓不到或 missing 過多時，補價格與累積總量。
限制：
- Yahoo 沒有「最新一筆成交張數」，大單監控備援只能用總量變化分支。
- 非官方介面，可能被限流（429）或改版；只在 MIS 缺漏時才打，
  並限制單輪請求數與並行數，避免打爆 Yahoo。
- 總量優先用 meta.regularMarketVolume（股），與證交所每日收盤
  成交股數口徑較接近；缺漏時退回 1 分鐘 volume 加總（會低估）。
- 後綴：上市 .TW、上櫃 .TWO。6446/6515/6805 在 MIS 是 tse_ 前綴，
  Yahoo 實測也是 .TW（2026-12-12 驗證，.TWO 回 404）。
"""
import json
import random
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta

TW_TZ = timezone(timedelta(hours=8))
YAHOO_CHART_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?interval=1m&range=1d"


def yahoo_suffix(market_or_ex):
    """market_or_ex: 'TWSE'/'tse' -> '.TW'；'TPEx'/'otc' -> '.TWO'。"""
    return ".TW" if str(market_or_ex).upper() in ("TWSE", "TSE") else ".TWO"


def fetch_yahoo_quote(code, market_or_ex, timeout=15):
    """抓單檔 Yahoo 即時（近即時）價格與累積總量。

    回傳 dict：code, price, total_lots, volume_basis, date, time, source。
    失敗回傳 None。
    """
    symbol = f"{code}{yahoo_suffix(market_or_ex)}"
    url = YAHOO_CHART_URL.format(symbol=symbol)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        print(f"Yahoo {symbol} error: HTTP {e.code}", file=sys.stderr)
        if e.code in (403, 429):
            return {"_http_status": e.code}  # 限流訊號，批次層立即停
        return None
    except Exception as e:
        print(f"Yahoo {symbol} error: {e}", file=sys.stderr)
        return None
    result = (data.get("chart") or {}).get("result") or []
    if not result:
        return None
    meta = result[0].get("meta") or {}
    price = meta.get("regularMarketPrice")
    if price is None:
        return None

    total_shares = meta.get("regularMarketVolume")
    volume_basis = "regularMarketVolume"
    if not total_shares:
        quote = ((result[0].get("indicators") or {}).get("quote") or [{}])[0]
        total_shares = sum(v for v in (quote.get("volume") or []) if v)
        volume_basis = "1m_volume_sum_may_underestimate"
    if not total_shares:
        return None

    ts = meta.get("regularMarketTime")
    dt = datetime.fromtimestamp(ts, TW_TZ) if ts else datetime.now(TW_TZ)
    return {
        "code": code,
        "symbol": symbol,
        "price": price,
        "total_lots": round(total_shares / 1000, 1),
        "volume_basis": volume_basis,
        "date": dt.strftime("%Y-%m-%d"),
        "time": dt.strftime("%H:%M:%S"),
        "source": "yahoo",
    }


def fetch_yahoo_many(items, max_requests=200, max_workers=4, timeout=15,
                     deadline_mono=None):
    """批次補抓。items: list of (code, market_or_ex)。

    回傳 (quotes_by_code, stats)。超過 max_requests 的部分不抓，
    計入 stats['skipped_over_cap']，避免單輪打爆 Yahoo。
    deadline_mono（time.monotonic 截止點）到了就用已取得資料先回，
    未完成請求取消/放棄等待，不拖住整輪（2026-12-15 開盤速度修復）。
    """
    stats = {
        "attempted": 0,
        "succeeded": 0,
        "failed": 0,
        "skipped_over_cap": max(0, len(items) - max_requests),
        "max_requests": max_requests,
        "stopped_reason": None,
        "deadline_hit": False,
    }
    todo = items[:max_requests]
    quotes = {}
    if not todo:
        return quotes, stats
    # 防撞牆（2026-12-15）：並行上限 4、逐批錯峰+抖動啟動；
    # 403/429 立即取消未啟動請求，不硬打 Yahoo。
    workers = max(1, min(max_workers, 4))
    pool = ThreadPoolExecutor(max_workers=workers)
    futures = {}
    try:
        for it in todo:
            if deadline_mono and time.monotonic() >= deadline_mono:
                stats["deadline_hit"] = True
                stats["skipped_over_cap"] += len(todo) - stats["attempted"]
                break
            fut = pool.submit(fetch_yahoo_quote, it[0], it[1], timeout)
            futures[fut] = it[0]
            stats["attempted"] += 1
            time.sleep(0.03 + random.uniform(0, 0.04))
        remaining = None
        if deadline_mono:
            remaining = max(0.0, deadline_mono - time.monotonic())
        try:
            done_iter = as_completed(futures, timeout=remaining)
            for fut in done_iter:
                code = futures[fut]
                try:
                    q = fut.result()
                except Exception:
                    q = None
                if q and q.get("_http_status") in (403, 429):
                    stats["failed"] += 1
                    if not stats["stopped_reason"]:
                        stats["stopped_reason"] = f"http_{q['_http_status']}"
                        for other in futures:
                            other.cancel()
                elif q:
                    quotes[code] = q
                    stats["succeeded"] += 1
                elif not fut.cancelled():
                    stats["failed"] += 1
        except TimeoutError:
            stats["deadline_hit"] = True
            pending = [f for f in futures if not f.done()]
            stats["failed"] += len(pending)
            for f in pending:
                f.cancel()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return quotes, stats
