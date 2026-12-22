/**
 * 邻里私聊服务
 * 会话由 message 按 session_id 派生，session_id = 'S_' + apply_id，双方达成意向后自动建会话。
 * 风控策略（需求 5.2）：引流内容不在本层拦截，交由数据层 / 后端风控落库取证（blocked=1），
 * 本层负责把被拦截消息对双方隐藏，并把风控提示原样透出给用户。
 * P6：非申请类会话（swap 私聊/greet 打招呼/dazi 咨询/sys 系统通知）由 convs 承载，
 * 本层补 ensureConv 与置顶/免打扰/删除/标记未读/全部已读六个会话管理门面；
 * 图片消息（type=image）跳过字数上限，imgSecCheck 一期不接入。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const logger = require('../core/logger');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const configService = require('./config.service');
const userService = require('./user.service');

const BLOCKED_TEXT = '[该消息涉嫌违规引流，已被安全拦截]';

/** 聊天安全提示文案 */
function safetyTip() {
  return Promise.resolve(util.ok(configService.text('text_chat_safety', config.TEXTS.chatSafety)));
}

/** 会话列表 */
function sessions(query) {
  return userService.requireLogin().then(function (me) {
    const q = Object.assign({ page: 1, pageSize: 50 }, query || {});
    return adapters.chat.listSessions(me.user_id, q);
  }).catch(function (e) { return e; });
}

/** 会话详情：含申请状态、关联帖子、对方资料、最近消息 */
function session(sessionId) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    return adapters.chat.getSession(sessionId, me.user_id).then(function (res) {
      if (!res.ok || !res.data) return res;
      res.data.messages = maskList(res.data.messages, me.user_id);
      res.data.safety_tip = configService.text('text_chat_safety', config.TEXTS.chatSafety);
      return res;
    });
  }).catch(function (e) { return e; });
}

/**
 * 历史消息分页（倒序取，返回正序）
 * @param {Object} query
 *   - page / pageSize：常规分页，用于上拉加载更早的消息
 *   - since：毫秒时间戳，只返回该时刻之后的新消息（增量轮询兜底用，此时不分页）
 */
function messages(sessionId, query) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    const q = Object.assign({ page: 1, pageSize: 30 }, query || {});
    return adapters.chat.listMessages(sessionId, me.user_id, q).then(function (res) {
      if (!res.ok || !res.data) return res;
      res.data.list = maskList(res.data.list, me.user_id);
      return res;
    });
  }).catch(function (e) { return e; });
}

/**
 * 发送消息
 * @param {Object} payload { session_id, content, to_user_id }
 */
function send(payload) {
  const p = payload || {};
  return userService.requireLogin().then(function (me) {
    if (!p.session_id) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    const type = p.type === 'image' ? 'image' : 'text';
    const content = String(p.content || '').trim();
    if (!content) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '消息内容不能为空'));
    /* 图片 content 为本地路径或云存储 fileID，跳过字数上限（imgSecCheck 一期不接入） */
    if (type === 'text' && content.length > config.LIMITS.MESSAGE_MAX) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '单条消息不超过 ' + config.LIMITS.MESSAGE_MAX + ' 字'));
    }

    const peer = p.to_user_id ? Promise.resolve(p.to_user_id) : resolvePeer(p.session_id, me.user_id);
    return peer.then(function (toUserId) {
      return adapters.chat.send({
        session_id: p.session_id,
        from_user_id: me.user_id,
        to_user_id: toUserId,
        type: type,
        content: content
      }).then(function (res) {
        if (!res.ok) {
          // 命中风控：数据层已落库取证，这里只把提示透出，不做二次拦截
          if (res.code === errcode.CODE.RISK_BLOCKED) {
            util.toast(res.msg || configService.text('text_forbidden', config.TEXTS.forbidden));
          }
          return res;
        }
        /* 行为流记私聊互动（发送成功且未被风控隐藏才计） */
        action.act('chat', 'user', toUserId);
        return util.ok(decorate(res.data, me.user_id), '已发送');
      });
    });
  }).catch(function (e) { return e; });
}

/** 系统消息（成交提醒、状态变更等），不计未读 */
function pushSystem(sessionId, content, extra) {
  return adapters.chat.pushSystem(sessionId, content, extra).catch(function (e) { return e; });
}

/** 全局未读数（用于首页/我的入口角标） */
function unreadCount() {
  const me = store.getUser();
  if (!me) return Promise.resolve(util.ok(0));
  return adapters.chat.unreadCount(me.user_id)
    .then(function (res) { return util.ok(res && res.ok ? (res.data || 0) : 0); })
    .catch(function () { return util.ok(0); });
}

/** 标记会话已读 */
function markRead(sessionId) {
  const me = store.getUser();
  if (!me || !sessionId) return Promise.resolve(util.ok(0));
  return adapters.chat.markRead(sessionId, me.user_id).catch(function () { return util.ok(0); });
}

/** 确保会话存在（申请被同意后由聊天页兜底调用） */
function ensureSession(applyId) {
  return userService.requireLogin().then(function () {
    if (!applyId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少申请编号'));
    return adapters.chat.ensureSession({ apply_id: applyId });
  }).catch(function (e) { return e; });
}

/** 导出会话取证文本（含被拦截内容，仅管理员/举报流程使用） */
function exportSession(sessionId, reason) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    return adapters.chat.exportSession(sessionId).then(function (res) {
      if (!res.ok) return res;
      logger.write({
        action: logger.ACTION.EXPORT_EVIDENCE,
        target_type: 'session',
        target_id: sessionId,
        remark: '导出聊天记录取证' + (reason ? '：' + reason : ''),
        operator_id: me.user_id
      });
      return res;
    });
  }).catch(function (e) { return e; });
}

/* ================= P6 非申请类会话与会话管理 ================= */

/**
 * 幂等建非申请类会话（swap 私聊 / greet 打招呼 / dazi 咨询），返回 { session_id, created }。
 * 入口：置换详情私聊 / 找搭子咨询 / 邻居主页打招呼，页面拿到 session_id 后跳转聊天页。
 */
function ensureConv(kind, peerId, refId) {
  return userService.requireLogin().then(function (me) {
    if (config.CONV_KINDS.indexOf(kind) < 0) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '会话类型不合法'));
    }
    if (!peerId && kind !== 'sys') {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少对方用户'));
    }
    return adapters.chat.ensureConv({
      kind: kind,
      from_user_id: me.user_id,
      peer_id: peerId || '',
      ref_id: refId || ''
    });
  }).catch(function (e) { return e; });
}

/** 置顶/取消置顶会话（按用户维度 toggle，返回 { on }） */
function togglePin(sessionId) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    return adapters.chat.togglePin(sessionId, me.user_id);
  }).catch(function (e) { return e; });
}

/** 免打扰开关（按用户维度 toggle，返回 { on }） */
function toggleMute(sessionId) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    return adapters.chat.toggleMute(sessionId, me.user_id);
  }).catch(function (e) { return e; });
}

/** 删除会话：列表隐藏 + 对端未读置已读；对方再发新消息时自动恢复 */
function removeSession(sessionId) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    return adapters.chat.removeSession(sessionId, me.user_id);
  }).catch(function (e) { return e; });
}

/** 标记未读：列表强制展示至少 1 条未读（模拟微信列表语义） */
function markUnread(sessionId) {
  return userService.requireLogin().then(function (me) {
    if (!sessionId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少会话参数'));
    return adapters.chat.markUnread(sessionId, me.user_id);
  }).catch(function (e) { return e; });
}

/** 全部标记已读：所有未读消息置已读并清除强制未读，返回 { read, cleared } */
function markAllRead() {
  return userService.requireLogin().then(function (me) {
    return adapters.chat.markAllRead(me.user_id);
  }).catch(function (e) { return e; });
}

/** 由会话反查对端用户 id */
function resolvePeer(sessionId, userId) {
  return adapters.chat.getSession(sessionId, userId).then(function (res) {
    if (res && res.ok && res.data && res.data.apply) {
      const a = res.data.apply;
      return String(a.from_user_id) === String(userId) ? a.to_user_id : a.from_user_id;
    }
    return (res && res.ok && res.data && res.data.peer && res.data.peer.user_id) || '';
  }).catch(function () { return ''; });
}

/** 被拦截消息对双方不可读，仅保留一条安全提示 */
function maskList(list, userId) {
  return (list || []).map(function (m) { return decorate(m, userId); });
}

function decorate(msg, userId) {
  const o = Object.assign({}, msg);
  o.is_self = String(o.from_user_id) === String(userId);
  o.is_system = o.type === 'system';
  o.time_text = util.formatTime(o.create_time);
  if (o.blocked) {
    o.content = o.is_self ? BLOCKED_TEXT : '';
    o.hidden = !o.is_self;
  }
  return o;
}

module.exports = {
  BLOCKED_TEXT: BLOCKED_TEXT,
  safetyTip: safetyTip,
  sessions: sessions,
  session: session,
  messages: messages,
  send: send,
  pushSystem: pushSystem,
  unreadCount: unreadCount,
  markRead: markRead,
  ensureSession: ensureSession,
  exportSession: exportSession,
  ensureConv: ensureConv,
  togglePin: togglePin,
  toggleMute: toggleMute,
  removeSession: removeSession,
  markUnread: markUnread,
  markAllRead: markAllRead,
  decorate: decorate,
  sessionOf: function (applyId) { return 'S_' + applyId; }
};
