/**
 * 安全提示条
 * 首页 / 详情 / IM 顶部的风险提示统一走本组件，文案由后台配置下发
 */
Component({
  properties: {
    text: { type: String, value: '' },
    type: { type: String, value: 'warn' },
    icon: { type: String, value: '!' },
    closable: { type: Boolean, value: false }
  },

  data: {
    hidden: false
  },

  methods: {
    onTap: function () {
      this.triggerEvent('tap');
    },
    onClose: function () {
      this.setData({ hidden: true });
      this.triggerEvent('close');
    }
  }
});
