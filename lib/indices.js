// CK誌台股天書 — 首頁指數（加權／上櫃／台指近全）資料層
// 只用免註冊、免金鑰來源：
//   加權/上櫃即時：證交所 MIS（tse_t00 / otc_o00）
//   加權 K線：Yahoo Finance ^TWII（免金鑰，可能延遲，標示來源）
//   上櫃 K線：櫃買中心官方櫃買指數月查詢（indexInfo/inx，逐月）
//   台指近全：期交所官方期貨每日交易行情下載（futDataDown，盤後資料，非即時；
//             期交所即時行情端點被擋、Yahoo 無台指期，誠實標示最後完成時段）
// 本檔案不包含任何金鑰/token。非投資建議。

const INDEX_DEFS = {
  TAIEX: { code: "TAIEX", name: "加權指數", market: "指數", volumeUnit: "張" },
  OTCIX: { code: "OTCIX", name: "上櫃指數", market: "指數", volumeUnit: "張" },
  TXFUT: { code: "TXFUT", name: "台指近全", market: "期貨", volumeUnit: "口" },
};
const isIndexCode = (code) => Object.prototype.hasOwnProperty.call(INDEX_DEFS, code);

function num(v) {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, "").replace(/\+/g, "").replace(/%/g, ""));
  return Number.isFinite(n) ? n : null;
}
const pad = (x) => String(x).padStart(2, "0");
function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}
function withChange(price, prevClose) {
  const change =
    price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
  const changePct =
    change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
  return { change, changePct };
}
async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 8000);
  try {
    return await fetch(url, { ...(opts || {}), signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}
async function fetchJson(url, ms) {
  const resp = await fetchWithTimeout(url, { headers: { "User-Agent": "Mozilla/5.0" } }, ms);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

/* ---------- 加權／上櫃即時（證交所 MIS） ---------- */
async function fetchMisIndices() {
  const exCh = "tse_t00.tw|otc_o00.tw";
  const d = await fetchJson(
    "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
    `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`, 8000);
  const out = {};
  for (const m of d.msgArray || []) {
    const code = m.c === "t00" ? "TAIEX" : m.c === "o00" ? "OTCIX" : null;
    if (!code) continue;
    const price = num(m.z) ?? num(m.trade && m.trade.z);
    const prevClose = num(m.y);
    if (price === null && prevClose === null) continue;
    out[code] = {
      ...INDEX_DEFS[code],
      date: m.d ? `${m.d.slice(0, 4)}-${m.d.slice(4, 6)}-${m.d.slice(6, 8)}` : "",
      time: m.t || "",
      price, prevClose, ...withChange(price, prevClose),
      open: num(m.o), high: num(m.h), low: num(m.l),
      totalLots: null, lastLots: null, isCloseAuction: false, isLarge: false,
      source: "twse-mis", sourceLabel: "證交所 MIS",
      sessionLabel: "",
    };
  }
  return out;
}

/* ---------- 台指近全（期交所官方每日行情下載，盤後） ---------- */
function fmtDate(d) { return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`; }
async function fetchTxfRows(start, end) {
  const body = new URLSearchParams({
    down_type: "1", queryStartDate: fmtDate(start),
    queryEndDate: fmtDate(end), commodity_id: "TX",
  });
  const resp = await fetchWithTimeout("https://www.taifex.com.tw/cht/3/futDataDown", {
    method: "POST",
    headers: { "User-Agent": "Mozilla/5.0", "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  }, 25000);
  if (!resp.ok) throw new Error(`TAIFEX HTTP ${resp.status}`);
  const text = new TextDecoder("big5").decode(await resp.arrayBuffer());
  const rows = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const p = line.split(",");
    if (p.length < 18 || !/^\d{4}\/\d{2}\/\d{2}$/.test(p[0].trim())) continue;
    const close = num(p[6]);
    if (close === null) continue;
    rows.push({
      date: p[0].trim().replace(/\//g, "-"),
      month: p[2].trim(),
      open: num(p[3]), high: num(p[4]), low: num(p[5]), close,
      change: num(p[7]), changePct: num(p[8]),
      volumeLots: num(p[9]), settlePrice: num(p[10]), openInterest: num(p[11]),
      session: (p[17] || "").trim(), // 一般 / 盤後
    });
  }
  return rows;
}
/* 每日近月連續：一般時段量最大契約（結算日自動換月） */
function txfDailyCandles(rows) {
  const byDate = new Map();
  for (const r of rows) {
    if (r.session !== "一般") continue;
    const cur = byDate.get(r.date);
    if (!cur || (r.volumeLots || 0) > (cur.volumeLots || 0)) byDate.set(r.date, r);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
    .map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low,
                   close: r.close, volumeLots: r.volumeLots }));
}
let txfQuoteCache = { at: 0, quote: null };
async function fetchTxfQuote() {
  if (txfQuoteCache.quote && Date.now() - txfQuoteCache.at < 10 * 60 * 1000)
    return txfQuoteCache.quote;
  const end = taipeiNow();
  const start = new Date(end.getTime() - 12 * 86400000);
  const rows = await fetchTxfRows(start, end);
  if (!rows.length) return null;
  // 近月 = 最近日期一般時段量最大契約的月份
  const daily = txfDailyCandles(rows);
  const lastDailyDate = daily.length ? daily[daily.length - 1].date : null;
  const nearRow = rows.filter((r) => r.date === lastDailyDate && r.session === "一般")
    .sort((a, b) => (b.volumeLots || 0) - (a.volumeLots || 0))[0];
  const nearMonth = nearRow ? nearRow.month : null;
  // 最後完成時段：盤後列日期 D = 夜盤至 D 05:00；一般列 D = 日盤至 D 13:45，同日一般較晚
  const cand = rows.filter((r) => !nearMonth || r.month === nearMonth)
    .sort((a, b) => a.date.localeCompare(b.date) ||
      (a.session === "一般" ? 1 : 0) - (b.session === "一般" ? 1 : 0));
  const last = cand[cand.length - 1];
  if (!last) return null;
  const prevClose = last.change !== null ? +(last.close - last.change).toFixed(2) : null;
  const quote = {
    ...INDEX_DEFS.TXFUT,
    name: `台指近全（${nearMonth || ""}）`,
    date: last.date, time: "",
    price: last.close, prevClose,
    change: last.change,
    changePct: last.changePct !== null ? last.changePct
      : withChange(last.close, prevClose).changePct,
    open: last.open, high: last.high, low: last.low,
    totalLots: last.volumeLots, lastLots: null,
    isCloseAuction: false, isLarge: false,
    source: "taifex", sourceLabel: "期交所官方每日行情（盤後，非即時）",
    sessionLabel: last.session === "盤後" ? "夜盤（盤後時段）" : "日盤（一般時段）",
  };
  txfQuoteCache = { at: Date.now(), quote };
  return quote;
}

/* ---------- 三指數報價 ---------- */
async function fetchIndexQuotes() {
  const [mis, txf] = await Promise.all([
    fetchMisIndices().catch(() => ({})),
    fetchTxfQuote().catch(() => null),
  ]);
  const now = taipeiNow();
  const mins = now.getHours() * 60 + now.getMinutes();
  const intraday = now.getDay() >= 1 && now.getDay() <= 5 && mins >= 540 && mins <= 810;
  const quotes = ["TAIEX", "OTCIX", "TXFUT"].map((code) => {
    const q = code === "TXFUT" ? txf : mis[code];
    if (q) return { ...q, available: true };
    return { ...INDEX_DEFS[code], available: false, price: null, change: null,
             changePct: null, date: "", time: "", sessionLabel: "",
             sourceLabel: "資料未取得" };
  });
  return {
    updatedAt: new Date().toISOString(),
    intraday,
    marketStatus: intraday ? "盤中" : "非盤中（顯示最後資料）",
    quotes,
    note: "加權／上櫃：證交所 MIS 即時行情。台指近全：期交所官方每日行情（盤後公布、非即時），顯示最後完成時段（日盤/夜盤），進行中的夜盤未含。非投資建議。",
  };
}
async function fetchIndexQuote(code) {
  const all = await fetchIndexQuotes();
  const quote = all.quotes.find((q) => q.code === code);
  return { ...all, quote: quote && quote.available ? quote : null };
}

/* ---------- K 線 ---------- */
async function fetchYahooSymbol(symbol, interval, range) {
  const d = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=${interval}&range=${range}`, 10000);
  const result = d && d.chart && d.chart.result && d.chart.result[0];
  if (!result || !Array.isArray(result.timestamp)) return null;
  const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
  if (!q) return null;
  const candles = result.timestamp.map((ts, i) => {
    const dt = new Date(ts * 1000);
    const datePart = dt.toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" });
    const timePart = dt.toLocaleTimeString("en-GB", {
      timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hour12: false });
    return {
      date: interval === "1d" ? datePart : `${datePart} ${timePart}`,
      open: num(q.open && q.open[i]), high: num(q.high && q.high[i]),
      low: num(q.low && q.low[i]), close: num(q.close && q.close[i]),
      volumeLots: null, // 指數本身無成交量；加權日線另併成交金額
    };
  }).filter((c) => c.close !== null && c.open !== null);
  return candles.length >= 10 ? candles : null;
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
async function fetchOtcMonth(y, m) {
  const d = await fetchJson(
    "https://www.tpex.org.tw/www/zh-tw/indexInfo/inx" +
    `?date=${y}/${pad(m)}/01&id=&response=json`, 12000);
  const rows = d && d.tables && d.tables[0] && d.tables[0].data;
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({
    date: String(r[0] || "").replace(/\//g, "-"),
    open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]),
    volumeLots: null, // 櫃買指數月查詢無成交量，誠實顯示 —
  })).filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.close !== null);
}
let seedCache = null;
function loadSeed(code) {
  if (!seedCache) {
    try { seedCache = require("./index-history.json"); } catch (_) { seedCache = {}; }
  }
  return Array.isArray(seedCache[code]) ? seedCache[code] : [];
}
/* 證交所市場成交資訊 FMTQIK（逐月）：日期 -> 成交金額（億元） */
async function fetchTaiexAmounts() {
  const months = monthList(13);
  const map = new Map();
  for (let i = 0; i < months.length; i += 4) {
    const parts = await Promise.all(months.slice(i, i + 4).map(async ({ y, m }) => {
      try {
        const d = await fetchJson(
          "https://www.twse.com.tw/exchangeReport/FMTQIK" +
          `?response=json&date=${y}${pad(m)}01`, 10000);
        return Array.isArray(d.data) ? d.data : [];
      } catch (_) { return []; }
    }));
    for (const row of parts.flat()) {
      const mm = String(row[0] || "").match(/^(\d+)\/(\d{2})\/(\d{2})$/);
      const amt = num(row[2]);
      if (mm && amt !== null)
        map.set(`${Number(mm[1]) + 1911}-${mm[2]}-${mm[3]}`, Math.round(amt / 1e8));
    }
  }
  return map;
}
/* 日線基準（未聚合）；回傳 { candles, sourceLabel, volumeUnit } */
async function fetchIndexDaily(code) {
  if (code === "TAIEX") {
    const [candles, amounts] = await Promise.all([
      fetchYahooSymbol("^TWII", "1d", "2y").catch(() => null),
      fetchTaiexAmounts().catch(() => new Map()),
    ]);
    if (!candles) return null;
    for (const c of candles) {
      const amt = amounts.get(c.date);
      c.volumeLots = amt !== undefined ? amt : null; // 成交金額（億元）
    }
    return { candles,
             sourceLabel: "Yahoo Finance 加權指數日K（免金鑰，可能延遲）；量為證交所成交金額（億元）",
             volumeUnit: "億元" };
  }
  if (code === "OTCIX") {
    // 櫃買逐月端點平行抓很慢：歷史用預置官方種子（至 2026-11-30），
    // 即時只補當月（跨月後種子需隨改版更新，補不到時以種子最後日為準並標示）
    const seed = loadSeed("OTCIX");
    const now = taipeiNow();
    const recent = await fetchOtcMonth(now.getFullYear(), now.getMonth() + 1).catch(() => []);
    const byDate = new Map([...seed, ...recent].map((c) => [c.date, c]));
    const candles = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (candles.length < 30) return null;
    return { candles,
             sourceLabel: "櫃買中心官方櫃買指數歷史（無成交量欄位）" +
               (recent.length ? "" : "，當月補齊失敗、顯示至種子最後日"),
             volumeUnit: "張" };
  }
  if (code === "TXFUT") {
    // 期交所逐月下載平行抓很慢：歷史用預置官方種子（至 2026-12-01），
    // 即時補最近 14 天（一次下載，快速）
    const seed = loadSeed("TXFUT");
    const end = taipeiNow();
    const start = new Date(end.getTime() - 14 * 86400000);
    const recent = txfDailyCandles(await fetchTxfRows(start, end).catch(() => []));
    const byDate = new Map([...seed, ...recent].map((c) => [c.date, c]));
    const candles = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (candles.length < 30) return null;
    return { candles,
             sourceLabel: "期交所官方每日行情，近月連續（每日量最大契約、一般時段）" +
               (recent.length ? "" : "，最近補齊失敗、顯示至種子最後日"),
             volumeUnit: "口" };
  }
  return null;
}
const MINUTE_CFG = {
  "1": { interval: "1m", range: "5d" }, "5": { interval: "5m", range: "1mo" },
  "15": { interval: "15m", range: "1mo" }, "30": { interval: "30m", range: "1mo" },
  "60": { interval: "60m", range: "6mo" },
};
async function fetchIndexMinute(code, period) {
  if (code !== "TAIEX" || !MINUTE_CFG[period]) return null;
  const cfg = MINUTE_CFG[period];
  const candles = await fetchYahooSymbol("^TWII", cfg.interval, cfg.range).catch(() => null);
  if (!candles) return null;
  return { candles: candles.slice(-900),
           sourceLabel: `Yahoo Finance 加權指數${period}分線（可能延遲）`,
           volumeUnit: "億元" };
}

module.exports = {
  INDEX_DEFS, isIndexCode, taipeiNow,
  fetchIndexQuotes, fetchIndexQuote, fetchIndexDaily, fetchIndexMinute, fetchTxfRows, fetchMisIndices, num, pad,
};
