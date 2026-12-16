// CK誌台股天書 — 首頁期貨資訊欄
// GET /api/futures — 資料層見 lib/futures.js（免註冊免金鑰，盤後資料誠實標示）
const { fetchFuturesInfo } = require("../lib/futures");
module.exports = async (req, res) => {
  try {
    const payload = await fetchFuturesInfo();
    // 資料不完整不讓 CDN 快取，下一次請求直接重抓；完整時 CDN 30 秒、後端 60 秒。
    res.setHeader("Cache-Control", payload.dataComplete
      ? "s-maxage=30, stale-while-revalidate=30"
      : "no-store");
    res.status(200).json(payload);
  } catch (e) {
    res.status(502).json({ error: "期貨資訊載入失敗：" + e.message });
  }
};
