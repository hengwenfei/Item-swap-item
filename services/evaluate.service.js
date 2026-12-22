/**
 * 评价服务（成交后双向互评）
 * 规则：交易完成后 7 天内可评、单次交易每人仅可评一次、评分 1-5、内容过风控。
 * 评价结果反哺用户信用状态（user.getCredit 按均分推导）。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const risk = require('../core/risk');
const logger = require('../core/logger');
const subscribe = require('../core/subscribe');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const userService = require('./user.service');

const EVAL_WINDOW_DAYS = 7;

/** 快捷评价标签（与 mock 层词库保持一致） */
function tags() {
  return adapters.evaluate.tags();
}

/**
 * 提交评价
 * @param {Object} payload { record_id, score, content, tags, images, anonymous }
 */
function create(payload) {
  const p = payload || {};
  return userService.requireLogin().then(function (me) {
    if (!p.record_id) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少成交记录参数'));

    const score = parseInt(p.score, 10);
    if (!(score >= 1 && score <= 5)) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '请选择 1-5 星评分'));

    const content = String(p.content || '').trim();
    if (content.length > config.LIMITS.REMARK_MAX) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '评价内容不超过 ' + config.LIMITS.REMARK_MAX + ' 字'));
    }
    if ((p.images || []).length > config.LIMITS.MAX_EVAL_IMAGES) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '最多上传 ' + config.LIMITS.MAX_EVAL_IMAGES + ' 张图片'));
    }

    // 评价内容同样过机器初审，命中则落库为不通过状态用于举证，但不对外展示
    const check = risk.checkPublish({ content: content, tags: (p.tags || []).join(' ') });

    return adapters.evaluate.create({
      record_id: p.record_id,
      from_user_id: me.user_id,
      from_nickName: p.anonymous ? '匿名邻居' : me.nickName,
      score: score,
      content: content,
      tags: p.tags || [],
      images: p.images || [],
      anonymous: p.anonymous ? 1 : 0,
      status: check.pass ? 'pass' : 'reject',
      audit_remark: check.pass ? '' : check.reason
    }).then(function (res) {
      if (!res.ok) return res;
      const ev = res.data;

      if (!check.pass) {
        logger.write({
          action: logger.ACTION.MACHINE_REJECT,
          target_type: 'evaluate',
          target_id: ev.id,
          remark: check.reason,
          operator_id: me.user_id
        });
        return util.fail(errcode.CODE.RISK_BLOCKED, risk.forbiddenTip(), { reason: check.reason, hits: check.hits });
      }

      logger.write({
        action: logger.ACTION.EVALUATE,
        target_type: 'evaluate',
        target_id: ev.id,
        remark: 'score=' + score,
        operator_id: me.user_id
      });
      subscribe.notify({
        user_id: ev.to_user_id,
        type: 'evaluate_new',
        title: '收到一条新评价',
        content: (p.anonymous ? '匿名邻居' : me.nickName) + ' 对本次置换给出了 ' + score + ' 星评价。',
        route: config.ROUTE.evaluateList + '?user_id=' + me.user_id,
        biz_id: ev.id
      });
      return util.ok(ev, '评价成功，感谢您的反馈');
    });
  }).catch(function (e) { return e; });
}

/** 某用户收到的评价（个人主页 / 详情页发布者信用） */
function forUser(userId, query) {
  return adapters.evaluate.listForUser(userId, Object.assign({
    page: 1,
    pageSize: config.LIMITS.PAGE_SIZE,
    viewer_id: store.getUserId()
  }, query || {}));
}

/** 我发出的评价 */
function byMe(query) {
  return userService.requireLogin().then(function (me) {
    return adapters.evaluate.listByUser(me.user_id, Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {}));
  }).catch(function (e) { return e; });
}

/** 隐藏 / 取消隐藏我发出的评价（hidden=1 后所有列表不再展示） */
function hide(id, hidden) {
  return userService.requireLogin().then(function (me) {
    return adapters.evaluate.hide(id, hidden ? 1 : 0, me.user_id);
  }).catch(function (e) { return e; });
}

/** 删除我发出的评价（不影响成交记录的已评状态） */
function remove(id) {
  return userService.requireLogin().then(function (me) {
    return adapters.evaluate.remove(id, me.user_id);
  }).catch(function (e) { return e; });
}

/** 某笔成交的双方评价 */
function byRecord(recordId) {
  return adapters.evaluate.listByRecord(recordId, store.getUserId());
}

/** 是否可评价（成交记录页按钮态） */
function canEvaluate(recordId) {
  return userService.requireLogin().then(function (me) {
    return adapters.evaluate.canEvaluate(recordId, me.user_id);
  }).catch(function (e) { return e; });
}

/* ------- 管理端 ------- */
function pendingAudit(query) {
  return adapters.evaluate.listPendingAudit(Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {}));
}

function audit(id, status, remark) {
  return userService.requireLogin().then(function (me) {
    return adapters.evaluate.audit(id, status, remark).then(function (res) {
      if (res.ok) {
        logger.write({
          action: status === 'pass' ? logger.ACTION.AUDIT_PASS : logger.ACTION.AUDIT_REJECT,
          target_type: 'evaluate',
          target_id: id,
          remark: remark || '',
          operator_id: me.user_id
        });
      }
      return res;
    });
  }).catch(function (e) { return e; });
}

module.exports = {
  EVAL_WINDOW_DAYS: EVAL_WINDOW_DAYS,
  tags: tags,
  create: create,
  forUser: forUser,
  byMe: byMe,
  hide: hide,
  remove: remove,
  byRecord: byRecord,
  canEvaluate: canEvaluate,
  pendingAudit: pendingAudit,
  audit: audit
};
