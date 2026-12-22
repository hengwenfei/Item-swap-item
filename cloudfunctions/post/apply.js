/**
 * 置换申请 handler
 *
 * 对外 10 个 action：
 *   create['payload'] · getById['applyId','viewerId'] · listMine['query']
 *   listReceived['query'] · listByPost['postId','viewerId','status']
 *   countPending['userId'] · agree['applyId','operatorId']
 *   reject['applyId','operatorId','reason'] · cancel['applyId','operatorId']
 *   terminate['applyId','operatorId','reason']
 *
 * V92 拍下即锁定状态机（原型 开发需求1119/index.html）：
 *   create = 买家「拍下」，帖子立即锁 negotiating，同一商品同一时刻只允许一人拍下；
 *   agree  = 卖家「交付」，预生成成交记录并预置卖家侧确认（to_confirm=1）；
 *   reject / cancel = 婉拒 / 买家取消，帖子释放回 open 重新可拍，订单保留不删；
 *   买家收货走 record.confirmDeal 单方补齐 to_confirm 即完结（见 record.js）。
 *   通用流转：pending → agreed / rejected / canceled，agreed → done（收货后）
 *
 * ── 与 adapters/mock/apply.js 的刻意差异 ──
 *
 * 1. 「我是谁」一律取自 OPENID。
 *    event.viewerId / operatorId / userId / query.user_id 只表示「查谁」，不参与鉴权。
 *    mock 的 agree / reject / cancel 是 `String(a.to_user_id) !== String(operatorId)`
 *    —— 调用方自己报身份、自己通过校验；terminate 更是完全没有身份判断，
 *    任何人拿到 applyId 就能终止他人正在进行的协商。云端全部改为比对 ctx.needUser()。
 *
 * 2. terminate 补身份校验，且刻意不给管理员放行。
 *    终止会把帖子从 negotiating 拉回上架、直接改变曝光，属业务动作而非运维动作；
 *    管理员要处置违规内容应走 review 云函数的 offline。
 *
 * 3. offer_post_id 服务端回读校验，offer_title 不采信客户端。
 *    pages/apply/apply.js 的交换物只能从 goods.selectable()（= listSelectableForApply，
 *    即本人名下可见闲置帖）里挑，所以这条校验对合法客户端零破坏；
 *    挡住的是直接构造 event 把他人帖子写成自己的交换物、或把 offer_title 改成任意文案。
 *
 * 4. create 的留言校验提前到查重之前。
 *    mock 先查 dup 再校验留言长度，云端反过来——本地校验不该为此多跑一次数据库查询。
 *    客户端 services/apply.service.js 已在调用前拦住空留言和超长留言，两种顺序都不可观测。
 *
 * 5. 装饰改为批量读帖子行。
 *    mock 的 decorate 每行同步查一次内存表；云数据库下逐条查就是 N+1 次网络往返，
 *    列表页 20 行等于 21 次读。loadPosts() 按 post_type 分桶，最多 2 次 in 查询。
 */
const lib = require('./lib');
const postView = require('./postView');
const enums = require('./enums');
const chatCore = require('./chatCore');

const CODE = lib.CODE;
const APPLY_STATUS = enums.APPLY_STATUS;

/** 申请单主键前缀。与 mock/db.js 的 insert(T.APPLY, ..., 'A') 同源 */
const PREFIX = 'A';

/** agree 时帖子若已进入这些状态就不许再同意。闲置帖与求物帖共用同一批字面量 */
const POST_ENDED = [
  enums.GOODS_STATUS.OFFLINE,
  enums.GOODS_STATUS.DONE,
  enums.GOODS_STATUS.REJECTED
];

/* ==================== 局部 helper ==================== */

function kindOf(postType) {
  return postType === 'want' ? 'want' : 'goods';
}

async function needApply(applyId) {
  const row = await lib.getOne('applies', applyId);
  if (!row) { throw lib.biz(CODE.NOT_FOUND, '申请记录不存在'); }
  return row;
}

/**
 * 批量取申请关联的帖子行，返回 { goods: {id: row}, want: {id: row} }。
 *
 * 两类帖子分属 idles / wants 两个集合，无法一次查出，故按 post_type 分桶后各发一次
 * in 查询。取不到（已删除）的 id 不会进桶，decorateWith 会回落 post = null。
 */
async function loadPosts(rows) {
  const buckets = { goods: {}, want: {} };
  const ids = { goods: [], want: [] };
  (rows || []).forEach(function (a) {
    const kind = kindOf(a.post_type);
    if (a.post_id && ids[kind].indexOf(a.post_id) === -1) { ids[kind].push(a.post_id); }
  });
  const kinds = ['goods', 'want'];
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    if (!ids[kind].length) { continue; }
    const found = await lib.findAll(postView.collKeyOf(kind), { _id: lib._.in(ids[kind]) });
    found.forEach(function (p) { buckets[kind][p.id] = p; });
  }
  return buckets;
}

/** 同步装饰。帖子行必须由 loadPosts 预先取好 */
function decorateWith(a, posts) {
  const o = Object.assign({}, a);
  o.status_text = enums.APPLY_STATUS_TEXT[a.status] || a.status;
  o.time_text = lib.timeAgo(a.create_time);
  const p = (posts[kindOf(a.post_type)] || {})[a.post_id];
  o.post = p ? {
    id: p.id,
    title: p.title,
    category: p.category,
    status: p.status,
    status_text: enums.STATUS_TEXT[p.status] || p.status,
    type_text: p.type ? enums.GOODS_TYPE_TEXT[p.type] : enums.WANT_TYPE_TEXT[p.want_type],
    cover_text: String(p.title || '').substr(0, 1)
  } : null;
  return o;
}

async function decorate(a) {
  return decorateWith(a, await loadPosts([a]));
}

async function decorateRows(rows) {
  const list = rows || [];
  const posts = await loadPosts(list);
  return list.map(function (a) { return decorateWith(a, posts); });
}

/**
 * 拍下即锁定：申请创建成功后帖子立即转 negotiating，
 * 详情页对其他人展示「已被拍下」并关闭申请入口，婉拒 / 取消后才释放。
 * 闲置帖与求物帖共用 negotiating 态（agree 亦如此）。
 */
async function lockPost(postType, postId) {
  const kind = kindOf(postType);
  await lib.patch(postView.collKeyOf(kind), postId, { status: postView.meta(kind).negotiating });
}

/**
 * 婉拒 / 取消后释放：仍有其他待处理或已拍下的申请则保持锁定（兼容老数据多人申请），
 * 否则帖子回 open 重新可拍。只回退 negotiating / applying 两个锁定态，
 * 已成交 / 已下架 / 待审核等结论态一律不动。
 */
async function releasePost(postType, postId) {
  if (!postId) { return; }
  const kind = kindOf(postType);
  const key = postView.collKeyOf(kind);
  const p = await lib.getOne(key, postId);
  if (!p) { return; }
  const locked = [postView.meta(kind).negotiating];
  if (kind === 'goods') { locked.push(enums.GOODS_STATUS.APPLYING); }
  if (locked.indexOf(p.status) === -1) { return; }
  const res = await lib.coll('applies').where({
    post_id: postId,
    status: lib._.in([APPLY_STATUS.PENDING, APPLY_STATUS.AGREED])
  }).count();
  if ((res.total || 0) > 0) { return; }
  await lib.patch(key, postId, { status: postView.meta(kind).openStatus });
}

/**
 * 校验「我的交换物」：必须是本人名下、当前可见且未暂停的闲置帖。
 * 返回帖子行（用于回读真实标题），未选交换物返回 null。
 */
async function checkOffer(me, offerPostId) {
  const id = String(offerPostId || '').trim();
  if (!id) { return null; }
  const offer = await lib.getOne(postView.collKeyOf('goods'), id);
  const meta = postView.meta('goods');
  if (!offer || String(offer.user_id) !== String(me.id)
    || meta.visible.indexOf(offer.status) === -1 || offer.pause_flag) {
    throw lib.biz(CODE.PARAM_INVALID, '所选交换物不可用，请重新选择');
  }
  return offer;
}

function applyFilters(rows, q) {
  let out = rows || [];
  if (q.status) {
    const arr = [].concat(q.status);
    out = out.filter(function (a) { return arr.indexOf(a.status) > -1; });
  }
  if (q.post_type) { out = out.filter(function (a) { return a.post_type === q.post_type; }); }
  if (q.post_id) { out = out.filter(function (a) { return a.post_id === q.post_id; }); }
  return out.sort(function (a, b) { return b.create_time - a.create_time; });
}

async function pageDecorate(rows, q) {
  const res = lib.paginate(rows, q.page || 1, q.pageSize || enums.LIMITS.PAGE_SIZE);
  res.list = await decorateRows(res.list);
  return res;
}

/* ==================== handler ==================== */

async function create(ctx) {
  const me = await ctx.needUser();
  const payload = ctx.event.payload || {};
  const kind = kindOf(payload.post_type);
  const meta = postView.meta(kind);

  const p = await lib.getOne(postView.collKeyOf(kind), payload.post_id);
  if (!p) { throw lib.biz(CODE.NOT_FOUND, '帖子不存在或已被删除'); }
  if (String(p.user_id) === String(me.id)) {
    throw lib.biz(CODE.STATE_INVALID, '不能对自己的帖子发起申请');
  }
  if (meta.visible.indexOf(p.status) === -1) {
    throw lib.biz(CODE.STATE_INVALID, '该帖子当前状态不可申请');
  }
  if (p.pause_flag) { throw lib.biz(CODE.STATE_INVALID, '对方已暂停接受申请'); }
  /* 自己已拍下优先判断（帖子此时已锁 negotiating，顺序错了会给买家报「被他人拍下」） */
  const dup = await lib.findOne('applies', {
    post_id: p.id,
    from_user_id: me.id,
    status: lib._.in([APPLY_STATUS.PENDING, APPLY_STATUS.AGREED])
  });
  if (dup) { throw lib.biz(CODE.DUPLICATE, '您已拍下该物品，请等待卖家交付'); }
  if (p.status === meta.negotiating) {
    throw lib.biz(CODE.STATE_INVALID, '该物品已被其他邻居拍下，请看看其他闲置');
  }
  /* 拍下即唯一锁定：已有他人待处理 / 已拍下的申请（老数据帖子可能仍是 applying）一律拦下 */
  const lockOther = await lib.findOne('applies', {
    post_id: p.id,
    status: lib._.in([APPLY_STATUS.PENDING, APPLY_STATUS.AGREED]),
    from_user_id: lib._.neq(me.id)
  });
  if (lockOther) {
    throw lib.biz(CODE.STATE_INVALID, '该物品已被其他邻居拍下，请看看其他闲置');
  }

  const msg = String(payload.message || '').trim();
  if (!msg) { throw lib.biz(CODE.PARAM_INVALID, '请填写申请留言，说明您的置换意向'); }
  if (msg.length > enums.LIMITS.APPLY_MESSAGE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '申请留言不超过 ' + enums.LIMITS.APPLY_MESSAGE_MAX + ' 字');
  }

  const offer = await checkOffer(me, payload.offer_post_id);

  const created = await lib.add('applies', {
    post_type: kind,
    post_id: p.id,
    post_title: p.title,
    from_user_id: me.id,
    from_nickName: me.nickName || '',
    from_avatar: me.avatar || '',
    to_user_id: p.user_id,
    to_nickName: p.nickName || '',
    message: msg,
    offer_post_id: offer ? offer.id : '',
    offer_title: offer ? offer.title : '',
    status: APPLY_STATUS.PENDING,
    reject_reason: '',
    session_id: '',
    agree_time: 0,
    cancel_time: 0
  }, { id: lib.genId(PREFIX), openid: ctx.openid });

  await lib.inc(postView.collKeyOf(kind), p.id, 'apply_count', 1);
  /* V92：拍下即锁 negotiating，而非旧逻辑的 applying（可多人申请） */
  await lockPost(kind, p.id);
  /* 拍下即站内信：系统消息本身计未读，卖家消息界面亮红点、知道谁拍下了什么；
     forced_unread 兜底（防个别通道消息未落库时红点丢失） */
  const sidCreated = await chatCore.ensureSession(created);
  await chatCore.pushSystem(sidCreated,
    '邻居' + (me.nickName || '') + '拍下了你的《' + (p.title || '') + '》，请及时处理。');
  await chatCore.forceUnread(sidCreated, [created.to_user_id]);
  await lib.audit(ctx, 'apply.create', created, { post_type: kind, post_id: p.id });
  const fresh = await lib.getOne('applies', created.id);
  return lib.ok(await decorate(fresh || created));
}

async function getById(ctx) {
  const me = await ctx.loadUser();
  const a = await needApply(ctx.event.applyId);
  const o = await decorate(a);
  /* 未登录不给身份标记，与 mock 的 `if (viewerId)` 行为一致 */
  if (me) {
    o.is_owner = String(a.to_user_id) === String(me.id);
    o.is_applicant = String(a.from_user_id) === String(me.id);
  }
  return lib.ok(o);
}

/** 我发出的申请。event.query.user_id 一律忽略，身份以 OPENID 为准 */
async function listMine(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('applies', { from_user_id: me.id },
    { field: 'create_time', dir: 'desc' });
  return lib.ok(await pageDecorate(applyFilters(rows, q), q));
}

/** 我收到的申请 */
async function listReceived(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const rows = await lib.findAll('applies', { to_user_id: me.id },
    { field: 'create_time', dir: 'desc' });
  return lib.ok(await pageDecorate(applyFilters(rows, q), q));
}

/**
 * 帖子详情页的申请列表。返回数组而非分页对象（与 mock 一致，前端直接渲染）。
 * 只回与本人相关的申请：帖子主人看到收到的，申请人看到自己发的。
 */
async function listByPost(ctx) {
  const me = await ctx.needUser();
  const postId = ctx.event.postId;
  if (!postId) { throw lib.biz(CODE.PARAM_INVALID, '缺少帖子参数'); }
  const where = { post_id: postId };
  if (ctx.event.status) { where.status = ctx.event.status; }
  const rows = await lib.findAll('applies', where, { field: 'create_time', dir: 'desc' });
  const mine = rows.filter(function (a) {
    return String(a.from_user_id) === String(me.id) || String(a.to_user_id) === String(me.id);
  });
  return lib.ok(await decorateRows(mine));
}

async function countPending(ctx) {
  const me = await ctx.needUser();
  const res = await lib.coll('applies')
    .where({ to_user_id: me.id, status: APPLY_STATUS.PENDING }).count();
  return lib.ok(res.total || 0);
}

/**
 * 卖家「交付」（V92，方法名 agree 维持契约不变）：
 *  1. 本申请 → agreed（已交付），其余待处理申请批量婉拒（兼容老数据多人申请）
 *  2. 帖子保持 negotiating 锁定，直到买家收货完结（done）
 *  3. 预生成成交记录并预置卖家侧确认 to_confirm=1（记录 from=买家、to=卖家），
 *     买家在交易记录点「收货」走 record.confirmDeal 补齐 to_confirm 即完成
 *  4. 建立 IM 会话并站内信通知买家确认收货
 */
async function agree(ctx) {
  const me = await ctx.needUser();
  const a = await needApply(ctx.event.applyId);
  if (String(a.to_user_id) !== String(me.id)) {
    throw lib.biz(CODE.NO_PERMISSION, '只有发布者可以处理申请');
  }
  if (a.status !== APPLY_STATUS.PENDING) {
    throw lib.biz(CODE.STATE_INVALID, '该申请已处理');
  }

  const kind = kindOf(a.post_type);
  const postKey = postView.collKeyOf(kind);
  const p = await lib.getOne(postKey, a.post_id);
  if (!p) { throw lib.biz(CODE.NOT_FOUND, '帖子不存在'); }
  if (POST_ENDED.indexOf(p.status) > -1) {
    throw lib.biz(CODE.STATE_INVALID, '帖子已结束，无法交付');
  }

  const agreedOther = await lib.findOne('applies', {
    post_id: a.post_id, status: APPLY_STATUS.AGREED, _id: lib._.neq(a.id)
  });
  if (agreedOther) {
    throw lib.biz(CODE.STATE_INVALID, '您已交付给其他邻居，请先等待对方收货');
  }

  const now = Date.now();
  const updated = await lib.patch('applies', a.id, {
    status: APPLY_STATUS.AGREED,
    agree_time: now
  });

  const others = await lib.findAll('applies', {
    post_id: a.post_id, status: APPLY_STATUS.PENDING, _id: lib._.neq(a.id)
  });
  for (let i = 0; i < others.length; i++) {
    await lib.patch('applies', others[i].id, {
      status: APPLY_STATUS.REJECTED,
      reject_reason: '发布者已与其他邻居达成置换意向'
    });
  }

  await lib.patch(postKey, a.post_id, { status: postView.meta(kind).negotiating });
  await lib.audit(ctx, 'apply.agree', updated, { post_id: a.post_id, rejected: others.length });

  /* V92：交付即预生成成交记录并预置卖家侧确认。
     记录里 from=买家（申请人）、to=卖家（发布者），故卖家交付预置 to_confirm=1，
     买家收货时 record.confirmDeal 补齐 from_confirm 即完结；已存在则不重建（幂等） */
  const recExist = await lib.findOne('swapRecords', { apply_id: a.id });
  if (!recExist) {
    await lib.add('swapRecords', {
      apply_id: a.id,
      post_type: kind,
      post_id: a.post_id,
      post_title: a.post_title,
      from_user_id: a.from_user_id,
      from_nickName: a.from_nickName || '',
      to_user_id: a.to_user_id,
      to_nickName: a.to_nickName || '',
      community_id: (p && p.community_id) || me.community_id || lib.COMMUNITY.DEFAULT_ID,
      deal_place: '',
      remark: '',
      status: 'pending',
      from_confirm: 0,
      to_confirm: 1,
      from_confirm_time: 0,
      to_confirm_time: now,
      deal_time: 0,
      from_evaluated: 0,
      to_evaluated: 0
    }, { id: lib.genId('R'), openid: ctx.openid });
  }

  /* 帖子已转 negotiating 之后再装饰，返回的 post.status 才与 mock 一致 */
  const sid = await chatCore.ensureSession(updated);
  /* 申请人侧强提醒：系统消息不计未读，必须走 forced_unread 才有红点 */
  await chatCore.pushSystem(sid, '卖家已交付，请及时确认收货。');
  await chatCore.forceUnread(sid, [updated.from_user_id]);
  /* 被连带婉拒的申请：给各自申请人同样一条可感知的提醒 */
  for (let i = 0; i < others.length; i++) {
    const sidOther = chatCore.sessionOf(others[i].id);
    await chatCore.pushSystem(sidOther, '发布者已与其他邻居达成置换意向，期待下次交换。');
    await chatCore.forceUnread(sidOther, [others[i].from_user_id]);
  }

  return lib.ok(Object.assign(await decorate(updated), { session_id: sid }));
}

async function reject(ctx) {
  const me = await ctx.needUser();
  const a = await needApply(ctx.event.applyId);
  if (String(a.to_user_id) !== String(me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
  if (a.status !== APPLY_STATUS.PENDING) {
    throw lib.biz(CODE.STATE_INVALID, '该申请已处理');
  }
  const updated = await lib.patch('applies', a.id, {
    status: APPLY_STATUS.REJECTED,
    reject_reason: String(ctx.event.reason || '').trim() || '物品已置换出去'
  });
  /* V92：婉拒即回退——帖子释放回 open，其他人可重新拍下 */
  await releasePost(a.post_type, a.post_id);
  if (a.session_id) {
    await chatCore.pushSystem(a.session_id, '卖家婉拒了本次拍下，物品重新可拍。');
    await chatCore.forceUnread(a.session_id, [a.from_user_id]);
  }
  await lib.audit(ctx, 'apply.reject', updated, { post_id: a.post_id });
  return lib.ok(await decorate(updated));
}

async function cancel(ctx) {
  const me = await ctx.needUser();
  const a = await needApply(ctx.event.applyId);
  if (String(a.from_user_id) !== String(me.id)) {
    throw lib.biz(CODE.NO_PERMISSION, '只有申请人可以取消');
  }
  if (a.status !== APPLY_STATUS.PENDING) {
    throw lib.biz(CODE.STATE_INVALID, '对方已处理，无法取消');
  }
  const updated = await lib.patch('applies', a.id, {
    status: APPLY_STATUS.CANCELED,
    cancel_time: Date.now()
  });
  /* V92：买家取消拍下同样释放帖子 */
  await releasePost(a.post_type, a.post_id);
  /* 发布者侧强提醒：买家取消了拍下 */
  if (a.session_id) {
    await chatCore.pushSystem(a.session_id, '买家已取消拍下，物品重新可拍。');
    await chatCore.forceUnread(a.session_id, [a.to_user_id]);
  }
  return lib.ok(await decorate(updated));
}

/** 协商终止：谈崩了，申请置 canceled，帖子释放回可拍状态（V92 兜底通道，前端不再暴露） */
async function terminate(ctx) {
  const me = await ctx.needUser();
  const a = await needApply(ctx.event.applyId);
  if (String(a.to_user_id) !== String(me.id) && String(a.from_user_id) !== String(me.id)) {
    throw lib.biz(CODE.NO_PERMISSION, '只有协商双方可以终止');
  }
  if (a.status !== APPLY_STATUS.AGREED) {
    throw lib.biz(CODE.STATE_INVALID, '仅协商中的申请可终止');
  }
  const reason = String(ctx.event.reason || '').trim();
  const updated = await lib.patch('applies', a.id, {
    status: APPLY_STATUS.CANCELED,
    reject_reason: reason || '双方协商未达成一致',
    cancel_time: Date.now()
  });

  /* 交付时预生成的待收货成交记录同步作废（V92 agree 预置 to_confirm=1 的回滚） */
  const rec = await lib.findOne('swapRecords', { apply_id: a.id });
  if (rec && rec.status === 'pending') {
    await lib.patch('swapRecords', rec.id, { status: 'canceled' });
  }
  await releasePost(a.post_type, a.post_id);
  if (a.session_id) {
    await chatCore.pushSystem(a.session_id, '本次协商已终止：' + (reason || '双方未达成一致'));
    /* 只提醒对手方：终止操作者本人已知悉 */
    const peerId = String(a.from_user_id) === String(me.id) ? a.to_user_id : a.from_user_id;
    await chatCore.forceUnread(a.session_id, [peerId]);
  }
  await lib.audit(ctx, 'apply.terminate', updated, { post_id: a.post_id });
  return lib.ok(await decorate(updated));
}

module.exports = lib.mount({
  'apply.create': create,
  'apply.getById': getById,
  'apply.listMine': listMine,
  'apply.listReceived': listReceived,
  'apply.listByPost': listByPost,
  'apply.countPending': countPending,
  'apply.agree': agree,
  'apply.reject': reject,
  'apply.cancel': cancel,
  'apply.terminate': terminate
});
