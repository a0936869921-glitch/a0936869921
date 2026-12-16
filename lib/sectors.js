// CK誌台股天書 — 首頁族群資金流向資料層（2026-12-17 使用者核准）
// 只用免註冊、免金鑰來源：
//   產業別分類：證交所 OpenAPI 上市公司基本資料（t187ap03_L）＋
//               櫃買中心 OpenAPI 上櫃公司基本資料（mopsfin_t187ap03_O），
//               兩邊共用同一套兩碼產業別代碼。
//   盤中報價：證交所 MIS 批次（全市場普通股，403/429 立即停、不重試撞牆）。
//   昨日成交金額占比基準：證交所 STOCK_DAY_ALL＋櫃買每日收盤行情（官方最近收盤日）。
// 族群漲跌幅＝成分股漲跌幅以估算成交金額（現價×累積量）加權；
// 資金流入/流出排行以「成交金額占比變化（百分點，vs 官方最近收盤日）」為主、
// 族群漲跌幅為輔。缺漏如實標示，不造假。本檔案不包含任何金鑰。非投資建議。

const stocksData = require("../stocks.json");

const INDUSTRY_NAMES = {
  "01": "水泥工業", "02": "食品工業", "03": "塑膠工業", "04": "紡織纖維",
  "05": "電機機械", "06": "電器電纜", "08": "玻璃陶瓷", "09": "造紙工業",
  "10": "鋼鐵工業", "11": "橡膠工業", "12": "汽車工業", "14": "建材營造",
  "15": "航運業", "16": "觀光餐旅", "17": "金融保險業", "18": "貿易百貨",
  "19": "綜合", "20": "其他", "21": "化學工業", "22": "生技醫療業",
  "23": "油電燃氣業", "24": "半導體業", "25": "電腦及週邊設備業",
  "26": "光電業", "27": "通信網路業", "28": "電子零組件業", "29": "電子通路業",
  "30": "資訊服務業", "31": "其他電子業", "32": "文化創意業", "33": "農業科技業",
  "34": "電子商務", "35": "綠能環保", "36": "數位雲端", "37": "運動休閒",
  "38": "居家生活",
};


/* ---------- 題材分類（使用者 2026-12-17 指定：金融、半導體、記憶體、傳產之類） ----------
   每檔只歸一類、不重複計算：記憶體與 IC設計/ASIC 自半導體拆出，面板自光電拆出，
   PCB 自電子零組件拆出，AI伺服器/散熱與網通/低軌衛星、資安/軟體、重電/綠能為
   跨官方產業的題材清單（代表股），其餘依官方產業別歸入對應題材。非官方分類。 */
const THEME_OVERRIDES = {};
function themeList(theme, codes) { for (const c of codes) THEME_OVERRIDES[c] = theme; }
themeList("記憶體", ["2344","2408","8299","3260","2451","3006","5351","4967","8271","8088",
  "6770","2337","5289","6531","8150","8131","6239","4967","2349","3058","3226","2425"]);
themeList("IC設計/ASIC", ["2454","3034","3443","3661","3035","2379","4966","6415","3529",
  "6533","5269","4968","8016","6202","5471","3227","4919","3228","2379","6138","6435","6643","8054","4916"]);
themeList("AI伺服器/散熱", ["2317","2382","3231","6669","2356","2376","3017","3324","3653",
  "2421","2308","6282","6409","8996","2059","8210","6117","3693","3665","3533","3023","6290","2395","3706"]);
themeList("面板", ["2409","3481","6116","8069","3673","4960","3049","6176","3504","3481","4960"]);
themeList("PCB", ["2383","3037","8046","3189","2368","3044","4958","6269","2313","6274",
  "6213","8358","5469","4927","6153","8155","5439","3715","6672","2367","6141","2383"]);
themeList("網通/低軌衛星", ["2345","6285","5388","3596","3704","4906","3558","6442","3163",
  "4979","3450","3081","3363","3491","2314","4903","2485","3062","3234","6442"]);
themeList("資安/軟體", ["7765","6690","7823","7714","6214","2453","3029","2468","6112",
  "6752","5203","6590","6245","8272","2480","7819","6423","2471","6614","7767","6416"]);
themeList("重電/綠能", ["1513","1503","1519","1514","1609","1618","6477","6244","6443",
  "3576","3708","6806","9958","1605","1504","1529","8926","6874"]);
themeList("汽車零組件", ["1536","2231","1522","6605","1319","4551","2241","1568","2228","2239"]);
const INDUSTRY_THEME = {
  "01":"傳產","02":"傳產","03":"傳產","04":"傳產","05":"電機機械","06":"重電/綠能",
  "08":"傳產","09":"傳產","10":"傳產","11":"傳產","12":"汽車零組件","14":"建材營造",
  "15":"航運","16":"觀光餐旅","17":"金融","18":"傳產","19":"傳產","20":"傳產",
  "21":"傳產","22":"生技","23":"傳產","24":"半導體","25":"電腦及週邊","26":"光電",
  "27":"網通/低軌衛星","28":"電子零組件","29":"電子通路","30":"資安/軟體",
  "31":"其他電子","32":"文化創意","33":"傳產","34":"電子商務","35":"重電/綠能",
  "36":"資安/軟體","37":"運動休閒","38":"傳產",
};
function themeOf(code, ind) {
  return THEME_OVERRIDES[code] || INDUSTRY_THEME[ind] || INDUSTRY_NAMES[ind] || "其他";
}

function num(v) {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}
async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 8000);
  try {
    return await fetch(url, { ...(opts || {}), signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}
async function fetchJson(url, ms) {
  const resp = await fetchWithTimeout(url,
    { headers: { "User-Agent": "Mozilla/5.0" } }, ms);
  if (!resp.ok) {
    const e = new Error(`HTTP ${resp.status}`); e.status = resp.status; throw e;
  }
  return resp.json();
}

/* ---------- 產業別分類（官方 OpenAPI，快取 12 小時） ---------- */
let industryCache = { at: 0, map: null };
async function fetchIndustryMap() {
  if (industryCache.map && Date.now() - industryCache.at < 12 * 3600 * 1000)
    return industryCache.map;
  const map = new Map();
  const [listed, otc] = await Promise.allSettled([
    fetchJson("https://openapi.twse.com.tw/v1/opendata/t187ap03_L", 15000),
    fetchJson("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", 15000),
  ]);
  if (listed.status === "fulfilled" && Array.isArray(listed.value)) {
    for (const r of listed.value) {
      const code = String(r["公司代號"] || "").trim();
      const ind = String(r["產業別"] || "").trim().padStart(2, "0");
      if (/^\d{4}$/.test(code) && INDUSTRY_NAMES[ind]) map.set(code, ind);
    }
  }
  if (otc.status === "fulfilled" && Array.isArray(otc.value)) {
    for (const r of otc.value) {
      const code = String(r.SecuritiesCompanyCode || "").trim();
      const ind = String(r.SecuritiesIndustryCode || "").trim().padStart(2, "0");
      if (/^\d{4}$/.test(code) && INDUSTRY_NAMES[ind] && !map.has(code))
        map.set(code, ind);
    }
  }
  if (map.size < 500) throw new Error("產業別分類取得不足");
  industryCache = { at: Date.now(), map };
  return map;
}

/* ---------- 昨日成交金額（官方最近收盤日，快取 1 小時） ---------- */
let prevAmountCache = { at: 0, data: null };
async function fetchPrevAmounts() {
  if (prevAmountCache.data && Date.now() - prevAmountCache.at < 3600 * 1000)
    return prevAmountCache.data;
  const amounts = new Map();
  let date = "";
  try {
    const resp = await fetchWithTimeout(
      "https://www.twse.com.tw/exchangeReport/STOCK_DAY_ALL?response=open_data",
      { headers: { "User-Agent": "Mozilla/5.0" } }, 20000);
    if (resp.ok) {
      const text = await resp.text();
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length > 1) {
        const head = lines[0].split(",").map((s) => s.replace(/"/g, "").trim());
        const ci = head.indexOf("證券代號"), ai = head.indexOf("成交金額"),
              di = head.indexOf("日期");
        for (const line of lines.slice(1)) {
          const p = line.split(",").map((s) => s.replace(/"/g, "").trim());
          const code = p[ci], amt = num(p[ai]);
          if (/^\d{4}$/.test(code || "") && amt !== null) amounts.set(code, amt);
          if (!date && di >= 0 && p[di]) {
            const roc = p[di];
            date = `${+roc.slice(0, -4) + 1911}-${roc.slice(-4, -2)}-${roc.slice(-2)}`;
          }
        }
      }
    }
  } catch (e) { /* 基準缺漏時占比變化標無資料，不擋主流程 */ }
  try {
    const rows = await fetchJson(
      "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes", 20000);
    if (Array.isArray(rows)) {
      for (const r of rows) {
        const code = String(r.SecuritiesCompanyCode || "").trim();
        const amt = num(r.TradingAmount ?? r.TransactionAmount ?? r.Amount);
        if (/^\d{4}$/.test(code) && amt !== null && !amounts.has(code))
          amounts.set(code, amt);
      }
    }
  } catch (e) { /* 同上 */ }
  const data = amounts.size >= 500 ? { amounts, date } : null;
  if (data) prevAmountCache = { at: Date.now(), data };
  return data;
}

/* ---------- 全市場 MIS 報價（批次、錯峰、403/429 停） ---------- */
async function fetchMisAll(items) {
  const BATCH = 150, CONC = 10;
  const chunks = [];
  for (let i = 0; i < items.length; i += BATCH) chunks.push(items.slice(i, i + BATCH));
  const byCode = new Map();
  let stopped = null, failed = 0;
  for (let i = 0; i < chunks.length; i += CONC) {
    if (stopped) { failed += chunks.length - i; break; }
    const group = chunks.slice(i, i + CONC);
    const results = await Promise.allSettled(group.map(async (chunk, j) => {
      await sleep(j * 120 + Math.random() * 80);
      const exCh = chunk.map((x) => `${x.exchange}_${x.code}.tw`).join("|");
      const d = await fetchJson("https://mis.twse.com.tw/stock/api/getStockInfo.jsp" +
        `?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`, 9000);
      return Array.isArray(d.msgArray) ? d.msgArray : [];
    }));
    results.forEach((r) => {
      if (r.status === "fulfilled") {
        for (const m of r.value) if (m.c) byCode.set(m.c, m);
      } else {
        failed++;
        const st = r.reason && r.reason.status;
        if (st === 403 || st === 429) stopped = `http_${st}`;
      }
    });
  }
  return { byCode, failed, stopped };
}

function universe(industryMap) {
  const out = [];
  for (const [code, name, market] of stocksData.stocks || []) {
    if (!/^\d{4}$/.test(code) || code.startsWith("00")) continue; // 普通股，排除 ETF
    const ind = industryMap.get(code);
    if (!ind) continue;
    out.push({ code, name, market, ind, theme: themeOf(code, ind),
               exchange: market === "TPEx" ? "otc" : "tse" });
  }
  return out;
}

let payloadCache = { at: 0, payload: null };
let refreshing = null;

async function buildPayload() {
  const industryMap = await fetchIndustryMap();
  const items = universe(industryMap);
  const [mis, prev] = await Promise.all([
    fetchMisAll(items),
    fetchPrevAmounts().catch(() => null),
  ]);
  const sectors = new Map();
  let totalAmount = 0, quoted = 0, latestTime = "", dataDate = "";
  const rowsByInd = new Map();
  for (const it of items) {
    const m = mis.byCode.get(it.code);
    if (!m) continue;
    const price = num(m.z) ?? num(m.trade && m.trade.z) ?? num(m.y);
    const prevClose = num(m.y);
    const lots = num(m.v) || 0;
    if (price === null || !prevClose) continue;
    quoted++;
    if (m.t && m.t > latestTime) latestTime = m.t;
    if (m.d) dataDate = `${m.d.slice(0, 4)}-${m.d.slice(4, 6)}-${m.d.slice(6, 8)}`;
    const changePct = ((price - prevClose) / prevClose) * 100;
    const amount = price * lots * 1000; // 估算成交金額（元）
    totalAmount += amount;
    if (!rowsByInd.has(it.theme)) rowsByInd.set(it.theme, []);
    rowsByInd.get(it.theme).push({ code: it.code, name: it.name, price,
      changePct: +changePct.toFixed(2), lots, amount });
    let s = sectors.get(it.theme);
    if (!s) {
      s = { code: it.theme, name: it.theme, amount: 0,
            weightedChange: 0, adv: 0, dec: 0, flat: 0, count: 0 };
      sectors.set(it.theme, s);
    }
    s.amount += amount;
    s.weightedChange += changePct * amount;
    s.count++;
    if (changePct > 0.005) s.adv++; else if (changePct < -0.005) s.dec++;
    else s.flat++;
  }
  // 昨日占比基準
  const prevShare = new Map();
  if (prev) {
    let prevTotal = 0;
    const prevByInd = new Map();
    for (const it of items) {
      const amt = prev.amounts.get(it.code);
      if (amt === undefined) continue;
      prevTotal += amt;
      prevByInd.set(it.theme, (prevByInd.get(it.theme) || 0) + amt);
    }
    if (prevTotal > 0)
      for (const [ind, amt] of prevByInd) prevShare.set(ind, (amt / prevTotal) * 100);
  }
  const list = [...sectors.values()].map((s) => {
    const sharePct = totalAmount > 0 ? (s.amount / totalAmount) * 100 : 0;
    const prevPct = prevShare.has(s.code) ? prevShare.get(s.code) : null;
    const changePct = s.amount > 0 ? s.weightedChange / s.amount : 0;
    const constituents = (rowsByInd.get(s.code) || [])
      .sort((a, b) => b.amount - a.amount)
      .map((r) => ({ code: r.code, name: r.name, price: r.price,
                     changePct: r.changePct, lots: r.lots,
                     amountYi: +(r.amount / 1e8).toFixed(2) }));
    return {
      code: s.code, name: s.name,
      changePct: +changePct.toFixed(2),
      amountYi: +(s.amount / 1e8).toFixed(1),
      sharePct: +sharePct.toFixed(2),
      shareDeltaPp: prevPct === null ? null : +(sharePct - prevPct).toFixed(2),
      adv: s.adv, dec: s.dec, flat: s.flat, count: s.count,
      constituents,
    };
  });
  const flowKey = (s) => (s.shareDeltaPp === null ? s.changePct : s.shareDeltaPp * 2 + s.changePct * 0.2);
  const sorted = [...list].sort((a, b) => flowKey(b) - flowKey(a));
  const now = taipeiNow();
  const mins = now.getHours() * 60 + now.getMinutes();
  const intraday = now.getDay() >= 1 && now.getDay() <= 5 && mins >= 540 && mins <= 810;
  return {
    updatedAt: new Date().toISOString(),
    dataDate, dataTime: latestTime, intraday,
    marketStatus: intraday ? "盤中" : "非盤中（顯示最後資料）",
    totalAmountYi: +(totalAmount / 1e8).toFixed(1),
    quoted, universe: items.length,
    missing: items.length - quoted,
    stopped: mis.stopped,
    prevShareDate: prev ? prev.date : null,
    inflow: sorted.slice(0, 5),
    outflow: sorted.slice(-5).reverse(),
    sectors: list.sort((a, b) => b.sharePct - a.sharePct),
    criteria: "題材分類：記憶體、IC設計/ASIC自半導體拆出，面板自光電拆出，PCB自電子零組件拆出，AI伺服器/散熱、網通/低軌衛星、資安/軟體、重電/綠能為跨產業題材代表股清單，其餘依官方產業別；每檔只歸一類不重複計算，非官方分類。族群漲跌幅＝成分股以估算成交金額（現價×累積量）加權；" +
      "成分股全顯示，預設依成交金額大到小，可切換漲幅/成交量排序；資金流入/流出以成交金額占比變化（百分點，vs 官方最近收盤日" +
      (prev && prev.date ? ` ${prev.date}` : "") + "）為主、漲跌幅為輔排行。",
    source: "產業別：證交所/櫃買中心 OpenAPI；報價：證交所 MIS；" +
      "昨日成交金額：證交所 STOCK_DAY_ALL＋櫃買每日收盤行情（免註冊免金鑰）",
    note: "成交金額為現價×累積量估算；資料判讀，非買賣建議。",
  };
}

async function fetchSectorFlow() {
  const fresh = payloadCache.payload &&
    Date.now() - payloadCache.at < 60000;
  if (fresh) return payloadCache.payload;
  if (payloadCache.payload) {
    // 有舊資料先回，背景更新（stale-while-revalidate），不讓首頁空白等
    if (!refreshing) {
      refreshing = buildPayload()
        .then((p) => { payloadCache = { at: Date.now(), payload: p }; })
        .catch(() => {})
        .finally(() => { refreshing = null; });
    }
    return payloadCache.payload;
  }
  const payload = await buildPayload();
  // 覆蓋太差不長快取，下次重抓
  if (payload.quoted >= payload.universe * 0.8)
    payloadCache = { at: Date.now(), payload };
  else
    payloadCache = { at: Date.now() - 45000, payload };
  return payload;
}

module.exports = { fetchSectorFlow };
