/**
 * Mock 找搭子数据源（P5）
 * 对应集合：dazi_posts → tbl_dazi_post / dazi_comments → tbl_dazi_comment
 * 与 cloud 侧 dazi 云函数挂载的 8 个 action 同名同参同返回。
 *
 * 与 feed 的差异：评论走独立表 dazi_comments（云函数 findAll daziComments），
 * 不做 feeds 式内嵌——删帖连带删评论、评论计数增减两处维护。
 * 审核策略（与 cloud dazi/dazi.js 互为镜像）：
 *   帖子机审通过 → online 直接上线；命中违禁 → pending 进人工复核队列；
 *   评论机审命中即拦直发（不入人工复核队列，与 IM 消息同级，刻意取舍）。
 *
 * 明确缓做（dev-plan-v2 P5）：joinDazi 报名 / 成团判定 / 进群 / 活动完成 +10 柚币。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const store = require('../../core/store');
const risk = require('../../core/risk');
const location = require('../../core/location');
const userMock = require('./user');

const T = db.TABLE;

const COMMENT_MAX = 200;
const ADMIN_ROLES = ['super_admin', 'property_admin'];

function isAdmin(u) {
  return !!u && ADMIN_ROLES.indexOf(u.role) > -1;
}

/** 当前登录用户（mock 无服务端身份，「当前登录者」取 store 当前用户） */
function meUser() {
  const id = store.getUserId();
  return id ? db.find(T.USER, id) : null;
}

/** 发布前置校验，与 cloud ctx.needPublishable 同义：登录 + 模块开关 + 生效管控 */
function needPublishable() {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  if (String(store.cfg('module_switch', '1')) === '0') {
    return r.fail(r.CODE.MODULE_CLOSED);
  }
  return userMock.checkControl(me.id).then(function (res) {
    if (res.data && res.data.blocked) {
      return r.fail(r.CODE.CONTROLLED, res.data.reason || '');
    }
    return r.ok(me);
  });
}

/** 任意写操作前置校验，与 cloud ctx.needWritable 同义：仅封禁拦截（评论不拦限发） */
function needWritable() {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  return userMock.checkControl(me.id).then(function (res) {
    if (res.data && res.data.banned) {
      return r.fail(r.CODE.CONTROLLED, res.data.reason || '');
    }
    return r.ok(me);
  });
}

/** 归属校验，与 cloud ctx.needOwner 同义：本人或管理员放行 */
function needOwner(row) {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  if (String(row.user_id) === String(me.id) || isAdmin(me)) return r.ok(me);
  return r.fail(r.CODE.NO_PERMISSION);
}

/** 列表排序：置顶优先，其余按发布时间倒序（nbDazi：top-card + dazi-card），与 cloud byTopThenTime 同义 */
function byTopThenTime(a, b) {
  const d = (Number(b.top) || 0) - (Number(a.top) || 0);
  return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
}

/** 帖子内容校验，与 cloud dazi.js validatePost 同义。同步返回 Res 对象 */
function validatePost(data) {
  const title = String(data.title || '').trim();
  if (!title) return util.fail(r.CODE.PARAM_INVALID, '请填写标题');
  if (title.length > config.LIMITS.TITLE_MAX) {
    return util.fail(r.CODE.PARAM_INVALID, '标题不超过 ' + config.LIMITS.TITLE_MAX + ' 字');
  }
  const cat = String(data.cat || '').trim();
  if (config.DAZI_CATS.indexOf(cat) === -1) {
    return util.fail(r.CODE.PARAM_INVALID, '分类必须是 ' + config.DAZI_CATS.join(' / '));
  }
  const desc = String(data.description || '').trim();
  if (!desc) return util.fail(r.CODE.PARAM_INVALID, '请填写详细描述');
  if (desc.length > config.LIMITS.DESC_MAX) {
    return util.fail(r.CODE.PARAM_INVALID, '描述不超过 ' + config.LIMITS.DESC_MAX + ' 字');
  }
  const images = [].concat(data.images || []);
  if (images.length > config.LIMITS.MAX_GOODS_IMAGES) {
    return util.fail(r.CODE.PARAM_INVALID, '图片最多 ' + config.LIMITS.MAX_GOODS_IMAGES + ' 张');
  }
  return util.ok({
    title: title,
    cat: cat,
    description: desc,
    images: images.map(String)
  });
}

/** 已上线帖子。query: { cat, longitude, latitude, radius, page, pageSize }
 *  （cat 字段精确匹配；全站 3 公里曝光，不再按小区隔离） */
function list(query) {
  const q = query || {};
  let rows = db.filter(T.DAZI_POST, function (p) { return p.status === 'online'; });
  if (q.cat) rows = rows.filter(function (p) { return p.cat === String(q.cat); });
  /* 全站 3 公里曝光：不再按小区隔离；无坐标的存量帖放行 */
  const visible = location.filterNearby(rows.slice().sort(byTopThenTime), q, { radius: q.radius });
  const res = db.paginate(visible, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  db.hydrateAuthors(res.list);
  return r.ok(res);
}

/** 帖子详情：浏览数 +1；待审/驳回帖仅本人与管理员可见（与 cloud 同义） */
function detail(id) {
  const row = db.find(T.DAZI_POST, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '帖子不存在或已删除');
  const me = meUser();
  if (row.status !== 'online') {
    const own = me && String(row.user_id) === String(me.id);
    if (!own && !isAdmin(me)) return r.fail(r.CODE.NOT_FOUND, '帖子不存在或已删除');
  }
  if (row.status === 'online') {
    db.update(T.DAZI_POST, id, { view_count: (row.view_count || 0) + 1 });
    row.view_count = (row.view_count || 0) + 1;
  }
  db.hydrateAuthors([row]);
  return r.ok(row);
}

/** 我的发布（全部状态）。query: { page, pageSize } */
function listMine(query) {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const q = query || {};
  const rows = db.filter(T.DAZI_POST, function (p) {
    return String(p.user_id) === String(me.id);
  }).sort(function (a, b) { return b.create_time - a.create_time; });
  return r.ok(db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE));
}

/** 发布。data: { title, cat, description, images }（机审直发：通过即 online；一期不发不扣柚币） */
function create(data) {
  return needPublishable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const v = validatePost(data || {});
    if (!v.ok) return v;

    const check = risk.checkPublish({ title: v.data.title, description: v.data.description });
    const now = Date.now();
    const row = Object.assign({}, v.data, {
      user_id: me.id,
      nickName: me.nickName || '',
      avatar: me.avatar || '',
      top: 0,
      official: 0,
      /* 机审直发：通过 → online 立即展示；命中 → rejected 落库留档并当场拦截 */
      status: check.pass ? 'online' : 'rejected',
      audit_status: check.pass ? config.AUDIT_STATUS.PASS : config.AUDIT_STATUS.MACHINE_REJECT,
      reject_reason: check.reason,
      comms: me.community_id ? [me.community_id] : [],
      view_count: 0,
      comment_count: 0,
      create_time: now,
      update_time: now
    });
    row.id = util.genId('DAZI');
    db.insert(T.DAZI_POST, row);

    if (!check.pass) return r.fail(r.CODE.RISK_BLOCKED, risk.forbiddenTip());
    return r.ok(row);
  });
}

/** 删除自己的帖（管理员可删任何人的；连带删评论）。参数：id */
function remove(id) {
  const row = db.find(T.DAZI_POST, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '帖子不存在或已删除');
  return needOwner(row).then(function (res) {
    if (!res.ok) return res;
    db.remove(T.DAZI_POST, id);
    const comments = db.filter(T.DAZI_COMMENT, function (c) {
      return String(c.post_id) === String(id);
    });
    comments.forEach(function (c) { db.remove(T.DAZI_COMMENT, c.id); });
    return r.ok({ id: id, removed_comments: comments.length });
  });
}

/** 评论列表。query: { post_id, page, pageSize }（按时间正序，对话感） */
function comments(query) {
  const q = query || {};
  const postId = String(q.post_id || '').trim();
  if (!postId) return r.fail(r.CODE.PARAM_INVALID, '缺少帖子 id');
  const rows = db.filter(T.DAZI_COMMENT, function (c) {
    return String(c.post_id) === postId && c.status === 'online';
  }).sort(function (a, b) { return a.create_time - b.create_time; });
  return r.ok(db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE));
}

/** 发表评论。payload: { post_id, content }（机审命中即拦，通过即展示） */
function comment(payload) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const p = payload || {};
    const postId = String(p.post_id || '').trim();
    const content = String(p.content || '').trim();
    if (!content) return r.fail(r.CODE.PARAM_INVALID, '请填写评论内容');
    if (content.length > COMMENT_MAX) return r.fail(r.CODE.PARAM_INVALID, '评论不超过 ' + COMMENT_MAX + ' 字');

    const post = db.find(T.DAZI_POST, postId);
    if (!post || post.status !== 'online') return r.fail(r.CODE.NOT_FOUND, '帖子不存在或已删除');

    const check = risk.checkPublish({ content: content });
    if (!check.pass) return r.fail(r.CODE.RISK_BLOCKED, risk.forbiddenTip());

    const item = {
      id: util.genId('DCMT'),
      post_id: postId,
      user_id: me.id,
      nickName: me.nickName || '',
      avatar: me.avatar || '',
      content: content,
      status: 'online',
      create_time: Date.now(),
      update_time: Date.now()
    };
    db.insert(T.DAZI_COMMENT, item);
    db.update(T.DAZI_POST, postId, { comment_count: (post.comment_count || 0) + 1 });
    /* P6 评论通知：给帖主建/复用 greet 会话并推提示消息，消息中心「互动消息」可见。
       自己评论自己的帖子不通知；会话语义与 chat.js 的 convOf / ensureConv 完全一致。 */
    if (String(post.user_id) !== String(me.id)) {
      notifyCommentOwner({
        kind: 'greet',
        ownerId: post.user_id,
        peerId: me.id,
        peerName: me.nickName || '',
        tip: '评论了你的搭子帖',
        summary: content
      });
    }
    return r.ok(item);
  });
}

/**
 * 评论通知（mock 侧）：确保帖主 ↔ 评论者的 greet 会话存在并推一条系统提示。
 * 与 chat.js 的 convOf / ensureConv / pushSystem 复用同一会话模型，避免另起炉灶。
 * @param {Object} p { kind, ownerId, peerId, peerName, tip, summary }
 */
function notifyCommentOwner(p) {
  const ownerId = String(p.ownerId || '');
  const peerId = String(p.peerId || '');
  if (!ownerId || !peerId || ownerId === peerId) return;
  const sid = 'CV_' + p.kind + '_' + [ownerId, peerId].sort().join('_');
  if (!db.find(T.CONV, sid)) {
    db.insert(T.CONV, {
      id: sid,
      kind: p.kind,
      members: [ownerId, peerId],
      ref_id: '',
      pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
    });
  }
  db.insert(T.MESSAGE, {
    session_id: sid, post_type: '', post_id: '', apply_id: '',
    from_user_id: peerId, to_user_id: ownerId, type: 'text',
    content: (p.peerName || '邻居') + ' ' + p.tip + '：' + (p.summary || ''),
    blocked: 0, block_reason: '', read_flag: 0, create_time: Date.now()
  }, 'M');
}

/** 删除自己的评论。参数：id（管理员可删任何人的，评论数 -1） */
function removeComment(id) {
  const row = db.find(T.DAZI_COMMENT, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '评论不存在或已删除');
  return needOwner(row).then(function (res) {
    if (!res.ok) return res;
    db.remove(T.DAZI_COMMENT, id);
    const post = db.find(T.DAZI_POST, row.post_id);
    if (post) {
      db.update(T.DAZI_POST, post.id, { comment_count: Math.max(0, (post.comment_count || 0) - 1) });
    }
    return r.ok({ id: id });
  });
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
