# 屯馬綫列車動態圖 · mtr-traffic

**只用港鐵公開 Next Train API 同開源路軌距離**推算屯馬綫 27 站實時列車位置嘅輕量單頁動態圖，零建置步驟（vanilla ES modules + SVG + Service Worker）。

## 功能概覽

- **27 站雙軌實時動態路綫圖**：上行（往屯門）與下行（往烏溪沙）雙軌佈局，右欄顯示各站兩個方向未來最近 2 班車倒數（車站卡則用看板全量最多 4 班）、短程車（虛線框）、港鐵延誤／車務通告，以及相鄰前車班距過長提示（`班距 +Xs`）。
- **純公開 API 實時班距與星期顯示**：頁首顯示香港時間、今日日期＋香港天文台公開天氣（三級降級：今日預測→當前觀測→淨日期，約每 20 分鐘獨立輪詢）、即時星期幾（`星期日` 至 `星期六`）、是否繁忙（以實時班距 `≤ 4 分鐘` 界定）及兩方向實測班距中位數。
- **站間概略距離**：站間標示來自 OpenStreetMap 路軌幾何嘅概略距離（`~N km`）與「大欖隧道」標記，唔顯示內部運行時間。
- **全本地行車模型同線上校正**：初始站間時間以開源雙速公式配合 OSM 站距計算，再用公開 API 同一班車相鄰兩站 `dueAt` 差值按方向線上學習校正（存入 `localStorage`）。
- **輕量互動**：冇暫停掣，畫面永遠顯示最新嘅公開班次。撳任何一架列車即切換為佢嘅全綫到站鐘點（短程車喺終到站下方標「短程車」）；撳車站列開車站卡（實時班次、出口與周邊地標、無障礙設施、港鐵公開檔案），撳空白位或 `Esc` 即返回全綫視圖。

## 數據來源（只含公開／開源資料）

1. **港鐵 Next Train API（`rt.data.gov.hk`）**：實時到站時間、月台、目的地及延誤／停駛通告。
2. **OpenStreetMap（ODbL 1.0）**：屯馬綫（relation `6102298`）路軌距離（`data/tml-track.json`）。
3. **hk-traffic-intelligence（MIT）**：27 站代碼、中英文名稱、座標與兩方向 route（`data/tml-network.json`），以及串連與投射引擎（`lib/mtr-*.js`）。
4. **香港天文台開放數據 API（`data.weather.gov.hk`）**：頁首今日日期天氣列（今日預測＋當前觀測），運行時即時擷取、唔再分發（條款見 NOTICE 第 8 節）。

詳見 [NOTICE.md](NOTICE.md)、[docs/DATA.md](docs/DATA.md)、[docs/ALGORITHM.md](docs/ALGORITHM.md) 與 [docs/DECISIONS.md](docs/DECISIONS.md)。

## 本地執行與測試

```bash
# 本地預覽（任何靜態伺服器）
python3 -m http.server 8080

# 執行靜態與模型驗證（Node 22）
node tools/validate_data.mjs
node tools/validate_no_internal_data.mjs
node tools/validate_sw.mjs
node tools/validate_model.mjs
node tools/validate_feed_errors.mjs
node tools/validate_proxy.mjs

# 實測連接港鐵公開 API（需外網）
node tools/probe-tml.mjs
```

更多部署與設定說明見 [docs/SETUP.md](docs/SETUP.md) 與 [docs/APP.md](docs/APP.md)。
