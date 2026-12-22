/**
 * 云函数调用基础设施（apiMode = cloud 的唯一出口）
 *
 * 职责：
 *  1. 统一 wx.cloud.callFunction 的调用形态：call(fnKey, action, data)
 *  2. 把云函数返回的 { code, data, msg } 归一为模块契约 { ok, code, data, msg }，
 *     并将云函数侧的 HTTP 风格码（400/403/404/500）映射为 core/errcode.js 的业务码，
 *     保证 14 个保留页在 mock / cloud 两种数据源下看到完全一致的错误码。
 *  3. 云开发不可用、云函数未部署、执行异常、超时四类失败都返回**明确原因**，
 *     不静默吞掉、也不静默回落 mock（数据源混淆比报错更难排查）。
 *
 * 约束：本文件只依赖 core/env.js（无副作用、不 require store），可被任意适配层安全引用。
 */
const config = require('./config');
const env = require('./env');
const util = require('./util');
const errcode = require('./errcode');

const FN = config.CLOUD.fn;
const TIMEOUT = config.CLOUD.timeout;

/** 云函数 HTTP 风格返回码 → 模块业务错误码 */
const CODE_MAP = {
  0: errcode.CODE.OK,
  400: errcode.CODE.PARAM_INVALID,
  401: errcode.CODE.NOT_LOGIN,
  403: errcode.CODE.NO_PERMISSION,
  404: errcode.CODE.NOT_FOUND,
  409: errcode.CODE.DUPLICATE,
  422: errcode.CODE.STATE_INVALID,
  423: errcode.CODE.CONTROLLED,
  429: errcode.CODE.LIMIT_EXCEED,
  500: errcode.CODE.SYSTEM_ERROR,
  503: errcode.CODE.MODULE_CLOSED
};

/** 模块自有错误码集合，用于识别云函数已按本模块契约返回的情况 */
const MODULE_CODES = {};
Object.keys(errcode.CODE).forEach(function (k) {
  MODULE_CODES[errcode.CODE[k]] = true;
});

/** 云开发是否可用（已配置 envId + 基础库支持 + init 成功） */
function isAvailable() {
  return env.isCloudAvailable();
}

/** 归一错误码：模块码透传 > HTTP 码映射 > 兜底系统异常 */
function normalizeCode(code) {
  if (code === 0 || code === undefined || code === null) { return errcode.CODE.OK; }
  if (MODULE_CODES[code]) { return code; }
  if (CODE_MAP[code] !== undefined) { return CODE_MAP[code]; }
  return errcode.CODE.SYSTEM_ERROR;
}

/** 解析 wx.cloud 失败原因，给出可直接行动的错误文案 */
function describeError(fnKey, action, err) {
  const where = '云函数 ' + fnKey + '.' + action;
  const msg = (err && (err.errMsg || err.message)) || '';
  const code = err && err.errCode;

  if (code === -501000 || /FUNCTION_NOT_FOUND|could not be found|FunctionName/i.test(msg)) {
    return util.fail(errcode.CODE.NOT_FOUND, where + ' 未部署，请在云开发控制台上传该函数');
  }
  if (code === -501001 || /FUNCTION_EXECUTION_ERROR|exceeded maximum|Function .* failed/i.test(msg)) {
    return util.fail(errcode.CODE.SYSTEM_ERROR, where + ' 执行异常：' + (msg || '未知错误'));
  }
  if (/timeout|timed out/i.test(msg)) {
    return util.fail(errcode.CODE.SYSTEM_ERROR, where + ' 调用超时（>' + TIMEOUT + 'ms）');
  }
  if (code === -501005 || /INVALID_TOKEN|env/i.test(msg)) {
    return util.fail(errcode.CODE.SYSTEM_ERROR, where + ' 环境无效，请核对 env.config.js 的 cloudEnv');
  }
  return util.fail(errcode.CODE.SYSTEM_ERROR, where + ' 调用失败：' + (msg || '未知错误'));
}

/** 客户端超时保护：避免云函数卡死时页面 loading 永不结束 */
function withTimeout(promise, ms, onTimeout) {
  return new Promise(function (resolve) {
    let done = false;
    const timer = setTimeout(function () {
      if (done) { return; }
      done = true;
      resolve(onTimeout());
    }, ms);
    promise.then(function (v) {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      resolve(v);
    });
  });
}

/** 把云函数 result 归一为 { ok, code, data, msg } */
function normalizeResult(fnKey, action, result) {
  if (result === undefined || result === null) {
    return util.fail(errcode.CODE.SYSTEM_ERROR, '云函数 ' + fnKey + '.' + action + ' 无返回值');
  }
  // 云函数已按模块契约返回时直接透传，避免二次映射
  if (typeof result.ok === 'boolean') {
    return {
      ok: result.ok,
      code: result.code === undefined ? (result.ok ? 0 : errcode.CODE.SYSTEM_ERROR) : result.code,
      data: result.data === undefined ? null : result.data,
      msg: result.msg || ''
    };
  }
  const code = normalizeCode(result.code);
  if (code === errcode.CODE.OK) {
    return util.ok(result.data === undefined ? null : result.data, result.msg || '');
  }
  return util.fail(code, result.msg || errcode.msg(code), result.data);
}

/**
 * 单次调用（不含重试）。
 * 超时判定有两条路径：callFunction 自身 reject（err.msg 含 timeout），
 * 或本地 withTimeout 先到（resolve 的 fail 文案含「调用超时」），两处都靠文案识别。
 */
function callOnce(fnKey, action, data) {
  const name = FN[fnKey];
  const task = wx.cloud.callFunction({
    name: name,
    data: Object.assign({ action: action }, data || {})
  }).then(function (res) {
    return normalizeResult(fnKey, action, res && res.result);
  }, function (err) {
    return describeError(fnKey, action, err);
  });

  return withTimeout(task, TIMEOUT, function () {
    return util.fail(errcode.CODE.SYSTEM_ERROR, '云函数 ' + fnKey + '.' + action + ' 调用超时（>' + TIMEOUT + 'ms）');
  });
}

/**
 * 调用云函数。
 * @param {string} fnKey  config.CLOUD.fn 的键名，如 'post' / 'user' / 'msg'
 * @param {string} action 云函数内的动作名，如 'create' / 'listIdle'
 * @param {object} [data]  业务参数，会与 { action } 合并后作为 event 传入
 * @returns {Promise<{ok:boolean, code:number, data:*, msg:string}>} 永不 reject，失败以 ok=false 返回
 *
 * 偶发超时自动重试一次：云开发冷启动（函数闲置后首次调用）经常超过本地超时阈值，
 * 表现为「偶尔报调用超时」。超时重试一次即可消除大部分偶发报错——
 * 第一次调用已把函数实例预热，重试通常立刻返回。
 * 仅对超时重试（请求大概率未执行完/未执行），其他失败（未部署/参数/业务错）不重试。
 */
function call(fnKey, action, data) {
  const name = FN[fnKey];
  if (!name) {
    return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '未知云函数：' + fnKey));
  }
  if (!isAvailable()) {
    return Promise.resolve(util.fail(
      errcode.CODE.SYSTEM_ERROR,
      '云开发不可用：请检查 env.config.js 的 cloudEnv（当前 ' + (env.getCloudEnv() || '未配置') + '）与基础库版本'
    ));
  }

  return callOnce(fnKey, action, data).then(function (res) {
    if (res.ok || String(res.msg || '').indexOf('调用超时') === -1) {
      return res;
    }
    return callOnce(fnKey, action, data);
  });
}

/**
 * 埋点专用：失败静默，不弹提示、不阻塞主流程。
 * 埋点丢失可接受，但绝不能因为埋点报错影响业务交互。
 * ⚠️ V2-plan.2 修复：路由键固定为 'track.report'，事件名放 event 字段。
 *    此前实现把事件名直接当 action 传（event.action='app_launch'），
 *    track 云函数按 action 路由直接返回「不支持的 action」，
 *    cloud 模式下全部埋点被静默吞掉 —— 调用方 30 处签名不变，仅此处收口。
 */
function track(eventName, data) {
  if (!isAvailable()) { return Promise.resolve(util.ok(null)); }
  return call('track', 'track.report', {
    event: eventName,
    extra: data || null,
    ts: Date.now()
  }).then(
    function () { return util.ok(null); },
    function () { return util.ok(null); }
  );
}

module.exports = {
  FN: FN,
  COLL: config.CLOUD.coll,
  TIMEOUT: TIMEOUT,
  isAvailable: isAvailable,
  call: call,
  track: track,
  normalizeCode: normalizeCode,
  normalizeResult: normalizeResult
};
