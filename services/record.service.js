/**
 * 成交记录服务
 * 双向确认机制：任一方确认后等待对方，双方均确认 → 记录归档、申请置 done、帖子置 done、开启 7 天互评窗口。
 * 平台不参与实物交割，确认弹窗必须展示免责文案。
 */
const config = require('../core/config');
const util = require('../core/util');
const logger = require('../core/logger');
const subscribe = require('../core/subscribe');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const configService = require('./config.service');
const userService = require('./user.service');

/** 成交确认弹窗文案（后台可覆盖） */
function confirmTip() {
  return configService.text('text_confirm_deal', config.TEXTS.confirmDeal);
}

/**
 * 确认成交
 * @param {Object} payload { apply_id, deal_place, remark }
 */
function confirm(payload) {
  const p = payload || {};
  return userService.requireLogin().then(function (me) {
    if (!p.apply_id) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少申请参数'));
    if (String(p.remark || '').length > config.LIMITS.REMARK_MAX) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '备注不超过 ' + config.LIMITS.REMARK_MAX + ' 字'));
    }
    return adapters.record.confirmDeal({
      apply_id: p.apply_id,
      user_id: me.user_id,
      deal_place: p.deal_place || '',
      remark: p.remark || ''
    }).then(function (res) {
      if (!res.ok) return res;
      const rec = res.data.record;
      const finished = res.data.finished;

      /* V2-plan.2 埋点：双方确认完成才记成交行为与漏斗成功步骤
         （bizId=帖子 id，与 admin.funnel 明细回查口径一致；单方确认不计数） */
      if (finished) {
        action.act('deal_order', 'record', rec.id);
        action.trade('swap', rec.post_id, 'success');
      }

      logger.write({
        action: logger.ACTION.DEAL_CONFIRM,
        target_type: 'record',
        target_id: rec.id,
        remark: finished ? '双方确认完成，交易归档' : '单方确认，等待对方',
        operator_id: me.user_id
      });

      const peerId = String(rec.from_user_id) === String(me.user_id) ? rec.to_user_id : rec.from_user_id;
      subscribe.notify({
        user_id: peerId,
        type: 'deal_confirm',
        title: finished ? '置换已完成' : '对方已确认置换完成',
        content: finished ? '《' + rec.post_title + '》双方均已确认，请在 7 天内完成互评。'
          : '《' + rec.post_title + '》对方已确认成交，请您核对后确认。',
        route: config.ROUTE.orders + '?id=' + rec.id,
        biz_id: rec.id
      });

      return util.ok(res.data, finished ? '置换已完成，快去评价本次交易吧' : '已确认，等待对方确认');
    });
  }).catch(function (e) { return e; });
}

function revoke(recordId) {
  return userService.requireLogin().then(function (me) {
    return adapters.record.revokeConfirm(recordId, me.user_id).then(function (res) {
      if (res.ok) {
        logger.write({ action: logger.ACTION.DEAL_CONFIRM, target_type: 'record', target_id: recordId, remark: '撤回单方确认', operator_id: me.user_id });
      }
      return res.ok ? util.ok(res.data, '已撤回确认') : res;
    });
  }).catch(function (e) { return e; });
}

function getById(recordId) {
  return userService.requireLogin().then(function (me) {
    return adapters.record.getById(recordId, me.user_id);
  }).catch(function (e) { return e; });
}

function mine(query) {
  return userService.requireLogin().then(function (me) {
    return adapters.record.listMine(Object.assign({ user_id: me.user_id, page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {}));
  }).catch(function (e) { return e; });
}

function statistics() {
  const id = userService.current() ? userService.current().user_id : '';
  if (!id) return Promise.resolve(util.ok({ total: 0, pending: 0, all: 0 }));
  return adapters.record.statistics(id);
}

function getByApply(applyId) {
  return adapters.record.getByApply(applyId);
}

module.exports = {
  confirmTip: confirmTip,
  confirm: confirm,
  revoke: revoke,
  getById: getById,
  mine: mine,
  statistics: statistics,
  getByApply: getByApply
};
