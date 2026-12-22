/**
 * 柚币礼品卡（P3 兑换段横滑 / exchange 页复用）
 * 原型 giftCard()（需求文档/index1.html L1500-1509）：
 *   150px 定宽卡 + 图块 + 名称/库存 + 价格/兑换钮（余额不足灰钮）。
 * 兑换动作 emit exchange({id})，由页面调 coinService.exchange 落订单。
 * 事件契约：tap({id}) / exchange({id})。
 */
Component({
  properties: {
    gift: { type: Object, value: {} },
    coins: { type: Number, value: 0 }
  },

  methods: {
    onTap: function () {
      this.triggerEvent('tap', { id: this.data.gift.id });
    },

    onExchange: function () {
      this.triggerEvent('exchange', { id: this.data.gift.id });
    }
  }
});
