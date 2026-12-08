# 應用程式架構

`mtr-traffic` 為純靜態單頁應用（Zero-build ES Modules），無須打包工具即可直接於現代瀏覽器執行。

## 檔案結構

```
mtr-traffic/
├── index.html                 # 單頁入口（頁首、警訊列、SVG 動態圖、頁尾）
├── sw.js                      # Service Worker（mtr-traffic-shell-v1，網絡優先＋3 秒快取後備）
├── site.webmanifest           # PWA 設定
├── wrangler.jsonc             # Cloudflare Workers Static Assets 設定
├── assets/
│   ├── app.js                 # 主程式：資料載入、輪詢、SVG 繪圖、動畫迴圈、頁首狀態
│   ├── app.css                # 樣式表（支援系統深／淺色模式）
│   ├── strings.js             # 繁體中文介面字串與 ~N km 格式化
│   ├── helpers.js             # 共用純函式（讀數鍵、Escape、localStorage 包裝）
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
│   └── config.json            # 可選 feedProxy URL（預設空字串）
├── worker/                    # 可選 Cloudflare Worker（合併 27 站 API 請求）
└── tools/                     # 資料建置與靜態／模型／API 驗證腳本
```

## 頁面元件

- **頁首（`.top`）**：標題、香港時間即時鐘、連線狀態燈與列車／站數統計、即時星期與班距徽章（`星期X · 繁忙/非繁忙 · 班距約 X 分`）、右上方「暫停／繼續」掣，以及圖例列（短程車虛線標示、往屯門／往烏溪沙欄名）。
- **橫幅（`#alert`）**：僅於港鐵發佈通告、車站訊息或列車延誤時出現。
- **SVG 主圖（`#diagram`）**：依真實軌距比例排列 27 站（設最小間距 `62px` 確保標籤唔重疊），站間標註 `~N km` 及「大欖隧道」，右側兩欄顯示各站未來最多 3 班倒數；列車以膠囊外框／發光圓點沿上下行軌平滑移動。
- **頁尾（`#foot`）**：資料來源（港鐵 Next Train API）、免責聲明與版本／commit 連結。
