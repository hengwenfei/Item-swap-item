/**
 * 云函数 user —— 关注关系 + 邻居主页（dev-plan-v2 §3 P3 user-home）
 *
 * follows 行结构：follower_id（关注人）/ following_id（被关注人）/ create_time
 *   行 _openid 归属关注人（follower），删除按 (follower_id, following_id) 二元组定位。
 *
 * 趣味标签由 _shared/funtags.js 的 funTags 生成（core/funtags.js 同源复制，
 * mock 侧直接用客户端 core/funtags.js，两侧规则零漂移。
 * 命名避开 profile.js：user 云函数目录下的 profile.js 是档案业务文件，两者无关联）。
 */
const lib = require('./lib');
const funtags = require('./funtags');

const CODE = lib.CODE;

/** verified 语义对齐 P2：字段缺省视为已实名（兼容存量用户），0 才是未实名 */
function verifiedOf(u) {
  return u.verified === 0 ? 0 : 1;
}

/**
 * 业主认证语义（V4 按小区隔离）：关注列表/他人主页无小区语境，
 * 取「任意小区认证过」口径（含历史数据 owner_status=2 兜底）；
 * 内容里的作者角标（lib.hydrateAuthors）才按内容所属小区判定。
 */
function ownerVerifiedOf(u) {
  if (lib.ownerVerifiedComms(u).length > 0) { return 1; }
  return Number(u.owner_status) === 2 ? 1 : 0;
}

/** 五维行为统计（funTags 输入；查询侧只拉需要的集合，量小无分页） */
async function countOf(userId) {
  const feeds = await lib.findAll('feeds', { user_id: userId, status: 'online' });
  const swapsFrom = await lib.findAll('swapRecords', { from_user_id: userId, status: 'done' });
  const swapsTo = await lib.findAll('swapRecords', { to_user_id: userId, status: 'done' });
  const dazi = await lib.findAll('daziPosts', { user_id: userId, status: 'online' });
  const wants = await lib.findAll('wants', { user_id: userId });
  const news = await lib.findAll('news', { user_id: userId, status: 'published' });
  return {
    feed: feeds.length,
    swap: swapsFrom.length + swapsTo.length,
    dazi: dazi.length,
    want: wants.length,
    news: news.length
  };
}

async function findFollow(followerId, followingId) {
  const rows = await lib.findAll('follows', { follower_id: followerId });
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].following_id) === String(followingId)) { return rows[i]; }
  }
  return null;
}

/* ==================== handler ==================== */

/** 邻居主页。参数：userId（目标用户 id） */
async function getUserHome(ctx) {
  const me = await ctx.needUser();
  const userId = String(ctx.event.userId || '').trim();
  const target = await lib.getOne('users', userId);
  if (!target) { throw lib.biz(CODE.NOT_FOUND, '邻居不存在'); }

  const counts = await countOf(userId);
  const followed = !!(await findFollow(me.id, userId));
  const followingRows = await lib.findAll('follows', { follower_id: userId });
  const fansRows = await lib.findAll('follows', { following_id: userId });

  return {
    user: {
      id: target.id,
      nickName: target.nickName || '热心邻居',
      avatar: target.avatar || '',
      role: target.role || 'user',
      verified: verifiedOf(target),
      owner_verified: ownerVerifiedOf(target),
      community_id: target.community_id || ''
    },
    coins: Number(target.coins) || 0,
    stats: {
      coins: Number(target.coins) || 0,
      feed: counts.feed,
      swap: counts.swap,
      dazi: counts.dazi
    },
    tags: funtags.funTags(counts),
    followed: followed,
    follow_count: followingRows.length,
    fans_count: fansRows.length
  };
}

/** 列表行：只暴露列表页需要的公开字段 */
function followUserRow(u) {
  return {
    id: u.id,
    nickName: u.nickName || '热心邻居',
    avatar: u.avatar || '',
    role: u.role || 'user',
    verified: verifiedOf(u),
    owner_verified: ownerVerifiedOf(u),
    community_id: u.community_id || ''
  };
}

function byCreateTimeDesc(a, b) {
  return String(b.create_time || '').localeCompare(String(a.create_time || ''));
}

/** 我的关注列表 */
async function listFollowing(ctx) {
  const me = await ctx.needUser();
  const rows = (await lib.findAll('follows', { follower_id: me.id })).sort(byCreateTimeDesc);
  const users = await Promise.all(rows.map(function (f) {
    return lib.getOne('users', f.following_id);
  }));
  const list = [];
  users.forEach(function (u) {
    if (u) list.push(followUserRow(u));
  });
  return { list: list, total: list.length };
}

/** 我的粉丝列表，并标记我是否已回关 */
async function listFans(ctx) {
  const me = await ctx.needUser();
  const rows = (await lib.findAll('follows', { following_id: me.id })).sort(byCreateTimeDesc);
  const mine = await lib.findAll('follows', { follower_id: me.id });
  const mineMap = {};
  mine.forEach(function (f) { mineMap[String(f.following_id)] = true; });
  const users = await Promise.all(rows.map(function (f) {
    return lib.getOne('users', f.follower_id);
  }));
  const list = [];
  users.forEach(function (u) {
    if (!u) return;
    const row = followUserRow(u);
    row.following = !!mineMap[String(u.id)];
    list.push(row);
  });
  return { list: list, total: list.length };
}

/** 关注 / 取消关注。参数：userId（目标用户 id） */
async function toggleFollow(ctx) {
  const me = await ctx.needUser();
  const userId = String(ctx.event.userId || '').trim();
  const target = await lib.getOne('users', userId);
  if (!target) { throw lib.biz(CODE.NOT_FOUND, '邻居不存在'); }
  if (String(userId) === String(me.id)) {
    throw lib.biz(CODE.PARAM_INVALID, '不能关注自己');
  }

  const exist = await findFollow(me.id, userId);
  if (exist) {
    await lib.remove('follows', exist.id);
    return { following: false };
  }
  await lib.add('follows', {
    follower_id: me.id,
    follower_nickName: me.nickName || '',
    following_id: userId,
    following_nickName: target.nickName || ''
  }, { id: lib.genId('FLW'), openid: ctx.openid });
  return { following: true };
}

module.exports = lib.mount({
  'user.getUserHome': getUserHome,
  'user.toggleFollow': toggleFollow,
  'user.listFollowing': listFollowing,
  'user.listFans': listFans
});
