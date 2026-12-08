# Changelog

所有重要改動都會記錄喺此檔。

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
