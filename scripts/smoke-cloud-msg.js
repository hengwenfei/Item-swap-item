/**
 * msg 云函数（15 action，P6 后 chat 组 9→15）+ coin 云函数（11 action：客户端 4 + reward + gift.list + P9 管理端 6）运行时冒烟测试
 *
 * 与 smoke-cloud-post / smoke-cloud-review 的分工：
 *   · smoke-cloud-post   证明「置换主链路的结果对」；
 *   · smoke-cloud-review 证明「审核出口唯一、服务端机审不可绕过」；
 *   · 本文件证明两件事：
 *       ① IM 的身份、归属、可见性全部由服务端决定 —— 客户端传的
 *          from_user_id / to_user_id / userId 一律无效，非会话当事方读不到私聊；
 *       ② 柚币只有一个记账入口 —— coin.reward 只允许服务端调用，
 *          成交奖励带 ref_id 幂等，任何业务函数都不得直接改 users.coins。
 *
 * 运行：node scripts/smoke-cloud-msg.js
 */
const fs = require('fs');
const path = require('path');
const sandboxFactory = require('./cloud-sandbox');

const sb = sandboxFactory.create();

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

/* 沙箱可以安全地在一个进程里连续 load 多个云函数：
   patch 有幂等标志，require 缓存按目录前缀清理（见 cloud-sandbox.js 的 load）。 */
const msg = sb.load('msg');
const coin = sb.load('coin');
const post = sb.load('post');

const CODE = require(path.join(sb.FN_ROOT, 'msg', 'codes')).CODE;

function caller(fn) {
  return function (openid, action, extra) {
    sb.as(openid);
    return fn(Object.assign({ action: action }, extra || {}));
  };
}

function helpers(fn) {
  const call = caller(fn);
  return {
    call: call,
    succeed: async function (openid, action, extra, label) {
      const res = await call(openid, action, extra);
      if (!ok(res && res.ok === true, (label || action) + ' 应成功')) {
        out('        实际返回 ' + JSON.stringify(res));
        return null;
      }
      return res.data;
    },
    reject: async function (openid, action, extra, code, msgPart, label) {
      const res = await call(openid, action, extra);
      const tag = label || action;
      if (!ok(res && res.ok === false, tag + ' 应失败')) {
        out('        实际返回 ' + JSON.stringify(res));
        return null;
      }
      eq(res.code, code, tag + ' 的 code');
      if (msgPart) {
        ok(String(res.msg || '').indexOf(msgPart) > -1,
          tag + ' 的文案应含「' + msgPart + '」，实际「' + res.msg + '」');
      }
      return res;
    }
  };
}

const M = helpers(msg);
const C = helpers(coin);
const P = helpers(post);

/* ==================== 种子 ==================== */

const OA = 'oA';   // 张三 U1
const OB = 'oB';   // 李四 U2
const OC = 'oC';   // 王五 U3：越权者
const OZ = 'oZ';   // 物业管理员 U9
const T0 = 1700000000000;

function seedUsers() {
  sb.reset();
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', avatar: 'a1', role: 'user', community_id: 'C001', coins: 0 },
    { _id: 'U2', _openid: OB, nickName: '李四', avatar: 'a2', role: 'user', community_id: 'C001', coins: 0 },
    { _id: 'U3', _openid: OC, nickName: '王五', avatar: 'a3', role: 'user', community_id: 'C002', coins: 0 },
    { _id: 'U9', _openid: OZ, nickName: '物业管理员', avatar: '', role: 'super_admin', community_id: 'C001', coins: 0 }
  ]);
  sb.seed('configs', [
    { _id: 'CFG1', config_key: 'module_switch', config_value: '1' }
  ]);
}

/** 三条帖子：G1/G2 闲置，W1 求物 */
function seedPosts() {
  sb.seed('idles', [
    { _id: 'G1', _openid: OA, user_id: 'U1', title: '九成新婴儿推车', status: 'open', category: '母婴用品', create_time: T0 },
    { _id: 'G2', _openid: OC, user_id: 'U3', title: '另一条帖子', status: 'open', category: '其他', create_time: T0 }
  ]);
  sb.seed('wants', [
    { _id: 'W1', _openid: OB, user_id: 'U2', title: '求一台加湿器', status: 'valid', category: '家用电器', create_time: T0 }
  ]);
}

/**
 * 三个会话：
 *   A1  U1 ↔ U2  goods G1  S_A1（OB 可见）
 *   A2  U2 ↔ U3  want  W1  S_A2（OB 可见）
 *   A3  U3 ↔ U1  goods G2  S_A3（OB 不可见）
 *   A4  U1 ↔ U2  goods G1  session_id 为空（验建会话）
 */
function seedApplies() {
  sb.seed('applies', [
    {
      _id: 'A1', post_type: 'goods', post_id: 'G1', post_title: '九成新婴儿推车',
      from_user_id: 'U1', from_nickName: '张三', to_user_id: 'U2', to_nickName: '李四',
      status: 'agreed', session_id: 'S_A1', create_time: T0
    },
    {
      _id: 'A2', post_type: 'want', post_id: 'W1', post_title: '求一台加湿器',
      from_user_id: 'U2', from_nickName: '李四', to_user_id: 'U3', to_nickName: '王五',
      status: 'agreed', session_id: 'S_A2', create_time: T0
    },
    {
      _id: 'A3', post_type: 'goods', post_id: 'G2', post_title: '另一条帖子',
      from_user_id: 'U3', from_nickName: '王五', to_user_id: 'U1', to_nickName: '张三',
      status: 'agreed', session_id: 'S_A3', create_time: T0
    },
    {
      _id: 'A4', post_type: 'goods', post_id: 'G1', post_title: '九成新婴儿推车',
      from_user_id: 'U1', from_nickName: '张三', to_user_id: 'U2', to_nickName: '李四',
      status: 'agreed', session_id: '', create_time: T0
    }
  ]);
}

function msgRow(id, sid, applyId, postType, postId, from, to, content, extra) {
  return Object.assign({
    _id: id, session_id: sid, post_type: postType, post_id: postId, apply_id: applyId,
    from_user_id: from, to_user_id: to, type: 'text', content: content,
    blocked: 0, block_reason: '', read_flag: 0, create_time: T0
  }, extra || {});
}

/** 会话消息：S_A1 五条（含一条被拦截）、S_A2 两条、S_A3 一条 */
function seedMessages() {
  sb.seed('messages', [
    msgRow('M11', 'S_A1', 'A1', 'goods', 'G1', 'U1', 'U2', '车还在吗？', { create_time: T0 + 1000 }),
    msgRow('M12', 'S_A1', 'A1', 'goods', 'G1', 'U2', 'U1', '在的，随时可以看', { create_time: T0 + 2000 }),
    msgRow('M13', 'S_A1', 'A1', 'goods', 'G1', 'U1', 'U2', '我下午六点后有空', { create_time: T0 + 3000 }),
    msgRow('M14', 'S_A1', 'A1', 'goods', 'G1', 'U2', 'U1', '好的，南门见', { create_time: T0 + 4000 }),
    msgRow('M15', 'S_A1', 'A1', 'goods', 'G1', 'U1', 'U2', '加我微信 13812345678',
      { create_time: T0 + 5000, blocked: 1, block_reason: '微信号、手机号', read_flag: 1 }),
    msgRow('M21', 'S_A2', 'A2', 'want', 'W1', 'U2', 'U3', '加湿器还要吗？', { create_time: T0 + 1000 }),
    msgRow('M22', 'S_A2', 'A2', 'want', 'W1', 'U3', 'U2', '要的，多少钱', { create_time: T0 + 2500 }),
    msgRow('M31', 'S_A3', 'A3', 'goods', 'G2', 'U3', 'U1', '这条会话不该被李四看到', { create_time: T0 + 1500 })
  ]);
}

/* ==================== A. 路由与鉴权 ==================== */

const EXPECT_ACTIONS = [
  'chat.ensureSession', 'chat.listSessions', 'chat.getSession',
  'chat.listMessages', 'chat.send', 'chat.pushSystem',
  'chat.unreadCount', 'chat.markRead', 'chat.exportSession',
  /* P6 新增：非申请类会话 ensureConv + 会话管理五 action */
  'chat.ensureConv', 'chat.togglePin', 'chat.toggleMute',
  'chat.removeSession', 'chat.markUnread', 'chat.markAllRead'
];

const LOGIN_ACTIONS = EXPECT_ACTIONS.slice();

async function scenarioRouting() {
  group('A. 路由与鉴权基线');

  eq(msg.actions.slice().sort(), EXPECT_ACTIONS.slice().sort(), 'msg 的 action 清单应与客户端 ROUTES 完全一致');
  eq(msg.actions.length, 15, 'msg 应挂载 15 个 action（P6 后 chat 组 9→15）');
  eq(coin.actions.slice().sort(), ['coin.exchange', 'coin.grant', 'coin.log', 'coin.myExchanges', 'coin.rank', 'coin.reward', 'coin.rules', 'coin.saveRule', 'coin.spend', 'coin.touch', 'exchange.alerts', 'exchange.listAll', 'exchange.redeem', 'exchange.ship', 'gift.create', 'gift.list', 'gift.listAll', 'gift.remove', 'gift.update'], 'coin 的 action 清单（P3 加 gift.list，P9 加礼品与订单管理端 6 个，V2-plan.2 D6 规则引擎加 grant/rules/saveRule/spend/touch 5 个，商家权益加 myExchanges/alerts/redeem 3 个，基线随扩容同步更新）');

  const unknown = await M.call(OA, 'chat.sendMessage', {});
  eq(unknown.code, CODE.PARAM_INVALID, '未知 action 应报参数错误');
  ok(String(unknown.msg).indexOf('不支持的 action') > -1, '未知 action 的文案应说明不支持');

  for (let i = 0; i < LOGIN_ACTIONS.length; i++) {
    const action = LOGIN_ACTIONS[i];
    const extra = action === 'chat.ensureSession' || action === 'chat.send' || action === 'chat.ensureConv'
      ? { payload: {} }
      : action === 'chat.markAllRead'
        ? { userId: 'U_A' }
        : { sessionId: 'S_A1' };
    await M.reject('', action, extra, CODE.NOT_LOGIN, '请先登录', '未登录调 ' + action);
  }

  /* 普通用户不能推系统消息：那等于允许伪造「双方已成交」 */
  await M.reject(OA, 'chat.pushSystem', { sessionId: 'S_A1', content: '伪造的系统通知' },
    CODE.NO_PERMISSION, '需要管理员权限', '普通用户推系统消息');

  /* 非会话当事方读不到私聊 */
  seedApplies();
  seedMessages();
  await M.reject(OC, 'chat.getSession', { sessionId: 'S_A1' }, CODE.NO_PERMISSION, null, '第三人读他人会话');
  await M.reject(OC, 'chat.listMessages', { sessionId: 'S_A1' }, CODE.NO_PERMISSION, null, '第三人拉他人消息');
  await M.reject(OC, 'chat.markRead', { sessionId: 'S_A1' }, CODE.NO_PERMISSION, null, '第三人标记他人会话已读');
  await M.reject(OC, 'chat.exportSession', { sessionId: 'S_A1' }, CODE.NO_PERMISSION, null, '第三人导出他人聊天');
}

/* ==================== B. 建会话 ==================== */

async function scenarioEnsureSession() {
  group('B. chat.ensureSession');

  seedApplies();

  await M.reject(OA, 'chat.ensureSession', { payload: {} }, CODE.PARAM_INVALID, '缺少申请编号', '缺申请编号');
  await M.reject(OA, 'chat.ensureSession', { payload: { apply_id: 'A_NOT_EXIST' } },
    CODE.NOT_FOUND, '申请记录不存在', '不存在的申请');
  await M.reject(OC, 'chat.ensureSession', { payload: { apply_id: 'A1' } },
    CODE.NO_PERMISSION, null, '第三人给别人的申请建会话');

  const exists = await M.succeed(OA, 'chat.ensureSession', { payload: { apply_id: 'A1' } }, '已建会话直接返回');
  eq(exists.session_id, 'S_A1', '已有会话应原样返回 session_id');
  eq(exists.created, false, '已有会话不该重复创建');
  eq(sb.dump('messages', { session_id: 'S_A1' }).length, 0, '已有会话不该补写系统消息');

  const created = await M.succeed(OB, 'chat.ensureSession', { payload: { apply_id: 'A4' } }, '首次建会话');
  eq(created.session_id, 'S_A4', 'session_id 规则应为 S_ + apply_id');
  eq(created.created, true, '首次建会话应标记 created');
  eq(sb.one('applies', 'A4').session_id, 'S_A4', 'apply 行应回写 session_id');

  const rows = sb.dump('messages', { session_id: 'S_A4' });
  eq(rows.length, 1, '建会话应写入一条系统提示');
  eq(rows[0].type, 'system', '首条消息应为系统消息');
  eq(rows[0].from_user_id, 'system', '系统消息的发送方');
  ok(rows[0].content.indexOf('达成置换意向') > -1, '首条消息应承担安全提示职责');
  ok(rows[0].content.indexOf('勿线上转账') > -1, '安全提示应包含禁止线上转账');

  const logs = sb.dump('operation_logs', { action: 'im.ensureSession' });
  eq(logs.length, 1, '建会话应留痕（重复进入不重复记）');
}

/* ==================== C. 会话列表 ==================== */

async function scenarioListSessions() {
  group('C. chat.listSessions');

  seedApplies();
  seedMessages();

  const mine = await M.succeed(OB, 'chat.listSessions', {}, '李四的会话列表');
  eq(mine.total, 2, '只应返回我参与的两个会话');
  eq(mine.list.map(function (s) { return s.session_id; }), ['S_A1', 'S_A2'], '按最后一条消息倒序');

  const s1 = mine.list[0];
  eq(s1.apply_id, 'A1', '会话应回链申请');
  eq(s1.apply_status, 'agreed', '会话带申请状态');
  eq(s1.post_type, 'goods', '会话带帖子类型');
  eq(s1.post_title, '九成新婴儿推车', '会话带帖子标题');
  eq(s1.post_status, 'open', '会话带帖子当前状态');
  eq(s1.post_cover_text, '九', '封面字取标题首字');
  eq(s1.peer_id, 'U1', '对端用户 id');
  eq(s1.peer_name, '张三', '对端昵称');
  eq(s1.peer_avatar, 'a1', '对端头像');
  eq(s1.last_content, '[消息已被安全拦截]', '最后一条是被拦截内容时，列表只显示占位文案');
  eq(s1.unread, 2, '未读数只算对方发来、未读、非系统、未被拦截的消息');
  ok(s1.last_time_text.length > 0, '最后消息时间应渲染文案');

  const raw = sb.dump('messages', { session_id: 'S_A1' });
  const last = raw.filter(function (m) { return m._id === 'M15'; })[0];
  eq(last.blocked, 1, '种子里的引流消息确实是 blocked');

  /* 上面那条断言故意暴露一个细节：blocked 消息的原文在 last_content 里被替换成了
     「[消息已被安全拦截]」—— 下面确认它真的被替换了 */
  eq(s1.last_content.indexOf('[消息已被安全拦截]'), 0, '列表里的被拦截消息应显示占位文案');

  const byPeer = await M.succeed(OB, 'chat.listSessions', { query: { keyword: '张三' } }, '按对端昵称搜索');
  eq(byPeer.list.map(function (s) { return s.session_id; }), ['S_A1'], '关键词命中 peer_name');

  const byTitle = await M.succeed(OB, 'chat.listSessions', { query: { keyword: '加湿器' } }, '按帖子标题搜索');
  eq(byTitle.list.map(function (s) { return s.session_id; }), ['S_A2'], '关键词命中 post_title');

  const paged = await M.succeed(OB, 'chat.listSessions', { query: { page: 1, pageSize: 1 } }, '会话分页');
  eq(paged.list.length, 1, '分页返回一条');
  eq(paged.total, 2, '分页 total 为全量');
  eq(paged.hasMore, true, '还有下一页');

  /* 伪造 userId 无效 */
  const forged = await M.succeed(OB, 'chat.listSessions', { userId: 'U3' }, '伪造 userId 查王五的会话');
  eq(forged.list.map(function (s) { return s.session_id; }), ['S_A1', 'S_A2'], 'userId 参数应被忽略');
}

/* ==================== D. 会话详情与消息分页 ==================== */

async function scenarioSessionDetail() {
  group('D. chat.getSession / listMessages');

  seedApplies();
  seedMessages();

  const detail = await M.succeed(OB, 'chat.getSession', { sessionId: 'S_A1' }, '李四读会话详情');
  eq(detail.apply.id, 'A1', '详情带申请行');
  eq(detail.peer.user_id, 'U1', '对端 user_id');
  eq(detail.peer.nickName, '张三', '对端昵称');
  eq(detail.post.id, 'G1', '关联帖子');
  eq(detail.post.status_text, '待置换', '帖子状态应渲染成文案');
  eq(detail.messages.length, 5, '应带回全部消息');

  await M.reject(OA, 'chat.getSession', { sessionId: 'S_NOT_EXIST' },
    CODE.NOT_FOUND, '会话不存在', '读不存在的会话');
  await M.reject(OA, 'chat.getSession', {}, CODE.PARAM_INVALID, '缺少会话参数', '缺会话参数');

  const page1 = await M.succeed(OB, 'chat.listMessages', { sessionId: 'S_A1', query: { page: 1, pageSize: 2 } }, '第一页');
  eq(page1.list.map(function (m) { return m.id; }), ['M14', 'M15'], '倒序分页后页内按时间正序');
  eq(page1.total, 5, '消息总量');
  eq(page1.hasMore, true, '第一页还有更多');

  const page2 = await M.succeed(OB, 'chat.listMessages', { sessionId: 'S_A1', query: { page: 2, pageSize: 2 } }, '第二页');
  eq(page2.list.map(function (m) { return m.id; }), ['M12', 'M13'], '第二页回到更早两条');

  const page3 = await M.succeed(OB, 'chat.listMessages', { sessionId: 'S_A1', query: { page: 3, pageSize: 2 } }, '第三页');
  eq(page3.list.map(function (m) { return m.id; }), ['M11'], '最后一页只剩最早一条');
  eq(page3.hasMore, false, '最后一页没有更多');

  const inc = await M.succeed(OB, 'chat.listMessages', { sessionId: 'S_A1', query: { since: T0 + 3000 } }, '增量拉取');
  eq(inc.list.map(function (m) { return m.id; }), ['M13', 'M14', 'M15'], 'since 只返回该时刻之后的消息');
  eq(inc.since, T0 + 3000, '增量结果回显 since');
  eq(inc.hasMore, false, '增量拉取不分页');

  const empty = await M.succeed(OB, 'chat.listMessages', { sessionId: 'S_EMPTY', query: {} }, '空会话');
  eq(empty.list, [], '空会话返回空列表而不是 404');
  eq(empty.total, 0, '空会话 total 为 0');

  /* 原始消息（服务层会做遮挡）必须保留被拦截内容与 block_reason 供取证 */
  const blockedMsg = page1.list.filter(function (m) { return m.id === 'M15'; })[0];
  eq(blockedMsg.blocked, 1, '接口返回的原始行保留 blocked 标记');
  eq(blockedMsg.block_reason, '微信号、手机号', '保留拦截命中规则');
  eq(blockedMsg.content, '加我微信 13812345678', '原始行保留被拦截内容供举报取证');
}

/* ==================== E. 发送与引流拦截 ==================== */

async function scenarioSend() {
  group('E. chat.send');

  seedApplies();
  seedMessages();

  const sent = await M.succeed(OA, 'chat.send', {
    payload: { session_id: 'S_A1', content: '  明天上午十点南门见  ' }
  }, '张三发消息');
  eq(sent.from_user_id, 'U1', '发送方由服务端按 OPENID 回填');
  eq(sent.to_user_id, 'U2', '接收方由申请双方推导');
  eq(sent.content, '明天上午十点南门见', '内容应去掉首尾空白');
  eq(sent.type, 'text', '默认文本消息');
  eq(sent.blocked, 0, '正常消息不拦截');
  eq(sent.read_flag, 0, '新消息未读');
  eq(sb.one('messages', sent.id).create_time > 0, true, '落库带时间戳');

  /* 伪造双方身份无效 */
  const forged = await M.succeed(OA, 'chat.send', {
    payload: { session_id: 'S_A1', content: '我是王五', from_user_id: 'U3', to_user_id: 'U3' }
  }, '伪造发送方与接收方');
  eq(forged.from_user_id, 'U1', 'payload.from_user_id 应被忽略');
  eq(forged.to_user_id, 'U2', 'payload.to_user_id 应被忽略');

  await M.reject(OC, 'chat.send', { payload: { session_id: 'S_A1', content: '插一句' } },
    CODE.NO_PERMISSION, null, '非当事方发言');
  await M.reject(OA, 'chat.send', { payload: { session_id: 'S_A1', content: '   ' } },
    CODE.PARAM_INVALID, '消息内容不能为空', '空白消息');
  await M.reject(OA, 'chat.send', { payload: { session_id: 'S_A1', content: new Array(102).join('字') } },
    CODE.PARAM_INVALID, '单条消息不超过 100 字', '超长消息');
  await M.reject(OA, 'chat.send', { payload: { session_id: 'S_NOT_EXIST', content: '有人吗' } },
    CODE.NOT_FOUND, '会话不存在', '往不存在的会话发消息');
  await M.reject(OA, 'chat.send', { payload: { content: '没有会话 id' } },
    CODE.PARAM_INVALID, '缺少会话参数', '缺会话 id');

  /* 引流：必须先落库取证，再拒绝 */
  const before = sb.dump('messages', { session_id: 'S_A1' }).length;
  await M.reject(OA, 'chat.send', {
    payload: { session_id: 'S_A1', content: '微信：abc12345，便宜点给你' }
  }, CODE.RISK_BLOCKED, '微信', '微信号引流');

  const after = sb.dump('messages', { session_id: 'S_A1' });
  eq(after.length, before + 1, '被拦截的消息也要落库取证');
  const blockedRow = after[after.length - 1];
  eq(blockedRow.blocked, 1, '命中消息标记 blocked');
  eq(blockedRow.read_flag, 1, '被拦截消息双方都不可读');
  ok(String(blockedRow.block_reason).indexOf('微信') > -1, '记录命中规则名');
  eq(blockedRow.from_user_id, 'U1', '取证行仍记录真实发送方');

  const blockedLogs = sb.dump('operation_logs', { action: 'im.blocked' });
  eq(blockedLogs.length, 1, '拦截应写审计留痕');
  ok(String(blockedLogs[0].detail.hits).indexOf('微信') > -1, '审计里记录命中的规则');

  /* 手机号同样拦得住 */
  await M.reject(OA, 'chat.send', {
    payload: { session_id: 'S_A1', content: '我的手机号 13812345678' }
  }, CODE.RISK_BLOCKED, '手机号', '手机号引流');

  /* 被封禁用户不能发言 */
  sb.seed('user_controls', [{
    _id: 'CTL1', user_id: 'U2', type: 'ban', status: 'effective',
    reason: '测试封禁', end_time: 0, start_time: T0, create_time: T0
  }]);
  await M.reject(OB, 'chat.send', { payload: { session_id: 'S_A1', content: '我还能说话吗' } },
    CODE.CONTROLLED, '测试封禁', '被封禁用户发言');
}

/* ==================== F. 未读与已读 ==================== */

async function scenarioUnread() {
  group('F. chat.unreadCount / markRead');

  seedApplies();
  seedMessages();

  /* 李四的未读：S_A1 的 M11/M13、S_A2 的 M22；M12/M14 是他自己发的；
     M15 被拦截（不计）；系统消息不计 */
  const n1 = await M.succeed(OB, 'chat.unreadCount', {}, '李四的未读数');
  eq(n1, 3, '未读只算对方发来的普通未读消息');

  const n2 = await M.succeed(OA, 'chat.unreadCount', {}, '张三的未读数');
  eq(n2, 3, '张三的未读来自 S_A1 两条 + S_A3 一条');

  const marked = await M.succeed(OB, 'chat.markRead', { sessionId: 'S_A1' }, '标记会话已读');
  eq(marked, 2, '只标记对方发来的未读普通消息');

  const n3 = await M.succeed(OB, 'chat.unreadCount', {}, '已读后的未读数');
  eq(n3, 1, '只清除本会话未读，其他会话仍未读');

  eq(sb.one('messages', 'M12').read_flag, 0, '自己发的消息不被 markRead 改写');
  eq(sb.one('messages', 'M15').read_flag, 1, '被拦截消息保持不可读');

  /* 跨会话：标完另一个会话后未读才清零 */
  const marked2 = await M.succeed(OB, 'chat.markRead', { sessionId: 'S_A2' }, '标记另一个会话');
  eq(marked2, 1, 'S_A2 只有 M22 一条对方未读');
  const n4 = await M.succeed(OB, 'chat.unreadCount', {}, '再次确认');
  eq(n4, 0, '全部会话已读后未读清零');

  await M.reject(OA, 'chat.markRead', { sessionId: 'S_NOT_EXIST' },
    CODE.NOT_FOUND, '会话不存在', '标记不存在的会话');
}

/* ==================== G. 取证导出 ==================== */

async function scenarioExport() {
  group('G. chat.exportSession');

  seedApplies();
  seedMessages();

  const text = await M.succeed(OB, 'chat.exportSession', { sessionId: 'S_A1' }, '投诉人导出聊天取证');
  ok(typeof text === 'string', '导出内容是纯文本');
  ok(text.indexOf('S_A1') > -1, '导出头部带会话 id');
  ok(text.indexOf('共 5 条') > -1, '导出头部带消息总数');
  ok(text.indexOf('我下午六点后有空') > -1, '导出包含正常消息原文');
  ok(text.indexOf('【已拦截:微信号、手机号】') > -1, '导出必须保留被拦截内容与命中规则');
  ok(text.indexOf('加我微信 13812345678') > -1, '导出保留引流原文，供举报取证');

  const asAdmin = await M.succeed(OZ, 'chat.exportSession', { sessionId: 'S_A1' }, '管理员导出');
  ok(asAdmin.indexOf('S_A1') > -1, '管理员也可导出');

  const logs = sb.dump('operation_logs', { action: 'im.export' });
  eq(logs.length, 2, '每次导出都留痕');
  eq(logs[0].operator_id, 'U2', '留痕记录导出人');
}

/* ==================== H. 柚币 ==================== */

async function scenarioCoin() {
  group('H. coin（唯一记账入口）');

  seedUsers();
  seedPosts();
  seedApplies();
  seedMessages();

  /* reward 只允许服务端调用：沙箱里 as('') 即无 OPENID 的云函数上下文 */
  const r1 = await C.succeed('', 'coin.reward', {
    openid: OA, delta: 10, reason: '置换成交奖励', ref_id: 'DEAL_R1'
  }, '服务端发放成交奖励');
  eq(r1.delta, 10, '发放数额');
  eq(r1.balance, 10, '返回变动后余额');
  eq(sb.one('users', 'U1').coins, 10, 'users.coins 必须由 coin 云函数写入');

  const logs = sb.dump('coin_logs', { user_id: 'U1' });
  eq(logs.length, 1, '应写一条流水');
  eq(logs[0].delta, 10, '流水记录变动值');
  eq(logs[0].type, 'reward', '流水类型');
  eq(logs[0].ref_id, 'DEAL_R1', '流水带业务幂等键');
  eq(logs[0].balance_after, 10, '流水记录变动后余额');
  eq(logs[0]._openid, OA, '流水归属目标用户');

  /* 同一 ref_id 重复发放必须幂等 */
  const r2 = await C.succeed('', 'coin.reward', {
    openid: OA, delta: 10, reason: '置换成交奖励', ref_id: 'DEAL_R1'
  }, '重复发放同一笔奖励');
  eq(r2.duplicated, true, '重复的 ref_id 应命中幂等');
  eq(sb.one('users', 'U1').coins, 10, '余额不得再次增加');
  eq(sb.dump('coin_logs', { user_id: 'U1' }).length, 1, '流水不得重复');

  await C.reject('', 'coin.reward', { openid: OA, delta: 0, reason: '零奖励' },
    CODE.PARAM_INVALID, '奖励数值必须为正整数', '零奖励');
  await C.reject('', 'coin.reward', { openid: OA, delta: -5, reason: '负数' },
    CODE.PARAM_INVALID, '奖励数值必须为正整数', '负数奖励');
  await C.reject('', 'coin.reward', { delta: 5, reason: '没有用户' },
    CODE.PARAM_INVALID, '缺少记账用户', '缺目标用户');
  await C.reject('', 'coin.reward', { openid: 'oNobody', delta: 5, reason: '不存在' },
    CODE.NOT_FOUND, '用户不存在', '给不存在的用户发币');

  /* 我的流水 */
  const myLog = await C.succeed(OA, 'coin.log', {}, '张三读我的流水');
  eq(myLog.total, 1, '只返回自己的流水');
  eq(myLog.balance, 10, '返回当前余额');
  ok(myLog.list[0].time_text.length > 0, '流水带时间文案');

  const otherLog = await C.succeed(OB, 'coin.log', {}, '李四读我的流水');
  eq(otherLog.total, 0, '看不到别人的流水');
  eq(otherLog.balance, 0, '李四余额为 0');

  /* 排行：给李四发 20，张三 10 */
  await C.succeed('', 'coin.reward', { openid: OB, delta: 20, reason: '提供周边信息', ref_id: 'NEAR_1' }, '给李四发币');
  const rank = await C.succeed(OA, 'coin.rank', { query: { range: 'week' } }, '本周排行榜');
  eq(rank.range, 'week', '回显时间范围');
  eq(rank.list.map(function (u) { return u.user_id; }), ['U2', 'U1'], '按累计获得降序');
  eq(rank.list[0].nickName, '李四', '榜单带昵称');
  eq(rank.list[0].coins, 20, '榜单累计值');
  eq(rank.me.rank, 2, '我的名次');

  /* 兑换：礼品 G5 单价 6、库存 3 */
  sb.seed('gifts', [
    { _id: 'G5', name: '邻里保温杯', coin: 6, stock: 3, status: 'online', create_time: T0 },
    { _id: 'G6', name: '已下架礼品', coin: 1, stock: 5, status: 'offline', create_time: T0 },
    { _id: 'G7', name: '缺货礼品', coin: 1, stock: 0, status: 'online', create_time: T0 }
  ]);

  const ex = await C.succeed(OA, 'coin.exchange', { payload: { gift_id: 'G5', quantity: 1 } }, '兑换一件礼品');
  eq(ex.balance, 4, '兑换后余额 = 10 - 6');
  eq(ex.order.gift_name, '邻里保温杯', '订单记录礼品名');
  eq(ex.order.coin, 6, '订单记录花费');
  eq(ex.order.quantity, 1, '订单记录数量');
  eq(ex.order.status, 'pending', '兑换订单待发货');
  eq(sb.one('users', 'U1').coins, 4, '扣减落在 users.coins');
  eq(sb.one('gifts', 'G5').stock, 2, '库存同步扣减');
  /* V2-plan.2 D6：兑换扣币经 spendCore（exchange_gift 按礼品定价），
     流水 type='cost'、rule='exchange_gift'、ref_id=订单 id（不再是旧 type='exchange'） */
  const exLog = sb.dump('coin_logs', { user_id: 'U1', rule: 'exchange_gift' });
  eq(exLog.length, 1, '兑换写一条负数流水（经规则引擎 spendCore）');
  eq(exLog[0].delta, -6, '兑换流水为负数');
  eq(exLog[0].type, 'cost', '兑换流水类型为 cost');
  eq(exLog[0].reason, '兑换礼品', '流水 reason 取规则名（兑换礼品）');
  eq(exLog[0].ref_id, ex.order.id, '兑换流水回链订单');

  await C.reject(OA, 'coin.exchange', { payload: { gift_id: 'G5', quantity: 2 } },
    CODE.PARAM_INVALID, '柚币不足', '余额不足');
  await C.reject(OA, 'coin.exchange', { payload: { gift_id: 'G6' } },
    CODE.STATE_INVALID, '礼品已下架', '兑换已下架礼品');
  await C.reject(OA, 'coin.exchange', { payload: { gift_id: 'G7' } },
    CODE.STATE_INVALID, '库存不足', '兑换缺货礼品');
  await C.reject(OA, 'coin.exchange', { payload: { gift_id: 'G_NOT_EXIST' } },
    CODE.NOT_FOUND, '礼品不存在', '兑换不存在的礼品');
  await C.reject(OA, 'coin.exchange', { payload: { gift_id: 'G5', quantity: 99 } },
    CODE.PARAM_INVALID, '单次最多兑换 10 件', '超量兑换');

  /* 被封禁用户不能兑换 */
  sb.seed('user_controls', [{
    _id: 'CTL2', user_id: 'U1', type: 'ban', status: 'effective',
    reason: '测试封禁', end_time: 0, start_time: T0, create_time: T0
  }]);
  await C.reject(OA, 'coin.exchange', { payload: { gift_id: 'G5' } },
    CODE.CONTROLLED, '测试封禁', '被封禁用户兑换');
}

/* ==================== I. 成交奖励接线 ==================== */

async function scenarioDealReward() {
  group('I. 成交确认触发响应方奖励（跨云函数，D6 口径）');

  seedUsers();
  seedPosts();
  seedApplies();
  seedMessages();

  /* 第一步：张三确认，不结算 */
  const first = await P.succeed(OA, 'record.confirmDeal', {
    payload: { apply_id: 'A1', deal_place: '小区南门', remark: '车况良好' }
  }, '张三确认成交');
  eq(first.finished, false, '单方确认不结算');
  eq(sb.callLog.filter(function (x) { return x.name === 'coin'; }).length, 0, '单方确认不发币');

  /* 第二步：李四确认，双方结算 —— 响应方（申请人 from_user_id=张三）仍经
     lib.grant → coin.grant（rule='respond_success'），但该规则暂时关闭，coin 侧返回 granted=false */
  const second = await P.succeed(OB, 'record.confirmDeal', {
    payload: { apply_id: 'A1' }
  }, '李四确认成交');
  eq(second.finished, true, '双方确认后成交');

  const calls = sb.callLog.filter(function (x) { return x.name === 'coin'; });
  eq(calls.length, 1, '仅响应方触发一次 coin 调用（规则开关由 coin 侧裁决）');
  const data = calls[0].data;
  eq(data.action, 'coin.grant', '调用的是 coin.grant（规则引擎入口）');
  eq(data.rule, 'respond_success', '规则键为 respond_success');
  eq(data.openid, OA, '响应方（申请人 from_user_id 张三）为记账对象');
  ok(String(data.ref_id).indexOf('DEAL_') === 0, '携带成交记录幂等键');
  eq(sb.one('users', 'U1').coins, 0, '响应方余额不变（respond_success 暂时关闭）');
  eq(sb.one('users', 'U2').coins, 0, '发布方余额不变（不加分）');
  const dealLog = sb.dump('coin_logs', { user_id: 'U1', rule: 'respond_success' });
  eq(dealLog.length, 0, '不产生成交奖励流水（规则关闭）');

  /* 已完成后再确认应被拦住，不会重复发币 */
  const beforeCalls = sb.callLog.length;
  await P.reject(OA, 'record.confirmDeal', { payload: { apply_id: 'A1' } },
    CODE.STATE_INVALID, '本次交易已完成确认', '成交后重复确认');
  eq(sb.callLog.length, beforeCalls, '重复确认不该再次调用 coin');
}

/* ==================== 入口 ==================== */

async function main() {
  const started = Date.now();
  out('msg 云函数运行时冒烟测试（' + msg.actions.length + ' 个 action）+ coin（'
    + coin.actions.length + ' 个 action）');

  seedUsers(); await scenarioRouting();
  seedUsers(); await scenarioEnsureSession();
  seedUsers(); seedPosts(); await scenarioListSessions();
  seedUsers(); seedPosts(); await scenarioSessionDetail();
  seedUsers(); await scenarioSend();
  seedUsers(); await scenarioUnread();
  seedUsers(); await scenarioExport();
  await scenarioCoin();
  await scenarioDealReward();

  out('\n────────────────────────────────');
  out('通过 ' + passed + ' 项，失败 ' + failures.length + ' 项，耗时 ' + (Date.now() - started) + 'ms');
  if (failures.length) {
    out('\n失败清单：');
    failures.forEach(function (f, i) { out('  ' + (i + 1) + '. ' + f); });
    process.exitCode = 1;
  } else {
    out('全部通过');
  }
}

main().then(function () {
  /* 事件循环排空后自然退出，不调 process.exit 以免丢掉未 flush 的 stdout */
}).catch(function (e) {
  out('\n冒烟测试自身异常：' + (e && e.stack || e));
  process.exitCode = 1;
});
