/**
 * 订阅消息 / 站内通知
 * - 独立模拟模式：模拟推送，写入本地通知列表（可在"我的"查看）
 * - 宿主集成模式：使用宿主提供的 templateId（附录D 前端契约第 5 条）
 */
const store = require('./store');
const storage = require('./storage');
const util = require('./util');

const KEY = 'notifications';
const MAX = 100;

/** 通知类型文案 */
const TYPE_TEXT = {
  apply_new: '收到新的置换申请',
  apply_agreed: '置换申请已被同意',
  apply_rejected: '置换申请已被拒绝',
  audit_pass: '帖子审核通过',
  audit_reject: '帖子审核驳回',
  deal_confirm: '对方已确认置换完成',
  evaluate_new: '收到一条新评价',
  report_result: '举报工单处理结果',
  chat_message: '收到新的协商消息'
};

function list() {
  return storage.getTable(KEY);
}

function unreadCount() {
  return list().filter(function (n) { return !n.read; }).length;
}

function markAllRead() {
  const rows = list().map(function (n) { n.read = true; return n; });
  storage.setTable(KEY, rows);
}

function clear() {
  storage.setTable(KEY, []);
}

/** 本地写入一条模拟推送 */
function pushLocal(payload) {
  const rows = list();
  rows.unshift({
    id: util.genId('NTF'),
    user_id: payload.user_id || store.getUserId(),
    type: payload.type || 'system',
    typeText: TYPE_TEXT[payload.type] || '模块通知',
    title: payload.title || TYPE_TEXT[payload.type] || '模块通知',
    content: payload.content || '',
    route: payload.route || '',
    read: false,
    create_time: Date.now()
  });
  storage.setTable(KEY, rows.slice(0, MAX));
}

/**
 * 申请订阅消息授权
 * 模拟模式不拉起真实订阅，直接视为已订阅
 */
function requestSubscribe(scenes) {
  const tmplIds = store.getRuntime().hostSubscribeTemplateIds || [];
  if (store.isMockApi() || !tmplIds.length) return Promise.resolve(true);
  return new Promise(function (resolve) {
    wx.requestSubscribeMessage({
      tmplIds: tmplIds.slice(0, 3),
      success: function () { resolve(true); },
      fail: function () { resolve(false); }
    });
  });
}

/**
 * 发送业务通知
 * @param {Object} payload { user_id, type, title, content, route, biz_id }
 *
 * 两种数据源都只写本地通知列表：站内通知不跨设备同步，业务侧（申请通过、
 * 成交确认、举报处置）需要的是「当前用户回到小程序能看到这条记录」，本地表
 * 已经满足，且不会因为网络失败而阻塞主流程。
 * 服务端主动下发（模板消息 / 订阅消息推送）待 P5 实时通道接入后统一处理。
 */
function notify(payload) {
  pushLocal(payload || {});
  return Promise.resolve(util.ok(null));
}

module.exports = {
  TYPE_TEXT: TYPE_TEXT,
  list: list,
  unreadCount: unreadCount,
  markAllRead: markAllRead,
  clear: clear,
  pushLocal: pushLocal,
  requestSubscribe: requestSubscribe,
  notify: notify
};
