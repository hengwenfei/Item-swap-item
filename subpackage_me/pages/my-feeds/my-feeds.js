/**
 * 我的动态：我发布过的动态（按发布时间倒序，双列瀑布流）
 * 数据口径：services.feed.list({ user_id }) 只返回已上线动态；
 * 点击卡片进动态详情；空态引导去发动态；底部保留「我的发布」入口管理闲置。
 */
const services = require('../../../services/index');
const store = require('../../../core/store');
const util = require('../../../core/util');
const config = require('../../../core/config');

const PAGE_SIZE = 20;

/** 双列瀑布：按下标奇偶分列，保持与首页一致的从左到右顺序 */
function splitCols(list) {
  const col1 = [];
  const col2 = [];
  list.forEach(function (it, i) {
    (i % 2 === 0 ? col1 : col2).push(it);
  });
  return { col1: col1, col2: col2 };
}

Page({
  data: {
    list: [],
    col1: [],
    col2: [],
    page: 1,
    total: 0,
    hasMore: false,
    loading: true,
    loadingMore: false
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function () {
    this._first = true;
    this.reload();
  },

  onShow: function () {
    if (this._first) {
      this._first = false;
      return;
    }
    this.reload();
  },

  onPullDownRefresh: function () {
    this.reload().then(function () { wx.stopPullDownRefresh(); });
  },

  onReachBottom: function () {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  /* ---------------- 数据 ---------------- */

  reload: function () {
    this.setData({ page: 1, list: [], col1: [], col2: [], total: 0, hasMore: false, loading: true, loadingMore: false });
    return this.load(1, false);
  },

  load: function (page, append) {
    const self = this;
    const uid = store.getUserId();
    if (!uid) {
      this.setData({ loading: false });
      return Promise.resolve();
    }
    this.setData(append ? { loadingMore: true } : { loading: true });

    return services.feed.list({ user_id: uid, page: page, pageSize: PAGE_SIZE, with_hidden: 1 }).then(function (res) {
      self.setData({ loading: false, loadingMore: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败，请稍后重试');
        return;
      }
      const d = res.data || {};
      const rows = d.list || [];
      const list = append ? self.data.list.concat(rows) : rows;
      self.setData(Object.assign({
        list: list,
        page: page,
        total: d.total || list.length,
        hasMore: !!d.hasMore
      }, splitCols(list)));
    }).catch(function () {
      self.setData({ loading: false, loadingMore: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /* ---------------- 跳转 ---------------- */

  onCard: function (e) {
    const id = e.detail && e.detail.id;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.feedDetail + '?id=' + id });
  },

  onEmpty: function () {
    wx.navigateTo({ url: config.ROUTE.publishFeed });
  },

  /** 闲置发布管理（下架 / 暂停等）仍走原「我的发布」页 */

  /* ---------------- 管理：隐藏 / 删除 ---------------- */

  /** 本地摘除一条并重排双列（删除用） */
  removeLocal: function (id) {
    const list = this.data.list.filter(function (it) { return String(it.id) !== String(id); });
    this.setData(Object.assign(
      { list: list, total: Math.max(0, (this.data.total || 1) - 1) },
      splitCols(list)
    ));
  },

  /** 本地更新一条字段并重排双列（隐藏 / 显示 toggle 用，不摘除） */
  updateLocal: function (id, patch) {
    const list = this.data.list.map(function (it) {
      return String(it.id) === String(id) ? Object.assign({}, it, patch) : it;
    });
    this.setData(Object.assign({ list: list }, splitCols(list)));
  },

  /** 隐藏 / 显示切换：隐藏后卡片灰显仍在列表里，再点一次眼睛恢复 */
  onHide: function (e) {
    const self = this;
    const d = e.detail || {};
    if (!d.id) return;
    const target = d.hidden ? 0 : 1;
    services.feed.hide(d.id, target).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      util.toast(target ? '已隐藏' : '已显示');
      self.updateLocal(d.id, { hidden: target });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  onDelete: function (e) {
    const self = this;
    const id = e.detail && e.detail.id;
    if (!id) return;
    wx.showModal({
      title: '删除动态',
      content: '删除后不可恢复，确定删除这条动态吗？',
      confirmText: '删除',
      confirmColor: '#FA5151',
      success: function (r) {
        if (!r.confirm) return;
        services.feed.remove(id).then(function (res) {
          if (!res || !res.ok) {
            util.toast((res && res.msg) || '操作失败');
            return;
          }
          util.toast('已删除');
          self.removeLocal(id);
        }).catch(function () {
          util.toast('网络异常，请稍后重试');
        });
      }
    });
  }
});
