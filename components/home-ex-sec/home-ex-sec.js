/**
 * 首页 · 柚币兑换段（P3 homeSeg=ex）
 * 原型 homeExSec()（需求文档/index1.html L735-745）：
 *   副行（当前柚币 + 兑换后客服联系你 + 全部入口）+ giftCard 横滑。
 * 事件契约：all / itemtap({id}) / exchange({id})。
 */
Component({
  properties: {
    coins: { type: Number, value: 0 },
    gifts: { type: Array, value: [] }
  },

  methods: {
    onAll: function () {
      this.triggerEvent('all');
    },

    onCard: function (e) {
      this.triggerEvent('itemtap', { id: e.detail.id });
    },

    onExchange: function (e) {
      this.triggerEvent('exchange', { id: e.detail.id });
    }
  }
});
