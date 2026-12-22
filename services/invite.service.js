/**
 * 邀请裂变服务（V2-plan.2，dev-plan-v2 §3 P2/P7）
 * 归因链路：utils/share.js#parse（冷启动解析 query）→ resolve（落 referrals）
 *   → 注册完成 settleAfterRegister → bind（reg 0→1 → 邀请人 invite_success +30）。
 *
 * 登录态口径：myCode / shareCreate / bind 要求本地登录态（requireLogin 前置）；
 *   resolve / shareView 不要求 —— 云侧 openid 来自 WXContext（未注册也可归因），
 *   mock 侧未登录返回 reason=anonymous 不落行，注册后由 settle 补齐，双侧幂等安全。
 */
const adapters = require('../adapters/index');
const userService = require('./user.service');

/** 我的专属码（一人一码，首次调用懒建）。→ { id, code, name, open_count, reg_count } */
function myCode() {
  return userService.requireLogin().then(function () {
    return adapters.invite.myCode();
  }).catch(function (e) { return e; });
}

/** 分享前建行。payload: { page, title } → { share_id }（拼进分享路径的 s 参数） */
function shareCreate(payload) {
  return userService.requireLogin().then(function () {
    return adapters.invite.shareCreate(payload || {});
  }).catch(function (e) { return e; });
}

/** 好友打开分享落地页：view+1 + 分享者 share +3（owner≠opener，无需登录） */
function shareView(id) {
  return adapters.invite.shareView(id);
}

/** 新用户首开归因：inv（邀请码 / 分享 id），幂等（一人只归因一次，无需登录） */
function resolve(inv) {
  return adapters.invite.resolve(inv);
}

/** 注册完成后绑定归因（幂等静默：无归因行 / 已转化都返回 bound:false） */
function bind() {
  return userService.requireLogin().then(function () {
    return adapters.invite.bind();
  }).catch(function (e) { return e; });
}

module.exports = {
  myCode: myCode,
  shareCreate: shareCreate,
  shareView: shareView,
  resolve: resolve,
  bind: bind
};
