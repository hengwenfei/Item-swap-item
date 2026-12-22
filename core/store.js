/**
 * 分包内轻量全局状态（替代主包 app.globalData，独立分包不可依赖主包）
 * 保存：运行时模式、当前用户、定位、后端下发的模块配置
 */
const config = require('./config');
const util = require('./util');

const state = {
  initialized: false,
  runtime: util.deepClone(config.LOCAL_RUNTIME),
  user: null,          // { user_id, nickName, avatar, phone, token, community_id, role }
  location: null,      // { longitude, latitude, time }
  moduleConfig: {},    // config_key -> config_value
  moduleSwitch: true,
  hostQuery: null      // 宿主跳转传入的原始 query
};

const listeners = [];

function emit() {
  listeners.forEach(function (fn) {
    try { fn(state); } catch (e) { /* 忽略订阅方异常 */ }
  });
}

function subscribe(fn) {
  if (typeof fn === 'function') listeners.push(fn);
  return function () {
    const i = listeners.indexOf(fn);
    if (i > -1) listeners.splice(i, 1);
  };
}

function getState() {
  return state;
}

function setRuntime(patch) {
  Object.assign(state.runtime, patch || {});
  emit();
}

function getRuntime() {
  return state.runtime;
}

function isSimulate() {
  return state.runtime.identityMode === config.IDENTITY_MODE.SIMULATE;
}

function isHost() {
  return state.runtime.identityMode === config.IDENTITY_MODE.HOST;
}

function isMockApi() {
  return state.runtime.apiMode === config.API_MODE.MOCK;
}

function isCloudApi() {
  return state.runtime.apiMode === config.API_MODE.CLOUD;
}

/** 当前数据源标识，供适配层分发与调试页展示 */
function getApiMode() {
  return state.runtime.apiMode || config.API_MODE.MOCK;
}

function setUser(user) {
  state.user = user || null;
  emit();
}

function getUser() {
  return state.user;
}

function getUserId() {
  return state.user ? state.user.user_id : '';
}

function setLocation(loc) {
  state.location = loc || null;
  emit();
}

function getLocation() {
  return state.location;
}

/** 写入后端下发的模块配置 */
function setModuleConfig(map) {
  state.moduleConfig = Object.assign({}, state.moduleConfig, map || {});
  const sw = state.moduleConfig.module_switch;
  state.moduleSwitch = sw === undefined ? true : String(sw) === '1';
  emit();
}

function getModuleConfig() {
  return state.moduleConfig;
}

/** 读取单个配置项，缺省回落到本地默认文案/常量 */
function cfg(key, def) {
  const v = state.moduleConfig[key];
  if (v === undefined || v === null || v === '') return def;
  return v;
}

function cfgInt(key, def) {
  const n = parseInt(cfg(key, def), 10);
  return isNaN(n) ? def : n;
}

function setHostQuery(q) {
  state.hostQuery = q || null;
}

function getHostQuery() {
  return state.hostQuery;
}

function setInitialized(v) {
  state.initialized = !!v;
}

function isInitialized() {
  return state.initialized;
}

/**
 * 发布成功后的一次性跳转意图：switchTab 不能带参，
 * 由首页 / 邻里帮 onShow 消费后清空（不落持久化，避免隔次进页误跳）。
 * @param {Object|null} nav { seg:'feed'|'news' } 或 { block:'dazi'|'swap', tab:'idle'|'want' }
 */
function setPendingNav(nav) {
  state.pendingNav = nav || null;
}

/** 取出并清空 pendingNav */
function takePendingNav() {
  const nav = state.pendingNav || null;
  state.pendingNav = null;
  return nav;
}

/** 重置（模拟模式退出登录） */
function reset() {
  state.user = null;
  state.location = null;
  state.moduleConfig = {};
  state.moduleSwitch = true;
  state.initialized = false;
  state.hostQuery = null;
  state.runtime = util.deepClone(config.LOCAL_RUNTIME);
  emit();
}

module.exports = {
  subscribe: subscribe,
  getState: getState,
  setRuntime: setRuntime,
  getRuntime: getRuntime,
  isSimulate: isSimulate,
  isHost: isHost,
  isMockApi: isMockApi,
  isCloudApi: isCloudApi,
  getApiMode: getApiMode,
  setUser: setUser,
  getUser: getUser,
  getUserId: getUserId,
  setLocation: setLocation,
  getLocation: getLocation,
  setModuleConfig: setModuleConfig,
  getModuleConfig: getModuleConfig,
  cfg: cfg,
  cfgInt: cfgInt,
  setHostQuery: setHostQuery,
  getHostQuery: getHostQuery,
  setInitialized: setInitialized,
  isInitialized: isInitialized,
  setPendingNav: setPendingNav,
  takePendingNav: takePendingNav,
  reset: reset
};
