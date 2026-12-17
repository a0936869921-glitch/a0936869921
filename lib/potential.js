// CK誌台股天書 — 首頁「潛力股」（2026-12-17 使用者新條件，取代原大單區）
// 條件：掃描全上市櫃普通股（ETF/存託憑證不列，金融股列入並標示），
// 本週累積成交量 > 上週總成交量 2.5 倍列入，分趨勢向上／趨勢向下兩區。
// 本週量＝本週已收盤日官方量加總＋今日 MIS 即時累積量（盤中估算）；
 // 上週量＝上週一至五官方量加總。趨勢判讀：現價 vs 20日均線、
// 週漲跌（vs 上週五收盤）、近5日 OBV 方向，三項多數決。
// 來源免註冊免金鑰：TWSE MI_INDEX＋TPEx 每日收盤行情（官方日量/收盤）、
// 證交所 MIS 即時報價、potential_shares.json（官方 OpenAPI 股數/產業別）。
// 缺漏如實標示，不造假。本檔案不包含任何金鑰。非投資建議。

const stocksData = require("../stocks.json");
const sharesData = require("../potential_shares.json");
const baselineSeed = require("../potential_baseline.json");
const SHARES = sharesData.shares || {};
const MULTIPLE_MIN = 2.5;
const LAST_WEEK_MIN_LOTS = 800; // 上週總量 ≤800 張排除（2026-12-17 使用者選定）

function num(v) {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 9000);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!resp.ok) {
      const e = new Error(`HTTP ${resp.status}`); e.status = resp.status; throw e;
    }
    return await resp.json();
  } finally { clearTimeout(timer); }
}
function taipeiToday() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei",
    year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const o = {}; parts.forEach((p) => { o[p.type] = p.value; });
  return new Date(Date.UTC(+o.year, +o.month - 1, +o.day));
}
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);

/* ---------- 官方每日收盤（量/收盤價），快取 6 小時 ---------- */
async function fetchOfficialDay(d) {
  const out = new Map(); // code -> [close, lots]
  const ymd = iso(d).replace(/-/g, "");
  const [tw, tp] = await Promise.allSettled([
    fetchJson("https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json" +
      `&date=${ymd}&type=ALLBUT0999`, 15000),
    fetchJson("https://www.tpex.org.tw/www/zh-tw/afterTrading/otc" +
      `?date=${iso(d).replace(/-/g, "/")}&type=EW&response=json`, 15000),
  ]);
  if (tw.status === "fulfilled" && tw.value && tw.value.stat === "OK") {
    for (const tb of tw.value.tables || []) {
      const fields = tb.fields || [];
      if (!fields.includes("證券代號")) continue;
      for (const r of tb.data || []) {
        const code = String(r[0]).trim(), close = num(r[8]), sh = num(r[2]);
        if (/^\d{4}$/.test(code) && close)
          out.set(code, [close, Math.round((sh || 0) / 1000)]);
      }
    }
  }
  if (tp.status === "fulfilled" && tp.value && tp.value.stat === "ok") {
    for (const tb of tp.value.tables || []) {
      for (const r of tb.data || []) {
        const code = String(r[0]).trim(), close = num(r[2]), sh = num(r[7]);
        if (/^\d{4}$/.test(code) && close && !out.has(code))
          out.set(code, [close, Math.round((sh || 0) / 1000)]);
      }
    }
  }
  return out;
}

let baselineCache = { key: "", at: 0, days: null };
async function fetchBaseline(today) {
  const key = iso(today);
  if (baselineCache.days && baselineCache.key === key &&
      Date.now() - baselineCache.at < 6 * 3600 * 1000)
    return baselineCache.days;
  // 種子基準（potential_baseline.json，官方日量彙整）＋只補種子之後的新交易日，
  // 避免每次冷啟動抓 30 天官方資料（櫃買單日回應慢）。
  const days = (baselineSeed.dates || []).map((date, i) => {
    const map = new Map();
    for (const [code, arr] of Object.entries(baselineSeed.data || {})) {
      const v = arr[i];
      if (v && v[0]) map.set(code, [v[0], v[1] || 0]);
    }
    return { date, map };
  }).filter((d) => d.date < key);
  const seedAsOf = baselineSeed.as_of || "";
  const dates = [];
  for (let i = 1; i <= 45; i++) {
    const d = addDays(today, -i);
    if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && iso(d) > seedAsOf)
      dates.push(d);
  }
  const toFetch = dates.slice(0, 15); // 種子太舊時最多補最近 15 個平日
  const CONC = 5;
  for (let i = 0; i < toFetch.length; i += CONC) {
    const group = toFetch.slice(i, i + CONC);
    const results = await Promise.allSettled(group.map((d) => fetchOfficialDay(d)));
    results.forEach((r, j) => {
      if (r.status === "fulfilled" && r.value.size > 500)
        days.push({ date: iso(group[j]), map: r.value });
    });
  }
  days.sort((a, b) => (a.date < b.date ? -1 : 1));
  const dedup = days.filter((d, i) => i === 0 || d.date !== days[i - 1].date);
  if (dedup.length < 10) throw new Error("官方日量資料取得不足");
  baselineCache = { key, at: Date.now(), days: dedup.slice(-32) };
  return baselineCache.days;
}

/* ---------- 全市場 MIS 即時報價（批次、錯峰、403/429 停） ---------- */
function universe() {
  const out = [];
  for (const [code, name, market] of stocksData.stocks || []) {
    if (!/^\d{4}$/.test(code) || code.startsWith("00")) continue; // ETF 不列
    if (String(name).includes("-DR")) continue; // 存託憑證不列
    out.push({ code, name, market, exchange: market === "TPEx" ? "otc" : "tse" });
  }
  return out;
}
async function fetchMisAll(items) {
  const BATCH = 150, CONC = 10;
  const chunks = [];
  for (let i = 0; i < items.length; i += BATCH) chunks.push(items.slice(i, i + BATCH));
  const byCode = new Map();
  let stopped = null, failed = 0;
  const runChunk = async (chunk, j) => {
    await sleep(j * 120 + Math.random() * 80);
    const exCh = chunk.map((x) => `${x.exchange}_${x.code}.tw`).join("|");
    const d = await fetchJson("https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
      `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`, 9000);
    return Array.isArray(d.msgArray) ? d.msgArray : [];
  };
  for (let i = 0; i < chunks.length; i += CONC) {
    if (stopped) { failed += chunks.length - i; break; }
    const group = chunks.slice(i, i + CONC);
    const results = await Promise.allSettled(group.map(runChunk));
    const retry = [];
    results.forEach((r, j) => {
      if (r.status === "fulfilled") {
        for (const m of r.value) if (m.c) byCode.set(m.c, m);
      } else {
        const st = r.reason && r.reason.status;
        if (st === 403 || st === 429) stopped = `http_${st}`;
        else retry.push(group[j]);
      }
    });
    if (retry.length && !stopped) { // 502/逾時批次低並行重試一次
      await sleep(1000);
      const r2 = await Promise.allSettled(retry.map(runChunk));
      r2.forEach((r) => {
        if (r.status === "fulfilled") {
          for (const m of r.value) if (m.c) byCode.set(m.c, m);
        } else {
          failed++;
          const st = r.reason && r.reason.status;
          if (st === 403 || st === 429) stopped = `http_${st}`;
        }
      });
    } else failed += retry.length;
  }
  return { byCode, failed, stopped };
}

let payloadCache = { at: 0, payload: null };
let refreshing = null;

async function buildPayload() {
  const today = taipeiToday();
  const dow = today.getUTCDay(); // 0日..6六
  const monday = addDays(today, -((dow + 6) % 7));
  const lastMonday = addDays(monday, -7);
  const lastFriday = addDays(monday, -3);
  const thisMondayS = iso(monday), lastMondayS = iso(lastMonday),
        lastFridayS = iso(lastFriday), todayS = iso(today);
  const items = universe();
  const [days, mis] = await Promise.all([
    fetchBaseline(today), fetchMisAll(items)]);
  const todayYmd = todayS.replace(/-/g, "");
  const isWeekday = dow >= 1 && dow <= 5;

  // 每檔官方序列（舊到新）
  const series = new Map();
  for (const day of days) {
    for (const [code, [close, lots]] of day.map) {
      if (!series.has(code)) series.set(code, []);
      series.get(code).push({ date: day.date, close, lots });
    }
  }
  const thisWeekOfficialDays = days.filter((d) => d.date >= thisMondayS).length;

  const up = [], down = [];
  let quoted = 0, latestTime = "", dataDate = "";
  for (const it of items) {
    const s = series.get(it.code) || [];
    let lastWeekLots = 0, thisWeekLots = 0, lastFriClose = null;
    for (const r of s) {
      if (r.date >= lastMondayS && r.date <= lastFridayS) lastWeekLots += r.lots;
      else if (r.date >= thisMondayS && r.date < todayS) thisWeekLots += r.lots;
      if (r.date <= lastFridayS) lastFriClose = r.close;
    }
    const m = mis.byCode.get(it.code);
    const price = m ? (num(m.z) ?? num(m.trade && m.trade.z) ?? num(m.y)) : null;
    const prevClose = m ? num(m.y) : null;
    let todayLots = 0, todayIsTrading = false;
    if (m && price !== null) {
      quoted++;
      if (m.t && m.t > latestTime) latestTime = m.t;
      if (m.d) dataDate = `${m.d.slice(0, 4)}-${m.d.slice(4, 6)}-${m.d.slice(6, 8)}`;
      if (isWeekday && m.d === todayYmd) {
        todayIsTrading = true;
        todayLots = Math.trunc(num(m.v) || 0);
        thisWeekLots += todayLots;
      }
    }
    if (!(lastWeekLots > LAST_WEEK_MIN_LOTS) || !(thisWeekLots > MULTIPLE_MIN * lastWeekLots)) continue;
    const usePrice = price !== null ? price
      : (s.length ? s[s.length - 1].close : null);
    if (usePrice === null) continue;
    const changePct = price !== null && prevClose
      ? +(((price - prevClose) / prevClose) * 100).toFixed(2) : null;
    const weekChangePct = lastFriClose
      ? +(((usePrice - lastFriClose) / lastFriClose) * 100).toFixed(2) : null;
    // 20日均線：近19個官方收盤＋現價（無現價用近20個官方收盤）
    const closes = s.slice(-19).map((r) => r.close);
    if (price !== null && todayIsTrading) closes.push(price);
    else if (s.length > closes.length) closes.unshift(s[s.length - 20].close);
    const ma20 = closes.length >= 10
      ? closes.reduce((a, b) => a + b, 0) / closes.length : null;
    // 近5日 OBV 方向（含今日盤中估算）
    let obv5 = 0;
    const tail = s.slice(-6);
    for (let i = 1; i < tail.length; i++) {
      const diff = tail[i].close - tail[i - 1].close;
      obv5 += diff > 0 ? tail[i].lots : diff < 0 ? -tail[i].lots : 0;
    }
    if (todayIsTrading && prevClose && price !== null) {
      const diff = price - prevClose;
      obv5 += diff > 0 ? todayLots : diff < 0 ? -todayLots : 0;
    }
    let score = 0;
    const factors = [];
    if (ma20 !== null) {
      const above = usePrice >= ma20;
      score += above ? 1 : -1;
      factors.push(above ? "站上20日線" : "跌破20日線");
    }
    if (weekChangePct !== null) {
      const wUp = weekChangePct >= 0;
      score += wUp ? 1 : -1;
      factors.push(`週${wUp ? "漲" : "跌"}${Math.abs(weekChangePct).toFixed(1)}%`);
    }
    const obvUp = obv5 >= 0;
    score += obvUp ? 1 : -1;
    factors.push(obvUp ? "OBV向上" : "OBV向下");
    const sh = SHARES[it.code];
    const row = {
      code: it.code, name: it.name, market: it.market,
      price: usePrice, changePct,
      thisWeekLots: Math.round(thisWeekLots),
      lastWeekLots: Math.round(lastWeekLots),
      multiple: +(thisWeekLots / lastWeekLots).toFixed(2),
      marketCapYi: sh ? Math.round((usePrice * sh[0]) / 1e8) : null,
      priceGroup: usePrice <= 300 ? "300元以下"
        : usePrice <= 800 ? "300-800元" : "800元以上",
      isFinancial: !!(sh && sh[1] === "17"),
      lowBase: false,
      weekChangePct,
      ma20: ma20 === null ? null : +ma20.toFixed(2),
      factors,
      trend: score > 0 ? "up" : "down",
    };
    (row.trend === "up" ? up : down).push(row);
  }
  up.sort((a, b) => b.multiple - a.multiple);
  down.sort((a, b) => b.multiple - a.multiple);
  const elapsedDays = thisWeekOfficialDays + (isWeekday && dataDate === todayS ? 1 : 0);
  return {
    updatedAt: new Date().toISOString(),
    dataDate, dataTime: latestTime,
    weekRange: `${thisMondayS}～${iso(addDays(monday, 4))}`,
    lastWeekRange: `${lastMondayS}～${lastFridayS}`,
    elapsedDays,
    universe: items.length, quoted,
    missing: items.length - quoted,
    misFailedBatches: mis.failed,
    baselineAsOf: days.length ? days[days.length - 1].date : null,
    stopped: mis.stopped,
    counts: { up: up.length, down: down.length },
    up, down,
    criteria: "潛力股條件：掃描全上市櫃普通股（ETF、存託憑證不列；金融股列入並標「金融」），" +
      "本週累積成交量大於上週總成交量 2.5 倍列入。本週量＝本週已收盤日官方量＋今日即時累積量（盤中估算，會隨盤中增加）；" +
      "上週量＝上週一至五官方量總和。趨勢向上/向下：現價 vs 20日均線、週漲跌（vs 上週五收盤）、近5日 OBV 方向三項多數決。" +
      "上週總量 800 張以下排除（低基期不列入），避免小量股倍數放大。" +
      (elapsedDays <= 2 ? "本週才過 " + elapsedDays + " 個交易日，週初樣本少，名單會快速變化。" : ""),
    source: "官方日量/收盤：證交所 MI_INDEX＋櫃買每日收盤行情；即時價量：證交所 MIS；" +
      "市值：現價×已發行普通股數（官方 OpenAPI " + (sharesData.as_of || "") + "）",
    note: "資料判讀，非買賣建議。",
  };
}

async function fetchPotential() {
  if (payloadCache.payload && Date.now() - payloadCache.at < 60000)
    return payloadCache.payload;
  if (payloadCache.payload) {
    if (!refreshing) {
      refreshing = buildPayload()
        .then((p) => { payloadCache = { at: Date.now(), payload: p }; })
        .catch(() => {})
        .finally(() => { refreshing = null; });
    }
    return payloadCache.payload;
  }
  const payload = await buildPayload();
  payloadCache = payload.quoted >= payload.universe * 0.8
    ? { at: Date.now(), payload }
    : { at: Date.now() - 45000, payload };
  return payload;
}

module.exports = { fetchPotential };
