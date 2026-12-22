/**
 * Mock 用户与管控数据源
 * 对应表：module_exchange_user（影子）、module_exchange_user_control、module_exchange_evaluate（信用均分）
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const crypto = require('../../core/crypto');
const store = require('../../core/store');
const seed = require('../../mock-data/seed');
const funtags = require('../../core/funtags');
const rules = require('./rules');
const loc = require('../../core/location');
/* 小区主数据子集（300 条）。变量名用 COMM 而不是 comms，避免和 bindComms(comms) 的形参撞名 */
const COMM = require('../../mock-data/communities');

const T = db.TABLE;
const DAY = 24 * 60 * 60 * 1000;

/** 输出给前端的用户对象，剔除密码等敏感字段 */
/** 已认证（业主）小区 id 列表：verified_communities 事实源，存量按 owner_community_id 兜底（与 cloud lib 同源） */
function ownerVerifiedComms(u) {
  if (!u) return [];
  if (Array.isArray(u.verified_communities)) {
    return u.verified_communities.map(String).filter(Boolean);
  }
  if (u.owner_verified === 1 || u.owner_verified === true) {
    const legacy = String(u.owner_community_id || u.community_id || '');
    return legacy ? [legacy] : [];
  }
  return [];
}

/** 用户在指定小区是否已认证业主 */
function isOwnerIn(u, communityId) {
  const cid = String(communityId || '');
  return !!cid && ownerVerifiedComms(u).indexOf(cid) > -1;
}

function safe(u) {
  if (!u) return null;
  const o = Object.assign({}, u);
  delete o.password;
  /* P7 实名：证件号原文只允许出现在审核队列出口（listVerify），其余一律不出库 */
  if (o.id_card !== undefined) {
    o.id_card_mask = o.id_card_mask || maskIdCard(o.id_card);
    delete o.id_card;
  }
  /* 业主认证派生（V4 按小区隔离）：owner_verified 按当前小区实时计算，
     verified_communities 透出（与 cloud lib.safeUser 同源） */
  const verified = ownerVerifiedComms(o);
  o.verified_communities = verified;
  o.owner_verified = (o.community_id && verified.indexOf(String(o.community_id)) > -1) ? 1 : 0;
  return o;
}

/** 身份证号脱敏：保留前 3 后 4（与 cloud 侧 verify.js 同形） */
function maskIdCard(v) {
  const s = String(v || '');
  if (s.length < 8) return s ? '***' : '';
  return s.slice(0, 3) + '***********' + s.slice(-4);
}

function isExpired(c) {
  return c.type === config.CONTROL_TYPE.LIMIT_PUBLISH && c.end_time && c.end_time <= Date.now();
}

/** 惰性刷新过期管控，避免依赖定时任务 */
function refreshControls() {
  const rows = db.all(T.CONTROL);
  let dirty = false;
  rows.forEach(function (c) {
    if (c.status === config.CONTROL_STATUS.EFFECTIVE && isExpired(c)) {
      c.status = config.CONTROL_STATUS.EXPIRED;
      c.release_time = c.end_time;
      c.release_remark = c.release_remark || '限制期满自动解除';
      dirty = true;
    }
  });
  if (dirty) db.save(T.CONTROL, rows);
}

function getById(userId) {
  return r.ok(safe(db.find(T.USER, userId)));
}

function listByIds(ids) {
  const map = {};
  (ids || []).forEach(function (id) {
    const u = db.find(T.USER, id);
    if (u) map[id] = safe(u);
  });
  return r.ok(map);
}

/**
 * 模拟模式：下发短信验证码。不真发短信，固定 123456（与 core/auth.js 的本地校验一致）。
 * 返回体与云侧 user.sendSmsCode 同形；mock=true 让前端能如实提示「模拟环境」，
 * 而不是假装短信已经发出去了。
 */
function sendSmsCode(phone) {
  const p = String(phone || '').trim();
  if (!util.isPhone(p)) return r.fail(r.CODE.PARAM_INVALID, '手机号格式不正确');
  return r.ok({ mock: true, seconds: 60, daily: 1 });
}

/** 模拟模式下 getPhoneNumber 的替身号码：没有服务端解密能力，只能给一个固定号 */
const MOCK_WX_PHONE = '13900000000';

/**
 * 模拟模式：微信一键取号。真实号码只有云侧 openapi.phonenumber.getPhoneNumber
 * 解得出来，这里用固定号复用 loginByPhone 走完建档流程，
 * 保证 mock 下 UI 链路可演、返回结构与云侧同形。
 *
 * 一键取号自动实名（与 cloud 侧 loginByWechat 的自动实名逐行对齐）：
 * 手机号经微信侧核验，实名资料以「微信昵称 + 手机号」落档，
 * verified=1 / verify_status=2，role 提为 owner（host/admin 保留）；
 * 不写 id_card、不发柚币奖励。短信登录（loginByPhone）不自动实名，
 * 仍走 P7 手动提交 —— 与云侧口径一致。
 */
async function loginByWechat(payload) {
  const code = String((payload || {}).code || '').trim();
  if (!code) return r.fail(r.CODE.PARAM_INVALID, '未取到微信手机号授权凭证');
  /* loginByPhone 是 async（模拟云侧时延），必须 await 后再判定 ok */
  const res = await loginByPhone(Object.assign({}, payload, { phone: MOCK_WX_PHONE }));
  if (!res || !res.ok) return res;
  const u = res.data && res.data.user;
  const notVerified = u && (u.verified === 0 || u.verified === '0') &&
    Number(u.verify_status) !== config.VERIFY_STATUS.PASSED;
  if (u && notVerified) {
    const nextRole = (u.role === 'host' || u.role === 'super_admin' || u.role === 'property_admin')
      ? u.role : 'owner';
    const row = db.update(T.USER, u.id, {
      verify_status: config.VERIFY_STATUS.PASSED,
      verified: 1,
      role: nextRole,
      real_name: u.nickName || '',
      verify_remark: '微信一键登录自动实名（微信昵称 + 微信侧核验手机号）',
      verify_time: Date.now(),
      verify_submit_time: Date.now()
    });
    return r.ok({ user: safe(row || u), isNew: res.data.isNew });
  }
  return res;
}

/** 手机号 + 验证码登录：存在则更新，不存在则注册 */
function loginByPhone(payload) {
  const phone = String(payload.phone || '').trim();
  if (!util.isPhone(phone)) return r.fail(r.CODE.PARAM_INVALID, '手机号格式不正确');
  const exist = db.findOne(T.USER, function (u) { return u.phone === phone; });
  if (exist) {
    const patch = {};
    if (payload.nickName) patch.nickName = payload.nickName;
    if (payload.avatar) patch.avatar = payload.avatar;
    db.update(T.USER, exist.id, patch);
    /* V2-plan.2 D6：显式登录当天计入活跃（touch 幂等，重读保证 coins 最新） */
    rules.touch(exist.id);
    return r.ok({ user: safe(db.find(T.USER, exist.id) || exist), isNew: false });
  }
  const id = util.genId('U');
  const row = db.insert(T.USER, {
    id: id,
    user_id: id,
    nickName: payload.nickName || ('邻居' + phone.substr(7)),
    avatar: payload.avatar || '',
    phone: phone,
    phone_mask: util.maskPhone(phone),
    password: crypto.hashPassword(payload.password || '123456'),
    community_id: payload.community_id || config.COMMUNITY.DEFAULT_ID,
    role: 'user',
    agree_disclaimer: 0,
    agree_time: 0,
    // P2：新注册即 base（PRD：base 不可发布），verified=0 待实名，小区由注册第 3 步 bindComms 写入
    verified: 0,
    comms: []
  }, 'U');
  /* 注册当天同样计入活跃（与 cloud 侧 loginByPhone 新档分支对齐，当日首次 +1） */
  rules.touch(id);
  return r.ok({ user: safe(db.find(T.USER, id) || row), isNew: true });
}

/** 模拟模式：账号（手机号或昵称）+ 密码登录 */
function loginByPassword(account, password) {
  const key = String(account || '').trim();
  if (!key) return r.fail(r.CODE.PARAM_INVALID, '请输入手机号或昵称');
  const u = db.findOne(T.USER, function (x) { return x.phone === key || x.nickName === key; });
  if (!u) return r.fail(r.CODE.NOT_FOUND, '账号不存在');
  if (!crypto.verifyPassword(String(password || ''), u.password)) {
    return r.fail(r.CODE.PARAM_INVALID, '密码错误');
  }
  /* V2-plan.2 D6：显式登录当天计入活跃；touch 幂等，重读保证 coins 最新 */
  rules.touch(u.id);
  return r.ok({ user: safe(db.find(T.USER, u.id) || u), isNew: false });
}

/**
 * 每日活跃 touch（V2-plan.2 D6「每日首次进入」口径，客户端冷启动调用）。
 * 镜像云侧 user.touch：内部转规则引擎 touch → 返回最新档案 + 连续活跃天数。
 * touch 静默失败不影响本 action —— 签到奖励永远不该把用户挡在门外。
 */
function touch() {
  const id = store.getUserId();
  const me = id ? db.find(T.USER, id) : null;
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const res = rules.touch(me.id);
  return r.ok({
    user: safe(db.find(T.USER, me.id) || me),
    date: res ? res.date : '',
    streak: res ? res.streak : 0
  });
}

/** 宿主模式：用宿主传入的身份在模块内建影子用户 */
function syncFromHost(payload) {
  const userId = String(payload.user_id || '').trim();
  if (!userId) return r.fail(r.CODE.PARAM_INVALID, '宿主未传入 user_id');
  const exist = db.find(T.USER, userId);
  const row = {
    id: userId,
    user_id: userId,
    nickName: payload.nickName || (exist ? exist.nickName : '邻里用户'),
    avatar: payload.avatar || '',
    phone: payload.phone || (exist ? exist.phone : ''),
    phone_mask: payload.phone ? util.maskPhone(payload.phone) : (exist ? exist.phone_mask : ''),
    community_id: payload.community_id || (exist ? exist.community_id : config.COMMUNITY.DEFAULT_ID),
    role: payload.role || (exist ? exist.role : 'user'),
    agree_disclaimer: exist ? exist.agree_disclaimer : 0,
    agree_time: exist ? exist.agree_time : 0
  };
  if (exist) {
    return r.ok(safe(db.update(T.USER, userId, row)));
  }
  return r.ok(safe(db.insert(T.USER, row, 'U')));
}

function update(userId, patch) {
  if (!db.find(T.USER, userId)) return r.fail(r.CODE.NOT_FOUND);
  const clean = Object.assign({}, patch);
  delete clean.password;
  delete clean.id;
  delete clean.role;
  if (clean.phone) clean.phone_mask = util.maskPhone(clean.phone);
  return r.ok(safe(db.update(T.USER, userId, clean)));
}

function agreeDisclaimer(userId) {
  if (!db.find(T.USER, userId)) return r.fail(r.CODE.NOT_FOUND);
  return r.ok(safe(db.update(T.USER, userId, { agree_disclaimer: 1, agree_time: Date.now() })));
}

/* ================= 小区检索与绑定（P2 注册引导与小区隔离） ================= */

/**
 * 数据源是 mock-data/communities.js（300 条子集，由 scripts/build-communities.js 从
 * docs/西安-二手房小区数据.csv 生成，覆盖全部 20 区县）；
 * cloud 侧对应 communities 集合的全量 10263 条（cloudfunctions/user/comm.js）。
 * 检索算法两侧逐行对齐，改一处必须同步另一处。
 *
 * 已知行为差异：cloud 侧用 lib.findAll 取候选集，一期上限 1000 条；mock 直接过滤
 * 内存数组没有这个截断。mock 只有 300 条，触发不到，因此不影响用例比对。
 */

/**
 * 关键词落到哪个字段。
 * 云数据库的 where 不支持跨字段 or（scripts/cloud-sandbox.js 也刻意禁用 command.or），
 * 所以一次只检索一个字段，按关键词形态择一：
 *   全数字        → id（小区编号精确匹配）
 *   纯字母数字    → pinyin（拼音包含，源数据是小写全拼，如 taiheguangchang2）
 *   其余（含中文）→ name（小区名包含）
 */
function kwField(kw) {
  if (/^\d+$/.test(kw)) return 'id';
  if (/^[A-Za-z0-9]+$/.test(kw)) return 'pinyin';
  return 'name';
}

/** ids 归一：字符串化、去空、去重、截到上限 */
function normIds(v) {
  const arr = Array.isArray(v) ? v : (v ? String(v).split(',') : []);
  const out = [];
  arr.forEach(function (x) {
    const s = String(x === null || x === undefined ? '' : x).trim();
    if (s && out.indexOf(s) === -1) out.push(s);
  });
  return out.slice(0, config.COMMUNITY.IDS_MAX);
}

/** 定位模式：距离升序 → 评分降序 → 编号升序（后两级是为了两侧排序可逐行比对） */
function byDistance(a, b) {
  if (a.distance_km !== b.distance_km) return a.distance_km - b.distance_km;
  if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

/** 非定位模式：评分降序 → 户数降序 → 编号升序 */
function byScore(a, b) {
  if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
  if ((b.households || 0) !== (a.households || 0)) return (b.households || 0) - (a.households || 0);
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

/**
 * 小区检索：按名称/拼音/编号搜索，按经纬度定位，按 ids 批量反查。
 *
 * query:
 *   keyword   关键词，检索字段由 kwField 决定
 *   lng, lat  定位坐标；给了就按距离升序，每行附 distance（展示文案）与 distance_km（数值）
 *   radius    定位半径 km，上限 config.COMMUNITY.MAX_RADIUS_KM
 *   district  区县名精确筛选（源数据不带「区」后缀，如「碑林」「高新区」）
 *   ids       批量反查，页面把已存的 community_id 换成小区名；给了 ids 就忽略其余筛选条件
 *   page, pageSize
 * 返回 db.paginate 结构 { list, total, page, pageSize, hasMore }。
 */
function listCommunities(query) {
  const q = query || {};
  const ids = normIds(q.ids);
  const kw = ids.length ? '' : String(q.keyword || '').trim();
  const field = kw ? kwField(kw) : '';
  const needle = kw.toLowerCase();
  const district = ids.length ? '' : String(q.district || '').trim();

  /* 反查场景不参与定位：调用方要的是「这些 id 叫什么名字」，不该被距离过滤掉 */
  const located = !ids.length && loc.isValidCoords(q.lng, q.lat);
  const lng = Number(q.lng);
  const lat = Number(q.lat);
  const grid = located ? loc.geoNeighbors(lng, lat) : null;

  const rows = COMM.LIST.filter(function (c) {
    if (ids.length) return ids.indexOf(c.id) > -1;
    if (kw) {
      if (field === 'id') { if (c.id !== kw) return false; }
      else if (String(c[field] || '').toLowerCase().indexOf(needle) === -1) return false;
    }
    if (district && c.district !== district) return false;
    if (grid && grid.indexOf(c.geo_key) === -1) return false;
    return true;
  });

  let list;
  if (located) {
    const radius = util.clamp(Number(q.radius) || config.COMMUNITY.MAX_RADIUS_KM,
      0.1, config.COMMUNITY.MAX_RADIUS_KM);
    list = rows.map(function (c) {
      const km = loc.haversine(lng, lat, c.lng, c.lat);
      return Object.assign({}, c, { distance_km: km, distance: loc.distanceText(km) });
    }).filter(function (c) {
      /* haversine 对非法坐标返回 -1，一并挡掉，否则脏数据会排在最前面 */
      return c.distance_km >= 0 && c.distance_km <= radius;
    }).sort(byDistance);
  } else {
    /* 无定位时 distance 留空串而非「距离未知」：页面用 wx:if 隐藏整块，比显示未知更干净 */
    list = rows.map(function (c) { return Object.assign({}, c, { distance: '' }); }).sort(byScore);
  }

  return r.ok(db.paginate(list, q.page, q.pageSize));
}

/**
 * 绑定小区（P2 toggleComm 持久化）。
 * mock 无服务端身份，「当前登录者」即操作对象，取 store 当前用户。
 * 约束：最少 1 个、最多 MAX_COMMUNITIES 个、id 必须在小区清单内；
 * 写 users.comms，并把当前小区 community_id 对齐到 comms[0]。
 */
function bindComms(comms) {
  const userId = store.getUserId();
  if (!userId || !db.find(T.USER, userId)) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const list = (Array.isArray(comms) ? comms : []).map(function (x) { return String(x || ''); })
    .filter(function (x, i, arr) { return x && arr.indexOf(x) === i; });
  if (!list.length) return r.fail(r.CODE.PARAM_INVALID, '至少选择 1 个小区');
  if (list.length > config.LIMITS.MAX_COMMUNITIES) {
    return r.fail(r.CODE.PARAM_INVALID, '最多加入 ' + config.LIMITS.MAX_COMMUNITIES + ' 个小区');
  }
  const known = {};
  COMM.LIST.forEach(function (c) { known[c.id] = true; });
  for (let i = 0; i < list.length; i++) {
    if (!known[list[i]]) return r.fail(r.CODE.PARAM_INVALID, '小区不存在：' + list[i]);
  }
  return r.ok(safe(db.update(T.USER, userId, { comms: list, community_id: list[0] })));
}

/* ================= 实名认证（P7 dev-plan-v2 §3：一期表单 + 人工审核） ================= */

/**
 * 二代身份证号强校验：18 位（末位 X/x）+ 出生日期合法性（含闰年，不晚于今天）
 * + 校验位 ISO 7064 MOD 11-2（加权和 mod 11 映射 10X98765432）。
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
  return u.verified !== 0 && u.verified !== '0' || Number(u.verify_status) === config.VERIFY_STATUS.PASSED;
}

/**
 * 提交实名认证。payload: { real_name, id_card, building_room }。
 * 一期未接人脸核验插件，face_checked 固定写 0（字段预留，R9 二期接插件位）。
 * 前期自动审核：格式校验（含身份证强校验）通过即实名通过，不人工审核；
 * 已实名/审核中不可重复提交；被驳回可修改后重新提交。
 */
function submitVerify(payload) {
  const userId = store.getUserId();
  const me = userId ? db.find(T.USER, userId) : null;
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const p = payload || {};
  const realName = String(p.real_name || '').trim();
  const idCard = String(p.id_card || '').trim().toUpperCase();
  const room = String(p.building_room || '').trim();

  if (!realName) return r.fail(r.CODE.PARAM_INVALID, '请填写真实姓名');
  if (realName.length > config.LIMITS.REAL_NAME_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '姓名不超过 ' + config.LIMITS.REAL_NAME_MAX + ' 个字');
  }
  if (!isIdCard(idCard)) return r.fail(r.CODE.PARAM_INVALID, '身份证号格式不正确');
  if (room.length > config.LIMITS.BUILDING_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '房号不超过 ' + config.LIMITS.BUILDING_MAX + ' 个字');
  }
  if (isVerifiedU(me)) return r.fail(r.CODE.STATE_INVALID, '已通过实名认证，无需重复提交');
  if (Number(me.verify_status) === config.VERIFY_STATUS.PENDING) {
    return r.fail(r.CODE.STATE_INVALID, '认证审核中，请耐心等待');
  }

  /* V2-plan.2 D6：前期自动审核——格式校验通过即实名（不人工审核）。
     role 仅普通用户提为 owner（host/admin 保留原身份，与 cloud 同义）；
     verified=1 才是实名判据。奖励走规则引擎（coin_rules.verify，once=true
     + ref_id='verify_'+user_id 幂等，重复提交不重复发放）。 */
  const higher = ['host', 'super_admin', 'property_admin'].indexOf(me.role) > -1;
  const updated = db.update(T.USER, me.id, {
    verify_status: config.VERIFY_STATUS.PASSED,
    verified: 1,
    role: higher ? me.role : 'owner',
    real_name: realName,
    id_card: idCard,
    id_card_mask: maskIdCard(idCard),
    building_room: room,
    face_checked: 0,
    verify_remark: '',
    verify_time: Date.now(),
    verify_submit_time: Date.now()
  });
  const g = rules.grant(me.id, 'verify', 'verify_' + me.id);
  const done = db.find(T.USER, me.id);
  return r.ok(Object.assign(safe(done), {
    coins: Number(done.coins) || 0,
    rewarded: !!(g && g.granted)
  }));
}

/**
 * 实名审核队列（管理端）。query: { status(默认 PENDING), page, pageSize }。
 * 唯一带证件号原文的出口：人工审核需要核对证件信息，权限由 service 层守卫。
 */
function listVerify(query) {
  const q = query || {};
  const status = q.status === undefined ? config.VERIFY_STATUS.PENDING : Number(q.status);
  let rows = db.filter(T.USER, function (u) {
    return Number(u.verify_status) === status;
  }).sort(function (a, b) { return (b.verify_submit_time || b.update_time || 0) - (a.verify_submit_time || a.update_time || 0); });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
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
  return r.ok(res);
}

/**
 * 人工处置存量待审实名申请（管理端）。payload: { user_id, pass, remark }。
 * ⚠️ submitVerify 已改为自动审核（校验位强校验通过即 verify_status=2），本函数不再处于
 *    提交链路的前置位置，只用于处置历史/后台录入的 verify_status=1 行；常态队列为空。
 * 通过：verify_status=2 + verified=1 + role 提为 'owner'（身份标签，权限判据仍是 verified）
 *       + 柚币经 coin 记账（ref_id='verify_'+user_id 幂等 —— submitVerify 已发过则
 *       rewarded=false 不重发，奖励值读 coin_verify_reward 配置）。
 *       P9 起目标若是主理人 / 管理员则保留原 role（实名不覆盖任命身份，与 cloud 同义）。
 * 驳回：verify_status=3 + verify_remark 必填（用户可见驳回原因，修正后重提即自动通过）。
 */
function auditVerify(payload) {
  const p = payload || {};
  const target = db.find(T.USER, p.user_id);
  if (!target) return r.fail(r.CODE.NOT_FOUND, '用户不存在');
  if (Number(target.verify_status) !== config.VERIFY_STATUS.PENDING) {
    return r.fail(r.CODE.STATE_INVALID, '该用户没有待审核的实名申请');
  }
  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) return r.fail(r.CODE.PARAM_INVALID, '请填写驳回原因');
  if (remark.length > config.LIMITS.VERIFY_REMARK_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '驳回原因不超过 ' + config.LIMITS.VERIFY_REMARK_MAX + ' 字');
  }

  if (pass) {
    /* V2-plan.2 D6：实名奖励走规则引擎（coin_rules.verify，once=true 引擎卡幂等），
       ref_id='verify_'+user_id 与云侧 lib.grant 同键 */
    const g = rules.grant(target.id, 'verify', 'verify_' + target.id);
    /* P9：role 仅普通用户提为 owner —— 主理人/管理员实名通过保留原身份（与 cloud 同义） */
    const higher = ['host', 'super_admin', 'property_admin'].indexOf(target.role) > -1;
    db.update(T.USER, target.id, {
      verify_status: config.VERIFY_STATUS.PASSED,
      verified: 1,
      role: higher ? target.role : 'owner',
      verify_remark: '',
      verify_time: Date.now()
    });
    const done = db.find(T.USER, target.id);
    return r.ok(Object.assign(safe(done), {
      coins: Number(done.coins) || 0,
      rewarded: !!(g && g.granted)
    }));
  }

  const rejected = db.update(T.USER, target.id, {
    verify_status: config.VERIFY_STATUS.REJECTED,
    verify_remark: remark
  });
  return r.ok(safe(rejected || target));
}

/**
 * 提交业主认证（mock 无 OCR：一律转人工审核，与 cloud 的降级路径一致）。
 * payload: { bill, doc_types, community_id, building_room }
 */
function submitOwnerVerify(payload) {
  const userId = store.getUserId();
  const me = userId ? db.find(T.USER, userId) : null;
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const p = payload || {};
  const bill = String(p.bill || '').trim();
  const docTypes = (Array.isArray(p.doc_types) ? p.doc_types : [])
    .map(function (s) { return String(s).slice(0, 20); }).filter(Boolean).slice(0, 4);
  const cid = String(p.community_id || me.community_id || '').trim();
  const room = String(p.building_room || me.building_room || '').trim();
  if (!bill) return r.fail(r.CODE.PARAM_INVALID, '请上传物业缴费单照片');
  if (!docTypes.length) return r.fail(r.CODE.PARAM_INVALID, '请选择凭证类型（至少 1 项）');
  if (!cid) return r.fail(r.CODE.PARAM_INVALID, '请先选择需要认证的小区');
  if (room.length > config.LIMITS.BUILDING_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '房号不超过 ' + config.LIMITS.BUILDING_MAX + ' 个字');
  }
  if (Number(me.owner_status) === config.VERIFY_STATUS.PENDING) {
    return r.fail(r.CODE.STATE_INVALID, '业主认证审核中，请耐心等待');
  }
  /* V4 按小区隔离：仅当前申请小区已认证才拦，其他小区认证过需重新认证（与 cloud 同源） */
  if (isOwnerIn(me, cid)) {
    return r.fail(r.CODE.STATE_INVALID, '该小区已完成业主认证，无需重复提交');
  }
  const comm = COMM.LIST.filter(function (c) { return String(c.id) === cid; })[0];
  if (!comm) return r.fail(r.CODE.NOT_FOUND, '所选小区不存在，请重新选择');

  const verified = ownerVerifiedComms(me);   /* 历史认证保留，通过后追加（mock 无 OCR 一律转人工） */
  const done = db.update(T.USER, me.id, {
    owner_status: config.VERIFY_STATUS.PENDING,
    owner_verified: 0,
    verified_communities: verified,
    owner_bill: bill,
    owner_doc_types: docTypes,
    owner_community_id: cid,
    owner_building_room: room,
    owner_ocr_text: '',
    owner_match: 'manual',
    owner_submit_time: Date.now(),
    owner_verify_time: null,
    owner_remark: ''
  });
  return r.ok(Object.assign(safe(done), { auto_passed: false, community_name: comm.name || '' }));
}

/** 业主认证审核队列（管理端）。query: { status(默认 1 待审核), page, pageSize } */
function listOwnerVerify(query) {
  const q = query || {};
  const status = q.status === undefined ? config.VERIFY_STATUS.PENDING : Number(q.status);
  const rows = db.filter(T.USER, function (u) {
    return Number(u.owner_status) === status;
  }).sort(function (a, b) {
    return (b.owner_submit_time || b.update_time || 0) - (a.owner_submit_time || a.update_time || 0);
  });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (u) {
    const comm = COMM.LIST.filter(function (c) { return String(c.id) === String(u.owner_community_id || ''); })[0];
    return {
      user_id: u.id,
      nickName: u.nickName || '',
      avatar: u.avatar || '',
      community_id: u.owner_community_id || '',
      community_name: comm ? (comm.name || '') : '',
      building_room: u.owner_building_room || '',
      bill: u.owner_bill || '',
      bill_url: u.owner_bill || '',   /* mock 图片即本地路径，可直接展示（与 cloud 出口同键） */
      ocr_text: u.owner_ocr_text || '',
      match: u.owner_match || 'manual',
      owner_status: Number(u.owner_status) || 0,
      owner_remark: u.owner_remark || '',
      submit_time: u.owner_submit_time || u.update_time || 0
    };
  });
  return r.ok(res);
}

/** 人工处置业主认证。payload: { user_id, pass, remark } */
function auditOwnerVerify(payload) {
  const p = payload || {};
  const target = db.find(T.USER, p.user_id);
  if (!target) return r.fail(r.CODE.NOT_FOUND, '用户不存在');
  if (Number(target.owner_status) !== config.VERIFY_STATUS.PENDING) {
    return r.fail(r.CODE.STATE_INVALID, '该用户没有待审核的业主认证');
  }
  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) return r.fail(r.CODE.PARAM_INVALID, '请填写驳回原因');
  if (remark.length > config.LIMITS.VERIFY_REMARK_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '驳回原因不超过 ' + config.LIMITS.VERIFY_REMARK_MAX + ' 字');
  }
  const verifiedNext = ownerVerifiedComms(target);
  if (pass) {
    const cid = String(target.owner_community_id || target.community_id || '');
    if (cid && verifiedNext.indexOf(cid) === -1) verifiedNext.push(cid);
  }
  const updated = db.update(T.USER, target.id, {
    owner_status: pass ? config.VERIFY_STATUS.PASSED : config.VERIFY_STATUS.REJECTED,
    owner_verified: pass ? 1 : 0,
    verified_communities: verifiedNext,
    owner_remark: pass ? '' : remark,
    owner_verify_time: Date.now(),
    owner_match: 'manual'
  });
  return r.ok(safe(updated || target));
}

/** 当前生效的管控记录 */
function checkControl(userId) {
  refreshControls();
  const rows = db.filter(T.CONTROL, function (c) {
    return String(c.user_id) === String(userId) && c.status === config.CONTROL_STATUS.EFFECTIVE;
  });
  let banned = false;
  let limited = false;
  let reason = '';
  let control = null;
  rows.forEach(function (c) {
    if (c.type === config.CONTROL_TYPE.BAN) { banned = true; control = c; }
    else { limited = true; if (!control) control = c; }
    if (!reason) reason = c.reason;
  });
  return r.ok({
    banned: banned,
    limited: limited,
    blocked: banned || limited,
    reason: reason,
    control: control,
    tip: banned ? '您已被限制使用本模块，如有疑问请通过举报入口申诉。'
      : limited ? '您当前处于限制发布期，暂不能发布新内容。' : ''
  });
}

/** 信用状态：评价均分 + 管控历史推导 */
function getCredit(userId) {
  refreshControls();
  const evals = db.filter(T.EVALUATE, function (e) {
    return String(e.to_user_id) === String(userId) && e.status === 'pass';
  });
  let sum = 0;
  evals.forEach(function (e) { sum += Number(e.score) || 0; });
  const avg = evals.length ? util.round2(sum / evals.length) : 0;

  const controls = db.filter(T.CONTROL, function (c) { return String(c.user_id) === String(userId); });
  const effective = controls.filter(function (c) { return c.status === config.CONTROL_STATUS.EFFECTIVE; });
  const banned = effective.some(function (c) { return c.type === config.CONTROL_TYPE.BAN; });

  let credit = config.CREDIT.GOOD;
  if (banned) credit = config.CREDIT.LIMITED;
  else if (effective.length) credit = config.CREDIT.LIMITED;
  /* 无评价不判违规：count=0 时 avg=0 会命中 avg<4，必须限定 evals.length>0 才看均分
     （dev-plan：良好 = 无违规且均分≥4 或无评价），否则新用户凭空挂「有违规记录」角标 */
  else if (controls.length || (evals.length && avg < 4)) credit = config.CREDIT.VIOLATION;

  return r.ok({
    user_id: userId,
    score: avg,
    count: evals.length,
    credit: credit,
    creditText: config.CREDIT_TEXT[credit],
    violation_count: controls.length,
    good_rate: evals.length ? util.round2(evals.filter(function (e) { return e.score >= 4; }).length / evals.length * 100) : 0
  });
}

/** 管理端：对用户下管控 */
function control(payload) {
  const userId = payload.user_id;
  const target = db.find(T.USER, userId);
  if (!target) return r.fail(r.CODE.NOT_FOUND, '用户不存在');
  if (!config.CONTROL_TYPE_TEXT[payload.type]) return r.fail(r.CODE.PARAM_INVALID, '管控类型不合法');
  const days = parseInt(payload.days, 10) || 7;
  const now = Date.now();
  const row = db.insert(T.CONTROL, {
    user_id: userId,
    nickName: target.nickName,
    type: payload.type,
    reason: payload.reason || '',
    report_id: payload.report_id || '',
    operator_id: payload.operator_id || '',
    start_time: now,
    end_time: payload.type === config.CONTROL_TYPE.BAN ? 0 : now + days * DAY,
    status: config.CONTROL_STATUS.EFFECTIVE,
    release_time: 0,
    release_operator_id: '',
    release_remark: ''
  }, 'CT');
  return r.ok(row);
}

function releaseControl(payload) {
  const c = db.find(T.CONTROL, payload.control_id);
  if (!c) return r.fail(r.CODE.NOT_FOUND, '管控记录不存在');
  if (c.status !== config.CONTROL_STATUS.EFFECTIVE) return r.fail(r.CODE.STATE_INVALID, '该记录已解除');
  const row = db.update(T.CONTROL, c.id, {
    status: config.CONTROL_STATUS.RELEASED,
    release_time: Date.now(),
    release_operator_id: payload.operator_id || '',
    release_remark: payload.remark || '管理员手动解除'
  });
  return r.ok(row);
}

function listControls(userId) {
  refreshControls();
  const rows = db.filter(T.CONTROL, function (c) {
    return !userId || String(c.user_id) === String(userId);
  }).sort(function (a, b) { return b.create_time - a.create_time; });
  return r.ok(rows);
}

function listUsers(query) {
  const kw = String((query && query.keyword) || '').trim();
  let rows = db.all(T.USER);
  if (kw) {
    rows = rows.filter(function (u) {
      return u.nickName.indexOf(kw) > -1 || u.phone.indexOf(kw) > -1;
    });
  }
  rows = rows.slice().sort(function (a, b) { return a.create_time - b.create_time; });
  const page = (query && query.page) || 1;
  const pageSize = (query && query.pageSize) || config.LIMITS.PAGE_SIZE;
  const res = db.paginate(rows, page, pageSize);
  res.list = res.list.map(safe);
  return r.ok(res);
}

/* ================= 邻居主页与关注（P3，user-home 页） ================= */

/** verified 语义对齐 P2：字段缺省视为已实名（兼容存量用户），0 才是未实名 */
function verifiedOf(u) {
  return u.verified === 0 ? 0 : 1;
}

/** 业主认证语义：owner_verified=1 或历史数据 owner_status=2（已通过）都算已认证 */
function ownerVerifiedOf(u) {
  if (u.owner_verified === 1 || u.owner_verified === true) return 1;
  return Number(u.owner_status) === config.VERIFY_STATUS.PASSED ? 1 : 0;
}

/** 五维行为统计（funTags 输入）。dazi 表 P5 落地，现阶段空表计 0，结构与 cloud countOf 对齐 */
function countOf(userId) {
  return {
    feed: db.count(T.FEED, function (f) {
      return String(f.user_id) === String(userId) && f.status === 'online';
    }),
    swap: db.count(T.RECORD, function (r) {
      return String(r.from_user_id) === String(userId) && r.status === 'done';
    }) + db.count(T.RECORD, function (r) {
      return String(r.to_user_id) === String(userId) && r.status === 'done';
    }),
    dazi: db.count(T.DAZI_POST, function (p) {
      return String(p.user_id) === String(userId) && p.status === 'online';
    }),
    want: db.count(T.WANT, function (p) { return String(p.user_id) === String(userId); }),
    news: db.count(T.NEWS, function (n) {
      return String(n.user_id) === String(userId) && n.status === 'published';
    })
  };
}

/** 邻居主页。参数：userId（目标用户 id） */
function getUserHome(userId) {
  const meId = store.getUserId();
  if (!meId || !db.find(T.USER, meId)) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const target = db.find(T.USER, userId);
  if (!target) return r.fail(r.CODE.NOT_FOUND, '邻居不存在');

  const counts = countOf(userId);
  const followed = !!db.findOne(T.FOLLOW, function (f) {
    return String(f.follower_id) === String(meId) && String(f.following_id) === String(userId);
  });
  const followCount = db.count(T.FOLLOW, function (f) {
    return String(f.follower_id) === String(userId);
  });
  const fansCount = db.count(T.FOLLOW, function (f) {
    return String(f.following_id) === String(userId);
  });

  return r.ok({
    user: {
      id: target.id,
      nickName: target.nickName || '热心邻居',
      avatar: target.avatar || '',
      role: target.role || 'user',
      verified: verifiedOf(target),
      owner_verified: ownerVerifiedOf(target),
      community_id: target.community_id || ''
    },
    coins: Number(target.coins) || 0,
    stats: {
      coins: Number(target.coins) || 0,
      feed: counts.feed,
      swap: counts.swap,
      dazi: counts.dazi
    },
    tags: funtags.funTags(counts),
    followed: followed,
    follow_count: followCount,
    fans_count: fansCount
  });
}

/** 列表行：只暴露列表页需要的公开字段 */
function followUserRow(u) {
  return {
    id: u.id,
    nickName: u.nickName || '热心邻居',
    avatar: u.avatar || '',
    role: u.role || 'user',
    verified: verifiedOf(u),
    owner_verified: ownerVerifiedOf(u),
    community_id: u.community_id || ''
  };
}

/** 我的关注列表（当前登录用户关注的人） */
function listFollowing() {
  const meId = store.getUserId();
  if (!meId || !db.find(T.USER, meId)) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const rows = db.filter(T.FOLLOW, function (f) {
    return String(f.follower_id) === String(meId);
  }).sort(function (a, b) {
    return String(b.create_time || '').localeCompare(String(a.create_time || ''));
  });
  const list = [];
  rows.forEach(function (f) {
    const u = db.find(T.USER, f.following_id);
    if (u) list.push(followUserRow(u));
  });
  return r.ok({ list: list, total: list.length });
}

/** 我的粉丝列表（关注当前登录用户的人），并标记我是否已回关 */
function listFans() {
  const meId = store.getUserId();
  if (!meId || !db.find(T.USER, meId)) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const rows = db.filter(T.FOLLOW, function (f) {
    return String(f.following_id) === String(meId);
  }).sort(function (a, b) {
    return String(b.create_time || '').localeCompare(String(a.create_time || ''));
  });
  const list = [];
  rows.forEach(function (f) {
    const u = db.find(T.USER, f.follower_id);
    if (!u) return;
    const row = followUserRow(u);
    row.following = !!db.findOne(T.FOLLOW, function (x) {
      return String(x.follower_id) === String(meId) && String(x.following_id) === String(u.id);
    });
    list.push(row);
  });
  return r.ok({ list: list, total: list.length });
}

/** 关注 / 取消关注。参数：userId（目标用户 id） */
function toggleFollow(userId) {
  const meId = store.getUserId();
  const me = meId ? db.find(T.USER, meId) : null;
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const target = db.find(T.USER, userId);
  if (!target) return r.fail(r.CODE.NOT_FOUND, '邻居不存在');
  if (String(userId) === String(me.id)) return r.fail(r.CODE.PARAM_INVALID, '不能关注自己');

  const exist = db.findOne(T.FOLLOW, function (f) {
    return String(f.follower_id) === String(me.id) && String(f.following_id) === String(userId);
  });
  if (exist) {
    db.remove(T.FOLLOW, exist.id);
    return r.ok({ following: false });
  }
  db.insert(T.FOLLOW, {
    follower_id: me.id,
    follower_nickName: me.nickName || '',
    following_id: userId,
    following_nickName: target.nickName || ''
  }, 'FLW');
  return r.ok({ following: true });
}

module.exports = {
  getById: getById,
  listByIds: listByIds,
  sendSmsCode: sendSmsCode,
  loginByWechat: loginByWechat,
  loginByPhone: loginByPhone,
  loginByPassword: loginByPassword,
  touch: touch,
  syncFromHost: syncFromHost,
  update: update,
  agreeDisclaimer: agreeDisclaimer,
  listCommunities: listCommunities,
  bindComms: bindComms,
  submitVerify: submitVerify,
  listVerify: listVerify,
  auditVerify: auditVerify,
  submitOwnerVerify: submitOwnerVerify,
  listOwnerVerify: listOwnerVerify,
  auditOwnerVerify: auditOwnerVerify,
  checkControl: checkControl,
  getCredit: getCredit,
  control: control,
  releaseControl: releaseControl,
  listControls: listControls,
  listUsers: listUsers,
  getUserHome: getUserHome,
  toggleFollow: toggleFollow,
  listFollowing: listFollowing,
  listFans: listFans,
  safe: safe
};
