/**
 * invite 云函数入口 —— 只做 action 路由，业务逻辑在 invite.js
 *
 * V2-plan.2 新增的第 12 个云函数（dev-plan-v2 §3 P1/P2 邀请裂变）。
 * 部署前需先执行 `node scripts/sync-cloud-lib.js`，把 _shared 下的公共文件复制到本目录。
 */
const lib = require('./lib');
const invite = require('./invite');

const app = lib.createApp('invite', [invite]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
