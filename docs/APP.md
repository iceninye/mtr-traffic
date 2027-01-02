# 應用程式架構

`mtr-traffic` 為純靜態單頁應用（Zero-build ES Modules），無須打包工具即可直接於現代瀏覽器執行。

## 檔案結構

```
mtr-traffic/
├── index.html                 # 單頁入口（防閃白主題預載、頁首 10 綫切換列、狀態列、同行工具列、警訊列、SVG 動態圖、頁尾）
├── sw.js                      # Service Worker（mtr-traffic-shell-v22，網絡優先＋3 秒快取後備，預快取全 10 綫設定與車站色／全 98 站公開車站圖則與地標資料；tools/fixtures 永不入快取）
├── site.webmanifest           # PWA 設定
├── wrangler.jsonc             # Cloudflare Workers Static Assets 設定
├── assets/
│   ├── app.js                 # 主程式：10 綫切換隔離（AbortController）、左右循環滑動、Pointer Events 拖曳排序、只讀 window.__mtrSnapshot() 快照接口、輪詢、DAG SVG 繪圖、動畫迴圈、日／夜主題、跳站、揀車、可選 ?replay 重放
│   ├── app.css                # 樣式表（動態綫色 token、10 綫切換膠囊列與拖曳樣式、同行工具列、日／夜主題、單月台／月台徽章、揀車列、車站卡）
│   ├── line-meta.js           # 純函式：10 綫港鐵標準色、WCAG 主題調色盤、全綫轉乘表、Y 型分岔與可摺疊馬場並聯 DAG 佈局引擎（最小行距 72px）
│   ├── station-colors.js      # 全港鐵 98 站公開顏色（保留 TML 27 站）+ capsuleColor() 與 cardHeaderPalette() WCAG AA 保護（CC BY-SA 4.0，見 NOTICE 第 5 節）
│   ├── train-schedule.js      # 純函式：全綫到站時間與三級折返推算（含全 10 綫總站折返池、FIFO 排隊守恆與單／雙月台最短折返下限）
│   ├── station-card.js        # 車站卡：WCAG AA 馬賽克頂欄、實測各方向月台與樓層／全月台摺疊列表、上一站／下一站 DAG 切換、全綫轉乘與連通站、公開票價、12 類出口地點與周邊街道搜尋、站內設施／無障礙、官方 PDF（含版本標記）
│   ├── strings.js             # 繁體中文介面字串與 ~N km 格式化
│   ├── helpers.js             # 共用純函式（讀數鍵、路綫 URL/偏好/排序校準/循環切換、日／夜主題解析、NFKC 搜尋正規化、Escape、localStorage 包裝）
│   ├── own-readings.js        # 站牌讀數與畫面列車對應
│   ├── weather.js             # 天文台公開天氣：三級降級（今日預測→當前觀測→淨日期）、獨立 20 分鐘輪詢
│   └── icon.svg               # 應用圖示
├── lib/
│   ├── mtr-network.js         # 多綫站點與 route／可選站查詢
│   ├── mtr-schedule.js        # 解析港鐵 API JSON 與停駛通告（支援 valid="N"、雙側月台 1/3、viaRacecourse、curr_time="-"）
│   ├── mtr-estimate.js        # 跨站串連與 setHopModel 掛鉤（淨係供追蹤核心作候選鏈）
│   ├── mtr-occupancy.js       # 觀測層：線性快路徑＋有向分支圖單主幹差分佔用、區間鎖定多站定位、保序動態規劃與線鐘
│   ├── mtr-feed.js            # 輪詢排程、AbortSignal 取消、黑屏計數與可選站靜默退避
│   ├── mtr-proxy.js           # 可選邊緣代理 client（30 秒熔斷後直連 data.gov.hk）
│   ├── tml-model.js           # 多綫公開數據行車模型、DAG 拓撲、線上學習與 measuredHeadways
│   └── tml-motion.js          # 多綫物理狀態引擎（觀測／配對／運動三層、單月台折返池、DRL 閉環滑行）與 60 fps 繪製
├── data/
│   ├── lines/                 # 全港鐵 10 條重鐵綫設定（index.json + 10 個 <line>.json，僅含公開站名／座標／隧道與公開 API 先驗行車時間）
│   ├── station-colors.json    # 全港鐵 98 個獨立車站公開代表色（維基百科 CC BY-SA 4.0，見 NOTICE 第 5 節）
│   ├── stations-info.json     # 全港鐵 10 綫 98 站詳情（目錄化無障礙設施、10 綫公開票價、出口／12 類地點與網格參考、樓層／全月台／站內設施／街道、實測 121 站點月台、輕鐵／接駁巴士與官方 PDF，見 NOTICE 第 6、7 節）
│   ├── tml-network.json       # TML 向下兼容 27 站座標與 route（MIT）
│   ├── tml-track.json         # TML OSM 站距（ODbL）
│   ├── tml-stations-info.json # TML 完整車站卡靜態資料（同步整合全 98 站公開圖則出口、地點、樓層與街道，見 NOTICE 第 6、7 節）
│   └── config.json            # 可選 feedProxy URL（預設空字串）
├── worker/                    # 可選 Cloudflare Worker（合併站點 API 請求）
└── tools/                     # 資料建置與靜態／模型／API 驗證腳本
    ├── build_all_stations_info.py # 從公開 CSV／維基百科／OSM／10 日實錄重建 station-colors.json 與 stations-info.json
    ├── integrate_mtr_maps.py  # 將港鐵公開街道圖／位置圖整理資料整合至 stations-info.json 與 tml-stations-info.json
    ├── audit-replay.mjs       # 黃金考卷離線重放審計（--line <CODE>，DAG 10 條物理公理）
    └── fixtures/              # 公開 API 錄影考卷（TML 8 段 + multiline 9 段，只作 CI 離線測試，**永不**入 sw 快取）
```

## 頁面元件

- **頁首（`.top`）**：動態綫名標題、香港時間即時鐘（下面一行為今日日期＋天文台公開天氣，見 `assets/weather.js`）、**10 綫橫向切換膠囊列（`#line-bar`）**（讀自 `data/lines/index.json`，支援 `?line=XXX`、`#XXX` 與 `localStorage` 記憶，預設 `TML`；切換時以 `AbortController` ＋ generation counter 取消舊請求並徹底重置狀態）、連線狀態燈與列車／站數統計、**快速跳站選單（`#station-jump`）**、**日間／夜間主題開關（`#theme-toggle`）**（切換主題時即時重算綫色調色盤與全 98 站膠囊亮度）、即時星期與班距徽章，以及由當前路綫 `directions` 驅動嘅圖例列（例如 `DRL` 顯示 `往欣澳／往迪士尼`）。
- **橫幅（`#alert`）**：優先序為港鐵停駛通告 → 半數以上非可選站 `curr_time="-"` 黑屏提示（「港鐵暫停更新此綫實時資料」）→ 服務提示訊息 → 真實延誤提示（`isdelay="Y"`）。
- **SVG 主圖（`#diagram`）**：全 10 綫統一 `UP` 方向喺上方、`DOWN` 喺下方；依真實軌距比例排列（最小間距 `72px`、隧道主幹 `>= 86px`、分岔與 `RAC` 展開間距 `>= 74px`），所有站膠囊均採用各站專屬公開色並經 `capsuleColor()` 保護；站間標註 `~N km` 及由配置 `tunnels` 驅動嘅隧道／大橋名（雙行垂直置中避免撞字）；先量度 SVG 實際文字寬度再擺放 `單月台` 徽章與轉乘碼。
  - **Y 型分岔（`TKL LHP`、`EAL LMC`）**：主幹直落，支綫於分岔站右側以緊湊小縮排展開並以平滑三次貝茲彎軌接駁。
  - **可摺疊並聯馬場軌（`EAL RAC`）**：非賽馬日自動摺疊收起唔留空軌；賽馬日（`RAC` 板有班次或有 `viaRacecourse` 列車）自動展開於 `SHT` 與 `UNI` 之間，一般列車行 `FOT`、馬場列車行 `RAC` 互不重疊。
  - **特殊站與極密班距保護**：`KTL WHA`、`TKL POA`、`DRL SUN/DIS` 顯示 `單月台` 標籤；`AEL AIR` 喺倒數副欄顯示 `1/3月台`／`2/4月台`；分岔／短程列車副欄顯示 `往康城`／`往落馬洲` 等提示；多轉乘大站（`ADM`、`CEN`、`HOK`）自動改用 2 字簡稱免撞倒數欄；保留 `CHIP_CLEAR = 17px` 站膠囊避讓與 `TRAIN_SPACING = 21px` 同軌車丸間距（含反向鬆弛）。
- **揀車（`#pick-bar`）**：撳任何一架列車，右側兩欄即時切換為該車全綫到站鐘點 `HH:MM`（去程＋折返下程 `~HH:MM`），短程車終到站標 `短程車`。詳見 [docs/ALGORITHM.md](ALGORITHM.md) 第 6 節。
- **車站卡（`#station-card`）**：全部 10 條重鐵綫均採用專屬站色 70/25/5 馬賽克頂欄（`cardHeaderPalette()` 保證全 98 站 × 4 磚及灰縫文字對比度 `>= 4.5:1` WCAG AA），顯示實測各方向月台編號與單月台／雙側月台提示、相鄰站切換、全綫轉乘、兩方向實時班次、官方票價（9 綫 7 欄、機場快綫 4 欄；官方無數據之站對不顯示空表）、OpenStreetMap 出口、無障礙設施、輕鐵／接駁巴士與官方站內／街道圖 PDF；屯馬綫另保留地政總署出口地標清單。
- **頁尾（`#foot`）**：資料來源（港鐵 Next Train API）、OSM／維基百科／data.gov.hk 署名連結、免責聲明與版本／commit 連結。
