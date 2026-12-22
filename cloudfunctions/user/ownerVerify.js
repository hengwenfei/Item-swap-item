/**
 * user 云函数 —— 业主认证（v3 新增）
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.user 严格对应）：
 *   user.submitOwnerVerify { payload }   上传物业缴费单，OCR 识别后自动匹配小区
 *   user.listOwnerVerify   { query }     审核队列（管理端，仅待人工审核的申请）
 *   user.auditOwnerVerify  { payload }   人工通过 / 驳回（needAdmin）
 *
 * 状态机（users.owner_status，数值与 VERIFY_STATUS 同源）：
 *   0 未提交 → 1 待人工审核（OCR 未匹配 / 识别失败）→ 2 通过（owner_verified=1）→ 3 驳回
 *
 * ⚠️ 与实名认证（verify.js）是两个独立概念：
 *   实名 = verified（身份真实，微信登录自动落档）；
 *   业主 = owner_verified（该小区业主身份，需缴费单证明）。
 *   role/verified 不再参与「业主」角标，前端只认 owner_verified。
 * ⚠️ OCR 走微信云调用 `cloud.openapi.ocr.printedText`（需 user/config.json 声明
 *   openapi 权限，且小程序主体需具备该接口权限）。识别或权限失败一律不阻断提交，
 *   降级为人工审核，避免因外部能力不可用导致用户无法认证。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;
const cloud = lib.cloud;
const STATUS = lib.ENUMS.VERIFY_STATUS;

/** 文本归一化：去掉空白与常见标点，便于小区名 / 房号包含匹配 */
function norm(v) {
  return String(v || '')
    .replace(/\s+/g, '')
    .replace(/[（）()【】\[\]·:：,，。./\\-]/g, '');
}

/** 房号只保留数字与字母，便于「3-2-501」与「3栋2单元501」互相匹配 */
function roomKey(v) {
  return String(v || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

/**
 * 缴费单文字识别。返回识别全文；任何失败返回空串（调用方据此转人工）。
 * 临时链接只用于本次调用，不回写数据库。
 */
async function ocrText(fileId) {
  try {
    if (!cloud.openapi || !cloud.openapi.ocr || !cloud.openapi.ocr.printedText) {
      console.warn('[cloud] 未开通 OCR openapi，业主认证转人工');
      return '';
    }
    const tmp = await cloud.getTempFileURL({ fileList: [fileId] });
    const first = (tmp && tmp.fileList && tmp.fileList[0]) || {};
    if (!first.tempFileURL) { return ''; }
    const res = await cloud.openapi.ocr.printedText({ type: 'photo', imgUrl: first.tempFileURL });
    const items = (res && (res.items || (res.result && res.result.items))) || [];
    return items.map(function (it) { return (it && it.text) || ''; }).join('\n');
  } catch (e) {
    console.error('[cloud] 缴费单 OCR 失败', e && e.message);
    return '';
  }
}

/**
 * 票据文字 ↔ 所选小区 匹配：
 *   1) 小区名（或去掉通用后缀的核心名，长度≥3）出现在票据文字里；
 *   2) 填了房号时，房号的紧凑串（如 3-2-501 → 32501）也要出现在文字里。
 * 两条同时满足才算自动通过，宁可转人工也不误判。
 */
function matchBill(text, commName, room) {
  const t = norm(text);
  if (!t) { return false; }
  const name = norm(commName);
  if (!name) { return false; }
  const core = norm(String(commName || '').replace(/(小区|花园|公寓|家园|苑|府|城|小区)/g, ''));
  const nameHit = t.indexOf(name) > -1 || (core.length >= 3 && t.indexOf(core) > -1);
  if (!nameHit) { return false; }
  const rk = roomKey(room);
  if (rk && t.toUpperCase().indexOf(rk) === -1) { return false; }
  return true;
}

/**
 * 提交业主认证。payload: { bill, community_id, building_room }。
 * bill 为 image-uploader 产出的图片地址（cloud 模式是云存储 fileID）。
 */
async function submitOwnerVerify(ctx) {
  const me = await ctx.needWritable();
  const p = ctx.event.payload || {};
  const bill = String(p.bill || '').trim();
  const docTypes = (Array.isArray(p.doc_types) ? p.doc_types : [])
    .map(function (s) { return String(s).slice(0, 20); }).filter(Boolean).slice(0, 4);
  const cid = String(p.community_id || me.community_id || '').trim();
  const room = String(p.building_room || me.building_room || '').trim();

  if (!bill) { throw biz(CODE.PARAM_INVALID, '请上传物业缴费单照片'); }
  if (!docTypes.length) { throw biz(CODE.PARAM_INVALID, '请选择凭证类型（至少 1 项）'); }
  if (bill.length > 1000) { throw biz(CODE.PARAM_INVALID, '缴费单图片地址异常，请重新上传'); }
  if (!cid) { throw biz(CODE.PARAM_INVALID, '请先选择需要认证的小区'); }
  if (room.length > lib.LIMITS.BUILDING_MAX) {
    throw biz(CODE.PARAM_INVALID, '房号不超过 ' + lib.LIMITS.BUILDING_MAX + ' 个字');
  }
  if (Number(me.owner_status) === STATUS.PENDING) {
    throw biz(CODE.STATE_INVALID, '业主认证审核中，请耐心等待');
  }
  /* V4 按小区隔离：仅「当前申请的这家小区」已认证才拦；
     在其他小区认证过的业主，换小区后需重新认证（走同一流程）。 */
  if (lib.isOwnerIn(me, cid)) {
    throw biz(CODE.STATE_INVALID, '该小区已完成业主认证，无需重复提交');
  }

  const comm = await lib.getOne('communities', cid);
  if (!comm) { throw biz(CODE.NOT_FOUND, '所选小区不存在，请重新选择'); }

  const text = await ocrText(bill);
  const autoPass = matchBill(text, comm.name, room);
  /* 已认证小区列表：历史认证保留（换小区认证不清掉原小区）+ 本次通过则追加 */
  const verified = lib.ownerVerifiedComms(me);
  if (autoPass && verified.indexOf(cid) === -1) { verified.push(cid); }
  const patch = {
    owner_status: autoPass ? STATUS.PASSED : STATUS.PENDING,
    owner_verified: autoPass ? 1 : 0,
    verified_communities: verified,
    owner_bill: bill,
    owner_doc_types: docTypes,
    owner_community_id: cid,
    owner_building_room: room,
    owner_ocr_text: text ? text.slice(0, 500) : '',
    owner_match: autoPass ? 'auto' : 'manual',
    owner_submit_time: Date.now(),
    owner_verify_time: autoPass ? Date.now() : null,
    owner_remark: ''
  };
  const updated = await lib.patch('users', me.id, patch);
  await lib.audit(ctx, 'user.submitOwnerVerify', me.id, {
    community_id: cid,
    doc_types: docTypes,
    auto: autoPass,
    ocr_len: text.length
  });

  const out = lib.safeUser(updated || me);
  out.auto_passed = autoPass;
  out.community_name = comm.name || '';
  return out;
}

/**
 * 人工审核队列（管理端）。query: { status(默认 1 待审核), page, pageSize }。
 * 只返回业主认证相关字段，不携带身份证等实名敏感信息。
 */
async function listOwnerVerify(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const status = q.status === undefined ? STATUS.PENDING : Number(q.status);
  const rows = await lib.findAll('users', { owner_status: status });
  rows.sort(function (a, b) {
    return (b.owner_submit_time || b.update_time || 0) - (a.owner_submit_time || a.update_time || 0);
  });
  const res = lib.paginate(rows, q.page || 1, q.pageSize || lib.LIMITS.PAGE_SIZE);
  const comms = (await lib.findAll('communities', {})).reduce(function (acc, c) {
    acc[String(c.id)] = c.name || '';
    return acc;
  }, {});
  res.list = res.list.map(function (u) {
    return {
      user_id: u.id,
      nickName: u.nickName || '',
      avatar: u.avatar || '',
      community_id: u.owner_community_id || '',
      community_name: comms[String(u.owner_community_id || '')] || '',
      building_room: u.owner_building_room || '',
      bill: u.owner_bill || '',
      /* 后台展示用临时链接：cloud:// 协议浏览器打不开（原样输出会导致「查看」无效），
         出口统一换成带签名的 https；fileID 另存 bill 供程序处理。 */
      bill_url: lib.resolveFileIds({ bill: u.owner_bill || '' }).bill || '',
      ocr_text: u.owner_ocr_text || '',
      match: u.owner_match || 'manual',
      owner_status: Number(u.owner_status) || 0,
      owner_remark: u.owner_remark || '',
      submit_time: u.owner_submit_time || u.update_time || 0
    };
  });
  return res;
}

/**
 * 人工处置业主认证。payload: { user_id, pass, remark }。
 * 通过：owner_status=2 + owner_verified=1（不再改动 verified / role，两者互不影响）；
 * 驳回：owner_status=3 + owner_remark 必填（用户可修正后重新提交）。
 */
async function auditOwnerVerify(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const target = await lib.getOne('users', p.user_id);
  if (!target) { throw biz(CODE.NOT_FOUND, '用户不存在'); }
  if (Number(target.owner_status) !== STATUS.PENDING) {
    throw biz(CODE.STATE_INVALID, '该用户没有待审核的业主认证');
  }
  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) { throw biz(CODE.PARAM_INVALID, '请填写驳回原因'); }
  if (remark.length > lib.LIMITS.VERIFY_REMARK_MAX) {
    throw biz(CODE.PARAM_INVALID, '驳回原因不超过 ' + lib.LIMITS.VERIFY_REMARK_MAX + ' 字');
  }

  /* 人工通过同样要落 verified_communities（与 OCR 自动通过同一事实源），
     追加的是用户申请时所选的小区 owner_community_id，不会污染其其他小区的认证态 */
  const verifiedNext = lib.ownerVerifiedComms(target);
  if (pass) {
    const cid = String(target.owner_community_id || target.community_id || '');
    if (cid && verifiedNext.indexOf(cid) === -1) { verifiedNext.push(cid); }
  }

  const updated = await lib.patch('users', target.id, {
    owner_status: pass ? STATUS.PASSED : STATUS.REJECTED,
    owner_verified: pass ? 1 : 0,
    verified_communities: verifiedNext,
    owner_remark: pass ? '' : remark,
    owner_verify_time: Date.now(),
    owner_match: 'manual'
  });
  await lib.audit(ctx, 'user.auditOwnerVerify', target.id, { pass: pass, remark: remark });
  return lib.safeUser(updated || target);
}

module.exports = lib.mount({
  'user.submitOwnerVerify': submitOwnerVerify,
  'user.listOwnerVerify': listOwnerVerify,
  'user.auditOwnerVerify': auditOwnerVerify
});
