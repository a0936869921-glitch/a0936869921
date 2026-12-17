// 台股大單監控 — 證交所 MIS 即時報價代理（Vercel serverless function）
// 資料來源：證交所 MIS 為主（免金鑰）；MIS 缺漏/失敗時才用 Yahoo Finance
// 備援補價格/累積量/昨收（免註冊免金鑰）。Yahoo 沒有最新一筆張數，
// 備援列 lastLots=null、大單判斷降級（不列大單）。本檔案不包含任何金鑰。
// 注意：這是「最新一筆」取樣，兩次更新之間的大單可能漏掉；
// 13:30 收盤集合競價的成交量是集合撮合量，不是單筆，不列為大單。

const THRESHOLD_LOTS = 300;
const stockIndex = require("../stocks.json");
const NAME_BY_CODE = new Map((stockIndex.stocks || []).map(([code, name]) => [code, name]));

// 與 large_order_scan.py 相同的 38 檔監控清單（已排除 ETF 與銀行/金控股）
// 市值=當下價格×發行股數（TWSE/TPEx OpenAPI 官方股數，market_shares.json），
// 超過 100 億元才能編入排榜；價格分三類：300元以下/300-800元/800元以上。
const marketShares = require("../market_shares.json");
const SHARES = marketShares.shares || {};
const MARKET_CAP_MIN_YI = 100;
function priceGroup(p) {
  if (p === null || p === undefined) return null;
  if (p <= 300) return "300元以下";
  if (p <= 800) return "300-800元";
  return "800元以上";
}
const WATCHLIST = [
  // 權值 / AI / 半導體 / 傳產金融
  ["tse", "2330"], ["tse", "2317"], ["tse", "2454"], ["tse", "2308"],
  ["tse", "2382"], ["tse", "3231"], ["tse", "3037"], ["tse", "3443"],
  ["tse", "3034"], ["tse", "3035"], ["tse", "3017"], ["tse", "2345"],
  ["tse", "3711"], ["tse", "2383"], ["tse", "3008"], ["tse", "3661"],
  ["tse", "6669"], ["tse", "2357"], ["tse", "2376"], ["tse", "2408"],
  ["tse", "2409"], ["tse", "2603"], ["tse", "2609"], ["tse", "2618"],
  ["tse", "1301"], ["tse", "1303"], ["tse", "2002"], ["tse", "1101"],
  ["tse", "1326"], ["tse", "2412"],
  // 上櫃熱門
  ["otc", "8299"], ["tse", "6446"], ["tse", "6515"], ["otc", "6223"],
  ["otc", "5274"], ["otc", "3081"], ["tse", "6805"], ["otc", "3491"],
];


const CACHE_MS = 25000; // 伺服器端快取至少 25 秒，保護證交所/Yahoo 額度
const YAHOO_MAX_REQUESTS = 38; // 每請求 Yahoo 上限
const YAHOO_CONCURRENCY = 4;
let cachedPayload = null;
let cachedAt = 0;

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
    if (cachedPayload && Date.now() - cachedAt < CACHE_MS) {
      res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
      res.status(200).json(cachedPayload);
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
        shares: (SHARES[code] && SHARES[code].shares) || null,
        marketCapYi: price !== null && SHARES[code]
          ? Math.round((price * SHARES[code].shares) / 1e8 * 10) / 10 : null,
        priceGroup: priceGroup(price),
      };
    });

    const allQuotes = quotes;
    const eligible = allQuotes.filter(
      (q) => q.marketCapYi !== null && q.marketCapYi > MARKET_CAP_MIN_YI);
    const excludedByMarketCap = allQuotes
      .filter((q) => !(q.marketCapYi !== null && q.marketCapYi > MARKET_CAP_MIN_YI))
      .map((q) => ({ code: q.code, name: q.name, price: q.price, marketCapYi: q.marketCapYi }));
    const groupCounts = { "300元以下": 0, "300-800元": 0, "800元以上": 0 };
    eligible.forEach((q) => { if (groupCounts[q.priceGroup] !== undefined) groupCounts[q.priceGroup]++; });
    const payload = {
      updatedAt: new Date().toISOString(),
      thresholdLots: THRESHOLD_LOTS,
      count: eligible.length,
      largeCount: eligible.filter((q) => q.isLarge).length,
      priceGroups: groupCounts,
      marketCapMinYi: MARKET_CAP_MIN_YI,
      sharesAsOf: marketShares.as_of || null,
      excludedByMarketCap,
      sourceCounts: {
        twse: eligible.filter((q) => q.source === "twse").length,
        yahoo: eligible.filter((q) => q.source === "yahoo").length,
        missing: eligible.filter((q) => q.source === "missing").length,
      },
      fallback,
      quotes: eligible,
      note: fallback.used
        ? "部分股票證交所 MIS 抓不到，改用 Yahoo Finance 備援（免金鑰，標示「備援」）：Yahoo 沒有最新一筆張數，該檔大單判斷降級、不列大單，總量口徑與證交所略有差異。非投資建議。"
        : "資料來源：證交所 MIS 即時行情。最新一筆取樣，兩次更新之間的大單可能漏掉；13:30 收盤集合競價不列為大單。非投資建議。",
    };
    cachedPayload = payload;
    cachedAt = Date.now();
    res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
