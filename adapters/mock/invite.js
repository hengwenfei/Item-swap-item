/**
 * Mock 邀请裂变数据源（V2-plan.2）
 * 镜像 cloudfunctions/invite/invite.js 的 5 个小程序端 action：
 *   myCode / shareCreate / shareView / resolve / bind
 * （gen/list/update/stats 为 admin-web 专用 SERVER_ONLY action，mock 不提供。）
 *
 * 归因主键：云侧 referrals.to_openid 存微信 openid；mock 世界没有 openid，
 * 统一存当前登录者的 user id —— 字段名保留 to_openid 以对齐集合文档。
 * 记账经 mock/rules.js 规则引擎（share +3 / invite_success +30），与云侧同防刷口径。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const store = require('../../core/store');
const rules = require('./rules');
const userMock = require('./user');

const T = db.TABLE;

const CODE_LEN = 8;
const NAME_MAX = 20;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function meUser() {
  const id = store.getUserId();
  return id ? db.find(T.USER, id) : null;
}

function needWritable() {
  const me = meUser();
  if (!me) return Promise.resolve(r.fail(r.CODE.NOT_LOGIN, '请先登录'));
  return userMock.checkControl(me.id).then(function (res) {
    if (res.data && res.data.banned) {
      return r.fail(r.CODE.CONTROLLED, res.data.reason || '');
    }
    return r.ok(me);
  });
}

function genUniqueCode() {
  for (let i = 0; i < 5; i++) {
    let code = '';
    for (let j = 0; j < CODE_LEN; j++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    if (!db.findOne(T.INVITE, function (x) { return x.code === code; })) return code;
  }
  return 'YAM' + String(Date.now()).slice(-5).toUpperCase();
}

/** 我的专属码（首次调用懒建）。返回 { id, code, name, open_count, reg_count } */
function myCode() {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const exist = db.findOne(T.INVITE, function (x) {
      return x.type === 'user' && String(x.owner_user_id) === String(me.id);
    });
    if (exist) {
      return r.ok({ id: exist.id, code: exist.code, name: exist.name,
        open_count: exist.open_count || 0, reg_count: exist.reg_count || 0 });
    }
    const row = db.insert(T.INVITE, {
      type: 'user',
      name: (me.nickName || '邻居') + ' 的专属码',
      code: genUniqueCode(),
      owner_user_id: me.id,
      open_count: 0,
      reg_count: 0,
      enabled: true
    }, 'IV');
    return r.ok({ id: row.id, code: row.code, name: row.name, open_count: 0, reg_count: 0 });
  });
}

/** 分享前建行。payload: { page, title } → { share_id } */
function shareCreate(payload) {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const p = payload || {};
    const page = String(p.page || '').trim();
    if (!page) return r.fail(r.CODE.PARAM_INVALID, '缺少分享页面路径');
    const row = db.insert(T.SHARE, {
      page: page,
      title: String(p.title || '').trim().slice(0, 50),
      sharer_user_id: me.id,
      view_count: 0,
      reg_count: 0
    }, 'SH');
    return r.ok({ share_id: row.id });
  });
}

/**
 * 好友打开分享落地页。参数：id（share_id）。
 * view_count+1；给分享者发「转发分享 +3」（好友实际打开才发，dailyLimit=1 引擎卡）。
 */
function shareView(id) {
  const row = db.find(T.SHARE, String(id || '').trim());
  if (!row) return r.fail(r.CODE.NOT_FOUND, '分享不存在或已失效');
  db.update(T.SHARE, row.id, { view_count: (Number(row.view_count) || 0) + 1 });
  let rewarded = false;
  const sharer = row.sharer_user_id ? db.find(T.USER, row.sharer_user_id) : null;
  /* V2-plan.2 §2.3：share 币仅在好友打开（owner≠opener）时发放；自己回看计入 view 但不发币 */
  if (sharer && String(sharer.id) !== String(store.getUserId())) {
    const g = rules.grant(sharer.id, 'share', 'share_' + row.id);
    rewarded = !!(g && g.granted);
  }
  return r.ok({ view_count: (Number(row.view_count) || 0) + 1, rewarded: rewarded });
}

/**
 * 新用户首开归因。参数：inv（邀请码 或 share_id）。
 * 幂等：同一用户只归因一次；open_count 每次命中都 +1（投放效果按次计）。
 * mock 未登录也可调用（归因行挂在当前 store 用户或匿名空串上）。
 */
function resolve(inv) {
  const key = String(inv || '').trim();
  if (!key) return r.fail(r.CODE.PARAM_INVALID, '缺少邀请来源');

  const inviteRow = db.findOne(T.INVITE, function (x) { return x.code === key; });
  const shareRow = inviteRow ? null : db.find(T.SHARE, key);
  if (!inviteRow && !shareRow) {
    return r.ok({ attributed: false, reason: 'unknown' });
  }
  if (inviteRow && !inviteRow.enabled) {
    return r.ok({ attributed: false, reason: 'disabled' });
  }

  const me = meUser();
  /* mock 世界没有匿名 openid：未登录只计打开量，不落归因行（云侧未注册用户也有 openid 可落） */
  if (!me) return r.ok({ attributed: false, reason: 'anonymous' });
  const toKey = me.id;

  if (inviteRow) {
    db.update(T.INVITE, inviteRow.id, { open_count: (Number(inviteRow.open_count) || 0) + 1 });
  } else {
    db.update(T.SHARE, shareRow.id, { view_count: (Number(shareRow.view_count) || 0) + 1 });
  }

  const exist = db.findOne(T.REFERRAL, function (x) { return x.to_openid === String(toKey); });
  if (exist) return r.ok({ attributed: false, reason: 'dup' });

  db.insert(T.REFERRAL, {
    to_openid: toKey,
    via_type: inviteRow ? 'invite' : 'share',
    via_id: inviteRow ? inviteRow.id : shareRow.id,
    reg: 0,
    reg_time: 0
  }, 'RF');
  return r.ok({ attributed: true, via_type: inviteRow ? 'invite' : 'share' });
}

/**
 * 注册完成后绑定归因：referrals.reg 0→1 → invites/shares.reg_count+1
 * → 给归属人发 invite_success +30（渠道码无自然人归属不发币）。幂等静默。
 */
function bind() {
  return needWritable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const ref = db.findOne(T.REFERRAL, function (x) {
      return x.to_openid === String(me.id);
    });
    if (!ref || ref.reg) return r.ok({ bound: false });

    db.update(T.REFERRAL, ref.id, { reg: 1, reg_time: Date.now() });

    let rewardTo = null;
    if (ref.via_type === 'invite') {
      const inv = db.find(T.INVITE, ref.via_id);
      if (inv) {
        db.update(T.INVITE, inv.id, { reg_count: (Number(inv.reg_count) || 0) + 1 });
        /* 渠道码无自然人归属，只计数不发币；用户码给 owner 发 */
        rewardTo = inv.owner_user_id ? db.find(T.USER, inv.owner_user_id) : null;
      }
    } else {
      const sh = db.find(T.SHARE, ref.via_id);
      if (sh) {
        db.update(T.SHARE, sh.id, { reg_count: (Number(sh.reg_count) || 0) + 1 });
        rewardTo = sh.sharer_user_id ? db.find(T.USER, sh.sharer_user_id) : null;
      }
    }

    let rewarded = false;
    if (rewardTo) {
      const g = rules.grant(rewardTo.id, 'invite_success', 'invite_' + me.id);
      rewarded = !!(g && g.granted);
    }
    return r.ok({ bound: true, via_type: ref.via_type, rewarded: rewarded });
  });
}

module.exports = {
  myCode: myCode,
  shareCreate: shareCreate,
  shareView: shareView,
  resolve: resolve,
  bind: bind
};
