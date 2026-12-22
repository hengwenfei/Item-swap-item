/**
 * IM 会话最小内核
 *
 * 为什么单独抽一个文件，而不是等 c3-5 的 msg 云函数：
 *   置换流程里有三处必须写会话，但它们不在 msg 函数里 ——
 *     apply.agree     建立会话 + 写入首条安全提示
 *     apply.reject / apply.terminate   写入状态变更的系统消息
 *     record.confirmDeal               写入「等待对方确认 / 双方已成交」
 *   云函数之间无法互相 require，跨函数 cloud.callFunction 又会给「同意申请」
 *   这种一次点击的链路平白加一跳延迟和一种失败模式。
 *   所以和 lib.js / postView.js 一样，把这段逻辑放进 _shared 由
 *   scripts/sync-cloud-lib.js 复制到 post 与 msg 两个函数目录，两边共用一份实现。
 *
 * ❗ 与 adapters/mock/chat.js 的 sessionOf / ensureSession /
 *    pushSystem 逐行对齐。会话模型刻意不建 session 表：session_id = 'S_' + apply_id
 *    是确定性规则，会话由 messages 按 session_id 分组派生。
 *
 * 由 scripts/sync-cloud-lib.js 复制到各云函数目录，不要手改副本。
 */
const lib = require('./lib');

/** 会话 id 规则。改这里等于让所有历史会话失联，不要动 */
function sessionOf(applyId) {
  return 'S_' + applyId;
}

/**
 * 确保申请对应的会话存在，返回 session_id。
 *
 * 幂等：apply.session_id 已有值就直接返回，不重复写首条系统消息。
 * 首条消息承担安全提示职责（需求：勿线上转账、约定公共区域验货），
 * 它必须和会话同时诞生，否则用户看到的第一条就是对方的讨价还价。
 *
 * @param {Object} apply 申请行（必须已带 id）
 * @param {String} firstContent 首条系统消息文案，缺省用达成意向提示
 * @param {String} notifyUserId 首条消息的提醒对象（申请创建时指向收件人）
 * @returns {Promise<String>} session_id；apply 为空时返回 ''
 */
async function ensureSession(apply, firstContent, notifyUserId) {
  if (!apply || !apply.id) { return ''; }
  if (apply.session_id) { return apply.session_id; }

  const sid = sessionOf(apply.id);
  await lib.patch('applies', apply.id, { session_id: sid });

  /* 系统消息写失败不回滚会话：会话本身已经可用，
     少一条提示不该让「同意申请」整个失败（用户会以为没点上而重复操作）。 */
  try {
    await lib.add('messages', {
      session_id: sid,
      post_type: apply.post_type || '',
      post_id: apply.post_id || '',
      apply_id: apply.id,
      from_user_id: 'system',
      /* 申请创建时指向收件人，使其「消息」页出现未读提醒 */
      to_user_id: notifyUserId || '',
      type: 'system',
      content: firstContent || ('双方已就《' + (apply.post_title || '') + '》达成置换意向，请约定公共区域当面验货，勿线上转账。'),
      blocked: 0,
      block_reason: '',
      read_flag: 0
    });
  } catch (e) {
    console.error('[cloud] 会话首条系统消息写入失败', sid, e && e.message);
  }
  return sid;
}

/**
 * 往会话里追加一条系统消息。
 *
 * post_type / post_id / apply_id 从会话内最早那条消息继承 —— 会话不落表，
 * 这些归属字段只能从既有消息里带出来，否则聊天页头部的帖子卡片会是空的。
 *
 * @param {String} sessionId 会话 id，空则静默跳过（申请尚未建会话是正常态）
 * @param {String} content   提示文案
 * @param {Object} extra     额外字段，覆盖默认值
 * @returns {Promise<Object|null>} 写入的消息行，失败返回 null
 */
async function pushSystem(sessionId, content, extra) {
  if (!sessionId) { return null; }
  try {
    const rows = await lib.findAll('messages',
      { session_id: sessionId }, { field: 'create_time', dir: 'asc' }, 1);
    const first = rows[0] || {};
    return await lib.add('messages', Object.assign({
      session_id: sessionId,
      post_type: first.post_type || '',
      post_id: first.post_id || '',
      apply_id: first.apply_id || '',
      from_user_id: 'system',
      to_user_id: '',
      type: 'system',
      content: content,
      blocked: 0,
      block_reason: '',
      read_flag: 0
    }, extra || {}));
  } catch (e) {
    console.error('[cloud] 系统消息写入失败', sessionId, e && e.message);
    return null;
  }
}

/**
 * 会话对指定用户强制亮 1 条未读（申请创建 / 同意 / 婉拒等状态变更提醒）。
 *
 * 系统消息不计未读（listSessions 的既定口径），所以「对方同意了」只会改文案、
 * 不会出红点；这里复用 convs.forced_unread 通道兜底 unread>=1，
 * 进入会话后 markRead 会自动清除，mock 侧同名函数逐行对齐。
 *
 * @param {String} sessionId 会话 id，空则静默跳过
 * @param {Array<String>} userIds 要提醒的用户 id 列表
 */
async function forceUnread(sessionId, userIds) {
  const list = (userIds || []).filter(function (u) { return !!u; }).map(String);
  if (!sessionId || !list.length) { return; }
  try {
    const existed = await lib.getOne('convs', sessionId);
    if (existed) {
      const cur = (existed.forced_unread || []).map(String);
      let changed = false;
      list.forEach(function (u) {
        if (cur.indexOf(u) < 0) { cur.push(u); changed = true; }
      });
      if (changed) { await lib.patch('convs', sessionId, { forced_unread: cur }); }
      return;
    }
    await lib.add('convs', {
      kind: 'swap',
      members: list,
      ref_id: '',
      pinned_by: [],
      muted_by: [],
      deleted_by: [],
      forced_unread: list,
      create_time: Date.now()
    }, { id: sessionId });
  } catch (e) {
    console.error('[cloud] 会话未读标记写入失败', sessionId, e && e.message);
  }
}

module.exports = {
  sessionOf: sessionOf,
  ensureSession: ensureSession,
  pushSystem: pushSystem,
  forceUnread: forceUnread
};
