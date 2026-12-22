/**
 * 云函数 review —— 帖子审核 / 评价审核 / 举报工单 / 周边信息核实 / 动态复核
 *
 * 对外 23 个 action（与 adapters/cloud/index.js 的
 * ROUTES + POST_ROUTES 严格一致，由 scripts/check-cloud-routes.js 断言）：
 *   goods.*  5  listPendingAudit['query'] · audit['id','payload']
 *               offline['id','operatorId','reason'] · remove['id'] · setTop['id','flag']（P7）
 *   want.*   5  同上（kind 由 event.kind 或 action 前缀判定）
 *   evaluate.* 3 listPendingAudit['query'] · audit['id','status','remark'] · tags[]
 *   report.* 6  create['payload'] · listMine['userId','query'] · list['query']
 *               getById['id'] · handle['payload'] · statistics[]
 *   news.*   2  listPendingAudit['query'] · audit['id','payload']（P8 周边信息核实）
 *   feed.*   2  listPendingAudit['query'] · audit['id','payload']（P9 动态复核）
 *
 * ⚠️ 本函数是全项目**唯一**能写「审核结论」的出口：
 *    · posts.audit_status = pass / manual_reject 只能由 goods.audit / want.audit 写入，
 *      post 云函数的 create / update 只会写 pending 或 machine_reject（见 posts.js 头部差异 1）。
 *    · evaluates.status = pass / rejected 只能由 evaluate.audit 写入。
 *    · news.status = published / rejected 只能由 news.audit 写入（P8），
 *      news 云函数的 submit 只写 pending，管理端 create 录入即审核、不走本队列。
 *    · feeds.status = online / rejected 只能由 feed.audit 写入（P9），
 *      post 云函数的 feed.create 只写 pending / rejected（机审），复核出口即本文件。
 *    把审核出口收敛到一个函数，后台的「审核留痕」与权限判定才不会有第二条绕过路径。
 *
 * ⚠️ P9 鉴权分级（dev-plan-v2 L244-250 角色矩阵，判定见 _shared/lib.js）：
 *    · 四类内容队列（goods / want / feed / news）与 setTop 用 needStaff ——
 *      管理员全量，主理人（host）仅本小区（staffScope 过滤 + 行校验）；
 *    · remove / 举报处置 / 评价审核维持 needAdmin —— 删除内容与跨模块处置仅管理员。
 *
 * ⚠️ evaluate.audit 与 goods.audit 同名但参数形态不同：
 *    评价走位置参数 (id, status, remark)，帖子走 (id, payload)。
 *    这是客户端 ROUTES 既有契约（adapters/mock/social.js auditEvaluate 的签名），
 *    云端保持同形，不做统一——统一意味着同时要改客户端调用点与 mock，收益不抵风险。
 *
 * ⚠️ 评价与帖子用的是两套状态词表，不可混用：
 *    帖子 audit_status: pending / machine_reject / pass / manual_reject
 *    评价 status:       pass / pending_audit / rejected
 *    资讯 status:       draft / pending / published / rejected（news 词表，P8 起由本函数审）
 *    动态 status:        pending / online / rejected（feed 三态词表，P9 起由本函数审）
 *    四套词表合并属于数据模型清理，不在搬迁范围内。
 */
const lib = require('./lib');
const postAudit = require('./postAudit');
const evaluateAudit = require('./evaluateAudit');
const report = require('./report');
const newsAudit = require('./newsAudit');
const feedAudit = require('./feedAudit');

const app = lib.createApp('review', [postAudit, evaluateAudit, report, newsAudit, feedAudit]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
