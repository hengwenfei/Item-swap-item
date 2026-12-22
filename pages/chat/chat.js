/**
 * 协商聊天页
 * 职责：围绕一笔申请展示双方私聊记录，承载「约定面交 -> 确认成交」的协商闭环。
 * 关键规则：
 *  1. 会话由申请派生，支持 session_id 直达，也支持 apply_id 兜底建会话。
 *  2. 消息已由服务层完成脱敏与拦截处理，本页只负责渲染，不还原任何被拦截原文。
 *  3. 命中风控时服务层已弹出提示，本页额外清空输入并展示内联红色提示条。
 *  4. 头像与帖子封面全部用 CSS 绘制，不依赖任何图片资源。
 *  5. 申请状态为已同意时，顶部出现「确认成交」入口，与成交记录页共用同一套确认流程。
 *  6. P6：支持图片消息（type=image，选图即压缩、按运行模式上传）与 msg_send 埋点。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const cloud = require('../../core/cloud');
const upload = require('../../core/upload');

/* 服务层错误码常量（页面内自行声明，不引入其它模块） */
const CODE = { RISK_BLOCKED: 3001 };

/* 申请状态对应的标签配色 */
const APPLY_TAG = {
  pending: 'tag-warn',
  agreed: 'tag-info',
  done: 'tag-primary',
  rejected: 'tag',
  canceled: 'tag'
};

/* 与服务层保持一致的拦截占位文案 */
const BLOCKED_TEXT = '[该消息涉嫌违规引流，已被安全拦截]';
const RISK_TIP_MS = 3000;
const SCROLL_DELAY = 60;
/* 上拉加载历史的每页条数 */
const PAGE_SIZE = config.REALTIME.HISTORY_PAGE_SIZE || 20;
/* 距底部小于该像素值即视为「贴底」，贴底时新消息才自动滚动 */
const BOTTOM_GAP = 40;

/** 取一批消息里最大的 create_time，作为下次增量拉取的游标 */
function maxTime(list, base) {
  let max = base || 0;
  (list || []).forEach(function (m) {
    const t = Number(m && m.create_time) || 0;
    if (t > max) max = t;
  });
  return max;
}

/** 申请行 -> 视图模型（数据层返回的是原始行，状态文案需本地补齐） */
function decorateApply(a) {
  const o = Object.assign({}, a || {});
  o.title = o.post_title || '关联帖子已删除';
  o.cover_text = String(o.title).substr(0, 1);
  o.status_text = config.APPLY_STATUS_TEXT[o.status] || o.status || '';
  o.status_tag = APPLY_TAG[o.status] || 'tag';
  return o;
}

/** 消息行 -> 视图模型（is_self / is_system / time_text 已由服务层写入） */
function decorateMsg(m, peerName) {
  const o = Object.assign({}, m || {});
  o.content = o.content || '';
  o.time_text = o.time_text || '';
  o.is_system = !!o.is_system || o.type === 'system';
  o.is_image = o.type === 'image';
  o.is_self = !!o.is_self;
  o.hidden = o.hidden === true;
  o.blocked = !!o.blocked;
  o.blocked_text = BLOCKED_TEXT;
  o.avatar_text = o.is_self ? '' : String(peerName || '邻').substr(0, 1);
  return o;
}

Page({
  data: {
    sessionId: '',
    applyId: '',
    myId: '',
    peerId: '',
    peerName: '邻居',
    peerAvatar: '邻',
    apply: null,
    postMeta: null,
    safetyTip: '',
    messages: [],
    intoView: '',
    hasMore: true,
    loadingHistory: false,
    refreshing: false,
    draft: '',
    draftMax: 100,
    sending: false,
    riskTip: '',
    canConfirm: false,
    loaded: false,
    paramMissing: false
  },

  onLoad: function (options) {
    const o = options || {};
    const me = services.user.current();
    this.setData({
      myId: me ? me.user_id : '',
      draftMax: config.LIMITS.MESSAGE_MAX || 100,
      safetyTip: config.TEXTS.chatSafety
    });

    if (o.session_id) {
      /* 系统通知会话不是聊天：跳到通知列表页（小助手只做通知中心，不提供输入框） */
      if (String(o.session_id).indexOf('CV_sys_') === 0) {
        wx.redirectTo({ url: config.ROUTE.notice });
        return;
      }
      this.setData({ sessionId: o.session_id });
      this.load(o.session_id);
      return;
    }
    if (o.apply_id) {
      const self = this;
      this.setData({ applyId: o.apply_id });
      services.chat.ensureSession(o.apply_id).then(function (res) {
        const sid = (res && res.ok && res.data) ? res.data.session_id : '';
        if (!sid) {
          self.setData({ loaded: true, paramMissing: true });
          util.toast((res && res.msg) || '暂时无法建立会话');
          return;
        }
        self.setData({ sessionId: sid });
        self.load(sid);
      }).catch(function () {
        self.setData({ loaded: true, paramMissing: true });
        util.toast('网络异常，请稍后重试');
      });
      return;
    }
    this.setData({ loaded: true, paramMissing: true });
  },

  onReady: function () {
    /* 取一次消息流视口高度，用于判断是否贴底（贴底才自动滚到最新消息） */
    const self = this;
    wx.createSelectorQuery().select('.ct-scroll').boundingClientRect(function (rect) {
      self._viewHeight = (rect && rect.height) || 0;
    }).exec();
  },

  onShow: function () {
    this._hidden = false;
    const self = this;
    const sid = this.data.sessionId;
    if (!sid) { this._shown = true; return; }
    services.push.setActiveSession(sid);
    if (this._shown) {
      /* 回到前台先补拉一次，覆盖页面隐藏期间可能漏掉的消息；
         同时重取会话元信息，让置顶卡按钮随交易状态流转（拍下 → 已拍下 → 已完成） */
      services.chat.session(sid).then(function (res) {
        if (res && res.ok && res.data) self.applyMeta(res.data);
      }).catch(function () { });
      this.pullIncrement();
    } else {
      services.chat.markRead(sid).catch(function () { });
    }
    this.syncPolling();
    this._shown = true;
  },

  onHide: function () {
    this._hidden = true;
    services.push.setActiveSession('');
    this.stopPolling();
  },

  onUnload: function () {
    this._hidden = true;
    this.stopPolling();
    if (this._offMsg) { this._offMsg(); this._offMsg = null; }
    if (this._offState) { this._offState(); this._offState = null; }
    services.push.setActiveSession('');
    if (this._scrollTimer) { clearTimeout(this._scrollTimer); this._scrollTimer = null; }
    if (this._riskTimer) { clearTimeout(this._riskTimer); this._riskTimer = null; }
  },

  /** 拉取会话元信息 + 首屏消息，并挂上实时通道 */
  load: function (sid) {
    const self = this;
    this.startRealtime(sid);
    return services.chat.session(sid).then(function (res) {
      if (!res || !res.ok || !res.data) {
        self.setData({ loaded: true, paramMissing: true });
        util.toast((res && res.msg) || '会话不存在');
        return null;
      }
      self.applyMeta(res.data);
      return self.fetchPage(sid, 1);
    }).catch(function () {
      self.setData({ loaded: true, paramMissing: true });
      util.toast('网络异常，请稍后重试');
      return null;
    });
  },

  /** 会话元信息：对方资料、关联申请、安全提示（不含消息列表） */
  applyMeta: function (d) {
    const peer = d.peer || {};
    const peerName = peer.nickName || '邻居';
    let apply = d.apply ? decorateApply(d.apply) : null;
    /* 聊一聊置顶商品卡：卖/租/送 + 价格（对齐原型 chatItem） */
    const post = d.post || null;
    let postMeta = null;
    if (post && post.post_type === 'goods') {
      const t = post.type;
      const mode = post.type_text || (t === 'sale' ? '卖' : t === 'rent' ? '租' : t === 'give' ? '送' : '置换');
      const price = t === 'give' ? '免费送出' : (post.price ? '￥' + post.price : '面议');
      postMeta = { mode: mode, price: price, type: t || '' };
      /* 「聊一聊」是纯聊天会话（无 apply），用 post 构造置顶卡，仅展示商品信息 */
      if (!apply) {
        apply = {
          id: '', title: post.title, cover_text: String(post.title || '邻').substr(0, 1),
          cover_image: post.cover_image || '',
          post_id: post.id, post_type: 'goods', status: '', status_text: '', status_tag: '', chat_only: true
        };
      }
    }
    this.setData({
      peerId: peer.user_id || '',
      peerName: peerName,
      peerAvatar: String(peerName).substr(0, 1),
      apply: apply,
      postMeta: postMeta,
      applyId: apply ? apply.id : this.data.applyId,
      safetyTip: d.safety_tip || config.TEXTS.chatSafety,
      /* V92：已交付后仅买家（申请人）在聊天里看到收货入口；卖家交付后等待即可 */
      canConfirm: (function () {
        if (!apply || apply.status !== 'agreed') return false;
        const me = services.user.current();
        if (!me || !apply.from_user_id) return true;   /* 老数据缺字段时保持原入口 */
        return String(apply.from_user_id) === String(me.user_id);
      })()
    });
    wx.setNavigationBarTitle({ title: peerName || '协商' });
  },

  /** 取指定页消息：page=1 是最新一页，更早的消息由 onLoadHistory 往前追 */
  fetchPage: function (sid, page) {
    const self = this;
    return services.chat.messages(sid, { page: page, pageSize: PAGE_SIZE }).then(function (res) {
      if (!res || !res.ok || !res.data) {
        self.setData({ loaded: true });
        return;
      }
      const d = res.data;
      const rows = self.toRows(d.list);
      self._page = page;
      self._since = maxTime(d.list, 0);
      self._atBottom = true;
      self.setData({
        messages: rows,
        hasMore: !!d.hasMore,
        loadingHistory: false,
        loaded: true,
        paramMissing: false
      });
      self.scrollToEnd(rows);
      services.chat.markRead(sid).catch(function () {
        /* 未读清除失败不影响聊天，静默处理 */
      });
    });
  },

  /** 数据行 -> 视图模型；被拦截的消息对对方完全隐藏，直接从渲染列表剔除 */
  toRows: function (list) {
    const peerName = this.data.peerName;
    return (list || [])
      .map(function (m) { return decorateMsg(m, peerName); })
      .filter(function (m) { return !m.hidden; });
  },

  /**
   * 追加新消息：长连接推送帧与增量轮询共用同一条路径
   * 按 id 去重，避免自己刚发出的乐观消息与推送/轮询结果重复
   */
  appendMessages: function (list) {
    const raw = list || [];
    if (!raw.length) return false;
    this._since = maxTime(raw, this._since);

    const incoming = this.toRows(raw);
    const known = {};
    this.data.messages.forEach(function (m) { known[m.id] = true; });
    const fresh = incoming.filter(function (m) { return !known[m.id]; });
    if (!fresh.length) return false;

    const rows = this.data.messages.concat(fresh);
    this.setData({ messages: rows });
    /* 只有原本贴底、或新增的全是自己发的消息时才自动滚底，避免打断翻看历史 */
    const allSelf = fresh.every(function (m) { return m.is_self; });
    if (this._atBottom || allSelf) this.scrollToEnd(rows);
    services.chat.markRead(this.data.sessionId).catch(function () { });
    return true;
  },

  /** 增量拉取：实时通道的兜底，靠 since 游标只取新消息 */
  pullIncrement: function () {
    const sid = this.data.sessionId;
    if (!sid || this._pulling) return Promise.resolve(false);
    /* 游标缺失时回退到已渲染消息的最大时间；空会话则直接取最新一页（首条对端消息靠它进列表） */
    const since = this._since || maxTime(this.data.messages, 0);
    const self = this;
    this._pulling = true;
    return services.chat.messages(sid, since ? { since: since } : { page: 1, pageSize: PAGE_SIZE }).then(function (res) {
      self._pulling = false;
      if (!res || !res.ok || !res.data) return false;
      return self.appendMessages(res.data.list);
    }).catch(function () {
      self._pulling = false;
      return false;
    });
  },

  /* ---------------- 实时通道 ---------------- */

  /**
   * 订阅推送事件并建立通道（幂等）
   * 推送可用时由推送帧即时追加；增量轮询始终并行作为兜底（见 syncPolling）
   */
  startRealtime: function (sid) {
    const self = this;
    services.push.setActiveSession(sid);
    if (this._offMsg) { this.syncPolling(); return; }
    this._offMsg = services.push.onMessage(function (e) {
      if (!e || e.session_id !== self.data.sessionId) return;
      /* watch 直读数据库，绕过云函数出口的 fileID→临时链接归一，
         推送帧里的 cloud:// 图片只有发送者可读。图片一律交给增量轮询取回
         （同一条消息，content 已是任何设备都能加载的链接）。 */
      if (e.message && e.message.type === 'image') { self.pullIncrement(); return; }
      self.appendMessages([e.message]);
    });
    this._offState = services.push.onState(function () { self.syncPolling(); });
    /* 顺带申请一次订阅消息授权，用户拒绝也不影响聊天 */
    services.push.askSubscribe();
    this.syncPolling();
  },

  /**
   * 页面可见期间保持增量轮询：不依赖通道状态。
   * 云开发 watch 可能「建连成功却收不到变更」（受 messages 集合客户端读权限约束），
   * 此时 shouldPoll() 若被判为 false，压缩掉的轮询会让会话页必须退出重进才能看到新消息。
   * 推送正常时只是每轮多一次小查询，消息按 id 去重，不会重复渲染。
   */
  syncPolling: function () {
    if (!this.data.sessionId) { this.stopPolling(); return; }
    const gap = services.push.pollInterval();
    if (this._pollTimer && this._pollGap === gap) return;
    this.stopPolling();
    this._pollGap = gap;
    const self = this;
    this._pollTimer = setInterval(function () {
      if (self._hidden) return;   /* 页面不可见时不空转 */
      self.pullIncrement();
    }, gap);
  },

  stopPolling: function () {
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    this._pollGap = 0;
  },

  /* ---------------- 历史消息 / 下拉刷新 ---------------- */

  /** 滑到顶部：往前翻一页更早的消息 */
  onLoadHistory: function () {
    const sid = this.data.sessionId;
    if (!sid || this._loadingHistory || !this.data.hasMore) return;
    const self = this;
    const anchor = this.data.messages[0];
    this._loadingHistory = true;
    this.setData({ loadingHistory: true });
    services.chat.messages(sid, { page: (this._page || 1) + 1, pageSize: PAGE_SIZE }).then(function (res) {
      self._loadingHistory = false;
      self.setData({ loadingHistory: false });
      if (!res || !res.ok || !res.data) return;
      const d = res.data;
      const older = self.toRows(d.list);
      if (!older.length) { self.setData({ hasMore: false }); return; }
      self._page = (self._page || 1) + 1;
      const seen = {};
      older.forEach(function (m) { seen[m.id] = true; });
      const kept = self.data.messages.filter(function (m) { return !seen[m.id]; });
      self.setData({ messages: older.concat(kept), hasMore: !!d.hasMore });
      /* 视口停回原来的第一条，避免翻页后画面跳到顶部 */
      if (anchor && anchor.id) self.anchorTo(anchor.id);
    }).catch(function () {
      self._loadingHistory = false;
      self.setData({ loadingHistory: false });
    });
  },

  /** 下拉刷新：重取会话元信息 + 增量拉取新消息，不重置已加载的历史 */
  onRefresh: function () {
    const self = this;
    const sid = this.data.sessionId;
    this.setData({ refreshing: true });
    if (!sid) { this.setData({ refreshing: false }); return; }
    services.chat.session(sid).then(function (res) {
      if (res && res.ok && res.data) self.applyMeta(res.data);
      return self.pullIncrement();
    }).catch(function () {
      return false;
    }).then(function () {
      self.setData({ refreshing: false });
    });
  },

  onScroll: function (e) {
    const d = e.detail || {};
    const h = this._viewHeight;
    if (!h) return;
    this._atBottom = (d.scrollHeight - d.scrollTop - h) < BOTTOM_GAP;
  },

  /** 滚动到指定消息：scroll-into-view 只在值变化时生效，先清空再回填 */
  anchorTo: function (id) {
    if (!id) return;
    const self = this;
    const target = 'msg-' + id;
    if (this._scrollTimer) { clearTimeout(this._scrollTimer); }
    this.setData({ intoView: '' });
    this._scrollTimer = setTimeout(function () {
      self._scrollTimer = null;
      self.setData({ intoView: target });
    }, SCROLL_DELAY);
  },

  scrollToEnd: function (rows) {
    const list = rows || this.data.messages;
    if (!list.length) return;
    const last = list[list.length - 1];
    if (!last || !last.id) return;
    this._atBottom = true;
    this.anchorTo(last.id);
  },

  onInput: function (e) {
    this.setData({ draft: e.detail.value || '' });
  },

  /** 表情入口：与原型底部 😊 一致，点按在草稿末尾追加一个笑脸 */
  onEmoji: function () {
    const draft = (this.data.draft || '') + '😊';
    if (draft.length > this.data.draftMax) return;
    this.setData({ draft: draft });
  },

  onSend: function () {
    const content = String(this.data.draft || '').trim();
    if (!content) { util.toast('说点什么吧'); return; }
    if (this.data.sending) return;
    const self = this;
    this.setData({ sending: true });
    services.chat.send({
      session_id: this.data.sessionId,
      content: content,
      to_user_id: this.data.peerId
    }).then(function (res) {
      self.setData({ sending: false });
      if (!res) { util.toast('发送失败，请稍后重试'); return; }
      if (res.code === CODE.RISK_BLOCKED) {
        self.setData({ draft: '' });
        self.showRiskTip(res.msg || BLOCKED_TEXT);
        return;
      }
      if (!res.ok || !res.data) {
        util.toast((res && res.msg) || '发送失败');
        return;
      }
      self.appendSent(res.data);
      self.setData({ draft: '' });
      self.trackSend('text');
    }).catch(function () {
      self.setData({ sending: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 图片消息：选图（选即压缩）→ 按运行模式上传拿地址 → type=image 发送
   *  图片消息服务侧跳过文本风控与字数限制（imgSecCheck 一期不接入，规格明确） */
  onPickImage: function () {
    const sid = this.data.sessionId;
    if (!sid || this.data.sending) return;
    const self = this;
    upload.pick(1).then(function (paths) {
      if (!paths || !paths.length) return;   /* 用户取消选图 */
      self.setData({ sending: true });
      return services.chat.send({
        session_id: sid,
        type: 'image',
        content: paths[0],
        to_user_id: self.data.peerId
      }).then(function (res) {
        self.setData({ sending: false });
        if (!res || !res.ok || !res.data) {
          util.toast((res && res.msg) || '图片发送失败');
          return;
        }
        self.appendSent(res.data);
        self.trackSend('image');
      });
    });
  },

  /** 点击图片消息放大预览 */
  onPreviewImg: function (e) {
    const src = e.currentTarget.dataset.src;
    if (src) { upload.preview([src], src); }
  },

  /** 发送成功后的统一收尾：追加渲染 + 滚底 + 推进增量游标 */
  appendSent: function (raw) {
    const msg = decorateMsg(raw, this.data.peerName);
    this._since = maxTime([raw], this._since);
    const rows = this.data.messages.concat([msg]);
    this.setData({ messages: rows });
    this.scrollToEnd(rows);
  },

  /** 发送埋点：失败静默（cloud.track 内部保证），不阻塞聊天主流程 */
  trackSend: function (type) {
    cloud.track('msg_send', { session_id: this.data.sessionId, type: type });
  },

  showRiskTip: function (text) {
    const self = this;
    this.setData({ riskTip: text || BLOCKED_TEXT });
    if (this._riskTimer) { clearTimeout(this._riskTimer); }
    this._riskTimer = setTimeout(function () {
      self._riskTimer = null;
      self.setData({ riskTip: '' });
    }, RISK_TIP_MS);
  },

  /** 置顶卡「去收货」：V92 收货统一在「我的-交易记录」完成 */
  goReceive: function () {
    wx.navigateTo({ url: config.ROUTE.orders });
  },

  onOpenPost: function () {
    const a = this.data.apply;
    if (!a || !a.post_id) { util.toast('关联帖子已删除'); return; }
    const base = a.post_type === 'want' ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
    wx.navigateTo({ url: base + '?id=' + a.post_id });
  },

  /* 置顶卡「拍下」→ 确认交易页（原型 orderConfirm）；已拍下/已完成后置灰不可点 */
  onWant: function () {
    const a = this.data.apply;
    if (!a || !a.post_id) { util.toast('关联帖子已删除'); return; }
    if (!a.chat_only && a.status) {
      util.toast(a.status === 'done' ? '本次交易已完成，可去评价' : '您已拍下，请在交易记录中处理');
      return;
    }
    wx.navigateTo({ url: config.ROUTE.orderConfirm + '?id=' + encodeURIComponent(a.post_id) });
  },

  goBack: function () {
    const pages = getCurrentPages();
    if (pages.length > 1) { wx.navigateBack(); return; }
    /* 直达打开（无上级页面）时兜底回消息中心 tab（P6 起消息中心为 messages） */
    wx.reLaunch({ url: config.ROUTE.messages });
  }
});
