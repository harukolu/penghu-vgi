# 澎湖活地名 VGI 調查系統 — 隱私權保護與資訊安全檢核報告（正式上線版 V1.0）

本報告說明正式上線版 V1.0 針對學術調查資料隱私合規性與常見網路攻擊防護所實施之多層次縱深防禦（Defense-in-Depth）控制措施，涵蓋 Node.js + SQLite 全端架構與 GitHub Pages + Supabase 雲端架構。

---

## 一、受訪者隱私權保護設計（Privacy by Design）

### 1. 資料隔離與個人識別資訊（PII）完全剝離
- **SQLite / API 模式**：
  - 公開端點 `GET /api/public/bootstrap` 回傳前強制經由 [`sanitizePlaceForPublic()`](./public/shared/core.js) 清洗，徹底移除 `createdByProfile`、`sessionId`、`subId`、`adminRemark`、`editToken` 等內部欄位，且公開介面完全不回傳受訪者問卷清單與完訪聯絡明細。
  - 填答者聯絡姓名、電子信箱（Email）與意見回饋僅儲存於獨立之 `submissions` / `checkouts` 資料，僅限通過身分驗證之管理員於 `GET /api/admin/state` 或匯出第 6、7、10 項報表時檢視。
- **Supabase PostgreSQL RLS 模式**：
  - 採用資料表級實體隔離：公開資訊存於 `vgi_places`，管理內部元資料隔離於 `vgi_places_internal`（對匿名角色 `anon` 零存取權限），所有民眾填答紀錄存於 `vgi_submissions` 並完全拒絕匿名 `SELECT` 查詢，僅透過最小權限之 `SECURITY DEFINER` RPC 寫入。
- **前端儲存限制**：
  - 公開前台 [`public-app.js`](./public/js/public-app.js) 不將任何個人問卷資料寫入瀏覽器 `localStorage`，僅保留使用者導覽關閉狀態旗標；後台管理權杖僅儲存於分頁生命週期內之 `sessionStorage`。

### 2. IP 位址去識別化（HMAC-SHA256 單向雜湊）
- 為防範機器人刷評與暴力破解同時保障受訪者匿名性，[`server.js`](./server.js) 及 Supabase `vgi_check_rate_limit()` 函式對客戶端連線 IP 僅計算單向加密 HMAC-SHA256 雜湊值作為速率計數鍵，**不記錄亦不回傳任何原始明文 IP**。

### 3. 明確知情同意與隱私權聲明介面
- 前台身分問卷視窗與網頁頁尾皆提供 **「隱私權與研究倫理聲明（`#privacy_modal`）」**，清楚告知研究執行單位、資料收集範圍、不公開原則、IP 雜湊防護與研究團隊聯繫管道。

---

## 二、系統安全性與惡意攻擊防禦清單

| 防護面向 | 實施機制與檢核細節 | 實作位置 |
| :--- | :--- | :--- |
| **嚴格內容安全政策（CSP）** | 啟用 `default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'`，且 HTTP 回應標頭額外附加 `frame-ancestors 'none'`，完全移除所有行內 `<script>` 與 `onclick` 等事件屬性，防禦 XSS 腳本注入與點擊劫持（Clickjacking）。 | [`server.js`](./server.js)、[`index.html`](./public/index.html)、[`admin.html`](./public/admin.html) |
| **安全性 HTTP 回應標頭** | 全面附加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: strict-origin-when-cross-origin`、`Permissions-Policy`、`Cross-Origin-Opener-Policy: same-origin`（HTTPS 來源自動附加 `HSTS`）。 | [`server.js`](./server.js) |
| **管理端密碼與權杖安全** | 移除一切預設弱密碼；支援以隨機 16-byte 鹽值 + `crypto.scrypt` 與 `crypto.timingSafeEqual` 恆定時間驗證雜湊密碼。核發含效期（12 小時）與 `jti` 之 `HMAC-SHA256` 權杖。 | [`server.js`](./server.js)、[`scripts/hash-password.js`](./scripts/hash-password.js) |
| **權杖即時撤銷與 SSE 一次性票券** | 支援單一權杖 `jti` 登出撤銷及全域 `token_epoch` 遞增撤銷全部管理連線；管理端即時串流 `/api/admin/events` 不於網址傳遞主權杖，改以 `POST /api/admin/sse-ticket` 換取 30 秒內失效之一次性短票券。 | [`server.js`](./server.js)、[`core.js`](./public/shared/core.js) |
| **待審核修改權杖校驗 (`editToken`)** | 公開前台使用者更新同一回合尚未入庫之認知度投票時，必須附帶建立時取得之隨機 `editToken` 並經伺服器比對 SHA-256 雜湊值後始得修改，無法竄改他人提交紀錄。 | [`server.js`](./server.js)、[`core.js`](./public/shared/core.js) |
| **資料庫狀態隔離（禁止偽造入庫）** | 公共端點永遠強制覆寫 `status = 'pending'`，即便惡意請求偽造 `status: 'approved'` 亦無法繞過研究管理端審核直接變更公開圖台。 | [`server.js`](./server.js)、[`schema.sql`](./supabase/schema.sql) |
| **暴力破解與刷單速率限制** | 管理登入介面設每 15 分鐘 5 次失敗即鎖定回傳 HTTP `429`；公開寫入與查詢端點依 IP HMAC 限制高頻濫用；公共頁面內嵌無障礙隱藏蜜罐欄位（`.hp-trap`）。 | [`server.js`](./server.js)、[`schema.sql`](./supabase/schema.sql) |
| **空間邊界與請求載荷防護** | 公開請求本體上限 `64 KB`（超過回傳 `413`）、管理介面 `2 MB`，遞迴移除 `__proto__` / `constructor` / `prototype` 鍵防止原型污染，新增點位強制驗證落於澎湖地理框選範圍內。 | [`server.js`](./server.js) |
| **CSV 公式注入防禦** | 匯出作業全數經由 `csvSafeCell()` 對開頭為 `=`、`+`、`−`、`@`、Tab、CR 之欄位加上前導單引號跳脫，避免 Excel 開啟受訪者輸入文字時觸發 DDE/公式執行風險。 | [`core.js`](./public/shared/core.js)、[`admin-app.js`](./public/js/admin-app.js) |
| **圖磚代理白名單與路徑防穿越** | 管理端高解析主題圖輸出代理 `/api/admin/tile-proxy` 需通過管理身分驗證，且僅允許國土測繪中心 NLSC、OpenStreetMap 及 Esri 指定圖磚網域與合法 `{z}/{x}/{y}` 整數（拒絶 SSRF 與大型檔案讀取）；靜態檔案層阻擋 `.env` 等點號隱藏檔與目錄穿越（`..`）。 | [`server.js`](./server.js) |
| **零第三方執行期相依性** | 後端伺服器僅採用 Node.js 22 內建 `node:http`、`node:https`、`node:crypto`、`node:sqlite` 與官方標準介面，`package.json` `dependencies` 為 `{}`，徹底消弭 npm 供應鏈投毒風險。 | [`package.json`](./package.json) |
