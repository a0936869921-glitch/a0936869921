// 自選批次報價 — 證交所 MIS 即時報價代理（Vercel serverless function）
// 資料來源：證交所 MIS 為主（免金鑰）；MIS 缺漏/失敗時才用 Yahoo Finance
// 備援補價格/累積量/昨收（免註冊免金鑰）。Yahoo 沒有最新一筆張數，
// 備援列 lastLots=null、大單判斷降級（不列大單）。本檔案不包含任何金鑰。
// 注意：這是「最新一筆」取樣，兩次更新之間的大單可能漏掉；
// 13:30 收盤集合競價的成交量是集合撮合量，不是單筆，不列為大單。

const THRESHOLD_LOTS = 300;
const stockIndex = require("../stocks.json");
const NAME_BY_CODE = new Map((stockIndex.stocks || []).map(([code, name]) => [code, name]));

const INFO_BY_CODE = new Map((stockIndex.stocks || []).map(([code, name, market]) => [code, { name, market }]));
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);
function exchangeFor(code) {
  if (TSE_OVERRIDE.has(code)) return "tse";
  const info = INFO_BY_CODE.get(code);
  return info && info.market === "TPEx" ? "otc" : "tse";
}


const CACHE_MS = 25000; // 伺服器端快取至少 25 秒，保護證交所/Yahoo 額度
const YAHOO_MAX_REQUESTS = 80; // 每請求 Yahoo 上限
const YAHOO_CONCURRENCY = 4;
const cacheByKey = new Map();

async function fetchYahoo(code, exchange) {
  const suffix = exchange === "otc" ? "TWO" : "TW";
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.${suffix}?interval=1m&range=1d`;
  const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error(`Yahoo HTTP ${resp.status}`);
  const data = await resp.json();
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  const meta = result && result.meta;
  const price = meta ? num(meta.regularMarketPrice) : null;
  if (price === null) return null;
  const when = meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000) : null;
  const volumeShares = num(meta.regularMarketVolume);
  return {
    price,
    prevClose: num(meta.previousClose) ?? num(meta.chartPreviousClose),
    totalLots: volumeShares !== null ? Math.round(volumeShares / 1000) : null,
    date: when ? when.toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).replace(/\//g, "") : "",
    time: when ? when.toLocaleTimeString("en-GB", { timeZone: "Asia/Taipei", hour12: false }) : "",
  };
}

async function fillYahoo(missing) {
  // missing: [{code, exchange}]；回傳 Map code->yahoo 資料與統計。只在 MIS 缺漏時呼叫。
  const attemptedItems = missing.slice(0, YAHOO_MAX_REQUESTS);
  const filled = new Map();
  let failed = 0;
  for (let i = 0; i < attemptedItems.length; i += YAHOO_CONCURRENCY) {
    const batch = attemptedItems.slice(i, i + YAHOO_CONCURRENCY);
    const results = await Promise.allSettled(batch.map((it) => fetchYahoo(it.code, it.exchange)));
    results.forEach((r, j) => {
      if (r.status === "fulfilled" && r.value) filled.set(batch[j].code, r.value);
      else failed++;
    });
  }
  return {
    filled,
    stats: {
      used: filled.size > 0,
      attempted: attemptedItems.length,
      succeeded: filled.size,
      failed,
      skippedOverCap: Math.max(0, missing.length - attemptedItems.length),
      cap: YAHOO_MAX_REQUESTS,
      concurrency: YAHOO_CONCURRENCY,
    },
  };
}

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

module.exports = async (req, res) => {
  try {
    const raw = String((req.query && req.query.codes) || "");
    const codes = [...new Set(raw.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean))].slice(0, 100);
    if (!codes.length || codes.some((c) => !/^[0-9A-Z]{4,6}$/.test(c) || !INFO_BY_CODE.has(c))) {
      res.status(400).json({ error: "codes 參數不正確" });
      return;
    }
    const WATCHLIST = codes.map((code) => [exchangeFor(code), code]);
    const cacheKey = codes.join(",");
    const hit = cacheByKey.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
      res.status(200).json(hit.payload);
      return;
    }
    let byCode = new Map();
    let misError = "";
    try {
      const exCh = WATCHLIST.map(([ex, code]) => `${ex}_${code}.tw`).join("|");
      const url =
        "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
        `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
      const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
      if (!resp.ok) throw new Error(`MIS HTTP ${resp.status}`);
      const data = await resp.json();
      const msgs = Array.isArray(data.msgArray) ? data.msgArray : [];
      byCode = new Map(msgs.filter((m) => m && m.c).map((m) => [m.c, m]));
    } catch (err) {
      misError = String(err && err.message ? err.message : err);
    }

    const missing = WATCHLIST.filter(([ex, code]) => {
      const m = byCode.get(code);
      return !m || (num(m.z) === null && num(m.trade && m.trade.z) === null);
    }).map(([exchange, code]) => ({ code, exchange }));
    const { filled: yahooByCode, stats: fallback } =
      missing.length ? await fillYahoo(missing) : { filled: new Map(), stats: { used: false, attempted: 0, succeeded: 0, failed: 0, skippedOverCap: 0, cap: YAHOO_MAX_REQUESTS, concurrency: YAHOO_CONCURRENCY } };
    if (misError) fallback.reason = `MIS 失敗：${misError}`;

    const quotes = WATCHLIST.map(([ex, code]) => {
      const m = byCode.get(code) || {};
      const misPrice = num(m.z) ?? num(m.trade && m.trade.z);
      const y = misPrice === null ? yahooByCode.get(code) : null;
      const price = misPrice ?? (y ? y.price : null);
      const prevClose = num(m.y) ?? (y ? y.prevClose : null);
      const change =
        price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
      const changePct =
        change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
      const time = y ? y.time : m.t || (m.trade && m.trade.t) || "";
      const isCloseAuction = !y && (time === "13:30:00" || time === "13:30");
      const lastLots = y ? null : Math.trunc(num(m.trade && m.trade.v) ?? 0);
      return {
        code,
        name: m.n || NAME_BY_CODE.get(code) || "",
        exchange: ex,
        date: y ? y.date : m.d || "",
        time,
        price,
        prevClose,
        change,
        changePct,
        totalLots: y ? y.totalLots : Math.trunc(num(m.v) ?? 0),
        lastLots,
        isCloseAuction,
        isLarge: !y && !isCloseAuction && lastLots >= THRESHOLD_LOTS,
        source: y ? "yahoo" : price !== null ? "twse" : "missing",
        sourceLabel: y ? "Yahoo Finance（備援）" : "證交所 MIS",
      };
    });

    const payload = {
      updatedAt: new Date().toISOString(),
      thresholdLots: THRESHOLD_LOTS,
      count: quotes.length,
      largeCount: quotes.filter((q) => q.isLarge).length,
      sourceCounts: {
        twse: quotes.filter((q) => q.source === "twse").length,
        yahoo: quotes.filter((q) => q.source === "yahoo").length,
        missing: quotes.filter((q) => q.source === "missing").length,
      },
      fallback,
      quotes,
      note: fallback.used
        ? "部分股票證交所 MIS 抓不到，改用 Yahoo Finance 備援（免金鑰，標示「備援」）：Yahoo 沒有最新一筆張數，該檔大單判斷降級、不列大單，總量口徑與證交所略有差異。非投資建議。"
        : "資料來源：證交所 MIS 即時行情。最新一筆取樣，兩次更新之間的大單可能漏掉；13:30 收盤集合競價不列為大單。非投資建議。",
    };
    cacheByKey.set(cacheKey, { payload, at: Date.now() });
    res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
