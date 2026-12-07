/* ==========================================================================
   澎湖活地名 VGI 調查系統 — 正式上線版前台控制器 (V1.0)
   嚴格遵循「前台填入、研究管理端彙整檢核」資料隔離架構與 CSP 外部腳本規範
   ========================================================================== */
(function (root) {
  'use strict';

  const core = root.PenghuCore;
  const mapEng = root.PenghuMap;
  const L = root.L;

  const {
    Coord,
    COGNITION_LEVELS,
    FAMILIARITY_LABELS,
    DEFAULT_ROLES,
    AGE_RANGES,
    CATEGORIES,
    SYSTEMS,
    TOWNSHIPS,
    PENGHU_TOWNSHIP_VIEWS,
    DEFAULT_SITE_CONFIG,
    parseParentheticalAliases,
    normalizePlaceCognition,
    ProdStore,
    uid
  } = core;

  const PENGHU_FULL_LATLNG_BOUNDS = [[23.17, 119.30], [23.80, 119.72]];

  const $ = (s, sc) => (sc || document).querySelector(s);
  const $$ = (s, sc) => Array.from((sc || document).querySelectorAll(s));
  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const clientSessionId = uid('sess');

  let sessionProfile = null;
  let sessionConfirmed = false;
  let pendingActionAfterIdentity = null;
  let finishThankYouActive = false;

  const state = {
    panelView: 'home', // 'home' | 'detail' | 'placing' | 'add_place'
    selectedPlaceId: null,
    basemap: 'nlsc_emap',
    vizMode: 'points', // 'points' | 'heat' | 'both'
    heatRole: 'all',
    heatRadius: 30,
    activeTownship: 'all',
    searchQuery: '',
    roleFilter: 'all',
    draftCoord: null,
    showManualCoords: false,
    myCognitionVotes: {}, // { `${placeId}:main` or `${placeId}:al:${targetId}`: { subId, level } }
    mySessionSubIds: [],
    mySessionSubsMap: new Map(),
    mySessionPlaceIds: new Set(),
    sessionCheckedOut: false,
    localDraftPlaces: []
  };

  let mapCtrl = null;
  let map = null;
  let clusterGroup = null;
  let heatLayer = null;
  let placingMarker = null;
  const markerById = new Map();

  let tourIndex = 0;

  /* ---------- 工具函式 ---------- */
  function showToast(msg, tone) {
    const stack = $('#toast_stack');
    if (!stack) return;
    const div = document.createElement('div');
    div.className = `toast-msg ${tone === 'success' ? 'toast-success' : tone === 'warn' ? 'toast-warn' : ''}`;
    div.textContent = msg;
    stack.appendChild(div);
    setTimeout(() => {
      if (div.parentNode) div.parentNode.removeChild(div);
    }, 3600);
  }

  function getHpValue() {
    const hpEl = $('#hp_website');
    return hpEl ? String(hpEl.value || '').trim() : '';
  }

  function checkHoneypotTriggered() {
    if (getHpValue()) {
      showToast('表單驗證未通過，請重新整理頁面後再試。', 'warn');
      return true;
    }
    return false;
  }

  function getRolesMap() {
    return (ProdStore.config && ProdStore.config.roles) || DEFAULT_ROLES;
  }

  function roleBadge(rKey) {
    const roles = getRolesMap();
    const meta = roles[rKey] || DEFAULT_ROLES[rKey];
    const lbl = meta ? (meta.shortLabel || meta.label || rKey) : (rKey || '填答者');
    const cls = rKey === 'resident' ? 'badge-role-resident'
      : rKey === 'tourist' ? 'badge-role-tourist'
      : rKey === 'scholar' ? 'badge-role-scholar'
      : 'badge-role-other';
    return `<span class="badge ${cls}">${esc(lbl)}</span>`;
  }

  function getDisplayPlaces() {
    const mapPlaces = new Map();
    for (const p of ProdStore.places || []) {
      mapPlaces.set(p.id, p);
    }
    for (const dp of state.localDraftPlaces) {
      if (!mapPlaces.has(dp.id)) {
        mapPlaces.set(dp.id, dp);
      }
    }
    return Array.from(mapPlaces.values());
  }

  function findDisplayPlace(placeId) {
    return getDisplayPlaces().find((p) => p.id === placeId) || null;
  }

  function getBoundsFilteredPlaces() {
    const all = getDisplayPlaces();
    if (!map || typeof map.getBounds !== 'function') return all;
    const b = map.getBounds();
    if (!b || typeof b.contains !== 'function') return all;
    return all.filter((p) => isFinite(p.lat) && isFinite(p.lon) && b.contains([p.lat, p.lon]));
  }

  function placeWeightForRole(p, role) {
    if (mapEng && typeof mapEng.placeWeight === 'function') {
      return mapEng.placeWeight(p, role);
    }
    if (!role || role === 'all') return ProdStore.totalCount(p);
    return Number((p.counts && p.counts[role]) || 0);
  }

  /* ---------- 連線與文案同步 ---------- */
  function updateConnectionIndicator() {
    const pill = $('#conn_status_pill');
    const warn = $('#conn_warn_banner');
    const warnTxt = $('#conn_warn_text');
    const mode = ProdStore.backendMode || 'unconfigured';
    const st = ProdStore.connectionState || 'offline';

    if (pill) {
      pill.className = 'conn-pill';
      if (mode === 'unconfigured') {
        pill.classList.add('is-offline');
        pill.textContent = '尚未設定後端連線';
      } else if (st === 'connected') {
        pill.classList.add('is-online');
        pill.textContent = mode === 'supabase' ? 'Supabase 即時連線中' : '正式資料庫連線中';
      } else if (st === 'retrying') {
        pill.classList.add('is-retrying');
        pill.textContent = '離線暫存重試中';
      } else {
        pill.classList.add('is-offline');
        pill.textContent = '離線／待連線重送';
      }
    }

    if (warn && warnTxt) {
      if (mode === 'unconfigured') {
        warn.classList.remove('hidden');
        warnTxt.textContent = '提醒：本靜態網站尚未設定後端資料庫連線資訊（prod-config.js），目前無法儲存新填答資料，請系統管理員於 GitHub Actions Variables 完成設定。';
      } else if (st === 'offline' || st === 'retrying') {
        warn.classList.remove('hidden');
        warnTxt.textContent = '連線暫時不穩：尚未送達的填答紀錄將自動排入重送佇列，請保持頁面開啟或稍後再次點選確認送出。';
      } else {
        warn.classList.add('hidden');
      }
    }
  }

  function applyConfigTexts() {
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    if ($('#ui_site_title')) $('#ui_site_title').textContent = cfg.siteTitle || DEFAULT_SITE_CONFIG.siteTitle;
    if ($('#ui_site_subtitle')) $('#ui_site_subtitle').textContent = cfg.siteSubtitle || DEFAULT_SITE_CONFIG.siteSubtitle;
    if ($('#notice_banner_text')) $('#notice_banner_text').textContent = cfg.noticeBannerText || DEFAULT_SITE_CONFIG.noticeBannerText;
    if ($('#map_search_input')) $('#map_search_input').placeholder = cfg.searchPlaceholder || DEFAULT_SITE_CONFIG.searchPlaceholder;
    if ($('#btn_open_tour')) $('#btn_open_tour').textContent = cfg.helpBtnLabel || DEFAULT_SITE_CONFIG.helpBtnLabel;
    if ($('#btn_finish_session')) $('#btn_finish_session').textContent = cfg.finishBtnLabel || DEFAULT_SITE_CONFIG.finishBtnLabel;
    if ($('#ui_survey_intro')) $('#ui_survey_intro').textContent = cfg.surveyIntroText || DEFAULT_SITE_CONFIG.surveyIntroText;
    if ($('#ui_survey_consent')) $('#ui_survey_consent').textContent = cfg.surveyConsentText || DEFAULT_SITE_CONFIG.surveyConsentText;

    const ann = $('#announce_banner');
    if (ann) {
      if (cfg.announcementOn && cfg.announcementText) {
        ann.style.display = 'block';
        ann.textContent = cfg.announcementText;
      } else {
        ann.style.display = 'none';
      }
    }
    updateIdentityBar();
  }

  function updateIdentityBar() {
    const bar = $('#identity_status_bar');
    if (!bar) return;
    if (sessionConfirmed && sessionProfile) {
      bar.style.display = 'none';
      return;
    }
    bar.style.display = 'flex';
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    const txt = $('#identity_status_text');
    const btn = $('#btn_open_identity');
    if (txt) txt.textContent = cfg.identityBarPrompt || DEFAULT_SITE_CONFIG.identityBarPrompt;
    if (btn) btn.textContent = cfg.identityBtnLabel || DEFAULT_SITE_CONFIG.identityBtnLabel;
  }

  function updateSessionSubmitBar() {
    const bar = $('#session_submit_bar');
    const titleEl = $('#session_submit_title');
    const subEl = $('#session_submit_sub');
    const btnEl = $('#btn_finish_session');
    if (!bar || !titleEl || !subEl || !btnEl) return;

    const cnt = state.mySessionSubIds.length;
    if (state.sessionCheckedOut) {
      bar.classList.add('is-confirmed');
      titleEl.textContent = `已完成送出確認（共 ${cnt} 筆填答與變更）`;
      subEl.textContent = '已記錄完訪備註；您仍可繼續探索或補充地名後再次送出';
      btnEl.textContent = '檢視／補充送出';
    } else if (cnt > 0) {
      bar.classList.remove('is-confirmed');
      titleEl.textContent = `本次累計已填入 ${cnt} 筆資料與變更`;
      subEl.textContent = '請點右側按鈕檢視變更明細並完成最終送出確認';
      btnEl.textContent = (ProdStore.config && ProdStore.config.finishBtnLabel) || '確認送出本次填答';
    } else {
      bar.classList.remove('is-confirmed');
      titleEl.textContent = '本次填答：尚未進行填答';
      subEl.textContent = '點選地圖點位或新增景點後，於此點選確認送出';
      btnEl.textContent = (ProdStore.config && ProdStore.config.finishBtnLabel) || '確認送出本次填答';
    }
  }

  /* ---------- 地圖圖台、群聚與熱點繪製 ---------- */
  function initMap() {
    if (!L || !mapEng || typeof mapEng.createPenghuLeafletMap !== 'function') return;
    mapCtrl = mapEng.createPenghuLeafletMap('mapa', {
      center: [23.565, 119.575],
      zoom: 11,
      defaultBasemap: 'nlsc_emap',
      showStudyBoundary: true
    });
    map = mapCtrl.map;

    clusterGroup = L.markerClusterGroup({
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
      maxClusterRadius: 42,
      iconCreateFunction(cluster) {
        const cnt = cluster.getChildCount();
        const sz = cnt >= 40 ? 44 : cnt >= 15 ? 38 : 34;
        return L.divIcon({
          html: `<div class="zj-cluster-outer"><div class="zj-cluster-inner">${cnt}</div></div>`,
          className: 'zj-cluster-wrap',
          iconSize: [sz, sz]
        });
      }
    });
    map.addLayer(clusterGroup);

    map.on('mousemove', (e) => {
      updateCoordLiveBar(e.latlng.lat, e.latlng.lng);
    });

    map.on('click', (e) => {
      if (state.panelView === 'placing' || state.panelView === 'add_place') {
        setDraftCoord(e.latlng.lat, e.latlng.lng, true);
      }
    });

    map.on('moveend', () => {
      if (state.panelView === 'home') {
        updateHomeDirectoryListOnly();
      }
    });

    renderTownshipBar();
    renderBasemapThumb();
    renderHeatRolePills();
    refreshMapLayers();
    updateCoordLiveBar(23.565, 119.575);
  }

  function updateCoordLiveBar(lat, lon) {
    const el = $('#coord_live_bar');
    if (!el || !Coord) return;
    const c = Coord.format(lat, lon);
    el.textContent = `WGS84: ${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)} ｜ TWD97(TM2 澎湖119°): ${Math.round(c.a119[0])}, ${Math.round(c.a119[1])}`;
  }

  function renderTownshipBar() {
    const bar = $('#township_jump_bar');
    if (!bar) return;
    bar.innerHTML = (PENGHU_TOWNSHIP_VIEWS || [])
      .map(
        (t) => `<button type="button" class="township-chip ${state.activeTownship === t.id ? 'active' : ''}" data-tid="${esc(t.id)}">${esc(t.name)}</button>`
      )
      .join('');
    $$('.township-chip', bar).forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTownship = btn.dataset.tid;
        if (map) {
          if (state.activeTownship === 'all') {
            map.flyToBounds(PENGHU_FULL_LATLNG_BOUNDS, { padding: [16, 16], duration: 0.6 });
          } else {
            const target = PENGHU_TOWNSHIP_VIEWS.find((x) => x.id === state.activeTownship);
            if (target) map.flyTo(target.center, target.zoom, { duration: 0.6 });
          }
        }
        renderTownshipBar();
        if (state.panelView === 'home') updateHomeDirectoryListOnly();
      });
    });
  }

  function renderBasemapThumb() {
    const pv = $('#basemap_thumb_preview');
    const lbl = $('#basemap_thumb_label');
    if (pv && lbl) {
      pv.classList.toggle('is-street-preview', state.basemap === 'osm_muted' || state.basemap === 'nlsc_emap');
      const meta = mapEng.BASEMAP_META && mapEng.BASEMAP_META[state.basemap];
      lbl.textContent = meta ? meta.shortLabel : '通用電子圖';
    }
    $$('#basemap_menu .basemap-option').forEach((b) => {
      b.classList.toggle('active', b.dataset.base === state.basemap);
    });
  }

  function refreshMapLayers() {
    if (!map || !clusterGroup || !L) return;
    clusterGroup.clearLayers();
    markerById.clear();

    const places = getDisplayPlaces();
    for (const p of places) {
      const isSel = p.id === state.selectedPlaceId;
      const isMyNew = Boolean(p.isSessionDraft || state.mySessionPlaceIds.has(p.id));
      const aliasCount = (p.aliases || []).length;
      const labelTxt = `${p.name}${aliasCount > 0 ? ` (+${aliasCount})` : ''}${isMyNew ? ' [本次新增]' : ''}`;

      const marker = L.marker([p.lat, p.lon], {
        icon: L.divIcon({
          className: 'zj-point-icon',
          iconSize: [24, 24],
          iconAnchor: [12, 12],
          html: `<div class="zj-point-circle ${isSel ? 'is-selected' : ''} ${isMyNew ? 'is-pending' : ''}"><span class="zj-point-dot"></span></div>`
        })
      });

      marker.bindTooltip(esc(labelTxt), {
        direction: 'right',
        offset: [9, 0],
        className: 'zj-label-tooltip'
      });

      marker.on('click', () => {
        selectPlace(p.id, true);
      });

      markerById.set(p.id, marker);
      clusterGroup.addLayer(marker);
    }

    if (heatLayer && map.hasLayer(heatLayer)) {
      map.removeLayer(heatLayer);
      heatLayer = null;
    }

    const showPoints = state.vizMode === 'points' || state.vizMode === 'both';
    const showHeat = state.vizMode === 'heat' || state.vizMode === 'both';

    if (showPoints && !map.hasLayer(clusterGroup)) map.addLayer(clusterGroup);
    if (!showPoints && map.hasLayer(clusterGroup)) map.removeLayer(clusterGroup);

    const weights = places.map((p) => placeWeightForRole(p, state.heatRole));
    const sumW = weights.reduce((acc, v) => acc + v, 0);
    const maxW = weights.reduce((acc, v) => Math.max(acc, v), 0);

    const statNote = $('#heat_stat_note');
    const minEl = $('#heat_legend_min');
    const midEl = $('#heat_legend_mid');
    const maxEl = $('#heat_legend_max');
    if (statNote) statNote.textContent = `範圍內總計 ${sumW} 次`;
    if (minEl) minEl.textContent = '0 次';
    if (midEl) midEl.textContent = maxW === 0 ? '0 次' : `${Math.max(1, Math.round(maxW / 2))} 次`;
    if (maxEl) maxEl.textContent = maxW === 0 ? '0 次' : `${maxW} 次`;

    if (showHeat && typeof L.heatLayer === 'function') {
      const heatPoints = [];
      for (const p of places) {
        const w = placeWeightForRole(p, state.heatRole);
        if (w > 0) {
          heatPoints.push([p.lat, p.lon, Math.min(1, 0.25 + 0.75 * (w / Math.max(1, maxW)))]);
        }
      }
      if (heatPoints.length) {
        heatLayer = L.heatLayer(heatPoints, {
          radius: state.heatRadius,
          blur: Math.round(state.heatRadius * 0.75),
          maxZoom: 15,
          gradient: { 0.2: '#2b83ba', 0.45: '#80cdc1', 0.65: '#fee08b', 0.84: '#f46d43', 1.0: '#b2182b' }
        }).addTo(map);
      }
    }
  }

  function renderHeatRolePills() {
    const wrap = $('#heat_role_pills');
    if (!wrap) return;
    const roles = getRolesMap();
    const items = [{ key: 'all', label: '全體填答者' }].concat(
      Object.entries(roles).map(([key, meta]) => ({ key, label: meta.shortLabel || meta.label || key }))
    );
    wrap.innerHTML = items
      .map((it) => `<button type="button" class="heat-role-pill ${state.heatRole === it.key ? 'active' : ''}" data-hr="${esc(it.key)}">${esc(it.label)}</button>`)
      .join('');
    $$('.heat-role-pill', wrap).forEach((b) => {
      b.addEventListener('click', () => {
        state.heatRole = b.dataset.hr;
        renderHeatRolePills();
        refreshMapLayers();
      });
    });
  }

  /* ---------- 新增空間點位放置標記 ---------- */
  function setDraftCoord(lat, lon, panToForm) {
    state.draftCoord = { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
    const c = Coord.format(state.draftCoord.lat, state.draftCoord.lon);

    if (placingMarker && map) {
      placingMarker.setLatLng([state.draftCoord.lat, state.draftCoord.lon]);
    } else if (map && L) {
      placingMarker = L.marker([state.draftCoord.lat, state.draftCoord.lon], {
        draggable: true,
        icon: L.divIcon({
          className: 'zj-new-pin-wrap',
          iconSize: [30, 30],
          iconAnchor: [15, 15],
          html: '<div class="zj-new-pin-ring"><div class="zj-new-pin-core"></div></div>'
        })
      }).addTo(map);

      placingMarker.on('dragend', (ev) => {
        const ll = ev.target.getLatLng();
        setDraftCoord(ll.lat, ll.lng, false);
      });
    }

    const dockCoord = $('#place_dock_coord');
    if (dockCoord) {
      dockCoord.textContent = `已定點：WGS84 ${c.wgs} ｜ TWD97(119°) ${Math.round(c.a119[0])}, ${Math.round(c.a119[1])}`;
    }

    if (panToForm && state.panelView === 'placing') {
      state.panelView = 'add_place';
      renderPanel();
    } else if (state.panelView === 'add_place') {
      syncAddFormCoordReadout();
    }
  }

  function clearPlacingMarker() {
    if (placingMarker && map && map.hasLayer(placingMarker)) {
      map.removeLayer(placingMarker);
    }
    placingMarker = null;
    state.draftCoord = null;
    const dock = $('#map_place_dock');
    if (dock) dock.classList.remove('visible');
    const mapaEl = $('#mapa');
    if (mapaEl) mapaEl.classList.remove('placing-cursor');
  }

  function enterPlacingMode() {
    requireIdentity(() => {
      state.selectedPlaceId = null;
      state.panelView = 'placing';
      const dock = $('#map_place_dock');
      if (dock) dock.classList.add('visible');
      const mapaEl = $('#mapa');
      if (mapaEl) mapaEl.classList.add('placing-cursor');
      setMobileTab('map');
      renderPanel();
      refreshMapLayers();
    });
  }

  /* ---------- 檢索邏輯 ---------- */
  function handleMapSearch(query) {
    const resBox = $('#map_search_results');
    if (!resBox) return;
    const q = String(query || '').trim();
    if (!q) {
      resBox.classList.remove('open');
      resBox.innerHTML = '';
      return;
    }

    const coordMatch = q.match(/^(\d{2}\.\d+)\s*[,，\s]\s*(\d{3}\.\d+)$/);
    if (coordMatch) {
      const lat = parseFloat(coordMatch[1]);
      const lon = parseFloat(coordMatch[2]);
      resBox.innerHTML = `
        <div class="search-result-item" data-jump-lat="${lat}" data-jump-lon="${lon}">
          <span><strong>飛移至指定 WGS84 座標</strong> (${lat.toFixed(5)}, ${lon.toFixed(5)})</span>
          <span class="badge badge-alias">定位</span>
        </div>
      `;
      resBox.classList.add('open');
      $('[data-jump-lat]', resBox).addEventListener('click', () => {
        if (map) map.flyTo([lat, lon], 15);
        resBox.classList.remove('open');
      });
      return;
    }

    const ql = q.toLowerCase();
    const hits = getDisplayPlaces().filter((p) => {
      const txt = [p.name, p.township, p.system, ...(p.aliases || []).map((a) => a.name)].join(' ').toLowerCase();
      return txt.includes(ql);
    }).slice(0, 15);

    if (!hits.length) {
      resBox.innerHTML = '<div style="padding:10px 12px;font-size:12.5px;color:var(--basalt-500);">未檢索到符合地名，可嘗試放大搜尋或新增遺漏空間點位。</div>';
    } else {
      resBox.innerHTML = hits
        .map((p) => `
          <div class="search-result-item" data-search-pid="${esc(p.id)}">
            <span><strong>${esc(p.name)}</strong><br /><small style="color:var(--basalt-500);">${esc(p.township)} · ${(p.aliases || []).length} 筆別名俗稱</small></span>
            <span class="input-freq-badge">${ProdStore.totalCount(p)} 筆</span>
          </div>
        `)
        .join('');
      $$('[data-search-pid]', resBox).forEach((item) => {
        item.addEventListener('click', () => {
          selectPlace(item.dataset.searchPid, true);
          resBox.classList.remove('open');
        });
      });
    }
    resBox.classList.add('open');
  }

  /* ---------- 右側面板視圖渲染 ---------- */
  function selectPlace(placeId, flyToMap) {
    clearPlacingMarker();
    state.selectedPlaceId = placeId;
    state.panelView = 'detail';
    const p = findDisplayPlace(placeId);
    if (p && flyToMap && map) {
      map.flyTo([p.lat, p.lon], Math.max(map.getZoom(), 14), { duration: 0.55 });
    }
    setMobileTab('list');
    renderPanel();
    refreshMapLayers();
  }

  function backToHome() {
    clearPlacingMarker();
    state.selectedPlaceId = null;
    state.panelView = 'home';
    renderPanel();
    refreshMapLayers();
  }

  function updateHomeDirectoryListOnly() {
    const wrap = $('#dir_list_container');
    const summaryEl = $('#dir_bounds_summary');
    if (!wrap) return;

    const roles = getRolesMap();
    const inBounds = getBoundsFilteredPlaces();
    const ql = (state.searchQuery || '').trim().toLowerCase();

    const filtered = inBounds.filter((p) => {
      if (state.roleFilter !== 'all' && placeWeightForRole(p, state.roleFilter) <= 0) {
        return false;
      }
      if (!ql) return true;
      return [p.name, p.township, p.system, p.category, ...(p.aliases || []).map((a) => a.name)]
        .join(' ')
        .toLowerCase()
        .includes(ql);
    });

    if (summaryEl) {
      summaryEl.textContent = `地圖可視範圍內共 ${inBounds.length} 處點位（符合篩選：${filtered.length} 處）`;
    }

    if (!filtered.length) {
      wrap.innerHTML = `
        <div style="padding:18px 14px;text-align:center;border:1px dashed var(--basalt-300);border-radius:var(--radius-md);background:var(--sand-50);">
          <div style="font-size:13px;color:var(--basalt-700);margin-bottom:10px;">
            目前地圖顯示範圍內無符合條件之空間點位。
          </div>
          <button type="button" id="btn_zoom_back_penghu" class="btn btn-secondary btn-sm">縮放檢視澎湖全縣（${getDisplayPlaces().length} 處）</button>
        </div>
      `;
      const zBtn = $('#btn_zoom_back_penghu');
      if (zBtn) {
        zBtn.addEventListener('click', () => {
          state.searchQuery = '';
          state.roleFilter = 'all';
          if ($('#dir_search_input')) $('#dir_search_input').value = '';
          if ($('#dir_role_filter')) $('#dir_role_filter').value = 'all';
          if (map) map.flyToBounds(PENGHU_FULL_LATLNG_BOUNDS, { padding: [16, 16], duration: 0.6 });
        });
      }
      return;
    }

    wrap.innerHTML = filtered
      .slice(0, 140)
      .map((p) => {
        const cnt = ProdStore.totalCount(p);
        const aliases = (p.aliases || []).slice(0, 3).map((a) => a.name).join('、');
        const isMine = Boolean(p.isSessionDraft || state.mySessionPlaceIds.has(p.id));
        const roleTag = state.roleFilter !== 'all' && roles[state.roleFilter]
          ? `${roles[state.roleFilter].shortLabel || state.roleFilter} ${placeWeightForRole(p, state.roleFilter)} 筆`
          : `累計 ${cnt} 筆`;
        return `
          <div class="place-list-card" data-pid="${esc(p.id)}" role="button" tabindex="0">
            <div class="place-card-main">
              <div class="place-card-title">
                <span>${esc(p.name)}</span>
                ${isMine ? '<span class="badge badge-pending">本次新增</span>' : ''}
              </div>
              <div class="place-card-sub">
                ${esc(p.township)} · ${esc(p.category)}${aliases ? ` · 別名／俗稱：${esc(aliases)}` : ''}
              </div>
            </div>
            <span class="input-freq-badge">${esc(roleTag)}</span>
          </div>
        `;
      })
      .join('');

    $$('.place-list-card', wrap).forEach((card) => {
      card.addEventListener('click', () => {
        selectPlace(card.dataset.pid, true);
      });
    });
  }

  function renderPanel() {
    const body = $('#side_panel_body');
    if (!body) return;
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    const roles = getRolesMap();

    if (state.panelView === 'home') {
      body.innerHTML = `
        <div class="zj-hero-callout" data-tour="add">
          <p class="lead-instruction">${esc(cfg.heroLeadText || DEFAULT_SITE_CONFIG.heroLeadText)}</p>
          <div class="or-divider">或協助補充尚未建檔之傳統聚落、海域與民間俗稱</div>
          <button type="button" id="btn_panel_add_place" class="btn btn-dark btn-block">${esc(cfg.addBtnLabel || DEFAULT_SITE_CONFIG.addBtnLabel)}</button>
        </div>

        <div data-tour="directory">
          <div class="sidebar-section-head">
            <h2 class="sidebar-section-title">可視地圖範圍地名目錄</h2>
            <span id="dir_bounds_summary" style="font-size:11.5px;color:var(--basalt-500);font-family:var(--font-mono);"></span>
          </div>
          <div class="filter-bar-compact">
            <input type="search" id="dir_search_input" class="input-control input-sm" value="${esc(state.searchQuery)}" placeholder="於範圍內篩選地名、俗稱或鄉市…" />
            <select id="dir_role_filter" class="select-control select-sm" style="width:142px;flex-shrink:0;">
              <option value="all" ${state.roleFilter === 'all' ? 'selected' : ''}>全部身分別</option>
              ${Object.entries(roles).map(([k, r]) => `<option value="${esc(k)}" ${state.roleFilter === k ? 'selected' : ''}>${esc(r.shortLabel || r.label)}</option>`).join('')}
            </select>
          </div>
          <div id="dir_list_container" class="place-list"></div>
        </div>
      `;

      $('#btn_panel_add_place').addEventListener('click', enterPlacingMode);
      $('#dir_search_input').addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        updateHomeDirectoryListOnly();
      });
      $('#dir_role_filter').addEventListener('change', (e) => {
        state.roleFilter = e.target.value;
        updateHomeDirectoryListOnly();
      });

      updateHomeDirectoryListOnly();
      return;
    }

    if (state.panelView === 'placing') {
      body.innerHTML = `
        <div class="detail-top-bar">
          <button type="button" id="btn_placing_back" class="btn btn-secondary btn-sm">← 返回目錄</button>
          <span class="badge badge-alias">步驟 1 / 2：空間定點</span>
        </div>
        <div class="placing-guide-box">
          <h3 style="margin:0 0 8px;font-size:15.5px;color:var(--navy-900);">請於左側地圖點擊欲新增點位之位置</h3>
          <p style="margin:0 0 12px;font-size:13px;color:var(--basalt-700);line-height:1.6;">
            點擊後將出現粉紅色定位圓環標記，並可直接進入屬性與地名填報表單；若手機畫面操作不便，亦可點擊地圖浮動列「以目前地圖中心設為點位」或手動輸入座標。
          </p>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <button type="button" id="btn_placing_use_center" class="btn btn-dark btn-block">直接以目前地圖中心座標定點</button>
            <button type="button" id="btn_placing_manual" class="btn btn-secondary btn-block">直接開啟表單手動輸入經緯度 / TWD97</button>
          </div>
        </div>
      `;
      $('#btn_placing_back').addEventListener('click', backToHome);
      $('#btn_placing_use_center').addEventListener('click', () => {
        const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
        setDraftCoord(c.lat, c.lng, true);
      });
      $('#btn_placing_manual').addEventListener('click', () => {
        const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
        state.showManualCoords = true;
        setDraftCoord(c.lat, c.lng, true);
      });
      return;
    }

    if (state.panelView === 'add_place') {
      const dc = state.draftCoord || { lat: 23.565, lon: 119.575 };
      const c = Coord.format(dc.lat, dc.lon);
      const autoTown = Coord.detectTownship(dc.lat, dc.lon);
      body.innerHTML = `
        <div class="detail-top-bar">
          <button type="button" id="btn_add_back" class="btn btn-secondary btn-sm">← 取消返回</button>
          <span class="badge badge-alias">步驟 2 / 2：填寫新點位資訊</span>
        </div>

        <div class="coord-readout-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>空間座標讀數（可拖曳地圖標記微調）</strong>
            <button type="button" id="btn_toggle_manual_coord" class="link-inline-btn">${state.showManualCoords ? '收合手動輸入' : '手動輸入雙坐標'}</button>
          </div>
          <div id="add_coord_grid" class="coord-grid">
            <span>WGS84 緯度: ${dc.lat.toFixed(6)}</span>
            <span>WGS84 經度: ${dc.lon.toFixed(6)}</span>
            <span>TWD97 119° X: ${c.a119[0].toFixed(1)}</span>
            <span>TWD97 119° Y: ${c.a119[1].toFixed(1)}</span>
          </div>
          ${
            state.showManualCoords
              ? `
                <div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--basalt-300);display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                  <div><label class="form-label" style="font-size:11.5px;">WGS84 緯度 (Lat)</label><input id="in_man_lat" class="input-control input-sm" value="${dc.lat.toFixed(6)}" /></div>
                  <div><label class="form-label" style="font-size:11.5px;">WGS84 經度 (Lon)</label><input id="in_man_lon" class="input-control input-sm" value="${dc.lon.toFixed(6)}" /></div>
                  <div><label class="form-label" style="font-size:11.5px;">TWD97 TM2 119° X</label><input id="in_man_x" class="input-control input-sm" value="${c.a119[0].toFixed(2)}" /></div>
                  <div><label class="form-label" style="font-size:11.5px;">TWD97 TM2 119° Y</label><input id="in_man_y" class="input-control input-sm" value="${c.a119[1].toFixed(2)}" /></div>
                </div>
              `
              : ''
          }
        </div>

        <form id="form_add_place">
          <div class="form-group">
            <label for="np_name" class="form-label">地名／景點主名稱 *（若含括號將自動萃取為「別名」）</label>
            <input id="np_name" class="input-control" placeholder="例如：菜宅內海口(內垵北港)" required />
          </div>
          <div class="form-group">
            <label for="np_alias" class="form-label">並存別名或地方俗稱（選填，多筆請以頓號「、」分隔）</label>
            <input id="np_alias" class="input-control" placeholder="例如：頂港仔、舊碼頭邊" />
          </div>
          <div class="form-row-3">
            <div class="form-group">
              <label for="np_town" class="form-label">鄉市別</label>
              <select id="np_town" class="select-control select-sm">
                ${TOWNSHIPS.map((t) => `<option value="${esc(t)}" ${t === autoTown ? 'selected' : ''}>${esc(t)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label for="np_cat" class="form-label">地景分類</label>
              <select id="np_cat" class="select-control select-sm">
                ${CATEGORIES.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label for="np_sys" class="form-label">空間分區</label>
              <select id="np_sys" class="select-control select-sm">
                ${SYSTEMS.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">您對此新增地名之使用認知度</label>
            <div class="radio-inline-group">
              ${COGNITION_LEVELS.map((cl, i) => `
                <label class="radio-label"><input type="radio" name="np_cogn" value="${esc(cl.key)}" ${i === 0 ? 'checked' : ''} /><span>${esc(cl.label)}</span></label>
              `).join('')}
            </div>
          </div>
          <div class="form-group">
            <label for="np_intro" class="form-label">地方沿革、口述稱呼或地貌備註（選填）</label>
            <textarea id="np_intro" class="textarea-control" rows="3" placeholder="可簡述當地人如何稱呼此處、地名典故或使用情景…"></textarea>
          </div>
          <button type="submit" id="btn_submit_new_place" class="btn btn-dark btn-block">加入本次填答並送入待確認清冊</button>
        </form>
      `;

      $('#btn_add_back').addEventListener('click', backToHome);
      $('#btn_toggle_manual_coord').addEventListener('click', () => {
        state.showManualCoords = !state.showManualCoords;
        renderPanel();
      });

      if (state.showManualCoords) {
        const applyLL = () => {
          const la = parseFloat($('#in_man_lat').value);
          const lo = parseFloat($('#in_man_lon').value);
          if (isFinite(la) && isFinite(lo)) setDraftCoord(la, lo, false);
        };
        const applyTM = () => {
          const x = parseFloat($('#in_man_x').value);
          const y = parseFloat($('#in_man_y').value);
          if (isFinite(x) && isFinite(y)) {
            const [la, lo] = Coord.fromTm2(x, y, 119);
            setDraftCoord(la, lo, false);
          }
        };
        $('#in_man_lat').addEventListener('change', applyLL);
        $('#in_man_lon').addEventListener('change', applyLL);
        $('#in_man_x').addEventListener('change', applyTM);
        $('#in_man_y').addEventListener('change', applyTM);
      }

      enhanceMobileSelects(body);

      $('#form_add_place').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (checkHoneypotTriggered()) return;
        const rawName = ($('#np_name').value || '').trim();
        if (!rawName) { showToast('請輸入地名或景點主名稱', 'warn'); return; }
        const curCoord = state.draftCoord || { lat: 23.565, lon: 119.575 };
        if (curCoord.lat < 22.9 || curCoord.lat > 24.1 || curCoord.lon < 119.0 || curCoord.lon > 120.0) {
          showToast('座標超出澎湖群島調查範圍（約 23.1°–23.9°N, 119.2°–119.8°E），請重新調整定位。', 'warn');
          return;
        }
        const parsed = parseParentheticalAliases(rawName);
        const extraAliasRaw = ($('#np_alias').value || '').trim();
        const extraAliases = extraAliasRaw
          ? extraAliasRaw.split(/[、，,;；/]+/).map((s) => s.trim()).filter(Boolean)
          : [];
        const cognEl = $('input[name="np_cogn"]:checked');
        const cogn = cognEl ? cognEl.value : 'active';
        const btn = $('#btn_submit_new_place');
        if (btn) btn.disabled = true;

        try {
          const payload = {
            name: rawName,
            mainName: parsed.mainName,
            parenAliases: parsed.parenAliases,
            extraAliases,
            aliases: extraAliases.map((a) => ({ name: a, usage: cogn === 'passive' ? 'passive' : 'active', note: '' })),
            category: $('#np_cat').value,
            township: $('#np_town').value,
            system: $('#np_sys').value,
            lat: curCoord.lat,
            lon: curCoord.lon,
            desc: ($('#np_intro').value || '').trim(),
            intro: ($('#np_intro').value || '').trim(),
            usage: cogn === 'passive' ? 'passive' : 'active',
            cognition: cogn
          };
          const sub = await ProdStore.submitForReview('place', payload, sessionProfile, null, clientSessionId, getHpValue());
          if (!sub || !sub.synced) {
            showToast((sub && sub.error) || '資料傳送尚未成功，請檢查網路連線後重試。', 'warn');
            return;
          }

          state.mySessionSubIds.push(sub.id);
          state.mySessionSubsMap.set(sub.id, sub);
          const draftPlace = {
            id: sub.placeId || uid('pl_draft'),
            name: parsed.mainName,
            category: payload.category,
            township: payload.township,
            system: payload.system,
            lat: payload.lat,
            lon: payload.lon,
            intro: payload.intro,
            knowledge: { active: cogn === 'active' ? 1 : 0, passive: cogn === 'passive' ? 1 : 0, unknown: cogn === 'unknown' ? 1 : 0 },
            endorsements: cogn === 'active' ? 1 : 0,
            counts: { [sessionProfile ? sessionProfile.role : 'other']: 1 },
            aliases: [...parsed.parenAliases.map((a) => ({ id: uid('al'), name: a, kind: '別名', knowledge: { active: 0, passive: 0, unknown: 0 } })), ...extraAliases.map((a) => ({ id: uid('al'), name: a, kind: '地方俗稱', knowledge: { active: 0, passive: 0, unknown: 0 } }))],
            isSessionDraft: true
          };
          state.localDraftPlaces.push(draftPlace);
          state.mySessionPlaceIds.add(draftPlace.id);
          state.sessionCheckedOut = false;

          clearPlacingMarker();
          updateSessionSubmitBar();
          showToast(`已登記新空間點位「${parsed.mainName}」，並計入本次填答清冊`, 'success');
          selectPlace(draftPlace.id, true);
        } finally {
          if (btn) btn.disabled = false;
        }
      });
      return;
    }

    if (state.panelView === 'detail') {
      const p = findDisplayPlace(state.selectedPlaceId);
      if (!p) {
        backToHome();
        return;
      }
      normalizePlaceCognition(p);
      const pk = p.knowledge || { active: 0, passive: 0, unknown: 0 };
      const c = Coord.format(p.lat, p.lon);
      const mainVoteKey = `${p.id}:main`;
      const myMainVote = state.myCognitionVotes[mainVoteKey]?.level || '';

      body.innerHTML = `
        <div class="detail-top-bar">
          <button type="button" id="btn_detail_back" class="btn btn-secondary btn-sm">← 返回範圍目錄</button>
          <span style="font-size:11.5px;color:var(--basalt-500);font-family:var(--font-mono);">累計填答 ${ProdStore.totalCount(p)} 筆</span>
        </div>

        <div class="detail-meta-strip">
          <span class="badge badge-alias">${esc(p.township)}</span>
          <span class="badge badge-alias">${esc(p.category)}</span>
          <span class="badge badge-alias">${esc(p.system)}</span>
          ${p.isSessionDraft ? '<span class="badge badge-pending">本次新登記點位</span>' : ''}
        </div>

        <!-- 主要地名與認知度直選卡 -->
        <div class="toponym-entry-card">
          <div class="toponym-heading-row">
            <h2 class="toponym-title">${esc(p.name)}</h2>
            <span class="badge badge-approved">主要標準名稱</span>
          </div>
          <div class="cogn-vote-block">
            <div class="cogn-header-row">
              <strong>您對此名稱的實際使用與認知程度（請點選）：</strong>
              <span class="cogn-stat-summary">慣用 ${pk.active || 0} ／ 曾聞 ${pk.passive || 0} ／ 未聞 ${pk.unknown || 0}</span>
            </div>
            <div class="cogn-btn-group">
              ${COGNITION_LEVELS.map((cl) => {
                const isMine = myMainVote === cl.key;
                const displayNum = (pk[cl.key] || 0) + (isMine ? 1 : 0);
                const selCls = isMine ? `is-${cl.key}` : '';
                return `
                  <button type="button" class="cogn-btn ${selCls}" data-vote-target="main" data-vote-id="${esc(p.id)}" data-vote-name="${esc(p.name)}" data-vote-lvl="${esc(cl.key)}">
                    <span>${esc(cl.shortLabel)}</span>
                    <span class="cogn-num">${displayNum}</span>
                  </button>
                `;
              }).join('')}
            </div>
            ${myMainVote ? `<div class="cogn-my-note">本次已填答：${esc(COGNITION_LEVELS.find((x) => x.key === myMainVote)?.label || myMainVote)}（點選其他選項可即時更新）</div>` : ''}
          </div>
        </div>

        <!-- 別名與地方俗稱列表（各名稱獨立認知度填答） -->
        <div style="margin-top:10px;">
          <div class="sidebar-section-head">
            <h3 class="sidebar-section-title">別名與地方俗稱（${(p.aliases || []).length} 筆）</h3>
            <button type="button" id="btn_show_add_alias" class="btn btn-secondary btn-sm">＋ 補充別名／俗稱</button>
          </div>
          ${
            (p.aliases || []).length
              ? (p.aliases || [])
                  .map((a) => {
                    const ak = a.knowledge || { active: a.endorsements || 0, passive: 0, unknown: 0 };
                    const aKey = `${p.id}:al:${a.id || a.name}`;
                    const myAlVote = state.myCognitionVotes[aKey]?.level || '';
                    return `
                      <div class="toponym-entry-card">
                        <div class="toponym-heading-row">
                          <strong style="font-size:15.5px;color:var(--basalt-900);">${esc(a.name)}</strong>
                          <span class="badge ${a.kind === '別名' ? 'badge-alias' : 'badge-pending'}">${esc(a.kind || '地方俗稱')}</span>
                        </div>
                        ${a.note ? `<p class="bullet-note">${esc(a.note)}</p>` : ''}
                        <div class="cogn-vote-block">
                          <div class="cogn-header-row">
                            <span>對此名稱之認知程度：</span>
                            <span class="cogn-stat-summary">慣用 ${ak.active || 0} ／ 曾聞 ${ak.passive || 0} ／ 未聞 ${ak.unknown || 0}</span>
                          </div>
                          <div class="cogn-btn-group">
                            ${COGNITION_LEVELS.map((cl) => {
                              const isMine = myAlVote === cl.key;
                              const displayNum = (ak[cl.key] || 0) + (isMine ? 1 : 0);
                              const selCls = isMine ? `is-${cl.key}` : '';
                              return `
                                <button type="button" class="cogn-btn ${selCls}" data-vote-target="alias" data-vote-id="${esc(a.id || a.name)}" data-vote-name="${esc(a.name)}" data-vote-lvl="${esc(cl.key)}">
                                  <span>${esc(cl.shortLabel)}</span>
                                  <span class="cogn-num">${displayNum}</span>
                                </button>
                              `;
                            }).join('')}
                          </div>
                          ${myAlVote ? `<div class="cogn-my-note">本次已填答：${esc(COGNITION_LEVELS.find((x) => x.key === myAlVote)?.label || myAlVote)}</div>` : ''}
                        </div>
                      </div>
                    `;
                  })
                  .join('')
              : '<div style="padding:10px 12px;font-size:12.5px;color:var(--basalt-500);background:var(--sand-50);border-radius:var(--radius-sm);">目前尚無別名或地方俗稱紀錄，歡迎點擊右上方補充在地稱呼。</div>'
          }
        </div>

        <!-- 線上補充別名／田野備註摺疊表單區 -->
        <div id="inline_alias_form_wrap" style="display:none;margin-top:12px;padding:12px;background:var(--sand-50);border:1px solid var(--basalt-300);border-radius:var(--radius-md);">
          <h4 style="margin:0 0 8px;font-size:13.5px;color:var(--navy-800);">補充此地點之地名變體／地方俗稱或田野備註</h4>
          <div class="form-row-2">
            <div class="form-group">
              <label for="al_kind" class="form-label" style="font-size:12px;">名實性質</label>
              <select id="al_kind" class="select-control select-sm">
                <option value="地方俗稱">地方俗稱（口語慣稱）</option>
                <option value="別名">並存別名／舊稱</option>
                <option value="田野備註">僅補充田野口述備註</option>
              </select>
            </div>
            <div class="form-group">
              <label for="al_name" class="form-label" style="font-size:12px;">名稱內容 *</label>
              <input id="al_name" class="input-control input-sm" placeholder="輸入俗稱或別名…" />
            </div>
          </div>
          <div class="form-group">
            <label for="al_note" class="form-label" style="font-size:12px;">口述出處、世代差異或使用語境（選填）</label>
            <textarea id="al_note" class="textarea-control" rows="2" placeholder="例如：老一輩漁民多稱之為…"></textarea>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" id="btn_cancel_alias" class="btn btn-secondary btn-sm">取消</button>
            <button type="button" id="btn_submit_alias" class="btn btn-dark btn-sm">送出補充條目</button>
          </div>
        </div>

        <!-- 空間位置雙座標讀數 -->
        <div class="coord-readout-card" style="margin-top:14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>空間定位座標</strong>
            <button type="button" id="btn_copy_coord" class="link-inline-btn">複製雙坐標</button>
          </div>
          <div class="coord-grid">
            <span>WGS84: ${c.wgs}</span>
            <span>TWD97 119°: ${Math.round(c.a119[0])}, ${Math.round(c.a119[1])}</span>
          </div>
        </div>

        ${
          p.intro
            ? `<div class="nsa-intro-card"><strong>地方背景與景點介紹：</strong><br />${esc(p.intro)}</div>`
            : ''
        }

        <div class="detail-action-stack">
          <button type="button" id="btn_detail_add_note" class="btn btn-secondary btn-block">＋ 補充地方口述典故或田野備註</button>
        </div>
      `;

      $('#btn_detail_back').addEventListener('click', backToHome);
      $('#btn_copy_coord').addEventListener('click', () => {
        const txt = `${p.name}｜WGS84: ${c.wgs}｜TWD97(119°): ${Math.round(c.a119[0])}, ${Math.round(c.a119[1])}`;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(() => showToast('已複製座標資訊', 'success')).catch(() => showToast(txt));
        } else {
          showToast(txt);
        }
      });

      const openAliasForm = (defaultKind) => {
        requireIdentity(() => {
          const w = $('#inline_alias_form_wrap');
          if (!w) return;
          w.style.display = 'block';
          if (defaultKind && $('#al_kind')) $('#al_kind').value = defaultKind;
          enhanceMobileSelects(w);
        });
      };

      $('#btn_show_add_alias').addEventListener('click', () => openAliasForm('地方俗稱'));
      $('#btn_detail_add_note').addEventListener('click', () => openAliasForm('田野備註'));
      $('#btn_cancel_alias').addEventListener('click', () => {
        $('#inline_alias_form_wrap').style.display = 'none';
      });

      $('#btn_submit_alias').addEventListener('click', async () => {
        if (checkHoneypotTriggered()) return;
        const kind = $('#al_kind').value;
        const aliasName = ($('#al_name').value || '').trim();
        const note = ($('#al_note').value || '').trim();
        if (!aliasName && kind !== '田野備註') {
          showToast('請輸入要補充的地名別名或俗稱', 'warn');
          return;
        }
        const effectiveName = aliasName || `${p.name}（田野備註）`;
        const btn = $('#btn_submit_alias');
        btn.disabled = true;
        try {
          const subType = kind === '田野備註' ? 'note' : 'alias';
          const subData = subType === 'note'
            ? { targetName: p.name, note: note || effectiveName, kind }
            : { name: effectiveName, aliasName: effectiveName, targetName: p.name, kind, usage: 'active', cognition: 'active', note };
          const sub = await ProdStore.submitForReview(
            subType,
            subData,
            sessionProfile,
            p.id,
            clientSessionId,
            getHpValue()
          );
          if (!sub || !sub.synced) {
            showToast((sub && sub.error) || '送出失敗，請檢查連線後再試。', 'warn');
            return;
          }
          state.mySessionSubIds.push(sub.id);
          state.mySessionSubsMap.set(sub.id, sub);
          state.sessionCheckedOut = false;
          updateSessionSubmitBar();
          $('#inline_alias_form_wrap').style.display = 'none';
          showToast(`已成功補充「${effectiveName}」並計入本次填答清冊`, 'success');
          renderPanel();
        } finally {
          btn.disabled = false;
        }
      });

      $$('.cogn-btn', body).forEach((btn) => {
        btn.addEventListener('click', () => {
          requireIdentity(async () => {
            if (checkHoneypotTriggered()) return;
            const targetType = btn.dataset.voteTarget;
            const targetId = btn.dataset.voteId;
            const targetName = btn.dataset.voteName;
            const level = btn.dataset.voteLvl;
            const vKey = `${p.id}:${targetType === 'main' ? 'main' : `al:${targetId}`}`;
            const existing = state.myCognitionVotes[vKey];

            if (existing && existing.level === level) {
              showToast(`您已於本輪填答過「${targetName}」`, 'success');
              return;
            }

            if (existing && existing.subId) {
              const updated = await ProdStore.updateSubmissionData(
                existing.subId,
                { level, cognition: level, targetName },
                getHpValue()
              );
              if (!updated) {
                showToast('更新此名稱認知度未能成功同步，請稍後重試。', 'warn');
                return;
              }
              state.myCognitionVotes[vKey] = { subId: existing.subId, level };
              state.mySessionSubsMap.set(existing.subId, updated);
              state.sessionCheckedOut = false;
              updateSessionSubmitBar();
              showToast(`已將「${targetName}」認知度更新為：${COGNITION_LEVELS.find((x) => x.key === level)?.shortLabel || level}`, 'success');
              renderPanel();
              return;
            }

            const sub = await ProdStore.submitForReview(
              'cognition',
              {
                targetType: targetType === 'alias' ? 'alias' : 'primary',
                targetAliasId: targetType === 'alias' ? targetId : null,
                targetId,
                targetName,
                level,
                cognition: level
              },
              sessionProfile,
              p.id,
              clientSessionId,
              getHpValue()
            );
            if (!sub || !sub.synced) {
              showToast((sub && sub.error) || '傳送認知填答紀錄失敗，請確認網路連線。', 'warn');
              return;
            }
            state.myCognitionVotes[vKey] = { subId: sub.id, level };
            state.mySessionSubIds.push(sub.id);
            state.mySessionSubsMap.set(sub.id, sub);
            state.sessionCheckedOut = false;
            updateSessionSubmitBar();
            showToast(`已記錄「${targetName}」認知度（已計入本次填答清冊）`, 'success');
            renderPanel();
          });
        });
      });
    }
  }

  function syncAddFormCoordReadout() {
    if (!state.draftCoord) return;
    const grid = $('#add_coord_grid');
    const c = Coord.format(state.draftCoord.lat, state.draftCoord.lon);
    if (grid) {
      grid.innerHTML = `
        <span>WGS84 緯度: ${state.draftCoord.lat.toFixed(6)}</span>
        <span>WGS84 經度: ${state.draftCoord.lon.toFixed(6)}</span>
        <span>TWD97 119° X: ${c.a119[0].toFixed(1)}</span>
        <span>TWD97 119° Y: ${c.a119[1].toFixed(1)}</span>
      `;
    }
    if ($('#in_man_lat')) $('#in_man_lat').value = state.draftCoord.lat.toFixed(6);
    if ($('#in_man_lon')) $('#in_man_lon').value = state.draftCoord.lon.toFixed(6);
    if ($('#in_man_x')) $('#in_man_x').value = c.a119[0].toFixed(2);
    if ($('#in_man_y')) $('#in_man_y').value = c.a119[1].toFixed(2);
  }

  /* ---------- 身分別問卷視窗 ---------- */
  function openIdentityModal() {
    const modal = $('#identity_modal');
    if (!modal) return;
    const roles = getRolesMap();

    let selectedRole = sessionProfile ? sessionProfile.role : '';
    let selectedFam = sessionProfile ? String(sessionProfile.familiarity || '') : '';

    const ageEl = $('#sv_age_range');
    if (ageEl) {
      ageEl.innerHTML = '<option value="">請選擇…</option>' +
        AGE_RANGES.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
      if (sessionProfile && sessionProfile.ageRange) ageEl.value = sessionProfile.ageRange;
    }

    if (sessionProfile) {
      if ($('#sv_gender')) $('#sv_gender').value = sessionProfile.gender || '';
      if ($('#sv_edu')) $('#sv_edu').value = sessionProfile.edu || '';
      if ($('#sv_region')) $('#sv_region').value = sessionProfile.region || '';
      if ($('#sv_consent')) $('#sv_consent').checked = Boolean(sessionProfile.consent);
    }

    $('#role_grid').innerHTML = Object.entries(roles)
      .map(([k, r]) => `
        <div class="role-option-card ${selectedRole === k ? 'selected' : ''}" data-role="${esc(k)}">
          <div class="role-option-title">${esc(r.label)}</div>
          <div class="role-option-desc">${esc(r.desc)}</div>
        </div>
      `)
      .join('');

    const renderRoleSpecific = () => {
      const box = $('#role_specific_fields');
      if (!box) return;
      if (selectedRole === 'resident') {
        box.innerHTML = `
          <div class="form-row-2">
            <div class="form-group">
              <label for="rv_town" class="form-label">設籍／主要居住鄉市 *</label>
              <select id="rv_town" class="select-control">
                <option value="">請選擇…</option>
                ${TOWNSHIPS.map((t) => `<option value="${esc(t)}" ${sessionProfile?.township === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label for="rv_years" class="form-label">居住澎湖年資 *</label>
              <select id="rv_years" class="select-control">
                <option value="">請選擇…</option>
                ${['5 年以下', '5–15 年', '16–30 年', '30 年以上（世居）'].map((y) => `<option value="${esc(y)}" ${sessionProfile?.yearsRange === y ? 'selected' : ''}>${esc(y)}</option>`).join('')}
              </select>
            </div>
          </div>
        `;
      } else if (selectedRole === 'tourist') {
        box.innerHTML = `
          <div class="form-group">
            <label for="tv_visits" class="form-label">累計造訪澎湖次數 *</label>
            <select id="tv_visits" class="select-control">
              <option value="">請選擇…</option>
              ${['初次造訪（第 1 次）', '第 2–3 次', '4 次以上（深度重遊）'].map((v) => `<option value="${esc(v)}" ${sessionProfile?.visits === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
            </select>
          </div>
        `;
      } else if (selectedRole === 'scholar') {
        box.innerHTML = `
          <div class="form-row-2">
            <div class="form-group">
              <label for="sc_org" class="form-label">所屬學術／研究機構 *</label>
              <input id="sc_org" class="input-control" value="${esc(sessionProfile?.org || '')}" placeholder="例如：國立臺灣師範大學地理系" />
            </div>
            <div class="form-group">
              <label for="sc_field" class="form-label">研究專長領域 *</label>
              <input id="sc_field" class="input-control" value="${esc(sessionProfile?.field || '')}" placeholder="例如：歷史地理、地名學" />
            </div>
          </div>
        `;
      } else if (selectedRole === 'other') {
        box.innerHTML = `
          <div class="form-group">
            <label for="ot_desc" class="form-label">身分與澎湖關聯說明 *</label>
            <input id="ot_desc" class="input-control" value="${esc(sessionProfile?.desc || '')}" placeholder="例如：旅外澎湖鄉親、文史導覽員" />
          </div>
        `;
      } else {
        box.innerHTML = '';
      }
      enhanceMobileSelects(box);
    };

    renderRoleSpecific();

    $$('#role_grid .role-option-card').forEach((c) => {
      c.addEventListener('click', () => {
        selectedRole = c.dataset.role;
        $$('#role_grid .role-option-card').forEach((x) => x.classList.toggle('selected', x === c));
        renderRoleSpecific();
      });
    });

    $$('#likert_fam .likert-btn').forEach((b) => {
      b.classList.toggle('selected', b.dataset.fam === selectedFam);
      b.addEventListener('click', () => {
        selectedFam = b.dataset.fam;
        $$('#likert_fam .likert-btn').forEach((x) => x.classList.toggle('selected', x === b));
      });
    });

    $('#identity_form_err').textContent = '';
    enhanceMobileSelects(modal);
    modal.classList.add('open');

    $('#btn_submit_identity').onclick = async () => {
      if (checkHoneypotTriggered()) return;
      const val = (id) => ($('#' + id)?.value || '').trim();
      const errEl = $('#identity_form_err');

      if (!selectedRole) { errEl.textContent = '請選擇「填答者身分別」。'; return; }
      if (selectedRole === 'resident' && (!val('rv_town') || !val('rv_years'))) {
        errEl.textContent = '請填寫設籍／居住鄉市與居住澎湖年資。'; return;
      }
      if (selectedRole === 'tourist' && !val('tv_visits')) {
        errEl.textContent = '請選擇累計造訪澎湖次數。'; return;
      }
      if (selectedRole === 'scholar' && (!val('sc_org') || !val('sc_field'))) {
        errEl.textContent = '請填寫所屬學術機構與研究專長領域。'; return;
      }
      if (selectedRole === 'other' && !val('ot_desc')) {
        errEl.textContent = '請填寫身分與澎湖關聯說明。'; return;
      }
      if (!val('sv_age_range') || !val('sv_gender') || !val('sv_edu') || !val('sv_region')) {
        errEl.textContent = '請完整填寫年齡區間、性別、最高教育程度與常住地區。'; return;
      }
      if (!selectedFam) { errEl.textContent = '請點選澎湖地名熟悉程度量表（1 至 5）。'; return; }
      if (!$('#sv_consent').checked) { errEl.textContent = '請勾選研究倫理與知情同意聲明。'; return; }

      const btn = $('#btn_submit_identity');
      btn.disabled = true;
      try {
        const nextProfile = {
          id: (sessionProfile && sessionProfile.id) || uid('resp'),
          role: selectedRole,
          age: val('sv_age_range'),
          ageRange: val('sv_age_range'),
          gender: val('sv_gender'),
          edu: val('sv_edu'),
          region: val('sv_region'),
          lang: $$('input[name="sv_lang"]:checked').map((x) => x.value).join('、') || '華語（國語）',
          familiarity: selectedFam,
          township: val('rv_town'),
          yearsRange: val('rv_years'),
          visits: val('tv_visits'),
          org: val('sc_org'),
          field: val('sc_field'),
          desc: val('ot_desc'),
          consent: true
        };

        const res = await ProdStore.submitRespondentSurvey(nextProfile, clientSessionId, getHpValue());
        if (!res || !res.ok) {
          errEl.textContent = (res && res.error) || '儲存填答者基本問卷失敗，請檢查連線後再試。';
          return;
        }

        sessionProfile = nextProfile;
        sessionConfirmed = true;
        state.sessionCheckedOut = false;
        modal.classList.remove('open');
        updateIdentityBar();
        updateSessionSubmitBar();
        showToast('已完成填答者身分確認，歡迎開始參與調查', 'success');

        const nextFn = pendingActionAfterIdentity;
        pendingActionAfterIdentity = null;
        if (typeof nextFn === 'function') nextFn();
      } finally {
        btn.disabled = false;
      }
    };
  }

  function requireIdentity(fn) {
    if (sessionConfirmed && sessionProfile) {
      fn();
      return;
    }
    pendingActionAfterIdentity = fn;
    openIdentityModal();
  }

  /* ---------- 統計視窗與隱私權聲明視窗 ---------- */
  function openStatsModal() {
    const places = getDisplayPlaces();
    const totalResps = places.reduce((acc, p) => acc + ProdStore.totalCount(p), 0);
    const totalAliases = places.reduce((acc, p) => acc + (p.aliases || []).length, 0);
    const byTown = TOWNSHIPS.map((t) => ({
      name: t,
      places: places.filter((p) => p.township === t).length,
      resps: places.filter((p) => p.township === t).reduce((s, p) => s + ProdStore.totalCount(p), 0)
    }));

    $('#stats_modal_body').innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:14px;">
        <div class="finish-breakdown-cell"><span>公開收錄空間點位</span><strong>${places.length} 處</strong></div>
        <div class="finish-breakdown-cell"><span>並存別名與俗稱數</span><strong>${totalAliases} 筆</strong></div>
        <div class="finish-breakdown-cell"><span>累計有效填答次數</span><strong>${totalResps} 次</strong></div>
      </div>
      <h3 style="margin:0 0 8px;font-size:14px;color:var(--navy-800);">澎湖六鄉市分布與填答次數統計</h3>
      <div class="csv-preview-wrap">
        <table class="csv-preview-table">
          <thead><tr><th>鄉市</th><th>點位數</th><th>累計已入庫填答筆數</th></tr></thead>
          <tbody>
            ${byTown.map((r) => `<tr><td>${esc(r.name)}</td><td style="font-family:var(--font-mono);">${r.places} 處</td><td style="font-family:var(--font-mono);">${r.resps} 次</td></tr>`).join('')}
          </tbody>
        </table>
      </div>
    `;
    $('#stats_modal').classList.add('open');
  }

  function openPrivacyModal() {
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    const prodCfg = root.PENGHU_PROD_CONFIG || {};
    const unit = cfg.researchUnit || prodCfg.researchUnit || '澎湖活地名 VGI 調查研究團隊';
    const contact = cfg.contactEmail || prodCfg.contactEmail || '';

    $('#privacy_modal_title').textContent = cfg.privacyPolicyTitle || '研究倫理與個人資料保護聲明';
    $('#privacy_modal_body').innerHTML = `
      <div class="privacy-policy-section">
        <h3>一、研究目的與資料執行單位</h3>
        <p>本系統由「<strong>${esc(unit)}</strong>」建置與維運，旨在蒐集澎湖群島居民、訪客與學者對地方傳統地名、並存別名與空間認知之自發性地理資訊（VGI），做為學術分析與數位地理資料庫建構之用。</p>
      </div>
      <div class="privacy-policy-section">
        <h3>二、個人資料最小化與匿名分離原則</h3>
        <p>系統遵循學術研究倫理規範：您所填寫之年齡區間、常住縣市、澎湖地名熟悉度，或於完訪階段自願留存之電子信箱與聯絡意見，僅加密保存於獨立受控之研究管理端資料庫，<strong>絕不呈現於任何公開地圖圖層或公開匯出資料集中</strong>。所有時間紀錄統一採用台灣標準時間（UTC+8）。</p>
      </div>
      <div class="privacy-policy-section">
        <h3>三、IP 位址雜湊防護與資訊安全</h3>
        <p>為防止惡意程式灌水及自動化攻擊，伺服器端針對連線來源 IP 僅以單向加密 HMAC 雜湊值進行短期頻率限制檢核，不留存或對外揭露原始明文 IP 位址；所有前後端傳輸全面啟用嚴格內容安全政策（CSP）與表單防跨站與腳本注入過濾。</p>
      </div>
      <div class="privacy-policy-section">
        <h3>四、受訪者權利與研究團隊聯繫方式</h3>
        <p>您可自由選擇是否參與調查、隨時停止填答，且無需提供真實姓名即可完成調查。若對資料保存、匿名性或撤回同意有任何疑問，請聯繫研究團隊：${contact ? `<strong>${esc(contact)}</strong>` : '（請依研究計畫公告管道與主持團隊聯繫）'}。</p>
      </div>
    `;
    $('#privacy_modal').classList.add('open');
  }

  /* ---------- 統一「確認送出本次填答」暨感謝完訪視窗 ---------- */
  function summarizeSessionSubs() {
    const ids = state.mySessionSubIds;
    const items = ids
      .map((id) => state.mySessionSubsMap.get(id) || ProdStore.subs.find((s) => s.id === id))
      .filter(Boolean);
    const counts = { total: ids.length, place: 0, alias: 0, note: 0, cognition: 0 };
    for (const s of items) {
      if (s.type === 'place') counts.place++;
      else if (s.type === 'note' || (s.type === 'alias' && s.data && s.data.kind === '田野備註')) counts.note++;
      else if (s.type === 'alias') counts.alias++;
      else if (s.type === 'cognition') counts.cognition++;
    }
    return { items, counts };
  }

  function handleFinishModalClose() {
    const modal = $('#finish_modal');
    if (modal) modal.classList.remove('open');
    if (finishThankYouActive) {
      finishThankYouActive = false;
      if (root.location && typeof root.location.reload === 'function') {
        root.location.reload();
      }
    }
  }

  function openFinishModal() {
    const modal = $('#finish_modal');
    const titleEl = $('#finish_modal_title');
    const bodyEl = $('#finish_modal_body');
    const footEl = $('#finish_modal_footer');
    if (!modal || !titleEl || !bodyEl || !footEl) return;

    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    const roles = getRolesMap();
    const { items, counts } = summarizeSessionSubs();

    finishThankYouActive = false;
    titleEl.textContent = '確認本次調查填答明細與送出';

    const changesHtml = items.length
      ? items
          .map((s, idx) => {
            let desc = '';
            if (s.type === 'place') {
              desc = `新增空間點位「<strong>${esc(s.data.mainName || s.data.name)}</strong>」（${esc(s.data.township || '澎湖')}）`;
            } else if (s.type === 'note') {
              desc = `為「${esc(s.data.targetName || '')}」補充田野備註「<strong>${esc(s.data.note || '')}</strong>」`;
            } else if (s.type === 'alias') {
              desc = `為「${esc(s.data.targetName || '')}」補充 ${esc(s.data.kind || '俗稱')}「<strong>${esc(s.data.aliasName || s.data.name || '')}</strong>」`;
            } else if (s.type === 'cognition') {
              const lv = s.data.level || s.data.cognition;
              const lvl = COGNITION_LEVELS.find((x) => x.key === lv)?.shortLabel || lv;
              desc = `填答名稱認知度「${esc(s.data.targetName || '')}」→ <strong>${esc(lvl)}</strong>`;
            }
            const canJump = Boolean(s.placeId && findDisplayPlace(s.placeId));
            return `
              <div class="finish-change-row">
                <div class="finish-change-main">
                  <span class="finish-change-idx">#${idx + 1}</span>
                  <div class="finish-change-body">${desc}</div>
                </div>
                ${canJump ? `<button type="button" class="btn btn-secondary btn-sm finish-change-jump" data-jump-pid="${esc(s.placeId)}">前往檢視</button>` : ''}
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12.5px;color:var(--basalt-500);padding:6px 0;">本次尚未操作點位新增或名稱認知度填答，您仍可直接送出基本問卷或回饋意見。</div>';

    const curRole = sessionProfile?.role || '';
    const roleLabel = roles[curRole]?.label || '尚未設定';
    const famLabel = sessionProfile?.familiarity ? (FAMILIARITY_LABELS[sessionProfile.familiarity] || sessionProfile.familiarity) : '尚未評分';

    bodyEl.innerHTML = `
      <div class="finish-backend-notice">
        ${esc(cfg.finalSubmitNoticeText || DEFAULT_SITE_CONFIG.finalSubmitNoticeText)}
      </div>

      <div class="finish-stat-card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:13.5px;color:var(--navy-900);">本次累計填答統計</strong>
          <span class="badge badge-alias">合計 ${counts.total} 筆</span>
        </div>
        <div class="finish-breakdown-grid">
          <div class="finish-breakdown-cell"><span>新增點位</span><strong>${counts.place}</strong></div>
          <div class="finish-breakdown-cell"><span>補充俗稱別名</span><strong>${counts.alias}</strong></div>
          <div class="finish-breakdown-cell"><span>口述田野備註</span><strong>${counts.note}</strong></div>
          <div class="finish-breakdown-cell"><span>地名認知填答</span><strong>${counts.cognition}</strong></div>
        </div>
      </div>

      <div class="finish-changes-box">
        <div class="finish-changes-head">
          <span>本次變更與填答明細（點擊可返回地圖定位複檢）</span>
        </div>
        <div class="finish-changes-list">${changesHtml}</div>
      </div>

      <div class="finish-identity-card">
        <div class="finish-identity-head">
          <span>填答者身分資訊確認與收集</span>
          <button type="button" id="btn_finish_edit_identity" class="btn btn-secondary btn-sm">${sessionProfile ? '修改完整背景問卷' : '開啟完整背景問卷'}</button>
        </div>
        ${
          sessionProfile
            ? `
              <div class="finish-identity-grid">
                <div><strong>身分別：</strong>${esc(roleLabel)}</div>
                <div><strong>年齡／性別：</strong>${esc(sessionProfile.ageRange)} · ${esc(sessionProfile.gender)}</div>
                <div><strong>常住地區：</strong>${esc(sessionProfile.region)}</div>
                <div><strong>澎湖地名熟悉度：</strong>${esc(famLabel)}</div>
              </div>
            `
            : `
              <div style="font-size:12.5px;color:var(--basalt-700);margin-bottom:8px;">您尚未完成基本背景問卷，可於此快速點選填答者身分：</div>
              <div class="form-row-2">
                <div class="form-group" style="margin-bottom:6px;">
                  <label for="fin_q_role" class="form-label" style="font-size:12px;">填答者身分別</label>
                  <select id="fin_q_role" class="select-control select-sm">
                    <option value="">請選擇…</option>
                    ${Object.entries(roles).map(([k, r]) => `<option value="${esc(k)}">${esc(r.label)}</option>`).join('')}
                  </select>
                </div>
                <div class="form-group" style="margin-bottom:6px;">
                  <label for="fin_q_fam" class="form-label" style="font-size:12px;">澎湖地名熟悉度 (1–5)</label>
                  <select id="fin_q_fam" class="select-control select-sm">
                    <option value="">請選擇…</option>
                    ${Object.entries(FAMILIARITY_LABELS).map(([k, lbl]) => `<option value="${esc(k)}">${esc(lbl)}</option>`).join('')}
                  </select>
                </div>
              </div>
            `
        }
      </div>

      <div class="form-group">
        <label class="radio-label" style="font-weight:700;margin-bottom:8px;">
          <input type="checkbox" id="fin_leave_contact" />
          <span>${esc(cfg.feedbackPromptText || DEFAULT_SITE_CONFIG.feedbackPromptText)}</span>
        </label>
        <div id="fin_contact_box" style="padding:10px 12px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:var(--radius-sm);">
          <div class="form-row-2">
            <div class="form-group" style="margin-bottom:8px;">
              <label for="fin_contact_name" class="form-label" style="font-size:12px;">稱呼／姓名（選填，絕不公開）</label>
              <input id="fin_contact_name" class="input-control input-sm" placeholder="例如：陳先生／匿名" />
            </div>
            <div class="form-group" style="margin-bottom:8px;">
              <label for="fin_email" class="form-label" style="font-size:12px;">電子信箱 Email（選填，僅供研究聯繫）</label>
              <input type="email" id="fin_email" class="input-control input-sm" placeholder="name@example.edu.tw" />
            </div>
          </div>
          <div class="form-group" style="margin-bottom:0;">
            <label for="fin_opinion" class="form-label" style="font-size:12px;">對系統操作、地名調查或澎湖文化見解之建議（選填）</label>
            <textarea id="fin_opinion" class="textarea-control" rows="2" placeholder="歡迎提供田野脈絡補充或研究建議…"></textarea>
          </div>
        </div>
      </div>
      <div id="fin_err" style="color:var(--status-rejected-fg);font-size:12.5px;font-weight:700;min-height:18px;"></div>
    `;

    footEl.innerHTML = `
      <button type="button" id="btn_finish_back" class="btn btn-secondary">返回繼續填答</button>
      <button type="button" id="btn_finish_confirm" class="btn btn-dark">確認完成送出（${counts.total} 筆）</button>
    `;

    $$('[data-jump-pid]', bodyEl).forEach((b) => {
      b.addEventListener('click', () => {
        modal.classList.remove('open');
        selectPlace(b.dataset.jumpPid, true);
      });
    });

    $('#btn_finish_edit_identity').addEventListener('click', () => {
      modal.classList.remove('open');
      openIdentityModal();
    });

    $('#btn_finish_back').addEventListener('click', () => {
      modal.classList.remove('open');
    });

    enhanceMobileSelects(modal);

    $('#btn_finish_confirm').addEventListener('click', async () => {
      if (checkHoneypotTriggered()) return;
      const errEl = $('#fin_err');
      let effectiveProfile = sessionProfile;
      if (!effectiveProfile && $('#fin_q_role')) {
        const qRole = ($('#fin_q_role').value || '').trim();
        const qFam = ($('#fin_q_fam')?.value || '').trim();
        if (qRole) {
          effectiveProfile = {
            id: uid('resp'),
            role: qRole,
            familiarity: qFam || '3',
            ageRange: '未提供',
            gender: '未提供',
            edu: '未提供',
            region: '未提供',
            consent: true
          };
          await ProdStore.submitRespondentSurvey(effectiveProfile, clientSessionId, getHpValue());
          sessionProfile = effectiveProfile;
          sessionConfirmed = true;
          updateIdentityBar();
        }
      }

      const emailVal = ($('#fin_email')?.value || '').trim();
      if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
        errEl.textContent = '請輸入有效的電子信箱格式，或留空略過。';
        return;
      }

      const btn = $('#btn_finish_confirm');
      btn.disabled = true;
      btn.textContent = '資料加密傳送中…';
      try {
        const checkoutRes = await ProdStore.submitSessionCheckout({
          sessionId: clientSessionId,
          profile: effectiveProfile,
          totalCount: counts.total,
          breakdown: counts,
          leaveContact: Boolean($('#fin_leave_contact')?.checked || emailVal || ($('#fin_contact_name')?.value || '').trim() || ($('#fin_opinion')?.value || '').trim()),
          contactName: ($('#fin_contact_name')?.value || '').trim(),
          email: emailVal,
          opinion: ($('#fin_opinion')?.value || '').trim(),
          hp_website: getHpValue()
        });

        if (!checkoutRes || !checkoutRes.ok) {
          errEl.textContent = (checkoutRes && checkoutRes.error) || '確認送出時發生連線問題，請稍後重試。';
          btn.disabled = false;
          btn.textContent = `確認完成送出（${counts.total} 筆）`;
          return;
        }

        state.sessionCheckedOut = true;
        finishThankYouActive = true;
        updateSessionSubmitBar();

        titleEl.textContent = '調查填答已確認送出完成';
        bodyEl.innerHTML = `
          <div class="finish-thank-box">
            <h3>${esc(cfg.thankYouTitle || DEFAULT_SITE_CONFIG.thankYouTitle)}</h3>
            <p>${esc(cfg.thankYouBody || DEFAULT_SITE_CONFIG.thankYouBody)}</p>
          </div>
          <div class="finish-stat-card">
            <div style="font-size:13px;color:var(--basalt-700);">
              本次共確認彙整 <strong>${counts.total} 筆</strong>（新增點位 ${counts.place}、別名俗稱 ${counts.alias}、田野備註 ${counts.note}、地名認知填答 ${counts.cognition}）。
              <br />送出時間（UTC+8）：<strong style="font-family:var(--font-mono);">${esc(checkoutRes.confirmedAt || core.nowISO())}</strong>
            </div>
          </div>
          <p style="font-size:12.5px;color:var(--basalt-500);margin:0;">
            關閉本視窗後頁面將自動重新整理以重設下一輪獨立填答階段；公開圖台資料須經研究團隊檢核核准後方始更新顯示。
          </p>
        `;
        footEl.innerHTML = `
          <button type="button" id="btn_finish_thank_close" class="btn btn-dark">關閉視窗並重新整理</button>
        `;
        $('#btn_finish_thank_close').addEventListener('click', handleFinishModalClose);
      } catch (err) {
        errEl.textContent = '送出過程中斷：' + (err && err.message ? err.message : '未知錯誤');
        btn.disabled = false;
        btn.textContent = `確認完成送出（${counts.total} 筆）`;
      }
    });

    modal.classList.add('open');
  }

  /* ---------- 8 步學術操作導覽 ---------- */
  function getTourSteps() {
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    return Array.isArray(cfg.tourSteps) && cfg.tourSteps.length ? cfg.tourSteps : DEFAULT_SITE_CONFIG.tourSteps;
  }

  function renderTourStep() {
    const steps = getTourSteps();
    if (!steps.length) return;
    if (tourIndex < 0) tourIndex = 0;
    if (tourIndex >= steps.length) tourIndex = steps.length - 1;

    const st = steps[tourIndex];
    const overlay = $('#tour_overlay');
    const spot = $('#tour_spotlight');
    const panel = $('#tour_panel');
    if (!overlay || !spot || !panel) return;

    $('#tour_step_tag').textContent = `${st.stepLabel || `步驟 ${tourIndex + 1}`} (${tourIndex + 1}/${steps.length})`;
    $('#tour_title').textContent = st.title || '';
    $('#tour_body').textContent = st.body || '';
    $('#tour_prev').disabled = tourIndex === 0;
    $('#tour_next').textContent = tourIndex === steps.length - 1 ? '完成導覽' : '下一步';

    const target = st.target ? document.querySelector(st.target) : null;
    if (target && typeof target.getBoundingClientRect === 'function') {
      const r = target.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        spot.classList.remove('centered');
        spot.style.left = `${Math.max(4, r.left - 4)}px`;
        spot.style.top = `${Math.max(4, r.top - 4)}px`;
        spot.style.width = `${r.width + 8}px`;
        spot.style.height = `${r.height + 8}px`;

        const vw = root.innerWidth || 1280;
        const vh = root.innerHeight || 800;
        const pw = Math.min(410, vw - 24);
        let px = r.left > vw * 0.52 ? Math.max(12, r.left - pw - 16) : Math.min(vw - pw - 12, r.right + 16);
        let py = Math.min(vh - 280, Math.max(16, r.top));
        if (vw < 860) {
          px = 12;
          py = vh - 310;
        }
        panel.style.left = `${px}px`;
        panel.style.top = `${Math.max(14, py)}px`;
        panel.style.transform = '';
      } else {
        spot.classList.add('centered');
        panel.style.left = '50%';
        panel.style.top = '50%';
        panel.style.transform = 'translate(-50%, -50%)';
      }
    } else {
      spot.classList.add('centered');
      panel.style.left = '50%';
      panel.style.top = '50%';
      panel.style.transform = 'translate(-50%, -50%)';
    }
    overlay.classList.add('open');
  }

  function closeTour() {
    const overlay = $('#tour_overlay');
    if (overlay) overlay.classList.remove('open');
    try {
      root.localStorage.setItem('penghu_vgi_tour_seen_v1', '1');
    } catch {}
  }

  /* ---------- 行動裝置選單優化與頁籤切換 ---------- */
  function setMobileTab(tab) {
    const shell = $('#app_shell');
    if (!shell) return;
    shell.classList.toggle('mobile-show-panel', tab === 'list' || tab === 'add');
    $$('.mobile-nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.mob === tab));
  }

  function isMobilePickerEnv() {
    const w = root.innerWidth || 1024;
    const coarse = typeof root.matchMedia === 'function' && root.matchMedia('(pointer: coarse)').matches;
    return w <= 860 || coarse;
  }

  function enhanceMobileSelects() {
    // 行動裝置大字級選單已由 PenghuCore.installAcademicMobileSelectPicker() 統一接管
  }

  /* ---------- 系統啟動與事件綁定 ---------- */
  let eventsWired = false;
  function wireEvents() {
    if (eventsWired) return;
    eventsWired = true;

    if ($('#btn_close_notice')) {
      $('#btn_close_notice').addEventListener('click', () => {
        $('#notice_banner').classList.add('hidden');
      });
    }

    const brandBtn = $('#brand_home_btn');
    if (brandBtn) brandBtn.addEventListener('click', backToHome);

    if ($('#btn_open_identity')) $('#btn_open_identity').addEventListener('click', openIdentityModal);
    if ($('#btn_open_stats')) $('#btn_open_stats').addEventListener('click', openStatsModal);
    if ($('#btn_open_privacy')) $('#btn_open_privacy').addEventListener('click', openPrivacyModal);
    if ($('#btn_id_open_privacy')) $('#btn_id_open_privacy').addEventListener('click', openPrivacyModal);
    if ($('#btn_finish_session')) $('#btn_finish_session').addEventListener('click', openFinishModal);
    if ($('#btn_finish_close_x')) $('#btn_finish_close_x').addEventListener('click', handleFinishModalClose);

    $$('[data-close-modal]').forEach((b) => {
      b.addEventListener('click', () => {
        const bd = b.closest('.modal-backdrop');
        if (bd) bd.classList.remove('open');
      });
    });

    // 行動裝置大字級選單關閉按鈕已由 core.js #academic_mobile_select_backdrop 統一處理

    if ($('#btn_search_toggle')) {
      $('#btn_search_toggle').addEventListener('click', () => {
        const bar = $('#map_search_bar');
        bar.classList.toggle('expanded');
        if (bar.classList.contains('expanded') && $('#map_search_input')) {
          $('#map_search_input').focus();
        } else if ($('#map_search_results')) {
          $('#map_search_results').classList.remove('open');
        }
      });
    }
    if ($('#map_search_input')) {
      $('#map_search_input').addEventListener('input', (e) => handleMapSearch(e.target.value));
    }

    if ($('#basemap_thumb_btn')) {
      $('#basemap_thumb_btn').addEventListener('click', () => {
        $('#basemap_menu').classList.toggle('open');
      });
    }
    $$('#basemap_menu .basemap-option').forEach((b) => {
      b.addEventListener('click', () => {
        state.basemap = b.dataset.base;
        if (mapCtrl) mapCtrl.setBasemap(state.basemap);
        renderBasemapThumb();
        $('#basemap_menu').classList.remove('open');
      });
    });

    $$('.viz-mode-btn[data-viz]').forEach((b) => {
      b.addEventListener('click', () => {
        state.vizMode = b.dataset.viz;
        $$('.viz-mode-btn[data-viz]').forEach((x) => x.classList.toggle('active', x === b));
        if (state.vizMode !== 'points' && $('#heatmap_panel')) {
          $('#heatmap_panel').classList.add('visible');
        }
        refreshMapLayers();
      });
    });

    if ($('#btn_toggle_heat_panel')) {
      $('#btn_toggle_heat_panel').addEventListener('click', () => {
        $('#heatmap_panel').classList.toggle('visible');
      });
    }
    if ($('#heat_radius_slider')) {
      $('#heat_radius_slider').addEventListener('input', (e) => {
        state.heatRadius = Number(e.target.value);
        if ($('#heat_radius_val')) $('#heat_radius_val').textContent = `${state.heatRadius} px`;
        refreshMapLayers();
      });
    }

    if ($('#btn_dock_close')) $('#btn_dock_close').addEventListener('click', backToHome);
    if ($('#btn_dock_cancel')) $('#btn_dock_cancel').addEventListener('click', backToHome);
    if ($('#btn_dock_center')) {
      $('#btn_dock_center').addEventListener('click', () => {
        const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
        setDraftCoord(c.lat, c.lng, true);
      });
    }
    if ($('#btn_dock_toggle_coords')) {
      $('#btn_dock_toggle_coords').addEventListener('click', () => {
        state.showManualCoords = !state.showManualCoords;
        if (state.panelView === 'placing') {
          const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
          setDraftCoord(c.lat, c.lng, true);
        } else {
          renderPanel();
        }
      });
    }

    if ($('#btn_open_tour')) {
      $('#btn_open_tour').addEventListener('click', () => {
        tourIndex = 0;
        renderTourStep();
      });
    }
    if ($('#tour_prev')) $('#tour_prev').addEventListener('click', () => { tourIndex--; renderTourStep(); });
    if ($('#tour_next')) {
      $('#tour_next').addEventListener('click', () => {
        const steps = getTourSteps();
        if (tourIndex >= steps.length - 1) closeTour();
        else { tourIndex++; renderTourStep(); }
      });
    }
    if ($('#tour_skip')) $('#tour_skip').addEventListener('click', closeTour);
    if ($('#tour_close_btn')) $('#tour_close_btn').addEventListener('click', closeTour);

    $$('.mobile-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mob = btn.dataset.mob;
        if (mob === 'map') {
          setMobileTab('map');
          if (map) setTimeout(() => map.invalidateSize(), 120);
        } else if (mob === 'list') {
          if (state.panelView === 'placing') state.panelView = 'home';
          renderPanel();
          setMobileTab('list');
        } else if (mob === 'add') {
          enterPlacingMode();
        } else if (mob === 'finish') {
          openFinishModal();
        }
      });
    });

    ProdStore.subscribe(() => {
      updateConnectionIndicator();
      applyConfigTexts();
      refreshMapLayers();
      renderHeatRolePills();
      if (state.panelView === 'home') updateHomeDirectoryListOnly();
      else if (state.panelView === 'detail') renderPanel();
      updateSessionSubmitBar();
    });
  }

  async function boot() {
    wireEvents();
    await ProdStore.init({ role: 'public' });
    updateConnectionIndicator();
    applyConfigTexts();
    updateSessionSubmitBar();
    initMap();
    renderPanel();
    enhanceMobileSelects(document);

    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    let seen = false;
    try {
      seen = root.localStorage.getItem('penghu_vgi_tour_seen_v1') === '1';
    } catch {}
    if (!seen && cfg.autoShowTour !== false && $('#tour_overlay')) {
      tourIndex = 0;
      setTimeout(renderTourStep, 350);
    }
  }

  root.PenghuPublicApp = {
    boot,
    openFinishModal,
    openPrivacyModal,
    openIdentityModal,
    openStatsModal,
    handleFinishModalClose,
    getTourSteps,
    getState: () => state
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { boot(); });
    } else {
      boot();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
