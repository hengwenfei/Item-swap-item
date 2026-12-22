/**
 * 实时推送服务（IM 消息事件分发 + 离线触达）
 *
 * 分层职责：
 *  - core/socket.js 只管传输（连接、心跳、重连、原始帧）
 *  - 本层把帧翻译成业务事件：新消息 / 已读回执 / 会话变更 / 通道状态
 *  - 页面只订阅本层，不直接接触 socket，也不关心底层是长连接还是轮询
 *
 * 降级策略：长连接不可用时 socket.shouldPoll() 为 true，页面据此开启增量轮询；
 * 轮询拿到的新消息统一走 dispatchMessage()，与推送帧共用同一条分发路径，
 * 因此页面渲染逻辑无需区分消息来源。
 */
const config = require('../core/config');
const store = require('../core/store');
const socket = require('../core/socket');
const subscribe = require('../core/subscribe');
const chatService = require('./chat.service');

const RT = config.REALTIME;

let started = false;
let activeSessionId = '';   // 当前正在浏览的会话，避免给自己弹站内通知
let offSocket = null;       // socket 事件解绑函数集合

const msgListeners = [];
const readListeners = [];
const sessionListeners = [];
const stateListeners = [];
const badgeListeners = [];

const lastNotifyAt = {};    // session_id -> 时间戳，站内通知去抖

function addListener(arr, fn) {
  if (typeof fn !== 'function') return function () { };
  arr.push(fn);
  return function () { removeListener(arr, fn); };
}

function removeListener(arr, fn) {
  const i = arr.indexOf(fn);
  if (i > -1) arr.splice(i, 1);
}

function dispatch(arr, payload) {
  arr.slice().forEach(function (fn) {
    try { fn(payload); } catch (e) { /* 单个订阅方异常不影响其它订阅方 */ }
  });
}

/* ---------------- 事件处理 ---------------- */

/**
 * 处理一条新消息（推送帧与轮询增量共用）
 * @param {Object} payload { session_id, message, to_user_id }
 */
function handleMessage(payload) {
  const p = payload || {};
  const raw = p.message || p.msg || p;
  if (!raw || !raw.id) return;

  const me = store.getUserId();
  // 服务端可能按会话广播，非本人的消息直接丢弃
  if (p.to_user_id && me && String(p.to_user_id) !== String(me)) return;

  const msg = chatService.decorate(raw, me);
  dispatch(msgListeners, { session_id: p.session_id || msg.session_id, message: msg });

  notifyIfBackground(p.session_id || msg.session_id, msg);
  refreshBadge();
}

/** 对端已读回执：只透传给正在看这个会话的页面 */
function handleRead(payload) {
  const p = payload || {};
  dispatch(readListeners, { session_id: p.session_id, user_id: p.user_id });
}

/** 会话状态变化（申请被同意、成交确认等）：列表页需要重排 */
function handleSession(payload) {
  dispatch(sessionListeners, payload || {});
  refreshBadge();
}

/** 通道状态变化：页面据此启停轮询定时器 */
function handleState(payload) {
  dispatch(stateListeners, Object.assign({}, payload || {}, {
    shouldPoll: socket.shouldPoll(),
    pollInterval: socket.pollInterval()
  }));
}

/**
 * 离线触达：不在当前会话页时写一条站内通知（可跳转回会话）
 * 同一会话 3 秒内只写一条，避免连续对话刷爆通知列表
 */
function notifyIfBackground(sessionId, msg) {
  if (!sessionId || !msg || msg.hidden) return;
  if (sessionId === activeSessionId) return;
  if (msg.is_self || msg.is_system) return;

  const now = Date.now();
  if (lastNotifyAt[sessionId] && now - lastNotifyAt[sessionId] < RT.NOTIFY_DEBOUNCE_MS) return;
  lastNotifyAt[sessionId] = now;

  const text = msg.blocked ? chatService.BLOCKED_TEXT : (msg.content || '');
  if (!text) return;

  subscribe.notify({
    user_id: store.getUserId(),
    type: 'chat_message',
    title: '收到新的协商消息',
    content: text.slice(0, 30),
    route: config.ROUTE.chat + '?session_id=' + sessionId,
    biz_id: sessionId
  }).catch(function () { /* 通知失败不影响聊天 */ });

  dispatch(badgeListeners, { type: 'notice' });
}

/* ---------------- 生命周期 ---------------- */

function start() {
  if (started) return;
  started = true;
  offSocket = [
    socket.on(socket.EVT.MESSAGE, handleMessage),
    socket.on(socket.EVT.READ, handleRead),
    socket.on(socket.EVT.SESSION, handleSession),
    socket.on(socket.EVT.NOTICE, handleSession),
    socket.on(socket.EVT.STATE, handleState)
  ];
  socket.connect();
}

function stop() {
  if (!started) return;
  started = false;
  (offSocket || []).forEach(function (off) { if (typeof off === 'function') off(); });
  offSocket = null;
}

/** 幂等启动：页面首次订阅时调用 */
function ensure() {
  start();
  return true;
}

/**
 * 重建通道：数据源或实时模式变化后调用（mock <-> cloud、socket <-> poll）。
 * 只换连接不动监听，页面订阅关系保持不变。
 */
function restart() {
  socket.close();
  socket.connect();
}

/** 标记当前正在浏览的会话（聊天页 onShow 设置、onHide 清空） */
function setActiveSession(sessionId) {
  activeSessionId = sessionId || '';
  if (activeSessionId) delete lastNotifyAt[activeSessionId];
}

function getActiveSession() {
  return activeSessionId;
}

/* ---------------- 订阅入口（均返回解绑函数） ---------------- */

function onMessage(fn) { ensure(); return addListener(msgListeners, fn); }
function onRead(fn) { ensure(); return addListener(readListeners, fn); }
function onSessions(fn) { ensure(); return addListener(sessionListeners, fn); }
function onState(fn) { ensure(); return addListener(stateListeners, fn); }

/**
 * 角标订阅：订阅方（custom-tab-bar，每个 tab 页一个实例）存在期间保持轮询。
 * watch 可能建连成功却收不到变更，只靠推送帧刷新角标会一直显示旧值；
 * 这里单例轮询兜底，保证未读数最多一个 poll_interval 就能追上。
 * 定时器只在有订阅方时存在，最后一个实例解绑即停。
 */
function onBadge(fn) {
  ensure();
  const off = addListener(badgeListeners, fn);
  startBadgePolling();
  return function () {
    off();
    if (!badgeListeners.length) { stopBadgePolling(); }
  };
}

/* ---------------- 角标 ---------------- */

let badgeTimer = null;

function startBadgePolling() {
  if (badgeTimer) return;
  badgeTimer = setInterval(function () {
    if (!badgeListeners.length) { stopBadgePolling(); return; }
    refreshBadge();
  }, socket.pollInterval());
}

function stopBadgePolling() {
  if (!badgeTimer) return;
  clearInterval(badgeTimer);
  badgeTimer = null;
}

function refreshBadge() {
  return chatService.unreadCount().then(function (res) {
    const n = (res && res.ok) ? (res.data || 0) : 0;
    dispatch(badgeListeners, { type: 'unread', count: n });
    return n;
  }).catch(function () { return 0; });
}

/** 申请订阅消息授权：进入聊天页时调用一次，用户拒绝也不阻塞 */
function askSubscribe() {
  return subscribe.requestSubscribe(['chat_message']).catch(function () { return false; });
}

/* ---------------- 通道信息（调试用） ---------------- */

function isOpen() { return socket.isOpen(); }
function shouldPoll() { return socket.shouldPoll(); }
function pollInterval() { return socket.pollInterval(); }
function describe() { return socket.describe(); }
function isStarted() { return started; }

module.exports = {
  start: start,
  stop: stop,
  ensure: ensure,
  restart: restart,
  setActiveSession: setActiveSession,
  getActiveSession: getActiveSession,
  onMessage: onMessage,
  onRead: onRead,
  onSessions: onSessions,
  onState: onState,
  onBadge: onBadge,
  dispatchMessage: handleMessage,
  refreshBadge: refreshBadge,
  askSubscribe: askSubscribe,
  isOpen: isOpen,
  shouldPoll: shouldPoll,
  pollInterval: pollInterval,
  describe: describe,
  isStarted: isStarted
};
