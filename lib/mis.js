// CK誌台股天書 — 共用 MIS 全市場批次抓取（2026-12-17 穩定化）
// 診斷：150 檔大批次 × 10 並行在盤中 MIS 降級時整批逾時/502，
// 只有最後 33 檔小批次成功（潛力股 quoted 33/1,983），小請求（指數）正常。
// 對策：50 檔小批次、並行降到 3、錯峰、失敗批次拆 25 檔退避重試一次、
// 整體 deadline 內完成；403/429 立即停、不重試撞牆。免註冊免金鑰。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchMisChunk(chunk, timeoutMs) {
  const exCh = chunk.map((x) => `${x.exchange}_${x.code}.tw`).join("|");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(
      "https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
        `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`,
      { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal });
    if (!resp.ok) {
      const e = new Error(`MIS HTTP ${resp.status}`);
      e.status = resp.status;
      throw e;
    }
    const d = await resp.json();
    return Array.isArray(d.msgArray) ? d.msgArray : [];
  } finally { clearTimeout(timer); }
}

// items: [{code, exchange}]，呼叫端決定順序（優先序/交錯），deadline 後未抓的計入 skipped。
async function fetchMisAll(items, opts) {
  const o = opts || {};
  const BATCH = o.batch || 50;
  const CONC = o.concurrency || 3;
  const TIMEOUT = o.timeoutMs || 7000;
  const deadline = Date.now() + (o.deadlineMs || 20000);
  const chunks = [];
  for (let i = 0; i < items.length; i += BATCH) chunks.push(items.slice(i, i + BATCH));
  const byCode = new Map();
  let stopped = null, failed = 0, skipped = 0, attempted = 0;

  async function runGroup(group, timeoutMs) {
    const retry = [];
    const results = await Promise.allSettled(group.map(async (chunk, j) => {
      await sleep(j * 180 + Math.random() * 120); // 錯峰，避免同時轟 MIS
      return fetchMisChunk(chunk, timeoutMs);
    }));
    results.forEach((r, j) => {
      if (r.status === "fulfilled") {
        for (const m of r.value) if (m.c) byCode.set(m.c, m);
      } else {
        const st = r.reason && r.reason.status;
        if (st === 403 || st === 429) stopped = `http_${st}`;
        else retry.push(group[j]);
      }
    });
    return retry;
  }

  for (let i = 0; i < chunks.length; i += CONC) {
    if (stopped) { skipped += chunks.length - i; break; }
    if (Date.now() > deadline) { skipped += chunks.length - i; break; }
    const group = chunks.slice(i, i + CONC);
    attempted += group.length;
    const retry = await runGroup(group, TIMEOUT);
    if (retry.length && !stopped && Date.now() < deadline) {
      // 失敗批次拆半（25 檔）退避後低並行重試一次；小批次成功率明顯較高
      await sleep(800);
      const halves = [];
      for (const chunk of retry)
        for (let k = 0; k < chunk.length; k += 25) halves.push(chunk.slice(k, k + 25));
      for (let k = 0; k < halves.length; k += 2) {
        if (stopped || Date.now() > deadline) { failed += halves.length - k; break; }
        const still = await runGroup(halves.slice(k, k + 2), 6000);
        failed += still.length;
      }
    } else {
      failed += retry.length;
    }
  }
  return { byCode, failed, skipped, stopped, attempted, batch: BATCH, concurrency: CONC };
}

module.exports = { fetchMisAll, sleep };
