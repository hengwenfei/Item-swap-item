/**
 * 首页（P3 主 Tab ①）：topBar + banner + 管理台条 + sticky 两段
 * 小区新鲜事 / 社区资讯（热心邻居榜、柚币兑换入口已收敛到「我的」页）。
 * 原型 home()（需求文档/index1.html L632-645）。
 *
 * 数据流：banner/news/feed 走 services 门面（小区过滤注入在 service 层）；
 *   guide=1 query 触发新手引导浮层（launch/register 分发入口已接 home）；
 *   段切换 track('home_seg')；banner 点击 track('banner_click')。
 * 一期简化：顶栏搜索为占位 toast；小区切换走顶栏 ActionSheet（onComm），「管理小区」进 community-add。
 */
const services = require('../../services/index');
const store = require('../../core/store');
const auth = require('../../core/auth');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const action = require('../../utils/action');
const globalSearch = require('../../utils/global-search');

const ADMIN_ROLES = ['property_admin', 'super_admin'];
const SEGS = [
  { key: 'feed', label: '小区新鲜事' },
  { key: 'news', label: '社区资讯' },
  { key: 'act', label: '社区活动' }
];
/* 动态首屏分页：先出 12 条，上滑再追加，避免每次进页都拉满一整屏瀑布流 */
const FEED_PAGE = 12;
/* 首屏缓存：仅缓存第一页，用于再次进入时先渲染再静默刷新。
   TTL 必须小于云存储临时链接有效期，避免回填的封面地址已过期。 */
const FEED_CACHE_KEY = 'home_feed_cache';
const FEED_CACHE_TTL = 5 * 60 * 1000;
const FEED_CACHE_MAX = 6;

function feedCacheKey(me, cat) {
  return ((me && me.community_id) || '-') + '|' + (cat || '');
}

function readFeedCache(key) {
  try {
    const all = wx.getStorageSync(FEED_CACHE_KEY) || {};
    const hit = all[key];
    if (!hit || !Array.isArray(hit.list) || !hit.list.length) return null;
    if (Date.now() - (Number(hit.t) || 0) > FEED_CACHE_TTL) return null;
    return hit.list;
  } catch (e) {
    return null;
  }
}

function writeFeedCache(key, list) {
  try {
    const all = wx.getStorageSync(FEED_CACHE_KEY) || {};
    all[key] = { t: Date.now(), list: list };
    const keys = Object.keys(all);
    if (keys.length > FEED_CACHE_MAX) {
      keys.sort(function (a, b) { return (all[a].t || 0) - (all[b].t || 0); });
      delete all[keys[0]];
    }
    wx.setStorageSync(FEED_CACHE_KEY, all);
  } catch (e) {
    /* 缓存写入失败不影响主流程 */
  }
}

Page({
  data: {
    segs: SEGS,
    seg: 'feed',
    /* 行内搜索（原型 topBar + homeSearchRender） */
    homeKw: '',
    searchShow: false,
    searching: false,
    searchSearched: false,
    searchGroups: [],
    searchTotal: 0,
    guideOn: false,
    commName: '',
    commMax: config.LIMITS.MAX_COMMUNITIES,
    commSheetShow: false,
    commSheetList: [],
    coins: 0,
    isAdmin: false,
    banners: [],
    /* news 段 */
    newsCat: config.NEWS_CATS[0],
    newsRows: [],
    newsTotal: 0,
    /* act 段：活动大卡（柚安觅官方举办） */
    actRows: [],
    actLoaded: false,
    /* feed 段 */
    feedCat: '',
    feedCats: [],
    feeds: [],
    feedPage: 0,
    feedHasMore: true,
    feedLoading: false
  },

  onLoad: function (options) {
    this._loaded = {};
    /* 记录列表所属小区：从「我的小区」等页面切回时同样要重拉 */
    this._commId = (store.getUser() || {}).community_id || '';
    if (options && options.guide === '1') {
      this.setData({ guideOn: true });
    }
  },

  onUnload: function () {
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
  },

  /**
   * 转发：feed-card 上的 share 按钮带 data-id/data-title → 分享该动态详情；
   * 右上角菜单（from=menu）无 dataset → 分享首页。
   */
  onShareAppMessage: function (e) {
    const ds = (e && e.target && e.target.dataset) || {};
    if (ds.id) {
      action.act('share', 'feed', ds.id);
      const title = String(ds.title || '').trim();
      return {
        title: title ? (title.length > 30 ? title.slice(0, 30) + '…' : title) : '柚安觅 · 小区新鲜事',
        path: config.ROUTE.feedDetail + '?id=' + encodeURIComponent(ds.id)
      };
    }
    return {
      title: '柚安觅 · 社区邻里二手置换',
      path: config.ROUTE.home
    };
  },

  /** 分享到朋友圈 */
  onShow: function () {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().init(0);
    }
    /* 发布后的一次性跳转意图：switchTab 带不了参数，由这里消费（如发动态 → 小区新鲜事段） */
    const nav = store.takePendingNav();
    let force = false;
    if (nav && nav.seg && SEGS.some(function (s) { return s.key === nav.seg; })) {
      this._loaded = {};
      this.setData({ seg: nav.seg });
      force = true;
    }
    /* 词条由后台配置（configs.feed_cats），本地读取，无网络开销 */
    this.setData({ feedCats: services.config.feedCats() });
    /* 切换小区（含从「我的小区」页切回）：跳过 30 秒复用，立即重拉 banner 与当前段 */
    const commId = (store.getUser() || {}).community_id || '';
    if (this._commId !== commId) {
      this._commId = commId;
      this._loaded = {};
      force = true;
    }
    this._refreshBase(force);
    /* tab 来回切换时复用已加载的列表：30 秒内不重复拉取，避免每次 onShow 都
       整页重排（大列表 setData 是切页卡顿的主因）。下拉刷新、发布返回、切小区
       都会显式重建，不受此限制。 */
    const now = Date.now();
    if (force || !this._shownAt || now - this._shownAt > 30000) {
      this._loadBanners();
      this._loadSeg(this.data.seg, true);
      this._shownAt = now;
    }
  },

  /* 下拉刷新：绕过 30 秒节流，强制重建当前段（邻里/他人新发的动态由此看到） */
  onPullDownRefresh: function () {
    this._loaded = {};
    this._shownAt = 0;
    this._commAt = 0;
    this._coinsAt = 0;
    this._loadBanners();
    this._refreshBase(true);
    this._loadSeg(this.data.seg, true);
    /* 各段请求没有统一汇总的 Promise，给一个短延时收起下拉动画 */
    setTimeout(function () { wx.stopPullDownRefresh(); }, 700);
  },

  /* ---------------- 基础态（身份 / 柚币 / 小区名） ---------------- */

  _refreshBase: function (force) {
    const self = this;
    const me = store.getUser();
    this.setData({
      coins: me ? (Number(me.coins) || 0) : 0,
      isAdmin: !!me && ADMIN_ROLES.indexOf(me.role) > -1
    });
    /* 柚币只在服务端变更（发布奖励、兑换扣减等），本地登录态缓存不会自动同步，
       先按缓存展示再回拉一次真实余额，避免右上角长期停在旧值。
       切 tab 回来时 60 秒内不重复请求；发布返回等 force 场景照常刷新。 */
    if (me) this._syncCoins(me, force);
    // 小区主数据上万条，反查当前小区名一律走 ids 精确查询，不再全量拉列表
    const cur = (me && me.community_id) || '';
    if (!cur) { this.setData({ commName: '选择小区' }); return; }
    /* 小区名极少变：同小区 5 分钟内复用上次结果，切 tab 不再重复反查 */
    if (!force && this._commCur === cur && Date.now() - (this._commAt || 0) < 300000) return;
    this._commCur = cur;
    this._commAt = Date.now();
    services.user.listCommunities({ ids: [cur] }).then(function (res) {
      if (!res || !res.ok) return;
      const hit = ((res.data && res.data.list) || [])[0];
      self.setData({ commName: hit ? hit.name : '选择小区' });
    });
  },

  /**
   * 每日签到 + 回拉服务端柚币余额：
   * touch 幂等（服务端按 daily_login_<date> 查重），每次进首页调用即可；
   * 返回值带最新档案，service 层已写回登录态，这里直接刷新右上角余额。
   */
  _syncCoins: function (me, force) {
    const self = this;
    /* 切 tab 回来 60 秒内复用上次余额；force（发布返回等）时立即回拉 */
    const now = Date.now();
    if (!force && this._coinsAt && now - this._coinsAt < 60000) return;
    this._coinsAt = now;
    services.user.touch().then(function (res) {
      /* 签到失败（未登录/网络）时退回只读查询，保证余额不长期停在旧值 */
      if (!res || !res.ok) { self._fetchCoins(me); return; }
      const fresh = (res.data && res.data.user) || null;
      self.setData({ coins: fresh ? (Number(fresh.coins) || 0) : (Number(me.coins) || 0) });
    }).catch(function () { self._fetchCoins(me); });
  },

  /** 只读兜底：拉邻居主页档案里的柚币余额 */
  _fetchCoins: function (me) {
    const self = this;
    services.user.getUserHome(me.user_id).then(function (res) {
      if (!res || !res.ok || !res.data) return;
      const coins = Number(res.data.coins) || 0;
      const cur = store.getUser() || me;
      if (Number(cur.coins) !== coins) {
        auth.persistUser(Object.assign({}, cur, { coins: coins }));
      }
      self.setData({ coins: coins });
    }).catch(function () {});
  },

  /* ---------------- 数据加载 ---------------- */

  _loadBanners: function () {
    const self = this;
    services.banner.list('home').then(function (res) {
      if (res && res.ok) self.setData({ banners: res.data || [] });
    });
  },

  /** 段数据按需加载：首次进入或强制刷新时拉取；feed 段先回填首屏缓存再静默刷新 */
  _loadSeg: function (seg, force) {
    if (!force && this._loaded[seg]) return;
    this._loaded[seg] = true;
    if (seg === 'news') { this._loadNews(); return; }
    if (seg === 'act') { this._loadActs(); return; }
    if (seg === 'feed') {
      this._restoreFeedCache(false);
      this._refreshFeeds(true);
    }
  },

  _loadNews: function () {
    const self = this;
    services.news.list({ cat: this.data.newsCat, pageSize: 100 }).then(function (res) {
      if (!res || !res.ok) return;
      const all = (res.data.list || []).map(function (n) {
        return Object.assign({}, n, { time_text: util.timeAgo(n.create_time) });
      });
      self.setData({
        newsRows: all,
        newsTotal: res.data.total || all.length
      });
    });
  },

  /** 社区活动段：cat='活动' 的资讯整理成活动大卡（封面 / 标题 / 官方标 / 日期） */
  _loadActs: function () {
    const self = this;
    services.news.list({ cat: '活动', pageSize: 50 }).then(function (res) {
      const list = (res && res.ok && res.data && res.data.list) || [];
      self.setData({
        actLoaded: true,
        actRows: list.map(function (n) {
          return {
            id: n.id,
            title: n.title || '',
            cover: n.cover || ((n.images && n.images[0]) || ''),
            emoji: n.emoji || '🎪',
            bg: n.bg || '#EAF6EF',
            date_text: n.date || util.formatDate(n.create_time)
          };
        })
      });
    });
  },

  /* ---------------- feed 段：首屏缓存 + 分页 ---------------- */

  _feedKey: function () {
    return feedCacheKey(store.getUser(), this.data.feedCat);
  },

  /** 回填首屏缓存：列表已有内容时不动（避免从详情返回被缩回第一页） */
  _restoreFeedCache: function (force) {
    if (!force && this.data.feeds.length) return;
    const list = readFeedCache(this._feedKey());
    if (list) {
      this.setData({ feeds: list, feedPage: 1, feedHasMore: true });
      return;
    }
    if (force) this.setData({ feeds: [], feedPage: 0, feedHasMore: true });
  },

  /**
   * 刷新第一页。preserve=true 时先保留当前列表（缓存 / 已加载多页），拿到结果再更新；
   * 已加载超过一页时只做原地更新 + 顶部插入新帖，不把列表缩回 12 条。
   */
  _refreshFeeds: function (preserve) {
    const self = this;
    const q = { page: 1, pageSize: FEED_PAGE };
    if (this.data.feedCat) q.cat = this.data.feedCat;
    this.setData({ feedLoading: true });
    services.feed.list(q).then(function (res) {
      self.setData({ feedLoading: false });
      if (!res || !res.ok) return;
      const list = (res.data && res.data.list) || [];
      if (preserve && self.data.feeds.length > FEED_PAGE) {
        const map = {};
        list.forEach(function (f) { map[f.id] = f; });
        const seen = {};
        const olds = self.data.feeds.map(function (f) {
          seen[f.id] = true;
          return map[f.id] || f;
        });
        const fresh = list.filter(function (f) { return !seen[f.id]; });
        self.setData({ feeds: fresh.concat(olds) });
        return;
      }
      self.setData({
        feeds: list,
        feedPage: 1,
        feedHasMore: !!(res.data && res.data.hasMore)
      });
      writeFeedCache(self._feedKey(), list);
    }).catch(function () {
      self.setData({ feedLoading: false });
    });
  },

  /** 上滑加载下一页 */
  _loadMoreFeeds: function () {
    const self = this;
    if (this.data.feedLoading || !this.data.feedHasMore) return;
    const page = (this.data.feedPage || 0) + 1;
    const q = { page: page, pageSize: FEED_PAGE };
    if (this.data.feedCat) q.cat = this.data.feedCat;
    this.setData({ feedLoading: true });
    services.feed.list(q).then(function (res) {
      self.setData({ feedLoading: false });
      if (!res || !res.ok) return;
      const seen = {};
      const merged = self.data.feeds.slice();
      merged.forEach(function (f) { seen[f.id] = true; });
      ((res.data && res.data.list) || []).forEach(function (f) {
        if (seen[f.id]) return;
        seen[f.id] = true;
        merged.push(f);
      });
      self.setData({
        feeds: merged,
        feedPage: page,
        feedHasMore: !!(res.data && res.data.hasMore)
      });
    }).catch(function () {
      self.setData({ feedLoading: false });
    });
  },

  onReachBottom: function () {
    if (this.data.seg !== 'feed') return;
    this._loadMoreFeeds();
  },

  /* ---------------- 顶栏 ---------------- */

  /**
   * 小区切换（PRD：首页顶部「当前小区名（点击切换小区）」）：
   * ActionSheet 列出已加入小区（当前打标），末尾「管理小区」进 community-add 管理页。
   * 小区名用 ids 精确反查（主数据 1w+ 条，禁止全量拉取），结果按 mine 顺序重排。
   */
  onComm: function () {
    const self = this;
    /* 游客模式：切换小区需要身份（comms 存在用户档案上），未登录先引导登录 */
    if (!auth.guestGuard('登录后才能选择小区')) return;
    const me = store.getUser() || {};
    const mine = services.user.myComms();
    if (!mine.length) { wx.navigateTo({ url: config.ROUTE.communityAdd }); return; }
    const curId = String(me.community_id || mine[0]);
    services.user.listCommunities({ ids: mine }).then(function (res) {
      if (!res || !res.ok) { wx.navigateTo({ url: config.ROUTE.communityAdd }); return; }
      const rows = (res.data && res.data.list) || [];
      const list = mine.map(function (id) {
        const hit = rows.filter(function (c) { return String(c.id) === String(id); })[0];
        return hit ? { id: String(hit.id), name: hit.name } : { id: String(id), name: String(id) };
      });
      self._commList = list;
      self.setData({
        commSheetList: list.map(function (c) {
          return { id: c.id, name: c.name, cur: c.id === curId };
        }),
        commSheetShow: true
      });
    }).catch(function () {
      /* 云调用失败（云函数故障/网络异常）必须有反馈，不能弹层静默不出 */
      util.toast('小区列表加载失败，请稍后重试');
    });
  },

  onCommClose: function () {
    this.setData({ commSheetShow: false });
  },

  onCommSelect: function (e) {
    const id = e.detail.id;
    const hit = (this._commList || []).filter(function (c) { return String(c.id) === String(id); })[0];
    this.setData({ commSheetShow: false });
    if (!hit) return;
    if (hit.id === String((store.getUser() || {}).community_id || '')) return;
    this._doSwitchComm(hit);
  },

  onCommAdd: function () {
    this.setData({ commSheetShow: false });
    wx.navigateTo({ url: config.ROUTE.communityAdd });
  },

  /** 落地切换：bindComms 重排持久化；成功后清段缓存并重拉（列表均按小区隔离） */
  _doSwitchComm: function (comm) {
    const self = this;
    services.user.switchComm(comm.id).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '切换失败');
        return;
      }
      self._loaded = {};
      self._commId = comm.id;
      self._refreshBase();
      self._loadBanners();
      self._loadSeg(self.data.seg, true);
      util.toast('已切换到「' + comm.name + '」', true);
    });
  },

  /* ---------------- 行内搜索（原型 homeSearchRender） ---------------- */

  onHomeInput: function (e) {
    const kw = String((e && e.detail && e.detail.value) || '');
    this.setData({ homeKw: kw });
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    /* 第一阶段：搜索框界面保留，搜索功能关闭（第二阶段把 FEATURE.GLOBAL_SEARCH 置 true 即恢复） */
    if (!config.FEATURE.GLOBAL_SEARCH) return;
    if (!kw.trim()) {
      this._resetSearch();
      return;
    }
    const self = this;
    this._searchTimer = setTimeout(function () { self._runSearch(kw); }, 300);
  },

  onHomeConfirm: function () {
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    if (!config.FEATURE.GLOBAL_SEARCH) {
      util.toast('搜索功能即将上线');
      return;
    }
    this._runSearch(this.data.homeKw);
  },

  onHomeClear: function () {
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    this._resetSearch();
  },

  _resetSearch: function () {
    this.setData({
      homeKw: '',
      searchShow: false,
      searching: false,
      searchSearched: false,
      searchGroups: [],
      searchTotal: 0
    });
  },

  _runSearch: function (kw) {
    const self = this;
    const text = String(kw || '').trim();
    if (!text) { this._resetSearch(); return; }
    this.setData({ searching: true, searchShow: true, searchSearched: true });
    globalSearch.search(text).then(function (result) {
      /* 快速输入时丢弃过期结果 */
      if (String(self.data.homeKw || '').trim() !== text) return;
      self.setData({
        searchGroups: result.groups,
        searchTotal: result.total,
        searching: false
      });
    }).catch(function () {
      if (String(self.data.homeKw || '').trim() !== text) return;
      self.setData({ searchGroups: [], searchTotal: 0, searching: false });
    });
  },

  onSearchRow: function (e) {
    const d = e.currentTarget.dataset;
    if (!d.id) return;
    const route = d.kind === 'news' ? config.ROUTE.newsDetail
      : (d.kind === 'goods' ? config.ROUTE.goodsDetail
        : (d.kind === 'want' ? config.ROUTE.wantDetail
          : (d.kind === 'dazi' ? config.ROUTE.daziDetail : config.ROUTE.feedDetail)));
    this._resetSearch();
    wx.navigateTo({ url: route + '?id=' + encodeURIComponent(d.id) });
  },

  goExchange: function () {
    wx.navigateTo({ url: config.ROUTE.exchange });
  },

  goManage: function () {
    wx.navigateTo({ url: config.ROUTE.manage });
  },

  /* ---------------- banner ---------------- */

  onBanner: function (e) {
    const b = e.detail.banner;
    if (!b) return;
    cloud.track('banner_click', { id: b.id, pos: 'home' });
    if (b.type === 'page' && b.url) {
      wx.navigateTo({ url: b.url });
    } else if (b.type === 'video') {
      util.toast('品牌宣传片即将上线，敬请期待');
    }
  },

  /* ---------------- 四段切换 ---------------- */

  onSeg: function (e) {
    const key = e.currentTarget.dataset.key;
    if (key === this.data.seg) return;
    cloud.track('home_seg', { seg: key });
    this.setData({ seg: key });
    this._loadSeg(key, false);
  },

  /* ---------------- news 段事件 ---------------- */

  onNewsCat: function (e) {
    this.setData({ newsCat: e.detail.cat });
    this._loadNews();
  },

  goNewsDetail: function (e) {
    wx.navigateTo({ url: config.ROUTE.newsDetail + '?id=' + e.detail.id });
  },

  /* ---------------- act 段事件 ---------------- */

  goActDetail: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.newsDetail + '?id=' + id });
  },

  /* ---------------- feed 段事件 ---------------- */

  onFeedCat: function (e) {
    this.setData({ feedCat: e.detail.cat });
    /* 切换分类：先回填该分类的缓存（没有则清空），再刷新第一页 */
    this._restoreFeedCache(true);
    this._refreshFeeds(true);
  },

  goFeedDetail: function (e) {
    /* 防呆：列表行缺 id 时不跳转（曾出现 '?id=undefined' 拼进 URL → 详情 404） */
    if (!e.detail.id) { util.toast('动态信息加载中，请稍后再试'); return; }
    cloud.track('feed_view', { id: e.detail.id });
    wx.navigateTo({ url: config.ROUTE.feedDetail + '?id=' + e.detail.id });
  },

  /* ---------------- 新手引导 ---------------- */

  onGuideFinish: function () {
    this.setData({ guideOn: false });
  }
});
