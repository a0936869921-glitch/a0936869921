// CK誌台股天書 — 當沖推薦名單（資料排行，非買賣建議、不保證獲利）
// 候選池：全市場普通股（基準檔 daytrade_baseline.json，官方日線 20 日均量>=200張），
// 排除 ETF/ETN/權證（基準檔已限 4 碼普通股）與銀行/證券等金融保險業
// （financial_excluded.json，官方產業別 17，與單沖爆量同一份排除名單）。
// 盤中報價：證交所 MIS 批次主抓（快取 55 秒、並行 4、錯峰、403/429 不重試），
// MIS 缺漏才用 Yahoo Finance 備援補重要缺漏（上限 40、標示「備援」）。
// 評分（0-100，透明公式見 criteria）：流動性25 + 波動25 + 量比25 + 盤中動能15 + 市值價格10。
// 2026-12-16 重構：OBV/布林日線名單對當沖太慢，方向與評分改以盤中因子為主
// （VWAP位置/斜率、開盤區間突破、5/15分動能、相對量比、爆量方向），趨勢分析分頁不動。
// 門檻：市值>100億元、20日均量>=500張、今日量>=300張、今日成交金額>=1000萬元、
// 今日振幅>=1.5%（盤後以收盤日資料同公式計算）。本檔案不包含任何金鑰。

const baseline = require("../daytrade_baseline.json");
const financialExcluded = require("../financial_excluded.json");

const EXCLUDED = new Set((financialExcluded.stocks || []).map((s) => s.code));
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);

const CACHE_MS = 55000;
const MIS_BATCH = 80;
const MIS_CONCURRENCY = 8;
const YAHOO_MAX = 60;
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
  const timer = setTimeout(() => ctrl.abort(), misSlowMode ? 18000 : 8000);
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
        if (!misSlowMode || e.status === 403 || e.status === 429) throw e;
        await sleep(1000 + Math.random() * 500);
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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  let resp;
  try { resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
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
  for (let i = 0; i < items.length; i += 20) {
    const batch = items.slice(i, i + 20);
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
  // 盤中動能 15：VWAP距離5 + 開盤區間突破4 + 15分動能3 + 成交金額3（fetchIntraday 後補）
  const trend = q.intradayScore || 0;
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
  if (q.orBreakout) reasons.push(q.orBreakout > 0 ? "突破開盤區間" : "跌破開盤區間");
  if (q.vwapDistPct !== null && q.vwapDistPct !== undefined && Math.abs(q.vwapDistPct) >= 1)
    reasons.push(q.vwapDistPct > 0 ? "站上VWAP" : "跌破VWAP");
  return {
    score: Math.round(total * 10) / 10,
    scoreParts: {
      liquidity: Math.round(liq * 10) / 10,
      volatility: Math.round(vol * 10) / 10,
      volumeRatio: Math.round(volRatioScore * 10) / 10,
      intraday: trend,
      capPrice: capScore + priceScore,
    },
    volumeRatio: Math.round(ratio * 100) / 100,
    amountYi: Math.round(amountYi * 100) / 100,
    reasons,
  };
}


// 盤中因子（Yahoo 1分線，免key）：VWAP/斜率、開盤區間(15/30分)、5/15分動能。
// 只抓候選前段（上限48檔、並行6、6秒逾時），缺資料因子降權標示不造假。
async function fetchIntraday(q) {
  const suffix = q.exchange === "otc" ? "TWO" : "TW";
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(q.code)}.${suffix}?interval=1m&range=1d`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!resp.ok) return null;
    const data = await resp.json();
    const r = data && data.chart && data.chart.result && data.chart.result[0];
    if (!r || !r.timestamp || !r.indicators || !r.indicators.quote) return null;
    const ts = r.timestamp, ind = r.indicators.quote[0];
    const bars = [];
    for (let i = 0; i < ts.length; i++) {
      const c = ind.close && ind.close[i], v = ind.volume && ind.volume[i];
      if (c === null || c === undefined) continue;
      bars.push({ t: ts[i], o: ind.open[i], h: ind.high[i], l: ind.low[i], c, v: v || 0 });
    }
    if (bars.length < 3) return null;
    let pv = 0, vv = 0, vwapAt = [];
    for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; vv += b.v; vwapAt.push(vv ? pv / vv : b.c); }
    const vwap = vwapAt[vwapAt.length - 1];
    const ago = (mins) => bars[Math.max(0, bars.length - 1 - mins)];
    const vwap15 = vwapAt[Math.max(0, bars.length - 1 - 15)];
    const or = (mins) => { const seg = bars.slice(0, Math.min(mins, bars.length));
      return { high: Math.max(...seg.map(b => b.h)), low: Math.min(...seg.map(b => b.l)) }; };
    const last = bars[bars.length - 1].c;
    const pct = (a, b) => b ? Math.round((a - b) / b * 10000) / 100 : null;
    // 1分線因子：最後1根量比、方向、連續紅黑K（雜訊大，判讀時需與5分動能同向）
    const lastBar = bars[bars.length - 1];
    const prevBars = bars.slice(Math.max(0, bars.length - 21), bars.length - 1);
    const avgVol1m = prevBars.length ? prevBars.reduce((a, b) => a + b.v, 0) / prevBars.length : 0;
    let consec = 0;
    const lastDir = Math.sign(lastBar.c - lastBar.o);
    for (let i = bars.length - 1; i >= 0 && lastDir !== 0; i--) {
      if (Math.sign(bars[i].c - bars[i].o) === lastDir) consec++;
      else break;
    }
    // 急拉/急跌（1分線主要判讀，使用者預設：大單湧進、K線45度角以上上揚/下挫）
    // 量化定義：近5根1分K收盤線性斜率陡峭（|斜率|>=門檻/5 每分鐘，5分總移動>=門檻），
    // 門檻=clamp(今日振幅%*0.18, 0.6%, 1.5%) 依振幅校正防低價/低波動誤判；
    // 且5根中>=3根同向（或連>=3根同向）、近5分均量>=前20分均量1.5倍（量增）。
    // 3根極端版：3分移動>=門檻*0.75、連3根同向、量比>=1.8倍。
    const dayHigh = Math.max(...bars.map(b => b.h)), dayLow = Math.min(...bars.map(b => b.l));
    const rangePct = last ? (dayHigh - dayLow) / last * 100 : 0;
    const surgeThresh = Math.min(1.5, Math.max(0.6, rangePct * 0.18));
    const win5 = bars.slice(-5), win3 = bars.slice(-3);
    const base5 = bars.length > 5 ? bars[bars.length - 6].c : (win5[0] && win5[0].o);
    const base3 = bars.length > 3 ? bars[bars.length - 4].c : (win3[0] && win3[0].o);
    const move5 = base5 ? (last - base5) / base5 * 100 : 0;
    const move3 = base3 ? (last - base3) / base3 * 100 : 0;
    // 線性回歸斜率（%/分鐘，45度等效陡峭度）
    const slopeOf = (win) => {
      const n = win.length; if (n < 2 || !win[0].c) return 0;
      const mx = (n - 1) / 2, my = win.reduce((a, b) => a + b.c, 0) / n;
      let num = 0, den = 0;
      win.forEach((b, i) => { num += (i - mx) * (b.c - my); den += (i - mx) * (i - mx); });
      return den ? (num / den) / win[0].c * 100 : 0;
    };
    const slope5 = slopeOf(win5);
    const sameDir5 = win5.filter(b => Math.sign(b.c - b.o) === Math.sign(move5)).length;
    const prior20 = bars.slice(Math.max(0, bars.length - 25), Math.max(0, bars.length - 5));
    const avgPrior = prior20.length ? prior20.reduce((a, b) => a + b.v, 0) / prior20.length : 0;
    const avgWin5 = win5.length ? win5.reduce((a, b) => a + b.v, 0) / win5.length : 0;
    const avgWin3 = win3.length ? win3.reduce((a, b) => a + b.v, 0) / win3.length : 0;
    const surgeVolRatio = avgPrior ? avgWin5 / avgPrior : null;
    const surgeVolRatio3 = avgPrior ? avgWin3 / avgPrior : null;
    let surge = null;
    if (bars.length >= 6 && Math.abs(move5) >= surgeThresh &&
        Math.abs(slope5) >= surgeThresh / 5 * 0.8 &&
        (sameDir5 >= 3 || consec >= 3) &&
        surgeVolRatio !== null && surgeVolRatio >= 1.5)
      surge = move5 > 0 ? "up" : "down";
    else if (bars.length >= 4 && Math.abs(move3) >= surgeThresh * 0.75 &&
        consec >= 3 && Math.sign(consec * lastDir) === Math.sign(move3) &&
        surgeVolRatio3 !== null && surgeVolRatio3 >= 1.8)
      surge = move3 > 0 ? "up" : "down";
    // 動能減弱：最後2根斜率放緩至前段一半以下，或最後2分均量縮至急拉期6成以下，或末根反向
    let surgeWeakening = false;
    if (surge) {
      const sgn = surge === "up" ? 1 : -1;
      const slopeLast2 = slopeOf(bars.slice(-3));
      const avgLast2 = bars.slice(-2).reduce((a, b) => a + b.v, 0) / 2;
      surgeWeakening = Math.sign(slopeLast2) !== sgn ||
        Math.abs(slopeLast2) < Math.abs(slope5) * 0.5 ||
        (avgWin5 > 0 && avgLast2 < avgWin5 * 0.6) ||
        lastDir === -sgn;
    }
    return {
      surge, surgeMovePct: Math.round(move5 * 100) / 100,
      surgeSlopePctPerMin: Math.round(slope5 * 1000) / 1000,
      surgeVolRatio: surgeVolRatio !== null ? Math.round(surgeVolRatio * 100) / 100 : null,
      surgeThreshPct: Math.round(surgeThresh * 100) / 100,
      surgeSameDir: sameDir5, surgeWeakening,
      vol1mRatio: avgVol1m ? Math.round(lastBar.v / avgVol1m * 100) / 100 : null,
      bar1mDir: lastDir, consecBars: consec * lastDir,
      mom1Pct: bars.length > 1 ? pct(lastBar.c, bars[bars.length - 2].c) : null,
      vwap: Math.round(vwap * 100) / 100,
      vwapDistPct: pct(q.price, vwap),
      vwapSlopePct: pct(vwap, vwap15),
      or15: or(15), or30: or(30),
      mom5Pct: pct(last, ago(5).c), mom15Pct: pct(last, ago(15).c),
      bars: bars.length,
    };
  } catch { return null; } finally { clearTimeout(timer); }
}

async function attachIntraday(quotes) {
  const targets = quotes.slice(0, 30);
  const deadline = Date.now() + 4500; // 1分因子不阻塞首屏：逾時未回的降權標示
  for (let i = 0; i < targets.length; i += 15) {
    if (Date.now() > deadline) {
      targets.slice(i).forEach((q) => { q.intradayMissing = true; q.intradayScore = 0; });
      break;
    }
    await Promise.all(targets.slice(i, i + 15).map(async (q) => {
      const f = await fetchIntraday(q);
      if (!f) { q.intradayMissing = true; q.intradayScore = 0; return; }
      Object.assign(q, f);
      q.orBreakout = q.price > f.or30.high ? 2 : q.price > f.or15.high ? 1
        : q.price < f.or30.low ? -2 : q.price < f.or15.low ? -1 : 0;
      const amountYi = (q.price * q.totalLots * 1000) / 1e8;
      q.intradayScore = Math.round((
        clamp(Math.abs(f.vwapDistPct || 0) / 2, 0, 1) * 5 +
        Math.abs(q.orBreakout) / 2 * 4 +
        clamp(Math.abs(f.mom15Pct || 0) / 2, 0, 1) * 3 +
        clamp(amountYi / 5, 0, 1) * 3) * 10) / 10;
    }));
  }
}


// 大盤濾網（2026-12-16）：加權指數 Yahoo ^TWII 1分線（免key、可能延遲）
// 漲跌幅±1、相對VWAP±1、開盤區間(前30分)突破±1，總分>=2大盤偏多、<=-2偏空、
// 其餘中性。方向判讀套用：偏多日偏多+2/偏空-2（逆勢降權），偏空日反之。
let marketFilter = { state: "neutral", label: "大盤中性", score: 0, available: false };
async function fetchMarketFilter() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const url = "https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1m&range=1d";
    const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!resp.ok) return marketFilter;
    const data = await resp.json();
    const r = data && data.chart && data.chart.result && data.chart.result[0];
    if (!r || !r.timestamp) return marketFilter;
    const ind = r.indicators.quote[0], bars = [];
    for (let i = 0; i < r.timestamp.length; i++) {
      const c = ind.close && ind.close[i];
      if (c === null || c === undefined) continue;
      bars.push({ o: ind.open[i], h: ind.high[i], l: ind.low[i], c, v: (ind.volume && ind.volume[i]) || 0 });
    }
    if (bars.length < 5) return marketFilter;
    const prevClose = r.meta && r.meta.chartPreviousClose;
    const last = bars[bars.length - 1].c;
    let pv = 0, vv = 0;
    for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; vv += b.v; }
    const vwap = vv ? pv / vv : bars.reduce((a, b) => a + b.c, 0) / bars.length;
    const seg = bars.slice(0, Math.min(30, bars.length));
    const orHigh = Math.max(...seg.map(b => b.h)), orLow = Math.min(...seg.map(b => b.l));
    const changePct = prevClose ? Math.round((last - prevClose) / prevClose * 10000) / 100 : null;
    const vwapDistPct = Math.round((last - vwap) / vwap * 10000) / 100;
    let score = 0; const parts = [];
    if (changePct !== null) { const v = changePct >= 0.5 ? 1 : changePct <= -0.5 ? -1 : 0; score += v; parts.push(`漲跌${changePct}%`); }
    { const v = vwapDistPct >= 0.15 ? 1 : vwapDistPct <= -0.15 ? -1 : 0; score += v; parts.push(`相對VWAP${vwapDistPct >= 0 ? "+" : ""}${vwapDistPct}%`); }
    { const v = last > orHigh ? 1 : last < orLow ? -1 : 0; score += v; parts.push(v === 1 ? "突破開盤區間" : v === -1 ? "跌破開盤區間" : "開盤區間內"); }
    const state = score >= 2 ? "bullish" : score <= -2 ? "bearish" : "neutral";
    marketFilter = { state, score, available: true,
      label: state === "bullish" ? "大盤偏多" : state === "bearish" ? "大盤偏空" : "大盤中性",
      indexPrice: Math.round(last * 100) / 100, changePct, vwapDistPct,
      detail: parts.join("、") + "（Yahoo分鐘線可能延遲）",
      rule: "大盤偏多時方向分+2、偏空時-2：順勢加權、逆勢降權並標逆勢；中性不調整" };
    return marketFilter;
  } catch { return marketFilter; } finally { clearTimeout(timer); }
}

// 方向判讀 v2（2026-12-16）：只用盤中最快因子，拿掉 OBV/布林日線計分。
// VWAP位置±3、開盤區間±2、動能±2、量能方向±2、價格位置±2、VWAP斜率±1；
// 總分>=4偏多、<=-4偏空、正負面向各>=2標訊號不一致。非買賣建議。
function directionOf(q, intervalPct) {
  const factors = [];
  const add = (name, score, note) => factors.push({ name, score, note });
  const miss = q.intradayMissing || q.vwapDistPct === undefined;
  // VWAP 位置（權重最高：當沖多空分界）
  let v = 0;
  if (!miss && q.vwapDistPct !== null) {
    const d = q.vwapDistPct;
    v = d >= 1 ? 3 : d >= 0.3 ? 2 : d > 0 ? 1 : d <= -1 ? -3 : d <= -0.3 ? -2 : d < 0 ? -1 : 0;
    add("VWAP位置", v, `VWAP ${q.vwap}元，現價${d >= 0 ? "高" : "低"}${Math.abs(d)}%`);
  } else add("VWAP位置", 0, "無1分線資料降權");
  // VWAP 斜率
  if (!miss && q.vwapSlopePct !== null && q.vwapSlopePct !== undefined) {
    const sl = q.vwapSlopePct >= 0.1 ? 1 : q.vwapSlopePct <= -0.1 ? -1 : 0;
    add("VWAP斜率", sl, `近15分VWAP${q.vwapSlopePct >= 0 ? "上移" : "下移"}${Math.abs(q.vwapSlopePct)}%`);
  } else add("VWAP斜率", 0, "無資料降權");
  // 開盤區間突破
  if (!miss && q.orBreakout !== undefined) {
    add("開盤區間", q.orBreakout,
      q.orBreakout === 2 ? "突破前30分高點" : q.orBreakout === 1 ? "突破前15分高點"
      : q.orBreakout === -2 ? "跌破前30分低點" : q.orBreakout === -1 ? "跌破前15分低點"
      : "區間內震盪");
  } else add("開盤區間", 0, "無資料降權");
  // 5/15 分動能
  if (!miss && q.mom5Pct !== null && q.mom5Pct !== undefined) {
    let mo = 0;
    if (q.mom5Pct >= 0.5) mo += 1; else if (q.mom5Pct <= -0.5) mo -= 1;
    if (q.mom15Pct >= 1) mo += 1; else if (q.mom15Pct <= -1) mo -= 1;
    add("動能", mo, `5分${q.mom5Pct}%、15分${q.mom15Pct}%`);
  } else add("動能", 0, "無資料降權");
  // 1分線主要判讀＝急拉/急跌（45度陡峭+同向K+量增）：偵測到加權±3，
  // 動能減弱時降為±1並提醒追高/殺低與量能衰竭風險；無急拉急跌時退回原1分因子±2。
  if (!miss && q.surge) {
    const sgn = q.surge === "up" ? 1 : -1;
    const pts = q.surgeWeakening ? 1 : 3;
    add(q.surge === "up" ? "⚡急拉" : "⚡急跌", sgn * pts,
      `近5分${q.surgeMovePct > 0 ? "+" : ""}${q.surgeMovePct}%（門檻${q.surgeThreshPct}%）、斜率${q.surgeSlopePctPerMin}%/分、` +
      `5根中${q.surgeSameDir}根同向、量比${q.surgeVolRatio}倍` +
      (q.surgeWeakening ? "，但斜率放緩/量縮，動能減弱，追高殺低風險高"
                        : q.surge === "up" ? "，大單湧進急拉，留意追高風險"
                        : "，大單湧出急跌，留意殺低/回補風險") +
      "（Yahoo分鐘線可能延遲）");
  } else if (!miss && q.vol1mRatio !== null && q.vol1mRatio !== undefined) {
    const momSign = Math.sign(q.mom5Pct || 0);
    let one = 0; const notes = [`1分量比${q.vol1mRatio}倍`];
    if (Math.abs(q.consecBars || 0) >= 3) notes.push(`連${Math.abs(q.consecBars)}根${q.consecBars > 0 ? "紅K" : "黑K"}`);
    if (q.vol1mRatio >= 2 && q.bar1mDir !== 0) {
      if (q.bar1mDir === momSign) { one += q.bar1mDir; notes.push("1分爆量與5分動能同向"); }
      else notes.push("1分爆量與5分動能矛盾，不加分");
    }
    if (Math.abs(q.consecBars || 0) >= 3 && Math.sign(q.consecBars) === momSign && momSign !== 0)
      one += momSign;
    add("1分線", Math.max(-2, Math.min(2, one)), notes.join("、") + "（無急拉急跌，Yahoo分鐘線可能延遲）");
  } else add("1分線", 0, "無1分線資料降權");
  // 量能方向：爆量區間漲跌優先，否則量比x漲跌
  let vol = 0; const volNotes = [`量比${q.volumeRatio}倍`];
  if (intervalPct !== null && intervalPct !== undefined) {
    if (intervalPct >= 0.3) { vol += 2; volNotes.push("爆量上攻"); }
    else if (intervalPct <= -0.3) { vol -= 2; volNotes.push("爆量下殺"); }
    else volNotes.push("爆量價格未動");
  } else if (q.volumeRatio >= 1.5) {
    vol += q.changePct > 0 ? 1 : q.changePct < 0 ? -1 : 0;
    volNotes.push(q.changePct > 0 ? "量增價漲" : q.changePct < 0 ? "量增價跌" : "量增價平");
  }
  add("量能方向", vol, volNotes.join("、"));
  // 價格位置：相對昨收/開盤/振幅位置
  let pos = 0; const posNotes = [];
  if (q.changePct >= 2) { pos += 1; posNotes.push(`漲${q.changePct}%`); }
  else if (q.changePct <= -2) { pos -= 1; posNotes.push(`跌${Math.abs(q.changePct)}%`); }
  if (q.open && q.price) {
    const rel = (q.price - q.open) / q.open * 100;
    if (rel >= 0.5) { pos += 1; posNotes.push("站上開盤"); }
    else if (rel <= -0.5) { pos -= 1; posNotes.push("跌破開盤"); }
  }
  if (q.high && q.low && q.high > q.low) {
    const rp = (q.price - q.low) / (q.high - q.low);
    if (rp >= 0.8) posNotes.push("近高點"); else if (rp <= 0.2) posNotes.push("近低點");
  }
  if (q.changePct >= 9.5) posNotes.push("接近漲停，追價/流動性風險");
  if (q.changePct <= -9.5) posNotes.push("接近跌停，賣空回補風險");
  add("價格位置", Math.max(-2, Math.min(2, pos)), posNotes.join("、") || "平盤附近");
  // 大盤濾網：順勢加權、逆勢降權
  const mfAdj = marketFilter.state === "bullish" ? 2 : marketFilter.state === "bearish" ? -2 : 0;
  add("大盤濾網", mfAdj, marketFilter.available
    ? `${marketFilter.label}（${marketFilter.detail}）${mfAdj ? "，方向分" + (mfAdj > 0 ? "+" : "") + mfAdj : "，不調整"}`
    : "大盤資料未取得，不調整");
  const total = factors.reduce((a, f) => a + f.score, 0);
  const stockFactors = factors.filter((f) => f.name !== "大盤濾網");
  const posF = stockFactors.filter((f) => f.score > 0).length;
  const negF = stockFactors.filter((f) => f.score < 0).length;
  const conflict = posF >= 2 && negF >= 2;
  let direction = "neutral", label = "中性觀察";
  if (!conflict && total >= 4) { direction = "long"; label = "偏多・買進方向"; }
  else if (!conflict && total <= -4) { direction = "short"; label = "偏空・賣空方向"; }
  else if (conflict) label = "中性觀察（訊號不一致）";
  const summary = conflict
    ? `盤中因子互相矛盾（正${posF}/負${negF}），先觀察不硬判方向`
    : direction === "long" ? "VWAP/區間/動能多數偏多，量價配合往上"
    : direction === "short" ? "VWAP/區間/動能多數偏空，量價配合往下（賣空限可當沖賣出標的）"
    : "盤中力道不足，方向不明先觀察";
  const counterTrend = (direction === "long" && marketFilter.state === "bearish") ||
    (direction === "short" && marketFilter.state === "bullish");
  if (counterTrend) label += "（逆勢）";
  return { direction, directionLabel: label, directionScore: total, counterTrend,
           directionConflict: conflict, directionFactors: factors,
           directionSummary: summary,
           vwap: q.vwap ?? null, vwapDistPct: q.vwapDistPct ?? null,
           mom5Pct: q.mom5Pct ?? null, mom15Pct: q.mom15Pct ?? null,
           orBreakout: q.orBreakout ?? null, vol1mRatio: q.vol1mRatio ?? null,
           consecBars: q.consecBars ?? null, intradayMissing: !!miss,
           surge: q.surge ?? null, surgeMovePct: q.surgeMovePct ?? null,
           surgeSlopePctPerMin: q.surgeSlopePctPerMin ?? null,
           surgeVolRatio: q.surgeVolRatio ?? null,
           surgeThreshPct: q.surgeThreshPct ?? null,
           surgeWeakening: !!q.surgeWeakening };
}

let refreshPromise = null;
let misSlowMode = false; // 背景重建用長逾時+重試提升覆蓋，不阻塞首屏
function refreshInBackground(slow) {
  if (refreshPromise) return refreshPromise;
  misSlowMode = !!slow;
  refreshPromise = buildPayload()
    .catch(() => null)
    .finally(() => { refreshPromise = null; });
  return refreshPromise;
}

async function buildPayload() {
  {
    const list = pool();
    const [misResult] = await Promise.all([fetchMisAll(list), fetchMarketFilter()]);
    const { byCode, failedBatches, stopped } = misResult;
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
      });
    }
    const eligible = quotes.filter((q) =>
      q.marketCapYi > 100 && q.totalLots >= 300 &&
      q.price * q.totalLots * 1000 >= 1e7 &&
      q.amplitudePct !== null && q.amplitudePct >= 1.5);
    const scoredBase = eligible.map((q) => ({ ...q, ...scoreQuote(q, elapsedFrac) }))
      .sort((a, b) => b.score - a.score);
    await attachIntraday(scoredBase);
    const scoredAll = scoredBase.map((q) => ({ ...q, ...scoreQuote(q, elapsedFrac) }))
      .sort((a, b) => b.score - a.score);
    const ranked = scoredAll
      .slice(0, 20)
      .map((q, idx) => ({
        rank: idx + 1, code: q.code, name: q.name, market: q.market,
        price: q.price, changePct: q.changePct, amplitudePct: q.amplitudePct,
        totalLots: q.totalLots, avgLots20: Math.round(q.avgLots20),
        avgAmp20: q.avgAmp20, volumeRatio: q.volumeRatio, amountYi: q.amountYi,
        marketCapYi: q.marketCapYi, score: q.score, scoreParts: q.scoreParts,
        reasons: q.reasons, ...directionOf(q, null),
        source: q.source, time: q.time, date: q.date,
      }));

    // 最新爆量標的（與聊天版 1分/5分序列判定口徑不同，頁面標明）：
    // 有前次快照且間隔 40 秒~15 分鐘時，用累積量差分算區間量與爆量倍數
    // （區間每分鐘量 / 20日均量換算的平均每分鐘量）；否則退回今日量比排行。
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
      marketFilter,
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
        "量比25（今日量/20日均量依盤中進度推估）+盤中動能15（VWAP距離5、開盤區間突破4、15分動能3、成交金額3）+市值價格10。" +
        "OBV/布林日線名單已移除當沖計分（太慢），只在趨勢分析分頁。" +
        "基準日為最近收盤日，盤中每30秒刷新（伺服器快取55秒）。",
      disclaimer: "當沖推薦為資料排行，依盤中量能/波動/流動性評分，非買賣建議、不保證獲利，當沖風險高請自行判斷。方向判讀只用盤中因子：VWAP位置±3、開盤區間突破±2、5/15分動能±2、1分線急拉/急跌±3（見下）、量能方向±2、價格位置±2、VWAP斜率±1，總分>=4偏多・買進方向、<=-4偏空・賣空方向、正負面向各>=2標訊號不一致不硬判；OBV/布林日線已移除計分。" +
        "大盤濾網：加權指數漲跌幅±1、相對VWAP±1、開盤區間突破±1，總分>=2大盤偏多（方向分+2）、<=-2大盤偏空（方向分-2）、其餘中性不調整；逆勢標的標「逆勢」。" +
        "⚡急拉/急跌定義（1分線主要判讀，大單湧進、K線45度角以上上揚/下挫的量化）：近5根1分K總移動>=門檻（門檻=今日振幅%×0.18，夾在0.6%~1.5%間依振幅校正）、收盤斜率陡峭（>=門檻/5×0.8 %/分鐘）、5根中>=3根同向（或連>=3根）、近5分均量>=前20分均量1.5倍；或3分鐘極端版（3分移動>=門檻×0.75、連3根同向、量比>=1.8倍）。急拉偏多+3、急跌偏空-3；斜率放緩/量縮標動能減弱降為±1。急拉追高、急跌殺低風險高，量能衰竭時容易反轉，請自行判斷。無1分線資料時因子降權並註明。賣空（先賣後買）僅限可當沖賣出標的，需注意借券/融券與漲停限制。",
      ranked,
    };
    cachedPayload = payload;
    cachedAt = Date.now();
    return payload;
  }
}

// stale-while-revalidate：有快取就立刻回上一輪名單（標 stale 與年齡），
// 背景重建；前端收到 stale 會 12 秒後再抓一次拿新名單。快取太舊(>3分鐘)
// 或完全沒快取才同步等重建（已加時間預算，不再等60秒）。
module.exports = async (req, res) => {
  try {
    const force = req.query && (req.query.force === "1" || req.query.force === "true");
    const cacheAge = Date.now() - cachedAt;
    if (cachedPayload && cacheAge < 180000) {
      const needRefresh = cacheAge >= (force ? FORCE_MIN_MS : CACHE_MS);
      if (needRefresh) refreshInBackground(true);
      res.setHeader("Cache-Control", "public, s-maxage=25, stale-while-revalidate=600");
      res.status(200).json({
        ...cachedPayload,
        stale: needRefresh,
        cacheAgeSec: Math.round(cacheAge / 1000),
        ...(force && !needRefresh ? { forceThrottled: true,
          forceRetryAfterSec: Math.ceil((FORCE_MIN_MS - cacheAge) / 1000) } : {}),
      });
      return;
    }
    const payload = await refreshInBackground();
    if (!payload && cachedPayload) {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ ...cachedPayload, stale: true,
        cacheAgeSec: Math.round((Date.now() - cachedAt) / 1000) });
      return;
    }
    if (!payload) throw new Error("daytrade build failed");
    res.setHeader("Cache-Control", "public, s-maxage=25, stale-while-revalidate=600");
    res.status(200).json({ ...payload, stale: false, cacheAgeSec: 0 });
  } catch (err) {
    if (cachedPayload) {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ ...cachedPayload, stale: true,
        cacheAgeSec: Math.round((Date.now() - cachedAt) / 1000) });
      return;
    }
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
