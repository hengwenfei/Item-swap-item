# 柚安觅（U & ME）社区邻里小程序 · 全量开发计划

- 文档版本：V2-plan.2（2026-10-25）
- 本次修订：据两份高保真原型对齐 —— **修正来源文件映射**（此前 index.html / index1.html 写反）、柚币升级为**可配置 15 条规则经济**、新增**邀请裂变**链路、后台 **6 → 12 panel**、全站**水军剔除**、视图 37 → 39（新增邀请页）
- 取代：`docs/dev-plan.md`（V1.4-plan.1，仅覆盖置换模块，降级为本计划的**置换模块附录**）
- 需求来源：
  - `需求文档/index.html` — 柚安觅高保真原型 V3（**小程序前端**，39 个视图，含「邀请好友」裂变页）
  - `需求文档/index1.html` — 柚安觅**运营管理后台**原型（**12 个 panel**，柚币新规：积极响应 +15 / 参与成团 +10，更新于 2026-10-24）
  - `需求文档/2026-10-21-17-09-03/output/prd-youanmi/stage1/final_draft.md` — PRD V1.0（10 章）
  - `需求文档/README.md` — 工程侧数据模型与集合字段

---

## 0. 已确认的架构决策

| # | 决策项 | 结论 | 直接后果 |
|---|---|---|---|
| D1 | 打包形态 | **置换页提升为主包页，放弃 `independent`** | `subpackage_exchange/{core,services,adapters,styles,components}` 提升为根级共享代码；`HOST_CONTRACT` 跨包传参机制作废，改走 `app.globalData` + 全局 store |
| D2 | 后端选型 | **微信云开发（云函数 + 云数据库 + 云存储）** | `apiMode` 枚举 `mock/remote` → **`mock/cloud`**；`apiBaseUrl` → `envId`；`docs/db-schema.sql`（11 张 MySQL 表）作废，改为集合字段 + 索引清单；`api-contract.md` REST 八章重写为云函数契约（REST 留附录） |
| D3 | 视觉与字典 | **以柚安觅为准，整体换肤 + 字典映射层** | `styles/variables.wxss` 全量重写；新增 `core/dict.js` 双向映射；**DB / service 层枚举不动**，映射只在展示层收敛 |
| D4 | 一期范围 | **原型 39 视图全量实现**（含邀请裂变页） | 需 `custom-tab-bar`；页面总数 41，主包/分包划分见 §1.2 |
| D5 | 找搭子 | **降级：只做图文发送 + 评论**（用户原话约束，D4 的唯一削减项） | 报名/成团/人数上限/费用/进群/`dazi_join`+10/`dazi_host`+10 全部缓做（柚币规则内置但 `enabled=false`，二期开） |
| D6 | **柚币经济** | **升级为服务端可配置的 15 条规则引擎**（`coin_rules` 集合），废弃「写死 4 条 config」 | `coin` 云函数新增 `rules/saveRule/grant/spend/touch`；所有加减币统一走 `coin.grant(rule)` / `coin.spend(rule)`；后台「柚币配置」panel 直接改数值即生效；**成交奖励规则变更**：置换/求物成交由「双方各 +10」改为 **`respond_success` 积极响应 +15，仅响应方获得，发布方不加分** |
| D7 | **数据口径** | **全站水军剔除**：`users.isFake` 标记，所有看板/排行/活跃/交易统计默认排除，后台可勾「含水军数据」 | 后台新增「水军号管理」panel（`admin.fakeList/fakeMark`）；`coin.rank`、`admin.dash/active/funnel` 默认 `includeFake=false` |

---

## 1. 总体架构

### 1.1 技术栈

| 层次 | 方案 |
|---|---|
| C 端 | 原生微信小程序（WXML/WXSS/JS），CommonJS，零 npm 依赖，ES5 风格（`disableSWC: true`） |
| tabBar | **`custom-tab-bar` 自定义组件**（原生 tabBar 不支持中间凸起「发起」非页面项） |
| B 端 | 微信云开发：**12 个云函数 + 30 个集合** + 云存储 |
| 管理后台 | `admin-web/index.html` 单页 + `@cloudbase/js-sdk`（Web 端）直连云函数，托管于云开发静态网站 |
| 数据层 | Service 门面层（模式无关）→ Adapter 双实现：`adapters/mock/*` 与 `adapters/cloud/*`，**同名同参同返回** |
| 模式开关 | 三维正交：`identityMode`(simulate/host) × `apiMode`(mock/cloud) × `pushMode`(auto/watch/poll) |
| 返回包装 | 云函数侧统一 `{ ok, code, data, msg }`，与现有契约完全对齐 → 14 个保留页零改动 |

### 1.2 包体积划分（已采纳：主包 + 普通分包折中）

主包上限 2MB，41 页 + 云开发 SDK 有压力。**划分原则：tabBar 页、发布页、高频详情页留主包；`我的`子页群与低频页放普通分包（非 `independent`，仍可共享根级 `core/services/adapters/styles/components`）。**

```
Item-Item_swap/
├─ app.js / app.json / app.wxss / sitemap.json / project.config.json
├─ custom-tab-bar/              5 项：首页 / 邻里帮 / 发起(凸起) / 消息 / 我的
├─ cloudfunctions/              12 个云函数（新增 invite 邀请裂变）
├─ admin-web/                   管理后台单页（云开发静态托管）
│
├─ core/ services/ adapters/ styles/     ← 原分包提升为根级共享
├─ utils/                       share.js（分享/邀请链路）· action.js（行为/交易埋点）
├─ components/                  含 regbar（注册页邀请码条）等
│
├─ pages/                       【主包 · 20 页】
│  ├─ launch/                   splash 开屏（2.8s 可跳过）
│  ├─ register/ community-add/  注册 3 步（step0 含**邀请码**选填）· 后续补加小区
│  ├─ home/ neighbor/ messages/ profile/            ← 4 个 tabBar 页
│  ├─ publish-feed/ publish-swap/ publish-dazi/ publish-nearby/   ← 4 个发布页
│  ├─ swap-goods-detail/ swap-want-detail/ swap-apply/            高频交易链路
│  ├─ chat/                     IM（已含实时推送）
│  └─ dazi-detail/ feed-detail/ news-detail/ gift-detail/ user-home/
│
├─ subpackage_me/               【普通分包 · 21 页】我的子页群 + 低频
│  └─ pages/ settings/ about/ service/ coin-log/ verify/ history/
│            my-nearby/ orders/ manage/ audit/ report/ news/ exchange/
│            favorites/ my-posts/ my-applies/ apply-manage/
│            evaluate/ evaluate-list/ agreement/ invite/（邀请好友裂变）
│
└─ docs/
```

### 1.3 现有 20 个置换页的处置

| 现有页面 | 处置 | 说明 |
|---|---|---|
| `index` | **废弃 → 合并进 `neighbor`** | 其「闲置/求物双 Tab + 搜索 + 筛选 + 发布菜单」能力等价于原型 `nbSwap()`，避免出现两个几乎相同的列表页 |
| `login` | **废弃 → 合并进 `register`** | 手机号 + 固定验证码 123456 迁入 register step1 |
| `my` | **废弃 → 合并进 `profile`** | 原型 profile 是超集 |
| `chat-list` | **废弃 → 合并进 `messages`** | 原型 messages 是超集（分组折叠/搜索/仅未读/全部已读） |
| `publish-goods` | **页面废弃 → 抽为组件 `swap-form-idle`** | 被 `publish-swap` 双 Tab 壳复用 |
| `publish-want` | **页面废弃 → 抽为组件 `swap-form-want`** | 同上 |
| `agreement` `audit` `goods-detail` `want-detail` `apply` `apply-manage` `my-posts` `my-applies` `records` `evaluate` `evaluate-list` `favorites` `report` `chat` | **保留 14 页**，换肤 + 路径迁移 | `goods-detail`/`want-detail`/`apply`/`chat` 进主包，其余进 `subpackage_me` |

> 6 页废弃/合并、14 页保留。`ROUTE` 常量 20 key → 全量重写路径。

---

## 2. 数据模型（云数据库 30 集合）

### 2.1 现有 MySQL 表 → 集合映射

| 原 `module_exchange_*` 表 | 目标集合 | 备注 |
|---|---|---|
| `user` | `users` | 与柚安觅 `users` 合并，字段取并集 |
| `goods` | `idles` | |
| `want` | `wants` | |
| `apply` | `applies` | |
| `record` | **`swap_records`** | ⚠️ 柚安觅 `exchanges` 是礼品兑换订单，命名冲突，故改名 |
| `evaluate` | `evaluates` | |
| `report` | `reports` | 原型称「报错」，核实有效 +5 柚币 |
| `user_control` | `user_controls` | |
| `config` | `configs` | 16 条现有配置 + 小区清单（**柚币规则已迁出**至独立 `coin_rules` 集合，见 §2.4） |
| `favorite` | `collects` | |
| `message` | `messages` | 会话仍按 `session_id` 分组派生 |
| `operation_log`（文档缺失） | `operation_logs` | 补齐，供后台审计 |

### 2.2 柚安觅新增集合（18 个）

`communities`（小区主数据）· `convs`（会话，承载非申请类会话）· `feeds`（小区新鲜事）· `news`（社区资讯）· `banners`（pos=home/swap/dazi）· `coin_logs`（柚币流水，**排行榜唯一数据源**）· `gifts`（礼品）· `gift_exchanges`（礼品兑换订单）· `stats`（全量埋点）· `dazi_posts`（找搭子图文帖）· `dazi_comments`（找搭子评论）· `follows`（关注关系）

**本轮新增 6 个（邀请裂变 + 柚币经济 + 增长埋点）：**

| 集合 | 用途 | 关键字段 |
|---|---|---|
| `invites` | 邀请码主数据（一人一码 / 后台渠道码） | `code`(8位) · `owner`(openid) · `channel` · `type`(user/admin) · `online` · `bindCount` · `openCount` |
| `shares` | 分享记录（预生成 shareId，归因首开） | `shareId` · `owner` · `page` · `firstView` · `openCount` · `award`(是否已发 share 币) |
| `referrals` | 邀请归因明细（谁邀请了谁） | `inviter` · `invitee`(openid) · `code` · `ts` · `awarded` |
| `coin_rules` | **柚币规则配置**（覆盖内置默认，后台可改） | `key` · `group`(system/task/publish/exchange) · `label` · `delta` · `dailyLimit` · `enabled` · `once` · `hint` |
| `user_actions` | 行为埋点（后台「用户活跃」数据源） | `openid` · `action` · `targetType` · `targetId` · `ts` |
| `trade_events` | 交易漏斗埋点（后台「交易数据」数据源） | `openid` · `biz`(swap/dazi) · `bizId` · `event`(create/join/quit/success/fail) · `ts` |

### 2.3 强约束

- **柚币统一记账**：所有变动必须经 `coin` 云函数的 `grant(rule)` / `spend(rule)` 写 `coin_logs`，任何业务函数**禁止直接改 `users.coins`**（PRD §3）；规则数值一律读 `coin_rules`（缺失回退内置默认），**禁止在业务代码里写死加分数值**
- **权限服务端强制**：`role` 判定、小区隔离、内容归属校验全部在云函数内执行，**前端隐藏不算数**（PRD §9 验收第 3 条）
- **小区隔离**：全部内容带 `comms[]` 字段，列表查询默认过滤；每人最多绑 3 个小区
- **机审直发**：发布 → 服务端违禁词机审 → **通过即置上架态并立即展示**（闲置 `open` / 求物 `valid` / 资讯 `published` / 动态·搭子 `online`），命中即 `rejected` 落库留档不展示。不再前置人工复核；review 人工处置队列与 admin-web 审核台保留，常态为空、只承载存量行与举报工单。实名认证同口径：身份证过 GB11643 校验位强校验即 `verify_status=2`，不做真实性核验。柚币奖励/消耗在机审通过时经规则引擎按 `ref_id` 幂等结算
- **水军剔除**：`users.isFake=true` 的账号不计入任何看板/排行/活跃/交易统计（默认 `includeFake=false`），但保留其数据可后台勾选查看
- **防刷**：`grant` 校验 `enabled` + `dailyLimit`（按 openid+rule+自然日）+ `once`（一次性规则如 `verify`）；`share` 币仅在**好友首次实际打开**且 `owner≠opener` 时发放
- 列表分页每页 20；图片走云存储 + 压缩图；**首页首屏接口 ≤3 个**

### 2.4 柚币规则引擎（15 条 · `coin_rules` 集合 · 后台可配）

> 唯一事实源：`需求文档/index1.html` 的 `M.coinRules` 与参考实现 `coin/index.js` 的 `DEFAULT_RULES`（二者一致）。`delta` 正数为发放、负数为消耗；`group` 用于后台分组展示。

| group | key | 名称 | delta | dailyLimit | 说明 |
|---|---|---|---|---|---|
| system | `daily_login` | 每日登录 | +2 | 1 | 每日首次进入 |
| system | `active7` | 连续 7 天活跃激励 | +20 | 1 | `coin.touch` 维护 `activeDates[]` 连续满 7 天触发 |
| task | `share` | 转发分享 | +3 | 1 | **好友实际打开后**才发放（非点击即发） |
| task | `invite_success` | 邀请成功 | +30 | — | 被邀请人注册并绑码后发给邀请人 |
| task | `respond_success` | 积极响应成功 | +15 | — | **仅响应方获得，发布方不加分**（替代旧「双方各 +10」） |
| task | `dazi_join` | 参与成团 | +10 | — | **二期**（`enabled=false`） |
| task | `dazi_host` | 组团成功（发起人） | +10 | — | **二期**，与参与者同额（`enabled=false`） |
| task | `near_info` | 提供周边信息 | +5 | — | 管理员核实通过后 |
| task | `verify` | 实名认证 | +20 | — | 一次性（`once=true`） |
| publish | `publish_feed` | 发动态 | −1 | — | 发布消耗 |
| publish | `publish_swap` | 发布置换贴 | −5 | — | 发布消耗 |
| publish | `publish_want` | 发布求物贴 | −2 | — | 发布消耗 |
| publish | `publish_dazi` | 发布组团帖 | −3 | — | **二期**（`enabled=false`） |
| exchange | `exchange_gift` | 兑换礼品 | 0（按定价） | — | 实际扣币取 `gifts.cost` |
| exchange | `merchant_coupon` | 兑换商家权益 | 0 | — | **预留**（`enabled=false`） |

**接口**：`coin.rules`（读全量）· `coin.saveRule`（后台改，仅 admin）· `coin.grant({rule,openid,delta?})` · `coin.spend({rule,openid,cost?})` · `coin.touch({openid})`（维护活跃连续天数）· `coin.log` · `coin.rank`（排除 `isFake`）· `coin.exchange` · `coin.gifts`。旧 `coin.reward` 保留为兼容入口，内部转调 `grant`。

---

## 3. 阶段划分

### P0 架构迁移与地基（阻断性，必须最先完成）

- 目录提升：`subpackage_exchange/{core,services,adapters,styles,components}` → 根级；`pages/*` → `pages/swap-*`
- `app.json`：删 `subPackages.independent`，加 `tabBar.custom=true` + 5 tab，加 `subpackage_me` 普通分包，保留 `lazyCodeLoading:"requiredComponents"`
- 批量改 `require` 相对路径 + `core/config.js` 的 `ROUTE` 常量
- 6 页废弃合并（见 §1.3），`publish-goods`/`publish-want` 抽为表单组件
- **换肤**：`styles/variables.wxss` 重写为柚安觅 token（`--yel:#F7C948` `--yel-d:#B58A12` `--grn:#8CC63F` `--org:#F5A25D` `--line:#EFEFEF` `--tx:#3D3D3D`，块色 map `C` 7 色）+ 盒马字号梯度 21/18/17/15/14/13/12/11/10（px→rpx ×1.923）；`navigationBarBackgroundColor:#1f9d63` → `#FFFFFF`，`navigationBarTextStyle` white → black
- **字典映射层 `core/dict.js`**：
  ```
  CATEGORY_OPTIONS(10) ↔ swapCats(9)   双向查表；缺失项扩 config 枚举（DB varchar 无需迁移）
  GOODS_STATUS(7) → 原型 2 态筛选       进行中 = 非终态且非待审核；已完成 = 已成交
  WANT_STATUS(6)  → 同上
  type↔mode   condition↔cond   exchange_for↔want   offer_desc↔offer
  ```
- **回归门槛**：重跑此前 66 项冒烟（chat service 层 28 + chat 页面级 38），修完路径必须全绿

### P1 云开发地基

- 开通云环境；`project.config.json` 加 `cloudfunctionRoot`；`app.js` 里 `wx.cloud.init({ env })`
- 建 **30 个集合** + 索引清单（替代 `db-schema.sql`）
- **12 个云函数**：`login`（openid 建档 role=base coins=0 + 调 `coin.touch` 维护活跃/`daily_login`）· `user`（档案/实名/关注/小区绑定 ≤3）· `post`（闲置/求物/动态 CRUD + 成交确认调 `coin.grant('respond_success')` **仅响应方 +15**）· `review`（审核/置顶/驳回/删除，周边信息通过时 `coin.grant('near_info')`）· `coin`（**rules/saveRule/grant/spend/touch** + reward/exchange/log/rank/gifts）· **`invite`（新增：gen/list/update/resolve/bind/myCode/shareCreate/shareView/stats）** · `banner` · `news` · `track`（写 `stats` + `user_actions` + `trade_events`）· `msg` · `dazi` · `admin`（12 动作，见 P9）
- `adapters/cloud/*`：与 `adapters/mock/*` 同名同参同返回；`adapters/index.js` 包装器不变
- 权限中间件（角色 + 小区 + 归属）
- 云函数侧统一返回 `{ok,code,data,msg}`
- **门槛**：`apiMode` 在 `mock/cloud` 间切换，14 个保留页行为完全一致

### P2 注册引导与小区隔离

`launch`(splash) → `register` 3 步（微信一键登录+手机号 / 6 格验证码 60s 重发 / 选小区）→ `community-add` → 新手引导 3 条浮层组件（`GUIDE`）

- `toggleComm`：最少 1 个、最多 3 个
- **选小区（step2）与 `community-add` 共用 `utils/comm-picker.js`**：主数据 1w 条不能一次性下发，所以是「搜索 + 定位 + 分页」选择器——关键词按形态择字段（中文打 `name`、纯数字打 `id`、字母打 `pinyin`）、`getLocation` 后按 `geo_key` 3×3 网格取附近 1.5km 内并按距离升序、每页 20 条触底追加；契约见 api-contract §4.1.6
- `inComm = x => !x.comms || x.comms.includes(cur)` 贯穿所有列表查询
- ⚠️ 原型 `finishReg` 直接给 `role=owner`，与 PRD「base 不可发布」冲突 → **以 PRD 为准**：注册完仍为 `base`，点发布时拦截并引导实名
- **邀请裂变接入**（新增）：
  - `app.onLaunch/onShow` 调 `utils/share.js#parse(options)`：解析 query 里的 `inv`(邀请码) / `s`(shareId) / `f`(分享人 openid) → 存 `app.globalData.ref`，并触发 `invite.resolve`（记录打开量）或 `invite.shareView`（首开发 share 币）
  - `register` step0 增「**邀请码**」选填输入（`components/regbar` 承载）；注册成功后调 `share.bindAfterRegister()` → `invite.bind`：写 `referrals` 归因 + 给邀请人 `coin.grant('invite_success')` +30
  - 无邀请码时静默跳过，不阻断注册
- 埋点：`app_launch` `register_done`

### P3 首页四段 + custom-tab-bar

- **`custom-tab-bar/index`**：4 tab + 中间凸起「发起」→ `openPubSheet` 四项；图标全部 emoji/CSS 绘制，**规避 `assets/tab/*.png` 缺失**，延续现有零图片资源风格
  - ⚠️ **原型按钮「发动态 +1 / 发起置换 +10 / 发起找搭子 +10 / 提供周边信息 +5」的加分标注与柚币新规冲突**：新规下发布为**消耗**（`publish_feed` −1 / `publish_swap` −5 / `publish_want` −2 / `publish_dazi` −3 二期），仅「提供周边信息」核实通过后 `near_info` +5。落地以 §2.4 `coin_rules` 为准，发起面板不再显示「+N」误导文案
- `home`：topBar(小区切换) + banner(pos=home) + mgmtBar(仅 host/admin) + sticky 四段 tab（段为组件，不建独立页）
- `homeNewsSec`：`newsIcons` 7 分类 chips + `newsRow` + 「我来提供」+ 查看全部
- `homeFeedSec`：`feedCats` chips + 双列瀑布流 `feedCard` + 身份标签 `ROLE_BADGE`
- `homeHotSec`：荣誉滚动墙（CSS `mqL/mqR` 双向无缝、实名金色 `wpill.v`）+ `HOT_RANGES` 4 档（近一周/30天/半年/今年）+ 我的排名卡 + `rankBoard`（数据源 `coin.rank`，**已排除水军 `isFake`**）+ **趣味标签引擎**（服务端 8 条规则，每人 ≤2 个，组局类标签标注二期）
- `homeExSec`：横向礼品卡 + 全部
- 详情/列表页：`news-detail`（报错+5/收藏/新增同类/一键导航）· `feed-detail`（评论+点赞+举报）· `gift-detail`（兑换扣币+余额不足置灰）· `news` · `exchange` · `user-home`（关注/打招呼/四格数据/TA 的动态）
- 埋点：`home_seg` `banner_click` `feed_view` `news_view` `userhome_view` `page_view`

### P4 邻里帮 — 闲置置换兼容层（核心诉求）

**不改现有业务逻辑，只做字典与视觉适配。**

- `neighbor`：`nbBlocks` 两块（🧺闲置置换 / 🎯找搭子，家政 hk 已移出原型 NBK）+ banner 随板块切换（`bannerNbSwap` / `bannerNbDazi`）+ mgmtBar
- `nbSwap`：双 Tab(idle/want) + 搜索（idle 搜 `title/desc`，want 搜 `title/want`）+ `swapCats` chips + `swapFilters`(全部/进行中/已完成) + `sortOpts`(最新发布/距离最近/价格最低，仅 idle 价格生效) + `inComm` + 「共 N 条 · 小区名」+ 空态「没有符合条件的内容～」
- **数据来源**：直接调现有 `goods.service` / `want.service`，经 `core/dict.js` 收敛状态与分类
- `idle-card` / `want-card` 抽为组件：96×96 封面块 + 2 行截断标题 + mode tag(出售 tag-r / 置换 tag-g) + cond tag-n + done 灰显(`.done`) + 「**+15 柚币**」（响应成功奖励，仅响应方）+ 价格行(`price` 或 🔄`want`) + 头像 16 + `用户 · 小区`
- `swap-goods-detail` ← 现有 `goods-detail` 换肤 + 补原型要素：左上状态 tag / 右上 mode tag / done 蒙层「已成交 · 感谢邻居」/ 期望交换 / 成色 / `${area}可见` / **红色「瑕疵说明」** / 卖家卡（`🏅信用 · 成交 N 单`，点击进 user-home）/ 面交安全提示常驻 / 底部栏（收藏 · 私聊 · 发起置换申请）/ host-admin「管理」入口
- `swap-want-detail` ← 现有 `want-detail` + 「🤝 我有 TA 要的」（对方同意后自动创建会话）
- `applySheet`：选自己一件闲置作交换物 + 留言（对齐现有 `apply` 页能力）
- `publish-swap` ← **单页双 Tab 壳**（`pswTab`），内部复用 `swap-form-idle` / `swap-form-want`，补原型新增字段：
  - **瑕疵描述必填**（诚实告知减少纠纷）
  - 可见范围：仅本小区 / 本小区 + 周边 3 公里
  - 图片 ≤9（闲置）/ ≤6（求物），云存储 + 压缩
  - 违禁品提示条（管制刀具/易燃易爆/药品/活体宠物/烟酒/三无电器）
  - 条款勾选，未勾拦截提交
  - 求物「我可以拿什么交换」可填「不置换，当面购买」
- 埋点：`swap_view` `want_view` `want_apply` `publish_submit` `neighbor_tab`
- **门槛**：邻里帮 → 浏览筛选 → 详情 → 申请 → 私聊 → 成交 → **响应方 +15 柚币**（`coin.grant('respond_success')`，发布方不加分）→ 灰显留档，逐屏对齐原型

### P5 邻里帮 — 找搭子（降级：图文 + 评论）

- `nbDazi`：`daziCats` chips(grn) + 置顶帖 `top-card` + `dazi-card`
  - **保留**：封面 92×92、标题、分类、发布时间、发起人、`top`/`official` 标签、评论数
  - **隐藏**（不留假数据）：`cur/max 人`、`fee`、成员头像叠放、成团状态 tag
  - 分类过滤：原型靠 emoji 匹配（运动健身→🏸、遛娃亲子→👶、饭搭子→🍲、学习备考→📖、宠物→🐕），落地改为 `cat` 字段精确匹配
- `dazi-detail`：大图 + 标签行 + 标题 + 图文正文 + 发起人行 + **评论区（列表 / 发表 / 删除自己的）** + 底部「💬 咨询」跳 `chat`
- `publish-dazi`：标题 + 分类 chips + 描述 + 图片 ≤9 + 条款勾选；**删除原型的 时间 / 人数上限 / 地点 / 费用 四个字段**
- 新增：`dazi_posts` / `dazi_comments` 集合、`dazi` 云函数、`mock/dazi.js` + `cloud/dazi.js`、`dazi.service.js`、3 个页面
- **明确缓做**（写入代码注释与文档）：`joinDazi` 报名、成团判定、进群、`dazi_join`+10 / `dazi_host`+10 柚币（规则已内置但 `enabled=false`，二期开）、`publish_dazi` −3 消耗、组局类趣味标签（组团高手 / 局气担当）

### P6 消息中心（复用已完成的实时 IM）

- `messages` ← 现有 `chat-list` 能力迁移 + 补原型：未读 N · 共 M 会话 / 搜索（搜 `nick`/`last`）/ `msgCats` 5 chips / 全部·仅未读 / 全部标记已读 / 三分组折叠（📢系统通知 · 🔴未读 · ✅已读）/ 「⋯」菜单（标已读未读 · 置顶 · 免打扰 · 删除会话）
- `chat` ← 现有实现**已远超原型**（增量轮询 + 长连接 + 订阅消息 + 下拉刷新 + 上拉加载历史 + 去重 + 贴底判定），仅换肤 + 补风控提示条 + 图片消息（原型是 toast，落地走云存储；`imgSecCheck` 一期不接入）

**⚠️ 实时通道必须调整（P0 级技术风险）**：微信云开发**不支持自建 WebSocket**，`wx.connectSocket` 无处可连。

- `core/socket.js` 抽出 `transport` 接口；`pushMode` 三态改为 `auto / watch / poll`
- `auto` + `apiMode=cloud` → 走**云数据库实时推送 `db.collection('messages').watch()`**（原生能力，替代 WebSocket）
- `watch` 不可用或超并发上限 → 自动降级增量轮询（`since` 毫秒游标已就绪）
- `apiMode=mock` → 保持现有内存 `emitLocal` 通道
- 方案 C 订阅消息离线触达不变
- 会话模型扩展：现有 `session_id = 'S_' + apply_id` → 需支持搭子咨询 / 邻居打招呼 / 系统通知，由 `convs` 集合承载非申请类会话
- 埋点：`msg_send`

### P7 我的 + 柚币 + 实名 + 邀请

- `profile`：用户卡（头像/昵称/身份标签/小区）+ 柚币卡（余额 + 明细入口）+ 实名引导卡（未实名高亮）/状态卡（已实名简洁）+ **个人排行横幅**（本周名次 + 趣味标签，位于柚币卡与订单之间）+ 订单四格（置换/求物/搭子/礼品）+ 分组菜单（收藏 / 浏览记录 / 我的发布 / 我提供的周边信息 / **邀请好友**）+ 客服 + 关于 + 设置 + 主理人管理入口
- `verify`：真实姓名 / 身份证号 / 楼栋房号 / 人脸核验 → 成功 `role=owner` + `coin.grant('verify')` **+20 柚币（一次性 `once`）**。**微信人脸核验插件档期 PRD 待确认 → 一期做表单 + 人工审核兜底，插件位预留**
- `coin-log` 流水（+/- / 原因 / 时间）：原因文案取 `coin_rules.label`（15 条规则），可按 group 归类展示
- **`invite`（新增页 · 邀请好友裂变，落 `subpackage_me`）**：我的邀请码（`invite.myCode`，一人一码）+ 复制口令 / `share.config` 分享（路径带 `s=shareId` + `f=openid`）+ 邀请战绩（已邀请 N 人 / 累计柚币，取 `invite.stats`）+ 规则说明（好友注册成功 +30）；`share` +3 在好友**首次打开**后到账（非点击即发）
- `exchange` + `gift-detail`：兑换扣币（`coin.spend('exchange_gift', cost)`）+ 二次确认弹窗 + 生成 `gift_exchanges` 待发货订单 + 客服 24h 联系 + 余额不足置灰
- `service`（客服 + 企业微信二维码 `qrcode` 组件）· `settings` · `about` · `history`（浏览记录）· `my-nearby`
- `manage`（主理人内容管理：置顶 / 通过 / 取消置顶 / 驳回并填原因；admin 多「🗑️删除」）· `audit`（四类审核队列）
- 埋点：`verify_submit` `invite_view` `invite_share`

### P8 周边信息与报错（+5 柚币链路）

- `publish-nearby`：7 类信息类型（商家/停车场/公共卫生间/加油站/学校/医疗/其他）+ 名称 / 详细地址 / 营业开放时间 / 价格费用 / 联系电话(选填) / 补充说明 + 图片 ≤6 + 流程说明条「提交 → 机器初审 → 管理员核实(1 个工作日) → 发布到对应资讯栏 → 通知你并到账 5 柚币」；到账走 `coin.grant('near_info')` **+5**
- `report`：资讯 / 动态 / 闲置 / 搭子 四类报错；后台核实有效 → 人工触发 +5 柚币。⚠️ **新 15 条规则未含独立「报错奖励」键** → 落地暂复用 `near_info`，或需甲方追认新增规则键（见 §8 空白点）
- 埋点：`report`

### P9 管理后台 12 panel

载体：`admin-web/index.html`（严格对齐 **`需求文档/index1.html`**）+ 云函数 `admin` / `invite`，静态页托管云开发静态网站；Web 侧用 `@cloudbase/js-sdk` 自定义登录，**无需备案域名**。鉴权仅放行 `role ∈ {admin, host}`，host 数据自动限定本小区。

**全局筛选条（topbar）**：时间范围 `fRange`（本周 / 本月 / 半年 / 今年，默认**本月**）· 小区 `fComm` · **`fFake`「含水军数据」勾选**（默认不勾 → 所有统计排除 `isFake`）· `scopeTip`（host 显示「仅本小区」提示）。

**12 个 panel 分三组：**

| 组 | panel | 交付要点 | 生产接口 |
|---|---|---|---|
| 📈 增长 | 数据看板 | 4 KPI：**活跃 UV = 去重 openid** / 发布内容数 / **置换成交数** / **柚币发放量 = coin_logs delta>0 之和**；canvas 折线(PV/发帖/成交/兑换)；埋点明细；`stats` 按天 group | `admin.dash` |
| 📈 增长 | 邀请码管理 | 渠道码增删改（`gen` 仅 admin）/ 用户码列表 / 上下线 / 重命名 / 每码 打开量·注册量·转化率 | `invite.list/gen/update/stats` |
| 📈 增长 | 分享转化 | 分享漏斗：**打开量 → 注册量**；按页面/分享人聚合；`shares` + `referrals` 数据源 | `invite.stats` |
| 📈 增长 | 用户活跃 | DAU/WAU/MAU 趋势、活跃分布、`activeDates` 连续活跃；剔除水军 | `admin.active` |
| 📈 增长 | 交易数据 | 交易漏斗 create→join→success（swap/dazi 分列）、成交率、`trade_events` 数据源 | `admin.funnel` |
| 🍊 运营 | 柚币配置 | **15 条规则可配置**（4 组：system/task/publish/exchange），改 `delta`/`dailyLimit`/`enabled`/`hint` 即生效，写 `coin_rules`；详见 §2.4 | `admin.coinRules/saveCoinRule`（转 `coin.rules/saveRule`） |
| 🍊 运营 | 积分商城 | 礼品增删改 / 所需柚币 / 库存 / 上下架 / 兑换订单发货状态 | `admin.shopList/shopSave/shopToggle` |
| 🛡️ 运营 | 内容审核 | 四类队列（闲置/求物/动态/周边信息）+ 通过 / 驳回(必填原因) / 置顶 / 下架；**删除仅 admin**；主理人仅见本小区 | `admin.contentOffline/contentRemove` |
| 🖼️ 运营 | Banner 配置 | pos(home/swap/dazi) + title/sub + type(none/page/video) + 排序 + 上下线 | `banner.*` |
| 📰 运营 | 资讯管理 | 7 分类（商家/街道/物业/政府/停车场/公厕/加油站）+ 来源标注 + 草稿/发布状态 | `news.*` |
| 🔐 系统 | 权限与主理人 | 权限矩阵 4 角色 × 5 权限可视化 + 主理人任命 / 卸任（绑定小区），改 `users.role` | `user.*` / `admin.*` |
| 🕵️ 系统 | 水军号管理 | 标记 / 取消 `users.isFake`；水军列表；被标记后全站统计默认剔除 | `admin.fakeList/fakeMark` |

角色权限矩阵（服务端强制）：

| 能力 | base | owner | host | admin |
|---|---|---|---|---|
| 浏览 / 互动（点赞·评论·私聊·报错） | ✓ | ✓ | ✓ | ✓ |
| 发布内容 | ✕ | ✓ | ✓ | ✓ |
| 审核 / 置顶 / 驳回 | ✕ | ✕ | ✓ 仅本小区 | ✓ 全平台 |
| 删除内容 | ✕ | ✕ | ✕ | ✓ 独有 |
| 后台访问 | ✕ | ✕ | ✓ 受限 | ✓ 全部 |

埋点：`track` 云函数接收全量事件，分流写 `stats`（PV/事件，字段 `openid / event / page / comm / extra / ts`）+ `user_actions`（行为，供「用户活跃」panel）+ `trade_events`（交易漏斗，供「交易数据」panel）；事件名蛇形小写。前端由 `utils/action.js` 封装两个入口：`act(action, targetType, targetId)` 写行为、`trade(biz, bizId, event)` 写交易（`biz=swap/dazi`，`event=create/join/quit/success/fail`）。

### P10 文档收口与全链路验收

- **修 3 处已发现的文档不一致**：`docs/admin-api-contract.md` 缺失（本轮产出）· `operation_log` 建表缺失（改为集合索引清单）· `configs` SQL 12 条 vs JS 16 条（补齐 + 柚安觅新增项）
- `docs/dev-plan.md` → 标注为本计划附录；`api-contract.md` → 云函数契约（REST 留附录）；`db-schema.sql` → `db-collections.md`（集合字段 + 索引 + 服务端权限规则）；`test-cases.md` 补全量用例
- **全链路自测**：注册（带邀请码 → 邀请人 `invite_success` +30）→ 选 3 小区 → 发闲置(瑕疵必填，`publish_swap` −5) → 后台审核通过 → 邻里帮可见 → 发起申请 → 私聊(watch 实时) → 成交确认 → **响应方 +15**（`respond_success`，发布方不加分）→ 柚币兑换礼品（`exchange_gift` 扣币）→ 后台看板 KPI 可见（默认剔除水军）
- PRD 4 条待确认事项交甲方书面确认

---

## 4. 39 视图 → 41 页面映射

| 原型视图 | 落地 | | 原型视图 | 落地 |
|---|---|---|---|---|
| splash | `pages/launch`（换肤） | | profile | `pages/profile`（吸收 `swap-my`） |
| register | `pages/register`（新建，吸收 `swap-login`） | | settings / about / service | `subpackage_me` ×3 |
| addCommunity | `pages/community-add` | | verify / coinLog / **invite** | `subpackage_me` ×3（**invite = 邀请好友裂变页，本轮新增**） |
| home + 4 段 | `pages/home` + 4 段组件（不建独立页） | | exchange / giftDetail | `subpackage_me/exchange` + `pages/gift-detail` |
| userHome | `pages/user-home` | | orders | `subpackage_me/orders`（= `swap-records`） |
| news / newsDetail | `subpackage_me/news` + `pages/news-detail` | | manage / audit | `subpackage_me` ×2 |
| feedDetail | `pages/feed-detail` | | report | `subpackage_me/report` |
| neighbor | `pages/neighbor`（吸收 `swap-index`） | | myswap | `subpackage_me/my-posts` |
| swapDetail | `pages/swap-goods-detail`（增强） | | myNearby / history | `subpackage_me` ×2 |
| wantDetail | `pages/swap-want-detail`（增强） | | publishFeed | `pages/publish-feed` |
| daziDetail | `pages/dazi-detail`（降级版） | | publishSwap | `pages/publish-swap`（双 Tab 壳 + 2 表单组件） |
| messages | `pages/messages`（吸收 `swap-chat-list`） | | publishDazi | `pages/publish-dazi`（降级版） |
| chat | `pages/chat`（换肤） | | publishNearby | `pages/publish-nearby` |
| hkDetail / publishHK | **缓做**（原型 NBK 已移除 hk） | | 全局搜索 | `subpackage_me/search`（PRD 待确认方案 A） |

复用/增强 14 页 · 新建 27 页（含 `invite`）· 缓做 2 视图。

---

## 5. 关键风险与对策

| # | 风险 | 对策 |
|---|---|---|
| R1 | **云开发无 WebSocket**，已完成的方案 B 无处可连 | `core/socket.js` 抽 transport 接口，改用 `db.collection().watch()`；单端 watch 并发有上限（约 50），按会话生命周期严格 open/close，现有 `onHide`/`onUnload` 清理逻辑直接沿用；超限自动降级方案 A 轮询 |
| R2 | **原生 tabBar 放不下中间凸起「发起」** | 必须用 `custom-tab-bar`；好处是可用 emoji/CSS 图标，绕开 `assets/tab/*.png` 缺失 |
| R3 | **主包 2MB** | 已采纳折中：主包 20 页（tabBar + 发布 + 高频详情），`subpackage_me` 普通分包 **21 页**（含新增 `invite`）；普通分包仍可共享根级 `core/services`，不影响 D1 的收益 |
| R4 | **换肤回归面大**，现有 20 页 wxss 全引用 `variables` | 改 token 全局生效，需逐页视觉走查；先只改 token 不改结构，再逐页微调 |
| R5 | **字典缺口**：`swapCats` 9 项 vs `CATEGORY_OPTIONS` 10 项，PRD 明确「分类字典文档未提及」 | 以 **`index.html`（小程序原型）** 的 `swapCats` 为唯一事实源，逐项核对并集，缺失项扩 `config.js` 枚举（DB 侧是字符串，无需数据迁移） |
| R6 | **状态机语义差**：原型 2 态筛选 vs 现有 7 态 | 映射层只做展示收敛；「进行中」**不含**待审核（待审核仅发布者与审核者可见） |
| R7 | **base 不可发布 vs 原型注册完即 owner** | 以 PRD 为准：注册完为 `base`，发布时拦截引导实名 |
| R8 | **首个 admin 无法通过后台任命**（后台本身要 admin 才能登录） | 提供 `cloudfunctions/admin` 的 `seed` 动作或初始化脚本，用云开发控制台手动写入首个 admin 的 openid |
| R9 | 人脸核验插件、内容安全 API 类目/资质门槛高 | 一期做表单 + 人工审核兜底，插件位与 `msgSecCheck`/`imgSecCheck` 调用点预留 |
| R10 | **邀请裂变刷量**（自邀 / 机器注册套 `invite_success`+30 / 反复触发 `share`+3） | 归因强校验：`share` 币仅 `firstView && owner≠opener` 发放；`invite_success` 需被邀请人真实注册并写 `referrals`（去重 invitee）；`logEvent` 按 (kind,refId,event,openid) 去重打开/浏览；后台「水军号管理」可事后标记 `isFake` 剔除 |
| R11 | **柚币经济迁移**：旧「成交双方各 +10」→ 新「响应方 +15」，且发布转为消耗（−1/−5/−2） | 新规则只对上线后新行为生效；历史 `coin_logs` 不回溯；`coin.reward` 旧入口保留转调 `grant` 以兼容存量调用；上线前用 `coin_rules` 灰度校验数值 |

---

## 6. 甲方 / 你需要提供的东西

### 6.1 关于「是否需要腾讯云数据库」

**不需要单独购买腾讯云数据库。** 微信云开发（CloudBase）自带：

- **云数据库** —— 文档型（MongoDB 语义），支持索引、权限规则、聚合、事务，以及本项目实时聊天要用的 **`watch()` 实时数据推送**
- **云存储** —— 图片上传 + CDN 分发 + 压缩图
- **云函数** —— Node 运行时，11 个函数的载体
- **静态网站托管** —— 管理后台 `admin-web` 的部署位，自带已备案默认域名。✅ 已开通，访问地址 `https://cloud1-d9gkbz6qaccc54044-1517488180.tcloudbaseapp.com/`（同值登记在 `env.config.js` 的 `adminWebUrl`）；上传 `admin-web/` 整个目录到托管根目录即可，`cloudbase-sdk/` 已本地化不走 CDN。⚠️ 控制台「环境 → 安全配置 → WEB 安全域名」需包含该域名，且「登录授权」需开启「自定义登录」，否则 `signInWithTicket` / `callFunction` 会被拦

什么时候才需要腾讯云 MySQL / 独立数据库：

1. 需要 App / H5 / 多个小程序共用同一份数据
2. 出现复杂多表关联、强事务、大额并发写入
3. 数据量或 QPS 超出云开发配额
4. 需要 BI 工具 / 数仓直连

真到那一步，可用 CloudBase 的 MySQL 实例或独立腾讯云 MySQL，**只需在云函数内改数据访问层**，小程序侧 `adapters/cloud/*` 与 Service 层完全不用动 —— 这正是双适配器设计的红利。一期不需要。

### 6.2 必需项（不给就开不了工）

| # | 项目 | 说明 |
|---|---|---|
| 1 | **微信小程序正式 AppID** | ⚠️ **测试号不支持云开发**，必须是已注册的小程序 AppID + AppSecret |
| 2 | **云开发环境开通** | 在微信开发者工具里点「云开发」开通，拿到 `envId` 给我填 `config.js`；付费模式选按量付费或基础版套餐 |
| 3 | **小程序类目与主体资质** | 涉及「二手闲置交易 / 社区服务」，需在 mp 后台补齐对应类目；类目不符会导致审核被拒 |
| 4 | **隐私保护指引** | mp 后台「用户隐私保护指引」必须填写并生效，否则 `getUserProfile` / `getLocation` / `chooseImage` 全部被拦 |
| 5 | **`getLocation` 接口权限** | 现有 `app.json` 已声明 `requiredPrivateInfos:["getLocation"]`，但需在 mp 后台「开发管理 → 接口设置」**单独申请开通**，否则真机调用直接失败（距离最近排序、周边 3 公里可见范围都依赖它） |
| 6 | **首个 admin 账号的 openid** | 用于初始化权限（见 R8），或用你的微信号担任首个 admin |
| 7 | **Git 仓库** | 当前项目**不是 git 仓库**，无法做版本校验与回滚。建议初始化本地仓库或提供远端（GitHub / 腾讯云 Coding / Gitee） |

### 6.3 影响特定功能（不给则该功能降级，不阻塞主线）

| # | 项目 | 缺失时的降级方案 |
|---|---|---|
| 8 | **订阅消息模板 ID** | mp 后台「订阅消息」选用模板（新消息提醒 / 申请状态变更 / 审核结果），拿到 template_id 填 `configs.hostSubscribeTemplateIds`。缺失 → 方案 C 离线触达不可用，仅靠 watch + 轮询 |
| 9 | **微信人脸核验插件权限** | 仅政企/金融等特定类目开放，个人主体基本拿不到。缺失 → `verify` 页做「姓名 + 身份证 + 楼栋房号」表单 + 后台人工审核 |
| 10 | **内容安全 API** | `msgSecCheck` / `imgSecCheck` 免费但需小程序已发布且类目符合。缺失 → 一期人工审核兜底（PRD 本就约定一期不接入），聊天页保留风控提示条与本地敏感词表 |
| 11 | **企业微信客服号** | PRD 写的是 `youanmi2026`，需确认是否已注册。缺失 → `service` 页二维码位留占位 |
| ~~12~~ | ~~**微信手机号快速验证组件**~~ | ✅ **已收口（登录改造）**：主体为企业已认证，走 `<button open-type="getPhoneNumber">` + 服务端 `openapi.phonenumber.getPhoneNumber` 一键取号（`user.loginByWechat`）；同时支持真实手机号验证码登录（`user.sendSmsCode` + `user.loginByPhone`），短信服务商定为**腾讯云 SMS**（凭证与模板号见 `docs/api-contract.md` §4.1.7）。未配凭证时自动降级为固定码 `SMS_MOCK_CODE`（默认 `123456`），落库行打 `mock=1` 便于线上排查。部署前提：`cloudfunctions/login/config.json` 声明 openapi 权限 + login 云函数配 5 个环境变量（`TENCENTCLOUD_SECRETID` / `TENCENTCLOUD_SECRETKEY` / `SMS_SDKAPPID` / `SMS_SIGN` / `SMS_TEMPLATEID`）+ 建 `sms_codes` 集合（权限设为「所有用户不可读写」）。⚠️ **不装 `tencentcloud-sdk-nodejs`**：`login/sms.js` 用 Node 内置 `crypto` + `https` 手写 TC3-HMAC-SHA256 签名，`package.json` 保持零新增依赖，避免登录入口冷启动变慢 |

### 6.4 内容与素材

| # | 项目 | 说明 |
|---|---|---|
| 13 | **小区清单（`communities`）** | ✅ **已落地**：事实源 `docs/西安-二手房小区数据.csv`（西安 20 区县、10263 个小区），`scripts/build-communities.js` 产出云端全量导入文件 `docs/import/communities.json` 与本地 mock 子集 `mock-data/communities.js`（300 条，覆盖全部区县）；`community_id` 用 CSV「小区编号」，默认小区 `951968` 太和广场。选择器支持名称/拼音/编号搜索 + 经纬度定位（`utils/comm-picker.js`）。原型 `ALL_COMM` 的虚构小区名不再使用。字段与索引进 cloud-collections §2.4，检索契约进 api-contract §4.1.6 |
| 14 | **Banner / 礼品 / 资讯素材** | 原型全部用 `picsum.photos` 占位。需提供真实图片，或一期由后台上传占位图。**tabBar 与卡片图标不受影响** —— 已决定全部用 emoji/CSS 绘制，延续现有零图片资源风格 |
| 15 | **礼品清单与发货流程** | `gifts` 集合的名称 / 所需柚币 / 库存；PRD 待确认事项④「采购与发货对接人」 |
| 16 | **社区资讯初始内容** | 7 分类各需几条种子数据，否则首页「社区资讯」段是空态 |
| 17 | **用户协议 / 邻里置换专项条款正文** | 现有 `agreement` 页是占位文本，注册页要展示《用户协议》与《邻里置换专项条款》 |

### 6.5 PRD 明确标注的 4 条待确认事项（需甲方书面确认）

1. 全局搜索页方案（PRD 推荐方案 A：搜索页 + 抽屉筛选，正文标注【待确认】）
2. 微信人脸核验插件与内容安全 API 的接入档期（涉及主体资质）
3. 企业微信客服号 `youanmi2026` 的注册与绑定
4. 兑换礼品的采购与发货流程对接人

### 6.6 云开发配额需关注项

云函数调用次数 · 数据库读写次数 · CDN 流量 · 云存储容量与下载操作次数 · **watch 实时推送并发连接数**（R1 的降级触发条件）· 静态网站托管流量。建议开通后先在控制台设置用量告警。

---

## 7. 一期明确不做

- 在线支付（PRD 明确不含，置换为线下面交，**平台不碰钱**）
- 付费会员（会员体系 = 成长分层，不含付费会员）
- 找搭子的报名 / 成团 / 人数上限 / 费用 / 进群 / `dazi_join`+10 / `dazi_host`+10 柚币（D5 降级，规则内置但 `enabled=false`，二期开）
- 商家权益兑换 `merchant_coupon`（柚币规则预留位，`enabled=false`）
- 家政板块 `hkDetail` / `publishHK`（原型 NBK 已移除 hk 块）
- 组局类趣味标签（组团高手 / 局气担当，PRD 标注二期生效）
- 管理后台框架化（Vue/React），一期单页起步
- 敏感词 / 内容安全过滤（PRD 标注一期不接入）

---

## 8. 原型空白点（需追认，不编造）

以下内容在 PRD 与工程 README 中**均未定义**，落地时以对应原型为唯一事实源（**小程序侧 `index.html` / 后台侧 `index1.html`**），若原型也无则需甲方追认：

- 闲置品类分类字典的权威枚举（`swapCats` 9 项 vs `CATEGORY_OPTIONS` 10 项的并集取舍）
- 小区新鲜事 `feedCats` 9 项分类的业务定义
- 状态机的完整流转条件（谁能触发驳回 / 撤销 / 下架）
- 评价与「信用」的计算规则（原型仅展示 `🏅信用 · 成交 N 单`，无算法）
- 找搭子全部业务规则（D5 已降级，二期立项时补）
- 举报（报错）的处理时效与判定标准
- 诈骗风控细则 / 封禁 / 黑名单 / 频次限制
- PV、发布数、活跃 UV 的精确公式（UV = 去重 openid、成交数、柚币发放量三项 PRD 已明确）
- `convs` / `messages` / `collects` / `applies` 的字段定义（本项目已有实现，以 `docs/db-schema.sql` 迁移结果为准）
- **报错（举报）奖励的规则键**：新 15 条 `coin_rules` 未含独立「报错有效」键，落地暂复用 `near_info`+5，需甲方追认是否新增独立键
- **邀请归因规则**：归因有效期 / 跨设备窗口 / 多次点击不同邀请人时的取舍（首次绑定 or 末次覆盖）
- **水军 `isFake` 判定标准**：谁有权标记、依据什么规则、被标用户能否申诉/解除
- **`active7` 连续活跃定义**：是否允许断签补救、`activeDates` 的「活跃」判定口径（登录 or 有行为）
