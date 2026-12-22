/**
 * 云函数公共运行时 —— 单一事实源
 *
 * 云函数各自独立部署、无法互相 require，所以本目录的 lib.js / codes.js / enums.js
 * 由 scripts/sync-cloud-lib.js 复制到 12 个云函数目录下。改公共逻辑只改这里，然后：
 *   node scripts/sync-cloud-lib.js
 * 手改各函数目录下的副本会在下次同步时被覆盖，且会被 --check 判定为漂移。
 *
 * ── 三条硬约定 ────────────────────────────────────────────
 * 1. action 形如 'goods.list'，与客户端 adapters/cloud/index.js 的 ROUTES 表严格对应，
 *    由 scripts/check-cloud-routes.js 做双向对齐断言（任一侧新增/改名都会被拦住）。
 * 2. 集合文档沿用客户端的 snake_case 字段（dev-plan-v2 §2.1：MySQL 表 1:1 映射到集合），
 *    因此云函数只需把 _id 映射回 id，返回的 data 就能直接喂给 services 层，无需字段翻译。
 * 3. handler 只返回**纯数据**，失败一律 throw biz(code, msg)。
 *    不要在 handler 里 return fail(...)：createApp 靠返回值是否为包装对象来区分，
 *    混用会让「返回了一个恰好带 ok 字段的业务对象」被误判成响应包装。
 *
 * ── 一期查询策略（刻意的取舍）────────────────────────────
 * 云数据库的 where 不支持函数谓词，关键词搜索与 LBS 半径过滤无法整体下推。
 * 一期先用「按可索引字段（status / community_id / user_id / geo_key）取回候选集，
 * 再在函数内做过滤、排序、分页」，与 adapters/mock 的算法逐行对齐，
 * 这样 scripts/check-cloud-routes.js 能对同一份种子数据做 mock↔cloud 结果比对。
 * LBS 走 gridKey/geoNeighbors 网格收窄（见下），关键词走 db.RegExp 下推——
 * 这两个都是云数据库原生能力，不碰 aggregate / GeoPoint（沙箱刻意禁用）。
 * 真要做大半径地理检索时再改 aggregate + GeoPoint geoNear，
 * 届时只需改各 handler 内部，action 契约与返回结构不变。
 */
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;

const codes = require('./codes');
const enums = require('./enums');

const CODE = codes.CODE;
const COLL = enums.COLL;
const LIMITS = enums.LIMITS;
const COMMUNITY = enums.COMMUNITY;

/* ==================== 返回包装 ==================== */

/**
 * 打上不可枚举的 wrapped 标记，createApp 据此识别「handler 已经返回了完整包装」。
 * 用不可枚举属性是为了让它不出现在 JSON 序列化结果里，客户端拿到的结构保持干净。
 */
function markWrapped(res) {
  Object.defineProperty(res, 'wrapped', { value: true, enumerable: false });
  return res;
}

function msgOf(code, custom) {
  return custom || codes.MSG[code] || '操作失败';
}

/** 成功包装，与 core/util.js 的 ok() 结构一致 */
function ok(data, m) {
  return markWrapped({
    ok: true,
    code: CODE.OK,
    data: data === undefined ? null : data,
    msg: m || 'success'
  });
}

/** 失败包装，与 core/util.js 的 fail() 结构一致 */
function fail(code, m, data) {
  return markWrapped({
    ok: false,
    code: code || CODE.SYSTEM_ERROR,
    msg: msgOf(code, m),
    data: data === undefined ? null : data
  });
}

/**
 * 构造业务异常。用法：throw biz(CODE.NOT_FOUND, '闲置帖不存在或已下架')
 * 比每处 return fail(...) 可靠：深层嵌套的分支不会漏掉错误处理。
 */
function biz(code, m) {
  const e = new Error(msgOf(code, m));
  e.code = code || CODE.SYSTEM_ERROR;
  e.biz = true;
  return e;
}

/* ==================== 数值与坐标工具 ==================== */
/* 与 core/util.js、core/location.js 逐行对齐；
   等价性由 scripts/check-cloud-routes.js 用数值断言守住，改一侧必须同步另一侧。 */

function round2(n) {
  const v = Math.round(Number(n) * 100) / 100;
  return isNaN(v) ? 0 : v;
}

function clamp(num, min, max) {
  const n = Number(num);
  if (isNaN(n)) { return min; }
  return Math.min(max, Math.max(min, n));
}

function isValidCoords(longitude, latitude) {
  const lng = Number(longitude);
  const lat = Number(latitude);
  if (isNaN(lng) || isNaN(lat)) { return false; }
  if (lng === 0 && lat === 0) { return false; }
  if (lng < -180 || lng > 180) { return false; }
  if (lat < -90 || lat > 90) { return false; }
  return true;
}

const EARTH_RADIUS_KM = 6371.0088;

function toRad(d) {
  return d * Math.PI / 180;
}

/** Haversine 球面距离，单位 km；坐标非法返回 -1 */
function haversine(lng1, lat1, lng2, lat2) {
  if (!isValidCoords(lng1, lat1) || !isValidCoords(lng2, lat2)) { return -1; }
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return round2(EARTH_RADIUS_KM * c);
}

function distanceText(km) {
  if (km === null || km === undefined || km < 0) { return '距离未知'; }
  if (km < 1) { return Math.round(km * 1000) + 'm'; }
  return round2(km) + 'km';
}

/**
 * 网格分桶 key（cell 单位「度」，默认 0.01° ≈ 1.02km × 1.11km）。
 * 与 core/location.js gridKey 逐行等价（落库的 geo_key 由 scripts/build-communities.js 生成）。
 * 用途见文件头「一期查询策略」：where 不支持函数谓词、沙箱又禁用 aggregate + GeoPoint，
 * LBS 只能靠网格键 in 收窄候选集，再在函数内 haversine 精排。
 */
function gridKey(longitude, latitude, cell) {
  const c = cell || 0.01;
  return Math.floor(Number(longitude) / c) + ':' + Math.floor(Number(latitude) / c);
}

/** 3×3 邻域网格键，覆盖约 ±1.5km；放大到 3km 会突破 findAll 的 1000 条上限 */
function geoNeighbors(longitude, latitude, cell) {
  const c = cell || 0.01;
  const gx = Math.floor(Number(longitude) / c);
  const gy = Math.floor(Number(latitude) / c);
  const out = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) { out.push((gx + dx) + ':' + (gy + dy)); }
  }
  return out;
}

/**
 * 转义正则元字符。用户输入的关键词要拼进 db.RegExp，
 * 不转义的话搜「A(1)」会被当成捕获组、「.」会匹配任意字符，甚至直接抛非法正则。
 */
function escapeRe(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 云函数容器的 TZ 不保证是 Asia/Shanghai（不同运行时/地域可能是 UTC），
 * 而 new Date().getHours() / setHours() 都按容器本地时区解释。
 * 直接照抄 core/util.js 的写法会让「今日发布限额」的时间窗偏 8 小时，
 * 所以这里统一用「加偏移 + getUTC*」读取东八区墙上时间，与运行环境 TZ 无关。
 */
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function cstParts(ts) {
  const d = new Date(Number(ts) + CST_OFFSET_MS);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    da: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    s: d.getUTCSeconds()
  };
}

/** 时间戳格式化为 YYYY-MM-DD HH:mm（与 core/util.js formatTime 同形） */
function formatTime(ts, withSecond) {
  if (!ts) { return ''; }
  if (isNaN(new Date(Number(ts)).getTime())) { return ''; }
  const p = cstParts(ts);
  const base = p.y + '-' + pad2(p.mo) + '-' + pad2(p.da) + ' ' + pad2(p.h) + ':' + pad2(p.mi);
  return withSecond ? base + ':' + pad2(p.s) : base;
}

/** 仅日期 YYYY-MM-DD */
function formatDate(ts) {
  if (!ts) { return ''; }
  if (isNaN(new Date(Number(ts)).getTime())) { return ''; }
  const p = cstParts(ts);
  return p.y + '-' + pad2(p.mo) + '-' + pad2(p.da);
}

/** 相对时间：刚刚 / x分钟前 / x小时前 / x天前 / 日期 */
function timeAgo(ts) {
  if (!ts) { return ''; }
  const diff = Date.now() - Number(ts);
  if (diff < 0) { return formatTime(ts); }
  const min = 60 * 1000;
  const hour = 60 * min;
  if (diff < min) { return '刚刚'; }
  if (diff < hour) { return Math.floor(diff / min) + '分钟前'; }
  if (diff < DAY_MS) { return Math.floor(diff / hour) + '小时前'; }
  if (diff < 7 * DAY_MS) { return Math.floor(diff / DAY_MS) + '天前'; }
  return formatDate(ts);
}

/** 当天 0 点时间戳（东八区） */
function startOfToday() {
  const shifted = Date.now() + CST_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS - CST_OFFSET_MS;
}

/* ==================== 标识与手机号 ==================== */

/**
 * 业务主键生成。格式与 core/util.js genId 完全一致（PREFIX_时间36_序号_随机），
 * 这样 seed 数据与云函数运行时写入的数据在后台列表里长得一样，便于排查。
 *
 * idSeq 是容器实例内的自增计数，冷启动会归零；靠「毫秒时间戳 + 3 位随机」兜住并发，
 * 同一毫秒内碰撞概率 1/1000。真要严格唯一得换数据库自增，一期不值得。
 */
let idSeq = 0;

function genId(prefix) {
  idSeq += 1;
  const rand = Math.floor(Math.random() * 1000);
  return (prefix || 'ID') + '_' + Date.now().toString(36) + '_' + idSeq + '_' + rand;
}

function isPhone(v) {
  return /^1[3-9]\d{9}$/.test(String(v || '').trim());
}

/** 手机号脱敏展示 138****8000（与 core/util.js maskPhone 同形） */
function maskPhone(v) {
  const s = String(v || '');
  if (s.length !== 11) { return s; }
  return s.slice(0, 3) + '****' + s.slice(7);
}

/**
 * 用户已认证（业主）的小区 id 列表。
 *
 * V4 起业主认证按小区隔离：users.verified_communities 是事实源；
 * 存量数据（改造前通过的）没有该字段，按「原认证小区」回落——
 * 认证申请时落下的 owner_community_id 即原小区，再兜底 community_id。
 * 所有「是否业主」判定一律经本函数取列表，不再直读 owner_verified。
 */
function ownerVerifiedComms(u) {
  if (!u) { return []; }
  if (Array.isArray(u.verified_communities)) {
    return u.verified_communities.map(String).filter(Boolean);
  }
  if (u.owner_verified === 1 || u.owner_verified === true) {
    const legacy = String(u.owner_community_id || u.community_id || '');
    return legacy ? [legacy] : [];
  }
  return [];
}

/** 用户在指定小区是否已认证业主（按小区隔离，见 ownerVerifiedComms） */
function isOwnerIn(u, communityId) {
  const cid = String(communityId || '');
  if (!cid) { return false; }
  return ownerVerifiedComms(u).indexOf(cid) > -1;
}

/**
 * 输出给前端的用户对象：剔除密码哈希与内部字段。
 * 与 mock/user.js 的 safe() 对齐（那边删 password + id_card），这里额外删 _openid ——
 * mock 的行本来就没有这个字段，删掉才能让 mock↔cloud 结果比对不因多一个键而失败。
 * login / user / admin 三个云函数都要返回用户对象，故收在公共层。
 * P7 实名：证件号原文只允许出现在审核队列出口（user.listVerify），
 * 其余一律不出库，缺省补 id_card_mask 与 mock 侧 safe() 同形。
 *
 * 业主认证派生：owner_verified 不再是存储事实，输出时按「当前小区 ∈ 已认证列表」
 * 实时计算（verified_communities 透出给前端兜底展示）。登录、切换小区
 * （bindComms）、认证提交/审核的返回档案都经过这里，因此前端 9 处
 * owner_verified 判定点无需各自改造，读到的即「当前小区」口径。
 */
function safeUser(u) {
  if (!u) { return null; }
  const o = Object.assign({}, u);
  delete o.password;
  delete o._openid;
  if (o.id_card !== undefined) {
    o.id_card_mask = o.id_card_mask || maskIdCard(o.id_card);
    delete o.id_card;
  }
  const verified = ownerVerifiedComms(o);
  o.verified_communities = verified;
  o.owner_verified = (o.community_id && verified.indexOf(String(o.community_id)) > -1) ? 1 : 0;
  return o;
}

/** 身份证号脱敏：保留前 3 后 4（与 mock/user.js maskIdCard 同形） */
function maskIdCard(v) {
  const s = String(v || '');
  if (s.length < 8) { return s ? '***' : ''; }
  return s.slice(0, 3) + '***********' + s.slice(-4);
}

/* ==================== 文档映射 ==================== */

/**
 * 云数据库文档 → 客户端行结构：_id 映射为 id，其余字段原样保留。
 * 保留 _openid 等内部字段无害（页面只取自己认识的字段），
 * 而删字段有风险（管理后台审计需要），故只做加法不做减法。
 */
function pub(doc) {
  if (!doc) { return null; }
  const out = {};
  Object.keys(doc).forEach(function (k) {
    if (k === '_id') { out.id = doc[k]; } else { out[k] = doc[k]; }
  });
  /* id 只能是文档真实主键 _id。历史行若残留业务 id 字段（旧版 add 未剔除），
     上面的遍历会按字段顺序把它覆盖回来，前端拿着这个假 id 去查详情就是
     「不存在或已删除」。这里统一以 _id 为准，_id 缺失时才回退到 id 字段。 */
  if (doc._id !== undefined && doc._id !== null && doc._id !== '') { out.id = doc._id; }
  if (out.id === undefined) { out.id = ''; }
  return out;
}

function pubList(rows) {
  return (rows || []).map(pub);
}

/* 冷启动标记：云函数日志里看到这行 = 含「getOne id 兜底」修复的代码已生效。
 * 排障口诀：详情 404 且日志无此行 → 云函数没部署到位；有此行仍 404 → 看「详情未命中」日志里的 id。 */
console.log('[cloud:lib] 已加载（含 getOne id 兜底 / 详情404修复）');

/** 写入时剔除客户端不该控制的字段，防止越权改写归属与统计 */
function strip(doc, extra) {
  const out = Object.assign({}, doc || {});
  const banned = ['_id', 'id', '_openid'].concat(extra || []);
  banned.forEach(function (k) { delete out[k]; });
  return out;
}

/* ==================== 数据访问 ==================== */

function coll(key) {
  return db.collection(COLL[key] || key);
}

/** 取单条；不存在返回 null（云数据库 doc().get() 对不存在的 id 会抛错，必须吞掉） */
async function getOne(key, id) {
  if (!id) { return null; }
  let row = null;
  try {
    const res = await coll(key).doc(id).get();
    row = pub(res.data);
  } catch (e) {
    row = null;
  }
  /* 历史数据纠偏兜底：旧版 add 曾把业务 id（FEED_xxx/G_xxx…）写进普通 id 字段、
     _id 由数据库自动生成，两者不一致 —— 老列表/分享卡把业务 id 递过来时
     doc() 按 _id 查必落空，表现为「动态/闲置不存在或已删除」。
     这里按 id 字段再反查一次，命中即认：新数据两条路径返回同一行，无副作用。 */
  if (!row) {
    try {
      row = await findOne(key, { id: id });
    } catch (e2) {
      row = null;
    }
  }
  return row;
}

/** 按条件取第一条 */
async function findOne(key, where) {
  const res = await coll(key).where(where || {}).limit(1).get();
  return res.data && res.data.length ? pub(res.data[0]) : null;
}

/** 按条件取全部（一期上限 1000，超出说明该改用 aggregate 了） */
async function findAll(key, where, orderBy, limit) {
  let q = coll(key).where(where || {});
  if (orderBy) { q = q.orderBy(orderBy.field, orderBy.dir || 'desc'); }
  const res = await q.limit(limit || 1000).get();
  return pubList(res.data);
}

/**
 * 用 users 最新昵称 / 头像 / 身份覆盖帖子里的发布人快照。
 * 帖子发布时把 nickName 落成了快照，用户改昵称后历史内容不跟着变；
 * 列表与详情读出来时统一回填一次，即可做到「改昵称，历史帖子同步展示新昵称」。
 * 只覆盖展示字段，不动 user_id；查不到用户时保留原快照。
 * 内嵌评论（feeds.comments / daziPosts.comments）的昵称同样回填。
 * @param {Array} rows 帖子行数组（原地修改并返回）
 */
async function hydrateAuthors(rows) {
  const list = rows || [];
  const ids = [];
  list.forEach(function (r) {
    const id = r && r.user_id ? String(r.user_id) : '';
    if (id && ids.indexOf(id) === -1) { ids.push(id); }
    [].concat((r && r.comments) || []).forEach(function (c) {
      const cid = c && c.user_id ? String(c.user_id) : '';
      if (cid && ids.indexOf(cid) === -1) { ids.push(cid); }
    });
  });
  if (!ids.length) { return list; }

  const map = {};
  /* in 查询按 10 个一批，避免单次条件过长；失败只记录日志、保留快照。
     ⚠️ users 行的业务主键就是 _id（add 写入时 id 被 strip 剔除），不能按 id 字段查。 */
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10);
    try {
      const res = await coll('users').where({ _id: _.in(batch) }).limit(1000).get();
      pubList(res.data).forEach(function (u) { map[String(u.id)] = u; });
    } catch (e) {
      console.error('[cloud:lib] 昵称回填失败', e && e.message);
    }
  }

  list.forEach(function (r) {
    const u = map[String((r && r.user_id) || '')];
    if (u) {
      r.nickName = u.nickName || r.nickName;
      r.avatar = u.avatar || r.avatar;
      r.role = u.role || r.role;
      r.verified = u.verified === 0 ? 0 : 1;
      /* 业主角标按「内容所属小区」判定（V4 按小区隔离）：
         帖子行是 community_id，动态行是 comms[0]（发布时落的归属），
         两者都取不到时（异常数据）不展示角标，宁缺勿错。 */
      r.owner_verified = isOwnerIn(u, r.community_id || ((r.comms && r.comms[0]) || '')) ? 1 : 0;
    }
    [].concat((r && r.comments) || []).forEach(function (c) {
      const cu = map[String((c && c.user_id) || '')];
      if (!cu) { return; }
      c.nickName = cu.nickName || c.nickName;
      c.avatar = cu.avatar || c.avatar;
    });
  });
  return list;
}

/** 候选集内做内存分页，返回结构与 adapters/mock/db.js 的 paginate 完全一致 */
function paginate(rows, page, pageSize) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const size = Math.max(1, parseInt(pageSize, 10) || LIMITS.PAGE_SIZE);
  const list = rows || [];
  const total = list.length;
  const start = (p - 1) * size;
  const slice = list.slice(start, start + size);
  return { list: slice, total: total, page: p, pageSize: size, hasMore: start + slice.length < total };
}

/**
 * 新增，返回带 id 的完整行。
 *
 * @param {Object} opts.openid 显式写入 _openid。
 *   云函数写库**不会**自动补 _openid（那是小程序端直连写库的行为），
 *   而 ctx.loadUser() 靠 findOne('users', {_openid}) 认人，
 *   漏了这个字段会导致用户注册成功却永远「未登录」。
 *   strip() 之所以把 _openid 列为禁改字段，是防客户端伪造归属；
 *   服务端要写必须走这个显式参数，语义上一眼能看出是谁在赋权。
 * @param {String} opts.id 指定文档 _id。users 需要 id === user_id
 *   （mock 同时写这两个字段，客户端各处混用），只能建库时就定死主键。
 */
async function add(key, doc, opts) {
  const o = opts || {};
  const now = Date.now();
  const data = Object.assign({}, strip(doc), { create_time: now, update_time: now });
  if (o.openid) { data._openid = o.openid; }
  if (o.id) { data._id = o.id; }
  const res = await coll(key).add({ data: data });
  return pub(Object.assign({}, data, { _id: res._id }));
}

/** 按 id 更新并自动补 update_time，返回更新后的行；不存在返回 null。
 * realId 纠偏：入参可能是旧版数据的业务 id（≠ _id），getOne 兜底已解析出
 * 真实主键，统一用它落 update，历史脏行也能被点赞/删除。 */
async function patch(key, id, data) {
  const before = await getOne(key, id);
  if (!before) { return null; }
  const realId = before.id || id;
  await coll(key).doc(realId).update({ data: Object.assign({}, strip(data), { update_time: Date.now() }) });
  return getOne(key, realId);
}

async function remove(key, id) {
  const row = await getOne(key, id);
  if (!row) { return false; }
  await coll(key).doc(row.id || id).remove();
  return true;
}

/**
 * 重新绑定 users 行的 _openid —— 全项目只允许 login 云函数调用。
 *
 * 不给 patch() 加一个「允许写 _openid」的开关，而是单开一个函数，
 * 是为了让「谁能改写身份归属」在代码里只有一个出口：
 * 审计时 grep bindOpenid 就能列全部调用点，不用去追每个 patch 的 opts。
 */
async function bindOpenid(userId, openid) {
  if (!userId || !openid) { return null; }
  await coll('users').doc(userId).update({
    data: { _openid: openid, update_time: Date.now() }
  });
  return getOne('users', userId);
}

/** 计数原子自增，避免读改写竞态（申请数、浏览数、收藏数）。
 * 先解析真实主键（兼容历史业务 id），行不存在时静默返回 null（调用方各自兜底） */
async function inc(key, id, field, delta) {
  const row = await getOne(key, id);
  if (!row) { return null; }
  const step = {};
  step[field] = _.inc(delta || 1);
  step.update_time = Date.now();
  return coll(key).doc(row.id || id).update({ data: step });
}

/** 数组字段的原子增删（关注列表、小区绑定）。同 inc：先纠偏真实主键 */
async function push(key, id, field, value) {
  const row = await getOne(key, id);
  if (!row) { return null; }
  const step = {};
  step[field] = _.addToSet(value);
  step.update_time = Date.now();
  return coll(key).doc(row.id || id).update({ data: step });
}

async function pull(key, id, field, value) {
  const row = await getOne(key, id);
  if (!row) { return null; }
  const step = {};
  step[field] = _.pull(value);
  step.update_time = Date.now();
  return coll(key).doc(row.id || id).update({ data: step });
}

/* ==================== 柚币（唯一记账入口）==================== */

/**
 * 所有柚币变动必须走 coin 云函数（dev-plan-v2 §2.3 强约束：禁止直接改 users.coins）。
 * 三个转发入口的分工（V2-plan.2 D6）：
 *   grant(openid, rule, refId, delta?)   规则发放 —— 奖励类；失败静默（不影响主流程）
 *   spend(openid, rule, refId, cost?)    规则消耗 —— 发布/兑换扣币；失败要抛
 *                                         （余额不足必须拦住发布，静默会把帖子放出去）
 *   reward(openid, delta, reason, refId) 旧自由入口 —— V2-plan.2 起废弃，兼容保留
 * 记账失败只记日志不抛错：奖励发不出去不该让用户的核心操作（成交确认）失败。
 *
 * @param {String} rule 规则键（enums.COIN_RULES 的 key，如 'respond_success'）。
 *   数值一律由 coin 侧读 coin_rules 集合，业务代码禁止写死 delta（§2.3 强约束）。
 * @param {String} refId 业务幂等键，如 'DEAL_<recordId>'。
 *   coin 侧按 (user_id, rule, ref_id) 查重，重复发放直接返回已有流水 ——
 *   双方几乎同时点「确认成交」时，两条请求都会算出 finished=true，
 *   没有这个键就会各发一次奖励，把一次成交记成两次。
 */
async function grant(openid, rule, refId, delta) {
  if (!openid || !rule) { return null; }
  try {
    const res = await cloud.callFunction({
      name: 'coin',
      data: {
        action: 'coin.grant',
        rule: rule,
        openid: openid,
        ref_id: refId || '',
        delta: delta
      }
    });
    return res && res.result;
  } catch (e) {
    console.error('[cloud] 柚币发放失败', rule, e && e.message);
    return null;
  }
}

/** 规则消耗转发：与 grant 相反，失败必须把 coin 侧的业务码抛回调用方 */
async function spend(openid, rule, refId, cost) {
  if (!openid || !rule) { return null; }
  const res = await cloud.callFunction({
    name: 'coin',
    data: {
      action: 'coin.spend',
      rule: rule,
      openid: openid,
      ref_id: refId || '',
      cost: cost
    }
  });
  const r = res && res.result;
  if (!r || !r.ok) {
    throw biz(CODE.PARAM_INVALID, (r && r.msg) || '柚币不足，本次操作未完成');
  }
  return r;
}

/**
 * 活跃签到转发（login 云函数每次建档/静默登录时调）：
 * coin.touch 维护 activeDates + daily_login + active7。失败静默 ——
 * 签到挂了不该把登录流程拦下来。
 */
async function touch(openid) {
  if (!openid) { return null; }
  try {
    const res = await cloud.callFunction({
      name: 'coin',
      data: { action: 'coin.touch', openid: openid }
    });
    return res && res.result;
  } catch (e) {
    console.error('[cloud] 活跃签到失败', e && e.message);
    return null;
  }
}

/**
 * 旧自由发放入口（V2-plan.2 起废弃，dev-plan-v2 R11 兼容保留）。
 * 新代码禁止使用：不走规则引擎就没有 once/dailyLimit 防刷与后台可配数值。
 */
async function reward(openid, delta, reason, refId) {
  if (!openid || !delta) { return null; }
  try {
    const res = await cloud.callFunction({
      name: 'coin',
      data: {
        action: 'coin.reward',
        openid: openid,
        delta: delta,
        reason: reason || '',
        ref_id: refId || ''
      }
    });
    return res && res.result;
  } catch (e) {
    console.error('[cloud] 柚币记账失败', reason, e && e.message);
    return null;
  }
}

/* ==================== 鉴权与权限 ==================== */

/**
 * 某用户当前**真正生效**的管控记录（含惰性过期处理）。
 *
 * 不能只靠 where status=effective：限制发布是有期限的（end_time），
 * mock 侧用 refreshControls() 惰性把过期记录改成 expired。云函数没有定时任务，
 * 照抄 where 条件会让一条早已过期的限制发布永久拦住用户发帖。
 * 所以这里在内存里补一次过期判定并回写状态（回写只是让后台列表不再显示「生效中」，
 * 失败也不影响本次判定结果，下次调用会重新算）。
 */
async function effectiveControls(userId) {
  if (!userId) { return []; }
  const rows = await findAll('userControls', {
    user_id: userId,
    status: enums.CONTROL_STATUS.EFFECTIVE
  });
  const now = Date.now();
  const alive = [];
  for (let i = 0; i < rows.length; i++) {
    const c = rows[i];
    const expired = c.type === enums.CONTROL_TYPE.LIMIT_PUBLISH && c.end_time && c.end_time <= now;
    if (!expired) { alive.push(c); continue; }
    try {
      await patch('userControls', c.id, {
        status: enums.CONTROL_STATUS.EXPIRED,
        release_time: c.end_time,
        release_remark: c.release_remark || '限制期满自动解除'
      });
    } catch (e) {
      console.error('[cloud] 管控过期回写失败', e && e.message);
    }
  }
  return alive;
}

/**
 * 管理角色。与 services/user.service.js isAdmin() 的判定保持一致。
 *
 * 注意：**不认 admin_token**。那是 mock 模式下「以管理员身份继续」的本地自测标记，
 * 客户端可随意写入；云函数只信 users.role，否则 dev-plan-v2 §2.3
 * 「权限服务端强制、前端隐藏不算数」就成了一句话。
 */
const ADMIN_ROLES = ['super_admin', 'property_admin'];

/**
 * P9 社区主理人（dev-plan-v2 L231/L244-250 角色矩阵）：后台受限视图的权限判据。
 * role 词表因此扩为：user（默认）/ owner（P7 实名展示标签）/ host（本）/ ADMIN_ROLES 两种。
 * 绑定小区落在 users.host_comm（单值，任命时写入，见 admin 云函数 host.js）。
 */
const HOST_ROLE = 'host';

function isAdmin(u) {
  return !!u && ADMIN_ROLES.indexOf(u.role) > -1;
}

/** 后台两级身份：admin（全量）或 host（本小区受限），review 四类队列与 track 看板据此放行 */
function isStaff(u) {
  return isAdmin(u) || !!(u && u.role === HOST_ROLE);
}

/**
 * 后台数据范围（P9）：admin 返回 null = 不限小区；host 返回其 host_comm。
 * 调用方用它过滤列表（feeds/news 的 comms 走 inComm、posts/swap_records 等值比对）
 * 与校验写操作（越小区直接 NO_PERMISSION，权限服务端强制的落点之一）。
 */
function staffScope(me) {
  if (!me) { return null; }
  if (me.role === HOST_ROLE) { return String(me.host_comm || ''); }
  return null;
}

/**
 * 小区隔离判定（dev-plan-v2 §2.3 强约束③ / P2 L151「inComm 贯穿所有列表查询」）。
 *
 * 规则的语义要点：**内容的 comms 为空 = 全小区可见**，不是「谁都看不见」。
 * 平台级配置内容（banner、街道资讯）本来就不该限定小区，
 * 若把空数组当成不匹配，运营每发一条都得手工勾一遍全部小区。
 *
 * 查询侧不传 comm（如管理后台看全量）时一律放行 —— 后台本来就跨小区，
 * 隔离的对象是 C 端列表，不是审计视图。
 *
 * 云数据库的 where 不支持数组谓词，无法下推成 community_id 等值查询，
 * 所以只能在函数内内存过滤；这与本文件顶部「一期查询策略」的取舍一致。
 */
function inComm(row, comm) {
  if (!comm) { return true; }
  const arr = (row && row.comms) || [];
  return arr.length === 0 || arr.indexOf(comm) > -1;
}

/** 列表过滤的简写：rows.filter(r => inComm(r, comm)) */
function filterComm(rows, comm) {
  return (rows || []).filter(function (r) { return inComm(r, comm); });
}

/**
 * 全站统一曝光半径（km）。
 * 产品口径：列表不再按小区隔离，统一按浏览位置 3 公里内曝光（置换 / 求物 / 搭子 / 资讯同口径）。
 */
const OPEN_RADIUS_KM = 3;

/** 解析请求里的浏览中心点：longitude/latitude 或 lng/lat，缺省返回 null */
function resolveCenter(q) {
  const ev = q || {};
  if (isValidCoords(ev.longitude, ev.latitude)) {
    return { lng: Number(ev.longitude), lat: Number(ev.latitude) };
  }
  if (isValidCoords(ev.lng, ev.lat)) {
    return { lng: Number(ev.lng), lat: Number(ev.lat) };
  }
  return null;
}

/**
 * 浏览中心点（含小区兜底）：显式坐标优先，其次按 community_id 反查小区坐标。
 * 这里的 community_id 只用来定位圆心，不再用于小区隔离。
 */
async function centerOf(q) {
  const center = resolveCenter(q);
  if (center) { return center; }
  const cid = String((q || {}).community_id || '');
  if (!cid) { return null; }
  const comm = await getOne('communities', cid);
  if (comm && isValidCoords(comm.lng, comm.lat)) {
    return { lng: Number(comm.lng), lat: Number(comm.lat) };
  }
  return null;
}

/**
 * 统一 3 公里曝光过滤：不做小区区分；无坐标的存量内容放行（避免上线后历史内容消失）。
 * 命中的行就地写入 _distance（km，-1 表示无坐标），供排序与距离文案使用。
 * @param {Array} rows 待过滤的行
 * @param {Object|null} center { lng, lat }，为 null 时不按半径过滤
 * @param {Object} [opts] { radius, ownerField, ownerId }：ownerId 命中的行豁免半径
 */
function filterNearby(rows, center, opts) {
  const list = rows || [];
  const o = opts || {};
  if (!center || !isValidCoords(center.lng, center.lat)) {
    list.forEach(function (p) { p._distance = -1; });
    return list;
  }
  const ownerField = o.ownerField || 'user_id';
  const ownerId = o.ownerId ? String(o.ownerId) : '';
  const maxKm = Number(o.radius) > 0 ? Number(o.radius) : OPEN_RADIUS_KM;
  return list.filter(function (p) {
    if (!isValidCoords(p.longitude, p.latitude)) {
      p._distance = -1;
      return true;
    }
    const d = haversine(center.lng, center.lat, p.longitude, p.latitude);
    p._distance = d;
    if (ownerId && String(p[ownerField]) === ownerId) { return true; }
    return d >= 0 && d <= maxKm;
  });
}

/**
 * 写入侧归一 comms：一律转成字符串数组，剔除空值。
 *
 * 必须归一的原因：inComm 用 indexOf 严格比较，客户端传来的
 * 数字 1001 与库里的字符串 '1001' 不相等，会让内容对所有人隐身。
 * 空串同样要剔掉 —— [''] 长度非 0，会被 inComm 当成「限定了一个不存在的小区」。
 */
function normComms(v) {
  return [].concat(v || [])
    .map(function (c) { return String(c === undefined || c === null ? '' : c).trim(); })
    .filter(function (c) { return c !== ''; });
}

/**
 * 构造请求上下文。身份一律取自服务端可信来源（平台从已验签的登录态注入），
 * event 里客户端传来的 userId 只用于「查别人」，不用于「证明我是谁」。
 * 两条来源：
 *   · 小程序调用 → cloud.getWXContext().OPENID；
 *   · admin-web 自定义登录 → 平台注入的环境变量 TCB_CUSTOM_USER_ID，即签发
 *     ticket 时的 uid（我们签的就是该管理员的 openid）。getWXContext().OPENID
 *     仅小程序端调用时有值，web 端自定义登录恒为空，不补这个回退 admin-web
 *     会永远 NOT_LOGIN。官方 node-sdk 的 auth.getUserInfo() 读的也是这个变量。
 */
function buildCtx(event) {
  const wxctx = cloud.getWXContext() || {};
  const ev = event || {};
  const ctx = {
    event: ev,
    openid: wxctx.OPENID || process.env.TCB_CUSTOM_USER_ID || '',
    appid: wxctx.APPID || '',
    unionid: wxctx.UNIONID || '',
    ip: wxctx.CLIENTIP || '',
    platform: wxctx.PLATFORM || '',
    _me: undefined
  };

  /** 当前登录用户的 users 行；未建档返回 null（结果缓存在本次调用内） */
  ctx.loadUser = async function () {
    if (ctx._me !== undefined) { return ctx._me; }
    ctx._me = ctx.openid ? await findOne('users', { _openid: ctx.openid }) : null;
    return ctx._me;
  };

  /** 当前登录用户；未登录或未建档抛 NOT_LOGIN */
  ctx.needUser = async function () {
    const me = await ctx.loadUser();
    if (!me) {
      /* 身份缺失时把平台注入情况打进日志（admin-web 自定义登录排障专用）：
         只打「有没有」不打值，不含密钥/票据。若 web 端调用这里 tcbCustomUserId
         仍是 false，说明平台没注入该变量，得换取身份的通道 */
      console.warn('[lib] NOT_LOGIN 身份源 wxOpenid=%s tcbCustomUserId=%s tcbUuid=%s keys=%s',
        !!wxctx.OPENID, !!process.env.TCB_CUSTOM_USER_ID, !!process.env.TCB_UUID,
        process.env.TCB_CONTEXT_KEYS || process.env.WX_CONTEXT_KEYS || '-');
      throw biz(CODE.NOT_LOGIN, '请先登录');
    }
    return me;
  };

  /** 角色校验，任一命中即通过 */
  ctx.needRole = async function () {
    const roles = Array.prototype.slice.call(arguments);
    const me = await ctx.needUser();
    if (roles.indexOf(me.role) === -1) { throw biz(CODE.NO_PERMISSION); }
    return me;
  };

  /** 管理员校验（审核台、管控台、后台配置） */
  ctx.needAdmin = async function () {
    const me = await ctx.needUser();
    if (!isAdmin(me)) { throw biz(CODE.NO_PERMISSION, '需要管理员权限'); }
    return me;
  };

  /**
   * 后台校验（P9）：admin 全量放行，host 放行但数据自动限定本小区。
   * 范围取法见 lib.staffScope；写操作越小区时由各 handler 自行 NO_PERMISSION。
   */
  ctx.needStaff = async function () {
    const me = await ctx.needUser();
    if (!isStaff(me)) { throw biz(CODE.NO_PERMISSION, '需要管理员或主理人身份'); }
    return me;
  };

  /** 内容归属校验：非本人且非管理员一律拒绝 */
  ctx.needOwner = async function (row, ownerField) {
    const me = await ctx.needUser();
    const field = ownerField || 'user_id';
    const owner = row && row[field];
    if (String(owner) === String(me.id)) { return me; }
    if (isAdmin(me)) { return me; }
    throw biz(CODE.NO_PERMISSION);
  };

  /**
   * 发布前置校验：模块总开关 + 用户管控状态。
   * dev-plan-v2 §2.3「权限服务端强制」——前端隐藏不算数，必须在这里拦。
   * limit_publish 与 ban 对「发布」的效果相同，区别在于 ban 还要拦其他写操作，
   * 那部分由 needWritable 负责，这里不重复判定。
   */
  ctx.needPublishable = async function () {
    const me = await ctx.needUser();
    const sw = await getConfig('module_switch', '1');
    if (String(sw) === '0') { throw biz(CODE.MODULE_CLOSED); }
    const ctrl = await ctx.loadControl();
    if (ctrl) { throw biz(CODE.CONTROLLED, ctrl.reason || ''); }
    return me;
  };

  /**
   * 当前生效的管控记录，无则 null。BAN 优先于 LIMIT_PUBLISH 返回。
   * 语义与 mock/user.js checkControl 里的「生效」一致，只是这里只取最该拦的那一条。
   */
  ctx.loadControl = async function () {
    const me = await ctx.needUser();
    const rows = await effectiveControls(me.id);
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].type === enums.CONTROL_TYPE.BAN) { return rows[i]; }
    }
    return rows.length ? rows[0] : null;
  };

  /** 当前用户的全部生效管控（getCredit 要数「历史违规次数」，checkControl 要区分封禁/限发） */
  ctx.refreshControls = async function () {
    const me = await ctx.needUser();
    return effectiveControls(me.id);
  };

  /** 任意写操作前置校验：被封禁的用户连申请、评价、发消息都不允许 */
  ctx.needWritable = async function () {
    const me = await ctx.needUser();
    const ctrl = await ctx.loadControl();
    if (ctrl && ctrl.type === enums.CONTROL_TYPE.BAN) {
      throw biz(CODE.CONTROLLED, ctrl.reason || '');
    }
    return me;
  };

  return ctx;
}

/** 读单条配置（configs 集合，key→value），带默认值 */
async function getConfig(key, def) {
  const row = await findOne('configs', { config_key: key });
  if (!row) { return def; }
  return row.config_value === undefined || row.config_value === '' ? def : row.config_value;
}

/** 读全部配置为 map，供 bootstrap 下发运行时参数 */
async function getAllConfig() {
  const rows = await findAll('configs', {});
  const map = {};
  rows.forEach(function (row) { map[row.config_key] = row.config_value; });
  return map;
}

/**
 * 写操作审计（operation_logs）。失败只记日志：审计不能反过来搞挂业务。
 * 后台 6 panel 的「操作留痕」全靠这张表，所以宁可多写不可漏写。
 */
async function audit(ctx, action, target, detail) {
  try {
    const me = ctx._me || null;
    await coll('operationLogs').add({
      data: {
        operator_id: me ? me.id : (ctx.openid || ''),
        operator_role: me ? me.role : '',
        action: action,
        target_id: (target && target.id) || target || '',
        detail: detail || null,
        ip: ctx.ip || '',
        create_time: Date.now()
      }
    });
  } catch (e) {
    console.error('[cloud] 审计写入失败', action, e && e.message);
  }
}

/* ==================== 云存储 fileID 归一 ==================== */

const FILE_ID_HEAD = 'cloud://';
const TEMP_URL_BATCH = 50;

/**
 * 递归遍历纯数据对象里的字符串。Date / Buffer / GeoPoint 等非纯对象原样返回，
 * 避免把它们的内部结构拆成普通对象后写回去。
 */
function walkStrings(value, fn, depth) {
  if (depth > 8 || value === null || value === undefined) { return value; }
  if (typeof value === 'string') { return fn(value); }
  if (Array.isArray(value)) {
    return value.map(function (v) { return walkStrings(v, fn, depth + 1); });
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) { return value; }
    const out = {};
    Object.keys(value).forEach(function (k) {
      out[k] = walkStrings(value[k], fn, depth + 1);
    });
    return out;
  }
  return value;
}

function collectFileIds(value, out) {
  walkStrings(value, function (s) {
    if (s.indexOf(FILE_ID_HEAD) === 0 && out.indexOf(s) === -1) { out.push(s); }
    return s;
  }, 0);
  return out;
}

/**
 * 响应数据里的 cloud:// fileID → 临时 https 链接。
 *
 * 为什么必须在服务端做：云存储安全规则只约束客户端请求，一旦规则不是
 * 「所有用户可读」，除上传者本人外的用户拿 fileID 直接渲染或客户端
 * getTempFileURL 都会失败（表现就是「只有发送者自己能看到图片」）。
 * 云函数拥有云存储全部读写权限，这里统一换成普通链接后，任何设备都能加载。
 *
 * 临时链接有时效（私有读文件 10 分钟），只用于本次响应，绝不回写数据库。
 * 转换失败时原样返回，不能让图片问题反过来搞挂业务响应。
 */
async function resolveFileIds(data) {
  if (data === null || data === undefined) { return data; }
  let ids = [];
  try { ids = collectFileIds(data, []); } catch (e) { return data; }
  if (!ids.length || !cloud.getTempFileURL) { return data; }

  const map = {};
  try {
    for (let i = 0; i < ids.length; i += TEMP_URL_BATCH) {
      const res = await cloud.getTempFileURL({ fileList: ids.slice(i, i + TEMP_URL_BATCH) });
      (res && res.fileList || []).forEach(function (f) {
        if (f && f.fileID && f.tempFileURL) { map[f.fileID] = f.tempFileURL; }
      });
    }
  } catch (e) {
    console.error('[cloud] fileID 转换失败', e && e.message);
    return data;
  }

  const keys = Object.keys(map);
  if (!keys.length) { return data; }
  return walkStrings(data, function (s) {
    if (map[s]) { return map[s]; }
    /* 文本里夹带 fileID 的极端情况：逐段替换 */
    if (s.indexOf(FILE_ID_HEAD) === -1) { return s; }
    return keys.reduce(function (acc, id) {
      return acc.indexOf(id) === -1 ? acc : acc.split(id).join(map[id]);
    }, s);
  }, 0);
}

/* ==================== action 路由 ==================== */

/**
 * 组装一个云函数：把若干 handler 模块的 actions 合成扁平路由表，返回 exports.main。
 *
 * @param {String} fnName  云函数名，只用于错误信息与日志
 * @param {Array}  modules handler 模块数组，每个模块导出 { actions: { 'goods.list': fn } }
 * @returns {{ main: Function, actions: Array, table: Object }}
 *   actions 是给 scripts/check-cloud-routes.js 用的只读清单，运行时不依赖。
 *
 * handler 签名为 async (ctx) => data，参数从 ctx.event 上取。
 */
function createApp(fnName, modules) {
  const table = {};
  (modules || []).forEach(function (mod) {
    const actions = (mod && mod.actions) || {};
    Object.keys(actions).forEach(function (name) {
      // 重复注册一定是拆分文件时手误，直接抛出让部署前就暴露，而不是运行时随机命中一个
      if (table[name]) {
        throw new Error('[cloud:' + fnName + '] action 重复注册：' + name);
      }
      table[name] = actions[name];
    });
  });

  async function main(event) {
    const ev = event || {};
    const action = ev.action;
    const handler = table[action];
    if (!handler) {
      return fail(CODE.PARAM_INVALID, '云函数 ' + fnName + ' 不支持的 action：' + (action || '(空)'));
    }
    const ctx = buildCtx(ev);
    try {
      const raw = await handler(ctx);
      /* 图片统一在出口换成可跨设备访问的临时链接，客户端无需感知 fileID 与存储权限 */
      if (raw && raw.wrapped) {
        raw.data = await resolveFileIds(raw.data);
        return raw;
      }
      const data = await resolveFileIds(raw === undefined ? null : raw);
      return ok(data);
    } catch (e) {
      if (e && e.biz) { return fail(e.code, e.message); }
      console.error('[cloud:' + fnName + '] ' + action + ' 未捕获异常', e);
      return fail(CODE.SYSTEM_ERROR);
    }
  }

  return { main: main, actions: Object.keys(table), table: table };
}

/** 把业务域 handler 挂成 actions 表，仅用于统一书写形态 */
function mount(handlers) {
  return { actions: handlers || {} };
}

/* ==================== 内容安全（微信文本检测） ==================== */

/**
 * 微信内容安全（文本）同步检测：security.msgSecCheck v2。
 * 本地词库（_shared/risk.js）通过后再调用，作为最终判定。
 * 接口异常按「拦截」处理（fail closed），避免异常被当成放行。
 * 调用方云函数必须在 config.json 声明 security.msgSecCheck 权限。
 * @param {string} text 待检文本
 * @param {string} openid 内容发布者 openid（v2 必填）
 * @param {number} [scene] 1资料 2评论 3论坛 4社交日志
 * @returns {Promise<{pass:boolean, suggest:string, error?:boolean, label?:number}>}
 */
async function safeText(text, openid, scene) {
  const content = String(text || '').trim();
  if (!content) { return { pass: true, suggest: 'pass' }; }
  try {
    const res = await cloud.openapi.security.msgSecCheck({
      version: 2,
      scene: scene || 3,
      openid: String(openid || ''),
      content: content.slice(0, 5000)
    });
    const result = (res && res.result) || {};
    return {
      pass: result.suggest === 'pass',
      suggest: result.suggest || '',
      label: result.label
    };
  } catch (e) {
    console.error('[content-security] msgSecCheck 调用失败', e && (e.errMsg || e.message));
    return { pass: false, suggest: 'error', error: true };
  }
}

/**
 * 文本检测并把不通过转成业务异常，供发布 / 评论 / 资料等写链路统一调用。
 * 接口异常与命中违规用不同文案，便于用户判断是否值得重试。
 */
async function safeTextOrThrow(text, openid, scene) {
  const chk = await safeText(text, openid, scene);
  if (chk.pass) { return; }
  throw biz(CODE.RISK_BLOCKED, chk.error
    ? '内容安全检测暂不可用，请稍后重试'
    : '内容含违规信息，请修改后重试');
}

module.exports = {
  ownerVerifiedComms: ownerVerifiedComms,
  isOwnerIn: isOwnerIn,
  /* 基础设施 */
  cloud: cloud,
  db: db,
  _: _,
  CODE: CODE,
  COLL: COLL,
  LIMITS: LIMITS,
  COMMUNITY: COMMUNITY,
  ENUMS: enums,

  /* 返回包装 */
  ok: ok,
  fail: fail,
  biz: biz,
  msgOf: msgOf,
  resolveFileIds: resolveFileIds,

  /* 工具（与 core/util.js、core/location.js 等价，受数值断言守卫） */
  round2: round2,
  clamp: clamp,
  isValidCoords: isValidCoords,
  haversine: haversine,
  distanceText: distanceText,
  gridKey: gridKey,
  geoNeighbors: geoNeighbors,
  escapeRe: escapeRe,
  formatTime: formatTime,
  formatDate: formatDate,
  timeAgo: timeAgo,
  startOfToday: startOfToday,

  /* 标识与手机号 */
  genId: genId,
  isPhone: isPhone,
  maskPhone: maskPhone,
  maskIdCard: maskIdCard,
  safeUser: safeUser,

  /* 文档映射 */
  pub: pub,
  pubList: pubList,
  strip: strip,

  /* 数据访问 */
  coll: coll,
  getOne: getOne,
  findOne: findOne,
  findAll: findAll,
  paginate: paginate,
  hydrateAuthors: hydrateAuthors,
  add: add,
  patch: patch,
  remove: remove,
  bindOpenid: bindOpenid,
  inc: inc,
  push: push,
  pull: pull,

  /* 配置与柚币 */
  getConfig: getConfig,
  getAllConfig: getAllConfig,
  reward: reward,
  /* V2-plan.2 D6 柚币规则引擎转发入口（grant 静默 / spend 抛错 / touch 静默） */
  grant: grant,
  spend: spend,
  touch: touch,

  /* 内容安全（微信文本检测，需在云函数 config.json 声明 openapi 权限） */
  safeText: safeText,
  safeTextOrThrow: safeTextOrThrow,

  /* 鉴权与审计 */
  ADMIN_ROLES: ADMIN_ROLES,
  HOST_ROLE: HOST_ROLE,
  isAdmin: isAdmin,
  isStaff: isStaff,
  staffScope: staffScope,
  inComm: inComm,
  filterComm: filterComm,
  OPEN_RADIUS_KM: OPEN_RADIUS_KM,
  resolveCenter: resolveCenter,
  centerOf: centerOf,
  filterNearby: filterNearby,
  normComms: normComms,
  effectiveControls: effectiveControls,
  buildCtx: buildCtx,
  audit: audit,

  /* 路由 */
  createApp: createApp,
  mount: mount
};
