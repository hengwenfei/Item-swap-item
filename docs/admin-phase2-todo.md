# 管理后台二期待开发清单

> 范围：`admin-web/index.html`（运营管理后台单页）+ `cloudfunctions/admin`、`cloudfunctions/invite`、`cloudfunctions/review` 等后台相关云函数。
>
> 结论：需求文档原型中的 **12 个 panel 已全部落地并接通云函数**；本清单只列「后台尚无入口 / 能力缺失 / 交互不完整」的部分，供第二阶段排期。
>
> 编写日期：2026-10-31

---

## 一、已完成基线（不在二期范围）

| 分组 | panel | 对接接口 |
|---|---|---|
| 增长 | 数据看板 | `admin.dash` |
| 增长 | 邀请码管理（列表/生成/改名/启停/转化） | `invite.list / gen / update` |
| 增长 | 分享转化 | `invite.stats` |
| 增长 | 用户活跃 | `admin.active` |
| 增长 | 交易数据 | `admin.funnel` |
| 运营 | 柚币配置（15 条规则、四组） | `admin.coinRules / saveCoinRule` |
| 运营 | 积分商城（实物 / 商家权益）+ 发货 / 券码核销 + 新兑换提醒 | `admin.shopList / shopSave / shopToggle`、`coin.gift.*`、`coin.exchange.listAll / ship / redeem / alerts` |
| 运营 | 内容审核（闲置/求物/动态/周边四队列 + 紧急下架/删除） | `review.*.listPendingAudit / audit`、`admin.contentOffline / contentRemove` |
| 运营 | Banner 配置 | `banner.listAll / create / update / remove` |
| 运营 | 资讯管理 | `news.listAll / create / update / remove` |
| 系统 | 权限矩阵（静态展示）+ 主理人任命/卸任 | `admin.host.list / appoint / dismiss` |
| 系统 | 水军号管理 | `admin.fakeList / fakeMark` |

登录与鉴权：CloudBase 自定义登录 + ticket（`scripts/make-admin-ticket.js`），`role ∈ {admin, host}`，host 为受限视图（`HOST_PANELS`）。

---

## 二、P0：后端接口已就绪，只差后台页面

> 这三项云函数代码已经存在且经过自测，二期只需补 panel + 调用，改动集中在 `admin-web/index.html`。

### P0-1 ⚙️ 系统参数配置面板

- [ ] 新增导航 `⚙️ 系统配置`（仅 admin 可见、host 不可访问）
- [ ] 新增 panel `p-config`，数据源 `config.listRaw`（管理员读，含 `remark` / 更新时间）
- [ ] 按组展示与编辑：
  - 运行与开关：`run_mode` / `api_mode` / `push_mode` / `poll_interval` / `mock_auto_reply` / `module_switch`
  - 发布与地理：`max_daily_publish` / `max_radius` / `gray_community_ids`
  - 文案：`text_home_safety` / `text_publish_disclaimer` / `text_chat_safety` / `text_location_tip` / `text_confirm_deal` / `text_forbidden` / `text_verify_tip` / `text_exchange_ship`
- [ ] 保存：单条 `config.set`，批量 `config.setMany`（建议「整组保存」走 setMany）
- [ ] 恢复默认：`config.resetDefault`，必须二次确认
- [ ] 页面提示：`config.get` 对空串是**原样返回**（不回退 def），编辑空值时要说明

**验收**：改完数值 / 开关后，小程序重新进入即生效；每次写操作在 `operation_logs` 留痕。

**涉及**：[admin/config.js](../cloudfunctions/admin/config.js)、[admin-web/index.html](../admin-web/index.html)

---

### P0-2 👤 用户管理与管控面板

- [ ] 新增导航 `👤 用户管理`（仅 admin）
- [ ] 用户检索：`user.listUsers`，query `{ keyword, page, pageSize }`
  - 列表列：昵称、`user_id`、手机号（脱敏）、小区、角色、实名状态、柚币、注册时间
- [ ] 管控操作：`user.control`，payload `{ user_id, type, days?, reason?, report_id? }`
  - `type`：`limit_publish`（限制发布）/ `ban`（模块封禁）
- [ ] 解除管控：`user.releaseControl`，payload `{ control_id }`
- [ ] 管控记录：`user.listControls`，入参 `{ userId }`（空 = 全量，倒序）
- [ ] 注意：`operator_id` 由服务端从 OPENID 反查，前端传了也会被忽略

**验收**：限制发布 / 封禁后小程序发布链路被拦截；解封后恢复；操作审计可追溯。

**涉及**：[admin/control.js](../cloudfunctions/admin/control.js)

---

### P0-3 📜 操作审计日志

- [ ] 云函数新增读取 action `admin.logList`（建议新建 `cloudfunctions/admin/auditLog.js`，挂到 `admin/index.js`）
  - 入参 `query { operator_id?, action?, target_id?, page?, pageSize? }`
  - 按 `create_time` 倒序，返回 `{ list, total }`
  - 鉴权 `needAdmin`
- [ ] 前端新增 panel `p-log`：筛选条（操作人 / action / 目标 ID / 时间）+ 表格 + 分页
- [ ] 展示字段：`operator_id`、`operator_role`、`action`、`target_id`、`detail`、`ip`、`create_time`
- [ ] 说明：后台所有写操作已经通过 `lib.audit()` 写入 `operation_logs`，目前**只写不读**，没有这项就只能去云开发控制台翻集合

**验收**：邀请码、柚币规则、商城、内容下架/删除、水军标记、主理人任命等操作均可在页面查到。

**涉及**：[lib.js `audit()`](../cloudfunctions/_shared/lib.js)、`cloudfunctions/admin/*`

---

## 三、P1：能力补全 / 交互补齐

### P1-1 🛡️ 内容处置补全

- [ ] 审核队列为 `feed` / `news` 增加「删除」按钮（复用已存在的 `admin.contentRemove`，`target_type=feeds/news`；当前队列里只给 goods/want 提供删除）
- [ ] 紧急处置下拉增加「搭子」：
  - 扩展 [admin/content.js](../cloudfunctions/admin/content.js) 的 `TARGETS`，补 `dazi`（下架语义：`online → offline/rejected`，需先确认搭子集合状态词表）
- [ ] 置顶 / 取消置顶入口：复用小程序管理页同款接口，在 Web 队列或紧急处置区提供
- [ ] 统一交互：队列内驳回必填原因（已实现），删除走二次确认（已实现）

**验收**：四类内容 + 搭子均可在后台完成 `通过 / 驳回 / 置顶 / 下架 / 删除`，且留有审计记录。

---

### P1-2 📋 审核入口统一到 Web 后台

小程序 [audit 页](../subpackage_me/pages/audit/audit.js) 已实现以下队列，Web 后台没有入口。建议在后台「内容审核」panel 增加页签，直接复用同一批 action：

- [ ] 实名认证：`user.listVerify` / `user.auditVerify`（证件号原文仅该队列下发，页面必须脱敏渲染）
- [ ] 举报工单：`report.list` / `report.getById` / `report.handle`（六档处置，含 `valid` 核实有效只奖励报错人）
- [ ] 周边信息投稿：`news.listPendingAudit` / `news.audit`
- [ ] 邻居互评：`evaluate.listPendingAudit` / `evaluate.audit`

**验收**：后台与小程序两端处置同一批数据，状态一致；host 仅能处理本小区。

---

### P1-3 🧩 权限矩阵可配置（需产品确认）

- 现状：页面标题写「可配置」，实际是静态表格；角色与权限硬编码在服务端 `needAdmin()` / `needStaff()` 校验里
- [ ] 若确认要做：新增 `permission_matrix` 配置（`configs` JSON 或独立集合），服务端校验改为读配置
- [ ] 风险提示：权限是安全边界，配置化会扩大误配面；建议先只做 **角色→小区范围** 的可配置，权限点仍由代码控制
- [ ] 若不做的收口：把页面标题改成「权限说明（只读）」，避免误导

---

### P1-4 📄 列表分页

- 现状：所有列表固定 `pageSize 100 / 200` 拉全量，无分页器，数据超量会静默截断
- [ ] 邀请码 / 订单 / 资讯 / 审核队列 / 水军列表统一加分页（`page` / `pageSize` + 上一页/下一页/总数）
- [ ] 审核队列四路并行拉取改为「主队列分页 + 混合排序」或「按类型切换页签」

**验收**：数据量超过单页上限时仍可翻页查看，不再丢数据。

---

## 四、P2：功能扩展（原标注「二期」）

### P2-1 🔗 邀请码二维码 / 小程序码海报

- 现状：原型有「二维码」按钮，后台只有「生成 / 改名 / 启停」；`invite` 云函数无小程序码能力
- [ ] 新增云函数 action：`invite.qrcode`（`wxacode.getUnlimited`，`scene` 传邀请码，`page` 指向首页）
- [ ] 生成后将图片写入云存储并返回 fileID（后台展示 + 下载）
- [ ] 前端邀请码行增加「二维码」按钮与预览弹窗
- [ ] 注意：`getUnlimited` 有数量上限，`scene` 长度受限，需截断/编码策略

### P2-2 🖼️ 图片素材录入

- 现状：资讯后台录入只有文本字段，`news.cover` / `news.images` 无法设置；`gifts.cover` 也无法设置
- [ ] Web 端接入 CloudBase 存储上传（`uploadFile`），表单增加「封面图 / 现场照片（≤6）」字段
- [ ] 礼品编辑增加「封面图」
- [ ] 保存 fileID；读取时由云函数出口统一转临时链接（已实现，见 `_shared/lib.js#resolveFileIds`）
- 备注：Banner 集合本身没有图片字段，原型也是纯文本，不在本期范围

### P2-3 📤 数据导出

- [ ] 看板 / 邀请码 / 订单 / 水军 / 审计日志支持导出 CSV
- [ ] 数据量小（当前全量 ≤200 行）可前端生成 Blob；超过阈值再考虑云函数流式导出

### P2-4 🔄 找搭子交易漏斗启用

- 现状：页面标注「二期启用 · 当前仅记录埋点」，`trade_events` 已按 `biz=dazi` 记录
- [ ] 搭子业务链路（成团确认）上线后，`admin.funnel` 的 `dazi` 汇总自动可用，无需改接口
- [ ] 补充「成团奖励 +10」的结算与漏斗口径校验

### P2-5 🚫 敏感词 / 风控词库后台可配（待定）

- 现状：`_shared/risk.js` 的词库由 `mock-data/words.js` 编译生成，后台只能改 `text_forbidden` 提示文案
- [ ] 若要支持运营自行增删词：新增 `im_block_rules` 集合 + risk 读取逻辑改造 + 后台维护页
- [ ] 风险：词库改错会直接影响内容发布与私聊拦截，建议先做只读词库查看

---

## 五、交付与运维项（非页面功能，但缺了后台用不起来）

- [ ] 将 `admin-web` 部署到云开发静态网站托管，并绑定访问域名
- [ ] 云开发控制台开启「自定义登录」，配置 `docs/tcb_custom_login_key(cloud1-d9gkbz6qaccc54044).json` 对应私钥
- [ ] 用 `node scripts/make-admin-ticket.js` 生成 ticket 登录；建议补「ticket 过期自动跳转登录」提示
- [ ] 首个管理员通过 `admin.seed` 初始化（服务端专用 action，不在客户端路由）
- [ ] 补齐缺失文档 `docs/admin-api-contract.md`（dev-plan-v2 计划内产出，仓库中仍缺）
- [ ] 云函数改动后必须重新部署 `admin / invite / review / banner / news / coin` 等函数

---

## 六、已知不入二期范围

- 管理后台框架化（Vue/React），一期单页起步，二期如无重构需求继续单文件维护
- 后台账号体系（用户名密码 / 多管理员角色细分），当前靠自定义登录 ticket
