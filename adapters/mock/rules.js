/**
 * Mock 柚币规则引擎（V2-plan.2 D6）
 *
 * 镜像 cloudfunctions/coin/rules.js 的 grantCore / spendCore / touch 三内核，
 * 唯一事实源同为 core/config.js 的 COIN_RULES（经 sync-cloud-lib 同步进云侧）。
 * 差异只有两处：
 *   1. mock 世界没有 openid，记账主键统一用 users.id（store 当前登录者）；
 *   2. 拒绝的返回形态：cloud grantCore 用 throw biz / spendCore throw，
 *      mock 层约定是返回 r.fail —— 因此这里返回 { ok:false, code, msg }，
 *      由调用方转 r.fail；grantCore 则永不失败（静默 granted:false，同 cloud lib.grant 契约）。
 *
 * coin_rules 覆盖：db.TABLE.COIN_RULE 存后台改过的行（admin.saveCoinRule 落的），
 * 缺失键回退内置默认 —— 与云侧「集合为空 = 全走默认」的惰性加载一致。
 */
const db = require('./db');
const util = require('../../core/util');
const config = require('../../core/config');
const errcode = require('../../core/errcode');

const ECODE = errcode.CODE;

const T = db.TABLE;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 东八区偏移：本进程跑在开发者机器上（TZ 不定），与云侧 lib.js 同法纠偏 */
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
/** activeDates 连续活跃窗口上限：与云侧 rules.js 同值，防数组膨胀 */
const ACTIVE_KEEP_DAYS = 35;

/* ==================== 时间工具（与云侧 lib.js 同法） ==================== */

function startOfToday() {
  const shifted = Date.now() + CST_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS - CST_OFFSET_MS;
}

function dateStr(ts) {
  const d = new Date(Number(ts) + CST_OFFSET_MS);
  const p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
  return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
}

/* ==================== 规则读取 ==================== */

/* 临时产品口径：只有「每日登录 +1」可以加积分，其他获取类规则一律停用。
   与 cloudfunctions/coin/rules.js 的 lockEarnRule 同义；恢复多规则经济时一并删除。 */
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

/** 内置默认行。返回 null = 键不存在（连默认表都没有） */
function defaultRule(key) {
  const list = config.COIN_RULES || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].key === key) { return Object.assign({}, list[i]); }
  }
  return null;
}

/** 读单条运行时规则：coin_rules 覆盖内置默认 */
function loadRule(key) {
  const def = defaultRule(key);
  if (!def) { return null; }
  const o = db.findOne(T.COIN_RULE, function (x) { return x.key === key; });
  if (!o) { return lockEarnRule(def); }
  return lockEarnRule({
    key: key,
    name: o.name || def.name,
    delta: Number.isFinite(Number(o.delta)) ? Number(o.delta) : def.delta,
    type: def.type,
    group: def.group,
    dailyLimit: parseInt(o.dailyLimit, 10) || 0,
    once: o.once === undefined ? def.once : !!o.once,
    enabled: o.enabled === undefined ? def.enabled : !!o.enabled,
    remark: o.remark || def.remark
  });
}

/** 全量规则（内置 15 条骨架 + 集合覆盖） */
function allRules() {
  return (config.COIN_RULES || []).map(function (r) {
    const o = loadRule(r.key);
    return o || lockEarnRule(Object.assign({}, r));
  });
}

/* ==================== 记账内核 ==================== */

/** 改余额 + 写流水。rule 键随流水落库供查重与展示（云侧 coin_logs.rule 同义） */
function applyDelta(user, delta, reason, type, refId, ruleKey) {
  const balance = (Number(user.coins) || 0) + delta;
  db.update(T.USER, user.id, { coins: balance });
  db.insert(T.COIN_LOG, {
    user_id: user.id,
    delta: delta,
    reason: reason,
    type: type,
    ref_id: refId || '',
    rule: ruleKey || '',
    balance_after: balance
  }, 'CL');
  return balance;
}

/** ref_id 业务幂等查重：同一 (user, rule, ref_id) 只记一次 */
function findDup(userId, ruleKey, refId) {
  if (!refId) { return null; }
  return db.findOne(T.COIN_LOG, function (c) {
    return String(c.user_id) === String(userId) && c.rule === ruleKey && c.ref_id === refId;
  }) || null;
}

/** 当日已记次数（dailyLimit 用，东八区自然日） */
function countTodayGranted(userId, ruleKey) {
  const since = startOfToday();
  return db.filter(T.COIN_LOG, function (c) {
    return String(c.user_id) === String(userId) && c.rule === ruleKey
      && Number(c.create_time) >= since;
  }).length;
}

/** once 查重：历史上发过一次即拒绝（如 verify） */
function everGranted(userId, ruleKey) {
  return db.findOne(T.COIN_LOG, function (c) {
    return String(c.user_id) === String(userId) && c.rule === ruleKey;
  }) !== null;
}

/**
 * 发放内核（永不抛错，静默 granted:false）。
 * 防刷三道闸与云侧 grantCore 同序：enabled → ref_id 幂等 → once → dailyLimit。
 * 未知规则/用户缺失返回 { granted:false, reason_code:'unknown' } —— 记账永远不该
 * 把业务链路炸掉（云侧由 lib.grant 吞错达成同一效果）。
 */
function grantCore(userId, ruleKey, deltaOverride, refId) {
  const rule = loadRule(ruleKey);
  if (!rule) { return { granted: false, reason_code: 'unknown' }; }
  if (!rule.enabled) { return { granted: false, reason_code: 'disabled', rule: rule }; }

  const user = db.find(T.USER, userId);
  if (!user) { return { granted: false, reason_code: 'unknown' }; }

  const dup = findDup(user.id, ruleKey, refId);
  if (dup) {
    return { granted: false, reason_code: 'dup', rule: rule,
      delta: dup.delta, balance: Number(user.coins) || 0 };
  }
  if (rule.once && everGranted(user.id, ruleKey)) {
    return { granted: false, reason_code: 'once', rule: rule };
  }
  if (rule.dailyLimit > 0 && countTodayGranted(user.id, ruleKey) >= rule.dailyLimit) {
    return { granted: false, reason_code: 'daily_limit', rule: rule,
      balance: Number(user.coins) || 0 };
  }

  const delta = Number.isFinite(Number(deltaOverride))
    ? Math.abs(Number(deltaOverride)) : Math.abs(rule.delta);
  if (delta <= 0) { return { granted: false, reason_code: 'zero', rule: rule }; }

  const balance = applyDelta(user, delta, rule.name, 'reward', refId, ruleKey);
  return { granted: true, duplicated: false, delta: delta, balance: balance, rule: rule };
}

/**
 * 消耗内核（拒绝返回 { ok:false, code, msg }，由调用方转 r.fail）。
 * 与 grant 不同：拒绝必须拦住业务 —— 发布/兑换靠它拦截余额不足。
 */
function spendCore(userId, ruleKey, costOverride, refId) {
  const rule = loadRule(ruleKey);
  if (!rule) {
    return { ok: false, code: ECODE.PARAM_INVALID, msg: '未知的柚币规则：' + ruleKey };
  }
  if (!rule.enabled) {
    return { ok: false, code: ECODE.STATE_INVALID, msg: '该规则暂未启用：' + rule.name };
  }
  const user = db.find(T.USER, userId);
  if (!user) { return { ok: false, code: ECODE.NOT_LOGIN, msg: '请先登录' }; }

  const dup = findDup(user.id, ruleKey, refId);
  if (dup) {
    return { ok: true, data: { granted: false, duplicated: true,
      delta: -dup.delta, balance: Number(user.coins) || 0 } };
  }

  let cost = Math.abs(Number(costOverride));
  if (!Number.isFinite(cost) || cost === 0) { cost = Math.abs(Number(rule.delta)); }
  if (!Number.isFinite(cost) || cost === 0) {
    return { ok: false, code: ECODE.STATE_INVALID, msg: '消耗数值配置异常：' + ruleKey };
  }

  const balance = Number(user.coins) || 0;
  if (balance < cost) {
    return { ok: false, code: ECODE.PARAM_INVALID,
      msg: rule.name + '需要 ' + cost + ' 柚币，还差 ' + (cost - balance) + '（做任务可赚柚币）' };
  }

  const after = applyDelta(user, -cost, rule.name, 'cost', refId, ruleKey);
  return { ok: true, data: { granted: true, duplicated: false, delta: -cost, balance: after } };
}

/* ==================== 业务门面（镜像云侧 lib.grant / lib.spend） ==================== */

/**
 * 业务发放门面：不覆盖数值（按 coin_rules 配置发），ref_id 进幂等键。
 * 云侧业务函数统一走 _shared/lib.js 的 grant(openid, ruleKey, refId)，转 coin.grant；
 * mock 侧业务文件对应走本门面，不要直接调 grantCore 传错参数槽。
 */
function grant(userId, ruleKey, refId) {
  return grantCore(userId, ruleKey, undefined, refId);
}

/** 业务消耗门面：按规则默认数值扣（发布类消耗），ref_id 进幂等键 */
function spend(userId, ruleKey, refId) {
  return spendCore(userId, ruleKey, undefined, refId);
}

/**
 * 活跃签到（镜像云侧 coin.touch）。
 * 维护 users.activeDates[]（最近 35 天 'YYYY-MM-DD' 去重）：
 *   · 今天首次 touch → grantCore('daily_login', ref='daily_login_<date>')
 *   · 连续活跃（含今天）满 7 天 → grantCore('active7', ref='active7_<段首日>')
 * 返回 { date, streak, daily_login, active7 }；用户不存在返回 null（调用方静默）。
 */
function touch(userId) {
  const user = db.find(T.USER, userId);
  if (!user) { return null; }

  const today = dateStr(Date.now());
  let dates = [].concat(user.activeDates || []);
  const firstToday = dates.indexOf(today) === -1;
  if (firstToday) {
    dates.push(today);
    dates.sort();
  }

  /* 连续段：从今天向前找连续命中的天数，cursor 最终停在段首日 */
  let streak = 1;
  let cursor = today;
  const dateSet = {};
  dates.forEach(function (d) { dateSet[d] = true; });
  for (let i = 1; i < ACTIVE_KEEP_DAYS; i++) {
    const prev = dateStr(startOfToday() - i * DAY_MS);
    if (!dateSet[prev]) { break; }
    streak += 1;
    cursor = prev;
  }

  /* 只保留最近 35 天 */
  const keep = [];
  for (let i = 0; i < ACTIVE_KEEP_DAYS; i++) {
    const d = dateStr(Date.now() - i * DAY_MS);
    if (dateSet[d]) { keep.push(d); }
  }
  keep.reverse();
  db.update(T.USER, user.id, { activeDates: keep });

  const out = { date: today, streak: streak, daily_login: null, active7: null };
  if (firstToday) {
    out.daily_login = grantCore(user.id, 'daily_login', undefined, 'daily_login_' + today);
  }
  if (streak >= 7) {
    out.active7 = grantCore(user.id, 'active7', undefined, 'active7_' + cursor);
  }
  return out;
}

module.exports = {
  defaultRule: defaultRule,
  loadRule: loadRule,
  allRules: allRules,
  grantCore: grantCore,
  spendCore: spendCore,
  grant: grant,
  spend: spend,
  touch: touch
};
