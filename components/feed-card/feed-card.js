/**
 * 动态卡（P3 首页瀑布流 / TA 的主页复用）
 * 小红书风：封面（图片 / 动图 / 视频首帧）或纯文字大字报 + 标题 2 行 + 作者行。
 * 封面高度按首项媒体宽高比计算，与详情页首图比例一致，完整展示不裁切；
 * 首项为视频时展示 poster + 播放角标。
 * 事件契约：tap({id})。
 */
const config = require('../../core/config');
const util = require('../../core/util');

/** 大字报字号档位：按去空白后的字数收敛，越长字号越小 */
function posterCls(text) {
  const n = String(text || '').replace(/\s/g, '').length;
  if (n <= 12) return 'xl';
  if (n <= 24) return 'lg';
  if (n <= 48) return 'md';
  return 'sm';
}

/** 大字报正文：换行压成空格，超出部分由 CSS 行数裁切 */
function posterText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/** 卡片封面高度：列宽约 345rpx，按首项宽高比换算，限制在 200~700rpx */
function cardH(w, h) {
  const n = Math.round(345 * (Number(h) || 0) / (Number(w) || 1));
  return Math.max(200, Math.min(n, 700));
}

/** 默认封面高度：尺寸未知时先占位，图片加载完成后按真实比例校正 */
const DEF_H = 400;

/** 封面尺寸缓存（图片地址 → [宽, 高]）：会话内复用，避免切分类 / 回首页重复测量 */
const DIMS = {};

function dimsOf(url) {
  const d = DIMS[url];
  return d && d[0] > 0 && d[1] > 0 ? d : null;
}

/** 媒体数组：新数据读 media，旧数据由 images 兜底 */
function mediaOf(v) {
  if (v && Array.isArray(v.media) && v.media.length) { return v.media; }
  return ((v && v.images) || []).map(function (u) { return { type: 'image', url: u }; });
}

Component({
  properties: {
    item: { type: Object, value: {}, observer: '_calc' },
    /* 管理模式：仅「我的动态」页开启，封面右上角显示 隐藏 / 删除 圆钮 */
    manage: { type: Boolean, value: false }
  },

  data: {
    bg: '#EAF6EF',
    hasMedia: false,
    cover: '',
    isVideo: false,
    mediaH: 400,
    posterText: '',
    posterCls: 'md',
    likeText: '0',
    roleLabel: '',
    roleCls: ''
  },

  methods: {
    _calc: function (v) {
      if (!v) return;
      var m = config.FEED_ICONS[v.cat];
      /* 身份角标只表达「业主认证」：认证通过才显示「已认证业主」，未认证不显示任何身份角标 */
      var ownerOk = v.owner_verified === 1 || v.owner_verified === true;
      var list = mediaOf(v);
      var first = list[0] || null;
      var isVideo = !!first && first.type === 'video';
      var cover = !first ? '' : (isVideo ? (first.poster || '') : first.url);
      /* 尺寸优先用发布时记录的宽高；老数据靠尺寸缓存或 image 加载事件校正，
         不再逐张调用 wx.getImageInfo（那个调用会绕过图片懒加载） */
      var dw = first ? (Number(first.w) || 0) : 0;
      var dh = first ? (Number(first.h) || 0) : 0;
      /* 缓存键用动态 id（临时图片地址每次刷新都会变，用地址命中率极低） */
      var key = (v && v.id) || cover;
      this._dimKey = key;
      var dims = dw > 0 && dh > 0 ? [dw, dh] : dimsOf(key);
      this.setData({
        bg: m ? m.bg : '#EAF6EF',
        hasMedia: !!first,
        cover: cover,
        isVideo: isVideo,
        mediaH: dims ? cardH(dims[0], dims[1]) : DEF_H,
        posterText: posterText(v.content),
        posterCls: posterCls(v.content),
        likeText: util.fmtCount(v.like_count),
        roleLabel: ownerOk ? '业主' : '',
        roleCls: ownerOk ? 'o' : ''
      });
    },

    /** 封面加载完成：用真实宽高校正卡片高度并缓存，下次切换分类直接复用 */
    onImgLoad: function (e) {
      var d = (e && e.detail) || {};
      var w = Number(d.width) || 0;
      var h = Number(d.height) || 0;
      if (!w || !h || !this.data.cover) { return; }
      DIMS[this._dimKey || this.data.cover] = [w, h];
      this.setData({ mediaH: cardH(w, h) });
    },

    onTap: function () {
      this.triggerEvent('tap', { id: this.data.item.id });
    },

    onHide: function () {
      /* hidden 标记当前态，页面据此做 隐藏/显示 toggle */
      this.triggerEvent('hide', { id: this.data.item.id, hidden: this.data.item.hidden === 1 });
    },

    onDelete: function () {
      this.triggerEvent('remove', { id: this.data.item.id });
    }
  }
});
