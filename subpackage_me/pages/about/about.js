/**
 * 关于我们（P7，原型 about L1200-1222）：品牌卡 + 品牌介绍 + 企业微信 + 版本
 */
const util = require('../../../core/util');
const config = require('../../../core/config');

const WX_ID = 'youanmi2026';

Page({
  data: {
    /** 审核模式：品牌介绍不出现「找搭子 / 组局」等社交表述 */
    auditMode: config.AUDIT_MODE,
    wxId: WX_ID,
    version: 'V1.0.0'
  },

  /** 复制企业微信微信号（真机二维码等价物） */
  onWx: function () {
    wx.setClipboardData({
      data: WX_ID,
      success: function () {
        util.toast('微信号已复制，去微信添加小柚');
      }
    });
  }
});
