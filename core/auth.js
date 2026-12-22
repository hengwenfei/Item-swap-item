/**
 * 身份鉴权适配层
 * - 独立模拟模式：分包内简易微信授权 + 手机号校验，模块自生成 user_id
 * - 宿主集成模式：不调用 wx.login、不拉起授权，身份全部来自宿主 url-query（附录D）
 */
const config = require('./config');
const store = require('./store');
const storage = require('./storage');
const util = require('./util');
const socket = require('./socket');
const env = require('./env');

const KEY_USER = 'current_user';
const KEY_API_MODE = 'api_mode';

/** 联调期用 query 显式指定过实时通道时，后端配置不再回退覆盖 */
let pushFromQuery = false;

/** 解析宿主跳转参数 */
function parseHostQuery(query) {
  if (!query) return null;
  const hasIdentity = !!(query.user_id && query.token);
  if (!hasIdentity) return null;
  return {
    user_id: String(query.user_id),
    nickName: query.nickName ? decodeURIComponent(query.nickName) : '邻居用户',
    avatar: query.avatar ? decodeURIComponent(query.avatar) : '',
    phone: query.phone || '',
    token: query.token,
    community_id: query.community_id || '',
    admin_token: query.admin_token || '',
    role: query.role || 'user'
  };
}

/** 校验 apiMode 取值是否合法（mock / cloud）；历史残留的废弃值归一为空，交由上层回落默认值 */
function normalizeApiMode(v) {
  return config.API_MODES.indexOf(v) > -1 ? v : '';
}

/**
 * 云开发不可用（未配 envId / 基础库过旧）时的数据源兜底。
 * 必须放在这里而不是各调用点：query、本地覆盖、环境默认值三条路径共用一道闸。
 * 联调期（debugPanel=true）降级 mock 便于继续开发；生产环境绝不降级——
 * 线上用户看到演示数据比直接报「云服务不可用」更难排查，且会掩盖真实故障。
 * 生产下的云端失败由 core/cloud.js 返回明确错误，启动时另有阻断提示（app.js）。
 */
function guardApiMode(mode) {
  if (mode === config.API_MODE.CLOUD && !env.isCloudAvailable()) {
    return env.isDebugPanel() ? config.API_MODE.MOCK : config.API_MODE.CLOUD;
  }
  return mode;
}

/**
 * 判定数据源模式：query > 本地覆盖 > 环境默认（env.config.js 的 defaultApiMode）
 * 三个来源都要过 guardApiMode：联调期云端不可用时降级 mock；生产保持 cloud，
 * 由 core/cloud.js 返回明确失败原因，避免线上读到演示数据。
 * 生产（debugPanel=false）只认环境默认值：忽略 ?api= 与本地残留的 mock 覆盖，
 * 否则老测试机上的 mx_api_mode=mock 会让线上用户读到本地演示数据。
 */
function resolveApiMode(query) {
  if (!env.isDebugPanel()) {
    const def = normalizeApiMode(env.getDefaultApiMode()) || config.API_MODE.CLOUD;
    return guardApiMode(def);
  }
  const fromQuery = normalizeApiMode(query && query.api);
  if (fromQuery) return guardApiMode(fromQuery);

  const local = normalizeApiMode(storage.get(KEY_API_MODE, ''));
  if (local) return guardApiMode(local);

  const def = normalizeApiMode(env.getDefaultApiMode()) || config.API_MODE.MOCK;
  return guardApiMode(def);
}

function setApiMode(mode) {
  storage.set(KEY_API_MODE, mode);
  store.setRuntime({ apiMode: mode });
}

/**
 * 解析实时通道参数：?push=auto|watch|poll、?ws=wss://host/path
 * 与 ?api= 一样属于联调期覆盖开关，优先级高于后端下发配置。
 */
function resolvePushRuntime(query) {
  const q = query || {};
  const patch = {};
  if (q.push === config.PUSH_MODE.AUTO || q.push === config.PUSH_MODE.SOCKET || q.push === config.PUSH_MODE.POLL) {
    patch.pushMode = q.push;
    pushFromQuery = true;
  }
  if (q.ws) {
    patch.socketUrl = decodeURIComponent(q.ws);
    pushFromQuery = true;
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * 模块初始化（分包首页 onLoad 调用；独立分包不执行主包 app.onLaunch）
 * @param {Object} query 页面 onLoad 参数
 */
function init(query) {
  const q = query || {};
  store.setRuntime({ apiMode: resolveApiMode(q) });
  const pushRuntime = resolvePushRuntime(q);
  if (pushRuntime) store.setRuntime(pushRuntime);

  const hostUser = parseHostQuery(q);
  if (hostUser) {
    // 宿主集成模式
    store.setRuntime({ identityMode: config.IDENTITY_MODE.HOST });
    store.setHostQuery(q);
    store.setUser(hostUser);
    storage.set(KEY_USER, hostUser);
    return Promise.resolve({ mode: 'host', user: hostUser });
  }

  // 独立模拟模式：恢复本地登录态
  store.setRuntime({ identityMode: config.IDENTITY_MODE.SIMULATE });
  const cached = storage.get(KEY_USER, null);
  if (cached && cached.user_id) store.setUser(cached);
  return Promise.resolve({ mode: 'simulate', user: store.getUser() });
}

/**
 * 用后端下发的配置覆盖运行模式（生产环境必须关闭模拟模式）
 *
 * ⚠️ api_mode 不在可覆盖之列，这是自指死锁的修复点：
 *    该键决定「从哪读数据」，而读到它本身就必须先决定从哪读数据。云库里存着
 *    mock 时，客户端先以 cloud 启动 → 调 config.getAll 读到该行 → 把自己降级回
 *    mock → 后台配的 banner/资讯与已导入的种子内容全部读不到；下次启动重复同一
 *    循环，永久锁死。开发者入口切换写进 storage 的值也会被 loadConfig 覆盖回去，
 *    用户无从自救（表象即「界面显示云开发数据、实际读的是 mock」）。
 *    数据源的唯一事实源是 env.config.js 的 defaultApiMode（见该文件头注释），
 *    联调期（debugPanel=true）才允许用 ?api= 或「我的 → 运行模式」覆盖，
 *    生产环境二者一律忽略。
 *    configs 表保留该行仅供后台展示与运维记录，不驱动运行时。
 */
function applyRemoteConfig(moduleConfig) {
  store.setModuleConfig(moduleConfig || {});
  const runMode = (moduleConfig || {}).run_mode;
  // 宿主 query 已注入身份时，强制保持 host，不被配置回退
  if (runMode === config.IDENTITY_MODE.HOST && !store.getHostQuery()) {
    store.setRuntime({ identityMode: config.IDENTITY_MODE.HOST });
  }
  // 实时通道配置：query 显式指定过则不覆盖
  if (!pushFromQuery) {
    const pushMode = (moduleConfig || {}).push_mode;
    if (pushMode === config.PUSH_MODE.AUTO || pushMode === config.PUSH_MODE.SOCKET || pushMode === config.PUSH_MODE.POLL) {
      store.setRuntime({ pushMode: pushMode });
    }
    const socketUrl = (moduleConfig || {}).socket_url;
    if (socketUrl) store.setRuntime({ socketUrl: socketUrl });
  }
}

/**
 * 静默微信授权（wx.login 取 code）。
 * ⚠️ 一键取号登录不走这里：那个 code 由 <button open-type="getPhoneNumber"> 的
 * bindgetphonenumber 回调给出，只能解密手机号，二者不是同一个 code。
 */
function wxLogin() {
  return new Promise(function (resolve, reject) {
    wx.login({
      success: function (res) { resolve(res.code || 'mock_code'); },
      fail: reject
    });
  });
}

/** 模拟模式下的固定验证码（云模式无此概念，码由腾讯云随机生成） */
const MOCK_SMS_CODE = '123456';

/**
 * 验证码校验只在模拟模式做。
 * 云模式的权威校验在 login 云函数里查 sms_codes 集合；客户端再比对一次
 * 等于把真码判成错码（真码本地无从得知）。手机号格式两种模式都要校，
 * 这是纯客户端就能定的事，早失败省一次往返。
 */
function verifyPhoneCode(phone, code) {
  if (!util.isPhone(phone)) return { pass: false, msg: '请输入正确的手机号' };
  if (!store.isMockApi()) return { pass: true, msg: '' };
  if (String(code) !== MOCK_SMS_CODE) return { pass: false, msg: '验证码错误（模拟模式固定为 123456）' };
  return { pass: true, msg: '' };
}

/**
 * 手机号 + 验证码登录/注册：手机号已建档则复用，未建档则新建。
 * code 一律透传给适配层 —— mock 侧忽略它（已在本地校验过），
 * cloud 侧交给服务端核对，谁权威由数据源决定，这里不分支。
 */
function loginByPhone(payload, userApi) {
  const check = verifyPhoneCode(payload.phone, payload.code);
  if (!check.pass) return Promise.resolve(util.fail(1001, check.msg));
  return userApi.loginByPhone({
    phone: payload.phone,
    code: String(payload.code || ''),
    nickName: payload.nickName || '邻居' + String(payload.phone).slice(-4),
    avatar: payload.avatar || ''
  });
}

/** 退出登录（仅模拟模式提供入口） */
function logout() {
  socket.close();
  storage.remove(KEY_USER);
  store.setUser(null);
}

function persistUser(user) {
  store.setUser(user);
  if (user) storage.set(KEY_USER, user);
}

function getUser() {
  return store.getUser();
}

function isLogin() {
  return !!(store.getUser() && store.getUser().user_id);
}

function getToken() {
  const u = store.getUser();
  return u ? (u.token || '') : '';
}

/** 手机号是否已校验 */
function isPhoneVerified() {
  const u = store.getUser();
  return !!(u && util.isPhone(u.phone));
}

/**
 * 登录守卫：未登录时按模式引导
 * @returns {Promise<Object>} 已登录返回 user；否则跳转登录页并 reject
 */
function requireLogin() {
  const user = store.getUser();
  if (user && user.user_id) return Promise.resolve(user);
  if (store.isHost()) {
    util.toast('身份校验失败，请从宿主重新进入模块');
    return Promise.reject(util.fail(1401, '缺少宿主身份参数'));
  }
  wx.navigateTo({ url: config.ROUTE.login });
  return Promise.reject(util.fail(1401, '请先登录'));
}

/** 手机号校验守卫（发布/申请前置条件） */
function requirePhone() {
  return requireLogin().then(function (user) {
    if (util.isPhone(user.phone)) return user;
    util.toast(store.cfg('text_need_phone', '完成手机号校验后即可发布与申请置换。'));
    if (store.isSimulate()) {
      wx.navigateTo({ url: config.ROUTE.login + '?step=phone' });
    }
    return Promise.reject(util.fail(1402, '未完成手机号校验'));
  });
}

/** 回跳宿主（附录D 前端契约第 6 条） */
function backToHost() {
  const route = store.getRuntime().hostBackRoute;
  if (!route) {
    wx.navigateBack({ delta: 1 });
    return;
  }
  wx.navigateTo({
    url: route,
    fail: function () { wx.navigateBack({ delta: 1 }); }
  });
}

/**
 * 页面入口登录守卫（游客模式，审核合规「先逛后登」）：
 * 未登录时 toast 提示并跳登录页，返回 false；已登录返回 true。
 * 用于发布 / 切换小区 / 兑换等页面入口的同步拦截（区别于服务层异步的 requireLogin）。
 */
function guestGuard(tip) {
  if (isLogin()) return true;
  util.toast(tip || '该操作需要登录');
  setTimeout(function () {
    wx.navigateTo({ url: config.ROUTE.login });
  }, 600);
  return false;
}

module.exports = {
  MOCK_SMS_CODE: MOCK_SMS_CODE,
  KEY_USER: KEY_USER,
  parseHostQuery: parseHostQuery,
  resolveApiMode: resolveApiMode,
  resolvePushRuntime: resolvePushRuntime,
  setApiMode: setApiMode,
  init: init,
  applyRemoteConfig: applyRemoteConfig,
  wxLogin: wxLogin,
  verifyPhoneCode: verifyPhoneCode,
  loginByPhone: loginByPhone,
  logout: logout,
  persistUser: persistUser,
  getUser: getUser,
  isLogin: isLogin,
  getToken: getToken,
  isPhoneVerified: isPhoneVerified,
  requireLogin: requireLogin,
  requirePhone: requirePhone,
  guestGuard: guestGuard,
  backToHost: backToHost
};
