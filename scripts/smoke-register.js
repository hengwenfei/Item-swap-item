/**
 * P2 注册引导与小区隔离链路断言
 *
 * 覆盖 dev-plan-v2 §3 P2 的三条硬约束：
 *   ① 新注册用户 role=base：loginByPhone 建档显式写 verified=0、comms=[]（mock / cloud 双侧）；
 *   ② toggleComm 最少 1 个、最多 3 个，非法 id 拒绝，写库后 community_id 对齐 comms[0]；
 *   ③ guard 对 verified=0 拦截发布（NO_PERMISSION 1003），缺省字段的存量种子用户放行。
 *
 * 另覆盖小区主数据（docs/西安-二手房小区数据.csv）接入后的检索链路：
 *   ④ listCommunities 的关键词（名称/拼音/编号）、经纬度定位、区县筛选、ids 批量反查
 *     与分页，mock 与云侧沙箱灌同一份数据后逐条比对结果。
 *
 * 运行：node scripts/smoke-register.js
 * 退出码非 0 表示存在回归。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- wx 宿主打桩（与 check-api-mode.js 同款） ---------------- */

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
const mockAdapters = require(path.join(ROOT, 'adapters', 'mock', 'index'));
const userService = require(path.join(ROOT, 'services', 'user.service'));
const sandboxFactory = require('./cloud-sandbox');
/*
 * 小区主数据子集（300 条，源自 docs/西安-二手房小区数据.csv）。
 * 云侧沙箱也灌这同一份，两侧的检索结果才能逐条比对；
 * 绑小区用的 id 也从这里取，不再写死已退休的 C001~C006。
 */
const COMM = require(path.join(ROOT, 'mock-data', 'communities'));

const PHONE = '13912345678';

/** mock 侧的检索结果，留给 D 段与云侧逐条比对 */
const snapshot = {};

/** 取 n 个真实小区 id（顺序与 COMM.LIST 一致），供 bindComms 用例使用 */
function realIds(n) { return COMM.LIST.slice(0, n).map(function (c) { return c.id; }); }

async function testMock() {
  group('A. mock 侧：新注册即 base（verified=0 / comms=[]）');

  await mockAdapters.init(); // seed.ensure()，空存储时灌入种子数据

  let res = await mockAdapters.user.loginByPhone({ phone: PHONE, code: '123456' });
  ok(res && res.ok && res.data && res.data.isNew === true, 'A1 loginByPhone 新手机号应建档 isNew=true');
  eq(res.data.user.verified, 0, 'A2 新用户 verified=0（未实名 base）');
  eq(res.data.user.comms, [], 'A3 新用户 comms=[]（小区待第 3 步绑定）');
  const uid = res.data.user.user_id;

  res = await mockAdapters.user.loginByPhone({ phone: PHONE, code: '123456' });
  ok(res && res.ok && res.data.isNew === false, 'A4 同手机号再登录不重复建档');
  eq(res.data.user.verified, 0, 'A5 再登录不破坏 verified 字段');

  group('B. mock 侧：listCommunities 检索 / 定位 / 反查');

  const DEF = COMM.LIST.filter(function (c) { return c.id === COMM.DEFAULT_ID; })[0];

  res = await mockAdapters.user.listCommunities();
  ok(res && res.ok && res.data && Array.isArray(res.data.list), 'B1 默认检索返回 paginate 结构');
  eq(res.data.total, COMM.LIST.length, 'B2 total 等于 mock 子集条数');
  eq(res.data.list.length, 20, 'B3 默认分页 20 条');
  const scores = res.data.list.map(function (c) { return c.score || 0; });
  eq(scores, scores.slice().sort(function (a, b) { return b - a; }), 'B4 无定位时按评分降序');
  eq(res.data.list[0].distance, '', 'B5 无定位时 distance 为空串（页面 wx:if 隐藏）');
  snapshot.topIds = res.data.list.map(function (c) { return c.id; });

  /* 关键词三条路径：中文名 / 拼音 / 小区编号 */
  res = await mockAdapters.user.listCommunities({ keyword: DEF.name.slice(0, 2) });
  ok(res.data.list.some(function (c) { return c.id === COMM.DEFAULT_ID; }),
    'B6 中文关键词「' + DEF.name.slice(0, 2) + '」命中默认小区');
  res = await mockAdapters.user.listCommunities({ keyword: DEF.pinyin.slice(0, 6) });
  ok(res.data.list.some(function (c) { return c.id === COMM.DEFAULT_ID; }),
    'B7 拼音关键词「' + DEF.pinyin.slice(0, 6) + '」命中默认小区');
  res = await mockAdapters.user.listCommunities({ keyword: COMM.DEFAULT_ID });
  eq(res.data.list.map(function (c) { return c.id; }), [COMM.DEFAULT_ID], 'B8 编号关键词精确命中');
  res = await mockAdapters.user.listCommunities({ keyword: 'A(1).*' });
  eq(res.data.total, 0, 'B9 正则元字符按字面量匹配，不抛非法正则');
  snapshot.kwIds = (await mockAdapters.user.listCommunities({ keyword: '太和' }))
    .data.list.map(function (c) { return c.id; });

  /* 定位：原点就是默认小区，距离 0 */
  res = await mockAdapters.user.listCommunities({
    lng: COMM.CENTER.longitude, lat: COMM.CENTER.latitude
  });
  eq(res.data.list[0].id, COMM.DEFAULT_ID, 'B10 定位命中原点小区排第一');
  eq(res.data.list[0].distance, '0m', 'B11 原点距离文案 0m');
  ok(res.data.list.every(function (c, i, arr) {
    return i === 0 || arr[i - 1].distance_km <= c.distance_km;
  }), 'B12 定位结果按距离升序');
  ok(res.data.list.every(function (c) { return c.distance_km <= 1.5; }),
    'B13 定位结果全部落在默认半径 1.5km 内');
  snapshot.locIds = res.data.list.map(function (c) { return c.id; });
  snapshot.locDist = res.data.list.map(function (c) { return c.distance_km; });
  /* 比条数用 total 而不是 list.length：默认分页只出 20 条，两页都撞顶就看不出差异 */
  snapshot.locTotal = res.data.total;

  res = await mockAdapters.user.listCommunities({
    lng: COMM.CENTER.longitude, lat: COMM.CENTER.latitude, radius: 0.3
  });
  ok(res.data.total < snapshot.locTotal, 'B14 半径收窄到 0.3km 后命中更少');
  ok(res.data.list.every(function (c) { return c.distance_km <= 0.3; }), 'B15 半径 0.3km 生效');

  /* 区县筛选：源数据不带「区」后缀 */
  res = await mockAdapters.user.listCommunities({ district: DEF.district });
  ok(res.data.total > 0, 'B16 区县「' + DEF.district + '」有命中');
  ok(res.data.list.every(function (c) { return c.district === DEF.district; }), 'B17 区县筛选无串区');

  /* ids 批量反查：注册第 3 步之后，页面靠它把 community_id 换成小区名 */
  res = await mockAdapters.user.listCommunities({ ids: [COMM.DEFAULT_ID, 'NO_SUCH_COMM'] });
  eq(res.data.list.map(function (c) { return c.id; }), [COMM.DEFAULT_ID], 'B18 ids 反查忽略不存在的 id');
  eq(res.data.list[0].name, DEF.name, 'B19 反查带出小区名');
  res = await mockAdapters.user.listCommunities({
    ids: COMM.DEFAULT_ID, keyword: '不存在的小区', district: '阎良'
  });
  eq(res.data.total, 1, 'B20 给了 ids 就忽略关键词与区县');
  snapshot.idsRes = res.data.list[0];

  group('C. mock 侧：bindComms 约束');

  const C1 = realIds(4);

  auth.persistUser(null);
  res = await mockAdapters.user.bindComms([C1[0]]);
  ok(res && !res.ok && res.code === errcode.CODE.NOT_LOGIN, 'C1 未登录 bindComms 拒绝 NOT_LOGIN');

  auth.persistUser({ user_id: uid, phone: PHONE });
  res = await mockAdapters.user.bindComms([]);
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'C2 0 个小区拒绝 PARAM_INVALID');
  res = await mockAdapters.user.bindComms(C1);
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'C3 4 个小区拒绝 PARAM_INVALID（上限 3）');
  res = await mockAdapters.user.bindComms([C1[0], 'NO_SUCH_COMM']);
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'C4 非法小区 id 拒绝 PARAM_INVALID');
  res = await mockAdapters.user.bindComms([C1[0]]);
  ok(res && res.ok, 'C5 单个真实小区绑定成功');
  eq(res.data.comms, [C1[0]], 'C6 comms 落库为真实小区编号');
  res = await mockAdapters.user.bindComms([C1[2], C1[0]]);
  ok(res && res.ok, 'C7 2 个小区绑定成功');
  eq(res.data.comms, [C1[2], C1[0]], 'C8 comms 按入参顺序落库');
  eq(res.data.community_id, C1[2], 'C9 community_id 对齐 comms[0]');
  res = await mockAdapters.user.bindComms([C1[1], C1[1]]);
  ok(res && res.ok, 'C10 重复 id 去重后绑定成功');
  eq(res.data.comms, [C1[1]], 'C11 去重生效');
  snapshot.bindIds = [C1[2], C1[0]];

  group('D. service 层：guard 实名拦截与存量兼容');

  auth.persistUser({ user_id: uid, phone: PHONE, verified: 0, comms: [C1[1]] });
  let err = null;
  try { await userService.guard(); } catch (e) { err = e; }
  ok(err && err.code === errcode.CODE.NO_PERMISSION, 'D1 verified=0 用户 guard 拦截 NO_PERMISSION(1003)');
  ok(err && /实名/.test(err.msg || ''), 'D2 拦截文案引导实名认证');

  const seedRes = await mockAdapters.user.getById('U1001');
  ok(seedRes && seedRes.ok && seedRes.data, 'D3 种子用户 U1001 存在');
  ok(seedRes.data.verified === undefined, 'D4 种子用户无 verified 字段（缺省视为已实名）');
  auth.persistUser(seedRes.data);
  let passedGuard = false;
  try { await userService.guard(); passedGuard = true; } catch (e) { err = e; }
  ok(passedGuard, 'D5 种子用户（verified 缺省）guard 放行');

  const me = userService.myComms();
  eq(me.length > 0, true, 'D6 myComms 老档案回落 [community_id] 非空');
}

async function testCloud() {
  group('E. cloud 侧（沙箱）：注册与绑小区双侧一致');

  const sb = sandboxFactory.create();
  /* 灌同一份主数据：_id 必须显式写成小区编号，否则 lib.pub 的 _id→id 映射会把 id 覆盖成随机串 */
  sb.seed('communities', COMM.LIST.map(function (c) {
    return Object.assign({ _id: c.id }, c);
  }));

  const userFn = sb.load('user');
  const loginFn = sb.load('login');
  const OPENID = 'oRegister';

  sb.as(OPENID);
  let res = await userFn({ action: 'user.listCommunities', query: {} });
  ok(res && res.ok && res.data && Array.isArray(res.data.list), 'E1 云侧返回 paginate 结构');
  eq(res.data.total, COMM.LIST.length, 'E2 云侧 total 与 mock 一致');
  eq(res.data.list.map(function (c) { return c.id; }), snapshot.topIds,
    'E3 云侧默认检索（评分降序）id 序列与 mock 逐条一致');

  res = await userFn({ action: 'user.listCommunities', query: { keyword: '太和' } });
  eq(res.data.list.map(function (c) { return c.id; }), snapshot.kwIds,
    'E4 云侧关键词检索（db.RegExp）结果与 mock 一致');
  res = await userFn({ action: 'user.listCommunities', query: { keyword: 'A(1).*' } });
  eq(res.data.total, 0, 'E5 云侧正则元字符转义后按字面量匹配');

  res = await userFn({
    action: 'user.listCommunities',
    query: { lng: COMM.CENTER.longitude, lat: COMM.CENTER.latitude }
  });
  eq(res.data.list.map(function (c) { return c.id; }), snapshot.locIds,
    'E6 云侧 geo_key 网格 + haversine 定位结果与 mock 一致');
  eq(res.data.list.map(function (c) { return c.distance_km; }), snapshot.locDist,
    'E7 云侧 distance_km 浮点逐位与 mock 一致');
  eq(res.data.list[0].distance, '0m', 'E8 云侧原点距离文案 0m');

  res = await userFn({ action: 'user.listCommunities', query: { ids: snapshot.idsRes.id } });
  eq(res.data.list[0].name, snapshot.idsRes.name, 'E9 云侧 ids 反查带出小区名');

  /* 短信验证码：沙箱里没有腾讯云凭证，login/sms.js 会降级为固定码并写入 sms_codes。
     先下发再登录，才能覆盖「服务端核对验证码」这段真实链路（历史上 code 只在客户端自证）。 */
  res = await loginFn({ action: 'user.sendSmsCode', phone: PHONE });
  ok(res && res.ok && res.data && res.data.mock === true,
    'E10a 云侧下发验证码：无凭证时降级并如实回传 mock=true');

  res = await loginFn({ action: 'user.loginByPhone', payload: { phone: PHONE, code: '000000' } });
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'E10b 云侧错误验证码被服务端拒绝');

  res = await loginFn({ action: 'user.loginByPhone', payload: { phone: PHONE, code: '123456' } });
  ok(res && res.ok && res.data && res.data.isNew === true, 'E10 云侧新手机号建档 isNew=true');
  eq(res.data.user.verified, 0, 'E11 云侧新用户 verified=0');
  eq(res.data.user.comms, [], 'E12 云侧新用户 comms=[]');
  const uidCloud = res.data.user.user_id;

  /* 验证码用过即废：否则一条短信等于长期口令 */
  res = await loginFn({ action: 'user.loginByPhone', payload: { phone: PHONE, code: '123456' } });
  ok(res && !res.ok && res.code === errcode.CODE.NOT_FOUND, 'E12a 云侧验证码一次性，复用被拒');

  /* 一键取号：沙箱没有 cloud.openapi，只能覆盖「授权凭证缺失」这条失败分支 */
  res = await loginFn({ action: 'user.loginByWechat', payload: {} });
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID,
    'E12b 云侧一键取号缺 code 时拒绝，并给出改用验证码的提示');

  /* 换微信号接管：同一手机号被另一个 OPENID 凭验证码证明归属时，
     不再报 DUPLICATE，而是把存量档案 bindOpenid 改绑过来（数据保留）。
     先把最新一条 sms_codes 的 send_time 回拨，绕开 60s 重发限频。 */
  sb.as('oRegister2');
  const smsRow = sb.dump('sms_codes', { phone: PHONE })
    .sort(function (a, b) { return b.send_time - a.send_time; })[0];
  sb.patchRow('sms_codes', smsRow._id, { send_time: Date.now() - 120 * 1000 });
  res = await loginFn({ action: 'user.sendSmsCode', phone: PHONE });
  ok(res && res.ok, 'E12c 换号接管：新 OPENID 可正常下发验证码');
  res = await loginFn({ action: 'user.loginByPhone', payload: { phone: PHONE, code: '123456' } });
  ok(res && res.ok && res.data && res.data.isNew === false,
    'E12d 手机号被旧 OPENID 占用时凭验证码接管，不再报 DUPLICATE');
  eq(res.data.user.user_id, uidCloud, 'E12e 接管复用同一档案（user_id 不变，数据保留）');
  eq(sb.one('users', uidCloud)._openid, 'oRegister2', 'E12f users 行 _openid 已改绑到新微信');

  const C1 = realIds(4);
  res = await userFn({ action: 'user.bindComms', comms: [] });
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'E13 云侧 0 个小区拒绝 PARAM_INVALID');
  res = await userFn({ action: 'user.bindComms', comms: C1 });
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'E14 云侧 4 个小区拒绝 PARAM_INVALID');
  res = await userFn({ action: 'user.bindComms', comms: [C1[0], 'NO_SUCH_COMM'] });
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID, 'E15 云侧非法 id 拒绝 PARAM_INVALID');
  res = await userFn({ action: 'user.bindComms', comms: ['C001'] });
  ok(res && !res.ok && res.code === errcode.CODE.PARAM_INVALID,
    'E16 云侧拒绝已退休的演示 id C001（主数据只有 CSV 小区编号）');
  res = await userFn({ action: 'user.bindComms', comms: snapshot.bindIds });
  ok(res && res.ok, 'E17 云侧 2 个小区绑定成功');
  eq(res.data.comms, snapshot.bindIds, 'E18 云侧 comms 按入参顺序落库，与 mock 一致');
  eq(res.data.community_id, snapshot.bindIds[0], 'E19 云侧 community_id 对齐 comms[0]');
  ok(!res.data.password, 'E20 云侧返回 safeUser 不含 password');
}

(async function main() {
  out('P2 注册引导与小区隔离链路断言');
  await testMock();
  await testCloud();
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
