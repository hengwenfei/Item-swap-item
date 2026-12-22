# 社区邻里二手置换模块 V1.4 开发计划

> ## ⚠️ 本文档已归档（2026-10-22）
>
> 总纲已由 **[`docs/dev-plan-v2.md`](./dev-plan-v2.md)** 取代。本文档保留为 **置换模块实现附录**，继续有效的部分：
> - §2 工程目录（`core/` `services/` `adapters/` `components/` 的分层与命名约定）
> - §3 数据表 DDL（对应 `docs/db-schema.sql` 11 张表）
> - §4 接口契约（对应 `docs/api-contract.md`）
> - §5 双模式开关与 Mock/Remote 双适配器设计
>
> **已失效**的部分：
> - 「独立分包 `independent: true`」交付形态 —— 按 v2 §0 决策 **D1** 已放弃，置换页提升为主包页，`subpackage_exchange/` 整体平移至工程根
> - §1.1「独立分包 6 条硬性限制」—— 随 D1 一并作废（其中「主包 `app.js` `onLaunch` 不执行」「tabBar 页必须在主包」两条不再适用）
> - 「Remote API 适配层」—— 按决策 **D2** 改为微信云开发，`adapters/remote/*` 演进为 `adapters/cloud/*`；REST 契约文档仍作为云函数入参/出参的设计参考
> - 「管理后台一期不实现」—— 按 v2 §3 P10 改为交付 `admin-web/` 单页 + 云开发静态托管
> - `pushMode` 的 `socket` 态 —— 云开发不支持自建 WebSocket，按 v2 §5 R1 改为 `watch`（云数据库实时推送）
>
> 阅读顺序建议：**先 v2 总纲 → 再回本文档查置换模块细节**。

- 文档版本：V1.4-plan.1（已归档，见上方说明）
- 交付形态：微信原生小程序 **独立分包**（`independent: true`，root = `subpackage_exchange`），可脱离宿主独立编译运行
- 后端策略：分包内 **Mock 数据层**（Storage 持久化 + 种子数据）+ 可切换 **Remote API 适配层**
- 管理后台：一期不实现，仅交付数据表 DDL 与接口契约文档

---

## 1. 技术选型与总体架构

| 层次 | 方案 |
|---|---|
| C 端 | 原生微信小程序（WXML/WXSS/JS），CommonJS 模块化，零 npm 依赖 |
| 分包 | `app.json > subPackages`，`root: subpackage_exchange`，`independent: true` |
| 管理后台 | 一期不实现，输出 `docs/admin-api-contract.md` |
| 数据层 | Service 门面层（模式无关）→ Adapter 双实现：`mock` / `remote` |
| 双模式开关 | 二维正交配置：<br>`identityMode`: `simulate`（分包内模拟登录）/ `host`（宿主 query 传参）<br>`apiMode`: `mock`（本地数据）/ `remote`（真实后端）<br>开发自测 = `simulate + mock`；正式上线 = `host + remote` |

### 1.1 独立分包硬性限制（已在设计中规避）

1. 不能引用主包 JS / 自定义组件 / template —— 组件、样式、工具、Mock 数据全部内聚在 `subpackage_exchange/`。
2. 主包 `app.js` 的 `onLaunch` 不执行 —— 分包首页 `onLoad` 内自行完成初始化（配置拉取、身份解析、定位），并用 `getApp({ allowDefault: true })` 兜底。
3. tabBar 页面必须位于主包 —— 首页【闲置】｜【求物】使用页面内自定义分段控件 + `swiper` 实现，不使用原生 tabBar。
4. 独立分包不支持插件（plugin）。
5. 单包体积 ≤ 2MB —— 零 npm、图标极简化、种子数据精简、`docs/` 通过 `packOptions.ignore` 排除打包。
6. 工程根保留极简主包（`pages/launch/launch` 占位页），保证脱离宿主可编译；集成时 `subpackage_exchange/` 整目录平移进宿主，宿主 `app.json` 追加同一段 `subPackages` 配置。

---

## 2. 工程目录结构

```
Item-Item_swap/
├─ project.config.json / app.js / app.json / app.wxss / sitemap.json
├─ pages/launch/launch                                  主包占位入口页
├─ subpackage_exchange/                                 独立分包（可整体迁移/移除）
│  ├─ pages/
│  │  ├─ index/index            模块首页（自定义 Tab：闲置/求物 + 搜索 + 筛选 + 发布菜单）
│  │  ├─ login/login            模拟登录（微信授权 + 手机号校验，仅 simulate 模式）
│  │  ├─ agreement/agreement    独立版用户协议 + 免责条款
│  │  ├─ publish-goods/…        发布闲置
│  │  ├─ publish-want/…         发布求物帖
│  │  ├─ goods-detail/…         闲置详情
│  │  ├─ want-detail/…          求物帖详情
│  │  ├─ apply/…                发起置换申请（选交换物 + 留言）
│  │  ├─ apply-manage/…         我收到的申请（同意/拒绝/暂停接收）
│  │  ├─ my/my                  模块个人中心
│  │  ├─ my-posts/…             我的发布（闲置/求物 + 状态分组）
│  │  ├─ my-applies/…           我的申请
│  │  ├─ records/…              置换记录 + 双方确认成交
│  │  ├─ evaluate/…             发表评价（文字 + 最多 3 图）
│  │  ├─ evaluate-list/…        我的评价（收到的/我发出的）
│  │  ├─ favorites/…            我的收藏（闲置/求物）
│  │  ├─ report/…               举报提交（7 类 + 证据截图 + 备注）
│  │  ├─ chat-list/…            会话列表
│  │  └─ chat/chat              IM 聊天（文字/图片 + 风控拦截）
│  ├─ components/  goods-card / want-card / filter-bar / image-uploader /
│  │               status-tag / empty-state / safety-banner
│  ├─ services/    goods / want / apply / record / evaluate / report /
│  │               chat / favorite / user / config
│  ├─ adapters/
│  │  ├─ index.js               按 apiMode 分发
│  │  ├─ mock/                  db.js + goods/want/apply/social/user
│  │  └─ remote/index.js        按接口契约调用真实后端
│  ├─ core/        config / store / util / storage / location / risk /
│  │               auth / upload / subscribe / request / logger
│  ├─ mock-data/   seed.js（用户/帖子/配置种子） + words.js（违禁词库）
│  ├─ styles/      variables.wxss / common.wxss
│  └─ images/      精简图标
└─ docs/
   ├─ dev-plan.md              本文档
   ├─ db-schema.sql            8 张核心业务表 + 3 张扩展表 DDL
   ├─ api-contract.md          C 端接口契约 & 附录 D 宿主契约映射
   ├─ admin-api-contract.md    管理后台五大子模块接口契约（一期不实现）
   └─ test-cases.md            自测用例清单
```

---

## 3. 数据模型落地

严格遵循附录 B 的 8 张核心业务表；Mock 层字段与 DDL 1:1 对齐，切换 `remote` 时业务代码零改动。

| 表 | 说明与必要补充字段 |
|---|---|
| module_exchange_goods | 闲置主表。补充 `pause_flag`（暂停接收申请）、`reject_reason`、`community_id` |
| module_exchange_want | 求物帖表。补充 `want_type`（置换/单纯求购）、`pause_flag`、`reject_reason`、`community_id` |
| module_exchange_apply | 置换申请表，闲置/求物共用（`post_type` 区分） |
| module_exchange_record | 成交记录表，驱动归档与互评开关 |
| module_exchange_evaluate | 评价表，双向两条记录，过审后展示 |
| module_exchange_report | 举报工单表，`target_type`：goods/want/chat/evaluate |
| module_exchange_user_control | 模块用户管控表，带生效区间 |
| module_exchange_config | 模块配置表，含 `run_mode`、`module_switch`、`max_daily_publish`、`forbidden_words`、`max_radius`、文案 |

### 3.1 需求缺口与默认决策

| # | 缺口 | 默认决策（可调整） |
|---|---|---|
| 1 | 收藏、IM 会话/消息、操作日志、管理员账号在附录 B 中无表 | 新增 3 张**扩展表**：`module_exchange_favorite`、`module_exchange_message`（含会话字段）、`module_exchange_operation_log`；DDL 中单独标注为扩展表，不混入 8 张核心表。管理员账号一期仅在后台契约中定义 |
| 2 | 已取消小区围栏，但 5.3/5.4 仍要求物业管辖与小区灰度 | 保留 `community_id` 字段：`host` 模式由宿主传入，`simulate` 模式种子用户统一为 `C001`（**该演示 id 已退休**，现默认小区是 `951968` 太和广场，见 cloud-collections §2.4）；灰度与管辖按 `community_id` 过滤 |
| 3 | 模拟模式手机号校验方式未定义 | 11 位手机号 + 固定验证码 `123456` 通过 |
| 4 | 曝光半径与筛选半径语义重叠 | **双重过滤取交集**：`distance(浏览者, 帖子) ≤ 帖子 expose_radius` 且 `≤ 筛选器所选半径` |
| 5 | 求物帖缺"置换/单纯求购"类型、闲置帖缺"暂停接收申请"字段 | 补入 `want_type`、`pause_flag`、`reject_reason` |
| 6 | "模块信用状态"无定义 | 由评价均分 + 管控状态推导：`良好`（无违规且均分≥4 或无评价）/ `有违规记录`（存在警告或已解除管控）/ `已被限制`（管控生效中） |

---

## 4. 核心状态机

**闲置帖 status**
```
待审核 pending_audit
  ├─ 机器初审不通过 → 已驳回 rejected（可修改重提 → pending_audit）
  ├─ 人工驳回       → 已驳回 rejected
  └─ 人工通过       → 待置换 open
待置换 open ──收到申请──> 待处理申请 applying
待处理申请 applying ──同意──> 协商中 negotiating（可 pause_flag=1 暂停接收新申请）
                    └─拒绝──> 待置换 open
协商中 negotiating ──协商取消──> 待置换 open
                 └─双方确认成交──> 已完成 done → 归档下架 archive_flag=1
任意态 ──用户/管理员下架──> 已下架 offline
```

**求物帖 status**：`待审核 → 有效 valid → 协商中 negotiating → 已达成置换 done → 归档`（驳回/下架分支同上）

**置换申请 apply.status**：`待处理 pending → 已同意 agreed → 已完成 done`｜`pending → 已拒绝 rejected`｜`pending → 已取消 canceled`

**举报工单 report.status**：`待处理 pending → 处理中 processing → 已处理 handled → 已归档 archived`；处理动作：警告 / 下架帖子 / 模块限制发布 / 模块封禁

**可见性规则**：`distance(浏览者 GPS, 帖子坐标) ≤ post.expose_radius` **且** `≤ 筛选器所选半径`；坐标非法（空值、超界、(0,0)）直接拦截。

---

## 5. 阶段拆解与验收标准

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| P0 工程骨架 | 主包占位页、`independent:true` 分包配置、19 个页面路由、样式变量与公共样式、体积基线 | 以分包页面为编译入口可直接启动；分包内无任何主包引用 |
| P1 core 基座 | config/store/util/storage/location/risk/auth/upload/subscribe/request/logger | 定位失败禁止发布；违禁词与 IM 拦截命中；模拟登录与 host query 解析均可用 |
| P2 数据层 | Mock 8 表 + 3 扩展表 CRUD、状态机、种子数据、Remote 适配、Service 门面 | 无 UI 情况下可完成 发帖→审核→申请→同意→成交→互评 全链路数据流转 |
| P3 组件库 | goods-card / want-card / filter-bar / image-uploader / status-tag / empty-state / safety-banner | 组件在分包内自包含，可被多页面复用 |
| P4 首页与列表 | 双 Tab、搜索（标题+描述）、筛选（分类/仅置换/仅出售/距离/时间排序）、分页懒加载、距离展示、发布菜单 | 1/2/3km 过滤与手算一致；触底加载无重复；空态与未定位态正常 |
| P5 发布流程 | 闲置/求物表单、图片上传（9/6 张 + 压缩）、校验、曝光半径、免责勾选 + 日志落库、机器初审、人工审核队列、驳回原因与重提 | 违禁词命中直接驳回；置换模式"期望交换物品"必填；超每日上限被拦截 |
| P6 详情与置换 | 详情页全字段、发起申请、订阅消息、同意/拒绝、暂停接收、状态联动、IM + 风控、确认成交、双向互评 | 同意后自动建会话且帖子转协商中；拒绝后恢复；含手机号消息被拦截；成交后归档并开启互评 |
| P7 我的与合规 | 个人中心、我的发布/申请、置换记录、我的评价、收藏、举报、协议页、模拟模式退出登录 | host 模式下退出登录不渲染；举报生成工单进入后台契约队列 |
| P8 交付自测 | Remote 联调预演、体积与 independent 限制复检、SQL DDL、接口契约、后台契约、自测用例执行 | 分包体积 ≤ 2MB；切 `remote` 后业务代码零改动；自测用例全通过 |

---

## 6. 非功能约束落地手段

- **体积**：零 npm 依赖；图标用 CSS/极简 SVG 转 png；种子数据精简；`docs/` 不打包。
- **性能**：`wx.compressImage` 压缩；列表分页 20 条；Mock 层按坐标做网格分桶加速 LBS 过滤；骨架屏 + 弱网重试。
- **安全**：token 统一注入与 401 处理；越权校验（仅本人可编辑帖子、仅受理方可处理申请）；免责勾选与管控操作全量写操作日志；帖子/聊天/工单支持导出取证。
- **合规**：`simulate` 模式展示分包独立版协议；`host` 模式仅展示模块专项免责；图文全量过内容安全（mock：本地违禁词库；remote：`msgSecCheck` / `mediaCheckAsync`）。
- **可扩展**：物品租借预留 `post_type` 与 `category` 扩展位，不改动主体架构。

---

## 7. 交付物清单

1. 可独立编译运行的分包源码（`subpackage_exchange/`）
2. `docs/db-schema.sql`：8 张核心表 + 3 张扩展表建表脚本
3. `docs/api-contract.md`：C 端接口契约 + 附录 D 宿主对接契约映射
4. `docs/admin-api-contract.md`：管理后台五大子模块接口契约
5. `docs/test-cases.md`：MVP 自测用例清单
