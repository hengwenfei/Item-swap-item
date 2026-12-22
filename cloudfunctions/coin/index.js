/**
 * 云函数 coin —— 柚币统一记账 + 规则引擎
 *
 * 客户端 action（小程序 ROUTES 可调）：coin.rank / coin.log / coin.exchange /
 *   coin.myExchanges / coin.rules（15 条规则公开读，展示随后台配置刷新）/
 *   gift.list（在线礼品公开读，P3）
 * 规则引擎 5 个 action（rules.js，V2-plan.2 D6）：rules 公开读 · saveRule 后台改
 * · grant / spend / touch 服务端专用（按 getWXContext().SOURCE 拒绝小程序端直调）
 * 另有 P9 管理端服务端专用 action：gift.listAll/create/update/remove
 * + exchange.listAll/ship/redeem/alerts（giftAdmin.js，needAdmin + 审计，客户端无路由）
 *
 * ⚠️ 本函数是**全项目唯一**允许修改 users.coins 的出口。
 *    post / review / user 等业务函数一律调 _shared/lib.js 的 grant()/spend()/reward()，
 *    由它转发到 coin.grant / coin.spend / coin.reward；任何 handler 里出现直接
 *    patch users.coins 都属于违规。
 *
 * ⚠️ coin.grant / coin.spend / coin.touch / coin.reward 拒绝小程序端调用
 *    （按 getWXContext().SOURCE 判定），详见 rules.js 的 assertServerCall。
 */
const lib = require('./lib');
const coin = require('./coin');
const giftAdmin = require('./giftAdmin');
const rules = require('./rules');

const app = lib.createApp('coin', [coin, giftAdmin, rules]);

exports.main = app.main;

/** 只读 action 清单（供脚本/后台核对） */
exports.actions = app.actions;
