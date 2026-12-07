/**
 * 澎湖活地名 VGI 調查系統 — 地圖圖台與管理端主題地圖製圖輸出模組 (V0.4)
 * 1. 預設底圖改為「臺灣通用電子地圖（內政部國土測繪中心 NLSC WMTS）」，並保留第一版三種標準底圖：
 *    - nlsc_emap : 臺灣通用電子地圖（內政部國土測繪中心，預設）
 *    - osm_muted : 清爽街道底圖（OpenStreetMap 淡化處理）
 *    - satellite : 高解析衛星／正射影像（Esri World Imagery）
 * 2. 強化管理端高解析度 JPG 主題地圖製圖引擎：
 *    - 支援自由調整輸出空間範圍（分區域／互動式框選）
 *    - 支援自訂圖框樣式、粗細、顏色、留白與經緯度格網
 *    - 支援調整熱點影響半徑與不透明度
 *    - 支援自訂圖幅上所有文字與整飾要素（主副標題、圖例、指北針、比例尺、資料來源、製圖單位與日期）
 */
(function (root) {
  'use strict';

  const PENGHU_BOUNDS = [119.30, 23.17, 119.72, 23.80];

  const REGION_PRESET_BOUNDS = {
    all:    { label: '澎湖群島全境', bounds: [119.30, 23.17, 119.72, 23.80] },
    magong: { label: '馬公本島與內海', bounds: [119.52, 23.50, 119.63, 23.60] },
    huxi:   { label: '湖西鄉區域', bounds: [119.61, 23.54, 119.71, 23.64] },
    baisha: { label: '白沙鄉及北海（含吉貝）', bounds: [119.53, 23.60, 119.68, 23.80] },
    xiyu:   { label: '西嶼鄉（漁翁島）', bounds: [119.45, 23.55, 119.55, 23.67] },
    wangan: { label: '望安鄉及南海離島', bounds: [119.31, 23.24, 119.69, 23.43] },
    qimei:  { label: '七美鄉全島', bounds: [119.41, 23.185, 119.465, 23.232] }
  };

  const BASEMAP_META = {
    nlsc_emap: {
      label: '臺灣通用電子地圖（預設）',
      shortLabel: '通用電子圖',
      maxZoom: 19,
      seaBg: '#badbf5',
      landFill: '#f4efe1',
      landStroke: '#7f9ba6'
    },
    osm_muted: {
      label: '清爽街道底圖',
      shortLabel: '街道底圖',
      maxZoom: 19,
      seaBg: '#e8eef2',
      landFill: '#f7f5ee',
      landStroke: '#8fa3b0'
    },
    satellite: {
      label: '高解析衛星／正射影像',
      shortLabel: '衛星影像',
      maxZoom: 18,
      seaBg: '#0e2438',
      landFill: '#2c463b',
      landStroke: '#587d6e'
    }
  };

  /* ---------- 1. 三種標準底圖 Leaflet 圖台建置（預設：國土測繪中心通用電子地圖） ---------- */
  function createPenghuLeafletMap(containerId, options) {
    const L = root.L;
    const opts = Object.assign(
      { center: [23.565, 119.575], zoom: 11, defaultBasemap: 'nlsc_emap', showStudyBoundary: true },
      options || {}
    );
    const containerEl = document.getElementById(containerId);

    const map = L.map(containerId, {
      center: opts.center,
      zoom: opts.zoom,
      minZoom: 9,
      maxZoom: 19,
      zoomControl: true
    });

    // Fallback vector coastline underneath raster tiles (prevents blank screen when offline or inside CSP iframe)
    const fallbackPane = map.createPane('coastFallbackPane');
    fallbackPane.style.zIndex = '150';
    fallbackPane.style.pointerEvents = 'none';

    const coastRingsLatLng = (root.PENGHU_COAST || []).map((ring) =>
      ring.map((pt) => [pt[1], pt[0]])
    );
    const startMeta = BASEMAP_META[opts.defaultBasemap] || BASEMAP_META.nlsc_emap;
    const coastFallbackPoly = L.polygon(coastRingsLatLng, {
      pane: 'coastFallbackPane',
      color: startMeta.landStroke,
      weight: 1.1,
      fillColor: startMeta.landFill,
      fillOpacity: 1,
      interactive: false
    }).addTo(map);

    function makeTileLayer(url, layerOpts) {
      const tl = L.tileLayer(url, layerOpts);
      tl.on('tileerror', (ev) => {
        if (ev && ev.tile) ev.tile.style.visibility = 'hidden';
      });
      return tl;
    }

    const baseLayers = {
      nlsc_emap: makeTileLayer(
        'https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}',
        {
          maxZoom: 19,
          crossOrigin: 'anonymous',
          attribution: '&copy; 內政部國土測繪中心 NLSC 臺灣通用電子地圖 | 澎湖活地名 VGI'
        }
      ),
      osm_muted: makeTileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        crossOrigin: 'anonymous',
        className: 'tiles-muted',
        attribution: '&copy; OpenStreetMap contributors | 澎湖活地名 VGI'
      }),
      satellite: makeTileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          maxZoom: 19,
          maxNativeZoom: 18,
          crossOrigin: 'anonymous',
          attribution: '&copy; Esri World Imagery | 澎湖活地名 VGI'
        }
      )
    };

    let currentKey = baseLayers[opts.defaultBasemap] ? opts.defaultBasemap : 'nlsc_emap';
    baseLayers[currentKey].addTo(map);
    if (containerEl) containerEl.style.background = startMeta.seaBg;

    if (opts.showStudyBoundary && root.PenghuCore && root.PenghuCore.PENGHU_STUDY_BOUNDARY) {
      L.polygon(root.PenghuCore.PENGHU_STUDY_BOUNDARY, {
        color: '#d9483b',
        weight: 1.8,
        opacity: 0.68,
        dashArray: '6, 5',
        fillColor: '#d9483b',
        fillOpacity: 0.015,
        interactive: false
      }).addTo(map);
    }

    function setBasemap(nextKey) {
      if (!baseLayers[nextKey] || nextKey === currentKey) return currentKey;
      map.removeLayer(baseLayers[currentKey]);
      baseLayers[nextKey].addTo(map);
      currentKey = nextKey;
      const meta = BASEMAP_META[nextKey] || BASEMAP_META.nlsc_emap;
      if (containerEl) containerEl.style.background = meta.seaBg;
      coastFallbackPoly.setStyle({
        color: meta.landStroke,
        fillColor: meta.landFill
      });
      return currentKey;
    }

    return {
      map,
      baseLayers,
      getBasemap: () => currentKey,
      setBasemap
    };
  }

  /* ---------- 2. 管理端高解析度主題地圖（JPG）全自訂製圖引擎 ---------- */
  const Geo = {
    merc(lon, lat) {
      const s = Math.sin((lat * Math.PI) / 180);
      return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
    },
    unmerc(x, y) {
      return [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];
    },
    scale(z) {
      return 256 * Math.pow(2, z);
    },
    toScreen(v, lon, lat) {
      const [mx, my] = Geo.merc(lon, lat);
      const s = Geo.scale(v.z);
      return [(mx - v.cx) * s + v.W / 2, (my - v.cy) * s + v.H / 2];
    },
    fromScreen(v, px, py) {
      const s = Geo.scale(v.z);
      return Geo.unmerc(v.cx + (px - v.W / 2) / s, v.cy + (py - v.H / 2) / s);
    },
    mPerPx(v) {
      const [, lat] = Geo.fromScreen(v, v.W / 2, v.H / 2);
      return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, v.z);
    },
    fit(W, H, b, pad) {
      const [x1, y1] = Geo.merc(b[0], b[3]);
      const [x2, y2] = Geo.merc(b[2], b[1]);
      const pw = Math.max(80, W - pad * 2);
      const ph = Math.max(80, H - pad * 2);
      const z = Math.log2(Math.min(pw / ((x2 - x1) * 256), ph / ((y2 - y1) * 256)));
      return { cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, z };
    }
  };

  const HEAT_PALETTE = (() => {
    if (typeof document === 'undefined') return new Uint8ClampedArray(1024);
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 1;
    const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 256, 0);
    [
      [0.0, 'rgba(43, 131, 186, 0)'],
      [0.18, 'rgba(43, 131, 186, 0.72)'],
      [0.40, '#80cdc1'],
      [0.64, '#fee08b'],
      [0.84, '#f46d43'],
      [1.0, '#b2182b']
    ].forEach(([stop, col]) => gr.addColorStop(stop, col));
    g.fillStyle = gr;
    g.fillRect(0, 0, 256, 1);
    return g.getImageData(0, 0, 256, 1).data;
  })();

  const ExportTileCache = new Map();

  function loadImageUrl(url, useCors, timeoutMs) {
    return new Promise((resolve) => {
      if (typeof Image === 'undefined') { resolve(null); return; }
      const img = new Image();
      if (useCors) img.crossOrigin = 'anonymous';
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => finish(null), timeoutMs || 12000);
      img.onload = () => finish(img);
      img.onerror = () => finish(null);
      img.src = url;
    });
  }

  async function fetchBlobImage(url, timeoutMs) {
    if (typeof fetch === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return null;
    try {
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), timeoutMs || 12000) : null;
      const resp = await fetch(url, { mode: 'cors', cache: 'reload', signal: ac ? ac.signal : undefined });
      if (timer) clearTimeout(timer);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const img = await new Promise((resolve) => {
        const im = new Image();
        im.onload = () => {
          try { URL.revokeObjectURL(objUrl); } catch (_) {}
          resolve(im);
        };
        im.onerror = () => {
          try { URL.revokeObjectURL(objUrl); } catch (_) {}
          resolve(null);
        };
        im.src = objUrl;
      });
      return img;
    } catch (_) {
      return null;
    }
  }

  function directTileUrl(basemapKey, z, x, y) {
    if (basemapKey === 'nlsc_emap') {
      return `https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/${z}/${y}/${x}`;
    }
    if (basemapKey === 'osm_muted') {
      return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    }
    if (basemapKey === 'satellite') {
      return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
    }
    return null;
  }

  async function fetchExportTile(basemapKey, z, x, y) {
    const cacheKey = `${basemapKey}/${z}/${x}/${y}`;
    if (ExportTileCache.has(cacheKey)) return ExportTileCache.get(cacheKey);

    const url = directTileUrl(basemapKey, z, x, y);
    if (!url) return null;

    // 1. Direct Image load with CORS
    let img = await loadImageUrl(url, true, 12000);
    // 2. Fetch blob bypassing non-CORS cached response if needed
    if (!img) {
      img = await fetchBlobImage(url, 12000);
    }
    // 3. Authenticated same-origin / external API tile proxy fallback
    if (!img && root.PenghuCore && root.PenghuCore.ProdStore && typeof root.PenghuCore.ProdStore.fetchProxiedTileImage === 'function') {
      img = await root.PenghuCore.ProdStore.fetchProxiedTileImage(basemapKey, z, x, y);
    }

    if (img) {
      ExportTileCache.set(cacheKey, img);
    }
    return img;
  }

  async function runPool(items, concurrency, workerFn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = [];
    const nWorkers = Math.max(1, Math.min(concurrency, items.length));
    for (let w = 0; w < nWorkers; w++) {
      workers.push(
        (async () => {
          while (cursor < items.length) {
            const idx = cursor++;
            results[idx] = await workerFn(items[idx], idx);
          }
        })()
      );
    }
    await Promise.all(workers);
    return results;
  }

  function getFont() {
    return '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif';
  }

  function getMonoFont() {
    return '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  }

  function placeWeight(p, role) {
    const c = p.counts || {};
    if (role && role !== 'all') return Number(c[role]) || 0;
    return (Number(c.resident) || 0) + (Number(c.tourist) || 0) + (Number(c.scholar) || 0) + (Number(c.other) || 0);
  }

  async function renderExportMapFrame(ctx, v, opts) {
    const k = v.k || 1;
    const W = v.W, H = v.H;
    const bKey = opts.basemap || 'nlsc_emap';
    const meta = BASEMAP_META[bKey] || BASEMAP_META.nlsc_emap;
    const isSat = bKey === 'satellite';
    const maxZ = meta.maxZoom || 18;

    // 1. Sea / paper background matching real basemap ocean tint (no simplified vector polygons)
    ctx.fillStyle = bKey === 'osm_muted' ? '#ffffff' : meta.seaBg;
    ctx.fillRect(0, 0, W, H);

    // 2. Compute real-map tile zoom parity
    const mode = opts.tileZoomMode || 'auto';
    let zi;
    if (mode === 'sync_map' && Number.isFinite(Number(opts.mapZoom))) {
      zi = Math.round(Number(opts.mapZoom));
    } else if (mode === 'hi') {
      zi = Math.floor(v.z) + 1;
    } else if (/^\d+$/.test(String(mode))) {
      zi = parseInt(String(mode), 10);
    } else {
      // 'auto': align tile zoom to real desktop map level (1.0x - 1.99x tile scale)
      zi = Math.floor(v.z);
    }
    zi = Math.max(9, Math.min(maxZ, zi));

    const calcGrid = (zLevel) => {
      const f = Math.pow(2, v.z - zLevel);
      const ts = 256 * f;
      const n = Math.pow(2, zLevel);
      const ox = v.cx * n * 256 * f - W / 2;
      const oy = v.cy * n * 256 * f - H / 2;
      const x0 = Math.floor(ox / ts), x1 = Math.floor((ox + W) / ts);
      const y0 = Math.floor(oy / ts), y1 = Math.floor((oy + H) / ts);
      return { f, ts, n, ox, oy, x0, x1, y0, y1 };
    };

    let grid = calcGrid(zi);
    while (zi > 9 && (grid.x1 - grid.x0 + 1) * (grid.y1 - grid.y0 + 1) > 360) {
      zi--;
      grid = calcGrid(zi);
    }

    const { ts, n, ox, oy, x0, x1, y0, y1 } = grid;
    const jobs = [];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        if (y < 0 || y >= n) continue;
        const wx = ((x % n) + n) % n;
        jobs.push({ x, y, wx });
      }
    }

    const tileResults = await runPool(jobs, 12, async (job) => {
      const img = await fetchExportTile(bKey, zi, job.wx, job.y);
      return { img, x: job.x, y: job.y };
    });

    let loadedTiles = 0;
    const totalTiles = jobs.length;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (bKey === 'osm_muted') {
      ctx.globalAlpha = 0.66;
      if ('filter' in ctx) ctx.filter = 'saturate(0.8) contrast(0.97)';
    }
    for (const item of tileResults) {
      if (item && item.img) {
        try {
          const dx = Math.floor(item.x * ts - ox);
          const dy = Math.floor(item.y * ts - oy);
          const dw = Math.ceil((item.x + 1) * ts - ox) - dx;
          const dh = Math.ceil((item.y + 1) * ts - oy) - dy;
          ctx.drawImage(item.img, dx, dy, Math.max(1, dw), Math.max(1, dh));
          loadedTiles++;
        } catch (_) {}
      }
    }
    if ('filter' in ctx) ctx.filter = 'none';
    ctx.restore();

    // 3. Optional Study Area Boundary
    if (opts.showStudyBoundary && root.PenghuCore && root.PenghuCore.PENGHU_STUDY_BOUNDARY) {
      ctx.save();
      ctx.beginPath();
      root.PenghuCore.PENGHU_STUDY_BOUNDARY.forEach(([la, lo], i) => {
        const [bx, by] = Geo.toScreen(v, lo, la);
        if (i === 0) ctx.moveTo(bx, by);
        else ctx.lineTo(bx, by);
      });
      ctx.closePath();
      ctx.strokeStyle = 'rgba(217, 72, 59, 0.72)';
      ctx.lineWidth = 1.8 * k;
      ctx.setLineDash([7 * k, 5 * k]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // 4. Optional Graticule
    if (opts.showGraticule !== false) {
      drawGraticule(ctx, v, isSat, opts.graticuleStep || 'auto');
    }

    const places = (opts.places || []).filter((p) => !p.pendingLocal);

    // 5. Adjustable Kernel Density Heatmap Layer
    let maxWeight = 1;
    if (opts.layer === 'heat' || opts.layer === 'both') {
      const weights = places.map((p) => placeWeight(p, opts.role));
      maxWeight = Math.max(1, ...weights);
      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.round(W));
      off.height = Math.max(1, Math.round(H));
      const g = off.getContext('2d');
      const userRadius = Math.max(10, Math.min(100, Number(opts.heatRadius) || 34));
      const radPx = userRadius * k * Math.pow(2, Math.max(-1.0, Math.min(1.4, (v.z - 11) * 0.42)));

      for (const p of places) {
        const w = placeWeight(p, opts.role);
        if (w <= 0) continue;
        const [x, y] = Geo.toScreen(v, p.lon, p.lat);
        if (x < -radPx || y < -radPx || x > W + radPx || y > H + radPx) continue;
        const gr = g.createRadialGradient(x, y, 0, x, y, radPx);
        gr.addColorStop(0, 'rgba(0,0,0,1)');
        gr.addColorStop(1, 'rgba(0,0,0,0)');
        g.globalAlpha = Math.min(1, 0.18 + 0.82 * (w / maxWeight));
        g.fillStyle = gr;
        g.beginPath();
        g.arc(x, y, radPx, 0, Math.PI * 2);
        g.fill();
      }
      const img = g.getImageData(0, 0, off.width, off.height);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        if (!a) continue;
        const j = Math.min(255, a) * 4;
        d[i] = HEAT_PALETTE[j];
        d[i + 1] = HEAT_PALETTE[j + 1];
        d[i + 2] = HEAT_PALETTE[j + 2];
        d[i + 3] = Math.min(235, Math.round(HEAT_PALETTE[j + 3] * 0.94));
      }
      g.putImageData(img, 0, 0);
      ctx.save();
      ctx.globalAlpha = opts.heatOpacity != null ? Number(opts.heatOpacity) : 0.85;
      ctx.drawImage(off, 0, 0);
      ctx.restore();
    }

    // 6. Point Symbols & Optional Labels
    if (opts.layer === 'points' || opts.layer === 'both') {
      ctx.save();
      const boxes = [];
      for (const p of places) {
        const [x, y] = Geo.toScreen(v, p.lon, p.lat);
        if (x < 0 || y < 0 || x > W || y > H) continue;
        ctx.beginPath();
        ctx.arc(x, y, 6.2 * k, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(94, 108, 132, 0.42)';
        ctx.fill();
        ctx.lineWidth = 1.8 * k;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(x, y, 3.0 * k, 0, Math.PI * 2);
        ctx.fillStyle = '#1f2e55';
        ctx.fill();

        if (opts.showLabels) {
          ctx.font = `700 ${11.5 * k}px ${getFont()}`;
          const tw = ctx.measureText(p.name).width;
          const bx = x + 9 * k, by = y - 7 * k, bw = tw + 4 * k, bh = 14 * k;
          if (bx + bw < W - 8 * k && !boxes.some((b) => bx < b[0] + b[2] && bx + bw > b[0] && by < b[1] + b[3] && by + bh > b[1])) {
            boxes.push([bx, by, bw, bh]);
            ctx.lineWidth = 3 * k;
            ctx.strokeStyle = 'rgba(255,255,255,0.95)';
            ctx.strokeText(p.name, bx, y + 3.5 * k);
            ctx.fillStyle = '#1f2e55';
            ctx.fillText(p.name, bx, y + 3.5 * k);
          }
        }
      }
      ctx.restore();
    }

    return {
      maxWeight,
      tileStats: {
        zoom: zi,
        loaded: loadedTiles,
        total: totalTiles,
        failed: totalTiles - loadedTiles,
        basemap: bKey
      }
    };
  }

  function drawGraticule(ctx, v, dark, stepOpt) {
    const k = v.k || 1;
    const [w, n] = Geo.fromScreen(v, 0, 0);
    const [e, s] = Geo.fromScreen(v, v.W, v.H);
    let step;
    if (stepOpt && stepOpt !== 'auto' && Number(stepOpt) > 0) {
      step = Number(stepOpt);
    } else {
      const degPer110Px = ((e - w) / Math.max(160, v.W)) * 110 * k;
      const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5];
      step = 0.2;
      for (const st of steps) {
        if (st >= degPer110Px) { step = st; break; }
      }
    }
    const dec = step < 0.1 ? 2 : 1;
    ctx.save();
    ctx.strokeStyle = dark ? 'rgba(180,210,240,0.18)' : 'rgba(31,46,85,0.14)';
    ctx.lineWidth = 0.9 * k;
    ctx.fillStyle = dark ? 'rgba(215,230,248,0.82)' : 'rgba(40,54,78,0.78)';
    ctx.font = `500 ${11 * k}px ${getMonoFont()}`;

    let lastPx = -999;
    for (let x = Math.ceil(w / step) * step; x < e; x += step) {
      const [px] = Geo.toScreen(v, x, n);
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, v.H);
      ctx.stroke();
      if (px - lastPx >= 84 * k && px > 12 * k && px < v.W - 58 * k) {
        ctx.fillText(`${x.toFixed(dec)}°E`, px + 4 * k, 15 * k);
        lastPx = px;
      }
    }
    for (let y = Math.ceil(s / step) * step; y < n; y += step) {
      const [, py] = Geo.toScreen(v, w, y);
      ctx.beginPath();
      ctx.moveTo(0, py);
      ctx.lineTo(v.W, py);
      ctx.stroke();
      if (py > 28 * k && py < v.H - 18 * k) {
        ctx.fillText(`${y.toFixed(dec)}°N`, 6 * k, py - 4 * k);
      }
    }
    ctx.restore();
  }

  function niceScaleMeters(m) {
    const steps = [50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 20000, 30000];
    let best = steps[0];
    for (const s of steps) if (s <= m) best = s;
    return best;
  }

  async function composeJpgMap(opts) {
    const [W, H] = String(opts.size || '2400x1800').split('x').map(Number);
    const k = Math.min(W, H) / 900;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d');

    g.fillStyle = opts.paperBg || '#ffffff';
    g.fillRect(0, 0, W, H);

    const marginBase = Math.max(16, Math.min(100, Number(opts.marginPx != null ? opts.marginPx : 40)));
    const m = Math.round(marginBase * k);
    const showTitle = opts.showTitle !== false && Boolean((opts.title || '').trim());
    const showSub = opts.showSubtitle !== false && Boolean((opts.subtitle || '').trim());
    const titlePx = Math.max(18, Math.min(48, Number(opts.titleSize) || 30)) * k;
    const titleH = showTitle ? Math.round(titlePx + (showSub ? 46 * k : 22 * k)) : 0;
    const showFooter = opts.showFooter !== false;
    const footH = showFooter ? Math.round(46 * k) : 0;

    const fx = m;
    const fy = m + titleH;
    const fw = Math.max(200, W - 2 * m);
    const fh = Math.max(200, H - titleH - footH - 2 * m);

    // 1. Customizable Title & Subtitle
    if (showTitle) {
      const align = opts.titleAlign === 'left' ? 'left' : 'center';
      const tx = align === 'left' ? fx : W / 2;
      g.textBaseline = 'alphabetic';
      g.textAlign = align;
      g.fillStyle = opts.frameColor || '#1f2e55';
      g.font = `800 ${titlePx}px ${getFont()}`;
      g.fillText(opts.title, tx, m + titlePx * 0.95);
      if (showSub) {
        g.font = `500 ${16 * k}px ${getFont()}`;
        g.fillStyle = '#475569';
        g.fillText(opts.subtitle, tx, m + titlePx + 26 * k);
      }
    }

    // 2. Spatial Extent (Region Preset or Custom Interactive Bounds)
    let bounds = PENGHU_BOUNDS;
    if (opts.extent === 'custom' && Array.isArray(opts.customBounds) && opts.customBounds.length === 4) {
      bounds = opts.customBounds;
    } else if (REGION_PRESET_BOUNDS[opts.extent]) {
      bounds = REGION_PRESET_BOUNDS[opts.extent].bounds;
    }

    const fit = Geo.fit(fw, fh, bounds, opts.extent === 'custom' ? 0 : 18 * k);
    const v = { cx: fit.cx, cy: fit.cy, z: fit.z, W: fw, H: fh, k: k * 0.95 };

    g.save();
    g.translate(fx, fy);
    g.beginPath();
    g.rect(0, 0, fw, fh);
    g.clip();
    const { maxWeight, tileStats } = await renderExportMapFrame(g, v, opts);
    g.restore();

    // 3. Customizable Cartographic Map Frame (圖框調整功能)
    const fStyle = opts.frameStyle || 'double';
    const fColor = opts.frameColor || '#1f2e55';
    const fWidth = Math.max(0.8, Math.min(6, Number(opts.frameWidth) || 2.2)) * k;
    if (fStyle !== 'none') {
      g.strokeStyle = fColor;
      g.lineWidth = fWidth;
      g.strokeRect(fx, fy, fw, fh);
      if (fStyle === 'double') {
        const gap = Math.max(4, fWidth * 2.2);
        g.lineWidth = Math.max(0.8 * k, fWidth * 0.45);
        g.strokeRect(fx - gap, fy - gap, fw + gap * 2, fh + gap * 2);
      }
    }

    // Corner stacking manager so Legend / North Arrow / Scale Bar never collide
    const pad = 18 * k;
    const offsets = { tl: 0, tr: 0, bl: 0, br: 0 };
    const placeBox = (pos, w, h) => {
      const p = ['tl', 'tr', 'bl', 'br'].includes(pos) ? pos : 'bl';
      const x = p.includes('l') ? fx + pad : fx + fw - pad - w;
      const y = p.includes('t') ? fy + pad + offsets[p] : fy + fh - pad - h - offsets[p];
      offsets[p] += h + 12 * k;
      return [x, y];
    };

    // 4. Custom Legend
    if (opts.legendOn !== false) {
      drawCartoLegend(g, placeBox, opts, maxWeight, k);
    }

    // 5. Custom North Arrow
    if (opts.northOn !== false) {
      drawCartoNorthArrow(g, placeBox, opts.northPos || 'tr', opts.northStyle || 'compass', opts.northSize || 'md', fColor, k);
    }

    // 6. Custom Scale Bar
    if (opts.scaleOn !== false) {
      drawCartoScaleBar(g, placeBox, opts.scalePos || 'br', opts.scaleUnit || 'auto', opts.scaleStyle || 'bar', fColor, v, fw, k);
    }

    // 7. Customizable Footer (Source / Author / Date)
    if (showFooter) {
      const leftTxt = [opts.footerSource, opts.footerAuthor].filter((x) => x && x.trim()).join(' ｜ ');
      const rightTxt = (opts.footerDate || '').trim();
      g.textBaseline = 'alphabetic';
      g.fillStyle = '#475569';
      g.font = `400 ${12.5 * k}px ${getFont()}`;
      if (leftTxt) {
        g.textAlign = 'left';
        g.fillText(leftTxt, fx, fy + fh + 29 * k, rightTxt ? fw * 0.76 : fw);
      }
      if (rightTxt) {
        g.textAlign = 'right';
        g.fillText(rightTxt, fx + fw, fy + fh + 29 * k, fw * 0.24);
      }
    }

    return { canvas: cv, meta: tileStats };
  }

  function drawCartoLegend(g, placeBox, o, maxW, k) {
    const showHeat = o.layer !== 'points';
    const showPts = o.layer !== 'heat';
    const rolesMap = o.rolesMap || (root.PenghuCore && root.PenghuCore.DEFAULT_ROLES) || {};
    const roleLabel = !o.role || o.role === 'all' ? '全體填答者' : (rolesMap[o.role]?.label || o.role);
    const fColor = o.frameColor || '#1f2e55';

    const w = 302 * k;
    let h = 44 * k;
    if (showHeat) h += 74 * k;
    if (showPts) h += 34 * k;

    const [x, y] = placeBox(o.legendPos || 'bl', w, h);
    g.save();
    g.fillStyle = 'rgba(255,255,255,0.95)';
    g.strokeStyle = fColor;
    g.lineWidth = 1.2 * k;
    g.fillRect(x, y, w, h);
    g.strokeRect(x, y, w, h);

    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillStyle = fColor;
    g.font = `700 ${15.5 * k}px ${getFont()}`;
    g.fillText(o.legendTitle || '圖例', x + 14 * k, y + 22 * k);

    let cy = y + 44 * k;
    if (showHeat) {
      g.font = `500 ${12 * k}px ${getFont()}`;
      g.fillStyle = '#334155';
      g.fillText(o.legendWeightLabel || `核密度權重：${roleLabel}填答頻次`, x + 14 * k, cy + 4 * k);
      const bx = x + 14 * k, by = cy + 18 * k, bw = w - 28 * k, bh = 13 * k;
      const gr = g.createLinearGradient(bx, 0, bx + bw, 0);
      [
        [0, '#2b83ba'],
        [0.33, '#80cdc1'],
        [0.62, '#fee08b'],
        [0.84, '#f46d43'],
        [1, '#b2182b']
      ].forEach(([s, col]) => gr.addColorStop(s, col));
      g.fillStyle = gr;
      g.fillRect(bx, by, bw, bh);
      g.strokeStyle = '#334155';
      g.lineWidth = 0.9 * k;
      g.strokeRect(bx, by, bw, bh);

      g.fillStyle = '#1e293b';
      g.font = `500 ${11.5 * k}px ${getMonoFont()}`;
      const mid = Math.max(1, Math.round(maxW / 2));
      const lowLbl = (o.legendLowLabel || '').trim() || '低 (1)';
      const highLbl = (o.legendHighLabel || '').trim() || `高 (${maxW} 次)`;
      const ticks = [[0, lowLbl], [0.5, String(mid)], [1, highLbl]];
      for (const [t, lbl] of ticks) {
        const tx = bx + bw * t;
        g.beginPath();
        g.moveTo(tx, by + bh);
        g.lineTo(tx, by + bh + 5 * k);
        g.stroke();
        g.textAlign = t === 0 ? 'left' : t === 1 ? 'right' : 'center';
        g.fillText(lbl, tx, by + bh + 15 * k);
      }
      g.textAlign = 'left';
      cy += 74 * k;
    }

    if (showPts) {
      const cx = x + 22 * k, yy = cy + 12 * k;
      g.beginPath();
      g.arc(cx, yy, 6.2 * k, 0, Math.PI * 2);
      g.fillStyle = 'rgba(94, 108, 132, 0.42)';
      g.fill();
      g.strokeStyle = '#334155';
      g.lineWidth = 1 * k;
      g.stroke();
      g.beginPath();
      g.arc(cx, yy, 3.0 * k, 0, Math.PI * 2);
      g.fillStyle = fColor;
      g.fill();
      g.fillStyle = '#1e293b';
      g.font = `500 ${12.5 * k}px ${getFont()}`;
      g.fillText(o.legendPointLabel || '空間地名調查點位', cx + 13 * k, yy);
    }
    g.restore();
  }

  function drawCartoNorthArrow(g, placeBox, pos, style, sizeCode, fColor, k) {
    const mult = sizeCode === 'sm' ? 0.82 : sizeCode === 'lg' ? 1.24 : 1.0;
    const s = 86 * k * mult;
    const boxH = s + 22 * k;
    const [x0, y0] = placeBox(pos, s, boxH);
    const cx = x0 + s / 2;
    const cy = y0 + s / 2 + 16 * k;

    g.save();
    g.translate(cx, cy);
    g.fillStyle = 'rgba(255,255,255,0.94)';
    g.strokeStyle = fColor;
    g.lineWidth = 1.1 * k;
    g.beginPath();
    g.arc(0, 0, s * 0.46, 0, Math.PI * 2);
    g.fill();
    g.stroke();

    g.strokeStyle = fColor;
    g.lineWidth = 1.3 * k;
    if (style === 'arrow') {
      g.beginPath();
      g.moveTo(0, -s * 0.35);
      g.lineTo(s * 0.19, s * 0.28);
      g.lineTo(0, s * 0.14);
      g.closePath();
      g.fillStyle = fColor;
      g.fill();
      g.beginPath();
      g.moveTo(0, -s * 0.35);
      g.lineTo(-s * 0.19, s * 0.28);
      g.lineTo(0, s * 0.14);
      g.closePath();
      g.fillStyle = '#ffffff';
      g.fill();
      g.stroke();
    } else if (style === 'cross') {
      g.beginPath();
      g.moveTo(0, -s * 0.36);
      g.lineTo(0, s * 0.36);
      g.moveTo(-s * 0.32, 0);
      g.lineTo(s * 0.32, 0);
      g.stroke();
      g.beginPath();
      g.moveTo(0, -s * 0.38);
      g.lineTo(s * 0.09, -s * 0.16);
      g.lineTo(-s * 0.09, -s * 0.16);
      g.closePath();
      g.fillStyle = fColor;
      g.fill();
    } else {
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2 - Math.PI / 2;
        const len = s * 0.37;
        const wd = s * 0.075;
        for (const side of [-1, 1]) {
          g.beginPath();
          g.moveTo(0, 0);
          g.lineTo(Math.cos(a) * len, Math.sin(a) * len);
          g.lineTo(Math.cos(a + (side * Math.PI) / 2) * wd, Math.sin(a + (side * Math.PI) / 2) * wd);
          g.closePath();
          g.fillStyle = side === 1 ? fColor : '#ffffff';
          g.fill();
          g.stroke();
        }
      }
    }
    g.fillStyle = fColor;
    g.font = `700 ${16.5 * k * mult}px ${getMonoFont()}`;
    g.textAlign = 'center';
    g.textBaseline = 'bottom';
    g.fillText('N', 0, -s * 0.45);
    g.restore();
  }

  function drawCartoScaleBar(g, placeBox, pos, unitMode, scaleStyle, fColor, v, fw, k) {
    const mpp = Geo.mPerPx(v);
    const len = niceScaleMeters(fw * 0.22 * mpp);
    const px = len / mpp;
    const segs = 4;
    const w = px + 68 * k;
    const h = 50 * k;
    const [x, y] = placeBox(pos, w, h);

    g.save();
    g.fillStyle = 'rgba(255,255,255,0.95)';
    g.strokeStyle = fColor;
    g.lineWidth = 1.1 * k;
    g.fillRect(x, y, w, h);
    g.strokeRect(x, y, w, h);

    const bx = x + 22 * k, by = y + 14 * k, bh = 8.5 * k;
    if (scaleStyle === 'line') {
      g.strokeStyle = fColor;
      g.lineWidth = 2 * k;
      g.beginPath();
      g.moveTo(bx, by);
      g.lineTo(bx, by + bh);
      g.lineTo(bx + px, by + bh);
      g.lineTo(bx + px, by);
      g.moveTo(bx + px / 2, by + bh * 0.3);
      g.lineTo(bx + px / 2, by + bh);
      g.stroke();
    } else {
      for (let i = 0; i < segs; i++) {
        g.fillStyle = i % 2 ? '#ffffff' : fColor;
        g.fillRect(bx + (i * px) / segs, by, px / segs, bh);
      }
      g.strokeStyle = fColor;
      g.lineWidth = 1.2 * k;
      g.strokeRect(bx, by, px, bh);
    }

    const useKm = unitMode === 'km' || (unitMode === 'auto' && len >= 1000);
    const unit = useKm ? 'km' : 'm';
    const fmt = (val) => (useKm ? Number((val / 1000).toFixed(2)) : Math.round(val));
    g.fillStyle = '#1e293b';
    g.font = `600 ${11.5 * k}px ${getMonoFont()}`;
    g.textAlign = 'center';
    g.textBaseline = 'top';
    g.fillText('0', bx, by + bh + 5 * k);
    g.fillText(String(fmt(len / 2)), bx + px / 2, by + bh + 5 * k);
    g.fillText(`${fmt(len)} ${unit}`, bx + px, by + bh + 5 * k);
    g.restore();
  }

  root.PenghuMap = {
    PENGHU_BOUNDS,
    REGION_PRESET_BOUNDS,
    BASEMAP_META,
    createPenghuLeafletMap,
    composeJpgMap,
    placeWeight
  };
})(typeof window !== 'undefined' ? window : globalThis);
