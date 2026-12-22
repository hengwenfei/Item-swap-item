/**
 * 看板「注册成功量」造数核对（scripts/check-dash-reg.js）
 *
 * 目的：把 admin.dash 的 regDone 口径钉成可验证的断言，避免改统计逻辑后
 * 没人发现数值跑偏。口径见 cloudfunctions/admin/dashboard.js L81-L94：
 *
 *   regDone = regUsers = count(users)
 *     ① create_time >= now - days × 86400000        （days 默认 30）
 *     ② comms 非空                                  （完成注册 = 选过小区）
 *     ③ comms 包含选中小区                           （未选小区时该条件不生效）
 *     ④ isFake !== true                             （勾「含水军数据」时该条件不生效）
 *     ⑤ 非后台账号（lib.isAdmin）
 *
 * register_done 埋点条数保留为 regEvents，仅作埋点完整性参考，不再作为 KPI 主值。
 * 这样数据看板与信息看板（admin.userInfo）的注册人数永远同口径。
 *
 * 造数走 scripts/cloud-sandbox.js 的内存云数据库（替身 db），**不连真实云环境、
 * 不写生产库**，所以可以随时反复跑；代价是沙箱不模拟云开发单次 1000 条读取上限
 * （见 cloud-sandbox.js 文件头「忠实度边界」第 2 条），该上限只能在真实环境验。
 *
 * 运行：node scripts/check-dash-reg.js
 */
'use strict';

const sandboxFactory = require('./cloud-sandbox');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

const sb = sandboxFactory.create();
const admin = sb.load('admin');

const ADMIN_OPENID = 'oAdmin';

/* ---------------- 输出与断言 ---------------- */

let passed = 0;
const failures = [];
const warnings = [];

function out(s) { process.stdout.write(s + '\n'); }

function ok(cond, label) {
  if (cond) { passed += 1; return true; }
  failures.push(label);
  out('  FAIL  ' + label);
  return false;
}

/** 精确等值断言：期望值与实际值都打出来，差值一眼可见 */
function eq(actual, expected, label) {
  if (actual === expected) {
    passed += 1;
    out('  PASS  ' + label + '（' + actual + '）');
    return true;
  }
  failures.push(label);
  out('  FAIL  ' + label + '\n        期望 ' + expected + '，实际 ' + actual
    + '，差 ' + (actual - expected));
  return false;
}

/** 已知缺陷：不阻断退出码，但必须被看见 */
function known(actual, expected, label, detail) {
  if (actual === expected) {
    passed += 1;
    out('  PASS  ' + label + '（' + actual + '）——已知缺陷已修复');
    return true;
  }
  warnings.push(label);
  out('  WARN  ' + label + '\n        期望 ' + expected + '，实际 ' + actual
    + '，少算 ' + (expected - actual) + ' 条');
  if (detail) { out('        ' + detail); }
  return false;
}

/* ---------------- 造数工具 ---------------- */

let seq = 0;

/** 一行 stats。comm 传空串即复刻真实前端埋点形态（core/cloud.js track 不传 comm） */
function stat(event, openid, ts, comm) {
  seq += 1;
  return {
    _id: 'S' + seq,
    openid: openid,
    event: event,
    page: 'pages/register/register',
    comm: comm === undefined ? '' : comm,
    extra: event === 'register_done' ? { comms: 1 } : null,
    ts: ts,
    create_time: ts,
    update_time: ts
  };
}

/** 批量造 register_done：n 条，落在 agoDays 天前同一时刻 */
function regs(n, openid, agoDays, comm) {
  const rows = [];
  const ts = NOW - agoDays * DAY;
  for (let i = 0; i < n; i++) { rows.push(stat('register_done', openid, ts, comm)); }
  return rows;
}

/** 基础用户表：一个超管（调接口用）+ 若干业主。create_time 供「同口径人数」对照 */
const USERS = [
  { _id: 'U_ADMIN', _openid: ADMIN_OPENID, role: 'super_admin', nickName: '管理员', coins: 0, create_time: NOW - 400 * DAY },
  { _id: 'U_A', _openid: 'oA', role: 'user', nickName: '业主A', community_id: 'C001', comms: ['C001'], coins: 0, create_time: NOW - 2 * DAY },
  { _id: 'U_B', _openid: 'oB', role: 'user', nickName: '业主B', community_id: 'C001', comms: ['C001'], coins: 0, create_time: NOW - 40 * DAY },
  { _id: 'U_C', _openid: 'oC', role: 'user', nickName: '业主C', community_id: 'C002', comms: ['C002'], coins: 0, create_time: NOW - 15 * DAY },
  { _id: 'U_D', _openid: 'oD', role: 'user', nickName: '业主D', community_id: 'C001', comms: ['C001'], coins: 0, create_time: NOW - 2 * DAY },
  { _id: 'U_E', _openid: 'oE', role: 'user', nickName: '业主E', community_id: 'C002', comms: ['C002'], coins: 0, create_time: NOW - 2 * DAY },
  { _id: 'U_F', _openid: 'oF', role: 'user', nickName: '水军F', community_id: 'C001', comms: ['C001'], isFake: true, coins: 0, create_time: NOW - 2 * DAY }
];

/** 调看板；失败直接抛，避免把「接口挂了」误判成「数字不对」 */
async function dash(query) {
  sb.as(ADMIN_OPENID);
  const res = await admin({ action: 'admin.dash', query: query || {} });
  if (!res || res.ok !== true) {
    throw new Error('admin.dash 调用失败：' + JSON.stringify(res));
  }
  return res.data;
}

/* ==================================================================
 * 场景一：全站口径 —— 验证时间窗、水军剔除、事件类型过滤
 * ==================================================================
 * 造数：
 *   业主A  2 天前   3 条 register_done      ← 近一周/近30天 都算
 *   业主C  15 天前  2 条 register_done      ← 仅近30天 算
 *   业主B  40 天前  4 条 register_done      ← 任何档位都不算（默认30天）
 *   水军F  2 天前   1 条 register_done      ← 默认剔除，勾「含水军」才恢复
 *   业主A  2 天前  10 条 app_launch         ← 干扰项，绝不能计入
 *
 * 期望：
 *   近30天 不含水军 = 3 + 2 = 5
 *   近30天 含水军   = 5 + 1 = 6
 *   近一周 不含水军 = 3
 *   近一周 含水军   = 3 + 1 = 4
 *   今年   不含水军 = 3 + 2 + 4 = 9
 * ================================================================== */
async function sceneAll() {
  out('\n【场景一】全站口径：时间窗 + 水军 + 事件类型');
  sb.reset();
  sb.seed('users', USERS);
  sb.seed('stats', [].concat(
    regs(3, 'oA', 2),
    regs(2, 'oC', 15),
    regs(4, 'oB', 40),
    regs(1, 'oF', 2),
    (function () {
      const rows = [];
      for (let i = 0; i < 10; i++) { rows.push(stat('app_launch', 'oA', NOW - 2 * DAY)); }
      return rows;
    })()
  ));

  let d = await dash({ days: 30 });
  eq(d.kpi.regDone, 4, '近30天 · 不含水军 · 全部小区（已完成注册 A/C/D/E）');
  eq(d.kpi.regUsers, 4, '近30天 · 注册 KPI 与 users 口径完全一致');
  eq(d.kpi.regEvents, 5, '埋点事件数保留为参考（A 3 条 + C 2 条）');

  d = await dash({ days: 30, includeFake: true });
  eq(d.kpi.regDone, 5, '近30天 · 含水军数据（A/C/D/E/F）');
  eq(d.kpi.regEvents, 6, '近30天 · 含水军的埋点事件数');

  d = await dash({ days: 7 });
  eq(d.kpi.regDone, 3, '近一周 · 不含水军（A/D/E）');
  eq(d.kpi.regEvents, 3, '近一周 · 埋点事件数');

  d = await dash({ days: 7, includeFake: true });
  eq(d.kpi.regDone, 4, '近一周 · 含水军数据');

  d = await dash({ days: 365 });
  eq(d.kpi.regDone, 5, '今年 · 不含水军（A/B/C/D/E，B 为 40 天前）');

  /* 自定义区间：start/end 显式传入，验证 end 上限（区间之后的数据不能算进来） */
  const t0 = Date.now();
  d = await dash({ start: t0 - 20 * 86400000, end: t0 - 10 * 86400000 });
  eq(d.kpi.regDone, 1, '自定义 10~20 天前 · 只命中 15 天前的 C');

  d = await dash({ start: t0 - 3 * 86400000, end: t0 });
  eq(d.kpi.regDone, 3, '自定义近 3 天 · A/D/E（2 天前）');

  d = await dash({ days: 30 });
  eq(d.kpi.uv, 2, '近30天 UV 不受 register_done 条数影响（A、C 共 2 人）');
}

/* ==================================================================
 * 场景二：小区口径 —— 注册 KPI 走 users.comms
 * ==================================================================
 * 注册量已改为按 users 表统计，不再依赖 stats.comm，
 * 因此选中小区后能正确命中真实注册（旧口径下 comm='' 会整批漏掉）。
 *
 * 造数形态：
 *   业主A  3 条 comm=''       ← 真实前端埋点形态（不影响 users 口径）
 *   业主D  1 条 comm='C001'
 *   业主E  1 条 comm='C002'
 *
 * 期望：选 C001 → 2 人（A/D）；选 C002 → 2 人（C/E）
 * ================================================================== */
async function sceneComm() {
  out('\n【场景二】小区口径：注册 KPI 走 users.comms（不再受 stats.comm 影响）');
  sb.reset();
  sb.seed('users', USERS);
  sb.seed('stats', [].concat(
    regs(3, 'oA', 2, ''),
    regs(1, 'oD', 2, 'C001'),
    regs(1, 'oE', 2, 'C002')
  ));

  let d = await dash({ days: 30 });
  eq(d.kpi.regDone, 4, '未选小区 · 全站已完成注册（A/C/D/E）');
  eq(d.kpi.regEvents, 5, '未选小区 · 埋点事件数（3+1+1，仅作参考）');

  d = await dash({ days: 30, comm: 'C001' });
  /* 注册 KPI 已改走 users.comms，不再受 stats.comm 恒空缺陷影响 */
  eq(d.kpi.regDone, 2, '选小区 C001（A/D，走 users.comms 过滤）');
  eq(d.kpi.regUsers, 2, '选小区 C001 · users 口径一致');

  d = await dash({ days: 30, comm: 'C002' });
  eq(d.kpi.regDone, 2, '选小区 C002（C/E）');
}

/* ---------------- 主流程 ---------------- */

async function main() {
  out('看板「注册成功量」造数核对');
  out('数据源：cloud-sandbox 内存库（不连真实环境）  now=' + new Date(NOW).toLocaleString('zh-CN'));

  await sceneAll();
  await sceneComm();

  out('\n———————————————————————————————');
  out('结果：PASS ' + passed + ' / FAIL ' + failures.length
    + (warnings.length ? ' / WARN ' + warnings.length : ''));
  if (failures.length) {
    out('失败用例：');
    failures.forEach(function (f) { out('  · ' + f); });
  }
  if (warnings.length) {
    out('已知缺陷（不阻断）：');
    warnings.forEach(function (w) { out('  · ' + w); });
  }
  out('备注：沙箱不模拟云开发单次 1000 条读取上限，超量截断需在真实环境另验。');
  process.exit(failures.length ? 1 : 0);
}

main().catch(function (e) {
  out('\n脚本异常：' + (e && e.stack || e));
  process.exit(2);
});
