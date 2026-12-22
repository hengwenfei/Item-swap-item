/**
 * 热心邻居榜（原首页第三段，入口收敛到「我的」页）
 * 原型 homeHotSec / hotWall / rankBoard（需求文档/index1.html L675-699、L347-396）。
 * 数据：coin.rank(range) → { list, me }；未登录由 service 层引导登录。
 * 事件：时间范围切换重拉；点榜上邻居进 TA 的主页。
 */
const services = require('../../../services/index');
const store = require('../../../core/store');
const config = require('../../../core/config');
const util = require('../../../core/util');

Page({
  data: {
    range: 'week',
    rank: null,
    meRank: null
  },

  onLoad: function () {
    this.load(this.data.range);
  },

  load: function (range) {
    const self = this;
    services.coin.rank(range).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ rank: null, meRank: null });
        /* 未登录（1401）由 service 层跳登录页，这里不再叠 toast */
        if (!res || res.code !== 1401) util.toast((res && res.msg) || '榜单加载失败');
        return;
      }
      const me = store.getUser() || {};
      self.setData({
        rank: { list: res.data.list || [], me: res.data.me || {} },
        meRank: Object.assign({}, res.data.me || {}, { nickName: me.nickName || '我' })
      });
    }).catch(function () {
      self.setData({ rank: null, meRank: null });
    });
  },

  onRange: function (e) {
    const r = e.detail.range;
    if (!r || r === this.data.range) return;
    this.setData({ range: r });
    this.load(r);
  },

  onUser: function (e) {
    const id = e.detail.userId;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.userHome + '?id=' + id });
  },

  /* 我的排名卡 / 我的榜单行：进柚币明细看热心值来源 */
  onMe: function () {
    wx.navigateTo({ url: config.ROUTE.coinLog });
  }
});
