/**
 * P8「周边信息 + 报错 +5 柚币」链路断言（dev-plan-v2 §3 P8 / p8-me-plan 核对清单）
 *
 * P8 核心资产：publish-nearby 7 类投稿表单（NEARBY_TYPES 白名单 → NEARBY_TO_CAT
 * 映射出 news.cat，附带 hours/fee/tel/images 四字段，仅传 cat 旧链路兼容）、
 * review 人工处置队列（news.listPendingAudit 升序 / news.audit { pass, remark }，
 * 发布链路已改机审直发不再产生 pending 行，队列仅承载存量行复核与下架，
 * 通过 → published，near_info 奖励 ref_id='news_'+id 幂等，已由 submit 领走则不重发）、
 * 报错与举报统一工单（REPORT_TARGET_TYPES 7 类，news/feed/dazi 三类入口回读目标，
 * handle 第六档 valid 核实有效：不处置被举报方，只奖励报错人 coin_report_reward，
 * ref_id='report_'+工单id 幂等）。
 * 断言分组：
 *   A 枚举配置：NEARBY_TYPES 7 类 / NEARBY_TO_CAT 全映射 / REPORT_TYPES 首位
 *     「信息不准确」/ REPORT_TARGET_TYPES 7 类 / DEFAULT_CONFIG 21 条含双 coin 配置 /
 *     LIMITS 周边四限 / TRACK_EVENTS 含 report；
 *   B mock 投稿链：未登录拦截 / 非法 info_type / 公共卫生间→公厕映射落库 /
 *     机审通过直发 published + 当场发 near_info +5 / 学校→街道 / 四字段边界拦截 /
 *     仅 cat 旧链路兼容 / 直发行立即进公开列表 / verified=0 经 service guard 拦截；
 *   C mock 人工处置链：service 快检越权 / 存量 pending 队列 create_time 升序 /
 *     NOT_FOUND·STATE_INVALID / 驳回 remark 必填与超长 / 驳回落库 /
 *     通过 +5（coins + coin_logs + rewarded）/ 状态守卫 / ref_id 幂等 /
 *     service 门面 / 配置驱动 +10；
 *   D mock 报错链：news/feed/dazi 三类回读（feed 截 30 字）/ NOT_FOUND /
 *     非法类型与非法处置档 / handle valid +5 幂等（side_effects 留痕 +
 *     不处置被举报方）/ 已处理工单 STATE_INVALID；
 *   E cloud 沙箱：news.submit 先审后发（pending → 人工核实 → published）与 newsAudit 处置对称（info_type
 *     白名单与映射 / needAdmin 越权 / 存量队列升序 / 驳回回环 / 通过 lib.grant
 *     转 coin 云函数 ref_id 承载幂等 / 审计留痕）；
 *   F cloud 沙箱：report.create/handle 对称（服务端回读不采信伪造 target_user_id /
 *     target_type 白名单 / needAdmin 越权 / valid 奖励报错人互调 /
 *     被举报内容零处置 / 幂等键稳定）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-p8.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-p7.js 同款） ---------------- */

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
const newsService = require(path.join(ROOT, 'services', 'news.service'));
const sandboxFactory = require('./cloud-sandbox');

const C = errcode.CODE;
const T = db.TABLE;
const U1001_PHONE = '13800138000'; // 种子 U1001 邻里小王
const U2003_PHONE = '13600136003'; // 种子 U2003 数码爱好者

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

/* ==================== A. 枚举与配置（config 事实源） ==================== */

async function testEnums() {
  group('A. 枚举与配置：NEARBY_TYPES / NEARBY_TO_CAT / REPORT_TYPES / 双 coin 配置');

  eq(config.NEARBY_TYPES, ['商家', '停车场', '公共卫生间', '加油站', '学校', '医疗', '其他'],
    'A1 NEARBY_TYPES 7 类逐字（publish-nearby 表单分类，原型 publishNearby）');
  eq(config.NEARBY_TO_CAT, {
    '商家': '商家', '停车场': '停车场', '公共卫生间': '公厕', '加油站': '加油站',
    '学校': '街道', '医疗': '街道', '其他': '街道'
  }, 'A2 NEARBY_TO_CAT 全映射逐字（公共卫生间→公厕，学校/医疗/其他→街道）');
  eq(config.REPORT_TYPES[0], '信息不准确', 'A3a REPORT_TYPES 首位「信息不准确」（P8 周边纠错向）');
  eq(config.REPORT_TYPES.length, 8, 'A3b REPORT_TYPES 共 8 项');
  eq(config.REPORT_TARGET_TYPES, ['goods', 'want', 'user', 'message', 'news', 'feed', 'dazi'],
    'A4 REPORT_TARGET_TYPES 7 类逐字（P8 报错四类入口 + 既有锁定值）');
  eq(config.DEFAULT_CONFIG.length, 18, 'A5a DEFAULT_CONFIG 共 18 条（旧 coin_*_reward 三键已并入 COIN_RULES 规则引擎）');
  ok((config.COIN_RULES || []).some(function (r) {
    return r.key === 'near_info' && r.delta === 5 && r.type === 'earn' && r.enabled === false;
  }), 'A5b COIN_RULES 含 near_info=5 但暂时关闭（提审期只留登录 +1）');
  ok((config.COIN_RULES || []).every(function (r) { return r.key !== 'report'; }),
    'A5c 报错核实无独立规则键（复用 near_info：贡献加分语义合一）');
  eq([config.LIMITS.NEARBY_IMAGES_MAX, config.LIMITS.NEARBY_HOURS_MAX,
    config.LIMITS.NEARBY_FEE_MAX, config.LIMITS.NEARBY_TEL_MAX], [6, 30, 30, 20],
    'A6 LIMITS 周边四限（照片 6 / 时间 30 字 / 费用 30 字 / 电话 20 字）');
  ok(config.TRACK_EVENTS.indexOf('report') > -1,
    'A7 TRACK_EVENTS 含 report（P7 登记位，P8 report 页埋点复用）');
}

/* ==================== B. mock 投稿链：submit info_type 全分支 ==================== */

async function testMockSubmit() {
  group('B. mock 投稿链：白名单 / 映射落库 / 机审直发+发奖 / 四字段边界 / 旧链路兼容 / guard 拦截');

  /* 未登录拦截（needPublishable 取 store 登录态） */
  auth.persistUser(null);
  let res = await mockAdapters.news.submit({ info_type: '商家', title: 'x', content: 'y' });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'B1 未登录投稿 NOT_LOGIN');

  await loginMock(U2003_PHONE);

  /* info_type 白名单 */
  res = await mockAdapters.news.submit({
    info_type: '地铁站', title: '随便', content: '随便'
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B2 非法 info_type PARAM_INVALID（不在 7 类白名单）');

  /* 合法投稿：公共卫生间 → 公厕映射 + 四字段落库 */
  res = await mockAdapters.news.submit({
    info_type: '公共卫生间',
    title: '南门公共卫生间位置说明',
    content: '位于南门东侧约 100 米，靠近快递柜，全天可用。',
    address: '小区南门东侧',
    hours: '06:00-22:00',
    fee: '免费',
    tel: '0755-88886666',
    images: ['img-a.png', 'img-b.png']
  });
  ok(res && res.ok, 'B3a 公共卫生间投稿成功');
  const wcId = res.data.id;
  eq(res.data.cat, '公厕', 'B3b cat 映射为「公厕」（NEARBY_TO_CAT，公开列表按 NEWS_CATS 展示）');
  eq(res.data.info_type, '公共卫生间', 'B3c info_type 原样落库（my-nearby 展示）');
  eq([res.data.hours, res.data.fee, res.data.tel], ['06:00-22:00', '免费', '0755-88886666'],
    'B3d hours/fee/tel 三字段落库（audit 队列行展示）');
  eq(res.data.images, ['img-a.png', 'img-b.png'], 'B3e images 落库（首图将作资讯封面）');
  eq(res.data.status, 'pending', 'B3f 机审通过后落 pending 待人工核实（先审后发）');
  eq(res.data.audit_status, config.AUDIT_STATUS.PENDING, 'B3g audit_status=pending（待人工复核留痕）');
  eq(res.data.rewarded, false, 'B3h submit 不发周边信息奖励（发布类规则暂时关闭）');
  const submitLogs = db.filter(T.COIN_LOG, function (c) {
    return c.user_id === 'U2003' && c.ref_id === 'news_' + wcId;
  });
  eq(submitLogs.length, 0, 'B3i coin_logs 不产生周边奖励流水（规则关闭）');

  /* 学校 → 街道映射 */
  res = await mockAdapters.news.submit({
    info_type: '学校',
    title: '隔壁实验小学开放日',
    content: '本周六上午开放参观，可带孩子体验课堂。',
    address: '东门向北 200 米'
  });
  ok(res && res.ok && res.data.cat === '街道', 'B4 学校映射「街道」（公共服务综合归街道栏）');
  const schoolId = res.data.id;

  /* 四字段边界 */
  res = await mockAdapters.news.submit({
    info_type: '商家', title: 'x', content: 'y',
    hours: new Array(32).join('时')
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B5a hours 超 30 字 PARAM_INVALID');
  res = await mockAdapters.news.submit({
    info_type: '商家', title: 'x', content: 'y',
    fee: new Array(32).join('元')
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B5b fee 超 30 字 PARAM_INVALID');
  res = await mockAdapters.news.submit({
    info_type: '商家', title: 'x', content: 'y',
    tel: new Array(22).join('8')
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B5c tel 超 20 字 PARAM_INVALID');
  res = await mockAdapters.news.submit({
    info_type: '商家', title: 'x', content: 'y',
    images: ['1', '2', '3', '4', '5', '6', '7']
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'B5d images 超 6 张 PARAM_INVALID');

  /* 仅传 cat 的旧链路兼容（不进 info_type 分支） */
  res = await mockAdapters.news.submit({
    cat: '商家',
    title: '东门水果店今日特惠',
    content: '西瓜两元一斤，先到先得。'
  });
  ok(res && res.ok, 'B6a 仅 cat 旧链路投稿成功（种子与兼容调用方）');
  ok(res.data.info_type === undefined, 'B6b 旧行不带 info_type（my-nearby 走 cat_text 兜底）');
  eq(res.data.cat, '商家', 'B6c cat 直存不映射');
  eq(res.data.status, 'pending', 'B6d 旧链路同样先审后发 pending');
  const legacyId = res.data.id;

  /* 先审后发：未核实的投稿不进公开列表 */
  res = await mockAdapters.news.list({ cat: '公厕', page: 1, pageSize: 50 });
  ok(res && res.ok && !res.data.list.some(function (n) { return n.id === wcId; }),
    'B7 待核实投稿不进公开列表（管理员通过后才发布）');

  /* verified=0 新用户经 service 门面被 guard 拦截（publish-nearby 页真实链路） */
  const reg = await mockAdapters.user.loginByPhone({ phone: '13800000009', code: '123456' });
  auth.persistUser(reg.data.user);
  res = await newsService.submit({
    info_type: '商家', title: '未实名投稿', content: '内容'
  });
  ok(res && !res.ok && res.code === C.NO_PERMISSION,
    'B8a verified=0 经 newsService.submit 被 guard 拦 NO_PERMISSION（P2 既有实名闸）');
  auth.persistUser(null);
  return { wcId: wcId, schoolId: schoolId, legacyId: legacyId };
}

/* ==================== C. mock 审核链：队列 / audit / +5 幂等 ==================== */

async function testMockAudit(ids) {
  group('C. mock 人工处置链：越权快检 / 存量队列升序 / 驳回回环 / 通过 +5 幂等 / 配置驱动');

  const T0 = Date.now();

  /* service 快检：普通用户本地即拦 */
  await loginMock(U2003_PHONE);
  let res = await newsService.pendingAudit({});
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C1a 普通用户 service.pendingAudit NO_PERMISSION');
  res = await newsService.audit(ids.wcId, { pass: true });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C1b 普通用户 service.audit NO_PERMISSION');

  /* 存量 pending 行：机审直发后发布链路不再产生 pending，队列只承载历史/后台录入行。
     这里手工插入 4 条覆盖队列升序、驳回回环与复核发奖（NT9103/NT9104 归 U2003，
     以便 C4d 的 my-nearby 与 C6 的投稿人发奖断言）。create_time 取 T0 之后，
     不影响 C2b 对 NT9101/NT9102 的升序断言。 */
  db.insert(T.NEWS, {
    id: 'NT9101', cat: '商家', title: '升序种子甲', summary: '', content: '甲',
    source: '邻居提供', status: 'pending', user_id: 'U1001', nickName: '邻里小王',
    view_count: 0, comms: [], create_time: T0 - 900000, update_time: T0 - 900000
  }, 'NEWS');
  db.insert(T.NEWS, {
    id: 'NT9102', cat: '商家', title: '升序种子乙', summary: '', content: '乙',
    source: '邻居提供', status: 'pending', user_id: 'U1001', nickName: '邻里小王',
    view_count: 0, comms: [], create_time: T0 - 500000, update_time: T0 - 500000
  }, 'NEWS');
  db.insert(T.NEWS, {
    id: 'NT9103', cat: '街道', title: '存量待核实行（驳回回环用）', summary: '', content: '丙',
    source: '邻居提供', status: 'pending', user_id: 'U2003', nickName: '热心邻居',
    view_count: 0, comms: [], create_time: T0, update_time: T0
  }, 'NEWS');
  db.insert(T.NEWS, {
    id: 'NT9104', cat: '公厕', title: '存量待核实行（复核发奖用）', summary: '', content: '丁',
    source: '邻居提供', status: 'pending', user_id: 'U2003', nickName: '热心邻居',
    view_count: 0, comms: [], create_time: T0 + 1, update_time: T0 + 1
  }, 'NEWS');
  res = await mockAdapters.news.listPendingAudit({});
  ok(res && res.ok, 'C2a 待核实队列可读（adapters 直调数据面）');
  const q = res.data.list;
  ok(q.length >= 2 && q[0].id === 'NT9101' && q[1].id === 'NT9102',
    'C2b 队列 create_time 升序（先审提交早的，与 postAudit 同口径）');
  eq(q[0].status_text, '待人工复核', 'C2c 行带 status_text（audit 页状态徽章）');
  ok(q.some(function (n) { return n.id === ids.wcId; }),
    'C2d 投稿进入待审队列（先审后发，管理员核实后才发布）');

  /* audit 边界 */
  res = await mockAdapters.news.audit('NT9999', { pass: true });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'C3a 审核不存在的投稿 NOT_FOUND');
  res = await mockAdapters.news.audit('NT9103', { pass: false });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C3b 驳回缺 remark PARAM_INVALID');
  res = await mockAdapters.news.audit('NT9103', { pass: false, remark: new Array(202).join('驳回') });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C3c 驳回 remark 超 200 字 PARAM_INVALID');

  /* 驳回落库（用户 my-nearby 可见原因后修正重投） */
  res = await mockAdapters.news.audit('NT9103', { pass: false, remark: '营业信息与现场不符，请核实后重投' });
  ok(res && res.ok && res.data.status === 'rejected', 'C4a 驳回成功 status=rejected');
  eq(res.data.reject_reason, '营业信息与现场不符，请核实后重投', 'C4b 驳回原因留痕');
  eq(res.data.status_text, '未通过', 'C4c status_text=未通过');
  res = await mockAdapters.news.listMine({});
  ok(res && res.ok && res.data.list.some(function (n) {
    return n.id === 'NT9103' && n.status === 'rejected' && !!n.reject_reason;
  }), 'C4d 驳回后 my-nearby 可见行与原因（修正重投入口）');

  /* 提升管理员走 service 门面（audit 页真实链路） */
  await loginMock(U1001_PHONE);
  db.update(T.USER, 'U1001', { role: 'super_admin' });
  reapply('U1001');
  res = await newsService.pendingAudit({});
  ok(res && res.ok && res.data.list.some(function (n) { return n.id === 'NT9101'; }),
    'C5a 管理员经 service 门面读到待核实队列');

  /* 通过：行状态流转（near_info 暂时关闭，复核通过不再发币） */
  const u2003Before = Number(db.find(T.USER, 'U2003').coins) || 0;
  res = await mockAdapters.news.audit('NT9104', { pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'C6a 存量待核实行复核通过不发币 rewarded=false（near_info 暂时关闭）');
  eq(res.data.status, 'published', 'C6b 投稿行 published（公开列表曝光）');
  eq(res.data.reject_reason, '', 'C6c 通过清空 reject_reason');
  eq(Number(db.find(T.USER, 'U2003').coins) || 0, u2003Before,
    'C6d 投稿人 coins 不变（规则关闭）');
  const logs = db.filter(T.COIN_LOG, function (c) {
    return c.user_id === 'U2003' && c.ref_id === 'news_NT9104';
  });
  eq(logs.length, 0, 'C6e coin_logs 不产生周边奖励流水（规则关闭）');

  /* 状态守卫：已发布的存量行再审核 STATE_INVALID */
  res = await mockAdapters.news.audit('NT9104', { pass: true });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C7 已发布行再审核 STATE_INVALID');

  /* 投稿核实通过：先审后发闭环（near_info 暂时关闭，不发币） */
  res = await mockAdapters.news.audit(ids.wcId, { pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'C8a 投稿核实通过不发币 rewarded=false（规则关闭）');
  eq(res.data.status, 'published', 'C8b 投稿核实后发布 published');
  eq(Number(db.find(T.USER, 'U2003').coins) || 0, u2003Before, 'C8c 重放后 coins 仍不变');
  eq(db.filter(T.COIN_LOG, function (c) { return c.ref_id === 'news_' + ids.wcId; }).length, 0,
    'C8d 不产生周边奖励流水（规则关闭）');

  /* service 门面复核存量行 + 投稿发布后公开列表可见 */
  res = await newsService.audit('NT9101', { pass: true });
  ok(res && res.ok && res.data.status === 'published', 'C9a 管理员经 service.audit 复核通过存量待核实行');
  res = await newsService.list({ cat: '公厕', page: 1, pageSize: 50 });
  ok(res && res.ok && res.data.list.some(function (n) { return n.id === ids.wcId; }),
    'C9b 通过后公开列表可见（cat=公厕 tab）');
  res = await newsService.audit(ids.legacyId, { pass: true });
  ok(res && res.ok && res.data.status === 'published', 'C9c 旧链路行经核实后发布');
  res = await newsService.list({ cat: '商家', page: 1, pageSize: 50 });
  ok(res && res.ok && res.data.list.some(function (n) { return n.id === ids.legacyId; }),
    'C9d 旧链路行在商家 tab 可见');

  /* 获取锁：coin_rules 覆盖 near_info=10 也不再生效（当前仅每日登录 +1 可发放） */
  const ruleRow = db.insert(T.COIN_RULE, { key: 'near_info', name: '提供周边信息', delta: 10, dailyLimit: 0, once: false, enabled: true });
  const u1001Before = Number(db.find(T.USER, 'U1001').coins) || 0;
  res = await mockAdapters.news.audit('NT9102', { pass: true });
  ok(res && res.ok && res.data.rewarded === false, 'C10a 获取锁下 coin_rules 覆盖 10 不发奖');
  eq(Number(db.find(T.USER, 'U1001').coins), u1001Before, 'C10b coins 不变（仅每日登录 +1）');
  db.remove(T.COIN_RULE, ruleRow.id);
}

/* ==================== D. mock 报错链：create 回读 / handle valid +5 幂等 ==================== */

async function testMockReport(ids) {
  group('D. mock 报错链：三类回读 / NOT_FOUND / valid +5 幂等 / 不处置被举报方');

  const T0 = Date.now();
  const LONG_CONTENT = '今早小区西门新开一家早餐铺子卖包子豆浆油条营业到中午排队人多推荐邻居们去尝尝价格实惠味道不错';

  /* 报错目标：他人发布的资讯 / 动态 / 搭子帖 */
  db.insert(T.NEWS, {
    id: 'NT9201', cat: '公厕', title: '北门公厕改造完成', summary: '', content: '已重新开放。',
    source: '邻居提供', status: 'published', user_id: 'U1001', nickName: '邻里小王',
    view_count: 0, comms: [], create_time: T0 - 1000, update_time: T0 - 1000
  }, 'NEWS');
  db.insert(T.FEED, {
    id: 'FD9001', user_id: 'U1001', nickName: '邻里小王', content: LONG_CONTENT,
    images: [], cat: '美食', status: 'published', create_time: T0 - 1000, update_time: T0 - 1000
  }, 'FD');
  db.insert(T.DAZI_POST, {
    id: 'DZ9001', user_id: 'U1001', nickName: '邻里小王', title: '周末羽毛球搭子招募',
    cat: '运动健身', status: 'published', create_time: T0 - 1000, update_time: T0 - 1000
  }, 'DZ');

  /* create 三类回读（服务端回读目标行，不建立在客户端口述上） */
  let res = await mockAdapters.report.create({
    reporter_id: 'U2003', target_type: 'news', target_id: 'NT9201',
    type: '信息不准确', description: '开放时间标注有误，实际 8 点才开门'
  });
  ok(res && res.ok, 'D1a 资讯报错提交成功（report 页 target_type=news）');
  eq([res.data.target_title, res.data.target_user_id], ['北门公厕改造完成', 'U1001'],
    'D1b 回读 target_title 与 target_user_id（被举报方为资讯作者）');
  eq(res.data.status, config.REPORT_STATUS.PENDING, 'D1c 落 pending 工单');
  const rpId = res.data.id;

  res = await mockAdapters.report.create({
    reporter_id: 'U2003', target_type: 'feed', target_id: 'FD9001',
    type: '信息不准确', description: '店铺已搬走'
  });
  ok(res && res.ok && res.data.target_title === LONG_CONTENT.slice(0, 30),
    'D2 动态报错 target_title 取 content 截 30 字（feed 无标题字段）');

  res = await mockAdapters.report.create({
    reporter_id: 'U2003', target_type: 'dazi', target_id: 'DZ9001',
    type: '广告刷屏', description: '多次重复发布同内容'
  });
  ok(res && res.ok && res.data.target_title === '周末羽毛球搭子招募',
    'D3 搭子报错回读帖子标题');

  /* create 边界 */
  res = await mockAdapters.report.create({
    reporter_id: 'U2003', target_type: 'news', target_id: 'NT9999',
    type: '信息不准确', description: '内容'
  });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D4 举报对象不存在 NOT_FOUND');
  res = await mockAdapters.report.create({
    reporter_id: 'U2003', target_type: 'news', target_id: 'NT9201',
    type: '不存在的类型', description: '内容'
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D5 非法举报类型 PARAM_INVALID');

  /* handle 边界 */
  res = await mockAdapters.report.handle({ report_id: rpId, handle_result: '下架内容' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'D6 非法处置档 PARAM_INVALID（六档白名单）');

  /* handle valid：不处置被举报方（near_info 暂时关闭，不再奖励报错人） */
  const u2003Before = Number(db.find(T.USER, 'U2003').coins) || 0;
  res = await mockAdapters.report.handle({
    report_id: rpId, handle_result: 'valid', handler_id: 'U1001'
  });
  ok(res && res.ok && res.data.status === config.REPORT_STATUS.HANDLED, 'D7a valid 处置后工单已处理');
  eq(res.data.handle_result, 'valid', 'D7b handle_result=valid');
  eq(res.data.result_text, '核实有效', 'D7c result_text=核实有效（audit 页六档文案）');
  ok(String(res.data.side_effects).indexOf('已奖励报错人') === -1,
    'D7d side_effects 不再留痕奖励文案（规则关闭）');
  eq(Number(db.find(T.USER, 'U2003').coins) || 0, u2003Before, 'D7e 报错人 coins 不变（规则关闭）');
  const logs = db.filter(T.COIN_LOG, function (c) {
    return c.user_id === 'U2003' && c.ref_id === 'report_' + rpId;
  });
  eq(logs.length, 0, 'D7f 不产生报错奖励流水（规则关闭）');
  eq(db.find(T.NEWS, 'NT9201').status, 'published',
    'D7h 被举报资讯零处置（valid 只核实，不下架不封禁）');

  /* 已处理工单二连击 */
  res = await mockAdapters.report.handle({ report_id: rpId, handle_result: 'valid' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'D8 已处理工单再处置 STATE_INVALID');

  /* 幂等：状态回拨后重放，ref_id 查重兜底 */
  db.update(T.REPORT, rpId, { status: config.REPORT_STATUS.PENDING });
  res = await mockAdapters.report.handle({ report_id: rpId, handle_result: 'valid' });
  ok(res && res.ok, 'D9a 状态回拨后重放成功（防御分支）');
  eq(Number(db.find(T.USER, 'U2003').coins) || 0, u2003Before, 'D9b 重放后报错人 coins 仍不变');
  eq(db.filter(T.COIN_LOG, function (c) { return c.ref_id === 'report_' + rpId; }).length, 0,
    'D9c 不产生报错奖励流水（规则关闭）');
}

/* ==================== E. cloud 沙箱：news.submit + newsAudit 对称 ==================== */

async function testCloudNews() {
  group('E. cloud 沙箱：投稿 + 核实双 action 对称（白名单映射 / needAdmin / 升序 / reward 幂等载体）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OA = 'openid-PU8';
  const OS = 'openid-PS8';
  const OC = 'openid-PC8';

  sb.seed('users', [
    { _id: 'PU8', user_id: 'PU8', nickName: '投稿邻居', avatar: '', phone: '13800000021', phone_mask: '138****0021', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OA, create_time: T0, update_time: T0 },
    { _id: 'PS8', user_id: 'PS8', nickName: '核实管理员', avatar: '', phone: '13900000021', phone_mask: '139****0021', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'super_admin', agree_disclaimer: 1, agree_time: T0, _openid: OS, create_time: T0, update_time: T0 },
    { _id: 'PC8', user_id: 'PC8', nickName: '围观邻居', avatar: '', phone: '13700000021', phone_mask: '137****0021', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OC, create_time: T0, update_time: T0 }
  ]);
  sb.seed('configs', [
    { _id: 'CFM', config_key: 'module_switch', config_value: '1', remark: '模块总开关', create_time: T0, update_time: T0 }
  ]);
  sb.seed('news', [
    { _id: 'NTA', id: 'NTA', cat: '商家', title: '早投的种子行', summary: '', content: '甲', source: '邻居提供', status: 'pending', user_id: 'PU8', nickName: '投稿邻居', view_count: 0, comms: [], _openid: OA, create_time: T0 - 900000, update_time: T0 - 900000 },
    { _id: 'NTB', id: 'NTB', cat: '商家', title: '晚投的种子行', summary: '', content: '乙', source: '邻居提供', status: 'pending', user_id: 'PU8', nickName: '投稿邻居', view_count: 0, comms: [], _openid: OA, create_time: T0 - 500000, update_time: T0 - 500000 }
  ]);

  const newsFn = sb.load('news');
  const reviewFn = sb.load('review');

  /* 云侧投稿：info_type 白名单与映射（与 mock B2/B3 对称） */
  sb.as(OA);
  let res = await newsFn({
    action: 'news.submit',
    payload: {
      info_type: '地铁站', title: '随便', content: '随便'
    }
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E1 云侧非法 info_type PARAM_INVALID（与 mock B2 对称）');

  const callBeforeSubmit = sb.callLog.length;
  const pu8CoinsBefore = Number((sb.one('users', 'PU8') || {}).coins) || 0;
  res = await newsFn({
    action: 'news.submit',
    payload: {
      info_type: '公共卫生间',
      title: '南门公共卫生间位置说明',
      content: '位于南门东侧约 100 米，靠近快递柜。',
      address: '小区南门东侧',
      hours: '06:00-22:00', fee: '免费', tel: '0755-88886666',
      images: ['img-a.png']
    }
  });
  ok(res && res.ok, 'E2a 云侧公共卫生间投稿成功');
  const subId = res.data.id;
  eq(res.data.cat, '公厕', 'E2b cat 映射「公厕」（与 mock B3b 对称）');
  eq(res.data.status, 'pending', 'E2c 机审通过后落 pending（先审后发，与 mock B3f 对称）');
  eq(res.data.info_type, '公共卫生间', 'E2d info_type 落库');
  eq(res.data.rewarded, false, 'E2e submit 不发周边奖励 rewarded=false（near_info 暂时关闭，与 mock B3h 对称）');
  eq(sb.callLog.length - callBeforeSubmit, 0, 'E2f 投稿不再互调 coin（人工核实通过时才发奖）');
  eq(Number((sb.one('users', 'PU8') || {}).coins) || 0, pu8CoinsBefore, 'E2i 投稿人 coins 未增加（与 mock B3 对称）');

  res = await newsFn({
    action: 'news.submit',
    payload: { info_type: '商家', title: 'x', content: 'y', hours: new Array(32).join('时') }
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E3 云侧 hours 超长 PARAM_INVALID（与 mock B5a 对称）');

  /* needAdmin 越权 */
  sb.as(OC);
  res = await reviewFn({ action: 'news.listPendingAudit', query: {} });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'E4 普通用户读核实队列 NO_PERMISSION（needAdmin）');
  res = await reviewFn({ action: 'news.audit', id: 'NTA', payload: { pass: true } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'E5 普通用户核实投稿 NO_PERMISSION（needAdmin）');

  /* 管理员队列：升序 + status_text */
  sb.as(OS);
  res = await reviewFn({ action: 'news.listPendingAudit', query: {} });
  ok(res && res.ok, 'E6a 管理员核实队列可读');
  const q = res.data.list;
  eq([q[0].id, q[1].id], ['NTA', 'NTB'],
    'E6b 存量队列 create_time 升序（种子甲/乙，与 mock C2b 对称）');
  eq(q[0].status_text, '待人工复核', 'E6c 行带 status_text');
  ok(q.some(function (n) { return n.id === subId; }),
    'E6d 云侧投稿进入待审队列（与 mock C2d 对称）');

  /* audit 边界（与 mock C3/C4 对称） */
  res = await reviewFn({ action: 'news.audit', id: 'NTX99', payload: { pass: true } });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'E7a 审核不存在投稿 NOT_FOUND');
  res = await reviewFn({ action: 'news.audit', id: 'NTB', payload: { pass: false } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E7b 驳回缺 remark PARAM_INVALID');
  res = await reviewFn({ action: 'news.audit', id: 'NTB', payload: { pass: false, remark: '信息与现场不符，请核实后重投' } });
  ok(res && res.ok && res.data.status === 'rejected', 'E7c 云侧驳回成功 rejected');
  eq(res.data.reject_reason, '信息与现场不符，请核实后重投', 'E7d 驳回原因留痕');
  eq(res.data.status_text, '未通过', 'E7e status_text=未通过');
  const rejAudit = sb.dump('operation_logs').filter(function (l) { return l.action === 'news.audit'; });
  eq(rejAudit.length, 1, 'E7f 驳回写审计 news.audit（operation_logs）');
  res = await reviewFn({ action: 'news.audit', id: 'NTB', payload: { pass: true } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'E7g 已驳回行再审核 STATE_INVALID（状态守卫）');

  /* 通过：规则关闭下只流转状态，不互调 coin */
  const callBefore = sb.callLog.length;
  const pu8Before = Number((sb.one('users', 'PU8') || {}).coins) || 0;
  res = await reviewFn({ action: 'news.audit', id: 'NTA', payload: { pass: true } });
  ok(res && res.ok && res.data.rewarded === false, 'E8a 核实通过不发币 rewarded=false（near_info 暂时关闭）');
  eq(res.data.status, 'published', 'E8b 投稿行 published');
  eq(sb.callLog.length - callBefore, 1, 'E8c 仍互调一次 coin（规则开关由 coin 侧裁决）');
  const e8Call = sb.callLog[sb.callLog.length - 1];
  eq([e8Call.name, e8Call.data.action, e8Call.data.rule], ['coin', 'coin.grant', 'near_info'],
    'E8d 互调 coin.grant（rule=near_info，delta 由 coin 侧读规则）');
  eq(Number((sb.one('users', 'PU8') || {}).coins) || 0, pu8Before, 'E8f2 投稿人 coins 不变');
  eq(sb.one('news', 'NTA').status, 'published', 'E8f 行状态持久化 published');
  const passAudit = sb.dump('operation_logs').filter(function (l) { return l.action === 'news.audit'; });
  eq(passAudit.length, 2, 'E8g 通过写审计（驳回 1 + 通过 1）');

  /* 幂等载体：状态回拨重放仍成功且不记账 */
  sb.patchRow('news', 'NTA', { status: 'pending' });
  res = await reviewFn({ action: 'news.audit', id: 'NTA', payload: { pass: true } });
  ok(res && res.ok, 'E9a 异常态重放核实仍成功（防御分支）');
  eq(sb.callLog.length - callBefore, 2, 'E9b 重放再互调一次 coin（幂等由 coin 侧 ref_id 查重）');
  eq(sb.callLog[sb.callLog.length - 1].data.ref_id, 'news_NTA', 'E9c 两次互调 ref_id 相同（幂等键稳定）');
  eq(sb.one('news', 'NTA').status, 'published', 'E9d 重放后状态归位 published');

  /* 先审后发闭环：E2 投稿落在 pending，后台人工核实通过后才发布 */
  res = await reviewFn({ action: 'news.audit', id: subId, payload: { pass: true } });
  ok(res && res.ok && res.data.status === 'published',
    'E10 待审投稿经人工核实后发布（先审后发闭环）');
  eq(sb.one('news', subId).status, 'published', 'E10b 投稿行持久化 published（与 mock C8/B7 对称）');
}

/* ==================== F. cloud 沙箱：report.create / report.handle 对称 ==================== */

async function testCloudReport() {
  group('F. cloud 沙箱：报错工单对称（服务端回读 / 白名单 / needAdmin / valid 奖励互调 / 幂等键）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OR = 'openid-RP8';
  const OS = 'openid-RS8';
  const OT = 'openid-RT8';
  const LONG_CONTENT = '今早小区西门新开一家早餐铺子卖包子豆浆油条营业到中午排队人多推荐邻居们去尝尝价格实惠味道不错';

  sb.seed('users', [
    { _id: 'RP8', user_id: 'RP8', nickName: '热心报错人', avatar: '', phone: '13800000031', phone_mask: '138****0031', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OR, create_time: T0, update_time: T0 },
    { _id: 'RS8', user_id: 'RS8', nickName: '工单管理员', avatar: '', phone: '13900000031', phone_mask: '139****0031', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'super_admin', agree_disclaimer: 1, agree_time: T0, _openid: OS, create_time: T0, update_time: T0 },
    { _id: 'RT8', user_id: 'RT8', nickName: '被举报作者', avatar: '', phone: '13700000031', phone_mask: '137****0031', community_id: 'C001', comms: ['C001'], verified: 1, coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OT, create_time: T0, update_time: T0 }
  ]);
  sb.seed('configs', [
    { _id: 'CFM2', config_key: 'module_switch', config_value: '1', remark: '模块总开关', create_time: T0, update_time: T0 }
  ]);
  sb.seed('news', [
    { _id: 'NTN', id: 'NTN', cat: '公厕', title: '北门公厕开放时间公示', summary: '', content: '内容', source: '邻居提供', status: 'published', user_id: 'RT8', nickName: '被举报作者', view_count: 3, comms: [], _openid: OT, create_time: T0 - 3600000, update_time: T0 - 3600000 }
  ]);
  sb.seed('feeds', [
    { _id: 'FDN', id: 'FDN', user_id: 'RT8', nickName: '被举报作者', content: LONG_CONTENT, images: [], cat: '美食', status: 'published', _openid: OT, create_time: T0 - 3600000, update_time: T0 - 3600000 }
  ]);
  sb.seed('dazi_posts', [
    { _id: 'DZN', id: 'DZN', user_id: 'RT8', nickName: '被举报作者', title: '广场舞搭子招募', cat: '运动健身', status: 'published', _openid: OT, create_time: T0 - 3600000, update_time: T0 - 3600000 }
  ]);

  const reviewFn = sb.load('review');

  /* create：服务端回读，伪造 target_user_id 被忽略（云侧与 mock 的刻意差异点 2） */
  sb.as(OR);
  let res = await reviewFn({
    action: 'report.create',
    payload: {
      target_type: 'news', target_id: 'NTN', type: '信息不准确',
      description: '开放时间标注有误，实际 8 点才开门',
      target_user_id: 'RP8'
    }
  });
  ok(res && res.ok, 'F1a 云侧资讯报错提交成功（report 页链路）');
  eq(res.data.target_title, '北门公厕开放时间公示', 'F1b 回读目标标题');
  eq(res.data.target_user_id, 'RT8', 'F1c 服务端回读被举报方，伪造 payload.target_user_id 被忽略');
  eq(res.data.status, 'pending', 'F1d 落 pending 工单');
  const rpId = res.data.id;

  res = await reviewFn({
    action: 'report.create',
    payload: { target_type: 'feed', target_id: 'FDN', type: '信息不准确', description: '店铺已搬走' }
  });
  ok(res && res.ok && res.data.target_title === LONG_CONTENT.slice(0, 30),
    'F2 动态报错 target_title 取 content 截 30 字（与 mock D2 对称）');

  res = await reviewFn({
    action: 'report.create',
    payload: { target_type: 'dazi', target_id: 'DZN', type: '广告刷屏', description: '重复发布' }
  });
  ok(res && res.ok && res.data.target_title === '广场舞搭子招募',
    'F3 搭子报错回读标题（与 mock D3 对称）');

  res = await reviewFn({
    action: 'report.create',
    payload: { target_type: 'news', target_id: 'NTNX', type: '信息不准确', description: '内容' }
  });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'F4 举报对象不存在 NOT_FOUND（与 mock D4 对称）');

  res = await reviewFn({
    action: 'report.create',
    payload: { target_type: 'video', target_id: 'NTN', type: '信息不准确', description: '内容' }
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'F5 target_type 白名单外 PARAM_INVALID（云侧独有守卫）');

  /* handle：needAdmin 越权 + 非法档 */
  res = await reviewFn({ action: 'report.handle', payload: { report_id: rpId, handle_result: 'valid' } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'F6 普通用户处置工单 NO_PERMISSION（needAdmin）');
  sb.as(OS);
  res = await reviewFn({ action: 'report.handle', payload: { report_id: rpId, handle_result: '删除内容' } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'F7 非法处置档 PARAM_INVALID（与 mock D6 对称）');

  /* handle valid：不处置被举报方（near_info 暂时关闭，不再互调 coin） */
  const callBefore = sb.callLog.length;
  const rp8Before = Number((sb.one('users', 'RP8') || {}).coins) || 0;
  res = await reviewFn({ action: 'report.handle', payload: { report_id: rpId, handle_result: 'valid' } });
  ok(res && res.ok && res.data.status === 'handled', 'F8a valid 处置后工单已处理');
  eq(res.data.handle_result, 'valid', 'F8b handle_result=valid');
  eq(res.data.result_text, '核实有效', 'F8c result_text=核实有效');
  ok(String(res.data.side_effects).indexOf('已奖励报错人') === -1, 'F8d side_effects 不再留痕奖励文案（规则关闭）');
  eq(sb.callLog.length - callBefore, 1, 'F8e 仍互调一次 coin（规则开关由 coin 侧裁决）');
  const f8Call = sb.callLog[sb.callLog.length - 1];
  eq([f8Call.data.rule, f8Call.data.ref_id, f8Call.data.openid], ['near_info', 'report_' + rpId, OR],
    'F8g 规则键 near_info（报错核实复用）+ 幂等键 report_'+rpId+' + openid=报错人（rp._openid）');
  eq(Number((sb.one('users', 'RP8') || {}).coins) || 0, rp8Before,
    'F8g2 报错人 coins 不变（规则关闭）');
  eq(sb.one('news', 'NTN').status, 'published',
    'F8h 被举报资讯零处置（valid 只核实，与 mock D7h 对称）');
  const handleAudit = sb.dump('operation_logs').filter(function (l) { return l.action === 'report.handle'; });
  eq(handleAudit.length, 1, 'F8i 处置写审计 report.handle');

  /* 已处理工单二连击 */
  res = await reviewFn({ action: 'report.handle', payload: { report_id: rpId, handle_result: 'valid' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'F9 已处理工单再处置 STATE_INVALID（与 mock D8 对称）');

  /* 幂等载体：状态回拨重放，ref_id 稳定 */
  sb.patchRow('reports', rpId, { status: 'pending' });
  res = await reviewFn({ action: 'report.handle', payload: { report_id: rpId, handle_result: 'valid' } });
  ok(res && res.ok, 'F10a 状态回拨后重放成功（防御分支，与 mock D9a 对称）');
  eq(sb.callLog[sb.callLog.length - 1].data.ref_id, 'report_' + rpId,
    'F10b 两次互调 ref_id 相同（幂等键稳定，真实环境 coin 查重兜底）');
}

/* ==================== main ==================== */

async function main() {
  out('===== P8 周边信息 + 报错冒烟 =====');
  try {
    await mockAdapters.init();
    await testEnums();
    const ids = await testMockSubmit();
    await testMockAudit(ids);
    await testMockReport(ids);
    await testCloudNews();
    await testCloudReport();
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
