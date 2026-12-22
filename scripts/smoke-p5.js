/**
 * P5 邻里帮·找搭子（图文帖 + 评论）链路断言（dev-plan-v2 §3 P5 / p5-dazi-plan §验证清单）
 *
 * P5 是降级实现：无报名/成团/费用，核心资产是「dazi 8 action 的双侧同语义」与
 * 「帖子机审直发（命中即 rejected 留档并当场拦截）、评论机审即拦」的审核策略。断言分七组：
 *   A 枚举路由：DAZI_CATS 7 项 / TRACK_EVENTS 含 dazi_view / ROUTE 两键 / DAZI_ICONS 全覆盖；
 *   B mock list：置顶优先排序 / cat 精确匹配（拼车出行空态）/ comms 小区隔离（空数组=全小区）/
 *     分页 hasMore / 非上架态（pending+rejected）不出公开列表；
 *   C mock create：NOT_LOGIN / 非法 cat / 标题超长 / 描述空 / 图超限 /
 *     机审命中→rejected 落档 + RISK_BLOCKED / 通过→online 直接上架 / module_switch 开关；
 *   D mock detail：浏览数自增 / rejected 帖本人可见、他人 NOT_FOUND、管理员可见；
 *   E mock 评论：正序 / 发表 count+1 / 机审命中即拦不落库 / 非上架帖不可评论 /
 *     他人评论删被拦 / 本人删 count-1 防负；
 *   F mock remove：连带删评论 removed_comments / 归属校验（admin 可删他人帖）；
 *   G service 层：guard 实名拦截（verified=0）/ hasAgreed 免责拦截 / community_id 注入；
 *   H cloud 沙箱：上述链路与 mock 双侧对称（OPENID 身份 / _openid 落档 / db.command.inc 持久化）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-p5.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-p4.js 同款） ---------------- */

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
const db = require(path.join(ROOT, 'adapters', 'mock', 'db'));
const mockAdapters = require(path.join(ROOT, 'adapters', 'mock', 'index'));
const daziService = require(path.join(ROOT, 'services', 'dazi.service'));
const configService = require(path.join(ROOT, 'services', 'config.service'));
const seed = require(path.join(ROOT, 'mock-data', 'seed'));
const sandboxFactory = require('./cloud-sandbox');

const C = errcode.CODE;
const T = db.TABLE;
const U1001_PHONE = '13800138000'; // 种子 U1001 邻居小王（agree_disclaimer=1）
const U2001_PHONE = '13900139001'; // 种子 U2001 楼下老张（普通用户）
const U9001_PHONE = '13200132001'; // 种子 U9001 物业管理员（property_admin）
/*
 * 小区 id 一律取 seed 的当前值，不再写死：主数据换成 docs/西安-二手房小区数据.csv
 * 的真实小区编号后，写死的演示 id 会让 comms 隔离与「自动写本人小区」两条断言全红。
 */
const COMM = seed.COMMUNITY;
/* C6a 机审命中留档用的帖子标题：非上架态（rejected）可见性与评论守卫的测试夹具 */
const REJECTED_TITLE = '出高仿球鞋的看过来';

function idsOf(list) { return list.map(function (p) { return p.id; }); }
function sorted(list) { return list.slice().sort(); }
function postCount(postId) {
  const row = db.find(T.DAZI_POST, postId);
  return row ? (Number(row.comment_count) || 0) : -1;
}
function rejectedId() {
  const row = db.filter(T.DAZI_POST, function (p) { return p.title === REJECTED_TITLE; })[0];
  return row ? row.id : '__NO_REJECTED_ROW__';
}

async function loginMock(phone) {
  const res = await mockAdapters.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, 'mock 登录成功 ' + phone);
  auth.persistUser(res && res.data ? res.data.user : null);
  return res;
}

/* ==================== A. 枚举与路由（config 事实源） ==================== */

async function testEnums() {
  group('A. 枚举与路由：DAZI_CATS / dazi_view 埋点 / ROUTE / DAZI_ICONS');

  eq(config.DAZI_CATS, ['运动健身', '遛娃亲子', '饭搭子', '学习备考', '拼车出行', '宠物', '其他'],
    'A1 DAZI_CATS 7 项顺序逐字（p5-1 事实源，含扩的「拼车出行/其他」）');
  ok(config.TRACK_EVENTS.indexOf('dazi_view') > -1, 'A2 TRACK_EVENTS 含 dazi_view（详情页埋点白名单）');
  eq(config.ROUTE.publishDazi, '/pages/publish-dazi/publish-dazi', 'A3a ROUTE.publishDazi（tab-bar 找搭子入口）');
  eq(config.ROUTE.daziDetail, '/pages/dazi-detail/dazi-detail', 'A3b ROUTE.daziDetail（卡片/横幅跳转）');

  const iconed = config.DAZI_CATS.filter(function (cat) {
    const ph = config.DAZI_ICONS[cat] || {};
    return ph.ic && ph.bg;
  });
  eq(iconed.length, config.DAZI_CATS.length, 'A4 DAZI_ICONS 覆盖全部 7 分类（无图封面的 emoji+底色占位）');
}

/* ==================== B. mock list：排序 / cat 精确 / 隔离 / 分页 ==================== */

async function testMockList() {
  group('B. mock dazi.list：置顶排序 / cat 精确 / 3km 曝光（不隔离小区）/ 分页');

  await loginMock(U1001_PHONE);
  await mockAdapters.init();

  let res = await mockAdapters.dazi.list({});
  ok(res && res.ok, 'B1 list 查询成功');
  eq(idsOf(res.data.list), ['DZ1001', 'DZ1002', 'DZ1003', 'DZ1004', 'DZ1005', 'DZ1006', 'DZ1007'],
    'B2 置顶优先（DZ1001/DZ1002），其余时间倒序（DZ1003 4h → DZ1007 70h）');

  res = await mockAdapters.dazi.list({ cat: '运动健身' });
  eq(idsOf(res.data.list), ['DZ1002', 'DZ1003'], 'B3 cat 精确匹配：运动健身 = 置顶 DZ1002 + 普通 DZ1003');

  res = await mockAdapters.dazi.list({ cat: '学习备考' });
  eq(idsOf(res.data.list), ['DZ1001', 'DZ1006'], 'B4 学习备考：置顶 DZ1001 恒前 + DZ1006');

  res = await mockAdapters.dazi.list({ cat: '拼车出行' });
  ok(res && res.ok && res.data.list.length === 0, 'B5 「拼车出行」刻意无种子 → 空列表（页面空态依赖）');

  res = await mockAdapters.dazi.list({ community_id: 'C999' });
  ok(res && res.ok && res.data.list.length === 7, 'B6a 不再按小区隔离：C999 视角同样 7 条全可见');
  res = await mockAdapters.dazi.list({ community_id: COMM });
  ok(res && res.ok && res.data.list.length === 7, 'B6b 本小区（' + COMM + '）7 条全可见');

  res = await mockAdapters.dazi.list({ page: 1, pageSize: 3 });
  eq(idsOf(res.data.list), ['DZ1001', 'DZ1002', 'DZ1003'], 'B7a pageSize=3 第一页前三条');
  ok(res.data.hasMore === true, 'B7b 第一页 hasMore=true');

  res = await mockAdapters.dazi.list({ page: 2, pageSize: 3 });
  eq(idsOf(res.data.list), ['DZ1004', 'DZ1005', 'DZ1006'], 'B8a 第二页');
  ok(res.data.hasMore === true, 'B8b 第二页 hasMore=true（3+3 < 7）');

  res = await mockAdapters.dazi.list({ page: 3, pageSize: 3 });
  eq(idsOf(res.data.list), ['DZ1007'], 'B8c 第三页只剩 1 条');
  ok(res.data.hasMore === false, 'B8d 第三页 hasMore=false（翻页到底）');

  /* 隔离与可见性的边界行：comms:[] = 全小区可见（平台级内容语义）；pending/rejected 不出公开列表 */
  const base = {
    user_id: 'U2001', nickName: '楼下老张', avatar: '', title: '边界帖', cat: '其他',
    description: 'd', images: [], top: 0, official: 0, audit_status: 'pass', reject_reason: '',
    view_count: 0, comment_count: 0, create_time: Date.now(), update_time: Date.now()
  };
  db.insert(T.DAZI_POST, Object.assign({}, base, { id: 'DZTEST_AC', status: 'online', comms: [] }));
  db.insert(T.DAZI_POST, Object.assign({}, base, { id: 'DZTEST_PEND', status: 'pending', comms: [COMM] }));
  db.insert(T.DAZI_POST, Object.assign({}, base, { id: 'DZTEST_REJ', status: 'rejected', comms: [COMM] }));

  res = await mockAdapters.dazi.list({});
  const ids = idsOf(res.data.list);
  ok(ids.indexOf('DZTEST_AC') > -1, 'B9a comms:[] 的帖出现在公开列表（空数组=全小区可见）');
  ok(ids.indexOf('DZTEST_PEND') === -1, 'B9b 非上架态（pending）帖不出公开列表');
  ok(ids.indexOf('DZTEST_REJ') === -1, 'B9c rejected 帖不出公开列表');

  res = await mockAdapters.dazi.list({ community_id: 'C999' });
  eq(idsOf(res.data.list), ['DZ1001', 'DZ1002', 'DZTEST_AC', 'DZ1003', 'DZ1004', 'DZ1005', 'DZ1006', 'DZ1007'],
    'B10 C999 视角不再做小区隔离（上架帖全可见）');
}

/* ==================== C. mock create：校验 / 机审 / 落库 ==================== */

async function testMockCreate() {
  group('C. mock dazi.create：登录 / 参数校验 / 机审落档 / 模块开关');

  auth.persistUser(null);
  let res = await mockAdapters.dazi.create({ title: 't', cat: '运动健身', description: 'd' });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'C1 登出态发布被拒 NOT_LOGIN');

  await loginMock(U1001_PHONE);

  res = await mockAdapters.dazi.create({ title: 't', cat: '不存在的分类', description: 'd' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C2 非法分类被拒 PARAM_INVALID');

  res = await mockAdapters.dazi.create({
    title: new Array(31 + 1).join('好'), cat: '运动健身', description: 'd'
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C3 标题 31 字超过 TITLE_MAX=30 被拒');

  res = await mockAdapters.dazi.create({ title: 't', cat: '运动健身', description: '   ' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C4 描述为空被拒');

  res = await mockAdapters.dazi.create({
    title: 't', cat: '运动健身', description: 'd',
    images: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C5 图片 10 张超过 9 张上限被拒');

  res = await mockAdapters.dazi.create({
    title: REJECTED_TITLE, cat: '运动健身', description: '周末一起打球'
  });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'C6a 机审命中违禁词返回 RISK_BLOCKED');
  const rejRow = db.filter(T.DAZI_POST, function (p) { return p.title === REJECTED_TITLE; })[0];
  ok(rejRow && rejRow.status === 'rejected' && rejRow.audit_status === config.AUDIT_STATUS.MACHINE_REJECT,
    'C6b rejected 落库留证（audit_status=machine_reject）');

  res = await mockAdapters.dazi.create({
    title: '周末羽毛球队长期招人中', cat: '运动健身', description: '中等强度，新手友好，自带球拍。'
  });
  ok(res && res.ok, 'C7a 正常发布成功');
  const myPostId = res.data.id;
  ok(myPostId.indexOf('DAZI') === 0, 'C7b id 前缀 DAZI（genId）');
  eq(res.data.status, 'online', 'C7c 机审通过直接上架 online（不再挂人工复核队列）');
  eq(res.data.audit_status, config.AUDIT_STATUS.PASS, 'C7d audit_status=pass');
  eq(res.data.comms, [COMM], 'C7e 可见范围自动写本人小区 comms=[' + COMM + ']');
  eq([res.data.top, res.data.official, res.data.view_count, res.data.comment_count], [0, 0, 0, 0],
    'C7f top/official/浏览/评论计数初始为 0');

  res = await mockAdapters.dazi.list({});
  ok(idsOf(res.data.list).indexOf(myPostId) > -1, 'C8 机审通过的帖子直接出现在公开列表');
  ok(idsOf(res.data.list).indexOf(rejectedId()) === -1, 'C8b 机审命中的 rejected 帖不曝光');

  res = await mockAdapters.dazi.listMine({});
  const mineIds = idsOf(res.data.list);
  ok(mineIds.indexOf(myPostId) > -1, 'C9a listMine 含刚发布的帖子（我的发布全状态）');
  ok(mineIds.indexOf('DZ1006') > -1, 'C9b listMine 含种子本人帖 DZ1006');

  /* 管理后台改配置走 service 真实链路：config.set（落库）→ reload（刷新运行时快照）。
     直接 db.update 不会刷新 store.moduleConfig，mock needPublishable 读的是快照 */
  const cfgRow = db.filter(T.CONFIG, function (c) { return c.config_key === 'module_switch'; })[0];
  ok(!!cfgRow, 'C10a 种子含 module_switch 配置行');
  await configService.set('module_switch', '0');
  res = await mockAdapters.dazi.create({ title: '开关测试', cat: '宠物', description: 'd' });
  ok(res && !res.ok && res.code === C.MODULE_CLOSED, 'C10b 模块开关关闭 → MODULE_CLOSED');
  await configService.set('module_switch', '1');
  res = await mockAdapters.dazi.create({ title: '开关恢复测试', cat: '宠物', description: 'd' });
  ok(res && res.ok, 'C10c 开关恢复后发布正常');

  return myPostId;
}

/* ==================== D. mock detail：浏览数 / 待审可见性 ==================== */

async function testMockDetail(myPostId) {
  group('D. mock dazi.detail：浏览数自增 / 非上架态可见边界');

  await loginMock(U1001_PHONE);

  let res = await mockAdapters.dazi.detail('DZ1001');
  ok(res && res.ok, 'D1a 详情查询成功');
  eq(res.data.view_count, 43, 'D1b 浏览数 42 → 43（online 每次详情自增）');

  res = await mockAdapters.dazi.detail('DZ1001');
  eq(res.data.view_count, 44, 'D2 再次详情再自增（无缓存）');

  res = await mockAdapters.dazi.detail('DZ_NOPE');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D3 不存在的帖子 NOT_FOUND');

  res = await mockAdapters.dazi.detail(myPostId);
  ok(res && res.ok && res.data.status === 'online', 'D3b 机审通过的帖子已直接上架，详情可读');
  eq(res.data.view_count, 1, 'D3c 上架帖详情浏览数 0 → 1');

  /* D4-D6：非上架态帖的可见边界。机审直发后正常发布已直接 online，
     这里用 C6a 机审命中留档的 rejected 行覆盖同一套「仅本人与管理员可见」规则 */
  const rejId = rejectedId();
  res = await mockAdapters.dazi.detail(rejId);
  ok(res && res.ok && res.data.status === 'rejected', 'D4 rejected 帖本人可见（含状态字段）');

  auth.persistUser(null);
  res = await mockAdapters.dazi.detail(rejId);
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D5 登出态对非上架帖返回 NOT_FOUND（不泄露存在性）');

  await loginMock(U2001_PHONE);
  res = await mockAdapters.dazi.detail(rejId);
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D6a 其他用户对 rejected 帖 NOT_FOUND');
  res = await mockAdapters.dazi.detail(myPostId);
  ok(res && res.ok, 'D6a2 已上架帖对其他用户可见');

  await loginMock(U9001_PHONE);
  res = await mockAdapters.dazi.detail(rejId);
  ok(res && res.ok, 'D6b 管理员（property_admin）对 rejected 帖可见（后台处置台依赖）');
}

/* ==================== E. mock 评论链路 ==================== */

async function testMockComments(myPostId) {
  group('E. mock 评论：正序 / 发表计数 / 机审即拦 / 删自己的');

  await loginMock(U1001_PHONE);

  let res = await mockAdapters.dazi.comments({ post_id: 'DZ1001' });
  ok(res && res.ok, 'E1a DZ1001 评论列表成功');
  eq(idsOf(res.data.list), ['DCMT1001-1', 'DCMT1001-2', 'DCMT1001-3'], 'E1b 种子 3 条评论按时间正序（对话感）');

  res = await mockAdapters.dazi.comment({ post_id: 'DZ1001', content: '带我一个！' });
  ok(res && res.ok && res.data.status === 'online', 'E2a 发表评论成功且直接 online（机审通过即展示）');
  eq(postCount('DZ1001'), 4, 'E2b 帖行 comment_count 3 → 4');

  res = await mockAdapters.dazi.comment({ post_id: 'DZ1001', content: '免费领取装备大礼包' });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'E3a 评论机审命中广告词 → RISK_BLOCKED');
  eq(postCount('DZ1001'), 4, 'E3b 命中不入库，计数不变');

  res = await mockAdapters.dazi.comment({ post_id: myPostId, content: '搭个伴一起' });
  ok(res && res.ok && res.data.status === 'online', 'E3c 对已上架的自发帖评论成功（直接 online）');
  eq(postCount(myPostId), 1, 'E3d 自发帖评论计数 0 → 1');

  res = await mockAdapters.dazi.comment({ post_id: rejectedId(), content: '顶' });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'E4 对非上架（rejected）帖评论被拒（帖子未上架）');

  res = await mockAdapters.dazi.comment({ post_id: 'DZ1001', content: '   ' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E5a 空评论被拒');

  res = await mockAdapters.dazi.comment({ post_id: 'DZ1001', content: new Array(201 + 1).join('好') });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E5b 评论 201 字超 200 上限被拒');

  res = await mockAdapters.dazi.comments({});
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E5c 评论列表缺 post_id 被拒');

  await loginMock(U2001_PHONE);
  res = await mockAdapters.dazi.removeComment('DCMT1001-1'); // U1001 的评论
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'E6a 删他人评论被拒 NO_PERMISSION');
  eq(postCount('DZ1001'), 4, 'E6b 删除失败计数不变');

  await loginMock(U1001_PHONE);
  res = await mockAdapters.dazi.removeComment('DCMT1001-1');
  ok(res && res.ok, 'E7a 删自己的评论成功');
  eq(postCount('DZ1001'), 3, 'E7b 计数 4 → 3');

  res = await mockAdapters.dazi.removeComment('DCMT_NOPE');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'E8 删不存在的评论 NOT_FOUND');

  res = await mockAdapters.dazi.comment({ post_id: 'DZ_NOPE', content: 'x' });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'E9 对不存在的帖子评论 NOT_FOUND');
}

/* ==================== F. mock remove：连带删评论 / 归属校验 ==================== */

async function testMockRemove() {
  group('F. mock dazi.remove：连带删评论 / 归属校验');

  const now = Date.now();
  db.insert(T.DAZI_POST, {
    id: 'DZF', user_id: 'U1001', nickName: '邻居小王', avatar: '', title: '删除链路测试帖',
    cat: '其他', description: 'd', images: [], top: 0, official: 0, status: 'online',
    audit_status: 'pass', reject_reason: '', comms: [COMM], view_count: 0, comment_count: 2,
    create_time: now, update_time: now
  });
  db.insert(T.DAZI_COMMENT, {
    id: 'DCMT-F1', post_id: 'DZF', user_id: 'U2001', nickName: '楼下老张', avatar: '',
    content: '第一楼', status: 'online', create_time: now + 1, update_time: now + 1
  });
  db.insert(T.DAZI_COMMENT, {
    id: 'DCMT-F2', post_id: 'DZF', user_id: 'U1001', nickName: '邻居小王', avatar: '',
    content: '第二楼', status: 'online', create_time: now + 2, update_time: now + 2
  });

  await loginMock(U1001_PHONE);
  let res = await mockAdapters.dazi.remove('DZF');
  ok(res && res.ok && res.data.removed_comments === 2, 'F1a 删帖成功并连带删 2 条评论');
  res = await mockAdapters.dazi.comments({ post_id: 'DZF' });
  ok(res && res.ok && res.data.total === 0, 'F1b 帖下评论清空');
  res = await mockAdapters.dazi.detail('DZF');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'F1c 删后详情 NOT_FOUND');

  await loginMock(U2001_PHONE);
  res = await mockAdapters.dazi.remove('DZ1001'); // U9001 的置顶帖
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'F2 删他人帖被拒 NO_PERMISSION');

  await loginMock(U9001_PHONE);
  res = await mockAdapters.dazi.remove('DZ1003'); // U2001 的帖 + 2 条种子评论
  ok(res && res.ok && res.data.removed_comments === 2, 'F3a 管理员可删任何帖（连带 2 条评论）');
  res = await mockAdapters.dazi.detail('DZ1003');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'F3b 删后详情 NOT_FOUND');

  await loginMock(U1001_PHONE);
  res = await mockAdapters.dazi.remove('DZ_NOPE');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'F4 删不存在的帖 NOT_FOUND');
}

/* ==================== G. service 层：guard / hasAgreed / community_id 注入 ==================== */

async function testService() {
  group('G. service 层：实名与免责拦截 + 定位注入');

  auth.persistUser(null);
  let res = await daziService.create({ title: 't', cat: '运动健身', description: 'd' });
  ok(res && !res.ok && res.code === 1401, 'G1 未登录走 service.create → guard 前置 1401（auth 守卫历史码）');

  auth.persistUser({ user_id: 'U1001', phone: U1001_PHONE, verified: 0 });
  res = await daziService.create({ title: 't', cat: '运动健身', description: 'd' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'G2 verified=0 → guard 拦截 NO_PERMISSION(1003)');

  auth.persistUser({ user_id: 'U1001', phone: U1001_PHONE }); // verified 缺省放行，但未勾免责
  res = await daziService.create({ title: 't', cat: '运动健身', description: 'd' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'G3 未勾选免责 → STATE_INVALID 拦截（发布前强制勾选）');

  await loginMock(U1001_PHONE); // 种子 U1001 agree_disclaimer=1，完整档案
  res = await daziService.create({ title: 'service 层链路帖', cat: '宠物', description: '遛狗小队日常' });
  ok(res && res.ok, 'G4a 完整链路（guard→hasAgreed→机审）发布成功');
  eq(res.data.status, 'online', 'G4b service 层产物同样直接上架 online');

  res = await daziService.list({});
  ok(res && res.ok && res.data.list.length > 0, 'G5a service.list 默认可见（' + COMM + ' 有帖可见）');
  const allIds = idsOf(res.data.list);
  res = await daziService.list({ community_id: 'C999' });
  ok(res && res.ok && idsOf(res.data.list).join(',') === allIds.join(','),
    'G5b 显式传 C999 不再产生小区隔离（与不带小区结果一致）');
}

/* ==================== H. cloud 沙箱：双侧对称断言 ==================== */

async function testCloud() {
  group('H. cloud 沙箱：dazi 8 action 对称断言（OPENID 身份）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OA = 'openid-U1001';
  const OB = 'openid-U2001';
  const OC = 'openid-U9001';

  sb.seed('users', [
    { _id: 'U1001', user_id: 'U1001', nickName: '邻居小王', avatar: '', phone: '13800138000', phone_mask: '138****8000', community_id: COMM, comms: [COMM], coins: 20, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OA, create_time: T0, update_time: T0 },
    { _id: 'U2001', user_id: 'U2001', nickName: '楼下老张', avatar: '', phone: '13900139001', phone_mask: '139****9001', community_id: COMM, comms: [COMM], coins: 5, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OB, create_time: T0, update_time: T0 },
    { _id: 'U9001', user_id: 'U9001', nickName: '物业管理员', avatar: '', phone: '13200132001', phone_mask: '132****32001', community_id: COMM, comms: [COMM], coins: 0, role: 'property_admin', agree_disclaimer: 0, _openid: OC, create_time: T0, update_time: T0 }
  ]);
  sb.seed('configs', [
    { _id: 'CF1', config_key: 'module_switch', config_value: '1', remark: '', create_time: T0, update_time: T0 }
  ]);

  /** 与云数据库 dazi_posts 集合行结构对齐（docs/cloud-collections.md §dazi_posts） */
  function dz(id, patch) {
    return Object.assign({
      _id: id, user_id: 'U2001', nickName: '楼下老张', avatar: '',
      title: '种子帖' + id, cat: '学习备考', description: '描述', images: [],
      top: 0, official: 0, status: 'online', audit_status: 'pass', reject_reason: '',
      comms: [COMM], view_count: 0, comment_count: 0, create_time: T0 - 1000, update_time: T0
    }, patch);
  }
  sb.seed('dazi_posts', [
    dz('Z1', { top: 1, official: 1, view_count: 10, comment_count: 2, create_time: T0 - 2000 }),
    dz('Z2', { cat: '运动健身', view_count: 5, create_time: T0 - 1000 })
  ]);
  sb.seed('dazi_comments', [
    { _id: 'K1', post_id: 'Z1', user_id: 'U1001', nickName: '邻居小王', avatar: '', content: '请问周末的局还缺人吗？', status: 'online', create_time: T0 - 1500, update_time: T0 - 1500 },
    { _id: 'K2', post_id: 'Z1', user_id: 'U2001', nickName: '楼下老张', avatar: '', content: '缺两位，来就行！', status: 'online', create_time: T0 - 800, update_time: T0 - 800 }
  ]);

  const daziFn = sb.load('dazi');
  sb.as(OA);

  let res = await daziFn({ action: 'dazi.list', query: {} });
  ok(res && res.ok, 'H1a cloud list 成功');
  eq(idsOf(res.data.list), ['Z1', 'Z2'], 'H1b 置顶优先：Z1(top=1, 更早) 恒在 Z2 前（top 压过时间倒序）');

  res = await daziFn({ action: 'dazi.list', query: { cat: '运动健身' } });
  eq(idsOf(res.data.list), ['Z2'], 'H2a cat 精确匹配只出 Z2');
  res = await daziFn({ action: 'dazi.list', query: { cat: '拼车出行' } });
  ok(res && res.ok && res.data.list.length === 0, 'H2b 无种子分类空列表（与 mock B5 对称）');

  res = await daziFn({ action: 'dazi.list', query: { community_id: 'C999' } });
  eq(idsOf(res.data.list), ['Z1', 'Z2'], 'H3 不再按小区隔离（与 mock B6a 对称）');

  res = await daziFn({ action: 'dazi.detail', id: 'Z1' });
  ok(res && res.ok && res.data.view_count === 11, 'H4a 详情浏览数 10 → 11');
  eq((sb.one('dazi_posts', 'Z1') || {}).view_count, 11, 'H4b db.command.inc 持久化落库');

  res = await daziFn({
    action: 'dazi.create',
    payload: { title: '云侧自习室拼桌', cat: '学习备考', description: '每周二四晚，安静学习互不打扰。' }
  });
  ok(res && res.ok, 'H5a 云侧发布成功');
  eq(res.data.status, 'online', 'H5b 机审通过直接上架 online（与 mock C7c 对称）');
  const myPost = res.data.id;
  const myRow = sb.one('dazi_posts', myPost) || {};
  eq(myRow._openid, OA, 'H5c 身份一律 OPENID 落档（伪造 userId 无效）');

  res = await daziFn({
    action: 'dazi.create',
    payload: { title: '转发高仿假货', cat: '其他', description: '看正文' }
  });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'H6a 云侧机审命中 → RISK_BLOCKED（throw biz 包装）');
  const rejRows = sb.dump('dazi_posts').filter(function (p) { return p.title === '转发高仿假货'; });
  ok(rejRows.length === 1 && rejRows[0].status === 'rejected', 'H6b rejected 落库留证（与 mock C6b 对称）');
  const myRejected = rejRows[0]._id;

  sb.as('');
  res = await daziFn({
    action: 'dazi.create',
    payload: { title: '未登录发布', cat: '其他', description: 'x' }
  });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'H7 无 OPENID → NOT_LOGIN（与 mock C1 对称）');

  sb.as(OA);
  res = await daziFn({
    action: 'dazi.create',
    payload: { title: 't', cat: '不存在的分类', description: 'd' }
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'H8 非法分类 PARAM_INVALID（与 mock C2 对称）');

  sb.patchRow('configs', 'CF1', { config_value: '0' });
  res = await daziFn({
    action: 'dazi.create',
    payload: { title: '开关关闭期', cat: '宠物', description: 'd' }
  });
  ok(res && !res.ok && res.code === C.MODULE_CLOSED, 'H9a 模块开关关闭 MODULE_CLOSED（与 mock C10b 对称）');
  sb.patchRow('configs', 'CF1', { config_value: '1' });
  res = await daziFn({
    action: 'dazi.create',
    payload: { title: '开关恢复后的帖', cat: '宠物', description: 'd' }
  });
  ok(res && res.ok, 'H9b 开关恢复后发布正常');

  /* H10：非上架态帖的可见边界 —— 用 H6a 机审命中留档的 rejected 行覆盖
     （机审通过的帖子已直接 online，对所有登录用户可见，见 H10d） */
  sb.as(OB);
  res = await daziFn({ action: 'dazi.detail', id: myRejected });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'H10a 他人对 rejected 帖 NOT_FOUND（与 mock D6a 对称）');
  sb.as(OA);
  res = await daziFn({ action: 'dazi.detail', id: myRejected });
  ok(res && res.ok, 'H10b 本人 rejected 帖可见');
  sb.as(OC);
  res = await daziFn({ action: 'dazi.detail', id: myRejected });
  ok(res && res.ok, 'H10c 管理员 rejected 帖可见（后台处置台依赖）');

  sb.as(OB);
  res = await daziFn({ action: 'dazi.detail', id: myPost });
  ok(res && res.ok && res.data.status === 'online', 'H10d 机审通过已上架的帖子对他人可见');

  sb.as(OA);
  res = await daziFn({ action: 'dazi.comment', payload: { post_id: 'Z1', content: '带我一个！' } });
  ok(res && res.ok && res.data.status === 'online', 'H11a 云侧评论成功直接 online');
  eq((sb.one('dazi_posts', 'Z1') || {}).comment_count, 3, 'H11b 评论计数 2 → 3（db.command.inc 持久化）');
  const myCmt = res.data.id;

  res = await daziFn({ action: 'dazi.comment', payload: { post_id: 'Z1', content: '免费领取装备大礼包' } });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'H12a 评论机审命中 FORBIDDEN_WORDS → RISK_BLOCKED（IM 规则词不在此列，评论与 IM 拦截面不同）');
  eq(sb.dump('dazi_comments').length, 3, 'H12b 命中不落库（评论数仍 3 条）');

  sb.as(OB);
  res = await daziFn({ action: 'dazi.removeComment', id: myCmt });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H13a 删他人评论 NO_PERMISSION（与 mock E6a 对称）');
  eq((sb.one('dazi_posts', 'Z1') || {}).comment_count, 3, 'H13b 计数不变');

  sb.as(OA);
  res = await daziFn({ action: 'dazi.removeComment', id: myCmt });
  ok(res && res.ok, 'H13c 删自己的评论成功');
  eq((sb.one('dazi_posts', 'Z1') || {}).comment_count, 2, 'H13d 计数 3 → 2（与 mock E7b 对称）');

  res = await daziFn({ action: 'dazi.comments', query: { post_id: 'Z1' } });
  eq(idsOf(res.data.list), ['K1', 'K2'], 'H14 评论时间正序（与 mock E1b 对称）');

  sb.as(OA); // OA 不是 Z1 主人
  res = await daziFn({ action: 'dazi.remove', id: 'Z1' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H15a 删他人帖 NO_PERMISSION（与 mock F2 对称）');

  sb.as(OC); // 管理员删他人帖，连带删 K1/K2
  res = await daziFn({ action: 'dazi.remove', id: 'Z1' });
  ok(res && res.ok && res.data.removed_comments === 2, 'H15b 管理员删帖连带删 2 条评论');
  eq(sb.dump('dazi_comments', { post_id: 'Z1' }).length, 0, 'H15c 帖下评论清空');

  sb.as(OA);
  res = await daziFn({ action: 'dazi.listMine', query: {} });
  ok(res && res.ok && idsOf(res.data.list).indexOf(myPost) > -1, 'H16 listMine 含自发帖（与 mock C9a 对称）');
  ok(idsOf(res.data.list).indexOf(myRejected) > -1, 'H16b listMine 全状态：含机审命中留档的 rejected 帖');
}

/* ==================== main ==================== */

async function main() {
  out('===== P5 找搭子（图文帖 + 评论）冒烟 =====');
  try {
    await testEnums();
    await testMockList();
    const myPostId = await testMockCreate();
    await testMockDetail(myPostId);
    await testMockComments(myPostId);
    await testMockRemove();
    await testService();
    await testCloud();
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
