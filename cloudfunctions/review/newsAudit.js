/**
 * review 云函数 —— 周边信息核实（P8「提供周边信息 +5 柚币」链路）
 *
 * 对外 2 个 action：
 *   news.listPendingAudit['query'] · news.audit['id','payload']
 *
 * ── 设计说明 ─────────────────────────────────────────────────────
 *
 * 1. 周边信息投稿的「管理员核实」出口收敛在 review 云函数（与 evaluate 审核同型，
 *    news 云函数的 submit 只写 pending，绝不直接写 published —— 唯一审核出口原则）。
 *    P9 资讯管理的 listAll/update 是管理端自有 action，不经本队列。
 *
 * 2. 队列只含投稿链路落下的 status=pending 行：管理端录入直接 draft/published，
 *    不会混入。create_time 升序（先审提交早的），与 postAudit 同口径。
 *
 * 3. audit 参数 { pass, remark }（与 user.auditVerify 同形；news 用 status 词表，
 *    没有 audit_status 词表，不沿用 goods.audit 的 { audit_status } 形态）。
 *    通过 → status=published + 投稿人 +coin_nearby_reward 柚币
 *    （lib.reward 经 coin 云函数记账，ref_id='news_'+id 幂等，重复调用只发一次）；
 *    驳回 → status=rejected + reject_reason 必填（my-nearby 页用户可见，可修正重投）。
 *
 * 4. 驳回原因上限 REMARK_MAX（与 mock/news.js audit 同源）。
 */
const lib = require('./lib');
const enums = require('./enums');

const CODE = lib.CODE;
const LIMITS = lib.LIMITS;

/** 状态文案，与 mock/news.js auditDecorate 内联映射同源 */
const STATUS_TEXT = { draft: '草稿', pending: '待人工复核', published: '已发布', rejected: '未通过' };

function decorate(n) {
  const o = Object.assign({}, n);
  o.status_text = STATUS_TEXT[n.status] || n.status;
  o.time_text = lib.formatTime(n.create_time);
  return o;
}

/** 待核实投稿队列。参数：query { page, pageSize }。P9 起鉴权 needStaff（host 仅本小区） */
async function listPendingAudit(ctx) {
  const me = await ctx.needStaff();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('news', { status: 'pending' }, { field: 'create_time', dir: 'asc' });
  /* P9：host 只看本小区投稿（comms 严格含 host_comm；空 comms 平台级投稿只归 admin） */
  const scope = lib.staffScope(me);
  const scoped = scope
    ? rows.filter(function (n) { return [].concat(n.comms || []).indexOf(scope) > -1; })
    : rows;
  const res = lib.paginate(scoped, q.page, q.pageSize);
  res.list = res.list.map(decorate);
  return res;
}

/** 核实结论。参数：id + payload { pass, remark }。P9 起鉴权 needStaff（host 仅本小区） */
async function audit(ctx) {
  const me = await ctx.needStaff();
  const id = String(ctx.event.id || '').trim();
  const p = ctx.event.payload || {};

  const row = await lib.getOne('news', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '资讯不存在'); }
  const scope = lib.staffScope(me);
  if (scope && [].concat(row.comms || []).indexOf(scope) === -1) {
    throw lib.biz(CODE.NO_PERMISSION, '主理人仅能处理本小区投稿');
  }
  if (row.status !== 'pending') { throw lib.biz(CODE.STATE_INVALID, '该投稿不在待核实状态'); }

  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) { throw lib.biz(CODE.PARAM_INVALID, '请填写驳回原因'); }
  if (remark.length > LIMITS.REMARK_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '驳回原因不超过 ' + LIMITS.REMARK_MAX + ' 字');
  }

  if (pass) {
    const updated = await lib.patch('news', id, {
      status: 'published',
      reject_reason: '',
      update_time: Date.now()
    });
    /* V2-plan.2 D6：+5 走规则引擎（near_info），数值读 coin_rules（后台可配）。
       grant 按 ref_id 幂等：重复调用只发一次；记账失败不影响审核结果 */
    const coinRes = await lib.grant(row._openid, 'near_info', 'news_' + row.id);
    const g = coinRes && coinRes.ok ? coinRes.data : null;
    const rewarded = !!(g && g.granted);
    await lib.audit(ctx, 'news.audit', updated, {
      pass: true,
      rewarded: rewarded,
      cat: updated.cat,
      info_type: updated.info_type || ''
    });
    return Object.assign(decorate(updated), {
      rewarded: rewarded
    });
  }

  const rejectedRow = await lib.patch('news', id, {
    status: 'rejected',
    reject_reason: remark,
    update_time: Date.now()
  });
  await lib.audit(ctx, 'news.audit', rejectedRow, {
    pass: false,
    reject_reason: remark,
    cat: rejectedRow.cat,
    info_type: rejectedRow.info_type || ''
  });
  return decorate(rejectedRow);
}

module.exports = lib.mount({
  'news.listPendingAudit': listPendingAudit,
  'news.audit': audit
});
