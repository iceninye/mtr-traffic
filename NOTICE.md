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

## 5. 車站顏色（`assets/station-colors.js`、`data/station-colors.json`）

`assets/station-colors.js` 嘅 27 個屯馬綫車站底色／字色、`ALL_STATION_COLORS`（全港鐵 10 條重鐵綫 98 個獨立車站），以及 `data/station-colors.json` 同各路綫代表色，逐筆抄自**中文維基百科**嘅公開內容：

- `Module:Adjacent stations/港鐵` — <https://zh.wikipedia.org/wiki/Module:Adjacent_stations/港鐵>
- `Template:港鐵車站顏色` — <https://zh.wikipedia.org/wiki/Template:%E6%B8%AF%E9%90%B5%E8%BB%8A%E7%AB%99%E9%A1%8F%E8%89%B2>
- **授權**：Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0) — <https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant>

改作聲明（adaptation）：原表格只係「站名 → 底色／字色」嘅對應；本專案將佢哋轉成以車站代碼為鍵嘅資料檔與 JavaScript 常數，並另外加入 `capsuleColor()`（喺**唔改色相與飽和度**嘅前提下只調整亮度，使半透明 `0.7` 上色後對比達到 WCAG 非文字對比 3:1）及 `cardHeaderPalette()`（為車站卡標題自動揀選高對比文字色並保護每粒馬賽克磚同灰縫合成色 ≥ 4.5:1 WCAG AA）。來源資料僅限上述公開頁面，冇使用任何港鐵內部規格書、設計手冊或圖檔。

再分發或公開衍生版本時，須按 CC BY-SA 4.0 署名並沿用相同授權；瀏覽器端嘅署名由頁尾「車站顏色來自 維基百科（CC BY-SA 4.0）」連結承擔。

## 6. 車站無障礙設施、公開票價、輕鐵及接駁巴士資料（`data/tml-stations-info.json`、`data/stations-info.json`）

`data/tml-stations-info.json`（屯馬綫完整地標版，由 `tools/build_station_info.py` 生成）及 `data/stations-info.json`（全港鐵 10 條重鐵綫 98 站精簡目錄版，由 `tools/build_all_stations_info.py` 生成），從**香港特別行政區政府資料一線通（DATA.GOV.HK）**嘅公開資料集抽出：

- 無障礙資料集：MTR Corporation Limited — Barrier Free Facilities（<https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5>）
  - 原始檔：`https://opendata.mtr.com.hk/data/barrier_free_facilities.csv`、`barrier_free_facility_category.csv`、`mtr_lines_and_stations.csv`（無障礙 CSV 快照 **2023-06-24**，站點列表快照 **2023-11-21**；馬場站 `RAC` 雖未列於 `mtr_lines_and_stations.csv`，但喺無障礙及票價 CSV 以官方 `Station_ID = 70` / `Racecourse` 收錄，已按該 ID 完整對應）。
- 票價、輕鐵及港鐵巴士公開資料檔：
  - `https://opendata.mtr.com.hk/data/mtr_lines_fares.csv`（9 條重鐵綫對稱公開票價，快照 **2026-04-02**）
  - `https://opendata.mtr.com.hk/data/airport_express_fares.csv`（機場快綫 4 欄公開票價，快照 **2025-06-21**；未提供市區短程如香港↔九龍／青衣，故標記為 `null`）
  - `https://opendata.mtr.com.hk/data/light_rail_routes_and_stops.csv`（輕鐵轉乘路綫編號）
  - `https://opendata.mtr.com.hk/data/mtr_bus_routes.csv`、`mtr_bus_stops.csv`（港鐵接駁巴士路綫與官方站點）
- 各綫月台編號由公開實時 API `getSchedule.php` 嘅 10 日實錄（2026-12-17 至 2026-12-26）交叉核實，共涵蓋全部 121 個「路綫–車站」組合。
- 改作聲明（adaptation）：無障礙設施保留 `Value = Y` 項目並還原 HTML entity；全綫版以 `catalog` 目錄去重壓縮為 `[代碼, 出口文字]`；票價壓縮為各綫上三角矩陣（9 綫 7 欄、機場快綫 4 欄；官方無數據之站對留 `null`）。
- 車站卡內嘅 PDF 連結指向港鐵公開檔案（`https://www.mtr.com.hk/archive/{ch|en}/services/{layouts|maps}/{站碼}.pdf`），全 98 站已核實 HTTP 200；本專案**只提供連結，唔儲存或再分發 PDF 內容**。
- 本專案唔包含任何港鐵官方內部數據；上述檔案均屬 DATA.GOV.HK 公開資料集，唔係內部規格。

使用或再分發此檔案時，須清楚標示資料來源，並鳴謝香港特別行政區政府、相關機構（港鐵）及 DATA.GOV.HK；瀏覽器端嘅署名由頁尾「車站資料來自 data.gov.hk」連結及站卡底部來源列承擔。

## 7. 出口資料與周邊地圖標籤（`data/tml-stations-info.json`、`data/stations-info.json`）

`stations[code].exits[]` 由兩個公開來源組成（全港鐵 10 條重鐵綫 98 站均由 `build_station_info.py`／`build_all_stations_info.py` 採用同一條公開管線抽取，若某出口缺座標或附近無官方標籤則留空，絕不憑空估填）：

### 7.1 出口節點與座標 — OpenStreetMap（ODbL）

- **來源**：OpenStreetMap，經 Overpass API（`https://overpass.kumi.systems/api/interpreter`、`https://overpass.private.coffee/api/interpreter`、`https://overpass-api.de/api/interpreter`）或官方 OpenStreetMap API v0.6（`https://api.openstreetmap.org/api/0.6/map.json`）讀取 `railway=subway_entrance`、`railway=train_station_entrance` 及相關出入口節點。
- **授權**：Open Database License (ODbL) 1.0 — <https://www.openstreetmap.org/copyright>；**© OpenStreetMap contributors**。
- 站卡顯示「出口資料來自 OpenStreetMap（© OpenStreetMap contributors）」。
- 抓取日期記錄喺資料檔 `meta.osmSnapshot`。

### 7.2 周邊建築／地標標籤 — 地政總署 Lands Department（全港鐵 98 站）

- **來源**：地政總署 Map API — Vector Map Label API（`https://mapapi.hkmapservice.gov.hk/gs/api/v1.0.0/vt/label/hk/{lang}/WGS84/tile/{z}/{y}/{x}.pbf`），只讀取文字標籤；文件見 <https://portal.csdi.gov.hk/csdi-webpage/apidoc/VectorMapLabelAPI>。
- **條款**：資料一線通／空間數據共享平台（CSDI Portal）使用條款 <https://portal.csdi.gov.hk/csdi-webpage/doc/TNC>（2026-12-11 核對）。條款要求：須清楚標示香港特別行政區政府及 CSDI Portal 為資料來源，並鳴謝政府及相關機構對資料及其一切副本嘅知識產權；Map API 另要求喺**地圖版面**標示 Lands Department 標誌及版權聲明 **「Map from Lands Department」**。
- **本專案嘅做法**：本站**唔會繪製地圖**，只將標籤文字抽出並喺站卡逐項列出，因此冇「地圖版面」可以放標誌；站卡底部顯示「地圖資料由地政總署提供（Map from Lands Department）」。**如果日後改為渲染地圖，必須同時加上 Lands Department 標誌**，唔可以只靠文字署名。
- **版權歸屬**：地政總署標籤資料嘅版權屬香港特別行政區政府／地政總署，**唔屬於本專案嘅 MIT 授權**；本專案只係按上述條款再分發其文字標籤。
- 抓取日期記錄喺資料檔 `meta.landsdSnapshot`（全 98 站版 `data/stations-info.json` 亦以緊湊元組 `[名稱, 類別碼, 距離, 英文名?]` 儲存並於載入時還原）；舊域 `mapapi.geodata.gov.hk` 已公告 2027-03-15 退役，建置腳本使用現行域名。

### 7.3 出口 ↔ 無障礙設施對應

- 對應資料來自第 6 節嘅 data.gov.hk 無障礙 CSV（快照 2023-06-24）；只標示港鐵公開資料有列明出口編號嘅設施，冇標示唔代表該出口冇無障礙設施。

### 7.4 港鐵公開街道圖與位置圖整理資料（全港鐵 98 站）

- **來源**：港鐵公開網頁（<https://www.mtr.com.hk/ch/customer/services/system_map.html>）所列各站公開街道圖／位置圖 PDF（快照 **2027-01-01**），由 `tools/integrate_mtr_maps.py` 整合至 `data/stations-info.json` 與 `data/tml-stations-info.json`（並於整合驗證後移除暫存輸入檔）。
- **內容與邊界**：涵蓋 98 站嘅出口清單、周邊地點與網格參考、周邊街道、樓層、月台方向、站內設施（已剔除未核實／低信心度項目）及連通轉乘通道提示；未覆蓋或屬 `nearest_exits=[]` 嘅出口繼續保留第 7.2 節之地政總署標籤作後備，座標與 `osmId` 繼續只來自第 7.1 節 OpenStreetMap。
- **署名**：站卡底部顯示「出口與地點參考自港鐵公開街道圖／位置圖」，並按實際後備來源同時保留地政總署、OpenStreetMap 及 data.gov.hk 署名。本專案**不儲存或再分發港鐵 PDF 圖檔本身**。

## 8. 天氣資料（頁首天氣列，`assets/weather.js`）

- **來源**：香港天文台（HKO）開放數據 API — `https://data.weather.gov.hk/weatherAPI/opendata/weather.php`，只使用 `dataType=fnd`（今日預測）與 `dataType=rhrread`（当前观测）兩組公開資料，`lang=tc`。端點回應 CORS `*`，由瀏覽器即時抓取（約每 20 分鐘一次，獨立於列車班次輪詢）。
- **即時擷取，唔再分發**：本專案唔會打包或儲存任何天文台數據（`sessionStorage` 只作當日畫面後備，極短时）；頁面只顯示今天日期、天氣符號、氣溫同降雨機會 categories，**唔轉載天文台警告、訊息或任何全文內容**。
- **條款**：按《香港天文台網站資料的使用條件（非商業用途）》（<https://www.hko.gov.hk/tc/appweb/applink.htm>，2026-12-11 核對）使用，該資料嘅知識產權由香港特別行政區政府擁有；本站據條款註明資料屬天文台網站（weather.gov.hk／hko.gov.hk 及其子域）嘅公開資料。
- **聲明**：本站載有摘自天文台網站嘅資料或連接，**不構成天文台與本站有任何形式的合作或聯繫**，亦不代表天文台同意、認可、推薦或批准本站任何內容；因使用或不能使用該等資料而引致的任何損失，天文台概不承擔責任（同上使用條件第 5 節免責聲明）。
- 瀏覽器端嘅署名由頁首天氣列嘅提示文字「天氣資料：香港天文台公開數據」承擔。
