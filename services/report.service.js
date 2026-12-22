/**
 * 举报工单服务
 * 用户侧：提交举报（可附聊天取证）、查看我的举报与处理结果
 * 管理侧：工单列表 / 详情（含聊天记录取证）/ 处置 / 统计
 * 处置结果通过订阅消息回告举报人。
 */
const config = require('../core/config');
const util = require('../core/util');
const logger = require('../core/logger');
const subscribe = require('../core/subscribe');
const errcode = require('../core/errcode');
const adapters = require('../adapters/index');
const userService = require('./user.service');

/** 举报类型选项（需求 4.9） */
function types() {
  return Promise.resolve(util.ok(config.REPORT_TYPES.slice()));
}

/** 处置结果选项（管理端） */
function handleResults() {
  return Promise.resolve(util.ok([
    { value: 'ignore', label: '不予处理' },
    { value: 'warn', label: '警告教育' },
    { value: 'offline', label: '下架内容' },
    { value: 'limit_publish', label: '限制发布' },
    { value: 'ban', label: '模块封禁' }
  ]));
}

/**
 * 提交举报
 * @param {Object} payload { target_type, target_id, type, description, images, session_id, evidence }
 */
function create(payload) {
  const p = payload || {};
  return userService.requireLogin().then(function (me) {
    if (!p.target_id) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少举报对象'));
    }
    const targetType = p.target_type || 'goods';
    if (config.REPORT_TARGET_TYPES.indexOf(targetType) === -1) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '举报对象类型不合法'));
    }
    if (!p.type || config.REPORT_TYPES.indexOf(p.type) === -1) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '请选择举报类型'));
    }
    const desc = String(p.description || '').trim();
    if (!desc) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '请填写举报说明，便于物业核实'));
    if (desc.length > config.LIMITS.REMARK_MAX) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '举报说明不超过 ' + config.LIMITS.REMARK_MAX + ' 字'));
    }
    const images = p.images || [];
    if (images.length > config.LIMITS.MAX_REPORT_IMAGES) {
      return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '最多上传 ' + config.LIMITS.MAX_REPORT_IMAGES + ' 张凭证'));
    }

    return adapters.report.create({
      reporter_id: me.user_id,
      target_type: targetType,
      target_id: p.target_id,
      type: p.type,
      description: desc,
      images: images,
      session_id: p.session_id || '',
      evidence: p.evidence || ''
    }).then(function (res) {
      if (!res.ok) return res;
      logger.write({
        action: logger.ACTION.REPORT_CREATE,
        target_type: res.data.target_type,
        target_id: res.data.id,
        remark: '举报类型：' + res.data.type,
        operator_id: me.user_id
      });
      return util.ok(res.data, '举报已提交，物业管理员将在 3 个工作日内核实处理');
    });
  }).catch(function (e) { return e; });
}

/** 我提交的举报 */
function mine(query) {
  return userService.requireLogin().then(function (me) {
    const q = Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {});
    return adapters.report.listMine(me.user_id, q).then(function (res) {
      if (!res.ok || !res.data) return res;
      res.data.list = (res.data.list || []).map(decorate);
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 工单列表（管理端） */
function list(query) {
  return userService.requireLogin().then(function () {
    const q = Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {});
    return adapters.report.list(q).then(function (res) {
      if (!res.ok || !res.data) return res;
      res.data.list = (res.data.list || []).map(decorate);
      return res;
    });
  }).catch(function (e) { return e; });
}

/** 工单详情（管理端，含聊天记录取证） */
function getById(id) {
  return userService.requireLogin().then(function () {
    if (!id) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少工单编号'));
    return adapters.report.getById(id);
  }).catch(function (e) { return e; });
}

/**
 * 工单处置（管理端）
 * @param {Object} payload { report_id, handle_result, handle_remark, days, handler_id }
 */
function handle(payload) {
  const p = payload || {};
  return userService.requireLogin().then(function (me) {
    if (!p.report_id) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '缺少工单编号'));
    if (!p.handle_result) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, '请选择处置结果'));
    const body = Object.assign({}, p, { handler_id: p.handler_id || me.user_id });
    return adapters.report.handle(body).then(function (res) {
      if (!res.ok) return res;
      const rp = res.data || {};
      logger.write({
        action: logger.ACTION.REPORT_HANDLE,
        target_type: 'report',
        target_id: rp.id || p.report_id,
        remark: '处置：' + (rp.handle_result || p.handle_result) + (rp.side_effects ? '；' + rp.side_effects : ''),
        operator_id: body.handler_id
      });
      if (rp.reporter_id) {
        subscribe.notify({
          type: 'report_result',
          user_id: rp.reporter_id,
          title: '举报处理结果',
          content: '您举报的「' + (rp.target_title || '内容') + '」已处理：'
            + (config.REPORT_STATUS_TEXT[rp.status] || '已处理'),
          route: config.ROUTE.profile
        });
      }
      return util.ok(rp, '处置完成');
    });
  }).catch(function (e) { return e; });
}

/** 工单统计（管理端） */
function statistics() {
  return adapters.report.statistics().catch(function (e) { return e; });
}

/** 列表项补充可读字段 */
function decorate(row) {
  const o = Object.assign({}, row);
  o.status_text = config.REPORT_STATUS_TEXT[o.status] || o.status || '';
  o.time_text = util.timeAgo(o.create_time);
  return o;
}

module.exports = {
  types: types,
  handleResults: handleResults,
  create: create,
  mine: mine,
  list: list,
  getById: getById,
  handle: handle,
  statistics: statistics,
  decorate: decorate,
  REPORT_TYPES: config.REPORT_TYPES,
  REPORT_STATUS: config.REPORT_STATUS,
  REPORT_STATUS_TEXT: config.REPORT_STATUS_TEXT
};
