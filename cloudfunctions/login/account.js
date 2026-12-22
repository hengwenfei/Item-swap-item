/**
 * login 云函数 —— 短信验证码登录建档 / 微信一键取号登录 / 账号密码登录
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.user 严格对应）：
 *   user.sendSmsCode      { phone }                 下发短信验证码（腾讯云 SMS）
 *   user.loginByWechat    { payload:{ code } }      微信一键取号 → 真实手机号建档
 *   user.loginByPhone     { payload:{ phone, code } }
 *   user.loginByPassword  { account, password }
 *   user.touch            {}          每日活跃 touch（V2-plan.2 D6，冷启动调用）
 *
 * ── 与 mock/user.js 的身份模型差异（刻意的，不是漏改）──────────
 * mock 模式没有服务端身份，「手机号」就是账号：谁的手机号对得上就登进谁的号。
 * 云函数能拿到可信的 OPENID，所以这里改成 **OPENID 才是身份**，手机号只是资料：
 *
 *   · loginByPhone / loginByWechat：按 OPENID 找档案。找到就更新资料；没找到才建档。
 *     手机号已被别的 OPENID 占用时**接管改绑**（bindOpenid）而不是拒绝 ——
 *     两条登录路径的号码都有可信证明（微信服务端解密 / 短信验证码核对），
 *     归属成立就该放行，典型场景是换设备/换微信号/工具与真机 OPENID 不同。
 *     没有归属证明的改号入口（user/profile.js）仍保持严格拒绝。
 *   · loginByPassword：密码哈希校验通过即视为认证成立，随后把该档案的 _openid
 *     改绑到当前微信（等价于「在别处登录」，原设备下次调用会因 OPENID 不匹配
 *     而需要重新登录）。这是唯一允许改写身份归属的地方，走 lib.bindOpenid()。
 *
 * ── 手机号有两种可信来源，但建档只有一份实现 ─────────────────
 *   · loginByWechat：payload.code 来自 <button open-type="getPhoneNumber">，
 *     由微信服务端解密出真实号码，用户伪造不了，也不需要短信。
 *   · loginByPhone：号码是用户自己填的，必须靠短信验证码证明「持有该号码」。
 *     code 交给 sms.verifyCode() 在服务端核对，客户端不再自证（历史版本曾是
 *     客户端固定值 123456，那不构成任何证明）。
 * 两条路都收敛到 upsertByPhone()，字段与占用判定完全一致。
 */
const lib = require('./lib');
const crypto = require('./crypto');
const sms = require('./sms');
const ticket = require('./ticket');

const CODE = lib.CODE;
const biz = lib.biz;

/** 与 mock/seed.js 保持一致的默认值（core/config.js 的 COMMUNITY.DEFAULT_ID） */
const DEFAULT_COMMUNITY = lib.COMMUNITY.DEFAULT_ID;
const DEFAULT_PASSWORD = '123456';
const ID_PREFIX = 'U';

/** 手机号是否被「另一条」用户档案占用（users 全表按 phone 查，量级小可直接 findOne） */
async function findPhoneOwner(phone) {
  if (!phone) { return null; }
  return lib.findOne('users', { phone: phone });
}

/**
 * 下发短信验证码。只做手机号格式校验与限频，不碰 users 表 ——
 * 建档发生在用户填完验证码提交 loginByPhone 时。
 * 未配腾讯云凭证时 sms 内部降级为固定码（见 sms.js 文件头），
 * 返回体里的 mock=true 让前端能把「降级」如实告知用户，不假装发出去了。
 */
async function sendSmsCode(ctx) {
  const phone = String(ctx.event.phone || '').trim();
  if (!lib.isPhone(phone)) { throw biz(CODE.PARAM_INVALID, '手机号格式不正确'); }
  return sms.sendCode({
    phone: phone,
    scene: 'login',
    ip: ctx.ip,
    openid: ctx.openid
  });
}

/**
 * 手机号 + 验证码登录：已建档则更新资料，未建档则注册。
 * 返回 { user, isNew }，与 mock 同形 —— services/user.service.js afterLogin 直接吃。
 */
async function loginByPhone(ctx) {
  const payload = ctx.event.payload || {};
  if (!ctx.openid) { throw biz(CODE.NOT_LOGIN, '未取到微信身份，请在微信内打开'); }

  const phone = String(payload.phone || '').trim();
  if (!lib.isPhone(phone)) { throw biz(CODE.PARAM_INVALID, '手机号格式不正确'); }

  /* 先核对验证码再碰 users：验证不通过时不产生任何档案写入。
     verifyCode 失败一律抛 biz，由 createApp 转成标准错误包。 */
  await sms.verifyCode(phone, payload.code);
  return upsertByPhone(ctx, phone, payload);
}

/**
 * 微信一键取号登录。payload.code 来自 <button open-type="getPhoneNumber">，
 * 由微信服务端解密出真实手机号 —— 号码可信，不发短信、不让用户手输。
 * ⚠️ 部署前需在 login/config.json 声明 phonenumber.getPhoneNumber 权限，
 *    且小程序主体必须是已认证的企业/组织（个人主体调不通这个接口）。
 */
async function loginByWechat(ctx) {
  const payload = ctx.event.payload || {};
  if (!ctx.openid) { throw biz(CODE.NOT_LOGIN, '未取到微信身份，请在微信内打开'); }

  const code = String(payload.code || '').trim();
  if (!code) { throw biz(CODE.PARAM_INVALID, '未取到微信手机号授权凭证，请重新点击授权'); }

  let phone = '';
  try {
    const res = await lib.cloud.openapi.phonenumber.getPhoneNumber({ code: code });
    const info = (res && res.phoneInfo) || {};
    /* purePhoneNumber 是不带区号的 11 位；phoneNumber 可能带 +86，兜底剥掉 */
    phone = String(info.purePhoneNumber || info.phoneNumber || '').replace(/^\+?86/, '');
  } catch (e) {
    /* 用户拒绝授权、code 过期（5 分钟有效且只能用一次）都会落到这里。
       一律给「改用验证码登录」的出路，不要把用户堵死在授权失败上。 */
    console.error('[cloud:login] getPhoneNumber 失败', e && e.message);
    throw biz(CODE.PARAM_INVALID, '微信手机号授权失败，请重试或改用验证码登录');
  }
  if (!lib.isPhone(phone)) { throw biz(CODE.PARAM_INVALID, '未取到有效手机号，请改用验证码登录'); }

  const res = await upsertByPhone(ctx, phone, payload);

  /* 一键取号自动实名：手机号经微信服务端核验（可信度高于短信验证码），
     实名资料以「微信昵称 + 手机号」落档，用户不再手填姓名/证件号。
     仅这一条登录路径自动实名：loginByPhone（短信）仍走 P7 手动提交，
     保留 submitVerify 入口给验证码登录的存量用户。
     字段与 user.submitVerify 的通过态对齐（verify_status=2 / verified=1），
     但不写 id_card（无证件号不伪造）、不发柚币奖励（奖励只属于手动提交）；
     role 提为 owner（与手动实名同款规则：host/admin 保留原身份）。 */
  const u = res && res.user;
  const notVerified = u && (u.verified === 0 || u.verified === '0') &&
    Number(u.verify_status) !== lib.ENUMS.VERIFY_STATUS.PASSED;
  if (u && notVerified) {
    const nextRole = (lib.isAdmin(u) || u.role === lib.HOST_ROLE) ? u.role : 'owner';
    const patch = {
      verify_status: lib.ENUMS.VERIFY_STATUS.PASSED,
      verified: 1,
      role: nextRole,
      real_name: u.nickName || '',
      verify_remark: '微信一键登录自动实名（微信昵称 + 微信侧核验手机号）',
      verify_time: Date.now(),
      verify_submit_time: Date.now()
    };
    const updated = await lib.patch('users', u.id, patch);
    console.log('[cloud:login] 一键取号自动实名', u.id, 'isNew=' + res.isNew);
    return { user: lib.safeUser((await lib.getOne('users', u.id)) || updated || u), isNew: res.isNew };
  }
  return res;
}

/**
 * 按 OPENID 建档或更新资料 —— loginByPhone 与 loginByWechat 的公共落地段。
 * 两种登录方式的号码可信来源不同，但「OPENID 才是身份」这条规则和建档字段
 * 完全一致，所以只留一份实现，避免两侧字段漂移。
 */
async function upsertByPhone(ctx, phone, payload) {
  const owner = await findPhoneOwner(phone);
  const me = await ctx.loadUser();

  /* 走到这里的手机号都已通过可信证明（微信服务端解密 / 短信验证码），
     号码归属成立。命中「被别的 OPENID 占用」的档案时不再拒绝，而是直接
     接管：把旧档案改绑到当前微信（bindOpenid），数据全保留。
     典型场景是换设备 / 换微信号 / 开发者工具与真机 OPENID 不同。
     原 OPENID 下次微信登录会因 loadUser 落空而按新手机号重新建档。
     ⚠️ 资料页改手机号（user/profile.js）没有归属证明，那边仍保持严格拒绝。 */
  if (me) {
    if (owner && owner.id !== me.id) {
      await lib.bindOpenid(owner.id, ctx.openid);
      console.warn('[cloud:login] 手机号 ' + lib.maskPhone(phone) +
        ' 原绑定档案 ' + owner.id + ' 已被当前微信（凭验证码/取号证明）接管改绑');
    }
    const patch = { phone: phone, phone_mask: lib.maskPhone(phone) };
    if (payload.nickName) { patch.nickName = payload.nickName; }
    if (payload.avatar) { patch.avatar = payload.avatar; }
    if (payload.community_id) { patch.community_id = payload.community_id; }
    const updated = await lib.patch('users', me.id, patch);
    /* V2-plan.2 D6：显式登录当天计入活跃（touch 幂等，冷启动再触发也只发一次
       daily_login）；touch 可能发放奖励，返回前重读保证 coins 为最新值 */
    await lib.touch(ctx.openid);
    const fresh = (await lib.getOne('users', me.id)) || updated || me;
    return { user: lib.safeUser(fresh), isNew: false };
  }

  if (owner) {
    /* 当前微信名下没有档案，但手机号已有归属 → 接管旧档案，不重复建档 */
    await lib.bindOpenid(owner.id, ctx.openid);
    console.warn('[cloud:login] 手机号 ' + lib.maskPhone(phone) +
      ' 命中存量档案 ' + owner.id + '，已改绑到当前微信');
    await lib.touch(ctx.openid);
    const fresh = (await lib.getOne('users', owner.id)) || owner;
    return { user: lib.safeUser(fresh), isNew: false };
  }

  const id = lib.genId(ID_PREFIX);
  const row = await lib.add('users', {
    user_id: id,
    nickName: payload.nickName || ('邻居' + phone.substr(7)),
    avatar: payload.avatar || '',
    phone: phone,
    phone_mask: lib.maskPhone(phone),
    password: crypto.hashPassword(payload.password || DEFAULT_PASSWORD),
    community_id: payload.community_id || DEFAULT_COMMUNITY,
    role: 'user',
    agree_disclaimer: 0,
    agree_time: 0,
    // P2：新注册即 base（PRD：base 不可发布），verified=0 待实名，小区由注册第 3 步 bindComms 写入
    verified: 0,
    comms: []
  }, { id: id, openid: ctx.openid });

  /* V2-plan.2 D6：注册当天即计入活跃，activeDates 连续段从注册日起算 */
  await lib.touch(ctx.openid);
  return { user: lib.safeUser((await lib.getOne('users', id)) || row), isNew: true };
}

/**
 * 账号（手机号或昵称）+ 密码登录。
 * 云数据库的 where 不支持 or 谓词函数，两个字段各查一次；昵称不唯一，命中多条取第一条。
 */
async function loginByPassword(ctx) {
  const key = String(ctx.event.account || '').trim();
  if (!key) { throw biz(CODE.PARAM_INVALID, '请输入手机号或昵称'); }
  if (!ctx.openid) { throw biz(CODE.NOT_LOGIN, '未取到微信身份，请在微信内打开'); }

  const u = (await lib.findOne('users', { phone: key })) ||
    (await lib.findOne('users', { nickName: key }));
  if (!u) { throw biz(CODE.NOT_FOUND, '账号不存在'); }
  if (!crypto.verifyPassword(String(ctx.event.password || ''), u.password)) {
    throw biz(CODE.PARAM_INVALID, '密码错误');
  }

  /* 认证成立 → 改绑到当前微信，否则后续每个请求的 ctx.loadUser() 都认不出这个人 */
  const bound = u._openid === ctx.openid ? u : await lib.bindOpenid(u.id, ctx.openid);
  /* V2-plan.2 D6：显式登录当天计入活跃；touch 幂等，重读保证 coins 最新 */
  await lib.touch(ctx.openid);
  return { user: lib.safeUser((await lib.getOne('users', u.id)) || bound || u), isNew: false };
}

/**
 * admin-web 账密登录（服务端专用 action，客户端 ROUTES 无对应）：
 * 账号（手机号/昵称）+ 密码 → 校验管理员/主理人角色 → 云端签发自定义登录 ticket。
 * 与小程序端 loginByPassword 的关键差异：
 *   · web 端没有微信身份可改绑，**不动 _openid** —— 只验证、只出票；
 *   · uid 签的就是该账号当前的 _openid（buildCtx 对 web 调用按
 *     TCB_CUSTOM_USER_ID 反查 users._openid 认人），账号从未在微信端登录过
 *     （_openid 为空）的签了也是废票，直接报清楚；
 *   · 防爆破：连续错 5 次锁 15 分钟（admin_fail_count / admin_lock_until
 *     记在 users 行上，云函数实例无状态，靠库里的计数跨请求生效），
 *     登录成功即清零。错误文案只说「账号或密码错误」，不区分账号是否存在。
 */
const ADMIN_ROLES = ['super_admin', 'property_admin', 'host'];
const ADMIN_FAIL_MAX = 5;
const ADMIN_LOCK_MS = 15 * 60 * 1000;

async function adminLogin(ctx) {
  const account = String(ctx.event.account || '').trim();
  const password = String(ctx.event.password || '');
  if (!account || !password) { throw biz(CODE.PARAM_INVALID, '请输入账号和密码'); }

  const u = (await lib.findOne('users', { phone: account })) ||
    (await lib.findOne('users', { nickName: account }));
  /* 不暴露「账号不存在」：与「密码错误」合并成同一句，防账号枚举 */
  if (!u || ADMIN_ROLES.indexOf(u.role) === -1 ||
    !crypto.verifyPassword(password, u.password)) {
    if (u) {
      const fails = (Number(u.admin_fail_count) || 0) + 1;
      const patch = { admin_fail_count: fails };
      if (fails >= ADMIN_FAIL_MAX) {
        patch.admin_lock_until = Date.now() + ADMIN_LOCK_MS;
        patch.admin_fail_count = 0;
      }
      await lib.patch('users', u.id, patch);
    }
    throw biz(CODE.PARAM_INVALID, '账号或密码错误');
  }

  if (u.admin_lock_until && u.admin_lock_until > Date.now()) {
    const waitMin = Math.ceil((u.admin_lock_until - Date.now()) / 60000);
    throw biz(CODE.LIMIT_EXCEED, '失败次数过多，请 ' + waitMin + ' 分钟后再试');
  }
  if (u.admin_fail_count || u.admin_lock_until) {
    await lib.patch('users', u.id, { admin_fail_count: 0, admin_lock_until: 0 });
  }
  if (!u._openid) {
    throw biz(CODE.STATE_INVALID,
      '该账号从未在小程序端登录过（缺少微信身份），请先用此手机号在小程序登录一次');
  }

  const tk = ticket.signTicket(u._openid);
  console.log('[cloud:login] admin-web 账密登录成功', u.id, 'role=' + u.role);
  return { ticket: tk, user: lib.safeUser(u) };
}

/**
 * 每日活跃 touch（V2-plan.2 D6「每日首次进入」口径）。
 * 客户端冷启动（已登录态，launch/app onShow）经本 action 触发，内部转 coin.touch：
 * 维护 users.activeDates[]（保留最近 35 天）→ 当天首次发 daily_login +2，
 * 连续满 7 天发 active7 +20（数值均在 coin_rules 后台可配）。
 * touch 静默失败不影响本 action —— 签到奖励永远不该把用户挡在门外。
 */
async function touch(ctx) {
  const me = await ctx.needUser();
  const res = await lib.touch(ctx.openid);
  const data = res && res.ok ? res.data : null;
  const fresh = (await lib.getOne('users', me.id)) || me;
  return {
    user: lib.safeUser(fresh),
    date: data ? data.date : '',
    streak: data ? data.streak : 0
  };
}

module.exports = lib.mount({
  'user.sendSmsCode': sendSmsCode,
  'user.loginByWechat': loginByWechat,
  'user.loginByPhone': loginByPhone,
  'user.loginByPassword': loginByPassword,
  'user.touch': touch,
  'admin.login': adminLogin
});
