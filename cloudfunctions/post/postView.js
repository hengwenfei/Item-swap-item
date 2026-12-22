/**
 * 帖子（闲置 / 求物）视图派生层
 *
 * 为什么放在云函数侧而不是客户端：
 *   页面模板直接绑 status_text / type_text / cover_text / distance_text（见 goods-card、
 *   want-card 组件），这些字段不是库里的列，是渲染前算出来的。云函数若只返回原始行，
 *   cloud 模式下所有卡片的标签和距离都会是空白。
 *
 *   而 _distance 本来就必须由云函数算（LBS 过滤要在候选集内做 haversine，见 lib.js 头部
 *   的一期查询策略），既然距离在服务端，顺手把 distance_text 一起出，客户端就无需二次加工，
 *   adapters/cloud 保持纯转发。
 *
 * ❗ 本文件与 adapters/mock/post.js 的同名逻辑逐行对齐。
 *    两边跑在不同运行时（Node 云函数 / 小程序），物理上无法共用一个文件，
 *    等价性由 scripts/check-cloud-routes.js 的「同种子数据 mock vs cloud 结果比对」守住。
 *    改这里必须同步改那边，否则两种模式渲染结果会分叉。
 *
 * 由 scripts/sync-cloud-lib.js 复制到各云函数目录，不要手改副本。
 */
const lib = require('./lib');
const enums = require('./enums');

const CODE = lib.CODE;

/**
 * 两类帖子的元数据。
 * collKey 是 enums.COLL 的键名（不是集合名本身），交给 lib.coll() 解析。
 * visible 决定公开列表的默认可见状态；openStatus 是审核通过后的落位状态。
 */
const KIND = {
  goods: {
    collKey: 'idles',
    label: '闲置帖',
    visible: [
      enums.GOODS_STATUS.OPEN,
      enums.GOODS_STATUS.APPLYING,
      enums.GOODS_STATUS.NEGOTIATING
    ],
    openStatus: enums.GOODS_STATUS.OPEN,
    validStatus: enums.GOODS_STATUS.OPEN,
    negotiating: enums.GOODS_STATUS.NEGOTIATING,
    searchFields: ['title', 'description', 'category', 'exchange_for', 'condition']
  },
  want: {
    collKey: 'wants',
    label: '求物帖',
    visible: [
      enums.WANT_STATUS.VALID,
      enums.WANT_STATUS.NEGOTIATING
    ],
    openStatus: enums.WANT_STATUS.VALID,
    validStatus: enums.WANT_STATUS.VALID,
    negotiating: enums.WANT_STATUS.NEGOTIATING,
    searchFields: ['title', 'description', 'category', 'offer_desc']
  }
};

/** kind 只接受 goods / want，其余一律当参数错误——它决定查哪个集合，猜错会串数据 */
function meta(kind) {
  const m = KIND[kind];
  if (!m) { throw lib.biz(CODE.PARAM_INVALID, '帖子类型非法：' + (kind || '(空)')); }
  return m;
}

function collKeyOf(kind) {
  return meta(kind).collKey;
}

/** 推断帖子类型：goods 行有 type 列，want 行有 want_type 列 */
function typeOf(p, kind) {
  if (kind === 'goods' || kind === 'want') { return kind; }
  return p && p.type !== undefined ? 'goods' : 'want';
}

/**
 * 列表卡片展示所需的派生字段。
 * @param {Object} p        原始行（已经过 lib.pub 的 _id→id 映射）
 * @param {Object} viewer   { user_id }，用于算 is_owner；传 null 表示无观看者语境
 * @param {String} kind     'goods' / 'want'，可选；不传则从行结构推断
 */
function decorate(p, viewer, kind) {
  if (!p) { return null; }
  const o = Object.assign({}, p);
  o.post_type = typeOf(p, kind);
  o.status_text = enums.STATUS_TEXT[p.status] || p.status || '';
  o.status_tag = enums.STATUS_TAG[p.status] || 'tag';
  o.type_text = p.type ? enums.GOODS_TYPE_TEXT[p.type] : enums.WANT_TYPE_TEXT[p.want_type];
  o.time_text = lib.timeAgo(p.create_time);
  o.distance_text = p._distance >= 0 ? lib.distanceText(p._distance) : '';
  o.is_owner = !!(viewer && viewer.user_id && String(viewer.user_id) === String(p.user_id));
  o.cover_text = String(p.title || '').substr(0, 1);
  return o;
}

/** 我的发布：额外带审核状态文案 */
function decorateMine(p, userId, kind) {
  const o = decorate(p, { user_id: userId }, kind);
  if (!o) { return null; }
  o.audit_text = enums.AUDIT_STATUS_TEXT[p.audit_status] || '';
  return o;
}

function decorateList(rows, viewer, kind) {
  return (rows || []).map(function (p) { return decorate(p, viewer, kind); });
}

/** 关键词命中：任一搜索字段小写包含即算，与 mock 一致（不做分词、不做拼音） */
function matchKeyword(p, keyword, fields) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) { return true; }
  return (fields || []).some(function (f) {
    return String(p[f] || '').toLowerCase().indexOf(kw) > -1;
  });
}

/**
 * 排序器。
 * distance_asc 需要坐标有效，否则退化为时间倒序——与 mock 的 sorter 同样处理，
 * 避免无定位权限的用户拿到一个全是 -1 的乱序列表。
 * price_asc 仅 goods 有意义（want 无 price 字段，统一排末尾）。
 */
function priceOf(p) {
  const n = Number(p.price);
  return isFinite(n) ? n : Infinity;
}

function sorter(sort, lng, lat) {
  if (sort === 'time_asc') {
    return function (a, b) { return a.create_time - b.create_time; };
  }
  if (sort === 'price_asc') {
    return function (a, b) { return priceOf(a) - priceOf(b); };
  }
  if (sort === 'distance_asc' && lib.isValidCoords(lng, lat)) {
    return function (a, b) {
      const da = a._distance >= 0 ? a._distance
        : (lib.isValidCoords(a.longitude, a.latitude) ? lib.haversine(lng, lat, a.longitude, a.latitude) : Infinity);
      const db2 = b._distance >= 0 ? b._distance
        : (lib.isValidCoords(b.longitude, b.latitude) ? lib.haversine(lng, lat, b.longitude, b.latitude) : Infinity);
      return da - db2;
    };
  }
  /* 默认时间倒序：置顶帖优先（管理台 setTop 写 is_top），其余按发布时间 */
  return function (a, b) {
    const ta = a.is_top ? 1 : 0;
    const tb = b.is_top ? 1 : 0;
    if (ta !== tb) { return tb - ta; }
    return b.create_time - a.create_time;
  };
}

/**
 * LBS 统一 3 公里过滤（不再按帖子自身的曝光半径收窄，也不再按小区隔离）。
 * 命中的行会写入 _distance 供排序与 distance_text 使用；无坐标时统一置 -1，
 * 页面据此隐藏距离而不是显示「距离未知」。
 *
 * 无坐标的存量帖子放行，避免上线后历史内容从列表里整体消失；
 * viewerId（发布者本人）豁免半径过滤，防止自己发的帖在换位置后看不见。
 * @returns {Array} 过滤后的行（原对象被就地写入 _distance）
 */
function filterByRadius(rows, lng, lat, radius, viewerId) {
  const list = rows || [];
  if (!lib.isValidCoords(lng, lat)) {
    list.forEach(function (p) { p._distance = -1; });
    return list;
  }
  const limit = lib.LIMITS.DEFAULT_MAX_RADIUS;
  /* parseFloat：半径支持小数（1.5km = 直径 3km），parseInt 会把 1.5 截成 1 */
  const wanted = parseFloat(radius) || limit;
  const maxRadius = wanted > limit ? limit : wanted;
  const self = viewerId ? String(viewerId) : '';
  return list.filter(function (p) {
    if (!lib.isValidCoords(p.longitude, p.latitude)) {
      p._distance = -1;
      return true;
    }
    const d = lib.haversine(lng, lat, p.longitude, p.latitude);
    p._distance = d;
    if (self && String(p.user_id) === self) return true;
    return d >= 0 && d <= maxRadius;
  });
}

/**
 * 给全部候选行补距离（回退全站展示时用）：无坐标记 -1，不参与半径过滤。
 */
function annotateDistance(rows, lng, lat) {
  const list = rows || [];
  list.forEach(function (p) {
    p._distance = (lib.isValidCoords(lng, lat) && lib.isValidCoords(p.longitude, p.latitude))
      ? lib.haversine(lng, lat, p.longitude, p.latitude) : -1;
  });
  return list;
}

module.exports = {
  KIND: KIND,
  meta: meta,
  collKeyOf: collKeyOf,
  typeOf: typeOf,
  decorate: decorate,
  decorateMine: decorateMine,
  decorateList: decorateList,
  matchKeyword: matchKeyword,
  sorter: sorter,
  filterByRadius: filterByRadius,
  annotateDistance: annotateDistance
};
