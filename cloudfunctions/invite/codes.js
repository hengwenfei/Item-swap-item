/*
 * 云函数侧错误码表
 *
 * ❗ 本文件由 scripts/sync-cloud-lib.js 自动生成，不要手改。
 * 唯一事实源：core/errcode.js
 * 重新生成：node scripts/sync-cloud-lib.js
 */
const CODE = {
  OK: 0,
  PARAM_INVALID: 1001,
  NOT_LOGIN: 1002,
  NO_PERMISSION: 1003,
  NOT_FOUND: 2001,
  RISK_BLOCKED: 3001,
  AUDIT_REJECT: 3002,
  STATE_INVALID: 4001,
  LIMIT_EXCEED: 4002,
  DUPLICATE: 4003,
  CONTROLLED: 4004,
  MODULE_CLOSED: 4005,
  SYSTEM_ERROR: 5000
};

const MSG = {
  1001: '参数有误，请检查后重试',
  1002: '请先登录',
  1003: '无权操作该内容',
  2001: '内容不存在或已被删除',
  3001: '内容存在违规信息，已被拦截',
  3002: '内容审核未通过',
  4001: '当前状态不支持该操作',
  4002: '已超出数量上限',
  4003: '请勿重复操作',
  4004: '账号已被限制，暂时无法操作',
  4005: '模块维护中，暂时无法使用',
  5000: '系统繁忙，请稍后再试'
};

module.exports = { CODE: CODE, MSG: MSG };
