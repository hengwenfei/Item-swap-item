/**
 * Mock 柚币数据源（P3）
 * 对应表：coin_logs → tbl_coin_log、gift_exchanges → tbl_gift_exchange、users.coins
 * 与 cloud 侧 coin 云函数的 rank / exchange / log 同形。
 *
 * ⚠️ 与 cloud 相同的硬约束：users.coins 的变更只应发生在 rules.js 引擎的 applyDelta
 *    （对应 cloud 侧 _shared/rules.js 引擎 + lib.reward 转 coin.reward），其余任何 mock 文件不得直接改 users.coins。
 *
 * ⚠️ 一期无事务：「落订单 / 扣币 / 扣库存」三步非原子，与 cloud 侧同序（订单可反查补偿）。
 * coin.reward 是服务端专用 action（cloud 侧拒绝 wx_client 直调），客户端契约没有它，mock 不提供。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const store = require('../../core/store');
const userMock = require('./user');
const coinRules = require('./rules');

const T = db.TABLE;

const MAX_EXCHANGE_QUANTITY = 10;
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

/** 商家权益判定：老数据无 kind 一律视为实物礼品 */
function isCoupon(gift) { return !!gift && gift.kind === 'coupon'; }

/** 券码：10 位、剔除易混字符，落库前查重 */
function genCouponCode() {
  for (let i = 0; i < 5; i++) {
    let code = '';
    for (let j = 0; j < COUPON_CODE_LEN; j++) {
      code += COUPON_CHARSET.charAt(Math.floor(Math.random() * COUPON_CHARSET.length));
    }
    const dup = db.findOne(T.GIFT_EXCHANGE, function (x) { return x.coupon_code === code; });
    if (!dup) return code;
  }
  return '';
}

/** 订单展示态：状态文案按实物 / 商家权益分口径，券附有效期与过期标记 */
function orderView(o) {
  const x = Object.assign({}, o);
  const coupon = o.kind === 'coupon';
  const map = coupon ? COUPON_ORDER_STATUS_TEXT : GIFT_ORDER_STATUS_TEXT;
  x.status_text = map[o.status] || o.status;
  x.time_text = util.formatTime(o.create_time);
  if (coupon) {
    x.valid_until_text = o.valid_until ? util.formatTime(o.valid_until) : '';
    x.expired = o.status === 'pending' && Number(o.valid_until) < Date.now();
    if (x.expired) { x.status_text = '已过期'; }
  }
  return x;
}

/** 当前登录用户（mock 无服务端身份，「当前登录者」取 store 当前用户） */
function meUser() {
  const id = store.getUserId();
  return id ? db.find(T.USER, id) : null;
}

/** 任意写操作前置校验，与 cloud ctx.needWritable 同义：仅封禁拦截 */
function needWritable() {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  return userMock.checkControl(me.id).then(function (res) {
    if (res.data && res.data.banned) {
      return r.fail(r.CODE.CONTROLLED, res.data.reason || '');
    }
    return r.ok(me);
  });
}

/** 柚币排行。query: { range: week|month|half|year } */
function rank(query) {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const q = query || {};
  const days = RANGE_DAYS[q.range] || RANGE_DAYS.month;
  const since = Date.now() - days * DAY_MS;

  const sums = {};
  db.filter(T.COIN_LOG, function (c) { return Number(c.delta) > 0; })
    .forEach(function (c) {
      if (Number(c.create_time) < since || !c.user_id) return;
      sums[c.user_id] = (sums[c.user_id] || 0) + Number(c.delta);
    });

  const ids = Object.keys(sums).sort(function (a, b) { return sums[b] - sums[a]; });
  const list = [];
  /* 剔除水军后的完整名次序（V2-plan.2 D7），me.rank 与榜单同一口径 */
  const rankedIds = [];
  for (let i = 0; i < ids.length && list.length < RANK_LIMIT; i++) {
    const u = db.find(T.USER, ids[i]);
    if (!u) continue;
    /* V2-plan.2 D7：水军号不进荣誉墙/排行（默认剔除，无后台开关） */
    if (u.isFake) continue;
    rankedIds.push(u.id);
    list.push({
      rank: list.length + 1,
      user_id: u.id,
      nickName: u.nickName || '邻居',
      avatar: u.avatar || '',
      coins: sums[ids[i]],
      /* 荣誉墙只表达业主认证：owner_verified=1（历史数据 owner_status=2 兜底）才显示角标 */
      verified: u.verified === 0 ? 0 : 1,
      owner_verified: (u.owner_verified === 1 || u.owner_verified === true ||
        Number(u.owner_status) === 2) ? 1 : 0
    });
  }

  return r.ok({
    range: q.range || 'month',
    since: since,
    list: list,
    me: {
      user_id: me.id,
      coins: sums[me.id] || 0,
      rank: rankedIds.indexOf(me.id) > -1 ? rankedIds.indexOf(me.id) + 1 : 0
    }
  });
}

/** 礼品 / 商家权益兑换。payload: { gift_id, quantity } */
function exchange(payload) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const p = payload || {};
    let quantity = Math.max(1, parseInt(p.quantity, 10) || 1);

    const gift = db.find(T.GIFT, p.gift_id);
    if (!gift) return r.fail(r.CODE.NOT_FOUND, '礼品不存在');
    if (gift.status && gift.status !== 'online') return r.fail(r.CODE.STATE_INVALID, '礼品已下架');

    const coupon = isCoupon(gift);
    if (coupon) {
      if (quantity > 1) return r.fail(r.CODE.PARAM_INVALID, '商家权益每次限兑 1 份');
      quantity = 1;
    } else if (quantity > MAX_EXCHANGE_QUANTITY) {
      return r.fail(r.CODE.PARAM_INVALID, '单次最多兑换 ' + MAX_EXCHANGE_QUANTITY + ' 件');
    }

    const unit = Number(gift.coin) || 0;
    if (unit <= 0) return r.fail(r.CODE.STATE_INVALID, '礼品价格配置异常');
    const cost = unit * quantity;

    const balance = Number(me.coins) || 0;
    if (balance < cost) return r.fail(r.CODE.PARAM_INVALID, '柚币不足，还差 ' + (cost - balance));
    if (Number(gift.stock) < quantity) return r.fail(r.CODE.STATE_INVALID, '库存不足');

    const merchant = String(gift.merchant || '').trim();
    if (coupon && !merchant) return r.fail(r.CODE.STATE_INVALID, '商家信息配置异常');
    const validDays = Math.min(VALID_DAYS_MAX, Math.max(1, parseInt(gift.valid_days, 10) || DEFAULT_VALID_DAYS));

    /* 与 cloud 同序：先落订单、再扣币、最后扣库存，快照礼品当时的商家与有效期 */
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
      orderData.coupon_code = genCouponCode();
      orderData.valid_until = Date.now() + validDays * DAY_MS;
      if (!orderData.coupon_code) return r.fail(r.CODE.STATE_INVALID, '券码生成失败，请稍后重试');
    }

    const order = db.insert(T.GIFT_EXCHANGE, orderData, 'GEX');

    const spend = coinRules.spendCore(me.id, 'exchange_gift', cost, order.id);
    if (!spend.ok) {
      return r.fail(spend.code, spend.msg);
    }
    const after = spend.data.balance;
    db.update(T.GIFT, gift.id, { stock: Number(gift.stock) - quantity });

    return r.ok({ order: order, balance: after });
  });
}

/** 我的兑换记录（实物订单 + 商家券）。query: { page, pageSize } */
function myExchanges(query) {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const q = query || {};
  const rows = db.filter(T.GIFT_EXCHANGE, function (o) { return String(o.user_id) === String(me.id); })
    .sort(function (a, b) { return b.create_time - a.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(orderView);
  return r.ok(res);
}

/** 我的柚币流水。query: { page, pageSize } */
function log(query) {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const q = query || {};
  const rows = db.filter(T.COIN_LOG, function (c) { return String(c.user_id) === String(me.id); })
    .sort(function (a, b) { return b.create_time - a.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (c) {
    const o = Object.assign({}, c);
    o.time_text = util.formatTime(c.create_time);
    return o;
  });
  res.balance = Number(me.coins) || 0;
  return r.ok(res);
}

module.exports = {
  rank: rank,
  rules: function () { return r.ok(coinRules.allRules()); },
  exchange: exchange,
  myExchanges: myExchanges,
  log: log
};
