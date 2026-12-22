/**
 * 我的（tab 页，P7 重写，原型 profile 2059-2117 + dev-plan-v2 §3 P7）
 * 结构：浅绿头卡（头像/昵称/认证/编辑资料）→ 实名/业主认证卡
 *   → 柚币与统计三宫格（热心有礼）→ 订单三格 → 功能列表分组
 *   → 运行模式调试区 → 退出登录。
 * 吸收原 pages/swap-my 个人中心全部入口与角标（swap-my 已删，profile 完全接管）。
 * 数据在 onShow 刷新；页面存活期间订阅推送角标事件，新消息即时更新未读数。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const env = require('../../core/env');
const auth = require('../../core/auth');

/** 分组菜单入口 → 路由（wxml 用 data-key 驱动，避免动态事件名） */
const CELL_URL = {
  /* 账户 */
  settings: config.ROUTE.settings,
  comms: config.ROUTE.communityAdd,
  verify: config.ROUTE.verify,
  ownerVerify: config.ROUTE.ownerVerify,
  invite: config.ROUTE.invite,
  /* 柚币与订单 */
  coinLog: config.ROUTE.coinLog,
  exchange: config.ROUTE.exchange,
  orders: config.ROUTE.orders,
  posts: config.ROUTE.myFeeds,
  /* 内容 */
  favorites: config.ROUTE.favorites,
  evaluates: config.ROUTE.evaluateList,
  history: config.ROUTE.history,
  myNearby: config.ROUTE.myNearby,
  /* 交易与消息 */
  applies: config.ROUTE.applyManage,
  chats: config.ROUTE.messages,
  /* 支持 */
  service: config.ROUTE.service,
  about: config.ROUTE.about,
  agreement: config.ROUTE.agreement,
  /* 管理员 */
  audit: config.ROUTE.audit,
  manage: config.ROUTE.manage
};

/** 未登录也能进入的入口（信息展示类） */
const OPEN_CELLS = { agreement: true, about: true, service: true };

/**
 * 「我的」页身份角标：业主角标只认业主认证（owner_verified），
 * 未认证业主时角标不展示（含已实名但未认证的情况）。
 * 物业 / 平台管理员保留管理身份标签，主理人保留主理人标签。
 */
function roleBadge(me) {
  if (me.role === 'property_admin' || me.role === 'super_admin') {
    return config.ROLE_BADGE[me.role];
  }
  if (me.role === 'host') return config.ROLE_BADGE.host;
  if (me.owner_verified === 1 || me.owner_verified === true) {
    return config.ROLE_BADGE.ownerVerified;
  }
  return config.ROLE_BADGE.none;
}

Page({
  data: {
    logged: false,
    /** 审核模式：隐藏搭子入口 */
    auditMode: config.AUDIT_MODE,
    nickName: '',
    avatarText: '邻',
    avatar: '',
    /** 头像图加载失败兜底标记：true 时回落到首字母头像，避免云图偶发加载失败显示空白 */
    avatarErr: false,
    isHost: false,
    isAdmin: false,
    roleTag: { label: '', cls: '' },

    /** 当前小区名与已加入小区数（上限 commMax） */
    commName: '',
    commCount: 0,
    commMax: config.LIMITS.MAX_COMMUNITIES,

    /** 关注 / 粉丝数（getUserHome 下发）；列表入口由 FEATURE.FOLLOW_LIST 控制 */
    followCount: 0,
    fansCount: 0,

    /** 柚币余额（getUserHome 下发） */
    coins: 0,

    /** 实名卡三态 */
    verifyOk: false,
    verifyPending: false,
    verifyRejected: false,

    /** 业主认证四态（owner_verified / owner_status，与实名认证互不影响） */
    ownerOk: false,
    ownerPending: false,
    ownerRejected: false,

    /** 本周排行横幅 */
    rankNo: 0,
    rankTitle: '本周热心榜',
    rankCoins: 0,
    rankBeatText: '',
    /** 「热心有礼」三宫格的热心榜文案 */
    rankText: '暂未上榜',
    tags: [],

    /* 半屏弹层：转发分享 / 退出确认 */
    shareShow: false,
    confirmShow: false,
    confirmTitle: '',
    confirmDesc: '',

    /** 订单三格计数：置换（成交单）/ 求物（帖）/ 礼品（兑换单） */
    statSwap: 0,
    statWant: 0,
    statGift: 0,

    /* 角标 */
    applyCount: 0,
    favCount: 0,
    unreadCount: 0,

    /* 运行模式调试区（原 swap-my 接管；仅 debugPanel=true 的环境展示） */
    showDevPanel: false,
    identityText: '独立模拟模式',
    apiMode: config.API_MODE.MOCK,
    apiText: '本地模拟数据',
    apiModes: [config.API_MODE.MOCK],
    cloudReady: false,
    canResetData: true,
    moduleText: '开',

    version: '柚安觅 U&ME · v1.0.0'
  },

  /* ---------------- 生命周期 ---------------- */

  onLoad: function () {
    const self = this;
    /* 未读数由推送层直接给出，站内通知类事件整体重拉一次角标 */
    this._offBadge = services.push.onBadge(function (e) {
      if (e && e.type === 'unread') self.setData({ unreadCount: e.count || 0 });
      else self.loadBadges();
    });
  },

  onShow: function () {
    const self = this;
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().init(3);
    }
    /* ⚠️ 登录态存在本地 storage，只有 bootstrap 的 auth.init 才会恢复到内存 store。
       重编译/直接进入本页时若不先 ensure，loadUser 读到 null 会把已登录用户
       当成未登录（点「实名认证」等格子被误弹回登录页）。ensure 幂等，无额外开销。 */
    services.bootstrap.ensure({}).then(function () {
      self.loadUser();
      self.loadRuntime();
    });
  },

  onUnload: function () {
    if (this._offBadge) {
      this._offBadge();
      this._offBadge = null;
    }
  },

  onPullDownRefresh: function () {
    this.loadUser();
    this.loadRuntime();
    wx.stopPullDownRefresh();
  },

  /* ---------------- 数据 ---------------- */

  /** 同步读取本地登录态；未登录清空展示位，不发起任何请求 */
  loadUser: function () {
    const self = this;
    const me = services.user.current();
    if (!me) {
      this.setData({
        logged: false,
        nickName: '',
        avatarText: '邻',
        avatar: '',
        isHost: false,
        isAdmin: false,
        roleTag: { label: '', cls: '' },
        commName: '',
        commCount: 0,
        coins: 0,
        rankText: '暂未上榜',
        rankNo: 0,
        verifyOk: false,
        verifyPending: false,
        verifyRejected: false,
        ownerOk: false,
        ownerPending: false,
        ownerRejected: false,
        applyCount: 0,
        favCount: 0,
        unreadCount: 0
      });
      return;
    }

    const verifyOk = (me.verified !== 0 && me.verified !== '0')
      || Number(me.verify_status) === config.VERIFY_STATUS.PASSED;
    const verifyPending = !verifyOk && Number(me.verify_status) === config.VERIFY_STATUS.PENDING;
    const verifyRejected = !verifyOk && Number(me.verify_status) === config.VERIFY_STATUS.REJECTED;

    /* 业主认证：与实名独立，只看 owner_verified / owner_status */
    const ownerOk = Number(me.owner_verified) === 1 || me.owner_verified === true;
    const ownerPending = !ownerOk && Number(me.owner_status) === config.VERIFY_STATUS.PENDING;
    const ownerRejected = !ownerOk && Number(me.owner_status) === config.VERIFY_STATUS.REJECTED;

    const badge = roleBadge(me);
    this.setData({
      logged: true,
      nickName: me.nickName || '柚子味的邻居',
      avatarText: String(me.nickName || '邻').substr(0, 1),
      avatar: me.avatar || '',
      /* 每次刷新重置兜底标记，给新头像一次重新加载的机会 */
      avatarErr: false,
      isHost: !!services.user.isHost(),
      isAdmin: !!services.user.isAdmin(),
      roleTag: badge,
      // 老数据无 comms 字段时按 community_id 兜底为 1 个
      commCount: (me.comms && me.comms.length) || (me.community_id ? 1 : 0),
      verifyOk: verifyOk,
      verifyPending: verifyPending,
      verifyRejected: verifyRejected,
      ownerOk: ownerOk,
      ownerPending: ownerPending,
      ownerRejected: ownerRejected
    });
    this.loadCommName(me);
    this.loadHome(me);
    this.loadRank();
    this.loadOrders(me);
    this.loadBadges();
  },

  /** 当前小区 id → 名称（communities 公开主数据） */
  loadCommName: function (me) {
    const self = this;
    if (!me.community_id) {
      this.setData({ commName: '未选择小区' });
      return;
    }
    services.user.listCommunities({ ids: [me.community_id] }).then(function (res) {
      if (!res || !res.ok) return;
      const hit = ((res.data && res.data.list) || [])[0];
      self.setData({ commName: hit ? (hit.name || '') : '未选择小区' });
    }).catch(function () {});
  },

  /** 柚币余额 + 趣味标签（getUserHome：档案/柚币/统计/标签一次取齐） */
  loadHome: function (me) {
    const self = this;
    /* 柚币余额以 coin.log 的 balance 为准（与「柚币明细」页同源），
       避免 getUserHome 因云函数未更新返回旧值 0，导致首页与明细页不一致 */
    services.coin.log({ page: 1, pageSize: 1 }).then(function (r) {
      if (r && r.ok && r.data && r.data.balance !== undefined) {
        self.setData({ coins: Number(r.data.balance) || 0 });
      }
    }).catch(function () {});
    /* 待我处理的置换申请：交易记录行给出醒目标记，避免只靠消息页角标 */
    services.apply.received({ status: 'pending', page: 1, pageSize: 1 }).then(function (r) {
      if (!r || !r.ok) return;
      const total = (r.data && r.data.total) || (r.data && r.data.list && r.data.list.length) || 0;
      self.setData({ pendingApply: Number(total) || 0 });
    }).catch(function () {});
    services.user.getUserHome(me.user_id).then(function (res) {
      if (!res || !res.ok) return;
      const d = res.data || {};
      self.setData({
        tags: d.tags || [],
        followCount: d.follow_count || 0,
        fansCount: d.fans_count || 0
      });
      /* 顺手以服务端档案校正头像/昵称：本地缓存可能旧于他端改动，
         也可能因历史原因为空——以服务端为准并持久化，下次冷启动不再丢 */
      const srv = d.user || {};
      const patch = {};
      if (srv.avatar && srv.avatar !== me.avatar) patch.avatar = srv.avatar;
      if (srv.nickName && srv.nickName !== me.nickName) patch.nickName = srv.nickName;
      if (patch.avatar || patch.nickName) {
        const next = Object.assign({}, me, patch);
        auth.persistUser(next);
        self.setData({
          avatar: next.avatar || '',
          avatarText: String(next.nickName || '邻').substr(0, 1),
          nickName: next.nickName || self.data.nickName,
          avatarErr: false
        });
      }
    }).catch(function () {});
  },

  /** 头像图加载失败（云图偶发超时等）：回落首字母头像，不留空白 */
  onAvatarErr: function () {
    if (!this.data.avatarErr) this.setData({ avatarErr: true });
  },

  /** 本周排行横幅：rank=0 表示未上榜（横幅仍展示趣味标签与累计柚币） */
  loadRank: function () {
    const self = this;
    services.coin.rank('week').then(function (res) {
      if (!res || !res.ok) return;
      const d = res.data || {};
      const me = d.me || {};
      const total = (d.list && d.list.length) || 1;
      const rows = d.list || [];
      let no = Number(me.rank) || 0;
      if (!no) {
        /* me.user_id 与 list 行 user_id 同口径（云端 _id），
           不能用 services.user.current().user_id（业务 id），两者永远匹配不上 */
        const myId = String(me.user_id || '');
        for (let i = 0; i < rows.length; i++) {
          if (String(rows[i].user_id || '') === myId) { no = Number(rows[i].rank) || (i + 1); break; }
        }
      }
      self.setData({
        rankNo: no > 0 ? no : 0,
        rankTitle: no > 0 ? ('本周热心榜 第 ' + no + ' 名') : '本周热心榜 · 暂未上榜',
        rankText: no > 0 ? ('热心榜 ' + no + '名') : '暂未上榜',
        rankCoins: me.coins || 0,
        rankBeatText: no > 0
          ? (' · 已超过 ' + Math.min(99, Math.round((1 - no / total) * 100)) + '% 的邻居')
          : ''
      });
    }).catch(function () {});
  },

  /** 订单三格计数（全部为装饰性数字，任一失败静默保持 0） */
  loadOrders: function (me) {
    const self = this;
    /* 社区闲置 = 我发布的闲置数 + 正在与他人交易的记录数（进行中 pending / 已完成 done，已取消不计），
       与「交易记录-社区闲置」列表口径一致；各路只取 total，到齐即合并显示 */
    this._statMineTotal = 0;
    this._statDealTotal = 0;
    const applyIdle = function () {
      self.setData({ statSwap: self._statMineTotal + self._statDealTotal });
    };
    services.goods.mine({ page: 1, pageSize: 1 }).then(function (res) {
      if (res && res.ok) {
        self._statMineTotal = (res.data && res.data.total) || 0;
        applyIdle();
      }
    }).catch(function () {});
    services.record.mine({ page: 1, pageSize: 1, status: 'pending' }).then(function (res) {
      if (res && res.ok) {
        self._statDealTotal += (res.data && res.data.total) || 0;
        applyIdle();
      }
    }).catch(function () {});
    services.record.mine({ page: 1, pageSize: 1, status: 'done' }).then(function (res) {
      if (res && res.ok) {
        self._statDealTotal += (res.data && res.data.total) || 0;
        applyIdle();
      }
    }).catch(function () {});
    /* 求物：我的求物帖数 */
    services.want.mine({ page: 1, pageSize: 1 }).then(function (res) {
      if (res && res.ok) self.setData({ statWant: (res.data && res.data.total) || 0 });
    }).catch(function () {});
    /* 礼品：柚币流水中 rule=exchange_gift 的兑换单数（V2-plan.2 起流水统一 rule 口径） */
    services.coin.log({ page: 1, pageSize: 100 }).then(function (res) {
      if (!res || !res.ok) return;
      const n = (res.data.list || []).filter(function (l) { return l.rule === 'exchange_gift'; }).length;
      self.setData({ statGift: n });
    }).catch(function () {});
  },

  /** 入口角标 */
  loadBadges: function () {
    const self = this;
    services.apply.countPending().then(function (res) {
      if (res && res.ok) self.setData({ applyCount: res.data || 0 });
    }).catch(function () {});
    services.favorite.count().then(function (res) {
      if (res && res.ok) self.setData({ favCount: res.data || 0 });
    }).catch(function () {});
    services.chat.unreadCount().then(function (res) {
      if (res && res.ok) self.setData({ unreadCount: res.data || 0 });
    }).catch(function () {});
  },

  /** services.runtime() 是同步函数，直接返回 util.ok({...}) */
  loadRuntime: function () {
    const res = services.runtime();
    const d = (res && res.data) || {};
    this.setData({
      showDevPanel: env.isDebugPanel(),
      apiMode: d.apiMode || config.API_MODE.MOCK,
      apiText: d.apiText || '本地模拟数据',
      apiModes: (d.apiModes && d.apiModes.length) ? d.apiModes : [config.API_MODE.MOCK],
      cloudReady: !!d.cloudReady,
      canResetData: d.canResetData !== false,
      identityText: d.identityMode === config.IDENTITY_MODE.HOST ? '宿主集成模式' : '独立模拟模式',
      moduleText: d.moduleSwitch === false ? '关' : '开'
    });
  },

  /* ---------------- 交互 ---------------- */

  /** 头像卡：已登录进 settings，未登录跳登录页 */
  onUserCard: function () {
    if (this.data.logged) {
      wx.navigateTo({ url: config.ROUTE.settings });
      return;
    }
    wx.navigateTo({ url: config.ROUTE.login });
  },

  /** 我的关注列表 */
  onFollows: function () {
    /* 第一阶段：数字照常展示，列表功能关闭（第二阶段把 FEATURE.FOLLOW_LIST 置 true 即恢复） */
    if (!config.FEATURE.FOLLOW_LIST) { util.toast('关注列表将在第二阶段开放'); return; }
    wx.navigateTo({ url: config.ROUTE.followList + '?type=follow' });
  },

  /** 我的粉丝列表 */
  onFans: function () {
    if (!config.FEATURE.FOLLOW_LIST) { util.toast('粉丝列表将在第二阶段开放'); return; }
    wx.navigateTo({ url: config.ROUTE.followList + '?type=fans' });
  },

  /** 找搭子本期不开放 */
  onDaziSoon: function () {
    util.toast('找搭子模块暂未开放');
  },

  onCell: function (e) {
    const key = e.currentTarget.dataset.key;
    const url = CELL_URL[key];
    if (!url) return;
    if (!this.data.logged && !OPEN_CELLS[key]) {
      wx.navigateTo({ url: config.ROUTE.login });
      return;
    }
    /* messages 为 tab 页，navigateTo 打不开，须 switchTab */
    if (key === 'chats') {
      wx.switchTab({ url: url });
      return;
    }
    wx.navigateTo({ url: url });
  },

  /** 热心邻居榜：原首页第三段，现独立页（入口保留在「我的」） */
  goHome: function () {
    if (!this.data.logged) {
      wx.navigateTo({ url: config.ROUTE.login });
      return;
    }
    wx.navigateTo({ url: config.ROUTE.rank });
  },

  /** 业主认证卡：未登录先去登录，已登录进上传缴费单页 */
  goOwnerVerify: function () {
    if (!this.data.logged) {
      wx.navigateTo({ url: config.ROUTE.login });
      return;
    }
    wx.navigateTo({ url: config.ROUTE.ownerVerify });
  },

  /**
   * 循环切换数据源：mock → cloud → mock。
   * 云开发未就绪时跳过 cloud，避免适配层静默回落 mock 造成「假切换」。
   */
  onToggleApi: function () {
    const self = this;
    const modes = this.data.apiModes;
    const idx = modes.indexOf(this.data.apiMode);
    let next = '';
    for (let i = 1; i <= modes.length; i++) {
      const cand = modes[(idx + i) % modes.length];
      if (cand === this.data.apiMode) continue;
      if (cand === config.API_MODE.CLOUD && !this.data.cloudReady) continue;
      next = cand;
      break;
    }
    if (!next) {
      util.toast('没有可切换的数据源');
      return;
    }
    util.loading('切换中');
    services.setApiMode(next).then(function (res) {
      util.hideLoading();
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '切换失败，请稍后重试');
        return;
      }
      util.toast((res.msg && res.msg !== 'success') ? res.msg : '已切换数据源');
      self.loadRuntime();
      services.config.reload().catch(function () {});
    }).catch(function () {
      util.hideLoading();
      util.toast('网络异常，请稍后重试');
    });
  },

  onResetData: function () {
    const self = this;
    util.confirm('将清空本地模拟数据并恢复初始种子数据，确定继续？').then(function (yes) {
      if (!yes) return null;
      util.loading('重置中');
      return services.resetData().then(function (res) {
        util.hideLoading();
        // mock 适配器 resolve 的是布尔 true，不是 { ok, msg }
        const raw = res && res.msg;
        util.toast((raw && raw !== 'success') ? raw : '演示数据已重置');
        self.loadUser();
        self.loadRuntime();
      });
    }).catch(function () {
      util.hideLoading();
      util.toast('网络异常，请稍后重试');
    });
  },

  /* ---------------- 半屏弹层 ---------------- */

  /** 头卡「分享」：转发邀请（对齐原型 shareSheet） */
  onShareTap: function () {
    this.setData({ shareShow: true });
  },

  onShareAction: function (e) {
    const channel = (e.detail && e.detail.channel) || '';
    this.setData({ shareShow: false });
    util.toast(channel === 'timeline' ? '已分享到朋友圈' : '已发送给朋友');
  },

  onSheetClose: function () {
    this.setData({ shareShow: false, confirmShow: false });
  },

  onLogout: function () {
    this.setData({
      confirmShow: true,
      confirmTitle: '退出登录？',
      confirmDesc: '退出后需要重新登录才能发布和申请，确定退出？'
    });
  },

  onLogoutConfirm: function () {
    this.setData({ confirmShow: false });
    services.user.logout().then(function (res) {
      util.toast((res && res.msg && res.msg !== 'success') ? res.msg : '已退出登录');
      wx.reLaunch({ url: config.ROUTE.index });
    }).catch(function () {});
  }
});
