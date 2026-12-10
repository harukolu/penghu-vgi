/* ==========================================================================
   澎湖活地名 VGI 調查系統 — 正式上線版研究管理主控台控制器 (V1.0)
   功能涵蓋：管理端認證、空間點位微調、審核佇列與批次核准、CSV 多坐標系匯入、
   CSV 公式注入防護分項匯出、JPG 主題地圖製圖、CMS 設定及資安稽核看板
   ========================================================================== */
(function (root) {
  'use strict';

  const core = root.PenghuCore;
  const mapEng = root.PenghuMap;
  const L = root.L;

  const {
    Coord,
    CRS_OPTIONS,
    COGNITION_LEVELS,
    DEFAULT_ROLES,
    CATEGORIES,
    SYSTEMS,
    TOWNSHIPS,
    DEFAULT_SITE_CONFIG,
    parseParentheticalAliases,
    getPlaceSourceMeta,
    resolvePublicContributorName,
    csvSafeCell,
    parseCsvText,
    buildCsvUploadTemplate,
    normalizePlaceCognition,
    formatAdminRemark,
    ProdStore,
    uid,
    formatTimeUTC8,
    todayUTC8
  } = core;

  const { REGION_PRESET_BOUNDS, createPenghuLeafletMap, composeJpgMap, placeWeight } = mapEng;

  const $ = (s, sc) => (sc || document).querySelector(s);
  const $$ = (s, sc) => Array.from((sc || document).querySelectorAll(s));
  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  let activeTab = 'map';
  let queueFilter = 'pending';
  let spotSourceFilter = 'all';
  let selectedId = null;
  let admMapCtrl = null;
  let admMap = null;
  let admMarkersLayer = null;
  let admBasemap = 'nlsc_emap';
  const undoStack = [];

  let extentMapCtrl = null;
  let extentMap = null;
  let extentPointsLayer = null;
  let exportJpgTimer = null;

  const csvState = {
    crs: 'EPSG:4326',
    mode: 'append',
    rawText: '',
    headers: [],
    rows: [],
    mapping: { name: -1, x: -1, y: -1, alias: -1, township: -1, system: -1, category: -1, intro: -1 }
  };

  let admJpg = null;

  function initJpgDefaults() {
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    admJpg = {
      extent: 'all',
      customBounds: [119.30, 23.17, 119.72, 23.80],
      layer: 'both',
      role: 'all',
      basemap: 'nlsc_emap',
      tileZoomMode: 'auto',
      mapZoom: 10,
      heatRadius: 34,
      heatOpacity: 0.85,
      showLabels: true,
      showStudyBoundary: true,
      size: '2400x1800',
      frameStyle: 'double',
      frameColor: '#1f2e55',
      frameWidth: 2.2,
      marginPx: 40,
      showGraticule: true,
      graticuleStep: 'auto',
      showTitle: true,
      title: cfg.defaultJpgTitle || '澎湖群島活地名 VGI 填答頻次空間分布圖',
      titleAlign: 'center',
      titleSize: 30,
      showSubtitle: true,
      subtitle: cfg.defaultJpgSubtitle || '正式上線版學術主題地圖輸出',
      legendOn: true,
      legendTitle: cfg.defaultJpgLegendTitle || '圖例',
      legendPos: 'bl',
      legendWeightLabel: '',
      legendLowLabel: '低頻次',
      legendHighLabel: '',
      legendPointLabel: '空間地名調查點位',
      northOn: true,
      northStyle: 'compass',
      northSize: 'md',
      northPos: 'tr',
      scaleOn: true,
      scaleStyle: 'bar',
      scaleUnit: 'auto',
      scalePos: 'br',
      showFooter: true,
      footerSource: cfg.defaultJpgFooterSource || '資料來源：交通部觀光署澎湖國家風景區管理處、內政部國土測繪中心',
      footerAuthor: cfg.defaultJpgFooterAuthor || '澎湖活地名 VGI 調查研究團隊',
      footerDate: todayUTC8()
    };
  }

  function showToast(msg, tone) {
    const stack = $('#toast_stack');
    if (!stack) return;
    const d = document.createElement('div');
    d.className = `toast-msg ${tone === 'success' ? 'toast-success' : tone === 'warn' ? 'toast-warn' : ''}`;
    d.textContent = msg;
    stack.appendChild(d);
    setTimeout(() => {
      if (d.parentNode) d.parentNode.removeChild(d);
    }, 3600);
  }

  function downloadBlob(filename, content, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 800);
  }

  function csvToLines(headers, rows) {
    const headLine = headers.map((h) => csvSafeCell(h)).join(',');
    const bodyLines = rows.map((r) => r.map((v) => csvSafeCell(v)).join(','));
    return '\uFEFF' + [headLine, ...bodyLines].join('\r\n');
  }

  function getRolesMap() {
    return (ProdStore.config && ProdStore.config.roles) || DEFAULT_ROLES;
  }

  function roleBadgeHtml(rKey) {
    const meta = getRolesMap()[rKey] || DEFAULT_ROLES[rKey];
    const lbl = meta ? (meta.shortLabel || meta.label || rKey) : (rKey || '填答者');
    const cls = rKey === 'resident' ? 'badge-role-resident'
      : rKey === 'tourist' ? 'badge-role-tourist'
      : rKey === 'scholar' ? 'badge-role-scholar'
      : 'badge-role-other';
    return `<span class="badge ${cls}">${esc(lbl)}</span>`;
  }

  function updateHeaderBadges() {
    const cnt = ProdStore.pendingSubs().length;
    if ($('#badge_pending_cnt')) $('#badge_pending_cnt').textContent = String(cnt);
    const pill = $('#adm_sync_pill');
    if (pill) {
      const modeLabel = ProdStore.backendMode === 'supabase' ? 'Supabase RLS 即時連線' : '正式 SQLite WAL 連線中';
      const stTxt = ProdStore.connectionState === 'connected' ? modeLabel : '重新同步連線中…';
      pill.innerHTML = `<span class="live-sync-dot"></span><span>${esc(stTxt)}</span>`;
    }
    const ub = $('#adm_user_badge');
    if (ub) {
      ub.textContent = ProdStore.adminUser ? `登入者：${ProdStore.adminUser}` : '';
    }
  }

  /* ---------- 登入閘門控制 ---------- */
  function refreshLoginGateModeUI() {
    const mode = ProdStore.backendMode || 'unconfigured';
    const banner = $('#adm_gate_mode_banner');
    const lbl = $('#adm_user_label');
    const uIn = $('#adm_user');
    const btn = $('#btn_adm_login');

    if (mode === 'supabase') {
      if (lbl) lbl.textContent = '研究者管理信箱 (Supabase Auth) *';
      if (uIn) {
        uIn.type = 'email';
        uIn.placeholder = 'admin@example.edu.tw';
      }
      if (banner) {
        banner.innerHTML = '目前為 <strong>GitHub Pages + Supabase 正式資料庫</strong> 模式，請使用具管理員權限之 Supabase Auth 帳號登入。';
      }
    } else if (mode === 'api') {
      if (lbl) lbl.textContent = '管理者帳號（伺服器環境變數設定）*';
      if (uIn) {
        uIn.type = 'text';
        uIn.placeholder = '請輸入 ADMIN_USERNAME';
      }
      if (banner) {
        banner.innerHTML = '目前為 <strong>Node.js 正式 API + SQLite WAL 資料庫</strong> 模式，密碼由伺服器環境設定與加鹽 scrypt 雜湊保護（無預設明文密碼）。';
      }
    } else {
      if (banner) {
        banner.innerHTML = '<strong style="color:var(--status-rejected-fg);">尚未偵測到可用後端設定：</strong>請先於 <code>public/shared/prod-config.js</code> 或 GitHub Actions Variables 完成 API／Supabase 設定。';
      }
      if (btn) btn.disabled = false;
    }
  }

  function showLoginGate() {
    if ($('#login_gate')) $('#login_gate').style.display = 'flex';
    if ($('#admin_app')) $('#admin_app').style.display = 'none';
    if ($('#adm_pass')) $('#adm_pass').value = '';
    refreshLoginGateModeUI();
  }

  async function enterAdminConsole() {
    if ($('#login_gate')) $('#login_gate').style.display = 'none';
    if ($('#admin_app')) $('#admin_app').style.display = 'flex';
    await ProdStore.pullAdminState(true);
    if (!admJpg) initJpgDefaults();
    updateHeaderBadges();
    initAdminMapIfNeeded();
    switchTab(activeTab);
  }

  function switchTab(tab) {
    activeTab = tab;
    $$('.adm-tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.adm-pane, .adm-split-pane').forEach((p) => p.classList.toggle('active', p.id === `pane_${tab}`));

    if (tab === 'map') {
      initAdminMapIfNeeded();
      renderAdminMapAndList();
      if (admMap) setTimeout(() => admMap.invalidateSize(), 80);
    } else if (tab === 'queue') {
      renderQueuePane();
    } else if (tab === 'import') {
      renderImportPane();
    } else if (tab === 'export') {
      renderExportPane();
    } else if (tab === 'cms') {
      renderCmsPane();
    } else if (tab === 'security') {
      renderSecurityPane();
    }
  }

  /* ---------- 分頁 1：空間點位拖曳微調與編修 ---------- */
  function initAdminMapIfNeeded() {
    if (admMap || !L || typeof createPenghuLeafletMap !== 'function') return;
    admMapCtrl = createPenghuLeafletMap('adm_mapa', {
      center: [23.565, 119.575],
      zoom: 11,
      defaultBasemap: admBasemap,
      showStudyBoundary: true
    });
    admMap = admMapCtrl.map;
    admMarkersLayer = L.layerGroup().addTo(admMap);

    admMap.on('mousemove', (e) => {
      const c = Coord.format(e.latlng.lat, e.latlng.lng);
      const bar = $('#adm_coord_bar');
      if (bar) bar.textContent = `游標位置 → WGS84: ${c.wgs} ｜ TWD97(119°): ${c.t119}`;
    });

    renderAdminBasemapThumb();
  }

  function renderAdminBasemapThumb() {
    const pv = $('#adm_thumb_preview');
    const lbl = $('#adm_thumb_label');
    if (pv && lbl) {
      pv.classList.toggle('is-street-preview', admBasemap !== 'satellite');
      lbl.textContent = (mapEng.BASEMAP_META[admBasemap] && mapEng.BASEMAP_META[admBasemap].shortLabel) || '通用電子圖';
    }
    $$('[data-adm-base]').forEach((b) => b.classList.toggle('active', b.dataset.admBase === admBasemap));
  }

  function renderAdminMapAndList() {
    if (!admMarkersLayer || !L) return;
    admMarkersLayer.clearLayers();

    if ($('#btn_undo_drag')) $('#btn_undo_drag').disabled = undoStack.length === 0;

    const allPlaces = ProdStore.places || [];
    const crowdCount = allPlaces.filter((p) => getPlaceSourceMeta(p).isUserAdded).length;
    const officialCount = allPlaces.length - crowdCount;

    const matchesSource = (p) => {
      const isCrowd = getPlaceSourceMeta(p).isUserAdded;
      if (spotSourceFilter === 'crowd') return isCrowd;
      if (spotSourceFilter === 'official') return !isCrowd;
      return true;
    };

    const filterEl = $('#adm_source_filter');
    if (filterEl) {
      filterEl.innerHTML = `
        <button type="button" class="adm-src-chip ${spotSourceFilter === 'all' ? 'active' : ''}" data-adm-src="all">全部點位 (${allPlaces.length})</button>
        <button type="button" class="adm-src-chip is-crowd-chip ${spotSourceFilter === 'crowd' ? 'active' : ''}" data-adm-src="crowd">使用者新增 (${crowdCount})</button>
        <button type="button" class="adm-src-chip ${spotSourceFilter === 'official' ? 'active' : ''}" data-adm-src="official">預載／管理 (${officialCount})</button>
      `;
      $$('[data-adm-src]', filterEl).forEach((btn) => {
        btn.addEventListener('click', () => {
          spotSourceFilter = btn.dataset.admSrc || 'all';
          renderAdminMapAndList();
        });
      });
    }

    for (const p of allPlaces) {
      if (!matchesSource(p)) continue;
      const isSel = p.id === selectedId;
      const srcMeta = getPlaceSourceMeta(p);
      const isCrowd = srcMeta.isUserAdded;
      const marker = L.marker([p.lat, p.lon], {
        draggable: true,
        icon: L.divIcon({
          className: 'zj-point-icon',
          iconSize: [24, 24],
          iconAnchor: [12, 12],
          html: `<div class="zj-point-circle is-draggable ${isCrowd ? 'is-crowd' : ''} ${isSel ? 'is-selected' : ''}"><span class="zj-point-dot"></span></div>`
        })
      });

      marker.bindTooltip(esc(isCrowd ? `[使用者新增] ${p.name}` : p.name), { direction: 'right', offset: [9, 0], className: 'zj-label-tooltip' });

      marker.on('dragstart', () => {
        marker._origLat = p.lat;
        marker._origLon = p.lon;
      });

      marker.on('drag', (ev) => {
        const pos = ev.target.getLatLng();
        const c = Coord.format(pos.lat, pos.lng);
        const bar = $('#adm_coord_bar');
        if (bar) bar.textContent = `拖曳微調「${p.name}」→ WGS84: ${c.wgs} ｜ TWD97(119°): ${c.t119}`;
      });

      marker.on('dragend', async (ev) => {
        const pos = ev.target.getLatLng();
        const newLat = Number(pos.lat.toFixed(6));
        const newLon = Number(pos.lng.toFixed(6));
        undoStack.push({ id: p.id, name: p.name, lat: marker._origLat, lon: marker._origLon });
        await ProdStore.updatePlace(p.id, { lat: newLat, lon: newLon });
        selectedId = p.id;
        const c = Coord.format(newLat, newLon);
        const bar = $('#adm_coord_bar');
        if (bar) bar.textContent = `已儲存「${p.name}」→ WGS84: ${c.wgs} ｜ TWD97(119°): ${c.t119}`;
        renderAdminMapAndList();
        showToast(`已更新「${p.name}」座標（WGS84: ${c.wgs}）`, 'success');
      });

      marker.on('click', () => {
        selectedId = p.id;
        openEditSpotModal(p.id, false);
      });

      admMarkersLayer.addLayer(marker);
    }

    const q = ($('#adm_spot_search')?.value || '').trim().toLowerCase();
    const filtered = allPlaces.filter((p) => {
      if (!matchesSource(p)) return false;
      if (!q) return true;
      const srcMeta = getPlaceSourceMeta(p);
      return [p.name, p.township, p.system, p.category, srcMeta.adminBadge, ...(p.aliases || []).map((a) => a.name)]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });

    if ($('#adm_spot_summary')) {
      $('#adm_spot_summary').textContent = `公開點位總數：${allPlaces.length} 處（預載／管理 ${officialCount} 處 · 使用者新增 ${crowdCount} 處）｜顯示：${filtered.length} 處`;
    }

    const listEl = $('#adm_spot_list');
    if (!listEl) return;
    listEl.innerHTML = filtered
      .map((p) => {
        normalizePlaceCognition(p);
        const srcMeta = getPlaceSourceMeta(p);
        const pk = p.knowledge || { active: 0, passive: 0, unknown: 0 };
        const c = Coord.format(p.lat, p.lon);
        const al = (p.aliases || [])
          .map((a) => {
            const ak = a.knowledge || { active: a.endorsements || 0, passive: 0, unknown: 0 };
            return `${a.kind === '別名' ? '[別名]' : '[俗稱]'}${a.name}(慣用${ak.active || 0}/曾聞${ak.passive || 0}/未聞${ak.unknown || 0})`;
          })
          .join('、');
        return `
          <div class="place-list-card ${srcMeta.isUserAdded ? 'is-crowd-card' : ''}" style="margin-bottom:7px;align-items:flex-start;border-color:${p.id === selectedId ? 'var(--navy-800)' : 'var(--basalt-200)'};background:${p.id === selectedId ? 'var(--navy-50)' : 'var(--surface)'};">
            <div class="place-card-main">
              <div class="place-card-title">
                <span>${esc(p.name)}</span>
                <span class="badge ${srcMeta.badgeClass}">${esc(srcMeta.adminBadge)}</span>
              </div>
              ${al ? `<div style="font-size:12px;color:var(--navy-700);margin-top:2px;">${esc(al)}</div>` : ''}
              <div style="font-size:11.5px;color:var(--basalt-500);margin-top:2px;">${esc(p.township)} · ${esc(p.category)} · ${esc(p.system)} · 填答 ${ProdStore.totalCount(p)} 次 · 主名認知(慣用 ${pk.active}/曾聞 ${pk.passive}/未聞 ${pk.unknown})</div>
              <div style="font-size:11px;color:var(--basalt-700);font-family:var(--font-mono);margin-top:2px;">WGS84: ${c.wgs}</div>
            </div>
            <div style="display:flex;flex-direction:column;gap:5px;flex-shrink:0;">
              <button type="button" class="btn btn-secondary btn-sm" data-fly="${esc(p.id)}">定位微調</button>
              <button type="button" class="btn btn-dark btn-sm" data-edit="${esc(p.id)}">編修屬性</button>
            </div>
          </div>
        `;
      })
      .join('');

    $$('[data-fly]', listEl).forEach((b) => {
      b.addEventListener('click', () => {
        const pl = ProdStore.findPlace(b.dataset.fly);
        if (pl && admMap) {
          selectedId = pl.id;
          admMap.flyTo([pl.lat, pl.lon], 15);
          renderAdminMapAndList();
        }
      });
    });

    $$('[data-edit]', listEl).forEach((b) => {
      b.addEventListener('click', () => {
        openEditSpotModal(b.dataset.edit, false);
      });
    });
  }

  function openEditSpotModal(placeId, isNew) {
    const p = isNew
      ? { id: null, name: '', system: '馬公本島系統', township: '馬公市', category: '自然風景類', lat: 23.565, lon: 119.575, intro: '', aliases: [], source: 'admin' }
      : ProdStore.findPlace(placeId);
    if (!p) return;

    const srcMeta = isNew
      ? { code: 'admin', isUserAdded: false, adminBadge: '管理者建檔', badgeClass: 'badge-source-admin' }
      : getPlaceSourceMeta(p);

    $('#edit_spot_title').textContent = isNew ? '新增基準空間點位（含括號將自動剖析為別名）' : `編修空間點位：${p.name}`;
    $('#btn_delete_spot').style.display = isNew ? 'none' : '';
    let workingAliases = JSON.parse(JSON.stringify(p.aliases || []));

    const renderForm = () => {
      const c = Coord.format(p.lat, p.lon);
      $('#edit_spot_body').innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 10px;background:${srcMeta.isUserAdded ? '#fffbeb' : 'var(--sand-50)'};border:1px solid ${srcMeta.isUserAdded ? '#fcd34d' : 'var(--basalt-200)'};border-radius:6px;margin-bottom:12px;">
          <div style="display:flex;align-items:center;gap:6px;font-size:12.5px;flex-wrap:wrap;">
            <strong>點位資料來源：</strong>
            <span class="badge ${srcMeta.badgeClass}">${esc(srcMeta.adminBadge)}</span>
            ${
              srcMeta.isUserAdded
                ? `<span style="color:var(--navy-800);font-weight:700;">帳號提供者：${esc(p.contributorName || '匿名')} ｜ 公開地圖顯示：${esc(resolvePublicContributorName(p, (ProdStore.config && ProdStore.config.publicContributorDisplayMode) || 'user_choice') || '匿名提供')}</span>`
                : ''
            }
          </div>
          ${p.createdAt ? `<span style="font-size:11.5px;color:var(--basalt-500);font-family:var(--font-mono);">建立時間：${esc(formatTimeUTC8(p.createdAt))}</span>` : ''}
        </div>
        <div class="form-group">
          <label for="ed_name" class="form-label">標準名稱或主地名 *（若含括號將自動擷取為「別名」）</label>
          <input id="ed_name" class="input-control" value="${esc(p.name)}" placeholder="例如：網垵沙灘(夢幻沙灘)" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">
          <div class="form-group"><label for="ed_sys" class="form-label">所屬系統</label><select id="ed_sys" class="select-control input-sm">${SYSTEMS.map((s) => `<option ${s === p.system ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
          <div class="form-group"><label for="ed_town" class="form-label">鄉市</label><select id="ed_town" class="select-control input-sm">${TOWNSHIPS.map((t) => `<option ${t === p.township ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div>
          <div class="form-group"><label for="ed_cat" class="form-label">類別</label><select id="ed_cat" class="select-control input-sm">${CATEGORIES.map((k) => `<option ${k === p.category ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="form-group"><label for="ed_lat" class="form-label">WGS84 緯度 (Lat)</label><input id="ed_lat" class="input-control input-sm" value="${Number(p.lat).toFixed(6)}" /></div>
          <div class="form-group"><label for="ed_lon" class="form-label">WGS84 經度 (Lon)</label><input id="ed_lon" class="input-control input-sm" value="${Number(p.lon).toFixed(6)}" /></div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="form-group"><label for="ed_x119" class="form-label">TWD97 TM2 (澎湖 119°) X</label><input id="ed_x119" class="input-control input-sm" value="${c.a119[0].toFixed(2)}" /></div>
          <div class="form-group"><label for="ed_y119" class="form-label">TWD97 TM2 (澎湖 119°) Y</label><input id="ed_y119" class="input-control input-sm" value="${c.a119[1].toFixed(2)}" /></div>
        </div>
        <div class="form-group">
          <label for="ed_intro" class="form-label">${srcMeta.isUserAdded ? '使用者補充之點位說明與地名沿革' : '景點說明與地名背景描述'}</label>
          <textarea id="ed_intro" class="textarea-control" rows="4">${esc(p.intro || '')}</textarea>
        </div>
        <div style="border-top:1px solid var(--basalt-200);padding-top:10px;">
          <label class="form-label">別名與地方俗稱條目管理（${workingAliases.length} 筆）</label>
          <div style="margin-bottom:8px;">
            ${
              workingAliases
                .map((a, i) => `
                  <div style="display:flex;align-items:center;gap:8px;padding:6px 9px;border:1px solid var(--basalt-200);border-radius:6px;margin-bottom:5px;flex-wrap:wrap;">
                    <span class="badge badge-alias">${esc(a.kind || '別名')}</span>
                    <strong style="flex:1;font-size:13.5px;">${esc(a.name)}</strong>
                    <span style="font-size:11.5px;color:var(--basalt-500);font-family:var(--font-mono);">慣用 ${a.knowledge?.active ?? (a.endorsements || 0)} · 曾聞 ${a.knowledge?.passive || 0} · 未聞 ${a.knowledge?.unknown || 0}</span>
                    <button type="button" class="btn btn-danger-outline btn-sm" data-rm-al="${i}">移除</button>
                  </div>
                `)
                .join('') || '<div style="font-size:12.5px;color:var(--basalt-500);">目前無別名或地方俗稱條目</div>'
            }
          </div>
          <div style="display:flex;gap:6px;">
            <select id="new_al_kind" class="select-control input-sm" style="width:116px;">
              <option value="別名">別名</option>
              <option value="地方俗稱">地方俗稱</option>
            </select>
            <input id="new_al_name" class="input-control input-sm" placeholder="輸入新增別名或地方俗稱…" />
            <button type="button" id="btn_append_al" class="btn btn-secondary btn-sm" style="flex-shrink:0;">＋ 加入</button>
          </div>
        </div>
      `;

      const syncLL = () => {
        const la = parseFloat($('#ed_lat').value), lo = parseFloat($('#ed_lon').value);
        if (isFinite(la) && isFinite(lo)) {
          const [x, y] = Coord.tm2_119(la, lo);
          $('#ed_x119').value = x.toFixed(2);
          $('#ed_y119').value = y.toFixed(2);
        }
      };
      const syncTM = () => {
        const x = parseFloat($('#ed_x119').value), y = parseFloat($('#ed_y119').value);
        if (isFinite(x) && isFinite(y)) {
          const [la, lo] = Coord.fromTm2(x, y, 119);
          $('#ed_lat').value = la.toFixed(6);
          $('#ed_lon').value = lo.toFixed(6);
        }
      };
      $('#ed_lat').addEventListener('input', syncLL);
      $('#ed_lon').addEventListener('input', syncLL);
      $('#ed_x119').addEventListener('input', syncTM);
      $('#ed_y119').addEventListener('input', syncTM);

      $$('[data-rm-al]', $('#edit_spot_body')).forEach((b) => {
        b.addEventListener('click', () => {
          workingAliases.splice(Number(b.dataset.rmAl), 1);
          renderForm();
        });
      });
      $('#btn_append_al').addEventListener('click', () => {
        const nv = $('#new_al_name').value.trim();
        if (!nv) return;
        workingAliases.push({ id: uid('al'), name: nv, kind: $('#new_al_kind').value, usage: 'active', role: 'official', note: '', endorsements: 0, knowledge: { active: 0, passive: 0, unknown: 0 } });
        renderForm();
      });
    };

    renderForm();

    $('#btn_save_spot').onclick = async () => {
      const rawName = $('#ed_name').value.trim();
      if (!rawName) { showToast('請輸入點位名稱', 'warn'); return; }
      const parsed = parseParentheticalAliases(rawName);
      parsed.parenAliases.forEach((pa) => {
        if (!workingAliases.some((a) => a.name === pa)) {
          workingAliases.unshift({ id: uid('al'), name: pa, kind: '別名', usage: 'active', role: 'official', note: `括號別名：${rawName}`, endorsements: 0, knowledge: { active: 0, passive: 0, unknown: 0 } });
        }
      });
      const lat = parseFloat($('#ed_lat').value), lon = parseFloat($('#ed_lon').value);
      if (!isFinite(lat) || !isFinite(lon)) { showToast('座標數值格式有誤', 'warn'); return; }

      if (isNew) {
        const created = await ProdStore.addAdminPlace({
          name: parsed.mainName,
          system: $('#ed_sys').value,
          township: $('#ed_town').value,
          category: $('#ed_cat').value,
          lat,
          lon,
          intro: $('#ed_intro').value.trim(),
          aliases: workingAliases,
          source: 'admin'
        });
        selectedId = created ? created.id : null;
        if (admMap) admMap.flyTo([lat, lon], 14);
      } else {
        undoStack.push({ id: p.id, name: p.name, lat: p.lat, lon: p.lon });
        await ProdStore.updatePlace(p.id, {
          name: parsed.mainName,
          system: $('#ed_sys').value,
          township: $('#ed_town').value,
          category: $('#ed_cat').value,
          lat,
          lon,
          intro: $('#ed_intro').value.trim(),
          aliases: workingAliases,
          source: p.source || srcMeta.code
        });
      }
      $('#edit_spot_modal').classList.remove('open');
      renderAdminMapAndList();
      showToast('空間點位資料已儲存並同步至正式資料庫', 'success');
    };

    $('#btn_delete_spot').onclick = async () => {
      if (!confirm(`確定刪除此空間點位「${p.name}」？`)) return;
      await ProdStore.deletePlace(p.id);
      if (selectedId === p.id) selectedId = null;
      $('#edit_spot_modal').classList.remove('open');
      renderAdminMapAndList();
      showToast('已刪除空間點位');
    };

    $('#edit_spot_modal').classList.add('open');
  }

  /* ---------- 分頁 2：即時待審核佇列（含批次核准與完整問卷／回饋隔離清單） ---------- */
  function renderQueuePane() {
    const wrap = $('#queue_wrap');
    if (!wrap) return;
    const roles = getRolesMap();
    const subs = ProdStore.allActionSubs();
    const pendCnt = ProdStore.pendingSubs().length;
    const appCnt = ProdStore.approvedSubs().length;
    const rejCnt = ProdStore.rejectedSubs().length;
    const surveys = ProdStore.surveySubs();
    const checkouts = ProdStore.checkoutSubs();

    const list = queueFilter === 'all' ? subs : subs.filter((s) => s.status === queueFilter);

    wrap.innerHTML = `
      <div class="adm-card" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <h2 style="margin:0;font-size:17px;">即時民眾填答與變更待審核佇列</h2>
          <p style="margin:3px 0 0;font-size:12.5px;color:var(--basalt-500);">
            嚴格遵循「前台填入、後台審核」資料隔離設計：所有填答優先留存此佇列（標記 UTC+8 時間），經核准始計入公開圖台統計；若點選退回則不予入庫。
          </p>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <button type="button" class="btn ${queueFilter === 'pending' ? 'btn-dark' : 'btn-secondary'} btn-sm" data-qf="pending">待審核 (${pendCnt})</button>
          <button type="button" class="btn ${queueFilter === 'approved' ? 'btn-dark' : 'btn-secondary'} btn-sm" data-qf="approved">已核准 (${appCnt})</button>
          <button type="button" class="btn ${queueFilter === 'rejected' ? 'btn-dark' : 'btn-secondary'} btn-sm" data-qf="rejected">已退回 (${rejCnt})</button>
          <button type="button" class="btn ${queueFilter === 'all' ? 'btn-dark' : 'btn-secondary'} btn-sm" data-qf="all">全部 (${subs.length})</button>
          <button type="button" id="btn_approve_all" class="btn btn-success btn-sm" ${pendCnt === 0 ? 'disabled' : ''}>全部一鍵核准入庫 (${pendCnt})</button>
        </div>
      </div>

      ${
        list.length
          ? list
              .map((s) => {
                const stBadge = s.status === 'approved'
                  ? '<span class="badge badge-approved">已核准入庫</span>'
                  : s.status === 'rejected'
                    ? '<span class="badge badge-rejected">已退回</span>'
                    : '<span class="badge badge-pending">待審核</span>';
                const tpBadge = s.type === 'place'
                  ? '<span class="badge badge-source-crowd">使用者新增點位</span>'
                  : s.type === 'note'
                    ? '<span class="badge badge-alias">口述田野備註</span>'
                    : s.type === 'alias'
                      ? `<span class="badge badge-alias">${esc((s.data && s.data.kind) || '補充俗稱')}</span>`
                      : '<span class="badge badge-alias">地名認知度填答</span>';
                const confirmBadge = s.finalConfirmed
                  ? '<span class="badge badge-approved">已點選完成送出</span>'
                  : '<span class="badge badge-pending">未點選完成送出</span>';

                const targetPl = s.placeId ? ProdStore.findPlace(s.placeId) : null;
                let detailHtml = '';
                if (s.type === 'place') {
                  const d = s.data || {};
                  const c = isFinite(d.lat) && isFinite(d.lon) ? Coord.format(d.lat, d.lon) : null;
                  const introTxt = d.desc || d.intro || '';
                  const cName = String(d.contributorName || '').trim();
                  const cPref = d.showContributor === false ? '選擇匿名顯示' : (cName ? '選擇公開名稱' : '匿名填答模式');
                  detailHtml = `
                    <div><strong>點位名稱：</strong>${esc(d.mainName || d.name || '')}（${esc(d.township || '')} · ${esc(d.category || '')} · ${esc(d.system || '')}）</div>
                    ${c ? `<div style="font-family:var(--font-mono);font-size:12px;color:var(--basalt-700);">WGS84: ${c.wgs} ｜ TWD97(119°): ${c.t119}</div>` : ''}
                    <div style="font-size:12px;color:var(--navy-800);margin-top:2px;">帳號提供者：${esc(cName || '匿名提供')} ｜ 公開偏好：${esc(cPref)}</div>
                    ${introTxt ? `<div style="font-size:12.5px;color:var(--basalt-700);">備註：${esc(introTxt)}</div>` : ''}
                  `;
                } else if (s.type === 'note') {
                  const d = s.data || {};
                  detailHtml = `
                    <div><strong>目標景點：</strong>${esc((targetPl && targetPl.name) || d.targetName || s.placeId || '')} → <strong>田野備註</strong></div>
                    <div style="font-size:12.5px;color:var(--basalt-700);">${esc(d.note || '')}</div>
                  `;
                } else if (s.type === 'alias') {
                  const d = s.data || {};
                  detailHtml = `
                    <div><strong>目標景點：</strong>${esc((targetPl && targetPl.name) || d.targetName || s.placeId || '')} → <strong>${esc(d.kind || '俗稱')}：</strong>${esc(d.aliasName || d.name || '')}</div>
                    ${d.note ? `<div style="font-size:12.5px;color:var(--basalt-700);">口述出處／備註：${esc(d.note)}</div>` : ''}
                  `;
                } else {
                  const d = s.data || {};
                  const lv = d.level || d.cognition;
                  const cl = COGNITION_LEVELS.find((x) => x.key === lv);
                  detailHtml = `
                    <div><strong>對象：</strong>${esc((targetPl && targetPl.name) || '')} — 「${esc(d.targetName || '')}」（${d.targetType === 'alias' ? '別名／俗稱' : '主名稱'}） → 認知等級：<strong>${esc(cl ? cl.label : lv)}</strong></div>
                  `;
                }

                const pr = s.profile || s.respondent || {};
                const rLbl = (roles[pr.role] && roles[pr.role].label) || pr.role || '未指定';

                return `
                  <div class="adm-card" style="padding:14px 16px;">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                        ${tpBadge}
                        ${stBadge}
                        ${confirmBadge}
                        ${roleBadgeHtml(pr.role)}
                        <span style="font-size:12px;color:var(--basalt-500);font-family:var(--font-mono);">${esc(formatTimeUTC8(s.createdAt))}</span>
                      </div>
                      <div style="display:flex;gap:6px;flex-wrap:wrap;">
                        ${s.status !== 'approved' ? `<button type="button" class="btn btn-dark btn-sm" data-ap="${esc(s.id)}">核准並入庫</button>` : ''}
                        ${s.status !== 'rejected' ? `<button type="button" class="btn btn-danger-outline btn-sm" data-rj="${esc(s.id)}">退回不予入庫</button>` : ''}
                        <button type="button" class="btn btn-secondary btn-sm" data-loc="${esc(s.id)}">地圖檢視</button>
                      </div>
                    </div>
                    <div style="font-size:13.5px;line-height:1.55;margin-bottom:6px;">${detailHtml}</div>
                    <div style="font-size:12px;color:var(--basalt-500);border-top:1px solid var(--basalt-100);padding-top:6px;">
                      填答者背景：${esc(rLbl)} · ${esc(pr.ageRange || '-')} · ${esc(pr.region || '-')} · 熟悉度 ${esc(pr.familiarity || '-')} ｜ 備註：${esc(formatAdminRemark(s))}
                    </div>
                  </div>
                `;
              })
              .join('')
          : '<div class="adm-card" style="text-align:center;color:var(--basalt-500);padding:26px;">目前此篩選條件下無填答佇列紀錄。</div>'
      }

      <div class="adm-card">
        <h3 style="margin:0 0 8px;font-size:15px;">受訪者問卷（${surveys.length} 筆）與最終確認完訪回饋（${checkouts.length} 筆）</h3>
        <div class="csv-preview-wrap" style="max-height:240px;">
          <table class="csv-preview-table">
            <thead>
              <tr><th>紀錄類型</th><th>填答時間 (UTC+8)</th><th>身分別／熟悉度</th><th>摘要與自願聯絡回饋（僅後台檢視）</th></tr>
            </thead>
            <tbody>
              ${checkouts.map((c) => {
                const cp = c.profile || c.respondent || {};
                const cd = c.data || c.checkoutMeta || c;
                return `
                  <tr>
                    <td><span class="badge badge-approved">完訪確認</span></td>
                    <td style="font-family:var(--font-mono);">${esc(formatTimeUTC8(c.confirmedAt || c.createdAt))}</td>
                    <td>${roleBadgeHtml(cp.role)} 熟悉度 ${esc(cp.familiarity || '-')}</td>
                    <td>筆數 ${esc(cd.totalCount || 0)} ｜ ${esc(cd.contactName || '匿名')} ${cd.email ? `(${esc(cd.email)})` : ''} ${cd.opinion ? `— ${esc(cd.opinion)}` : ''}</td>
                  </tr>
                `;
              }).join('')}
              ${surveys.map((sv) => {
                const sp = sv.profile || sv.respondent || {};
                return `
                  <tr>
                    <td><span class="badge badge-alias">背景問卷</span></td>
                    <td style="font-family:var(--font-mono);">${esc(formatTimeUTC8(sv.updatedAt || sv.createdAt))}</td>
                    <td>${roleBadgeHtml(sp.role)} 熟悉度 ${esc(sp.familiarity || '-')}</td>
                    <td>${esc(sp.ageRange || '-')} · ${esc(sp.gender || '-')} · ${esc(sp.edu || '-')} · ${esc(sp.region || '-')}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;

    $$('[data-qf]', wrap).forEach((b) => {
      b.addEventListener('click', () => {
        queueFilter = b.dataset.qf;
        renderQueuePane();
      });
    });

    if ($('#btn_approve_all')) {
      $('#btn_approve_all').addEventListener('click', async () => {
        const res = await ProdStore.approveAllPending();
        updateHeaderBadges();
        renderQueuePane();
        if (activeTab === 'map') renderAdminMapAndList();
        showToast(`已批次核准 ${(res && res.approved) || 0} 筆待審核填答入庫`, 'success');
      });
    }

    $$('[data-ap]', wrap).forEach((b) => {
      b.addEventListener('click', async () => {
        await ProdStore.approveSub(b.dataset.ap);
        updateHeaderBadges();
        renderQueuePane();
        if (activeTab === 'map') renderAdminMapAndList();
        showToast('已核准並正式寫入公開資料庫', 'success');
      });
    });

    $$('[data-rj]', wrap).forEach((b) => {
      b.addEventListener('click', async () => {
        await ProdStore.rejectSub(b.dataset.rj, '研究管理端退回不予入庫');
        updateHeaderBadges();
        renderQueuePane();
        if (activeTab === 'map') renderAdminMapAndList();
        showToast('已退回該筆填答紀錄（未影響或已扣回正式資料庫）');
      });
    });

    $$('[data-loc]', wrap).forEach((b) => {
      b.addEventListener('click', () => {
        const s = ProdStore.subs.find((x) => x.id === b.dataset.loc);
        const ll = s ? (s.type === 'place' ? s.data : ProdStore.findPlace(s.placeId)) : null;
        if (!ll || !isFinite(ll.lat)) return;
        switchTab('map');
        setTimeout(() => admMap && admMap.flyTo([ll.lat, ll.lon], 15), 80);
      });
    });
  }

  /* ---------- 分頁 3：CSV 批次匯入點位 ---------- */
  function autoDetectCsvMapping(headers) {
    const findIdx = (patterns) => headers.findIndex((h) => patterns.some((re) => re.test(String(h || '').trim())));
    return {
      name: findIdx([/名稱|地名|景點|name|title/i]),
      x: findIdx([/經度|lon|lng|tm2.*x|^x$/i, /x\(/i]),
      y: findIdx([/緯度|lat|tm2.*y|^y$/i, /y\(/i]),
      alias: findIdx([/別名|俗稱|alias/i]),
      township: findIdx([/鄉市|鄉鎮|行政區|town/i]),
      system: findIdx([/系統|分區|system/i]),
      category: findIdx([/類別|分類|category/i]),
      intro: findIdx([/說明|簡介|介紹|備註|intro|desc/i])
    };
  }

  function evaluateCsvRows() {
    const m = csvState.mapping;
    return csvState.rows.map((cells, idx) => {
      const rawName = m.name >= 0 ? String(cells[m.name] || '').trim() : '';
      const rawX = m.x >= 0 ? String(cells[m.x] || '').trim() : '';
      const rawY = m.y >= 0 ? String(cells[m.y] || '').trim() : '';
      const conv = Coord.convertToWgs84(rawX, rawY, csvState.crs);
      const parsedName = parseParentheticalAliases(rawName);
      const extraAliases = m.alias >= 0 && cells[m.alias]
        ? String(cells[m.alias]).split(/[、；;,／/]+/).map((s) => s.trim()).filter(Boolean)
        : [];
      const valid = Boolean(rawName) && conv.ok;
      let status = 'ok';
      let statusText = '坐標有效';
      if (!rawName) { status = 'invalid'; statusText = '缺少點位名稱'; }
      else if (!conv.ok) { status = 'invalid'; statusText = conv.error || '坐標轉換失敗'; }
      else if (!conv.inPenghu) { status = 'warn'; statusText = '超出澎湖縣界範圍（請確認坐標系）'; }

      return {
        rowNo: idx + 2,
        rawName,
        mainName: parsedName.mainName,
        parenAliases: parsedName.parenAliases,
        aliases: extraAliases,
        rawX,
        rawY,
        lat: conv.lat,
        lon: conv.lon,
        township: m.township >= 0 && cells[m.township] ? String(cells[m.township]).trim() : (conv.ok ? Coord.detectTownship(conv.lat, conv.lon) : ''),
        system: m.system >= 0 && cells[m.system] ? String(cells[m.system]).trim() : '',
        category: m.category >= 0 && cells[m.category] ? String(cells[m.category]).trim() : '',
        intro: m.intro >= 0 && cells[m.intro] ? String(cells[m.intro]).trim() : '',
        valid,
        status,
        statusText
      };
    });
  }

  function renderImportPane() {
    const wrap = $('#import_wrap');
    if (!wrap) return;
    const curCrs = CRS_OPTIONS.find((c) => c.code === csvState.crs) || CRS_OPTIONS[0];
    const evaluated = csvState.rows.length ? evaluateCsvRows() : [];
    const validRows = evaluated.filter((r) => r.valid);
    const invalidCount = evaluated.length - validRows.length;
    const warnCount = evaluated.filter((r) => r.status === 'warn').length;

    const colSelect = (id, curIdx, label) => `
      <div class="form-group" style="margin-bottom:8px;">
        <label for="${id}" class="form-label" style="font-size:12.5px;">${label}</label>
        <select id="${id}" class="select-control input-sm">
          <option value="-1">（不對應／略過）</option>
          ${csvState.headers.map((h, i) => `<option value="${i}" ${i === curIdx ? 'selected' : ''}>欄 ${i + 1}：${esc(h)}</option>`).join('')}
        </select>
      </div>
    `;

    wrap.innerHTML = `
      <div class="adm-card">
        <h2 style="margin:0 0 6px;font-size:17px;">一、CSV 批次點位匯入與坐標系設定</h2>
        <p style="margin:0 0 14px;font-size:13px;color:var(--basalt-500);line-height:1.6;">
          研究者可將既有點位清冊整理為 UTF-8 CSV 檔案批次匯入系統，支援 WGS84 與 TWD97（經緯度及二度分帶 119°E／121°E）自動坐標轉換；景點名稱若含括號 <code>()</code> 或 <code>（）</code>，匯入時將自動剖析標註為「別名」。
        </p>

        <div class="form-row-2">
          <div class="form-group">
            <label for="imp_crs" class="form-label">1. 選擇匯入檔案使用之坐標系統（CRS）*</label>
            <select id="imp_crs" class="select-control">
              ${CRS_OPTIONS.map((c) => `<option value="${esc(c.code)}" ${c.code === csvState.crs ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}
            </select>
            <div class="form-helper">目前欄位定義：X 軸 = <strong>${esc(curCrs.xName)}</strong>，Y 軸 = <strong>${esc(curCrs.yName)}</strong></div>
          </div>
          <div class="form-group">
            <label for="imp_mode" class="form-label">2. 匯入資料寫入策略</label>
            <select id="imp_mode" class="select-control">
              <option value="append" ${csvState.mode === 'append' ? 'selected' : ''}>新增為新空間點位（保留既有點位）</option>
              <option value="upsert" ${csvState.mode === 'upsert' ? 'selected' : ''}>同名點位更新坐標與屬性，無同名則新增</option>
            </select>
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:11px 12px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:6px;margin-bottom:14px;">
          <strong style="font-size:12.5px;color:var(--navy-800);">標準上傳範例下載：</strong>
          <button type="button" id="btn_dl_tpl_cur" class="btn btn-dark btn-sm">下載目前坐標系範例（${esc(csvState.crs)}）</button>
          <button type="button" id="btn_dl_tpl_4326" class="btn btn-secondary btn-sm">下載 WGS84 (EPSG:4326) 範例</button>
          <button type="button" id="btn_dl_tpl_3825" class="btn btn-secondary btn-sm">下載 TWD97 澎湖 119° (EPSG:3825) 範例</button>
          <button type="button" id="btn_load_sample_csv" class="btn btn-secondary btn-sm" style="margin-left:auto;">載入範例資料直接測試預覽</button>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label for="imp_file" class="form-label">3. 選擇本地 CSV 檔案上傳</label>
            <input type="file" id="imp_file" accept=".csv,text/csv" class="input-control input-sm" />
            <div class="form-helper">建議使用 UTF-8（含或不含 BOM 皆可）編碼之逗號分隔檔。</div>
          </div>
          <div class="form-group">
            <label for="imp_paste" class="form-label">或直接貼上 CSV 文字內容</label>
            <textarea id="imp_paste" class="textarea-control" rows="3" placeholder="可貼上含標題列之 CSV 內容後點選「剖析預覽」…">${esc(csvState.rawText)}</textarea>
            <div style="margin-top:6px;display:flex;gap:6px;">
              <button type="button" id="btn_parse_paste" class="btn btn-secondary btn-sm">剖析貼上內容</button>
              <button type="button" id="btn_clear_csv" class="btn btn-secondary btn-sm">清空</button>
            </div>
          </div>
        </div>
      </div>

      ${
        csvState.headers.length
          ? `
          <div class="adm-card">
            <h2 style="margin:0 0 10px;font-size:16px;">二、欄位對應設定（系統已自動偵測，可手動微調）</h2>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;">
              ${colSelect('map_name', csvState.mapping.name, '點位主名稱 *')}
              ${colSelect('map_x', csvState.mapping.x, `X / ${curCrs.xName} *`)}
              ${colSelect('map_y', csvState.mapping.y, `Y / ${curCrs.yName} *`)}
              ${colSelect('map_alias', csvState.mapping.alias, '別名／地方俗稱（選填）')}
              ${colSelect('map_town', csvState.mapping.township, '所屬鄉市（留空則自動判別）')}
              ${colSelect('map_sys', csvState.mapping.system, '所屬系統（選填）')}
              ${colSelect('map_cat', csvState.mapping.category, '地景類別（選填）')}
              ${colSelect('map_intro', csvState.mapping.intro, '景點說明與備註（選填）')}
            </div>
          </div>

          <div class="adm-card">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:10px;">
              <div>
                <h2 style="margin:0;font-size:16px;">三、坐標轉換與匯入預覽（共 ${evaluated.length} 筆）</h2>
                <div style="font-size:12.5px;color:var(--basalt-500);margin-top:2px;">
                  可匯入有效筆數：<strong style="color:var(--status-approved-fg);">${validRows.length} 筆</strong>
                  ${warnCount ? ` ｜ 範圍警示：<strong style="color:var(--status-pending-fg);">${warnCount} 筆</strong>` : ''}
                  ${invalidCount ? ` ｜ 無效略過：<strong style="color:var(--status-rejected-fg);">${invalidCount} 筆</strong>` : ''}
                </div>
              </div>
              <button type="button" id="btn_commit_csv" class="btn btn-dark" ${validRows.length === 0 ? 'disabled' : ''}>
                確認匯入有效點位（${validRows.length} 筆）
              </button>
            </div>

            <div class="csv-preview-wrap">
              <table class="csv-preview-table">
                <thead>
                  <tr>
                    <th>列號</th><th>檢核狀態</th><th>主名稱與自動剖析別名</th><th>原始坐標（${esc(csvState.crs)}）</th><th>轉換後 WGS84 (Lat, Lon)</th><th>TWD97 TM2 119° (X, Y)</th><th>鄉市／類別</th>
                  </tr>
                </thead>
                <tbody>
                  ${evaluated
                    .slice(0, 120)
                    .map((r) => {
                      const cf = r.valid ? Coord.format(r.lat, r.lon) : null;
                      const rowCls = r.status === 'invalid' ? 'is-invalid' : r.status === 'warn' ? 'is-warn' : '';
                      const badgeCls = r.status === 'invalid' ? 'badge-rejected' : r.status === 'warn' ? 'badge-pending' : 'badge-approved';
                      return `
                        <tr class="${rowCls}">
                          <td style="font-family:var(--font-mono);">${r.rowNo}</td>
                          <td><span class="badge ${badgeCls}">${esc(r.statusText)}</span></td>
                          <td>
                            <strong>${esc(r.mainName || r.rawName || '—')}</strong>
                            ${r.parenAliases.map((a) => ` <span class="badge badge-alias">別名：${esc(a)}</span>`).join('')}
                            ${r.aliases.map((a) => ` <span class="badge badge-approved">俗稱：${esc(a)}</span>`).join('')}
                          </td>
                          <td style="font-family:var(--font-mono);">${esc(r.rawX)}, ${esc(r.rawY)}</td>
                          <td style="font-family:var(--font-mono);">${cf ? `${cf.wgsLat}, ${cf.wgsLon}` : '—'}</td>
                          <td style="font-family:var(--font-mono);">${cf ? `${cf.a119[0].toFixed(1)}, ${cf.a119[1].toFixed(1)}` : '—'}</td>
                          <td>${esc(r.township || '—')} · ${esc(r.category || '自然風景類')}</td>
                        </tr>
                      `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        `
          : ''
      }
    `;

    const loadCsvString = (txt) => {
      csvState.rawText = txt;
      const parsed = parseCsvText(txt);
      csvState.headers = parsed.headers;
      csvState.rows = parsed.rows;
      csvState.mapping = autoDetectCsvMapping(parsed.headers);
      renderImportPane();
    };

    $('#imp_crs').addEventListener('change', (e) => { csvState.crs = e.target.value; renderImportPane(); });
    $('#imp_mode').addEventListener('change', (e) => { csvState.mode = e.target.value; });

    $('#btn_dl_tpl_cur').addEventListener('click', () => {
      downloadBlob(`澎湖活地名VGI_點位匯入範例_${csvState.crs.replace(':', '_')}.csv`, buildCsvUploadTemplate(csvState.crs), 'text/csv;charset=utf-8');
    });
    $('#btn_dl_tpl_4326').addEventListener('click', () => {
      downloadBlob('澎湖活地名VGI_點位匯入範例_WGS84_EPSG4326.csv', buildCsvUploadTemplate('EPSG:4326'), 'text/csv;charset=utf-8');
    });
    $('#btn_dl_tpl_3825').addEventListener('click', () => {
      downloadBlob('澎湖活地名VGI_點位匯入範例_TWD97_TM2_119_EPSG3825.csv', buildCsvUploadTemplate('EPSG:3825'), 'text/csv;charset=utf-8');
    });
    $('#btn_load_sample_csv').addEventListener('click', () => {
      loadCsvString(buildCsvUploadTemplate(csvState.crs));
    });

    $('#imp_file').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        loadCsvString(String(reader.result || ''));
        showToast(`已讀取「${file.name}」（共 ${csvState.rows.length} 筆）`, 'success');
      };
      reader.readAsText(file, 'utf-8');
    });

    $('#btn_parse_paste').addEventListener('click', () => {
      const txt = $('#imp_paste').value.trim();
      if (!txt) { showToast('請先貼上 CSV 內容', 'warn'); return; }
      loadCsvString(txt);
    });
    $('#btn_clear_csv').addEventListener('click', () => {
      csvState.rawText = '';
      csvState.headers = [];
      csvState.rows = [];
      renderImportPane();
    });

    if (csvState.headers.length) {
      [
        ['map_name', 'name'], ['map_x', 'x'], ['map_y', 'y'], ['map_alias', 'alias'],
        ['map_town', 'township'], ['map_sys', 'system'], ['map_cat', 'category'], ['map_intro', 'intro']
      ].forEach(([id, key]) => {
        const el = $('#' + id);
        if (el) el.addEventListener('change', () => { csvState.mapping[key] = Number(el.value); renderImportPane(); });
      });

      $('#btn_commit_csv').addEventListener('click', async () => {
        if (!validRows.length) return;
        const payload = validRows.map((r) => ({
          name: r.rawName,
          aliases: r.aliases,
          lat: r.lat,
          lon: r.lon,
          township: r.township,
          system: r.system,
          category: r.category,
          intro: r.intro
        }));
        const res = await ProdStore.batchImportPlaces(payload, csvState.mode);
        updateHeaderBadges();
        showToast(`CSV 批次匯入完成：新增 ${(res && res.added) || 0} 處、更新 ${(res && res.updated) || 0} 處空間點位`, 'success');
      });
    }
  }

  /* ---------- 分頁 4：資料匯出（含 csvSafeCell 公式防護）與主題地圖 JPG 輸出 ---------- */
  function buildSummaryHtmlReport() {
    const places = ProdStore.places || [];
    const totalResps = places.reduce((acc, p) => acc + ProdStore.totalCount(p), 0);
    const rows = places
      .map((p, idx) => {
        normalizePlaceCognition(p);
        const c = Coord.format(p.lat, p.lon);
        const pk = p.knowledge || { active: 0, passive: 0, unknown: 0 };
        const alTxt = (p.aliases || []).map((a) => `${a.name}(${a.kind || '別名'})`).join('、') || '—';
        return `<tr><td>${idx + 1}</td><td>${esc(p.name)}</td><td>${esc(alTxt)}</td><td>${esc(p.township)}</td><td>${esc(p.category)}</td><td>${c.wgsLat}, ${c.wgsLon}</td><td>${pk.active}/${pk.passive}/${pk.unknown}</td><td>${ProdStore.totalCount(p)}</td></tr>`;
      })
      .join('');
    return `<!DOCTYPE html><html lang="zh-Hant-TW"><head><meta charset="UTF-8"><title>澎湖活地名 VGI 統計報表 (${todayUTC8()})</title><style>body{font-family:'Noto Sans TC',sans-serif;padding:24px;color:#111}table{border-collapse:collapse;width:100%;font-size:12px}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#f1f5f9}</style></head><body><h1>澎湖活地名 VGI 調查系統 — 點位統計彙整報表</h1><p>製表時間 (UTC+8)：${esc(formatTimeUTC8(new Date().toISOString()))} ｜ 公開點位：${places.length} 處 ｜ 累計入庫填答：${totalResps} 次</p><table><thead><tr><th>#</th><th>主地名</th><th>別名／俗稱</th><th>鄉市</th><th>類別</th><th>WGS84 (Lat, Lon)</th><th>主名認知(慣/聞/無)</th><th>總填答</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
  }

  function renderExportPane() {
    if (!admJpg) initJpgDefaults();
    const wrap = $('#export_wrap');
    if (!wrap) return;
    const roles = getRolesMap();

    if (extentMap) {
      try { extentMap.remove(); } catch {}
      extentMap = null;
      extentMapCtrl = null;
    }

    wrap.innerHTML = `
      <div class="adm-card">
        <h2 style="margin:0 0 6px;font-size:17px;">一、分項學術空間與調查資料匯出（已啟用 CSV 公式注入防護、UTC+8 時間）</h2>
        <p style="margin:0 0 12px;font-size:13px;color:var(--basalt-500);line-height:1.55;">
          所有匯出 CSV 檔案均自動附加 UTF-8 BOM 以相容 Microsoft Excel 與 QGIS，並以 <code>csvSafeCell</code> 中和 <code>= + - @</code> 公式前綴；受訪者個資與電子信箱僅於第 6、7、10 項後台授權匯出中提供。
        </p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="ex_1_places_csv" class="btn btn-dark btn-sm">1. 公開空間點位總表 CSV（WGS84 + TWD97 雙帶）</button>
          <button type="button" id="ex_2_aliases_csv" class="btn btn-dark btn-sm">2. 公開別名與地方俗稱彙整表 CSV</button>
          <button type="button" id="ex_3_geojson" class="btn btn-secondary btn-sm">3. 點位 GeoJSON（WGS84）</button>
          <button type="button" id="ex_4_cogn_csv" class="btn btn-secondary btn-sm">4. 逐名稱地名認知度填答明細 CSV（UTC+8）</button>
          <button type="button" id="ex_5_subs_csv" class="btn btn-secondary btn-sm">5. 全體填答與審核紀錄明細 CSV（UTC+8）</button>
          <button type="button" id="ex_6_survey_csv" class="btn btn-secondary btn-sm">6. 填答者身分與基本背景問卷 CSV（UTC+8）</button>
          <button type="button" id="ex_7_checkout_csv" class="btn btn-secondary btn-sm">7. 最終確認送出、信箱與意見回饋 CSV（UTC+8）</button>
          <button type="button" id="ex_8_html_report" class="btn btn-secondary btn-sm">8. 點位總覽統計彙整報表 HTML</button>
          <button type="button" id="ex_9_role_matrix_csv" class="btn btn-secondary btn-sm">9. 身分別空間認知交叉統計表 CSV</button>
          <button type="button" id="btn_dl_backup_json" class="btn btn-success btn-sm">10. 完整研究資料庫備份 JSON</button>
        </div>
      </div>

      <div class="adm-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
          <div>
            <h2 style="margin:0;font-size:17px;">二、高解析度學術主題地圖製圖與 JPG 輸出工作台</h2>
            <p style="margin:2px 0 0;font-size:12.5px;color:var(--basalt-500);">支援分區／自訂圖框範圍、真實國土測繪圖磚合成、熱區半徑微調與完整地圖要素自訂。</p>
          </div>
          <button type="button" id="btn_adm_dl_jpg_top" class="btn btn-dark">下載高解析度 JPG 主題地圖</button>
        </div>

        <div class="jpg-composer-grid">
          <div style="max-height:76vh;overflow-y:auto;padding-right:4px;">
            <div class="jpg-fieldset">
              <h4>1. 空間輸出範圍設定（區域預設或拖曳左側互動圖）</h4>
              <div class="form-group">
                <label for="aj_extent" class="form-label" style="font-size:12px;">預設分區範圍</label>
                <select id="aj_extent" class="select-control input-sm">
                  ${Object.entries(REGION_PRESET_BOUNDS).map(([k, r]) => `<option value="${esc(k)}" ${admJpg.extent === k ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}
                  <option value="custom" ${admJpg.extent === 'custom' ? 'selected' : ''}>自訂互動地圖範圍</option>
                </select>
              </div>
              <div id="export_extent_map" class="extent-map-box" style="margin-bottom:8px;"></div>
              <button type="button" id="btn_apply_extent_view" class="btn btn-secondary btn-sm btn-block" style="margin-bottom:8px;">套用上方地圖目前框選範圍</button>
              <div class="form-row-2">
                <div><label class="form-label" style="font-size:11px;">西界 (W)</label><input id="aj_bw" class="input-control input-sm" value="${admJpg.customBounds[0]}" /></div>
                <div><label class="form-label" style="font-size:11px;">南界 (S)</label><input id="aj_bs" class="input-control input-sm" value="${admJpg.customBounds[1]}" /></div>
                <div><label class="form-label" style="font-size:11px;">東界 (E)</label><input id="aj_be" class="input-control input-sm" value="${admJpg.customBounds[2]}" /></div>
                <div><label class="form-label" style="font-size:11px;">北界 (N)</label><input id="aj_bn" class="input-control input-sm" value="${admJpg.customBounds[3]}" /></div>
              </div>
            </div>

            <div class="jpg-fieldset">
              <h4>2. 底圖圖層、資料統計與熱點核密度</h4>
              <div class="form-row-2">
                <div class="form-group"><label class="form-label" style="font-size:11.5px;">底圖種類</label><select id="aj_base" class="select-control input-sm"><option value="nlsc_emap" ${admJpg.basemap === 'nlsc_emap' ? 'selected' : ''}>臺灣通用電子地圖</option><option value="osm_muted" ${admJpg.basemap === 'osm_muted' ? 'selected' : ''}>清爽街道底圖</option><option value="satellite" ${admJpg.basemap === 'satellite' ? 'selected' : ''}>衛星正射影像</option></select></div>
                <div class="form-group"><label class="form-label" style="font-size:11.5px;">圖磚細節層級</label><select id="aj_tzoom" class="select-control input-sm"><option value="auto" ${admJpg.tileZoomMode === 'auto' ? 'selected' : ''}>自動貼合畫布</option><option value="sync_map" ${admJpg.tileZoomMode === 'sync_map' ? 'selected' : ''}>同步左側預覽地圖層級（目前 Z${admJpg.mapZoom}）</option><option value="hi" ${admJpg.tileZoomMode === 'hi' ? 'selected' : ''}>高精細 (+1 級)</option></select></div>
              </div>
              <div class="form-row-2">
                <div class="form-group"><label class="form-label" style="font-size:11.5px;">圖層組合</label><select id="aj_layer" class="select-control input-sm"><option value="both" ${admJpg.layer === 'both' ? 'selected' : ''}>熱點＋點位疊加</option><option value="heat" ${admJpg.layer === 'heat' ? 'selected' : ''}>僅填答頻次熱點圖</option><option value="points" ${admJpg.layer === 'points' ? 'selected' : ''}>僅點位符號</option></select></div>
                <div class="form-group"><label class="form-label" style="font-size:11.5px;">填答者身分別</label><select id="aj_role" class="select-control input-sm"><option value="all" ${admJpg.role === 'all' ? 'selected' : ''}>全體填答者</option>${Object.entries(roles).map(([k, r]) => `<option value="${esc(k)}" ${admJpg.role === k ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}</select></div>
              </div>
              <div class="form-group">
                <label class="form-label" style="font-size:11.5px;">熱區影響半徑：<span id="aj_hr_val">${admJpg.heatRadius} px</span></label>
                <input type="range" id="aj_heat_radius" min="10" max="90" value="${admJpg.heatRadius}" style="width:100%;" />
              </div>
              <div class="form-group">
                <label class="form-label" style="font-size:11.5px;">熱點不透明度：<span id="aj_ho_val">${Math.round(admJpg.heatOpacity * 100)}%</span></label>
                <input type="range" id="aj_heat_opacity" min="20" max="100" value="${Math.round(admJpg.heatOpacity * 100)}" style="width:100%;" />
              </div>
              <label class="radio-label" style="font-size:12px;"><input type="checkbox" id="aj_show_labels" ${admJpg.showLabels ? 'checked' : ''} /><span>顯示點位地名標註文字</span></label>
              <label class="radio-label" style="font-size:12px;"><input type="checkbox" id="aj_show_study" ${admJpg.showStudyBoundary ? 'checked' : ''} /><span>疊加澎湖研究範圍線</span></label>
            </div>

            <div class="jpg-fieldset">
              <h4>3. 圖紙解析度與圖框／格網／標題</h4>
              <div class="form-row-2">
                <div class="form-group"><label class="form-label" style="font-size:11.5px;">畫布解析度</label><select id="aj_size" class="select-control input-sm"><option value="2400x1800" ${admJpg.size === '2400x1800' ? 'selected' : ''}>2400×1800 (4:3 橫式)</option><option value="1800x2400" ${admJpg.size === '1800x2400' ? 'selected' : ''}>1800×2400 (3:4 直式)</option><option value="3000x2100" ${admJpg.size === '3000x2100' ? 'selected' : ''}>3000×2100 (超高解析)</option></select></div>
                <div class="form-group"><label class="form-label" style="font-size:11.5px;">圖框樣式</label><select id="aj_fstyle" class="select-control input-sm"><option value="double" ${admJpg.frameStyle === 'double' ? 'selected' : ''}>學術雙線框</option><option value="single" ${admJpg.frameStyle === 'single' ? 'selected' : ''}>簡約單線框</option><option value="none" ${admJpg.frameStyle === 'none' ? 'selected' : ''}>無圖框</option></select></div>
              </div>
              <div class="form-row-3">
                <div class="form-group"><label class="form-label" style="font-size:11px;">框線色</label><input type="color" id="aj_fcolor" value="${esc(admJpg.frameColor)}" style="width:100%;height:30px;" /></div>
                <div class="form-group"><label class="form-label" style="font-size:11px;">框粗 <span id="aj_fw_val">${admJpg.frameWidth}</span></label><input type="range" id="aj_fwidth" min="1" max="5" step="0.2" value="${admJpg.frameWidth}" style="width:100%;" /></div>
                <div class="form-group"><label class="form-label" style="font-size:11px;">邊界 <span id="aj_mg_val">${admJpg.marginPx}</span></label><input type="range" id="aj_margin" min="16" max="90" value="${admJpg.marginPx}" style="width:100%;" /></div>
              </div>
              <div class="form-row-2">
                <label class="radio-label" style="font-size:12px;"><input type="checkbox" id="aj_grat_on" ${admJpg.showGraticule ? 'checked' : ''} /><span>經緯格網</span></label>
                <select id="aj_grat_step" class="select-control input-sm"><option value="auto" ${admJpg.graticuleStep === 'auto' ? 'selected' : ''}>格網間距自動</option><option value="0.05">0.05°</option><option value="0.1">0.10°</option><option value="0.2">0.20°</option></select>
              </div>
              <div class="form-group" style="margin-top:6px;"><label class="radio-label" style="font-size:12px;"><input type="checkbox" id="aj_show_title" ${admJpg.showTitle ? 'checked' : ''} /><span>顯示主標題</span></label><input id="aj_title" class="input-control input-sm" value="${esc(admJpg.title)}" /></div>
              <div class="form-row-2">
                <div class="form-group"><label class="form-label" style="font-size:11px;">標題字級 <span id="aj_ts_val">${admJpg.titleSize}</span></label><input type="range" id="aj_tsize" min="20" max="44" value="${admJpg.titleSize}" style="width:100%;" /></div>
                <div class="form-group"><label class="form-label" style="font-size:11px;">對齊</label><select id="aj_talign" class="select-control input-sm"><option value="center" ${admJpg.titleAlign === 'center' ? 'selected' : ''}>置中</option><option value="left" ${admJpg.titleAlign === 'left' ? 'selected' : ''}>靠左</option></select></div>
              </div>
              <div class="form-group"><label class="radio-label" style="font-size:12px;"><input type="checkbox" id="aj_show_sub" ${admJpg.showSubtitle ? 'checked' : ''} /><span>顯示副標題</span></label><input id="aj_sub" class="input-control input-sm" value="${esc(admJpg.subtitle)}" /></div>
            </div>

            <div class="jpg-fieldset">
              <h4>4. 圖例、指北針、比例尺與圖底註記</h4>
              <label class="radio-label" style="font-size:12px;"><input type="checkbox" id="aj_leg_on" ${admJpg.legendOn ? 'checked' : ''} /><span>顯示圖例盒</span></label>
              <div class="form-row-2">
                <input id="aj_leg_t" class="input-control input-sm" value="${esc(admJpg.legendTitle)}" placeholder="圖例標題" />
                <select id="aj_leg_p" class="select-control input-sm"><option value="bl" ${admJpg.legendPos === 'bl' ? 'selected' : ''}>左下</option><option value="br" ${admJpg.legendPos === 'br' ? 'selected' : ''}>右下</option><option value="tl" ${admJpg.legendPos === 'tl' ? 'selected' : ''}>左上</option><option value="tr" ${admJpg.legendPos === 'tr' ? 'selected' : ''}>右上</option></select>
              </div>
              <div class="form-row-2" style="margin-top:4px;">
                <input id="aj_leg_w" class="input-control input-sm" value="${esc(admJpg.legendWeightLabel)}" placeholder="權重說明" />
                <input id="aj_leg_pt" class="input-control input-sm" value="${esc(admJpg.legendPointLabel)}" placeholder="點位圖例" />
                <input id="aj_leg_low" class="input-control input-sm" value="${esc(admJpg.legendLowLabel)}" placeholder="低值標籤" />
                <input id="aj_leg_high" class="input-control input-sm" value="${esc(admJpg.legendHighLabel)}" placeholder="高值標籤" />
              </div>

              <label class="radio-label" style="font-size:12px;margin-top:6px;"><input type="checkbox" id="aj_north_on" ${admJpg.northOn ? 'checked' : ''} /><span>顯示指北針</span></label>
              <div class="form-row-3">
                <select id="aj_ns" class="select-control input-sm"><option value="compass" ${admJpg.northStyle === 'compass' ? 'selected' : ''}>羅盤</option><option value="arrow" ${admJpg.northStyle === 'arrow' ? 'selected' : ''}>雙色箭頭</option><option value="cross" ${admJpg.northStyle === 'cross' ? 'selected' : ''}>十字</option></select>
                <select id="aj_nsize" class="select-control input-sm"><option value="sm" ${admJpg.northSize === 'sm' ? 'selected' : ''}>小</option><option value="md" ${admJpg.northSize === 'md' ? 'selected' : ''}>中</option><option value="lg" ${admJpg.northSize === 'lg' ? 'selected' : ''}>大</option></select>
                <select id="aj_np" class="select-control input-sm"><option value="tr" ${admJpg.northPos === 'tr' ? 'selected' : ''}>右上</option><option value="tl" ${admJpg.northPos === 'tl' ? 'selected' : ''}>左上</option><option value="br" ${admJpg.northPos === 'br' ? 'selected' : ''}>右下</option><option value="bl" ${admJpg.northPos === 'bl' ? 'selected' : ''}>左下</option></select>
              </div>

              <label class="radio-label" style="font-size:12px;margin-top:6px;"><input type="checkbox" id="aj_scale_on" ${admJpg.scaleOn ? 'checked' : ''} /><span>顯示比例尺</span></label>
              <div class="form-row-3">
                <select id="aj_sstyle" class="select-control input-sm"><option value="bar" ${admJpg.scaleStyle === 'bar' ? 'selected' : ''}>黑白分段</option><option value="line" ${admJpg.scaleStyle === 'line' ? 'selected' : ''}>線狀</option></select>
                <select id="aj_sunit" class="select-control input-sm"><option value="auto" ${admJpg.scaleUnit === 'auto' ? 'selected' : ''}>自動單位</option><option value="km" ${admJpg.scaleUnit === 'km' ? 'selected' : ''}>公里 km</option><option value="m" ${admJpg.scaleUnit === 'm' ? 'selected' : ''}>公尺 m</option></select>
                <select id="aj_sp" class="select-control input-sm"><option value="br" ${admJpg.scalePos === 'br' ? 'selected' : ''}>右下</option><option value="bl" ${admJpg.scalePos === 'bl' ? 'selected' : ''}>左下</option><option value="tr" ${admJpg.scalePos === 'tr' ? 'selected' : ''}>右上</option><option value="tl" ${admJpg.scalePos === 'tl' ? 'selected' : ''}>左上</option></select>
              </div>

              <label class="radio-label" style="font-size:12px;margin-top:6px;"><input type="checkbox" id="aj_foot_on" ${admJpg.showFooter ? 'checked' : ''} /><span>顯示圖底資料來源與製圖註記</span></label>
              <div class="form-group"><input id="aj_fsrc" class="input-control input-sm" value="${esc(admJpg.footerSource)}" placeholder="資料來源" /></div>
              <div class="form-row-2"><input id="aj_fauth" class="input-control input-sm" value="${esc(admJpg.footerAuthor)}" placeholder="製圖作者／單位" /><input id="aj_fdate" class="input-control input-sm" value="${esc(admJpg.footerDate)}" placeholder="製圖日期 (UTC+8)" /></div>
            </div>
          </div>

          <div>
            <div id="adm_jpg_meta" style="font-size:12px;color:var(--basalt-500);font-family:var(--font-mono);margin-bottom:8px;">正在準備主題地圖預覽…</div>
            <div class="jpg-preview-stage">
              <canvas id="adm_jpg_canvas"></canvas>
            </div>
            <div style="margin-top:10px;display:flex;justify-content:flex-end;">
              <button type="button" id="btn_adm_dl_jpg" class="btn btn-dark">下載高解析度 JPG 主題地圖</button>
            </div>
            <div id="adm_jpg_fallback" style="margin-top:10px;text-align:center;"></div>
          </div>
        </div>
      </div>
    `;

    // 1–10 匯出功能綁定（嚴格使用 csvSafeCell 防止 CSV 公式注入）
    $('#ex_1_places_csv').addEventListener('click', () => {
      const headers = ['點位ID', '資料來源', '公開提供者', '標準地名', '所屬系統', '鄉市別', '地景類別', 'WGS84緯度', 'WGS84經度', 'TWD97_119_X', 'TWD97_119_Y', 'TWD97_121_X', 'TWD97_121_Y', '別名數', '慣用次數', '曾聞次數', '未聞次數', '累計填答總數', '景點說明'];
      const mode = (ProdStore.config && ProdStore.config.publicContributorDisplayMode) || 'user_choice';
      const rows = ProdStore.places.map((p) => {
        normalizePlaceCognition(p);
        const srcMeta = getPlaceSourceMeta(p);
        const pubContrib = srcMeta.isUserAdded ? (resolvePublicContributorName(p, mode) || '匿名提供') : '';
        const c = Coord.format(p.lat, p.lon);
        const pk = p.knowledge || { active: 0, passive: 0, unknown: 0 };
        return [p.id, srcMeta.adminBadge, pubContrib, p.name, p.system, p.township, p.category, c.wgsLat, c.wgsLon, c.a119[0].toFixed(2), c.a119[1].toFixed(2), c.b121[0].toFixed(2), c.b121[1].toFixed(2), (p.aliases || []).length, pk.active, pk.passive, pk.unknown, ProdStore.totalCount(p), p.intro || ''];
      });
      downloadBlob(`澎湖活地名_空間點位總表_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#ex_2_aliases_csv').addEventListener('click', () => {
      const headers = ['點位ID', '主要地名', '鄉市別', '別名或俗稱', '類型', '慣用次數', '曾聞次數', '未聞次數', '備註說明'];
      const rows = [];
      for (const p of ProdStore.places) {
        for (const a of p.aliases || []) {
          const ak = a.knowledge || { active: a.endorsements || 0, passive: 0, unknown: 0 };
          rows.push([p.id, p.name, p.township, a.name, a.kind || '別名', ak.active || 0, ak.passive || 0, ak.unknown || 0, a.note || '']);
        }
      }
      downloadBlob(`澎湖活地名_別名俗稱彙整_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#ex_3_geojson').addEventListener('click', () => {
      const mode = (ProdStore.config && ProdStore.config.publicContributorDisplayMode) || 'user_choice';
      const fc = {
        type: 'FeatureCollection',
        features: ProdStore.places.map((p) => {
          const srcMeta = getPlaceSourceMeta(p);
          return {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
            properties: {
              id: p.id,
              source: srcMeta.code,
              sourceLabel: srcMeta.adminBadge,
              contributor: srcMeta.isUserAdded ? (resolvePublicContributorName(p, mode) || '匿名提供') : '',
              name: p.name,
              township: p.township,
              system: p.system,
              category: p.category,
              totalResponses: ProdStore.totalCount(p),
              aliases: (p.aliases || []).map((a) => ({ name: a.name, kind: a.kind })),
              intro: p.intro || ''
            }
          };
        })
      };
      downloadBlob(`penghu_vgi_places_${todayUTC8()}.geojson`, JSON.stringify(fc, null, 2), 'application/geo+json;charset=utf-8');
    });

    $('#ex_4_cogn_csv').addEventListener('click', () => {
      const headers = ['紀錄ID', '填答時間_UTC8', '審核狀態', '目標點位ID', '對象類別', '填答名稱', '認知程度', '身分別', '常住地區', '熟悉度', '完訪確認備註'];
      const rows = ProdStore.subs
        .filter((s) => s.type === 'cognition')
        .map((s) => {
          const d = s.data || {};
          const pr = s.profile || s.respondent || {};
          return [s.id, formatTimeUTC8(s.createdAt), s.status, s.placeId || '', d.targetType || '', d.targetName || '', d.level || d.cognition || '', pr.role || '', pr.region || '', pr.familiarity || '', formatAdminRemark(s)];
        });
      downloadBlob(`澎湖活地名_逐名稱認知度明細_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#ex_5_subs_csv').addEventListener('click', () => {
      const headers = ['紀錄ID', '提交時間_UTC8', '項目類型', '審核狀態', '點位ID', '主內容', '細節與備註', '身分別', '階段ID', '是否完成最終送出', '管理者參考備註'];
      const rows = ProdStore.allActionSubs().map((s) => {
        const d = s.data || {};
        const pr = s.profile || s.respondent || {};
        return [s.id, formatTimeUTC8(s.createdAt), s.type, s.status, s.placeId || '', d.mainName || d.name || d.aliasName || d.targetName || '', d.note || d.desc || d.intro || d.level || d.cognition || '', pr.role || '', s.sessionId || '', s.finalConfirmed ? '是' : '否', formatAdminRemark(s)];
      });
      downloadBlob(`澎湖活地名_全體填答明細與審核狀態_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#ex_6_survey_csv').addEventListener('click', () => {
      const headers = ['問卷紀錄ID', '填寫時間_UTC8', '身分別', '年齡區間', '性別', '教育程度', '常住縣市', '日常語言', '熟悉度', '居住鄉市', '居住年資', '造訪次數', '研究機構', '研究領域', '其他說明'];
      const rows = ProdStore.surveySubs().map((s) => {
        const r = s.profile || s.respondent || {};
        return [s.id, formatTimeUTC8(s.updatedAt || s.createdAt), r.role || '', r.ageRange || '', r.gender || '', r.edu || '', r.region || '', r.lang || '', r.familiarity || '', r.township || '', r.yearsRange || '', r.visits || '', r.org || '', r.field || '', r.desc || ''];
      });
      downloadBlob(`澎湖活地名_填答者背景問卷_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#ex_7_checkout_csv').addEventListener('click', () => {
      const headers = ['確認ID', '確認送出時間_UTC8', '階段ID', '填答筆數', '新增點位數', '別名俗稱數', '田野備註數', '認知填答數', '身分別', '留存稱呼', '電子信箱Email', '意見與研究回饋'];
      const rows = ProdStore.checkoutSubs().map((c) => {
        const cd = c.data || c.checkoutMeta || c;
        const cp = c.profile || c.respondent || {};
        const b = cd.breakdown || c.breakdown || {};
        return [c.id, formatTimeUTC8(c.confirmedAt || c.createdAt), c.sessionId || '', cd.totalCount || 0, b.place || 0, b.alias || 0, b.note || 0, b.cognition || 0, cp.role || '', cd.contactName || '', cd.email || '', cd.opinion || ''];
      });
      downloadBlob(`澎湖活地名_最終確認與聯絡意見回饋_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#ex_8_html_report').addEventListener('click', () => {
      downloadBlob(`澎湖活地名_統計彙整報表_${todayUTC8()}.html`, buildSummaryHtmlReport(), 'text/html;charset=utf-8');
    });

    $('#ex_9_role_matrix_csv').addEventListener('click', () => {
      const headers = ['點位ID', '資料來源', '標準地名', '鄉市別', '澎湖居民', '來訪旅客', '學者', '其他身分', '總計'];
      const rows = ProdStore.places.map((p) => [p.id, getPlaceSourceMeta(p).adminBadge, p.name, p.township, placeWeight(p, 'resident'), placeWeight(p, 'tourist'), placeWeight(p, 'scholar'), placeWeight(p, 'other'), ProdStore.totalCount(p)]);
      downloadBlob(`澎湖活地名_身分別空間對照表_${todayUTC8()}.csv`, csvToLines(headers, rows), 'text/csv;charset=utf-8');
    });

    $('#btn_dl_backup_json').addEventListener('click', async () => {
      const payload = await ProdStore.downloadBackupJson();
      if (!payload) {
        showToast('無法取得研究資料庫備份，請先確認登入狀態。', 'warn');
        return;
      }
      const jsonText = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
      downloadBlob(`penghu_vgi_backup_${todayUTC8()}.json`, jsonText, 'application/json;charset=utf-8');
      showToast('已下載完整研究資料庫 JSON 備份', 'success');
    });

    // JPG 製圖工作台互動綁定
    const syncBoundInputs = (b) => {
      $('#aj_bw').value = Number(b[0]).toFixed(4);
      $('#aj_bs').value = Number(b[1]).toFixed(4);
      $('#aj_be').value = Number(b[2]).toFixed(4);
      $('#aj_bn').value = Number(b[3]).toFixed(4);
    };

    const syncZoomOptLabel = () => {
      const opt = $('#aj_tzoom')?.querySelector('option[value="sync_map"]');
      if (opt) opt.textContent = `同步左側預覽地圖層級（目前 Z${admJpg.mapZoom}）`;
    };

    const schedulePreview = () => {
      clearTimeout(exportJpgTimer);
      exportJpgTimer = setTimeout(refreshPreview, 180);
    };

    let previewSeq = 0;
    const refreshPreview = async () => {
      const seq = ++previewSeq;
      const metaEl = $('#adm_jpg_meta');
      if (metaEl) metaEl.textContent = '正在載入真實底圖圖磚並繪製主題地圖預覽…';
      const { canvas, meta } = await composeJpgMap({ ...admJpg, places: ProdStore.places, rolesMap: ProdStore.config.roles });
      if (seq !== previewSeq) return;
      const pv = $('#adm_jpg_canvas');
      if (!pv) return;
      pv.width = 1200;
      pv.height = Math.round((1200 * canvas.height) / canvas.width);
      pv.getContext('2d').drawImage(canvas, 0, 0, pv.width, pv.height);
      if (metaEl) {
        const b = admJpg.extent === 'custom' ? admJpg.customBounds : (REGION_PRESET_BOUNDS[admJpg.extent]?.bounds || admJpg.customBounds);
        const bmName = (mapEng.BASEMAP_META[meta?.basemap]?.shortLabel) || admJpg.basemap;
        const tileNote = meta && meta.failed > 0 ? ` ｜ 警告：${meta.failed}/${meta.total} 張圖磚載入失敗` : '';
        metaEl.textContent = `解析度：${canvas.width} × ${canvas.height} px ｜ 底圖：${bmName} Z${meta ? meta.zoom : '-'}（${meta ? meta.loaded : 0}/${meta ? meta.total : 0} 張圖磚）｜ 範圍：${b[0].toFixed(3)}°E–${b[2].toFixed(3)}°E, ${b[1].toFixed(3)}°N–${b[3].toFixed(3)}°N${tileNote}`;
      }
    };

    let suppressMoveSync = false;
    extentMapCtrl = createPenghuLeafletMap('export_extent_map', {
      center: [23.54, 119.53],
      zoom: 10,
      defaultBasemap: admJpg.basemap || 'nlsc_emap',
      showStudyBoundary: true
    });
    extentMap = extentMapCtrl.map;
    extentPointsLayer = L.layerGroup().addTo(extentMap);
    for (const p of ProdStore.places) {
      L.circleMarker([p.lat, p.lon], { radius: 3, color: '#1f2e55', fillColor: '#1f2e55', fillOpacity: 0.7, weight: 1 }).addTo(extentPointsLayer);
    }

    const initB = admJpg.extent === 'custom' ? admJpg.customBounds : (REGION_PRESET_BOUNDS[admJpg.extent]?.bounds || admJpg.customBounds);
    suppressMoveSync = true;
    extentMap.fitBounds([[initB[1], initB[0]], [initB[3], initB[2]]], { animate: false });
    admJpg.mapZoom = Math.round(extentMap.getZoom());
    syncZoomOptLabel();
    syncBoundInputs(initB);
    setTimeout(() => { suppressMoveSync = false; extentMap && extentMap.invalidateSize(); }, 180);

    const captureExtentFromMap = () => {
      if (!extentMap) return;
      const b = extentMap.getBounds();
      admJpg.extent = 'custom';
      admJpg.mapZoom = Math.round(extentMap.getZoom());
      syncZoomOptLabel();
      admJpg.customBounds = [Number(b.getWest().toFixed(5)), Number(b.getSouth().toFixed(5)), Number(b.getEast().toFixed(5)), Number(b.getNorth().toFixed(5))];
      $('#aj_extent').value = 'custom';
      syncBoundInputs(admJpg.customBounds);
      schedulePreview();
    };

    extentMap.on('moveend', () => { if (!suppressMoveSync) captureExtentFromMap(); });
    extentMap.on('zoomend', () => {
      if (extentMap) {
        admJpg.mapZoom = Math.round(extentMap.getZoom());
        syncZoomOptLabel();
      }
    });

    $('#btn_apply_extent_view').addEventListener('click', captureExtentFromMap);
    $('#aj_extent').addEventListener('change', (e) => {
      admJpg.extent = e.target.value;
      if (admJpg.extent !== 'custom' && REGION_PRESET_BOUNDS[admJpg.extent]) {
        const b = REGION_PRESET_BOUNDS[admJpg.extent].bounds.slice();
        admJpg.customBounds = b;
        syncBoundInputs(b);
        suppressMoveSync = true;
        extentMap.fitBounds([[b[1], b[0]], [b[3], b[2]]], { animate: false });
        admJpg.mapZoom = Math.round(extentMap.getZoom());
        syncZoomOptLabel();
        setTimeout(() => { suppressMoveSync = false; }, 120);
      }
      schedulePreview();
    });

    const onManualBound = () => {
      const w = parseFloat($('#aj_bw').value), s = parseFloat($('#aj_bs').value);
      const e = parseFloat($('#aj_be').value), n = parseFloat($('#aj_bn').value);
      if (isFinite(w) && isFinite(s) && isFinite(e) && isFinite(n) && e > w && n > s) {
        admJpg.extent = 'custom';
        admJpg.customBounds = [w, s, e, n];
        $('#aj_extent').value = 'custom';
        suppressMoveSync = true;
        extentMap.fitBounds([[s, w], [n, e]], { animate: false });
        admJpg.mapZoom = Math.round(extentMap.getZoom());
        syncZoomOptLabel();
        setTimeout(() => { suppressMoveSync = false; }, 120);
        schedulePreview();
      }
    };
    ['aj_bw', 'aj_bs', 'aj_be', 'aj_bn'].forEach((id) => { $('#' + id).addEventListener('change', onManualBound); });

    [
      ['aj_layer', 'layer'], ['aj_role', 'role'], ['aj_base', 'basemap'], ['aj_tzoom', 'tileZoomMode'],
      ['aj_show_labels', 'showLabels'], ['aj_show_study', 'showStudyBoundary'],
      ['aj_size', 'size'], ['aj_fstyle', 'frameStyle'], ['aj_fcolor', 'frameColor'],
      ['aj_grat_on', 'showGraticule'], ['aj_grat_step', 'graticuleStep'],
      ['aj_show_title', 'showTitle'], ['aj_title', 'title'], ['aj_talign', 'titleAlign'],
      ['aj_show_sub', 'showSubtitle'], ['aj_sub', 'subtitle'],
      ['aj_leg_on', 'legendOn'], ['aj_leg_t', 'legendTitle'], ['aj_leg_p', 'legendPos'],
      ['aj_leg_w', 'legendWeightLabel'], ['aj_leg_low', 'legendLowLabel'],
      ['aj_leg_high', 'legendHighLabel'], ['aj_leg_pt', 'legendPointLabel'],
      ['aj_north_on', 'northOn'], ['aj_ns', 'northStyle'], ['aj_nsize', 'northSize'], ['aj_np', 'northPos'],
      ['aj_scale_on', 'scaleOn'], ['aj_sstyle', 'scaleStyle'], ['aj_sunit', 'scaleUnit'], ['aj_sp', 'scalePos'],
      ['aj_foot_on', 'showFooter'], ['aj_fsrc', 'footerSource'], ['aj_fauth', 'footerAuthor'], ['aj_fdate', 'footerDate']
    ].forEach(([id, key]) => {
      const el = $('#' + id);
      if (!el) return;
      const h = () => {
        admJpg[key] = el.type === 'checkbox' ? el.checked : el.value;
        if (key === 'basemap' && extentMapCtrl) extentMapCtrl.setBasemap(admJpg.basemap);
        schedulePreview();
      };
      el.addEventListener('input', h);
      el.addEventListener('change', h);
    });

    $('#aj_heat_radius').addEventListener('input', (e) => { admJpg.heatRadius = Number(e.target.value); $('#aj_hr_val').textContent = `${admJpg.heatRadius} px`; schedulePreview(); });
    $('#aj_heat_opacity').addEventListener('input', (e) => { const v = Number(e.target.value); admJpg.heatOpacity = v / 100; $('#aj_ho_val').textContent = `${v}%`; schedulePreview(); });
    $('#aj_fwidth').addEventListener('input', (e) => { admJpg.frameWidth = Number(e.target.value); $('#aj_fw_val').textContent = String(admJpg.frameWidth); schedulePreview(); });
    $('#aj_margin').addEventListener('input', (e) => { admJpg.marginPx = Number(e.target.value); $('#aj_mg_val').textContent = String(admJpg.marginPx); schedulePreview(); });
    $('#aj_tsize').addEventListener('input', (e) => { admJpg.titleSize = Number(e.target.value); $('#aj_ts_val').textContent = String(admJpg.titleSize); schedulePreview(); });

    const triggerDownload = async () => {
      const btn = $('#btn_adm_dl_jpg');
      const btnTop = $('#btn_adm_dl_jpg_top');
      if (btn) { btn.disabled = true; btn.textContent = '載入圖磚與產製 JPG 中…'; }
      if (btnTop) { btnTop.disabled = true; btnTop.textContent = '載入圖磚與產製 JPG 中…'; }
      try {
        const { canvas, meta } = await composeJpgMap({ ...admJpg, places: ProdStore.places, rolesMap: ProdStore.config.roles });
        const url = canvas.toDataURL('image/jpeg', 0.95);
        const bin = atob(url.split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const fn = `${(admJpg.title || '澎湖地名填答頻次熱點圖').replace(/[\\/:*?"<>|]/g, '_')}.jpg`;
        downloadBlob(fn, new Blob([bytes], { type: 'image/jpeg' }));
        $('#adm_jpg_fallback').innerHTML = `<div style="font-size:12px;color:var(--status-approved-fg);margin-bottom:4px;">已產製 <strong>${esc(fn)}</strong>（真實底圖 Z${meta ? meta.zoom : '-'}）</div><img src="${url}" alt="${esc(fn)}" style="max-height:160px;border:1px solid var(--basalt-300);margin:0 auto;" />`;
        showToast(`已下載高解析度 JPG 主題地圖`, 'success');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '下載高解析度 JPG 主題地圖'; }
        if (btnTop) { btnTop.disabled = false; btnTop.textContent = '下載高解析度 JPG 主題地圖'; }
      }
    };

    $('#btn_adm_dl_jpg').addEventListener('click', triggerDownload);
    $('#btn_adm_dl_jpg_top').addEventListener('click', triggerDownload);

    refreshPreview();
  }

  /* ---------- 分頁 5：CMS 文案與調查參數設定 ---------- */
  function renderCmsPane() {
    const cfg = JSON.parse(JSON.stringify(ProdStore.config || DEFAULT_SITE_CONFIG));
    const wrap = $('#cms_wrap');
    if (!wrap) return;

    const draw = () => {
      wrap.innerHTML = `
        <div class="adm-card" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
          <div>
            <h2 style="margin:0;font-size:16.5px;">系統文案與調查參數設定（CMS）</h2>
            <p style="margin:3px 0 0;font-size:12.5px;color:var(--basalt-500);">研究者可自訂公開前台標題、研究倫理聲明聯絡資訊、問卷導語、按鈕與逐步導覽步驟。</p>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" id="btn_cms_reset" class="btn btn-secondary btn-sm">還原預設學術文案</button>
            <button type="button" id="btn_cms_save" class="btn btn-dark btn-sm">儲存系統文案設定</button>
          </div>
        </div>

        <div class="adm-card">
          <h3 style="margin:0 0 12px;font-size:15px;">一、網站標題、研究單位與聯絡信箱（用於隱私權聲明顯示）</h3>
          <div class="form-row-2">
            <div class="form-group"><label class="form-label">系統主標題</label><input id="cm_title" class="input-control" value="${esc(cfg.siteTitle)}" /></div>
            <div class="form-group"><label class="form-label">系統副標題</label><input id="cm_sub" class="input-control" value="${esc(cfg.siteSubtitle)}" /></div>
          </div>
          <div class="form-row-2">
            <div class="form-group"><label class="form-label">研究主持單位</label><input id="cm_unit" class="input-control" value="${esc(cfg.researchUnit || '')}" /></div>
            <div class="form-group"><label class="form-label">研究團隊聯繫電子信箱</label><input id="cm_email" class="input-control" value="${esc(cfg.contactEmail || '')}" placeholder="team@example.edu.tw" /></div>
          </div>
          <div class="form-group"><label class="form-label">地圖頂部操作說明橫幅</label><input id="cm_notice" class="input-control" value="${esc(cfg.noticeBannerText || '')}" /></div>
          <label class="radio-label" style="margin-bottom:6px;font-weight:700;"><input type="checkbox" id="cm_ann_on" ${cfg.announcementOn ? 'checked' : ''} /><span>啟用額外研究公告橫幅</span></label>
          <div class="form-group"><label class="form-label">研究公告內容</label><input id="cm_ann_txt" class="input-control" value="${esc(cfg.announcementText || '')}" /></div>
          <div class="form-row-3">
            <div class="form-group"><label class="form-label">面板主引導標題</label><input id="cm_hero" class="input-control input-sm" value="${esc(cfg.heroLeadText || '')}" /></div>
            <div class="form-group"><label class="form-label">新增點位按鈕文字</label><input id="cm_add_btn" class="input-control input-sm" value="${esc(cfg.addBtnLabel || '')}" /></div>
            <div class="form-group"><label class="form-label">搜尋框提示文字</label><input id="cm_search_ph" class="input-control input-sm" value="${esc(cfg.searchPlaceholder || '')}" /></div>
          </div>
        </div>

        <div class="adm-card">
          <h3 style="margin:0 0 12px;font-size:15px;">二、填答者身分別、點位署名隱私模式與知情同意／感謝頁設定</h3>
          <div class="form-group">
            <label for="cm_contrib_mode" class="form-label">公開地圖使用者新增點位「提供者署名」全站控制模式</label>
            <select id="cm_contrib_mode" class="select-control">
              <option value="user_choice" ${(cfg.publicContributorDisplayMode || 'user_choice') === 'user_choice' ? 'selected' : ''}>依各使用者新增點位時之個別設定（預設）</option>
              <option value="all_named" ${cfg.publicContributorDisplayMode === 'all_named' ? 'selected' : ''}>強制全部具名顯示（所有帳號提供點位皆顯示使用者名稱）</option>
              <option value="all_anonymous" ${cfg.publicContributorDisplayMode === 'all_anonymous' ? 'selected' : ''}>強制全部匿名顯示（公開地圖隱藏所有提供者名稱）</option>
            </select>
            <div style="font-size:12px;color:var(--basalt-500);margin-top:4px;">說明：儲存後將即時同步更新所有已核准群眾新增點位於公開地圖的顯示署名（不影響後台原始帳號紀錄）。</div>
          </div>
          <div class="form-row-2">
            <div class="form-group"><label class="form-label">身分提示列文字</label><input id="cm_id_prompt" class="input-control input-sm" value="${esc(cfg.identityBarPrompt || '')}" /></div>
            <div class="form-group"><label class="form-label">開啟問卷按鈕文字</label><input id="cm_id_btn" class="input-control input-sm" value="${esc(cfg.identityBtnLabel || '')}" /></div>
          </div>
          <div class="form-group"><label class="form-label">問卷前言</label><textarea id="cm_sv_intro" class="textarea-control" rows="2">${esc(cfg.surveyIntroText || '')}</textarea></div>
          <div class="form-group"><label class="form-label">研究倫理知情同意條款</label><textarea id="cm_sv_consent" class="textarea-control" rows="2">${esc(cfg.surveyConsentText || '')}</textarea></div>
          <div class="form-row-2">
            <div class="form-group"><label class="form-label">統一確認送出按鈕</label><input id="cm_finish_btn" class="input-control input-sm" value="${esc(cfg.finishBtnLabel || '')}" /></div>
            <div class="form-group"><label class="form-label">感謝頁主標題</label><input id="cm_ty_title" class="input-control input-sm" value="${esc(cfg.thankYouTitle || '')}" /></div>
          </div>
          <div class="form-group"><label class="form-label">最終確認視窗審核與隔離說明</label><textarea id="cm_final_notice" class="textarea-control" rows="2">${esc(cfg.finalSubmitNoticeText || '')}</textarea></div>
          <div class="form-group"><label class="form-label">感謝資訊內容說明</label><textarea id="cm_ty_body" class="textarea-control" rows="2">${esc(cfg.thankYouBody || '')}</textarea></div>
          <div class="form-group"><label class="form-label">回饋選填提示</label><input id="cm_fb_prompt" class="input-control input-sm" value="${esc(cfg.feedbackPromptText || '')}" /></div>
        </div>

        <div class="adm-card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
            <h3 style="margin:0;font-size:15px;">三、前台逐步操作導覽設定（共 ${(cfg.tourSteps || []).length} 步）</h3>
            <label class="radio-label" style="font-weight:700;"><input type="checkbox" id="cm_auto_tour" ${cfg.autoShowTour !== false ? 'checked' : ''} /><span>初次訪問自動顯示逐步導覽</span></label>
          </div>
          ${(cfg.tourSteps || [])
            .map((st, i) => `
              <div style="padding:10px 12px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:6px;margin-bottom:8px;">
                <div class="form-group" style="margin-bottom:6px;"><label class="form-label" style="font-size:12px;">${esc(st.stepLabel || `步驟 ${i + 1}`)} 標題</label><input class="input-control input-sm" data-tour-title="${i}" value="${esc(st.title)}" /></div>
                <div class="form-group" style="margin-bottom:0;"><label class="form-label" style="font-size:12px;">說明內容</label><textarea class="textarea-control" rows="2" data-tour-body="${i}">${esc(st.body)}</textarea></div>
              </div>
            `)
            .join('')}
        </div>
      `;

      $('#btn_cms_save').addEventListener('click', async () => {
        cfg.siteTitle = $('#cm_title').value.trim();
        cfg.siteSubtitle = $('#cm_sub').value.trim();
        cfg.researchUnit = $('#cm_unit').value.trim();
        cfg.contactEmail = $('#cm_email').value.trim();
        cfg.noticeBannerText = $('#cm_notice').value.trim();
        cfg.announcementOn = $('#cm_ann_on').checked;
        cfg.announcementText = $('#cm_ann_txt').value.trim();
        cfg.heroLeadText = $('#cm_hero').value.trim();
        cfg.addBtnLabel = $('#cm_add_btn').value.trim();
        cfg.searchPlaceholder = $('#cm_search_ph').value.trim();
        cfg.publicContributorDisplayMode = ($('#cm_contrib_mode')?.value || 'user_choice');
        cfg.identityBarPrompt = $('#cm_id_prompt').value.trim();
        cfg.identityBtnLabel = $('#cm_id_btn').value.trim();
        cfg.surveyIntroText = $('#cm_sv_intro').value.trim();
        cfg.surveyConsentText = $('#cm_sv_consent').value.trim();
        cfg.finishBtnLabel = $('#cm_finish_btn').value.trim();
        cfg.thankYouTitle = $('#cm_ty_title').value.trim();
        cfg.finalSubmitNoticeText = $('#cm_final_notice').value.trim();
        cfg.thankYouBody = $('#cm_ty_body').value.trim();
        cfg.feedbackPromptText = $('#cm_fb_prompt').value.trim();
        cfg.autoShowTour = $('#cm_auto_tour').checked;
        $$('[data-tour-title]', wrap).forEach((el) => { cfg.tourSteps[Number(el.dataset.tourTitle)].title = el.value.trim(); });
        $$('[data-tour-body]', wrap).forEach((el) => { cfg.tourSteps[Number(el.dataset.tourBody)].body = el.value.trim(); });
        await ProdStore.saveSiteConfig(cfg);
        renderSpotList();
        showToast('已儲存系統文案與調查參數並同步前台', 'success');
      });

      $('#btn_cms_reset').addEventListener('click', async () => {
        if (!confirm('確定還原全部文案為正式版 V1.0 預設值？')) return;
        await ProdStore.resetSiteConfig();
        renderCmsPane();
        showToast('已還原預設學術文案');
      });
    };

    draw();
  }

  /* ---------- 分頁 6：資安防護、連線狀態與管理稽核日誌 ---------- */
  function renderSecurityPane() {
    const wrap = $('#security_wrap');
    if (!wrap) return;

    const isHttps = typeof location !== 'undefined' && location.protocol === 'https:';
    const isSupa = ProdStore.backendMode === 'supabase';
    const info = ProdStore.securityInfo || {};
    const logs = ProdStore.auditLogs || [];

    wrap.innerHTML = `
      <div class="adm-card" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <h2 style="margin:0;font-size:17px;">資安防護、連線狀態與稽核追蹤看板</h2>
          <p style="margin:3px 0 0;font-size:12.5px;color:var(--basalt-500);">即時檢核認證機制、隱私資料隔離、HTTPS 傳輸安全性與管理者權杖撤銷控制。</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${isSupa && ProdStore.places.length === 0 ? '<button type="button" id="btn_sync_supabase_seed" class="btn btn-dark btn-sm">初始化匯入 139 處澎管處景點</button>' : ''}
          <button type="button" id="btn_adm_revoke_all" class="btn btn-danger-outline btn-sm">登出並撤銷全部管理權杖</button>
        </div>
      </div>

      <div class="adm-card">
        <div class="sec-status-grid">
          <div class="sec-status-card">
            <div style="font-size:12px;color:var(--basalt-500);">後端資料庫模式</div>
            <div style="font-size:15px;font-weight:800;color:var(--navy-900);margin-top:3px;">${isSupa ? 'Supabase PostgreSQL (嚴格 RLS)' : 'Node 22 API + SQLite WAL'}</div>
          </div>
          <div class="sec-status-card">
            <div style="font-size:12px;color:var(--basalt-500);">當前登入管理員／權杖有效期</div>
            <div style="font-size:13.5px;font-weight:700;color:var(--navy-900);margin-top:3px;">${esc(ProdStore.adminUser || 'admin')}</div>
            <div style="font-size:11.5px;color:var(--basalt-500);font-family:var(--font-mono);margin-top:2px;">到期：${esc(formatTimeUTC8(ProdStore.adminExpiresAt || ''))}</div>
          </div>
          <div class="sec-status-card">
            <div style="font-size:12px;color:var(--basalt-500);">傳輸安全協定 (TLS)</div>
            <div style="font-size:14px;font-weight:700;margin-top:3px;color:${isHttps ? 'var(--status-approved-fg)' : 'var(--status-pending-fg)'};">
              ${isHttps ? '已啟用 HTTPS 加密傳輸' : '本地開發 HTTP（正式網域部署請確認 HTTPS）'}
            </div>
          </div>
          <div class="sec-status-card">
            <div style="font-size:12px;color:var(--basalt-500);">核心安全防護指標</div>
            <div style="font-size:12.5px;color:var(--basalt-700);margin-top:4px;line-height:1.55;">
              • 嚴格 CSP (<code>script-src 'self'</code>)<br />
              • 公開圖台 PII 個資完全剝離隔離<br />
              • IP HMAC 單向雜湊頻率限制與暴力鎖定<br />
              • CSV 匯出公式注入中和 (<code>csvSafeCell</code>)<br />
              • CORS 允許來源限制：${esc(info.corsRestricted === false ? '未限制（建議生產環境設定 CORS_ALLOWED_ORIGINS）' : '已鎖定允許來源')}
            </div>
          </div>
        </div>
      </div>

      <div class="adm-card">
        <h3 style="margin:0 0 10px;font-size:15px;">最近管理者操作稽核日誌（UTC+8）</h3>
        ${
          logs.length
            ? logs
                .slice(0, 60)
                .map((lg) => `
                  <div class="sec-audit-row">
                    <span class="badge badge-alias">${esc(lg.action || '')}</span>
                    <strong>${esc(lg.actor || '')}</strong>
                    <span style="flex:1;">${esc(lg.summary || '')}</span>
                    <span style="font-family:var(--font-mono);color:var(--basalt-500);font-size:11.5px;">${esc(formatTimeUTC8(lg.created_at || lg.createdAt || ''))}</span>
                  </div>
                `)
                .join('')
            : '<div style="font-size:12.5px;color:var(--basalt-500);">尚無近端系統稽核紀錄，執行核准、匯入、點位修改或文案更新時將自動記載於此。</div>'
        }
      </div>
    `;

    $('#btn_adm_revoke_all').addEventListener('click', async () => {
      await ProdStore.logoutAdmin(true);
      showToast('已撤銷所有有效管理權杖並登出');
      showLoginGate();
    });

    if ($('#btn_sync_supabase_seed')) {
      $('#btn_sync_supabase_seed').addEventListener('click', async () => {
        const seeds = ProdStore.buildCleanSeedPlaces();
        const res = await ProdStore.batchImportPlaces(seeds, 'append');
        updateHeaderBadges();
        renderSecurityPane();
        showToast(`已成功同步匯入 ${(res && res.added) || seeds.length} 處乾淨澎管處景點`, 'success');
      });
    }
  }

  /* ---------- 初始化與事件繫結 ---------- */
  function wireAdminEvents() {
    $('#adm_login_form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const user = ($('#adm_user').value || '').trim();
      const pass = $('#adm_pass').value || '';
      const errEl = $('#login_err');
      const btn = $('#btn_adm_login');
      errEl.textContent = '';

      if (!user || !pass) {
        errEl.textContent = '請完整輸入管理者帳號與密碼。';
        return;
      }
      btn.disabled = true;
      btn.textContent = '驗證中…';
      try {
        const res = await ProdStore.loginAdmin(user, pass);
        if (!res || !res.ok) {
          errEl.textContent = (res && res.error) || '身分驗證失敗，請確認帳號密碼或權限設定。';
          return;
        }
        $('#adm_pass').value = '';
        await enterAdminConsole();
      } finally {
        btn.disabled = false;
        btn.textContent = '驗證並進入控制台';
      }
    });

    $('#btn_adm_logout').addEventListener('click', async () => {
      await ProdStore.logoutAdmin(false);
      showLoginGate();
    });

    $$('.adm-tab-btn').forEach((b) => {
      b.addEventListener('click', () => {
        if (!ProdStore.isAdminAuthenticated()) return;
        switchTab(b.dataset.tab);
      });
    });

    $('#btn_mob_map').addEventListener('click', () => {
      $('#pane_map').classList.add('mob-map');
      $('#pane_map').classList.remove('mob-list');
      if (admMap) setTimeout(() => admMap.invalidateSize(), 100);
    });
    $('#btn_mob_list').addEventListener('click', () => {
      $('#pane_map').classList.add('mob-list');
      $('#pane_map').classList.remove('mob-map');
    });

    $('#adm_basemap_thumb').addEventListener('click', () => {
      $('#adm_basemap_menu').classList.toggle('open');
    });
    $$('[data-adm-base]').forEach((b) => {
      b.addEventListener('click', () => {
        admBasemap = b.dataset.admBase;
        if (admMapCtrl) admMapCtrl.setBasemap(admBasemap);
        renderAdminBasemapThumb();
        $('#adm_basemap_menu').classList.remove('open');
      });
    });

    $('#adm_spot_search').addEventListener('input', renderAdminMapAndList);
    $('#btn_adm_add_spot').addEventListener('click', () => openEditSpotModal(null, true));

    $('#btn_undo_drag').addEventListener('click', async () => {
      const prev = undoStack.pop();
      if (!prev) return;
      await ProdStore.updatePlace(prev.id, { lat: prev.lat, lon: prev.lon });
      renderAdminMapAndList();
      showToast(`已復原「${prev.name}」先前的座標位置`);
    });

    $$('[data-close-modal]').forEach((b) => {
      b.addEventListener('click', () => {
        const bd = b.closest('.modal-backdrop');
        if (bd) bd.classList.remove('open');
      });
    });

    ProdStore.subscribe((info) => {
      if (info && info.kind === 'auth_expired') {
        showToast('管理登入權杖已逾時或遭撤銷，請重新驗證登入。', 'warn');
        showLoginGate();
        return;
      }
      if (!ProdStore.isAdminAuthenticated()) return;
      updateHeaderBadges();
      if (activeTab === 'queue') renderQueuePane();
      else if (activeTab === 'map') renderAdminMapAndList();
      else if (activeTab === 'security') renderSecurityPane();
    });
  }

  async function boot() {
    wireAdminEvents();
    await ProdStore.initAdmin();
    refreshLoginGateModeUI();

    if (ProdStore.isAdminAuthenticated()) {
      await enterAdminConsole();
    } else {
      showLoginGate();
    }
  }

  root.PenghuAdminApp = { boot, switchTab };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { boot(); });
    } else {
      boot();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
