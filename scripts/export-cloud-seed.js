/**
 * 导出云数据库种子数据
 *
 * 把 mock 内存库（seed.ensure() 装入）的各业务表导出为 JSON Lines（每行一个文档），
 * 输出到 docs/import/，供云开发控制台「数据库 → 集合 → 导入」使用
 * （或 CloudBase CLI：cloudbase db:import <envId> <coll> <file>）。
 *
 * 转换规则（保守，只做必需映射；字段名两侧已同形，见 docs/cloud-collections.md）：
 *  1. 每行 _id = 原业务 id（跨表引用稳定，如 user_id / community_id 指向的编号；
 *     无 id 的行不设 _id，交给云数据库自动生成）
 *  2. users 集合：补 user_id = id（schema 要求与 _id 同值）、_openid = 'seed_' + id
 *     （真机登录的 OPENID 与之不同，种子用户仅作列表/详情展示，不可作为当前登录用户）
 *  3. 其余字段原样保留；communities 集合不用本脚本（已有 docs/import/communities.json 全量）
 *
 * 用法：node scripts/export-cloud-seed.js [--force]
 *      --force 时即使 docs/import/ 下已有同名文件也覆盖
 */
const path = require('path');
const fs = require('fs');

/* Node 环境小程序宿主 API 打桩（必须在 require mock 模块之前）：core/storage
   直接调 wx.*Sync，不注入则数据静默丢弃。用内存 Map 模拟本地存储。 */
const mem = {};
global.wx = {
  getStorageSync: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : ''; },
  setStorageSync: function (k, v) { mem[k] = v; },
  removeStorageSync: function (k) { delete mem[k]; },
  getSystemInfoSync: function () { return { SDKVersion: '3.16.1', platform: 'devtools' }; },
  cloud: undefined
};
global.getApp = function () { return undefined; };
global.getCurrentPages = function () { return []; };

const db = require('../adapters/mock/db');
const seed = require('../mock-data/seed');

/** mock 表名 → 云集合名（与 db.js TABLE 注释、config.coll 对齐） */
const MAP = [
  ['USER', 'users'],
  ['GOODS', 'idles'],
  ['WANT', 'wants'],
  ['APPLY', 'applies'],
  ['RECORD', 'swap_records'],
  ['EVALUATE', 'evaluates'],
  ['REPORT', 'reports'],
  ['CONTROL', 'user_controls'],
  ['CONFIG', 'configs'],
  ['FAVORITE', 'collects'],
  ['MESSAGE', 'messages'],
  ['COMMUNITY', 'communities'],
  ['BANNER', 'banners'],
  ['NEWS', 'news'],
  ['FEED', 'feeds'],
  ['GIFT', 'gifts'],
  ['GIFT_EXCHANGE', 'gift_exchanges'],
  ['COIN_LOG', 'coin_logs'],
  ['FOLLOW', 'follows'],
  ['DAZI_POST', 'dazi_posts'],
  ['DAZI_COMMENT', 'dazi_comments'],
  ['CONV', 'convs'],
  ['INVITE', 'invites'],
  ['SHARE', 'shares'],
  ['REFERRAL', 'referrals'],
  ['COIN_RULE', 'coin_rules'],
  ['USER_ACTION', 'user_actions'],
  ['TRADE_EVENT', 'trade_events']
];

const OUT = path.join(__dirname, '..', 'docs', 'import');
const force = process.argv.indexOf('--force') > -1;

seed.ensure();

const stats = [];
MAP.forEach(function (pair) {
  const tableKey = db.TABLE[pair[0]];
  const coll = pair[1];
  const rows = db.all(tableKey) || [];
  const lines = rows.map(function (row) {
    const doc = Object.assign({}, row);
    if (doc.id !== undefined) {
      doc._id = String(doc.id);
      delete doc.id;
    }
    if (coll === 'users') {
      doc.user_id = doc._id;
      if (!doc._openid) doc._openid = 'seed_' + doc._id;
    }
    return JSON.stringify(doc);
  });

  if (coll === 'communities') {
    console.log('· ' + coll + ' 跳过（用现有 docs/import/communities.json 全量）');
    return;
  }
  const file = path.join(OUT, coll + '.json');
  if (fs.existsSync(file) && !force) {
    console.log('· ' + coll + ' 已存在 ' + lines.length + ' 行，跳过（加 --force 覆盖）');
    return;
  }
  fs.writeFileSync(file, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  stats.push([coll, lines.length]);
  console.log('✓ ' + coll + ' ' + lines.length + ' 行 → docs/import/' + coll + '.json');
});

console.log('\n共导出 ' + stats.length + ' 个集合。接下来任选一种方式写入云库：');
console.log('  A. 云开发控制台：数据库 → 集合 → 导入，冲突处理选 Insert；集合不存在先创建');
console.log('  B. CloudBase CLI：');
console.log('     npm i -g @cloudbase/cli && cloudbase login && cloudbase env:select prod-d0g2xpvmb6413ccbf');
console.log('     cloudbase db:import prod-d0g2xpvmb6413ccbf <coll> docs/import/<coll>.json');
console.log('索引与部分集合（operation_logs/stats 等无种子行的）需在控制台手工创建，见 docs/cloud-collections.md §3。');
