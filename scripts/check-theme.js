#!/usr/bin/env node
/**
 * P0 换肤守门脚本 —— 旧色板残留台账 + 黄底白字对比度陷阱
 *
 * 用法：node scripts/check-theme.js          （台账模式：残留只列清单，不判失败）
 *       node scripts/check-theme.js --strict （残留也判失败，用于换肤收尾阶段）
 * 退出码：0 = 无 FAIL；1 = 存在 FAIL
 *
 * ── 为什么需要这个脚本 ───────────────────────────────────
 * dev-plan-v2 §0 决策 D3 / 风险 R4 要求把「社区邻里」旧绿色板整体换成柚安觅柚黄。
 * 但换肤的杠杆并不在一处：styles/variables.wxss 目前没有被任何页面 @import，
 * 真正生效的是 styles/common.wxss（10 个主包页面 wxss 都引它）+ 各页面/组件 wxss
 * 里的硬编码 hex。这意味着换肤必然是一次「逐文件走查」，而人一定会漏。
 *
 * ── 两类断言，严格程度刻意不同 ───────────────────────────
 * A. 共享层必须干净（FAIL，无豁免）
 *    styles/variables.wxss、styles/common.wxss、app.wxss、pages/launch/launch.wxss
 *    这四个文件是全局地基，任何旧色残留都会立刻污染所有页面，直接判失败。
 *
 * B. 页面/组件层是台账（INFO，--strict 时升为 FAIL）
 *    P0 只迁地基，页面按 dev-plan 各自的阶段（P2~P7）换肤。这里输出
 *    「哪个文件、哪个旧色、出现几次、应换成什么」的清单，作为逐页走查的
 *    工作台账，避免后续阶段重新考古。
 *
 * C. 黄底白字对比度陷阱（FAIL，无豁免）
 *    柚安觅主色 #F7C948 是**黄色实心配深色字**（原型 .btn-p{background:var(--yel);
 *    color:var(--tx)}）。旧代码的实心按钮是「深绿底 + 白字」，机械替换色值会得到
 *    白字压黄底，对比度约 1.9:1，完全不可读，而且开发者工具里不报错。
 *    所以这里对每个 CSS 规则块做检查：background 是柚黄而 color 是白 → FAIL。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const STRICT = process.argv.indexOf('--strict') >= 0;

const SCAN_DIRS = ['core', 'services', 'adapters', 'components', 'styles', 'pages', 'subpackage_me'];

/**
 * 旧色板 → 柚安觅色板映射表。
 * 「应换成」一栏给出的是**语义**而非唯一答案：同一个旧绿在不同上下文里
 * 分别对应实心底 / 文字 / 浅底 / 描边四种新值，必须人工按上下文选，
 * 这也是为什么本脚本默认只做台账、不做自动替换。
 */
const OLD_PALETTE = {
  '1f9d63': '主色绿 → 实心底 #F7C948 / 文字 #B58A12 / 描边 #F7C948',
  'e8f6ef': '主色浅底 → #FFF6E0',
  '1f2329': '主文字 → #3D3D3D',
  '646a73': '次文字 → #9E9E9E',
  '8f959e': '弱文字 → #9E9E9E（正文）/ #C7C7C7（纯装饰）',
  'b8bcc4': '占位符 → #C7C7C7',
  'c9cdd4': '强边框 → #C7C7C7',
  'dcdfe6': '边框 → #EFEFEF',
  'e5e6eb': '边框 → #EFEFEF',
  'f0f1f2': '分隔线 → #EFEFEF',
  'f5f6f7': '页面底/分隔线 → #FFFFFF（页面底）/ #EFEFEF（分隔线）',
  'f2f3f5': '灰底 → #FAFAFA',
  'eef0f2': '灰底 → #FAFAFA',
  'e64545': '危险 → #E4635C',
  'fdecec': '危险浅底 → #FDECEA',
  'f3c1c1': '危险边框 → #F7D2CF',
  'f0883a': '警示 → #F5A25D（底）/ #C67024（文字）',
  'fff3e6': '警示浅底 → #FFF0E3',
  'ecf2ff': '信息浅底 → #F0F8E3（改用叶绿系）',
  '3d7eff': '信息色 → #5F8C22（改用叶绿系）',
  'fff8e6': '提示条底 → #FFF6E0',
  'a06a12': '提示条字 → #B58A12'
};

/** A 组：共享地基，旧色零容忍 */
const HARD_FILES = [
  'styles/variables.wxss',
  'styles/common.wxss',
  'app.wxss',
  'pages/launch/launch.wxss'
];

const fails = [];
const ledger = [];   // { file, hex, count, lines }

function out(s) { fs.writeSync(1, s + '\n'); }
function fail(msg) { fails.push(msg); out('  FAIL  ' + msg); }
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }

function collect(dir, exts, acc) {
  acc = acc || [];
  if (!fs.existsSync(dir)) return acc;
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) { collect(full, exts, acc); continue; }
    if (exts.indexOf(path.extname(name)) >= 0) acc.push(full);
  }
  return acc;
}

/** 去掉块注释与行注释，避免把说明文字里举例的旧色值当成真实用色 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, function (m) { return m.replace(/[^\n]/g, ' '); })
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const HEX_RE = /#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;

/** 把 3 位缩写展开成 6 位，便于与映射表比对 */
function normalize(hexBody) {
  const h = hexBody.toLowerCase();
  return h.length === 3 ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2] : h;
}

/* ==================== A + B. 旧色板扫描 ==================== */

out('A/B. 旧色板残留扫描');

const hardSet = {};
for (const f of HARD_FILES) hardSet[f.replace(/\//g, path.sep)] = true;

const targets = [];
for (const d of SCAN_DIRS) collect(path.join(ROOT, d), ['.wxss', '.wxml', '.js'], targets);

let scanned = 0;
for (const file of targets) {
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  scanned++;
  const r = rel(file);
  const isHard = !!hardSet[path.relative(ROOT, file)];

  const hits = {};   // hex → [lineNo...]
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    HEX_RE.lastIndex = 0;
    let m;
    while ((m = HEX_RE.exec(lines[i])) !== null) {
      const h = normalize(m[1]);
      if (!OLD_PALETTE[h]) continue;
      if (!hits[h]) hits[h] = [];
      hits[h].push(i + 1);
    }
  }

  for (const h of Object.keys(hits)) {
    if (isHard) {
      fail(r + ' 第 ' + hits[h].join(',') + ' 行仍有旧色 #' + h + '（共享地基，必须清零）→ ' + OLD_PALETTE[h]);
    } else {
      ledger.push({ file: r, hex: h, lines: hits[h] });
    }
  }
}
out('  已扫描 ' + scanned + ' 个文件（.wxss/.wxml/.js，注释不计）');

/* ==================== C. 黄底白字对比度陷阱 ==================== */

out('\nC. 黄底白字对比度陷阱');

const YELL = ['#f7c948', '#fff6e0'];           // 柚黄实心底 / 浅底，都压不住白字
const WHITE = ['#fff', '#ffffff', 'white'];

/** 取出声明里的 background / color 取值（只看颜色关键字与 hex） */
function pickColor(decls, prop) {
  const re = new RegExp('(?:^|[;{\\s])' + prop + '\\s*:\\s*([^;}]+)', 'i');
  const m = re.exec(decls);
  return m ? m[1].trim().toLowerCase() : '';
}

const wxssFiles = targets.filter(function (f) { return f.endsWith('.wxss'); });
let blockCount = 0;
for (const file of wxssFiles) {
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    const decls = m[2];
    if (!/background/.test(decls)) continue;
    blockCount++;

    const bg = pickColor(decls, 'background(?:-color)?');
    const fg = pickColor(decls, 'color');
    if (!bg || !fg) continue;

    const bgIsYell = YELL.some(function (c) { return bg.indexOf(c) >= 0; });
    const fgIsWhite = WHITE.some(function (c) { return fg === c || fg.indexOf(c + ' ') === 0 || fg.indexOf(c + ';') >= 0; });
    if (bgIsYell && fgIsWhite) {
      fail(rel(file) + ' 规则 "' + selector + '"：柚黄底 (' + bg + ') 配白字 (' + fg +
           ')，对比度不足；前景必须改为 #3D3D3D');
    }
  }
}
out('  已核对 ' + blockCount + ' 个含 background 的规则块（扫描 ' + wxssFiles.length + ' 个 .wxss）');

/* ==================== 台账输出 ==================== */

if (ledger.length) {
  out('\n旧色板残留台账（' + (STRICT ? '--strict 模式，计入 FAIL' : '默认不判失败，供逐页走查') + '）：');
  const byFile = {};
  for (const e of ledger) {
    if (!byFile[e.file]) byFile[e.file] = [];
    byFile[e.file].push(e);
  }
  const files = Object.keys(byFile).sort();
  let total = 0;
  for (const f of files) {
    const items = byFile[f];
    const n = items.reduce(function (s, e) { return s + e.lines.length; }, 0);
    total += n;
    out('  ' + f + '  (' + n + ' 处)');
    for (const e of items) {
      out('      #' + e.hex + ' ×' + e.lines.length + '  行 ' + e.lines.join(',') + '  → ' + OLD_PALETTE[e.hex]);
    }
  }
  out('  小计：' + files.length + ' 个文件 / ' + total + ' 处');
  if (STRICT) {
    for (const f of files) fail('[--strict] ' + f + ' 仍有旧色板残留');
  }
} else {
  out('\n旧色板残留台账：已清零');
}

out('\n结果：FAIL ' + fails.length + '，台账文件 ' +
  (ledger.length ? Object.keys(ledger.reduce(function (a, e) { a[e.file] = 1; return a; }, {})).length : 0) + ' 个');
process.exit(fails.length ? 1 : 0);
