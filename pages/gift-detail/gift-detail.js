/**
 * 礼品详情（P3 柚币兑换）
 * 原型 giftDetail()（开发需求1119/index.html L1666-1733）+ 兑换/客服弹层（L3002-3022）。
 * 礼品为公开主数据、无独立 detail action：gift.list() 后按 id 过滤（量小可接受）。
 * 展示：大图 + 名称 + 库存 + 柚币价 + 规格/说明 + 图片格（售罄遮罩）+ 兑换进度 + 兑换按钮。
 * 弹层统一半屏：兑换确认 → 兑换成功 → 企业微信客服；兑换仍走 coin.exchange。
 */
const services = require('../../services/index');
const store = require('../../core/store');
const util = require('../../core/util');
const config = require('../../core/config');

/** 兑换流程（原型 GFLOW） */
const FLOW_LABELS = ['选择商品', '确认兑换', '联系客服', '确认收货', '邀请晒图'];

/** 二维码位：CSS 纯色块拼出装饰格，不引用外链图片 */
function qrCells() {
  const cells = [];
  for (let i = 0; i < 49; i++) {
    const r = Math.floor(i / 7);
    const c = i % 7;
    const corner = (r < 2 && c < 2) || (r < 2 && c > 4) || (r > 4 && c < 2);
    cells.push(corner || (i * 7 + 3) % 5 === 0);
  }
  return cells;
}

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
    id: '',
    item: null,
    coins: 0,
    can: false,
    sold: false,
    diff: 0,
    exchanging: false,
    emoji: '🎁',
    thumbs: [],
    flowLabels: FLOW_LABELS,
    step: 1,
    /* 弹层 */
    confirmShow: false,
    successShow: false,
    kefuShow: false,
    qrCells: qrCells(),
    /* 邻居晒图：后端未提供礼品评论接口，本地会话内可发表 */
    comments: [],
    cmtShow: false
  },

  onLoad: function (options) {
    const id = (options && options.id) || '';
    this.setData({ id: id });
    if (id) this.load(id);
  },

  load: function (id) {
    const self = this;
    const me = store.getUser();
    this.setData({ coins: me ? (Number(me.coins) || 0) : 0 });
    services.gift.list().then(function (res) {
      if (!res || !res.ok) return;
      const hit = (res.data || []).filter(function (g) { return g.id === id; })[0];
      if (!hit) {
        util.toast('礼品不存在或已下架');
        return;
      }
      const imgs = Array.isArray(hit.images) ? hit.images.filter(Boolean) : [];
      const thumbs = imgs.length
        ? imgs.slice(0, 3).map(function (src) { return { src: src }; })
        : [{ ico: '🎁' }, { ico: '🎀' }, { ico: '🍊' }];
      self.setData({
        item: hit,
        emoji: hit.emoji || '🎁',
        thumbs: thumbs
      });
      self.calc();
    });
  },

  calc: function () {
    const g = this.data.item;
    if (!g) return;
    const coin = Number(g.coin) || 0;
    const stock = Number(g.stock) || 0;
    const sold = stock <= 0 || !!g.soldout;
    this.setData({
      sold: sold,
      can: this.data.coins >= coin && !sold,
      diff: Math.max(0, coin - this.data.coins)
    });
  },

  closeSheets: function () {
    this.setData({ confirmShow: false, successShow: false, kefuShow: false });
  },

  noop: function () {},

  onPreview: function (e) {
    const src = e.currentTarget.dataset.src;
    if (!src) return;
    const urls = this.data.thumbs.map(function (t) { return t.src; }).filter(Boolean);
    if (urls.length) wx.previewImage({ current: src, urls: urls });
  },

  /** 咨询客服：P7 起 service 页已建，直接跳转（对齐原型 go('service')） */
  onService: function () {
    wx.navigateTo({ url: config.ROUTE.service });
  },

  /** 客服弹层内进入会话：跳客服页（项目内暂无企业微信会话页） */
  goService: function () {
    this.closeSheets();
    this.onService();
  },

  onExchange: function () {
    const g = this.data.item;
    if (!g || this.data.exchanging) return;
    if (this.data.sold) {
      util.toast('该礼品已售罄，下批到货会在这里更新');
      return;
    }
    if (!this.data.can) {
      util.toast('柚币不足，还差 ' + this.data.diff + ' 枚');
      return;
    }
    this.setData({ confirmShow: true });
  },

  doExchange: function () {
    const self = this;
    const g = this.data.item;
    if (!g || this.data.exchanging) return;
    this.setData({ exchanging: true });
    services.coin.exchange({ gift_id: this.data.id, quantity: 1 }).then(function (res) {
      self.setData({ exchanging: false, confirmShow: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '兑换失败');
        return;
      }
      /* 更新本地登录态余额缓存，保证 home/我的等页下次 onShow 展示一致 */
      const me = store.getUser();
      if (me) {
        store.setUser(Object.assign({}, me, { coins: Number(res.data.balance) || 0 }));
      }
      self.setData({
        coins: Number(res.data.balance) || 0,
        step: 2
      });
      self.calc();
      const order = res.data.order || {};
      if (order.kind === 'coupon') {
        showCoupon(order);
      } else {
        self.setData({ successShow: true });
      }
      self.load(self.data.id);
    });
  },

  onKefu: function () {
    this.setData({ successShow: false, kefuShow: true });
  },

  /* ---------------- 邻居晒图 ---------------- */

  openCmt: function () {
    this.setData({ cmtShow: true });
  },

  closeCmt: function () {
    this.setData({ cmtShow: false });
  },

  onSendCmt: function (e) {
    const text = String((e.detail && e.detail.text) || '').trim();
    if (!text) return;
    const me = store.getUser() || {};
    const list = this.data.comments.concat([{
      id: 'g' + Date.now(),
      nickName: me.nickName || '柚子味的邻居',
      avatar: me.avatar || '',
      content: text,
      time_text: '刚刚'
    }]);
    this.setData({ comments: list, cmtShow: false });
    util.toast('已发布', true);
  }
});
