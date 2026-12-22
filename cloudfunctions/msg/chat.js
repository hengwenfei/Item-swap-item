/**
 * IM 会话 handler
 *
 * 对外 15 个 action（与 adapters/cloud/index.js 的 ROUTES.chat 严格一致，
 * 由 scripts/check-cloud-routes.js 断言）：
 *   chat.ensureSession['payload'] · listSessions['userId','query']
 *   getSession['sessionId','userId'] · listMessages['sessionId','userId','query']
 *   send['payload'] · pushSystem['sessionId','content','extra']
 *   unreadCount['userId'] · markRead['sessionId','userId'] · exportSession['sessionId']
 *   ensureConv['payload'] · togglePin['sessionId','userId'] · toggleMute['sessionId','userId']
 *   removeSession['sessionId','userId'] · markUnread['sessionId','userId'] · markAllRead['userId']
 *
 * 会话模型与 adapters/mock/chat.js 完全一致：申请派生会话**不落表**（'S_' + apply_id
 * 由 messages 按 session_id 分组派生）；P6 起非申请类会话由 convs 集合承载
 * （kind：swap 私聊 / greet 打招呼 / dazi 咨询 / sys 系统通知，id 确定性生成防重复建），
 * 申请会话首次做会话级操作时懒创建 convs 行（kind='swap'，共用「闲置置换」分类）。
 *
 * ── 与 adapters/mock/chat.js 的刻意差异 ──
 *
 * 1. 「我是谁」一律取自 OPENID（ctx.needUser），event.userId 只用于后台代查，不用于自证。
 *    mock 把 userId / from_user_id / to_user_id 全部交给调用方填写，改包就能冒充任意邻居发消息。
 *
 * 2. 发送方与接收方由服务端回填：from_user_id = me.id，to_user_id 从申请双方或 convs members 推导。
 *    payload 里带的 from_user_id / to_user_id 一律丢弃 —— 这是 IM 最容易被滥用的两个字段。
 *
 * 3. 会话读写补「当事方」校验。mock 只校验会话存在；云端若照抄，
 *    任何人拿到 sessionId 就能读别人的私聊（sessionId 由 apply_id 可猜）。
 *    convs 会话按 members 成员校验。
 *
 * 4. 被封禁用户禁止发言（ctx.needWritable）。dev-plan-v2 §2.3：
 *    「封禁用户连申请、评价、发消息都不允许」。
 *
 * 5. pushSystem 仅管理员可调。客户端 ROUTES 虽然暴露了这个 action，
 *    但业务侧的系统消息（同意申请 / 婉拒 / 成交）都是 post 云函数用 chatCore 直接写的，
 *    不经过这里；留给客户端调用等于允许用户伪造「双方已成交」通知。
 *
 * 6. exportSession 补当事方/管理员校验并写审计。聊天记录含被拦截的引流原文，
 *    任意用户可导出等于把取证材料公开。
 */
const lib = require('./lib');
const risk = require('./risk');
const chatCore = require('./chatCore');

const CODE = lib.CODE;
const enums = lib.ENUMS;
const LIMITS = enums.LIMITS;

/** getSession 最多带回的消息条数，与 mock 的 MAX_LOAD 对齐 */
const MAX_LOAD = 200;
const PAGE_DEFAULT = 50;
/** 客户端可发送的消息类型（P6 起含 image；system 仅服务端可写：pushSystem / chatCore） */
const SEND_TYPES = ['text', 'image'];

/* ==================== 会话读取工具 ==================== */

function messagesOf(sessionId) {
  return lib.findAll('messages', { session_id: sessionId }, { field: 'create_time', dir: 'asc' }, 1000);
}

/**
 * 按 _id 批量取行（in 查询 10 个一批，同 lib.hydrateAuthors 的分批口径）。
 * 批量未命中的 id 再用 getOne 并行补齐 —— 历史数据存在「业务 id ≠ _id」的脏行，
 * getOne 里有按 id 字段反查的兜底，批量路径漏掉时靠它保证与逐个 getOne 同结果。
 * 返回 { id → row } 映射。listSessions 用它替代逐会话串行 getOne，
 * 几十个会话的上百次串行往返收敛为几批并行查询（listSessions 超时的主因之一）。
 */
async function batchByIds(key, ids) {
  const map = {};
  const list = [];
  (ids || []).forEach(function (id) {
    if (id && list.indexOf(id) === -1) { list.push(id); }
  });
  for (let i = 0; i < list.length; i += 10) {
    const batch = list.slice(i, i + 10);
    try {
      const res = await lib.coll(key).where({ _id: lib._.in(batch) }).limit(1000).get();
      lib.pubList(res.data).forEach(function (r) { map[String(r.id)] = r; });
    } catch (e) {
      console.error('[cloud:chat] 批量取 ' + key + ' 失败', e && e.message);
    }
  }
  const missing = list.filter(function (id) { return !map[String(id)]; });
  await Promise.all(missing.map(function (id) {
    return lib.getOne(key, id).then(function (row) { if (row) { map[String(id)] = row; } });
  }));
  return map;
}

/** 会话归属的申请行；会话内没有 apply_id 时返回 null */
async function applyOfSession(rows) {
  const first = rows[0] || {};
  return first.apply_id ? lib.getOne('applies', first.apply_id) : null;
}

/**
 * 当事方判定。申请与会话行都缺失时放行 —— 与 mock 一致：
 * 申请可能因数据迁移只剩消息，此时没有可校验的双方，拒绝反而让用户永久打不开历史会话。
 */
function isParty(apply, userId) {
  if (!apply) { return true; }
  return String(apply.from_user_id) === String(userId) ||
    String(apply.to_user_id) === String(userId);
}

/** convs 会话成员判定 */
function isMember(conv, userId) {
  if (!conv) { return false; }
  return (conv.members || []).some(function (uid) { return String(uid) === String(userId); });
}

function peerOf(apply, userId) {
  if (!apply) { return ''; }
  return String(apply.from_user_id) === String(userId) ? apply.to_user_id : apply.from_user_id;
}

/** convs 会话 id：'CV_' + kind + '_' + 双方 id 排序；sys 会话 'CV_sys_' + uid（与 mock 同规则）。
 *  swap 类（商品私聊）额外拼 ref_id（商品 id），实现「同一卖家不同商品各自独立会话」。 */
function convOf(kind, uidA, uidB, refId) {
  if (kind === 'sys') { return 'CV_sys_' + uidA; }
  if (kind === 'swap' && refId) {
    return 'CV_swap_' + [String(uidA), String(uidB)].sort().join('_') + '_' + String(refId);
  }
  return 'CV_' + kind + '_' + [String(uidA), String(uidB)].sort().join('_');
}

/** 按用户维度维护 conv 状态数组（增/删），返回是否发生变化 */
function toggleMember(list, uid, add) {
  const arr = (list || []).slice();
  const i = arr.findIndex(function (x) { return String(x) === String(uid); });
  if (add && i < 0) { arr.push(uid); }
  if (!add && i > -1) { arr.splice(i, 1); }
  return { list: arr, changed: arr.join(',') !== (list || []).join(',') };
}

/** 由会话双方构成的 conv 状态行（申请会话懒创建时用 kind='swap'） */
function blankConv(sessionId, members) {
  return {
    _id: sessionId,
    kind: 'swap',
    members: members || [],
    ref_id: '',
    pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
  };
}

/**
 * 取会话的 conv 行：convs 有则返回；申请会话首次会话级操作时懒创建
 * （kind='swap'，members 由消息双方推得，'system' 不计入）；会话不存在返回 null。
 * 与 mock 的 stateConv 同名同义，云函数侧为 async 版。
 */
async function stateConv(sessionId, rows) {
  const existed = await lib.getOne('convs', sessionId);
  if (existed) { return existed; }
  if (!rows || !rows.length) { return null; }
  const members = [];
  const seen = {};
  rows.forEach(function (m) {
    [m.from_user_id, m.to_user_id].forEach(function (uid) {
      if (!uid || uid === 'system' || seen[uid]) { return; }
      seen[uid] = true;
      members.push(uid);
    });
  });
  return lib.add('convs', blankConv(sessionId, members), { id: sessionId });
}

/** 收件人在 deleted_by 中则移出：删除过的会话收到新消息自动恢复（标准 IM 行为） */
async function reviveConv(conv, userId) {
  if (!conv || !userId) { return; }
  const t = toggleMember(conv.deleted_by, userId, false);
  if (t.changed) { await lib.patch('convs', conv.id, { deleted_by: t.list }); }
}

async function needSession(ctx, sessionId, allowAdmin) {
  const me = await ctx.needUser();
  if (!sessionId) { throw lib.biz(CODE.PARAM_INVALID, '缺少会话参数'); }
  const rows = await messagesOf(sessionId);
  const apply = await applyOfSession(rows);
  /* 空会话（ensureConv 刚建、尚无消息）也按 conv 行做成员校验 */
  const conv = await lib.getOne('convs', sessionId);
  const admin = !!(allowAdmin && lib.isAdmin(me));
  if (apply) {
    if (!admin && !isParty(apply, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
  } else if (conv) {
    if (!admin && !isMember(conv, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
  }
  return { me: me, rows: rows, apply: apply, conv: conv };
}

/* ==================== handler ==================== */

/**
 * 确保申请对应的会话存在。payload: { apply_id }
 * 返回 { session_id, created, apply }，结构与方法签名与 mock 一致。
 */
async function ensureSession(ctx) {
  const me = await ctx.needUser();
  const payload = ctx.event.payload || {};
  const applyId = payload.apply_id;
  if (!applyId) { throw lib.biz(CODE.PARAM_INVALID, '缺少申请编号'); }

  const apply = await lib.getOne('applies', applyId);
  if (!apply) { throw lib.biz(CODE.NOT_FOUND, '申请记录不存在'); }
  if (!isParty(apply, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }

  const created = !apply.session_id;
  const sid = await chatCore.ensureSession(apply);
  /* 只在真正建会话时留痕：聊天页每次打开都会调本 action，
     无条件写审计会把 operation_logs 刷成噪声，反而盖住真事件。 */
  if (created) {
    await lib.audit(ctx, 'im.ensureSession', sid, { apply_id: apply.id, created: true });
  }
  return { session_id: sid, created: created, apply: apply };
}

/**
 * 会话列表：申请派生 ∪ convs 非申请类会话（P6 消息中心）。
 * 输出行含 cat/pinned/muted；置顶优先、按最近消息时间倒序；
 * 支持 cat 精确分类、unreadOnly 仅未读、keyword 搜昵称/帖子/摘要。
 */
async function listSessions(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};

  /* 一期按「取回全部消息再分组」实现，与 mock 逐行对齐（lib.js 头部已说明取舍）。
     会话不落表，没有可直接按用户过滤的索引字段，这个代价是模型决定的。
     单次查询上限 1000：只按正序取会永远停留在最早的 1000 条（满额后新消息进不了列表，
     表现为对方发来消息在消息页签一直不显示）；只按倒序取又会把老会话整段挤掉。
     因此两头各取一批再合并，既保证新消息可见，也保住仍在活跃的老会话。
     性能（listSessions 调用超时修复）：三路基础查询改为同时发出；
     关联的 applies / users / 帖子改为按 _id 批量 in 查询（batchByIds），
     旧实现每个会话串行 await getOne 最多 3 次，几十个会话就是上百次串行往返，
     每往返 20~50ms，叠加冷启动必撞 15s 客户端超时。输出结构与旧版逐字段一致。 */
  const ascTask = lib.findAll('messages', {}, { field: 'create_time', dir: 'asc' }, 1000);
  const descTask = lib.findAll('messages', {}, { field: 'create_time', dir: 'desc' }, 1000);
  const convTask = lib.findAll('convs', {});
  const ascRows = await ascTask;
  const descRows = await descTask;
  const byId = {};
  ascRows.forEach(function (m) { if (m.id) { byId[m.id] = m; } });
  descRows.forEach(function (m) { if (m.id && !byId[m.id]) { byId[m.id] = m; } });
  const msgs = Object.keys(byId).map(function (k) { return byId[k]; })
    .sort(function (a, b) { return a.create_time - b.create_time; });
  const convRows = await convTask;
  const convCache = {};
  convRows.forEach(function (c) { convCache[c.id] = c; });

  const groups = {};
  msgs.forEach(function (m) {
    if (!m.session_id) { return; }
    if (!groups[m.session_id]) { groups[m.session_id] = []; }
    groups[m.session_id].push(m);
  });

  /* 第一遍（纯内存）：定每个会话的 conv 行、可见性前置条件与待取的关联 id */
  const selfId = String(me.id);
  const metas = [];
  const applyIds = [];
  const goodsIds = [];
  const wantIds = [];
  Object.keys(groups).forEach(function (sid) {
    const rows = groups[sid];   // findAll 已按 create_time 升序
    const first = rows[0];

    /* conv 行：非申请类会话；或申请会话被做过会话级操作后的状态行 */
    const conv = convCache[sid] || null;
    if (!first.apply_id && !conv) { return; }   // 无申请无 conv 的孤儿消息组（理论不发生）
    /* 已删除会话（deleted_by 含本人）不再出现在列表，待新消息到达时由 send 恢复 */
    if (conv && (conv.deleted_by || []).some(function (uid) { return String(uid) === selfId; })) { return; }

    /* 关联帖子只对 goods / want 两类查库（与旧版 postCache 口径一致），其余置 null */
    const postType = first.post_type === 'goods' || first.post_type === 'want' ? first.post_type : '';
    metas.push({
      sid: sid,
      rows: rows,
      conv: conv,
      apply_id: first.apply_id || '',
      post_type: postType,
      post_id: postType ? first.post_id : ''
    });
    if (first.apply_id && applyIds.indexOf(first.apply_id) === -1) { applyIds.push(first.apply_id); }
    if (postType === 'goods' && goodsIds.indexOf(first.post_id) === -1) { goodsIds.push(first.post_id); }
    if (postType === 'want' && wantIds.indexOf(first.post_id) === -1) { wantIds.push(first.post_id); }
  });

  const applyMap = await batchByIds('applies', applyIds);

  /* 第二遍：批量取回的 apply 决定可见性与对方 id（缺行视为当事方放行，与旧版同口径） */
  const peerIds = [];
  metas.forEach(function (mt) {
    mt.apply = mt.apply_id ? (applyMap[String(mt.apply_id)] || null) : null;
    if (!isParty(mt.apply, me.id)) { mt.skip = true; return; }
    let peerId = '';
    let cat = '';
    if (mt.apply) {
      /* 申请派生会话：仅双方可见，固定「闲置置换」分类 */
      peerId = peerOf(mt.apply, me.id);
      cat = enums.CONV_CAT_TEXT.swap;
    } else if (mt.conv) {
      /* 非申请类会话：仅成员可见 */
      if (!isMember(mt.conv, me.id)) { mt.skip = true; return; }
      peerId = mt.conv.kind === 'sys'
        ? ''
        : (mt.conv.members || []).filter(function (uid) { return String(uid) !== selfId; })[0] || '';
      cat = enums.CONV_CAT_TEXT[mt.conv.kind] || '';
    }
    mt.peer_id = peerId;
    mt.cat = cat;
    if (peerId && peerIds.indexOf(peerId) === -1) { peerIds.push(peerId); }
  });

  /* 用户与两类帖子的批量查询并行发出 */
  const userTask = batchByIds('users', peerIds);
  const goodsTask = batchByIds('idles', goodsIds);
  const wantTask = batchByIds('wants', wantIds);
  const userMap = await userTask;
  const goodsMap = await goodsTask;
  const wantMap = await wantTask;

  const sessions = [];
  metas.forEach(function (mt) {
    if (mt.skip) { return; }
    const rows = mt.rows;   // findAll 已按 create_time 升序
    const first = rows[0];
    const last = rows[rows.length - 1];
    const conv = mt.conv;
    const apply = mt.apply;
    const peer = (mt.peer_id ? (userMap[String(mt.peer_id)] || null) : null)
      || (conv && conv.kind === 'sys' ? { nickName: '柚安觅小助手', avatar: '' } : null);
    const post = mt.post_type
      ? ((mt.post_type === 'goods' ? goodsMap : wantMap)[String(mt.post_id)] || null)
      : null;

    let unread = rows.filter(function (m) {
      return !m.read_flag && m.type !== 'system' && String(m.from_user_id) !== selfId && !m.blocked;
    }).length;
    /* 「标记未读」强制展示至少 1 条未读 */
    if (conv && (conv.forced_unread || []).some(function (uid) { return String(uid) === selfId; })) {
      unread = Math.max(unread, 1);
    }

    sessions.push({
      session_id: mt.sid,
      apply_id: apply ? apply.id : '',
      apply_status: apply ? apply.status : '',
      post_type: first.post_type,
      post_id: first.post_id,
      post_title: apply ? apply.post_title : '',
      post_status: post ? post.status : '',
      post_cover_text: String(apply ? apply.post_title : (peer ? peer.nickName : '')).substr(0, 1),
      peer_id: mt.peer_id,
      peer_name: peer ? peer.nickName : '邻居',
      peer_avatar: peer ? peer.avatar : '',
      cat: mt.cat,
      pinned: !!(conv && (conv.pinned_by || []).some(function (uid) { return String(uid) === selfId; })),
      muted: !!(conv && (conv.muted_by || []).some(function (uid) { return String(uid) === selfId; })),
      last_content: last.blocked ? '[消息已被安全拦截]' : (last.type === 'image' ? '[图片]' : last.content),
      last_type: last.type,
      /* 系统通知入口：按最后一条通知的内容类型跳转对应详情，不再进入系统会话 */
      last_post_type: last.post_type || '',
      last_post_id: last.post_id || '',
      last_time: last.create_time,
      last_time_text: lib.timeAgo(last.create_time),
      unread: unread
    });
  });

  let list = sessions;
  if (q.cat && q.cat !== '全部') { list = list.filter(function (s) { return s.cat === q.cat; }); }
  if (q.unreadOnly) { list = list.filter(function (s) { return s.unread > 0; }); }
  if (q.keyword) {
    const kw = String(q.keyword).trim();
    list = list.filter(function (s) {
      return s.peer_name.indexOf(kw) > -1 || s.post_title.indexOf(kw) > -1
        || String(s.last_content || '').indexOf(kw) > -1;
    });
  }
  /* 置顶优先，其余按最近消息时间倒序 */
  list.sort(function (a, b) {
    if (!!a.pinned !== !!b.pinned) { return a.pinned ? -1 : 1; }
    return b.last_time - a.last_time;
  });
  return lib.paginate(list, q.page || 1, q.pageSize || PAGE_DEFAULT);
}

/** 会话详情：申请、对方资料、关联帖子、最近 200 条消息；conv 会话 apply 为 null */
async function getSession(ctx) {
  const sessionId = ctx.event.sessionId;
  const got = await needSession(ctx, sessionId);
  if (!got.rows.length && !got.conv) { throw lib.biz(CODE.NOT_FOUND, '会话不存在'); }

  const rows = got.rows;
  const apply = got.apply;
  const conv = got.conv;
  const first = rows[0] || {};
  const peerId = apply
    ? peerOf(apply, got.me.id)
    : (conv && conv.kind !== 'sys'
      ? (conv.members || []).filter(function (uid) { return String(uid) !== String(got.me.id); })[0] || ''
      : '');
  let peer = null;
  if (conv && conv.kind === 'sys') {
    peer = { id: 'system', nickName: '柚安觅小助手', avatar: '' };
  } else if (peerId) {
    peer = await lib.getOne('users', peerId);
  }
  /* 关联商品：优先用首条消息的 post_type/post_id；新会话（ensureConv 刚建、尚无消息）回退到会话 ref_id 查商品 */
  let post = null;
  let postType = first.post_type || '';
  if (postType === 'goods') {
    post = await lib.getOne('idles', first.post_id);
  } else if (postType === 'want') {
    post = await lib.getOne('wants', first.post_id);
  } else if (conv && conv.ref_id) {
    post = await lib.getOne('idles', conv.ref_id);
    if (post) { postType = 'goods'; }
    else { post = await lib.getOne('wants', conv.ref_id); if (post) postType = 'want'; }
  }

  return {
    session_id: sessionId,
    apply: apply,
    peer: peer ? { user_id: peer.id, nickName: peer.nickName, avatar: peer.avatar } : null,
    post: post ? {
      id: post.id,
      title: post.title,
      status: post.status,
      post_type: postType,
      status_text: enums.STATUS_TEXT[post.status] || post.status,
      /* 聊一聊置顶商品卡：卖/租/送 + 价格 + 封面图（对齐原型 chatItem） */
      type: post.type || '', type_text: post.type_text || '', price: post.price || '',
      cover_image: (post.images && post.images[0]) || ''
    } : null,
    messages: rows.slice(-MAX_LOAD)
  };
}

/** 历史消息分页：常规分页返回正序；给定 since 时只返回该时刻之后的增量 */
async function listMessages(ctx) {
  const sessionId = ctx.event.sessionId;
  const q = ctx.event.query || {};
  const got = await needSession(ctx, sessionId);

  /* 空会话返回空分页而不是 404：与 mock 一致。
     申请刚同意、首条系统消息还没写进去时，聊天页不该直接报错。 */
  if (!got.rows.length) {
    return { list: [], total: 0, page: 1, pageSize: 0, hasMore: false };
  }

  const rows = got.rows;
  const since = parseInt(q.since, 10);
  if (!isNaN(since) && since > 0) {
    const list = rows.filter(function (m) { return m.create_time >= since; });
    return { list: list, total: list.length, page: 1, pageSize: list.length, hasMore: false, since: since };
  }

  const page = q.page || 1;
  const size = q.pageSize || PAGE_DEFAULT;
  /* 倒序分页后翻回正序：IM 是「上拉加载更早消息」，页内始终按时间正序渲染 */
  const desc = rows.slice().reverse();
  const res = lib.paginate(desc, page, size);
  res.list = res.list.reverse();
  return res;
}

/**
 * 发送消息。payload: { session_id, content, type }
 *
 * 引流内容命中时不返回业务失败就结束：必须先以 blocked=1 落库取证（read_flag=1，
 * 双方都读不到），再抛 RISK_BLOCKED 把风控提示透出给用户。
 * P6：type=image 跳过文本风控与字数上限（content 为本地路径或云存储 fileID，
 * imgSecCheck 一期不接入）；空 conv 会话（ensureConv 刚建、尚无消息）允许发首条消息。
 */
async function send(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  const sessionId = payload.session_id;
  if (!sessionId) { throw lib.biz(CODE.PARAM_INVALID, '缺少会话参数'); }

  const type = SEND_TYPES.indexOf(payload.type) > -1 ? payload.type : 'text';
  const content = String(payload.content || '').trim();
  if (!content) { throw lib.biz(CODE.PARAM_INVALID, '消息内容不能为空'); }

  const rows = await messagesOf(sessionId);
  const first = rows[0] || {};
  const apply = first.apply_id ? await lib.getOne('applies', first.apply_id) : null;
  const conv = await lib.getOne('convs', sessionId);

  /* 归属与收件人推导：申请会话按双方；conv 会话按成员（sys → 'system'）；都没有即不存在 */
  let toUserId = '';
  if (apply) {
    if (!isParty(apply, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
    toUserId = peerOf(apply, me.id);
  } else if (conv) {
    if (!isMember(conv, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }
    toUserId = conv.kind === 'sys'
      ? 'system'
      : (conv.members || []).filter(function (uid) { return String(uid) !== String(me.id); })[0] || '';
  } else {
    throw lib.biz(CODE.NOT_FOUND, '会话不存在');
  }
  if (!toUserId) { throw lib.biz(CODE.STATE_INVALID, '会话缺少对方用户'); }

  const base = {
    session_id: sessionId,
    post_type: first.post_type || '',
    post_id: first.post_id || '',
    apply_id: first.apply_id || '',
    from_user_id: me.id,
    to_user_id: toUserId,
    type: type,
    content: content
  };

  /* 图片消息：跳过文本风控与字数上限，直接落库 */
  if (type === 'image') {
    const msg = await lib.add('messages', Object.assign({}, base, {
      blocked: 0,
      block_reason: '',
      read_flag: 0
    }));
    await reviveConv(conv, toUserId);
    return msg;
  }

  if (content.length > LIMITS.MESSAGE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '单条消息不超过 ' + LIMITS.MESSAGE_MAX + ' 字');
  }

  const check = risk.checkIM(content);
  if (check.blocked) {
    const names = check.hits.map(function (h) { return h.name; }).join('、');
    await lib.add('messages', Object.assign({}, base, {
      blocked: 1,
      block_reason: names,
      read_flag: 1
    }));
    await lib.audit(ctx, 'im.blocked', sessionId, { hits: names });
    throw lib.biz(CODE.RISK_BLOCKED, check.tip);
  }
  /* 本地词库通过后，再过微信内容安全（msgSecCheck v2）；命中或接口异常都拦截 */
  await lib.safeTextOrThrow(content, ctx.openid, 2);

  const msg = await lib.add('messages', Object.assign({}, base, {
    blocked: 0,
    block_reason: '',
    read_flag: 0
  }));
  await reviveConv(conv, toUserId);
  return msg;
}

/** 系统消息（仅管理员）：成交提醒、审核结果等，不计未读 */
async function pushSystem(ctx) {
  await ctx.needAdmin();
  const sessionId = ctx.event.sessionId;
  const content = String(ctx.event.content || '').trim();
  if (!sessionId) { throw lib.biz(CODE.PARAM_INVALID, '缺少会话参数'); }
  if (!content) { throw lib.biz(CODE.PARAM_INVALID, '消息内容不能为空'); }

  const row = await chatCore.pushSystem(sessionId, content, ctx.event.extra || {});
  if (!row) { throw lib.biz(CODE.SYSTEM_ERROR, '系统消息写入失败'); }
  await lib.audit(ctx, 'im.pushSystem', sessionId, { content: content });
  return row;
}

/** 全局未读数（首页 / 我的入口角标）。系统消息与已拦截消息不计入 */
async function unreadCount(ctx) {
  const me = await ctx.needUser();
  const res = await lib.coll('messages').where({
    to_user_id: me.id,
    read_flag: 0,
    type: lib._.neq('system'),
    blocked: 0
  }).count();
  return res.total || 0;
}

/** 标记会话已读：只标记对方发来的普通消息，自己的消息与系统消息不动 */
async function markRead(ctx) {
  const sessionId = ctx.event.sessionId;
  const got = await needSession(ctx, sessionId);
  if (!got.rows.length && !got.conv) { throw lib.biz(CODE.NOT_FOUND, '会话不存在'); }

  const targets = got.rows.filter(function (m) {
    return !m.read_flag && String(m.from_user_id) !== String(got.me.id) && m.type !== 'system';
  });
  for (let i = 0; i < targets.length; i++) {
    await lib.patch('messages', targets[i].id, { read_flag: 1 });
  }
  /* 进入会话即已读：清除该会话对本人的「标记未读」（P6） */
  if (got.conv) {
    const fu = toggleMember(got.conv.forced_unread, got.me.id, false);
    if (fu.changed) { await lib.patch('convs', got.conv.id, { forced_unread: fu.list }); }
  }
  return targets.length;
}

/**
 * 导出会话取证文本（含被拦截内容）。
 * 举报「诱导站外交易」时管理员需要完整上下文，因此这里不做脱敏；
 * 正因如此必须限制调用方 —— 仅会话当事方与管理员可导出。
 */
async function exportSession(ctx) {
  const sessionId = ctx.event.sessionId;
  /* 管理员也放行：举报处理与后台取证的唯一入口，但仅限本 action，
     getSession / listMessages 仍只对当事方开放，避免管理员日常浏览私聊。 */
  const got = await needSession(ctx, sessionId, true);
  if (!got.rows.length) { throw lib.biz(CODE.NOT_FOUND, '会话不存在'); }

  const rows = got.rows;
  const head = '会话 ' + sessionId + ' 聊天记录取证导出\n导出时间：'
    + lib.formatTime(Date.now(), true) + '\n共 ' + rows.length + ' 条\n----------------------------------------\n';
  const body = rows.map(function (m) {
    return lib.formatTime(m.create_time, true) + ' | ' + (m.type === 'system' ? '系统' : m.from_user_id)
      + (m.blocked ? '【已拦截:' + m.block_reason + '】' : '') + '：' + m.content;
  }).join('\n');

  await lib.audit(ctx, 'im.export', sessionId, { count: rows.length });
  return head + body;
}

/* ================= P6 非申请类会话与会话级操作 ================= */

/**
 * 幂等建非申请类会话（swap 私聊 / greet 打招呼 / dazi 咨询 / sys 系统通知）。
 * 会话 id 确定性生成，重复调用返回 created=false；建会话不自动发消息，
 * 聊天页空态由「还没有消息，先和邻居打个招呼吧」兜底。
 * 与 mock 的差异：发起人从 OPENID 取（me.id），payload.from_user_id 丢弃；
 * needWritable —— 封禁用户连会话都不允许发起（dev-plan-v2 §2.3）。
 */
async function ensureConv(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};
  const kind = String(payload.kind || '');
  if (enums.CONV_KINDS.indexOf(kind) < 0) { throw lib.biz(CODE.PARAM_INVALID, '会话类型不合法'); }

  let peerId = '';
  if (kind !== 'sys') {
    peerId = String(payload.peer_id || '');
    if (!peerId) { throw lib.biz(CODE.PARAM_INVALID, '缺少对方用户'); }
    if (peerId === String(me.id)) { throw lib.biz(CODE.PARAM_INVALID, '不能和自己建立会话'); }
    const peer = await lib.getOne('users', peerId);
    if (!peer) { throw lib.biz(CODE.NOT_FOUND, '对方用户不存在'); }
  }

  const refId = String(payload.ref_id || '');
  const sid = convOf(kind, me.id, peerId, refId);
  const existed = await lib.getOne('convs', sid);
  if (existed) { return { session_id: sid, created: false, conv: existed }; }

  const conv = await lib.add('convs', {
    kind: kind,
    members: kind === 'sys' ? [me.id] : [me.id, peerId],
    ref_id: String(payload.ref_id || ''),
    pinned_by: [], muted_by: [], deleted_by: [], forced_unread: []
  }, { id: sid });
  await lib.audit(ctx, 'im.ensureConv', sid, { kind: kind, peer_id: peerId });
  return { session_id: sid, created: true, conv: conv };
}

/** 置顶/免打扰通用实现：申请会话首次操作时懒创建 conv 行；云侧补成员校验（mock 刻意不校验） */
async function toggleConvState(ctx, field, sessionId) {
  const me = await ctx.needUser();
  if (!sessionId) { throw lib.biz(CODE.PARAM_INVALID, '缺少会话参数'); }
  const rows = await messagesOf(sessionId);
  const conv = await stateConv(sessionId, rows);
  if (!conv) { throw lib.biz(CODE.NOT_FOUND, '会话不存在'); }
  if (!isMember(conv, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }

  const had = (conv[field] || []).some(function (x) { return String(x) === String(me.id); });
  const t = toggleMember(conv[field], me.id, !had);
  const patch = {};
  patch[field] = t.list;
  await lib.patch('convs', conv.id, patch);
  return { session_id: sessionId, field: field, on: !had };
}

/** 置顶/取消置顶（按用户维度 toggle） */
async function togglePin(ctx) { return toggleConvState(ctx, 'pinned_by', ctx.event.sessionId); }

/** 免打扰开关（按用户维度 toggle） */
async function toggleMute(ctx) { return toggleConvState(ctx, 'muted_by', ctx.event.sessionId); }

/**
 * 删除会话：加入 deleted_by 列表隐藏，对方发来的未读消息一并置已读（角标不再计入）；
 * 对方再发新消息时由 send 的 reviveConv 自动恢复（标准 IM 行为）。
 */
async function removeSession(ctx) {
  const me = await ctx.needUser();
  const sessionId = ctx.event.sessionId;
  if (!sessionId) { throw lib.biz(CODE.PARAM_INVALID, '缺少会话参数'); }
  const rows = await messagesOf(sessionId);
  const conv = await stateConv(sessionId, rows);
  if (!conv) { throw lib.biz(CODE.NOT_FOUND, '会话不存在'); }
  if (!isMember(conv, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }

  const t = toggleMember(conv.deleted_by, me.id, true);
  const patch = { deleted_by: t.list };
  /* 清掉强制未读，避免恢复时残留「标记未读」 */
  const fu = toggleMember(conv.forced_unread, me.id, false);
  if (fu.changed) { patch.forced_unread = fu.list; }
  await lib.patch('convs', conv.id, patch);

  /* 会话内对方发来的未读消息全部置已读 */
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (!m.read_flag && String(m.from_user_id) !== String(me.id) && m.type !== 'system') {
      await lib.patch('messages', m.id, { read_flag: 1 });
      n++;
    }
  }
  return { session_id: sessionId, removed: true };
}

/** 标记未读：forced_unread 加入本人，列表展示至少 1 条未读（模拟微信列表语义） */
async function markUnread(ctx) {
  const me = await ctx.needUser();
  const sessionId = ctx.event.sessionId;
  if (!sessionId) { throw lib.biz(CODE.PARAM_INVALID, '缺少会话参数'); }
  const rows = await messagesOf(sessionId);
  const conv = await stateConv(sessionId, rows);
  if (!conv) { throw lib.biz(CODE.NOT_FOUND, '会话不存在'); }
  if (!isMember(conv, me.id)) { throw lib.biz(CODE.NO_PERMISSION); }

  const t = toggleMember(conv.forced_unread, me.id, true);
  await lib.patch('convs', conv.id, { forced_unread: t.list });
  return { session_id: sessionId, unread: 1 };
}

/** 全部标记已读：本人为收件人的未读消息批量置 1，并清空所有会话的强制未读 */
async function markAllRead(ctx) {
  const me = await ctx.needUser();
  const rows = await lib.findAll('messages', {
    to_user_id: me.id,
    read_flag: 0,
    type: lib._.neq('system'),
    blocked: 0
  });
  for (let i = 0; i < rows.length; i++) {
    await lib.patch('messages', rows[i].id, { read_flag: 1 });
  }

  const convs = await lib.findAll('convs', {});
  let cleared = 0;
  for (let i = 0; i < convs.length; i++) {
    const c = convs[i];
    if ((c.forced_unread || []).some(function (x) { return String(x) === String(me.id); })) {
      const t = toggleMember(c.forced_unread, me.id, false);
      await lib.patch('convs', c.id, { forced_unread: t.list });
      cleared++;
    }
  }
  return { read: rows.length, cleared: cleared };
}

module.exports = lib.mount({
  'chat.ensureSession': ensureSession,
  'chat.listSessions': listSessions,
  'chat.getSession': getSession,
  'chat.listMessages': listMessages,
  'chat.send': send,
  'chat.pushSystem': pushSystem,
  'chat.unreadCount': unreadCount,
  'chat.markRead': markRead,
  'chat.exportSession': exportSession,
  'chat.ensureConv': ensureConv,
  'chat.togglePin': togglePin,
  'chat.toggleMute': toggleMute,
  'chat.removeSession': removeSession,
  'chat.markUnread': markUnread,
  'chat.markAllRead': markAllRead
});
