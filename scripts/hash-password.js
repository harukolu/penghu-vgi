#!/usr/bin/env node
/**
 * 澎湖活地名 VGI 正式版 — 管理員密碼雜湊產生工具 (scrypt)
 * 使用方式：
 *   node scripts/hash-password.js "YourStrongPassword#2026"
 * 或從環境變數 / 互動提示讀取後輸出可直接填入 ADMIN_PASSWORD_HASH 的雜湊字串。
 */
'use strict';

const crypto = require('crypto');
const readline = require('readline');

function hashPassword(pwd) {
  const clean = String(pwd || '');
  if (clean.length < 10) {
    console.error('錯誤：基於正式環境資安規範，管理員密碼長度建議至少 10 個字元以上。');
    process.exit(1);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

const argPwd = process.argv[2] || process.env.NEW_ADMIN_PASSWORD || '';
if (argPwd) {
  console.log(hashPassword(argPwd));
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('請輸入欲雜湊的管理員密碼（至少 10 字元）：', (ans) => {
    rl.close();
    console.log('\nADMIN_PASSWORD_HASH=' + hashPassword(ans.trim()));
  });
}
