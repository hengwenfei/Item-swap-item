/**
 * 模块首页：社区闲置（卖/租/送 小分段筛选）+ 搜索 + 筛选 + LBS 距离过滤 + 分页懒加载
 *
 * 独立分包不执行主包 app.js 的 onLaunch，因此本页 onLoad 必须自行调用 bootstrap.boot()
 * 完成「身份模式识别 → 数据源初始化 → 配置下发 → 用户恢复 → 定位」七步编排。
 *
 * 原型（开发需求1119/index.html nbSwap）：
 *  - 顶部大切换卡「社区闲置 / 找搭子(即将上线)」，本页只承载社区闲置
 *  - 搜索框 + 卖/租/送 小分段（seg mini），单选 toggle；空=全部
 *  - 列表两列网格，已完成垫底
 */
const services = require('../../services/index');
const store = require('../../core/store');
const location = require('../../core/location');
const util = require('../../core/util');
const config = require('../../core/config');
const action = require('../../utils/action');

const EMPTY_FILTER = { category: '', type: '', radius: '', sort: '' };

Page({
  data: {
    booted: false,
    moduleClosed: false,
    closedTip: '',

    keyword: '',
    filter: { category: '', type: '', radius: '', sort: '' },

    list: [],
    total: 0,
    page: 1,
    hasMore: false,
    loading: true,
    loadingMore: false,

    hasLoc: false,
    locText: '定位中…',
    safetyText: '',

    /** 新注册完成跳入时展示新手引导浮层（guide=1 触发，仅一次） */
    showGuide: false
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function (options) {
    this.setData({ showGuide: !!(options && options.guide === '1') });

    const self = this;
    services.bootstrap.boot(options || {}).then(function (ctx) {
      const closed = ctx && ctx.moduleSwitch === false;
      self.setData({
        booted: true,
        moduleClosed: closed,
        closedTip: closed ? services.config.closedTip() : '',
        loading: !closed
      });
      self.syncHeader();
      if (!closed) self.reload();
    });
  },

  onShow: function () {
    // 首次进入由 onLoad 的 boot 回调负责加载，这里只处理「从详情/发布页返回」的刷新
    if (!this.data.booted || this.data.moduleClosed) return;
    this.syncHeader();
    this.reload();
  },

  onPullDownRefresh: function () {
    this.reload().then(function () { wx.stopPullDownRefresh(); });
  },

  onReachBottom: function () {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  onShareAppMessage: function () {
    action.act('share', 'index', ''); // 行为流记转发（柚币奖励以好友实际打开为准）
    return {
      title: '邻里二手置换 · 闲置求物当面换',
      path: config.ROUTE.index
    };
  },

  /** 分享到朋友圈 */
  /* ---------------- 数据 ---------------- */

  /** 顶部状态条：定位、安全提示 */
  syncHeader: function () {
    const loc = store.getLocation();
    const hasLoc = !!(loc && location.isValidCoords(loc.longitude, loc.latitude));
    const radius = this.data.filter.radius || services.config.maxRadius();
    this.setData({
      hasLoc: hasLoc,
      locText: hasLoc ? '已定位 · 展示周边 ' + radius + 'km 内' : '内容不多 · 已展示全部闲置',
      safetyText: services.config.text('text_home_safety', config.TEXTS.homeSafety)
    });
  },

  buildQuery: function (page) {
    const f = this.data.filter;
    const q = {
      keyword: String(this.data.keyword || '').trim(),
      category: f.category || '',
      type: f.type || '',            // 卖/租/送 小分段筛选；空=全部
      radius: f.radius || services.config.maxRadius(),
      sort: f.sort || 'time_desc',
      page: page,
      pageSize: config.LIMITS.PAGE_SIZE
    };
    return q;
  },

  /**
   * 拉取列表
   * @param {Number} page 页码
   * @param {Boolean} append 是否追加（上拉加载）
   */
  load: function (page, append) {
    const self = this;

    this.setData(append ? { loadingMore: true } : { loading: true });

    return services.goods.list(this.buildQuery(page)).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ loading: false, loadingMore: false });
        util.toast((res && res.msg) || '加载失败，请稍后重试');
        return;
      }

      const d = res.data || {};
      const rows = d.list || [];
      const patch = {
        list: append ? self.data.list.concat(rows) : rows,
        total: d.total || 0,
        page: page,
        hasMore: !!d.hasMore,
        loading: false,
        loadingMore: false
      };
      /* V4 距离口径：near_only=1 表示总量已超 20 条、服务端只返回当前小区
         直径 3km 内的内容（阈值判定在服务端每次刷新实时做）；否则如实说明 */
      if (d.near_only) {
        patch.locText = '内容较多 · 已按当前小区直径 3km 内展示';
      } else if (append === false) {
        patch.locText = self.data.hasLoc
          ? '已定位 · 展示周边 ' + (self.data.filter.radius || services.config.maxRadius()) + 'km 内'
          : '内容不多 · 已展示全部闲置';
      }
      self.setData(patch);
    }).catch(function () {
      self.setData({ loading: false, loadingMore: false });
      util.toast('加载失败，请稍后重试');
    });
  },

  reload: function () {
    return this.load(1, false);
  },

  /* ---------------- 交互 ---------------- */

  /** 卖/租/送 小分段：单选 toggle；再点一次取消回全部 */
  onModeTap: function (e) {
    const mode = e.currentTarget.dataset.mode || '';
    const cur = this.data.filter.type || '';
    if (mode === cur) return;
    const f = Object.assign({}, this.data.filter, { type: mode });
    this.setData({ filter: f, list: [], total: 0, page: 1, hasMore: false });
    this.reload();
  },

  onFilterChange: function (e) {
    this.setData({ filter: e.detail });
    this.syncHeader();
    this.reload();
  },

  onKeywordInput: function (e) {
    this.setData({ keyword: e.detail.value });
  },

  onSearch: function () {
    this.reload();
  },

  onClearKeyword: function () {
    if (!this.data.keyword) return;
    this.setData({ keyword: '' });
    this.reload();
  },

  onCardTap: function (e) {
    const item = (e.detail && e.detail.item) || {};
    if (!item.id) return;
    wx.navigateTo({ url: config.ROUTE.goodsDetail + '?id=' + item.id });
  },

  onRelocate: function () {
    const self = this;
    util.loading('定位中');
    location.getLocation({ force: true }).then(function () {
      util.hideLoading();
      util.toast('定位成功');
      self.syncHeader();
      self.reload();
    }).catch(function () {
      util.hideLoading();
    });
  },

  onPublish: function () {
    /* 新版发布页自带卖/租/送模式选择，从默认卖进入 */
    wx.navigateTo({ url: config.ROUTE.publishSwap + '?tab=idle' });
  },

  goChatList: function () {
    /* P6：消息中心为 tab 页（messages），须 switchTab 进入 */
    wx.switchTab({ url: config.ROUTE.messages });
  },

  onGuideFinish: function () {
    this.setData({ showGuide: false });
  },

  goMy: function () {
    /* P7：swap-my 已删，profile（tab 页）吸收个人中心，须 switchTab 进入 */
    wx.switchTab({ url: config.ROUTE.profile });
  }
});
