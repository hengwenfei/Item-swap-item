/**
 * 云函数 news —— 社区资讯（dev-plan-v2 P3 首页资讯段 / P9 资讯管理 panel）
 *
 * 7 个 action：
 *   news.list     已发布资讯（公开读，按分类过滤 + 小区隔离）
 *   news.detail   资讯详情（公开读，浏览数 +1）
 *   news.submit   用户投稿「我来提供」（登录 + 机审 → 直发：通过即 published 并当场发 near_info +5；
 *                 命中落 rejected 留档并返回 RISK_BLOCKED。人工复核队列只对存量行生效）
 *   news.listAll  全部资讯含草稿（管理端）
 *   news.create   后台录入（管理端，直接草稿或发布）
 *   news.update   编辑 / 上下架（管理端）
 *   news.remove   删除（管理端）
 *
 * 本函数没有客户端 ROUTES：资讯段随 P3 页面落地再接入适配层，
 * 故已在 scripts/check-cloud-routes.js 的 SERVER_ONLY 登记。
 */
const lib = require('./lib');
const news = require('./news');

const app = lib.createApp('news', [news]);

exports.main = app.main;

/** 只读 action 清单（news 无客户端 ROUTES，本清单供脚本/后台核对） */
exports.actions = app.actions;
