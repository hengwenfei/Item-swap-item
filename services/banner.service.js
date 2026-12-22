/**
 * 轮播位服务（P3 首页）
 * 门面：注入当前小区做 comms 隔离（未登录 / 无小区时放行全部），
 * 投放位由页面指定（home / swap），适配层校验 pos 合法性。
 */
const store = require('../core/store');
const adapters = require('../adapters/index');

/** 投放位轮播。pos ∈ config.BANNER_POS */
function list(pos) {
  const me = store.getUser();
  return adapters.banner.list({
    pos: pos,
    community_id: (me && me.community_id) || ''
  });
}

module.exports = {
  list: list
};
