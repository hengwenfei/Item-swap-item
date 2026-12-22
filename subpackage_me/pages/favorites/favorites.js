/**
 * 我的收藏
 *
 * 数据事实（favorite.list 返回行）：每行是「帖子快照 + post_type + favorite_time」，
 * 帖子 id 只在 o.id 上，行里【没有 post_id】，也【没有 is_favorite】。
 * 而 goods-card / want-card 依赖 item.is_favorite 决定收藏态，
 * favorite.toggle 需要 (post_type, post_id)，所以这里必须做一次字段映射。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');
const auth = require('../../../core/auth');

/** config.STATUS_TAG 不含审核状态键，页面自建兜底 */
const AUDIT_TAG = {
  pending: 'tag-warn',
  machine_reject: 'tag-danger',
  manual_reject: 'tag-danger',
  pass: 'tag-primary'
};

const PAGE_SIZE = 10;

/* 页签与邻里帮最新板块对齐：卖 / 租 / 送（不提供求物） */
const TABS = [
  { value: '', text: '全部' },
  { value: 'sale', text: '卖' },
  { value: 'rent', text: '租' },
  { value: 'give', text: '送' }
];

/** 收藏接口只按 goods/want 分集合，卖租送需在客户端按帖子 type 再筛一层 */
const GOODS_TYPE_BY_TAB = { sale: 'sale', rent: 'rent', give: 'give' };

/** mock 成功响应的 msg 默认是英文 'success'，需要中文兜底 */
function msgOf(res, def) {
  const m = res && res.msg;
  return (m && m !== 'success') ? m : def;
}

/** 收藏行 -> 卡片视图模型：补齐 post_id / is_favorite / 状态标签 / CSS 占位首字 */
function normalize(row) {
  const nested = row.post || {};
  const o = Object.assign({}, nested, row);
  o.post_type = row.post_type || nested.post_type || (o.want_type !== undefined ? 'want' : 'goods');
  o.post_id = row.post_id || row.id || nested.id || '';
  o.id = o.post_id;
  o.is_favorite = true;
  o.status_text = o.status_text || config.STATUS_TEXT[o.status] || o.status || '';
  o.status_tag = o.status_tag || config.STATUS_TAG[o.status] || AUDIT_TAG[o.audit_status] || 'tag';
  o.cover_text = o.cover_text || String(o.title || '').substr(0, 1);
  /* 类型文案与邻里帮一致：出售 / 出租 / 赠送，不再统一显示「闲置」 */
  o.type_text = o.post_type === 'want'
    ? '求物'
    : (config.GOODS_TYPE_TEXT[o.type] || o.type_text || '闲置');
  o.desc = o.summary || o.description || o.content || '';
  if (!o.desc) {
    const parts = [];
    if (o.post_type === 'want') {
      if (o.budget) parts.push('预算 ¥' + o.budget);
    } else if (o.price) {
      parts.push('¥' + o.price);
    }
    if (o.type_text && o.type_text !== o.status_text) parts.push(o.type_text);
    o.desc = parts.join(' · ');
  }
  if (!o.time_text && row.favorite_time) o.time_text = util.timeAgo(row.favorite_time);
  return o;
}

Page({
  data: {
    tabs: TABS,
    postType: '',
    list: [],
    page: 1,
    pageSize: PAGE_SIZE,
    hasMore: false,
    total: 0,
    loading: true,
    loadingMore: false
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function () {
    this._first = true;
    this.load(1, false);
  },

  onShow: function () {
    if (this._first) {
      this._first = false;
      return;
    }
    this.reload();
  },

  onPullDownRefresh: function () {
    this.reload();
    wx.stopPullDownRefresh();
  },

  onReachBottom: function () {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  /* ---------------- 数据 ---------------- */

  reload: function () {
    this.setData({ page: 1, list: [], hasMore: false, total: 0, loading: true, loadingMore: false });
    this.load(1, false);
  },

  load: function (page, append) {
    const self = this;
    const tab = this.data.postType;
    const filterType = GOODS_TYPE_BY_TAB[tab] || '';
    /* 卖/租/送 是帖子 type 的二级筛选，收藏接口只认 goods/want；
       卖租送一次拉全量后本地过滤，避免分页把同类型结果切碎 */
    const pageSize = filterType ? 100 : PAGE_SIZE;
    const query = { page: page || 1, pageSize: pageSize, post_type: 'goods', with_hidden: 1 };

    if (append) this.setData({ loadingMore: true });
    else this.setData({ loading: true });

    return services.favorite.list(query).then(function (res) {
      /* 分类已切换，丢弃过期响应 */
      if (self.data.postType !== tab) return;
      self.setData({ loading: false, loadingMore: false });
      if (!res || !res.ok) {
        util.toast(msgOf(res, '加载失败，请稍后重试'));
        if (!append) self.setData({ list: [], hasMore: false });
        return;
      }
      const d = res.data || {};
      const isArr = Array.isArray(d);
      let rows = (isArr ? d : (d.list || [])).map(normalize);
      if (filterType) {
        rows = rows.filter(function (o) { return o.type === filterType; });
      }
      self.setData({
        list: append ? self.data.list.concat(rows) : rows,
        page: isArr ? (page || 1) : (d.page || page || 1),
        total: filterType ? rows.length : (isArr ? rows.length : (d.total || 0)),
        hasMore: filterType ? false : (isArr ? false : !!d.hasMore)
      });
    }).catch(function () {
      if (self.data.postType !== tab) return;
      self.setData({ loading: false, loadingMore: false });
      if (!append) self.setData({ list: [], hasMore: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 取消收藏成功后本地摘除该项，避免整页重刷 */
  removeLocal: function (postType, postId) {
    const list = this.data.list.slice();
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      if (String(list[i].post_id) === String(postId) && list[i].post_type === postType) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return;
    list.splice(idx, 1);
    const total = Math.max(0, (this.data.total || 0) - 1);
    this.setData({
      list: list,
      total: total,
      hasMore: this.data.hasMore || list.length < total
    });
  },

  /* ---------------- 交互 ---------------- */

  onTab: function (e) {
    const type = e.currentTarget.dataset.type || '';
    if (type === this.data.postType) return;
    this.setData({ postType: type });
    this.reload();
  },

  onCardTap: function (e) {
    const item = (e.detail && e.detail.item) || (e.currentTarget && e.currentTarget.dataset.item) || {};
    const id = item.post_id || item.id;
    if (!id) return;
    const base = item.post_type === 'want' ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
    wx.navigateTo({ url: base + '?id=' + id });
  },

  onFavorite: function (e) {
    const self = this;
    const item = (e.detail && e.detail.item) || (e.currentTarget && e.currentTarget.dataset.item) || {};
    const postId = item.post_id || item.id;
    if (!postId) return;
    services.favorite.toggle(item.post_type, postId).then(function (res) {
      if (!res || !res.ok) {
        util.toast(msgOf(res, '操作失败'));
        return;
      }
      /* service 已给中文文案：已加入收藏 / 已取消收藏 */
      util.toast(msgOf(res, '已更新收藏'));
      if (res.data && res.data.favorited === false) {
        self.removeLocal(item.post_type, postId);
      }
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  goIndex: function () {
    /* 同步新版邻里帮：卖 / 租 / 送，不再回退旧版闲置/求物列表 */
    wx.switchTab({ url: config.ROUTE.neighbor });
  },

  /* ---------------- 管理：隐藏 / 显示 · 删除 ---------------- */

  /** 本地更新一条字段（隐藏 toggle 用，不摘除） */
  updateLocal: function (postType, postId, patch) {
    const list = this.data.list.map(function (it) {
      return String(it.post_id) === String(postId) && it.post_type === postType
        ? Object.assign({}, it, patch) : it;
    });
    this.setData({ list: list });
  },

  /** 隐藏 / 显示切换：隐藏后卡片灰显仍在列表里，再点一次眼睛恢复 */
  onHide: function (e) {
    const self = this;
    const item = (e.currentTarget && e.currentTarget.dataset.item) || {};
    const postId = item.post_id || item.id;
    if (!postId) return;
    const target = item.hidden ? 0 : 1;
    services.favorite.setHidden(item.post_type, postId, target).then(function (res) {
      if (!res || !res.ok) {
        util.toast(msgOf(res, '操作失败'));
        return;
      }
      util.toast(target ? '已隐藏' : '已显示');
      self.updateLocal(item.post_type, postId, { hidden: target });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  onDelete: function (e) {
    const self = this;
    const item = (e.currentTarget && e.currentTarget.dataset.item) || {};
    const postId = item.post_id || item.id;
    if (!postId) return;
    wx.showModal({
      title: '取消收藏',
      content: '确定取消收藏该内容吗？',
      confirmText: '删除',
      confirmColor: '#FA5151',
      success: function (r) {
        if (!r.confirm) return;
        services.favorite.toggle(item.post_type, postId).then(function (res) {
          if (!res || !res.ok) {
            util.toast(msgOf(res, '操作失败'));
            return;
          }
          util.toast('已取消收藏');
          self.removeLocal(item.post_type, postId);
        }).catch(function () {
          util.toast('网络异常，请稍后重试');
        });
      }
    });
  },

  goPublish: function () {
    if (!auth.guestGuard('登录后才能发布')) return;
    /* 新版单页发布，默认停留在「卖」，可切换租 / 送 */
    wx.navigateTo({ url: config.ROUTE.publishSwap + '?tab=idle' });
  }
});
