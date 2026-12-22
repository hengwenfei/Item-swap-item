/**
 * 通用工具方法
 */

function pad(n) {
  return n < 10 ? '0' + n : '' + n;
}

/** 时间戳格式化为 YYYY-MM-DD HH:mm */
function formatTime(ts, withSecond) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return '';
  const base = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  return withSecond ? base + ':' + pad(d.getSeconds()) : base;
}

/** 仅日期 YYYY-MM-DD */
function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/** 相对时间：刚刚 / x分钟前 / x小时前 / x天前 / 日期 */
function timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - Number(ts);
  if (diff < 0) return formatTime(ts);
  const min = 60 * 1000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return '刚刚';
  if (diff < hour) return Math.floor(diff / min) + '分钟前';
  if (diff < day) return Math.floor(diff / hour) + '小时前';
  if (diff < 7 * day) return Math.floor(diff / day) + '天前';
  return formatDate(ts);
}

/** 大数展示（小红书风）：10000 以上折成「1.2万」 */
function fmtCount(n) {
  const v = Number(n) || 0;
  if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(v);
}

/** 当天 0 点时间戳 */
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function toast(title, icon) {
  wx.showToast({ title: String(title || ''), icon: icon || 'none', duration: 2000 });
}

function loading(title) {
  wx.showLoading({ title: title || '处理中', mask: true });
}

function hideLoading() {
  wx.hideLoading();
}

/** Promise 化的确认弹窗 */
function confirm(content, title) {
  return new Promise(function (resolve) {
    wx.showModal({
      title: title || '提示',
      content: content || '',
      confirmColor: '#1FA45B',
      success: function (res) { resolve(!!res.confirm); },
      fail: function () { resolve(false); }
    });
  });
}

/** 生成模块内唯一 ID */
let idSeq = 0;
function genId(prefix) {
  idSeq += 1;
  const rand = Math.floor(Math.random() * 1000);
  return (prefix || 'ID') + '_' + Date.now().toString(36) + '_' + idSeq + '_' + rand;
}

function deepClone(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (obj instanceof Date) return obj.getTime();
  if (Array.isArray(obj)) return obj.map(deepClone);
  const out = {};
  Object.keys(obj).forEach(function (k) { out[k] = deepClone(obj[k]); });
  return out;
}

function isEmpty(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

function isPhone(v) {
  return /^1[3-9]\d{9}$/.test(String(v || '').trim());
}

/** 手机号脱敏展示 138****8000 */
function maskPhone(v) {
  const s = String(v || '');
  if (s.length !== 11) return s;
  return s.slice(0, 3) + '****' + s.slice(7);
}

function clamp(num, min, max) {
  const n = Number(num);
  if (isNaN(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/** 保留两位小数并去掉多余 0 */
function round2(n) {
  const v = Math.round(Number(n) * 100) / 100;
  return isNaN(v) ? 0 : v;
}

function debounce(fn, wait) {
  let timer = null;
  const delay = wait || 300;
  return function () {
    const ctx = this;
    const args = arguments;
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { fn.apply(ctx, args); }, delay);
  };
}

/** 对象转 url query */
function buildQuery(obj) {
  const arr = [];
  Object.keys(obj || {}).forEach(function (k) {
    const v = obj[k];
    if (v === undefined || v === null || v === '') return;
    arr.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  });
  return arr.join('&');
}

/** 数组去重 */
function unique(arr) {
  const seen = {};
  return (arr || []).filter(function (item) {
    const key = typeof item === 'object' ? JSON.stringify(item) : String(item);
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
}

/** 统一成功返回结构 */
function ok(data, msg) {
  return { ok: true, code: 0, data: data === undefined ? null : data, msg: msg || '' };
}

/** 统一失败返回结构 */
function fail(code, msg, data) {
  return { ok: false, code: code || -1, msg: msg || '操作失败', data: data || null };
}

/** Promise 化的 wx API */
function promisify(api) {
  return function (options) {
    return new Promise(function (resolve, reject) {
      api(Object.assign({}, options, {
        success: resolve,
        fail: reject
      }));
    });
  };
}

/**
 * 商家营业状态：按营业时间字符串与当前时刻判断
 * 支持「24 小时 / 全天」、跨夜时段（如 22:00-02:00）
 * @returns {Boolean|null} true 营业中 / false 已休息 / null 无法解析（以门店为准）
 */
function shopOpen(hours) {
  const s = String(hours || '');
  if (/24\s*小时|全天/.test(s)) return true;
  const m = s.match(/(\d{1,2}):(\d{2})\s*[-~—至]\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  return b > a ? (cur >= a && cur < b) : (cur >= a || cur < b);
}

module.exports = {
  pad: pad,
  formatTime: formatTime,
  formatDate: formatDate,
  timeAgo: timeAgo,
  shopOpen: shopOpen,
  fmtCount: fmtCount,
  startOfToday: startOfToday,
  toast: toast,
  loading: loading,
  hideLoading: hideLoading,
  confirm: confirm,
  genId: genId,
  deepClone: deepClone,
  isEmpty: isEmpty,
  isPhone: isPhone,
  maskPhone: maskPhone,
  clamp: clamp,
  round2: round2,
  debounce: debounce,
  buildQuery: buildQuery,
  unique: unique,
  ok: ok,
  fail: fail,
  promisify: promisify
};
