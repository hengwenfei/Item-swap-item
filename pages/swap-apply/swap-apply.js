/**
 * 提交置换申请页
 * 职责：展示目标帖子摘要，收集申请留言（必填）与可选的交换物，调用 services.apply.create 提交。
 * 规则：post_type=goods 且目标为「置换」类型时，才拉取 services.goods.selectable() 让用户挑交换物；
 *      selectable() 不接受参数且直接返回数组（非分页对象），页面做兼容取值；
 *      留言先本地非空校验，再由服务端风控判定，命中 3001/4003/4004 用弹窗提示并保留已填内容。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');

/** 本页关心的业务错误码（页面只允许依赖 services / core，故在此就近声明） */
const CODE = {
  RISK_BLOCKED: 3001, // 内容被安全风控拦截
  DUPLICATE: 4003,    // 重复申请
  CONTROLLED: 4004    // 账号被管控限制
};

Page({
  data: {
    loaded: false,
    postType: 'goods',
    postId: '',
    post: null,

    chatSafety: '',
    message: '',
    msgLen: 0,
    msgMax: config.LIMITS.APPLY_MESSAGE_MAX,

    showOffer: false,
    offers: [],
    offerLoaded: false,
    offerPostId: '',
    offerTitle: '',

    submitting: false
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function (options) {
    const opts = options || {};
    this.setData({
      postType: opts.post_type === 'want' ? 'want' : 'goods',
      postId: opts.post_id || '',
      chatSafety: services.config.texts().chatSafety
    });
    this.loadPost();
  },

  /* ---------------- 数据 ---------------- */

  /** 目标帖子摘要：闲置走 goods.detail，求物走 want.detail */
  loadPost: function () {
    const self = this;
    const id = this.data.postId;
    if (!id) {
      this.setData({ loaded: true, post: null });
      return Promise.resolve();
    }

    const svc = this.data.postType === 'want' ? services.want : services.goods;
    return svc.detail(id).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ loaded: true, post: null });
        if (res && res.msg) util.toast(res.msg);
        return;
      }
      const post = res.data || {};
      post.images = post.images || [];
      // 仅「闲置 + 置换」需要挑交换物；求物帖与出售帖不需要
      const showOffer = self.data.postType === 'goods' && post.type === config.GOODS_TYPE.EXCHANGE;
      self.setData({ loaded: true, post: post, showOffer: showOffer });
      if (showOffer) self.loadOffers();
    }).catch(function () {
      self.setData({ loaded: true, post: null });
    });
  },

  /** 我的可交换闲置（selectable 返回数组，兼容分页对象两种形态） */
  loadOffers: function () {
    const self = this;
    return services.goods.selectable({}).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ offerLoaded: true, offers: [] });
        return;
      }
      const rows = Array.isArray(res.data) ? res.data : ((res.data && res.data.list) || []);
      self.setData({ offerLoaded: true, offers: rows });
    }).catch(function () {
      self.setData({ offerLoaded: true, offers: [] });
    });
  },

  /* ---------------- 表单 ---------------- */

  onMessageInput: function (e) {
    const value = e.detail.value || '';
    this.setData({ message: value, msgLen: value.length });
  },

  /** 选择交换物：再次点击已选项可取消 */
  onSelectOffer: function (e) {
    const ds = e.currentTarget.dataset;
    if (String(ds.id) === String(this.data.offerPostId)) {
      this.setData({ offerPostId: '', offerTitle: '' });
      return;
    }
    this.setData({ offerPostId: ds.id, offerTitle: ds.title || '' });
  },

  goPublishGoods: function () {
    wx.navigateTo({ url: config.ROUTE.publishGoods });
  },

  /* ---------------- 提交 ---------------- */

  onSubmit: function () {
    const self = this;
    if (this.data.submitting) return;

    const message = String(this.data.message || '').trim();
    if (!message) {
      util.toast('请填写申请留言');
      return;
    }

    this.setData({ submitting: true });
    util.loading('提交中');

    services.apply.create({
      post_type: this.data.postType,
      post_id: this.data.postId,
      message: message,
      offer_post_id: this.data.offerPostId || '',
      offer_title: this.data.offerTitle || ''
    }).then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });

      if (res && res.ok) {
        util.toast(res.msg || '申请已提交');
        // 留一点时间让 toast 可见，再回到详情页（详情页 onShow 会刷新申请数）
        setTimeout(function () { wx.navigateBack(); }, 1200);
        return;
      }

      const code = (res && res.code) || 0;
      const msg = (res && res.msg) || '操作失败';
      if (code === CODE.RISK_BLOCKED) {
        wx.showModal({ title: '内容被安全拦截', content: msg, showCancel: false, confirmColor: '#1FA45B' });
      } else if (code === CODE.DUPLICATE) {
        wx.showModal({ title: '重复申请', content: msg, showCancel: false, confirmColor: '#1FA45B' });
      } else if (code === CODE.CONTROLLED) {
        wx.showModal({ title: '账号已被限制', content: msg, showCancel: false, confirmColor: '#1FA45B' });
      } else {
        util.toast(msg);
      }
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  },

  goIndex: function () {
    wx.reLaunch({ url: config.ROUTE.index });
  }
});
