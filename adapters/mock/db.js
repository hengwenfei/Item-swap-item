/**
 * Mock 数据层基础设施：以本地 Storage 模拟数据库表
 * 表结构与 docs/db-schema.sql 中 8 张核心业务表 + 3 张扩展表 1:1 对齐
 */
const storage = require('../../core/storage');
const util = require('../../core/util');

/** 表名 → 存储 key（云数据库集合名见 docs/cloud-collections.md，两侧一一对应） */
const TABLE = {
  USER: 'tbl_user',                 // 模块用户影子表（模拟模式自生成 / 宿主模式同步）→ users
  GOODS: 'tbl_goods',               // module_exchange_goods → idles
  WANT: 'tbl_want',                 // module_exchange_want → wants
  APPLY: 'tbl_apply',               // module_exchange_apply → applies
  RECORD: 'tbl_record',             // module_exchange_record → swap_records
  EVALUATE: 'tbl_evaluate',         // module_exchange_evaluate → evaluates
  REPORT: 'tbl_report',             // module_exchange_report → reports
  CONTROL: 'tbl_control',           // module_exchange_user_control → user_controls
  CONFIG: 'tbl_config',             // module_exchange_config → configs
  FAVORITE: 'tbl_favorite',         // module_exchange_favorite（扩展）→ collects
  MESSAGE: 'tbl_message',           // module_exchange_message（扩展）→ messages
  COMMUNITY: 'tbl_community',       // 小区主数据 → communities（P3 起种子入库，listCommunities 仍读 seed 常量）
  BANNER: 'tbl_banner',             // 轮播位 → banners
  NEWS: 'tbl_news',                 // 社区资讯 → news
  FEED: 'tbl_feed',                 // 小区新鲜事 → feeds
  GIFT: 'tbl_gift',                 // 柚币礼品 → gifts
  GIFT_EXCHANGE: 'tbl_gift_exchange', // 礼品兑换订单 → gift_exchanges
  COIN_LOG: 'tbl_coin_log',         // 柚币流水 → coin_logs
  FOLLOW: 'tbl_follow',             // 关注关系 → follows
  DAZI_POST: 'tbl_dazi_post',        // 找搭子帖 → dazi_posts（P5 落地组，主页五维统计已先查询）
  DAZI_COMMENT: 'tbl_dazi_comment',  // 找搭子评论 → dazi_comments（独立表，区别于 feeds 内嵌评论）
  CONV: 'tbl_conv',                  // 非申请类会话 → convs（P6：swap 私聊/greet 打招呼/dazi 咨询/sys 系统通知）
  INVITE: 'tbl_invite',              // 邀请码主数据 → invites（V2-plan.2：一人一码 / 后台渠道码）
  SHARE: 'tbl_share',                // 分享记录 → shares（预生成 shareId，好友打开归因）
  REFERRAL: 'tbl_referral',          // 邀请归因 → referrals（谁邀请了谁）
  COIN_RULE: 'tbl_coin_rule',        // 柚币规则覆盖 → coin_rules（后台改过的行，缺失回退内置默认）
  USER_ACTION: 'tbl_user_action',    // 行为埋点 → user_actions（后台「用户活跃」数据源）
  TRADE_EVENT: 'tbl_trade_event'     // 交易漏斗 → trade_events（后台「交易数据」数据源）
};

/** 模块全部存储 key，用于一键清理（整体移除不污染宿主） */
const MODULE_KEYS = Object.keys(TABLE).map(function (k) { return TABLE[k]; })
  .concat(['operation_logs', 'notifications', 'current_user', 'api_mode', 'seed_version', 'history']);

function all(name) {
  return storage.getTable(name);
}

function save(name, rows) {
  storage.setTable(name, rows || []);
}

function find(name, id) {
  const rows = all(name);
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].id) === String(id)) return rows[i];
  }
  return null;
}

function findOne(name, predicate) {
  const rows = all(name);
  for (let i = 0; i < rows.length; i++) {
    if (predicate(rows[i])) return rows[i];
  }
  return null;
}

function filter(name, predicate) {
  return all(name).filter(predicate || function () { return true; });
}

function count(name, predicate) {
  return filter(name, predicate).length;
}

/** 插入一行，自动补 id / create_time / update_time */
function insert(name, row, idPrefix) {
  const rows = all(name);
  const now = Date.now();
  const record = Object.assign({}, row);
  if (!record.id) record.id = util.genId(idPrefix || 'ROW');
  record.create_time = record.create_time || now;
  record.update_time = now;
  rows.push(record);
  save(name, rows);
  return record;
}

/** 按 id 更新，返回更新后的行；不存在返回 null */
function update(name, id, patch) {
  const rows = all(name);
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].id) === String(id)) {
      rows[i] = Object.assign({}, rows[i], patch, { update_time: Date.now() });
      save(name, rows);
      return rows[i];
    }
  }
  return null;
}

function remove(name, id) {
  const rows = all(name).filter(function (r) { return String(r.id) !== String(id); });
  save(name, rows);
}

/** 分页，返回 { list, total, page, pageSize, hasMore } */
function paginate(rows, page, pageSize) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const size = Math.max(1, parseInt(pageSize, 10) || 20);
  const total = rows.length;
  const start = (p - 1) * size;
  const list = rows.slice(start, start + size);
  return { list: list, total: total, page: p, pageSize: size, hasMore: start + list.length < total };
}

/**
 * 小区隔离判定（与 _shared/lib.js 的 inComm 同名同义，dev-plan-v2 §2.3 强约束③）。
 * 语义要点：**内容的 comms 为空 = 全小区可见**（banner、街道资讯等平台级内容不该限定小区）；
 * 查询侧不传 comm（管理视图）时一律放行。
 */
function inComm(row, comm) {
  if (!comm) { return true; }
  const arr = (row && row.comms) || [];
  return arr.length === 0 || arr.indexOf(comm) > -1;
}

/** 列表过滤的简写：rows.filter(r => inComm(r, comm)) */
function filterComm(rows, comm) {
  return (rows || []).filter(function (r) { return inComm(r, comm); });
}

/** 批量写入（种子数据初始化） */
function seed(name, rows) {
  save(name, rows || []);
}

/**
 * 用 tbl_user 最新昵称 / 头像 / 身份覆盖帖子快照。
 * 与 cloud _shared/lib.js 的 hydrateAuthors 同义：改昵称后历史内容实时同步。
 * 只覆盖展示字段，不动 user_id；内嵌评论同样回填。
 */
/** 已认证小区列表：verified_communities 事实源，存量按 owner_community_id 兜底
 *  （本地副本：db 是底层模块，反向 require user.js 会循环依赖，与 cloud 各函数
 *  目录各持一份 lib.js 同理） */
function ownerVerifiedComms(u) {
  if (!u) return [];
  if (Array.isArray(u.verified_communities)) {
    return u.verified_communities.map(String).filter(Boolean);
  }
  if (u.owner_verified === 1 || u.owner_verified === true) {
    const legacy = String(u.owner_community_id || u.community_id || '');
    return legacy ? [legacy] : [];
  }
  return [];
}

function hydrateAuthors(rows) {
  (rows || []).forEach(function (row) {
    if (!row) return;
    const u = row.user_id ? find(TABLE.USER, String(row.user_id)) : null;
    if (u) {
      row.nickName = u.nickName || row.nickName;
      row.avatar = u.avatar || row.avatar;
      row.role = u.role || row.role;
      row.verified = u.verified === 0 ? 0 : 1;
      /* 业主角标按「内容所属小区」判定（V4 按小区隔离，与 cloud lib.hydrateAuthors 同源）：
         帖子行是 community_id，动态行是 comms[0]；都取不到不展示，宁缺勿错 */
      row.owner_verified = ownerVerifiedComms(u)
        .indexOf(String(row.community_id || ((row.comms && row.comms[0]) || ''))) > -1 ? 1 : 0;
    }
    [].concat(row.comments || []).forEach(function (c) {
      const cu = c && c.user_id ? find(TABLE.USER, String(c.user_id)) : null;
      if (!cu) return;
      c.nickName = cu.nickName || c.nickName;
      c.avatar = cu.avatar || c.avatar;
    });
  });
  return rows;
}

/** 清空模块全部本地数据 */
function clearAll() {
  storage.clearModuleData(MODULE_KEYS);
}

module.exports = {
  TABLE: TABLE,
  MODULE_KEYS: MODULE_KEYS,
  all: all,
  save: save,
  find: find,
  findOne: findOne,
  filter: filter,
  count: count,
  insert: insert,
  update: update,
  remove: remove,
  paginate: paginate,
  inComm: inComm,
  filterComm: filterComm,
  hydrateAuthors: hydrateAuthors,
  seed: seed,
  clearAll: clearAll
};
