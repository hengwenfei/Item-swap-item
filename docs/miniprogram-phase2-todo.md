# 小程序端二期待开发清单

> 视角：小程序用户端（`pages/`、`subpackage_me/`、`components/`、`services/`、`cloudfunctions/`）。
>
> 基线：dev-plan-v2 的 P0–P10 已全部落地（主包 25 页 + 分包 21 页），包含置换闭环、实时 IM、柚币规则引擎、实名认证、周边信息、邀请体系、埋点与管理台。
>
> 本清单只列「未开发 / 占位实现 / 明确缓做」的部分，供第二阶段排期。
>
> 编写日期：2026-10-31

---

## 一、已完成基线（不在二期范围）

| 模块 | 已完成内容 |
|---|---|
| 注册与小区 | 微信一键登录（getPhoneNumber）、邀请码选填、小区搜索/加入/切换 |
| 首页 | 资讯 / 新鲜事 / 热心邻居榜 / 柚币兑换 四段、Banner 跳转、趣味标签（6 条非组局规则） |
| 邻里帮 | 闲置 + 求物双 Tab、分类筛选、发布、详情、申请、同意/拒绝、确认成交、互评 |
| 找搭子 | 图文帖发布、分类、评论、详情、咨询会话（业务规则按 D5 降级） |
| 消息 | 4 类会话（swap/greet/dazi/sys）、实时 watch + 增量轮询、图片消息、置顶/免打扰/已读、未读角标 |
| 我的 | 资料编辑（昵称/性别/生日/签名）、实名表单与状态、柚币流水、收藏、浏览记录（本地）、申请/发布管理、订单、兑换、设置、邀请、审核台 |

---

## 二、P0：合规与上线必做

### P0-1 内容安全 API 接入

- 现状：仅本地词库 + 格式校验
  - [core/risk.js](../core/risk.js#L88-L96) 的 `checkImages` 只校验张数，`needAsyncAudit` 仅打标记、**无任何消费方**
  - 云函数全项目只调用了 `cloud.openapi.phonenumber.getPhoneNumber`，**没有** `msgSecCheck` / `imgSecCheck` / `mediaCheckAsync`
- 待开发：
  - [ ] 发布 / 评论 / 私聊文本接入 `security.msgSecCheck`（命中即驳回或转人工）
  - [ ] 图片接入 `security.imgSecCheck`（同步）或 `mediaCheckAsync`（异步）+ 回调/轮询改写内容状态
  - [ ] 审核失败/超时的降级策略（驳回文案、人工复核队列）
  - [ ] 与后台「内容审核」队列的状态联动
- 影响链路：发布闲置/求物/动态/搭子/周边、评论、私聊文本与图片

### P0-2 账号注销

- 现状：协议与实名文案已写「可随时申请注销」，但**没有入口也没有接口**
  - [agreement.js](../subpackage_me/pages/agreement/agreement.js#L104-L109)、[verify.wxml](../subpackage_me/pages/verify/verify.wxml#L7)、`config.TEXTS.verifyTip`
  - [settings.wxml](../subpackage_me/pages/settings/settings.wxml#L1-L63) 无注销入口；云函数无注销 action
- 待开发：
  - [ ] `settings` 增加「注销账号」入口 + 强二次确认（输入昵称或勾选协议）
  - [ ] 云函数 action：软删除 / 匿名化用户、下架全部内容、解除关注与收藏、清理实名信息
  - [ ] 注销后登录态处理与不可恢复提示

### P0-3 订阅消息服务端下发

- 现状：[core/subscribe.js](../core/subscribe.js#L60-L99)
  - `notify()` 只写**本地 storage**，换设备/清缓存即丢，不是真正的站内通知
  - `requestSubscribe()` 依赖宿主注入的 `hostSubscribeTemplateIds`，为空时直接视为授权
  - 云函数无 `subscribeMessage.send` 调用
- 待开发：
  - [ ] 小程序后台申请模板（新申请、申请通过/拒绝、成交待确认、举报结果、订单发货）
  - [ ] 云函数在各业务事件后下发订阅消息，并记录 `openid` 与授权状态
  - [ ] 授权管理页（用户可查看/关闭订阅）

---

## 三、P1：明确缓做（dev-plan-v2 §7 已书面约定）

### P1-1 找搭子报名 / 组局完整链路

- 现状：只做图文帖 + 评论（[publish-dazi.wxml](../pages/publish-dazi/publish-dazi.wxml#L8) 已注明二期）
- 待开发：
  - [ ] 发布表单补时间 / 人数上限 / 地点 / 费用
  - [ ] 报名、退出、成团判定、满员提示、进群入口
  - [ ] 交易漏斗 `dazi` 域的 `join / quit / success / fail` 接线（[dazi.service.js](../services/dazi.service.js#L48) 已留注释）
  - [ ] 启用柚币规则 `dazi_join` +10 / `dazi_host` +10 / `publish_dazi` −3（当前 `enabled=false`）
  - [ ] 组局类趣味标签「组团高手 / 局气担当」（[funtags.js](../core/funtags.js#L14) 规则已备）

### P1-2 商家权益兑换 ✅ 已完成（2026-10-31）

- 现状：已落地券码兑换链路，其余二期项不动
  - 礼品新增 `kind='coupon'`（商家名称 `merchant` / 有效天数 `valid_days` / 使用说明 `use_tip`），与实物共用 `gifts`、`gift_exchanges`
  - 下单即时生成 10 位券码 + `valid_until` 快照，状态 `pending`（待使用）→ `used`（后台核销）
  - 小程序端：兑换页 / 礼品详情按类型分支展示与兑换，「我的兑换」独立页（[my-exchanges](../subpackage_me/pages/my-exchanges/my-exchanges.wxml)）展示券码（可复制）、有效期、使用说明
  - 后台：积分商城支持新增/编辑商家权益、订单列表展示类型/券码/有效期、按订单或券码核销、每 20 秒轮询新兑换提醒（红点 + toast + 桌面通知 + 提示音）
  - 扣币复用 `exchange_gift` 规则；`merchant_coupon` 规则保持 `enabled=false` 预留
- 未做（后续）：二维码核销、核销数据统计看板

### P1-3 人脸核验插件

- 现状：实名只做表单 + 人工审核，`face_checked` 固定 0
  - [cloudfunctions/user/verify.js](../cloudfunctions/user/verify.js#L55)
- 待开发：微信人脸核验插件接入（需类目资质）、回调结果落库、失败重试

---

## 四、P2：体验补全（当前是 toast / 占位实现）

| 功能 | 现状证据 | 待开发 |
|---|---|---|
| 首页全局搜索 | [home.js](../pages/home/home.js#L156-L157) toast「即将上线」 | 动态 / 资讯 / 闲置 / 周边聚合搜索页 + 搜索历史 |
| Banner 视频播放 | [home.js](../pages/home/home.js#L176-L177) `type=video` toast | 视频组件 / 跳转视频号或外链 |
| 在线客服 | [service.js](../subpackage_me/pages/service/service.js#L23) toast「即将上线」 | 微信客服（企业微信客服）接入或跳转客服会话 |
| 自定义头像 | [settings.wxml](../subpackage_me/pages/settings/settings.wxml#L6-L9) 固定首字；后端 [profile.js](../cloudfunctions/user/profile.js#L132) 已支持 `avatar` 字段 | 头像上传（`chooseAvatar` + 云存储）、全站头像渲染兜底 |
| 关注列表 / 关注动态流 | `user.toggleFollow` 已实现（[user-home.js](../pages/user-home/user-home.js#L98-L99)），但无「我的关注」页，首页也不按关注过滤 | 关注列表页、关注动态流（可与推荐流切换） |
| 邀请海报 / 小程序码 | [invite.js](../subpackage_me/pages/invite/invite.js#L84-L106) 只有转发路径 | `wxacode.getUnlimited` 生成专属码 + 海报合成 + 保存相册 |
| 朋友圈分享 | 全项目无 `onShareTimeline`（仅好友转发） | 详情页/首页补 `onShareTimeline`（需页面公开可分享配置） |
| 浏览记录云端同步 | [history.service.js](../services/history.service.js#L7) 本地 storage 50 条 | 浏览记录上云、跨设备同步、隐私开关 |
| 手机号验证码登录（当前关闭） | [swap-login.wxml](../pages/swap-login/swap-login.wxml) 整块已注释；[sms.js](../cloudfunctions/login/sms.js#L23-L24) 凭证缺失时降级固定 123456 | 恢复入口、配置腾讯云短信五项凭证、真实下发与限频压测 |

---

## 五、P3：原型空白点（需产品先定义，再开发）

> 来源：dev-plan-v2 §8。这些不是「代码没写」，而是**规则未定义**，直接开发会返工。

- [ ] 报错（举报）奖励是否新增独立柚币规则键（当前复用 `near_info` +5）
- [ ] 评价与「信用」的计算规则（原型只有「🏅信用 · 成交 N 单」展示）
- [ ] 诈骗风控细则 / 封禁 / 黑名单 / 频次限制（当前只有词库命中）
- [ ] 邀请归因窗口（首次绑定 or 末次覆盖、跨设备）
- [ ] 水军 `isFake` 申诉与解除流程
- [ ] `active7` 连续活跃的「活跃」判定口径与断签补救
- [ ] 闲置品类 9 项 vs 10 项的并集取舍；新鲜事 9 项分类业务定义
- [ ] 状态机完整流转条件（谁能驳回 / 撤销 / 下架）

---

## 六、明确不做（一期约定，二期如无新需求继续不做）

- 在线支付 / 担保交易（置换为线下面交，平台不碰钱）
- 付费会员（会员体系只做成长分层）
- 家政板块（`hkDetail` / `publishHK`）
- 管理后台框架化（见 [admin-phase2-todo.md](./admin-phase2-todo.md)）

---

## 七、建议实施顺序

1. **P0**（内容安全 → 注销 → 订阅消息）：上线合规与审核前置，建议与后台「审核入口统一」同批做
2. **P1**（找搭子组局）：需产品补齐报名/成团规则后再排期，涉及柚币规则启用与后台配置
3. **P2**（搜索 / 头像 / 关注流 / 邀请海报）：纯体验增强，可按运营节奏滚动上线
4. **P3**：先出产品结论，再进入开发

## 八、与后台二期的交叉依赖

| 小程序项 | 依赖后台项 |
|---|---|
| 内容安全异步复核 | 后台新增图片复核队列与状态回写 |
| 账号注销 | 后台用户管控（封禁/解封）与审计日志 |
| 订阅消息 | 后台系统配置（模板 ID、开关） |
| 找搭子报名成团 | 后台柚币规则启停、交易漏斗口径 |
| 邀请海报 | 后台邀请码二维码接口（同一套 `wxacode` 能力） |
| 自定义头像 | 云存储权限调整为「所有用户可读，仅创建者可写」 |
