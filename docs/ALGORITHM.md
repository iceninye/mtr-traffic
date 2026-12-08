# 演算法與推算管線

本專案只使用港鐵公開 Next Train API 嘅各站到站倒數，透過五步管線推算並繪製列車位置：

1. **抓取與解析**（[lib/mtr-feed.js](file:///home/antigravity/iceninye/mtr-traffic/lib/mtr-feed.js)、[lib/mtr-schedule.js](file:///home/antigravity/iceninye/mtr-traffic/lib/mtr-schedule.js)）
   每 20.5 秒輪詢一次（27 個站），取得各班次嘅目的地、`ttnt`（分鐘）、`time`（精確到站鐘點 `dueAt`）、`timeType`（`A` 到站 / `D` 開出）、月台與延誤標誌。`boardDueMs()` 對整分鐘捨入嘅實時到達讀數減去 30 秒作為中心估計（`source === "+"`、`timeType === "D"` 或 `ttnt === 0` 除外）。

2. **跨站串連**（[lib/mtr-estimate.js](file:///home/antigravity/iceninye/mtr-traffic/lib/mtr-estimate.js)）
   透過 `setHopModel((from, to) => model.arrivalGapMinutes(from, to))` 使用當前行車模型提供嘅站間時間（行車＋30 秒停站），將同一列車在不同下游車站出現嘅倒數讀數串連為單一 `train` 物件與其 `obs` 陣列。

3. **行車模型與線上校正**（[lib/tml-model.js](file:///home/antigravity/iceninye/mtr-traffic/lib/tml-model.js)）
   - **初始先驗**：`segmentMinutes(hopKm * 1000) * 60`，距離來自 OpenStreetMap 軌距（[data/tml-track.json](file:///home/antigravity/iceninye/mtr-traffic/data/tml-track.json)）。
   - **線上學習**：`learn()` 讀取同一列車相鄰兩站實時到站時間差 `due(k+1) - due(k) - 30s`，過濾殘差 `> 240s` 嘅異常樣本後，以衰減係數 `0.985` 按方向（`from>to`）更新修正量（上限 `±180s`），並存於 `localStorage`（`mtr-traffic-learned-v1`）。
   - **起點擬合**：`fitOrigin()` 綜合該車所有 `obs` 反推離開路徑起點嘅時間 `t0`（加權中位數過濾離群點後加權平均）。
   - **速度曲線**：`profile()` 假設加減速度 `1.0 m/s²`，按每段實際距離與當前修正後行車時間解出巡航速度（短段自動退化為三角形曲線），確保車速與時間嚴格吻合。

4. **身分追蹤與彈簧平滑**（[lib/tml-motion.js](file:///home/antigravity/iceninye/mtr-traffic/lib/tml-motion.js)）
   - 跨快照以方向、目的地及距離（`< 2.6 km`）配對既有列車身分，失去訊號時維持短期滑行（`25s`，近總站最後一站最多 `300s`），並對同方向距離 `< 0.25 km` 嘅重複候選去重。
   - 透過 `follow()`（120 Hz 固定步長臨界阻尼彈簧，`SPRING = 0.6`、追趕上限 `0.3 s/s`）平滑修正 `t0Disp`，避免列車倒車或跳動。
   - `withSpacing()` 比較同源頭同方向前車嘅 `t0` 差值與實測班距，若超出 `60s` 以上（且在合理範圍 `2.5×` 班距內），標記為黃色 `班距 +Xs`。

5. **班距與站牌同步**（[assets/app.js](file:///home/antigravity/iceninye/mtr-traffic/assets/app.js)、[assets/own-readings.js](file:///home/antigravity/iceninye/mtr-traffic/assets/own-readings.js)）
   - `measuredHeadways()` 計算各站同方向多班車間距之中位數，再取上／下行中位數決定頁首繁忙狀態（`≤ 240s`）及班距分鐘數。
   - `ownReadings()` 將每個站牌讀數對應到畫面列車 ID，配合 `dotLeft()` 喺圓點開離月台 `> 5m` 後即時隱藏該站「即將」字樣。
