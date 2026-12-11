# NOTICE — 第三方授權

## 1. 推算引擎與網絡資料

本專案 `lib/mtr-*.js` 之下嘅列車位置推算引擎，以及 `data/tml-network.json` 嘅站序／座標／路綫資料，抽取自：

- **Repository**：https://github.com/keithligh/hk-traffic-intelligence
- **作者**：Keith Li
- **授權**：MIT License, Copyright (c) 2026 Keith Li

對應檔案：

| 上游檔案 | 本專案檔案 |
|---|---|
| `src/lib/mtr-estimate.ts` | `lib/mtr-estimate.js` |
| `src/lib/mtr-schedule.ts` | `lib/mtr-schedule.js` |
| `src/lib/mtr-network.ts` + `data/mtr-network.json` | `lib/mtr-network.js` + `data/tml-network.json` |
| `src/lib/mtr-feed.ts` / `pool.ts` / `refresh-slice.ts` | `lib/mtr-feed.js` |

改動性質：TypeScript → 零依賴 ES module 移植；網絡資料收窄為只保留屯馬綫（27 站、2 條方向 route），並移除非本站所需欄位。另保留 `mtr-estimate.js` 嘅 `setHopModel()`、`mtr-schedule.js` 嘅 `dueAt` 計算與 `mtr-feed.js` 嘅 `obs`／`observedAt` 傳遞（檔內以 `mtr-traffic:` 標記）。

MIT 授權全文見上游 repo 的 `LICENSE`。使用或再分發時請保留本 NOTICE。

## 2. 屯馬綫站距（`data/tml-track.json`）

`data/tml-track.json` 嘅站間軌距由 `tools/build_data.py` 從 **OpenStreetMap** relation [6102298](https://www.openstreetmap.org/relation/6102298)（港鐵屯馬綫，下行）抽取並投影各站而得。

- **© OpenStreetMap contributors**
- **授權**：Open Database License (ODbL) 1.0 — https://www.openstreetmap.org/copyright

再分發此檔案須保留署名及 ODbL。

## 3. 實時列車班次資料

- **來源**：香港特別行政區政府資料一線通 / 港鐵 `https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php`
- 該端點回應 `access-control-allow-origin: *`，由瀏覽器直接查詢（或透過可選嘅自架 `worker/` 合併快取）。
- 本專案唔會儲存或再分發班次資料，只喺瀏覽器即時運算與顯示。

## 4. 免責與授權

- 本專案原創程式碼以 MIT License 發佈，見 [`LICENSE`](LICENSE)；上文第 1、2 節同第 5 節第三方內容維持各自授權。
- 本專案**唔包含任何港鐵官方內部數據**（無時間表、無 Duty Sheet、無更份、無官方運行時間、無渡線及技術設施資料）。車站顏色取自公開維基百科模板，見第 5 節。
- 列車位置係**由公開到站倒數推算**，並非港鐵官方即時定位，請勿用於任何安全關鍵用途。

## 5. 車站顏色（`assets/station-colors.js`）

`assets/station-colors.js` 嘅 27 個屯馬綫車站底色／字色，同埋屯馬綫路綫色 `#9a3b26`，逐筆抄自**中文維基百科**嘅公開內容：

- `Module:Adjacent stations/港鐵` — <https://zh.wikipedia.org/wiki/Module:Adjacent_stations/港鐵>
- `Template:港鐵車站顏色` — <https://zh.wikipedia.org/wiki/Template:%E6%B8%AF%E9%90%B5%E8%BB%8A%E7%AB%99%E9%A1%8F%E8%89%B2>
- **授權**：Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0) — <https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant>

改作聲明（adaptation）：原表格只係「站名 → 底色／字色」嘅對應；本專案將佢哋轉成以車站代碼為鍵嘅 JavaScript 常數，並另外加入 `capsuleColor()`，喺**唔改色相與飽和度**嘅前提下只調整亮度，使半透明（`0.7`）上色後同頁面底色嘅對比達到 WCAG 非文字對比 3:1。因此顯示用嘅 hex 可能同原始表格略有出入，原始數值完整保留喺 [`docs/mtr_code_artifact.md`](docs/mtr_code_artifact.md)。來源資料僅限上述公開頁面，冇使用任何港鐵內部規格書、設計手冊或圖檔。

再分發或公開衍生版本時，須按 CC BY-SA 4.0 署名並沿用相同授權；瀏覽器端嘅署名由頁尾「車站顏色來自 維基百科（CC BY-SA 4.0）」連結承擔。

## 6. 車站設施與無障礙資料（`data/tml-stations-info.json`）

`data/tml-stations-info.json` 由 `tools/build_station_info.py` 從**香港特別行政區政府資料一線通（DATA.GOV.HK）**嘅公開資料集抽出：

- 資料集：MTR Corporation Limited — Barrier Free Facilities（<https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5>）
- 原始檔：`https://opendata.mtr.com.hk/data/barrier_free_facilities.csv`、`barrier_free_facility_category.csv`、`mtr_lines_and_stations.csv`
- **快照日期**：來源檔案伺服器回報 `Last-Modified: Sat, 24 Jun 2023`，因此站卡顯示嘅日期為 **2023-06-24**；車站設施可能其後已變更，資料僅供參考。
- 改作聲明（adaptation）：只保留屯馬綫 27 站、`Value = Y` 嘅項目，由 36 項欄位精簡為 `k`（項目代碼）／`g`（分類）／`zh`（中文名）／`cat`（分類名）／`exitsZh`（港鐵原文出口說明），並還原來源檔內嘅 HTML entity；來源中文名稱原文照錄（包括來源本身嘅錯字），未作改寫。
- 車站卡內嘅 PDF 連結指向港鐵公開檔案（`https://www.mtr.com.hk/archive/{ch|en}/services/{layouts|maps}/{站碼}.pdf`），本專案**只提供連結，唔儲存或再分發 PDF 內容**。
- 本專案唔包含任何港鐵官方內部數據；無障礙設施屬上述公開資料集，唔係內部規格。

使用或再分發此檔案時，須清楚標示資料來源，並鳴謝香港特別行政區政府、相關機構（港鐵）及 DATA.GOV.HK；瀏覽器端嘅署名由頁尾「車站設施來自 data.gov.hk」連結承擔。

## 7. 周邊地圖標籤（v0.5.0 預留）

本節於 v0.5.0 生效：屆時車站卡會加入由**地政總署 Lands Department** Vector Map Label API 抽出嘅周邊建築／地標標籤，以及由 **OpenStreetMap** 提供嘅出口資料。依地政總署 Map API 條款，顯示時須於地圖版面標示 Lands Department 標誌及版權聲明「Map from Lands Department」；OSM 部分沿用第 2 節嘅 ODbL 署名。
