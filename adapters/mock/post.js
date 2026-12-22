/**
 * Mock 帖子数据源（闲置帖 + 求物帖共用）
 * 对应表：module_exchange_goods / module_exchange_want
 *
 * 两表字段高度同构，差异仅在：
 *   - 闲置帖有 type(condition/price/exchange_for)，公开状态为 open/applying/negotiating
 *   - 求物帖有 want_type(offer_desc/max_price)，公开状态为 valid/negotiating
 * 因此用 kind 参数复用同一套查询与状态机逻辑，避免重复实现导致的行为漂移。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const store = require('../../core/store');
const risk = require('../../core/risk');
const location = require('../../core/location');
const COMM = require('../../mock-data/communities');
const userMock = require('./user');
const rules = require('./rules');

const T = db.TABLE;

/* 距离过滤启用阈值：闲置/求物总量超过 20 条后只展示当前小区直径 3km 内（与 cloud posts.js 同值） */
const NEAR_LIMIT = 20;
/* 直径 3km = 半径 1.5km（与 cloud posts.js NEAR_RADIUS_KM 同值） */
const NEAR_RADIUS_KM = 1.5;

/* 评论字数上限（与 cloud 侧 posts.js / feed.js 同值；config.LIMITS 暂无评论项） */
const COMMENT_MAX = 200;

const KIND = {
  goods: {
    table: T.GOODS,
    prefix: 'G',
    label: '闲置帖',
    /** 公开列表可见状态 */
    visible: [config.GOODS_STATUS.OPEN, config.GOODS_STATUS.APPLYING, config.GOODS_STATUS.NEGOTIATING],
    /** 初审通过后的上架状态 */
    openStatus: config.GOODS_STATUS.OPEN,
    validStatus: config.GOODS_STATUS.OPEN,
    searchFields: ['title', 'description', 'category', 'exchange_for', 'condition', 'pickup_addr', 'rent_req']
  },
  want: {
    table: T.WANT,
    prefix: 'W',
    label: '求物帖',
    visible: [config.WANT_STATUS.VALID, config.WANT_STATUS.NEGOTIATING],
    openStatus: config.WANT_STATUS.VALID,
    validStatus: config.WANT_STATUS.VALID,
    searchFields: ['title', 'description', 'category', 'offer_desc']
  }
};

function meta(kind) {
  return KIND[kind] || KIND.goods;
}

function tableOf(kind) {
  return meta(kind).table;
}

/* ---------------- 查询 ---------------- */

/**
 * 公开列表：关键词 + 分类 + 类型 + 半径 + 排序 + 分页
 * query: { viewer, keyword, category, type, want_type, radius, sort, page, pageSize,
 *          community_id, longitude, latitude, status }
 */
function list(kind, query) {
  const m = meta(kind);
  const q = query || {};
  const statuses = q.status ? [].concat(q.status) : m.visible;

  let rows = db.filter(tableOf(kind), function (p) {
    if (statuses.indexOf(p.status) === -1) return false;
    if (p.pause_flag) return false;                    // 暂停接受申请的帖子不在公开列表曝光
    if (q.category && [].concat(q.category).indexOf(p.category) === -1) return false;
    if (q.type && p.type !== q.type) return false;
    if (q.want_type && p.want_type !== q.want_type) return false;
    /* 不再按 community_id 过滤：产品口径为全站 3 公里曝光，不做小区隔离 */
    if (q.user_id && String(p.user_id) !== String(q.user_id)) return false;
    if (q.keyword) {
      const kw = String(q.keyword).trim().toLowerCase();
      const hit = m.searchFields.some(function (f) {
        return String(p[f] || '').toLowerCase().indexOf(kw) > -1;
      });
      if (!hit) return false;
    }
    return true;
  });

  // 条件式距离过滤（V4，与 cloud posts.js 逐行同口径）：阈值基数 = 当前小区自己的
  // 帖子数（community_id 匹配），不是全站池——切到内容少的小区全量展示，避免整页空白；
  // 超过 20 条后只展示以所选小区为圆心、直径 3km（半径 1.5km）内的内容。
  // 圆心（与 cloud posts.js 同口径）：小区坐标优先（query.community_id → 当前用户小区），
  // 实时定位仅在小区缺坐标时兜底；不豁免发布者本人，严格按阈值切换，每次刷新实时判定。
  const viewer = (q.viewer && (q.viewer.user_id || q.viewer.id)) ? q.viewer : null;
  const cid = String(q.community_id || (viewer && viewer.community_id) || '');
  const cc = cid ? COMM.LIST.filter(function (x) { return String(x.id) === cid; })[0] : null;
  let center = null;
  if (cc && location.isValidCoords(cc.lng, cc.lat)) {
    center = { lng: cc.lng, lat: cc.lat, cid: cid };
  } else if (location.isValidCoords(q.longitude, q.latitude)) {
    center = { lng: Number(q.longitude), lat: Number(q.latitude), cid: cid };
  }
  let nearOnly = 0;
  if (center) {
    const inComm = rows.filter(function (p) {
      return String(p.community_id || '') === center.cid;
    }).length;
    if (inComm > NEAR_LIMIT) {
      rows = rows.filter(function (p) {
        if (!location.isValidCoords(p.longitude, p.latitude)) {
          p._distance = -1;
          return true;
        }
        const d = location.haversine(center.lng, center.lat, p.longitude, p.latitude);
        p._distance = d;
        return d >= 0 && d <= NEAR_RADIUS_KM;
      });
      nearOnly = 1;
    } else {
      rows.forEach(function (p) {
        p._distance = (center && location.isValidCoords(p.longitude, p.latitude))
          ? location.haversine(center.lng, center.lat, p.longitude, p.latitude) : -1;
      });
    }
  } else {
    rows.forEach(function (p) { p._distance = -1; });
  }

  rows.sort(sorter(q.sort, q.longitude, q.latitude));

  const page = q.page || 1;
  const pageSize = q.pageSize || config.LIMITS.PAGE_SIZE;
  const res = db.paginate(rows, page, pageSize);
  res.near_only = nearOnly;   // 1=总量已超阈值，仅展示小区直径 3km 内内容
  db.hydrateAuthors(res.list);
  res.list = res.list.map(function (p) { return decorate(p, q.viewer); });
  return r.ok(res);
}

/** price_asc 用：无价 / 非法价排末尾（置换帖无 price，出售帖才有） */
function priceOf(p) {
  const n = Number(p.price);
  return isFinite(n) ? n : Infinity;
}

function sorter(sort, lng, lat) {
  if (sort === 'time_asc') return function (a, b) { return a.create_time - b.create_time; };
  if (sort === 'price_asc') return function (a, b) { return priceOf(a) - priceOf(b); };
  if (sort === 'distance_asc' && location.isValidCoords(lng, lat)) {
    return function (a, b) {
      const da = a._distance >= 0 ? a._distance
        : (location.isValidCoords(a.longitude, a.latitude) ? location.haversine(lng, lat, a.longitude, a.latitude) : Infinity);
      const db2 = b._distance >= 0 ? b._distance
        : (location.isValidCoords(b.longitude, b.latitude) ? location.haversine(lng, lat, b.longitude, b.latitude) : Infinity);
      return da - db2;
    };
  }
  /* 默认时间倒序：置顶帖优先（管理台 setTop 写 is_top），其余按发布时间 */
  return function (a, b) {
    const ta = a.is_top ? 1 : 0;
    const tb = b.is_top ? 1 : 0;
    if (ta !== tb) return tb - ta;
    return b.create_time - a.create_time;
  };
}

/** 列表卡片展示所需的派生字段 */
function decorate(p, viewer) {
  const o = Object.assign({}, p);
  o.post_type = p.title && p.want_type !== undefined && p.type === undefined ? 'want' : (p.type !== undefined ? 'goods' : 'want');
  o.status_text = config.STATUS_TEXT[p.status] || p.status;
  o.status_tag = config.STATUS_TAG[p.status] || 'tag';
  o.type_text = p.type ? config.GOODS_TYPE_TEXT[p.type] : config.WANT_TYPE_TEXT[p.want_type];
  o.time_text = util.timeAgo(p.create_time);
  o.distance_text = p._distance >= 0 ? location.distanceText(p._distance) : '';
  o.is_owner = !!(viewer && viewer.user_id && String(viewer.user_id) === String(p.user_id));
  o.cover_text = String(p.title || '').substr(0, 1);
  return o;
}

/* 第三参 rawIds 仅云模式有意义（mock 无签名链接，本就返回原始地址），占位对齐 cloud 契约 */
function detail(kind, id, viewerId) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND, meta(kind).label + '不存在或已下架');
  db.update(tableOf(kind), id, { view_count: (p.view_count || 0) + 1 });
  const row = Object.assign({}, p, { view_count: (p.view_count || 0) + 1 });
  row._distance = -1;
  db.hydrateAuthors([row]);
  return r.ok(decorate(row, { user_id: viewerId }));
}

/** 我的发布：含全部状态 */
function listMine(kind, userId, query) {
  const q = query || {};
  let rows = db.filter(tableOf(kind), function (p) { return String(p.user_id) === String(userId); });
  if (q.status) {
    const arr = [].concat(q.status);
    rows = rows.filter(function (p) { return arr.indexOf(p.status) > -1; });
  }
  if (q.keyword) {
    const kw = String(q.keyword).trim().toLowerCase();
    rows = rows.filter(function (p) { return String(p.title || '').toLowerCase().indexOf(kw) > -1; });
  }
  rows.sort(sorter(q.sort || 'time_desc'));
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (p) {
    const o = decorate(p, { user_id: userId });
    o.audit_text = config.AUDIT_STATUS_TEXT[p.audit_status] || '';
    return o;
  });
  return r.ok(res);
}

/** 待人工复核队列（管理端） */
function listPendingAudit(kind, query) {
  const q = query || {};
  let rows = db.filter(tableOf(kind), function (p) {
    return p.audit_status === config.AUDIT_STATUS.PENDING || p.status === 'pending_audit';
  });
  if (q.category) rows = rows.filter(function (p) { return p.category === q.category; });
  rows.sort(function (a, b) { return a.create_time - b.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (p) { return decorate(p, null); });
  return r.ok(res);
}

/** 申请置换时可选的「我的帖子」列表（仅上架中） */
function listSelectableForApply(kind, userId) {
  const m = meta(kind);
  const rows = db.filter(tableOf(kind), function (p) {
    return String(p.user_id) === String(userId)
      && m.visible.indexOf(p.status) > -1
      && !p.pause_flag;
  }).sort(function (a, b) { return b.create_time - a.create_time; });
  return r.ok(rows.map(function (p) { return decorate(p, { user_id: userId }); }));
}

/** 今日发布条数（闲置 + 求物 合并计数，需求 4.2 频次限制） */
function dailyCount(userId) {
  const start = util.startOfToday();
  const n = db.count(T.GOODS, function (p) {
    return String(p.user_id) === String(userId) && p.create_time >= start;
  }) + db.count(T.WANT, function (p) {
    return String(p.user_id) === String(userId) && p.create_time >= start;
  });
  return r.ok(n);
}

/* ---------------- 写入 ---------------- */

function create(kind, data) {
  const m = meta(kind);
  const now = Date.now();
  /* 机审结论决定落库态：命中违禁 → rejected 落库留档（不进人工队列，
     service 层已当场拦成 AUDIT_REJECT）；机审通过 → 直接上架 m.openStatus。 */
  let auditStatus;
  let status;
  if (data.audit_status === config.AUDIT_STATUS.MACHINE_REJECT) {
    auditStatus = config.AUDIT_STATUS.MACHINE_REJECT;
    status = 'rejected';
  } else {
    auditStatus = config.AUDIT_STATUS.PASS;
    status = m.openStatus;
  }

  /* 发布奖励：置换 publish_swap +1 / 求物 publish_want +1（每日各 5 次）；
     机审命中落 rejected 留档的帖子不奖励。ref_id 与 postId 绑定，重试不重复记账。 */
  const postId = util.genId(m.prefix);

  const row = {
    user_id: data.user_id,
    nickName: data.nickName || '',
    avatar: data.avatar || '',
    title: data.title,
    category: data.category || '其他',
    description: data.description || '',
    images: data.images || [],
    longitude: data.longitude,
    latitude: data.latitude,
    expose_radius: util.clamp(parseInt(data.expose_radius, 10) || 1, 1, config.LIMITS.DEFAULT_MAX_RADIUS),
    community_id: data.community_id || config.COMMUNITY.DEFAULT_ID,
    status: status,
    audit_status: auditStatus,
    audit_remark: data.audit_remark || '',
    reject_reason: data.reject_reason || '',
    pause_flag: 0,
    apply_count: 0,
    view_count: 0,
    favorite_count: 0,
    deal_time: 0,
    create_time: now,
    update_time: now
  };
  if (kind === 'goods') {
    row.type = data.type || config.GOODS_TYPE.EXCHANGE;
    row.condition = data.condition || '';
    row.exchange_for = data.exchange_for || '';
    row.price = (row.type === config.GOODS_TYPE.SALE || row.type === config.GOODS_TYPE.RENT)
      ? (parseFloat(data.price) || 0)
      : 0;
    row.price_unit = row.type === config.GOODS_TYPE.RENT ? (data.price_unit || '') : '';
    row.rent_req = row.type === config.GOODS_TYPE.RENT ? (data.rent_req || '') : '';
    row.pickup_addr = row.type === config.GOODS_TYPE.GIVE ? (data.pickup_addr || '') : '';
    row.neg = row.type === config.GOODS_TYPE.SALE ? (data.neg || '') : '';
    /* 品牌 / 型号 / 原价为独立字段，详情页分标签渲染 */
    row.brand = data.brand || '';
    row.model = data.model || '';
    row.orig_price = parseFloat(data.orig_price) || 0;
    row.defect = data.defect || data.note || '';
  } else {
    row.want_type = data.want_type || config.WANT_TYPE.EXCHANGE;
    row.offer_desc = data.offer_desc || '';
    row.max_price = row.want_type === config.WANT_TYPE.PURCHASE ? (parseFloat(data.max_price) || 0) : 0;
  }
  row.id = postId;
  const created = decorate(db.insert(tableOf(kind), row, m.prefix), { user_id: data.user_id });
  /* 发布奖励：机审通过才发，规则引擎负责每日上限与幂等 */
  let reward = { rewarded: false, coin: 0 };
  if (auditStatus !== config.AUDIT_STATUS.MACHINE_REJECT) {
    const ruleKey = kind === 'goods' ? 'publish_swap' : 'publish_want';
    const g = rules.grant(data.user_id, ruleKey, 'RW_' + postId);
    const got = g && g.granted ? (Number(g.delta) || 0) : 0;
    reward = { rewarded: got > 0, coin: got };
  }
  return r.ok(Object.assign(created, reward));
}

function update(kind, id, patch, operatorId) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  if (operatorId && String(p.user_id) !== String(operatorId)) return r.fail(r.CODE.NO_PERMISSION);
  const clean = Object.assign({}, patch);
  ['id', 'user_id', 'create_time', 'view_count', 'apply_count', 'favorite_count'].forEach(function (k) { delete clean[k]; });
  if (clean.expose_radius !== undefined) {
    clean.expose_radius = util.clamp(parseInt(clean.expose_radius, 10) || 1, 1, config.LIMITS.DEFAULT_MAX_RADIUS);
  }
  return r.ok(db.update(tableOf(kind), id, clean));
}

/** 审核：pass / manual_reject，机器初审结果由 create 时写入 */
function audit(kind, id, payload) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  const m = meta(kind);
  const pass = payload.audit_status === config.AUDIT_STATUS.PASS;
  const patch = {
    audit_status: payload.audit_status,
    audit_remark: payload.audit_remark || '',
    auditor_id: payload.auditor_id || '',
    audit_time: Date.now()
  };
  if (pass) {
    if (['pending_audit', 'rejected'].indexOf(p.status) === -1) {
      return r.fail(r.CODE.STATE_INVALID, '该帖子当前状态无需审核');
    }
    patch.status = m.openStatus;
    patch.reject_reason = '';
  } else {
    patch.status = 'rejected';
    patch.reject_reason = payload.reject_reason || payload.audit_remark || '内容不符合社区规范';
  }
  return r.ok(db.update(tableOf(kind), id, patch));
}

/** 状态流转（含下架 / 重新上架 / 转入协商中 / 完成） */
function setStatus(kind, id, status, operatorId) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  const allStatus = kind === 'goods' ? config.GOODS_STATUS : config.WANT_STATUS;
  const values = Object.keys(allStatus).map(function (k) { return allStatus[k]; });
  if (values.indexOf(status) === -1) return r.fail(r.CODE.PARAM_INVALID, '非法状态值');
  const patch = { status: status };
  if (status === 'done') patch.deal_time = Date.now();
  return r.ok(db.update(tableOf(kind), id, patch));
}

/** 下架（需求 4.4 用户主动下架；管理台强制下架走同一 action） */
function offline(kind, id, operatorId, reason) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  if (operatorId && String(p.user_id) !== String(operatorId)) {
    /* 与云侧 needOwner 同义：非本人须是管理员（P7 管理台强制下架链路） */
    const op = db.find(T.USER, operatorId);
    const isAdminOp = !!op && ['super_admin', 'property_admin'].indexOf(op.role) > -1;
    if (!isAdminOp) return r.fail(r.CODE.NO_PERMISSION);
  }
  if (['done', 'offline', 'rejected'].indexOf(p.status) > -1) {
    return r.fail(r.CODE.STATE_INVALID, '当前状态无需下架');
  }
  return r.ok(db.update(tableOf(kind), id, { status: 'offline', offline_reason: reason || '用户主动下架' }));
}

/** 重新上架（仅 offline 可恢复） */
function republish(kind, id, operatorId) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  if (operatorId && String(p.user_id) !== String(operatorId)) return r.fail(r.CODE.NO_PERMISSION);
  if (p.status !== 'offline') return r.fail(r.CODE.STATE_INVALID, '仅已下架的帖子可重新上架');
  return r.ok(db.update(tableOf(kind), id, {
    status: meta(kind).openStatus,
    offline_reason: '',
    create_time: Date.now()   // 重新上架按新发布时间参与排序与曝光
  }));
}

/** 暂停 / 恢复接受申请 */
function setPause(kind, id, flag, operatorId) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  if (operatorId && String(p.user_id) !== String(operatorId)) return r.fail(r.CODE.NO_PERMISSION);
  return r.ok(db.update(tableOf(kind), id, { pause_flag: flag ? 1 : 0 }));
}

/** 置顶 / 取消置顶（管理台，P7）：仅上架中的帖子可置顶，取消时清零 top_time */
function setTop(kind, id, flag) {
  const p = db.find(tableOf(kind), id);
  if (!p) return r.fail(r.CODE.NOT_FOUND);
  if (flag && ['done', 'offline', 'rejected'].indexOf(p.status) > -1) {
    return r.fail(r.CODE.STATE_INVALID, '仅上架中的帖子可置顶');
  }
  return r.ok(db.update(tableOf(kind), id, {
    is_top: flag ? 1 : 0,
    top_time: flag ? Date.now() : 0
  }));
}

function raw(kind, id) {
  return db.find(tableOf(kind), id);
}

function rawUpdate(kind, id, patch) {
  return db.update(tableOf(kind), id, patch);
}

function incApplyCount(kind, id, delta) {
  const p = db.find(tableOf(kind), id);
  if (!p) return;
  db.update(tableOf(kind), id, { apply_count: Math.max(0, (p.apply_count || 0) + (delta || 1)) });
}

function remove(kind, id) {
  db.remove(tableOf(kind), id);
  return r.ok(true);
}

/* ---------------- 评论 ---------------- */

/** 当前登录用户（mock 无服务端身份，「当前登录者」取 store 当前用户） */
function meUser() {
  const id = store.getUserId();
  return id ? db.find(T.USER, id) : null;
}

/** 写操作前置校验，与 cloud ctx.needWritable 同义：仅封禁拦截 */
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

/**
 * 评论通知（mock 侧）：与 cloud 同规则，评论提醒统一汇入帖主的「系统通知」会话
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
 * 发表评论（闲置 / 求物同一套）。参数：postId, content, replyTo。
 * replyTo 非空时挂到该评论的 replies 下（不新增一级评论），并提醒被回复的人；
 * 内容内嵌在帖子行的 comments 数组，comment_count 同步自增（含回复）。
 */
function comment(kind, postId, content, replyTo) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const text = String(content || '').trim();
    if (!text) return r.fail(r.CODE.PARAM_INVALID, '请填写评论内容');
    if (text.length > COMMENT_MAX) {
      return r.fail(r.CODE.PARAM_INVALID, '评论不超过 ' + COMMENT_MAX + ' 字');
    }

    const row = db.find(tableOf(kind), postId);
    if (!row) return r.fail(r.CODE.NOT_FOUND, meta(kind).label + '不存在或已下架');

    const check = risk.checkPublish({ content: text });
    if (!check.pass) return r.fail(r.CODE.RISK_BLOCKED, risk.forbiddenTip());

    const comments = [].concat(row.comments || []);
    const count = (row.comment_count || 0) + 1;
    const base = {
      peerId: me.id,
      peerName: me.nickName || '',
      postType: kind,
      postId: postId,
      postTitle: row.title || ''
    };
    const replyToId = String(replyTo || '').trim();

    /* 回复：写入父评论的 replies，不再产生一条并列的一级评论 */
    if (replyToId) {
      const parent = comments.filter(function (c) { return String(c.id) === replyToId; })[0];
      if (!parent) return r.fail(r.CODE.NOT_FOUND, '被回复的评论已删除');
      parent.replies = [].concat(parent.replies || []);
      parent.replies.push({
        id: util.genId(kind === 'goods' ? 'GRPL' : 'WRPL'),
        user_id: me.id,
        nickName: me.nickName || '邻居',
        content: text,
        create_time: Date.now()
      });
      db.update(tableOf(kind), postId, { comments: comments, comment_count: count });
      /* 被回复的评论作者收提醒；帖主若既非回复者也不是被回复者，同样收到提醒 */
      if (String(parent.user_id) !== String(me.id)) {
        notifyCommentOwner(Object.assign({ ownerId: parent.user_id, tip: '回复了你的评论', summary: text }, base));
      }
      if (String(row.user_id) !== String(me.id) && String(row.user_id) !== String(parent.user_id)) {
        notifyCommentOwner(Object.assign({ ownerId: row.user_id, tip: '评论了你的' + meta(kind).label, summary: text }, base));
      }
      return r.ok({ id: replyToId, reply: parent.replies, comment_count: count });
    }

    const item = {
      id: util.genId(kind === 'goods' ? 'GCMT' : 'WCMT'),
      user_id: me.id,
      nickName: me.nickName || '',
      avatar: me.avatar || '',
      content: text,
      create_time: Date.now()
    };
    comments.push(item);
    db.update(tableOf(kind), postId, {
      comments: comments,
      comment_count: count
    });
    if (String(row.user_id) !== String(me.id)) {
      notifyCommentOwner(Object.assign({ ownerId: row.user_id, tip: '评论了你的' + meta(kind).label, summary: text }, base));
    } else {
      /* 帖主在评论区回复：逐一提醒该帖历史评论者（去重、排除本人），买家可收到卖家回复 */
      const seen = {};
      comments.forEach(function (c) {
        const uid = String(c.user_id || '');
        if (!uid || uid === String(me.id) || seen[uid]) return;
        seen[uid] = true;
        notifyCommentOwner(Object.assign({ ownerId: uid, tip: '回复了你的评论', summary: text }, base));
      });
    }
    return r.ok(item);
  });
}

/**
 * 删除评论：仅评论作者本人或帖主可删；从 comments 数组移除并把 comment_count 减 1（不小于 0）。
 * 参数：postId, commentId。
 */
function deleteComment(kind, postId, commentId) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const row = db.find(tableOf(kind), postId);
    if (!row) return r.fail(r.CODE.NOT_FOUND, meta(kind).label + '不存在或已下架');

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
    db.update(tableOf(kind), postId, {
      comments: comments,
      comment_count: Math.max(0, (row.comment_count || 0) - 1)
    });
    return r.ok({ id: commentId });
  });
}

/**
 * 删除回复：回复作者本人或帖主可删；从父评论 replies 移除并把 comment_count 减 1。
 * 参数：postId, commentId, replyId。
 */
function deleteReply(kind, postId, commentId, replyId) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const row = db.find(tableOf(kind), postId);
    if (!row) return r.fail(r.CODE.NOT_FOUND, meta(kind).label + '不存在或已下架');

    const comments = [].concat(row.comments || []);
    const parent = comments.filter(function (c) { return String(c.id) === String(commentId); })[0];
    if (!parent) return r.fail(r.CODE.NOT_FOUND, '父评论不存在或已删除');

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
    db.update(tableOf(kind), postId, { comments: comments, comment_count: count });
    return r.ok({ id: postId, comment_id: commentId, reply_id: replyId, comment_count: count });
  });
}

module.exports = {
  KIND: KIND,
  meta: meta,
  tableOf: tableOf,
  decorate: decorate,
  list: list,
  detail: detail,
  listMine: listMine,
  listPendingAudit: listPendingAudit,
  listSelectableForApply: listSelectableForApply,
  dailyCount: dailyCount,
  create: create,
  update: update,
  audit: audit,
  setStatus: setStatus,
  offline: offline,
  republish: republish,
  setPause: setPause,
  setTop: setTop,
  raw: raw,
  rawUpdate: rawUpdate,
  incApplyCount: incApplyCount,
  remove: remove,
  comment: comment,
  deleteComment: deleteComment,
  deleteReply: deleteReply
};
