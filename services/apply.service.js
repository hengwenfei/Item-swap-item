/**
 * 置换申请服务
 * 覆盖状态机：pending → agreed / rejected / canceled，agreed → done（成交确认后）
 * 本层负责：身份守卫、留言风控、通知推送、操作日志；状态流转的原子性由数据层保证。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const risk = require('../core/risk');
const logger = require('../core/logger');
const subscribe = require('../core/subscribe');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const configService = require('./config.service');
const userService = require('./user.service');

function detailRoute(postType, postId) {
  const base = postType === 'want' ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
  return base + '?id=' + postId;
}

/**
 * 发起置换申请
 * @param {Object} payload { post_type, post_id, message, offer_post_id, offer_title }
 */
function create(payload) {
  const p = payload || {};
  return userService.guard().then(function (me) {
    if (!configService.isOpen()) {
      return Promise.reject(util.fail(errcode.CODE.MODULE_CLOSED, configService.closedTip()));
    }
    if (!p.post_id) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少帖子参数'));

    const msg = String(p.message || '').trim();
    if (!msg) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '请填写申请留言，说明您的置换意向'));
    if (msg.length > config.LIMITS.APPLY_MESSAGE_MAX) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '申请留言不超过 ' + config.LIMITS.APPLY_MESSAGE_MAX + ' 字'));
    }
    // 申请留言同样过风控，避免用申请通道传递联系方式
    const check = risk.checkIM(msg);
    if (check.blocked) {
      logger.write({
        action: logger.ACTION.IM_BLOCKED,
        target_type: 'apply',
        target_id: p.post_id,
        remark: '申请留言命中风控：' + check.hits.map(function (h) { return h.name; }).join('、'),
        operator_id: me.user_id
      });
      return Promise.reject(util.fail(errcode.CODE.RISK_BLOCKED, check.tip || risk.forbiddenTip(), { hits: check.hits }));
    }

    return adapters.apply.create({
      post_type: p.post_type === 'want' ? 'want' : 'goods',
      post_id: p.post_id,
      from_user_id: me.user_id,
      message: msg,
      offer_post_id: p.offer_post_id || '',
      offer_title: p.offer_title || ''
    }).then(function (res) {
      if (!res.ok) return res;
      const apply = res.data;
      /* 交易漏斗记参与（申请即响应；bizId=帖子 id，与发布侧 create 同键可串联成交率） */
      action.trade('swap', apply.post_id, 'join');
      logger.write({
        action: logger.ACTION.APPLY_CREATE,
        target_type: 'apply',
        target_id: apply.id,
        remark: apply.post_title,
        operator_id: me.user_id
      });
      subscribe.notify({
        user_id: apply.to_user_id,
        type: 'apply_new',
        title: '有人拍下你的闲置',
        content: me.nickName + ' 拍下了《' + apply.post_title + '》，请及时处理。',
        route: config.ROUTE.applyManage + '?id=' + apply.id,
        biz_id: apply.id
      });
      return util.ok(apply, '已拍下，等待卖家交付');
    });
  }).catch(function (e) { return e; });
}

function getById(applyId) {
  return adapters.apply.getById(applyId, store.getUserId());
}

/** 我发起的申请 */
function mine(query) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.listMine(Object.assign({ user_id: me.user_id, page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {}));
  }).catch(function (e) { return e; });
}

/** 我收到的申请 */
function received(query) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.listReceived(Object.assign({ user_id: me.user_id, page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {}));
  }).catch(function (e) { return e; });
}

/** 某帖子下的申请（详情页 / 申请管理页） */
function listByPost(postId, status) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.listByPost(postId, me.user_id, status || '');
  }).catch(function (e) { return e; });
}

function countPending() {
  const id = store.getUserId();
  if (!id) return Promise.resolve(util.ok(0));
  return adapters.apply.countPending(id);
}

/**
 * 卖家交付（V92）：帖子保持锁定，预生成待收货成交记录，通知买家确认收货
 */
function agree(applyId) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.agree(applyId, me.user_id).then(function (res) {
      if (!res.ok) return res;
      const apply = res.data;
      logger.write({
        action: logger.ACTION.APPLY_AGREE,
        target_type: 'apply',
        target_id: applyId,
        remark: apply.post_title,
        operator_id: me.user_id
      });
      subscribe.notify({
        user_id: apply.from_user_id,
        type: 'apply_agreed',
        title: '卖家已交付',
        content: '《' + apply.post_title + '》卖家已交付，请在「我的-交易记录」确认收货。',
        route: config.ROUTE.orders,
        biz_id: applyId
      });
      return util.ok(apply, '已交付，等待买家确认收货');
    });
  }).catch(function (e) { return e; });
}

function reject(applyId, reason) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.reject(applyId, me.user_id, reason).then(function (res) {
      if (!res.ok) return res;
      const apply = res.data;
      /* 漏斗记退出：响应方被拒，该次参与未走完 */
      action.trade('swap', apply.post_id, 'quit');
      logger.write({
        action: logger.ACTION.APPLY_REJECT,
        target_type: 'apply',
        target_id: applyId,
        remark: reason || '',
        operator_id: me.user_id
      });
      subscribe.notify({
        user_id: apply.from_user_id,
        type: 'apply_rejected',
        title: '置换申请已被拒绝',
        content: '《' + apply.post_title + '》的发布者婉拒了您的申请：' + (reason || '物品已置换出去'),
        route: detailRoute(apply.post_type, apply.post_id),
        biz_id: applyId
      });
      return util.ok(apply, '已婉拒该申请');
    });
  }).catch(function (e) { return e; });
}

function cancel(applyId) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.cancel(applyId, me.user_id).then(function (res) {
      if (!res.ok) return res;
      /* 漏斗记退出：申请人主动撤回 */
      if (res.data && res.data.post_id) { action.trade('swap', res.data.post_id, 'quit'); }
      logger.write({ action: logger.ACTION.APPLY_CANCEL, target_type: 'apply', target_id: applyId, operator_id: me.user_id });
      return util.ok(res.data, '已取消拍下');
    });
  }).catch(function (e) { return e; });
}

/** 协商终止：帖子回到上架状态，可重新接受他人申请 */
function terminate(applyId, reason) {
  return userService.requireLogin().then(function (me) {
    return adapters.apply.terminate(applyId, me.user_id, reason).then(function (res) {
      if (!res.ok) return res;
      const apply = res.data;
      /* 漏斗记失败：进入协商后终止，与 cancel/reject 的「未成行退出」区分 */
      action.trade('swap', apply.post_id, 'fail');
      logger.write({
        action: logger.ACTION.APPLY_CANCEL,
        target_type: 'apply',
        target_id: applyId,
        remark: '协商终止：' + (reason || ''),
        operator_id: me.user_id
      });
      const peerId = String(apply.from_user_id) === String(me.user_id) ? apply.to_user_id : apply.from_user_id;
      subscribe.notify({
        user_id: peerId,
        type: 'apply_rejected',
        title: '本次协商已终止',
        content: '《' + apply.post_title + '》的协商已终止：' + (reason || '双方未达成一致'),
        route: detailRoute(apply.post_type, apply.post_id),
        biz_id: applyId
      });
      return util.ok(apply, '已终止协商');
    });
  }).catch(function (e) { return e; });
}

module.exports = {
  create: create,
  getById: getById,
  mine: mine,
  received: received,
  listByPost: listByPost,
  countPending: countPending,
  agree: agree,
  reject: reject,
  cancel: cancel,
  terminate: terminate
};
