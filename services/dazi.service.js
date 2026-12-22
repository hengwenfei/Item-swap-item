/**
 * 找搭子服务（P5，一期降级：图文 + 评论）
 * 发布链路：guard（登录 + 实名 + 管控）→ 免责勾选留痕 → 适配层机审
 * （帖子先审后发：通过 → pending 等 review 复核，+10 柚币由复核通过时发；
 *   评论机审命中即拦直发，不入人工复核队列——与 IM 消息同级，刻意取舍）。
 * 明确缓做（dev-plan-v2 P5）：joinDazi 报名 / 成团判定 / 进群 / 活动完成 +10 柚币。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const userService = require('./user.service');
const configService = require('./config.service');

/** 已上线帖子列表。query: { cat, longitude, latitude, radius, page, pageSize }
 *  （置顶优先 + cat 精确匹配 + 全站 3 公里曝光，不再按小区隔离） */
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
  return adapters.dazi.list(q);
}

/** 帖子详情：浏览数 +1；待审 / 驳回帖仅本人与管理员可见 */
function detail(id) {
  return adapters.dazi.detail(id);
}

/** 我的发布（全部状态）。query: { page, pageSize } */
function listMine(query) {
  return userService.requireLogin().then(function () {
    return adapters.dazi.listMine(query || {});
  }).catch(function (e) { return e; });
}

/** 发布找搭子图文帖。data: { title, cat, description, images } */
function create(data) {
  return userService.guard().then(function () {
    if (!userService.hasAgreed()) {
      return Promise.reject(util.fail(errcode.CODE.STATE_INVALID, '请先阅读并勾选《邻里二手置换免责协议》'));
    }
    return adapters.dazi.create(data || {}).then(function (res) {
      if (res.ok && res.data) {
        action.act('publish_dazi', 'dazi', res.data.id);
        /* 交易漏斗记 dazi 域发起（一期无报名/成团，join/quit/success/fail 留待二期接线） */
        action.trade('dazi', res.data.id, 'create');
      }
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 评论列表。query: { post_id, page, pageSize }（时间正序，对话感） */
function comments(query) {
  return adapters.dazi.comments(query || {});
}

/** 发表评论：机审命中即拦，通过即展示 */
function comment(payload) {
  return userService.requireLogin().then(function () {
    return adapters.dazi.comment(payload || {}).then(function (res) {
      if (res.ok) { action.act('comment', 'dazi', (payload || {}).post_id); }
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 删除自己的评论（本人或管理员） */
function removeComment(id) {
  return userService.requireLogin().then(function () {
    return adapters.dazi.removeComment(id);
  }).catch(function (e) { return e; });
}

/** 删除自己的帖（本人或管理员；连带删评论） */
function remove(id) {
  return userService.requireLogin().then(function () {
    return adapters.dazi.remove(id);
  }).catch(function (e) { return e; });
}

module.exports = {
  list: list,
  detail: detail,
  create: create,
  listMine: listMine,
  remove: remove,
  comments: comments,
  comment: comment,
  removeComment: removeComment
};
