/**
 * Mock 适配层聚合出口
 * 对外暴露与 cloud 适配层完全一致的 API 面，services 层通过 adapters/index.js 分发调用。
 */
const db = require('./db');
const util = require('../../core/util');
const seed = require('../../mock-data/seed');
const userMock = require('./user');
const configMock = require('./config');
const post = require('./post');
const applyMock = require('./apply');
const recordMock = require('./record');
const social = require('./social');
const chatMock = require('./chat');
const bannerMock = require('./banner');
const newsMock = require('./news');
const feedMock = require('./feed');
const daziMock = require('./dazi');
const giftMock = require('./gift');
const coinMock = require('./coin');
const inviteMock = require('./invite');

/** 把通用的 post 适配绑定到具体 kind，生成 goodsApi / wantApi */
function bindPost(kind) {
  return {
    list: function (q) { return post.list(kind, q); },
    detail: function (id, viewerId) { return post.detail(kind, id, viewerId); },
    listMine: function (userId, q) { return post.listMine(kind, userId, q); },
    listPendingAudit: function (q) { return post.listPendingAudit(kind, q); },
    listSelectableForApply: function (userId) { return post.listSelectableForApply(kind, userId); },
    dailyCount: function (userId) { return post.dailyCount(userId); },
    create: function (data) { return post.create(kind, data); },
    update: function (id, patch, operatorId) { return post.update(kind, id, patch, operatorId); },
    audit: function (id, payload) { return post.audit(kind, id, payload); },
    setStatus: function (id, status, operatorId) { return post.setStatus(kind, id, status, operatorId); },
    offline: function (id, operatorId, reason) { return post.offline(kind, id, operatorId, reason); },
    republish: function (id, operatorId) { return post.republish(kind, id, operatorId); },
    setPause: function (id, flag, operatorId) { return post.setPause(kind, id, flag, operatorId); },
    setTop: function (id, flag) { return post.setTop(kind, id, flag); },
    comment: function (postId, content, replyTo) { return post.comment(kind, postId, content, replyTo); },
    deleteComment: function (postId, commentId) { return post.deleteComment(kind, postId, commentId); },
    deleteReply: function (postId, commentId, replyId) { return post.deleteReply(kind, postId, commentId, replyId); },
    remove: function (id) { return post.remove(kind, id); }
  };
}

const userApi = {
  getById: userMock.getById,
  listByIds: userMock.listByIds,
  sendSmsCode: userMock.sendSmsCode,
  loginByWechat: userMock.loginByWechat,
  loginByPhone: userMock.loginByPhone,
  loginByPassword: userMock.loginByPassword,
  syncFromHost: userMock.syncFromHost,
  update: userMock.update,
  agreeDisclaimer: userMock.agreeDisclaimer,
  listCommunities: userMock.listCommunities,
  bindComms: userMock.bindComms,
  submitVerify: userMock.submitVerify,
  listVerify: userMock.listVerify,
  auditVerify: userMock.auditVerify,
  submitOwnerVerify: userMock.submitOwnerVerify,
  listOwnerVerify: userMock.listOwnerVerify,
  auditOwnerVerify: userMock.auditOwnerVerify,
  checkControl: userMock.checkControl,
  getCredit: userMock.getCredit,
  control: userMock.control,
  releaseControl: userMock.releaseControl,
  listControls: userMock.listControls,
  listUsers: userMock.listUsers,
  getUserHome: userMock.getUserHome,
  listFollowing: userMock.listFollowing,
  listFans: userMock.listFans,
  toggleFollow: userMock.toggleFollow,
  touch: userMock.touch
};

const configApi = {
  getAll: configMock.getAll,
  get: configMock.get,
  set: configMock.set,
  setMany: configMock.setMany,
  listRaw: configMock.listRaw,
  resetDefault: configMock.resetDefault
};

const applyApi = {
  create: applyMock.create,
  getById: applyMock.getById,
  listMine: applyMock.listMine,
  listReceived: applyMock.listReceived,
  listByPost: applyMock.listByPost,
  countPending: applyMock.countPending,
  agree: applyMock.agree,
  reject: applyMock.reject,
  cancel: applyMock.cancel,
  terminate: applyMock.terminate
};

const recordApi = {
  confirmDeal: recordMock.confirmDeal,
  revokeConfirm: recordMock.revokeConfirm,
  getById: recordMock.getById,
  listMine: recordMock.listMine,
  statistics: recordMock.statistics,
  getByApply: recordMock.getByApply
};

const evaluateApi = {
  create: social.createEvaluate,
  listForUser: social.listForUser,
  listByUser: social.listByUser,
  hide: social.hideEvaluate,
  remove: social.removeEvaluate,
  listByRecord: social.listByRecord,
  canEvaluate: social.canEvaluate,
  listPendingAudit: social.listPendingEvaluate,
  audit: social.auditEvaluate,
  tags: function () { return Promise.resolve({ ok: true, code: 0, data: social.EVAL_TAGS, msg: 'success' }); }
};

const reportApi = {
  create: social.createReport,
  listMine: social.listReportsMine,
  list: social.listReports,
  getById: social.getReportById,
  handle: social.handleReport,
  statistics: social.reportStatistics
};

const favoriteApi = {
  toggle: social.toggleFavorite,
  isFavorited: social.isFavorited,
  setHidden: social.setFavoriteHidden,
  list: social.listFavorites,
  count: social.countFavorites
};

const chatApi = {
  ensureSession: chatMock.ensureSession,
  listSessions: chatMock.listSessions,
  getSession: chatMock.getSession,
  listMessages: chatMock.listMessages,
  send: chatMock.send,
  pushSystem: chatMock.pushSystem,
  unreadCount: chatMock.unreadCount,
  markRead: chatMock.markRead,
  exportSession: chatMock.exportSession,
  ensureConv: chatMock.ensureConv,
  togglePin: chatMock.togglePin,
  toggleMute: chatMock.toggleMute,
  removeSession: chatMock.removeSession,
  markUnread: chatMock.markUnread,
  markAllRead: chatMock.markAllRead
};

const bannerApi = {
  list: bannerMock.list
};

const newsApi = {
  list: newsMock.list,
  detail: newsMock.detail,
  listMine: newsMock.listMine,
  submit: newsMock.submit,
  listPendingAudit: newsMock.listPendingAudit,
  audit: newsMock.audit
};

const feedApi = {
  list: feedMock.list,
  detail: feedMock.detail,
  create: feedMock.create,
  like: feedMock.like,
  comment: feedMock.comment,
  favorite: feedMock.favorite,
  deleteComment: feedMock.deleteComment,
  deleteReply: feedMock.deleteReply,
  remove: feedMock.remove,
  hide: feedMock.hide,
  listPendingAudit: feedMock.listPendingAudit,
  audit: feedMock.audit
};

const daziApi = {
  list: daziMock.list,
  detail: daziMock.detail,
  create: daziMock.create,
  listMine: daziMock.listMine,
  remove: daziMock.remove,
  comments: daziMock.comments,
  comment: daziMock.comment,
  removeComment: daziMock.removeComment
};

const giftApi = {
  list: giftMock.list
};

const coinApi = {
  rank: coinMock.rank,
  rules: coinMock.rules,
  exchange: coinMock.exchange,
  myExchanges: coinMock.myExchanges,
  log: coinMock.log
};

/* V2-plan.2 邀请裂变（gen/list/update/stats 为 admin-web SERVER_ONLY，mock 不提供） */
const inviteApi = {
  myCode: inviteMock.myCode,
  shareCreate: inviteMock.shareCreate,
  shareView: inviteMock.shareView,
  resolve: inviteMock.resolve,
  bind: inviteMock.bind
};

module.exports = {
  db: db,
  seed: seed,
  init: function () { seed.ensure(); return Promise.resolve(true); },
  reset: function () { seed.reset(); return Promise.resolve(util.ok(null, '演示数据已重置')); },
  user: userApi,
  config: configApi,
  goods: bindPost('goods'),
  want: bindPost('want'),
  apply: applyApi,
  record: recordApi,
  evaluate: evaluateApi,
  report: reportApi,
  favorite: favoriteApi,
  chat: chatApi,
  banner: bannerApi,
  news: newsApi,
  feed: feedApi,
  dazi: daziApi,
  gift: giftApi,
  coin: coinApi,
  invite: inviteApi
};
