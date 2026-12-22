/**
 * review 云函数 —— 评价审核
 *
 * 对外 3 个 action：
 *   evaluate.listPendingAudit { query }
 *   evaluate.audit            { id, status, remark }   ← 位置参数，与帖子的 (id, payload) 不同
 *   evaluate.tags             {}                        ← 返回固定标签数组
 *
 * 评价的创建与查询（create / listForUser / listByUser / listByRecord / canEvaluate）
 * 在 user 云函数里，本文件只管「审核台」这一侧。
 *
 * ── 与 adapters/mock/social.js 的刻意差异 ──────────────────────────
 *
 * 1. status 白名单化，只认 pass / pending_audit / rejected。
 *    mock 的 auditEvaluate 直接把 status 写库，传任意字符串都能让这条评价
 *    从审核队列里消失（既不通过也不驳回，永远查不出来）。
 *
 * 2. 需管理员权限。mock 无判定，靠后台页面自己拦。
 *
 * 3. evalDecorate 在本文件里另抄一份，不 require user 云函数的副本。
 *    云函数各自独立部署、无法互相 require，跨函数复用只有两条路：
 *    复制，或提升为 _shared 公共文件。评价装饰只有 7 行且只服务这两个函数，
 *    为它加一个 _shared 文件会让所有 11 个函数目录都多同步一份无关代码。
 *    ⚠️ 改这里必须同步改 cloudfunctions/user/evaluate.js 的同名函数。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;

/**
 * 评价表的状态词表。
 *
 * ⚠️ 不能用 enums.AUDIT_STATUS：帖子审核用 pending / machine_reject / manual_reject，
 *    评价另有一套 'pass' / 'pending_audit' / 'rejected'
 *    （listPendingEvaluate 只捞 pending_audit，auditEvaluate 只认 rejected）。
 */
const EVAL_STATUS = {
  PASS: 'pass',
  PENDING_AUDIT: 'pending_audit',
  REJECTED: 'rejected'
};

/** 审核台可选的结论。pending_audit 是「打回队列重排」，mock 也允许（它不设白名单） */
const AUDITABLE = [EVAL_STATUS.PASS, EVAL_STATUS.PENDING_AUDIT, EVAL_STATUS.REJECTED];

/** 评价标签库。与 mock/social.js EVAL_TAGS 同源同序——前端按序展示，换序会错位 */
const EVAL_TAGS = [
  '物品与描述一致', '守时', '沟通顺畅', '邻里友善',
  '瑕疵已提前说明', '沟通一般', '迟到', '描述不符'
];

/** 渲染派生字段，与 mock/social.js evalDecorate 逐行对齐（见文件头差异 3） */
function evalDecorate(e, viewerId) {
  const o = Object.assign({}, e);
  o.time_text = lib.formatDate(e.create_time);
  o.anonymous_text = e.anonymous ? '匿名用户' : (e.from_nickName || '邻居');
  o.show_name = e.anonymous ? '匿名用户' : (e.from_nickName || '邻居');
  o.is_mine = !!(viewerId && String(e.from_user_id) === String(viewerId));
  o.stars = [1, 2, 3, 4, 5].map(function (i) { return i <= e.score; });
  return o;
}

/** 待审评价队列。create_time 升序：先审提交早的，否则新评价会一直插队 */
async function listPendingAudit(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};

  const rows = await lib.findAll('evaluates', { status: EVAL_STATUS.PENDING_AUDIT });
  rows.sort(function (a, b) { return a.create_time - b.create_time; });

  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(function (e) { return evalDecorate(e, null); });
  return res;
}

/**
 * 审核评价。驳回时要回写成交记录的「本方已评价」标记：
 * 不回写的话，评价人那边按钮一直是「查看评价」，永远没机会重评。
 * 回写哪一侧取决于这条评价是 from 方还是 to 方发的（与 mock 同一判定）。
 */
async function audit(ctx) {
  await ctx.needAdmin();

  const id = ctx.event.id;
  const status = ctx.event.status;
  const remark = ctx.event.remark;
  if (AUDITABLE.indexOf(status) === -1) {
    throw biz(CODE.PARAM_INVALID, '审核结论只能是 pass / pending_audit / rejected');
  }

  const row = await lib.getOne('evaluates', id);
  if (!row) { throw biz(CODE.NOT_FOUND, '评价不存在'); }

  const updated = await lib.patch('evaluates', id, {
    status: status,
    audit_remark: remark || ''
  });

  if (status === EVAL_STATUS.REJECTED) {
    const rec = await lib.getOne('swapRecords', row.record_id);
    if (rec) {
      const isFrom = String(rec.from_user_id) === String(row.from_user_id);
      await lib.patch('swapRecords', rec.id, isFrom ? { from_evaluated: 0 } : { to_evaluated: 0 });
    }
  }

  await lib.audit(ctx, 'review.evaluate.audit', updated, {
    status: status, record_id: updated.record_id
  });
  return updated;   // 与 mock 一致：返回原始行，不做 decorate（后台审核台只读 status）
}

/** 标签库。放在云函数而非客户端硬编码，是为了后台将来能改而不用发版 */
async function tags(ctx) {
  await ctx.needUser();
  return EVAL_TAGS;
}

module.exports = lib.mount({
  'evaluate.listPendingAudit': listPendingAudit,
  'evaluate.audit': audit,
  'evaluate.tags': tags
});
