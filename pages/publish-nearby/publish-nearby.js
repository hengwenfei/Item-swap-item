/**
 * 我要提供周边信息（P8 周边信息链路，核实通过发放 near_info 柚币，数值后台可配）
 * 原型 publishNearby()（需求文档/index1.html L1347-1369）。
 * 信息类型（NEARBY_TYPES 7 类：商家/停车场/公共卫生间/加油站/学校/医疗/其他，
 * 由适配层 NEARBY_TO_CAT 映射到资讯栏类目）+ 名称/地址/营业时间/费用/联系电话/
 * 补充说明 + 现场照片（≤6 张）+ 免责勾选 → news.submit（机审分流 pending /
 * machine_reject；P8 起 hours/fee/tel/images 独立字段落库，不再把电话并入正文）。
 * news 列表页带 ?cat=（资讯栏类目，如「公厕」）进入时反向映射预选信息类型。
 * verified=0 时顶部实名引导条（P2 模式）。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const auth = require('../../core/auth');
const store = require('../../core/store');

Page({
  data: {
    /* 分类与资讯栏同一套标签（NEWS_CATS），不再经 NEARBY_TO_CAT 映射 */
    cats: config.NEWS_CATS,
    cat: config.NEWS_CATS[0],
    title: '',
    titleMax: 60,
    content: '',
    contentLen: 0,
    contentMax: 5000,
    address: '',
    hours: '',
    fee: '',
    tel: '',
    images: [],
    /* 有序混合媒体：图片 / GIF 动图 / 视频，首项作为资讯封面 */
    media: [],
    imagesMax: config.LIMITS.NEARBY_IMAGES_MAX,
    hoursMax: config.LIMITS.NEARBY_HOURS_MAX,
    feeMax: config.LIMITS.NEARBY_FEE_MAX,
    telMax: config.LIMITS.NEARBY_TEL_MAX,
    needVerify: false,
    agreed: false,
    submitting: false,
    /* 投稿不涉及柚币增减，只说明审核与发布流程 */
    guideText: '🍊 采集周边信息（停车场 / 公厕 / 加油站 / 商家），管理员核实通过后发布到对应资讯栏。',
    flowText: '📋 提交 → 机器初审 → 管理员核实（1 个工作日）→ 发布到对应资讯栏 → 通知你'
  },

  onLoad: function (options) {
    /* 审核合规「先逛后登」：允许先看发布表单，提交时才引导登录 */
    const me = services.user.current();
    const qcat = (options && options.cat) || '';
    const patch = {
      needVerify: !!(me && (me.verified === 0 || me.verified === '0')),
      agreed: services.user.hasAgreed()
    };
    /* 入口携带的是资讯栏类目（NEWS_CATS 值）：表单分类与资讯栏同套标签，
       直接命中即预选，无需再反查映射表 */
    if (config.NEWS_CATS.indexOf(qcat) > -1) patch.cat = qcat;
    this.setData(patch);
  },

  onCat: function (e) {
    this.setData({ cat: e.currentTarget.dataset.cat });
  },

  onTitle: function (e) {
    this.setData({ title: e.detail.value });
  },

  onAddress: function (e) {
    this.setData({ address: e.detail.value });
  },

  onHours: function (e) {
    this.setData({ hours: e.detail.value });
  },

  onFee: function (e) {
    this.setData({ fee: e.detail.value });
  },

  onTel: function (e) {
    this.setData({ tel: e.detail.value });
  },

  onContent: function (e) {
    const v = e.detail.value || '';
    this.setData({ content: v, contentLen: v.length });
  },

  onMedia: function (e) {
    const media = e.detail || [];
    this.setData({
      media: media,
      images: media.filter(function (m) { return m.type !== 'video'; }).map(function (m) { return m.url; })
    });
  },

  /** 勾选免责：首次勾选时落库留痕（agree_disclaimer / agree_time） */
  onAgree: function () {
    const next = !this.data.agreed;
    this.setData({ agreed: next });
    if (next && !services.user.hasAgreed()) {
      services.user.agreeDisclaimer();
    }
  },

  onSubmit: function () {
    const self = this;
    if (this.data.submitting) return;
    if (!auth.guestGuard('登录后才能发布')) return;
    const title = String(this.data.title || '').trim();
    const content = String(this.data.content || '').trim();
    if (!title) {
      util.toast('请填写名称');
      return;
    }
    if (title.length > this.data.titleMax) {
      util.toast('名称不超过 ' + this.data.titleMax + ' 字');
      return;
    }
    if (!content) {
      util.toast('请填写补充说明');
      return;
    }
    if (!this.data.agreed) {
      util.toast('请先勾选同意免责声明');
      return;
    }
    this.setData({ submitting: true });
    util.loading('提交中');
    /* cat 直接是资讯栏类目（NEWS_CATS）；hours/fee/tel/images 为独立字段，
       长度与张数上限由适配层 LIMITS 校验兜底 */
    services.news.submit({
      cat: this.data.cat,
      title: title,
      content: content,
      address: String(this.data.address || '').trim(),
      hours: String(this.data.hours || '').trim(),
      fee: String(this.data.fee || '').trim(),
      tel: String(this.data.tel || '').trim(),
      images: this.data.images || [],
      media: this.data.media || []
    }).then(function (res) {
      wx.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '提交失败，请稍后再试');
        return;
      }
      /* 提交结果只提示审核状态，不展示柚币增减 */
      util.toast('已提交，核实通过后发布', true);
      /* 发布成功后回到「发布模块对应界面」：首页 · 社区资讯段 */
      store.setPendingNav({ seg: 'news' });
      setTimeout(function () { wx.switchTab({ url: config.ROUTE.home }); }, 600);
    });
  }
});
