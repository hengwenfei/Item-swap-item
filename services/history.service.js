/**
 * 浏览记录（P7 history 页，dev-plan-v2 §3 L214-222）
 *
 * 一期本地实现（不走适配层，mock / cloud 两种数据源行为一致）：
 *   · 各详情页 view 时经 add() 顺手落 storage（cap HISTORY_MAX=50，同 type+id 去重置顶）
 *   · 存储键 'history' 登记在 adapters/mock/db.js 的 MODULE_KEYS，随模块数据一键清理
 *   · 二期可升级为 stats 云端浏览记录（dev-plan-v2 P9 埋点体系），页面契约不变
 */
const storage = require('../core/storage');
const util = require('../core/util');
const config = require('../core/config');

const KEY = 'history';

/**
 * 落一条浏览记录。item: { type, id, title, cover_text }
 * type 取值：goods / want / feed / news / dazi（与各详情页路由对应，见 history 页 typeRoute）
 */
function add(item) {
  if (!item || !item.id || !item.type) return;
  const rows = storage.getTable(KEY);
  const rest = rows.filter(function (r) {
    return !(String(r.id) === String(item.id) && r.type === String(item.type));
  });
  rest.unshift({
    type: String(item.type),
    id: String(item.id),
    title: String(item.title || '').slice(0, config.LIMITS.TITLE_MAX),
    cover_text: String(item.cover_text || '').slice(0, 20),
    time: Date.now()
  });
  storage.setTable(KEY, rest.slice(0, config.LIMITS.HISTORY_MAX));
}

/** 浏览记录列表（新 → 旧），附格式化时间 */
function list() {
  const rows = storage.getTable(KEY).slice().sort(function (a, b) {
    return b.time - a.time;
  });
  return util.ok(rows.map(function (r) {
    return Object.assign({}, r, { time_text: util.formatTime(r.time) });
  }));
}

/** 清空浏览记录（history 页「清空」按钮） */
function clearAll() {
  storage.setTable(KEY, []);
  return util.ok(null, '已清空浏览记录');
}

module.exports = {
  add: add,
  list: list,
  clearAll: clearAll
};
