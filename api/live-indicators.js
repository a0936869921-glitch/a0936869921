// CK誌台股天書 — OBV / 布林候選股盤中即時報價（Vercel serverless function）
// 候選股 = indicators.json 三份盤後篩選清單（OBV 上升 / 布林下緣 / 布林上緣）
// + dmi.json 四份 DMI 名單（黃金/死亡/即將黃金/即將死亡交叉）去重。
// 資料來源：共用全抓模組 lib/quotes-all（Yahoo 批次打底＋spark＋MIS 小批次覆蓋，
// 免註冊免金鑰；2026-12-28 修復：舊版 MIS 80 檔大批全並行＋巨大重試請求在
// 盤中降級時整批失敗、Yahoo 逐檔備援上限 80，導致 502 檔只剩 80 檔有值）。
// Yahoo 列標示「備援」、lastLots=null。單檔抓不到標示 available:false。

const indicators = require("../indicators.json");
const { fetchAllQuotes } = require("../lib/quotes-all");
let dmiLists = {};
try { dmiLists = require("../dmi.json"); } catch (_) { dmiLists = {}; }

// 已知在 MIS 是 tse_ 前綴（即使分類上屬上櫃熱門）
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);

function candidates() {
  const byCode = new Map();
  for (const key of ["obv_uptrend", "bollinger_lower", "bollinger_upper"]) {
    for (const r of indicators[key] || []) {
      if (!byCode.has(r.code)) byCode.set(r.code, r);
    }
  }
  for (const key of ["golden", "death", "near_golden", "near_death"]) {
    for (const r of dmiLists[key] || []) {
      if (!byCode.has(r.code)) byCode.set(r.code, r);
    }
  }
  return [...byCode.values()].map((r) => ({
    code: r.code,
    name: r.name,
    market: r.market,
    exchange: TSE_OVERRIDE.has(r.code) ? "tse" : r.market === "TPEx" ? "otc" : "tse",
  }));
}

const CACHE_MS = 25000; // 伺服器端快取至少 25 秒，保護證交所/Yahoo 額度
let cachedPayload = null;
let cachedAt = 0;

function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

module.exports = async (req, res) => {
  try {
    const force = /[?&]force=1/.test(req.url || "");
    if (!force && cachedPayload && Date.now() - cachedAt < CACHE_MS) {
      res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
      res.status(200).json(cachedPayload);
      return;
    }
    const list = candidates();
    const all = await fetchAllQuotes(list, { force });
    const byCode = all.byCode || new Map();

    const quotes = list.map((i) => {
      const q = byCode.get(i.code) || null;
      const price = q ? q.price : null;
      const prevClose = q ? q.prevClose : null;
      const change =
        price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
      const changePct =
        change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
      const totalLots = q && q.lots !== null && q.lots !== undefined ? Math.trunc(q.lots) : 0;
      const obvDirection =
        change === null || change === 0 ? 0 : change > 0 ? 1 : -1;
      const isYahoo = q && q.source === "yahoo";
      return {
        code: i.code,
        name: i.name,
        market: i.market,
        exchange: i.exchange,
        date: q ? String(q.date || "").replace(/-/g, "") : "",
        time: q ? q.time || "" : "",
        price,
        prevClose,
        change,
        changePct,
        totalLots,
        lastLots: null,
        source: price === null ? "missing" : isYahoo ? "yahoo" : "twse",
        sourceLabel: isYahoo ? "Yahoo Finance（備援）" : "證交所 MIS",
        obvDirection,
        obvEstimateLots: obvDirection * totalLots,
        available: price !== null,
      };
    });

    const now = taipeiNow();
    const mins = now.getHours() * 60 + now.getMinutes();
    const intraday =
      now.getDay() >= 1 && now.getDay() <= 5 && mins >= 9 * 60 && mins <= 13 * 60 + 30;
    const available = quotes.filter((q) => q.available);
    const yahooCount = quotes.filter((q) => q.source === "yahoo").length;

    const payload = {
      updatedAt: new Date().toISOString(),
      indicatorsAsOf: indicators.as_of,
      intraday,
      marketStatus: intraday ? "盤中" : "非盤中（顯示最後資料）",
      count: quotes.length,
      availableCount: available.length,
      missingCount: quotes.length - available.length,
      sourceCounts: {
        twse: quotes.filter((q) => q.source === "twse").length,
        yahoo: yahooCount,
        missing: quotes.filter((q) => q.source === "missing").length,
      },
      fallback: {
        used: yahooCount > 0,
        attempted: list.length,
        succeeded: yahooCount,
        failed: quotes.length - available.length,
        skippedOverCap: 0,
        cap: null,
        concurrency: null,
        misQuoted: all.misQuoted || 0,
        yahooQuoted: all.yahooQuoted || 0,
        sparkQuoted: all.sparkQuoted || 0,
        misStopped: all.misStopped || null,
        yahooStopped: all.yahooStopped || null,
      },
      quotes,
      note: (yahooCount > 0 ? "部分股票證交所 MIS 抓不到，改用 Yahoo Finance 備援（免金鑰，標示「備援」，價格可能略延遲），Yahoo 沒有最新一筆張數、總量口徑略有差異。" : "") + "即時價為證交所 MIS 行情；布林軌道沿用盤後篩選日的 upper/lower 固定軌道，即時 %B 以即時價代入。今日量能方向為盤中 OBV 估算（sign(即時價-昨收) x 今日累積量），開盤初期量小參考性低，正式 OBV 以收盤為準。非投資建議。",
    };
    // 覆蓋太差不快取，避免把壞結果鎖 25 秒
    if (available.length >= quotes.length * 0.5) {
      cachedPayload = payload;
      cachedAt = Date.now();
    }
    res.setHeader("Cache-Control", force || available.length < quotes.length * 0.5
      ? "no-store" : "s-maxage=25, stale-while-revalidate=30");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
