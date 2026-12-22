/**
 * Mock 适配层统一返回包装
 * 目的：让 mock 与 cloud 适配层对上层 services 暴露完全一致的 Promise<Res> 签名，
 *      切换 apiMode 时业务代码零改动。
 */
const util = require('../../core/util');
const errcode = require('../../core/errcode');

function ok(data, m) {
  return Promise.resolve(util.ok(data === undefined ? null : data, m || 'success'));
}

function fail(code, m, data) {
  return Promise.resolve(util.fail(code, errcode.msg(code, m), data));
}

/** 模拟网络延迟，便于观察 loading 态（开发期可设为 0） */
function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms || 0); });
}

function okDelay(data, m, ms) {
  return delay(ms).then(function () { return ok(data, m); });
}

module.exports = { ok: ok, fail: fail, delay: delay, okDelay: okDelay, CODE: errcode.CODE };
