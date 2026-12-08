# 部署、開發與測試指南

## 本地預覽

專案無須建置步驟，用任何靜態 HTTP 伺服器即可運行：

```bash
python3 -m http.server 8080
```

打開 `http://localhost:8080`。注意 Service Worker 僅於 `localhost` 或 HTTPS 環境註冊。

## 靜態與模型驗證

需要 Node.js 22+（CI 環境見 [.github/workflows/test.yml](file:///home/antigravity/iceninye/mtr-traffic/.github/workflows/test.yml)）：

```bash
node tools/validate_data.mjs             # 檢查 27 站、OSM 軌距與 data/ 白名單
node tools/validate_no_internal_data.mjs # 掃描並禁止任何港鐵內部數據／關鍵字殘留
node tools/validate_sw.mjs               # 檢查 Service Worker SHELL 覆蓋所有載入檔案
node tools/validate_model.mjs            # 驗證單調前進、學習收斂、班距、120Hz 幀率無關性
node tools/validate_feed_errors.mjs      # 驗證 API 錯誤分類與重試退避
node tools/validate_proxy.mjs            # 驗證 Worker 合併快取與降級直連
python3 -m py_compile tools/build_data.py
for f in assets/*.js lib/*.js sw.js; do node --input-type=module --check < "$f"; done
```

## 重建 OSM 軌距資料

如須從 OpenStreetMap 重新投影各站軌距：

```bash
python3 tools/build_data.py
# 或使用已快取嘅 Overpass JSON：
python3 tools/build_data.py --osm=overpass.json
```

## 部署

### 靜態託管 / Cloudflare Workers Static Assets

根目錄已附 [wrangler.jsonc](file:///home/antigravity/iceninye/mtr-traffic/wrangler.jsonc) 與 [.assetsignore](file:///home/antigravity/iceninye/mtr-traffic/.assetsignore)，可直接部署為靜態資產（`npx wrangler deploy`），或託管於 GitHub Pages。

### 可選：`feedProxy` 邊緣快取

如希望將每位訪客每 20.5 秒發起嘅 27 個請求合併為 1 個請求，可先部署 [worker/](file:///home/antigravity/iceninye/mtr-traffic/worker/README.md) 再將網址填入 `data/config.json` 嘅 `feedProxy`。當代理失效時，前端會於 30 秒內自動降級直連 `data.gov.hk`。
