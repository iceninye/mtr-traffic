# 演算法與推算管線

本專案只使用港鐵公開 Next Train API 嘅各站到站倒數，透過以下管線推算並繪製列車位置：

1. **抓取、解析與次分鐘跳變邊緣鎖定**（[lib/mtr-feed.js](../lib/mtr-feed.js)、[lib/mtr-schedule.js](../lib/mtr-schedule.js)、[lib/tml-motion.js](../lib/tml-motion.js)）
   每 20.5 秒輪詢一次（27 個站），取得各班次嘅目的地、`ttnt`（分鐘）、`time`、`timeType`（`A` 到站 / `D` 開出）、月台與延誤標誌。實測證實對實時列（`source: "-"`），`ttnt` 會隨各車剩餘秒數於任意秒數獨立遞減（`m → m - 1`）。`createEdgeTracker()` 以 `(station, dir, dest, plat)` 及 `dueAt` 連續性（唔依賴會隨前車離站而跳號嘅 `seq`）捕捉跳變邊緣，寫入 `pinnedDueAt` 消除 `curr_time + ttnt * 60s` 漂移；未鎖定時 `boardDueMs()` 對整分鐘實時列減 30 秒作中心估計。

2. **歸一化單調保序跨站串連**（[lib/mtr-estimate.js](../lib/mtr-estimate.js)）
   透過 `setHopModel()` 與依實時班距動態收緊嘅 `setChainToleranceMs()`（`min(65s, max(45s, headway × 0.42))`，跨 $g$ 站以 $\sqrt{g}$ 增長），喺每站以歸一化 `dueMs`（`clockOfRow()`，自動消化各站 `observedAt` 時差）執行**一對一單調不交叉動態規劃匹配（`lib/mtr-occupancy.js` 嘅 `monotoneMatch()`，同追蹤核心同審計共用）**。咁樣既可防止繁忙時段前後車錯配，亦兼容 `HUH`/`TAW`/`DIH` 等中途起載插隊。

3. **純物理運動學先驗與防雪崩線上校正**（[lib/tml-model.js](../lib/tml-model.js)）
   - **運動學先驗**：`kinematicRunSec()` 純以 OpenStreetMap 站距（[data/tml-track.json](../data/tml-track.json)）配標準鐵路運動學（加減速 `0.9 m/s²`、分級巡航速度 `18 / 22.5 / 28.5 m/s`、每站開關門與對位開銷 `20s`，停站 `DWELL_SEC = 30s`）計算，27 站全程先驗約 **75.3 分鐘**（落於 1 小時 12 分至 1 小時 17 分中央）。
   - **受保護線上學習**：`learn()` 只採納同一輪新鮮同步看板（`|ΔobservedAt| ≤ 25s`）且雙方 `ttnt ≥ 1`（排除 `ttnt = 0` 停站截斷偏置）嘅相鄰站對，拒收殘差 `> 75s` 樣本，並將每段修正限制於先驗 `±25%`（上限 `±75s`）及物理下限 `≥ 40s`，杜絕閉環錯配雪崩；儲存於 `localStorage` 鍵 `mtr-traffic-learned-v2`（啟動時清理舊 `v1`）。
   - **起點擬合與速度曲線**（估算器仍由 `update({ fallback })` 餵入追蹤核心，但佢只提供候選鐘點，唔再決定身分）：`fitOrigin()` 綜合該車所有 `obs`（已邊緣鎖定者權重較高）反推 `t0`；`profile()` 以 `1.0 m/s²` 解出每段梯形／三角形速度曲線。

4. **物理狀態引擎（v0.8.0，三層）**（[lib/tml-motion.js](../lib/tml-motion.js)、[lib/mtr-occupancy.js](../lib/mtr-occupancy.js)）
   追蹤核心由「逐輪擬合 ＋ 補丁疊補丁」改寫為真正嘅物理狀態引擎。每架車得返一個物理量——`el`，即由本方向起載月台計起、已經行完嘅模型行程毫秒（行車時間加停站）——再配一份只准向前嘅運動計劃；畫面由 `el` 經運行時間模型換算。所以「倒車」「喺看板證明空嘅區間畫車」「靠幀率先至順」三類問題係結構上唔可能出現，唔係事後修正出嚟。

   - **§4a 觀測層**（[lib/mtr-occupancy.js](../lib/mtr-occupancy.js)）：審計尺同引擎讀同一份物理，避免兩邊各講各數。
     1. `stationLanes(model)` 提供兩方向嘅站序同 `cum` 行程鐘，getter 綁喺 `model.revision()`，線上學習一更新就自動跟住，唔使重建。
     2. `rowsByStation(boards, now)` 淨收本輪新鮮板（`|now − observedAt| ≤ 35 s`）；**讀過但該方向一班都冇嘅空板照樣係證據**，所以「區間無車」係直接讀出嚟，唔使靠旁證。
     3. `spans(boards, now)` 做**相鄰站差分**：把上游每班車投影到下游鐘點，再用 `shiftFit()` 搵唯一嘅「前排 $o$ 班已經入咗區間」位移。容差 $= \max(75\text{s},\,25\%\times 段行車時間) + 25\text{s}\times 中途無板站數 + 兩站輪詢時差$；冇唯一位移就回報「無證據」而唔係猜。實測連早峰 `大欖隧道` 段 2.3 分鐘咁密嘅班距都數得準（60 小時全量 485,960 次區間檢查得 527 次無法證明）。
     4. `tracks(boards, now, capMs)` 做**區間鎖定嘅多站定位**：由起載站順住差分一路行落去，為每架車嘅線鐘 `into` 計出 `[into, intoMaxMs]` 區間同 `loIdx/hiIdx`。`capMs` 收緊至半個班距——長距離橋接累積嘅誤差超過半個班距時寧願「唔定位」，都唔會將隔籬車嘅分鐘派錯人；v0.7.0 嘅區間幽靈車正係呢度黎。
     5. `monotoneMatch()` 係 1D 保序全域動態規劃（先比配對數、再比總誤差）；身份配對、跨站串連、審計三方共用同一份實作。
     6. `clockOfRow()` 把整分鐘 `ttnt` 折成線鐘毫秒並自動消化各站 `observedAt` 時差；線鐘以 25% 截尾中位數校正，唔單靠中段站牌。
   - **§4b 配對層**（`step()`、`carry()`、`foldTwins()`）：
     1. 每輪用 `monotoneMatch` 將本輪車配返畫面已有嘅 `run`，代價係 $|el - 讀數投影|$，目的地唔同兩邊各加 `DEST_PENALTY_MS` 罰分。保序即「唔准超車」，一個身分只可以喺隊列入面向前滑（公理 ⑤／⑧）。
     2. **一車一點**：`foldTwins()` 喺同方向、線鐘差 `≤ min(120 s, max(45 s, 半個班距))`、軌距差 `< TWIN_REACH_KM = 0.6 km` 時合併重疊 marker，保留本輪有實時讀數嗰個；年長 ID 只喺「新落點更加前」先轉移，所以合併永遠唔會俾人睇成倒車。唯一能否決合併嘅鐵證，係同一個月台喺同一輪_refresh_（`≤ MERGE_POLL_MS = 8 s`）列咗兩個相差超過 5 s（實時板）或超過 45 s（擬合鏈）嘅分鐘——板列兩班就係兩班車，擬合分鐘拆唔開一個已經一致嘅線鐘。
     3. **起載**只喺總站、合法短程／車廠終點（`dest = TAW / HUH / TIS`）或冷啟動發生，並要過 `mintable()`（本輪有實時證據、唔企落現有 marker 上面）；**退場**只喺證據證明消失：連續兩輪無讀數、超過 `BLIND_MAX_MS = 360 s` 全無證據、差分將區間清空的守則否決咗落點（§4c 規則 ②③）、或完成終點停留。舊版靠盲滑行撐住成十分鐘嘅估鏈已剝走。
   - **§4c 運動濾波層**（`limits()`、`commit()`、`frame()`）：$x(t+\Delta t) = x(t) + v\cdot\Delta t$，更新同 60 fps 繪製都守 $0 \le v \le v_{max}$（$v_{max}$ 由 `model.peakSpeedKmh(from,to)` 同 `SPEED_CAP_KMH = 128` 封頂）。讀數喺前面 → 以 $rate = 1 + 差距/120\text{s}$ 平滑追前，上限 `RATE_MAX = 1.35` 倍巡航；讀數喺後面 → **唔准倒車**，`into = max(disp, want)` 將車凍住，以減速至爬行／停住等證據追返，容差只得 `REVERSE_TOL_MS = 8 s`。上限由看板逐條施加，而且 `bind()` 保證舊車永遠唔會因為一條新上限退回已經畫出嘅里程：
     1. **新鮮 `ttnt = 0` 月台**將車泊喺嗰度一個 `DWELL_SEC = 30 s`；放行條件係下游讀數證明離站、或公開嗰一分鐘已經過咗 `PLAT_HOLD_MS = 45 s`，或者**該站自己嘅新板收回咗呢班車**。
     2. **差分證明空嘅區間**：無車可以入；已經入咗而且無路退回嘅，即判 void（呢個就係手機見到嘅行駛中幽靈車）。
     3. **前方新鮮站牌嘅隊列冇呢班車**：唔准入該月台，並鉗喺**段入口**（`mouth`）而唔係後面個月台嘅 dwell 之內——鉗入 dwell 會畫出一個泊喺空月台嘅圓點，正正係幽靈泊站。投影比嗰站最早嘅公開鐘點早過 `DENY_MARGIN_MS = 120 s` 先累計否決，連續兩輪（或本身係新起載）先至可以將車由畫面拿走；正喺自己月台等起步嘅車豁免，因為下游站嘅隊列講嘅係已經起程嘅車。
     4. **車自己嘅差分區間** `intoMaxMs`（觀測層證明佢行到幾遠）。
     5. **前方車嘅 `SAFE_SPACING_KM = 0.25 km`** 守則，同埋 K2 已證明清場時嘅放行下限。
   - **泊站必須有月台證據（`platformPublishes()`）**：`dwell` 係一個關於「該個月台此刻」嘅斷言，所以只有該站本輪嘅新板可以批准。板已經收回呢班車而畫面仲將佢畫成泊站 → 即刻改畫成駛離（`phase = run`）。呢一條將「幽靈泊站」由改寫前嘅 24／13 個壓到 0（8 段考卷／真實日），同時冇誤殺真車，因為真車嗰一分鐘仍然喺板上。
   - `frame()` 每幀都重做同一套鉗位（`follow()` 淨係渲染插值），所以 60 fps 之下同樣唔會倒車、唔會越過封頂；`run.passes` 記錄每次實際離站，供 `assets/train-schedule.js` 排去程鐘點。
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

## v0.4.1 實戰演算法微調（歷史，機制已被 v0.8.0 §4 取代）

- **班距 `ttnt = 0` 截斷消除**（`lib/tml-model.js` `measuredHeadways()`）：當同站同方向有 `>= 3` 班且首班為 `ttnt === 0` 時，直接只取剩餘 `ttnt >= 1` 班次（至少 2 班）計跨度，消除首班整分鐘截斷偏低，同時保留短途車喺核心段嘅交替班次。
- **終站折返出發格 1 對 1 配對**（`assets/train-schedule.js` `returnLeg()`）：對向月台以出發格建模，一次性錨定真實公開讀數；依同向車抵站時間 `arriveTerm` 升序（同時間以 `run.id` 穩定排序）逐車 1 對 1 分配 slot，每次相隔 ≥ `MIN_SLOT_MS = 30s`；已就位 `wait` 列車先佔自己嗰格。公開列只有落喺一個班距（`boardTol = cadence`）內先算呢架車，超出即屬後續班車；班距外推唔設固定視窗、錨點唔隨進度前移。短途車維持不設下程。
- **身分守恒**（`lib/tml-motion.js`）：`dedupeRuns` 保留較資深（較早 `createdAt`／揀中）嗰個 ID，`isGhostRun` 嘅 `run` 分支只在證據過期（`ms − seenAt > FRESH_EVIDENCE_MS`）先發難，两者合共大幅減少「中途突消失／漏畫實車」而維持零幽靈停站。
- **同軌最小安全間距與滑行寬限**（`lib/tml-motion.js` `frame()`）：主線同方向列車保持 `SAFE_SPACING_KM = 0.25` km 最小安全間距（跳過已到站及總站雙月台 `wait` 列車），僅以平滑減速與 `prevRenderedKm` 防倒車保護夾緊位置（被擋喺站外時狀態維持 `run`）；`COAST_MS` 由 `25s` 升至 `45s` 以跨過單輪個別站漏讀。

## v0.8.0 十條物理公理與審計閘門

審計尺（[tools/audit-replay.mjs](../tools/audit-replay.mjs)）同引擎讀同一份物理（[lib/mtr-occupancy.js](../lib/mtr-occupancy.js)），而且公理 ⑥⑦⑧⑨⑩ 只由**原始看板**推出、唔讀追蹤器內部狀態，所以引擎加補丁無法令尺閉眼：

| 公理 | 判據（由公開看板獨立推出） | 計數鍵 | 組件 |
|---|---|---|---|
| ① 唔准無故消失 | 非總站嘅車離場後 ≤60 s 喺隔籬重新出現 | `disappearance` | 身分蒸發再派號 |
| ② 新板有車必須畫 | 新鮮板讀 `ttnt ∈ {0,1}` 而畫面無車 | `missingTrain` | 漏畫實車 |
| ③ 唔准幽靈泊站 | 泊站圓點喺非終點站，而該站新板讀 nearest ≥ 3 分 | `ghostStop` | 月台圓點吹咗 |
| ④ 唔准貼尾重複 | 同向主線兩車 < `SAFE_SPACING_KM`，或 < 0.5 km 而板讀班距 ≥ 3 分 | `duplicateBunching` | 一車兩點 |
| ⑤ 總站折返合理 | 等待超過 `max(12 分, 2.2 × 班距)`，或兩車編同一出發格 | `terminusTurnaround` | `excess-wait`／`slot-collision` |
| ⑥ 唔准倒車 | 同一 `run.id` 相鄰兩輪 Δkm < −0.02 km | `backwardJump` | 向後倒退 |
| ⑦ 唔准行駛幽靈車 | 預言 ≤2.5 分抵站但該站新板 nearest ≥ 5 分；或相鄰差分證明區間 0 架車而畫面有車 | `movingGhost` | `board-void`／`void-segment` |
| ⑧ 區間車數守恆與運動學上限 | 差分證明區間實車數 ≠ 畫面車數（留月台交接寬限）；或同 id 等效速度 > 130 km/h | `segmentConservation` | `speed`／`under`／`over` |
| ⑨ 總站物理在位 | 總站（TUM DOWN／WKS UP）新板讀 nearest ≤ 2 時，畫面喺 ≤ 0.25 km 內必須有可見車，而且唔准喺上一輪（≤45 s）尚係空白時突然 pop-in | `terminusPresence` | `empty-before-depart`／`sudden-popin` |
| ⑩ 進站距離一致 | 中途站新板讀 nearest ≥ 2 時，行駛中嘅車唔准貼入該站膠囊上游 < 0.20 km（防止喺空月台貼出一個假停站） | `visualStandoff` | `standoff` |

### 離站轉態對齊（release semantics）

公理 ⑨⑩ 將「月台仲望住架車」變成硬要求，接住嘅三個源頭修正全部沿用引擎已有嘅離站語意——**「一個已經再讀過、而呢一分鐘唔再期望呢班車嘅月台，已經講完佢要講嘅嘢」**——而唔係逐案特判：

- **引擎總站月台持有**（`lib/tml-motion.js` `commit()`）：總站候車進入第一段之前，除咗自身線鐘，仲要總站本身嘅板放行——一張 35 秒內新鮮、仍然讀 `ttnt ≥ 1` 嘅出發格，就係「架車仲企喺月台」嘅最強實證；讀數轉做零或者沉默之前，畫面唔准提前入段。呢條持有同 `platformPublishes()` 對中途站 `dwell` 嘅約束係同一條原則嘅兩端。
- **尺 ⑨ 出發分鐘寬限**（`tools/audit-replay.mjs` 公理 9）：板讀 `ttnt = 0` 嘅格可以滯留成個輪詢週期——已經過咗宣布嘅出發分鐘，畫面跟住離站係物理正確，唔再欠一架上線車；只有「板仲未講走、畫面已經冇車」先計過犯。
- **尺 ⑩ 離站轉態豁免**（同檔公理 10）：目標站有新鮮格讀 `ttnt ≤ 1` 時，豁免**只綁喺嗰一刻條格望住嘅單一架車**——審計即場把宣布鎖到畫面中同方向、同終到站、`to` 指向該月台而最貼近佢嗰架車嘅 `run.id`（≤160 s 內有效）。該車其後的膠囊重疊屬於引擎離站語意帶出嘅「緊喺度出發」，唔係貼空站；早繁 138 秒班距下，後車同班次唔能借前車嘅宣布過帶，宣布過但轉眼仲貼住帶嘅車照樣計數。收緊前後 8 考卷（84）與 60 小時全量（716）逐項數字一模一樣，證明過去每一宗豁免都真係屬於被宣布嗰一架車。
- **繪畫層膠囊迴避**（`assets/app.js` `syncTrains()`）：線速 24 px/km 之下，`APPROACH_STANDOFF_KM = 0.28` 只有 6.7 px，細過月台膠囊 ±7 px 嘅帶——喺手機 1:1 px 座標下，一個完全合規格停喺站外嘅車丸會整粒蓋喺空站膠囊上面。呢個係繪畫比例撞車，唔係物理錯：渲染器改用同 `platformPublishes()` 一樣嘅規則——**車丸只准蓋住自己所屬嘅膠囊**（`dwell`／`wait` 嗰個站），其餘一律滑出 `CHIP_CLEAR = 17 px`（帶高 7 ＋ 丸徑 9 ＋ 1 px 氣位），並維持車丸之間 ≥ 21 px 間距。真實 390 px 寬度 DOM 量度證實：所有 `run` 車丸對最近膠囊嘅中心距 ≥ 17 px、同向車丸最小距 26 px，無丸貼丸亦無丸貼空站。

驗證器（[tools/validate_model.mjs](../tools/validate_model.mjs)）除內建幾何、單調運動、校正、班距、幀率無關性同身分守恒斷言外，另將 **2026-12-16 手機實測嘅兩輪真實看板**（06:06:19 與 06:06:57，非峰班距 6.7 分）寫成永久回歸：兩輪 `SIH` 讀 `2,8`、`TIS` 讀 `6,12` 都證明 SIH→TIS 區間無下行車，斷言該區間必須淨空；`KSR` 由 `3,8` 變 `2,8` 期間，喺 YUL→KSR 行駛嘅下行車必須保留原本 `run.id` 並嚴格向前。呢兩條斷言喺 v0.7.0 引擎下必定失敗（對照組已驗證），就係手機見到嘅兩個毛病。

CI（[.github/workflows/test.yml](../.github/workflows/test.yml)）對 TML 8 段黃金考卷及 9 段多綫考卷閘住全部十條：③⑤⑥⑨ 與 `segmentConservation.speed` 為絕對零，其餘分項與總量按實測訂下上限，並保留「`tools/fixtures/` 永不入 `sw.js`」嘅斷言。

## v0.9.0 多綫 DAG 佈局與動態調色（Stage 2A / 2B）

- **全 10 綫統一視覺方向**（[assets/line-meta.js](../assets/line-meta.js)）：`computeLineLayout()` 統一將 `UP` 目的地置頂（左側 `UP` 軌永遠向上、右側 `DOWN` 軌永遠向下）。Y 型分岔（`TKL LHP`、`EAL LMC`）插於分岔站上方右側縮排欄（`BRANCH_UP_X = 84`、`BRANCH_DN_X = 110`），以三次貝茲彎軌接駁主幹；`EAL RAC` 可選並聯支綫於無班次時完全摺疊，賽馬日展開於 `FOT` 旁並以 38px S 彎出入 `UNI` 與 `SHT`，確保 `FOT` 膠囊與站名互不重疊。
- **曲線列車對位與膠囊避讓**：`syncTrains()` 按 `(dir, trunk|branch)` 分組，列車沿 `edgePoint()` 繪製並於 `CHIP_CLEAR = 17px`／`TRAIN_SPACING = 21px` 推開後以 `edgeXForY()` 反解彎軌 `x` 座標，確保任何車丸都貼緊自身軌道且不遮擋非自身站膠囊。
- **主題調色盤（`linePalette()`）**：對其餘 9 綫港鐵標準色，保留主色相與 180° 補色，自動微調亮度使暗色與淺色兩主題皆滿足描邊對底色 ≥ 3:1、欄頭墨色對底色及 14% 着色 ≥ 4.5:1、以及作用中切換膠囊文字對底色 ≥ 4.5:1。`TML` 維持既有 `app.css` token 零變化。
- **切換隔離與降級**：每次切換路綫遞增 `switchGen` 並觸發 `AbortController` 取消舊請求、重置全部追蹤器與畫面狀態；半數以上非可選站回報 `curr_time="-"` 時顯示「港鐵暫停更新此綫實時資料」；可選站（`EAL RAC`）遇空 `status=0` 靜默退避 300 秒。
