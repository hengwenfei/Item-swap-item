#!/usr/bin/env node
/**
 * P0 架构迁移守门脚本 —— 路径可解析性 + ROUTE 与 app.json 双向对齐
 *
 * 用法：node scripts/check-paths.js
 * 退出码：0 = 全部通过；1 = 存在 FAIL
 *
 * ── 为什么需要这个脚本 ───────────────────────────────────
 * dev-plan-v2 §0 决策 D1 把 subpackage_exchange/ 下的 6 个共享目录提升到根级、
 * 21 个页面改名迁移，产生了大量「require 相对路径 / @import / usingComponents /
 * ROUTE 常量」的批量改写。这类改动的失败模式极其隐蔽：
 *   · require 路径错 → 只在页面真正被打开时才抛 module not found
 *   · @import 路径错 → 开发者工具静默忽略，表现为「样式莫名丢失」
 *   · usingComponents 路径错 → 组件渲染成空白，控制台只有一行 warning
 *   · ROUTE 指向未注册页面 → navigateTo 静默失败（fail 回调，无红屏）
 * 冒烟测试跑的是 service 层，覆盖不到以上任何一条。所以这里做一次纯静态的
 * 全仓路径解析，把「文件是否存在」这件事在提交前一次性钉死。
 *
 * ── 五组断言 ─────────────────────────────────────────────
 * A. app.json 注册页文件齐备（FAIL）
 *    pages[] 与 subPackages[].pages[] 每一项都必须有同名 .js 与 .wxml。
 *    .json / .wxss 缺失只记 INFO（小程序允许省略）。
 *
 * B. usingComponents 可解析（FAIL）
 *    app.json 全局组件 + 每个页面 .json 的组件表，路径按「以 / 开头则相对
 *    项目根，否则相对当前文件」解析，目标必须有 .js 与 .wxml。
 *
 * C. require 相对路径可解析（FAIL）
 *    只处理以 . 或 / 开头的说明符；裸包名（wx-server-sdk 等）跳过。
 *    解析顺序：原样 → 补 .js → 补 /index.js，与小程序/CommonJS 一致。
 *
 * D. wxss @import 可解析（FAIL）
 *    @import 的路径必须是真实存在的 .wxss 文件，写错不会报错只会丢样式。
 *
 * E. ROUTE 与 app.json 双向对齐（FAIL / INFO）
 *    · ROUTE 的每个取值都必须是 app.json 里注册过的页面（否则跳转静默失败）
 *    · 注册页没有对应 ROUTE 键 → INFO，因为启动页本就不该被 ROUTE 引用
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/**
 * 扫描范围：只查小程序运行时代码，第三方与文档目录不参与路径解析。
 *
 * 刻意不含 `scripts/`：工程脚本会把 require 语句写进**字符串字面量**里
 * （如 sync-cloud-lib.js 的 RISK_STORE_MARKER = "const store = require('./store');"
 * 是用来切分 core/risk.js 的锚点，并非真实引用），静态解析无法区分二者。
 * 脚本自身的 require 由 Node 执行时自然校验，不需要也不适合在这里守门。
 *
 * `custom-tab-bar/` 必须在列：它是**根级**目录，require 只退一级（`../core/config`），
 * 比 pages/、components/ 少一层，写错不会红屏、只表现为整条 tab 栏空白。
 */
const SCAN_DIRS = [
  'core', 'services', 'adapters', 'components', 'styles', 'pages',
  'subpackage_me', 'cloudfunctions', 'mock-data', 'custom-tab-bar'
];

/** 明确不需要 ROUTE 键的注册页：启动页是 app.json 首项，由小程序框架直接进入 */
const ROUTE_EXEMPT_PAGES = ['pages/launch/launch'];

const fails = [];
const infos = [];

function out(s) { fs.writeSync(1, s + '\n'); }
function fail(msg) { fails.push(msg); out('  FAIL  ' + msg); }
function info(msg) { infos.push(msg); }

/** 项目内相对路径（正斜杠），仅用于日志可读性 */
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }

/** 递归收集指定后缀的文件 */
function collect(dir, exts, acc) {
  acc = acc || [];
  if (!fs.existsSync(dir)) return acc;
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) { collect(full, exts, acc); continue; }
    if (exts.indexOf(path.extname(name)) >= 0) acc.push(full);
  }
  return acc;
}

/** 逐行遍历，跳过注释行（避免把文档里举例的路径当成真实引用） */
function eachCodeLine(file, cb) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (inBlock) {
      if (t.indexOf('*/') >= 0) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) { if (t.indexOf('*/') < 0) inBlock = true; continue; }
    if (t.startsWith('//') || t.startsWith('*')) continue;
    cb(raw, i + 1);
  }
}

/* ==================== app.json ==================== */

const appJsonPath = path.join(ROOT, 'app.json');
if (!fs.existsSync(appJsonPath)) {
  fail('app.json 不存在');
  out('\n结果：FAIL ' + fails.length);
  process.exit(1);
}

let appJson;
try {
  appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
} catch (e) {
  fail('app.json 不是合法 JSON：' + e.message);
  out('\n结果：FAIL ' + fails.length);
  process.exit(1);
}

/** 注册页全路径集合，形如 pages/swap-index/swap-index */
const registeredPages = [];
for (const p of (appJson.pages || [])) registeredPages.push(p);
for (const sp of (appJson.subPackages || [])) {
  for (const p of (sp.pages || [])) registeredPages.push(sp.root.replace(/\/$/, '') + '/' + p);
}

/* ==================== A. 注册页文件齐备 ==================== */

out('A. app.json 注册页文件齐备');
let pageCount = 0;
for (const page of registeredPages) {
  pageCount++;
  const base = path.join(ROOT, page);
  for (const must of ['.js', '.wxml']) {
    if (!fs.existsSync(base + must)) fail(rel(base + must) + ' 缺失（app.json 注册了 ' + page + '）');
  }
  for (const opt of ['.json', '.wxss']) {
    if (!fs.existsSync(base + opt)) info(page + ' 无 ' + opt + '（小程序允许省略）');
  }
}
out('  已核对 ' + pageCount + ' 个注册页');

/* ==================== B. usingComponents 可解析 ==================== */

out('\nB. usingComponents 可解析');

/**
 * 解析组件路径。小程序规则：以 / 开头相对项目根，否则相对当前 json 文件。
 * @param {string} spec 组件说明符
 * @param {string} fromFile 声明它的 .json 文件绝对路径
 * @returns {string} 组件基路径（不含后缀）
 */
function resolveComponent(spec, fromFile) {
  const base = spec.startsWith('/')
    ? path.join(ROOT, spec.slice(1))
    : path.resolve(path.dirname(fromFile), spec);
  return base;
}

let compCount = 0;
function checkUsingComponents(jsonFile) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  } catch (e) {
    fail(rel(jsonFile) + ' 不是合法 JSON：' + e.message);
    return;
  }
  const uc = doc.usingComponents;
  if (!uc) return;
  for (const key of Object.keys(uc)) {
    compCount++;
    const spec = uc[key];
    // 插件与抽象节点不是本地文件，跳过
    if (spec.startsWith('plugin://') || spec === 'abstract') continue;
    const base = resolveComponent(spec, jsonFile);
    for (const must of ['.js', '.wxml']) {
      if (!fs.existsSync(base + must)) {
        fail(rel(jsonFile) + ' 的组件 "' + key + '" → ' + spec + ' 缺 ' + must);
      }
    }
  }
}

checkUsingComponents(appJsonPath);
const allJson = [];
for (const d of SCAN_DIRS) collect(path.join(ROOT, d), ['.json'], allJson);
for (const f of allJson) {
  // package.json 之类没有 usingComponents，checkUsingComponents 内部会跳过
  if (path.basename(f) === 'package.json') continue;
  checkUsingComponents(f);
}
out('  已核对 ' + compCount + ' 条组件声明');

/* ==================== C. require 相对路径可解析 ==================== */

out('\nC. require 相对路径可解析');

/**
 * 按 CommonJS/小程序规则解析相对说明符。
 * @returns {string|null} 命中的真实文件绝对路径，未命中返回 null
 */
function resolveRequire(spec, fromFile) {
  const base = spec.startsWith('/')
    ? path.join(ROOT, spec.slice(1))
    : path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, base + '.js', base + '.json', path.join(base, 'index.js')];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

const allJs = [];
for (const d of SCAN_DIRS) collect(path.join(ROOT, d), ['.js'], allJs);

let reqCount = 0;
for (const file of allJs) {
  eachCodeLine(file, function (line, no) {
    const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const spec = m[1];
      // 裸包名（wx-server-sdk / 内置模块）不由本仓解析
      if (!spec.startsWith('.') && !spec.startsWith('/')) continue;
      reqCount++;
      if (!resolveRequire(spec, file)) {
        fail(rel(file) + ':' + no + '  require("' + spec + '") 无法解析');
      }
    }
  });
}
out('  已核对 ' + reqCount + ' 条相对 require（扫描 ' + allJs.length + ' 个 .js）');

/* ==================== D. wxss @import 可解析 ==================== */

out('\nD. wxss @import 可解析');

const allWxss = [];
for (const d of SCAN_DIRS) collect(path.join(ROOT, d), ['.wxss'], allWxss);
const appWxss = path.join(ROOT, 'app.wxss');
if (fs.existsSync(appWxss)) allWxss.push(appWxss);

let importCount = 0;
for (const file of allWxss) {
  eachCodeLine(file, function (line, no) {
    const re = /@import\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const spec = m[1];
      importCount++;
      const target = spec.startsWith('/')
        ? path.join(ROOT, spec.slice(1))
        : path.resolve(path.dirname(file), spec);
      if (!fs.existsSync(target)) {
        fail(rel(file) + ':' + no + '  @import "' + spec + '" 目标不存在');
      }
    }
  });
}
out('  已核对 ' + importCount + ' 条 @import（扫描 ' + allWxss.length + ' 个 .wxss）');

/* ==================== E. ROUTE 与 app.json 双向对齐 ==================== */

out('\nE. ROUTE 与 app.json 双向对齐');

const configSrc = fs.readFileSync(path.join(ROOT, 'core', 'config.js'), 'utf8');
const routeStart = configSrc.indexOf('const ROUTE = {');
if (routeStart < 0) {
  fail('core/config.js 中找不到 const ROUTE = {');
} else {
  // 从起始花括号做配对，取出整个对象字面量
  let i = configSrc.indexOf('{', routeStart);
  let depth = 0;
  let end = -1;
  for (; i < configSrc.length; i++) {
    if (configSrc[i] === '{') depth++;
    else if (configSrc[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) {
    fail('core/config.js 的 ROUTE 对象花括号不配对');
  } else {
    const body = configSrc.slice(routeStart, end);
    const routes = {};
    const re = /^\s*(\w+)\s*:\s*'([^']+)'/gm;
    let m;
    while ((m = re.exec(body)) !== null) routes[m[1]] = m[2];

    const routeKeys = Object.keys(routes);
    const registeredSet = {};
    for (const p of registeredPages) registeredSet[p] = true;

    // E1：ROUTE → app.json
    for (const k of routeKeys) {
      const v = routes[k];
      const page = v.replace(/^\//, '').split('?')[0];
      if (!registeredSet[page]) {
        fail('ROUTE.' + k + ' = "' + v + '" 指向未在 app.json 注册的页面 ' + page);
      }
    }

    // E2：app.json → ROUTE（缺键只记 INFO）
    const routedPages = {};
    for (const k of routeKeys) routedPages[routes[k].replace(/^\//, '').split('?')[0]] = k;
    for (const p of registeredPages) {
      if (!routedPages[p] && ROUTE_EXEMPT_PAGES.indexOf(p) < 0) {
        info('注册页 ' + p + ' 没有对应的 ROUTE 键');
      }
    }
    out('  已核对 ' + routeKeys.length + ' 个 ROUTE 键 ↔ ' + registeredPages.length + ' 个注册页');
  }
}

/* ==================== 汇总 ==================== */

out('');
if (infos.length) {
  out('INFO（不判失败）：');
  for (const s of infos) out('  · ' + s);
  out('');
}
out('结果：FAIL ' + fails.length + '，INFO ' + infos.length);
process.exit(fails.length ? 1 : 0);
