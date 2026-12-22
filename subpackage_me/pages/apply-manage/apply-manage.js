/**
 * 置换申请管理页
 * 职责：以「我收到的 / 我发出的」两个 Tab 汇总拍下订单，并按状态驱动操作按钮。
 * 关键规则（V92 拍下即锁定）：
 *  1. 数据只走 services 门面，统一先判 res.ok 再取 res.data；未登录由框架自动跳登录页。
 *  2. options.id 存在时按 post_id 过滤，顶部显示过滤条并可一键「查看全部」。
 *  3. 婉拒理由需要文字输入，统一用 wx.showModal({editable:true}) 弹输入框。
 *  4. 交付、取消拍下均为提交类操作，操作前二次确认。
 *  5. 卖家只在「已拍下」阶段二选一：婉拒（释放帖子）或交付（等买家收货）；
 *     买家收货统一在「我的-交易记录」完成，本页不再提供终止 / 确认成交。
 *  6. 申请行只有 status_text，没有 status_tag，标签样式由本页 APPLY_TAG 派生。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/* Tab 取值：received = 我收到的（我是发布者），mine = 我发出的（我是申请人） */
const TAB = {
  RECEIVED: 'received',
  MINE: 'mine'
};

/* 申请状态 -> status-tag 组件 type */
const APPLY_TAG = {
  pending: 'tag-warn',
  agreed: 'tag-info',
  done: 'tag-primary',
  rejected: 'tag',
  canceled: 'tag'
};

/**
 * 弹出可编辑输入框，Promise 化 wx.showModal
 * @param {Object} opts { title, placeholder, confirmText }
 * @returns {Promise<{confirm:boolean, content:string}>}
 */
function prompt(opts) {
  const o = opts || {};
  return new Promise(function (resolve) {
    wx.showModal({
      title: o.title || '请输入',
      editable: true,
      placeholderText: o.placeholder || '',
      confirmText: o.confirmText || '确定',
      cancelText: '取消',
      confirmColor: '#1FA45B',
      success: function (res) {
        resolve({
          confirm: !!res.confirm,
          content: res.content || ''
        });
      },
      fail: function () {
        resolve({ confirm: false, content: '' });
      }
    });
  });
}

/**
 * 把申请原始行加工成视图模型：补齐标签样式、对方昵称、关联帖子占位与按钮开关
 * @param {Object} a 申请行
 * @param {String} tab 当前 Tab
 */
function decorateItem(a, tab) {
  const o = Object.assign({}, a);
  const status = o.status;
  const isReceived = tab === TAB.RECEIVED;
  const post = o.post || {};

  o.status_tag = APPLY_TAG[status] || 'tag';
  o.status_text = o.status_text || config.APPLY_STATUS_TEXT[status] || status;
  /* received 看申请人，mine 看发布者 */
  o.peer_nick = (isReceived ? o.from_nickName : o.to_nickName) || '邻居';
  o.peer_text = (isReceived ? o.from_nickName : o.to_nickName) || '邻';
  o.peer_avatar = String(o.peer_text).substr(0, 1);

  o.post_type_text = o.post_type === 'want' ? '求物' : '闲置';
  o.post_title = o.post_title || post.title || '关联帖子已删除';
  o.post_cover = post.cover_text || String(o.post_title).substr(0, 1);
  o.post_status_text = post.status_text || '';
  /* offer_title：received 视角是「对方提供」，mine 视角是「我提供」 */
  o.offer_label = (isReceived ? '对方提供：' : '我提供：') + (o.offer_title || '—');

  const pending = status === config.APPLY_STATUS.PENDING;
  const agreed = status === config.APPLY_STATUS.AGREED;
  const done = status === config.APPLY_STATUS.DONE;

  /* V92：卖家只在「已拍下」阶段二选一（婉拒 / 交付）；交付后等待买家收货，
     终止与确认成交不再暴露——收货完结统一在「我的-交易记录」完成 */
  o.canReject = isReceived && pending;
  o.canAgree = isReceived && pending;
  o.canCancel = !isReceived && pending;
  o.canChat = agreed;
  o.canEvaluate = done;
  o.show_ops = o.canReject || o.canAgree || o.canCancel || o.canChat || o.canEvaluate;
  return o;
}

Page({
  data: {
    tab: TAB.RECEIVED,
    list: [],
    page: 1,
    pageSize: config.LIMITS.PAGE_SIZE,
    hasMore: false,
    loading: true,
    loadingMore: false,
    pendingCount: 0,
    postId: '',
    postTitle: ''
  },

  /* ---------------- 生命周期 ---------------- */
  onLoad: function (options) {
    const opts = options || {};
    const postId = opts.id || opts.post_id || '';
    if (postId) {
      this.setData({ postId: postId, postTitle: opts.title || '' });
    }
    this._first = true;
    this.loadPending();
    this.load(1, false);
  },

  onShow: function () {
    /* onLoad 已加载过首屏，避免重复请求 */
    if (this._first) {
      this._first = false;
      return;
    }
    this.reload();
  },

  onPullDownRefresh: function () {
    this.reload().then(function () {
      wx.stopPullDownRefresh();
    });
  },

  onReachBottom: function () {
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore) return;
    this.load(this.data.page + 1, true);
  },

  /* ---------------- 数据 ---------------- */
  /** 待处理申请数量角标（未登录时 service 直接返回 0） */
  loadPending: function () {
    const self = this;
    return services.apply.countPending().then(function (res) {
      if (!res || !res.ok) return;
      const n = Number(res.data) || 0;
      if (n !== self.data.pendingCount) self.setData({ pendingCount: n });
    }).catch(function () {});
  },

  /**
   * 拉取申请列表
   * @param {Number} page 页码，从 1 开始
   * @param {Boolean} append 是否追加（上拉加载）
   */
  load: function (page, append) {
    const self = this;
    const tab = this.data.tab;
    const postId = this.data.postId;
    const query = {
      page: page || 1,
      pageSize: this.data.pageSize
    };
    if (postId) query.post_id = postId;

    this.setData(append ? { loadingMore: true } : { loading: true });

    const req = tab === TAB.MINE
      ? services.apply.mine(query)
      : services.apply.received(query);

    return req.then(function (res) {
      /* Tab 或过滤条件已切换，丢弃过期响应 */
      if (self.data.tab !== tab) return;
      self.setData({ loading: false, loadingMore: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败');
        if (!append) self.setData({ list: [], hasMore: false });
        return;
      }
      const data = res.data || {};
      const rows = (data.list || []).map(function (a) {
        return decorateItem(a, tab);
      });
      /* 过滤条标题缺失时用首行的 post_title 回填 */
      let postTitle = self.data.postTitle;
      if (!postTitle && postId && rows.length > 0) {
        postTitle = rows[0].post_title || '';
        if (postTitle) self.setData({ postTitle: postTitle });
      }
      self.setData({
        list: append ? self.data.list.concat(rows) : rows,
        page: data.page || page || 1,
        hasMore: !!data.hasMore
      });
    }).catch(function () {
      if (self.data.tab !== tab) return;
      self.setData({ loading: false, loadingMore: false });
      if (!append) self.setData({ list: [], hasMore: false });
    });
  },

  /** 重置分页并重新加载 */
  reload: function () {
    this.loadPending();
    return this.load(1, false);
  },

  /* ---------------- 交互 ---------------- */
  /** 切换「我收到的 / 我发出的」：重置分页并清空列表 */
  onTab: function (e) {
    const tab = e.currentTarget.dataset.tab;
    if (!tab || tab === this.data.tab) return;
    this.setData({ tab: tab, list: [], page: 1, hasMore: false });
    this.load(1, false);
  },

  /** 清除 post_id 过滤，回到全部申请 */
  onClearFilter: function () {
    this.setData({ postId: '', postTitle: '', list: [], page: 1, hasMore: false });
    this.load(1, false);
  },

  /** 点关联帖子跳对应详情页 */
  onPostTap: function (e) {
    const ds = e.currentTarget.dataset;
    if (!ds.id) {
      util.toast('关联帖子已删除');
      return;
    }
    const url = ds.type === 'want' ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
    wx.navigateTo({ url: url + '?id=' + ds.id });
  },

  /** 按申请 id 从当前列表中取视图模型 */
  _find: function (applyId) {
    const list = this.data.list || [];
    for (let i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(applyId)) return list[i];
    }
    return null;
  },

  /** 卖家交付（V92）：成功后可选直接进聊天提醒买家收货 */
  onAgree: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    util.confirm('确认已将物品交付给买家？交付后等待买家确认收货', '确认交付').then(function (ok) {
      if (!ok) return;
      util.loading('处理中');
      return services.apply.agree(id).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '已交付');
        self.reload();
        const sid = (res.data && res.data.session_id)
          || services.chat.sessionOf(id);
        wx.showModal({
          title: '已交付',
          content: '买家确认收货后订单完成，去聊天提醒买家？',
          confirmText: '去聊天',
          cancelText: '稍后',
          confirmColor: '#1FA45B',
          success: function (r) {
            if (!r.confirm || !sid) return;
            wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + sid });
          }
        });
      });
    }).catch(function () { util.hideLoading(); });
  },

  /** 婉拒拍下：可填写理由（选填），帖子释放回可拍 */
  onReject: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    prompt({
      title: '婉拒理由',
      placeholder: '选填，会告知对方'
    }).then(function (r) {
      if (!r.confirm) return;
      util.loading('处理中');
      return services.apply.reject(id, String(r.content).trim()).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '已婉拒，物品重新可拍');
        self.reload();
      });
    }).catch(function () { util.hideLoading(); });
  },

  /** 取消（撤回）我发出的拍下 */
  onCancelApply: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    util.confirm('确认取消这次拍下？物品将重新对邻居开放', '取消拍下').then(function (ok) {
      if (!ok) return;
      util.loading('处理中');
      return services.apply.cancel(id).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '已取消拍下');
        self.reload();
      });
    }).catch(function () { util.hideLoading(); });
  },

  /** 去聊天：优先用申请上的 session_id，缺失时按约定拼会话号 */
  onChat: function (e) {
    const id = e.currentTarget.dataset.id;
    const item = this._find(id);
    const sid = (item && item.session_id) || services.chat.sessionOf(id);
    wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + sid });
  },

  /** 去评价：先查成交记录拿 record_id */
  onEvaluate: function (e) {
    const id = e.currentTarget.dataset.id;
    util.loading('加载中');
    services.record.getByApply(id).then(function (res) {
      util.hideLoading();
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      const record = res.data || {};
      if (!record.id) {
        util.toast('未找到成交记录');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.evaluate + '?record_id=' + record.id });
    }).catch(function () { util.hideLoading(); });
  },

  /** 空态按钮：回首页逛逛 */
  goIndex: function () {
    wx.reLaunch({ url: config.ROUTE.index });
  }
});
