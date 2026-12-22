/**
 * 小区主数据构建脚本 —— docs/西安-二手房小区数据.csv 是唯一事实源
 *
 * 产物：
 *   1. docs/import/communities.json  云端导入文件（JSON Lines，全量；当前 CSV 产出 10263 条）
 *      → 云开发控制台「数据库 / communities / 导入」直接选这个文件，冲突处理选 Insert。
 *   2. mock-data/communities.js      本地演示子集（约 300 条，覆盖全部 20 区县）
 *      → 小程序主包上限 2MB，全量裁字段后仍有约 900KB，所以 mock 只带子集。
 *
 * 用法：node scripts/build-communities.js
 *
 * 两条硬约定（改这里前先看 docs/cloud-collections.md §0 一期查询策略）：
 *   · 沙箱刻意禁用 aggregate 与 db.GeoPoint，LBS 只能「where 收窄候选集 + 函数内 haversine」。
 *     因此每条记录都带 geo_key = core/location.gridKey(lng, lat)（0.01° ≈ 1.02km²），
 *     定位查询取 3×3 网格 command.in 一次收窄，再在函数内算精确距离。
 *     网格算法必须与 core/location.js、_shared/lib.js 同源，所以这里直接 require 复用。
 *   · distance 是相对「用户当前位置」的动态值，不落库；由服务端收到 lng/lat 时现算。
 */
const fs = require('fs');
const path = require('path');
const loc = require('../core/location');

const ROOT = path.resolve(__dirname, '..');
const CSV = path.join(ROOT, 'docs', '西安-二手房小区数据.csv');
const OUT_CLOUD = path.join(ROOT, 'docs', 'import', 'communities.json');
const OUT_MOCK = path.join(ROOT, 'mock-data', 'communities.js');

/** 每个区县在 mock 子集里的基准配额（20 区县 × 15 = 300） */
const PER_DISTRICT = 15;

/* ==================== CSV 解析 ==================== */

/**
 * RFC4180 风格解析：支持引号包裹、引号内 "" 转义、引号内换行。
 * 源文件的「开发商」等字段确实带换行（如 "单位\n自建"），按行切会错位，必须逐字符走状态机。
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  /* 去 BOM */
  if (text.charCodeAt(0) === 0xFEFF) { text = text.slice(1); }
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      cell += c; i += 1; continue;
    }
    if (c === '"') { quoted = true; i += 1; continue; }
    if (c === ',') { row.push(cell); cell = ''; i += 1; continue; }
    if (c === '\r') { i += 1; continue; }
    if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i += 1; continue; }
    cell += c; i += 1;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function toObjectRows(matrix) {
  const head = matrix[0].map(function (h) { return h.trim(); });
  const out = [];
  for (let i = 1; i < matrix.length; i++) {
    const line = matrix[i];
    if (!line.length || (line.length === 1 && !line[0].trim())) { continue; }
    const o = {};
    for (let j = 0; j < head.length; j++) { o[head[j]] = (line[j] === undefined ? '' : line[j]).trim(); }
    out.push(o);
  }
  return out;
}

/* ==================== 字段裁剪 ==================== */

function num(v) {
  const n = Number(String(v === undefined || v === null ? '' : v).replace(/,/g, ''));
  return isNaN(n) ? 0 : n;
}

/** 小区标签 / 物业类型集合 是 JSON 字符串数组（如 "["1号线等"]"），解析失败给空数组 */
function arr(v) {
  const s = String(v || '').trim();
  if (!s) { return []; }
  try {
    const p = JSON.parse(s);
    return Array.isArray(p) ? p.map(function (x) { return String(x).trim(); }).filter(Boolean) : [];
  } catch (e) { return []; }
}

/** CSV 行 → communities 文档（45 列裁到 19 个业务字段，geo_key 用 core/location.gridKey 生成） */
function toDoc(r) {
  const lng = num(r['经度']);
  const lat = num(r['纬度']);
  return {
    id: String(r['小区编号'] || ''),
    name: String(r['小区名称'] || ''),
    district: String(r['区县名称'] || ''),
    biz_area: String(r['商圈名称'] || ''),
    address: String(r['小区地址'] || ''),
    lng: lng,
    lat: lat,
    geo_key: loc.gridKey(lng, lat),
    pinyin: String(r['小区拼音名称'] || ''),
    households: num(r['总户数']),
    build_type: String(r['建筑类型'] || ''),
    build_year: String(r['竣工时间'] || ''),
    green_rate: num(r['绿化率']),
    property_fee: num(r['物业费']),
    property_company: String(r['物业公司'] || ''),
    price: num(r['房价']),
    score: num(r['综合评分']),
    on_sale: num(r['在售数量']),
    tags: arr(r['小区标签']),
    create_time: 0,
    update_time: 0
  };
}

/* ==================== 主流程 ==================== */

/** 默认排序：评分高 → 户数多 → id 稳定，mock 与 cloud 逐行同算法 */
function byRank(a, b) {
  if (b.score !== a.score) { return b.score - a.score; }
  if (b.households !== a.households) { return b.households - a.households; }
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

function pickSubset(docs) {
  const groups = {};
  docs.forEach(function (d) {
    const k = d.district || '未知';
    if (!groups[k]) { groups[k] = []; }
    groups[k].push(d);
  });
  const names = Object.keys(groups).sort(function (a, b) { return groups[b].length - groups[a].length; });
  names.forEach(function (n) { groups[n].sort(byRank); });

  const picked = [];
  const take = {};
  names.forEach(function (n) {
    take[n] = Math.min(PER_DISTRICT, groups[n].length);
    picked.push.apply(picked, groups[n].slice(0, take[n]));
  });
  /* 小区县不足配额时，把余额按区县规模补给大区，凑满 20 × PER_DISTRICT */
  let guard = 0;
  while (picked.length < PER_DISTRICT * names.length && guard < 10000) {
    guard += 1;
    let grew = false;
    for (let i = 0; i < names.length && picked.length < PER_DISTRICT * names.length; i++) {
      const n = names[i];
      if (take[n] < groups[n].length) {
        picked.push(groups[n][take[n]]);
        take[n] += 1;
        grew = true;
      }
    }
    if (!grew) { break; }
  }
  return { list: picked.sort(byRank), districts: names, groups: groups };
}

function main() {
  if (!fs.existsSync(CSV)) {
    console.error('[build-communities] 找不到源文件：' + CSV);
    process.exit(1);
  }
  const text = fs.readFileSync(CSV, 'utf8');
  const raw = toObjectRows(parseCsv(text)).map(toDoc);

  /*
   * 数据体检：编号唯一 / 名称非空 是硬要求（失败即退出）；
   * 坐标越界（源数据里混进了个别外地小区，如 1853065 落在福建）只剔除并报告，
   * 因为 geo_key 网格与 haversine 都依赖坐标，留着会污染定位结果。
   */
  const seen = {};
  const fatal = [];
  const dropped = [];
  const docs = [];
  raw.forEach(function (d) {
    if (!d.id) { fatal.push('缺编号：' + d.name); return; }
    if (seen[d.id]) { fatal.push('编号重复：' + d.id); return; }
    if (!d.name) { fatal.push('缺名称：' + d.id); return; }
    seen[d.id] = true;
    if (!(d.lng > 105 && d.lng < 112 && d.lat > 33 && d.lat < 36)) {
      dropped.push(d.id + ' ' + d.name + '（' + d.district + '）' + d.lng + ',' + d.lat);
      return;
    }
    docs.push(d);
  });
  if (fatal.length) {
    console.error('[build-communities] 源数据体检未通过（前 10 条）：');
    fatal.slice(0, 10).forEach(function (m) { console.error('  - ' + m); });
    process.exit(1);
  }
  if (dropped.length) {
    console.warn('[build-communities] 剔除坐标越界 ' + dropped.length + ' 条（非西安范围）：');
    dropped.slice(0, 5).forEach(function (m) { console.warn('  - ' + m); });
  }

  const sub = pickSubset(docs);

  /* 默认小区：取碑林区（钟楼一带，全城最中心）排名第一的，登录兜底 community_id 与 mock 坐标原点都用它 */
  const prefer = sub.groups['碑林'] || sub.groups['雁塔'] || sub.list;
  const def = prefer[0];
  if (!def) {
    console.error('[build-communities] 无法确定默认小区');
    process.exit(1);
  }

  /* ---- 产物 1：云端全量导入文件（JSON Lines） ---- */
  /*
   * _id 显式写成小区编号：lib.pub() 会把 _id 映射成 id 并覆盖同名字段，
   * 若让云数据库自动生成随机 _id，导入后所有小区的 id 都会变成随机串，
   * community_id 就对不上源数据了。同时 lib.getOne('communities', id) 也依赖 _id === id。
   */
  const stamp = Date.now();
  fs.mkdirSync(path.dirname(OUT_CLOUD), { recursive: true });
  const lines = docs.map(function (d) {
    return JSON.stringify(Object.assign({ _id: d.id }, d, { create_time: stamp, update_time: stamp }));
  });
  fs.writeFileSync(OUT_CLOUD, lines.join('\n') + '\n', 'utf8');

  /* ---- 产物 2：mock 子集 ---- */
  const header = [
    '/**',
    ' * 小区主数据（mock 演示子集）—— 由 scripts/build-communities.js 自动生成，请勿手改',
    ' *',
    ' * 事实源：docs/西安-二手房小区数据.csv（' + docs.length + ' 条，' + sub.districts.length + ' 区县）',
    ' * 本文件只带 ' + sub.list.length + ' 条子集（每区县取评分/户数靠前的若干条），',
    ' * 原因是小程序主包上限 2MB，全量裁字段后约 900KB 装不下。',
    ' * 云端全量数据见 docs/import/communities.json（云控制台导入 communities 集合）。',
    ' *',
    ' * 字段口径与 docs/cloud-collections.md §2.4 一致；distance 不落库，由服务端按入参经纬度现算。',
    ' */',
    ''
  ].join('\n');
  const listSrc = '[\n' + sub.list.map(function (d) { return '  ' + JSON.stringify(d); }).join(',\n') + '\n]';
  /* 原点纬度下每经度的公里数：111.32 × cos(lat)，seed.js 的 at() 靠它把「公里偏移」换成经度偏移 */
  const kmLng = +(111.32 * Math.cos(def.lat * Math.PI / 180)).toFixed(1);
  const body = [
    'const LIST = ' + listSrc + ';',
    '',
    '/** 默认小区：登录/发布兜底 community_id，与 _shared/enums.js DEFAULT_COMMUNITY_ID 保持一致 */',
    'const DEFAULT_ID = ' + JSON.stringify(def.id) + ';',
    '',
    '/** mock 种子坐标原点：取默认小区位置，让 LBS 演示有真实近邻可返回 */',
    'const CENTER = { longitude: ' + def.lng + ', latitude: ' + def.lat + ' };',
    '',
    '/** 原点纬度下每纬度/每经度约多少 km（mock-data/seed.js 的 at() 按公里偏移生成坐标用） */',
    'const KM_LAT = 111.0;',
    'const KM_LNG = ' + kmLng + ';',
    '',
    '/** 全部区县名，后台筛选与注册选择器用 */',
    'const DISTRICTS = ' + JSON.stringify(sub.districts) + ';',
    '',
    'module.exports = {',
    '  LIST: LIST,',
    '  DEFAULT_ID: DEFAULT_ID,',
    '  CENTER: CENTER,',
    '  KM_LAT: KM_LAT,',
    '  KM_LNG: KM_LNG,',
    '  DISTRICTS: DISTRICTS',
    '};',
    ''
  ].join('\n');
  fs.writeFileSync(OUT_MOCK, header + body, 'utf8');

  /* ---- 报告 ---- */
  console.log('[build-communities] 源数据 ' + docs.length + ' 条 / ' + sub.districts.length + ' 区县');
  console.log('[build-communities] 云端导入 → ' + path.relative(ROOT, OUT_CLOUD) + '  (' +
    (fs.statSync(OUT_CLOUD).size / 1024).toFixed(0) + ' KB)');
  console.log('[build-communities] mock 子集 → ' + path.relative(ROOT, OUT_MOCK) + '  ' + sub.list.length + ' 条 (' +
    (fs.statSync(OUT_MOCK).size / 1024).toFixed(0) + ' KB)');
  console.log('[build-communities] 默认小区 ' + def.id + ' ' + def.name + '（' + def.district + '） ' + def.lng + ',' + def.lat);
  console.log('[build-communities] 区县配额：' + sub.districts.map(function (n) {
    return n + ' ' + sub.groups[n].length + '→' + sub.list.filter(function (x) { return x.district === n; }).length;
  }).join('，'));
}

if (require.main === module) { main(); }

module.exports = { parseCsv: parseCsv, toDoc: toDoc, byRank: byRank };
