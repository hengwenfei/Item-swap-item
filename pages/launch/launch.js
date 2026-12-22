/**
 * 启动页（P2 正式 splash）
 * dev-plan-v2 §3 P2：品牌闪屏 2.8s（可跳过）→ 进入 home。
 *
 * 审核合规（先逛后登）：未登录也放行进首页游客浏览，
 * 发布 / 点赞 / 评论 / 兑换等需要身份的操作在各自的入口做登录引导。
 *
 * 登录态经 services.bootstrap.boot({}) 幂等恢复（幂等保证后续页面的
 * boot 不会重复执行）。埋点 app_launch 静默上报，失败不阻塞主流程。
 *
 * 活动位：后台 configs.splash_activity 可配（JSON 字符串），格式：
 *   { "show": true, "icon": "🎉", "title": "标题", "sub": "副标题（可选）" }
 * 留空或 show=false 时不展示活动条，保持满屏品牌页。
 * 同样支持 slogan/subSlogan/tags 三个文案键的覆盖。
 *
 * 整屏背景图：后台 configs.splash_bg 存云存储 fileID（cloud://...）或 https URL，
 * 非空即铺满全屏并隐藏品牌区 / 活动条 / 立即进入按钮（文案由运营图自带），
 * 点击任意位置或等图加载完成 1.2s 后自动进首页。
 */
const config = require('../../core/config.js');
const cloud = require('../../core/cloud.js');
const store = require('../../core/store.js');
const services = require('../../services/index.js');

/** 原型 splash 停留时长（需求文档/index1.html：setTimeout 2800ms） */
const SPLASH_MS = 2800;
/** 整屏背景图加载完成后再停留的时长（运营图需要被看清） */
const BG_HOLD_MS = 1200;
/** 整屏背景图模式下开屏最长停留：等配置 / 等图都不超过它，避免卡在开屏 */
const BG_MAX_MS = 4000;

Page({
  data: {
    /** 默认文案；后台配置会覆盖 */
    slogan: '住同小区，上柚安觅',
    subSlogan: '远亲不如近邻 · 让社区更有温度',
    tags: '邻里互助 · 闲置循环 · 公益课堂',
    /** 整屏背景图（configs.splash_bg），非空时铺满并隐藏品牌区 */
    bg: '',
    /** 整屏背景图是否已加载完成：加载前保持白底，避免露出黄底闪一下 */
    bgLoaded: false,
    /** 配置是否已确定（成功或失败）：未确定前不渲染品牌区，避免先闪一帧再切整屏背景图 */
    cfgReady: false,
    act: { show: false, icon: '🎉', title: '', sub: '', image: '' }
  },

  onLoad: function () {
    cloud.track('app_launch', { scene: 'launch' });
    this._gone = false;
    this._cfgReady = false;
    this._cfgRef = null;
    this._t0 = Date.now();
    this._applyConfig();
    const self = this;
    /* 配置是服务端下发的：boot 除配置外还含身份/定位，整体可能晚于 2.8s 计时器。
       订阅运行时配置变更，配置一到就套用，避免整屏背景图本次启动被旧内容顶替 */
    this._offCfg = store.subscribe(function () {
      if (self._gone) return;
      const mc = store.getModuleConfig();
      const changed = self._cfgRef !== mc;
      self._cfgRef = mc;
      if (changed) self._applyConfig();
      /* 配置已确定：允许渲染品牌区（有整屏背景图时品牌区本来就不展示） */
      if (store.getRuntime().configLoaded && !self.data.cfgReady) {
        self.setData({ cfgReady: true });
      }
    });
    /* boot 幂等。首屏 onLoad 时远端配置通常还没回来（只有本地默认），
       回来后再补一次，splash_bg 才能本次启动就生效而不是下次 */
    this._boot = services.bootstrap.boot({}).then(function () {
      self._cfgReady = true;
      if (!self._gone) {
        self._applyConfig();
        /* 兜底：订阅若漏掉 configLoaded 通知，boot 完成即视为配置已确定 */
        if (!self.data.cfgReady) self.setData({ cfgReady: true });
      }
    });
    this._timer = setTimeout(this._go.bind(this), SPLASH_MS);
  },

  onUnload: function () {
    this._clearTimer();
    if (this._offCfg) {
      this._offCfg();
      this._offCfg = null;
    }
  },

  /** 「立即进入 ›」跳过等待 */
  onEnter: function () {
    this._go(true);
  },

  _clearTimer: function () {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  },

  /**
   * 从 store 读后台配置（configs.*）覆盖默认文案；
   * 启动期 config.getAll 可能尚未回来，失败静默保持默认。
   */
  _applyConfig: function () {
    const cfg = function (key, def) { return store.cfg(key, def); };
    const patch = {
      slogan: cfg('splash_slogan', this.data.slogan),
      subSlogan: cfg('splash_sub_slogan', this.data.subSlogan),
      tags: cfg('splash_tags', this.data.tags)
    };
    /* 配置已确定即允许渲染品牌区；未确定时只留黄底，避免闪一帧品牌页 */
    if (store.getRuntime().configLoaded) { patch.cfgReady = true; }

    /* splash_activity 是 JSON 字符串，解析失败静默降级为无活动 */
    const raw = cfg('splash_activity', '');
    if (raw) {
      try {
        const act = JSON.parse(raw);
        if (act && act.show && act.title) {
          patch.act = {
            show: true,
            icon: String(act.icon || '🎉'),
            title: String(act.title || ''),
            sub: String(act.sub || ''),
            /* 配图：云存储 fileID 或 https URL；空则回落 emoji 图标 */
            image: String(act.image || '')
          };
        }
      } catch (e) {
        /* 配置格式错误不阻塞启动 */
      }
    }
    /* 整屏背景图：非空即铺满并隐藏品牌区（wxml 按 bg 切换） */
    const bg = String(cfg('splash_bg', ''));
    if (bg) { patch.bg = bg; }
    this.setData(patch);
    if (bg !== this._bgLogged) {
      this._bgLogged = bg;
      /* 真机排查用：能打印出 fileID 说明本次启动已拿到后台配置 */
      console.log('[launch] splash_bg=' + (bg || '(未配置)'));
    }

    /* 首次拿到背景图：把固定 2.8s 换成「等图 load」，总长不超过 BG_MAX_MS */
    if (bg && !this._bgHeld) {
      this._bgHeld = true;
      this._clearTimer();
      this._timer = setTimeout(this._go.bind(this), this._leftTo(BG_MAX_MS));
    }
  },

  /** 距 onLoad 已过的时长扣掉后剩余的等待时间（至少留 600ms，防止配置来得太晚直接跳走） */
  _leftTo: function (totalMs) {
    return Math.max(600, totalMs - (Date.now() - (this._t0 || 0)));
  },

  /** 背景图加载完成：再停留 BG_HOLD_MS 后进首页（受 BG_MAX_MS 总时长约束） */
  onBgLoad: function () {
    if (this._gone || !this.data.bg) { return; }
    this.setData({ bgLoaded: true });
    this._clearTimer();
    const hold = Math.min(BG_HOLD_MS, this._leftTo(BG_MAX_MS));
    this._timer = setTimeout(this._go.bind(this), hold);
  },

  /** 背景图加载失败（fileID 失效 / 云存储无读权限）：回退黄底品牌页，按常规时长进首页 */
  onBgError: function () {
    if (this._gone) { return; }
    this.setData({ bg: '', bgLoaded: false });
    this._clearTimer();
    this._timer = setTimeout(this._go.bind(this), SPLASH_MS);
  },

  /**
   * 进首页。
   * @param {Boolean} skipWait 用户点「立即进入」时为 true，不等待配置
   *
   * 配置未回来时先不跳：否则开屏只能渲染默认文案/历史活动条图，
   * 后台配好的整屏背景图本次启动就被跳过。最多等到 BG_MAX_MS。
   */
  _go: function (skipWait) {
    const waited = Date.now() - (this._t0 || 0);
    if (!this._gone && !skipWait && !this._cfgReady && waited < BG_MAX_MS) {
      this._clearTimer();
      this._timer = setTimeout(this._go.bind(this), BG_MAX_MS - waited);
      return;
    }
    this._clearTimer();
    if (this._gone) return;
    this._gone = true;
    /* boot 失败（云函数超时 / 网络异常）也必须放行进首页：
       游客可浏览 + 本地默认配置兜底，宁可降级也不能卡死在开屏页。
       云调用在 boot 内部均有独立容错，这里兜的是整链 reject 的极端情况。 */
    const enter = function () {
      wx.reLaunch({
        // 审核合规：未登录不再强制进注册页，一律放行进首页游客浏览；
        // 注册页入口保留在「我的」页与各登录守卫跳转
        url: config.ROUTE.home
      });
    };
    this._boot.then(enter).catch(function (e) {
      console.error('[launch] boot 失败，降级进首页', e && (e.message || e));
      enter();
    });
  }
});
