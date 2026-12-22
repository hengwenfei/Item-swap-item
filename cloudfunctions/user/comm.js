/**
 * user 云函数 —— 小区检索与绑定（P2 注册引导与小区隔离）
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.user 严格对应）：
 *   user.listCommunities  { query }
 *   user.bindComms        { comms }
 *
 * 数据口径：
 *   communities 集合无代码写入点，主数据由 scripts/build-communities.js 从
 *   docs/西安-二手房小区数据.csv 生成、经云控制台导入（docs/cloud-collections.md §2.4）。
 *   全量 10263 条，_id === id === CSV「小区编号」。
 *   mock 侧读 mock-data/communities.js 的 300 条子集，检索算法与本文件逐行对齐
 *   （adapters/mock/user.js listCommunities）。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;
const _ = lib._;
const COMMUNITY = lib.COMMUNITY;

/**
 * 关键词落到哪个字段。
 * 云数据库的 where 不支持跨字段 or（scripts/cloud-sandbox.js 也刻意禁用 command.or），
 * 所以一次只检索一个字段，按关键词形态择一：
 *   全数字        → id（小区编号精确匹配）
 *   纯字母数字    → pinyin（拼音包含，源数据是小写全拼，如 taiheguangchang2）
 *   其余（含中文）→ name（小区名包含）
 * 与 adapters/mock/user.js 的 kwField 同形，改一处必须同步另一处。
 */
function kwField(kw) {
  if (/^\d+$/.test(kw)) { return 'id'; }
  if (/^[A-Za-z0-9]+$/.test(kw)) { return 'pinyin'; }
  return 'name';
}

/** ids 归一：字符串化、去空、去重、截到上限（与 mock 侧 normIds 同形） */
function normIds(v) {
  const arr = Array.isArray(v) ? v : (v ? String(v).split(',') : []);
  const out = [];
  arr.forEach(function (x) {
    const s = String(x === null || x === undefined ? '' : x).trim();
    if (s && out.indexOf(s) === -1) { out.push(s); }
  });
  return out.slice(0, COMMUNITY.IDS_MAX);
}

/** 定位模式：距离升序 → 评分降序 → 编号升序（后两级是为了两侧排序可逐行比对） */
function byDistance(a, b) {
  if (a.distance_km !== b.distance_km) { return a.distance_km - b.distance_km; }
  if ((b.score || 0) !== (a.score || 0)) { return (b.score || 0) - (a.score || 0); }
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

/** 非定位模式：评分降序 → 户数降序 → 编号升序 */
function byScore(a, b) {
  if ((b.score || 0) !== (a.score || 0)) { return (b.score || 0) - (a.score || 0); }
  if ((b.households || 0) !== (a.households || 0)) { return (b.households || 0) - (a.households || 0); }
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

/**
 * 小区检索：按名称/拼音/编号搜索，按经纬度定位，按 ids 批量反查。
 * 公开主数据，与 config 公开读同策略，不做登录校验。
 *
 * query:
 *   keyword   关键词，检索字段由 kwField 决定
 *   lng, lat  定位坐标；给了就按距离升序，每行附 distance（展示文案）与 distance_km（数值）
 *   radius    定位半径 km，上限 COMMUNITY.MAX_RADIUS_KM
 *   district  区县名精确筛选（源数据不带「区」后缀，如「碑林」「高新区」）
 *   ids       批量反查，页面把已存的 community_id 换成小区名；给了 ids 就忽略其余筛选条件
 *   page, pageSize
 * 返回 lib.paginate 结构 { list, total, page, pageSize, hasMore }。
 *
 * 一期查询策略（见 lib.js 文件头）：先用可下推的字段把候选集收窄，
 * 再在函数内做距离过滤、排序、分页。收窄手段有三个——
 *   keyword → db.RegExp（名称/拼音模糊匹配下推到数据库）
 *   经纬度  → geo_key in 3×3 网格（0.01° ≈ 1km，覆盖约 ±1.5km）
 *   district → 等值匹配
 * 三者可叠加。全都不给时按 score 降序取热门前 1000 条（findAll 上限），
 * 这是刻意的降级：小区有 1w 条，选择器首屏只该给热门 + 让用户搜索/定位，
 * 真要全量翻页得改用 aggregate，届时只需改本函数内部，返回结构不变。
 */
async function listCommunities(ctx) {
  const q = (ctx.event && ctx.event.query) || {};
  const ids = normIds(q.ids);
  const where = {};

  if (ids.length) {
    where.id = _.in(ids);
  } else {
    const kw = String(q.keyword || '').trim();
    if (kw) {
      const f = kwField(kw);
      where[f] = f === 'id'
        ? kw
        : lib.db.RegExp({ regexp: lib.escapeRe(kw.toLowerCase()), options: 'i' });
    }
    const district = String(q.district || '').trim();
    if (district) { where.district = district; }
  }

  /* 反查场景不参与定位：调用方要的是「这些 id 叫什么名字」，不该被距离过滤掉 */
  const located = !ids.length && lib.isValidCoords(q.lng, q.lat);
  const lng = Number(q.lng);
  const lat = Number(q.lat);
  if (located) {
    where.geo_key = _.in(lib.geoNeighbors(lng, lat));
  }

  const rows = await lib.findAll('communities', where, { field: 'score', dir: 'desc' }, 1000);

  let list;
  if (located) {
    const radius = lib.clamp(Number(q.radius) || COMMUNITY.MAX_RADIUS_KM, 0.1, COMMUNITY.MAX_RADIUS_KM);
    list = rows.map(function (c) {
      const km = lib.haversine(lng, lat, c.lng, c.lat);
      return Object.assign({}, c, { distance_km: km, distance: lib.distanceText(km) });
    }).filter(function (c) {
      /* haversine 对非法坐标返回 -1，一并挡掉，否则脏数据会排在最前面 */
      return c.distance_km >= 0 && c.distance_km <= radius;
    }).sort(byDistance);
  } else {
    list = rows.map(function (c) {
      /* 无定位时 distance 留空串而非「距离未知」：页面用 wx:if 隐藏整块，比显示未知更干净 */
      return Object.assign({}, c, { distance: '' });
    }).sort(byScore);
  }

  return lib.paginate(list, q.page, q.pageSize);
}

/**
 * 绑定小区（toggleComm 持久化）。
 * 约束：最少 1 个、最多 MAX_COMMUNITIES 个、id 必须存在于 communities 集合；
 * 写 users.comms，并把当前小区 community_id 对齐到 comms[0]（dev-plan-v2 §2.3 小区隔离）。
 * needWritable 顺带完成管控校验：被封禁的用户连换小区都不行。
 */
async function bindComms(ctx) {
  const me = await ctx.needWritable();
  const list = (Array.isArray(ctx.event.comms) ? ctx.event.comms : [])
    .map(function (x) { return String(x || ''); })
    .filter(function (x, i, arr) { return x && arr.indexOf(x) === i; });
  if (!list.length) { throw biz(CODE.PARAM_INVALID, '至少选择 1 个小区'); }
  const max = lib.LIMITS.MAX_COMMUNITIES;
  if (list.length > max) { throw biz(CODE.PARAM_INVALID, '最多加入 ' + max + ' 个小区'); }

  /*
   * 存在性校验必须按 id 精确查，不能像以前那样 findAll({}) 取全量再比对——
   * 小区有 1w 条，findAll 的 1000 条上限会让绝大多数真实小区被误判为「不存在」。
   */
  const rows = await lib.findAll('communities', { id: _.in(list) });
  const known = {};
  rows.forEach(function (c) { known[c.id] = true; });
  list.forEach(function (id) {
    if (!known[id]) { throw biz(CODE.PARAM_INVALID, '小区不存在：' + id); }
  });

  const updated = await lib.patch('users', me.id, { comms: list, community_id: list[0] });
  return lib.safeUser(updated);
}

module.exports = lib.mount({
  'user.listCommunities': listCommunities,
  'user.bindComms': bindComms
});
