/**
 * 云函数 banner —— 轮播位（dev-plan-v2 P3 首页 / P9 Banner 配置 panel）
 *
 * 5 个 action：
 *   banner.list     线上 banner（公开读，按 pos 过滤 + sort 升序）
 *   banner.listAll  全部 banner 含下线（管理端）
 *   banner.create   新增（管理端）
 *   banner.update   编辑 / 上下线（管理端）
 *   banner.remove   删除（管理端）
 *
 * 本函数没有客户端 ROUTES：首页 banner 随 P3 页面落地再接入适配层，
 * 故已在 scripts/check-cloud-routes.js 的 SERVER_ONLY 登记。
 */
const lib = require('./lib');
const banner = require('./banner');

const app = lib.createApp('banner', [banner]);

exports.main = app.main;

/** 只读 action 清单（banner 无客户端 ROUTES，本清单供脚本/后台核对） */
exports.actions = app.actions;
