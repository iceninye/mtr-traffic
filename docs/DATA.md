# 資料格式與來源說明

`mtr-traffic` 的 `data/` 目錄只包含四個公開／開源靜態檔案，**完全不含任何港鐵內部時間表、Duty Sheet、運行時間或設施資料**。

## 1. `data/tml-network.json`

抽取並精簡自開源專案 [hk-traffic-intelligence](https://github.com/keithligh/hk-traffic-intelligence)（MIT）：

- `stations`：屯馬綫 27 個車站代碼（`TUM` 至 `WKS`）嘅中英文名稱（`tc`、`en`）與經緯度（`lat`、`lng`）。
- `routes`：兩條方向路徑 `TML-DT`（屯門 → 烏溪沙）與 `TML-UT`（烏溪沙 → 屯門）。
- 已移除非本站使用之 `places` 等附屬資料。

## 2. `data/tml-track.json`

由 [tools/build_data.py](../tools/build_data.py) 從 OpenStreetMap Overpass API 讀取 relation `6102298`（港鐵屯馬綫下行，ODbL 1.0）生成：

- `lengthM`：全線軌距總長（約 `56261.5` 公尺 / `56.26 km`）。
- `stations[code]`：僅保留 `along`（距離屯門站之軌距公尺數）與 `offset`（站點座標至軌道之垂直距離）。
- **展示方式**：前端介面使用 `~${Math.max(1, Math.round(km))} km` 顯示概略公里數（例如 `1.97 km` 顯示為 `~2 km`），SVG 版面佈局與加減速計算則沿用 `along` 公尺數。

## 3. `data/config.json`

靜態設定檔：

- `feedProxy`：可選嘅 Cloudflare Worker 邊緣快取網址（預設 `""`，即瀏覽器直接向 `rt.data.gov.hk` 查詢 27 個站）。

## 4. `data/tml-stations-info.json`

由 [tools/build_station_info.py](../tools/build_station_info.py) 從 data.gov.hk 公開資料集、OpenStreetMap 及地政總署公開標籤 API（見 NOTICE 第 6、7 節）生成，供車站卡使用：

- `meta.version`：資料格式版本（`2`）。
- `meta.snapshot`：無障礙來源 CSV 伺服器回報嘅 `Last-Modified` 日期（`2023-06-24`），另有 `faresSnapshot`、`transitSnapshot`、`osmSnapshot`、`landsdSnapshot` 與 `builtAt`。
- `meta.sources`：原始公開 CSV（無障礙、票價 `mtr_lines_fares.csv`、輕鐵 `light_rail_routes_and_stops.csv`、港鐵接駁巴士 `mtr_bus_routes.csv`）、OSM 與地政總署端點。
- `meta.attribution`：地政總署與 OpenStreetMap 規定署名。
- `fares`：全線 27 站共 **351 組無序站對**（對稱覆蓋全部 702 個起訖組合）嘅上三角公開票價矩陣：
  - `order`：`TML-DT` 27 站順序（`TUM` 至 `WKS`）。
  - `fields`：`["octAdult", "octChild", "octStudent", "octJoyYou", "octElderlyPwd", "singleAdult", "singleConcession"]`。
  - `matrix[i][j - i - 1]`（`0 <= i < j < 27`）：對應 7 項港幣票價數值。
- `stations[code]`：
  - `id`：港鐵公開檔案入面嘅車站編號（例：`DIH` = `11`）。
  - `links`：`layoutZh`／`mapZh`／`layoutEn`／`mapEn`（已核實可用嘅港鐵公開 PDF）、`services`（港鐵服務及設施頁）、`data`（資料集頁）。
  - `facilities[]`：只收 `Value = Y` 嘅無障礙項目，每項 `k`、`g`（`AJ`／`MJ`／`HJ`／`VJ`）、`zh`、`cat`、`exitsZh`。
  - `paidAreaLift`（布林）：付費區升降機（`AJ8`）。
  - `lightRail[]`：由 `light_rail_routes_and_stops.csv` 抽取與該站同名輕鐵站停靠之路綫編號（`TUM`、`SIH`、`TIS`、`YUL`）。
  - `mtrBus[]`：由 `mtr_bus_routes.csv` 抽取路綫名稱列明該站之港鐵接駁巴士（`{ id, zh, en }`，涵蓋 `TUM`、`SIH`、`TIS`、`LOP`、`YUL`）。
  - `exits[]`：車站出口與周邊地標。

### `exits` 介面契約（v0.5.0 落實，v0.6.0 精準化）

`exits[]` 只准**新增**欄位，唔准改既有欄位語意；未知值用 `null` 或省略，唔好用空字串佔位。

```jsonc
{
  "id": "A2",                      // 出口代號（大寫字母 + 可選數字）
  "name": "A2 出口",               // 顯示名（繁體中文；OSM 有名就用 OSM 名，全角 ASCII 正規化為半角）
  "nameEn": "Exit A2",             // 可缺
  "lat": 22.3398,                  // 座標只可來自 OSM 出口節點
  "lng": 114.2018,                 // （data.gov.hk 同地政總署皆無出口座標）
  "src": "osm",                    // "osm" | "mtr-bf"
  "osmId": "node/1234567890",      // src === "osm" 時必填
  "accessible": ["lift", "ramp"],  // 由 facilities[].exitsZh 串聯；只列港鐵資料有標示嘅
  "landmarks": [{ "n": "啟鑽苑啟池閣", "c": "building", "m": 37, "en": "Kai Chuen Court Kai Chi House" }]
}
```

- `src: "mtr-bf"`：港鐵公開資料列出該出口代號，但 OSM 冇對應節點 → `lat`／`lng`／`osmId` 一律 `null`，**唔會估座標**（紅磡 B1、B2、C1、C2、C3 屬此類）。
- **跨站與分叉精準歸屬（v0.6.0）**：建置腳本除 Overpass 外支援官方 OSM API v0.6 分站 bbox 後備；以多建築成員最短距離匹配轉乘大站（收回美孚 `A` 出口），讀取 OSM `stop_area`／`station` 關係排除外站節點並強制共用站體字母邊界（柯士甸只收 `A–F` 剔除高鐵站 `G–N`，尖東收齊共用隧道網 `J/K/L/M/N/P`），同時自動剔除已有 `X1/X2...` 子出口時嘅大堂分叉單字母節點（如柯士甸 `B`、何文田 `B`）。
- **地標正規化與密集出口回填（v0.6.0）**：全角英數轉半角（如 `Ｋ１１` → `K11`）、過濾本站同名「XX站」及泛稱噪音；最近出口優先分配後，密集出口群內不足 3 筆地標嘅有座標出口直接由 `250m`（後備 `400m`）地標池回填最多 5 筆最近地標，確保全線有座標出口零空白。
- `accessible` 值域：`level`、`ramp`、`lift`、`wheelchair-platform`、`vertical-platform`、`wheelchair-aid`。
- `landmarks[].c` 值域：`building`、`site`、`street`、`transport`；`m` 為整數公尺（15–400）。
- 歸屬規則同數量見 [`docs/DECISIONS.md`](DECISIONS.md) D12；地標來源、半徑與上限見 D13。

### Raster Map Label API（只作記錄，不作文字提取）

地政總署另有 Raster Map Label API：`https://mapapi.hkmapservice.gov.hk/gs/api/v1.0.0/xyz/label/hk/{lang}/{sr}/{z}/{x}/{y}.png`（**x 在前**、z 8–20、PNG）。本專案**唔會**由它提取文字（影像無可靠文字層），只保留作備用底圖文字層參考；文字標籤一律來自 Vector Map Label API。

## 5. 瀏覽器本地儲存（`localStorage`／`sessionStorage`）

- `localStorage` `mtr-traffic-theme`：儲存用戶手動切換嘅日間／夜間主題（`"light"` 或 `"dark"`）；未設定時自動跟隨系統 `prefers-color-scheme`。
- `localStorage` `mtr-traffic-learned-v2`：儲存由公開 API 學到嘅各方向站間行車時間修正（`{ "FROM>TO": { sum, n } }`，配合運動學先驗與 `ttnt ≥ 1` 過濾），供重新載入頁面時暖啟動；啟動時會自動清理舊 `mtr-traffic-learned-v1` 同已經廢除嘅暫停開關 `mtr-traffic-paused`（v0.5.0 起冇暫停功能，只殘留自動刪除）。
- `sessionStorage` `mtr-traffic-weather-v1`：天文台天氣列嘅當日畫面後備（`{ fnd, rhr, stamp }`），只供斷線時重繪，隨分頁關閉消失，唔算資料集。
- **天氣資料屬運行時擷取**：由 `assets/weather.js` 即時讀天文台開放數據 API（`data.weather.gov.hk`），**唔入 `data/` 目錄、唔打包、唔再分發**；署名與條款見 [`NOTICE.md`](../NOTICE.md) 第 8 節。

## 6. 車站顏色（`assets/station-colors.js`，唔喺 `data/`）

- **來源**：中文維基百科公開頁面 `Module:Adjacent stations/港鐵` 與 `Template:港鐵車站顏色`（兩份表完整抄錄喺 [`docs/mtr_code_artifact.md`](mtr_code_artifact.md)）。
- **授權**：CC BY-SA 4.0；署名同改作聲明見 [`NOTICE.md`](../NOTICE.md) 第 5 節。
- **形態**：`{ 站碼: { bg, fg } }` 共 27 條，加路綫色 `TML_LINE_COLOR = "#9a3b26"`；`fg` 保留俾日後有文字壓喺色塊上嘅場景，目前圖面文字一律喺膠囊以外。
- **衍生值**：`capsuleColor(bg, dark)` 只調整亮度（色相／飽和度不變），使 `0.7` 透明度合成後對主題底色達到 WCAG 3:1，所以實際渲染 hex 可能同來源表格唔同；來源數值本身沒被改寫，亦冇任何港鐵內部設計檔或圖檔。
- 呢檔放喺 `assets/` 而唔係 `data/`，因此 `tools/validate_data.mjs` 對 `data/` 目錄嘅三檔白名單斷言保持不變。

## 7. `tmp/mtr_maps.app.min.json`（暫存資料集，未接入 app）

- **檔名／位置**：`tmp/mtr_maps.app.min.json`（3.3 MB，minified JSON）。放 `tmp/` 而唔係 `data/`，所以 `tools/validate_data.mjs` 對 `data/` 目錄嘅白名單斷言唔受影響；app、`sw.js` 亦暫時未引用呢個檔。
- **來源**：`metadata.source` = `https://www.mtr.com.hk/ch/customer/services/system_map.html`；`metadata.generated_at` = `2027-01-01T17:48:06Z`，`schema_version` / `dataset_version` = `1.0.0`。
- **規模**：10 條重鐵綫（AEL、DRL、EAL、ISL、KTL、SIL、TCL、TKL、TML、TWL）、98 個車站、722 個出口、7,293 個周邊地標、3,328 條街道、21 個轉乘站。
- **頂層結構**：`{ metadata, lines[], stations[] }`。
  - `lines[]`：`line_code`、`name { zh, en }`、`source_group_zh`、`station_ids[]`（沿綫站序）。
  - `stations[]`：`schema_version`、`station_id`、`pdf_slug`、`name { zh, en }`、`lines[]`、`is_interchange`、`connected_stations[]`，以及兩個圖則區塊：
    - `street_map`：`source_sha256`、`parsed_at`、`map_version_label`、`exits[]`（`code`、`parent_code`、`label`、`accessibility[]`、`meta { source, confidence, page, bbox }`）、`nearby_places[]`（`name`、`category`、`nearest_exits[]`、`grid_ref`、`meta`）、`streets[]`、`notes[]`。
    - `location_map`：`source_sha256`、`parsed_at`、`map_version_label`、`levels[]`（`code`、`name`、`role[]`、`meta`）、`platforms[]`、`facilities[]`、`notes[]`。
- **座標／圖則數據**：`meta.bbox` 為港鐵站內街道圖／位置圖頁面座標（非地理座標）；`meta.source` 為 `vlm`／`ocr`，`meta.confidence` 為抽取出處信心度。
