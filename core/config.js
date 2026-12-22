/**
 * 模块全局配置中心
 * 1. 双模式开关（identityMode / apiMode）
 * 2. 业务枚举与文案（附录C）
 * 3. 各类上限常量
 *
 * 生产环境下，运行模式与风控参数以后端 module_exchange_config 表下发为准，
 * 本文件中的 LOCAL_RUNTIME / DEFAULT_CONFIG 仅作为本地兜底默认值。
 */

/* ---------------- 运行模式 ---------------- */
const IDENTITY_MODE = {
  SIMULATE: 'simulate', // 独立模拟模式：模块内简易微信授权登录，身份自持
  HOST: 'host'          // 集成模式：身份与 token 由 app.globalData 注入（D1 后不再走 query 传参）
};

/**
 * 数据源只有两态（dev-plan-v2 §0 决策 D2）。
 * 原第三态 remote（自建 REST 后端）已随 D2 一并移除：后端选型定为微信云开发，
 * 保留一条永不部署的 REST 通路只会让适配层一致性自检、启动编排和联调开关
 * 都多背一份分支，故 adapters/remote/* 与 apiBaseUrl 配置一起删除。
 */
const API_MODE = {
  MOCK: 'mock',     // 本地 Mock 数据层（Storage 持久化 + 种子数据）
  CLOUD: 'cloud'    // 微信云开发：云函数 + 云数据库（生产默认，见 dev-plan-v2 §0 D2）
};

/** apiMode 的合法取值集合，供校验与 UI 循环切换使用 */
const API_MODES = [API_MODE.MOCK, API_MODE.CLOUD];

/**
 * 审核模式（提交微信审核前置 true，审核通过后按需改回 false 再发版）
 *
 * 微信「社交 > 熟人交友 / 陌生人交友」类目要求《增值电信业务经营许可证》，
 * 「找搭子」属于典型交友场景。置 true 时只隐藏找搭子（入口 / 板块 / 页面），
 * 消息、私聊等既有能力保持不变。
 */
const AUDIT_MODE = true;

/**
 * 私聊按钮隐藏（提审过审用）。
 * 只影响详情页「💬 私聊」按钮的 wx:if；
 * 消息 tabbar / chat / messages 页 / 申请置换 / 云函数 msg 全部保留原样。
 */
const IM_DISABLED = false;

/** IM 实时消息通道模式 */
const PUSH_MODE = {
  AUTO: 'auto',     // 默认：优先实时通道，不可用时自动降级为页面增量轮询
  SOCKET: 'watch',  // 强制实时通道。cloud 走云数据库 watch()；失败仍降级轮询
  POLL: 'poll'      // 强制页面级增量轮询（不建实时通道）
};

/* ---------------- 微信云开发 ---------------- */
/**
 * 环境相关参数（appid / cloudEnv / 云托管服务名）不在此处硬编码，
 * 统一由 core/env.js 从根目录 env.config.js 解析，避免多处漂移。
 * 本段只保留与环境无关的静态映射。
 */
const CLOUD = {
  timeout: 15000,                // 云函数调用超时（ms）
  /** 云函数名映射：适配层按业务域调用，云函数按 PRD 的 9+2 个职责划分 */
  fn: {
    login: 'login',     // 静默登录建档
    user: 'user',       // 档案 / 实名 / 关注 / 小区
    post: 'post',       // 闲置 / 求物 / 动态 CRUD
    review: 'review',   // 审核 / 置顶 / 驳回 / 删除
    coin: 'coin',       // 柚币记账（唯一允许改 users.coins 的入口）
    banner: 'banner',   // 轮播位
    news: 'news',       // 社区资讯
    track: 'track',     // 埋点写 stats
    msg: 'msg',         // 会话 / 单聊 / 已读
    dazi: 'dazi',       // 找搭子（一期仅图文 + 评论）
    invite: 'invite',   // 邀请裂变（V2-plan.2：码 / 分享 / 归因，第 12 个云函数）
    admin: 'admin'      // 管理后台（含 seed 首个管理员）
  },
  /** 集合名，与 dev-plan-v2 §2 对齐 */
  coll: {
    users: 'users',
    idles: 'idles',
    wants: 'wants',
    applies: 'applies',
    swapRecords: 'swap_records',
    evaluates: 'evaluates',
    reports: 'reports',
    userControls: 'user_controls',
    configs: 'configs',
    collects: 'collects',
    messages: 'messages',
    operationLogs: 'operation_logs',
    communities: 'communities',
    convs: 'convs',
    feeds: 'feeds',
    news: 'news',
    banners: 'banners',
    coinLogs: 'coin_logs',
    gifts: 'gifts',
    giftExchanges: 'gift_exchanges',
    stats: 'stats',
    daziPosts: 'dazi_posts',
    daziComments: 'dazi_comments',
    follows: 'follows',
    /* ---- V2-plan.2 新增 6 集合（邀请裂变 + 柚币规则 + 增长埋点） ---- */
    invites: 'invites',         // 邀请码主数据（一人一码 / 后台渠道码）
    shares: 'shares',           // 分享记录（shareId 归因首开）
    referrals: 'referrals',     // 邀请归因明细（谁邀请了谁）
    coinRules: 'coin_rules',    // 柚币规则配置（15 条，后台可改，缺失回退 COIN_RULES）
    userActions: 'user_actions', // 行为埋点（后台「用户活跃」数据源）
    tradeEvents: 'trade_events', // 交易漏斗埋点（后台「交易数据」数据源）
    smsCodes: 'sms_codes'        // 短信验证码（login 云函数专用，5 分钟有效）
  }
};

/** 本地默认运行时配置（仅开发自测使用；生产必须由后端下发覆盖） */
const LOCAL_RUNTIME = {
  identityMode: IDENTITY_MODE.SIMULATE,
  apiMode: API_MODE.MOCK,
  pushMode: PUSH_MODE.AUTO,
  socketUrl: '',
  hostUploadUrl: '',
  hostSubscribeTemplateIds: [],
  hostBackRoute: ''
};

/* ---------------- 实时消息（IM 推送通道） ---------------- */
const REALTIME = {
  POLL_INTERVAL_MS: 5000,      // 长连接不可用时的增量轮询间隔
  POLL_MIN_INTERVAL_MS: 2000,  // 轮询间隔下限，防止后端配置写错打爆接口
  POLL_PAGE_SIZE: 50,          // 单次增量拉取上限
  HISTORY_PAGE_SIZE: 20,       // 聊天页上拉加载历史每页条数
  SOCKET_HEARTBEAT_MS: 25000,  // 心跳间隔，需小于服务端空闲超时
  SOCKET_TIMEOUT_MS: 10000,    // 建连超时
  SOCKET_MAX_RETRY: 5,         // 最大重连次数，超过后彻底降级为轮询
  SOCKET_RETRY_BASE_MS: 1000,  // 重连退避基数
  SOCKET_RETRY_MAX_MS: 30000,  // 重连退避上限
  MOCK_REPLY_DELAY_MS: 1200,   // 模拟数据源自动回复延迟
  NOTIFY_DEBOUNCE_MS: 3000,    // 同一会话站内通知去抖窗口
  WATCH_TIMEOUT_MS: 8000       // 云数据库 watch 建立超时（dev-plan-v2 P6），超时降级 since 轮询
};

/* ---------------- 业务枚举 ---------------- */
const GOODS_TYPE = {
  EXCHANGE: 'exchange', // 置换（以物换物，历史数据保留）
  SALE: 'sale',         // 闲置出售
  RENT: 'rent',         // 闲置出租
  GIVE: 'give'          // 闲置赠送
};
const GOODS_TYPE_TEXT = { exchange: '置换', sale: '出售', rent: '出租', give: '赠送' };

const WANT_TYPE = {
  EXCHANGE: 'exchange', // 以物换物
  PURCHASE: 'purchase'  // 单纯求购，当面购买
};
const WANT_TYPE_TEXT = { exchange: '求置换', purchase: '求购' };

/** 闲置帖状态 */
const GOODS_STATUS = {
  PENDING_AUDIT: 'pending_audit',
  OPEN: 'open',
  APPLYING: 'applying',
  NEGOTIATING: 'negotiating',
  DONE: 'done',
  OFFLINE: 'offline',
  REJECTED: 'rejected'
};

/** 求物帖状态（需求 3.2：待审核、有效、协商中、已达成置换、已下架） */
const WANT_STATUS = {
  PENDING_AUDIT: 'pending_audit',
  VALID: 'valid',
  NEGOTIATING: 'negotiating',
  DONE: 'done',
  OFFLINE: 'offline',
  REJECTED: 'rejected'
};

const STATUS_TEXT = {
  pending_audit: '待审核',
  open: '待置换',
  applying: '待处理申请',
  negotiating: '协商中',
  valid: '有效',
  done: '已完成',
  offline: '已下架',
  rejected: '已驳回'
};

/** 状态标签样式（对应 common.wxss 的 tag-* ） */
const STATUS_TAG = {
  pending_audit: 'tag-warn',
  open: 'tag-primary',
  applying: 'tag-info',
  negotiating: 'tag-info',
  valid: 'tag-primary',
  done: 'tag',
  offline: 'tag',
  rejected: 'tag-danger'
};

/** 审核状态 */
const AUDIT_STATUS = {
  PENDING: 'pending',
  MACHINE_REJECT: 'machine_reject',
  PASS: 'pass',
  MANUAL_REJECT: 'manual_reject'
};

/**
 * 实名认证状态机（P7 dev-plan-v2 §3）。
 * ⚠️ 与 P2 存量语义兼容：verified 字段缺省（老种子用户）视为已实名，不看 verify_status；
 *    verify_status 只描述「P7 上线后的认证流程进度」，两者组合判断见 user.service:
 *    verified 非 0 → 已实名（老数据或已通过）；verified=0 时 verify_status 才有区分意义。
 */
const VERIFY_STATUS = {
  NONE: 0,      // 未提交（新注册基线，登录建档不显式写，读侧缺省视为 0）
  PENDING: 1,   // 已提交待人工审核
  PASSED: 2,    // 审核通过（同时写 verified=1 + role='owner' + 发放柚币）
  REJECTED: 3   // 已驳回（verify_remark 存驳回原因，可修改后重新提交）
};
const VERIFY_STATUS_TEXT = {
  0: '未提交',
  1: '审核中',
  2: '已实名',
  3: '未通过'
};
const AUDIT_STATUS_TEXT = {
  pending: '待人工复核',
  machine_reject: '机器初审驳回',
  pass: '审核通过',
  manual_reject: '人工驳回'
};

/** 置换申请状态 */
const APPLY_STATUS = {
  PENDING: 'pending',
  AGREED: 'agreed',
  REJECTED: 'rejected',
  CANCELED: 'canceled',
  DONE: 'done'
};
const APPLY_STATUS_TEXT = {
  pending: '待处理',
  agreed: '已交付',
  rejected: '已婉拒',
  canceled: '已取消',
  done: '已完成'
};

/** 举报工单状态 */
const REPORT_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  HANDLED: 'handled',
  ARCHIVED: 'archived'
};
const REPORT_STATUS_TEXT = {
  pending: '待处理',
  processing: '处理中',
  handled: '已处理',
  archived: '已归档'
};

/** 举报/报错类型（需求 4.9 + P8 报错：首位「信息不准确」为周边资讯纠错向，原型 report 视图） */
const REPORT_TYPES = [
  '信息不准确',
  '违禁物品',
  '物品描述虚假',
  '隐瞒瑕疵',
  '广告刷屏',
  '诱导站外交易',
  '辱骂骚扰',
  '其他'
];

/**
 * 举报/报错对象类型（需求 4.9 + P8 报错四类入口）。
 * goods（闲置）/news（资讯）/feed（动态）/dazi（搭子）为 P8 dev-plan 报错主入口，
 * want/user/message 为帖子与聊天举报既有锁定值，7 类共用 reports 工单。
 */
const REPORT_TARGET_TYPES = ['goods', 'want', 'user', 'message', 'news', 'feed', 'dazi'];

/** 用户管控类型 */
const CONTROL_TYPE = {
  LIMIT_PUBLISH: 'limit_publish', // 临时限制发布
  BAN: 'ban'                      // 模块永久封禁
};
const CONTROL_TYPE_TEXT = {
  limit_publish: '临时限制发布',
  ban: '模块永久封禁'
};
const CONTROL_STATUS = {
  EFFECTIVE: 'effective',
  RELEASED: 'released',
  EXPIRED: 'expired'
};

/** 模块信用状态（由评价均分 + 管控状态推导） */
const CREDIT = {
  GOOD: 'good',
  VIOLATION: 'violation',
  LIMITED: 'limited'
};
const CREDIT_TEXT = {
  good: '信用良好',
  violation: '有违规记录',
  limited: '已被限制'
};

/* ---------------- 选项字典 ---------------- */
/**
 * 物品分类（DB 存中文字符串，扩枚举无需数据迁移）。
 *
 * 『美妆个护』是为对齐柚安觅原型 swapCats 而新增的项（dev-plan-v2 R5：
 * 以 需求文档/index1.html 的 swapCats 为分类唯一事实源，缺失项扩本枚举）。
 * 原型 8 个业务分类与本地 11 项不是一一对应，展示层的双向收敛见 core/dict.js。
 */
const CATEGORY_OPTIONS = [
  '家具家居', '数码电子', '母婴玩具', '图书文具', '服饰鞋包',
  '运动户外', '厨具餐具', '绿植园艺', '日用百货', '美妆个护', '其他'
];

const CONDITION_OPTIONS = ['全新', '几乎全新', '轻微使用', '明显瑕疵', '破损'];

/* ---------------- 柚币规则引擎（dev-plan-v2 V2-plan.2 §2.4 决策 D6） ---------------- */

/**
 * 15 条柚币规则的内置默认（缺失回退值）。
 * 唯一事实源：需求文档/index1.html 的 M.coinRules（运营后台原型）。
 *   · key      规则键，业务代码只允许引用键，禁止写死 delta（§2.3 强约束）
 *   · delta    正数发放 / 负数消耗；0 = 按实际定价（exchange_gift 取 gifts.coin）
 *   · dailyLimit 每日次数上限（0 = 不限）；grant 按 openid+rule+自然日查重
 *   · once     一次性规则（如 verify）：发放过即永不再发
 *   · enabled  false = 二期/预留（dazi_join/dazi_host/publish_dazi/merchant_coupon）
 *   · group    后台分组：system / task / publish / exchange
 * 运行时数值一律读 coin_rules 集合（coin.rules），集合缺失的键回退到本表；
 * 后台「柚币配置」panel 改 delta/dailyLimit/enabled/remark 即时生效。
 */
const COIN_RULES = [
  /* ✅ 提审期唯一获取规则：每日首次登录 +1（其余获取规则一律关闭） */
  { key: 'daily_login',     name: '每日登录',           delta: 1,   type: 'earn', group: 'system',   dailyLimit: 1, once: false, enabled: true,  remark: '每天首次登录发放 +1（当前唯一启用的获取规则）' },
  { key: 'active7',         name: '连续7天活跃激励',     delta: 20,  type: 'earn', group: 'system',   dailyLimit: 1, once: false, enabled: false, remark: '暂时关闭' },
  { key: 'share',           name: '转发分享',           delta: 3,   type: 'earn', group: 'task',     dailyLimit: 1, once: false, enabled: false, remark: '暂时关闭' },
  { key: 'invite_success',  name: '邀请成功',           delta: 30,  type: 'earn', group: 'task',     dailyLimit: 0, once: false, enabled: false, remark: '暂时关闭' },
  { key: 'verify',          name: '实名认证',           delta: 20,  type: 'earn', group: 'task',     dailyLimit: 1, once: true,  enabled: false, remark: '暂时关闭' },
  /* ⛔ 交易类：暂时不发柚币（数值保留，便于后续恢复） */
  { key: 'respond_success', name: '积极响应成功',        delta: 15,  type: 'earn', group: 'task',     dailyLimit: 0, once: false, enabled: false, remark: '暂时关闭（交易类不发币）' },
  { key: 'dazi_join',       name: '参与成团',           delta: 10,  type: 'earn', group: 'task',     dailyLimit: 0, once: false, enabled: false, remark: '暂不启用' },
  { key: 'dazi_host',       name: '组团成功（发起人）',   delta: 10,  type: 'earn', group: 'task',     dailyLimit: 0, once: false, enabled: false, remark: '暂不启用' },
  /* ⛔ 发布类：暂时不发柚币（数值保留，便于后续恢复） */
  { key: 'near_info',       name: '提供周边信息',         delta: 5,   type: 'earn', group: 'task',     dailyLimit: 0, once: false, enabled: false, remark: '暂时关闭（发布类不发币）' },
  { key: 'publish_feed',    name: '发动态',            delta: 1,   type: 'earn', group: 'publish',  dailyLimit: 5, once: false, enabled: false, remark: '暂时关闭（发布类不发币）' },
  { key: 'publish_swap',    name: '发布置换贴',          delta: 1,   type: 'earn', group: 'publish',  dailyLimit: 5, once: false, enabled: false, remark: '暂时关闭（发布类不发币）' },
  { key: 'publish_want',    name: '发布求物贴',          delta: 1,   type: 'earn', group: 'publish',  dailyLimit: 5, once: false, enabled: false, remark: '暂时关闭（发布类不发币）' },
  { key: 'publish_dazi',    name: '发布组团帖',          delta: -3,  type: 'cost', group: 'publish',  dailyLimit: 0, once: false, enabled: false, remark: '暂不启用' },
  /* ✅ 兑换消耗保持启用：礼品按定价扣币（否则「柚币兑换」无法使用） */
  { key: 'exchange_gift',   name: '兑换礼品',           delta: 0,   type: 'cost', group: 'exchange', dailyLimit: 0, once: false, enabled: true,  remark: '按礼品定价扣减' },
  { key: 'merchant_coupon', name: '兑换商家权益',         delta: 0,   type: 'cost', group: 'exchange', dailyLimit: 0, once: false, enabled: false, remark: '接口预留' }
];

/**
 * 发布消耗规则键 → 发布域映射（保留空映射备用；当前发布奖励走 grant，不扣币）。
 * D5 降级：publish_dazi enabled=false，一期找搭子发布不扣币。
 */
/* 发布消耗映射：全部置空 = 发布免费（发布奖励改由 publish_* 规则 grant 发放） */
const PUBLISH_COST_RULES = {
  feed: '',
  goods: '',
  want: ''
};

/* ---------------- 行为与交易埋点（V2-plan.2 D5 分流） ---------------- */

/**
 * 用户行为埋点白名单（user_actions 集合的 action 字段，13 种）。
 * 事实源：需求文档/index1.html 数据看板「活跃行为分布」actionDist 的 13 个键。
 * track.act 只收清单内的行为名；客户端 utils/action.js 的 act() 也从这里取。
 */
const USER_ACTION_NAMES = [
  'publish_swap',   // 发布置换贴
  'publish_want',   // 发布求物贴
  'publish_feed',   // 发布动态
  'publish_near',   // 投稿周边信息
  'publish_dazi',   // 发布找搭子（二期）
  'like',           // 点赞
  'collect',        // 收藏
  'comment',        // 评论
  'follow',         // 关注
  'chat',           // 私聊
  'share',          // 转发分享
  'verify',         // 实名提交
  'deal_order'      // 成交订单
];

/** 交易漏斗业务域（trade_events.biz）：置换 / 找搭子 */
const BIZ_KINDS = ['swap', 'dazi'];

/** 交易漏斗步骤（trade_events.event）：发起/参与/退出/成功/失败 */
const TRADE_STEPS = ['create', 'join', 'quit', 'success', 'fail'];

/* ---------------- 首页与找搭子（dev-plan-v2 P3/P5/P9） ---------------- */

/**
 * 埋点事件名白名单（dev-plan-v2 P9：19 个事件名蛇形小写，后台展示 11 项）。
 * track 云函数只接受清单内的事件，客户端埋点也只能从这里取，
 * 防止页面随手起名字把 stats 集合写成垃圾场。
 * V2-plan.2 追加：invite_view（邀请页浏览）/ invite_share（邀请页转发）。
 */
const TRACK_EVENTS = [
  'app_launch',      // P2 启动
  'register_done',   // P2 注册完成
  'home_seg',        // P3 首页四段切换
  'banner_click',    // P3 轮播点击
  'feed_view',       // P3 动态详情浏览
  'news_view',       // P3 资讯详情浏览
  'userhome_view',   // P3 TA 的主页浏览
  'page_view',       // P3 页面浏览（通用）
  'swap_view',       // P4 闲置详情浏览
  'want_view',       // P4 求物详情浏览
  'want_apply',      // P4 发起置换申请
  'publish_submit',  // P4 发布提交
  'neighbor_tab',    // P4 邻里帮板块切换
  'dazi_view',       // P5 搭子详情浏览
  'msg_send',        // P6 消息发送
  'verify_submit',   // P7 实名提交
  'report',          // P7 报错提交
  'invite_view',     // V2-plan.2 邀请页浏览
  'invite_share'     // V2-plan.2 邀请页转发
];

/** 社区资讯 4 分类（dev-plan-v2 P9 资讯管理） */
const NEWS_CATS = ['商家', '街道', '物业', '政府'];

/** 找搭子 7 分类（dev-plan-v2 P5：原型 emoji 匹配落地为 cat 字段精确匹配；原型 daziCats 去「全部」后的 7 项，P5 较 _shared 旧版补「拼车出行」「其他」） */
const DAZI_CATS = ['运动健身', '遛娃亲子', '饭搭子', '学习备考', '拼车出行', '宠物', '其他'];

/* ================= P6 消息中心（dev-plan-v2 §3 P6） ================= */

/**
 * 非申请类会话种类（convs 集合 kind 字段）：
 * swap=置换私聊（goods/want 详情「私聊」入口）/ greet=邻居打招呼（user-home）/
 * dazi=搭子咨询（dazi-detail）/ sys=系统通知（柚安觅小助手，每用户一条）
 * 申请派生会话不落 convs（session_id='S_'+apply_id 由 messages 派生）。
 */
const CONV_KINDS = ['swap', 'greet', 'dazi', 'sys'];

/** 会话种类 → 消息中心分类（messages 页 msgCats chips 与 listSessions 的 cat 字段） */
const CONV_CAT_TEXT = {
  swap: '闲置置换',
  greet: '互动消息',
  dazi: '找搭子',
  sys: '系统通知'
};

/** 消息中心分类 chips（原型 msgCats 5 项，index1.html L241） */
const MSG_CATS = ['全部', '互动消息', '闲置置换', '找搭子', '系统通知'];

/** 找搭子分类 → emoji + 块色（无图封面占位，原型 daziData img/g 的系统收敛；色值取原型 C 表同族浅色） */
const DAZI_ICONS = {
  '运动健身': { ic: '🏸', bg: '#EAF6EF' },
  '遛娃亲子': { ic: '👶', bg: '#EAF6EF' },
  '饭搭子': { ic: '🍲', bg: '#F8ECEC' },
  '学习备考': { ic: '📖', bg: '#EAF3FA' },
  '拼车出行': { ic: '🚗', bg: '#EFECF9' },
  '宠物': { ic: '🐕', bg: '#EAF6EF' },
  '其他': { ic: '🎯', bg: '#F3F4F6' }
};

/** 小区新鲜事 8 分类（dev-plan-v2 P3 homeFeedSec：feedCats 去「全部」后的基础分类） */
const FEED_CATS = ['美食', '美妆', '健身', '宠物', '亲子', '家居', '数码', '公益'];

/** 资讯分类 → emoji + 块色（原型 newsIcons 10 类按系统 7 分类收敛；色值取原型 C 表同族浅色） */
const NEWS_ICONS = {
  '商家': { ic: '🏪', bg: '#EAF6EF' },
  '街道': { ic: '🏛️', bg: '#F3F4F6' },
  '物业': { ic: '🏢', bg: '#EAF3FA' },
  '政府': { ic: '📢', bg: '#F8ECEC' },
  '停车场': { ic: '🅿️', bg: '#EAF6EF' },
  '公厕': { ic: '🚻', bg: '#EAF3FA' },
  '加油站': { ic: '⛽', bg: '#F8ECEC' }
};

/** 周边设施类（原型 NEAR：资讯详情展示「一键导航」的固定集合） */
const NEAR_CATS = ['停车场', '公厕', '加油站'];

/**
 * 「我要提供周边信息」的 7 类信息类型（dev-plan-v2 §3 P8，原型 publishNearby L1354）。
 * 落库到 news.info_type 原样保存；news.cat 由 NEARBY_TO_CAT 映射到资讯栏分类。
 */
const NEARBY_TYPES = ['商家', '停车场', '公共卫生间', '加油站', '学校', '医疗', '其他'];

/**
 * 投稿类型 → 资讯栏分类（news.cat）映射：公开列表 tab 仍按 NEWS_CATS 4 分类展示，
 * P9 资讯管理契约不变。学校/医疗/其他归「街道」（社区周边公共服务综合）。
 */
const NEARBY_TO_CAT = {
  '商家': '商家',
  /* 停车场/公厕/加油站 暂不作为独立资讯分类，统一归「街道」（周边公共服务） */
  '停车场': '街道',
  '公共卫生间': '街道',
  '加油站': '街道',
  '学校': '街道',
  '医疗': '街道',
  '其他': '街道'
};

/** 动态分类 → emoji + 块色（feeds 无图时瀑布流占位块；原型 feedData img/g 的系统收敛） */
const FEED_ICONS = {
  '美食': { ic: '🍜', bg: '#EAF6EF' },
  '美妆': { ic: '💄', bg: '#FBEAF0' },
  '健身': { ic: '💪', bg: '#EAF6EF' },
  '宠物': { ic: '🐱', bg: '#F8ECEC' },
  '亲子': { ic: '👶', bg: '#EAF6EF' },
  '家居': { ic: '🛋️', bg: '#EFECF9' },
  '数码': { ic: '💻', bg: '#EAF3FA' },
  '公益': { ic: '🌱', bg: '#EAF6EF' }
};

/** Banner 投放位（dev-plan-v2 P9 Banner 配置） */
const BANNER_POS = ['home', 'swap', 'dazi'];

/** Banner 跳转类型：none 仅展示 / page 跳页面 / video 视频 */
const BANNER_TYPES = ['none', 'page', 'video'];

/** 热心邻居榜时间范围 4 档（原型 HOT_RANGES；value 对齐 coin.rank 的 range 入参） */
const HOT_RANGES = [
  { value: 'week', label: '近一周' },
  { value: 'month', label: '近30天' },
  { value: 'half', label: '半年内' },
  { value: 'year', label: '今年' }
];

/** 荣誉滚动墙上墙人数：随时间范围递增（原型 RANGE_WN） */
const RANGE_WN = { week: 16, month: 22, half: 27, year: 30 };

/**
 * 身份标签四色映射（原型 ROLE_BADGE）。cls 取 styles/common.wxss 真实存在的 tag 色类，
 * base 伪键 cls 留空落 .tag 基础灰底。
 * base 是伪键：role=user 且 verified=0 时按「未实名」展示，verified 非 0 走实际 role。
 * P7 新增 owner：实名审核通过后的身份标签（仅展示语义，权限判据仍是 verified）。
 */
const ROLE_BADGE = {
  base:           { label: '未实名',     cls: '' },
  user:           { label: '实名用户',   cls: 'tag-info' },
  owner:          { label: '实名业主',   cls: 'tag-info' },
  /* 唯一对外展示的业主角标：仅业主认证通过时出现 */
  ownerVerified:  { label: '已认证业主', cls: 'tag-warn' },
  none:           { label: '',          cls: '' },
  host:           { label: '社区主理人', cls: 'tag-primary' },
  property_admin: { label: '物业管理员', cls: 'tag-warn' },
  super_admin:    { label: '平台管理员', cls: 'tag-warn' }
};

const RADIUS_OPTIONS = [1, 2, 3];

const SORT_OPTIONS = [
  { value: 'time_desc', label: '最新发布' },
  { value: 'time_asc', label: '最早发布' },
  { value: 'distance_asc', label: '距离最近' }
];

/** 发布类型选项（闲置帖）：旧发布页仍只支持置换 / 出售，新 publish-swap 走三模式卡片 */
const GOODS_TYPE_OPTIONS = [
  { value: GOODS_TYPE.EXCHANGE, label: '置换（以物换物）' },
  { value: GOODS_TYPE.SALE, label: '闲置出售' }
];

/** 求物类型选项（求物帖） */
const WANT_TYPE_OPTIONS = [
  { value: WANT_TYPE.EXCHANGE, label: '以物换物' },
  { value: WANT_TYPE.PURCHASE, label: '不置换，当面购买' }
];

/* ---------------- 页面提示文案（附录C，后台可覆盖） ---------------- */
const TEXTS = {
  homeSafety: '本模块仅信息展示，交易请在公共区域当面验货，请勿线上转账，交易风险自行承担。',
  publishDisclaimer: '本人确认所发布信息真实，同意平台仅提供信息撮合服务，线下交割风险自行承担。',
  chatSafety: '请勿脱离平台转账，建议在公共区域面交，谨防诈骗。',
  locationTip: '需要获取您的位置，用于展示周边闲置，开启定位后才可发布帖子。',
  confirmDeal: '请确认双方已当面完成物品交换，平台不参与实物交割。',
  forbidden: '您发布的内容存在违禁或违规信息，已被拦截，请修改后重新提交。',
  moduleClosed: '模块维护中，暂时无法使用，请稍后再试。',
  needPhone: '完成手机号校验后即可发布与申请置换。',
  dailyLimit: '今日发布次数已达上限，请明天再试。',
  faceToFace: '优先选择公共场所面交，禁止入户交易。',
  verifyTip: '实名信息由平台加密存储，仅用于社区信任体系与纠纷追溯；你可在「我的 → 个人信息设置」随时申请注销。',
  exchangeShip: '柚币可兑换公司定制礼品。兑换后客服会在 24 小时内联系你确认收货信息。'
};

/* ---------------- 数量与长度上限 ---------------- */
const LIMITS = {
  PAGE_SIZE: 20,
  MAX_GOODS_IMAGES: 9,
  MAX_WANT_IMAGES: 6,
  MAX_EVAL_IMAGES: 9,
  MAX_REPORT_IMAGES: 3,
  TITLE_MAX: 30,
  DESC_MAX: 500,
  DEFECT_MAX: 200,
  WANT_ITEM_MAX: 60,
  MESSAGE_MAX: 100,
  APPLY_MESSAGE_MAX: 100,
  REMARK_MAX: 200,
  DEFAULT_MAX_RADIUS: 3,
  DEFAULT_DAILY_PUBLISH_LIMIT: 5,
  MAX_COMMUNITIES: 3,
  /* ---- P7 实名认证 / 浏览记录 ---- */
  REAL_NAME_MAX: 20,
  ID_CARD_MAX: 18,
  BUILDING_MAX: 50,
  VERIFY_REMARK_MAX: 100,
  HISTORY_MAX: 50,
  /* ---- P8 周边信息投稿 ---- */
  NEARBY_IMAGES_MAX: 6,   // 现场照片上限（原型 publishNearby 0/6）
  NEARBY_HOURS_MAX: 30,   // 营业/开放时间长度
  NEARBY_FEE_MAX: 30,     // 价格/费用长度
  NEARBY_TEL_MAX: 20      // 联系电话长度（选填）
};

/* ---------------- 小区主数据 ---------------- */
/**
 * 小区清单的事实源是 docs/西安-二手房小区数据.csv，经 scripts/build-communities.js 产出：
 *   mock-data/communities.js      300 条子集（20 区县各 15 条，本地演示用）
 *   docs/import/communities.json  10263 条全量（云开发控制台导入 communities 集合）
 * community_id 就是 CSV 的「小区编号」，逐字一致，不建映射表。
 */
const COMMUNITY = {
  /** 兜底小区：登录建档、发布时用户尚未绑定小区都用它（太和广场 · 碑林 · 南大街，钟楼一带） */
  DEFAULT_ID: '951968',
  /**
   * 定位检索半径上限（km）。LBS 走 3×3 网格（gridKey 0.01° ≈ 1km）收窄候选集，
   * 再大的半径会超出网格覆盖范围，且候选集会撞 findAll 的 1000 条上限。
   */
  MAX_RADIUS_KM: 1.5,
  /** ids 批量反查上限，防止前端把整份清单塞进 query */
  IDS_MAX: 50
};

/** module_exchange_config 表默认配置（模拟模式初始化写入） */
const DEFAULT_CONFIG = [
  { config_key: 'run_mode', config_value: 'simulate', remark: '身份模式：simulate 模块自持 / host 由 app.globalData 注入' },
  { config_key: 'api_mode', config_value: 'mock', remark: '数据源：mock 本地模拟 / cloud 微信云开发' },
  { config_key: 'module_switch', config_value: '1', remark: '模块总开关：1 开启 0 关闭' },
  { config_key: 'max_daily_publish', config_value: '15', remark: '每日发布总条数上限（闲置+求物合并计数）' },
  { config_key: 'max_radius', config_value: '3', remark: '最大曝光半径，不可超过 3km' },
  { config_key: 'gray_community_ids', config_value: '', remark: '灰度小区ID，空表示全部开放' },
  { config_key: 'push_mode', config_value: 'auto', remark: 'IM 实时通道：auto 自动 / watch 实时（云数据库 watch）/ poll 增量轮询' },
  { config_key: 'socket_url', config_value: '', remark: 'IM 长连接地址，留空则不建长连接、直接走增量轮询' },
  { config_key: 'poll_interval', config_value: '5000', remark: '长连接不可用时的增量轮询间隔（毫秒）' },
  { config_key: 'mock_auto_reply', config_value: '1', remark: '模拟数据源自动回复：1 开启（本地验证实时推送用）' },
  { config_key: 'text_home_safety', config_value: TEXTS.homeSafety, remark: '首页顶部安全提示' },
  { config_key: 'text_publish_disclaimer', config_value: TEXTS.publishDisclaimer, remark: '发布页免责勾选文案' },
  { config_key: 'text_chat_safety', config_value: TEXTS.chatSafety, remark: 'IM 顶部风险提示' },
  { config_key: 'text_location_tip', config_value: TEXTS.locationTip, remark: '定位权限提示' },
  { config_key: 'text_confirm_deal', config_value: TEXTS.confirmDeal, remark: '成交确认弹窗文案' },
  { config_key: 'text_forbidden', config_value: TEXTS.forbidden, remark: '违禁违规拦截提示' },
  { config_key: 'text_verify_tip', config_value: TEXTS.verifyTip, remark: '实名认证页信息用途提示' },
  { config_key: 'text_exchange_ship', config_value: TEXTS.exchangeShip, remark: '柚币商城发货时效提示' }
  /* ⚠️ V2-plan.2 决策 D6：柚币奖励/消耗的数值配置已整体迁出 configs，
      落到独立的 coin_rules 集合（15 条规则，后台「柚币配置」panel 可改）。
      旧 coin_verify_reward / coin_nearby_reward / coin_report_reward /
      coin_feed_reward / coin_deal_reward 五个键已废弃删除，
      业务侧一律经 coin.grant(rule) / coin.spend(rule) 按规则键记账。 */
];

/* ---------------- 阶段功能开关 ----------------
 * 第一阶段（M1）合同范围外，甲方要求先关闭，第二阶段合同签订后再放开：
 *   FOLLOW_LIST   我的关注 / 粉丝列表入口（页面、接口代码保留，仅隐藏入口）
 *   GLOBAL_SEARCH 首页全局搜索入口（搜索页、utils/global-search.js 保留）
 * 放开时把对应项改成 true 即可，业务代码无需改动。
 */
const FEATURE = {
  FOLLOW_LIST: false,
  GLOBAL_SEARCH: true
};

/* ---------------- 页面路由 ----------------
 * dev-plan-v2 §0 决策 D1：置换页已提升为主包页，放弃 independent 分包，
 * 原「宿主对接契约 HOST_CONTRACT」跨包传参机制作废，身份统一走 app.globalData + store。
 * 主包页（pages/swap-*、pages/chat）10 个 + subpackage_me 普通分包 10 个。
 */
const ROUTE = {
  /* ---- 主包 ---- */
  register: '/pages/register/register',
  communityAdd: '/pages/community-add/community-add',
  index: '/pages/swap-index/swap-index',
  /* 登录入口统一指向 register：手机号快捷登录（getPhoneNumber，不发短信验证码）+ 选小区；
     swap-login 的验证码表单已停用，勿再改回此处 */
  login: '/pages/register/register',
  chatList: '/pages/swap-chat-list/swap-chat-list',
  publishGoods: '/pages/swap-publish-goods/swap-publish-goods',
  publishWant: '/pages/swap-publish-want/swap-publish-want',
  goodsDetail: '/pages/swap-goods-detail/swap-goods-detail',
  wantDetail: '/pages/swap-want-detail/swap-want-detail',
  /* 确认交易：详情页「我要买/我要租/我要送」与聊一聊「我想要」的统一落单页（原型 orderConfirm） */
  orderConfirm: '/pages/order-confirm/order-confirm',
  apply: '/pages/swap-apply/swap-apply',
  chat: '/pages/chat/chat',

  /* ---- 主包：P3 首页四段 + custom-tab-bar（dev-plan-v2 §3）---- */
  home: '/pages/home/home',
  search: '/pages/search/search',
  neighbor: '/pages/neighbor/neighbor',
  messages: '/pages/messages/messages',
  /* 柚安觅小助手：系统通知列表（只读通知中心，不提供聊天输入） */
  notice: '/pages/notice-list/notice-list',
  profile: '/pages/profile/profile',
  newsDetail: '/pages/news-detail/news-detail',
  feedDetail: '/pages/feed-detail/feed-detail',
  giftDetail: '/pages/gift-detail/gift-detail',
  userHome: '/pages/user-home/user-home',
  publishFeed: '/pages/publish-feed/publish-feed',
  publishNearby: '/pages/publish-nearby/publish-nearby',
  publishSwap: '/pages/publish-swap/publish-swap',
  publishDazi: '/pages/publish-dazi/publish-dazi',
  daziDetail: '/pages/dazi-detail/dazi-detail',

  /* ---- subpackage_me 普通分包 ---- */
  followList: '/subpackage_me/pages/follow-list/follow-list',
  agreement: '/subpackage_me/pages/agreement/agreement',
  audit: '/subpackage_me/pages/audit/audit',
  applyManage: '/subpackage_me/pages/apply-manage/apply-manage',
  myPosts: '/subpackage_me/pages/my-posts/my-posts',
  myFeeds: '/subpackage_me/pages/my-feeds/my-feeds',
  myApplies: '/subpackage_me/pages/my-applies/my-applies',
  orders: '/subpackage_me/pages/orders/orders',
  evaluate: '/subpackage_me/pages/evaluate/evaluate',
  evaluateList: '/subpackage_me/pages/evaluate-list/evaluate-list',
  favorites: '/subpackage_me/pages/favorites/favorites',
  report: '/subpackage_me/pages/report/report',

  /* ---- subpackage_me：P3 资讯列表 / 柚币商城 / 管理台占位 ---- */
  news: '/subpackage_me/pages/news/news',
  exchange: '/subpackage_me/pages/exchange/exchange',
  /* 热心邻居榜（原首页板块，现入口在「我的」） */
  rank: '/subpackage_me/pages/rank/rank',
  myExchanges: '/subpackage_me/pages/my-exchanges/my-exchanges',
  manage: '/subpackage_me/pages/manage/manage',

  /* ---- subpackage_me：P7 我的 + 柚币 + 实名（dev-plan-v2 §3 L214-222）---- */
  verify: '/subpackage_me/pages/verify/verify',
  ownerVerify: '/subpackage_me/pages/owner-verify/owner-verify',
  coinLog: '/subpackage_me/pages/coin-log/coin-log',
  service: '/subpackage_me/pages/service/service',
  settings: '/subpackage_me/pages/settings/settings',
  about: '/subpackage_me/pages/about/about',
  history: '/subpackage_me/pages/history/history',
  myNearby: '/subpackage_me/pages/my-nearby/my-nearby',

  /* ---- subpackage_me：V2-plan.2 邀请裂变（第 39 视图，原型 index.html L1136）---- */
  invite: '/subpackage_me/pages/invite/invite'
};

module.exports = {
  IDENTITY_MODE,
  API_MODE,
  API_MODES,
  FEATURE,
  AUDIT_MODE,
  IM_DISABLED,
  PUSH_MODE,
  CLOUD,
  LOCAL_RUNTIME,
  REALTIME,
  GOODS_TYPE,
  GOODS_TYPE_TEXT,
  GOODS_TYPE_OPTIONS,
  WANT_TYPE,
  WANT_TYPE_TEXT,
  WANT_TYPE_OPTIONS,
  GOODS_STATUS,
  WANT_STATUS,
  STATUS_TEXT,
  STATUS_TAG,
  AUDIT_STATUS,
  AUDIT_STATUS_TEXT,
  VERIFY_STATUS,
  VERIFY_STATUS_TEXT,
  APPLY_STATUS,
  APPLY_STATUS_TEXT,
  REPORT_STATUS,
  REPORT_STATUS_TEXT,
  REPORT_TYPES,
  REPORT_TARGET_TYPES,
  CONTROL_TYPE,
  CONTROL_TYPE_TEXT,
  CONTROL_STATUS,
  CREDIT,
  CREDIT_TEXT,
  CATEGORY_OPTIONS,
  CONDITION_OPTIONS,
  COIN_RULES,
  PUBLISH_COST_RULES,
  USER_ACTION_NAMES,
  BIZ_KINDS,
  TRADE_STEPS,
  TRACK_EVENTS,
  NEWS_CATS,
  DAZI_CATS,
  DAZI_ICONS,
  CONV_KINDS,
  CONV_CAT_TEXT,
  MSG_CATS,
  FEED_CATS,
  BANNER_POS,
  BANNER_TYPES,
  HOT_RANGES,
  RANGE_WN,
  ROLE_BADGE,
  NEWS_ICONS,
  NEAR_CATS,
  NEARBY_TYPES,
  NEARBY_TO_CAT,
  FEED_ICONS,
  RADIUS_OPTIONS,
  SORT_OPTIONS,
  TEXTS,
  LIMITS,
  COMMUNITY,
  DEFAULT_CONFIG,
  ROUTE
};
