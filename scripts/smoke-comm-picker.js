/**
 * 小区选择器数据源（utils/comm-picker.js）页面级断言
 *
 * smoke-register.js 的 B/E 段已经锁死了 listCommunities 的服务端契约，本脚本只补
 * 「页面侧怎么用这个契约」这一层，即 register step2 与 community-add 共用的检索态：
 *   ① 分页：首页 PAGE_SIZE 条、触底追加不覆盖、hasMore=false 后不再发请求；
 *   ② 关键词：输入受控回写 + 防抖重搜，中文按名称、纯数字按编号、字母按拼音；
 *   ③ 定位：切 loc 模式后按距离升序、每行带 distance 文案、半径受 MAX_RADIUS_KM 约束，
 *      且与关键词正交（定位态下仍可搜）；
 *   ④ 降级：定位失败不清空已渲染列表、不重复弹提示（core/location 已经引导过授权），
 *      请求失败只收 loading；
 *   ⑤ 时序：seq 丢弃过期响应、locate 并发去重、loadMore 在飞期间不重复发；
 *   ⑥ 复用：ns 命名空间可换、onChange 把累计行交给页面加工派生态（如已加入标记）。
 *
 * 运行：node scripts/smoke-comm-picker.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩 ---------------- */

const ROOT = path.resolve(__dirname, '..');
/** 小区主数据子集（300 条，源自 docs/西安-二手房小区数据.csv） */
const COMM = require(path.join(ROOT, 'mock-data', 'communities'));

const mem = {};
let locCalls = 0;
let modalCalls = 0;
let toastCalls = 0;
/** locFail=true 时 getLocation 走失败回调，用于验证降级路径 */
let locFail = false;

global.wx = {
  getStorageSync: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : ''; },
  setStorageSync: function (k, v) { mem[k] = v; },
  removeStorageSync: function (k) { delete mem[k]; },
  clearStorageSync: function () { Object.keys(mem).forEach(function (k) { delete mem[k]; }); },
  getSystemInfoSync: function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; },
  showToast: function () { toastCalls += 1; },
  hideToast: function () {},
  showLoading: function () {},
  hideLoading: function () {},
  showModal: function () { modalCalls += 1; },
  getLocation: function (opt) {
    locCalls += 1;
    if (locFail) {
      opt.fail({ errMsg: 'getLocation:fail auth deny' });
      return;
    }
    /* 原点取默认小区自身坐标：断言不依赖任何具体地理知识 */
    opt.success({ longitude: COMM.CENTER.longitude, latitude: COMM.CENTER.latitude });
  }
};
global.getApp = function () { return undefined; };
global.getCurrentPages = function () { return []; };
global.Page = function () {};

/* ---------------- 断言工具 ---------------- */

let passed = 0;
const failures = [];
function out(s) { fs.writeSync(1, s + '\n'); }
function ok(cond, label) {
  if (cond) { passed += 1; return true; }
  failures.push(label);
  out('  FAIL  ' + label);
  return false;
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { passed += 1; return true; }
  failures.push(label);
  out('  FAIL  ' + label + '\n        期望 ' + e + '\n        实际 ' + a);
  return false;
}
function group(title) { out('\n' + title); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---------------- 被测对象 ---------------- */

const services = require(path.join(ROOT, 'services', 'index'));
const picker = require(path.join(ROOT, 'utils', 'comm-picker'));
const config = require(path.join(ROOT, 'core', 'config'));
const store = require(path.join(ROOT, 'core', 'store'));

const PAGE_SIZE = picker.PAGE_SIZE;
const TOTAL = COMM.LIST.length;
const DEF_ID = COMM.DEFAULT_ID;
const DEF = COMM.LIST.filter(function (c) { return c.id === DEF_ID; })[0];
const RADIUS = config.COMMUNITY.MAX_RADIUS_KM;

/**
 * 假页面：data 与 setData 扁平存储，键名就是 picker 写出的 'comm.xxx'。
 * 真实小程序 setData 支持点号路径，这里等价实现即可。
 */
function fakePage() {
  const d = {};
  return { data: d, setData: function (p) { Object.assign(d, p); }, _d: d };
}

function ids(list) { return list.map(function (c) { return c.id; }); }

(async function main() {
  out('小区选择器数据源（utils/comm-picker.js）断言');
  await services.bootstrap.ensure({});
  /*
   * 本脚本断言的是 mock 子集（300 条）下的检索行为，但 env.config.js 切到 prod 后
   * defaultApiMode=cloud 且生产不回落 mock，本桩又没有 wx.cloud，每次调用都会
   * 判成「云开发不可用」。ensure 之后显式钉到 mock（auth.init 只在 ensure 内
   * 解析一次 apiMode，先设会被它改回去；与 check-api-mode.js 同款手段），
   * 云侧契约由 smoke-register.js 的 E 段沙箱用例负责。
   */
  store.setRuntime({ apiMode: 'mock' });

  const page = fakePage();
  const p = picker.create(page);
  const d = page._d;

  group('A. 首屏：评分降序第一页');
  await p.init();
  eq(d['comm.list'].length, PAGE_SIZE, 'A1 首屏 PAGE_SIZE 条');
  eq(d['comm.total'], TOTAL, 'A2 total 等于 mock 子集条数');
  eq(d['comm.hasMore'], true, 'A3 hasMore=true');
  eq(d['comm.mode'], 'score', 'A4 mode=score');
  eq(d['comm.loading'], false, 'A5 加载完 loading 收掉');
  const scores = d['comm.list'].map(function (c) { return c.score || 0; });
  ok(scores.every(function (s, i) { return i === 0 || scores[i - 1] >= s; }), 'A6 评分降序');
  ok(d['comm.list'].every(function (c) { return c.distance === ''; }),
    'A7 非定位模式 distance 为空串（页面 wx:if 隐藏整段）');

  group('B. 触底翻页：追加不覆盖');
  const firstId = d['comm.list'][0].id;
  await p.loadMore();
  eq(d['comm.list'].length, PAGE_SIZE * 2, 'B1 第二页后累计 2 页');
  eq(d['comm.list'][0].id, firstId, 'B2 追加式：首条不变');
  const two = ids(d['comm.list']);
  eq(new Set(two).size, two.length, 'B3 两页无重复 id');

  group('C. 到底后不再发请求');
  for (let i = 0; i < 30; i += 1) { await p.loadMore(); }
  eq(d['comm.list'].length, TOTAL, 'C1 翻到底共 ' + TOTAL + ' 条');
  eq(d['comm.hasMore'], false, 'C2 hasMore=false');
  await p.loadMore();
  eq(d['comm.list'].length, TOTAL, 'C3 到底后 loadMore 不再增长');

  group('D. 关键词：中文按名称包含');
  p.input({ detail: { value: '  太和  ' } });
  eq(d['comm.kw'], '  太和  ', 'D1 输入框受控值原样回写（含空格）');
  await sleep(500);
  ok(d['comm.list'].length > 0, 'D2 命中「太和」' + d['comm.list'].length + ' 条');
  ok(d['comm.list'].every(function (c) { return c.name.indexOf('太和') > -1; }), 'D3 每行名称都含「太和」');
  ok(d['comm.total'] >= d['comm.list'].length, 'D4 total 不小于本页条数');
  eq(d['comm.hasMore'], d['comm.total'] > PAGE_SIZE, 'D5 hasMore 与 total 一致');
  ok(ids(d['comm.list']).indexOf(DEF_ID) > -1, 'D6 命中默认小区 ' + DEF.name);

  group('E. 关键词：纯数字按小区编号精确');
  p.input({ detail: { value: DEF_ID } });
  await sleep(500);
  eq(ids(d['comm.list']), [DEF_ID], 'E1 编号精确命中 1 条');
  eq(d['comm.list'][0].name, DEF.name, 'E2 反查带出小区名');

  group('F. 关键词：字母按拼音包含');
  const py = DEF.pinyin.slice(0, 6);
  p.input({ detail: { value: py } });
  await sleep(500);
  ok(d['comm.list'].length > 0 && d['comm.list'].every(function (c) {
    return String(c.pinyin || '').indexOf(py) > -1;
  }), 'F1 拼音「' + py + '」命中 ' + d['comm.list'].length + ' 条且每行 pinyin 含之');
  ok(ids(d['comm.list']).indexOf(DEF_ID) > -1, 'F2 拼音命中默认小区');

  group('G. 清空关键词回到全量');
  await p.clearKw();
  eq(d['comm.kw'], '', 'G1 kw 清空');
  eq(d['comm.total'], TOTAL, 'G2 回到全量');
  eq(d['comm.list'].length, PAGE_SIZE, 'G3 回到第一页');

  group('H. 定位：按距离升序 + distance 文案');
  /* bootstrap 内部也会取定位，所以按增量断言而非绝对值 */
  let base = locCalls;
  await p.locate();
  eq(locCalls - base, 1, 'H1 定位调了一次 wx.getLocation');
  eq(d['comm.mode'], 'loc', 'H2 mode=loc');
  eq(d['comm.locating'], false, 'H3 定位完成后 locating 收掉（否则按钮永远显示「定位中」）');
  ok(d['comm.list'].length > 0, 'H4 附近命中 ' + d['comm.list'].length + ' 条');
  ok(d['comm.list'].every(function (c) { return c.distance !== ''; }), 'H5 定位模式每行有 distance 文案');
  const kms = d['comm.list'].map(function (c) { return c.distance_km; });
  ok(kms.every(function (k, i) { return i === 0 || kms[i - 1] <= k; }), 'H6 距离升序');
  ok(kms.every(function (k) { return k >= 0 && k <= RADIUS; }), 'H7 全部落在 MAX_RADIUS_KM=' + RADIUS + ' 内');
  eq(d['comm.list'][0].id, DEF_ID, 'H8 原点即默认小区，排第一');
  eq(d['comm.list'][0].distance, '0m', 'H9 原点距离文案 0m');

  group('I. 定位与关键词正交');
  p.input({ detail: { value: DEF_ID } });
  await sleep(500);
  eq(d['comm.mode'], 'loc', 'I1 搜索不改定位模式');
  eq(d['comm.list'][0].id, DEF_ID, 'I2 定位态下按编号仍命中');
  ok(d['comm.list'][0].distance !== '', 'I3 定位态下搜索结果仍带 distance');

  group('J. 退出定位：只摘地理约束，关键词保留');
  await p.exitLoc();
  eq(d['comm.mode'], 'score', 'J1 mode 回 score');
  eq(d['comm.kw'], DEF_ID, 'J2 退出定位不清空关键词');
  eq(d['comm.total'], 1, 'J3 仍按关键词命中 1 条');
  ok(d['comm.list'].every(function (c) { return c.distance === ''; }), 'J4 distance 回空串');
  await p.clearKw();
  eq(d['comm.total'], TOTAL, 'J5 清空关键词后回全量');
  eq(d['comm.list'].length, PAGE_SIZE, 'J6 回到第一页');

  group('K. 定位失败：保持原模式与列表，不重复提示');
  const beforeLen = d['comm.list'].length;
  locFail = true;
  base = modalCalls;
  await p.locate();
  eq(d['comm.mode'], 'score', 'K1 定位失败不改模式');
  eq(d['comm.list'].length, beforeLen, 'K2 定位失败不清空已渲染列表');
  eq(d['comm.locating'], false, 'K3 locating 收掉');
  eq(modalCalls - base, 1, 'K4 授权失败由 core/location 弹去设置引导（picker 不重复提示）');
  locFail = false;

  group('L. 请求失败只收 loading');
  const origList = services.user.listCommunities;
  const toastBase = toastCalls;
  services.user.listCommunities = function () { return Promise.reject(new Error('network down')); };
  await p.reset();
  eq(d['comm.loading'], false, 'L1 失败后 loading 收掉（否则「加载中…」卡死）');
  eq(d['comm.list'].length, beforeLen, 'L2 失败不清空列表');
  services.user.listCommunities = origList;
  eq(toastCalls - toastBase, 0, 'L3 picker 自身不弹 toast（避免与 core/location 的提示叠加）');

  group('M. 时序：并发去重与 seq 丢弃过期响应');
  base = locCalls;
  const l1 = p.locate();
  const l2 = p.locate();
  await Promise.all([l1, l2]);
  eq(locCalls - base, 1, 'M1 locate 并发只发一次 wx.getLocation');
  eq(d['comm.mode'], 'loc', 'M2 并发 locate 后仍进定位模式');
  await p.exitLoc();

  const r1 = p.reset();
  const r2 = p.reset();
  await Promise.all([r1, r2]);
  eq(d['comm.list'].length, PAGE_SIZE, 'M3 并发 reset 后列表仍是单页（旧响应被 seq 丢弃）');
  eq(d['comm.loading'], false, 'M4 loading 收掉');

  const inFlight = p.reset();
  p.loadMore();
  await inFlight;
  eq(d['comm.list'].length, PAGE_SIZE, 'M5 reset 在飞期间 loadMore 不追加旧页');

  group('N. 复用：ns 命名空间与 onChange');
  let changed = 0;
  let lastRows = null;
  const page2 = fakePage();
  const p2 = picker.create(page2, {
    ns: 'pick',
    onChange: function (rows) { changed += 1; lastRows = rows; }
  });
  await p2.init();
  ok(Array.isArray(page2._d['pick.list']), 'N1 ns=pick 时写到 pick.*');
  eq(page2._d['comm.list'], undefined, 'N2 不污染默认 comm.* 命名空间');
  eq(changed, 1, 'N3 首屏触发一次 onChange');
  eq(lastRows.length, PAGE_SIZE, 'N4 onChange 收到当前累计行');
  await p2.loadMore();
  eq(changed, 2, 'N5 翻页再触发 onChange');
  eq(lastRows.length, PAGE_SIZE * 2, 'N6 onChange 行数为累计值（community-add 据此刷新已加入标记）');

  group('O. defaults() 与页面 data 初值一致');
  const dv = picker.defaults();
  eq(Object.keys(dv).sort(), ['hasMore', 'kw', 'list', 'loading', 'locating', 'mode', 'total'],
    'O1 defaults 字段齐全（页面 data.comm 初值直接取它）');
  eq(dv.list, [], 'O2 初始列表为空');
  eq(dv.mode, 'score', 'O3 初始为评分降序模式');
  eq(dv.loading || dv.locating, false, 'O4 初始无进行中态');

  out('\n────────────────────────────────');
  if (failures.length) {
    out('通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
    process.exit(1);
  }
  out('通过 ' + passed + ' 项，失败 0 项');
  out('全部通过');
})().catch(function (e) {
  out('脚本异常：' + ((e && e.stack) || e));
  process.exit(1);
});
