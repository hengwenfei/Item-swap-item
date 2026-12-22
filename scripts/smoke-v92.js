/**
 * V92 拍下即锁定状态机冒烟（原型 开发需求1119/index.html L668-739）
 *
 * 断言集中在「假数据可完整验证的交易逻辑」：
 *   ① 拍下即锁定：apply.create 后帖子 → negotiating；他人再拍 / 已拍者重复拍被拦；
 *   ② 卖家交付：apply.agree → 申请 agreed + 预生成待收货成交记录（卖家侧 to_confirm=1）；
 *   ③ 婉拒 / 取消 / 终止：帖子释放回 open，可被再拍；终止同步作废待收货记录；
 *   ④ 买家收货：record.confirmDeal 单方补齐 to_confirm 即完结（record/apply/帖子全 done），
 *      完结后不可重复收货；
 *   ⑤ 通知链路：交付后申请会话存在（站内信落点）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-v92.js
 * 退出码非 0 表示存在回归。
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

/* ==================== mock 侧 ==================== */

const db = require('../adapters/mock/db');
const mockApply = require('../adapters/mock/apply');
const mockRecord = require('../adapters/mock/record');
const mockChat = require('../adapters/mock/chat');
const C = require('../core/errcode').CODE;
const T = db.TABLE;

async function testMock() {
  group('mock. V92 拍下即锁定（假数据直调 mock 适配层）');

  /* 造人：卖家甲 / 买家乙 / 邻居丙 */
  const seller = db.insert(T.USER, { nickName: '卖家甲', avatar: '' }, 'U');
  const buyer = db.insert(T.USER, { nickName: '买家乙', avatar: '' }, 'U');
  const third = db.insert(T.USER, { nickName: '邻居丙', avatar: '' }, 'U');

  function mkPost(title) {
    return db.insert(T.GOODS, {
      user_id: seller.id, nickName: '卖家甲', title: title, type: 'sale',
      category: '数码电子', status: 'open', pause_flag: 0, apply_count: 0
    }, 'G');
  }

  /* ── 场景 1：拍下即锁定 ── */
  const G1 = mkPost('测试平衡车');
  let res = await mockApply.create({ post_type: 'goods', post_id: G1.id, from_user_id: buyer.id, message: '我想买' });
  ok(res && res.ok, 'M1 买家拍下成功（apply.create = 拍下）');
  eq(res.data.status, 'pending', 'M2 拍下后申请 pending');
  const applyId = res.data.id;
  eq(db.find(T.GOODS, G1.id).status, 'negotiating', 'M3 拍下即锁：帖子 open → negotiating（他人看「已被拍下」）');

  res = await mockApply.create({ post_type: 'goods', post_id: G1.id, from_user_id: third.id, message: '我也想要' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'M4 他人再拍被拦 STATE_INVALID');
  ok(res && (res.msg || '').indexOf('其他邻居拍下') > -1, 'M5 拦截文案对齐「已被其他邻居拍下」语义');

  res = await mockApply.create({ post_type: 'goods', post_id: G1.id, from_user_id: buyer.id, message: '重复拍' });
  ok(res && !res.ok && res.code === C.DUPLICATE, 'M6 已拍者重复拍 → DUPLICATE（等待卖家交付）');

  /* ── 场景 2：卖家交付（agree）── */
  res = await mockApply.agree(applyId, third.id);
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'M7 非发布者交付被拒 NO_PERMISSION');

  res = await mockApply.agree(applyId, seller.id);
  ok(res && res.ok, 'M8 卖家交付成功（agree = 交付）');
  eq(res.data.status, 'agreed', 'M9 交付后申请 agreed');
  ok(!!(res.data && res.data.session_id), 'M10 交付后申请会话存在（站内信落点）');
  eq(db.find(T.GOODS, G1.id).status, 'negotiating', 'M11 交付后帖子保持锁定（等买家收货，不回 open）');

  const recs = db.filter(T.RECORD, function (x) { return x.apply_id === applyId; });
  ok(recs.length === 1, 'M12 交付即预生成 1 笔成交记录');
  eq(recs[0] && recs[0].status, 'pending', 'M13 成交记录待收货（pending）');
  eq(recs[0] && recs[0].to_confirm, 1, 'M14 卖家侧已预确认（to_confirm=1，记录 from=买家/to=卖家）');
  eq(recs[0] && recs[0].from_confirm, 0, 'M15 买家侧待收货（from_confirm=0）');

  res = await mockApply.agree(applyId, seller.id);
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'M16 重复交付被拦（该申请已处理）');

  /* ── 场景 3：买家收货即完结 ── */
  res = await mockRecord.confirmDeal({ apply_id: applyId, user_id: third.id, deal_place: '' });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'M17 非当事方收货被拒');

  res = await mockRecord.confirmDeal({ apply_id: applyId, user_id: buyer.id, deal_place: '3栋楼下' });
  ok(res && res.ok && res.data.finished === true, 'M18 买家单方收货即完结（finished=true，无需卖家再确认）');
  eq(res.data.record.status, 'done', 'M19 成交记录 done');
  eq(db.filter(T.APPLY, function (x) { return x.id === applyId; })[0].status, 'done', 'M20 申请 done');
  eq(db.find(T.GOODS, G1.id).status, 'done', 'M21 帖子归档 done（不再曝光、不再接受拍下）');

  res = await mockRecord.confirmDeal({ apply_id: applyId, user_id: buyer.id, deal_place: '' });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'M22 完结后重复收货被拦');

  /* ── 场景 4：买家取消拍下 → 释放 ── */
  const G2 = mkPost('测试kindle');
  res = await mockApply.create({ post_type: 'goods', post_id: G2.id, from_user_id: buyer.id, message: '想换' });
  const apply2 = res.data.id;
  res = await mockApply.cancel(apply2, buyer.id);
  ok(res && res.ok, 'M23 买家取消拍下成功');
  eq(db.find(T.GOODS, G2.id).status, 'open', 'M24 取消后帖子释放回 open（其他人可再拍）');
  res = await mockApply.create({ post_type: 'goods', post_id: G2.id, from_user_id: third.id, message: '丙来拍' });
  ok(res && res.ok, 'M25 释放后他人可再拍');

  /* ── 场景 5：卖家婉拒 → 释放 ── */
  const apply3 = res.data.id;
  res = await mockApply.reject(apply3, seller.id, '暂时不出了');
  ok(res && res.ok, 'M26 卖家婉拒成功');
  eq(db.find(T.GOODS, G2.id).status, 'open', 'M27 婉拒即回退：帖子释放回 open（不显示「已婉拒」标签，卡保留）');
  res = await mockApply.create({ post_type: 'goods', post_id: G2.id, from_user_id: buyer.id, message: '乙再来' });
  ok(res && res.ok, 'M28 婉拒释放后可再次拍下');

  /* ── 场景 6：交付后终止（兜底通道）── */
  const G3 = mkPost('测试台灯');
  res = await mockApply.create({ post_type: 'goods', post_id: G3.id, from_user_id: buyer.id, message: '想换' });
  const apply4 = res.data.id;
  res = await mockApply.agree(apply4, seller.id);
  ok(res && res.ok, 'M29 场景6 交付成功');
  res = await mockApply.terminate(apply4, seller.id, '买家一直不收货');
  ok(res && res.ok, 'M30 终止协商成功（兜底）');
  const rec4 = db.filter(T.RECORD, function (x) { return x.apply_id === apply4; })[0];
  eq(rec4 && rec4.status, 'canceled', 'M31 预生成的待收货记录同步作废');
  eq(db.find(T.GOODS, G3.id).status, 'open', 'M32 终止后帖子释放回 open');
}

/* ==================== cloud 侧（沙箱直调云函数） ==================== */

const sandboxFactory = require('./cloud-sandbox');

async function testCloud() {
  group('cloud. V92 拍下即锁定（沙箱直调 post 云函数）');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OA = 'openid-seller';
  const OB = 'openid-buyer';
  const OC = 'openid-third';

  sb.seed('users', [
    { _id: 'U1', user_id: 'U1', nickName: '卖家甲', avatar: '', community_id: 'C1', role: 'user', _openid: OA, create_time: T0, update_time: T0 },
    { _id: 'U2', user_id: 'U2', nickName: '买家乙', avatar: '', community_id: 'C1', role: 'user', _openid: OB, create_time: T0, update_time: T0 },
    { _id: 'U3', user_id: 'U3', nickName: '邻居丙', avatar: '', community_id: 'C1', role: 'user', _openid: OC, create_time: T0, update_time: T0 }
  ]);

  function idle(id, userId) {
    return {
      _id: id, user_id: userId, nickName: '卖家甲', avatar: '',
      title: 'V92-' + id, category: '数码电子', type: 'sale', condition: '几乎全新',
      exchange_for: '', price: 0, description: '描述', defect: '', images: [],
      longitude: 108.9, latitude: 34.3, expose_radius: 3, community_id: 'C1',
      status: 'open', audit_status: 'pass', pause_flag: 0,
      apply_count: 0, view_count: 0, favorite_count: 0,
      deal_time: 0, create_time: T0, update_time: T0
    };
  }
  sb.seed('idles', [idle('G1', 'U1'), idle('G2', 'U1'), idle('G3', 'U1'), idle('G4', 'U2')]);

  const postFn = sb.load('post');
  function postStatus(id) {
    return sb.one('idles', id).status;
  }

  /* ── 拍下即锁定 ── */
  sb.as(OB);
  let res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G1', message: '我想买' } });
  ok(res && res.ok, 'C1 买家拍下成功');
  const applyId = res.data.id;
  eq(postStatus('G1'), 'negotiating', 'C2 拍下即锁：帖子 open → negotiating');

  sb.as(OC);
  res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G1', message: '我也想要' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C3 他人再拍被拦 STATE_INVALID');
  ok((res.msg || '').indexOf('其他邻居拍下') > -1, 'C4 拦截文案对齐「已被其他邻居拍下」语义');

  sb.as(OB);
  res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G1', message: '重复拍' } });
  ok(res && !res.ok && res.code === C.DUPLICATE, 'C5 已拍者重复拍 → DUPLICATE');

  /* ── 卖家交付 ── */
  sb.as(OC);
  res = await postFn({ action: 'apply.agree', applyId: applyId });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C6 非发布者交付被拒');

  sb.as(OA);
  res = await postFn({ action: 'apply.agree', applyId: applyId });
  ok(res && res.ok && res.data.status === 'agreed', 'C7 卖家交付成功（agree = 交付）');
  ok(!!(res.data && res.data.session_id), 'C8 交付后申请会话存在（站内信落点）');

  const recs = sb.dump('swap_records', { apply_id: applyId });
  ok(recs.length === 1, 'C9 交付即预生成 1 笔成交记录');
  eq(recs[0] && recs[0].status, 'pending', 'C10 成交记录待收货');
  eq(recs[0] && recs[0].to_confirm, 1, 'C11 卖家侧预确认 to_confirm=1（记录 from=买家/to=卖家）');
  eq(recs[0] && recs[0].from_confirm, 0, 'C12 买家侧待收货 from_confirm=0');
  eq(postStatus('G1'), 'negotiating', 'C13 交付后帖子保持锁定');

  res = await postFn({ action: 'apply.agree', applyId: applyId });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C14 重复交付被拦');

  /* ── 买家收货即完结 ── */
  sb.as(OC);
  res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: applyId, deal_place: '' } });
  ok(res && !res.ok && res.code === C.NO_PERMISSION, 'C15 非当事方收货被拒');

  sb.as(OB);
  res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: applyId, deal_place: '3栋楼下' } });
  ok(res && res.ok && res.data.finished === true, 'C16 买家单方收货即完结（finished=true）');
  eq(res.data.record.status, 'done', 'C17 成交记录 done');
  eq(sb.dump('applies', { _id: applyId })[0].status, 'done', 'C18 申请 done');
  eq(postStatus('G1'), 'done', 'C19 帖子归档 done');

  res = await postFn({ action: 'record.confirmDeal', payload: { apply_id: applyId, deal_place: '' } });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'C20 完结后重复收货被拦');

  /* ── 取消拍下 → 释放 ── */
  sb.as(OB);
  res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G2', message: '想换' } });
  const apply2 = res.data.id;
  res = await postFn({ action: 'apply.cancel', applyId: apply2 });
  ok(res && res.ok, 'C21 买家取消拍下成功');
  eq(postStatus('G2'), 'open', 'C22 取消后帖子释放回 open');

  /* ── 婉拒 → 释放 ── */
  sb.as(OC);
  res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G2', message: '丙来拍' } });
  const apply3 = res.data.id;
  sb.as(OA);
  res = await postFn({ action: 'apply.reject', applyId: apply3, reason: '暂时不出了' });
  ok(res && res.ok, 'C23 卖家婉拒成功');
  eq(postStatus('G2'), 'open', 'C24 婉拒即回退：帖子释放回 open');
  sb.as(OB);
  res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G2', message: '乙再来' } });
  ok(res && res.ok, 'C25 婉拒释放后可再次拍下');

  /* ── 交付后终止（兜底）── */
  sb.as(OB);
  res = await postFn({ action: 'apply.create', payload: { post_type: 'goods', post_id: 'G3', message: '想换' } });
  const apply4 = res.data.id;
  sb.as(OA);
  res = await postFn({ action: 'apply.agree', applyId: apply4 });
  ok(res && res.ok, 'C26 场景6 交付成功');
  res = await postFn({ action: 'apply.terminate', applyId: apply4, reason: '买家一直不收货' });
  ok(res && res.ok, 'C27 终止协商成功（兜底）');
  eq((sb.dump('swap_records', { apply_id: apply4 })[0] || {}).status, 'canceled', 'C28 预生成待收货记录同步作废');
  eq(postStatus('G3'), 'open', 'C29 终止后帖子释放回 open');
}

/* ==================== main ==================== */

async function main() {
  out('===== V92 拍下即锁定状态机冒烟（mock + cloud 沙箱） =====');
  try {
    await testMock();
    await testCloud();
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
