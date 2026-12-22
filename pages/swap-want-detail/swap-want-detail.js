/**
 * 求物帖详情页
 * 职责：与闲置详情同构，展示求物需求（求置换 / 求购）、发布者信用与收到的回应摘要。
 * 规则：数据只走 services.want 门面，先判 res.ok 再取 data；无图一律 CSS 蓝调渐变占位；
 *      有效状态为 valid（而非闲置的 open），主按钮文案「我要回应」；
 *      本人可见「编辑 / 下架 / 暂停接受申请」，破坏性操作前二次确认。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const cloud = require('../../core/cloud');
const action = require('../../utils/action');
const dict = require('../../core/dict');

/** 申请状态 → 标签样式（mock 只下发 status_text，标签色由页面映射） */
const APPLY_TAG = {
  pending: 'tag-warn',
  agreed: 'tag-info',
  done: 'tag-primary',
  rejected: 'tag',
  canceled: 'tag'
};

/** 模块信用等级 → 标签样式 */
const CREDIT_TAG = {
  good: 'tag-primary',
  violation: 'tag-warn',
  limited: 'tag-danger'
};

/** 详情页最多展示的回应摘要条数，其余走「查看全部」 */
const APPLY_PREVIEW = 3;

/** 评论弹层面板表情（原型 CMT_EMOJIS L1347） */
const CMT_EMOJIS = [
  '😀', '😂', '🥰', '😍', '😜', '🤔', '😅', '😢', '😎', '🙄',
  '😭', '👍', '👏', '💪', '🎉', '❤️', '🔥', '✨', '🌈', '🍊',
  '🏠', '👋', '🙏', '💡', '🤝'
];

/** 服务端评论 → 页面渲染结构（保留原字段，补 is_mine 供本人删除按钮；回复统一成可渲染结构） */
function toCommentItem(c, meId) {
  const item = c || {};
  const nick = item.nickName || '邻居';
  const replies = (Array.isArray(item.replies) ? item.replies : []).map(function (r) {
    if (Array.isArray(r)) {
      return { id: '', nickName: r[0] || '邻居', content: r[1] || '', is_mine: false };
    }
    return {
      id: String((r && r.id) || ''),
      user_id: (r && r.user_id) || '',
      nickName: (r && r.nickName) || '邻居',
      content: (r && r.content) || '',
      is_mine: !!(meId && r && r.user_id && String(meId) === String(r.user_id))
    };
  });
  return {
    id: item.id,
    user_id: item.user_id,
    nickName: nick,
    avatarText: String(nick).substr(0, 1),
    text: item.content || '',
    image: item.image || '',
    timeText: util.timeAgo(item.create_time),
    create_time: item.create_time,
    is_mine: !!(meId && String(item.user_id) === String(meId)),
    replies: replies,
    expanded: false
  };
}

Page({
  data: {
    config: config,
    loaded: false,
    post: null,
    /* 自定义顶栏 */
    statusBarHeight: 20,
    /* 顶栏内容顶部与微信胶囊对齐 */
    navTop: 38,
    /* 预留微信胶囊宽度，收藏/分享/管理不被遮挡 */
    navRight: 104,
    navHeight: 44,
    isAdmin: false,

    isFav: false,
    isOwner: false,
    canApply: false,
    disabledText: '',
    showRepublish: false,

    showApplySheet: false,

    avatarText: '',
    phoneMask: '',
    creditText: '',
    creditTag: 'tag',
    ownerVerified: false,
    creditCount: 0,

    faceToFace: '',
    applies: [],
    applyCount: 0,
    /** 帖子所属小区（发布者发布时落档的 community_id 反查），不是浏览者自己的小区 */
    commName: '',

    /* 原型信息卡字段 */
    offerText: '面议',
    doneStatusText: '有效 · 接收申请中',
    isDone: false,
    categoryText: '',
    dRows: [],

    /* 评论 / 分享 / 更多弹层 */
    sheet: '',
    comments: [],
    commentText: '',
    commentFocus: false,
    emojiOpen: false,
    cmtPhoto: '',
    /* 键盘高度：textarea 关闭 adjust-position 后手动抬高弹层，避免背景上浮、输入框只露一半 */
    kbH: 0,
    /* 回复目标：点某条评论的「回复」时记录，提交时挂到该评论下 */
    replyTo: '',
    replyName: '',
    cmtPlaceholder: '说点什么...',
    emojis: CMT_EMOJIS,
    reportReasons: []
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function (options) {
    /* 朋友圈单页模式（scene 1154）：云接口被微信禁用，转静态预览引导（load/onBack 内拦截） */
    try { this._sp = wx.getLaunchOptionsSync().scene === 1154; } catch (e) { this._sp = false; }
    if (this._sp) this.setData({ spMode: true });
    this._id = (options && options.id) || '';
    /* 从消息通知直达评论区：详情加载完成后自动弹出评论框 */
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
    this.setData({
      statusBarHeight: statusBarHeight,
      navTop: navTop,
      navRight: navRight,
      navHeight: navHeight,
      isAdmin: !!services.user.isAdmin(),
      faceToFace: services.config.texts().faceToFace
    });
    if (!this._id) this.setData({ loaded: true, post: null });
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

  /** 管理员：进入审核队列 */
  goAudit: function () {
    wx.navigateTo({ url: config.ROUTE.audit });
  },

  onShow: function () {
    // 从编辑页 / 回应页返回时需要看到最新状态
    this.load();
  },

  onShareAppMessage: function () {
    const post = this.data.post || {};
    action.act('share', 'want', this._id); // 行为流记转发（柚币奖励以好友实际打开为准）
    return {
      title: post.title || '邻里二手置换 · 闲置求物当面换',
      path: config.ROUTE.wantDetail + '?id=' + this._id
    };
  },

  /** 分享到朋友圈：query 与好友分享保持同一参数，避免打开后取不到 id */
  /* ---------------- 数据 ---------------- */

  /** 主数据：求物详情 + 收藏态 + 发布者 + 回应摘要 */
  load: function () {
    const self = this;
    if (this._sp) return Promise.resolve(); // 单页模式：云接口不可用，不请求不弹错
    if (!this._id) return Promise.resolve();

    return services.want.detail(this._id).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ loaded: true, post: null });
        if (res && res.msg) util.toast(res.msg);
        return;
      }

      const post = res.data || {};
      post.images = post.images || [];

      // services.user.current() 为同步返回，优先使用帖子上的 is_owner 派生字段
      const me = services.user.current();
      const isOwner = post.is_owner === undefined
        ? !!(me && String(me.user_id) === String(post.user_id))
        : !!post.is_owner;

      const done = post.status === config.WANT_STATUS.DONE;
      const isExchange = post.want_type === 'exchange';
      const priceTip = post.max_price ? '￥' + post.max_price + ' 预算' : '面议';
      const categoryText = post.category ? dict.catToSwap(post.category) : '其他';
      const rows = [
        { k: '求物类型', v: post.want_type_text || (isExchange ? '求置换' : '求购') },
        { k: '分类', v: categoryText },
        { k: '曝光半径', v: (post.expose_radius || 3) + 'km' }
      ];
      if (post.distance_text) rows.push({ k: '距离', v: post.distance_text });
      rows.push({ k: '浏览', v: (post.view_count || 0) + ' 次' });
      rows.push({ k: '回应', v: (post.apply_count || 0) + ' 条' });
      rows.push({ k: '发布时间', v: post.time_text || '—' });

      /* 评论随详情一起下发，映射成页面渲染结构（新→旧；is_mine 决定是否显示删除） */
      const commentRows = (post.comments || []).slice().sort(function (a, b) {
        return (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
      }).map(function (c) {
        return toCommentItem(c, me && me.user_id);
      });
      /* 刚回复过的父评论自动展开，让用户立刻看到自己的回复 */
      if (self._expandId) {
        commentRows.forEach(function (c) {
          if (String(c.id) === String(self._expandId)) c.expanded = true;
        });
        self._expandId = '';
      }

      self.setData({
        loaded: true,
        post: post,
        isOwner: isOwner,
        comments: commentRows,
        canApply: !isOwner && post.status === config.WANT_STATUS.VALID && !post.pause_flag,
        showRepublish: post.status === config.WANT_STATUS.OFFLINE || post.status === config.WANT_STATUS.DONE,
        disabledText: post.pause_flag ? '已暂停接受回应'
          : (post.status === config.WANT_STATUS.NEGOTIATING ? '已被拍下' : (post.status_text || '已结束')),
        avatarText: String(post.nickName || '邻').substr(0, 1),
        isDone: done,
        offerText: isExchange ? (post.offer_desc || '面议') : priceTip,
        doneStatusText: (post.status_text || (done ? '已完成' : '有效')) + (done ? '' : ' · 接收申请中'),
        categoryText: categoryText,
        dRows: rows
      });

      self.loadFav();
      self.loadPublisher(post.user_id);
      self.loadComm(post.community_id);
      if (isOwner) self.loadApplies();
      else self.setData({ applies: [], applyCount: 0 });

      cloud.track('want_view', { id: self._id });
      /* P7：浏览记录（本地 storage，history 页可回看） */
      services.history.add({ type: 'want', id: post.id, title: post.title, cover_text: post.want_type_text || '' });

      if (self._openCmt) {
        self._openCmt = false;
        self.openComment();
      }
    }).catch(function () {
      self.setData({ loaded: true, post: null });
    });
  },

  /** 收藏状态 */
  loadFav: function () {
    const self = this;
    return services.favorite.isFavorited('want', this._id).then(function (res) {
      if (!res || !res.ok) return;
      self.setData({ isFav: !!res.data });
    }).catch(function () {});
  },

  /** 帖子所属小区：按帖子落档的 community_id 反查名称 */
  loadComm: function (communityId) {
    const self = this;
    const cid = String(communityId || '');
    if (!cid) { this.setData({ commName: '' }); return Promise.resolve(); }
    return services.user.commNames(cid).then(function (map) {
      self.setData({ commName: map[cid] || '' });
    }).catch(function () {});
  },

  /** 发布者：脱敏手机号 + 模块信用（手机号一律展示掩码，绝不渲染原始号码） */
  loadPublisher: function (userId) {
    const self = this;
    if (!userId) return Promise.resolve();

    return Promise.all([
      services.user.getById(userId),
      services.user.credit(userId)
    ]).then(function (arr) {
      const u = (arr[0] && arr[0].ok && arr[0].data) || {};
      const c = (arr[1] && arr[1].ok && arr[1].data) || {};
      const credit = c.credit || '';
      /* 业主认证与信用标签相互独立：只认 owner_verified，历史数据按 owner_status=2 兜底 */
      const ownerOk = u.owner_verified === 1 || u.owner_verified === true ||
        Number(u.owner_status) === 2;
      self.setData({
        phoneMask: u.phone_mask || util.maskPhone(u.phone || ''),
        // mock 与 cloud 都给驼峰 creditText；下划线写法与本地文案表只是异常数据兜底，
        // 避免信用等级处显示空白
        creditText: c.creditText || c.credit_text || config.CREDIT_TEXT[credit] || '',
        creditTag: CREDIT_TAG[credit] || 'tag',
        creditCount: c.count || 0,
        ownerVerified: ownerOk
      });
    }).catch(function () {});
  },

  /** 本人可见：最近收到的回应摘要（listByPost 返回数组，无分页字段） */
  loadApplies: function () {
    const self = this;
    return services.apply.listByPost(this._id).then(function (res) {
      if (!res || !res.ok) return;
      const rows = Array.isArray(res.data) ? res.data : ((res.data && res.data.list) || []);
      self.setData({
        applyCount: rows.length,
        applies: rows.slice(0, APPLY_PREVIEW).map(function (a) {
          return Object.assign({}, a, { status_tag: APPLY_TAG[a.status] || 'tag' });
        })
      });
    }).catch(function () {});
  },

  /* ---------------- 交互 ---------------- */

  onPreview: function (e) {
    const urls = (this.data.post && this.data.post.images) || [];
    if (!urls.length) return;
    const index = Number(e.currentTarget.dataset.index || 0);
    wx.previewImage({ current: urls[index], urls: urls });
  },

  onToggleFav: function () {
    const self = this;
    util.loading('处理中');
    services.favorite.toggle('want', this._id).then(function (res) {
      util.hideLoading();
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      self.setData({ isFav: !!(res.data && res.data.favorited) });
      util.toast(res.msg || '操作成功');
      self.load();
    }).catch(function () { util.hideLoading(); });
  },

  /** 我有TA要的：P4 起走半屏面板（原 swap-apply 整页保留给管理路径） */
  onApply: function () {
    this.setData({ showApplySheet: true });
  },

  onApplySheetClose: function () {
    this.setData({ showApplySheet: false });
  },

  onApplySheetSuccess: function () {
    this.setData({ showApplySheet: false });
    this.load();
  },

  /** 卖家卡：进入 TA 的主页 */
  goUserHome: function () {
    const post = this.data.post || {};
    if (!post.user_id) return;
    wx.navigateTo({ url: config.ROUTE.userHome + '?user_id=' + post.user_id });
  },

  /**
   * 私聊：P6 起 convs 落地，ensureConv 幂等建置换会话，拿 session_id 直达聊天页
   */
  onChat: function () {
    const post = this.data.post || {};
    if (!post.user_id) return;
    services.chat.ensureConv('swap', post.user_id, this._id).then(function (res) {
      if (!res || !res.ok || !res.data || !res.data.session_id) {
        util.toast((res && res.msg) || '暂时无法发起会话');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + res.data.session_id });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  onEdit: function () {
    wx.navigateTo({ url: config.ROUTE.publishSwap + '?tab=want&id=' + this._id });
  },

  onOffline: function () {
    const self = this;
    util.confirm('下架后邻居将看不到这条求物需求，可稍后重新上架', '确认下架').then(function (ok) {
      if (!ok) return;
      util.loading('处理中');
      return services.want.offline(self._id).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '已下架');
        self.load();
      });
    }).catch(function () { util.hideLoading(); });
  },

  onRepublish: function () {
    const self = this;
    util.confirm('重新上架后需求将重新对外曝光并接受回应', '重新上架').then(function (ok) {
      if (!ok) return;
      util.loading('处理中');
      return services.want.republish(self._id).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '已重新上架');
        self.load();
      });
    }).catch(function () { util.hideLoading(); });
  },

  onTogglePause: function () {
    const self = this;
    const post = this.data.post || {};
    const next = !post.pause_flag;
    const content = next
      ? '暂停后需求不再接受新的回应'
      : '恢复后需求重新接受邻居的回应';
    util.confirm(content, next ? '暂停接受回应' : '恢复接受回应').then(function (ok) {
      if (!ok) return;
      util.loading('处理中');
      return services.want.setPause(self._id, next).then(function (res) {
        util.hideLoading();
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '操作成功');
        self.load();
      });
    }).catch(function () { util.hideLoading(); });
  },

  /* ---------------- 评论 / 分享 / 更多弹层 ---------------- */

  openComment: function () {
    this.setData({
      sheet: 'comment',
      commentFocus: true,
      replyTo: '',
      replyName: '',
      cmtPlaceholder: '说点什么...'
    });
  },

  /** 点某条评论的「回复」：记录目标评论，弹层标题/占位提示切换为回复对象 */
  onReply: function (e) {
    const id = e.currentTarget.dataset.id;
    const name = e.currentTarget.dataset.name || '邻居';
    if (!id) return;
    this.setData({
      sheet: 'comment',
      commentFocus: true,
      replyTo: String(id),
      replyName: String(name),
      cmtPlaceholder: '回复 ' + name + '：'
    });
  },

  /** 展开 / 收起某条评论下的回复 */
  onExpand: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    const comments = this.data.comments.map(function (c) {
      if (String(c.id) !== id) return c;
      return Object.assign({}, c, { expanded: !c.expanded });
    });
    this.setData({ comments: comments });
  },

  /** 键盘高度变化：手动抬高弹层（textarea 已关闭 adjust-position） */
  onKbHeight: function (e) {
    const h = (e && e.detail && e.detail.height) || 0;
    this.setData({ kbH: h });
  },

  closeSheet: function () {
    this.setData({
      sheet: '',
      commentFocus: false,
      emojiOpen: false,
      kbH: 0,
      replyTo: '',
      replyName: '',
      cmtPlaceholder: '说点什么...'
    });
  },

  onCommentInput: function (e) {
    this.setData({ commentText: e.detail.value });
  },

  toggleEmoji: function () {
    this.setData({ emojiOpen: !this.data.emojiOpen });
  },

  insertEmoji: function (e) {
    const emoji = e.currentTarget.dataset.e || '';
    this.setData({ commentText: (this.data.commentText || '') + emoji });
  },

  /** 图片按钮：选择 1 张本地图片（不引用外链资源） */
  chooseImage: function () {
    const self = this;
    if (wx.chooseMedia) {
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        success: function (res) {
          const f = (res.tempFiles && res.tempFiles[0]) || {};
          if (f.tempFilePath) self.setData({ cmtPhoto: f.tempFilePath });
        }
      });
      return;
    }
    wx.chooseImage({
      count: 1,
      success: function (res) {
        const p = (res.tempFilePaths && res.tempFilePaths[0]) || '';
        if (p) self.setData({ cmtPhoto: p });
      }
    });
  },

  removePhoto: function () {
    this.setData({ cmtPhoto: '' });
  },

  /** 评论落库（services.post.comment → goods.comment / want.comment） */
  sendComment: function () {
    const self = this;
    const text = String(this.data.commentText || '').trim();
    if (!text) { util.toast('说点什么再发送吧～'); return; }
    if (this._sending) return;
    this._sending = true;
    const photo = this.data.cmtPhoto || '';
    const replyTo = this.data.replyTo || '';

    services.post.comment({
      post_type: 'want',
      post_id: this._id,
      content: text,
      reply_to: replyTo
    }).then(function (res) {
      self._sending = false;
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '评论失败');
        return;
      }
      /* 回复提交后重新拉取详情：父评论的 replies 由服务端落库，直接 load 保证层级正确 */
      if (replyTo) {
        self.setData({
          commentText: '',
          cmtPhoto: '',
          emojiOpen: false,
          commentFocus: false,
          sheet: '',
          kbH: 0,
          replyTo: '',
          replyName: '',
          cmtPlaceholder: '说点什么...'
        });
        util.toast('回复已发布');
        self._expandId = replyTo;
        self.load();
        return;
      }
      const me = services.user.current();
      const item = toCommentItem(res.data, me && me.user_id);
      item.image = photo;
      self.setData({
        comments: [item].concat(self.data.comments),
        commentText: '',
        cmtPhoto: '',
        emojiOpen: false,
        commentFocus: false,
        sheet: '',
        kbH: 0
      });
      util.toast('评论已发布');
    }).catch(function () {
      self._sending = false;
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 删除本人的评论（二次确认后调用服务端，成功再从列表移除） */
  onDeleteComment: function (e) {
    const self = this;
    const commentId = e.currentTarget.dataset.id;
    if (!commentId) return;
    util.confirm('删除后不可恢复，确定删除这条评论吗？', '删除评论').then(function (ok) {
      if (!ok) return;
      return services.post.deleteComment({
        post_type: 'want',
        post_id: self._id,
        comment_id: commentId
      }).then(function (res) {
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '删除失败');
          return;
        }
        self.setData({
          comments: self.data.comments.filter(function (c) {
            return String(c.id) !== String(commentId);
          })
        });
        util.toast('已删除');
      });
    }).catch(function () {});
  },

  /** 删除本人的回复（二次确认；服务端从父评论 replies 移除） */
  onDeleteReply: function (e) {
    const self = this;
    const cid = e.currentTarget.dataset.cid;
    const rid = e.currentTarget.dataset.rid;
    if (!cid || !rid) return;
    util.confirm('删除后不可恢复，确定删除这条回复吗？', '删除回复').then(function (ok) {
      if (!ok) return;
      return services.post.deleteReply({
        post_type: 'want',
        post_id: self._id,
        comment_id: cid,
        reply_id: rid
      }).then(function (res) {
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '删除失败');
          return;
        }
        util.toast('已删除');
        self.load();
      });
    }).catch(function () {});
  },

  openShare: function () {
    this.setData({ sheet: 'share' });
  },

  openMore: function () {
    this.setData({ sheet: 'more' });
  },

  onTimelineShare: function () {
    this.closeSheet();
    util.toast('请点击右上角 · 分享到朋友圈');
  },

  onCopyLink: function () {
    this.closeSheet();
    wx.setClipboardData({ data: config.ROUTE.wantDetail + '?id=' + this._id });
  },

  onNotInterested: function () {
    this.closeSheet();
    util.toast('将减少类似内容推荐');
  },

  /* ---------------- 跳转 ---------------- */

  goEvaluateList: function () {
    const post = this.data.post || {};
    if (!post.user_id) return;
    wx.navigateTo({ url: config.ROUTE.evaluateList + '?user_id=' + post.user_id });
  },

  goApplyManage: function () {
    wx.navigateTo({ url: config.ROUTE.applyManage + '?id=' + this._id });
  },

  goIndex: function () {
    wx.reLaunch({ url: config.ROUTE.index });
  }
});
