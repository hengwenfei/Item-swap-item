/**
 * Mock 社区资讯数据源（P3）
 * 对应表：news → tbl_news
 * 与 cloud 侧 news 云函数的 list / detail / submit 同形。
 * 用户投稿：先审后发 —— 机审通过 → status=pending 等后台人工核实，
 * 核实通过才 published（资讯发布权只在管理员 / 后台配置）；命中违禁 → rejected 留档拦截。
 * 管理端 listAll/create/update/remove 是 P9 资讯管理的云函数自有 action，mock 侧不提供。
 *
 * P8 周边信息链路（publish-nearby 7 类表单）：
 *   · submit 传 info_type 时走 NEARBY_TYPES 白名单 → NEARBY_TO_CAT 映射出 cat，
 *     附带 hours/fee/tel/images（≤6）四字段；仅传 cat 的旧链路保持兼容。
 *   · 投稿当场不发柚币；near_info 统一在 audit(pass) 人工核实通过时经规则引擎发放
 *     （ref_id='news_'+id 幂等）；命中违禁 → rejected 落库留档 + RISK_BLOCKED 拦截。
 *   · listPendingAudit / audit 是 review 人工处置队列的 mock 侧落点：
 *     核实通过 → status=published；驳回 → status=rejected + reject_reason 必填。
 */
const db = require('./db');
const r = require('./resp');
const util = require('../../core/util');
const config = require('../../core/config');
const store = require('../../core/store');
const risk = require('../../core/risk');
const location = require('../../core/location');
const userMock = require('./user');
const rules = require('./rules');

const T = db.TABLE;

const TITLE_MAX = 60;
const CONTENT_MAX = 5000;
const SOURCE_MAX = 30;
const USER_SUBMIT_SOURCE = '邻居提供';

/**
 * 社区活动样例（只读补位数据）。
 * 活动发布链路尚未接入（NEWS_CATS 不含「活动」），首页「社区活动」段与全局搜索
 * 需要可演示数据；仅在 mock 列表 / 详情中按 cat='活动' 参与查询，
 * list/detail 的入参与返回结构保持不变。
 */
const ACTIVITY_SAMPLES = [
  {
    id: 'N2001',
    cat: '活动',
    title: '柚安觅公益课第一期 · 和孩子一起读懂情绪',
    summary: '11 月 22 日上午，社区活动室开讲，20 组邻居家庭一起聊聊孩子的情绪。',
    content: '11 月 22 日上午，柚安觅公益课第一期在社区活动室开讲。这一期我们请来了从事儿童教育 12 年的宋老师，和 20 组邻居家庭一起聊聊「孩子发脾气时，家长可以先做什么」。公益课全程免费，只面向本小区业主开放，每期 20 组家庭，先报先得。',
    source: '柚安觅官方',
    cover: '',
    images: [],
    address: '社区活动室',
    date: '11-22',
    emoji: '🎨',
    bg: '#EAF6EF',
    status: 'published',
    audit_status: 'pass',
    reject_reason: '',
    comms: [],
    view_count: 86,
    create_time: Date.now() - 3 * 3600 * 1000,
    update_time: Date.now() - 3 * 3600 * 1000
  },
  {
    id: 'N2002',
    cat: '活动',
    title: '周末邻里二手市集 · 广场开摆啦',
    summary: '11 月 29 日 10:00-16:00，家里闲置的绘本、小家电、婴儿车都能拿来换一换。',
    content: '家里闲置的绘本、小家电、婴儿车，与其放在阳台吃灰，不如周末拿到广场上，和邻居换一换。11 月 29 日 10:00-16:00，社区中央广场，柚安觅邻里二手市集第一期开摆。摊主免费报名，平台提供摊位牌和价签纸；不卖钱也可以，标注「免费送」或「可交换」都行。',
    source: '柚安觅官方',
    cover: '',
    images: [],
    address: '社区中央广场',
    date: '11-29',
    emoji: '🧺',
    bg: '#EAF6EF',
    status: 'published',
    audit_status: 'pass',
    reject_reason: '',
    comms: [],
    view_count: 64,
    create_time: Date.now() - 26 * 3600 * 1000,
    update_time: Date.now() - 26 * 3600 * 1000
  },
  {
    id: 'N2003',
    cat: '活动',
    title: '社区公益志愿者招募 · 4 个岗位等你来',
    summary: '公益课助教、市集协助、长辈探访、资讯校对，时间灵活，服务时长计入热心邻居榜。',
    content: '想让小区更热闹一点？柚安觅社区公益志愿者长期招募，这一期开放 4 个岗位：公益课助教、市集现场协助、独居长辈定期探访、社区资讯校对。每次服务 2-3 小时，时间可按自己的空闲灵活选择。服务时长会记入热心邻居榜，也可累积柚币兑换社区定制好礼。',
    source: '柚安觅官方',
    cover: '',
    images: [],
    address: '社区服务中心',
    date: '12-06',
    emoji: '🤝',
    bg: '#EAF6EF',
    status: 'published',
    audit_status: 'pass',
    reject_reason: '',
    comms: [],
    view_count: 42,
    create_time: Date.now() - 50 * 3600 * 1000,
    update_time: Date.now() - 50 * 3600 * 1000
  }
];

/** 活动样例按 id 查找（详情兜底：样例未落库，只读返回） */
function findActivity(id) {
  return ACTIVITY_SAMPLES.filter(function (n) { return String(n.id) === String(id); })[0] || null;
}

/** 当前登录用户（mock 无服务端身份，「当前登录者」取 store 当前用户） */
function meUser() {
  const id = store.getUserId();
  return id ? db.find(T.USER, id) : null;
}

/** 发布前置校验，与 cloud ctx.needPublishable 同义：登录 + 模块开关 + 生效管控 */
function needPublishable() {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  if (String(store.cfg('module_switch', '1')) === '0') {
    return r.fail(r.CODE.MODULE_CLOSED);
  }
  return userMock.checkControl(me.id).then(function (res) {
    if (res.data && res.data.blocked) {
      return r.fail(r.CODE.CONTROLLED, res.data.reason || '');
    }
    return r.ok(me);
  });
}

/** 混合媒体规范化（与 cloud news.js normMedia 同义） */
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

/** 资讯封面：首项图片取图片地址，首项视频取首帧 poster */
function coverOf(media, fallback) {
  const first = media[0];
  if (!first) { return String(fallback || '').trim(); }
  return first.type === 'video' ? (first.poster || '') : first.url;
}

/** 标题/分类/正文基础校验，与 cloud news.js validateText 同义。同步返回 Res 对象（util.ok/fail） */
function validateText(data) {
  const cat = String(data.cat || '').trim();
  if (config.NEWS_CATS.indexOf(cat) === -1) {
    return util.fail(r.CODE.PARAM_INVALID, '分类必须是 ' + config.NEWS_CATS.join(' / '));
  }
  const title = String(data.title || '').trim();
  if (!title) return util.fail(r.CODE.PARAM_INVALID, '请填写标题');
  if (title.length > TITLE_MAX) return util.fail(r.CODE.PARAM_INVALID, '标题不超过 ' + TITLE_MAX + ' 字');
  const content = String(data.content || '').trim();
  if (!content) return util.fail(r.CODE.PARAM_INVALID, '请填写正文');
  if (content.length > CONTENT_MAX) return util.fail(r.CODE.PARAM_INVALID, '正文不超过 ' + CONTENT_MAX + ' 字');
  const rawCount = (Array.isArray(data.media) && data.media.length)
    ? data.media.length : [].concat(data.images || []).length;
  if (rawCount > 9) return util.fail(r.CODE.PARAM_INVALID, '图片/视频最多 9 个');
  /* 混合媒体（≤9）：cover 对齐首项（视频取首帧），images 继续保留图片地址 */
  const pack = normMedia(data.media, data.images);
  return util.ok({
    cat: cat,
    title: title,
    summary: String(data.summary || '').trim().slice(0, 120) || content.slice(0, 60),
    content: content,
    source: String(data.source || '').trim().slice(0, SOURCE_MAX),
    images: pack.images,
    media: pack.media,
    cover: coverOf(pack.media, data.cover),
    address: String(data.address || '').trim().slice(0, 60),
    longitude: data.longitude,
    latitude: data.latitude
  });
}

/** 已发布资讯。query: { cat, longitude, latitude, radius, kw, page, pageSize }
 *  （全站 3 公里曝光，不再按小区隔离） */
function list(query) {
  const q = query || {};
  let rows = db.filter(T.NEWS, function (n) { return n.status === 'published'; });
  /* 社区活动：mock 侧无活动发布链路，用只读样例补位（cat / kw 过滤口径不变） */
  if (!q.cat || q.cat === '活动') rows = rows.concat(ACTIVITY_SAMPLES);
  if (q.cat) rows = rows.filter(function (n) { return n.cat === String(q.cat); });
  rows.sort(function (a, b) { return b.create_time - a.create_time; });
  /* 全站 3 公里曝光：不再按小区隔离；无坐标的存量资讯放行 */
  let visible = location.filterNearby(rows, q, { radius: q.radius });
  /* 关键词搜索（首页搜索页）：标题 / 摘要 / 正文命中，与 cloud news.js 同口径 */
  const kw = String(q.kw || '').trim().toLowerCase();
  if (kw) {
    visible = visible.filter(function (n) {
      return String(n.title || '').toLowerCase().indexOf(kw) > -1 ||
        String(n.summary || '').toLowerCase().indexOf(kw) > -1 ||
        String(n.content || '').toLowerCase().indexOf(kw) > -1;
    });
  }
  const res = db.paginate(visible, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  db.hydrateAuthors(res.list);
  return r.ok(res);
}

/** 资讯详情：浏览数 +1；未发布 / 已下架一律按不存在处理（与 cloud 同义） */
function detail(id) {
  const row = db.find(T.NEWS, id);
  if (!row) {
    /* 活动样例未落库：命中样例时只读返回（不改服务契约） */
    const sample = findActivity(id);
    if (!sample) return r.fail(r.CODE.NOT_FOUND, '资讯不存在或已下架');
    return r.ok(Object.assign({}, sample, { view_count: (sample.view_count || 0) + 1 }));
  }
  if (row.status !== 'published') {
    return r.fail(r.CODE.NOT_FOUND, '资讯不存在或已下架');
  }
  db.update(T.NEWS, id, { view_count: (row.view_count || 0) + 1 });
  db.hydrateAuthors([row]);
  return r.ok(Object.assign({}, row, { view_count: (row.view_count || 0) + 1 }));
}

/**
 * 我提供的周边信息（P7 my-nearby 页）。query: { page, pageSize }。
 * 当前登录者全部状态的投稿列表（含 pending / rejected），带状态文案与提交时间。
 */
function listMine(query) {
  const me = meUser();
  if (!me) return r.fail(r.CODE.NOT_LOGIN, '请先登录');
  const q = query || {};
  const STATUS_TEXT = {
    draft: '草稿',
    pending: '待人工复核',
    published: '已发布',
    rejected: '未通过'
  };
  const rows = db.filter(T.NEWS, function (n) {
    return String(n.user_id) === String(me.id);
  }).sort(function (a, b) { return b.create_time - a.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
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
      time_text: util.formatTime(n.create_time)
    };
  });
  return r.ok(res);
}

/** 用户投稿「我来提供」。payload: { cat, title, content, address, longitude, latitude }，P8 加 { info_type, hours, fee, tel, images } */
function submit(payload) {
  return needPublishable().then(function (res) {
    if (!res.ok) return res;
    const me = res.data;
    const input = Object.assign({}, payload || {});
    let extra = {};
    /* 兼容旧版客户端：info_type（NEARBY_TYPES 白名单）走映射；新版直接传 cat
       （与资讯栏 NEWS_CATS 同一套标签），两套标签不一致的映射错配就此消除。 */
    const infoType = String(input.info_type || '').trim();
    if (infoType) {
      if (config.NEARBY_TYPES.indexOf(infoType) === -1) {
        return r.fail(r.CODE.PARAM_INVALID, '信息类型必须是 ' + config.NEARBY_TYPES.join(' / '));
      }
      input.cat = config.NEARBY_TO_CAT[infoType];
    }
    /* 周边信息扩展字段统一校验：与是否经过 info_type 映射无关 */
    const hours = String(input.hours || '').trim();
    if (hours.length > config.LIMITS.NEARBY_HOURS_MAX) {
      return r.fail(r.CODE.PARAM_INVALID, '营业/开放时间不超过 ' + config.LIMITS.NEARBY_HOURS_MAX + ' 字');
    }
    const fee = String(input.fee || '').trim();
    if (fee.length > config.LIMITS.NEARBY_FEE_MAX) {
      return r.fail(r.CODE.PARAM_INVALID, '价格/费用不超过 ' + config.LIMITS.NEARBY_FEE_MAX + ' 字');
    }
    const tel = String(input.tel || '').trim();
    if (tel.length > config.LIMITS.NEARBY_TEL_MAX) {
      return r.fail(r.CODE.PARAM_INVALID, '联系电话不超过 ' + config.LIMITS.NEARBY_TEL_MAX + ' 字');
    }
    const mediaCount = (Array.isArray(input.media) && input.media.length)
      ? input.media.length : [].concat(input.images || []).length;
    if (mediaCount > config.LIMITS.NEARBY_IMAGES_MAX) {
      return r.fail(r.CODE.PARAM_INVALID, '现场图片/视频最多 ' + config.LIMITS.NEARBY_IMAGES_MAX + ' 个');
    }
    /* info_type 仅在旧版客户端显式传入时落库；新版直传 cat 不带，my-nearby 走 cat_text 兜底 */
    extra = { hours: hours, fee: fee, tel: tel };
    if (infoType) extra.info_type = infoType;
    const v = validateText(input);
    if (!v.ok) return v;
    const data = v.data;

    const check = risk.checkPublish({
      title: data.title,
      summary: data.summary,
      content: data.content,
      address: data.address
    });
    /* 先审后发：机审通过 → pending 等人工核实；命中 → rejected 落库留档并当场拦截 */
    const row = Object.assign({}, data, extra, {
      user_id: me.id,
      nickName: me.nickName || '',
      source: data.source || USER_SUBMIT_SOURCE,
      status: check.pass ? 'pending' : 'rejected',
      audit_status: check.pass ? config.AUDIT_STATUS.PENDING : config.AUDIT_STATUS.MACHINE_REJECT,
      reject_reason: check.reason,
      comms: me.community_id ? [me.community_id] : [],
      view_count: 0,
      create_time: Date.now(),
      update_time: Date.now()
    });
    row.id = util.genId('NEWS');
    db.insert(T.NEWS, row);

    if (!check.pass) return r.fail(r.CODE.RISK_BLOCKED, risk.forbiddenTip());
    /* 投稿不再当场发奖：near_info 统一在 audit(pass) 人工核实通过时发放，避免未发布先发币 */
    return r.ok(Object.assign({}, row, { rewarded: false }));
  });
}

/* ===================== P8 核实队列与 +5 柚币 ===================== */

/** 审核行状态文案（与 listMine 内联映射同源，抽出来给队列/审核共用） */
function auditDecorate(n) {
  const o = Object.assign({}, n);
  o.status_text = { draft: '草稿', pending: '待人工复核', published: '已发布', rejected: '未通过' }[n.status] || n.status;
  o.time_text = util.formatTime(n.create_time);
  return o;
}

/**
 * 待核实投稿队列（P8 news.listPendingAudit）。query: { page, pageSize }。
 * 只含投稿链路落下的 pending 行（管理端录入直接 draft/published，不经此队列）。
 * create_time 升序：先审提交早的，与 post.listPendingAudit 同口径。
 */
function listPendingAudit(query) {
  const q = query || {};
  const rows = db.filter(T.NEWS, function (n) { return n.status === 'pending'; })
    .sort(function (a, b) { return a.create_time - b.create_time; });
  const res = db.paginate(rows, q.page || 1, q.pageSize || config.LIMITS.PAGE_SIZE);
  res.list = res.list.map(auditDecorate);
  return r.ok(res);
}

/**
 * 核实结论（P8 news.audit）。payload: { pass, remark }。
 * 通过 → published + 投稿人 +coin_nearby_reward（ref_id='news_'+id 幂等）；
 * 驳回 → rejected + reject_reason 必填（用户在 my-nearby 可见原因后可修正重投）。
 */
function audit(id, payload) {
  const p = payload || {};
  const row = db.find(T.NEWS, id);
  if (!row) return r.fail(r.CODE.NOT_FOUND, '资讯不存在');
  if (row.status !== 'pending') return r.fail(r.CODE.STATE_INVALID, '该投稿不在待核实状态');
  const pass = !!p.pass;
  const remark = String(p.remark || '').trim();
  if (!pass && !remark) return r.fail(r.CODE.PARAM_INVALID, '请填写驳回原因');
  if (remark.length > config.LIMITS.REMARK_MAX) {
    return r.fail(r.CODE.PARAM_INVALID, '驳回原因不超过 ' + config.LIMITS.REMARK_MAX + ' 字');
  }

  if (pass) {
    /* V2-plan.2 D6：周边信息奖励走规则引擎（coin_rules.near_info），ref_id='news_'+id 幂等 */
    const g = rules.grant(row.user_id, 'near_info', 'news_' + row.id);
    db.update(T.NEWS, row.id, { status: 'published', reject_reason: '', update_time: Date.now() });
    return r.ok(Object.assign(auditDecorate(db.find(T.NEWS, row.id)), { rewarded: !!(g && g.granted) }));
  }

  db.update(T.NEWS, row.id, { status: 'rejected', reject_reason: remark, update_time: Date.now() });
  return r.ok(auditDecorate(db.find(T.NEWS, row.id) || row));
}

module.exports = {
  list: list,
  detail: detail,
  listMine: listMine,
  submit: submit,
  listPendingAudit: listPendingAudit,
  audit: audit
};
