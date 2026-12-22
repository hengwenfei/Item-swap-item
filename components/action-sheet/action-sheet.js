/**
 * 通用半屏弹层（对齐原型 sheet()/msgMenu/confirmSheet/shareSheet）
 * mode:
 *   menu    会话更多操作（标题 + 圆角菜单项）
 *   confirm 二次确认（标题 + 说明 + 取消/确定）
 *   share   转发分享（标题 + 预览卡 + 发送给朋友/朋友圈）
 * 事件：close / select(detail.key) / confirm / share(detail.channel)
 */
Component({
  properties: {
    show: { type: Boolean, value: false },
    mode: { type: String, value: 'menu' },
    title: { type: String, value: '' },
    desc: { type: String, value: '' },
    items: { type: Array, value: [] },
    cancelText: { type: String, value: '取消' },
    confirmText: { type: String, value: '确定' },
    shareTitle: { type: String, value: '' },
    location: { type: String, value: '' }
  },

  observers: {
    /** 弹层显示时隐藏自定义 tabBar：custom-tab-bar 由微信渲染在页面内容层之上，
        页面内 fixed 元素 z-index 再高也会被它盖住，导致面板底部菜单项不可达（原型 sheet 盖住整个内容区） */
    show: function (v) {
      this._toggleTabBar(!v);
    }
  },

  lifetimes: {
    detached: function () {
      this._toggleTabBar(false);
    }
  },

  methods: {
    /** 隐藏 / 恢复当前页的 custom-tab-bar；非 tab 页（无 getTabBar）静默跳过 */
    _toggleTabBar: function (hide) {
      const pages = getCurrentPages();
      const page = pages[pages.length - 1];
      if (!page || typeof page.getTabBar !== 'function') return;
      const tabbar = page.getTabBar();
      if (tabbar && tabbar.setData && tabbar.data.hidden !== hide) {
        tabbar.setData({ hidden: hide });
      }
    },

    noop: function () {},

    onClose: function () {
      this.triggerEvent('close');
    },

    onSelect: function (e) {
      this.triggerEvent('select', { key: e.currentTarget.dataset.key || '' });
    },

    onConfirm: function () {
      this.triggerEvent('confirm');
    },

    onShare: function (e) {
      this.triggerEvent('share', { channel: e.currentTarget.dataset.channel || '' });
    }
  }
});
