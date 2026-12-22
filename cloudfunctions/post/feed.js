/**
 * 云函数 post —— 小区新鲜事（feeds 集合）handler，dev-plan-v2 §3 P3 homeFeedSec
 *
 * feeds 行结构：
 *   user_id / nickName / avatar / role / verified   发布人（role/verified 为发布时身份快照，
 *                                                   页面按 core/dict.js 的 ROLE_BADGE 渲染身份标签）
 *   content    正文（≤500，DESC_MAX）
 *   images     图片 ≤9（云存储 fileID）
 *   cat        分类（FEED_CATS 8 项，cat 字段精确匹配）
 *   like_count / liked_by   点赞数与点赞人 id 数组（liked_by 内嵌是一期取舍：
 *                           24 集合清单里没有独立点赞集合，一期点赞量小可接受）
 *   comments   评论内嵌数组 [{ id, user_id, nickName, avatar, content, create_time }]
 *                           （同理：24 集合里没有 feed 评论集合，一期量小内嵌；
 *                             评论多了难分页时再迁出，属一期已知取舍）
 *   comment_count / view_count
 *   status     pending 待人工复核 / online 已上线 / rejected 已驳回
 *   audit_status / reject_reason   审核留痕
 *   comms      可见小区数组，空表示全部小区
 *
 * ── 审核策略（与 dazi.js 对齐）────────────────────────
 *   帖子：机审通过 → online 直接上线；命中违禁 → pending 落库进 review 人工复核队列。
 *   评论：机审拦截直发 —— P9 审核队列不含评论，与 IM 消息同级。
 *
 * ⚠️ liked_by / comments 的「读-改-整写」在无事务下有并发覆盖风险，
 *    与 coin.exchange 的三步非原子同属一期已知取舍，量上来后再加事务。
 */
const lib = require('./lib');
const risk = require('./risk');

const CODE = lib.CODE;
const ENUMS = lib.ENUMS;

const COMMENT_MAX = 200;
/** 小区新鲜事曝光半径（km）：直径 3km = 半径 1.5km，以浏览者所选小区为圆心 */
const FEED_RADIUS_KM = 1.5;
/**
 * 距离过滤的启用阈值：全站在线动态超过 12 条后，列表只展示当前小区
 * 直径 3km 内的内容；未超过时展示全部（冷启动保量）。
 * 判定在每次 list 调用时实时进行——用户持续发帖跨过阈值后自动收紧。
 */
const FEED_NEAR_LIMIT = 12;
/** 图片 / 动图 / 视频数量上限（与发布端一致） */
const MEDIA_MAX = ENUMS.LIMITS.MAX_GOODS_IMAGES;

/**
 * 混合媒体规范化：media 优先，旧 images 字符串数组兼容。
 * 返回 { media: [{ type:'image'|'video', url, poster?, w?, h?, duration? }], images: [图片地址] }
 * images 继续落库，保证旧客户端 / 旧页面只读 images 时仍能展示图片。
 */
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
  const images = media.filter(function (m) { return m.type === 'image'; }).map(function (m) { return m.url; });
  return { media: media, images: images };
}

/** 解析浏览中心点：「以小区为圆心」（V4 口径）——小区坐标优先（query.community_id
 *  → 登录用户当前小区），实时定位仅在小区缺坐标时兜底。
 *  返回带 cid（命中的小区 id），供阈值判定按「该小区自己的内容数」计算。 */
async function resolveCenter(q, me) {
  const cid = String(q.community_id || (me && me.community_id) || '');
  if (cid) {
    const comm = await lib.getOne('communities', cid);
    if (comm && lib.isValidCoords(comm.lng, comm.lat)) {
      return { lng: Number(comm.lng), lat: Number(comm.lat), cid: cid };
    }
  }
  if (lib.isValidCoords(q.lng, q.lat)) {
    return { lng: Number(q.lng), lat: Number(q.lat), cid: cid };
  }
  return null;
}

/**
 * 半径过滤：以所选小区为圆心、直径 3km（半径 1.5km）。
 * V4 起**不再豁免发布者本人**：用户切换小区后，自己在其他小区发的动态
 * 同样受距离限制（超出范围不展示）；无坐标的存量动态照常放行，
 * 避免上线后历史内容从列表里整体消失（存量补坐标另行处理）。
 */
function filterByFeedRadius(rows, center) {
  if (!center) return rows;
  return rows.filter(function (row) {
    if (!lib.isValidCoords(row.longitude, row.latitude)) return true;
    const d = lib.haversine(center.lng, center.lat, row.longitude, row.latitude);
    return d >= 0 && d <= FEED_RADIUS_KM;
  });
}

/**
 * 词条：后台 configs.feed_cats（逗号分隔）优先，缺省回退 ENUMS.FEED_CATS。
 * 与前端 services.config.feedCats() 同一口径，后台改完即时生效。
 */
async function feedCats() {
  try {
    const raw = await lib.getConfig('feed_cats', '');
    const list = String(raw || '').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    return list.length ? list : ENUMS.FEED_CATS.slice();
  } catch (e) {
    return ENUMS.FEED_CATS.slice();
  }
}

function validatePost(data, cats) {
  const content = String(data.content || '').trim();
  if (!content) { throw lib.biz(CODE.PARAM_INVALID, '请填写动态内容'); }
  if (content.length > ENUMS.LIMITS.DESC_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '内容不超过 ' + ENUMS.LIMITS.DESC_MAX + ' 字');
  }
  const allow = (cats && cats.length) ? cats : ENUMS.FEED_CATS;
  const cat = String(data.cat || '').trim();
  if (allow.indexOf(cat) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '分类必须是 ' + allow.join(' / '));
  }
  const rawCount = (Array.isArray(data.media) && data.media.length)
    ? data.media.length : [].concat(data.images || []).length;
  if (rawCount > MEDIA_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '图片/视频最多 ' + MEDIA_MAX + ' 个');
  }
  const pack = normMedia(data.media, data.images);
  /* 发布坐标可选：定位失败时为空，老逻辑下不参与 3km 过滤 */
  const longitude = lib.isValidCoords(data.longitude, data.latitude) ? Number(data.longitude) : null;
  const latitude = lib.isValidCoords(data.longitude, data.latitude) ? Number(data.latitude) : null;
  return {
    content: content,
    cat: cat,
    images: pack.images,
    media: pack.media,
    longitude: longitude,
    latitude: latitude
  };
}

/** 动态机器初审。与 post / news / dazi 同词库（_shared/risk.js） */
function machineAudit(data) {
  const check = risk.checkPublish({ content: data.content });
  if (!check.pass) { return { pass: false, reason: check.reason }; }
  return { pass: true, reason: '' };
}

async function forbiddenTipBiz() {
  return lib.biz(CODE.RISK_BLOCKED,
    risk.forbiddenTip(await lib.getConfig('text_forbidden', '')));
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
  return o;
}

/** 通知用标题：正文首行，超 30 字截断 */
function feedTitle(row) {
  const t = String((row && row.content) || '').split('\n')[0].trim();
  return t.length > 30 ? t.slice(0, 30) + '…' : t;
}

/**
 * 列表卡片投影：瀑布流只渲染首项媒体 + 基础展示字段。
 * 收益有二：响应体显著变小；出口 resolveFileIds 只需转换当前页的封面与头像，
 * 不再把每条动态的全部图片 / 视频封面都换成临时链接（列表越大越明显）。
 * 详情页仍返回完整 media，不做投影。
 */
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

/* ==================== 读 ==================== */

/** 已上线动态。参数：query { cat, user_id, community_id, lng, lat, kw, page, pageSize }
 *  3 公里 LBS：不做小区隔离，community_id 仅用于解析圆心坐标 */
async function list(ctx) {
  const q = ctx.event.query || {};
  const where = { status: 'online' };
  if (q.cat) { where.cat = String(q.cat); }
  if (q.user_id) { where.user_id = String(q.user_id); }
  const me = await ctx.loadUser();
  /* 作者隐藏（hidden=1）的动态默认所有列表都不展示；存量行无该字段视为未隐藏。
     with_hidden 仅本人查自己的动态时生效（我的动态页管理用），避免泄露他人隐藏内容 */
  const withHidden = !!(q.with_hidden && q.user_id && me && String(q.user_id) === String(me.id));
  let rows = (await lib.findAll('feeds', where, { field: 'create_time', dir: 'desc' }))
    .filter(function (r) { return withHidden || r.hidden !== 1; });
  const center = await resolveCenter(q, me);
  /* 条件式距离过滤：阈值基数 = 当前小区自己的动态数（comms[0]/community_id 匹配），
     不是全站池——切换到内容较少的小区时全量展示，避免「附近没内容导致整页空白」。
     超过 12 条后才只出该小区直径 3km 内的内容；自己发的同样受限（V4 口径）。 */
  let visible = rows;
  let inCommCount = 0;
  if (center) {
    inCommCount = rows.filter(function (r) {
      return String((r.comms && r.comms[0]) || r.community_id || '') === center.cid;
    }).length;
    if (inCommCount > FEED_NEAR_LIMIT) {
      visible = filterByFeedRadius(rows, center);
    }
  }
  /* 过滤留痕（与 posts.js 的 list-funnel 同用途）：「切小区后列表不对」的排查
     不靠猜——total 候选池、inComm 当前小区条数、radius 被距离滤掉的条数、
     gps 是否带了实时定位，一次请求全在这行日志里 */
  console.log('[feed-funnel]', JSON.stringify({
    t: 'feed-funnel',
    total: rows.length,
    inComm: inCommCount,
    radius: rows.length - visible.length,
    cid: center ? center.cid : '',
    gps: !!(q.lng || q.lat),
    page: Number(q.page) || 1,
    viewer: me ? me.id : ''
  }));
  /* 关键词搜索（首页搜索页）：正文 / 分类命中。云数据库不支持函数谓词，仍在内存过滤 */
  const kw = String(q.kw || '').trim().toLowerCase();
  if (kw) {
    visible = visible.filter(function (r) {
      return String(r.content || '').toLowerCase().indexOf(kw) > -1 ||
        String(r.cat || '').toLowerCase().indexOf(kw) > -1;
    });
  }
  const res = lib.paginate(visible, q.page, q.pageSize);
  res.list = await lib.hydrateAuthors(res.list.map(function (r) { return decorate(r, me && me.id); }));
  res.list = res.list.map(toCard);
  return res;
}

/** 动态详情。参数：id（浏览数 +1；待审/驳回帖仅本人与管理员可见，与 dazi.detail 同款） */
async function detail(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row) {
    /* 404 取证：记录请求 id，与数据库 _id 比对即可分辨「数据被删」与「id 串环境」 */
    console.error('[feed] 详情未命中 feeds', JSON.stringify(id));
    throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除');
  }
  if (row.status !== 'online') {
    const me = await ctx.loadUser();
    const own = me && String(me.id) === String(row.user_id);
    if (!own && !lib.isAdmin(me)) {
      throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除');
    }
  }
  if (row.status === 'online') {
    try {
      await lib.inc('feeds', id, 'view_count', 1);
    } catch (e) {
      console.error('[cloud] 动态浏览数自增失败', id, e && e.message);
    }
    row.view_count = (row.view_count || 0) + 1;
  }
  const me = await ctx.loadUser();
  await lib.hydrateAuthors([row]);
  return decorate(row, me && me.id);
}

/* ==================== 写 ==================== */

/** 发布动态。参数：data { content, cat, images }（机审通过即发 publish_feed 柚币） */
async function create(ctx) {
  const me = await ctx.needPublishable();
  const data = validatePost(ctx.event.data || {}, await feedCats());

  const audit = machineAudit(data);
  /* 本地词库通过后，再过微信内容安全（msgSecCheck v2）；命中或接口异常都拦截 */
  if (audit.pass) { await lib.safeTextOrThrow(data.content, ctx.openid, 3); }

  /* 发布免费：PUBLISH_COST_RULES 已全部置空（不再扣币）；
     发布奖励改在落库后 lib.grant 发放，见下方 publish_feed。 */
  const feedId = lib.genId('FEED');

  /* 发布坐标取发布者所属小区的经纬度（不再用发帖人实时 GPS）：
     列表以小区坐标为圆心按 3km 过滤，人不在小区时发的内容同小区邻居也能看到，
     室内 GPS 漂移也不会把同小区动态圈掉。无小区或小区缺坐标时为 null，
     与存量无坐标动态同口径（不参与距离过滤）。 */
  let lng = null;
  let lat = null;
  if (me.community_id) {
    const comm = await lib.getOne('communities', me.community_id);
    if (comm && lib.isValidCoords(comm.lng, comm.lat)) {
      lng = Number(comm.lng);
      lat = Number(comm.lat);
    }
  }

  const row = Object.assign({}, data, {
    user_id: me.id,
    nickName: me.nickName || '',
    avatar: me.avatar || '',
    role: me.role || 'user',
    verified: me.verified === 0 ? 0 : 1,
    longitude: lng,
    latitude: lat,
    like_count: 0,
    liked_by: [],
    favorite_count: 0,
    favorited_by: [],
    comments: [],
    comment_count: 0,
    view_count: 0,
    status: audit.pass ? 'online' : 'rejected',
    audit_status: audit.pass ? ENUMS.AUDIT_STATUS.PASS : ENUMS.AUDIT_STATUS.MACHINE_REJECT,
    reject_reason: audit.reason,
    comms: me.community_id ? [me.community_id] : []
  });

  const created = await lib.add('feeds', row, {
    id: feedId,
    openid: ctx.openid
  });
  await lib.audit(ctx, 'feed.create', created, { cat: created.cat, status: created.status });

  /* 机审直发：命中 → 落库留档后当场拦截，不进人工复核队列 */
  if (!audit.pass) { throw await forbiddenTipBiz(); }

  /* 发布奖励：publish_feed +1，每日上限 5 次（数值后台可配）。
     ref_id 幂等，重试不会重复发；记账异常不影响发布结果。 */
  const coinRes = await lib.grant(me._openid || ctx.openid, 'publish_feed', 'FEED_' + feedId);
  const g = coinRes && coinRes.ok ? coinRes.data : null;
  return Object.assign({}, created, {
    rewarded: !!(g && g.granted),
    coin: (g && g.granted) ? g.delta : 0,
    coin_reason: (g && !g.granted) ? g.reason_code : ''
  });
}

/** 点赞切换。参数：id（liked_by 内嵌数组 + like_count 增减） */
async function like(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row || row.status !== 'online') {
    throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除');
  }

  const likedBy = [].concat(row.liked_by || []);
  const at = likedBy.indexOf(String(me.id));
  let liked;
  if (at > -1) {
    likedBy.splice(at, 1);
    liked = false;
    await lib.inc('feeds', id, 'like_count', -1);
  } else {
    likedBy.push(String(me.id));
    liked = true;
    await lib.inc('feeds', id, 'like_count', 1);
  }
  await lib.patch('feeds', id, { liked_by: likedBy });
  /* 点赞通知：仅正向点赞且非本人动态时提醒作者 */
  if (liked && String(row.user_id) !== String(me.id)) {
    await notifyCommentOwner({
      ownerId: row.user_id,
      peerId: me.id,
      peerName: me.nickName || '',
      tip: '赞了你的动态',
      postType: 'feed',
      postId: id,
      postTitle: feedTitle(row)
    });
  }
  return { id: id, liked: liked, like_count: Math.max(0, (row.like_count || 0) + (liked ? 1 : -1)) };
}

/** 收藏切换。参数：id（favorited_by 内嵌数组 + favorite_count 增减） */
async function favorite(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row || row.status !== 'online') {
    throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除');
  }

  const favBy = [].concat(row.favorited_by || []);
  const at = favBy.indexOf(String(me.id));
  let favorited;
  if (at > -1) {
    favBy.splice(at, 1);
    favorited = false;
    await lib.inc('feeds', id, 'favorite_count', -1);
  } else {
    favBy.push(String(me.id));
    favorited = true;
    await lib.inc('feeds', id, 'favorite_count', 1);
  }
  await lib.patch('feeds', id, { favorited_by: favBy });
  /* 收藏通知：仅首次收藏且非本人动态时提醒作者 */
  if (favorited && String(row.user_id) !== String(me.id)) {
    await notifyCommentOwner({
      ownerId: row.user_id,
      peerId: me.id,
      peerName: me.nickName || '',
      tip: '收藏了你的动态',
      postType: 'feed',
      postId: id,
      postTitle: feedTitle(row)
    });
  }
  return {
    id: id,
    favorited: favorited,
    favorite_count: Math.max(0, (row.favorite_count || 0) + (favorited ? 1 : -1))
  };
}

/** 发表评论。参数：id + content + replyTo（机审命中即拦，通过即展示；replyTo 非空挂到父评论下） */
async function comment(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const content = String(ctx.event.content || '').trim();
  const replyToId = String(ctx.event.replyTo || '').trim();
  /* 图片评论：一级评论可带 ≤3 图（与聊天发图同源上传，落库 cloud:// fileID）；
     回复暂不支持图（原型即纯文字）。纯图评论 content 可为空，跳过文本风控 */
  const images = [].concat(ctx.event.images || [])
    .filter(function (s) { return typeof s === 'string' && s; })
    .slice(0, 3);
  if (!content && !images.length) { throw lib.biz(CODE.PARAM_INVALID, '说点什么或配张图吧'); }
  if (content.length > COMMENT_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '评论不超过 ' + COMMENT_MAX + ' 字');
  }

  const row = await lib.getOne('feeds', id);
  if (!row || row.status !== 'online') {
    throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除');
  }

  if (content) {
    const check = risk.checkPublish({ content: content });
    if (!check.pass) { throw await forbiddenTipBiz(); }
    await lib.safeTextOrThrow(content, ctx.openid, 2);
  }

  const comments = [].concat(row.comments || []);
  const count = (row.comment_count || 0) + 1;
  const base = {
    peerId: me.id,
    peerName: me.nickName || '',
    postType: 'feed',
    postId: id,
    postTitle: feedTitle(row),
    summary: content || '[图片]'
  };

  /* 回复：写入父评论的 replies（[昵称, 内容]），不新增一级评论 */
  if (replyToId) {
    const parent = comments.filter(function (c) { return String(c.id) === replyToId; })[0];
    if (!parent) { throw lib.biz(CODE.NOT_FOUND, '被回复的评论已删除'); }
    parent.replies = [].concat(parent.replies || []);
    parent.replies.push({
      id: lib.genId('FRPL'),
      user_id: me.id,
      nickName: me.nickName || '邻居',
      content: content,
      create_time: Date.now()
    });
    await lib.patch('feeds', id, { comments: comments });
    try {
      await lib.inc('feeds', id, 'comment_count', 1);
    } catch (e) {
      console.error('[cloud] 动态评论数自增失败', id, e && e.message);
    }
    await notifyCommentOwner(Object.assign({ ownerId: parent.user_id, tip: '回复了你的评论' }, base));
    /* 父评论作者不是帖主时，帖主也收到提醒；自己回复自己只跳过 */
    if (String(row.user_id) !== String(parent.user_id) && String(row.user_id) !== String(me.id)) {
      await notifyCommentOwner(Object.assign({ ownerId: row.user_id, tip: '回复了你的动态评论' }, base));
    }
    return { id: replyToId, reply: parent.replies, comment_count: count };
  }

  const item = {
    id: lib.genId('FCMT'),
    user_id: me.id,
    nickName: me.nickName || '',
    avatar: me.avatar || '',
    content: content,
    images: images,
    create_time: Date.now()
  };
  comments.push(item);
  await lib.patch('feeds', id, { comments: comments });
  try {
    await lib.inc('feeds', id, 'comment_count', 1);
  } catch (e) {
    console.error('[cloud] 动态评论数自增失败', id, e && e.message);
  }
  /* P6 评论通知：给帖主建/复用 greet 会话并推提示消息，消息中心「互动消息」可见。
     自己评论自己的帖子不通知；会话 id 与 chat.js 的 convOf 同规则。 */
  if (String(row.user_id) !== String(me.id)) {
    await notifyCommentOwner(Object.assign({ ownerId: row.user_id, tip: '评论了你的动态' }, base));
  }
  return item;
}

/**
 * 评论通知（cloud 侧）：汇入帖主唯一的「系统通知」会话（抖音式消息中心），
 * 消息页固定一条带未读的入口，避免每个评论者各开一条私聊把列表冲散。
 * @param {Object} p { kind, ownerId, peerId, peerName, tip, summary, postTitle }
 */
async function notifyCommentOwner(p) {
  const ownerId = String(p.ownerId || '');
  const peerId = String(p.peerId || '');
  if (!ownerId || !peerId || ownerId === peerId) { return; }
  const sid = 'CV_sys_' + ownerId;
  const existed = await lib.getOne('convs', sid);
  if (!existed) {
    try {
      await lib.add('convs', {
        kind: 'sys',
        members: [ownerId],
        ref_id: '',
        pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
      }, { id: sid });
    } catch (e) {
      /* 并发下可能已由另一条通知创建，重读一次即可；失败也不影响评论落库 */
      console.error('[cloud] 评论通知会话创建失败', sid, e && e.message);
    }
  }
  const ref = p.postTitle ? '「' + p.postTitle + '」' : '';
  try {
    await lib.add('messages', {
      session_id: sid, post_type: p.postType || '', post_id: p.postId || '', apply_id: '',
      from_user_id: 'system', to_user_id: ownerId, type: 'text',
      content: (p.peerName || '邻居') + ' ' + p.tip + ref + (p.summary ? '：' + p.summary : ''),
      blocked: 0, block_reason: '', read_flag: 0
    });
  } catch (e) {
    console.error('[cloud] 评论通知消息写入失败', sid, e && e.message);
  }
}

/** 删除评论（仅评论作者本人或动态作者；内嵌 comments 数组移除 + comment_count -1） */
async function deleteComment(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const commentId = String(ctx.event.commentId || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除'); }

  const comments = [].concat(row.comments || []);
  let at = -1;
  for (let i = 0; i < comments.length; i++) {
    if (String(comments[i].id) === commentId) { at = i; break; }
  }
  if (at < 0) { throw lib.biz(CODE.NOT_FOUND, '评论不存在或已删除'); }

  const c = comments[at];
  const isAuthor = String(c.user_id) === String(me.id);
  const isPostOwner = String(row.user_id) === String(me.id);
  if (!isAuthor && !isPostOwner) { throw lib.biz(CODE.NO_PERMISSION, '只能删除自己的评论'); }

  comments.splice(at, 1);
  const count = Math.max(0, (row.comment_count || 0) - 1);
  await lib.patch('feeds', id, { comments: comments, comment_count: count });
  return { id: id, comment_id: commentId, comment_count: count };
}

/** 删除回复（回复作者本人或动态作者；从父评论 replies 移除 + comment_count -1） */
async function deleteReply(ctx) {
  const me = await ctx.needWritable();
  const id = String(ctx.event.id || '').trim();
  const commentId = String(ctx.event.commentId || '').trim();
  const replyId = String(ctx.event.replyId || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除'); }

  const comments = [].concat(row.comments || []);
  const parent = comments.filter(function (c) { return String(c.id) === commentId; })[0];
  if (!parent) { throw lib.biz(CODE.NOT_FOUND, '评论不存在或已删除'); }

  const replies = [].concat(parent.replies || []);
  let at = -1;
  for (let i = 0; i < replies.length; i++) {
    if (!Array.isArray(replies[i]) && String(replies[i].id) === replyId) { at = i; break; }
  }
  if (at < 0) { throw lib.biz(CODE.NOT_FOUND, '回复不存在或已删除'); }

  const reply = replies[at];
  const isAuthor = String(reply.user_id) === String(me.id);
  const isPostOwner = String(row.user_id) === String(me.id);
  if (!isAuthor && !isPostOwner) { throw lib.biz(CODE.NO_PERMISSION, '只能删除自己的回复'); }

  replies.splice(at, 1);
  parent.replies = replies;
  const count = Math.max(0, (row.comment_count || 0) - 1);
  await lib.patch('feeds', id, { comments: comments, comment_count: count });
  return { id: id, comment_id: commentId, reply_id: replyId, comment_count: count };
}

/** 删除自己的动态（管理员可删任何人的，needOwner 语义；评论内嵌随帖删除） */
async function remove(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除'); }
  await ctx.needOwner(row);
  await lib.remove('feeds', id);
  await lib.audit(ctx, 'feed.remove', row, { cat: row.cat, comments: row.comment_count || 0 });
  return { id: id };
}

/** 隐藏 / 取消隐藏自己的动态（needOwner 语义；hidden=1 后所有列表不再展示） */
async function hide(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('feeds', id);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '动态不存在或已删除'); }
  await ctx.needOwner(row);
  const hidden = ctx.event.hidden ? 1 : 0;
  await lib.patch('feeds', id, { hidden: hidden, update_time: Date.now() });
  return { id: id, hidden: hidden };
}

module.exports = lib.mount({
  'feed.list': list,
  'feed.detail': detail,
  'feed.create': create,
  'feed.like': like,
  'feed.comment': comment,
  'feed.favorite': favorite,
  'feed.deleteComment': deleteComment,
  'feed.deleteReply': deleteReply,
  'feed.remove': remove,
  'feed.hide': hide
});

/* 评论通知供 posts.js 的 goods/want 评论复用，避免两处复制同一套会话/消息逻辑 */
module.exports.notifyCommentOwner = notifyCommentOwner;
