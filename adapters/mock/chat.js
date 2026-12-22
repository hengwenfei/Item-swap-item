/**
 * Mock IM 数据源
 * 对应表：module_exchange_message（扩展表）+ convs（非申请类会话，P6）
 *
 * 设计说明：申请派生会话不落表，由 message 按 session_id（'S_' + apply_id）分组派生；
 * P6 起非申请类会话（swap 私聊/greet 打招呼/dazi 咨询/sys 系统通知）由 CONV 表承载，
 * 会话 id 确定性生成（'CV_' + kind + '_' + 双方id排序），消息仍统一落 MESSAGE 表。
 * 申请会话的会话级状态（置顶/免打扰/删除/标记未读）首次操作时懒创建 CONV 行
 * （kind='swap'，与置换私聊共用「闲置置换」分类）。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const risk = require('../../core/risk');
const logger = require('../../core/logger');
const config = require('../../core/config');
const store = require('../../core/store');
const socket = require('../../core/socket');

const T = db.TABLE;
const MAX_LOAD = 200;

/** 客户端可发送的消息类型（P6 起含 image；system 仅服务端可写：pushSystem / 云端 chatCore） */
const SEND_TYPES = ['text', 'image'];

/** conv 会话 id：'CV_' + kind + '_' + 双方 id 排序；sys 会话 'CV_sys_' + uid。
 *  swap 类（商品私聊）额外拼 ref_id（商品 id），实现「同一卖家不同商品各自独立会话」。 */
function convOf(kind, uidA, uidB, refId) {
  if (kind === 'sys') return 'CV_sys_' + uidA;
  if (kind === 'swap' && refId) {
    return 'CV_swap_' + [String(uidA), String(uidB)].sort().join('_') + '_' + String(refId);
  }
  return 'CV_' + kind + '_' + [String(uidA), String(uidB)].sort().join('_');
}

/** 按用户维度维护 conv 状态数组（增/删），返回是否发生变化 */
function toggleMember(list, uid, add) {
  const arr = (list || []).slice();
  const i = arr.findIndex(function (x) { return String(x) === String(uid); });
  if (add && i < 0) arr.push(uid);
  if (!add && i > -1) arr.splice(i, 1);
  return { list: arr, changed: arr.join(',') !== (list || []).join(',') };
}

/**
 * 取会话的 conv 行：convs 有则返回；申请会话首次状态操作时懒创建
 * （kind='swap'，members 由会话双方推得）；convs 不适用（会话不存在）返回 null。
 */
function stateConv(sessionId) {
  const existed = db.find(T.CONV, sessionId);
  if (existed) return existed;
  const rows = rawMessages(sessionId);
  if (!rows.length) return null;
  const members = [];
  const seen = {};
  rows.forEach(function (m) {
    [m.from_user_id, m.to_user_id].forEach(function (uid) {
      if (!uid || uid === 'system' || seen[uid]) return;
      seen[uid] = true;
      members.push(uid);
    });
  });
  return db.insert(T.CONV, {
    id: sessionId,
    kind: 'swap',
    members: members,
    ref_id: '',
    pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
  });
}

/** 模拟对端回复语料：让长连接推送链路在无后端时也能被验证 */
const AUTO_REPLIES = [
  '好的，我这边方便，你定个时间？',
  '东西还在，成色和图片一致，没有隐藏瑕疵。',
  '小区南门快递柜那边见可以吗？',
  '我下午 6 点以后有空，白天要上班。',
  '可以换的，你那件保存得怎么样？'
];
let replySeq = 0;

function sessionOf(applyId) {
  return 'S_' + applyId;
}

/** 确保会话存在：首次创建时写入一条系统提示消息 */
function ensureSession(payload) {
  const applyId = payload.apply_id;
  const apply = db.find(T.APPLY, applyId);
  if (!apply) return r.fail(r.CODE.NOT_FOUND, '申请记录不存在');

  let sid = apply.session_id;
  if (sid) {
    return r.ok({ session_id: sid, created: false, apply: apply });
  }
  sid = sessionOf(applyId);
  db.update(T.APPLY, applyId, { session_id: sid });
  const now = Date.now();
  db.insert(T.MESSAGE, {
    session_id: sid,
    post_type: apply.post_type,
    post_id: apply.post_id,
    apply_id: applyId,
    from_user_id: 'system',
    /* 允许调用方指定提醒对象：申请创建时指向收件人，使其消息页出现未读 */
    to_user_id: payload.notify_user_id || '',
    type: 'system',
    content: payload.first_text || ('双方已就《' + apply.post_title + '》达成置换意向，请约定公共区域当面验货，勿线上转账。'),
    blocked: 0,
    block_reason: '',
    read_flag: 0,
    create_time: now
  }, 'M');
  return r.ok({ session_id: sid, created: true, apply: apply });
}

function rawMessages(sessionId) {
  return db.filter(T.MESSAGE, function (m) { return m.session_id === sessionId; })
    .sort(function (a, b) { return a.create_time - b.create_time; });
}

function peerOf(session, userId) {
  const list = [session.apply ? session.apply.from_user_id : '', session.apply ? session.apply.to_user_id : ''];
  for (let i = 0; i < list.length; i++) {
    if (list[i] && String(list[i]) !== String(userId)) return list[i];
  }
  return list[0] || '';
}

/**
 * 会话列表：申请派生 ∪ convs 非申请类会话（P6 消息中心）
 * 输出行新增 cat/pinned/muted 字段；排序 pinned desc → last_time desc；
 * 支持 cat 精确分类、unreadOnly 仅未读、keyword 搜昵称/帖子/摘要。
 */
function listSessions(userId, query) {
  const q = query || {};
  const msgs = db.all(T.MESSAGE);
  const groups = {};
  msgs.forEach(function (m) {
    if (!groups[m.session_id]) groups[m.session_id] = [];
    groups[m.session_id].push(m);
  });

  const sessions = [];
  Object.keys(groups).forEach(function (sid) {
    const rows = groups[sid].sort(function (a, b) { return a.create_time - b.create_time; });
    const first = rows[0];
    const last = rows[rows.length - 1];

    /* conv 行：非申请类会话；或申请会话被做过会话级操作后的状态行 */
    const conv = db.find(T.CONV, sid);
    const apply = first.apply_id ? db.find(T.APPLY, first.apply_id) : null;
    let peerId = '';
    let cat = '';

    if (apply) {
      // 申请派生会话：仅双方可见
      if (String(apply.from_user_id) !== String(userId) && String(apply.to_user_id) !== String(userId)) return;
      peerId = String(apply.from_user_id) === String(userId) ? apply.to_user_id : apply.from_user_id;
      cat = config.CONV_CAT_TEXT.swap;    // 申请会话固定「闲置置换」
    } else if (conv) {
      // 非申请类会话：仅成员可见
      const isMember = (conv.members || []).some(function (uid) { return String(uid) === String(userId); });
      if (!isMember) return;
      peerId = conv.kind === 'sys'
        ? ''
        : (conv.members || []).filter(function (uid) { return String(uid) !== String(userId); })[0] || '';
      cat = config.CONV_CAT_TEXT[conv.kind] || '';
    } else {
      return; // 无申请无 conv 的孤儿消息组（理论不发生）
    }

    // 已删除会话（deleted_by 含本人）不再出现在列表，待新消息到达时由 send 恢复
    if (conv && (conv.deleted_by || []).some(function (uid) { return String(uid) === String(userId); })) return;

    const peer = conv && conv.kind === 'sys'
      ? { nickName: '柚安觅小助手', avatar: '' }
      : (peerId ? db.find(T.USER, peerId) : null);
    const post = first.post_type === 'goods' ? db.find(T.GOODS, first.post_id)
      : (first.post_type === 'want' ? db.find(T.WANT, first.post_id) : null);
    let unread = rows.filter(function (m) {
      return !m.read_flag && m.type !== 'system' && String(m.from_user_id) !== String(userId) && !m.blocked;
    }).length;
    // 「标记未读」强制展示至少 1 条未读
    if (conv && (conv.forced_unread || []).some(function (uid) { return String(uid) === String(userId); })) {
      unread = Math.max(unread, 1);
    }

    sessions.push({
      session_id: sid,
      apply_id: apply ? apply.id : '',
      apply_status: apply ? apply.status : '',
      post_type: first.post_type,
      post_id: first.post_id,
      post_title: apply ? apply.post_title : '',
      post_status: post ? post.status : '',
      post_cover_text: String(apply ? apply.post_title : (peer ? peer.nickName : '')).substr(0, 1),
      peer_id: peerId,
      peer_name: peer ? peer.nickName : (conv && conv.kind === 'sys' ? '柚安觅小助手' : '邻居'),
      peer_avatar: peer ? peer.avatar : '',
      cat: cat,
      pinned: !!(conv && (conv.pinned_by || []).some(function (uid) { return String(uid) === String(userId); })),
      muted: !!(conv && (conv.muted_by || []).some(function (uid) { return String(uid) === String(userId); })),
      last_content: last.blocked ? '[消息已被安全拦截]' : (last.type === 'image' ? '[图片]' : last.content),
      last_type: last.type,
      /* 系统通知入口：按最后一条通知的内容类型跳转对应详情，不再进入系统会话 */
      last_post_type: last.post_type || '',
      last_post_id: last.post_id || '',
      last_time: last.create_time,
      last_time_text: util.timeAgo(last.create_time),
      unread: unread
    });
  });

  let list = sessions;
  if (q.cat && q.cat !== '全部') list = list.filter(function (s) { return s.cat === q.cat; });
  if (q.unreadOnly) list = list.filter(function (s) { return s.unread > 0; });
  if (q.keyword) {
    const kw = String(q.keyword).trim();
    list = list.filter(function (s) {
      return s.peer_name.indexOf(kw) > -1 || s.post_title.indexOf(kw) > -1
        || String(s.last_content || '').indexOf(kw) > -1;
    });
  }
  // 置顶优先，其余按最近消息时间倒序
  list.sort(function (a, b) {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    return b.last_time - a.last_time;
  });
  return r.ok(db.paginate(list, q.page || 1, q.pageSize || 50));
}

function getSession(sessionId, userId) {
  const rows = rawMessages(sessionId);
  const conv = db.find(T.CONV, sessionId);
  // 空会话（ensureConv 刚建、尚无消息）只要 conv 行存在即可打开，聊天页空态引导先开口
  if (!rows.length && !conv) return r.fail(r.CODE.NOT_FOUND, '会话不存在');
  const first = rows[0] || {};
  const apply = first.apply_id ? db.find(T.APPLY, first.apply_id) : null;
  let peerId = '';

  if (apply) {
    if (String(apply.from_user_id) !== String(userId) && String(apply.to_user_id) !== String(userId)) {
      return r.fail(r.CODE.NO_PERMISSION);
    }
    peerId = peerOf({ apply: apply }, userId);
  } else if (conv) {
    // 非申请类会话：仅成员可见
    const isMember = (conv.members || []).some(function (uid) { return String(uid) === String(userId); });
    if (!isMember) return r.fail(r.CODE.NO_PERMISSION);
    peerId = conv.kind === 'sys' ? '' : peerOf({ apply: { from_user_id: userId, to_user_id: (conv.members || []).filter(function (uid) { return String(uid) !== String(userId); })[0] || '' } }, userId);
  } else {
    return r.fail(r.CODE.NOT_FOUND, '会话不存在');
  }

  const peer = conv && conv.kind === 'sys'
    ? { user_id: 'system', nickName: '柚安觅小助手', avatar: '' }
    : (peerId ? db.find(T.USER, peerId) : null);
  /* 关联商品：优先首条消息；新会话（ensureConv 刚建、尚无消息）回退到会话 ref_id 查商品 */
  let post = null;
  let postType = first.post_type || '';
  if (postType === 'goods') {
    post = db.find(T.GOODS, first.post_id);
  } else if (postType === 'want') {
    post = db.find(T.WANT, first.post_id);
  } else if (conv && conv.ref_id) {
    post = db.find(T.GOODS, conv.ref_id);
    if (post) { postType = 'goods'; }
    else { post = db.find(T.WANT, conv.ref_id); if (post) postType = 'want'; }
  }
  return r.ok({
    session_id: sessionId,
    apply: apply,
    peer: peer ? { user_id: peer.user_id, nickName: peer.nickName, avatar: peer.avatar } : null,
    post: post ? {
      id: post.id, title: post.title, status: post.status, post_type: postType,
      status_text: config.STATUS_TEXT[post.status] || post.status,
      /* 聊一聊置顶商品卡：卖/租/送 + 价格 + 封面图（对齐原型 chatItem） */
      type: post.type || '', type_text: post.type_text || '', price: post.price || '',
      cover_image: (post.images && post.images[0]) || ''
    } : null,
    messages: rows.slice(-MAX_LOAD)
  });
}

function listMessages(sessionId, userId, query) {
  const q = query || {};
  const rows = rawMessages(sessionId);
  if (!rows.length) return r.ok({ list: [], total: 0, page: 1, pageSize: 0, hasMore: false });
  const apply = rows[0].apply_id ? db.find(T.APPLY, rows[0].apply_id) : null;
  const conv = db.find(T.CONV, sessionId);
  if (apply) {
    if (String(apply.from_user_id) !== String(userId) && String(apply.to_user_id) !== String(userId)) {
      return r.fail(r.CODE.NO_PERMISSION);
    }
  } else if (conv) {
    const isMember = (conv.members || []).some(function (uid) { return String(uid) === String(userId); });
    if (!isMember) return r.fail(r.CODE.NO_PERMISSION);
  }

  // 增量拉取：给定 since（毫秒时间戳）时只返回该时刻及之后的消息，供轮询兜底使用，不参与分页。
  // 用 >= 而非 > 是为了不漏掉同一毫秒内的多条消息，边界那条由前端按 id 去重。
  const since = parseInt(q.since, 10);
  if (!isNaN(since) && since > 0) {
    const list = rows.filter(function (m) { return m.create_time >= since; });
    return r.ok({ list: list, total: list.length, page: 1, pageSize: list.length, hasMore: false, since: since });
  }

  const page = q.page || 1;
  const size = q.pageSize || 50;
  // 倒序分页后翻转为正序，符合 IM 上拉加载历史消息的交互
  const desc = rows.slice().reverse();
  const res = db.paginate(desc, page, size);
  res.list = res.list.reverse();
  return r.ok(res);
}

/**
 * 发送消息：文本先过 IM 引流风控（需求 5.2），命中以 blocked=1 落库取证后拒绝；
 * 图片消息（type=image，P6）content 为本地路径或云存储 fileID，跳过文本风控与字数上限
 * （imgSecCheck 一期不接入，dev-plan-v2 §3 P6 明确）。
 * 若收件人此前删除过本会话，新消息到达即自动将其移出 deleted_by（会话恢复，标准 IM 行为）。
 */
function send(payload) {
  const sessionId = payload.session_id;
  const rows = rawMessages(sessionId);
  const conv = db.find(T.CONV, sessionId);
  // 空会话（ensureConv 刚建、尚无消息）允许发首条消息；post/apply 字段以空串落库
  if (!rows.length && !conv) return r.fail(r.CODE.NOT_FOUND, '会话不存在');
  const first = rows[0] || {};
  const type = SEND_TYPES.indexOf(payload.type) > -1 ? payload.type : 'text';
  const content = String(payload.content || '').trim();
  if (!content) return r.fail(r.CODE.PARAM_INVALID, '消息内容不能为空');

  const now = Date.now();

  if (type === 'image') {
    const msg = db.insert(T.MESSAGE, {
      session_id: sessionId, post_type: first.post_type || '', post_id: first.post_id || '', apply_id: first.apply_id || '',
      from_user_id: payload.from_user_id, to_user_id: payload.to_user_id, type: 'image',
      content: content, blocked: 0, block_reason: '', read_flag: 0, create_time: now
    }, 'M');
    reviveConv(conv, payload.to_user_id);
    scheduleAutoReply(sessionId, first, msg);
    return r.ok(msg);
  }

  if (content.length > 100) return r.fail(r.CODE.PARAM_INVALID, '单条消息不超过 100 字');
  const check = risk.checkIM(content);
  if (check.blocked) {
    db.insert(T.MESSAGE, {
      session_id: sessionId, post_type: first.post_type || '', post_id: first.post_id || '', apply_id: first.apply_id || '',
      from_user_id: payload.from_user_id, to_user_id: payload.to_user_id, type: 'text',
      content: content, blocked: 1, block_reason: check.hits.map(function (h) { return h.name; }).join('、'),
      read_flag: 1, create_time: now
    }, 'M');
    logger.write({
      action: logger.ACTION.IM_BLOCKED,
      target_type: 'message',
      target_id: sessionId,
      operator_id: payload.from_user_id,
      remark: '命中引流规则：' + check.hits.map(function (h) { return h.name; }).join('、')
    });
    return r.fail(r.CODE.RISK_BLOCKED, check.tip, { hits: check.hits });
  }

  const msg = db.insert(T.MESSAGE, {
    session_id: sessionId, post_type: first.post_type || '', post_id: first.post_id || '', apply_id: first.apply_id || '',
    from_user_id: payload.from_user_id, to_user_id: payload.to_user_id, type: type,
    content: content, blocked: 0, block_reason: '', read_flag: 0, create_time: now
  }, 'M');

  reviveConv(conv, payload.to_user_id);
  scheduleAutoReply(sessionId, first, msg);
  return r.ok(msg);
}

/** 收件人在 deleted_by 中则移出：删除过的会话收到新消息自动恢复 */
function reviveConv(conv, userId) {
  if (!conv || !userId) return;
  const t = toggleMember(conv.deleted_by, userId, false);
  if (t.changed) db.update(T.CONV, conv.id, { deleted_by: t.list });
}

/**
 * 模拟对端回复：Mock 环境下没有真实对端，靠这里补一条消息并本地推送，
 * 让「发出 → 收到」的实时链路在没有后端时也能完整验证。
 * 长连接不可用时 emitLocal 返回 false，消息由页面轮询兜底拉取。
 */
function scheduleAutoReply(sessionId, first, sent) {
  if (store.cfg('mock_auto_reply', '1') !== '1') return;
  const peerId = sent.to_user_id;
  if (!peerId || peerId === 'system') return;   // 系统助手会话不自动回复
  const content = AUTO_REPLIES[replySeq++ % AUTO_REPLIES.length];

  setTimeout(function () {
    const reply = db.insert(T.MESSAGE, {
      session_id: sessionId, post_type: first.post_type || '', post_id: first.post_id || '', apply_id: first.apply_id || '',
      from_user_id: peerId, to_user_id: sent.from_user_id, type: 'text',
      content: content, blocked: 0, block_reason: '', read_flag: 0, create_time: Date.now()
    }, 'M');
    socket.emitLocal(socket.EVT.MESSAGE, {
      session_id: sessionId,
      message: reply,
      to_user_id: sent.from_user_id
    });
  }, config.REALTIME.MOCK_REPLY_DELAY_MS);
}

/** 系统消息（成交提醒、审核结果等），不计未读 */
function pushSystem(sessionId, content, extra) {
  const rows = rawMessages(sessionId);
  const first = rows[0] || {};
  const now = Date.now();
  return r.ok(db.insert(T.MESSAGE, Object.assign({
    session_id: sessionId, post_type: first.post_type || '', post_id: first.post_id || '',
    apply_id: first.apply_id || '', from_user_id: 'system', to_user_id: '', type: 'system',
    content: content, blocked: 0, block_reason: '', read_flag: 0, create_time: now
  }, extra || {}), 'M'));
}

/**
 * 会话对指定用户强制亮 1 条未读（申请创建 / 同意 / 婉拒等状态变更提醒）。
 * 系统消息不计未读（listSessions 既定口径），状态变更只改文案不出红点，
 * 这里复用 convs.forced_unread 兜底 unread>=1，进入会话后 markRead 自动清除。
 * 与 cloudfunctions/_shared/chatCore.js 的 forceUnread 逐行对齐。
 */
function forceUnread(sessionId, userIds) {
  const list = (userIds || []).filter(function (u) { return !!u; }).map(String);
  if (!sessionId || !list.length) return r.ok(null);
  const conv = stateConv(sessionId);
  if (!conv) return r.ok(null);
  const cur = (conv.forced_unread || []).map(String);
  let changed = false;
  list.forEach(function (u) {
    if (cur.indexOf(u) < 0) { cur.push(u); changed = true; }
  });
  if (changed) db.update(T.CONV, sessionId, { forced_unread: cur });
  return r.ok({ session_id: sessionId });
}

function unreadCount(userId) {
  const msgs = db.filter(T.MESSAGE, function (m) {
    return !m.read_flag && m.type !== 'system' && !m.blocked && String(m.to_user_id) === String(userId);
  });
  return r.ok(msgs.length);
}

function markRead(sessionId, userId) {
  const rows = db.all(T.MESSAGE);
  let n = 0;
  rows.forEach(function (m) {
    if (m.session_id === sessionId && !m.read_flag && String(m.from_user_id) !== String(userId) && m.type !== 'system') {
      m.read_flag = 1;
      n++;
    }
  });
  if (n) db.save(T.MESSAGE, rows);
  // 进入会话即已读：清除该会话对本人的「标记未读」（P6）
  const conv = db.find(T.CONV, sessionId);
  if (conv && (conv.forced_unread || []).some(function (x) { return String(x) === String(userId); })) {
    const t = toggleMember(conv.forced_unread, userId, false);
    db.update(T.CONV, conv.id, { forced_unread: t.list });
  }
  return r.ok(n);
}

/** 举报取证：导出某会话全部消息（含被拦截内容） */
function exportSession(sessionId) {
  const rows = rawMessages(sessionId);
  const head = '会话 ' + sessionId + ' 聊天记录取证导出\n导出时间：' + util.formatTime(Date.now(), true) + '\n共 ' + rows.length + ' 条\n----------------------------------------\n';
  const body = rows.map(function (m) {
    return util.formatTime(m.create_time, true) + ' | ' + (m.type === 'system' ? '系统' : m.from_user_id)
      + (m.blocked ? '【已拦截:' + m.block_reason + '】' : '') + '：' + m.content;
  }).join('\n');
  return r.ok(head + body);
}

/* ================= P6 非申请类会话与会话级操作 ================= */

/**
 * 幂等建非申请类会话（swap 私聊 / greet 打招呼 / dazi 咨询 / sys 系统通知）
 * 会话 id 确定性生成，重复调用返回 created=false；建会话不自动发消息，
 * 聊天页空态由「还没有消息，先和邻居打个招呼吧」兜底。
 */
function ensureConv(payload) {
  const p = payload || {};
  const kind = String(p.kind || '');
  if (config.CONV_KINDS.indexOf(kind) < 0) return r.fail(r.CODE.PARAM_INVALID, '会话类型不合法');
  const uid = String(p.from_user_id || '');
  if (!uid) return r.fail(r.CODE.NOT_LOGIN, '请先登录');

  let peerId = '';
  if (kind === 'sys') {
    peerId = '';
  } else {
    peerId = String(p.peer_id || '');
    if (!peerId) return r.fail(r.CODE.PARAM_INVALID, '缺少对方用户');
    if (peerId === uid) return r.fail(r.CODE.PARAM_INVALID, '不能和自己建立会话');
    if (!db.find(T.USER, peerId)) return r.fail(r.CODE.NOT_FOUND, '对方用户不存在');
  }

  const refId = String(p.ref_id || '');
  const sid = convOf(kind, uid, peerId, refId);
  const existed = db.find(T.CONV, sid);
  if (existed) return r.ok({ session_id: sid, created: false, conv: existed });

  const conv = db.insert(T.CONV, {
    id: sid,
    kind: kind,
    members: kind === 'sys' ? [uid] : [uid, peerId],
    ref_id: String(p.ref_id || ''),
    pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
  });
  return r.ok({ session_id: sid, created: true, conv: conv });
}

/** 置顶/取消置顶（按用户维度 toggle） */
function togglePin(sessionId, userId) {
  return toggleConvState(sessionId, userId, 'pinned_by');
}

/** 免打扰开关（按用户维度 toggle） */
function toggleMute(sessionId, userId) {
  return toggleConvState(sessionId, userId, 'muted_by');
}

/** 会话级状态 toggle 通用实现：申请会话首次操作时懒创建 conv 行 */
function toggleConvState(sessionId, userId, field) {
  const conv = stateConv(sessionId);
  if (!conv) return r.fail(r.CODE.NOT_FOUND, '会话不存在');
  const had = (conv[field] || []).some(function (x) { return String(x) === String(userId); });
  const t = toggleMember(conv[field], userId, !had);
  db.update(T.CONV, conv.id, { [field]: t.list });
  return r.ok({ session_id: sessionId, field: field, on: !had });
}

/**
 * 删除会话：加入 deleted_by 列表隐藏，对端发来未读消息一并置已读；
 * 对方再发新消息时由 send 自动恢复（reviveConv）。
 */
function removeSession(sessionId, userId) {
  const conv = stateConv(sessionId);
  if (!conv) return r.fail(r.CODE.NOT_FOUND, '会话不存在');
  const t = toggleMember(conv.deleted_by, userId, true);
  const patch = { deleted_by: t.list };
  // 清掉强制未读，避免恢复时残留「标记未读」
  const fu = toggleMember(conv.forced_unread, userId, false);
  if (fu.changed) patch.forced_unread = fu.list;
  db.update(T.CONV, conv.id, patch);
  // 会话内对方发来的未读消息全部置已读，未读角标不再计入
  const rows = db.all(T.MESSAGE);
  let n = 0;
  rows.forEach(function (m) {
    if (m.session_id === sessionId && !m.read_flag && String(m.from_user_id) !== String(userId) && m.type !== 'system') {
      m.read_flag = 1;
      n++;
    }
  });
  if (n) db.save(T.MESSAGE, rows);
  return r.ok({ session_id: sessionId, removed: true });
}

/** 标记未读：forced_unread 加入本人，列表展示至少 1 条未读（模拟微信列表语义） */
function markUnread(sessionId, userId) {
  const conv = stateConv(sessionId);
  if (!conv) return r.fail(r.CODE.NOT_FOUND, '会话不存在');
  const t = toggleMember(conv.forced_unread, userId, true);
  db.update(T.CONV, conv.id, { forced_unread: t.list });
  return r.ok({ session_id: sessionId, unread: 1 });
}

/** 全部标记已读：本人为收件人的未读消息批量置 1，并清空所有会话的强制未读 */
function markAllRead(userId) {
  const rows = db.all(T.MESSAGE);
  let n = 0;
  rows.forEach(function (m) {
    if (!m.read_flag && String(m.to_user_id) === String(userId) && m.type !== 'system' && !m.blocked) {
      m.read_flag = 1;
      n++;
    }
  });
  if (n) db.save(T.MESSAGE, rows);
  // 清空所有 conv 行中本人的强制未读
  const convs = db.all(T.CONV);
  let cleared = 0;
  convs.forEach(function (c) {
    if ((c.forced_unread || []).some(function (x) { return String(x) === String(userId); })) {
      const t = toggleMember(c.forced_unread, userId, false);
      db.update(T.CONV, c.id, { forced_unread: t.list });
      cleared++;
    }
  });
  return r.ok({ read: n, cleared: cleared });
}

module.exports = {
  sessionOf: sessionOf,
  ensureSession: ensureSession,
  listSessions: listSessions,
  getSession: getSession,
  listMessages: listMessages,
  send: send,
  pushSystem: pushSystem,
  forceUnread: forceUnread,
  unreadCount: unreadCount,
  markRead: markRead,
  exportSession: exportSession,
  ensureConv: ensureConv,
  togglePin: togglePin,
  toggleMute: toggleMute,
  removeSession: removeSession,
  markUnread: markUnread,
  markAllRead: markAllRead,
  rawMessages: rawMessages
};
