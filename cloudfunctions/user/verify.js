/**
 * user 云函数 —— 实名认证（P7 dev-plan-v2 §3：前期自动审核，人脸核验插件位预留）
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.user 严格对应）：
 *   user.submitVerify  { payload }        提交认证（前期自动审核：格式校验通过即实名）
 *   user.listVerify    { query }          审核队列（管理端，唯一带证件号原文的出口）
 *   user.auditVerify   { payload }        审核通过 / 驳回（needAdmin，存量待审核兜底）
 *
 * 状态机（users.verify_status，与 core/config.js VERIFY_STATUS 同源）：
 *   0 未提交（新注册基线）→ 2 通过（verified=1 + role='owner' + 柚币奖励）
 *                             （1 待审核仅存量数据；3 驳回需改后重新提交，格式通过即再过）
 *
 * ⚠️ 与 P2 存量语义兼容：verified 字段缺省（老种子用户）视为已实名，
 *    提交侧用「verified 非 0 或 verify_status=2」判定不可重复提交。
 * ⚠️ role='owner' 仅为身份标签（profile 徽章 / 原型「实名认证业主」），
 *    权限判据仍是 verified，guard 零改动（dev-plan-v2 R7）。
 * ⚠️ 柚币奖励经 lib.reward 转 coin 云函数（唯一记账出口），
 *    ref_id='verify_'+user_id 幂等；奖励值读 configs 的 coin_verify_reward，缺省 20。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;
const ENUMS = lib.ENUMS;

/**
 * 二代身份证号强校验（与 mock/user.js isIdCard 同规则）：18 位（末位 X/x）
 * + 出生日期合法性（含闰年，不晚于今天）+ 校验位 ISO 7064 MOD 11-2。
 */
function isIdCard(v) {
  const s = String(v || '').trim().toUpperCase();
  if (!/^\d{17}[\dX]$/.test(s)) return false;
  const y = Number(s.substr(6, 4));
  const m = Number(s.substr(10, 2));
  const d = Number(s.substr(12, 2));
  if (m < 1 || m > 12) return false;
  const lastDay = new Date(y, m, 0).getDate();
  if (d < 1 || d > lastDay) return false;
  if (new Date(y, m - 1, d).getTime() > Date.now()) return false;
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const CHECK = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * W[i];
  return CHECK[sum % 11] === s[17];
}

/** 已实名判定：verified 非 0（缺省=存量已实名）或 verify_status 已通过 */
function isVerifiedU(u) {
  return (u.verified !== 0 && u.verified !== '0') ||
    Number(u.verify_status) === ENUMS.VERIFY_STATUS.PASSED;
}

/**
 * 提交实名认证。payload: { real_name, id_card, building_room }。
 * 一期未接人脸核验插件，face_checked 固定写 0（字段预留，R9 二期接插件位）。
 * 前期自动审核：格式校验（含身份证强校验）通过即实名通过，不人工审核；
 * 身份一律取 OPENID（ctx.needWritable 顺带完成封禁校验）。
 * 奖励经 lib.grant 规则引擎（once 一次性 + ref_id='verify_'+user_id 幂等）。
 */
async function submitVerify(ctx) {
  const me = await ctx.needWritable();
  const p = ctx.event.payload || {};
  const realName = String(p.real_name || '').trim();
  const idCard = String(p.id_card || '').trim().toUpperCase();
  const room = String(p.building_room || '').trim();

  if (!realName) { throw biz(CODE.PARAM_INVALID, '请填写真实姓名'); }
  if (realName.length > lib.LIMITS.REAL_NAME_MAX) {
    throw biz(CODE.PARAM_INVALID, '姓名不超过 ' + lib.LIMITS.REAL_NAME_MAX + ' 个字');
  }
  if (!isIdCard(idCard)) { throw biz(CODE.PARAM_INVALID, '身份证号格式不正确'); }
  if (room.length > lib.LIMITS.BUILDING_MAX) {
    throw biz(CODE.PARAM_INVALID, '房号不超过 ' + lib.LIMITS.BUILDING_MAX + ' 个字');
  }
  if (isVerifiedU(me)) { throw biz(CODE.STATE_INVALID, '已通过实名认证，无需重复提交'); }
  if (Number(me.verify_status) === ENUMS.VERIFY_STATUS.PENDING) {
    throw biz(CODE.STATE_INVALID, '认证审核中，请耐心等待');
  }

  /* 前期自动审核——格式校验通过即实名（不人工审核）。
     role 仅普通用户提为 owner（host/admin 保留原身份，P9 语义）；verified=1 是实名判据。 */
  const nextRole = (me.role === lib.HOST_ROLE || lib.isAdmin(me))
    ? me.role
    : 'owner';
  const updated = await lib.patch('users', me.id, {
    verify_status: ENUMS.VERIFY_STATUS.PASSED,
    verified: 1,
    role: nextRole,
    real_name: realName,
    id_card: idCard,
    id_card_mask: lib.maskIdCard(idCard),
    building_room: room,
    face_checked: 0,
    verify_remark: '',
    verify_time: Date.now(),
    verify_submit_time: Date.now()
  });
  /* +20 走规则引擎（verify，once 一次性 + ref_id 幂等，重复提交只发一次）；
     记账失败不影响实名结果。 */
  const coinRes = await lib.grant(me._openid, 'verify', 'verify_' + me.id);
  const g = coinRes && coinRes.ok ? coinRes.data : null;
  const rewarded = !!(g && g.granted);
  await lib.audit(ctx, 'user.submitVerify', me.id, {
    real_name: realName,
    rewarded: rewarded,
    delta: g ? g.delta : 0
  });
  const out = lib.safeUser(updated || me);
  out.rewarded = rewarded;
  return out;
}

/**
 * 实名审核队列（管理端）。query: { status(默认 PENDING), page, pageSize }。
 * 唯一带证件号原文的出口：人工审核需要核对证件信息。
 */
async function listVerify(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const status = q.status === undefined
    ? ENUMS.VERIFY_STATUS.PENDING : Number(q.status);

  const rows = await lib.findAll('users', { verify_status: status });
  rows.sort(function (a, b) {
    return (b.verify_submit_time || b.update_time || 0) - (a.verify_submit_time || a.update_time || 0);
  });
  const res = lib.paginate(rows, q.page || 1, q.pageSize || lib.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (u) {
    return {
      user_id: u.id,
      nickName: u.nickName || '',
      avatar: u.avatar || '',
      phone_mask: u.phone_mask || '',
      community_id: u.community_id || '',
      real_name: u.real_name || '',
      id_card: u.id_card || '',
      building_room: u.building_room || '',
      face_checked: Number(u.face_checked) || 0,
      verify_status: Number(u.verify_status) || 0,
      verify_remark: u.verify_remark || '',
      submit_time: u.verify_submit_time || u.update_time || 0
    };
  });
  return res;
}

/**
 * 人工处置存量待审实名申请（管理端）。payload: { user_id, pass, remark }。
 * ⚠️ submitVerify 已改为自动审核（校验位强校验通过即 verify_status=2），本函数不再处于
 *    提交链路的前置位置，只用于处置历史/后台录入的 verify_status=1 行；常态队列为空。
 * 通过：verify_status=2 + verified=1 + role 提为 'owner' + 柚币经 lib.grant
 *       转 coin 云函数（ref_id='verify_'+user_id 幂等 —— submitVerify 已发过则
 *       rewarded=false 不重发）。
 *       P9 起目标若是主理人 / 管理员则保留原 role（实名不覆盖任命身份）。
 * 驳回：verify_status=3 + verify_remark 必填（用户可见驳回原因，修正后重提即自动通过）。
 */
async function auditVerify(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const target = await lib.getOne('users', p.user_id);
  if (!target) { throw biz(CODE.NOT_FOUND, '用户不存在'); }
  if (Number(target.verify_status) !== ENUMS.VERIFY_STATUS.PENDING) {
    throw biz(CODE.STATE_INVALID, '该用户没有待审核的实名申请');
  }
  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) { throw biz(CODE.PARAM_INVALID, '请填写驳回原因'); }
  if (remark.length > lib.LIMITS.VERIFY_REMARK_MAX) {
    throw biz(CODE.PARAM_INVALID, '驳回原因不超过 ' + lib.LIMITS.VERIFY_REMARK_MAX + ' 字');
  }

  if (pass) {
    /* P9：role 仅在目标无更高身份时才提为 owner —— 主理人（host）与管理员
       实名通过保留原 role，避免实名覆盖任命/管理身份；verified=1 才是实名判据 */
    const nextRole = (target.role === lib.HOST_ROLE || lib.isAdmin(target))
      ? target.role
      : 'owner';
    const updated = await lib.patch('users', target.id, {
      verify_status: ENUMS.VERIFY_STATUS.PASSED,
      verified: 1,
      role: nextRole,
      verify_remark: '',
      verify_time: Date.now()
    });
    /* V2-plan.2 D6：+20 走规则引擎（verify，once 一次性），数值读 coin_rules
       （后台可配）。grant 按 ref_id 幂等 + once 双保险：重复调用只发一次；
       记账失败不影响审核结果。 */
    const coinRes = await lib.grant(target._openid, 'verify', 'verify_' + target.id);
    const g = coinRes && coinRes.ok ? coinRes.data : null;
    const rewarded = !!(g && g.granted);
    await lib.audit(ctx, 'user.auditVerify', target.id, {
      pass: true,
      rewarded: rewarded,
      delta: g ? g.delta : 0
    });
    const out = lib.safeUser(updated || target);
    out.rewarded = rewarded;
    return out;
  }

  const rejected = await lib.patch('users', target.id, {
    verify_status: ENUMS.VERIFY_STATUS.REJECTED,
    verify_remark: remark
  });
  await lib.audit(ctx, 'user.auditVerify', target.id, { pass: false, remark: remark });
  return lib.safeUser(rejected || target);
}

module.exports = lib.mount({
  'user.submitVerify': submitVerify,
  'user.listVerify': listVerify,
  'user.auditVerify': auditVerify
});
