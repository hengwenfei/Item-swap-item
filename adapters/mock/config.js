/**
 * Mock 配置数据源
 * 对应表：module_exchange_config
 * 说明：真实环境下该表由管理后台维护，前端只读；Mock 下允许本地改写以便自测灰度与文案覆盖。
 */
const db = require('./db');
const r = require('./resp');
const config = require('../../core/config');

const T = db.TABLE;

function listRaw() {
  return r.ok(db.all(T.CONFIG));
}

/** 返回 config_key -> config_value 的扁平映射 */
function getAll() {
  const map = {};
  db.all(T.CONFIG).forEach(function (row) {
    map[row.config_key] = row.config_value;
  });
  return r.ok(map);
}

function get(key, def) {
  const row = db.findOne(T.CONFIG, function (c) { return c.config_key === key; });
  if (!row) return r.ok(def === undefined ? null : def);
  return r.ok(row.config_value);
}

function set(key, value, remark) {
  const row = db.findOne(T.CONFIG, function (c) { return c.config_key === key; });
  if (row) {
    return r.ok(db.update(T.CONFIG, row.id, { config_value: String(value) }));
  }
  return r.ok(db.insert(T.CONFIG, {
    config_key: key,
    config_value: String(value),
    remark: remark || ''
  }, 'CF'));
}

/** 批量写入（管理后台保存配置） */
function setMany(map) {
  const keys = Object.keys(map || {});
  keys.forEach(function (k) { set(k, map[k]); });
  return r.ok(keys.length);
}

/** 恢复默认配置 */
function resetDefault() {
  const rows = config.DEFAULT_CONFIG.map(function (c, i) {
    return {
      id: 'CF' + (1001 + i),
      config_key: c.config_key,
      config_value: c.config_value,
      remark: c.remark,
      create_time: Date.now(),
      update_time: Date.now()
    };
  });
  db.seed(T.CONFIG, rows);
  return getAll();
}

module.exports = {
  getAll: getAll,
  get: get,
  set: set,
  setMany: setMany,
  listRaw: listRaw,
  resetDefault: resetDefault
};
