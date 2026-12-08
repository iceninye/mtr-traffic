# 演算法與推算管線

本專案只使用港鐵公開 Next Train API 嘅各站到站倒數，透過五步管線推算並繪製列車位置：

1. **抓取與解析**（[lib/mtr-feed.js](../lib/mtr-feed.js)、[lib/mtr-schedule.js](../lib/mtr-schedule.js)）
   每 20.5 秒輪詢一次（27 個站），取得各班次嘅目的地、`ttnt`（分鐘）、`time`（精確到站鐘點 `dueAt`）、`timeType`（`A` 到站 / `D` 開出）、月台與延誤標誌。`boardDueMs()` 對整分鐘捨入嘅實時到達讀數減去 30 秒作為中心估計（`source === "+"`、`timeType === "D"` 或 `ttnt === 0` 除外）。

2. **跨站串連**（[lib/mtr-estimate.js](../lib/mtr-estimate.js)）
   透過 `setHopModel((from, to) => model.arrivalGapMinutes(from, to))` 使用當前行車模型提供嘅站間時間（行車＋30 秒停站），將同一列車在不同下游車站出現嘅倒數讀數串連為單一 `train` 物件與其 `obs` 陣列。

3. **行車模型與線上校正**（[lib/tml-model.js](../lib/tml-model.js)）
   - **初始先驗**：`segmentMinutes(hopKm * 1000) * 60`，距離來自 OpenStreetMap 軌距（[data/tml-track.json](../data/tml-track.json)）。
   - **線上學習**：`learn()` 讀取同一列車相鄰兩站實時到站時間差 `due(k+1) - due(k) - 30s`，過濾殘差 `> 240s` 嘅異常樣本後，以衰減係數 `0.985` 按方向（`from>to`）更新修正量（上限 `±180s`），並存於 `localStorage`（`mtr-traffic-learned-v1`）。
   - **起點擬合**：`fitOrigin()` 綜合該車所有 `obs` 反推離開路徑起點嘅時間 `t0`（加權中位數過濾離群點後加權平均）。
   - **速度曲線**：`profile()` 假設加減速度 `1.0 m/s²`，按每段實際距離與當前修正後行車時間解出巡航速度（短段自動退化為三角形曲線），確保車速與時間嚴格吻合。

4. **身分追蹤與彈簧平滑**（[lib/tml-motion.js](../lib/tml-motion.js)）
   - 跨快照以方向、目的地及距離（`< 2.6 km`）配對既有列車身分，失去訊號時維持短期滑行（`25s`，近總站最後一站最多 `300s`），並對同方向距離 `< 0.25 km` 嘅重複候選去重。
   - 透過 `follow()`（120 Hz 固定步長臨界阻尼彈簧，`SPRING = 0.6`、追趕上限 `0.3 s/s`）平滑修正 `t0Disp`，避免列車倒車或跳動。
   - `withSpacing()` 比較同源頭同方向前車嘅 `t0` 差值與實測班距，若超出 `60s` 以上（且在合理範圍 `2.5×` 班距內），標記為黃色 `班距 +Xs`。

5. **班距與站牌同步**（[assets/app.js](../assets/app.js)、[assets/own-readings.js](../assets/own-readings.js)）
   - `measuredHeadways()` 計算各站同方向多班車間距之中位數，再取上／下行中位數決定頁首繁忙狀態（`≤ 240s`）及班距分鐘數。
   - `ownReadings()` 將每個站牌讀數對應到畫面列車 ID，配合 `dotLeft()` 喺圓點開離月台 `> 5m` 後即時隱藏該站「即將」字樣。

6. **揀中列車嘅全綫到站時間**（[assets/train-schedule.js](../assets/train-schedule.js)）
   - **去程**：每站時間按優先序取「本頁實測通過（`run.passes`，由 [lib/tml-motion.js](../lib/tml-motion.js) 喺每次成功擬合時記錄）＞ 看板實測（`run.train.obs` 經 `model.boardDueMs()`）＞ 模型回填（`run.t0 + cumArrival(path)`）」，標記為 `seen`／`board`／`model`，再經 `monotonic()` 強制每站至少相距 `DWELL_SEC = 30` 秒，杜绝倒退。
   - **折返下程**：只有終到 TUM／WKS 嘅全程車先計算；`want = 抵達總站時刻 + TURN_MIN_SEC * 1000`，然後三級取值：
     1. `board`：總站對向月台有一班公開 `dueAt` 落喺 `[want, 最新讀數時刻 + SCHED_HORIZON_MS]`，直接用該公開出發鐘點。
     2. `cadence`：冇未來的公開出發，就用該月台過去讀數嘅中位班距逐步外推（最多 `CADENCE_STALE = 3` 個班距，超出即當過舊）。
     3. `model`：該月台完全冇讀數，但全綫對向班距仍量度到 → 只承諾 `want`（公開緩衝）本身。
     - 三級皆冇資料（例如非服務時間）→ 唔編造下程，`returnSource = "none"`，該欄顯示「不設下程」。
   - **短程車**（終到唔係 TUM／WKS，例如 TWW 荃灣西）：無公開資料說明佢之後以邊個方向折返，所以唔計下程，且該車路徑以外嘅站一律顯示 `—`。
   - 所有下程值一律加 `~` 前綴（`strings.js` 嘅 `tilde()`），並由 `returnSource` 決定頭檔來源標籤與顏色，令「有公開出發時間錨定」同「純推算」分得開。

7. **配色規則**（[assets/station-colors.js](../assets/station-colors.js)、[assets/app.css](../assets/app.css)）
   - 行車方向：`UP` = 烏溪沙 → 屯門（往屯門）、`DOWN` = 屯門 → 烏溪沙（往烏溪沙）；`lib/tml-model.js` 嘅 `directionOf()` 以 `km(尾站) >= km(頭站)` 判 `DOWN`，距離軸來自 OSM 下行軌距，所以 `model.order`（`TML-DT`）係 TUM→WKS。上行取屯馬綫品牌色 `#9a3b26`，下行取其 HSL 補色 `#26859a`（色相 10.86° → 190.86°，飽和度／亮度相同）；暗色頁品牌色作描邊只有 2.84:1，故兩條線同時提升到 `#d4664a` / `#2e9ab3`，欄頭文字另用 `--*-ink`。
   - 車站膠囊：`STATION_COLORS` 逐個照抄中文維基百科公開模板（見 [docs/mtr_code_artifact.md](mtr_code_artifact.md) 同 NOTICE 第 5 節），以 `CAPSULE_ALPHA = 0.7` 上色。圖形唔放文字（站名喺膠囊以外，用 `var(--text)`），所以只需符合 WCAG 1.4.11 非文字對比 3:1。`capsuleColor()` 保持色相與飽和度不變，只將亮度推向可讀方向（暗色提亮、光色壓暗），直到**合成後**（0.7 透明度疊上主題底色）剛好達到 3:1；已合格嘅顏色原樣返回。另有跟主題嘅描邊（`stroke: var(--text)`）負責喺任何底色下都睇到膠囊形狀。
   - 文字同狀態描邊用 `--*-ink`，唔用原始品牌色：`--warn #d29922` / `--good #3fb950` 喺淺色頁對 `#f4f6f9` 只有 2.33 / 2.35:1，所以 `~HH:MM`、「現在到站」同延遲列車嘅描邊改用同色相嘅 `--warn-ink #7a5914` / `--good-ink #256c2f`（淺色 5.94 / 5.94，暗色沿用原值 7.80 / 7.75）；淺色 `--muted` 調至 `#546070`，因為佢喺選中欄底色上原本只得 3.93。「已經過」同「無資料」嘅淡出靠**字級**（13 / 11.5 / 11 px）而唔靠 `opacity`——半透明字形會同佢脚下嗰條欄着色混合，淺色頁會跌穿 4.5:1。選中欄底色亦因此封顶喺 `opacity: 0.16`（0.22 已經會令最深嘅墨色跌到 4.19）。
   - 驗證器 `tools/validate_model.mjs` 對 27 站 × 兩主題硬斷言 `contrastRatio >= 3`、色相漂移 `< 1°`、飽和度漂移 `< 0.02`；另外直接讀 [assets/app.css](../assets/app.css) 嘅 token 值，斷言行車線對頁面底色 ≥3、膠囊描邊 ≥3，並對 `--text` / `--muted` / `--warn-ink` / `--good-ink` 逐個對頁面、兩條選中欄底色、警示條底色、資訊欄與面板 ≥4.5，同欄頭字色對自己嗰 14% 着色 ≥4.5；亦禁止 `.dg-ttnt` / `.pk-*` / `.alert b` 直接引用 `var(--warn|good|up|down)` 或靠 `opacity` 淡化。

## 我方假設（唔係港鐵公開標準）

- `TURN_MIN_SEC = 120`：總站折返（司机換端／走月台）嘅工程估計緩衝，用嚟規定「最早可能開返」嘅時刻；唔係港鐵公佈嘅標準，亦唔代表實際班次。佢同 `lib/tml-model.js` 嘅 `TERMINAL_HOLD_SEC = 40`（語義係列車仲企喺月台、未算完成行程）係兩件唔同嘅嘢。
- `DWELL_SEC = 30`：每站停站時間，全綫統一假設。
- `SCHED_HORIZON_MS = 300_000`：總站對向讀數嘅可信視窗（5 分鐘）；超過就當呢啲讀數唔再代表即將開出嘅班車。
- 下程所有鐘點都係推算，一律以 `~` 標明；上程只有 `model` 級先係推算，`seen`／`board` 級都係實測。
