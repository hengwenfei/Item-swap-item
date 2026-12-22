/**
 * 分享归因中枢（V2-plan.2 邀请裂变，dev-plan-v2 §3 P2）
 *
 * 三个入口：
 *   parse(options)               app.onLaunch / onShow 解析启动 query 的
 *                                inv（邀请码）/ s（share_id）→ 存 globalData.ref
 *                                → shareView（s：view+1 + 分享者 share +3）
 *                                → resolve（inv 或 s：打开量 + referrals 归因行）
 *   settleAfterRegister(code)    注册完成后结算：手填码 > 暂存 inv > 暂存 s，
 *                                先 resolve（dup 静默）再 bind（邀请人 +30）。
 *                                fire-and-forget，绝不阻断注册跳转。
 *   buildSharePath(page, title, code)
 *                                分享前建行，返回 page?inv=CODE&s=SHxxx
 *                                （同步 onShareAppMessage 需要预生成路径）。
 *
 * 约定（云 invite 函数同源口径）：
 *   - 归因链路一律静默容错：分享 / 注册主流程绝不因归因失败而中断；
 *   - resolve 幂等（referrals 按 to_openid 唯一，先到先得不覆盖）；
 *   - 同一进入参数一个会话只归因一次（onShow 每次前台切换都带原 query 重入，
 *     防止重复计打开量）；分享链路 path 同时带 inv+s，两侧各记各的计数不重复。
 */
const services = require('../services/index');

function noop() {}

/**
 * 解析启动参数做归因（app.onLaunch / onShow 调用）。
 * 仅在 query 带 inv / s 时工作；所有异常静默吞掉。
 */
function parse(options) {
  try {
    const q = (options && options.query) || {};
    const inv = String(q.inv || '').trim();
    const s = String(q.s || '').trim();
    if (!inv && !s) return;

    const app = getApp();
    if (!app || !app.globalData) return;
    /* 同一参数串一个会话只归因一次：onShow 每次前台都会带原 query 重入 */
    const sig = inv + '|' + s;
    if (app.globalData.ref && app.globalData.ref._sig === sig) return;
    app.globalData.ref = { inv: inv, s: s, _sig: sig };

    /* mock 模式下冷启动 boot 可能未完成（launch 页 reLaunch 前无页面跑过 ensure）；
       ensure 幂等，先行保证适配层就绪再归因 */
    services.bootstrap.ensure({}).then(function () {
      if (s) services.invite.shareView(s).catch(noop);
      const key = inv || s;
      if (key) services.invite.resolve(key).catch(noop);
    }).catch(noop);
  } catch (e) { /* 归因链路绝不抛错 */ }
}

/**
 * 注册完成后结算归因。优先级：手填码 > 暂存 inv > 暂存 s。
 * 云侧冷启动可能已落 referrals（openid 归因），resolve 返回 dup 后直接 bind；
 * mock 侧未登录阶段 resolve 落空，此处带登录态补齐。返回是否完成转化。
 */
function settleAfterRegister(typedCode) {
  try {
    const app = getApp();
    const ref = (app && app.globalData && app.globalData.ref) || {};
    const key = String(typedCode || '').trim() || String(ref.inv || '').trim() || String(ref.s || '').trim();
    if (!key) return Promise.resolve(false);
    return services.invite.resolve(key).then(function () {
      return services.invite.bind();
    }).then(function (res) {
      return !!(res && res.ok && res.data && res.data.bound);
    }).catch(function () { return false; });
  } catch (e) {
    return Promise.resolve(false);
  }
}

/**
 * 分享前建行并拼装归因路径（invite 页转发用，路径形如
 * /pages/register/register?inv=CODE&s=SHxxx）。
 * 建行失败回退 page?inv=CODE —— 少 s 只丢分享战绩统计，邀请归因不受影响。
 */
function buildSharePath(page, title, code) {
  const inv = String(code || '').trim();
  const fallback = inv ? (page + '?inv=' + inv) : page;
  return services.invite.shareCreate({ page: page, title: title }).then(function (res) {
    const sid = (res && res.ok && res.data && res.data.share_id) || '';
    if (!inv || !sid) return fallback;
    return page + '?inv=' + inv + '&s=' + sid;
  }).catch(function () { return fallback; });
}

module.exports = {
  parse: parse,
  settleAfterRegister: settleAfterRegister,
  buildSharePath: buildSharePath
};
