/**
 * user 云函数 —— 交易评价
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.evaluate 中归属 user 的部分对应）：
 *   evaluate.create       { payload }
 *   evaluate.listForUser  { userId, query }
 *   evaluate.listByUser   { userId, query }
 *   evaluate.listByRecord { recordId, viewerId }
 *   evaluate.canEvaluate  { recordId, userId }
 *
 * （listPendingAudit / audit / tags 三个 action 归 review 云函数，见 c3-4）
 *
 * ── 与 mock/social.js 的两处刻意差异 ───────────────────────────
 * 1. 评价人身份取 ctx（OPENID），不取 payload.from_user_id / event.userId。
 *    mock 里 payload.from_user_id 决定「谁在评价」，客户端改成别人的 id 就能
 *    替别人打分、还能绕过「只有交易双方可以评价」。云函数一律以 me.id 为准，
 *    event 里的 userId / viewerId 只当「看谁」用。
 *
 * 2. status 不接受客户端自由填写，由服务端机审推导（见下方 machineAudit）。
 *
 * 3. 机器初审在服务端重跑一遍。客户端 services/evaluate.service.js 也调
 *    risk.checkPublish，但那一遍只负责提前给用户提示；云函数不能假设调用方就是
 *    那个客户端 —— 改包删掉客户端机审，违规评价就能直接落 pass 并公开展示。
 *    两侧词库同源（_shared/risk.js ← core/risk.js + mock-data/words.js），
 *    合法客户端的结论完全一致，零感知。
 */
const lib = require('./lib');
const risk = require('./risk');

const CODE = lib.CODE;
const biz = lib.biz;
const LIMITS = lib.LIMITS;

const EVAL_WINDOW_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

/**
 * 评价表的状态词表。
 *
 * ⚠️ 这里**不能**用 enums.AUDIT_STATUS：帖子审核用 pending / machine_reject /
 *    manual_reject，而评价在 mock/social.js 里另有一套 'pass' / 'pending_audit' /
 *    'rejected'（listPendingEvaluate 只捞 pending_audit，auditEvaluate 只认 rejected）。
 *    沿用评价自己的词表，否则写进去的评价在审核台永远看不见。
 *    两套词表统一属于数据模型清理，不在本次搬迁范围内。
 */
const EVAL_STATUS = {
  PASS: 'pass',
  PENDING_AUDIT: 'pending_audit'
};

/** 成交记录状态。mock 全项目都是裸字面量 'done'，没有对应枚举，此处集中定义一份 */
const RECORD_DONE = 'done';

/**
 * 服务端机器初审：命中 → pending_audit，未命中 → pass。
 *
 * 命中时写 pending_audit 而不是 rejected：违规评价要留在人工审核队列里举证，
 * 而 review.evaluate.listPendingAudit 只捞 pending_audit —— 直接写 rejected
 * 等于让它在审核台凭空消失，谁都没机会复核。
 * audit_remark 一律由服务端算，不采信客户端声明的文案。
 */
function machineAudit(content, tags) {
  const check = risk.checkPublish({
    content: String(content || ''),
    tags: [].concat(tags || []).join(' ')
  });
  return check.pass
    ? { status: EVAL_STATUS.PASS, remark: '' }
    : { status: EVAL_STATUS.PENDING_AUDIT, remark: check.reason };
}

/** 渲染派生字段，与 mock/social.js evalDecorate 逐行对齐 */
function evalDecorate(e, viewerId) {
  const o = Object.assign({}, e);
  o.time_text = lib.formatDate(e.create_time);
  o.anonymous_text = e.anonymous ? '匿名用户' : (e.from_nickName || '邻居');
  o.show_name = e.anonymous ? '匿名用户' : (e.from_nickName || '邻居');
  o.is_mine = !!(viewerId && String(e.from_user_id) === String(viewerId));
  o.stars = [1, 2, 3, 4, 5].map(function (i) { return i <= e.score; });
  return o;
}

/**
 * 成交记录 + 当前用户在其中的位置。
 * 校验顺序与 mock 完全一致（存在 → 状态 → 是否本人 → 评价期 → 是否重复），
 * 换顺序会让同一次误操作在两种模式下报出不同的提示语。
 */
async function loadEvaluable(recordId, me) {
  const rec = await lib.getOne('swapRecords', recordId);
  if (!rec) { throw biz(CODE.NOT_FOUND, '成交记录不存在'); }
  if (rec.status !== RECORD_DONE) { throw biz(CODE.STATE_INVALID, '交易完成后才可评价'); }

  const isFrom = String(rec.from_user_id) === String(me.id);
  const isTo = String(rec.to_user_id) === String(me.id);
  if (!isFrom && !isTo) { throw biz(CODE.NO_PERMISSION, '只有交易双方可以评价'); }

  if (rec.deal_time && Date.now() - rec.deal_time > EVAL_WINDOW_DAYS * DAY) {
    throw biz(CODE.STATE_INVALID, '已超过 ' + EVAL_WINDOW_DAYS + ' 天评价期');
  }

  const dup = await lib.findOne('evaluates', {
    record_id: rec.id,
    from_user_id: me.id
  });
  if (dup) { throw biz(CODE.DUPLICATE, '您已评价过本次交易'); }

  return { rec: rec, isFrom: isFrom };
}

async function createEvaluate(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  if (!payload.record_id) { throw biz(CODE.PARAM_INVALID, '缺少成交记录 ID'); }

  const found = await loadEvaluable(payload.record_id, me);
  const rec = found.rec;

  const score = parseInt(payload.score, 10);
  if (!(score >= 1 && score <= 5)) { throw biz(CODE.PARAM_INVALID, '请选择评分'); }

  const content = String(payload.content || '').trim();
  if (content.length > LIMITS.REMARK_MAX) {
    throw biz(CODE.PARAM_INVALID, '评价内容不超过 ' + LIMITS.REMARK_MAX + ' 字');
  }

  const images = payload.images || [];
  if (images.length > LIMITS.MAX_EVAL_IMAGES) {
    throw biz(CODE.PARAM_INVALID, '最多上传 ' + LIMITS.MAX_EVAL_IMAGES + ' 张图片');
  }

  const toUserId = found.isFrom ? rec.to_user_id : rec.from_user_id;
  const toUser = await lib.getOne('users', toUserId);
  const anonymous = payload.anonymous ? 1 : 0;
  const audit = machineAudit(content, payload.tags);
  /* 本地词库通过后，再过微信内容安全（msgSecCheck v2）；命中或接口异常都拦截 */
  if (audit.status === EVAL_STATUS.PASS && content) {
    await lib.safeTextOrThrow(content, ctx.openid, 2);
  }

  const row = await lib.add('evaluates', {
    record_id: rec.id,
    post_id: rec.post_id,
    post_type: rec.post_type,
    from_user_id: me.id,
    /* 匿名评价不落真实昵称，否则库里留一份、前端遮一份，脱敏等于没做 */
    from_nickName: anonymous ? '匿名邻居' : (me.nickName || ''),
    to_user_id: toUserId,
    to_nickName: toUser ? toUser.nickName : '',
    score: score,
    tags: payload.tags || [],
    content: content,
    images: images,
    anonymous: anonymous,
    status: audit.status,
    audit_remark: audit.remark
  });

  /* 回写「本方已评价」，成交记录列表据此把按钮换成「查看评价」 */
  await lib.patch('swapRecords', rec.id, found.isFrom ? { from_evaluated: 1 } : { to_evaluated: 1 });

  return evalDecorate(row, me.id);
}

/**
 * 我收到的评价。除分页结果外还要带 summary（个人主页顶部的均分与好差评数）。
 * summary 统计的是**全量**而非当页，所以必须先取全部命中行再分页。
 */
async function listForUser(ctx) {
  const id = String(ctx.event.userId || '');
  if (!id) { throw biz(CODE.PARAM_INVALID, '缺少用户 ID'); }
  const me = await ctx.needUser();
  const q = ctx.event.query || {};

  const where = { to_user_id: id, status: EVAL_STATUS.PASS };
  if (q.score) { where.score = parseInt(q.score, 10); }

  /* 评价作者隐藏（hidden=1）后，公开列表同步收起；存量行无该字段视为未隐藏 */
  const rows = (await lib.findAll('evaluates', where))
    .filter(function (e) { return e.hidden !== 1; });
  rows.sort(function (a, b) { return b.create_time - a.create_time; });

  let sum = 0;
  rows.forEach(function (e) { sum += Number(e.score) || 0; });
  const total = rows.length;

  const res = lib.paginate(rows, q.page || 1, q.pageSize || LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (e) { return evalDecorate(e, me.id); });
  res.summary = {
    count: total,
    avg: total ? lib.round2(sum / total) : 0,
    good: rows.filter(function (e) { return e.score >= 4; }).length,
    bad: rows.filter(function (e) { return e.score <= 2; }).length
  };
  return res;
}

/** 我发出的评价。不过滤 status —— 被驳回的评价自己得看得见，否则以为提交失败了 */
async function listByUser(ctx) {
  const id = String(ctx.event.userId || '');
  if (!id) { throw biz(CODE.PARAM_INVALID, '缺少用户 ID'); }
  await ctx.needUser();
  const q = ctx.event.query || {};

  /* 我发出的不过滤 hidden：隐藏的评价自己要能看到并再次点击恢复，行上带 hidden 标记 */
  const rows = await lib.findAll('evaluates', { from_user_id: id });
  rows.sort(function (a, b) { return b.create_time - a.create_time; });

  const res = lib.paginate(rows, q.page || 1, q.pageSize || LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (e) { return evalDecorate(e, id); });
  return res;
}

/** 某笔成交下的双方评价，时间正序（先评的在前）。返回数组而非分页对象 */
async function listByRecord(ctx) {
  const recordId = String(ctx.event.recordId || '');
  if (!recordId) { throw biz(CODE.PARAM_INVALID, '缺少成交记录 ID'); }
  const me = await ctx.needUser();

  const rows = (await lib.findAll('evaluates', {
    record_id: recordId,
    status: EVAL_STATUS.PASS
  })).filter(function (e) { return e.hidden !== 1; });
  rows.sort(function (a, b) { return a.create_time - b.create_time; });
  return rows.map(function (e) { return evalDecorate(e, me.id); });
}

/**
 * 隐藏 / 取消隐藏我发出的评价。hidden=1 后所有列表（含收到的公开列表）不再展示。
 * 只允许评价作者本人操作，收到的评价不能隐藏别人的。
 */
async function hideEvaluate(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('evaluates', id);
  if (!row) { throw biz(CODE.NOT_FOUND, '评价不存在或已删除'); }
  if (String(row.from_user_id) !== String(me.id)) {
    throw biz(CODE.NO_PERMISSION, '只能操作自己发出的评价');
  }
  const hidden = ctx.event.hidden ? 1 : 0;
  await lib.patch('evaluates', id, { hidden: hidden });
  return { id: id, hidden: hidden };
}

/** 删除我发出的评价（成交记录的已评状态与信用统计不回滚） */
async function removeEvaluate(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('evaluates', id);
  if (!row) { throw biz(CODE.NOT_FOUND, '评价不存在或已删除'); }
  if (String(row.from_user_id) !== String(me.id)) {
    throw biz(CODE.NO_PERMISSION, '只能删除自己发出的评价');
  }
  await lib.remove('evaluates', id);
  return { id: id };
}

/**
 * 能否评价的探测接口。
 * 五种不可评价的情形一律返回 { can:false, reason } 而不是抛错 —— 页面拿它决定
 * 按钮是灰的还是亮的，抛错会让整条记录渲染失败。
 */
async function canEvaluate(ctx) {
  const recordId = String(ctx.event.recordId || '');
  if (!recordId) { throw biz(CODE.PARAM_INVALID, '缺少成交记录 ID'); }
  const me = await ctx.needUser();

  const rec = await lib.getOne('swapRecords', recordId);
  if (!rec) { return { can: false, reason: '成交记录不存在' }; }

  const isFrom = String(rec.from_user_id) === String(me.id);
  const isTo = String(rec.to_user_id) === String(me.id);
  if (!isFrom && !isTo) { return { can: false, reason: '只有交易双方可以评价' }; }
  if (rec.status !== RECORD_DONE) { return { can: false, reason: '交易完成后才可评价' }; }

  const done = await lib.findOne('evaluates', {
    record_id: recordId,
    from_user_id: me.id
  });
  if (done) { return { can: false, reason: '您已评价过本次交易', evaluated: true }; }

  if (rec.deal_time && Date.now() - rec.deal_time > EVAL_WINDOW_DAYS * DAY) {
    return { can: false, reason: '已超过 ' + EVAL_WINDOW_DAYS + ' 天评价期', expired: true };
  }

  return {
    can: true,
    reason: '',
    record: rec,
    peer_id: isFrom ? rec.to_user_id : rec.from_user_id
  };
}

module.exports = lib.mount({
  'evaluate.create': createEvaluate,
  'evaluate.listForUser': listForUser,
  'evaluate.listByUser': listByUser,
  'evaluate.hide': hideEvaluate,
  'evaluate.remove': removeEvaluate,
  'evaluate.listByRecord': listByRecord,
  'evaluate.canEvaluate': canEvaluate
});
