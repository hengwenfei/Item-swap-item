/**
 * admin 云函数 —— 看板「注册成功量」真实环境造数 / 清理（仅测试环境使用）
 *
 * 3 个服务端专用 action（客户端 ROUTES 刻意不声明，已在 scripts/check-cloud-routes.js
 * 的 SERVER_ONLY_ACTIONS 白名单登记；均要求 super_admin）：
 *
 *   admin.devPlan   { batch? }  预览：将写入多少条、库里已存在多少条（不写库）
 *   admin.devSeed   { batch? }  造数：先清后写，幂等
 *   admin.devClean  { batch? }  清理：只删本工具造的行
 *
 * 安全边界（为什么不会误删真实数据）：
 *   1. 每行都打 seed_batch 标记，清理只按该字段精确匹配；
 *   2. _id 统一 TESTREG_ 前缀，肉眼即可识别，控制台也能一眼看出是测试数据；
 *   3. 不做任何 delete-all / where({}) 全表操作。
 *
 * 数据口径与 scripts/check-dash-reg.js 完全一致（同一套造数量与期望值），
 * 区别只是这里落到真实云库，供后台管理页面肉眼验收。
 *
 * 注意：本文件只应部署到测试环境。生产环境请勿上传（若已上传，先 devClean 再删 action）。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;

const DAY = 24 * 60 * 60 * 1000;
const ID_PREFIX = 'TESTREG_';
const DEFAULT_BATCH = 'dashreg';

/** 造数清单：与 check-dash-reg.js 场景一逐条对齐 */
const PLAN = [
  { openid: 'TESTREG_OA', n: 3, agoDays: 2, fake: false },   // 业主A：近30天 + 近一周 都算
  { openid: 'TESTREG_OC', n: 2, agoDays: 15, fake: false },  // 业主C：仅近30天 算
  { openid: 'TESTREG_OB', n: 4, agoDays: 40, fake: false },  // 业主B：任何档位都不算
  { openid: 'TESTREG_OF', n: 1, agoDays: 2, fake: true }     // 水军F：默认剔除
];

/** 干扰项：启动事件，绝不能计入注册量 */
const LAUNCH = { openid: 'TESTREG_OA', n: 10, agoDays: 2 };

/** 期望值（新口径：已完成注册的 users 人数 = 选过小区；改数量必须同步改这里） */
const EXPECTED = {
  days30: 2,               // A、C（B 超出 30 天，F 水军）
  days30IncludeFake: 3,    // + F
  days7: 1,                // A（C 为 15 天前）
  days7IncludeFake: 2,     // + F
  days365: 3,              // A、C、B
  uv30: 2,                 // stats 埋点里 A、C
  regEvents30: 5,          // 埋点参考值：A3 + C2
  regEvents30IncludeFake: 6
};

/** 只有超管能动测试数据；needAdmin 已挡掉普通用户，这里再收一道角色 */
async function requireSuper(ctx) {
  const me = await ctx.needAdmin();
  if (!me || me.role !== 'super_admin') {
    throw biz(CODE.NO_PERMISSION, '仅超级管理员可执行造数 / 清理');
  }
  return me;
}

function batchOf(ctx) {
  const b = String((ctx.event && ctx.event.batch) || DEFAULT_BATCH).trim() || DEFAULT_BATCH;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(b)) {
    throw biz(CODE.PARAM_INVALID, 'batch 只允许字母、数字、下划线和短横线（最长 32 位）');
  }
  return b;
}

/** 一次调用要写多少条 / 期望值，供 plan 与 seed 复用 */
function summary(batch) {
  let regs = 0;
  PLAN.forEach(function (p) { regs += p.n; });
  return {
    batch: batch,
    willWrite: { stats: regs + LAUNCH.n, users: PLAN.length },
    expected: EXPECTED
  };
}

/** 造一行 stats（comm 留空：复刻前端埋点真实形态） */
function statRow(id, event, openid, ts, batch) {
  return {
    _id: id,
    openid: openid,
    event: event,
    page: 'pages/register/register',
    comm: '',
    extra: event === 'register_done' ? { comms: 1 } : null,
    ts: ts,
    create_time: ts,
    update_time: ts,
    seed_batch: batch
  };
}

/** 造一行测试用户（isFake 用于验证水军剔除） */
function userRow(openid, fake, comm, ts, batch) {
  const id = ID_PREFIX + 'U_' + openid.replace('TESTREG_O', '');
  return {
    _id: id,
    id: id,
    user_id: id,
    _openid: openid,
    nickName: '测试业主-' + openid.slice(-1),
    role: 'user',
    community_id: comm,
    /* 完成注册标志：注册 KPI 按 comms 非空判定，造数必须补上 */
    comms: comm ? [comm] : [],
    coins: 0,
    isFake: !!fake,
    create_time: ts,
    update_time: ts,
    seed_batch: batch
  };
}

/** 按 batch 精确删除，返回删掉的条数 */
async function purge(batch) {
  const out = { stats: 0, users: 0 };
  const sRows = await lib.findAll('stats', { seed_batch: batch }, null, 1000);
  for (let i = 0; i < sRows.length; i++) {
    const ok = await lib.remove('stats', sRows[i].id || sRows[i]._id);
    if (ok) { out.stats += 1; }
  }
  const uRows = await lib.findAll('users', { seed_batch: batch }, null, 1000);
  for (let i = 0; i < uRows.length; i++) {
    const ok = await lib.remove('users', uRows[i].id || uRows[i]._id);
    if (ok) { out.users += 1; }
  }
  return out;
}

/* ==================== action ==================== */

async function devPlan(ctx) {
  await requireSuper(ctx);
  const batch = batchOf(ctx);
  const base = summary(batch);
  const sRows = await lib.findAll('stats', { seed_batch: batch }, null, 1000);
  const uRows = await lib.findAll('users', { seed_batch: batch }, null, 1000);
  base.existing = { stats: sRows.length, users: uRows.length };
  return base;
}

async function devSeed(ctx) {
  await requireSuper(ctx);
  const batch = batchOf(ctx);
  const now = Date.now();

  /* 幂等：先清后写，避免重复调用撞 _id 主键 */
  const purged = await purge(batch);

  const users = [];
  const stats = [];
  let seq = 0;

  PLAN.forEach(function (p, idx) {
    const ts = now - p.agoDays * DAY;
    users.push(userRow(p.openid, p.fake, idx === 2 ? 'C002' : 'C001', ts, batch));
    for (let i = 0; i < p.n; i++) {
      seq += 1;
      stats.push(statRow(ID_PREFIX + batch + '_R' + seq, 'register_done', p.openid, ts, batch));
    }
  });

  const launchTs = now - LAUNCH.agoDays * DAY;
  for (let i = 0; i < LAUNCH.n; i++) {
    seq += 1;
    stats.push(statRow(ID_PREFIX + batch + '_L' + seq, 'app_launch', LAUNCH.openid, launchTs, batch));
  }

  for (let i = 0; i < users.length; i++) {
    await lib.coll('users').add({ data: users[i] });
  }
  for (let i = 0; i < stats.length; i++) {
    await lib.coll('stats').add({ data: stats[i] });
  }

  return {
    batch: batch,
    purged: purged,
    written: { stats: stats.length, users: users.length },
    expected: EXPECTED,
    tip: '打开后台数据看板，时间窗选「近30天」、不勾含水军，注册成功量应显示 '
      + EXPECTED.days30 + '；验收后执行 admin.devClean'
  };
}

async function devClean(ctx) {
  await requireSuper(ctx);
  const batch = batchOf(ctx);
  const removed = await purge(batch);
  return { batch: batch, removed: removed };
}

module.exports = lib.mount({
  'admin.devPlan': devPlan,
  'admin.devSeed': devSeed,
  'admin.devClean': devClean
});
