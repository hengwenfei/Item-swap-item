/**
 * 社区资讯服务（P3 首页四段之一）
 * 发布链路：guard（登录 + 实名 + 管控）→ 免责勾选留痕 → 适配层机审
 * （通过 → pending 等 review 人工复核，命中违禁 → RISK_BLOCKED）。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const userService = require('./user.service');
const configService = require('./config.service');

/** 已发布资讯列表。query: { cat, longitude, latitude, radius, page, pageSize }
 *  （全站 3 公里曝光，不再按小区隔离） */
function list(query) {
  const q = Object.assign({
    page: 1,
    pageSize: config.LIMITS.PAGE_SIZE
  }, query || {});
  /* 定位只用于解析 3 公里圆心；页面未传坐标时用本地缓存定位兜底 */
  const loc = store.getLocation();
  if (loc && q.longitude === undefined) {
    q.longitude = loc.longitude;
    q.latitude = loc.latitude;
  }
  q.radius = q.radius || configService.maxRadius();
  return adapters.news.list(q);
}

/** 资讯详情：浏览数 +1；未发布 / 已下架一律按不存在处理 */
function detail(id) {
  return adapters.news.detail(id);
}

/** 用户投稿「我来提供」。payload: { cat, title, content, address, longitude, latitude } */
function submit(payload) {
  return userService.guard().then(function () {
    if (!userService.hasAgreed()) {
      return Promise.reject(util.fail(errcode.CODE.STATE_INVALID, '请先阅读并勾选《邻里二手置换免责协议》'));
    }
    return adapters.news.submit(payload || {}).then(function (res) {
      /* 行为流记周边投稿（核实 +5 柚币由 review 复核通过时经规则引擎发） */
      if (res.ok && res.data) { action.act('publish_near', 'news', res.data.id); }
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 我的投稿列表（P7 my-nearby 页）：全部状态 + status_text 徽章文案 */
function listMine(query) {
  return userService.requireLogin().then(function () {
    const q = Object.assign({
      page: 1,
      pageSize: config.LIMITS.PAGE_SIZE
    }, query || {});
    return adapters.news.listMine(q);
  }).catch(function (e) { return e; });
}

/** 待核实投稿队列（P8 audit 页 nearby 队列）。管理员快检，页面无需自判 */
function pendingAudit(query) {
  if (!userService.isAdmin()) {
    return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  }
  const q = Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {});
  return adapters.news.listPendingAudit(q);
}

/**
 * 核实结论（P8 audit 页 nearby 队列提交）。
 * payload: { pass, remark }：通过 → published + 投稿人 +coin_nearby_reward；
 * 驳回 → rejected + reject_reason 必填（用户 my-nearby 可见原因）。
 */
function audit(id, payload) {
  if (!userService.isAdmin()) {
    return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  }
  return adapters.news.audit(id, payload || {});
}

module.exports = {
  list: list,
  detail: detail,
  submit: submit,
  listMine: listMine,
  pendingAudit: pendingAudit,
  audit: audit
};
