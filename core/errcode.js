/**
 * 模块统一业务错误码
 * 与 docs/api-contract.md 中的 code 字段保持一致，便于后续切换真实后端时前端无需改动。
 */
const CODE = {
  OK: 0,
  PARAM_INVALID: 1001,     // 参数校验失败
  NOT_LOGIN: 1002,         // 未登录 / token 失效
  NO_PERMISSION: 1003,     // 无操作权限
  NOT_FOUND: 2001,         // 数据不存在
  RISK_BLOCKED: 3001,      // 风控拦截（违禁词 / 引流）
  AUDIT_REJECT: 3002,      // 审核未通过
  STATE_INVALID: 4001,     // 状态机不允许该操作
  LIMIT_EXCEED: 4002,      // 超出数量 / 频率限制
  DUPLICATE: 4003,         // 重复操作
  CONTROLLED: 4004,        // 用户被管控，禁止操作
  MODULE_CLOSED: 4005,     // 模块总开关关闭
  SYSTEM_ERROR: 5000       // 系统异常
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

function msg(code, custom) {
  return custom || MSG[code] || '操作失败';
}

module.exports = { CODE: CODE, MSG: MSG, msg: msg };
