/**
 * P3 首页四段 + 邻居主页链路断言（dev-plan-v2 §3 P3 / p3-home-plan §六）
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）：
 *   ① banner.list：pos 合法性、online 过滤、comms 隔离、sort 升序；
 *   ② news.list 分类过滤 + news.submit 先审后发（通过落 pending 待人工核实，
 *      核实通过才 published 曝光，后台下架后 detail 一律 NOT_FOUND）；
 *   ③ feed 全链路：未实名经 service guard 拦截（NO_PERMISSION）→ create 机审通过直接
 *      online 上架 → list 立即可见 → 后台下架后不曝光 → detail 浏览数累加 →
 *      like toggle 往返 → comment 计数与违禁拦截 → remove 归属校验；comms 隔离贯穿 list；
 *   ④ gift.list 只出 online；coin.exchange 扣币 / 流水 / 库存三步同序、余额与数量校验；
 *      coin.rank 只计 delta>0、verified 透出、me 档位；coin.log 带 balance；
 *   ⑤ getUserHome 四格统计 + followed 初始态；toggleFollow 往返与自关注拒绝。
 *
 * 运行：node scripts/smoke-p3-home.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-register.js 同款） ---------------- */

const mem = {};
function stub() {
  const f = function () { return stub(); };
  return new Proxy(f, {
    get: function (t, k) {
      if (k === 'then' || typeof k === 'symbol') { return undefined; }
      if (k in t) { return t[k]; }
      return stub();
    },
    apply: function (t, thisArg, args) {
      const opt = args && args[0];
      if (opt && typeof opt === 'object') {
        const res = { errMsg: 'ok', code: 'stub_code', data: null };
        ['success', 'complete'].forEach(function (k) {
          if (typeof opt[k] === 'function') {
            try { opt[k](res); } catch (e) { /* 回调内异常不应中断桩 */ }
          }
        });
      }
      return stub();
    }
  });
}
const wxStub = stub();
wxStub.getStorageSync = function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : ''; };
wxStub.setStorageSync = function (k, v) { mem[k] = v; };
wxStub.removeStorageSync = function (k) { delete mem[k]; };
wxStub.clearStorageSync = function () { Object.keys(mem).forEach(function (k) { delete mem[k]; }); };
wxStub.getSystemInfoSync = function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; };
wxStub.cloud = undefined;
global.wx = wxStub;
global.getApp = function () { return undefined; };
global.getCurrentPages = function () { return []; };

/* ---------------- 断言工具 ---------------- */

let passed = 0;
const failures = [];
function out(s) { fs.writeSync(1, s + '\n'); }
function ok(cond, label) {
  if (cond) { passed += 1; return true; }
  failures.push(label);
  out('  FAIL  ' + label);
  return false;
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { passed += 1; return true; }
  failures.push(label);
  out('  FAIL  ' + label + '\n        期望 ' + e + '\n        实际 ' + a);
  return false;
}
function group(title) { out('\n' + title); }

const ROOT = path.resolve(__dirname, '..');
const auth = require(path.join(ROOT, 'core', 'auth'));
const errcode = require(path.join(ROOT, 'core', 'errcode'));
const db = require(path.join(ROOT, 'adapters', 'mock', 'db'));
const mockAdapters = require(path.join(ROOT, 'adapters', 'mock', 'index'));
const feedService = require(path.join(ROOT, 'services', 'feed.service'));
const sandboxFactory = require('./cloud-sandbox');

const T = db.TABLE;
const C = errcode.CODE;
const U1001_PHONE = '13800138000'; // 种子 U1001 邻居小王（coins=90、已实名、已勾免责、comms=[C001]）

async function loginMock(phone) {
  const res = await mockAdapters.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, 'mock 登录成功 ' + phone);
  /* 适配层不落登录态（persist 是 service 层职责），测试直接持久化用户行 */
  auth.persistUser(res && res.data ? res.data.user : null);
  return res;
}

/* ==================== mock 侧 ==================== */

async function testMockBanner() {
  group('A. mock banner：pos 校验 + online 过滤 + comms 隔离 + sort 升序');

  await loginMock(U1001_PHONE);
  db.insert(T.BANNER, { pos: 'home', title: 'C002 专属', sub: '', type: 'none', url: '', video: '', sort: 9, status: 'online', comms: ['C002'] });
  db.insert(T.BANNER, { pos: 'home', title: '已下线', sub: '', type: 'none', url: '', video: '', sort: 8, status: 'offline', comms: [] });

  let res = await mockAdapters.banner.list({ pos: 'xxx' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'A1 非法 pos 拒绝 PARAM_INVALID');

  res = await mockAdapters.banner.list({ pos: 'home' });
  ok(res && res.ok && res.data.length === 4, 'A2 home 位不带小区：online 全量 4 条（offline 不出）');
  eq(res.data.map(function (b) { return b.sort; }), [1, 2, 3, 9], 'A3 sort 升序');

  res = await mockAdapters.banner.list({ pos: 'home', community_id: 'C001' });
  ok(res && res.ok && res.data.length === 3, 'A4 C001 视角隔离掉 comms=[C002] 的行（3 条）');

  res = await mockAdapters.banner.list({ pos: 'swap' });
  ok(res && res.ok && res.data.length === 1 && res.data[0].id === 'BNR1004', 'A5 swap 位只出 BNR1004');
}

async function testMockNews() {
  group('B. mock news：分类过滤 + 投稿机审分流（published 直发 / rejected 留档）');

  let res = await mockAdapters.news.list({});
  ok(res && res.ok && res.data.total === 14, 'B1 资讯全量 14 条 published');

  res = await mockAdapters.news.list({ cat: '商家' });
  ok(res && res.ok && res.data.total === 2 && res.data.list.every(function (n) { return n.cat === '商家'; }), 'B2 分类过滤只剩商家 2 条');

  auth.persistUser(null);
  res = await mockAdapters.news.submit({ cat: '商家', title: '未登录投稿', content: '正文' });
  ok(res && !res.ok && res.code === C.NOT_LOGIN, 'B3 未登录投稿拒绝 NOT_LOGIN');

  await loginMock(U1001_PHONE);
  res = await mockAdapters.news.submit({ cat: '商家', title: '违规投稿', content: '店里到了一批仿真枪，速来' });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'B4 违禁词投稿拦截 RISK_BLOCKED');
  const rejected = db.findOne(T.NEWS, function (n) { return n.title === '违规投稿'; });
  ok(rejected && rejected.status === 'rejected' && rejected.audit_status === 'machine_reject', 'B5 违禁投稿落 rejected 留档');

  res = await mockAdapters.news.submit({ cat: '商家', title: '冒烟投稿标题', content: '正常内容，冒烟测试' });
  ok(res && res.ok && res.data.status === 'pending' && res.data.audit_status === 'pending'
    && res.data.source === '邻居提供', 'B6 机审通过落 pending 待人工核实 + source 缺省「邻居提供」');
  const publishedId = res.data.id;

  res = await mockAdapters.news.list({});
  ok(res && res.ok && res.data.total === 14 && !res.data.list.some(function (n) { return n.id === publishedId; }),
    'B7 待审核投稿不进公开列表（先审后发，仍为 14 条）');

  res = await mockAdapters.news.detail(publishedId);
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'B8 待审核投稿详情不可读（先审后发）');

  /* 管理员核实通过后才发布；后台下架后不再曝光 */
  res = await mockAdapters.news.audit(publishedId, { pass: true });
  ok(res && res.ok && res.data.status === 'published', 'B8b 管理员核实通过后发布');
  res = await mockAdapters.news.detail(publishedId);
  ok(res && res.ok && res.data.id === publishedId, 'B8c 发布后详情可读');

  /* 搜索页关键词：标题 / 摘要 / 正文命中，未命中返回空 */
  res = await mockAdapters.news.list({ kw: '冒烟投稿' });
  ok(res && res.ok && res.data.total === 1, 'B8d kw 命中资讯标题（搜索页资讯 Tab）');
  res = await mockAdapters.news.list({ kw: '绝对不存在的关键词' });
  ok(res && res.ok && res.data.total === 0, 'B8e kw 无命中返回空列表');

  db.update(T.NEWS, publishedId, { status: 'offline' });
  res = await mockAdapters.news.detail(publishedId);
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'B9 后台下架后详情一律 NOT_FOUND');
}

async function testMockFeed() {
  group('C. mock feed 全链路：guard → 机审直发 → 互动 → 删除');

  /* C1 未实名：新注册用户经 service 层 guard 拦截 */
  await loginMock('13955667788');
  let res = await feedService.create({ content: '新人第一条', cat: '美食', images: [] });
  ok(res && res.ok === false && res.code === C.NO_PERMISSION, 'C1 未实名（verified=0）发布被 service guard 拦截 NO_PERMISSION(1003)');

  /* C2+ 切回已实名种子用户 */
  await loginMock(U1001_PHONE);
  res = await feedService.create({ content: '冒烟动态：周末花园见', cat: '亲子', images: [] });
  ok(res && res.ok && res.data.status === 'online' && res.data.audit_status === 'pass', 'C2 机审通过直接 online 上架（audit_status=pass）');
  const fid = res.data.id;

  res = await feedService.list({});
  ok(res && res.ok && res.data.total === 9 && res.data.list.some(function (f) { return f.id === fid; }), 'C3 机审通过的新帖直接进公开列表（8 条种子 + 1）');

  /* 搜索页关键词：命中正文，未命中返回空 */
  res = await feedService.list({ kw: '花园' });
  ok(res && res.ok && res.data.list.some(function (f) { return f.id === fid; }), 'C3b kw 命中动态正文（搜索页动态 Tab）');
  res = await feedService.list({ kw: '绝对不存在的关键词' });
  ok(res && res.ok && res.data.total === 0, 'C3c kw 无命中返回空列表');

  /* 后台人工处置能力保留：下架态不再曝光，重新上架后恢复 */
  db.update(T.FEED, fid, { status: 'offline' });
  res = await feedService.list({});
  ok(res && res.ok && res.data.total === 8, 'C4 后台下架后公开列表回到 8 条');
  db.update(T.FEED, fid, { status: 'online' });

  res = await mockAdapters.feed.detail(fid);
  ok(res && res.ok && res.data.view_count === 1 && res.data.liked === false, 'C5 详情浏览数 +1 且 liked=false');
  res = await mockAdapters.feed.detail(fid);
  eq(res.data.view_count, 2, 'C6 再次详情浏览数累加 2');

  res = await mockAdapters.feed.like(fid);
  ok(res && res.ok && res.data.liked === true && res.data.like_count === 1, 'C7 首次点赞 liked=true like_count=1');
  res = await mockAdapters.feed.like(fid);
  ok(res && res.ok && res.data.liked === false && res.data.like_count === 0, 'C8 二次点赞 toggle 取消 liked=false like_count=0');

  res = await mockAdapters.feed.comment(fid, '冒烟测试评论');
  ok(res && res.ok && res.data.content === '冒烟测试评论', 'C9 评论返回落库内容');
  res = await mockAdapters.feed.detail(fid);
  ok(res && res.ok && res.data.comment_count === 1 && res.data.comments.length === 1, 'C10 评论计数 1 且 comments 内嵌 1 条');

  res = await mockAdapters.feed.comment(fid, '评论区卖仿真枪的注意了');
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'C11 违禁评论拦截 RISK_BLOCKED');
  res = await mockAdapters.feed.detail(fid);
  eq(res.data.comment_count, 1, 'C12 违禁评论未落库计数仍 1');

  res = await mockAdapters.feed.remove('F1002'); // U2004 的帖
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C13 他人删帖拒绝 NO_PERMISSION');

  res = await mockAdapters.feed.remove(fid);
  ok(res && res.ok, 'C14 本人删帖成功');
  res = await mockAdapters.feed.detail(fid);
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'C15 删除后详情 NOT_FOUND');
}

async function testMockGiftCoin() {
  group('D. mock gift/coin：online 过滤 + 兑换三步同序 + rank 只计正流水');

  /* 种子 v1.8.0 柚币流水重塑（U1001=90）后，本组需要确定性起点：
     余额 20 + 窗口内正流水 +20（与 cloud I 组 seedCloudGiftRows 同构），
     否则「余额不足拒绝 / 兑换扣减 / 负流水不计 rank」三条断言无从谈起 */
  db.update(T.USER, 'U1001', { coins: 20 });
  db.save(T.COIN_LOG, db.all(T.COIN_LOG).filter(function (c) { return String(c.user_id) !== 'U1001'; }));
  const _now = Date.now();
  const _hour = 3600 * 1000;
  db.insert(T.COIN_LOG, { user_id: 'U1001', delta: 10, reason: '完成置换', type: 'reward', rule: 'respond_success', ref_id: 'R-T1', balance_after: 10, create_time: _now - 3 * _hour, update_time: _now - 3 * _hour });
  db.insert(T.COIN_LOG, { user_id: 'U1001', delta: 10, reason: '完成置换', type: 'reward', rule: 'respond_success', ref_id: 'R-T2', balance_after: 20, create_time: _now - 2 * _hour, update_time: _now - 2 * _hour });

  db.insert(T.GIFT, { name: '下架样品', coin: 99, stock: 1, sort: 9, status: 'offline', desc: '', cover: '' });
  let res = await mockAdapters.gift.list();
  ok(res && res.ok && res.data.length === 4 && res.data[0].id === 'GIFT1001', 'D1 gift.list 只出 4 条 online 且 sort 升序');

  res = await mockAdapters.coin.exchange({ gift_id: 'GIFT1001', quantity: 2 }); // 15×2=30 > 20
  ok(res && !res.ok && res.code === C.PARAM_INVALID && /还差 10/.test(res.msg || ''), 'D2 余额不足拒绝并提示还差 10 柚币');

  res = await mockAdapters.coin.exchange({ gift_id: 'GIFT1001', quantity: 11 });
  ok(res && !res.ok && res.code === C.PARAM_INVALID && /最多/.test(res.msg || ''), 'D3 单次超 10 件拒绝');

  res = await mockAdapters.coin.exchange({ gift_id: 'GIFT1001', quantity: 1 });
  ok(res && res.ok && res.data.balance === 5 && res.data.order.coin === 15 && res.data.order.quantity === 1, 'D4 兑换成功 balance=5 order 快照正确');
  eq(db.find(T.GIFT, 'GIFT1001').stock, 39, 'D5 库存原子减 40→39');

  res = await mockAdapters.coin.log({ page: 1 });
  ok(res && res.ok && res.data.balance === 5 && res.data.list[0].delta === -15 && !!res.data.list[0].time_text, 'D6 流水最新一条 delta=-15 且带 balance 与 time_text');

  res = await mockAdapters.coin.exchange({ gift_id: 'GIFT1001', quantity: 1 }); // 余额 5 < 15
  ok(res && !res.ok && res.code === C.PARAM_INVALID && /柚币不足/.test(res.msg || ''), 'D7 兑换后余额不足再兑拒绝');

  res = await mockAdapters.coin.rank({ range: 'month' });
  ok(res && res.ok && res.data.me.user_id === 'U1001' && res.data.me.coins === 20 && res.data.me.rank === 1, 'D8 rank.me U1001 窗口内正流水 20 居首（兑换负流水不计）');
  eq(res.data.list[0].verified, 1, 'D9 榜首透出 verified=1（缺省视为已实名）');
  ok(res.data.list.length <= 20, 'D10 榜单不超过 top 20');
}

async function testMockUserHome() {
  group('E. mock getUserHome/toggleFollow：四格统计 + 关注往返');

  let res = await mockAdapters.user.getUserHome('U2004');
  ok(res && res.ok && res.data.followed === true && res.data.coins === 0, 'E1 U2004 主页：种子关注态 followed=true');
  eq(res.data.stats, { coins: 0, feed: 2, swap: 0, dazi: 1 }, 'E2 四格统计（2 条动态，无成交；dazi=1 为 P5 种子帖 DZ1007 遛狗小队）');
  ok(Array.isArray(res.data.tags), 'E3 趣味标签为数组');

  res = await mockAdapters.user.toggleFollow('U2004');
  ok(res && res.ok && res.data.following === false, 'E4 toggle 取消关注');
  res = await mockAdapters.user.toggleFollow('U2004');
  ok(res && res.ok && res.data.following === true, 'E5 再 toggle 恢复关注（种子关系复原）');

  res = await mockAdapters.user.toggleFollow('U1001');
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'E6 关注自己拒绝 PARAM_INVALID');

  res = await mockAdapters.user.getUserHome('U2002');
  ok(res && res.ok && res.data.stats.swap === 1 && res.data.stats.feed === 2 && res.data.coins === 0, 'E7 U2002 四格：成交 1 笔 + 动态 2 条 + 柚币 0（D6 新口径：成交只奖响应方，种子无流水）');
}

/* ==================== cloud 侧（沙箱直调云函数） ==================== */

const OA = 'oP3A'; // U1001
const OB = 'oP3B'; // U2002
const OC = 'oP3C'; // U2004
const T0 = 1700000000000;

function seedCloudBase(sb) {
  sb.seed('users', [
    { _id: 'U1001', user_id: 'U1001', nickName: '邻居小王', avatar: '', phone: '13800138000', phone_mask: '138****8000', community_id: 'C001', comms: ['C001'], coins: 20, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OA, create_time: T0, update_time: T0 },
    { _id: 'U2002', user_id: 'U2002', nickName: '甜甜妈妈', avatar: '', phone: '13700137002', phone_mask: '137****7002', community_id: 'C001', comms: ['C001'], coins: 10, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OB, create_time: T0, update_time: T0 },
    { _id: 'U2004', user_id: 'U2004', nickName: '阳台种菜', avatar: '', phone: '13500135004', phone_mask: '135****5004', community_id: 'C001', comms: ['C001'], coins: 0, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OC, create_time: T0, update_time: T0 }
  ]);
  sb.seed('configs', [
    { _id: 'CF1', config_key: 'module_switch', config_value: '1', remark: '', create_time: T0, update_time: T0 }
  ]);
}

function seedCloudBannerRows(sb) {
  sb.seed('banners', [
    { _id: 'B1', pos: 'home', title: '全站一', sub: '', type: 'none', url: '', video: '', sort: 2, status: 'online', comms: [], create_time: T0, update_time: T0 },
    { _id: 'B2', pos: 'home', title: '本小区', sub: '', type: 'none', url: '', video: '', sort: 1, status: 'online', comms: ['C001'], create_time: T0 + 1, update_time: T0 + 1 },
    { _id: 'B4', pos: 'home', title: '别的小区', sub: '', type: 'none', url: '', video: '', sort: 3, status: 'online', comms: ['C002'], create_time: T0 + 3, update_time: T0 + 3 },
    { _id: 'B5', pos: 'swap', title: '置换位', sub: '', type: 'none', url: '', video: '', sort: 1, status: 'online', comms: [], create_time: T0 + 4, update_time: T0 + 4 }
  ]);
}

function seedCloudNewsRows(sb) {
  sb.seed('news', [
    { _id: 'N1', cat: '商家', title: '超市会员日', summary: '摘', content: '正文一', source: '街道发布', cover: '', address: '', user_id: 'U9001', nickName: '物业管理员', status: 'published', audit_status: 'pass', reject_reason: '', comms: [], view_count: 0, create_time: T0, update_time: T0 },
    { _id: 'N2', cat: '商家', title: '别小区药店', summary: '摘', content: '正文二', source: '邻居提供', cover: '', address: '', user_id: 'U1001', nickName: '邻居小王', status: 'published', audit_status: 'pass', reject_reason: '', comms: ['C002'], view_count: 0, create_time: T0 + 1, update_time: T0 + 1 }
  ]);
}

function seedCloudFeedRows(sb) {
  sb.seed('feeds', [
    { _id: 'F1001', user_id: 'U2004', nickName: '阳台种菜', avatar: '', role: 'user', verified: 1, content: '小番茄熟了', images: [], cat: '美食', like_count: 0, liked_by: [], comments: [], comment_count: 0, view_count: 0, status: 'online', audit_status: 'pass', reject_reason: '', comms: ['C001'], create_time: T0, update_time: T0 },
    { _id: 'F1002', user_id: 'U2004', nickName: '阳台种菜', avatar: '', role: 'user', verified: 1, content: '南瓜藤共享', images: [], cat: '美食', like_count: 1, liked_by: ['U1001'], comments: [], comment_count: 0, view_count: 3, status: 'online', audit_status: 'pass', reject_reason: '', comms: ['C001'], create_time: T0 + 1, update_time: T0 + 1 }
  ]);
}

function seedCloudGiftRows(sb) {
  const now = Date.now();
  const HOUR = 3600 * 1000;
  sb.seed('gifts', [
    { _id: 'GIFT1001', name: '环保帆布袋', coin: 15, stock: 40, sort: 1, status: 'online', desc: '加厚帆布', cover: '', create_time: T0, update_time: T0 },
    { _id: 'GOFF', name: '下架样品', coin: 99, stock: 1, sort: 9, status: 'offline', desc: '', cover: '', create_time: T0, update_time: T0 }
  ]);
  /* rank 按 Date.now() 回溯窗口统计，流水必须落在窗口内（mock 侧种子同理用相对时间） */
  sb.seed('coin_logs', [
    { _id: 'CL1', user_id: 'U1001', delta: 10, reason: '完成置换', type: 'reward', ref_id: 'R1001', balance_after: 10, create_time: now - 3 * HOUR, update_time: now - 3 * HOUR },
    { _id: 'CL2', user_id: 'U1001', delta: 10, reason: '完成置换', type: 'reward', ref_id: 'R1002', balance_after: 20, create_time: now - 2 * HOUR, update_time: now - 2 * HOUR },
    { _id: 'CL3', user_id: 'U2002', delta: 10, reason: '完成置换', type: 'reward', ref_id: 'R1001', balance_after: 10, create_time: now - 1 * HOUR, update_time: now - 1 * HOUR }
  ]);
}

function seedCloudFollowRows(sb) {
  sb.seed('follows', [
    { _id: 'FLW1001', follower_id: 'U1001', follower_nickName: '邻居小王', following_id: 'U2004', following_nickName: '阳台种菜', _openid: OA, create_time: T0, update_time: T0 }
  ]);
}

async function testCloudBanner(sb) {
  group('F. cloud banner：与 mock 同形（pos 校验 + comms 隔离 + sort 升序）');
  const bannerFn = sb.load('banner');
  sb.reset();
  seedCloudBannerRows(sb);

  let res = await bannerFn({ action: 'banner.list', query: { pos: 'home' } });
  ok(res && res.ok, 'F1 cloud banner.list 公开读成功');
  eq(res.data.map(function (b) { return b.id; }), ['B2', 'B1', 'B4'], 'F2 不带小区全量 online 且 sort 升序');

  res = await bannerFn({ action: 'banner.list', query: { pos: 'home', community_id: 'C001' } });
  eq(res.data.map(function (b) { return b.id; }), ['B2', 'B1'], 'F3 C001 视角隔离 comms=[C002] 行');

  res = await bannerFn({ action: 'banner.list', query: { pos: 'xxx' } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'F4 非法 pos 拒绝 PARAM_INVALID');
}

async function testCloudNews(sb) {
  group('G. cloud news：机审分流（published 直发 / rejected 留档）+ detail 浏览数');
  const newsFn = sb.load('news');
  sb.reset();
  seedCloudBase(sb);
  seedCloudNewsRows(sb);
  sb.as(OA);

  let res = await newsFn({ action: 'news.list', query: { community_id: 'C001' } });
  ok(res && res.ok && res.data.total === 2,
    'G1 C001 视角不再按小区隔离（N1 + N2 均可见）');

  res = await newsFn({ action: 'news.submit', payload: { cat: '商家', title: '违规投稿', content: '新到仿真枪一批' } });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'G2 违禁投稿拦截 RISK_BLOCKED');
  const rejected = sb.dump('news').filter(function (n) { return n.title === '违规投稿'; })[0];
  ok(rejected && rejected.status === 'rejected' && rejected.audit_status === 'machine_reject', 'G3 违禁投稿 rejected 留档');

  res = await newsFn({ action: 'news.submit', payload: { cat: '商家', title: '冒烟投稿', content: '正常内容' } });
  ok(res && res.ok && res.data.status === 'pending' && res.data.audit_status === 'pending', 'G4 机审通过落 pending（先审后发）');
  const publishedId = res.data.id;

  res = await newsFn({ action: 'news.list', query: {} });
  ok(res && res.ok && res.data.total === 2 && !res.data.list.some(function (n) { return n.id === publishedId; }),
    'G5 待审核投稿不进公开列表（先审后发，N1 + N2 两条）');
  ok(!res.data.list.some(function (n) { return n.title === '违规投稿'; }), 'G5b 违禁投稿 rejected 留档不曝光');

  res = await newsFn({ action: 'news.detail', id: publishedId });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'G6 待审核投稿详情 NOT_FOUND');

  /* 管理员发布后才可读；后台下架后不再曝光 */
  sb.patchRow('news', publishedId, { status: 'published' });
  res = await newsFn({ action: 'news.detail', id: publishedId });
  ok(res && res.ok && res.data.id === publishedId, 'G6b 管理员发布后详情可读');

  res = await newsFn({ action: 'news.list', query: { kw: '冒烟' } });
  ok(res && res.ok && res.data.total === 1, 'G6d kw 命中资讯（搜索页资讯 Tab，与 mock B8d 对称）');
  res = await newsFn({ action: 'news.list', query: { kw: '绝对不存在的关键词' } });
  ok(res && res.ok && res.data.total === 0, 'G6e kw 无命中返回空列表');

  sb.patchRow('news', publishedId, { status: 'offline' });
  res = await newsFn({ action: 'news.detail', id: publishedId });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'G6c 后台下架后详情 NOT_FOUND');
  sb.patchRow('news', publishedId, { status: 'published' });

  res = await newsFn({ action: 'news.detail', id: 'N1' });
  eq(res.data.view_count, 1, 'G7 详情浏览数 +1');
}

async function testCloudFeed(sb) {
  group('H. cloud feed 全链路：机审直发 → 互动 → 归属删除 + comms 隔离');
  const postFn = sb.load('post');
  sb.reset();
  seedCloudBase(sb);
  seedCloudFeedRows(sb);
  sb.as(OA);

  let res = await postFn({ action: 'feed.create', data: { content: '云侧冒烟动态', cat: '亲子', images: [] } });
  ok(res && res.ok && res.data.status === 'online' && res.data.audit_status === 'pass', 'H1 机审通过直接 online 上架（id 归一为 id）');
  const fid = res.data.id;

  res = await postFn({ action: 'feed.list', query: {} });
  ok(res && res.ok && res.data.total === 3 && res.data.list.some(function (f) { return f.id === fid; }), 'H2 机审通过的新帖直接进列表（2 条种子 + 1）');

  /* 后台人工处置能力保留：下架态不再曝光 */
  sb.patchRow('feeds', fid, { status: 'offline' });
  res = await postFn({ action: 'feed.list', query: {} });
  ok(res && res.ok && res.data.total === 2, 'H3 后台下架后列表回到 2 条');
  sb.patchRow('feeds', fid, { status: 'online', audit_status: 'pass' });

  res = await postFn({ action: 'feed.detail', id: fid });
  ok(res && res.ok && res.data.view_count === 1 && res.data.liked === false && res.data.liked_by === undefined, 'H4 详情浏览数 1、liked=false 且 liked_by 不出参');

  res = await postFn({ action: 'feed.like', id: fid });
  ok(res && res.ok && res.data.liked === true && res.data.like_count === 1, 'H5 点赞 liked=true');
  res = await postFn({ action: 'feed.like', id: fid });
  ok(res && res.ok && res.data.liked === false && res.data.like_count === 0, 'H6 toggle 取消 liked=false');

  res = await postFn({ action: 'feed.comment', id: fid, content: '云侧冒烟评论' });
  ok(res && res.ok && res.data.content === '云侧冒烟评论', 'H7 评论成功');
  res = await postFn({ action: 'feed.comment', id: fid, content: '仿真枪别再评论了' });
  ok(res && !res.ok && res.code === C.RISK_BLOCKED, 'H8 违禁评论拦截不落库');

  res = await postFn({ action: 'feed.remove', id: 'F1001' }); // U2004 的帖
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'H9 他人删帖 NO_PERMISSION');

  res = await postFn({ action: 'feed.remove', id: fid });
  ok(res && res.ok, 'H10 本人删帖成功');
  res = await postFn({ action: 'feed.detail', id: fid });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'H11 删除后详情 NOT_FOUND');

  /* H12 起：小区新鲜事改 3km 半径曝光（不再按小区隔离，community_id 只用于反查圆心）。
     种子补两个小区坐标 + 一条近帖（约 1km，跨小区发布）与一条远帖（约 6km）。 */
  sb.seed('communities', [
    { _id: 'C001', name: '阳光花园', lng: 120, lat: 30, create_time: T0, update_time: T0 },
    { _id: 'C002', name: '远山小区', lng: 120.1, lat: 30.1, create_time: T0, update_time: T0 }
  ]);
  const nearRow = { _id: 'F_NEAR', user_id: 'U2002', nickName: '甜甜妈妈', avatar: '', content: '三公里内的邻居动态', images: [], cat: '美食', like_count: 0, liked_by: [], comments: [], comment_count: 0, view_count: 0, status: 'online', audit_status: 'pass', reject_reason: '', comms: ['C002'], longitude: 120, latitude: 30.009, create_time: T0 + 2, update_time: T0 + 2 };
  const farRow = { _id: 'F_FAR', user_id: 'U2002', nickName: '甜甜妈妈', avatar: '', content: '三公里外的邻居动态', images: [], cat: '美食', like_count: 0, liked_by: [], comments: [], comment_count: 0, view_count: 0, status: 'online', audit_status: 'pass', reject_reason: '', comms: ['C002'], longitude: 120, latitude: 30.054, create_time: T0 + 3, update_time: T0 + 3 };
  sb.seed('feeds', [nearRow, farRow]);

  res = await postFn({ action: 'feed.list', query: { community_id: 'C001' } });
  ok(res && res.ok && res.data.list.some(function (f) { return f.id === 'F_NEAR'; }) &&
    !res.data.list.some(function (f) { return f.id === 'F_FAR'; }),
    'H12 3km 半径：C001 视角可见跨小区近帖 F_NEAR、不可见远帖 F_FAR');
  ok(res && res.ok && res.data.list.some(function (f) { return f.id === 'F1002'; }),
    'H13 无坐标存量动态放行（老帖不受 3km 限制）');
  eq(res && res.data && res.data.total, 3, 'H14 C001 视角 3 条：F1001 + F1002 + F_NEAR');

  /* 显式传 lng/lat 优先于 community_id：以远帖自身坐标为圆心应只剩远帖（+ 无坐标老帖） */
  res = await postFn({ action: 'feed.list', query: { lng: 120, lat: 30.054 } });
  ok(res && res.ok && res.data.list.some(function (f) { return f.id === 'F_FAR'; }) &&
    !res.data.list.some(function (f) { return f.id === 'F_NEAR'; }),
    'H15 显式坐标优先：以远帖为圆心可见 F_FAR、不可见 F_NEAR');

  /* 昵称回填：users 改昵称后，历史帖子（快照未落库）读出来同步展示新昵称 */
  sb.patchRow('users', 'U2004', { nickName: '阳台种菜改名' });
  res = await postFn({ action: 'feed.list', query: {} });
  const renamed = res && res.ok ? res.data.list.filter(function (f) { return f.id === 'F1002'; })[0] : null;
  ok(renamed && renamed.nickName === '阳台种菜改名', 'H16 昵称回填：列表展示 users 最新昵称');
  res = await postFn({ action: 'feed.detail', id: 'F1002' });
  ok(res && res.ok && res.data.nickName === '阳台种菜改名', 'H17 昵称回填：详情展示 users 最新昵称');
}

async function testCloudGiftCoin(sb) {
  group('I. cloud gift/coin：兑换三步同序 + rank verified + log balance');
  const coinFn = sb.load('coin');
  sb.reset();
  seedCloudBase(sb);
  seedCloudGiftRows(sb);
  sb.as(OA);

  let res = await coinFn({ action: 'gift.list' });
  ok(res && res.ok && res.data.length === 1 && res.data[0].id === 'GIFT1001', 'I1 gift.list 只出 online');

  res = await coinFn({ action: 'coin.exchange', payload: { gift_id: 'GIFT1001', quantity: 2 } });
  ok(res && !res.ok && res.code === C.PARAM_INVALID && /还差 10/.test(res.msg || ''), 'I2 余额不足拒绝（20 < 30，还差 10）');

  res = await coinFn({ action: 'coin.exchange', payload: { gift_id: 'NO_SUCH', quantity: 1 } });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'I3 礼品不存在 NOT_FOUND');

  res = await coinFn({ action: 'coin.exchange', payload: { gift_id: 'GIFT1001', quantity: 1 } });
  ok(res && res.ok && res.data.balance === 5 && res.data.order.coin === 15, 'I4 兑换成功 balance=5');
  eq(sb.one('gifts', 'GIFT1001').stock, 39, 'I5 库存 40→39');
  const flow = sb.dump('coin_logs').filter(function (c) { return c.rule === 'exchange_gift'; })[0];
  ok(flow && flow.delta === -15 && flow.balance_after === 5 && flow.type === 'cost', 'I6 兑换流水 delta=-15 落库（规则引擎 exchange_gift，type=cost）');

  res = await coinFn({ action: 'coin.rank', query: { range: 'month' } });
  ok(res && res.ok && res.data.me.user_id === 'U1001' && res.data.me.coins === 20 && res.data.me.rank === 1, 'I7 rank.me 居首（兑换负流水不计）');
  eq(res.data.list[0].verified, 1, 'I8 榜首 verified=1');

  res = await coinFn({ action: 'coin.log', query: { page: 1 } });
  ok(res && res.ok && res.data.balance === 5 && res.data.list[0].delta === -15, 'I9 log 最新一条 delta=-15 带 balance=5');
}

async function testCloudFollow(sb) {
  group('J. cloud getUserHome/toggleFollow：四格 + 关注往返');
  const userFn = sb.load('user');
  sb.reset();
  seedCloudBase(sb);
  seedCloudFeedRows(sb);
  seedCloudFollowRows(sb);
  sb.as(OA);

  let res = await userFn({ action: 'user.getUserHome', userId: 'U2004' });
  ok(res && res.ok && res.data.followed === true && res.data.user.nickName === '阳台种菜', 'J1 U2004 主页 followed=true');
  eq(res.data.stats, { coins: 0, feed: 2, swap: 0, dazi: 0 }, 'J2 四格统计（feed=2，无成交无搭子）');
  ok(Array.isArray(res.data.tags), 'J3 趣味标签数组');

  res = await userFn({ action: 'user.toggleFollow', userId: 'U2004' });
  ok(res && res.ok && res.data.following === false, 'J4 toggle 取消关注');
  res = await userFn({ action: 'user.toggleFollow', userId: 'U2004' });
  ok(res && res.ok && res.data.following === true, 'J5 再 toggle 恢复关注');

  res = await userFn({ action: 'user.toggleFollow', userId: 'U1001' });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'J6 关注自己拒绝');

  res = await userFn({ action: 'user.getUserHome', userId: 'NO_SUCH' });
  ok(res && !res.ok && res.code === C.NOT_FOUND, 'J7 邻居不存在 NOT_FOUND');
}

/* ==================== main ==================== */

(async function main() {
  out('P3 首页四段 + 邻居主页链路断言（mock / cloud 双侧）');

  await mockAdapters.init(); // 空存储时灌入种子
  await testMockBanner();
  await testMockNews();
  await testMockFeed();
  await testMockGiftCoin();
  await testMockUserHome();

  const sb = sandboxFactory.create();
  await testCloudBanner(sb);
  await testCloudNews(sb);
  await testCloudFeed(sb);
  await testCloudGiftCoin(sb);
  await testCloudFollow(sb);

  out('\n────────────────────────────────');
  if (failures.length) {
    out('通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
    process.exit(1);
  }
  out('通过 ' + passed + ' 项，失败 0 项');
  out('全部通过');
})().catch(function (e) {
  out('脚本异常：' + (e && e.stack || e));
  process.exit(1);
});
