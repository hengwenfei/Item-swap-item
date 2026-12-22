/**
 * 交易评价列表页
 * 职责：展示某位邻居的信用概况，以及 TA 收到的 / 我发出的评价流水。
 * 关键规则：
 *  1. options.user_id 缺省时看自己的评价；只有看自己时才出现「我发出的」这个 Tab。
 *  2. 信用文案来自服务端 creditText，字段缺失时按 credit 值本地兜底。
 *  3. 评价数为 0 时均分恒为 0，会被服务端判成违规档，因此这里必须显示「暂无交易评价」，绝不显示违规。
 *  4. 「我发出的」列表不过滤审核状态，未通过 / 审核中的评价只对自己可见，需要加灰底标记说明。
 *  5. 匿名评价统一展示为「匿名邻居」，页面层不渲染任何手机号。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/* 信用档位 -> status-tag 组件 type */
const CREDIT_TAG = {
  good: 'tag-primary',
  violation: 'tag-danger',
  limited: 'tag-danger'
};

/* 评价审核状态 -> 仅自己可见的角标文案 */
const EVAL_STATUS_TEXT = {
  pending_audit: '审核中',
  reject: '未通过'
};

/** 把评分拆成实心 / 空心两段字符串，避免在模板里循环布尔数组 */
function starPair(score) {
  const n = Math.max(0, Math.min(5, parseInt(score, 10) || 0));
  let on = '';
  let off = '';
  for (let i = 0; i < n; i++) { on += '★'; }
  for (let j = n; j < 5; j++) { off += '☆'; }
  return { on: on, off: off };
}

/** 信用信息 -> 视图模型 */
function decorateCredit(c) {
  const o = Object.assign({}, c || {});
  const raw = o.count != null ? o.count : o.creditCount;
  const count = parseInt(raw, 10) || 0;
  o.count = count;

  if (count === 0) {
    /* 无评价时服务端均分为 0 会落到违规档，这里必须覆盖文案 */
    o.credit_text = '暂无交易评价';
    o.credit_tag = 'tag';
    o.avg_text = '--';
    o.good_rate_text = '--';
    return o;
  }

  o.credit_text = o.creditText || o.credit_text || config.CREDIT_TEXT[o.credit] || '信用良好';
  o.credit_tag = CREDIT_TAG[o.credit] || 'tag';
  o.avg_text = o.score != null ? String(o.score) : '--';
  o.good_rate_text = (o.good_rate != null ? o.good_rate : 0) + '%';
  return o;
}

/** 评价行 -> 视图模型 */
function decorateEval(ev) {
  const o = Object.assign({}, ev);
  const s = starPair(o.score);
  o.star_on = s.on;
  o.star_off = s.off;
  o.tags = o.tags || [];
  o.images = o.images || [];
  o.content = o.content || '';
  o.time_text = o.time_text || '';
  o.show_name = o.anonymous ? '匿名邻居' : (o.from_nickName || '邻居');
  o.name_text = String(o.show_name).substr(0, 1);
  o.target_name = o.anonymous ? '邻居' : (o.to_nickName || '邻居');
  o.status_text = o.status === 'pass' ? '' : (EVAL_STATUS_TEXT[o.status] || '审核中');
  return o;
}

Page({
  data: {
    userId: '',
    myId: '',
    isSelf: false,
    nick: '',
    avatarText: '邻',
    credit: null,
    tab: 'received',
    list: [],
    page: 1,
    pageSize: 10,
    hasMore: false,
    loading: false,
    loaded: false
  },

  onLoad: function (options) {
    const o = options || {};
    const me = services.user.current();
    const myId = me ? me.user_id : '';
    const uid = o.user_id || myId;
    const tab = (o.tab === 'mine' && uid && String(uid) === String(myId)) ? 'mine' : 'received';

    this.setData({ userId: uid, myId: myId, tab: tab, isSelf: !!uid && String(uid) === String(myId) });
    this.loadProfile(uid);
    this.loadCredit(uid);
    this.load(1, false);
  },

  onPullDownRefresh: function () {
    this.reload();
    this._stopTimer = setTimeout(function () { wx.stopPullDownRefresh(); }, 600);
  },

  onReachBottom: function () {
    if (this.data.loading || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  onUnload: function () {
    if (this._stopTimer) { clearTimeout(this._stopTimer); }
  },

  reload: function () {
    this.loadCredit(this.data.userId);
    this.load(1, false);
  },

  /** 只取昵称做展示，绝不使用接口返回的手机号原文 */
  loadProfile: function (uid) {
    const self = this;
    if (!uid) return;
    services.user.profile(uid).then(function (res) {
      if (!res || !res.ok || !res.data) return;
      const u = res.data;
      const nick = u.nickName || '邻居';
      self.setData({ nick: nick, avatarText: String(nick).substr(0, 1), isSelf: !!u.is_self });
    }).catch(function () { });
  },

  loadCredit: function (uid) {
    const self = this;
    if (!uid) return;
    services.user.credit(uid).then(function (res) {
      if (!res || !res.ok) return;
      self.setData({ credit: decorateCredit(res.data) });
    }).catch(function () { });
  },

  /**
   * 加载评价流水
   * @param {Number} page 页码
   * @param {Boolean} append 是否追加
   */
  load: function (page, append) {
    const self = this;
    const tab = this.data.tab;
    if (this.data.loading) return;
    if (!this.data.userId && tab === 'received') {
      this.setData({ loaded: true });
      return;
    }
    this.setData({ loading: true });

    const query = { page: page, pageSize: this.data.pageSize };
    const req = tab === 'mine'
      ? services.evaluate.byMe(query)
      : services.evaluate.forUser(this.data.userId, query);

    req.then(function (res) {
      if (self.data.tab !== tab) return;
      self.setData({ loading: false });
      if (!res || !res.ok) {
        self.setData({ loaded: true });
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const rows = (d.list || []).map(decorateEval);
      self.setData({
        list: append ? self.data.list.concat(rows) : rows,
        page: page,
        hasMore: !!d.hasMore,
        loaded: true
      });
    }).catch(function () {
      if (self.data.tab !== tab) return;
      self.setData({ loading: false, loaded: true });
      util.toast('网络异常，请稍后重试');
    });
  },

  onTab: function (e) {
    const tab = e.currentTarget.dataset.tab;
    if (!tab || tab === this.data.tab) return;
    this.setData({ tab: tab, list: [], page: 1, hasMore: false, loaded: false });
    this.load(1, false);
  },

  onPreview: function (e) {
    const ds = e.currentTarget.dataset;
    const list = ds.list || [];
    if (!ds.src || !list.length) return;
    wx.previewImage({ current: ds.src, urls: list });
  },

  /* ---------------- 管理：隐藏 / 显示 · 删除（仅我发出的评价） ---------------- */

  /** 本地更新一条字段（隐藏 toggle 用，不摘除） */
  updateLocal: function (id, patch) {
    this.setData({
      list: this.data.list.map(function (it) {
        return String(it.id) === String(id) ? Object.assign({}, it, patch) : it;
      })
    });
  },

  /** 本地摘除一条（删除用） */
  removeLocal: function (id) {
    this.setData({
      list: this.data.list.filter(function (it) { return String(it.id) !== String(id); })
    });
  },

  /** 隐藏 / 显示切换：隐藏后卡片灰显仍在列表里，再点一次眼睛恢复 */
  onHideEval: function (e) {
    const self = this;
    const ds = e.currentTarget.dataset;
    const id = ds.id;
    if (!id) return;
    const target = ds.hidden ? 0 : 1;
    services.evaluate.hide(id, target).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      util.toast(target ? '已隐藏' : '已显示');
      self.updateLocal(id, { hidden: target });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  onDeleteEval: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.showModal({
      title: '删除评价',
      content: '删除后不可恢复，确定删除这条评价吗？',
      confirmText: '删除',
      confirmColor: '#FA5151',
      success: function (r) {
        if (!r.confirm) return;
        services.evaluate.remove(id).then(function (res) {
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
  },

  goRecords: function () {
    wx.navigateTo({ url: config.ROUTE.orders });
  }
});
