/**
 * 云函数 coin —— 柚币统一记账（**全项目唯一允许改 users.coins 的出口**）
 *
 * 对外 6 个 action：
 *   coin.reward   服务端发奖励（仅允许云函数之间调用）⚠️ 已废弃：仅作存量兼容
 *                 入口保留，新业务一律走 rules.js 的规则引擎（V2-plan.2 D6）
 *   coin.exchange 礼品 / 商家权益兑换扣减（客户端可调，需登录且未被封禁）
 *                 V2-plan.2 起扣币经 spendCore（规则键 exchange_gift）记账；
 *                 商家权益（gifts.kind='coupon'）下单即生成券码与有效期
 *   coin.myExchanges 我的兑换记录（实物订单 + 商家券，含状态与过期标记）
 *   coin.log      我的柚币流水
 *   coin.rank     柚币排行（本周 / 30 天 / 半年 / 今年，list 带 owner_verified 供荣誉墙渲染；
 *                 V2-plan.2 D7：默认剔除 users.isFake 水军号）
 *   gift.list     在线礼品公开读（P3 homeExSec / exchange 页；挂本函数因礼品域属兑换链路）
 *
 * ⚠️ 硬约束（dev-plan-v2 §2.3 / PRD §3）：
 *    任何业务云函数都不得直接改 users.coins，必须经 _shared/lib.js 的
 *    grant()/spend()/reward() 转发到本函数。这条约束靠两件事守住：
 *      ① lib.grant/spend/reward 是 _shared 里仅有的记账调用点，grep 即可审计；
 *      ② 本函数拒绝来自小程序端的记账调用（见 assertServerCall）。
 *
 * ⚠️ 一期没有数据库事务：兑换的「扣币 / 扣库存 / 落订单」三步非原子。
 *    顺序取「先落订单、再扣币、最后扣库存」，任一步失败都能靠订单反查补偿；
 *    数据量上来后应改成事务或对账任务，这属于一期已知取舍。
 */
const lib = require('./lib');
const rulesCore = require('./rules').core;

const CODE = lib.CODE;

/** 兑换数量上限：防止一次把库存与余额算错 */
const MAX_EXCHANGE_QUANTITY = 10;

/** 排行榜时间窗（天）。与原型「近一周 / 30 天 / 半年 / 今年」对齐 */
const RANGE_DAYS = { week: 7, month: 30, half: 182, year: 365 };
const DAY_MS = 24 * 60 * 60 * 1000;
const RANK_LIMIT = 20;

/* ---- 商家权益（gifts.kind='coupon'）---- */
const COUPON_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const COUPON_CODE_LEN = 10;
const DEFAULT_VALID_DAYS = 30;
const VALID_DAYS_MAX = 3650;
const GIFT_ORDER_STATUS_TEXT = { pending: '待发货', shipped: '已发货', canceled: '已取消' };
const COUPON_ORDER_STATUS_TEXT = { pending: '待使用', used: '已核销', canceled: '已取消' };

/**
 * 拒绝小程序端直接调 reward。
 *
 * 只有云函数之间调用才允许发币。微信侧 getWXContext().SOURCE 能区分来源：
 *   wx_client / wx_devtools  → 小程序端发起，必须拒绝（否则用户可自造 +10000）
 *   wx_server / 空           → 云函数间调用 / 沙箱，放行
 * 不拿 OPENID 是否为空来判断：不同运行时对被调函数的上下文透传策略不一致。
 */
function assertServerCall() {
  const w = lib.cloud.getWXContext() || {};
  if (w.SOURCE === 'wx_client' || w.SOURCE === 'wx_devtools') {
    throw lib.biz(CODE.NO_PERMISSION, '柚币记账只能由服务端发起');
  }
}

/** 写一笔流水并把余额改掉，返回变动后的余额 */
async function change(user, delta, reason, type, refId) {
  await lib.inc('users', user.id, 'coins', delta);
  const balance = (Number(user.coins) || 0) + delta;
  await lib.add('coinLogs', {
    user_id: user.id,
    delta: delta,
    reason: reason,
    type: type || 'reward',
    ref_id: refId || '',
    balance_after: balance
  }, { openid: user._openid });
  return balance;
}

/* ==================== handler ==================== */

/**
 * 服务端发奖励。参数：openid（目标用户）/ delta（正整数）/ reason
 *
 * ⚠️ V2-plan.2 D6 起废弃：新业务一律走 rules.js 的 coin.grant（按规则键记账，
 * 数值读 coin_rules 可配）。本入口仅作存量兼容保留（dev-plan-v2 R11），
 * 流水的 rule 字段为空串，不参与 once/dailyLimit 防刷 —— 这是它与 grant 的
 * 本质差别，也是必须迁移的原因。
 */
async function reward(ctx) {
  assertServerCall();
  const ev = ctx.event || {};
  const openid = String(ev.openid || '').trim();
  const delta = parseInt(ev.delta, 10);
  if (!openid) { throw lib.biz(CODE.PARAM_INVALID, '缺少记账用户'); }
  if (isNaN(delta) || delta <= 0) { throw lib.biz(CODE.PARAM_INVALID, '奖励数值必须为正整数'); }

  const user = await lib.findOne('users', { _openid: openid });
  if (!user) { throw lib.biz(CODE.NOT_FOUND, '用户不存在'); }

  /* 业务幂等：同一 ref_id 对同一用户只记一次。
     双方同时点「确认成交」时两条请求都会走 finished 分支，靠这里兜住重复发放。 */
  const refId = String(ev.ref_id || '').trim();
  if (refId) {
    const dup = await lib.findOne('coinLogs', { user_id: user.id, ref_id: refId, type: 'reward' });
    if (dup) {
      return {
        user_id: user.id,
        delta: dup.delta,
        balance: Number(user.coins) || 0,
        duplicated: true
      };
    }
  }

  const balance = await change(user, delta, String(ev.reason || '奖励'), 'reward', refId);
  await lib.audit(ctx, 'coin.reward', user.id, { delta: delta, reason: ev.reason || '', balance: balance });
  return { user_id: user.id, delta: delta, balance: balance };
}

/** 商家权益判定：老数据无 kind 一律视为实物礼品 */
function isCoupon(gift) { return !!gift && gift.kind === 'coupon'; }

/** 券码：10 位、剔除易混字符，落库前查重 */
async function genCouponCode() {
  for (let i = 0; i < 5; i++) {
    let code = '';
    for (let j = 0; j < COUPON_CODE_LEN; j++) {
      code += COUPON_CHARSET.charAt(Math.floor(Math.random() * COUPON_CHARSET.length));
    }
    const dup = await lib.findOne('giftExchanges', { coupon_code: code });
    if (!dup) { return code; }
  }
  throw lib.biz(CODE.STATE_INVALID, '券码生成失败，请稍后重试');
}

/** 订单展示态：状态文案按实物 / 商家权益分口径，券附有效期与过期标记 */
function orderView(o) {
  const x = Object.assign({}, o);
  const coupon = o.kind === 'coupon';
  const map = coupon ? COUPON_ORDER_STATUS_TEXT : GIFT_ORDER_STATUS_TEXT;
  x.status_text = map[o.status] || o.status;
  x.time_text = lib.formatTime(o.create_time);
  if (coupon) {
    x.valid_until_text = o.valid_until ? lib.formatTime(o.valid_until) : '';
    x.expired = o.status === 'pending' && Number(o.valid_until) < Date.now();
    if (x.expired) { x.status_text = '已过期'; }
  }
  return x;
}

/** 礼品兑换。参数：payload { gift_id, quantity } */
async function exchange(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  let quantity = Math.max(1, parseInt(payload.quantity, 10) || 1);

  const gift = await lib.getOne('gifts', payload.gift_id);
  if (!gift) { throw lib.biz(CODE.NOT_FOUND, '礼品不存在'); }
  if (gift.status && gift.status !== 'online') { throw lib.biz(CODE.STATE_INVALID, '礼品已下架'); }

  const coupon = isCoupon(gift);
  if (coupon) {
    if (quantity > 1) { throw lib.biz(CODE.PARAM_INVALID, '商家权益每次限兑 1 份'); }
    quantity = 1;
  } else if (quantity > MAX_EXCHANGE_QUANTITY) {
    throw lib.biz(CODE.PARAM_INVALID, '单次最多兑换 ' + MAX_EXCHANGE_QUANTITY + ' 件');
  }

  const unit = Number(gift.coin) || 0;
  if (unit <= 0) { throw lib.biz(CODE.STATE_INVALID, '礼品价格配置异常'); }
  const cost = unit * quantity;

  const balance = Number(me.coins) || 0;
  if (balance < cost) { throw lib.biz(CODE.PARAM_INVALID, '柚币不足，还差 ' + (cost - balance)); }
  if (Number(gift.stock) < quantity) { throw lib.biz(CODE.STATE_INVALID, '库存不足'); }

  const merchant = String(gift.merchant || '').trim();
  if (coupon && !merchant) { throw lib.biz(CODE.STATE_INVALID, '商家信息配置异常'); }
  const validDays = Math.min(VALID_DAYS_MAX, Math.max(1, parseInt(gift.valid_days, 10) || DEFAULT_VALID_DAYS));

  /* 下单快照：后续后台改礼品名称 / 商家 / 有效期都不影响历史订单与已发券码 */
  const orderData = {
    user_id: me.id,
    nickName: me.nickName || '',
    gift_id: gift.id,
    gift_name: gift.name,
    gift_cover: gift.cover || '',
    kind: coupon ? 'coupon' : 'gift',
    coin: cost,
    quantity: quantity,
    status: 'pending',
    remark: ''
  };
  if (coupon) {
    orderData.merchant = merchant;
    orderData.valid_days = validDays;
    orderData.use_tip = String(gift.use_tip || '').trim();
    orderData.coupon_code = await genCouponCode();
    orderData.valid_until = Date.now() + validDays * DAY_MS;
  }

  const order = await lib.add('giftExchanges', orderData, { openid: ctx.openid });

  /* V2-plan.2 D6：实物与商家券统一走 exchange_gift（delta=0 按礼品定价），
     merchant_coupon 规则保持二期预留，避免线上 coin_rules 未启用导致兑换被拒。 */
  const spendRes = await rulesCore.spendCore('exchange_gift', me._openid, cost, order.id);
  let after = spendRes.balance;
  if (spendRes.duplicated) { after = Number(me.coins) || 0; }
  await lib.inc('gifts', gift.id, 'stock', -quantity);
  await lib.audit(ctx, 'coin.exchange', order.id, { gift_id: gift.id, kind: orderData.kind, cost: cost, balance: after });

  return { order: order, balance: after };
}

/** 我的兑换记录（实物订单 + 商家券）。参数：query { page, pageSize } */
async function myExchanges(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('giftExchanges', { user_id: me.id }, { field: 'create_time', dir: 'desc' }, 1000);
  const res = lib.paginate(rows, q.page || 1, q.pageSize || lib.LIMITS.PAGE_SIZE);
  res.list = res.list.map(orderView);
  return res;
}

/** 我的柚币流水。参数：query { page, pageSize } */
async function log(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('coinLogs', { user_id: me.id }, { field: 'create_time', dir: 'desc' }, 1000);
  const res = lib.paginate(rows, q.page || 1, q.pageSize || lib.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (r) {
    const o = Object.assign({}, r);
    o.time_text = lib.formatTime(r.create_time);
    return o;
  });
  res.balance = Number(me.coins) || 0;
  return res;
}

/** 柚币排行。参数：query { range: week|month|half|year } */
async function rank(ctx) {
  await ctx.needUser();
  const q = ctx.event.query || {};
  const days = RANGE_DAYS[q.range] || RANGE_DAYS.month;
  const since = Date.now() - days * DAY_MS;

  const rows = await lib.findAll('coinLogs', {}, { field: 'create_time', dir: 'desc' }, 1000);
  const sums = {};
  rows.forEach(function (r) {
    if (Number(r.delta) <= 0) { return; }
    if (Number(r.create_time) < since) { return; }
    if (!r.user_id) { return; }
    sums[r.user_id] = (sums[r.user_id] || 0) + Number(r.delta);
  });

  const ids = Object.keys(sums).sort(function (a, b) { return sums[b] - sums[a]; });
  const list = [];
  /* 剔除水军后的完整名次序（V2-plan.2 D7），me.rank 与榜单同一口径 */
  const rankedIds = [];
  for (let i = 0; i < ids.length && list.length < RANK_LIMIT; i++) {
    const u = await lib.getOne('users', ids[i]);
    if (!u) { continue; }
    /* V2-plan.2 D7：水军号不进荣誉墙/排行（默认剔除，无后台开关） */
    if (u.isFake) { continue; }
    rankedIds.push(u.id);
    list.push({
      rank: list.length + 1,
      user_id: u.id,
      nickName: u.nickName || '邻居',
      avatar: u.avatar || '',
      coins: sums[ids[i]],
      /* 荣誉墙只表达业主认证：任意小区认证过即算（V4 按小区隔离，荣誉墙无小区语境，
         lib.ownerVerifiedComms 含历史数据 owner_status=2 兜底） */
      verified: u.verified === 0 ? 0 : 1,
      owner_verified: (lib.ownerVerifiedComms(u).length > 0 ||
        Number(u.owner_status) === 2) ? 1 : 0
    });
  }

  const me = await ctx.needUser();
  const mine = {
    user_id: me.id,
    coins: sums[me.id] || 0,
    rank: rankedIds.indexOf(me.id) > -1 ? rankedIds.indexOf(me.id) + 1 : 0
  };
  return { range: q.range || 'month', since: since, list: list, me: mine };
}

/** 在线礼品公开读（P3 homeExSec 横向卡 + exchange 页 grid）。参数：无 */
async function listGifts(ctx) {
  const rows = await lib.findAll('gifts', { status: 'online' }, { field: 'create_time', dir: 'desc' });
  rows.sort(function (a, b) {
    const d = (Number(a.sort) || 0) - (Number(b.sort) || 0);
    return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
  });
  return rows;
}

module.exports = lib.mount({
  'coin.reward': reward,
  'coin.exchange': exchange,
  'coin.myExchanges': myExchanges,
  'coin.log': log,
  'coin.rank': rank,
  'gift.list': listGifts
});
