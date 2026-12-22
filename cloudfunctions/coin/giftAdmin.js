/**
 * 云函数 coin —— 礼品与兑换订单管理端（P9 admin-web「柚币与礼品」panel）
 *
 * 对外 8 个 action（均 needAdmin + 审计；客户端 ROUTES 不声明，
 * 见 check-cloud-routes.js 的 SERVER_ONLY_ACTIONS 白名单）：
 *   gift.listAll['query']         全部礼品 / 商家权益（含下架）
 *   gift.create['payload']         新增礼品 / 商家权益
 *   gift.update['id','payload']    修改礼品（上下架即改 status）
 *   gift.remove['id']             删除礼品（有订单引用时拒删，只许下架）
 *   exchange.listAll['query']      兑换订单列表（status 过滤 + 分页）
 *   exchange.ship['id','payload']  实物订单发货：pending → shipped
 *   exchange.redeem['payload']     商家券核销：order_id 或 coupon_code → used
 *   exchange.alerts['query']       后台兑换提醒：pending 总数 + since 之后新订单
 *
 * ── 设计说明 ─────────────────────────────────────────────
 *
 * 1. 鉴权一律 needAdmin：礼品与订单是平台资产，无小区归属，主理人（host）
 *    不参与管理 —— 与内容审核队列（needStaff + 本小区受限）刻意分级。
 *
 * 2. 商家权益（kind='coupon'）与实物共用 gifts / giftExchanges 两集合：
 *    券在下单时生成 coupon_code + valid_until 快照，后台核销改 status='used'；
 *    实物仍走 ship。两类订单的状态文案在 orderView 里分口径。
 */
const lib = require('./lib');

const CODE = lib.CODE;

const NAME_MAX = 30;
const DESC_MAX = 120;
const COVER_MAX = 200;
const MERCHANT_MAX = 30;
const TIP_MAX = 200;
const GIFT_STATUS = ['online', 'offline'];
const GIFT_KIND = ['gift', 'coupon'];
const VALID_DAYS_DEFAULT = 30;
const VALID_DAYS_MAX = 3650;
const GIFT_ORDER_STATUS_TEXT = { pending: '待发货', shipped: '已发货', canceled: '已取消' };
const COUPON_ORDER_STATUS_TEXT = { pending: '待使用', used: '已核销', canceled: '已取消' };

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

/**
 * 礼品字段校验。partial=false（create）时 name/coin/stock/status 必检；
 * partial=true（update）只校验出现的键，不出现的键保持原值。
 */
function validateGift(p, partial) {
  const out = {};
  if (!partial || p.name !== undefined) {
    const name = String(p.name || '').trim();
    if (!name) { throw lib.biz(CODE.PARAM_INVALID, '请填写礼品名称'); }
    if (name.length > NAME_MAX) { throw lib.biz(CODE.PARAM_INVALID, '礼品名称不超过 ' + NAME_MAX + ' 字'); }
    out.name = name;
  }
  if (!partial || p.coin !== undefined) {
    const coin = parseInt(p.coin, 10);
    if (isNaN(coin) || coin <= 0) { throw lib.biz(CODE.PARAM_INVALID, '兑换价必须为正整数'); }
    out.coin = coin;
  }
  if (!partial || p.stock !== undefined) {
    const stock = parseInt(p.stock, 10);
    if (isNaN(stock) || stock < 0) { throw lib.biz(CODE.PARAM_INVALID, '库存必须为非负整数'); }
    out.stock = stock;
  }
  if (p.desc !== undefined) {
    out.desc = String(p.desc || '').trim().slice(0, DESC_MAX);
  }
  if (p.cover !== undefined) {
    out.cover = String(p.cover || '').trim().slice(0, COVER_MAX);
  }
  if (p.sort !== undefined) {
    const sort = parseInt(p.sort, 10) || 0;
    if (sort < 0 || sort > 999) { throw lib.biz(CODE.PARAM_INVALID, '排序值必须在 0~999'); }
    out.sort = sort;
  }
  if (!partial || p.kind !== undefined) {
    const kind = String(p.kind || 'gift');
    if (GIFT_KIND.indexOf(kind) === -1) { throw lib.biz(CODE.PARAM_INVALID, 'kind 必须是 gift / coupon'); }
    out.kind = kind;
  }
  if (!partial || p.merchant !== undefined) {
    out.merchant = String(p.merchant || '').trim().slice(0, MERCHANT_MAX);
  }
  if (!partial || p.valid_days !== undefined) {
    const days = p.valid_days === undefined ? VALID_DAYS_DEFAULT : parseInt(p.valid_days, 10);
    if (isNaN(days) || days < 1 || days > VALID_DAYS_MAX) {
      throw lib.biz(CODE.PARAM_INVALID, '有效期天数必须在 1~' + VALID_DAYS_MAX);
    }
    out.valid_days = days;
  }
  if (p.use_tip !== undefined) {
    out.use_tip = String(p.use_tip || '').trim().slice(0, TIP_MAX);
  }
  if (!partial || p.status !== undefined) {
    const status = String(p.status || 'online');
    if (GIFT_STATUS.indexOf(status) === -1) { throw lib.biz(CODE.PARAM_INVALID, 'status 必须是 online / offline'); }
    out.status = status;
  }
  return out;
}

/** 全部礼品（含下架）。query: { status, page, pageSize } */
async function listAll(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  let rows = await lib.findAll('gifts', {}, { field: 'create_time', dir: 'desc' });
  if (q.status) { rows = rows.filter(function (g) { return g.status === String(q.status); }); }
  rows.sort(function (a, b) {
    const d = (Number(a.sort) || 0) - (Number(b.sort) || 0);
    return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
  });
  return lib.paginate(rows, q.page, q.pageSize);
}

/** 新增礼品 / 商家权益。payload: { kind, name, coin, stock, merchant, valid_days, use_tip, desc, cover, sort, status } */
async function createGift(ctx) {
  await ctx.needAdmin();
  const p = validateGift(ctx.event.payload || {}, false);
  if (p.kind === 'coupon' && !p.merchant) {
    throw lib.biz(CODE.PARAM_INVALID, '商家权益必须填写商家名称');
  }
  const now = Date.now();
  const row = Object.assign({
    desc: '', cover: '', sort: 0, kind: 'gift', merchant: '',
    valid_days: VALID_DAYS_DEFAULT, use_tip: ''
  }, p, {
    create_time: now,
    update_time: now
  });
  row.id = lib.genId('GIFT');
  const saved = await lib.add('gifts', row, { id: row.id });
  await lib.audit(ctx, 'gift.create', saved, { name: saved.name, kind: saved.kind, coin: saved.coin });
  return saved;
}

/** 修改礼品（上下架即改 status）。id + payload（部分更新，返回更新后整行） */
async function updateGift(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('gifts', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '礼品不存在'); }
  const patch = validateGift(ctx.event.payload || {}, true);
  if (!Object.keys(patch).length) { throw lib.biz(CODE.PARAM_INVALID, '没有可更新的字段'); }
  const merged = Object.assign({}, row, patch);
  if (merged.kind === 'coupon') {
    if (!merged.merchant) { throw lib.biz(CODE.PARAM_INVALID, '商家权益必须填写商家名称'); }
    if (!merged.valid_days) { patch.valid_days = VALID_DAYS_DEFAULT; }
  }
  patch.update_time = Date.now();
  const updated = await lib.patch('gifts', id, patch);
  await lib.audit(ctx, 'gift.update', updated, patch);
  return updated;
}

/** 删除礼品：有兑换订单引用时拒删（改为下架），保持订单反查链路完整 */
async function removeGift(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('gifts', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '礼品不存在'); }
  const ref = await lib.findOne('giftExchanges', { gift_id: id });
  if (ref) { throw lib.biz(CODE.STATE_INVALID, '该礼品已有兑换订单，不能删除，请改为下架'); }
  await lib.remove('gifts', id);
  await lib.audit(ctx, 'gift.remove', row, { name: row.name });
  return { id: id };
}

/** 兑换订单列表。query: { status, page, pageSize } */
async function listExchanges(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const where = q.status ? { status: String(q.status) } : {};
  const rows = await lib.findAll('giftExchanges', where, { field: 'create_time', dir: 'desc' }, 1000);
  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(orderView);
  return res;
}

/** 实物订单发货：pending → shipped。id + payload { remark } */
async function shipExchange(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const order = await lib.getOne('giftExchanges', id);
  if (!order) { throw lib.biz(CODE.NOT_FOUND, '订单不存在'); }
  if (order.kind === 'coupon') { throw lib.biz(CODE.STATE_INVALID, '商家权益请使用券码核销'); }
  if (order.status !== 'pending') { throw lib.biz(CODE.STATE_INVALID, '订单不在待发货状态'); }
  const remark = String((ctx.event.payload || {}).remark || '').trim().slice(0, lib.LIMITS.REMARK_MAX);
  const updated = await lib.patch('giftExchanges', id, {
    status: 'shipped',
    ship_remark: remark,
    ship_time: Date.now()
  });
  await lib.audit(ctx, 'exchange.ship', updated, { gift_id: updated.gift_id, remark: remark });
  return updated;
}

/**
 * 商家权益核销：pending → used。
 * payload: { order_id } 或 { coupon_code }（二选一），另可带 remark 留痕。
 */
async function redeemExchange(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const orderId = String(p.order_id || ctx.event.id || '').trim();
  const code = String(p.coupon_code || '').trim().toUpperCase();
  if (!orderId && !code) { throw lib.biz(CODE.PARAM_INVALID, '请提供订单号或券码'); }

  const order = orderId
    ? await lib.getOne('giftExchanges', orderId)
    : await lib.findOne('giftExchanges', { coupon_code: code });
  if (!order) { throw lib.biz(CODE.NOT_FOUND, '兑换订单不存在'); }
  if (order.kind !== 'coupon') { throw lib.biz(CODE.STATE_INVALID, '该订单为实物礼品，请走发货流程'); }
  if (order.status === 'used') { throw lib.biz(CODE.STATE_INVALID, '该券已核销'); }
  if (order.status !== 'pending') { throw lib.biz(CODE.STATE_INVALID, '该券当前不可核销'); }
  if (Number(order.valid_until) && Number(order.valid_until) < Date.now()) {
    throw lib.biz(CODE.STATE_INVALID, '该券已过期');
  }

  const remark = String(p.remark || '').trim().slice(0, lib.LIMITS.REMARK_MAX);
  const updated = await lib.patch('giftExchanges', order.id, {
    status: 'used',
    used_time: Date.now(),
    redeem_remark: remark
  });
  await lib.audit(ctx, 'exchange.redeem', updated, {
    gift_id: updated.gift_id, coupon_code: updated.coupon_code, remark: remark
  });
  return updated;
}

/**
 * 兑换提醒（后台轮询）：query { since }。
 * 返回 pending 总数 + since 之后新产生的待处理订单（最多 50 条）。
 */
async function exchangeAlerts(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const since = Number(q.since) || 0;
  const rows = await lib.findAll('giftExchanges', { status: 'pending' }, { field: 'create_time', dir: 'desc' }, 500);
  const fresh = rows.filter(function (o) { return Number(o.create_time) > since; }).slice(0, 50);
  return { pending_total: rows.length, list: fresh.map(orderView) };
}

module.exports = lib.mount({
  'gift.listAll': listAll,
  'gift.create': createGift,
  'gift.update': updateGift,
  'gift.remove': removeGift,
  'exchange.listAll': listExchanges,
  'exchange.ship': shipExchange,
  'exchange.redeem': redeemExchange,
  'exchange.alerts': exchangeAlerts
});
