# CK誌台股天書

台股盤中大單監控（單筆 300 張以上）。每 5 分鐘取樣一次台股即時行情，找出最新一筆成交 300 張以上，
或 5 分鐘內總成交量增加 300 張以上的個股。

## 資料來源

- 證交所 MIS 即時行情（免金鑰）：主要取樣來源，監控 55 檔權值／ETF／熱門股
- Fugle 逐筆成交（選用）：有金鑰時用來確認是否真為單筆大單

## 使用方式

```bash
python3 large_order_scan.py
```

選用 Fugle 確認時，把金鑰放在環境變數，不要寫進程式碼或提交到 GitHub：

```bash
FUGLE_API_KEY="<your-fugle-api-key>" python3 large_order_scan.py
```

Fugle 金鑰在 https://developer.fugle.tw 的 API Key 頁面申請。

## 限制

- 取樣監控：每 5 分鐘抓一次當下最新一筆，兩次取樣之間的大單可能漏掉
- 13:30 收盤集合競價已排除，不是單筆成交
- 監控範圍是 55 檔清單，不是全市場
- 完整逐筆需要 Fugle WebSocket（Developer 方案以上）或券商看盤軟體

## 輸出

執行後會印出 JSON，並寫入 `large_order_latest.json`，
狀態存在 `large_order_state.json`。

## 網頁版 app「CK誌台股天書」（Vercel）

- `index.html`：單頁監控畫面（繁體中文、手機可看），每 30 秒自動更新，
  顯示 55 檔報價表格，最新一筆 300 張以上的大單列會高亮。
- `api/quotes.js`：Vercel serverless function，代理證交所 MIS 即時報價
  （避免瀏覽器 CORS），回傳 JSON。免金鑰、無套件依賴、無 build step。

部署方式：把本 repo 連結到 Vercel 專案（root directory 為 repo 根目錄），
Vercel 會自動把 `index.html` 當首頁、`api/quotes.js` 當 serverless function。

限制與程式版相同：最新一筆取樣可能漏掉兩次更新之間的大單，
13:30 收盤集合競價不列為大單，盤後顯示最近一個交易日資料。非投資建議。

### OBV／布林通道盤後篩選

網頁版另有三個分頁：「OBV 上升（122）」「布林下緣（76）」「布林上緣（28）」，
資料在 `indicators.json`，可依代號／名稱搜尋，上緣清單中同時 OBV 上升的會加標籤。

- 資料日期：2026-12-11 收盤（2026-12-12 篩選），是盤後篩選，不是盤中即時資料。
- 篩選範圍：4 碼普通股（排除 ETF/ETN/權證），近 20 日平均成交量 >= 200 張；
  掃描上市 1,082 檔、上櫃 832 檔。
- OBV 上升：最新 OBV > 20 個交易日前、> OBV 20 日均線、且 > 5 個交易日前。
- 布林通道：20 日收盤均線 ± 2 倍母體標準差；下緣觸及為收盤 <= 下軌 x 1.01，
  上緣觸及為收盤 >= 上軌 x 0.99；%B = (收盤 - 下軌) / (上軌 - 下軌)。
- 更新方式：重新跑全市場篩選後，更新 `indicators.json`（含 `as_of`、定義、三份清單與筆數），
  再推上 GitHub 並重新部署 Vercel。指標為落後指標，非投資建議。
