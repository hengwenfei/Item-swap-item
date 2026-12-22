/**
 * review 云函数 —— 帖子审核 / 下架 / 删除
 *
 * 对外 8 个 action：goods.* 4 + want.* 4（同一批实现，kind 从 event.kind 判定）。
 *   listPendingAudit['query'] · audit['id','payload'] · offline['id','operatorId','reason'] · remove['id']
 *
 * ── 与 adapters/mock/post.js 的刻意差异 ──────────────────────────
 *
 * 1. 全部写操作补上鉴权，mock 的「不传 operatorId 即绕过」不成立。
 *    mock 的 audit / remove 完全没有权限判定（后台页面自己判），offline 是
 *    `if (operatorId && ...)`。云端一律：audit / setTop 需后台身份（P9 起管理员或
 *    主理人，主理人仅本小区，见 lib.needStaff / staffScope）、remove 仅管理员，
 *    offline 需本人或管理员。
 *
 * 2. audit 的 audit_status 只认 pass / manual_reject 两个值。
 *    mock 直接采信 payload.audit_status，传 'pending' 就能把一条已上架的帖子打回
 *    待审且不改 status（状态与审核态就此错位）。白名单化后合法后台行为不变。
 *
 * 3. auditor_id 取 OPENID 对应的 users.id，不采信 payload.auditor_id / event.operatorId。
 *    审核留痕的意义就是「谁审的不可抵赖」，客户端可写的字段做不到这一点。
 *
 * 4. listPendingAudit 的 or 条件拆成两次可索引查询。
 *    mock 是 `audit_status === pending || status === 'pending_audit'`；云数据库的
 *    db.command.or 只能作用于**同一字段**，跨字段 or 需要 aggregate（本函数不用），
 *    所以按两个字段各查一次再按 id 去重合并。两次查询都能命中单字段索引，
 *    代价可接受，且待审队列本身是小集合。
 */
const lib = require('./lib');
const postView = require('./postView');
const enums = require('./enums');

const CODE = lib.CODE;

/** 审核台可写入的结论。machine_reject 是机器初审的结果，不由人工产生 */
const AUDITABLE = [enums.AUDIT_STATUS.PASS, enums.AUDIT_STATUS.MANUAL_REJECT];

/** 已终态的帖子无需人工介入审核，与 mock audit() 的判定同源 */
const AUDITABLE_STATUS = ['pending_audit', 'rejected'];

/** 已终态、再下架没有意义的状态，与 mock offline() 逐字一致 */
const OFFLINE_SKIP = ['done', 'offline', 'rejected'];

function kindOf(ctx) {
  const kind = ctx.event.kind || String(ctx.event.action || '').split('.')[0];
  postView.meta(kind);   // 非法 kind 抛 PARAM_INVALID，绝不回落 goods（会串库）
  return kind;
}

async function needPost(kind, id) {
  const row = await lib.getOne(postView.collKeyOf(kind), id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND); }
  return row;
}

/**
 * 待人工复核队列。
 * create_time **升序**：先审提交早的，否则队列尾部的新帖会被一直插队。
 * decorate 不传 viewer —— 审核台看的是内容本身，is_owner / is_favorited 无意义。
 */
async function listPendingAudit(ctx) {
  const me = await ctx.needStaff();
  const kind = kindOf(ctx);
  const collKey = postView.collKeyOf(kind);
  const q = ctx.event.query || {};

  const byAudit = await lib.findAll(collKey, { audit_status: enums.AUDIT_STATUS.PENDING });
  const byStatus = await lib.findAll(collKey, { status: 'pending_audit' });

  const seen = {};
  const rows = [];
  byAudit.concat(byStatus).forEach(function (p) {
    if (seen[p.id]) { return; }
    seen[p.id] = true;
    rows.push(p);
  });

  /* P9：host 只看本小区（community_id 等值；admin 的 scope 为 null 不过滤） */
  const scope = lib.staffScope(me);
  const scoped = scope
    ? rows.filter(function (p) { return String(p.community_id || '') === scope; })
    : rows;
  const filtered = q.category
    ? scoped.filter(function (p) { return p.category === q.category; })
    : scoped;
  filtered.sort(function (a, b) { return a.create_time - b.create_time; });

  const res = lib.paginate(filtered, q.page, q.pageSize);
  res.list = res.list.map(function (p) { return postView.decorate(p, null, kind); });
  return res;
}

/**
 * 人工审核。pass → 直接上架（openStatus），manual_reject → 打回并留下驳回原因。
 * 返回更新后的整行：客户端 services/post.service.js 与后台审核台都要读
 * data.user_id / data.title / data.reject_reason，返回布尔会让它们再查一次。
 */
async function audit(ctx) {
  const me = await ctx.needStaff();
  const kind = kindOf(ctx);
  const m = postView.meta(kind);
  const payload = ctx.event.payload || {};
  const row = await needPost(kind, ctx.event.id);

  const scope = lib.staffScope(me);
  if (scope && String(row.community_id || '') !== scope) {
    throw lib.biz(CODE.NO_PERMISSION, '主理人仅能处理本小区内容');
  }

  const verdict = payload.audit_status;
  if (AUDITABLE.indexOf(verdict) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '审核结论只能是 pass 或 manual_reject');
  }

  const pass = verdict === enums.AUDIT_STATUS.PASS;
  if (pass && AUDITABLE_STATUS.indexOf(row.status) === -1) {
    throw lib.biz(CODE.STATE_INVALID, '该帖子当前状态无需审核');
  }

  const patch = {
    audit_status: verdict,
    audit_remark: payload.audit_remark || '',
    auditor_id: me.id,
    audit_time: Date.now()
  };
  if (pass) {
    patch.status = m.openStatus;
    patch.reject_reason = '';
  } else {
    patch.status = 'rejected';
    patch.reject_reason = payload.reject_reason || payload.audit_remark || '内容不符合社区规范';
  }

  const updated = await lib.patch(postView.collKeyOf(kind), row.id, patch);
  await lib.audit(ctx, 'review.post.audit', updated, {
    kind: kind, title: updated.title, audit_status: verdict
  });
  return updated;
}

/**
 * 下架。两种触发方共用同一个 action：
 *   · 用户主动下架自己的帖子（需求 4.4：随时下架，下架后不再曝光）
 *   · 管理员在后台强制下架
 * 所以鉴权用 needOwner（本人或管理员），而不是 needAdmin。
 * event.operatorId 被忽略——身份只信 OPENID，见文件头差异 3。
 */
async function offline(ctx) {
  const kind = kindOf(ctx);
  const row = await needPost(kind, ctx.event.id);
  await ctx.needOwner(row);

  if (OFFLINE_SKIP.indexOf(row.status) > -1) {
    throw lib.biz(CODE.STATE_INVALID, '当前状态无需下架');
  }

  const updated = await lib.patch(postView.collKeyOf(kind), row.id, {
    status: 'offline',
    offline_reason: ctx.event.reason || '用户主动下架'
  });
  await lib.audit(ctx, 'review.post.offline', updated, {
    kind: kind, reason: updated.offline_reason
  });
  return updated;
}

/**
 * 物理删除。mock 无任何鉴权（后台页面自己判），云端必须补 needAdmin：
 * 删掉的行连审核留痕都查不到，是最不可逆的操作。
 */
async function remove(ctx) {
  await ctx.needAdmin();
  const kind = kindOf(ctx);
  const row = await needPost(kind, ctx.event.id);

  await lib.remove(postView.collKeyOf(kind), row.id);
  await lib.audit(ctx, 'review.post.remove', row, { kind: kind, title: row.title });
  return true;
}

/**
 * 置顶 / 取消置顶（管理台，P7）。is_top 只影响公开列表默认排序
 * （time_desc 置顶优先，见 postView.sorter），取消时清零 top_time。
 * 仅上架中的帖子可置顶，待审 / 已驳回帖置顶无意义。
 */
async function setTop(ctx) {
  const me = await ctx.needStaff();
  const kind = kindOf(ctx);
  const row = await needPost(kind, ctx.event.id);
  const flag = !!ctx.event.flag;

  const scope = lib.staffScope(me);
  if (scope && String(row.community_id || '') !== scope) {
    throw lib.biz(CODE.NO_PERMISSION, '主理人仅能置顶本小区内容');
  }

  if (flag && OFFLINE_SKIP.indexOf(row.status) > -1) {
    throw lib.biz(CODE.STATE_INVALID, '仅上架中的帖子可置顶');
  }

  const updated = await lib.patch(postView.collKeyOf(kind), row.id, {
    is_top: flag ? 1 : 0,
    top_time: flag ? Date.now() : 0
  });
  await lib.audit(ctx, 'review.post.setTop', updated, {
    kind: kind, title: updated.title, is_top: flag ? 1 : 0, operator: me.id
  });
  return updated;
}

module.exports = lib.mount({
  'goods.listPendingAudit': listPendingAudit,
  'goods.audit': audit,
  'goods.offline': offline,
  'goods.remove': remove,
  'goods.setTop': setTop,

  'want.listPendingAudit': listPendingAudit,
  'want.audit': audit,
  'want.offline': offline,
  'want.remove': remove,
  'want.setTop': setTop
});
