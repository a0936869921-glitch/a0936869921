// CK誌台股天書 — OBV / 布林候選股盤中即時報價（Vercel serverless function）
// 候選股 = indicators.json 三份盤後篩選清單（OBV 上升 / 布林下緣 / 布林上緣）去重。
// 資料來源：證交所 MIS 即時行情（免金鑰）。本檔案不包含任何金鑰。
// 單檔抓不到資料時標示 available:false，不讓整支 API 失敗。

const indicators = require("../indicators.json");

// 已知在 MIS 是 tse_ 前綴（即使分類上屬上櫃熱門）
const TSE_OVERRIDE = new Set(["6446", "6515", "6805"]);

function candidates() {
  const byCode = new Map();
  for (const key of ["obv_uptrend", "bollinger_lower", "bollinger_upper"]) {
    for (const r of indicators[key] || []) {
      if (!byCode.has(r.code)) byCode.set(r.code, r);
    }
  }
  return [...byCode.values()].map((r) => ({
    code: r.code,
    name: r.name,
    market: r.market,
    exchange: TSE_OVERRIDE.has(r.code) ? "tse" : r.market === "TPEx" ? "otc" : "tse",
  }));
}

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

async function fetchMis(items) {
  const exCh = items.map((i) => `${i.exchange}_${i.code}.tw`).join("|");
  const url =
    "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
    `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
  const resp = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!resp.ok) throw new Error(`MIS HTTP ${resp.status}`);
  const data = await resp.json();
  return Array.isArray(data.msgArray) ? data.msgArray : [];
}

function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

module.exports = async (req, res) => {
  try {
    const list = candidates();
    const chunks = [];
    for (let i = 0; i < list.length; i += 80) chunks.push(list.slice(i, i + 80));
    const byCode = new Map();
    const results = await Promise.allSettled(chunks.map(fetchMis));
    for (const r of results) {
      if (r.status === "fulfilled") {
        for (const m of r.value) if (m.c) byCode.set(m.c, m);
      }
    }
    // 抓不到的換另一種前綴再試一次（容錯，不整支失敗）
    const missing = list.filter((i) => {
      const m = byCode.get(i.code);
      return !m || (num(m.z) === null && num(m.trade && m.trade.z) === null);
    });
    if (missing.length) {
      try {
        const retry = missing.map((i) => ({
          ...i,
          exchange: i.exchange === "tse" ? "otc" : "tse",
        }));
        const msgs = await fetchMis(retry);
        for (const m of msgs) {
          if (m.c && (num(m.z) !== null || num(m.trade && m.trade.z) !== null)) {
            byCode.set(m.c, m);
          }
        }
      } catch (_) {
        /* 容錯：保留 missing 標示 */
      }
    }

    const quotes = list.map((i) => {
      const m = byCode.get(i.code) || {};
      const price = num(m.z) ?? num(m.trade && m.trade.z);
      const prevClose = num(m.y);
      const change =
        price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
      const changePct =
        change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
      const totalLots = Math.trunc(num(m.v) ?? 0);
      // 盤中 OBV 估算方向：sign(即時價 - 昨收) x 今日累積量（正式 OBV 以收盤為準）
      const obvDirection =
        change === null || change === 0 ? 0 : change > 0 ? 1 : -1;
      return {
        code: i.code,
        name: m.n || i.name,
        market: i.market,
        exchange: i.exchange,
        date: m.d || "",
        time: m.t || (m.trade && m.trade.t) || "",
        price,
        prevClose,
        change,
        changePct,
        totalLots,
        lastLots: Math.trunc(num(m.trade && m.trade.v) ?? 0),
        obvDirection,
        obvEstimateLots: obvDirection * totalLots,
        available: price !== null,
      };
    });

    const now = taipeiNow();
    const mins = now.getHours() * 60 + now.getMinutes();
    const intraday =
      now.getDay() >= 1 && now.getDay() <= 5 && mins >= 9 * 60 && mins <= 13 * 60 + 30;
    const available = quotes.filter((q) => q.available);

    res.setHeader("Cache-Control", "s-maxage=15, stale-while-revalidate=30");
    res.status(200).json({
      updatedAt: new Date().toISOString(),
      indicatorsAsOf: indicators.as_of,
      intraday,
      marketStatus: intraday ? "盤中" : "非盤中（顯示最後資料）",
      count: quotes.length,
      availableCount: available.length,
      missingCount: quotes.length - available.length,
      quotes,
      note: "即時價為證交所 MIS 行情；布林軌道沿用盤後篩選日的 upper/lower 固定軌道，即時 %B 以即時價代入。今日量能方向為盤中 OBV 估算（sign(即時價-昨收) x 今日累積量），開盤初期量小參考性低，正式 OBV 以收盤為準。非投資建議。",
    });
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
