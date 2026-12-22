/**
 * 云函数 post —— 闲置帖 / 求物帖 / 置换申请 / 成交记录
 *
 * 对外 61 个 action（与 adapters/cloud/index.js 的
 * ROUTES + POST_ROUTES 严格一致，由 scripts/check-cloud-routes.js 断言）：
 *   goods.*  18 · want.* 18 · apply.* 10 · record.* 6 · feed.* 9
 *
 * ⚠️ action 前缀是客户端的 group 名，不是云函数名：
 *    post 同时承载 goods / want / apply / record / feed 五组，方法名会撞车
 *    （goods.detail 与 apply.getById 都叫「取单条」），前缀必须保留。
 *
 * 审核相关的 listPendingAudit / audit / offline / remove 归 review 云函数，
 * 不在这里实现——「谁能改 audit_status」必须只有一个出口。
 */
const lib = require('./lib');
const posts = require('./posts');
const apply = require('./apply');
const record = require('./record');
const feed = require('./feed');

const app = lib.createApp('post', [posts, apply, record, feed]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
