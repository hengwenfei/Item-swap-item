/**
 * 分包启动编排
 *
 * 独立分包不会执行主包 app.onLaunch，因此分包首页 onLoad 必须先 await 本模块，
 * 保证「模式判定 → 数据源就绪 → 配置下发 → 身份落地 → 定位」全部完成后再渲染业务。
 *
 * 设计要点：
 *  1. 幂等：多次调用只执行一次完整流程，其余直接复用结果 Promise。
 *  2. 不抛异常：任何一步失败都降级继续，避免首页白屏；失败信息挂在返回值的 warnings 中。
 *  3. 模式无关：simulate/host × mock/cloud 四种组合走同一条编排链路。
 */
const config = require('./config');
const store = require('./store');
const auth = require('./auth');
const location = require('./location');
const logger = require('./logger');
const socket = require('./socket');
const adapters = require('../adapters/index');

let bootPromise = null;

/** DEFAULT_CONFIG 是数组，转成 config_key -> config_value 映射 */
function defaultConfigMap() {
  const map = {};
  config.DEFAULT_CONFIG.forEach(function (row) { map[row.config_key] = row.config_value; });
  return map;
}

/**
 * 载入模块配置：后端值覆盖本地默认值
 * @param {Object} query 页面参数，query.api 显式指定时不被后端配置回退
 */
function loadConfig(query) {
  // 先用本地默认兜底，保证后端不可用时文案与限额仍可用
  store.setModuleConfig(defaultConfigMap());

  // 用 API_MODES 白名单校验，两态（mock/cloud）都认，新增数据源无需改这里
  const explicit = query && config.API_MODES.indexOf(query.api) > -1 ? query.api : '';
  const before = store.getRuntime().apiMode;

  return adapters.config.getAll().then(function (res) {
    if (!res || !res.ok || !res.data) return false;
    auth.applyRemoteConfig(res.data);
    // 显式指定的数据源优先级最高，避免后端配置把联调模式改回去
    if (explicit && store.getRuntime().apiMode !== before) {
      store.setRuntime({ apiMode: before });
    }
    return true;
  }).catch(function () { return false; }).then(function (ok) {
    /* 配置已确定（成功用远端、失败用本地默认）：开屏页据此决定
       显示整屏背景图还是黄底品牌页，避免先闪一帧品牌页再切图 */
    store.setRuntime({ configLoaded: true });
    return ok;
  });
}

/** 身份落地：host 模式建影子用户，simulate 模式恢复本地登录态 */
function resolveUser(mode, hostUser) {
  if (mode === 'host') {
    return adapters.user.syncFromHost(hostUser).then(function (res) {
      if (res && res.ok && res.data && res.data.user_id) {
        // 保留宿主 token，请求头鉴权仍需使用
        const merged = Object.assign({}, hostUser, res.data, { token: hostUser.token });
        auth.persistUser(merged);
        return merged;
      }
      auth.persistUser(hostUser);
      return hostUser;
    }).catch(function () {
      auth.persistUser(hostUser);
      return hostUser;
    });
  }
  const cached = auth.getUser();
  return Promise.resolve(cached || null);
}

/** 静默定位：失败不阻塞启动，首页按「无定位」降级展示 */
function resolveLocation() {
  return location.getLocationSilent().then(function (loc) {
    return loc || null;
  }).catch(function () { return null; });
}

/**
 * 启动模块
 * @param {Object} query 分包首页 onLoad 的原始参数
 * @returns {Promise<{mode, apiMode, user, location, moduleSwitch, warnings}>}
 */
function boot(query) {
  if (bootPromise) return bootPromise;

  const warnings = [];

  bootPromise = auth.init(query).then(function (initRes) {
    const mode = initRes.mode;

    return adapters.init().then(function () {
      return loadConfig(query);
    }).then(function (configOk) {
      if (!configOk) warnings.push('config');
      return resolveUser(mode, initRes.user);
    }).then(function (user) {
      return resolveLocation().then(function (loc) {
        return { user: user, location: loc };
      });
    }).then(function (ctx) {
      store.setInitialized(true);

      // 身份就绪后再建立实时推送通道；未登录时不建连，页面靠 onShow 拉取
      if (ctx.user && ctx.user.user_id) socket.connect();

      const result = {
        mode: store.getRuntime().identityMode,
        apiMode: store.getRuntime().apiMode,
        user: ctx.user,
        location: ctx.location,
        moduleSwitch: store.getState().moduleSwitch,
        warnings: warnings
      };

      logger.write({
        action: logger.ACTION.MODULE_ENTER,
        target_type: 'module',
        target_id: 'exchange',
        remark: 'mode=' + result.mode + ',api=' + result.apiMode + ',login=' + (ctx.user ? 1 : 0),
        operator_id: ctx.user ? ctx.user.user_id : ''
      });

      return result;
    });
  }).catch(function (err) {
    // 兜底：任何未预期异常都不阻塞页面渲染
    store.setInitialized(true);
    warnings.push('boot_error');
    return {
      mode: store.getRuntime().identityMode,
      apiMode: store.getRuntime().apiMode,
      user: store.getUser(),
      location: store.getLocation(),
      moduleSwitch: store.getState().moduleSwitch,
      warnings: warnings,
      error: (err && err.msg) || String(err || 'unknown')
    };
  });

  return bootPromise;
}

/** 强制重新初始化（切换 apiMode、重置演示数据后调用） */
function reboot(query) {
  bootPromise = null;
  socket.close();
  store.reset();
  return boot(query);
}

/** 已就绪则直接返回当前上下文，不重复启动 */
function ensure(query) {
  if (store.isInitialized()) {
    return Promise.resolve({
      mode: store.getRuntime().identityMode,
      apiMode: store.getRuntime().apiMode,
      user: store.getUser(),
      location: store.getLocation(),
      moduleSwitch: store.getState().moduleSwitch,
      warnings: []
    });
  }
  return boot(query);
}

module.exports = {
  boot: boot,
  reboot: reboot,
  ensure: ensure
};
