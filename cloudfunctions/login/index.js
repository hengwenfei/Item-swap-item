/**
 * login 云函数入口 —— 只做 action 路由，业务逻辑在 account.js
 *
 * 拆分依据见 docs/dev-plan-v2.md：对外仍是 12 个部署单元，函数内部按业务域分文件，
 * 避免单文件膨胀到几百行后无法 review。
 *
 * 部署前需先执行 `node scripts/sync-cloud-lib.js`，把 _shared 下的公共文件复制到本目录。
 */
const lib = require('./lib');
const account = require('./account');

const app = lib.createApp('login', [account]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
