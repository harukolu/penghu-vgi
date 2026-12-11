/**
 * 澎湖活地名 VGI 調查系統 — 正式上線版共用核心模組 (Production V1.0)
 * - 大地座標轉換：WGS84 (EPSG:4326) <-> TWD97 經緯度 (EPSG:3824) / TWD97 TM2 119°澎湖分帶 (EPSG:3825) / 121°臺灣本島分帶 (EPSG:3826)
 * - 確定性 UTC+8（臺灣標準時間）引擎：nowISO() / formatTimeUTC8() / todayUTC8()
 * - CSV 公式注入防禦（csvSafeCell）、多坐標系匯入剖析與標準上傳範例產生
 * - 雙後端正式資料儲存層 ProdStore：支援 Node.js+SQLite API 與 GitHub Pages+Supabase RLS 雲端架構，具備重試佇列、管理憑證驗證與隱私隔離
 */
(function (root) {
  'use strict';

  /* ---------- 1. 大地測量與橫麥卡托二度分帶投影轉換（GRS80 橢球體） ---------- */
  const Coord = (() => {
    const a = 6378137.0;
    const f = 1 / 298.257222101;
    const k0 = 0.9999;
    const dx = 250000.0;
    const e2 = f * (2 - f);
    const ep2 = e2 / (1 - e2);
    const e4 = e2 * e2;
    const e6 = e4 * e2;
    const D = Math.PI / 180;

    function forwardTM2(lat, lon, lon0) {
      const p = lat * D;
      const l = (lon - lon0) * D;
      const s = Math.sin(p);
      const c = Math.cos(p);
      const t = Math.tan(p);
      const N = a / Math.sqrt(1 - e2 * s * s);
      const T = t * t;
      const C = ep2 * c * c;
      const A = c * l;
      const M = a * (
        (1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * p -
        (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * p) +
        (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * p) -
        (35 * e6 / 3072) * Math.sin(6 * p)
      );
      const x = dx + k0 * N * (
        A +
        (1 - T + C) * Math.pow(A, 3) / 6 +
        (5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(A, 5) / 120
      );
      const y = k0 * (
        M + N * t * (
          A * A / 2 +
          (5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4) / 24 +
          (61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(A, 6) / 720
        )
      );
      return [x, y];
    }

    function inverseTM2(x, y, lon0) {
      let lat = y / 110800;
      let lon = lon0 + (x - dx) / 102000;
      for (let i = 0; i < 12; i++) {
        const [fx, fy] = forwardTM2(lat, lon, lon0);
        const h = 1e-6;
        const [ax, ay] = forwardTM2(lat + h, lon, lon0);
        const [bx, by] = forwardTM2(lat, lon + h, lon0);
        const j11 = (ax - fx) / h, j21 = (ay - fy) / h;
        const j12 = (bx - fx) / h, j22 = (by - fy) / h;
        const det = j11 * j22 - j12 * j21;
        const rx = x - fx, ry = y - fy;
        lat += (j22 * rx - j12 * ry) / det;
        lon += (-j21 * rx + j11 * ry) / det;
        if (Math.abs(rx) + Math.abs(ry) < 1e-4) break;
      }
      return [lat, lon];
    }

    function convertToWgs84(xOrLon, yOrLat, crsCode) {
      if (xOrLon === '' || yOrLat === '' || xOrLon == null || yOrLat == null) {
        return { ok: false, lat: null, lon: null, inPenghu: false, error: '缺少坐標數值' };
      }
      const vx = Number(String(xOrLon).trim());
      const vy = Number(String(yOrLat).trim());
      if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
        return { ok: false, lat: null, lon: null, inPenghu: false, error: '坐標非有效數字' };
      }
      let lat, lon;
      if (crsCode === 'EPSG:3825') {
        if (vx < 50000 || vx > 600000 || vy < 2000000 || vy > 3200000) {
          return { ok: false, lat: null, lon: null, inPenghu: false, error: 'TM2(119°) 數值異常，請確認坐標系或 X/Y 欄位' };
        }
        [lat, lon] = inverseTM2(vx, vy, 119);
      } else if (crsCode === 'EPSG:3826') {
        if (vx < -200000 || vx > 600000 || vy < 2000000 || vy > 3200000) {
          return { ok: false, lat: null, lon: null, inPenghu: false, error: 'TM2(121°) 數值異常，請確認坐標系或 X/Y 欄位' };
        }
        [lat, lon] = inverseTM2(vx, vy, 121);
      } else {
        lon = vx;
        lat = vy;
        if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
          return { ok: false, lat: null, lon: null, inPenghu: false, error: '經緯度超出有效範圍，請確認 X(經度) 與 Y(緯度) 欄位' };
        }
      }
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return { ok: false, lat: null, lon: null, inPenghu: false, error: '坐標轉換失敗' };
      }
      const cleanLat = Number(lat.toFixed(6));
      const cleanLon = Number(lon.toFixed(6));
      const inPenghu = cleanLat >= 23.05 && cleanLat <= 23.95 && cleanLon >= 119.15 && cleanLon <= 119.90;
      return { ok: true, lat: cleanLat, lon: cleanLon, inPenghu, error: '' };
    }

    function detectTownship(lat, lon) {
      const la = Number(lat), lo = Number(lon);
      if (la < 23.27) return '七美鄉';
      if (la < 23.44) return '望安鄉';
      if (lo < 119.538 && la >= 23.55 && la <= 23.67) return '西嶼鄉';
      if (la >= 23.625) return '白沙鄉';
      if (lo >= 119.605 && la >= 23.54 && la < 23.63) return '湖西鄉';
      return '馬公市';
    }

    return {
      tm2_119: (lat, lon) => forwardTM2(lat, lon, 119),
      tm2_121: (lat, lon) => forwardTM2(lat, lon, 121),
      fromTm2: (x, y, zone) => inverseTM2(x, y, zone || 119),
      convertToWgs84,
      detectTownship,
      format(lat, lon) {
        const cleanLat = Number(lat) || 0;
        const cleanLon = Number(lon) || 0;
        const a119 = forwardTM2(cleanLat, cleanLon, 119);
        const b121 = forwardTM2(cleanLat, cleanLon, 121);
        return {
          wgsLat: cleanLat.toFixed(6),
          wgsLon: cleanLon.toFixed(6),
          twd97Lat: cleanLat.toFixed(6),
          twd97Lon: cleanLon.toFixed(6),
          wgs: `${cleanLat.toFixed(6)}, ${cleanLon.toFixed(6)}`,
          t119: `${a119[0].toFixed(2)}, ${a119[1].toFixed(2)}`,
          t121: `${b121[0].toFixed(2)}, ${b121[1].toFixed(2)}`,
          a119,
          b121
        };
      }
    };
  })();

  /* ---------- 2. 填答者身分別、年齡區間與空間範圍常數 ---------- */
  const CRS_OPTIONS = [
    { code: 'EPSG:4326', label: 'WGS84 經緯度（EPSG:4326，經度 X / 緯度 Y）', xName: '經度(Lon)', yName: '緯度(Lat)' },
    { code: 'EPSG:3824', label: 'TWD97 經緯度（EPSG:3824，經度 X / 緯度 Y）', xName: '經度(Lon)', yName: '緯度(Lat)' },
    { code: 'EPSG:3825', label: 'TWD97 二度分帶・澎湖分帶 119°E（EPSG:3825，X / Y 公尺）', xName: 'TM2_119_X', yName: 'TM2_119_Y' },
    { code: 'EPSG:3826', label: 'TWD97 二度分帶・臺灣本島 121°E（EPSG:3826，X / Y 公尺）', xName: 'TM2_121_X', yName: 'TM2_121_Y' }
  ];

  const DEFAULT_ROLES = {
    resident: {
      label: '澎湖在地居民',
      shortLabel: '澎湖居民',
      desc: '設籍或長期居住於澎湖縣之居民'
    },
    tourist: {
      label: '來訪旅客',
      shortLabel: '旅客',
      desc: '前往澎湖從事觀光旅遊或短期參訪之訪客'
    },
    scholar: {
      label: '學術研究人員',
      shortLabel: '學者',
      desc: '從事地理學、地名學、文史、觀光或空間資訊相關研究之學者與師生'
    },
    other: {
      label: '其他相關身分',
      shortLabel: '其他身分',
      desc: '駐島工作者、導覽解說人員、旅外澎湖鄉親或其他關聯身分'
    }
  };

  const AGE_RANGES = [
    '19 歲以下',
    '20–29 歲',
    '30–39 歲',
    '40–49 歲',
    '50–59 歲',
    '60–69 歲',
    '70 歲以上'
  ];

  const CATEGORIES = [
    '自然風景類',
    '生態類',
    '遊憩類',
    '文化類',
    '文化資產類',
    '藝術類',
    '其他地景或地標'
  ];

  const SYSTEMS = [
    '馬公本島系統',
    '湖西系統',
    '北海及白沙系統',
    '西嶼系統',
    '南海系統',
    '群眾外包新增點位'
  ];

  const TOWNSHIPS = ['馬公市', '湖西鄉', '白沙鄉', '西嶼鄉', '望安鄉', '七美鄉'];

  const PENGHU_TOWNSHIP_VIEWS = [
    { id: 'all', name: '澎湖全縣總覽', center: [23.565, 119.575], zoom: 11 },
    { id: '馬公市', name: '馬公市', center: [23.5655, 119.5665], zoom: 14 },
    { id: '湖西鄉', name: '湖西鄉', center: [23.583, 119.652], zoom: 13 },
    { id: '白沙鄉', name: '白沙鄉', center: [23.668, 119.585], zoom: 12 },
    { id: '西嶼鄉', name: '西嶼鄉', center: [23.602, 119.508], zoom: 13 },
    { id: '望安鄉', name: '望安鄉', center: [23.372, 119.501], zoom: 13 },
    { id: '七美鄉', name: '七美鄉', center: [23.208, 119.431], zoom: 14 }
  ];

  const PENGHU_STUDY_BOUNDARY = [
    [23.815, 119.555],
    [23.815, 119.655],
    [23.695, 119.705],
    [23.545, 119.715],
    [23.465, 119.635],
    [23.315, 119.565],
    [23.175, 119.475],
    [23.175, 119.385],
    [23.295, 119.315],
    [23.525, 119.435],
    [23.685, 119.465],
    [23.815, 119.555]
  ];

  const COGNITION_LEVELS = [
    { key: 'active', label: '主動使用（慣用）', shortLabel: '慣用', fullLabel: '主動使用（日常慣用稱呼）' },
    { key: 'passive', label: '被動認知（曾聞）', shortLabel: '曾聞', fullLabel: '被動認知（曾聞或見於文獻）' },
    { key: 'unknown', label: '未曾聽聞', shortLabel: '未聞', fullLabel: '未曾聽聞此稱呼' }
  ];

  const FAMILIARITY_LABELS = {
    '1': '1 極不熟悉',
    '2': '2 略有所聞',
    '3': '3 普通',
    '4': '4 相當熟悉',
    '5': '5 極為熟悉'
  };

  /* ---------- 3. 正式上線版預設系統文案與調查參數 ---------- */
  const DEFAULT_SITE_CONFIG = {
    siteTitle: '澎湖活地名 VGI 調查系統',
    siteSubtitle: '澎湖群島觀光景點與地方俗稱自發性地理資訊徵集平台',
    researchUnit: (root.PENGHU_PROD_CONFIG && root.PENGHU_PROD_CONFIG.researchUnit) || '澎湖活地名 VGI 調查研究團隊',
    contactEmail: (root.PENGHU_PROD_CONFIG && root.PENGHU_PROD_CONFIG.contactEmail) || '',
    privacyPolicyTitle: '研究倫理與個人資料保護聲明',
    noticeBannerText: '操作指引：請點選地圖空間點位填答各名稱認知度、補充地方俗稱，或新增遺漏景點；完成所有變更後請點選右下方「確認送出本次填答」。',
    announcementOn: false,
    announcementText: '澎湖觀光景點與地方俗稱空間資訊田野調查進行中，感謝協助填報。',
    heroLeadText: '點選地圖空間點位即可針對各名稱填答認知度或補充俗稱',
    addBtnLabel: '＋ 新增空間點位與地名',
    searchPlaceholder: '檢索地名、別名、地方俗稱（如：夢幻沙灘、頂隙滬、豬母水）…',
    heatmapBtnLabel: '填答頻次熱點圖',
    helpBtnLabel: '操作說明',
    identityBarPrompt: '填答前請先完成「填答者身分別確認與基本資料調查問卷」（完成後本列將自動隱藏）',
    identityBtnLabel: '填寫身分別與背景問卷',
    finishBtnLabel: '確認送出本次填答',
    finalSubmitNoticeText: '研究後台審核說明：您於本次填答所新增之空間點位、別名俗稱、地名認知度、田野備註與基本背景資料，均將加密傳送至研究管理後台待審核佇列；經研究人員審核通過後始併入公開學術資料庫，您的基本問卷與聯絡信箱將嚴格保密且絕不公開顯示於公開圖台。請確認下方填答筆數、明細與身分資訊後，點擊「確認完成送出」。',
    thankYouTitle: '感謝您參與澎湖活地名自發性地理資訊調查',
    thankYouBody: '您的填答資料已安全傳送至研究管理後台待審核佇列，經研究團隊審核通過後將納入澎湖群島地名學與空間認知學術資料庫。誠摯感謝您的寶貴貢獻。',
    feedbackPromptText: '請選擇是否願意留下聯絡稱呼、電子信箱及對本調查之意見回饋（選填）：',
    surveyIntroText: '本研究旨在探討不同背景群體（澎湖在地居民、來訪旅客、學術研究人員及其他相關身分）對澎湖觀光景點標準地名、別名與地方俗稱之空間認知差異。依研究倫理規範，所有背景變項採去識別化區間紀錄；提交後系統將自動隱藏身分別設定介面以維持操作畫面簡潔（重新整理網頁後始再次顯示）。',
    surveyConsentText: '本人已閱讀「研究倫理與個人資料保護聲明」，同意本次填寫之匿名空間點位、地名語料、認知度填答紀錄與基本背景區間變項，供澎湖地名學及空間資訊學術研究統計分析使用。',
    defaultJpgTitle: '澎湖群島觀光景點地名群眾外包填答頻次核密度熱點圖',
    defaultJpgSubtitle: '依各空間點位累計填答頻次加權繪製',
    defaultJpgLegendTitle: '圖例',
    defaultJpgFooterSource: '資料來源：交通部觀光署澎湖國家風景區管理處、澎湖活地名 VGI 調查計畫',
    defaultJpgFooterAuthor: '製圖單位：澎湖活地名 VGI 研究團隊',
    publicContributorDisplayMode: 'user_choice',
    autoShowTour: true,
    roles: JSON.parse(JSON.stringify(DEFAULT_ROLES)),
    tourSteps: [
      {
        stepLabel: '導覽一',
        title: '研究平台宗旨與調查整體流程',
        body: '本平台採用雙欄式學術地理圖台設計，預先導入交通部觀光署澎湖國家風景區管理處 139 處景點與說明（名稱括號內異名已自動標註為「別名」）。\n\n基本操作流程為：① 確認填答者身分別與基本問卷 → ② 於地圖或目錄瀏覽景點、填答逐名稱認知度、補充地方俗稱或新增遺漏點位 → ③ 點選「確認送出本次填答」檢視填答筆數與明細後完成送出。',
        target: ''
      },
      {
        stepLabel: '導覽二',
        title: '國土測繪中心電子地圖與三種底圖切換',
        body: '• 圖台預設採用內政部國土測繪中心「臺灣通用電子地圖」，可精確辨識聚落、道路、海岸線與觀光地標。\n• 點選地圖右上角縮圖按鈕，可隨時切換「臺灣通用電子地圖（預設）」、「清爽街道底圖」與「高解析衛星／正射影像」三種底圖。',
        target: '[data-tour="basemap"]'
      },
      {
        stepLabel: '導覽三',
        title: '六鄉市快速定位與地名／經緯度檢索',
        body: '• 地圖上方提供澎湖六鄉市快捷列（全澎湖、馬公市、湖西鄉、白沙鄉、西嶼鄉、望安鄉、七美鄉），點選可立即飛移至該區。\n• 左上角展開放大鏡搜尋框，可依地名、別名、俗稱檢索點位，或直接輸入 WGS84 經緯度（例如 23.565, 119.575）定位地圖位置。',
        target: '[data-tour="search"]'
      },
      {
        stepLabel: '導覽四',
        title: '填答者身分別確認與基本背景問卷',
        body: '• 進行地名認知度填答、補充俗稱或新增空間點位前，系統會引導您確認操作身分別（澎湖在地居民／來訪旅客／學術研究人員／其他相關身分），並填寫年齡區間、常住地、日常語言與澎湖地名熟悉度（1 至 5 分）等問卷。\n• 送出後本設定列將自動隱藏以保持操作畫面簡潔（重新整理網頁後始再次顯示）；亦可在最後送出視窗內補填或編修身分資料。',
        target: '[data-tour="identity"]'
      },
      {
        stepLabel: '導覽五',
        title: '地圖範圍連動目錄、逐名稱認知度與俗稱備註',
        body: '• 右側地名目錄會隨左側地圖目前可視範圍即時更新，並支援關鍵字檢索與身分別篩選；若視野內無點位可一鍵縮放回澎湖全縣。\n• 點選任一景點後，可針對「主要地名」及每一個「別名／俗稱」直接點選認知等級（主動使用／被動認知／未曾聽聞，並可隨時切換修改）、瀏覽景點介紹、複製 WGS84／TWD97 雙座標，或補充「＋ 新增地名變體／俗稱」與「＋ 田野備註」。',
        target: '[data-tour="directory"]'
      },
      {
        stepLabel: '導覽六',
        title: '新增遺漏空間點位與拖曳座標微調',
        body: '• 若有澎管處景點以外之在地地名或在地私房景點，點選「＋ 新增空間點位與地名」（手機版請點底部「＋ 新增點位」）。\n• 於地圖輕點放置粉紅色定位標記（或使用浮動列「以目前地圖中心設為點位」），可按住粉紅圓環拖曳微調座標（即時換算 TWD97 座標），再填寫標準地名（含括號將自動剖析別名）、俗稱、使用狀態、鄉市與類別。',
        target: '[data-tour="add"]'
      },
      {
        stepLabel: '導覽七',
        title: '點位群聚圖、填答頻次熱點圖與即時座標',
        body: '• 圖台左下角可切換「點位群聚圖」、「填答頻次熱點圖」及「熱點＋點位疊加」，展開後可依填答者身分別篩選熱區並拖曳調整核密度搜尋半徑。\n• 最下方座標列會隨游標移動即時顯示 WGS84 經緯度與 TWD97（TM2 澎湖 119°E）投影座標。',
        target: '[data-tour="viz"]'
      },
      {
        stepLabel: '導覽八',
        title: '統一「確認送出本次填答」與明細／感謝／身分確認',
        body: '• 完成所有點位瀏覽、新增或認知度填答後，請點擊右側面板底部（手機版為底部功能列右側）「確認送出本次填答」。\n• 送出視窗將顯示「本次累計填答筆數」、「變更項目明細清單」、研究「感謝詞語」、「填答者身分資訊確認與收集」，以及電子信箱／意見回饋選填欄位，點擊「確認完成送出」即可完成本次調查。',
        target: '[data-tour="finish"]'
      }
    ]
  };

  /* ---------- 4. 括號別名自動解析函式 ---------- */
  function parseParentheticalAliases(rawTitle) {
    const raw = String(rawTitle || '').trim();
    const aliases = [];
    const regex = /[（(]([^）)]+)[）)]/g;
    let m;
    while ((m = regex.exec(raw)) !== null) {
      const inside = m[1].trim();
      inside.split(/[、/／,，;；]+/).forEach((part) => {
        const clean = part.trim();
        if (clean && !aliases.includes(clean)) aliases.push(clean);
      });
    }
    let mainName = raw.replace(/\s*[（(][^）)]+[）)]\s*/g, '').trim();
    if (!mainName) mainName = raw;
    return { mainName, parenAliases: aliases, rawTitle: raw };
  }

  /* ---------- 5. CSV 安全輸出（防範公式注入）與上傳剖析工具 ---------- */
  function csvSafeCell(v) {
    const s = String(v == null ? '' : v);
    if (!s) return '';
    const isNegNum = /^-\d+(\.\d+)?$/.test(s.trim());
    const safe = !isNegNum && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  }

  function parseCsvText(text) {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            cell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cell += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(cell.trim());
          cell = '';
        } else if (ch === '\r') {
          if (clean[i + 1] === '\n') i++;
          row.push(cell.trim());
          if (row.some((c) => c !== '')) rows.push(row);
          row = [];
          cell = '';
        } else if (ch === '\n') {
          row.push(cell.trim());
          if (row.some((c) => c !== '')) rows.push(row);
          row = [];
          cell = '';
        } else {
          cell += ch;
        }
      }
    }
    if (cell !== '' || row.length > 0) {
      row.push(cell.trim());
      if (row.some((c) => c !== '')) rows.push(row);
    }
    if (!rows.length) return { headers: [], rows: [], records: [] };
    const headers = rows[0];
    const dataRows = rows.slice(1);
    const records = dataRows.map((r) => {
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = r[idx] != null ? r[idx] : ''; });
      return obj;
    });
    return { headers, rows: dataRows, records };
  }

  function buildCsvUploadTemplate(crsCode) {
    const isTm119 = crsCode === 'EPSG:3825';
    const isTm121 = crsCode === 'EPSG:3826';
    const header = isTm119
      ? ['名稱', '別名或俗稱', 'TWD97_119_X', 'TWD97_119_Y', '所屬鄉市', '遊憩系統', '地景類別', '景點說明']
      : isTm121
      ? ['名稱', '別名或俗稱', 'TWD97_121_X', 'TWD97_121_Y', '所屬鄉市', '遊憩系統', '地景類別', '景點說明']
      : ['名稱', '別名或俗稱', '經度', '緯度', '所屬鄉市', '遊憩系統', '地景類別', '景點說明'];

    const samplePts = [
      {
        name: '網垵沙灘(夢幻沙灘)',
        alias: '網垵海仔',
        lat: 23.60015,
        lon: 119.50398,
        town: '西嶼鄉',
        sys: '西嶼系統',
        cat: '生態類',
        intro: '西嶼小池角退潮顯露之金黃貝殼沙灘，名稱括號內之「夢幻沙灘」於匯入時將自動標註為別名。'
      },
      {
        name: '鎖港北極殿石塔',
        alias: '鎖港南北塔；石敢當',
        lat: 23.52180,
        lon: 119.60220,
        town: '馬公市',
        sys: '馬公本島系統',
        cat: '文化類',
        intro: '馬公鎖港里傳統鎮風避邪石塔地標，多筆別名或俗稱可用頓號或分號分隔。'
      },
      {
        name: '七美頂隙石滬(雙心石滬)',
        alias: '頂隙滬',
        lat: 23.22021,
        lon: 119.44698,
        town: '七美鄉',
        sys: '南海系統',
        cat: '自然風景類',
        intro: '七美東北海岸傳統玄武岩與硓𥑮石潮間帶石滬群，為澎湖代表性海洋文化地景。'
      }
    ];

    const rows = [header];
    for (const s of samplePts) {
      const c = Coord.format(s.lat, s.lon);
      const xVal = isTm119 ? c.a119[0].toFixed(3) : isTm121 ? c.b121[0].toFixed(3) : c.wgsLon;
      const yVal = isTm119 ? c.a119[1].toFixed(3) : isTm121 ? c.b121[1].toFixed(3) : c.wgsLat;
      rows.push([s.name, s.alias, xVal, yVal, s.town, s.sys, s.cat, s.intro]);
    }
    return '\ufeff' + rows.map((r) => r.map(csvSafeCell).join(',')).join('\r\n');
  }

  /* ---------- 6. 密碼學隨機 ID 與確定性 UTC+8 時間引擎 ---------- */
  function uid(prefix) {
    try {
      if (root.crypto && typeof root.crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(12);
        root.crypto.getRandomValues(bytes);
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        return `${prefix}-${Date.now().toString(36)}-${hex}`;
      }
    } catch (_) {}
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function toUTC8Parts(dateInput) {
    const d = dateInput instanceof Date ? dateInput : (dateInput ? new Date(dateInput) : new Date());
    if (Number.isNaN(d.getTime())) return null;
    const shifted = new Date(d.getTime() + 8 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      y: shifted.getUTCFullYear(),
      m: pad(shifted.getUTCMonth() + 1),
      d: pad(shifted.getUTCDate()),
      hh: pad(shifted.getUTCHours()),
      mm: pad(shifted.getUTCMinutes()),
      ss: pad(shifted.getUTCSeconds())
    };
  }
  function nowISO(dateInput) {
    const p = toUTC8Parts(dateInput || new Date());
    return p ? `${p.y}-${p.m}-${p.d}T${p.hh}:${p.mm}:${p.ss}+08:00` : '';
  }
  function formatTimeUTC8(dateInput) {
    if (!dateInput) return '';
    const p = toUTC8Parts(dateInput);
    return p ? `${p.y}-${p.m}-${p.d} ${p.hh}:${p.mm}:${p.ss} (UTC+8)` : String(dateInput);
  }
  function todayUTC8(dateInput) {
    const p = toUTC8Parts(dateInput || new Date());
    return p ? `${p.y}-${p.m}-${p.d}` : '';
  }

  function formatAdminRemark(sub) {
    if (sub && sub.finalConfirmed) {
      const extra = sub.checkoutMeta && (sub.checkoutMeta.email || sub.checkoutMeta.opinion || sub.checkoutMeta.contactName) ? '（含聯絡或意見回饋）' : '';
      return `使用者已點選完成送出（最終確認完訪${extra}）`;
    }
    return '未點選完成送出（前台填答已進入後台待審核佇列）';
  }

  function detectSystemByTownship(township) {
    const t = String(township || '').trim();
    if (t === '馬公市') return '馬公本島系統';
    if (t === '湖西鄉') return '湖西系統';
    if (t === '白沙鄉') return '北海及白沙系統';
    if (t === '西嶼鄉') return '西嶼系統';
    if (t === '望安鄉' || t === '七美鄉') return '南海系統';
    return '群眾外包新增點位';
  }

  function getPlaceSourceMeta(place) {
    const p = place || {};
    const isCrowd = Boolean(
      p.isSessionDraft ||
      p.source === 'crowd' ||
      String(p.id || '').startsWith('crowd-')
    );
    if (isCrowd) {
      return {
        code: 'crowd',
        isUserAdded: true,
        publicBadge: p.isSessionDraft ? '使用者新增（待審核）' : '使用者新增點位',
        adminBadge: '使用者新增',
        introHeading: '使用者補充之點位說明與地名沿革：',
        badgeClass: 'badge-source-crowd'
      };
    }
    if (p.source === 'admin') {
      return {
        code: 'admin',
        isUserAdded: false,
        publicBadge: '研究團隊建檔點位',
        adminBadge: '管理者建檔',
        introHeading: '研究團隊景點說明與地名背景：',
        badgeClass: 'badge-source-admin'
      };
    }
    if (p.source === 'csv') {
      return {
        code: 'csv',
        isUserAdded: false,
        publicBadge: '研究團隊匯入點位',
        adminBadge: '管理者匯入',
        introHeading: '研究團隊景點說明與地名背景：',
        badgeClass: 'badge-source-csv'
      };
    }
    return {
      code: 'nsa',
      isUserAdded: false,
      publicBadge: '澎管處標準景點名稱',
      adminBadge: '澎管處預載',
      introHeading: '交通部觀光署澎湖國家風景區管理處景點說明：',
      badgeClass: 'badge-source-nsa'
    };
  }

  function normalizePlaceCognition(p) {
    if (!p || typeof p !== 'object') return p;
    if (!p.knowledge || typeof p.knowledge !== 'object') {
      p.knowledge = { active: 0, passive: 0, unknown: 0 };
    } else {
      p.knowledge.active = Number(p.knowledge.active) || 0;
      p.knowledge.passive = Number(p.knowledge.passive) || 0;
      p.knowledge.unknown = Number(p.knowledge.unknown) || 0;
    }
    if (Array.isArray(p.aliases)) {
      p.aliases.forEach((al) => {
        if (!al.knowledge || typeof al.knowledge !== 'object') {
          al.knowledge = { active: 0, passive: 0, unknown: 0 };
        } else {
          al.knowledge.active = Number(al.knowledge.active) || 0;
          al.knowledge.passive = Number(al.knowledge.passive) || 0;
          al.knowledge.unknown = Number(al.knowledge.unknown) || 0;
        }
      });
    } else {
      p.aliases = [];
    }
    if (!p.counts) p.counts = { resident: 0, tourist: 0, scholar: 0, other: 0 };
    return p;
  }

  function resolvePublicContributorName(raw, displayMode) {
    if (!raw) return '';
    const isCrowd = raw.source === 'crowd' || raw.source === 'user' || String(raw.id || '').startsWith('crowd-');
    if (!isCrowd || displayMode === 'all_anonymous') return '';
    const rawName = String(raw.contributorName || '').trim();
    if (rawName) {
      if (displayMode === 'all_named') return rawName;
      return raw.showContributor !== false ? rawName : '';
    }
    return String(raw.publicContributorName || '').trim();
  }

  function sanitizePlaceForPublic(raw, displayMode) {
    const p = JSON.parse(JSON.stringify(raw || {}));
    const pubContrib = resolvePublicContributorName(raw, displayMode || 'user_choice');
    delete p.createdByProfile;
    delete p.sessionId;
    delete p.subId;
    delete p.confirmedAt;
    delete p.finalConfirmed;
    delete p.adminRemark;
    delete p._appliedCognitions;
    delete p.contributorUserId;
    delete p.contributorName;
    delete p.showContributor;
    if (pubContrib) p.publicContributorName = pubContrib;
    else delete p.publicContributorName;

    p.aliases = Array.isArray(p.aliases)
      ? p.aliases.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind || '地方俗稱',
          usage: a.usage || 'active',
          role: a.role || 'other',
          note: a.note || '',
          endorsements: Number(a.endorsements) || 0,
          knowledge: {
            active: Number(a.knowledge && a.knowledge.active) || 0,
            passive: Number(a.knowledge && a.knowledge.passive) || 0,
            unknown: Number(a.knowledge && a.knowledge.unknown) || 0
          },
          createdAt: a.createdAt || ''
        }))
      : [];

    p.notes = Array.isArray(p.notes)
      ? p.notes.map((n) => ({
          id: n.id,
          targetName: n.targetName || p.name,
          text: n.text || '',
          role: n.role || 'other',
          createdAt: n.createdAt || ''
        }))
      : [];

    return normalizePlaceCognition(p);
  }

  function extractInternalMeta(p) {
    const meta = {
      createdByProfile: p.createdByProfile || null,
      sessionId: p.sessionId || null,
      subId: p.subId || null,
      contributorUserId: p.contributorUserId || null,
      contributorName: p.contributorName || '',
      showContributor: p.showContributor !== false,
      confirmedAt: p.confirmedAt || '',
      finalConfirmed: Boolean(p.finalConfirmed),
      adminRemark: p.adminRemark || '',
      _appliedCognitions: p._appliedCognitions || {},
      aliasMeta: {},
      noteMeta: {}
    };
    (p.aliases || []).forEach((a) => {
      if (a.sessionId || a.subId || a.finalConfirmed || a.adminRemark) {
        meta.aliasMeta[a.id] = {
          sessionId: a.sessionId || null,
          subId: a.subId || null,
          finalConfirmed: Boolean(a.finalConfirmed),
          adminRemark: a.adminRemark || ''
        };
      }
    });
    (p.notes || []).forEach((n) => {
      if (n.sessionId || n.subId || n.finalConfirmed || n.adminRemark) {
        meta.noteMeta[n.id] = {
          sessionId: n.sessionId || null,
          subId: n.subId || null,
          finalConfirmed: Boolean(n.finalConfirmed),
          adminRemark: n.adminRemark || ''
        };
      }
    });
    return meta;
  }

  function syncSubmissionToPlaces(places, sub, displayMode) {
    if (!Array.isArray(places) || !sub || sub.type === 'checkout' || sub.type === 'survey') return false;
    const role = (sub.profile && sub.profile.role) || 'other';
    const isApproved = sub.status === 'approved';
    sub.adminRemark = formatAdminRemark(sub);

    if (sub.type === 'place') {
      const d = sub.data || {};
      const pid = sub.placeId || `crowd-${sub.id}`;
      sub.placeId = pid;
      const contribUserId = sub.userId || null;
      const contribName = String(d.contributorName || '').trim().slice(0, 32);
      const showContrib = d.showContributor !== false;
      const pubContribName = resolvePublicContributorName(
        { source: 'crowd', contributorName: contribName, showContributor: showContrib },
        displayMode || 'user_choice'
      );
      const idx = places.findIndex((p) => p.id === pid);

      if (!isApproved) {
        if (idx >= 0) places.splice(idx, 1);
        return true;
      }

      if (idx >= 0) {
        const pl = places[idx];
        pl.status = 'approved';
        pl.finalConfirmed = Boolean(sub.finalConfirmed);
        if (sub.confirmedAt) pl.confirmedAt = sub.confirmedAt;
        pl.adminRemark = sub.adminRemark;
        if (contribUserId) pl.contributorUserId = contribUserId;
        pl.contributorName = contribName;
        pl.showContributor = showContrib;
        if (pubContribName) pl.publicContributorName = pubContribName;
        else delete pl.publicContributorName;
        (pl.aliases || []).forEach((a) => {
          if (!a.sessionId || a.sessionId === sub.sessionId) {
            a.finalConfirmed = Boolean(sub.finalConfirmed);
            a.adminRemark = sub.adminRemark;
          }
        });
        (pl.notes || []).forEach((n) => {
          if (!n.sessionId || n.sessionId === sub.sessionId) {
            n.finalConfirmed = Boolean(sub.finalConfirmed);
            n.adminRemark = sub.adminRemark;
          }
        });
        return true;
      }

      const parsed = parseParentheticalAliases(d.name);
      const aliases = [];
      parsed.parenAliases.forEach((an, j) => {
        aliases.push({
          id: `${pid}-pa${j}`,
          name: an,
          kind: '別名',
          usage: 'active',
          role,
          note: '',
          endorsements: 1,
          knowledge: { active: 1, passive: 0, unknown: 0 },
          createdAt: sub.createdAt,
          sessionId: sub.sessionId || null,
          subId: sub.id,
          finalConfirmed: Boolean(sub.finalConfirmed),
          adminRemark: sub.adminRemark
        });
      });
      (d.aliases || []).filter((a) => a && a.name).forEach((a, j) => {
        if (!aliases.some((x) => x.name === a.name)) {
          const u = a.usage || 'active';
          aliases.push({
            id: `${pid}-al${j}`,
            name: a.name,
            kind: '地方俗稱',
            usage: u,
            role,
            note: a.note || '',
            endorsements: 1,
            knowledge: { active: u === 'passive' ? 0 : 1, passive: u === 'passive' ? 1 : 0, unknown: 0 },
            createdAt: sub.createdAt,
            sessionId: sub.sessionId || null,
            subId: sub.id,
            finalConfirmed: Boolean(sub.finalConfirmed),
            adminRemark: sub.adminRemark
          });
        }
      });
      const pc = ['active', 'passive', 'unknown'].includes(d.cognition)
        ? d.cognition
        : (d.usage === 'passive' ? 'passive' : 'active');
      const introTxt = d.desc || d.intro || '';
      places.unshift({
        id: pid,
        name: parsed.mainName,
        rawNsaTitle: d.name,
        system: d.system || '群眾外包新增點位',
        township: d.township || '馬公市',
        category: d.category || '其他地景或地標',
        lat: Number(d.lat),
        lon: Number(d.lon),
        intro: introTxt,
        source: 'crowd',
        status: 'approved',
        subId: sub.id,
        sessionId: sub.sessionId || null,
        finalConfirmed: Boolean(sub.finalConfirmed),
        confirmedAt: sub.confirmedAt || '',
        adminRemark: sub.adminRemark,
        endorsements: pc === 'unknown' ? 0 : 1,
        aliases,
        notes: [],
        counts: { resident: 0, tourist: 0, scholar: 0, other: 0, [role]: 1 },
        knowledge: { active: pc === 'active' ? 1 : 0, passive: pc === 'passive' ? 1 : 0, unknown: pc === 'unknown' ? 1 : 0 },
        createdByProfile: sub.profile || {},
        contributorUserId: contribUserId,
        contributorName: contribName,
        showContributor: showContrib,
        publicContributorName: pubContribName,
        createdAt: sub.createdAt,
        updatedAt: nowISO()
      });
      return true;
    }

    const p = places.find((x) => x.id === sub.placeId);
    if (!p) return false;
    normalizePlaceCognition(p);
    p.counts = p.counts || { resident: 0, tourist: 0, scholar: 0, other: 0 };

    if (sub.type === 'alias') {
      const d = sub.data || {};
      const aliasId = d.aliasId || `al-${sub.id}`;
      d.aliasId = aliasId;
      p.aliases = p.aliases || [];
      const aIdx = p.aliases.findIndex((a) => a.id === aliasId);
      if (!isApproved) {
        if (aIdx >= 0) {
          p.aliases.splice(aIdx, 1);
          p.counts[role] = Math.max(0, (Number(p.counts[role]) || 0) - 1);
          p.updatedAt = nowISO();
        }
        return true;
      }
      if (aIdx >= 0) {
        p.aliases[aIdx].finalConfirmed = Boolean(sub.finalConfirmed);
        p.aliases[aIdx].adminRemark = sub.adminRemark;
        return true;
      }
      const au = d.usage || 'active';
      p.aliases.push({
        id: aliasId,
        name: d.name || d.aliasName || '',
        kind: d.kind || '地方俗稱',
        usage: au,
        role,
        note: d.note || '',
        endorsements: 1,
        knowledge: { active: au === 'passive' ? 0 : 1, passive: au === 'passive' ? 1 : 0, unknown: 0 },
        createdAt: sub.createdAt,
        sessionId: sub.sessionId || null,
        subId: sub.id,
        finalConfirmed: Boolean(sub.finalConfirmed),
        adminRemark: sub.adminRemark
      });
      p.counts[role] = (Number(p.counts[role]) || 0) + 1;
      p.updatedAt = nowISO();
      return true;
    }

    if (sub.type === 'note') {
      const d = sub.data || {};
      const noteId = d.noteId || `nt-${sub.id}`;
      d.noteId = noteId;
      p.notes = p.notes || [];
      const nIdx = p.notes.findIndex((n) => n.id === noteId);
      if (!isApproved) {
        if (nIdx >= 0) {
          p.notes.splice(nIdx, 1);
          p.counts[role] = Math.max(0, (Number(p.counts[role]) || 0) - 1);
          p.updatedAt = nowISO();
        }
        return true;
      }
      if (nIdx >= 0) {
        p.notes[nIdx].finalConfirmed = Boolean(sub.finalConfirmed);
        p.notes[nIdx].adminRemark = sub.adminRemark;
        return true;
      }
      p.notes.push({
        id: noteId,
        targetName: d.targetName || p.name,
        text: d.note,
        role,
        createdAt: sub.createdAt,
        sessionId: sub.sessionId || null,
        subId: sub.id,
        finalConfirmed: Boolean(sub.finalConfirmed),
        adminRemark: sub.adminRemark
      });
      p.counts[role] = (Number(p.counts[role]) || 0) + 1;
      p.updatedAt = nowISO();
      return true;
    }

    if (sub.type === 'cognition' || sub.type === 'knowledge' || sub.type === 'endorse') {
      const d = sub.data || {};
      p._appliedCognitions = p._appliedCognitions || {};
      const target =
        d.targetType === 'alias' && (d.targetAliasId || d.targetName)
          ? (p.aliases || []).find((a) => a.id === d.targetAliasId || a.name === d.targetName)
          : p;
      if (!target) return false;
      target.knowledge = target.knowledge || { active: 0, passive: 0, unknown: 0 };

      const prev = p._appliedCognitions[sub.id];
      const prevLv = prev ? (typeof prev === 'string' ? prev : prev.level) : null;

      if (!isApproved) {
        if (prevLv) {
          target.knowledge[prevLv] = Math.max(0, (Number(target.knowledge[prevLv]) || 0) - 1);
          if (prevLv !== 'unknown') target.endorsements = Math.max(0, (Number(target.endorsements) || 0) - 1);
          p.counts[role] = Math.max(0, (Number(p.counts[role]) || 0) - 1);
          delete p._appliedCognitions[sub.id];
          p.updatedAt = nowISO();
        }
        return true;
      }

      const newLv = ['active', 'passive', 'unknown'].includes(d.level) ? d.level : 'active';
      if (!prevLv) {
        target.knowledge[newLv] = (Number(target.knowledge[newLv]) || 0) + 1;
        if (newLv !== 'unknown') target.endorsements = (Number(target.endorsements) || 0) + 1;
        p.counts[role] = (Number(p.counts[role]) || 0) + 1;
        p._appliedCognitions[sub.id] = { level: newLv, targetType: d.targetType || 'primary', targetAliasId: d.targetAliasId || null };
        p.updatedAt = nowISO();
      } else if (prevLv !== newLv) {
        target.knowledge[prevLv] = Math.max(0, (Number(target.knowledge[prevLv]) || 0) - 1);
        if (prevLv !== 'unknown') target.endorsements = Math.max(0, (Number(target.endorsements) || 0) - 1);
        target.knowledge[newLv] = (Number(target.knowledge[newLv]) || 0) + 1;
        if (newLv !== 'unknown') target.endorsements = (Number(target.endorsements) || 0) + 1;
        p._appliedCognitions[sub.id] = { level: newLv, targetType: d.targetType || 'primary', targetAliasId: d.targetAliasId || null };
        p.updatedAt = nowISO();
      }
      return true;
    }

    return false;
  }

  function applySessionCheckoutToState(places, subs, sid, checkoutMeta) {
    if (!sid || !checkoutMeta) return;
    if (Array.isArray(subs)) {
      for (const s of subs) {
        if (s.sessionId === sid || (s.profile && s.profile.id === sid)) {
          s.finalConfirmed = true;
          s.confirmedAt = checkoutMeta.confirmedAt;
          s.checkoutMeta = checkoutMeta;
          s.adminRemark = formatAdminRemark(s);
        }
      }
    }
    if (Array.isArray(places)) {
      for (const p of places) {
        if (p.sessionId === sid) {
          p.finalConfirmed = true;
          p.confirmedAt = checkoutMeta.confirmedAt;
          p.adminRemark = formatAdminRemark({ finalConfirmed: true, checkoutMeta });
        }
        (p.aliases || []).forEach((a) => {
          if (a.sessionId === sid) {
            a.finalConfirmed = true;
            a.adminRemark = formatAdminRemark({ finalConfirmed: true, checkoutMeta });
          }
        });
        (p.notes || []).forEach((n) => {
          if (n.sessionId === sid) {
            n.finalConfirmed = true;
            n.adminRemark = formatAdminRemark({ finalConfirmed: true, checkoutMeta });
          }
        });
      }
    }
  }

  function buildCleanSeedPlaces(seedArray) {
    const src = seedArray || root.PENGHU_NSA_SEED || [];
    const ts = '2026-12-07T00:00:00+08:00';
    return src.map((s, idx) => {
      const parsed = parseParentheticalAliases(s.rawTitle || s.name);
      const aliasList = [];
      parsed.parenAliases.forEach((an, j) => {
        aliasList.push({
          id: `${s.id || ('nsa-' + (idx + 1))}-pa${j}`,
          name: an,
          kind: '別名',
          usage: 'active',
          role: 'official',
          note: `剖析自澎管處原景點名稱括號標註（${parsed.rawTitle}）`,
          endorsements: 0,
          knowledge: { active: 0, passive: 0, unknown: 0 },
          createdAt: ts
        });
      });
      (s.extraAliases || []).forEach((ea, j) => {
        if (ea && ea.name && !aliasList.some((x) => x.name === ea.name)) {
          aliasList.push({
            id: `${s.id || ('nsa-' + (idx + 1))}-ea${j}`,
            name: ea.name,
            kind: '地方俗稱',
            usage: ea.usage || 'active',
            role: ea.role || 'resident',
            note: ea.note || '',
            endorsements: 0,
            knowledge: { active: 0, passive: 0, unknown: 0 },
            createdAt: ts
          });
        }
      });
      return normalizePlaceCognition({
        id: s.id || `nsa-${String(idx + 1).padStart(3, '0')}`,
        name: parsed.mainName,
        rawNsaTitle: parsed.rawTitle,
        system: s.system || '馬公本島系統',
        township: s.township || '馬公市',
        category: s.category || '自然風景類',
        lat: Number(s.lat),
        lon: Number(s.lon),
        intro: s.intro || '',
        source: 'nsa',
        status: 'approved',
        endorsements: 0,
        aliases: aliasList,
        notes: [],
        counts: { resident: 0, tourist: 0, scholar: 0, other: 0 },
        knowledge: { active: 0, passive: 0, unknown: 0 },
        createdAt: ts,
        updatedAt: ts
      });
    });
  }

  /* ---------- 7. 正式版雙後端資料引擎 ProdStore（Node SQLite API / Supabase RLS） ---------- */
  const K_ADMIN_TOKEN = 'phvgi.prod.adminToken';
  const K_ADMIN_USER = 'phvgi.prod.adminUser';
  const K_ADMIN_EXP = 'phvgi.prod.adminExp';
  const K_USER_AUTH = 'phvgi.prod.userAuth.v1';
  const K_PKCE_VERIFIER = 'phvgi.prod.pkceVerifier.v1';
  const K_ANON_PROFILE = 'phvgi.prod.anonSurvey.v1';

  function locGet(k) {
    try { return root.localStorage ? root.localStorage.getItem(k) || '' : ''; } catch { return ''; }
  }
  function locSet(k, v) {
    try { if (root.localStorage) root.localStorage.setItem(k, String(v)); } catch {}
  }
  function locDel(k) {
    try {
      if (root.localStorage && typeof root.localStorage.removeItem === 'function') {
        root.localStorage.removeItem(k);
      }
    } catch {}
  }

  function sessGet(k) {
    try { return root.sessionStorage ? root.sessionStorage.getItem(k) || '' : ''; } catch { return ''; }
  }
  function sessSet(k, v) {
    try { if (root.sessionStorage) root.sessionStorage.setItem(k, String(v)); } catch {}
  }
  function sessDel(k) {
    try { if (root.sessionStorage) root.sessionStorage.removeItem(k); } catch {}
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const ProdStore = {
    places: [],
    subs: [],
    auditLogs: [],
    securityInfo: null,
    config: JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)),
    backendMode: 'unconfigured', // 'api' | 'supabase' | 'unconfigured'
    connectionState: 'connecting', // 'connected' | 'retrying' | 'offline' | 'unconfigured'
    rev: 0,
    apiAvailable: false,
    adminUser: '',
    adminToken: '',
    adminExpiresAt: '',
    userToken: '',
    userRefreshToken: '',
    userExpiresAt: 0,
    userProfile: null,
    myAccountSubs: [],
    authError: '',
    lastError: '',
    _justLoggedInViaAuth: false,
    _role: 'public',
    _listeners: new Set(),
    _sse: null,
    _pollTimer: null,
    _editTokens: new Map(),
    _outbox: [],
    _flushingOutbox: false,

    _cfg() {
      return Object.assign(
        { backendMode: 'auto', apiBaseUrl: '', supabaseUrl: '', supabaseAnonKey: '' },
        root.PENGHU_PROD_CONFIG || {}
      );
    },

    _apiUrl(path) {
      const base = (this._cfg().apiBaseUrl || '').trim().replace(/\/$/, '');
      if (base) return `${base}${path}`;
      return path;
    },

    _supaUrl(restPath) {
      const base = (this._cfg().supabaseUrl || '').trim().replace(/\/$/, '');
      return `${base}${restPath}`;
    },

    _publicApiHeaders() {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (this.userToken) headers.Authorization = `Bearer ${this.userToken}`;
      return headers;
    },

    _supaHeaders(authRole) {
      const anon = (this._cfg().supabaseAnonKey || '').trim();
      const headers = {
        apikey: anon,
        'Content-Type': 'application/json'
      };
      if ((authRole === true || authRole === 'admin') && this.adminToken) {
        headers.Authorization = `Bearer ${this.adminToken}`;
      } else if (authRole === 'user' && this.userToken) {
        headers.Authorization = `Bearer ${this.userToken}`;
      } else if (anon.startsWith('eyJ')) {
        headers.Authorization = `Bearer ${anon}`;
      }
      return headers;
    },

    async _detectBackend() {
      const cfg = this._cfg();
      const mode = cfg.backendMode || 'auto';
      const hasSupa = Boolean(cfg.supabaseUrl && cfg.supabaseAnonKey);

      if (mode === 'supabase') {
        if (!hasSupa) {
          this.backendMode = 'unconfigured';
          this.connectionState = 'unconfigured';
          return this.backendMode;
        }
        this.backendMode = 'supabase';
        return this.backendMode;
      }

      const canTryHttp = root.location && /^https?:$/i.test(root.location.protocol);
      if (mode === 'api' || cfg.apiBaseUrl || canTryHttp) {
        try {
          const r = await fetch(this._apiUrl('/api/health'), { headers: { Accept: 'application/json' }, cache: 'no-store' });
          const ct = r.headers.get('content-type') || '';
          if (r.ok && ct.includes('application/json')) {
            const j = await r.json();
            if (j && j.ok) {
              this.backendMode = 'api';
              this.apiAvailable = true;
              this.connectionState = 'connected';
              return this.backendMode;
            }
          }
        } catch (_) {}
      }

      if (hasSupa) {
        this.backendMode = 'supabase';
        return this.backendMode;
      }

      this.backendMode = 'unconfigured';
      this.connectionState = 'unconfigured';
      return this.backendMode;
    },

    async init(opts) {
      this._role = opts && opts.role === 'admin' ? 'admin' : 'public';
      this.config = JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG));
      this.places = buildCleanSeedPlaces();
      this.subs = [];

      await this._detectBackend();

      if (this._role === 'public') {
        this._restoreUserSession();
        await this._handleSupabaseOAuthCallback();
        await this.pullPublicBootstrap();
        this._setupPublicRealtime();
        if (typeof root.addEventListener === 'function') {
          root.addEventListener('online', () => { this.flushOutbox(); this.pullPublicBootstrap(); });
        }
      }
      return this;
    },

    async initAdmin() {
      this._role = 'admin';
      this.config = JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG));
      this.places = buildCleanSeedPlaces();
      this.subs = [];
      this.adminToken = sessGet(K_ADMIN_TOKEN);
      this.adminUser = sessGet(K_ADMIN_USER);
      this.adminExpiresAt = sessGet(K_ADMIN_EXP);

      await this._detectBackend();

      if (this.backendMode === 'supabase') {
        this.connectionState = 'connected';
      }

      if (this.adminToken) {
        const ok = await this.pullAdminState(true);
        if (ok) {
          await this._setupAdminRealtime();
        }
      }
      return this;
    },

    isAdminAuthenticated() {
      return Boolean(this.adminToken);
    },

    async pullPublicBootstrap() {
      if (this.backendMode === 'api') {
        try {
          const r = await fetch(this._apiUrl('/api/public/bootstrap'), { headers: { Accept: 'application/json' }, cache: 'no-store' });
          if (r.ok) {
            const data = await r.json();
            if (data && data.ok) {
              this.rev = Number(data.rev) || 0;
              if (Array.isArray(data.places) && data.places.length) {
                this.places = data.places.map(normalizePlaceCognition);
              }
              if (data.config) {
                this.config = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)), data.config);
              }
              this.connectionState = 'connected';
              return true;
            }
          }
        } catch (_) {
          this.connectionState = 'offline';
        }
        return false;
      }

      if (this.backendMode === 'supabase') {
        try {
          const [plRes, cfgRes] = await Promise.all([
            fetch(this._supaUrl('/rest/v1/vgi_places?status=eq.approved&select=id,payload,updated_at&order=id.asc'), {
              headers: this._supaHeaders(false),
              cache: 'no-store'
            }),
            fetch(this._supaUrl('/rest/v1/vgi_site_config?id=eq.1&select=config_json'), {
              headers: this._supaHeaders(false),
              cache: 'no-store'
            })
          ]);
          if (plRes.ok) {
            const rows = await plRes.json();
            if (Array.isArray(rows) && rows.length) {
              this.places = rows.map((r) => normalizePlaceCognition(r.payload));
            }
            if (cfgRes.ok) {
              const cfgRows = await cfgRes.json();
              if (Array.isArray(cfgRows) && cfgRows[0] && cfgRows[0].config_json) {
                this.config = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)), cfgRows[0].config_json);
              }
            }
            this.connectionState = 'connected';
            return true;
          }
          this.connectionState = 'offline';
        } catch (_) {
          this.connectionState = 'offline';
        }
        return false;
      }

      this.connectionState = 'unconfigured';
      return false;
    },

    _setupPublicRealtime() {
      if (this._sse) {
        try { this._sse.close(); } catch (_) {}
        this._sse = null;
      }
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
      if (this.backendMode === 'api' && typeof EventSource !== 'undefined') {
        try {
          this._sse = new EventSource(this._apiUrl('/api/public/events'));
          this._sse.addEventListener('sync', async () => {
            await this.pullPublicBootstrap();
            this._notify({ kind: 'sync' });
          });
        } catch (_) {}
      }
      if (this.backendMode !== 'unconfigured') {
        this._pollTimer = setInterval(async () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          const prevLen = this.places.length;
          const ok = await this.pullPublicBootstrap();
          if (ok && this.places.length !== prevLen) this._notify({ kind: 'sync' });
        }, 20000);
      }
    },

    async loginAdmin(usernameOrEmail, password) {
      if (this.backendMode === 'unconfigured') {
        return { ok: false, error: '尚未設定正式後端連線（請啟動 server.js 或設定 GitHub/Supabase 連線變數）。' };
      }

      if (this.backendMode === 'api') {
        try {
          const r = await fetch(this._apiUrl('/api/admin/login'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ username: usernameOrEmail, password })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            return { ok: false, error: data.error || '登入失敗，請確認帳號與密碼。' };
          }
          this.adminToken = data.token;
          this.adminUser = data.username || usernameOrEmail;
          this.adminExpiresAt = data.expiresAt || '';
          sessSet(K_ADMIN_TOKEN, this.adminToken);
          sessSet(K_ADMIN_USER, this.adminUser);
          sessSet(K_ADMIN_EXP, this.adminExpiresAt);
          await this.pullAdminState(true);
          await this._setupAdminRealtime();
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err.message || '無法連線至研究管理伺服器。' };
        }
      }

      if (this.backendMode === 'supabase') {
        try {
          const r = await fetch(this._supaUrl('/auth/v1/token?grant_type=password'), {
            method: 'POST',
            headers: {
              apikey: (this._cfg().supabaseAnonKey || '').trim(),
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ email: usernameOrEmail, password })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.access_token) {
            const rawMsg = String(data.error_description || data.message || data.msg || data.error || '').trim();
            let friendly = rawMsg || `Supabase 管理員驗證失敗（HTTP ${r.status}）。`;
            if (/invalid login credentials|invalid_credentials/i.test(rawMsg)) {
              friendly = `信箱或密碼錯誤，請確認 Supabase Authentication 帳號密碼（${rawMsg}）。`;
            } else if (/email not confirmed/i.test(rawMsg)) {
              friendly = '此帳號尚未完成驗證，請於 Supabase Authentication → Users 刪除該帳號後重建，並務必勾選「Auto Confirm User」。';
            } else if (/invalid api key|no api key/i.test(rawMsg)) {
              friendly = `Supabase API Key 格式不正確，請檢查 GitHub Actions Variables 中的 PROD_SUPABASE_ANON_KEY（${rawMsg}）。`;
            }
            return { ok: false, error: friendly };
          }
          this.adminToken = data.access_token;
          // Verify admin allowlist via RPC
          const chk = await fetch(this._supaUrl('/rest/v1/rpc/check_vgi_admin'), {
            method: 'POST',
            headers: this._supaHeaders(true),
            body: '{}'
          });
          const chkJson = await chk.json().catch(() => ({}));
          if (!chk.ok || !chkJson.ok) {
            this.adminToken = '';
            if (chk.status === 404) {
              return { ok: false, error: '找不到 Supabase check_vgi_admin() 函式（HTTP 404），請先至 SQL Editor 完整執行 schema.sql。' };
            }
            return { ok: false, error: '此帳號尚未列入 Supabase `public.vgi_admins` 研究管理員授權名單（請依 user_id 寫入該表）。' };
          }
          this.adminUser = (data.user && data.user.email) || usernameOrEmail;
          this.adminExpiresAt = data.expires_at ? toUTC8Parts(data.expires_at * 1000) ? nowISO(data.expires_at * 1000) : '' : '';
          sessSet(K_ADMIN_TOKEN, this.adminToken);
          sessSet(K_ADMIN_USER, this.adminUser);
          sessSet(K_ADMIN_EXP, this.adminExpiresAt);
          await this.pullAdminState(true);
          await this._setupAdminRealtime();
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err.message || 'Supabase 驗證連線失敗。' };
        }
      }

      return { ok: false, error: '未知的後端模式。' };
    },

    async logoutAdmin(revokeAll) {
      if (this.backendMode === 'api' && this.adminToken) {
        try {
          await fetch(this._apiUrl('/api/admin/logout'), {
            method: 'POST',
            headers: this._adminHeaders(),
            body: JSON.stringify({ revokeAll: Boolean(revokeAll) })
          });
        } catch (_) {}
      } else if (this.backendMode === 'supabase' && this.adminToken) {
        try {
          await fetch(this._supaUrl('/auth/v1/logout'), {
            method: 'POST',
            headers: this._supaHeaders(true)
          });
        } catch (_) {}
      }
      this._clearAdminSession();
    },

    _clearAdminSession() {
      this.adminToken = '';
      this.adminUser = '';
      this.adminExpiresAt = '';
      sessDel(K_ADMIN_TOKEN);
      sessDel(K_ADMIN_USER);
      sessDel(K_ADMIN_EXP);
      if (this._sse) {
        try { this._sse.close(); } catch (_) {}
        this._sse = null;
      }
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
    },

    _adminHeaders() {
      return {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.adminToken}`
      };
    },

    async pullAdminState(forceFull) {
      if (!this.adminToken) return false;

      if (this.backendMode === 'api') {
        try {
          const q = forceFull ? '' : `?sinceRev=${this.rev}`;
          const r = await fetch(this._apiUrl(`/api/admin/state${q}`), {
            headers: { Accept: 'application/json', Authorization: `Bearer ${this.adminToken}` },
            cache: 'no-store'
          });
          if (r.status === 401) {
            this._clearAdminSession();
            this._notify({ kind: 'auth_expired' });
            return false;
          }
          if (!r.ok) return false;
          const data = await r.json();
          if (data.unchanged) return true;
          this.rev = Number(data.rev) || 0;
          this.places = Array.isArray(data.places) ? data.places.map(normalizePlaceCognition) : [];
          this.subs = Array.isArray(data.subs) ? data.subs : [];
          this.auditLogs = Array.isArray(data.auditLogs) ? data.auditLogs : [];
          this.securityInfo = data.securityInfo || null;
          if (data.config) {
            this.config = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)), data.config);
          }
          this.connectionState = 'connected';
          return true;
        } catch (_) {
          this.connectionState = 'offline';
          return false;
        }
      }

      if (this.backendMode === 'supabase') {
        try {
          const [plRes, intlRes, subRes, cfgRes] = await Promise.all([
            fetch(this._supaUrl('/rest/v1/vgi_places?select=*&order=id.asc'), { headers: this._supaHeaders(true), cache: 'no-store' }),
            fetch(this._supaUrl('/rest/v1/vgi_places_internal?select=*'), { headers: this._supaHeaders(true), cache: 'no-store' }),
            fetch(this._supaUrl('/rest/v1/vgi_submissions?select=*&order=created_at.asc'), { headers: this._supaHeaders(true), cache: 'no-store' }),
            fetch(this._supaUrl('/rest/v1/vgi_site_config?id=eq.1&select=config_json'), { headers: this._supaHeaders(true), cache: 'no-store' })
          ]);
          if (plRes.status === 401 || subRes.status === 401) {
            this._clearAdminSession();
            this._notify({ kind: 'auth_expired' });
            return false;
          }
          if (!plRes.ok || !subRes.ok) return false;
          const plRows = await plRes.json();
          const intlRows = intlRes.ok ? await intlRes.json() : [];
          const subRows = await subRes.json();
          const cfgRows = cfgRes.ok ? await cfgRes.json() : [];

          const intlMap = new Map((intlRows || []).map((r) => [r.place_id, r.internal_json || {}]));
          this.places = (plRows || []).map((r) => {
            const p = normalizePlaceCognition(r.payload);
            const intl = intlMap.get(r.id);
            if (intl) {
              if (intl.createdByProfile) p.createdByProfile = intl.createdByProfile;
              if (intl.sessionId) p.sessionId = intl.sessionId;
              if (intl.subId) p.subId = intl.subId;
              if (intl.contributorUserId) p.contributorUserId = intl.contributorUserId;
              if (intl.contributorName) p.contributorName = intl.contributorName;
              if (typeof intl.showContributor === 'boolean') p.showContributor = intl.showContributor;
              if (intl.confirmedAt) p.confirmedAt = intl.confirmedAt;
              if (intl.finalConfirmed) p.finalConfirmed = intl.finalConfirmed;
              if (intl.adminRemark) p.adminRemark = intl.adminRemark;
              if (intl._appliedCognitions) p._appliedCognitions = intl._appliedCognitions;
              if (intl.aliasMeta) (p.aliases || []).forEach((a) => { if (intl.aliasMeta[a.id]) Object.assign(a, intl.aliasMeta[a.id]); });
              if (intl.noteMeta) (p.notes || []).forEach((n) => { if (intl.noteMeta[n.id]) Object.assign(n, intl.noteMeta[n.id]); });
            }
            return p;
          });

          this.subs = (subRows || []).map((r) => ({
            id: r.id,
            type: r.type,
            status: r.status,
            sessionId: r.session_id,
            placeId: r.place_id,
            userId: r.user_id || null,
            profile: r.profile_json || {},
            data: r.data_json || {},
            finalConfirmed: Boolean(r.final_confirmed),
            confirmedAt: r.confirmed_at || '',
            checkoutMeta: r.checkout_json || null,
            adminRemark: r.admin_remark || '',
            reviewNote: r.review_note || '',
            reviewedAt: r.reviewed_at || '',
            createdAt: r.created_at,
            updatedAt: r.updated_at
          }));

          if (Array.isArray(cfgRows) && cfgRows[0] && cfgRows[0].config_json) {
            this.config = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)), cfgRows[0].config_json);
          }
          this.securityInfo = {
            authMode: 'Supabase Auth + Strict PostgreSQL RLS',
            tokenExpiresAt: this.adminExpiresAt || '',
            serverTimeUTC8: nowISO()
          };
          this.connectionState = 'connected';
          return true;
        } catch (_) {
          this.connectionState = 'offline';
          return false;
        }
      }
      return false;
    },

    async _setupAdminRealtime() {
      if (this._sse) {
        try { this._sse.close(); } catch (_) {}
        this._sse = null;
      }
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }

      if (this.backendMode === 'api' && this.adminToken && typeof EventSource !== 'undefined') {
        try {
          const tkRes = await fetch(this._apiUrl('/api/admin/sse-ticket'), {
            method: 'POST',
            headers: this._adminHeaders(),
            body: '{}'
          });
          if (tkRes.ok) {
            const tk = await tkRes.json();
            if (tk && tk.ticket) {
              this._sse = new EventSource(this._apiUrl(`/api/admin/events?ticket=${encodeURIComponent(tk.ticket)}`));
              this._sse.addEventListener('submission', async (ev) => {
                await this.pullAdminState(true);
                let detail = { kind: 'submission' };
                try { detail = Object.assign(detail, JSON.parse(ev.data)); } catch (_) {}
                if (detail.type === 'checkout') detail.kind = 'checkout';
                else if (detail.type === 'survey') detail.kind = 'survey';
                this._notify(detail);
              });
              this._sse.addEventListener('sync', async () => {
                await this.pullAdminState(true);
                this._notify({ kind: 'sync' });
              });
            }
          }
        } catch (_) {}
      }

      this._pollTimer = setInterval(async () => {
        if (!this.adminToken) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        const prevRev = this.rev;
        const prevSubCount = this.subs.length;
        const prevMaxSubTs = this.subs.reduce((m, s) => {
          const t = String((s && (s.updatedAt || s.createdAt)) || '');
          return t > m ? t : m;
        }, '');
        const ok = await this.pullAdminState(this.backendMode === 'supabase');
        const nextMaxSubTs = this.subs.reduce((m, s) => {
          const t = String((s && (s.updatedAt || s.createdAt)) || '');
          return t > m ? t : m;
        }, '');
        if (ok && (this.rev !== prevRev || this.subs.length !== prevSubCount || nextMaxSubTs !== prevMaxSubTs)) {
          this._notify({ kind: 'sync' });
        }
      }, 10000);
    },

    subscribe(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    },

    _notify(info) {
      this._listeners.forEach((fn) => {
        try { fn(info); } catch (_) {}
      });
    },

    totalCount(p) {
      const c = p.counts || {};
      return (Number(c.resident) || 0) + (Number(c.tourist) || 0) + (Number(c.scholar) || 0) + (Number(c.other) || 0);
    },

    findPlace(id) {
      return this.places.find((p) => p.id === id);
    },

    pendingSubs() {
      return this.subs.filter((s) => s.type !== 'checkout' && s.type !== 'survey' && s.status === 'pending');
    },

    approvedSubs() {
      return this.subs.filter((s) => s.type !== 'checkout' && s.type !== 'survey' && s.status === 'approved');
    },

    rejectedSubs() {
      return this.subs.filter((s) => s.type !== 'checkout' && s.type !== 'survey' && (s.status === 'rejected' || s.status === 'excluded'));
    },

    countedSubs() {
      return this.approvedSubs();
    },

    allActionSubs() {
      return this.subs.filter((s) => s.type !== 'checkout' && s.type !== 'survey');
    },

    checkoutSubs() {
      return this.subs.filter((s) => s.type === 'checkout');
    },

    surveySubs() {
      const map = new Map();
      for (const s of this.subs) {
        const sid = s.sessionId || (s.profile && s.profile.id);
        if (!sid) continue;
        let rec = map.get(sid);
        if (!rec) {
          rec = {
            sessionId: sid,
            profile: JSON.parse(JSON.stringify(s.profile || {})),
            createdAt: s.createdAt || '',
            updatedAt: s.updatedAt || s.createdAt || '',
            finalConfirmed: false,
            confirmedAt: '',
            checkoutMeta: null,
            adminRemark: '未點選完成送出（前台填答已進入後台待審核佇列）',
            counts: { place: 0, alias: 0, cognition: 0, note: 0, total: 0, pending: 0, approved: 0, rejected: 0 }
          };
          map.set(sid, rec);
        }
        if (s.profile && Object.keys(s.profile).length > Object.keys(rec.profile || {}).length) {
          rec.profile = JSON.parse(JSON.stringify(s.profile));
        } else if (s.profile && s.profile.familiarity && !rec.profile.familiarity) {
          rec.profile = Object.assign({}, rec.profile, s.profile);
        }
        if (s.updatedAt && s.updatedAt > rec.updatedAt) rec.updatedAt = s.updatedAt;
        if (s.type === 'checkout') {
          rec.finalConfirmed = true;
          rec.confirmedAt = s.updatedAt || s.createdAt || rec.confirmedAt;
          rec.checkoutMeta = {
            confirmedAt: rec.confirmedAt,
            totalCount: Number(s.data?.totalCount || 0),
            leaveContact: Boolean(s.data?.leaveContact),
            contactName: s.data?.contactName || '',
            email: s.data?.email || '',
            opinion: s.data?.opinion || ''
          };
          rec.adminRemark = formatAdminRemark({ finalConfirmed: true, checkoutMeta: rec.checkoutMeta });
        } else if (s.type !== 'survey') {
          if (s.status === 'approved') rec.counts.approved++;
          else if (s.status === 'rejected' || s.status === 'excluded') rec.counts.rejected++;
          else rec.counts.pending++;
          if (s.status !== 'rejected' && s.status !== 'excluded') {
            if (s.type === 'place') rec.counts.place++;
            else if (s.type === 'alias') rec.counts.alias++;
            else if (s.type === 'note') rec.counts.note++;
            else if (s.type === 'cognition' || s.type === 'knowledge') rec.counts.cognition++;
            rec.counts.total++;
          }
          if (s.finalConfirmed) {
            rec.finalConfirmed = true;
            if (s.confirmedAt) rec.confirmedAt = s.confirmedAt;
            if (s.checkoutMeta) rec.checkoutMeta = s.checkoutMeta;
            rec.adminRemark = formatAdminRemark(s);
          }
        }
      }
      return Array.from(map.values());
    },

    async _sendWithRetry(fn, meta) {
      const delays = [0, 600, 1500];
      let lastRes = null;
      for (let i = 0; i < delays.length; i++) {
        if (delays[i]) {
          this.connectionState = 'retrying';
          this._notify({ kind: 'conn' });
          await sleepMs(delays[i]);
        }
        try {
          const res = await fn();
          if (res && res.ok) {
            this.connectionState = 'connected';
            this._notify({ kind: 'conn' });
            return res;
          }
          lastRes = res;
          if (res && res.status >= 400 && res.status < 500 && res.status !== 429) {
            return res;
          }
        } catch (err) {
          lastRes = { ok: false, networkError: true, error: err.message };
        }
      }
      this.connectionState = 'offline';
      if (meta && meta.queueable) {
        this._outbox.push(fn);
      }
      this._notify({ kind: 'conn' });
      return lastRes || { ok: false, error: '無法連線至資料庫伺服器。' };
    },

    async flushOutbox() {
      if (this._flushingOutbox || !this._outbox.length) return true;
      this._flushingOutbox = true;
      try {
        while (this._outbox.length) {
          const task = this._outbox[0];
          const res = await task();
          if (res && res.ok) {
            this._outbox.shift();
          } else {
            return false;
          }
        }
        this.connectionState = 'connected';
        return true;
      } catch {
        return false;
      } finally {
        this._flushingOutbox = false;
      }
    },

    async submitRespondentSurvey(profile, sessionId, honeypot) {
      if (this.userToken) await this.ensureValidUserToken();
      const sid = sessionId || (profile && profile.id) || uid('sess');
      const op = async () => {
        if (this.backendMode === 'api') {
          const r = await fetch(this._apiUrl('/api/public/survey'), {
            method: 'POST',
            headers: this._publicApiHeaders(),
            body: JSON.stringify({ sessionId: sid, profile, hp_website: honeypot || '' })
          });
          const data = await r.json().catch(() => ({}));
          return Object.assign({ status: r.status }, data);
        }
        if (this.backendMode === 'supabase') {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/submit_vgi_survey'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: JSON.stringify({ p_session_id: sid, p_profile: profile || {}, p_honeypot: honeypot || '' })
          });
          const data = await r.json().catch(() => ({}));
          return r.ok ? Object.assign({ status: r.status }, data) : { ok: false, status: r.status, error: data.message || '送出失敗' };
        }
        return { ok: false, status: 503, error: '尚未設定正式後端連線。' };
      };
      const res = await this._sendWithRetry(op, { queueable: true });
      if (res && res.ok && this.isUserAuthenticated()) {
        this.userProfile.surveyProfile = JSON.parse(JSON.stringify(profile || {}));
        this.userProfile.surveyCompleted = true;
        this._persistUserSession(this.userToken, this.userRefreshToken, this.userExpiresAt, this.userProfile);
      }
      return res;
    },

    async submitForReview(type, data, profile, placeId, sessionId, honeypot) {
      if (this.userToken) await this.ensureValidUserToken();
      const sid = sessionId || (profile && profile.id) || uid('sess');
      const op = async () => {
        if (this.backendMode === 'api') {
          const r = await fetch(this._apiUrl('/api/public/submit'), {
            method: 'POST',
            headers: this._publicApiHeaders(),
            body: JSON.stringify({ type, data, profile, placeId, sessionId: sid, hp_website: honeypot || '' })
          });
          const j = await r.json().catch(() => ({}));
          return Object.assign({ statusCode: r.status }, j);
        }
        if (this.backendMode === 'supabase') {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/submit_vgi_entry'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: JSON.stringify({
              p_sub_id: null,
              p_edit_token: null,
              p_type: type,
              p_place_id: placeId || null,
              p_session_id: sid,
              p_profile: profile || {},
              p_data: data || {},
              p_honeypot: honeypot || ''
            })
          });
          const j = await r.json().catch(() => ({}));
          return r.ok ? j : { ok: false, statusCode: r.status, error: j.message || '送出失敗' };
        }
        return { ok: false, statusCode: 503, error: '尚未設定正式後端連線。' };
      };

      const res = await this._sendWithRetry(op, { queueable: false });
      const createdAt = (res && res.createdAt) || nowISO();
      const subId = (res && res.id) || uid('local');
      if (res && res.ok && res.editToken) {
        this._editTokens.set(subId, res.editToken);
      }
      const item = {
        id: subId,
        type,
        status: 'pending',
        sessionId: sid,
        userId: (this.userProfile && this.userProfile.id) || null,
        createdAt,
        updatedAt: (res && res.updatedAt) || createdAt,
        finalConfirmed: false,
        adminRemark: '未點選完成送出（前台填答已進入後台待審核佇列）',
        profile: JSON.parse(JSON.stringify(profile || {})),
        data: JSON.parse(JSON.stringify(data || {})),
        placeId: (res && res.placeId) || placeId || (type === 'place' ? `crowd-${subId}` : null),
        synced: Boolean(res && res.ok),
        error: res && !res.ok ? res.error : ''
      };
      if (item.synced) {
        this.subs.push(item);
        if (this.isUserAuthenticated()) {
          this.myAccountSubs = this.myAccountSubs || [];
          if (!this.myAccountSubs.some((x) => x.id === item.id)) {
            this.myAccountSubs.unshift(JSON.parse(JSON.stringify(item)));
          }
        }
      }
      return item;
    },

    async updateSubmissionData(subId, dataPatch, honeypot) {
      if (this.userToken) await this.ensureValidUserToken();
      const item =
        this.subs.find((s) => s.id === subId && s.status === 'pending') ||
        (this.myAccountSubs || []).find((s) => s.id === subId && s.status === 'pending');
      if (!item) {
        this.lastError = '找不到可編輯的待審核紀錄（可能已由後台審核）。';
        return null;
      }
      this.lastError = '';
      const editToken = this._editTokens.get(subId) || '';
      const op = async () => {
        if (this.backendMode === 'api') {
          const r = await fetch(this._apiUrl('/api/public/submit'), {
            method: 'POST',
            headers: this._publicApiHeaders(),
            body: JSON.stringify({ subId, editToken, data: dataPatch, hp_website: honeypot || '' })
          });
          return r.json().catch(() => ({ ok: false, error: '解析伺服器回應失敗' }));
        }
        if (this.backendMode === 'supabase') {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/submit_vgi_entry'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: JSON.stringify({
              p_sub_id: subId,
              p_edit_token: editToken,
              p_data: dataPatch || {},
              p_honeypot: honeypot || ''
            })
          });
          const j = await r.json().catch(() => ({}));
          return r.ok ? j : { ok: false, error: j.message || '更新失敗' };
        }
        return { ok: false, error: '尚未設定正式後端連線。' };
      };
      const res = await this._sendWithRetry(op, { queueable: false });
      if (res && res.ok) {
        const merged = (res.data && typeof res.data === 'object') ? res.data : (dataPatch || {});
        const nextUpdatedAt = res.updatedAt || nowISO();
        const applyUpdate = (target) => {
          if (!target) return;
          target.data = Object.assign({}, target.data || {}, merged);
          target.updatedAt = nextUpdatedAt;
          target.finalConfirmed = false;
          target.adminRemark = formatAdminRemark(target);
        };
        applyUpdate(item);
        const subMatch = this.subs.find((s) => s.id === subId);
        if (subMatch && subMatch !== item) applyUpdate(subMatch);
        const accMatch = (this.myAccountSubs || []).find((s) => s.id === subId);
        if (accMatch && accMatch !== item) applyUpdate(accMatch);
        return item;
      }
      this.lastError = (res && res.error) || '更新未能成功同步，請稍後重試。';
      return null;
    },

    async submitSessionCheckout(payload) {
      await this.flushOutbox();
      if (this.userToken) await this.ensureValidUserToken();
      const sid = payload.sessionId || (payload.profile && payload.profile.id) || uid('sess');
      const op = async () => {
        if (this.backendMode === 'api') {
          const r = await fetch(this._apiUrl('/api/public/checkout'), {
            method: 'POST',
            headers: this._publicApiHeaders(),
            body: JSON.stringify({
              sessionId: sid,
              profile: payload.profile || {},
              totalCount: Number(payload.totalCount) || 0,
              breakdown: payload.breakdown || {},
              leaveContact: Boolean(payload.leaveContact),
              contactName: String(payload.contactName || '').trim(),
              email: String(payload.email || '').trim(),
              opinion: String(payload.opinion || '').trim(),
              hp_website: String(payload.hp_website || '')
            })
          });
          const j = await r.json().catch(() => ({}));
          return Object.assign({ status: r.status }, j);
        }
        if (this.backendMode === 'supabase') {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/submit_vgi_checkout'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: JSON.stringify({
              p_session_id: sid,
              p_profile: payload.profile || {},
              p_total_count: Number(payload.totalCount) || 0,
              p_breakdown: payload.breakdown || {},
              p_leave_contact: Boolean(payload.leaveContact),
              p_contact_name: String(payload.contactName || '').trim(),
              p_email: String(payload.email || '').trim(),
              p_opinion: String(payload.opinion || '').trim(),
              p_honeypot: String(payload.hp_website || '')
            })
          });
          const j = await r.json().catch(() => ({}));
          return r.ok ? j : { ok: false, status: r.status, error: j.message || '送出失敗' };
        }
        return { ok: false, status: 503, error: '尚未設定正式後端連線。' };
      };
      return this._sendWithRetry(op, { queueable: false });
    },

    async _upsertSupabasePlace(fullPlace, isDeleted) {
      const pid = fullPlace.id;
      if (isDeleted) {
        const dr = await fetch(this._supaUrl(`/rest/v1/vgi_places?id=eq.${encodeURIComponent(pid)}`), {
          method: 'DELETE',
          headers: this._supaHeaders(true)
        });
        return dr.ok;
      }
      const pub = sanitizePlaceForPublic(
        fullPlace,
        (this.config && this.config.publicContributorDisplayMode) || 'user_choice'
      );
      const intl = extractInternalMeta(fullPlace);
      const ts = pub.updatedAt || nowISO();
      const pr = await fetch(this._supaUrl('/rest/v1/vgi_places'), {
        method: 'POST',
        headers: Object.assign({}, this._supaHeaders(true), { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify({
          id: pub.id,
          status: pub.status || 'approved',
          township: pub.township || '馬公市',
          lat: Number(pub.lat),
          lon: Number(pub.lon),
          payload: pub,
          created_at: pub.createdAt || ts,
          updated_at: ts
        })
      });
      if (!pr.ok) return false;
      await fetch(this._supaUrl('/rest/v1/vgi_places_internal'), {
        method: 'POST',
        headers: Object.assign({}, this._supaHeaders(true), { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify({ place_id: pub.id, internal_json: intl, updated_at: ts })
      });
      return true;
    },

    async _reviewSubs(ids, action, reason) {
      if (!Array.isArray(ids) || !ids.length) return false;
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/review'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ ids, action, reason: reason || '' })
        });
        if (!r.ok) return false;
        await this.pullAdminState(true);
        return true;
      }
      if (this.backendMode === 'supabase') {
        const now = nowISO();
        for (const id of ids) {
          const s = this.subs.find((x) => x.id === id);
          if (!s || s.type === 'checkout' || s.type === 'survey') continue;
          s.status = action === 'approve' ? 'approved' : 'rejected';
          s.reviewNote = action === 'approve' ? '' : (reason || '研究管理端退回不予入庫');
          s.reviewedAt = now;
          const hadPlace = Boolean(s.placeId && this.findPlace(s.placeId));
          syncSubmissionInDbClientHelper(
            this.places,
            s,
            (this.config && this.config.publicContributorDisplayMode) || 'user_choice'
          );
          const pl = s.placeId ? this.findPlace(s.placeId) : null;
          if (pl) await this._upsertSupabasePlace(pl, false);
          else if (s.type === 'place' && hadPlace) await this._upsertSupabasePlace({ id: s.placeId }, true);

          await fetch(this._supaUrl(`/rest/v1/vgi_submissions?id=eq.${encodeURIComponent(s.id)}`), {
            method: 'PATCH',
            headers: this._supaHeaders(true),
            body: JSON.stringify({
              status: s.status,
              place_id: s.placeId,
              data_json: s.data || {},
              admin_remark: s.adminRemark,
              review_note: s.reviewNote,
              reviewed_at: now,
              updated_at: now
            })
          });
        }
        return true;
      }
      return false;
    },

    async approveSub(id) {
      return this._reviewSubs([id], 'approve', '');
    },

    async rejectSub(id, reason) {
      return this._reviewSubs([id], 'reject', reason);
    },

    async approveAllPending() {
      const ids = this.pendingSubs().map((s) => s.id);
      if (!ids.length) return { ok: true, approved: 0 };
      const ok = await this._reviewSubs(ids, 'approve', '');
      return { ok: Boolean(ok), approved: ok ? ids.length : 0 };
    },

    async updatePlace(id, patch) {
      const p = this.findPlace(id);
      if (!p) return null;
      Object.assign(p, patch, { updatedAt: nowISO() });
      normalizePlaceCognition(p);
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/places/save'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ place: p })
        });
        if (r.ok) await this.pullAdminState(true);
      } else if (this.backendMode === 'supabase') {
        await this._upsertSupabasePlace(p, false);
      }
      return p;
    },

    async addAdminPlace(data) {
      const parsed = parseParentheticalAliases(data.name);
      const aliases = [];
      (Array.isArray(data.aliases) ? data.aliases : []).forEach((raw) => {
        const aName = typeof raw === 'string' ? raw.trim() : String((raw && raw.name) || '').trim();
        if (!aName || aliases.some((x) => x.name === aName)) return;
        const obj = typeof raw === 'object' && raw ? raw : {};
        aliases.push({
          id: obj.id || uid('al'),
          name: aName,
          kind: obj.kind || '地方俗稱',
          usage: obj.usage || 'active',
          role: obj.role || 'official',
          note: obj.note || '',
          endorsements: Number(obj.endorsements || 0),
          knowledge: obj.knowledge ? {
            active: Number(obj.knowledge.active || 0),
            passive: Number(obj.knowledge.passive || 0),
            unknown: Number(obj.knowledge.unknown || 0)
          } : { active: 0, passive: 0, unknown: 0 },
          createdAt: obj.createdAt || nowISO()
        });
      });
      parsed.parenAliases.forEach((an) => {
        if (an && !aliases.some((x) => x.name === an)) {
          aliases.push({
            id: uid('al'), name: an, kind: '別名', usage: 'active', role: 'official', note: '', endorsements: 0, knowledge: { active: 0, passive: 0, unknown: 0 }, createdAt: nowISO()
          });
        }
      });
      (data.extraAliases || []).forEach((an) => {
        if (an && !aliases.some((x) => x.name === an)) {
          aliases.push({ id: uid('al'), name: an, kind: '地方俗稱', usage: 'active', role: 'official', note: '', endorsements: 0, knowledge: { active: 0, passive: 0, unknown: 0 }, createdAt: nowISO() });
        }
      });
      const np = {
        id: uid('adm'),
        name: parsed.mainName,
        rawNsaTitle: data.name,
        system: data.system || '馬公本島系統',
        township: data.township || Coord.detectTownship(data.lat, data.lon),
        category: data.category || '自然風景類',
        lat: Number(data.lat),
        lon: Number(data.lon),
        intro: data.intro || '',
        source: data.source || 'admin',
        status: 'approved',
        endorsements: 0,
        aliases,
        notes: [],
        counts: { resident: 0, tourist: 0, scholar: 0, other: 0 },
        knowledge: { active: 0, passive: 0, unknown: 0 },
        createdAt: nowISO(),
        updatedAt: nowISO()
      };
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/places/save'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ place: np })
        });
        if (r.ok) await this.pullAdminState(true);
      } else if (this.backendMode === 'supabase') {
        await this._upsertSupabasePlace(np, false);
        this.places.unshift(np);
      }
      return np;
    },

    async batchImportPlaces(validRows, mode) {
      const impMode = mode === 'upsert' ? 'upsert' : 'append';
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/places/import'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ rows: validRows, mode: impMode })
        });
        if (!r.ok) return { added: 0, updated: 0 };
        const res = await r.json();
        await this.pullAdminState(true);
        return { added: res.added || 0, updated: res.updated || 0 };
      }

      if (this.backendMode === 'supabase') {
        let added = 0, updated = 0;
        const now = nowISO();
        for (const r of validRows) {
          const parsed = parseParentheticalAliases(r.name);
          const aliases = parsed.parenAliases.map((an) => ({
            id: uid('al'), name: an, kind: '別名', usage: 'active', role: 'official', note: `CSV 匯入括號別名（${r.name}）`, endorsements: 0, knowledge: { active: 0, passive: 0, unknown: 0 }, createdAt: now
          }));
          (r.aliases || []).forEach((an) => {
            if (an && !aliases.some((x) => x.name === an)) {
              aliases.push({ id: uid('al'), name: an, kind: '地方俗稱', usage: 'active', role: 'official', note: 'CSV 批次匯入', endorsements: 0, knowledge: { active: 0, passive: 0, unknown: 0 }, createdAt: now });
            }
          });
          const existing = impMode === 'upsert' ? this.places.find((p) => p.name === parsed.mainName) : null;
          if (existing) {
            normalizePlaceCognition(existing);
            existing.lat = r.lat;
            existing.lon = r.lon;
            if (r.township) existing.township = r.township;
            if (r.system) existing.system = r.system;
            if (r.category) existing.category = r.category;
            if (r.intro) existing.intro = r.intro;
            aliases.forEach((al) => { if (!existing.aliases.some((x) => x.name === al.name)) existing.aliases.push(al); });
            existing.updatedAt = now;
            await this._upsertSupabasePlace(existing, false);
            updated++;
          } else {
            const np = {
              id: uid('csv'),
              name: parsed.mainName,
              rawNsaTitle: r.name,
              system: r.system || '群眾外包新增點位',
              township: r.township || Coord.detectTownship(r.lat, r.lon),
              category: r.category || '自然風景類',
              lat: r.lat,
              lon: r.lon,
              intro: r.intro || '',
              source: 'csv',
              status: 'approved',
              endorsements: 0,
              aliases,
              notes: [],
              counts: { resident: 0, tourist: 0, scholar: 0, other: 0 },
              knowledge: { active: 0, passive: 0, unknown: 0 },
              createdAt: now,
              updatedAt: now
            };
            await this._upsertSupabasePlace(np, false);
            this.places.unshift(np);
            added++;
          }
        }
        return { added, updated };
      }
      return { added: 0, updated: 0 };
    },

    async deletePlace(id) {
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/places/delete'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ id })
        });
        if (r.ok) await this.pullAdminState(true);
      } else if (this.backendMode === 'supabase') {
        await this._upsertSupabasePlace({ id }, true);
        this.places = this.places.filter((p) => p.id !== id);
      }
    },

    async saveSiteConfig(newCfg) {
      const nextCfg = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)), newCfg || {});
      if (!['user_choice', 'all_named', 'all_anonymous'].includes(nextCfg.publicContributorDisplayMode)) {
        nextCfg.publicContributorDisplayMode = 'user_choice';
      }
      this.config = nextCfg;
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/config'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ config: nextCfg })
        });
        if (r.ok) await this.pullAdminState(true);
      } else if (this.backendMode === 'supabase') {
        await fetch(this._supaUrl('/rest/v1/vgi_site_config'), {
          method: 'POST',
          headers: Object.assign({}, this._supaHeaders(true), { Prefer: 'resolution=merge-duplicates' }),
          body: JSON.stringify({ id: 1, config_json: nextCfg, updated_at: nowISO() })
        });
        await this.applyContributorDisplayMode(nextCfg.publicContributorDisplayMode);
      }
    },

    async applyContributorDisplayMode(mode) {
      const m = ['user_choice', 'all_named', 'all_anonymous'].includes(mode) ? mode : 'user_choice';
      if (this.backendMode === 'supabase') {
        try {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/apply_contributor_display_mode'), {
            method: 'POST',
            headers: this._supaHeaders(true),
            body: JSON.stringify({ p_mode: m })
          });
          if (r.ok) {
            await this.pullAdminState(true);
            return await r.json().catch(() => ({ ok: true }));
          }
        } catch (_) {}
        return { ok: false };
      }
      return { ok: true, mode: m };
    },

    async resetSiteConfig() {
      const nextCfg = JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG));
      this.config = nextCfg;
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/config'), {
          method: 'POST',
          headers: this._adminHeaders(),
          body: JSON.stringify({ reset: true })
        });
        if (r.ok) await this.pullAdminState(true);
      } else if (this.backendMode === 'supabase') {
        await this.saveSiteConfig(nextCfg);
      }
    },

    /* ----- 一般參與者免費帳號驗證（Google OAuth PKCE / Email）與問卷快取 ----- */
    isUserAuthenticated() {
      return Boolean(this.userToken && this.userProfile && this.userProfile.id);
    },

    saveAnonSurveyCache(profile) {
      if (!profile || !profile.role) return;
      locSet(K_ANON_PROFILE, JSON.stringify(profile));
    },

    loadAnonSurveyCache() {
      const raw = locGet(K_ANON_PROFILE);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        return parsed && parsed.role ? parsed : null;
      } catch {
        return null;
      }
    },

    clearAnonSurveyCache() {
      locDel(K_ANON_PROFILE);
    },

    _persistUserSession(token, refreshToken, expiresAtEpochSec, userObj) {
      const isSameUser = Boolean(
        userObj &&
        this.userProfile &&
        this.userProfile.id &&
        (!userObj.id || this.userProfile.id === userObj.id)
      );
      this.userToken = String(token || '');
      this.userRefreshToken = String(refreshToken || (isSameUser ? this.userRefreshToken : '') || '');
      this.userExpiresAt = Number(expiresAtEpochSec) || Math.floor(Date.now() / 1000) + 3600;
      if (userObj) {
        this.userProfile = Object.assign(
          {
            id: '',
            email: '',
            provider: 'email',
            displayName: '',
            surveyProfile: {},
            surveyCompleted: false
          },
          isSameUser ? this.userProfile : {},
          userObj
        );
      }
      locSet(
        K_USER_AUTH,
        JSON.stringify({
          token: this.userToken,
          refreshToken: this.userRefreshToken,
          expiresAt: this.userExpiresAt,
          userProfile: this.userProfile
        })
      );
    },

    _restoreUserSession() {
      const raw = locGet(K_USER_AUTH);
      if (!raw) return false;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.token || !parsed.userProfile || !parsed.userProfile.id) return false;
        this.userToken = parsed.token;
        this.userRefreshToken = parsed.refreshToken || '';
        this.userExpiresAt = Number(parsed.expiresAt) || 0;
        this.userProfile = parsed.userProfile;
        return true;
      } catch {
        return false;
      }
    },

    _clearUserSession() {
      this.userToken = '';
      this.userRefreshToken = '';
      this.userExpiresAt = 0;
      this.userProfile = null;
      this.myAccountSubs = [];
      this.authError = '';
      locDel(K_USER_AUTH);
      locDel(K_PKCE_VERIFIER);
    },

    async ensureValidUserToken() {
      if (!this.userToken) return false;
      const nowSec = Math.floor(Date.now() / 1000);
      if (this.userExpiresAt && this.userExpiresAt - nowSec > 90) return true;
      if (this.backendMode !== 'supabase' || !this.userRefreshToken) {
        return !this.userExpiresAt || this.userExpiresAt > nowSec;
      }
      try {
        const r = await fetch(this._supaUrl('/auth/v1/token?grant_type=refresh_token'), {
          method: 'POST',
          headers: {
            apikey: (this._cfg().supabaseAnonKey || '').trim(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ refresh_token: this.userRefreshToken })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.access_token) {
          this._clearUserSession();
          return false;
        }
        const meta = (j.user && j.user.user_metadata) || {};
        this._persistUserSession(j.access_token, j.refresh_token || this.userRefreshToken, j.expires_at || (nowSec + (Number(j.expires_in) || 3600)), {
          id: (j.user && j.user.id) || (this.userProfile && this.userProfile.id) || '',
          email: (j.user && j.user.email) || (this.userProfile && this.userProfile.email) || '',
          provider: (j.user && j.user.app_metadata && j.user.app_metadata.provider) || meta.provider || 'email'
        });
        return true;
      } catch {
        return this.userExpiresAt > nowSec;
      }
    },

    async _handleSupabaseOAuthCallback() {
      if (this.backendMode !== 'supabase' || !root.location) return;
      const href = String(root.location.href || '');
      const cleanUrl = () => {
        try {
          if (root.history && typeof root.history.replaceState === 'function') {
            root.history.replaceState({}, document.title || '', `${root.location.origin}${root.location.pathname}`);
          }
        } catch (_) {}
      };
      try {
        const u = new URL(href);
        const errDesc = u.searchParams.get('error_description') || u.searchParams.get('error');
        if (errDesc) {
          this.authError = decodeURIComponent(errDesc.replace(/\+/g, ' '));
          cleanUrl();
          return;
        }
        const code = u.searchParams.get('code');
        if (code) {
          const verifier = locGet(K_PKCE_VERIFIER);
          locDel(K_PKCE_VERIFIER);
          const bodyObj = verifier ? { auth_code: code, code_verifier: verifier } : { auth_code: code };
          const r = await fetch(this._supaUrl('/auth/v1/token?grant_type=pkce'), {
            method: 'POST',
            headers: {
              apikey: (this._cfg().supabaseAnonKey || '').trim(),
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(bodyObj)
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.access_token) {
            this.authError = (j && (j.error_description || j.msg || j.message || j.error)) || '第三方登入授權驗證失敗，請重試。';
            cleanUrl();
            return;
          }
          const usr = j.user || {};
          const meta = usr.user_metadata || {};
          this._persistUserSession(
            j.access_token,
            j.refresh_token,
            j.expires_at || (Math.floor(Date.now() / 1000) + (Number(j.expires_in) || 3600)),
            {
              id: usr.id || '',
              email: usr.email || '',
              provider: (usr.app_metadata && usr.app_metadata.provider) || 'google',
              displayName: String(meta.full_name || meta.name || '').trim().slice(0, 32)
            }
          );
          this._justLoggedInViaAuth = true;
          cleanUrl();
          return;
        }
        if (u.hash && u.hash.includes('access_token=')) {
          const hp = new URLSearchParams(u.hash.slice(1));
          const acc = hp.get('access_token');
          const ref = hp.get('refresh_token') || '';
          const expIn = Number(hp.get('expires_in')) || 3600;
          if (acc) {
            const ur = await fetch(this._supaUrl('/auth/v1/user'), {
              headers: {
                apikey: (this._cfg().supabaseAnonKey || '').trim(),
                Authorization: `Bearer ${acc}`
              }
            });
            const usr = ur.ok ? await ur.json().catch(() => ({})) : {};
            const meta = (usr && usr.user_metadata) || {};
            if (usr && usr.id) {
              this._persistUserSession(acc, ref, Math.floor(Date.now() / 1000) + expIn, {
                id: usr.id,
                email: usr.email || '',
                provider: (usr.app_metadata && usr.app_metadata.provider) || 'email',
                displayName: String(meta.full_name || meta.name || '').trim().slice(0, 32)
              });
              this._justLoggedInViaAuth = true;
            }
            cleanUrl();
          }
        }
      } catch (_) {}
    },

    async startGoogleLogin() {
      if (this.backendMode !== 'supabase') {
        return { ok: false, error: 'Google 登入僅支援 GitHub Pages + Supabase 雲端認證模式；本地端請使用 Email 帳號或匿名填答。' };
      }
      const redirectTo = root.location ? `${root.location.origin}${root.location.pathname}` : '';
      let authUrl = `${this._supaUrl('/auth/v1/authorize')}?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`;
      try {
        if (root.crypto && root.crypto.getRandomValues && root.crypto.subtle) {
          const buf = new Uint8Array(32);
          root.crypto.getRandomValues(buf);
          const toB64Url = (arr) => btoa(String.fromCharCode(...arr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          const verifier = toB64Url(buf);
          const digest = await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
          const challenge = toB64Url(new Uint8Array(digest));
          locSet(K_PKCE_VERIFIER, verifier);
          authUrl += `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;
        }
      } catch (_) {}
      if (root.location && typeof root.location.assign === 'function') {
        root.location.assign(authUrl);
      }
      return { ok: true, redirecting: true };
    },

    async registerWithEmail(email, password, displayName) {
      const mail = String(email || '').trim().toLowerCase();
      const pwd = String(password || '');
      const name = String(displayName || '').trim().slice(0, 32);
      if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
        return { ok: false, error: '請輸入有效的電子信箱格式。' };
      }
      if (pwd.length < 8) {
        return { ok: false, error: '密碼長度至少需 8 個字元。' };
      }

      if (this.backendMode === 'api') {
        try {
          const r = await fetch(this._apiUrl('/api/public/auth/register'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ email: mail, password: pwd, displayName: name })
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok || !j.token) {
            return { ok: false, error: j.error || '註冊帳號失敗，請稍後再試。' };
          }
          const expSec = j.expiresAt ? Math.floor(new Date(j.expiresAt).getTime() / 1000) : Math.floor(Date.now() / 1000) + 7 * 86400;
          this._persistUserSession(j.token, '', expSec, j.user);
          await this.loadMyAccount();
          return { ok: true, user: this.userProfile };
        } catch (err) {
          return { ok: false, error: err.message || '無法連線至註冊服務。' };
        }
      }

      if (this.backendMode === 'supabase') {
        try {
          const r = await fetch(this._supaUrl('/auth/v1/signup'), {
            method: 'POST',
            headers: {
              apikey: (this._cfg().supabaseAnonKey || '').trim(),
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              email: mail,
              password: pwd,
              data: name ? { full_name: name, name } : {}
            })
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) {
            const rawMsg = String(j.error_description || j.msg || j.message || j.error || '');
            let msg = rawMsg || `註冊失敗（HTTP ${r.status}）。`;
            if (/already registered|already been registered/i.test(rawMsg)) {
              msg = '此電子信箱已註冊，請改用「帳號登入」頁籤。';
            }
            return { ok: false, error: msg };
          }
          const tok = j.access_token || (j.session && j.session.access_token);
          const ref = j.refresh_token || (j.session && j.session.refresh_token) || '';
          const expAt = j.expires_at || (j.session && j.session.expires_at) || (Math.floor(Date.now() / 1000) + 3600);
          const usr = j.user || (j.session && j.session.user) || {};
          if (!tok) {
            const loginRes = await this.loginWithEmail(mail, pwd);
            if (loginRes && loginRes.ok) {
              if (name) await this.saveMyProfile({ displayName: name });
              await this.loadMyAccount();
              return { ok: true, user: this.userProfile };
            }
            return {
              ok: false,
              error: '帳號已建立，但 Supabase 尚未關閉「Confirm email（信箱驗證）」，無法自動登入；請至 Supabase 後台關閉 Confirm email 後再試。'
            };
          }
          this._persistUserSession(tok, ref, expAt, {
            id: usr.id || '',
            email: usr.email || mail,
            provider: 'email',
            displayName: name,
            surveyProfile: {},
            surveyCompleted: false
          });
          if (name) await this.saveMyProfile({ displayName: name });
          await this.loadMyAccount();
          return { ok: true, user: this.userProfile };
        } catch (err) {
          return { ok: false, error: err.message || 'Supabase 註冊連線失敗。' };
        }
      }

      return { ok: false, error: '尚未設定正式後端連線。' };
    },

    async loginWithEmail(email, password) {
      const mail = String(email || '').trim().toLowerCase();
      const pwd = String(password || '');
      if (!mail || !pwd) return { ok: false, error: '請輸入電子信箱與密碼。' };

      if (this.backendMode === 'api') {
        try {
          const r = await fetch(this._apiUrl('/api/public/auth/login'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ email: mail, password: pwd })
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok || !j.token) {
            return { ok: false, error: j.error || '登入失敗，請確認信箱與密碼。' };
          }
          const expSec = j.expiresAt ? Math.floor(new Date(j.expiresAt).getTime() / 1000) : Math.floor(Date.now() / 1000) + 7 * 86400;
          this._persistUserSession(j.token, '', expSec, j.user);
          await this.loadMyAccount();
          return { ok: true, user: this.userProfile };
        } catch (err) {
          return { ok: false, error: err.message || '無法連線至登入服務。' };
        }
      }

      if (this.backendMode === 'supabase') {
        try {
          const r = await fetch(this._supaUrl('/auth/v1/token?grant_type=password'), {
            method: 'POST',
            headers: {
              apikey: (this._cfg().supabaseAnonKey || '').trim(),
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ email: mail, password: pwd })
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.access_token) {
            const raw = String(j.error_description || j.msg || j.message || j.error || '');
            let msg = raw || '信箱或密碼錯誤。';
            if (/invalid login credentials/i.test(raw)) msg = '電子信箱或密碼錯誤。';
            else if (/email not confirmed/i.test(raw)) msg = '此帳號尚未完成 Supabase 信箱確認，請至 Supabase 後台關閉 Confirm email 或手動確認該帳號。';
            return { ok: false, error: msg };
          }
          const usr = j.user || {};
          const meta = usr.user_metadata || {};
          this._persistUserSession(
            j.access_token,
            j.refresh_token || '',
            j.expires_at || (Math.floor(Date.now() / 1000) + (Number(j.expires_in) || 3600)),
            {
              id: usr.id || '',
              email: usr.email || mail,
              provider: (usr.app_metadata && usr.app_metadata.provider) || 'email',
              displayName: String(meta.full_name || meta.name || '').trim().slice(0, 32)
            }
          );
          await this.loadMyAccount();
          return { ok: true, user: this.userProfile };
        } catch (err) {
          return { ok: false, error: err.message || 'Supabase 登入連線失敗。' };
        }
      }

      return { ok: false, error: '尚未設定正式後端連線。' };
    },

    async sendEmailMagicLink(email) {
      const mail = String(email || '').trim().toLowerCase();
      if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
        return { ok: false, error: '請輸入有效的電子信箱格式。' };
      }
      if (this.backendMode !== 'supabase') {
        return { ok: false, error: '免密碼驗證連結僅於 Supabase 雲端模式提供。' };
      }
      try {
        const redirectTo = root.location ? `${root.location.origin}${root.location.pathname}` : '';
        const r = await fetch(`${this._supaUrl('/auth/v1/otp')}?redirect_to=${encodeURIComponent(redirectTo)}`, {
          method: 'POST',
          headers: {
            apikey: (this._cfg().supabaseAnonKey || '').trim(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ email: mail, create_user: true })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          return { ok: false, error: (j && (j.msg || j.message || j.error)) || '發送登入連結失敗，請稍後再試。' };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message || '發送登入連結失敗。' };
      }
    },

    async loadMyAccount(opts) {
      if (!this.userToken) return null;
      const valid = await this.ensureValidUserToken();
      if (!valid) return null;

      if (this.backendMode === 'api') {
        try {
          const r = await fetch(this._apiUrl('/api/public/me'), {
            headers: this._publicApiHeaders(),
            cache: 'no-store'
          });
          if (r.status === 401) {
            this._clearUserSession();
            return null;
          }
          if (!r.ok) return null;
          const j = await r.json().catch(() => ({}));
          if (!j || !j.ok) return null;
          this.userProfile = j.user || this.userProfile;
          this.myAccountSubs = Array.isArray(j.submissions) ? j.submissions : [];
          this._persistUserSession(this.userToken, this.userRefreshToken, this.userExpiresAt, this.userProfile);
          return { profile: this.userProfile, submissions: this.myAccountSubs };
        } catch {
          return null;
        }
      }

      if (this.backendMode === 'supabase') {
        try {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/get_my_vgi_account'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: '{}'
          });
          if (r.status === 401) {
            this._clearUserSession();
            return null;
          }
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j || !j.ok) return null;
          const prof = j.profile || {};
          const fallbackName = (this.userProfile && this.userProfile.displayName) || '';
          const mergedName = prof.displayName != null && prof.displayName !== '' ? prof.displayName : fallbackName;
          this._persistUserSession(this.userToken, this.userRefreshToken, this.userExpiresAt, {
            id: j.userId || (this.userProfile && this.userProfile.id) || '',
            displayName: mergedName,
            surveyProfile: prof.surveyProfile || {},
            surveyCompleted: Boolean(prof.surveyCompleted && prof.surveyProfile && prof.surveyProfile.role),
            updatedAt: prof.updatedAt || ''
          });
          // Sync OAuth initial full_name into vgi_profiles if row doesn't have displayName yet
          if (!(opts && opts.skipFallbackSync) && !prof.displayName && fallbackName) {
            await this.saveMyProfile({ displayName: fallbackName });
          }
          this.myAccountSubs = Array.isArray(j.submissions) ? j.submissions : [];
          return { profile: this.userProfile, submissions: this.myAccountSubs };
        } catch {
          return null;
        }
      }
      return null;
    },

    async saveMyProfile(patch) {
      if (!this.userToken) return { ok: false, error: '尚未登入帳號。' };
      const valid = await this.ensureValidUserToken();
      if (!valid) return { ok: false, error: '登入憑證已過期，請重新登入。' };

      const payload = {};
      if (patch && patch.displayName != null) payload.displayName = String(patch.displayName).trim().slice(0, 32);
      if (patch && patch.surveyProfile != null) payload.surveyProfile = patch.surveyProfile;

      if (this.backendMode === 'api') {
        try {
          const r = await fetch(this._apiUrl('/api/public/me'), {
            method: 'PUT',
            headers: this._publicApiHeaders(),
            body: JSON.stringify(payload)
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) return { ok: false, error: j.error || '儲存個人資料失敗。' };
          this._persistUserSession(this.userToken, this.userRefreshToken, this.userExpiresAt, j.user);
          await this.pullPublicBootstrap();
          await this.loadMyAccount({ skipFallbackSync: true });
          this._notify({ kind: 'profile' });
          return { ok: true, profile: this.userProfile };
        } catch (err) {
          return { ok: false, error: err.message || '更新失敗。' };
        }
      }

      if (this.backendMode === 'supabase') {
        try {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/upsert_vgi_profile'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: JSON.stringify({
              p_display_name: payload.displayName != null ? payload.displayName : null,
              p_survey_profile: payload.surveyProfile != null ? payload.surveyProfile : null
            })
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) return { ok: false, error: j.message || '更新個人資料失敗。' };
          this._persistUserSession(this.userToken, this.userRefreshToken, this.userExpiresAt, {
            displayName: j.displayName != null ? j.displayName : (this.userProfile && this.userProfile.displayName) || '',
            surveyProfile: j.surveyProfile || (this.userProfile && this.userProfile.surveyProfile) || {},
            surveyCompleted: Boolean(j.surveyCompleted)
          });
          await this.pullPublicBootstrap();
          await this.loadMyAccount({ skipFallbackSync: true });
          this._notify({ kind: 'profile' });
          return { ok: true, profile: this.userProfile };
        } catch (err) {
          return { ok: false, error: err.message || '更新失敗。' };
        }
      }
      return { ok: false, error: '尚未設定正式後端連線。' };
    },

    async claimSessionSubmissions(sessionId) {
      if (!this.userToken || !sessionId) return 0;
      const valid = await this.ensureValidUserToken();
      if (!valid) return 0;
      try {
        if (this.backendMode === 'api') {
          const r = await fetch(this._apiUrl('/api/public/claim-session'), {
            method: 'POST',
            headers: this._publicApiHeaders(),
            body: JSON.stringify({ sessionId })
          });
          const j = await r.json().catch(() => ({}));
          return Number(j && j.claimed) || 0;
        }
        if (this.backendMode === 'supabase') {
          const r = await fetch(this._supaUrl('/rest/v1/rpc/claim_session_submissions'), {
            method: 'POST',
            headers: this._supaHeaders('user'),
            body: JSON.stringify({ p_session_id: sessionId })
          });
          const j = await r.json().catch(() => ({}));
          return Number(j && j.claimed) || 0;
        }
      } catch (_) {}
      return 0;
    },

    async logoutUser() {
      if (this.backendMode === 'api' && this.userToken) {
        try {
          await fetch(this._apiUrl('/api/public/auth/logout'), { method: 'POST', headers: this._publicApiHeaders(), body: '{}' });
        } catch (_) {}
      } else if (this.backendMode === 'supabase' && this.userToken) {
        try {
          await fetch(this._supaUrl('/auth/v1/logout'), { method: 'POST', headers: this._supaHeaders('user') });
        } catch (_) {}
      }
      this._clearUserSession();
      this._notify({ kind: 'auth_logout' });
    },

    async downloadBackupJson() {
      if (this.backendMode === 'api') {
        const r = await fetch(this._apiUrl('/api/admin/backup'), {
          headers: this._adminHeaders(),
          cache: 'no-store'
        });
        if (!r.ok) return null;
        return r.json();
      }
      return {
        version: '1.0.0',
        exportedAt: nowISO(),
        places: this.places,
        subs: this.subs,
        config: this.config
      };
    },

    async fetchProxiedTileImage(basemapKey, z, x, y) {
      if (this.backendMode !== 'api' || !this.adminToken || typeof Image === 'undefined') return null;
      try {
        const url = this._apiUrl(`/api/admin/tile-proxy?base=${encodeURIComponent(basemapKey)}&z=${z}&x=${x}&y=${y}`);
        const resp = await fetch(url, { headers: { Authorization: `Bearer ${this.adminToken}` } });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        const objUrl = URL.createObjectURL(blob);
        return await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => {
            try { URL.revokeObjectURL(objUrl); } catch (_) {}
            resolve(img);
          };
          img.onerror = () => {
            try { URL.revokeObjectURL(objUrl); } catch (_) {}
            resolve(null);
          };
          img.src = objUrl;
        });
      } catch {
        return null;
      }
    }
  };

  function syncSubmissionInDbClientHelper(places, s, displayMode) {
    return syncSubmissionToPlaces(places, s, displayMode);
  }

  ProdStore.buildCleanSeedPlaces = buildCleanSeedPlaces;

  /* ---------- 8. 行動裝置大字級下拉式選單輔助器（18.5px / 52px 列高） ---------- */
  function installAcademicMobileSelectPicker() {
    if (typeof document === 'undefined' || !root.matchMedia) return;
    let backdrop = null;

    function ensureBackdrop() {
      if (backdrop) return backdrop;
      backdrop = document.createElement('div');
      backdrop.className = 'mobile-select-backdrop';
      backdrop.id = 'academic_mobile_select_backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.innerHTML = `
        <div class="mobile-select-sheet">
          <div class="mobile-select-head">
            <h3 class="mobile-select-title" id="mobile_select_title">請選擇項目</h3>
            <button type="button" class="banner-close-btn" id="mobile_select_close" aria-label="關閉選單" style="font-size:22px;padding:4px 8px;">×</button>
          </div>
          <div class="mobile-select-list" id="mobile_select_list"></div>
        </div>
      `;
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', (ev) => {
        if (ev.target === backdrop || ev.target.closest('#mobile_select_close')) {
          backdrop.classList.remove('open');
        }
      });
      return backdrop;
    }

    function escapeHtml(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function resolveSelectLabel(selectEl) {
      if (selectEl.id) {
        const forLbl = document.querySelector(`label[for="${selectEl.id}"]`);
        if (forLbl && forLbl.textContent.trim()) return forLbl.textContent.trim();
      }
      const parentGrp = selectEl.closest('.form-group') || selectEl.parentElement;
      if (parentGrp) {
        const lbl = parentGrp.querySelector('.form-label, label');
        if (lbl && lbl.textContent.trim()) return lbl.textContent.trim();
      }
      return selectEl.getAttribute('aria-label') || '請選擇項目';
    }

    function openForSelect(selectEl) {
      const bd = ensureBackdrop();
      const titleEl = bd.querySelector('#mobile_select_title');
      const listEl = bd.querySelector('#mobile_select_list');
      titleEl.textContent = resolveSelectLabel(selectEl);

      const opts = Array.from(selectEl.options);
      listEl.innerHTML = opts
        .map((opt, idx) => {
          const isCur = opt.value === selectEl.value;
          return `
            <button type="button" class="mobile-select-opt ${isCur ? 'is-active' : ''}" data-opt-idx="${idx}">
              <span>${escapeHtml(opt.textContent)}</span>
              <span class="mobile-select-check">${isCur ? '✓' : ''}</span>
            </button>
          `;
        })
        .join('');

      Array.from(listEl.querySelectorAll('.mobile-select-opt')).forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-opt-idx'));
          const chosen = opts[idx];
          if (chosen) {
            selectEl.selectedIndex = idx;
            selectEl.value = chosen.value;
            selectEl.dispatchEvent(new Event('input', { bubbles: true }));
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
          }
          bd.classList.remove('open');
        });
      });

      bd.classList.add('open');
      const activeBtn = listEl.querySelector('.mobile-select-opt.is-active');
      if (activeBtn && activeBtn.scrollIntoView) {
        requestAnimationFrame(() => activeBtn.scrollIntoView({ block: 'nearest' }));
      }
    }

    const isMobileViewport = () => root.matchMedia('(max-width: 860px)').matches;
    const intercept = (ev) => {
      if (!isMobileViewport()) return;
      const sel = ev.target && ev.target.closest ? ev.target.closest('select.select-control') : null;
      if (!sel || sel.disabled) return;
      ev.preventDefault();
      ev.stopPropagation();
      sel.blur();
      openForSelect(sel);
    };

    document.addEventListener('mousedown', intercept, true);
    document.addEventListener('click', intercept, true);
    document.addEventListener('keydown', (ev) => {
      if (!isMobileViewport()) return;
      const sel = ev.target && ev.target.closest ? ev.target.closest('select.select-control') : null;
      if (sel && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        openForSelect(sel);
      }
    }, true);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', installAcademicMobileSelectPicker);
    } else {
      installAcademicMobileSelectPicker();
    }
  }

  root.PenghuCore = {
    Coord,
    CRS_OPTIONS,
    COGNITION_LEVELS,
    FAMILIARITY_LABELS,
    DEFAULT_ROLES,
    AGE_RANGES,
    CATEGORIES,
    SYSTEMS,
    TOWNSHIPS,
    PENGHU_TOWNSHIP_VIEWS,
    PENGHU_STUDY_BOUNDARY,
    DEFAULT_SITE_CONFIG,
    parseParentheticalAliases,
    detectSystemByTownship,
    getPlaceSourceMeta,
    resolvePublicContributorName,
    csvSafeCell,
    parseCsvText,
    buildCsvUploadTemplate,
    normalizePlaceCognition,
    sanitizePlaceForPublic,
    extractInternalMeta,
    formatAdminRemark,
    syncSubmissionToPlaces,
    applySessionCheckoutToState,
    ProdStore,
    DemoStore: ProdStore,
    uid,
    nowISO,
    formatTimeUTC8,
    todayUTC8
  };
})(typeof window !== 'undefined' ? window : globalThis);
