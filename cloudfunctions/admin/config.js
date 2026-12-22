/**
 * admin 云函数 —— 后台配置（configs 集合，key→value）
 *
 * 对外 action（与 adapters/cloud/index.js ROUTES.config 严格对应）：
 *   config.getAll       {}                    公开读：key→value 扁平映射
 *   config.get          { key, def }          公开读：单条，缺失回退 def
 *   config.set          { key, value, remark } 管理员写：存在改值，不存在插入
 *   config.setMany      { map }               管理员写：批量 upsert，返回条数
 *   config.listRaw      {}                    管理员读：完整行（含 remark / 时间戳）
 *   config.resetDefault {}                    管理员写：全量恢复 DEFAULT_CONFIG
 *
 * ── 为什么读是两个公开、写才要管理员 ─────────────────────────
 * core/bootstrap.js loadConfig() 在「身份落地」之前就调 config.getAll：
 * 首次进入的用户连 users 行都还没有，needUser 必炸，首页直接白屏。
 * 配置内容（模块开关 / 文案 / 限额）本来就是要下发给所有客户端的运行时参数，
 * mock 侧同样无鉴权，不属于敏感数据。真正要守的是写 ——
 * 四个写 action 一律 needAdmin + audit 留痕（后台 6 panel 的操作审计）。
 *
 * ── 与 mock/config.js 的行为对齐点 ──────────────────────────
 * · get 对「值为空串」原样返回空串（gray_community_ids 常态就是空串），
 *   不像 lib.getConfig 那样把空串回退成 def —— 那是发布链路的读取语义，
 *   后台配置台要能看到「管理员就是把它清空了」。
 * · set 更新时只改 config_value，不动 remark（与 mock 一致：
 *   备注只在首次创建时落定，后续改值不该顺手抹掉）。
 * · resetDefault 用固定主键 CF1001..CF1016 全量替换，与 mock 的
 *   db.seed 行结构逐字段一致，且重复执行幂等。
 */
const lib = require('./lib');
const enums = require('./enums');

const CODE = lib.CODE;
const biz = lib.biz;

/** key 合法性：只允许字母数字下划线，防注入奇怪字段名进配置台 */
function validKey(key) {
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key);
}

async function getAll() {
  return lib.getAllConfig();
}

async function get(ctx) {
  const key = String(ctx.event.key || '');
  if (!key) { throw biz(CODE.PARAM_INVALID, '缺少配置键'); }
  const def = ctx.event.def;
  const row = await lib.findOne('configs', { config_key: key });
  if (!row) { return def === undefined ? null : def; }
  return row.config_value;
}

/** set / setMany 共用的 upsert；remark 只在新建时写入 */
async function upsert(key, value, remark) {
  const exist = await lib.findOne('configs', { config_key: key });
  if (exist) {
    return lib.patch('configs', exist.id, { config_value: String(value) });
  }
  return lib.add('configs', {
    config_key: key,
    config_value: String(value),
    remark: remark || ''
  }, { id: lib.genId('CF') });
}

async function set(ctx) {
  await ctx.needAdmin();
  const key = String(ctx.event.key || '').trim();
  if (!validKey(key)) { throw biz(CODE.PARAM_INVALID, '配置键不合法'); }
  const value = ctx.event.value === undefined ? '' : ctx.event.value;
  const row = await upsert(key, value, String(ctx.event.remark || ''));
  await lib.audit(ctx, 'config.set', row, { key: key, value: String(value) });
  return row;
}

async function setMany(ctx) {
  await ctx.needAdmin();
  const map = ctx.event.map || {};
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    if (!validKey(keys[i])) { throw biz(CODE.PARAM_INVALID, '配置键不合法：' + keys[i]); }
    await upsert(keys[i], map[keys[i]], '');
  }
  await lib.audit(ctx, 'config.setMany', null, { keys: keys, count: keys.length });
  return keys.length;
}

async function listRaw(ctx) {
  await ctx.needAdmin();
  /* 按创建时间升序，与 mock db.all 的插入序一致，配置台翻页时顺序稳定 */
  return lib.findAll('configs', {}, { field: 'create_time', dir: 'asc' });
}

/**
 * 全量恢复默认：删掉所有现有行（含后台自定义键），再按 DEFAULT_CONFIG 重建。
 * mock 的 db.seed 是整表替换，这里对齐同一语义 —— 只 upsert 不删键会让
 * 「 reset 后自定义键还在」成为 mock↔cloud 的可观测差异。
 */
async function resetDefault(ctx) {
  await ctx.needAdmin();
  const all = await lib.findAll('configs', {});
  for (let i = 0; i < all.length; i++) {
    await lib.remove('configs', all[i].id);
  }
  const defs = enums.DEFAULT_CONFIG;
  for (let j = 0; j < defs.length; j++) {
    await lib.add('configs', {
      config_key: defs[j].config_key,
      config_value: defs[j].config_value,
      remark: defs[j].remark
    }, { id: 'CF' + (1001 + j) });
  }
  await lib.audit(ctx, 'config.resetDefault', null, { count: defs.length });
  return lib.getAllConfig();
}

module.exports = lib.mount({
  'config.getAll': getAll,
  'config.get': get,
  'config.set': set,
  'config.setMany': setMany,
  'config.listRaw': listRaw,
  'config.resetDefault': resetDefault
});
