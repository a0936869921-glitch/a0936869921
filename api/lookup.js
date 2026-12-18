// CK誌台股天書 — 個股查詢（Vercel serverless function）
// GET /api/lookup?code=2330
// 資料來源只用免註冊、免金鑰來源：證交所 MIS 為主，Yahoo Finance 為備援。
// 本檔案不包含任何金鑰/token。
// 注意：最新一筆張數是取樣，兩次更新之間的大單可能漏掉；
// 13:30 收盤集合競價的成交量是集合撮合量，不是單筆，不列為大單。
// Yahoo 備援沒有最新一筆張數（lastLots 為 null），總量口徑與 MIS 略有差異。

const THRESHOLD_LOTS = 300;
const { isIndexCode, fetchIndexQuote } = require("../lib/indices");
const CACHE_MS = 12000; // 短快取保護證交所/Yahoo 額度

// 已知在 MIS 是 tse_ 前綴、但市場分類屬上櫃
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);

const cache = new Map(); // code -> { at, payload }

// 市場別對照（stocks.json 官方產業別清單）：上櫃股先試 otc_，
// 避免先等上市 tse_ 卡住才輪到上櫃（8472 納維康逾時主因）。
let MARKET_BY_CODE = {};
let NAME_BY_CODE = {};
try {
  for (const [c, n, m] of require("../stocks.json").stocks || []) { MARKET_BY_CODE[c] = m; NAME_BY_CODE[c] = n; }
} catch (_) { MARKET_BY_CODE = {}; NAME_BY_CODE = {}; }

// 每個來源都有硬逾時：MIS 卡住不能拖到前端 15 秒逾時，
// 要留時間給 Yahoo 備援（MIS 4s + 另一市場 2.5s + Yahoo 3.5s + 2.5s < 15s）。
async function fetchT(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

function marketStatus() {
  const now = taipeiNow();
  const mins = now.getHours() * 60 + now.getMinutes();
  const intraday =
    now.getDay() >= 1 && now.getDay() <= 5 && mins >= 9 * 60 && mins <= 13 * 60 + 30;
  return { intraday, marketStatus: intraday ? "盤中" : "非盤中（顯示最後資料）" };
}

function withChange(price, prevClose) {
  const change =
    price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
  const changePct =
    change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
  return { change, changePct };
}

async function fetchMis(exchange, code, ms) {
  const exCh = `${exchange}_${code}.tw`;
  const url =
    "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
    `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
  const resp = await fetchT(url, ms || 4000);
  if (!resp.ok) throw new Error(`MIS HTTP ${resp.status}`);
  const data = await resp.json();
  const msgs = Array.isArray(data.msgArray) ? data.msgArray : [];
  const m = msgs.find((x) => x && x.c === code);
  if (!m || !m.n) return null;
  const price = num(m.z) ?? num(m.trade && m.trade.z);
  if (price === null && num(m.y) === null) return null;
  return m;
}

function fromMis(code, exchange, m) {
  const price = num(m.z) ?? num(m.trade && m.trade.z);
  const prevClose = num(m.y);
  const time = m.t || (m.trade && m.trade.t) || "";
  const isCloseAuction = time === "13:30:00" || time === "13:30";
  const lastLots =
    m.trade && m.trade.v !== undefined && m.trade.v !== null
      ? Math.trunc(num(m.trade.v) ?? 0)
      : null;
  return {
    code,
    name: m.n || "",
    market: TSE_OVERRIDE.has(code) ? "TPEx" : exchange === "tse" ? "TWSE" : "TPEx",
    exchange,
    date: m.d || "",
    time,
    price,
    prevClose,
    ...withChange(price, prevClose),
    open: num(m.o),
    high: num(m.h),
    low: num(m.l),
    totalLots: m.v !== undefined && m.v !== null ? Math.trunc(num(m.v) ?? 0) : null,
    lastLots,
    isCloseAuction,
    isLarge: !isCloseAuction && lastLots !== null && lastLots >= THRESHOLD_LOTS,
    source: "twse-mis",
    sourceLabel: "證交所 MIS",
  };
}

async function fetchYahoo(code, marketHint) {
  const order = marketHint === "TPEx"
    ? [["TWO", "TPEx"], ["TW", "TWSE"]]
    : [["TW", "TWSE"], ["TWO", "TPEx"]];
  for (const [suffix, market] of order) {
    try {
      const url =
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.${suffix}` +
        "?interval=1m&range=1d";
      const resp = await fetchT(url, suffix === order[0][0] ? 3500 : 2500);
      if (!resp.ok) continue;
      const data = await resp.json();
      const result = data && data.chart && data.chart.result && data.chart.result[0];
      const meta = result && result.meta;
      if (!meta || num(meta.regularMarketPrice) === null) continue;
      const price = num(meta.regularMarketPrice);
      const prevClose = num(meta.previousClose) ?? num(meta.chartPreviousClose);
      const quote =
        result.indicators && result.indicators.quote && result.indicators.quote[0];
      const firstNum = (arr) =>
        Array.isArray(arr) ? (arr.map(num).find((n) => n !== null) ?? null) : null;
      const when = meta.regularMarketTime
        ? new Date(meta.regularMarketTime * 1000)
        : null;
      const date = when
        ? when
            .toLocaleDateString("zh-TW", {
              timeZone: "Asia/Taipei",
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
            })
            .replace(/\//g, "")
        : "";
      const time = when
        ? when.toLocaleTimeString("en-GB", { timeZone: "Asia/Taipei", hour12: false })
        : "";
      const volumeShares = num(meta.regularMarketVolume);
      return {
        code,
        name: meta.shortName || meta.longName || "",
        market: TSE_OVERRIDE.has(code) ? "TPEx" : market,
        exchange: suffix === "TW" ? "tse" : "otc",
        date,
        time,
        price,
        prevClose,
        ...withChange(price, prevClose),
        open: firstNum(quote && quote.open),
        high: num(meta.regularMarketDayHigh),
        low: num(meta.regularMarketDayLow),
        totalLots: volumeShares !== null ? Math.round(volumeShares / 1000) : null,
        lastLots: null, // Yahoo 沒有最新一筆張數
        isCloseAuction: false,
        isLarge: false,
        source: "yahoo",
        sourceLabel: "Yahoo Finance（備援）",
      };
    } catch (_) {
      /* 試下一個後綴 */
    }
  }
  return null;
}

module.exports = async (req, res) => {
  try {
    const raw =
      (req.query && req.query.code) ||
      new URL(req.url, "http://localhost").searchParams.get("code") ||
      "";
    const code = String(raw).trim().toUpperCase();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) {
      res.status(400).json({
        error: "代號格式不正確，請輸入 4 到 6 碼英數字代號（例：2330、0050、00631L）。",
      });
      return;
    }

    if (isIndexCode(code)) {
      const all = await fetchIndexQuote(code);
      if (!all.quote) {
        res.status(502).json({ error: `${code} 指數資料未取得，請稍後再試。` });
        return;
      }
      res.setHeader("Cache-Control", "s-maxage=12, stale-while-revalidate=30");
      res.status(200).json({
        updatedAt: all.updatedAt, thresholdLots: THRESHOLD_LOTS,
        intraday: all.intraday, marketStatus: all.marketStatus,
        quote: all.quote, note: all.note,
      });
      return;
    }
    const fresh = String((req.query && req.query.fresh) || "") === "1";
    const hit = cache.get(code);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) {
      res.setHeader("Cache-Control", "s-maxage=12, stale-while-revalidate=30");
      const cachedPayload = NAME_BY_CODE[code] && hit.payload.quote
        ? { ...hit.payload, quote: { ...hit.payload.quote, name: NAME_BY_CODE[code] } }
        : hit.payload;
      res.status(200).json(cachedPayload);
      return;
    }

    let quote = null;
    let misError = "";
    // 依市場別先試正確前綴（上櫃先 otc_、上市先 tse_），每步有逾時，
    // MIS 全失敗再 Yahoo 備援，總時間控制在前端 15 秒逾時之內。
    const marketHint = MARKET_BY_CODE[code];
    const exchanges = marketHint === "TPEx" ? ["otc", "tse"] : ["tse", "otc"];
    for (const [i, exchange] of exchanges.entries()) {
      try {
        const m = await fetchMis(exchange, code, i === 0 ? 4000 : 2500);
        if (m) {
          quote = fromMis(code, exchange, m);
          break;
        }
      } catch (err) {
        misError = String(err && err.message ? err.message : err);
      }
    }
    if (!quote || quote.price === null) {
      // MIS 有回但無成交價（冷門股 z="-"）也走 Yahoo 備援拿價格
      const y = await fetchYahoo(code, marketHint);
      if (y && (y.price !== null || !quote)) quote = y;
    }
    if (quote && NAME_BY_CODE[code]) quote = { ...quote, name: NAME_BY_CODE[code] };
    if (!quote && hit) {
      // 全來源失敗但有舊快取：回舊資料標示，不讓前端整塊失敗
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ ...hit.payload, stale: true,
        quote: hit.payload.quote && NAME_BY_CODE[code]
          ? { ...hit.payload.quote, name: NAME_BY_CODE[code] } : hit.payload.quote,
        note: "即時來源暫時抓不到，顯示上次報價（" +
          new Date(hit.at).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }) +
          "），30 秒後自動更新。非投資建議。" });
      return;
    }
    if (!quote) {
      res.status(404).json({
        error: `查無代號 ${code} 的資料，請確認代號是否正確（上市/上櫃/ETF 皆可查）。` +
          (misError ? `（證交所查詢異常：${misError}）` : ""),
      });
      return;
    }

    const payload = {
      updatedAt: new Date().toISOString(),
      thresholdLots: THRESHOLD_LOTS,
      ...marketStatus(),
      quote,
      note:
        quote.source === "yahoo"
          ? "證交所 MIS 抓不到，改用 Yahoo Finance 備援（免金鑰）：沒有最新一筆張數，總量口徑與證交所略有差異，價格可能略延遲。非投資建議。"
          : "資料來源：證交所 MIS 即時行情（免金鑰）。最新一筆取樣，兩次更新之間的大單可能漏掉；13:30 收盤集合競價不列為大單。非投資建議。",
    };
    cache.set(code, { at: Date.now(), payload });
    res.setHeader("Cache-Control", fresh ? "no-store" : "s-maxage=12, stale-while-revalidate=30");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
