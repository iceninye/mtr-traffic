# 應用程式架構

`mtr-traffic` 為純靜態單頁應用（Zero-build ES Modules），無須打包工具即可直接於現代瀏覽器執行。

## 檔案結構

```
mtr-traffic/
├── index.html                 # 單頁入口（防閃白主題預載、頁首工具列、警訊列、SVG 動態圖、頁尾）
├── sw.js                      # Service Worker（mtr-traffic-shell-v14，網絡優先＋3 秒快取後備，只快取同 origins 檔案）
├── site.webmanifest           # PWA 設定
├── wrangler.jsonc             # Cloudflare Workers Static Assets 設定
├── assets/
│   ├── app.js                 # 主程式：資料載入、輪詢、SVG 繪圖、動畫迴圈、頁首狀態、日／夜主題、快速跳站、揀車互動
│   ├── app.css                # 樣式表（上／下行配色、日／夜主題切換與系統預設、揀車列、車站卡）
│   ├── station-colors.js      # 27 站公開顏色 + capsuleColor() 亮度下限（CC BY-SA 4.0，見 NOTICE 第 5 節）
│   ├── train-schedule.js      # 純函式：全線到站時間與三級折返推算
│   ├── station-card.js        # 車站卡：70/25/5 固定種子馬賽克頂欄、上一站／下一站切換、車程與公開票價、輕鐵與接駁巴士、「出 / EXIT」雙格出口指示牌、出口與地標、無障礙設施、公開檔案卡
│   ├── strings.js             # 繁體中文介面字串與 ~N km 格式化
│   ├── helpers.js             # 共用純函式（讀數鍵、日／夜主題解析、NFKC 搜尋正規化、Escape、localStorage 包裝）
│   ├── own-readings.js        # 站牌讀數與畫面列車對應
│   ├── weather.js             # 天文台公開天氣：三級降級（今日預測→當前觀測→淨日期）、獨立 20 分鐘輪詢
│   └── icon.svg               # 應用圖示
├── lib/
│   ├── mtr-network.js         # 27 站與兩方向 route 查詢
│   ├── mtr-schedule.js        # 解析港鐵 API JSON 與停駛通告
│   ├── mtr-estimate.js        # 跨站串連與 setHopModel 掛鉤（淨係供追蹤核心作候選鏈）
│   ├── mtr-occupancy.js       # 觀測層：相鄰看板差分、區間鎖定多站定位、保序動態規劃與線鐘
│   ├── mtr-feed.js            # 輪詢排程與錯誤／降級分類
│   ├── mtr-proxy.js           # 可選邊緣代理 client（30 秒熔斷後直連 data.gov.hk）
│   ├── tml-model.js           # 公開數據行車模型、線上學習與 measuredHeadways
│   └── tml-motion.js          # 物理狀態引擎（觀測／配對／運動三層）與 60 fps 繪製
├── data/
│   ├── tml-network.json       # 27 站座標與 route（MIT）
│   ├── tml-track.json         # OSM 站距（ODbL）
│   ├── tml-stations-info.json # 車站卡靜態資料（data.gov.hk 無障礙／票價／輕鐵／接駁巴士、OSM 出口、地政總署標籤，見 NOTICE 第 6、7 節）
│   └── config.json            # 可選 feedProxy URL（預設空字串）
├── worker/                    # 可選 Cloudflare Worker（合併 27 站 API 請求）
└── tools/                     # 資料建置與靜態／模型／API 驗證腳本
    ├── audit-replay.mjs       # 黃金考卷離線重放審計（8 條物理公理）
    └── fixtures/              # 公開 API 錄影考卷（只作 CI 離線測試，**永不**入 sw 快取）
```

## 頁面元件

- **頁首（`.top`）**：標題、香港時間即時鐘（下面一行為今日日期＋天文台公開天氣，見 `assets/weather.js`：今日預測→當前觀測→淨日期三級降級、約每 20 分鐘獨立輪詢、懸停顯示資料層級與觀測更新分鐘，署名見 NOTICE 第 8 節）、連線狀態燈與列車／站數統計、**快速跳站選單（`#station-jump`）**（一鍵平滑捲動至 27 站任一列、閃爍提示並開啟該站資訊卡）、**日間／夜間主題開關（`#theme-toggle`）**（首次造訪跟隨系統 `prefers-color-scheme`，點擊即時切換淺色／深色並寫入 `localStorage` `mtr-traffic-theme`，配合 `<head>` 預載腳本零閃白）、即時星期與班距徽章（`星期X · 繁忙/非繁忙 · 班距約 X 分`），以及精簡後嘅圖例列（上下行雙箭咀＋「往屯門／往烏溪沙」欄名）。
- **橫幅（`#alert`）**：僅於港鐵發佈通告、車站訊息或列車延誤時出現。
- **SVG 主圖（`#diagram`）**：依真實軌距比例排列 27 站（設最小間距 `62px` 確保標籤唔重疊），站間標註 `~N km` 及「大欖隧道」，站名旁顯示中文轉乘徽章（`輕鐵`、`荃灣綫`、`東涌綫`、`高鐵`、`東鐵綫`、`觀塘綫`，字色按 WCAG 4.5:1 自動選深／淺墨），並以微虛線導引線連往右側兩欄各站未來最近 2 班等寬數字（`tabular-nums`）倒數；懸停或開卡時整列高亮對齊。車站膠囊用公開嘅港鐵車站顏色（`assets/station-colors.js`，`fill-opacity: .7` 加跟主題嘅描邊，亮度下限保證 3:1 非文字對比，切換日／夜主題時即時重算）；列車以膠囊外框／發光圓點沿上下行軌平滑移動。
- **揀車（`#pick-bar`）**：撳（或用 Tab 聚焦後按 Enter／空白鍵）任何一架列車，右側兩欄即時切換為該車嘅全線到站鐘點 `HH:MM`（去程喺自己方向欄、折返下程喺對面欄並標為 `~HH:MM`，終站折返按前車 FIFO 排隊 1 對 1 分配對向月台班次），頂部列出方向、終到站、當前位置、已過站數與下程資料來源，各段以 `·` 分隔符（`.pk-sep`）相連；若該車係短程車，佢終到嗰站嘅自己方向欄會喺最後有效到站鐘點下面標 `短程車`（`10px`，只喺揀車模式顯示，幾何上留喺該站行帶內唔撞下一站）。再撳同一架車、撳空白位或按 `Esc` 返回全綫倒數視圖。列頭檔詳見 [docs/ALGORITHM.md](ALGORITHM.md) 第 6 節。
- **車站卡（`#station-card`）**：撳（或 Tab 聚焦後按 Enter／空白鍵、或由頁首快速跳站選取）任何一個車站列即彈出；頂欄依該站公開底色與站碼固定 seed 生成離線 **inline SVG 70/25/5 真馬賽克**，深色站名自動加 `1px` 淺色對比描邊；頂欄下方設**相鄰車站切換列（`‹ 上一站` / `XX / 27` / `下一站 ›`）**，支援點擊或鍵盤 `ArrowLeft`／`ArrowRight` 沿綫逐站瀏覽；卡內依次為：完整中文轉乘路綫（含柯士甸站往香港西九龍站及尖東站往尖沙咀站行人通道提示、新界西北 4 站**輕鐵路綫編號**及 5 站可展開嘅**港鐵接駁巴士路綫**）、該站兩個方向**最多 4 班**實時班次、**車程與車費估算器**（任選目的地即顯示站數、公開軌距公里數、行車模型預計分鐘，以及 data.gov.hk 公開八達通成人／學生・小童／樂悠咭 60+／長者・殘疾與單程票成人／特惠票價）、**出口與周邊地標**（「出 / EXIT」雙格出口指示牌、地標類別標籤 `大廈／地點／街道／交通`、距離估算及支援全半角 NFKC 正規化嘅即打即篩搜尋框）、無障礙設施、兩張港鐵公開檔案卡同資料來源署名。
- **頁尾（`#foot`）**：資料來源（港鐵 Next Train API）、OSM／維基百科／data.gov.hk 署名連結、免責聲明與版本／commit 連結。
