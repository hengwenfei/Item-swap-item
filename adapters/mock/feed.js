/**
 * Mock 小区新鲜事数据源（P3）
 * 对应表：feeds → tbl_feed
 * 与 cloud 侧 post 云函数挂载的 feed.* 六个 action 同形；
 * P9 起复核队列 feed.listPendingAudit / feed.audit 落在 review 云函数，mock 侧在此同形补齐。
 *
 * 点赞与评论内嵌 feeds 文档（liked_by / comments 数组）是 24 集合约束下的一期取舍，
 * 与 cloud 侧注释互为镜像：无事务下「读-改-整写」存在并发覆盖风险，量小可接受。
 * 审核策略：帖子机审通过 → online 直接上线；命中违禁 → pending 进 review 复核队列；
 * 评论机审拦截直发。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const store = require('../../core/store');
const risk = require('../../core/risk');
const loc = require('../../core/location');
const userMock = require('./user');
const rules = require('./rules');
const COMM = require('../../mock-data/communities');

const T = db.TABLE;

const COMMENT_MAX = 200;
/** 图片 / 动图 / 视频数量上限（与发布端一致） */
const MEDIA_MAX = config.LIMITS.MAX_GOODS_IMAGES;
/** 小区新鲜事曝光半径（km）：直径 3km = 半径 1.5km，与 cloud feed.js 同源 */
const FEED_RADIUS_KM = 1.5;
/** 距离过滤启用阈值：全站在线动态超过 12 条后只展示当前小区直径 3km 内（与 cloud 同源） */
const FEED_NEAR_LIMIT = 12;
const ADMIN_ROLES = ['super_admin', 'property_admin'];

/** 混合媒体规范化（与 cloud feed.js normMedia 同义） */
function normMedia(raw, legacy) {
  const list = Array.isArray(raw) ? raw : [];
  const source = list.length ? list : [].concat(legacy || []);
  const seen = {};
  const media = [];
  source.forEach(function (m) {
    if (media.length >= MEDIA_MAX) return;
    let type = 'image';
    let url = '';
    let poster = '';
    let w = 0;
    let h = 0;
    let duration = 0;
    if (typeof m === 'string') {
      url = m;
    } else if (m && typeof m === 'object') {
      type = m.type === 'video' ? 'video' : 'image';
      url = m.url;
      poster = m.poster;
      w = m.w;
      h = m.h;
      duration = m.duration;
    }
    url = String(url || '').trim().slice(0, 500);
    if (!url || seen[url]) return;
    seen[url] = true;
    const item = { type: type, url: url };
    const nw = Number(w) || 0;
    const nh = Number(h) || 0;
    if (nw > 0 && nh > 0) { item.w = nw; item.h = nh; }
    if (type === 'video') {
      item.poster = String(poster || '').trim().slice(0, 500);
      item.duration = Number(duration) || 0;
    }
    media.push(item);
  });
  return {
    media: media,
    images: media.filter(function (m) { return m.type === 'image'; }).map(function (m) { return m.url; })
  };
}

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

/** 任意写操作前置校验，与 cloud ctx.needWritable 同义：仅封禁拦截（点赞/评论不拦限发） */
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

/** 小区新鲜事词条：后台配置优先，缺省回退 config.FEED_CATS（与 services.config.feedCats 同口径） */
function servicesFeedCats() {
  const raw = store.cfg('feed_cats', '');
  const list = String(raw || '').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
  return list.length ? list : config.FEED_CATS.slice();
}

/** 帖子内容校验，与 cloud feed.js validatePost 同义。同步返回 Res 对象（util.ok/fail） */
function validatePost(data) {
  const content = String(data.content || '').trim();
  if (!content) return util.fail(r.CODE.PARAM_INVALID, '请填写动态内容');
  if (content.length > config.LIMITS.DESC_MAX) {
    return util.fail(r.CODE.PARAM_INVALID, '内容不超过 ' + config.LIMITS.DESC_MAX + ' 字');
  }
  /* 词条与云端同口径：后台 configs.feed_cats 优先，缺省回退 config.FEED_CATS */
  const allow = servicesFeedCats();
  const cat = String(data.cat || '').trim();
  if (allow.indexOf(cat) === -1) {
    return util.fail(r.CODE.PARAM_INVALID, '分类必须是 ' + allow.join(' / '));
  }
  const rawCount = (Array.isArray(data.media) && data.media.length)
    ? data.media.length : [].concat(data.images || []).length;
  if (rawCount > MEDIA_MAX) {
    return util.fail(r.CODE.PARAM_INVALID, '图片/视频最多 ' + MEDIA_MAX + ' 个');
  }
  const pack = normMedia(data.media, data.images);
  const hasLoc = loc.isValidCoords(data.longitude, data.latitude);
  return util.ok({
    content: content,
    cat: cat,
    images: pack.images,
    media: pack.media,
    longitude: hasLoc ? Number(data.longitude) : null,
    latitude: hasLoc ? Number(data.latitude) : null
  });
}

/** 补全展示字段：liked / favorited（当前登录人是否已赞/已收藏）。liked_by / favorited_by 数组不出参 */
function decorate(row, meId) {
  const likedBy = [].concat(row.liked_by || []);
  const favBy = [].concat(row.favorited_by || []);
  const o = Object.assign({}, row);
  delete o.liked_by;
  delete o.favorited_by;
  o.liked = meId ? likedBy.indexOf(String(meId)) > -1 : false;
  o.favorited = meId ? favBy.indexOf(String(meId)) > -1 : false;
  o.favorite_count = Number(row.favorite_count) || 0;
  o.time_text = util.timeAgo(row.create_time);
  return o;
}

/** 通知用标题：正文首行，超 30 字截断 */
function feedTitle(row) {
  const t = String((row && row.content) || '').split('\n')[0].trim();
  return t.length > 30 ? t.slice(0, 30) + '…' : t;
}

/** 列表卡片投影（与 cloud feed.js toCard 同形）：只下发首项媒体与基础展示字段 */
function toCard(row) {
  let first = (Array.isArray(row.media) && row.media[0]) || null;
  if (!first) {
    const imgs = [].concat(row.images || []);
    if (imgs.length) { first = { type: 'image', url: imgs[0] }; }
  }
  return {
    id: row.id,
    user_id: row.user_id,
    content: row.content,
    cat: row.cat,
    hidden: row.hidden === 1 ? 1 : 0,
    like_count: row.like_count || 0,
    comment_count: row.comment_count || 0,
    view_count: row.view_count || 0,
    liked: !!row.liked,
    nickName: row.nickName || '',
    avatar: row.avatar || '',
    role: row.role || '',
    verified: row.verified,
    owner_verified: row.owner_verified,
    create_time: row.create_time,
    media: first ? [first] : [],
    images: first && first.type !== 'video' ? [first.url] : []
  };
}

/** 解析浏览中心点：显式坐标优先，其次 query.community_id，最后当前用户小区。
 *  返回带 cid，阈值判定按「该小区自己的动态数」计算（与 cloud 同义）。 */
function resolveCenter(q, me) {
  /* 与 cloud feed.js 同口径：小区坐标优先，实时定位仅兜底 */
  const cid = String(q.community_id || (me && me.community_id) || '');
  const c = cid ? COMM.LIST.filter(function (x) { return String(x.id) === cid; })[0] : null;
  if (c && loc.isValidCoords(c.lng, c.lat)) {
    return { lng: c.lng, lat: c.lat, cid: cid };
  }
  if (loc.isValidCoords(q.lng, q.lat)) {
    return { lng: Number(q.lng), lat: Number(q.lat), cid: cid };
  }
  return null;
}

/**
 * 直径 3km（半径 1.5km）过滤：无坐标的存量动态放行；不豁免发布者本人——
 * 切换小区后自己在其他小区发的动态同样受限（与 cloud feed.js 同源）。
 */
function filterByFeedRadius(rows, center) {
  if (!center) return rows;
  return rows.filter(function (row) {
    if (!loc.isValidCoords(row.longitude, row.latitude)) return true;
    const d = loc.haversine(center.lng, center.lat, row.longitude, row.latitude);
    return d >= 0 && d <= FEED_RADIUS_KM;
  });
}

/** 已上线动态。query: { cat, user_id, community_id, lng, lat, kw, page, pageSize } */
function list(query) {
  const q = query || {};
  /* 作者隐藏（hidden=1）默认所有列表不展示；with_hidden 仅本人查自己时生效（我的动态页管理用） */
  const me = meUser();
  const withHidden = !!(q.with_hidden && q.user_id && me && String(q.user_id) === String(me.id));
  let rows = db.filter(T.FEED, function (f) {
    return f.status === 'online' && (withHidden || f.hidden !== 1);
  });
  if (q.cat) rows = rows.filter(function (f) { return f.cat === String(q.cat); });
  if (q.user_id) rows = rows.filter(function (f) { return String(f.user_id) === String(q.user_id); });
  rows.sort(function (a, b) { return b.create_time - a.create_time; });
  /* 条件式距离过滤：阈值基数 = 当前小区自己的动态数（comms[0]/community_id 匹配），
     不是全站池——切到内容少的小区全量展示，避免整页空白（与 cloud 同口径） */
  const center = resolveCenter(q, me);
  let visible = rows;
  if (center) {
    const inComm = rows.filter(function (f) {
      return String((f.comms && f.comms[0]) || f.community_id || '') === center.cid;
    }).length;
    if (inComm > FEED_NEAR_LIMIT) {
      visible = filterByFeedRadius(rows, center);
    }
  }
  /* 关键词搜索（首页搜索页）：正文 / 分类命中，与 cloud feed.js 同口径 */
  const kw = String(q.kw || '').trim().toLowerCase();
  if (kw) {
    visible = visible.filter(function (f) {
      return String(f.content || '').toLowerCase().indexOf(kw) > -1 ||
        String(f.cat || '').toLowerCase().indexOf(kw) > -1;
    });
  }
  const res = db.paginate(visible, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  db.hydrateAuthors(res.list);
  res.list = res.list.map(function (f) { return toCard(decorate(f, me && me.id)); });
  return r.ok(res);
}

/** 动态详情：浏览数 +1；待审/驳回帖仅本人与管理员可见（与 cloud 同义） */
function detail(id) {
  const row = db.find(T.FEED, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');
  const me = meUser();
  if (row.status !== 'online') {
    const own = me && String(me.id) === String(row.user_id);
    if (!own && !isAdmin(me)) return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');
  }
  if (row.status === 'online') {
    db.update(T.FEED, id, { view_count: (row.view_count || 0) + 1 });
    row.view_count = (row.view_count || 0) + 1;
  }
  db.hydrateAuthors([row]);
  return r.ok(decorate(row, me && me.id));
}

/** 发布动态。data: { content, cat, images }
 * 发布奖励：publish_feed +1（每日上限 5 次），机审通过即发；
 * 复核通过不再发 +1。spend 幂等键 'PUB_'+feedId 与云侧 feed 云函数同键。 */
function create(data) {
  return needPublishable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const v = validatePost(data || {});
    if (!v.ok) return v;

    const check = risk.checkPublish({ content: v.data.content });

    const now = Date.now();
    const row = Object.assign({}, v.data, {
      user_id: me.id,
      nickName: me.nickName || '',
      avatar: me.avatar || '',
      role: me.role || 'user',
      verified: me.verified === 0 ? 0 : 1,
      like_count: 0,
      liked_by: [],
      favorite_count: 0,
      favorited_by: [],
      comments: [],
      comment_count: 0,
      view_count: 0,
      /* 机审直发：通过 → online 立即展示；命中 → rejected 落库留档并当场拦截 */
      status: check.pass ? 'online' : 'rejected',
      audit_status: check.pass ? config.AUDIT_STATUS.PASS : config.AUDIT_STATUS.MACHINE_REJECT,
      reject_reason: check.pass ? '' : check.reason,
      comms: me.community_id ? [me.community_id] : [],
      create_time: now,
      update_time: now
    });
    row.id = util.genId('FEED');

    db.insert(T.FEED, row);
    if (!check.pass) return r.fail(r.CODE.RISK_BLOCKED, risk.forbiddenTip());
    /* 发布奖励：publish_feed +1（每日上限 5 次由规则引擎控制），机审命中不奖励 */
    const g = rules.grant(me.id, 'publish_feed', 'RW_' + row.id);
    const got = g && g.granted ? (Number(g.delta) || 0) : 0;
    return r.ok(Object.assign({}, row, { rewarded: got > 0, coin: got }));
  });
}

/** 点赞切换。参数：id */
function like(id) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const row = db.find(T.FEED, id);
    if (!row || row.status !== 'online') return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');

    const likedBy = [].concat(row.liked_by || []);
    const at = likedBy.indexOf(String(me.id));
    let liked;
    if (at > -1) {
      likedBy.splice(at, 1);
      liked = false;
    } else {
      likedBy.push(String(me.id));
      liked = true;
    }
    const count = Math.max(0, (row.like_count || 0) + (liked ? 1 : -1));
    db.update(T.FEED, id, { liked_by: likedBy, like_count: count });
    /* 点赞通知：仅正向点赞且非本人动态时提醒作者 */
    if (liked && String(row.user_id) !== String(me.id)) {
      notifyCommentOwner({
        ownerId: row.user_id,
        peerId: me.id,
        peerName: me.nickName || '',
        tip: '赞了你的动态',
        postType: 'feed',
        postId: id,
        postTitle: feedTitle(row)
      });
    }
    return r.ok({ id: id, liked: liked, like_count: count });
  });
}

/** 收藏切换。参数：id（favorited_by 内嵌数组 + favorite_count 增减） */
function favorite(id) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const row = db.find(T.FEED, id);
    if (!row || row.status !== 'online') return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');

    const favBy = [].concat(row.favorited_by || []);
    const at = favBy.indexOf(String(me.id));
    let favorited;
    if (at > -1) {
      favBy.splice(at, 1);
      favorited = false;
    } else {
      favBy.push(String(me.id));
      favorited = true;
    }
    const count = Math.max(0, (row.favorite_count || 0) + (favorited ? 1 : -1));
    db.update(T.FEED, id, { favorited_by: favBy, favorite_count: count });
    /* 收藏通知：仅首次收藏且非本人动态时提醒作者 */
    if (favorited && String(row.user_id) !== String(me.id)) {
      notifyCommentOwner({
        ownerId: row.user_id,
        peerId: me.id,
        peerName: me.nickName || '',
        tip: '收藏了你的动态',
        postType: 'feed',
        postId: id,
        postTitle: feedTitle(row)
      });
    }
    return r.ok({ id: id, favorited: favorited, favorite_count: count });
  });
}

/** 发表评论。参数：id, content, replyTo（机审命中即拦，通过即展示；replyTo 非空挂到父评论下） */
function comment(id, content, replyTo, images) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const text = String(content || '').trim();
    /* 图片评论：一级评论 ≤3 图（与聊天发图同源），纯图可发；回复暂不支持图 */
    const imgs = [].concat(images || [])
      .filter(function (s) { return typeof s === 'string' && s; })
      .slice(0, 3);
    if (!text && !imgs.length) return r.fail(r.CODE.PARAM_INVALID, '说点什么或配张图吧');
    if (text.length > COMMENT_MAX) return r.fail(r.CODE.PARAM_INVALID, '评论不超过 ' + COMMENT_MAX + ' 字');

    const row = db.find(T.FEED, id);
    if (!row || row.status !== 'online') return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');

    if (text) {
      const check = risk.checkPublish({ content: text });
      if (!check.pass) return r.fail(r.CODE.RISK_BLOCKED, risk.forbiddenTip());
    }

    const replyToId = String(replyTo || '').trim();
    const comments = [].concat(row.comments || []);
    const count = (row.comment_count || 0) + 1;
    const base = {
      peerId: me.id,
      peerName: me.nickName || '',
      postType: 'feed',
      postId: id,
      postTitle: feedTitle(row),
      summary: text || '[图片]'
    };

    /* 回复：写入父评论的 replies（[昵称, 内容]），不新增一级评论 */
    if (replyToId) {
      const parent = comments.filter(function (c) { return String(c.id) === replyToId; })[0];
      if (!parent) return r.fail(r.CODE.NOT_FOUND, '被回复的评论已删除');
      parent.replies = [].concat(parent.replies || []);
      parent.replies.push({
        id: util.genId('FRPL'),
        user_id: me.id,
        nickName: me.nickName || '邻居',
        content: text,
        create_time: Date.now()
      });
      db.update(T.FEED, id, { comments: comments, comment_count: count });
      notifyCommentOwner(Object.assign({ ownerId: parent.user_id, tip: '回复了你的评论' }, base));
      /* 父评论作者不是帖主时，帖主也收到提醒；自己回复自己只跳过 */
      if (String(row.user_id) !== String(parent.user_id) && String(row.user_id) !== String(me.id)) {
        notifyCommentOwner(Object.assign({ ownerId: row.user_id, tip: '回复了你的动态评论' }, base));
      }
      return r.ok({ id: replyToId, reply: parent.replies, comment_count: count });
    }

    const item = {
      id: util.genId('FCMT'),
      user_id: me.id,
      nickName: me.nickName || '',
      avatar: me.avatar || '',
      content: text,
      images: imgs,
      create_time: Date.now()
    };
    comments.push(item);
    db.update(T.FEED, id, { comments: comments, comment_count: count });
    /* P6 评论通知：给帖主建/复用 greet 会话并推提示消息，消息中心「互动消息」可见。
       自己评论自己的帖子不通知；会话语义与 chat.js 的 convOf / ensureConv 完全一致。 */
    if (String(row.user_id) !== String(me.id)) {
      notifyCommentOwner(Object.assign({ ownerId: row.user_id, tip: '评论了你的动态' }, base));
    }
    return r.ok(item);
  });
}

/**
 * 评论通知（mock 侧）：与 cloud 同规则，汇入帖主唯一的「系统通知」会话
 * （抖音式消息中心），消息页只出现一条带未读的入口。
 */
function notifyCommentOwner(p) {
  const ownerId = String(p.ownerId || '');
  const peerId = String(p.peerId || '');
  if (!ownerId || !peerId || ownerId === peerId) return;
  const sid = 'CV_sys_' + ownerId;
  if (!db.find(T.CONV, sid)) {
    db.insert(T.CONV, {
      id: sid,
      kind: 'sys',
      members: [ownerId],
      ref_id: '',
      pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
    });
  }
  const ref = p.postTitle ? '「' + p.postTitle + '」' : '';
  db.insert(T.MESSAGE, {
    session_id: sid, post_type: p.postType || '', post_id: p.postId || '', apply_id: '',
    from_user_id: 'system', to_user_id: ownerId, type: 'text',
    content: (p.peerName || '邻居') + ' ' + p.tip + ref + (p.summary ? '：' + p.summary : ''),
    blocked: 0, block_reason: '', read_flag: 0, create_time: Date.now()
  }, 'M');
}

/**
 * 删除评论：仅评论作者本人或动态作者可删；
 * 从内嵌 comments 数组移除并把 comment_count 减 1（不小于 0）。
 */
function deleteComment(id, commentId) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const row = db.find(T.FEED, id);
    if (!row) return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');

    const comments = [].concat(row.comments || []);
    let at = -1;
    for (let i = 0; i < comments.length; i++) {
      if (String(comments[i].id) === String(commentId)) { at = i; break; }
    }
    if (at < 0) return r.fail(r.CODE.NOT_FOUND, '评论不存在或已删除');

    const c = comments[at];
    const isAuthor = String(c.user_id) === String(me.id);
    const isPostOwner = String(row.user_id) === String(me.id);
    if (!isAuthor && !isPostOwner) return r.fail(r.CODE.NO_PERMISSION, '只能删除自己的评论');

    comments.splice(at, 1);
    const count = Math.max(0, (row.comment_count || 0) - 1);
    db.update(T.FEED, id, { comments: comments, comment_count: count });
    return r.ok({ id: commentId, comment_count: count });
  });
}

/** 删除回复（回复作者本人或动态作者；从父评论 replies 移除 + comment_count -1） */
function deleteReply(id, commentId, replyId) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const row = db.find(T.FEED, id);
    if (!row) return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');

    const comments = [].concat(row.comments || []);
    const parent = comments.filter(function (c) { return String(c.id) === String(commentId); })[0];
    if (!parent) return r.fail(r.CODE.NOT_FOUND, '评论不存在或已删除');

    const replies = [].concat(parent.replies || []);
    let at = -1;
    for (let i = 0; i < replies.length; i++) {
      if (!Array.isArray(replies[i]) && String(replies[i].id) === String(replyId)) { at = i; break; }
    }
    if (at < 0) return r.fail(r.CODE.NOT_FOUND, '回复不存在或已删除');

    const reply = replies[at];
    const isAuthor = String(reply.user_id) === String(me.id);
    const isPostOwner = String(row.user_id) === String(me.id);
    if (!isAuthor && !isPostOwner) return r.fail(r.CODE.NO_PERMISSION, '只能删除自己的回复');

    replies.splice(at, 1);
    parent.replies = replies;
    const count = Math.max(0, (row.comment_count || 0) - 1);
    db.update(T.FEED, id, { comments: comments, comment_count: count });
    return r.ok({ id: id, comment_id: commentId, reply_id: replyId, comment_count: count });
  });
}

/** 删除动态（本人或管理员；评论内嵌随帖删除） */
function remove(id) {
  const row = db.find(T.FEED, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');
  return needOwner(row).then(function (res) {
    if (!res.ok) return res;
    db.remove(T.FEED, id);
    return r.ok({ id: id });
  });
}

/** 隐藏 / 取消隐藏动态（本人或管理员；hidden=1 后所有列表不再展示） */
function hide(id, hidden) {
  const row = db.find(T.FEED, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '动态不存在或已删除');
  return needOwner(row).then(function (res) {
    if (!res.ok) return res;
    db.update(T.FEED, id, { hidden: hidden ? 1 : 0, update_time: Date.now() });
    return r.ok({ id: id, hidden: hidden ? 1 : 0 });
  });
}

/* ===================== P9 复核队列与 +1 柚币 ===================== */

/** 审核行状态文案（与 cloud feedAudit.js 的 STATUS_TEXT 同源） */
function auditDecorate(f) {
  const o = Object.assign({}, f);
  o.status_text = { pending: '待人工复核', online: '已上线', rejected: '未通过' }[f.status] || f.status;
  o.time_text = util.formatTime(f.create_time);
  o.thumbs = [].concat(f.images || []).slice(0, 3);
  return o;
}

/**
 * 待复核动态队列（P9 feed.listPendingAudit）。query: { page, pageSize }。
 * 只含 feed.create 机审通过落下的 pending 行；升序先审提交早的，与 news 队列同口径。
 */
function listPendingAudit(query) {
  const q = query || {};
  const rows = db.filter(T.FEED, function (f) { return f.status === 'pending'; })
    .sort(function (a, b) { return a.create_time - b.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(auditDecorate);
  return r.ok(res);
}

/**
 * 复核结论（P9 feed.audit）。payload: { pass, remark }。
 * V2-plan.2 D6：动态经济改为「发布时扣 publish_feed −1」，复核通过不再发 +1
 * （与云侧 review/feedAudit.js 同步反转）；驳回 → rejected + reject_reason 必填。
 */
function audit(id, payload) {
  const p = payload || {};
  const row = db.find(T.FEED, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '动态不存在');
  if (row.status !== 'pending') return r.fail(r.CODE.STATE_INVALID, '该动态不在待复核状态');
  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) return r.fail(r.CODE.PARAM_INVALID, '请填写驳回原因');
  if (remark.length > config.LIMITS.REMARK_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '驳回原因不超过 ' + config.LIMITS.REMARK_MAX + ' 字');
  }

  if (pass) {
    db.update(T.FEED, row.id, { status: 'online', reject_reason: '', update_time: Date.now() });
    return r.ok(Object.assign(auditDecorate(db.find(T.FEED, row.id)), { rewarded: false }));
  }

  db.update(T.FEED, row.id, { status: 'rejected', reject_reason: remark, update_time: Date.now() });
  return r.ok(auditDecorate(db.find(T.FEED, row.id) || row));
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
  listPendingAudit: listPendingAudit,
  audit: audit
};
