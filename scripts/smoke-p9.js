/**
 * P9「管理后台 6 panel」链路断言（dev-plan-v2 §3 P9 / p9-admin-plan 核对清单）
 *
 * P9 核心资产：动态人工复核出口（feed.listPendingAudit / feed.audit，needStaff：
 * admin 全量 / host 仅本小区，通过发 coin_feed_reward 幂等）、礼品与兑换订单管理端
 * （gift.create / update / remove / listAll + exchange.listAll / ship，needAdmin，
 * 有订单引用拒删、ship 幂等 pending→shipped）、主理人任命链（host.list / appoint /
 * dismiss，任命记 host_pre_role、卸任恢复、实名不覆盖任命身份）、成交奖励配置化
 * （confirmDeal 读 configs.coin_deal_reward，双方各发、ref_id='DEAL_'+记录 id 幂等）、
 * 看板聚合（track.overview：4 KPI + 14 天四折线，host 强制本小区）。
 * 断言分组：
 *   A 枚举配置：DEFAULT_CONFIG 23 条含 coin_feed_reward=1 / coin_deal_reward=10 /
 *     TRACK_EVENTS 17 个；
 *   B mock feed 复核链：service 快检越权 / 队列只含 pending 升序 / NOT_FOUND·
 *     STATE_INVALID / 驳回 remark 必填超长 / 通过 +1（coins + coin_logs + rewarded）/
 *     回拨重放幂等 / 配置驱动 +5 / 门面通过后公开列表可见；
 *   C cloud feed 复核 + host 鉴权：admin 队列全量升序 / host 队列滤本小区 /
 *     host 越权他小区与平台级 NO_PERMISSION / 驳回回环 / 通过互调 coin（delta=3
 *     读配置、ref_id='feed_'+id）/ 状态守卫 / 幂等载体 / 审计留痕；
 *   D cloud gift 管理端：needAdmin 越权 / create 字段校验 / 部分更新 /
 *     listAll 含下架与过滤 / remove 有订单引用拒删 / 订单列表 status_text /
 *     ship 幂等二连击 / 审计 / 客户端 gift.list 仍只出 online；
 *   E cloud track.overview：action 清单 4 个 / 普通用户拒 / admin 无 comm 全量
 *     KPI 精确对账 / admin 传 comm 按小区口径 / host 传 comm 被忽略强制本小区 /
 *     14 天折线结构与末桶计数；
 *   F cloud deal 配置驱动：confirmDeal 读 configs（配置 3 → 双方各 +3 互调 coin，
 *     ref_id='DEAL_'+记录 id；配置清空回落缺省 10）/ 已 done 再确认 STATE_INVALID；
 *   G cloud host 任命链 + 实名不覆盖：appoint 三分支（NOT_FOUND / 管理员不可任命 /
 *     小区不存在）/ 任命写 role·host_comm·host_pre_role / 换绑不覆盖 pre_role /
 *     host.list 含小区名 / dismiss 恢复原 role 且幂等拒非 host / auditVerify 对
 *     host 保留 role（对照组：普通用户实名提 owner）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-p9.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-p8.js 同款） ---------------- */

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
const db = require(path.join(ROOT, 'adapters', 'mock', 'db'));
const mockAdapters = require(path.join(ROOT, 'adapters', 'mock', 'index'));
const feedService = require(path.join(ROOT, 'services', 'feed.service'));
const sandboxFactory = require('./cloud-sandbox');

const C = errcode.CODE;
const T = db.TABLE;
const U2003_PHONE = '13600136003'; // 种子 U2003 数码爱好者
const U1001_PHONE = '13800138000'; // 种子 U1001 邻里小王

async function loginMock(phone) {
  const res = await mockAdapters.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, 'mock 登录成功 ' + phone);
  auth.persistUser(res && res.data ? res.data.user : null);
  return res;
}

/** db 直改后回填登录态（提升管理员等场景） */
function reapply(id) {
  const row = db.find(T.USER, id);
  auth.persistUser(row);
  return row;
}

/** 沙箱种的 feed 待复核行（cloud 侧口径） */
function feedRow(id, openid, comms, ts, author) {
  return {
    _id: id, id: id, user_id: author, nickName: '发布人', content: '待复核动态 ' + id,
    images: ['img-1.png', 'img-2.png', 'img-3.png', 'img-4.png'], cat: '美食',
    like_count: 0, comment_count: 0, view_count: 0, status: 'pending',
    audit_status: 'pending', comms: comms, _openid: openid,
    create_time: ts, update_time: ts
  };
}

/* ==================== A. 枚举与配置（config 事实源） ==================== */

async function testEnums() {
  group('A. 枚举与配置：DEFAULT_CONFIG 精简 / COIN_RULES 15 条 / TRACK_EVENTS');

  eq(config.DEFAULT_CONFIG.length, 18,
    'A1a DEFAULT_CONFIG 共 18 条（旧 coin_*_reward 三键已并入 COIN_RULES 规则引擎）');
  ok((config.COIN_RULES || []).some(function (r) {
    return r.key === 'daily_login' && r.delta === 1 && r.type === 'earn' && r.enabled === true;
  }), 'A1b COIN_RULES 每日登录 +1（提审期主获取规则）');
  ok(['publish_feed', 'publish_swap', 'publish_want'].every(function (k) {
    return (config.COIN_RULES || []).some(function (r) { return r.key === k && r.enabled === false; });
  }), 'A1b2 发布类规则暂时关闭（发布不再产生柚币增减）');
  ok((config.COIN_RULES || []).some(function (r) {
    return r.key === 'respond_success' && r.enabled === false && r.delta === 15;
  }), 'A1b3 交易类规则暂时关闭（数值保留，便于后续恢复）');
  ok((config.COIN_RULES || []).some(function (r) {
    return r.key === 'exchange_gift' && r.enabled === true;
  }), 'A1c 兑换消耗规则保持启用（柚币兑换可用）');
  eq(config.TRACK_EVENTS.length, 19, 'A2 TRACK_EVENTS 共 19 个（track.report 白名单，V2-plan.2 E 组扩容）');
}

/* ==================== B. mock feed 复核链 ==================== */

async function testMockFeedAudit() {
  group('B. mock feed 复核链：service 越权 / 队列升序 / 驳回回环 / 通过 +1 幂等 / 配置驱动');

  const T0 = Date.now();

  /* service 快检：普通用户本地即拦（audit 页第七队列入口） */
  await loginMock(U2003_PHONE);
  let res = await feedService.pendingAudit({});
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'B1a 普通用户 service.pendingAudit NO_PERMISSION');
  res = await feedService.audit('FD9101', { pass: true });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'B1b 普通用户 service.audit NO_PERMISSION');

  /* 队列：只含 pending、按 create_time 升序 */
  db.insert(T.FEED, {
    id: 'FD9101', user_id: 'U2003', nickName: '数码爱好者', content: '升序种子甲',
    images: ['a.png', 'b.png'], cat: '美食', status: 'pending',
    create_time: T0 - 900000, update_time: T0 - 900000
  }, 'FD');
  db.insert(T.FEED, {
    id: 'FD9102', user_id: 'U1001', nickName: '邻里小王', content: '升序种子乙',
    images: [], cat: '闲置好物', status: 'pending',
    create_time: T0 - 500000, update_time: T0 - 500000
  }, 'FD');
  res = await mockAdapters.feed.listPendingAudit({});
  ok(res && res.ok, 'B2a 待复核队列可读（adapters 直调数据面）');
  const q = res.data.list;
  const ia = q.findIndex(function (f) { return f.id === 'FD9101'; });
  const ib = q.findIndex(function (f) { return f.id === 'FD9102'; });
  ok(ia > -1 && ib > -1 && ia < ib, 'B2b 队列 create_time 升序（FD9101 先于 FD9102）');
  ok(q.every(function (f) { return f.status === 'pending'; }), 'B2c 队列只含 pending 行');
  eq(q[ia].status_text, '待人工复核', 'B2d 行带 status_text（audit 页状态徽章）');
  eq(q[ia].thumbs, ['a.png', 'b.png'], 'B2e 行带 thumbs（前 3 图截取）');

  /* audit 边界 */
  res = await mockAdapters.feed.audit('FD9999', { pass: true });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'B3a 复核不存在的动态 NOT_FOUND');
  res = await mockAdapters.feed.audit('FD9101', { pass: false });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B3b 驳回缺 remark PARAM_INVALID');
  res = await mockAdapters.feed.audit('FD9101', { pass: false, remark: new Array(202).join('驳') });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B3c 驳回 remark 超 200 字 PARAM_INVALID');

  /* 驳回落库（feed-detail 本人可见原因，可改后重发） */
  res = await mockAdapters.feed.audit('FD9102', { pass: false, remark: '内容与小区无关，请修改后重发' });
  ok(res && res.ok && res.data.status === 'rejected', 'B4a 驳回成功 status=rejected');
  eq(res.data.reject_reason, '内容与小区无关，请修改后重发', 'B4b 驳回原因留痕');
  eq(res.data.status_text, '未通过', 'B4c status_text=未通过');

  /* 提升管理员走 service 门面（audit 页真实链路） */
  await loginMock(U1001_PHONE);
  db.update(T.USER, 'U1001', { role: 'super_admin' });
  reapply('U1001');
  res = await feedService.pendingAudit({});
  ok(res && res.ok && res.data.list.some(function (f) { return f.id === 'FD9101'; }),
    'B5a 管理员经 service 门面读到待复核队列');

  /* D6 口径：动态发布已收 publish_feed −1，复核通过不发币（COIN_RULES 无 feed 奖励键） */
  const u2003Before = Number(db.find(T.USER, 'U2003').coins) || 0;
  res = await mockAdapters.feed.audit('FD9101', { pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'B6a 复核通过 rewarded=false（规则引擎无 feed 奖励键）');
  eq(res.data.status, 'online', 'B6b 动态行 online（公开列表曝光）');
  eq(res.data.reject_reason, '', 'B6c 通过清空 reject_reason');
  eq(Number(db.find(T.USER, 'U2003').coins), u2003Before,
    'B6d 发布人 coins 不变（发布时 publish_feed −1 已结算，复核不再发币）');
  eq(db.filter(T.COIN_LOG, function (c) {
    return c.user_id === 'U2003' && c.ref_id === 'feed_FD9101';
  }).length, 0, 'B6e coin_logs 无复核奖励流水（旧 coin_feed_reward 链路已下线）');

  /* 状态守卫：已 online 再审 STATE_INVALID */
  res = await mockAdapters.feed.audit('FD9101', { pass: true });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'B7 已上线动态再复核 STATE_INVALID');

  /* 幂等回放（防御分支）：状态回拨后重放依旧成功，但本就不发币 */
  db.update(T.FEED, 'FD9101', { status: 'pending' });
  res = await mockAdapters.feed.audit('FD9101', { pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'B8a 二次复核 rewarded=false（复核通道无奖励）');
  eq(Number(db.find(T.USER, 'U2003').coins), u2003Before, 'B8b 重放后 coins 不变');
  eq(db.filter(T.COIN_LOG, function (c) { return c.ref_id === 'feed_FD9101'; }).length, 0,
    'B8c coin_logs 仍无流水');

  /* D6 对照锚点：即便后台把币写进 coin_rules 也无键可配 ——
     COIN_RULES 不含 feed 复核奖励键，service 门面同样零记账 */
  db.update(T.FEED, 'FD9102', { status: 'pending', reject_reason: '' });
  const u1001Before = Number(db.find(T.USER, 'U1001').coins) || 0;
  res = await feedService.audit('FD9102', { pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'B9a 复核通过 rewarded=false（service 门面同口径）');
  eq(Number(db.find(T.USER, 'U1001').coins), u1001Before, 'B9b coins 不变（复核不发币定版）');

  /* 通过后公开列表可见 */
  res = await mockAdapters.feed.list({ page: 1, pageSize: 100 });
  ok(res && res.ok && res.data.list.some(function (f) { return f.id === 'FD9102'; }),
    'B10 复核通过后 feed.list 公开可见（先审后发闭环）');
}

/* ==================== C. cloud feed 复核 + host 鉴权 ==================== */

async function testCloudFeedAudit() {
  group('C. cloud feed 复核：host 本小区受限 / 越权拒 / 读配置发币 / 幂等载体 / 审计');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OFA = 'openid-PFA'; // 动态作者
  const OHA = 'openid-PHA'; // C001 主理人
  const OSA = 'openid-PSA'; // 管理员
  const OPA = 'openid-PPA'; // 普通用户

  sb.seed('users', [
    { _id: 'UFA', user_id: 'UFA', nickName: '动态作者', avatar: '', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: OFA, create_time: T0, update_time: T0 },
    { _id: 'UHA', user_id: 'UHA', nickName: 'C001主理人', avatar: '', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'host', host_comm: 'C001', _openid: OHA, create_time: T0, update_time: T0 },
    { _id: 'USA', user_id: 'USA', nickName: '管理员', avatar: '', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'super_admin', _openid: OSA, create_time: T0, update_time: T0 },
    { _id: 'UPA', user_id: 'UPA', nickName: '围观邻居', avatar: '', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: OPA, create_time: T0, update_time: T0 }
  ]);
  sb.seed('feeds', [
    feedRow('FDA', OFA, ['C001'], T0 - 900000, 'UFA'),
    feedRow('FDB', OFA, ['C002'], T0 - 800000, 'UFA'),
    feedRow('FDC', OFA, [], T0 - 700000, 'UFA'),        /* 平台级：空 comms 只归 admin */
    feedRow('FDD', OFA, ['C001'], T0 - 600000, 'UFA')
  ]);

  const reviewFn = sb.load('review');

  /* admin：scope 空，全量升序 + 行装饰 */
  sb.as(OSA);
  let res = await reviewFn({ action: 'feed.listPendingAudit', query: {} });
  ok(res && res.ok, 'C1a 管理员读复核队列成功');
  const qa = res.data.list;
  eq(qa.map(function (f) { return f.id; }), ['FDA', 'FDB', 'FDC', 'FDD'],
    'C1b admin 全量队列 create_time 升序（含他小区与平台级）');
  eq([qa[0].status_text, qa[0].thumbs.length], ['待人工复核', 3],
    'C1c 行带 status_text / thumbs 截前 3 图');

  /* host：comms 严格含 host_comm，平台级（空 comms）被滤 */
  sb.as(OHA);
  res = await reviewFn({ action: 'feed.listPendingAudit', query: {} });
  ok(res && res.ok, 'C2a 主理人读复核队列成功');
  eq(res.data.list.map(function (f) { return f.id; }), ['FDA', 'FDD'],
    'C2b host 队列只含本小区行（FDB 他小区 / FDC 平台级被滤）');

  /* host 越权：他小区与平台级动态不可处置 */
  res = await reviewFn({ action: 'feed.audit', id: 'FDB', payload: { pass: true } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION,
    'C3a host 处置他小区动态 NO_PERMISSION');
  ok(String(res && res.msg).indexOf('主理人仅能处理本小区动态') > -1,
    'C3b 越权文案点明主理人边界');
  res = await reviewFn({ action: 'feed.audit', id: 'FDC', payload: { pass: true } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION,
    'C3c host 处置平台级动态同样 NO_PERMISSION（空 comms 只归 admin）');

  /* host 驳回：remark 必填 + 驳回落库 */
  res = await reviewFn({ action: 'feed.audit', id: 'FDD', payload: { pass: false } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C4a 驳回缺 remark PARAM_INVALID');
  res = await reviewFn({ action: 'feed.audit', id: 'FDD', payload: { pass: false, remark: '图片与正文不符' } });
  ok(res && res.ok && res.data.status === 'rejected', 'C4b host 驳回本小区动态成功');
  eq(res.data.reject_reason, '图片与正文不符', 'C4c 驳回原因留痕');
  eq(sb.one('feeds', 'FDD').status, 'rejected', 'C4d 行状态持久化 rejected');

  /* host 通过本小区动态：D6 口径复核不发币（COIN_RULES 无 feed 奖励键） */
  const callBefore = sb.callLog.length;
  res = await reviewFn({ action: 'feed.audit', id: 'FDA', payload: { pass: true } });
  ok(res && res.ok && res.data.rewarded === false, 'C5a host 复核通过 rewarded=false（规则引擎无 feed 奖励键）');
  eq(res.data.status, 'online', 'C5b 动态行 online');
  eq(sb.callLog.length - callBefore, 0, 'C5c 零 coin 互调（发布时 publish_feed 已结算，复核无记账）');
  const feedAuditLogs = sb.dump('operation_logs').filter(function (l) { return l.action === 'feed.audit'; });
  eq(feedAuditLogs.length, 2, 'C5f 驳回与通过各写审计 feed.audit（operation_logs）');

  /* 状态守卫 + 回拨重放：依旧成功且零记账 */
  sb.as(OSA);
  res = await reviewFn({ action: 'feed.audit', id: 'FDA', payload: { pass: true } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C6a 已上线动态再复核 STATE_INVALID');
  sb.patchRow('feeds', 'FDA', { status: 'pending' });
  res = await reviewFn({ action: 'feed.audit', id: 'FDA', payload: { pass: true } });
  ok(res && res.ok, 'C7a 异常态重放复核仍成功（防御分支）');
  eq(sb.callLog.length - callBefore, 0, 'C7b 重放零记账（复核通道彻底无互调）');
  eq(sb.one('feeds', 'FDA').status, 'online', 'C7c 重放后状态归位 online');
}

/* ==================== D. cloud gift 管理端（coin 云函数） ==================== */

async function testCloudGiftAdmin() {
  group('D. cloud gift 管理端：CRUD 校验 / 有订单引用拒删 / ship 幂等 / 审计');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const ODA = 'openid-PDA'; // 管理员
  const ODB = 'openid-PDB'; // 普通用户（同时是订单兑换人）

  sb.seed('users', [
    { _id: 'UDA', user_id: 'UDA', nickName: '礼品管理员', avatar: '', community_id: 'C001', comms: ['C001'], verified: 1, coins: 100, role: 'super_admin', _openid: ODA, create_time: T0, update_time: T0 },
    { _id: 'UDB', user_id: 'UDB', nickName: '兑换用户', avatar: '', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: ODB, create_time: T0, update_time: T0 }
  ]);
  sb.seed('gifts', [
    { _id: 'GTA', id: 'GTA', name: '柚子香薰', coin: 15, stock: 5, desc: '', cover: '', sort: 1, status: 'online', create_time: T0 - 8000, update_time: T0 - 8000 },
    { _id: 'GTB', id: 'GTB', name: '旧款帆布袋', coin: 8, stock: 0, desc: '', cover: '', sort: 2, status: 'offline', create_time: T0 - 9000, update_time: T0 - 9000 }
  ]);
  sb.seed('gift_exchanges', [
    { _id: 'GX1', id: 'GX1', user_id: 'UDB', nickName: '兑换用户', gift_id: 'GTA', gift_name: '柚子香薰', coin: 15, quantity: 1, status: 'pending', remark: '', _openid: ODB, create_time: T0 - 5000, update_time: T0 - 5000 },
    { _id: 'GX2', id: 'GX2', user_id: 'UDB', nickName: '兑换用户', gift_id: 'GTB', gift_name: '旧款帆布袋', coin: 8, quantity: 1, status: 'shipped', remark: '', _openid: ODB, create_time: T0 - 6000, update_time: T0 - 6000 }
  ]);

  const coinFn = sb.load('coin');

  /* needAdmin 越权：礼品与订单是平台资产，host 也不参与 */
  sb.as(ODB);
  let res = await coinFn({ action: 'gift.listAll', query: {} });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D1a 普通用户读礼品全量 NO_PERMISSION');
  res = await coinFn({ action: 'gift.create', payload: { name: 'x', coin: 1, stock: 1 } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D1b 普通用户建礼品 NO_PERMISSION');
  res = await coinFn({ action: 'exchange.listAll', query: {} });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D1c 普通用户读订单 NO_PERMISSION');
  res = await coinFn({ action: 'exchange.ship', id: 'GX1', payload: { remark: 'r' } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'D1d 普通用户发货 NO_PERMISSION');

  /* create 字段校验 */
  sb.as(ODA);
  res = await coinFn({ action: 'gift.create', payload: { coin: 1, stock: 1 } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D2a 缺礼品名 PARAM_INVALID');
  res = await coinFn({ action: 'gift.create', payload: { name: '零价礼品', coin: 0, stock: 1 } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D2b 兑换价非正整数 PARAM_INVALID');
  res = await coinFn({ action: 'gift.create', payload: { name: '负库存', coin: 1, stock: -1 } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D2c 库存为负 PARAM_INVALID');
  res = await coinFn({ action: 'gift.create', payload: { name: '状态非法', coin: 1, stock: 1, status: 'soldout' } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D2d status 白名单外 PARAM_INVALID');

  /* create 成功：GIFT 前缀 + 审计 */
  res = await coinFn({ action: 'gift.create', payload: { name: '新年台历', coin: 12, stock: 20, desc: '2027 年款', sort: 3 } });
  ok(res && res.ok, 'D3a 新增礼品成功');
  const newGiftId = res.data.id;
  ok(String(newGiftId).indexOf('GIFT') === 0, 'D3b id 前缀 GIFT（genId）');
  eq(res.data.status, 'online', 'D3c 缺省 status=online');
  eq(sb.dump('operation_logs').filter(function (l) { return l.action === 'gift.create'; }).length, 1,
    'D3d 写审计 gift.create');

  /* update：部分更新 + 边界 */
  res = await coinFn({ action: 'gift.update', id: newGiftId, payload: { status: 'offline', sort: 9 } });
  ok(res && res.ok && res.data.status === 'offline' && Number(res.data.sort) === 9,
    'D4a 部分更新下架 + 改排序（返回更新后整行）');
  eq(res.data.coin, 12, 'D4b 未提交字段保持原值');
  res = await coinFn({ action: 'gift.update', id: newGiftId, payload: {} });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D4c 空 patch PARAM_INVALID');
  res = await coinFn({ action: 'gift.update', id: 'GTX99', payload: { name: 'x' } });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D4d 礼品不存在 NOT_FOUND');

  /* listAll：含下架全量 + status 过滤 */
  res = await coinFn({ action: 'gift.listAll', query: {} });
  ok(res && res.ok && res.data.list.length === 3, 'D5a listAll 含下架全量（3 件）');
  res = await coinFn({ action: 'gift.listAll', query: { status: 'online' } });
  eq(res.data.list.map(function (g) { return g.id; }), ['GTA'],
    'D5b status=online 过滤（管理端刚下架的不出）');

  /* remove：有订单引用拒删（保订单反查链路），无引用可删 */
  res = await coinFn({ action: 'gift.remove', id: 'GTA' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'D6a 有兑换订单引用拒删 STATE_INVALID');
  ok(String(res && res.msg).indexOf('请改为下架') > -1, 'D6b 拒删文案引导改为下架');
  res = await coinFn({ action: 'gift.remove', id: 'GTB' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'D6c shipped 订单同样算引用，GTB 亦拒删');

  /* newGiftId：本轮新建 + 已下架 + 无任何订单引用 —— 唯一合法的删除用例 */
  res = await coinFn({ action: 'gift.remove', id: newGiftId });
  ok(res && res.ok && res.data.id === newGiftId, 'D6d 无订单引用可删除（返回被删 id）');
  res = await coinFn({ action: 'gift.listAll', query: { status: 'offline' } });
  ok(res && res.ok && res.data.list.every(function (g) { return g.id !== newGiftId; }),
    'D6e 删除后全量列表不再含该行');
  eq(sb.dump('operation_logs').filter(function (l) { return l.action === 'gift.remove'; }).length, 1,
    'D6f 写审计 gift.remove');

  /* exchange.listAll：status 过滤 + 行装饰 */
  res = await coinFn({ action: 'exchange.listAll', query: { status: 'pending' } });
  ok(res && res.ok && res.data.list.length === 1, 'D7a 订单队列 status=pending 过滤');
  eq([res.data.list[0].id, res.data.list[0].status_text], ['GX1', '待发货'],
    'D7b 行带 id / status_text');

  /* ship：幂等 pending→shipped + 留痕 + 审计 */
  res = await coinFn({ action: 'exchange.ship', id: 'GX1', payload: { remark: '已放南门快递柜 3 号格' } });
  ok(res && res.ok && res.data.status === 'shipped', 'D8a 发货成功 pending→shipped');
  eq(res.data.ship_remark, '已放南门快递柜 3 号格', 'D8b ship_remark 留痕');
  ok(Number(res.data.ship_time) > 0, 'D8c ship_time 写入');
  eq(sb.dump('operation_logs').filter(function (l) { return l.action === 'exchange.ship'; }).length, 1,
    'D8d 写审计 exchange.ship');
  res = await coinFn({ action: 'exchange.ship', id: 'GX1', payload: { remark: 'again' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'D8e 重复发货 STATE_INVALID（幂等）');
  res = await coinFn({ action: 'exchange.ship', id: 'GXX99', payload: { remark: 'x' } });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D8f 订单不存在 NOT_FOUND');

  /* 客户端 gift.list 仍只出 online（下架件对用户不可见） */
  res = await coinFn({ action: 'gift.list' });
  ok(res && res.ok && res.data.every(function (g) { return g.status === 'online'; }),
    'D9 gift.list 只出 online（管理端下架立即生效）');
}

/* ==================== E. cloud track.overview（看板聚合） ==================== */

async function testCloudOverview() {
  group('E. cloud track.overview：清单 / 越权 / scope 三态 / KPI 对账 / 14 天折线');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OEA = 'openid-PEA'; // 管理员
  const OEH = 'openid-PEH'; // C002 主理人
  const OEN = 'openid-PEN'; // 普通用户

  sb.seed('users', [
    { _id: 'UEA', user_id: 'UEA', nickName: '看板管理员', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'super_admin', _openid: OEA, create_time: T0, update_time: T0 },
    { _id: 'UEH', user_id: 'UEH', nickName: 'C002主理人', community_id: 'C002', comms: ['C002'], verified: 1, coins: 0, role: 'host', host_comm: 'C002', _openid: OEH, create_time: T0, update_time: T0 },
    { _id: 'UEN', user_id: 'UEN', nickName: '普通邻居', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: OEN, create_time: T0, update_time: T0 },
    { _id: 'UT1', user_id: 'UT1', nickName: 'C001 币主', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: 'openid-UT1', create_time: T0, update_time: T0 },
    { _id: 'UT2', user_id: 'UT2', nickName: 'C002 币主', community_id: 'C002', comms: ['C002'], verified: 1, coins: 0, role: 'user', _openid: 'openid-UT2', create_time: T0, update_time: T0 }
  ]);
  /* stats：C001 两条（同 openid 去重）+ C002 一条 */
  sb.seed('stats', [
    { _id: 'ST1', openid: 'ov-E1', event: 'page_view', page: 'pages/home', comm: 'C001', extra: null, ts: T0, create_time: T0 - 2000 },
    { _id: 'ST2', openid: 'ov-E1', event: 'home_seg', page: 'pages/home', comm: 'C001', extra: null, ts: T0, create_time: T0 - 1500 },
    { _id: 'ST3', openid: 'ov-E2', event: 'page_view', page: 'pages/swap-index', comm: 'C002', extra: null, ts: T0, create_time: T0 - 1000 }
  ]);
  /* 发布：idles C001 一条 / wants C002 一条 / feeds C001+C002 各一条 */
  sb.seed('idles', [
    { _id: 'EIG1', id: 'EIG1', title: '闲置台灯', community_id: 'C001', status: 'open', user_id: 'UEN', create_time: T0 - 1000, update_time: T0 - 1000 }
  ]);
  sb.seed('wants', [
    { _id: 'EWG1', id: 'EWG1', title: '求婴儿车', community_id: 'C002', status: 'open', user_id: 'UT2', create_time: T0 - 1000, update_time: T0 - 1000 }
  ]);
  sb.seed('feeds', [
    { _id: 'EFG1', id: 'EFG1', content: 'C001 动态', comms: ['C001'], status: 'pending', user_id: 'UEN', create_time: T0 - 1000, update_time: T0 - 1000 },
    { _id: 'EFG2', id: 'EFG2', content: 'C002 动态', comms: ['C002'], status: 'online', user_id: 'UT2', create_time: T0 - 1000, update_time: T0 - 1000 }
  ]);
  /* 成交：C001/C002 各一条 done */
  sb.seed('swap_records', [
    { _id: 'ESW1', id: 'ESW1', apply_id: 'EAP1', post_type: 'goods', community_id: 'C001', status: 'done', from_confirm: 1, to_confirm: 1, deal_time: T0 - 5000, create_time: T0 - 9000 },
    { _id: 'ESW2', id: 'ESW2', apply_id: 'EAP2', post_type: 'want', community_id: 'C002', status: 'done', from_confirm: 1, to_confirm: 1, deal_time: T0 - 5000, create_time: T0 - 9000 }
  ]);
  /* 柚币发放：UT1（C001 归属）+3 / UT2（C002 归属）+2 */
  sb.seed('coin_logs', [
    { _id: 'ECL1', id: 'ECL1', user_id: 'UT1', delta: 3, reason: '置换成交奖励', type: 'reward', ref_id: 'DEAL_ESW1', balance_after: 3, create_time: T0 - 4000 },
    { _id: 'ECL2', id: 'ECL2', user_id: 'UT2', delta: 2, reason: '动态复核通过', type: 'reward', ref_id: 'feed_EFG2', balance_after: 2, create_time: T0 - 4000 }
  ]);
  /* 兑换订单：UT1 一单（折线 exchanges） */
  sb.seed('gift_exchanges', [
    { _id: 'EGX1', id: 'EGX1', user_id: 'UT1', gift_id: 'EGT1', gift_name: '台历', coin: 10, quantity: 1, status: 'shipped', create_time: T0 - 3000, update_time: T0 - 3000 }
  ]);

  const trackFn = sb.load('track');

  /* action 清单：整函数服务端专用，6 个 action（V2-plan.2 D5 分流增 act/trade） */
  eq(trackFn.actions.slice().sort(), ['track.act', 'track.daily', 'track.list', 'track.overview', 'track.report', 'track.trade'],
    'E1 track 的 action 清单（P9 增 overview + V2-plan.2 增 act/trade 埋点分流）');

  /* 普通用户拒 */
  sb.as(OEN);
  let res = await trackFn({ action: 'track.overview', query: {} });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'E2 普通用户看板聚合 NO_PERMISSION（needStaff）');

  /* admin 无 comm：scope 空 + 全量 KPI 对账 + 14 天折线 */
  sb.as(OEA);
  res = await trackFn({ action: 'track.overview', query: {} });
  ok(res && res.ok, 'E3a admin 看板聚合成功');
  eq(res.data.scope, '', 'E3b admin 不传 comm 时 scope 为空（全平台）');
  eq(res.data.kpi, { uv: 2, posts: 4, deals: 2, coins: 5 },
    'E3c 全量 KPI 对账：uv 2（openid 去重）/ posts 4 / deals 2 / coins 5（正流水求和）');
  eq(res.data.lines.length, 14, 'E3d 折线固定 14 天窗口');
  eq(res.data.lines[13], { date: res.data.lines[13].date, pv: 3, posts: 4, deals: 2, exchanges: 1 },
    'E3e 末桶（今天）四线计数：pv 3 / posts 4 / deals 2 / exchanges 1');
  ok(/^\d{4}-\d{2}-\d{2}$/.test(res.data.lines[13].date), 'E3f 桶 key 为 YYYY-MM-DD 日期串');

  /* admin 传 comm=C001：小区口径对账 */
  res = await trackFn({ action: 'track.overview', query: { comm: 'C001' } });
  ok(res && res.ok, 'E4a admin 指定小区看板成功');
  eq(res.data.scope, 'C001', 'E4b scope 采用传入小区');
  eq(res.data.kpi, { uv: 1, posts: 2, deals: 1, coins: 3 },
    'E4c C001 口径 KPI：uv 1 / posts 2（idles+feeds）/ deals 1 / coins 3（按用户归属过滤）');
  eq(res.data.lines[13], { date: res.data.lines[13].date, pv: 2, posts: 2, deals: 1, exchanges: 1 },
    'E4d C001 末桶：pv 2 / posts 2 / deals 1 / exchanges 1');

  /* host：传 comm 被忽略，强制本小区 */
  sb.as(OEH);
  res = await trackFn({ action: 'track.overview', query: { comm: 'C001' } });
  ok(res && res.ok, 'E5a host 看板聚合成功');
  eq(res.data.scope, 'C002', 'E5b host 传 comm=C001 被忽略（staffScope 强制 host_comm=C002）');
  eq(res.data.kpi, { uv: 1, posts: 2, deals: 1, coins: 2 },
    'E5c C002 口径 KPI：uv 1 / posts 2（wants+feeds）/ deals 1 / coins 2');
  eq(res.data.lines[13], { date: res.data.lines[13].date, pv: 1, posts: 2, deals: 1, exchanges: 0 },
    'E5d C002 末桶：pv 1 / posts 2 / deals 1 / exchanges 0（订单属 C001 用户）');
}

/* ==================== F. cloud deal 配置驱动（confirmDeal） ==================== */

async function testCloudDealReward() {
  group('F. cloud deal 获取锁：coin_rules 覆盖 respond_success=3 也不发放（仅每日登录 +1）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OFR = 'openid-PFR'; // 买方（from，申请人 = 响应方）
  const OTO = 'openid-PTO'; // 帖主（to，发布方）

  sb.seed('users', [
    { _id: 'UFR', user_id: 'UFR', nickName: '确认买家', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: OFR, create_time: T0, update_time: T0 },
    { _id: 'UTO', user_id: 'UTO', nickName: '确认卖家', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: OTO, create_time: T0, update_time: T0 }
  ]);
  sb.seed('coin_rules', [
    { _id: 'CRD', key: 'respond_success', name: '积极响应成功', delta: 3, type: 'earn', group: 'task', dailyLimit: 0, once: false, enabled: true, create_time: T0, update_time: T0 }
  ]);
  sb.seed('idles', [
    { _id: 'G01', id: 'G01', title: '九成新 Kindle', community_id: 'C001', status: 'open', user_id: 'UTO', create_time: T0 - 90000, update_time: T0 - 90000 },
    { _id: 'G02', id: 'G02', title: '二手加湿器', community_id: 'C001', status: 'open', user_id: 'UTO', create_time: T0 - 95000, update_time: T0 - 95000 }
  ]);
  sb.seed('applies', [
    { _id: 'AP01', id: 'AP01', post_type: 'goods', post_id: 'G01', post_title: '九成新 Kindle', from_user_id: 'UFR', from_nickName: '确认买家', to_user_id: 'UTO', to_nickName: '确认卖家', status: 'agreed', session_id: '', create_time: T0 - 80000, update_time: T0 - 80000 },
    { _id: 'AP02', id: 'AP02', post_type: 'goods', post_id: 'G02', post_title: '二手加湿器', from_user_id: 'UFR', from_nickName: '确认买家', to_user_id: 'UTO', to_nickName: '确认卖家', status: 'agreed', session_id: '', create_time: T0 - 85000, update_time: T0 - 85000 }
  ]);

  const postFn = sb.load('post');

  /* 买方先确认：record 创建、单边确认 */
  sb.as(OFR);
  let res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: 'AP01' } });
  ok(res && res.ok && res.data.finished === false, 'F1a 首次确认建立记录（单边，未完成）');
  eq(res.data.record.status, 'pending', 'F1b 记录 status=pending');

  /* 帖主确认：成交落定，只奖响应方（D6：双方各+10 → 响应方 grant respond_success） */
  const callBefore = sb.callLog.length;
  sb.as(OTO);
  res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: 'AP01', deal_place: '3 号楼大厅' } });
  ok(res && res.ok && res.data.finished === true, 'F2a 双方确认后 finished=true');
  eq(res.data.record.status, 'done', 'F2b 记录 done');
  ok(Number(res.data.record.deal_time) > 0, 'F2c deal_time 写入');
  eq(sb.one('applies', 'AP01').status, 'done', 'F2d 申请状态同步 done');
  eq(sb.one('idles', 'G01').status, 'done', 'F2e 帖子状态同步 done');
  eq(sb.callLog.length - callBefore, 1, 'F3a 恰好一次 coin 互调（D6 新口径：成交只奖响应方，发布方不加分）');
  const dealCalls = sb.callLog.slice(callBefore);
  eq([dealCalls[0].name, dealCalls[0].data.action], ['coin', 'coin.grant'],
    'F3b 互调 coin.grant（lib.grant 规则引擎转发）');
  eq([dealCalls[0].data.rule, dealCalls[0].data.openid], ['respond_success', OFR],
    'F3c 规则键 respond_success + 收款人=响应方（申请人 UFR）');
  eq(dealCalls[0].data.ref_id, 'DEAL_' + res.data.record.id,
    'F3d 幂等键 DEAL_<recordId>（双方并发确认只记一次）');
  eq(Number((sb.one('users', 'UFR') || {}).coins) || 0, 0,
    'F3e 响应方 coins 不变（获取锁：仅每日登录 +1）');
  eq(Number((sb.one('users', 'UTO') || {}).coins), 0, 'F3f 发布方 coins 不变（D6：发布方不加分）');
  const dealFlow = sb.dump('coin_logs').filter(function (c) { return c.ref_id === 'DEAL_' + res.data.record.id; });
  eq(dealFlow.length, 0, 'F3g 不产生成交流水（获取锁）');

  /* 已 done 再确认：STATE_INVALID */
  res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: 'AP01' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'F4 已完成交易再确认 STATE_INVALID');

  /* coin_rules 覆盖行清空：loadRule 回退内置默认 15（后台改配置即时生效） */
  sb.patchRow('coin_rules', 'CRD', { delta: 15 });
  const callBefore2 = sb.callLog.length;
  sb.as(OFR);
  await postFn({ action: 'record.confirmDeal', payload: { apply_id: 'AP02' } });
  sb.as(OTO);
  res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: 'AP02' } });
  ok(res && res.ok && res.data.finished === true, 'F5a 第二笔成交完成');
  eq(sb.callLog.length - callBefore2, 1, 'F5b 第二笔仍只互调一次（响应方）');
  eq(Number((sb.one('users', 'UFR') || {}).coins) || 0, 0,
    'F5c 响应方仍为 0（获取锁下改配置也不发放）');
  eq(Number((sb.one('users', 'UTO') || {}).coins), 0, 'F5d 发布方始终 0（口径贯穿两笔）');
}

/* ==================== G. cloud host 任命链 + 实名不覆盖 ==================== */

async function testCloudHostChain() {
  group('G. cloud host 任命链：三分支 / pre_role / 换绑 / 卸任恢复 / 实名不覆盖任命身份');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OGA = 'openid-PGA'; // 管理员
  const OGN = 'openid-PGN'; // 普通用户
  const OGO = 'openid-PGO'; // 任命目标（实名业主）
  const OGH = 'openid-PGH'; // host 目标（实名不覆盖验证）

  sb.seed('users', [
    { _id: 'UGA', user_id: 'UGA', nickName: '任命管理员', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'super_admin', _openid: OGA, create_time: T0, update_time: T0 },
    { _id: 'UGN', user_id: 'UGN', nickName: '普通邻居', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', _openid: OGN, create_time: T0, update_time: T0 },
    { _id: 'UGO', user_id: 'UGO', nickName: '实名业主', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'owner', _openid: OGO, create_time: T0, update_time: T0 },
    { _id: 'UGH', user_id: 'UGH', nickName: '在任主理人', community_id: 'C001', comms: ['C001'], verified: 0, coins: 0, role: 'host', host_comm: 'C001', host_pre_role: 'user', verify_status: 1, _openid: OGH, create_time: T0, update_time: T0 },
    { _id: 'UGT', user_id: 'UGT', nickName: '待实名用户', community_id: 'C001', comms: ['C001'], verified: 0, coins: 0, role: 'user', verify_status: 1, _openid: 'openid-PGT', create_time: T0, update_time: T0 }
  ]);
  sb.seed('communities', [
    { _id: 'C001', id: 'C001', name: '柚安花园', distance: '0.2km', households: 820, buildings: '12栋', sort: 1 },
    { _id: 'C002', id: 'C002', name: '桂香里', distance: '0.6km', households: 1240, buildings: '8栋', sort: 2 }
  ]);

  const adminFn = sb.load('admin');
  const userFn = sb.load('user');

  /* needAdmin 越权 */
  sb.as(OGN);
  let res = await adminFn({ action: 'host.list', query: {} });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'G1a 普通用户读主理人列表 NO_PERMISSION');
  res = await adminFn({ action: 'host.appoint', payload: { user_id: 'UGN', comm_id: 'C001' } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'G1b 普通用户任命 NO_PERMISSION');
  res = await adminFn({ action: 'host.dismiss', payload: { user_id: 'UGN' } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'G1c 普通用户卸任 NO_PERMISSION');

  /* appoint 三分支 */
  sb.as(OGA);
  res = await adminFn({ action: 'host.appoint', payload: { user_id: 'UGX99', comm_id: 'C001' } });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'G2a 任命不存在用户 NOT_FOUND');
  res = await adminFn({ action: 'host.appoint', payload: { user_id: 'UGA', comm_id: 'C001' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'G2b 管理员不可被任命为主理人 STATE_INVALID');
  res = await adminFn({ action: 'host.appoint', payload: { user_id: 'UGO', comm_id: 'C999' } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'G2c 绑定小区不存在 PARAM_INVALID');

  /* appoint 成功：role / host_comm / host_pre_role / 审计 */
  res = await adminFn({ action: 'host.appoint', payload: { user_id: 'UGO', comm_id: 'C001' } });
  ok(res && res.ok, 'G3a 任命实名业主为主理人成功');
  eq(res.data.comm_name, '柚安花园', 'G3b 返回绑定小区名');
  const ugo = sb.one('users', 'UGO');
  eq([ugo.role, ugo.host_comm, ugo.host_pre_role], ['host', 'C001', 'owner'],
    'G3c 写 role=host + host_comm + host_pre_role 记录任命前身份');
  ok(Number(ugo.host_appointed_time) > 0, 'G3d host_appointed_time 写入');
  eq(sb.dump('operation_logs').filter(function (l) { return l.action === 'host.appoint'; }).length, 1,
    'G3e 写审计 host.appoint');

  /* 换绑：覆盖 host_comm，pre_role 保持首次任命前的值 */
  res = await adminFn({ action: 'host.appoint', payload: { user_id: 'UGO', comm_id: 'C002' } });
  ok(res && res.ok && res.data.host_comm === 'C002', 'G4a 重复任命 = 换绑小区');
  const ugo2 = sb.one('users', 'UGO');
  eq(ugo2.host_pre_role, 'owner', 'G4b 换绑不覆盖 host_pre_role（保持最早任命前身份）');

  /* host.list：含绑定小区名，按任命时间倒序 */
  res = await adminFn({ action: 'host.list', query: {} });
  ok(res && res.ok, 'G5a 主理人列表可读');
  const row = res.data.list.filter(function (h) { return h.user_id === 'UGO'; })[0];
  eq([row.host_comm, row.comm_name], ['C002', '桂香里'], 'G5b 行带绑定小区 id 与名称');

  /* dismiss：恢复 pre_role + 幂等拒非 host */
  res = await adminFn({ action: 'host.dismiss', payload: { user_id: 'UGO' } });
  ok(res && res.ok && res.data.role === 'owner', 'G6a 卸任恢复任命前身份 owner');
  const ugo3 = sb.one('users', 'UGO');
  eq([ugo3.role, ugo3.host_comm, ugo3.host_pre_role], ['owner', '', ''],
    'G6b 清空 host 三字段（host_comm / pre_role / appointed_time 归零）');
  eq(Number(ugo3.host_appointed_time), 0, 'G6c host_appointed_time 归零');
  res = await adminFn({ action: 'host.dismiss', payload: { user_id: 'UGN' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'G6d 卸任非主理人 STATE_INVALID（幂等防误操作）');

  /* 实名不覆盖：host 目标 auditVerify 通过保留 role='host' */
  const callBefore = sb.callLog.length;
  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UGH', pass: true } });
  ok(res && res.ok, 'G7a host 实名审核通过');
  const ugh = sb.one('users', 'UGH');
  eq([ugh.role, ugh.verified, ugh.verify_status], ['host', 1, 2],
    'G7b role 保留 host（实名不覆盖任命身份）+ verified=1 才是实名判据');
  ok(res.data.role === 'host' && res.data.verified === 1, 'G7c 出参同口径（safeUser 后 role/verified）');
  const verifyCall = sb.callLog[sb.callLog.length - 1];
  eq([verifyCall.name, verifyCall.data.action, verifyCall.data.rule, verifyCall.data.ref_id], ['coin', 'coin.grant', 'verify', 'verify_UGH'],
    'G7d 实名奖励经 coin.grant 规则键 verify + 幂等键 verify_UGH（规则引擎转发）');
  eq(sb.callLog.length - callBefore, 1, 'G7e 恰好一次 coin 互调');

  /* 对照：普通用户实名通过提为 owner */
  res = await userFn({ action: 'user.auditVerify', payload: { user_id: 'UGT', pass: true } });
  ok(res && res.ok && res.data.role === 'owner', 'G8 对照组：普通用户实名通过提为 owner');
}

/* ==================== main ==================== */

async function main() {
  out('===== P9 管理后台 6 panel 冒烟 =====');
  try {
    await mockAdapters.init();
    await testEnums();
    await testMockFeedAudit();
    await testCloudFeedAudit();
    await testCloudGiftAdmin();
    await testCloudOverview();
    await testCloudDealReward();
    await testCloudHostChain();
  } catch (e) {
    out('\n  FAIL  运行时异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n') : e));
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
