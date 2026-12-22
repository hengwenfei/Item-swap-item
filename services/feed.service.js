/**
 * 邻居动态服务（P3 首页四段之一）
 * 发布链路：guard（登录 + 实名 + 管控）→ 免责勾选留痕 → 适配层机审
 * （帖子先审后发：通过 → pending 等 review 复核；评论机审命中即拦直发）。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const userService = require('./user.service');
const loc = require('../core/location');

/** 已上线动态列表。query: { cat, user_id, page, pageSize } */
function list(query) {
  const me = store.getUser();
  const q = Object.assign({
    page: 1,
    pageSize: config.LIMITS.PAGE_SIZE
  }, query || {});
  q.community_id = q.community_id || (me && me.community_id) || '';
  return adapters.feed.list(q);
}

/** 动态详情：浏览数 +1；待审 / 驳回帖仅本人与管理员可见 */
function detail(id) {
  return adapters.feed.detail(id);
}

/** 发布动态。data: { content, cat, images }（V2-plan.2 起发布为消耗项 publish_feed）
 *  3 公里曝光：静默取一次定位随发布落库；定位失败也允许发布（无坐标动态不参与距离过滤） */
function create(data) {
  return userService.guard().then(function () {
    if (!userService.hasAgreed()) {
      return Promise.reject(util.fail(errcode.CODE.STATE_INVALID, '请先阅读并勾选《邻里二手置换免责协议》'));
    }
    return loc.getLocationSilent().then(function (p) {
      const payload = Object.assign({}, data || {});
      if (p) {
        payload.longitude = p.longitude;
        payload.latitude = p.latitude;
      }
      return adapters.feed.create(payload).then(function (res) {
        if (res.ok && res.data) { action.act('publish_feed', 'feed', res.data.id); }
        return res;
      });
    });
  }).catch(function (e) { return e; });
}

/** 点赞切换（liked_by 内嵌 + like_count 增减）。行为流只记正向点赞，取消不计 */
function like(id) {
  return userService.requireLogin().then(function () {
    return adapters.feed.like(id).then(function (res) {
      if (res.ok && res.data && res.data.liked) { action.act('like', 'feed', id); }
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 发表评论：机审命中即拦，通过即展示；replyTo 非空时挂到该评论的回复列表下 */
function comment(id, content, replyTo, images) {
  return userService.requireLogin().then(function () {
    return adapters.feed.comment(id, content, replyTo || '', images || []).then(function (res) {
      if (res.ok) { action.act('comment', 'feed', id); }
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 收藏切换（favorited_by 内嵌 + favorite_count 增减），首次收藏通知作者 */
function favorite(id) {
  return userService.requireLogin().then(function () {
    return adapters.feed.favorite(id).then(function (res) {
      if (res.ok && res.data && res.data.favorited) { action.act('favorite', 'feed', id); }
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 删除自己的评论（评论作者或动态作者；comment_count 同步 -1） */
function deleteComment(id, commentId) {
  return userService.requireLogin().then(function () {
    return adapters.feed.deleteComment(id, commentId);
  }).catch(function (e) { return e; });
}

/** 删除回复（回复作者或动态作者；comment_count 同步 -1） */
function deleteReply(id, commentId, replyId) {
  return userService.requireLogin().then(function () {
    return adapters.feed.deleteReply(id, commentId, replyId);
  }).catch(function (e) { return e; });
}

/** 删除动态（本人或管理员；评论内嵌随帖删除） */
function remove(id) {
  return userService.requireLogin().then(function () {
    return adapters.feed.remove(id);
  }).catch(function (e) { return e; });
}

/** 隐藏 / 取消隐藏自己的动态（hidden=1 时所有列表不再展示） */
function hide(id, hidden) {
  return userService.requireLogin().then(function () {
    return adapters.feed.hide(id, hidden ? 1 : 0);
  }).catch(function (e) { return e; });
}

/** 待复核动态队列（P9 audit 页 feed 队列）。管理员快检，页面无需自判 */
function pendingAudit(query) {
  if (!userService.isAdmin()) {
    return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  }
  const q = Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {});
  return adapters.feed.listPendingAudit(q);
}

/**
 * 复核结论（P9 audit 页 feed 队列提交）。
 * payload: { pass, remark }：通过 → online + 发帖人 +coin_feed_reward；
 * 驳回 → rejected + reject_reason 必填（feed-detail 本人可见原因）。
 */
function audit(id, payload) {
  if (!userService.isAdmin()) {
    return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
  }
  return adapters.feed.audit(id, payload || {});
}

module.exports = {
  list: list,
  detail: detail,
  create: create,
  like: like,
  comment: comment,
  favorite: favorite,
  deleteComment: deleteComment,
  deleteReply: deleteReply,
  remove: remove,
  hide: hide,
  pendingAudit: pendingAudit,
  audit: audit
};
