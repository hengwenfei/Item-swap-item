/**
 * 浏览记录（P7，原型 history L1279-1286）
 * 数据来自 services.history（一期本地 storage，mock / cloud 零差异）；
 * 各详情页 view 时顺手 add(type/id/title)，本页只读 + 清空。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** type → 详情路由（与详情页 view 埋点处的 history.add type 一一对应） */
const TYPE_URL = {
  goods: config.ROUTE.goodsDetail,
  want: config.ROUTE.wantDetail,
  feed: config.ROUTE.feedDetail,
  news: config.ROUTE.newsDetail,
  dazi: config.ROUTE.daziDetail,
  user: config.ROUTE.userHome
};

const TYPE_TEXT = {
  goods: '闲置',
  want: '求物',
  feed: '动态',
  news: '资讯',
  dazi: '搭子',
  user: '邻居'
};

Page({
  data: {
    list: []
  },

  onShow: function () {
    this.load();
  },

  load: function () {
    const res = services.history.list();
    const rows = ((res && res.data) || []).map(function (r) {
      const o = Object.assign({}, r);
      o.type_text = TYPE_TEXT[r.type] || '浏览';
      return o;
    });
    this.setData({ list: rows });
  },

  onItem: function (e) {
    const item = e.currentTarget.dataset.item;
    const url = TYPE_URL[item.type];
    if (!url) return;
    wx.navigateTo({ url: url + '?id=' + item.id });
  },

  onClear: function () {
    const self = this;
    util.confirm('将清空全部浏览记录，确定继续？').then(function (yes) {
      if (!yes) return;
      services.history.clearAll();
      util.toast('已清空浏览记录');
      self.load();
    }).catch(function () {});
  }
});
