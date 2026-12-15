# 演算法與推算管線

本專案只使用港鐵公開 Next Train API 嘅各站到站倒數，透過五步管線推算並繪製列車位置：

1. **抓取、解析與次分鐘跳變邊緣鎖定**（[lib/mtr-feed.js](../lib/mtr-feed.js)、[lib/mtr-schedule.js](../lib/mtr-schedule.js)、[lib/tml-motion.js](../lib/tml-motion.js)）
   每 20.5 秒輪詢一次（27 個站），取得各班次嘅目的地、`ttnt`（分鐘）、`time`、`timeType`（`A` 到站 / `D` 開出）、月台與延誤標誌。實測證實對實時列（`source: "-"`），`ttnt` 會隨各車剩餘秒數於任意秒數獨立遞減（`m → m - 1`）。`createEdgeTracker()` 以 `(station, dir, dest, plat)` 及 `dueAt` 連續性（唔依賴會隨前車離站而跳號嘅 `seq`）捕捉跳變邊緣，寫入 `pinnedDueAt` 消除 `curr_time + ttnt * 60s` 漂移；未鎖定時 `boardDueMs()` 對整分鐘實時列減 30 秒作中心估計。

2. **歸一化單調保序跨站串連**（[lib/mtr-estimate.js](../lib/mtr-estimate.js)）
   透過 `setHopModel()` 與依實時班距動態收緊嘅 `setChainToleranceMs()`（`min(65s, max(45s, headway × 0.42))`，跨 $g$ 站以 $\sqrt{g}$ 增長），喺每站以歸一化 `dueMs`（自動消化各站 `observedAt` 時差）執行**一對一單調不交叉動態規劃匹配（`matchMonotonic`）**。咁樣既可防止繁忙時段前後車錯配，亦兼容 `HUH`/`TAW`/`DIH` 等中途起載插隊。

3. **純物理運動學先驗與防雪崩線上校正**（[lib/tml-model.js](../lib/tml-model.js)）
   - **運動學先驗**：`kinematicRunSec()` 純以 OpenStreetMap 站距（[data/tml-track.json](../data/tml-track.json)）配標準鐵路運動學（加減速 `0.9 m/s²`、分級巡航速度 `18 / 22.5 / 28.5 m/s`、每站開關門與對位開銷 `20s`，停站 `DWELL_SEC = 30s`）計算，27 站全程先驗約 **75.3 分鐘**（落於 1 小時 12 分至 1 小時 17 分中央）。
   - **受保護線上學習**：`learn()` 只採納同一輪新鮮同步看板（`|ΔobservedAt| ≤ 25s`）且雙方 `ttnt ≥ 1`（排除 `ttnt = 0` 停站截斷偏置）嘅相鄰站對，拒收殘差 `> 75s` 樣本，並將每段修正限制於先驗 `±25%`（上限 `±75s`）及物理下限 `≥ 40s`，杜絕閉環錯配雪崩；儲存於 `localStorage` 鍵 `mtr-traffic-learned-v2`（啟動時清理舊 `v1`）。
   - **起點擬合與速度曲線**：`fitOrigin()` 綜合該車所有 `obs`（已邊緣鎖定者權重較高）反推 `t0`；`profile()` 以 `1.0 m/s²` 解出每段梯形／三角形速度曲線。

4. **身分追蹤、月台證據鎖定與總站 FIFO 交接**（[lib/tml-motion.js](../lib/tml-motion.js)）
   - 跨快照以方向、目的地及距離（`< 2.6 km`）配對既有列車身分；尾段盲區滑行（最長 `360s`）涵蓋**所有目的地**（包括短程終點站）。
   - 透過 `follow()`（120 Hz 固定步長臨界阻尼彈簧，`SPRING = 0.6`、追趕上限 `0.3 s/s`）平滑修正 `t0Disp`，永不倒車或瞬移。
   - **平順進站緩衝與月台鎖定**：區分起點 `wait` 與中途站 `dwell`。駛向下游站 $S$ 且新鮮看板仍示 `ttnt ≥ 1` 時，透過目標時鐘下限令彈簧柔和減速漸近（防隧道口急停）；中途站 `dwell` 期間若新鮮看板仍示 `ttnt = 0`，則凍結時鐘等待（上限 `75s`），但一旦 $S$ 站新板消失或下一站 $S_{+1}$ 已見列車推進即刻放行（防死鎖）。
   - **終點站停留與 FIFO 保護**：總站（`TUM`/`WKS`）抵達後停留最長 `180s`（最少保護 `75s`），僅於同一總站已到站超過 **2 架**車時對非選中列車按 FIFO 提早退場，並保護用戶正揀中（`pickId`）嘅列車；短程終點站抵達後停留 `90s`。
   - **身分守恒（單輪漏讀唔刪唔換 ID）**：一輛實體車輪與輪之間嘅 chain 偶爾會 re-key（拟合錨點漂移），如果處理不善就會「中途消失」再喺隔籬重新出生為另一個 ID。兩處源頭已根治：
     1. **去重（`dedupeRuns`）保留較資深感別**：當同一實體車一時裂成兩條 chain，存活嗰條採用**較早建立（或用戶揀中）**嗰條嘅 `id`，而唔係「最新讀數」嗰條，令畫面正畫緊嘅車唔會因為 re-fit 就蒸發再貼住自己重新派號。
     2. **幽靈判定只殺「泊喺空站」同「純滑行無新證」**：`isGhostRun` 對 `dwell`／`wait`／`arrived`（泊站圓點）維持嚴格（該站新鮮看板示下班 ≥ 3 分鐘即判幽靈，守住零幽靈停站紅線）；但**駛緊向住下一站嘅車（`phase = run`）只有喺佢嘅證據已過新鮮視窗（`ms - seenAt > FRESH_EVIDENCE_MS`，即淨靠滑行撐住）先判幽靈**——實時看板要接近站先會列該車，一Hop 之外無列係正常延遲，唔該殺。此調整將「漏畫實車」同「中途突消失」明顯下降而幽靈停站維持 0。

5. **抗跳變全線班距與站牌同步**（[lib/tml-model.js](../lib/tml-model.js)、[assets/app.js](../assets/app.js)、[assets/own-readings.js](../assets/own-readings.js)）
   - `measuredHeadways()` 排除起點總站雙月台干擾、優先採 `≥ 3` 班車看板並補償首班 `ttnt = 0` 截斷，以跨站 **25% 截尾均值**取代離散中位數，再於 `assets/app.js` 做 EMA 平滑（`α = 0.35`）。
   - 頁首以四捨五入至一位小數嘅顯示值 **`mins <= 4.0`** 統一界定「繁忙／非繁忙」，確保數字與標籤完全一致。
   - `ownReadings()` 將每個站牌讀數對應到畫面列車 ID，配合 `dotLeft()` 喺圓點離開月台 `> 5m` 後即時隱藏該站「即將」字樣。

6. **揀中列車嘅全綫到站時間**（[assets/train-schedule.js](../assets/train-schedule.js)）
   - **去程**：每站時間按優先序取「本頁實測通過（`run.passes`，由 [lib/tml-motion.js](../lib/tml-motion.js) 喺每次成功擬合時記錄）＞ 看板實測（`run.train.obs` 經 `model.boardDueMs()`）＞ 模型回填（`run.t0 + cumArrival(path)`）」，標記為 `seen`／`board`／`model`，再經 `monotonic()` 強制每站至少相距 `DWELL_SEC = 30` 秒，杜绝倒退。
   - **折返下程（出發格對格配對）**：只有終到 TUM／WKS 嘅全程車先計算。對向月台以**出發格**建模，一次性錨定喺佢自己嘅真實公開讀數，然後按 FIFO（抵站時刻 `arriveTerm` 升序、同時間以 `run.id` 穩定排序）逐車嚴格 1 對 1 分配，每次配對之間至少相隔 `MIN_SLOT_MS = 30s`，確保冇兩個 slot 重疊、冇兩車編同一出發鐘點：
     1. `board`：對向月台有一班公開 `dueAt` 落喺該車「最早可開返」時刻（`want = 抵達總站 + TURN_MIN_SEC`）起、而且距離唔超過一個班距（`boardTol = cadence`）→ 直接用該公開出發鐘點。**距離超過一個班距嘅公開列屬於後續嘅另一班車**，唔可以硬派畀呢架啱啱入站嘅車，否則就係虛報 15–90 分鐘折返。
     2. `cadence`：最後一個公開鐘點之後，用該月台自己量度嘅中位班距逐步外推；若該月台讀數太疏，就退回全綫對向實測班距 `ctx.measured`（總站唔可以比自己嘅通行班距更疏），一步一步跳過 wanted 時刻，錨點本身永遠唔隨配對進度前移，所以長queue唔會漂移。外推落喺一個班距內先承諾，再遠即當服務空檔、退回 `model`。
     3. `model`：該月台完全冇讀數（或外推落喺服務空檔以外）→ 只承諾 `want`（公開緩衝）本身。
     - 已喺對向月台就位嘅 `wait` 列車先佔埋佢自己嗰格（能對上公開列就保留公開鐘點，對唔上都以最近格記為虛擬佔用），使 inbound 車唔會同佢撞同一出發分鐘。
     - 三級皆冇資料（例如非服務時間）→ 唔編造下程，`returnSource = "none"`，該欄顯示「不設下程」。
   - **短程車**（終到唔係 TUM／WKS，例如 TWW 荃灣西）：無公開資料說明佢之後以邊個方向折返，所以唔計下程，且該車路徑以外嘅站一律顯示 `—`。
   - 所有下程值一律加 `~` 前綴（`strings.js` 嘅 `tilde()`），並由 `returnSource` 決定頭檔來源標籤與顏色，令「有公開出發時間錨定」同「純推算」分得開。

7. **配色規則**（[assets/station-colors.js](../assets/station-colors.js)、[assets/app.css](../assets/app.css)）
   - 行車方向：`UP` = 烏溪沙 → 屯門（往屯門）、`DOWN` = 屯門 → 烏溪沙（往烏溪沙）；`lib/tml-model.js` 嘅 `directionOf()` 以 `km(尾站) >= km(頭站)` 判 `DOWN`，距離軸來自 OSM 下行軌距，所以 `model.order`（`TML-DT`）係 TUM→WKS。上行取屯馬綫品牌色 `#9a3b26`，下行取其 HSL 補色 `#26859a`（色相 10.86° → 190.86°，飽和度／亮度相同）；暗色頁品牌色作描邊只有 2.84:1，故兩條線同時提升到 `#d4664a` / `#2e9ab3`，欄頭文字另用 `--*-ink`。
   - 車站膠囊：`STATION_COLORS` 逐個照抄中文維基百科公開模板（見 [docs/mtr_code_artifact.md](mtr_code_artifact.md) 同 NOTICE 第 5 節），以 `CAPSULE_ALPHA = 0.7` 上色。圖形唔放文字（站名喺膠囊以外，用 `var(--text)`），所以只需符合 WCAG 1.4.11 非文字對比 3:1。`capsuleColor()` 保持色相與飽和度不變，只將亮度推向可讀方向（暗色提亮、光色壓暗），直到**合成後**（0.7 透明度疊上主題底色）剛好達到 3:1；已合格嘅顏色原樣返回。另有跟主題嘅描邊（`stroke: var(--text)`）負責喺任何底色下都睇到膠囊形狀。
   - 文字同狀態描邊用 `--*-ink`，唔用原始品牌色：`--warn #d29922` / `--good #3fb950` 喺淺色頁對 `#f4f6f9` 只有 2.33 / 2.35:1，所以 `~HH:MM`、「現在到站」同延遲列車嘅描邊改用同色相嘅 `--warn-ink #7a5914` / `--good-ink #256c2f`（淺色 5.94 / 5.94，暗色沿用原值 7.80 / 7.75）；淺色 `--muted` 調至 `#546070`，因為佢喺選中欄底色上原本只得 3.93。「已經過」同「無資料」嘅淡出靠**字級**（13 / 11.5 / 11 px）而唔靠 `opacity`——半透明字形會同佢脚下嗰條欄着色混合，淺色頁會跌穿 4.5:1。選中欄底色亦因此封顶喺 `opacity: 0.16`（0.22 已經會令最深嘅墨色跌到 4.19）。
   - 驗證器 `tools/validate_model.mjs` 對 27 站 × 兩主題硬斷言 `contrastRatio >= 3`、色相漂移 `< 1°`、飽和度漂移 `< 0.02`；另外直接讀 [assets/app.css](../assets/app.css) 嘅 token 值，斷言行車線對頁面底色 ≥3、膠囊描邊 ≥3，並對 `--text` / `--muted` / `--warn-ink` / `--good-ink` 逐個對頁面、兩條選中欄底色、警示條底色、資訊欄與面板 ≥4.5，同欄頭字色對自己嗰 14% 着色 ≥4.5；亦禁止 `.dg-ttnt` / `.pk-*` / `.alert b` 直接引用 `var(--warn|good|up|down)` 或靠 `opacity` 淡化。

## 公開回傳欄位實測（v1.7 核對，2026-12-10）

`lib/mtr-schedule.js` 已對照官方 `Next_Train_DataDictionary_v1.7.pdf`（2025-03-13）核對，並以 27 站實時掃描（76 班車）交叉驗證。文件與實際回傳有三處不一致，解析器兩種都接受：

| 欄位 | 文件 | 實測（76/76） | 處理 |
|---|---|---|---|
| `plat`、`seq` | Numbers | 字串 | 兩種都收；非整數或非數字嘅 `plat` 當未知（空字串） |
| `ttnt`、`valid`、`source` | Dummy / N/A | 有送（字串） | 仍優先使用，但**唔會**因為 `ttnt` 缺失或非法而丟行：改由 `time` 推分鐘，兩者都冇先丟行 |
| `isdelay` | 可選、屬於外層 | 25/25 為 `"N"` | 三態：`true`／`false`／`null`（欄位缺席＝未知，唔會當準時） |

其他實測結論：`status` 為數字 `1`（`0` 會連同行資料一齊回，必須當通告而唔係看板）；`message` 為 `successful`；`time = curr_time + ttnt × 60` 完全吻合（76/76 差值 0）；`dest` 除 `TUM`／`WKS` 外另有文件未列嘅短程終點 `TAW`、`HUH`；`lang` 對屯馬綫回傳冇影響；方向鍵可以整個缺席；`timetype`／`route`（僅 EAL）從未出現。

## 我方假設（唔係港鐵公開標準）

- `TURN_MIN_SEC = 120`：總站折返（司機換端／走月台）嘅工程估計緩衝，用嚟規定「最早可能開返」嘅時刻；唔係港鐵公佈嘅標準，亦唔代表實際班次。佢同 `lib/tml-model.js` 嘅 `TERMINAL_HOLD_SEC = 180`（總站抵達停留上限，`SHORT_TERMINAL_HOLD_SEC = 90` 為短程終點站停留上限）係兩件唔同嘅嘢。
- `DWELL_SEC = 30`：每站停站時間，全綫統一假設。
- 下程所有鐘點都係推算，一律以 `~` 標明；上程只有 `model` 級先係推算，`seen`／`board` 級都係實測。
- `ttnt`（以及由 `time` 推算嘅分鐘數）上限 `90`：文件冇講，我方防呆用；實測最大值為 `24`。
- `time` 與 `curr_time + ttnt × 60` 相差少於 90 秒（或 `source` 為 `+`）先當 `time` 為準確鐘點。
- 屯馬綫從未送 `timetype`，所以全部讀數當「到站」；`train-schedule.js` 內 `timeType === "D"` 嘅停站補償喺屯馬綫唔會觸發。
- `source === "+"`（準確班次時間）唔喺文件入面，係公開回傳實測值；目前實測全部為 `"-"`。

## v0.4.1 實戰演算法微調

- **班距 `ttnt = 0` 截斷消除**（`lib/tml-model.js` `measuredHeadways()`）：當同站同方向有 `>= 3` 班且首班為 `ttnt === 0` 時，直接只取剩餘 `ttnt >= 1` 班次（至少 2 班）計跨度，消除首班整分鐘截斷偏低，同時保留短途車喺核心段嘅交替班次。
- **終站折返出發格 1 對 1 配對**（`assets/train-schedule.js` `returnLeg()`）：對向月台以出發格建模，一次性錨定真實公開讀數；依同向車抵站時間 `arriveTerm` 升序（同時間以 `run.id` 穩定排序）逐車 1 對 1 分配 slot，每次相隔 ≥ `MIN_SLOT_MS = 30s`；已就位 `wait` 列車先佔自己嗰格。公開列只有落喺一個班距（`boardTol = cadence`）內先算呢架車，超出即屬後續班車；班距外推唔設固定視窗、錨點唔隨進度前移。短途車維持不設下程。
- **身分守恒**（`lib/tml-motion.js`）：`dedupeRuns` 保留較資深（較早 `createdAt`／揀中）嗰個 ID，`isGhostRun` 嘅 `run` 分支只在證據過期（`ms - seenAt > FRESH_EVIDENCE_MS`）先發難，两者合共大幅減少「中途突消失／漏畫實車」而維持零幽靈停站。
- **同軌最小安全間距與滑行寬限**（`lib/tml-motion.js` `frame()`）：主線同方向列車保持 `SAFE_SPACING_KM = 0.25` km 最小安全間距（跳過已到站及總站雙月台 `wait` 列車），僅以平滑減速與 `prevRenderedKm` 防倒車保護夾緊位置（被擋喺站外時狀態維持 `run`）；`COAST_MS` 由 `25s` 升至 `45s` 以跨過單輪個別站漏讀。
