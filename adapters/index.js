/**
 * 适配层分发器
 *
 * 职责：按运行时 apiMode（mock / cloud）把 services 层的调用路由到对应实现。
 * 约束：两套适配层的 API 面完全同名同参数，因此这里用「遍历 mock 的方法名，
 *      运行时再取当前实现」的方式生成包装函数，避免为每个接口手写两份转发代码。
 *      一致性由 scripts/check-adapter-parity.js 守卫。
 * 说明：不使用 Proxy，保证低版本基础库与真机兼容。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const env = require('../core/env');
const mock = require('./mock/index');
const cloud = require('./cloud/index');

const GROUPS = ['user', 'config', 'goods', 'want', 'apply', 'record', 'evaluate', 'report', 'favorite', 'chat', 'banner', 'news', 'feed', 'dazi', 'gift', 'coin', 'invite'];

/** cloud 不可用时的回落只告警一次，避免每个接口调用刷屏 */
let cloudFallbackWarned = false;

/**
 * 取当前生效的适配实现。
 *
 * cloud 模式下若云开发未就绪（未配 envId / 基础库过旧）：
 *  - 联调期（debugPanel=true）：回落 mock，避免整模块瘫痪；
 *  - 生产环境：仍走 cloud，由 core/cloud.js 返回「云开发不可用」的明确错误。
 *    绝不回落 mock——线上展示演示数据比直接报错更难排查，也会掩盖真实故障。
 */
function current() {
  const mode = store.getApiMode();

  if (mode === config.API_MODE.CLOUD) {
    if (cloud.isReady()) { return cloud; }
    if (!env.isDebugPanel()) { return cloud; }
    if (!cloudFallbackWarned) {
      cloudFallbackWarned = true;
      console.warn('[adapters] 云开发不可用，本次会话回落 mock 数据源；请检查 env.config.js 的 cloudEnv 与基础库版本');
    }
  }

  return mock;
}

const api = {};

GROUPS.forEach(function (group) {
  const groupApi = {};
  Object.keys(mock[group]).forEach(function (fn) {
    if (typeof mock[group][fn] !== 'function') { return; }
    groupApi[fn] = function () {
      const impl = current()[group];
      if (!impl || typeof impl[fn] !== 'function') {
        return Promise.resolve(util.fail(5000, '接口未实现：' + group + '.' + fn));
      }
      return impl[fn].apply(impl, arguments);
    };
  });
  api[group] = groupApi;
});

/** 数据源初始化：mock 需要灌种子数据，cloud 空实现 */
api.init = function () {
  return current().init ? current().init() : Promise.resolve(true);
};

/** 重置演示数据：仅 mock 生效，云端真实数据不可回滚 */
api.reset = function () {
  return current().reset ? current().reset() : Promise.resolve(util.ok(null, '演示数据已重置'));
};

/** 直接访问底层实现（开发调试页用，如 seed 版本、表结构查看） */
api.mock = mock;
api.cloud = cloud;
api.current = current;
api.isMock = function () { return store.isMockApi(); };
api.mode = function () { return store.getApiMode(); };

module.exports = api;
