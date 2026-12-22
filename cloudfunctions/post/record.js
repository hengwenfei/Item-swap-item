/**
 * 成交记录 handler
 *
 * 对外 6 个 action：
 *   confirmDeal['payload'] · revokeConfirm['recordId','userId']
 *   getById['recordId','userId'] · listMine['query']
 *   statistics['userId'] · getByApply['applyId']
 *
 * 业务规则（V92 单向两步完结）：
 *  - 卖家交付（apply.agree）时预生成记录并预置卖家侧 to_confirm=1
 *  - 买家点「收货」即补齐 from_confirm，记录落定（status = done），无需卖家再确认
 *  - 完结后不可撤销，避免纠纷；老数据仍兼容双方各确认一次的路径
 *  - 成交后帖子归档为 done，不再曝光、不再接受新申请
 *
 * ── 与 adapters/mock/record.js 的刻意差异 ──
 *
 * 1. 「我是谁」一律取自 OPENID。
 *    mock 用 payload.user_id / event.userId 自证身份，等于调用方自己给自己发通行证；
 *    云端 confirmDeal 的双方判定、revokeConfirm / getById 的当事方判定全部比对
 *    ctx.needUser()。query.user_id 一律忽略。
 *
 * 2. getByApply 补登录 + 当事方校验。
 *    mock 完全不鉴权，任何人拿到 applyId 就能读到成交地点、备注和双方昵称。
 *    两个调用方（pages/my-applies、pages/apply-manage）都是需登录页面，补校验零破坏。
 *    查不到记录时仍返回 data = null 而非 NOT_FOUND —— 「还没生成成交记录」是常态，
 *    前端靠 null 判定是否展示确认入口（见 my-applies.js 的 onEvaluate 注释）。
 *
 * 3. 备注长度在服务端强制。
 *    mock 把 REMARK_MAX 校验完全交给 services/record.service.js，改包即可绕过。
 *
 * 4. community_id 从帖子行回读，不写死具体小区。
 *    mock 是单小区演示数据，硬编码无害；云端多小区下写死会让所有成交记录归到同一个
 *    小区，后台按小区统计直接失真。回落顺序：帖子 → 确认人 → COMMUNITY.DEFAULT_ID
 *    （兼容存量数据，默认值取自 core/config.js，与 mock 同源）。
 *
 * 5. 装饰改为批量读帖子行与评价行。
 *    mock 的 decorate 每行同步查两次内存表；云数据库下 listMine 一页 20 行就是 41 次
 *    网络往返。loadPosts / loadEvaluates 各发一次 in 查询，降到最多 3 次。
 */
const lib = require('./lib');
const postView = require('./postView');
const enums = require('./enums');
const chatCore = require('./chatCore');

const CODE = lib.CODE;
const APPLY_STATUS = enums.APPLY_STATUS;

/**
 * 成交记录状态。enums.js 刻意没有 RECORD_STATUS —— 全项目都用裸字面量，
 * 这里收敛成常量只为避免拼写错误，不改变落库的值。
 */
const RECORD_STATUS = { PENDING: 'pending', DONE: 'done', CANCELED: 'canceled' };

/** 成交记录主键前缀。与 mock/db.js 的 insert(T.RECORD, ..., 'R') 同源 */
const PREFIX = 'R';

const STATUS_TEXT = { done: '已成交', canceled: '已取消', pending: '待收货' };

/* ==================== 局部 helper ==================== */

function kindOf(postType) {
  return postType === 'want' ? 'want' : 'goods';
}

async function needRecord(recordId) {
  const row = await lib.getOne('swapRecords', recordId);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '成交记录不存在'); }
  return row;
}

/** 是否当事方。成交记录只对 from / to 两人可见，管理员也不例外（含地址与备注） */
function isParty(rec, userId) {
  return String(rec.from_user_id) === String(userId) || String(rec.to_user_id) === String(userId);
}

/**
 * 批量取帖子行，返回 { goods: {id: row}, want: {id: row} }。
 * 与 apply.js 的同名 helper 各自独立：两处都只要 15 行，跨文件复用反而让
 * apply.js 的导出面变成 record.js 的隐式依赖，改坏了没有任何检查能发现。
 */
async function loadPosts(rows) {
  const buckets = { goods: {}, want: {} };
  const ids = { goods: [], want: [] };
  (rows || []).forEach(function (x) {
    const kind = kindOf(x.post_type);
    if (x.post_id && ids[kind].indexOf(x.post_id) === -1) { ids[kind].push(x.post_id); }
  });
  const kinds = ['goods', 'want'];
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    if (!ids[kind].length) { continue; }
    const found = await lib.findAll(postView.collKeyOf(kind), { _id: lib._.in(ids[kind]) });
    found.forEach(function (p) { buckets[kind][p.id] = p; });
  }
  return buckets;
}

/** 批量统计评价：{ recordId: { total, mine } }。mine 需要 userId 才有意义 */
async function loadEvaluates(recordIds, userId) {
  const out = {};
  const ids = recordIds || [];
  ids.forEach(function (id) { out[id] = { total: 0, mine: 0 }; });
  if (!ids.length) { return out; }
  const rows = await lib.findAll('evaluates', { record_id: lib._.in(ids) });
  rows.forEach(function (e) {
    const bucket = out[e.record_id];
    if (!bucket) { return; }
    bucket.total += 1;
    if (userId && String(e.from_user_id) === String(userId)) { bucket.mine += 1; }
  });
  return out;
}

/**
 * 帖子摘要。与 apply.js 不同：帖子被删也要能展示历史成交，
 * 回落到申请里冗余的 post_title（与 mock 一致）。
 */
function postSummary(rec, posts) {
  const p = (posts[kindOf(rec.post_type)] || {})[rec.post_id];
  if (p) {
    return {
      id: p.id,
      title: p.title,
      category: p.category,
      cover_text: String(p.title || '').substr(0, 1),
      cover: (p.images && p.images[0]) || '',
      type_text: p.type ? enums.GOODS_TYPE_TEXT[p.type] : enums.WANT_TYPE_TEXT[p.want_type]
    };
  }
  return {
    id: rec.post_id,
    title: rec.post_title,
    cover_text: String(rec.post_title || '').substr(0, 1),
    cover: ''
  };
}

/** 同步装饰。帖子行与评价数必须由 loadPosts / loadEvaluates 预先取好 */
function decorateWith(rec, posts, evals, userId) {
  const o = Object.assign({}, rec);
  o.status_text = STATUS_TEXT[rec.status] || '待收货';
  o.time_text = rec.deal_time ? lib.formatDate(rec.deal_time) : lib.timeAgo(rec.create_time);
  o.from_evaluated = !!rec.from_evaluated;
  o.to_evaluated = !!rec.to_evaluated;
  o.post = postSummary(rec, posts);
  o.evaluated_count = (evals[rec.id] || { total: 0 }).total;
  /* 只有明确给了当事人视角才补该字段，避免 getByApply 等场景多出 mock 没有的键 */
  if (userId) { o.my_evaluated = (evals[rec.id] || { mine: 0 }).mine > 0; }
  return o;
}

async function decorate(rec, userId) {
  const posts = await loadPosts([rec]);
  const evals = await loadEvaluates([rec.id], userId || '');
  return decorateWith(rec, posts, evals, userId || '');
}

async function decorateRows(rows, userId) {
  const list = rows || [];
  const posts = await loadPosts(list);
  const evals = await loadEvaluates(list.map(function (x) { return x.id; }), userId || '');
  return list.map(function (x) { return decorateWith(x, posts, evals, userId || ''); });
}

/**
 * 我参与的全部成交记录。
 * 云数据库的 where 不支持跨字段 or（_.or 只作用于同一字段），故查两次再按 id 去重。
 */
async function ownedRecords(userId) {
  const order = { field: 'create_time', dir: 'desc' };
  const asFrom = await lib.findAll('swapRecords', { from_user_id: userId }, order);
  const asTo = await lib.findAll('swapRecords', { to_user_id: userId }, order);
  const seen = {};
  const out = [];
  asFrom.concat(asTo).forEach(function (x) {
    if (seen[x.id]) { return; }
    seen[x.id] = 1;
    out.push(x);
  });
  return out;
}

/* ==================== handler ==================== */

/**
 * 成交确认。payload: { apply_id, deal_place, remark }
 * 返回 { record, finished }，finished 为真表示双方均已确认、本次置换完成。
 */
async function confirmDeal(ctx) {
  const me = await ctx.needUser();
  const payload = ctx.event.payload || {};
  const remark = String(payload.remark || '').trim();
  if (remark.length > enums.LIMITS.REMARK_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '备注不超过 ' + enums.LIMITS.REMARK_MAX + ' 字');
  }

  const apply = await lib.getOne('applies', payload.apply_id);
  if (!apply) { throw lib.biz(CODE.NOT_FOUND, '申请记录不存在'); }
  const isFrom = String(apply.from_user_id) === String(me.id);
  if (!isFrom && String(apply.to_user_id) !== String(me.id)) {
    throw lib.biz(CODE.NO_PERMISSION);
  }
  if (apply.status !== APPLY_STATUS.AGREED && apply.status !== APPLY_STATUS.DONE) {
    throw lib.biz(CODE.STATE_INVALID, '请先与对方达成置换意向后再确认成交');
  }

  const kind = kindOf(apply.post_type);
  const now = Date.now();
  let rec = await lib.findOne('swapRecords', { apply_id: apply.id });
  if (!rec) {
    const p = await lib.getOne(postView.collKeyOf(kind), apply.post_id);
    rec = await lib.add('swapRecords', {
      apply_id: apply.id,
      post_type: kind,
      post_id: apply.post_id,
      post_title: apply.post_title,
      from_user_id: apply.from_user_id,
      from_nickName: apply.from_nickName || '',
      to_user_id: apply.to_user_id,
      to_nickName: apply.to_nickName || '',
      community_id: (p && p.community_id) || me.community_id || lib.COMMUNITY.DEFAULT_ID,
      deal_place: String(payload.deal_place || ''),
      remark: remark,
      status: RECORD_STATUS.PENDING,
      from_confirm: 0,
      to_confirm: 0,
      from_confirm_time: 0,
      to_confirm_time: 0,
      deal_time: 0,
      from_evaluated: 0,
      to_evaluated: 0
    }, { id: lib.genId(PREFIX), openid: ctx.openid });
  }
  if (rec.status === RECORD_STATUS.DONE) {
    throw lib.biz(CODE.STATE_INVALID, '本次交易已完成确认，无需重复操作');
  }

  /* 后确认的一方不填地点/备注时，沿用先前一方写下的值 */
  const step = {
    deal_place: String(payload.deal_place || '').trim() || rec.deal_place || '',
    remark: remark || rec.remark || ''
  };
  if (isFrom) { step.from_confirm = 1; step.from_confirm_time = now; }
  else { step.to_confirm = 1; step.to_confirm_time = now; }
  rec = await lib.patch('swapRecords', rec.id, step);

  const finished = !!(rec.from_confirm && rec.to_confirm);
  if (finished) {
    rec = await lib.patch('swapRecords', rec.id, { status: RECORD_STATUS.DONE, deal_time: now });
    await lib.patch('applies', apply.id, { status: APPLY_STATUS.DONE });
    await lib.patch(postView.collKeyOf(kind), apply.post_id, {
      status: enums.GOODS_STATUS.DONE,
      deal_time: now
    });
    if (apply.session_id) {
      await chatCore.pushSystem(apply.session_id, '双方已确认成交，本次置换完成。请在 7 天内完成互评。');
    }

    /* V2-plan.2 D6 成交奖励改版：由「双方各 +10」改为「积极响应 +15，仅响应方获得，
       发布方不加分」。响应方 = 申请人（apply.from_user_id）—— 对置换帖发起申请的人、
       或对求物帖点「我有 TA 要的」的人；帖主（to_user_id）不再加分。
       数值读 coin_rules 的 respond_success（后台可配），经 lib.grant → coin.grant。
       ref_id 以成交记录为幂等键：双方同时确认时只记一次；记账失败被 grant 吞掉，
       不影响成交结果。 */
    const responder = await lib.getOne('users', apply.from_user_id);
    const refId = 'DEAL_' + rec.id;
    if (responder && responder._openid) {
      await lib.grant(responder._openid, 'respond_success', refId);
    }
  } else if (apply.session_id) {
    await chatCore.pushSystem(apply.session_id,
      (isFrom ? apply.from_nickName : apply.to_nickName) + ' 已确认成交，等待对方确认。');
  }

  await lib.audit(ctx, 'record.confirmDeal', rec, { apply_id: apply.id, finished: finished });
  return lib.ok({ record: await decorate(rec), finished: finished });
}

/** 撤回单方确认（对方尚未确认时可用） */
async function revokeConfirm(ctx) {
  const me = await ctx.needUser();
  const rec = await needRecord(ctx.event.recordId);
  if (rec.status === RECORD_STATUS.DONE) {
    throw lib.biz(CODE.STATE_INVALID, '双方已确认成交，无法撤回');
  }
  if (!isParty(rec, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
  const isFrom = String(rec.from_user_id) === String(me.id);
  const step = isFrom
    ? { from_confirm: 0, from_confirm_time: 0 }
    : { to_confirm: 0, to_confirm_time: 0 };
  const updated = await lib.patch('swapRecords', rec.id, step);
  await lib.audit(ctx, 'record.revokeConfirm', updated, { apply_id: updated.apply_id });
  return lib.ok(await decorate(updated));
}

async function getById(ctx) {
  const me = await ctx.needUser();
  const rec = await needRecord(ctx.event.recordId);
  if (!isParty(rec, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
  const isFrom = String(rec.from_user_id) === String(me.id);
  const o = await decorate(rec, me.id);
  o.role = isFrom ? 'from' : 'to';
  o.my_confirmed = isFrom ? !!rec.from_confirm : !!rec.to_confirm;
  o.peer_confirmed = isFrom ? !!rec.to_confirm : !!rec.from_confirm;
  o.peer_id = isFrom ? rec.to_user_id : rec.from_user_id;
  o.peer_name = isFrom ? rec.to_nickName : rec.from_nickName;
  return lib.ok(o);
}

async function listMine(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  let rows = await ownedRecords(me.id);
  if (q.status) { rows = rows.filter(function (x) { return x.status === q.status; }); }
  rows.sort(function (a, b) {
    return (b.deal_time || b.create_time) - (a.deal_time || a.create_time);
  });

  const res = lib.paginate(rows, q.page || 1, q.pageSize || enums.LIMITS.PAGE_SIZE);
  const decorated = await decorateRows(res.list, me.id);
  res.list = decorated.map(function (o) {
    o.role = String(o.from_user_id) === String(me.id) ? 'from' : 'to';
    o.peer_name = o.role === 'from' ? o.to_nickName : o.from_nickName;
    return o;
  });
  return lib.ok(res);
}

/** 我的页面统计：成交次数 / 待确认数 / 全部 */
async function statistics(ctx) {
  const me = await ctx.needUser();
  const rows = await ownedRecords(me.id);
  return lib.ok({
    total: rows.filter(function (x) { return x.status === RECORD_STATUS.DONE; }).length,
    pending: rows.filter(function (x) { return x.status === RECORD_STATUS.PENDING; }).length,
    all: rows.length
  });
}

/** 按申请查成交记录（详情页 / 申请管理页联动） */
async function getByApply(ctx) {
  const me = await ctx.needUser();
  const rec = await lib.findOne('swapRecords', { apply_id: ctx.event.applyId });
  if (!rec) { return lib.ok(null); }
  if (!isParty(rec, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
  return lib.ok(await decorate(rec));
}

module.exports = lib.mount({
  'record.confirmDeal': confirmDeal,
  'record.revokeConfirm': revokeConfirm,
  'record.getById': getById,
  'record.listMine': listMine,
  'record.statistics': statistics,
  'record.getByApply': getByApply
});
