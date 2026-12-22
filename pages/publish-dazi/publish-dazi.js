/**
 * 发起找搭子（P5，一期降级：图文帖，+10 柚币由 review 复核通过时发）
 * 原型 publishDazi()（需求文档/index1.html L1317-1332）。
 *
 * D5 降级（dev-plan-v2 P5）：**删除原型的 时间 / 人数上限 / 地点 / 费用 四个表单字段**，
 * guide 条注明二期开放；组局完成 +10 柚币缓做，文案改「审核通过 +10」。
 * 表单：标题 ≤30 + 分类 chips（DAZI_CATS 7 项，grn）+ 描述 ≤500 + 图片 ≤9 +
 *   条款勾选「本人承诺活动真实合规，线下活动风险自行承担」（原型 ag3）。
 * 提交：guard（登录+实名+管控）→ hasAgreed → dazi.create
 *   （帖子先审后发：机审通过 → pending 等 review 复核；命中 → rejected 落档）。
 * verified=0 时顶部实名引导条（P2 模式，service guard 拦截兜底）。
 * 埋点：publish_submit（kind=dazi）。
 */
const services = require('../../services/index');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const auth = require('../../core/auth');
const store = require('../../core/store');

Page({
  data: {
    cats: config.DAZI_CATS,
    cat: config.DAZI_CATS[0],
    title: '',
    titleLen: 0,
    titleMax: config.LIMITS.TITLE_MAX,
    description: '',
    descLen: 0,
    descMax: config.LIMITS.DESC_MAX,
    images: [],
    imgMax: config.LIMITS.MAX_GOODS_IMAGES,
    needVerify: false,
    agreed: false,
    submitting: false
  },

  onLoad: function () {
    /* 审核模式：找搭子不开放，直接退出 */
    if (config.AUDIT_MODE) {
      util.toast('该功能暂未开放');
      setTimeout(function () { wx.navigateBack(); }, 800);
      return;
    }
    /* 审核合规「先逛后登」：允许先看发布表单，提交时才引导登录 */
    const me = services.user.current();
    this.setData({
      needVerify: !!(me && (me.verified === 0 || me.verified === '0')),
      agreed: services.user.hasAgreed()
    });
  },

  onCat: function (e) {
    this.setData({ cat: e.currentTarget.dataset.cat });
  },

  onTitle: function (e) {
    const v = e.detail.value || '';
    this.setData({ title: v, titleLen: v.length });
  },

  onDesc: function (e) {
    const v = e.detail.value || '';
    this.setData({ description: v, descLen: v.length });
  },

  onImages: function (e) {
    this.setData({ images: e.detail || [] });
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
    const desc = String(this.data.description || '').trim();
    if (!title) {
      util.toast('请填写标题');
      return;
    }
    if (!desc) {
      util.toast('请填写活动描述');
      return;
    }
    if (!this.data.agreed) {
      util.toast('请先勾选《线下活动风险承诺》');
      return;
    }
    this.setData({ submitting: true });
    util.loading('提交中');
    services.dazi.create({
      title: title,
      cat: this.data.cat,
      description: desc,
      images: this.data.images
    }).then(function (res) {
      wx.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '提交失败，请稍后再试');
        return;
      }
      cloud.track('publish_submit', { kind: 'dazi' });
      util.toast('已提交，审核通过后展示', true);
      /* 发布成功后回到「发布模块对应界面」：邻里帮 · 找搭子 */
      store.setPendingNav({ block: 'dazi' });
      setTimeout(function () {
        wx.switchTab({
          url: config.ROUTE.neighbor,
          fail: function () { wx.reLaunch({ url: config.ROUTE.index }); }
        });
      }, 600);
    });
  }
});
