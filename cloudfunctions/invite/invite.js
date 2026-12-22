/**
 * invite 云函数 —— 邀请裂变（V2-plan.2 新增，dev-plan-v2 §3 P1/P2）
 *
 * 对外 8 个 action：
 *   管理端（admin-web「邀请码管理」「分享转化」panel，SERVER_ONLY_ACTIONS 白名单）：
 *     invite.gen        ['payload']   生成渠道码（仅 admin）
 *     invite.list       ['query']     邀请码列表（渠道码 + 用户码）
 *     invite.update     ['payload']   渠道码改名 / 停用
 *     invite.stats      ['query']     分享转化聚合（打开量 → 注册量，按页面/码分组）
 *   小程序端（「邀请有礼」页 + 分享归因链路，客户端 ROUTES）：
 *     invite.myCode     []            我的专属码（首次调用懒建）
 *     invite.shareCreate['payload']   分享前建行，返回 share_id（拼进分享路径）
 *     invite.shareView  ['id']        好友打开分享 → view+1 + 转发分享 +3（规则引擎）
 *     invite.resolve    ['inv']       新用户首开归因（邀请码 / 分享 id 落 referrals）
 *     invite.bind       []            注册完成后绑定归因 → 邀请人 +30（invite_success）
 *
 * ── 三集合与数据流 ─────────────────────────────────────
 *   invites   { id, type(channel/user), name, code, owner_user_id, open_count, reg_count, enabled }
 *   shares    { id, page, title, sharer_user_id, view_count, reg_count }   每次分享一条 share_id
 *   referrals { id, to_openid, via_type(invite/share), via_id, reg(0/1), reg_time }
 *
 *   渠道码链路：扫码 → resolve(inv=code) → open+1 + referrals 预落 → 注册 → bind
 *              → reg 置 1 + invites.reg_count+1 + 渠道码无自然人归属不发币
 *   用户码链路：同上，bind 时给 owner 发 invite_success +30（ref_id 幂等）
 *   分享链路：  shareCreate(分享者) → shareView(好友打开) +3 给分享者（每日 1 次）
 *              → 注册 → bind → shares.reg_count+1 + 分享者再发 invite_success +30
 *
 * ── 防刷与幂等 ─────────────────────────────────────────
 *   1. referrals 按 to_openid 唯一归因：resolve 重复调用只记一次（老用户扫码不重刷），
 *      但 open_count 每次命中都 +1（打开量是运营投放效果口径，按次计）。
 *   2. invite_success 的 ref_id='invite_<被邀请人 openid>'：同一个人被重复注册
 *      也只给邀请人发一次。
 *   3. share 规则 dailyLimit=1 由规则引擎卡全量（引擎按 openid+rule+东八区自然日
 *      计数），ref_id='share_<share_id>' 只对同一分享幂等 —— 跨分享的刷量交给引擎。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const LIMITS = lib.LIMITS;

/** 邀请码 / 名称长度上限（与 mock 侧同源） */
const CODE_LEN = 8;
const NAME_MAX = 20;

/** 邀请码字符集：去掉易混淆的 0/O/1/I/L */
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/* ==================== 工具 ==================== */

/** 生成 8 位邀请码（全表查重后落库；量级小可内存判重） */
async function genUniqueCode() {
  for (let i = 0; i < 5; i++) {
    let code = '';
    for (let j = 0; j < CODE_LEN; j++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    if (!(await lib.findOne('invites', { code: code }))) { return code; }
  }
  throw lib.biz(CODE.SYSTEM_ERROR, '邀请码生成冲突，请重试');
}

function decorate(r) {
  const o = Object.assign({}, r);
  o.rate = o.open_count
    ? Math.round((o.reg_count || 0) * 100 / o.open_count) : 0;
  return o;
}

/* ==================== 管理端 ==================== */

/** 生成渠道码（仅 admin）。payload: { name } */
async function gen(ctx) {
  const me = await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const name = String(p.name || '').trim();
  if (!name) { throw lib.biz(CODE.PARAM_INVALID, '请填写渠道名称'); }
  if (name.length > NAME_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '渠道名称不超过 ' + NAME_MAX + ' 字');
  }
  const code = await genUniqueCode();
  const row = await lib.add('invites', {
    type: 'channel',
    name: name,
    code: code,
    owner_user_id: '',
    open_count: 0,
    reg_count: 0,
    enabled: true
  }, { id: lib.genId('IV') });
  await lib.audit(ctx, 'invite.gen', row, { name: name });
  return decorate(row);
}

/** 邀请码列表。query: { type?(channel/user), page, pageSize }。needStaff：host 可看（投放效果属运营观察面） */
async function list(ctx) {
  await ctx.needStaff();
  const q = ctx.event.query || {};
  const where = {};
  if (q.type) { where.type = String(q.type); }
  const rows = await lib.findAll('invites', where, { field: 'create_time', dir: 'desc' }, 500);
  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(decorate);
  return res;
}

/** 渠道码改名 / 停用。payload: { id, name?, enabled? }（用户码不可改名不可停用） */
async function update(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const row = await lib.getOne('invites', p.id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '邀请码不存在'); }
  if (row.type === 'user') { throw lib.biz(CODE.STATE_INVALID, '用户专属码不可在此操作'); }

  const patch = {};
  if (p.name !== undefined) {
    const name = String(p.name || '').trim();
    if (!name) { throw lib.biz(CODE.PARAM_INVALID, '渠道名称不能为空'); }
    if (name.length > NAME_MAX) {
      throw lib.biz(CODE.PARAM_INVALID, '渠道名称不超过 ' + NAME_MAX + ' 字');
    }
    patch.name = name;
  }
  if (p.enabled !== undefined) { patch.enabled = !!p.enabled; }
  if (!Object.keys(patch).length) { throw lib.biz(CODE.PARAM_INVALID, '没有要修改的内容'); }

  const updated = await lib.patch('invites', row.id, patch);
  await lib.audit(ctx, 'invite.update', updated, patch);
  return decorate(updated);
}

/**
 * 分享转化聚合（admin-web「分享转化」panel）。
 * 返回 { invites:[渠道码行], shares:[{page,title,share_count,view_count,reg_count,rate}] }。
 * shares 按页面聚合：分享次数=该页面 share 行数，查看量=view_count 和，注册量=reg_count 和。
 */
async function stats(ctx) {
  await ctx.needStaff();
  const q = ctx.event.query || {};

  const invRows = await lib.findAll('invites', {}, { field: 'create_time', dir: 'desc' }, 500);
  const shareRows = await lib.findAll('shares', {}, null, 2000);

  const byPage = {};
  shareRows.forEach(function (s) {
    if (!byPage[s.page]) {
      byPage[s.page] = { page: s.page, title: s.title || '', share_count: 0, view_count: 0, reg_count: 0 };
    }
    const b = byPage[s.page];
    b.share_count += 1;
    b.view_count += Number(s.view_count) || 0;
    b.reg_count += Number(s.reg_count) || 0;
    if (!b.title && s.title) { b.title = s.title; }
  });
  const shares = Object.keys(byPage).map(function (k) {
    const b = byPage[k];
    b.rate = b.view_count ? Math.round(b.reg_count * 100 / b.view_count) : 0;
    return b;
  });

  return {
    invites: invRows.map(decorate),
    shares: shares,
    days: Number(q.days) || 0
  };
}

/* ==================== 小程序端 ==================== */

/** 我的专属码（首次调用懒建，一人一码）。返回 { id, code, name, open_count, reg_count } */
async function myCode(ctx) {
  const me = await ctx.needWritable();
  const exist = await lib.findOne('invites', { type: 'user', owner_user_id: me.id });
  if (exist) {
    return { id: exist.id, code: exist.code, name: exist.name,
      open_count: exist.open_count || 0, reg_count: exist.reg_count || 0 };
  }

  const code = await genUniqueCode();
  const row = await lib.add('invites', {
    type: 'user',
    name: (me.nickName || '邻居') + ' 的专属码',
    code: code,
    owner_user_id: me.id,
    open_count: 0,
    reg_count: 0,
    enabled: true
  }, { id: lib.genId('IV'), openid: ctx.openid });
  return { id: row.id, code: row.code, name: row.name,
    open_count: 0, reg_count: 0 };
}

/**
 * 分享前建行。payload: { page, title } → { share_id }。
 * 每次分享一条新行：分享次数=行数口径（原型「分享次数」列），同一 share_id
 * 被多个好友打开累计 view_count。
 */
async function shareCreate(ctx) {
  const me = await ctx.needWritable();
  const p = ctx.event.payload || {};
  const page = String(p.page || '').trim();
  if (!page) { throw lib.biz(CODE.PARAM_INVALID, '缺少分享页面路径'); }
  const title = String(p.title || '').trim().slice(0, LIMITS.TITLE_MAX);

  const row = await lib.add('shares', {
    page: page,
    title: title,
    sharer_user_id: me.id,
    view_count: 0,
    reg_count: 0
  }, { id: lib.genId('SH'), openid: ctx.openid });
  return { share_id: row.id };
}

/**
 * 好友打开分享落地页。参数：id（share_id）。
 * view_count+1；给分享者发「转发分享 +3」（好友实际打开才发，dailyLimit=1 引擎卡）。
 * 发放失败静默（lib.grant 契约）—— 打开统计与奖励解耦。
 */
async function shareView(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('shares', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '分享不存在或已失效'); }

  await lib.inc('shares', id, 'view_count', 1);
  const sharer = row.sharer_user_id ? await lib.getOne('users', row.sharer_user_id) : null;
  let rewarded = false;
  /* V2-plan.2 §2.3：share 币仅在好友打开（owner≠opener）时发放；自己回看计入 view 但不发币 */
  if (sharer && sharer._openid && sharer._openid !== ctx.openid) {
    const res = await lib.grant(sharer._openid, 'share', 'share_' + row.id);
    rewarded = !!(res && res.ok && res.data && res.data.granted);
  }
  return { view_count: (row.view_count || 0) + 1, rewarded: rewarded };
}

/**
 * 新用户首开归因。参数：inv（邀请码 或 share_id，分享路径与渠道码二维码共用该键）。
 * 幂等：同一 openid 只落一条 referrals；open_count 每次命中都 +1（投放效果按次计）。
 * 未注册用户也可调用（openid 来自 WXContext，无需 users 行）。
 */
async function resolve(ctx) {
  const inv = String(ctx.event.inv || '').trim();
  if (!inv) { throw lib.biz(CODE.PARAM_INVALID, '缺少邀请来源'); }

  const inviteRow = await lib.findOne('invites', { code: inv });
  const shareRow = inviteRow ? null : await lib.getOne('shares', inv);
  if (!inviteRow && !shareRow) {
    /* 码已停用/不存在不报错：归因失败不能挡住用户进入小程序 */
    return { attributed: false, reason: 'unknown' };
  }
  if (inviteRow && !inviteRow.enabled) { return { attributed: false, reason: 'disabled' }; }

  const viaType = inviteRow ? 'invite' : 'share';
  const viaId = inviteRow ? inviteRow.id : shareRow.id;

  /* 打开量按次计（先于幂等判定 —— 老用户重复扫码也是一次投放触达） */
  if (inviteRow) {
    await lib.inc('invites', inviteRow.id, 'open_count', 1);
  } else {
    await lib.inc('shares', shareRow.id, 'view_count', 1);
  }

  /* 幂等归因：一人只归因一次（后扫其他码不覆盖，先到先得） */
  const exist = await lib.findOne('referrals', { to_openid: ctx.openid });
  if (exist) { return { attributed: false, reason: 'dup' }; }

  await lib.add('referrals', {
    to_openid: ctx.openid || '',
    via_type: viaType,
    via_id: viaId,
    reg: 0,
    reg_time: 0
  }, { id: lib.genId('RF'), openid: ctx.openid });
  return { attributed: true, via_type: viaType };
}

/**
 * 注册完成后绑定归因（客户端 register 流程结束 / bindAfterRegister 调用）。
 * 链路：referrals.reg 0→1 → invites/shares.reg_count+1 → 给归属人发 invite_success +30。
 * 幂等：无归因行 / 已转化过都静默返回，绝不在注册链路上抛错。
 */
async function bind(ctx) {
  const me = await ctx.needWritable();
  const ref = await lib.findOne('referrals', { to_openid: ctx.openid });
  if (!ref || ref.reg) { return { bound: false }; }

  await lib.patch('referrals', ref.id, { reg: 1, reg_time: Date.now() });

  let rewardTo = null;
  if (ref.via_type === 'invite') {
    const inv = await lib.getOne('invites', ref.via_id);
    if (inv) {
      await lib.inc('invites', inv.id, 'reg_count', 1);
      /* 渠道码无自然人归属，只计数不发币；用户码给 owner 发 */
      rewardTo = inv.owner_user_id ? await lib.getOne('users', inv.owner_user_id) : null;
    }
  } else {
    const sh = await lib.getOne('shares', ref.via_id);
    if (sh) {
      await lib.inc('shares', sh.id, 'reg_count', 1);
      rewardTo = sh.sharer_user_id ? await lib.getOne('users', sh.sharer_user_id) : null;
    }
  }

  let rewarded = false;
  if (rewardTo && rewardTo._openid) {
    const res = await lib.grant(rewardTo._openid, 'invite_success', 'invite_' + ctx.openid);
    rewarded = !!(res && res.ok && res.data && res.data.granted);
  }
  await lib.audit(ctx, 'invite.bind', { id: ref.id, via_type: ref.via_type, via_id: ref.via_id }, {
    reg_user: me.id,
    rewarded: rewarded
  });
  return { bound: true, via_type: ref.via_type, rewarded: rewarded };
}

module.exports = lib.mount({
  'invite.gen': gen,
  'invite.list': list,
  'invite.update': update,
  'invite.stats': stats,
  'invite.myCode': myCode,
  'invite.shareCreate': shareCreate,
  'invite.shareView': shareView,
  'invite.resolve': resolve,
  'invite.bind': bind
});
