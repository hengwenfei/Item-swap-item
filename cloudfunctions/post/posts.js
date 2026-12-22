/**
 * 帖子（闲置 / 求物）handler
 *
 * 对外 20 个 action：goods.* 10 + want.* 10。
 *   list['query'] · detail['id','viewerId'] · listMine['userId','query']
 *   listSelectableForApply['userId'] · dailyCount['userId'] · create['data']
 *   update['id','patch','operatorId'] · setStatus['id','status','operatorId']
 *   republish['id','operatorId'] · setPause['id','flag','operatorId']
 *
 * goods 与 want 的业务逻辑完全相同、只差「操作哪个集合 + 用哪套状态枚举」，
 * 所以十个函数各挂两个 action 键（见文件末尾 mount），kind 从 event.kind 判定。
 * 客户端 adapters/cloud/index.js 的 buildGroup('goods', POST_ROUTES, { kind: 'goods' })
 * 保证该字段一定在；再从 action 前缀兜底一次，是为了让云开发控制台手工调试也能跑通。
 *
 * ── 与 adapters/mock/post.js 的刻意差异 ──
 *
 * 1. audit_status / status 由服务端机审推导，不接受客户端声明。
 *    mock 的 create 直接采信 data.audit_status；云函数改为在服务端再跑一遍同源代码
 *    （_shared/risk.js，词库与客户端 core/risk.js 同源）—— 伪造 audit_status='pass'
 *    跳不过审核，改包删掉客户端那道机审也照样拦得住违禁内容。
 *    合法客户端零感知：两边词库一致，结论必然相同。机审通过 → PASS + openStatus
 *    直接上线；人工复核结论 PASS / MANUAL_REJECT 由 review 云函数写入。
 *    ⚠️ 这是 mock↔cloud 的已知差异，c3-7 的比对脚本需把 audit_status 列入白名单。
 *
 * 2. 每日发布频次在服务端强制。
 *    mock 把这道限制完全交给客户端 publish() 先调 dailyCount 再决定，云函数必须自己拦，
 *    否则改包就能无限发。阈值取 configs.max_daily_publish，与客户端 configService 同源。
 *
 * 3. 「我是谁」一律取自 OPENID，event.userId / viewerId / operatorId 只表示「查谁」。
 *    listMine / listSelectableForApply / dailyCount 允许管理员代查他人，其余写操作
 *    走 ctx.needOwner()（本人或管理员）。mock 的 update / republish / setPause 是
 *    `if (operatorId && ...)` —— 不传 operatorId 即绕过校验，云端补成强制。
 *
 * 4. 列表的 viewer 语境改从 OPENID 取。
 *    mock 的 q.viewer 是客户端塞进来的整个 user 对象，decorate 只用它的 user_id 算
 *    is_owner；云端传 { user_id: me.id }，未登录传 null（is_owner 恒为 false，与
 *    mock 未登录时 viewer='' 的结果一致）。
 *
 * 5. 浏览数用原子自增 lib.inc，不做 clamp。
 *    mock 是「读 → +1 → 写回」，并发下会丢计数；view_count 只增不减，无需下限保护。
 */
const lib = require('./lib');
const postView = require('./postView');
const enums = require('./enums');
const risk = require('./risk');
const feed = require('./feed');

const CODE = lib.CODE;

/* 评论字数上限（与 feed.js 同值；ENUMS.LIMITS 暂无评论项） */
const COMMENT_MAX = 200;

/** id 前缀。postView.KIND 刻意不含它——云端主键由 lib.genId 生成，属云函数侧约定 */
const PREFIX = { goods: 'G', want: 'W' };

/** 图片上限随类型不同（闲置 9 张 / 求物 6 张），与客户端 validate() 同源 */
const IMAGE_MAX = { goods: enums.LIMITS.MAX_GOODS_IMAGES, want: enums.LIMITS.MAX_WANT_IMAGES };

/** 类型字段名与合法值。写错会串到另一套枚举，故显式列出而非从 KIND 推 */
const TYPE_FIELD = { goods: 'type', want: 'want_type' };
const TYPE_VALUES = {
  goods: [enums.GOODS_TYPE.EXCHANGE, enums.GOODS_TYPE.SALE,
    enums.GOODS_TYPE.RENT, enums.GOODS_TYPE.GIVE],
  want: [enums.WANT_TYPE.EXCHANGE, enums.WANT_TYPE.PURCHASE]
};

/**
 * update 的禁改字段。前六项与 mock 一致，其余是云端补的：
 * 审核结论、成交时间、下架原因、暂停标记都必须由服务端或专用 action 写，
 * 否则一次 update 就能伪造「已审核通过 + 已成交 + 未被下架」。
 */
const PATCH_STRIP = [
  'id', 'user_id', 'create_time', 'view_count', 'apply_count', 'favorite_count',
  'deal_time', 'audit_remark', 'auditor_id', 'audit_time', 'pause_flag', 'offline_reason'
];

/* ==================== 局部 helper ==================== */

function kindOf(ctx) {
  const kind = ctx.event.kind || String(ctx.event.action || '').split('.')[0];
  postView.meta(kind);   // 非法 kind 抛 PARAM_INVALID，绝不回落 goods（会串库）
  return kind;
}

function statusEnum(kind) {
  return kind === 'goods' ? enums.GOODS_STATUS : enums.WANT_STATUS;
}

async function needPost(kind, id) {
  const row = await lib.getOne(postView.collKeyOf(kind), id);
  if (!row) {
    /* 详情 404 取证：把客户端实际请求的 id 留在云函数日志里，
       与数据库 _id 比对即可分辨「数据被删」与「id 串环境（mock/旧环境残留）」。 */
    console.error('[post] 详情未命中', postView.collKeyOf(kind), JSON.stringify(id));
    throw lib.biz(CODE.NOT_FOUND, postView.meta(kind).label + '不存在或已下架');
  }
  return row;
}

/** 今日已发布条数（闲置 + 求物 合并计数，需求 4.2） */
async function countToday(userId) {
  const start = lib.startOfToday();
  const keys = [postView.collKeyOf('goods'), postView.collKeyOf('want')];
  let n = 0;
  for (let i = 0; i < keys.length; i++) {
    const res = await lib.coll(keys[i]).where({
      user_id: userId,
      create_time: lib._.gte(start)
    }).count();
    n += res.total || 0;
  }
  return n;
}

/**
 * 发布/编辑的入参校验。文案与 services/post.service.js 的 validate() 逐字一致，
 * 目的是让合法客户端永远撞不到这里的报错——它是给绕过客户端的调用方准备的。
 * 内容安全（违禁词 / 违禁物品）不在此处，由 review 云函数的 _shared/risk.js 承担。
 */
function validate(kind, data) {
  const title = String(data.title || '').trim();
  if (!title) { throw lib.biz(CODE.PARAM_INVALID, '请填写标题'); }
  if (title.length > enums.LIMITS.TITLE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '标题不超过 ' + enums.LIMITS.TITLE_MAX + ' 字');
  }
  const desc = String(data.description || '').trim();
  if (!desc) { throw lib.biz(CODE.PARAM_INVALID, '请填写详细描述'); }
  if (desc.length > enums.LIMITS.DESC_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '描述不超过 ' + enums.LIMITS.DESC_MAX + ' 字');
  }
  if (!data.category) { throw lib.biz(CODE.PARAM_INVALID, '请选择物品分类'); }

  const typeVal = data[TYPE_FIELD[kind]];
  if (!typeVal || TYPE_VALUES[kind].indexOf(typeVal) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '请选择' + postView.meta(kind).label.replace('帖', '') + '类型');
  }
  const images = [].concat(data.images || []);
  if (images.length > IMAGE_MAX[kind]) {
    throw lib.biz(CODE.PARAM_INVALID, '图片最多 ' + IMAGE_MAX[kind] + ' 张');
  }
  /* 坐标不再必填：落库坐标改为发布者所属小区的经纬度（见 create），
     无定位也能发布——定位仅用于浏览端画 3km 圆，不是发帖的必要条件。 */
}

/**
 * 服务端机器初审。与 services/post.service.js 的 machineAudit() 同构同词库
 * （_shared/risk.js 由 core/risk.js + mock-data/words.js 生成，见文件头差异 1）。
 *
 * 只查文本，不查图片：张数上限已在 validate() 里按 IMAGE_MAX 拦过，
 * 图片内容安全走异步 mediaCheckAsync（risk.checkImages 的 needAsyncAudit），
 * 不在同步发布链路上阻塞用户。
 */
function machineAudit(data) {
  const goodsCheck = risk.checkForbiddenGoods(
    [data.title, data.description, data.category, data.exchange_for, data.offer_desc].join(' ')
  );
  if (!goodsCheck.pass) {
    return { pass: false, reason: '命中违禁物品清单：' + goodsCheck.found.join('、') };
  }
  const textCheck = risk.checkPublish({
    title: data.title,
    description: data.description,
    exchange_for: data.exchange_for,
    offer_desc: data.offer_desc,
    defect: data.defect
  });
  if (!textCheck.pass) { return { pass: false, reason: textCheck.reason }; }
  return { pass: true, reason: '' };
}

/**
 * 编辑提交的补丁清洗：剔禁改字段 + 夹取半径与图片数。
 *
 * 审核态不在这里推导 —— cleanPatch 只看得到补丁本身，而机审必须基于「打完补丁后的
 * 完整帖子」（客户端 edit() 也是对 merged 跑 machineAudit），所以放到 update() 里。
 */
function cleanPatch(kind, patch) {
  const clean = Object.assign({}, patch || {});
  PATCH_STRIP.forEach(function (k) { delete clean[k]; });

  if (clean.expose_radius !== undefined) {
    clean.expose_radius = lib.clamp(parseInt(clean.expose_radius, 10) || 1,
      1, lib.LIMITS.DEFAULT_MAX_RADIUS);
  }
  if (clean.images !== undefined) {
    clean.images = [].concat(clean.images || []).slice(0, IMAGE_MAX[kind]);
  }
  return clean;
}

/* ==================== 读 ==================== */

/**
 * 浏览圆心：显式坐标优先，其次 query.community_id，最后登录用户当前小区。
 * 与 feed.js 的 resolveCenter 同款：列表口径改为「以所选小区为圆心」，
 * 前端未开定位也能按小区坐标做距离过滤。
 */
async function resolveCenter(q, me) {
  /* 「以小区为圆心」（V4 口径）：小区坐标优先，实时定位仅在小区缺坐标时兜底——
     否则手机开着定位的用户切到 A 小区，圆心却落在人所在的位置，口径就串了 */
  const cid = String(q.community_id || (me && me.community_id) || '');
  if (cid) {
    const comm = await lib.getOne('communities', cid);
    if (comm && lib.isValidCoords(comm.lng, comm.lat)) {
      return { lng: Number(comm.lng), lat: Number(comm.lat), cid: cid };
    }
  }
  if (lib.isValidCoords(q.longitude, q.latitude)) {
    return { lng: Number(q.longitude), lat: Number(q.latitude), cid: cid };
  }
  return null;
}

/** 距离过滤启用阈值：闲置/求物总量超过 20 条后只展示当前小区直径 3km 内的内容 */
const NEAR_LIMIT = 20;
/** 直径 3km = 半径 1.5km（与 feed.js FEED_RADIUS_KM 同口径） */
const NEAR_RADIUS_KM = 1.5;

async function list(ctx) {
  const kind = kindOf(ctx);
  const m = postView.meta(kind);
  const q = ctx.event.query || {};
  const me = await ctx.loadUser();

  /* 云数据库 where 不支持函数谓词，先按可索引字段收窄候选集，
     再在内存里做关键词 / 类型 / LBS 过滤与排序（见 lib.js 头部的一期查询策略）。 */
  const statuses = q.status ? [].concat(q.status) : m.visible;
  const where = {};
  if (statuses.length === 1) { where.status = statuses[0]; }
  /* 不再按 community_id 收窄：产品口径为全站 3 公里曝光，不做小区隔离 */
  if (q.user_id) { where.user_id = q.user_id; }

  let rows = await lib.findAll(postView.collKeyOf(kind), where,
    { field: 'create_time', dir: 'desc' });

  /* 列表漏斗取证：候选集每被一道过滤吃掉多少条，落在云函数日志里
     （控制台搜「list-funnel」）。「发了帖看不见」的排查不再靠猜：
     total=0 → 小区/状态在 where 层就没命中（多半是切过小区或状态非在线），
     radius 掉得多 → 曝光半径把帖子滤掉了（发布者本人的帖已豁免）。 */
  const funnel = {
    t: 'list-funnel', kind: kind, total: rows.length,
    community: where.community_id || '', viewer: me ? me.id : '',
    st: 0, pause: 0, radius: 0
  };

  rows = rows.filter(function (p) {
    if (statuses.indexOf(p.status) === -1) { funnel.st += 1; return false; }
    if (p.pause_flag) { funnel.pause += 1; return false; }   // 暂停接受申请的帖子不在公开列表曝光
    if (q.category && [].concat(q.category).indexOf(p.category) === -1) { return false; }
    if (q.type && p.type !== q.type) { return false; }
    if (q.want_type && p.want_type !== q.want_type) { return false; }
    return postView.matchKeyword(p, q.keyword, m.searchFields);
  });

  const beforeRadius = rows.length;
  /* 条件式距离过滤（V4）：阈值基数 = 当前小区自己的帖子数（community_id 匹配），
     不是全站池——切换到内容较少的小区时全量展示，避免整页空白；
     超过 20 条后才只展示以所选小区为圆心、直径 3km（半径 1.5km）内的内容。
     不再豁免发布者本人，也不做「附近内容过少回退全站」——严格按阈值切换：
     该小区发帖量跨过阈值后，每次刷新自动收紧到小区周边。 */
  const center = await resolveCenter(q, me);
  let nearOnly = 0;
  if (center) {
    const inComm = rows.filter(function (p) {
      return String(p.community_id || '') === center.cid;
    }).length;
    if (inComm > NEAR_LIMIT) {
      rows = postView.filterByRadius(rows, center.lng, center.lat, NEAR_RADIUS_KM, '');
      nearOnly = 1;
    }
  }
  rows = postView.annotateDistance(rows, center ? center.lng : null, center ? center.lat : null);
  funnel.radius = beforeRadius - rows.length;

  console.log('[list-funnel]', JSON.stringify(funnel));
  rows.sort(postView.sorter(q.sort, q.longitude, q.latitude));

  const res = lib.paginate(rows, q.page, q.pageSize);
  res.near_only = nearOnly;   // 1=总量已超阈值，仅展示小区直径 3km 内内容
  res.list = postView.decorateList(res.list, me ? { user_id: me.id } : null, kind);
  res.list = await lib.hydrateAuthors(res.list);
  return res;
}

async function detail(ctx) {
  const kind = kindOf(ctx);
  const id = ctx.event.id;
  const row = await needPost(kind, id);

  try {
    await lib.inc(postView.collKeyOf(kind), id, 'view_count', 1);
  } catch (e) {
    console.error('[cloud] 浏览数自增失败', id, e && e.message);
  }

  const me = await ctx.loadUser();
  const view = Object.assign({}, row, {
    view_count: (row.view_count || 0) + 1,   // 本次浏览要立刻反映在返回里
    _distance: -1                            // 详情页不算距离，卡片据此隐藏距离行
  });
  await lib.hydrateAuthors([view]);
  return postView.decorate(view, me ? { user_id: me.id } : null, kind);
}

async function listMine(ctx) {
  const kind = kindOf(ctx);
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const userId = (lib.isAdmin(me) && ctx.event.userId) ? ctx.event.userId : me.id;

  let rows = await lib.findAll(postView.collKeyOf(kind), { user_id: userId },
    { field: 'create_time', dir: 'desc' });

  if (q.status) {
    const arr = [].concat(q.status);
    rows = rows.filter(function (p) { return arr.indexOf(p.status) > -1; });
  }
  if (q.keyword) {
    // 我的发布只按标题搜：列表页的搜索框就在标题旁，全文匹配反而难找
    const kw = String(q.keyword).trim().toLowerCase();
    rows = rows.filter(function (p) {
      return String(p.title || '').toLowerCase().indexOf(kw) > -1;
    });
  }
  rows.sort(postView.sorter(q.sort || 'time_desc'));

  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(function (p) { return postView.decorateMine(p, userId, kind); });
  return res;
}

/** 发起申请时可选的「我的物品」：只看得到、且没暂停接收申请的 */
async function listSelectableForApply(ctx) {
  const kind = kindOf(ctx);
  const me = await ctx.needUser();
  const m = postView.meta(kind);
  const userId = (lib.isAdmin(me) && ctx.event.userId) ? ctx.event.userId : me.id;

  const rows = await lib.findAll(postView.collKeyOf(kind), { user_id: userId },
    { field: 'create_time', dir: 'desc' });
  const picked = rows.filter(function (p) {
    return m.visible.indexOf(p.status) > -1 && !p.pause_flag;
  });
  return postView.decorateList(picked, { user_id: userId }, kind);
}

async function dailyCount(ctx) {
  const me = await ctx.needUser();
  const userId = (lib.isAdmin(me) && ctx.event.userId) ? ctx.event.userId : me.id;
  return countToday(userId);
}

/* ==================== 写 ==================== */

async function create(ctx) {
  const kind = kindOf(ctx);
  const me = await ctx.needPublishable();   // 模块总开关 + 管控状态，前端隐藏不算数
  const data = ctx.event.data || {};
  validate(kind, data);

  const limit = parseInt(await lib.getConfig('max_daily_publish',
    String(enums.LIMITS.DEFAULT_DAILY_PUBLISH_LIMIT)), 10)
    || enums.LIMITS.DEFAULT_DAILY_PUBLISH_LIMIT;
  const used = await countToday(me.id);
  if (used >= limit) {
    throw lib.biz(CODE.LIMIT_EXCEED, '今日发布已达上限（' + limit + ' 条），明天再来吧');
  }

  /* 审核结论只认服务端机审：通过 → PASS + openStatus（直接上线，不再等人工复核）；
     命中 → MACHINE_REJECT + rejected（落库留档，接口仍返回成功，由前端提示已拦截）。
     reject_reason 也由服务端算，客户端声明的 audit_status / reject_reason 一律丢弃
     （见文件头差异 1）。 */
  const audit = machineAudit(data);
  /* 本地词库通过后，再过微信内容安全（msgSecCheck v2）；命中或接口异常都拦截 */
  if (audit.pass) {
    await lib.safeTextOrThrow(
      [data.title, data.description, data.exchange_for, data.offer_desc, data.defect].join('\n'),
      ctx.openid, 3);
  }
  const auditStatus = audit.pass
    ? enums.AUDIT_STATUS.PASS
    : enums.AUDIT_STATUS.MACHINE_REJECT;
  const status = audit.pass
    ? postView.meta(kind).openStatus
    : statusEnum(kind).REJECTED;

  /* V2-plan.2 D6：发布消耗已取消（PUBLISH_COST_RULES 全部置空 = 免费发布），
     改为发布奖励：置换 publish_swap +1 / 求物 publish_want +1，每日各 5 次。
     奖励在落库后发放，机审命中被驳回的帖子不奖励。 */
  const costRule = enums.PUBLISH_COST_RULES[kind];
  const postId = lib.genId(PREFIX[kind]);
  if (audit.pass && costRule) {
    await lib.spend(me._openid, costRule, 'PUB_' + postId);
  }

  const row = {
    user_id: me.id,
    nickName: me.nickName || data.nickName || '',
    avatar: me.avatar || data.avatar || '',
    title: String(data.title || '').trim(),
    category: data.category || '其他',
    description: String(data.description || '').trim(),
    images: [].concat(data.images || []).slice(0, IMAGE_MAX[kind]),
    /* 发布坐标取发布者所属小区的经纬度（不再用发帖人实时 GPS），与动态 create 同型：
       浏览列表以定位/小区为圆心按 3km 过滤，人不在小区时发的闲置同小区邻居也能看到，
       室内 GPS 漂移也不会把同小区帖子圈掉。无小区或小区缺坐标时为 null，
       与存量无坐标帖同口径（不参与距离过滤）。 */
    longitude: null,
    latitude: null,
    expose_radius: lib.clamp(parseInt(data.expose_radius, 10) || 1,
      1, lib.LIMITS.DEFAULT_MAX_RADIUS),
    community_id: data.community_id || me.community_id || lib.COMMUNITY.DEFAULT_ID,
    status: status,
    audit_status: auditStatus,
    audit_remark: '',
    reject_reason: audit.reason,
    pause_flag: 0,
    apply_count: 0,
    view_count: 0,
    favorite_count: 0,
    deal_time: 0
  };
  if (me.community_id) {
    const comm = await lib.getOne('communities', me.community_id);
    if (comm && lib.isValidCoords(comm.lng, comm.lat)) {
      row.longitude = Number(comm.lng);
      row.latitude = Number(comm.lat);
    }
  }

  if (kind === 'goods') {
    row.type = data.type || enums.GOODS_TYPE.EXCHANGE;
    row.condition = data.condition || '';
    row.exchange_for = data.exchange_for || '';
    /* 出售 / 出租都带价格；赠送不落价格 */
    row.price = (row.type === enums.GOODS_TYPE.SALE || row.type === enums.GOODS_TYPE.RENT)
      ? (parseFloat(data.price) || 0) : 0;
    row.price_unit = row.type === enums.GOODS_TYPE.RENT ? String(data.price_unit || '') : '';
    row.rent_req = row.type === enums.GOODS_TYPE.RENT ? String(data.rent_req || '') : '';
    row.pickup_addr = row.type === enums.GOODS_TYPE.GIVE ? String(data.pickup_addr || '') : '';
    row.neg = row.type === enums.GOODS_TYPE.SALE ? String(data.neg || '') : '';
    /* 品牌 / 型号 / 原价为独立字段，详情页分标签渲染 */
    row.brand = String(data.brand || '');
    row.model = String(data.model || '');
    row.orig_price = parseFloat(data.orig_price) || 0;
    row.defect = String(data.defect || data.note || '').slice(0, enums.LIMITS.DEFECT_MAX);
  } else {
    row.want_type = data.want_type || enums.WANT_TYPE.EXCHANGE;
    row.offer_desc = String(data.offer_desc || '').slice(0, enums.LIMITS.WANT_ITEM_MAX);
    row.max_price = row.want_type === enums.WANT_TYPE.PURCHASE
      ? (parseFloat(data.max_price) || 0) : 0;
  }

  /* id 复用 spend 幂等键里的 postId —— 同一次发布的记账与落库共享一个主键，
     避免「ref_id 里的 id 和集合里的 id 不是同一个」的审计断层 */
  const created = await lib.add(postView.collKeyOf(kind), row, {
    id: postId,
    openid: ctx.openid
  });
  await lib.audit(ctx, 'post.create', created, { kind: kind, title: created.title });

  /* 发布奖励：机审通过才发；ref_id 与 postId 绑定，重试不重复记账 */
  let reward = { rewarded: false, coin: 0, coin_reason: '' };
  if (audit.pass) {
    const ruleKey = kind === 'goods' ? 'publish_swap' : 'publish_want';
    const coinRes = await lib.grant(me._openid || ctx.openid, ruleKey, 'RW_' + postId);
    const g = coinRes && coinRes.ok ? coinRes.data : null;
    reward = {
      rewarded: !!(g && g.granted),
      coin: (g && g.granted) ? g.delta : 0,
      coin_reason: (g && !g.granted) ? g.reason_code : ''
    };
  }
  return Object.assign(postView.decorate(created, { user_id: me.id }, kind), reward);
}

async function update(ctx) {
  const kind = kindOf(ctx);
  const id = ctx.event.id;
  const row = await needPost(kind, id);
  await ctx.needOwner(row);

  if ([statusEnum(kind).DONE, statusEnum(kind).NEGOTIATING].indexOf(row.status) > -1) {
    throw lib.biz(CODE.STATE_INVALID, '当前状态下不可修改');
  }
  const patch = cleanPatch(kind, ctx.event.patch);

  /* 机审基于「打完补丁后的完整帖子」，与客户端 edit() 对 merged 跑 machineAudit 同构。
     机审直发：pass → PASS + openStatus（改完即回上架态，不再排队等人工复审），
     命中 → MACHINE_REJECT + rejected（驳回内容绝不允许留在上架态）。 */
  const merged = Object.assign({}, row, patch);
  const audit = machineAudit(merged);
  if (audit.pass) {
    await lib.safeTextOrThrow(
      [merged.title, merged.description, merged.exchange_for, merged.offer_desc, merged.defect].join('\n'),
      ctx.openid, 3);
  }
  patch.audit_status = audit.pass
    ? enums.AUDIT_STATUS.PASS
    : enums.AUDIT_STATUS.MACHINE_REJECT;
  patch.status = audit.pass
    ? postView.meta(kind).openStatus
    : statusEnum(kind).REJECTED;
  patch.reject_reason = audit.reason;

  const updated = await lib.patch(postView.collKeyOf(kind), id, patch);
  await lib.audit(ctx, 'post.update', updated, { kind: kind, title: updated.title });
  return updated;   // 与 mock 一致：返回原始行，页面拿到后自行刷新详情
}

/**
 * 直接改状态。全项目 services 层没有调用方（下架走 review.offline、
 * 暂停走 setPause、成交走 record.confirmDeal），保留它是为了对齐客户端
 * ROUTES 的 36 条契约。补上 owner 校验不影响任何现有调用。
 */
async function setStatus(ctx) {
  const kind = kindOf(ctx);
  const id = ctx.event.id;
  const row = await needPost(kind, id);
  await ctx.needOwner(row);

  const status = ctx.event.status;
  const all = statusEnum(kind);
  const values = Object.keys(all).map(function (k) { return all[k]; });
  if (values.indexOf(status) === -1) { throw lib.biz(CODE.PARAM_INVALID, '非法状态值'); }

  const patch = { status: status };
  if (status === all.DONE) { patch.deal_time = Date.now(); }
  const updated = await lib.patch(postView.collKeyOf(kind), id, patch);
  await lib.audit(ctx, 'post.setStatus', updated, { kind: kind, status: status });
  return updated;
}

async function republish(ctx) {
  const kind = kindOf(ctx);
  const id = ctx.event.id;
  const row = await needPost(kind, id);
  await ctx.needOwner(row);

  if (row.status !== statusEnum(kind).OFFLINE) {
    throw lib.biz(CODE.STATE_INVALID, '仅已下架的帖子可重新上架');
  }
  const updated = await lib.patch(postView.collKeyOf(kind), id, {
    status: postView.meta(kind).openStatus,
    offline_reason: '',
    create_time: Date.now()   // 重新上架按新发布时间参与排序与曝光（与 mock 一致）
  });
  await lib.audit(ctx, 'post.republish', updated, { kind: kind });
  return updated;
}

async function setPause(ctx) {
  const kind = kindOf(ctx);
  const id = ctx.event.id;
  const row = await needPost(kind, id);
  await ctx.needOwner(row);

  const updated = await lib.patch(postView.collKeyOf(kind), id, {
    pause_flag: ctx.event.flag ? 1 : 0
  });
  await lib.audit(ctx, 'post.setPause', updated, { kind: kind, flag: updated.pause_flag });
  return updated;
}

/* ==================== 评论 ==================== */

/**
 * 发表评论（闲置 / 求物共用）。参数：id + content + replyTo（可选）。
 * 逻辑对齐 feed.js 的 comment：needWritable → 校验 → 机审 → 内容安全 →
 * replyTo 非空时写入父评论 replies；否则新增一级评论，
 * comment_count +1 → 通知帖主 / 被回复者。
 */
async function comment(ctx) {
  const kind = kindOf(ctx);
  const me = await ctx.needWritable();
  const id = ctx.event.id;
  const content = String(ctx.event.content || '').trim();
  if (!content) { throw lib.biz(CODE.PARAM_INVALID, '请填写评论内容'); }
  if (content.length > COMMENT_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '评论不超过 ' + COMMENT_MAX + ' 字');
  }

  const row = await needPost(kind, id);

  const check = risk.checkPublish({ content: content });
  if (!check.pass) { throw lib.biz(CODE.RISK_BLOCKED, risk.forbiddenTip()); }
  await lib.safeTextOrThrow(content, ctx.openid, 2);

  const comments = [].concat(row.comments || []);
  const base = {
    peerId: me.id,
    peerName: me.nickName || '',
    postType: kind,
    postId: id,
    postTitle: row.title || ''
  };
  const replyToId = String(ctx.event.replyTo || '').trim();

  /* 回复：挂到父评论的 replies 下，不新增一级评论；被回复者与帖主分别收到提醒 */
  if (replyToId) {
    const parent = comments.filter(function (c) { return String(c.id) === replyToId; })[0];
    if (!parent) { throw lib.biz(CODE.NOT_FOUND, '被回复的评论已删除'); }
    parent.replies = [].concat(parent.replies || []);
    parent.replies.push({
      id: lib.genId(kind === 'goods' ? 'GRPL' : 'WRPL'),
      user_id: me.id,
      nickName: me.nickName || '邻居',
      content: content,
      create_time: Date.now()
    });
    await lib.patch(postView.collKeyOf(kind), id, { comments: comments });
    await lib.inc(postView.collKeyOf(kind), id, 'comment_count', 1);
    if (String(parent.user_id) !== String(me.id)) {
      await feed.notifyCommentOwner(Object.assign({ ownerId: parent.user_id, tip: '回复了你的评论', summary: content }, base));
    }
    if (String(row.user_id) !== String(me.id) && String(row.user_id) !== String(parent.user_id)) {
      await feed.notifyCommentOwner(Object.assign({
        ownerId: row.user_id, tip: '评论了你的' + postView.meta(kind).label, summary: content
      }, base));
    }
    return { id: replyToId, reply: parent.replies };
  }

  const item = {
    id: lib.genId(kind === 'goods' ? 'GCMT' : 'WCMT'),
    user_id: me.id,
    nickName: me.nickName || '',
    avatar: me.avatar || '',
    content: content,
    create_time: Date.now()
  };
  comments.push(item);
  await lib.patch(postView.collKeyOf(kind), id, { comments: comments });
  try {
    await lib.inc(postView.collKeyOf(kind), id, 'comment_count', 1);
  } catch (e) {
    console.error('[cloud] 帖子评论数自增失败', id, e && e.message);
  }
  /* 非帖主评论时给帖主建/复用会话并推提示，消息中心可见（复用 feed.js 的通知实现） */
  if (String(row.user_id) !== String(me.id)) {
    await feed.notifyCommentOwner(Object.assign({
      ownerId: row.user_id, tip: '评论了你的' + postView.meta(kind).label, summary: content
    }, base));
  } else {
    /* 帖主在评论区回复：逐一提醒该帖历史评论者（去重、排除本人），
       买家因此能收到卖家的回复通知，而不是落进仅本人可见的系统会话 */
    const seen = {};
    comments.forEach(function (c) {
      const uid = String(c.user_id || '');
      if (!uid || uid === String(me.id) || seen[uid]) return;
      seen[uid] = true;
      feed.notifyCommentOwner(Object.assign({ ownerId: uid, tip: '回复了你的评论', summary: content }, base)).catch(function (e) {
        console.error('[cloud] 帖主回复通知失败', uid, e && e.message);
      });
    });
  }
  return item;
}

/**
 * 删除评论（闲置 / 求物共用）。参数：id + commentId。
 * 仅评论作者本人或帖主可删；comment_count 减 1（不小于 0）。
 */
async function deleteComment(ctx) {
  const kind = kindOf(ctx);
  const me = await ctx.needWritable();
  const id = ctx.event.id;
  const commentId = String(ctx.event.commentId || '').trim();
  const row = await needPost(kind, id);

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
  await lib.patch(postView.collKeyOf(kind), id, {
    comments: comments,
    comment_count: count
  });
  return { id: id, comment_id: commentId, comment_count: count };
}

/**
 * 删除回复（闲置 / 求物共用）。参数：id + commentId + replyId。
 * 仅回复作者本人或帖主可删；comment_count 减 1（不小于 0）。
 */
async function deleteReply(ctx) {
  const kind = kindOf(ctx);
  const me = await ctx.needWritable();
  const id = ctx.event.id;
  const commentId = String(ctx.event.commentId || '').trim();
  const replyId = String(ctx.event.replyId || '').trim();
  const row = await needPost(kind, id);

  const comments = [].concat(row.comments || []);
  const parent = comments.filter(function (c) { return String(c.id) === commentId; })[0];
  if (!parent) { throw lib.biz(CODE.NOT_FOUND, '父评论不存在或已删除'); }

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
  await lib.patch(postView.collKeyOf(kind), id, {
    comments: comments,
    comment_count: count
  });
  return { id: id, comment_id: commentId, reply_id: replyId, comment_count: count };
}

/* ==================== 挂载 ==================== */

/*
 * goods 与 want 共用同一批实现：两组的差别全部收敛在 postView.meta(kind) 里
 * （集合名、状态枚举、可见状态、搜索字段），handler 体内不出现 kind 分支。
 * 拆成 goods.js / want.js 两个文件会带来约 250 行的完全重复，
 * 而改一处忘另一处就是线上两类帖子行为分叉——这种 bug 检查脚本抓不到。
 */
module.exports = lib.mount({
  'goods.list': list,
  'goods.detail': detail,
  'goods.listMine': listMine,
  'goods.listSelectableForApply': listSelectableForApply,
  'goods.dailyCount': dailyCount,
  'goods.create': create,
  'goods.update': update,
  'goods.setStatus': setStatus,
  'goods.republish': republish,
  'goods.setPause': setPause,
  'goods.comment': comment,
  'goods.deleteComment': deleteComment,
  'goods.deleteReply': deleteReply,

  'want.list': list,
  'want.detail': detail,
  'want.listMine': listMine,
  'want.listSelectableForApply': listSelectableForApply,
  'want.dailyCount': dailyCount,
  'want.create': create,
  'want.update': update,
  'want.setStatus': setStatus,
  'want.republish': republish,
  'want.setPause': setPause,
  'want.comment': comment,
  'want.deleteComment': deleteComment,
  'want.deleteReply': deleteReply
});
