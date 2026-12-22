/**
 * Mock 柚币礼品数据源（P3）
 * 对应表：gifts → tbl_gift
 * 与 cloud 侧 coin 云函数挂载的 gift.list 同形：在线礼品公开读，sort 升序。
 * 兑换扣减在 coin.js 的 exchange 里（礼品域属兑换链路，两 action 分属不同组但同一数据表）。
 */
const db = require('./db');
const r = require('./resp');

const T = db.TABLE;

/** 在线礼品列表。参数：无 */
function list() {
  const rows = db.filter(T.GIFT, function (g) { return g.status === 'online'; });
  rows.sort(function (a, b) {
    const d = (Number(a.sort) || 0) - (Number(b.sort) || 0);
    return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
  });
  return r.ok(rows);
}

module.exports = {
  list: list
};
