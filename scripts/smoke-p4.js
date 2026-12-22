/**
 * P4 邻里帮（闲置置换兼容层）链路断言（dev-plan-v2 §3 P4 / p4-neighbor-plan §验证清单）
 *
 * P4 不改业务逻辑，只做字典映射与视觉适配，因此断言集中在「兼容层的底座能力」：
 *   ① dict 字典映射往返：swapToCats 整组 / swapToCat 代表值 / catToSwap 回落 /
 *      mode 文案↔枚举往返 / filterToStatuses 两态收敛 / statusToFilter 对不可见态返回 null /
 *      postToView 追加别名字段不删原字段、viewToPost 逆变换删除别名；
 *   ② category 数组查询：原型「家居家具」chip 要查出 本地 家具家居+厨具餐具+绿植园艺 全组
 *      （p4-1 落地的 list 能力，mock L66 ↔ cloud posts.js L203 双侧同语义）；
 *   ③ price_asc 排序：sale 帖按价升序、exchange 无价帖排末尾（priceOf → Infinity）；
 *   ④ status 数组：原型「已完成」筛选 → ['done'] 只回成交帖；
 *   ⑤ LBS 统一 3km 曝光（不再受帖子自身 expose_radius 限制）与筛选半径的交互；
 *   ⑥ listSelectableForApply：只出本人 visible 且非 pause 的帖（apply-sheet 选闲置的底座）；
 *   ⑦ apply.create 带 offer_post_id：apply-sheet 提交链路（DUPLICATE / 自己帖子拦截）。
 *
 * mock 与 cloud 双侧对称断言（cloud 走 cloud-sandbox 内存沙箱直调云函数）。
 * 运行：node scripts/smoke-p4.js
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
const config = require(path.join(ROOT, 'core', 'config'));
const dict = require(path.join(ROOT, 'core', 'dict'));
const errcode = require(path.join(ROOT, 'core', 'errcode'));
const db = require(path.join(ROOT, 'adapters', 'mock', 'db'));
const mockAdapters = require(path.join(ROOT, 'adapters', 'mock', 'index'));
const seed = require(path.join(ROOT, 'mock-data', 'seed'));
const sandboxFactory = require('./cloud-sandbox');

const C = errcode.CODE;
const U1001_PHONE = '13800138000'; // 种子 U1001 邻居小王（G1012/G1013/G1014 的主人）
/*
 * 原点与公里换算直接复用 seed，不再抄一份常量：小区主数据迁到西安后，
 * 抄本的原点与种子帖坐标不在同一座城市，D 段的 LBS 断言会全红；
 * 抄本还把 latitude 的换算系数误写成 KM_LNG，dy 偏移一直偏大 1.2~1.3 倍。
 */
const CENTER = seed.CENTER;
const at = seed.at;
/** 默认小区 id（西安 · 太和广场，源自 docs/西安-二手房小区数据.csv 的小区编号） */
const COMM = seed.COMMUNITY;
function idsOf(list) { return list.map(function (p) { return p.id; }); }
function sorted(list) { return list.slice().sort(); }

async function loginMock(phone) {
  const res = await mockAdapters.user.loginByPhone({ phone: phone, code: '123456' });
  ok(res && res.ok, 'mock 登录成功 ' + phone);
  auth.persistUser(res && res.data ? res.data.user : null);
  return res;
}

/* ==================== A. dict 字典映射（纯函数，双侧共用同一份代码） ==================== */

async function testDict() {
  group('A. dict：分类映射 / 状态收敛 / 字段别名往返');

  eq(dict.SWAP_CATS, ['全部', '数码家电', '家居家具', '母婴用品', '服饰鞋包', '图书文具', '运动户外', '美妆个护', '其他'], 'A1 原型分类 9 项顺序逐字（R5 事实源）');
  eq(dict.SWAP_CATS_BIZ.length, 8, 'A2 发布用业务分类去「全部」共 8 项');

  eq(sorted(dict.swapToCats('家居家具')), sorted(['家具家居', '厨具餐具', '绿植园艺']), 'A3 原型「家居家具」→ 本地全候选组（多对一，筛选用整组）');
  eq(dict.swapToCats('数码家电'), ['数码电子'], 'A4 单候选组「数码家电」→ [数码电子]');
  eq(dict.swapToCats('全部'), [], 'A5 「全部」返回空组 = 不按分类过滤');
  eq(dict.swapToCats('不存在的分类'), [], 'A6 未知分类返回空组');

  eq(dict.swapToCat('家居家具'), '家具家居', 'A7 代表值优先取与原型同名的本地项（家具家居）');
  eq(dict.swapToCat('其他'), '其他', 'A8 「其他」的代表值是「其他」而非同组更靠前的「日用百货」');
  eq(dict.swapToCat('全部'), '', 'A9 「全部」落库返回空串 = 未选择');

  eq(dict.catToSwap('厨具餐具'), '家居家具', 'A10 厨具餐具 归入原型「家居家具」');
  eq(dict.catToSwap('绿植园艺'), '家居家具', 'A11 绿植园艺 归入原型「家居家具」');
  eq(dict.catToSwap('日用百货'), '其他', 'A12 日用百货 归入原型「其他」');
  eq(dict.catToSwap('未知分类'), '其他', 'A13 未知分类回落「其他」（UI 永远可渲染）');

  eq(dict.modeToType('goods', dict.typeToMode('goods', 'sale')), 'sale', 'A14 goods mode 文案↔枚举往返 sale');
  eq(dict.modeToType('goods', dict.typeToMode('goods', 'exchange')), 'exchange', 'A15 goods mode 文案↔枚举往返 exchange');
  eq(dict.typeToMode('want', 'purchase'), config.WANT_TYPE_TEXT.purchase, 'A16 want purchase 的 mode 文案取自 WANT_TYPE_TEXT');
  eq(dict.modeToType('goods', '不属于任何类型的文案'), '', 'A17 未知 mode 文案返回空串交给 service 校验拦截');

  const G = config.GOODS_STATUS;
  const W = config.WANT_STATUS;
  eq(dict.filterToStatuses('goods', '已完成'), [G.DONE], 'A18 goods「已完成」→ [done]');
  eq(dict.filterToStatuses('goods', '进行中'), [G.OPEN, G.APPLYING, G.NEGOTIATING], 'A19 goods「进行中」→ open+applying+negotiating');
  eq(dict.filterToStatuses('want', '进行中'), [W.VALID, W.NEGOTIATING], 'A20 want「进行中」→ valid+negotiating');
  eq(dict.filterToStatuses('want', '全部'), [W.VALID, W.NEGOTIATING, W.DONE], 'A21 want「全部」= 进行中∪已完成（不含待审核）');
  eq(dict.filterToStatuses('goods', '未知筛选项'), [], 'A22 未知筛选项返回空数组（宁空不放开）');

  eq(dict.statusToFilter('goods', 'pending_audit'), null, 'A23 待审核态在原型筛选无位置 → null（R6）');
  eq(dict.statusToFilter('goods', 'offline'), null, 'A24 已下架态 → null');
  eq(dict.statusToFilter('goods', 'rejected'), null, 'A25 已驳回态 → null');
  eq(dict.statusToFilter('goods', G.DONE), '已完成', 'A26 done → 原型「已完成」');
  eq(dict.statusToFilter('want', W.NEGOTIATING), '进行中', 'A27 want negotiating → 原型「进行中」');

  const goodsPost = { id: 'GX', title: 't', type: 'sale', condition: '几乎全新', exchange_for: '想换蓝牙耳机', status: 'open' };
  const view = dict.postToView('goods', goodsPost);
  eq(view.mode, config.GOODS_TYPE_TEXT.sale, 'A28 postToView 追加 mode=中文文案');
  eq(view.cond, '几乎全新', 'A29 postToView 追加 cond 别名');
  eq(view.want, '想换蓝牙耳机', 'A30 postToView 追加 want 别名（exchange_for）');
  eq(view.type, 'sale', 'A31 postToView 保留原字段 type（现有 wxml 依赖不删）');
  const back = dict.viewToPost('goods', view);
  eq(back.type, 'sale', 'A32 viewToPost 翻回 type 枚举');
  eq(back.condition, '几乎全新', 'A33 viewToPost 翻回 condition');
  eq(back.exchange_for, '想换蓝牙耳机', 'A34 viewToPost 翻回 exchange_for');
  ok(!('mode' in back) && !('cond' in back) && !('want' in back), 'A35 viewToPost 删除全部别名字段（可直接喂 validate）');
}

/* ==================== B~F. mock 侧：list 新能力 + selectable + apply ==================== */

async function testMockList() {
  group('B. mock goods.list：category 数组 / status 数组 / 默认可见集');

  await loginMock(U1001_PHONE);
  await mockAdapters.init();

  let res = await mockAdapters.goods.list({});
  ok(res && res.ok && res.data.list.length === 8, 'B1 默认列表 8 条（visible= open/applying/negotiating）');
  const openIds = sorted(idsOf(res.data.list));
  eq(openIds, sorted(['G1001', 'G1002', 'G1003', 'G1004', 'G1005', 'G1006', 'G1011', 'G1012']), 'B2 默认不含 pending_audit/rejected/offline/done 帖');

  res = await mockAdapters.goods.list({ category: dict.swapToCats('家居家具') });
  ok(res && res.ok, 'B3 category 数组查询成功');
  eq(sorted(idsOf(res.data.list)), sorted(['G1004', 'G1005']), 'B4 原型「家居家具」chip 查出全组：G1004 绿植园艺(open) + G1005 家具家居(applying)，pending_audit 的 G1007 厨具餐具不出现');

  res = await mockAdapters.goods.list({ category: dict.swapToCats('数码家电') });
  eq(sorted(idsOf(res.data.list)), ['G1003', 'G1012'], 'B5 「数码家电」组查出数码电子两条');

  res = await mockAdapters.goods.list({ category: ['家具家居'] });
  eq(sorted(idsOf(res.data.list)), ['G1005'], 'B6 category 单值（数组退化形态）等价查询');

  res = await mockAdapters.goods.list({ status: dict.filterToStatuses('goods', '已完成') });
  ok(res && res.ok, 'B7 status 数组查询成功');
  eq(sorted(idsOf(res.data.list)), ['G1008', 'G1009'], 'B8 「已完成」只回 done 帖 G1008/G1009');

  group('C. mock goods.list：price_asc 无价排后');

  res = await mockAdapters.goods.list({ sort: 'price_asc' });
  ok(res && res.ok, 'C1 price_asc 查询成功');
  const prices = res.data.list.map(function (p) { return Number(p.price); });
  ok(prices.every(function (v, i) { return i === 0 || prices[i - 1] <= v; }), 'C2 全列表价格非降序（种子 exchange 帖 price=0 排最前、sale 120 的 G1005 排其后）');

  const ALL_STATUS = ['open', 'applying', 'negotiating', 'done', 'pending_audit', 'offline'];
  res = await mockAdapters.goods.list({ sort: 'price_asc', status: ALL_STATUS });
  const list = res.data.list;
  const saleIds = idsOf(list.filter(function (p) { return p.type === 'sale'; }));
  eq(saleIds, ['G1007', 'G1005', 'G1014'], 'C3 显式放开状态集后 sale 帖按价升序 35 → 120 → 200');
  ok(list.length === 13, 'C4 rejected 帖 G1010 不在显式状态集内，14 条种子只出 13 条');

  /* 真·无 price 字段的帖（p4-8 的 exchange 表单不落 price，priceOf→Infinity 排末尾） */
  db.insert(db.TABLE.GOODS, {
    id: 'GTEST_NOPRICE', user_id: 'U2001', nickName: '楼下老张', avatar: '', title: '无价字段帖',
    category: '其他', type: 'exchange', condition: '全新', exchange_for: '随便换', description: 'd',
    images: [], longitude: CENTER.longitude, latitude: CENTER.latitude, expose_radius: 3,
    community_id: COMM, status: 'open', audit_status: 'pass', pause_flag: 0,
    apply_count: 0, view_count: 0, favorite_count: 0, create_time: Date.now(), update_time: Date.now()
  });
  res = await mockAdapters.goods.list({ sort: 'price_asc' });
  eq(idsOf(res.data.list)[res.data.list.length - 1], 'GTEST_NOPRICE', 'C5 缺 price 字段的帖 priceOf→Infinity 排最末尾');

  group('D. mock goods.list：LBS 统一 3km 曝光 + 筛选半径');

  res = await mockAdapters.goods.list({ longitude: CENTER.longitude, latitude: CENTER.latitude, radius: 3 });
  ok(res && res.ok, 'D1 带 GPS 的列表查询成功');
  ok(idsOf(res.data.list).indexOf('G1005') > -1, 'D2 筛选半径 3km：G1005 距中心约1.77km → 可见（不再受自身曝光半径限制）');
  ok(idsOf(res.data.list).indexOf('G1004') > -1, 'D3 G1004 距中心约0.32km → 可见');

  res = await mockAdapters.goods.list({ longitude: CENTER.longitude, latitude: CENTER.latitude, radius: 1 });
  ok(idsOf(res.data.list).indexOf('G1005') === -1, 'D4 筛选半径 1km：G1005 距离1.77km 超出筛选半径 → 不可见');
  ok(idsOf(res.data.list).indexOf('G1004') > -1, 'D5 G1004 两档筛选下均可见（距离在筛选半径内）');

  group('E. mock want.list：category 数组 / 已完成空集');

  res = await mockAdapters.want.list({});
  eq(sorted(idsOf(res.data.list)), sorted(['W1001', 'W1002', 'W1003', 'W1004', 'W1005']), 'E1 want 默认可见 5 条（W1006 pending_audit 不出）');

  res = await mockAdapters.want.list({ category: dict.swapToCats('母婴用品') });
  eq(idsOf(res.data.list), ['W1001'], 'E2 「母婴用品」chip 查出 W1001（同组 W1006 待审核不出现）');

  res = await mockAdapters.want.list({ status: dict.filterToStatuses('want', '已完成') });
  ok(res && res.ok && res.data.list.length === 0, 'E3 want「已完成」查 done：种子无 done 求物帖 → 空列表（宁可空不放开）');
}

async function testMockApply() {
  group('F. mock selectable + apply.create（apply-sheet 底座）');

  let res = await mockAdapters.goods.listSelectableForApply('U1001');
  ok(res && res.ok && Array.isArray(res.data), 'F1 listSelectableForApply 成功（直接返回数组）');
  const selIds = idsOf(res.data);
  eq(sorted(selIds), ['G1012'], 'F2 U1001 可选帖只有 G1012（open）；G1013 pending_audit / G1014 offline 不出');

  res = await mockAdapters.apply.create({
    post_type: 'goods', post_id: 'G1012', from_user_id: 'U1001', message: '自己给自己申请'
  });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'F3 对自己的帖子发起申请被拒 STATE_INVALID');

  res = await mockAdapters.apply.create({
    post_type: 'goods', post_id: 'G1005', from_user_id: 'U1001', message: '重复申请'
  });
  ok(res && !res.ok && res.code === C.DUPLICATE, 'F4 G1005 已有种子申请 A1001（U1001 pending）→ DUPLICATE');

  res = await mockAdapters.apply.create({
    post_type: 'goods', post_id: 'G1001', from_user_id: 'U1001',
    message: '我用小米手环换您的推车', offer_post_id: 'G1012', offer_title: '小米手环6'
  });
  ok(res && res.ok, 'F5 apply.create 带 offer_post_id 成功');
  eq(res.data.offer_post_id, 'G1012', 'F6 返回记录透传 offer_post_id（apply-sheet 提交链路）');
  eq(res.data.offer_title, '小米手环6', 'F7 返回记录透传 offer_title');
  eq(res.data.status, 'pending', 'F8 新申请初始 pending');

  const g1001 = await mockAdapters.goods.detail('G1001', 'U1001');
  eq(g1001.data.apply_count, 1, 'F9 申请后帖子 apply_count 0→1');
  eq(g1001.data.status, 'applying', 'F10 申请后帖子状态 open→applying（syncPostStatus）');
}

/* ==================== G~H. cloud 侧：沙箱直调云函数对称断言 ==================== */

async function testCloud() {
  group('G. cloud 沙箱：goods.list category 数组 / status / price_asc / LBS');

  const sb = sandboxFactory.create();
  const T0 = Date.now();
  const OA = 'openid-U1001';
  const OB = 'openid-U2001';

  sb.seed('users', [
    { _id: 'U1001', user_id: 'U1001', nickName: '邻居小王', avatar: '', phone: '13800138000', phone_mask: '138****8000', community_id: COMM, comms: [COMM], coins: 20, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OA, create_time: T0, update_time: T0 },
    { _id: 'U2001', user_id: 'U2001', nickName: '楼下老张', avatar: '', phone: '13900139001', phone_mask: '139****9001', community_id: COMM, comms: [COMM], coins: 5, role: 'user', agree_disclaimer: 1, agree_time: T0, _openid: OB, create_time: T0, update_time: T0 }
  ]);
  sb.seed('configs', [
    { _id: 'CF1', config_key: 'module_switch', config_value: '1', remark: '', create_time: T0, update_time: T0 }
  ]);

  /** 与云数据库 idles 集合行结构对齐（docs/cloud-collections.md §2.5） */
  function idle(id, patch) {
    const pos = at(patch.dx, patch.dy);
    delete patch.dx; delete patch.dy;
    return Object.assign({
      _id: id, user_id: 'U2001', nickName: '楼下老张', avatar: '',
      title: '种子帖' + id, category: '其他', type: 'exchange', condition: '几乎全新',
      exchange_for: '', price: 0, description: '描述', defect: '', images: [],
      longitude: pos.longitude, latitude: pos.latitude, expose_radius: 1, community_id: COMM,
      status: 'open', audit_status: 'pass', audit_remark: '', reject_reason: '',
      pause_flag: 0, apply_count: 0, view_count: 0, favorite_count: 0,
      deal_time: 0, create_time: T0, update_time: T0
    }, patch);
  }

  /* P01 家具家居 sale120 距1.77km 半径3 / P02 厨具餐具 sale35 近距 /
     P03 数码电子 exchange 无价（缺 price 字段，模拟 p4-8 表单 exchange 模式不落 price）/
     P04 家具家居 done / P05 绿植园艺 open / P06 U1001 的 offer 帖 */
  const p03 = idle('P03', { category: '数码电子', type: 'exchange', dx: 0.2, dy: 0.2, create_time: T0 - 3 });
  delete p03.price; // priceOf→Infinity 排末尾，与 p4-8 发布表单 exchange 模式一致
  sb.seed('idles', [
    idle('P01', { category: '家具家居', type: 'sale', price: 120, dx: 1.3, dy: -1.2, expose_radius: 3, create_time: T0 - 1 }),
    idle('P02', { category: '厨具餐具', type: 'sale', price: 35, dx: 0.3, dy: -0.3, create_time: T0 - 2 }),
    p03,
    idle('P04', { category: '家具家居', status: 'done', deal_time: T0, dx: 0.4, dy: -0.4, create_time: T0 - 4 }),
    idle('P05', { category: '绿植园艺', dx: 0.5, dy: 0.5, create_time: T0 - 5 }),
    idle('P06', { user_id: 'U1001', nickName: '邻居小王', category: '数码电子', title: '小米手环', dx: 0.1, dy: 0.15, create_time: T0 - 6 })
  ]);
  sb.seed('wants', [
    { _id: 'Q01', user_id: 'U2001', nickName: '楼下老张', avatar: '', title: '求儿童自行车', want_type: 'purchase', category: '母婴玩具', offer_desc: '', max_price: 150, description: '描述', images: [], longitude: at(0.2, 0.1).longitude, latitude: at(0.2, 0.1).latitude, expose_radius: 2, community_id: COMM, status: 'valid', audit_status: 'pass', pause_flag: 0, view_count: 0, favorite_count: 0, create_time: T0 - 1, update_time: T0 },
    { _id: 'Q02', user_id: 'U2001', nickName: '楼下老张', avatar: '', title: '求机械键盘', want_type: 'exchange', category: '数码电子', offer_desc: '可换配件', max_price: 0, description: '描述', images: [], longitude: at(0.3, 0.2).longitude, latitude: at(0.3, 0.2).latitude, expose_radius: 2, community_id: COMM, status: 'negotiating', audit_status: 'pass', pause_flag: 0, view_count: 0, favorite_count: 0, create_time: T0 - 2, update_time: T0 },
    { _id: 'Q03', user_id: 'U2001', nickName: '楼下老张', avatar: '', title: '求课外书', want_type: 'exchange', category: '图书文具', offer_desc: '可换绘本', max_price: 0, description: '描述', images: [], longitude: at(0.4, 0.3).longitude, latitude: at(0.4, 0.3).latitude, expose_radius: 2, community_id: COMM, status: 'valid', audit_status: 'pass', pause_flag: 0, view_count: 0, favorite_count: 0, create_time: T0 - 3, update_time: T0 }
  ]);

  const postFn = sb.load('post');
  sb.as(OA); // 以 U1001 的 OPENID 调用

  let res = await postFn({ action: 'goods.list', kind: 'goods', query: {} });
  ok(res && res.ok, 'G1 cloud goods.list 成功');
  eq(sorted(idsOf(res.data.list)), ['P01', 'P02', 'P03', 'P05', 'P06'], 'G2 默认可见集 5 条（P04 done 不出）');

  res = await postFn({ action: 'goods.list', kind: 'goods', query: { category: dict.swapToCats('家居家具') } });
  eq(sorted(idsOf(res.data.list)), ['P01', 'P02', 'P05'], 'G3 原型「家居家具」查出全组 open 帖：P01 家具家居 + P02 厨具餐具 + P05 绿植园艺（P04 done 不出）');

  res = await postFn({ action: 'goods.list', kind: 'goods', query: { category: ['厨具餐具'] } });
  eq(sorted(idsOf(res.data.list)), ['P02'], 'G4 category 数组单值退化形态等价（p4-1 L203 内存过滤）');

  res = await postFn({ action: 'goods.list', kind: 'goods', query: { status: ['done'] } });
  eq(sorted(idsOf(res.data.list)), ['P04'], 'G5 status 数组 [done] 只回成交帖（statuses 单值进 where 收窄）');

  res = await postFn({ action: 'goods.list', kind: 'goods', query: { sort: 'price_asc' } });
  const clist = res.data.list;
  eq(idsOf(clist.filter(function (p) { return p.type === 'sale'; })), ['P02', 'P01'], 'G6 price_asc：sale 帖 35 → 120 升序');
  eq(idsOf(clist)[clist.length - 1], 'P03', 'G7 缺 price 字段的 exchange 帖 priceOf→Infinity 排最末尾（与 mock C5 对称）');

  res = await postFn({
    action: 'goods.list', kind: 'goods',
    query: { longitude: CENTER.longitude, latitude: CENTER.latitude, radius: 1 }
  });
  ok(idsOf(res.data.list).indexOf('P01') === -1, 'G8 LBS 半径 1km：P01 距1.77km 超出筛选半径 → 不可见');
  ok(idsOf(res.data.list).indexOf('P02') > -1, 'G9 P02 近距帖在 1km 档可见');

  res = await postFn({
    action: 'goods.list', kind: 'goods',
    query: { longitude: CENTER.longitude, latitude: CENTER.latitude, radius: 3 }
  });
  ok(idsOf(res.data.list).indexOf('P01') > -1, 'G10 LBS 半径 3km：P01 自身曝光半径 3km → 可见（两档半径交互与 mock 侧一致）');

  group('H. cloud 沙箱：want.list + apply.create（OPENID 身份 + offer 校验）');

  res = await postFn({ action: 'want.list', kind: 'want', query: {} });
  eq(sorted(idsOf(res.data.list)), ['Q01', 'Q02', 'Q03'], 'H1 want 默认可见 3 条（valid+negotiating）');

  res = await postFn({ action: 'want.list', kind: 'want', query: { category: dict.swapToCats('母婴用品') } });
  eq(sorted(idsOf(res.data.list)), ['Q01'], 'H2 「母婴用品」chip 查出 Q01');

  res = await postFn({ action: 'want.list', kind: 'want', query: { status: dict.filterToStatuses('want', '已完成') } });
  ok(res && res.ok && res.data.list.length === 0, 'H3 want「已完成」查 done：无成交求物帖 → 空列表');

  res = await postFn({
    action: 'apply.create', kind: 'goods',
    payload: { post_type: 'goods', post_id: 'P06', message: '自己给自己申请' }
  });
  ok(res && !res.ok && res.code === C.STATE_INVALID, 'H4 对自己的帖子发起申请被拒 STATE_INVALID（OPENID 反查身份）');

  res = await postFn({
    action: 'apply.create', kind: 'goods',
    payload: { post_type: 'goods', post_id: 'P02', message: '我用小米手环换您的电热水壶', offer_post_id: 'P06', offer_title: '小米手环' }
  });
  ok(res && res.ok, 'H5 apply.create 带 offer_post_id 成功');
  eq(res.data.offer_post_id, 'P06', 'H6 offer_post_id 透传落库（checkOffer 校验本人 visible 帖）');
  eq(res.data.offer_title, '小米手环', 'H7 offer_title 透传');
  eq(res.data.from_user_id, 'U1001', 'H8 from_user_id 由 OPENID 反查（伪造无效）');
  eq(res.data.to_user_id, 'U2001', 'H9 to_user_id 为帖子主人');

  res = await postFn({
    action: 'apply.create', kind: 'goods',
    payload: { post_type: 'goods', post_id: 'P02', message: '再次申请', offer_post_id: 'P06' }
  });
  ok(res && !res.ok && res.code === C.DUPLICATE, 'H10 同帖重复申请 → DUPLICATE');

  res = await postFn({
    action: 'apply.create', kind: 'goods',
    payload: { post_type: 'goods', post_id: 'P01', message: '拿别人的帖当交换物', offer_post_id: 'P05' }
  });
  ok(res && !res.ok && res.code === C.PARAM_INVALID, 'H11 offer 帖非本人持有 → PARAM_INVALID（checkOffer 归属校验）');
}

/* ==================== main ==================== */

async function main() {
  out('===== P4 邻里帮（置换兼容层）冒烟 =====');
  try {
    await testDict();
    await testMockList();
    await testMockApply();
    await testCloud();
  } catch (e) {
    out('\n  FAIL  运行时异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n') : e));
    failures.push('运行时异常：' + (e && e.message));
  }
  out('\n===== 结果：' + passed + ' 项通过，' + failures.length + ' 项失败 =====');
  if (failures.length) {
    out('失败清单：');
    failures.forEach(function (f) { out('  - ' + f); });
    process.exit(1);
  }
  process.exit(0);
}

main();
