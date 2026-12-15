// CK誌台股天書 — 當沖推薦名單（資料排行，非買賣建議、不保證獲利）
// 候選池：全市場普通股（基準檔 daytrade_baseline.json，官方日線 20 日均量>=200張），
// 排除 ETF/ETN/權證（基準檔已限 4 碼普通股）與銀行/證券等金融保險業
// （financial_excluded.json，官方產業別 17，與單沖爆量同一份排除名單）。
// 盤中報價：證交所 MIS 批次主抓（快取 55 秒、並行 4、錯峰、403/429 不重試），
// MIS 缺漏才用 Yahoo Finance 備援補重要缺漏（上限 40、標示「備援」）。
// 評分（0-100，透明公式見 criteria）：流動性25 + 波動25 + 量比25 + 趨勢位置15 + 市值價格10。
// 門檻：市值>100億元、20日均量>=500張、今日量>=300張、今日成交金額>=1000萬元、
// 今日振幅>=1.5%（盤後以收盤日資料同公式計算）。本檔案不包含任何金鑰。

const baseline = require("../daytrade_baseline.json");
const indicators = require("../indicators.json");
const financialExcluded = require("../financial_excluded.json");

const EXCLUDED = new Set((financialExcluded.stocks || []).map((s) => s.code));
const OBV_SET = new Set((indicators.obv_uptrend || []).map((r) => r.code));
const LOWER_SET = new Set((indicators.bollinger_lower || []).map((r) => r.code));
const UPPER_SET = new Set((indicators.bollinger_upper || []).map((r) => r.code));
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);

const CACHE_MS = 55000;
const MIS_BATCH = 80;
const MIS_CONCURRENCY = 6;
const YAHOO_MAX = 40;
let cachedPayload = null;
let cachedAt = 0;

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

// 候選池預篩（基準日資料）：流動性與市值先過門檻，減少盤中全市場抓取量
function pool() {
  const rows = [];
  for (const r of baseline.rows || []) {
    const [code, name, market, prevClose, prevLots, avgLots20, avgAmp20, shares] = r;
    if (EXCLUDED.has(code)) continue;
    if (!(avgLots20 >= 500)) continue;
    const capYi = shares && prevClose ? (prevClose * shares) / 1e8 : null;
    if (!(capYi > 100)) continue;
    rows.push({
      code, name, market, prevClose, prevLots, avgLots20, avgAmp20, shares,
      exchange: TSE_OVERRIDE.has(code) ? "tse" : market === "TPEx" ? "otc" : "tse",
    });
  }
  return rows;
}

async function fetchMisBatch(items) {
  const exCh = items.map((i) => `${i.exchange}_${i.code}.tw`).join("|");
  const url = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
    `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal,
    });
    if (!resp.ok) {
      const err = new Error(`MIS HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    const data = await resp.json();
    return Array.isArray(data.msgArray) ? data.msgArray : [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMisAll(items) {
  const chunks = [];
  for (let i = 0; i < items.length; i += MIS_BATCH) chunks.push(items.slice(i, i + MIS_BATCH));
  const byCode = new Map();
  let failedBatches = 0;
  let stopped = null;
  for (let i = 0; i < chunks.length; i += MIS_CONCURRENCY) {
    if (stopped) { failedBatches += chunks.length - i; break; }
    const group = chunks.slice(i, i + MIS_CONCURRENCY);
    const results = await Promise.allSettled(group.map(async (chunk, j) => {
      await sleep(j * 120 + Math.random() * 80); // 錯峰抖動，防撞牆
      try {
        return await fetchMisBatch(chunk);
      } catch (e) {
        if (e.status === 403 || e.status === 429) throw e; // 限流不重試、不硬打
        await sleep(1000 + Math.random() * 500); // 502/逾時退避重試一次
        return fetchMisBatch(chunk);
      }
    }));
    results.forEach((r) => {
      if (r.status === "fulfilled") {
        for (const m of r.value) if (m.c) byCode.set(m.c, m);
      } else {
        failedBatches++;
        const st = r.reason && r.reason.status;
        if (st === 403 || st === 429) stopped = `http_${st}`;
      }
    });
  }
  return { byCode, failedBatches, stopped };
}

async function fetchYahoo(code, exchange) {
  const suffix = exchange === "otc" ? "TWO" : "TW";
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.${suffix}?interval=1m&range=1d`;
  const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!resp.ok) throw new Error(`Yahoo HTTP ${resp.status}`);
  const data = await resp.json();
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  const meta = result && result.meta;
  const price = meta ? num(meta.regularMarketPrice) : null;
  if (price === null) return null;
  const volShares = num(meta.regularMarketVolume);
  return {
    price,
    prevClose: num(meta.previousClose) ?? num(meta.chartPreviousClose),
    high: num(meta.regularMarketDayHigh),
    low: num(meta.regularMarketDayLow),
    totalLots: volShares !== null ? Math.round(volShares / 1000) : null,
    time: meta.regularMarketTime
      ? new Date(meta.regularMarketTime * 1000).toLocaleTimeString("en-GB", { timeZone: "Asia/Taipei", hour12: false })
      : "",
  };
}

async function fillYahoo(missing) {
  const items = missing.slice(0, YAHOO_MAX);
  const filled = new Map();
  let failed = 0;
  for (let i = 0; i < items.length; i += 4) {
    const batch = items.slice(i, i + 4);
    const results = await Promise.allSettled(batch.map((it) => fetchYahoo(it.code, it.exchange)));
    results.forEach((r, j) => {
      if (r.status === "fulfilled" && r.value) filled.set(batch[j].code, r.value);
      else failed++;
    });
  }
  return {
    filled,
    stats: {
      used: filled.size > 0, attempted: items.length, succeeded: filled.size,
      failed, skippedOverCap: Math.max(0, missing.length - items.length), cap: YAHOO_MAX,
    },
  };
}

function scoreQuote(q, elapsedFrac) {
  // 流動性 25：今日成交金額（log）15 + 20日均量（log）10
  const amountYi = (q.price * q.totalLots * 1000) / 1e8;
  const liq = clamp((Math.log10(amountYi + 0.01) + 1) / 2.3, 0, 1) * 15 +
    clamp((Math.log10(q.avgLots20) - 2.7) / 1.8, 0, 1) * 10;
  // 波動 25：今日振幅 15（>=6% 滿分）+ 20日平均振幅 10（>=4.5% 滿分）
  const vol = clamp(q.amplitudePct / 6, 0, 1) * 15 +
    clamp((q.avgAmp20 || 0) / 4.5, 0, 1) * 10;
  // 量比 25：今日量 vs 20日均量依盤中進度推估的期望量（盤後進度=1）
  const expected = Math.max(q.avgLots20 * elapsedFrac, 1);
  const ratio = q.totalLots / expected;
  const volRatioScore = clamp(Math.log2(ratio + 0.25) / 2.5, 0, 1) * 25;
  // 趨勢位置 15：OBV上升 8 + 布林上緣 7 / 布林下緣 3（下緣僅標示、加分較少）
  let trend = 0;
  if (OBV_SET.has(q.code)) trend += 8;
  if (UPPER_SET.has(q.code)) trend += 7;
  else if (LOWER_SET.has(q.code)) trend += 3;
  // 市值價格 10：市值>500億 6 / >200億 4 / >100億 2；價格 30-800元 4、其餘 2
  const capScore = q.marketCapYi > 500 ? 6 : q.marketCapYi > 200 ? 4 : 2;
  const priceScore = q.price >= 30 && q.price <= 800 ? 4 : 2;
  const total = liq + vol + volRatioScore + trend + capScore + priceScore;
  const reasons = [];
  if (amountYi >= 5) reasons.push("成交金額大");
  else if (q.avgLots20 >= 5000) reasons.push("量大");
  if (q.amplitudePct >= 4) reasons.push("今日振幅大");
  else if ((q.avgAmp20 || 0) >= 3.5) reasons.push("波動大");
  if (ratio >= 2) reasons.push("量比高");
  else if (ratio >= 1.3) reasons.push("量增");
  if (OBV_SET.has(q.code)) reasons.push("OBV上升");
  if (UPPER_SET.has(q.code)) reasons.push("布林上緣");
  if (LOWER_SET.has(q.code)) reasons.push("布林下緣");
  return {
    score: Math.round(total * 10) / 10,
    scoreParts: {
      liquidity: Math.round(liq * 10) / 10,
      volatility: Math.round(vol * 10) / 10,
      volumeRatio: Math.round(volRatioScore * 10) / 10,
      trend,
      capPrice: capScore + priceScore,
    },
    volumeRatio: Math.round(ratio * 100) / 100,
    amountYi: Math.round(amountYi * 100) / 100,
    reasons,
  };
}

module.exports = async (req, res) => {
  try {
    if (cachedPayload && Date.now() - cachedAt < CACHE_MS) {
      res.setHeader("Cache-Control", "s-maxage=55, stale-while-revalidate=60");
      res.status(200).json(cachedPayload);
      return;
    }
    const list = pool();
    const { byCode, failedBatches, stopped } = await fetchMisAll(list);
    const missing = list.filter((i) => {
      const m = byCode.get(i.code);
      return !m || (num(m.z) === null && num(m.trade && m.trade.z) === null);
    }).sort((a, b) => b.avgLots20 - a.avgLots20);
    const { filled: yahooByCode, stats: fallback } = missing.length
      ? await fillYahoo(missing)
      : { filled: new Map(), stats: { used: false, attempted: 0, succeeded: 0, failed: 0, skippedOverCap: 0, cap: YAHOO_MAX } };

    const now = taipeiNow();
    const mins = now.getHours() * 60 + now.getMinutes();
    const intraday = now.getDay() >= 1 && now.getDay() <= 5 && mins >= 9 * 60 && mins <= 13 * 60 + 30;
    // 盤中進度（09:00-13:30 共 270 分鐘），量比期望量用；盤後=1
    const elapsedFrac = intraday ? clamp((mins - 9 * 60) / 270, 0.08, 1) : 1;

    const quotes = [];
    let missingCount = 0;
    for (const i of list) {
      const m = byCode.get(i.code) || {};
      const misPrice = num(m.z) ?? num(m.trade && m.trade.z);
      const y = misPrice === null ? yahooByCode.get(i.code) : null;
      const price = misPrice ?? (y ? y.price : null);
      if (price === null) { missingCount++; continue; }
      const prevClose = num(m.y) ?? (y ? y.prevClose : null) ?? i.prevClose;
      const high = y ? y.high : num(m.h);
      const low = y ? y.low : num(m.l);
      const totalLots = y ? (y.totalLots ?? 0) : Math.trunc(num(m.v) ?? 0);
      const amplitudePct = high !== null && low !== null && prevClose
        ? Math.round(((high - low) / prevClose) * 10000) / 100 : null;
      const changePct = prevClose
        ? Math.round(((price - prevClose) / prevClose) * 10000) / 100 : null;
      const marketCapYi = i.shares ? Math.round((price * i.shares) / 1e8 * 10) / 10 : null;
      quotes.push({
        ...i, price, prevClose, high, low, totalLots, amplitudePct, changePct,
        marketCapYi,
        date: m.d || "",
        time: y ? y.time : m.t || (m.trade && m.trade.t) || "",
        source: y ? "yahoo" : "twse",
        obvUp: OBV_SET.has(i.code),
        bollingerUpper: UPPER_SET.has(i.code),
        bollingerLower: LOWER_SET.has(i.code),
      });
    }
    const eligible = quotes.filter((q) =>
      q.marketCapYi > 100 && q.totalLots >= 300 &&
      q.price * q.totalLots * 1000 >= 1e7 &&
      q.amplitudePct !== null && q.amplitudePct >= 1.5);
    const ranked = eligible
      .map((q) => ({ ...q, ...scoreQuote(q, elapsedFrac) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map((q, idx) => ({
        rank: idx + 1, code: q.code, name: q.name, market: q.market,
        price: q.price, changePct: q.changePct, amplitudePct: q.amplitudePct,
        totalLots: q.totalLots, avgLots20: Math.round(q.avgLots20),
        avgAmp20: q.avgAmp20, volumeRatio: q.volumeRatio, amountYi: q.amountYi,
        marketCapYi: q.marketCapYi, score: q.score, scoreParts: q.scoreParts,
        reasons: q.reasons, obvUp: q.obvUp,
        bollingerUpper: q.bollingerUpper, bollingerLower: q.bollingerLower,
        source: q.source, time: q.time, date: q.date,
      }));

    const payload = {
      updatedAt: new Date().toISOString(),
      baselineAsOf: baseline.as_of,
      indicatorsAsOf: indicators.as_of,
      intraday,
      marketStatus: intraday ? "盤中" : "非盤中（顯示最後資料/收盤版）",
      poolCount: list.length,
      checkedCount: quotes.length,
      missingCount,
      eligibleCount: eligible.length,
      failedBatches,
      misStopped: stopped,
      excludedFinancial: EXCLUDED.size,
      sourceCounts: {
        twse: quotes.filter((q) => q.source === "twse").length,
        yahoo: quotes.filter((q) => q.source === "yahoo").length,
        missing: missingCount,
      },
      fallback,
      criteria: "候選池：全市場普通股（排除ETF/ETN/權證與銀行/證券/金控/保險/期貨/票券等金融股40檔），" +
        "門檻：市值>100億元、20日均量>=500張、今日量>=300張、今日成交金額>=1000萬元、今日振幅>=1.5%。" +
        "評分100分：流動性25（成交金額+20日均量）+波動25（今日振幅+20日平均振幅）+" +
        "量比25（今日量/20日均量依盤中進度推估）+趨勢位置15（OBV上升8、布林上緣7、布林下緣3）+市值價格10。" +
        "基準日為最近收盤日，盤中每30秒刷新（伺服器快取55秒）。",
      disclaimer: "當沖推薦為資料排行，依量能/波動/流動性評分，非買賣建議、不保證獲利，當沖風險高請自行判斷。",
      ranked,
    };
    cachedPayload = payload;
    cachedAt = Date.now();
    res.setHeader("Cache-Control", "s-maxage=55, stale-while-revalidate=60");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
