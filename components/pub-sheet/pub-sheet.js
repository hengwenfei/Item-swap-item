/**
 * 发起半屏面板（custom-tab-bar 中央 + 按钮弹出）
 * 对齐原型 openPubSheet：三格方形入口（发动态 / 发闲置 / 找搭子）。
 * 找搭子本期仅占位：置灰并提示，不跳发布页；面板不展示任何柚币文案。
 */
const util = require('../../core/util');

const ITEMS = [
  { key: 'feed', name: '发动态' },
  { key: 'swap', name: '发闲置' },
  { key: 'dazi', name: '找搭子', soon: true }
];

Component({
  properties: {
    show: { type: Boolean, value: false }
  },

  data: {
    items: ITEMS
  },

  methods: {
    onClose: function () {
      this.triggerEvent('close');
    },

    onItem: function (e) {
      const key = e.currentTarget.dataset.key;
      if (key === 'dazi') {
        util.toast('找搭子功能即将上线，敬请期待');
        return;
      }
      this.triggerEvent('item', { key: key });
    }
  }
});
