// CK誌台股天書 — 首頁族群資金流向
// GET /api/sectors — 資料層見 lib/sectors.js（免註冊免金鑰，缺漏誠實標示）
const { fetchSectorFlow } = require("../lib/sectors");
module.exports = async (req, res) => {
  try {
    const payload = await fetchSectorFlow();
    const complete = payload.quoted >= payload.universe * 0.8 && !payload.stopped;
    res.setHeader("Cache-Control", complete
      ? "s-maxage=30, stale-while-revalidate=60"
      : "no-store");
    res.status(200).json(payload);
  } catch (e) {
    res.status(502).json({ error: "族群資金流向載入失敗：" + e.message });
  }
};
module.exports.config = { maxDuration: 60 };
