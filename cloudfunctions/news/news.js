/**
 * 云函数 news —— 社区资讯 handler
 *
 * news 集合行结构：
 *   cat        分类（NEWS_CATS：商家/街道/物业/政府/停车场/公厕/加油站）
 *   title      标题
 *   summary    摘要（卡片行展示；用户投稿缺省取正文前 60 字）
 *   content    正文
 *   source     来源标注（「街道发布」/「邻居提供」等，P9 资讯管理要求）
 *   cover      封面图（可空）
 *   address / longitude / latitude   位置（P3 news-detail「一键导航」用，可空）
 *   status     draft 草稿 / pending 待人工复核 / published 已发布 / rejected 已驳回
 *   audit_status / reject_reason     审核留痕（仅用户投稿链路使用）
 *   comms      可见小区数组，空表示全部小区（判定走 lib.inComm）
 *   view_count 浏览数
 *
 * 双写入链路（刻意分开，不共用一个 create）：
 *   · 管理端 create/update：后台录入，status 只取 draft / published，不跑机审
 *     （录入人就是审核人，dev-plan-v2 P9 资讯管理的语义）；
 *   · 用户 submit：UGC，必须先审后发 —— 过 _shared/risk.js 机器初审后落 status=pending，
 *     等后台人工核实通过才 published（资讯发布权只在管理员 / 后台配置）；
 *     命中违禁 → rejected 落库留档后抛 RISK_BLOCKED，不挂人工复核队列；
 *     reject_reason 由服务端算，客户端声明的一律丢弃。
 *     人工处置走 review/newsAudit.js 的 news.listPendingAudit / news.audit。
 *     投稿当场不发柚币，near_info 统一在人工核实通过时经规则引擎发放（ref_id 幂等）。
 *
 * P8 周边信息表单：submit 传 info_type 时走 NEARBY_TYPES 白名单 → NEARBY_TO_CAT
 * 映射出 cat，附带 hours/fee/tel/images（≤6）四字段；仅传 cat 的旧链路保持兼容。
 */
const lib = require('./lib');
const risk = require('./risk');

const CODE = lib.CODE;
const ENUMS = lib.ENUMS;
const LIMITS = lib.LIMITS;

const TITLE_MAX = 60;
const SUMMARY_MAX = 120;
const CONTENT_MAX = 5000;
const SOURCE_MAX = 30;
const USER_SUBMIT_SOURCE = '邻居提供';

/** 混合媒体规范化：media 优先，旧 images 字符串数组兼容 */
function normMedia(raw, legacy) {
  const list = Array.isArray(raw) ? raw : [];
  const source = list.length ? list : [].concat(legacy || []);
  const seen = {};
  const media = [];
  source.forEach(function (m) {
    if (media.length >= 9) return;
    let type = 'image';
    let url = '';
    let poster = '';
    let w = 0;
    let h = 0;
    let duration = 0;
    if (typeof m === 'string') {
      url = m;
    } else if (m && typeof m === 'object') {
      type = m.type === 'video' ? 'video' : 'image';
      url = m.url;
      poster = m.poster;
      w = m.w;
      h = m.h;
      duration = m.duration;
    }
    url = String(url || '').trim().slice(0, 500);
    if (!url || seen[url]) return;
    seen[url] = true;
    const item = { type: type, url: url };
    const nw = Number(w) || 0;
    const nh = Number(h) || 0;
    if (nw > 0 && nh > 0) { item.w = nw; item.h = nh; }
    if (type === 'video') {
      item.poster = String(poster || '').trim().slice(0, 500);
      item.duration = Number(duration) || 0;
    }
    media.push(item);
  });
  return {
    media: media,
    images: media.filter(function (m) { return m.type === 'image'; }).map(function (m) { return m.url; })
  };
}

/** 资讯封面：首项图片用图片地址，首项视频用首帧 poster（没有则为空） */
function coverOf(media, fallback) {
  const first = media[0];
  if (!first) { return String(fallback || '').trim(); }
  return first.type === 'video' ? (first.poster || '') : first.url;
}

/** 标题/分类/正文的基础校验，返回清洗后的文本字段（两条写入链路共用） */
function validateText(data) {
  const cat = String(data.cat || '').trim();
  if (ENUMS.NEWS_CATS.indexOf(cat) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '分类必须是 ' + ENUMS.NEWS_CATS.join(' / '));
  }
  const title = String(data.title || '').trim();
  if (!title) { throw lib.biz(CODE.PARAM_INVALID, '请填写标题'); }
  if (title.length > TITLE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '标题不超过 ' + TITLE_MAX + ' 字');
  }
  const content = String(data.content || '').trim();
  if (!content) { throw lib.biz(CODE.PARAM_INVALID, '请填写正文'); }
  if (content.length > CONTENT_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '正文不超过 ' + CONTENT_MAX + ' 字');
  }
  const rawCount = (Array.isArray(data.media) && data.media.length)
    ? data.media.length : [].concat(data.images || []).length;
  if (rawCount > 9) { throw lib.biz(CODE.PARAM_INVALID, '图片/视频最多 9 个'); }
  /* 混合媒体（≤9）：cover 保持兼容 —— 有媒体时 cover 对齐首项（视频取首帧） */
  const pack = normMedia(data.media, data.images);
  return {
    cat: cat,
    title: title,
    summary: String(data.summary || '').trim().slice(0, SUMMARY_MAX) || content.slice(0, 60),
    content: content,
    source: String(data.source || '').trim().slice(0, SOURCE_MAX),
    images: pack.images,
    media: pack.media,
    cover: coverOf(pack.media, data.cover),
    address: String(data.address || '').trim().slice(0, 60),
    longitude: data.longitude,
    latitude: data.latitude,
    comms: lib.normComms(data.comms)
  };
}

/** 用户投稿机器初审。与 post 的 machineAudit 同词库（_shared/risk.js） */
function machineAudit(data) {
  const check = risk.checkPublish({
    title: data.title,
    summary: data.summary,
    content: data.content,
    address: data.address
  });
  if (!check.pass) { return { pass: false, reason: check.reason }; }
  return { pass: true, reason: '' };
}

/** 违禁拦截文案（后台 text_forbidden 可配，缺省回落 _shared/risk.js 兜底文案） */
async function forbiddenTipBiz() {
  return lib.biz(CODE.RISK_BLOCKED,
    risk.forbiddenTip(await lib.getConfig('text_forbidden', '')));
}

/* ==================== 读 ==================== */

/** 已发布资讯。参数：query { cat, longitude, latitude, radius, kw, page, pageSize } */
async function list(ctx) {
  const q = ctx.event.query || {};
  const where = { status: 'published' };
  if (q.cat) { where.cat = String(q.cat); }
  const rows = await lib.findAll('news', where, { field: 'create_time', dir: 'desc' });
  /* 全站 3 公里曝光：不再按小区隔离；无坐标的存量资讯放行 */
  const center = await lib.centerOf(q);
  let visible = lib.filterNearby(rows, center, { radius: q.radius });
  /* 关键词搜索（首页搜索页）：标题 / 摘要 / 正文命中 */
  const kw = String(q.kw || '').trim().toLowerCase();
  if (kw) {
    visible = visible.filter(function (n) {
      return String(n.title || '').toLowerCase().indexOf(kw) > -1 ||
        String(n.summary || '').toLowerCase().indexOf(kw) > -1 ||
        String(n.content || '').toLowerCase().indexOf(kw) > -1;
    });
  }
  const res = lib.paginate(visible, q.page, q.pageSize);
  res.list = await lib.hydrateAuthors(res.list);
  return res;
}

/** 资讯详情。参数：id（浏览数 +1，与 post.detail 同款容错） */
async function detail(ctx) {
  const id = String(ctx.event.id || '').trim();
  const row = await lib.getOne('news', id);
  if (!row || row.status !== 'published') {
    throw lib.biz(CODE.NOT_FOUND, '资讯不存在或已下架');
  }
  try {
    await lib.inc('news', id, 'view_count', 1);
  } catch (e) {
    console.error('[cloud] 资讯浏览数自增失败', id, e && e.message);
  }
  await lib.hydrateAuthors([row]);
  return Object.assign({}, row, { view_count: (row.view_count || 0) + 1 });
}

/**
 * 我提供的周边信息（P7 my-nearby 页）。参数：query { page, pageSize }。
 * 当前登录者全部状态的投稿列表（含 pending / rejected），带状态文案与提交时间。
 * 与 mock/news.js listMine 同形（status_text 映射一致）。
 */
async function listMine(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const STATUS_TEXT = {
    draft: '草稿',
    pending: '待人工复核',
    published: '已发布',
    rejected: '未通过'
  };
  const rows = await lib.findAll('news', { user_id: me.id }, { field: 'create_time', dir: 'desc' });
  const res = lib.paginate(rows, q.page || 1, q.pageSize || lib.LIMITS.PAGE_SIZE);
  res.list = res.list.map(function (n) {
    return {
      id: n.id,
      cat: n.cat,
      title: n.title,
      summary: n.summary || '',
      status: n.status,
      status_text: STATUS_TEXT[n.status] || n.status,
      reject_reason: n.reject_reason || '',
      view_count: Number(n.view_count) || 0,
      time_text: lib.formatTime(n.create_time)
    };
  });
  return res;
}

/* ==================== 写（用户投稿） ==================== */

/** 用户投稿「我来提供」。参数：payload { cat, title, content, address, longitude, latitude }，P8 加 { info_type, hours, fee, tel, images } */
async function submit(ctx) {
  const me = await ctx.needPublishable();
  const input = Object.assign({}, ctx.event.payload || {});
  let extra = {};
  /* 兼容旧版客户端：传 info_type（NEARBY_TYPES 白名单）时走映射生成 cat。
     新版表单直接传 cat（与资讯栏 NEWS_CATS 同一套标签），不进此分支，
     两套标签不一致导致的映射错配就此消除。 */
  const infoType = String(input.info_type || '').trim();
  if (infoType) {
    if (ENUMS.NEARBY_TYPES.indexOf(infoType) === -1) {
      throw lib.biz(CODE.PARAM_INVALID, '信息类型必须是 ' + ENUMS.NEARBY_TYPES.join(' / '));
    }
    input.cat = ENUMS.NEARBY_TO_CAT[infoType];
  }
  /* 周边信息扩展字段统一校验：与是否经过 info_type 映射无关 */
  const hours = String(input.hours || '').trim();
  if (hours.length > LIMITS.NEARBY_HOURS_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '营业/开放时间不超过 ' + LIMITS.NEARBY_HOURS_MAX + ' 字');
  }
  const fee = String(input.fee || '').trim();
  if (fee.length > LIMITS.NEARBY_FEE_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '价格/费用不超过 ' + LIMITS.NEARBY_FEE_MAX + ' 字');
  }
  const tel = String(input.tel || '').trim();
  if (tel.length > LIMITS.NEARBY_TEL_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '联系电话不超过 ' + LIMITS.NEARBY_TEL_MAX + ' 字');
  }
  const mediaCount = (Array.isArray(input.media) && input.media.length)
    ? input.media.length : [].concat(input.images || []).length;
  if (mediaCount > LIMITS.NEARBY_IMAGES_MAX) {
    throw lib.biz(CODE.PARAM_INVALID, '现场图片/视频最多 ' + LIMITS.NEARBY_IMAGES_MAX + ' 个');
  }
  /* info_type 仅在旧版客户端显式传入时落库（来源标记）；新版直传 cat，
     不带 info_type，my-nearby 走 cat_text 兜底显示，两边口径一致 */
  extra = { hours: hours, fee: fee, tel: tel };
  if (infoType) extra.info_type = infoType;
  const data = validateText(input);

  const audit = machineAudit(data);
  /* 本地词库通过后，再过微信内容安全（msgSecCheck v2）；命中或接口异常都拦截 */
  if (audit.pass) {
    await lib.safeTextOrThrow(
      [data.title, data.summary, data.content, data.address].join('\n'), ctx.openid, 3);
  }
  /* 先审后发：资讯只由管理员 / 后台发布。用户投稿机器初审通过 → pending 等人工核实，
     核实通过才 published；命中违禁 → rejected 落库留档并当场拦截（不进入人工队列）。 */
  const row = Object.assign({}, data, extra, {
    user_id: me.id,
    nickName: me.nickName || '',
    source: data.source || USER_SUBMIT_SOURCE,
    status: audit.pass ? 'pending' : 'rejected',
    audit_status: audit.pass ? ENUMS.AUDIT_STATUS.PENDING : ENUMS.AUDIT_STATUS.MACHINE_REJECT,
    reject_reason: audit.reason,
    comms: data.comms.length ? data.comms : (me.community_id ? [me.community_id] : []),
    view_count: 0
  });

  const created = await lib.add('news', row, {
    id: lib.genId('NEWS'),
    openid: ctx.openid
  });
  await lib.audit(ctx, 'news.submit', created, { cat: created.cat, status: created.status });

  if (!audit.pass) { throw await forbiddenTipBiz(); }
  /* 投稿不再当场发奖：near_info 统一在 review/newsAudit.js 人工核实通过时
     经规则引擎发放（ref_id='news_'+id 幂等），避免「未发布先发币」。 */
  return Object.assign({}, created, { rewarded: false });
}

/* ==================== 写（管理端） ==================== */

/** 全部资讯（含草稿/待审/驳回）。参数：query { cat, status, page, pageSize } */
async function listAll(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};
  const where = {};
  if (q.cat) { where.cat = String(q.cat); }
  if (q.status) { where.status = String(q.status); }
  const rows = await lib.findAll('news', where, { field: 'create_time', dir: 'desc' });
  return lib.paginate(rows, q.page, q.pageSize);
}

/** 后台录入。参数：payload { ..., status: draft|published } */
async function create(ctx) {
  const me = await ctx.needAdmin();
  const data = validateText(ctx.event.payload || {});
  const status = String((ctx.event.payload || {}).status || 'draft');
  if (['draft', 'published'].indexOf(status) === -1) {
    throw lib.biz(CODE.PARAM_INVALID, '后台录入状态只能是 draft / published');
  }
  const row = Object.assign({}, data, {
    user_id: me.id,
    status: status,
    audit_status: ENUMS.AUDIT_STATUS.PASS,
    reject_reason: '',
    view_count: 0
  });
  const created = await lib.add('news', row, {
    id: lib.genId('NEWS'),
    openid: ctx.openid
  });
  await lib.audit(ctx, 'news.create', created, { cat: created.cat, status: created.status });
  return created;
}

/** 编辑 / 上下架。参数：id + payload（部分字段，status 可切 draft/published） */
async function update(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const before = await lib.getOne('news', id);
  if (!before) { throw lib.biz(CODE.NOT_FOUND, '资讯不存在'); }

  const payload = ctx.event.payload || {};
  const merged = validateText(Object.assign({}, before, payload));
  if (payload.status !== undefined) {
    if (['draft', 'published'].indexOf(payload.status) === -1) {
      throw lib.biz(CODE.PARAM_INVALID, '状态只能是 draft / published');
    }
    merged.status = payload.status;
  } else {
    merged.status = before.status;
  }
  merged.audit_status = before.audit_status;
  merged.reject_reason = before.reject_reason;

  const updated = await lib.patch('news', id, merged);
  await lib.audit(ctx, 'news.update', updated, { cat: updated.cat, status: updated.status });
  return updated;
}

/** 删除。参数：id */
async function remove(ctx) {
  await ctx.needAdmin();
  const id = String(ctx.event.id || '').trim();
  const before = await lib.getOne('news', id);
  if (!before) { throw lib.biz(CODE.NOT_FOUND, '资讯不存在'); }
  await lib.remove('news', id);
  await lib.audit(ctx, 'news.remove', before, { cat: before.cat, title: before.title });
  return { id: id };
}

module.exports = lib.mount({
  'news.list': list,
  'news.detail': detail,
  'news.listMine': listMine,
  'news.submit': submit,
  'news.listAll': listAll,
  'news.create': create,
  'news.update': update,
  'news.remove': remove
});
