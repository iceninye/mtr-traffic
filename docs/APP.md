# 應用程式架構

`mtr-traffic` 為純靜態單頁應用（Zero-build ES Modules），無須打包工具即可直接於現代瀏覽器執行。

## 檔案結構

```
mtr-traffic/
├── index.html                 # 單頁入口（頁首、警訊列、SVG 動態圖、頁尾）
├── sw.js                      # Service Worker（mtr-traffic-shell-v7，網絡優先＋3 秒快取後備）
├── site.webmanifest           # PWA 設定
├── wrangler.jsonc             # Cloudflare Workers Static Assets 設定
├── assets/
│   ├── app.js                 # 主程式：資料載入、輪詢、SVG 繪圖、動畫迴圈、頁首狀態、揀車互動
│   ├── app.css                # 樣式表（上／下行配色、深／淺色模式、揀車列、車站卡）
│   ├── station-colors.js      # 27 站公開顏色 + capsuleColor() 亮度下限（CC BY-SA 4.0，見 NOTICE 第 5 節）
│   ├── train-schedule.js      # 純函式：全線到站時間與三級折返推算
│   ├── station-card.js        # 車站卡：頂欄站色、近期班次、出口與地標、無障礙設施、公開檔案卡
│   ├── strings.js             # 繁體中文介面字串與 ~N km 格式化
│   ├── helpers.js             # 共用純函式（讀數鍵、深淺色偵測、Escape、localStorage 包裝）
│   ├── own-readings.js        # 站牌讀數與畫面列車對應
│   └── icon.svg               # 應用圖示
├── lib/
│   ├── mtr-network.js         # 27 站與兩方向 route 查詢
│   ├── mtr-schedule.js        # 解析港鐵 API JSON 與停駛通告
│   ├── mtr-estimate.js        # 跨站串連與 setHopModel 掛鉤
│   ├── mtr-feed.js            # 輪詢排程與錯誤／降級分類
│   ├── mtr-proxy.js           # 可選邊緣代理 client（30 秒熔斷後直連 data.gov.hk）
│   ├── tml-model.js           # 公開數據行車模型、線上學習與 measuredHeadways
│   └── tml-motion.js          # 跨快照追蹤與 120 Hz 彈簧平滑
├── data/
│   ├── tml-network.json       # 27 站座標與 route（MIT）
│   ├── tml-track.json         # OSM 站距（ODbL）
│   ├── tml-stations-info.json # 車站卡靜態資料（data.gov.hk 無障礙、OSM 出口、地政總署標籤，見 NOTICE 第 6、7 節）
│   └── config.json            # 可選 feedProxy URL（預設空字串）
├── worker/                    # 可選 Cloudflare Worker（合併 27 站 API 請求）
└── tools/                     # 資料建置與靜態／模型／API 驗證腳本
```

## 頁面元件

- **頁首（`.top`）**：標題、香港時間即時鐘、連線狀態燈與列車／站數統計、即時星期與班距徽章（`星期X · 繁忙/非繁忙 · 班距約 X 分`）、右上方「暫停／繼續」掣，以及圖例列（短程車虛線標示、往屯門／往烏溪沙欄名、撳車提示）。
- **橫幅（`#alert`）**：僅於港鐵發佈通告、車站訊息或列車延誤時出現。
- **SVG 主圖（`#diagram`）**：依真實軌距比例排列 27 站（設最小間距 `62px` 確保標籤唔重疊），站間標註 `~N km` 及「大欖隧道」，右側兩欄顯示各站未來最近 2 班倒數（看板本身最多 4 班，班距計算仍用全量）；車站膠囊用公開嘅港鐵車站顏色（`assets/station-colors.js`，`fill-opacity: .7` 加跟主題嘅描邊，亮度下限保證 3:1 非文字對比）；列車以膠囊外框／發光圓點沿上下行軌平滑移動。
- **揀車（`#pick-bar`）**：撳（或用 Tab 聚焦後按 Enter／空白鍵）任何一架列車，右側兩欄即時切換為該車嘅全線到站鐘點 `HH:MM`（去程喺自己方向欄、折返下程喺對面欄並標為 `~HH:MM`，終站折返按前車 FIFO 排隊 1 對 1 分配對向月台班次），頂部列出方向、終到站、當前位置、已過站數與下程資料來源；再撳同一架車、撳空白位或按 `Esc` 返回全綫倒數視圖。列頭檔詳見 [docs/ALGORITHM.md](ALGORITHM.md) 第 6 節。
- **車站卡（`#station-card`）**：撳（或 Tab 聚焦後按 Enter／空白鍵）任何一個車站列即彈出；頂欄用該站公開底色與公開字色（站名 `20px` 粗體，符合大文字 3:1），卡內依次為：該站兩個方向**最多 4 班**實時班次（取自看板全量，唔受右欄 2 班限制）、**出口與周邊地標**（每個出口可展開地標清單並附距離估算，無障礙徽章只顯示港鐵公開資料有標示嘅設施，頂部搜尋框可即打即篩）、無障礙設施（出入口 `AJ` 與行動不便 `MJ` 預設展開）、兩張港鐵公開檔案卡（車站內部佈局圖／車站周邊地圖，純前端繪圖示、無外部圖片請求，點擊喺新分頁開啟官方 PDF）同資料來源署名。開卡唔會取消已揀列車；按 `Esc`、撳 `×` 或再撳另一個站即可換站／關閉，焦點會返回原本嗰一列。站卡資料由 `data/tml-stations-info.json` 提供，第一次撳站先讀取；即使讀唔到或冇看板資料，卡仍然打得開。
- **頁尾（`#foot`）**：資料來源（港鐵 Next Train API）、OSM／維基百科／data.gov.hk 署名連結、免責聲明與版本／commit 連結。
