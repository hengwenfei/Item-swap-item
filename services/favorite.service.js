/**
 * 收藏服务
 * 收藏为幂等开关，同时维护帖子的 favorite_count；列表联表返回帖子快照，已删除帖子不展示。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const userService = require('./user.service');

/** 收藏 / 取消收藏。行为流只记正向收藏，取消不计 */
function toggle(postType, postId) {
  return userService.requireLogin().then(function (me) {
    if (!postId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少内容参数'));
    return adapters.favorite.toggle({
      user_id: me.user_id,
      post_type: postType === 'want' ? 'want' : 'goods',
      post_id: postId
    }).then(function (res) {
      if (!res.ok) return res;
      const favorited = !!(res.data && res.data.favorited);
      if (favorited) { action.act('collect', postType === 'want' ? 'want' : 'goods', postId); }
      return util.ok({ favorited: favorited }, favorited ? '已加入收藏' : '已取消收藏');
    });
  }).catch(function (e) { return e; });
}

/** 是否已收藏（详情页初始态） */
function isFavorited(postType, postId) {
  const me = store.getUser();
  if (!me || !postId) return Promise.resolve(util.ok(false));
  return adapters.favorite.isFavorited(me.user_id, postType === 'want' ? 'want' : 'goods', postId)
    .then(function (res) { return util.ok(!!(res && res.ok && res.data)); })
    .catch(function () { return util.ok(false); });
}

/** 隐藏 / 取消隐藏一条收藏（hidden=1 后收藏列表不再展示，收藏关系保留） */
function setHidden(postType, postId, hidden) {
  return userService.requireLogin().then(function (me) {
    if (!postId) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少内容参数'));
    return adapters.favorite.setHidden({
      user_id: me.user_id,
      post_type: postType === 'want' ? 'want' : 'goods',
      post_id: postId,
      hidden: hidden ? 1 : 0
    });
  }).catch(function (e) { return e; });
}

/** 我的收藏列表 */
function list(query) {
  return userService.requireLogin().then(function (me) {
    const q = Object.assign({
      page: 1,
      pageSize: config.LIMITS.PAGE_SIZE,
      user_id: me.user_id,
      post_type: ''
    }, query || {});
    if (!q.post_type) delete q.post_type;
    return adapters.favorite.list(q);
  }).catch(function (e) { return e; });
}

/** 收藏数量（我的中心） */
function count() {
  const me = store.getUser();
  if (!me) return Promise.resolve(util.ok(0));
  return adapters.favorite.count(me.user_id)
    .then(function (res) { return util.ok(res && res.ok ? (res.data || 0) : 0); })
    .catch(function () { return util.ok(0); });
}

module.exports = {
  toggle: toggle,
  isFavorited: isFavorited,
  setHidden: setHidden,
  list: list,
  count: count
};
