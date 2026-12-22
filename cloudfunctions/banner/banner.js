/**
 * 云函数 banner —— 轮播位 handler
 *
 * banners 集合行结构（dev-plan-v2 P9 Banner 配置 panel）：
 *   pos      投放位：home / swap / dazi（BANNER_POS）
 *   title    主标题（必）
 *   sub      副标题
 *   images   图片数组（可选，最多 9 张；前端默认首张做 banner 背景图，点进去看全部）
 *   type     跳转类型：none 仅展示 / page 跳页面 / video 视频（BANNER_TYPES）
 *   url      type=page 时的目标页面路径
 *   video    type=video 时的视频地址
 *   sort     排序值，小的在前
 *   status   online 上线 / offline 下线
 *   comms    投放小区数组，空表示全部小区（dev-plan-v2 §2.3，判定走 lib.inComm）
 *
 * 配置类内容没有 UGC，不做机审；写操作全部 needAdmin + audit。
 * 小区过滤在内存里做（where 不支持数组谓词），与 post 列表的一期查询策略一致。
 */
const lib = require('./lib');

const CODE = lib.CODE;
const ENUMS = lib.ENUMS;

const TITLE_MAX = 30;
const SUB_MAX = 60;
const URL_MAX = 200;
const IMG_MAX = 9;
const IMG_URL_MAX = URL_MAX;

function bySortAsc(a, b) {
  const d = (Number(a.sort) || 0) - (Number(b.sort) || 0);
  return d !== 0 ? d : (Number(b.create_time) || 0) - (Number(a.create_time) || 0);
}

/** 规范化 images 数组：过滤空串、去重、限 9 张、每张限长 */
function normImages(raw) {
  const seen = {};
  const out = [];
  const list = Array.isArray(raw) ? raw : [];
  for (let i = 0; i < list.length && out.length < IMG_MAX; i++) {
    const s = String(list[i] || '').trim().slice(0, IMG_URL_MAX);
    if (!s || seen[s]) continue;
    seen[s] = true;
    out.push(s);
  }
  return out;
}

/** 合并后的完整行校验（create 与 update 共用：update 先 merge 再验） */
function validate(row) {
  const pos = String(row.pos || '').trim();
  if (ENUMS.BANNER_POS.indexOf(pos) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '投放位必须是 ' + ENUMS.BANNER_POS.join(' / '));
  }
  const title = String(row.title || '').trim();
  if (!title) { throw lib.biz(CODE.PARAM_INVALID, '请填写主标题'); }
  if (title.length > TITLE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '主标题不超过 ' + TITLE_MAX + ' 字');
  }
  const type = String(row.type || 'none').trim();
  if (ENUMS.BANNER_TYPES.indexOf(type) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '跳转类型必须是 ' + ENUMS.BANNER_TYPES.join(' / '));
  }
  const url = String(row.url || '').trim();
  const video = String(row.video || '').trim();
  if (type === 'page' && !url) { throw lib.biz(CODE.PARAM_INVALID, '跳页面时必须填写页面路径'); }
  if (type === 'video' && !video) { throw lib.biz(CODE.PARAM_INVALID, '视频类型必须填写视频地址'); }

  return {
    pos: pos,
    title: title,
    sub: String(row.sub || '').trim().slice(0, SUB_MAX),
    images: normImages(row.images),
    type: type,
    url: url.slice(0, URL_MAX),
    video: video.slice(0, URL_MAX),
    sort: parseInt(row.sort, 10) || 0,
    status: row.status === 'offline' ? 'offline' : 'online',
    comms: lib.normComms(row.comms)
  };
}

/* ==================== 读 ==================== */

/** 线上 banner。参数：query { pos, community_id } */
async function list(ctx) {
  const q = ctx.event.query || {};
  const pos = String(q.pos || '').trim();
  if (ENUMS.BANNER_POS.indexOf(pos) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '缺少合法的投放位 pos');
  }
  const rows = await lib.findAll('banners', { pos: pos, status: 'online' });
  return lib.filterComm(rows, q.community_id).sort(bySortAsc);
}

/** 全部 banner（含下线）。参数：query { pos } */
async function listAll(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const where = {};
  if (q.pos) { where.pos = String(q.pos); }
  const rows = await lib.findAll('banners', where);
  return rows.sort(bySortAsc);
}

/* ==================== 写（管理端） ==================== */

/** 新增。参数：payload { pos, title, sub, type, url, video, sort, status, comms } */
async function create(ctx) {
  await ctx.needAdmin();
  const row = validate(ctx.event.payload || {});
  const created = await lib.add('banners', row, {
    id: lib.genId('BNR'),
    openid: ctx.openid
  });
  await lib.audit(ctx, 'banner.create', created, { pos: created.pos, title: created.title });
  return created;
}

/** 编辑 / 上下线。参数：id + payload（部分字段） */
async function update(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const before = await lib.getOne('banners', id);
  if (!before) { throw lib.biz(CODE.NOT_FOUND, 'banner 不存在'); }

  const merged = validate(Object.assign({}, before, ctx.event.payload || {}));
  const updated = await lib.patch('banners', id, merged);
  await lib.audit(ctx, 'banner.update', updated, { pos: updated.pos, status: updated.status });
  return updated;
}

/** 删除。参数：id */
async function remove(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const before = await lib.getOne('banners', id);
  if (!before) { throw lib.biz(CODE.NOT_FOUND, 'banner 不存在'); }
  await lib.remove('banners', id);
  await lib.audit(ctx, 'banner.remove', before, { pos: before.pos, title: before.title });
  return { id: id };
}

module.exports = lib.mount({
  'banner.list': list,
  'banner.listAll': listAll,
  'banner.create': create,
  'banner.update': update,
  'banner.remove': remove
});
