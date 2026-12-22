/**
 * 云函数 admin —— 社区主理人任命链（P9 admin-web「权限与主理人」panel）
 *
 * 对外 3 个 action（均 needAdmin + 审计；客户端 ROUTES 不声明，
 * 见 check-cloud-routes.js 的 SERVER_ONLY_ACTIONS 白名单）：
 *   host.list['query']        主理人列表（含绑定小区名）
 *   host.appoint['payload']   任命 / 换绑：payload { user_id, comm_id }
 *   host.dismiss['payload']   卸任：payload { user_id }
 *
 * ── 设计说明 ─────────────────────────────────────────────
 *
 * 1. 身份模型：role='host' + host_comm（绑定小区，单值）。任命前的原 role
 *    存 host_pre_role，卸任恢复 —— 实名业主（owner）被任命后不丢标签。
 *
 * 2. 管理员不可被任命为主理人（身份降级风险，isAdmin 拒绝）；host 重复
 *    任命 = 换绑小区（覆盖 host_comm），pre_role 保持首次任命时记录的值。
 *
 * 3. 卸任幂等：目标不是 host 时抛 STATE_INVALID，防止误操作把普通用户
 *    的 role 抹掉。
 *
 * 4. 小区存在性校验：comm_id 必须命中 communities 主数据（P2）。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const HOST_ROLE = lib.HOST_ROLE;

/** 主理人列表。query: { page, pageSize }（按任命时间倒序） */
async function listHosts(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('users', { role: HOST_ROLE }, { field: 'update_time', dir: 'desc' }, 500);
  const comms = await lib.findAll('communities', {});
  const commName = {};
  comms.forEach(function (c) { commName[c.id] = c.name; });
  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(function (u) {
    return {
      user_id: u.id,
      nickName: u.nickName || '邻居',
      avatar: u.avatar || '',
      phone_mask: u.phone_mask || '',
      host_comm: u.host_comm || '',
      comm_name: commName[u.host_comm] || '',
      appointed_time: u.host_appointed_time || 0
    };
  });
  return res;
}

/** 任命 / 换绑主理人。payload: { user_id, comm_id } */
async function appoint(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const target = await lib.getOne('users', p.user_id);
  if (!target) { throw lib.biz(CODE.NOT_FOUND, '用户不存在'); }
  if (lib.isAdmin(target)) { throw lib.biz(CODE.STATE_INVALID, '管理员无需任命为主理人'); }

  const commId = String(p.comm_id || '').trim();
  const comm = await lib.getOne('communities', commId);
  if (!comm) { throw lib.biz(CODE.PARAM_INVALID, '绑定小区不存在'); }

  const patch = {
    role: HOST_ROLE,
    host_comm: commId,
    host_appointed_time: Date.now(),
    update_time: Date.now()
  };
  /* 首次任命记录原 role；换绑不覆盖（pre_role 保持最早任命前的身份） */
  if (target.role !== HOST_ROLE) { patch.host_pre_role = target.role || 'user'; }
  const updated = await lib.patch('users', target.id, patch);
  await lib.audit(ctx, 'host.appoint', updated, {
    user_id: target.id,
    comm_id: commId,
    rebind: target.role === HOST_ROLE
  });
  return {
    user_id: target.id,
    nickName: updated.nickName || '',
    host_comm: commId,
    comm_name: comm.name || ''
  };
}

/** 卸任主理人（恢复任命前身份）。payload: { user_id } */
async function dismiss(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const target = await lib.getOne('users', p.user_id);
  if (!target) { throw lib.biz(CODE.NOT_FOUND, '用户不存在'); }
  if (target.role !== HOST_ROLE) { throw lib.biz(CODE.STATE_INVALID, '该用户不是主理人'); }

  const updated = await lib.patch('users', target.id, {
    role: target.host_pre_role || 'user',
    host_comm: '',
    host_pre_role: '',
    host_appointed_time: 0,
    update_time: Date.now()
  });
  await lib.audit(ctx, 'host.dismiss', updated, { user_id: target.id });
  return { user_id: target.id, role: updated.role };
}

module.exports = lib.mount({
  'host.list': listHosts,
  'host.appoint': appoint,
  'host.dismiss': dismiss
});
