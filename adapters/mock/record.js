/**
 * Mock 成交记录数据源
 * 对应表：module_exchange_record
 *
 * 业务规则（V92 单向两步完结，与 cloudfunctions/post/record.js 同型）：
 *  - 卖家交付（apply.agree）时预生成记录并预置卖家侧 to_confirm=1
 *  - 买家点「收货」即补齐 to_confirm，记录落定（status = done），无需卖家再确认
 *  - 完结后不可撤销；老数据仍兼容双方各确认一次的路径
 *  - 成交后帖子归档为 done，不再曝光、不再接受新申请
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const chat = require('./chat');
const rules = require('./rules');

const T = db.TABLE;

function tableOf(postType) {
  return postType === 'want' ? T.WANT : T.GOODS;
}

/**
 * 成交奖励（V2-plan.2 D6 改版）：由「双方各 +10」改为「积极响应 +15，仅响应方获得」。
 * 响应方 = 申请人（apply.from_user_id）—— 对置换帖发起申请、或对求物帖点
 * 「我有 TA 要的」的人；帖主（to_user_id）不再加分。
 * 数值经 mock/rules.js 读 coin_rules 的 respond_success（后台可配），
 * ref_id='DEAL_'+记录 id 幂等；grantCore 静默失败不影响成交结果。
 */
function rewardDeal(responderId, recId) {
  const g = rules.grant(responderId, 'respond_success', 'DEAL_' + recId);
  return !!(g && g.granted);
}

function decorate(rec) {
  const o = Object.assign({}, rec);
  o.status_text = rec.status === 'done' ? '已成交' : rec.status === 'canceled' ? '已取消' : '待收货';
  o.time_text = rec.deal_time ? util.formatDate(rec.deal_time) : util.timeAgo(rec.create_time);
  o.from_evaluated = !!rec.from_evaluated;
  o.to_evaluated = !!rec.to_evaluated;
  const p = db.find(tableOf(rec.post_type), rec.post_id);
  o.post = p ? {
    id: p.id, title: p.title, category: p.category, cover_text: String(p.title || '').substr(0, 1),
    cover: (p.images && p.images[0]) || '',
    type_text: p.type ? config.GOODS_TYPE_TEXT[p.type] : config.WANT_TYPE_TEXT[p.want_type]
  } : { id: rec.post_id, title: rec.post_title, cover_text: String(rec.post_title || '').substr(0, 1), cover: '' };
  // 双向评价完成情况（前端据此展示「去评价 / 已评价」）
  o.evaluated_count = db.count(T.EVALUATE, function (e) { return e.record_id === rec.id; });
  return o;
}

/**
 * 成交确认
 * payload: { apply_id, user_id, deal_place, remark }
 */
function confirmDeal(payload) {
  const apply = db.find(T.APPLY, payload.apply_id);
  if (!apply) return r.fail(r.CODE.NOT_FOUND, '申请记录不存在');
  const isFrom = String(apply.from_user_id) === String(payload.user_id);
  const isTo = String(apply.to_user_id) === String(payload.user_id);
  if (!isFrom && !isTo) return r.fail(r.CODE.NO_PERMISSION);
  if (apply.status !== config.APPLY_STATUS.AGREED && apply.status !== config.APPLY_STATUS.DONE) {
    return r.fail(r.CODE.STATE_INVALID, '请先与对方达成置换意向后再确认成交');
  }

  const now = Date.now();
  let rec = db.findOne(T.RECORD, function (x) { return x.apply_id === apply.id; });
  if (!rec) {
    rec = db.insert(T.RECORD, {
      apply_id: apply.id,
      post_type: apply.post_type,
      post_id: apply.post_id,
      post_title: apply.post_title,
      from_user_id: apply.from_user_id,
      from_nickName: apply.from_nickName,
      to_user_id: apply.to_user_id,
      to_nickName: apply.to_nickName,
      community_id: config.COMMUNITY.DEFAULT_ID,
      deal_place: payload.deal_place || '',
      remark: payload.remark || '',
      status: 'pending',
      from_confirm: 0,
      to_confirm: 0,
      from_confirm_time: 0,
      to_confirm_time: 0,
      deal_time: 0,
      from_evaluated: 0,
      to_evaluated: 0,
      create_time: now
    }, 'R');
  }
  if (rec.status === 'done') return r.fail(r.CODE.STATE_INVALID, '本次交易已完成确认，无需重复操作');

  const patch = { deal_place: payload.deal_place || rec.deal_place, remark: payload.remark || rec.remark };
  if (isFrom) { patch.from_confirm = 1; patch.from_confirm_time = now; }
  else { patch.to_confirm = 1; patch.to_confirm_time = now; }

  rec = db.update(T.RECORD, rec.id, patch);

  if (rec.from_confirm && rec.to_confirm) {
    rec = db.update(T.RECORD, rec.id, { status: 'done', deal_time: now });
    db.update(T.APPLY, apply.id, { status: config.APPLY_STATUS.DONE });
    db.update(tableOf(apply.post_type), apply.post_id, { status: 'done', deal_time: now });
    /* V2-plan.2 D6：积极响应 +15，仅响应方（申请人）获得，发布方不加分 */
    rewardDeal(apply.from_user_id, rec.id);
    if (apply.session_id) {
      chat.pushSystem(apply.session_id, '双方已确认成交，本次置换完成。请在 7 天内完成互评。');
    }
  } else if (apply.session_id) {
    chat.pushSystem(apply.session_id, (isFrom ? apply.from_nickName : apply.to_nickName) + ' 已确认成交，等待对方确认。');
  }
  return r.ok({ record: decorate(rec), finished: !!(rec.from_confirm && rec.to_confirm) });
}

/** 撤回单方确认（对方尚未确认时可用） */
function revokeConfirm(recordId, userId) {
  const rec = db.find(T.RECORD, recordId);
  if (!rec) return r.fail(r.CODE.NOT_FOUND, '成交记录不存在');
  if (rec.status === 'done') return r.fail(r.CODE.STATE_INVALID, '双方已确认成交，无法撤回');
  const isFrom = String(rec.from_user_id) === String(userId);
  const isTo = String(rec.to_user_id) === String(userId);
  if (!isFrom && !isTo) return r.fail(r.CODE.NO_PERMISSION);
  const patch = isFrom ? { from_confirm: 0, from_confirm_time: 0 } : { to_confirm: 0, to_confirm_time: 0 };
  return r.ok(decorate(db.update(T.RECORD, recordId, patch)));
}

function getById(recordId, userId) {
  const rec = db.find(T.RECORD, recordId);
  if (!rec) return r.fail(r.CODE.NOT_FOUND, '成交记录不存在');
  const isFrom = String(rec.from_user_id) === String(userId);
  const isTo = String(rec.to_user_id) === String(userId);
  if (!isFrom && !isTo) return r.fail(r.CODE.NO_PERMISSION);
  const o = decorate(rec);
  o.role = isFrom ? 'from' : 'to';
  o.my_confirmed = isFrom ? !!rec.from_confirm : !!rec.to_confirm;
  o.peer_confirmed = isFrom ? !!rec.to_confirm : !!rec.from_confirm;
  o.peer_id = isFrom ? rec.to_user_id : rec.from_user_id;
  o.peer_name = isFrom ? rec.to_nickName : rec.from_nickName;
  o.my_evaluated = db.count(T.EVALUATE, function (e) {
    return e.record_id === rec.id && String(e.from_user_id) === String(userId);
  }) > 0;
  return r.ok(o);
}

function listMine(query) {
  const q = query || {};
  let rows = db.filter(T.RECORD, function (x) {
    return String(x.from_user_id) === String(q.user_id) || String(x.to_user_id) === String(q.user_id);
  });
  if (q.status) rows = rows.filter(function (x) { return x.status === q.status; });
  rows.sort(function (a, b) { return (b.deal_time || b.create_time) - (a.deal_time || a.create_time); });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (x) {
    const o = decorate(x);
    o.role = String(x.from_user_id) === String(q.user_id) ? 'from' : 'to';
    o.peer_name = o.role === 'from' ? x.to_nickName : x.from_nickName;
    o.my_evaluated = db.count(T.EVALUATE, function (e) {
      return e.record_id === x.id && String(e.from_user_id) === String(q.user_id);
    }) > 0;
    return o;
  });
  return r.ok(res);
}

/** 我的页面统计：成交次数 / 待确认数 */
function statistics(userId) {
  const rows = db.filter(T.RECORD, function (x) {
    return String(x.from_user_id) === String(userId) || String(x.to_user_id) === String(userId);
  });
  return r.ok({
    total: rows.filter(function (x) { return x.status === 'done'; }).length,
    pending: rows.filter(function (x) { return x.status === 'pending'; }).length,
    all: rows.length
  });
}

/** 按申请查成交记录（详情页/申请管理页联动） */
function getByApply(applyId) {
  const rec = db.findOne(T.RECORD, function (x) { return String(x.apply_id) === String(applyId); });
  return r.ok(rec ? decorate(rec) : null);
}

module.exports = {
  confirmDeal: confirmDeal,
  revokeConfirm: revokeConfirm,
  getById: getById,
  listMine: listMine,
  statistics: statistics,
  getByApply: getByApply,
  decorate: decorate
};
