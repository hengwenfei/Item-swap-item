/**
 * 实时推送通道（IM）
 *
 * 传输无关的事件通道：业务层只订阅事件，不关心消息来自 watch、长连接还是本地模拟。
 *  - cloud 模式（P6）：微信云开发不支持自建 WebSocket（dev-plan-v2 R1），
 *    走 wx.cloud.database().collection('messages').watch() 实时推送；
 *    建连超时 / onError / 超过退避上限都自动降级为 since 增量轮询兜底
 *  - 历史逃生通道：配置了 socket_url 时回落 wx.connectSocket（仅联调用，带心跳与指数退避）
 *  - mock 数据源：内存本地通道，由 Mock 数据层通过 emitLocal 注入帧，便于无后端验证
 *  - pushMode=poll：不建连接，通道置为 POLL 态，页面据此启用增量轮询兜底
 *
 * 降级规则：通道未处于 OPEN 态时 shouldPoll() 返回 true，页面自动切到轮询，
 * 连接恢复后通过 STATE 事件通知页面停掉轮询，保证任何时刻只有一种拉取方式在跑。
 *
 * 服务端帧格式：{ "type": "chat_message", "data": {...} }，心跳帧 { "type": "ping" } / "pong"。
 * watch 帧在 onChange 内归一为同款 MESSAGE 帧：{ session_id, message, to_user_id }。
 */
const config = require('./config');
const store = require('./store');
const util = require('./util');

/** 通道事件类型 */
const EVT = {
  MESSAGE: 'chat_message',  // 新消息（对端发来 / 系统消息）
  READ: 'chat_read',        // 对端已读回执
  SESSION: 'chat_session',  // 会话状态变化（申请被同意、成交确认等）
  NOTICE: 'notice',         // 其它业务通知
  STATE: 'push_state'       // 通道自身状态变化
};

/** 通道状态 */
const STATE = {
  IDLE: 'idle',           // 未初始化
  CONNECTING: 'connecting',
  OPEN: 'open',           // 推送可用，页面无需轮询
  CLOSED: 'closed',       // 断开中（含重连等待），页面需轮询兜底
  POLL: 'poll'            // 明确不建长连接，页面轮询
};

const RT = config.REALTIME;

const listeners = {};   // type -> [fn]
let task = null;        // wx SocketTask
let watcher = null;     // wx.cloud Watcher（P6 实时通道）
let state = STATE.IDLE;
let channel = 'none';   // watch | socket | local | none
let manualClosed = false;
let retryCount = 0;
let hbTimer = null;
let retryTimer = null;
let reconnectTo = '';   // 重连目标：'watch' | 'socket'

/* ---------------- 事件总线 ---------------- */

/**
 * 订阅通道事件
 * @returns {Function} 取消订阅函数
 */
function on(type, fn) {
  if (!type || typeof fn !== 'function') return function () { };
  if (!listeners[type]) listeners[type] = [];
  listeners[type].push(fn);
  return function () { off(type, fn); };
}

function off(type, fn) {
  const arr = listeners[type];
  if (!arr) return;
  const i = arr.indexOf(fn);
  if (i > -1) arr.splice(i, 1);
}

function emit(type, data) {
  const arr = listeners[type];
  if (!arr || !arr.length) return;
  arr.slice().forEach(function (fn) {
    try { fn(data, type); } catch (e) { /* 订阅方异常不影响通道 */ }
  });
}

function setState(next) {
  if (state === next) return;
  state = next;
  emit(EVT.STATE, { state: state, channel: channel, shouldPoll: shouldPoll() });
}

/* ---------------- 状态查询 ---------------- */

function getState() {
  return state;
}

function getChannel() {
  return channel;
}

/** 推送是否可用 */
function isOpen() {
  return state === STATE.OPEN;
}

/** 页面是否需要启用增量轮询兜底 */
function shouldPoll() {
  return state !== STATE.OPEN;
}

/** 轮询间隔（后端可下发 poll_interval 覆盖，带下限保护） */
function pollInterval() {
  const n = store.cfgInt('poll_interval', RT.POLL_INTERVAL_MS);
  return Math.max(RT.POLL_MIN_INTERVAL_MS, n);
}

/** 通道快照，供「我的-运行模式」排查 */
function describe() {
  return {
    state: state,
    channel: channel,
    pushMode: resolveMode(),
    retryCount: retryCount,
    shouldPoll: shouldPoll(),
    pollInterval: pollInterval(),
    watcher: !!watcher,
    socketUrl: maskUrl(resolveSocketUrl())
  };
}

/** 隐藏 url 上的 token，避免日志与截图泄露 */
function maskUrl(url) {
  return String(url || '').replace(/token=[^&]*/g, 'token=***');
}

/* ---------------- 模式与地址解析 ---------------- */

/** 通道模式：query/运行时 > 后端配置 > auto */
function resolveMode() {
  const rt = store.getRuntime().pushMode;
  if (rt === config.PUSH_MODE.SOCKET || rt === config.PUSH_MODE.POLL) return rt;
  const fromCfg = store.cfg('push_mode', config.PUSH_MODE.AUTO);
  if (fromCfg === config.PUSH_MODE.SOCKET || fromCfg === config.PUSH_MODE.POLL) return fromCfg;
  return config.PUSH_MODE.AUTO;
}

function resolveSocketUrl() {
  const user = store.getUser();
  if (!user || !user.user_id) return '';
  const rt = store.getRuntime();
  const base = rt.socketUrl || store.cfg('socket_url', '');
  if (!base) return '';
  const qs = util.buildQuery({
    user_id: user.user_id,
    token: user.token || '',
    module: 'exchange'
  });
  return base + (base.indexOf('?') > -1 ? '&' : '?') + qs;
}

/* ---------------- 心跳 ---------------- */

function startHeartbeat() {
  stopHeartbeat();
  hbTimer = setInterval(function () {
    if (!task || state !== STATE.OPEN) { stopHeartbeat(); return; }
    try {
      task.send({
        data: JSON.stringify({ type: 'ping', data: { ts: Date.now() } }),
        fail: function () { stopHeartbeat(); }
      });
    } catch (e) {
      stopHeartbeat();
    }
  }, RT.SOCKET_HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
}

/* ---------------- 帧处理 ---------------- */

function handleFrame(raw) {
  if (!raw) return;
  let frame = raw;
  if (typeof raw === 'string') {
    if (raw === 'pong') return;
    try { frame = JSON.parse(raw); } catch (e) { return; }
  }
  if (!frame || typeof frame !== 'object') return;
  const type = frame.type || frame.event || '';
  if (!type || type === 'ping' || type === 'pong') return;
  emit(type, frame.data === undefined ? frame.payload : frame.data);
}

/* ---------------- 连接管理 ---------------- */

function safeClose(sock) {
  if (!sock) return;
  try { sock.close({ code: 1000 }); } catch (e) { /* 已关闭时忽略 */ }
}

/**
 * 建立推送通道（bootstrap 启动完成、身份就绪后调用；幂等）
 * @returns {Promise<boolean>} 调用返回时推送是否已可用
 */
function connect() {
  manualClosed = false;

  const mode = resolveMode();
  if (mode === config.PUSH_MODE.POLL) {
    clearRetry();
    stopHeartbeat();
    closeTask();
    closeWatcher();
    channel = 'none';
    setState(STATE.POLL);
    return Promise.resolve(false);
  }

  if (state === STATE.OPEN || state === STATE.CONNECTING) return Promise.resolve(isOpen());

  // 模拟数据源：不建真实连接，走内存通道，由 Mock 层 emitLocal 注入帧
  if (store.isMockApi() && mode !== config.PUSH_MODE.SOCKET) {
    clearRetry();
    closeTask();
    closeWatcher();
    channel = 'local';
    setState(STATE.OPEN);
    return Promise.resolve(true);
  }

  /* cloud 模式主通道：db watch（P6）。仅配置了历史 socket_url 时才回落 wx.connectSocket 联调 */
  const url = resolveSocketUrl();
  if (url) {
    reconnectTo = 'socket';
    openSocket(url);
    return Promise.resolve(false);
  }

  reconnectTo = 'watch';
  openWatch();
  return Promise.resolve(false);
}

/* ---------------- 云数据库 watch 通道（P6） ---------------- */

function closeWatcher() {
  if (watcher) {
    try { watcher.close(); } catch (e) { /* 已关闭时忽略 */ }
    watcher = null;
  }
}

/**
 * 建立云数据库 watch：监听收件人为本人的消息行变更。
 * 首个 onChange 视为建连成功；建连超时（WATCH_TIMEOUT_MS）/ onError / 超过退避上限
 * 一律降级为 POLL 态，由页面按 since 增量轮询兜底，保证业务可用。
 */
function openWatch() {
  clearRetry();
  closeTask();
  closeWatcher();
  channel = 'watch';
  setState(STATE.CONNECTING);

  let failed = false;
  let opened = false;
  let timeoutTimer = null;

  function failOnce() {
    if (failed) return;
    failed = true;
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    closeWatcher();
    if (manualClosed) { setState(STATE.CLOSED); return; }
    channel = 'none';
    setState(STATE.POLL);
  }

  const db = wx.cloud && typeof wx.cloud.database === 'function' ? wx.cloud.database() : null;
  const user = store.getUser();
  if (!db || !user || !user.user_id) { failOnce(); return; }

  timeoutTimer = setTimeout(function () {
    timeoutTimer = null;
    if (!opened) failOnce();
  }, RT.WATCH_TIMEOUT_MS);

  try {
    watcher = db.collection('messages')
      .where({ to_user_id: user.user_id })
      .watch({
        onChange: function (snapshot) {
          if (failed) return;
          const docs = snapshot && snapshot.docChanges ? snapshot.docChanges : [];
          if (!opened) {
            opened = true;
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
            retryCount = 0;
            /* 「建连成功」不等于「能收到变更」：messages 由云函数写入、客户端无 _openid，
               集合权限一旦不是「所有用户可读」，watch 会正常回调但只返回空快照，
               此后永远收不到新消息。只有初始快照确实带回可见文档时才认定通道可靠；
               否则先留在轮询兜底态，等真实变更到达再切回实时（见下方 else if）。 */
            setState(docs.length ? STATE.OPEN : STATE.POLL);
          } else if (docs.length && state !== STATE.OPEN) {
            setState(STATE.OPEN);
          }
          /* 行变更 → 归一为与长连接/mock 一致的 MESSAGE 帧，push.service 无需感知通道。
             init 是建连时的存量快照，不是新消息，跳过（否则会把历史未读一次性弹成通知）；
             watch 直读文档只有 _id，而业务层统一按 id 消费（与 cloud 侧 lib.pub 的映射一致），
             这里补一次 _id → id，否则 push.service 的「必须有 id」校验会把新消息全部丢弃。 */
          docs.forEach(function (chg) {
            if (!chg || chg.queueType === 'dequeue' || chg.queueType === 'init') return;
            const doc = chg.doc || chg.document || null;
            if (!doc || !doc.session_id) return;
            if (doc.read_flag) return;   // 已读态变更不推送，只投递未读新消息
            const message = doc.id ? doc : Object.assign({}, doc, { id: doc._id });
            emit(EVT.MESSAGE, {
              session_id: message.session_id,
              message: message,
              to_user_id: message.to_user_id
            });
          });
        },
        onError: function () {
          if (failed) return;
          if (!opened) { failOnce(); return; }
          /* 建连后中断：先降级轮询兜底，再按退避尝试重建 */
          closeWatcher();
          if (manualClosed) { setState(STATE.CLOSED); return; }
          channel = 'none';
          setState(STATE.POLL);
          scheduleReconnect();
        }
      });
  } catch (e) {
    watcher = null;
    failOnce();
  }
}

function openSocket(url) {
  clearRetry();
  closeTask();
  channel = 'socket';
  setState(STATE.CONNECTING);

  let sock = null;
  let failed = false;        // 本次连接的失败处理只执行一次
  let live = false;          // 是否已成功建连
  let timeoutTimer = null;   // 建连超时保护

  function failOnce() {
    if (failed) return;
    failed = true;
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    stopHeartbeat();
    safeClose(sock);
    if (task === sock) task = null;
    if (manualClosed) { setState(STATE.CLOSED); return; }
    // 建连阶段就失败：先降级轮询保证业务可用，再由退避重连尝试恢复
    channel = 'none';
    setState(STATE.POLL);
    scheduleReconnect();
  }

  try {
    sock = wx.connectSocket({ url: url, fail: failOnce });
  } catch (e) {
    sock = null;
  }
  if (!sock) { failOnce(); return; }

  task = sock;
  timeoutTimer = setTimeout(function () {
    timeoutTimer = null;
    if (!live) failOnce();
  }, RT.SOCKET_TIMEOUT_MS);

  sock.onOpen(function () {
    if (failed) return;
    live = true;
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    retryCount = 0;
    setState(STATE.OPEN);
    startHeartbeat();
  });

  sock.onMessage(function (res) {
    if (failed) return;
    handleFrame(res && res.data);
  });

  sock.onError(function () {
    if (failed) return;
    if (!live) { failOnce(); return; }
    // 已建连后出错：主动关闭，交由 onClose 走统一重连逻辑
    stopHeartbeat();
    safeClose(sock);
  });

  sock.onClose(function () {
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    stopHeartbeat();
    if (task === sock) task = null;
    setState(STATE.CLOSED);
    if (manualClosed) return;
    scheduleReconnect();
  });
}

function closeTask() {
  const sock = task;
  task = null;
  safeClose(sock);
}

function clearRetry() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}

/** 指数退避重连（watch 与 socket 同一套退避）；超过上限后彻底降级为轮询，避免后台无谓耗电 */
function scheduleReconnect() {
  clearRetry();
  if (manualClosed) return;
  if (retryCount >= RT.SOCKET_MAX_RETRY) {
    channel = 'none';
    setState(STATE.POLL);
    return;
  }
  retryCount += 1;
  const delay = Math.min(RT.SOCKET_RETRY_MAX_MS, RT.SOCKET_RETRY_BASE_MS * Math.pow(2, retryCount - 1));
  retryTimer = setTimeout(function () {
    retryTimer = null;
    if (manualClosed) return;
    if (reconnectTo === 'watch') { openWatch(); return; }
    const url = resolveSocketUrl();
    if (!url) { channel = 'none'; setState(STATE.POLL); return; }
    openSocket(url);
  }, delay);
}

/** 主动关闭通道（退出登录、模块重启） */
function close() {
  manualClosed = true;
  clearRetry();
  stopHeartbeat();
  closeTask();
  closeWatcher();
  retryCount = 0;
  reconnectTo = '';
  channel = 'none';
  setState(STATE.CLOSED);
}

/**
 * 本地注入一帧（仅 Mock 数据源使用）
 * @returns {boolean} 是否已投递（通道非 OPEN 时返回 false，由轮询兜底）
 */
function emitLocal(type, data) {
  if (state !== STATE.OPEN) return false;
  emit(type, data);
  return true;
}

module.exports = {
  EVT: EVT,
  STATE: STATE,
  on: on,
  off: off,
  emit: emit,
  emitLocal: emitLocal,
  connect: connect,
  close: close,
  isOpen: isOpen,
  shouldPoll: shouldPoll,
  getState: getState,
  getChannel: getChannel,
  pollInterval: pollInterval,
  describe: describe,
  resolveSocketUrl: resolveSocketUrl
};
