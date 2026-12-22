/**
 * user 云函数 —— 用户档案 / 宿主同步 / 免责 / 管控查询 / 信用
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.user 严格对应）：
 *   user.getById         { userId }
 *   user.listByIds       { ids }
 *   user.syncFromHost    { payload }
 *   user.update          { userId, patch }
 *   user.agreeDisclaimer { userId }
 *   user.checkControl    { userId }
 *   user.getCredit       { userId }
 *
 * ── 与 mock/user.js 的三处刻意差异 ─────────────────────────────
 * 1. 身份取 OPENID，不取 event.userId。
 *    mock 没有服务端身份，userId 就是「我是谁」；云函数里 event.userId 只表示
 *    「我要看谁」，「我是谁」一律由 ctx.needUser() 从 OPENID 反查。
 *    所以 update / agreeDisclaimer 走 needSelf()，而 getById / getCredit /
 *    checkControl 允许查他人 —— services/user.service.js profile() 会拿别人的
 *    userId 调这三个接口来渲染个人主页。
 *
 * 2. 他人档案脱敏 phone。
 *    mock 的 safe() 只删 password，phone 原样返回。全项目检索下来，展示别人
 *    手机号的地方一处都没有（goods-detail / want-detail / my 三处都读 phone_mask），
 *    留着 raw phone 只是把 PII 白送给抓包的人，所以非本人非管理员一律删掉。
 *    ⚠️ 这是 mock↔cloud 的已知结果差异，c3-7 的比对脚本需把 phone 列入白名单。
 *
 * 3. getById 查不到人时抛 NOT_FOUND，而不是 mock 的 ok(null)。
 *    ok(null) 会让 profile() 在 `user.credit_info = ...` 那行直接 TypeError，
 *    错误信息还指向不相干的文件。这里改成明确的业务码。
 */
const lib = require('./lib');
const enums = require('./enums');

const CODE = lib.CODE;
const biz = lib.biz;

/** 兜底小区：core/config.js 的 COMMUNITY.DEFAULT_ID（西安 · 太和广场），唯一事实源 */
const DEFAULT_COMMUNITY = lib.COMMUNITY.DEFAULT_ID;

/**
 * 输出给前端的用户行：在 lib.safeUser（删 password / _openid）基础上，
 * 对「非本人且非管理员」再删 phone，只留 phone_mask。
 */
function viewUser(row, me) {
  const u = lib.safeUser(row);
  if (!u) { return null; }
  const self = me && String(u.id) === String(me.id);
  if (!self && !lib.isAdmin(me)) {
    u.phone_mask = u.phone_mask || lib.maskPhone(u.phone || '');
    delete u.phone;
  }
  return u;
}

/**
 * 写操作的归属校验：只允许改自己（管理员例外，便于后台代客处理）。
 * 顺带过 needWritable()，被封禁的用户连改资料都不行 —— 与 dev-plan-v2 §2.3
 * 「权限服务端强制」一致，前端隐藏按钮不算数。
 */
async function needSelf(ctx, userId) {
  const me = await ctx.needWritable();
  if (userId && String(userId) !== String(me.id) && !lib.isAdmin(me)) {
    throw biz(CODE.NO_PERMISSION, '只能修改自己的资料');
  }
  return me;
}

/** 手机号在改绑前必须格式合法且全表唯一，规则与 login 云函数 loginByPhone 完全一致 */
async function assertPhoneFree(phone, selfId) {
  const owner = await lib.findOne('users', { phone: phone });
  if (owner && String(owner.id) !== String(selfId)) {
    throw biz(CODE.DUPLICATE, '该手机号已被其他微信账号绑定');
  }
}

async function getById(ctx) {
  const id = String(ctx.event.userId || '');
  if (!id) { throw biz(CODE.PARAM_INVALID, '缺少用户 ID'); }
  const me = await ctx.needUser();
  const row = await lib.getOne('users', id);
  if (!row) { throw biz(CODE.NOT_FOUND, '用户不存在'); }
  return viewUser(row, me);
}

/**
 * 批量取用户，返回 { id: user } 的 map，查不到的 id 直接不出现在 map 里。
 * 返回形态与 mock 一致 —— 调用方（帖子列表补昵称头像）按下标取值，改成数组会全线错位。
 */
async function listByIds(ctx) {
  const raw = ctx.event.ids;
  const ids = (Array.isArray(raw) ? raw : (raw ? [raw] : []))
    .map(function (x) { return String(x || ''); })
    .filter(function (x, i, arr) { return x && arr.indexOf(x) === i; });
  const map = {};
  if (!ids.length) { return map; }

  const me = await ctx.needUser();
  const rows = await Promise.all(ids.map(function (id) { return lib.getOne('users', id); }));
  rows.forEach(function (row, i) {
    if (row) { map[ids[i]] = viewUser(row, me); }
  });
  return map;
}

/**
 * 宿主集成模式：把宿主 App 传来的身份同步成本模块的档案。
 *
 * ⚠️ 宿主 query 是客户端 auth.parseHostQuery 解析后原样塞进 event 的，
 *    所以 payload 里每个字段都等同于「客户端可任意填写」。两条红线：
 *
 *    · role 一律忽略。mock 写的是 `payload.role || exist.role`，在云函数里照抄
 *      就是一个提权入口 —— 改一下 URL 参数就能把自己变成 super_admin。
 *      管理角色只能由 admin 云函数的 seed 流程授予（见 c3-6）。
 *    · user_id 只用于「首次建档时复用宿主的主键」，已建档则完全忽略。
 *      身份归属认 _openid，不认 payload。若该 id 已被别的微信占用则拒绝，
 *      否则任何人都能拿别人的宿主 id 接管别人的档案。
 *
 *    payload.user_id 会另存一份到 host_user_id，仅用于排查，不参与任何权限判定。
 */
async function syncFromHost(ctx) {
  const payload = ctx.event.payload || {};
  if (!ctx.openid) { throw biz(CODE.NOT_LOGIN, '未取到微信身份，请在微信内打开'); }

  const hostId = String(payload.user_id || '').trim();
  if (!hostId) { throw biz(CODE.PARAM_INVALID, '宿主未传入 user_id'); }

  const me = await ctx.loadUser();

  if (me) {
    const patch = { host_user_id: hostId };
    if (payload.nickName) { patch.nickName = payload.nickName; }
    if (payload.avatar !== undefined) { patch.avatar = payload.avatar || ''; }
    if (payload.community_id) { patch.community_id = payload.community_id; }
    const updated = await lib.patch('users', me.id, patch);
    return lib.safeUser(updated || me);
  }

  /* 首次建档：宿主主键空闲就复用它，保持宿主与模块的 id 连续；被占用则退回自增 id */
  const taken = await lib.getOne('users', hostId);
  if (taken) { throw biz(CODE.DUPLICATE, '该宿主账号已绑定其他微信'); }

  const phone = String(payload.phone || '').trim();
  if (phone && !lib.isPhone(phone)) { throw biz(CODE.PARAM_INVALID, '手机号格式不正确'); }
  if (phone) { await assertPhoneFree(phone, hostId); }

  const row = await lib.add('users', {
    user_id: hostId,
    host_user_id: hostId,
    nickName: payload.nickName || '邻里用户',
    avatar: payload.avatar || '',
    phone: phone,
    phone_mask: phone ? lib.maskPhone(phone) : '',
    community_id: payload.community_id || DEFAULT_COMMUNITY,
    role: 'user',
    agree_disclaimer: 0,
    agree_time: 0
  }, { id: hostId, openid: ctx.openid });

  return lib.safeUser(row);
}

/**
 * 改自己的资料。
 *
 * 禁改字段比 mock 更严：mock 只删 password / id / role，云端还要挡住
 * user_id（主键别名，改了会让所有历史数据失联）、agree_disclaimer / agree_time
 * （免责勾选必须走 agreeDisclaimer 留痕，否则客户端可以直接把自己标成已同意）、
 * coins（dev-plan-v2 §2.3：柚币只能由 coin 云函数记账）。
 * lib.strip() 已经挡掉 _id / id / _openid，这里补业务字段。
 */
async function update(ctx) {
  const me = await needSelf(ctx, ctx.event.userId);
  const patch = ctx.event.patch || {};

  const clean = lib.strip(patch, [
    'user_id', 'host_user_id', 'role', 'password',
    'agree_disclaimer', 'agree_time', 'coins'
  ]);

  if (clean.phone !== undefined) {
    const phone = String(clean.phone || '').trim();
    if (!lib.isPhone(phone)) { throw biz(CODE.PARAM_INVALID, '手机号格式不正确'); }
    await assertPhoneFree(phone, me.id);
    clean.phone = phone;
    clean.phone_mask = lib.maskPhone(phone);
  }
  if (clean.nickName !== undefined) {
    clean.nickName = String(clean.nickName || '').trim();
    if (!clean.nickName) { throw biz(CODE.PARAM_INVALID, '昵称不能为空'); }
    /* 昵称属「资料」，scene=1；命中或接口异常都拦截 */
    await lib.safeTextOrThrow(clean.nickName, ctx.openid, 1);
  }
  if (clean.community_id !== undefined) {
    clean.community_id = String(clean.community_id || '').trim();
  }

  const updated = await lib.patch('users', me.id, clean);
  return viewUser(updated, me);
}

async function agreeDisclaimer(ctx) {
  const me = await needSelf(ctx, ctx.event.userId);
  const updated = await lib.patch('users', me.id, {
    agree_disclaimer: 1,
    agree_time: Date.now()
  });
  await lib.audit(ctx, 'user.agreeDisclaimer', updated);
  return viewUser(updated, me);
}

/**
 * 管控状态查询。返回结构与 mock/user.js checkControl 逐字段一致（含 tip 三分支文案），
 * 页面直接绑 banned / limited / tip 渲染拦截条。
 *
 * 查他人时不脱敏 reason / control：个人主页模板本来就在展示处置原因，
 * 脱敏会造成 mock↔cloud 行为分裂，且 c3-7 的同种子数据比对会因这个差异失败。
 * 在本项目语境下「为什么被限制」对邻居公开属于透明度特性，不算泄漏。
 */
async function checkControl(ctx) {
  const id = String(ctx.event.userId || '');
  if (!id) { throw biz(CODE.PARAM_INVALID, '缺少用户 ID'); }
  await ctx.needUser();

  /* effectiveControls 顺带完成惰性过期回写，等价于 mock 的 refreshControls() */
  const rows = await lib.effectiveControls(id);

  let banned = false;
  let limited = false;
  let reason = '';
  let control = null;
  rows.forEach(function (c) {
    if (c.type === enums.CONTROL_TYPE.BAN) { banned = true; control = c; } else {
      limited = true;
      if (!control) { control = c; }
    }
    if (!reason) { reason = c.reason; }
  });

  return {
    banned: banned,
    limited: limited,
    blocked: banned || limited,
    reason: reason,
    control: control,
    tip: banned ? '您已被限制使用本模块，如有疑问请通过举报入口申诉。'
      : limited ? '您当前处于限制发布期，暂不能发布新内容。' : ''
  };
}

/**
 * 信用状态：评价均分 + 管控历史推导。
 *
 * 顺序必须是「先 effectiveControls 触发过期回写，再全量数 violation_count」，
 * 与 mock 的 refreshControls() → filter 同序；反过来会把刚过期的限制发布算成生效中，
 * 信用等级凭空降一档。
 */
async function getCredit(ctx) {
  const id = String(ctx.event.userId || '');
  if (!id) { throw biz(CODE.PARAM_INVALID, '缺少用户 ID'); }
  await ctx.needUser();

  await lib.effectiveControls(id);

  const evals = await lib.findAll('evaluates', {
    to_user_id: id,
    status: enums.AUDIT_STATUS.PASS
  });
  let sum = 0;
  evals.forEach(function (e) { sum += Number(e.score) || 0; });
  const avg = evals.length ? lib.round2(sum / evals.length) : 0;

  const controls = await lib.findAll('userControls', { user_id: id });
  const effective = controls.filter(function (c) {
    return c.status === enums.CONTROL_STATUS.EFFECTIVE;
  });
  const banned = effective.some(function (c) { return c.type === enums.CONTROL_TYPE.BAN; });

  let credit = enums.CREDIT.GOOD;
  if (banned || effective.length) { credit = enums.CREDIT.LIMITED; }
  /* 无评价不判违规：count=0 时 avg=0 会命中 avg<4，必须限定有评价才看均分
     （与 mock getCredit 同序同口径），否则新用户凭空挂「有违规记录」角标 */
  else if (controls.length || (evals.length && avg < 4)) { credit = enums.CREDIT.VIOLATION; }

  const goodCount = evals.filter(function (e) { return e.score >= 4; }).length;
  return {
    user_id: id,
    score: avg,
    count: evals.length,
    credit: credit,
    creditText: enums.CREDIT_TEXT[credit],
    violation_count: controls.length,
    good_rate: evals.length ? lib.round2(goodCount / evals.length * 100) : 0
  };
}

module.exports = lib.mount({
  'user.getById': getById,
  'user.listByIds': listByIds,
  'user.syncFromHost': syncFromHost,
  'user.update': update,
  'user.agreeDisclaimer': agreeDisclaimer,
  'user.checkControl': checkControl,
  'user.getCredit': getCredit
});
