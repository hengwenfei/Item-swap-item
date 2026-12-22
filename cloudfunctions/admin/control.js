/**
 * admin 云函数 —— 用户管控台 + 首个管理员播种
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.user 中归 admin 的 4 条严格对应）：
 *   user.control        { payload }   下管控（limit_publish / ban）
 *   user.releaseControl { payload }   解除管控
 *   user.listControls   { userId }    管控记录列表（可空 = 全量）
 *   user.listUsers      { query }     用户列表（keyword / 分页）
 *
 * 服务端专用 action（客户端 ROUTES 刻意不声明）：
 *   admin.seed          { userId | openid, role? }   播种管理员（dev-plan-v2 R8）
 *
 * ── 与 mock/user.js 管控段的刻意差异 ─────────────────────────
 * operator_id / release_operator_id 一律取 ctx.needAdmin() 反查到的本人 id，
 * payload 里的 operator_id 字段直接忽略 —— 客户端可任意填写的值不能成为
 * 「这条管控是谁下的」的凭据，否则操作留痕（operation_logs）就失去意义。
 * 其余行结构与 mock 逐字段一致（含 nickName 冗余、ban 的 end_time=0）。
 *
 * ── admin.seed 的鉴权设计（R8 逃生通道）─────────────────────
 * 后台任命管理员本身需要 admin，首个 admin 就成了鸡生蛋问题。所以：
 *   · 系统里还没有任何管理员 → 免鉴权放行（只能从云开发控制台手动触发，
 *     客户端 ROUTES 没有这条 action，正常小程序用户根本到不了这里）；
 *   · 已有管理员 → needAdmin，后续任命全部走管理员 + audit 留痕。
 * role 只允许 super_admin / property_admin，缺省 super_admin，
 * 传了非法值直接 PARAM_INVALID —— 宁可让操作员重输，不静默种错角色。
 */
const lib = require('./lib');
const enums = require('./enums');

const CODE = lib.CODE;
const biz = lib.biz;

const DAY = 24 * 60 * 60 * 1000;

/* ==================== 管控 ==================== */

async function control(ctx) {
  const me = await ctx.needAdmin();
  const payload = ctx.event.payload || {};

  const userId = String(payload.user_id || '');
  if (!userId) { throw biz(CODE.PARAM_INVALID, '缺少被管控用户'); }
  const target = await lib.getOne('users', userId);
  if (!target) { throw biz(CODE.NOT_FOUND, '用户不存在'); }
  if (!enums.CONTROL_TYPE_TEXT[payload.type]) {
    throw biz(CODE.PARAM_INVALID, '管控类型不合法');
  }

  const days = parseInt(payload.days, 10) || 7;
  const now = Date.now();
  const row = await lib.add('userControls', {
    user_id: target.id,
    nickName: target.nickName,
    type: payload.type,
    reason: payload.reason || '',
    report_id: payload.report_id || '',
    operator_id: me.id,
    start_time: now,
    /* BAN 永久生效：end_time=0 让 lib.effectiveControls 的过期判定永不命中 */
    end_time: payload.type === enums.CONTROL_TYPE.BAN ? 0 : now + days * DAY,
    status: enums.CONTROL_STATUS.EFFECTIVE,
    release_time: 0,
    release_operator_id: '',
    release_remark: ''
    /* 不写 _openid：管控行不该成为被管控人小程序端可直读的「私有数据」，
       理由同 review/report.js applyControl。 */
  }, { id: lib.genId('CT') });

  await lib.audit(ctx, 'user.control', row, { type: payload.type, days: days });
  return row;
}

async function releaseControl(ctx) {
  const me = await ctx.needAdmin();
  const payload = ctx.event.payload || {};

  const c = await lib.getOne('userControls', payload.control_id);
  if (!c) { throw biz(CODE.NOT_FOUND, '管控记录不存在'); }
  if (c.status !== enums.CONTROL_STATUS.EFFECTIVE) {
    throw biz(CODE.STATE_INVALID, '该记录已解除');
  }

  const row = await lib.patch('userControls', c.id, {
    status: enums.CONTROL_STATUS.RELEASED,
    release_time: Date.now(),
    release_operator_id: me.id,
    release_remark: payload.remark || '管理员手动解除'
  });

  await lib.audit(ctx, 'user.releaseControl', row, { control_id: c.id });
  return row;
}

/**
 * 全局惰性过期，等价 mock 的 refreshControls()：
 * listControls 不带 userId 时列的是全量记录，只对单个用户跑
 * lib.effectiveControls 会让别人的到期记录一直显示「生效中」。
 * 回写失败不阻断列表（与 lib.effectiveControls 同一取舍）。
 */
async function sweepExpired() {
  const rows = await lib.findAll('userControls', { status: enums.CONTROL_STATUS.EFFECTIVE });
  const now = Date.now();
  for (let i = 0; i < rows.length; i++) {
    const c = rows[i];
    const expired = c.type === enums.CONTROL_TYPE.LIMIT_PUBLISH && c.end_time && c.end_time <= now;
    if (!expired) { continue; }
    try {
      await lib.patch('userControls', c.id, {
        status: enums.CONTROL_STATUS.EXPIRED,
        release_time: c.end_time,
        release_remark: c.release_remark || '限制期满自动解除'
      });
    } catch (e) {
      console.error('[cloud:admin] 管控过期回写失败', e && e.message);
    }
  }
}

async function listControls(ctx) {
  await ctx.needAdmin();
  const userId = String(ctx.event.userId || '');
  await sweepExpired();
  /* mock 返回全字段全状态数组（不分页），按 create_time 倒序 */
  return lib.findAll('userControls',
    userId ? { user_id: userId } : {},
    { field: 'create_time', dir: 'desc' });
}

/* ==================== 用户列表 ==================== */

async function listUsers(ctx) {
  await ctx.needAdmin();
  const query = ctx.event.query || {};
  const kw = String(query.keyword || '').trim();

  let rows = await lib.findAll('users', {});
  if (kw) {
    rows = rows.filter(function (u) {
      return String(u.nickName || '').indexOf(kw) > -1 ||
        String(u.phone || '').indexOf(kw) > -1;
    });
  }
  /* 与 mock 一致：create_time 升序（老用户在前） */
  rows = rows.slice().sort(function (a, b) {
    return (Number(a.create_time) || 0) - (Number(b.create_time) || 0);
  });

  const res = lib.paginate(rows, query.page, query.pageSize);
  /* 管理台要看完整手机号以便处置，safeUser 只删 password / _openid，与 mock 的 safe() 对齐 */
  res.list = res.list.map(lib.safeUser);
  return res;
}

/* ==================== 首个管理员播种（R8） ==================== */

async function seed(ctx) {
  const ev = ctx.event || {};

  let role = 'super_admin';
  if (ev.role !== undefined) {
    if (lib.ADMIN_ROLES.indexOf(ev.role) === -1) {
      throw biz(CODE.PARAM_INVALID, '角色不合法（仅支持 super_admin / property_admin）');
    }
    role = ev.role;
  }

  /* 已有管理员 → 只有管理员能再任命；没有 → 首个播种免鉴权（控制台手动触发） */
  const admins = await lib.findAll('users', { role: lib._.in(lib.ADMIN_ROLES) });
  let operator = null;
  if (admins.length) {
    operator = await ctx.needAdmin();
  }

  let target = null;
  if (ev.userId) { target = await lib.getOne('users', String(ev.userId)); }
  if (!target && ev.openid) {
    target = await lib.findOne('users', { _openid: String(ev.openid) });
  }
  if (!target) {
    throw biz(CODE.NOT_FOUND, '目标用户不存在（请先让其在小程序内登录建档）');
  }

  const row = await lib.patch('users', target.id, { role: role });
  await lib.audit(ctx, 'admin.seed', row, {
    role: role,
    bootstrap: operator ? 0 : 1
  });
  return lib.safeUser(row);
}

module.exports = lib.mount({
  'user.control': control,
  'user.releaseControl': releaseControl,
  'user.listControls': listControls,
  'user.listUsers': listUsers,
  'admin.seed': seed
});
