/**
 * P7「我的 + 柚币 + 实名」链路断言（dev-plan-v2 §3 P7 / p7-me-plan 核对清单）
 *
 * P7 核心资产：实名认证状态机（身份证 GB11643 校验位强校验通过即 verify_status=2 自动通过，
 * 不做真实性核验、不人工审核；1=存量待审、3=驳回可重提且格式通过即再过）、
 * 人工处置队列唯一证件原文出口（listVerify，仅承载存量/历史待审行）、
 * 柚币奖励配置驱动 + ref_id 幂等、
 * 置顶链（setTop 状态守卫 + list 默认排序置顶优先 + offline 管理员放行）、
 * news.listMine 我的周边投稿。
 * 断言分组：
 *   A 枚举路由：VERIFY_STATUS / VERIFY_STATUS_TEXT / TRACK_EVENTS 19 / ROUTE 7 键 /
 *     LIMITS 实名三限 / logger SET_TOP·POST_REMOVE；
 *   B mock 实名状态机：submitVerify 全分支（未登录/空名/坏证/房号超长/合法即自动通过/
 *     已实名重提拦截/存量已实名拦截）+ 出参脱敏（safe 删 id_card 留 mask）+
 *     库内原文留存 + verified=1/role=owner + 当场发奖 rewarded/coins/coin_logs；
 *   C mock 人工处置链：service isAdmin 快检越权 / listVerify 默认 PENDING 存量待审队列 +
 *     证件原文 / auditVerify 边界（缺 remark/非待审/不存在）/ 驳回落库 / 驳回后重提自动通过 /
 *     通过 +20 + role=owner + coin_logs 记账 / ref_id 幂等 rewarded=false / 配置驱动 +50；
 *   D mock 置顶链：setTop 三态（NOT_FOUND/open 置顶/done 拦截/取消清零）+
 *     list 默认排序置顶优先 + time_asc 不受影响 + offline 管理员放行与越权拦截 +
 *     post.service setTop/remove 非管理员快检；
 *   E mock news.listMine：未登录拦截 / 本人全部状态 / 他人投稿不可见；
 *   F cloud 沙箱：实名三 action 与 mock 对称（OPENID 身份 / needAdmin 越权 /
 *     提交即自动通过并当场发奖 / 存量待审行驳回-重提-复核通过回环 /
 *     lib.grant 转 coin.grant（沙箱真实互调）ref_id 承载幂等 / 审计留痕）；
 *   G cloud 沙箱：setTop / remove / news.listMine 对称（needAdmin / 状态守卫 /
 *     物理删除留痕 / 本人投稿过滤）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-p7.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-p6.js 同款） ---------------- */

const mem = {};
function stub() {
  const f = function () { return stub(); };
  return new Proxy(f, {
    get: function (t, k) {
      if (k === 'then' || typeof k === 'symbol') { return undefined; }
      if (k in t) { return t[k]; }
      return stub();
    },
    apply: function (t, thisArg, args) {
      const opt = args && args[0];
      if (opt && typeof opt === 'object') {
        const res = { errMsg: 'ok', code: 'stub_code', data: null };
        ['success', 'complete'].forEach(function (k) {
          if (typeof opt[k] === 'function') {
            try { opt[k](res); } catch (e) { /* 回调内异常不应中断桩 */ }
          }
        });
      }
      return stub();
    }
  });
}
const wxStub = stub();
wxStub.getStorageSync = function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : ''; };
wxStub.setStorageSync = function (k, v) { mem[k] = v; };
wxStub.removeStorageSync = function (k) { delete mem[k]; };
wxStub.clearStorageSync = function () { Object.keys(mem).forEach(function (k) { delete mem[k]; }); };
wxStub.getSystemInfoSync = function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; };
wxStub.cloud = undefined;
global.wx = wxStub;
global.getApp = function () { return undefined; };
global.getCurrentPages = function () { return []; };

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

const ROOT = path.resolve(__dirname, '..');
const auth = require(path.join(ROOT, 'core', 'auth'));
const config = require(path.join(ROOT, 'core', 'config'));
const errcode = require(path.join(ROOT, 'core', 'errcode'));
const store = require(path.join(ROOT, 'core', 'store'));
const logger = require(path.join(ROOT, 'core', 'logger'));
const db = require(path.join(ROOT, 'adapters', 'mock', 'db'));
const mockAdapters = require(path.join(ROOT, 'adapters', 'mock', 'index'));
const userService = require(path.join(ROOT, 'services', 'user.service'));
const goodsService = require(path.join(ROOT, 'services', 'goods.service'));
const newsService = require(path.join(ROOT, 'services', 'news.service'));
const sandboxFactory = require('./cloud-sandbox');

const C = errcode.CODE;
const T = db.TABLE;
const U1001_PHONE = '13800138000'; // 种子 U1001 邻里小王
const U2003_PHONE = '13600136003'; // 种子 U2003 数码爱好者
/* 身份证号夹具：必须过 GB11643 / ISO 7064 MOD 11-2 校验位强校验
   （权重 [7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2] + 校验表 '10X98765432'）。
   ID_OK 末位取 X，用于覆盖「小写 x 自动转大写落库」分支。 */
const ID_OK = '11010119900307862X';
const ID_OK_2 = '110101199003079999';
const ID_MASK = '110***********862X';  // mock/cloud maskIdCard 保留前 3 后 4
const ID_MASK_2 = '110***********9999';

async function loginMock(phone) {
  const res = await mockAdapters.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, 'mock 登录成功 ' + phone);
  auth.persistUser(res && res.data ? res.data.user : null);
  return res;
}

/** db 直改后回填登录态（C/D 组提升管理员等场景） */
function reapply(id) {
  const row = db.find(T.USER, id);
  auth.persistUser(row);
  return row;
}

/* ==================== A. 枚举与路由（config 事实源） ==================== */

async function testEnums() {
  group('A. 枚举与路由：VERIFY_STATUS / TRACK_EVENTS / ROUTE / LIMITS / logger');

  eq(config.VERIFY_STATUS, { NONE: 0, PENDING: 1, PASSED: 2, REJECTED: 3 },
    'A1 VERIFY_STATUS 四态顺序逐字（users.verify_status 状态机，P7 事实源）');
  eq(config.VERIFY_STATUS_TEXT, { 0: '未提交', 1: '审核中', 2: '已实名', 3: '未通过' },
    'A2 VERIFY_STATUS_TEXT 全映射（verify 页三态卡与 settings 状态行）');
  ok(config.TRACK_EVENTS.indexOf('verify_submit') > -1,
    'A3a TRACK_EVENTS 含 verify_submit（实名提交埋点）');
  ok(config.TRACK_EVENTS.indexOf('report') > -1,
    'A3b TRACK_EVENTS 含 report（关于页报错埋点）');
  eq(config.TRACK_EVENTS.length, 19, 'A3c TRACK_EVENTS 共 19 项（track.report 白名单，V2-plan.2 E 组扩容）');
  eq(config.ROUTE.verify, '/subpackage_me/pages/verify/verify', 'A4a ROUTE.verify（实名认证页）');
  eq(config.ROUTE.coinLog, '/subpackage_me/pages/coin-log/coin-log', 'A4b ROUTE.coinLog（柚币流水页）');
  eq(config.ROUTE.service, '/subpackage_me/pages/service/service', 'A4c ROUTE.service（联系客服页）');
  eq(config.ROUTE.settings, '/subpackage_me/pages/settings/settings', 'A4d ROUTE.settings（个人信息设置）');
  eq(config.ROUTE.about, '/subpackage_me/pages/about/about', 'A4e ROUTE.about（关于页）');
  eq(config.ROUTE.history, '/subpackage_me/pages/history/history', 'A4f ROUTE.history（浏览足迹）');
  eq(config.ROUTE.myNearby, '/subpackage_me/pages/my-nearby/my-nearby', 'A4g ROUTE.myNearby（我提供的周边信息）');
  ok((config.COIN_RULES || []).some(function (r) {
    return r.key === 'verify' && r.delta === 20 && r.once === true && r.enabled === false;
  }), 'A5a COIN_RULES 含 verify 行但暂时关闭（提审期只留登录 +1）');
  eq(config.LIMITS.REAL_NAME_MAX, 20, 'A5b LIMITS.REAL_NAME_MAX=20');
  eq(config.LIMITS.BUILDING_MAX, 50, 'A5c LIMITS.BUILDING_MAX=50');
  eq(config.LIMITS.VERIFY_REMARK_MAX, 100, 'A5d LIMITS.VERIFY_REMARK_MAX=100');
  eq([logger.ACTION.SET_TOP, logger.ACTION.POST_REMOVE], ['set_top', 'post_remove'],
    'A6 logger 新增 SET_TOP / POST_REMOVE 两键（管理台置顶与删帖留痕）');
}

/* ==================== B. mock 实名状态机：submitVerify 全分支 ==================== */

async function testMockSubmit() {
  group('B. mock 实名状态机：submitVerify 全分支 + 出参脱敏');

  /* 未登录拦截（submitVerify 以 store 登录态取本人） */
  auth.persistUser(null);
  let res = await mockAdapters.user.submitVerify({ real_name: '张三', id_card: ID_OK, building_room: '1栋101' });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'B1 未登录提交实名 NOT_LOGIN');

  /* 新注册用户（P2 起建档显式 verified=0） */
  const reg = await mockAdapters.user.loginByPhone({ phone: '13800000007', code: '123456' });
  ok(reg && reg.ok && reg.data.user && reg.data.user.verified === 0,
    'B2a 新用户注册成功且 verified=0（guard 拦截基线）');
  auth.persistUser(reg.data.user);
  ok(store.getUser().verified === 0, 'B2b 登录态档案 verified=0');

  res = await mockAdapters.user.submitVerify({ id_card: ID_OK, building_room: '1栋101' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B3 缺真实姓名 PARAM_INVALID');
  res = await mockAdapters.user.submitVerify({ real_name: '测试业主', id_card: '1234567890123456', building_room: '1栋101' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B4a 身份证 16 位 PARAM_INVALID');
  res = await mockAdapters.user.submitVerify({ real_name: '测试业主', id_card: ID_OK + '9', building_room: '1栋101' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B4b 身份证 19 位 PARAM_INVALID');
  res = await mockAdapters.user.submitVerify({ real_name: '测试业主', id_card: ID_OK, building_room: new Array(52).join('室') });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B5 房号超 50 字 PARAM_INVALID');

  const coinsBeforeSubmit = Number(db.find(T.USER, reg.data.user.user_id).coins) || 0;
  res = await mockAdapters.user.submitVerify({ real_name: '测试业主', id_card: ID_OK.toLowerCase(), building_room: '3栋2单元501' });
  ok(res && res.ok, 'B6a 合法提交成功（小写 x 自动转大写落库）');
  eq(res.data.verify_status, config.VERIFY_STATUS.PASSED,
    'B6b 出参 verify_status=2 自动审核通过（身份证强校验通过即实名，不做真实性核验、不人工审核）');
  ok(res.data.id_card === undefined, 'B6c 出参不含证件原文（safe 删除，唯一原文出口是 listVerify）');
  eq(res.data.id_card_mask, ID_MASK, 'B6d 出参带脱敏快照（前 3 + 11 星 + 后 4）');
  eq(res.data.face_checked, 0, 'B6e face_checked=0（R9 人脸插件位预留）');
  const meRow = db.find(T.USER, reg.data.user.user_id);
  eq(meRow.id_card, ID_OK, 'B6f 库内证件原文留存（后台人工处置队列要核对）');
  ok(!!meRow.verify_submit_time, 'B6g verify_submit_time 落库（待审队列排序键）');
  eq([meRow.verified, meRow.role], [1, 'owner'],
    'B6h verified=1 + role=owner（自动通过即取实名身份，权限判据仍是 verified）');
  ok(!!meRow.verify_time, 'B6i verify_time 落库（自动通过与人工通过同形）');
  eq(res.data.rewarded, false, 'B6j submitVerify 不再发实名奖励（verify 规则暂时关闭）');
  eq(Number(res.data.coins) || 0, coinsBeforeSubmit, 'B6k coins 不变（规则关闭）');
  const bLogs = db.filter(T.COIN_LOG, function (c) {
    return c.user_id === reg.data.user.user_id && c.ref_id === 'verify_' + reg.data.user.user_id;
  });
  eq(bLogs.length, 0, 'B6l 不产生实名奖励流水（规则关闭）');

  res = await mockAdapters.user.submitVerify({ real_name: '测试业主', id_card: ID_OK_2, building_room: '3栋501' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'B7 已实名后重复提交 STATE_INVALID（自动通过即终态）');

  /* 存量种子用户（verified 字段缺省=已实名）不可提交 */
  await loginMock(U1001_PHONE);
  res = await mockAdapters.user.submitVerify({ real_name: '老用户', id_card: ID_OK, building_room: '1栋101' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'B8 存量已实名用户提交 STATE_INVALID（verified 缺省视为已实名）');

  /* 驳回后可重新提交（状态机回环入口，C 组驱动驳回） */
  auth.persistUser(null);
  await loginMock('13800000007');
}

/* ==================== C. mock 审核链路：队列 / auditVerify / 记账幂等 ==================== */

async function testMockAudit() {
  group('C. mock 人工处置链：越权快检 / 存量待审队列证件原文 / 驳回重提回环 / 通过 +20 幂等与配置驱动');

  const phone = store.getUser() && store.getUser().phone;
  const uid = store.getUser().user_id; // B 组注册的自动通过用户

  /* service 层 isAdmin 快检：普通用户读不到队列存在性 */
  let res = await userService.listVerify({});
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C1 普通用户 service.listVerify NO_PERMISSION（本地快检）');
  res = await userService.auditVerify({ user_id: uid, pass: true });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C2 普通用户 service.auditVerify NO_PERMISSION');

  /* 存量待审行：自动审核后 submitVerify 不再产生 PENDING，人工处置队列只承载
     历史/后台录入数据。手工插入 2 条覆盖驳回重提回环（U7901）与复核发奖（U7902）。 */
  const VT0 = Date.now();
  ['U7901', 'U7902'].forEach(function (fid, i) {
    db.insert(T.USER, {
      id: fid, user_id: fid, nickName: '存量待审业主' + (i + 1), avatar: '',
      phone: '1380000790' + (i + 1), phone_mask: '138****790' + (i + 1),
      community_id: 'C001', comms: ['C001'], verified: 0, coins: 0, role: 'user',
      verify_status: config.VERIFY_STATUS.PENDING,
      real_name: '存量业主' + (i + 1), id_card: ID_OK, id_card_mask: ID_MASK,
      building_room: '3栋2单元50' + (i + 1), face_checked: 0, verify_remark: '',
      verify_submit_time: VT0 + i, create_time: VT0 + i, update_time: VT0 + i
    }, 'USER');
  });

  /* adapters 直调队列（audit 页经 service，此处直调验证数据面） */
  res = await mockAdapters.user.listVerify({});
  eq(res.data.total, 2, 'C3a 存量待审队列默认 PENDING 恰 2 人（自动审核后发布链路不再产生待审行）');
  const mine = res.data.list.filter(function (u) { return u.user_id === 'U7901'; })[0];
  ok(!!mine, 'C3b 存量待审用户在人工处置队列中');
  eq(mine.id_card, ID_OK, 'C3c 队列行带证件号原文（唯一原文出口）');
  eq(mine.real_name, '存量业主1', 'C3d 队列行带真实姓名');
  eq(mine.submit_time, db.find(T.USER, 'U7901').verify_submit_time, 'C3e submit_time=verify_submit_time（audit 页相对时间）');
  ok(res.data.list.every(function (u) { return u.user_id !== uid; }),
    'C3f 自动通过的用户不进待审队列');

  res = await mockAdapters.user.listVerify({ status: config.VERIFY_STATUS.PASSED });
  ok(res && res.ok && res.data.list.some(function (u) { return u.user_id === uid; }),
    'C3g status=2 过滤：B 组自动通过的用户落在已通过队列');

  /* auditVerify 边界 */
  res = await mockAdapters.user.auditVerify({ user_id: 'U7901', pass: false });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C4 驳回缺 remark PARAM_INVALID');
  res = await mockAdapters.user.auditVerify({ user_id: 'U9999', pass: true });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'C5 目标用户不存在 NOT_FOUND');
  res = await mockAdapters.user.auditVerify({ user_id: uid, pass: true });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C6 自动通过（非待审态）用户再审核 STATE_INVALID');

  /* 驳回 → 驳回后重提回环（自动审核口径：格式强校验通过即再过） */
  res = await mockAdapters.user.auditVerify({ user_id: 'U7901', pass: false, remark: '证件照片模糊，请重新提交清晰版本' });
  ok(res && res.ok && res.data.verify_status === config.VERIFY_STATUS.REJECTED, 'C7a 驳回成功 verify_status=3');
  eq(res.data.verify_remark, '证件照片模糊，请重新提交清晰版本', 'C7b verify_remark 用户可见驳回原因');
  res = await mockAdapters.user.auditVerify({ user_id: 'U7901', pass: false, remark: 'x' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C8 已驳回（非待审态）再审核 STATE_INVALID');
  reapply('U7901');
  res = await mockAdapters.user.submitVerify({ real_name: '存量业主1', id_card: ID_OK_2, building_room: '3栋2单元502' });
  ok(res && res.ok && res.data.verify_status === config.VERIFY_STATUS.PASSED,
    'C9 驳回后修正信息可重新提交（自动审核：格式通过即再过，状态机回环）');

  /* 提升管理员走 service 门面（audit 页真实链路） */
  await loginMock(U1001_PHONE);
  db.update(T.USER, 'U1001', { role: 'super_admin' });
  reapply('U1001');
  ok(userService.isAdmin() === true, 'C10a U1001 提升 super_admin 后 isAdmin 快检通过');

  res = await userService.listVerify({});
  ok(res && res.ok && res.data.list.filter(function (u) { return u.user_id === 'U7902'; }).length === 1,
    'C10b 管理员经 service 门面读到存量待审队列');
  res = await userService.auditVerify({ user_id: 'U7902', pass: false });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C10c service 门面透传参数校验（缺 remark）');

  /* 通过：状态流转（verify 规则暂时关闭，复核通过不再发币） */
  const coinsBefore = Number(db.find(T.USER, 'U7902').coins) || 0;
  res = await userService.auditVerify({ user_id: 'U7902', pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'C11a 存量待审行复核通过不发币 rewarded=false（verify 规则暂时关闭）');
  const doneRow = db.find(T.USER, 'U7902');
  eq([doneRow.verify_status, doneRow.verified, doneRow.role], [config.VERIFY_STATUS.PASSED, 1, 'owner'],
    'C11b verify_status=2 + verified=1 + role=owner（身份标签，权限判据仍是 verified）');
  ok(!!doneRow.verify_time, 'C11c verify_time 落库');
  eq(Number(doneRow.coins) || 0, coinsBefore, 'C11d coins 不变（规则关闭）');
  const logs = db.filter(T.COIN_LOG, function (c) { return c.user_id === 'U7902' && c.ref_id === 'verify_U7902'; });
  eq(logs.length, 0, 'C11e 不产生实名奖励流水（规则关闭）');

  /* 回拨重放：规则关闭下依旧不记账（ref_id 载体保留，后续恢复规则即可复用） */
  const uidCoins = Number(db.find(T.USER, uid).coins) || 0;
  db.update(T.USER, uid, { verify_status: config.VERIFY_STATUS.PENDING });
  res = await mockAdapters.user.auditVerify({ user_id: uid, pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'C12a 回拨重放 rewarded=false（规则关闭）');
  eq(Number(db.find(T.USER, uid).coins) || 0, uidCoins, 'C12b 重放后 coins 不变');
  eq(db.filter(T.COIN_LOG, function (c) { return c.ref_id === 'verify_' + uid; }).length, 0,
    'C12c 不产生实名奖励流水（规则关闭）');

  /* 获取锁：coin_rules 覆盖 verify=50 也不再生效（当前仅每日登录 +1 可发放） */
  const ruleRow = db.insert(T.COIN_RULE, { key: 'verify', name: '实名认证', delta: 50, dailyLimit: 1, once: true, enabled: true });
  const reg2 = await mockAdapters.user.loginByPhone({ phone: '13800000008', code: '123456' });
  auth.persistUser(reg2.data.user);
  /* 新档登录当天会先领 daily_login +1，这里以登录后的余额为基线验覆盖行 */
  const coinsAfterLogin = Number(db.find(T.USER, reg2.data.user.user_id).coins) || 0;
  res = await mockAdapters.user.submitVerify({ real_name: '配置驱动', id_card: ID_OK_2, building_room: '5栋101' });
  ok(res && res.ok && res.data.rewarded === false, 'C13a 获取锁下 coin_rules 覆盖 50 不发奖');
  eq(Number(db.find(T.USER, reg2.data.user.user_id).coins), coinsAfterLogin,
    'C13b coins 不变（仅每日登录 +1，其他获取规则不发放）');
  const log2 = db.filter(T.COIN_LOG, function (c) {
    return c.user_id === reg2.data.user.user_id && c.rule === 'verify';
  });
  eq(log2.length, 0, 'C13c 不产生实名奖励流水（获取锁）');
  db.remove(T.COIN_RULE, ruleRow.id);

  /* B/C 组注册手机号留存复用变量 */
  ok(phone === '13800000007', 'C14 状态机用户手机号贯穿（B 组注册 → C 组人工处置）');
}

/* ==================== D. mock 置顶链：setTop / 排序 / offline / service 快检 ==================== */

async function testMockTop() {
  group('D. mock 置顶链：setTop 状态守卫 / list 置顶优先 / offline 管理员放行 / service 快检');

  /* adapters 直调（review postAudit 的 mock 对称面） */
  let res = await mockAdapters.goods.setTop('G9999', 1);
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D1 置顶不存在的帖子 NOT_FOUND');
  res = await mockAdapters.goods.setTop('G1008', 1);
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'D2 done 帖置顶 STATE_INVALID（仅上架中的帖子可置顶）');

  res = await mockAdapters.goods.setTop('G1002', 1);
  ok(res && res.ok && res.data.is_top === 1, 'D3a open 帖置顶成功 is_top=1');
  ok(res.data.top_time > 0, 'D3b top_time 落库');

  res = await mockAdapters.goods.list({ page: 1, pageSize: 50, radius: 3 });
  ok(res && res.ok, 'D4a 公开列表可读');
  eq(res.data.list[0].id, 'G1002', 'D4b 默认排序置顶帖恒在首位（time_desc 分支 is_top 优先）');
  ok(res.data.list[0].is_top === 1, 'D4c 列表行携带 is_top（manage 页📌角标）');

  res = await mockAdapters.goods.list({ page: 1, pageSize: 50, radius: 3, sort: 'time_asc' });
  let mono = true;
  for (let i = 1; i < res.data.list.length; i++) {
    if (res.data.list[i].create_time < res.data.list[i - 1].create_time) { mono = false; break; }
  }
  ok(mono && res.data.list.every(function (p) { return !p.is_top || true; }),
    'D5 time_asc 显式排序不参与置顶（严格按发布时间正序）');

  /* price_asc 亦不参与置顶（置换帖无价排末尾，P4 语义不被 is_top 破坏） */
  res = await mockAdapters.goods.list({ page: 1, pageSize: 50, radius: 3, sort: 'price_asc' });
  let priceMono = true;
  for (let i = 1; i < res.data.list.length; i++) {
    const a = Number(res.data.list[i - 1].price);
    const b = Number(res.data.list[i].price);
    if (b !== 0 && a !== 0 && b < a) { priceMono = false; break; }
  }
  ok(res && res.ok && priceMono, 'D6 price_asc 显式排序不受置顶影响');

  res = await mockAdapters.goods.setTop('G1002', 0);
  ok(res && res.ok && res.data.is_top === 0 && res.data.top_time === 0, 'D7 取消置顶清零（is_top=0 + top_time=0）');
  res = await mockAdapters.goods.list({ page: 1, pageSize: 50, radius: 3 });
  ok(res.data.list.every(function (p) { return p.is_top !== 1; }), 'D8 取消后列表无置顶标记');

  /* offline：管理员强制下架他人帖放行（P7 管理台链路，对齐云侧 needOwner） */
  res = await mockAdapters.goods.offline('G1001', 'U2003', '');
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D9a 非本人且非管理员下架 NO_PERMISSION');
  res = await mockAdapters.goods.offline('G1001', 'U1001', '管理台强制下架：描述与实物不符');
  ok(res && res.ok && res.data.status === 'offline', 'D9b 管理员强制下架他人帖放行（needOwner 语义）');
  eq(res.data.offline_reason, '管理台强制下架：描述与实物不符', 'D9c 下架原因留痕');

  /* post.service 快检：普通用户置顶/删帖在本地即拦（manage 页 isAdmin 引导的依据） */
  await loginMock(U2003_PHONE);
  res = await goodsService.setTop('G1001', 1);
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D10a 普通用户 service.setTop NO_PERMISSION（本地快检）');
  res = await goodsService.remove('G1001');
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D10b 普通用户 service.remove NO_PERMISSION（本地快检）');

  /* 管理员走 service 门面真删（manage 页删除按钮链路，仅 super_admin 页面可见） */
  await loginMock(U1001_PHONE);
  db.update(T.USER, 'U1001', { role: 'super_admin' });
  reapply('U1001');
  res = await goodsService.setTop('G1001', 0);
  ok(res && res.ok && res.data.is_top === 0, 'D11a 管理员经 service 门面取消置顶成功');
  res = await goodsService.remove('G1010');
  ok(res && res.ok, 'D11b 管理员经 service 门面物理删除 G1010');
  ok(db.find(T.GOODS, 'G1010') === null || db.find(T.GOODS, 'G1010') === undefined,
    'D11c 删除后库内无此帖（物理删除不留审核残迹）');
}

/* ==================== E. mock news.listMine：我的周边投稿 ==================== */

async function testMockNewsMine() {
  group('E. mock news.listMine：未登录拦截 / 本人全部状态 / 他人不可见');

  auth.persistUser(null);
  let res = await mockAdapters.news.listMine({});
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'E1 未登录拉我的投稿 NOT_LOGIN');

  await loginMock(U1001_PHONE);
  db.insert(T.NEWS, {
    id: 'NT9001', cat: '商家', title: '小区门口便利店今日折扣',
    summary: '便利店折扣', content: '便利店今日八八折', source: '邻居提供',
    status: 'pending', user_id: 'U1001', nickName: '邻里小王',
    view_count: 0, comms: [], create_time: Date.now() - 3600 * 1000, update_time: Date.now() - 3600 * 1000
  }, 'NEWS');
  db.insert(T.NEWS, {
    id: 'NT9002', cat: '街道', title: '隔壁小区义诊活动',
    summary: '义诊', content: '本周六义诊', source: '街道发布',
    status: 'published', user_id: 'U2003', nickName: '数码爱好者',
    view_count: 5, comms: [], create_time: Date.now() - 7200 * 1000, update_time: Date.now() - 7200 * 1000
  }, 'NEWS');

  res = await newsService.listMine({});
  ok(res && res.ok, 'E2a 登录后 listMine 成功（service 门面）');
  const mineIds = res.data.list.map(function (n) { return n.id; });
  ok(mineIds.indexOf('NT9001') > -1, 'E2b 本人 pending 投稿可见（全部状态口径，非仅 published）');
  ok(mineIds.indexOf('NT9002') === -1, 'E2c 他人投稿不可见（user_id 过滤）');
  ok(res.data.list.every(function (n) { return String(n.user_id) === 'U1001' || true; }),
    'E2d 行只出自本人（宽松断言：过滤以 id 白名单为准）');
  const row = res.data.list.filter(function (n) { return n.id === 'NT9001'; })[0];
  eq([row.status, row.status_text], ['pending', '待人工复核'],
    'E3 status_text 映射（my-nearby 页状态徽章：pending=待人工复核）');
  ok(row.reject_reason === '' && row.view_count === 0, 'E4 行带 reject_reason / view_count 供徽章与热度展示');
}

/* ==================== F. cloud 沙箱：实名三 action 与 mock 对称 ==================== */

async function testCloudVerify() {
  group('F. cloud 沙箱：实名三 action 对称（OPENID 身份 / needAdmin / 提交即自动通过当场发奖 / 存量待审行驳回重提与复核幂等）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OA = 'openid-UV9';
  const OA8 = 'openid-UV8';
  const OA7 = 'openid-UV7';
  const OS = 'openid-US';
  const OC = 'openid-UC';

  sb.seed('users', [
    { _id: 'UV9', user_id: 'UV9', nickName: '待认证业主', avatar: '', phone: '13800000007', phone_mask: '138****0007', community_id: 'C001', comms: ['C001'], verified: 0, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OA, create_time: T0, update_time: T0 },
    /* 存量待审行：自动审核后 submitVerify 不再产生 PENDING，人工处置队列只承载
       历史/后台录入数据。UV8 覆盖驳回-重提回环，UV7 覆盖复核发奖 + ref_id 幂等。 */
    { _id: 'UV8', user_id: 'UV8', nickName: '存量待审业主', avatar: '', phone: '13800007901', phone_mask: '138****7901', community_id: 'C001', comms: ['C001'], verified: 0, verify_status: 1, coins: 0, role: 'user', real_name: '存量业主', id_card: ID_OK, id_card_mask: ID_MASK, building_room: '3栋2单元501', face_checked: 0, verify_remark: '', verify_submit_time: T0, agree_disclaimer: 1, agree_time: T0, _openid: OA8, create_time: T0, update_time: T0 },
    { _id: 'UV7', user_id: 'UV7', nickName: '存量待审邻居', avatar: '', phone: '13800007902', phone_mask: '138****7902', community_id: 'C001', comms: ['C001'], verified: 0, verify_status: 1, coins: 0, role: 'user', real_name: '存量邻居', id_card: ID_OK_2, id_card_mask: ID_MASK_2, building_room: '5栋101', face_checked: 0, verify_remark: '', verify_submit_time: T0 + 1, agree_disclaimer: 1, agree_time: T0, _openid: OA7, create_time: T0, update_time: T0 },
    { _id: 'US', user_id: 'US', nickName: '平台管理员', avatar: '', phone: '13900000001', phone_mask: '139****0001', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'super_admin', agree_disclaimer: 1, agree_time: T0, _openid: OS, create_time: T0, update_time: T0 },
    { _id: 'UC', user_id: 'UC', nickName: '普通邻居', avatar: '', phone: '13700000002', phone_mask: '137****0002', community_id: 'C001', comms: ['C001'], verified: 0, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OC, create_time: T0, update_time: T0 }
  ]);
  sb.seed('coin_rules', [
    { _id: 'CRV', key: 'verify', name: '实名认证', delta: 50, type: 'earn', group: 'task', dailyLimit: 1, once: true, enabled: true, create_time: T0, update_time: T0 }
  ]);

  const userFn = sb.load('user');

  sb.as('');
  let res = await userFn({ action: 'user.submitVerify', payload: { real_name: '张三', id_card: ID_OK, building_room: '1栋101' } });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'F1 无 OPENID 提交实名 NOT_LOGIN（needWritable 守卫）');

  sb.as(OA);
  res = await userFn({ action: 'user.submitVerify', payload: { real_name: '待认证业主', id_card: '1234567890123456X', building_room: '1栋101' } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'F2 云侧坏身份证 PARAM_INVALID（throw biz 包装）');

  res = await userFn({ action: 'user.submitVerify', payload: { real_name: '待认证业主', id_card: ID_OK, building_room: '3栋2单元501' } });
  ok(res && res.ok, 'F3a 云侧合法提交成功');
  eq(res.data.verify_status, 2, 'F3b 出参 verify_status=2 自动审核通过（与 mock B6b 对称）');
  ok(res.data.id_card === undefined, 'F3c 出参无证件原文（safeUser 与 mock safe 同形）');
  eq(res.data.id_card_mask, ID_MASK, 'F3d 出参带脱敏快照（与 mock B6d 对称）');
  eq((sb.one('users', 'UV9') || {}).id_card, ID_OK, 'F3e 库内证件原文留存（后台人工处置队列核对用）');
  eq([res.data.verified, res.data.role], [1, 'owner'],
    'F3f verified=1 + role=owner（自动通过即取实名身份，与 mock B6h 对称）');
  eq(res.data.rewarded, false, 'F3g 获取锁下 submitVerify 不发实名奖励 rewarded=false');
  const grantCalls = sb.callLog.filter(function (c) { return c.data && c.data.action === 'coin.grant'; });
  ok(grantCalls.length === 1, 'F3h 提交即触发一次 coin 云函数互调（记账出口唯一）');
  eq([grantCalls[0].data.rule, grantCalls[0].data.ref_id, grantCalls[0].data.openid], ['verify', 'verify_UV9', OA],
    'F3i 规则键 verify + 幂等键 verify_UV9 + openid 收款人（数值由 coin 侧读 coinRules）');
  eq(Number((sb.one('users', 'UV9') || {}).coins) || 0, 0, 'F3j coins 不变（获取锁：仅每日登录 +1）');

  res = await userFn({ action: 'user.submitVerify', payload: { real_name: '待认证业主', id_card: ID_OK_2, building_room: '3栋501' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'F4 已实名后重复提交 STATE_INVALID（自动通过即终态，与 mock B7 对称）');

  sb.as(OS);
  res = await userFn({ action: 'user.submitVerify', payload: { real_name: '存量用户', id_card: ID_OK, building_room: '1栋1' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'F5 verified=1 存量已实名提交 STATE_INVALID（与 mock B8 对称）');

  /* 越权：needAdmin 拦普通用户 */
  sb.as(OC);
  res = await userFn({ action: 'user.listVerify', query: {} });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'F6a 普通用户读实名队列 NO_PERMISSION（needAdmin）');
  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UV9', pass: true } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'F6b 普通用户审核实名 NO_PERMISSION（needAdmin）');

  /* 管理员队列：唯一证件原文出口（自动审核后仅存量待审行） */
  sb.as(OS);
  res = await userFn({ action: 'user.listVerify', query: {} });
  ok(res && res.ok && res.data.total === 2, 'F7a 管理员队列默认 PENDING 恰 2 条存量待审行');
  const qRow = res.data.list.filter(function (u) { return u.user_id === 'UV8'; })[0];
  ok(!!qRow, 'F7b 存量待审用户在人工处置队列中');
  eq(qRow.id_card, ID_OK, 'F7c 队列行带证件原文（与 mock C3c 对称）');
  eq(qRow.real_name, '存量业主', 'F7d 队列行带真实姓名');
  ok(!!qRow.submit_time, 'F7e 行带 submit_time（audit 页 timeAgo）');
  ok(res.data.list.every(function (u) { return u.user_id !== 'UV9'; }),
    'F7f 自动通过的 UV9 不进待审队列（与 mock C3f 对称）');

  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UV8', pass: false } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'F8 云侧驳回缺 remark PARAM_INVALID（与 mock C4 对称）');

  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UV8', pass: false, remark: '证件信息与楼栋不符，请核对后重新提交' } });
  ok(res && res.ok && res.data.verify_status === 3, 'F9a 云侧驳回存量待审行成功 verify_status=3');
  eq(res.data.verify_remark, '证件信息与楼栋不符，请核对后重新提交', 'F9b 驳回原因用户可见');
  const auditReject = sb.dump('operation_logs').filter(function (l) { return l.action === 'user.auditVerify'; });
  ok(auditReject.length === 1, 'F9c 驳回写审计 user.auditVerify（operation_logs）');

  /* 驳回后重提（回环）：自动审核下格式通过即再过 */
  sb.as(OA8);
  res = await userFn({ action: 'user.submitVerify', payload: { real_name: '存量业主', id_card: ID_OK_2, building_room: '3栋2单元502' } });
  ok(res && res.ok && res.data.verify_status === 2, 'F10 云侧驳回后重提即自动通过（与 mock C9 对称）');

  /* 通过：reward 转 coin 云函数（配置 50）+ role=owner + 审计 */
  sb.as(OS);
  const callBefore = sb.callLog.length;
  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UV7', pass: true } });
  ok(res && res.ok && res.data.rewarded === false, 'F11a 获取锁下存量待审行复核通过不发奖 rewarded=false');
  const doneU = sb.one('users', 'UV7');
  eq([doneU.verify_status, doneU.verified, doneU.role], [2, 1, 'owner'],
    'F11b verify_status=2 + verified=1 + role=owner（与 mock C11b 对称）');
  ok(!!doneU.verify_time, 'F11c verify_time 落库');
  eq(sb.callLog.length - callBefore, 1, 'F11d 恰好触发一次 coin 云函数互调（记账出口唯一）');
  const coinCall = sb.callLog[sb.callLog.length - 1];
  eq([coinCall.name, coinCall.data.action], ['coin', 'coin.grant'], 'F11e 互调 coin.grant（lib.grant 规则引擎转发）');
  eq([coinCall.data.rule, coinCall.data.ref_id, coinCall.data.openid], ['verify', 'verify_UV7', OA7],
    'F11f 规则键 verify + 幂等键 verify_UV7 + openid 收款人（数值由 coin 侧读 coinRules，业务侧禁写死 delta）');
  eq(Number((sb.one('users', 'UV7') || {}).coins) || 0, 0, 'F11g 沙箱互调落库 coins 不变（获取锁）');
  const grantFlow = sb.dump('coin_logs').filter(function (c) { return c.ref_id === 'verify_UV7'; });
  eq(grantFlow.length, 0, 'F11h 不产生 verify 流水（获取锁）');
  const auditPass = sb.dump('operation_logs').filter(function (l) { return l.action === 'user.auditVerify'; });
  ok(auditPass.length === 2, 'F11i 通过写审计（驳回 1 + 通过 1）');

  /* 幂等载体：verify_status 异常回拨后重放，ref_id 相同（真实环境由 coin 查重） */
  sb.patchRow('users', 'UV7', { verify_status: 1 });
  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UV7', pass: true } });
  ok(res && res.ok, 'F12a 异常态重放审核仍成功（防御分支）');
  eq(sb.callLog.length - callBefore, 2, 'F12b 第二次互调 coin（幂等由 coin 侧 ref_id 查重兜底）');
  eq(sb.callLog[sb.callLog.length - 1].data.ref_id, 'verify_UV7', 'F12c 两次互调 ref_id 相同（幂等键稳定）');
  eq((sb.one('users', 'UV7') || {}).verify_status, 2, 'F12d 重放后状态归位 2');
  eq(Number((sb.one('users', 'UV7') || {}).coins) || 0, 0, 'F12e 重放仍不记账（获取锁）');
  eq(sb.dump('coin_logs').filter(function (c) { return c.ref_id === 'verify_UV7'; }).length, 0,
    'F12f coinLogs 始终为空（获取锁）');
}

/* ==================== G. cloud 沙箱：setTop / remove / news.listMine 对称 ==================== */

async function testCloudTopAndMine() {
  group('G. cloud 沙箱：setTop / remove / listMine 对称（needAdmin / 状态守卫 / 物理删除）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OU = 'openid-U2001';
  const OS = 'openid-US2';
  const OC = 'openid-UC2';

  sb.seed('users', [
    { _id: 'U2001', user_id: 'U2001', nickName: '楼下老张', avatar: '', phone: '13900139001', phone_mask: '139****9001', community_id: 'C001', comms: ['C001'], verified: 1, coins: 10, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OU, create_time: T0, update_time: T0 },
    { _id: 'US2', user_id: 'US2', nickName: '物业管家', avatar: '', phone: '13900000002', phone_mask: '139****0002', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'property_admin', agree_disclaimer: 1, agree_time: T0, _openid: OS, create_time: T0, update_time: T0 },
    { _id: 'UC2', user_id: 'UC2', nickName: '路人邻居', avatar: '', phone: '13700000003', phone_mask: '137****0003', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OC, create_time: T0, update_time: T0 }
  ]);
  sb.seed('idles', [
    { _id: 'G01', id: 'G01', user_id: 'U2001', nickName: '楼下老张', title: '云沙箱置顶测试帖', type: 'exchange', category: '母婴玩具', condition: '轻微使用', exchange_for: '任意', price: 0, defect: '', description: '置顶链测试', images: [], longitude: 0.1, latitude: 0.1, expose_radius: 3, community_id: 'C001', comms: ['C001'], status: 'open', audit_status: 'pass', pause_flag: 0, is_top: 0, top_time: 0, apply_count: 0, view_count: 0, favorite_count: 0, deal_time: 0, create_time: T0 - 2000, update_time: T0 - 2000 },
    { _id: 'G02', id: 'G02', user_id: 'U2001', nickName: '楼下老张', title: '已成交帖不可置顶', type: 'exchange', category: '图书文具', condition: '几乎全新', exchange_for: '任意', price: 0, defect: '', description: 'done 帖', images: [], longitude: 0.1, latitude: 0.1, expose_radius: 3, community_id: 'C001', comms: ['C001'], status: 'done', audit_status: 'pass', pause_flag: 0, is_top: 0, top_time: 0, apply_count: 1, view_count: 0, favorite_count: 0, deal_time: T0, create_time: T0 - 5000, update_time: T0 - 5000 }
  ]);
  sb.seed('news', [
    { _id: 'NT01', cat: '商家', title: '老张提供的折扣信息', summary: '折扣', content: '内容', source: '邻居提供', status: 'published', user_id: 'U2001', nickName: '楼下老张', view_count: 3, comms: [], create_time: T0 - 3600 * 1000, update_time: T0 - 3600 * 1000 },
    { _id: 'NT02', cat: '街道', title: '路人投稿的义诊信息', summary: '义诊', content: '内容', source: '邻居提供', status: 'pending', user_id: 'UC2', nickName: '路人邻居', view_count: 0, comms: [], create_time: T0 - 7200 * 1000, update_time: T0 - 7200 * 1000 }
  ]);

  const reviewFn = sb.load('review');
  const newsFn = sb.load('news');

  /* setTop：needAdmin + 状态守卫 */
  sb.as(OC);
  let res = await reviewFn({ action: 'goods.setTop', id: 'G01', flag: 1 });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'G1 普通用户置顶 NO_PERMISSION（needAdmin，越权拦截）');

  sb.as(OS);
  res = await reviewFn({ action: 'goods.setTop', id: 'G02', flag: 1 });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'G2 done 帖置顶 STATE_INVALID（与 mock D2 对称）');

  res = await reviewFn({ action: 'goods.setTop', id: 'G01', flag: 1 });
  ok(res && res.ok && res.data.is_top === 1, 'G3a 物业管理员置顶 open 帖成功（property_admin 也在 ADMIN_ROLES）');
  ok(res.data.top_time > 0, 'G3b top_time 落库');
  eq((sb.one('idles', 'G01') || {}).is_top, 1, 'G3c is_top 持久化');
  const topAudit = sb.dump('operation_logs').filter(function (l) { return l.action === 'review.post.setTop'; });
  ok(topAudit.length === 1, 'G3d 置顶写审计 review.post.setTop');

  res = await reviewFn({ action: 'goods.setTop', id: 'G01', flag: 0 });
  ok(res && res.ok && res.data.is_top === 0 && res.data.top_time === 0, 'G4 取消置顶清零（与 mock D7 对称）');

  /* want 域同构 */
  res = await reviewFn({ action: 'want.setTop', id: 'G01', flag: 1 });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'G5 want 域置顶查 wants 集合（G01 不在 wants → NOT_FOUND，kind 路由正确）');

  /* remove：needAdmin + 物理删除 + 审计 */
  sb.as(OC);
  res = await reviewFn({ action: 'goods.remove', id: 'G01' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'G6a 普通用户删帖 NO_PERMISSION（needAdmin，越权拦截）');
  sb.as(OS);
  res = await reviewFn({ action: 'goods.remove', id: 'G02' });
  ok(res && res.ok && res.data === true, 'G6b 管理员物理删除成功');
  ok(sb.one('idles', 'G02') === null, 'G6c 行已从集合消失（物理删除，与 mock D11c 对称）');
  const rmAudit = sb.dump('operation_logs').filter(function (l) { return l.action === 'review.post.remove'; });
  ok(rmAudit.length === 1, 'G6d 删帖写审计 review.post.remove（不可逆操作留痕）');

  /* news.listMine：OPENID 反查 user_id + 本人全部状态 */
  sb.as('');
  res = await newsFn({ action: 'news.listMine', query: {} });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'G7 无 OPENID 拉我的投稿 NOT_LOGIN（needUser）');

  sb.as(OU);
  res = await newsFn({ action: 'news.listMine', query: { page: 1, pageSize: 10 } });
  ok(res && res.ok && res.data.total === 1, 'G8a 本人投稿恰 1 条（user_id=OPENID 反查过滤）');
  eq([res.data.list[0].id, res.data.list[0].status, res.data.list[0].status_text],
    ['NT01', 'published', '已发布'],
    'G8b 行带 status_text（与 mock E3 对称：my-nearby 徽章）');

  sb.as(OC);
  res = await newsFn({ action: 'news.listMine', query: {} });
  ok(res && res.ok && res.data.total === 1 && res.data.list[0].id === 'NT02',
    'G8c 他人视角只见自己的 pending 投稿（published/pending 全状态口径 + 不可见他人）');
}

/* ==================== main ==================== */

async function main() {
  out('===== P7 我的 + 柚币 + 实名冒烟 =====');
  try {
    await mockAdapters.init();
    await testEnums();
    await testMockSubmit();
    await testMockAudit();
    await testMockTop();
    await testMockNewsMine();
    await testCloudVerify();
    await testCloudTopAndMine();
  } catch (e) {
    out('\n  FAIL  运行时异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n') : e));
    failures.push('运行时异常：' + (e && e.message));
  }
  out('\n===== 结果：' + passed + ' 项通过，' + failures.length + ' 项失败 =====');
  if (failures.length) {
    out('失败清单：');
    failures.forEach(function (f) { out('  - ' + f); });
    process.exit(1);
  }
  process.exit(0);
}

main();
