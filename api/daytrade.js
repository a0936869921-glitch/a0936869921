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
// 最新爆量標的：伺服器快取快照差分（前次累積量 vs 本次），標示實際間隔。
// serverless 實例不保證存活，無前次快照時退回今日量比排行並如實標示口徑。
let prevSnapshot = null; // { at: ms, lots: Map, prices: Map }
const FORCE_MIN_MS = 10000; // 更新按鈕強制抓取最小間隔，防撞牆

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


// 多因子方向判讀（2026-12-16）：價格位置/量能/趨勢/波動/資金流五面向各自給分向，
// 互相矛盾（正負面向各>=2）標「訊號不一致」不硬給方向。資料判讀，非買賣建議。
function directionOf(q, intervalPct) {
  const factors = [];
  const add = (name, score, note) => factors.push({ name, score, note });
  // 價格位置：漲跌幅 + 相對開盤 + 振幅位置
  let pos = 0; const posNotes = [];
  if (q.changePct >= 2) { pos += 2; posNotes.push(`漲${q.changePct}%`); }
  else if (q.changePct >= 0.5) { pos += 1; posNotes.push(`漲${q.changePct}%`); }
  else if (q.changePct <= -2) { pos -= 2; posNotes.push(`跌${Math.abs(q.changePct)}%`); }
  else if (q.changePct <= -0.5) { pos -= 1; posNotes.push(`跌${Math.abs(q.changePct)}%`); }
  if (q.open && q.price) {
    const rel = (q.price - q.open) / q.open * 100;
    if (rel >= 0.5) { pos += 1; posNotes.push("站上開盤"); }
    else if (rel <= -0.5) { pos -= 1; posNotes.push("跌破開盤"); }
  } else posNotes.push("無開盤價降權");
  if (q.high && q.low && q.high > q.low) {
    const rp = (q.price - q.low) / (q.high - q.low);
    if (rp >= 0.7) { pos += 1; posNotes.push("近高點"); }
    else if (rp <= 0.3) { pos -= 1; posNotes.push("近低點"); }
  }
  add("價格位置", Math.max(-2, Math.min(2, pos)), posNotes.join("、") || "平盤附近");
  // 量能：量比 + 爆量區間方向
  let vol = 0; const volNotes = [`量比${q.volumeRatio}倍`];
  if (intervalPct !== null && intervalPct !== undefined) {
    if (intervalPct >= 0.3) { vol += 2; volNotes.push("爆量上攻"); }
    else if (intervalPct <= -0.3) { vol -= 2; volNotes.push("爆量下殺"); }
    else volNotes.push("爆量價格未動");
  } else if (q.volumeRatio >= 1.5) {
    vol += q.changePct > 0 ? 1 : q.changePct < 0 ? -1 : 0;
    volNotes.push(q.changePct > 0 ? "量增價漲" : q.changePct < 0 ? "量增價跌" : "量增價平");
  }
  add("量能", Math.max(-2, Math.min(2, vol)), volNotes.join("、"));
  // 趨勢：OBV上升/布林位置（盤後名單）
  let trend = 0; const tNotes = [];
  if (q.obvUp) { trend += 1; tNotes.push("OBV上升"); }
  if (q.bollingerUpper) { trend += 1; tNotes.push("布林上緣"); }
  if (q.bollingerLower) { trend -= 1; tNotes.push("布林下緣"); }
  add("趨勢", trend, tNotes.join("、") || "不在OBV/布林名單");
  // 波動：振幅大小只給強度不給方向，方向跟隨漲跌
  let wave = 0;
  if (q.amplitudePct >= 4) wave = q.changePct > 0 ? 1 : q.changePct < 0 ? -1 : 0;
  add("波動", wave, `振幅${q.amplitudePct}%${q.amplitudePct >= 4 ? "（大）" : ""}`);
  // 資金流：OBV盤中估算方向（漲跌方向x量）
  const flow = q.changePct > 0.5 ? 1 : q.changePct < -0.5 ? -1 : 0;
  add("資金流", flow, flow > 0 ? "量能往上估算" : flow < 0 ? "量能往下估算" : "方向不明");
  const total = factors.reduce((a, f) => a + f.score, 0);
  const posF = factors.filter((f) => f.score > 0).length;
  const negF = factors.filter((f) => f.score < 0).length;
  const conflict = posF >= 2 && negF >= 2;
  let direction = "neutral", label = "中性觀察";
  if (!conflict && total >= 3) { direction = "long"; label = "偏多・買進方向"; }
  else if (!conflict && total <= -3) { direction = "short"; label = "偏空・賣空方向"; }
  else if (conflict) label = "中性觀察（訊號不一致）";
  const summary = conflict
    ? `五面向互相矛盾（正${posF}/負${negF}），先觀察不硬判方向`
    : direction === "long" ? "多數面向偏多，量價配合往上"
    : direction === "short" ? "多數面向偏空，量價配合往下（賣空限可當沖賣出標的）"
    : "面向力道不足，方向不明先觀察";
  return { direction, directionLabel: label, directionScore: total,
           directionConflict: conflict, directionFactors: factors,
           directionSummary: summary };
}

module.exports = async (req, res) => {
  try {
    const force = req.query && (req.query.force === "1" || req.query.force === "true");
    const cacheAge = Date.now() - cachedAt;
    if (cachedPayload && cacheAge < (force ? FORCE_MIN_MS : CACHE_MS)) {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json(force
        ? { ...cachedPayload, forceThrottled: true,
            forceRetryAfterSec: Math.ceil((FORCE_MIN_MS - cacheAge) / 1000) }
        : cachedPayload);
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
      const open = y ? null : num(m.o);
      const high = y ? y.high : num(m.h);
      const low = y ? y.low : num(m.l);
      const totalLots = y ? (y.totalLots ?? 0) : Math.trunc(num(m.v) ?? 0);
      const amplitudePct = high !== null && low !== null && prevClose
        ? Math.round(((high - low) / prevClose) * 10000) / 100 : null;
      const changePct = prevClose
        ? Math.round(((price - prevClose) / prevClose) * 10000) / 100 : null;
      const marketCapYi = i.shares ? Math.round((price * i.shares) / 1e8 * 10) / 10 : null;
      quotes.push({
        ...i, price, prevClose, open, high, low, totalLots, amplitudePct, changePct,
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
        reasons: q.reasons, obvUp: q.obvUp, ...directionOf(q, null),
        bollingerUpper: q.bollingerUpper, bollingerLower: q.bollingerLower,
        source: q.source, time: q.time, date: q.date,
      }));

    // 最新爆量標的（與聊天版 1分/5分序列判定口徑不同，頁面標明）：
    // 有前次快照且間隔 40 秒~15 分鐘時，用累積量差分算區間量與爆量倍數
    // （區間每分鐘量 / 20日均量換算的平均每分鐘量）；否則退回今日量比排行。
    const scoredAll = eligible.map((q) => ({ ...q, ...scoreQuote(q, elapsedFrac) }));
    const nowMs = Date.now();
    const snapAgeSec = prevSnapshot ? Math.round((nowMs - prevSnapshot.at) / 1000) : null;
    let burstMode = "volume_ratio";
    let burst = [];
    if (prevSnapshot && snapAgeSec >= 40 && snapAgeSec <= 900) {
      burstMode = "snapshot_diff";
      burst = scoredAll.map((q) => {
        const prevLots = prevSnapshot.lots.get(q.code);
        if (prevLots === undefined) return null;
        const deltaLots = q.totalLots - prevLots;
        const prevPrice = prevSnapshot.prices ? prevSnapshot.prices.get(q.code) : null;
        const intervalPct = prevPrice ? Math.round((q.price - prevPrice) / prevPrice * 10000) / 100 : null;
        const perMin = deltaLots / (snapAgeSec / 60);
        const avgPerMin = Math.max(q.avgLots20 / 270, 0.1);
        const burstRatio = perMin / avgPerMin;
        return { q, deltaLots, burstRatio, intervalPct };
      }).filter((x) => x && x.deltaLots >= 50 && x.burstRatio >= 2)
        .sort((a, b) => (b.burstRatio * Math.log10(1 + b.deltaLots)) -
                        (a.burstRatio * Math.log10(1 + a.deltaLots)))
        .slice(0, 10)
        .map((x, idx) => ({
          rank: idx + 1, code: x.q.code, name: x.q.name, market: x.q.market,
          price: x.q.price, changePct: x.q.changePct,
          amplitudePct: x.q.amplitudePct, totalLots: x.q.totalLots,
          deltaLots: x.deltaLots, intervalSec: snapAgeSec,
          burstRatio: Math.round(x.burstRatio * 100) / 100,
          volumeRatio: x.q.volumeRatio, amountYi: x.q.amountYi, intervalPct: x.intervalPct, ...directionOf(x.q, x.intervalPct),
          marketCapYi: x.q.marketCapYi, reasons: x.q.reasons,
          source: x.q.source, time: x.q.time,
        }));
    }
    if (burstMode === "volume_ratio") {
      burst = scoredAll.filter((q) => q.volumeRatio >= 1.5)
        .sort((a, b) => b.volumeRatio - a.volumeRatio)
        .slice(0, 10)
        .map((q, idx) => ({
          rank: idx + 1, code: q.code, name: q.name, market: q.market,
          price: q.price, changePct: q.changePct,
          amplitudePct: q.amplitudePct, totalLots: q.totalLots,
          deltaLots: null, intervalSec: null, burstRatio: null,
          volumeRatio: q.volumeRatio, amountYi: q.amountYi, intervalPct: null, ...directionOf(q, null),
          marketCapYi: q.marketCapYi, reasons: q.reasons,
          source: q.source, time: q.time,
        }));
    }
    prevSnapshot = { at: nowMs,
      lots: new Map(quotes.map((q) => [q.code, q.totalLots])),
      prices: new Map(quotes.map((q) => [q.code, q.price])) };

    const payload = {
      updatedAt: new Date().toISOString(),
      burst, burstMode, burstIntervalSec: burstMode === "snapshot_diff" ? snapAgeSec : null,
      burstCriteria: burstMode === "snapshot_diff"
        ? `最新爆量標的：與前次快照（${snapAgeSec} 秒前）累積量差分，區間量>=50張且區間每分鐘量>=20日平均每分鐘量2倍，依倍數與量排序前10。與聊天版09:00-09:15的1分/5分爆量定義不同。`
        : "最新爆量標的：尚無前次快照可差分，暫以今日量比（今日量/20日均量依盤中進度推估）>=1.5倍排行前10；按更新或等自動刷新後將改用快照差分。與聊天版09:00-09:15的1分/5分爆量定義不同。",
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
      disclaimer: "當沖推薦為資料排行，依量能/波動/流動性評分，非買賣建議、不保證獲利，當沖風險高請自行判斷。方向判讀為五面向（價格位置/量能/趨勢/波動/資金流）交叉驗證：總分>=3偏多・買進方向、<=-3偏空・賣空方向、正負面向各>=2標訊號不一致不硬判；無VWAP/開盤價等因子時降權並註明。賣空（先賣後買）僅限可當沖賣出標的，需注意借券/融券與漲停限制。",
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
