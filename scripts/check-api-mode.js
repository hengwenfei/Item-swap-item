/**
 * apiMode 两态（mock / cloud）切换与云调用链路自检
 * 对应 dev-plan-v2 P1 门槛：数据源在 mock / cloud 间切换时，页面行为必须完全一致。
 *
 * 用法：node scripts/check-api-mode.js
 * 退出码非 0 表示存在回归。
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');

/** 同步写 stdout：process.exit 会丢掉管道里未 flush 的内容 */
function log(s) { fs.writeSync(1, String(s) + '\n'); }

/* ---------------- wx 宿主打桩 ---------------- */

const mem = {};
/**
 * 万能桩：任意属性访问与调用都返回新的桩，避免为每个 wx API 手写 mock。
 * 关键：调用时若入参带 success/complete 回调，必须主动触发，
 * 否则 core/location、core/upload 之类把 wx API 包成 Promise 的地方永远不 settle，
 * 事件循环一空 Node 就静默退出 0，看起来像全绿。
 */
function stub() {
  const f = function () { return stub(); };
  return new Proxy(f, {
    get: function (t, k) {
      // 返回 then 会让 Promise 把它当 thenable，导致 await 永久挂起
      if (k === 'then' || typeof k === 'symbol') { return undefined; }
      if (k in t) { return t[k]; }
      return stub();
    },
    apply: function (t, thisArg, args) {
      const opt = args && args[0];
      if (opt && typeof opt === 'object') {
        const res = { errMsg: 'ok', code: 'stub_code', data: null };
        ['success', 'complete'].forEach(function (k) {
          if (typeof opt[k] === 'function') {
            try { opt[k](res); } catch (e) { /* 回调内异常不应中断桩 */ }
          }
        });
      }
      return stub();
    }
  });
}

const wxStub = stub();
wxStub.getStorageSync = function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : ''; };
wxStub.setStorageSync = function (k, v) { mem[k] = v; };
wxStub.removeStorageSync = function (k) { delete mem[k]; };
wxStub.clearStorageSync = function () { Object.keys(mem).forEach(function (k) { delete mem[k]; }); };
wxStub.getSystemInfoSync = function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; };
wxStub.cloud = undefined;
global.wx = wxStub;
/* 本脚本验证联调期的数据源切换能力，按 dev 环境（debugPanel=true）打桩；
   生产环境 debugPanel=false 会隐藏调试面板并锁死数据源，不属于本脚本范围。 */
global.getApp = function () {
  return {
    globalData: {
      envConfig: {
        label: '自检环境',
        appid: 'wxcac38b1bda7063ab',
        cloudEnv: 'cloud1-d9gkbz6qaccc54044',
        cloudTraceUser: true,
        adminWebUrl: '',
        defaultApiMode: 'mock',
        debugPanel: true
      }
    }
  };
};
global.getCurrentPages = function () { return []; };

/** 受控的假 wx.cloud：记录每次调用，返回值由 nextResult / nextError 决定 */
const cloudCalls = [];
let nextResult = { code: 0, data: null };
let nextError = null;
function fakeCloud() {
  return {
    init: function () {},
    callFunction: function (opt) {
      cloudCalls.push(opt);
      if (nextError) { return Promise.reject(nextError); }
      return Promise.resolve({ result: nextResult });
    }
  };
}
function lastCall() { return cloudCalls[cloudCalls.length - 1] || {}; }
function resetCloudStub() { cloudCalls.length = 0; nextResult = { code: 0, data: null }; nextError = null; }

/* ---------------- 断言工具 ---------------- */

let pass = 0;
const fails = [];
/** 递归按键名排序后再序列化：对象比较不应受键序影响 */
function canon(v) {
  if (Array.isArray(v)) { return v.map(canon); }
  if (v && typeof v === 'object') {
    const o = {};
    Object.keys(v).sort().forEach(function (k) { o[k] = canon(v[k]); });
    return o;
  }
  return v;
}
function eq(actual, expected, label) {
  const a = JSON.stringify(canon(actual));
  const e = JSON.stringify(canon(expected));
  if (a === e) { pass++; } else { fails.push(label + '：期望 ' + e + '，实得 ' + a); }
}
function truthy(v, label) {
  if (v) { pass++; } else { fails.push(label + '：期望真值，实得 ' + JSON.stringify(v)); }
}
function deepEq(actual, expected, label) { eq(actual, expected, label); }

/* ---------------- 被测模块 ---------------- */

const config = require(path.join(ROOT, 'core', 'config'));
const env = require(path.join(ROOT, 'core', 'env'));
const errcode = require(path.join(ROOT, 'core', 'errcode'));
const store = require(path.join(ROOT, 'core', 'store'));
const auth = require(path.join(ROOT, 'core', 'auth'));
const bootstrap = require(path.join(ROOT, 'core', 'bootstrap'));
const adapters = require(path.join(ROOT, 'adapters', 'index'));
const services = require(path.join(ROOT, 'services', 'index'));
const logger = require(path.join(ROOT, 'core', 'logger'));

function rt() { return services.runtime().data; }

async function phase1() {
  log('—— 阶段一：云开发不可用（wx.cloud 缺失）——');

  await bootstrap.boot({});
  eq(store.getApiMode(), 'mock', 'T1 boot 后默认数据源');
  truthy(rt().initialized, 'T1 模块已初始化');

  const r = rt();
  eq(r.cloudReady, false, 'T2 cloudReady');
  deepEq(r.apiModes, ['mock', 'cloud'], 'T2 apiModes 两态齐全');
  eq(r.apiText, '本地模拟数据', 'T2 apiText');

  // 云不可用时必须拦下，而不是切过去让适配层静默回落
  const rej = await services.setApiMode('cloud');
  eq(rej.ok, false, 'T3 setApiMode(cloud) 被拦');
  eq(rej.code, errcode.CODE.STATE_INVALID, 'T3 拦截错误码');
  truthy(/云开发不可用/.test(rej.msg), 'T3 拦截文案说明原因');
  eq(store.getApiMode(), 'mock', 'T3 数据源未被改动');

  eq(rt().canResetData, true, 'T4 mock 下允许重置演示数据');

  // 绕过 service 层直接把 store 打到 cloud（等价于 ?api=cloud 且 auth 未兜住的场景）
  store.setRuntime({ apiMode: 'cloud' });
  eq(adapters.current(), adapters.mock, 'T5 分发层回落 mock');
  eq(adapters.mode(), 'cloud', 'T6 模式本身未被偷偷改写');
  store.setRuntime({ apiMode: 'mock' });

  // 历史遗留：早期版本有第三态 remote（自建 REST 后端），已随 dev-plan-v2 D2 移除。
  // 老版本留在本地存储里的值、旧联调链接上的 ?api=remote 都不能把数据源打到
  // 已不存在的分支上，services 与 auth 两道归一化都要把它当非法值回落 mock。
  const legacy = await services.setApiMode('remote');
  eq(legacy.ok, true, 'T7 废弃值可调用（不抛错）');
  eq(store.getApiMode(), 'mock', 'T7 废弃值 remote 归一为 mock');
  eq(rt().apiText, '本地模拟数据', 'T7 apiText');
  eq(rt().canResetData, true, 'T7 mock 下允许重置演示数据');
  eq(adapters.current(), adapters.mock, 'T7 分发到 mock');

  // auth.setApiMode 不做校验（写入即生效），模拟升级前残留的运行时与存储值：
  // 分发层必须仍然安全，reboot 后由 resolveApiMode 把它彻底洗掉
  auth.setApiMode('remote');
  eq(adapters.current(), adapters.mock, 'T8 运行时残留 remote 时分发仍回落 mock');
  await bootstrap.reboot({});
  eq(store.getApiMode(), 'mock', 'T8 reboot 后残留的 remote 不复活');

  const bogus = await services.setApiMode('nonsense');
  eq(bogus.ok, true, 'T9 非法值可调用');
  eq(store.getApiMode(), 'mock', 'T9 非法值归一为 mock');

  // query.api 白名单必须认 cloud，否则显式指定的优先级会被后端配置覆盖
  await bootstrap.reboot({ api: 'cloud' });
  eq(store.getApiMode(), 'mock', 'T10 云不可用时 ?api=cloud 安全回落');
  eq(rt().apiText, '本地模拟数据', 'T10 界面文案与实际数据源一致');

  // 本地覆盖是第二条绕过路径：上次在可用环境切到 cloud，这次环境没有云
  auth.setApiMode('cloud');
  await bootstrap.reboot({});
  eq(store.getApiMode(), 'mock', 'T10b 云不可用时本地存储的 cloud 也降级');
}

async function phase2() {
  log('');
  log('—— 阶段二：云开发可用（注入假 wx.cloud）——');
  wxStub.cloud = fakeCloud();
  env._resetCache();
  resetCloudStub();

  truthy(env.isCloudAvailable(), 'T11 isCloudAvailable');

  const sw = await services.setApiMode('cloud');
  eq(sw.ok, true, 'T12 切到 cloud 成功');
  eq(store.getApiMode(), 'cloud', 'T12 数据源为 cloud');
  eq(rt().apiText, '云开发数据', 'T12 apiText');
  eq(rt().canResetData, false, 'T12 cloud 下禁用重置');
  truthy(rt().cloudEnv, 'T12 cloudEnv 非空');
  eq(adapters.current(), adapters.cloud, 'T13 分发到 cloud');

  /* T13b 自指死锁防护：远端 configs 下发 api_mode=mock 不得把数据源降级。
     该键要靠 cloud 态才读得到，读到后再降级就永久锁死在 mock —— 后台配的
     banner/资讯与云库种子全部读不到，且开发者入口的切换会被下次 loadConfig
     覆盖回去。故 applyRemoteConfig 一律不采纳它，数据源只认 env/query/storage。 */
  auth.applyRemoteConfig({ api_mode: 'mock', run_mode: 'simulate' });
  eq(store.getApiMode(), 'cloud', 'T13b 远端 api_mode=mock 不降级数据源');
  eq(adapters.current(), adapters.cloud, 'T13b 分发层仍在 cloud');
  // 不能因为忽略 api_mode 就把整包配置丢掉，文案/限额类下发项照常生效
  auth.applyRemoteConfig({ api_mode: 'mock', text_home_safety: '自检文案' });
  eq(store.getModuleConfig().text_home_safety, '自检文案', 'T13b 其余配置项仍被采纳');
  eq(store.getApiMode(), 'cloud', 'T13b 刷新配置不动数据源');

  // 调用契约：action 带 group 前缀 + 位置参数转具名字段
  resetCloudStub();
  nextResult = { code: 0, data: { user_id: 'U1' } };
  const u = await adapters.cloud.user.getById('U1');
  eq(lastCall().name, 'user', 'T14 云函数名');
  deepEq(lastCall().data, { action: 'user.getById', userId: 'U1' }, 'T14 event 结构');
  eq(u.ok, true, 'T14 返回归一');

  // goods / want 共用 post 云函数，靠 kind 区分集合
  resetCloudStub();
  await adapters.cloud.goods.list({ page: 1 });
  eq(lastCall().name, 'post', 'T15 goods 走 post 云函数');
  deepEq(lastCall().data, { kind: 'goods', action: 'goods.list', query: { page: 1 } }, 'T15 注入 kind');

  resetCloudStub();
  await adapters.cloud.want.detail('P1');
  deepEq(lastCall().data, { kind: 'want', action: 'want.detail', id: 'P1' }, 'T16 undefined 参数不写入 event');

  // 云函数侧 HTTP 风格码 → 模块业务码
  resetCloudStub();
  nextResult = { code: 403, msg: '无权操作' };
  const denied = await adapters.cloud.goods.list({});
  eq(denied.ok, false, 'T17 403 归一为失败');
  eq(denied.code, errcode.CODE.NO_PERMISSION, 'T17 403 → NO_PERMISSION');

  // 已按模块契约返回时不二次映射
  resetCloudStub();
  nextResult = { ok: true, code: 0, data: { n: 1 }, msg: 'done' };
  const raw = await adapters.cloud.user.getById('U1');
  deepEq(raw, { ok: true, code: 0, data: { n: 1 }, msg: 'done' }, 'T18 模块契约原样透传');

  // 云函数未部署要给出可行动的错误，而不是笼统的系统异常
  resetCloudStub();
  nextError = { errMsg: 'cloud.callFunction:fail Error: FUNCTION_NOT_FOUND' };
  const miss = await adapters.cloud.chat.unreadCount('U1');
  eq(miss.code, errcode.CODE.NOT_FOUND, 'T19 未部署 → NOT_FOUND');
  truthy(/msg/.test(miss.msg) && /未部署/.test(miss.msg), 'T19 文案含函数名与处置建议');
  nextError = null;

  const rs = await adapters.cloud.reset();
  eq(rs.ok, false, 'T20 云端不提供重置演示数据');
  const rd = await services.resetData();
  eq(rd.ok, false, 'T21 resetData 在 cloud 下失败');

  // 审计日志改走云函数，取证链不能断
  resetCloudStub();
  nextResult = { code: 0, data: null };
  await logger.write({ action: 'test', target_id: 'T1' });
  eq(lastCall().name, 'admin', 'T22 日志走 admin 云函数');
  eq(lastCall().data.action, 'log.write', 'T22 日志 action');
  truthy(lastCall().data.row, 'T22 日志带上原始行');

  // 云函数写日志失败时本地兜底，仍返回成功，不阻塞业务
  resetCloudStub();
  nextError = { errMsg: 'cloud.callFunction:fail' };
  const logged = await logger.write({ action: 'test', target_id: 'T2' });
  eq(logged.ok, true, 'T22b 日志失败不阻塞业务');
  nextError = null;

  // services 层零改动即可跑在 cloud 上
  resetCloudStub();
  nextResult = { code: 0, data: { list: [], total: 0, page: 1, page_size: 20 } };
  const svc = await services.goods.list({ page: 1 });
  eq(svc.ok, true, 'T23 service 层在 cloud 下正常返回');
  eq(lastCall().name, 'post', 'T23 service 确实打到了云函数');
}

/** 卡死守卫：promise 不 settle 时必须报失败，否则 Node 会静默退出 0 伪装成全绿 */
const HANG_MS = 20000;
let stage = 'boot';
function at(s) { stage = s; }

const hang = new Promise(function (resolve) {
  setTimeout(function () { resolve('HANG'); }, HANG_MS);
});

(async function main() {
  const run = (async function () {
    try {
      at('阶段一');
      await phase1();
      at('阶段二');
      await phase2();
    } catch (e) {
      fails.push('执行异常：' + (e && e.stack ? e.stack : e));
    }
    return 'DONE';
  })();

  const outcome = await Promise.race([run, hang]);
  if (outcome === 'HANG') {
    fails.push('执行卡死：在「' + stage + '」超过 ' + HANG_MS + 'ms 未结束，存在永不 settle 的 Promise');
  }

  log('');
  log('PASS: ' + pass + '   FAIL: ' + fails.length);
  fails.forEach(function (f) { log('  x ' + f); });
  process.exit(fails.length ? 1 : 0);
})();
