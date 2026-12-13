# 台股監控資料來源（2026-12-12 建立）

使用者限制：**只用免註冊、免 API key 的來源**（富果 Fugle 除外，
金鑰未存好前不啟用）。需要註冊/token 或券商帳戶的來源一律排除，
不要求使用者註冊、不索取任何帳密/憑證。不爬需要登入或禁止抓取的網站。

## 主來源

### 證交所 MIS 即時行情（盤中）
- 端點：`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=...&json=1&delay=0`
- 用途：大單監控 55 檔（最新一筆張數、總量、價格）、
  量能爆增 1,983 檔今日累積量。80 檔一批，免金鑰。
- 額度/限制：無公開額度，抓太兇可能被限流/封鎖（403/429）。
  目前每 5 分鐘一輪、量能爆增約 25 批，負載輕。
  cron 第 10 點額度留意會監看 missing/failed 並在異常時通知、放慢。
- 注意：6446 藥華藥、6515 穎崴、6805 富世達在 MIS 用 `tse_` 前綴。
  MIS 總量（張）與每日收盤成交股數口徑不同（後者較大），
  跨來源比較總量時要小心，script 已處理來源切換不算 delta。

### 證交所 / 櫃買中心每日收盤（盤後基準與篩選）
- 上市：`https://www.twse.com.tw/exchangeReport/STOCK_DAY_ALL?response=open_data`
- 上櫃：`https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes`
- 用途：量能爆增昨日量基準（每日抓一次快取）、OBV/布林篩選
  （另用 MI_INDEX / dailyQuotes 歷史批次）。
- 額度/限制：官方開放資料、免金鑰；盤中抓到的是前一交易日收盤。

## 備援來源（免註冊、免金鑰）

### Yahoo Finance chart API（盤中備援，2026-12-12 接上）
- 端點：`https://query1.finance.yahoo.com/v8/finance/chart/{code}.TW|.TWO?interval=1m&range=1d`
- 後綴：上市 `.TW`、上櫃 `.TWO`；6446/6515/6805 實測 `.TW`
  （與 MIS `tse_` 一致，`.TWO` 回 404）。
- 切換條件：
  - 大單監控：MIS 缺漏的股票自動用 Yahoo 補（55 檔全補，上限 55 次/輪）。
  - 量能爆增：只補 MIS 缺漏且昨日量 ≥200 張（才可能命中）的股票，
    依昨日量大到小優先，單輪上限 200 次請求、4 路並行；
    超過上限的計入 `fallback.skipped_over_cap`，該輪不補。
  - MIS 正常時完全不打 Yahoo（2026-12-12 週六實跑驗證 fallback 未觸發）。
- 限制：
  - **沒有最新一筆成交張數**：大單備援只能用「5 分鐘總量增加 ≥300 張」
    分支，命中標示 `source=yahoo`，通知時須註明此限制。
  - 總量用 `meta.regularMarketVolume`（股換算張），口徑接近每日收盤
    成交股數、與 MIS 總量不同；來源切換的那一輪不算 delta，避免假暴增。
  - 非官方介面，可能被限流（429）或改版；只在 MIS 缺漏時才打，
    並限制請求數/並行，避免打爆。價格為近即時，可能略有延遲。
- 實測（2026-12-12，12/11 收盤資料）：2330.TW 價 2010（=收盤）、
  8299.TWO 價 1540（=收盤）；強制 fallback 測試 55/55 檔成功。

### 官方歷史日資料端點（盤後備援 / 交叉驗證，2026-12-12 接上）
- 上市：證交所 `STOCK_DAY?response=json&date=YYYYMM01&stockNo={code}`
  （個股某月各日成交資訊）
- 上櫃：櫃買中心 `www/zh-tw/afterTrading/tradingStock?code={code}&date=YYYY/MM/01&response=json`
  （個股日成交資訊，量單位為張）
- 用途：OBV/布林篩選的歷史日價量備援、量能基準交叉驗證。
  逐檔逐月請求，適合候選股子集；全市場歷史仍以每日批次端點為主。
- 實作：`finmind_backup.py` 的 `fetch_twse_daily` / `fetch_tpex_daily`。
- 實測：2330、6446 量與收盤與基準完全一致；8299、5274 量為張單位
  四捨五入（差 <1 張），收盤一致。

### FinMind 日資料（免 token 交叉驗證，非關鍵路徑）
- 端點：`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id={code}&start_date=...&end_date=...`
- 2026-12-12 實測**免註冊、免 token** 可抓日收盤價/量
  （2330、8299、6446、5274、2317 均成功），且量/收盤與官方基準
  完全一致，故保留為交叉驗證來源（`finmind_backup.py`，不讀任何 token）。
- 限制：免 token 額度較低（官方未在免 token 情境保證額度），
  只適合逐檔小量查詢，不進盤中關鍵路徑、不掃全市場。
  **若 FinMind 之後改為必須註冊/token 才能用，應停用本來源，
  不要求使用者註冊**（依使用者免註冊限制）。

## 排除的來源（依使用者限制，不啟用）

- **富果 Fugle**：金鑰未存入安全區前不啟用（使用者已另行處理中）；
  不使用任何曾出現在聊天室/截圖的金鑰。
- **券商 API（元大 SPARK、永豐 Shioaji、富邦 Neo 等）**：需要券商
  帳戶、簽署風險預告書與憑證，且含下單權限；使用者要求免註冊來源，
  故排除。不向使用者索取任何券商帳密/憑證。
- **需要註冊/token 的資料服務**（含 FinMind 付費/註冊方案、TEJ 等）：
  排除，不要求使用者註冊。
- **需登入或明確禁止抓取的網站爬蟲**：不使用。

## 輸出標示

- 兩個 scan 的輸出 JSON 含 `source_counts`（mis/yahoo 各幾檔）、
  `fallback`（是否啟用、原因、attempted/succeeded/failed/skipped_over_cap）、
  每筆 hit 的 `source` 欄位，可看出資料來源與備援使用情形。
- 測試模式：`--force-yahoo-test`（量能爆增可加 `--test-limit=N`）
  模擬 MIS 全缺漏走 Yahoo 路徑，只印結果、不寫 state/output。
