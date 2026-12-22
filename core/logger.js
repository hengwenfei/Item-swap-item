/**
 * 操作日志（module_exchange_operation_log 扩展表）
 * 需求 1.5.4 / 6.2：免责勾选、管控操作、审核动作等全量落库留存，支持导出取证
 */
const store = require('./store');
const storage = require('./storage');
const cloud = require('./cloud');
const util = require('./util');

const KEY = 'operation_logs';
const MAX = 500;

/** 日志动作字典 */
const ACTION = {
  LOGIN: 'login',
  LOGOUT: 'logout',
  AGREE_DISCLAIMER: 'agree_disclaimer',   // 勾选免责协议
  PUBLISH_GOODS: 'publish_goods',
  PUBLISH_WANT: 'publish_want',
  REPUBLISH: 'republish',
  MACHINE_REJECT: 'machine_reject',
  AUDIT_PASS: 'audit_pass',
  AUDIT_REJECT: 'audit_reject',
  APPLY_CREATE: 'apply_create',
  APPLY_AGREE: 'apply_agree',
  APPLY_REJECT: 'apply_reject',
  APPLY_CANCEL: 'apply_cancel',
  PAUSE_APPLY: 'pause_apply',
  RESUME_APPLY: 'resume_apply',
  DEAL_CONFIRM: 'deal_confirm',
  EVALUATE: 'evaluate',
  REPORT_CREATE: 'report_create',
  REPORT_HANDLE: 'report_handle',
  OFFLINE: 'offline',
  SET_TOP: 'set_top',
  POST_REMOVE: 'post_remove',
  CONTROL_LIMIT: 'control_limit',
  CONTROL_BAN: 'control_ban',
  CONTROL_RELEASE: 'control_release',
  IM_BLOCKED: 'im_blocked',
  EXPORT_EVIDENCE: 'export_evidence',
  MODULE_ENTER: 'module_enter'
};

function writeLocal(row) {
  const rows = storage.getTable(KEY);
  rows.unshift(row);
  storage.setTable(KEY, rows.slice(0, MAX));
}

/**
 * 写操作日志
 * @param {Object} opt { action, target_type, target_id, remark, operator_id }
 */
function write(opt) {
  const o = opt || {};
  const row = {
    id: util.genId('LOG'),
    operator_id: o.operator_id || store.getUserId() || 'system',
    action: o.action || 'unknown',
    target_type: o.target_type || '',
    target_id: o.target_id || '',
    remark: o.remark || '',
    run_mode: store.getRuntime().identityMode,
    create_time: Date.now()
  };
  if (store.isMockApi()) {
    writeLocal(row);
    return Promise.resolve(util.ok(row));
  }
  // 云开发：审计日志写云端集合，失败时本地兜底，保证取证链不断
  return cloud.call('admin', 'log.write', { row: row }).then(function (res) {
    if (!res || !res.ok) writeLocal(row);
    return util.ok(row);
  });
}

function listByUser(userId, limit) {
  const rows = storage.getTable(KEY);
  const filtered = userId ? rows.filter(function (r) { return r.operator_id === userId; }) : rows;
  return filtered.slice(0, limit || 50);
}

/** 导出取证文本（管理员/风控使用） */
function exportText(filter) {
  const f = filter || {};
  const rows = storage.getTable(KEY).filter(function (r) {
    if (f.action && r.action !== f.action) return false;
    if (f.target_type && r.target_type !== f.target_type) return false;
    if (f.target_id && r.target_id !== f.target_id) return false;
    if (f.operator_id && r.operator_id !== f.operator_id) return false;
    return true;
  });
  const head = '操作日志导出 | 模块:邻里二手置换 | 导出时间:' + util.formatTime(Date.now(), true) + ' | 条数:' + rows.length;
  const body = rows.map(function (r) {
    return [util.formatTime(r.create_time, true), r.operator_id, r.action, r.target_type, r.target_id, r.remark].join(' | ');
  }).join('\n');
  return head + '\n' + body;
}

module.exports = {
  ACTION: ACTION,
  KEY: KEY,
  write: write,
  listByUser: listByUser,
  exportText: exportText
};
