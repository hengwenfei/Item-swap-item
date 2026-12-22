/**
 * 我的兑换记录（P3 兑换链路补充）
 * 实物订单展示发货状态；商家权益展示券码 / 有效期 / 使用说明，券码支持复制。
 * 数据由 coin.myExchanges 聚合，状态与过期标记在服务端计算。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');

Page({
  data: {
    list: [],
    loading: true
  },

  onLoad: function () {
    this.load();
  },

  onShow: function () {
    /* 兑换后返回时刷新，保证新券立即出现 */
    if (this._shown) this.load();
    this._shown = true;
  },

  load: function () {
    const self = this;
    this.setData({ loading: true });
    services.coin.myExchanges({ page: 1, pageSize: 50 }).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ loading: false });
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      self.setData({
        list: (res.data && res.data.list) || [],
        loading: false
      });
    });
  },

  onCopy: function (e) {
    const code = e.currentTarget.dataset.code || '';
    if (!code) return;
    wx.setClipboardData({
      data: code,
      success: function () { util.toast('券码已复制'); }
    });
  },

  onGift: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/gift-detail/gift-detail?id=' + id });
  }
});
