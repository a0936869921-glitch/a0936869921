// CK誌台股天書 — 首頁期貨資訊欄
// GET /api/futures — 資料層見 lib/futures.js（免註冊免金鑰，盤後資料誠實標示）
const { fetchFuturesInfo } = require("../lib/futures");
module.exports = async (req, res) => {
  try {
    const payload = await fetchFuturesInfo();
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    res.status(200).json(payload);
  } catch (e) {
    res.status(502).json({ error: "期貨資訊載入失敗：" + e.message });
  }
};
