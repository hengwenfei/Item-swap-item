/**
 * 社区资讯列表页（P3 · subpackage_me）
 * 原型 news()（需求文档/index1.html L792-808）。
 * 7 分类轻简文字 chips（NEWS_CATS，支持 cat query 预选）+
 * news-row 行式列表 + 白卡空态 + 底部纠错虚线卡（纠错奖励读 coin.rules near_info，
 * 由 P8 报错核实链路兑现；后台停用时只提示反馈处理结果）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

Page({
  data: {
    cats: config.NEWS_CATS,
    cat: config.NEWS_CATS[0],
    total: 0,
    rows: [],
    /** 纠错奖励后缀（coin.rules near_info，后台可配） */
    fixText: '（+5 柚币）'
  },

  onLoad: function (options) {
    const cat = (options && options.cat) || '';
    if (config.NEWS_CATS.indexOf(cat) > -1) {
      this.setData({ cat: cat });
    }
    this.load();
    this.applyRule();
  },

  /** 纠错奖励文案：规则停用则不展示奖励数值 */
  applyRule: function () {
    const self = this;
    services.coin.rules().then(function (res) {
      if (!res || !res.ok) { return; }
      const r = (res.data && res.data.map && res.data.map.near_info) || null;
      const d = r ? (Number(r.delta) || 0) : 5;
      const on = !!r && r.enabled !== false && d > 0;
      self.setData({ fixText: on ? '（+' + d + ' 柚币）' : '' });
    });
  },

  onShow: function () {
    /* 详情页返回时刷新列表（view_count 等后台态变化；新建资讯经审核后也会出现） */
    if (this._shown) this.load();
    this._shown = true;
  },

  load: function () {
    const self = this;
    services.news.list({ cat: this.data.cat, pageSize: 100 }).then(function (res) {
      if (!res || !res.ok) return;
      const list = (res.data.list || []).map(function (n) {
        const m = config.NEWS_ICONS[n.cat] || {};
        const dateText = n.date || util.formatDate(n.create_time);
        /* 营业状态三态（原型 shopOpen）：true 营业中 / false 已休息 / null 以门店为准 */
        const open = n.cat === '商家' ? util.shopOpen(n.hours) : null;
        const state = open === null
          ? { text: '以门店为准', cls: 'na' }
          : (open ? { text: '营业中', cls: 'open' } : { text: '已休息', cls: 'closed' });
        return Object.assign({}, n, {
          time_text: util.timeAgo(n.create_time),
          /* 商家卡（原型 merchantRow）：缩略图 / 分类图标 / 营业状态 */
          thumb: (Array.isArray(n.images) && n.images[0]) || n.cover || '',
          icon: m.ic || '📰',
          iconBg: m.bg || '#EAF6EF',
          /* 商家卡标题：优先店名，缺失时回退标题，避免只剩缩略图 */
          displayName: n.cat === '商家' ? (n.shop || n.title || '商家') : (n.title || ''),
          dateText: dateText,
          metaText: '商家发布 · ' + dateText,
          statusText: state.text,
          statusCls: state.cls
        });
      });
      self.setData({
        rows: list,
        total: res.data.total || 0
      });
    });
  },

  onCat: function (e) {
    const cat = e.currentTarget.dataset.cat;
    if (cat === this.data.cat) return;
    this.setData({ cat: cat });
    this.load();
  },

  /** 右上角 / 空态「我来提供」：带当前分类预选 */
  onProvide: function () {
    wx.navigateTo({
      url: '/pages/publish-nearby/publish-nearby?cat=' + encodeURIComponent(this.data.cat)
    });
  },

  onItem: function (e) {
    wx.navigateTo({ url: config.ROUTE.newsDetail + '?id=' + e.detail.id });
  },

  /** 商家卡点击（原型 merchantRow 整卡可点） */
  onMerchant: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.newsDetail + '?id=' + id });
  },

  /** 纠错：跳现有 report 页带 t=资讯（奖励口径由 report 页统一按 near_info 渲染） */
  onFix: function () {
    wx.navigateTo({ url: config.ROUTE.report + '?t=' + encodeURIComponent('资讯') });
  }
});
