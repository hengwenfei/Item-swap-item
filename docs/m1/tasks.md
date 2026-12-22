# M1 里程碑 · 任务清单

> 依据 `docs/m1/spec.md`。按顺序执行，每项完成后勾选并做对应验证。

## T1 首页严格对齐
- [x] T1.1 `pages/home/home.wxml`：删除顶栏柚币胶囊；搜索改真实 input（清除按钮、confirm）。
- [x] T1.2 新增 `utils/global-search.js`，抽取 `pages/search/search.js` 的分组搜索逻辑并复用。
- [x] T1.3 `pages/home/home.js`：新增 `homeKw/searchShow/searching/searchGroups/searchTotal`、
      300ms 防抖、结果跳转；删除 `goExchange` 顶栏绑定。
- [x] T1.4 `pages/home/home.wxml`：正文与搜索结果面板互斥显示；结果分组卡片按原型样式。
- [x] T1.5 `pages/home/home.wxss`：顶栏、搜索面板、组标题、结果卡样式（按 1.923 换算）。
- [x] T1.6 `components/home-news-sec/*`：删除「我要提供」；展示全部资讯；底部说明文案。
- [x] T1.7 `components/home-feed-sec/*`：复核双列瀑布流、分类 chips 仅动态段、底部说明。

## T2 邻里帮
- [x] T2.1 `pages/neighbor/neighbor.wxml`：复核标题/小区/banner/吸顶块/搜索行/圆点/共 N 件。
- [x] T2.2 `pages/neighbor/neighbor.js`：删除旧 Tab/分类/排序字段与事件；保留卖/租/送映射。
- [x] T2.3 `mock-data`：补 2 条 rent、2 条 give 种子（含 price_unit/rent_req/pickup_addr）。
- [x] T2.4 校验：卖/租/送切换都有结果；送提示出现；已完成卡片置底灰显。

## T3 消息
- [x] T3.1 `pages/messages/messages.js`：分类过滤掉「找搭子」，仅保留 全部/闲置/互动/通知。
- [x] T3.2 `pages/messages/messages.wxml`：删除找搭子 chip；空态改为居中灰字。
- [x] T3.3 `pages/messages/messages.wxss`：复核吸顶头部、白卡行、8px 行距、未读加粗/角标。
- [x] T3.4 校验：已读/全部已读/置顶/免打扰/删除菜单可用。

## T4 我的
- [x] T4.1 `pages/profile/profile.wxml`：认证卡后新增「个人信息 / 我的小区（N/3）」卡。
- [x] T4.2 交易记录卡：加标题、左图标、右「N 条」；找搭子显示「· 暂未开放」。
- [x] T4.3 支持分组仅保留「关于我们 / 联系客服」；用户协议移入 `settings` 页。
- [x] T4.4 底部新增身份行；`profile.js` 增加 `identityName` 与 `onRoleSwitch`。
- [x] T4.5 `pages/profile/profile.wxss`：新增信息卡图标、交易记录行、身份行样式。
- [x] T4.6 校验：头卡、三宫格、内容分组、调试面板、退出登录均正常。

## T5 详情页
- [x] T5.1 `pages/swap-goods-detail/*`：json 改 custom；新增顶栏（返回/收藏/分享/管理）。
- [x] T5.2 闲置信息行改为 物品类型/品牌/型号/原价/成色；缺失「—」；距离浏览后置。
- [x] T5.3 `pages/swap-want-detail/*`：同步自定义顶栏与信息结构。
- [x] T5.4 `pages/news-detail/*`：复核顶栏顺序与中间省略。
- [x] T5.5 `pages/feed-detail/*`、`pages/chat/*`：复核结构、底栏与操作。
- [x] T5.6 校验：三种交易方式详情价格区/核心说明/申请按钮文案正确。

## T6 我的二级页复核
- [x] T6.1 `orders`：发布/想要筛选、状态操作、空态。
- [x] T6.2 `favorites` / `my-posts` / `evaluate-list` / `coin-log`：列表与空态。
- [x] T6.3 `settings` / `owner-verify` / `agreement`：入口与返回。
- [x] T6.4 `rank` / `manage` / `audit`：管理员与榜单跳转。

## T7 静态检查与验收
- [x] T7.1 改动 JS 全部 `node --check`。
- [x] T7.2 改动 JSON 全部解析通过。
- [x] T7.3 改动 WXML 标签闭合、事件处理器存在。
- [x] T7.4 改动 WXSS 花括号配平。
- [x] T7.5 输出验收结果：逐页对照表 + 未解决项。
