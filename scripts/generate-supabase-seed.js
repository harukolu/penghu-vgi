#!/usr/bin/env node
/**
 * Generate supabase/seed_nsa_139.sql from public/shared/nsa-seed.js & public/shared/core.js
 * Ensures all 139 calibrated Penghu National Scenic Area attractions + default site config
 * are cleanly seeded with zero empirical sample pollution and UTC+8 timestamps.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const ctx = vm.createContext({ window: null, console, Math, Date, JSON });
ctx.window = ctx;
ctx.self = ctx;

vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/shared/nsa-seed.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/shared/core.js'), 'utf8'), ctx);

const { ProdStore, DEFAULT_SITE_CONFIG } = ctx.PenghuCore;
const places = ProdStore.buildCleanSeedPlaces();

function sqlStr(val) {
  return `'${String(val == null ? '' : val).replace(/'/g, "''")}'`;
}

const lines = [
  '-- ============================================================================',
  '-- 澎湖活地名 VGI 正式上線版 — 交通部觀光署澎湖國家風景區管理處 139 處景點暨預設系統文案種子檔',
  `-- 自動產生時間：${ctx.PenghuCore.nowISO()} ｜ 總筆數：${places.length} 處（研究基準歸零，不含虛擬測試資料）`,
  '-- 請於執行 schema.sql 後在 Supabase SQL Editor 執行本檔案。',
  '-- ============================================================================',
  '',
  'BEGIN;'
];

for (const p of places) {
  lines.push(
    `INSERT INTO public.vgi_places (id, status, township, lat, lon, payload, created_at, updated_at) VALUES (${sqlStr(p.id)}, 'approved', ${sqlStr(p.township)}, ${Number(p.lat)}, ${Number(p.lon)}, ${sqlStr(JSON.stringify(p))}::jsonb, ${sqlStr(p.createdAt)}, ${sqlStr(p.updatedAt)}) ON CONFLICT (id) DO NOTHING;`
  );
}

lines.push('');
lines.push(
  `INSERT INTO public.vgi_site_config (id, config_json, updated_at) VALUES (1, ${sqlStr(JSON.stringify(DEFAULT_SITE_CONFIG))}::jsonb, ${sqlStr('2026-12-07T00:00:00+08:00')}) ON CONFLICT (id) DO NOTHING;`
);
lines.push('COMMIT;');
lines.push('');

const outPath = path.join(ROOT, 'supabase/seed_nsa_139.sql');
fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
console.log(JSON.stringify({ generated: outPath, placesCount: places.length, bytes: fs.statSync(outPath).size }));
