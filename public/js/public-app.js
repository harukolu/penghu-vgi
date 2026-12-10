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
    TOWNSHIPS,
    PENGHU_TOWNSHIP_VIEWS,
    DEFAULT_SITE_CONFIG,
    parseParentheticalAliases,
    getPlaceSourceMeta,
    resolvePublicContributorName,
    normalizePlaceCognition,
    ProdStore,
    uid,
    formatTimeUTC8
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
  let anonModeChosen = false;
  let pendingActionAfterIdentity = null;
  let finishThankYouActive = false;

  const state = {
    panelView: 'home', // 'home' | 'detail' | 'placing' | 'add_place'
    selectedPlaceId: null,
    detailSubView: 'overview', // 'overview' | 'add_variant' | 'add_note'
    editingSubId: null,
    editingPlaceSubId: null,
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
        pill.classList.add('is-err');
        pill.textContent = '尚未設定後端連線';
      } else if (st === 'connected') {
        pill.classList.add('is-ok');
        pill.textContent = mode === 'supabase' ? 'Supabase 即時連線中' : '正式資料庫連線中';
      } else if (st === 'retrying') {
        pill.classList.add('is-warn');
        pill.textContent = '離線暫存重試中';
      } else {
        pill.classList.add('is-err');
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

  function updateAccountBar() {
    const bar = $('#account_status_bar');
    const txt = $('#account_status_text');
    const act = $('#account_status_actions');
    if (!bar || !txt || !act) return;

    if (ProdStore.isUserAuthenticated()) {
      const up = ProdStore.userProfile || {};
      const label = up.displayName || up.email || '研究參與帳號';
      txt.textContent = up.displayName
        ? `帳號：${label}`
        : `帳號：${label}（尚未建立公開顯示名稱）`;
      act.innerHTML = `
        <button type="button" id="btn_open_my_account" class="btn btn-dark btn-sm">我的點位／帳號</button>
        <button type="button" id="btn_quick_logout" class="btn btn-secondary btn-sm">登出</button>
      `;
      if ($('#btn_open_my_account')) {
        $('#btn_open_my_account').addEventListener('click', () => openAccountModal('records'));
      }
      if ($('#btn_quick_logout')) {
        $('#btn_quick_logout').addEventListener('click', async () => {
          await ProdStore.logoutUser();
          const cachedAnon = ProdStore.loadAnonSurveyCache();
          sessionProfile = cachedAnon && cachedAnon.role ? cachedAnon : null;
          sessionConfirmed = Boolean(sessionProfile);
          anonModeChosen = Boolean(sessionConfirmed);
          state.localDraftPlaces = [];
          state.mySessionSubsMap.clear();
          state.mySessionSubIds = [];
          state.myCognitionVotes = {};
          updateAccountBar();
          updateIdentityBar();
          updateSessionSubmitBar();
          refreshMapLayers();
          renderPanel();
          showToast('已登出帳號，切換回訪客模式', 'success');
        });
      }
      return;
    }

    if (sessionConfirmed && sessionProfile) {
      txt.textContent = '匿名填答模式（已記憶身分別問卷）';
      act.innerHTML = `
        <button type="button" id="btn_edit_anon_survey" class="btn btn-secondary btn-sm">修改問卷</button>
        <button type="button" id="btn_open_login" class="btn btn-dark btn-sm">登入／註冊</button>
      `;
      if ($('#btn_edit_anon_survey')) {
        $('#btn_edit_anon_survey').addEventListener('click', openIdentityModal);
      }
      if ($('#btn_open_login')) {
        $('#btn_open_login').addEventListener('click', () => openAccountModal('login'));
      }
      return;
    }

    txt.textContent = '填答模式：可選擇匿名填答，或免費登入（Google／Email）';
    act.innerHTML = `<button type="button" id="btn_open_login" class="btn btn-dark btn-sm">登入／帳號</button>`;
    if ($('#btn_open_login')) {
      $('#btn_open_login').addEventListener('click', () => openAccountModal('choose'));
    }
  }

  function hydrateAccountSubmissions() {
    const liveIds = new Set((ProdStore.places || []).map((p) => p.id));
    state.localDraftPlaces = state.localDraftPlaces.filter((dp) => !liveIds.has(dp.id));

    const mySubs = Array.isArray(ProdStore.myAccountSubs) ? ProdStore.myAccountSubs : [];
    for (const s of mySubs) {
      if (!s || !s.id) continue;
      state.mySessionSubsMap.set(s.id, s);
      if (s.type === 'place' && s.status === 'pending') {
        const d = s.data || {};
        const pid = s.placeId || `crowd-${s.id}`;
        if (liveIds.has(pid)) continue;
        const parsed = parseParentheticalAliases(d.mainName || d.name || '');
        const extraArr = Array.isArray(d.extraAliases) ? d.extraAliases : [];
        const cogn = d.cognition || (d.usage === 'passive' ? 'passive' : 'active');
        const aliases = [
          ...parsed.parenAliases.map((a) => ({ id: uid('al'), name: a, kind: '別名', knowledge: { active: 0, passive: 0, unknown: 0 } })),
          ...extraArr.map((a) => ({ id: uid('al'), name: a, kind: '地方俗稱', knowledge: { active: 0, passive: 0, unknown: 0 } }))
        ];
        const contribName = String(
          d.contributorName || (ProdStore.userProfile && ProdStore.userProfile.displayName) || ''
        ).trim().slice(0, 32);
        const showContrib = d.showContributor !== false;
        const obj = {
          id: pid,
          draftSubId: s.id,
          name: parsed.mainName || d.mainName || d.name || '未命名點位',
          category: d.category || CATEGORIES[0],
          township: d.township || '馬公市',
          system: '群眾外包新增點位',
          lat: Number(d.lat) || 23.565,
          lon: Number(d.lon) || 119.575,
          intro: d.desc || d.intro || '',
          source: 'crowd',
          contributorName: contribName,
          showContributor: showContrib,
          knowledge: {
            active: cogn === 'active' ? 1 : 0,
            passive: cogn === 'passive' ? 1 : 0,
            unknown: cogn === 'unknown' ? 1 : 0
          },
          endorsements: cogn === 'unknown' ? 0 : 1,
          counts: { [(s.profile && s.profile.role) || (sessionProfile && sessionProfile.role) || 'other']: 1 },
          aliases,
          isSessionDraft: true
        };
        const idx = state.localDraftPlaces.findIndex((dp) => dp.id === pid || dp.draftSubId === s.id);
        if (idx >= 0) {
          state.localDraftPlaces[idx] = obj;
        } else {
          state.localDraftPlaces.push(obj);
        }
      }
    }
  }

  async function syncAfterUserLogin(pendingCallback) {
    if (ProdStore.userProfile && !ProdStore.userProfile.surveyCompleted) {
      const existing = (sessionProfile && sessionProfile.role ? sessionProfile : null) || ProdStore.loadAnonSurveyCache();
      if (existing && existing.role) {
        await ProdStore.saveMyProfile({ surveyProfile: existing });
      }
    }
    await ProdStore.claimSessionSubmissions(clientSessionId);
    await ProdStore.loadMyAccount();
    const up = ProdStore.userProfile;
    if (up && up.surveyCompleted && up.surveyProfile && up.surveyProfile.role) {
      sessionProfile = up.surveyProfile;
      sessionConfirmed = true;
    }
    hydrateAccountSubmissions();
    updateAccountBar();
    updateIdentityBar();
    updateSessionSubmitBar();
    refreshMapLayers();
    renderPanel();

    if (!(up && up.displayName)) {
      if (typeof pendingCallback === 'function') {
        pendingActionAfterIdentity = pendingCallback;
      }
      openAccountModal('profile');
      showToast('登入成功！請設定您的公開顯示用使用者名稱', 'success');
      return;
    }

    const modal = $('#account_modal');
    if (modal) modal.classList.remove('open');
    showToast(`歡迎回來，${up.displayName || up.email}`, 'success');
    if (typeof pendingCallback === 'function') {
      if (sessionConfirmed && sessionProfile) {
        pendingCallback();
      } else {
        pendingActionAfterIdentity = pendingCallback;
        openIdentityModal();
      }
    }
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
    const mFin = $('#btn_mobile_nav_finish');
    if (mFin) {
      mFin.classList.toggle('has-items', cnt > 0 && !state.sessionCheckedOut);
      mFin.textContent = cnt > 0 ? `確認送出 (${cnt})` : '確認送出';
    }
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
    if (map && typeof map.fitBounds === 'function') {
      map.fitBounds(PENGHU_FULL_LATLNG_BOUNDS, { padding: [16, 16], animate: false });
    }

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
        setDraftCoord(e.latlng.lat, e.latlng.lng, !isMobilePickerEnv());
      }
    });

    map.on('dragstart', () => {
      if (state.activeTownship) {
        state.activeTownship = '';
        renderTownshipBar();
      }
    });

    map.on('moveend zoomend', () => {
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
      const isSat = state.basemap === 'satellite';
      pv.classList.toggle('is-street-preview', isSat);
      lbl.textContent = isSat ? '電子地圖' : '衛星影像';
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
      const isCrowd = getPlaceSourceMeta(p).isUserAdded;
      const aliasCount = (p.aliases || []).length;
      const labelTxt = `${p.name}${aliasCount > 0 ? ` (+${aliasCount})` : ''}${isMyNew ? ' [本次新增]' : ''}`;

      const marker = L.marker([p.lat, p.lon], {
        icon: L.divIcon({
          className: 'zj-point-icon',
          iconSize: [24, 24],
          iconAnchor: [12, 12],
          html: `<div class="zj-point-circle ${isSel ? 'is-selected' : ''} ${isMyNew ? 'is-pending' : (isCrowd ? 'is-crowd' : '')}"><span class="zj-point-dot"></span></div>`
        })
      });

      marker.bindTooltip(esc(labelTxt), {
        permanent: true,
        direction: 'top',
        offset: [0, -11],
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
  function syncPlacementDock() {
    const dock = $('#map_place_dock');
    const vizDock = $('#map_viz_dock');
    const heading = $('#place_dock_heading');
    const coordEl = $('#place_dock_coord');
    const subEl = $('#place_dock_sub');
    const nextBtn = $('#btn_dock_next');
    const isPlacing = state.panelView === 'placing';

    if (vizDock) vizDock.style.display = isPlacing ? 'none' : '';
    if (!dock) return;
    dock.classList.toggle('visible', isPlacing);
    if (!isPlacing) return;

    if (state.draftCoord && Coord) {
      const c = Coord.format(state.draftCoord.lat, state.draftCoord.lon);
      if (heading) heading.textContent = '已標記新點位位置';
      if (coordEl) coordEl.textContent = `WGS84 ${c.wgs} ｜ TWD97 ${Math.round(c.a119[0])}, ${Math.round(c.a119[1])}`;
      if (subEl) subEl.textContent = '可點選／拖曳地圖微調，確認後請點「下一步」填寫名稱';
      if (nextBtn) nextBtn.disabled = false;
    } else {
      if (heading) heading.textContent = '請點選地圖放置新點位';
      if (coordEl) coordEl.textContent = '尚未定點（點擊地圖或使用目前畫面中心）';
      if (subEl) subEl.textContent = '定位完成後點「下一步」開啟屬性表單';
      if (nextBtn) nextBtn.disabled = true;
    }
  }

  function openAddPlaceForm() {
    if (!state.draftCoord) {
      const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
      setDraftCoord(c.lat, c.lng, false);
    }
    state.panelView = 'add_place';
    const mapaEl = $('#mapa');
    if (mapaEl) mapaEl.classList.remove('placing-cursor');
    syncPlacementDock();
    setMobileTab('list');
    renderPanel();
  }

  function openEditPlaceSub(subId, focusSelector) {
    const sub =
      state.mySessionSubsMap.get(subId) ||
      ProdStore.subs.find((s) => s.id === subId) ||
      (ProdStore.myAccountSubs || []).find((s) => s.id === subId);
    if (!sub || sub.type !== 'place') return;
    if (sub.status !== 'pending') {
      showToast('此新增點位已完成後台審核，無法由公開前台修改。', 'warn');
      return;
    }
    const draftPlace = state.localDraftPlaces.find((dp) => dp.draftSubId === subId || dp.id === sub.placeId);
    const d = sub.data || {};
    const lat = Number(d.lat);
    const lon = Number(d.lon);

    state.editingSubId = null;
    state.editingPlaceSubId = subId;
    state.selectedPlaceId = draftPlace ? draftPlace.id : (sub.placeId || null);
    state.detailSubView = 'overview';
    state.panelView = 'add_place';

    if (isFinite(lat) && isFinite(lon)) {
      setDraftCoord(lat, lon, false);
      if (map) map.flyTo([lat, lon], Math.max(map.getZoom(), 14), { duration: 0.45 });
    }
    setMobileTab('list');
    renderPanel();
    refreshMapLayers();

    if (focusSelector) {
      setTimeout(() => {
        const el = $(focusSelector);
        if (el && typeof el.focus === 'function') el.focus();
      }, 60);
    }
  }

  function proceedToNewPointForm() {
    openAddPlaceForm();
  }

  function setDraftCoord(lat, lon, panToForm) {
    state.draftCoord = { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };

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

    syncPlacementDock();

    if (panToForm && state.panelView === 'placing') {
      openAddPlaceForm();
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
    const mapaEl = $('#mapa');
    if (mapaEl) mapaEl.classList.remove('placing-cursor');
    syncPlacementDock();
  }

  function enterPlacingMode() {
    requireIdentity(() => {
      state.selectedPlaceId = null;
      state.detailSubView = 'overview';
      state.editingSubId = null;
      state.editingPlaceSubId = null;
      state.panelView = 'placing';
      state.draftCoord = null;
      if (placingMarker && map && map.hasLayer(placingMarker)) {
        map.removeLayer(placingMarker);
      }
      placingMarker = null;
      const mapaEl = $('#mapa');
      if (mapaEl) mapaEl.classList.add('placing-cursor');
      syncPlacementDock();
      setMobileTab('map');
      if (map) setTimeout(() => map.invalidateSize(), 100);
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
    state.selectedPlaceId = placeId;
    state.detailSubView = 'overview';
    state.editingSubId = null;
    state.editingPlaceSubId = null;
    state.panelView = 'detail';
    clearPlacingMarker();
    const p = findDisplayPlace(placeId);
    if (p && flyToMap && map) {
      map.flyTo([p.lat, p.lon], Math.max(map.getZoom(), 14), { duration: 0.55 });
    }
    setMobileTab('list');
    renderPanel();
    refreshMapLayers();
  }

  function backToHome() {
    state.selectedPlaceId = null;
    state.detailSubView = 'overview';
    state.editingSubId = null;
    state.editingPlaceSubId = null;
    state.panelView = 'home';
    clearPlacingMarker();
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
      summaryEl.textContent = `範圍內 ${inBounds.length} 處（顯示 ${filtered.length}）`;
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
                ${esc(p.township)} · ${esc(p.category)}${aliases ? ` · 別名：${esc(aliases)}` : ''}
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
            <h2 class="sidebar-section-title">地圖範圍內之地名目錄</h2>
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
          <button type="button" id="btn_placing_back" class="btn btn-secondary btn-sm">‹ 返回地名目錄</button>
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
        setDraftCoord(c.lat, c.lng, false);
        openAddPlaceForm();
      });
      $('#btn_placing_manual').addEventListener('click', () => {
        state.showManualCoords = true;
        if (!state.draftCoord) {
          const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
          setDraftCoord(c.lat, c.lng, false);
        }
        openAddPlaceForm();
      });
      return;
    }

    if (state.panelView === 'add_place') {
      const editingSub = state.editingPlaceSubId
        ? (state.mySessionSubsMap.get(state.editingPlaceSubId) || ProdStore.subs.find((s) => s.id === state.editingPlaceSubId) || (ProdStore.myAccountSubs || []).find((s) => s.id === state.editingPlaceSubId))
        : null;
      const editingData = editingSub && editingSub.data ? editingSub.data : null;
      const draftTarget = state.editingPlaceSubId
        ? state.localDraftPlaces.find((dp) => dp.draftSubId === state.editingPlaceSubId || (editingSub && dp.id === editingSub.placeId))
        : null;

      const dc = state.draftCoord || (editingData ? { lat: Number(editingData.lat), lon: Number(editingData.lon) } : { lat: 23.565, lon: 119.575 });
      const c = Coord.format(dc.lat, dc.lon);
      const initTown = editingData ? (editingData.township || Coord.detectTownship(dc.lat, dc.lon)) : Coord.detectTownship(dc.lat, dc.lon);
      const initCat = editingData ? (editingData.category || CATEGORIES[0]) : CATEGORIES[0];
      const initName = editingData ? (editingData.name || editingData.mainName || '') : '';
      const initAliases = editingData
        ? (Array.isArray(editingData.extraAliases)
            ? editingData.extraAliases.join('、')
            : (editingData.aliases || [])
                .map((a) => (typeof a === 'string' ? a : (a && a.name) || ''))
                .filter((nm) => nm && !(editingData.parenAliases || []).includes(nm))
                .join('、'))
        : '';
      const initCogn = editingData
        ? (editingData.cognition || (editingData.usage === 'passive' ? 'passive' : 'active'))
        : COGNITION_LEVELS[0].key;
      const initIntro = editingData ? (editingData.desc || editingData.intro || '') : '';
      const isEditingPlace = Boolean(editingSub);
      const isAuthedNow = ProdStore.isUserAuthenticated();
      const myDisplayName = isAuthedNow ? String((ProdStore.userProfile && ProdStore.userProfile.displayName) || '').trim() : '';
      const initShowContrib = isAuthedNow
        ? (editingData && typeof editingData.showContributor === 'boolean' ? editingData.showContributor : true)
        : false;
      const contribChoiceHtml = isAuthedNow
        ? `
          <div class="contrib-choice-box">
            <label class="form-label">公開地圖提供者顯示設定</label>
            <div class="radio-inline-group">
              <label class="radio-label">
                <input type="radio" name="np_show_contrib" value="yes" ${initShowContrib ? 'checked' : ''} />
                <span>公開顯示我的名稱（${esc(myDisplayName || '尚未設定名稱，請於帳號設定建立')}）</span>
              </label>
              <label class="radio-label">
                <input type="radio" name="np_show_contrib" value="no" ${!initShowContrib ? 'checked' : ''} />
                <span>以匿名方式顯示</span>
              </label>
            </div>
            <div style="font-size:11.5px;color:var(--basalt-500);margin-top:4px;">註：研究管理後台亦保留統一匿名或全站署名之研究倫理顯示控制權限。</div>
          </div>
        `
        : `
          <div class="contrib-choice-box">
            <label class="form-label">公開地圖提供者顯示設定</label>
            <div style="font-size:12px;color:var(--basalt-700);line-height:1.55;">您目前以匿名身分填答，此新增點位核准後於公開地圖將統一標註為「匿名提供」。</div>
          </div>
        `;

      body.innerHTML = `
        <div class="detail-top-bar" style="gap:6px;flex-wrap:wrap;">
          <button type="button" id="btn_cancel_new_top" class="btn btn-secondary btn-sm">${isEditingPlace && draftTarget ? '‹ 返回點位詳情' : '‹ 返回地名總覽'}</button>
          ${isMobilePickerEnv() ? '<button type="button" id="btn_mobile_repin" class="btn btn-secondary btn-sm">返回地圖微調點位</button>' : ''}
          <span class="badge ${isEditingPlace ? 'badge-source-crowd' : 'badge-alias'}">${isEditingPlace ? '修改本次新增點位' : '新增空間點位'}</span>
        </div>

        <div class="coord-readout-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>空間座標讀數（可拖曳地圖標記微調）</strong>
            <button type="button" id="btn_toggle_manual_coord" class="link-inline-btn">${state.showManualCoords ? '收合手動輸入' : '手動編輯雙坐標'}</button>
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
            <input id="np_name" class="input-control" value="${esc(initName)}" placeholder="例如：菜宅內海口(內垵北港)" required />
          </div>
          <div class="form-group">
            <label for="np_alias" class="form-label">並存別名或地方俗稱（選填，多筆請以頓號「、」分隔）</label>
            <input id="np_alias" class="input-control" value="${esc(initAliases)}" placeholder="例如：頂港仔、舊碼頭邊" />
          </div>
          <div class="form-row-2">
            <div class="form-group">
              <label for="np_town" class="form-label">鄉市別</label>
              <select id="np_town" class="select-control select-sm">
                ${TOWNSHIPS.map((t) => `<option value="${esc(t)}" ${t === initTown ? 'selected' : ''}>${esc(t)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label for="np_cat" class="form-label">地景分類</label>
              <select id="np_cat" class="select-control select-sm">
                ${CATEGORIES.map((k) => `<option value="${esc(k)}" ${k === initCat ? 'selected' : ''}>${esc(k)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">您對此新增地名之使用認知度</label>
            <div class="radio-inline-group">
              ${COGNITION_LEVELS.map((cl) => `
                <label class="radio-label"><input type="radio" name="np_cogn" value="${esc(cl.key)}" ${initCogn === cl.key ? 'checked' : ''} /><span>${esc(cl.label)}</span></label>
              `).join('')}
            </div>
          </div>
          <div class="form-group">
            <label for="np_intro" class="form-label">地名源流、口述典故或田野備註（選填）</label>
            <textarea id="np_intro" class="textarea-control" rows="3" placeholder="可簡述當地人如何稱呼此處、地名典故或使用情景…">${esc(initIntro)}</textarea>
          </div>
          ${contribChoiceHtml}
          <div class="moderation-hint-box">
            填答說明：${isEditingPlace ? '儲存修改後將同步更新您本次待審核紀錄與清冊內容；所有地名填答完成後，請按「確認送出」完成調查回饋。' : '按下儲存後即會納入本次個人填答清冊並送往後台管理員審核；所有地名填答完成後，請按「確認送出」完成調查回饋。'}
          </div>
          <div style="display:flex;gap:8px;">
            <button type="submit" id="btn_submit_new_place" class="btn btn-dark" style="flex:1;">${isEditingPlace ? '儲存點位修改' : '儲存此筆新點位'}</button>
            <button type="button" id="btn_cancel_new_bottom" class="btn btn-secondary">取消</button>
          </div>
        </form>
      `;

      const cancelPlaceEdit = () => {
        if (isEditingPlace && draftTarget) {
          state.editingPlaceSubId = null;
          selectPlace(draftTarget.id, false);
        } else {
          backToHome();
        }
      };
      $('#btn_cancel_new_top').addEventListener('click', cancelPlaceEdit);
      $('#btn_cancel_new_bottom').addEventListener('click', cancelPlaceEdit);
      if ($('#btn_mobile_repin')) {
        $('#btn_mobile_repin').addEventListener('click', () => {
          state.panelView = 'placing';
          syncPlacementDock();
          setMobileTab('map');
          if (map) setTimeout(() => map.invalidateSize(), 100);
        });
      }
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
        const curCoord = state.draftCoord || dc;
        if (curCoord.lat < 23.05 || curCoord.lat > 23.95 || curCoord.lon < 119.15 || curCoord.lon > 119.90) {
          showToast('座標超出澎湖群島調查範圍（約 23.05°–23.95°N, 119.15°–119.90°E），請重新調整定位。', 'warn');
          return;
        }
        const parsed = parseParentheticalAliases(rawName);
        const extraAliasRaw = ($('#np_alias').value || '').trim();
        const extraAliases = extraAliasRaw
          ? extraAliasRaw.split(/[、，,;；/]+/).map((s) => s.trim()).filter(Boolean)
          : [];
        const cognEl = $('input[name="np_cogn"]:checked');
        const cogn = cognEl ? cognEl.value : 'active';
        const isAuthed = ProdStore.isUserAuthenticated();
        const showContribEl = $('input[name="np_show_contrib"]:checked');
        const showContributor = isAuthed ? (!showContribEl || showContribEl.value !== 'no') : false;
        const contributorName = isAuthed
          ? String((ProdStore.userProfile && ProdStore.userProfile.displayName) || '').trim().slice(0, 32)
          : '';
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
            system: '群眾外包新增點位',
            lat: Number(curCoord.lat.toFixed(6)),
            lon: Number(curCoord.lon.toFixed(6)),
            desc: ($('#np_intro').value || '').trim(),
            intro: ($('#np_intro').value || '').trim(),
            usage: cogn === 'passive' ? 'passive' : 'active',
            cognition: cogn,
            showContributor,
            contributorName
          };

          if (editingSub) {
            const updated = await ProdStore.updateSubmissionData(editingSub.id, payload, getHpValue());
            if (!updated) {
              showToast(ProdStore.lastError || '更新此點位內容未能成功同步，請稍後重試。', 'warn');
              return;
            }
            state.mySessionSubsMap.set(editingSub.id, updated);
            state.sessionCheckedOut = false;
            const nextAliases = [
              ...parsed.parenAliases.map((a) => ({ id: uid('al'), name: a, kind: '別名', knowledge: { active: 0, passive: 0, unknown: 0 } })),
              ...extraAliases.map((a) => ({ id: uid('al'), name: a, kind: '地方俗稱', knowledge: { active: 0, passive: 0, unknown: 0 } }))
            ];
            if (draftTarget) {
              draftTarget.name = parsed.mainName;
              draftTarget.category = payload.category;
              draftTarget.township = payload.township;
              draftTarget.system = payload.system;
              draftTarget.lat = payload.lat;
              draftTarget.lon = payload.lon;
              draftTarget.intro = payload.intro;
              draftTarget.source = 'crowd';
              draftTarget.contributorName = contributorName;
              draftTarget.showContributor = showContributor;
              draftTarget.knowledge = {
                active: cogn === 'active' ? 1 : 0,
                passive: cogn === 'passive' ? 1 : 0,
                unknown: cogn === 'unknown' ? 1 : 0
              };
              draftTarget.endorsements = cogn === 'unknown' ? 0 : 1;
              draftTarget.aliases = nextAliases;
            }
            state.editingPlaceSubId = null;
            clearPlacingMarker();
            updateSessionSubmitBar();
            showToast(`已更新點位「${parsed.mainName}」內容`, 'success');
            if (draftTarget) selectPlace(draftTarget.id, true);
            else backToHome();
            return;
          }

          const sub = await ProdStore.submitForReview('place', payload, sessionProfile, null, clientSessionId, getHpValue());
          if (!sub || !sub.synced) {
            showToast((sub && sub.error) || '資料傳送尚未成功，請檢查網路連線後重試。', 'warn');
            return;
          }

          state.mySessionSubIds.push(sub.id);
          state.mySessionSubsMap.set(sub.id, sub);
          const draftPlace = {
            id: sub.placeId || uid('pl_draft'),
            draftSubId: sub.id,
            name: parsed.mainName,
            category: payload.category,
            township: payload.township,
            system: payload.system,
            lat: payload.lat,
            lon: payload.lon,
            intro: payload.intro,
            source: 'crowd',
            contributorName,
            showContributor,
            knowledge: { active: cogn === 'active' ? 1 : 0, passive: cogn === 'passive' ? 1 : 0, unknown: cogn === 'unknown' ? 1 : 0 },
            endorsements: cogn === 'unknown' ? 0 : 1,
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

      if (state.detailSubView === 'add_variant') {
        const editingSub = state.editingSubId
          ? (state.mySessionSubsMap.get(state.editingSubId) || ProdStore.subs.find((s) => s.id === state.editingSubId) || (ProdStore.myAccountSubs || []).find((s) => s.id === state.editingSubId))
          : null;
        const ed = editingSub && editingSub.type === 'alias' ? (editingSub.data || {}) : null;
        const initKind = ed ? (ed.kind || '地方俗稱') : '地方俗稱';
        const initVarName = ed ? (ed.name || ed.aliasName || '') : '';
        const initUsage = ed ? (ed.usage === 'passive' ? 'passive' : 'active') : 'active';
        const initVarNote = ed ? (ed.note || '') : '';
        const isEditingVar = Boolean(ed);

        body.innerHTML = `
          <div class="detail-top-bar">
            <button type="button" id="btn_subview_back" class="btn btn-secondary btn-sm">‹ 返回點位詳情</button>
            <span class="badge ${isEditingVar ? 'badge-source-crowd' : 'badge-alias'}">${isEditingVar ? '修改地名變體／俗稱' : '新增地名變體／俗稱'}</span>
          </div>
          <div class="toponym-entry-card" style="padding-top:4px;">
            <h2 class="toponym-title" style="font-size:17px;">${isEditingVar ? '修改' : '為'}「${esc(p.name)}」${isEditingVar ? '已補充之別名或地方俗稱' : '補充並存別名或地方俗稱'}</h2>
            <p style="font-size:12.5px;color:var(--basalt-500);margin:4px 0 0;">歡迎記錄當地漁民、長輩或社群對此空間點位之不同稱呼與口語慣用語。</p>
          </div>
          <form id="form_add_variant" style="margin-top:12px;">
            <div class="form-group">
              <label for="sv_var_kind" class="form-label">名實性質</label>
              <select id="sv_var_kind" class="select-control">
                <option value="地方俗稱" ${initKind === '地方俗稱' ? 'selected' : ''}>地方俗稱（口語慣稱／在地別稱）</option>
                <option value="別名" ${initKind === '別名' ? 'selected' : ''}>並存別名（文獻別稱／舊稱）</option>
              </select>
            </div>
            <div class="form-group">
              <label for="sv_var_name" class="form-label">地名變體或俗稱內容 *</label>
              <input id="sv_var_name" class="input-control" value="${esc(initVarName)}" placeholder="例如：內垵北港、菜宅邊" required />
            </div>
            <div class="form-group">
              <label class="form-label">您對此稱呼之使用情形</label>
              <div class="radio-inline-group">
                <label class="radio-label"><input type="radio" name="sv_var_usage" value="active" ${initUsage === 'active' ? 'checked' : ''} /><span>平常會使用或主動提及</span></label>
                <label class="radio-label"><input type="radio" name="sv_var_usage" value="passive" ${initUsage === 'passive' ? 'checked' : ''} /><span>聽過但較少使用</span></label>
              </div>
            </div>
            <div class="form-group">
              <label for="sv_var_note" class="form-label">語境說明、世代差異或口述來源（選填）</label>
              <textarea id="sv_var_note" class="textarea-control" rows="3" placeholder="例如：長輩或討海人習慣這樣稱呼…">${esc(initVarNote)}</textarea>
            </div>
            <div class="moderation-hint-box">
              ${isEditingVar ? '修改後將同步更新後台待審核佇列與您本次填答清冊內之內容。' : '提交後將先行保留於後台待審核佇列，並即時累計至您本次填答紀錄清冊。'}
            </div>
            <div style="display:flex;gap:8px;">
              <button type="submit" id="btn_submit_variant" class="btn btn-dark" style="flex:1;">${isEditingVar ? '儲存修改' : '儲存並計入本次清冊'}</button>
              <button type="button" id="btn_cancel_subview" class="btn btn-secondary">取消</button>
            </div>
          </form>
        `;
        const goOverview = () => {
          state.editingSubId = null;
          state.detailSubView = 'overview';
          renderPanel();
        };
        $('#btn_subview_back').addEventListener('click', goOverview);
        $('#btn_cancel_subview').addEventListener('click', goOverview);
        enhanceMobileSelects(body);
        $('#form_add_variant').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          if (checkHoneypotTriggered()) return;
          const kind = $('#sv_var_kind').value;
          const aliasName = ($('#sv_var_name').value || '').trim();
          const note = ($('#sv_var_note').value || '').trim();
          const usage = $('input[name="sv_var_usage"]:checked')?.value || 'active';
          if (!aliasName) { showToast('請輸入要補充的地名別名或俗稱', 'warn'); return; }
          const btn = $('#btn_submit_variant');
          btn.disabled = true;
          try {
            if (isEditingVar && editingSub) {
              const updated = await ProdStore.updateSubmissionData(
                editingSub.id,
                { name: aliasName, aliasName, targetName: p.name, kind, usage, cognition: usage, note },
                getHpValue()
              );
              if (!updated) {
                showToast(ProdStore.lastError || '更新未能成功同步，請檢查連線後再試。', 'warn');
                return;
              }
              state.mySessionSubsMap.set(editingSub.id, updated);
              state.sessionCheckedOut = false;
              updateSessionSubmitBar();
              showToast(`已更新「${aliasName}」內容`, 'success');
              goOverview();
              return;
            }

            const sub = await ProdStore.submitForReview(
              'alias',
              { name: aliasName, aliasName, targetName: p.name, kind, usage, cognition: usage, note },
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
            showToast(`已成功補充「${aliasName}」並計入本次填答清冊`, 'success');
            goOverview();
          } finally {
            btn.disabled = false;
          }
        });
        return;
      }

      if (state.detailSubView === 'add_note') {
        const editingSub = state.editingSubId
          ? (state.mySessionSubsMap.get(state.editingSubId) || ProdStore.subs.find((s) => s.id === state.editingSubId) || (ProdStore.myAccountSubs || []).find((s) => s.id === state.editingSubId))
          : null;
        const ed = editingSub && editingSub.type === 'note' ? (editingSub.data || {}) : null;
        const initNoteTxt = ed ? (ed.note || '') : '';
        const isEditingNote = Boolean(ed);

        body.innerHTML = `
          <div class="detail-top-bar">
            <button type="button" id="btn_subview_back" class="btn btn-secondary btn-sm">‹ 返回點位詳情</button>
            <span class="badge ${isEditingNote ? 'badge-source-crowd' : 'badge-alias'}">${isEditingNote ? '修改地名源流與田野備註' : '新增地名源流與田野備註'}</span>
          </div>
          <div class="toponym-entry-card" style="padding-top:4px;">
            <h2 class="toponym-title" style="font-size:17px;">${isEditingNote ? '修改' : '為'}「${esc(p.name)}」${isEditingNote ? '已提交之田野備註' : '補充地名源流與田野備註'}</h2>
            <p style="font-size:12.5px;color:var(--basalt-500);margin:4px 0 0;">歡迎記載地名命名由來、自然地景演變、地方記憶或訪談摘要。</p>
          </div>
          <form id="form_add_note" style="margin-top:12px;">
            <div class="form-group">
              <label for="sv_note_text" class="form-label">地名源流、口述典故或田野考察內容 *</label>
              <textarea id="sv_note_text" class="textarea-control" rows="4" placeholder="請描述此地名之由來、空間界線認知或地方文化典故…" required>${esc(initNoteTxt)}</textarea>
            </div>
            <div class="moderation-hint-box">
              ${isEditingNote ? '修改後將同步更新後台待審核佇列與您本次填答清冊內之內容。' : '提交後將先行保留於後台待審核佇列，並即時累計至您本次填答紀錄清冊。'}
            </div>
            <div style="display:flex;gap:8px;">
              <button type="submit" id="btn_submit_note" class="btn btn-dark" style="flex:1;">${isEditingNote ? '儲存備註修改' : '儲存備註並計入清冊'}</button>
              <button type="button" id="btn_cancel_subview" class="btn btn-secondary">取消</button>
            </div>
          </form>
        `;
        const goOverview = () => {
          state.editingSubId = null;
          state.detailSubView = 'overview';
          renderPanel();
        };
        $('#btn_subview_back').addEventListener('click', goOverview);
        $('#btn_cancel_subview').addEventListener('click', goOverview);
        $('#form_add_note').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          if (checkHoneypotTriggered()) return;
          const noteTxt = ($('#sv_note_text').value || '').trim();
          if (!noteTxt) { showToast('請輸入地名源流或田野備註內容', 'warn'); return; }
          const btn = $('#btn_submit_note');
          btn.disabled = true;
          try {
            if (isEditingNote && editingSub) {
              const updated = await ProdStore.updateSubmissionData(
                editingSub.id,
                { targetName: p.name, note: noteTxt, kind: '田野備註' },
                getHpValue()
              );
              if (!updated) {
                showToast(ProdStore.lastError || '更新未能成功同步，請檢查連線後再試。', 'warn');
                return;
              }
              state.mySessionSubsMap.set(editingSub.id, updated);
              state.sessionCheckedOut = false;
              updateSessionSubmitBar();
              showToast('已更新田野備註內容', 'success');
              goOverview();
              return;
            }

            const sub = await ProdStore.submitForReview(
              'note',
              { targetName: p.name, note: noteTxt, kind: '田野備註' },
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
            showToast('已記錄田野備註並計入本次填答清冊', 'success');
            goOverview();
          } finally {
            btn.disabled = false;
          }
        });
        return;
      }

      normalizePlaceCognition(p);
      const srcMeta = getPlaceSourceMeta(p);
      const pk = p.knowledge || { active: 0, passive: 0, unknown: 0 };
      const c = Coord.format(p.lat, p.lon);
      const roles = getRolesMap();
      const roleCounts = p.counts || {};
      const mainVoteKey = `${p.id}:main`;
      const isDraftPlace = Boolean(p.isSessionDraft && p.draftSubId);
      const draftSubObj = isDraftPlace
        ? (state.mySessionSubsMap.get(p.draftSubId) || ProdStore.subs.find((s) => s.id === p.draftSubId) || (ProdStore.myAccountSubs || []).find((s) => s.id === p.draftSubId))
        : null;
      const myMainVote = isDraftPlace
        ? ((draftSubObj && draftSubObj.data && draftSubObj.data.cognition) || (pk.active ? 'active' : pk.passive ? 'passive' : 'unknown'))
        : (state.myCognitionVotes[mainVoteKey]?.level || '');

      const myPendingSubs = Array.from(state.mySessionSubsMap.values()).filter(
        (s) => s && s.placeId === p.id && s.status !== 'rejected' && s.status !== 'approved'
      );
      const myPendingAliases = myPendingSubs.filter(
        (s) => s.type === 'alias' && !(p.aliases || []).some((a) => a.name === (s.data && (s.data.name || s.data.aliasName)))
      );
      const myPendingNotes = myPendingSubs.filter((s) => s.type === 'note');
      const introTrim = String(p.intro || '').trim();
      const rawApprovedNotes = Array.isArray(p.notes) ? p.notes : [];
      const approvedNotes = srcMeta.isUserAdded && introTrim
        ? rawApprovedNotes.filter((n) => String(typeof n === 'string' ? n : (n && (n.note || n.text)) || '').trim() !== introTrim)
        : rawApprovedNotes;

      body.innerHTML = `
        <div class="detail-top-bar" style="gap:6px;flex-wrap:wrap;">
          <button type="button" id="btn_detail_back" class="btn btn-secondary btn-sm">‹ 返回地名總覽</button>
          <div style="display:flex;align-items:center;gap:6px;">
            ${isDraftPlace ? '<button type="button" id="btn_edit_draft_place" class="btn btn-dark btn-sm">修改點位內容</button>' : ''}
            <span class="input-freq-badge">累計 ${ProdStore.totalCount(p)} 筆</span>
          </div>
        </div>

        <div class="detail-meta-strip">
          <span class="badge badge-alias">${esc(p.township)}</span>
          <span class="badge badge-alias">${esc(p.category)}</span>
          <span class="badge badge-alias">${esc(p.system)}</span>
          ${srcMeta.isUserAdded ? `<span class="badge badge-contributor">提供者：${esc(resolvePublicContributorName(p, (ProdStore.config && ProdStore.config.publicContributorDisplayMode) || 'user_choice') || '匿名提供')}</span>` : ''}
          ${isDraftPlace ? '<span class="badge badge-pending">待後台審核（可修改）</span>' : ''}
        </div>

        <div class="toponym-entry-card">
          <div class="toponym-heading-row">
            <h2 class="toponym-title">${esc(p.name)}</h2>
            <span class="badge ${srcMeta.isUserAdded ? 'badge-source-crowd' : (srcMeta.code === 'nsa' ? 'badge-approved' : srcMeta.badgeClass)}">${esc(srcMeta.publicBadge)}</span>
          </div>
          <div class="cogn-vote-block">
            <div class="cogn-header-row">
              <strong>對此稱呼之地名認知度填答（請點選）：</strong>
              <span class="cogn-stat-summary">慣用 ${pk.active || 0} ／ 曾聞 ${pk.passive || 0} ／ 未聞 ${pk.unknown || 0}</span>
            </div>
            <div class="cogn-btn-group">
              ${COGNITION_LEVELS.map((cl) => {
                const isMine = myMainVote === cl.key;
                const displayNum = isDraftPlace ? (isMine ? 1 : 0) : ((pk[cl.key] || 0) + (isMine ? 1 : 0));
                const selCls = isMine ? `is-${cl.key}` : '';
                return `
                  <button type="button" class="cogn-btn ${selCls}" data-vote-target="main" data-vote-id="${esc(p.id)}" data-vote-name="${esc(p.name)}" data-vote-lvl="${esc(cl.key)}">
                    <span>${esc(cl.label)}</span>
                    <span class="cogn-num">${displayNum}</span>
                  </button>
                `;
              }).join('')}
            </div>
            ${myMainVote ? `<div class="cogn-my-note">本次已填答：${esc(COGNITION_LEVELS.find((x) => x.key === myMainVote)?.label || myMainVote)}（點選其他選項可即時更新）</div>` : ''}
          </div>
        </div>

        <div style="margin-top:10px;">
          <div class="sidebar-section-head">
            <h3 class="sidebar-section-title">並存別名與地方俗稱（${(p.aliases || []).length + myPendingAliases.length} 筆）</h3>
            ${isDraftPlace ? '<button type="button" id="btn_draft_edit_alias" class="link-inline-btn">修改別名／俗稱</button>' : ''}
          </div>
          ${
            (p.aliases || []).length || myPendingAliases.length
              ? (p.aliases || [])
                  .map((a) => {
                    if (isDraftPlace) {
                      return `
                        <div class="toponym-entry-card" style="background:var(--sand-50);border-color:var(--basalt-200);padding:9px 11px;border-radius:var(--radius-sm);margin-top:6px;">
                          <div class="toponym-heading-row">
                            <strong style="font-size:15px;color:var(--basalt-900);">${esc(a.name)}</strong>
                            <span class="badge ${a.kind === '別名' ? 'badge-alias' : 'badge-pending'}">${esc(a.kind || '地方俗稱')}</span>
                          </div>
                        </div>
                      `;
                    }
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
                            <span>對此稱呼之地名認知度填答：</span>
                            <span class="cogn-stat-summary">慣用 ${ak.active || 0} ／ 曾聞 ${ak.passive || 0} ／ 未聞 ${ak.unknown || 0}</span>
                          </div>
                          <div class="cogn-btn-group">
                            ${COGNITION_LEVELS.map((cl) => {
                              const isMine = myAlVote === cl.key;
                              const displayNum = (ak[cl.key] || 0) + (isMine ? 1 : 0);
                              const selCls = isMine ? `is-${cl.key}` : '';
                              return `
                                <button type="button" class="cogn-btn ${selCls}" data-vote-target="alias" data-vote-id="${esc(a.id || a.name)}" data-vote-name="${esc(a.name)}" data-vote-lvl="${esc(cl.key)}">
                                  <span>${esc(cl.label)}</span>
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
                  .join('') +
                myPendingAliases
                  .map((s) => {
                    const d = s.data || {};
                    const aNm = d.name || d.aliasName || '';
                    return `
                      <div class="toponym-entry-card" style="background:var(--navy-50);border-color:var(--navy-100);padding:10px 12px;border-radius:var(--radius-sm);margin-top:6px;">
                        <div class="toponym-heading-row">
                          <strong style="font-size:15.5px;color:var(--basalt-900);">${esc(aNm)}</strong>
                          <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;">
                            <span class="badge badge-pending">本次填答（待審核）</span>
                            <span class="badge ${d.kind === '別名' ? 'badge-alias' : 'badge-approved'}">${esc(d.kind || '地方俗稱')}</span>
                            <button type="button" class="btn btn-secondary btn-sm" data-edit-alias-sub="${esc(s.id)}">修改</button>
                          </div>
                        </div>
                        ${d.note ? `<p class="bullet-note">${esc(d.note)}</p>` : ''}
                      </div>
                    `;
                  })
                  .join('')
              : '<div style="padding:10px 12px;font-size:12.5px;color:var(--basalt-500);background:var(--sand-50);border-radius:var(--radius-sm);">目前尚無別名或地方俗稱紀錄。</div>'
          }
        </div>

        ${
          p.intro
            ? `<div class="nsa-intro-card ${srcMeta.isUserAdded ? 'is-crowd-intro' : ''}">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
                  <strong>${esc(srcMeta.introHeading)}</strong>
                  ${isDraftPlace ? '<button type="button" id="btn_draft_edit_intro" class="link-inline-btn">修改說明</button>' : ''}
                </div>
                <div>${esc(p.intro)}</div>
              </div>`
            : ''
        }

        <div style="margin-top:12px;">
          <div class="sidebar-section-head">
            <h3 class="sidebar-section-title">地名源流與田野備註（${approvedNotes.length + myPendingNotes.length} 筆）</h3>
          </div>
          ${
            approvedNotes.length || myPendingNotes.length
              ? approvedNotes
                  .map((n) => `<p class="bullet-note">${esc(typeof n === 'string' ? n : (n && (n.note || n.text)) || '')}</p>`)
                  .join('') +
                myPendingNotes
                  .map((s) => `
                    <div class="nsa-intro-card" style="margin:6px 0 0;background:var(--navy-50);border-color:var(--navy-100);">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
                        <span class="badge badge-pending">本次填答（待審核備註）</span>
                        <button type="button" class="btn btn-secondary btn-sm" data-edit-note-sub="${esc(s.id)}">修改</button>
                      </div>
                      <div>${esc((s.data && s.data.note) || '')}</div>
                    </div>
                  `)
                  .join('')
              : '<div style="padding:9px 11px;font-size:12.5px;color:var(--basalt-500);background:var(--sand-50);border-radius:var(--radius-sm);">尚無田野源流補充紀要。</div>'
          }
        </div>

        <div class="coord-readout-card" style="margin-top:14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>空間座標與填答身分別統計</strong>
            <button type="button" id="btn_copy_coord" class="link-inline-btn">複製雙坐標</button>
          </div>
          <div class="coord-grid">
            <span>WGS84: ${c.wgs}</span>
            <span>TWD97 119°: ${Math.round(c.a119[0])}, ${Math.round(c.a119[1])}</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;padding-top:8px;border-top:1px dashed var(--basalt-200);">
            ${['resident', 'tourist', 'scholar', 'other']
              .map((rk) => {
                const rm = roles[rk] || { shortLabel: rk };
                const cnt = Number(roleCounts[rk] || 0);
                return `<span class="badge badge-role-${esc(rk)}">${esc(rm.shortLabel || rm.label || rk)} ${cnt} 筆</span>`;
              })
              .join('')}
          </div>
        </div>

        <div class="detail-action-stack">
          ${
            isDraftPlace
              ? `<button type="button" id="btn_edit_draft_place_bottom" class="btn btn-dark btn-block">修改本次新增點位（名稱、別名、座標、分類與說明）</button>`
              : `<button type="button" id="btn_detail_add_variant" class="btn btn-dark btn-block">＋ 新增地名變體／地方俗稱</button>
                 <button type="button" id="btn_detail_add_note" class="btn btn-secondary btn-block">＋ 新增地名源流與田野備註</button>`
          }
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

      if (isDraftPlace) {
        if ($('#btn_edit_draft_place')) {
          $('#btn_edit_draft_place').addEventListener('click', () => openEditPlaceSub(p.draftSubId, '#np_name'));
        }
        if ($('#btn_edit_draft_place_bottom')) {
          $('#btn_edit_draft_place_bottom').addEventListener('click', () => openEditPlaceSub(p.draftSubId, '#np_name'));
        }
        if ($('#btn_draft_edit_alias')) {
          $('#btn_draft_edit_alias').addEventListener('click', () => openEditPlaceSub(p.draftSubId, '#np_alias'));
        }
        if ($('#btn_draft_edit_intro')) {
          $('#btn_draft_edit_intro').addEventListener('click', () => openEditPlaceSub(p.draftSubId, '#np_intro'));
        }
      }

      if ($('#btn_detail_add_variant')) {
        $('#btn_detail_add_variant').addEventListener('click', () => {
          requireIdentity(() => {
            state.editingSubId = null;
            state.detailSubView = 'add_variant';
            renderPanel();
          });
        });
      }
      if ($('#btn_detail_add_note')) {
        $('#btn_detail_add_note').addEventListener('click', () => {
          requireIdentity(() => {
            state.editingSubId = null;
            state.detailSubView = 'add_note';
            renderPanel();
          });
        });
      }

      $$('[data-edit-alias-sub]', body).forEach((b) => {
        b.addEventListener('click', () => {
          state.editingSubId = b.dataset.editAliasSub;
          state.detailSubView = 'add_variant';
          renderPanel();
        });
      });
      $$('[data-edit-note-sub]', body).forEach((b) => {
        b.addEventListener('click', () => {
          state.editingSubId = b.dataset.editNoteSub;
          state.detailSubView = 'add_note';
          renderPanel();
        });
      });

      $$('.cogn-btn', body).forEach((btn) => {
        btn.addEventListener('click', () => {
          requireIdentity(async () => {
            if (checkHoneypotTriggered()) return;
            const targetType = btn.dataset.voteTarget;
            const targetId = btn.dataset.voteId;
            const targetName = btn.dataset.voteName;
            const level = btn.dataset.voteLvl;

            if (isDraftPlace) {
              if (myMainVote === level) {
                showToast(`您已於本輪填答過「${targetName}」`, 'success');
                return;
              }
              const updated = await ProdStore.updateSubmissionData(
                p.draftSubId,
                { cognition: level, usage: level === 'passive' ? 'passive' : 'active' },
                getHpValue()
              );
              if (!updated) {
                showToast(ProdStore.lastError || '更新此名稱認知度未能成功同步，請稍後重試。', 'warn');
                return;
              }
              p.knowledge = {
                active: level === 'active' ? 1 : 0,
                passive: level === 'passive' ? 1 : 0,
                unknown: level === 'unknown' ? 1 : 0
              };
              p.endorsements = level === 'unknown' ? 0 : 1;
              state.mySessionSubsMap.set(p.draftSubId, updated);
              state.sessionCheckedOut = false;
              updateSessionSubmitBar();
              showToast(`已將「${targetName}」認知度更新為：${COGNITION_LEVELS.find((x) => x.key === level)?.shortLabel || level}`, 'success');
              renderPanel();
              return;
            }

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
                showToast(ProdStore.lastError || '更新此名稱認知度未能成功同步，請稍後重試。', 'warn');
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
    const bodyEl = $('#identity_modal_body');
    if (!modal || !bodyEl) return;
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    const roles = getRolesMap();

    let selectedRole = sessionProfile ? sessionProfile.role : '';
    let selectedFam = sessionProfile ? String(sessionProfile.familiarity || '') : '';
    const savedLangs = sessionProfile && sessionProfile.lang
      ? String(sessionProfile.lang).split(/[、,]+/).map((s) => s.trim()).filter(Boolean)
      : ['華語（國語）'];

    const langOpts = [
      '華語（國語）',
      '澎湖腔臺灣閩南語（海口腔／內垵腔等）',
      '臺灣閩南語（其他腔調）',
      '英語／其他外語'
    ];
    const genderOpts = ['女性', '男性', '其他／多元性別', '不願透露'];
    const eduOpts = ['高中職以下', '專科／大學', '碩士', '博士'];
    const regionOpts = ['澎湖縣（本島／離島）', '臺灣本島北中南東', '金門／馬祖', '海外／外籍'];
    const famBtns = [
      { v: '1', label: '1 極不熟悉' },
      { v: '2', label: '2 略知一二' },
      { v: '3', label: '3 普通' },
      { v: '4', label: '4 相當熟悉' },
      { v: '5', label: '5 非常熟悉' }
    ];

    bodyEl.innerHTML = `
      <p id="ui_survey_intro" style="font-size:13px;color:var(--basalt-700);line-height:1.65;margin:0 0 14px;">
        ${esc(cfg.surveyIntroText || DEFAULT_SITE_CONFIG.surveyIntroText)}
      </p>

      <div class="form-group">
        <label class="form-label">一、填答者身分別 *（必選）</label>
        <div id="role_grid" class="role-grid">
          ${Object.entries(roles)
            .map(([k, r]) => `
              <div class="role-option-card ${selectedRole === k ? 'selected' : ''}" data-role="${esc(k)}">
                <div class="role-option-title">${esc(r.label)}</div>
                <div class="role-option-desc">${esc(r.desc)}</div>
              </div>
            `)
            .join('')}
        </div>
      </div>

      <div id="role_subfields_wrap" style="margin-bottom:14px;padding:11px 13px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:var(--radius-sm);"></div>

      <div class="form-group" style="margin-bottom:10px;">
        <label class="form-label" style="margin-bottom:10px;">二、受訪者基本人口統計變項 *</label>
        <div class="form-row-2">
          <div class="form-group">
            <label for="sv_age_range" class="form-label" style="font-size:12.5px;">1. 年齡區間 *</label>
            <select id="sv_age_range" class="select-control">
              <option value="">請選擇…</option>
              ${AGE_RANGES.map((a) => `<option value="${esc(a)}" ${sessionProfile?.ageRange === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label for="sv_gender" class="form-label" style="font-size:12.5px;">2. 生理／認同性別 *</label>
            <select id="sv_gender" class="select-control">
              <option value="">請選擇…</option>
              ${genderOpts.map((g) => `<option value="${esc(g)}" ${sessionProfile?.gender === g ? 'selected' : ''}>${esc(g)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label for="sv_edu" class="form-label" style="font-size:12.5px;">3. 最高教育程度 *</label>
            <select id="sv_edu" class="select-control">
              <option value="">請選擇…</option>
              ${eduOpts.map((ed) => `<option value="${esc(ed)}" ${sessionProfile?.edu === ed ? 'selected' : ''}>${esc(ed)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label for="sv_region" class="form-label" style="font-size:12.5px;">4. 目前主要常住地區 *</label>
            <select id="sv_region" class="select-control">
              <option value="">請選擇…</option>
              ${regionOpts.map((rg) => `<option value="${esc(rg)}" ${sessionProfile?.region === rg ? 'selected' : ''}>${esc(rg)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" style="font-size:12.5px;">5. 平日接觸或使用語言（可複選）</label>
          <div class="radio-inline-group">
            ${langOpts.map((lg) => `
              <label class="radio-label"><input type="checkbox" name="sv_lang" value="${esc(lg)}" ${savedLangs.includes(lg) ? 'checked' : ''} /><span>${esc(lg)}</span></label>
            `).join('')}
          </div>
        </div>

        <div class="form-group" style="margin-bottom:6px;">
          <label class="form-label" style="font-size:12.5px;">6. 對澎湖群島傳統地名與歷史聚落之熟悉程度 *</label>
          <div id="likert_fam" class="likert-row">
            ${famBtns.map((fb) => `
              <button type="button" class="likert-btn ${selectedFam === fb.v ? 'selected' : ''}" data-fam="${esc(fb.v)}">${esc(fb.label)}</button>
            `).join('')}
          </div>
        </div>
      </div>

      <div style="padding:10px 12px;background:var(--navy-50);border:1px solid var(--navy-100);border-radius:var(--radius-sm);">
        <label class="radio-label" style="align-items:flex-start;line-height:1.55;">
          <input type="checkbox" id="sv_consent" style="margin-top:3px;" ${sessionProfile?.consent ? 'checked' : ''} />
          <span>
            <span id="ui_survey_consent">${esc(cfg.surveyConsentText || DEFAULT_SITE_CONFIG.surveyConsentText)}</span>
            <button type="button" id="btn_id_open_privacy" class="link-inline-btn" style="margin-left:4px;">檢視完整隱私權與研究倫理聲明</button>
          </span>
        </label>
      </div>
    `;

    const renderRoleSpecific = () => {
      const box = $('#role_subfields_wrap');
      if (!box) return;
      if (selectedRole === 'resident') {
        box.innerHTML = `
          <div class="form-row-2">
            <div class="form-group" style="margin-bottom:0;">
              <label for="rv_town" class="form-label" style="font-size:12.5px;">設籍／主要居住鄉市 *</label>
              <select id="rv_town" class="select-control">
                <option value="">請選擇…</option>
                ${TOWNSHIPS.map((t) => `<option value="${esc(t)}" ${sessionProfile?.township === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group" style="margin-bottom:0;">
              <label for="rv_years" class="form-label" style="font-size:12.5px;">居住澎湖年資 *</label>
              <select id="rv_years" class="select-control">
                <option value="">請選擇…</option>
                ${['5 年以下', '5–15 年', '16–30 年', '30 年以上（世居）'].map((y) => `<option value="${esc(y)}" ${sessionProfile?.yearsRange === y ? 'selected' : ''}>${esc(y)}</option>`).join('')}
              </select>
            </div>
          </div>
        `;
      } else if (selectedRole === 'tourist') {
        box.innerHTML = `
          <div class="form-group" style="margin-bottom:0;">
            <label for="tv_visits" class="form-label" style="font-size:12.5px;">累計造訪澎湖次數 *</label>
            <select id="tv_visits" class="select-control">
              <option value="">請選擇…</option>
              ${['初次造訪（第 1 次）', '第 2–3 次', '4 次以上（深度重遊）'].map((v) => `<option value="${esc(v)}" ${sessionProfile?.visits === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
            </select>
          </div>
        `;
      } else if (selectedRole === 'scholar') {
        box.innerHTML = `
          <div class="form-row-2">
            <div class="form-group" style="margin-bottom:0;">
              <label for="sc_org" class="form-label" style="font-size:12.5px;">所屬學術／研究機構 *</label>
              <input id="sc_org" class="input-control" value="${esc(sessionProfile?.org || '')}" placeholder="例如：國立臺灣師範大學地理系" />
            </div>
            <div class="form-group" style="margin-bottom:0;">
              <label for="sc_field" class="form-label" style="font-size:12.5px;">研究專長領域 *</label>
              <input id="sc_field" class="input-control" value="${esc(sessionProfile?.field || '')}" placeholder="例如：歷史地理、地名學" />
            </div>
          </div>
        `;
      } else if (selectedRole === 'other') {
        box.innerHTML = `
          <div class="form-group" style="margin-bottom:0;">
            <label for="ot_desc" class="form-label" style="font-size:12.5px;">身分與澎湖關聯說明 *</label>
            <input id="ot_desc" class="input-control" value="${esc(sessionProfile?.desc || '')}" placeholder="例如：旅外澎湖鄉親、文史導覽員" />
          </div>
        `;
      } else {
        box.innerHTML = '<div style="font-size:12.5px;color:var(--basalt-500);">請先點選上方「填答者身分別」卡片，系統將展開對應補充題項。</div>';
      }
      enhanceMobileSelects(box);
    };

    renderRoleSpecific();

    $$('#role_grid .role-option-card', bodyEl).forEach((c) => {
      c.addEventListener('click', () => {
        selectedRole = c.dataset.role;
        $$('#role_grid .role-option-card', bodyEl).forEach((x) => x.classList.toggle('selected', x === c));
        renderRoleSpecific();
      });
    });

    $$('#likert_fam .likert-btn', bodyEl).forEach((b) => {
      b.addEventListener('click', () => {
        selectedFam = b.dataset.fam;
        $$('#likert_fam .likert-btn', bodyEl).forEach((x) => x.classList.toggle('selected', x === b));
      });
    });

    if ($('#btn_id_open_privacy')) {
      $('#btn_id_open_privacy').addEventListener('click', openPrivacyModal);
    }

    if ($('#identity_form_err')) $('#identity_form_err').textContent = '';
    enhanceMobileSelects(modal);
    modal.classList.add('open');

    if ($('#btn_submit_identity')) {
      $('#btn_submit_identity').onclick = async () => {
        if (checkHoneypotTriggered()) return;
        const val = (id) => ($('#' + id)?.value || '').trim();
        const errEl = $('#identity_form_err');
        if (errEl) errEl.textContent = '';

        if (!selectedRole) { if (errEl) errEl.textContent = '請選擇「填答者身分別」。'; return; }
        if (selectedRole === 'resident' && (!val('rv_town') || !val('rv_years'))) {
          if (errEl) errEl.textContent = '請填寫設籍／居住鄉市與居住澎湖年資。'; return;
        }
        if (selectedRole === 'tourist' && !val('tv_visits')) {
          if (errEl) errEl.textContent = '請選擇累計造訪澎湖次數。'; return;
        }
        if (selectedRole === 'scholar' && (!val('sc_org') || !val('sc_field'))) {
          if (errEl) errEl.textContent = '請填寫所屬學術機構與研究專長領域。'; return;
        }
        if (selectedRole === 'other' && !val('ot_desc')) {
          if (errEl) errEl.textContent = '請填寫身分與澎湖關聯說明。'; return;
        }
        if (!val('sv_age_range') || !val('sv_gender') || !val('sv_edu') || !val('sv_region')) {
          if (errEl) errEl.textContent = '請完整填寫年齡區間、性別、最高教育程度與常住地區。'; return;
        }
        if (!selectedFam) { if (errEl) errEl.textContent = '請點選澎湖地名熟悉程度量表（1 至 5）。'; return; }
        if (!$('#sv_consent') || !$('#sv_consent').checked) {
          if (errEl) errEl.textContent = '請勾選研究倫理與知情同意聲明。'; return;
        }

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
            lang: $$('input[name="sv_lang"]:checked', bodyEl).map((x) => x.value).join('、') || '華語（國語）',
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
            if (errEl) errEl.textContent = (res && res.error) || '儲存填答者基本問卷失敗，請檢查連線後再試。';
            return;
          }

          sessionProfile = nextProfile;
          sessionConfirmed = true;
          state.sessionCheckedOut = false;
          if (!ProdStore.isUserAuthenticated()) {
            anonModeChosen = true;
            ProdStore.saveAnonSurveyCache(nextProfile);
          }
          modal.classList.remove('open');
          updateIdentityBar();
          updateAccountBar();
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
  }

  function requireIdentity(fn) {
    if (sessionConfirmed && sessionProfile) {
      fn();
      return;
    }
    pendingActionAfterIdentity = fn;
    if (ProdStore.isUserAuthenticated() || anonModeChosen) {
      openIdentityModal();
    } else {
      openAccountModal('choose');
    }
  }

  /* ---------- 匿名／登入與個人點位管理視窗（Google / Email） ---------- */
  function openAccountModal(initialTab) {
    const modal = $('#account_modal');
    const titleEl = $('#account_modal_title');
    const bodyEl = $('#account_modal_body');
    const footEl = $('#account_modal_footer');
    const errEl = $('#account_form_err');
    if (!modal || !titleEl || !bodyEl || !footEl) return;

    closeTour();
    let tab = initialTab || (ProdStore.isUserAuthenticated() ? 'records' : 'choose');
    let recordFilter = 'all';
    let didRefreshRecords = false;

    const closeModal = () => modal.classList.remove('open');

    const renderAcc = () => {
      const authed = ProdStore.isUserAuthenticated();
      if (authed && !['profile', 'records'].includes(tab)) tab = 'profile';
      if (!authed && !['choose', 'login', 'register'].includes(tab)) tab = 'choose';
      if (errEl) errEl.textContent = '';

      if (!authed) {
        const isSupa = ProdStore.backendMode === 'supabase';
        const tabsHtml = `
          <div class="account-tabs">
            <button type="button" class="account-tab-btn ${tab === 'choose' ? 'active' : ''}" data-acc-tab="choose">選擇填答方式</button>
            <button type="button" class="account-tab-btn ${tab === 'login' ? 'active' : ''}" data-acc-tab="login">登入帳號</button>
            <button type="button" class="account-tab-btn ${tab === 'register' ? 'active' : ''}" data-acc-tab="register">免費註冊</button>
          </div>
        `;
        const googleBlock = `
          <div class="form-group">
            <button type="button" id="btn_google_oauth" class="btn-google-oauth" ${isSupa ? '' : 'disabled'}>
              ${isSupa ? '使用 Google 帳號免費登入' : 'Google 帳號登入（需雲端 Supabase 模式）'}
            </button>
            ${
              isSupa
                ? '<div style="font-size:11.5px;color:var(--basalt-500);margin-top:4px;">透過 Google 安全驗證後自動導回本調查系統，無需額外密碼。</div>'
                : '<div style="font-size:11.5px;color:var(--basalt-500);margin-top:4px;">目前為本機伺服器模式，請使用下方 Email 帳號登入／註冊，或直接匿名填答；部署至 GitHub + Supabase 後即全面支援 Google 登入。</div>'
            }
          </div>
        `;

        if (tab === 'choose') {
          titleEl.textContent = '請選擇匿名填答或登入帳號';
          bodyEl.innerHTML = `
            ${tabsHtml}
            <p style="font-size:13px;color:var(--basalt-700);line-height:1.65;margin:0 0 10px;">
              開始新增地名點位或填答認知度前，您可以自由選擇以<strong>匿名身分</strong>快速填寫，或使用<strong>免費帳號（Google／Email）</strong>保留個人點位與審核進度；帳號問卷僅需填寫一次即可重複使用。
            </p>
            <div class="account-choice-grid">
              <div class="account-choice-card">
                <div>
                  <h4>匿名直接填答</h4>
                  <p>無需註冊帳號即可填答與標記點位；基本背景問卷完成後將暫存於本機瀏覽器，同一瀏覽器無需重複填寫問卷。</p>
                </div>
                <button type="button" id="btn_choose_anon" class="btn btn-secondary btn-block">以匿名身分開始</button>
              </div>
              <div class="account-choice-card is-highlight">
                <div>
                  <h4>免費登入／註冊帳號</h4>
                  <p>支援 Google 與 Email。可自訂公開顯示名稱、跨裝置保存您新增的點位資料，隨時追蹤審核狀態與編輯待審點位。</p>
                </div>
                <button type="button" id="btn_choose_login" class="btn btn-dark btn-block">登入／免費註冊</button>
              </div>
            </div>
          `;
          footEl.innerHTML = `<button type="button" class="btn btn-secondary" data-acc-close>稍後決定</button>`;
        } else if (tab === 'login') {
          titleEl.textContent = '登入個人帳號（Google／Email）';
          bodyEl.innerHTML = `
            ${tabsHtml}
            ${googleBlock}
            <div class="or-divider">或使用 Email 信箱密碼登入</div>
            <form id="form_acc_login">
              <div class="form-group">
                <label for="acc_login_email" class="form-label">電子信箱 *</label>
                <input id="acc_login_email" type="email" class="input-control" placeholder="name@example.com" required />
              </div>
              <div class="form-group">
                <label for="acc_login_pass" class="form-label">密碼 *</label>
                <input id="acc_login_pass" type="password" class="input-control" placeholder="請輸入帳號密碼" required />
              </div>
              <div style="display:flex;flex-direction:column;gap:8px;">
                <button type="submit" id="btn_acc_login_submit" class="btn btn-dark btn-block">立即登入</button>
                ${isSupa ? '<button type="button" id="btn_send_magic_link" class="btn btn-secondary btn-block">寄送免密碼一次登入連結至上述信箱</button>' : ''}
              </div>
            </form>
          `;
          footEl.innerHTML = `
            <button type="button" id="btn_acc_go_reg" class="btn btn-secondary">尚未有帳號？免費註冊</button>
            <button type="button" class="btn btn-secondary" data-acc-close>取消</button>
          `;
        } else {
          titleEl.textContent = '免費註冊帳號（保留點位紀錄）';
          bodyEl.innerHTML = `
            ${tabsHtml}
            ${googleBlock}
            <div class="or-divider">或免費建立 Email 帳號</div>
            <form id="form_acc_register">
              <div class="form-group">
                <label for="acc_reg_name" class="form-label">自訂使用者名稱（選填，公開點位署名使用）</label>
                <input id="acc_reg_name" class="input-control" maxlength="32" placeholder="例如：澎湖阿明、菊島觀察員（可稍後再設）" />
              </div>
              <div class="form-group">
                <label for="acc_reg_email" class="form-label">電子信箱 *（僅供帳號驗證與查閱個人紀錄，絕不公開）</label>
                <input id="acc_reg_email" type="email" class="input-control" placeholder="name@example.com" required />
              </div>
              <div class="form-group">
                <label for="acc_reg_pass" class="form-label">設定密碼 *（至少 8 個字元）</label>
                <input id="acc_reg_pass" type="password" class="input-control" minlength="8" placeholder="請設定 8 字元以上密碼" required />
              </div>
              <button type="submit" id="btn_acc_reg_submit" class="btn btn-dark btn-block">建立免費帳號並登入</button>
            </form>
          `;
          footEl.innerHTML = `
            <button type="button" id="btn_acc_go_login" class="btn btn-secondary">已有帳號？返回登入</button>
            <button type="button" class="btn btn-secondary" data-acc-close>取消</button>
          `;
        }
      } else {
        const up = ProdStore.userProfile || {};
        const subs = Array.isArray(ProdStore.myAccountSubs) ? ProdStore.myAccountSubs : [];
        const roles = getRolesMap();
        const roleTxt = up.surveyCompleted && up.surveyProfile && up.surveyProfile.role
          ? ((roles[up.surveyProfile.role] && roles[up.surveyProfile.role].label) || up.surveyProfile.role)
          : '';
        const tabsHtml = `
          <div class="account-tabs">
            <button type="button" class="account-tab-btn ${tab === 'records' ? 'active' : ''}" data-acc-tab="records">我的點位與填答紀錄（${subs.length}）</button>
            <button type="button" class="account-tab-btn ${tab === 'profile' ? 'active' : ''}" data-acc-tab="profile">使用者名稱與基本問卷</button>
          </div>
        `;

        if (tab === 'profile') {
          titleEl.textContent = '個人帳號與使用者名稱設定';
          bodyEl.innerHTML = `
            ${tabsHtml}
            ${
              !up.displayName
                ? '<div class="moderation-hint-box" style="margin-bottom:12px;">您尚未建立「使用者名稱」。設定名稱後，日後新增點位時可自行決定是否於公開地圖顯示此名稱。</div>'
                : ''
            }
            <div style="padding:10px 12px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:var(--radius-sm);margin-bottom:12px;font-size:12.5px;line-height:1.65;">
              <div><strong>登入方式：</strong>${up.provider === 'google' ? 'Google 帳號驗證' : 'Email 帳號驗證'}</div>
              ${up.email ? `<div><strong>電子信箱：</strong>${esc(up.email)}（僅內部帳戶管理，絕不對外揭露）</div>` : ''}
            </div>
            <form id="form_acc_profile" style="margin-bottom:14px;">
              <div class="form-group">
                <label for="acc_profile_name" class="form-label">公開／顯示用使用者名稱（最多 32 字元）</label>
                <div style="display:flex;gap:8px;align-items:center;">
                  <input id="acc_profile_name" class="input-control" maxlength="32" value="${esc(up.displayName || '')}" placeholder="例如：澎湖阿明" style="flex:1;" />
                  <button type="submit" id="btn_acc_save_name" class="btn btn-dark">儲存名稱</button>
                </div>
              </div>
            </form>
            <div style="padding:11px 13px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:var(--radius-sm);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
              <div style="font-size:12.5px;line-height:1.55;">
                <strong>受訪者背景問卷狀態：</strong>
                ${
                  roleTxt
                    ? `<span class="badge badge-approved">已完成（${esc(roleTxt)}，免重複填寫）</span>`
                    : '<span class="badge badge-pending">尚未填寫（填妥一次即永久記憶）</span>'
                }
              </div>
              <button type="button" id="btn_acc_edit_survey" class="btn btn-secondary btn-sm">${roleTxt ? '修改背景問卷' : '立即填寫問卷'}</button>
            </div>
          `;
          footEl.innerHTML = `
            <button type="button" id="btn_acc_logout" class="btn btn-secondary" style="margin-right:auto;">登出帳號</button>
            <button type="button" class="btn btn-dark" data-acc-close>完成關閉</button>
          `;
        } else {
          titleEl.textContent = '我的點位與填答紀錄查詢';
          const filteredSubs = recordFilter === 'all' ? subs : subs.filter((s) => s.status === recordFilter);
          bodyEl.innerHTML = `
            ${tabsHtml}
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn-sm ${recordFilter === 'all' ? 'btn-dark' : 'btn-secondary'}" data-rec-filter="all">全部 (${subs.length})</button>
                <button type="button" class="btn btn-sm ${recordFilter === 'pending' ? 'btn-dark' : 'btn-secondary'}" data-rec-filter="pending">待審核 (${subs.filter((s) => s.status === 'pending').length})</button>
                <button type="button" class="btn btn-sm ${recordFilter === 'approved' ? 'btn-dark' : 'btn-secondary'}" data-rec-filter="approved">已核准 (${subs.filter((s) => s.status === 'approved').length})</button>
                <button type="button" class="btn btn-sm ${recordFilter === 'rejected' ? 'btn-dark' : 'btn-secondary'}" data-rec-filter="rejected">已退回 (${subs.filter((s) => s.status === 'rejected').length})</button>
              </div>
              <button type="button" id="btn_acc_refresh_recs" class="btn btn-secondary btn-sm">重新整理</button>
            </div>
            <div style="max-height:50vh;overflow-y:auto;">
              ${
                filteredSubs.length
                  ? filteredSubs
                      .map((s) => {
                        const d = s.data || {};
                        const stBadge = s.status === 'approved'
                          ? '<span class="badge badge-approved">已核准入庫</span>'
                          : s.status === 'rejected'
                            ? '<span class="badge badge-rejected">已退回</span>'
                            : '<span class="badge badge-pending">待審核</span>';
                        const tpLbl = s.type === 'place'
                          ? '新增空間點位'
                          : s.type === 'alias'
                            ? (d.kind || '地名變體／俗稱')
                            : s.type === 'note'
                              ? '田野備註'
                              : '認知度填答';
                        const titleTxt = d.mainName || d.name || d.aliasName || d.targetName || s.placeId || '填答紀錄';
                        const canLocate = Boolean(s.placeId && findDisplayPlace(s.placeId));
                        const canEdit = s.status === 'pending' && ['place', 'alias', 'note'].includes(s.type);
                        const contribPref = s.type === 'place'
                          ? (d.showContributor === false ? '公開顯示偏好：匿名顯示' : `公開顯示偏好：署名「${esc(d.contributorName || up.displayName || '未命名')}」`)
                          : '';
                        return `
                          <div class="my-sub-card">
                            <div class="my-sub-meta">
                              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                                ${stBadge}
                                <span class="badge ${s.type === 'place' ? 'badge-source-crowd' : 'badge-alias'}">${esc(tpLbl)}</span>
                              </div>
                              <span style="font-family:var(--font-mono);">${esc(formatTimeUTC8(s.updatedAt || s.createdAt))}</span>
                            </div>
                            <div style="font-size:14px;font-weight:700;color:var(--basalt-900);margin-bottom:3px;">${esc(titleTxt)}</div>
                            ${s.type === 'place' ? `<div style="font-size:12px;color:var(--basalt-700);margin-bottom:4px;">${esc(d.township || '')} · ${esc(d.category || '')}${contribPref ? ` · ${contribPref}` : ''}</div>` : ''}
                            ${d.desc || d.intro || d.note ? `<div style="font-size:12.5px;color:var(--basalt-700);margin-bottom:4px;">${esc(d.desc || d.intro || d.note)}</div>` : ''}
                            ${s.status === 'rejected' && s.reviewNote ? `<div style="font-size:12px;color:var(--status-rejected-fg);margin-top:4px;">退回原因：${esc(s.reviewNote)}</div>` : ''}
                            ${
                              canLocate || canEdit
                                ? `<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap;">
                                    ${canEdit ? `<button type="button" class="btn btn-dark btn-sm" data-acc-edit-sub="${esc(s.id)}">修改內容</button>` : ''}
                                    ${canLocate ? `<button type="button" class="btn btn-secondary btn-sm" data-acc-jump-pid="${esc(s.placeId)}">地圖定位檢視</button>` : ''}
                                  </div>`
                                : ''
                            }
                          </div>
                        `;
                      })
                      .join('')
                  : '<div style="padding:18px;text-align:center;color:var(--basalt-500);font-size:13px;">目前尚無符合條件之個人點位與填答紀錄。</div>'
              }
            </div>
          `;
          footEl.innerHTML = `
            <button type="button" id="btn_acc_logout" class="btn btn-secondary" style="margin-right:auto;">登出帳號</button>
            <button type="button" class="btn btn-dark" data-acc-close>完成關閉</button>
          `;
        }
      }

      // Wire events
      $$('[data-acc-close]', modal).forEach((b) =>
        b.addEventListener('click', () => {
          closeModal();
          if (typeof pendingActionAfterIdentity === 'function') {
            const fn = pendingActionAfterIdentity;
            pendingActionAfterIdentity = null;
            if (sessionConfirmed && sessionProfile) {
              fn();
            } else if (ProdStore.isUserAuthenticated()) {
              pendingActionAfterIdentity = fn;
              openIdentityModal();
            }
          }
        })
      );
      $$('[data-acc-tab]', bodyEl).forEach((b) => {
        b.addEventListener('click', () => {
          tab = b.dataset.accTab;
          renderAcc();
        });
      });

      if ($('#btn_choose_anon')) {
        $('#btn_choose_anon').addEventListener('click', () => {
          anonModeChosen = true;
          closeModal();
          updateAccountBar();
          if (sessionConfirmed && sessionProfile) {
            const fn = pendingActionAfterIdentity;
            pendingActionAfterIdentity = null;
            if (typeof fn === 'function') fn();
          } else {
            openIdentityModal();
          }
        });
      }
      if ($('#btn_choose_login')) {
        $('#btn_choose_login').addEventListener('click', () => {
          tab = 'login';
          renderAcc();
        });
      }
      if ($('#btn_acc_go_reg')) {
        $('#btn_acc_go_reg').addEventListener('click', () => {
          tab = 'register';
          renderAcc();
        });
      }
      if ($('#btn_acc_go_login')) {
        $('#btn_acc_go_login').addEventListener('click', () => {
          tab = 'login';
          renderAcc();
        });
      }

      if ($('#btn_google_oauth')) {
        $('#btn_google_oauth').addEventListener('click', async () => {
          const res = await ProdStore.startGoogleLogin();
          if (res && !res.ok && errEl) errEl.textContent = res.error || '無法啟動 Google 登入。';
        });
      }

      if ($('#btn_send_magic_link')) {
        $('#btn_send_magic_link').addEventListener('click', async () => {
          const email = ($('#acc_login_email')?.value || '').trim();
          const res = await ProdStore.sendEmailMagicLink(email);
          if (!res || !res.ok) {
            if (errEl) errEl.textContent = (res && res.error) || '寄送登入連結失敗。';
            return;
          }
          if (errEl) errEl.textContent = '';
          showToast('已寄送一次登入驗證信至您的信箱，請於信箱點擊連結完成登入。', 'success');
        });
      }

      if ($('#form_acc_login')) {
        $('#form_acc_login').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const email = ($('#acc_login_email')?.value || '').trim();
          const pass = $('#acc_login_pass')?.value || '';
          const btn = $('#btn_acc_login_submit');
          if (btn) btn.disabled = true;
          try {
            const res = await ProdStore.loginWithEmail(email, pass);
            if (!res || !res.ok) {
              if (errEl) errEl.textContent = (res && res.error) || '登入失敗。';
              return;
            }
            const nextFn = pendingActionAfterIdentity;
            pendingActionAfterIdentity = null;
            await syncAfterUserLogin(nextFn);
          } finally {
            if (btn) btn.disabled = false;
          }
        });
      }

      if ($('#form_acc_register')) {
        $('#form_acc_register').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const displayName = ($('#acc_reg_name')?.value || '').trim();
          const email = ($('#acc_reg_email')?.value || '').trim();
          const pass = $('#acc_reg_pass')?.value || '';
          const btn = $('#btn_acc_reg_submit');
          if (btn) btn.disabled = true;
          try {
            const res = await ProdStore.registerWithEmail(email, pass, displayName);
            if (!res || !res.ok) {
              if (errEl) errEl.textContent = (res && res.error) || '註冊失敗。';
              return;
            }
            if (res.needsEmailConfirm) {
              showToast(res.message || '註冊成功，請至信箱點擊啟用信件後登入。', 'success');
              tab = 'login';
              renderAcc();
              if (errEl) errEl.textContent = res.message || '';
              return;
            }
            const nextFn = pendingActionAfterIdentity;
            pendingActionAfterIdentity = null;
            await syncAfterUserLogin(nextFn);
          } finally {
            if (btn) btn.disabled = false;
          }
        });
      }

      if ($('#form_acc_profile')) {
        $('#form_acc_profile').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const nextName = ($('#acc_profile_name')?.value || '').trim();
          const btn = $('#btn_acc_save_name');
          if (btn) btn.disabled = true;
          try {
            const res = await ProdStore.saveMyProfile({ displayName: nextName });
            if (!res || !res.ok) {
              if (errEl) errEl.textContent = (res && res.error) || '儲存使用者名稱失敗。';
              return;
            }
            hydrateAccountSubmissions();
            updateAccountBar();
            renderPanel();
            showToast(nextName ? `已儲存使用者名稱「${nextName}」` : '已清除公開顯示名稱', 'success');
            renderAcc();
          } finally {
            if (btn) btn.disabled = false;
          }
        });
      }

      if ($('#btn_acc_edit_survey')) {
        $('#btn_acc_edit_survey').addEventListener('click', () => {
          closeModal();
          openIdentityModal();
        });
      }

      if ($('#btn_acc_logout')) {
        $('#btn_acc_logout').addEventListener('click', async () => {
          await ProdStore.logoutUser();
          const cachedAnon = ProdStore.loadAnonSurveyCache();
          sessionProfile = cachedAnon && cachedAnon.role ? cachedAnon : null;
          sessionConfirmed = Boolean(sessionProfile);
          anonModeChosen = Boolean(sessionConfirmed);
          state.localDraftPlaces = [];
          state.mySessionSubsMap.clear();
          state.mySessionSubIds = [];
          state.myCognitionVotes = {};
          updateAccountBar();
          updateIdentityBar();
          updateSessionSubmitBar();
          refreshMapLayers();
          renderPanel();
          closeModal();
          showToast('已登出帳號，切換回訪客檢視', 'success');
        });
      }

      $$('[data-rec-filter]', bodyEl).forEach((b) => {
        b.addEventListener('click', () => {
          recordFilter = b.dataset.recFilter || 'all';
          renderAcc();
        });
      });

      if ($('#btn_acc_refresh_recs')) {
        $('#btn_acc_refresh_recs').addEventListener('click', async () => {
          await ProdStore.loadMyAccount();
          hydrateAccountSubmissions();
          renderAcc();
          showToast('已更新個人點位與審核狀態', 'success');
        });
      }

      $$('[data-acc-jump-pid]', bodyEl).forEach((b) => {
        b.addEventListener('click', () => {
          closeModal();
          selectPlace(b.dataset.accJumpPid, true);
        });
      });

      $$('[data-acc-edit-sub]', bodyEl).forEach((b) => {
        b.addEventListener('click', () => {
          const sid = b.dataset.accEditSub;
          const sub = (ProdStore.myAccountSubs || []).find((x) => x.id === sid) || state.mySessionSubsMap.get(sid);
          if (!sub) return;
          closeModal();
          state.mySessionSubsMap.set(sub.id, sub);
          hydrateAccountSubmissions();
          if (sub.type === 'place') {
            openEditPlaceSub(sub.id, '#np_name');
          } else if (sub.type === 'alias' && sub.placeId && findDisplayPlace(sub.placeId)) {
            selectPlace(sub.placeId, true);
            state.editingSubId = sub.id;
            state.detailSubView = 'add_variant';
            renderPanel();
          } else if (sub.type === 'note' && sub.placeId && findDisplayPlace(sub.placeId)) {
            selectPlace(sub.placeId, true);
            state.editingSubId = sub.id;
            state.detailSubView = 'add_note';
            renderPanel();
          }
        });
      });

      if (authed && tab === 'records' && !didRefreshRecords) {
        didRefreshRecords = true;
        ProdStore.loadMyAccount().then(() => {
          hydrateAccountSubmissions();
          if (modal.classList.contains('open') && tab === 'records') renderAcc();
        });
      }
    };

    renderAcc();
    modal.classList.add('open');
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
        <p>系統遵循學術研究倫理規範：您可自由選擇匿名參與或登入免費 Google／Email 帳號以保留個人點位與追蹤審核進度；電子信箱、年齡區間、常住縣市、澎湖地名熟悉度及完訪意見僅保存於受控研究管理端資料庫，<strong>絕不對外公開電子信箱或敏感人口變項</strong>。登入者於新增點位時可自行設定是否於公開地圖顯示自訂使用者名稱（研究管理者亦得依研究倫理規範統一調整全站公開匿名或署名呈現模式）。所有時間紀錄統一採用台灣標準時間（UTC+8）。</p>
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

    closeTour();
    if ($('#finish_form_err')) $('#finish_form_err').textContent = '';

    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    const roles = getRolesMap();
    const { items, counts } = summarizeSessionSubs();

    finishThankYouActive = false;
    titleEl.textContent = '確認送出本次填答紀錄';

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
            const canEdit = s.status === 'pending' && ['place', 'alias', 'note'].includes(s.type);
            return `
              <div class="finish-change-row">
                <div class="finish-change-main">
                  <span class="finish-change-idx">#${idx + 1}</span>
                  <div class="finish-change-body">${desc}</div>
                </div>
                ${
                  canEdit || canJump
                    ? `<div style="display:flex;gap:5px;flex-shrink:0;">
                        ${canEdit ? `<button type="button" class="btn btn-secondary btn-sm finish-change-edit" data-edit-sub="${esc(s.id)}">修改</button>` : ''}
                        ${canJump ? `<button type="button" class="btn btn-secondary btn-sm finish-change-jump" data-jump-pid="${esc(s.placeId)}">前往檢視</button>` : ''}
                      </div>`
                    : ''
                }
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12.5px;color:var(--basalt-500);padding:6px 0;">本次尚未操作點位新增或名稱認知度填答，您仍可直接完成基本身分問卷或回饋意見送出。</div>';

    const curRole = sessionProfile?.role || '';
    const roleLabel = roles[curRole]?.label || '尚未設定';
    const famLabel = sessionProfile?.familiarity ? (FAMILIARITY_LABELS[sessionProfile.familiarity] || sessionProfile.familiarity) : '尚未評分';

    bodyEl.innerHTML = `
      <div class="finish-thank-box">
        <h3>感謝參與澎湖活地名空間調查</h3>
        <p>${esc(cfg.thankYouBody || DEFAULT_SITE_CONFIG.thankYouBody)}</p>
      </div>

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
          <div class="finish-breakdown-cell"><span>地名變體／俗稱</span><strong>${counts.alias}</strong></div>
          <div class="finish-breakdown-cell"><span>源流與田野備註</span><strong>${counts.note}</strong></div>
          <div class="finish-breakdown-cell"><span>地名認知填答</span><strong>${counts.cognition}</strong></div>
        </div>
      </div>

      <div class="finish-changes-box">
        <div class="finish-changes-head">
          <span>本次變更與填答明細（點擊可返回地圖複檢或修改）</span>
        </div>
        <div class="finish-changes-list">${changesHtml}</div>
      </div>

      <div class="finish-identity-card">
        <div class="finish-identity-head">
          <span>填答者身分資訊確認與收集</span>
          <button type="button" id="btn_finish_open_identity" class="btn btn-secondary btn-sm">${sessionProfile ? '修改完整背景問卷' : '開啟完整背景問卷'}</button>
        </div>
        ${
          sessionProfile
            ? `
              <div class="finish-identity-grid">
                <div><strong>身分別：</strong>${esc(roleLabel)}</div>
                <div><strong>年齡／性別：</strong>${esc(sessionProfile.ageRange || '未提供')} · ${esc(sessionProfile.gender || '未提供')}</div>
                <div><strong>常住地區：</strong>${esc(sessionProfile.region || '未提供')}</div>
                <div><strong>澎湖地名熟悉度：</strong>${esc(famLabel)}</div>
              </div>
            `
            : `
              <div style="font-size:12.5px;color:var(--basalt-700);margin-bottom:8px;">若尚未填寫完整背景問卷，可於此快速選填身分與熟悉度：</div>
              <div class="form-row-3">
                <div class="form-group" style="margin-bottom:6px;">
                  <label for="fin_quick_role" class="form-label" style="font-size:12px;">填答者身分別</label>
                  <select id="fin_quick_role" class="select-control select-sm">
                    <option value="">請選擇…</option>
                    ${Object.entries(roles).map(([k, r]) => `<option value="${esc(k)}">${esc(r.shortLabel || r.label)}</option>`).join('')}
                  </select>
                </div>
                <div class="form-group" style="margin-bottom:6px;">
                  <label for="fin_quick_age" class="form-label" style="font-size:12px;">年齡區間</label>
                  <select id="fin_quick_age" class="select-control select-sm">
                    <option value="">請選擇…</option>
                    ${AGE_RANGES.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('')}
                  </select>
                </div>
                <div class="form-group" style="margin-bottom:6px;">
                  <label for="fin_quick_fam" class="form-label" style="font-size:12px;">地名熟悉度</label>
                  <select id="fin_quick_fam" class="select-control select-sm">
                    <option value="">請選擇…</option>
                    ${Object.entries(FAMILIARITY_LABELS).map(([k, lbl]) => `<option value="${esc(k)}">${esc(lbl)}</option>`).join('')}
                  </select>
                </div>
              </div>
            `
        }
      </div>

      <div class="finish-identity-card">
        <div style="font-size:13.5px;font-weight:700;color:var(--navy-900);margin-bottom:8px;">
          ${esc(cfg.feedbackPromptText || DEFAULT_SITE_CONFIG.feedbackPromptText)}
        </div>
        <div class="radio-inline-group" style="margin-bottom:6px;">
          <label class="radio-label"><input type="radio" name="fin_contact_choice" value="no" checked /><span>不用留下聯絡資訊，直接送出</span></label>
          <label class="radio-label"><input type="radio" name="fin_contact_choice" value="yes" /><span>願意留下聯絡方式或意見回饋（絕不公開）</span></label>
        </div>
        <div id="fin_contact_fields" style="display:none;padding:10px 12px;margin-top:6px;background:var(--sand-50);border:1px solid var(--basalt-200);border-radius:var(--radius-sm);">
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
    `;

    footEl.innerHTML = `
      <button type="button" id="btn_finish_back" class="btn btn-secondary">繼續瀏覽與填答</button>
      <button type="button" id="btn_finish_confirm" class="btn btn-dark">確認送出（${counts.total} 筆）</button>
    `;

    $$('[data-jump-pid]', bodyEl).forEach((b) => {
      b.addEventListener('click', () => {
        modal.classList.remove('open');
        selectPlace(b.dataset.jumpPid, true);
      });
    });

    $$('[data-edit-sub]', bodyEl).forEach((b) => {
      b.addEventListener('click', () => {
        const sid = b.dataset.editSub;
        const sub = state.mySessionSubsMap.get(sid) || ProdStore.subs.find((x) => x.id === sid);
        if (!sub) return;
        modal.classList.remove('open');
        if (sub.type === 'place') {
          openEditPlaceSub(sid);
        } else if (sub.placeId) {
          state.selectedPlaceId = sub.placeId;
          state.editingPlaceSubId = null;
          state.editingSubId = sid;
          state.detailSubView = sub.type === 'note' ? 'add_note' : 'add_variant';
          state.panelView = 'detail';
          clearPlacingMarker();
          setMobileTab('list');
          renderPanel();
          refreshMapLayers();
        }
      });
    });

    $('#btn_finish_open_identity').addEventListener('click', () => {
      modal.classList.remove('open');
      openIdentityModal();
    });

    $$('input[name="fin_contact_choice"]', bodyEl).forEach((rad) => {
      rad.addEventListener('change', () => {
        const box = $('#fin_contact_fields');
        if (box) box.style.display = rad.value === 'yes' && rad.checked ? 'block' : 'none';
      });
    });

    $('#btn_finish_back').addEventListener('click', () => {
      modal.classList.remove('open');
    });

    enhanceMobileSelects(modal);

    $('#btn_finish_confirm').addEventListener('click', async () => {
      if (checkHoneypotTriggered()) return;
      const errEl = $('#finish_form_err');
      if (errEl) errEl.textContent = '';

      let effectiveProfile = sessionProfile;
      if (!effectiveProfile && $('#fin_quick_role')) {
        const qRole = ($('#fin_quick_role').value || '').trim();
        const qAge = ($('#fin_quick_age')?.value || '').trim();
        const qFam = ($('#fin_quick_fam')?.value || '').trim();
        if (qRole) {
          effectiveProfile = {
            id: uid('resp'),
            role: qRole,
            familiarity: qFam || '3',
            age: qAge || '未提供',
            ageRange: qAge || '未提供',
            gender: '未提供',
            edu: '未提供',
            region: '未提供',
            consent: true
          };
          await ProdStore.submitRespondentSurvey(effectiveProfile, clientSessionId, getHpValue());
          sessionProfile = effectiveProfile;
          sessionConfirmed = true;
          if (!ProdStore.isUserAuthenticated()) {
            anonModeChosen = true;
            ProdStore.saveAnonSurveyCache(effectiveProfile);
          }
          updateIdentityBar();
          updateAccountBar();
        }
      }

      const wantContact = ($('input[name="fin_contact_choice"]:checked', bodyEl)?.value || 'no') === 'yes';
      const emailVal = wantContact ? ($('#fin_email')?.value || '').trim() : '';
      const contactNameVal = wantContact ? ($('#fin_contact_name')?.value || '').trim() : '';
      const opinionVal = wantContact ? ($('#fin_opinion')?.value || '').trim() : '';

      if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
        if (errEl) errEl.textContent = '請輸入有效的電子信箱格式，或留空略過。';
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
          leaveContact: Boolean(wantContact && (emailVal || contactNameVal || opinionVal)),
          contactName: contactNameVal,
          email: emailVal,
          opinion: opinionVal,
          hp_website: getHpValue()
        });

        if (!checkoutRes || !checkoutRes.ok) {
          if (errEl) errEl.textContent = (checkoutRes && checkoutRes.error) || '確認送出時發生連線問題，請稍後重試。';
          btn.disabled = false;
          btn.textContent = `確認送出（${counts.total} 筆）`;
          return;
        }

        state.sessionCheckedOut = true;
        finishThankYouActive = true;
        updateSessionSubmitBar();

        titleEl.textContent = cfg.thankYouTitle || DEFAULT_SITE_CONFIG.thankYouTitle;
        bodyEl.innerHTML = `
          <div class="finish-thank-box">
            <h3>${esc(cfg.thankYouTitle || DEFAULT_SITE_CONFIG.thankYouTitle)}</h3>
            <p>${esc(cfg.thankYouBody || DEFAULT_SITE_CONFIG.thankYouBody)}</p>
          </div>
          <div class="finish-stat-card">
            <div style="font-size:13px;color:var(--basalt-700);line-height:1.7;">
              本次共確認彙整 <strong>${counts.total} 筆</strong>（新增點位 ${counts.place}、地名變體／俗稱 ${counts.alias}、田野備註 ${counts.note}、地名認知填答 ${counts.cognition}）。
              <br />送出時間（UTC+8）：<strong style="font-family:var(--font-mono);">${esc(checkoutRes.confirmedAt || core.nowISO())}</strong>
            </div>
          </div>
          <p style="font-size:12.5px;color:var(--basalt-500);margin:0;">
            關閉本視窗後頁面將自動重新整理以重設下一輪獨立填答階段；公開圖台資料須經研究團隊檢核核准後方始更新顯示。
          </p>
        `;
        footEl.innerHTML = `
          <button type="button" id="btn_finish_done_close" class="btn btn-dark">關閉視窗並重新整理</button>
        `;
        $('#btn_finish_done_close').addEventListener('click', handleFinishModalClose);
      } catch (err) {
        if (errEl) errEl.textContent = '送出過程中斷：' + (err && err.message ? err.message : '未知錯誤');
        btn.disabled = false;
        btn.textContent = `確認送出（${counts.total} 筆）`;
      }
    });

    modal.classList.add('open');
  }

  /* ---------- 8 步學術操作導覽 ---------- */
  function getTourSteps() {
    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    return Array.isArray(cfg.tourSteps) && cfg.tourSteps.length ? cfg.tourSteps : DEFAULT_SITE_CONFIG.tourSteps;
  }

  function startTour() {
    tourIndex = 0;
    renderTourStep();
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

    const vw = root.innerWidth || 1280;
    const isMobViewport = vw <= 860;
    let sel = st.target || '';
    if (isMobViewport) {
      if (sel === '[data-tour="identity"]' || sel === '[data-tour="directory"]') {
        if (state.panelView !== 'home') {
          state.panelView = 'home';
          renderPanel();
        }
        setMobileTab('list');
      } else {
        setMobileTab('map');
      }
      if (sel === '[data-tour="add"]') sel = '[data-tour="add-m"]';
      if (sel === '[data-tour="finish"]') sel = '[data-tour="finish-m"]';
    } else if ((sel === '[data-tour="directory"]' || sel === '[data-tour="add"]') && state.panelView !== 'home') {
      state.panelView = 'home';
      renderPanel();
    }

    const stepTagTxt = `${st.stepLabel || `步驟 ${tourIndex + 1}`} (${tourIndex + 1}/${steps.length})`;
    const isLast = tourIndex === steps.length - 1;

    panel.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
        <span id="tour_step_tag" class="tour-step-tag">${esc(stepTagTxt)}</span>
        <button type="button" id="tour_close_x" class="modal-close-btn" aria-label="關閉導覽">&times;</button>
      </div>
      <h3 id="tour_title" class="tour-title" style="margin:0 0 8px;font-size:16px;color:var(--navy-900);">${esc(st.title || '')}</h3>
      <p id="tour_body" class="tour-body" style="margin:0 0 14px;font-size:13.5px;color:var(--basalt-700);line-height:1.65;">${esc(st.body || '')}</p>
      <div class="tour-footer" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <button type="button" id="tour_skip_btn" class="btn btn-secondary btn-sm">略過導覽</button>
        <div style="display:flex;gap:8px;">
          <button type="button" id="tour_prev_btn" class="btn btn-secondary btn-sm" ${tourIndex === 0 ? 'disabled' : ''}>上一步</button>
          <button type="button" id="tour_next_btn" class="btn btn-dark btn-sm">${isLast ? '開始使用地圖' : '下一步'}</button>
        </div>
      </div>
    `;

    $('#tour_close_x').addEventListener('click', closeTour);
    $('#tour_skip_btn').addEventListener('click', closeTour);
    $('#tour_prev_btn').addEventListener('click', () => {
      if (tourIndex > 0) {
        tourIndex--;
        renderTourStep();
      }
    });
    $('#tour_next_btn').addEventListener('click', () => {
      if (tourIndex >= steps.length - 1) {
        closeTour();
      } else {
        tourIndex++;
        renderTourStep();
      }
    });

    overlay.classList.add('open');

    const positionTourUi = () => {
      const target = sel ? document.querySelector(sel) : null;
      const r = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
      const vh = root.innerHeight || 800;
      const pw = Math.min(410, vw - 24);
      const ph = panel.offsetHeight || 240;

      if (r && r.width > 0 && r.height > 0) {
        spot.classList.remove('centered');
        spot.style.left = `${Math.max(4, r.left - 4)}px`;
        spot.style.top = `${Math.max(4, r.top - 4)}px`;
        spot.style.width = `${r.width + 8}px`;
        spot.style.height = `${r.height + 8}px`;

        if (isMobViewport) {
          const px = Math.max(12, Math.min(vw - pw - 12, r.left + r.width / 2 - pw / 2));
          const preferBelow = r.bottom + ph + 20 <= vh;
          const preferAbove = r.top - ph - 20 >= 12;
          const rawTop = preferBelow ? r.bottom + 14 : preferAbove ? r.top - ph - 14 : (vh - ph) / 2;
          panel.style.left = `${px}px`;
          panel.style.top = `${Math.max(14, Math.min(vh - ph - 14, rawTop))}px`;
          panel.style.transform = '';
        } else {
          const px = r.left > vw * 0.52 ? Math.max(12, r.left - pw - 16) : Math.min(vw - pw - 12, r.right + 16);
          const py = Math.min(Math.max(14, vh - ph - 14), Math.max(16, r.top));
          panel.style.left = `${px}px`;
          panel.style.top = `${py}px`;
          panel.style.transform = '';
        }
      } else {
        spot.classList.add('centered');
        panel.style.left = '50%';
        panel.style.top = '50%';
        panel.style.transform = 'translate(-50%, -50%)';
      }
    };

    positionTourUi();
    if (typeof root.requestAnimationFrame === 'function') {
      root.requestAnimationFrame(() => root.requestAnimationFrame(positionTourUi));
    }
  }

  function closeTour() {
    const overlay = $('#tour_overlay');
    if (overlay) overlay.classList.remove('open');
    if ((root.innerWidth || 1280) <= 860) {
      setMobileTab('map');
      if (map) setTimeout(() => map.invalidateSize(), 100);
    }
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
        const id = b.dataset.closeModal;
        const bd = id ? $('#' + id) : b.closest('.modal-backdrop');
        if (bd && bd.id === 'finish_modal') {
          handleFinishModalClose();
          return;
        }
        if (bd) bd.classList.remove('open');
      });
    });

    document.addEventListener('click', (e) => {
      const t = e.target;
      if (t && t.classList && t.classList.contains('modal-backdrop')) {
        if (t.id === 'finish_modal') {
          handleFinishModalClose();
        } else if (t.id !== 'academic_mobile_select_backdrop') {
          t.classList.remove('open');
        }
      }
      if (t && typeof t.closest === 'function') {
        if (!t.closest('.basemap-switcher') && $('#basemap_menu')) {
          $('#basemap_menu').classList.remove('open');
        }
        if (!t.closest('.map-search-bar') && $('#map_search_results')) {
          $('#map_search_results').classList.remove('open');
        }
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const tourOv = $('#tour_overlay');
        if (tourOv && tourOv.classList.contains('open')) {
          closeTour();
        } else if (finishThankYouActive) {
          handleFinishModalClose();
        }
      }
    });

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
        if ($('#heatmap_panel')) {
          $('#heatmap_panel').classList.toggle('visible', state.vizMode !== 'points');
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

    if ($('#btn_dock_cancel')) $('#btn_dock_cancel').addEventListener('click', backToHome);
    if ($('#btn_dock_center')) {
      $('#btn_dock_center').addEventListener('click', () => {
        const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
        setDraftCoord(c.lat, c.lng, false);
      });
    }
    if ($('#btn_dock_next')) {
      $('#btn_dock_next').addEventListener('click', () => {
        if (!state.draftCoord) {
          const c = map ? map.getCenter() : { lat: 23.565, lng: 119.575 };
          setDraftCoord(c.lat, c.lng, false);
        }
        proceedToNewPointForm();
      });
    }

    if ($('#btn_open_tour')) {
      $('#btn_open_tour').addEventListener('click', startTour);
    }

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
      hydrateAccountSubmissions();
      updateAccountBar();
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

    if (ProdStore.isUserAuthenticated()) {
      await ProdStore.loadMyAccount();
      let up = ProdStore.userProfile;
      if (!(up && up.surveyCompleted && up.surveyProfile && up.surveyProfile.role) && ProdStore._justLoggedInViaAuth) {
        const cachedAnon = ProdStore.loadAnonSurveyCache();
        if (cachedAnon && cachedAnon.role) {
          await ProdStore.saveMyProfile({ surveyProfile: cachedAnon });
          up = ProdStore.userProfile;
        }
      }
      if (up && up.surveyCompleted && up.surveyProfile && up.surveyProfile.role) {
        sessionProfile = up.surveyProfile;
        sessionConfirmed = true;
      }
      hydrateAccountSubmissions();
    } else {
      const cachedAnon = ProdStore.loadAnonSurveyCache();
      if (cachedAnon && cachedAnon.role) {
        sessionProfile = cachedAnon;
        sessionConfirmed = true;
        anonModeChosen = true;
      }
    }

    updateAccountBar();
    updateConnectionIndicator();
    applyConfigTexts();
    updateSessionSubmitBar();
    initMap();
    renderPanel();
    enhanceMobileSelects(document);

    if (ProdStore.authError) {
      showToast(ProdStore.authError, 'warn');
      ProdStore.authError = '';
    }

    const cfg = ProdStore.config || DEFAULT_SITE_CONFIG;
    if (ProdStore._justLoggedInViaAuth) {
      ProdStore._justLoggedInViaAuth = false;
      if (ProdStore.isUserAuthenticated() && !(ProdStore.userProfile && ProdStore.userProfile.displayName)) {
        openAccountModal('profile');
      } else if (ProdStore.isUserAuthenticated()) {
        showToast(`歡迎回來，${ProdStore.userProfile.displayName || ProdStore.userProfile.email}`, 'success');
      }
    } else if (cfg.autoShowTour !== false && $('#tour_overlay')) {
      setTimeout(startTour, 300);
    }
  }

  root.PenghuPublicApp = {
    boot,
    startTour,
    closeTour,
    openFinishModal,
    openPrivacyModal,
    openIdentityModal,
    openAccountModal,
    openStatsModal,
    handleFinishModalClose,
    getTourSteps,
    setMobileTab,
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
