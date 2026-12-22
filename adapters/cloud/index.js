/**
 * Cloud 适配层（apiMode = cloud）
 *
 * 对外暴露与 adapters/mock/index.js **完全同名同参同返回**的 API 面，
 * services 层切换数据源时零改动（dev-plan-v2 §1.1 数据层、P1 门槛）。
 *
 * ── 实现方式 ─────────────────────────────────────────────
 * 不手写 90 个转发函数，而用 ROUTES 声明「方法 → (云函数, 位置参数名)」，
 * 再自动生成包装。好处是路由表可一眼审计，且新增接口只需加一行声明。
 *
 * ── 云函数调用契约（c3 实现云函数时必须遵守）──────────────
 *   event = { action: '<group>.<method>', ...命名参数 }
 *   · action 带 group 前缀，因为多个 group 复用同一云函数
 *     （post 同时承载 goods/want/apply/record，方法名会撞车：create / listMine / getById）
 *   · 位置参数按 ROUTES 声明的名字转为具名字段，如 detail(id, viewerId) → { id, viewerId }
 *   · goods / want 额外注入 kind 字段，云函数无需从 action 反解
 *   · 返回 { ok, code, data, msg } 或 { code, data, msg }，两者 core/cloud.js 都能归一
 *
 * ── group → 云函数 映射（对齐 dev-plan-v2 P1 的 11 个云函数）──
 *   user     → user（档案/信用/管控查询）+ login（登录）+ admin（用户管控台）
 *   config   → admin
 *   goods/want → post（CRUD 与状态流转）+ review（审核/下架/删除）
 *   apply    → post
 *   record   → post（成交确认，柚币由云函数内部调 coin 记账）
 *   evaluate → user（评价影响信用分）+ review（评价审核）
 *   report   → review（举报处置属审核域）
 *   favorite → user
 *   chat     → msg
 *   dazi     → dazi（找搭子图文帖 + 评论，P5）
 *
 * ⚠️ 已知取舍：为守住「11 个云函数」的计划约束，post 与 review 会成为大 switch。
 *    若 c3 实施时发现单函数超出云开发代码包/复杂度上限，应拆分而非硬塞，
 *    届时只需改本文件的 fn 键名并在 core/config.js 的 CLOUD.fn 补一项。
 */
const cloud = require('../../core/cloud');
const env = require('../../core/env');
const util = require('../../core/util');
const errcode = require('../../core/errcode');

/**
 * 路由表：method → [云函数键名, 位置参数名数组]
 * 云函数键名对应 core/config.js 的 CLOUD.fn。
 */
const ROUTES = {
  user: {
    getById:         ['user',  ['userId']],
    listByIds:       ['user',  ['ids']],
    sendSmsCode:     ['login', ['phone']],
    loginByWechat:   ['login', ['payload']],
    loginByPhone:    ['login', ['payload']],
    loginByPassword: ['login', ['account', 'password']],
    touch:           ['login', []],
    syncFromHost:    ['user',  ['payload']],
    update:          ['user',  ['userId', 'patch']],
    agreeDisclaimer: ['user',  ['userId']],
    listCommunities: ['user',  ['query']],
    bindComms:       ['user',  ['comms']],
    submitVerify:    ['user',  ['payload']],
    listVerify:      ['user',  ['query']],
    auditVerify:     ['user',  ['payload']],
    submitOwnerVerify: ['user', ['payload']],
    listOwnerVerify:   ['user', ['query']],
    auditOwnerVerify:  ['user', ['payload']],
    checkControl:    ['user',  ['userId']],
    getCredit:       ['user',  ['userId']],
    getUserHome:     ['user',  ['userId']],
    toggleFollow:    ['user',  ['userId']],
    listFollowing:   ['user',  []],
    listFans:        ['user',  []],
    control:         ['admin', ['payload']],
    releaseControl:  ['admin', ['payload']],
    listControls:    ['admin', ['userId']],
    listUsers:       ['admin', ['query']]
  },

  config: {
    getAll:       ['admin', []],
    get:          ['admin', ['key', 'def']],
    set:          ['admin', ['key', 'value', 'remark']],
    setMany:      ['admin', ['map']],
    listRaw:      ['admin', []],
    resetDefault: ['admin', []]
  },

  apply: {
    create:       ['post', ['payload']],
    getById:      ['post', ['applyId', 'viewerId']],
    listMine:     ['post', ['query']],
    listReceived: ['post', ['query']],
    listByPost:   ['post', ['postId', 'viewerId', 'status']],
    countPending: ['post', ['userId']],
    agree:        ['post', ['applyId', 'operatorId']],
    reject:       ['post', ['applyId', 'operatorId', 'reason']],
    cancel:       ['post', ['applyId', 'operatorId']],
    terminate:    ['post', ['applyId', 'operatorId', 'reason']]
  },

  record: {
    confirmDeal:   ['post', ['payload']],
    revokeConfirm: ['post', ['recordId', 'userId']],
    getById:       ['post', ['recordId', 'userId']],
    listMine:      ['post', ['query']],
    statistics:    ['post', ['userId']],
    getByApply:    ['post', ['applyId']]
  },

  evaluate: {
    create:           ['user',   ['payload']],
    listForUser:      ['user',   ['userId', 'query']],
    listByUser:       ['user',   ['userId', 'query']],
    hide:             ['user',   ['id', 'hidden']],
    remove:           ['user',   ['id']],
    listByRecord:     ['user',   ['recordId', 'viewerId']],
    canEvaluate:      ['user',   ['recordId', 'userId']],
    listPendingAudit: ['review', ['query']],
    audit:            ['review', ['id', 'status', 'remark']],
    tags:             ['review', []]
  },

  report: {
    create:     ['review', ['payload']],
    listMine:   ['review', ['userId', 'query']],
    list:       ['review', ['query']],
    getById:    ['review', ['id']],
    handle:     ['review', ['payload']],
    statistics: ['review', []]
  },

  favorite: {
    toggle:      ['user', ['payload']],
    isFavorited: ['user', ['userId', 'postType', 'postId']],
    setHidden:   ['user', ['payload']],
    list:        ['user', ['query']],
    count:       ['user', ['userId']]
  },

  chat: {
    ensureSession: ['msg', ['payload']],
    listSessions:  ['msg', ['userId', 'query']],
    getSession:    ['msg', ['sessionId', 'userId']],
    listMessages:  ['msg', ['sessionId', 'userId', 'query']],
    send:          ['msg', ['payload']],
    pushSystem:    ['msg', ['sessionId', 'content', 'extra']],
    unreadCount:   ['msg', ['userId']],
    markRead:      ['msg', ['sessionId', 'userId']],
    exportSession: ['msg', ['sessionId']],
    ensureConv:    ['msg', ['payload']],
    togglePin:     ['msg', ['sessionId', 'userId']],
    toggleMute:    ['msg', ['sessionId', 'userId']],
    removeSession: ['msg', ['sessionId', 'userId']],
    markUnread:    ['msg', ['sessionId', 'userId']],
    markAllRead:   ['msg', ['userId']]
  },

  /* ── P3 首页四段 + 邻居主页（dev-plan-v2 §3）── */

  banner: {
    list:          ['banner', ['query']]
  },

  news: {
    list:             ['news', ['query']],
    detail:           ['news', ['id']],
    listMine:         ['news', ['query']],
    submit:           ['news', ['payload']],
    /* P8 周边信息核实队列：与 evaluate 审核同型，审核出口收敛在 review 云函数 */
    listPendingAudit: ['review', ['query']],
    audit:            ['review', ['id', 'payload']]
  },

  feed: {
    list:          ['post', ['query']],
    detail:        ['post', ['id']],
    create:        ['post', ['data']],
    like:          ['post', ['id']],
    comment:       ['post', ['id', 'content', 'replyTo', 'images']],
    favorite:      ['post', ['id']],
    deleteComment: ['post', ['id', 'commentId']],
    deleteReply:   ['post', ['id', 'commentId', 'replyId']],
    remove:        ['post', ['id']],
    hide:          ['post', ['id', 'hidden']],
    /* P9 动态复核队列：审核出口收敛在 review 云函数（与 news 两 action 同型） */
    listPendingAudit: ['review', ['query']],
    audit:            ['review', ['id', 'payload']]
  },

  /* ── P5 找搭子（dev-plan-v2 §3，一期降级：图文 + 评论）── */

  dazi: {
    list:          ['dazi', ['query']],
    detail:        ['dazi', ['id']],
    create:        ['dazi', ['payload']],
    listMine:      ['dazi', ['query']],
    remove:        ['dazi', ['id']],
    comments:      ['dazi', ['query']],
    comment:       ['dazi', ['payload']],
    removeComment: ['dazi', ['id']]
  },

  gift: {
    list:          ['coin', []]
  },

  coin: {
    rank:          ['coin', ['query']],
    rules:         ['coin', []],
    exchange:      ['coin', ['payload']],
    myExchanges:   ['coin', ['query']],
    log:           ['coin', ['query']]
  },

  /* V2-plan.2 邀请裂变：小程序端 5 个入口（gen/list/update/stats 为 admin-web
     专用，登记在 check-cloud-routes.js 的 SERVER_ONLY_ACTIONS，不在此声明） */
  invite: {
    myCode:        ['invite', []],
    shareCreate:   ['invite', ['payload']],
    shareView:     ['invite', ['id']],
    resolve:       ['invite', ['inv']],
    bind:          ['invite', []]
  }
};

/** goods 与 want 结构完全一致，共用一份路由，靠 kind 字段区分集合 */
const POST_ROUTES = {
  list:                   ['post',   ['query']],
  detail:                 ['post',   ['id', 'viewerId', 'rawIds']],
  listMine:               ['post',   ['userId', 'query']],
  listPendingAudit:       ['review', ['query']],
  listSelectableForApply: ['post',   ['userId']],
  dailyCount:             ['post',   ['userId']],
  create:                 ['post',   ['data']],
  update:                 ['post',   ['id', 'patch', 'operatorId']],
  audit:                  ['review', ['id', 'payload']],
  setStatus:              ['post',   ['id', 'status', 'operatorId']],
  offline:                ['review', ['id', 'operatorId', 'reason']],
  republish:              ['post',   ['id', 'operatorId']],
  setPause:               ['post',   ['id', 'flag', 'operatorId']],
  setTop:                 ['review', ['id', 'flag']],
  comment:                ['post',   ['id', 'content', 'replyTo', 'images']],
  deleteComment:          ['post',   ['id', 'commentId']],
  deleteReply:            ['post',   ['id', 'commentId', 'replyId']],
  remove:                 ['review', ['id']]
};

/**
 * 把位置参数按声明的名字转为具名字段后调用云函数。
 * undefined 的参数不写入 event，避免云函数侧把「未传」误判为「传了 null」。
 */
function invoke(group, method, fnKey, params, args, extra) {
  const data = Object.assign({}, extra);
  for (let i = 0; i < params.length; i++) {
    if (args[i] !== undefined) { data[params[i]] = args[i]; }
  }
  return cloud.call(fnKey, group + '.' + method, data);
}

/** 由路由表生成一个 group 的 API 对象 */
function buildGroup(group, routes, extra) {
  const api = {};
  Object.keys(routes).forEach(function (method) {
    const r = routes[method];
    api[method] = function () {
      return invoke(group, method, r[0], r[1], arguments, extra);
    };
  });
  return api;
}

/** 数据源是否就绪：已配置 cloudEnv + 基础库支持 wx.cloud + init 成功 */
function isReady() {
  return env.isCloudAvailable();
}

module.exports = {
  /** 云端无需灌种子数据；未就绪时返回 false，由 adapters/index.js 决定回落策略（生产不回落） */
  init: function () {
    return Promise.resolve(isReady());
  },

  /**
   * 云端不提供「重置演示数据」：真实数据不可回滚，误触代价极高。
   * 显式失败而不是静默成功，避免用户以为已重置。
   */
  reset: function () {
    return Promise.resolve(util.fail(
      errcode.CODE.STATE_INVALID,
      '云开发数据源不支持重置演示数据，请在管理后台操作'
    ));
  },

  isReady: isReady,

  /**
   * 路由表只读视图，供一致性自检脚本比对 mock / cloud 两套适配层的方法名与参数个数，
   * 运行时代码不要依赖它。
   */
  routes: ROUTES,
  postRoutes: POST_ROUTES,

  user: buildGroup('user', ROUTES.user),
  config: buildGroup('config', ROUTES.config),
  goods: buildGroup('goods', POST_ROUTES, { kind: 'goods' }),
  want: buildGroup('want', POST_ROUTES, { kind: 'want' }),
  apply: buildGroup('apply', ROUTES.apply),
  record: buildGroup('record', ROUTES.record),
  evaluate: buildGroup('evaluate', ROUTES.evaluate),
  report: buildGroup('report', ROUTES.report),
  favorite: buildGroup('favorite', ROUTES.favorite),
  chat: buildGroup('chat', ROUTES.chat),

  /* ── P3 首页四段 + 邻居主页 / P5 找搭子（dev-plan-v2 §3）── */
  banner: buildGroup('banner', ROUTES.banner),
  news: buildGroup('news', ROUTES.news),
  feed: buildGroup('feed', ROUTES.feed),
  dazi: buildGroup('dazi', ROUTES.dazi),
  gift: buildGroup('gift', ROUTES.gift),
  coin: buildGroup('coin', ROUTES.coin),
  /* 邀请码：之前漏导出，云模式下 services.invite.* 会命中「接口未实现」 */
  invite: buildGroup('invite', ROUTES.invite)
};
