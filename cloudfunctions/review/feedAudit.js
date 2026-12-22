/**
 * review 云函数 —— 动态（feeds）人工复核（P9 内容审核四类队列之「动态」）
 *
 * 对外 2 个 action：
 *   feed.listPendingAudit['query'] · feed.audit['id','payload']
 *
 * ── 设计说明 ─────────────────────────────────────────────────────
 *
 * 1. P3 起 feed.create 机审通过即落 status=pending 等人工复核，复核出口到 P9
 *    才补齐（post/feed.js 头注释「一期 review 队列扩展时接线」即此处）。
 *    审核出口收敛原则与 posts / news 一致：status=online / rejected 只能由本文件
 *    写入，post 云函数的 feed.create 只写 pending（机审通过）或 rejected（机审拦截）。
 *
 * 2. feed 用三态词表 pending / online / rejected（与 news 同形），不引入 posts 的
 *    audit_status 双词表 —— feeds 行的 audit_status 仅作机器初审留痕，人工复核
 *    只看 status。
 *
 * 3. 队列升序（先审提交早的），与 postAudit / newsAudit 同口径。
 *
 * 4. audit 参数 { pass, remark }（与 news.audit 同形）。通过 → status=online +
 *    发帖人 +coin_feed_reward（lib.reward 经 coin 云函数记账，ref_id='feed_'+id 幂等，
 *    dev-plan-v2 P9「发动态 +1」链路）；驳回 → status=rejected + reject_reason
 *    必填（feed-detail 页本人可见原因，可改后重发）。
 *
 * 5. P9 鉴权 needStaff：admin 全量；host 仅本小区（comms 严格含 host_comm，
 *    空 comms 的平台级动态只归 admin —— 与 newsAudit 同语义，主理人不能越权
 *    处置全平台内容）。
 */
const lib = require('./lib');
const enums = require('./enums');

const CODE = lib.CODE;
const LIMITS = lib.LIMITS;

/** 状态文案，与 post/feed.js 词表对齐 */
const STATUS_TEXT = { pending: '待人工复核', online: '已上线', rejected: '未通过' };

function decorate(f) {
  const o = Object.assign({}, f);
  o.status_text = STATUS_TEXT[f.status] || f.status;
  o.time_text = lib.formatTime(f.create_time);
  o.thumbs = [].concat(f.images || []).slice(0, 3);
  return o;
}

/** host 视野过滤：严格 comms 含 host_comm；admin（scope=null）不过滤 */
function scopeFilter(rows, scope) {
  if (!scope) { return rows; }
  return rows.filter(function (f) {
    return [].concat(f.comms || []).indexOf(scope) > -1;
  });
}

/** 待复核动态队列。参数：query { page, pageSize } */
async function listPendingAudit(ctx) {
  const me = await ctx.needStaff();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('feeds', { status: 'pending' }, { field: 'create_time', dir: 'asc' });
  const res = lib.paginate(scopeFilter(rows, lib.staffScope(me)), q.page, q.pageSize);
  res.list = res.list.map(decorate);
  return res;
}

/** 复核结论。参数：id + payload { pass, remark } */
async function audit(ctx) {
  const me = await ctx.needStaff();
  const id = String(ctx.event.id || '').trim();
  const p = ctx.event.payload || {};

  const row = await lib.getOne('feeds', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '动态不存在'); }
  const scope = lib.staffScope(me);
  if (scope && [].concat(row.comms || []).indexOf(scope) === -1) {
    throw lib.biz(CODE.NO_PERMISSION, '主理人仅能处理本小区动态');
  }
  if (row.status !== 'pending') { throw lib.biz(CODE.STATE_INVALID, '该动态不在待复核状态'); }

  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) { throw lib.biz(CODE.PARAM_INVALID, '请填写驳回原因'); }
  if (remark.length > LIMITS.REMARK_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '驳回原因不超过 ' + LIMITS.REMARK_MAX + ' 字');
  }

  if (pass) {
    const updated = await lib.patch('feeds', id, {
      status: 'online',
      reject_reason: '',
      update_time: Date.now()
    });
    /* V2-plan.2 D6：动态的柚币结算已从「复核通过 +1 奖励」反转为「发布时
       publish_feed −1 消耗」（post/feed.js 的 create 链路 spend）。
       复核通过不再发放任何柚币 —— 若沿用旧奖励会把「消耗型发布」再补成净赚。 */
    await lib.audit(ctx, 'feed.audit', updated, {
      pass: true,
      cat: updated.cat
    });
    /* rewarded:false 与 mock 侧同形：复核通道永不发币，字段保留给前端兼容判断 */
    return Object.assign(decorate(updated), { rewarded: false });
  }

  const rejectedRow = await lib.patch('feeds', id, {
    status: 'rejected',
    reject_reason: remark,
    update_time: Date.now()
  });
  await lib.audit(ctx, 'feed.audit', rejectedRow, {
    pass: false,
    reject_reason: remark,
    cat: rejectedRow.cat
  });
  return decorate(rejectedRow);
}

module.exports = lib.mount({
  'feed.listPendingAudit': listPendingAudit,
  'feed.audit': audit
});
