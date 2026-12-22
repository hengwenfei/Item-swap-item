/**
 * 邀请好友（V2-plan.2，原型 invite L1136-1159；dev-plan-v2 §3 P7）
 * 专属码卡 + 复制 / 转发 + 邀请战绩三项 + 规则说明。
 *
 * 口径说明：
 *  - myCode 只回 { open_count, reg_count }，无明细接口（invite.list 为运营后台
 *    SERVER_ONLY），邀请记录明细不在客户端虚构展示；
 *  - 已赚柚币 = reg_count × invite_success 默认值（coin_rules 集合缺失时回退
 *    config.COIN_RULES，禁止写死）；
 *  - 小程序码需 getUnlimited 云调用（不在 action 契约内），一期以码文本 +
 *    转发链接承载，转发路径 load 时预生成（register?inv=CODE&s=SHxxx），
 *    转发卡片封面用包内海报图 images/invite-share.png（对方点卡片即入小程序，
 *    邀请码由 path 自动带入，无需识别）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');
const cloud = require('../../../core/cloud');
const share = require('../../../utils/share');
const action = require('../../../utils/action');

const SHARE_TITLE = '邀请你加入柚安觅 · 住同小区，上柚安觅';
/**
 * 转发卡片封面（不传 imageUrl 时微信会自动截当前页一屏，会带上 0/0/+0 战绩）。
 * 图放主包：images/invite-share.png，按 5:4（建议 750×600）设计，微信会按卡片比例裁切；
 * 换图只需替换同名文件。文件缺失时微信回退默认截图，分享不受影响。
 */
const SHARE_IMAGE = '/images/invite-share.png';
/** 邀请页对外展示的微信号（好友添加时备注「柚安觅」） */
const WX_ID = 'Youxiashuoyouandme';

Page({
  data: {
    /** 展示用微信号 */
    wxId: WX_ID,
    code: '',
    name: '',
    openCount: 0,
    regCount: 0,
    earned: 0,
    /** 专属码拉取失败：卡片改为「点击重试」，不再用圆点占位让人误以为被打码 */
    codeError: false,
    /** 规则说明数值（coin.rules invite_success / share，后台可配） */
    inviteDelta: 30,
    shareDelta: 3,
    guideText: '🍊 好友打开你的转发链接 +3 柚币（每日上限 1 次）；每成功邀请 1 位邻居注册 +30 柚币。',
    loading: true
  },

  onLoad: function () {
    const self = this;
    services.coin.rules().then(function (res) {
      if (!res || !res.ok) { return; }
      const map = (res.data && res.data.map) || {};
      const iv = map.invite_success;
      const sh = map.share;
      const ivD = (iv && iv.enabled !== false) ? (Number(iv.delta) || 0) : 0;
      const shD = (sh && sh.enabled !== false) ? (Number(sh.delta) || 0) : 0;
      self.setData({
        inviteDelta: ivD,
        shareDelta: shD,
        earned: self.data.regCount * ivD,
        guideText: '🍊 ' + (shD > 0
          ? '好友打开你的转发链接 +' + shD + ' 柚币（每日上限 1 次）'
          : '好友打开转发链接暂不奖励')
          + '；' + (ivD > 0
            ? '每成功邀请 1 位邻居注册 +' + ivD + ' 柚币'
            : '邀请注册暂不奖励')
          + '。'
      });
    });
  },

  onShow: function () {
    this.reload();
  },

  reload: function () {
    const self = this;
    const me = services.user.current();
    if (!me) {
      wx.navigateTo({ url: config.ROUTE.login });
      return;
    }
    this.setData({ loading: true, codeError: false });
    services.invite.myCode().then(function (res) {
      if (!res || !res.ok) {
        self.setData({ loading: false, codeError: true });
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const regCount = Number(d.reg_count) || 0;
      self.setData({
        code: d.code || '',
        codeError: !d.code,
        name: d.name || '',
        openCount: Number(d.open_count) || 0,
        regCount: regCount,
        earned: regCount * self.data.inviteDelta,
        loading: false
      });
      self.prepareShare();
    }).catch(function () {
      self.setData({ loading: false, codeError: true });
      util.toast('网络异常，请稍后重试');
    });
    cloud.track('invite_view', null);
  },

  /**
   * 预生成转发路径（onShareAppMessage 同步返回需要）：
   * shareCreate 建行 → register?inv=CODE&s=SHxxx；失败回退 inv-only 路径。
   */
  prepareShare: function () {
    const self = this;
    if (!this.data.code) return;
    share.buildSharePath(config.ROUTE.register, SHARE_TITLE, this.data.code).then(function (path) {
      self._sharePath = path;
    });
  },

  /** 点码卡：有码就复制，没码（加载中 / 失败）就重试拉取 */
  onCode: function () {
    if (!this.data.code) {
      this.reload();
      return;
    }
    this.copyCode();
  },

  /** 复制微信号（邀请页主入口） */
  onCopyWx: function () {
    wx.setClipboardData({
      data: this.data.wxId,
      success: function () { util.toast('微信号 ' + WX_ID + ' 已复制'); }
    });
  },

  copyCode: function () {
    const code = this.data.code;
    wx.setClipboardData({
      data: code,
      success: function () { util.toast('邀请码 ' + code + ' 已复制'); }
    });
  },

  /** 转发邀请（button open-type=share 触发，此处只组装路径与埋点） */
  onShareAppMessage: function () {
    cloud.track('invite_share', null);
    action.act('share', 'invite', this.data.code || ''); // 行为流记转发（柚币奖励以好友注册为准）
    return {
      title: SHARE_TITLE,
      imageUrl: SHARE_IMAGE,
      path: this._sharePath
        || (config.ROUTE.register + (this.data.code ? '?inv=' + this.data.code : ''))
    };
  }
});
