/**
 * custom-tab-bar（dev-plan-v2 §3 P3）
 *
 * 4 tab（首页 / 邻里帮 / 消息 / 我的）+ 中央凸起「发起」，图标全部 emoji，零图片资源。
 * 各 tabBar 页 onShow 需调用 this.getTabBar().init(<下标>) 同步选中态
 * （home=0 / neighbor=1 / messages=2 / profile=3）。
 * P6：消息角标接 push.service（chat.unreadCount）——attached 订阅 onBadge，
 * init 时顺带 refresh，消息页已读/新消息事件驱动全实例同步。
 */
/* custom-tab-bar 在项目根下，比 pages/xxx、components/xxx 少一层，相对路径只退一级 */
const config = require('../core/config');
const services = require('../services/index');
const auth = require('../core/auth');

/** 与 app.json tabBar.list 顺序一致；发起按钮插在 neighbor 与 messages 之间 */
const TABS = [
  { key: 'home', icon: '🏠', text: '首页', route: config.ROUTE.home },
  { key: 'neighbor', icon: '🤝', text: '邻里帮', route: config.ROUTE.neighbor },
  { key: 'messages', icon: '💬', text: '消息', route: config.ROUTE.messages },
  { key: 'profile', icon: '👤', text: '我的', route: config.ROUTE.profile }
];

Component({
  data: {
    selected: 0,
    tabs: TABS,
    badge: 0,
    pubOpen: false,
    /* 页面内半屏弹层（action-sheet）显示时置 true，避免 tabBar 盖住弹层底部 */
    hidden: false
  },

  lifetimes: {
    attached() {
      const self = this;
      this._offBadge = services.push.onBadge(function (e) {
        if (e && e.type === 'unread') {
          self.setData({ badge: Number(e.count) || 0 });
        }
      });
      services.push.refreshBadge();
    },
    detached() {
      if (this._offBadge) { this._offBadge(); this._offBadge = null; }
    }
  },

  methods: {
    /** tab 页 onShow 调用：selected 为该页在 TABS 中的下标；顺带刷新消息角标。
        hidden 强制复位：弹层（action-sheet）在非 tab 页打开后直接返回时，
        恢复逻辑可能来不及执行，回到 tab 页必然重新显示 tabBar */
    init(selected) {
      const idx = Number(selected);
      this.setData({ selected: isNaN(idx) ? 0 : idx, hidden: false });
      /* ⚠️ 冷启动/重编译时内存登录态还没恢复（登录态只在 storage 里），
         此时直接计数必然拿到 0，角标会一直不出现。先 ensure 身份落地再刷新。 */
      services.bootstrap.ensure({}).then(function () {
        services.push.refreshBadge();
      });
    },

    onTab(e) {
      const idx = Number(e.currentTarget.dataset.index);
      const tab = TABS[idx];
      if (!tab || idx === this.data.selected) return;
      wx.switchTab({ url: tab.route });
    },

    /** 中央「发起」：弹出 pub-sheet 四项（组件 p3 落地）。
        游客模式：发布需要身份，未登录先引导登录（审核合规「先逛后登」）。 */
    onPub() {
      if (!auth.guestGuard('登录后才能发布内容')) return;
      this.setData({ pubOpen: true });
    },

    onPubClose() {
      this.setData({ pubOpen: false });
    },

    /**
     * pub-sheet 四项跳转（边界策略）：
     *   发动态       → publishFeed（P3 落地）
     *   发起置换     → publishSwap 单页双 Tab 壳（P4 落地，替代原 ActionSheet 二选一）
     *   发起找搭子   → publishDazi 图文帖（P5 落地；时间/人数/地点/费用二期开放）
     *   提供周边信息 → publishNearby（P3 落地）
     */
    onPubItem(e) {
      const key = e.detail.key;
      this.setData({ pubOpen: false });
      if (key === 'feed') {
        wx.navigateTo({ url: config.ROUTE.publishFeed });
      } else if (key === 'swap') {
        wx.navigateTo({ url: config.ROUTE.publishSwap });
      } else if (key === 'dazi') {
        /* 找搭子即将上线：pub-sheet 只提示不派发，这里再兜一层 */
        if (config.AUDIT_MODE) return;
        wx.navigateTo({ url: config.ROUTE.publishDazi });
      } else if (key === 'nearby') {
        wx.navigateTo({ url: config.ROUTE.publishNearby });
      }
    }
  }
});
