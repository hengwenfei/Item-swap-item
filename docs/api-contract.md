# 社区邻里置换模块 · 云函数接口契约

> 版本 V2.0（2026-10-23）｜ 依据 [dev-plan-v2.md](file:///d:/practise/Item-Item_swap/docs/dev-plan-v2.md) §0 决策 D1（主包页）/ D2（微信云开发）重写
> 前版 V1.4 的 REST 八章契约整体降级为**附录 A 归档**（`adapters/remote/` 已删除，REST 通路不再部署）
> 事实源：[adapters/cloud/index.js](file:///d:/practise/Item-Item_swap/adapters/cloud/index.js)（ROUTES 路由表）· [cloudfunctions/_shared/lib.js](file:///d:/practise/Item-Item_swap/cloudfunctions/_shared/lib.js)（公共运行时）· `cloudfunctions/*/`（各 action 实现）
> 集合字段与索引：[cloud-collections.md](file:///d:/practise/Item-Item_swap/docs/cloud-collections.md)（取代已废弃的 db-schema.sql）

---

## 一、概述

| 项 | 说明 |
| --- | --- |
| 模块定位 | 小区邻里之间的闲置物品置换与求物撮合，仅提供信息展示与撮合，不参与实物交割 |
| 交付形态 | **主包页 + `subpackage_me` 普通分包**（D1：原独立分包 `subpackage_exchange` 放弃 `independent`，`core/services/adapters/styles/components` 提升为根级共享代码） |
| 页面路由 | 见 [core/config.js](file:///d:/practise/Item-Item_swap/core/config.js) 的 `ROUTE` 常量：主包 26 页（`pages/launch`、`pages/register`、`pages/swap-*`、`pages/chat` 等 P0-P2 历史链路 + P3 起新增的 `pages/home` / `pages/neighbor` / `pages/messages` / `pages/publish-*` / P5 的 `pages/dazi-detail` 等）+ `subpackage_me` 分包 13 页；`ROUTE` 与 app.json 由 check-paths 脚本守卫双向对齐 |
| 接口调用方 | 仅 `services/*.service.js` 经 [adapters/index.js](file:///d:/practise/Item-Item_swap/adapters/index.js) 分发调用，页面禁止直连适配层与云函数 |
| 接口总量 | **140 个客户端 action**，由 **11 个客户端云函数**承载（login 5 / user 23 / post 42（含 feed 6）/ review 23（P9 起含 feed 2）/ msg 15 / admin 10 / banner 1 / news 4 / coin 4 / dazi 8 / invite 5）；`track` 整函数为服务端专用（track.report/act/trade 三个写入口由 `utils/action.js` 直调），`coin` / `banner` / `news` / `admin` 的管理端与服务端互调 action 亦为专用（见第八章）。P9 增 `feed.listPendingAudit` / `feed.audit` 2 个（review 承载，动态人工复核链路）；V2-plan.2 增 `user.touch` 1 个（login 承载，每日签到冷启动）与 invite 域 5 个（`invite.myCode` / `shareCreate` / `shareView` / `resolve` / `bind`，邀请裂变全链路）；登录改造增 `user.sendSmsCode` / `user.loginByWechat` 2 个（login 承载，真实短信验证码登录 + 微信一键取号登录） |
| 后端形态 | 微信云开发：12 个云函数 + 31 个集合 + 云存储（D2，V2-plan.2 新增 invite 云函数与 6 集合；登录改造新增 `sms_codes` 短信验证码集合） |
| 一期范围 | 管理后台 `admin-web` 为 dev-plan-v2 P9 交付物；admin 域 10 个 action 已实现并冻结契约 |

### 1.1 三维正交运行模式

| 维度 | 取值 | 含义 |
| --- | --- | --- |
| `identityMode` | `simulate` | 独立模拟模式：模块内简易微信授权登录，身份自持 |
| | `host` | 集成模式：身份由宿主 app 经 `app.globalData` 注入（D1 后不再依赖页面 query 传参） |
| `apiMode` | `mock` | 本地 Mock 数据层（wx Storage 持久化 + 种子数据） |
| | `cloud` | 微信云开发：云函数 + 云数据库（生产默认） |
| `pushMode` | `auto` | 自动选择实时通道（mock 走本地通道，cloud 走 watch，不可用降级轮询） |
| | `watch` | 强制实时通道，失败仍降级轮询 |
| | `poll` | 完全禁用实时通道，只用页面级增量轮询 |

- 开发自测 = `simulate` + `mock`；正式上线 = `host` + `cloud`
- 页面侧零感知：`services` 门面在两种 `apiMode` 下签名与返回结构完全一致

### 1.2 mock 与 cloud 的强一致约束

[adapters/mock/index.js](file:///d:/practise/Item-Item_swap/adapters/mock/index.js) 与 [adapters/cloud/index.js](file:///d:/practise/Item-Item_swap/adapters/cloud/index.js) 必须**同名、同参数顺序、同返回结构**。

- `adapters/index.js` 以「遍历 mock 的方法名、运行时再取当前实现」生成包装函数，任何一侧缺方法都会报 `接口未实现(5000)`
- 一致性由两道脚本守卫：`scripts/check-adapter-parity.js`（方法名 + 参数个数断言）、`scripts/check-cloud-routes.js`（140 action 与云函数 handler 双向对齐 + 同一份种子数据做 mock↔cloud 结果比对）
- cloud 模式下若云开发未就绪（未配 `cloudEnv` / 基础库过旧）：联调期（`debugPanel=true`）适配层**回落 mock 并只告警一次**，不让模块瘫痪；生产环境（`debugPanel=false`）**不回落**，统一由 `core/cloud.js` 返回「云开发不可用」，启动时 `app.js` 弹窗阻断，避免线上展示演示数据

---

## 二、通用约定

### 2.1 调用形态（event 契约）

客户端统一经 [core/cloud.js](file:///d:/practise/Item-Item_swap/core/cloud.js) 的 `call(fnKey, action, data)` 触发：

```js
wx.cloud.callFunction({
  name: 'post',                    // config.CLOUD.fn 映射的真实函数名
  data: { action: 'goods.create', kind: 'goods', data: { ... } }
})
```

| 项 | 约定 |
| --- | --- |
| action 形态 | `'<group>.<method>'`，如 `user.getCredit`。带 group 前缀是因为多个 group 复用同一云函数（post 同时承载 goods/want/apply/record，方法名会撞车） |
| 参数传递 | `adapters/cloud/index.js` 的 ROUTES 表把门面方法的**位置参数按声明名转为具名字段**；`undefined` 的参数不写入 event，避免云函数把「未传」误判为「传了 null」 |
| kind 注入 | `goods.*` / `want.*` 两组 action 的 event 额外带 `kind: 'goods' \| 'want'`，云函数无需从 action 反解 |
| 超时 | **15000 ms**（`config.CLOUD.timeout`），客户端 `withTimeout` 保护，超时按 `SYSTEM_ERROR` 返回明确文案，页面 loading 不会悬挂 |
| 失败语义 | `call()` **永不 reject**，失败一律以 `{ ok: false, ... }` 携带可行动文案返回（未部署 / 执行异常 / 超时 / 环境无效分类提示） |
| 环境就绪 | [core/env.js](file:///d:/practise/Item-Item_swap/core/env.js) 从根目录 `env.config.js` 解析 `cloudEnv`；`wx.cloud.init` 成功且基础库支持才算就绪 |

**group → 云函数归属**（`config.CLOUD.fn` 共 11 键，客户端 ROUTES 走其中 9 个；`dazi` / `track` 为服务端专用云函数，见第八章）：

| group | 云函数 | 承载 action |
| --- | --- | --- |
| `user`（档案·社区·关注域 11 个） | user | getById · listByIds · syncFromHost · update · agreeDisclaimer · listCommunities · bindComms · checkControl · getCredit · getUserHome · toggleFollow |
| `user`（登录 4 个） | login | sendSmsCode · loginByWechat · loginByPhone · loginByPassword |
| `user`（管控台 4 个） | admin | control · releaseControl · listControls · listUsers |
| `config` | admin | getAll · get · set · setMany · listRaw · resetDefault |
| `goods.*` / `want.*` | post 10 个 / review 4 个（各 kind） | 见 4.3 |
| `apply` | post | 10 个 |
| `record` | post | 6 个 |
| `evaluate` | user 5 个 / review 3 个 | 见 4.6 |
| `report` | review | 6 个 |
| `favorite` | user | 4 个 |
| `chat` | msg | 15 个 |
| `banner` | banner | `list`（见 4.11） |
| `news` | news | `list` · `detail` · `submit`（见 4.12） |
| `feed` | post | 6 个（见 4.13） |
| `gift` / `coin` | coin | `gift.list` + `rank` · `exchange` · `log`（见 4.14） |

### 2.2 返回包裹结构

云函数侧统一返回（`_shared/lib.js` 的 `ok()` / `fail()`）：

```json
{ "ok": true, "code": 0, "data": {}, "msg": "success" }
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `ok` | Boolean | 成功与否；`core/cloud.js` 优先按它判定，不再依赖 HTTP 状态码 |
| `code` | Number | `0` 成功；非 0 见第三章错误码表 |
| `data` | Any | 业务数据；成功时可为对象、数组或基本类型，缺省归一为 `null` |
| `msg` | String | 提示文案，前端在 `code != 0` 时可直接 toast |

**云函数侧书写硬约定**（`createApp` 靠返回值形态分发，混用会出错）：

- handler 只返回**纯数据**（成功）或 `throw lib.biz(code, msg)`（失败）
- 不要在 handler 里 `return fail(...)`：`createApp` 以「返回值是否带不可枚举 `wrapped` 标记」区分包装对象与业务数据，恰好带 `ok` 字段的业务对象会被误判
- 兼容 `{ ok, code, data, msg }` 与 `{ code, data, msg }` 两种返回形状（`core/cloud.js` 的 `normalizeResult` 都能归一）

**云函数 HTTP 风格码映射**（`core/cloud.js` 的 `CODE_MAP`，模块自有业务码直接透传，其余按此表收敛）：

| 云函数返回 code | 归一为业务码 | 常量 |
| --- | --- | --- |
| 400 | 1001 | PARAM_INVALID |
| 401 | 1002 | NOT_LOGIN |
| 403 | 1003 | NO_PERMISSION |
| 404 | 2001 | NOT_FOUND |
| 409 | 4003 | DUPLICATE |
| 422 | 4001 | STATE_INVALID |
| 423 | 4004 | CONTROLLED |
| 429 | 4002 | LIMIT_EXCEED |
| 500 | 5000 | SYSTEM_ERROR |
| 503 | 4005 | MODULE_CLOSED |
| 其它未知值 | 5000 | SYSTEM_ERROR |

### 2.3 身份与权限（服务端强制）

**身份一律服务端可信**：`_shared/lib.js` 的 `buildCtx` 从 `cloud.getWXContext().OPENID` 取当前微信身份。event 里客户端传来的 `userId` / `operatorId` 只用于「查别人」，**不用于「证明我是谁」**。

| 上下文方法 | 行为 |
| --- | --- |
| `ctx.loadUser()` | 按 `_openid` 反查 `users` 行，未建档返回 `null`（单次调用内缓存） |
| `ctx.needUser()` | 未登录 / 未建档抛 `NOT_LOGIN(1002)` |
| `ctx.needRole(...)` | 角色白名单校验，未命中抛 `NO_PERMISSION(1003)` |
| `ctx.needAdmin()` | 管理员校验（审核台、管控台、后台配置写），非管理员抛 `NO_PERMISSION` |

补充约束（dev-plan-v2 §2.3，云函数侧强制）：

- **admin 域全部 action 需管理员权限**；`operator_id` 统一由 OPENID 反查获得，event 中的伪造值一律忽略，落库与操作日志记录管理员本人身份
- **config 公开读 / 管理员写**：`config.getAll` / `config.get` 无需登录，写操作（set / setMany / resetDefault）需管理员
- **柚币统一记账**：任何业务云函数**禁止直接改 `users.coins`**，一律经 `_shared/lib.js` 的 `grant()` / `spend()` 转发到 `coin.grant` / `coin.spend` 规则引擎（V2-plan.2 D6：**只允许引用规则键、禁写死 delta**，数值读 `coin_rules`；旧 `reward()` 转发 `coin.reward` 为废弃兼容层，仅存量通道保留）。coin 云函数是全项目唯一记账出口，且拒绝小程序端直调
- 前端隐藏不算数：role 判定、内容归属校验全部在云函数内执行

### 2.4 分页结构

所有列表 action 统一返回：

```json
{ "list": [], "total": 0, "page": 1, "pageSize": 20, "hasMore": false }
```

| 字段 | 说明 |
| --- | --- |
| `hasMore` | `(page - 1) * pageSize + list.length < total` |
| 默认 pageSize | 20（`LIMITS.PAGE_SIZE`）；**IM 会话列表默认 50** |
| 越界处理 | `page < 1` 视为 1，`pageSize < 1` 视为 20 |

> 例外：`evaluate.listByRecord` 与 `record.getByApply` 返回**单个对象、数组或 null**，不分页。

### 2.5 其它约定

- **时间**：全部为 `Date.now()` 毫秒时间戳（number）。`0` 表示未设置；云数据库**不存 Date 对象**（`lib.add` / `lib.patch` 统一写毫秒数）
- **空值**：字符串字段一律用空串 `''`，不用 `null`；图片/标签数组用 `[]`
- **布尔**：持久化用 `0/1`，部分派生字段（如 `from_evaluated`）在返回体中转为布尔
- **金额**：number，单位元（云数据库为文档型存储，原 MySQL `DECIMAL(10,2)` 语义收敛为 `lib.round2` 两位小数）
- **坐标**：GCJ-02，`longitude` / `latitude`，保留 6 位小数
- **图片**：集合字段按云存储 fileID 设计（见 [cloud-collections.md](file:///d:/practise/Item-Item_swap/docs/cloud-collections.md)）；一期上传链路（`core/upload.js`）为 simulate 本地持久化 / host 宿主上传接口两分支，cloud 模式的 `wx.cloud.uploadFile` 直传随 P3+ 页面接入
- **集合字段口径**：以 [cloud-collections.md](file:///d:/practise/Item-Item_swap/docs/cloud-collections.md) 为准（字段名与云函数代码逐字一致），本文档不再复述字段清单

---

## 三、错误码总表

来源：[core/errcode.js](file:///d:/practise/Item-Item_swap/core/errcode.js)（客户端）与 `cloudfunctions/_shared/codes.js`（云函数侧，由 `sync-cloud-lib.js` 保持同源）

| code | 常量名 | 默认 msg | 典型触发场景 |
| --- | --- | --- | --- |
| 0 | `OK` | — | 成功 |
| 1001 | `PARAM_INVALID` | 参数有误，请检查后重试 | 必填缺失、枚举非法、长度超限、评分不在 1~5 |
| 1002 | `NOT_LOGIN` | 请先登录 | `ctx.needUser` 未建档（OPENID 无 users 行） |
| 1003 | `NO_PERMISSION` | 无权操作该内容 | 非交易双方确认成交、非发布者审核、越权访问他人会话、非管理员调 admin 域 |
| 2001 | `NOT_FOUND` | 内容不存在或已被删除 | 帖子/工单/记录/会话不存在或已删除 |
| 3001 | `RISK_BLOCKED` | 内容存在违规信息，已被拦截 | 发布/评价/申请留言命中违禁词或微信内容安全（`msgSecCheck`）未通过；IM 消息命中引流规则 |
| 3002 | `AUDIT_REJECT` | 内容审核未通过 | 访问已驳回内容的详情 |
| 4001 | `STATE_INVALID` | 当前状态不支持该操作 | 状态机不允许（如对已协商中的帖子发起申请、超 7 天评价期） |
| 4002 | `LIMIT_EXCEED` | 已超出数量上限 | 今日发布数达上限（`data: { used, limit }`）、图片超张数 |
| 4003 | `DUPLICATE` | 请勿重复操作 | 重复申请同一帖子、重复评价同一笔交易 |
| 4004 | `CONTROLLED` | 账号已被限制，暂时无法操作 | 用户处于 `effective` 管控期 |
| 4005 | `MODULE_CLOSED` | 模块维护中，暂时无法使用 | 配置 `module_switch = 0` 或小区不在灰度名单 |
| 5000 | `SYSTEM_ERROR` | 系统繁忙，请稍后再试 | 云函数未捕获异常、响应不符合约定、调用超时 |

**客户端本地失败归一**（`core/cloud.js`，云函数无需实现）：

| 情况 | 归一结果 |
| --- | --- |
| 云函数未部署（FUNCTION_NOT_FOUND） | `{ ok: false, code: 2001 }` + msg「云函数 xxx.yyy 未部署，请在云开发控制台上传该函数」 |
| 执行异常 / 环境无效 / 调用超时 / wx.cloud reject | `{ ok: false, code: 5000 }` + msg 附执行位置与行动指引（核对 env.config.js / 上传函数 / 超时阈值） |
| 云函数无返回值 | `{ ok: false, code: 5000 }`「云函数 xxx.yyy 无返回值」 |

> 业务错误优先在 `data` 中携带上下文。例如 `LIMIT_EXCEED` 返回 `{ used: 5, limit: 5 }`，`RISK_BLOCKED` 返回 `{ reason: '命中引流规则：手机号' }`，前端会把 `reason` 展示给用户。

---

## 四、140 个客户端 action 明细

> 每节表格的「event 参数」列即 [adapters/cloud/index.js](file:///d:/practise/Item-Item_swap/adapters/cloud/index.js) ROUTES 声明的具名字段；`payload` / `query` / `data` 等对象参数的内部字段见各小节。⚠️ 标注 = 需管理员权限（admin-web 后台使用）。

### 4.1 user · 用户域

对应门面：`services.user.*`。23 个 action 分属 user / login / admin 三个云函数（user 云函数另承载 evaluate 域 5 个与 favorite 域 4 个，分别见 4.6 / 4.8，故按云函数统计 user 承载 23 个）。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `user.getById` | user | `userId` | 用户详情（脱敏，不含 phone/password，他人档案只出 `phone_mask`） |
| `user.listByIds` | user | `ids` | 批量取用户，返回数组 |
| `user.sendSmsCode` | login | `phone` | 下发短信验证码（见 4.1.7）。限频：同号 60s 一次、每日 10 次，超限 `LIMIT_EXCEED`；返回 `{ mock, seconds, daily }`，`mock=true` 表示未配腾讯云凭证走了降级发送 |
| `user.loginByWechat` | login | `payload` | 微信一键取号登录（见 4.1.8）。`payload.code` 来自 `<button open-type="getPhoneNumber">`，服务端经 `openapi.phonenumber.getPhoneNumber` 解出真实号码后建档；授权失败 / code 过期一律 `PARAM_INVALID` 并引导改用验证码登录 |
| `user.loginByPhone` | login | `payload` | 手机号 + 验证码登录（payload 结构见 4.1.2） |
| `user.loginByPassword` | login | `account`, `password` | 账号密码登录（account 可为手机号或昵称） |
| `user.touch` | login | — | 每日签到冷启动入口（V2-plan.2 D6）：login 云函数经 `lib.touch` 转发 `coin.touch`，维护 `users.activeDates` 并按规则引擎发放 `daily_login +2`（当日首次）/ `active7 +20`（连续 7 天）；返回 `{ date, streak, daily_login, active7 }`，签与不签都不拦登录主流程 |
| `user.syncFromHost` | user | `payload` | host 模式同步宿主用户资料（建档时 `_id` 复用宿主 `host_user_id`） |
| `user.update` | user | `userId`, `patch` | 更新用户资料，patch 为部分字段 |
| `user.agreeDisclaimer` | user | `userId` | 勾选发布免责声明；幂等，写 `agree_disclaimer=1` + `agree_time` |
| `user.checkControl` | user | `userId` | 查询管控状态，返回 `{ controlled, control }` |
| `user.getCredit` | user | `userId` | 信用概览，见 4.1.1 |
| `user.listCommunities` | user | `query` | 小区检索（公开读）：关键词 / 经纬度定位 / 区县 / `ids` 批量反查 + 分页，见 4.1.6 |
| `user.bindComms` | user | `comms` | 绑定小区（需登录），见 4.1.4 |
| `user.submitVerify` | user | `payload` | 提交实名认证（P7）。`payload: { real_name, id_card, building_room }`。**前期自动审核口径：身份证过 GB11643 / ISO 7064 MOD 11-2 校验位强校验即直接 `verify_status=2 + verified=1 + role 提为 'owner'`，不做真实性核验、不人工审核**，并当场经 `lib.grant` → `coin.grant` 发规则 `verify` 奖励（返回行带 `rewarded` / `coins`）。校验不过 `PARAM_INVALID`；已实名或有存量待审申请时重复提交被 `STATE_INVALID` 拦截。出参经 `safeUser` 脱敏（删 `id_card`，留 `id_card_mask`） |
| `user.listVerify` | user | `query` | ⚠️ 实名人工处置队列（P7）。`query: { page, pageSize, status? }`，默认 `verify_status=1`。**自动审核后提交链路不再产生待审行，本队列常态为空，只承载存量/历史数据与后台录入行**。行含 `real_name / id_card（原文，仅此队列下发）/ building_room / phone_mask`，页面渲染一律脱敏 |
| `user.auditVerify` | user | `payload` | ⚠️ 实名人工处置结论（P7，仅对存量待审行生效；目标非 `verify_status=1` 时 `STATE_INVALID`）。`payload: { user_id, pass, remark? }`：通过 → `verify_status=2 + verified=1 + role 提为 'owner'`（**P9 起目标为 host / 管理员时保留原 role，实名不覆盖任命身份**，`verified=1` 才是实名判据）+ V2-plan.2 D6 起经 `lib.grant` → `coin.grant` 发规则 `verify` +20（once 防重发，数值读 `coin_rules` 后台可配，`ref_id='verify_<user_id>'` 幂等——`submitVerify` 已发过则此处 `rewarded=false`），返回行带 `rewarded`；驳回须带 `remark`（写 `verify_remark`，`verify_status=3`，用户修正后重提即自动通过） |
| `user.control` | admin | `payload` | ⚠️ 下管控，payload 见 4.1.3 |
| `user.releaseControl` | admin | `payload` | ⚠️ 解除管控，payload `{ control_id, release_remark }`；operator 由 OPENID 反查 |
| `user.listControls` | admin | `userId` | ⚠️ 管控记录列表（全局惰性过期：全量扫描管控记录并顺手刷过期态，避免单用户查询导致他人到期记录显示异常） |
| `user.listUsers` | admin | `query` | ⚠️ 用户列表，query 分页参数 |
| `user.getUserHome` | user | `userId` | 邻居主页档案 + 四格数据 + 趣味标签 + 关注态（P3，见 4.1.5） |
| `user.toggleFollow` | user | `userId` | 关注/取消关注 toggle（P3，见 4.1.5） |

#### 4.1.1 `user.getCredit` 返回结构

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | String | 用户ID |
| `score` | Number | 收到评价的平均分，保留 2 位；**无评价时为 0** |
| `count` | Number | 收到的有效评价条数（**字段名是 `count`，不是 `creditCount`**） |
| `credit` | String | `good` 信用良好 / `violation` 有违规记录 / `limited` 已被限制 |
| `creditText` | String | `credit` 的中文文案 |
| `violation_count` | Number | 历史管控记录数 |
| `good_rate` | Number | 好评率百分比（评分 ≥4 占比），无评价时为 0 |

判定顺序：存在 `effective` 管控 → `limited`；否则有历史管控记录，或**有评价且均分 < 4** → `violation`；否则 `good`。

> 无评价（`count === 0`）不判违规：score 为 0 不参与均分判定，`credit = good`。展示层在 `count === 0` 时显示「暂无交易评价」并置灰标签（evaluate-list 已实现）。

#### 4.1.2 `user.loginByPhone` payload

`{ phone, code, nickName?, avatar? }`。**mock 模式**固定验证码 `123456`；**cloud 模式**验证码由 `user.sendSmsCode`（4.1.7）经腾讯云 SMS 下发、服务端查 `sms_codes` 核对，通过即置 `used=1`（一码一次），核对不过一律 `PARAM_INVALID` 且不产生任何档案写入。手机号唯一性由应用层 `assertPhoneFree` 校验。返回 `{ user, isNew }`，`user` 内含 `token`（模拟态 token；cloud 模式身份实质由 OPENID 承载，token 仅作透传字段）。

#### 4.1.3 `user.control` payload

`{ user_id, type, reason, days, report_id? }`。`type` ∈ `limit_publish`（天数取 `days`）/ `ban`（永久）；写入 `user_controls`，operator 由 OPENID 反查，忽略 payload 中的伪造值。

#### 4.1.4 `user.bindComms` 绑定小区

event 参数 `comms`：小区 id 数组。约束（双侧一致校验）：

- 去重去空后 **最少 1 个、最多 3 个**（`LIMITS.MAX_COMMUNITIES`），违反返回 `PARAM_INVALID`；
- 每个 id 必须存在于 `communities` 集合（mock 侧为 `mock-data/communities.js` 的 `LIST`，即 `seed.COMMUNITIES`），否则返回 `PARAM_INVALID`。校验走 `id` 的 `_.in` 精确查，**不是**全量拉回来比对（小区 1w 条会撞 `findAll` 的 1000 条上限，导致真实小区被误判为不存在）；
- 写 `users.comms = comms` 且 `community_id = comms[0]`（数组首位即当前小区，community-add 页「加入」会把新小区置顶实现切换语义）；
- 成功返回脱敏后的最新用户行（`safeUser`）。

调用方：`services.user.bindComms(comms)`（requireLogin 后透传，成功后持久化用户）；注册第 3 步与 community-add 页共用。

#### 4.1.5 `user.getUserHome` / `user.toggleFollow`（P3 邻居主页）

`getUserHome`：event 参数 `userId`。返回结构：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user` | Object | `{ id, nickName, avatar, role, verified, community_id }` 档案快照 |
| `coins` | Number | TA 的柚币余额 |
| `stats` | Object | 四格数据（跨集合统计）：`coins` 柚币 / `feed` 动态数（feeds online）/ `swap` 置换数（swap_records done）/ `dazi` 搭子数（dazi_posts） |
| `tags` | Array | 趣味标签（`_shared/funtags.js` 服务端 8 规则，每人 ≤2 个，mock/cloud 两侧同源） |
| `followed` | Boolean | 当前登录人是否已关注（follows 集合判定） |

`toggleFollow`：event 参数 `userId`，**toggle 语义**（已关注则删除 follows 记录），返回 `{ following }`。约束：不能关注自己（`PARAM_INVALID`）。

调用方：user-home 页（档案 + 四格 + 关注）、feed-detail 页（关注按钮初始态经 `getUserHome.followed` 校准，避免盲 toggle 取消已有关注）。

#### 4.1.6 `user.listCommunities` 小区检索

event 参数 `query`（全部可选，公开读不做登录校验）。数据源是 `communities` 主数据集合，字段口径见 cloud-collections §2.4。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `keyword` | String | 关键词，先 `trim`。**检索字段按形态择一**（云数据库 where 不支持跨字段 or，沙箱也禁 `command.or`，所以一次只打一个字段）：全数字 → `id` 精确等值；纯字母数字 → `pinyin` 包含；其余（含中文）→ `name` 包含。模糊匹配用 `db.RegExp` + `lib.escapeRe` 转义、`options:'i'` 忽略大小写 |
| `lng` / `lat` | Number | 定位坐标（GCJ-02，来自 `core/location.js getLocation`）。**必须成对且合法**（`lib.isValidCoords`）才进定位模式 |
| `radius` | Number | 定位半径 km，被 `clamp` 到 `[0.1, COMMUNITY.MAX_RADIUS_KM = 1.5]`；缺省取上限。上限来自 LBS 实现方式：沙箱禁 `aggregate` 与 `db.GeoPoint`，只能按 `geo_key`（0.01° ≈ 1.02km²）取 3×3 网格收窄，再大就漏小区 |
| `district` | String | 区县名**精确**匹配，源数据不带「区」后缀（如「碑林」「高新区」） |
| `ids` | Array/String | 批量反查（页面把已存的 `community_id` 换成小区名）。数组或逗号串都收，归一为字符串、去空去重、截到 `COMMUNITY.IDS_MAX = 50`。**给了 `ids` 就忽略 `keyword`/`district`，且不参与定位**（要的是「这些 id 叫什么」，不该被距离过滤掉） |
| `page` / `pageSize` | Number | 分页，走 `lib.paginate`；选择器侧固定 `pageSize = 20`（`utils/comm-picker.js PAGE_SIZE`） |

返回 `{ list, total, page, pageSize, hasMore }`。行内派生字段：

| 字段 | 定位模式 | 非定位模式 |
| --- | --- | --- |
| `distance_km` | Number，`lib.haversine` 现算；`< 0`（脏坐标）的行直接丢弃 | 无此字段 |
| `distance` | String，`lib.distanceText(km)` 展示文案（如 `320m` / `1.2km`） | **空串**，页面用 `wx:if` 隐藏整块而不是显示「距离未知」 |

排序（后两级 tie-breaker 是为了 mock ↔ cloud 序列可逐行比对）：

- 定位模式 `byDistance`：距离升 → 评分降 → 编号升；
- 非定位模式 `byScore`：评分降 → 户数降 → 编号升。

> **刻意的降级**：`keyword` / `geo_key` / `district` 三者可叠加下推收窄，**全都不给**时按 `score desc` 只取热门前 1000 条（`lib.findAll` 上限）。小区共 1w 条，选择器首屏本就只该给热门 + 引导用户搜索或定位；真要全量翻页得改 `aggregate`，届时只动本函数内部，返回结构不变。

调用方：`services.user.listCommunities(query)`（透传，无需登录）。页面侧统一经 `utils/comm-picker.js` 使用——注册第 2 步与 community-add 页做「搜索 + 定位 + 分页加载」选择器，其余 6 个只读页（帖子详情、置换详情、邻居主页等）走 `ids` 反查小区名。双侧算法逐行对齐：云侧 `cloudfunctions/user/comm.js`，mock 侧 `adapters/mock/user.js`。

#### 4.1.7 `user.sendSmsCode` 短信验证码下发

event 参数 `phone`。云侧实现 `cloudfunctions/login/sms.js`（手写 TC3-HMAC-SHA256 签名调腾讯云 SMS，零新增依赖）。

| 环节 | 约定 |
| --- | --- |
| 限频 | 同号 60s 一次（`RESEND_GAP_MS`）、每日 10 次（`DAILY_LIMIT`），超限抛 `LIMIT_EXCEED` 并在 msg 里给出剩余等待秒数 |
| 有效期 | 5 分钟（`TTL_MS`），落 `sms_codes.expire_at`；同 phone 下发新码前 `purge` 旧记录 |
| 一次性 | `verifyCode` 通过即置 `used=1`，同一码不可复用 |
| 凭证 | 读 login 云函数环境变量 `TENCENTCLOUD_SECRETID` / `TENCENTCLOUD_SECRETKEY` / `SMS_SDKAPPID` / `SMS_SIGN` / `SMS_TEMPLATEID`；缺任一即降级为不发短信、写固定码（`SMS_MOCK_CODE`，默认 `123456`）并在返回里置 `mock=true` |
| 返回 | `{ mock, seconds, daily }`：`seconds` 供页面倒计时，`daily` 为今日已发次数 |

mock 侧（`adapters/mock/user.js`）只做手机号格式校验，恒返回 `{ mock: true, seconds: 60, daily: 1 }`，验证码固定 `123456`。

#### 4.1.8 `user.loginByWechat` 微信一键取号登录

event 参数 `payload`：`{ code, nickName?, avatar? }`。`code` 由页面 `<button open-type="getPhoneNumber" bindgetphonenumber>` 回调取得，**5 分钟有效且只能用一次**。

- 云侧经 `lib.cloud.openapi.phonenumber.getPhoneNumber({ code })` 解出 `purePhoneNumber`（兜底剥 `+86`），号码可信故不发短信、不让用户手输；随后与 `loginByPhone` 共用 `upsertByPhone` 建档段（OPENID 才是身份，手机号只做档案字段）。
- 用户拒绝授权 / code 过期 / 解号失败一律 `PARAM_INVALID`，msg 引导「改用验证码登录」，不把用户堵死在授权失败上。
- ⚠️ 部署前提：小程序主体必须是**已认证的企业/组织**（个人主体调不通该 openapi），且 `cloudfunctions/login/config.json` 需声明 `{"permissions":{"openapi":["phonenumber.getPhoneNumber"]}}`。
- mock 侧无服务端解密能力，用固定替身号 `13900000000` 复用 `loginByPhone` 走完建档流程，保证 UI 链路可演、返回结构与云侧同形。

返回 `{ user, isNew }`，与 `loginByPhone` 同形，`services/user.service.js afterLogin` 直接消费。


---

### 4.2 config · 配置域

对应门面：`services.config.*`。6 个 action 全部由 **admin** 云函数承载。

| action | 云函数 | event 参数 | 权限 | 说明 |
| --- | --- | --- | --- | --- |
| `config.getAll` | admin | — | 公开 | 全量配置，返回 `{ config_key: config_value }` 扁平对象 |
| `config.get` | admin | `key`, `def` | 公开 | 单键查询；**不存在时返回 `code=0` + `data=null`**，前端回退本地默认值 |
| `config.set` | admin | `key`, `value`, `remark` | ⚠️ 管理员 | 写入配置 |
| `config.setMany` | admin | `map` | ⚠️ 管理员 | 批量写入，`map` 为 `{ key: value }` |
| `config.listRaw` | admin | — | ⚠️ 管理员 | 原始配置行（含 id/remark/时间） |
| `config.resetDefault` | admin | — | ⚠️ 管理员 | 恢复默认配置 |

必配配置项（默认值见 [core/config.js](file:///d:/practise/Item-Item_swap/core/config.js) 的 `DEFAULT_CONFIG`，共 16 条）：
`run_mode`、`api_mode`、`module_switch`、`max_daily_publish`、`max_radius`、`gray_community_ids`、`push_mode`、`socket_url`、`poll_interval`、`mock_auto_reply`、`text_home_safety`、`text_publish_disclaimer`、`text_chat_safety`、`text_location_tip`、`text_confirm_deal`、`text_forbidden`。

> 前端读取文案时使用的 key 是**带前缀的完整键名**，例如 `text_chat_safety`（不是 `chatSafety`）。云函数必须按带前缀的 key 下发。

---

### 4.3 goods / want · 闲置帖与求物帖域

两组 action **结构完全对称**（ROUTES 共用 POST_ROUTES，靠 event 的 `kind` 字段区分集合），每个方法对应 `goods.*` 与 `want.*` 两个 action，共 15 × 2 = 30 个。

| action（各 kind 一份） | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `list` | post | `query` | 公开列表（含 LBS 过滤），query 见 4.3.1；默认 `time_desc` 排序**置顶帖优先**（`is_top`，见 `setTop`） |
| `detail` | post | `id`, `viewerId` | 详情；每次调用浏览量 +1 |
| `listMine` | post | `userId`, `query` | 我的发布（含全部状态） |
| `listPendingAudit` | review | `query` | ⚠️ 待人工复核队列（机审直发后常态为空，只承载存量/举报工单） |
| `listSelectableForApply` | post | `userId` | 我可申请置换的帖子（发起申请时选目标） |
| `dailyCount` | post | `userId` | 今日发布条数（**闲置+求物合并计数**，kind 仅供统计分域） |
| `create` | post | `data` | 发布，data 见 4.3.3 |
| `update` | post | `id`, `patch`, `operatorId` | 编辑（仅发布者本人） |
| `audit` | review | `id`, `payload` | ⚠️ 人工审核，payload `{ status, audit_remark }` |
| `setStatus` | post | `id`, `status`, `operatorId` | ⚠️ 直接改状态（管理端） |
| `offline` | review | `id`, `operatorId`, `reason` | 下架（本人或管理员，云侧 needOwner） |
| `republish` | post | `id`, `operatorId` | 重新上架 |
| `setPause` | post | `id`, `flag`, `operatorId` | 暂停/恢复接受申请，`flag` 0/1（暂停帖不在公开列表曝光） |
| `setTop` | review | `id`, `flag` | ⚠️ 置顶/取消置顶（P7 管理台），`flag` 0/1：写 `is_top` + `top_time`，仅上架中的帖子可置顶；影响 `list` 默认排序（置顶优先），用户显式选价格/距离排序时不参与 |
| `remove` | review | `id` | ⚠️ 物理删除（仅管理端使用） |

#### 4.3.1 `list` 的 query 参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `page` | Number | 否 | 默认 1 |
| `pageSize` | Number | 否 | 默认 20 |
| `keyword` | String | 否 | 标题模糊匹配（不区分大小写） |
| `category` | String \| String[] | 否 | 分类，取值见 6.1；P4 起支持数组（字典映射层多对一，整组候选一次查出，见 core/dict.js swapToCats） |
| `type` | String | 否 | **仅闲置帖**：`exchange` / `sale` |
| `want_type` | String | 否 | **仅求物帖**：`exchange` / `purchase`（字段名与闲置帖不同） |
| `radius` | Number | 否 | 筛选半径 km，取值 1 / 2 / 3 |
| `longitude` | Number | 否 | 访客经度；与 `latitude` 同时提供才启用距离过滤与排序 |
| `latitude` | Number | 否 | 访客纬度 |
| `sort` | String | 否 | `time_desc`（默认，**置顶帖优先**：`is_top` 帖排前，见 `setTop`）/ `time_asc` / `distance_asc` / `price_asc`（P4 新增：无价帖排末尾，仅闲置帖有意义） |

**小区围栏 + LBS 双重过滤规则**：公开列表由 service 层 `withContext` 默认注入登录用户的
`community_id`（本小区围栏，管理视图可显式传参覆盖）；在此基础上还需满足
`distance ≤ post.expose_radius` **且** `distance ≤ 筛选 radius`。
`radius` 未传时使用 `max_radius` 配置（默认 3km）。

#### 4.3.2 `detail` 返回

返回帖子全字段 + 派生字段（见 4.10）。其中：

- `is_owner`：当前访客是否为发布者
- `_distance`：详情固定为 `-1`，因此 `distance_text` 恒为空串（设计如此，详情页不展示距离）
- 非 `open`/`valid` 状态的历史数据仍可被作者与申请过的人访问，但不在公开列表曝光

#### 4.3.3 `create` 的 data 字段

**闲置帖（kind=goods）**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `user_id` | String | 是 | 发布者 |
| `title` | String | 是 | ≤30 字 |
| `category` | String | 是 | 分类枚举 |
| `type` | String | 是 | `exchange` / `sale` |
| `condition` | String | 是 | 成色枚举 |
| `exchange_for` | String | `type=exchange` 时必填 | 期望置换物 |
| `price` | Number | `type=sale` 时必填 | 出售价格 |
| `description` | String | 是 | ≤500 字 |
| `defect` | String | 否 | ≤200 字 |
| `images` | Array | 否 | ≤9 张 |
| `longitude` / `latitude` | Number | 是 | 定位未开启时返回 `STATE_INVALID` + 定位提示文案 |
| `expose_radius` | Number | 是 | 1 / 2 / 3 |

**求物帖（kind=want）**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `user_id` | String | 是 | 发布者 |
| `title` | String | 是 | ≤30 字 |
| `category` | String | 是 | 分类枚举 |
| `want_type` | String | 是 | `exchange` / `purchase` |
| `offer_desc` | String | `want_type=exchange` 时必填 | 可用于交换的物品，≤60 字 |
| `max_price` | Number | `want_type=purchase` 时必填 | 预算上限 |
| `description` | String | 是 | ≤500 字 |
| `images` | Array | 否 | ≤6 张 |
| `longitude` / `latitude` | Number | 是 | 同上 |
| `expose_radius` | Number | 是 | 1 / 2 / 3 |

**机审直发口径（V2-plan.2 D6 收口，不再前置人工审核）**：审核结论只认服务端机审——通过 → `audit_status = pass` + `status` 直接置为上架态（闲置 `open` / 求物 `valid`），**立即在公开列表曝光**；命中 → `audit_status = machine_reject` + `status = rejected` **落库留档**（不曝光），云函数接口仍返回成功，由 `services/post.service.js` 拦成 `AUDIT_REJECT` 给前端明确提示。`reject_reason` 由服务端机审计算，客户端声明的 `audit_status` / `reject_reason` 一律丢弃。柚币发布消耗（`publish_swap −5` / `publish_want −2`）**只在机审通过时扣**。

后台人工处置能力保留（`goods.audit` / `want.audit` / `listPendingAudit`、举报下架），但发布链路不再产生 `pending_audit` 行，这些队列常态为空、只承载存量与举报工单。

**发布前置校验链**（顺序即失败顺序）：

1. 登录态 → `NOT_LOGIN`
2. 已勾选免责声明 → `STATE_INVALID` + `publishDisclaimer` 文案
3. 模块总开关与小区灰度 → `MODULE_CLOSED`
4. 定位已开启 → `STATE_INVALID` + `locationTip` 文案
5. 用户管控状态 → `CONTROLLED`
6. 今日发布数 ≤ `max_daily_publish` → `LIMIT_EXCEED` + `{ used, limit }`
7. 违禁词机审 → 命中则落库 `rejected` + `machine_reject` 留档，`data.reason` 说明命中词库（前端提示已拦截）
8. 微信内容安全文本检测（`security.msgSecCheck` v2）→ 本地词库通过后才调用；未通过或接口异常均返回 `RISK_BLOCKED`(3001) 且**不落库**（异常文案为「内容安全检测暂不可用，请稍后重试」）

**内容安全接入范围与部署要求**：文本同步检测已覆盖发布类写链路——`post`（闲置/求物 create/update、动态 create/comment）、`dazi`（发帖/评论）、`news`（用户投稿）、`msg`（文本消息）、`user`（昵称、评价正文）、`review`（举报说明）。检测入口统一为 `_shared/lib.js` 的 `safeTextOrThrow`（scene：1 资料 / 2 评论 / 3 论坛）。上述 6 个云函数目录下的 `config.json` 已声明 `security.msgSecCheck` 权限，**部署时必须连同 config.json 一起上传**，否则调用会因缺少权限失败（按 fail closed 拦截）。图片异步检测（`security.mediaCheckAsync`）一期未接入，需另建消息推送回调与 `media_checks` 表。

---

### 4.4 apply · 置换申请域

对应门面：`services.apply.*`。10 个 action 全部由 **post** 云函数承载。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `apply.create` | post | `payload` | 发起申请，payload 见 4.4.1 |
| `apply.getById` | post | `applyId`, `viewerId` | 申请详情 |
| `apply.listMine` | post | `query` | 我发起的申请 |
| `apply.listReceived` | post | `query` | 我收到的申请（发布者视角） |
| `apply.listByPost` | post | `postId`, `viewerId`, `status` | 某帖子的全部申请 |
| `apply.countPending` | post | `userId` | 待我处理的申请数（红点），返回 Number |
| `apply.agree` | post | `applyId`, `operatorId` | 发布者同意，副作用见 4.4.2 |
| `apply.reject` | post | `applyId`, `operatorId`, `reason` | 发布者拒绝 |
| `apply.cancel` | post | `applyId`, `operatorId` | 申请人取消 |
| `apply.terminate` | post | `applyId`, `operatorId`, `reason` | 终止协商 |

#### 4.4.1 `apply.create` payload 与校验链

payload：`{ post_type, post_id, from_user_id, message? }`。`message` ≤100 字。

| 顺序 | 条件 | 失败返回 |
| --- | --- | --- |
| 1 | 帖子存在 | `NOT_FOUND` 帖子不存在或已被删除 |
| 2 | 申请人 ≠ 发布者 | `STATE_INVALID` 不能对自己的帖子发起申请 |
| 3 | 帖子状态在可见白名单内 | `STATE_INVALID` 该帖子当前状态不可申请 |
| 4 | `pause_flag = 0` | `STATE_INVALID` 对方已暂停接受申请 |
| 5 | 帖子未处于协商中 | `STATE_INVALID` 该帖子正在与他人协商中 |
| 6 | 无同帖同人的 `pending`/`agreed` 申请 | `DUPLICATE` 您已提交过申请，请等待对方处理 |
| 7 | 留言通过引流风控 | `RISK_BLOCKED`(3001)，**不落库** |

> **与 IM 风控的关键差异**：申请留言命中风控时**前置拦截、不落库**；而 IM 消息命中风控时**照常落库取证**再返回 3001（见 4.9.3）。

#### 4.4.2 `apply.agree` 的副作用（多表联动，须在同一事务内）

1. `apply.status` → `agreed`，写 `agree_time`
2. 同帖其余 `pending` 申请 → 自动 `rejected`，`reject_reason` 置为系统婉拒文案
3. 帖子状态 → `applying` → 实际进入 `negotiating`
4. 生成 `session_id = 'S_' + apply_id`，回写 `apply.session_id`
5. 写入一条 `type = system` 的系统消息（内容含帖子标题与当面验货提示）
6. 通知对方

#### 4.4.3 终止/取消的差异

| 操作 | 允许方 | 前置状态 | 结果 |
| --- | --- | --- | --- |
| `cancel` | 申请人 | `pending` | `status = canceled`，写 `cancel_time` |
| `reject` | 发布者 | `pending` | `status = rejected`，写 `reject_reason` |
| `terminate` | 双方 | `agreed` | `status = canceled`，帖子回到可申请态 |

> ⚠️ **安全要求**：`terminate` **必须校验操作者身份**（operatorId 属于该申请的 `from_user_id` 或 `to_user_id`），否则返回 `NO_PERMISSION`。

---

### 4.5 record · 成交记录域

对应门面：`services.record.*`。6 个 action 全部由 **post** 云函数承载（成交确认的柚币奖励由云函数内部经 `coin` 记账）。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `record.confirmDeal` | post | `payload` | 确认成交（首次调用会创建记录），payload 见 4.5.1 |
| `record.revokeConfirm` | post | `recordId`, `userId` | 撤回自己的确认 |
| `record.getById` | post | `recordId`, `userId` | 记录详情 |
| `record.listMine` | post | `query` | 我的成交列表，query `{ user_id, page, pageSize, status }` |
| `record.statistics` | post | `userId` | 我的成交统计，返回见 4.5.2 |
| `record.getByApply` | post | `applyId` | 按申请取记录；不存在返回 `code=0, data=null` |

#### 4.5.1 `record.confirmDeal` payload 与流转

payload：`{ apply_id, user_id, deal_place, remark? }`。`deal_place` 为约定交割地点（前端弹窗采集，必填）。

1. 申请存在 → `NOT_FOUND`
2. 操作人属于该申请双方 → `NO_PERMISSION`
3. 申请状态为 `agreed` 或 `done` → 否则 `STATE_INVALID` 请先与对方达成置换意向后再确认成交
4. 记录不存在则以 `apply` 字段快照创建（`status = pending`）
5. 标记当前操作方的 `from_confirm` / `to_confirm` = 1，写确认时间
6. **双方均确认** → `status = done`，写 `deal_time`；帖子状态 → `done`；申请状态 → `done`；**仅响应方（申请人 `from_user_id`）经 `lib.grant` → `coin.grant` 发规则 `respond_success` +15**（V2-plan.2 D6 新口径：发布方不加分；数值读 `coin_rules` 后台可配，`ref_id='DEAL_'+记录id` 幂等，双方同时确认只记一次）

#### 4.5.2 `record.statistics` 返回

| 字段 | 说明 |
| --- | --- |
| `total` | **已完成（done）的记录数**，不是全部 |
| `all` | 记录总数（含待确认/已取消） |
| 其余 | 按状态分组的计数（源码以 `total` / `all` 为准） |

> **前端注意**：统计口径容易混淆，`total` 是「已成交」而不是「全部」。

---

### 4.6 evaluate · 成交评价域

对应门面：`services.evaluate.*`。8 个 action：5 个档案域归 **user** 云函数，3 个审核域归 **review** 云函数。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `evaluate.create` | user | `payload` | 提交评价，payload 见 4.6.1 |
| `evaluate.listForUser` | user | `userId`, `query` | TA 收到的评价，返回见 4.6.3 |
| `evaluate.listByUser` | user | `userId`, `query` | TA 发出的评价 |
| `evaluate.listByRecord` | user | `recordId`, `viewerId` | 某成交记录下的评价，返回**数组** |
| `evaluate.canEvaluate` | user | `recordId`, `userId` | 评价资格校验，返回见 4.6.2 |
| `evaluate.listPendingAudit` | review | `query` | ⚠️ 待审评价队列 |
| `evaluate.audit` | review | `id`, `status`, `remark` | ⚠️ 评价审核 |
| `evaluate.tags` | review | — | 评价标签字典，返回**字符串数组** |

#### 4.6.1 `evaluate.create` payload 与校验链

payload：`{ record_id, from_user_id, score, tags?, content?, images?, anonymous? }`。`score` 1~5 星（非整数或越界 `PARAM_INVALID`）；`content` ≤200 字；`images` ≤3 张。

校验链：

1. 成交记录存在 → `NOT_FOUND`
2. `record.status === 'done'` → 否则 `STATE_INVALID` 交易完成后才可评价
3. 评价人属于交易双方 → 否则 `NO_PERMISSION`
4. 距 `deal_time` 未超 **7 天**（`EVAL_WINDOW_DAYS`）→ 否则 `STATE_INVALID` 已超过 7 天评价期
5. 同一记录同一人未评价过 → 否则 `DUPLICATE`

副作用：置位 `record.from_evaluated` / `to_evaluated`；更新被评价人信用分。成功时 `msg` 为 `评价成功，感谢您的反馈`。

#### 4.6.2 `evaluate.canEvaluate` 返回

```json
{ "can": true, "reason": "", "record": {}, "peer_id": "U2001" }
```

不可评价时 `can = false` 并给出 `reason`，附加标记位：`evaluated: true`（已评价过）、`expired: true`（超 7 天评价期）。

#### 4.6.3 `evaluate.listForUser` 返回

分页结构 + `summary`：

```json
{
  "list": [], "total": 0, "page": 1, "pageSize": 20, "hasMore": false,
  "summary": { "count": 0, "avg": 0, "good": 0, "bad": 0 }
}
```

其中 `good` = 评分 ≥4 条数，`bad` = 评分 ≤2 条数。**仅 `status === 'pass'` 的评价参与统计。**

> ⚠️ `listForUser` / `listByRecord` / `tags` 在 Mock 实现中**没有异常兜底层**，异常会直接 reject。前端已补 `.catch`。云函数请保证这三个 action 的稳定性。

---

### 4.7 report · 举报工单域

对应门面：`services.report.*`。6 个 action 全部由 **review** 云函数承载。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `report.create` | review | `payload` | 提交举报，payload 见 4.7.1 |
| `report.listMine` | review | `userId`, `query` | 我的举报 |
| `report.list` | review | `query` | ⚠️ 工单列表，query `{ status, type, target_type, keyword, page, pageSize }` |
| `report.getById` | review | `id` | ⚠️ 工单详情（含聊天取证与目标用户） |
| `report.handle` | review | `payload` | ⚠️ 工单处置，payload 见 4.7.2 |
| `report.statistics` | review | — | ⚠️ 举报统计 |

#### 4.7.1 `report.create` payload

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `target_type` | String | 是 | `goods` / `want` / `user` / `message` / `news` / `feed` / `dazi`，**白名单校验**（7 类，P8 报错与举报统一工单），非法返回 `PARAM_INVALID` |
| `target_id` | String | 是 | 举报对象ID |
| `type` | String | 是 | 举报类型，取值见 6.5 |
| `description` | String | 是 | 举报说明，≤200 字 |
| `images` | Array | 否 | 凭证图片，≤3 张 |
| `session_id` | String | 否 | 举报聊天消息时的会话ID |
| `evidence` | String | 否 | 前端携带的风控取证信息 |

校验链：`target_id` 非空 → `target_type` 白名单 → `type` 合法 → `description` 非空 → 长度/张数限制。

`target_title` 与 `target_user_id` **由云函数按 `target_type` 回查填充**，前端不传：

| target_type | 回查来源 | 不存在时 |
| --- | --- | --- |
| `goods` / `want` | 对应帖子集合 | `NOT_FOUND` 举报对象不存在 |
| `user` | users 集合，`target_title` = 昵称 | `NOT_FOUND` 用户不存在 |
| `message` | messages 集合，`target_title` = 消息内容 | 回退为「聊天消息」（不报错） |
| `news`（P8） | news 集合，`target_title` = title | `NOT_FOUND` 举报对象不存在 |
| `feed`（P8） | feeds 集合，`target_title` = content 截 30 字 | `NOT_FOUND` 举报对象不存在 |
| `dazi`（P8） | dazi_posts 集合，`target_title` = title | `NOT_FOUND` 举报对象不存在 |

落库后 `status = pending`，`msg` 为 `举报已提交，物业管理员将在 3 个工作日内核实处理`。

#### 4.7.2 `report.handle` payload 与处置结果

payload：`{ report_id, handler_id, handle_result, handle_remark, days }`（handler_id 由 OPENID 反查，event 伪造值忽略）。

| `handle_result` | 中文 | 副作用 |
| --- | --- | --- |
| `ignore` | 不予处理 | 无 |
| `warn` | 警告教育 | 无 |
| `offline` | 下架内容 | 目标帖子 `status → offline`，`offline_reason` 写「举报处理下架：<举报类型>」；已 `done`/`offline`/`rejected` 的帖子跳过 |
| `limit_publish` | 限制发布 | 下架内容 + 写入管控 `type = limit_publish`，天数取 `days`（默认 7） |
| `ban` | 模块封禁 | 下架内容 + 写入管控 `type = ban`（永久） |
| `valid`（P8） | 核实有效 | **报错核实档：不处置被举报方**，只奖励报错人：V2-plan.2 D6 起经 `lib.grant` → `coin.grant` **复用规则键 `near_info`** +5（数值读 `coin_rules`，`ref_id = 'report_' + 工单id` 查重幂等）；`side_effects` 留痕「已奖励报错人 X 柚币」 |

幂等要求：已 `handled` 的工单再次处置返回 `STATE_INVALID` 该工单已处理。
响应中的 `side_effects` 字段为副作用回执，分号分隔，供管理端展示。

#### 4.7.3 返回结构差异（需按端区分）

| action | 差异 |
| --- | --- |
| `report.listMine` | `time_text` 被 service 层覆盖为**相对时间**（timeAgo） |
| `report.list` | `time_text` 为**绝对时间**（formatTime）；额外返回 `pending` 待处理数 |
| `report.getById` | 额外返回 `chat_evidence`（该会话全部消息）与 `target_user`（脱敏用户） |

> 同一字段 `time_text` 在两个端语义不同，前端已分别适配；云函数请勿统一。

---

### 4.8 favorite · 收藏域

对应门面：`services.favorite.*`。4 个 action 全部由 **user** 云函数承载。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `favorite.toggle` | user | `payload` | 切换收藏，payload `{ user_id, post_type, post_id }`；返回 `{ favorited: Boolean }` |
| `favorite.isFavorited` | user | `userId`, `postType`, `postId` | 是否已收藏，返回 Boolean |
| `favorite.list` | user | `query` | 我的收藏，query `{ user_id, post_type, keyword, page, pageSize }` |
| `favorite.count` | user | `userId` | 收藏总数，返回 Number |

**副作用**：收藏/取消收藏需同步维护帖子集合的 `favorite_count`（`lib.inc` 原子增，取消时下限 0）。

**`favorite.list` 行结构要求**：返回帖子全字段 + `post_type` + `favorite_time`。

> ⚠️ **云函数必须额外补两个字段**，否则前端卡片无法正常渲染：
> - `id` 必须是**帖子ID**（前端据此派生 `post_id`），不要让收藏记录的 id 混入
> - `is_favorite` 固定为 `true`（卡片心形依赖该字段，缺省则永不点亮）
>
> 另：`post_type` 为空时不应作为过滤条件下发（前端会执行 `delete` 处理）；传入 `'all'` 这类字面量会被当作真实品类从而返回空列表。

---

### 4.9 chat · 私聊域

对应门面：`services.chat.*`。15 个 action 全部由 **msg** 云函数承载（P6 起 convs 会话模型落地，+6 个会话级 action）。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `chat.ensureSession` | msg | `payload` | 确保申请会话存在，payload `{ apply_id, user_id }`；返回 `{ session_id, created, apply }` |
| `chat.ensureConv` | msg | `payload` | 幂等建非申请类会话，payload `{ kind, from_user_id, peer_id, ref_id }`（P6 新增，见 4.9.8） |
| `chat.listSessions` | msg | `userId`, `query` | 会话列表（P6 起合并 convs 会话），query `{ keyword, page, pageSize, cat, unreadOnly }`，默认 pageSize **50** |
| `chat.getSession` | msg | `sessionId`, `userId` | 会话详情，返回见 4.9.5 |
| `chat.listMessages` | msg | `sessionId`, `userId`, `query` | 历史消息分页 / 增量拉取，query `{ page, pageSize, since }`，见 4.9.7 |
| `chat.send` | msg | `payload` | 发送消息，payload 见 4.9.6（P6 起支持 `type='image'`） |
| `chat.pushSystem` | msg | `sessionId`, `content`, `extra` | 写入系统消息（**仅云函数内部调用**，apply.agree 建会话首发即走此路径） |
| `chat.unreadCount` | msg | `userId` | 未读总数，返回 Number |
| `chat.markRead` | msg | `sessionId`, `userId` | 标记已读（P6 起顺带清除 `forced_unread`） |
| `chat.markUnread` | msg | `sessionId`, `userId` | 标为未读（P6 新增：`forced_unread` 加入本人，未读兜底 ≥1） |
| `chat.markAllRead` | msg | `userId` | 全部已读（P6 新增：本人全部未读消息置已读 + convs 清 `forced_unread`） |
| `chat.togglePin` | msg | `sessionId`, `userId` | 置顶/取消置顶（P6 新增：`pinned_by` toggle，返回 `{ on }`） |
| `chat.toggleMute` | msg | `sessionId`, `userId` | 免打扰/恢复提醒（P6 新增：`muted_by` toggle，返回 `{ on }`） |
| `chat.removeSession` | msg | `sessionId`, `userId` | 删除会话（P6 新增：`deleted_by` 软删除，恢复见 4.9.8） |
| `chat.exportSession` | msg | `sessionId` | 导出会话（举报取证 / 管理端），按 `session_id + create_time` 索引扫描全部消息 |

#### 4.9.1 会话模型（P6 起 convs 落地）

两类会话并存，`listSessions` / `unreadCount` 等**读路径统一合并**，页面无需区分来源：

| 类别 | session_id 规则 | conv 行 | 典型入口 |
| --- | --- | --- | --- |
| 申请派生会话 | `'S_' + apply_id`，发布者同意申请时创建 | 无（P0 起即为派生模型）；首次会话级操作（置顶/免打扰等）时**懒创建** `kind='swap'` 的 conv 行 | 申请流程 |
| 非申请类会话（P6） | 确定性：`'CV_' + kind + '_' + [uidA, uidB].sort().join('_')`；系统会话 `'CV_sys_' + uid` | `chat.ensureConv` 幂等创建 | 置换详情私聊（swap）/ 邻居主页打招呼（greet）/ 搭子咨询（dazi）/ 系统通知（sys） |

conv 行结构与状态数组字段见 [cloud-collections.md](file:///d:/practise/Item-Item_swap/docs/cloud-collections.md) §2.5。
`kind` 合法值 = `_shared/enums.js` 的 `CONV_KINDS`（swap / greet / dazi / sys）；**空 conv 会话**（刚建、尚无消息）`getSession` 返回空结构、`send` 允许发首条消息，双侧一致。

#### 4.9.2 `chat.listSessions` 行结构

| 字段 | 说明 |
| --- | --- |
| `session_id` / `apply_id` | 会话ID与申请ID（conv 会话无 `apply_id`） |
| `kind` / `cat` | 会话种类（swap / greet / dazi / sys）与消息中心分类（P6 新增；申请派生会话 `kind` 恒为 `swap`） |
| `apply_status` | 申请状态（**无** `apply_status_text`，前端按字典自算；conv 会话为空字符串） |
| `post_type` / `post_id` / `post_title` / `post_status` / `post_cover_text` | 关联帖子摘要（仅 swap 派生；conv 会话为空） |
| `peer_id` / `peer_name` / `peer_avatar` | 对方资料（sys 会话 peer 固定为 `柚安觅小助手`；**无** `phone_mask`） |
| `last_content` | 最后一条内容；被拦截时为 `[消息已被安全拦截]`；图片消息为 `[图片]` |
| `last_type` / `last_time` / `last_time_text` | 最后一条消息类型与时间 |
| `unread` | 未读数（**字段名是 `unread`，不是 `unread_count`**；被标为未读（`forced_unread`）时兜底 ≥1） |
| `pinned` / `muted` | 是否置顶 / 免打扰（P6 新增，按 `pinned_by` / `muted_by` 计算） |

未读计数规则：`!read_flag && type !== 'system' && from_user_id !== 我 && !blocked`。
query 过滤（P6 新增）：`cat`（≠`全部` 精确匹配）/ `unreadOnly` / `keyword`（命中 peer_name / post_title / last_content）。
**排序**：置顶优先，再按 `last_time` 倒序；本人 `deleted_by` 命中的行整体隐藏。仅会话双方可见（越权返回 `NO_PERMISSION`）。

#### 4.9.3 风控落库策略（与申请留言相反）

```
用户发送消息 → 命中引流规则?
  ├─ 否 → 正常落库 blocked=0，返回 code=0
  └─ 是 → 照常落库 blocked=1 + block_reason（取证）
          返回 code=3001, data = { reason: '命中引流规则：手机号' }
```

- 消息**落库取证**（这是与申请留言最大的区别，申请留言是直接不落库）
- 返回 3001，前端清空输入框并 toast，**消息气泡以「已拦截」占位展示**
- 被拦截消息对**双方**都隐藏正文

#### 4.9.4 两处「已拦截」文案不能混用

| 文案 | 用途 | 来源 |
| --- | --- | --- |
| `[该消息涉嫌违规引流，已被安全拦截]` | 会话详情内**消息气泡**占位 | `services/chat.service.js` 的 `BLOCKED_TEXT` |
| `[消息已被安全拦截]` | 会话列表的 **last_content** 摘要 | mock 适配层约定，cloud 实现对齐 |

云函数按场景分别使用，前端不做比对。

#### 4.9.5 `chat.getSession` 返回

```json
{
  "session_id": "S1001",
  "apply": { "id": "A1003", "status": "agreed", "post_type": "goods", "post_id": "G1006" },
  "peer": { "user_id": "U2001", "nickName": "楼下老王", "avatar": "" },
  "post": { "id": "G1006", "title": "羽毛球拍一对", "status": "negotiating", "post_type": "goods", "status_text": "协商中" },
  "messages": [],
  "safety_tip": "请勿脱离平台转账，建议在公共区域面交，谨防诈骗。"
}
```

| 字段 | 约定 |
| --- | --- |
| `apply` | 为申请**原始行**，**不含 `status_text`**；前端按 `APPLY_STATUS_TEXT` 自算；conv 会话为 `null` |
| `peer` | 仅 `user_id` / `nickName` / `avatar`，**不含手机号**（隐私要求，禁止下发）；sys 会话为 `{ user_id: 'system', nickName: '柚安觅小助手' }` |
| `post` | 帖子摘要，含 `status_text`；按 `apply.post_type` 三分支查 goods / want，conv 会话为 `null` |
| `safety_tip` | 云函数下发聊天安全提示；配置键为 `text_chat_safety` |

P6 空会话语义：**空 conv 会话**（`ensureConv` 刚建、尚无消息）返回 `messages: []` + 上述空结构（`apply` / `post` 为 `null`），页面渲染「还没有消息」空态；无消息且无 conv 行的 `session_id` 仍为 `NOT_FOUND`。

#### 4.9.6 `chat.send` payload

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `session_id` | String | 是 | 会话ID（申请派生 `S_*` 或 conv `CV_*`） |
| `from_user_id` | String | 是 | 发送方 |
| `content` | String | 是 | 文本 ≤100 字（`LIMITS.MESSAGE_MAX`）；`type='image'` 时为图片地址（mock 本地保存路径 / cloud 云存储 fileID，由 `core/upload.js` 按运行模式产出） |
| `type` | String | 否 | 默认 `text`；P6 起支持 `image`。**客户端可发类型白名单 `SEND_TYPES = ['text', 'image']`**，`system` 仅服务端可写（pushSystem / chatCore） |

`type='image'` 特例（双侧一致）：**跳过** checkIM 文本风控与字数上限，直接落库（`imgSecCheck` 一期不接入，R9 预留调用位）；消息行 `type='image'`，列表摘要显示 `[图片]`。

#### 4.9.7 `chat.listMessages` 的两种取数语义

同一个 action 承担两种互斥的职责，由 query 是否带 `since` 决定：

| 场景 | query | 返回 | 用途 |
| --- | --- | --- | --- |
| 分页取历史 | `{ page, pageSize }` | 常规分页结构（见 2.4） | 首屏加载 + 上拉加载更早的消息 |
| 增量取新消息 | `{ since }` | 额外带 `since` 回显，`hasMore` 恒为 `false` | 实时通道不可用时的轮询兜底 |

**分页语义（重要）**：`page=1` 必须是**最新**的一页，`page` 越大越靠前（更早）。
实现方式为按 `create_time` 倒序分页，再把当页结果翻转成**正序**返回，前端直接顺序渲染、向前 prepend。
每页条数由前端传入，会话页固定 20（`REALTIME.HISTORY_PAGE_SIZE`）。

**`since` 语义**：

- 值为**毫秒时间戳**，返回 `create_time >= since` 的全部消息，正序，**不分页**（一次给全）
- 用 `>=` 而非 `>`：避免同一毫秒内的多条消息被漏掉；边界那条会被重复返回，**由前端按 `id` 去重**，云函数无需特殊处理
- 命中 `since` 分支时 `page` / `pageSize` 参数应被忽略
- `create_time` 必须是服务端写入时间（非客户端时间），否则游标会漂移
- 依赖 `messages` 集合索引 `session_id + create_time`，见 [cloud-collections.md](file:///d:/practise/Item-Item_swap/docs/cloud-collections.md)

> `blocked = 1` 的消息在增量结果中照常返回，由前端替换为占位文案（见 4.9.4），云函数不要过滤掉，否则前端游标会与列表内容错位。

#### 4.9.8 conv 会话状态契约（P6 新增六 action）

会话级状态**按用户维度**存于 conv 行的数组字段（`pinned_by` / `muted_by` / `forced_unread` / `deleted_by`，成员为 user_id），双端各自独立、互不影响：

| action | 行为 | 返回 |
| --- | --- | --- |
| `chat.ensureConv` | 幂等建 conv：kind 校验（`CONV_KINDS`）、非 sys 校验 peer 存在且非自己、封禁用户（`needWritable`）禁发起；已存在返回 `created:false` | `{ session_id, created }` |
| `chat.togglePin` / `chat.toggleMute` | 对应数组 toggle 本人成员；申请派生会话首次操作**懒创建** conv 行（`kind='swap'`） | `{ on }` |
| `chat.markUnread` | `forced_unread` 加入本人；列表 `unread` 兜底 ≥1 | `{ on:true }` |
| `chat.markRead` | 消息置已读，顺带从 `forced_unread` 移出本人 | 常规 ok |
| `chat.markAllRead` | 本人全部未读消息（非 system、未拦截）置已读 + 全部 conv 清 `forced_unread` | `{ read, cleared }` |
| `chat.removeSession` | `deleted_by` 加入本人（**软删除**，仅本人列表隐藏）+ 清 `forced_unread`；恢复路径：对端再发消息或本人重新 `send` 时自动移出（revive） | 常规 ok |

- 越权防护：所有会话级 action 均校验本人为会话成员（申请 isParty / conv isMember / sys 本人），越权 `NO_PERMISSION`
- `ensureConv` 创建成功写审计 `im.ensureConv`；云函数侧身份一律取 OPENID（`needWritable`），event 中的 `from_user_id` 仅 mock 侧使用，cloud 端忽略伪造值
- 删除会话**不删消息行**：聊天记录持久化留存（取证要求），`exportSession` 始终可还原完整记录

---

### 4.10 派生字段清单（不落库，由云函数计算后随 data 下发）

以下字段**数据库中不存在**，mock 由 `decorate()` 在读取时计算，cloud 实现必须自行计算并保持一致：

**帖子（goods / want）**

| 字段 | 计算方式 |
| --- | --- |
| `post_type` | **按来源集合显式下发**（`goods` / `want`），不要沿用字段形状启发式 |
| `status_text` | `STATUS_TEXT[status]`；注意映射表中**没有「在架」**这一文案 |
| `status_tag` | `tag-primary` / `tag-info` / `tag-warn` / `tag-danger` / `tag` |
| `type_text` | 闲置帖取 `GOODS_TYPE_TEXT[type]`，求物帖取 `WANT_TYPE_TEXT[want_type]` |
| `time_text` | 相对时间（timeAgo） |
| `distance_text` | 距离文案；`_distance < 0` 时为空串 |
| `is_owner` | 访客是否为作者 |
| `cover_text` | 标题首字（无图时前端做 CSS 占位） |
| `audit_text` | 仅「我的发布」返回 |

**其它模块**：申请（`status_text` / `time_text` / `post` 摘要）、成交记录（`status_text` / `post` / `evaluated_count` / `role` / `peer_name` / `my_confirmed` / `peer_confirmed` / `my_evaluated`）、评价、举报、会话、信用各自的派生字段，完整行为以各云函数 handler 与 `adapters/mock/*` 同名实现为准（一致性由 `check-cloud-routes.js` 的种子数据比对守卫）。

> 状态文案字典（`STATUS_TEXT`）实际取值：`pending_audit→待审核`、`open→待置换`、`applying→待处理申请`、`negotiating→协商中`、`valid→有效`、`done→已完成`、`offline→已下架`、`rejected→已驳回`。

### 4.11 banner · 轮播域（P3）

对应门面：`services.banner.list(pos)`（内部转 `query`）。1 个 action，由 banner 云函数承载。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `banner.list` | banner | `query` | 线上轮播，**公开读**（无须登录）。`query: { pos, community_id? }`：`pos` 必填且 ∈ `BANNER_POS`（缺省/非法抛 `PARAM_INVALID`）；只出 `status=online` + `pos` 精确匹配 + `comms[]` 隔离（空 = 全小区可见），`sort` 升序（同 `sort` 按 `create_time desc`） |

调用方：`components/home-banner`（home 首页轮播）。管理端 `banner.listAll` / `create` / `update` / `remove` 为服务端专用（见第八章）。

### 4.12 news · 社区资讯域（P3）

对应门面：`services.news.*`。6 个 action：`list` / `detail` / `listMine` / `submit` 由 news 云函数承载；`listPendingAudit` / `audit` 由 **review** 云函数承载（P8 周边信息核实队列，审核出口收敛——见 review 头注释）。**机审直发口径**：`news.submit` 机审通过即落 `published` 并当场发奖，命中即落 `rejected` 留档并返回 `RISK_BLOCKED`，不再前置人工复核；review 队列因此常态为空，只承载存量待核行与后台录入数据。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `news.list` | news | `query` | 已发布资讯，**公开读**。`query: { cat?, community_id?, page, pageSize }`：只出 `status=published`；`cat` 精确过滤（∈ `NEWS_CATS`）；`comms[]` 隔离；`create_time desc` 分页 |
| `news.detail` | news | `id` | 资讯详情，`view_count +1`；**未发布 / 已下架一律按 `NOT_FOUND(2001)` 处理**（含本人投稿中的 `pending` 行） |
| `news.listMine` | news | `query` | 我提供的周边信息（P7，需登录）。`query: { page, pageSize }`：按 OPENID 反查本人 `user_id` 过滤，**含全部状态**（pending/rejected/published），`create_time desc` 分页；行带 `status_text` 供「我提供的周边信息」页展示状态徽章 |
| `news.submit` | news | `payload` | 用户投稿「我来提供」。`payload: { info_type?, cat, title, content, source?, summary?, cover?, address?, longitude?, latitude?, hours?, fee?, tel?, images? }`。**P8 表单链路（传 `info_type`）**：`info_type` ∈ `NEARBY_TYPES` 7 类白名单（商家/停车场/公共卫生间/加油站/学校/医疗/其他）→ `cat` 由 `NEARBY_TO_CAT` 映射生成（商家/停车场/加油站同名映射，公共卫生间→公厕，**学校/医疗/其他→街道**）；`hours` ≤30、`fee` ≤30、`tel` ≤20、`images` ≤6；`info_type` / `hours` / `fee` / `tel` / `images` 独立字段落库（P8 起 tel 不再拼进 content）。**旧链路（仅传 `cat`）保持兼容**：`cat` ∈ `NEWS_CATS`、`title` ≤60、`content` ≤5000、`summary` ≤120（缺省取 content 前 60 字）、`source` ≤30（缺省「邻居提供」）、`address` ≤60。校验通过 → 机审（title / summary / content / address 四字段）→ **命中违禁：落 `rejected` 留档并返回 `RISK_BLOCKED(3001)`**（`msg` 带拦截提示文案）；**通过：直接落 `status=published` 立即在 `news.list` 曝光，并当场经 `lib.grant` → `coin.grant` 发规则 `near_info` +5**（V2-plan.2 D6，`ref_id='news_'+id` 幂等），不再前置人工复核 |
| `news.listPendingAudit` | review | `query` | ⚠️ 待核实投稿队列（P8，needAdmin）。`status=pending`，**create_time 升序**（先审提交早的，与 post 队列同口径）；行带 `status_text` / `time_text`，含 `info_type` / `hours` / `fee` / `tel` / `images` 字段。**机审直发后本队列常态为空，只承载存量/后台录入行** |
| `news.audit` | review | `id`, `payload` | ⚠️ 核实结论（P8，needAdmin，**仅对存量 `pending` 行生效**）。`payload: { pass, remark }`（与 user.auditVerify 同形）：`pass=true` → `status=published` + 投稿人经 `lib.grant` → `coin.grant` 发规则 `near_info` +5（V2-plan.2 D6：数值读 `coin_rules`；`ref_id='news_'+id` 查重幂等——submit 已发过则此处返回 `rewarded:false`）；`pass=false` → `status=rejected` + `remark` 必填（≤200，作为 `reject_reason` 告知投稿人）。非 `pending` 行返回 `STATE_INVALID` |

调用方：home-news-sec、`subpackage_me/pages/news`、`pages/news-detail`、`pages/publish-nearby`、`subpackage_me/pages/my-nearby`（listMine）、`subpackage_me/pages/audit`（nearby 队列：listPendingAudit/audit）。管理端 `news.listAll` / `create` / `update` / `remove` 为服务端专用（见第八章）。

### 4.13 feed · 邻里动态域（P3）

对应门面：`services.feed.*`。8 个 action：6 个由 post 云函数的 feed handler 承载（与 goods/want/apply/record 同函数，`feed.*` 方法名独立不撞车）；P9 新增 `feed.listPendingAudit` / `feed.audit` 2 个人工复核 action 由 review 云函数承载（needStaff：admin 全量 / host 仅本小区）。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `feed.list` | post | `query` | 已上线动态，**公开读**。`query: { cat?, user_id?, community_id?, page, pageSize }`：只出 `status=online`；`cat` 精确过滤（∈ `FEED_CATS`）、`user_id` 精确过滤（邻居主页用）；`comms[]` 隔离；`create_time desc` 分页 |
| `feed.detail` | post | `id` | 动态详情：`view_count +1`（仅 `online`）；**非 `online` 行仅本人与管理员可见，其余按 `NOT_FOUND` 处理**（与 news.detail 语义不同，便于作者在详情页看到审核中内容）。出参含 `liked`（布尔，当前用户是否已赞；`liked_by` 数组**不出参**）、`time_text`、`like_count` / `comment_count` / `view_count`、`comments` 内嵌数组（每项 `{ id, user_id, nickName, avatar, content, create_time }`） |
| `feed.create` | post | `data` | 发布动态。`data: { content, cat, images }`：`content` 必填 ≤ `DESC_MAX(500)`、`cat` ∈ `FEED_CATS`、`images` ≤ `MAX_GOODS_IMAGES(9)`。前置 guard（登录 → 模块开关 → 生效管控）→ 机审：命中违禁落 `rejected` 留档并返回 `RISK_BLOCKED`（不扣币）；通过：落 `status=online` / `audit_status=pass` **直接上线曝光**，并**经规则引擎 `spendCore('publish_feed')` 扣 1 柚币**（V2-plan.2 D6 反转：动态改为发布消耗、余额不足 `1001` 拦截；复核通道不再发币、两侧 `rewarded:false`）。落库同时写发布人快照（`nickName` / `avatar` / `role` / `verified`）与 `comms=[community_id]` |
| `feed.like` | post | `id` | 点赞 **toggle**（已赞则取消）：`liked_by` 数组增删 + `like_count` 同步增减，返回 `{ id, liked, like_count }`。仅 `online` 可赞；前置仅封禁拦截（不限频） |
| `feed.comment` | post | `id`, `content` | 发表评论：`content` 必填 ≤200；机审**命中即拦不落库**（返回 `RISK_BLOCKED`）；通过 push 进 `comments` 内嵌数组 + `comment_count +1`，返回评论项。仅 `online` 可评论 |
| `feed.remove` | post | `id` | 删除动态：仅本人与管理员（他人删抛 `NO_PERMISSION`），物理删除（`comments` 内嵌随之消失） |
| `feed.listPendingAudit` | review | `query` | ⚠️ 待复核动态队列（P9，needStaff）。`status=pending`，**create_time 升序**（与 post / news 队列同口径）；host 仅本小区（`comms` 严格含 `host_comm`，空 `comms` 的平台级动态只归 admin）；行带 `status_text` / `time_text` / `thumbs`（前 3 图）。**机审直发后本队列常态为空，只承载存量/后台录入行** |
| `feed.audit` | review | `id`, `payload` | ⚠️ 复核结论（P9，needStaff，**仅对存量 `pending` 行生效**）。`payload: { pass, remark }`（与 news.audit 同形）：`pass=true` → `status=online`（V2-plan.2 D6 反转：发币已前移至发布时 `publish_feed −1` 消耗，复核通道**不再发币**，两侧返回 `rewarded:false`）；`pass=false` → `status=rejected` + `remark` 必填（≤200，写 `reject_reason` 告知作者，feed-detail 页本人可见可改后重发）。非 `pending` 行返回 `STATE_INVALID` |

调用方：home-feed-sec、`pages/feed-detail`、`pages/user-home`、`pages/publish-feed`、`subpackage_me/pages/audit`（feed 队列：listPendingAudit/audit）与 admin-web 审核台（P9）。点赞与评论内嵌 feeds 文档是集合数约束下的一期取舍：无事务下「读-改-整写」存在并发覆盖风险，量小可接受（mock 与 cloud 注释互为镜像）。

### 4.14 gift · coin · 柚币域（P3）

对应门面：`services.gift.list()`、`services.coin.rank(range)`（内部转 `query`）/ `rules()` / `exchange(payload)` / `myExchanges(query)` / `log(query)`。6 个 action，**全部由 coin 云函数承载**（`gift.list` 挂在 coin 云函数，礼品域属兑换链路）。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `gift.list` | coin | —（无参） | 在线礼品全量，**公开读、不分页**：只出 `status=online`，`sort` 升序（同 `sort` 按 `create_time desc`） |
| `coin.rank` | coin | `query` | 柚币排行榜。`query: { range, includeFake? }`，`range` ∈ `week / month / half / year`（缺省 `month`）：统计窗口内 `delta > 0` 的流水汇总，**top 20**；**V2-plan.2 D7 起默认剔除 `users.isFake` 水军号，管理端传 `includeFake=true` 还原全量**。`list` 项 `{ rank, user_id, nickName, avatar, coins, verified }`（`verified` 荣誉墙金名用，字段缺省视为已实名）；`me` `{ user_id, coins, rank }`（未上榜 `rank=0`）。返回 `{ range, since, list, me }` |
| `coin.exchange` | coin | `payload` | 礼品兑换。`payload: { gift_id, quantity }`：`quantity` 缺省 1、上限 10（超出 `PARAM_INVALID`）；礼品须存在且 `online`（`STATE_INVALID`）；余额不足 `PARAM_INVALID`（msg「柚币不足，还差 N」）、库存不足 `STATE_INVALID`。**三步同序：落订单（`GEX`）→ 扣币（V2-plan.2 D6 起经规则引擎 `spendCore('exchange_gift')` 按礼品定价，流水 `type='cost'`、`rule='exchange_gift'`、含 `balance_after`）→ 扣库存**，无事务、任一步失败可靠订单反查。返回 `{ order, balance }` |
| `coin.log` | coin | `query` | 我的柚币流水。`query: { page, pageSize }` 分页，`list` 项含 `time_text` 与 `rule`（规则键，V2-plan.2 D6 起流水必带）；返回体额外带 `balance`（当前余额） |
| `coin.myExchanges` | coin | `query` | 我的兑换记录（实物订单 + 商家券，需登录）。`query: { page, pageSize }`：返回 `{ list, page, pageSize, total, hasMore }`，行含礼品快照、`kind`（`physical` / `coupon`）、券码 / 有效期 / 使用时间与状态文案（券订单状态 `pending` 待使用 / `used` 已核销 / `canceled` 已取消） |
| `coin.rules` | coin | —（无参） | 15 条柚币规则全量，**公开读**：内置骨架 + `coin_rules` 集合覆盖行（`delta` / `dailyLimit` / `enabled` / `once` / `remark`）。客户端展示统一经 `services.coin.rules()`（60s 进程内缓存 + 并发去重 + 内置默认兜底），后台改配置后小程序最长 1 分钟自动刷新，无需发版 |

调用方：home-ex-sec、`subpackage_me/pages/exchange`、`subpackage_me/pages/my-exchanges`、`pages/gift-detail`、home-hot-sec（rank）、`subpackage_me/pages/coin-log` 与各发布/奖励页（rules）。`coin.grant` / `coin.spend` / `coin.touch` / `coin.saveRule` 与旧 `coin.reward` 均为服务端专用（**拒绝小程序端直调**，见第八章）；礼品详情无独立 `gift.get` action——`gift-detail` 页以 `gift.list()` 全量后按 id 过滤。柚币数值规则（15 条）由 `coin.rules` 公开读（coin-log 页说明文案 + admin-web「柚币配置」panel），数值落 `coin_rules` 集合、缺失回退内置默认。

### 4.15 dazi · 找搭子域（P5）

对应门面：`services.dazi.*`。8 个 action，由 dazi 云函数承载（P1 建函数、P5 接客户端 ROUTES）。一期降级（D5）：图文帖 + 评论；`joinDazi` 报名 / 成团判定 / 进群 / 活动完成奖励明确缓做（V2-plan.2 D6：`dazi_join` / `dazi_host` / `publish_dazi` 规则预留但 `enabled=false`，一期不发不扣），`cur/max 人`、`fee`、成员头像、成团状态 tag **不落库不出参**。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `dazi.list` | dazi | `query` | 已上线帖子，**公开读**。`query: { cat?, community_id?, page, pageSize }`：只出 `status=online`；`cat` 精确过滤（∈ `DAZI_CATS` 7 项，原型的 emoji 匹配改为字段匹配）；`comms[]` 隔离；排序**置顶优先**（`top desc`，同档 `create_time desc`）后分页 |
| `dazi.detail` | dazi | `id` | 帖子详情：`view_count +1`（仅 `online`）；**非 `online` 行仅本人与管理员可见，其余按 `NOT_FOUND` 处理**（与 feed.detail 同语义，便于发起人在详情页看到待审内容） |
| `dazi.create` | dazi | `payload` | 发布图文帖。`payload: { title, cat, description, images }`：`title` 必填 ≤ `TITLE_MAX(30)`、`cat` ∈ `DAZI_CATS`、`description` 必填 ≤ `DESC_MAX(500)`、`images` ≤9。前置 needPublishable（登录 → 模块开关 → 生效管控）→ 机审：命中违禁落 `rejected` 留档并返回 `RISK_BLOCKED`；通过：落 `status=online` **直接上线曝光**，不再前置人工复核。**一期不发不扣**（V2-plan.2 D6：`publish_dazi` / `dazi_join` / `dazi_host` 规则均 `enabled=false`，D5 降级不接柚币链路）。落库写发布人快照（`nickName` / `avatar`）与 `comms=[community_id]` |
| `dazi.listMine` | dazi | `query` | 我的发布（全部状态）。`query: { page, pageSize }`，`create_time desc` 分页 |
| `dazi.remove` | dazi | `id` | 删除帖子：仅本人与管理员（他人删抛 `NO_PERMISSION`）；**连带物理删除 `dazi_comments` 该帖全部评论**，返回 `{ id, removed_comments }` |
| `dazi.comments` | dazi | `query` | 评论列表，**公开读**。`query: { post_id, page, pageSize }`：`post_id` 必填（缺省抛 `PARAM_INVALID`），只出 `status=online`，**时间正序**（对话感） |
| `dazi.comment` | dazi | `payload` | 发表评论。`payload: { post_id, content }`：`content` 必填 ≤200；帖须存在且 `online`；前置 needWritable（仅封禁拦截，评论不限频）；机审**命中即拦不落库**（返回 `RISK_BLOCKED`，不入人工复核队列——与 IM 消息同级，刻意取舍）；通过写 `dazi_comments` **独立表**（区别于 feeds 内嵌评论）+ 帖 `comment_count +1`，返回评论项 |
| `dazi.removeComment` | dazi | `id` | 删除评论：仅本人与管理员（`needOwner`）；删行 + 帖 `comment_count -1`（`Math.max(0,…)` 防负），返回 `{ id }` |

调用方：`pages/neighbor`（nbDazi 板块，置顶帖渲染黄底 top-card）、`pages/dazi-detail`（评论区 / 「💬 咨询」）、`pages/publish-dazi`（时间 / 人数上限 / 地点 / 费用四字段已删）。评论走独立表是「删帖连带 + 计数两处维护」的取舍（mock 与 cloud 注释互为镜像）；「💬 咨询」依赖的非申请类会话（convs）属 P6，一期按 P4 私聊同款降级提示。

### 4.16 invite · 邀请裂变域（V2-plan.2）

对应门面：`services.invite.*`。5 个客户端 action，由 invite 云函数承载（V2-plan.2 新增的第 12 个云函数）；另有 `gen` / `list` / `update` / `stats` 4 个管理端 action 为服务端专用（见第八章）。三集合数据流：`invites`（码表：channel 渠道码 / user 用户码）、`shares`（每次分享一行）、`referrals`（`to_openid` 唯一归因）。

| action | 云函数 | event 参数 | 说明 |
| --- | --- | --- | --- |
| `invite.myCode` | invite | —（无参） | 我的专属码：一人一码，首次调用懒建（8 位去混淆字符集，`IV_` 前缀）。返回 `{ id, code, name, open_count, reg_count }` |
| `invite.shareCreate` | invite | `payload` | 分享前建行。`payload: { page, title }`（`title` 截断 ≤ `TITLE_MAX`）→ `{ share_id }`（拼进分享路径）。**分享次数 = shares 行数口径**，同一 share_id 被多个好友打开累计 `view_count` |
| `invite.shareView` | invite | `id` | 好友打开分享落地：`view_count +1`；**owner ≠ opener 时**给分享者经 `lib.grant` → `coin.grant` 发规则 `share` +3（`dailyLimit=1` 引擎按 openid + 规则 + 东八区自然日全量卡；`ref_id='share_<share_id>'` 同一分享幂等，跨分享刷量交给引擎；自己回看计入 view 不发币；发放失败静默——打开统计与奖励解耦）。返回 `{ view_count, rewarded }` |
| `invite.resolve` | invite | `inv` | 新用户首开归因（邀请码 / share_id 共用该键）：码不存在或渠道码停用返回 `{ attributed:false, reason }` **不挡用户进入**；命中则打开量按次 +1（老用户重复扫码也是一次投放触达，先于幂等判定）→ referrals 幂等预落（`to_openid` 唯一，先到先得、后扫其他码不覆盖）。**未注册用户可调用**（openid 取 WXContext） |
| `invite.bind` | invite | —（无参） | 注册完成后绑定归因：`referrals.reg 0→1` → `invites` / `shares` 的 `reg_count +1` → 归属人经 `coin.grant` 发规则 `invite_success` +30（`ref_id='invite_<被邀请人 openid>'` 幂等，同一被邀请人重复注册也只发一次；**渠道码无自然人归属只计数不发币**）。无归因行 / 已转化均静默返回，**绝不在注册链路上抛错** |

调用方：`subpackage_me/pages/invite`（「邀请有礼」页 myCode + 分享）、`utils/share.js`（shareCreate / shareView / resolve / bind 全链路封装，app.js 启动归因与 register 收尾绑定均经此转发）。防刷三道闸：referrals 单归因（先到先得）、invite_success ref_id 幂等、share dailyLimit 引擎全量卡。

---

## 五、关键业务流程时序

### 5.1 发布 → 机审 → 直发上架

1. 用户填写表单并勾选免责声明 → 前端校验字段长度、图片张数
2. `goods.create`（或 `want.create`），云函数依序校验：登录 → 免责声明 → 模块开关/灰度 → 定位 → 管控 → 今日限额 → 违禁词机审
3. **机审通过 → 落库 `status = open`（闲置）/ `valid`（求物）、`audit_status = pass`，立即在公开列表曝光**；柚币发布消耗（`publish_swap −5` / `publish_want −2`）只在此分支扣减
4. **机审命中 → 落库 `status = rejected`、`audit_status = machine_reject` 留档**（不曝光）。⚠️ 云函数此时**仍返回成功**，由 `services/post.service.js` 拦成 `AUDIT_REJECT` 给前端明确提示；命中不扣柚币
5. 上架后进入公开列表，按 LBS 双重半径过滤后曝光
6. 后台人工处置能力保留（`goods.audit` / `want.audit` / `listPendingAudit`、举报下架），但发布链路不再产生 `pending_audit` 行——**这些队列常态为空，只承载存量数据与举报工单**。人工驳回写 `manual_reject` + `reject_reason`

> 其它发布域同口径：`news.submit` 通过 → `published` 并当场发 `near_info +5`；命中 → 接口失败 `RISK_BLOCKED(3001)`，`msg` 带「测试拦截提示文案」，仍落库 `rejected` 留档。`feed.create` / `dazi.create` 命中 → `RISK_BLOCKED`，通过 → `online`。

### 5.2 申请 → 同意 → 建会话 → 协商

1. 申请人 `apply.create`，校验链见 4.4.1；留言命中风控则 3001 且**不落库**
2. 落库 `status = pending`，帖子 `status → applying`，`apply_count + 1`
3. 发布者在「我收到的申请」逐条处理
4. `apply.agree` → 同一事务内完成 6 步副作用（见 4.4.2）：同意 → 其余自动婉拒 → 帖子 `negotiating` → 生成 `S_<apply_id>` → 写系统消息（`chat.pushSystem`）→ 通知
5. 双方进入 IM，可继续协商或直接确认成交；消息实时性与离线触达见第七章
6. 协商破裂 → `apply.terminate`，帖子回到可申请态

### 5.3 IM 风控

1. 发送方提交消息 → 服务层**不做前置拦截**，直接透传 `chat.send`
2. 云函数命中引流规则 → **照常落库** `blocked = 1` + `block_reason`（取证）
3. 返回 `RISK_BLOCKED(3001)` + `{ reason }`
4. 前端清空输入框、toast 提示、在气泡位置渲染「已拦截」占位
5. 后续读取时，`blocked` 消息对**双方**均隐藏正文
6. 举报取证：`chat.exportSession` 与工单详情的 `chat_evidence` 可还原完整（含被拦截）聊天记录；聊天记录**持久化留存**

### 5.4 双向确认成交 → 评价 → 信用分

1. 申请处于 `agreed`，任一方点击「确认成交」，弹窗采集 `deal_place`
2. `record.confirmDeal` → 首次调用创建记录（`status = pending`），置位己方确认标记
3. 对方确认后 → `status = done`，写 `deal_time`；帖子与申请同步置 `done`；**仅响应方（申请人）经 `coin.grant` 发规则 `respond_success` +15**（V2-plan.2 D6：发布方不加分；`ref_id='DEAL_'+记录id` 幂等，coin 云函数记账）
4. **7 天评价窗口**以 `deal_time` 为基准（`EVAL_WINDOW_DAYS = 7`）
5. `evaluate.canEvaluate` 校验资格 → 通过则 `evaluate.create`，评分 1~5 星 + 标签 + 内容
6. 双向可各评一次，`record.from_evaluated` / `to_evaluated` 分别置位
7. 信用分聚合：仅 `status = pass` 的评价计入 `score`（平均分）与 `good_rate`（好评率）
8. 信用状态判定：存在 `effective` 管控 → `limited`；否则有历史管控记录或平均分 <4 → `violation`；否则 `good`

### 5.5 举报 → 工单 → 处置 → 联动

1. 用户多入口发起举报：帖子详情、IM 会话、用户主页
2. `report.create`，云函数按 `target_type` 回查填充 `target_title` / `target_user_id`
3. 落库 `status = pending`，可由风控链路写入 `evidence`
4. ⚠️ 管理端 `report.list` 拉取工单（`pending` 优先排序）
5. ⚠️ `report.handle`，6 种处置结果（P8 增 `valid` 核实有效档：报错核实通过只奖励报错人，不处置被举报方；见 4.7.2）
6. 联动：`offline` 下架帖子；`limit_publish` / `ban` 写入管控集合并影响后续发布与申请的前置校验
7. 处置完成 → `status = handled`，写 `handle_time` 与 `side_effects`，并写 `operation_logs` 审计
8. 举报人可在「我的举报」查看进度；`report.statistics` 提供运营看板数据

---

## 六、数据字典

> 枚举**双份事实源**：客户端 [core/config.js](file:///d:/practise/Item-Item_swap/core/config.js) 与云函数侧 `cloudfunctions/_shared/enums.js`（经 `sync-cloud-lib.js` 分发）。**改一处必须同步另一侧**，否则 mock↔cloud 比对与页面渲染会出现漂移。

### 6.1 物品分类 `CATEGORY_OPTIONS`

家具家居 ｜ 数码电子 ｜ 母婴玩具 ｜ 图书文具 ｜ 服饰鞋包 ｜ 运动户外 ｜ 厨具餐具 ｜ 绿植园艺 ｜ 日用百货 ｜ 美妆个护 ｜ 其他

> 共 11 项（「美妆个护」为对齐柚安觅原型 `swapCats` 新增，dev-plan-v2 R5）；展示层与原型 8 个业务分类的双向收敛见 `core/dict.js`。

### 6.2 枚举总表

| 分组 | 英文 key | 中文文案 | 适用对象 |
| --- | --- | --- | --- |
| 帖子类型 | `exchange` | 置换（以物换物） | 闲置帖 `type` |
| | `sale` | 闲置出售 | 闲置帖 `type` |
| 求物类型 | `exchange` | 以物换物 | 求物帖 `want_type` |
| | `purchase` | 不置换，当面购买 | 求物帖 `want_type` |
| 闲置帖状态 | `pending_audit` / `open` / `applying` / `negotiating` / `done` / `offline` / `rejected` | 待审核 / 待置换 / 待处理申请 / 协商中 / 已完成 / 已下架 / 已驳回 | idles.status（`pending_audit` 为存量值，机审直发后新帖不再产生） |
| 求物帖状态 | `pending_audit` / `valid` / `negotiating` / `done` / `offline` / `rejected` | 待审核 / 有效 / 协商中 / 已达成置换 / 已下架 / 已驳回 | wants.status（注意：**没有 `applying`**；`pending_audit` 同上） |
| 审核状态 | `pending` / `machine_reject` / `pass` / `manual_reject` | 待人工复核 / 机器初审驳回 / 审核通过 / 人工驳回 | audit_status（**机审直发口径**：通过写 `pass`，命中写 `machine_reject`；`pending` 仅存量行，`manual_reject` 仅后台人工下架时写） |
| 申请状态 | `pending` / `agreed` / `rejected` / `canceled` / `done` | 待处理 / 已同意 / 已拒绝 / 已取消 / 已完成 | applies.status |
| 成交状态 | `pending` / `done` / `canceled` | 待双方确认 / 已成交 / 已取消 | swap_records.status |
| 工单状态 | `pending` / `processing` / `handled` / `archived` | 待处理 / 处理中 / 已处理 / 已归档 | reports.status |
| 举报对象 | `goods` / `want` / `user` / `message` / `news` / `feed` / `dazi` | — | reports.target_type（P8 报错与举报统一工单，7 类） |
| 管控类型 | `limit_publish` / `ban` | 临时限制发布 / 模块永久封禁 | user_controls.type |
| 管控状态 | `effective` / `released` / `expired` | 生效中 / 已解除 / 已到期 | user_controls.status |
| 信用状态 | `good` / `violation` / `limited` | 信用良好 / 有违规记录 / 已被限制 | 派生 credit |
| 成色 | — | 全新 / 几乎全新 / 轻微使用 / 明显瑕疵 / 破损 | idles.condition |
| 曝光半径 | — | 1 / 2 / 3（km） | expose_radius |
| 推送模式 | `auto` / `watch` / `poll` | 自动 / 强制实时通道 / 只轮询 | config `push_mode` |

### 6.3 排序选项 `SORT_OPTIONS`

| value | label |
| --- | --- |
| `time_desc` | 最新发布（默认，置顶帖优先，见 4.3 `setTop`） |
| `time_asc` | 最早发布 |
| `distance_asc` | 距离最近 |

### 6.4 评价标签 `EVAL_TAGS`

物品与描述一致 ｜ 守时 ｜ 沟通顺畅 ｜ 邻里友善 ｜ 瑕疵已提前说明 ｜ 沟通一般 ｜ 迟到 ｜ 描述不符

### 6.5 举报类型 `REPORT_TYPES`

信息不准确 ｜ 违禁物品 ｜ 物品描述虚假 ｜ 隐瞒瑕疵 ｜ 广告刷屏 ｜ 诱导站外交易 ｜ 辱骂骚扰 ｜ 其他

> P8 首位插「信息不准确」（资讯/动态/闲置/搭子四类报错的主选类型，配套 `handle_result=valid` 核实有效档）。

### 6.6 数量与长度上限 `LIMITS`

| 常量 | 值 | 适用 |
| --- | --- | --- |
| `PAGE_SIZE` | 20 | 列表默认分页 |
| `MAX_GOODS_IMAGES` | 9 | 闲置帖图片 |
| `MAX_WANT_IMAGES` | 6 | 求物帖图片 |
| `MAX_EVAL_IMAGES` | 3 | 评价图片 |
| `MAX_REPORT_IMAGES` | 3 | 举报凭证 |
| `TITLE_MAX` | 30 | 标题 |
| `DESC_MAX` | 500 | 描述 |
| `DEFECT_MAX` | 200 | 瑕疵说明 |
| `WANT_ITEM_MAX` | 60 | 可交换物品描述 |
| `MESSAGE_MAX` | 100 | IM 消息 |
| `APPLY_MESSAGE_MAX` | 100 | 申请留言 |
| `REMARK_MAX` | 200 | 备注 / 举报说明 |
| `NEARBY_IMAGES_MAX` | 6 | 周边信息投稿现场照片（P8） |
| `NEARBY_HOURS_MAX` | 30 | 营业 / 开放时间（P8） |
| `NEARBY_FEE_MAX` | 30 | 价格 / 费用（P8） |
| `NEARBY_TEL_MAX` | 20 | 联系电话（P8） |
| `DEFAULT_MAX_RADIUS` | 3 | 最大曝光半径 km |
| `DEFAULT_DAILY_PUBLISH_LIMIT` | 5 | 每日发布上限 |

---

## 七、IM 实时通道

IM 的实时性由「实时推送通道 + 增量轮询兜底」共同保证，前端实现在 [core/socket.js](file:///d:/practise/Item-Item_swap/core/socket.js)（传输与状态机）与 `services/push.service.js`（业务事件分发）。通道与数据源绑定：

| 数据源 | 实时通道 | 说明 |
| --- | --- | --- |
| mock | 本地内存通道 | 不建真实连接，`channel='local'`、状态直接 `open`，由 mock 数据层 `emitLocal()` 注入帧；`mock_auto_reply=1` 时发消息 1.2s 自动补一条对端回复 |
| cloud | **云数据库 `watch()`**（P6 已接入，dev-plan-v2 R1） | 微信云开发不支持自建 WebSocket；cloud 模式以 `db.collection('messages').where({ to_user_id }).watch()` 订阅推送替代（`socket.js` 的 `openWatch`，建连超时 8s）。**watch 帧在 socket 层归一为与长连接一致的 `{ session_id, message, to_user_id }`**（跳过 dequeue 与已读态变更），push.service 零感知；watch 不可用（超并发上限约 50 / 建连失败）时自动降级 `since` 增量轮询 |

### 7.1 通道状态机与降级

```
watch 不可用 / 超并发上限 / 建连失败
  └─ 指数退避重连：1s → 2s → 4s → 8s → 16s（上限 30s），最多 5 次（SOCKET_MAX_RETRY）
       ├─ 任一次成功 → 状态回到 open，页面停止轮询，重连计数归零
       └─ 5 次全部失败 → 彻底降级为轮询，不再自动重连（避免后台无谓耗电），
                        直到下次进入页面 / 切换数据源 / 重新登录时重新 connect
```

**降级期间业务不中断**：通道状态非 `open` 时 `shouldPoll()` 为 `true`；但**会话页与会话列表页都不依赖 `shouldPoll()` 判断**——只要页面可见就按 `poll_interval` 起定时器（会话页走 `since` 游标，列表页整体静默刷新），因为 watch 可能「建连成功却收不到变更」（`messages` 集合客户端读权限受限时只返回空快照）。推送正常时轮询只是每轮多一次小查询，消息按 `id` 去重，不会重复渲染。页面隐藏（`onHide`）时定时器停摆，回到前台（`onShow`）先补拉一次再恢复定时。

### 7.2 帧格式（事件契约）

通道事件统一为：

```json
{ "type": "chat_message", "data": { } }
```

`type` 取值：

| type | data 结构 | 触发时机 |
| --- | --- | --- |
| `chat_message` | `{ session_id, message, to_user_id }`，`message` 为**完整消息行**（结构同 `chat.listMessages` 的 list 项，含 `blocked` / `read_flag` / `create_time`） | 一方发消息、系统消息写入后，推给会话双方 |
| `chat_read` | `{ session_id, user_id }` | 一方 `chat.markRead` 后，推给**对方** |
| `chat_session` | 会话行（结构同 `chat.listSessions` 的 list 项） | 申请被同意/婉拒、成交确认等导致会话状态变化 |
| `notice` | `{ type, title, content, route, biz_id }` | 其它业务通知（评价、举报处置结果等） |

> ⚠️ `message` 必须是落库后的完整行（含服务端生成的 `id` 与 `create_time`）。前端依赖 `id` 去重、依赖 `create_time` 推进增量游标；缺失会导致消息重复渲染或轮询兜底失效。watch 直读数据库拿到的是 `_id` 字段，`core/socket.js` 已在出口统一补 `id`（与云函数 `lib.pub` 的 `_id → id` 映射一致），并跳过建连时的 `init` 存量快照，避免把历史未读一次性投成新消息通知。
>
> ⚠️ `to_user_id` 必填。前端会用它过滤掉不属于自己的帧，缺失会被当作全量投递处理。
>
> `blocked = 1` 的消息**只推给发送方本人**（用于展示「已拦截」占位），不要推给接收方。
>
> mock 本地通道注入的帧与 watch 推送的帧走**同一条渲染路径**，前端不区分来源。

### 7.3 通道模式与配置项

| 配置键 | 默认 | 说明 |
| --- | --- | --- |
| `push_mode` | `auto` | `auto` 自动选择（mock 走本地通道，cloud 走 watch，不可用降级轮询）；`watch` 强制实时通道；`poll` 完全禁用实时通道，只用轮询 |
| `socket_url` | 空 | 长连接地址（历史逃生通道，云开发无自建 WebSocket 后仅在特殊联调场景使用）；留空即直接走轮询/watch |
| `poll_interval` | `5000` | 轮询间隔（毫秒），**前端有 2000ms 下限保护**（`POLL_MIN_INTERVAL_MS`），下发小于该值会被抬高 |
| `mock_auto_reply` | `1` | 仅 mock 数据源生效：置 `1` 时发消息后 1.2s 自动补一条对端回复并本地推送，用于无后端联调实时链路 |

模式优先级：**页面 URL query（`?push=watch` / `?push=poll` / `?ws=wss://…`）> 后端 `push_mode` > 本地默认 `auto`**。
URL query 指定的模式不会被后端下发的配置覆盖，便于线上排障时临时切换验证。

### 7.4 离线触达

小程序被杀 / 用户不在前台时，靠**订阅消息**触达：进会话页时申请一次 `chat_message` 模板授权（用户拒绝不阻塞），推送失败时改发订阅消息，落地页为会话页路由 + `session_id`。

> 云函数侧只需保证「消息落库后尽力推帧」，推失败不必重试——前端轮询与 `since` 游标已覆盖丢帧场景，重复推送也由前端去重消化。

---

## 八、服务端专用 action（不在 140 个客户端 action 之列）

P3 起 `coin` / `banner` / `news`、P5 起 `dazi`、V2-plan.2 起 `invite` 已承接客户端路由（见 4.11–4.16），**整函数服务端专用的只剩 `track` 一个**（`check-cloud-routes.js` 的 `SERVER_ONLY` 函数级登记）；其余为各云函数挂载但**无客户端 ROUTES** 的专用 action（`SERVER_ONLY_ACTIONS` 登记），供云函数互调、admin-web（P9）或后续阶段页面接入：

| 归属 | 专用 action | 职责与使用方 |
| --- | --- | --- |
| `coin` | `grant` / `spend` / `touch` / `saveRule` | V2-plan.2 D6 规则引擎服务端入口，均拒绝小程序端直调（`assertServerCall` 按 `getWXContext().SOURCE` 判定）。业务云函数一律经 `_shared/lib.js` 的 `grant()` / `spend()` 转发，**只允许引用规则键、禁写死 delta**，数值读 `coin_rules`（缺失回退内置 15 条默认）：`grant` 发奖（`once` / `dailyLimit` 防刷 + `ref_id` 幂等，接线点见各业务行）、`spend` 扣币（余额不足 `1001` 拦截，发布链路与兑换走此口）、`touch` 活跃签到（维护 `users.activeDates`，`daily_login +2` / `active7 +20`）、`saveRule` 管理写（仅允许修内置键）。全项目唯一允许修改 `users.coins` 的位置 |
| `coin` | `reward` | **废弃兼容层**（R11 存量保留）：旧 `{ userId, event, ref }` 入参转调规则引擎，流水 `rule` 为空串、不参与 `once` / `dailyLimit` 防刷；新业务一律走 `grant` 规则键，禁止再接 |
| `coin` | `gift.listAll` / `gift.create` / `gift.update` / `gift.remove` / `exchange.listAll` / `exchange.ship` | 礼品与兑换订单管理端（P9 admin-web 柚币 panel，needAdmin + 审计）：`create` / `update` 全字段校验（上下架即改 `status`）、`remove` 有订单引用时拒删（提示改为下架）、`exchange.ship` 幂等发货 `pending → shipped`（写 `ship_remark` / `ship_time`） |
| `banner` | `listAll` / `create` / `update` / `remove` | 管理端轮播 CRUD（P9 admin-panel：`needAdmin` 鉴权 + 审计），一期客户端无对应界面 |
| `news` | `listAll` / `create` / `update` / `remove` | 管理端资讯 CRUD（P9 admin-panel，含投稿复核队列与上下架管理） |
| `admin` | `seed` | 系统无管理员时免鉴权初始化（R8 逃生通道，仅云控制台手动调用）；存在管理员后再调必须 `needAdmin` 校验与审计 |
| `admin` | `host.list` / `host.appoint` / `host.dismiss` | 主理人任命链（P9 admin-web「权限与主理人」panel，needAdmin + 审计）：`appoint` 任命 / 换绑（`payload { user_id, comm_id }`，写 `role='host'` + `host_comm` + `host_appointed_time`，首次任命记 `host_pre_role`，管理员不可被任命）；`dismiss` 卸任恢复 `host_pre_role`（目标非 host 抛 `STATE_INVALID`，幂等防误操作）；`list` 主理人列表（含绑定小区名，按任命时间倒序） |
| `admin` | `dash` / `active` / `funnel` | 数据看板三面板（V2-plan.2，needStaff）：`dash` 8 值 KPI + 注册/交易漏斗 + 14 天核心趋势 + 活跃行为分布（读 `user_actions` / `trade_events` / `invites` / `shares` / `coin_logs`）；`active` 5 值 KPI + 按用户活跃汇总 + 最近 200 条明细；`funnel` swap / dazi 双漏斗 + 成交率。`query.includeFake` 缺省 false——**D7 水军剔除全站口径**（`users.isFake` 行为不计入 KPI 与列表，勾「含水军数据」传 true 还原） |
| `admin` | `fakeList` / `fakeMark` | 水军号管理（V2-plan.2 D7，needAdmin + 审计）：`fakeList` `isFake=true` 列表（按标记时间倒序）；`fakeMark` 标记 / 取消（标记管理员或自己被拒）。`isFake` 只改统计口径不做功能限制，封禁仍走 `user_controls`，两套机制互不掺和 |
| `admin` | `coinRules` / `saveCoinRule` | 柚币规则配置（V2-plan.2 D6，needAdmin）：读全量 15 条（内置骨架 + `coin_rules` 覆盖行）/ 改单条（`delta` / `dailyLimit` / `once` / `enabled` / `remark`，15 条之外的键一律拒绝写）。admin 侧直接读写集合**不跨函数转调**（callFunction 后被调方 OPENID 为空会被 `coin.saveRule` 的 needAdmin 拒），冒烟脚本比对与 `coin.rules` 输出逐字段一致 |
| `admin` | `shopList` / `shopSave` / `shopToggle` | 积分商城（V2-plan.2，needAdmin + 审计）：gifts 同一集合的第二管理入口（`gift.*` 为 P9 既有契约、`shop.*` 为原型面板正式命名）——全量列表（含下架 + 兑换订单数）/ 新增编辑 / 上下架；兑换订单发货维持 `exchange.listAll` / `exchange.ship` 既有契约 |
| `admin` | `contentOffline` / `contentRemove` | 队列外运营动作（V2-plan.2）：对**已上架**内容紧急下架（needStaff，host 仅本小区）/ 删除（仅 admin，dev-plan-v2 权限矩阵独有项）。四类队列的「通过 / 驳回 / 置顶」走既有 review 契约（goods / want / feed / news.audit，admin-web 直调），本对不重复 |
| `invite` | `gen` / `list` / `update` / `stats` | 邀请码管理与转化统计（admin-web「邀请码管理」/「分享转化」panel）：`gen` 渠道码生成（needAdmin + 审计，`name` ≤20）；`list` 码表分页（needStaff，host 可看投放效果，`type` 过滤）；`update` 渠道码改名 / 停用（needAdmin，用户码不可操作）；`stats` 分享转化聚合（needStaff，shares 按页面分组：分享次数 = 行数、查看量 = `view_count` 和、注册量 = `reg_count` 和、`rate` 转化率） |
| `track`（整函数） | 6 个：`report` / `act` / `trade` / `list` / `daily` / `overview` | `report` 埋点上报由客户端 `core/cloud.js` 的 `track()` **直调**（fire-and-forget，不经适配层 ROUTES；写 `stats`，`TRACK_EVENTS` 19 事件白名单，未登录也允许，成败均静默）。V2-plan.2 D5 埋点分流后另两通道同款直调：`act` 写 `user_actions`（13 行为白名单，`utils/action.js` 的 act() 上报，「用户活跃」panel 数据源）、`trade` 写 `trade_events`（swap / dazi × create / join / quit / success / fail 漏斗白名单，`bizId` 必填为去重键，trade() 上报）。`list` 明细分页 / `daily` 按天聚合 / `overview` 看板聚合（4 KPI + 14 天四折线）为 P9 看板专用；`overview` needStaff（admin 全量、host 本小区），出参 `scope` 兼作 admin-web 登录身份探明（空 = admin / `'C00x'` = host） |

---

## 九、一期范围边界

| 项 | 状态 |
| --- | --- |
| 管理后台 admin-web UI | dev-plan-v2 **P9 交付**（`admin-web/index.html` + `@cloudbase/js-sdk`，静态托管云开发）；本契约 admin 域 10 个 action 已实现并冻结 |
| dazi 报名 / 成团判定 / 人数上限 / 费用 / 进群 / 活动完成奖励 | ❌ 缓做（dev-plan-v2 P5 明确降级：一期只做图文 + 评论） |
| 线上支付 / 担保交易 / 物流快递 / 会员积分 / 付费置顶 / 直播 | ❌ 不做 |
| 云存储直传（`wx.cloud.uploadFile`） | **P6 已接入**（`core/upload.js` 的 `pickSink()`：cloud 模式直传云存储拿 fileID，随 chat 图片消息 / 图片九宫格生效）；mock 仍走本地 saveFile 持久化，host 走宿主上传接口 |
| `msgSecCheck` / `imgSecCheck` 内容安全 API | 调用位预留（R9），一期机审为词库实现 |

---

## 附录 A：REST 契约归档（V1.4，已废弃）

> dev-plan-v2 §0 决策 D2 确定后端选型为微信云开发后，`adapters/remote/` 与 `core/request.js` 已删除，REST 通路**永不部署**。本附录仅保留映射规则供对照历史文档 / git 历史（V1.4 全文）使用。

**映射规则**：

1. 门面方法名（`services.*` 调用面）在 REST → 云函数迁移中**全部不变**，页面与 service 层零改动
2. 原 HTTP 路径 → `'<group>.<method>'` action 字符串；原 body / query 字段 → event 具名字段（参数名以 [adapters/cloud/index.js](file:///d:/practise/Item-Item_swap/adapters/cloud/index.js) ROUTES 为准）
3. 原响应 `{ code, data, msg }` → `{ ok, code, data, msg }`；原 HTTP 状态码语义收敛为业务码（见 2.2 映射表）
4. 原 `authorization` 请求头鉴权 → `OPENID` 服务端身份（见 2.3），token 字段仅透传

**分组对照**（门面方法数 92，为 V1.4 归档时点数字；经 P2 +2、P3 +14、P5 +8、P6 +6、P7 +6（实名 3 + 我的周边 1 + 置顶 2）、P8 +2（周边信息核实 listPendingAudit / audit）、P9 +2（动态人工复核 feed.listPendingAudit / feed.audit）、V2-plan.2 +6（user.touch 1 + invite 域 5）、登录改造 +2（user.sendSmsCode / user.loginByWechat）已增至 140，现行计数见第一章）：

| group | 方法数 | 原 REST 路径模式 | 现云函数归属 |
| --- | --- | --- | --- |
| user | 15 | `/user/*`、`/user/login/*`、`/user/sync-host`、`/admin/control*`、`/admin/users` | user / login / admin |
| config | 6 | `/config/*`、`/admin/config*` | admin |
| goods | 14 | `/goods/*`、`/admin/goods/*`（`/post/daily-count` 共用） | post / review |
| want | 14 | `/want/*`、`/admin/want/*`（`/post/daily-count` 共用） | post / review |
| apply | 10 | `/apply/*` | post |
| record | 6 | `/record/*` | post |
| evaluate | 8 | `/evaluate/*`、`/admin/evaluate/*` | user / review |
| report | 6 | `/report/*`、`/admin/report*` | review |
| favorite | 4 | `/favorite/*` | user |
| chat | 9 | `/chat/*` | msg |
