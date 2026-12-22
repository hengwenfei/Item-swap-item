/**
 * 柚币商城礼品服务（P3 首页四段之一）
 * 礼品为公开主数据，兑换走 coin.exchange（users.coins 变更唯一出口在 coin 云函数）。
 */
const adapters = require('../adapters/index');

/** 在售礼品列表（online，sort 升序 + create_time 降序） */
function list() {
  return adapters.gift.list();
}

module.exports = {
  list: list
};
