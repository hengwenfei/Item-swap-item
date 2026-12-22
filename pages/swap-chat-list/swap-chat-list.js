/**
 * 会话列表页
 * 职责：列出我参与的所有协商会话，展示对方、关联帖子、最近一条消息与未读数。
 * 关键规则：
 *  1. 会话由消息按 session_id 派生，申请被同意后自动建立，本页不提供新建入口。
 *  2. 数据在 onShow 拉取，从聊天页返回时未读数与最近消息才能实时刷新。
 *  3. 页面存活期间订阅推送事件，收到新消息即静默重排；推送不可用时按配置间隔轮询兜底。
 *  4. 被安全拦截的消息在列表里以灰字提示呈现，不展示原文。
 *  5. 头像用 CSS 圆形 + 昵称首字实现，不使用任何图片资源。
 *  6. 安全提示文案由服务端下发，缺失时回落到本地默认文案。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');

/* 数据层拦截消息的占位文案，用于识别摘要是否被拦截 */
const BLOCKED_SUMMARY = '[消息已被安全拦截]';

/** 会话行 -> 视图模型 */
function decorateRow(s) {
  const o = Object.assign({}, s);
  const name = o.peer_name || '邻居';
  o.peer_name = name;
  o.name_text = String(name).substr(0, 1);
  o.title = o.post_title || '关联帖子已删除';
  o.cover_text = o.post_cover_text || String(o.title).substr(0, 1);
  o.apply_status_text = config.APPLY_STATUS_TEXT[o.apply_status] || '';

  /* 未读字段在数据层叫 unread，这里兼容远端可能下发的 unread_count */
  const raw = o.unread != null ? o.unread : o.unread_count;
  const n = parseInt(raw, 10) || 0;
  o.unread = n;
  o.badge_text = n > 99 ? '99+' : String(n);

  o.last_content = o.last_content || '';
  o.blocked = o.last_content === BLOCKED_SUMMARY || o.hidden === true;
  o.time_text = o.last_time_text || (o.last_time ? util.timeAgo(o.last_time) : '');
  return o;
}

Page({
  data: {
    tip: '',
    list: [],
    loading: false,
    loaded: false
  },

  onLoad: function () {
    this.loadTip();
    this.startRealtime();
  },

  onShow: function () {
    this._hidden = false;
    this.load();
    this.syncPolling();
  },

  onHide: function () {
    this._hidden = true;
    this.stopPolling();
  },

  onPullDownRefresh: function () {
    this.load();
    this._stopTimer = setTimeout(function () { wx.stopPullDownRefresh(); }, 600);
  },

  onUnload: function () {
    this._hidden = true;
    this.stopPolling();
    if (this._offMsg) { this._offMsg(); this._offMsg = null; }
    if (this._offSession) { this._offSession(); this._offSession = null; }
    if (this._offState) { this._offState(); this._offState = null; }
    if (this._stopTimer) { clearTimeout(this._stopTimer); this._stopTimer = null; }
  },

  /**
   * 订阅推送事件（幂等）
   * 列表页不区分会话，任何新消息 / 会话状态变化都触发一次静默重排
   */
  startRealtime: function () {
    if (this._offMsg) return;
    const self = this;
    const reload = function () { self.load(true); };
    this._offMsg = services.push.onMessage(reload);
    this._offSession = services.push.onSessions(reload);
    this._offState = services.push.onState(function () { self.syncPolling(); });
    this.syncPolling();
  },

  /** 推送不可用时开启轮询兜底；可用时不轮询 */
  syncPolling: function () {
    if (!services.push.shouldPoll()) { this.stopPolling(); return; }
    const gap = services.push.pollInterval();
    if (this._pollTimer && this._pollGap === gap) return;
    this.stopPolling();
    this._pollGap = gap;
    const self = this;
    this._pollTimer = setInterval(function () {
      if (self._hidden) return;
      self.load(true);
    }, gap);
  },

  stopPolling: function () {
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    this._pollGap = 0;
  },

  loadTip: function () {
    const self = this;
    services.chat.safetyTip().then(function (res) {
      const t = (res && res.ok && res.data) ? res.data : config.TEXTS.chatSafety;
      self.setData({ tip: t || '' });
    }).catch(function () {
      self.setData({ tip: config.TEXTS.chatSafety });
    });
  },

  /**
   * @param {Boolean} silent 静默刷新：不显示 loading、失败不弹提示（推送/轮询触发）
   */
  load: function (silent) {
    const self = this;
    if (!silent) this.setData({ loading: true });
    return services.chat.sessions({ page: 1, pageSize: 50 }).then(function (res) {
      if (!silent) self.setData({ loading: false });
      if (!res || !res.ok) {
        self.setData({ loaded: true });
        if (!silent) util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      self.setData({ list: (d.list || []).map(decorateRow), loaded: true });
    }).catch(function () {
      if (!silent) {
        self.setData({ loading: false, loaded: true });
        util.toast('网络异常，请稍后重试');
      }
    });
  },

  onOpen: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + id });
  },

  goIndex: function () {
    wx.reLaunch({ url: config.ROUTE.index });
  }
});
