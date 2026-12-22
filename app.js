/**
 * 主包入口。
 *
 * 职责：
 * 1. 读取统一环境配置（env.config.js）并注入 globalData，供分包降级读取
 * 2. 初始化微信云开发
 * 3. 维护全局登录态与当前小区
 *
 * 说明：dev-plan-v2 §0 决策 D1 已落地——置换页提升为主包页、放弃 independent 分包，
 *      本文件是全局唯一入口。core/env.js 仍保留 FALLBACK 兜底，用于 app.js 注入失败
 *      （如极早期页面或异常路径）时的降级读取。
 */
const envConfig = require('./env.config');
const store = require('./core/store');
const share = require('./utils/share');

App({
  globalData: {
    appName: '柚安觅',
    /** 统一环境配置快照，分包与适配层从这里取 appid / cloudEnv / 云托管服务名 */
    envConfig: envConfig,
    cloudEnv: envConfig.cloudEnv,
    cloudReady: false,
    userInfo: null, // { _id, nickName, avatarUrl, role, coins, realVerified, comms[], cur }
    role: 'base',   // base 基础用户 | owner 实名业主 | host 社区主理人 | admin 平台管理员
    coins: 0,
    cur: '',        // 当前小区，内容按小区隔离
    comms: [],      // 已加入小区，最多 3 个
    /** 邀请归因暂存（V2-plan.2）：{ inv, s, _sig }，由 utils/share.js#parse 写入 */
    ref: null
  },

  onLaunch: function (options) {
    const cloudOk = this.initCloud();
    /* 生产环境：启动即锁定 env.config.js 的数据源（cloud），不等 bootstrap 下发。
       原因：分享卡片冷启动会直达详情页（资讯/动态/闲置/求物等），这些页面不执行
       bootstrap，若沿用运行时默认值 mock，就会去本地种子库查云端数据，
       表现为「内容不存在或已删除」，而先打开首页再点分享又正常。
       开发环境（debugPanel=true）保持原逻辑，仍可由 bootstrap / 调试面板切换。 */
    const activeEnv = envConfig.ENVIRONMENTS[envConfig.ACTIVE_ENV] || {};
    if (!activeEnv.debugPanel) {
      store.setRuntime({ apiMode: envConfig.defaultApiMode });
    }
    /* 生产环境云端不可用：直接阻断提示，不降级 mock（否则线上会展示演示数据） */
    if (!cloudOk && !envConfig.debugPanel) {
      wx.showModal({
        title: '服务暂时不可用',
        content: '云服务连接失败，请检查网络后重新打开小程序。',
        showCancel: false
      });
    }
    /* 分享 / 渠道码进入：解析 query 的 inv / s 做归因（静默，不阻断启动） */
    share.parse(options);
  },

  onShow: function (options) {
    /* 热启动带新进入参数（会话内点开新分享链接）时补归因；同参数串会话内去重 */
    share.parse(options);
  },

  /** 初始化云开发；未配置环境 ID 或基础库不支持时返回 false（生产由 onLaunch 阻断提示） */
  initCloud: function () {
    if (this.globalData.cloudReady) { return true; }
    if (!envConfig.cloudEnv) {
      console.warn('[app] 未配置云开发环境 ID（env.config.js）');
      return false;
    }
    if (!wx.cloud) {
      console.warn('[app] 当前基础库不支持云开发');
      return false;
    }
    try {
      wx.cloud.init({ env: envConfig.cloudEnv, traceUser: envConfig.cloudTraceUser });
      this.globalData.cloudReady = true;
      console.log('[app] 云开发已初始化：' + envConfig.label + ' / ' + envConfig.cloudEnv);
      return true;
    } catch (e) {
      console.error('[app] 云开发初始化失败', e);
      return false;
    }
  }
});
