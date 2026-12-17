// CK誌台股天書 — OBV / 布林候選股盤中即時報價（Vercel serverless function）
// 候選股 = indicators.json 三份盤後篩選清單（OBV 上升 / 布林下緣 / 布林上緣）
// + dmi.json 四份 DMI 名單（黃金/死亡/即將黃金/即將死亡交叉）去重。
// 資料來源：證交所 MIS 即時行情為主（免金鑰）；MIS 缺漏/失敗時才用
// Yahoo Finance 備援補價格/累積量/昨收（免註冊免金鑰，上限與並行見下）。
// Yahoo 沒有最新一筆張數，備援列 lastLots=null。本檔案不包含任何金鑰。
// 單檔抓不到資料時標示 available:false，不讓整支 API 失敗。

const indicators = require("../indicators.json");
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
const YAHOO_MAX_REQUESTS = 80; // 每請求 Yahoo 上限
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

async function fetchMis(items) {
  const exCh = items.map((i) => `${i.exchange}_${i.code}.tw`).join("|");
  const url =
    "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
    `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
  const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error(`MIS HTTP ${resp.status}`);
  const data = await resp.json();
  return Array.isArray(data.msgArray) ? data.msgArray : [];
}

function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

module.exports = async (req, res) => {
  try {
    if (cachedPayload && Date.now() - cachedAt < CACHE_MS) {
      res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
      res.status(200).json(cachedPayload);
      return;
    }
    const list = candidates();
    const chunks = [];
    for (let i = 0; i < list.length; i += 80) chunks.push(list.slice(i, i + 80));
    const byCode = new Map();
    const results = await Promise.allSettled(chunks.map(fetchMis));
    for (const r of results) {
      if (r.status === "fulfilled") {
        for (const m of r.value) if (m.c) byCode.set(m.c, m);
      }
    }
    // 抓不到的換另一種前綴再試一次（容錯，不整支失敗）
    const missing = list.filter((i) => {
      const m = byCode.get(i.code);
      return !m || (num(m.z) === null && num(m.trade && m.trade.z) === null);
    });
    if (missing.length) {
      try {
        const retry = missing.map((i) => ({
          ...i,
          exchange: i.exchange === "tse" ? "otc" : "tse",
        }));
        const msgs = await fetchMis(retry);
        for (const m of msgs) {
          if (m.c && (num(m.z) !== null || num(m.trade && m.trade.z) !== null)) {
            byCode.set(m.c, m);
          }
        }
      } catch (_) {
        /* 容錯：保留 missing 標示 */
      }
    }

    const stillMissing = list.filter((i) => {
      const m = byCode.get(i.code);
      return !m || (num(m.z) === null && num(m.trade && m.trade.z) === null);
    });
    const { filled: yahooByCode, stats: fallback } =
      stillMissing.length ? await fillYahoo(stillMissing) : { filled: new Map(), stats: { used: false, attempted: 0, succeeded: 0, failed: 0, skippedOverCap: 0, cap: YAHOO_MAX_REQUESTS, concurrency: YAHOO_CONCURRENCY } };

    const quotes = list.map((i) => {
      const m = byCode.get(i.code) || {};
      const misPrice = num(m.z) ?? num(m.trade && m.trade.z);
      const y = misPrice === null ? yahooByCode.get(i.code) : null;
      const price = misPrice ?? (y ? y.price : null);
      const prevClose = num(m.y) ?? (y ? y.prevClose : null);
      const change =
        price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
      const changePct =
        change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
      const totalLots = y ? (y.totalLots ?? 0) : Math.trunc(num(m.v) ?? 0);
      // 盤中 OBV 估算方向：sign(即時價 - 昨收) x 今日累積量（正式 OBV 以收盤為準）
      const obvDirection =
        change === null || change === 0 ? 0 : change > 0 ? 1 : -1;
      return {
        code: i.code,
        name: m.n || i.name,
        market: i.market,
        exchange: i.exchange,
        date: y ? y.date : m.d || "",
        time: y ? y.time : m.t || (m.trade && m.trade.t) || "",
        price,
        prevClose,
        change,
        changePct,
        totalLots,
        lastLots: y ? null : Math.trunc(num(m.trade && m.trade.v) ?? 0),
        source: y ? "yahoo" : price !== null ? "twse" : "missing",
        sourceLabel: y ? "Yahoo Finance（備援）" : "證交所 MIS",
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
        yahoo: quotes.filter((q) => q.source === "yahoo").length,
        missing: quotes.filter((q) => q.source === "missing").length,
      },
      fallback,
      quotes,
      note: (fallback.used ? "部分股票證交所 MIS 抓不到，改用 Yahoo Finance 備援（免金鑰，標示「備援」），Yahoo 沒有最新一筆張數、總量口徑略有差異。" : "") + "即時價為證交所 MIS 行情；布林軌道沿用盤後篩選日的 upper/lower 固定軌道，即時 %B 以即時價代入。今日量能方向為盤中 OBV 估算（sign(即時價-昨收) x 今日累積量），開盤初期量小參考性低，正式 OBV 以收盤為準。非投資建議。",
    };
    cachedPayload = payload;
    cachedAt = Date.now();
    res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
