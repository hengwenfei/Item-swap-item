/**
 * 柚安觅小助手 · 消息通知列表
 * 只读通知中心：系统通知逐条展示，点某条按它自带的 post_type / post_id 精准跳详情，
 * 页面不提供输入框；用户要回复统一到详情页评论区完成。
 * 数据源：系统会话 'CV_sys_<uid>' 的消息（每条都带业务的 post_type / post_id）。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');

const PAGE_SIZE = 20;

/** 通知来源 → 图标（feed 动态 / goods 闲置 / want 求物，其余按系统公告处理） */
const TYPE_ICON = { feed: '📝', goods: '🏷️', want: '🙋' };

/** 服务端消息 → 通知行视图模型 */
function decorate(m) {
  const pt = String(m.post_type || '');
  const pid = String(m.post_id || '');
  return {
    id: m.id,
    post_type: pt,
    post_id: pid,
    content: m.content || '系统通知',
    time_text: util.timeAgo(m.create_time),
    icon: TYPE_ICON[pt] || '🔔',
    unread: !m.read_flag,
    /* 只有携带业务 id 的通知才可跳转，避免点了没反应 */
    linkable: !!pid && (pt === 'feed' || pt === 'goods' || pt === 'want')
  };
}

Page({
  data: {
    list: [],
    loading: false,
    loaded: false,
    hasMore: false
  },

  onLoad: function () {
    this._page = 0;
    this._map = {};
    this._justLoaded = true;
    this.load(true);
  },

  onShow: function () {
    /* 从详情页返回：静默刷新一次，未读状态与新增通知保持最新 */
    if (this._justLoaded) { this._justLoaded = false; return; }
    this.load(true);
  },

  onPullDownRefresh: function () {
    this.load(true);
    setTimeout(function () { wx.stopPullDownRefresh(); }, 600);
  },

  onReachBottom: function () {
    if (this.data.hasMore && !this.data.loading) this.load(false);
  },

  /**
   * @param {Boolean} reset true 表示回到第一页（进入页面 / 下拉刷新 / 返回刷新）
   */
  load: function (reset) {
    const self = this;
    const me = services.user.current();
    if (!me || !me.user_id) {
      this.setData({ loaded: true, loading: false, list: [] });
      return Promise.resolve();
    }
    const sid = 'CV_sys_' + me.user_id;
    this._sid = sid;
    const page = reset ? 1 : (this._page || 1) + 1;
    this.setData({ loading: true });

    return services.chat.messages(sid, { page: page, pageSize: PAGE_SIZE }).then(function (res) {
      self.setData({ loading: false, loaded: true });
      if (!res || !res.ok) {
        if (reset) self.setData({ list: [], hasMore: false });
        util.toast((res && res.msg) || '通知加载失败');
        return;
      }
      const d = res.data || {};
      /* 接口按旧→新返回：翻转成新→旧展示，翻页结果追加在列表末尾 */
      const rows = (d.list || []).slice().reverse().map(decorate);
      const list = reset ? rows : self.data.list.concat(rows);
      self._page = page;

      const map = {};
      list.forEach(function (r) { map[r.id] = r; });
      self._map = map;

      self.setData({ list: list, hasMore: !!d.hasMore });
      if (reset) self.markAllRead();
    }).catch(function () {
      self.setData({ loading: false, loaded: true });
      if (reset) util.toast('网络异常，请稍后重试');
    });
  },

  /** 打开小助手即视为已读：服务端清未读并同步消息 tab 角标；
      本页保留本次进入时的未读点，方便用户看清哪些是刚来的通知 */
  markAllRead: function () {
    if (!this._sid) return;
    services.chat.markRead(this._sid).then(function () {
      services.push.refreshBadge();
    }).catch(function () {});
  },

  /** 点某条通知：按该条自带的业务 id 精准跳转到对应详情页 */
  onOpen: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    const row = this._map[id];
    if (!row) return;
    if (!row.linkable) { util.toast('该通知暂无关联内容'); return; }
    const pt = row.post_type;
    const pid = row.post_id;
    const routes = {
      feed: config.ROUTE.feedDetail,
      goods: config.ROUTE.goodsDetail,
      want: config.ROUTE.wantDetail
    };
    const url = routes[pt];
    if (!url) { util.toast('该通知暂无关联内容'); return; }
    /* cmt=1：直达详情页并自动展开评论输入，回复在详情页完成（本页不提供输入框） */
    wx.navigateTo({ url: url + '?id=' + encodeURIComponent(pid) + '&cmt=1' });
  }
});
