// CK誌台股天書 — 首頁指數列（加權／上櫃／台指近全）
// GET /api/indices — 資料來源見 lib/indices.js（免註冊免金鑰，台指近全為盤後非即時）
const { fetchIndexQuotes } = require("../lib/indices");

let cache = { at: 0, payload: null };
module.exports = async (req, res) => {
  try {
    if (cache.payload && Date.now() - cache.at < 25000) {
      res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
      res.status(200).json(cache.payload);
      return;
    }
    const payload = await fetchIndexQuotes();
    cache = { at: Date.now(), payload };
    res.setHeader("Cache-Control", "s-maxage=25, stale-while-revalidate=30");
    res.status(200).json(payload);
  } catch (e) {
    res.status(502).json({ error: "指數載入失敗：" + e.message });
  }
};
