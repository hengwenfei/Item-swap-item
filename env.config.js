/**
 * 统一环境配置（唯一事实源）
 *
 * 切换环境只需改下方 ACTIVE_ENV 一个字符串，然后执行：
 *     node scripts/apply-env.js
 * 该脚本会把 appid 同步进 project.config.json，并校验 core/env.js 的兜底配置是否一致。
 *
 * 为什么需要脚本：project.config.json 是微信开发者工具直接读取的静态 JSON，
 * 无法从 JS 求值，appid 只能由脚本写入。
 *
 * ⚠️ 兜底同步：core/env.js 内有一份 FALLBACK 常量，用于 app.js 注入 globalData
 *    之前的早期加载时序。它由 apply-env.js 自动从 prod 段改写，无需手工维护；
 *    执行 `node scripts/apply-env.js --check` 可校验是否已漂移。
 *
 * 关于微信云托管（cloudRunEnv / cloudRunService）：本项目**不使用**，故不设该字段。
 *   · 管理后台 admin-web 走云开发「静态网站托管」+ @cloudbase/js-sdk 直连云函数（dev-plan-v2 §1.1）
 *   · 业务后端走云函数，复用 youanmi 参考实现已有的 9 个函数，无需自建 HTTP 服务与备案域名
 *   唯一可能需要云托管的场景：云数据库 watch() 并发超配额、需要一个常驻容器跑真 WebSocket
 *   （dev-plan-v2 R1 的降级触发条件）。届时再加回 cloudRunEnv / cloudRunService 两个字段，
 *   并在 core/env.js 补一个 callContainer(path, {method, data, header}) 封装即可。
 */

/** 当前生效环境：dev | prod */
const ACTIVE_ENV = 'prod';

const ENVIRONMENTS = {
  dev: {
    label: '开发环境',
    /** 小程序 AppID（需与 project.config.json 的 appid 一致） */
    appid: '',
    /** 云开发环境 ID；留空则适配层自动回落本地 mock */
    cloudEnv: '',
    cloudTraceUser: true,
    /** 管理后台访问地址（云开发静态网站托管，非云托管） */
    adminWebUrl: '',
    /** 默认数据源：mock | cloud */
    defaultApiMode: 'mock',
    /** 是否展示「我的-运行模式（开发调试）」并允许切换数据源；仅开发环境开启 */
    debugPanel: true
  },

  prod: {
    label: '生产环境',
    appid: 'wxcac38b1bda7063ab',
    cloudEnv: 'cloud1-d9gkbz6qaccc54044',
    cloudTraceUser: true,
    /** 管理后台访问地址：云开发「静态网站托管」默认域名（envId-appId.tcloudbaseapp.com，已备案免申请） */
    adminWebUrl: 'https://cloud1-d9gkbz6qaccc54044-1517488180.tcloudbaseapp.com/',
    /**
     * 已切 cloud：云函数已部署到 cloud1-d9gkbz6qaccc54044，正常内容机审通过即上线。
     * 生产 debugPanel=false：即使 storage 里残留 mx_api_mode=mock（历史调试值），
     * resolveApiMode 也会忽略它并固定读云端；需要联调时把 ACTIVE_ENV 切到 dev。
     */
    defaultApiMode: 'cloud',
    /** 生产关闭调试面板：隐藏「运行模式」卡，并发版后忽略 ?api= 与本地残留的 mock 覆盖 */
    debugPanel: false
  }
};

const active = ENVIRONMENTS[ACTIVE_ENV] || ENVIRONMENTS.prod;

module.exports = {
  ACTIVE_ENV: ACTIVE_ENV,
  ENVIRONMENTS: ENVIRONMENTS,

  label: active.label,
  appid: active.appid,
  cloudEnv: active.cloudEnv,
  cloudTraceUser: active.cloudTraceUser,
  adminWebUrl: active.adminWebUrl,
  defaultApiMode: active.defaultApiMode,

  /** 是否已配置云开发环境；运行时还需叠加 wx.cloud 可用性判断 */
  isCloudEnabled: !!active.cloudEnv
};
