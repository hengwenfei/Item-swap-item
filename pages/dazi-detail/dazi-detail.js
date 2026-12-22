/**
 * 搭子详情（P5，一期降级：图文帖 + 评论）
 * 原型 daziDetail()（需求文档/index1.html L898-923）。
 *
 * D5 降级（dev-plan-v2 P5，一律不渲染、不留假数据）：
 *   已加入的邻居（成员头像）、成团状态 tag、cur/max 人、时间/地点/费用行、
 *   「🎯 立即报名」——joinDazi 报名 / 成团判定 / 进群 / 活动完成 +10 柚币明确缓做。
 * 「💬 咨询」：P6 起 convs 落地——ensureConv('dazi') 幂等建搭子会话，直达聊天页。
 * 「🚩 报错」：P8 报错与举报统一工单——report 页带 target_type=dazi&target_id，
 *   核实有效由管理员在 audit 页兑现 +coin_report_reward。
 * 评论区：独立表 dazi_comments（区别于 feeds 内嵌），列表 / 发表 / 删除自己的；
 *   评论机审命中即拦直发，不入人工复核队列（与 IM 同级，刻意取舍）。
 * 待审 / 驳回帖仅本人与管理员可见（适配层已拦），页面加状态条诚实提示。
 * 埋点：dazi_view（TRACK_EVENTS）。
 */
const services = require('../../services/index');
const store = require('../../core/store');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const action = require('../../utils/action');

Page({
  data: {
    config: config,
    id: '',
    post: null,
    icon: { ic: '🎯', bg: '#F3F4F6' },
    ownerVerified: false,
    isMine: false,
    comments: [],
    commentTotal: 0,
    draft: '',
    sending: false
  },

  onLoad: function (options) {
    /* 朋友圈单页模式（scene 1154）：云接口被微信禁用，转静态预览引导，不发请求不弹错 */
    try { this._sp = wx.getLaunchOptionsSync().scene === 1154; } catch (e) { this._sp = false; }
    const id = (options && options.id) || '';
    this.setData({ id: id, spMode: this._sp });
    if (this._sp) return;
    /* 审核模式：找搭子入口全部隐藏，误入直接退出 */
    if (config.AUDIT_MODE) {
      util.toast('该功能暂未开放');
      setTimeout(function () { wx.navigateBack(); }, 800);
      return;
    }
    this._cmtPage = 1;
    this._cmtHasMore = false;
    this._cmtLoading = false;
    if (id) this.load(id);
  },

  /** 转发给好友：路径带搭子帖 id，好友点开直达详情 */
  onShareAppMessage: function () {
    const p = this.data.post || {};
    if (this.data.id) action.act('share', 'dazi', this.data.id);
    return {
      title: p.title || '柚安觅 · 找个搭子',
      path: config.ROUTE.daziDetail + '?id=' + (this.data.id || '')
    };
  },

  /** 分享到朋友圈：query 与好友分享保持同一参数，避免打开后取不到 id */
  onReachBottom: function () {
    if (!this._cmtHasMore || this._cmtLoading) return;
    this.loadComments(this._cmtPage + 1, true);
  },

  /* ---------------- 帖子 ---------------- */

  load: function (id) {
    const self = this;
    services.dazi.detail(id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '帖子不存在或已删除');
        return;
      }
      const post = res.data;
      cloud.track('dazi_view', { id: post.id });
      /* P7：浏览记录（本地 storage，history 页可回看） */
      services.history.add({ type: 'dazi', id: post.id, title: post.title, cover_text: post.cat || '' });
      const me = store.getUser();
      self.setData({
        post: post,
        icon: config.DAZI_ICONS[post.cat] || config.DAZI_ICONS['其他'] || { ic: '🎯', bg: '#F3F4F6' },
        isMine: !!me && String(post.user_id) === String(me.id)
      });
      self._loadExtra(post);
      self.loadComments(1, false);
    });
  },

  /** 发起人业主认证（只有 owner_verified=1 才显示「已认证业主」，未认证不显示） */
  _loadExtra: function (post) {
    const self = this;
    services.user.getUserHome(post.user_id).then(function (res) {
      if (res && res.ok && res.data.user) {
        self.setData({ ownerVerified: Number(res.data.user.owner_verified) === 1 });
      }
    });
  },

  /* ---------------- 评论区（独立表，时间正序分页） ---------------- */

  loadComments: function (page, append) {
    const self = this;
    this._cmtLoading = true;
    services.dazi.comments({
      post_id: this.data.id,
      page: page,
      pageSize: config.LIMITS.PAGE_SIZE
    }).then(function (res) {
      self._cmtLoading = false;
      if (!res || !res.ok) return;
      const me = store.getUser();
      const d = res.data || {};
      const rows = (d.list || []).map(function (c) {
        return Object.assign({}, c, {
          time_text: util.timeAgo(c.create_time),
          isMine: !!me && String(c.user_id) === String(me.id)
        });
      });
      self._cmtPage = page;
      self._cmtHasMore = !!d.hasMore;
      self.setData({
        comments: append ? self.data.comments.concat(rows) : rows,
        commentTotal: d.total || 0
      });
    }).catch(function () {
      self._cmtLoading = false;
    });
  },

  onDraft: function (e) {
    this.setData({ draft: e.detail.value });
  },

  /** 发表评论：requireLogin + 机审命中即拦；成功后重拉首页评论与计数 */
  onSend: function () {
    const self = this;
    const text = String(this.data.draft || '').trim();
    if (!text) {
      util.toast('说点什么再发送吧');
      return;
    }
    if (this.data.sending) return;
    this.setData({ sending: true });
    services.dazi.comment({ post_id: this.data.id, content: text }).then(function (res) {
      self.setData({ sending: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '评论失败');
        return;
      }
      util.toast('评论已发布', true);
      self.setData({ draft: '' });
      self.loadComments(1, false);
    });
  },

  /** 删除自己的评论（适配层 needOwner 拦他人与管理员放行） */
  onDelComment: function (e) {
    const self = this;
    const cid = e.currentTarget.dataset.id;
    wx.showModal({
      title: '删除评论',
      content: '确定删除这条评论吗？',
      confirmColor: '#D9534F',
      success: function (m) {
        if (!m.confirm) return;
        services.dazi.removeComment(cid).then(function (res) {
          if (!res || !res.ok) {
            util.toast((res && res.msg) || '删除失败');
            return;
          }
          util.toast('已删除', true);
          self.loadComments(1, false);
        });
      }
    });
  },

  /* ---------------- 跳转与底部操作 ---------------- */

  goAuthor: function () {
    if (!this.data.post) return;
    wx.navigateTo({ url: config.ROUTE.userHome + '?id=' + this.data.post.user_id });
  },

  goCommentUser: function (e) {
    const uid = e.currentTarget.dataset.uid;
    if (uid) wx.navigateTo({ url: config.ROUTE.userHome + '?id=' + uid });
  },

  /** 「💬 咨询」：P6 起 convs 落地，ensureConv 幂等建搭子会话，拿 session_id 直达聊天页 */
  onConsult: function () {
    const post = this.data.post || {};
    if (!post.user_id) return;
    services.chat.ensureConv('dazi', post.user_id, post.id).then(function (res) {
      if (!res || !res.ok || !res.data || !res.data.session_id) {
        util.toast((res && res.msg) || '暂时无法发起会话');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + res.data.session_id });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 「🚩 报错」：P8 统一工单入口，report 页锁定对象类型与 ID */
  onReport: function () {
    wx.navigateTo({ url: config.ROUTE.report + '?target_type=dazi&target_id=' + this.data.id });
  },

  /** 本人帖删除（连带删评论），成功后返回上一页 */
  onRemove: function () {
    const self = this;
    wx.showModal({
      title: '删除帖子',
      content: '删除后该搭子帖与其下评论将一并移除，确定删除吗？',
      confirmColor: '#D9534F',
      success: function (m) {
        if (!m.confirm) return;
        services.dazi.remove(self.data.id).then(function (res) {
          if (!res || !res.ok) {
            util.toast((res && res.msg) || '删除失败');
            return;
          }
          util.toast('已删除', true);
          setTimeout(function () { wx.navigateBack(); }, 600);
        });
      }
    });
  }
});
