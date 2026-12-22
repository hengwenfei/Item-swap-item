/**
 * 联系客服（P7，原型 service L1183-1199）：客服卡 + 常见问题
 * 一期在线客服会话未开通（P6 conv 体系无客服通道），引导企业微信；
 * 二期可挂 ensureConv 建客服会话，页面契约不变。
 */
const util = require('../../../core/util');

const FAQ = [
  { q: '兑换后多久发货？', a: '客服确认后 3 个工作日内寄出' },
  { q: '柚币怎么获得和使用？', a: '每日登录自动 +1；兑换礼品时扣除礼品所需柚币' },
  { q: '如何申请成为主理人？', a: '联系客服或添加企业微信「小柚」，提交小区与身份信息' }
];

const WX_ID = 'Youxiashuoyouandme';

Page({
  data: {
    faq: FAQ,
    wxId: WX_ID
  },

  onChat: function () {
    util.toast('在线客服即将上线，请先添加企业微信');
  },

  onCall: function () {
    wx.makePhoneCall({
      phoneNumber: '4000000000',
      fail: function () { /* 用户取消拨号静默 */ }
    });
  },

  /** 复制企业微信微信号（长按识别二维码的真机等价物） */
  onWx: function () {
    wx.setClipboardData({
      data: WX_ID,
      success: function () {
        util.toast('微信号已复制，去微信添加小柚');
      }
    });
  }
});
