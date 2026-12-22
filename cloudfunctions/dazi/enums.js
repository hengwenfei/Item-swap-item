/*
 * 云函数侧业务枚举与集合名
 *
 * ❗ 本文件由 scripts/sync-cloud-lib.js 自动生成，不要手改。
 * 唯一事实源：core/config.js
 * 重新生成：node scripts/sync-cloud-lib.js
 *
 * 集合名取 COLL（源：CLOUD.coll），云函数内一律用 lib.coll(键名) 访问，
 * 不写硬编码字符串，避免集合改名时漏改。
 */
const COLL = {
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
  invites: 'invites',
  shares: 'shares',
  referrals: 'referrals',
  coinRules: 'coin_rules',
  userActions: 'user_actions',
  tradeEvents: 'trade_events',
  smsCodes: 'sms_codes'
};

const GOODS_TYPE = {
  EXCHANGE: 'exchange',
  SALE: 'sale',
  RENT: 'rent',
  GIVE: 'give'
};
const WANT_TYPE = {
  EXCHANGE: 'exchange',
  PURCHASE: 'purchase'
};
const GOODS_STATUS = {
  PENDING_AUDIT: 'pending_audit',
  OPEN: 'open',
  APPLYING: 'applying',
  NEGOTIATING: 'negotiating',
  DONE: 'done',
  OFFLINE: 'offline',
  REJECTED: 'rejected'
};
const WANT_STATUS = {
  PENDING_AUDIT: 'pending_audit',
  VALID: 'valid',
  NEGOTIATING: 'negotiating',
  DONE: 'done',
  OFFLINE: 'offline',
  REJECTED: 'rejected'
};
const AUDIT_STATUS = {
  PENDING: 'pending',
  MACHINE_REJECT: 'machine_reject',
  PASS: 'pass',
  MANUAL_REJECT: 'manual_reject'
};
const APPLY_STATUS = {
  PENDING: 'pending',
  AGREED: 'agreed',
  REJECTED: 'rejected',
  CANCELED: 'canceled',
  DONE: 'done'
};
const REPORT_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  HANDLED: 'handled',
  ARCHIVED: 'archived'
};
const CONTROL_TYPE = {
  LIMIT_PUBLISH: 'limit_publish',
  BAN: 'ban'
};
const CONTROL_STATUS = {
  EFFECTIVE: 'effective',
  RELEASED: 'released',
  EXPIRED: 'expired'
};
const CREDIT = {
  GOOD: 'good',
  VIOLATION: 'violation',
  LIMITED: 'limited'
};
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
const REPORT_TARGET_TYPES = [
  'goods',
  'want',
  'user',
  'message',
  'news',
  'feed',
  'dazi'
];
const CATEGORY_OPTIONS = [
  '家具家居',
  '数码电子',
  '母婴玩具',
  '图书文具',
  '服饰鞋包',
  '运动户外',
  '厨具餐具',
  '绿植园艺',
  '日用百货',
  '美妆个护',
  '其他'
];
const CONDITION_OPTIONS = [
  '全新',
  '几乎全新',
  '轻微使用',
  '明显瑕疵',
  '破损'
];
const TRACK_EVENTS = [
  'app_launch',
  'register_done',
  'home_seg',
  'banner_click',
  'feed_view',
  'news_view',
  'userhome_view',
  'page_view',
  'swap_view',
  'want_view',
  'want_apply',
  'publish_submit',
  'neighbor_tab',
  'dazi_view',
  'msg_send',
  'verify_submit',
  'report',
  'invite_view',
  'invite_share'
];
const NEWS_CATS = [
  '商家',
  '街道',
  '物业',
  '政府'
];
const DAZI_CATS = [
  '运动健身',
  '遛娃亲子',
  '饭搭子',
  '学习备考',
  '拼车出行',
  '宠物',
  '其他'
];
const FEED_CATS = [
  '美食',
  '美妆',
  '健身',
  '宠物',
  '亲子',
  '家居',
  '数码',
  '公益'
];
const BANNER_POS = [
  'home',
  'swap',
  'dazi'
];
const BANNER_TYPES = [
  'none',
  'page',
  'video'
];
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
  REAL_NAME_MAX: 20,
  ID_CARD_MAX: 18,
  BUILDING_MAX: 50,
  VERIFY_REMARK_MAX: 100,
  HISTORY_MAX: 50,
  NEARBY_IMAGES_MAX: 6,
  NEARBY_HOURS_MAX: 30,
  NEARBY_FEE_MAX: 30,
  NEARBY_TEL_MAX: 20
};
const DEFAULT_CONFIG = [
  {
    config_key: 'run_mode',
    config_value: 'simulate',
    remark: '身份模式：simulate 模块自持 / host 由 app.globalData 注入'
  },
  {
    config_key: 'api_mode',
    config_value: 'mock',
    remark: '数据源：mock 本地模拟 / cloud 微信云开发'
  },
  {
    config_key: 'module_switch',
    config_value: '1',
    remark: '模块总开关：1 开启 0 关闭'
  },
  {
    config_key: 'max_daily_publish',
    config_value: '15',
    remark: '每日发布总条数上限（闲置+求物合并计数）'
  },
  {
    config_key: 'max_radius',
    config_value: '3',
    remark: '最大曝光半径，不可超过 3km'
  },
  {
    config_key: 'gray_community_ids',
    config_value: '',
    remark: '灰度小区ID，空表示全部开放'
  },
  {
    config_key: 'push_mode',
    config_value: 'auto',
    remark: 'IM 实时通道：auto 自动 / watch 实时（云数据库 watch）/ poll 增量轮询'
  },
  {
    config_key: 'socket_url',
    config_value: '',
    remark: 'IM 长连接地址，留空则不建长连接、直接走增量轮询'
  },
  {
    config_key: 'poll_interval',
    config_value: '5000',
    remark: '长连接不可用时的增量轮询间隔（毫秒）'
  },
  {
    config_key: 'mock_auto_reply',
    config_value: '1',
    remark: '模拟数据源自动回复：1 开启（本地验证实时推送用）'
  },
  {
    config_key: 'text_home_safety',
    config_value: '本模块仅信息展示，交易请在公共区域当面验货，请勿线上转账，交易风险自行承担。',
    remark: '首页顶部安全提示'
  },
  {
    config_key: 'text_publish_disclaimer',
    config_value: '本人确认所发布信息真实，同意平台仅提供信息撮合服务，线下交割风险自行承担。',
    remark: '发布页免责勾选文案'
  },
  {
    config_key: 'text_chat_safety',
    config_value: '请勿脱离平台转账，建议在公共区域面交，谨防诈骗。',
    remark: 'IM 顶部风险提示'
  },
  {
    config_key: 'text_location_tip',
    config_value: '需要获取您的位置，用于展示周边闲置，开启定位后才可发布帖子。',
    remark: '定位权限提示'
  },
  {
    config_key: 'text_confirm_deal',
    config_value: '请确认双方已当面完成物品交换，平台不参与实物交割。',
    remark: '成交确认弹窗文案'
  },
  {
    config_key: 'text_forbidden',
    config_value: '您发布的内容存在违禁或违规信息，已被拦截，请修改后重新提交。',
    remark: '违禁违规拦截提示'
  },
  {
    config_key: 'text_verify_tip',
    config_value: '实名信息由平台加密存储，仅用于社区信任体系与纠纷追溯；你可在「我的 → 个人信息设置」随时申请注销。',
    remark: '实名认证页信息用途提示'
  },
  {
    config_key: 'text_exchange_ship',
    config_value: '柚币可兑换公司定制礼品。兑换后客服会在 24 小时内联系你确认收货信息。',
    remark: '柚币商城发货时效提示'
  }
];
const COMMUNITY = {
  DEFAULT_ID: '951968',
  MAX_RADIUS_KM: 1.5,
  IDS_MAX: 50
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
const GOODS_TYPE_TEXT = {
  exchange: '置换',
  sale: '出售',
  rent: '出租',
  give: '赠送'
};
const WANT_TYPE_TEXT = {
  exchange: '求置换',
  purchase: '求购'
};
const AUDIT_STATUS_TEXT = {
  pending: '待人工复核',
  machine_reject: '机器初审驳回',
  pass: '审核通过',
  manual_reject: '人工驳回'
};
const APPLY_STATUS_TEXT = {
  pending: '待处理',
  agreed: '已交付',
  rejected: '已婉拒',
  canceled: '已取消',
  done: '已完成'
};
const REPORT_STATUS_TEXT = {
  pending: '待处理',
  processing: '处理中',
  handled: '已处理',
  archived: '已归档'
};
const CONTROL_TYPE_TEXT = {
  limit_publish: '临时限制发布',
  ban: '模块永久封禁'
};
const CREDIT_TEXT = {
  good: '信用良好',
  violation: '有违规记录',
  limited: '已被限制'
};
const CONV_KINDS = [
  'swap',
  'greet',
  'dazi',
  'sys'
];
const CONV_CAT_TEXT = {
  swap: '闲置置换',
  greet: '互动消息',
  dazi: '找搭子',
  sys: '系统通知'
};
const VERIFY_STATUS = {
  NONE: 0,
  PENDING: 1,
  PASSED: 2,
  REJECTED: 3
};
const VERIFY_STATUS_TEXT = {
  '0': '未提交',
  '1': '审核中',
  '2': '已实名',
  '3': '未通过'
};
const NEARBY_TYPES = [
  '商家',
  '停车场',
  '公共卫生间',
  '加油站',
  '学校',
  '医疗',
  '其他'
];
const NEARBY_TO_CAT = {
  '商家': '商家',
  '停车场': '街道',
  '公共卫生间': '街道',
  '加油站': '街道',
  '学校': '街道',
  '医疗': '街道',
  '其他': '街道'
};
const COIN_RULES = [
  {
    key: 'daily_login',
    name: '每日登录',
    delta: 1,
    type: 'earn',
    group: 'system',
    dailyLimit: 1,
    once: false,
    enabled: true,
    remark: '每天首次登录发放 +1（当前唯一启用的获取规则）'
  },
  {
    key: 'active7',
    name: '连续7天活跃激励',
    delta: 20,
    type: 'earn',
    group: 'system',
    dailyLimit: 1,
    once: false,
    enabled: false,
    remark: '暂时关闭'
  },
  {
    key: 'share',
    name: '转发分享',
    delta: 3,
    type: 'earn',
    group: 'task',
    dailyLimit: 1,
    once: false,
    enabled: false,
    remark: '暂时关闭'
  },
  {
    key: 'invite_success',
    name: '邀请成功',
    delta: 30,
    type: 'earn',
    group: 'task',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '暂时关闭'
  },
  {
    key: 'verify',
    name: '实名认证',
    delta: 20,
    type: 'earn',
    group: 'task',
    dailyLimit: 1,
    once: true,
    enabled: false,
    remark: '暂时关闭'
  },
  {
    key: 'respond_success',
    name: '积极响应成功',
    delta: 15,
    type: 'earn',
    group: 'task',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '暂时关闭（交易类不发币）'
  },
  {
    key: 'dazi_join',
    name: '参与成团',
    delta: 10,
    type: 'earn',
    group: 'task',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '暂不启用'
  },
  {
    key: 'dazi_host',
    name: '组团成功（发起人）',
    delta: 10,
    type: 'earn',
    group: 'task',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '暂不启用'
  },
  {
    key: 'near_info',
    name: '提供周边信息',
    delta: 5,
    type: 'earn',
    group: 'task',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '暂时关闭（发布类不发币）'
  },
  {
    key: 'publish_feed',
    name: '发动态',
    delta: 1,
    type: 'earn',
    group: 'publish',
    dailyLimit: 5,
    once: false,
    enabled: false,
    remark: '暂时关闭（发布类不发币）'
  },
  {
    key: 'publish_swap',
    name: '发布置换贴',
    delta: 1,
    type: 'earn',
    group: 'publish',
    dailyLimit: 5,
    once: false,
    enabled: false,
    remark: '暂时关闭（发布类不发币）'
  },
  {
    key: 'publish_want',
    name: '发布求物贴',
    delta: 1,
    type: 'earn',
    group: 'publish',
    dailyLimit: 5,
    once: false,
    enabled: false,
    remark: '暂时关闭（发布类不发币）'
  },
  {
    key: 'publish_dazi',
    name: '发布组团帖',
    delta: -3,
    type: 'cost',
    group: 'publish',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '暂不启用'
  },
  {
    key: 'exchange_gift',
    name: '兑换礼品',
    delta: 0,
    type: 'cost',
    group: 'exchange',
    dailyLimit: 0,
    once: false,
    enabled: true,
    remark: '按礼品定价扣减'
  },
  {
    key: 'merchant_coupon',
    name: '兑换商家权益',
    delta: 0,
    type: 'cost',
    group: 'exchange',
    dailyLimit: 0,
    once: false,
    enabled: false,
    remark: '接口预留'
  }
];
const PUBLISH_COST_RULES = {
  feed: '',
  goods: '',
  want: ''
};
const USER_ACTION_NAMES = [
  'publish_swap',
  'publish_want',
  'publish_feed',
  'publish_near',
  'publish_dazi',
  'like',
  'collect',
  'comment',
  'follow',
  'chat',
  'share',
  'verify',
  'deal_order'
];
const BIZ_KINDS = [
  'swap',
  'dazi'
];
const TRADE_STEPS = [
  'create',
  'join',
  'quit',
  'success',
  'fail'
];

module.exports = {
  GOODS_TYPE: GOODS_TYPE,
  WANT_TYPE: WANT_TYPE,
  GOODS_STATUS: GOODS_STATUS,
  WANT_STATUS: WANT_STATUS,
  AUDIT_STATUS: AUDIT_STATUS,
  APPLY_STATUS: APPLY_STATUS,
  REPORT_STATUS: REPORT_STATUS,
  CONTROL_TYPE: CONTROL_TYPE,
  CONTROL_STATUS: CONTROL_STATUS,
  CREDIT: CREDIT,
  REPORT_TYPES: REPORT_TYPES,
  REPORT_TARGET_TYPES: REPORT_TARGET_TYPES,
  CATEGORY_OPTIONS: CATEGORY_OPTIONS,
  CONDITION_OPTIONS: CONDITION_OPTIONS,
  TRACK_EVENTS: TRACK_EVENTS,
  NEWS_CATS: NEWS_CATS,
  DAZI_CATS: DAZI_CATS,
  FEED_CATS: FEED_CATS,
  BANNER_POS: BANNER_POS,
  BANNER_TYPES: BANNER_TYPES,
  LIMITS: LIMITS,
  DEFAULT_CONFIG: DEFAULT_CONFIG,
  COMMUNITY: COMMUNITY,
  STATUS_TEXT: STATUS_TEXT,
  STATUS_TAG: STATUS_TAG,
  GOODS_TYPE_TEXT: GOODS_TYPE_TEXT,
  WANT_TYPE_TEXT: WANT_TYPE_TEXT,
  AUDIT_STATUS_TEXT: AUDIT_STATUS_TEXT,
  APPLY_STATUS_TEXT: APPLY_STATUS_TEXT,
  REPORT_STATUS_TEXT: REPORT_STATUS_TEXT,
  CONTROL_TYPE_TEXT: CONTROL_TYPE_TEXT,
  CREDIT_TEXT: CREDIT_TEXT,
  CONV_KINDS: CONV_KINDS,
  CONV_CAT_TEXT: CONV_CAT_TEXT,
  VERIFY_STATUS: VERIFY_STATUS,
  VERIFY_STATUS_TEXT: VERIFY_STATUS_TEXT,
  NEARBY_TYPES: NEARBY_TYPES,
  NEARBY_TO_CAT: NEARBY_TO_CAT,
  COIN_RULES: COIN_RULES,
  PUBLISH_COST_RULES: PUBLISH_COST_RULES,
  USER_ACTION_NAMES: USER_ACTION_NAMES,
  BIZ_KINDS: BIZ_KINDS,
  TRADE_STEPS: TRADE_STEPS,
  COLL: COLL
};
