/**
 * 资讯详情（P3 首页四段 · 资讯详情）
 * 原型 newsDetail()（开发需求1119/index.html L1638-1665）+ 街道/物业（L814-849）+ 商家（L940-1008）。
 * 顶部：大图/轮播（图片 / GIF / 视频）→ 标题 + 分类 + 来源·日期；
 * 商家额外展示营业时间 / 折扣 / 电话 / 地址行与店内推荐块；
 * 街道、物业额外展示灰边框信息块（适用社区 / 来源单位 / 更新日期）；
 * 底部：评论列表 + 固定评论栏（评论区点开半屏弹层：输入、表情、图片入口、发布）。
 * 保留原链路：🚩 报错（report 页）、🔖 收藏、＋ 新增同类（publish-nearby）。
 */
const services = require('../../services/index');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const action = require('../../utils/action');

/** 正文按空行/换行拆段，保证原型多段排版 */
function toParas(content) {
  return String(content || '')
    .split(/\n+/)
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
}

/** 顶栏标题可用字数：按屏宽、胶囊避让与两侧图标/按钮占位估算 */
function titleLimit(winW, navRight, isMerchant) {
  const fixed = 27 + 31 + 28 + 29 + 27 + (isMerchant ? 0 : 29) + 8;
  const avail = (winW || 375) - (navRight || 0) - fixed;
  return Math.max(5, Math.floor(avail / 16));
}

/** 中间省略：保留首尾，中间用 … */
function midEllipsis(str, max) {
  const s = String(str || '');
  if (s.length <= max) return s;
  const keep = Math.max(2, max - 1);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return s.slice(0, head) + '…' + (tail > 0 ? s.slice(-tail) : '');
}

Page({
  data: {
    id: '',
    item: null,
    /* 自定义顶栏：状态栏高度 + 顶栏标题（商家取店名，其余取分类） */
    statusBarHeight: 20,
    /* 顶栏内容顶部与微信胶囊顶部对齐（不再只按状态栏高度） */
    navTop: 38,
    navRight: 104,
    navHeight: 44,
    navTitle: '资讯详情',
    shopName: '',
    /* 顶栏标题：按可用宽度做中间省略，避免遮住右侧分享 */
    titleText: '',
    isNear: false,
    isMerchant: false,
    infoBlock: false,
    infoSourceLabel: '🏛️ 来源单位',
    icon: { ic: '🏪', bg: '#EAF6EF' },
    /* 有序混合媒体：图片 / GIF 动图 / 视频 */
    media: [],
    hasMedia: false,
    dateText: '每日更新',
    paras: [],
    /* 评论：后端未提供资讯评论接口，本地会话内可发表与查看 */
    comments: [],
    cmtShow: false,
    cmtPlaceholder: '说说你的看法…',
    collected: false,
    /** 商家：按营业时间判断，已休息才提示 */
    closed: false
  },

  onLoad: function (options) {
    /* 朋友圈单页模式（scene 1154）：云接口被微信禁用，转静态预览引导，不发请求不弹错 */
    try { this._sp = wx.getLaunchOptionsSync().scene === 1154; } catch (e) { this._sp = false; }
    if (this._sp) { this.setData({ spMode: true }); return; }
    const id = (options && options.id) || '';
    let statusBarHeight = 20;
    let navTop = 38;
    let navRight = 104;
    let navHeight = 44;
    let winW = 375;
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarHeight = info.statusBarHeight || 20;
      /* 自定义导航右侧避让微信胶囊，顶栏高度与胶囊垂直居中对齐 */
      const menu = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
      winW = info.windowWidth || 375;
      if (menu && menu.height && menu.left > 0 && menu.left < winW) {
        navTop = menu.top;
        navHeight = menu.height;
        navRight = Math.min(140, Math.max(104, winW - menu.left + 4));
      } else {
        navTop = statusBarHeight + 8;
      }
    } catch (e) {
      navTop = statusBarHeight + 8;
    }
    this.setData({
      id: id,
      navTop: navTop,
      statusBarHeight: statusBarHeight,
      navRight: navRight,
      navHeight: navHeight
    });
    /* 供标题中间省略按实际可用宽度计算 */
    this._winW = winW;
    this._navRight = navRight;
    if (id) this.load(id);
  },

  /** 自定义顶栏返回：无上一页时回首页 */
  onBack: function () {
    if (this._sp) return; // 单页模式导航不可用，由微信自带「✕」退出
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.reLaunch({ url: config.ROUTE.home || '/pages/home/home' });
  },

  /** 顶栏「⋯」：报错 / 收藏 / 提供同类信息 */
  onMore: function () {
    const self = this;
    wx.showActionSheet({
      itemList: ['报错 / 纠错', this.data.collected ? '取消收藏' : '收藏', '提供同类信息'],
      success: function (res) {
        if (res.tapIndex === 0) self.onReport();
        if (res.tapIndex === 1) self.onFavor();
        if (res.tapIndex === 2) self.onAddLike();
      }
    });
  },

  /** 转发给好友：路径带资讯 id，好友点开直达详情 */
  onShareAppMessage: function () {
    const n = this.data.item || {};
    if (this.data.id) action.act('share', 'news', this.data.id);
    return {
      title: n.title || '柚安觅 · 社区资讯',
      path: config.ROUTE.newsDetail + '?id=' + (this.data.id || '')
    };
  },

  /** 分享到朋友圈：query 与好友分享保持同一参数，避免打开后取不到 id */
  load: function (id) {
    const self = this;
    services.news.detail(id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '资讯不存在或已下架');
        return;
      }
      const n = res.data;
      cloud.track('news_view', { id: n.id });
      /* P7：浏览记录（本地 storage，history 页可回看） */
      services.history.add({ type: 'news', id: n.id, title: n.title, cover_text: n.cat || '' });
      const m = config.NEWS_ICONS[n.cat] || { ic: '🏪', bg: '#EAF6EF' };
      /* 混合媒体：新数据读 media；旧数据由 images / cover 兜底 */
      const media = (Array.isArray(n.media) && n.media.length)
        ? n.media
        : ((Array.isArray(n.images) && n.images.length)
          ? n.images.filter(Boolean).map(function (u) { return { type: 'image', url: u }; })
          : (n.cover ? [{ type: 'image', url: n.cover }] : []));
      const images = media.filter(function (mm) { return mm.type !== 'video'; })
        .map(function (mm) { return mm.url; });
      const isMerchant = n.cat === '商家';
      /* 商家名：优先 shop 字段，其次标题，保证顶栏与正文标题始终有文字 */
      const shopName = isMerchant ? (n.shop || n.title || '商家') : '';
      const rawTitle = isMerchant ? shopName : (n.title || n.cat || '资讯详情');
      self.setData({
        item: Object.assign({}, n, { time_text: util.timeAgo(n.create_time), images: images }),
        media: media,
        hasMedia: media.length > 0,
        shopName: shopName,
        navTitle: rawTitle,
        titleText: midEllipsis(rawTitle, titleLimit(self._winW, self._navRight, isMerchant)),
        isNear: config.NEAR_CATS.indexOf(n.cat) > -1,
        isMerchant: isMerchant,
        closed: isMerchant && util.shopOpen(n.hours) === false,
        infoBlock: n.cat === '街道' || n.cat === '物业',
        infoSourceLabel: n.cat === '物业' ? '🏢 信息来源' : '🏛️ 来源单位',
        dateText: n.date || util.formatDate(n.create_time),
        paras: toParas(n.content),
        icon: m
      });
    });
  },

  /** 点击图片：previewImage 预览全部图片（视频不参与图片预览） */
  onPreview: function (e) {
    const imgs = (this.data.item && this.data.item.images) || [];
    if (!imgs.length) return;
    const src = e.currentTarget.dataset.src || imgs[0];
    wx.previewImage({ current: src, urls: imgs });
  },

  /** 点击电话：直接拨打（周边信息扩展字段） */
  onCall: function () {
    const tel = String((this.data.item && this.data.item.tel) || '').trim();
    if (!tel) {
      util.toast('该商家暂未登记电话');
      return;
    }
    wx.makePhoneCall({ phoneNumber: tel, fail: function () {} });
  },

  /** 一键导航：有坐标直开地图；无坐标降级提示 */
  onNav: function () {
    const n = this.data.item;
    if (!n) return;
    if (n.longitude && n.latitude) {
      wx.openLocation({
        longitude: Number(n.longitude),
        latitude: Number(n.latitude),
        name: n.title,
        address: n.address || ''
      });
      return;
    }
    util.toast('该信息暂无精确坐标，可按地址前往');
  },

  /* ---------------- 评论：本地会话内发表 ---------------- */

  openCmt: function () {
    this.setData({ cmtShow: true, cmtPlaceholder: '说说你的看法…' });
  },

  closeCmt: function () {
    this.setData({ cmtShow: false });
  },

  onReply: function (e) {
    const name = e.currentTarget.dataset.name || '';
    this.setData({ cmtShow: true, cmtPlaceholder: '回复 @' + name + '：' });
  },

  onSendCmt: function (e) {
    const text = String((e.detail && e.detail.text) || '').trim();
    if (!text) return;
    const me = services.user.current() || {};
    const list = this.data.comments.concat([{
      id: 'c' + Date.now(),
      nickName: me.nickName || '热心邻居',
      avatar: me.avatar || '',
      content: text,
      time_text: '刚刚'
    }]);
    this.setData({ comments: list, cmtShow: false });
    util.toast('评论已发布', true);
  },

  /* ---------------- 底部操作 ---------------- */

  onReport: function () {
    wx.navigateTo({ url: config.ROUTE.report + '?target_type=news&target_id=' + this.data.id });
  },

  /** 一期本地收藏态 + toast 占位（原型同为仅 toast，落库随 P9） */
  onFavor: function () {
    const next = !this.data.collected;
    this.setData({ collected: next });
    util.toast(next ? '已收藏该资讯' : '已取消收藏');
  },

  onAddLike: function () {
    const cat = this.data.item ? this.data.item.cat : '';
    const url = config.ROUTE.publishNearby + (cat ? '?cat=' + encodeURIComponent(cat) : '');
    wx.navigateTo({ url: url });
  }
});
