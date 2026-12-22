/**
 * 柚币兑换好物（P3 · subpackage_me）
 * 原型 exchange()（需求文档/index1.html L1145-1160）。
 * guide 提示 + 2 列礼品 grid（gift.list），卡片点击进详情、按钮直接兑换
 * （catchtap 防冒泡；余额不足置灰「还差 N 柚币」）。兑换逻辑同 gift-detail。
 */
const services = require('../../../services/index');
const store = require('../../../core/store');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** 商家权益兑换成功后的券码提示（可一键复制） */
function showCoupon(order) {
  const code = order.coupon_code || '';
  wx.showModal({
    title: '兑换成功',
    content: '券码：' + code + '\n有效期至：' + util.formatTime(order.valid_until) + '\n可在「我的兑换」随时查看',
    confirmText: '复制券码',
    cancelText: '知道了',
    success: function (r) {
      if (r.confirm && code) { wx.setClipboardData({ data: code }); }
    }
  });
}

Page({
  data: {
    coins: 0,
    guide: '',
    gifts: []
  },

  onLoad: function () {
    const me = store.getUser();
    this.setData({
      coins: me ? (Number(me.coins) || 0) : 0,
      /* 发货时效提示走 config 配置（text_exchange_ship），管理台可改 */
      guide: services.config.texts().exchangeShip
    });
    this.load();
  },

  onShow: function () {
    /* 兑换后从详情页返回时同步余额（store 缓存可能已被详情页刷新） */
    if (this._shown) {
      const me = store.getUser();
      this.setData({ coins: me ? (Number(me.coins) || 0) : 0 });
      this.load();
    }
    this._shown = true;
  },

  load: function () {
    const self = this;
    services.gift.list().then(function (res) {
      if (!res || !res.ok) return;
      const coins = self.data.coins;
      const gifts = (res.data || []).map(function (g) {
        const coin = Number(g.coin) || 0;
        const stock = Number(g.stock) || 0;
        return Object.assign({}, g, {
          coin: coin,
          stock: stock,
          sold: stock <= 0,
          can: coins >= coin && stock > 0,
          diff: Math.max(0, coin - coins)
        });
      });
      self.setData({ gifts: gifts });
    });
  },

  onCard: function (e) {
    wx.navigateTo({ url: '/pages/gift-detail/gift-detail?id=' + e.currentTarget.dataset.id });
  },

  onMy: function () {
    wx.navigateTo({ url: config.ROUTE.myExchanges });
  },

  onExchange: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    const gift = this.data.gifts.filter(function (g) { return g.id === id; })[0];
    if (!gift) return;
    if (gift.sold) {
      util.toast('该礼品已售罄');
      return;
    }
    if (!gift.can) {
      util.toast('柚币不足，还差 ' + gift.diff + ' 枚');
      return;
    }
    const coupon = gift.kind === 'coupon';
    wx.showModal({
      title: '确认兑换',
      content: coupon
        ? '「' + gift.name + '」需 ' + gift.coin + ' 柚币，兑换后生成券码，凭码到店使用。'
        : '「' + gift.name + '」需 ' + gift.coin + ' 柚币，兑换后客服将联系你确认收货信息。',
      confirmColor: '#1FA45B',
      success: function (r) {
        if (r.confirm) self.doExchange(gift);
      }
    });
  },

  doExchange: function (gift) {
    const self = this;
    services.coin.exchange({ gift_id: gift.id, quantity: 1 }).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '兑换失败');
        return;
      }
      const me = store.getUser();
      if (me) {
        store.setUser(Object.assign({}, me, { coins: Number(res.data.balance) || 0 }));
      }
      self.setData({ coins: Number(res.data.balance) || 0 });
      self.load();
      const order = res.data.order || {};
      if (order.kind === 'coupon') {
        showCoupon(order);
      } else {
        util.toast('兑换成功，客服将尽快联系你', true);
      }
    });
  }
});
