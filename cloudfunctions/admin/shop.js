/**
 * 云函数 admin —— 积分商城管理（V2-plan.2，admin-web「积分商城」panel）
 *
 * 对外 3 个 action（均 needAdmin + 审计；SERVER_ONLY_ACTIONS 白名单，
 * dev-plan-v2 P9：「admin.shopList / shopSave / shopToggle」）：
 *   admin.shopList  ['query']           礼品 / 商家权益全量列表（含下架）
 *   admin.shopSave ['payload']          新增 / 编辑礼品（kind=gift 实物 / coupon 商家权益）
 *   admin.shopToggle ['payload']         上架 / 下架
 *
 * 行结构与 coin/giftAdmin.js 的 gifts 完全同形（同一集合，两个管理入口：
 * gift.* 是 P9 既有契约，shop.* 是 V2-plan.2 原型面板的正式命名——
 * 面向 admin-web 直调，鉴权在 admin 侧完成，不跨函数转调）。
 * 兑换订单发货维持 exchange.listAll / exchange.ship 既有契约（面板直调）。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const NAME_MAX = 30;
const DESC_MAX = 200;
const COVER_MAX = 300;
const MERCHANT_MAX = 30;
const TIP_MAX = 200;
const GIFT_STATUS = ['online', 'offline'];
const GIFT_KIND = ['gift', 'coupon'];
const VALID_DAYS_DEFAULT = 30;
const VALID_DAYS_MAX = 3650;

/** 礼品字段校验（partial=false 必检 name/coin/stock，与 giftAdmin.validateGift 同源） */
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
  if (p.desc !== undefined) { out.desc = String(p.desc || '').trim().slice(0, DESC_MAX); }
  if (p.cover !== undefined) { out.cover = String(p.cover || '').trim().slice(0, COVER_MAX); }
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
  return out;
}

/** 礼品列表（含下架）。query: { status, page, pageSize } */
async function shopList(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  let rows = await lib.findAll('gifts', {}, { field: 'create_time', dir: 'desc' });
  if (q.status) { rows = rows.filter(function (g) { return g.status === String(q.status); }); }
  rows.sort(function (a, b) {
    const d = (Number(a.sort) || 0) - (Number(b.sort) || 0);
    return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(b.create_time) || 0);
  });
  return lib.paginate(rows, q.page, q.pageSize);
}

/** 新增 / 编辑礼品。payload: { id?, name, coin, stock, desc?, cover?, sort? }。id 空 = 新增 */
async function shopSave(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};

  if (!p.id) {
    const fields = validateGift(p, false);
    if (fields.kind === 'coupon' && !fields.merchant) {
      throw lib.biz(CODE.PARAM_INVALID, '商家权益必须填写商家名称');
    }
    const row = Object.assign({
      desc: '', cover: '', sort: 0, status: 'online', kind: 'gift', merchant: '',
      valid_days: VALID_DAYS_DEFAULT, use_tip: ''
    }, fields);
    row.id = lib.genId('GIFT');
    const saved = await lib.add('gifts', row, { id: row.id });
    await lib.audit(ctx, 'admin.shopSave', saved, { name: saved.name, kind: saved.kind, coin: saved.coin });
    return saved;
  }

  const exist = await lib.getOne('gifts', p.id);
  if (!exist) { throw lib.biz(CODE.NOT_FOUND, '礼品不存在'); }
  const patch = validateGift(p, true);
  if (!Object.keys(patch).length) { throw lib.biz(CODE.PARAM_INVALID, '没有要修改的内容'); }
  const merged = Object.assign({}, exist, patch);
  if (merged.kind === 'coupon') {
    if (!merged.merchant) { throw lib.biz(CODE.PARAM_INVALID, '商家权益必须填写商家名称'); }
    if (!merged.valid_days) { patch.valid_days = VALID_DAYS_DEFAULT; }
  }
  const updated = await lib.patch('gifts', exist.id, patch);
  await lib.audit(ctx, 'admin.shopSave', updated, patch);
  return updated;
}

/** 上架 / 下架。payload: { id, status }（online/offline） */
async function shopToggle(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const status = String(p.status || '').trim();
  if (GIFT_STATUS.indexOf(status) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, 'status 必须是 online / offline');
  }
  const exist = await lib.getOne('gifts', p.id);
  if (!exist) { throw lib.biz(CODE.NOT_FOUND, '礼品不存在'); }
  if (exist.status === status) { return exist; }

  const updated = await lib.patch('gifts', exist.id, { status: status });
  await lib.audit(ctx, 'admin.shopToggle', updated, { status: status });
  return updated;
}

module.exports = lib.mount({
  'admin.shopList': shopList,
  'admin.shopSave': shopSave,
  'admin.shopToggle': shopToggle
});
