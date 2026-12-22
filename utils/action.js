/**
 * 行为与交易埋点客户端入口（V2-plan.2 D5 分流，dev-plan-v2 §P9 埋点）
 *
 * 与 core/cloud.js 的 track()（stats 事件流）分属三条通道：
 *   act()   → user_actions（13 种行为白名单，后台「用户活跃」panel 数据源）
 *   trade() → trade_events（swap/dazi × create/join/quit/success/fail，
 *             后台「交易数据」漏斗数据源）
 *
 * 签名与 dev-plan-v2 L311 一致：act(action, targetType, targetId) /
 * trade(biz, bizId, event)，均为 fire-and-forget。
 *
 * 设计约束：
 *  1. 白名单校验前置：USER_ACTION_NAMES / BIZ_KINDS / TRADE_STEPS 之外的
 *     名称直接丢弃并 console.warn —— 与云函数 track.act / track.trade 的
 *     服务端卡口同口径，避免客户端把非法行为名打到云函数再浪费一次往返。
 *  2. 永不阻塞业务：失败不弹窗不 reject（埋点丢失可接受，
 *     与 core/cloud.js track() 同原则），返回 Promise 恒 resolve。
 *  3. 不经 adapters/index.js：track 无客户端 ROUTES（check-cloud-routes 中
 *     track.report/act/trade 属页面直连通道），cloud 走 cloud.call，
 *     mock 落 db 表 tbl_user_action / tbl_trade_event（供冒烟脚本断言）。
 *  4. mock 侧 openid 存 store.getUserId()（模拟态身份），字段名与云侧对齐，
 *     db.insert 自动补 id / create_time，与云函数 lib.add 的行为一致。
 */
const config = require('../core/config');
const store = require('../core/store');
const cloud = require('../core/cloud');

const ACTS = config.USER_ACTION_NAMES;
const BIZ_KINDS = config.BIZ_KINDS;
const STEPS = config.TRADE_STEPS;

/** 自由文本字段截断上限（与 track 云函数的 ID_MAX 同口径，防流水表被当对象存储用） */
const ID_MAX = 64;

/** 白名单外的名称：warn 一次即丢弃，不影响调用方 */
function drop(name, kind) {
  console.warn('[action] 未知的' + kind + '埋点：' + (name || '(空)'));
  return Promise.resolve(false);
}

/**
 * 行为埋点 → user_actions。
 * @param {string} action      行为名，必须在 USER_ACTION_NAMES（13 种）内
 * @param {string} [targetType] 对象类型（feed/goods/want/dazi/news/user...），可空
 * @param {string} [targetId]   对象 id，可空（如 verify 无对象）；超 64 字符截断
 * @returns {Promise<boolean>} 永不 reject；true=已受理
 */
function act(action, targetType, targetId) {
  if (ACTS.indexOf(action) === -1) { return drop(action, '行为'); }
  const tType = String(targetType || '').slice(0, ID_MAX);
  const tId = String(targetId || '').slice(0, ID_MAX);

  if (store.isMockApi()) {
    const db = require('../adapters/mock/db');
    db.insert(db.TABLE.USER_ACTION, {
      openid: store.getUserId() || '',
      action: action,
      targetType: tType,
      targetId: tId,
      ts: Date.now()
    });
    return Promise.resolve(true);
  }
  return cloud.call('track', 'track.act', {
    act: action,
    targetType: tType,
    targetId: tId,
    ts: Date.now()
  }).then(function (res) { return !!res.ok; });
}

/**
 * 交易漏斗埋点 → trade_events。
 * @param {string} biz    业务域：swap / dazi（BIZ_KINDS）
 * @param {string} bizId  业务主键（置换申请/成交记录/搭子帖 id），
 *                        云侧必填（漏斗按 bizId 去重），此处置空即丢弃
 * @param {string} event  漏斗步骤：create / join / quit / success / fail
 * @returns {Promise<boolean>} 永不 reject；true=已受理
 */
function trade(biz, bizId, event) {
  if (BIZ_KINDS.indexOf(biz) === -1) { return drop(biz, '交易业务域'); }
  if (STEPS.indexOf(event) === -1) { return drop(event, '漏斗步骤'); }
  const id = String(bizId || '').trim().slice(0, ID_MAX);
  if (!id) { return drop('(缺少 bizId)', '交易对象'); }

  if (store.isMockApi()) {
    const db = require('../adapters/mock/db');
    db.insert(db.TABLE.TRADE_EVENT, {
      openid: store.getUserId() || '',
      biz: biz,
      bizId: id,
      event: event,
      ts: Date.now()
    });
    return Promise.resolve(true);
  }
  return cloud.call('track', 'track.trade', {
    biz: biz,
    bizId: id,
    trade: event,
    ts: Date.now()
  }).then(function (res) { return !!res.ok; });
}

module.exports = {
  act: act,
  trade: trade
};
