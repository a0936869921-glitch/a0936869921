# 台股盤中大單監控（單筆 300 張以上）

每 5 分鐘取樣一次台股即時行情，找出最新一筆成交 300 張以上，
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
