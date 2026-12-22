/**
 * 云函数 dazi —— 找搭子（dev-plan-v2 P5，一期降级：图文 + 评论）
 *
 * 8 个 action：
 *   dazi.list           已上线帖子（公开读，分类过滤 + 置顶优先 + 小区隔离）
 *   dazi.detail         帖子详情（公开读，浏览数 +1）
 *   dazi.create         发布（登录 + 机审 → 待人工复核，+10 柚币由 review 复核通过时发）
 *   dazi.listMine       我的发布（含待审/驳回）
 *   dazi.remove         删除自己的帖（连带删评论）
 *   dazi.comments       评论列表（公开读）
 *   dazi.comment        发表评论（机审拦截，评论数 +1）
 *   dazi.removeComment  删除自己的评论（评论数 -1）
 *
 * 明确缓做（dev-plan-v2 P5 / §7，二期立项时补）：
 *   joinDazi 报名、成团判定、人数上限、费用、进群、活动完成 +10 柚币、
 *   时间/人数上限/地点/费用 四个表单字段、组局类趣味标签。
 *
 * 客户端 ROUTES 已于 P5 接入（adapters/cloud/index.js ROUTES.dazi，
 * check-cloud-routes.js 已从 SERVER_ONLY 移除 dazi）。
 */
const lib = require('./lib');
const dazi = require('./dazi');

const app = lib.createApp('dazi', [dazi]);

exports.main = app.main;

/** 只读 action 清单（dazi 无客户端 ROUTES，本清单供脚本/后台核对） */
exports.actions = app.actions;
