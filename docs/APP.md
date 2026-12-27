# 應用程式架構

`mtr-traffic` 為純靜態單頁應用（Zero-build ES Modules），無須打包工具即可直接於現代瀏覽器執行。

## 檔案結構

```
mtr-traffic/
├── index.html                 # 單頁入口（防閃白主題預載、頁首 10 綫切換列、工具列、警訊列、SVG 動態圖、頁尾）
├── sw.js                      # Service Worker（mtr-traffic-shell-v16，網絡優先＋3 秒快取後備，預快取全 10 綫設定；tools/fixtures 永不入快取）
├── site.webmanifest           # PWA 設定
├── wrangler.jsonc             # Cloudflare Workers Static Assets 設定
├── assets/
│   ├── app.js                 # 主程式：10 綫切換隔離（AbortController）、輪詢、DAG SVG 繪圖、動畫迴圈、日／夜主題、快速跳站、揀車、可選 ?replay 重放
│   ├── app.css                # 樣式表（動態綫色 token、10 綫切換膠囊列、日／夜主題、單月台／月台徽章、揀車列、車站卡）
│   ├── line-meta.js           # 純函式：10 綫港鐵標準色、WCAG 主題調色盤、全綫轉乘表、Y 型分岔與可摺疊馬場並聯 DAG 佈局引擎
│   ├── station-colors.js      # 27 站公開顏色 + capsuleColor() 亮度下限（CC BY-SA 4.0，見 NOTICE 第 5 節）
│   ├── train-schedule.js      # 純函式：全綫到站時間與三級折返推算
│   ├── station-card.js        # 車站卡：馬賽克／綫色頂欄、單月台標示、上一站／下一站切換、全綫轉乘、月台徽章（含 1/3、2/4）、車程／TML 公開票價、出口地標與無障礙設施
│   ├── strings.js             # 繁體中文介面字串與 ~N km 格式化
│   ├── helpers.js             # 共用純函式（讀數鍵、路綫 URL/偏好解析、日／夜主題解析、NFKC 搜尋正規化、Escape、localStorage 包裝）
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
│   ├── tml-network.json       # TML 向下兼容 27 站座標與 route（MIT）
│   ├── tml-track.json         # TML OSM 站距（ODbL）
│   ├── tml-stations-info.json # TML 車站卡靜態資料（data.gov.hk 無障礙／票價／輕鐵／接駁巴士、OSM 出口、地政總署標籤，見 NOTICE 第 6、7 節）
│   └── config.json            # 可選 feedProxy URL（預設空字串）
├── worker/                    # 可選 Cloudflare Worker（合併站點 API 請求）
└── tools/                     # 資料建置與靜態／模型／API 驗證腳本
    ├── audit-replay.mjs       # 黃金考卷離線重放審計（--line <CODE>，DAG 10 條物理公理）
    └── fixtures/              # 公開 API 錄影考卷（TML 8 段 + multiline 9 段，只作 CI 離線測試，**永不**入 sw 快取）
```

## 頁面元件

- **頁首（`.top`）**：動態綫名標題、香港時間即時鐘（下面一行為今日日期＋天文台公開天氣，見 `assets/weather.js`）、**10 綫橫向切換膠囊列（`#line-bar`）**（讀自 `data/lines/index.json`，支援 `?line=XXX`、`#XXX` 與 `localStorage` 記憶，預設 `TML`；切換時以 `AbortController` ＋ generation counter 取消舊請求並徹底重置狀態）、連線狀態燈與列車／站數統計、**快速跳站選單（`#station-jump`）**、**日間／夜間主題開關（`#theme-toggle`）**（切換主題時即時重算綫色調色盤與車站膠囊亮度）、即時星期與班距徽章，以及由當前路綫 `directions` 驅動嘅圖例列（例如 `DRL` 顯示 `往欣澳／往迪士尼`）。
- **橫幅（`#alert`）**：優先序為港鐵停駛通告 → 半數以上非可選站 `curr_time="-"` 黑屏提示（「港鐵暫停更新此綫實時資料」）→ 服務提示訊息 → 真實延誤提示（`isdelay="Y"`）。
- **SVG 主圖（`#diagram`）**：全 10 綫統一 `UP` 方向喺上方、`DOWN` 喺下方；依真實軌距比例排列（最小間距 `62px`），站間標註 `~N km` 及由配置 `tunnels` 驅動嘅隧道／大橋名。
  - **Y 型分岔（`TKL LHP`、`EAL LMC`）**：主幹直落，支綫於分岔站右側以緊湊小縮排展開並以平滑三次貝茲彎軌接駁。
  - **可摺疊並聯馬場軌（`EAL RAC`）**：非賽馬日自動摺疊收起唔留空軌；賽馬日（`RAC` 板有班次或有 `viaRacecourse` 列車）自動展開於 `SHT` 與 `UNI` 之間，一般列車行 `FOT`、馬場列車行 `RAC` 互不重疊。
  - **特殊站與極密班距保護**：`KTL WHA`、`TKL POA`、`DRL SUN/DIS` 顯示 `單月台` 標籤；`AEL AIR` 喺倒數副欄顯示 `1/3月台`／`2/4月台`；分岔／短程列車副欄顯示 `往康城`／`往落馬洲` 等提示；多轉乘大站（`ADM`、`CEN`、`HOK`）自動改用 2 字簡稱免撞倒數欄；保留 `CHIP_CLEAR = 17px` 站膠囊避讓與 `TRAIN_SPACING = 21px` 同軌車丸間距（含反向鬆弛）。
- **揀車（`#pick-bar`）**：撳任何一架列車，右側兩欄即時切換為該車全綫到站鐘點 `HH:MM`（去程＋折返下程 `~HH:MM`），短程車終到站標 `短程車`。詳見 [docs/ALGORITHM.md](ALGORITHM.md) 第 6 節。
- **車站卡（`#station-card`）**：TML 完整保留 70/25/5 馬賽克頂欄、出口地標、無障礙設施、官方票價、輕鐵與接駁巴士與公開檔案卡；其餘 9 綫同樣提供頂欄（單月台標示）、相鄰站切換、全綫轉乘、兩方向最多 4 班實時班次與月台編號（含 `1/3月台`／`2/4月台`），以及站數／軌距／模型車程估算。
- **頁尾（`#foot`）**：資料來源（港鐵 Next Train API）、OSM／維基百科／data.gov.hk 署名連結、免責聲明與版本／commit 連結。
