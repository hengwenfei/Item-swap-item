/**
 * P6 消息中心链路断言（dev-plan-v2 §3 P6 / p6-msg-plan §验证清单）
 *
 * P6 核心资产：chat 组 9 → 15 action 的双侧同语义，消息中心「申请派生 ∪ convs」
 * 双轨会话模型（cat 三分组 / unreadOnly / keyword / 置顶优先），空 conv 会话，
 * 图片消息（跳风控与字数上限），会话级四操作（置顶/免打扰/删除/标记未读）。
 * 断言分组：
 *   A 枚举路由：CONV_KINDS / CONV_CAT_TEXT / MSG_CATS / msg_send 埋点 / WATCH_TIMEOUT / ROUTE.messages；
 *   B mock listSessions：申请∪convs 合并排序（置顶恒前）/ cat·unreadOnly·keyword 过滤 /
 *     状态数组按用户维度（U2001 视角 pinned=false）；
 *   C mock ensureConv：确定性 id 幂等 / 自建拦截 / peer 校验 / sys 会话；
 *   D mock 空 conv 会话：getSession 空结构 / send 首条消息 / 图片消息跳风控字数 /
 *     [图片] 摘要 / 文本风控仍落库取证；
 *   E mock 会话管理：togglePin/toggleMute（含 S1001 申请会话懒创建 conv 行）/
 *     markUnread 强制未读 + markRead 清除 / removeSession 软删 + 对端新消息恢复；
 *   F mock markAllRead：未读归零 + 强制未读清空；
 *   G service 门面：未登录 1401 / 参数校验 / ensureConv 幂等直达；
 *   H cloud 沙箱：与 mock 对称的六 action 链路（OPENID 身份 / 伪造 from_user_id 丢弃 /
 *     成员越权 NO_PERMISSION / 软删恢复 / 审计落库）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-p6.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-p5.js 同款） ---------------- */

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
const chatService = require(path.join(ROOT, 'services', 'chat.service'));
const configService = require(path.join(ROOT, 'services', 'config.service'));
const sandboxFactory = require('./cloud-sandbox');

const C = errcode.CODE;
const T = db.TABLE;
const U1001_PHONE = '13800138000'; // 种子 U1001 邻居小王
const U2001_PHONE = '13900139001'; // 种子 U2001 楼下老张
const U2002_PHONE = '13700137002'; // 种子 U2002 甜甜妈妈

function sidsOf(list) { return list.map(function (s) { return s.session_id; }); }
function rowOf(list, sid) {
  return list.filter(function (s) { return s.session_id === sid; })[0] || null;
}

async function loginMock(phone) {
  const res = await mockAdapters.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, 'mock 登录成功 ' + phone);
  auth.persistUser(res && res.data ? res.data.user : null);
  return res;
}

/* ==================== A. 枚举与路由（config 事实源） ==================== */

async function testEnums() {
  group('A. 枚举与路由：CONV_KINDS / CONV_CAT_TEXT / MSG_CATS / msg_send / ROUTE');

  eq(config.CONV_KINDS, ['swap', 'greet', 'dazi', 'sys'],
    'A1 CONV_KINDS 4 项顺序逐字（convs 集合 kind 字段域，p6-1 事实源）');
  eq(config.CONV_CAT_TEXT, { swap: '闲置置换', greet: '互动消息', dazi: '找搭子', sys: '系统通知' },
    'A2 CONV_CAT_TEXT 四类全映射（messages 页 cat 字段与 chips 联动的字典层）');
  eq(config.MSG_CATS, ['全部', '互动消息', '闲置置换', '找搭子', '系统通知'],
    'A3 MSG_CATS 5 项顺序逐字（消息中心分类 chips，原型 index1.html msgCats）');
  ok(config.TRACK_EVENTS.indexOf('msg_send') > -1, 'A4 TRACK_EVENTS 含 msg_send（发送埋点白名单）');
  eq(config.REALTIME.WATCH_TIMEOUT_MS, 8000, 'A5 WATCH_TIMEOUT_MS=8000（watch 建连超时降级轮询）');
  eq(config.ROUTE.messages, '/pages/messages/messages', 'A6 ROUTE.messages（tab 页，跳转须 switchTab）');
  const catsInChips = config.CONV_KINDS.every(function (k) {
    return config.MSG_CATS.indexOf(config.CONV_CAT_TEXT[k]) > -1;
  });
  ok(catsInChips, 'A7 四类会话的 cat 全部落在 MSG_CATS chips 内（无孤儿分类）');
}

/* ==================== B. mock listSessions：双轨合并 / 三分组 / 排序 ==================== */

async function testMockList() {
  group('B. mock listSessions：申请∪convs 合并 / cat·unreadOnly·keyword / 按用户维度');

  await loginMock(U1001_PHONE);
  await mockAdapters.init();
  /* 关掉模拟自动回复：排除 1.2s 定时器对后续列表断言的时序污染 */
  await configService.set('mock_auto_reply', '0');

  let res = await mockAdapters.chat.listSessions('U1001', {});
  ok(res && res.ok, 'B1 listSessions 查询成功');
  eq(sidsOf(res.data.list), ['CV_dazi_U1001_U2001', 'CV_sys_U1001', 'CV_greet_U1001_U2002'],
    'B2 置顶优先（CV_dazi 种子 pinned_by=[U1001]），其余按最近消息时间倒序（CV_sys 50min > CV_greet 27h）；S1001 申请双方为 U2001/U2006，对 U1001 不可见');

  const list = res.data.list;
  const daziRow = rowOf(list, 'CV_dazi_U1001_U2001');
  eq(daziRow.cat, '找搭子', 'B3a CV_dazi 分类=找搭子（CONV_CAT_TEXT.dazi）');
  eq([daziRow.pinned, daziRow.muted, daziRow.unread], [true, false, 1],
    'B3b CV_dazi 置顶=true（按用户维度）/ 未免打扰 / 1 条未读（M2001）');
  eq(daziRow.peer_name, '楼下老张', 'B3c CV_dazi 对端昵称');
  eq(daziRow.last_content, '兄弟周三晚上别忘了，我带新球。', 'B3d CV_dazi 摘要取最近一条消息');

  const sysRow = rowOf(list, 'CV_sys_U1001');
  eq([sysRow.cat, sysRow.peer_name, sysRow.unread], ['系统通知', '柚安觅小助手', 1],
    'B4 sys 会话：分类系统通知 / 对端=柚安觅小助手（conv.kind=sys 专用展示名）/ M2005 未读');

  const greetRow = rowOf(list, 'CV_greet_U1001_U2002');
  eq([greetRow.cat, greetRow.pinned, greetRow.muted, greetRow.unread], ['互动消息', false, true, 0],
    'B5 CV_greet：互动消息 / 未置顶 / 种子 muted_by=[U1001] → 本人视角免打扰 / 无未读');

  res = await mockAdapters.chat.listSessions('U1001', { cat: '找搭子' });
  eq(sidsOf(res.data.list), ['CV_dazi_U1001_U2001'], 'B6a cat 精确过滤：找搭子只剩 dazi 会话');
  res = await mockAdapters.chat.listSessions('U1001', { cat: '系统通知' });
  eq(sidsOf(res.data.list), ['CV_sys_U1001'], 'B6b cat 精确过滤：系统通知只剩 sys 会话');

  res = await mockAdapters.chat.listSessions('U1001', { unreadOnly: true });
  eq(sidsOf(res.data.list), ['CV_dazi_U1001_U2001', 'CV_sys_U1001'],
    'B7a unreadOnly：CV_greet（0 未读）被滤除，置顶未读恒前');

  res = await mockAdapters.chat.listSessions('U1001', { keyword: '甜甜妈妈' });
  eq(sidsOf(res.data.list), ['CV_greet_U1001_U2002'], 'B7b keyword 命中对端昵称：甜甜妈妈 → greet 会话');
  res = await mockAdapters.chat.listSessions('U1001', { keyword: '带新球' });
  eq(sidsOf(res.data.list), ['CV_dazi_U1001_U2001'], 'B7c keyword 命中摘要：带新球 → dazi 会话');
  res = await mockAdapters.chat.listSessions('U1001', { keyword: '学生党' });
  eq(sidsOf(res.data.list), [], 'B7d keyword 不可越过可见性：S1001 申请双方不含 U1001 → 搜不到');

  res = await mockAdapters.chat.unreadCount('U1001');
  ok(res && res.ok && res.data === 2, 'B8 全局未读角标=2（M2001 + M2005）');

  /* 按用户维度：同一 conv 行 U2001 视角状态与 U1001 完全独立；申请会话仅双方可见 */
  await loginMock(U2001_PHONE);
  res = await mockAdapters.chat.listSessions('U2001', {});
  eq(sidsOf(res.data.list), ['CV_dazi_U1001_U2001', 'S1001'],
    'B9a U2001 视角：dazi 会话（共同成员）+ S1001（申请双方），按最近消息时间倒序（2h > 29h）');
  const peerView = rowOf(res.data.list, 'CV_dazi_U1001_U2001');
  eq([peerView.pinned, peerView.muted, peerView.unread, peerView.peer_name], [false, false, 0, '邻居小王'],
    'B9b 状态数组按用户维度：U1001 的置顶/未读对 U2001 全部不可见（pinned_by 只含 U1001）');
  const applyView = rowOf(res.data.list, 'S1001');
  eq([applyView.cat, applyView.peer_name, applyView.unread, applyView.apply_status], ['闲置置换', '学生党', 1, 'agreed'],
    'B9c 申请派生会话 S1001：固定分类闲置置换 / 对端按申请双方推导 / M1005 未读 / 申请状态透出');
  eq(applyView.post_title, '羽毛球拍一对', 'B9d 申请快照 post_title（列表检索 keyword 依赖）');
  eq(applyView.post_cover_text, '羽', 'B9e 封面占位字取 post_title 首字');

  await loginMock(U1001_PHONE);
}

/* ==================== C. mock ensureConv：幂等 / 自建拦截 / peer 校验 ==================== */

async function testMockEnsureConv() {
  group('C. mock ensureConv：确定性 id / 幂等 / 参数与归属校验');

  let res = await mockAdapters.chat.ensureConv({
    kind: 'swap', from_user_id: 'U1001', peer_id: 'U2003', ref_id: 'G1003'
  });
  ok(res && res.ok, 'C1a 建 swap 私聊会话成功');
  eq(res.data.session_id, 'CV_swap_U1001_U2003', 'C1b 确定性 id：CV_ + kind + 双方 id 排序');
  eq(res.data.created, true, 'C1c 首次创建 created=true');
  eq(res.data.conv.members, ['U1001', 'U2003'], 'C1d members=[发起人, 对端]');
  eq(res.data.conv.ref_id, 'G1003', 'C1e ref_id 关联帖子快照');

  res = await mockAdapters.chat.ensureConv({
    kind: 'swap', from_user_id: 'U1001', peer_id: 'U2003', ref_id: 'G1003'
  });
  ok(res && res.ok && res.data.created === false && res.data.session_id === 'CV_swap_U1001_U2003',
    'C2 幂等：重复调用 created=false 且 id 不变（不重复建行）');

  const convRow = db.find(T.CONV, 'CV_swap_U1001_U2003');
  ok(!!convRow, 'C3a conv 行已落库');
  eq([convRow.pinned_by, convRow.muted_by, convRow.deleted_by, convRow.forced_unread], [[], [], [], []],
    'C3b 四个状态数组初始为空');

  res = await mockAdapters.chat.ensureConv({ kind: 'bad', from_user_id: 'U1001', peer_id: 'U2003' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C4 非法 kind 被拒 PARAM_INVALID');

  res = await mockAdapters.chat.ensureConv({ kind: 'greet', from_user_id: 'U1001', peer_id: '' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C5a 非 sys 缺 peer_id 被拒');
  res = await mockAdapters.chat.ensureConv({ kind: 'greet', from_user_id: 'U1001', peer_id: 'U1001' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'C5b 不能和自己建立会话');
  res = await mockAdapters.chat.ensureConv({ kind: 'greet', from_user_id: 'U1001', peer_id: 'U9999' });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'C5c 对端用户不存在 NOT_FOUND');

  auth.persistUser(null);
  res = await mockAdapters.chat.ensureConv({ kind: 'swap', from_user_id: '', peer_id: 'U2003' });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'C6 未登录发起会话被拒 NOT_LOGIN');
  await loginMock(U1001_PHONE);

  res = await mockAdapters.chat.ensureConv({ kind: 'sys', from_user_id: 'U1001' });
  ok(res && res.ok && res.data.session_id === 'CV_sys_U1001' && res.data.created === false,
    'C7 sys 会话：id=CV_sys_U1001（种子已建 → created=false，幂等）');
  eq(res.data.conv.members, ['U1001'], 'C7b sys 会话 members 仅本人');
}

/* ==================== D. mock 空 conv 会话 + 图片消息 ==================== */

async function testMockEmptyConvAndImage() {
  group('D. mock 空 conv 会话 / 图片消息（跳风控字数） / 文本风控落证');

  let res = await mockAdapters.chat.getSession('CV_swap_U1001_U2003', 'U1001');
  ok(res && res.ok, 'D1a 空 conv 会话（刚建、无消息）getSession 成功');
  eq(res.data.messages, [], 'D1b messages 为空数组（聊天页空态引导先开口）');
  eq(res.data.apply, null, 'D1c apply=null（非申请派生）');
  eq(res.data.post, null, 'D1d post=null（conv 会话不关联帖子卡片）');
  eq(res.data.peer.user_id, 'U2003', 'D1e 对端资料正常返回');

  res = await mockAdapters.chat.getSession('CV_NOPE', 'U1001');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'D2 无 conv 无消息的会话 NOT_FOUND');

  res = await mockAdapters.chat.listSessions('U1001', {});
  ok(!rowOf(res.data.list, 'CV_swap_U1001_U2003'),
    'D3 空 conv 不进会话列表（列表按消息分组派生，发出首条消息才浮现）');

  res = await mockAdapters.chat.send({
    session_id: 'CV_swap_U1001_U2003', from_user_id: 'U1001', to_user_id: 'U2003',
    type: 'text', content: '你好，保护壳还在吗？'
  });
  ok(res && res.ok && res.data.type === 'text', 'D4a 空 conv 会话允许发首条消息（rows 空 + conv 存在）');
  res = await mockAdapters.chat.listSessions('U1001', {});
  const newRow = rowOf(res.data.list, 'CV_swap_U1001_U2003');
  ok(!!newRow, 'D4b 首条消息后会话浮现在列表');
  eq([newRow.cat, newRow.peer_name, newRow.unread, newRow.last_content],
    ['闲置置换', '数码爱好者', 0, '你好，保护壳还在吗？'],
    'D4c 新会话行：分类闲置置换 / 对端数码爱好者 / 本人发送不计未读');

  res = await mockAdapters.chat.send({
    session_id: 'CV_swap_U1001_U2003', from_user_id: 'U1001', to_user_id: 'U2003',
    type: 'image', content: 'wxfile://tmp_1/shell.jpg'
  });
  ok(res && res.ok && res.data.type === 'image' && res.data.blocked === 0,
    'D5a 图片消息发送成功（SEND_TYPES 白名单）');
  res = await mockAdapters.chat.listSessions('U1001', {});
  const imgRow = rowOf(res.data.list, 'CV_swap_U1001_U2003');
  eq([imgRow.last_content, imgRow.last_type], ['[图片]', 'image'], 'D5b 列表摘要渲染 [图片]');

  res = await mockAdapters.chat.send({
    session_id: 'CV_swap_U1001_U2003', from_user_id: 'U1001', to_user_id: 'U2003',
    type: 'image', content: 'wxfile://tmp_1/加我微信13812345678换购.jpg'
  });
  ok(res && res.ok && res.data.blocked === 0,
    'D6a 图片 content 含引流词也不触发文本风控（imgSecCheck 一期不接入）');
  res = await mockAdapters.chat.send({
    session_id: 'CV_swap_U1001_U2003', from_user_id: 'U1001', to_user_id: 'U2003',
    type: 'image', content: new Array(151).join('x') + '.jpg'
  });
  ok(res && res.ok, 'D6b 图片消息跳过 100 字上限（150 字符路径照发）');

  res = await mockAdapters.chat.send({
    session_id: 'CV_swap_U1001_U2003', from_user_id: 'U1001', to_user_id: 'U2003',
    type: 'text', content: '加我微信 13812345678'
  });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'D7a 文本消息命中引流规则仍被拦 RISK_BLOCKED');
  const blockedRow = db.filter(T.MESSAGE, function (m) {
    return m.session_id === 'CV_swap_U1001_U2003' && m.blocked === 1;
  })[0];
  ok(!!blockedRow && blockedRow.read_flag === 1,
    'D7b 拦截消息落库取证且 read_flag=1（双方不可见，举报导出可还原）');
}

/* ==================== E. mock 会话管理：置顶/免打扰/懒创建/标记未读/软删恢复 ==================== */

async function testMockConvState() {
  group('E. mock togglePin/toggleMute/markUnread/removeSession（含申请会话懒创建）');

  let res = await mockAdapters.chat.togglePin('CV_greet_U1001_U2002', 'U1001');
  eq(res.data, { session_id: 'CV_greet_U1001_U2002', field: 'pinned_by', on: true },
    'E1a togglePin 开启返回 {field, on}');
  eq((db.find(T.CONV, 'CV_greet_U1001_U2002') || {}).pinned_by, ['U1001'], 'E1b pinned_by 落库');
  res = await mockAdapters.chat.listSessions('U1001', {});
  const sids = sidsOf(res.data.list);
  eq(sids, ['CV_dazi_U1001_U2001', 'CV_greet_U1001_U2002', 'CV_swap_U1001_U2003', 'CV_sys_U1001'],
    'E1c 置顶优先重排：两条置顶（dazi 2h > greet 27h）恒前，其余按时间倒序（swap 刚活跃 > sys 50min）');

  res = await mockAdapters.chat.togglePin('CV_greet_U1001_U2002', 'U1001');
  ok(res && res.ok && res.data.on === false, 'E2 togglePin 再调关闭（toggle 语义）');

  res = await mockAdapters.chat.toggleMute('CV_greet_U1001_U2002', 'U1001');
  ok(res && res.ok && res.data.on === false && res.data.field === 'muted_by',
    'E3a toggleMute：种子 muted_by 已含 U1001 → 首调即关闭（on=!had）');
  res = await mockAdapters.chat.toggleMute('CV_greet_U1001_U2002', 'U1001');
  ok(res && res.ok && res.data.on === true, 'E3b 再调重新开启');
  eq((db.find(T.CONV, 'CV_greet_U1001_U2002') || {}).muted_by, ['U1001'], 'E3c muted_by 落库');

  /* 申请派生会话 S1001 首次会话级操作懒创建 conv 行：members 由消息双方推得（system 不计入） */
  res = await mockAdapters.chat.togglePin('S1001', 'U1001');
  ok(res && res.ok && res.data.on === true, 'E4a 申请会话 togglePin 成功（懒创建 conv 行）');
  const lazyRow = db.find(T.CONV, 'S1001');
  ok(!!lazyRow && lazyRow.kind === 'swap', 'E4b 懒创建行 kind=swap（与置换私聊共用分类）');
  eq(lazyRow.members, ['U2001', 'U2006'], 'E4c members 由消息双方推得且不含 system');
  res = await mockAdapters.chat.togglePin('S1001', 'U1001');
  ok(res && res.ok && res.data.on === false, 'E4d 懒创建行同样可关闭');

  res = await mockAdapters.chat.togglePin('S_NOPE', 'U1001');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'E5 不存在的会话 NOT_FOUND');

  res = await mockAdapters.chat.markUnread('CV_greet_U1001_U2002', 'U1001');
  ok(res && res.ok && res.data.unread === 1, 'E6a 标记未读成功（模拟微信列表语义）');
  eq((db.find(T.CONV, 'CV_greet_U1001_U2002') || {}).forced_unread, ['U1001'], 'E6b forced_unread 落库');
  res = await mockAdapters.chat.listSessions('U1001', {});
  eq(rowOf(res.data.list, 'CV_greet_U1001_U2002').unread, 1,
    'E6c 实际消息全已读时强制展示至少 1 条未读（unread=max(raw,1)）');

  res = await mockAdapters.chat.markRead('CV_greet_U1001_U2002', 'U1001');
  ok(res && res.ok, 'E7a 进入会话即已读 markRead 成功');
  eq((db.find(T.CONV, 'CV_greet_U1001_U2002') || {}).forced_unread, [],
    'E7b markRead 清除本人的强制未读');
  res = await mockAdapters.chat.listSessions('U1001', {});
  eq(rowOf(res.data.list, 'CV_greet_U1001_U2002').unread, 0, 'E7c 未读回到真实值 0');

  res = await mockAdapters.chat.removeSession('CV_greet_U1001_U2002', 'U1001');
  ok(res && res.ok && res.data.removed === true, 'E8a 删除会话成功（软删除）');
  eq((db.find(T.CONV, 'CV_greet_U1001_U2002') || {}).deleted_by, ['U1001'], 'E8b deleted_by 加入本人');
  res = await mockAdapters.chat.listSessions('U1001', {});
  ok(!rowOf(res.data.list, 'CV_greet_U1001_U2002'), 'E8c 删除后本人列表不再展示');

  await loginMock(U2002_PHONE);
  res = await mockAdapters.chat.send({
    session_id: 'CV_greet_U1001_U2002', from_user_id: 'U2002', to_user_id: 'U1001',
    type: 'text', content: '周末给你留的番茄别忘啦'
  });
  ok(res && res.ok, 'E8d 对端在删除后仍可发消息（软删除不影响对端）');
  await loginMock(U1001_PHONE);
  eq((db.find(T.CONV, 'CV_greet_U1001_U2002') || {}).deleted_by, [],
    'E8e 对端新消息到达自动将本人移出 deleted_by（会话恢复，标准 IM 行为）');
  res = await mockAdapters.chat.listSessions('U1001', {});
  const revivedRow = rowOf(res.data.list, 'CV_greet_U1001_U2002');
  ok(!!revivedRow && revivedRow.unread === 1, 'E8f 恢复后的会话重新进列表且带 1 条未读');

  res = await mockAdapters.chat.removeSession('S_NOPE', 'U1001');
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'E9 删除不存在的会话 NOT_FOUND');
}

/* ==================== F. mock markAllRead：未读归零 ==================== */

async function testMockMarkAllRead() {
  group('F. mock markAllRead：批量已读 + 清空强制未读');

  /* 此时 U1001 未读：M2001（dazi）+ M2005（sys）+ E8 对端新消息 = 3 条（角标口径 to_user_id） */
  let res = await mockAdapters.chat.unreadCount('U1001');
  ok(res && res.ok && res.data === 3, 'F1 全部已读前全局未读=3');

  res = await mockAdapters.chat.markAllRead('U1001');
  eq(res.data, { read: 3, cleared: 0 }, 'F2 markAllRead 返回 {read:3, cleared:0}（强制未读已在 E7 清空）');

  res = await mockAdapters.chat.unreadCount('U1001');
  ok(res && res.ok && res.data === 0, 'F3a 全局未读归零');
  res = await mockAdapters.chat.listSessions('U1001', { unreadOnly: true });
  eq(sidsOf(res.data.list), [], 'F3b unreadOnly 过滤为空（列表口径未读一并归零）');
}

/* ==================== G. service 门面：登录态与参数校验 ==================== */

async function testService() {
  group('G. service 层：未登录 1401 / 参数校验 / ensureConv 直达');

  auth.persistUser(null);
  let res = await chatService.ensureConv('swap', 'U2003');
  ok(res && !res.ok && res.code === 1401, 'G1 未登录发起会话 → requireLogin 1401');
  res = await chatService.togglePin('CV_sys_U1001');
  ok(res && !res.ok && res.code === 1401, 'G2 未登录置顶会话 → 1401');
  res = await chatService.unreadCount();
  ok(res && res.ok && res.data === 0, 'G3 未登录查未读数安全返回 0（不抛错）');

  await loginMock(U1001_PHONE);
  res = await chatService.ensureConv('swap');
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'G4 缺对端用户 PARAM_INVALID');
  res = await chatService.ensureConv('bad', 'U2003');
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'G5 非法会话类型 PARAM_INVALID');

  res = await chatService.ensureConv('swap', 'U2004', 'G1004');
  ok(res && res.ok && res.data.created === true && res.data.session_id === 'CV_swap_U1001_U2004',
    'G6a ensureConv 门面直达适配层（自动注入 from_user_id=本人）');
  res = await chatService.ensureConv('greet', 'U2002');
  ok(res && res.ok && res.data.created === false && res.data.session_id === 'CV_greet_U1001_U2002',
    'G6b 幂等：种子已有 greet 会话 → created=false');

  res = await chatService.togglePin('');
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'G7a 置顶缺会话参数 PARAM_INVALID');
  res = await chatService.removeSession('');
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'G7b 删除缺会话参数 PARAM_INVALID');
}

/* ==================== H. cloud 沙箱：六 action 对称断言 ==================== */

async function testCloud() {
  group('H. cloud 沙箱：六新 action 与 mock 对称（OPENID 身份 / 越权 / 软删恢复）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OA = 'openid-U1001';
  const OB = 'openid-U2003';
  const OC = 'openid-U2002';
  const SID = 'CV_swap_U1001_U2003';

  sb.seed('users', [
    { _id: 'U1001', user_id: 'U1001', nickName: '邻居小王', avatar: '', phone: '13800138000', phone_mask: '138****8000', community_id: 'C001', comms: ['C001'], coins: 20, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OA, create_time: T0, update_time: T0 },
    { _id: 'U2003', user_id: 'U2003', nickName: '数码爱好者', avatar: '', phone: '13600136003', phone_mask: '136****6003', community_id: 'C001', comms: ['C001'], coins: 10, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OB, create_time: T0, update_time: T0 },
    { _id: 'U2002', user_id: 'U2002', nickName: '甜甜妈妈', avatar: '', phone: '13700137002', phone_mask: '137****7002', community_id: 'C001', comms: ['C001'], coins: 10, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OC, create_time: T0, update_time: T0 }
  ]);
  sb.seed('configs', [
    { _id: 'CF1', config_key: 'module_switch', config_value: '1', remark: '', create_time: T0, update_time: T0 }
  ]);

  const msgFn = sb.load('msg');
  sb.as(OA);

  /* ensureConv：身份从 OPENID 取，payload 伪造 from_user_id 一律丢弃 */
  let res = await msgFn({
    action: 'chat.ensureConv',
    payload: { kind: 'swap', peer_id: 'U2003', ref_id: 'G1003', from_user_id: 'U9999' }
  });
  ok(res && res.ok, 'H1a 云侧建 swap 会话成功');
  eq(res.data.session_id, SID, 'H1b 确定性 id 与 mock 同规则');
  eq(res.data.created, true, 'H1c 首建 created=true');
  eq(res.data.conv.members, ['U1001', 'U2003'], 'H1d members=[OPENID 本人, 对端]（伪造 from_user_id 无效）');

  res = await msgFn({ action: 'chat.ensureConv', payload: { kind: 'swap', peer_id: 'U2003' } });
  ok(res && res.ok && res.data.created === false, 'H2 幂等：重复调用 created=false（与 mock C2 对称）');

  const auditRows = sb.dump('operation_logs').filter(function (l) { return l.action === 'im.ensureConv'; });
  ok(auditRows.length >= 1, 'H2b 建会话写审计 im.ensureConv（operation_logs）');

  res = await msgFn({ action: 'chat.getSession', sessionId: SID });
  ok(res && res.ok, 'H3a 空 conv 会话 getSession 成功（与 mock D1a 对称）');
  eq(res.data.messages, [], 'H3b messages 空数组');
  eq(res.data.apply, null, 'H3c apply=null');
  eq(res.data.peer.user_id, 'U2003', 'H3d 对端资料正常');

  sb.as(OC); // U2002 非成员
  res = await msgFn({ action: 'chat.getSession', sessionId: SID });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H4a 非成员读会话 NO_PERMISSION（云侧补成员校验）');
  res = await msgFn({ action: 'chat.togglePin', sessionId: SID, userId: 'U2002' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H4b 非成员置顶 NO_PERMISSION');
  res = await msgFn({ action: 'chat.removeSession', sessionId: SID, userId: 'U2002' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H4c 非成员删除 NO_PERMISSION');
  res = await msgFn({ action: 'chat.markUnread', sessionId: SID, userId: 'U2002' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H4d 非成员标记未读 NO_PERMISSION');

  sb.as(OA);
  /* send：收发双方由服务端回填，payload 里的 from/to 一律丢弃（IM 最易被滥用的两个字段） */
  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'text', content: '你好，保护壳还在吗？', from_user_id: 'U9999', to_user_id: 'U9999' }
  });
  ok(res && res.ok, 'H5a 空 conv 会话发首条消息成功（与 mock D4a 对称）');
  eq([res.data.from_user_id, res.data.to_user_id], ['U1001', 'U2003'],
    'H5b from=OPENID 本人、to=由 convs members 推导（伪造收发双方均无效）');

  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'image', content: 'cloud://env.1234/im/U1001/1_shell.jpg' }
  });
  ok(res && res.ok && res.data.type === 'image' && res.data.blocked === 0,
    'H6a 云侧图片消息成功（content 为云存储 fileID，与 mock D5a 对称）');
  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'image', content: 'cloud://env.1234/加我微信13812345678.jpg' }
  });
  ok(res && res.ok && res.data.blocked === 0, 'H6b 图片跳过文本风控（与 mock D6a 对称）');
  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'text', content: new Array(102).join('好') }
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'H7 文本 101 字超上限 PARAM_INVALID');

  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'text', content: '加我微信 13812345678' }
  });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'H8a 云侧文本风控 RISK_BLOCKED（throw biz 包装）');
  const blockedRows = sb.dump('messages').filter(function (m) { return m.blocked === 1; });
  ok(blockedRows.length === 1 && blockedRows[0].read_flag === 1,
    'H8b 拦截消息先落库取证且 read_flag=1（与 mock D7b 对称）');

  sb.as(OB); // 对端 U2003 回一条 → OA 产生未读
  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'text', content: '在的，两个保护壳都还在，你要哪个？' }
  });
  ok(res && res.ok, 'H9a 对端在 conv 会话发言成功');

  sb.as(OC); // 非成员发言
  res = await msgFn({ action: 'chat.send', payload: { session_id: SID, type: 'text', content: '插队问一句' } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H9b 非成员发言 NO_PERMISSION');

  sb.as(OA);
  res = await msgFn({ action: 'chat.unreadCount', userId: 'U1001' });
  ok(res && res.ok && res.data === 1, 'H10a OA 全局未读=1（db.command where 计数）');
  res = await msgFn({ action: 'chat.listSessions', query: {} });
  ok(res && res.ok, 'H10b 云侧会话列表成功');
  const cloudRow = rowOf(res.data.list, SID);
  eq([cloudRow.cat, cloudRow.peer_name, cloudRow.unread, cloudRow.last_content],
    ['闲置置换', '数码爱好者', 1, '在的，两个保护壳都还在，你要哪个？'],
    'H10c 云侧列表行与 mock 同构（cat/peer/unread/摘要，与 mock B 组对称）');
  sb.as(OC);
  res = await msgFn({ action: 'chat.listSessions', query: {} });
  ok(res && res.ok && res.data.total === 0, 'H10d 非成员视角列表为空（会话不泄露）');
  sb.as(OA);

  res = await msgFn({ action: 'chat.markRead', sessionId: SID, userId: 'U1001' });
  ok(res && res.ok && res.data === 1, 'H11a markRead 置 1 条对端消息已读');
  res = await msgFn({ action: 'chat.togglePin', sessionId: SID, userId: 'U1001' });
  eq(res.data, { session_id: SID, field: 'pinned_by', on: true }, 'H11b 云侧置顶返回与 mock 同构');
  eq((sb.one('convs', SID) || {}).pinned_by, ['U1001'], 'H11c pinned_by 持久化');
  res = await msgFn({ action: 'chat.toggleMute', sessionId: SID, userId: 'U1001' });
  ok(res && res.ok && res.data.on === true, 'H11d 云侧免打扰开启');
  eq((sb.one('convs', SID) || {}).muted_by, ['U1001'], 'H11e muted_by 持久化');

  res = await msgFn({ action: 'chat.markUnread', sessionId: SID, userId: 'U1001' });
  ok(res && res.ok && res.data.unread === 1, 'H12a 云侧标记未读');
  eq((sb.one('convs', SID) || {}).forced_unread, ['U1001'], 'H12b forced_unread 落库');
  res = await msgFn({ action: 'chat.listSessions', query: {} });
  eq(rowOf(res.data.list, SID).unread, 1, 'H12c 已读会话强制展示 1 条未读（与 mock E6c 对称）');

  res = await msgFn({ action: 'chat.removeSession', sessionId: SID, userId: 'U1001' });
  ok(res && res.ok && res.data.removed === true, 'H13a 云侧删除会话（软删除）');
  eq((sb.one('convs', SID) || {}).deleted_by, ['U1001'], 'H13b deleted_by 持久化（与 mock E8b 对称）');
  res = await msgFn({ action: 'chat.listSessions', query: {} });
  ok(!rowOf(res.data.list, SID), 'H13c 删除后本人列表不展示');

  sb.as(OB);
  res = await msgFn({
    action: 'chat.send',
    payload: { session_id: SID, type: 'text', content: '再发一条，会话该恢复了' }
  });
  ok(res && res.ok, 'H13d 对端在删除后仍可发言');
  sb.as(OA);
  eq((sb.one('convs', SID) || {}).deleted_by, [], 'H13e 对端新消息自动移出 deleted_by（云侧恢复，与 mock E8e 对称）');
  res = await msgFn({ action: 'chat.listSessions', query: {} });
  ok(!!rowOf(res.data.list, SID) && rowOf(res.data.list, SID).unread === 1,
    'H13f 恢复后重新进列表且带 1 条未读（与 mock E8f 对称）');

  res = await msgFn({ action: 'chat.markAllRead', userId: 'U1001' });
  eq(res.data, { read: 1, cleared: 0 }, 'H14a 云侧全部已读 {read:1, cleared:0}（removeSession 已顺带清强制未读）');
  res = await msgFn({ action: 'chat.unreadCount', userId: 'U1001' });
  ok(res && res.ok && res.data === 0, 'H14b 全局未读归零（与 mock F3a 对称）');
  res = await msgFn({ action: 'chat.listSessions', query: { unreadOnly: true } });
  ok(res && res.ok && res.data.total === 0, 'H14c unreadOnly 过滤为空（云侧无 mock 的种子收件人口径差异）');

  res = await msgFn({ action: 'chat.ensureConv', payload: { kind: 'sys' } });
  ok(res && res.ok && res.data.session_id === 'CV_sys_U1001' && res.data.created === true,
    'H15 云侧 sys 会话：CV_sys_U1001 且 members 仅本人（与 mock C7 对称）');

  sb.as('');
  res = await msgFn({ action: 'chat.ensureConv', payload: { kind: 'swap', peer_id: 'U2003' } });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'H16 无 OPENID 发起会话 NOT_LOGIN（needWritable 守卫）');

  sb.as(OA);
  res = await msgFn({ action: 'chat.ensureConv', payload: { kind: 'bad', peer_id: 'U2003' } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'H17 云侧非法 kind PARAM_INVALID（与 mock C4 对称）');
}

/* ==================== main ==================== */

async function main() {
  out('===== P6 消息中心冒烟 =====');
  try {
    await testEnums();
    await testMockList();
    await testMockEnsureConv();
    await testMockEmptyConvAndImage();
    await testMockConvState();
    await testMockMarkAllRead();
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
