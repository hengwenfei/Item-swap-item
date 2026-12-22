/**
 * admin 云函数入口 —— 只做 action 路由，业务逻辑按业务域拆到同目录文件
 *
 *   config.js     config.*     后台配置读写（读公开 / 写需管理员）        6 个
 *   control.js    user.*       用户管控台（全部需管理员）                4 个
 *                 admin.seed   首个管理员播种（dev-plan-v2 R8 逃生通道）
 *   host.js       host.*       社区主理人任命链（P9，needAdmin）           3 个
 *   dashboard.js  admin.dash/active/funnel   数据看板三面板（V2-plan.2 D7） 3 个
 *   fake.js       admin.fakeList/fakeMark   水军号管理（V2-plan.2 D7）     2 个
 *   rules.js      admin.coinRules/saveCoinRule 柚币规则配置（V2-plan.2 D6）2 个
 *   shop.js       admin.shopList/shopSave/shopToggle 积分商城（V2-plan.2）  3 个
 *   content.js    admin.contentOffline/contentRemove 内容下架/删除         2 个
 *   devseed.js    admin.devPlan/devSeed/devClean   看板造数/清理（仅测试环境）3 个
 *
 * 部署前需先执行 `node scripts/sync-cloud-lib.js`，把 _shared 下的公共文件复制到本目录。
 */
const lib = require('./lib');
const config = require('./config');
const control = require('./control');
const host = require('./host');
const dashboard = require('./dashboard');
const fake = require('./fake');
const rules = require('./rules');
const shop = require('./shop');
const content = require('./content');
const devseed = require('./devseed');

const app = lib.createApp('admin', [config, control, host, dashboard, fake, rules, shop, content, devseed]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
