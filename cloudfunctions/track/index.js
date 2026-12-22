/**
 * 云函数 track —— 全量埋点与数据看板（dev-plan-v2 P9）
 *
 * 4 个 action：
 *   track.report    客户端埋点上报，写 stats 集合（未登录也允许：app_launch 发生在登录前）
 *   track.list      埋点明细分页（管理端，P9 数据看板「埋点明细表」）
 *   track.daily     按天 group 的 PV/UV/事件分布（管理端，P9 折线图与 KPI「活跃 UV」）
 *   track.overview  看板聚合：4 KPI + 14 天 4 折线（P9 admin-web，needStaff：admin
 *                   可选小区 / host 强制本小区，小区口径见 track.js 注释）
 *
 * 本函数没有客户端 ROUTES：track 为函数级 SERVER_ONLY（见 check-cloud-routes.js）。
 * 客户端埋点上报走 core/cloud.js 的 track(action, data) 直连通道（CLOUD.fn 已注册
 * track 指向本函数；未注册的宿主环境自动回落 msg 云函数），不经 adapters ROUTES。
 */
const lib = require('./lib');
const track = require('./track');

const app = lib.createApp('track', [track]);

exports.main = app.main;

/** action 清单（track 无客户端 ROUTES，本清单供脚本/后台核对） */
exports.actions = app.actions;
