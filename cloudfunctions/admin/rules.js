/**
 * 云函数 admin —— 柚币规则配置（V2-plan.2 D6，admin-web「柚币配置」panel）
 *
 * 对外 2 个 action（SERVER_ONLY_ACTIONS 白名单，dev-plan-v2 P9 表格：
 * 「admin.coinRules / saveCoinRule（转 coin.rules / saveRule）」）：
 *   admin.coinRules    ['query']          读全量 15 条（内置骨架 + coin_rules 覆盖）
 *   admin.saveCoinRule ['payload']        改单条（delta/dailyLimit/once/enabled/remark）
 *
 * ── 为什么在 admin 内实现而不是 callFunction 转调 coin ────────────
 * 云函数间调用时被调方 getWXContext().OPENID 为空（SOURCE='wx_server'），
 * coin.saveRule 的 needAdmin 会把转调请求全部拒绝。因此 admin 侧直接读写
 * coin_rules 集合（集合是共享的，逻辑与 coin/rules.js 同源），鉴权在 admin 侧
 * 完成；coin.rules/saveRule 保留，供小程序端公开读与既有契约兼容。
 * 一致性守卫：冒烟脚本比对 admin.coinRules 与 coin.rules 的输出逐字段一致。
 */
const lib = require('./lib');

const CODE = lib.CODE;

/** 内置默认行。null = 键不存在（15 条之外的键一律拒绝写） */
function defaultRule(key) {
  const list = lib.ENUMS.COIN_RULES || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].key === key) { return Object.assign({}, list[i]); }
  }
  return null;
}

/** 全量规则（骨架 + 集合覆盖），与 coin/rules.js 的 allRules 同源 */
async function coinRules(ctx) {
  const q = ctx.event.query || {};
  const list = (lib.ENUMS.COIN_RULES || []).map(function (r) { return Object.assign({}, r); });
  let overrides = [];
  try {
    overrides = await lib.findAll('coinRules', {});
  } catch (e) { /* 集合缺失时静默走默认 */ }
  const byKey = {};
  overrides.forEach(function (o) { byKey[o.key] = o; });
  const merged = list.map(function (r) {
    const o = byKey[r.key];
    if (!o) { return r; }
    return {
      key: r.key, name: o.name || r.name, type: r.type, group: r.group,
      delta: Number.isFinite(Number(o.delta)) ? Number(o.delta) : r.delta,
      dailyLimit: parseInt(o.dailyLimit, 10) || 0,
      once: o.once === undefined ? r.once : !!o.once,
      enabled: o.enabled === undefined ? r.enabled : !!o.enabled,
      remark: o.remark || r.remark
    };
  });
  /* 按后台 4 组展示顺序排列（system → task → publish → exchange），枚举序即展示序 */
  void q;
  return { list: merged };
}

/**
 * 改单条规则。payload: { key, delta?, dailyLimit?, once?, enabled?, remark? }。
 * 只允许改已有 15 键的五个可配字段 —— 键集与骨架由 core/config.js 唯一定义，
 * 后台永远不能凭空造规则（新增规则键必须走代码发版，dev-plan §2.4）。
 * upsert：有则覆盖，无则以默认为底补齐后落库。
 */
async function saveCoinRule(ctx) {
  await ctx.needAdmin();
  const p = ctx.event.payload || {};
  const def = defaultRule(String(p.key || '').trim());
  if (!def) { throw lib.biz(CODE.PARAM_INVALID, '未知的规则键：' + (p.key || '(空)')); }

  const patch = {};
  if (p.delta !== undefined) {
    const delta = Number(p.delta);
    if (!Number.isFinite(delta) || delta < 0 || Math.round(delta) !== delta) {
      throw lib.biz(CODE.PARAM_INVALID, '数值必须为非负整数');
    }
    patch.delta = delta;
  }
  if (p.dailyLimit !== undefined) {
    const n = parseInt(p.dailyLimit, 10);
    if (isNaN(n) || n < 0) { throw lib.biz(CODE.PARAM_INVALID, '每日上限必须为非负整数'); }
    patch.dailyLimit = n;
  }
  if (p.once !== undefined) { patch.once = !!p.once; }
  if (p.enabled !== undefined) { patch.enabled = !!p.enabled; }
  if (p.remark !== undefined) {
    patch.remark = String(p.remark || '').trim().slice(0, lib.LIMITS.REMARK_MAX);
  }
  if (!Object.keys(patch).length) { throw lib.biz(CODE.PARAM_INVALID, '没有要修改的配置'); }

  const exist = await lib.findOne('coinRules', { key: def.key });
  const saved = exist
    ? await lib.patch('coinRules', exist.id, patch)
    : await lib.add('coinRules', Object.assign({}, def, patch), { id: lib.genId('CR') });

  await lib.audit(ctx, 'admin.saveCoinRule', { id: saved.id, key: def.key }, patch);
  return saved;
}

module.exports = lib.mount({
  'admin.coinRules': coinRules,
  'admin.saveCoinRule': saveCoinRule
});
