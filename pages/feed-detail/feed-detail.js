/**
 * 动态详情（P3 首页四段 · 动态详情）
 * 原型 feedDetail()（开发需求1119/index.html L1744-1811）。
 * 顶部图片轮播（计数 + 圆点）→ 作者行（头像/昵称/认证/关注/⋯）→ 标题正文 →
 * 标签 → 猜你想搜 → 评论列表（最热/最新、点赞、回复展开）→ 底部互动栏。
 * 评论栏点开半屏弹层（输入 / 表情 / 图片入口 / 发布），发布走 feed.comment。
 * 保留原链路：关注 user.toggleFollow、点赞 feed.like、本人删除 feed.remove。
 */
const services = require('../../services/index');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const action = require('../../utils/action');

/** 正文拆标题/正文：首行当标题（小红书风），其余按换行拆段 */
function splitText(content) {
  const lines = String(content || '').split('\n');
  return {
    title: (lines[0] || '').trim(),
    paras: lines.slice(1).map(function (s) { return s.trim(); }).filter(Boolean)
  };
}

/** 大字报字号档位：纯文字动态的封面，按字数收敛字号 */
function posterCls(text) {
  const n = String(text || '').replace(/\s/g, '').length;
  if (n <= 12) return 'xl';
  if (n <= 24) return 'lg';
  if (n <= 48) return 'md';
  return 'sm';
}

/** 媒体数组：新数据读 media，旧数据由 images 兜底 */
function mediaOf(f) {
  if (f && Array.isArray(f.media) && f.media.length) { return f.media; }
  return ((f && f.images) || []).map(function (u) { return { type: 'image', url: u }; });
}

/** 详情封面高度：按首项宽高比换算，限制在 300~1600rpx */
function detailH(w, h) {
  const n = Math.round(750 * (Number(h) || 0) / (Number(w) || 1));
  return Math.max(300, Math.min(n, 1600));
}

Page({
  data: {
    id: '',
    item: null,
    /* 自定义顶栏（原型 .fd-top L155 / feedDetail L1756-1765） */
    statusBarHeight: 20,
    /* 顶栏内容顶部与微信胶囊对齐 */
    navTop: 38,
    /* 右侧预留微信胶囊（三个点）宽度，避免分享/更多被系统胶囊遮挡 */
    navRight: 104,
    navHeight: 44,
    icon: { ic: '📝', bg: '#EAF6EF' },
    hasMedia: false,
    media: [],
    current: 0,
    mediaH: 750,
    title: '',
    posterCls: 'md',
    nickShort: '邻',
    likeText: '0',
    commentText: '0',
    favText: '0',
    commentTotal: 0,
    roleLabel: '',
    roleCls: 'tag',
    followed: false,
    isSelf: false,
    collected: false,
    commName: '',
    dateText: '',
    paras: [],
    tags: [],
    comments: [],
    cmtNoImage: false,
    sortLabel: '最热',
    /* 本地视图态：评论点赞 / 回复展开 / 排序 */
    sort: 'hot',
    likedMap: {},
    expandMap: {},
    cmtShow: false,
    cmtPlaceholder: '说点什么...',
    sheetShow: false,
    sheetMode: 'menu',
    sheetTitle: '',
    sheetDesc: '',
    sheetItems: [],
    sending: false,
    liking: false,
    /* 回复目标评论 id：点某条评论的「回复」时记录，提交后写入该评论的 replies */
    replyTarget: ''
  },

  onLoad: function (options) {
    /* 分享卡可能带 id 或 fid，统一解码/去空格；cmt=1 表示从消息通知直达评论 */
    let id = (options && (options.id || options.fid)) || '';
    try {
      id = decodeURIComponent(id);
    } catch (e) {
      /* 已解码的 id 再解码会抛错，保留原值 */
    }
    id = String(id).trim();
    this._openCmt = !!(options && String(options.cmt) === '1');
    let statusBarHeight = 20;
    let navTop = 38;
    let navRight = 104;
    let navHeight = 44;
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarHeight = info.statusBarHeight || 20;
      const menu = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
      const winW = info.windowWidth || 375;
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
    this.setData({ id: id, statusBarHeight: statusBarHeight, navTop: navTop, navRight: navRight, navHeight: navHeight });
    this._justLoaded = true;
    if (id) this.load(id);
  },

  /** 从评论页/输入框返回时刷新详情，保证评论数与列表是服务端最新值（首次 onShow 跳过） */
  onShow: function () {
    if (this._justLoaded) { this._justLoaded = false; return; }
    if (this.data.id) this.load(this.data.id);
  },

  /** 自定义顶栏返回：无上一页时回首页 */
  onBack: function () {
    const pages = getCurrentPages();
    if (pages.length > 1) { wx.navigateBack(); return; }
    wx.reLaunch({ url: config.ROUTE.home || '/pages/home/home' });
  },

  /** 转发给好友：路径带动态 id，好友点开直达详情（首页各帖子统一走这里） */
  onShareAppMessage: function () {
    const f = this.data.item || {};
    const fid = this.data.id || (f && f.id) || '';
    if (fid) action.act('share', 'feed', fid);
    const title = String(f.content || '').trim();
    return {
      title: title ? (title.length > 30 ? title.slice(0, 30) + '…' : title) : '柚安觅 · 小区新鲜事',
      path: config.ROUTE.feedDetail + '?id=' + encodeURIComponent(fid)
    };
  },

  /** 分享到朋友圈：query 与好友分享保持同一参数，避免打开后取不到 id */
  load: function (id) {
    const self = this;
    services.feed.detail(id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '动态不存在或已删除');
        return;
      }
      const f = res.data;
      cloud.track('feed_view', { id: f.id });
      /* P7：浏览记录（本地 storage，history 页可回看） */
      services.history.add({ type: 'feed', id: f.id, title: f.content, cover_text: f.cat || '' });
      /* 身份角标只表达业主认证：owner_verified=1 才显示「已认证业主」，未认证不显示 */
      const ownerOk = f.owner_verified === 1 || f.owner_verified === true;
      const m = config.FEED_ICONS[f.cat] || { ic: '📝', bg: '#EAF6EF' };
      const me = services.user.current();
      const split = splitText(f.content);
      const media = mediaOf(f);
      const nick = String(f.nickName || '邻居');
      self.setData({
        item: f,
        icon: m,
        hasMedia: media.length > 0,
        media: media,
        title: split.title,
        paras: split.paras,
        posterCls: posterCls(split.title),
        nickShort: nick.slice(0, 1),
        likeText: util.fmtCount(f.like_count),
        commentText: util.fmtCount(f.comment_count),
        commentTotal: Number(f.comment_count) || 0,
        roleLabel: ownerOk ? '已认证业主' : '',
        roleCls: ownerOk ? 'tag-warn' : '',
        isSelf: !!(me && String(me.user_id) === String(f.user_id)),
        collected: !!f.favorited,
        favText: util.fmtCount(f.favorite_count || 0),
        dateText: util.formatDate(f.create_time).slice(5),
        comments: self.buildComments(f.comments || [], this.data.sort)
      });
      /* 图评自检（排查后可删）：打印每条评论的原始/视图 images，定位丢图环节 */
      (function probe() {
        const raw = (f.comments || []).map(function (c) {
          return { c: (c.content || '').slice(0, 6), img: c.images };
        });
        const view = self.data.comments.map(function (c) {
          return { c: (c.content || '').slice(0, 6), img: c.images };
        });
        console.log('[图评自检] 原始评论:', JSON.stringify(raw));
        console.log('[图评自检] 视图评论:', JSON.stringify(view));
      })();
      self._probeMedia(media);
      self._loadExtra(f);
      /* 从消息通知直达：详情加载完成后自动弹出评论输入框 */
      if (self._openCmt) {
        self._openCmt = false;
        self.openCmt();
      }
    }.bind(this));
  },

  /**
   * 多媒按「首项宽高比」统一展示：优先用发布时记录的宽高，缺失时读首图尺寸；
   * 图片一律 mode=aspectFit，视频 object-fit=contain，只留白不裁剪。
   */
  _probeMedia: function (list) {
    const self = this;
    const first = (list || [])[0];
    if (!first) return;
    const w = Number(first.w) || 0;
    const h = Number(first.h) || 0;
    if (w > 0 && h > 0) {
      this.setData({ mediaH: detailH(w, h) });
      return;
    }
    const src = first.type === 'video' ? (first.poster || '') : (first.url || '');
    if (!src) return;
    wx.getImageInfo({
      src: src,
      success: function (info) {
        if (!info || !info.width || !info.height) return;
        self.setData({ mediaH: detailH(info.width, info.height) });
      }
    });
  },

  /** 评论视图对象：相对时间 + 首字头像 + 点赞/展开本地态 */
  buildComments: function (list, sort, likedMap, expandMap) {
    likedMap = likedMap || this.data.likedMap || {};
    expandMap = expandMap || this.data.expandMap || {};
    const me = services.user.current();
    const rows = list.map(function (c) {
      const liked = !!likedMap[c.id];
      const base = Number(c.lk || c.like_count || 0);
      /* 回复兼容旧数据 [昵称, 内容] 与新对象 {id,user_id,nickName,content}，统一成可渲染结构 */
      const replies = (Array.isArray(c.replies) ? c.replies : []).map(function (r) {
        if (Array.isArray(r)) {
          return { id: '', nickName: r[0] || '邻居', content: r[1] || '', is_mine: false };
        }
        return {
          id: String((r && r.id) || ''),
          nickName: (r && r.nickName) || '邻居',
          content: (r && r.content) || '',
          is_mine: !!(me && r && r.user_id && String(me.user_id) === String(r.user_id))
        };
      });
      return Object.assign({}, c, {
        time_text: util.timeAgo(c.create_time),
        nickShort: String(c.nickName || '邻').slice(0, 1),
        images: (Array.isArray(c.images) ? c.images : []).filter(Boolean),
        replies: replies,
        like_count: base + (liked ? 1 : 0),
        liked: liked,
        expanded: !!expandMap[c.id],
        is_mine: !!(me && String(me.user_id) === String(c.user_id))
      });
    });
    if (sort === 'hot') {
      rows.sort(function (a, b) {
        const d = (Number(b.like_count) || 0) - (Number(a.like_count) || 0);
        return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
      });
    } else {
      rows.sort(function (a, b) { return (Number(b.create_time) || 0) - (Number(a.create_time) || 0); });
    }
    return rows;
  },

  /** 关注初始态与小区名：getUserHome 取 followed；listCommunities 反查 comms[0] */
  _loadExtra: function (f) {
    const self = this;
    services.user.getUserHome(f.user_id).then(function (res) {
      if (res && res.ok) self.setData({ followed: !!res.data.followed });
    });
    const cid = (f.comms && f.comms[0]) || '';
    if (cid) {
      services.user.listCommunities({ ids: [cid] }).then(function (res) {
        if (!res || !res.ok) return;
        const hit = ((res.data && res.data.list) || [])[0];
        const name = hit ? hit.name : '';
        const tags = [f.cat, name, '邻里日常'].filter(function (t, i, arr) {
          return t && arr.indexOf(t) === i;
        });
        self.setData({
          commName: name,
          tags: tags
        });
      });
    } else {
      const tags = [f.cat, '邻里日常'].filter(Boolean);
      this.setData({
        tags: tags
      });
    }
  },

  onSwiper: function (e) {
    this.setData({ current: e.detail.current || 0 });
  },

  onDot: function (e) {
    this.setData({ current: Number(e.currentTarget.dataset.i) || 0 });
  },

  goAuthor: function () {
    if (!this.data.item) return;
    wx.navigateTo({ url: config.ROUTE.userHome + '?id=' + this.data.item.user_id });
  },

  goCommentUser: function (e) {
    const uid = e.currentTarget.dataset.uid;
    if (uid) wx.navigateTo({ url: config.ROUTE.userHome + '?id=' + uid });
  },

  onFollow: function () {
    const self = this;
    const uid = this.data.item.user_id;
    services.user.toggleFollow(uid).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      self.setData({ followed: !!res.data.following });
      util.toast(res.data.following ? '已关注' : '已取消关注');
    });
  },

  onLike: function () {
    const self = this;
    if (this.data.liking) return;
    this.setData({ liking: true });
    services.feed.like(this.data.id).then(function (res) {
      self.setData({ liking: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      self.setData({
        'item.liked': res.data.liked,
        'item.like_count': res.data.like_count,
        likeText: util.fmtCount(res.data.like_count)
      });
    });
  },

  /* ---------------- 评论交互 ---------------- */

  openCmt: function () {
    this.setData({ cmtShow: true, cmtPlaceholder: '说点什么...', replyTarget: '', cmtNoImage: false });
  },

  closeCmt: function () {
    this.setData({ cmtShow: false });
  },

  onReply: function (e) {
    const name = e.currentTarget.dataset.name || '';
    const id = e.currentTarget.dataset.id || '';
    /* 回复暂不支持图片：弹层隐藏图片入口（noImage） */
    this.setData({ cmtShow: true, cmtPlaceholder: '回复 @' + name + '：', replyTarget: id, cmtNoImage: true });
  },

  /** 点击评论图放大预览 */
  onPreviewCmtImg: function (e) {
    const srcs = e.currentTarget.dataset.srcs || [];
    const cur = e.currentTarget.dataset.cur;
    if (!srcs.length) return;
    wx.previewImage({ urls: srcs, current: cur });
  },

  onSendCmt: function (e) {
    const self = this;
    const detail = (e && e.detail) || {};
    const text = String(detail.text || '').trim();
    const images = Array.isArray(detail.images) ? detail.images : [];
    console.log('[图评自检] 页面收到 send, 文字:', JSON.stringify(text), '图:', JSON.stringify(images));
    if (!text && !images.length) {
      util.toast('说点什么或配张图吧');
      return;
    }
    /* 回复是纯文字（弹层已禁图，这里再兜一道） */
    const replyTo = this.data.replyTarget || '';
    const imgs = replyTo ? [] : images;
    if (!text && !imgs.length) {
      util.toast('回复暂不支持图片，请输入文字');
      return;
    }
    if (this.data.sending) return;
    this.setData({ sending: true });
    services.feed.comment(this.data.id, text, replyTo, imgs).then(function (res) {
      self.setData({ sending: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '评论失败');
        return;
      }
      util.toast(replyTo ? '回复已发布' : '评论已发布', true);
      const expandMap = Object.assign({}, self.data.expandMap);
      if (replyTo) expandMap[replyTo] = true;
      self.setData({ cmtShow: false, replyTarget: '', expandMap: expandMap });
      self.load(self.data.id);
    }).catch(function () {
      self.setData({ sending: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 删除本人的评论（评论作者或动态作者；二次确认后从列表移除并同步评论数） */
  onDeleteCmt: function (e) {
    const self = this;
    const commentId = e.currentTarget.dataset.id;
    if (!commentId) return;
    util.confirm('删除后不可恢复，确定删除这条评论吗？', '删除评论').then(function (ok) {
      if (!ok) return;
      return services.feed.deleteComment(self.data.id, commentId).then(function (res) {
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '删除失败');
          return;
        }
        const f = self.data.item || {};
        const rest = (f.comments || []).filter(function (c) {
          return String(c.id) !== String(commentId);
        });
        const count = (res.data && typeof res.data.comment_count === 'number')
          ? res.data.comment_count
          : Math.max(0, (Number(f.comment_count) || 0) - 1);
        self.setData({
          item: Object.assign({}, f, { comments: rest, comment_count: count }),
          comments: self.buildComments(rest, self.data.sort),
          commentTotal: count,
          commentText: util.fmtCount(count)
        });
        util.toast('已删除');
      });
    }).catch(function () {});
  },

  /** 删除本人回复（回复作者或动态作者；二次确认后移除并同步评论数） */
  onDeleteReply: function (e) {
    const self = this;
    const commentId = e.currentTarget.dataset.cid;
    const replyId = e.currentTarget.dataset.rid;
    if (!commentId || !replyId) return;
    util.confirm('删除后不可恢复，确定删除这条回复吗？', '删除回复').then(function (ok) {
      if (!ok) return;
      return services.feed.deleteReply(self.data.id, commentId, replyId).then(function (res) {
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '删除失败');
          return;
        }
        util.toast('已删除');
        self.load(self.data.id);
      });
    }).catch(function () {});
  },

  onLikeComment: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const likedMap = Object.assign({}, this.data.likedMap);
    likedMap[id] = !likedMap[id];
    this.setData({
      likedMap: likedMap,
      comments: this.buildComments((this.data.item && this.data.item.comments) || [], this.data.sort, likedMap, this.data.expandMap)
    });
  },

  onExpand: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const expandMap = Object.assign({}, this.data.expandMap);
    expandMap[id] = !expandMap[id];
    this.setData({
      expandMap: expandMap,
      comments: this.buildComments((this.data.item && this.data.item.comments) || [], this.data.sort, this.data.likedMap, expandMap)
    });
  },

  onSort: function () {
    const sort = this.data.sort === 'hot' ? 'latest' : 'hot';
    this.setData({
      sort: sort,
      sortLabel: sort === 'hot' ? '最热' : '最新',
      comments: this.buildComments((this.data.item && this.data.item.comments) || [], sort)
    });
  },

  onCollect: function () {
    const self = this;
    if (!this.data.id) return;
    services.feed.favorite(this.data.id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      const d = res.data || {};
      self.setData({
        collected: !!d.favorited,
        favText: util.fmtCount(d.favorite_count || 0),
        'item.favorited': !!d.favorited,
        'item.favorite_count': d.favorite_count || 0
      });
      util.toast(d.favorited ? '已收藏' : '已取消收藏');
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  onTag: function (e) {
    util.toast('话题 #' + (e.currentTarget.dataset.tag || '') );
  },

  onSearch: function () {
    const cat = (this.data.item && this.data.item.cat) || '';
    util.toast('正在搜索 · ' + cat + ' 邻里推荐');
  },

  onAllComments: function () {
    util.toast('已加载全部评论');
  },

  /** 点图看大图：当前页 + 全部图片 */
  onPreview: function (e) {
    const item = this.data.item || {};
    const urls = item.images || [];
    if (!urls.length) return;
    wx.previewImage({ current: e.currentTarget.dataset.src, urls: urls });
  },

  /** ⋯ 更多：仅本人可见（举报功能已下线），半屏菜单只留删除 */
  onMore: function () {
    if (!this.data.isSelf) return;
    this.setData({
      sheetShow: true,
      sheetMode: 'menu',
      sheetTitle: '更多操作',
      sheetItems: [{ key: 'delete', label: '删除该动态', danger: true }]
    });
  },

  onSheetClose: function () {
    this.setData({ sheetShow: false });
  },

  onSheetSelect: function (e) {
    const key = e.detail.key;
    this.setData({ sheetShow: false });
    if (key === 'delete') {
      this.setData({
        sheetShow: true,
        sheetMode: 'confirm',
        sheetTitle: '删除动态',
        sheetDesc: '删除后评论和点赞将一并清除，无法恢复。确定删除这条动态吗？'
      });
    }
  },

  /**
   * 删除自己的动态（feed.remove：服务端强制作者本人校验，连带删除评论）。
   * 二次确认后删除 → 提示 → 返回上一页（首页 onShow 会强制重拉动态列表）。
   */
  onDeleteConfirm: function () {
    const self = this;
    if (!this.data.isSelf || !this.data.id) return;
    this.setData({ sheetShow: false });
    services.feed.remove(this.data.id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '删除失败');
        return;
      }
      util.toast('已删除', true);
      setTimeout(function () { wx.navigateBack(); }, 600);
    });
  }
});
