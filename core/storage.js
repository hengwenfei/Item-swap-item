/**
 * 本地存储封装（模拟模式数据持久化）
 * 统一命名空间前缀，避免与宿主存储键冲突；集成宿主时模块整体移除不留脏数据。
 */
const PREFIX = 'mx_';

function fullKey(key) {
  return PREFIX + key;
}

function get(key, def) {
  try {
    const v = wx.getStorageSync(fullKey(key));
    if (v === '' || v === null || v === undefined) return def === undefined ? null : def;
    return v;
  } catch (e) {
    return def === undefined ? null : def;
  }
}

function set(key, value) {
  try {
    wx.setStorageSync(fullKey(key), value);
    return true;
  } catch (e) {
    return false;
  }
}

function remove(key) {
  try {
    wx.removeStorageSync(fullKey(key));
    return true;
  } catch (e) {
    return false;
  }
}

/** 读取表数据（数组） */
function getTable(key) {
  const v = get(key, []);
  return Array.isArray(v) ? v : [];
}

/** 写入表数据（数组） */
function setTable(key, rows) {
  return set(key, Array.isArray(rows) ? rows : []);
}

/** 清空模块全部本地数据（退出登录 / 重置演示数据） */
function clearModuleData(keys) {
  (keys || []).forEach(function (k) { remove(k); });
}

module.exports = {
  PREFIX: PREFIX,
  get: get,
  set: set,
  remove: remove,
  getTable: getTable,
  setTable: setTable,
  clearModuleData: clearModuleData
};
