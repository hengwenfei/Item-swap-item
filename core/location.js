/**
 * GPS 定位与 LBS 距离计算
 * 需求 1.5.1：以用户 GPS 实时定位作为发布坐标；浏览端按帖子曝光半径过滤
 */
const store = require('./store');
const util = require('./util');
const COMM = require('../mock-data/communities');

const EARTH_RADIUS_KM = 6371.0088;

/**
 * 全站统一曝光半径（km），与云函数 lib.OPEN_RADIUS_KM 同源。
 * 列表不再按小区隔离，统一按浏览位置 3 公里内曝光。
 */
const OPEN_RADIUS_KM = 3;

function toRad(d) {
  return d * Math.PI / 180;
}

/** 坐标合法性校验（拦截 0/0、超界、非数字） */
function isValidCoords(longitude, latitude) {
  const lng = Number(longitude);
  const lat = Number(latitude);
  if (isNaN(lng) || isNaN(lat)) return false;
  if (lng === 0 && lat === 0) return false;
  if (lng < -180 || lng > 180) return false;
  if (lat < -90 || lat > 90) return false;
  return true;
}

/** Haversine 球面距离，单位 km */
function haversine(lng1, lat1, lng2, lat2) {
  if (!isValidCoords(lng1, lat1) || !isValidCoords(lng2, lat2)) return -1;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return util.round2(EARTH_RADIUS_KM * c);
}

/** 距离文案：xx km / xxx m */
function distanceText(km) {
  if (km === null || km === undefined || km < 0) return '距离未知';
  if (km < 1) return Math.round(km * 1000) + 'm';
  return util.round2(km) + 'km';
}

/**
 * 获取当前定位
 * @param {Object} opt { force: 强制重新定位, silent: 失败不提示 }
 * @returns {Promise<{longitude:number, latitude:number, time:number}>}
 */
function getLocation(opt) {
  const options = opt || {};
  const cached = store.getLocation();
  // 5 分钟内复用缓存，减少定位耗时
  if (!options.force && cached && Date.now() - cached.time < 5 * 60 * 1000) {
    return Promise.resolve(cached);
  }
  return new Promise(function (resolve, reject) {
    wx.getLocation({
      type: 'gcj02',
      isHighAccuracy: false,
      success: function (res) {
        if (!isValidCoords(res.longitude, res.latitude)) {
          if (!options.silent) util.toast('定位异常，请重新获取位置');
          reject(new Error('INVALID_COORDS'));
          return;
        }
        const loc = {
          longitude: util.round2(res.longitude * 1000000) / 1000000,
          latitude: util.round2(res.latitude * 1000000) / 1000000,
          time: Date.now()
        };
        store.setLocation(loc);
        resolve(loc);
      },
      fail: function (err) {
        if (!options.silent) {
          const tip = store.cfg('text_location_tip', '需要获取您的位置，用于展示周边闲置，开启定位后才可发布帖子。');
          util.toast(tip);
          if (err && /deny|auth/i.test(err.errMsg || '')) {
            wx.showModal({
              title: '开启定位',
              content: tip,
              confirmText: '去设置',
              confirmColor: '#1FA45B',
              success: function (r) {
                if (r.confirm) wx.openSetting({});
              }
            });
          }
        }
        reject(err || new Error('LOCATION_FAIL'));
      }
    });
  });
}

/** 静默获取（列表页首次进入使用，失败不弹窗） */
function getLocationSilent() {
  return getLocation({ silent: true }).catch(function () { return null; });
}

/** 计算帖子与当前定位的距离 */
function distanceTo(post) {
  const loc = store.getLocation();
  if (!loc) return -1;
  return haversine(loc.longitude, loc.latitude, post.longitude, post.latitude);
}

/**
 * 可见性双重过滤（默认决策：帖子曝光半径 ∩ 用户筛选半径）
 * @param {Array} rows 帖子列表
 * @param {Number} filterRadius 用户在筛选器选择的半径，0 表示不限制
 */
function filterByRadius(rows, filterRadius) {
  const loc = store.getLocation();
  if (!loc) return [];
  const fr = Number(filterRadius) || 0;
  return (rows || []).filter(function (row) {
    const d = haversine(loc.longitude, loc.latitude, row.longitude, row.latitude);
    if (d < 0) return false;
    if (d > Number(row.expose_radius || 3)) return false;
    if (fr > 0 && d > fr) return false;
    row._distance = d;
    return true;
  });
}

/**
 * 解析浏览中心点：显式 longitude/latitude（或 lng/lat）优先，
 * 其次按 community_id 反查小区坐标（只用于定位圆心，不再用于小区隔离）。
 */
function resolveViewCenter(q) {
  const ev = q || {};
  if (isValidCoords(ev.longitude, ev.latitude)) {
    return { lng: Number(ev.longitude), lat: Number(ev.latitude) };
  }
  if (isValidCoords(ev.lng, ev.lat)) {
    return { lng: Number(ev.lng), lat: Number(ev.lat) };
  }
  const cid = String(ev.community_id || '');
  if (!cid) return null;
  const c = COMM.LIST.filter(function (x) { return String(x.id) === cid; })[0];
  return c && isValidCoords(c.lng, c.lat) ? { lng: Number(c.lng), lat: Number(c.lat) } : null;
}

/**
 * 统一 3 公里曝光过滤（与云函数 lib.filterNearby 同义）：
 * 无坐标的存量内容放行；命中行就地写入 _distance（-1 表示无坐标）。
 * opts { radius, ownerField, ownerId }：ownerId 命中的行豁免半径。
 */
function filterNearby(rows, q, opts) {
  const list = rows || [];
  const o = opts || {};
  const center = resolveViewCenter(q);
  if (!center) {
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
    if (ownerId && String(p[ownerField]) === ownerId) return true;
    return d >= 0 && d <= maxKm;
  });
}

/**
 * 网格分桶 key（cell 单位「度」，默认 0.01° ≈ 1.02km × 1.11km）。
 *
 * 存在意义：云数据库的 where 不支持函数谓词，LBS 半径过滤无法下推；
 * 而沙箱又刻意禁用 aggregate + GeoPoint（scripts/cloud-sandbox.js），
 * 所以近邻查询统一走「网格键 in 收窄候选集 → 函数内 haversine 精排」。
 * 落库字段 geo_key 由 scripts/build-communities.js 用本函数生成，两侧必须同源。
 */
function gridKey(longitude, latitude, cell) {
  const c = cell || 0.01;
  return Math.floor(Number(longitude) / c) + ':' + Math.floor(Number(latitude) / c);
}

/**
 * 以 (lng, lat) 所在网格为中心的 3×3 邻域键，覆盖约 ±1.5km。
 * 不再放大：半径 3km 需 7×7=49 格，最密的碑林区（约 61 条/km²）会到 3000 条，
 * 超过 lib.findAll 的 1000 条上限。小区定位是「我就站在小区门口」的场景，±1.5km 够用。
 */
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

module.exports = {
  OPEN_RADIUS_KM: OPEN_RADIUS_KM,
  isValidCoords: isValidCoords,
  haversine: haversine,
  distanceText: distanceText,
  resolveViewCenter: resolveViewCenter,
  filterNearby: filterNearby,
  getLocation: getLocation,
  getLocationSilent: getLocationSilent,
  distanceTo: distanceTo,
  filterByRadius: filterByRadius,
  gridKey: gridKey,
  geoNeighbors: geoNeighbors
};
