# 澎湖活地名 VGI 調查系統 — 正式上線版 V1.0

本系統為澎湖群島地方地名、別名俗稱與空間認知度調查之學術型自發性地理資訊（Volunteered Geographic Information, VGI）正式發行版本，延續第一版嚴謹製圖美學與雙欄式互動架構，並針對正式對外公開發布進行資料庫隔離、管理端身分驗證、資安防護及 GitHub 自動化部署強化。

---

## 一、正式版 V1.0 核心特色與資料保存狀態

1. **完整保留澎管處基準資料庫**：預載入交通部觀光署澎湖國家風景區管理處 **139 處校核景點與景點背景說明**（點位主名內含括號之異名自動萃取為「別名」），初始計數皆為乾淨歸零基準（無測試污染紀錄），供正式問卷蒐集使用。
2. **嚴謹臺灣標準底圖與雙坐標系統**：
   - 圖台預設載入內政部國土測繪中心 **臺灣通用電子地圖（NLSC EMAP）**，並保留清爽街道底圖與高解析衛星／正射影像切換器。
   - 即時顯示與雙向換算 **WGS84 經緯度** 及 **TWD97 二度分帶（澎湖 119°E / 臺灣本島 121°E）** 坐標。
3. **低門檻公共填答與資料隔離架構**：
   - 地圖可視範圍即時連動右側地名目錄與鄉市快捷定位，支援點位群聚圖與填答頻次空間核密度熱點圖。
   - 民眾針對主要地名與各別名／俗稱可直接填答三階認知度（主動慣用／被動曾聞／未曾聽聞），或新增空間點位與田野口述備註。
   - 嚴格遵循 **「前台填入、後台審核」**：前台新增與認知填答先寫入隔離之待審核佇列並支援重送機制；經研究人員於後台檢核核准後方併入公開統計圖層。
   - 完成填答後點選 **「確認送出本次填答」**，可檢視填答明細、編輯身分資訊與自願留下電子信箱及建議，關閉完訪感謝視窗後自動重新整理頁面以維持獨立受訪紀錄。
4. **研究管理主控台（[`admin.html`](./public/admin.html)）**：
   - **空間點位拖曳微調與編修**：含單步座標復原、雙向坐標編輯、括號別名自動剖析。
   - **即時待審核佇列**：採台灣標準時間（UTC+8），區分「已點選完成送出」與否，支援逐筆與全部一鍵核准／退回。
   - **多坐標系 CSV 批次匯入**：支援 `EPSG:4326`、TWD97 經緯度及 TM2（119°E / 121°E）自動轉換並提供標準範例下載。
   - **10 項分項學術匯出與 JPG 主題地圖輸出**：涵蓋公開點位總表、別名表、GeoJSON、逐名稱認知度明細、背景問卷、聯絡回饋、交叉統計表、HTML 報表、完整 JSON 備份（CSV 全面啟用公式注入中和防護）；JPG 工作台支援任意圖框範圍、真實圖磚層級、核密度半徑與完整地圖要素自訂。
   - **資安防護與稽核追蹤分頁**：檢視連線模式、HTTPS 安全狀態、管理者操作稽核日誌，並支援立即撤銷全部管理權杖。

---

## 二、GitHub 網站發布與三種正式部署架構

本系統同時支援 **無需自行維運主機之 GitHub Pages 免費公開發布**，以及 **雲端／校園主機完整節點部署**。

### 架構一（推薦零伺服器發布）：GitHub Pages 靜態網站 ＋ Supabase 免費雲端資料庫

適合希望直接以 GitHub Pages 發布對外網址、無需管理雲端伺服器且資料同步穩定運作之研究團隊。

1. **建立並初始化 Supabase 資料庫**：
   - 註冊並建立一個 Supabase 專案。
   - 進入 Supabase 左側選單 **SQL Editor**，依序執行專案內之 [`supabase/schema.sql`](./supabase/schema.sql)（建立 6 張具嚴格列級權限控制 RLS 的資料表及安全 RPC 函式）。
   - 接著於 **SQL Editor** 執行 [`supabase/seed_nsa_139.sql`](./supabase/seed_nsa_139.sql)，一次預載入 139 處乾淨澎管處景點與說明。
2. **建立授權研究管理員帳號**：
   - 於 Supabase 後台 **Authentication → Users → Add user → Create new user** 新增研究者帳號（輸入 Email 與強密碼，務必勾選 **Auto Confirm User** 立即啟用）。
   - 於 SQL Editor 依該帳號 `id` 加入研究管理員白名單（`vgi_admins` 主鍵為 `user_id`，請勿使用不存在的 `email` 欄位）：
     ```sql
     INSERT INTO public.vgi_admins (user_id, label)
     SELECT id, '研究管理員'
     FROM auth.users
     WHERE email = 'researcher@your-university.edu.tw'
     ON CONFLICT (user_id) DO NOTHING;
     ```
   - 至 **Project Settings → API / API Keys** 複製 **Project URL** 與 **Publishable key (`sb_publishable_...`)** 或 **Legacy `anon` public key (`eyJ...`)**，兩者皆已相容（切勿貼上 `service_role` 或 `secret` 金鑰）。
3. **設定 GitHub Pages 與連線變數**：
   - 將本專案推送至您的 GitHub 儲存庫。
   - 前往 GitHub 儲存庫 **Settings → Pages → Build and deployment → Source**，選擇 **GitHub Actions**。
   - 前往 **Settings → Secrets and variables → Actions → Variables** 分頁，新增以下儲存庫變數（Variables）：
     | 變數名稱 | 填寫範例值 | 說明 |
     | :--- | :--- | :--- |
     | `PROD_BACKEND_MODE` | `supabase` | 指定正式版連線模式為 Supabase |
     | `PROD_SUPABASE_URL` | `https://xxxxx.supabase.co` | Supabase Project Settings → API 中之 Project URL |
     | `PROD_SUPABASE_ANON_KEY` | `eyJhbGciOi...` | Supabase anon public key（已受 RLS 嚴格限制） |
     | `PROD_RESEARCH_UNIT` | `澎湖活地名 VGI 調查研究團隊` | 顯示於隱私權聲明視窗之研究單位名稱 |
     | `PROD_CONTACT_EMAIL` | `team@your-university.edu.tw` | 研究團隊聯繫電子信箱 |
4. **自動建置與發布**：
   - `.github/workflows/deploy-pages.yml` 會於推送至 `main` 分支時自動依據上述 Variables 產生 `dist/shared/prod-config.js` 並部署至 `https://<帳號>.github.io/<儲存庫名稱>/`。
   - 公開調查前台位於根目錄（`./index.html`），研究管理控制台位於 `./admin.html`。

---

### 架構二：GitHub Pages 靜態前端 ＋ 外接 Node.js 正式 API 主機（Render／校園伺服器）

適合將靜態地圖頁面託管於 GitHub Pages、後端 SQLite 資料庫運行於自有校園主機或 Render 等雲端服務的情境。

1. **部署後端 API 主機**：
   - 於伺服器或 Render 服務設定環境變數：
     - `ADMIN_USERNAME`：管理帳號名稱
     - `ADMIN_PASSWORD_HASH`：執行 `npm run hash-password -- '您的強密碼'` 產生之加鹽 scrypt 雜湊值
     - `TOKEN_SECRET`：64 字元以上之隨機 HMAC 密鑰
     - `CORS_ALLOWED_ORIGINS`：填寫 GitHub Pages 網域（例如 `https://<帳號>.github.io`）
     - `TRUST_PROXY=true`（若經過反向代理或 Cloudflare / Render）
   - 啟動 `node server.js`（可直接使用專案根目錄 [`render.yaml`](./render.yaml) 或 [`Dockerfile`](./Dockerfile)）。
2. **設定 GitHub Actions Variables**：
   - `PROD_BACKEND_MODE` = `api`
   - `PROD_API_BASE_URL` = `https://your-api-host.example.edu.tw`（必須為正式 HTTPS API 網域）

---

### 架構三：全端單體部署（Docker / Render / 校園 Linux 主機）

將前、後端完整託管於同一台 HTTPS 主機（SQLite WAL 模式自動管理資料一致性）：

```bash
cp .env.example .env
npm run hash-password -- '請設定高強度密碼'
# 將輸出之 scrypt$... 字串寫入 .env 的 ADMIN_PASSWORD_HASH，並設定 TOKEN_SECRET 與 CORS_ALLOWED_ORIGINS
docker compose up -d
# 或直接使用 Node.js 22+：
npm start
```

首次啟動時 [`server.js`](./server.js) 會自動初始化 [`data/`](./data) 目錄下之 SQLite WAL 資料庫，並寫入乾淨無污染之 **139 處澎湖國家風景區管理處基準點位**。

---

## 三、正式上線前檢查清單

- 確認管理後台登入密碼已透過 `ADMIN_PASSWORD_HASH` 或高強度密碼設定，且無使用任何簡易測試字串。
- 確認公開對外網域皆啟用 **HTTPS**（GitHub Pages 預設強制提供 HTTPS；自建主機建議搭配 Nginx / Caddy 簽發憑證）。
- 建議定期透過管理後台「空間資料匯出 → 10. 完整研究資料庫備份 JSON」或直接備份雲端資料庫進行異地保存。
- 詳細隱私權保護與資安設計規格請參閱 [`SECURITY_AND_PRIVACY_AUDIT.md`](./SECURITY_AND_PRIVACY_AUDIT.md)。
