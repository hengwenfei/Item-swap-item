/**
 * 服务层统一出口
 * 页面只依赖本文件，不直接触碰 adapters / mock 表，
 * 保证 mock / cloud 两种数据源可无缝切换。
 */
const config = require('../core/config');
const store = require('../core/store');
const auth = require('../core/auth');
const env = require('../core/env');
const util = require('../core/util');
const errcode = require('../core/errcode');
const bootstrap = require('../core/bootstrap');
const adapters = require('../adapters/index');

const configService = require('./config.service');
const userService = require('./user.service');
const goodsService = require('./goods.service');
const wantService = require('./want.service');
const applyService = require('./apply.service');
const recordService = require('./record.service');
const evaluateService = require('./evaluate.service');
const reportService = require('./report.service');
const chatService = require('./chat.service');
const favoriteService = require('./favorite.service');
const pushService = require('./push.service');
const bannerService = require('./banner.service');
const newsService = require('./news.service');
const feedService = require('./feed.service');
const daziService = require('./dazi.service');
const giftService = require('./gift.service');
const coinService = require('./coin.service');
const historyService = require('./history.service');
const inviteService = require('./invite.service');

/** 页面常用的只读枚举，避免各页重复 require core/config */
const enums = {
  ROUTE: config.ROUTE,
  LIMITS: config.LIMITS,
  TEXTS: config.TEXTS,
  GOODS_TYPE: config.GOODS_TYPE,
  GOODS_TYPE_TEXT: config.GOODS_TYPE_TEXT,
  WANT_TYPE: config.WANT_TYPE,
  WANT_TYPE_TEXT: config.WANT_TYPE_TEXT,
  GOODS_STATUS: config.GOODS_STATUS,
  WANT_STATUS: config.WANT_STATUS,
  STATUS_TEXT: config.STATUS_TEXT,
  STATUS_TAG: config.STATUS_TAG,
  AUDIT_STATUS: config.AUDIT_STATUS,
  AUDIT_STATUS_TEXT: config.AUDIT_STATUS_TEXT,
  VERIFY_STATUS: config.VERIFY_STATUS,
  VERIFY_STATUS_TEXT: config.VERIFY_STATUS_TEXT,
  APPLY_STATUS: config.APPLY_STATUS,
  APPLY_STATUS_TEXT: config.APPLY_STATUS_TEXT,
  REPORT_TYPES: config.REPORT_TYPES,
  REPORT_STATUS_TEXT: config.REPORT_STATUS_TEXT,
  CATEGORY_OPTIONS: config.CATEGORY_OPTIONS,
  CONDITION_OPTIONS: config.CONDITION_OPTIONS,
  RADIUS_OPTIONS: config.RADIUS_OPTIONS,
  SORT_OPTIONS: config.SORT_OPTIONS
};

/** 数据源展示文案，切换提示与「我的-运行模式」共用一份，避免各页重复映射 */
function apiModeText(mode) {
  if (mode === config.API_MODE.CLOUD) return '云开发数据';
  return '本地模拟数据';
}

/** 切换数据源：mock（本地模拟）/ cloud（微信云开发）；生产环境禁用 */
function setApiMode(mode) {
  if (!env.isDebugPanel()) {
    return Promise.resolve(util.fail(errcode.CODE.STATE_INVALID, '生产环境不支持切换数据源'));
  }
  const next = config.API_MODES.indexOf(mode) > -1 ? mode : config.API_MODE.MOCK;
  // 云开发未就绪时直接拦下并说明原因，而不是切过去让适配层静默回落 mock
  if (next === config.API_MODE.CLOUD && !env.isCloudAvailable()) {
    return Promise.resolve(util.fail(
      errcode.CODE.STATE_INVALID,
      '云开发不可用：请在 env.config.js 配置 cloudEnv 并确认基础库版本'
    ));
  }
  auth.setApiMode(next);
  return configService.reload().then(function () {
    // 数据源切换会改变实时通道形态（mock 走本地通道，cloud 走云数据库 watch）
    pushService.restart();
    return util.ok({ apiMode: store.getRuntime().apiMode }, '已切换到' + apiModeText(next));
  });
}

/** 重置模拟数据（仅 mock 模式有意义，云端真实数据不可回滚） */
function resetData() {
  return adapters.reset().then(function (res) {
    return configService.reload().then(function () { return res; });
  });
}

/** 当前运行时快照，供「我的-运行模式」展示 */
function runtime() {
  const state = store.getState();
  const apiMode = config.API_MODES.indexOf(state.runtime.apiMode) > -1
    ? state.runtime.apiMode
    : config.API_MODE.MOCK;
  return util.ok({
    identityMode: state.runtime.identityMode,
    apiMode: apiMode,
    apiText: apiModeText(apiMode),
    /** 可切换的数据源列表，UI 按此顺序循环切换，新增数据源无需改页面 */
    apiModes: config.API_MODES,
    /** 云开发是否就绪：未就绪时 UI 应禁用 cloud 选项并给出提示 */
    cloudReady: env.isCloudAvailable(),
    cloudEnv: env.getCloudEnv(),
    moduleSwitch: state.moduleSwitch,
    /** 重置演示数据只对 mock 有意义，云端真实数据不可回滚 */
    canResetData: apiMode === config.API_MODE.MOCK,
    user: state.user ? {
      user_id: state.user.user_id,
      nickName: state.user.nickName,
      role: state.user.role,
      phone_mask: state.user.phone_mask
    } : null,
    location: state.location ? {
      longitude: state.location.longitude,
      latitude: state.location.latitude
    } : null,
    initialized: state.initialized
  });
}

module.exports = {
  bootstrap: bootstrap,
  config: configService,
  user: userService,
  goods: goodsService,
  want: wantService,
  post: require('./post.service'),
  apply: applyService,
  record: recordService,
  evaluate: evaluateService,
  report: reportService,
  chat: chatService,
  push: pushService,
  favorite: favoriteService,
  banner: bannerService,
  news: newsService,
  feed: feedService,
  dazi: daziService,
  gift: giftService,
  coin: coinService,
  history: historyService,
  invite: inviteService,
  enums: enums,
  apiModeText: apiModeText,
  setApiMode: setApiMode,
  resetData: resetData,
  runtime: runtime
};
