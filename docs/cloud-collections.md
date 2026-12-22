# 云数据库集合与索引清单（31 集合）

> 取代 `docs/db-schema.sql`（dev-plan-v2 §0 决策 D2：后端选型微信云开发，11 张 MySQL 表 DDL 作废）。
>
> 事实源：各云函数 handler 的写入点代码（`cloudfunctions/*/`）+ `cloudfunctions/_shared/lib.js`（通用落盘行为）+ `cloudfunctions/_shared/enums.js`（枚举与 `configs` 种子）。字段名与代码逐字一致，**不要凭本文档手改集合结构，改代码后同步更新本文档**。
>
> 用途：在云开发控制台逐个创建集合与组合索引。集合名常量在 `core/config.js` 的 `CLOUD.coll`，云函数内一律 `lib.coll(键名)` 访问，不写硬编码字符串。

## 0. 通用约定（全部集合适用）

| 约定 | 说明 |
|---|---|
| `_id` | 业务自定义 id（见各集合「前缀」）或云数据库自动 id。`lib.add(key, doc, { id })` 可指定 |
| `create_time` / `update_time` | 毫秒数（`Date.now()`），**不是** Date 对象。`lib.add` 自动补，`lib.patch` 自动刷 `update_time` |
| `_openid` | 行归属（写入方微信身份）。云函数写库不自动补，`lib.add` 经 `opts.openid` 显式写入；`ctx.loadUser()` 靠 `findOne('users', { _openid })` 认人 |
| `_openid` 缺省的集合 | 管控/配置类行不写 `_openid`（不该成为被管控人小程序端可直读的私有数据） |
| 一期查询策略 | `lib.findAll` 按**可索引字段**收窄候选集（上限 1000 条）→ 函数内做关键词 / LBS / `comms` 数组过滤与排序（云数据库 where 不支持数组与函数谓词）。单集合 > 5000 条后改 aggregate + GeoPoint geoNear |
| `comms[]` 语义 | 可见小区 id 数组，**空 = 全小区可见**。判定走 `lib.inComm`，查询侧不传 `community_id` 一律放行（见 `_shared/lib.js` 注释） |
| 排序字段 | 列表默认 `create_time desc`；闲置/求物帖默认排序**置顶帖优先**（`is_top desc, create_time desc`，P7 `setTop` 写入）；dazi 置顶优先 `top desc, create_time desc`；banner `sort asc` |
| 时间上限 | `lib.findAll` 默认 limit 1000；分页每页 20（`LIMITS.PAGE_SIZE`） |

## 1. 映射集合（原 `module_exchange_*` 表 → 12 个）

### 1.1 `users` —— 用户档案

前缀 `U_`（`lib.genId('U')`）；宿主同步建档时复用宿主主键（`_id = host_user_id`）。写入点：`login/account.js` loginByPhone / loginByWechat（两条登录通路共用 `upsertByPhone` 建档）、`login/sms.js`（只读 `sms_codes`，不写 users）、`user/profile.js` syncFromHost / update（资料编辑开放合并）、`user/verify.js` submitVerify（P7 自动审核，校验位通过即写 `verified=1` / `verify_status=2` / `role`）/ auditVerify（存量待审行人工处置）、`admin/host.js` appoint / dismiss（P9 主理人任命链，写 `role` / `host_comm` / `host_pre_role` / `host_appointed_time`）、`admin/fake.js` fakeMark（V2-plan.2 D7 水军标记 `isFake`）、`coin/rules.js` touch（D6 活跃签到写 `activeDates`）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` | string | 业务主键，与 `_id` 同值（mock 与客户端各处混用两者，建库时就定死） |
| `host_user_id` | string | 宿主用户 id，仅排查用，不参与权限判定 |
| `nickName` | string | 昵称（非唯一，loginByPassword 允许按昵称查档） |
| `avatar` | string | 头像 |
| `phone` | string | 手机号（唯一性由应用层校验：`assertPhoneFree`） |
| `phone_mask` | string | 脱敏手机号（他人档案只出这个） |
| `password` | string | 密码哈希（loginByPassword；输出前 `safeUser` 删除） |
| `community_id` | string | 当前小区 id，默认 `951968`（太和广场，`config.COMMUNITY.DEFAULT_ID`）；多小区后始终对齐 `comms[0]` |
| `comms` | array | 已加入小区 id 列表（1~3 个）。唯一写入点 `user/comm.js` bindComms；老数据无此字段时按 `[community_id]` 兜底 |
| `verified` | number | 实名标记：`0` = 未实名（发布/申请被 guard 拦截并引导实名），`1` = 已实名（**`user.submitVerify` 自动审核通过时写入**，同步刷 `verify_status=2`；存量待审行走 `user.auditVerify` 通过时补写）。**字段缺省视为已实名**，兼容 P2 前存量用户；仅 loginByPhone 新建用户显式写 0 |
| `role` | string | `user`（默认）/ `super_admin` / `property_admin`（`ADMIN_ROLES`，仅 admin.seed 授予）/ `owner`（P7：实名通过的身份标签，仅前端展示，权限判据仍是 `verified`）/ `host`（P9：主理人，仅 `admin.host.appoint` 授予、`host.dismiss` 卸任恢复 `host_pre_role`；`_shared/lib.js` 的 needStaff / staffScope 判「admin 全量 / host 仅本小区」） |
| `host_comm` | string | 主理人绑定小区 id（单值；appoint 写入 / dismiss 清空；staffScope 以它限定 host 视野） |
| `host_pre_role` | string | 任命前原 role（首次任命时记录，换绑不覆盖；卸任时恢复） |
| `host_appointed_time` | number | 任命时间（毫秒；host.list 按任命时间倒序） |
| `agree_disclaimer` | number | 免责勾选 0/1（只能经 agreeDisclaimer 留痕写） |
| `agree_time` | number | 勾选时间（毫秒） |
| `coins` | number | 柚币余额。**建档不写，`coin` 云函数 `lib.inc` 首笔从 0 起；全项目唯一记账出口是 coin 云函数**（§2.3 强约束①） |
| `gender` | string | 性别文本：保密 / 男 / 女（P7 settings 页 picker，经 `user.update` 开放合并写入） |
| `birthday` | string | 生日 `YYYY-MM-DD`（P7 settings 页 date picker，可空） |
| `signature` | string | 个性签名（P7 settings 页 editable 弹窗，可空） |
| `verify_status` | number | 实名状态机（P7）：`0` 未提交 / `1` 待审核 / `2` 已通过 / `3` 已驳回（VERIFY_STATUS）。**自动审核口径**：`submitVerify` 校验位强校验通过即直接写 `2`，`1` 只剩存量/后台录入行 |
| `verify_remark` | string | 审核驳回原因（auditVerify 驳回时必填，用户可见） |
| `verify_submit_time` | number | 提交认证时间（毫秒，待审队列排序键） |
| `verify_time` | number | 审核通过时间（毫秒） |
| `real_name` | string | 真实姓名（仅实名链路写入；`safeUser` 出参不携带） |
| `id_card` | string | ⚠️ **身份证号原文（敏感）**：仅 `user.listVerify` 管理审核队列下发，其余一切出参（`safeUser` / detail / apply 行）一律删除 |
| `id_card_mask` | string | 身份证号脱敏快照（`maskIdCard`：保留前 3 后 4，mock 与 cloud `_shared` 同形；提交时落库，页面渲染用它） |
| `building_room` | string | 楼栋房号（≤ `LIMITS.BUILDING_MAX`） |
| `face_checked` | number | 人脸核验标记：一期固定 `0`（字段预留，R9 二期接微信人脸核验插件） |
| `isFake` | boolean | 水军号标记（V2-plan.2 D7）：仅改统计口径不做功能限制——`coin.rank` 与管理端看板聚合默认剔除，`includeFake=true` 还原全量；封禁走 `user_controls`，两套机制互不掺和。仅 `admin.fakeMark` 写入（标记/取消），标记管理员被拒 |
| `activeDates` | array | 活跃日期数组（`'YYYY-MM-DD'`，最近 35 天去重，D6）。仅 `coin.touch` 维护：当日首次 touch → `daily_login +2`；连续活跃（含今天）满 7 天 → `active7 +20`（`ref_id='active7_<段首日>'` 同段只发一次，断签重攒可再触发） |

**索引**：`phone` 唯一（应用层已保证，建唯一索引兜底）；`_openid` 唯一（`ctx.loadUser` 认人路径）；`nickName`（昵称登录查找，量小可后补）；`role`（host.list 主理人列表等值查询，行数极少可后补）；`isFake`（fakeList 水军列表，行数少可后补）。

### 1.2 `idles` —— 闲置帖（原 goods）

前缀 `G_`。写入点：`post/posts.js` create（kind=goods）；`review/postAudit.js` audit / setTop（管理台操作，P9 起 needStaff：admin 全量 / host 仅本小区）、offline（needOwner：本人或管理员）、remove（needAdmin）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` / `nickName` / `avatar` | string | 发布人（冗余昵称头像，列表直出） |
| `title` | string | 标题 ≤30 |
| `type` | string | `exchange` 置换 / `sale` 出售（GOODS_TYPE） |
| `category` | string | 分类（CATEGORY_OPTIONS 11 项） |
| `condition` | string | 成色（CONDITION_OPTIONS 5 项） |
| `exchange_for` | string | 期望交换物 |
| `price` | number | 出售价（type=sale 时有效，否则 0） |
| `defect` | string | 瑕疵说明 ≤200 |
| `description` | string | 正文 ≤500 |
| `images` | array | 图片 ≤9（云存储 fileID） |
| `longitude` / `latitude` | number | 发布定位 |
| `expose_radius` | number | 曝光半径 1/2/3 km |
| `community_id` | string | 所属小区 |
| `status` | string | `pending_audit` 待审核（存量值，机审直发后新帖不再产生）/ `open` 待置换 / `applying` 待处理申请 / `negotiating` 协商中 / `done` 已完成 / `offline` 已下架 / `rejected` 已驳回 |
| `audit_status` | string | `pending` 待人工复核（存量值）/ `machine_reject` 机审驳回 / `pass` 审核通过（**机审通过即写此值并直接上架**）/ `manual_reject` 人工驳回 |
| `audit_remark` / `reject_reason` | string | 审核留痕（reject_reason 由服务端机审计算，客户端声明一律丢弃） |
| `pause_flag` | number | 暂停接受申请 0/1（暂停帖不在公开列表曝光） |
| `is_top` / `top_time` | number | 置顶标记 0/1 与置顶时间（P7 `review.setTop` 管理台写入，仅上架中帖子可置顶；`list` 默认 `time_desc` 排序时**置顶帖优先**，显式价格/距离排序不参与） |
| `apply_count` / `view_count` / `favorite_count` | number | 计数（`lib.inc` 原子增） |
| `deal_time` | number | 成交时间（0=未成交） |

**索引**：`status + community_id + create_time(desc)`（首页列表候选集）；`user_id + create_time(desc)`（我的帖子）；`audit_status + create_time`（管理端待审队列）。

### 1.3 `wants` —— 求物帖（原 want）

前缀 `W_`。写入点：`post/posts.js` create（kind=want）；`review/postAudit.js` audit / setTop（needStaff，host 仅本小区）/ offline（needOwner）/ remove（needAdmin），与 idles 同批实现（kind 区分集合）。

字段同 `idles`，差异：

| 字段 | 类型 | 说明 |
|---|---|---|
| `want_type` | string | `exchange` 求置换 / `purchase` 求购（WANT_TYPE），替代 `type` |
| `offer_desc` | string | 提供物说明 ≤60，替代 `exchange_for` |
| `max_price` | number | 求购预算（want_type=purchase 时有效），替代 `price` |
| `status` | string | `pending_audit` / `valid` 有效 / `negotiating` / `done` / `offline` / `rejected`（注意：没有 `applying`，用 `valid` 对应闲置的 `open`） |

无 `condition` / `defect`。**索引**同 `idles`。

### 1.4 `applies` —— 置换申请（原 apply）

前缀 `A_`。写入点：`post/apply.js` create。

| 字段 | 类型 | 说明 |
|---|---|---|
| `post_type` | string | `goods` / `want` |
| `post_id` / `post_title` | string | 目标帖（冗余标题） |
| `from_user_id` / `from_nickName` / `from_avatar` | string | 申请人 |
| `to_user_id` / `to_nickName` | string | 帖主 |
| `message` | string | 申请留言 ≤100 |
| `offer_post_id` / `offer_title` | string | 以物换物时申请人的闲置帖 |
| `status` | string | `pending` / `agreed` 已同意 / `rejected` / `canceled` / `done` |
| `reject_reason` | string | 婉拒理由 |
| `session_id` | string | 会话 id（agree 时写入，`'S_' + apply_id`） |
| `agree_time` / `cancel_time` | number | 状态时间戳 |

**索引**：`post_id + status`（防重复申请 dup 查 + 按帖列表）；`from_user_id + create_time(desc)`（我发出的）；`to_user_id + create_time(desc)`（我收到的）。

### 1.5 `swap_records` —— 成交记录（原 record，⚠️ 避开柚安觅 exchanges 命名冲突）

前缀 `R_`。写入点：`post/record.js` confirmDeal（首个确认方创建）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `apply_id` | string | 来源申请（一申请一记录，服务端 findOne 防重） |
| `post_type` / `post_id` / `post_title` | string | 帖子快照 |
| `from_user_id` / `from_nickName` | string | 申请人 |
| `to_user_id` / `to_nickName` | string | 帖主 |
| `community_id` | string | 交易所属小区 |
| `deal_place` | string | 交割地点（后确认方不填沿用先确认方） |
| `remark` | string | 交易备注 ≤200 |
| `status` | string | `pending` 待双方确认 / `done` 已完成 / `canceled` |
| `from_confirm` / `to_confirm` | number | 各方确认标记 0/1 |
| `from_confirm_time` / `to_confirm_time` | number | 确认时间 |
| `deal_time` | number | 双方确认完成时间（V2-plan.2 D6 成交奖励新口径：完成时仅**响应方**（申请人 `from_user_id`）经 `lib.grant` → `coin.grant` 发 `respond_success` +15（数值读 `coin_rules`，后台可配），发布方不加分；`ref_id='DEAL_'+记录id` 幂等，双方同时确认只记一次） |
| `from_evaluated` / `to_evaluated` | number | 各方互评标记 0/1 |

**索引**：`apply_id`；`from_user_id + create_time(desc)`；`to_user_id + create_time(desc)`。

### 1.6 `evaluates` —— 互评

自动 `_id`（无前缀）。写入点：`user/evaluate.js` createEvaluate。

| 字段 | 类型 | 说明 |
|---|---|---|
| `record_id` | string | 成交记录 id（一记录一方一条，dup 查防重） |
| `post_id` / `post_type` | string | 帖子快照 |
| `from_user_id` / `from_nickName` | string | 评价人（匿名时昵称落「匿名邻居」，不留真实昵称） |
| `to_user_id` / `to_nickName` | string | 被评价人 |
| `score` | number | 1–5 |
| `tags` | array | 评价标签 |
| `content` | string | 评价内容 ≤200 |
| `images` | array | ≤3 |
| `anonymous` | number | 匿名 0/1 |
| `status` | string | AUDIT_STATUS：`pending` / `machine_reject` / `pass` / `manual_reject`（信用计算只认 pass） |
| `audit_remark` | string | 审核留痕 |

**索引**：`to_user_id + status`（信用均分与收到列表）；`record_id`（防重 + 成交详情回查）；`from_user_id + create_time(desc)`（我发出的）。

### 1.7 `reports` —— 举报

前缀 `RP_`。写入点：`review/report.js` create。P8 报错与举报统一工单：`handle_result=valid` 核实有效档由管理员在 audit 页触发，奖励报错人「提供周边信息」柚币（V2-plan.2 D6 起经 `lib.grant` → `coin.grant` 复用规则键 `near_info`，缺省 +5，数值读 `coin_rules`；`ref_id='report_'+工单id` 幂等；不处置被举报方）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `reporter_id` / `reporter_nickName` | string | 举报人 |
| `target_type` | string | `goods` / `want` / `user` / `message` / `news` / `feed` / `dazi`（P8 报错与举报统一工单，7 类） |
| `target_id` / `target_title` | string | 被举报对象（标题回读原始数据，不信任客户端口述；feed 无 title 取 content 截 30 字） |
| `target_user_id` | string | 被举报人 |
| `type` | string | 举报类型（REPORT_TYPES 8 项中文，P8 首位插「信息不准确」） |
| `description` | string | 说明 ≤200 |
| `images` | array | 凭证 ≤3 |
| `session_id` | string | 聊天举报关联会话 |
| `status` | string | `pending` / `processing` / `handled` / `archived` |
| `handler_id` | string | 处置人（管理员 id） |
| `handle_result` / `handle_remark` | string | 处置结果与备注（六档：ignore / warn / offline / limit_publish / ban / **valid**（P8 核实有效，`side_effects` 留痕已奖励报错人 X 柚币）） |
| `evidence` | string | 补充凭证 |
| `handle_time` | number | 处置时间 |

**索引**：`reporter_id + create_time(desc)`（我的举报）；`status + create_time(desc)`（管理端工单）。

### 1.8 `user_controls` —— 用户管控（限流/封禁，仅作用本模块）

前缀 `CT_`。写入点：`admin/control.js` control、`review/report.js` applyControl。**不写 `_openid`**。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` / `nickName` | string | 被管控人（冗余昵称） |
| `type` | string | `limit_publish` 临时限制发布 / `ban` 模块永久封禁 |
| `reason` | string | 处置原因 |
| `report_id` | string | 关联举报工单 |
| `operator_id` | string | 操作管理员（OPENID 反查，忽略 payload 伪造值） |
| `start_time` / `end_time` | number | 起止（毫秒）。ban 的 `end_time=0` = 永不过期 |
| `status` | string | `effective` / `released` / `expired` |
| `release_time` / `release_operator_id` / `release_remark` | — | 解除留痕 |

**索引**：`user_id + status`（effectiveControls 生效判定）；`status + end_time`（listControls 全量惰性过期扫描）。

### 1.9 `configs` —— 运行时配置

前缀 `CF_`。写入点：`admin/config.js` set/upsert + seed（全量恢复默认）。**公开读（getAll/get 无须登录），写须管理员**。

| 字段 | 类型 | 说明 |
|---|---|---|
| `config_key` | string | 配置键（唯一，业务键） |
| `config_value` | string | 配置值（一律字符串） |
| `remark` | string | 说明 |

种子 18 条（`_shared/enums.js` DEFAULT_CONFIG，由 `core/config.js` codegen）：`run_mode` / `api_mode`（mock|cloud）/ `module_switch` / `max_daily_publish` / `max_radius` / `gray_community_ids` / `push_mode` / `socket_url` / `poll_interval` / `mock_auto_reply` / `text_home_safety` / `text_publish_disclaimer` / `text_chat_safety` / `text_location_tip` / `text_confirm_deal` / `text_forbidden` / `text_verify_tip`（P7）/ `text_exchange_ship`（P7）。
⚠️ V2-plan.2 D6 缩容：旧 `coin_verify_reward` / `coin_nearby_reward` / `coin_report_reward` / `coin_feed_reward` / `coin_deal_reward` 五键已删除，柚币数值一律迁入 `coin_rules` 集合（§2.13 规则引擎，数值由后台「柚币配置」panel 改 `coin_rules` 行即时生效）。

**索引**：`config_key` 唯一。

### 1.10 `collects` —— 收藏（原 favorite）

自动 `_id`。写入点：`user/favorite.js` toggleFavorite（收藏加行，取消删行 + 帖子 `favorite_count` 联动）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` | string | 收藏人 |
| `post_type` | string | `goods` / `want` |
| `post_id` | string | 帖子 id |

**索引**：`user_id + post_type + post_id`（防重复收藏）；`user_id + create_time(desc)`（我的收藏列表）。

### 1.11 `messages` —— 聊天消息（原 message；⚠️ 申请类会话不落表）

自动 `_id`。写入点：`msg/chat.js` send（text/image）、`_shared/chatCore.js`（apply.agree 建会话首发 + pushSystem 系统消息）。**申请类会话由 messages 按 `session_id`（`'S_' + apply_id`）分组派生，不落会话表**；P6 起非申请类会话落 `convs`（见 §2.5），两类会话读路径在 msg 云函数内合并。

| 字段 | 类型 | 说明 |
|---|---|---|
| `session_id` | string | 会话 id（申请派生 `'S_' + apply_id` / conv 确定性 `'CV_' + kind + '_' + 双方uid排序` / sys `'CV_sys_' + uid`） |
| `post_type` / `post_id` / `apply_id` | string | 业务快照（非申请类会话为空串） |
| `from_user_id` / `to_user_id` | string | 收发双方 |
| `type` | string | `text` / `image`（P6，客户端可发白名单 `SEND_TYPES`）/ `system`（仅服务端可写：pushSystem / chatCore，不计未读） |
| `content` | string | 文本 ≤100；`type='image'` 时为图片地址（mock 本地保存路径 / cloud 云存储 fileID，**跳过文本风控与字数上限**，imgSecCheck 一期不接入） |
| `blocked` | number | 引流命中标记 0/1（**先落库取证再抛 RISK_BLOCKED**；仅文本消息会置 1） |
| `block_reason` | string | 命中词名 |
| `read_flag` | number | 已读 0/1（blocked 消息恒 1，双方都读不到） |

**索引**：`session_id + create_time`（会话消息流 + 未读数）。聊天记录持久化留存，取证导出（exportSession）按此扫描。

### 1.12 `operation_logs` —— 后台操作审计

自动 `_id`。写入点：`_shared/lib.js` audit()（所有写操作统一埋点；失败只记日志不阻塞业务）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `operator_id` | string | 操作人 id（无登录态时退化为 openid） |
| `operator_role` | string | 操作人角色 |
| `action` | string | 动作名（如 `post.create` / `user.control` / `coin.reward`） |
| `target_id` | string | 目标行 id |
| `detail` | object | 附加信息 |
| `ip` | string | 来源 IP |

**索引**：`create_time(desc)`（审计流）；`operator_id + create_time(desc)`（按人追溯）。

## 2. 柚安觅新增集合（18 个）与登录改造新增（1 个）

### 2.1 `coin_logs` —— 柚币流水（**排行榜唯一数据源**）

自动 `_id`。写入点：`coin/coin.js` change()（旧 reward 兼容层与 exchange 共用）、`coin/rules.js` applyDelta()（V2-plan.2 D6 规则引擎，grant/spend/touch 均经它落库；**全项目唯一改 `users.coins` 的出口在 coin 云函数**）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` | string | 记账用户 |
| `delta` | number | 变动值（正=奖励，负=消耗扣减） |
| `reason` | string | 业务原因（规则引擎口径取规则 `name`，如「积极响应成功」「兑换礼品」；旧 reward 兼容层取调用方 reason） |
| `type` | string | `reward` 发放（grant 内核 / 旧 reward 兼容层）/ `cost` 消耗（spend 内核：发布扣币与礼品兑换） |
| `rule` | string | 规则键（D6 新增；规则引擎流水必填——`daily_login` / `verify` / `respond_success` / `publish_swap` / `exchange_gift` 等 COIN_RULES 15 键；旧 reward 兼容层为空串，不参与 once/dailyLimit 防刷，这是它必须迁移的原因） |
| `ref_id` | string | 业务幂等键（如 `DEAL_记录id` / `verify_用户id` / `news_资讯id` / `share_分享id` / 订单 id；**同一 user + rule + ref_id 只记一次**，双方同时确认成交的并发发放靠它兜住） |
| `balance_after` | number | 变动后余额 |

**索引**：`user_id + create_time(desc)`（我的流水）；`user_id + rule + ref_id`（幂等查）；`user_id + rule + create_time`（dailyLimit 当日计数，东八区自然日）；`create_time(desc)`（排行全量窗口聚合）。

柚币规则引擎（V2-plan.2 D6，规则全表见 §2.13 与 `core/config.js` COIN_RULES）：数值一律读 `coin_rules` 集合，缺失键回退内置默认；防刷三道闸——`enabled`（disabled 规则直接拒）、`once`（历史上发过即永不再发，如 verify）、`dailyLimit`（按 openid+rule+自然日查本表计数），另有 `ref_id` 业务幂等。已接线调用点（均经 `_shared/lib.js` grant/spend 转发 → `coin.grant` / `coin.spend`）：login 每日签到 `daily_login` +2（`ref_id='daily_login_<日期>'`）与连续活跃 `active7` +20；user.auditVerify 实名通过 `verify` +20（once，`ref_id='verify_'+user_id`）；record.confirmDeal 成交 `respond_success` +15（仅响应方，`ref_id='DEAL_'+记录id`）；news.audit 周边信息核实通过 `near_info` +5（`ref_id='news_'+资讯id`）；report.handle `valid` 档 `near_info` +5（`ref_id='report_'+工单id`）；invite.shareView 转发分享 `share` +3（好友实际打开才发，dailyLimit=1，`ref_id='share_'+分享id`）；invite.bind 邀请成功 `invite_success` +30（`ref_id='invite_<被邀请人openid>'`）；post 发布消耗 `publish_swap` −5 / `publish_want` −2 / `publish_feed` −1（spendCore 余额不足直接抛错拦截发布）；coin.exchange 兑换 `exchange_gift`（按礼品定价，`ref_id=订单id`）。

### 2.2 `gifts` —— 礼品

写入点：`coin/giftAdmin.js` create / update / remove（P9 管理端 CRUD，needAdmin + 审计；`remove` 有订单引用时拒删、提示改为下架）；mock 侧为 `mock-data/seed.js` 的 `GIFTS` 常量，云侧按种子 JSON 导入。读取点：`coin/coin.js` 的 `gift.list`（P3：只出 `online`，`sort` 升序）与 `exchange`（校验 online / 库存，`_.inc` 原子减）、`coin/giftAdmin.js` 的 `gift.listAll`（P9：含下架全量，管理端）。客户端消费方：home-ex-sec、`subpackage_me/pages/exchange`、`pages/gift-detail`（详情无独立 action，`gift.list` 后按 id 过滤）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 礼品名 / 商家权益名 |
| `kind` | string | `gift` 实物礼品（缺省，兼容老数据）/ `coupon` 商家权益（券码兑换，本期新增） |
| `merchant` | string | 商家名称（`kind=coupon` 必填，≤30 字；实物留空） |
| `coin` | number | 单价（柚币） |
| `stock` | number | 库存（兑换 `_.inc` 原子减） |
| `desc` | string | 说明（含兑换规则文案） |
| `cover` | string | 封面图（可空，缺省前端 🎁 占位） |
| `sort` | number | 展示排序（升序） |
| `valid_days` | number | 商家权益有效天数（1~3650，缺省 30；下单时按此生成 `valid_until`） |
| `use_tip` | string | 商家权益使用说明（≤200，下单快照进订单） |
| `status` | string | `online` 上架 / 下线（仅 `online` 对客户端可见） |

**索引（预留）**：`status + create_time`。

### 2.3 `gift_exchanges` —— 礼品兑换订单

自动 `_id`。写入点：`coin/coin.js` exchange（顺序：先落订单 → 扣币 → 扣库存，非原子，一期已知取舍，任一步失败靠订单反查补偿；商家权益下单即生成 `coupon_code` + `valid_until`）；`coin/giftAdmin.js` ship（P9 实物发货：`pending → shipped` 幂等，非待发货态抛 `STATE_INVALID`）、redeem（商家券核销：`pending → used`，券码或订单号二选一）；`exchange.alerts` 只读（后台 20s 轮询新订单）。读取点另有 `coin.myExchanges`（「我的兑换」页）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` / `nickName` | string | 兑换人 |
| `gift_id` / `gift_name` | string | 礼品快照 |
| `kind` | string | `gift` 实物 / `coupon` 商家权益（缺省按实物处理） |
| `merchant` / `gift_cover` | string | 商家名称 / 封面快照 |
| `coin` | number | 消耗柚币（单价×数量；商家券每次限兑 1 份） |
| `quantity` | number | 数量（实物单次 ≤10；商家券固定 1） |
| `status` | string | `pending` 待处理（实物待发货 / 券待使用）/ `shipped` 已发货（实物）/ `used` 已核销（券）/ `canceled`（预留） |
| `coupon_code` | string | 商家权益券码（10 位，字符集剔除易混淆字符，唯一） |
| `valid_until` | number | 券有效期截止时间（毫秒，下单时按 `valid_days` 计算） |
| `valid_days` / `use_tip` | number / string | 有效期天数与使用说明快照（后台改配置不影响历史订单） |
| `ship_remark` / `ship_time` | string / number | 实物发货备注 ≤200 / 发货时间（毫秒） |
| `redeem_remark` / `used_time` | string / number | 券核销备注 ≤200 / 核销时间（毫秒） |
| `remark` | string | 备注 |

**索引**：`user_id + create_time(desc)`（我的订单）；`status + create_time(desc)`（P9 管理端订单队列 + 提醒轮询）；`coupon_code`（券码核销反查）。

### 2.4 `communities` —— 小区主数据

**无代码写入点**（云控制台导入维护）。事实源是 `docs/西安-二手房小区数据.csv`（西安 20 区县，10263 个小区），由 `scripts/build-communities.js` 生成两份产物：

| 产物 | 内容 | 用途 |
|---|---|---|
| `docs/import/communities.json` | 全量 10263 条，JSON Lines | 云开发控制台「数据库 → communities → 导入」直接选此文件，冲突处理选 **Insert**（`_id` 已显式写成小区编号，选 Update 会覆盖线上改动） |
| `mock-data/communities.js` | 300 条子集（每区县取评分/户数靠前的 15 条） | 本地演示。小程序主包上限 2MB，全量裁字段后仍约 900KB 装不下，所以 mock 只带子集 |

两份都是脚本产物，**不要手改**；改了 CSV 就重跑 `node scripts/build-communities.js`。

读取点：`user/comm.js` listCommunities（关键词 / 经纬度定位 / 区县 / `ids` 批量反查 + 分页）、bindComms（按 `id` `_.in` 精确校验存在性）。mock 侧镜像为 `mock-data/communities.js`，检索算法与云侧逐行对齐（`adapters/mock/user.js` listCommunities）。每人最多绑 3 个小区（`core/config.js LIMITS.MAX_COMMUNITIES`）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `_id` | string | 与 `id` **同值**，即 CSV「小区编号」（如 `951968`）。必须显式写 `_id`，否则 `lib.pub` 的 `_id→id` 映射会把 `id` 覆盖成云数据库自动 id |
| `id` | string | 小区编号，各集合 `community_id` / `comms[]` 引用的值。默认小区 `951968`（太和广场，`lib.COMMUNITY.DEFAULT_ID`） |
| `name` | string | 小区名称（关键词检索的中文路径打这个字段） |
| `district` | string | 区县，**源数据不带「区」后缀**（如「碑林」「新城」「高新区」） |
| `biz_area` | string | 商圈 |
| `address` | string | 地址 |
| `lng` / `lat` | number | GCJ-02 经纬度。定位时服务端用 `lib.haversine` 现算距离 |
| `geo_key` | string | 网格键 `'{lng*100}:{lat*100}'`（0.01° ≈ 1.02km²），与 `core/location.js gridKey`、`_shared/lib.js` 同源。定位查询靠它把候选集从 1w 条收窄到 3×3 网格 |
| `pinyin` | string | 小写全拼（如 `taiheguangchang2`），关键词的字母路径打这个字段 |
| `households` | number | 户数 |
| `build_type` | string | 建筑类型，多值以 `\|` 分隔（如 `小高层\|高层`） |
| `build_year` | string | 建成年代，源数据口径不统一（`2009` 或 `2023-12-31`），按字符串存 |
| `green_rate` | number | 绿化率 % |
| `property_fee` | number | 物业费 元/㎡·月 |
| `property_company` | string | 物业公司（源数据缺失时是「暂无」「业主自管」等文案，不是空串） |
| `price` | number | 参考均价 元/㎡ |
| `score` | number | 小区评分（非定位模式的默认排序键，降序） |
| `on_sale` | number | 在售套数 |
| `tags` | array | 标签（轨交、环线、户型、绿化等，源数据以 `,` 分隔） |
| `create_time` / `update_time` | number | 占位字段，主数据不由业务代码写入。导入文件里是构建时刻的毫秒数，`mock-data/communities.js` 子集里固定写 `0`；**不要拿它排序或展示**（见 §0） |

`distance` / `distance_km` **不落库**：它们是相对「用户当前位置」的动态值，只在 listCommunities 收到 `lng`/`lat` 时现算并附在返回行上；非定位模式下 `distance` 是空串（页面用 `wx:if` 隐藏整块，而不是显示「距离未知」）。

**导入文件行格式示例**（真实记录：`951968` 太和广场 = 默认小区、`1271509` 尚德路68号院；`create_time` / `update_time` 在导入文件中是构建时刻毫秒数，此处省略）：

```json
{"_id":"951968","id":"951968","name":"太和广场","district":"碑林","biz_area":"南大街","lng":108.958884,"lat":34.264641,"geo_key":"10895:3426","pinyin":"taiheguangchang2","households":379,"price":8763,"score":9.3,"on_sale":3,"tags":["2号线","一环以内","配套齐全"]}
{"_id":"1271509","id":"1271509","name":"尚德路68号院","district":"新城","biz_area":"后宰门","lng":108.966443,"lat":34.273831,"geo_key":"10896:3427","pinyin":"shangdelu68haoyuan","households":239,"price":13752,"score":9.3,"on_sale":2,"tags":["1号线等","一环以内","小户型居多","配套齐全"]}
```

`mock-data/communities.js` 里同样两条记录，差别只是**没有 `_id`**（本地不需要）且时间戳写 `0`。两份文件**行序不同**：导入文件按 CSV 原始顺序，mock 子集按 `byRank`（评分降 → 户数降 → id 升）排序、首行是 `951968`，所以比对时按 `id` 取行而不是按行号。

**索引**（1w 条量级，检索路径必须靠索引收窄）：

| 索引 | 服务的查询 |
|---|---|
| `id`（唯一） | `ids` 批量反查、bindComms 存在性校验、纯数字关键词精确命中 |
| `score desc` | 无条件首屏的热门排序（`lib.findAll` 上限 1000 条，取的就是评分前 1000） |
| `geo_key` | 定位检索的 3×3 网格 `_.in` |
| `district` | 区县筛选（运营后台按区县看小区） |
| `name` / `pinyin` | 关键词 `db.RegExp` 包含匹配。**非前缀正则用不上索引**，只能靠它把扫描范围限定在本集合；若后续量级再涨，改 aggregate + `$regex` 或接搜索引擎 |

> 一期查询策略在 `communities` 上的具体落地：先按上表可下推字段收窄（keyword / geo_key / district 可叠加），再在函数内做 haversine 距离过滤、排序、分页。沙箱刻意禁用 `aggregate` 与 `db.GeoPoint`，所以 LBS 只能走 `geo_key` 网格；`radius` 因此被 clamp 到 `COMMUNITY.MAX_RADIUS_KM = 1.5`（3×3 网格覆盖约 ±1.5km，再大就漏小区）。


### 2.5 `convs` —— 会话状态行（P6 启用）

`_id` 即 `session_id`（确定性：非 sys 为 `'CV_' + kind + '_' + [uidA,uidB].sort().join('_')`，sys 为 `'CV_sys_' + uid`）。写入点：`msg/chat.js` ensureConv（幂等建会话，创建时审计 `im.ensureConv`）与 stateConv（申请派生会话首次会话级操作**懒创建**，`kind='swap'`、members 由消息双方推得且不含 `'system'`）；mock 侧同名同义（`adapters/mock/chat.js`）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `_id` | string | 即 session_id（与 messages.session_id 对齐） |
| `kind` | string | `swap` / `greet` / `dazi` / `sys`（`_shared/enums.js` 的 `CONV_KINDS`；swap 含置换详情私聊与申请派生会话懒创建行） |
| `members` | array | 会话成员（sys 仅本人 `[uid]`，其余 `[uidA, uidB]`；成员校验 isMember 的依据） |
| `ref_id` | string | 业务关联 id（swap 挂帖子 id、dazi 挂搭子帖 id、greet 挂被访者 uid、sys 空） |
| `pinned_by` | array | 置顶用户 id 列表（**按用户维度**，togglePin） |
| `muted_by` | array | 免打扰用户 id 列表（toggleMute） |
| `forced_unread` | array | 强制未读用户 id 列表（markUnread 加入 / markRead·markAllRead 清除；列表 unread 兜底 ≥1） |
| `deleted_by` | array | 软删除用户 id 列表（removeSession：仅本人列表隐藏；对端再发消息或本人重新 send 时 revive 自动移出） |

**空 conv 会话**（刚建、尚无消息行）合法：`getSession` 返回空结构、`send` 允许发首条消息。删除会话**不删 messages 行**（取证留存）。

**索引**：`members`（listSessions 按成员合并 convs；`_id` 主键查询免索引）。

### 2.6 `feeds` —— 小区新鲜事（邻里动态）

前缀 `FEED_`（`lib.genId('FEED')`）。写入点：`post/feed.js` —— create（发布，**机审直发**：通过写 `online` / `pass` 并当场扣 `publish_feed −1`，命中写 `rejected` 落档不扣币）、like / comment（点赞与评论内嵌更新）、remove（物理删除，评论随帖消失）；`review/feedAudit.js` —— listPendingAudit / audit（P9 人工处置出口，needStaff：admin 全量 / host 仅本小区；**只对存量 `pending` 行生效**，机审直发后队列常态为空）；detail 读时 `_.inc` 刷 `view_count`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` / `nickName` / `avatar` / `role` / `verified` | string/number | 发布人快照（role / verified 为发布时身份快照，页面按 `core/dict.js` 的 `ROLE_BADGE` 渲染身份标签） |
| `content` | string | 正文 ≤500（`DESC_MAX`） |
| `cat` | string | 分类（`FEED_CATS` 8 项，列表精确匹配过滤） |
| `images` | array | 图片 ≤9（云存储 fileID） |
| `like_count` / `liked_by` | number/array | 点赞数与点赞人 id 数组。**内嵌是一期取舍**：集合清单无独立点赞集合，量小可接受；`liked_by` **不出参**（读取时派生 `liked` 布尔） |
| `comments` | array | 评论内嵌数组 `[{ id(前缀 FCMT_), user_id, nickName, avatar, content, create_time }]`（同理无独立评论集合，多了难分页时再迁出） |
| `comment_count` / `view_count` | number | 计数 |
| `status` | string | `pending` 待人工复核（存量值，机审直发后 create 不再产生）/ `online` 已上线 / `rejected` 已驳回（公开列表只出 `online`；非 `online` 仅本人与管理员在 detail 可见） |
| `audit_status` / `reject_reason` | string | 审核留痕（机审结果由服务端计算，客户端声明一律丢弃；机审通过写 `pass`，命中写 `machine_reject`；人工处置只看 `status`，`reject_reason` 为驳回原因，作者在 feed-detail 页可见） |
| `comms` | array | 可见小区，发布时写 `[community_id]`，空=全部 |

审核策略：帖子**先审后发**——机审通过落 `pending` 等 review 人工复核（P9 复核出口已接线：通过置 `online`、驳回留 `reject_reason`）；命中违禁落 `rejected` 留档。⚠️ V2-plan.2 D6：动态的柚币结算已从「复核通过 +1 奖励」反转为**发布时 `publish_feed` −1 消耗**（post/feed.js create 链路 spend），复核通道不再发放任何柚币（COIN_RULES 无 feed 复核奖励键，两侧 `rewarded:false`）。评论**机审拦截直发**（命中即拦不落库，与 IM 消息同级）。P9 鉴权 needStaff：admin 全量，host 仅本小区（空 `comms` 的平台级动态只归 admin）。

**索引**：`status + create_time(desc)`（公开列表）；`user_id + status`（邻居主页「TA 的动态」）。

> ⚠️ 无事务并发取舍：`liked_by` / `comments` 的「读-改-整写」存在并发覆盖风险，与 `coin.exchange` 三步非原子同属一期已知取舍。

### 2.7 `follows` —— 关注关系

前缀 `FLW_`（`lib.genId('FLW')`）。写入点：`user/follow.js` toggleFollow（**toggle 语义**：已有记录则删除，返回 `{ following }`；不能关注自己 `PARAM_INVALID`）。`_openid` 归属关注人（follower），删除按 `(follower_id, following_id)` 二元组定位。

| 字段 | 类型 | 说明 |
|---|---|---|
| `follower_id` / `follower_nickName` | string | 关注人 |
| `following_id` / `following_nickName` | string | 被关注人 |
| `create_time` | number | 关注时间 |

**索引**：`follower_id`（取消关注定位）；`following_id + create_time(desc)`（粉丝列表扩展用）。

### 2.8 `news` —— 社区资讯

前缀 `NEWS_`。写入点：`news/news.js` submit（用户投稿，**机审直发**：通过写 `status=published` 立即公开曝光并当场经 `lib.grant` → `coin.grant` 发 `near_info` +5，`ref_id='news_'+资讯id` 幂等、数值读 `coin_rules`；命中写 `rejected` 落档并返回 `RISK_BLOCKED(3001)`）+ create（管理端，不跑机审）。读取点：`list`（P3：`status=published` + `cat` 精确过滤 + `comms[]` 隔离，`create_time desc` 分页）、`detail`（浏览数 `_.inc`；非 `published` 一律按 `NOT_FOUND` 处理）、`listMine`（P7：本人全部状态投稿，OPENID 反查 `user_id` 过滤，`create_time desc` 分页，行带 `status_text`）、`review/newsAudit.js` listPendingAudit / audit（P8：待核实队列 `status=pending` 升序 + 核实结论；**机审直发后队列常态为空，只对存量/后台录入行生效**；audit 通过同样按 `ref_id` 查重，submit 已发过则 `rewarded:false`）。客户端消费方：home-news-sec、`subpackage_me/pages/news`、`pages/news-detail`、`pages/publish-nearby`、`subpackage_me/pages/my-nearby`（listMine）、`subpackage_me/pages/audit`（nearby 队列）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `cat` | string | 分类：商家 / 街道 / 物业 / 政府 / 停车场 / 公厕 / 加油站（NEWS_CATS；P8 投稿经 `NEARBY_TO_CAT` 映射生成：公共卫生间→公厕、学校/医疗/其他→街道） |
| `info_type` | string | P8 投稿类型（NEARBY_TYPES 7 类：商家/停车场/公共卫生间/加油站/学校/医疗/其他）；仅 `cat` 的旧链路投稿无此字段 |
| `title` | string | 标题 ≤60 |
| `summary` | string | 摘要 ≤120（卡片行展示；投稿缺省取正文前 60 字） |
| `content` | string | 正文 ≤5000 |
| `source` | string | 来源标注（「街道发布」/「邻居提供」等） |
| `cover` | string | 封面图（可空；P8 投稿取 `images` 首图） |
| `hours` / `fee` / `tel` | string | P8 投稿独立字段：营业/开放时间 ≤30、价格/费用 ≤30、联系电话 ≤20（可空；旧链路投稿无此字段，P8 起 tel 不再拼进 content） |
| `images` | array | P8 现场照片 ≤6 张（NEARBY_IMAGES_MAX） |
| `address` / `longitude` / `latitude` | string/number | 位置（news-detail 一键导航，可空） |
| `user_id` / `nickName` | string | 投稿人快照 |
| `status` | string | `draft` 草稿 / `pending` 待人工复核（存量值，机审直发后 submit 不再产生）/ `published` 已发布 / `rejected` 已驳回（公开列表只出 published） |
| `audit_status` / `reject_reason` | string | 审核留痕（仅投稿链路使用） |
| `comms` | array | 可见小区，空=全部 |
| `view_count` | number | 浏览数 |

**索引**：`status + create_time(desc)`（公开列表 + 管理端全量）；`cat + status + create_time`（分类筛选）。

### 2.9 `banners` —— 轮播位

前缀 `BNR_`。写入点：`banner/banner.js` create/update（管理端，needAdmin + audit；无 UGC 不做机审）。读取点：`list`（P3：`pos` 必填 ∈ `BANNER_POS` + `status=online` + `comms[]` 隔离，`sort` 升序）。客户端消费方：`components/home-banner`（home 首页轮播）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `pos` | string | 投放位：`home` / `swap` / `dazi`（BANNER_POS） |
| `title` | string | 主标题 ≤30（必） |
| `sub` | string | 副标题 ≤60 |
| `type` | string | 跳转类型：`none` 仅展示 / `page` 跳页面 / `video` 视频（BANNER_TYPES） |
| `url` | string | type=page 的页面路径 ≤200 |
| `video` | string | type=video 的视频地址 ≤200 |
| `sort` | number | 排序值，小的在前 |
| `status` | string | `online` / `offline` |
| `comms` | array | 投放小区，空=全部（内存过滤，与 post 列表同策略） |

**索引**：`pos + status + sort`。

### 2.10 `stats` —— 全量埋点

自动 `_id`。写入点：`track/track.js` report（不设鉴权不做频控，事件名白名单卡住）。V2-plan.2 D5 起埋点分流三张表：`stats`（report）/ `user_actions`（act，§2.17）/ `trade_events`（trade，§2.18），三类均不设鉴权、白名单卡名。读取点：`track/index.js` list（明细分页）/ daily（按天 PV/UV 聚合）/ overview（P9 看板聚合：4 KPI + 14 天四折线，needStaff——admin 全量 / host 本小区，openid 去重均在函数内做）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `openid` | string | 上报者（app_launch 在登录前发生，允许空串） |
| `event` | string | 事件名，TRACK_EVENTS 白名单 19 个（app_launch / register_done / home_seg / banner_click / feed_view / news_view / userhome_view / page_view / swap_view / want_view / want_apply / publish_submit / neighbor_tab / dazi_view / msg_send / verify_submit / report / invite_view（V2-plan.2）/ invite_share（V2-plan.2）） |
| `page` | string | 页面路径自由文本 ≤64 |
| `comm` | string | 小区 id，可空 ≤32 |
| `extra` | object | 附加数据（序列化 ≤1KB） |
| `ts` | number | 客户端本地时间戳原样留存；**服务端时序以 create_time 为准** |

**索引**：`event + create_time`（按天统计 UV，openid 去重在函数内做）；`create_time`。

### 2.11 `dazi_posts` —— 找搭子图文帖

前缀 `DAZI_`。写入点：`dazi/dazi.js` create（**机审直发**：通过 → `online` 立即上线；命中 → `rejected` 落档并返回 `RISK_BLOCKED`）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `user_id` / `nickName` / `avatar` | string | 发起人 |
| `title` | string | 标题 ≤30 |
| `cat` | string | 分类：运动健身 / 遛娃亲子 / 饭搭子 / 学习备考 / 拼车出行 / 宠物 / 其他（DAZI_CATS 7 项，精确匹配；P5 扩「拼车出行 / 其他」两项对齐原型 daziCats） |
| `description` | string | 正文 ≤500 |
| `images` | array | 图片 ≤9 |
| `top` | number | 置顶 0/1（后台维护；列表 top 优先） |
| `official` | number | 官方标记 0/1（物业/居委发布） |
| `status` | string | `pending` 待人工复核（存量值，机审直发后 create 不再产生）/ `online` 已上线 / `rejected` 已驳回（列表只出 online） |
| `audit_status` / `reject_reason` | string | 审核留痕 |
| `comms` | array | 可见小区（发帖人小区，空=全部） |
| `view_count` / `comment_count` | number | 计数 |

**索引**：`status + create_time(desc)`；`cat + status`。置顶排序在内存（top desc, create_time desc）。

### 2.12 `dazi_comments` —— 找搭子评论

前缀 `DCMT_`。写入点：`dazi/dazi.js` comment（机审拦截直发：命中即拦不落库，通过即展示——与 IM 消息同级，不入人工复核队列，刻意取舍）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `post_id` | string | 所属帖（删帖连带删评论） |
| `user_id` / `nickName` / `avatar` | string | 评论人 |
| `content` | string | ≤200 |
| `status` | string | `online`（一期恒 online；若评论纳入人工复核，改默认值即可） |

**索引**：`post_id + create_time(asc)`（评论列表时间正序，对话感）。

### 2.13 `coin_rules` —— 柚币规则覆盖行（V2-plan.2 D6 规则引擎）

前缀 `CR_`（`lib.genId('CR')`）。写入点：`coin/rules.js` saveRule（`coin.saveRule`，needAdmin + 审计；仅允许修内置 15 键之内的行，未知键 PARAM_INVALID）。**集合惰性加载：不预灌种子，集合为空 = 全走内置默认**（`core/config.js` COIN_RULES 缺失回退），后台落了哪条哪条才生效——与旧「configs 数值键」方案相比免部署期种子步骤，也不会两处漂移。**不写 `_openid`**。读取点：`coin.rules`（公开读全量规则，coin-log 页「获得/消耗规则」说明 + admin-web「柚币配置」panel）、`loadRule`（grant/spend 内核单条读取，读取失败静默回退默认——配置台坏不停记账）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `key` | string | 规则键（唯一，业务键；15 键见下） |
| `name` | string | 规则名（saveRule 强制回填内置 `def.name`，流水 `reason` 取它） |
| `group` | string | 后台分组：`system` / `task` / `publish` / `exchange` |
| `type` | string | `earn` 发放 / `cost` 消耗 |
| `delta` | number | 数值（正数发放 / 负数消耗；0 = 按实际定价——`exchange_gift` 取 gifts.coin） |
| `dailyLimit` | number | 每日次数上限（0 = 不限；grant 按 openid+rule+东八区自然日查 `coin_logs` 计数） |
| `once` | boolean | 一次性规则（如 verify）：发放过即永不再发 |
| `enabled` | boolean | `false` = 二期/预留规则（dazi_join / dazi_host / publish_dazi / merchant_coupon），grant 静默拒、spend 抛错拦 |
| `remark` | string | 说明 ≤120（后台可编辑） |

内置 15 键（COIN_RULES，唯一事实源 `core/config.js`，后台「柚币配置」panel 即 `需求文档/index1.html` 的 M.coinRules）：`daily_login` +2（dailyLimit=1）/ `active7` +20 / `share` +3（dailyLimit=1）/ `invite_success` +30 / `respond_success` +15 / `dazi_join` +10（disabled）/ `dazi_host` +10（disabled）/ `near_info` +5 / `verify` +20（once）/ `publish_feed` −1 / `publish_swap` −5 / `publish_want` −2 / `publish_dazi` −3（disabled）/ `exchange_gift`（按礼品定价）/ `merchant_coupon`（disabled，接口预留）。

**索引**：`key` 唯一。

### 2.14 `invites` —— 邀请码（渠道码 + 用户专属码）

前缀 `IV_`。写入点：`invite/invite.js` gen（管理端渠道码，needAdmin + 审计）/ myCode（用户专属码，首次调用懒建一人一码）；update（渠道码改名/停用，用户码不可改）/ resolve（打开量 `open_count` 原子 +1）间接更新；bind（`reg_count` 原子 +1）间接更新。mock 侧 `adapters/mock/invite.js` 同名同义。**不写 `_openid`（管理端渠道码）；用户码写归属人 openid**。

| 字段 | 类型 | 说明 |
|---|---|---|
| `type` | string | `channel` 渠道码（运营投放）/ `user` 用户专属码（一人一码懒建） |
| `name` | string | 名称 ≤20（渠道名 / 「<昵称> 的专属码」） |
| `code` | string | 8 位邀请码（字符集去 0/O/1/I/L 易混淆字符；全表查重后落库，二维码/分享路径共用该键） |
| `owner_user_id` | string | 归属人（渠道码为空串 = 无自然人归属，注册转化只计数不发币；用户码为本人，bind 时发 `invite_success`） |
| `open_count` | number | 打开量（每次命中 resolve 都 +1，投放效果按次计——老用户重复扫码也计一次触达） |
| `reg_count` | number | 注册转化量（bind 时 +1） |
| `enabled` | boolean | 停用标记（resolve 对停用码返回 `attributed:false, reason:disabled`，不挡用户进入） |

**索引**：`code` 唯一（resolve 按码查档 + 生成查重）；`type + owner_user_id`（myCode 懒建查重，可后补）。

### 2.15 `shares` —— 分享行为行（每次分享一条）

前缀 `SH_`。写入点：`invite/invite.js` shareCreate（分享前建行，返回 `share_id` 拼进分享路径）；shareView（好友打开 `view_count` +1）/ resolve（打开归因 `view_count` +1）/ bind（`reg_count` +1）间接更新。mock 侧同形。**分享次数 = 行数口径**（原型「分享次数」列）；同一 share_id 被多个好友打开累计 view_count。

| 字段 | 类型 | 说明 |
|---|---|---|
| `page` | string | 被分享页面路径 ≤64（stats 聚合分组键） |
| `title` | string | 分享标题快照 ≤TITLE_MAX |
| `sharer_user_id` | string | 分享人（shareView 时经它反查 sharer 发 `share` +3——仅 owner≠opener 时发，自己回看计 view 不发币） |
| `view_count` | number | 查看量（shareView / resolve 各 +1） |
| `reg_count` | number | 注册转化量（bind 时 +1，分享者同时收 `invite_success`） |

**索引**：`page + create_time(desc)`（分享转化 panel 按页聚合，可函数内分桶）；`sharer_user_id + create_time(desc)`（可后补）。

### 2.16 `referrals` —— 邀请归因（一人一行，先到先得）

前缀 `RF_`。写入点：`invite/invite.js` resolve（新用户首开归因预落，`reg=0`）/ bind（注册完成后 `reg` 0→1 + `reg_time`）。**幂等归因：`to_openid` 唯一——一人只归因一次，后扫其他码不覆盖**；bind 无归因行或已转化均静默返回，绝不在注册链路上抛错。

| 字段 | 类型 | 说明 |
|---|---|---|
| `to_openid` | string | 被邀请人 openid（唯一归因键） |
| `via_type` | string | `invite` 邀请码 / `share` 分享 |
| `via_id` | string | 来源行 id（invites.id / shares.id；bind 按它反查归属人发 `invite_success` +30，`ref_id='invite_<被邀请人openid>'` 同人只发一次） |
| `reg` | number | 注册转化 0/1（bind 置 1） |
| `reg_time` | number | 注册转化时间（毫秒） |

**索引**：`to_openid` 唯一（幂等归因查重）。

### 2.17 `user_actions` —— 用户行为埋点（V2-plan.2 D5 分流，「用户活跃」panel 数据源）

自动 `_id`。写入点：`track/track.js` act（不设鉴权不做频控，行为名白名单卡住；openid 未登录容许空串）。读取点：`admin/dashboard.js` active（活跃行为分布聚合）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `openid` | string | 行为人（未登录埋点允许空串，与 report 同原则） |
| `action` | string | 行为名，USER_ACTION_NAMES 白名单 13 种（publish_swap / publish_want / publish_feed / publish_near / publish_dazi / like / collect / comment / follow / chat / share / verify / deal_order；事实源 `需求文档/index1.html` 活跃行为分布 actionDist） |
| `targetType` | string | 行为对象类型 ≤64（自由文本截断） |
| `targetId` | string | 行为对象 id ≤64 |
| `ts` | number | 客户端本地时间戳原样留存；服务端时序以 `create_time` 为准 |

**索引**：`action + create_time`（按天行为分布）；`create_time`。

### 2.18 `trade_events` —— 交易漏斗埋点（V2-plan.2 D5 分流，「交易数据」panel 数据源）

自动 `_id`。写入点：`track/track.js` trade（不设鉴权不做频控；`bizId` 必填——漏斗按 bizId 去重聚合成交率，没有业务主键的漏斗行没有分析价值）。读取点：`admin/dashboard.js` funnel（漏斗聚合）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `openid` | string | 行为人（可空串） |
| `biz` | string | 交易业务域，BIZ_KINDS 白名单：`swap` 置换 / `dazi` 找搭子 |
| `bizId` | string | 业务对象 id ≤64（置换帖/搭子帖 id，漏斗去重键） |
| `event` | string | 漏斗步骤，TRADE_STEPS 白名单：`create` 发起 / `join` 参与 / `quit` 退出 / `success` 成功 / `fail` 失败 |
| `ts` | number | 客户端本地时间戳原样留存；服务端时序以 `create_time` 为准 |

**索引**：`biz + event + create_time`（漏斗各层计数）；`biz + bizId`（按对象去重聚合，可后补）。

### 2.19 `sms_codes` —— 短信验证码（登录改造新增，login 云函数专用）

自动 `_id`。集合键 `CLOUD.coll.smsCodes`。写入点：`login/sms.js` sendCode（`user.sendSmsCode`）；读取点：`login/sms.js` verifyCode（`user.loginByPhone` 校验前**先验码再碰 users**，验证不过不产生任何档案写入）；清理点：sendCode 内 `purge()` 逐条删同号 24h 前的旧行（不无限膨胀）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `phone` | string | 11 位手机号原文，`lib.isPhone` 校验后落库 |
| `phone_mask` | string | `lib.maskPhone` 脱敏快照（`138****7900`），排查与后台展示用，避免直接读原文 |
| `code` | string | 6 位验证码。**明文落库**——一码一次，核对通过即置 `used=1` |
| `scene` | string | 场景，缺省 `login`。为后续「换绑手机 / 找回密码」等场景预留分流位 |
| `used` | number | 0 未用 / 1 已核销。verifyCode 只取 `used=0` 中 `send_time` 最新一条 |
| `send_time` | number | 下发时刻。同号 60s 重发间隔与每日 10 次上限都按此字段判定 |
| `expire_at` | number | `send_time + TTL_MS(5min)`。超期核销抛 `STATE_INVALID`「验证码已过期」 |
| `use_time` | number | 核销时刻（`lib.patch` 时补，未用过的行无此字段） |
| `ip` | string | 下发方客户端 IP（`ctx.ip`，可空串），风控追溯用 |
| `mock` | number | 1 = 未配齐腾讯云凭证走了降级发送（写固定码 `SMS_MOCK_CODE`，默认 `123456`）。⚠️ 线上出现 `mock=1` 说明凭证没配好，短信实际没发出去 |

⚠️ **集合权限必须设为「所有用户不可读写」**（仅云函数可访问）。本集合存明文验证码，若按默认的「仅创建者可读写」，`lib.add` 显式写入的 `_openid` 会让用户从小程序端直读到自己刚收到的码，等于把风控绕过口子开给了客户端。

**索引**：`phone + send_time(desc)`（重发间隔 / 日限 / 取最新未用码三处查询共用）；`expire_at`（可选 TTL 索引，配了就不用依赖 `purge()`）。

## 3. 索引汇总（云开发控制台手工创建）

| 集合 | 组合索引（按序） | 用途 |
|---|---|---|
| users | phone（唯一） | 手机号唯一 + 登录查档 |
| users | _openid（唯一） | ctx.loadUser 认人 |
| users | verify_status, verify_submit_time(desc) | 实名待审队列（user.listVerify，P7） |
| users | role | 主理人列表（admin.host.list，P9；行数极少可后补） |
| idles / wants | status, community_id, create_time(desc) | 首页列表候选集 |
| idles / wants | user_id, create_time(desc) | 我的帖子 |
| idles / wants | audit_status, create_time | 管理端待审队列 |
| applies | post_id, status | 防重复申请 + 按帖列表 |
| applies | from_user_id, create_time(desc) | 我发出的申请 |
| applies | to_user_id, create_time(desc) | 我收到的申请 |
| swap_records | apply_id | 一申请一记录防重 |
| swap_records | from_user_id, create_time(desc) | 我卖出的 |
| swap_records | to_user_id, create_time(desc) | 我换入的 |
| evaluates | to_user_id, status | 信用均分（只认 pass） |
| evaluates | record_id | 评价防重 |
| reports | reporter_id, create_time(desc) | 我的举报 |
| reports | status, create_time(desc) | 管理端工单 |
| user_controls | user_id, status | 生效管控判定 |
| user_controls | status, end_time | 全量惰性过期扫描 |
| configs | config_key（唯一） | 配置读取 |
| collects | user_id, post_type, post_id | 收藏防重 |
| collects | user_id, create_time(desc) | 我的收藏 |
| messages | session_id, create_time | 会话消息流 + 未读数 |
| convs | members | 消息中心按成员合并会话状态行（P6） |
| operation_logs | create_time(desc) | 审计流 |
| operation_logs | operator_id, create_time(desc) | 按人追溯 |
| coin_logs | user_id, create_time(desc) | 我的柚币流水 |
| coin_logs | user_id, rule, ref_id | 业务幂等（V2-plan.2 D6） |
| coin_logs | user_id, rule, create_time | dailyLimit 当日计数 |
| coin_rules | key（唯一） | 规则读取与查重（V2-plan.2 D6） |
| invites | code（唯一） | 归因按码查档 + 生成查重（V2-plan.2） |
| referrals | to_openid（唯一） | 幂等归因查重（V2-plan.2） |
| user_actions | action, create_time | 活跃行为分布（V2-plan.2 D5） |
| trade_events | biz, event, create_time | 交易漏斗各层计数（V2-plan.2 D5） |
| news | status, create_time(desc) | 公开列表 / 管理端 |
| news | cat, status, create_time | 分类筛选 |
| banners | pos, status, sort | 投放位列表 |
| stats | event, create_time | 按天统计 |
| dazi_posts | status, create_time(desc) | 公开列表 |
| dazi_posts | cat, status | 分类筛选 |
| dazi_comments | post_id, create_time(asc) | 帖内评论流 |
| gift_exchanges | user_id, create_time(desc) | 我的订单 |
| gift_exchanges | status, create_time(desc) | 管理端订单队列（exchange.listAll，P9；可后补） |
| sms_codes | phone, send_time(desc) | 重发间隔 / 每日上限 / 取最新未用码（登录改造） |
| sms_codes | expire_at | 可选 TTL 索引，过期码自动回收 |

## 4. 强约束回顾（dev-plan-v2 §2.3）

1. **柚币统一记账**：所有变动必须经 `coin` 云函数写 `coin_logs`，任何业务函数禁止直接改 `users.coins`；V2-plan.2 D6 起业务代码只允许引用规则键（经 `_shared/lib.js` grant/spend/touch 转发 `coin.grant` / `coin.spend` / `coin.touch`），**禁止写死 delta**，数值一律读 `coin_rules`（缺失回退内置默认）；记账 action 一律 `assertServerCall` 拒绝小程序端直调
2. **权限服务端强制**：role 判定、小区隔离、内容归属校验全在云函数内执行，前端隐藏不算数
3. **小区隔离**：内容带 `comms[]`，列表查询默认过滤；每人最多绑 3 个小区
4. **机审直发**（原「先审后发」收口）：发布 → 服务端违禁词机审 → **通过即 `status` 直接置上架态**（闲置 `open` / 求物 `valid` / 资讯 `published` / 动态与搭子 `online`）**并立即展示**，命中即 `rejected` 落库留档（不展示）。**不再前置人工复核**，review / admin-web 人工处置能力保留但队列常态为空，只承载存量行与举报工单。⚠️ V2-plan.2 D6 奖励口径：动态为发布时 `publish_feed −1` 消耗（复核不再发币）；实名认证与周边信息投稿改为**机审通过当场发奖**（`verify` / `near_info`），`respond_success` 只在成交发；发放一律经规则引擎按 `ref_id` 幂等，后台人工复核通道对同一 `ref_id` 返回 `rewarded:false` 不重发
5. 列表分页每页 20；图片走云存储 + 压缩图；首页首屏接口 ≤3 个
6. **水军剔除口径**（V2-plan.2 D7）：`users.isFake` 只改统计口径不做功能限制——`coin.rank` 与管理端看板默认剔除，`includeFake=true` 还原全量；封禁仍走 `user_controls`
7. **埋点分流**（V2-plan.2 D5）：`stats`（19 事件白名单）/ `user_actions`（13 行为白名单）/ `trade_events`（biz×step 白名单）三表分流，不设鉴权但白名单卡名，防集合污染
