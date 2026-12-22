/**
 * 内容管理台（主理人 / 物业管理员，P7 填充）
 * 原型 manage()（需求文档/index1.html L1223-1241）：guide 提示 + 队列 + 置顶/驳回/删除操作。
 * 职责：管理「当前小区视野内」已上架的闲置帖 / 求物帖 —— 置顶（is_top 列表优先）、
 *       下架（offline 填原因）、删除（仅 admin，物理删除不可逆）。
 * 与 audit 页分工：audit 复核待审内容（通过/驳回）；manage 管理已上架内容的曝光与存续。
 * 规则：
 *  1. 队列数据走 services[kind].list（withContext 自动带定位 + 小区上下文，P9 同语义：主理人仅见本小区）。
 *  2. 置顶写 is_top（公开列表默认排序置顶优先）；取消置顶清零 top_time。
 *  3. 删除按钮仅 admin（super_admin / property_admin）可见，二次确认后物理删除。
 *  4. 下架需填原因（wx.showModal editable），成功后从本地列表移除。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

Page({
  data: {
    isAdmin: false,
    isSuper: false,
    force: false,
    kind: 'goods',
    list: [],
    total: 0,
    page: 1,
    pageSize: config.LIMITS.PAGE_SIZE,
    hasMore: false,
    loading: false,
    loadingMore: false,
    processing: false
  },

  onLoad: function () {
    const admin = !!services.user.isAdmin();
    const me = services.user.current() || {};
    this.setData({
      isAdmin: admin,
      isSuper: me.role === 'super_admin'
    });
    if (admin) this.reload();
  },

  onShow: function () {
    if (!this.data.isAdmin && !this.data.force) return;
    if (!this._shown) {
      this._shown = true;
      return;
    }
    this.reload();
  },

  onPullDownRefresh: function () {
    this.reload().then(function () {
      wx.stopPullDownRefresh();
    }).catch(function () {
      wx.stopPullDownRefresh();
    });
  },

  onReachBottom: function () {
    const d = this.data;
    if (d.loading || d.loadingMore || !d.hasMore) return;
    this.load(d.page + 1, true);
  },

  /** 非管理员：以管理员身份继续（模拟模式自测） */
  onForce: function () {
    this.setData({ force: true });
    this.reload();
  },

  /** 切换闲置帖 / 求物帖 */
  onKind: function (e) {
    const kind = e.currentTarget.dataset.kind;
    if (!kind || kind === this.data.kind) return;
    this.setData({ kind: kind, list: [], total: 0, page: 1, hasMore: false });
    this.reload();
  },

  /** 去审核队列（待复核内容走 audit 页处理） */
  goAudit: function () {
    wx.navigateTo({ url: config.ROUTE.audit });
  },

  reload: function () {
    return this.load(1, false);
  },

  load: function (page, append) {
    const self = this;
    const kind = this.data.kind;
    const svc = kind === 'want' ? services.want : services.goods;
    const patch = append ? { loadingMore: true } : { loading: true };
    this.setData(patch);

    return svc.list({ page: page, pageSize: this.data.pageSize }).then(function (res) {
      if (self.data.kind !== kind) return;
      if (!res || !res.ok) {
        self.setData({ loading: false, loadingMore: false });
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const rows = (d.list || []).map(function (it) { return self.decorate(it); });
      const list = append ? self.data.list.concat(rows) : rows;
      self.setData({
        list: list,
        total: d.total || 0,
        page: d.page || page,
        hasMore: !!d.hasMore,
        loading: false,
        loadingMore: false
      });
    }).catch(function () {
      self.setData({ loading: false, loadingMore: false });
    });
  },

  /** 补充展示字段：置顶态 / 状态标签 / 摘要 */
  decorate: function (it) {
    const o = Object.assign({}, it);
    o.type_text = o.type_text || (o.type ? config.GOODS_TYPE_TEXT[o.type] : config.WANT_TYPE_TEXT[o.want_type]);
    o.summary = buildSummary(o);
    o.nickName = o.nickName || '邻居';
    o.is_top = !!o.is_top;
    return o;
  },

  /** 置顶 / 取消置顶：is_top 影响公开列表默认排序 */
  onTop: function (e) {
    const self = this;
    const item = this.itemOf(e);
    if (!item) return;
    const next = !item.is_top;
    const svc = this.data.kind === 'want' ? services.want : services.goods;
    util.confirm(next
      ? '置顶后《' + item.title + '》将在列表最前展示给邻居'
      : '取消置顶后《' + item.title + '》恢复按时间排序', next ? '置顶' : '取消置顶'
    ).then(function (yes) {
      if (!yes) return;
      self.submit(item.id, function () {
        return svc.setTop(item.id, next);
      }, next ? '已置顶' : '已取消置顶', function (row) {
        /* 本地更新置顶态，不重拉列表（置顶不改变在架状态） */
        item.is_top = !!row.is_top;
        self.setData({ list: self.data.list.slice() });
      });
    }).catch(function () {});
  },

  /** 下架（填原因）：成功后从本地列表移除 */
  onOffline: function (e) {
    const self = this;
    const item = this.itemOf(e);
    if (!item) return;
    const svc = this.data.kind === 'want' ? services.want : services.goods;
    wx.showModal({
      title: '下架原因',
      editable: true,
      placeholderText: '请填写下架原因，会告知发布者',
      confirmColor: '#D9534F',
      success: function (res) {
        if (!res.confirm) return;
        const content = String(res.content || '').trim();
        if (!content) {
          util.toast('请填写下架原因');
          return;
        }
        self.submit(item.id, function () {
          return svc.offline(item.id, content);
        }, '已下架并通知发布者');
      }
    });
  },

  /** 删除（仅 admin）：物理删除不可逆，双重确认 */
  onRemove: function (e) {
    const self = this;
    const item = this.itemOf(e);
    if (!item) return;
    const svc = this.data.kind === 'want' ? services.want : services.goods;
    wx.showModal({
      title: '删除帖子',
      content: '《' + item.title + '》将被物理删除且不可恢复（含申请与评价留痕的关联数据不再可见），确定删除吗？',
      confirmColor: '#D9534F',
      success: function (res) {
        if (!res.confirm) return;
        self.submit(item.id, function () {
          return svc.remove(item.id);
        }, '已删除');
      }
    });
  },

  itemOf: function (e) {
    const i = parseInt(e.currentTarget.dataset.index, 10);
    return this.data.list[i] || null;
  },

  /** 通用提交：防重 + loading + 成功回调（after 可选：本地更新或移除） */
  submit: function (id, fn, okText, after) {
    const self = this;
    if (this.data.processing) return;
    this.setData({ processing: true });
    util.loading('处理中');
    fn().then(function (res) {
      util.hideLoading();
      self.setData({ processing: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      util.toast((res.msg && res.msg !== 'success') ? res.msg : okText, true);
      if (after) { after(res.data || {}); return; }
      self.removeItem(id);
    }).catch(function () {
      util.hideLoading();
      self.setData({ processing: false });
    });
  },

  removeItem: function (id) {
    const list = this.data.list.slice();
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(id)) { idx = i; break; }
    }
    if (idx > -1) list.splice(idx, 1);
    this.setData({
      list: list,
      total: Math.max(0, this.data.total - 1)
    });
  }
});

/** 卡片摘要：与 audit 页同源（成色/价格/期望交换物/预算/可提供） */
function buildSummary(o) {
  if (o.post_type === 'want' || o.want_type !== undefined) {
    if (o.want_type === config.WANT_TYPE.PURCHASE) {
      return '预算上限 ￥' + (o.max_price === undefined || o.max_price === null ? '面议' : o.max_price);
    }
    return '可换：' + (o.offer_desc || '面议');
  }
  const parts = [];
  if (o.condition) parts.push(o.condition);
  if (o.type === config.GOODS_TYPE.SALE) {
    parts.push('￥' + (o.price === undefined || o.price === null ? '面议' : o.price));
  } else if (o.exchange_for) {
    parts.push('想换 ' + o.exchange_for);
  }
  return parts.join(' · ');
}
