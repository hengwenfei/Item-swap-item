/**
 * 云函数 msg —— 私聊会话 / 消息收发 / 已读 / 取证导出
 *
 * 对外 9 个 action（与 adapters/cloud/index.js 的 ROUTES.chat 严格一致，
 * 由 scripts/check-cloud-routes.js 断言）：
 *   ensureSession['payload'] · listSessions['userId','query'] · getSession['sessionId','userId']
 *   listMessages['sessionId','userId','query'] · send['payload']
 *   pushSystem['sessionId','content','extra'] · unreadCount['userId']
 *   markRead['sessionId','userId'] · exportSession['sessionId']
 *
 * ⚠️ 会话不落表：session_id = 'S_' + apply_id，由 messages 按 session_id 分组派生。
 *    建会话的动作发生在 apply.agree（post 云函数用 _shared/chatCore.js 直接写），
 *    本函数只负责「读会话、发消息、标已读」。
 *
 * ⚠️ 引流风控在本函数内强制执行（risk.checkIM）。命中内容以 blocked=1 落库取证，
 *    再抛 RISK_BLOCKED —— 先落库再拒绝，顺序反了就没有取证材料。
 */
const lib = require('./lib');
const chat = require('./chat');

const app = lib.createApp('msg', [chat]);

exports.main = app.main;

/** 只读 action 清单，供 scripts/check-cloud-routes.js 与客户端 ROUTES 双向比对，运行时不依赖 */
exports.actions = app.actions;
