/**
 * 发动态（P3 · pub-sheet 四项之一，发布成功奖励 publish_feed 柚币）
 * 原型 publishFeed / feedPreview（需求文档/index.html L2505-2552）：
 *   标题 + 正文 + 图片九宫格 + 标签（单选）→ 下一步 → 大字报预览（模板可选）→ 确认发布。
 * 提交仍走 services.feed.create（机审通过即发 publish_feed 柚币，数值读 coin.rules）；
 * verified=0 时顶部实名引导条（P2 模式，service guard 拦截兜底）。
 */
const services = require('../../services/index');
const store = require('../../core/store');
const util = require('../../core/util');
const config = require('../../core/config');
const auth = require('../../core/auth');

/** 原型 POSTER_TPL：海报模板（bg 底色 / fg 正文色 / q 装饰色 / deco 底饰） */
const POSTER_TPL = [
  { name: '基础', bg: '#DFF1FB', fg: '#3A4650', q: '#BCE3F4', deco: '—' },
  { name: '奶油', bg: '#FEF9E9', fg: '#4A4033', q: '#FCECB7', deco: '· · ·' },
  { name: '插画', bg: '#FDEEE9', fg: '#4A3A40', q: '#FDEEE9', deco: '✿' },
  { name: '光影', bg: '#EDF0F2', fg: '#333A40', q: '#D7DDE2', deco: '▁' },
  { name: '书摘', bg: '#E4EEF9', fg: '#354A5E', q: '#C9DCF0', deco: '❧' }
];
const POSTER_SAMPLE = '院子的银杏黄了';
const POSTER_EMPTY = '写下此刻的想法，自动变成一张大字报';

/** 字号档位：与首页动态卡同一套阈值，越长字越小 */
function posterCls(text) {
  const n = String(text || '').replace(/\s/g, '').length;
  if (n <= 12) return 'xl';
  if (n <= 24) return 'lg';
  if (n <= 48) return 'md';
  return 'sm';
}

Page({
  data: {
    cats: config.FEED_CATS,
    cat: config.FEED_CATS[0],
    title: '',
    content: '',
    contentLen: 0,
    contentMax: config.LIMITS.DESC_MAX,
    images: [],
    /* 有序混合媒体：图片 / GIF 动图 / 视频，首项作为封面 */
    media: [],
    imgMax: config.LIMITS.MAX_GOODS_IMAGES,
    needVerify: false,
    agreed: false,
    submitting: false,
    /** 发布能力开关（当前始终开放；发布不涉及柚币增减） */
    ruleOpen: true,
    /** 预览态：false 编辑表单 / true 大字报预览 */
    preview: false,
    tpls: POSTER_TPL,
    tplIndex: 0,
    tpl: POSTER_TPL[0],
    sample: POSTER_SAMPLE,
    posterText: POSTER_EMPTY,
    posterCls: 'md',
    displayTitle: '',
    communityName: ''
  },

  onLoad: function () {
    /* 审核合规「先逛后登」：允许先看发布表单，提交时才引导登录 */
    const me = services.user.current();
    /* 词条由后台配置（configs.feed_cats）下发，缺省回退 config.FEED_CATS */
    const cats = services.config.feedCats();
    const cat = this.data.cat && cats.indexOf(this.data.cat) > -1 ? this.data.cat : (cats[0] || config.FEED_CATS[0]);
    this.setData({
      cats: cats,
      cat: cat,
      needVerify: !!(me && (me.verified === 0 || me.verified === '0')),
      agreed: services.user.hasAgreed(),
      communityName: (me && me.community_name) || ''
    });
    this._syncPoster();
  },

  /** 标题 / 正文变化后同步大字报文案与字号（大字报取正文，正文为空才回退标题） */
  _syncPoster: function () {
    const title = String(this.data.title || '').trim();
    const body = String(this.data.content || '').trim();
    const text = body || title || POSTER_EMPTY;
    const hasMedia = !!(this.data.media && this.data.media.length);
    this.setData({
      posterText: text,
      posterCls: posterCls(text),
      displayTitle: title || (hasMedia ? '' : text)
    });
  },

  onTitle: function (e) {
    this.setData({ title: e.detail.value || '' });
    this._syncPoster();
  },

  onContent: function (e) {
    const v = e.detail.value || '';
    this.setData({ content: v, contentLen: v.length });
    this._syncPoster();
  },

  /** 标签单选（只能选择一个；再点当前项保持不变，保证 cat 始终合法） */
  onCat: function (e) {
    this.setData({ cat: e.currentTarget.dataset.cat });
  },

  onMedia: function (e) {
    const media = e.detail || [];
    this.setData({
      media: media,
      /* images 继续回传图片地址，兼容旧服务端与旧数据 */
      images: media.filter(function (m) { return m.type !== 'video'; }).map(function (m) { return m.url; })
    });
    this._syncPoster();
  },

  /** 迈出下一步：至少标题 / 正文 / 图片有一项，且已勾选免责 */
  onNext: function () {
    const hasText = !!String(this.data.title || '').trim() || !!String(this.data.content || '').trim();
    if (!hasText && !this.data.media.length) {
      util.toast('先写点什么，或上传一张图片～');
      return;
    }
    if (!this.data.agreed) {
      util.toast('请先勾选同意免责声明');
      return;
    }
    this.setData({ preview: true });
    wx.setNavigationBarTitle({ title: this.data.media.length ? '预览动态' : '大字报预览' });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  /** 预览页返回编辑 */
  onEditPreview: function () {
    this.setData({ preview: false });
    wx.setNavigationBarTitle({ title: '发动态 · 小区新鲜事' });
  },

  /** 切换大字报模板 */
  onTpl: function (e) {
    const i = Number(e.currentTarget.dataset.index) || 0;
    if (i === this.data.tplIndex) return;
    this.setData({ tplIndex: i, tpl: POSTER_TPL[i] || POSTER_TPL[0] });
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
    const body = String(this.data.content || '').trim();
    /* 服务端只落 content：标题与正文都保留在正文里，避免标题丢失 */
    const content = body ? (title ? title + '\n' + body : body) : title;
    if (!content) {
      util.toast('请填写动态内容');
      return;
    }
    if (content.length > this.data.contentMax) {
      util.toast('内容不超过 ' + this.data.contentMax + ' 字');
      return;
    }
    if (!this.data.agreed) {
      util.toast('请先勾选同意免责声明');
      return;
    }
    this.setData({ submitting: true });
    util.loading('提交中');
    services.feed.create({
      content: content,
      title: title,
      cat: this.data.cat,
      images: this.data.images,
      media: this.data.media
    }).then(function (res) {
      wx.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '提交失败，请稍后再试');
        return;
      }
      /* 发布成功 → 直接回首页「小区新鲜事」段，由首页 onShow 消费意图并强制刷新列表 */
      store.setPendingNav({ seg: 'feed' });
      util.toast('发布成功');
      wx.switchTab({ url: config.ROUTE.home });
    });
  }
});
