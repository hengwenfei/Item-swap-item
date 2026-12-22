/**
 * 邻里帮（主 Tab ②）：板块入口 + banner + 管理条 + nbSwap / nbDazi 双视图
 * dev-plan-v2 §3 P4：闲置置换兼容层——不改现有业务逻辑，只做字典与视觉适配。
 * dev-plan-v2 §3 P5：找搭子（D5 降级：图文 + 评论）——板块真切换，报名/成团缓做。
 * 原型 neighbor()（需求文档/index1.html L838-850）+ nbBlocks()（L1372-1384）
 *   + nbSwap()（L1385-1419）+ nbDazi()（L1421-1437）。
 *
 * 数据流：nbSwap 直接调现有 services.goods / services.want（定位与 3 公里曝光注入在
 *   post.service.withContext），行对象经 core/dict.js postToView 收敛为原型词汇；
 *   nbDazi 走 services.dazi（置顶优先 + cat 精确匹配 + 全站 3 公里曝光，不按小区隔离），
 *   置顶帖（top=1）渲染黄底 top-card，普通帖走 nb-dazi-card。
 * 埋点：neighbor_tab（板块切换与 idle/want 双 Tab 切换）；banner_click。
 */
const services = require('../../services/index');
const store = require('../../core/store');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const dict = require('../../core/dict');

const ADMIN_ROLES = ['property_admin', 'super_admin'];
const TABS = { IDLE: 'idle', WANT: 'want' };
/** 交易模式文案 → 帖子 type 枚举（「卖」是排除法，无法单条件表达，见 buildQuery/load） */
const MODE_TYPE = { '卖': 'sale', '租': 'rent', '送': 'give' };

Page({
  data: {
    moduleClosed: false,
    closedTip: '',

    commName: '',
    isAdmin: false,
    banners: [],

    /* nbSwap 视图（swap 板块） */
    tab: TABS.IDLE,
    keyword: '',
    /** 交易模式圆点筛选：卖 / 租 / 送（默认不筛选，选中项可再点取消） */
    mode: '',
    modeOpts: ['卖', '租', '送'],

    list: [],
    total: 0,
    page: 1,
    hasMore: false,
    loading: true,
    loadingMore: false,

    /* 板块与 nbDazi 视图（P5）：block = swap 闲置置换 / dazi 找搭子 */
    block: 'swap',
    daziCats: ['全部'].concat(config.DAZI_CATS),
    daziCat: '全部',
    dzTops: [],
    dzList: [],
    dzPage: 1,
    dzHasMore: false,
    dzLoading: true,
    dzLoadingMore: false
  },

  /* ---------------- 生命周期 ---------------- */

  /** 转发给朋友（右上角菜单 / 分享按钮） */
  onShareAppMessage: function () {
    return {
      title: '邻里帮 · 社区闲置置换互助',
      path: '/pages/neighbor/neighbor'
    };
  },

  /** 分享到朋友圈 */
  onLoad: function () {
    this._booted = false;
    /* 记录上次列表所属小区：切小区后即使还在 30 秒缓存窗口内也要强制重拉 */
    this._commId = (store.getUser() || {}).community_id || '';
  },

  onShow: function () {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().init(1);
    }
    /* 发布后的一次性跳转意图（闲置 / 求物发布成功回到对应板块） */
    const nav = store.takePendingNav();
    /* 找搭子即将上线：与入口一致，遗留的 dazi 意图一律忽略 */
    const daziBlocked = !!nav && nav.block === 'dazi';
    let force = false;
    /* 切换小区：banner 按小区投放、列表也需按新小区重新拉取，跳过 30 秒复用 */
    const commId = (store.getUser() || {}).community_id || '';
    if (this._commId !== commId) {
      this._commId = commId;
      force = true;
    }
    if (nav && nav.block && !daziBlocked) {
      const tab = nav.tab === TABS.WANT ? TABS.WANT : TABS.IDLE;
      const patch = { block: nav.block, tab: tab };
      /* 发布闲置后回到对应交易方式筛选，保证刚发的内容能立刻看到 */
      if (nav.mode && this.data.modeOpts.indexOf(nav.mode) > -1) patch.mode = nav.mode;
      this.setData(patch);
      force = true;
    }
    this._refreshBase();
    /* tab 来回切换时复用已加载的列表：30 秒内不重复拉取，避免每次 onShow 整页重排。
       下拉刷新、发布返回、切交易方式/板块都会显式重建，不受此限制。 */
    const now = Date.now();
    if (force || !this._shownAt || now - this._shownAt > 30000) {
      this._loadBanners();
      this.reload();
      this._shownAt = now;
    }
  },

  onPullDownRefresh: function () {
    this._loadBanners();
    this.reload().then(function () { wx.stopPullDownRefresh(); });
  },

  onReachBottom: function () {
    if (this.data.block === 'dazi') {
      if (this.data.dzLoading || this.data.dzLoadingMore || !this.data.dzHasMore) return;
      this.loadDazi(this.data.dzPage + 1, true);
      return;
    }
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  /* ---------------- 基础态 ---------------- */

  _refreshBase: function () {
    const self = this;
    const me = store.getUser();
    this.setData({
      isAdmin: !!me && ADMIN_ROLES.indexOf(me.role) > -1,
      moduleClosed: !services.config.isOpen(),
      closedTip: services.config.closedTip()
    });
    // 小区主数据上万条，反查当前小区名一律走 ids 精确查询，不再全量拉列表
    const cur = (me && me.community_id) || '';
    if (!cur) { this.setData({ commName: '选择小区' }); return; }
    /* 小区名极少变：同小区 5 分钟内复用上次结果，切 tab 不再重复反查 */
    if (this._commCur === cur && Date.now() - (this._commAt || 0) < 300000) return;
    this._commCur = cur;
    this._commAt = Date.now();
    services.user.listCommunities({ ids: [cur] }).then(function (res) {
      if (!res || !res.ok) return;
      const hit = ((res.data && res.data.list) || [])[0];
      self.setData({ commName: hit ? hit.name : '选择小区' });
    });
  },

  _loadBanners: function () {
    const self = this;
    // banner pos 随板块：swap 闲置置换 / dazi 找搭子（种子 BNR1005/BNR1006）
    const pos = this.data.block === 'dazi' ? 'dazi' : 'swap';
    services.banner.list(pos).then(function (res) {
      if (res && res.ok) self.setData({ banners: res.data || [] });
    });
  },

  /* ---------------- 列表数据 ---------------- */

  kind: function () {
    return this.data.tab === TABS.WANT ? 'want' : 'goods';
  },

  buildQuery: function (page) {
    const kind = this.kind();
    const q = {
      keyword: String(this.data.keyword || '').trim(),
      sort: 'time_desc',
      page: page,
      pageSize: config.LIMITS.PAGE_SIZE,
      /* 公开列表 = 进行中 ∪ 已完成（原型「全部」口径），已完成由页内排序垫底 */
      status: dict.visibleStatuses(kind)
    };
    /* 租 / 送：下推为服务端 type 精确过滤（post.list 的 query.type），每页返回的
       全是命中项，筛选与翻页天然一致 —— 旧实现页内过滤会把命中项打散在
       各服务端分页里，表现为「新发的帖要滑到下一页才出现」。
       「卖」= 排除租/送 的全部类型（含历史「置换」与早期无 type 数据），
       单个等值条件表达不了，仍在页内过滤（见 load）。 */
    const type = kind === 'goods' ? (MODE_TYPE[this.data.mode] || '') : '';
    if (type === 'rent' || type === 'give') { q.type = type; }
    return q;
  },

  load: function (page, append) {
    const self = this;
    const tab = this.data.tab;
    const kind = this.kind();
    const svc = tab === TABS.WANT ? services.want : services.goods;

    this.setData(append ? { loadingMore: true } : { loading: true });

    return svc.list(this.buildQuery(page)).then(function (res) {
      // 快速切 Tab 时丢弃过期响应，避免两个列表互相覆盖（同 swap-index）
      if (self.data.tab !== tab) return;

      if (!res || !res.ok) {
        self.setData({ loading: false, loadingMore: false });
        util.toast((res && res.msg) || '加载失败，请稍后重试');
        return;
      }

      const d = res.data || {};
      const rows = (d.list || []).map(function (row) {
        return dict.postToView(kind, row);
      });
      /* 小区按帖子自己的 community_id 反查（发布者发布时落档），
         不能沿用浏览者当前小区，否则同一帖子在不同手机上显示成不同小区 */
      return services.user.commNames(rows.map(function (row) {
        return row.community_id;
      })).then(function (nameMap) {
        if (self.data.tab !== tab) return;
        rows.forEach(function (row) {
          row.commName = nameMap[String(row.community_id || '')] || '';
        });
        /* 交易模式圆点：租/送已在查询层下推（buildQuery 的 q.type），
           这里只剩「卖」= 排除租/送 的页内过滤（含历史「置换」与早期无 type 数据） */
        const type = MODE_TYPE[self.data.mode] || '';
        let visible = tab === TABS.IDLE && type === 'sale'
          ? rows.filter(function (row) {
            return row.type !== 'rent' && row.type !== 'give';
          })
          : rows;
        /* 原型 nbSwap：进行中按发布时间在前，已完成垫底 */
        if (tab === TABS.IDLE) {
          const isDone = function (row) {
            return dict.statusToFilter('goods', row.status) === dict.FILTER.DONE;
          };
          visible = visible.filter(function (row) { return !isDone(row); })
            .concat(visible.filter(isDone));
        }
        self.setData({
          list: append ? self.data.list.concat(visible) : visible,
          total: d.total || 0,
          page: page,
          hasMore: !!d.hasMore,
          loading: false,
          loadingMore: false
        });
      });
    }).catch(function () {
      if (self.data.tab !== tab) return;
      self.setData({ loading: false, loadingMore: false });
      util.toast('加载失败，请稍后重试');
    });
  },

  reload: function () {
    return this.data.block === 'dazi' ? this.loadDazi(1, false) : this.load(1, false);
  },

  /**
   * nbDazi 列表（P5）：置顶优先 + cat 精确匹配 + 3 公里曝光过滤在适配层完成；
   * 页内把返回页按 top 拆两列——top=1 渲染黄底 top-card，其余喂 nb-dazi-card。
   * 上拉翻页时两列各自 concat（置顶帖排序恒前，理论只出现在首页，此写法对翻页防御）。
   */
  loadDazi: function (page, append) {
    const self = this;
    const cat = this.data.daziCat === '全部' ? '' : this.data.daziCat;

    this.setData(append ? { dzLoadingMore: true } : { dzLoading: true });

    return services.dazi.list({ cat: cat, page: page, pageSize: config.LIMITS.PAGE_SIZE }).then(function (res) {
      if (!res || !res.ok) {
        self.setData({ dzLoading: false, dzLoadingMore: false });
        util.toast((res && res.msg) || '加载失败，请稍后重试');
        return;
      }

      const d = res.data || {};
      const rows = d.list || [];
      const tops = rows.filter(function (r) { return Number(r.top) === 1; });
      const normals = rows.filter(function (r) { return Number(r.top) !== 1; });
      self.setData({
        dzTops: append ? self.data.dzTops.concat(tops) : tops,
        dzList: append ? self.data.dzList.concat(normals) : normals,
        dzPage: page,
        dzHasMore: !!d.hasMore,
        dzLoading: false,
        dzLoadingMore: false
      });
    }).catch(function () {
      self.setData({ dzLoading: false, dzLoadingMore: false });
      util.toast('加载失败，请稍后重试');
    });
  },

  /* ---------------- 交互 ---------------- */

  /** 板块块真切换（P5）：swap ↔ dazi；banner pos 与列表随板块联动，nbSwap 逻辑不动 */
  onBlock: function (e) {
    const k = e.currentTarget.dataset.k;
    /* 找搭子未上线：入口常显，点击只提示，不切换视图 */
    if (k === 'dazi') {
      util.toast('找搭子即将上线，敬请期待');
      return;
    }
    if (k === this.data.block) return;
    this.setData({ block: k });
    this._loadBanners();
    this.reload();
    cloud.track('neighbor_tab', { block: k, tab: this.data.tab });
  },

  goAudit: function () {
    wx.navigateTo({ url: config.ROUTE.audit });
  },

  onBannerTap: function (e) {
    const b = (e.detail && e.detail.banner) || {};
    cloud.track('banner_click', { id: b.id, pos: this.data.block === 'dazi' ? 'dazi' : 'swap' });
    if (b.type === 'page' && b.url) {
      wx.navigateTo({ url: b.url });
    }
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

  /** 交易模式圆点：卖 / 租 / 送，选中项再点一次取消 */
  onMode: function (e) {
    const raw = e.currentTarget.dataset.mode;
    if (!raw) return;
    /* 再次点击已选中的圆点即取消筛选，回到「全部」闲置 */
    const mode = raw === this.data.mode ? '' : raw;
    /* Skyline 下 setData 新列表偶发不重绘（滚动一下才刷新）：先把旧列表清空
       卸载旧节点，接口回来后整体重建，绕开 diff 复用导致的旧帧残留 */
    this.setData({ mode: mode, list: [], total: 0, loading: true });
    this.reload();
  },

  onCardTap: function (e) {
    const id = e.detail && e.detail.id;
    if (!id) return;
    const route = this.data.tab === TABS.WANT ? config.ROUTE.wantDetail : config.ROUTE.goodsDetail;
    wx.navigateTo({ url: route + '?id=' + id });
  },

  /* ---------------- nbDazi 视图交互（P5） ---------------- */

  /** 分类 chips：cat 字段精确匹配，「全部」不过滤（原型 L1431 chips grn） */
  onDaziCat: function (e) {
    const cat = e.currentTarget.dataset.cat;
    if (cat === this.data.daziCat) return;
    this.setData({ daziCat: cat });
    this.loadDazi(1, false);
  },

  onDaziCardTap: function () {
    // 找搭子本期无页面：入口与卡片一律只提示，不跳发布 / 详情
    util.toast('找搭子即将上线，敬请期待');
  }
});
