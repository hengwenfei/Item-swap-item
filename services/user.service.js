/**
 * 用户服务：登录、身份、免责协议、管控与信用
 * 页面只调用本服务，不直接触碰 adapters。
 */
const auth = require('../core/auth');
const store = require('../core/store');
const util = require('../core/util');
const logger = require('../core/logger');
const errcode = require('../core/errcode');
const socket = require('../core/socket');
const adapters = require('../adapters/index');
const action = require('../utils/action');

/** 登录成功后统一落地：持久化 + 拉取完整档案 + 写日志 */
function afterLogin(user, action) {
  auth.persistUser(user);
  logger.write({
    action: action,
    target_type: 'user',
    target_id: user.user_id,
    remark: 'mode=' + store.getRuntime().identityMode,
    operator_id: user.user_id
  });
  return adapters.user.getById(user.user_id).then(function (res) {
    if (res.ok && res.data) auth.persistUser(res.data);
    // 身份落地后建立实时推送通道（分包启动时尚未登录，通道是关闭的）
    socket.connect();
    return util.ok(auth.getUser());
  });
}

/**
 * 下发短信验证码。cloud 模式走腾讯云 SMS 真发；mock 模式不发短信，
 * 验证码固定 123456，返回体里 mock=true，页面据此如实提示「模拟环境」。
 * @param {String} phone 手机号
 * @returns {Promise<Object>} { ok, data:{ mock, seconds, daily } }
 */
function sendSmsCode(phone) {
  return adapters.user.sendSmsCode(phone);
}

/**
 * 微信一键取号登录：code 由 <button open-type="getPhoneNumber"> 给出，
 * 真实手机号只在云端解密，客户端拿不到明文，用户也不需要手输号码。
 * @param {Object} payload { code, nickName?, avatar? }
 */
function loginByWechat(payload) {
  return adapters.user.loginByWechat(payload || {}).then(function (res) {
    if (!res.ok) return res;
    const isNew = !!(res.data && res.data.isNew);
    return afterLogin(res.data.user, logger.ACTION.LOGIN).then(function (loginRes) {
      /* 把 isNew 透传给页面，老用户直接进首页、不再走选小区/手机号校验 */
      if (loginRes && loginRes.ok && loginRes.data) loginRes.data.isNew = isNew;
      return loginRes;
    });
  });
}

/**
 * 手机号 + 验证码登录。验证码由谁核对取决于数据源：
 * cloud 模式在 login 云函数里查 sms_codes（服务端权威）；
 * mock 模式在 core/auth.js 本地比对固定值 123456（仅供离线演示）。
 * @param {Object} payload { phone, code, nickName, avatar }
 */
function loginByPhone(payload) {
  return auth.loginByPhone(payload || {}, adapters.user).then(function (res) {
    if (!res.ok) return res;
    return afterLogin(res.data.user, logger.ACTION.LOGIN);
  });
}

/** 模拟模式：账号密码登录（开发自测快速切换身份用） */
function loginByPassword(account, password) {
  return adapters.user.loginByPassword(account, password).then(function (res) {
    if (!res.ok) return res;
    return afterLogin(res.data.user, logger.ACTION.LOGIN);
  });
}

/** 宿主模式：重新同步宿主身份 */
function syncHost() {
  const host = store.getHostQuery();
  if (!host) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '非宿主集成模式'));
  const parsed = auth.parseHostQuery(host);
  return adapters.user.syncFromHost(parsed).then(function (res) {
    if (!res.ok) return res;
    const merged = Object.assign({}, parsed, res.data, { token: parsed.token });
    auth.persistUser(merged);
    return util.ok(merged);
  });
}

function logout() {
  const user = store.getUser();
  if (user) {
    logger.write({ action: logger.ACTION.LOGOUT, target_type: 'user', target_id: user.user_id });
  }
  auth.logout();
  return Promise.resolve(util.ok(null, '已退出登录'));
}

/** 当前登录用户（未登录返回 null） */
function current() {
  return store.getUser();
}

function isLogin() { return auth.isLogin(); }
function isHost() { return store.isHost(); }
function requireLogin() { return auth.requireLogin(); }
function requirePhone() { return auth.requirePhone(); }

/** 完整档案：基础信息 + 信用 + 管控 + 是否已勾选免责 */
function profile(userId) {
  return auth.requireLogin().then(function (me) {
    const id = userId || me.user_id;
    return Promise.all([
      adapters.user.getById(id),
      adapters.user.getCredit(id),
      adapters.user.checkControl(id)
    ]).then(function (arr) {
      if (!arr[0].ok) return arr[0];
      const user = arr[0].data;
      user.credit_info = arr[1].ok ? arr[1].data : null;
      user.control_info = arr[2].ok ? arr[2].data : null;
      user.is_self = String(id) === String(me.user_id);
      user.phone_mask = user.phone_mask || util.maskPhone(user.phone || '');
      return util.ok(user);
    });
  }).catch(function (e) { return e; });
}

/** 修改自己的资料 */
function update(patch) {
  return auth.requireLogin().then(function (me) {
    return adapters.user.update(me.user_id, patch || {}).then(function (res) {
      if (res.ok) auth.persistUser(res.data);
      return res;
    });
  }).catch(function (e) { return e; });
}

/**
 * 勾选并同意《邻里二手置换免责协议》
 * 需求 2.1：勾选行为需留存日志用于举证
 */
function agreeDisclaimer() {
  return auth.requireLogin().then(function (me) {
    if (me.agree_disclaimer) return Promise.resolve(util.ok(me, '已同意'));
    return adapters.user.agreeDisclaimer(me.user_id).then(function (res) {
      if (!res.ok) return res;
      const user = res.data && res.data.user_id ? res.data : Object.assign({}, me, { agree_disclaimer: 1, agree_time: Date.now() });
      auth.persistUser(user);
      logger.write({
        action: logger.ACTION.AGREE_DISCLAIMER,
        target_type: 'user',
        target_id: user.user_id,
        remark: '用户主动勾选《邻里二手置换免责协议》',
        operator_id: user.user_id
      });
      return util.ok(user);
    });
  }).catch(function (e) { return e; });
}

/** 是否已同意免责协议 */
function hasAgreed() {
  const u = store.getUser();
  return !!(u && (u.agree_disclaimer === 1 || u.agree_disclaimer === '1' || u.agree_disclaimer === true));
}

/**
 * 发布 / 申请等敏感动作的统一前置守卫
 * 校验顺序：登录 → 手机号 → 实名状态（P2：base 不可发布）→ 模块开关 → 管控状态
 *
 * verified 判定取「显式 0 才拦截」：存量用户与宿主用户没有 verified 字段，
 * 视为已完成实名（缺省放行）；只有新注册用户被 loginByPhone 显式写入 verified=0。
 * 实名认证入口在 P7 verify 页落地，本阶段只负责拦截与引导。
 */
function guard() {
  return auth.requirePhone().then(function (me) {
    if (me.verified === 0 || me.verified === '0') {
      return Promise.reject(util.fail(errcode.CODE.NO_PERMISSION, '实名认证后即可发布与申请，请前往「我的-实名认证」完成认证'));
    }
    return adapters.user.checkControl(me.user_id).then(function (res) {
      if (!res.ok) return Promise.reject(res);
      if (res.data.banned) {
        return Promise.reject(util.fail(errcode.CODE.CONTROLLED, res.data.tip || '账号已被限制使用'));
      }
      if (res.data.limited) {
        return Promise.reject(util.fail(errcode.CODE.CONTROLLED, res.data.tip || '当前处于限制发布期'));
      }
      return me;
    });
  });
}

function checkControl(userId) {
  return adapters.user.checkControl(userId || store.getUserId());
}

/**
 * 小区检索（P2）：直透适配层，公开主数据。
 * query 支持 keyword（名称/拼音/编号）、lng+lat+radius（定位）、district（区县）、
 * ids（批量反查已存的 community_id）、page/pageSize。
 * 返回 { list, total, page, pageSize, hasMore }。
 */
function listCommunities(query) {
  return adapters.user.listCommunities(query);
}

/**
 * 帖子行 community_id → 小区名映射（列表 / 详情展示用）。
 *
 * 帖子在发布时把发布者的 community_id 落到行上，展示必须按行反查；
 * 绝不能拿浏览者自己的小区顶上，否则同一帖子在不同手机上会显示成不同小区。
 * 小区主数据静态、一次会话内不会变，这里做进程内缓存减少重复请求。
 * 返回 Promise<{ [community_id]: name }>，未命中的 id 不出现在映射里（调用方兜底空串）。
 */
const commNameCache = {};
function commNames(ids) {
  const uniq = [];
  (Array.isArray(ids) ? ids : [ids]).forEach(function (x) {
    const id = String(x === null || x === undefined ? '' : x).trim();
    if (id && uniq.indexOf(id) === -1) uniq.push(id);
  });

  const map = {};
  const missing = [];
  uniq.forEach(function (id) {
    /* 命中（含「查过但不存在」的空串）都直接用缓存，避免每次列表都重查同一批 id */
    if (Object.prototype.hasOwnProperty.call(commNameCache, id)) map[id] = commNameCache[id];
    else missing.push(id);
  });
  if (!missing.length) return Promise.resolve(map);

  return adapters.user.listCommunities({ ids: missing }).then(function (res) {
    /* 失败不写缓存：下次进页面还能重试，不会把小区名永久钉成空 */
    if (!res || !res.ok) return map;
    missing.forEach(function (id) { commNameCache[id] = ''; });
    ((res.data && res.data.list) || []).forEach(function (c) {
      if (!c || !c.id) return;
      commNameCache[c.id] = c.name || '';
    });
    missing.forEach(function (id) { map[id] = commNameCache[id]; });
    return map;
  }).catch(function () { return map; });
}

/**
 * 绑定小区（P2 toggleComm 持久化）：最少 1 个、最多 3 个。
 * 成功后用服务端返回的完整档案刷新本地登录态（comms + community_id）。
 */
function bindComms(comms) {
  return auth.requireLogin().then(function () {
    return adapters.user.bindComms(comms).then(function (res) {
      if (res.ok && res.data) auth.persistUser(res.data);
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 当前用户已加入的小区 id 数组（缺省回落 [community_id]，兼容老档案） */
function myComms() {
  const u = store.getUser();
  if (!u) return [];
  if (Array.isArray(u.comms) && u.comms.length) return u.comms;
  return u.community_id ? [u.community_id] : [];
}

/**
 * 切换当前小区（首页顶栏 ActionSheet 快切）：
 * 目标小区重排到 comms 首位、其余保序，复用 bindComms 持久化——
 * 服务端约定 community_id 始终对齐 comms[0]，首位即当前小区。
 * 只允许切到已加入的小区；要切到未加入的，先去 community-add 页加入。
 */
function switchComm(id) {
  const target = String(id || '');
  const cur = myComms().map(function (x) { return String(x); });
  if (!target || cur.indexOf(target) === -1) {
    return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '该小区未加入，请先在「添加小区」页加入'));
  }
  if (cur[0] === target) return Promise.resolve(util.ok(null));
  const next = [target].concat(cur.filter(function (x) { return x !== target; }));
  return bindComms(next);
}

/**
 * 提交实名认证（P7）：payload { real_name, id_card, building_room }
 * 成功后用返回档案刷新本地登录态（verify_status=1 待审核）。
 * verify 页提交时顺手 track('verify_submit')。
 */
function submitVerify(payload) {
  return auth.requireLogin().then(function () {
    return adapters.user.submitVerify(payload || {}).then(function (res) {
      if (res.ok && res.data) auth.persistUser(res.data);
      return res;
    });
  }).catch(function (e) { return e; });
}

function credit(userId) {
  return adapters.user.getCredit(userId || store.getUserId());
}

/** 邻居主页（P3）：档案 + 柚币 + 四格统计（柚币/动态/置换/搭子）+ 趣味标签 + 关注态 */
function getUserHome(userId) {
  return adapters.user.getUserHome(userId);
}

/**
 * 每日活跃 touch（V2-plan.2 D6 冷启动签到）：
 * 服务端维护 activeDates 并按规则引擎发 daily_login（每日首次 +1），返回最新档案。
 * 客户端在首页 onShow 调用 —— 既完成签到，又顺手拿到最新柚币余额。
 * touch 失败不拦主流程（签到奖励不该把用户挡在门外）。
 */
function touch() {
  return adapters.user.touch().then(function (res) {
    if (res && res.ok && res.data && res.data.user) {
      auth.persistUser(Object.assign({}, store.getUser() || {}, res.data.user));
    }
    return res;
  }).catch(function (e) { return e; });
}

/** 关注 / 取消关注（P3，follows 集合 toggle）。行为流只记正向关注，取关不计 */
function toggleFollow(userId) {
  return adapters.user.toggleFollow(userId).then(function (res) {
    if (res.ok && res.data && res.data.following) {
      action.act('follow', 'user', userId);
    }
    return res;
  });
}

/** 我的关注列表 */
function listFollowing() {
  return adapters.user.listFollowing();
}

/** 我的粉丝列表 */
function listFans() {
  return adapters.user.listFans();
}

/** 按 id 批量取用户（列表页展示发布者昵称） */
function listByIds(ids) {
  return adapters.user.listByIds(ids);
}

/**
 * 提交业主认证：payload { bill, community_id, building_room }
 * 云端会先做 OCR 识别并与所选小区匹配，匹配成功即通过，否则转人工审核。
 * 成功后用返回档案刷新本地登录态（owner_status / owner_verified）。
 */
function submitOwnerVerify(payload) {
  return auth.requireLogin().then(function () {
    return adapters.user.submitOwnerVerify(payload || {}).then(function (res) {
      if (res.ok && res.data) auth.persistUser(res.data);
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 业主认证审核队列（管理端） */
function listOwnerVerify(query) {
  if (!isAdmin()) return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  return adapters.user.listOwnerVerify(query);
}

function auditOwnerVerify(payload) {
  if (!isAdmin()) return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  return adapters.user.auditOwnerVerify(payload);
}

function getById(userId) {
  return adapters.user.getById(userId);
}

/* ------- 管理端：管控与用户列表（一期仅契约，模拟模式可自测） ------- */
function control(payload) {
  return adapters.user.control(payload).then(function (res) {
    if (res.ok) {
      logger.write({
        action: payload.type === 'ban' ? logger.ACTION.CONTROL_BAN : logger.ACTION.CONTROL_LIMIT,
        target_type: 'user',
        target_id: payload.user_id,
        remark: payload.reason || ''
      });
    }
    return res;
  });
}

function releaseControl(payload) {
  return adapters.user.releaseControl(payload).then(function (res) {
    if (res.ok) {
      logger.write({ action: logger.ACTION.CONTROL_RELEASE, target_type: 'user', target_id: payload.user_id, remark: payload.remark || '' });
    }
    return res;
  });
}

function listControls(userId) { return adapters.user.listControls(userId); }
function listUsers(query) { return adapters.user.listUsers(query); }

/**
 * P7 实名审核（管理端）：本地权限快检后透传适配层，
 * 云函数侧仍有 needAdmin 兜底，这里拦截是为了避免无谓请求与泄露队列存在性。
 */
function listVerify(query) {
  if (!isAdmin()) return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  return adapters.user.listVerify(query);
}

function auditVerify(payload) {
  if (!isAdmin()) return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  return adapters.user.auditVerify(payload);
}

/** 当前用户是否具备管理端权限（模拟模式用于展示调试入口） */
function isAdmin() {
  const u = store.getUser();
  if (!u) return false;
  return u.role === 'super_admin' || u.role === 'property_admin' || !!u.admin_token;
}

module.exports = {
  sendSmsCode: sendSmsCode,
  loginByWechat: loginByWechat,
  loginByPhone: loginByPhone,
  loginByPassword: loginByPassword,
  syncHost: syncHost,
  logout: logout,
  current: current,
  isLogin: isLogin,
  isHost: isHost,
  isAdmin: isAdmin,
  requireLogin: requireLogin,
  requirePhone: requirePhone,
  guard: guard,
  profile: profile,
  update: update,
  agreeDisclaimer: agreeDisclaimer,
  hasAgreed: hasAgreed,
  checkControl: checkControl,
  listCommunities: listCommunities,
  commNames: commNames,
  bindComms: bindComms,
  submitVerify: submitVerify,
  submitOwnerVerify: submitOwnerVerify,
  listOwnerVerify: listOwnerVerify,
  auditOwnerVerify: auditOwnerVerify,
  myComms: myComms,
  switchComm: switchComm,
  credit: credit,
  getUserHome: getUserHome,
  touch: touch,
  toggleFollow: toggleFollow,
  listFollowing: listFollowing,
  listFans: listFans,
  getById: getById,
  listByIds: listByIds,
  control: control,
  releaseControl: releaseControl,
  listControls: listControls,
  listUsers: listUsers,
  listVerify: listVerify,
  auditVerify: auditVerify
};
