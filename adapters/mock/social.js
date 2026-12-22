/**
 * Mock 社交治理数据源：评价 / 举报工单 / 收藏
 * 对应表：module_exchange_evaluate、module_exchange_report、module_exchange_favorite（扩展）
 * 本文件只做数据与状态流转，通知推送统一由 services 层负责，避免 Mock/Remote 双写。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const userMock = require('./user');
const post = require('./post');
const rules = require('./rules');

const T = db.TABLE;
const EVAL_WINDOW_DAYS = 7;

function tableOf(postType) {
  return postType === 'want' ? T.WANT : T.GOODS;
}

/* ===================== 评价 ===================== */

const EVAL_TAGS = ['物品与描述一致', '守时', '沟通顺畅', '邻里友善', '瑕疵已提前说明', '沟通一般', '迟到', '描述不符'];

function evalDecorate(e, viewerId) {
  const o = Object.assign({}, e);
  o.time_text = util.formatDate(e.create_time);
  o.anonymous_text = e.anonymous ? '匿名用户' : (e.from_nickName || '邻居');
  o.show_name = e.anonymous ? '匿名用户' : (e.from_nickName || '邻居');
  o.is_mine = !!(viewerId && String(e.from_user_id) === String(viewerId));
  o.stars = [1, 2, 3, 4, 5].map(function (i) { return i <= e.score; });
  return o;
}

/**
 * 发布评价
 * payload: { record_id, from_user_id, score, tags, content, images, anonymous, status, audit_remark }
 */
function createEvaluate(payload) {
  const rec = db.find(T.RECORD, payload.record_id);
  if (!rec) return r.fail(r.CODE.NOT_FOUND, '成交记录不存在');
  if (rec.status !== 'done') return r.fail(r.CODE.STATE_INVALID, '交易完成后才可评价');
  const isFrom = String(rec.from_user_id) === String(payload.from_user_id);
  const isTo = String(rec.to_user_id) === String(payload.from_user_id);
  if (!isFrom && !isTo) return r.fail(r.CODE.NO_PERMISSION, '只有交易双方可以评价');

  if (rec.deal_time && Date.now() - rec.deal_time > EVAL_WINDOW_DAYS * 24 * 60 * 60 * 1000) {
    return r.fail(r.CODE.STATE_INVALID, '已超过 ' + EVAL_WINDOW_DAYS + ' 天评价期');
  }
  const dup = db.findOne(T.EVALUATE, function (e) {
    return e.record_id === rec.id && String(e.from_user_id) === String(payload.from_user_id);
  });
  if (dup) return r.fail(r.CODE.DUPLICATE, '您已评价过本次交易');

  const score = parseInt(payload.score, 10);
  if (!(score >= 1 && score <= 5)) return r.fail(r.CODE.PARAM_INVALID, '请选择评分');
  const content = String(payload.content || '').trim();
  if (content.length > 200) return r.fail(r.CODE.PARAM_INVALID, '评价内容不超过 200 字');
  const images = payload.images || [];
  if (images.length > config.LIMITS.MAX_EVAL_IMAGES) {
    return r.fail(r.CODE.PARAM_INVALID, '最多上传 ' + config.LIMITS.MAX_EVAL_IMAGES + ' 张图片');
  }

  const toUserId = isFrom ? rec.to_user_id : rec.from_user_id;
  const toUser = db.find(T.USER, toUserId);
  const row = db.insert(T.EVALUATE, {
    record_id: rec.id,
    post_id: rec.post_id,
    post_type: rec.post_type,
    from_user_id: payload.from_user_id,
    from_nickName: payload.from_nickName || '',
    to_user_id: toUserId,
    to_nickName: toUser ? toUser.nickName : '',
    score: score,
    tags: payload.tags || [],
    content: content,
    images: images,
    anonymous: payload.anonymous ? 1 : 0,
    status: payload.status || 'pass',
    audit_remark: payload.audit_remark || '',
    create_time: Date.now()
  }, 'E');

  db.update(T.RECORD, rec.id, isFrom ? { from_evaluated: 1 } : { to_evaluated: 1 });
  return r.ok(evalDecorate(row, payload.from_user_id));
}

function listForUser(userId, query) {
  const q = query || {};
  let rows = db.filter(T.EVALUATE, function (e) {
    if (String(e.to_user_id) !== String(userId)) return false;
    if (e.status !== 'pass') return false;
    if (e.hidden === 1) return false;   // 评价作者隐藏后公开展示同步收起
    if (q.score && Number(e.score) !== Number(q.score)) return false;
    return true;
  }).sort(function (a, b) { return b.create_time - a.create_time; });

  const total = rows.length;
  let sum = 0;
  rows.forEach(function (e) { sum += e.score; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (e) { return evalDecorate(e, q.viewer_id); });
  res.summary = {
    count: total,
    avg: total ? util.round2(sum / total) : 0,
    good: rows.filter(function (e) { return e.score >= 4; }).length,
    bad: rows.filter(function (e) { return e.score <= 2; }).length
  };
  return r.ok(res);
}

function listByUser(userId, query) {
  const q = query || {};
  /* 我发出的不过滤 hidden：隐藏的评价自己要能看到并再次点击恢复，行上带 hidden 标记 */
  const rows = db.filter(T.EVALUATE, function (e) { return String(e.from_user_id) === String(userId); })
    .sort(function (a, b) { return b.create_time - a.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (e) { return evalDecorate(e, userId); });
  return r.ok(res);
}

function listByRecord(recordId, viewerId) {
  const rows = db.filter(T.EVALUATE, function (e) {
    return e.record_id === recordId && e.status === 'pass' && e.hidden !== 1;
  }).sort(function (a, b) { return a.create_time - b.create_time; });
  return r.ok(rows.map(function (e) { return evalDecorate(e, viewerId); }));
}

/** 隐藏 / 取消隐藏我发出的评价。hidden=1 后所有列表不再展示 */
function hideEvaluate(id, hidden, userId) {
  const e = db.find(T.EVALUATE, id);
  if (!e) return r.fail(r.CODE.NOT_FOUND, '评价不存在或已删除');
  if (String(e.from_user_id) !== String(userId)) return r.fail(r.CODE.NO_PERMISSION, '只能操作自己发出的评价');
  db.update(T.EVALUATE, id, { hidden: hidden ? 1 : 0 });
  return r.ok({ id: id, hidden: hidden ? 1 : 0 });
}

/** 删除我发出的评价（成交记录的已评状态不变，不影响柚币与信用） */
function removeEvaluate(id, userId) {
  const e = db.find(T.EVALUATE, id);
  if (!e) return r.fail(r.CODE.NOT_FOUND, '评价不存在或已删除');
  if (String(e.from_user_id) !== String(userId)) return r.fail(r.CODE.NO_PERMISSION, '只能删除自己发出的评价');
  db.remove(T.EVALUATE, id);
  return r.ok({ id: id });
}

function canEvaluate(recordId, userId) {
  const rec = db.find(T.RECORD, recordId);
  if (!rec) return r.ok({ can: false, reason: '成交记录不存在' });
  const isFrom = String(rec.from_user_id) === String(userId);
  const isTo = String(rec.to_user_id) === String(userId);
  if (!isFrom && !isTo) return r.ok({ can: false, reason: '只有交易双方可以评价' });
  if (rec.status !== 'done') return r.ok({ can: false, reason: '交易完成后才可评价' });
  const done = db.findOne(T.EVALUATE, function (e) {
    return e.record_id === recordId && String(e.from_user_id) === String(userId);
  });
  if (done) return r.ok({ can: false, reason: '您已评价过本次交易', evaluated: true });
  if (rec.deal_time && Date.now() - rec.deal_time > EVAL_WINDOW_DAYS * 24 * 60 * 60 * 1000) {
    return r.ok({ can: false, reason: '已超过 ' + EVAL_WINDOW_DAYS + ' 天评价期', expired: true });
  }
  return r.ok({ can: true, reason: '', record: rec, peer_id: isFrom ? rec.to_user_id : rec.from_user_id });
}

function listPendingEvaluate(query) {
  const rows = db.filter(T.EVALUATE, function (e) { return e.status === 'pending_audit'; })
    .sort(function (a, b) { return a.create_time - b.create_time; });
  const res = db.paginate(rows, (query && query.page) || 1, (query && query.pageSize) || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (e) { return evalDecorate(e, null); });
  return r.ok(res);
}

function auditEvaluate(id, status, remark) {
  const e = db.find(T.EVALUATE, id);
  if (!e) return r.fail(r.CODE.NOT_FOUND, '评价不存在');
  const row = db.update(T.EVALUATE, id, { status: status, audit_remark: remark || '' });
  if (status === 'rejected') {
    const rec = db.find(T.RECORD, e.record_id);
    if (rec) {
      const isFrom = String(rec.from_user_id) === String(e.from_user_id);
      db.update(T.RECORD, e.record_id, isFrom ? { from_evaluated: 0 } : { to_evaluated: 0 });
    }
  }
  return r.ok(row);
}

/* ===================== 举报工单 ===================== */

function reportDecorate(rp) {
  const o = Object.assign({}, rp);
  o.status_text = config.REPORT_STATUS_TEXT[rp.status] || rp.status;
  o.time_text = util.formatTime(rp.create_time);
  o.handle_time_text = rp.handle_time ? util.formatTime(rp.handle_time) : '';
  o.result_text = {
    warn: '警告教育', offline: '下架内容', limit_publish: '限制发布', ban: '模块封禁',
    ignore: '不予处理', valid: '核实有效'
  }[rp.handle_result] || '';
  return o;
}

function createReport(payload) {
  if (!payload.target_id) return r.fail(r.CODE.PARAM_INVALID, '缺少举报对象');
  if (config.REPORT_TYPES.indexOf(payload.type) === -1) return r.fail(r.CODE.PARAM_INVALID, '请选择举报类型');
  const desc = String(payload.description || '').trim();
  if (!desc) return r.fail(r.CODE.PARAM_INVALID, '请填写举报说明');
  if (desc.length > config.LIMITS.REMARK_MAX) return r.fail(r.CODE.PARAM_INVALID, '举报说明不超过 ' + config.LIMITS.REMARK_MAX + ' 字');
  const images = payload.images || [];
  if (images.length > config.LIMITS.MAX_REPORT_IMAGES) {
    return r.fail(r.CODE.PARAM_INVALID, '最多上传 ' + config.LIMITS.MAX_REPORT_IMAGES + ' 张凭证');
  }

  let targetTitle = '';
  let targetUserId = payload.target_user_id || '';
  if (payload.target_type === 'goods' || payload.target_type === 'want') {
    const p = db.find(tableOf(payload.target_type), payload.target_id);
    if (!p) return r.fail(r.CODE.NOT_FOUND, '举报对象不存在');
    targetTitle = p.title;
    targetUserId = targetUserId || p.user_id;
  } else if (payload.target_type === 'user') {
    const u = db.find(T.USER, payload.target_id);
    if (!u) return r.fail(r.CODE.NOT_FOUND, '用户不存在');
    targetTitle = u.nickName;
    targetUserId = targetUserId || u.id;
  } else if (payload.target_type === 'message') {
    const m = db.findOne(T.MESSAGE, function (x) { return x.id === payload.target_id; });
    targetTitle = m ? m.content : '聊天消息';
    targetUserId = targetUserId || (m ? m.from_user_id : '');
  } else if (payload.target_type === 'news') {
    /* P8 报错三类：回读目标行取标题与作者，与云侧 create 的回读分支同形 */
    const n = db.find(T.NEWS, payload.target_id);
    if (!n) return r.fail(r.CODE.NOT_FOUND, '举报对象不存在');
    targetTitle = n.title;
    targetUserId = targetUserId || n.user_id;
  } else if (payload.target_type === 'feed') {
    const f = db.find(T.FEED, payload.target_id);
    if (!f) return r.fail(r.CODE.NOT_FOUND, '举报对象不存在');
    targetTitle = String(f.content || '').slice(0, 30);
    targetUserId = targetUserId || f.user_id;
  } else if (payload.target_type === 'dazi') {
    const z = db.find(T.DAZI_POST, payload.target_id);
    if (!z) return r.fail(r.CODE.NOT_FOUND, '举报对象不存在');
    targetTitle = z.title;
    targetUserId = targetUserId || z.user_id;
  }

  const reporter = db.find(T.USER, payload.reporter_id);
  const row = db.insert(T.REPORT, {
    reporter_id: payload.reporter_id,
    reporter_nickName: reporter ? reporter.nickName : '',
    target_type: payload.target_type,
    target_id: payload.target_id,
    target_title: targetTitle,
    target_user_id: targetUserId,
    type: payload.type,
    description: desc,
    images: images,
    session_id: payload.session_id || '',
    status: config.REPORT_STATUS.PENDING,
    handler_id: '',
    handle_result: '',
    handle_remark: '',
    evidence: payload.evidence || '',
    create_time: Date.now(),
    handle_time: 0
  }, 'RP');
  return r.ok(reportDecorate(row));
}

function listReportsMine(userId, query) {
  const q = query || {};
  const rows = db.filter(T.REPORT, function (x) { return String(x.reporter_id) === String(userId); })
    .sort(function (a, b) { return b.create_time - a.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(reportDecorate);
  return r.ok(res);
}

function listReports(query) {
  const q = query || {};
  let rows = db.all(T.REPORT);
  if (q.status) rows = rows.filter(function (x) { return x.status === q.status; });
  if (q.type) rows = rows.filter(function (x) { return x.type === q.type; });
  if (q.target_type) rows = rows.filter(function (x) { return x.target_type === q.target_type; });
  if (q.keyword) {
    const kw = String(q.keyword).trim();
    rows = rows.filter(function (x) {
      return String(x.target_title || '').indexOf(kw) > -1 || String(x.description || '').indexOf(kw) > -1;
    });
  }
  rows.sort(function (a, b) {
    // 待处理优先，其余按时间倒序
    const wa = a.status === config.REPORT_STATUS.PENDING ? 1 : 0;
    const wb = b.status === config.REPORT_STATUS.PENDING ? 1 : 0;
    return wb - wa || b.create_time - a.create_time;
  });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(reportDecorate);
  res.pending = db.count(T.REPORT, function (x) { return x.status === config.REPORT_STATUS.PENDING; });
  return r.ok(res);
}

function getReportById(id) {
  const rp = db.find(T.REPORT, id);
  if (!rp) return r.fail(r.CODE.NOT_FOUND, '工单不存在');
  const o = reportDecorate(rp);
  if (rp.session_id) {
    o.chat_evidence = db.filter(T.MESSAGE, function (m) { return m.session_id === rp.session_id; });
  }
  o.target_user = rp.target_user_id ? userMock.safe(db.find(T.USER, rp.target_user_id)) : null;
  return r.ok(o);
}

/**
 * 工单处置（管理端）
 * handle_result: ignore 不予处理 / warn 警告教育 / offline 下架内容 / limit_publish 限制发布 / ban 模块封禁
 *                valid 核实有效（P8 报错 +5：不处置被举报方，只奖励报错人 coin_report_reward 柚币）
 */
function handleReport(payload) {
  const rp = db.find(T.REPORT, payload.report_id);
  if (!rp) return r.fail(r.CODE.NOT_FOUND, '工单不存在');
  if (rp.status === config.REPORT_STATUS.HANDLED) return r.fail(r.CODE.STATE_INVALID, '该工单已处理');
  const result = payload.handle_result;
  if (['ignore', 'warn', 'offline', 'limit_publish', 'ban', 'valid'].indexOf(result) === -1) {
    return r.fail(r.CODE.PARAM_INVALID, '处置结果不合法');
  }
  const now = Date.now();
  const sideEffects = [];

  if (result === 'valid') {
    /* V2-plan.2：报错奖励键复用 near_info（云侧 review/report.js 同口径，待甲方追认），
       ref_id='report_'+工单id 幂等；数值经规则引擎读 coin_rules（后台可配） */
    const g = rules.grant(rp.reporter_id, 'near_info', 'report_' + rp.id);
    if (g && g.granted) sideEffects.push('已奖励报错人 ' + g.delta + ' 柚币');
  }

  if (result === 'offline' || result === 'limit_publish' || result === 'ban') {
    // 下架被举报内容
    if (rp.target_type === 'goods' || rp.target_type === 'want') {
      const p = db.find(tableOf(rp.target_type), rp.target_id);
      if (p && ['done', 'offline', 'rejected'].indexOf(p.status) === -1) {
        post.rawUpdate(rp.target_type, p.id, {
          status: 'offline', offline_reason: '举报处理下架：' + rp.type
        });
        sideEffects.push('帖子已下架');
      }
    }
  }
  if (result === 'limit_publish' || result === 'ban') {
    if (!rp.target_user_id) return r.fail(r.CODE.PARAM_INVALID, '缺少被处置用户');
    userMock.control({
      user_id: rp.target_user_id,
      type: result === 'ban' ? config.CONTROL_TYPE.BAN : config.CONTROL_TYPE.LIMIT_PUBLISH,
      reason: '举报工单 ' + rp.id + '：' + rp.type + ' - ' + rp.description,
      days: parseInt(payload.days, 10) || 7,
      operator_id: payload.handler_id || '',
      report_id: rp.id
    });
    sideEffects.push(result === 'ban' ? '已永久封禁该用户的模块权限' : '已限制该用户发布 ' + (parseInt(payload.days, 10) || 7) + ' 天');
  }

  const updated = db.update(T.REPORT, rp.id, {
    status: config.REPORT_STATUS.HANDLED,
    handler_id: payload.handler_id || '',
    handle_result: result,
    handle_remark: payload.handle_remark || '',
    handle_time: now,
    side_effects: sideEffects.join('；')
  });
  return r.ok(reportDecorate(updated));
}

function reportStatistics() {
  const rows = db.all(T.REPORT);
  const byType = {};
  rows.forEach(function (x) { byType[x.type] = (byType[x.type] || 0) + 1; });
  return r.ok({
    total: rows.length,
    pending: rows.filter(function (x) { return x.status === config.REPORT_STATUS.PENDING; }).length,
    processing: rows.filter(function (x) { return x.status === config.REPORT_STATUS.PROCESSING; }).length,
    handled: rows.filter(function (x) { return x.status === config.REPORT_STATUS.HANDLED; }).length,
    by_type: byType
  });
}

/* ===================== 收藏 ===================== */

function toggleFavorite(payload) {
  const key = String(payload.user_id) + '|' + payload.post_type + '|' + payload.post_id;
  const exist = db.findOne(T.FAVORITE, function (f) {
    return String(f.user_id) + '|' + f.post_type + '|' + f.post_id === key;
  });
  if (exist) {
    db.remove(T.FAVORITE, exist.id);
    const p = db.find(tableOf(payload.post_type), payload.post_id);
    if (p) db.update(tableOf(payload.post_type), p.id, { favorite_count: Math.max(0, (p.favorite_count || 0) - 1) });
    return r.ok({ favorited: false });
  }
  const tbl = tableOf(payload.post_type);
  if (!db.find(tbl, payload.post_id)) return r.fail(r.CODE.NOT_FOUND, '内容不存在');
  db.insert(T.FAVORITE, {
    user_id: payload.user_id,
    post_type: payload.post_type,
    post_id: payload.post_id,
    create_time: Date.now()
  }, 'F');
  const p2 = db.find(tbl, payload.post_id);
  if (p2) db.update(tbl, p2.id, { favorite_count: (p2.favorite_count || 0) + 1 });
  return r.ok({ favorited: true });
}

function isFavorited(userId, postType, postId) {
  const f = db.findOne(T.FAVORITE, function (x) {
    return String(x.user_id) === String(userId) && x.post_type === postType && x.post_id === postId;
  });
  return r.ok(!!f);
}

/** 隐藏 / 取消隐藏一条收藏（收藏关系保留，仅列表不展示） */
function setFavoriteHidden(payload) {
  const f = db.findOne(T.FAVORITE, function (x) {
    return String(x.user_id) === String(payload.user_id) &&
      x.post_type === payload.post_type && x.post_id === payload.post_id;
  });
  if (!f) return r.fail(r.CODE.NOT_FOUND, '收藏不存在或已取消');
  db.update(T.FAVORITE, f.id, { hidden: payload.hidden ? 1 : 0 });
  return r.ok({ id: f.id, hidden: payload.hidden ? 1 : 0 });
}

function listFavorites(query) {
  const q = query || {};
  /* 本人隐藏（hidden=1）的收藏默认不展示；with_hidden 仅我的收藏页管理用 */
  const favs = db.filter(T.FAVORITE, function (f) {
    if (String(f.user_id) !== String(q.user_id)) return false;
    if (f.hidden === 1 && !q.with_hidden) return false;
    if (q.post_type && f.post_type !== q.post_type) return false;
    return true;
  }).sort(function (a, b) { return b.create_time - a.create_time; });

  const list = [];
  favs.forEach(function (f) {
    const p = db.find(tableOf(f.post_type), f.post_id);
    if (!p) return;   // 帖子已删除则不展示
    const o = post.decorate(p, { user_id: q.user_id });
    o.post_type = f.post_type;
    o.favorite_time = f.create_time;
    o.hidden = f.hidden === 1 ? 1 : 0;
    if (q.keyword) {
      const kw = String(q.keyword).trim().toLowerCase();
      if (String(o.title).toLowerCase().indexOf(kw) === -1) return;
    }
    list.push(o);
  });
  return r.ok(db.paginate(list, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE));
}

function countFavorites(userId) {
  return r.ok(db.count(T.FAVORITE, function (f) { return String(f.user_id) === String(userId); }));
}

module.exports = {
  EVAL_TAGS: EVAL_TAGS,
  EVAL_WINDOW_DAYS: EVAL_WINDOW_DAYS,
  createEvaluate: createEvaluate,
  listForUser: listForUser,
  listByUser: listByUser,
  hideEvaluate: hideEvaluate,
  removeEvaluate: removeEvaluate,
  listByRecord: listByRecord,
  canEvaluate: canEvaluate,
  listPendingEvaluate: listPendingEvaluate,
  auditEvaluate: auditEvaluate,
  evalDecorate: evalDecorate,
  createReport: createReport,
  listReportsMine: listReportsMine,
  listReports: listReports,
  getReportById: getReportById,
  handleReport: handleReport,
  reportStatistics: reportStatistics,
  reportDecorate: reportDecorate,
  toggleFavorite: toggleFavorite,
  isFavorited: isFavorited,
  setFavoriteHidden: setFavoriteHidden,
  listFavorites: listFavorites,
  countFavorites: countFavorites
};
