// CK誌台股天書 — 首頁期貨資訊欄＋明日趨勢判讀
// 免註冊免金鑰：期交所官方下載（期貨每日行情/三大法人/選擇權P/C比，盤後公布）
// 美股/台積電ADR：Yahoo Finance（免金鑰，可能延遲，標時間）
// 期交所即時行情端點被擋：台指期顯示最後完成時段（日盤/夜盤），非即時、誠實標示。
const { fetchTxfRows, fetchMisIndices, taipeiNow, num, pad } = require("./indices");

const fmtDate = (d) => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
async function postTaifex(path, obj) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch("https://www.taifex.com.tw/cht/3/" + path, {
      method: "POST", signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(obj).toString(),
    });
    if (!r.ok) throw new Error("TAIFEX HTTP " + r.status);
    return new TextDecoder("big5").decode(await r.arrayBuffer());
  } finally { clearTimeout(timer); }
}
function csvRows(text) {
  return text.split(/\r?\n/).slice(1).map((l) => l.split(","))
    .filter((p) => /^\d{4}\/\d{2}\/\d{2}$/.test((p[0] || "").trim()));
}
/* 三大法人臺股期貨未平倉多空淨額（盤後公布） */
async function fetchInstitutional(start, end) {
  const text = await postTaifex("futContractsDateDown", {
    queryStartDate: fmtDate(start), queryEndDate: fmtDate(end), commodity_id: "TX",
  });
  const byDate = new Map();
  for (const p of csvRows(text)) {
    const date = p[0].trim().replace(/\//g, "-");
    if ((p[1] || "").trim() !== "臺股期貨") continue;
    const who = (p[2] || "").trim();
    const netOi = num(p[13]); // 多空未平倉口數淨額
    if (!who || netOi === null) continue;
    if (!byDate.has(date)) byDate.set(date, {});
    byDate.get(date)[who] = netOi;
  }
  const dates = [...byDate.keys()].sort();
  if (!dates.length) return null;
  const last = dates[dates.length - 1];
  const prev = dates.length > 1 ? dates[dates.length - 2] : null;
  const cur = byDate.get(last), old = prev ? byDate.get(prev) : {};
  const total = Object.values(cur).reduce((a, b) => a + b, 0);
  const prevTotal = prev ? Object.values(old).reduce((a, b) => a + b, 0) : null;
  return {
    date: last, prevDate: prev,
    foreign: cur["外資"] ?? cur["外資及陸資"] ?? null,
    trust: cur["投信"] ?? null, dealer: cur["自營商"] ?? null,
    totalNetOi: total,
    totalChange: prevTotal !== null ? total - prevTotal : null,
    foreignChange: prev && cur["外資及陸資"] !== undefined && old["外資及陸資"] !== undefined
      ? cur["外資及陸資"] - old["外資及陸資"] : null,
  };
}
/* 選擇權 Put/Call 比（盤後公布） */
async function fetchPcRatio(start, end) {
  const text = await postTaifex("pcRatioDown", {
    queryStartDate: fmtDate(start), queryEndDate: fmtDate(end),
  });
  const rows = csvRows(text);
  if (!rows.length) return null;
  const p = rows[0]; // 期交所回傳日期由新到舊
  return {
    date: p[0].trim().replace(/\//g, "-"),
    volumeRatioPct: num(p[3]), openInterestRatioPct: num(p[6]),
  };
}
/* 美股/台積電ADR（Yahoo，可能延遲） */
async function fetchYahooQuote(symbol, label) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(
      "https://query1.finance.yahoo.com/v8/finance/chart/" +
      encodeURIComponent(symbol) + "?interval=1d&range=5d",
      { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!r.ok) throw new Error("Yahoo HTTP " + r.status);
    const d = await r.json();
    const res = d && d.chart && d.chart.result && d.chart.result[0];
    if (!res) return null;
    const closes = (res.indicators.quote[0].close || []).filter((v) => v !== null);
    const price = res.meta.regularMarketPrice ?? closes[closes.length - 1];
    const prev = closes.length > 1 ? closes[closes.length - 2] : res.meta.chartPreviousClose;
    if (!price || !prev) return null;
    return {
      symbol, label, price: +price.toFixed(2),
      changePct: +(((price - prev) / prev) * 100).toFixed(2),
      time: res.meta.regularMarketTime
        ? new Date(res.meta.regularMarketTime * 1000)
            .toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false })
        : "",
    };
  } finally { clearTimeout(timer); }
}
/* 結算日：契約月份第三個星期三 */
function settlementDate(monthStr) {
  const y = Number(monthStr.slice(0, 4)), m = Number(monthStr.slice(4, 6));
  if (!y || !m) return null;
  let wed = 0;
  for (let d = 1; d <= 31; d++) {
    const dt = new Date(y, m - 1, d);
    if (dt.getMonth() !== m - 1) break;
    if (dt.getDay() === 3 && ++wed === 3)
      return `${y}-${pad(m)}-${pad(d)}`;
  }
  return null;
}
function sessionState(now) {
  const day = now.getDay(), mins = now.getHours() * 60 + now.getMinutes();
  if (day >= 1 && day <= 5 && mins >= 525 && mins <= 825) return "日盤交易中";
  if ((day >= 1 && day <= 5 && mins >= 900) || (day >= 2 && day <= 6 && mins <= 300))
    return "夜盤交易中";
  return "非交易時段";
}

let cache = { at: 0, payload: null };
const CACHE_TTL_MS = 60 * 1000; // 後端快取 60 秒（原 10 分鐘太舊，2026-12-17 修正）
async function fetchFuturesInfo() {
  if (cache.payload && Date.now() - cache.at < CACHE_TTL_MS) return cache.payload;
  const now = taipeiNow();
  const start = new Date(now.getTime() - 14 * 86400000);
  const [rows, mis, inst, pcr, tsm, spx, ixic, sox] = await Promise.all([
    fetchTxfRows(start, now).catch(() => []),
    fetchMisIndices().catch(() => ({})),
    fetchInstitutional(new Date(now.getTime() - 15 * 86400000), new Date(now.getTime() - 86400000)).catch(() => null),
    fetchPcRatio(start, now).catch(() => null),
    fetchYahooQuote("TSM", "台積電ADR").catch(() => null),
    fetchYahooQuote("^GSPC", "S&P500").catch(() => null),
    fetchYahooQuote("^IXIC", "那斯達克").catch(() => null),
    fetchYahooQuote("^SOX", "費半").catch(() => null),
  ]);
  // 近月：最近一般時段量最大契約
  const daily = rows.filter((r) => r.session === "一般");
  const lastDailyDate = daily.length ? daily[daily.length - 1].date : null;
  const near = daily.filter((r) => r.date === lastDailyDate)
    .sort((a, b) => (b.volumeLots || 0) - (a.volumeLots || 0))[0] || null;
  const nearMonth = near ? near.month.replace(/\s/g, "") : null;
  const cand = rows.filter((r) => !nearMonth || r.month.replace(/\s/g, "") === nearMonth)
    .sort((a, b) => a.date.localeCompare(b.date) ||
      (a.session === "一般" ? 1 : 0) - (b.session === "一般" ? 1 : 0));
  const last = cand[cand.length - 1] || null;
  const settle = nearMonth ? settlementDate(nearMonth) : null;
  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const daysLeft = settle
    ? Math.round((Date.parse(settle) - Date.parse(todayStr)) / 86400000) : null;
  const taiex = mis.TAIEX && mis.TAIEX.price !== null ? mis.TAIEX : null;
  const basis = last && taiex ? +(last.close - taiex.price).toFixed(2) : null;
  const fut = last ? {
    available: true, month: nearMonth, date: last.date,
    sessionLabel: last.session === "盤後" ? "夜盤（盤後時段）" : "日盤（一般時段）",
    price: last.close, change: last.change, changePct: last.changePct,
    open: last.open, high: last.high, low: last.low,
    volumeLots: last.volumeLots,
    openInterest: near ? near.openInterest : null,
    openInterestDate: lastDailyDate,
    settlementDate: settle, settlementDaysLeft: daysLeft,
    taiexPrice: taiex ? taiex.price : null, taiexDate: taiex ? taiex.date : null,
    basis, basisLabel: basis === null ? null : basis > 0 ? "正價差" : basis < 0 ? "逆價差" : "平價",
  } : { available: false };

  /* 明日趨勢判讀：夜盤漲跌/期現價差/法人多空變化/美股ADR 加權打分 */
  const factors = [];
  let score = 0;
  const add = (label, pts, detail) => { score += pts; factors.push({ label, pts, detail }); };
  if (last && last.changePct !== null) {
    const p = last.changePct >= 0.5 ? 2 : last.changePct > 0.1 ? 1
      : last.changePct <= -0.5 ? -2 : last.changePct < -0.1 ? -1 : 0;
    add("台指期" + (last.session === "盤後" ? "夜盤" : "日盤"), p,
      `${last.date} ${fut.sessionLabel} ${last.changePct > 0 ? "+" : ""}${last.changePct}%`);
  }
  if (basis !== null) {
    const p = basis >= 50 ? 1 : basis <= -50 ? -1 : 0;
    add("期現價差", p, `${fut.basisLabel} ${basis > 0 ? "+" : ""}${basis} 點`);
  }
  if (inst && inst.totalChange !== null) {
    const p = inst.totalChange >= 3000 ? 1 : inst.totalChange <= -3000 ? -1 : 0;
    add("三大法人期貨多空變化", p,
      `${inst.date} 淨額 ${inst.totalNetOi.toLocaleString()} 口，較前日 ${inst.totalChange > 0 ? "+" : ""}${inst.totalChange.toLocaleString()} 口`);
  }
  if (!inst) add("三大法人期貨多空變化", 0, "資料未取得，未計入判讀");
  const us = [tsm, spx, ixic, sox].filter(Boolean);
  if (us.length) {
    const avg = us.reduce((a, q) => a + q.changePct, 0) / us.length;
    const p = avg >= 0.5 ? 2 : avg > 0.1 ? 1 : avg <= -0.5 ? -2 : avg < -0.1 ? -1 : 0;
    add("美股/台積電ADR", p,
      us.map((q) => `${q.label} ${q.changePct > 0 ? "+" : ""}${q.changePct}%`).join("、"));
  }
  const verdict = score >= 2 ? "偏多" : score <= -2 ? "偏空" : "中性";
  // 資料完整才快取：任一來源缺漏（期貨/法人/Put-Call/美股ADR）就不寫快取，
  // 下一次請求自動重抓，避免缺資料被快取住整整一段時間。
  const dataComplete = Boolean(fut.available && inst && pcr && us.length === 4);
  const payload = {
    updatedAt: new Date().toISOString(),
    dataComplete,
    cacheTtlSeconds: CACHE_TTL_MS / 1000,
    sessionState: sessionState(now),
    futures: fut, institutional: inst, pcRatio: pcr,
    usQuotes: us,
    outlook: { verdict, score, factors,
      note: "綜合夜盤、期現價差、法人多空與美股/ADR 的資料判讀，非保證、非買賣建議；期貨與法人為盤後資料，美股可能延遲。" },
    note: "台指期/法人/Put-Call比：期交所官方盤後資料（非即時，顯示最後完成時段，進行中夜盤未含）；美股/ADR：Yahoo（可能延遲）。",
  };
  if (dataComplete) cache = { at: Date.now(), payload };
  else cache = { at: 0, payload: null };
  return payload;
}
module.exports = { fetchFuturesInfo };
