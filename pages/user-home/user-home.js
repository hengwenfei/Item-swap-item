/**
 * 邻居主页（P3 首页四段 · TA 的主页）
 * 原型 userHome()（开发需求1119/index.html L1586-1637）。
 * 紧凑三行信息卡（头像/昵称/认证 + 关注、打招呼圆钮 + 小区·动态·柚币 + 标签）+
 * TA 的动态（默认横排 3 条，可「全部 N 条」切双列）+ TA 的交易（左图右文横排列表）。
 * 打招呼走 convs 非申请类会话（dev-plan-v2 P6）：ensureConv('greet') 幂等建会话后直达聊天页。
 */
const services = require('../../services/index');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');

/** 动态 → 主页方块视图：有图用首图，无图用分类 emoji 占位块 */
function feedView(f) {
  const media = (Array.isArray(f.media) && f.media.length)
    ? f.media
    : ((f.images || []).map(function (u) { return { type: 'image', url: u }; }));
  const first = media[0];
  let cover = '';
  if (first) cover = first.type === 'video' ? (first.poster || '') : (first.url || '');
  const ic = config.FEED_ICONS[f.cat] || { ic: '📝', bg: '#EAF6EF' };
  return {
    id: f.id,
    title: String(f.content || '').split('\n')[0],
    cover: cover,
    emoji: ic.ic,
    bg: ic.bg,
    likeText: util.fmtCount(f.like_count),
    time_text: util.timeAgo(f.create_time)
  };
}

/** 闲置 → 交易横排卡视图：模式角标 + 价格/想换 + 状态 */
function goodsView(g) {
  const sale = g.type === 'sale';
  const rent = g.type === 'rent';
  const give = g.type === 'give';
  const raw = String(g.want || g.exchange_for || '').replace(/^想换[:：]?/, '');
  const images = g.images || [];
  let priceText = raw ? '🔄 ' + raw.slice(0, 12) : '🔄 置换';
  if (sale) priceText = '￥' + (g.price || '面议');
  if (rent) priceText = g.price ? '￥' + g.price + (g.price_unit ? '/' + g.price_unit : '') : '面议';
  if (give) priceText = '免费 · 自取';
  return {
    id: g.id,
    title: g.title,
    cover: images[0] || '',
    coverText: String(g.title || '闲').slice(0, 1),
    bg: sale ? '#F3F4F6' : '#EAF6EF',
    mode: sale ? '出售' : rent ? '出租' : give ? '赠送' : '置换',
    modeCls: sale ? 'sale' : rent ? 'rent' : give ? 'give' : 'exchange',
    priceText: priceText,
    time_text: util.timeAgo(g.create_time)
  };
}

Page({
  data: {
    config: config,
    id: '',
    u: null,
    nickShort: '邻',
    coins: 0,
    feedCount: 0,
    tags: [],
    authLabel: '',
    authCls: 'tag',
    followed: false,
    commName: '',
    isSelf: false,
    feeds: [],
    feedCol: [],
    showAll: false,
    goods: []
  },

  onLoad: function (options) {
    const id = (options && options.id) || '';
    this.setData({ id: id });
    if (id) this.load(id);
  },

  /**
   * 转发：动态方块带 data-id → 分享该动态详情；
   * 菜单转发（无 dataset）→ 分享 TA 的主页。
   */
  onShareAppMessage: function (e) {
    const ds = (e && e.target && e.target.dataset) || {};
    if (ds.id && ds.title) {
      const t = String(ds.title || '').trim();
      return {
        title: t ? (t.length > 30 ? t.slice(0, 30) + '…' : t) : '柚安觅 · 小区新鲜事',
        path: config.ROUTE.feedDetail + '?id=' + encodeURIComponent(ds.id)
      };
    }
    const u = this.data.u || {};
    return {
      title: (u.nickName || '邻居') + ' 的柚安觅主页',
      path: config.ROUTE.userHome + '?id=' + encodeURIComponent(this.data.id || '')
    };
  },

  /** 分享到朋友圈：query 与好友分享保持同一参数，避免打开后取不到 id */
  load: function (id) {
    const self = this;
    services.user.getUserHome(id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '邻居不存在');
        return;
      }
      const d = res.data;
      cloud.track('userhome_view', { id: d.user.id });
      /* P7：浏览记录（本地 storage，history 页可回看） */
      services.history.add({ type: 'user', id: d.user.id, title: d.user.nickName, cover_text: d.user.role || '' });
      /* 身份角标口径与「我的」页一致：物业/超管/主理人保留管理身份，
         其余只认业主认证 owner_verified=1，未认证不展示任何身份角标 */
      const role = d.user.role || 'user';
      let badge;
      if (role === 'property_admin' || role === 'super_admin') badge = config.ROLE_BADGE[role];
      else if (role === 'host') badge = config.ROLE_BADGE.host;
      else if (d.user.owner_verified === 1 || d.user.owner_verified === true) badge = config.ROLE_BADGE.ownerVerified;
      else badge = { label: '', cls: '' };
      const me = services.user.current();
      const isSelf = !!(me && String(me.user_id) === String(d.user.id));
      const nick = String(d.user.nickName || '邻居');
      /* 无管理/业主角标时回退到「已认证 / 未认证」，与原型认证标签一致 */
      const verified = !!d.user.verified;
      self.setData({
        u: d.user,
        nickShort: nick.slice(0, 1),
        coins: d.stats.coins,
        feedCount: d.stats.feed,
        tags: d.tags || [],
        authLabel: badge.label || (verified ? '已认证' : '未认证'),
        authCls: badge.label ? (badge.cls || 'tag') : (verified ? 'tag-primary' : 'tag'),
        isSelf: isSelf,
        followed: isSelf ? false : !!d.followed
      });
      self._loadFeeds(id);
      self._loadGoods(id);
      self._loadComm(d.user.community_id);
    });
  },

  /** TA 的动态：默认取前 3 条横排，全部模式用完整列表双列 */
  _loadFeeds: function (id) {
    const self = this;
    services.feed.list({ user_id: id, pageSize: 100 }).then(function (res) {
      if (!res || !res.ok) return;
      const feeds = (res.data.list || []).map(feedView);
      self.setData({ feeds: feeds, feedCol: feeds.slice(0, 3) });
    });
  },

  /** TA 的交易：本人在挂的闲置（store 侧按 user_id 过滤），左图右文横排 */
  _loadGoods: function (id) {
    const self = this;
    services.goods.list({ user_id: id, pageSize: 20 }).then(function (res) {
      if (!res || !res.ok) return;
      self.setData({ goods: (res.data.list || []).map(goodsView) });
    });
  },

  _loadComm: function (cid) {
    const self = this;
    if (!cid) return;
    services.user.listCommunities({ ids: [cid] }).then(function (res) {
      if (!res || !res.ok) return;
      const hit = ((res.data && res.data.list) || [])[0];
      self.setData({ commName: hit ? hit.name : '' });
    });
  },

  onFollow: function () {
    const self = this;
    services.user.toggleFollow(this.data.id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      self.setData({ followed: !!res.data.following });
      util.toast(res.data.following ? '已关注' : '已取消关注');
    });
  },

  /** 💬 打招呼：P6 起 convs 落地，ensureConv 幂等建 greet 会话，拿 session_id 直达聊天页 */
  onGreet: function () {
    const me = services.user.current();
    const uid = this.data.id;
    if (!uid) return;
    if (me && String(me.user_id) === String(uid)) {
      util.toast('不能和自己打招呼哦');
      return;
    }
    /* IM 通道未开启时保留原业务校验：不建会话，仅提示 */
    if (config.IM_DISABLED) {
      util.toast('聊天功能即将开放，先关注 TA 吧');
      return;
    }
    services.chat.ensureConv('greet', uid, uid).then(function (res) {
      if (!res || !res.ok || !res.data || !res.data.session_id) {
        util.toast((res && res.msg) || '暂时无法发起会话');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + res.data.session_id });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  toggleAll: function () {
    this.setData({ showAll: !this.data.showAll });
  },

  onFeedTap: function (e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const id = ds.id || (e && e.detail && e.detail.id);
    /* 防呆：列表行缺 id 时不跳转（曾出现 '?id=undefined' 拼进 URL → 详情 404） */
    if (!id) { util.toast('动态信息加载中，请稍后再试'); return; }
    wx.navigateTo({ url: config.ROUTE.feedDetail + '?id=' + id });
  },

  onGoodsTap: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.goodsDetail + '?id=' + id });
  }
});
