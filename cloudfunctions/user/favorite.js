/**
 * user 云函数 —— 收藏
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.favorite 严格对应）：
 *   favorite.toggle      { payload:{ post_type, post_id } }
 *   favorite.isFavorited { userId, postType, postId }
 *   favorite.setHidden   { payload:{ post_type, post_id, hidden } }
 *   favorite.list        { query:{ post_type, keyword, page, pageSize } }
 *   favorite.count       { userId }
 *
 * 收藏行落在 collects 集合（dev-plan-v2 §2.1：module_exchange_favorite → collects）。
 * 会话/帖子 id 都是字符串，post_type 只接受 goods / want —— 它决定读哪个集合，
 * 猜错会串数据，所以交给 postView.meta() 统一校验并抛错。
 *
 * 身份一律取 ctx（OPENID 反查出的 me.id）。mock 用 payload.user_id / query.user_id
 * 当「我是谁」，客户端改一下就能翻别人的收藏列表，云函数里这些字段只当「看谁」用，
 * 而收藏本身没有「看别人」的场景，所以四个 action 全部锁死为 me.id。
 */
const lib = require('./lib');
const postView = require('./postView');

const CODE = lib.CODE;
const biz = lib.biz;
const LIMITS = lib.LIMITS;

/** 某人对某帖的收藏行；(user_id, post_type, post_id) 三元组天然唯一 */
function findFav(userId, postType, postId) {
  return lib.findOne('collects', {
    user_id: userId,
    post_type: postType,
    post_id: postId
  });
}

/**
 * 帖子上的 favorite_count 增减。
 *
 * 加一用 lib.inc（数据库侧 _.inc，原子）；减一必须先读后写，因为要 clamp 到 0 ——
 * _.inc(-1) 在并发取消收藏时会把计数打成负数，页面上就成了「-1 人想要」。
 * 读改写有极小概率丢一次减一，但结果只是计数偏大 1，不会出负数，一期可接受。
 */
async function bumpCount(collKey, postId, delta) {
  if (delta > 0) {
    await lib.inc(collKey, postId, 'favorite_count', delta);
    return;
  }
  const p = await lib.getOne(collKey, postId);
  if (!p) { return; }
  await lib.patch(collKey, postId, {
    favorite_count: Math.max(0, (p.favorite_count || 0) - 1)
  });
}

async function toggleFavorite(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  const postType = String(payload.post_type || '');
  const postId = String(payload.post_id || '');
  if (!postId) { throw biz(CODE.PARAM_INVALID, '缺少内容 ID'); }

  const collKey = postView.collKeyOf(postType);   // 非法 post_type 在这里就抛 PARAM_INVALID

  const exist = await findFav(me.id, postType, postId);
  if (exist) {
    await lib.remove('collects', exist.id);
    await bumpCount(collKey, postId, -1);
    return { favorited: false };
  }

  const post = await lib.getOne(collKey, postId);
  if (!post) { throw biz(CODE.NOT_FOUND, '内容不存在'); }

  await lib.add('collects', {
    user_id: me.id,
    post_type: postType,
    post_id: postId
  });
  await bumpCount(collKey, postId, 1);
  return { favorited: true };
}

async function isFavorited(ctx) {
  const me = await ctx.needUser();
  const postType = String(ctx.event.postType || '');
  const postId = String(ctx.event.postId || '');
  if (!postId) { throw biz(CODE.PARAM_INVALID, '缺少内容 ID'); }
  postView.meta(postType);
  return !!(await findFav(me.id, postType, postId));
}

/**
 * 我的收藏列表。
 *
 * 先按收藏时间倒序取全部收藏行，逐条补帖子视图字段，再在内存里过滤关键词、分页 ——
 * 与 mock 同序。关键词过滤必须发生在 decorate **之后**（mock 也是），因为过滤用的是
 * 装饰过的 o.title；而分页必须在过滤之后，否则被过滤掉的行会占掉页内名额，
 * 出现「明明有 20 条却只显示 13 条」。
 */
async function listFavorites(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};

  const where = { user_id: me.id };
  if (q.post_type) {
    postView.meta(q.post_type);
    where.post_type = q.post_type;
  }

  /* 本人隐藏（hidden=1）的收藏默认不展示；with_hidden 仅我的收藏页管理用。
     存量行无该字段视为未隐藏 */
  const favs = (await lib.findAll('collects', where))
    .filter(function (f) { return q.with_hidden || f.hidden !== 1; });
  favs.sort(function (a, b) { return b.create_time - a.create_time; });

  const kw = String(q.keyword || '').trim().toLowerCase();
  const rows = await Promise.all(favs.map(async function (f) {
    const p = await lib.getOne(postView.collKeyOf(f.post_type), f.post_id);
    if (!p) { return null; }            // 帖子已删除（含被管理端下架清理）则不展示
    const o = postView.decorate(p, { user_id: me.id }, f.post_type);
    o.post_type = f.post_type;
    o.favorite_time = f.create_time;
    o.hidden = f.hidden === 1 ? 1 : 0;
    if (kw && String(o.title || '').toLowerCase().indexOf(kw) === -1) { return null; }
    return o;
  }));

  return lib.paginate(rows.filter(Boolean), q.page || 1, q.pageSize || LIMITS.PAGE_SIZE);
}

async function countFavorites(ctx) {
  const me = await ctx.needUser();
  const rows = await lib.findAll('collects', { user_id: me.id });
  return rows.length;
}

/**
 * 隐藏 / 取消隐藏一条收藏（favorite.setHidden）。
 * 收藏行没有独立出参 id，按 (me, post_type, post_id) 三元组定位；
 * 只改 hidden 标记，收藏关系与帖子的 favorite_count 都不动。
 */
async function setHidden(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  const postType = String(payload.post_type || '');
  const postId = String(payload.post_id || '');
  if (!postId) { throw biz(CODE.PARAM_INVALID, '缺少内容 ID'); }
  postView.meta(postType);

  const fav = await findFav(me.id, postType, postId);
  if (!fav) { throw biz(CODE.NOT_FOUND, '收藏不存在或已取消'); }
  const hidden = payload.hidden ? 1 : 0;
  await lib.patch('collects', fav.id, { hidden: hidden });
  return { id: fav.id, hidden: hidden };
}

module.exports = lib.mount({
  'favorite.toggle': toggleFavorite,
  'favorite.isFavorited': isFavorited,
  'favorite.setHidden': setHidden,
  'favorite.list': listFavorites,
  'favorite.count': countFavorites
});
