/**
 * 云函数 dazi —— 找搭子 handler（一期降级：图文帖 + 评论）
 *
 * dazi_posts 行结构：
 *   user_id / nickName / avatar   发起人
 *   title      标题（≤30）
 *   cat        分类（DAZI_CATS 7 项：运动健身/遛娃亲子/饭搭子/学习备考/拼车出行/宠物/其他，cat 字段精确匹配）
 *   description 图文正文（≤500）
 *   images     图片 ≤9
 *   top        置顶标记（0/1，后台在 review 队列扩展时维护；nbDazi 的 top-card 用它）
 *   official   官方标记（0/1，物业/居委发布）
 *   status     pending 待人工复核 / online 已上线 / rejected 已驳回
 *   audit_status / reject_reason   审核留痕
 *   comms      可见小区数组，空表示全部小区
 *   view_count / comment_count
 *
 * dazi_comments 行结构：post_id / user_id / nickName / avatar / content / status
 *
 * ── 审核策略（与 dev-plan-v2 的对齐说明）────────────────────
 * 帖子：机审通过 → online 直接上线；命中违禁 → pending 进 review 人工复核队列
 *   （复核通过时由 review 触发「发起找搭子 +10」，一期 review 队列扩展时接线）。
 * 评论：机审拦截直发 —— dev-plan-v2 P9 的审核队列只有四类（闲置/求物/动态/周边信息），
 *   不含评论；评论与 IM 消息同级，机审命中即拦，通过即展示。这是刻意的取舍，
 *   若后续评论纳入人工复核队列，只需把 status 默认值改成 pending。
 */
const lib = require('./lib');
const risk = require('./risk');

const CODE = lib.CODE;
const ENUMS = lib.ENUMS;

const COMMENT_MAX = 200;

/** 列表排序：置顶优先，其余按发布时间倒序（nbDazi：top-card + dazi-card） */
function byTopThenTime(a, b) {
  const d = (Number(b.top) || 0) - (Number(a.top) || 0);
  return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
}

function validatePost(data) {
  const title = String(data.title || '').trim();
  if (!title) { throw lib.biz(CODE.PARAM_INVALID, '请填写标题'); }
  if (title.length > ENUMS.LIMITS.TITLE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '标题不超过 ' + ENUMS.LIMITS.TITLE_MAX + ' 字');
  }
  const cat = String(data.cat || '').trim();
  if (ENUMS.DAZI_CATS.indexOf(cat) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '分类必须是 ' + ENUMS.DAZI_CATS.join(' / '));
  }
  const desc = String(data.description || '').trim();
  if (!desc) { throw lib.biz(CODE.PARAM_INVALID, '请填写详细描述'); }
  if (desc.length > ENUMS.LIMITS.DESC_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '描述不超过 ' + ENUMS.LIMITS.DESC_MAX + ' 字');
  }
  const images = [].concat(data.images || []);
  if (images.length > ENUMS.LIMITS.MAX_GOODS_IMAGES) {
    throw lib.biz(CODE.PARAM_INVALID, '图片最多 ' + ENUMS.LIMITS.MAX_GOODS_IMAGES + ' 张');
  }
  return {
    title: title,
    cat: cat,
    description: desc,
    images: images.map(function (u) { return String(u); })
  };
}

/** 帖子机器初审。与 post 的 machineAudit 同词库（_shared/risk.js） */
function machineAudit(data) {
  const check = risk.checkPublish({ title: data.title, description: data.description });
  if (!check.pass) { return { pass: false, reason: check.reason }; }
  return { pass: true, reason: '' };
}

async function forbiddenTipBiz() {
  return lib.biz(CODE.RISK_BLOCKED,
    risk.forbiddenTip(await lib.getConfig('text_forbidden', '')));
}

/* ==================== 帖子·读 ==================== */

/** 已上线帖子。参数：query { cat, longitude, latitude, radius, page, pageSize } */
async function list(ctx) {
  const q = ctx.event.query || {};
  const where = { status: 'online' };
  if (q.cat) { where.cat = String(q.cat); }
  const rows = await lib.findAll('daziPosts', where, { field: 'create_time', dir: 'desc' });
  /* 全站 3 公里曝光：不再按小区隔离；无坐标的存量帖放行 */
  const center = await lib.centerOf(q);
  const visible = lib.filterNearby(rows.sort(byTopThenTime), center, { radius: q.radius });
  const res = lib.paginate(visible, q.page, q.pageSize);
  res.list = await lib.hydrateAuthors(res.list);
  return res;
}

/** 帖子详情。参数：id（浏览数 +1；待审/驳回帖仅本人与管理员可见） */
async function detail(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('daziPosts', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '帖子不存在或已删除'); }
  if (row.status !== 'online') {
    const me = await ctx.loadUser();
    const own = me && String(me.id) === String(row.user_id);
    if (!own && !lib.isAdmin(me)) {
      throw lib.biz(CODE.NOT_FOUND, '帖子不存在或已删除');
    }
  }
  if (row.status === 'online') {
    try {
      await lib.inc('daziPosts', id, 'view_count', 1);
    } catch (e) {
      console.error('[cloud] 搭子帖浏览数自增失败', id, e && e.message);
    }
    row.view_count = (row.view_count || 0) + 1;
  }
  await lib.hydrateAuthors([row]);
  return row;
}

/** 我的发布（全部状态）。参数：query { page, pageSize } */
async function listMine(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('daziPosts', { user_id: me.id },
    { field: 'create_time', dir: 'desc' });
  return lib.paginate(rows, q.page, q.pageSize);
}

/* ==================== 帖子·写 ==================== */

/** 发布。参数：payload { title, cat, description, images } */
async function create(ctx) {
  const me = await ctx.needPublishable();
  const data = validatePost(ctx.event.payload || {});

  const audit = machineAudit(data);
  /* 本地词库通过后，再过微信内容安全（msgSecCheck v2）；命中或接口异常都拦截 */
  if (audit.pass) {
    await lib.safeTextOrThrow([data.title, data.description].join('\n'), ctx.openid, 3);
  }
  const row = Object.assign({}, data, {
    user_id: me.id,
    nickName: me.nickName || '',
    avatar: me.avatar || '',
    top: 0,
    official: 0,
    status: audit.pass ? 'online' : 'rejected',
    audit_status: audit.pass ? ENUMS.AUDIT_STATUS.PASS : ENUMS.AUDIT_STATUS.MACHINE_REJECT,
    reject_reason: audit.reason,
    comms: me.community_id ? [me.community_id] : [],
    view_count: 0,
    comment_count: 0
  });

  const created = await lib.add('daziPosts', row, {
    id: lib.genId('DAZI'),
    openid: ctx.openid
  });
  await lib.audit(ctx, 'dazi.create', created, { cat: created.cat, status: created.status });
  /* 机审直发：命中 → 落库留档后当场拦截，不进人工复核队列 */
  if (!audit.pass) { throw await forbiddenTipBiz(); }
  return created;
}

/** 删除自己的帖（连带删评论；管理员可删任何人的，与 needOwner 语义一致）。参数：id */
async function remove(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('daziPosts', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '帖子不存在或已删除'); }
  await ctx.needOwner(row);

  await lib.remove('daziPosts', id);
  const comments = await lib.findAll('daziComments', { post_id: id });
  for (let i = 0; i < comments.length; i++) {
    await lib.remove('daziComments', comments[i].id);
  }
  await lib.audit(ctx, 'dazi.remove', row, { title: row.title, comments: comments.length });
  return { id: id, removed_comments: comments.length };
}

/* ==================== 评论 ==================== */

/** 评论列表。参数：query { post_id, page, pageSize }（按时间正序，对话感） */
async function comments(ctx) {
  const q = ctx.event.query || {};
  const postId = String(q.post_id || '').trim();
  if (!postId) { throw lib.biz(CODE.PARAM_INVALID, '缺少帖子 id'); }
  const rows = await lib.findAll('daziComments',
    { post_id: postId, status: 'online' },
    { field: 'create_time', dir: 'asc' });
  return lib.paginate(rows, q.page, q.pageSize);
}

/** 发表评论。参数：payload { post_id, content }（机审命中即拦，通过即展示） */
async function comment(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  const postId = String(payload.post_id || '').trim();
  const content = String(payload.content || '').trim();
  if (!content) { throw lib.biz(CODE.PARAM_INVALID, '请填写评论内容'); }
  if (content.length > COMMENT_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '评论不超过 ' + COMMENT_MAX + ' 字');
  }

  const post = await lib.getOne('daziPosts', postId);
  if (!post || post.status !== 'online') {
    throw lib.biz(CODE.NOT_FOUND, '帖子不存在或已删除');
  }

  const check = risk.checkPublish({ content: content });
  if (!check.pass) { throw await forbiddenTipBiz(); }
  await lib.safeTextOrThrow(content, ctx.openid, 2);

  const created = await lib.add('daziComments', {
    post_id: postId,
    user_id: me.id,
    nickName: me.nickName || '',
    avatar: me.avatar || '',
    content: content,
    status: 'online'
  }, { id: lib.genId('DCMT'), openid: ctx.openid });

  try {
    await lib.inc('daziPosts', postId, 'comment_count', 1);
  } catch (e) {
    console.error('[cloud] 评论数自增失败', postId, e && e.message);
  }
  /* P6 评论通知：给帖主建/复用 greet 会话并推提示消息，消息中心「互动消息」可见。
     自己评论自己的帖子不通知；会话 id 与 chat.js 的 convOf 同规则。 */
  if (String(post.user_id) !== String(me.id)) {
    await notifyCommentOwner({
      kind: 'greet',
      ownerId: post.user_id,
      peerId: me.id,
      peerName: me.nickName || '',
      tip: '评论了你的搭子帖',
      summary: content
    });
  }
  return created;
}

/**
 * 评论通知（cloud 侧）：确保帖主 ↔ 评论者的 greet 会话存在并推一条系统提示。
 * 与 chat.js 的 convOf / ensureConv / pushSystem 复用同一会话模型，避免另起炉灶。
 * @param {Object} p { kind, ownerId, peerId, peerName, tip, summary }
 */
async function notifyCommentOwner(p) {
  const ownerId = String(p.ownerId || '');
  const peerId = String(p.peerId || '');
  if (!ownerId || !peerId || ownerId === peerId) { return; }
  const sid = 'CV_' + p.kind + '_' + [ownerId, peerId].sort().join('_');
  const existed = await lib.getOne('convs', sid);
  if (!existed) {
    try {
      await lib.add('convs', {
        kind: p.kind,
        members: [ownerId, peerId],
        ref_id: '',
        pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
      }, { id: sid });
    } catch (e) {
      /* 并发下可能已由对方创建，重读一次即可；失败也不影响评论落库 */
      console.error('[cloud] 评论通知会话创建失败', sid, e && e.message);
    }
  }
  try {
    await lib.add('messages', {
      session_id: sid, post_type: '', post_id: '', apply_id: '',
      from_user_id: peerId, to_user_id: ownerId, type: 'text',
      content: (p.peerName || '邻居') + ' ' + p.tip + '：' + (p.summary || ''),
      blocked: 0, block_reason: '', read_flag: 0
    });
  } catch (e) {
    console.error('[cloud] 评论通知消息写入失败', sid, e && e.message);
  }
}

/** 删除自己的评论。参数：id */
async function removeComment(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('daziComments', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '评论不存在或已删除'); }
  await ctx.needOwner(row);

  await lib.remove('daziComments', id);
  try {
    await lib.inc('daziPosts', row.post_id, 'comment_count', -1);
  } catch (e) {
    console.error('[cloud] 评论数自减失败', row.post_id, e && e.message);
  }
  return { id: id };
}

module.exports = lib.mount({
  'dazi.list': list,
  'dazi.detail': detail,
  'dazi.create': create,
  'dazi.listMine': listMine,
  'dazi.remove': remove,
  'dazi.comments': comments,
  'dazi.comment': comment,
  'dazi.removeComment': removeComment
});
