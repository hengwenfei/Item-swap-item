/**
 * 全局搜索（原型 globalSearch / searchResultsHTML L1417-1446）
 *
 * 覆盖：动态 / 商家 / 社区资讯 / 社区活动 / 闲置 / 找搭子 / 求购。
 * 结果按类型分组（「类型 · N 条」），组内是白卡「标题 + 副文」，点卡片进对应详情。
 * 数据来源全部走 services 门面：feed / news / goods / want 支持关键词；
 * dazi 暂无关键词入参，拉一页后按标题/描述本地过滤。
 */
const config = require('../../core/config');
const globalSearch = require('../../utils/global-search');

const HISTORY_KEY = 'search_history_v1';
const HISTORY_MAX = 10;

function readHistory() {
  try {
    const list = wx.getStorageSync(HISTORY_KEY);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

Page({
  data: {
    kw: '',
    focus: false,
    loading: false,
    searched: false,
    history: [],
    groups: [],
    total: 0
  },

  onLoad: function () {
    this._seq = 0;
    this.setData({ history: readHistory(), focus: true });
  },

  onUnload: function () {
    if (this._timer) clearTimeout(this._timer);
  },

  onInput: function (e) {
    const kw = (e && e.detail && e.detail.value) || '';
    this.setData({ kw: kw });
    if (this._timer) clearTimeout(this._timer);
    if (!String(kw).trim()) {
      this._seq = (this._seq || 0) + 1;
      this.setData({ groups: [], total: 0, loading: false, searched: false });
      return;
    }
    const self = this;
    this._timer = setTimeout(function () { self._search(); }, 400);
  },

  onConfirm: function () {
    if (this._timer) clearTimeout(this._timer);
    this._search();
  },

  onClearKw: function () {
    if (this._timer) clearTimeout(this._timer);
    this._seq = (this._seq || 0) + 1;
    this.setData({ kw: '', groups: [], total: 0, loading: false, searched: false });
  },

  onCancel: function () {
    wx.navigateBack({ delta: 1 });
  },

  onHistoryTap: function (e) {
    const kw = e.currentTarget.dataset.kw || '';
    if (!kw) return;
    this.setData({ kw: kw });
    this._search();
  },

  onClearHistory: function () {
    try { wx.removeStorageSync(HISTORY_KEY); } catch (e) { /* 忽略存储异常 */ }
    this.setData({ history: [] });
  },

  onRowTap: function (e) {
    const d = e.currentTarget.dataset;
    if (!d.id) return;
    const route = d.kind === 'news' ? config.ROUTE.newsDetail
      : (d.kind === 'goods' ? config.ROUTE.goodsDetail
        : (d.kind === 'want' ? config.ROUTE.wantDetail
          : (d.kind === 'dazi' ? config.ROUTE.daziDetail : config.ROUTE.feedDetail)));
    wx.navigateTo({ url: route + '?id=' + encodeURIComponent(d.id) });
  },

  /* ---------------- 查询 ---------------- */

  _search: function () {
    const self = this;
    const kw = String(this.data.kw || '').trim();
    if (!kw) return;
    const seq = (this._seq || 0) + 1;
    this._seq = seq;
    this.setData({ loading: true, searched: true, groups: [], total: 0 });
    this._saveHistory(kw);

    globalSearch.search(kw).then(function (result) {
      if (seq !== self._seq) return;
      self.setData({
        groups: result.groups,
        total: result.total,
        loading: false
      });
    }).catch(function () {
      if (seq !== self._seq) return;
      self.setData({ groups: [], total: 0, loading: false });
    });
  },

  _saveHistory: function (kw) {
    const list = readHistory().filter(function (s) { return s !== kw; });
    list.unshift(kw);
    const next = list.slice(0, HISTORY_MAX);
    try { wx.setStorageSync(HISTORY_KEY, next); } catch (e) { /* 忽略存储异常 */ }
    this.setData({ history: next });
  }
});
