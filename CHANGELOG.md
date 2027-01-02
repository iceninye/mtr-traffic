# Changelog

所有重要改動都會記錄喺此檔。

## [0.9.6] - 2027-01-02

針對真機實測嘅回程折返預測、手機頂部工具列排版、手勢切綫與拖曳排序偏好記憶，並為長駐記錄暴露只讀快照接口，升版至 **`v0.9.6`** / **`mtr-traffic-shell-v22`**。

### 回程開出預測修正（`assets/train-schedule.js`）
- **根因**：① `opp` 方向硬編碼 `term === "WKS" ? "TUM" : "WKS"`，令非屯馬綫總站查唔到對向看板；② 總站待發池只計 `wait`、漏計 `dwell` 離站側列車；③ 雙月台最短折返下限偏低（`120s`）；④ `boardTol` 只容許 1 個班距且 `MAX_GRID_BEATS = 4` 截斷遠距列車嘅排隊步進。
- **修正**：改用 `model.termini[term].outDir` 兼容全 10 綫；雙月台 `TURN_MIN_SEC = 180` 秒、單月台 `SINGLE_PLAT_TURN_MIN_SEC = 120` 秒（`WHA`/`POA`/`SUN`/`DIS`/`AWE`/`HOK`）；將 `wait` 與離站方向 `dwell` 列車一併納入總站折返池預留槽位並設 `lastAssigned = poolLastDep`；`boardTol` 維持 1 個班距並配合 `maxTurnMs` 防止誤揀遠距後車或爬坡失真，移除 `MAX_GRID_BEATS = 4` 截斷；回傳新增 `queueAhead`、`queuePos`、`turnMinSec`。
- `tools/validate_model.mjs` 新增星期六 `07:22` `DIH → HIK` 往烏溪沙（班距 5.1 分、池內 2 班＋前方 4 班）及 `KTL WHA`、`TKL POA/LHP`、`EAL LOW` 回歸單測。

### 頂部同行工具列（`index.html`、`assets/strings.js`、`assets/app.css`）
- `快速跳站…` 精簡為 **`跳站`**；將原本獨立一行嘅星期／時段／班距膠囊合併至 `.tools-row`，與 `跳站` 及 `夜間／日間` 按鈕並排同一行。
- 保留完整中文字眼（唔縮寫），以 `clamp()` 字級與內距確保最長字串（`星期日及公眾假期 · 非繁忙 · 班距約 12.5 分`）喺 `375×667` 與 `390×844` 零換行、零截斷、零碰撞、零橫向溢出。

### 左右循環滑動、拖曳排序與偏好記憶（`assets/helpers.js`、`assets/app.js`、`assets/app.css`）
- 新增 `LINE_ORDER_KEY`（`mtr-traffic-line-order`）、`reconcileLineOrder()` 及 `cycleLineCode()`。
- `#stage` 支援左右滑動首尾循環切換路綫（忽略左右邊緣 `<= 28px`、多指、開啟站卡／`#line-bar` 內觸控及非水平滑動）。
- `#line-bar` 以 **Pointer Events** 實作拖曳排序（手機長按 `350ms`、桌面拖動 `>= 6px`），支援即時換位、取消回滾與 `localStorage` 持久化；短按與橫掃維持原本體驗。
- 無參數網址自動還原上次路綫（`mtr-traffic-line`）與自訂排序；明確指定 `?line=XXX` 或 `#XXX` 時優先打開但不覆寫原本記憶直至用戶主動切綫。

### 只讀快照接口與快取升版
- `lib/mtr-schedule.js` 補透出 `currTime`、`sysTime`、`isDelay`（純附加欄位，零物理引擎改動）。
- `assets/app.js` 掛載零外發請求只讀接口 `window.__mtrSnapshot(opts)`（`schemaVersion: "1.0"`，含 `trains`、`boards`，`includeSchedule: true` 時附帶 `eta` 與 `returnLeg`），並於每次輪詢／重放完成後遞增 `window.__mtrSnapshotSeq` 及派發 `mtr:snapshot` 事件。
- `sw.js` 與 `tools/validate_sw.mjs` 升至 **`mtr-traffic-shell-v22`**（確認不含 `tmp/` 或 `tools/fixtures/`）。

## [0.9.5] - 2027-01-01

直接讀取 repo 內暫存嘅全港鐵 98 站公開街道圖／位置圖整理檔（`tmp/mtr_maps.app.min.json`），透過 `tools/integrate_mtr_maps.py` 整合入 `data/stations-info.json` 與 `data/tml-stations-info.json`，完成驗證後已刪除該暫存檔；同步升版至 **`v0.9.5`** / **`mtr-traffic-shell-v21`**。

### 全港鐵 98 站出口、地點、樓層、月台與設施整合
- **覆蓋率**：全部 **98/98 個車站**、**596 個出口**（`mtr-map` 560 個出口 / **7,856 條出口–地點連結**、`landsd` 後備 30 個出口 / **146 條地標**（如 `DIS A`、`RAC A/B/C`）；無地點出口僅 6 個：`KOW A, B, E2, E3, E6`、`KWT D2`）。
- **重點車站補正**：`KSR B/C` 標記現已關閉、`SUN A` 補齊 21 項地點、`AIR` 補齊 10 個出口（`A–G, J–L`）、`ETS` 改為 `J`（與官方街道圖一致）、`LOW` 為 `A`、`LMC` 為 `A`；`CAB F`、`HUH C`、`KOW E`、`TSW A` 併入 `X1` 子出口以維持零大堂分叉違規。
- **保留權威欄位**：OSM 出口座標／`osmId`、`data.gov.hk` 無障礙設施、官方票價矩陣、輕鐵／港鐵接駁巴士、10 日實錄月台編號及 `data/station-colors.json`（0 差異）。
- **過濾低品質項目**：剔除 `location_map.facilities` 內 `未核實`／`未確認` 及低信心度條目，保留 `12` 類真實地點標籤及合法短名（如 `1881`、`H8`、`K11`、`KOHO`）。
- **檔案體積**：`data/stations-info.json` `852,289 bytes`（上限 `950 KB`）、`data/tml-stations-info.json` `358,769 bytes`（上限 `400 KB`）；27 個共用屯馬綫車站之出口、樓層與街道完全一致。

### 車站卡介面升級（`assets/station-card.js`、`assets/app.js`、`assets/strings.js`、`assets/app.css`）
- 擴充 `LANDMARK_CAT_MAP` 及 `cardLandmarkCat` 至全部 **12 類**（商場、酒店、文娛、公共、醫療、學校、住宅、大廈、交通、地點、街道、其他）。
- 出口清單支援 `mtr-map` 網格參考（`grid`）與 `landsd` 距離（`m`）雙模式顯示，新增周邊街道膠囊區並納入站內搜尋（輸入街名即時篩選並自動展開 `.sc-streets`）。
- 站卡新增 **樓層列表（`.sc-levels`）**、**全月台摺疊列表（`.sc-map-plats`）**、**站內設施付費區／鄰近出口標示（`.sc-amenities-locs`）**、**地下通道連通轉乘提示**（`CEN↔HOK`、`TST↔ETS`、`KOW↔AUS`）及 **官方 PDF 版本標記（`.sc-pdf-ver`）**。
- 站卡底部來源列同步顯示港鐵公開街道圖／位置圖，並保留地政總署、OpenStreetMap 及 data.gov.hk 署名。

### 快取、驗證與清理
- 已刪除暫存檔 `tmp/mtr_maps.app.min.json`（`tmp/` 目錄已移除）。
- `sw.js` 升至 **`mtr-traffic-shell-v21`**（不含 `tmp/` 或 `tools/fixtures/`）；`assets/app.js` `BUILD.version` 升至 `"0.9.5"`。
- 同步更新 `tools/validate_sw.mjs`、`tools/validate_data.mjs`（加入 `tmp/mtr_maps.app.min.json` 不存在斷言、12 類地點與 `grid`/`m` 雙模校驗、98/98 `levels`/`mapPlatforms`、零 `未核實`/`未確認` 及 27 共用站一致性）、`tools/validate_model.mjs`、`docs/DATA.md`、`docs/APP.md` 與 `NOTICE.md`。

## [0.9.4] - 2026-12-28

PR #18（`v0.9.3`／`mtr-traffic-shell-v19`）合併上線後，針對全量獨立體檢發現嘅 **全部 5 大項資料與導航問題** 進行根治，並升版至 **`v0.9.4`** / **`mtr-traffic-shell-v20`** 確保已安裝 PWA 自動更新快取與新資料。

### P0-1：出口地標嚴格清洗、同站去重與共用站統一管線
- `tools/build_station_info.py` 與 `tools/build_all_stations_info.py` 共用同一份 `NOISE_LANDMARK_RE`（修正為 `search()` 全字串過濾），剔除公廁、變電站／配電站／電站、泵房／抽水站／污水／渠務／配水庫／機房／電話機樓、垃圾收集站、休憩處／休憩花園／花槽／涼亭／避雨亭、辦事處／管理處／會所、停車場／單車停泊、`BLOCK [A-Z0-9]+` 及純括號標註（全 98 站剩餘雜訊 **`0`**）。
- 統一兩支 builder 嘅 OSM 出口抽取管線（補回 `entrance=*` pass 1b 及 `stop_area` relation 歸屬邏輯），全 **27 個共用屯馬綫車站**於 `data/tml-stations-info.json` 與 `data/stations-info.json` 之間達致 **0 差異**（出口集合、來源、地標與接駁巴士完全一致；紅磡站 `HUH A1` 恢復為 `osm` 並帶 12 個地標）。
- **數據規模**（100% 公開資料，零捏造）：
  - `data/stations-info.json`（`366,865 bytes`）：**98/98 個車站**、**571/581 個出口**、合共 **4,630 條地標**（清洗前 4,807 條）；剩餘 **10 個無地標出口**（`CHH C4`、`HUH B1/B2/C1/C2/C3`、`KOW A/B`、`KWT D2`、`TSY E`）全屬 `mtr-bf` 缺座標出口，無任何有座標 OSM 出口被誤清至 0 地標。
  - `data/tml-stations-info.json`（`197,381 bytes`，gzip `32,650 bytes`）：27 站、180 個出口（175 個具座標）、**1,290 條地標**。
- **摺疊列防重複預覽與免責提示**（`assets/station-card.js`、`assets/strings.js`）：
  - 無 OSM 實名嘅出口僅喺清洗後有 `>= 2` 條有效參考地標**且同站內預覽文字完全不重複**時，先顯示代表地標預覽；否則改顯示乾淨嘅「`周邊 N 個參考地標`」（涵蓋 `LMC A/B` 2 個單地標出口及 11 組同站重複預覽群組，如 `LOW A1/A2`、`EXC B1/B2`、`MOK B1/B4`、`TWW C2–C5` 等）。
  - 展開面板加入提示：「`附近參考地標（地政總署地圖標註，非港鐵出口牌）`」。

### P0-2：修正車費標籤並補回馬場站 `RAC`（`Station_ID = 70`）官方資料
- 車費 2×3 六格維持分開：`OCT_JOYYOU_SIXTY_FARE` 改標為 **`樂悠咭（60–64 歲）`**，`OCT_CON_ELDERLY_FARE` 改標為 **`長者（65+）／殘疾`**（移除多餘 `八達通・` 前綴以防 390px 孤字換行「疾」），避免過境站與馬場站優惠差異引起誤會。
- 新增 `EAL`／`AEL` 對應車費註腳（說明羅湖／落馬洲及馬場站 60–64 歲樂悠咭不適用優惠；機場快綫不含市區站間及來回推廣價）。
- 於 `tools/build_all_stations_info.py` 對應官方 `Station_ID = 70`（`"Racecourse"`），補齊 **`RAC`** 嘅 **16 項官方無障礙設施**（總設施紀錄 `2,031 → 2,047`）及 **15/15 組東鐵綫官方票價**。

### P0-3：分岔與並聯站 DAG 真實鄰站導航
- `assets/station-card.js` 新增 `adjacentInGraph()` 依據 `cfg.edges` 計算真實上／下行鄰站並接駁至頂部導航與 `adjacent()` API：
  - 支綫端點站（`LOW`、`LMC`、`POA`、`LHP`）只連唯一真實鄰站（如 `LMC` 左側停用、右側 `上水 ›`，不再錯連羅湖）。
  - 分岔／並聯匯合站（`SHS`、`TKO`、`UNI`、`SHT`）並列顯示雙支綫按鈕（例如 `SHS` 上行可揀 `‹ 羅湖` 與 `‹ 落馬洲`），並優化 `.scard-nav` 手機 390px 排版防擠爆。
  - 有分岔／並聯嘅路綫（`EAL`、`TKL`）中間改顯示所屬支綫／主綫名稱（如 `落馬洲支綫`、`康城支綫`、`馬場支綫`），唔再印誤導性線性序號。

### P1-4：港鐵接駁巴士改由官方 `mtr_bus_stops.csv` 核對
- 兩支 builder 改以 `mtr_bus_stops.csv`（明確標示 `港鐵XX站`／`XX站`）join `mtr_bus_routes.csv`，並同步兩側快取，補齊 7 條漏掛路綫：**`SIH`**（`K51, K51A, K54, K54A, K58`，+3）、**`TUM`**（`506, K51, K51A, K52, K52A, K52P, K53, K53S, K58`，+3）、**`YUL`**（`K65, K74`，+1）；`LOP` 兩檔同步為 `K66, K66A`（維持唔憑距離硬掛「大橋村」）。

### P1-5：`TCL` 實軌距離、`AEL` 單月台與無障礙文案
- `data/lines/tcl.json`：依 OSM 實軌幾何修正顛倒嘅兩段公里數（`TSY–SUN` `13.7 → 8.78 km`、`SUN–TUC` `7.4 → 10.53 km`）；`data/lines/ael.json`：將 `HOK` 及 `AWE` 嘅 `termini.*.platforms` 修正為 `1`。重跑兩套 10 公理閘門零倒退（TML 8 考卷 `82/160`、多綫 9 考卷 `51/90`，硬紅線與 `speed` 全 `0`）。
- 兩支 builder 將官方無障礙目錄 `AJ1` 顯示改為 **`無障礙平路（與地面同層）`**，全站卡零裸印「同一層」。

### PWA 快取、驗證與署名同步
- `sw.js` 升至 **`mtr-traffic-shell-v20`**（確認 `tools/fixtures/` 不在預快取）；`assets/app.js` `BUILD.version` 升至 `"0.9.4"`。
- 同步更新 `NOTICE.md`（第 6 節更新 `RAC` `Station_ID = 70` 與 `mtr_bus_stops.csv`）、`docs/APP.md`、`tools/validate_sw.mjs`、`tools/validate_data.mjs`（新增 `RAC` `id=70`/設施/票價、`AJ1` 文案、27 共用站出口同步、`SIH/TUM/YUL` 巴士、`TCL` 實軌距離 ≥ 直線與 `AEL` 單月台斷言）及 `tools/validate_model.mjs`（新增 `RAC` 7 欄票價、`adjacentInGraph()` `EAL`/`TKL` DAG 測試、`60–64`/`65+` 標籤斷言）。

## [0.9.3] - 2026-12-27

徹底解決 `v0.9.2` 真機實測發現嘅兩項車站卡體驗問題：**其餘 9 條綫出口無地標文字**，以及**無障礙通道徽章裸印「同一層」「斜道」意義不明**。

### 全港鐵 98 站補齊地政總署逐出口地標（100% 權威公開資料）
- `tools/build_all_stations_info.py` 沿用屯馬綫同一條公開管線（地政總署 Vector Map Label API，`mapapi.hkmapservice.gov.hk` + `tools/mvt.py`），新增 `--from-cache` 選項並於 `OVERPASS_QUERY` 加入 `train_station_entrance`。
- 補回共用轉乘群組出口前綴邊界：`ADM`（`A–F`）與 `KOW`（`A–F`），修正中環站 `L` 出口（中國建設銀行大廈）誤歸金鐘站及西九龍高鐵站 `K1/K2/K4/L/M/P` 出口誤歸九龍站。
- **`data/stations-info.json`**（`372,829 bytes`，gzip `93,032 bytes`，緊湊元組 `[名稱, 類別碼, 距離, 英文名?]` 並由 `assets/app.js` 還原）：
  - **98/98 個車站**、**569/580 個出口**（100% 有座標嘅 OSM 出口）、合共 **4,807 條地政總署地標**；
  - 剩餘 **11 個無地標出口**（`CHH C4`、`HUH A1/B1/B2/C1/C2/C3`、`KOW A/B`、`KWT D2`、`TSY E`）全屬 `mtr-bf` 缺座標出口，絕不捏造。
  - `data/tml-stations-info.json` 維持零改動。

### 清晰無障礙通道徽章文案與圖示
- [assets/strings.js](assets/strings.js) 與 [assets/station-card.js](assets/station-card.js)：
  - 移除裸印「同一層」「斜道」，改為附無障礙圖示嘅清晰標示：**`無障礙平路`**、**`無障礙斜道`**、**`升降機`**、**`輪椅升降台`**、**`垂直升降台`**、**`輪椅輔助車`**；
  - 每個徽章加上完整 `title` 與 `aria-label`（例如「此出口設無障礙通道：與地面同層，無梯級」）。
  - 修正註腳說明：「僅標示港鐵公開資料有列明出口編號之無障礙設施；未標示不代表沒有設施」。

### 無地標車站／出口優雅排版
- 若出口缺 OSM 站名但已有地政總署地標（如上水站 `A1–E`），出口列標題直接顯示最多 2 個最近代表地標預覽（優先大廈／地點），撳入展開完整清單。
- 若全站皆無出口地標，區塊標題動態改為「出口與無障礙通道」，並改用緊湊膠囊格仔（`.sc-exit-grid`），唔再撐開十行空白列表。
- 有地標車站內嘅個別無座標／無地標出口收窄為非展開緊湊列（`.sc-exit-head-compact`，唔顯示 `＋`），並標示「無座標資料」／「暫無周邊地標」。

### PWA 快取、驗證與署名同步
- `sw.js` 升至 **`mtr-traffic-shell-v19`**（確認 `tools/fixtures/` 不在預快取）；`assets/app.js` `BUILD.version` 升至 `"0.9.3"`。
- 同步更新 `NOTICE.md`（第 7.2 節涵蓋全 98 站）、`docs/APP.md`、`tools/validate_sw.mjs`、`tools/validate_data.mjs`（新增 `landsdSnapshot`、署名與元組校驗及 500 KB 上限）與 `tools/validate_model.mjs`（鎖死徽章文案與動態標題斷言）。

## [0.9.2] - 2026-12-27

獨立審計後將月台實證改為**全量掃描＋單向佔比 ≥ 0.1% 門檻**，消除隨機抽樣造成嘅偶然差異並確保重跑 100% 可重現。

### 月台實證全量掃描與邊界過濾
- `tools/build_all_stations_info.py`：`audit_recordings()` 由原本抽樣掃描（`EAL` 全掃、其餘各綫取首 4 檔隔 4 輪）改為**全量掃描全部 10 條綫 183,139 輪公開 API 實錄**，並設定 `PLATFORM_MIN_SHARE = 0.001`（單站單向佔比 `≥ 0.1%` 先採納），同時印出佔比 `≤ 2%` 嘅邊界與過濾清單。
- `data/stations-info.json`（僅 2 處變更，其餘設施、車費、出口、輕鐵／巴士及 PDF 連結零變動）：
  - `EAL` 火炭（`FOT`）上行月台由 `["1", "2"]` 收斂為 `["1"]`（2 號中軌僅 `2 / 69,017`，佔 `0.0029%`）；
  - `TWL` 荃灣（`TSW`）下行維持 `["2"]`（1 號落客台僅 `1 / 65,832`，佔 `0.0015%`）；
  - 常規低頻月台完整保留：`EAL` 沙田（`SHT`）下行 4 號（`231 / 68,994`，`0.3348%`）、`EAL` 羅湖（`LOW`）下行 3 號（`618 / 66,102`，`0.9349%`）、`TKL` 康城（`LHP`）下行 1 號（`1,305 / 64,333`，`2.03%`）。
  - `meta.platformsSource` 更新標註 `full audit ... share >= 0.1%`。

### PWA 快取與版本同步
- `sw.js` 升至 **`mtr-traffic-shell-v18`**，確保已安裝 PWA 自動更新 `data/stations-info.json` 快取。
- `assets/app.js` 嘅 `BUILD.version` 升至 `"0.9.2"`；同步更新 `tools/validate_sw.mjs` 與 `docs/APP.md`。

## [0.9.1] - 2026-12-27

集中解決 `v0.9.0` 真機實測發現嘅 3 項問題：**全港鐵 98 個獨立車站專屬代表色**、**排版行距擁擠與文字可讀性**，以及**補齊其餘 9 條重鐵綫嘅已核實車站詳細資料**；嚴格遵守「零捏造公開資料」原則，唔改動 10 綫 10 公理物理引擎核心。

### 全港鐵 98 站專屬代表色與 WCAG AA 保護
- 新增 `data/station-colors.json`（5,670 bytes，由 `tools/build_all_stations_info.py` 抽取自中文維基百科 `Template:港鐵車站顏色`，CC BY-SA 4.0），覆蓋全部 10 條重鐵綫 **98 個獨立車站（121 個站點組合）**，與原有屯馬綫 27 站色 **0 差異**。
- [assets/station-colors.js](assets/station-colors.js) 新增 `ALL_STATION_COLORS`、`stationColor()`、`cardHeaderText()` 與 `cardHeaderPalette()`：保留原有 `STATION_COLORS` 兼容，同時為車站卡標題自動揀選黑／白字色並保護全部 4 層馬賽克磚及灰縫合成色達到 **WCAG AA（≥ 4.5:1）**；所有主圖站膠囊喺日／夜兩套主題均通過 `capsuleColor()` ≥ 3:1 保護。

### 排版行距、文字重疊修正與可讀性提升
- [assets/line-meta.js](assets/line-meta.js)：`MIN_GAP` 由 `62px` 提升至 `72px`（`PAD_TOP = 36`、`PAD_BOTTOM = 40`），`EAL` 馬場展開間距調為 `74 / 72 / 74`、分岔行距 `>= 74px`、隧道主幹邊 `>= 86px`，消除極短站距擁擠。
- [assets/app.js](assets/app.js)：繪製主圖時改為**先縮放長站名並量度真實 SVG `getComputedTextLength()`**，再擺放 `單月台` 徽章（`38px`）、轉乘碼及 `.dg-row-guide`；隧道距離與名稱拆開垂直置中避免撞字。
- [assets/app.css](assets/app.css)：微調膠囊描邊（`stroke-width: 1.7`）、`.dg-hop` / `.dg-short-tag`（`10.5px`）、`.dg-name-2`（`11px`）、`.dg-plat-badge-text`（`9.5px`），提升細字喺日／夜兩套主題嘅可讀性。

### 其餘 9 條綫已核實車站詳細資料
- 新增 `data/stations-info.json`（155,465 bytes，精簡目錄格式，由 `tools/build_all_stations_info.py` 建置），僅收錄權威公開來源與實測數據：
  - **無障礙設施**：data.gov.hk / `barrier_free_facilities.csv`（2023-06-24），35 項目錄、2,031 筆設施紀錄（`RAC` 不在官方 CSV，故留空）。
  - **公開票價矩陣**：全部 10 條綫（9 綫取自 `mtr_lines_fares.csv` 2026-04-02 七欄票價；`AEL` 取自 `airport_express_fares.csv` 2025-06-21 四欄票價；未提供嘅 `AEL` 市區短程及 `EAL RAC` 站對一律標記 `null`）。
  - **出口、轉乘與 PDF**：OpenStreetMap `railway=subway_entrance`（586 個出口，ODbL 1.0）、輕鐵與港鐵接駁巴士公開資料、以及全 98 站已核實 HTTP 200 嘅港鐵站內／街道圖 PDF。
  - **實測月台編號**：由公開 API 10 日實錄核實全部 121 個站點組合嘅上下行月台（含 `AEL AIR` `1/3`、`2/4`、`KTL WHA`、`TKL POA`、`DRL SUN/DIS` 單月台折返）。
  - **刻意留空（零捏造）**：其餘 9 綫未涵蓋地政總署逐出口地標清單、`EAL RAC` 設施與票價、`AEL` 市區短程票價及無官方 CSV 來源嘅開通日期／結構文字，UI 一律優雅隱藏，絕不顯示 `undefined` 或屯馬綫資料。
- [assets/station-card.js](assets/station-card.js) 與 [assets/strings.js](assets/strings.js)：支援 7 欄重鐵與 4 欄機場快綫票價表、實測月台與單月台／雙側月台說明，以及無地標／空區塊自動隱藏。

### PWA 快取升版與驗證
- `sw.js` 升至 **`mtr-traffic-shell-v17`**，將 `data/station-colors.json` 與 `data/stations-info.json` 加入預快取（嚴格排除 `tools/fixtures/`）；`BUILD.version` 升至 `"0.9.1"`。
- 同步更新 `tools/validate_sw.mjs`、`tools/validate_data.mjs`（新增 98 站色／零差異與 `stations-info.json` schema 校驗）、`tools/validate_model.mjs`（新增 98 站 × 雙主題膠囊 ≥ 3:1、全 98 站標題馬賽克 4 磚＋灰縫 WCAG AA ≥ 4.5:1 及 `lookupFare` 4 欄/`null` 單測）、`NOTICE.md` 與 `docs/APP.md`。

## [0.9.0] - 2026-12-27

正式將 `mtr-traffic` 由屯馬綫單綫擴展至**全港鐵 10 條重鐵綫**（`TML`、`AEL`、`DRL`、`EAL`、`ISL`、`KTL`、`SIL`、`TCL`、`TKL`、`TWL`），分兩階段完成：Stage 2A（PR #14，已合併入 `main`）交付通用 DAG 10 公理物理引擎與 10 綫配置；Stage 2B 交付前端 10 綫切換器、Y 型分岔／可摺疊馬場並聯雙軌圖、PWA `shell-v16` 升版及雙視口 DOM 幾何驗收。

### Stage 2B — 前端 10 綫切換與分岔／馬場 SVG UI
- **10 綫切換列與狀態隔離**（[index.html](index.html)、[assets/app.js](assets/app.js)、[assets/app.css](assets/app.css)、[assets/helpers.js](assets/helpers.js)）：
  - 頁首新增橫向緊湊可捲動 10 綫膠囊列 `#line-bar`，讀自 `data/lines/index.json` 並套用港鐵標準色；支援 `?line=XXX`、`#XXX` 與 `localStorage`（`mtr-traffic-line`）記憶，預設維持 `TML`。
  - 每次切換以 `AbortController` ＋ `switchGen` 取消並忽略在途舊請求，徹底重置 `feed`、`network`、`model`、`edgeTracker`、`tracker`、`measuredHeadways`、快跳站選單、標題與方向欄（例如 `DRL` 顯示 `往欣澳／往迪士尼`），零跨綫殘留。
- **全面去 TML 硬編碼與 WCAG 主題調色**（[assets/line-meta.js](assets/line-meta.js)、[assets/strings.js](assets/strings.js)、[assets/station-card.js](assets/station-card.js)、`data/lines/*.json`）：
  - 補齊公開隧道／大橋標示（`tunnels`：`大欖隧道`、`過海隧道`、`畢架山隧道`、`東區海底隧道`、`西區沉管隧道`、`青馬大橋`、`南風隧道`）及 `tools/validate_data.mjs` 驗證。
  - 新增 `linePalette()` 針對全部 10 綫 × 日間／夜間兩套主題自動調整亮度，確保描邊對底色 ≥ 3:1、欄頭墨色對底色與 14% 着色 ≥ 4.5:1、作用中膠囊字色 ≥ 4.5:1。
  - `KTL WHA`、`TKL POA`、`DRL SUN/DIS` 顯示 `單月台` 徽章；`AEL AIR` 顯示 `1/3月台`／`2/4月台` 雙側月台提示；多轉乘大站（`ADM`、`CEN`、`HOK`）自動縮為 2 字簡稱避免撞倒數欄。
- **Y 型分岔與可摺疊馬場並聯軌**（[assets/line-meta.js](assets/line-meta.js)、[assets/app.js](assets/app.js)）：
  - `TKL`（`TKO → HAH–POA / LHP`）與 `EAL`（`SHS → LOW / LMC`）主幹直落、支綫於右側縮排並以平滑三次貝茲彎軌連接；分岔／短程列車副欄顯示目的地提示（如 `往康城`、`往落馬洲`、`往調景嶺`）。
  - `EAL` `RAC` 馬場並聯軌於非賽馬日自動摺疊（15 站，零空軌、零誤報）；賽馬日展開於 `SHT`–`UNI` 之間（16 站），一般列車行 `FOT`、馬場列車行 `RAC` 互不重疊。
  - `lib/mtr-feed.js` 支援 `AbortSignal` 取消與黑屏計數；半數以上非可選站出現 `curr_time="-"` 時顯示「港鐵暫停更新此綫實時資料」；出現真實 `isdelay="Y"` 顯示延誤提醒。
- **可選離線重放模式**：支援 `?replay=<url>` 讀取 `.jsonl.gz` 考卷驗證分岔、`RAC` 展開／摺疊、極密班距、`DRL` 黑屏橫幅與 `AEL` 雙側月台。
- **PWA 快取升版**：`sw.js` 升至 `mtr-traffic-shell-v16`，預快取 `assets/line-meta.js` 與全部 `data/lines/*.json`（保留 `data/tml-network.json` 向下兼容，`tools/fixtures/` 嚴格排除在外）；`BUILD.version` 升至 `"0.9.0"`；同步更新 `tools/validate_sw.mjs`、`tools/validate_model.mjs`、`docs/APP.md`、`docs/ALGORITHM.md`。

### Stage 2A — 多綫 DAG 10 公理引擎（PR #14）
- 6 個核心模組（`mtr-schedule.js`、`mtr-network.js`、`mtr-feed.js`、`tml-model.js`、`mtr-occupancy.js`、`tml-motion.js`）擴展至 10 條重鐵綫；`valid="N"` 全局保留（僅 `AEL` 回報）；共用主幹維持單一隊列差分佔用與 1D 保序 DP。
- TML 8 段考卷零倒退（**84 → 82**，硬紅線全 `0`）；新增 9 段多綫黃金考卷（合計 **51 / 90**，硬紅線與 `speed` 全 `0`）。

## [0.8.1] - 2026-12-18

本節係 PR #11 merge `0.8.0`（`5f61ddc`，shell v14）入 `main` 之後、呢條分支全部未入 `main` 嘅改動：**總站物理折返備車**、**進站 `visualStandoff` 距離**、**手機膠囊避讓**、**早繁爬坡班距修復**，連同十公理尺同引擎嘅**離站轉態對齊（release semantics）**源頭修正，以及公理 ⑩ 豁免嘅 **per-run-id 收緊**。快取升做 `mtr-traffic-shell-v15`，activate 時刪走舊版，手機端保證收到新繪畫邏輯。審計全程數字見下面 0.8.0 節「接管後 60 小時全量複審」 subsection 加本節最後一條。

### 總站物理折返備車（[lib/tml-motion.js](lib/tml-motion.js)、[lib/tml-model.js](lib/tml-model.js)）
- **折返實體交接（`turnaroundTermini()`）**：一架車到達總站（`arrived`）而同一個月台有反向 `wait` 備車未連折返鏈時，按「同月台優先、再輪最舊」把實體車交俾佢——到站車順勢變成下一班出發，唔會滯留蒸發，亦唔會喺對向無中生有彈新車。總站 `wait` 顯示時限 `SHOW_WAIT_TERMINUS_SEC = 360` 秒。
- **總站備車窗（`originStaging()`／`originStageMin()`）**：出發格讀到 `ttnt ≤ min(實測班距, 5)`（下限 3 分鐘）嘅車以備車狀態喺總站上畫，令 `2 → 1 → 0` 轉零嗰一刻月台企住嘅係一架已有嘅車，唔係突然彈出。

### 早繁爬坡班距修復（同檔）
- 備車窗跟**實測班距**縮放而非固定值：12-14 早繁爬坡段班距由 5 分鐘逐步收到 2.3 分鐘，固定窗會令備車太早、出發太密，造成貼尾同月台阻塞；`originStageMin = max(3, min(5, 班距))` 將窗鉚住線鐘本身，考卷 `mon-rampup-06` 段十公理全綠。

### 進站 stand-off 同膠囊避讓（[lib/tml-motion.js](lib/tml-motion.js)、[assets/app.js](assets/app.js)）
- **引擎 `APPROACH_STANDOFF_KM = 0.28`**：中間站新鮮板仲讀 nearest ≥ 2 分鐘時，同方向車被 `standoffCap` 鉗喺該站上游至少 0.28 km（同段口鉗位取較緊者），從機制上杜絕箭嘴貼空月台。
- **繪畫 `CHIP_CLEAR = 17 px`**：線速 24 px/km 之下 0.28 km 只有 6.7 px，比月台膠囊 ±7 px 帶薄——完全合規格嘅站外車丸喺手機 1:1 px 下會整粒蓋住空站膠囊，屬繪畫比例撞車。`syncTrains()` 改做單一有序 pass：先維持同向車丸 ≥ 21 px，再將 `run` 車丸推離最近非自身膠囊至 ≥ 17 px（丸徑 9 ＋ 帶高 7 ＋ 1 px 氣位）；只准自己所屬嘅 `dwell`／`wait` 站覆蓋。真實 390 px 佈局 DOM 量度：所有 `run` 車丸距最近膠囊 ≥ 17 px、同向最小距 26 px。

### 離站轉態對齊＋公理 ⑩ per-run-id 收緊（[tools/audit-replay.mjs](tools/audit-replay.mjs)、[lib/tml-motion.js](lib/tml-motion.js)）
- 60 小時複審將 ⑨⑩ 歸零嘅三個源頭修正（引擎總站板持有、尺 ⑨ 出發分鐘寬限、尺 ⑩ 離站轉態豁免）詳見 0.8.0 節「接管後 60 小時全量複審」。
- **本節新增：豁免由「站＋方向＋終到站」收緊做 per-run-id**——宣布 `ttnt ≤ 1` 嗰一刻，尺把豁免即時綁到條格望住嘅單一架車（同方向、同終到、`to` 指向該站、最貼近者），尾車喺 138 秒班距下唔能借前車宣布過帶。收緊後 8 考卷 **84/160**（分項 7／4／0／8／0／0／5／60／0／0）與 60 小時全量 **716**（逐公理、逐 kind 同收緊前一模一樣）**零反彈**，證明過去 59 宗豁免全部屬於被宣布嗰一架車。設計見 [docs/ALGORITHM.md](docs/ALGORITHM.md)「離站轉態對齊」。

### 版本與驗證
- `sw.js`：`mtr-traffic-shell-v14 → v15`（[tools/validate_sw.mjs](tools/validate_sw.mjs) 同步，殼覆蓋 24 檔）；`assets/app.js` `BUILD.version = "0.8.1"`；[docs/APP.md](docs/APP.md) 檔案結構更新。
- 6 個驗證器（data／no_internal_data／sw／model／feed_errors／proxy）全部 0 ✗；改動模組 `node --check` OK；十公理閘門考卷 **84/160** 全過（③⑤⑥／speed 絕對零，⑨⑩ 雙零）。

## [0.8.0] - 2026-12-17

手機實機測試（2026-12-16 06:06:19 與 06:06:57 HKT，非繁忙班距 6.7 分鐘）證明 `0.7.0` 嘅底層仍然係「無狀態估鏈 ＋ 補丁疊補丁」：SIH `2,8` 與 TIS `6,12` 兩塊板同時證明 SIH→TIS 區間**零架下行車**，畫面卻連續兩輪畫緊一架往烏溪沙嘅車喺段中（區間行駛中幽靈車）；KSR 由 `3,8` 變 `2,8` 令畫出嘅車**向後倒車**；而審計把尺本身亦漏量咗呢兩類過犯。本版**冇加任何小修小補**：將 `lib/tml-motion.js` 由「每輪獨立估鏈再貼補丁」重寫為**物理狀態引擎**（觀測層／配對層／運動濾波層），並先喺階段一把八條物理公理寫入判卷器、將 `0.7.0` 喺同一把尺下嘅基線鎖定，先至改畫圖嘅嘢。對外介面（`assets/app.js` 所讀嘅 `runs`／`frame()`）完全兼容，`nosePlan()` 搶位、兩輪幽靈撤離／`retreatToBoard()`、30 分鐘盲滑行全部刪走。

### 考卷與基線（階段一，已單獨 commit `a502e89`）
- **判卷器補尺**（[tools/audit-replay.mjs](tools/audit-replay.mjs)）：由 5 項擴充至 **8 條物理公理**，逐一對應 `counts` 鍵——① `disappearance` 中途突消失、② `missingTrain` 漏畫實車、③ `ghostStop` 幽靈泊站、④ `duplicateBunching` 同向貼尾重複、⑤ `terminusTurnaround` 總站折返故障、⑥ `backwardJump` 向後倒車、⑦ `movingGhost` 區間行駛中幽靈車（`board-void` 板讀空／`void-segment` 區間鎖定證明無車）、⑧ `segmentConservation` 區間守恆（`speed` 瞬移超速／`under` 慢過線鐘／`over` 追過線鐘）。
- **觀測層差分證明抽出**（[lib/mtr-occupancy.js](lib/mtr-occupancy.js)）：相鄰看板差分與區間鎖定多站定位抽做獨立模組，判卷器同畫面用同一份證明，唔再各寫一套寬鬆判據。
- **判卷器自我修正**（[tools/audit-replay.mjs](tools/audit-replay.mjs)）：`movingGhost` 嘅板讀空檢查加入一個公平豁免—**月台板永遠唔會列自己作為終到站嘅車**，所以一張對 `dest = 該站` 嘅車沉默並唔係反證。呢條豁免同差分與幽靈泊站檢查早已做嘅 carve-out 一致；冇呢條豁免，`0.7.0` 同 `0.8.0` 都會被虛報（基線數字因此喺同一把尺下重新量度，冇沿用階段一 commit 嘅舊值）。
- **基線（8 段考卷 797 輪，同一把最終尺）**：`0.7.0` 合計 **4,533**——中途突消失 15／漏畫實車 5／幽靈泊站 0／同向貼尾重複 6／總站折返 0／**向後倒車 1,788**／**區間行駛中幽靈車 992**（板讀空 914、區間證明無車 78）／區間守恆 1,727（瞬移 975、慢 77、追 675）。60 小時全量（9,376 輪）合計 **28,229**，其中倒車 **13,266**、行駛中幽靈車 **2,839**（板讀空 2,538、區間 301）。

### 物理狀態引擎（階段二，[lib/tml-motion.js](lib/tml-motion.js)、[lib/mtr-occupancy.js](lib/mtr-occupancy.js)；設計見 [docs/ALGORITHM.md](docs/ALGORITHM.md) 第 4a／4b／4c 節，決策見 [docs/DECISIONS.md](docs/DECISIONS.md) **D14**）
- **觀測層**：每輪先由相鄰兩站新板做**差分佔用**，再由區間鎖定將一架車定位到跨多站嘅可證區間。**板讀空嘅區間由機制本身覆蓋**——`limits()` 第 ② 層天花板直接將落點鉗喺段口（`mouth`）或留空，唔再需要「畫完先發現係幽靈再撤走」呢類補丁。大欖隧道 2026-12-16 早上尖峰 2.3 分鐘密班由差分逐段精確計數；線鐘改用**穩健中位數**，單次壞讀數唔再拖爆速度上限。新讀 `ttnt = 0` 一律先泊站、後由證據證明離站，絕唔會變成空月台上嘅幽靈圓點。
- **配對層**：以 **1D 保序全域動態規劃**（`monotoneMatch()`）取代貪婪配對——全線一次性配對、唔准越車、ID 穩定；`foldTwins()` 確保**一架車一個點**（`TWIN_REACH_KM = 0.6`，同一個月台 8 秒內讀到兩格相差 >5 秒先算反證）。新生只准喺總站、合法車廠短程終到（`dest = TAW/HUH/TIS`）或冷啟動；退出只准喺看板證明消失之後（`EVIDENCE_MS = 200s`、`BLIND_MAX_MS = 360s`）。
- **運動濾波層**：`x(t+Δt) = x(t) + v·Δt`，喺 `update()` 與 60 fps `frame()` 兩處都受 `0 ≤ v ≤ v_max` 約束。觀測落喺前面→平滑追趕，速率上限 `RATE_MAX = 1.35` 倍巡航；觀測落喺後面→**永不倒車**（`into = max(disp, want)`），只做減速至慢行／停車等證據追返。五層天花板依序為：新板月台持有、區間證明空置、新隊列入站否決（鉗到段口）、自身 `intoMaxMs`、狀態間距（`SAFE_SPACING_KM = 0.25`），另加已證明淨空下限。
- **模型新增兩個訊號**（[lib/tml-model.js](lib/tml-model.js)）：`revision()`（線上學習每改一次跳段時間就＋1，派生表按佢做快取失效，唔會凍結過時快照）與 `peakSpeedKmh(from, to)`（`profile` 有加速／制動段，所以速度上限要照**峰值巡航**量而非平均—淨係封平均速會令 60 fps 每幀繪製嘅公里超出承諾嘅上限）。
- **`platformPublishes()`（[lib/tml-motion.js](lib/tml-motion.js)）**：`dwell` 係一條「我喺呢個月台」嘅聲明，只有該站**本輪新鮮**嘅板可以批出；批唔到就即刻改寫做 `run` 箭嘴。呢條規則將「幽靈泊站」由 `0.7.0` 未加 carve-out 前嘅 24／13 個壓到 **0**。

### 手機實測兩輪寫成永久回歸（階段三，[tools/validate_model.mjs](tools/validate_model.mjs)）
- 06:06:19 與 06:06:57 兩輪真實看板（`{TUM:[6,13], SIH:[2,9], TIS:[0,6], LOP:[3,9], YUL:[5,11], KSR:[3,8]}` → `{SIH:[2,8], TIS:[6,12], YUL:[4,11], KSR:[2,8]}`）以硬斷言入檔：SIH→TIS 兩輪都必須判為空、YUL→KSR 嗰架車只能嚴格向前。
- **反向對照**：同一個場景餵畀 `0.7.0` 引擎會失敗，證明呢條回歸真係捉到手機報嘅 bug，而 `node tools/validate_model.mjs` 而家 **0 ✗**（幾何、單調運動、校準、班距、幀率無關性、追蹤身分、手機兩輪回歸全過）。

### 雙重壓測結果（階段四）
- **8 段考卷 797 輪**：合計 **4,533 → 238（−94.7%）**。倒車 **1,788 → 0**、區間行駛中幽靈車 **992 → 5（−99.5%，全部係 `board-void`，`void-segment` 歸零）**、區間守恆 **1,727 → 209**（瞬移 975→145、慢 77→55、追 675→9）、中途突消失 **15 → 7**、總站折返與幽靈泊站維持 **0**。
- **60 小時全量 9,376 輪**：合計 **28,229 → 1,573（−94.4%）**。倒車 **13,266 → 0**、區間行駛中幽靈車 **2,839 → 166**（板讀空 2,538→120、區間 301→46）、區間守恆 **11,943 → 1,359**（瞬移 9,410→837、慢 531→383、追 2,002→139）、中途突消失 **92 → 25**、漏畫實車 **47 → 8**、同向貼尾重複 **30 → 15**、總站折返 **12 → 0**（WKS 117,429 次檢查／TUM 116,840 次檢查，`excess-wait` 與 `slot-collision` **皆為 0**）。
- **區間證明覆蓋率**：485,960 次區間檢查得 **527 次無法證明**（下行 242,980 檢查／242,693 證明／287 無法；上行 242,980／242,740／240），即 **99.89%** 嘅區間狀態有公開板直接支撐。
- **畫面密度**：平均每輪繪製列車 60 小時 **27.70 → 25.34**、8 段考卷 **33.73 → 31.02**。少畫咗嘅係板讀空期間被刪走嘅幽靈車，唔係實車——漏畫實車同時由 47 降至 8。

### CI 閘門、快取與文件
- **八公理閘門納入 CI**（[.github/workflows/test.yml](.github/workflows/test.yml)）：觸發改為**所有 `pull_request` ＋ `push`（`main` 與 `refactor/*`）＋ `workflow_dispatch`**；重放步更名為「Eight-axiom replay gate on golden fixtures」，斷言考卷 8 段、`ghostStop`／`backwardJump`／`terminusTurnaround` 三項**絕對零**，並上限閘住 `disappearance ≤ 12`、`missingTrain ≤ 12`、`duplicateBunching ≤ 12`、`movingGhost ≤ 30`、`segmentConservation ≤ 350`、總量 `≤ 420`。同一档 `0.7.0` 會喺 **8 項之中嘅 5 項**直接失敗。`tools/fixtures/` 唔入 `sw.js` 預快取嘅斷言保留。
- **升版 v0.8.0**（[sw.js](sw.js) `mtr-traffic-shell-v14`、[tools/validate_sw.mjs](tools/validate_sw.mjs)、[assets/app.js](assets/app.js) `BUILD.version`）：快取清單補入新模組 `lib/mtr-occupancy.js`，驗證器回報 **shell 覆蓋 24 個載入檔案**。
- **文件同步**（[docs/ALGORITHM.md](docs/ALGORITHM.md)、[docs/APP.md](docs/APP.md)、[docs/DECISIONS.md](docs/DECISIONS.md)）：第 4 節全面改寫為三層物理狀態引擎（含 `limits()` 五層天花板次序、`platformPublishes()`、`foldTwins()` 判據），第 2 節將 `matchMonotonic` 更名做 `monotoneMatch()` 並註明估鏈只作候選；新增「v0.8.0 八條物理公理與審計閘門」一節（①–⑧ 對應表＋手機兩輪回歸＋ CI 描述）；`0.4.1` 舊機制標明已被第 4 節取代；D14 記錄係次重寫修訂咗 D2／D8／D9。
- **全部驗證通過**：6 個驗證器（data／no_internal_data／sw／model／feed_errors／proxy）0 ✗、ES module 語法檢查（`assets/*.js`、`lib/*.js`、`sw.js`）與 `tools/*.py` `py_compile` 全部 OK、`workflow` YAML 可解析。

### 接管後 60 小時全量複審（2026-12-18，遠端 `c1203e8` ＋ 本輪源頭修正）
- **接棒狀態**：PR #11 已喺 2026-12-16 merge（headRef `5f61ddc`）；`c1203e8`（十公理判卷尺 ＋ CI ten-axiom 閘門）喺 merge 之後直接推上分支，**冇入 `main`、亦唔喺任何 open PR**——唔係 CI 漏跑：push event 照常觸發並綠燈（run `49936458593`），閘門線同本地重放一字不差：`8 fixtures / 797 rounds, total=93/160`。
- **三代 60 小時全量（9,376 輪）原始數字**（每代用其當其時嘅尺；⑨⑩ 由 `c1203e8` 先存在）：

| 尺世代 | 總數 | ① 中途突消失 | ② 漏畫實車 | ③ 幽靈泊站 | ④ 貼尾重複 | ⑤ 總站折返 | ⑥ 倒車 | ⑦ 行駛幽靈（板空／段證） | ⑧ 區間守恆（瞬／慢／追） | ⑨ 總站在位 | ⑩ 進站距離 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `a502e89`（0.7.0） | **28,851** | 92 | 47 | 0 | 30 | 12 | 13,266 | 2,807（2,552／255） | 12,597（9,410／1,390／1,797） | — | — |
| `3184211` | **1,573** | 25 | 8 | 0 | 15 | 0 | 0 | 166（120／46） | 1,359（837／383／139） | — | — |
| `c1203e8` | **774** | 23 | 4 | 0 | 10 | 0 | 0 | 169（123／46） | 513（3／382／128） | 5 | 50 |
| 本輪修正後 | **716** | 23 | 4 | 0 | 10 | 0 | 0 | 165（119／46） | 514（3／383／128） | **0** | **0** |

- **⑩ 全部 50 宗（考卷 9 宗同此）**：用加咗逐宗診斷嘅除錯尺對住原板 trace 逐案分類，**50/50 全部係「離站轉態」**——目標站喺最近兩個輪詢週期內曾經以 `ttnt ≤ 1` 宣布同一班服務，其後嘅膠囊重疊係引擎離站語意帶出嘅「緊喺度出發」（例：2026-12-12 14:04–14:06 `m250` 喺 TIS，該板連讀 `WKS@0` 三輪後沉默，畫面車丸喺 2 分鐘內横過帶）。冇一宗係板無記憶嘅貼空站——屬**把尺漏處理轉態**，源頭修復喺尺：公理 10 加入 ≤160 s 離站宣布豁免（見 [docs/ALGORITHM.md](docs/ALGORITHM.md)「離站轉態對齊」）。
- **⑨ 全部 5 宗喺 TUM DOWN（12-13 05:52 與 10:36）**：05:52 係當日頭班車，板連同快取凍結咗 ~96 秒，引擎按線鐘照宣布嘅出發分鐘入段，尺讀到滯後 34 秒嘅 `@0` 格——宣布嘅分鐘已過，屬板滯後物理極限，尺補上出發分鐘寬限；10:36:07 則係引擎喺新鮮板仲讀 `@1`（出發 10:37:02）時已經入第一段——真偏離，源頭修復喺引擎：`commit()` 加入總站板持有（新鮮 `ttnt ≥ 1` 出發格未轉零唔准入段）。修正後兩類各自歸零。
- **手機視角膠囊重疊實測**：內建瀏覽器以真實 **390 px** 寬度重組圖版（live 27/27 站、49 架車），對 SVG 座標逐粒量度：修正前，完全合規格嘅站外車（0.28 km ＝ 6.7 px）粒心落入 ±7 px 膠囊帶內——線速 24 px/km 下膠囊帶（代表 ±292 m）比站外極限仲厚，屬**繪畫比例撞車**而唔係物理錯。`assets/app.js` `syncTrains()` 加入 `CHIP_CLEAR = 17 px` 迴避（丸徑 9 ＋ 帶高 7 ＋ 1 px 氣位；只准自己所屬嘅 `dwell`／`wait` 站覆蓋），修正後所有 `run` 車丸對最近膠囊中心距 ≥ 17 px、同向丸最小距 26 px、月台丸原位居中。像素截圖受 `NATIVE_BROWSER_VIEWPORT_UNAVAILABLE` 阻擋（面板未開），以上數字全部來自真實 390 px 佈局嘅 DOM 量度。
- **驗證**：8 段考卷 **93 → 84**（⑨⑩ 雙歸零，其餘七項一模一樣：7／4／0／8／0／0／5／60），ten-axiom 閘門連總量 **84/160** 全過；60 小時全量 **774 → 716**；6 個驗證器（data／no_internal_data／sw／model／feed_errors／proxy）全部 0 ✗；改動檔（`lib/tml-motion.js`、`assets/app.js`、`tools/audit-replay.mjs`）ES module 語法檢查 OK。

### 誠實聲明
- **兩項考卷指標比 `0.7.0` 差**：`duplicateBunching` **6 → 9**、`missingTrain` **5 → 8**（day-13 貼尾 **0 → 1**）。根源係用戶要求嘅**唔准倒車公理**：一旦某次誤配將一點放到前邊，`into = max(disp, want)` 就將佢凍結喺度，之後由證明存在嘅月台佔用者追貼佢尾部。`0.7.0` 所以睇落「乾淨」，係靠倒返車將個位拖後——正正係手機報嘅 bug。呢個取捨係故意揀「唔准倒車」。
- **剩餘 `movingGhost` 5 個（考卷）／166 個（全量）全部係 `board-void`，且都有原板證據**。例如 `2026-12-12 14:01:31` `m8` 駛入 ETS 尚 2.4 分，該板讀 nearest=5 分（差 2.6 分，少過一個班距）；`2026-12-13 00:05:59` `m37` 駛入 SHM 尚 0.0 分、該板 nearest=6 分。呢類係板本身被截到分鐘、加上讀數之間 20 秒空檔帶出嘅邊界效應，唔係無證據嘅幽靈車——`void-segment`（區間鎖定明確證明段內無車卻畫車）喺考卷已歸零。
- **樣本規模**：8 段考卷 797 輪 ≈ 連續 2.8 小時重放；60 小時／9,376 輪係 Mac mini 錄影（`~/mtr-recordings/`，**唔入 git**）。兩者絕對數唔可直接互比，本節只比較**同一把最終尺下嘅前後**。
- **實機截圖未取到**：係次驗證用本地預覽（真實 1320×800 視窗、合成自公開考卷嘅尖峰看板餵入真實 UI）以 DOM 量度取代像素截圖——Qoder 內建瀏覽器嘅可見 surface 未開啟（`NATIVE_BROWSER_VIEWPORT_UNAVAILABLE`），像素截圖被系統擋住。**已量到嘅嘢**：27 站行全部建成、50 個列車膠囊全部可見（42×42 CSS px 觸控目標、無零尺寸、無離屏）、上行車全部企喺同一條軌道 x、下行車喺第二條；5 個 `dwell` 圓點**每一個**對應行嘅該方向班牌都以「即將」開頭（即 `ttnt = 0` 嘅公開證據），冇任何圓點企喺板冇講有車嘅月台；45 個 `run` 箭嘴有 13 個貼喺站線附近但仍係箭嘴——正正係 `platformPublishes()` 應該帶出嘅效果（板未批停站就唔畀變圓點）。**未做**：手機尺寸／觸控模擬嘅像素截圖、`0.7.0` 估鏈常數敏感度掃描喺新引擎嘅重做。

## [0.7.0] - 2026-12-16

本分支由源頭重構列車追蹤、看板分鐘定位、同向貼尾合併同總站折返格位。原本記錄做 `0.5.3`、`0.5.4` 嘅兩段係同一條未發佈分支嘅中間里程，依家合併做 **0.7.0**，置於已發佈嘅 `0.6.0` 之上；合併只帶入 `lib/tml-motion.js`、`assets/train-schedule.js`、`tools/audit-replay.mjs`、`tools/fixtures/`、CI 閘門同文件，**27 站出口與地標校準、公開車費／輕鐵／接駁巴士、日／夜主題切換、快速跳站等 `0.6.0` 功能一律原樣保留**。

喺 Mac mini 全量 60 小時（9,376 輪）審計暴露嘅四個結構性源頭逐一重寫：定位、貼尾合併同總站格位。黃金考卷同時由 6 段擴充至 **8 段**（新增 `mon-rampup-06.jsonl.gz`、`mon-evening-21.jsonl.gz` 兩段最嚴重嘅過渡時段），本地單程重放共 **797 輪**。

### 考卷與基線
- **基線（HEAD，8 段合併重放）**：中途突消失 **190**、漏畫實車 **202**、幽靈停站 **0**、同向貼尾重複 **7**、兩端總站折返異常 **1,039**，合計 **1,438**。
- **本輪結果**：**15 / 5 / 0 / 6 / 0**，合計 **26**（−98.2%）。幽靈停站紅線全程維持 **0**，`isGhostRun` 嘅定義冇鬆動過。

### 判卷器修正（Step 0）
- **按檔案起始鐘點排序 + 每個新檔／跨檔時序跳變強制重置追蹤器**（[tools/audit-replay.mjs](tools/audit-replay.mjs)）：舊版按檔名順序餵入，而各段錄影時序並唔係檔名序（例如假日離峰比平日繁忙早成兩日），加上非遞增時間被 `prevNow + 1` 鉗住，會令成段舊錄影被當成同一時刻重放、追蹤器永不重置而虛報大量重複。改為讀每檔首筆記錄嘅 `recordedAt` 排序，並喺每轉新檔或 `|ms - prevMs| > 180s`（任意方向）時清空 `edgeTracker`／`tracker`。記錄檔重設數 `fileResets` 亦納入報告。

### 列車身分守恒（Step 1A）
- **去重保留較資深感別**（[lib/tml-motion.js](lib/tml-motion.js) `dedupeRuns`）：實體車一時裂成兩條鏈時，存活嗰條改用較早 `createdAt`（或揀中）嘅 ID，唔再「最新讀數優先」，避免畫面正畫緊嘅車蒸發再喺隔籬重新派號。
- **幽靈判定只殺泊站圓點同純滑行無新證**（`isGhostRun`）：`phase = run` 分支加入證據過期條件（`ms - seenAt > FRESH_EVIDENCE_MS`），令一 Hop 之外、本輪先讀過看板嘅真實車唔會被正常班牌延遲誤殺；泊站（`dwell`／`wait`／`arrived`）幽靈檢查維持嚴格，零幽靈停站紅線保持 0。
- **量度**：中途突消失 **207 → 173**、漏畫實車 **217 → 164**、同向貼尾重複 **11 → 10**、幽靈停站維持 **0**；平均每輪繪製列車由 32.8 升至 34.4。

### 看板分鐘定位（Step 1，[lib/tml-motion.js](lib/tml-motion.js)）
- **`nearestNose()`／`nosePlan()`**：每輪為每架車搵佢**自己最接近此刻嘅公開月台分鐘**（只採本輪新鮮讀數 `FRESH_EVIDENCE_MS` 以內），前後兩個方向都改時鐘——向前追趕嘅上限 `NOSE_ADVANCE_MAX_MS = 150s`，並由 `nosePlan()` 前排優先領取，一個月台分鐘只歸一架車；**領取前已經檢查安全間距**，唔准任何一分鐘將車貼到同方向前車 `SAFE_SPACING_KM` 以內（總站月台除外）。佈局事後先拉開就會強迫倒車，所以判據放喺領格之前。
- **落點置於停站正中**：`ttnt = 0` 代表車喺月台上，時鐘設喺 `cum + DWELL_SEC / 2`，唔再企喺「段／站」接縫——接縫會畀模型畫成仲未入站嘅箭嘴，相位錯，而且繞過所有檢查泊站圓點嘅規則。
- **`retreatToBoard()`：否決落點，唔刪身份**：舊行為係幽靈檢查一觸發就將成架車由 `runs` 拎走，正正係「中途突消失」嘅發動機（全量審計 576 次入面好大一部分咁黎）。依家以 15 秒步長、最長 150 秒退回一個新板唔反對嘅落點；撤離額外適用較嚴嘅規則——唔單止唔准泊喺新板讀 `≥ 3` 分鐘嘅空月台，連喺嗰個月台讀空期間把箭嘴插入都唔准。兩輪掃描（先嚴格、後用共用幽靈規則）保證一次壞擬合唔會再令車蒸發。
- **尾段與中途單格起載（`singleReadingCounts()`）**：駛入總站前最後三個站（`TSH/HEO/MOS → WKS`、`TIS/SIH → TUM`）同一個讀到 `ttnt = 0` 嘅中途站單筆新證，皆准單獨起載／續蹤；但起載同改鐘一律受**本輪最接近嘅公開月台分鐘封頂**（`update()` 取 `max(fit.t0, nose.t0)`），所以過舊或被整分鐘截斷嘅讀數唔會將實車拉到新板證明係空嘅月台。呢一改動將烏溪沙尾三站嘅漏畫徹底歸零（基線 HEO 50／MOS 30／TSH 26 → 0）。
- **月台鎖定放行條件修正**：下一站嗰格鐘點要比該段通行時間再少過一個停站時長（`nextRemSec < runSec - DWELL_SEC`）先算「已經離站」；淨係「而家走啱啱趕切」屬於鐘點追緊、唔係車喺郁，唔可以因此取消一個新板仍然讀 `ttnt = 0` 嘅月台。車正泊緊新板確認嘅月台時，同一個月台嘅分鐘亦唔再改佢嘅時鐘。

### 同向貼尾物理硬合併（Step 2，[lib/tml-motion.js](lib/tml-motion.js)）
- **`TRAIN_LEN_KM = 0.15`**：八卡電動列車車身約一百五十米，同方向兩條鏈嘅落點距少過一架車身就係同一架車被拆開——即使用公開格相差幾分鐘、甚至板只列 `2.0 m`（星期一尖峰 `gap = 0.000 km` 嗰類）都直接合併，保留較資深 ID。
- **但唔准用防貼尾鉗位本身作為證據**：鉗位會將真跟車停喺 `SAFE_SPACING_KM` 邊緣，該帶（0.15–0.25 km）要合併必須另外滿足「同輪冇共站相差 ≥ 45 秒嘅兩班鐵證」（`distinctBoardProof`），否則會誤殺真車——驗證器嘅「單次漏讀兩車都要存活」場景正正就係踩喺呢條線上反映出來。

### 總站折返與出發格位（Step 1B／Step 3，[assets/train-schedule.js](assets/train-schedule.js)）
- **出發格 1 對 1 順序配對，移除固定視窗截斷**（[assets/train-schedule.js](assets/train-schedule.js)）：`returnLeg()` 改寫為將對向月台建模為出發格，一次性錨定真實公開讀數，依 `arriveTerm` 升序 1 對 1 分配，每格相隔 ≥ `MIN_SLOT_MS = 30s`。公開列只有落喺一個班距（`boardTol`）內先算呢架車、超出即屬後續班車（根除虛報 15–90 分鐘折返）；班距外推錨點唔隨配對進度前移（根除長隊漂移），並受全綫通行班距下限約束。刪除已失效嘅 `SCHED_HORIZON_MS`／`CADENCE_STALE`。
- **量度**：兩端總站折返異常由 **8,241 降至 28**，WKS 與 TUM 嘅「過長等待」組件皆為 **0**，其餘只餘同向貼尾衍生嘅極少數 slot 碰撞。
- **`wait@term` 同 inbound 格位統一經同一個 `outwardLeg()` 佔格機制**，徹底消除撞格；`firstSlot(lo, want)` 配 `grid - want <= beatMs` 與 `MAX_GRID_BEATS = 4` 約束外推步數，消除過長等待。
- **量度**：兩端總站折返異常 **1,039 → 0**，WKS 與 TUM 嘅 `excess-wait` 同 `slot-collision` **皆為 0**（基線 wait 446/548、clash 27/18）。

### CI 閘門、快取與文件
- **黃金考卷重放納入 CI**（[.github/workflows/test.yml](.github/workflows/test.yml)）：新增兩步——斷言 `tools/fixtures/` 唔喺 `sw.js` 預快取清單（防止成 MB 原始錄影派給訪客），以及跑 `audit-replay` 並閘住兩個已歸零嘅硬指標（幽靈停站 = 0、總站過長折返 excess-wait = 0）作為回歸防線。
- **`audit-replay` 閘門升級**（[.github/workflows/test.yml](.github/workflows/test.yml)）：斷言考卷為 8 段；幽靈停站 = 0 維持絕對紅線；總站折返改為**同時閘住 `excess-wait` 與 `slot-collision`**（即 `counts.terminusTurnaround === 0`）；新增三項回歸上限——中途突消失 ≤ 20、漏畫實車 ≤ 8、同向貼尾重複 ≤ 8、總量 ≤ 36，防止任何「用消失換幽靈」嘅零碎改動。
- **Service Worker 升至 `v13` 與版本 `0.7.0`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)、[assets/app.js](assets/app.js)、[docs/APP.md](docs/APP.md)）：`0.6.0` 已佔用 `v12`，本版喺佢之上加一；原本記錄做 `0.5.3`／`0.5.4` 嘅快取號（`v12`／`v13`）合併至此。
- **文件同步**（[docs/ALGORITHM.md](docs/ALGORITHM.md)）：第 4 節補寫看板分鐘定位（`nearestNose`／`nosePlan`／`retreatToBoard`）、車身長度硬合併判據、尾段單格起載與月台鎖定放行條件；第 2／6 節改述出發格折返同身分守恒規則，並移除 `SCHED_HORIZON_MS` 假設條目。

### 樣本規模與常數敏感度（誠實聲明）
- 本地 8 段考卷合共 **797 筆記錄 ≈ 連續 2.8 小時**嘅真實重放（跨日牆鐘 55 小時唔等於重放時長），**唔係** Mac mini 嗰次 9,376 輪／60 小時全量；兩者絕對數唔可直接對比，本節只比較**同一套本地考卷嘅前後**。
- 常數敏感度以本地樣本掃過：`NOSE_ADVANCE_MAX_MS` 60/100/150/240/600 s → 33/32/31/31/31；`NOSE_KEEP_KM` 0.35/0.5/0.65/0.8/1.0 → 33/31/34/27/40；`RETREAT_STEP_MS` 10/15/25 → 31/31/33；`TRAIN_LEN_KM` 0.15/0.25 → 26/27。揀 0.5／0.15 而唔係 0.8 嗰個 dip，係為咗唔將 797 輪樣本嘅曲線擬合成規則；上述敏感度數字出自舊一版（無 `retreatClear`／無車身長度判據）配置，故與本輪 26 有少許出入，但相對趨勢一致。

## [0.6.0] - 2026-12-13

全面校準 27 站出口與周邊地標資料準確度、補充公開票價／輕鐵／港鐵接駁巴士與轉乘資訊，並加入日間／夜間主題開關、快速跳站、相鄰車站切換及介面可讀性升級（追蹤與折返演算法維持不變）。

### 資料準確度修復
- **跨站出口精準歸屬與大堂分叉過濾**（[tools/build_station_info.py](tools/build_station_info.py)、[data/tml-stations-info.json](data/tml-stations-info.json)）：
  - 多站體轉乘站改按聚落內最近成員計距，收回美孚站 `A` 出口（`百老匯街`）；
  - 結合 OSM `stop_area`／`station` 關係及共用綜合體字母邊界：柯士甸站嚴格只收 `A–F`（徹底剔除混入嘅香港西九龍高鐵站 `J、K1、K2、N` 等出口，並還原柯士甸站自身嘅 `A` 與 `F` 出口節點）；尖東站收齊共用行人隧道網 `J4、J5、L1、L3、L5、L6、N2、N3、N5`（同時阻擋尖沙咀站 `A–H、R` 滲入）；
  - 自動剔除已有 `X1/X2…` 編號子出口時嘅地下大堂分叉單字母節點（清除柯士甸 `B`、何文田 `B`）；
  - 移除過時 Overpass 鏡像，新增 IPv4 優先解析、官方 OSM API v0.6 分站 bbox 自動後備（連 `429` 退避重試）及地政總署圖磚重試，保留鑽石山新 `D` 出口與車公廟全套地標。
- **地標全半角正規化、去重除噪與零空白回填**（[tools/build_station_info.py](tools/build_station_info.py)）：將全角英數轉為半角（如 `Ｋ１１` → `K11`、`Ｔｈｅ ＹＯＨＯ Ｈｕｂ` → `The YOHO Hub`），過濾本站同名「XX站」、理工大學柱號與泛稱噪音；密集出口群喺最近分配後若不足 3 筆地標，自動由 `250m`（後備 `400m`）地標池回填最多 5 筆最近地標，全線 **175 個有座標 OSM 出口全部配有地標（共 1,364 筆，0 空白）**。

### 公開資料補充
- **站對站公開票價與預計車程**（[data/tml-stations-info.json](data/tml-stations-info.json)、[assets/station-card.js](assets/station-card.js)、[assets/app.js](assets/app.js)）：整合 `opendata.mtr.com.hk` 公開 `mtr_lines_fares.csv` 全線 351 組對稱站對（覆蓋全部 702 個起訖組合），站卡新增「車程與車費」區塊，任選目的地即顯示站數、公開軌距公里數、運動學／實時模型預計分鐘，以及八達通（成人／學生・小童／樂悠咭 60+／長者・殘疾）與單程票（成人／特惠）票價。
- **完整轉乘、輕鐵路綫與港鐵接駁巴士**（[assets/app.js](assets/app.js)、[assets/station-card.js](assets/station-card.js)、[tools/build_station_info.py](tools/build_station_info.py)）：主圖與站卡補齊新界西北 4 站（屯門、兆康、天水圍、元朗）**輕鐵**轉乘徽章與停靠路綫編號、5 站（含朗屏）**港鐵接駁巴士**可展開清單，以及柯士甸站往**高速鐵路（香港西九龍站）**與尖東站往**尖沙咀站**行人通道提示。資料檔體積維持 `202.3 KB`（gzip `34.3 KB`），低於 250 KB 上限。

### 主題開關、可讀性與 UX／UI 升級
- **日間／夜間主題開關（`#theme-toggle`）**（[index.html](index.html)、[assets/app.css](assets/app.css)、[assets/app.js](assets/app.js)、[assets/helpers.js](assets/helpers.js)）：首次造訪自動跟隨系統 `prefers-color-scheme`，點擊即時於日間淺色／夜間深色二態間切換並記憶於 `localStorage`（`mtr-traffic-theme`），配合 `<head>` 同步預載腳本防止首屏閃白，切換時即時重算 27 站膠囊對比色與瀏覽器 `theme-color`。
- **頁首快速跳站（`#station-jump`）與站卡上一站／下一站切換**（[index.html](index.html)、[assets/app.js](assets/app.js)、[assets/station-card.js](assets/station-card.js)）：頁首一鍵跳至任一車站並平滑捲動高亮開卡；站卡頂欄下方新增 `‹ 上一站` / `XX / 27` / `下一站 ›` 導覽列（支援鍵盤 `ArrowLeft`／`ArrowRight`），跨站切換時保留已選車費目的地以便比較。
- **版面與可讀性打磨**（[assets/app.css](assets/app.css)、[assets/app.js](assets/app.js)、[assets/station-card.js](assets/station-card.js)）：主圖轉乘徽章改用中文路綫名並按 WCAG 4.5:1 自動選墨色，加入站名至倒數欄微虛線導引線與懸停／開卡整列高亮；全頁倒數、班次分鐘、車費與距離統一套用 `tabular-nums` 等寬數字；地標加上類別標籤（`大廈／地點／街道／交通`），搜尋框支援 NFKC 全半角即時匹配。

### 快取、測試與文件
- **Service Worker 升至 `v12` 與版本 `0.6.0`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)、[assets/app.js](assets/app.js)）。
- **擴充靜態與模型驗證**（[tools/validate_data.mjs](tools/validate_data.mjs)、[tools/validate_model.mjs](tools/validate_model.mjs)）：新增 351 組票價對稱與上下限、輕鐵／接駁巴士、共用站體出口邊界、大堂分叉節點、零空白地標、全角字元清零、日／夜主題二態邏輯、NFKC 搜尋及 6 種轉乘徽章 WCAG 4.5:1 對比度斷言。
- **文件同步**（[docs/APP.md](docs/APP.md)、[docs/DATA.md](docs/DATA.md)、[NOTICE.md](NOTICE.md)）：補錄公開資料集來源與新介面元件說明，全倉庫維持相對路徑。

## [0.5.2] - 2026-12-12

修復石門實機同方向重複列車貼住入站，並升級車站卡頂欄為 70/25/5 真馬賽克＋深色站名 1px 對比描邊，以及「出 / EXIT」雙格出口指示牌。

### 修復
- **同方向重複列車去重**（[lib/tml-motion.js](lib/tml-motion.js)）：`update()` 新增 `dedupeRuns()`，共用幽靈檢查 `isGhostRun` 與站板前後兩班間隔 `freshBoardGap`。當同方向非總站列車（含已滑行舊鏈＋本輪新鏈，或被拆開嘅兩條鏈）時間距低於 `min(90s, headway × 0.45)`、軌距低於 `0.45 km` 且缺同輪兩班鐵證，或附近站板明顯顯示前兩班間隔遠大過該距離（例如石門上行 `1 / 7`）時，直接合併淘汰重複 run（優先序：非幽靈 ＞ 本輪新鮮配對 ＞ `activePickId` ＞ 讀數較多 ＞ 追蹤較久），防止靠 `SAFE_SPACING_KM` 並排貼住入站；淘汰時同時轉移 `passes` 與被選中 `id`。

### 視覺升級
- **站卡 70/25/5 固定種子馬賽克＋深色字 1px 對比描邊**（[assets/station-card.js](assets/station-card.js)、[assets/app.css](assets/app.css)）：取代原本單調格紋漸變，改按站色 HSL 同站碼 FNV-1a/Mulberry32 固定種子離線生成 16×5 inline SVG 馬賽克底圖（70% 主色、25% 過渡深淺鄰色、5% 高彩提亮點綴配細微磚縫）；深色字站頂欄（`data-ink="dark"`）加上 `paint-order: stroke fill`＋`1px` 淺色對比描邊／陰影，兼顧 Safari 與 Chrome 筆畫清晰度。
- **「出 / EXIT」雙格出口指示牌**（[assets/station-card.js](assets/station-card.js)、[assets/app.css](assets/app.css)、[assets/strings.js](assets/strings.js)）：純前端 CSS＋inline 幾何 SVG「出」字圖標重現雙格指示牌——左格 `#008647` 綠底「出 / EXIT」（設 `aria-hidden`、外層讀作 `出口 X`）、右格 `#0E1C26` 深藍黑底配 `#557488` 灰藍方塊白色粗體字碼（統一 `58×28px` 對齊地標、單雙字皆不換行不溢出，深淺主題加微邊框防融入背景）。

### 快取、測試與文件
- **Service Worker 升至 `v11` 與版本 `0.5.2`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)、[assets/app.js](assets/app.js)、[docs/APP.md](docs/APP.md)）。
- **新增第 7 節與馬賽克／出口徽章驗證**（[tools/validate_model.mjs](tools/validate_model.mjs)）：重現石門 `1 / 7`（`5.8 分` 班距）滑行＋新鏈、雙拆鏈與 `activePickId` 保護三情境，並斷言 27 站 × 4 色塊及其磚縫疊色均達 WCAG 大文字 **≥ 3.0:1** 與出口雙格牌對比 **≥ 4.5:1**。

## [0.5.1] - 2026-12-12

針對實機發現嘅兩個 bug 嘅緊急修復：短桌面視窗下車站卡頂部被頁首遮住，以及啟德空站畫出幽靈列車。

### 修復
- **車站卡頂欄被頁首遮擋**（[assets/app.css](assets/app.css)）：喺 1280×720 等短視窗（MacBook Safari）開卡時，站名同關閉 `×` 上半部會俾 sticky 頁首蓋住。將 `.scard` 層級由 `z-index: 20` 升至 `40`（高過頁首 `.top` 嘅 `30`，即高過所有 sticky 頁首元素），並把 `max-height` 由 `min(80vh, 760px)` 改為 `min(calc(100dvh - 128px), 760px)`（附 `100vh` 後備），預留頂底邊距，確保馬賽克頂欄、站名同 `×` 完整可見。
- **啟德空站嘅幽靈列車**（[lib/tml-motion.js](lib/tml-motion.js)）：深夜約 6.8 分班距下，啟德上下行月台皆空，畫面卻仍畫出一架停站點／入站箭嘴。根源係 `COAST_MS` 滑行窗口內，一條錯鏈或過期列車喺該站已被重新讀取、且即時車站板顯示最近班車仍遠（`ttnt >= 3`）時，照樣照舊畫出。於 `frame()` 新增「幽靈否決」：更新 `update()` 逐站板記錄即時最近 `ttnt`（`freshBoardNearest`），並喺輸出層剔除兩類矛盾標記——(1) 停喺中途站（非終站、非該車本身總站）但該站新讀板顯示最近班車 >= 3 分鐘嘅停站點；(2) 駛入某中途站，但該前向站新讀板嘅下一班遠過本身預計到達時間（> 90 秒且 > 1 分鐘）嘅入站標記。實車總係佢前向站板嘅下一班（`secsToNext` 貼住班板），亦會喺自己月台顯示 `ttnt = 0`，因此絕唔誤殺；冇被輪詢到嘅站沒有新讀記錄，故「單輪短暫漏讀滑行保護」完全不受影響。
- **專項回歸驗證**（[tools/validate_model.mjs](tools/validate_model.mjs)）：新增第 6 節，直接以 00:02 實測上下行讀數重現，斷言空啟德唔會画出幽靈停站點／貼站標記、滑行幽靈喺站板改讀為空後會被清除，同時驗證實車（前向站板確認嘅宋皇臺、真正 `ttnt = 0` 停靠、以及完全冇輪詢到時嘅單輪漏讀滑行）仍然保留。以 pristine HEAD 對照，呢三條幽靈斷言會 FAIL（`failed = 3`），修復後全部 PASS（`failed = 0`）。

### 快取與版本
- **Service Worker 升至 `v10`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)、[docs/APP.md](docs/APP.md)）：快取名由 `mtr-traffic-shell-v9` 升為 `mtr-traffic-shell-v10`。
- **版本號升至 `0.5.1`**（[assets/app.js](assets/app.js)）。

## [0.5.0] - 2026-12-11

27 站出口、無障礙出口對應與周邊地標搜尋（出口來自 OpenStreetMap，地標來自地政總署 Map API）；另有頁首天文台天氣列、刪除暫停掣同圖例冗字、短程車揀車標籤、車站卡懸浮馬賽克頂欄同揀車列分隔符。

### 新增
- **出口與周邊地標**（[data/tml-stations-info.json](data/tml-stations-info.json)、[tools/build_station_info.py](tools/build_station_info.py)、[tools/mvt.py](tools/mvt.py)）：27 站共 **176 個出口**（171 個有 OSM 座標、5 個只有港鐵代號而無座標），每個出口配對 250 m 內最近嘅地標（共 **1,252 筆**，冇配到嘅出口用 400 m 後備半徑）；**111 個出口**帶無障礙徽章。資料檔由 69.9 KB 增至 **179.4 KB（gzip 31.3 KB）**，維持原生 UTF-8 與 `ensure_ascii=False`。
- **站卡出口區塊**（[assets/station-card.js](assets/station-card.js)、[assets/strings.js](assets/strings.js)、[assets/app.css](assets/app.css)）：出口按自然序排列、可展開地標清單（附 `約 N m`）、無障礙徽章、頂部即打即篩搜尋框；無座標出口顯示「港鐵公開資料列出此出口，暫無座標」，無地標顯示提示而唔留白。
- **港鐵公開檔案卡**：車站內部佈局圖與車站周邊地圖改為純前端視覺卡（站色accent＋示意圖示＋`PDF` 標記，無外部圖片請求、離線可用），點擊喺新分頁開啟官方 PDF。
- **署名**（[NOTICE.md](NOTICE.md) 第 7 節、站卡底部）：地政總署「地圖資料由地政總署提供（Map from Lands Department）」與 OpenStreetMap ODbL 出口署名；並記錄本站唔渲染地圖、日後若渲染地圖必須補上 Lands Department 標誌。

### UI 同功能精簡（第二輪）
- **刪除暫停功能**（[assets/app.js](assets/app.js)、[assets/app.css](assets/app.css)、[index.html](index.html)、[assets/strings.js](assets/strings.js)）：移除「暫停／繼續」掣、`state.paused` 與相關樣式同字串，輪詢永遠顯示最新公開班次；啟動時自動清理舊 `localStorage` 鍵 `mtr-traffic-paused`，冇死程式碼殘留。
- **圖例精簡**（[assets/app.js](assets/app.js)、[assets/app.css](assets/app.css)）：圖例列只保留上下行雙箭咀＋「往屯門／往烏溪沙」欄名，刪走 `虛線圈＝短程車`、`撳列車＝佢嘅到站時間` 兩句同多餘间距；列車嘅虛線外框（`data-short`）本身保留。
- **短程車揀車標籤**（[assets/app.js](assets/app.js)、[assets/app.css](assets/app.css)、[assets/strings.js](assets/strings.js)）：只喺揀車模式，喺短程車終到站嘅自己方向欄最後有效到站鐘點下面標 `短程車`（`10px`，同欄 x 對齊）；喺 44px 站行帶內繪製（實測標籤底距帶底 2.4px、距下一站帶頂 65.5px），唔會撞下一站；返回全綫視圖即清除。
- **頁首天文台天氣列**（[assets/weather.js](assets/weather.js) 新增、[index.html](index.html)、[sw.js](sw.js)、[NOTICE.md](NOTICE.md) 第 8 節）：鐘下面顯示今日日期＋公開天氣，三級降級（今日預測 `fnd`→當前觀測 `rhrread`→淨日期，唔會用明日預測冒充今日），氣溫按 `place === "香港天文台"` 匹配；獨立約 20 分鐘輪詢、`cache:"no-store"`、斷線跳過、`sessionStorage` 當日鏡像；跨網域請求由 Service Worker 原樣放行，只快取同 origin 檔案。
- **車站卡懸浮與馬賽克頂欄**（[assets/app.css](assets/app.css)）：卡懸浮喺較高位置——手機端 `bottom: max(24px, calc(env(safe-area-inset-bottom) + 16px))`、桌機（≥640px）`bottom: 6vh`，四角圓角 `16px`、全邊框＋雙向陰影；頂欄保留公開站色／字色，疊三層只減亮度嘅純 CSS 漸變（馬賽克紋理）；[tools/validate_model.mjs](tools/validate_model.mjs) 逐站斷言 27 站墨色對比 ≥ **3.0:1**（WCAG 大文字，MEF 3.24／KSR 4.31 屬公開大文字配對，唔為湊 4.5 改站色）。
- **揀車列分隔符**（[assets/app.js](assets/app.js)、[assets/app.css](assets/app.css)）：`#pick-bar` 各段以 `·`（`.pk-sep`）相連，取代無分隔直拼。

### 修正與同步
- **出口歸屬**（[docs/DECISIONS.md](docs/DECISIONS.md) D12）：只准重鐵車站做錨點、MTR 公開代號修正、冇座標就唔估；跨站實測排除高鐵站出口、收回尖東 L4／N4。
- **Service Worker 升至 `v8`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)、[docs/APP.md](docs/APP.md)）：本輪 SHELL 加入 `assets/weather.js`（前輪 v7 已同步站卡資料檔）；`BUILD.version` 屬本次發佈嘅 `0.5.0`。
- **驗證器**（[tools/validate_data.mjs](tools/validate_data.mjs)）：`exits` 與地標 Schema、來源與署名、座標範圍、無 HTML entity、總量下限與 250 KB 體積上限。
- **文件**（[docs/DATA.md](docs/DATA.md)）：`exits` 契約由預留改為已落實，並記錄 Raster Map Label API（只作備用底圖文字層參考，不作文字提取）。

## [0.4.1] - 2026-12-11

修正實戰班距偏低（`2.6 分`）、終站折返下程撞班與列車同軌貼近／單輪漏讀閃隱問題（零港鐵內部數據）。

### 演算法與顯示修正
- **消除 `ttnt = 0` 班距偏低誤差**（[lib/tml-model.js](lib/tml-model.js)）：[`measuredHeadways()`](lib/tml-model.js) 喺同方向看板有 `>= 3` 班且首班為 `ttnt === 0` 時，改為直接只用剩餘 `ttnt >= 1`（至少 2 班）計跨度，徹底消除首班截斷偏置並移除 `+15s` 硬補償；保留短途車喺核心段梅花間竹班次，並維持 `<= 4.0 分` 繁忙判定與一位小數顯示一致。
- **終站折返 FIFO 排隊分配**（[assets/train-schedule.js](assets/train-schedule.js)、[assets/app.js](assets/app.js)）：`buildSchedule()` 經 `schedContext` 取得實時全線列車，計算 `TUM`/`WKS` 折返下程時，先排除對向月台已就位 `wait` 列車佔用嘅公開 slot，再將同一終站所有已到站停留及更早抵站嘅同向車按 `arriveTerm` 升序（同時間以 `run.id` 穩定排序）1 對 1 分配對向公開與外推班次，杜絕前後車撞同一個 `~HH:MM` slot；短途車維持不設下程。
- **同軌安全間距與單輪漏讀滑行寬限**（[lib/tml-motion.js](lib/tml-motion.js)）：`frame()` 輸出層新增同方向最小安全距 `SAFE_SPACING_KM = 0.25`（跳過已到站及總站 `wait` 雙月台列車），僅透過平滑限速／夾緊輸出並以 `prevRenderedKm` 保證零倒車；被擋喺站外時狀態維持 `run` 而唔誤標為停靠中。同時將 `COAST_MS` 由 `25s` 升至 `45s`，令單次輪詢個別站漏讀或延遲唔會閃隱消失。

### 快取、測試與文件
- **Service Worker 升至 `v6`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)）：快取名由 `mtr-traffic-shell-v5` 升為 `mtr-traffic-shell-v6`。
- **專項回歸驗證**（[tools/validate_model.mjs](tools/validate_model.mjs)）：新增 2.7 分（162s）整分鐘截斷與 `ttnt = 0` 班距斷言、全程＋短途交替 3 分班距斷言、3 車終站 FIFO 排隊（含 `wait` 佔位與 `run.id` tie-break）斷言，以及同軌安全距 `>= 0.25 km`、零倒車、非停靠狀態與單輪漏讀不消失斷言。
- **文件同步**（[docs/ALGORITHM.md](docs/ALGORITHM.md)、[docs/APP.md](docs/APP.md)）：補充 `measuredHeadways` `ttnt >= 1` 跨度計算、終站 FIFO 折返分配與同軌安全距／`45s` 滑行寬限說明，全文件維持相對路徑。

## [0.4.0] - 2026-12-10

右欄精簡為最近 2 班、對照港鐵公開 `Next_Train_DataDictionary_v1.7` 收緊解析器、加上撳站彈出嘅車站資訊卡。

### 新增
- **車站資訊卡**（[assets/station-card.js](assets/station-card.js)、[index.html](index.html)、[assets/app.css](assets/app.css)、[assets/app.js](assets/app.js)）：撳（或 Tab 聚焦後 Enter／空白鍵）任何車站列即彈出；頂欄用該站公開底色與公開字色（站名 20px 粗體），卡內列出該站兩個方向最多 4 班實時班次、可轉乘路綫、無障礙設施（出入口 `AJ` 與行動不便 `MJ` 預設展開，聽覺 `HJ` 與視覺 `VJ` 收摺並標明項數）同已核實可用嘅港鐵公開 PDF 連結。開卡唔會取消已揀列車；`Esc`、`×` 或撳另一個站即可換站／關閉並把焦點交返原列。
- **車站卡靜態資料**（[data/tml-stations-info.json](data/tml-stations-info.json)、[tools/build_station_info.py](tools/build_station_info.py)）：由 data.gov.hk 公開無障礙資料集抽出 27 站共 588 項 `Value = Y` 設施與 6 條連結；`ensure_ascii=False` 原生 UTF-8，約 68 KB（gzip 2.6 KB），並保留 `exits[]` 與 `meta.attribution` 予 v0.5.0。快照日期取自來源 CSV 嘅 `Last-Modified`（2023-06-24），站卡照實顯示。
- **署名**（[NOTICE.md](NOTICE.md) 第 6、7 節、頁尾）：新增 data.gov.hk／港鐵無障礙資料再分發條款與快照說明，並預留地政總署 Map API 署名章節。

### 修正
- **v1.7 協議核對**（[lib/mtr-schedule.js](lib/mtr-schedule.js)）：`status === 0` 一律當通告而唔當看板；`ttnt` 缺失或非法時改由 `time` 推算分鐘（`time` 先係文件定義嘅預估鐘點），兩者皆無先丟行；`valid` 只喺明確否定值先擋；`plat` 同時接受數字與字串；`isdelay` 改三態（`true`／`false`／`null`），UI 只喺 `=== true` 顯示延誤橫幅與 `data-delay`。
- **右欄最近 2 班**（[assets/app.js](assets/app.js)）：`MAX_TTNT` 由 3 改 2，並先按 `dueAt` 排序再截取；看板全量、班距計算與全綫時刻推算一律不變。

### 快取、測試與文件
- **Service Worker 升至 `v5`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)）：新增 `assets/station-card.js` 與 `data/tml-stations-info.json`；驗證器改為要求 `data/` 內每個檔案都列入 SHELL（堵住 runtime fetch 唔會被 import 鏈發現嘅盲點）。
- **驗證器**（[tools/validate_data.mjs](tools/validate_data.mjs)、[tools/validate_feed_errors.mjs](tools/validate_feed_errors.mjs)）：新增站卡資料檔校驗（27 站、每站 20–25 項、分類、連結格式、無 HTML entity 殘留、`exits` 陣列）與 35 條 v1.7 協議合成斷言。
- **CI**：`.github/workflows/test.yml` 改為對 `tools/*.py` 全部做 `py_compile`。
- **文件**（[docs/ALGORITHM.md](docs/ALGORITHM.md)、[docs/DECISIONS.md](docs/DECISIONS.md)、[docs/DATA.md](docs/DATA.md)、[docs/APP.md](docs/APP.md)）：補錄公開回傳欄位實測表、我方假設、D10／D11 與 v0.5.0 `exits` 介面契約。

## [0.3.0] - 2026-12-09

全面重構純公開數據列車推算、跨站串連、進離站鎖定、終點站交接同班距演算法（零港鐵內部數據），修復全程時長偏短、未夠鐘進離站、終點站消失與繁忙班距誤算成 2 分等問題。

### 演算法與準確度修復
- **純物理運動學先驗與防閉環雪崩學習**（[lib/tml-model.js](lib/tml-model.js)、[assets/app.js](assets/app.js)）：以公開鐵路運動學 `kinematicRunSec()`（OSM 站距配加減速 `0.9 m/s²`、分級巡航速度與 `20s` 進站開關門開銷）取代舊雙速公式，27 站全程先驗約 **75.3 分鐘**（準確落於 1 小時 12 分至 1 小時 17 分區間）；`learn()` 改為只採納新鮮同步（`|ΔobservedAt| ≤ 25s`）且雙方 `ttnt ≥ 1` 嘅相鄰站對，收緊殘差過濾（`±75s`）與修正夾限（先驗 `±25%`、物理下限 `≥ 40s`），徹底杜絕繁忙時段錯配正回饋令全程時間跌穿 1 小時；`localStorage` 鍵升級為 `mtr-traffic-learned-v2` 並自動清除舊 `v1` 污染資料。
- **歸一化 `dueMs` 單調保序跨站串連**（[lib/mtr-estimate.js](lib/mtr-estimate.js)）：保留原有 MIT 檔頭，改以各站歸一化 `dueMs` 執行一對一不交叉動態規劃匹配（`matchMonotonic`）與隨實時班距動態收緊嘅次線性容差（`setChainToleranceMs`），防止繁忙時段前後車錯配同單車分裂，同時兼容 `HUH`/`TAW`/`DIH` 等中途起載插隊及各站 `observedAt` 時差。
- **次分鐘 `ttnt` 跳變邊緣鎖定**（[lib/tml-motion.js](lib/tml-motion.js)）：新增 `createEdgeTracker()`，按 `(station, dir, dest, plat)` 與 `dueAt` 連續性（免疫前車離站觸發嘅 `seq` 跳號）捕捉每班車 `ttnt`（`m → m - 1`）嘅次分鐘跳變邊緣，消除實時列 `time = curr_time + ttnt * 60s` 隨輪詢漂移。
- **平順進站緩衝與下游覆蓋月台鎖定**（[lib/tml-motion.js](lib/tml-motion.js)、[assets/app.js](assets/app.js)）：區分起點總站 `wait` 與中途站 `dwell`；駛向下游站且新鮮看板仍示 `ttnt ≥ 1` 時以目標時鐘下限令 120 Hz 彈簧平順減速漸近（防隧道口急停）；中途站 `dwell` 遇新鮮 `ttnt = 0` 時凍結時鐘等待（上限 `75s`），若本站新板離站或下一站新鮮看板顯示推進即刻放行（防死鎖）。
- **全目的地尾段滑行與總站 FIFO 防早退**（[lib/tml-model.js](lib/tml-model.js)、[lib/tml-motion.js](lib/tml-motion.js)）：尾段滑行擴展至所有目的地（含短程車）；總站（`TUM`/`WKS`）抵達停留提升至最長 `180s`（最少保護 `75s`，僅於同一總站已到站超過 2 架車時按 FIFO 提早退場，並保護正被揀中嘅 `pickId` 列車），短程終點站停留 `90s`。
- **抗離散跳變班距與 `≤ 4.0 分` 標籤一致**（[lib/tml-model.js](lib/tml-model.js)、[assets/app.js](assets/app.js)）：`measuredHeadways()` 排除起點總站雙月台干擾、優先採 `≥ 3` 班車看板並補償首班 `ttnt = 0` 截斷，以 25% 截尾均值加跨快照 EMA（`α = 0.35`）消除繁忙時段誤跳成「2 分」；頁首統一以四捨五入後嘅一位小數 `mins <= 4.0` 判斷「繁忙／非繁忙」，杜絕「非繁忙 · 班距約 4.0 分」。

### 快取、測試與文件
- **Service Worker 升至 `v4`**（[sw.js](sw.js)、[tools/validate_sw.mjs](tools/validate_sw.mjs)）：快取名由 `mtr-traffic-shell-v3` 升為 `mtr-traffic-shell-v4`，`assets/app.js` 版本升至 `0.3.0`。
- **新增自動化壓力與邊界驗證**（[tools/validate_model.mjs](tools/validate_model.mjs)）：新增 200 輪繁忙閉環學習壓力測試（斷言全程穩定喺 72–77 分鐘）、`HUH` 中途起載保序串連測試、`seq` 跳號免疫邊緣鎖定測試、月台鎖定與下游覆蓋放行測試、總站 2 車 FIFO 與選中保護測試及繁忙班距／`4.0 分` 邊界斷言。
- **文件同步**（[docs/ALGORITHM.md](docs/ALGORITHM.md)、[docs/DECISIONS.md](docs/DECISIONS.md)、[docs/DATA.md](docs/DATA.md)、[docs/APP.md](docs/APP.md)）：補錄技術決定 D7–D9，並保持全倉庫文件使用相對路徑。

## [0.2.0] - 2026-12-09

### 新增
- **行車方向品牌配色**（[assets/app.css](assets/app.css)）：上行（往屯門）改用屯馬綫品牌色 `#9a3b26`，下行（往烏溪沙）用佢嘅 HSL 補色 `#26859a`；暗色頁因為品牌色對 `#070b14` 只有 2.84:1，兩條線分別提亮至 `#d4664a` / `#2e9ab3`，欄頭文字另加 `--up-ink` / `--down-ink` 滿足 4.5:1。
- **車站膠囊上色**（[assets/station-colors.js](assets/station-colors.js)、[assets/app.css](assets/app.css)）：27 個站點套用中文維基百科公開嘅港鐵車站顏色，`fill-opacity: 0.7`，再加兩道可讀性防護——跟主題嘅描邊（`stroke: var(--text)`）同 `capsuleColor()`（色相／飽和度不變、只推亮度至合成後恰好 3:1，WCAG 1.4.11）。系統切換深／淺色即時重設，唔使重新載入。
- **撳列車睇全綫到站時間**（[assets/train-schedule.js](assets/train-schedule.js)、[assets/app.js](assets/app.js)、[index.html](index.html)）：撳（或 Tab 聚焦後 Enter／空白鍵）任何一架車，右邊兩欄即時由倒數切換為該車嘅全綫 `HH:MM`——去程喺自己方向欄，折返下程喺對面欄並一律標 `~HH:MM`；新增 `#pick-bar` 顯示方向、終到站、當前位置、已過 n/27 站與下程資料來源。下程嚴格三級、只用公開資料：總站對向月台嘅公開出發鐘點（`board`）→ 該月台實測班距外推（`cadence`）→ 全綫班距＋公開折返緩衝（`model`）；三者皆無則顯示「不設下程」（`none`），短程車一律唔編造下程。退出方法：再撳同一架、撳空白位、`Esc`。
- **實測通過記錄**（[lib/tml-motion.js](lib/tml-motion.js)）：每架車加 `passes` Map，記錄本頁親眼見到嘅到站時刻，優先序「本頁實測 ＞ 看板實測 ＞ 模型回填」；列車身分 (`run.id`) 跨輪詢穩定，揀車之後 20.5 秒一轮嘅更新唔會洗走選擇。
- **驗證**（[tools/validate_model.mjs](tools/validate_model.mjs)）：新增全綫 27 站單調遞增、時刻無關、三種邊界時鐘、三級折返（`board` / `cadence` / `model` / `none`）、折返下限 `TURN_MIN_SEC`、短程車無下程、`seen > board > model` 優先序、27 站 × 兩主題 3:1 對比與色相／飽和度漂移斷言，另有直接讀 `assets/app.css` token 嘅排版對比斷言（行車線 3:1、膠囊描邊、四種字色 × 頁面／選中欄／警示底／資訊欄 4.5:1、欄頭 14% 着色 4.5:1，並禁止文字直接用原始品牌色或靠 `opacity` 淡化）。

### 變更
- **圖例與頁尾文案**：圖例加入「撳列車＝佢嘅到站時間」提示；頁尾署名鏈成一列（港鐵 Next Train API · © OpenStreetMap 貢獻者 · ODbL 1.0 · 車站顏色來自 維基百科（CC BY-SA 4.0）· NOTICE）。
- **`boardDueMs()` 開放俾外部重用**（[lib/tml-model.js](lib/tml-model.js)）：新模組直接沿用看板捨入規則，唔重寫一份；除此之外模型邏輯零改動。
- **列車圓點可點性**（[assets/app.js](assets/app.js)、[assets/app.css](assets/app.css)）：每架車加透明命中圈（半徑 21 user units ≈ 42 px，同 `--row: 44px` 同數量級），並設 `role="button"`、`tabindex`、`aria-pressed` 與 `aria-label`，focus-visible 有描邊。
- **頁尾免責聲明精簡**（[assets/strings.js](assets/strings.js)）：删去重複主語「本站」與「非港鐵官方即時定位」一句（同樣意思已喺 [`NOTICE.md`](NOTICE.md) 講明），保留 ⚠ 開頭與「概不承擔任何責任」；窄屏換行少一行。
- **離線快取兩次提升**：`mtr-traffic-shell-v1 → v2 → v3`（v2 對應上一輪 `app.js` / `strings.js` / `sw.js` 改動，v3 對應本輪新增 `assets/station-colors.js` 與 `assets/train-schedule.js`）；[tools/validate_sw.mjs](tools/validate_sw.mjs) 期望名同步改 v3，並靠佢本身嘅 import 圖掃描確保新模組一定入 SHELL（漏檔即 FAIL）。

### 修復
- **M1 學習計數上限**（[lib/tml-model.js](lib/tml-model.js)）：`LEARN_N_MAX` 由寫死 40 改為 `Math.ceil(1 / (1 - LEARN_DECAY))`（= 67），對應 `LEARN_DECAY = 0.985` 嘅穩態值，避免每次載入頁面都將已學好嘅修正截短；驗證器改用固定目標，並補穩態、存取 round-trip 同異常 `n` 上限斷言（含手工塗改嘅 `n: 1000` 唔會被信任）。
- **M2 部署遺漏 NOTICE.md**（[.assetsignore](.assetsignore)）：將通配 `*.md` 改為明確列出 `README.md` / `CHANGELOG.md`，令 `NOTICE.md` 可靠地進入 Workers 靜態資產；保留 `.nojekyll`（GitHub Pages 嘅 `jekyll-optional-front-matter` 會 otherwise 忽略底線檔）。
- **M3 Service Worker 驗證缺口**（[tools/validate_sw.mjs](tools/validate_sw.mjs)）：新增 `site.webmanifest` 與圖標路徑檢查，避免弱網時新舊檔混載印出 `undefined`。
- **L1（方案 A）頁尾缺 OSM 署名**（[assets/app.js](assets/app.js)、[assets/strings.js](assets/strings.js)）：補回「站間距離來自 © OpenStreetMap 貢獻者 · ODbL 1.0」與授權／NOTICE 連結，並為頁尾連結加樣式。
- **L4 docs 內嘅本機絕對路徑**（[docs/ALGORITHM.md](docs/ALGORITHM.md) 等）：改為倉庫相對路徑，避免他人 clone 後連結全部失效。
- **淺色頁文字對比度（實測渲染取样發現）**（[assets/app.css](assets/app.css)）：`~HH:MM` 與「現在到站」用嘅 `--warn #d29922` / `--good #3fb950` 喺 `#f4f6f9` 只有 2.33 / 2.35:1，未達 AA。新增 `--warn-ink #7a5914` / `--good-ink #256c2f`（色相不變、只降亮度）俾文字與列車延遲描邊使用，暗色兩值維持原色（7.80 / 7.75）；`--muted` 淺色由 `#5d6b7c` 調至 `#546070`（喺選中欄底色上先至 3.93 → 4.62）。同時移除 `past`／`none` 嘅 `opacity`（改以 13 / 11.5 / 11 px 字級分層），並將選中欄底色由 `opacity: 0.55` 收細至 `0.16`——0.22 已經會令最深嘅墨色跌到 4.19。
- **揀中高亮要等下一格動畫框先至反光**（[assets/app.js](assets/app.js)）：`data-pick` 由 `render()` 即時寫入，但列車圓點嘅 `data-picked` / `aria-pressed` / `aria-label` 原本只喺 `syncTrains()`（rAF 驅動）先設定，所以撳落去會有一格「欄位已經變、支車未亮」嘅閃爍；背景分頁 rAF 完全唔跑時更加會一直唔亮。抽出 `paintPickState()` 同時由 `render()` 同 `syncTrains()` 呼叫，令選中屬性同高亮喺撳落嗰個 task 內生效。
- **狀態列_age_ 用本地經過時鐘**（[lib/mtr-feed.js](lib/mtr-feed.js) `fetchClockMs()`）：裝置校時唔會令「X 秒前更新」突然跳號。

### 文件
- 新增 [`docs/mtr_code_artifact.md`](docs/mtr_code_artifact.md)（港鐵路綫顏色同 27 站顏色／字色兩份公開表格，連來源與授權聲明；`docs/` 已由 `.assetsignore` 排除，唔會部署到 Workers 靜態資產）。
- [`NOTICE.md`](NOTICE.md) 新增第 5 節：中文維基百科 CC BY-SA 4.0 來源、連結同改作聲明。
- [`docs/ALGORITHM.md`](docs/ALGORITHM.md) 補第 6／7 節（揀車到站時間管線、三級折返、配色規則）同「我方假設」一節，明確標明 `TURN_MIN_SEC = 120`、`DWELL_SEC = 30`、`SCHED_HORIZON_MS` 係我方工程估計，唔係港鐵公佈標準。
- [`docs/APP.md`](docs/APP.md)、[`docs/DATA.md`](docs/DATA.md) 更新檔案結構、快取名、揀車互動同車站顏色來源／授權。
- 保留 `main` 分支零新 commit：本輪改動全部落喺 `feat/colors-and-train-schedule`。

## [0.1.0] - 2026-12-08

由 `TML-traffic`（v0.11.52）遷移並精簡為 `mtr-traffic` Lite 版，只依賴港鐵公開 Next Train API 與開源路軌／站點資料。

### 遷移與移除項目
- **移除地圖功能**：刪除 MapLibre GL JS（`lib/maplibre/`）、地圖視圖切換掣與 OpenFreeMap 圖磚設定。
- **移除所有渡線及技術設施圖層**：刪除主圖渡線層、TD 基礎設施模組（`lib/td-*.js`）與 `data/td-*.json`、`data/tml-segments.json`。
- **移除尋找功能**：刪除技術資料搜尋面板、搜尋掣與鍵盤快捷鍵（`/`、`Ctrl/Cmd+K`）。
- **移除所有卡片**：刪除車站卡、列車卡（含跟隨、Run 號與 L 尾程標記）、站段技術卡、Duty Sheet 卡、隱藏板塊與提示鈴（🔔）面板；點擊車站、路軌或列車唔再開啟任何卡片。
- **移除所有 Duty Sheet 與時間表資料**：刪除 `data/timetables/`、`data/duties/`、`data/tml-timetable.json`、`data/duty-*.json`、`data/calendar.json`、`data/overlays.json`、`lib/tml-timetable.js`、`lib/tml-duties.js`、`lib/sheet-access.js`、`lib/tml-lagstats.js`、`lib/tml-ridelog.js`、`lib/mtr-run.js` 及相關解析／驗證工具。
- **移除頁尾 Duty Sheet 文本**：刪除「資料：Duty Sheet 平日 1101、星期六 6091、星期日／假期 7091 · 特別日資料至 15/11…」與其點擊面板。

### 新增與改動
- **純公開 API 列車運算**（[lib/tml-model.js](lib/tml-model.js)、[lib/tml-motion.js](lib/tml-motion.js)）：移除所有時間表／更份匹配邏輯，改為純以開源雙速公式（`segmentMinutes`）加 OpenStreetMap 站間距離起點、固定 30 秒停站時間，並由公開 API 相鄰兩站 `dueAt` 實時學習按方向修正每段行車時間（`localStorage` 鍵 `mtr-traffic-learned-v1`，學習上限放寬至 ±180 秒、殘差過濾放寬至 ±240 秒）。
- **實時班距與星期顯示**（[assets/app.js](assets/app.js)、[assets/strings.js](assets/strings.js)）：頁首列改為 `星期X · 繁忙/非繁忙 · 班距約 X 分`，由公開 API 各站相鄰班次到站時間差中位數實時計算，以 `≤ 240 秒`（4 分鐘）界定「繁忙」。
- **概略站間距離**：站間標示改為概略距離 `~N km`（`Math.max(1, Math.round(km))`），保留「大欖隧道」標籤，唔顯示上／下行運行時間。
- **精簡介面與離線快取**（[index.html](index.html)、[assets/app.css](assets/app.css)、[sw.js](sw.js)）：只保留單一雙軌動態 SVG 圖與「暫停／繼續」按鈕；Service Worker 快取更新為 `mtr-traffic-shell-v1`。
- **精簡建置與驗證工具**（[tools/build_data.py](tools/build_data.py)、[tools/validate_no_internal_data.mjs](tools/validate_no_internal_data.mjs)、[tools/validate_data.mjs](tools/validate_data.mjs)、[tools/validate_model.mjs](tools/validate_model.mjs)、[tools/validate_sw.mjs](tools/validate_sw.mjs)）：新增防範港鐵內部數據誤入之靜態掃描、模型單調前進／幀率無關／學習回寫測試與 CI 工作流程（[.github/workflows/test.yml](.github/workflows/test.yml)）。
- **技術決定紀錄**（[docs/DECISIONS.md](docs/DECISIONS.md)）：記錄 D1–D6 核心設計決定與理據。
