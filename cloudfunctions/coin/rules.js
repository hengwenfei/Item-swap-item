/**
 * 云函数 coin —— 柚币规则引擎（dev-plan-v2 V2-plan.2 §2.4 决策 D6）
 *
 * 15 条规则的可配置经济：数值一律读 coin_rules 集合，缺失键回退内置默认
 * （enums.COIN_RULES，唯一事实源 = 需求文档/index1.html 的 M.coinRules）。
 * 业务代码只允许引用规则键，禁止写死 delta（§2.3 强约束）。
 *
 * 对外 5 个 action：
 *   coin.rules     公开读全量规则（coin-log 页「获得/消耗规则」说明 + admin-web 柚币配置）
 *   coin.saveRule  管理员改规则 { key, delta?, dailyLimit?, enabled?, remark?, once? }
 *   coin.grant     服务端发放 { rule, openid, delta?, ref_id? }
 *   coin.spend     服务端消耗 { rule, openid, cost?, ref_id? }
 *   coin.touch     服务端活跃签到 { openid }：维护 activeDates + daily_login + active7
 *
 * ⚠️ grant / spend / touch 与旧 coin.reward 一样只允许云函数间调用
 *    （assertServerCall 按 getWXContext().SOURCE 拒绝小程序端直调），
 *    否则用户可自造 rule=invite_success 给自己 +30。
 *
 * 防刷三道闸（dev-plan §2.3 强约束⑦ / R10）：
 *   ① enabled —— 二期/预留规则（dazi_join 等 enabled=false）直接拒绝
 *   ② once    —— 一次性规则（verify）历史上发过即永不再发
 *   ③ dailyLimit —— 按 openid+rule+自然日 查 coin_logs 当日已发次数
 *   另有 ref_id 业务幂等（与旧 reward 同语义）：同一 (user, rule, ref_id) 只记一次。
 *
 * 惰性加载取舍：不预灌 coin_rules 集合。集合为空 = 全走内置默认；
 * 后台 saveRule 落了哪条，哪条才生效 —— 与「configs 16 条 vs 集合」的旧方案相比，
 * 免掉部署期的种子步骤，也不会出现两处数值漂移。
 */
const lib = require('./lib');

const CODE = lib.CODE;

const DAY_MS = 24 * 60 * 60 * 1000;

/** activeDates 连续活跃窗口上限：保留最近 35 天，防数组无限膨胀 */
const ACTIVE_KEEP_DAYS = 35;

/* 临时产品口径：只有「每日登录 +1」可以加积分。
   线上 coin_rules 可能存在历史遗留的覆盖行（登录 +2、发布 +1 等），
   这里统一按当前口径收敛，旧覆盖不再生效；消耗规则不受影响。
   后续恢复多规则经济时，删除 lockEarnRule 及 loadRule / allRules 中的调用即可。 */
const EARN_ONLY_KEY = 'daily_login';
const EARN_ONLY_DELTA = 1;

/** 获取类规则收敛：非每日登录一律停用，每日登录固定 +1 */
function lockEarnRule(rule) {
  if (!rule || rule.type !== 'earn') { return rule; }
  if (rule.key !== EARN_ONLY_KEY) {
    rule.enabled = false;
    return rule;
  }
  rule.delta = EARN_ONLY_DELTA;
  return rule;
}

/* ==================== 规则读取 ==================== */

/** 内置默认行（缺失回退）。返回 null = 键不存在（连默认表都没有） */
function defaultRule(key) {
  const list = lib.ENUMS.COIN_RULES || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].key === key) { return Object.assign({}, list[i]); }
  }
  return null;
}

/** 读单条运行时规则：coin_rules 集合覆盖内置默认。失败回退默认（配置台坏不该停记账） */
async function loadRule(key) {
  const def = defaultRule(key);
  if (!def) { return null; }
  try {
    const row = await lib.findOne('coinRules', { key: key });
    if (row) {
      return lockEarnRule({
        key: key,
        name: row.name || def.name,
        delta: Number.isFinite(Number(row.delta)) ? Number(row.delta) : def.delta,
        type: def.type,
        group: def.group,
        dailyLimit: parseInt(row.dailyLimit, 10) || 0,
        once: row.once === undefined ? def.once : !!row.once,
        enabled: row.enabled === undefined ? def.enabled : !!row.enabled,
        remark: row.remark || def.remark
      });
    }
  } catch (e) {
    console.error('[coin] 规则读取失败，回退默认', key, e && e.message);
  }
  return lockEarnRule(def);
}

/** 全量规则（内置 15 条为骨架，集合覆盖其上）—— coin.rules 公开读 */
async function allRules() {
  const list = (lib.ENUMS.COIN_RULES || []).map(function (r) { return Object.assign({}, r); });
  let overrides = [];
  try {
    overrides = await lib.findAll('coinRules', {});
  } catch (e) { /* 集合缺失/权限异常时静默走默认 */ }
  const byKey = {};
  overrides.forEach(function (o) { byKey[o.key] = o; });
  return list.map(function (r) {
    const o = byKey[r.key];
    if (!o) { return lockEarnRule(r); }
    return lockEarnRule({
      key: r.key, name: o.name || r.name, type: r.type, group: r.group,
      delta: Number.isFinite(Number(o.delta)) ? Number(o.delta) : r.delta,
      dailyLimit: parseInt(o.dailyLimit, 10) || 0,
      once: o.once === undefined ? r.once : !!o.once,
      enabled: o.enabled === undefined ? r.enabled : !!o.enabled,
      remark: o.remark || r.remark
    });
  });
}

/* ==================== 记账内核（coin.js 的 exchange 也复用） ==================== */

/** 与 coin.js 的 change() 同构：改余额 + 写流水。rule 键随流水落库供查重与展示 */
async function applyDelta(user, delta, reason, type, refId, ruleKey) {
  await lib.inc('users', user.id, 'coins', delta);
  const balance = (Number(user.coins) || 0) + delta;
  await lib.add('coinLogs', {
    user_id: user.id,
    delta: delta,
    reason: reason,
    type: type,
    ref_id: refId || '',
    rule: ruleKey || '',
    balance_after: balance
  }, { openid: user._openid });
  return balance;
}

/** ref_id 业务幂等查重：同一 (user, rule, ref_id) 只记一次 */
async function findDup(userId, ruleKey, refId) {
  if (!refId) { return null; }
  return lib.findOne('coinLogs', { user_id: userId, rule: ruleKey, ref_id: refId });
}

/** 当日已记次数（dailyLimit 用）。自然日取东八区 0 点（lib.startOfToday） */
async function countTodayGranted(userId, ruleKey) {
  const rows = await lib.findAll('coinLogs', {
    user_id: userId,
    rule: ruleKey,
    create_time: lib._.gte(lib.startOfToday())
  });
  return rows.length;
}

/** once 查重：历史上发过一次即拒绝（如 verify） */
async function everGranted(userId, ruleKey) {
  const rows = await lib.findAll('coinLogs', { user_id: userId, rule: ruleKey }, null, 1);
  return rows.length > 0;
}

/**
 * 发放内核。返回 { granted, duplicated, delta, balance, rule }。
 * granted=false 时携带 reason_code 说明拒绝原因（enabled/once/daily_limit/dup）。
 */
async function grantCore(ruleKey, openid, deltaOverride, refId, opts) {
  const rule = await loadRule(ruleKey);
  if (!rule) { throw lib.biz(CODE.PARAM_INVALID, '未知的柚币规则：' + ruleKey); }
  if (!rule.enabled) {
    return { granted: false, reason_code: 'disabled', rule: rule };
  }

  const user = await lib.findOne('users', { _openid: String(openid || '') });
  if (!user) { throw lib.biz(CODE.NOT_FOUND, '记账用户不存在'); }

  const dup = await findDup(user.id, ruleKey, refId);
  if (dup) {
    return { granted: false, reason_code: 'dup', rule: rule,
      delta: dup.delta, balance: Number(user.coins) || 0 };
  }
  if (rule.once && (await everGranted(user.id, ruleKey))) {
    return { granted: false, reason_code: 'once', rule: rule };
  }
  if (rule.dailyLimit > 0) {
    const used = await countTodayGranted(user.id, ruleKey);
    if (used >= rule.dailyLimit) {
      return { granted: false, reason_code: 'daily_limit', rule: rule,
        balance: Number(user.coins) || 0 };
    }
  }

  const delta = Number.isFinite(Number(deltaOverride))
    ? Math.abs(Number(deltaOverride)) : Math.abs(rule.delta);
  if (delta <= 0) { return { granted: false, reason_code: 'zero', rule: rule }; }

  const balance = await applyDelta(user, delta, rule.name, 'reward', refId, ruleKey);
  return { granted: true, duplicated: false, delta: delta, balance: balance, rule: rule };
}

/**
 * 消耗内核。与 grant 不同：**拒绝要 throw** —— 发布/兑换链路靠它拦截余额不足，
 * 静默 granted=false 会把「没扣到币」的帖子放出去。
 */
async function spendCore(ruleKey, openid, costOverride, refId) {
  const rule = await loadRule(ruleKey);
  if (!rule) { throw lib.biz(CODE.PARAM_INVALID, '未知的柚币规则：' + ruleKey); }
  if (!rule.enabled) { throw lib.biz(CODE.STATE_INVALID, '该规则暂未启用：' + rule.name); }

  const user = await lib.findOne('users', { _openid: String(openid || '') });
  if (!user) { throw lib.biz(CODE.NOT_FOUND, '记账用户不存在'); }

  const dup = await findDup(user.id, ruleKey, refId);
  if (dup) {
    return { granted: false, duplicated: true, delta: -dup.delta,
      balance: Number(user.coins) || 0 };
  }

  /* cost 优先（exchange_gift 按礼品定价）；否则取规则 delta（发布消耗）。
     规则 delta 为 0 且未传 cost → 视为按定价扣但定价缺失 */
  let cost = Math.abs(Number(costOverride));
  if (!Number.isFinite(cost) || cost === 0) { cost = Math.abs(Number(rule.delta)); }
  if (!Number.isFinite(cost) || cost === 0) {
    throw lib.biz(CODE.STATE_INVALID, '消耗数值配置异常：' + ruleKey);
  }

  const balance = Number(user.coins) || 0;
  if (balance < cost) {
    throw lib.biz(CODE.PARAM_INVALID, rule.name + '需要 ' + cost +
      ' 柚币，还差 ' + (cost - balance) + '（做任务可赚柚币）');
  }

  const after = await applyDelta(user, -cost, rule.name, 'cost', refId, ruleKey);
  return { granted: true, duplicated: false, delta: -cost, balance: after };
}

/* ==================== handler ==================== */

/** coin.rules：公开读全量规则。参数：无 */
async function rules(ctx) {
  return allRules();
}

/** coin.saveRule：管理员改规则。参数：{ key, delta, dailyLimit, enabled, remark, once } */
async function saveRule(ctx) {
  await ctx.needAdmin();
  const ev = ctx.event || {};
  const key = String(ev.key || '').trim();
  if (!defaultRule(key)) {
    throw lib.biz(CODE.PARAM_INVALID, '未知的柚币规则：' + (key || '(空)'));
  }

  const def = defaultRule(key);
  const patch = {};
  if (ev.delta !== undefined) {
    const d = Number(ev.delta);
    if (!Number.isFinite(d)) { throw lib.biz(CODE.PARAM_INVALID, 'delta 必须为数字'); }
    patch.delta = d;
  }
  if (ev.dailyLimit !== undefined) {
    const n = parseInt(ev.dailyLimit, 10);
    if (isNaN(n) || n < 0) { throw lib.biz(CODE.PARAM_INVALID, 'dailyLimit 必须为非负整数'); }
    patch.dailyLimit = n;
  }
  if (ev.enabled !== undefined) { patch.enabled = !!ev.enabled; }
  if (ev.once !== undefined) { patch.once = !!ev.once; }
  if (ev.remark !== undefined) { patch.remark = String(ev.remark).slice(0, 120); }
  patch.name = def.name;

  const exist = await lib.findOne('coinRules', { key: key });
  let row;
  if (exist) {
    row = await lib.patch('coinRules', exist.id, patch);
  } else {
    row = await lib.add('coinRules', Object.assign(
      { key: key, group: def.group, type: def.type }, patch
    ), { id: lib.genId('CR') });
  }
  await lib.audit(ctx, 'coin.saveRule', row, { key: key });
  return row;
}

/**
 * coin.grant：服务端发放。参数：{ rule, openid, delta?, ref_id? }
 * 服务端互调专用（assertServerCall），业务函数经 _shared/lib.js 的 grant() 转发。
 */
async function grant(ctx) {
  assertServerCall();
  const ev = ctx.event || {};
  const res = await grantCore(
    String(ev.rule || ''), ev.openid, ev.delta, String(ev.ref_id || ''));
  await lib.audit(ctx, 'coin.grant', res, { rule: ev.rule, openid: ev.openid });
  return res;
}

/**
 * coin.spend：服务端消耗。参数：{ rule, openid, cost?, ref_id? }
 * 余额不足直接 throw —— 发布链路靠它拦截（新用户先实名 +20 再发贴的经济闭环）。
 */
async function spend(ctx) {
  assertServerCall();
  const ev = ctx.event || {};
  const res = await spendCore(
    String(ev.rule || ''), ev.openid, ev.cost, String(ev.ref_id || ''));
  await lib.audit(ctx, 'coin.spend', res, { rule: ev.rule, openid: ev.openid });
  return res;
}

/**
 * coin.touch：服务端活跃签到。参数：{ openid }
 * 维护 users.activeDates[]（最近 35 天 'YYYY-MM-DD' 去重）：
 *   · 今天首次 touch → grant('daily_login') +1（ref_id='daily_login_<date>' 幂等）
 *   · 连续活跃满 7 天 → active7（当前被获取锁停用，不发币）
 * 返回 { date, streak, daily_login: granted?, active7: granted? }
 */
async function touch(ctx) {
  assertServerCall();
  const openid = String((ctx.event || {}).openid || '');
  const user = await lib.findOne('users', { _openid: openid });
  if (!user) { throw lib.biz(CODE.NOT_FOUND, '用户不存在'); }

  const today = lib.formatDate(Date.now());
  let dates = [].concat(user.activeDates || []);
  const firstToday = dates.indexOf(today) === -1;
  if (firstToday) {
    dates.push(today);
    dates.sort();
  }

  /* 连续段：从今天向前找连续命中的天数，段首日 = 最早一个。
     日期回退走「东八区 0 点时间戳 − i 天」，避免 Date 串解析的时区偏移 */
  let streak = 1;
  let cursor = today;
  const dateSet = {};
  dates.forEach(function (d) { dateSet[d] = true; });
  for (let i = 1; i < ACTIVE_KEEP_DAYS; i++) {
    const prev = lib.formatDate(lib.startOfToday() - i * DAY_MS);
    if (!dateSet[prev]) { break; }
    streak += 1;
    cursor = prev; /* cursor 最终停在段首日 */
  }

  /* 只保留最近 35 天，防数组膨胀 */
  const keep = [];
  for (let i = 0; i < ACTIVE_KEEP_DAYS; i++) {
    const d = lib.formatDate(Date.now() - i * DAY_MS);
    if (dateSet[d]) { keep.push(d); }
  }
  keep.reverse();
  await lib.patch('users', user.id, { activeDates: keep });

  const out = { date: today, streak: streak, daily_login: null, active7: null };

  if (firstToday) {
    out.daily_login = await grantCore('daily_login', openid, undefined,
      'daily_login_' + today);
  }
  if (streak >= 7) {
    out.active7 = await grantCore('active7', openid, undefined,
      'active7_' + cursor);
  }
  await lib.audit(ctx, 'coin.touch', null, {
    openid: openid, date: today, streak: streak
  });
  return out;
}

/* 与 coin.js 共用的来源校验（拒绝小程序端直调记账） */
function assertServerCall() {
  const w = lib.cloud.getWXContext() || {};
  if (w.SOURCE === 'wx_client' || w.SOURCE === 'wx_devtools') {
    throw lib.biz(CODE.NO_PERMISSION, '柚币记账只能由服务端发起');
  }
}

module.exports = lib.mount({
  'coin.rules': rules,
  'coin.saveRule': saveRule,
  'coin.grant': grant,
  'coin.spend': spend,
  'coin.touch': touch
});

/* 内核导出：coin.js 的 exchange / 旧 reward 兼容层直接 require 复用（createApp 只读 actions，不受影响） */
module.exports.core = {
  grantCore: grantCore,
  spendCore: spendCore,
  loadRule: loadRule,
  allRules: allRules,
  defaultRule: defaultRule
};
