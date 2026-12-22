/**
 * 配置服务：模块开关、限额、后台可覆盖文案
 * 页面统一通过本服务取文案，不直接读 config.TEXTS，保证后台配置可生效。
 */
const config = require('../core/config');
const store = require('../core/store');
const adapters = require('../adapters/index');

/** 重新拉取配置并写回运行时（切换数据源、管理端改配后调用） */
function reload() {
  return adapters.config.getAll().then(function (res) {
    if (res && res.ok) store.setModuleConfig(res.data || {});
    return res;
  }).catch(function (e) { return e; });
}

/** 模块总开关是否开启 */
function isOpen() {
  return store.getState().moduleSwitch !== false;
}

/** 关闭时的提示文案 */
function closedTip() {
  return text('text_module_closed', config.TEXTS.moduleClosed);
}

/** 读取后台可覆盖文案 */
function text(key, def) {
  return store.cfg(key, def);
}

/** 常用文案集合，页面一次性取用 */
function texts() {
  return {
    homeSafety: text('text_home_safety', config.TEXTS.homeSafety),
    publishDisclaimer: text('text_publish_disclaimer', config.TEXTS.publishDisclaimer),
    chatSafety: text('text_chat_safety', config.TEXTS.chatSafety),
    locationTip: text('text_location_tip', config.TEXTS.locationTip),
    confirmDeal: text('text_confirm_deal', config.TEXTS.confirmDeal),
    forbidden: text('text_forbidden', config.TEXTS.forbidden),
    moduleClosed: closedTip(),
    needPhone: text('text_need_phone', config.TEXTS.needPhone),
    dailyLimit: text('text_daily_limit', config.TEXTS.dailyLimit),
    faceToFace: text('text_face_to_face', config.TEXTS.faceToFace),
    /* P7：实名信息提示与兑换发货提示（verify / exchange 页） */
    verifyTip: text('text_verify_tip', config.TEXTS.verifyTip),
    exchangeShip: text('text_exchange_ship', config.TEXTS.exchangeShip)
  };
}

/** 每日发布上限（闲置 + 求物合并计数） */
function maxDailyPublish() {
  return store.cfgInt('max_daily_publish', config.LIMITS.DEFAULT_DAILY_PUBLISH_LIMIT);
}

/**
 * 小区新鲜事词条：后台 configs.feed_cats（中英文逗号分隔）优先，
 * 未配置回退 config.FEED_CATS。发布页、首页 chips、云端校验共用同一口径。
 */
function feedCats() {
  const raw = text('feed_cats', '');
  const list = String(raw || '')
    .split(/[,，]/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return !!s; });
  return list.length ? list : config.FEED_CATS.slice();
}

/** 最大曝光半径，硬上限 3km */
function maxRadius() {
  const n = store.cfgInt('max_radius', config.LIMITS.DEFAULT_MAX_RADIUS);
  return n > config.LIMITS.DEFAULT_MAX_RADIUS ? config.LIMITS.DEFAULT_MAX_RADIUS : n;
}

/** 灰度小区：空数组表示全部开放 */
function grayCommunities() {
  const raw = text('gray_community_ids', '');
  if (!raw) return [];
  return String(raw).split(',').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
}

/** 当前小区是否在灰度范围内（未配置灰度时全部开放） */
function communityAllowed(communityId) {
  const gray = grayCommunities();
  if (!gray.length) return true;
  const user = store.getUser();
  const cid = communityId || (user && user.community_id) || '';
  return gray.indexOf(cid) > -1;
}

/* ------- 管理端（一期仅接口契约，模拟模式可直接调用验证） ------- */
function listRaw() { return adapters.config.listRaw(); }
function set(key, value, remark) {
  return adapters.config.set(key, value, remark).then(function (res) {
    if (res && res.ok) return reload().then(function () { return res; });
    return res;
  });
}
function setMany(map) {
  return adapters.config.setMany(map).then(function (res) {
    if (res && res.ok) return reload().then(function () { return res; });
    return res;
  });
}
function resetDefault() {
  return adapters.config.resetDefault().then(function (res) {
    if (res && res.ok) return reload().then(function () { return res; });
    return res;
  });
}

module.exports = {
  reload: reload,
  isOpen: isOpen,
  closedTip: closedTip,
  text: text,
  texts: texts,
  feedCats: feedCats,
  maxDailyPublish: maxDailyPublish,
  maxRadius: maxRadius,
  grayCommunities: grayCommunities,
  communityAllowed: communityAllowed,
  listRaw: listRaw,
  set: set,
  setMany: setMany,
  resetDefault: resetDefault,
  LIMITS: config.LIMITS
};
