/**
 * 环境配置读取器
 *
 * 为什么需要本文件：环境参数（appid / cloudEnv / 默认数据源）的唯一事实源是根目录
 * env.config.js，但 core/* 与 adapters/* 属于共享代码，可能被页面在 app.js onLaunch
 * 之前加载，此时 getApp().globalData.envConfig 尚未就绪。因此这里按
 * 「app.js 注入 → 内置 FALLBACK 兜底」两级取值，保证任何时序下都能拿到可用配置。
 *
 * ⚠️ FALLBACK 由 scripts/apply-env.js 自动从根 env.config.js 的 prod 段改写，
 *    请勿手工编辑该块（改动会在下次执行脚本时被覆盖）。
 */

/** 内置兜底值：与根 env.config.js 的 ENVIRONMENTS.prod 对应 */
const FALLBACK = {
  label: '生产环境（内置兜底）',
  appid: 'wxcac38b1bda7063ab',
  cloudEnv: 'cloud1-d9gkbz6qaccc54044',
  cloudTraceUser: true,
  adminWebUrl: 'https://cloud1-d9gkbz6qaccc54044-1517488180.tcloudbaseapp.com/',
  defaultApiMode: 'cloud',
  debugPanel: false
};

/** 需要对外暴露的字段白名单，避免 app.globalData 注入的多余字段污染 */
const KEYS = [
  'label', 'appid', 'cloudEnv', 'cloudTraceUser',
  'adminWebUrl', 'defaultApiMode', 'debugPanel'
];

let cached = null;
let cloudInited = false;

/** 安全取 App 实例；app.js 尚未执行完或异常路径下可能拿不到 */
function getAppSafe() {
  try {
    return typeof getApp === 'function' ? getApp({ allowDefault: true }) : null;
  } catch (e) {
    return null;
  }
}

/** 解析当前生效的环境配置 */
function resolve() {
  if (cached) { return cached; }
  const app = getAppSafe();
  const injected = app && app.globalData && app.globalData.envConfig;
  const out = {};
  KEYS.forEach(function (k) {
    const v = injected ? injected[k] : undefined;
    out[k] = (v === undefined || v === null || v === '') ? FALLBACK[k] : v;
  });
  out.fromApp = !!injected;
  cached = out;
  return out;
}

/**
 * 幂等初始化云开发。
 * app.js 的 onLaunch 已调用过 initCloud，但共享代码可能在更早时序被加载，
 * 故此处保留一次幂等的兜底初始化，重复调用不会报错。
 * @returns {boolean} 云开发是否可用
 */
function ensureCloudInit() {
  if (cloudInited) { return true; }
  const cfg = resolve();
  if (!cfg.cloudEnv) { return false; }
  if (typeof wx === 'undefined' || !wx.cloud) { return false; }
  try {
    wx.cloud.init({ env: cfg.cloudEnv, traceUser: cfg.cloudTraceUser });
    cloudInited = true;
    return true;
  } catch (e) {
    // 重复 init 会抛错，视为已初始化
    cloudInited = true;
    return true;
  }
}

/** 云开发是否真正可用：已配置环境 ID + 基础库支持 + init 成功 */
function isCloudAvailable() {
  if (!resolve().cloudEnv) { return false; }
  if (typeof wx === 'undefined' || !wx.cloud) { return false; }
  return ensureCloudInit();
}

module.exports = {
  FALLBACK: FALLBACK,
  get: resolve,
  getAppid: function () { return resolve().appid; },
  getCloudEnv: function () { return resolve().cloudEnv; },
  getDefaultApiMode: function () { return resolve().defaultApiMode; },
  /** 是否开发者环境（生产 false）：隐藏调试面板并锁死数据源 */
  isDebugPanel: function () { return !!resolve().debugPanel; },
  ensureCloudInit: ensureCloudInit,
  isCloudAvailable: isCloudAvailable,
  /** 仅供测试与 apply-env 校验使用 */
  _resetCache: function () { cached = null; cloudInited = false; }
};
