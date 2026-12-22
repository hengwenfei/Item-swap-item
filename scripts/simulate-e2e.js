/**
 * V92 双账号联调模拟 —— 在 Node 里模拟「买家 / 卖家交替登录」的真实调用时序
 *
 * 与 smoke-v92.js（直调适配层/云函数）的区别：本脚本走**前端 services 门面**，
 * 覆盖登录守卫、留言风控、通知订阅、埋点、跳转参数组装——即「界面点按钮后
 * 实际发出的调用序列」。数据源为 mock（apiMode 自动回落），UI 层由 WXML 绑定
 * 自检兜底（见文件尾部 checkBindings）。
 *
 * 场景（对齐原型 开发需求1119/index.html）：
 *   主链路：张三发布 → 李四拍下 → 张三交付 → 李四收货（finished）→ 跳评价参数
 *   婉拒线：李四拍下 → 张三婉拒 → 帖子释放 → 李四可再拍
 *   取消线：李四拍下 → 李四取消 → 帖子释放
 *
 * 运行：node scripts/simulate-e2e.js
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 smoke-p4.js 同款） ---------------- */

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
wxStub.redirectTo = function () {};
wxStub.navigateTo = function () {};
wxStub.showToast = function () {};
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

const services = require('../services/index');
const db = require('../adapters/mock/db');
const T = db.TABLE;
const GOODS_STATUS = require('../core/config').GOODS_STATUS;

/** 模拟「换账号登录」（同一部手机先后登录两个微信）。loginByPhone 的 data 即用户对象 */
async function loginAs(phone, label) {
  const res = await services.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, label + ' 登录成功（' + phone + '）');
  return res && res.data ? res.data : null;
}

/** 造一个卖家名下的闲置帖（数据准备走捷径，交易动作全走 services） */
function mkPost(sellerId, title) {
  return db.insert(T.GOODS, {
    user_id: sellerId, nickName: '张三', title: title, type: 'sale',
    category: '数码电子', status: 'open', pause_flag: 0, apply_count: 0,
    price: 99, images: []
  }, 'G');
}

/**
 * 模拟「已完成实名认证的老用户」。
 * guard() 只拦显式 verified===0 的新注册号；置 verified=1 等价于 P7 实名审核已通过
 * （实名流本身不在本轮交易改造范围， smoke 只聚焦交易链路）。
 */
function markVerified(phone) {
  db.all(T.USER).forEach(function (u) {
    if (u.phone === phone) {
      u.verified = 1;
      db.save(T.USER, db.all(T.USER));
    }
  });
}

async function testE2E() {
  group('联调. 双账号交替登录（张三=卖家 13800138000 / 李四=买家 13900139001）');

  /* A. 双账号先注册/登录，再补实名标记（guard 拦的是 verified=0 的新注册号） */
  const zhang = await loginAs('13800138000', 'E1 张三');
  ok(!!(zhang && zhang.user_id), 'E2 张三登录态可取（services.user.current）');
  await loginAs('13900139001', 'E1a 李四首登注册');
  markVerified('13800138000');
  markVerified('13900139001');
  /* guard 读取的是本地登录态档案，改库后需重新登录刷新 verified */
  await loginAs('13800138000', 'E2a 张三实名态刷新');
  await loginAs('13900139001', 'E2b 李四实名态刷新');
  const G1 = mkPost(zhang.user_id, '联调-平衡车');
  const G2 = mkPost(zhang.user_id, '联调-kindle');

  /* B. 李四登录拍下 */
  await loginAs('13900139001', 'E3 李四');
  let res = await services.apply.create({ post_type: 'goods', post_id: G1.id, message: '我想买平衡车' });
  ok(res && res.ok, 'E4 李四拍下成功（services.apply.create）');
  ok((res.msg || '').indexOf('拍下') > -1, 'E5 成功文案含「拍下」：' + (res.msg || ''));
  const applyId = res.data.id;
  /* E5a 拍下站内信：卖家会话收到「拍下了你的…」系统消息（消息界面默认亮未读） */
  const mockChat = require('../adapters/mock/chat');
  const sysMsgs = db.filter(T.MESSAGE, function (m) {
    return m.session_id === mockChat.sessionOf(applyId) && (m.content || '').indexOf('拍下了你的') > -1;
  });
  ok(sysMsgs.length > 0, 'E5a 拍下站内信已落库（卖家消息界面默认有未读）');
  res = await services.apply.mine({ page: 1, pageSize: 10 });
  ok(res.data.list.some(function (a) { return a.id === applyId; }), 'E6 李四「我发出的」有这张已拍下单');
  res = await services.goods.detail(G1.id);
  eq(res.data.status, GOODS_STATUS.NEGOTIATING, 'E7 张三的帖子已锁定（其他邻居看「已被拍下」）');
  res = await services.apply.create({ post_type: 'goods', post_id: G1.id, message: '再拍一次' });
  ok(res && !res.ok && res.code === 40900 || (res && !res.ok), 'E8 李四重复拍被拦（' + (res && res.msg) + '）');

  /* E7a 拍下后其他用户点开同一商品：详情按钮置灰（status=negotiating）且后端拦截，
     只有卖家婉拒（E25/E26）或买家取消（E29/E30）释放后才恢复可拍 */
  await loginAs('13700137000', 'E7a 路人丙注册');
  markVerified('13700137000');
  await loginAs('13700137000', 'E7a 路人丙实名刷新');
  res = await services.apply.create({ post_type: 'goods', post_id: G1.id, message: '路人也想拍' });
  ok(res && !res.ok && (res.msg || '').indexOf('其他邻居拍下') > -1, 'E7b 路人拍下被拦「已被其他邻居拍下」（对应详情按钮置灰不可点）');

  /* C. 张三交付 */
  await loginAs('13800138000', 'E9 张三');
  res = await services.apply.received({ page: 1, pageSize: 10 });
  ok(res.data.list.some(function (a) { return a.id === applyId && a.status === 'pending'; }), 'E10 张三「我收到的」有待处理拍下');
  res = await services.apply.countPending();
  eq(Number(res.data), 1, 'E11 待处理角标 = 1');
  res = await services.apply.agree(applyId);
  ok(res && res.ok && (res.msg || '').indexOf('交付') > -1, 'E12 张三交付成功（' + (res.msg || '') + '）');
  res = await services.record.getByApply(applyId);
  ok(res && res.ok && res.data && res.data.status === 'pending', 'E13 交付即生成待收货成交记录');
  const recId = res.data.id;
  ok(res.data.to_confirm === 1 && res.data.from_confirm === 0, 'E14 卖家侧已确认（to_confirm=1）、买家待收货');

  /* D. 李四收货 → 完结 → 跳评价 */
  await loginAs('13900139001', 'E15 李四');
  res = await services.record.mine({ page: 1, pageSize: 10 });
  const row = res.data.list.filter(function (x) { return x.id === recId; })[0];
  ok(!!row, 'E16 李四交易记录有待收货订单');
  ok(row && row.from_confirm === 0 && row.to_confirm === 1,
    'E17 买家待收货（from_confirm=0 / to_confirm=1；页面层据此渲染「收货」可点，卖家灰「待买家收货」）');
  res = await services.evaluate.canEvaluate(recId);
  ok(res && res.ok && res.data && res.data.can === false, 'E18 未完结不可评价（can=false）');
  res = await services.record.confirm({ apply_id: applyId, deal_place: '3栋楼下快递柜' });
  ok(res && res.ok && res.data.finished === true, 'E19 李四收货即完结（finished=true，无需张三再确认）');
  ok((res.msg || '').indexOf('评价') > -1, 'E20 完成语义指向评价页：' + (res.msg || ''));
  ok(!!(res.data.record && res.data.record.id), 'E21 跳转评价页参数 record_id 可取（' + (res.data.record && res.data.record.id) + '）');
  res = await services.evaluate.canEvaluate(res.data.record.id);
  ok(res && res.ok && res.data && res.data.can === true, 'E22 完结后 7 天互评窗口开启（can=true）');

  /* E. 婉拒线：拍下 → 婉拒 → 释放 → 可再拍 */
  await loginAs('13900139001', 'E23 李四');
  res = await services.apply.create({ post_type: 'goods', post_id: G2.id, message: '想要kindle' });
  const apply2 = res.data.id;
  await loginAs('13800138000', 'E24 张三');
  res = await services.apply.reject(apply2, '暂时不出了');
  ok(res && res.ok && (res.msg || '').indexOf('婉拒') > -1, 'E25 张三婉拒成功');
  res = await services.goods.detail(G2.id);
  eq(res.data.status, GOODS_STATUS.OPEN, 'E26 婉拒即回退：帖子释放回 open');
  await loginAs('13900139001', 'E27 李四');
  res = await services.apply.create({ post_type: 'goods', post_id: G2.id, message: '李四再来' });
  ok(res && res.ok, 'E28 释放后李四可再次拍下');

  /* F. 取消线：拍下 → 取消 → 释放 */
  const apply3 = res.data.id;
  res = await services.apply.cancel(apply3);
  ok(res && res.ok && (res.msg || '').indexOf('取消') > -1, 'E29 李四取消拍下');
  res = await services.goods.detail(G2.id);
  eq(res.data.status, GOODS_STATUS.OPEN, 'E30 取消后帖子释放回 open');

  /* G. 收尾：张三待处理角标清零 */
  await loginAs('13800138000', 'E31 张三');
  res = await services.apply.countPending();
  eq(Number(res.data), 0, 'E32 全流程走完，待处理角标清零');
}

/* ---------------- UI 事件绑定自检（防「页面点了没反应 / 白屏」） ---------------- */

function checkBindings() {
  group('UI. wxml 事件绑定 ↔ 页面方法 静态自检');
  const ROOT = path.resolve(__dirname, '..');
  const pages = [
    'subpackage_me/pages/orders/orders',
    'subpackage_me/pages/apply-manage/apply-manage',
    'subpackage_me/pages/my-applies/my-applies',
    'pages/order-confirm/order-confirm',
    'pages/chat/chat',
    'pages/swap-goods-detail/swap-goods-detail',
    'pages/swap-want-detail/swap-want-detail'
  ];
  pages.forEach(function (base) {
    const wxml = fs.readFileSync(path.join(ROOT, base + '.wxml'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, base + '.js'), 'utf8');
    const re = /(?:bind|catch)(?:tap|input|confirm|change)="([A-Za-z0-9_]+)"/g;
    let m;
    const seen = {};
    let count = 0;
    while ((m = re.exec(wxml))) {
      const name = m[1];
      if (seen[name]) { continue; }
      seen[name] = 1;
      count += 1;
      const defined = new RegExp('(\\s' + name + '\\s*:\\s*function|function\\s+' + name + '\\b)').test(js);
      ok(defined, base.split('/').pop() + '.' + name + ' 方法已定义');
    }
    if (count === 0) { ok(false, base + ' 未提取到任何事件绑定（正则或文件异常）'); }
  });
}

/* ==================== main ==================== */

async function main() {
  out('===== V92 双账号联调模拟（services 层 + UI 绑定自检） =====');
  try {
    await testE2E();
    checkBindings();
  } catch (e) {
    out('\n  FAIL  运行时异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n') : e));
    failures.push('运行时异常：' + (e && e.message));
  }
  out('\n===== 结果：' + passed + ' 通过 / ' + failures.length + ' 失败 =====');
  if (failures.length) {
    out('失败清单：');
    failures.forEach(function (f) { out('  - ' + f); });
    process.exitCode = 1;
  }
}

main();
