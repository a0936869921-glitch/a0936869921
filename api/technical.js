// CK誌台股天書 — 個股技術分析（Vercel serverless function）
// GET /api/technical?code=2330
// 資料來源只用免註冊、免金鑰來源：
//   上市：證交所 STOCK_DAY 個股月歷史；上櫃：櫃買中心 afterTrading/tradingStock
//   官方抓不到時改用 Yahoo Finance chart 日K 備援並標示來源。
// 本檔案不包含任何金鑰/token。指標僅供資料判定參考，非投資建議。

const CACHE_MS = 10 * 60 * 1000; // 歷史資料快取 10 分鐘保護額度
const MONTHS = 8; // 抓近 8 個月，確保 >= 120 個交易日算 60 日均線/MACD
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]); // MIS tse_ 前綴、分類屬上櫃
const cache = new Map();
let STOCK_MARKET = null;
let STOCK_NAME = null;
function stockIndexMaps() {
  if (!STOCK_MARKET) {
    STOCK_MARKET = new Map(); STOCK_NAME = new Map();
    try { for (const [c, n, m] of require("../stocks.json").stocks) { STOCK_MARKET.set(c, m); STOCK_NAME.set(c, n); } } catch (e) {}
  }
}
function stockMarket(code) { stockIndexMaps(); return STOCK_MARKET.get(code) || null; }
function stockName(code) { stockIndexMaps(); return STOCK_NAME.get(code) || ""; }
const { isIndexCode, INDEX_DEFS, fetchIndexDaily, fetchIndexQuote } = require("../lib/indices");

function num(v) {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, "").replace(/\+/g, ""));
  return Number.isFinite(n) ? n : null;
}
function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}
function rocToIso(s) {
  const m = String(s || "").match(/^(\d+)\/(\d{2})\/(\d{2})$/);
  if (!m) return null;
  return `${Number(m[1]) + 1911}-${m[2]}-${m[3]}`;
}
function monthList(n) {
  const now = taipeiNow();
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.push({ y: d.getFullYear(), m: d.getMonth() + 1 });
  }
  return out;
}
const pad = (x) => String(x).padStart(2, "0");

async function fetchJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 6000);
  try {
    const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally { clearTimeout(timer); }
}

async function fetchTwseMonth(code, y, m) {
  const url =
    "https://www.twse.com.tw/exchangeReport/STOCK_DAY" +
    `?response=json&date=${y}${pad(m)}01&stockNo=${encodeURIComponent(code)}`;
  const d = await fetchJson(url);
  if (!d || !Array.isArray(d.data)) return [];
  return d.data
    .map((r) => ({
      date: rocToIso(r[0]),
      volumeLots: num(r[1]) !== null ? Math.round(num(r[1]) / 1000) : null,
      open: num(r[3]), high: num(r[4]), low: num(r[5]), close: num(r[6]),
    }))
    .filter((c) => c.date && c.close !== null);
}

async function fetchTpexMonth(code, y, m) {
  const url =
    "https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock" +
    `?code=${encodeURIComponent(code)}&date=${y}/${pad(m)}/01&id=&response=json`;
  const d = await fetchJson(url);
  const rows = d && d.tables && d.tables[0] && d.tables[0].data;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({
      date: rocToIso(r[0]),
      volumeLots: num(r[1]), // 櫃買量單位為張
      open: num(r[3]), high: num(r[4]), low: num(r[5]), close: num(r[6]),
    }))
    .filter((c) => c.date && c.close !== null);
}

async function fetchOfficial(code) {
  const known = stockMarket(code);
  /* 櫃買官方逐月端點盤中極慢（實測 technical 27 秒逾時）；上櫃直接 Yahoo 日K，
     與 kline.js 一致，避免判讀重複打慢來源。 */
  if (known === "TPEx" && !TSE_OVERRIDE.has(code)) return null;
  const months = monthList(MONTHS);
  const tryMarket = async (fn) => {
    const parts = [];
    for (let i = 0; i < months.length; i += 4) {
      parts.push(...await Promise.all(months.slice(i, i + 4).map(({ y, m }) => fn(code, y, m).catch(() => []))));
    }
    return parts.flat().sort((a, b) => a.date.localeCompare(b.date));
  };
  const all = [["TWSE", fetchTwseMonth], ["TPEx", fetchTpexMonth]];
  const order = known ? all.filter(([m]) => m === known) : (TSE_OVERRIDE.has(code) ? [all[1], all[0]] : all);
  for (const [market, fn] of order) {
    const candles = await tryMarket(fn);
    if (candles.length >= 30) return { candles, market };
  }
  return null;
}

async function fetchYahooDaily(code) {
  const suffixes = stockMarket(code) === "TPEx" && !TSE_OVERRIDE.has(code)
    ? [["TWO", "TPEx"], ["TW", "TWSE"]] : [["TW", "TWSE"], ["TWO", "TPEx"]];
  for (const [suffix, market] of suffixes) {
    try {
      const url =
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.${suffix}` +
        "?interval=1d&range=1y";
      const d = await fetchJson(url);
      const result = d && d.chart && d.chart.result && d.chart.result[0];
      if (!result || !Array.isArray(result.timestamp)) continue;
      const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
      if (!q) continue;
      const candles = result.timestamp
        .map((ts, i) => ({
          date: new Date(ts * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" }),
          open: num(q.open && q.open[i]), high: num(q.high && q.high[i]),
          low: num(q.low && q.low[i]), close: num(q.close && q.close[i]),
          volumeLots: num(q.volume && q.volume[i]) !== null
            ? Math.round(num(q.volume[i]) / 1000) : null,
        }))
        .filter((c) => c.close !== null);
      if (candles.length >= 30) return { candles, market };
    } catch (e) { /* 試下一個後綴 */ }
  }
  return null;
}

async function fetchMisQuote(code) {
  for (const exchange of (stockMarket(code) === "TPEx" && !TSE_OVERRIDE.has(code) ? ["otc", "tse"] : ["tse", "otc"])) {
    try {
      const url =
        "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
        `?ex_ch=${exchange}_${encodeURIComponent(code)}.tw&json=1&delay=0`;
      const d = await fetchJson(url, 4000);
      const m = (d.msgArray || []).find((x) => x && x.c === code);
      if (!m || !m.n) continue;
      const price = num(m.z) ?? num(m.trade && m.trade.z);
      if (price === null) continue;
      const date = m.d ? `${m.d.slice(0, 4)}-${m.d.slice(4, 6)}-${m.d.slice(6, 8)}` : null;
      return {
        name: m.n, date, price,
        open: num(m.o), high: num(m.h), low: num(m.l),
        volumeLots: m.v !== undefined && m.v !== null ? Math.trunc(num(m.v) ?? 0) : null,
      };
    } catch (e) { /* 試另一個前綴 */ }
  }
  return null;
}

/* ---------- 指標計算 ---------- */
const sma = (arr, n, i) =>
  i + 1 < n ? null : arr.slice(i - n + 1, i + 1).reduce((a, b) => a + b, 0) / n;
function emaSeries(arr, n) {
  const k = 2 / (n + 1);
  const out = [];
  let prev = null;
  arr.forEach((v, i) => {
    if (i < n - 1) { out.push(null); return; }
    if (prev === null) prev = arr.slice(0, n).reduce((a, b) => a + b, 0) / n;
    else prev = v * k + prev * (1 - k);
    out.push(prev);
  });
  return out;
}
const r2 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : +v.toFixed(2));

function compute(candles) {
  const closes = candles.map((c) => c.close);
  const n = closes.length;
  const last = n - 1;
  const ma = {};
  for (const p of [5, 10, 20, 60]) ma[p] = closes.map((_, i) => sma(closes, p, i));

  // 布林 20 日 ±2 SD（母體標準差，與篩選定義一致）
  const boll = closes.map((_, i) => {
    if (i < 19) return null;
    const w = closes.slice(i - 19, i + 1);
    const mid = w.reduce((a, b) => a + b, 0) / 20;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / 20);
    return { mid, upper: mid + 2 * sd, lower: mid - 2 * sd };
  });

  // OBV（量以張計）
  const obv = [];
  let acc = 0;
  candles.forEach((c, i) => {
    if (i > 0) acc += Math.sign(c.close - candles[i - 1].close) * (c.volumeLots || 0);
    obv.push(acc);
  });

  // RSI(14) Wilder
  const rsi = new Array(n).fill(null);
  if (n > 14) {
    let gain = 0, loss = 0;
    for (let i = 1; i <= 14; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) gain += d; else loss -= d;
    }
    gain /= 14; loss /= 14;
    rsi[14] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    for (let i = 15; i < n; i++) {
      const d = closes[i] - closes[i - 1];
      gain = (gain * 13 + Math.max(d, 0)) / 14;
      loss = (loss * 13 + Math.max(-d, 0)) / 14;
      rsi[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
  }

  // KD(9,3,3)
  const kd = [];
  let K = 50, D = 50;
  candles.forEach((c, i) => {
    if (i < 8) { kd.push(null); return; }
    const w = candles.slice(i - 8, i + 1);
    const hh = Math.max(...w.map((x) => x.high ?? x.close));
    const ll = Math.min(...w.map((x) => x.low ?? x.close));
    const rsv = hh === ll ? 50 : ((c.close - ll) / (hh - ll)) * 100;
    K = (2 / 3) * K + (1 / 3) * rsv;
    D = (2 / 3) * D + (1 / 3) * K;
    kd.push({ k: K, d: D });
  });

  // MACD(12,26,9)
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const dif = closes.map((_, i) =>
    ema12[i] !== null && ema26[i] !== null ? ema12[i] - ema26[i] : null);
  const difVals = dif.filter((v) => v !== null);
  const deaVals = emaSeries(difVals, 9);
  const dea = new Array(n).fill(null);
  let di = 0;
  dif.forEach((v, i) => { if (v !== null) dea[i] = deaVals[di++]; });
  const hist = dif.map((v, i) => (v !== null && dea[i] !== null ? (v - dea[i]) * 2 : null));

  const cross = (a, b) => {
    for (let i = last; i > Math.max(0, last - 5); i--) {
      if (a[i] === null || b[i] === null || a[i - 1] === null || b[i - 1] === null) continue;
      if (a[i - 1] <= b[i - 1] && a[i] > b[i]) return { type: "golden", daysAgo: last - i };
      if (a[i - 1] >= b[i - 1] && a[i] < b[i]) return { type: "death", daysAgo: last - i };
    }
    return null;
  };

  const price = closes[last];
  const b = boll[last];
  const pctB = b && b.upper !== b.lower ? (price - b.lower) / (b.upper - b.lower) : null;
  const maNow = { 5: ma[5][last], 10: ma[10][last], 20: ma[20][last], 60: ma[60][last] };
  const above = (p) => maNow[p] !== null && price > maNow[p];
  let arrangement = "均線交錯，方向不明顯";
  if (maNow[5] > maNow[10] && maNow[10] > maNow[20] && maNow[20] > maNow[60])
    arrangement = "多頭排列（5>10>20>60），短中長期趨勢偏多";
  else if (maNow[5] < maNow[10] && maNow[10] < maNow[20] && maNow[20] < maNow[60])
    arrangement = "空頭排列（5<10<20<60），短中長期趨勢偏空";
  else if (above(20) && above(60)) arrangement = "價格在月線與季線之上，中期趨勢偏多";
  else if (!above(20) && !above(60)) arrangement = "價格在月線與季線之下，中期趨勢偏空";

  const obvTrend =
    obv[last] > obv[Math.max(0, last - 20)] && obv[last] > obv[Math.max(0, last - 5)]
      ? "OBV 近 20 日與近 5 日都往上，量能方向偏多"
      : obv[last] < obv[Math.max(0, last - 20)] && obv[last] < obv[Math.max(0, last - 5)]
        ? "OBV 近 20 日與近 5 日都往下，量能方向偏空"
        : "OBV 方向交錯，量能方向不明顯";

  const rsiNow = rsi[last];
  const kdNow = kd[last];
  const kdCross = cross(kd.map((x) => x && x.k), kd.map((x) => x && x.d));
  const macdCross = cross(dif, dea);
  const crossText = (c, name) =>
    !c ? `${name} 近 5 日無交叉`
      : `${name} ${c.daysAgo === 0 ? "今日" : c.daysAgo + " 日前"}${c.type === "golden" ? "金叉" : "死叉"}`;

  const sr = (days) => {
    const w = candles.slice(-days);
    return {
      support: r2(Math.min(...w.map((c) => c.low ?? c.close))),
      resistance: r2(Math.max(...w.map((c) => c.high ?? c.close))),
    };
  };

  const view = candles.slice(-60).map((c, j) => {
    const i = n - Math.min(60, n) + j;
    return {
      date: c.date, open: c.open, high: c.high, low: c.low, close: c.close,
      volumeLots: c.volumeLots,
      ma5: r2(ma[5][i]), ma10: r2(ma[10][i]), ma20: r2(ma[20][i]), ma60: r2(ma[60][i]),
      bollUpper: boll[i] ? r2(boll[i].upper) : null,
      bollMid: boll[i] ? r2(boll[i].mid) : null,
      bollLower: boll[i] ? r2(boll[i].lower) : null,
    };
  });

  return {
    candles: view,
    indicators: {
      price: r2(price),
      ma: { ma5: r2(maNow[5]), ma10: r2(maNow[10]), ma20: r2(maNow[20]), ma60: r2(maNow[60]),
            text: `${arrangement}；價格${above(5) ? "在" : "跌破"} 5 日線、${above(20) ? "在" : "跌破"}月線（20 日）、${above(60) ? "在" : "跌破"}季線（60 日）。` },
      bollinger: {
        upper: b ? r2(b.upper) : null, mid: b ? r2(b.mid) : null, lower: b ? r2(b.lower) : null,
        pctB: pctB === null ? null : +pctB.toFixed(3),
        text: pctB === null ? "資料不足，無法計算布林通道。"
          : pctB >= 0.99 ? `價格觸及布林上軌（%B=${pctB.toFixed(2)}），短線偏熱、波動放大，觸及上緣不代表賣點。`
          : pctB <= 0.01 ? `價格觸及布林下軌（%B=${pctB.toFixed(2)}），短線偏弱，觸及下緣不代表買點。`
          : `價格在布林通道${pctB > 0.5 ? "上半部" : "下半部"}（%B=${pctB.toFixed(2)}），未觸及上下軌。`,
      },
      obv: { value: obv[last], text: candles.every((c) => !c.volumeLots)
        ? "此指數歷史資料無成交量欄位，OBV 無法計算（顯示 0，非真值）。"
        : `${obvTrend}。` },
      rsi: { value: r2(rsiNow),
        text: rsiNow === null ? "資料不足，無法計算 RSI。"
          : rsiNow >= 70 ? `RSI(14)=${rsiNow.toFixed(1)}，進入超買區（≥70），短線漲勢強但過熱風險上升。`
          : rsiNow <= 30 ? `RSI(14)=${rsiNow.toFixed(1)}，進入超賣區（≤30），短線跌勢重但反彈機率上升。`
          : `RSI(14)=${rsiNow.toFixed(1)}，在中性區間（30–70）。` },
      kd: { k: kdNow ? r2(kdNow.k) : null, d: kdNow ? r2(kdNow.d) : null,
        text: !kdNow ? "資料不足，無法計算 KD。"
          : `K=${kdNow.k.toFixed(1)}、D=${kdNow.d.toFixed(1)}，${kdNow.k >= 80 ? "KD 超買區（≥80）" : kdNow.k <= 20 ? "KD 超賣區（≤20）" : "KD 中性區間"}；${crossText(kdCross, "KD")}。` },
      macd: { dif: r2(dif[last]), dea: r2(dea[last]), hist: r2(hist[last]),
        text: dif[last] === null ? "資料不足，無法計算 MACD。"
          : `DIF=${dif[last].toFixed(2)}、DEA=${dea[last] === null ? "—" : dea[last].toFixed(2)}，柱狀${hist[last] > 0 ? "為正（多方動能）" : "為負（空方動能）"}；${crossText(macdCross, "MACD")}。` },
      supportResistance: { d20: sr(20), d60: sr(60),
        text: `近 20 日支撐 ${sr(20).support}／壓力 ${sr(20).resistance}；近 60 日支撐 ${sr(60).support}／壓力 ${sr(60).resistance}（區間高低點，僅供參考）。` },
    },
  };
}

module.exports = async (req, res) => {
  try {
    const code = String((req.query && req.query.code) || "").trim().toUpperCase();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) {
      res.status(400).json({ error: "代號格式錯誤，請輸入 4–6 碼代號。" });
      return;
    }
    const hit = cache.get(code);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=3600");
      res.status(200).json(stockName(code) ? { ...hit.payload, name: stockName(code) } : hit.payload); return;
    }
    const stale = hit ? hit.payload : null;
    const misPromise = isIndexCode(code) ? null : fetchMisQuote(code).catch(() => null);

    let source = "official";
    let sourceLabel = "證交所／櫃買官方歷史日資料";
    let got = null;
    if (isIndexCode(code)) {
      const idx = await fetchIndexDaily(code).catch(() => null);
      if (idx) {
        got = { candles: idx.candles, market: INDEX_DEFS[code].market };
        sourceLabel = idx.sourceLabel;
      }
    } else {
      /* 官方 8 秒內沒回就改用 Yahoo，不讓前端等到逾時 */
      const officialP = fetchOfficial(code).catch(() => null);
      got = await Promise.race([officialP, new Promise((r) => setTimeout(() => r(null), 8000))]);
      if (!got) {
        got = await fetchYahooDaily(code).catch(() => null);
        if (got) { source = "yahoo"; sourceLabel = "Yahoo Finance 日K（備援）"; }
        else got = await officialP; // Yahoo 也失敗才等官方
      }
    }
    if (!got) {
      if (stale) {
        res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=3600");
        res.status(200).json({ ...stale, name: stockName(code) || stale.name, stale: true,
          statusLabel: (stale.statusLabel || "") + "｜快取判讀（來源暫時逾時）" });
        return;
      }
      res.status(404).json({ error: `找不到 ${code} 的歷史資料，請確認代號。` });
      return;
    }
    let candles = got.candles;
    // 去重（同日保留最後一筆）
    const byDate = new Map(candles.map((c) => [c.date, c]));
    candles = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));

    // 盤中即時價納入當日估算；非盤中若 MIS 日期較新，補上最後收盤
    const now = taipeiNow();
    const mins = now.getHours() * 60 + now.getMinutes();
    const intraday = now.getDay() >= 1 && now.getDay() <= 5 && mins >= 540 && mins <= 810;
    let estimated = false;
    let name = "";
    let quote = null;
    if (isIndexCode(code)) {
      name = INDEX_DEFS[code].name;
      if (code !== "TXFUT") {
        const all = await fetchIndexQuote(code).catch(() => null);
        const q = all && all.quote;
        if (q && q.price !== null) quote = { name: q.name, date: q.date, price: q.price,
          open: q.open, high: q.high, low: q.low, volumeLots: null };
      }
    } else {
      quote = await misPromise;
    }
    if (quote) {
      name = stockName(code) || quote.name;
      const lastDate = candles[candles.length - 1].date;
      if (quote.date && quote.date > lastDate) {
        candles.push({
          date: quote.date, open: quote.open ?? quote.price,
          high: quote.high ?? quote.price, low: quote.low ?? quote.price,
          close: quote.price, volumeLots: quote.volumeLots,
        });
        estimated = intraday;
      } else if (quote.date === lastDate && intraday) {
        const c = candles[candles.length - 1];
        c.close = quote.price;
        c.high = Math.max(c.high ?? quote.price, quote.high ?? quote.price);
        c.low = Math.min(c.low ?? quote.price, quote.low ?? quote.price);
        if (quote.volumeLots !== null) c.volumeLots = quote.volumeLots;
        estimated = true;
      }
    }

    if (!isIndexCode(code)) name = stockName(code) || name;
    const { candles: view, indicators } = compute(candles);
    const payload = {
      code, name, market: got.market, source, sourceLabel,
      asOf: candles[candles.length - 1].date,
      intraday, estimated,
      statusLabel: estimated ? "盤中估算（納入即時價）" : "以最後收盤為準",
      tradingDays: candles.length,
      candles: view, indicators,
      disclaimer: "技術指標為落後指標，僅供資料判定參考，非投資建議、不保證獲利。",
      updatedAt: new Date().toISOString(),
    };
    cache.set(code, { at: Date.now(), payload });
    res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=3600");
    res.status(200).json(payload);
  } catch (e) {
    res.status(500).json({ error: "技術分析載入失敗：" + e.message });
  }
};
