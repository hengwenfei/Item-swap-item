/**
 * 新手引导浮层（P2 GUIDE）
 * 3 条教练式引导，对齐原型 index1.html 的 GUIDE/guideLayer：
 *   ① 小区可随时切换 🏘️  ② 中间「发起」按钮柚币规则 ➕  ③ 邻里帮两大板块 🤝
 *
 * 用法：<guide-layer visible="{{showGuide}}" bind:finish="onGuideFinish" />
 * 跳过 / 最后一条「开始体验」都会触发 finish 事件，由宿主页关闭浮层。
 * 第②条数值读 coin.rules（后台可配），未拉取时回退内置默认。
 */
const services = require('../../services/index');

/** 柚币说明：按规则拼「发布奖励 / 成交奖励 / 报错奖励」，停用项不展示 */
function buildTip() {
  const parts = [];
  const feed = services.coin.rule('publish_feed');
  if (feed && feed.enabled !== false && Number(feed.delta) > 0) {
    parts.push('发动态 +' + Number(feed.delta));
  }
  const respond = services.coin.rule('respond_success');
  if (respond && respond.enabled !== false && Number(respond.delta) > 0) {
    parts.push('置换成交 +' + Number(respond.delta));
  }
  const near = services.coin.rule('near_info');
  if (near && near.enabled !== false && Number(near.delta) > 0) {
    parts.push('报错核实 +' + Number(near.delta));
  }
  return parts.length
    ? parts.join('、') + '，柚币可在首页兑换定制好物。'
    : '完成发布与邻里互动可积累柚币，在首页兑换定制好物。';
}

Component({
  properties: {
    visible: { type: Boolean, value: false }
  },

  data: {
    step: 0,
    items: [
      { ic: '🏘️', t: '① 小区可随时切换', d: '点顶部小区名可切换（最多 3 个），各小区内容完全独立。' },
      { ic: '➕', t: '② 中间「发起」按钮', d: '发动态 +1 柚币、置换成交 +15、报错核实 +5，柚币可在首页兑换定制好物。' },
      { ic: '🤝', t: '③ 邻里帮两大板块', d: '闲置置换 / 找搭子，顶部常驻切换，不用反复返回；底部「发起」可发布各类内容。' }
    ]
  },

  lifetimes: {
    attached: function () {
      const self = this;
      services.coin.rules().then(function () {
        const tip = buildTip();
        const items = self.data.items.map(function (it, i) {
          return i === 1 ? Object.assign({}, it, { d: tip }) : it;
        });
        self.setData({ items: items });
      });
    }
  },

  methods: {
    onNext: function () {
      if (this.data.step >= this.data.items.length - 1) {
        this._finish();
        return;
      }
      this.setData({ step: this.data.step + 1 });
    },

    onSkip: function () {
      this._finish();
    },

    _finish: function () {
      this.setData({ step: 0 });
      this.triggerEvent('finish');
    }
  }
});
