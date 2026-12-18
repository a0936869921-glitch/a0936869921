// CK誌台股天書 — K線資料（Vercel serverless function）
// GET /api/kline?code=2330&period=d|w|m|1|5|15|30|60
// 日/週/月：證交所/櫃買官方歷史日資料（近18個月）聚合，抓不到改 Yahoo 日K備援。
// 分鐘線：Yahoo Finance chart（免註冊免金鑰），可能延遲，標示來源。
// 本檔案不包含任何金鑰/token。僅供資料判定參考，非投資建議。

const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);
const { isIndexCode, INDEX_DEFS, fetchIndexDaily, fetchIndexMinute, fetchIndexQuote } = require("../lib/indices");
const MONTHS = 13;
const cache = new Map();
const MINUTE = {
  "1": { interval: "1m", range: "5d", label: "1分" },
  "5": { interval: "5m", range: "1mo", label: "5分" },
  "15": { interval: "15m", range: "1mo", label: "15分" },
  "30": { interval: "30m", range: "1mo", label: "30分" },
  "60": { interval: "60m", range: "6mo", label: "60分" },
};
const PERIOD_LABEL = { d: "日線", w: "週線", m: "月線" };
let STOCK_MARKET = null;
let STOCK_NAME = null;
function stockIndexMaps() {
  if (!STOCK_MARKET) {
    STOCK_MARKET = new Map(); STOCK_NAME = new Map();
    try {
      for (const [c, n, m] of require("../stocks.json").stocks) { STOCK_MARKET.set(c, m); STOCK_NAME.set(c, n); }
    } catch (e) { /* 無索引時走探測 */ }
  }
}
function stockMarket(code) { stockIndexMaps(); return STOCK_MARKET.get(code) || null; }
function stockName(code) { stockIndexMaps(); return STOCK_NAME.get(code) || ""; }

function num(v) {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, "").replace(/\+/g, ""));
  return Number.isFinite(n) ? n : null;
}
const pad = (x) => String(x).padStart(2, "0");
function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}
function rocToIso(s) {
  const m = String(s || "").match(/^(\d+)\/(\d{2})\/(\d{2})$/);
  return m ? `${Number(m[1]) + 1911}-${m[2]}-${m[3]}` : null;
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
async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally { clearTimeout(timer); }
}
async function fetchTwseMonth(code, y, m) {
  const d = await fetchJson(
    "https://www.twse.com.tw/exchangeReport/STOCK_DAY" +
    `?response=json&date=${y}${pad(m)}01&stockNo=${encodeURIComponent(code)}`);
  if (!d || !Array.isArray(d.data)) return [];
  return d.data.map((r) => ({
    date: rocToIso(r[0]),
    volumeLots: num(r[1]) !== null ? Math.round(num(r[1]) / 1000) : null,
    open: num(r[3]), high: num(r[4]), low: num(r[5]), close: num(r[6]),
  })).filter((c) => c.date && c.close !== null);
}
async function fetchTpexMonth(code, y, m) {
  const d = await fetchJson(
    "https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock" +
    `?code=${encodeURIComponent(code)}&date=${y}/${pad(m)}/01&id=&response=json`);
  const rows = d && d.tables && d.tables[0] && d.tables[0].data;
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({
    date: rocToIso(r[0]), volumeLots: num(r[1]),
    open: num(r[3]), high: num(r[4]), low: num(r[5]), close: num(r[6]),
  })).filter((c) => c.date && c.close !== null);
}
async function fetchOfficialDaily(code) {
  const months = monthList(MONTHS);
  const known = stockMarket(code);
  /* 櫃買官方端點盤中單月回應5秒以上、逐月抓會逾時缺月（實測18秒僅138根）；
     上櫃日線直接用 Yahoo 日K備援（標示來源），上市維持官方。 */
  if (known === "TPEx" && !TSE_OVERRIDE.has(code)) return null;
  const all = [["TWSE", fetchTwseMonth], ["TPEx", fetchTpexMonth]];
  const markets = known
    ? all.filter(([m]) => m === known).concat(all.filter(([m]) => m !== known))
    : all;
  for (const [market, fn] of markets) {
    /* 分批平行（每批6個月）避免官方端點盤中被打爆逾時；已知市場只抓正確那邊 */
    const parts = [];
    for (let i = 0; i < months.length; i += 6) {
      const batch = months.slice(i, i + 6);
      parts.push(...await Promise.all(batch.map(({ y, m }) => fn(code, y, m).catch(() => []))));
      if (known && market === known && i === 0 && !parts.flat().length) break;
    }
    const candles = parts.flat();
    if (candles.length >= 30) return { candles, market };
    if (known && market === known && candles.length) return { candles, market };
  }
  return null;
}
function yahooSuffixes(code) {
  if (TSE_OVERRIDE.has(code)) return [["TW", "TPEx"]];
  return stockMarket(code) === "TPEx"
    ? [["TWO", "TPEx"], ["TW", "TWSE"]]
    : [["TW", "TWSE"], ["TWO", "TPEx"]];
}
async function fetchYahoo(code, interval, range) {
  for (const [suffix, market] of yahooSuffixes(code)) {
    try {
      const d = await fetchJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.${suffix}` +
        `?interval=${interval}&range=${range}`);
      const result = d && d.chart && d.chart.result && d.chart.result[0];
      if (!result || !Array.isArray(result.timestamp)) continue;
      const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
      if (!q) continue;
      const candles = result.timestamp.map((ts, i) => {
        const dt = new Date(ts * 1000);
        const datePart = dt.toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" });
        const timePart = dt.toLocaleTimeString("en-GB", {
          timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hour12: false,
        });
        return {
          date: interval === "1d" ? datePart : `${datePart} ${timePart}`,
          open: num(q.open && q.open[i]), high: num(q.high && q.high[i]),
          low: num(q.low && q.low[i]), close: num(q.close && q.close[i]),
          volumeLots: num(q.volume && q.volume[i]) !== null
            ? Math.round(num(q.volume[i]) / 1000) : null,
        };
      }).filter((c) => c.close !== null && c.open !== null);
      if (candles.length >= 10) return { candles, market };
    } catch (e) { /* 試下一個後綴 */ }
  }
  return null;
}
async function fetchMisQuote(code) {
  for (const exchange of ["tse", "otc"]) {
    try {
      const d = await fetchJson(
        "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
        `?ex_ch=${exchange}_${encodeURIComponent(code)}.tw&json=1&delay=0`);
      const m = (d.msgArray || []).find((x) => x && x.c === code);
      if (!m || !m.n) continue;
      const price = num(m.z) ?? num(m.trade && m.trade.z);
      if (price === null) continue;
      return {
        name: m.n,
        date: m.d ? `${m.d.slice(0, 4)}-${m.d.slice(4, 6)}-${m.d.slice(6, 8)}` : null,
        price, open: num(m.o), high: num(m.h), low: num(m.l),
        volumeLots: m.v !== undefined && m.v !== null ? Math.trunc(num(m.v) ?? 0) : null,
      };
    } catch (e) { /* 試另一個前綴 */ }
  }
  return null;
}
function aggregate(candles, period) {
  if (period === "d") return candles;
  const buckets = new Map();
  for (const c of candles) {
    let key;
    if (period === "m") key = c.date.slice(0, 7);
    else {
      const [yy, mm, dd] = c.date.split("-").map(Number);
      const d = new Date(Date.UTC(yy, mm - 1, dd));
      const dow = (d.getUTCDay() + 6) % 7; // 週一=0
      const monday = new Date(d.getTime() - dow * 86400000);
      key = monday.toISOString().slice(0, 10);
    }
    const b = buckets.get(key);
    if (!b) {
      buckets.set(key, { ...c, startDate: c.date });
    } else {
      b.high = Math.max(b.high ?? c.high ?? c.close, c.high ?? c.close);
      b.low = Math.min(b.low ?? c.low ?? c.close, c.low ?? c.close);
      b.close = c.close;
      b.date = c.date;
      b.volumeLots = (b.volumeLots || 0) + (c.volumeLots || 0);
    }
  }
  return [...buckets.values()];
}

module.exports = async (req, res) => {
  try {
    const code = String((req.query && req.query.code) || "").trim().toUpperCase();
    const period = String((req.query && req.query.period) || "d").trim().toLowerCase();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) {
      res.status(400).json({ error: "代號格式錯誤，請輸入 4–6 碼代號。" });
      return;
    }
    if (!PERIOD_LABEL[period] && !MINUTE[period]) {
      res.status(400).json({ error: "週期錯誤，請用 d/w/m/1/5/15/30/60。" });
      return;
    }
    const isMinute = !!MINUTE[period];
    const ttl = isMinute ? 60 * 1000 : 10 * 60 * 1000;
    const key = code + ":" + period;
    const fresh = String((req.query && req.query.fresh) || "") === "1";
    const hit = cache.get(key);
    if (!fresh && hit && Date.now() - hit.at < ttl) {
      res.status(200).json(stockName(code) ? { ...hit.payload, name: stockName(code) } : hit.payload);
      return;
    }

    const now = taipeiNow();
    const mins = now.getHours() * 60 + now.getMinutes();
    const intraday = now.getDay() >= 1 && now.getDay() <= 5 && mins >= 540 && mins <= 810;
    let candles, market, source, sourceLabel, name = "", estimated = false;
    let volumeUnit = "張";

    if (isIndexCode(code)) {
      name = INDEX_DEFS[code].name;
      market = INDEX_DEFS[code].market;
      if (isMinute) {
        const got = await fetchIndexMinute(code, period).catch(() => null);
        if (!got) {
          res.status(502).json({ error: `${name} ${MINUTE[period].label}線無免註冊免金鑰來源，該週期無資料，請改看日線。` });
          return;
        }
        candles = got.candles; source = "yahoo"; sourceLabel = got.sourceLabel;
        volumeUnit = got.volumeUnit; estimated = intraday;
      } else {
        const baseKey = code + ":dailybase";
        const baseHit = cache.get(baseKey);
        let got;
        if (!fresh && baseHit && Date.now() - baseHit.at < 10 * 60 * 1000) got = baseHit.got;
        else {
          got = await fetchIndexDaily(code).catch(() => null);
          if (got) cache.set(baseKey, { at: Date.now(), got });
        }
        if (!got) {
          res.status(502).json({ error: `${name} 歷史資料未取得，請稍後再試。` });
          return;
        }
        source = "official"; sourceLabel = got.sourceLabel; volumeUnit = got.volumeUnit;
        const byDate = new Map(got.candles.map((c) => [c.date, { ...c }]));
        candles = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
        // 加權/上櫃盤中即時價納入當日估算；台指近全為盤後資料不混入
        if (code !== "TXFUT") {
          const all = await fetchIndexQuote(code).catch(() => null);
          const q = all && all.quote;
          if (q && q.price !== null && q.date) {
            const lastDate = candles[candles.length - 1].date;
            if (q.date > lastDate) {
              candles.push({ date: q.date, open: q.open ?? q.price,
                high: q.high ?? q.price, low: q.low ?? q.price,
                close: q.price, volumeLots: null });
              estimated = intraday;
            } else if (q.date === lastDate && intraday) {
              const c = candles[candles.length - 1];
              c.close = q.price;
              c.high = Math.max(c.high ?? q.price, q.high ?? q.price);
              c.low = Math.min(c.low ?? q.price, q.low ?? q.price);
              estimated = true;
            }
          }
        }
        candles = aggregate(candles, period);
        if (period !== "d") sourceLabel += `，${PERIOD_LABEL[period]}由日線聚合`;
      }
      const payload = {
        code, name: stockName(code) || name, market, period,
        periodLabel: isMinute ? MINUTE[period].label + "線" : PERIOD_LABEL[period],
        source, sourceLabel, intraday, estimated, volumeUnit,
        statusLabel: code === "TXFUT" ? "期交所盤後資料（非即時）"
          : estimated ? "盤中估算（最後一根含即時價）" : "以最後收盤為準",
        asOf: candles.length ? candles[candles.length - 1].date : null,
        candles,
        disclaimer: "技術指標為落後指標，僅供資料判定參考，非投資建議、不保證獲利。",
        updatedAt: new Date().toISOString(),
      };
      cache.set(key, { at: Date.now(), payload });
      res.setHeader("Cache-Control", fresh ? "no-store" :
        isMinute ? "public, s-maxage=60, stale-while-revalidate=120"
                 : "public, s-maxage=600, stale-while-revalidate=600");
      res.status(200).json(payload);
      return;
    }

    if (isMinute) {
      const cfg = MINUTE[period];
      const [got, quote] = await Promise.all([
        fetchYahoo(code, cfg.interval, cfg.range).catch(() => null),
        fetchMisQuote(code).catch(() => null)]);
      if (!got) {
        res.status(502).json({ error: `${code} ${cfg.label}線載入失敗（Yahoo 無資料），請稍後再試或改看日線。` });
        return;
      }
      candles = got.candles.slice(-900);
      market = got.market;
      source = "yahoo";
      sourceLabel = `Yahoo Finance ${cfg.label}線（可能延遲）`;
      estimated = intraday;
      if (quote) name = stockName(code) || quote.name;
    } else {
      /* 日線基準跨 d/w/m 共用快取（10分鐘），切週期不用重抓18個月官方資料；
         盤中即時報價與官方歷史平行抓，縮短點開等待 */
      const baseKey = code + ":dailybase";
      const baseHit = cache.get(baseKey);
      const quotePromise = fetchMisQuote(code).catch(() => null);
      let got, baseSource;
      if (!fresh && baseHit && Date.now() - baseHit.at < 10 * 60 * 1000) {
        got = baseHit.got; baseSource = baseHit.source;
      } else {
        got = await fetchOfficialDaily(code).catch(() => null);
        baseSource = "official";
        if (!got) {
          got = await fetchYahoo(code, "1d", "2y").catch(() => null);
          baseSource = "yahoo";
        }
        if (got) cache.set(baseKey, { at: Date.now(), got, source: baseSource });
      }
      source = baseSource;
      sourceLabel = baseSource === "official" ? "證交所／櫃買官方歷史日資料" : "Yahoo Finance 日K（備援）";
      if (!got) {
        res.status(404).json({ error: `找不到 ${code} 的歷史資料，請確認代號。` });
        return;
      }
      market = got.market;
      const byDate = new Map(got.candles.map((c) => [c.date, { ...c }]));
      candles = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
      const quote = await quotePromise;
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
      candles = aggregate(candles, period);
      if (period !== "d") sourceLabel += `，${PERIOD_LABEL[period]}由日線聚合`;
    }

    const payload = {
      code, name: stockName(code) || name, market, period,
      periodLabel: isMinute ? MINUTE[period].label + "線" : PERIOD_LABEL[period],
      source, sourceLabel, intraday, estimated,
      statusLabel: estimated ? "盤中估算（最後一根含即時價）" : "以最後收盤為準",
      asOf: candles.length ? candles[candles.length - 1].date : null,
      candles,
      disclaimer: "技術指標為落後指標，僅供資料判定參考，非投資建議、不保證獲利。",
      updatedAt: new Date().toISOString(),
    };
    cache.set(key, { at: Date.now(), payload });
    res.setHeader("Cache-Control", fresh ? "no-store" :
      isMinute ? "public, s-maxage=60, stale-while-revalidate=120"
               : "public, s-maxage=600, stale-while-revalidate=600");
    res.status(200).json(payload);
  } catch (e) {
    res.status(500).json({ error: "K線載入失敗：" + e.message });
  }
};
module.exports._aggregate = aggregate;
