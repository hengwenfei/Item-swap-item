/**
 * Mock 置换申请数据源
 * 对应表：module_exchange_apply
 * 状态机：pending → agreed / rejected / canceled，agreed → done（成交确认后）
 */
/**
 * V92 拍下即锁定状态机（与 cloudfunctions/post/apply.js 同型）：
 *   create = 买家「拍下」，帖子立即锁 negotiating；agree = 卖家「交付」并预置成交记录；
 *   reject / cancel = 释放帖子回 open；买家收货走 record.confirmDeal 单方完结。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const post = require('./post');
const chat = require('./chat');

const T = db.TABLE;

function tableOf(postType) {
  return postType === 'want' ? T.WANT : T.GOODS;
}

/** 拍下即锁定：帖子立即转 negotiating，同一商品同一时刻只允许一人拍下 */
function lockPost(kind, postId) {
  db.update(tableOf(kind), postId, { status: postType(kind).negotiating });
}

/** 婉拒 / 取消后释放：无其他待处理或已拍下申请时帖子回 open，重新可拍 */
function releasePost(kind, postId) {
  const p = db.find(tableOf(kind), postId);
  if (!p) return;
  const pt = postType(kind);
  const locked = [pt.negotiating];
  if (kind !== 'want') locked.push(config.GOODS_STATUS.APPLYING);
  if (locked.indexOf(p.status) === -1) return;
  const still = db.findOne(T.APPLY, function (a) {
    return a.post_id === postId
      && (a.status === config.APPLY_STATUS.PENDING || a.status === config.APPLY_STATUS.AGREED);
  });
  if (still) return;
  db.update(tableOf(kind), postId, { status: pt.open });
}

function decorate(a) {
  const o = Object.assign({}, a);
  o.status_text = config.APPLY_STATUS_TEXT[a.status] || a.status;
  o.time_text = util.timeAgo(a.create_time);
  const p = db.find(tableOf(a.post_type), a.post_id);
  o.post = p ? {
    id: p.id, title: p.title, category: p.category, status: p.status,
    status_text: config.STATUS_TEXT[p.status] || p.status,
    type_text: p.type ? config.GOODS_TYPE_TEXT[p.type] : config.WANT_TYPE_TEXT[p.want_type],
    cover_text: String(p.title || '').substr(0, 1)
  } : null;
  return o;
}

function create(payload) {
  const postType = payload.post_type === 'want' ? 'want' : 'goods';
  const p = db.find(tableOf(postType), payload.post_id);
  if (!p) return r.fail(r.CODE.NOT_FOUND, '帖子不存在或已被删除');
  if (String(p.user_id) === String(payload.from_user_id)) {
    return r.fail(r.CODE.STATE_INVALID, '不能对自己的帖子发起申请');
  }
  const visible = post.meta(postType).visible;
  if (visible.indexOf(p.status) === -1) {
    return r.fail(r.CODE.STATE_INVALID, '该帖子当前状态不可申请');
  }
  if (p.pause_flag) return r.fail(r.CODE.STATE_INVALID, '对方已暂停接受申请');
  /* 自己已拍下优先判断（帖子此时已锁 negotiating） */
  const dup = db.findOne(T.APPLY, function (a) {
    return a.post_id === payload.post_id
      && String(a.from_user_id) === String(payload.from_user_id)
      && (a.status === config.APPLY_STATUS.PENDING || a.status === config.APPLY_STATUS.AGREED);
  });
  if (dup) return r.fail(r.CODE.DUPLICATE, '您已拍下该物品，请等待卖家交付');
  if (p.status === config.GOODS_STATUS.NEGOTIATING || p.status === config.WANT_STATUS.NEGOTIATING) {
    return r.fail(r.CODE.STATE_INVALID, '该物品已被其他邻居拍下，请看看其他闲置');
  }
  /* 拍下即唯一锁定：已有他人待处理 / 已拍下的申请一律拦下 */
  const lockOther = db.findOne(T.APPLY, function (a) {
    return a.post_id === payload.post_id
      && (a.status === config.APPLY_STATUS.PENDING || a.status === config.APPLY_STATUS.AGREED)
      && String(a.from_user_id) !== String(payload.from_user_id);
  });
  if (lockOther) return r.fail(r.CODE.STATE_INVALID, '该物品已被其他邻居拍下，请看看其他闲置');

  const from = db.find(T.USER, payload.from_user_id);
  const msg = String(payload.message || '').trim();
  if (msg.length > config.LIMITS.APPLY_MESSAGE_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '申请留言不超过 ' + config.LIMITS.APPLY_MESSAGE_MAX + ' 字');
  }
  const now = Date.now();
  const apply = db.insert(T.APPLY, {
    post_type: postType,
    post_id: p.id,
    post_title: p.title,
    from_user_id: payload.from_user_id,
    from_nickName: from ? from.nickName : '',
    from_avatar: from ? from.avatar : '',
    to_user_id: p.user_id,
    to_nickName: p.nickName,
    message: msg,
    offer_post_id: payload.offer_post_id || '',
    offer_title: payload.offer_title || '',
    status: config.APPLY_STATUS.PENDING,
    reject_reason: '',
    session_id: '',
    create_time: now,
    agree_time: 0,
    cancel_time: 0
  }, 'A');

  post.incApplyCount(postType, p.id, 1);
  /* V92：拍下即锁 negotiating */
  lockPost(postType, p.id);
  /* 申请即建会话（不再写系统提醒消息，买家卖家直接聊商品）；发布者侧亮 1 条未读 */
  /* 拍下即站内信：系统消息计未读，卖家消息界面亮红点、知道谁拍下了什么 */
  chat.ensureSession({
    apply_id: apply.id,
    notify_user_id: p.user_id
  });
  const sidCreated = chat.sessionOf(apply.id);
  chat.pushSystem(sidCreated, '邻居' + (apply.from_nickName || '邻居') + '拍下了你的《' + (p.title || '') + '》，请及时处理。');
  chat.forceUnread(sidCreated, [p.user_id]);
  const fresh = db.find(T.APPLY, apply.id) || apply;
  return r.ok(decorate(fresh));
}

function getById(applyId, viewerId) {
  const a = db.find(T.APPLY, applyId);
  if (!a) return r.fail(r.CODE.NOT_FOUND, '申请记录不存在');
  const o = decorate(a);
  if (viewerId) {
    o.is_owner = String(a.to_user_id) === String(viewerId);
    o.is_applicant = String(a.from_user_id) === String(viewerId);
  }
  return r.ok(o);
}

function listMine(query) {
  const q = query || {};
  let rows = db.filter(T.APPLY, function (a) { return String(a.from_user_id) === String(q.user_id); });
  rows = applyFilters(rows, q);
  return r.ok(pageDecorate(rows, q));
}

function listReceived(query) {
  const q = query || {};
  let rows = db.filter(T.APPLY, function (a) { return String(a.to_user_id) === String(q.user_id); });
  rows = applyFilters(rows, q);
  return r.ok(pageDecorate(rows, q));
}

function applyFilters(rows, q) {
  if (q.status) {
    const arr = [].concat(q.status);
    rows = rows.filter(function (a) { return arr.indexOf(a.status) > -1; });
  }
  if (q.post_type) rows = rows.filter(function (a) { return a.post_type === q.post_type; });
  if (q.post_id) rows = rows.filter(function (a) { return a.post_id === q.post_id; });
  return rows.sort(function (a, b) { return b.create_time - a.create_time; });
}

function pageDecorate(rows, q) {
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(decorate);
  return res;
}

/** 帖子详情页：我收到的申请列表（仅帖子主人可见全部） */
function listByPost(postId, viewerId, status) {
  const rows = db.filter(T.APPLY, function (a) {
    if (a.post_id !== postId) return false;
    if (status && a.status !== status) return false;
    if (viewerId && String(a.from_user_id) !== String(viewerId) && String(a.to_user_id) !== String(viewerId)) return false;
    return true;
  }).sort(function (a, b) { return b.create_time - a.create_time; });
  return r.ok(rows.map(decorate));
}

function countPending(userId) {
  return r.ok(db.count(T.APPLY, function (a) {
    return String(a.to_user_id) === String(userId) && a.status === config.APPLY_STATUS.PENDING;
  }));
}

/**
 * 卖家「交付」（V92，方法名 agree 维持契约不变）：
 * 申请 → agreed（已交付），预生成成交记录并预置卖家侧 to_confirm=1，
 * 帖子保持 negotiating 锁定直到买家收货完结。
 */
function agree(applyId, operatorId) {
  const a = db.find(T.APPLY, applyId);
  if (!a) return r.fail(r.CODE.NOT_FOUND, '申请记录不存在');
  if (String(a.to_user_id) !== String(operatorId)) return r.fail(r.CODE.NO_PERMISSION, '只有发布者可以处理申请');
  if (a.status !== config.APPLY_STATUS.PENDING) return r.fail(r.CODE.STATE_INVALID, '该申请已处理');
  const p = db.find(tableOf(a.post_type), a.post_id);
  if (!p) return r.fail(r.CODE.NOT_FOUND, '帖子不存在');
  if (p.status === 'offline' || p.status === 'done' || p.status === 'rejected') {
    return r.fail(r.CODE.STATE_INVALID, '帖子已结束，无法交付');
  }
  // 已有他人进入已交付状态则不允许再交付
  const agreedOther = db.findOne(T.APPLY, function (x) {
    return x.post_id === a.post_id && x.id !== a.id && x.status === config.APPLY_STATUS.AGREED;
  });
  if (agreedOther) return r.fail(r.CODE.STATE_INVALID, '您已交付给其他邻居，请先等待对方收货');

  const now = Date.now();
  const updated = db.update(T.APPLY, applyId, { status: config.APPLY_STATUS.AGREED, agree_time: now });

  // 其余待处理申请批量婉拒（兼容老数据多人申请）
  const rows = db.all(T.APPLY);
  rows.forEach(function (x) {
    if (x.post_id === a.post_id && x.id !== applyId && x.status === config.APPLY_STATUS.PENDING) {
      x.status = config.APPLY_STATUS.REJECTED;
      x.reject_reason = '发布者已与其他邻居达成置换意向';
      x.update_time = now;
    }
  });
  db.save(T.APPLY, rows);

  db.update(tableOf(a.post_type), a.post_id, { status: postType(a.post_type).negotiating });

  /* V92：交付即预生成待收货成交记录。记录里 from=买家、to=卖家，卖家交付预置 to_confirm=1 */
  const recExist = db.findOne(T.RECORD, function (x) { return x.apply_id === applyId; });
  if (!recExist) {
    db.insert(T.RECORD, {
      apply_id: applyId,
      post_type: a.post_type,
      post_id: a.post_id,
      post_title: a.post_title,
      from_user_id: a.from_user_id,
      from_nickName: a.from_nickName,
      to_user_id: a.to_user_id,
      to_nickName: a.to_nickName,
      community_id: config.COMMUNITY.DEFAULT_ID,
      deal_place: '',
      remark: '',
      status: 'pending',
      from_confirm: 0,
      to_confirm: 1,
      from_confirm_time: 0,
      to_confirm_time: now,
      deal_time: 0,
      from_evaluated: 0,
      to_evaluated: 0,
      create_time: now
    }, 'R');
  }

  return chat.ensureSession({ apply_id: applyId }).then(function (session) {
    const sessionId = session && session.ok && session.data ? session.data.session_id : '';
    /* 申请人侧强提醒：系统消息不计未读，必须走 forced_unread 才有红点 */
    if (sessionId) {
      chat.pushSystem(sessionId, '卖家已交付，请及时确认收货。');
      chat.forceUnread(sessionId, [a.from_user_id]);
    }
    /* 被连带婉拒的申请：给各自申请人同样一条可感知的提醒 */
    db.all(T.APPLY).forEach(function (x) {
      if (x.post_id === a.post_id && x.id !== applyId && x.status === config.APPLY_STATUS.REJECTED) {
        const sidOther = chat.sessionOf(x.id);
        chat.pushSystem(sidOther, '发布者已与其他邻居达成置换意向，期待下次交换。');
        chat.forceUnread(sidOther, [x.from_user_id]);
      }
    });
    return r.ok(Object.assign(decorate(updated), { session_id: sessionId }));
  });
}

function postType(t) {
  return t === 'want'
    ? { negotiating: config.WANT_STATUS.NEGOTIATING, open: config.WANT_STATUS.VALID }
    : { negotiating: config.GOODS_STATUS.NEGOTIATING, open: config.GOODS_STATUS.OPEN };
}

function reject(applyId, operatorId, reason) {
  const a = db.find(T.APPLY, applyId);
  if (!a) return r.fail(r.CODE.NOT_FOUND, '申请记录不存在');
  if (String(a.to_user_id) !== String(operatorId)) return r.fail(r.CODE.NO_PERMISSION);
  if (a.status !== config.APPLY_STATUS.PENDING) return r.fail(r.CODE.STATE_INVALID, '该申请已处理');
  const updated = db.update(T.APPLY, applyId, {
    status: config.APPLY_STATUS.REJECTED,
    reject_reason: reason || '物品已置换出去'
  });
  /* V92：婉拒即回退——帖子释放回 open，其他人可重新拍下 */
  releasePost(a.post_type, a.post_id);
  if (a.session_id) {
    chat.pushSystem(a.session_id, '卖家婉拒了本次拍下，物品重新可拍。');
    chat.forceUnread(a.session_id, [a.from_user_id]);
  }
  return r.ok(decorate(updated));
}

function cancel(applyId, operatorId) {
  const a = db.find(T.APPLY, applyId);
  if (!a) return r.fail(r.CODE.NOT_FOUND, '申请记录不存在');
  if (String(a.from_user_id) !== String(operatorId)) return r.fail(r.CODE.NO_PERMISSION, '只有申请人可以取消');
  if (a.status !== config.APPLY_STATUS.PENDING) return r.fail(r.CODE.STATE_INVALID, '对方已处理，无法取消');
  const updated = db.update(T.APPLY, applyId, {
    status: config.APPLY_STATUS.CANCELED,
    cancel_time: Date.now()
  });
  /* V92：买家取消拍下同样释放帖子 */
  releasePost(a.post_type, a.post_id);
  /* 发布者侧强提醒：买家取消了拍下 */
  const sidCancel = a.session_id || chat.sessionOf(a.id);
  chat.pushSystem(sidCancel, '买家已取消拍下，物品重新可拍。');
  chat.forceUnread(sidCancel, [a.to_user_id]);
  return r.ok(decorate(updated));
}

/** 协商终止：申请置 canceled，帖子释放回可拍状态（V92 兜底通道，前端不再暴露） */
function terminate(applyId, operatorId, reason) {
  const a = db.find(T.APPLY, applyId);
  if (!a) return r.fail(r.CODE.NOT_FOUND);
  if (a.status !== config.APPLY_STATUS.AGREED) return r.fail(r.CODE.STATE_INVALID, '仅协商中的申请可终止');
  const updated = db.update(T.APPLY, applyId, {
    status: config.APPLY_STATUS.CANCELED,
    reject_reason: reason || '双方协商未达成一致',
    cancel_time: Date.now()
  });
  /* 交付时预生成的待收货成交记录同步作废 */
  const rec = db.findOne(T.RECORD, function (x) { return x.apply_id === applyId && x.status === 'pending'; });
  if (rec) db.update(T.RECORD, rec.id, { status: 'canceled' });
  releasePost(a.post_type, a.post_id);
  if (a.session_id) {
    chat.pushSystem(a.session_id, '本次协商已终止：' + (reason || '双方未达成一致'));
    /* 只提醒对手方：终止操作者本人已知悉 */
    const peerId = String(a.from_user_id) === String(operatorId) ? a.to_user_id : a.from_user_id;
    chat.forceUnread(a.session_id, [peerId]);
  }
  return r.ok(decorate(updated));
}

module.exports = {
  create: create,
  getById: getById,
  listMine: listMine,
  listReceived: listReceived,
  listByPost: listByPost,
  countPending: countPending,
  agree: agree,
  reject: reject,
  cancel: cancel,
  terminate: terminate,
  decorate: decorate,
  lockPost: lockPost,
  releasePost: releasePost
};
