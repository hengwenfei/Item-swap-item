/**
 * 适配层一致性自检：mock / cloud 两套适配层的 API 面必须严格同名同参
 * 对应 dev-plan-v2 §1.1「Adapter 双实现，同名同参同返回」与 P1 门槛。
 *
 * 用法：node scripts/check-adapter-parity.js
 * 退出码非 0 表示存在不一致，可挂到提交流程里做回归守卫。
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

// 小程序宿主 API 打桩，让 core/* 能在 Node 里被 require
const noop = function () {};
global.wx = new Proxy({
  getStorageSync: function () { return ''; },
  setStorageSync: noop,
  removeStorageSync: noop,
  getSystemInfoSync: function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; },
  cloud: undefined,
  env: { USER_DATA_PATH: '' }
}, {
  get: function (t, k) { return k in t ? t[k] : noop; }
});
global.getApp = function () { return undefined; };
global.getCurrentPages = function () { return []; };

const config = require(path.join(ROOT, 'core', 'config'));
const adapters = {
  mock: require(path.join(ROOT, 'adapters', 'mock', 'index')),
  cloud: require(path.join(ROOT, 'adapters', 'cloud', 'index'))
};

const GROUPS = ['user', 'config', 'goods', 'want', 'apply', 'record', 'evaluate', 'report', 'favorite', 'chat', 'banner', 'news', 'feed', 'gift', 'coin'];

let pass = 0;
const fails = [];
function ok() { pass++; }
function bad(msg) { fails.push(msg); }
function keys(o) { return Object.keys(o || {}).sort(); }
function symDiff(a, b) { return a.filter(function (x) { return b.indexOf(x) < 0; })
  .concat(b.filter(function (x) { return a.indexOf(x) < 0; })); }

/* 1. 两套适配层的 group 齐全 */
GROUPS.forEach(function (g) {
  Object.keys(adapters).forEach(function (name) {
    const impl = adapters[name][g];
    if (!impl || typeof impl !== 'object') bad('缺少 group: ' + name + '.' + g);
    else ok();
  });
});

/* 2. 每个 group 的方法名集合以 mock 为基准完全一致 */
GROUPS.forEach(function (g) {
  const base = keys(adapters.mock[g]);
  Object.keys(adapters).forEach(function (name) {
    if (name === 'mock') return;
    const d = symDiff(base, keys(adapters[name][g]));
    if (d.length) bad(g + ' 在 ' + name + ' 的方法名与 mock 不一致: ' + d.join(', '));
    else ok();
  });
});

/*
 * 3. cloud 声明的位置参数个数必须等于 mock 的形参个数。
 *    cloud 的包装函数是统一生成的，arity 恒为 0，因此改比路由表声明的参数名个数。
 *    个数不符会导致末尾实参被静默丢弃，是最难排查的一类 bug。
 */
const cloudRoutes = Object.assign({}, adapters.cloud.routes, {
  goods: adapters.cloud.postRoutes,
  want: adapters.cloud.postRoutes
});
GROUPS.forEach(function (g) {
  const routes = cloudRoutes[g] || {};
  Object.keys(routes).forEach(function (m) {
    const declared = routes[m][1].length;
    const actual = (adapters.mock[g][m] || function () {}).length;
    if (declared !== actual) {
      bad(g + '.' + m + ' 参数个数不符：路由表声明 ' + declared + ' 个，mock 实为 ' + actual + ' 个');
    } else ok();
  });
});

/* 4. 路由表引用的云函数键必须都在 config.CLOUD.fn 中注册 */
const fnUsage = {};
Object.keys(cloudRoutes).forEach(function (g) {
  Object.keys(cloudRoutes[g]).forEach(function (m) {
    const k = cloudRoutes[g][m][0];
    fnUsage[k] = (fnUsage[k] || 0) + 1;
  });
});
Object.keys(fnUsage).forEach(function (k) {
  if (!config.CLOUD.fn[k]) bad('路由表引用了未注册的云函数键: ' + k);
  else ok();
});

/* 5. 两套适配层的生命周期方法齐全 */
['init', 'reset'].forEach(function (m) {
  Object.keys(adapters).forEach(function (name) {
    if (typeof adapters[name][m] !== 'function') bad('缺少生命周期方法: ' + name + '.' + m);
    else ok();
  });
});

/* 报告 */
const total = GROUPS.reduce(function (n, g) { return n + Object.keys(adapters.mock[g]).length; }, 0);
const unused = Object.keys(config.CLOUD.fn).filter(function (k) { return !fnUsage[k]; });
console.log('接口总数（以 mock 为基准）: ' + total);
console.log('云函数调用分布: ' + Object.keys(fnUsage).sort()
  .map(function (k) { return k + '(' + fnUsage[k] + ')'; }).join(' '));
console.log('未被适配层引用的云函数: ' + (unused.join(', ') || '无'));
console.log('');
console.log('PASS: ' + pass + '   FAIL: ' + fails.length);
fails.forEach(function (f) { console.log('  x ' + f); });
process.exit(fails.length ? 1 : 0);
