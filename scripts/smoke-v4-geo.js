/**
 * V4 距离阈值 + 按小区业主认证 —— mock 全链路验证
 *
 * 场景：
 *   A. 业主认证按小区隔离：C1 认证 → 切 C2 未认证 → C2 再认证 → 双小区并存；
 *      内容作者角标按「内容所属小区」判定
 *   B. 闲置列表：候选 ≤20 展示全部；>20 只展示当前小区直径 3km（半径 1.5km）内，
 *      不豁免自己发的帖子（切小区后跨区帖子不可见）
 *   C. 新鲜事列表：≤12 展示全部；>12 只展示直径 3km 内
 *
 * 运行：node scripts/smoke-v4-geo.js
 */
const fs = require('fs');
const path = require('path');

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
          if (typeof opt[k] === 'function') { try { opt[k](res); } catch (e) { /* 桩 */ } }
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
wxStub.clearStorageSync = function () { mem.keys = []; };
wxStub.getSystemInfoSync = function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; };
wxStub.cloud = undefined;
global.wx = wxStub;
global.getApp = function () { return undefined; };
global.getCurrentPages = function () { return []; };

let passed = 0;
const failures = [];
function out(s) { fs.writeSync(1, s + '\n'); }
function ok(cond, label) {
  if (cond) { passed += 1; out('  PASS  ' + label); return true; }
  failures.push(label); out('  FAIL  ' + label); return false;
}
function group(title) { out('\n' + title); }

const services = require('../services/index');
const adapters = require('../adapters/mock/index');
const db = require('../adapters/mock/db');
const T = db.TABLE;
const COMM = require('../mock-data/communities');
const config = require('../core/config');

const C1 = COMM.LIST[0];                       // 基准小区（圆心）
const C2 = COMM.LIST[1] || COMM.LIST[0];       // 第二小区
const NEAR = 0.001;                            // ~110m，1.5km 内
const FAR = 0.05;                              // ~5km，1.5km 外

async function loginAs(phone) {
  const res = await services.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, '登录 ' + phone);
  return res && res.data ? res.data : null;
}

/* 在指定小区造闲置帖（insert 捷径，列表判定走 services） */
function mkGoods(userId, title, lng, lat, communityId) {
  return db.insert(T.GOODS, {
    user_id: userId, nickName: '用户', title: title, type: 'sale',
    category: '数码电子', status: 'open', pause_flag: 0, apply_count: 0,
    price: 10, images: [], community_id: communityId || C1.id,
    longitude: lng, latitude: lat
  }, 'G');
}
function mkFeed(userId, text, lng, lat) {
  return db.insert(T.FEED, {
    user_id: userId, nickName: '用户', content: text, cat: '闲聊',
    status: 'online', hidden: 0, comments: [], comms: [C1.id],
    longitude: lng, latitude: lat
  }, 'F');
}

/** 管理员审核走适配层捷径（services 层的 isAdmin 守卫面向真实管理端，mock 无角色种子） */
function auditPass(userId) {
  return adapters.user.auditOwnerVerify({ user_id: userId, pass: true });
}

async function main() {
  group('V4-A. 业主认证按小区隔离');
  const zhang = await loginAs('13800138001');
  const c1 = String(zhang.community_id);
  ok(c1 === String(C1.id), 'A1 张三当前小区 = C1（' + c1 + '）');

  let res = await services.user.submitOwnerVerify({
    bill: 'mock://bill-c1.jpg', doc_types: ['物业费'], community_id: c1, building_room: '1-1-101'
  });
  ok(res && res.ok, 'A2 C1 提交业主认证成功（转人工）');
  res = await auditPass(zhang.id);
  ok(res && res.ok, 'A3 管理员人工通过');
  ok(Number(res.data.owner_verified) === 1, 'A4 审核返回档案 owner_verified=1（C1）');
  ok((res.data.verified_communities || []).indexOf(c1) > -1, 'A5 verified_communities 已含 C1');

  /* 切到 C2（bindComms：C2 重排首位） */
  res = await services.user.bindComms([String(C2.id), c1]);
  ok(res && res.ok, 'A6 切换到 C2');
  ok(Number(res.data.owner_verified) === 0, 'A7 切 C2 后 owner_verified=0（该小区未认证，我的页显示未认证）');
  ok((res.data.verified_communities || []).indexOf(c1) > -1, 'A8 C1 认证记录保留');

  res = await services.user.submitOwnerVerify({
    bill: 'mock://bill-c2.jpg', doc_types: ['物业费'], community_id: String(C2.id), building_room: '2-2-202'
  });
  ok(res && res.ok, 'A9 C2 可重新发起认证（不被其他小区已认证拦截）');
  res = await auditPass(zhang.id);
  ok(res && res.ok && Number(res.data.owner_verified) === 1, 'A10 C2 通过后当前小区已认证');
  ok((res.data.verified_communities || []).length === 2, 'A11 双小区认证并存');
  res = await services.user.bindComms([c1, String(C2.id)]);
  ok(Number(res.data.owner_verified) === 1, 'A12 切回 C1 仍是认证业主');

  /* 内容角标：只认证了 C1 的新用户，在 C2 发帖不应有业主角标 */
  const lisi = await loginAs('13900139002');
  await services.user.submitOwnerVerify({
    bill: 'mock://b.jpg', doc_types: ['物业费'], community_id: c1, building_room: '3-3-303'
  });
  await auditPass(lisi.id);
  const gC2 = mkGoods(lisi.id, '李四在C2的帖', Number(C2.lng) + NEAR, Number(C2.lat) + NEAR, String(C2.id));
  const gC1 = mkGoods(lisi.id, '李四在C1的帖', Number(C1.lng) + NEAR, Number(C1.lat) + NEAR);
  const det2 = await services.goods.detail(gC2.id);
  const det1 = await services.goods.detail(gC1.id);
  ok(det2 && det2.ok && Number(det2.data.owner_verified) === 0, 'A13 C2 帖子无业主角标（作者仅在 C1 认证）');
  ok(det1 && det1.ok && Number(det1.data.owner_verified) === 1, 'A14 C1 帖子有业主角标');

  group('V4-B. 闲置列表：>20 条启用直径 3km 过滤');
  const L1 = Number(C1.lng), B1 = Number(C1.lat);
  /* 20 条近帖（含上面 2 条）→ 未超阈值 */
  for (let i = 0; i < 18; i++) { mkGoods(lisi.id, '近帖' + i, L1 + NEAR, B1 + NEAR); }
  let list = await services.goods.list({ community_id: String(C1.id), page: 1, pageSize: 50 });
  ok(list && list.ok && list.data.total === 20, 'B1 总量 20 条（≤阈值）→ 全部展示');
  ok(list.data.near_only === 0, 'B2 near_only=0（未启用距离过滤）');
  /* 再加 1 近 + 2 远 → 23 条 > 20 → 只剩 1.5km 内 */
  mkGoods(lisi.id, '近帖X', L1 + NEAR, B1 + NEAR);
  mkGoods(lisi.id, '远帖1', L1 + FAR, B1);
  mkGoods(lisi.id, '远帖2', L1, B1 + FAR);
  list = await services.goods.list({ community_id: String(C1.id), page: 1, pageSize: 50 });
  ok(list.data.near_only === 1, 'B3 超过 20 条 → near_only=1');
  ok(list.data.total === 21, 'B4 只展示 1.5km 内的 21 条（远帖被滤）');
  const hasFar = (list.data.list || []).some(function (p) { return p.title.indexOf('远帖') > -1; });
  ok(!hasFar, 'B5 列表无 5km 外的帖子');

  group('V4-B2. 自己发的跨区帖子同样受限（不豁免发布者）');
  await loginAs('13800138001');   /* 张三切到 C2 后发帖（远坐标），李四视角列表不可见 */
  const gFarMine = mkGoods(zhang.id, '张三在远处的帖', L1 + FAR, B1);
  list = await services.goods.list({ community_id: String(C1.id), page: 1, pageSize: 50 });
  const mineVis = (list.data.list || []).some(function (p) { return p.id === gFarMine.id; });
  ok(!mineVis, 'B6 发布者自己的 5km 外帖子也被过滤（需求 3）');

  group('V4-C. 新鲜事列表：>12 条启用直径 3km 过滤');
  for (let i = 0; i < 12; i++) { mkFeed(lisi.id, '新鲜事' + i, L1 + NEAR, B1 + NEAR); }
  let feeds = await services.feed.list({ community_id: String(C1.id), page: 1, pageSize: 50 });
  ok(feeds && feeds.ok && feeds.data.total === 12, 'C1 动态 12 条（≤阈值）→ 全部展示');
  mkFeed(lisi.id, '新鲜事X', L1 + NEAR, B1 + NEAR);
  mkFeed(lisi.id, '远处新鲜事', L1 + FAR, B1);
  feeds = await services.feed.list({ community_id: String(C1.id), page: 1, pageSize: 50 });
  ok(feeds.data.total === 13, 'C2 超过 12 条 → 只展示 1.5km 内的 13 条');
  const farFeed = (feeds.data.list || []).some(function (f) { return (f.content || '').indexOf('远处') > -1; });
  ok(!farFeed, 'C3 列表无 5km 外的动态');

  group('V4-D. 切到内容少的小区不空白（阈值基数=当前小区内容数）');
  /* C2 自己没有内容：即使全站池远超阈值，也必须全量展示，不能空白 */
  const c2Feeds = await services.feed.list({ community_id: String(C2.id), page: 1, pageSize: 50 });
  ok(c2Feeds && c2Feeds.ok && c2Feeds.data.total === 14, 'D1 切到 C2：动态全量展示（' + (c2Feeds.data ? c2Feeds.data.total : 'ERR') + ' 条）');
  const c2Goods = await services.goods.list({ community_id: String(C2.id), page: 1, pageSize: 50 });
  ok(c2Goods && c2Goods.ok && c2Goods.data.total === 24, 'D2 切到 C2：闲置全量展示（' + (c2Goods.data ? c2Goods.data.total : 'ERR') + ' 条）');
  ok(c2Goods.data.near_only === 0, 'D3 C2 未启用距离过滤（near_only=0）');

  group('\n===== 结果：' + passed + ' 通过 / ' + failures.length + ' 失败 =====');
  if (failures.length) {
    failures.forEach(function (f) { out('  ✗ ' + f); });
    process.exit(1);
  }
}

main().catch(function (e) {
  out('脚本异常：' + (e && e.stack || e));
  process.exit(1);
});
