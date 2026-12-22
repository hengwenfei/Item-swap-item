/**
 * 我的发布：闲置 / 求物 双 kind 切换 + 状态筛选 + 帖子生命周期操作
 *
 * 写操作（撤回 / 下架 / 暂停 / 恢复 / 重新上架）在 service 层内部已被
 * .catch(function(e){return e;}) 吞掉，业务失败会以 resolved 的 fail 对象回来，
 * 所以一律在 .then 里判 res.ok，不依赖 .catch 捕获业务错误。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** config.STATUS_TAG 不含审核状态键，页面自建兜底 */
const AUDIT_TAG = {
  pending: 'tag-warn',
  machine_reject: 'tag-danger',
  manual_reject: 'tag-danger',
  pass: 'tag-primary'
};

const PAGE_SIZE = 10;

/** mock 成功响应的 msg 默认是英文 'success'，需要中文兜底 */
function msgOf(res, def) {
  const m = res && res.msg;
  return (m && m !== 'success') ? m : def;
}

/** 按 kind 重建状态筛选项，文案统一取 config.STATUS_TEXT */
function buildChips(kind) {
  const onSale = kind === 'want' ? config.WANT_STATUS.VALID : config.GOODS_STATUS.OPEN;
  return [
    { value: '', text: '全部' },
    { value: config.GOODS_STATUS.PENDING_AUDIT, text: config.STATUS_TEXT.pending_audit },
    { value: onSale, text: config.STATUS_TEXT[onSale] },
    { value: config.GOODS_STATUS.NEGOTIATING, text: config.STATUS_TEXT.negotiating },
    { value: config.GOODS_STATUS.DONE, text: config.STATUS_TEXT.done },
    { value: config.GOODS_STATUS.OFFLINE, text: config.STATUS_TEXT.offline },
    { value: config.GOODS_STATUS.REJECTED, text: config.STATUS_TEXT.rejected }
  ];
}

function emptyOf(kind, status) {
  return {
    emptyText: status ? '该状态下暂无内容' : '还没有发布过内容',
    emptyBtn: status ? '' : (kind === 'want' ? '去发布求物' : '去发布闲置')
  };
}

/** 行数据补齐：状态标签、审核文案、CSS 占位首字、操作可用性开关 */
function decorateItem(row) {
  const o = Object.assign({}, row);
  const st = o.status || '';
  o.status_text = o.status_text || config.STATUS_TEXT[st] || st;
  o.status_tag = o.status_tag || config.STATUS_TAG[st] || AUDIT_TAG[o.audit_status] || 'tag';
  o.audit_text = o.audit_text || config.AUDIT_STATUS_TEXT[o.audit_status] || '';
  o.cover_text = o.cover_text || String(o.title || '').substr(0, 1);
  o.reason_text = o.audit_remark || o.reject_reason || '';

  const onSale = st === config.GOODS_STATUS.OPEN || st === config.WANT_STATUS.VALID;
  o.can_withdraw = st === config.GOODS_STATUS.PENDING_AUDIT;
  o.can_offline = onSale;
  o.can_pause = onSale && !o.pause_flag;
  o.can_resume = onSale && !!o.pause_flag;
  o.can_republish = st === config.GOODS_STATUS.OFFLINE;
  o.can_reason = st === config.GOODS_STATUS.REJECTED;
  o.has_ops = o.can_withdraw || o.can_offline || o.can_pause || o.can_resume
    || o.can_republish || o.can_reason;
  return o;
}

Page({
  data: {
    kind: 'goods',
    chips: [],
    status: '',
    list: [],
    page: 1,
    pageSize: PAGE_SIZE,
    hasMore: false,
    total: 0,
    loading: true,
    loadingMore: false,
    emptyText: '还没有发布过内容',
    emptyBtn: '去发布闲置'
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function () {
    this._first = true;
    this.setData({ chips: buildChips('goods') });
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
    const kind = this.data.kind;
    const status = this.data.status;
    const query = { page: page, pageSize: PAGE_SIZE };
    if (status) query.status = status;

    if (append) this.setData({ loadingMore: true });
    else this.setData({ loading: true });

    services[kind].mine(query).then(function (res) {
      // 竞态守卫：kind 或状态已切换则丢弃过期响应
      if (self.data.kind !== kind || self.data.status !== status) return;
      self.setData({ loading: false, loadingMore: false });
      if (!res || !res.ok) {
        util.toast(msgOf(res, '加载失败，请稍后重试'));
        return;
      }
      const d = res.data || {};
      const isArr = Array.isArray(d);
      const rows = (isArr ? d : (d.list || [])).map(decorateItem);
      const list = append ? self.data.list.concat(rows) : rows;
      self.setData({
        list: list,
        page: page,
        total: isArr ? list.length : (d.total || list.length),
        hasMore: isArr ? false : !!d.hasMore
      });
    }).catch(function () {
      if (self.data.kind !== kind || self.data.status !== status) return;
      self.setData({ loading: false, loadingMore: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /* ---------------- 筛选 ---------------- */

  onKind: function (e) {
    const kind = e.currentTarget.dataset.kind;
    if (!kind || kind === this.data.kind) return;
    const patch = { kind: kind, status: '', chips: buildChips(kind) };
    this.setData(Object.assign(patch, emptyOf(kind, '')));
    this.reload();
  },

  onStatus: function (e) {
    const status = e.currentTarget.dataset.value || '';
    if (status === this.data.status) return;
    this.setData(Object.assign({ status: status }, emptyOf(this.data.kind, status)));
    this.reload();
  },

  /* ---------------- 跳转 ---------------- */

  onCardTap: function (e) {
    const item = (e.detail && e.detail.item) || {};
    if (!item.id) return;
    const base = this.data.kind === 'want' ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
    wx.navigateTo({ url: base + '?id=' + item.id });
  },

  onEmpty: function () {
    if (this.data.status) return;
    const url = this.data.kind === 'want' ? config.ROUTE.publishWant : config.ROUTE.publishGoods;
    wx.navigateTo({ url: url });
  },

  onEdit: function (e) {
    const id = e.currentTarget.dataset.id;
    const tab = this.data.kind === 'want' ? 'want' : 'idle';
    wx.navigateTo({ url: config.ROUTE.publishSwap + '?tab=' + tab + '&id=' + id });
  },

  /* ---------------- 写操作 ---------------- */

  onReason: function (e) {
    const item = this.data.list[e.currentTarget.dataset.index];
    if (!item) return;
    wx.showModal({
      showCancel: false,
      title: '未通过原因',
      content: item.audit_remark || item.reject_reason || '内容不符合社区规范',
      confirmColor: '#1FA45B'
    });
  },

  /** 统一执行一次写操作，成功后按当前 kind + 状态重新加载 */
  runWrite: function (promise, okText) {
    const self = this;
    util.loading('处理中');
    promise.then(function (res) {
      util.hideLoading();
      if (!res || !res.ok) {
        util.toast(msgOf(res, '操作失败'));
        return;
      }
      util.toast(msgOf(res, okText));
      self.reload();
    }).catch(function () {
      util.hideLoading();
      util.toast('网络异常，请稍后重试');
    });
  },

  onWithdraw: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    util.confirm('撤回后内容将不再展示，确定撤回这条发布？').then(function (yes) {
      if (!yes) return;
      self.runWrite(services[self.data.kind].offline(id, '用户主动撤回'), '已撤回');
    }).catch(function () {});
  },

  onOffline: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    util.confirm('下架后邻居将看不到该内容，确定下架？').then(function (yes) {
      if (!yes) return;
      self.runWrite(services[self.data.kind].offline(id), '已下架');
    }).catch(function () {});
  },

  onPause: function (e) {
    const id = e.currentTarget.dataset.id;
    this.runWrite(services[this.data.kind].setPause(id, true), '已暂停接受申请');
  },

  onResume: function (e) {
    const id = e.currentTarget.dataset.id;
    this.runWrite(services[this.data.kind].setPause(id, false), '已恢复接受申请');
  },

  onRepublish: function (e) {
    const id = e.currentTarget.dataset.id;
    this.runWrite(services[this.data.kind].republish(id), '已重新上架');
  }
});
