/**
 * 消息中心（P6 全量重写，原型 index1.html messages 视图）
 * 职责：申请派生会话 + 非申请类会话（私聊/打招呼/咨询/系统通知）的统一列表。
 * 关键规则：
 *  1. 顶部标题「消息」+「全部已读」，统计「未读 N · 共 M 个会话」。
 *  2. 五分类 chips（全部/互动消息/闲置置换/找搭子/系统通知）+ 仅未读过滤。
 *  3. 找搭子入口置灰「即将上线」，不触发筛选。
 *  4. 会话平铺为白卡行（头像/昵称/摘要/时间/未读角标/分类标签），「⋯」打开半屏操作菜单。
 *  5. 页面存活期间订阅推送事件，收到新消息即静默重排；推送不可用时按配置间隔轮询兜底。
 *  6. 头像用 CSS 圆形 + 昵称首字实现，不使用任何图片资源。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const auth = require('../../core/auth');

/* 数据层拦截消息的占位文案，用于识别摘要是否被拦截 */
const BLOCKED_SUMMARY = '[消息已被安全拦截]';

/* 分类 -> 行内标签（原型 cl(m)：闲置置换→闲置 / 找搭子→搭子 / 互动消息→互动 / 系统通知→通知） */
const CAT_TAG = {
  '闲置置换': '闲置',
  '找搭子': '搭子',
  '互动消息': '互动',
  '系统通知': '通知'
};

/** 会话行 -> 视图模型 */
function decorateRow(s) {
  const o = Object.assign({}, s);
  const name = o.peer_name || '邻居';
  o.peer_name = name;
  o.name_text = String(name).substr(0, 1);
  const n = parseInt(o.unread != null ? o.unread : o.unread_count, 10) || 0;
  o.unread = n;
  o.badge_text = n > 99 ? '99+' : String(n);
  o.cat_tag = CAT_TAG[o.cat] || String(o.cat || '消息').replace('消息', '');
  o.last_content = o.last_content || '';
  o.blocked = o.last_content === BLOCKED_SUMMARY || o.hidden === true;
  o.time_text = o.last_time_text || (o.last_time ? util.timeAgo(o.last_time) : '');
  return o;
}

Page({
  data: {
    tip: '',
    /** 游客态（未登录）：展示登录引导空态，不发会话请求 */
    guest: false,
    kw: '',
    /* 原型 msgCats：全部 / 闲置 / 互动 / 通知（找搭子未开放，不进列表） */
    cats: config.MSG_CATS.filter(function (c) { return c !== '找搭子'; }).map(function (c) {
      return { name: c, label: CAT_TAG[c] || c };
    }),
    cat: '全部',
    unreadOnly: false,
    rows: [],
    stat: { un: 0, total: 0 },
    loading: false,
    loaded: false,
    /* 会话更多操作半屏 sheet */
    menuShow: false,
    menuTitle: '',
    menuItems: [],
    /* 删除会话二次确认半屏 sheet */
    confirmShow: false,
    confirmTitle: '',
    confirmDesc: ''
  },

  onLoad: function () {
    this._rowMap = {};
    this.startRealtime();
  },

  onShow: function () {
    this._hidden = false;
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().init(2);
    }
    /* 切回本页：15 秒内已拉过就走静默刷新，避免每次都闪骨架屏 + 整列表重排；
       轮询本身会持续补新消息，数据新鲜度不受影响。 */
    const now = Date.now();
    const quick = this._shownAt && now - this._shownAt < 15000;
    this.load(!!quick);
    this._shownAt = now;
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
    if (this._kwTimer) { clearTimeout(this._kwTimer); this._kwTimer = null; }
  },

  /* ---------------- 搜索与筛选 ---------------- */

  onSearch: function (e) {
    const self = this;
    const kw = String(e.detail.value || '').trim();
    this.setData({ kw: kw });
    if (this._kwTimer) { clearTimeout(this._kwTimer); this._kwTimer = null; }
    if (!kw) { this.load(); return; }
    this._kwTimer = setTimeout(function () { self.load(); }, 400);
  },

  onClearSearch: function () {
    this.setData({ kw: '' });
    this.load();
  },

  /** 软键盘「搜索」键：立即搜索（bindinput 已更新 kw，无需防抖等待） */
  onSearchGo: function () {
    if (this._kwTimer) { clearTimeout(this._kwTimer); this._kwTimer = null; }
    this.load();
  },

  onCat: function (e) {
    const cat = e.currentTarget.dataset.cat;
    /* 找搭子：即将上线，仅置灰展示，不触发筛选 */
    if (cat === '找搭子') { util.toast('找搭子模块即将上线'); return; }
    if (cat === this.data.cat) return;
    this.setData({ cat: cat });
    this.load();
  },

  onToggleUnread: function (e) {
    const v = e.currentTarget.dataset.v === 'unread';
    if (v === this.data.unreadOnly) return;
    this.setData({ unreadOnly: v });
    this.load();
  },

  onReadAll: function () {
    const self = this;
    if (this.data.guest) { this.goLogin(); return; }
    services.chat.markAllRead().then(function (res) {
      if (res && res.ok) {
        util.toast('已全部标记为已读');
        self.load(true);
        services.push.refreshBadge();
      } else {
        util.toast((res && res.msg) || '操作失败');
      }
    });
  },

  /* ---------------- 数据加载 ---------------- */

  /**
   * @param {Boolean} silent 静默刷新：不显示 loading、失败不弹提示（推送/轮询触发）
   */
  load: function (silent) {
    const self = this;
    const d = this.data;
    /* 游客模式：会话列表需要身份，未登录展示空态引导登录，不发请求（审核合规「先逛后登」） */
    if (!auth.isLogin()) {
      this.setData({ loaded: true, loading: false, rows: [], stat: { un: 0, total: 0 }, guest: true });
      return Promise.resolve();
    }
    this.setData({ guest: false });
    if (!silent) this.setData({ loading: true });
    return services.chat.sessions({
      page: 1,
      pageSize: 50,
      cat: d.cat,
      unreadOnly: d.unreadOnly ? 1 : 0,
      keyword: d.kw
    }).then(function (res) {
      if (!silent) self.setData({ loading: false });
      if (!res || !res.ok) {
        self.setData({ loaded: true, rows: [] });
        if (!silent) util.toast((res && res.msg) || '加载失败');
        return;
      }
      const page = res.data || {};
      const rows = (page.list || []).map(decorateRow);
      self.applyRows(rows, parseInt(page.total, 10) || rows.length);
      /* 列表已经算出未读总数，同步 tab 角标：watch 收不到变更、只靠轮询时，
         角标也必须随列表一起更新，否则会一直停留在旧值 */
      services.push.refreshBadge();
    }).catch(function () {
      if (!silent) {
        self.setData({ loading: false, loaded: true, rows: [] });
        util.toast('网络异常，请稍后重试');
      }
    });
  },

  /** 行 -> 平铺列表（原型 messages 的行式会话卡），并重建会话索引供菜单使用 */
  applyRows: function (rows, total) {
    const map = {};
    rows.forEach(function (s) { map[s.session_id] = s; });
    this._rowMap = map;

    let un = 0;
    rows.forEach(function (s) { un += s.unread; });
    this.setData({ rows: rows, stat: { un: un, total: total }, loaded: true });
  },

  /* ---------------- 会话操作 ---------------- */

  /** 游客空态「去登录」：进注册/登录页，登录后返回本页自动刷新（onShow 会 load） */
  goLogin: function () {
    wx.navigateTo({ url: config.ROUTE.login });
  },

  onOpen: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const row = this._rowMap[id] || {};
    /* 柚安觅小助手：进入系统通知列表（一条条通知、逐条跳详情），不进会话聊天页；
       列表页只负责看，回复统一在跳转后的详情页评论区完成 */
    if (row.cat === '系统通知') {
      wx.navigateTo({ url: config.ROUTE.notice });
      return;
    }
    wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + id });
  },

  /** 「⋯」：打开半屏会话操作菜单（对齐原型 msgMenu） */
  onMenu: function (e) {
    const id = e.currentTarget.dataset.id;
    const row = this._rowMap[id];
    if (!id || !row) return;
    this._menuRow = row;
    this.setData({
      menuShow: true,
      menuTitle: row.peer_name,
      menuItems: [
        { key: 'read', label: row.unread > 0 ? '✅ 标记为已读' : '↩️ 标记为未读' },
        { key: 'pin', label: row.pinned ? '📌 取消置顶' : '📌 置顶该会话' },
        { key: 'mute', label: row.muted ? '🔔 开启消息提醒' : '🔔 消息免打扰' },
        { key: 'remove', label: '🧹 删除该会话', danger: true }
      ]
    });
  },

  onMenuClose: function () {
    this.setData({ menuShow: false });
    this._menuRow = null;
  },

  onMenuSelect: function (e) {
    const key = e.detail.key;
    const row = this._menuRow;
    this.setData({ menuShow: false });
    this._menuRow = null;
    if (!row) return;
    if (key === 'read') { this.actReadToggle(row); return; }
    if (key === 'pin') { this.actTogglePin(row); return; }
    if (key === 'mute') { this.actToggleMute(row); return; }
    if (key === 'remove') { this.askRemove(row); }
  },

  /** 标记已读（unread>0）或标记未读 */
  actReadToggle: function (row) {
    const self = this;
    const p = row.unread > 0
      ? services.chat.markRead(row.session_id)
      : services.chat.markUnread(row.session_id);
    p.then(function (res) {
      if (res && res.ok) {
        util.toast(row.unread > 0 ? '已标记为已读' : '已标记为未读');
        self.load(true);
        services.push.refreshBadge();
      } else {
        util.toast((res && res.msg) || '操作失败');
      }
    });
  },

  actTogglePin: function (row) {
    const self = this;
    services.chat.togglePin(row.session_id).then(function (res) {
      if (res && res.ok) {
        util.toast(res.data && res.data.on ? '已置顶' : '已取消置顶');
        self.load(true);
      } else {
        util.toast((res && res.msg) || '操作失败');
      }
    });
  },

  actToggleMute: function (row) {
    const self = this;
    services.chat.toggleMute(row.session_id).then(function (res) {
      if (res && res.ok) {
        util.toast(res.data && res.data.on ? '已开启免打扰' : '已开启消息提醒');
        self.load(true);
      } else {
        util.toast((res && res.msg) || '操作失败');
      }
    });
  },

  /** 删除会话：先弹半屏确认（对齐原型 confirmSheet），确认后执行 */
  askRemove: function (row) {
    this._removeRow = row;
    this.setData({
      confirmShow: true,
      confirmTitle: '删除该会话？',
      confirmDesc: '删除后列表不再显示，对方再发新消息时自动恢复。'
    });
  },

  onConfirmClose: function () {
    this.setData({ confirmShow: false });
    this._removeRow = null;
  },

  onRemoveConfirm: function () {
    const row = this._removeRow;
    const self = this;
    this.setData({ confirmShow: false });
    this._removeRow = null;
    if (!row) return;
    services.chat.removeSession(row.session_id).then(function (r) {
      if (r && r.ok) {
        util.toast('已删除');
        self.load(true);
        services.push.refreshBadge();
      } else {
        util.toast((r && r.msg) || '操作失败');
      }
    });
  },

  /* ---------------- 实时通道 ---------------- */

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

  /**
   * 页面可见期间保持静默轮询：不依赖通道状态。
   * watch 可能「建连成功却收不到变更」（messages 集合客户端读权限受限），
   * 若按 shouldPoll() 停掉轮询，新消息会一直不出现，必须退出重进才刷新。
   * 推送正常时只是每轮多一次会话列表查询，结果按 session_id 覆盖，不会重复渲染。
   */
  syncPolling: function () {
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

  goIndex: function () {
    wx.reLaunch({ url: config.ROUTE.index });
  }
});
