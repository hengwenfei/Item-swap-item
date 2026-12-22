/**
 * admin 云函数（10 个客户端 action + admin.seed）运行时冒烟测试
 *
 * 与 smoke-cloud-msg / smoke-cloud-post / smoke-cloud-review 的分工：
 * 本文件证明四件事：
 *   ① 配置读公开、写必审 —— bootstrap 在登录前调 config.getAll，未登录也要能读；
 *      而 set / setMany / listRaw / resetDefault 普通用户一律 NO_PERMISSION；
 *   ② 管控台的 operator 由服务端决定 —— payload 里伪造 operator_id 无效，
 *      落库与 operation_logs 留的都是 OPENID 反查到的管理员本人；
 *   ③ 管控列表的惰性过期是全量生效的（等价 mock 的 refreshControls 全局扫描）；
 *   ④ admin.seed 是 R8 逃生通道 —— 系统无管理员时免鉴权播种首个，
 *      一旦有管理员，再任命就必须 needAdmin + audit。
 *
 * 运行：node scripts/smoke-cloud-admin.js
 */
const fs = require('fs');
const path = require('path');
const sandboxFactory = require('./cloud-sandbox');

const sb = sandboxFactory.create();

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

const admin = sb.load('admin');
const CODE = require(path.join(sb.FN_ROOT, 'admin', 'codes')).CODE;

function caller(fn) {
  return function (openid, action, extra) {
    sb.as(openid);
    return fn(Object.assign({ action: action }, extra || {}));
  };
}

function helpers(fn) {
  const call = caller(fn);
  return {
    call: call,
    succeed: async function (openid, action, extra, label) {
      const res = await call(openid, action, extra);
      if (!ok(res && res.ok === true, (label || action) + ' 应成功')) {
        out('        实际返回 ' + JSON.stringify(res));
        return null;
      }
      return res.data;
    },
    reject: async function (openid, action, extra, code, msgPart, label) {
      const res = await call(openid, action, extra);
      const tag = label || action;
      if (!ok(res && res.ok === false, tag + ' 应失败')) {
        out('        实际返回 ' + JSON.stringify(res));
        return null;
      }
      eq(res.code, code, tag + ' 的 code');
      if (msgPart) {
        ok(String(res.msg || '').indexOf(msgPart) > -1,
          tag + ' 的文案应含「' + msgPart + '」，实际「' + res.msg + '」');
      }
      return res;
    }
  };
}

const A = helpers(admin);

/* ==================== 种子 ==================== */

const OA = 'oA';   // 张三 U1：普通用户
const OB = 'oB';   // 李四 U2：普通用户 / 越权者
const OZ = 'oZ';   // 物业 U9：super_admin
const T0 = 1700000000000;
const DAY = 24 * 60 * 60 * 1000;

function seedUsers() {
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', phone: '13800000001', role: 'user', community_id: 'C001', coins: 0, create_time: T0 },
    { _id: 'U2', _openid: OB, nickName: '李四', phone: '13800000002', role: 'user', community_id: 'C001', coins: 0, create_time: T0 + 1000 },
    { _id: 'U9', _openid: OZ, nickName: '物业管理员', phone: '13800000009', role: 'super_admin', community_id: 'C001', coins: 0, create_time: T0 + 2000, password: 'hashed' }
  ]);
}

function seedConfigs() {
  sb.seed('configs', [
    { _id: 'CFG1', config_key: 'module_switch', config_value: '1', remark: '总开关', create_time: T0, update_time: T0 },
    { _id: 'CFG2', config_key: 'gray_community_ids', config_value: '', remark: '空串是常态', create_time: T0 + 1, update_time: T0 + 1 }
  ]);
}

function auditRows(action) {
  return sb.dump('operation_logs', action ? { action: action } : undefined);
}

/* ==================== A. 配置公开读 ==================== */

async function testConfigRead() {
  group('A. 配置公开读（bootstrap 在登录前调 getAll，未登录必须可用）');
  sb.reset();
  seedUsers();
  seedConfigs();

  const map = await A.succeed('', 'config.getAll', {}, '未登录 getAll');
  eq(map && map.module_switch, '1', 'getAll 返回 key→value 映射');

  const v = await A.succeed('', 'config.get', { key: 'module_switch', def: '0' }, '未登录 get 存在的键');
  eq(v, '1', 'get 命中返回配置值');

  const miss = await A.succeed('', 'config.get', { key: 'no_such_key', def: 'fallback' }, 'get 缺失键');
  eq(miss, 'fallback', '缺失键回退 def');

  const missNull = await A.succeed('', 'config.get', { key: 'no_such_key' }, 'get 缺失键且无 def');
  eq(missNull, null, '缺失键无 def 返回 null');

  /* 与 mock 对齐、与 lib.getConfig 刻意不同：后台配置台要能看到「就是清空了」 */
  const empty = await A.succeed('', 'config.get', { key: 'gray_community_ids', def: 'C001' }, 'get 空串值');
  eq(empty, '', '空串值原样返回，不回退 def');

  await A.reject('', 'config.get', {}, CODE.PARAM_INVALID, '缺少配置键', 'get 缺 key');
}

/* ==================== B. 配置写鉴权 ==================== */

async function testConfigWriteGuard() {
  group('B. 配置写鉴权（普通用户与未登录一律拒绝）');
  sb.reset();
  seedUsers();
  seedConfigs();

  await A.reject('', 'config.set', { key: 'module_switch', value: '0' }, CODE.NOT_LOGIN, null, '未登录 set');
  await A.reject(OA, 'config.set', { key: 'module_switch', value: '0' }, CODE.NO_PERMISSION, '管理员', '普通用户 set');
  await A.reject(OA, 'config.setMany', { map: { a: '1' } }, CODE.NO_PERMISSION, null, '普通用户 setMany');
  await A.reject(OA, 'config.listRaw', {}, CODE.NO_PERMISSION, null, '普通用户 listRaw');
  await A.reject(OA, 'config.resetDefault', {}, CODE.NO_PERMISSION, null, '普通用户 resetDefault');
}

/* ==================== C. 配置读写（管理员） ==================== */

async function testConfigWrite() {
  group('C. 配置读写（管理员）：upsert 语义 / 批量 / 全量恢复默认');
  sb.reset();
  seedUsers();
  seedConfigs();

  /* 新建：带 remark，id 用 CF 前缀（与 mock 的 db.insert(..., 'CF') 同形） */
  const created = await A.succeed(OZ, 'config.set',
    { key: 'text_home_safety', value: '新文案', remark: '首页提示' }, 'set 新建键');
  ok(created && created.id && created.id.indexOf('CF') === 0, '新建行 id 为 CF 前缀');
  eq(created.remark, '首页提示', '新建行 remark 落库');
  eq(created.config_value, '新文案', '新建行值落库');

  /* 更新：只改值，remark 与 id 不动（mock 同语义） */
  const updated = await A.succeed(OZ, 'config.set',
    { key: 'text_home_safety', value: '再改一次' }, 'set 更新同键');
  eq(updated.id, created.id, '更新不改变主键');
  eq(updated.config_value, '再改一次', '更新值生效');
  eq(updated.remark, '首页提示', '更新不清空 remark');

  await A.reject(OZ, 'config.set', { key: 'bad key!', value: '1' }, CODE.PARAM_INVALID, '配置键不合法', 'set 非法键名');

  const n = await A.succeed(OZ, 'config.setMany',
    { map: { max_radius: '2', push_mode: 'poll' } }, 'setMany 两键');
  eq(n, 2, 'setMany 返回写入条数');
  const map2 = await A.succeed(OZ, 'config.getAll', {}, 'setMany 后 getAll');
  eq(map2.max_radius, '2', 'setMany 值已生效');
  eq(map2.push_mode, 'poll', 'setMany 第二键已生效');

  const raw = await A.succeed(OZ, 'config.listRaw', {}, 'listRaw');
  ok(Array.isArray(raw) && raw.length >= 3, 'listRaw 返回行数组');
  ok(raw[0] && raw[0].config_key !== undefined && raw[0].create_time !== undefined,
    'listRaw 行含 config_key 与 create_time');
  eq(raw.map(function (r) { return r.create_time; }).every(function (t, i, arr) {
    return i === 0 || arr[i - 1] <= t;
  }), true, 'listRaw 按 create_time 升序');

  /* resetDefault：自定义键被清掉，18 条默认按 CF1001.. 重建
     （V2-plan.2 D6：旧 coin_*_reward 等五键并入 COIN_RULES 规则引擎，configs 缩容 23→18） */
  await A.succeed(OZ, 'config.set', { key: 'my_custom_key', value: 'x' }, 'reset 前埋自定义键');
  const mapAfter = await A.succeed(OZ, 'config.resetDefault', {}, 'resetDefault');
  eq(mapAfter.module_switch, '1', 'resetDefault 返回的 map 含默认开关');
  eq(mapAfter.my_custom_key, undefined, '自定义键被全量清除');
  const rows = sb.dump('configs');
  eq(rows.length, 18, 'resetDefault 后恰为 18 条默认配置（基线随 DEFAULT_CONFIG 缩容同步更新）');
  eq(rows.every(function (r, i) {
    return r._id === 'CF' + (1001 + i);
  }), true, '默认行主键固定 CF1001..CF1018（幂等）');

  /* 再执行一次仍幂等（删光重建，不因主键重复炸掉） */
  const again = await A.succeed(OZ, 'config.resetDefault', {}, 'resetDefault 重复执行');
  eq(again.module_switch, '1', '重复 resetDefault 幂等');

  /* 审计留痕 */
  eq(auditRows('config.set').length >= 1, true, 'config.set 已留痕');
  eq(auditRows('config.setMany').length, 1, 'config.setMany 已留痕');
  eq(auditRows('config.resetDefault').length, 2, 'config.resetDefault 已留痕（两次）');
  const log = auditRows('config.set')[0];
  eq(log.operator_id, 'U9', '审计 operator_id 为管理员本人');
  eq(log.operator_role, 'super_admin', '审计 operator_role 落库');
}

/* ==================== D. 管控下发 ==================== */

async function testControl() {
  group('D. 管控下发：行结构与 mock 逐字段一致，operator 由服务端决定');
  sb.reset();
  seedUsers();

  await A.reject(OA, 'user.control',
    { payload: { user_id: 'U2', type: 'ban' } }, CODE.NO_PERMISSION, null, '普通用户下管控');
  await A.reject(OZ, 'user.control',
    { payload: { user_id: 'UX', type: 'ban' } }, CODE.NOT_FOUND, '用户不存在', '管控不存在用户');
  await A.reject(OZ, 'user.control',
    { payload: { user_id: 'U2', type: 'freeze' } }, CODE.PARAM_INVALID, '管控类型不合法', '非法管控类型');

  /* limit_publish：默认 7 天；payload.operator_id 伪造必须被忽略 */
  const before = Date.now();
  const row = await A.succeed(OZ, 'user.control', {
    payload: { user_id: 'U2', type: 'limit_publish', reason: '广告刷屏', report_id: 'RP1', operator_id: 'HACKER' }
  }, '下限制发布管控');
  const after = Date.now();
  ok(row && row.id && row.id.indexOf('CT') === 0, '管控行 id 为 CT 前缀');
  eq(row.user_id, 'U2', '管控行 user_id');
  eq(row.nickName, '李四', '管控行冗余 nickName');
  eq(row.type, 'limit_publish', '管控行 type');
  eq(row.reason, '广告刷屏', '管控行 reason');
  eq(row.report_id, 'RP1', '管控行 report_id');
  eq(row.operator_id, 'U9', 'operator_id 取管理员本人，payload 伪造无效');
  eq(row.status, 'effective', '管控行初始 effective');
  eq(row.release_time, 0, '管控行 release_time 初值 0');
  ok(row.end_time >= before + 7 * DAY && row.end_time <= after + 7 * DAY,
    '限制发布 end_time ≈ now + 7 天');
  eq(row._openid, undefined, '管控行不写 _openid（不对被管控人可见）');

  /* ban：end_time = 0 表示永久 */
  const ban = await A.succeed(OZ, 'user.control', {
    payload: { user_id: 'U1', type: 'ban', reason: '严重违规', days: 30 }
  }, '下封禁管控');
  eq(ban.end_time, 0, 'ban 的 end_time 恒为 0（永久）');

  eq(auditRows('user.control').length, 2, '两次管控均已留痕');
  eq(auditRows('user.control')[0].target_id, row.id, '管控审计 target 为管控行 id');
}

/* ==================== E. 解除管控 ==================== */

async function testRelease() {
  group('E. 解除管控：状态机守卫 + 留痕');
  sb.reset();
  seedUsers();

  await A.reject(OZ, 'user.releaseControl',
    { payload: { control_id: 'CTX' } }, CODE.NOT_FOUND, '管控记录不存在', '解除不存在记录');

  const row = await A.succeed(OZ, 'user.control', {
    payload: { user_id: 'U2', type: 'limit_publish', reason: '测试' }
  }, '先下一条管控');

  const released = await A.succeed(OZ, 'user.releaseControl', {
    payload: { control_id: row.id, operator_id: 'HACKER' }
  }, '解除管控');
  eq(released.status, 'released', '解除后状态 released');
  eq(released.release_operator_id, 'U9', 'release_operator_id 取管理员本人');
  eq(released.release_remark, '管理员手动解除', '默认解除备注');
  ok(released.release_time > 0, 'release_time 已落时间戳');

  await A.reject(OZ, 'user.releaseControl',
    { payload: { control_id: row.id } }, CODE.STATE_INVALID, '该记录已解除', '重复解除被拒');

  const row2 = await A.succeed(OZ, 'user.control', {
    payload: { user_id: 'U2', type: 'ban', reason: '再测' }
  }, '再下一条 ban');
  const rel2 = await A.succeed(OZ, 'user.releaseControl', {
    payload: { control_id: row2.id, remark: '申诉通过' }
  }, '自定义备注解除');
  eq(rel2.release_remark, '申诉通过', '自定义解除备注生效');

  eq(auditRows('user.releaseControl').length, 2, '解除均已留痕');
}

/* ==================== F. 管控列表与惰性过期 ==================== */

async function testListControls() {
  group('F. 管控列表：全量可见 / 倒序 / 惰性过期等价 mock refreshControls');
  sb.reset();
  seedUsers();
  sb.seed('user_controls', [
    { _id: 'CT_A', user_id: 'U1', nickName: '张三', type: 'ban', status: 'effective', reason: '旧封禁', end_time: 0, create_time: T0, update_time: T0 },
    { _id: 'CT_B', user_id: 'U2', nickName: '李四', type: 'limit_publish', status: 'released', reason: '已解除', end_time: T0 + DAY, create_time: T0 + 1000, update_time: T0 + 1000 },
    /* 已到期的限制发布：列表必须把它的状态惰性落成 expired，不能一直显示生效中 */
    { _id: 'CT_C', user_id: 'U2', nickName: '李四', type: 'limit_publish', status: 'effective', reason: '到期未扫', end_time: Date.now() - 1000, create_time: T0 + 2000, update_time: T0 + 2000 }
  ]);

  await A.reject(OA, 'user.listControls', { userId: 'U2' }, CODE.NO_PERMISSION, null, '普通用户查管控列表');

  const all = await A.succeed(OZ, 'user.listControls', {}, '全量管控列表');
  eq(all.length, 3, '全量列表含全部状态');
  eq(all.map(function (c) { return c.id; }), ['CT_C', 'CT_B', 'CT_A'], '按 create_time 倒序');

  const mine = await A.succeed(OZ, 'user.listControls', { userId: 'U2' }, '按用户过滤');
  eq(mine.map(function (c) { return c.id; }), ['CT_C', 'CT_B'], 'userId 过滤生效');

  const swept = sb.one('user_controls', 'CT_C');
  eq(swept.status, 'expired', '到期记录被惰性置为 expired');
  eq(swept.release_time, swept.end_time, '过期回写 release_time = end_time');
  eq(swept.release_remark, '限制期满自动解除', '过期回写默认备注');

  const after = await A.succeed(OZ, 'user.listControls', {}, '过期后全量列表');
  eq(after.filter(function (c) { return c.id === 'CT_C'; })[0].status, 'expired',
    '列表里该记录不再显示生效中');
}

/* ==================== G. 用户列表 ==================== */

async function testListUsers() {
  group('G. 用户列表：关键词 / 分页 / 脱敏边界');
  sb.reset();
  seedUsers();

  await A.reject(OA, 'user.listUsers', { query: {} }, CODE.NO_PERMISSION, null, '普通用户查用户列表');

  const all = await A.succeed(OZ, 'user.listUsers', { query: {} }, '全量用户列表');
  eq(all.total, 3, 'total 正确');
  eq(all.page, 1, 'page 默认 1');
  eq(all.hasMore, false, '单页装得下 hasMore=false');
  eq(all.list.map(function (u) { return u.id; }), ['U1', 'U2', 'U9'],
    '按 create_time 升序（与 mock 一致）');

  const byNick = await A.succeed(OZ, 'user.listUsers', { query: { keyword: '张三' } }, '昵称搜索');
  eq(byNick.list.map(function (u) { return u.id; }), ['U1'], 'nickName 命中');

  const byPhone = await A.succeed(OZ, 'user.listUsers', { query: { keyword: '13800000002' } }, '手机号搜索');
  eq(byPhone.list.map(function (u) { return u.id; }), ['U2'], 'phone 命中');

  const paged = await A.succeed(OZ, 'user.listUsers', { query: { page: 2, pageSize: 2 } }, '第二页');
  eq(paged.list.map(function (u) { return u.id; }), ['U9'], '分页切片正确');
  eq(paged.hasMore, false, '第二页 hasMore=false');
  const p1 = await A.succeed(OZ, 'user.listUsers', { query: { page: 1, pageSize: 2 } }, '第一页');
  eq(p1.hasMore, true, '第一页 hasMore=true');

  const u9 = all.list[2];
  eq(u9.password, undefined, 'password 不下发');
  eq(u9._openid, undefined, '_openid 不下发');
  eq(u9.phone, '13800000009', '管理台可见完整手机号（处置需要，与 mock safe 对齐）');
}

/* ==================== H. admin.seed 首个管理员播种 ==================== */

async function testSeed() {
  group('H. admin.seed：R8 逃生通道（首个免鉴权，之后必须管理员）');
  sb.reset();
  /* 只种普通用户：系统里还没有任何管理员 */
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', role: 'user', community_id: 'C001', create_time: T0 },
    { _id: 'U2', _openid: OB, nickName: '李四', role: 'user', community_id: 'C001', create_time: T0 + 1000 }
  ]);

  const first = await A.succeed('', 'admin.seed', { userId: 'U1' }, '无管理员时控制台播种首个');
  eq(first.role, 'super_admin', '首个默认 super_admin');
  eq(first.password, undefined, 'seed 返回已脱敏');
  eq(sb.one('users', 'U1').role, 'super_admin', '落库 role 已变更');

  const bootLog = auditRows('admin.seed')[0];
  eq(bootLog.detail && bootLog.detail.bootstrap, 1, '首个播种审计标记 bootstrap=1');

  await A.reject(OB, 'admin.seed', { userId: 'U2' }, CODE.NO_PERMISSION, null,
    '已有管理员后普通用户播种被拒');

  const second = await A.succeed(OA, 'admin.seed',
    { userId: 'U2', role: 'property_admin' }, '管理员任命 property_admin');
  eq(second.role, 'property_admin', '指定角色生效');

  await A.reject(OA, 'admin.seed', { userId: 'UX' }, CODE.NOT_FOUND, '目标用户不存在', '播种不存在用户');
  await A.reject(OA, 'admin.seed', { userId: 'U2', role: 'boss' }, CODE.PARAM_INVALID, '角色不合法', '非法角色');

  /* openid 定位路径：控制台拿到的往往是 openid 而不是业务 id */
  sb.reset();
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', role: 'user', community_id: 'C001', create_time: T0 }
  ]);
  const byOpenid = await A.succeed('', 'admin.seed', { openid: OA }, '按 openid 播种');
  eq(byOpenid.id, 'U1', 'openid 定位到同一用户');
  eq(sb.one('users', 'U1').role, 'super_admin', 'openid 路径落库一致');
}

/* ==================== 主流程 ==================== */

async function main() {
  out('admin 云函数运行时冒烟');
  await testConfigRead();
  await testConfigWriteGuard();
  await testConfigWrite();
  await testControl();
  await testRelease();
  await testListControls();
  await testListUsers();
  await testSeed();

  out('\n结果：通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
  if (failures.length) {
    out('失败清单：');
    failures.forEach(function (f) { out('  - ' + f); });
    process.exitCode = 1;
  }
}

main().catch(function (e) {
  out('冒烟脚本自身异常：' + (e && e.stack || e));
  process.exitCode = 1;
});
