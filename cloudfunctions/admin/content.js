/**
 * 云函数 admin —— 内容下架与删除（V2-plan.2，admin-web「内容审核」panel）
 *
 * 对外 2 个 action（SERVER_ONLY_ACTIONS 白名单）：
 *   admin.contentOffline ['payload']  下架任意已上架内容（needStaff，host 仅本小区）
 *   admin.contentRemove ['payload']   删除内容（仅 admin，dev-plan-v2 权限矩阵独有项）
 *
 * ── 设计说明 ─────────────────────────────────────────────
 *
 * 1. 四类队列的「通过 / 驳回 / 置顶」走既有 review 契约（goods.audit /
 *    want.audit / feed.audit / news.audit，admin-web 直调，本文件不重复）。
 *    本文件只补两类队列外的运营动作：对**已上架**内容的紧急下架与删除。
 * 2. 下架语义按集合词表：idles/wants 写 status=offline；feeds/news 写
 *    status=rejected + reject_reason（三态词表没有 offline）。
 * 3. 删除是物理删除（管理员独有 + 审计留痕），与驳回不同：驳回可改后重发，
 *    删除即内容不复存在。风险动作用 needAdmin 而非 needStaff 卡死。
 * 4. host 下架仅限本小区（comms 严格含 host_comm；平台级内容只归 admin）。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const LIMITS = lib.LIMITS;

/** targetType → 集合与词表。idles/wants 用 offline，feeds/news 用 rejected */
const TARGETS = {
  idles: { coll: 'idles', offlineStatus: 'offline', commField: 'community_id' },
  wants: { coll: 'wants', offlineStatus: 'offline', commField: 'community_id' },
  feeds: { coll: 'feeds', offlineStatus: 'rejected', commField: 'comms' },
  news: { coll: 'news', offlineStatus: 'rejected', commField: 'comms' }
};

/** 行是否属于 scope 小区（host 越权拦截用） */
function inScope(row, scope, commField) {
  if (commField === 'comms') {
    return [].concat(row.comms || []).indexOf(scope) > -1;
  }
  return String(row.community_id || '') === scope;
}

/** 载入目标行并校验 scope。返回 { row, meta } */
async function loadTarget(targetType, id, scope) {
  const meta = TARGETS[targetType];
  if (!meta) { throw lib.biz(CODE.PARAM_INVALID, '未知的对象类型'); }
  const row = await lib.getOne(meta.coll, id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '内容不存在或已删除'); }
  if (scope && !inScope(row, scope, meta.commField)) {
    throw lib.biz(CODE.NO_PERMISSION, '主理人仅能操作本小区内容');
  }
  return { row: row, meta: meta };
}

/**
 * 下架。payload: { target_type, id, reason? }。
 * 已终态（offline/rejected/deleted）不重复处置 —— 幂等返回原行。
 */
async function contentOffline(ctx) {
  const me = await ctx.needStaff();
  const p = ctx.event.payload || {};
  const reason = String(p.reason || '运营下架').trim().slice(0, LIMITS.REMARK_MAX);
  const loaded = await loadTarget(String(p.target_type || ''), p.id, lib.staffScope(me));

  const row = loaded.row;
  const offlineStatus = loaded.meta.offlineStatus;
  if (row.status === offlineStatus || row.status === 'deleted') { return row; }

  const updated = await lib.patch(loaded.meta.coll, row.id, {
    status: offlineStatus,
    reject_reason: reason,
    update_time: Date.now()
  });
  await lib.audit(ctx, 'admin.contentOffline', { id: row.id, status: offlineStatus }, {
    target_type: p.target_type,
    reason: reason
  });
  return updated;
}

/** 删除。payload: { target_type, id }（仅 admin，物理删除 + 审计留痕） */
async function contentRemove(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const loaded = await loadTarget(String(p.target_type || ''), p.id, null);

  const row = loaded.row;
  if (row.status === 'deleted') { return { id: row.id, removed: true }; }
  await lib.remove(loaded.meta.coll, row.id);
  await lib.audit(ctx, 'admin.contentRemove', { id: row.id }, {
    target_type: p.target_type,
    title: row.title || String(row.content || '').slice(0, 30)
  });
  return { id: row.id, removed: true };
}

module.exports = lib.mount({
  'admin.contentOffline': contentOffline,
  'admin.contentRemove': contentRemove
});
