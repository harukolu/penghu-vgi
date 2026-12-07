/**
 * 澎湖活地名 VGI 調查系統 — 正式上線版連線設定 (prod-config.js)
 *
 * 【三種正式部署模式說明】
 * 1. 同源全端模式（Docker / Render / 校園伺服器執行 server.js）：維持以下預設值即可自動連線 `/api/*`。
 * 2. GitHub Pages 靜態前端 + Supabase 免費雲端資料庫：
 *    可直接在 GitHub 儲存庫 Settings -> Secrets and variables -> Actions -> Variables 設定
 *    PROD_SUPABASE_URL 與 PROD_SUPABASE_ANON_KEY（部署工作流程會自動產生本檔），或直接填入下方欄位。
 * 3. GitHub Pages 靜態前端 + 外接 Node.js API 主機：
 *    設定 backendMode: 'api' 並填入外部 API 完整 HTTPS 網址（例如 https://api.example.edu.tw）。
 */
window.PENGHU_PROD_CONFIG = {
  backendMode: 'auto', // 'auto' | 'api' | 'supabase'
  apiBaseUrl: '',
  supabaseUrl: '',
  supabaseAnonKey: '',
  researchUnit: '澎湖活地名 VGI 調查研究團隊',
  contactEmail: ''
};
