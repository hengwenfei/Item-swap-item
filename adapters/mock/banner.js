/**
 * Mock 轮播位数据源（P3）
 * 对应表：banners → tbl_banner
 * 与 cloud 侧 banner 云函数的 banner.list 同形：线上 banner，sort 升序。
 * 管理端 listAll/create/update/remove 是 P9 Banner 配置 panel 的云函数自有 action，
 * 客户端契约（adapters/cloud ROUTES）没有它们，mock 侧同样不提供。
 */
const db = require('./db');
const r = require('./resp');
const config = require('../../core/config');

const T = db.TABLE;

function bySortAsc(a, b) {
  const d = (Number(a.sort) || 0) - (Number(b.sort) || 0);
  return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
}

/** 线上 banner。query: { pos, community_id } */
function list(query) {
  const q = query || {};
  const pos = String(q.pos || '').trim();
  if (config.BANNER_POS.indexOf(pos) === -1) {
    return r.fail(r.CODE.PARAM_INVALID, '缺少合法的投放位 pos');
  }
  const rows = db.filter(T.BANNER, function (b) {
    return b.pos === pos && b.status === 'online';
  });
  return r.ok(db.filterComm(rows, q.community_id).sort(bySortAsc));
}

module.exports = {
  list: list
};
