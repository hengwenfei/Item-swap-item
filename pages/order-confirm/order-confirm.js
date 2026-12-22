/**
 * 确认交易（原型 orderConfirm）：
 * 详情页「我要买 / 我要租 / 我要送 / 我要换」与聊一聊「我想要」统一落到本页，
 * 展示商品卡 + 交易信息 + 交易双方，确认后走 services.apply.create 生成一笔「我想要」订单，
 * 后续收货 / 评价在「我的 - 交易记录 · 社区闲置」完成。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const cloud = require('../../core/cloud');

Page({
  data: {
    id: '',
    post: null,
    loaded: false,
    locked: false,
    modeText: '置换',
    modeCls: 'exchange',
    priceText: '面议',
    rows: [],
    sellerName: '邻居',
    sellerAvatar: '邻',
    myName: '柚子味的邻居',
    statusBarHeight: 20,
    navTop: 44,
    navHeight: 44,
    submitting: false,
    _applyMessage: '我想和你置换'
  },

  onLoad: function (options) {
    let id = (options && options.id) || '';
    try { id = decodeURIComponent(id); } catch (e) { /* 已解码的 id 再解码会抛错 */ }
    id = String(id).trim();
    this.setData({ id: id });

    let statusBarHeight = 20;
    let navTop = 44;
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarHeight = info.statusBarHeight || 20;
      navTop = statusBarHeight + 8;
    } catch (e) { /* 忽略 */ }
    this.setData({ statusBarHeight: statusBarHeight, navTop: navTop });

    if (id) this.load(id);
  },

  load: function (id) {
    const self = this;
    services.goods.detail(id).then(function (res) {
      if (!res || !res.ok || !res.data) {
        util.toast((res && res.msg) || '物品不存在或已删除');
        self.setData({ loaded: true });
        return;
      }
      const p = res.data;
      /* V92 拍下即锁定：已被拍下（negotiating / applying）或已完成的物品不再允许拍下 */
      const locked = p.status === 'negotiating' || p.status === 'applying' || p.status === 'done';
      const me = services.user.current();
      const isSale = p.type === 'sale';
      const isRent = p.type === 'rent';
      const isGive = p.type === 'give';
      const modeText = p.type_text || (isSale ? '卖' : isRent ? '租' : isGive ? '送' : '置换');
      const modeCls = isSale ? 'sale' : isRent ? 'rent' : isGive ? 'give' : 'exchange';

      let priceText = String(p.exchange_for || '').replace(/^想换[:：]?\s*/, '') || '面议';
      let coreLabel = '交易方式说明';
      let coreValue = '当面验货 · 小区内自提 · 可协商';
      let applyMessage = '我想和你置换';
      if (isSale) {
        priceText = '￥' + (p.price || '面议');
        coreLabel = '议价说明';
        coreValue = p.neg || '可协商';
        applyMessage = '我想买这件物品';
      } else if (isRent) {
        priceText = p.price ? '￥' + p.price + (p.price_unit ? '/' + p.price_unit : '') : '面议';
        coreLabel = '租用要求';
        coreValue = p.rent_req || '可协商';
        applyMessage = '我想租这件物品';
      } else if (isGive) {
        priceText = '免费 · 自取';
        coreLabel = '取货地址';
        coreValue = p.pickup_addr || '小区内自取';
        applyMessage = '我想要这件物品';
      }

      const rows = [
        { k: '置换方式', v: modeText },
        { k: '交易价格', v: priceText },
        { k: coreLabel, v: coreValue },
        { k: '交易范围', v: '本小区可见' },
        { k: '交易对象', v: p.nickName || '邻居' }
      ];

      self.setData({
        loaded: true,
        post: p,
        locked: locked,
        modeText: modeText,
        modeCls: modeCls,
        priceText: priceText,
        rows: rows,
        sellerName: p.nickName || '邻居',
        sellerAvatar: String(p.nickName || '邻').substr(0, 1),
        myName: (me && me.nickName) || '柚子味的邻居',
        _applyMessage: applyMessage
      });
    });
  },

  onBack: function () {
    const pages = getCurrentPages();
    if (pages.length > 1) { wx.navigateBack(); return; }
    wx.reLaunch({ url: config.ROUTE.home });
  },

  goBrowse: function () {
    this.onBack();
  },

  onConfirm: function () {
    const self = this;
    if (this.data.submitting || this.data.locked) return;
    if (!services.user.current()) {
      services.user.requireLogin();
      return;
    }
    this.setData({ submitting: true });
    util.loading('提交中');
    services.apply.create({
      post_type: 'goods',
      post_id: this.data.id,
      message: this.data._applyMessage,
      offer_post_id: '',
      offer_title: ''
    }).then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (res && res.ok) {
        cloud.track('want_apply', { post_type: 'goods', post_id: self.data.id });
        /* 原型 orderConfirmSubmit：拍下后生成卖家+买家两卡并进入交易记录 */
        util.toast('已拍下 · 订单已生成', true);
        setTimeout(function () {
          wx.redirectTo({ url: config.ROUTE.orders });
        }, 900);
        return;
      }
      util.toast((res && res.msg) || '操作失败');
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  }
});
