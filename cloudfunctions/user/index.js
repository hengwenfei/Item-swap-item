/**
 * user 云函数入口 —— 只做 action 路由，业务逻辑按业务域拆到同目录文件
 *
 * 拆分依据见 docs/dev-plan-v2.md：对外仍是 12 个部署单元，函数内部按业务域分文件，
 * 避免单文件膨胀到几百行后无法 review。
 *
 *   profile.js   user.*      档案 / 宿主同步 / 免责 / 管控 / 信用     7 个
 *   comm.js      user.*      小区清单 / 小区绑定（P2）                2 个
 *   follow.js    user.*      关注关系 / 邻居主页（P3）                2 个
 *   verify.js    user.*      实名认证提交 / 队列 / 审核（P7）          3 个
 *   ownerVerify.js user.*    业主认证提交 / 队列 / 审核（v3 新增）      3 个
 *   evaluate.js  evaluate.*  交易评价                                5 个
 *   favorite.js  favorite.*  收藏                                    4 个
 *
 * 部署前需先执行 `node scripts/sync-cloud-lib.js`，把 _shared 下的公共文件复制到本目录。
 */
const lib = require('./lib');
const profile = require('./profile');
const comm = require('./comm');
const follow = require('./follow');
const verify = require('./verify');
const ownerVerify = require('./ownerVerify');
const evaluate = require('./evaluate');
const favorite = require('./favorite');

const app = lib.createApp('user', [profile, comm, follow, verify, ownerVerify, evaluate, favorite]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
