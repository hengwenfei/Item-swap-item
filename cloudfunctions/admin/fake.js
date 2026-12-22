/**
 * 云函数 admin —— 水军号管理（V2-plan.2 D7，admin-web「水军号管理」panel）
 *
 * 对外 2 个 action（均 needAdmin + 审计；SERVER_ONLY_ACTIONS 白名单）：
 *   admin.fakeList ['query']    水军列表（isFake=true 的用户）
 *   admin.fakeMark ['payload']  标记 / 取消 isFake
 *
 * ── 设计说明 ─────────────────────────────────────────────
 *
 * 1. isFake 只改统计口径，不做任何功能限制（D7：「剔除」而非「封禁」——
 *    封禁走 user_controls，两套机制互不掺和）。
 * 2. 被标记用户的全部内容保留可查：rank/看板默认排除只是聚合时过滤，
 *    「含水军数据」勾选（includeFake=true）即可还原全量。
 * 3. 标记 admin 自己会被拒绝 —— 把管理员从后台统计里抹掉属于误操作。
 */
const lib = require('./lib');

const CODE = lib.CODE;

/** 水军列表。query: { page, pageSize }（按标记时间倒序，标记时间用 update_time 近似） */
async function fakeList(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('users', { isFake: true },
    { field: 'update_time', dir: 'desc' }, 500);
  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(function (u) {
    return {
      user_id: u.id,
      nickName: u.nickName || '邻居',
      avatar: u.avatar || '',
      phone_mask: u.phone_mask || '',
      community_id: u.community_id || '',
      coins: Number(u.coins) || 0,
      marked_time: u.update_time || 0
    };
  });
  return res;
}

/** 标记 / 取消水军。payload: { user_id, isFake } */
async function fakeMark(ctx) {
  const me = await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const target = await lib.getOne('users', p.user_id);
  if (!target) { throw lib.biz(CODE.NOT_FOUND, '用户不存在'); }
  if (lib.isAdmin(target)) { throw lib.biz(CODE.STATE_INVALID, '不能标记管理员账号'); }
  if (String(target.id) === String(me.id)) { throw lib.biz(CODE.STATE_INVALID, '不能标记自己'); }

  const isFake = !!p.isFake;
  const updated = await lib.patch('users', target.id, { isFake: isFake });
  await lib.audit(ctx, 'admin.fakeMark', { id: target.id, isFake: isFake }, {
    target: target.id,
    isFake: isFake
  });
  return { user_id: target.id, isFake: isFake };
}

module.exports = lib.mount({
  'admin.fakeList': fakeList,
  'admin.fakeMark': fakeMark
});
