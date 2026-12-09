# 資料格式與來源說明

`mtr-traffic` 的 `data/` 目錄只包含三個公開／開源靜態設定檔，**完全不含任何港鐵內部時間表、Duty Sheet、運行時間或設施資料**。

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

## 4. 瀏覽器本地儲存（`localStorage`）

- `mtr-traffic-paused`：記錄用戶是否暫停更新（`"1"` / `"0"`）。
- `mtr-traffic-learned-v2`：儲存由公開 API 學到嘅各方向站間行車時間修正（`{ "FROM>TO": { sum, n } }`，配合運動學先驗與 `ttnt ≥ 1` 過濾），供重新載入頁面時暖啟動；啟動時會自動清理舊 `mtr-traffic-learned-v1`。

## 5. 車站顏色（`assets/station-colors.js`，唔喺 `data/`）

- **來源**：中文維基百科公開頁面 `Module:Adjacent stations/港鐵` 與 `Template:港鐵車站顏色`（兩份表完整抄錄喺 [`docs/mtr_code_artifact.md`](mtr_code_artifact.md)）。
- **授權**：CC BY-SA 4.0；署名同改作聲明見 [`NOTICE.md`](../NOTICE.md) 第 5 節。
- **形態**：`{ 站碼: { bg, fg } }` 共 27 條，加路綫色 `TML_LINE_COLOR = "#9a3b26"`；`fg` 保留俾日後有文字壓喺色塊上嘅場景，目前圖面文字一律喺膠囊以外。
- **衍生值**：`capsuleColor(bg, dark)` 只調整亮度（色相／飽和度不變），使 `0.7` 透明度合成後對主題底色達到 WCAG 3:1，所以實際渲染 hex 可能同來源表格唔同；來源數值本身沒被改寫，亦冇任何港鐵內部設計檔或圖檔。
- 呢檔放喺 `assets/` 而唔係 `data/`，因此 `tools/validate_data.mjs` 對 `data/` 目錄嘅三檔白名單斷言保持不變。
