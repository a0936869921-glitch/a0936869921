// CK誌台股天書 — 全市場即時價量全抓取（2026-12-17 使用者要求全抓到，換方式實測）
// 實測結論（2026-12-17 盤中）：
//   MIS 全市場批次在降級時整批被切斷（線上僅 333/1,983），小請求正常。
//   Yahoo chart 逐檔可全抓但 1,983 檔約 86 秒，太慢。
//   Yahoo quote 批次（v7，需先取 crumb，免註冊免金鑰）：200 檔/批、
//   10 批並行約 2 秒抓 1,980/1,983，缺的 3 檔是已轉上市但清單標上櫃，
//   換 .TW 後綴重試後 1,983/1,983 全到（含今日累積量）。
// 策略：Yahoo 批次全抓打底（可能略延遲，時間如實標示）＋ MIS 小批次
// 並行覆蓋較新的成交價；403/429 立即停該來源不硬撞。
// 共用 45 秒快取，潛力股/族群同實例不重複抓。缺漏如實回報，不造假。
const { fetchMisAll } = require("./mis");

const num = (v) => {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 8000);
  try { return await fetch(url, { ...(opts || {}), signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

/* ---------- Yahoo crumb（快取 30 分鐘） ---------- */
let crumbCache = { at: 0, cookie: "", crumb: "" };
async function getCrumb(force) {
  if (!force && crumbCache.crumb && Date.now() - crumbCache.at < 30 * 60 * 1000)
    return crumbCache;
  const r1 = await fetchWithTimeout("https://fc.yahoo.com",
    { headers: { "User-Agent": "Mozilla/5.0" } }, 8000);
  const cookie = (r1.headers.getSetCookie ? r1.headers.getSetCookie() : [])
    .map((c) => c.split(";")[0]).join("; ");
  const r2 = await fetchWithTimeout(
    "https://query1.finance.yahoo.com/v1/test/getcrumb",
    { headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie } }, 8000);
  if (!r2.ok) { const e = new Error(`crumb HTTP ${r2.status}`); e.status = r2.status; throw e; }
  const crumb = (await r2.text()).trim();
  if (!crumb || crumb.length > 64) throw new Error("crumb 異常");
  crumbCache = { at: Date.now(), cookie, crumb };
  return crumbCache;
}

async function yahooQuoteBatch(symbols, auth, hostIdx) {
  const host = hostIdx % 2 ? "query2" : "query1";
  const resp = await fetchWithTimeout(
    `https://${host}.finance.yahoo.com/v7/finance/quote?symbols=` +
    `${encodeURIComponent(symbols.join(","))}&crumb=${encodeURIComponent(auth.crumb)}`,
    { headers: { "User-Agent": "Mozilla/5.0", Cookie: auth.cookie } }, 10000);
  if (!resp.ok) { const e = new Error(`Yahoo HTTP ${resp.status}`); e.status = resp.status; throw e; }
  const d = await resp.json();
  return (d.quoteResponse && d.quoteResponse.result) || [];
}

function yahooRow(q) {
  const price = num(q.regularMarketPrice);
  if (price === null) return null;
  const when = q.regularMarketTime ? new Date(q.regularMarketTime * 1000) : null;
  const vol = num(q.regularMarketVolume);
  return {
    price,
    prevClose: num(q.regularMarketPreviousClose),
    lots: vol !== null ? Math.round(vol / 1000) : null,
    date: when ? when.toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" }) : "",
    time: when ? when.toLocaleTimeString("en-GB",
      { timeZone: "Asia/Taipei", hour12: false }) : "",
    source: "yahoo",
  };
}

// items: [{code, exchange}] -> Map code -> row；缺漏換後綴重試一次
async function fetchYahooAll(items) {
  const out = new Map();
  let stopped = null, failedBatches = 0;
  let auth;
  try { auth = await getCrumb(false); }
  catch (e) { return { byCode: out, stopped: `crumb_${e.status || "err"}`, failedBatches: 0 }; }
  const suffix = (it, flip) =>
    (it.exchange === "otc") !== !!flip ? ".TWO" : ".TW";
  async function run(list, flip) {
    const batches = [];
    for (let i = 0; i < list.length; i += 200) batches.push(list.slice(i, i + 200));
    for (let i = 0; i < batches.length; i += 5) {
      if (stopped) break;
      const group = batches.slice(i, i + 5);
      const results = await Promise.allSettled(group.map((b, j) =>
        yahooQuoteBatch(b.map((it) => it.code + suffix(it, flip)), auth, j)));
      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === "fulfilled") {
          for (const q of r.value) {
            const code = String(q.symbol || "").split(".")[0];
            const row = yahooRow(q);
            if (code && row && !out.has(code)) out.set(code, row);
          }
        } else {
          failedBatches++;
          const st = r.reason && r.reason.status;
          if (st === 403 || st === 429) stopped = `yahoo_http_${st}`;
          else if (st === 401 && !flip) {
            // crumb 過期：刷新一次重跑本批
            try {
              auth = await getCrumb(true);
              const rows = await yahooQuoteBatch(
                group[j].map((it) => it.code + suffix(it, flip)), auth, j);
              for (const q of rows) {
                const code = String(q.symbol || "").split(".")[0];
                const row = yahooRow(q);
                if (code && row && !out.has(code)) out.set(code, row);
              }
            } catch (e2) {
              if (e2.status === 403 || e2.status === 429) stopped = `yahoo_http_${e2.status}`;
            }
          }
        }
      }
      if (i + 5 < batches.length) await sleep(120);
    }
  }
  await run(items, false);
  const missing = items.filter((it) => !out.has(it.code));
  if (missing.length && !stopped) await run(missing, true); // 轉板股換後綴
  return { byCode: out, stopped, failedBatches };
}


// Yahoo spark 批次（20 檔/批）：價格較 quote 新（quote 約延遲 20 分），
// 但冷門股可能無近根缺漏；只覆蓋價格/時間，量與昨收用 quote。
async function fetchSparkPrices(items) {
  const out = new Map();
  let stopped = null;
  const batches = [];
  for (let i = 0; i < items.length; i += 20) batches.push(items.slice(i, i + 20));
  for (let i = 0; i < batches.length; i += 10) {
    if (stopped) break;
    const group = batches.slice(i, i + 10);
    const results = await Promise.allSettled(group.map(async (b, j) => {
      const syms = b.map((it) => it.code + (it.exchange === "otc" ? ".TWO" : ".TW")).join(",");
      const resp = await fetchWithTimeout(
        `https://query${j % 2 + 1}.finance.yahoo.com/v8/finance/spark?symbols=` +
        `${encodeURIComponent(syms)}&range=1d&interval=5m`,
        { headers: { "User-Agent": "Mozilla/5.0" } }, 8000);
      if (!resp.ok) { const e = new Error(`spark HTTP ${resp.status}`); e.status = resp.status; throw e; }
      return resp.json();
    }));
    for (const r of results) {
      if (r.status === "fulfilled") {
        for (const [sym, v] of Object.entries(r.value || {})) {
          const closes = (v.close || []).filter((c) => c !== null);
          if (!closes.length) continue;
          const ts = (v.timestamp || []).filter((t) => t);
          const when = ts.length ? new Date(ts[ts.length - 1] * 1000) : null;
          out.set(sym.split(".")[0], {
            price: closes[closes.length - 1],
            date: when ? when.toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" }) : "",
            time: when ? when.toLocaleTimeString("en-GB",
              { timeZone: "Asia/Taipei", hour12: false }) : "",
          });
        }
      } else if (r.reason && (r.reason.status === 403 || r.reason.status === 429))
        stopped = `spark_http_${r.reason.status}`;
    }
  }
  return { byCode: out, stopped };
}

/* ---------- 共用快取＋MIS 覆蓋 ---------- */
let quoteCache = { at: 0, byCode: new Map(), stats: null };
let inflight = null;

async function fetchAllQuotes(items, opts) {
  const covered = items.filter((it) => quoteCache.byCode.has(it.code)).length;
  if (!(opts && opts.force) && Date.now() - quoteCache.at < 45000 && covered >= items.length * 0.95)
    return { byCode: quoteCache.byCode, ...quoteCache.stats, cached: true };
  if (inflight) return inflight;
  inflight = (async () => {
    const [yahoo, spark, mis] = await Promise.all([
      fetchYahooAll(items).catch((e) => ({ byCode: new Map(), stopped: "yahoo_err", failedBatches: 0 })),
      fetchSparkPrices(items).catch(() => ({ byCode: new Map(), stopped: null })),
      fetchMisAll(items, { batch: 50, concurrency: 3, timeoutMs: 5000, deadlineMs: 9000 })
        .catch(() => ({ byCode: new Map(), failed: 0, skipped: 0, stopped: null })),
    ]);
    const byCode = new Map(yahoo.byCode);
    let sparkQuoted = 0;
    for (const [code, sp] of spark.byCode) {
      const prev = byCode.get(code);
      if (prev && sp.date >= prev.date) {
        byCode.set(code, { ...prev, price: sp.price, date: sp.date || prev.date,
          time: sp.time || prev.time, source: "yahoo" });
        sparkQuoted++;
      } else if (!prev) {
        byCode.set(code, { price: sp.price, prevClose: null, lots: null,
          date: sp.date, time: sp.time, source: "yahoo" });
        sparkQuoted++;
      }
    }
    let misQuoted = 0;
    for (const [code, m] of mis.byCode) {
      const price = num(m.z) ?? num(m.trade && m.trade.z);
      if (price === null || !m.d) continue;
      const date = `${m.d.slice(0, 4)}-${m.d.slice(4, 6)}-${m.d.slice(6, 8)}`;
      const prev = byCode.get(code);
      // MIS 只在日期不舊於 Yahoo 時覆蓋（較即時）；量取較大者避免倒退
      if (!prev || date >= prev.date) {
        byCode.set(code, {
          price,
          prevClose: num(m.y) ?? (prev && prev.prevClose),
          lots: Math.max(num(m.v) || 0, (prev && prev.lots) || 0) || null,
          date, time: m.t || (prev && prev.time) || "",
          source: "mis",
        });
        misQuoted++;
      }
    }
    const stats = {
      yahooQuoted: yahoo.byCode.size,
      sparkQuoted,
      misQuoted,
      yahooStopped: yahoo.stopped, misStopped: mis.stopped,
      misFailedBatches: mis.failed, misSkippedBatches: mis.skipped,
    };
    if (byCode.size >= items.length * 0.5)
      quoteCache = { at: Date.now(), byCode, stats };
    return { byCode, ...stats, cached: false };
  })().finally(() => { inflight = null; });
  return inflight;
}

module.exports = { fetchAllQuotes, fetchYahooAll };
