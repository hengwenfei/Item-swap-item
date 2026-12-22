/**
 * review 云函数 —— 举报工单
 *
 * 对外 6 个 action：
 *   report.create     { payload }
 *   report.listMine   { userId, query }
 *   report.list       { query }
 *   report.getById    { id }
 *   report.handle     { payload }
 *   report.statistics {}
 *
 * ── 与 adapters/mock/social.js 的刻意差异 ──────────────────────────
 *
 * 1. reporter_id / handler_id 一律取 OPENID 对应的 users.id。
 *    mock 采信 payload.reporter_id，改包就能替别人举报，或在处置记录里
 *    把操作人写成任何人。event.userId 只用于「管理员代查他人举报」。
 *
 * 2. target_user_id 一律服务端回读，不采信 payload.target_user_id。
 *    这个字段决定 handle 时「封谁的号」，客户端可写等于把管控权交出去。
 *    mock 是 `payload.target_user_id || 目标行里的 id`，云端去掉前半段。
 *
 * 3. target_type 白名单校验 + getById 的越权读取拦截，mock 都没有。
 *
 * 4. handle 的管控写入直接落 user_controls 集合，不转调 admin 云函数。
 *    mock 里 handleReport 调 userMock.control()；云端 user 函数只承载「查」，
 *    管控的写入出口在 admin（尚未建，c3-6），跨函数调用会让一次处置拆成两个
 *    不可回滚的写。行结构与 mock/user.js control() 逐字段对齐，
 *    将来 admin.control 落地后两边写出的行完全同形。
 *
 * 5. list 的 keyword 匹配**大小写敏感**，与 mock 一致。
 *    mock 是裸 indexOf，没有 toLowerCase。举报标题多为中文，加 toLowerCase
 *    会让同一次搜索在 mock 与 cloud 下返回不同结果集，比对脚本就会一直红。
 */
const lib = require('./lib');
const postView = require('./postView');
const enums = require('./enums');

const CODE = lib.CODE;
const biz = lib.biz;
const LIMITS = lib.LIMITS;

const DAY = 24 * 60 * 60 * 1000;

/** 处置结果 → 中文。与 mock/social.js reportDecorate 内联的那份映射同源 */
const RESULT_TEXT = {
  warn: '警告教育',
  offline: '下架内容',
  limit_publish: '限制发布',
  ban: '模块封禁',
  ignore: '不予处理',
  valid: '核实有效'
};

/**
 * handle 可接受的处置结果，与 mock 的白名单数组同源。
 * valid（P8 报错核实有效）不处置被举报方，只奖励报错人 coin_report_reward 柚币。
 */
const HANDLE_RESULTS = ['ignore', 'warn', 'offline', 'limit_publish', 'ban', 'valid'];

/** 这三种处置会连带下架被举报内容 */
const OFFLINE_RESULTS = ['offline', 'limit_publish', 'ban'];

/** 这两种处置会连带对用户下管控 */
const CONTROL_RESULTS = ['limit_publish', 'ban'];

/** 已终态的帖子不再下架（与 mock handleReport / post.offline 同源） */
const OFFLINE_SKIP = ['done', 'offline', 'rejected'];

function reportDecorate(rp) {
  const o = Object.assign({}, rp);
  o.status_text = enums.REPORT_STATUS_TEXT[rp.status] || rp.status;
  o.time_text = lib.formatTime(rp.create_time);
  o.handle_time_text = rp.handle_time ? lib.formatTime(rp.handle_time) : '';
  o.result_text = RESULT_TEXT[rp.handle_result] || '';
  return o;
}

/** 举报对象所在集合。goods/want 之外的类型没有对应集合，调用前必须已校验 target_type */
function targetCollOf(targetType) {
  return postView.collKeyOf(targetType);
}

/**
 * 提交举报。
 * 校验顺序与 mock createReport 逐条对齐（缺对象 → 类型 → 说明 → 长度 → 凭证数），
 * 换顺序会让同一次误填在 mock 与 cloud 下报出不同提示。
 */
async function create(ctx) {
  const me = await ctx.needWritable();
  const payload = ctx.event.payload || {};

  if (!payload.target_id) { throw biz(CODE.PARAM_INVALID, '缺少举报对象'); }
  if (enums.REPORT_TYPES.indexOf(payload.type) === -1) {
    throw biz(CODE.PARAM_INVALID, '请选择举报类型');
  }
  const desc = String(payload.description || '').trim();
  if (!desc) { throw biz(CODE.PARAM_INVALID, '请填写举报说明'); }
  if (desc.length > LIMITS.REMARK_MAX) {
    throw biz(CODE.PARAM_INVALID, '举报说明不超过 ' + LIMITS.REMARK_MAX + ' 字');
  }
  /* 举报说明也是公开发布内容，过微信内容安全；命中或接口异常都拦截 */
  await lib.safeTextOrThrow(desc, ctx.openid, 3);
  const images = [].concat(payload.images || []);
  if (images.length > LIMITS.MAX_REPORT_IMAGES) {
    throw biz(CODE.PARAM_INVALID, '最多上传 ' + LIMITS.MAX_REPORT_IMAGES + ' 张凭证');
  }

  const targetType = payload.target_type;
  if (enums.REPORT_TARGET_TYPES.indexOf(targetType) === -1) {
    throw biz(CODE.PARAM_INVALID, '举报对象类型不合法');
  }

  /* 标题与被举报人一律回读原始数据：举报工单是处置依据，不能建立在客户端口述上 */
  let targetTitle = '';
  let targetUserId = '';
  if (targetType === 'goods' || targetType === 'want') {
    const p = await lib.getOne(targetCollOf(targetType), payload.target_id);
    if (!p) { throw biz(CODE.NOT_FOUND, '举报对象不存在'); }
    targetTitle = p.title;
    targetUserId = p.user_id;
  } else if (targetType === 'user') {
    const u = await lib.getOne('users', payload.target_id);
    if (!u) { throw biz(CODE.NOT_FOUND, '用户不存在'); }
    targetTitle = u.nickName;
    targetUserId = u.id;
  } else if (targetType === 'news') {
    /* P8 报错三类：回读目标行取标题与作者（与 mock/social.js createReport 的三个分支同形） */
    const n = await lib.getOne('news', payload.target_id);
    if (!n) { throw biz(CODE.NOT_FOUND, '举报对象不存在'); }
    targetTitle = n.title;
    targetUserId = n.user_id;
  } else if (targetType === 'feed') {
    const f = await lib.getOne('feeds', payload.target_id);
    if (!f) { throw biz(CODE.NOT_FOUND, '举报对象不存在'); }
    targetTitle = String(f.content || '').slice(0, 30);
    targetUserId = f.user_id;
  } else if (targetType === 'dazi') {
    const z = await lib.getOne('dazi_posts', payload.target_id);
    if (!z) { throw biz(CODE.NOT_FOUND, '举报对象不存在'); }
    targetTitle = z.title;
    targetUserId = z.user_id;
  } else {
    /* message：消息可能已被撤回/清理，找不到不报错——举报「已消失的消息」本身是有效线索。
       与 mock 一致：title 兜底 '聊天消息'，target_user_id 留空（handle 时会拦「缺少被处置用户」）。 */
    const m = (await lib.getOne('messages', payload.target_id)) ||
      (await lib.findOne('messages', { id: payload.target_id }));
    targetTitle = m ? m.content : '聊天消息';
    targetUserId = m ? m.from_user_id : '';
  }

  const row = await lib.add('reports', {
    reporter_id: me.id,
    reporter_nickName: me.nickName || '',
    target_type: targetType,
    target_id: payload.target_id,
    target_title: targetTitle,
    target_user_id: targetUserId,
    type: payload.type,
    description: desc,
    images: images,
    session_id: payload.session_id || '',
    status: enums.REPORT_STATUS.PENDING,
    handler_id: '',
    handle_result: '',
    handle_remark: '',
    evidence: payload.evidence || '',
    handle_time: 0
  }, { id: lib.genId('RP'), openid: ctx.openid });

  await lib.audit(ctx, 'report.create', row, {
    target_type: targetType, target_id: row.target_id, type: row.type
  });
  return reportDecorate(row);
}

/** 我提交的举报。管理员可代查他人（后台按举报人筛工单时用） */
async function listMine(ctx) {
  const me = await ctx.needUser();
  const q = ctx.event.query || {};
  const userId = (lib.isAdmin(me) && ctx.event.userId) ? ctx.event.userId : me.id;

  const rows = await lib.findAll('reports', { reporter_id: userId },
    { field: 'create_time', dir: 'desc' });

  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(reportDecorate);
  return res;
}

/**
 * 工单列表（管理端）。
 * status / type / target_type 是可索引等值条件，下推到 where；
 * keyword 要在两个字段上做包含匹配，云数据库不支持跨字段 or，只能内存过滤。
 * 排序：待处理优先，其余按时间倒序——审核台第一屏必须是「还没人管的」。
 */
async function list(ctx) {
  await ctx.needAdmin();
  const q = ctx.event.query || {};

  const where = {};
  if (q.status) { where.status = q.status; }
  if (q.type) { where.type = q.type; }
  if (q.target_type) { where.target_type = q.target_type; }

  let rows = await lib.findAll('reports', where, { field: 'create_time', dir: 'desc' });

  if (q.keyword) {
    const kw = String(q.keyword).trim();
    rows = rows.filter(function (x) {
      return String(x.target_title || '').indexOf(kw) > -1 ||
        String(x.description || '').indexOf(kw) > -1;
    });
  }

  rows.sort(function (a, b) {
    const wa = a.status === enums.REPORT_STATUS.PENDING ? 1 : 0;
    const wb = b.status === enums.REPORT_STATUS.PENDING ? 1 : 0;
    return wb - wa || b.create_time - a.create_time;
  });

  const res = lib.paginate(rows, q.page, q.pageSize);
  res.list = res.list.map(reportDecorate);

  /* 待处理数是**全量**统计（不随筛选条件变），后台顶栏的红点角标用它 */
  const cnt = await lib.coll('reports').where({ status: enums.REPORT_STATUS.PENDING }).count();
  res.pending = cnt.total || 0;
  return res;
}

/**
 * 工单详情。
 * session_id 存在时把整段聊天作为证据带上——「诱导站外交易」类举报离开上下文
 * 根本没法判，管理员不可能拿着一句被截取的文本决定封不封号。
 */
async function getById(ctx) {
  const me = await ctx.needUser();
  const rp = await lib.getOne('reports', ctx.event.id);
  if (!rp) { throw biz(CODE.NOT_FOUND, '工单不存在'); }

  /* 举报人自己 + 管理员可看。mock 无此判定，任何人拿到 id 就能读到聊天证据 */
  if (!lib.isAdmin(me) && String(rp.reporter_id) !== String(me.id)) {
    throw biz(CODE.NO_PERMISSION);
  }

  const o = reportDecorate(rp);
  if (rp.session_id) {
    o.chat_evidence = await lib.findAll('messages', { session_id: rp.session_id });
  }
  o.target_user = rp.target_user_id
    ? lib.safeUser(await lib.getOne('users', rp.target_user_id))
    : null;
  return o;
}

/**
 * 给被举报用户下管控。行结构与 mock/user.js control() 逐字段一致。
 * target 不存在时静默跳过：mock 的 control() 会返回 fail，但 handleReport
 * 忽略返回值、副作用文案照写。保持同样行为，否则「举报一个已注销用户」
 * 在 mock 下能结案、在 cloud 下会抛错。
 */
async function applyControl(rp, result, days, me) {
  const target = await lib.getOne('users', rp.target_user_id);
  if (!target) { return; }
  const now = Date.now();
  const isBan = result === 'ban';
  await lib.add('userControls', {
    user_id: target.id,
    nickName: target.nickName,
    type: isBan ? enums.CONTROL_TYPE.BAN : enums.CONTROL_TYPE.LIMIT_PUBLISH,
    reason: '举报工单 ' + rp.id + '：' + rp.type + ' - ' + rp.description,
    report_id: rp.id,
    operator_id: me.id,
    start_time: now,
    /* BAN 是永久封禁，end_time=0 让 lib.effectiveControls 的过期判定永远不命中 */
    end_time: isBan ? 0 : now + days * DAY,
    status: enums.CONTROL_STATUS.EFFECTIVE,
    release_time: 0,
    release_operator_id: '',
    release_remark: ''
    /* 不写 _openid：这行的归属既不是操作人也不是被管控人的「私有数据」，
       只有云函数（管理员权限）读得到，写 _openid 反而会让被管控人在
       小程序端凭 openid 直接读到自己被封的原因与工单号。 */
  }, { id: lib.genId('CT') });
}

/**
 * 工单处置（管理端）。
 * 一次处置最多产生两个副作用：下架内容 + 下管控。两者都写在同一函数内，
 * 不拆事务——云数据库没有跨集合事务可用（一期不引入），失败时靠 operation_logs 追溯。
 */
async function handle(ctx) {
  const me = await ctx.needAdmin();
  const payload = ctx.event.payload || {};

  const rp = await lib.getOne('reports', payload.report_id);
  if (!rp) { throw biz(CODE.NOT_FOUND, '工单不存在'); }
  if (rp.status === enums.REPORT_STATUS.HANDLED) {
    throw biz(CODE.STATE_INVALID, '该工单已处理');
  }

  const result = payload.handle_result;
  if (HANDLE_RESULTS.indexOf(result) === -1) {
    throw biz(CODE.PARAM_INVALID, '处置结果不合法');
  }

  const now = Date.now();
  const sideEffects = [];

  if (result === 'valid') {
    /* P8 报错核实有效：奖励报错人，ref_id='report_'+工单id 幂等。
       V2-plan.2 §2.4 的 15 条 coin_rules 未含独立「报错奖励」键 —— dev-plan-v2 P8
       明示「落地暂复用 near_info（+5），是否新增独立规则键待甲方追认（§8 空白点）」。
       reports 行的 _openid 是举报人自己的（create 时写入），奖励对象即报错人。 */
    const coinRes = await lib.grant(rp._openid, 'near_info', 'report_' + rp.id);
    const g = coinRes && coinRes.ok ? coinRes.data : null;
    /* 规则关闭（enabled=false）或 ref_id 查重命中时 granted=false，不能对外宣称已奖励 */
    if (g && g.granted) {
      sideEffects.push('已奖励报错人 ' + g.delta + ' 柚币');
    }
  }

  if (OFFLINE_RESULTS.indexOf(result) > -1 &&
      (rp.target_type === 'goods' || rp.target_type === 'want')) {
    const p = await lib.getOne(targetCollOf(rp.target_type), rp.target_id);
    if (p && OFFLINE_SKIP.indexOf(p.status) === -1) {
      await lib.patch(targetCollOf(rp.target_type), p.id, {
        status: 'offline',
        offline_reason: '举报处理下架：' + rp.type
      });
      sideEffects.push('帖子已下架');
    }
  }

  const days = parseInt(payload.days, 10) || 7;
  if (CONTROL_RESULTS.indexOf(result) > -1) {
    if (!rp.target_user_id) { throw biz(CODE.PARAM_INVALID, '缺少被处置用户'); }
    await applyControl(rp, result, days, me);
    sideEffects.push(result === 'ban'
      ? '已永久封禁该用户的模块权限'
      : '已限制该用户发布 ' + days + ' 天');
  }

  const updated = await lib.patch('reports', rp.id, {
    status: enums.REPORT_STATUS.HANDLED,
    handler_id: me.id,
    handle_result: result,
    handle_remark: payload.handle_remark || '',
    handle_time: now,
    side_effects: sideEffects.join('；')
  });

  await lib.audit(ctx, 'report.handle', updated, {
    result: result, target_id: rp.target_id, side_effects: updated.side_effects
  });
  return reportDecorate(updated);
}

/** 工单统计（后台首页看板）：总量 + 三态分布 + 按举报类型分布 */
async function statistics(ctx) {
  await ctx.needAdmin();

  const rows = await lib.findAll('reports', {});
  const byType = {};
  rows.forEach(function (x) { byType[x.type] = (byType[x.type] || 0) + 1; });

  return {
    total: rows.length,
    pending: rows.filter(function (x) { return x.status === enums.REPORT_STATUS.PENDING; }).length,
    processing: rows.filter(function (x) { return x.status === enums.REPORT_STATUS.PROCESSING; }).length,
    handled: rows.filter(function (x) { return x.status === enums.REPORT_STATUS.HANDLED; }).length,
    by_type: byType
  };
}

module.exports = lib.mount({
  'report.create': create,
  'report.listMine': listMine,
  'report.list': list,
  'report.getById': getById,
  'report.handle': handle,
  'report.statistics': statistics
});
