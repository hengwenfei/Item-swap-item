/**
 * 云函数 track —— 全量埋点 handler
 *
 * V2-plan.2 D5 起埋点分流三张表（dev-plan-v2 P9 §埋点）：
 *   stats         PV/事件流（track.report）—— event ∈ TRACK_EVENTS（19 个白名单）
 *   user_actions  行为流（track.act）—— action ∈ USER_ACTION_NAMES（13 个白名单），
 *                 「用户活跃」panel 数据源
 *   trade_events  交易漏斗（track.trade）—— biz ∈ swap/dazi、event ∈ create/join/
 *                 quit/success/fail，「交易数据」panel 数据源
 *
 * 三类均不设鉴权、不做频率限制（与 track.report 同原则）：埋点是只写流水，
 * 丢失无感；但事件名/行为名白名单必须卡住，否则集合会被随手起的名字污染。
 *
 * event 参数名说明：路由键是 event.action（'track.act' / 'track.trade'），
 *   行为名传 `act`、交易步骤传 `trade` —— 均避开保留字 action。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const ENUMS = lib.ENUMS;

const PAGE_MAX = 64;
const COMM_MAX = 32;
const EXTRA_MAX = 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

/** targetType / bizId 等自由文本字段的截断上限（防把流水表当对象存储用） */
const ID_MAX = 64;

/** 管理端按天统计的默认窗口（P9 数据看板：7/30/183/365，默认 30） */
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

/* ==================== 写 ==================== */

/** 埋点上报。参数：{ event, page, comm, extra, ts } */
async function report(ctx) {
  const ev = ctx.event || {};
  const name = String(ev.event || '').trim();
  if (ENUMS.TRACK_EVENTS.indexOf(name) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '未知的埋点事件：' + (name || '(空)'));
  }

  const page = String(ev.page || '').trim().slice(0, PAGE_MAX);
  const comm = String(ev.comm || '').trim().slice(0, COMM_MAX);

  let extra = null;
  if (ev.extra !== undefined && ev.extra !== null) {
    const raw = JSON.stringify(ev.extra);
    if (raw.length > EXTRA_MAX) {
      throw lib.biz(CODE.PARAM_INVALID, 'extra 过大（≤1KB）');
    }
    extra = ev.extra;
  }

  const ts = Number(ev.ts);
  await lib.add('stats', {
    openid: ctx.openid || '',
    event: name,
    page: page,
    comm: comm,
    extra: extra,
    ts: isNaN(ts) ? 0 : ts
  });
  return { tracked: true };
}

/**
 * 行为埋点 → user_actions。参数：{ act, targetType, targetId }。
 * act 必须在 USER_ACTION_NAMES 白名单（13 种，后台「活跃行为分布」的口径）。
 * openid 未登录容许为空串（与 report 同原则：埋点不设登录门槛）。
 */
async function act(ctx) {
  const ev = ctx.event || {};
  const name = String(ev.act || '').trim();
  if (ENUMS.USER_ACTION_NAMES.indexOf(name) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '未知的行为埋点：' + (name || '(空)'));
  }

  const targetType = String(ev.targetType || '').trim().slice(0, ID_MAX);
  const targetId = String(ev.targetId || '').trim().slice(0, ID_MAX);
  const ts = Number(ev.ts);

  await lib.add('userActions', {
    openid: ctx.openid || '',
    action: name,
    targetType: targetType,
    targetId: targetId,
    ts: isNaN(ts) ? 0 : ts
  });
  return { tracked: true };
}

/**
 * 交易漏斗埋点 → trade_events。参数：{ biz, bizId, trade }。
 * biz ∈ swap/dazi（BIZ_KINDS）；trade ∈ create/join/quit/success/fail（TRADE_STEPS）。
 * bizId 必填 —— 漏斗按 bizId 去重聚合成交率，没有业务主键的漏斗行没有分析价值。
 */
async function trade(ctx) {
  const ev = ctx.event || {};
  const biz = String(ev.biz || '').trim();
  if (ENUMS.BIZ_KINDS.indexOf(biz) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '未知的交易业务域：' + (biz || '(空)'));
  }
  const step = String(ev.trade || '').trim();
  if (ENUMS.TRADE_STEPS.indexOf(step) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '未知的漏斗步骤：' + (step || '(空)'));
  }
  const bizId = String(ev.bizId || '').trim().slice(0, ID_MAX);
  if (!bizId) { throw lib.biz(CODE.PARAM_INVALID, '缺少交易对象 id'); }

  const ts = Number(ev.ts);
  await lib.add('tradeEvents', {
    openid: ctx.openid || '',
    biz: biz,
    bizId: bizId,
    event: step,
    ts: isNaN(ts) ? 0 : ts
  });
  return { tracked: true };
}

/* ==================== 读（管理端） ==================== */

/** 明细分页。参数：query { event, comm, days, page, pageSize } */
async function list(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};

  const where = {};
  if (q.event) { where.event = String(q.event); }
  if (q.comm) { where.comm = String(q.comm); }
  const days = parseInt(q.days, 10);
  if (!isNaN(days) && days > 0) {
    where.create_time = lib._.gte(Date.now() - Math.min(days, MAX_DAYS) * DAY_MS);
  }

  const rows = await lib.findAll('stats', where, { field: 'create_time', dir: 'desc' });
  return lib.paginate(rows, q.page, q.pageSize);
}

/**
 * 按天统计。参数：query { days }
 * 返回 [{ date, pv, uv, events: { 事件名: 次数 } }]，按日期升序。
 * 一期数据量下在内存里 group；数据量上来后改 aggregate（action 契约不变）。
 */
async function daily(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const days = lib.clamp(parseInt(q.days, 10) || DEFAULT_DAYS, 1, MAX_DAYS);
  const since = Date.now() - days * DAY_MS;

  const rows = await lib.findAll('stats',
    { create_time: lib._.gte(since) },
    { field: 'create_time', dir: 'asc' });

  const byDate = {};
  rows.forEach(function (r) {
    const date = lib.formatDate(r.create_time);
    if (!byDate[date]) {
      byDate[date] = { date: date, pv: 0, _openidSet: {}, events: {} };
    }
    const bucket = byDate[date];
    bucket.pv += 1;
    if (r.openid) { bucket._openidSet[r.openid] = true; }
    bucket.events[r.event] = (bucket.events[r.event] || 0) + 1;
  });

  const listOut = Object.keys(byDate).sort().map(function (date) {
    const b = byDate[date];
    return { date: date, pv: b.pv, uv: Object.keys(b._openidSet).length, events: b.events };
  });
  return { days: days, since: since, list: listOut };
}

/* ==================== 看板聚合（P9 admin-web 数据看板 panel） ==================== */

/** 折线固定窗口：原型 canvas 4 折线为 14 天 */
const LINE_DAYS = 14;

/**
 * 数据看板聚合。query: { comm?, days? }。
 *   days：KPI 统计窗口（7/30/183/365，默认 30）；折线固定 14 天。
 *   鉴权 needStaff：admin 可传 comm 指定小区（缺省全平台）；host 强制本小区
 *   （传入的 comm 被忽略，与 staffScope 语义一致）。
 *
 * KPI 口径：
 *   uv     窗口内 stats.openid 去重（未登录浏览不计 UV）
 *   posts  窗口内新增的 idles + wants + feeds（提交即算，待审不曝光但计入发布量）
 *   deals  窗口内 deal_time 落定的 swap_records（status=done）
 *   coins  窗口内 coin_logs 正流水求和（奖励发放量，兑换扣减不计）
 *
 * 小区口径：stats.comm 等值；idles/wants.community_id 等值；feeds.comms 含；
 *   swap_records.community_id 等值；coin_logs 与 gift_exchanges 无小区字段，
 *   按发放/兑换对象的用户归属（users.comms 含 或 community_id 等值）间接过滤。
 * 一期在内存里聚合（与 daily 同口径取舍）；数据量上来后改 aggregate，契约不变。
 */
async function overview(ctx) {
  const me = await ctx.needStaff();
  const q = ctx.event.query || {};

  let scope = lib.staffScope(me);
  if (!scope && q.comm) { scope = String(q.comm || '').trim(); }
  const days = lib.clamp(parseInt(q.days, 10) || DEFAULT_DAYS, 1, MAX_DAYS);
  const now = Date.now();
  const kpiSince = now - days * DAY_MS;
  /* 行集窗口取 max(KPI 窗口, 折线窗口)：days=7 时折线仍要完整 14 天 */
  const aggSince = now - Math.max(days, LINE_DAYS) * DAY_MS;

  /* 折线桶：以本地日期串为 key（与 daily 的 formatDate 同口径），含今天共 14 天 */
  const dateKeys = [];
  const todayZero = new Date();
  todayZero.setHours(0, 0, 0, 0);
  for (let i = LINE_DAYS - 1; i >= 0; i--) {
    dateKeys.push(lib.formatDate(todayZero.getTime() - i * DAY_MS));
  }
  const buckets = {};
  dateKeys.forEach(function (d) {
    buckets[d] = { date: d, pv: 0, posts: 0, deals: 0, exchanges: 0 };
  });
  function bump(ts, key, n) {
    if (!ts) { return; }
    const b = buckets[lib.formatDate(Number(ts))];
    if (b) { b[key] += (n || 1); }
  }

  /* 活跃 UV（stats） */
  const statWhere = { create_time: lib._.gte(aggSince) };
  if (scope) { statWhere.comm = scope; }
  const statRows = await lib.findAll('stats', statWhere, null, 2000);
  const uvSet = {};
  statRows.forEach(function (s) {
    if (s.create_time >= kpiSince && s.openid) { uvSet[s.openid] = true; }
    bump(s.create_time, 'pv');
  });
  const uv = Object.keys(uvSet).length;

  /* 发布内容（idles + wants + feeds） */
  const idleRows = await lib.findAll('idles', { create_time: lib._.gte(aggSince) }, null, 2000);
  const wantRows = await lib.findAll('wants', { create_time: lib._.gte(aggSince) }, null, 2000);
  const feedRows = await lib.findAll('feeds', { create_time: lib._.gte(aggSince) }, null, 2000);
  const scopeIdle = scope ? idleRows.filter(function (p) { return String(p.community_id || '') === scope; }) : idleRows;
  const scopeWant = scope ? wantRows.filter(function (p) { return String(p.community_id || '') === scope; }) : wantRows;
  const scopeFeed = scope
    ? feedRows.filter(function (f) { return [].concat(f.comms || []).indexOf(scope) > -1; })
    : feedRows;
  const kpiPosts = scopeIdle.concat(scopeWant, scopeFeed).filter(function (x) { return x.create_time >= kpiSince; });
  kpiPosts.forEach(function (x) { bump(x.create_time, 'posts'); });

  /* 置换成交（swap_records status=done，以 deal_time 判窗口与折线） */
  const doneRows = (await lib.findAll('swap_records', { status: 'done' }, null, 2000))
    .filter(function (x) { return Number(x.deal_time) >= aggSince; });
  const scopeDeals = scope
    ? doneRows.filter(function (x) { return String(x.community_id || '') === scope; })
    : doneRows;
  scopeDeals.forEach(function (x) {
    if (Number(x.deal_time) >= kpiSince) { bump(x.deal_time, 'deals'); }
  });
  const kpiDeals = scopeDeals.filter(function (x) { return Number(x.deal_time) >= kpiSince; }).length;

  /* 小区归属索引：柚币流水与兑换订单无小区字段，按用户归属间接过滤 */
  let inComm = null;
  if (scope) {
    const members = await lib.findAll('users', {}, null, 2000);
    inComm = {};
    members.forEach(function (u) {
      const comms = [].concat(u.comms || []);
      if (comms.indexOf(scope) > -1 || String(u.community_id || '') === scope) { inComm[u.id] = true; }
    });
  }

  /* 柚币发放量（coin_logs 正流水；发放不计入兑换折线） */
  const coinRows = await lib.findAll('coin_logs', { create_time: lib._.gte(aggSince) }, null, 3000);
  let kpiCoins = 0;
  coinRows.forEach(function (c) {
    if (Number(c.delta) > 0 && (!inComm || inComm[c.user_id])) {
      if (c.create_time >= kpiSince) { kpiCoins += Number(c.delta); }
    }
  });

  const orderRows = await lib.findAll('gift_exchanges', { create_time: lib._.gte(aggSince) }, null, 2000);
  orderRows.forEach(function (o) {
    if (!inComm || inComm[o.user_id]) { bump(o.create_time, 'exchanges'); }
  });

  return {
    scope: scope || '',
    days: days,
    kpi: { uv: uv, posts: kpiPosts.length, deals: kpiDeals, coins: kpiCoins },
    lines: dateKeys.map(function (d) { return buckets[d]; })
  };
}

module.exports = lib.mount({
  'track.report': report,
  'track.act': act,
  'track.trade': trade,
  'track.list': list,
  'track.daily': daily,
  'track.overview': overview
});
