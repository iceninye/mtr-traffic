# Changelog

所有重要改動都會記錄喺此檔。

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
