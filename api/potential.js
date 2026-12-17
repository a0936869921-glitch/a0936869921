// CK誌台股天書 — 首頁潛力股（週量大於上週 2.5 倍，趨勢向上/向下）
// GET /api/potential — 資料層見 lib/potential.js（免註冊免金鑰，缺漏誠實標示）
const { fetchPotential } = require("../lib/potential");
module.exports = async (req, res) => {
  try {
    const payload = await fetchPotential();
    const complete = payload.quoted >= payload.universe * 0.8 && !payload.stopped;
    res.setHeader("Cache-Control", complete
      ? "s-maxage=30, stale-while-revalidate=60"
      : "no-store");
    res.status(200).json(payload);
  } catch (e) {
    res.status(502).json({ error: "潛力股載入失敗：" + e.message });
  }
};
module.exports.config = { maxDuration: 60 };
