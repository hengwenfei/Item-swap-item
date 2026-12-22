/**
 * 云函数 admin —— 数据看板三面板（V2-plan.2 D7，admin-web 增长组 panel）
 *
 * 对外 3 个 action（均 needStaff，host 数据自动限本小区；SERVER_ONLY_ACTIONS 白名单）：
 *   admin.dash   ['query']   数据看板：8 值 KPI + 注册/交易漏斗 + 14 天核心趋势
 *                          + 活跃行为分布 + 埋点事件明细（原型 index1.html p-dash）
 *   admin.active ['query']   用户活跃：5 值 KPI + 按用户活跃汇总 + 明细最近 200 条
 *   admin.funnel ['query']   交易数据：swap/dazi 双漏斗 + 成交率 + 明细（奖励归属列）
 *
 * ── 水军剔除（D7 全站口径） ─────────────────────────────
 * query.includeFake 缺省 false：users.isFake=true 的行为全部不计入 KPI 与列表；
 * 后台勾「含水军数据」传 true 才还原。剔除在聚合入口一次完成（fakeIds 索引），
 * 各聚合体只查一次 users 全表 —— 一期数据量下内存过滤（与 track.overview 同取舍）。
 */
const lib = require('./lib');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const LINE_DAYS = 14;
const DETAIL_MAX = 200;

/** 窗口解析：days ∈ fRange 四档（7/30/183/365），默认 30 */
function winDays(q) {
  return lib.clamp(parseInt(q.days, 10) || DEFAULT_DAYS, 1, MAX_DAYS);
}

/**
 * 统计窗口：优先用后台自选的日期区间（start/end 毫秒时间戳），
 * 缺省回落 days 四档。前端 end 取当日 23:59:59.999，所以区间含首尾两天。
 * 返回 until 而非固定 Date.now()：查看历史区间时不能把区间之后的新数据算进来。
 */
function windowOf(q) {
  const now = Date.now();
  const s = Number(q.start) || 0;
  const e = Number(q.end) || 0;
  if (s > 0 && e > 0 && e >= s) {
    return { since: s, until: e, days: Math.max(1, Math.ceil((e - s + 1) / DAY_MS)) };
  }
  const days = winDays(q);
  return { since: now - days * DAY_MS, until: now, days: days };
}

/**
 * 水军索引：{ fakeOpenid:Set, fakeId:Set, byOpenid:{openid→user}, byId:{id→user}, list:users[] }。
 * includeFake=true 时 fake 集为空，索引仍返回（昵称回显、新增人数对照要用）。
 */
async function loadUsers(includeFake) {
  const users = await lib.findAll('users', {}, null, 2000);
  const out = { fakeOpenid: {}, fakeId: {}, byOpenid: {}, byId: {}, list: users };
  users.forEach(function (u) {
    if (u._openid) { out.byOpenid[u._openid] = u; }
    out.byId[u.id] = u;
    if (!includeFake && u.isFake) {
      if (u._openid) { out.fakeOpenid[u._openid] = true; }
      out.fakeId[u.id] = true;
    }
  });
  return out;
}

/** 剔除水军后的行为行（openid 或 user_id 命中即弃） */
function notFake(row, idx) {
  if (row.openid && idx.fakeOpenid[row.openid]) { return false; }
  if (row.user_id && idx.fakeId[row.user_id]) { return false; }
  return true;
}

/* ==================== 数据看板 ==================== */

/** 8 值 KPI + 双漏斗 + 14 天趋势 + 行为分布 + 事件明细 */
async function dash(ctx) {
  const me = await ctx.needStaff();
  const q = ctx.event.query || {};
  const win = windowOf(q);
  const days = win.days;
  const now = win.until;
  const kpiSince = win.since;
  const aggSince = now - Math.max(days, LINE_DAYS) * DAY_MS;
  const comm = lib.staffScope(me) || String(q.comm || '').trim();
  const includeFake = !!q.includeFake;
  const idx = await loadUsers(includeFake);

  /* stats：trend（14 天四线）+ uv + regDone + events */
  const statWhere = { create_time: lib._.gte(aggSince) };
  if (comm) { statWhere.comm = comm; }
  const stats = (await lib.findAll('stats', statWhere, null, 3000))
    .filter(function (s) { return s.create_time <= now && notFake(s, idx); });
  const uvSet = {};
  let regDone = 0;
  stats.forEach(function (s) {
    if (s.create_time >= kpiSince) {
      if (s.openid) { uvSet[s.openid] = true; }
      if (s.event === 'register_done') { regDone += 1; }
    }
  });

  /* 注册成功量统一走 users 口径：近时间窗建档、选过小区（comms 非空）、
     非水军、非后台账号。register_done 是客户端埋点，登录建档后中途退出选
     小区、或 track 失败都会漏记，只保留为埋点完整性参考值（regEvents），
     不再作为 KPI 主值 —— 否则会与信息看板的注册人数长期对不上。 */
  const regUsers = idx.list.filter(function (u) {
    if (!(Number(u.create_time) >= kpiSince && Number(u.create_time) <= now)) { return false; }
    if (!includeFake && u.isFake) { return false; }
    /* 后台账号不是走注册流程建的档，KPI 事件里本来也不会有，排除才同口径 */
    if (lib.isAdmin(u)) { return false; }
    /* 完成注册的标志：选过小区。兼容早期只写 community_id、没有 comms 数组的存量行 */
    const comms = (u.comms || []).slice();
    if (!comms.length && u.community_id) { comms.push(String(u.community_id)); }
    if (!comms.length) { return false; }
    if (comm && comms.indexOf(comm) === -1) { return false; }
    return true;
  }).length;

  const dateKeys = [];
  for (let i = LINE_DAYS - 1; i >= 0; i--) {
    dateKeys.push(lib.formatDate(now - i * DAY_MS));
  }
  const buckets = {};
  dateKeys.forEach(function (d) {
    buckets[d] = { day: d, app_launch: 0, register_done: 0, publish_submit: 0, share: 0 };
  });
  const evCount = {};
  stats.forEach(function (s) {
    const b = buckets[lib.formatDate(s.create_time)];
    if (b) {
      if (s.event === 'app_launch') { b.app_launch += 1; }
      if (s.event === 'register_done') { b.register_done += 1; }
      if (s.event === 'publish_submit') { b.publish_submit += 1; }
    }
    if (s.create_time >= kpiSince) { evCount[s.event] = (evCount[s.event] || 0) + 1; }
  });

  /* user_actions：actions KPI + share 趋势线 + actionDist */
  const acts = (await lib.findAll('userActions', { create_time: lib._.gte(aggSince) }, null, 3000))
    .filter(function (a) { return a.create_time <= now && notFake(a, idx); });
  const dist = {};
  acts.forEach(function (a) {
    const b = buckets[lib.formatDate(a.create_time)];
    if (b && a.action === 'share') { b.share += 1; }
    if (a.create_time >= kpiSince) {
      dist[a.action] = (dist[a.action] || 0) + 1;
    }
  });
  const actionDist = (lib.ENUMS.USER_ACTION_NAMES || [])
    .filter(function (k) { return dist[k]; })
    .map(function (k) { return [k, dist[k]]; });

  /* invites / shares：邀请打开量与注册量 */
  const invRows = await lib.findAll('invites', {}, null, 1000);
  const shRows = await lib.findAll('shares', {}, null, 2000);
  let inviteOpen = 0;
  let inviteReg = 0;
  invRows.forEach(function (r) {
    inviteOpen += Number(r.open_count) || 0;
    inviteReg += Number(r.reg_count) || 0;
  });
  shRows.forEach(function (r) { inviteReg += Number(r.reg_count) || 0; });

  /* coin_logs：发放 / 消耗 */
  const coinRows = (await lib.findAll('coinLogs', { create_time: lib._.gte(kpiSince) }, null, 3000))
    .filter(function (c) { return c.create_time <= now && notFake(c, idx); });
  let coinGiven = 0;
  let coinCost = 0;
  coinRows.forEach(function (c) {
    const d = Number(c.delta) || 0;
    if (d > 0) { coinGiven += d; } else { coinCost += -d; }
  });

  /* trade_events：双漏斗 */
  const trades = (await lib.findAll('tradeEvents', { create_time: lib._.gte(kpiSince) }, null, 3000))
    .filter(function (t) { return t.create_time <= now && notFake(t, idx); });
  const funnel = { swap: zero5(), dazi: zero5() };
  trades.forEach(function (t) {
    if (funnel[t.biz] && funnel[t.biz][t.event] !== undefined) { funnel[t.biz][t.event] += 1; }
  });

  const events = Object.keys(evCount).map(function (k) { return [k, evCount[k]]; })
    .sort(function (a, b) { return b[1] - a[1]; });

  return {
    scope: comm,
    days: days,
    range: { start: kpiSince, end: now },
    kpi: {
      uv: Object.keys(uvSet).length,
      regDone: regUsers,
      regEvents: regDone,
      regUsers: regUsers,
      inviteOpen: inviteOpen,
      inviteReg: inviteReg,
      inviteRate: inviteOpen ? Math.round(inviteReg * 100 / inviteOpen) : 0,
      actions: acts.filter(function (a) { return a.create_time >= kpiSince; }).length,
      coinGiven: coinGiven,
      coinCost: coinCost
    },
    funnel: funnel,
    trend: dateKeys.map(function (d) { return buckets[d]; }),
    actionDist: actionDist,
    events: events
  };
}

function zero5() { return { create: 0, join: 0, quit: 0, success: 0, fail: 0 }; }

/* ==================== 用户活跃 ==================== */

/** 发布类/互动类/成交的行为分桶口径（与原型 p-active 三 KPI 一致） */
const PUB_ACTS = ['publish_swap', 'publish_want', 'publish_feed', 'publish_near', 'publish_dazi'];
const INT_ACTS = ['like', 'collect', 'comment', 'follow', 'chat', 'share'];

async function active(ctx) {
  const me = await ctx.needStaff();
  const q = ctx.event.query || {};
  const win = windowOf(q);
  const days = win.days;
  const since = win.since;
  const until = win.until;
  const comm = lib.staffScope(me) || String(q.comm || '').trim();
  const includeFake = !!q.includeFake;
  const idx = await loadUsers(includeFake);

  let rows = (await lib.findAll('userActions', { create_time: lib._.gte(since) }, null, 3000))
    .filter(function (a) { return a.create_time <= until && notFake(a, idx); });
  if (comm) {
    rows = rows.filter(function (a) {
      const u = a.openid ? idx.byOpenid[a.openid] : null;
      return u && ([].concat(u.comms || []).indexOf(comm) > -1 ||
        String(u.community_id || '') === comm);
    });
  }

  let kpi = { total: rows.length, publish: 0, interact: 0, deal: 0 };
  const byUser = {};
  rows.forEach(function (a) {
    if (PUB_ACTS.indexOf(a.action) > -1) { kpi.publish += 1; }
    else if (INT_ACTS.indexOf(a.action) > -1) { kpi.interact += 1; }
    else if (a.action === 'deal_order') { kpi.deal += 1; }

    const u = a.openid ? idx.byOpenid[a.openid] : null;
    const key = u ? u.id : (a.openid || '(未登录)');
    if (!byUser[key]) {
      byUser[key] = { user_id: u ? u.id : '', nickName: u ? (u.nickName || '邻居') : '(未登录)',
        total: 0, publish: 0, interact: 0, deal: 0, last_time: a.create_time };
    }
    const b = byUser[key];
    b.total += 1;
    if (PUB_ACTS.indexOf(a.action) > -1) { b.publish += 1; }
    else if (INT_ACTS.indexOf(a.action) > -1) { b.interact += 1; }
    else if (a.action === 'deal_order') { b.deal += 1; }
    if (a.create_time > b.last_time) { b.last_time = a.create_time; }
  });
  kpi.users = Object.keys(byUser).length;

  const summary = Object.keys(byUser).map(function (k) { return byUser[k]; })
    .sort(function (a, b) { return b.total - a.total || b.last_time - a.last_time; })
    .slice(0, 20)
    .map(function (b) {
      return [b.nickName, b.total, b.publish, b.interact, b.deal, lib.formatTime(b.last_time)];
    });

  const detail = rows.slice(-DETAIL_MAX).reverse().map(function (a) {
    const u = a.openid ? idx.byOpenid[a.openid] : null;
    return [u ? (u.nickName || '邻居') : '(未登录)', a.action, a.targetType || '', lib.formatTime(a.create_time)];
  });

  return { scope: comm, days: days, range: { start: since, end: until }, kpi: kpi, summary: summary, detail: detail };
}

/* ==================== 交易数据 ==================== */

/** success 的奖励归属文案（交易明细末列，与 15 条规则口径一致：响应方 +15 / 参与者 +10） */
function rewardText(biz, event) {
  if (event !== 'success') { return '—'; }
  if (biz === 'swap') { return '响应方 +15'; }
  return '参与者 +10';
}

async function funnel(ctx) {
  const me = await ctx.needStaff();
  const q = ctx.event.query || {};
  const win = windowOf(q);
  const days = win.days;
  const since = win.since;
  const until = win.until;
  const comm = lib.staffScope(me) || String(q.comm || '').trim();
  const includeFake = !!q.includeFake;
  const idx = await loadUsers(includeFake);

  let rows = (await lib.findAll('tradeEvents', { create_time: lib._.gte(since) }, null, 3000))
    .filter(function (t) { return t.create_time <= until && notFake(t, idx); });
  if (comm) {
    rows = rows.filter(function (t) {
      const u = t.openid ? idx.byOpenid[t.openid] : null;
      return u && ([].concat(u.comms || []).indexOf(comm) > -1 ||
        String(u.community_id || '') === comm);
    });
  }

  const agg = { swap: zero5(), dazi: zero5() };
  rows.forEach(function (t) {
    if (agg[t.biz] && agg[t.biz][t.event] !== undefined) { agg[t.biz][t.event] += 1; }
  });
  const rateOf = function (b) { return b.create ? Math.round(b.success * 100 / b.create) : 0; };

  /* 明细标题回查：swap 的 bizId 落 idles/wants，dazi 落 dazi_posts */
  const titles = {};
  const wantTitles = {};
  const daziTitles = {};
  const ids = {};
  rows.forEach(function (t) { ids[t.bizId] = true; });
  const idList = Object.keys(ids);
  if (idList.length) {
    (await lib.findAll('idles', {}, null, 2000)).forEach(function (p) { titles[p.id] = p.title || ''; });
    (await lib.findAll('wants', {}, null, 2000)).forEach(function (p) { wantTitles[p.id] = p.title || ''; });
    (await lib.findAll('dazi_posts', {}, null, 2000)).forEach(function (p) { daziTitles[p.id] = p.title || ''; });
  }

  const detail = rows.slice(-DETAIL_MAX).reverse().map(function (t) {
    const u = t.openid ? idx.byOpenid[t.openid] : null;
    const title = t.biz === 'swap'
      ? (titles[t.bizId] || wantTitles[t.bizId] || t.bizId)
      : (daziTitles[t.bizId] || t.bizId);
    return {
      biz: t.biz,
      biz_id: t.bizId,
      title: title,
      nickName: u ? (u.nickName || '邻居') : '(未登录)',
      event: t.event,
      reward: rewardText(t.biz, t.event),
      time_text: lib.formatTime(t.create_time)
    };
  });

  return {
    scope: comm,
    days: days,
    range: { start: since, end: until },
    swap: agg.swap,
    dazi: agg.dazi,
    swap_rate: rateOf(agg.swap),
    dazi_rate: rateOf(agg.dazi),
    list: detail
  };
}

/**
 * 信息看板（admin.userInfo）：全量用户基础信息明细，供运营核对
 *
 * 与 admin.dash 的区别：这里不做时间窗聚合，直接列 users 明细。
 * 字段口径：
 *   avatar      users.avatar（cloud:// 由前端换临时链接）
 *   nickName    users.nickName
 *   phone       users.phone
 *   channel     由 referrals 归因反推：邀请码 / 分享链接 / 自然注册
 *   coins       users.coins
 *   createTime  users.create_time
 *   lastLogin   stats 里该 openid 最新一条埋点时间（users 表本身没有登录时间字段）
 *
 * 分页在内存里做：users 一次读上限 3000，超出时 capped=true，提示改用搜索缩小范围。
 */
async function userInfo(ctx) {
  const me = await ctx.needStaff();
  const q = (ctx.event && ctx.event.query) || {};
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(q.pageSize) || 20));
  const kw = String(q.keyword || '').trim().toLowerCase();
  const scoped = lib.staffScope(me);
  /* 与数据看板 KPI 同口径：同样受时间区间、小区、水军开关约束，且只算完成注册（选过小区）的人 */
  const win = windowOf(q);
  const days = win.days;
  const since = win.since;
  const until = win.until;
  const includeFake = !!q.includeFake;

  const users = await lib.findAll('users', {}, null, 3000);
  const stats = await lib.findAll('stats', {}, null, 3000);
  const refs = await lib.findAll('referrals', {}, null, 1000);
  const invites = await lib.findAll('invites', {}, null, 500);
  const shares = await lib.findAll('shares', {}, null, 500);

  const ivMap = {};
  invites.forEach(function (i) { ivMap[i.id || i._id] = i; });
  const shMap = {};
  shares.forEach(function (s) { shMap[s.id || s._id] = s; });
  const refMap = {};
  refs.forEach(function (r) {
    if (!Number(r.reg)) { return; }
    refMap[String(r.to_openid)] = r;
  });

  /* 最近登录：users 表没有 login_time，用 stats 该 openid 的最新埋点近似 */
  const lastMap = {};
  stats.forEach(function (s) {
    const t = Number(s.create_time) || Number(s.ts) || 0;
    if (!s.openid || !t) { return; }
    if (t > (lastMap[s.openid] || 0)) { lastMap[s.openid] = t; }
  });

  function channelOf(u) {
    const r = refMap[String(u._openid)] || refMap[String(u.id)];
    if (!r) { return '自然注册'; }
    if (r.via_type === 'invite') {
      const iv = ivMap[String(r.via_id)] || {};
      return iv.code ? ('邀请码 ' + iv.code) : '邀请码';
    }
    if (r.via_type === 'share') {
      const sh = shMap[String(r.via_id)] || {};
      return sh.title ? ('分享 · ' + sh.title) : '分享链接';
    }
    return '自然注册';
  }

  const rows = users.filter(function (u) {
    const comms = (u.comms || []).slice();
    if (!comms.length && u.community_id) { comms.push(String(u.community_id)); }
    /* 小区：主理人锁定本小区；平台管理员按顶栏选择过滤 */
    const commFilter = scoped || String(q.comm || '').trim();
    if (commFilter && comms.indexOf(String(commFilter)) === -1) { return false; }
    /* 与 dash 的 kpi.regDone 完全同口径，否则两个页签的注册数会长期对不上 */
    if (!(Number(u.create_time) >= since && Number(u.create_time) <= until)) { return false; }
    if (!comms.length) { return false; }
    if (!includeFake && u.isFake) { return false; }
    if (lib.isAdmin(u)) { return false; }
    if (!kw) { return true; }
    return (String(u.nickName || '') + ' ' + String(u.phone || '') + ' ' + String(u.id || ''))
      .toLowerCase().indexOf(kw) > -1;
  });

  rows.sort(function (a, b) {
    return (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
  });

  const total = rows.length;
  const start = (page - 1) * pageSize;
  const list = rows.slice(start, start + pageSize).map(function (u) {
    return {
      id: u.id || u._id || '',
      avatar: u.avatar || u.headimgurl || '',
      nickName: u.nickName || '邻居',
      phone: u.phone || '',
      channel: channelOf(u),
      coins: Number(u.coins) || 0,
      createTime: Number(u.create_time) || 0,
      lastLogin: lastMap[u._openid] || 0,
      fake: !!u.isFake
    };
  });

  return {
    total: total,
    days: days,
    range: { start: since, end: until },
    page: page,
    pageSize: pageSize,
    hasMore: start + list.length < total,
    capped: users.length >= 3000,
    list: list
  };
}

module.exports = lib.mount({
  'admin.dash': dash,
  'admin.active': active,
  'admin.funnel': funnel,
  'admin.userInfo': userInfo
});
