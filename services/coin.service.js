/**
 * 柚币服务（P3）：排行 / 兑换 / 流水 / 规则
 * 排行/兑换/流水要求登录；规则是公开读（与云侧 coin.rules 一致），
 * 用 60s 进程内缓存，后台改完 delta/enabled 后最多一分钟后刷新，无需发版。
 */
const config = require('../core/config');
const adapters = require('../adapters/index');
const util = require('../core/util');
const userService = require('./user.service');

const RULE_TTL_MS = 60 * 1000;

let ruleCache = { at: 0, list: null, map: null };

/* 并发去重：列表卡片等组件同时拉规则时共用同一个在途请求 */
let rulePending = null;

/** 内置默认规则（接口失败 / 首屏未拉取时的兜底，禁止页面写死数值） */
function defaultRules() {
  return (config.COIN_RULES || []).map(function (r) { return Object.assign({}, r); });
}

function indexRules(list) {
  const map = {};
  (list || []).forEach(function (r) {
    if (r && r.key) { map[r.key] = r; }
  });
  return map;
}

function saveCache(list) {
  const arr = (list && list.length ? list : defaultRules());
  ruleCache = { at: Date.now(), list: arr, map: indexRules(arr) };
  return ruleCache;
}

/**
 * 全量规则。opts.force=true 跳过缓存（下拉刷新用）。
 * 返回 Promise<ok({ list, map })>：map 便于按键取；失败也回 ok（兜底默认），
 * 页面无需为展示规则单独处理网络异常。
 */
function rules(opts) {
  const force = !!(opts && opts.force);
  if (!force && ruleCache.list && Date.now() - ruleCache.at < RULE_TTL_MS) {
    return Promise.resolve(util.ok({ list: ruleCache.list, map: ruleCache.map }));
  }
  if (!force && rulePending) { return rulePending; }
  const p = adapters.coin.rules().then(function (res) {
    const list = (res && res.ok && Array.isArray(res.data)) ? res.data : null;
    const cached = saveCache(list);
    return util.ok({ list: cached.list, map: cached.map });
  }).catch(function () {
    const cached = saveCache(null);
    return util.ok({ list: cached.list, map: cached.map });
  });
  rulePending = p;
  p.then(function () { if (rulePending === p) { rulePending = null; } });
  return p;
}

/** 同步取单条规则（未拉取时回退内置默认；用于渲染文案时按需取） */
function rule(key) {
  if (ruleCache.map && ruleCache.map[key]) { return ruleCache.map[key]; }
  for (let i = 0; i < (config.COIN_RULES || []).length; i++) {
    if (config.COIN_RULES[i].key === key) { return config.COIN_RULES[i]; }
  }
  return null;
}

/** 规则数值（正数发放 / 负数消耗） */
function delta(key) {
  const r = rule(key);
  return r ? (Number(r.delta) || 0) : 0;
}

/** 规则是否启用（后台 enabled=false 时页面应隐藏或标注未开放） */
function enabled(key) {
  const r = rule(key);
  return r ? r.enabled !== false : false;
}

/** 柚币排行。range: week | month | half | year（缺省 month） */
function rank(range) {
  return userService.requireLogin().then(function () {
    return adapters.coin.rank({ range: range });
  }).catch(function (e) { return e; });
}

/** 礼品兑换。payload: { gift_id, quantity } → { order, balance } */
function exchange(payload) {
  return userService.requireLogin().then(function () {
    return adapters.coin.exchange(payload || {});
  }).catch(function (e) { return e; });
}

/** 我的兑换记录（实物订单 + 商家券）。query: { page, pageSize } */
function myExchanges(query) {
  return userService.requireLogin().then(function () {
    return adapters.coin.myExchanges(Object.assign({
      page: 1,
      pageSize: config.LIMITS.PAGE_SIZE
    }, query || {}));
  }).catch(function (e) { return e; });
}

/** 我的柚币流水（含当前余额）。query: { page, pageSize } */
function log(query) {
  return userService.requireLogin().then(function () {
    const q = Object.assign({
      page: 1,
      pageSize: config.LIMITS.PAGE_SIZE
    }, query || {});
    return adapters.coin.log(q);
  }).catch(function (e) { return e; });
}

module.exports = {
  rank: rank,
  rules: rules,
  rule: rule,
  delta: delta,
  enabled: enabled,
  exchange: exchange,
  myExchanges: myExchanges,
  log: log
};
