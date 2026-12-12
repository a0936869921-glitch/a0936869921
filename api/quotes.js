// 台股大單監控 — 證交所 MIS 即時報價代理（Vercel serverless function）
// 資料來源：證交所 MIS（免金鑰）。本檔案不包含任何金鑰。
// 注意：這是「最新一筆」取樣，兩次更新之間的大單可能漏掉；
// 13:30 收盤集合競價的成交量是集合撮合量，不是單筆，不列為大單。

const THRESHOLD_LOTS = 300;

// 與 large_order_scan.py 相同的 55 檔監控清單（tse=上市、otc=上櫃）
const WATCHLIST = [
  // 權值 / AI / 半導體 / 傳產金融
  ["tse", "2330"], ["tse", "2317"], ["tse", "2454"], ["tse", "2308"],
  ["tse", "2382"], ["tse", "3231"], ["tse", "3037"], ["tse", "3443"],
  ["tse", "3034"], ["tse", "3035"], ["tse", "3017"], ["tse", "2345"],
  ["tse", "3711"], ["tse", "2383"], ["tse", "3008"], ["tse", "3661"],
  ["tse", "6669"], ["tse", "2357"], ["tse", "2376"], ["tse", "2408"],
  ["tse", "2409"], ["tse", "2603"], ["tse", "2609"], ["tse", "2618"],
  ["tse", "1301"], ["tse", "1303"], ["tse", "2002"], ["tse", "1101"],
  ["tse", "1326"], ["tse", "2412"], ["tse", "2881"], ["tse", "2882"],
  ["tse", "2886"], ["tse", "2891"], ["tse", "2892"], ["tse", "2883"],
  // ETF / 正反向
  ["tse", "0050"], ["tse", "0056"], ["tse", "00878"], ["tse", "00919"],
  ["tse", "00631L"], ["tse", "00632R"], ["tse", "00685L"], ["tse", "00940"],
  ["tse", "00929"], ["tse", "00981A"], ["tse", "00406A"],
  // 上櫃熱門
  ["otc", "8299"], ["tse", "6446"], ["tse", "6515"], ["otc", "6223"],
  ["otc", "5274"], ["otc", "3081"], ["tse", "6805"], ["otc", "3491"],
];

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

module.exports = async (req, res) => {
  try {
    const exCh = WATCHLIST.map(([ex, code]) => `${ex}_${code}.tw`).join("|");
    const url =
      "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
      `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
    const resp = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!resp.ok) throw new Error(`MIS HTTP ${resp.status}`);
    const data = await resp.json();
    const msgs = Array.isArray(data.msgArray) ? data.msgArray : [];
    const byCode = new Map(msgs.map((m) => [m.c, m]));

    const quotes = WATCHLIST.map(([ex, code]) => {
      const m = byCode.get(code) || {};
      const price = num(m.z) ?? num(m.trade && m.trade.z);
      const prevClose = num(m.y);
      const change =
        price !== null && prevClose !== null ? +(price - prevClose).toFixed(2) : null;
      const changePct =
        change !== null && prevClose ? +((change / prevClose) * 100).toFixed(2) : null;
      const lastLots = Math.trunc(num(m.trade && m.trade.v) ?? 0);
      const time = m.t || (m.trade && m.trade.t) || "";
      const isCloseAuction = time === "13:30:00" || time === "13:30";
      return {
        code,
        name: m.n || "",
        exchange: ex,
        date: m.d || "",
        time,
        price,
        prevClose,
        change,
        changePct,
        totalLots: Math.trunc(num(m.v) ?? 0),
        lastLots,
        isCloseAuction,
        isLarge: !isCloseAuction && lastLots >= THRESHOLD_LOTS,
      };
    });

    res.setHeader("Cache-Control", "s-maxage=15, stale-while-revalidate=30");
    res.status(200).json({
      updatedAt: new Date().toISOString(),
      thresholdLots: THRESHOLD_LOTS,
      count: quotes.length,
      largeCount: quotes.filter((q) => q.isLarge).length,
      quotes,
      note: "資料來源：證交所 MIS 即時行情。最新一筆取樣，兩次更新之間的大單可能漏掉；13:30 收盤集合競價不列為大單。非投資建議。",
    });
  } catch (err) {
    res.status(502).json({ error: String(err && err.message ? err.message : err) });
  }
};
