/**
 * 我的申请（申请人窄化视图）
 *
 * 与 apply-manage 的区别：本页只有「我发出的」单一维度，且不提供发布者视角的
 * 婉拒 / 交付操作，只保留买家能做的：取消拍下、去收货、去聊天、去评价。
 *
 * 申请行的字段事实（以 apply service 层 decorate 的输出为准）：
 *  - 没有 nickName，只有 from_nickName / to_nickName
 *  - 没有 apply_status_text，只有 status_text
 *  - 没有 status_tag，标签样式由本页 APPLY_TAG 派生
 *  - 关联帖子在 o.post 子对象里（{id,title,category,status,status_text,type_text,cover_text}）
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** 申请状态 -> status-tag 组件 type */
const APPLY_TAG = {
  pending: 'tag-warn',
  agreed: 'tag-info',
  done: 'tag-primary',
  rejected: 'tag',
  canceled: 'tag'
};

const PAGE_SIZE = 10;

const CHIPS = [
  { value: '', text: '全部' },
  { value: config.APPLY_STATUS.PENDING, text: config.APPLY_STATUS_TEXT.pending },
  { value: config.APPLY_STATUS.AGREED, text: config.APPLY_STATUS_TEXT.agreed },
  { value: config.APPLY_STATUS.REJECTED, text: config.APPLY_STATUS_TEXT.rejected },
  { value: config.APPLY_STATUS.CANCELED, text: config.APPLY_STATUS_TEXT.canceled },
  { value: config.APPLY_STATUS.DONE, text: config.APPLY_STATUS_TEXT.done }
];

/** mock 成功响应的 msg 默认是英文 'success'，需要中文兜底 */
function msgOf(res, def) {
  const m = res && res.msg;
  return (m && m !== 'success') ? m : def;
}

function decorateItem(a) {
  const o = Object.assign({}, a);
  const status = o.status;
  const post = o.post || {};

  o.status_tag = APPLY_TAG[status] || 'tag';
  o.status_text = o.status_text || config.APPLY_STATUS_TEXT[status] || status;

  /* 申请人视角：对方是帖子发布者 */
  o.peer_nick = o.to_nickName || '邻居';
  o.peer_avatar = String(o.peer_nick).substr(0, 1);

  o.post_type_text = o.post_type === 'want' ? '求物' : '闲置';
  o.post_title = o.post_title || post.title || '关联帖子已删除';
  o.post_cover = post.cover_text || String(o.post_title).substr(0, 1);
  o.post_status_text = post.status_text || '';
  o.offer_label = '我提供：' + (o.offer_title || '—');

  const pending = status === config.APPLY_STATUS.PENDING;
  const agreed = status === config.APPLY_STATUS.AGREED;

  /* V92 买家视角：已拍下（pending）可取消；已交付（agreed）去交易记录收货；完成可评价 */
  o.canCancel = pending;
  o.canChat = agreed;
  o.canReceive = agreed;
  o.canEvaluate = status === config.APPLY_STATUS.DONE;
  o.show_ops = o.canCancel || o.canChat || o.canReceive || o.canEvaluate;
  return o;
}

Page({
  data: {
    chips: CHIPS,
    status: '',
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
    const status = this.data.status;
    const query = { page: page || 1, pageSize: PAGE_SIZE };
    if (status) query.status = status;

    if (append) this.setData({ loadingMore: true });
    else this.setData({ loading: true });

    return services.apply.mine(query).then(function (res) {
      /* 状态筛选已切换，丢弃过期响应 */
      if (self.data.status !== status) return;
      self.setData({ loading: false, loadingMore: false });
      if (!res || !res.ok) {
        util.toast(msgOf(res, '加载失败，请稍后重试'));
        if (!append) self.setData({ list: [], hasMore: false });
        return;
      }
      const d = res.data || {};
      const isArr = Array.isArray(d);
      const rows = (isArr ? d : (d.list || [])).map(decorateItem);
      self.setData({
        list: append ? self.data.list.concat(rows) : rows,
        page: isArr ? (page || 1) : (d.page || page || 1),
        total: isArr ? rows.length : (d.total || 0),
        hasMore: isArr ? false : !!d.hasMore
      });
    }).catch(function () {
      if (self.data.status !== status) return;
      self.setData({ loading: false, loadingMore: false });
      if (!append) self.setData({ list: [], hasMore: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /* ---------------- 交互 ---------------- */

  onStatus: function (e) {
    const status = e.currentTarget.dataset.value || '';
    if (status === this.data.status) return;
    this.setData({ status: status });
    this.reload();
  },

  onPostTap: function (e) {
    const ds = e.currentTarget.dataset;
    if (!ds.id) {
      util.toast('关联帖子已删除');
      return;
    }
    const base = ds.type === 'want' ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
    wx.navigateTo({ url: base + '?id=' + ds.id });
  },

  goIndex: function () {
    wx.reLaunch({ url: config.ROUTE.index });
  },

  /** 取消拍下：仅 pending 可用，帖子释放回可拍 */
  onCancelApply: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    util.confirm('确认取消这次拍下？物品将重新对邻居开放', '取消拍下').then(function (ok) {
      if (!ok) return null;
      util.loading('处理中');
      return services.apply.cancel(id).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast(msgOf(res, '操作失败'));
          return;
        }
        util.toast(msgOf(res, '已取消拍下'));
        self.reload();
      });
    }).catch(function () { util.hideLoading(); });
  },

  /** 去收货：V92 收货统一在「我的-交易记录」完成 */
  goReceive: function () {
    wx.navigateTo({ url: config.ROUTE.orders });
  },

  /** 去聊天：优先用申请上的 session_id，缺失时按约定拼会话号 */
  onChat: function (e) {
    const id = e.currentTarget.dataset.id;
    const item = this._find(id);
    const sid = (item && item.session_id) || services.chat.sessionOf(id);
    wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + sid });
  },

  /** 去评价：getByApply 未找到时 res.ok 为真但 data 为 null，必须再判 record.id */
  onEvaluate: function (e) {
    const id = e.currentTarget.dataset.id;
    util.loading('加载中');
    services.record.getByApply(id).then(function (res) {
      util.hideLoading();
      if (!res || !res.ok) {
        util.toast(msgOf(res, '操作失败'));
        return;
      }
      const record = res.data;
      if (!record || !record.id) {
        util.toast('成交记录缺失，无法评价');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.evaluate + '?record_id=' + record.id });
    }).catch(function () {
      util.hideLoading();
      util.toast('网络异常，请稍后重试');
    });
  },

  _find: function (applyId) {
    const list = this.data.list || [];
    for (let i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(applyId)) return list[i];
    }
    return null;
  }
});
