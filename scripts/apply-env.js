#!/usr/bin/env node
/**
 * 环境配置同步脚本
 *
 * 用法：
 *   node scripts/apply-env.js              按 env.config.js 的 ACTIVE_ENV 同步
 *   node scripts/apply-env.js --env=dev    先切换 ACTIVE_ENV 再同步
 *   node scripts/apply-env.js --check      只校验，不写文件
 *
 * 做三件事：
 *   1. 把 appid 写进 project.config.json（该文件是开发者工具直读的静态 JSON，无法从 JS 求值）
 *   2. 把 prod 段自动改写进 core/env.js 的 FALLBACK（该文件是 app.js 注入失败时的兜底）
 *   3. 打印当前生效的环境摘要
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, 'env.config.js');
const PROJECT_CONFIG = path.join(ROOT, 'project.config.json');
const CORE_ENV = path.join(ROOT, 'core', 'env.js');

const argv = process.argv.slice(2);
const checkOnly = argv.indexOf('--check') > -1;
const envArg = argv.filter(function (a) { return a.indexOf('--env=') === 0; })[0];
const targetEnv = envArg ? envArg.split('=')[1] : '';

function fail(msg) {
  console.error('✗ ' + msg);
  process.exit(1);
}

if (!fs.existsSync(ENV_FILE)) fail('找不到 env.config.js');
if (!fs.existsSync(PROJECT_CONFIG)) fail('找不到 project.config.json');
if (!fs.existsSync(CORE_ENV)) fail('找不到 core/env.js');

/* ---------- 1. 切换 ACTIVE_ENV ---------- */
if (targetEnv) {
  let src = fs.readFileSync(ENV_FILE, 'utf8');
  const re = /const ACTIVE_ENV = '([^']*)';/;
  if (!re.test(src)) fail('env.config.js 中找不到 ACTIVE_ENV 声明');
  const probe = require(ENV_FILE);
  if (!probe.ENVIRONMENTS[targetEnv]) {
    fail('未知环境 "' + targetEnv + '"，可选：' + Object.keys(probe.ENVIRONMENTS).join(' / '));
  }
  if (!checkOnly) {
    src = src.replace(re, "const ACTIVE_ENV = '" + targetEnv + "';");
    fs.writeFileSync(ENV_FILE, src, 'utf8');
    console.log('✓ ACTIVE_ENV → ' + targetEnv);
  }
  delete require.cache[ENV_FILE];
}

const env = require(ENV_FILE);
const active = env.ENVIRONMENTS[env.ACTIVE_ENV];
if (!active) fail('ACTIVE_ENV="' + env.ACTIVE_ENV + '" 在 ENVIRONMENTS 中不存在');

/* ---------- 2. 同步 project.config.json 的 appid ---------- */
const raw = fs.readFileSync(PROJECT_CONFIG, 'utf8');
const pc = JSON.parse(raw);
if (!active.appid) {
  console.warn('! 当前环境 "' + env.ACTIVE_ENV + '" 未配置 appid，跳过 project.config.json 同步');
} else if (pc.appid !== active.appid) {
  if (checkOnly) {
    console.log('· project.config.json appid 待更新：' + pc.appid + ' → ' + active.appid);
  } else {
    pc.appid = active.appid;
    fs.writeFileSync(PROJECT_CONFIG, JSON.stringify(pc, null, 2) + '\n', 'utf8');
    console.log('✓ project.config.json appid → ' + active.appid);
  }
} else {
  console.log('✓ project.config.json appid 已是 ' + active.appid);
}

/* ---------- 3. 校验 core/env.js FALLBACK 一致性 ---------- */
const subEnv = require(CORE_ENV);
const prod = env.ENVIRONMENTS.prod;
const drift = [];
Object.keys(subEnv.FALLBACK).forEach(function (k) {
  if (k === 'label') return; // label 允许不同，仅用于日志区分来源
  if (String(subEnv.FALLBACK[k]) !== String(prod[k])) {
    drift.push('    ' + k + ': core/env.js="' + subEnv.FALLBACK[k] + '"  env.config.js(prod)="' + prod[k] + '"');
  }
});
if (drift.length) {
  console.log('! core/env.js 的 FALLBACK 与 env.config.js(prod) 不一致：');
  drift.forEach(function (d) { console.log(d); });
  if (checkOnly) {
    console.error('  app.js 注入失败时会使用 FALLBACK，执行不带 --check 的命令可自动同步。');
    process.exit(1);
  }
  // 自动改写 FALLBACK 块，免去手工同步两处配置
  const subSrc = fs.readFileSync(CORE_ENV, 'utf8');
  const re = /const FALLBACK = \{[\s\S]*?\n\};/;
  if (!re.test(subSrc)) fail('core/env.js 中找不到 FALLBACK 声明');
  // 字符串统一用单引号，与项目其余代码风格一致
  function quote(v) {
    return typeof v === 'string'
      ? "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"
      : String(v);
  }
  const lines = Object.keys(subEnv.FALLBACK).map(function (k) {
    const v = k === 'label' ? prod.label + '（内置兜底）' : prod[k];
    return '  ' + k + ': ' + quote(v) + ',';
  });
  lines[lines.length - 1] = lines[lines.length - 1].replace(/,$/, '');
  const block = 'const FALLBACK = {\n' + lines.join('\n') + '\n};';
  fs.writeFileSync(CORE_ENV, subSrc.replace(re, block), 'utf8');
  console.log('✓ 已自动同步 core/env.js FALLBACK');
} else {
  console.log('✓ core/env.js FALLBACK 与 env.config.js(prod) 一致');
}

/* ---------- 4. 摘要 ---------- */
console.log('');
console.log('当前环境：' + env.ACTIVE_ENV + '（' + active.label + '）');
console.log('  appid           ' + (env.appid || '(未配置)'));
console.log('  cloudEnv        ' + (env.cloudEnv || '(未配置，适配层将回落 mock)'));
console.log('  adminWebUrl     ' + (env.adminWebUrl || '(未配置)'));
console.log('  defaultApiMode  ' + env.defaultApiMode);
if (checkOnly) console.log('');
console.log(checkOnly ? '校验通过（未写入任何文件）' : '同步完成');
