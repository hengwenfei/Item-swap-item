/**
 * review 云函数运行时冒烟测试
 *
 *   node scripts/smoke-cloud-review.js
 *
 * 用 scripts/cloud-sandbox.js 的内存云数据库把 cloudfunctions/review 真跑一遍，
 * 覆盖 23 个 action：帖子审核（goods/want × 4）+ 置顶（goods/want.setTop，P7）
 * + 评价审核（3）+ 举报工单（6）+ 周边信息核实（news.listPendingAudit / news.audit，P8）
 * + 动态人工复核（feed.listPendingAudit / feed.audit，P9）。
 *
 * 与 smoke-cloud-post.js 的分工：
 *   · 那个证明「置换主链路跑起来结果对」
 *   · 这个证明「审核出口只有一条，且服务端机审不可绕过」
 *
 * 断言口径：
 *  - 失败路径断言 code 与文案。文案是前端直接展示的，改了就是破坏性变更
 *  - 越权路径一律断言 NO_PERMISSION / NOT_LOGIN
 *  - 凡是客户端可传的「身份与结论」字段（auditor_id / reporter_id / target_user_id /
 *    audit_status / handle_result）都伪造一次，断言服务端用自己的值覆盖
 *  - H 组跨函数验证 _shared/risk.js：post 与 user 的机审结论必须与服务端词库一致
 */
const fs = require('fs');
const path = require('path');
const sandboxFactory = require('./cloud-sandbox');

const sb = sandboxFactory.create();

/* ---------- 断言器 ---------- */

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

/* ---------- 载入云函数 ---------- */

const review = sb.load('review');
const post = sb.load('post');
const user = sb.load('user');
const CODE = require(path.join(sb.FN_ROOT, 'review', 'codes')).CODE;

/** 以指定 openid 调一次云函数。openid 传 '' 表示未登录 */
function caller(fn) {
  return function (openid, action, extra) {
    sb.as(openid);
    return fn(Object.assign({ action: action }, extra || {}));
  };
}

/**
 * 每个云函数配一对 succeed / reject。
 * 三套 helper 而不是一个带 fn 参数的版本，是为了让断言行读起来像
 * 「谁调什么 action」，而不是「哪个 helper 调哪个函数」。
 */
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

const R = helpers(review);
const P = helpers(post);
const U = helpers(user);

/* ---------- 种子 ---------- */

const OA = 'oA';   // 张三 U1：帖子发布者 / 举报对象
const OB = 'oB';   // 李四 U2：举报人
const OC = 'oC';   // 王五 U3：越权者
const OZ = 'oZ';   // 物业管理员 U9：审核台

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1700000000000;
const COORDS = { longitude: 116.397, latitude: 39.908 };

function seedBase() {
  sb.reset();
  /* coins:100 —— V2-plan.2 发布消耗（publish_swap −5 / publish_want −2 / publish_feed −1）
     由 spendCore 拦截，种子须预置足额柚币，否则机审发布链路被 1001 拦截 */
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', avatar: 'a1', role: 'user', community_id: 'C001', credit_score: 100, coins: 100, password: 'pwd-should-be-stripped' },
    { _id: 'U2', _openid: OB, nickName: '李四', avatar: 'a2', role: 'user', community_id: 'C001', credit_score: 100, coins: 100 },
    { _id: 'U3', _openid: OC, nickName: '王五', avatar: 'a3', role: 'user', community_id: 'C002', credit_score: 90, coins: 100 },
    { _id: 'U9', _openid: OZ, nickName: '物业管理员', avatar: '', role: 'super_admin', community_id: 'C001', credit_score: 100, coins: 100 }
  ]);
  sb.seed('configs', [
    { _id: 'CFG1', config_key: 'module_switch', config_value: '1' },
    { _id: 'CFG2', config_key: 'max_daily_publish', config_value: '50' }
  ]);
}

/** 待审闲置帖。字段取 create 落库的子集，够 decorate 与审核判定用 */
function seedGoods(id, extra) {
  sb.seed('idles', [Object.assign({
    _id: id, _openid: OA, user_id: 'U1',
    title: '九成新婴儿推车', description: '孩子长大了用不上，找个邻居换一换',
    category: '母婴用品', type: 'exchange', exchange_for: '滑板车', condition: '九成新',
    images: [], status: 'pending_audit', audit_status: 'pending', reject_reason: '',
    view_count: 0, apply_count: 0, favorite_count: 0, deal_time: 0,
    create_time: T0, update_time: T0
  }, COORDS, extra || {})]);
  return id;
}

function seedWant(id, extra) {
  sb.seed('wants', [Object.assign({
    _id: id, _openid: OB, user_id: 'U2',
    title: '求一台加湿器', description: '家里干燥，想用小家电换',
    category: '家用电器', want_type: 'exchange', offer_desc: '电风扇 / 净化器',
    images: [], status: 'pending_audit', audit_status: 'pending', reject_reason: '',
    view_count: 0, apply_count: 0, favorite_count: 0, deal_time: 0,
    create_time: T0, update_time: T0
  }, COORDS, extra || {})]);
  return id;
}

/** 一条待处理举报工单（直接落库，不走 create，便于精确控制字段） */
function seedReport(id, extra) {
  sb.seed('reports', [Object.assign({
    _id: id, _openid: OB, reporter_id: 'U2', reporter_nickName: '李四',
    target_type: 'goods', target_id: 'G1', target_title: '九成新婴儿推车', target_user_id: 'U1',
    type: '违禁物品', description: '这东西根本不允许在小区里流转', images: [],
    session_id: '', status: 'pending', handler_id: '', handle_result: '', handle_remark: '',
    evidence: '', handle_time: 0, create_time: T0
  }, extra || {})]);
  return id;
}

/* ---------- A. 路由与鉴权基线 ---------- */

const EXPECT_ACTIONS = [
  'goods.listPendingAudit', 'goods.audit', 'goods.offline', 'goods.remove', 'goods.setTop',
  'want.listPendingAudit', 'want.audit', 'want.offline', 'want.remove', 'want.setTop',
  'evaluate.listPendingAudit', 'evaluate.audit', 'evaluate.tags',
  'report.create', 'report.listMine', 'report.list', 'report.getById',
  'report.handle', 'report.statistics',
  'news.listPendingAudit', 'news.audit',
  'feed.listPendingAudit', 'feed.audit'
];

/* P9 起 needStaff（admin 或主理人）：普通用户报「需要管理员或主理人身份」 */
const STAFF_ACTIONS = [
  'goods.listPendingAudit', 'goods.audit', 'goods.setTop',
  'want.listPendingAudit', 'want.audit', 'want.setTop',
  'news.listPendingAudit', 'news.audit',
  'feed.listPendingAudit', 'feed.audit'
];

/** 仅管理员的 action（needAdmin），普通用户报「需要管理员权限」 */
const ADMIN_ACTIONS = [
  'goods.remove', 'want.remove',
  'evaluate.listPendingAudit', 'evaluate.audit',
  'report.list', 'report.handle', 'report.statistics'
];

async function scenarioRouting() {
  group('A. 路由与鉴权基线');

  eq(review.actions.slice().sort(), EXPECT_ACTIONS.slice().sort(), 'review 的 action 清单应与客户端 ROUTES 完全一致');
  eq(review.actions.length, 23, 'review 应导出 23 个 action（P7 挂载 goods/want.setTop，P8 挂载 news 核实两 action，P9 挂载 feed 复核两 action，基线随 action 扩容同步更新）');

  const unknown = await R.call(OZ, 'goods.notExist', {});
  eq(unknown.code, CODE.PARAM_INVALID, '未知 action 的 code');
  const noAction = await R.call(OZ, '', {});
  eq(noAction.code, CODE.PARAM_INVALID, '缺 action 的 code');

  /* 未登录：一律 NOT_LOGIN，不能泄露「这个 action 存在与否」 */
  await R.reject('', 'evaluate.tags', {}, CODE.NOT_LOGIN, '请先登录', '未登录取评价标签');
  await R.reject('', 'report.create', { payload: {} }, CODE.NOT_LOGIN, '请先登录', '未登录举报');
  await R.reject('', 'report.listMine', {}, CODE.NOT_LOGIN, '请先登录', '未登录读我的举报');
  await R.reject('', 'report.getById', { id: 'RP1' }, CODE.NOT_LOGIN, '请先登录', '未登录读工单详情');
  await R.reject('', 'goods.listPendingAudit', {}, CODE.NOT_LOGIN, '请先登录', '未登录读待审队列');

  /* 普通用户：needStaff 组 10 个报「需要管理员或主理人身份」（P9 起 host 也可过） */
  for (let i = 0; i < STAFF_ACTIONS.length; i++) {
    await R.reject(OA, STAFF_ACTIONS[i], {}, CODE.NO_PERMISSION, '需要管理员或主理人身份',
      '普通用户调 ' + STAFF_ACTIONS[i]);
  }

  /* 普通用户：needAdmin 组 7 个报「需要管理员权限」（remove / evaluate / report，P9 未动） */
  for (let i = 0; i < ADMIN_ACTIONS.length; i++) {
    await R.reject(OA, ADMIN_ACTIONS[i], {}, CODE.NO_PERMISSION, '需要管理员权限',
      '普通用户调 ' + ADMIN_ACTIONS[i]);
  }

  /* evaluate.tags 是唯一对普通用户开放的 action（评价页要展示标签库） */
  const tags = await R.succeed(OA, 'evaluate.tags', {}, '普通用户取评价标签');
  eq(tags.length, 8, '评价标签应有 8 项');
}

/* ---------- B. 帖子审核 ---------- */

async function scenarioPostAudit() {
  group('B. 帖子审核（goods.audit / want.audit / listPendingAudit）');

  /* G1 命中两支查询条件（audit_status=pending 且 status=pending_audit）→ 验去重
     G2 只命中 audit_status=pending（status 已 open）→ 验「跨字段 or 拆两次查询」
     G3 已通过 → 不该出现在队列里 */
  seedGoods('G1', { create_time: T0 + 1000 });
  seedGoods('G2', { title: '闲置空气净化器', category: '家用电器', status: 'open', create_time: T0 + 2000 });
  seedGoods('G3', { title: '已审核通过的帖子', status: 'open', audit_status: 'pass', create_time: T0 + 3000 });
  seedWant('W1', { create_time: T0 + 4000 });

  const q = await R.succeed(OZ, 'goods.listPendingAudit', {}, '管理员读待审队列');
  eq(q.total, 2, '待审队列应命中 2 条（G3 已通过不计）');
  eq(q.list.map(function (p) { return p.id; }), ['G1', 'G2'], '待审队列应按 create_time 升序且按 id 去重');
  ok(q.list[0].status_text && q.list[0].post_type, '待审队列的行应经过 decorate');
  eq(q.list[0].is_owner, false, '审核台不传 viewer，is_owner 应为 false');

  const byCat = await R.succeed(OZ, 'goods.listPendingAudit', { query: { category: '家用电器' } }, '按分类筛待审');
  eq(byCat.list.map(function (p) { return p.id; }), ['G2'], '分类筛选应只剩 G2');

  const paged = await R.succeed(OZ, 'goods.listPendingAudit', { query: { page: 1, pageSize: 1 } }, '待审队列分页');
  eq(paged.list.length, 1, '每页 1 条');
  eq(paged.total, 2, '分页不改变 total');
  eq(paged.hasMore, true, '还有下一页');

  const wantQ = await R.succeed(OZ, 'want.listPendingAudit', {}, '管理员读求物帖待审队列');
  eq(wantQ.list.map(function (p) { return p.id; }), ['W1'], '求物帖待审队列应命中 W1');

  /* kind 非法绝不回落 goods —— 回落等于把求物帖的 id 拿去查闲置表，会串库 */
  await R.reject(OZ, 'goods.audit', { kind: 'dazi', id: 'G1', payload: { audit_status: 'pass' } },
    CODE.PARAM_INVALID, null, 'kind 非法');

  /* 审核结论白名单：machine_reject 是机器初审的结果，人工不能写 */
  await R.reject(OZ, 'goods.audit', { id: 'G1', payload: { audit_status: 'machine_reject' } },
    CODE.PARAM_INVALID, '审核结论只能是 pass 或 manual_reject', '人工写 machine_reject');
  await R.reject(OZ, 'goods.audit', { id: 'G1', payload: { audit_status: 'pending' } },
    CODE.PARAM_INVALID, '审核结论只能是 pass 或 manual_reject', '人工打回 pending');
  await R.reject(OZ, 'goods.audit', { id: 'G1', payload: {} },
    CODE.PARAM_INVALID, '审核结论只能是 pass 或 manual_reject', '缺审核结论');

  await R.reject(OZ, 'goods.audit', { id: 'G_NOT_EXIST', payload: { audit_status: 'pass' } },
    CODE.NOT_FOUND, null, '审核不存在的帖子');

  /* 通过：status 落到 openStatus，驳回原因清空，auditor_id 取 OPENID 对应的人 */
  const okRow = await R.succeed(OZ, 'goods.audit', {
    id: 'G1',
    payload: { audit_status: 'pass', audit_remark: '内容合规', auditor_id: 'U3', reject_reason: '伪造的驳回原因' }
  }, '审核通过 G1');
  eq(okRow.status, 'open', '通过后闲置帖应上架');
  eq(okRow.audit_status, 'pass', '通过后审核态为 pass');
  eq(okRow.audit_remark, '内容合规', '审核备注应落库');
  eq(okRow.reject_reason, '', '通过后驳回原因应清空');
  ok(okRow.audit_time > 0, '应记录审核时间');
  eq(sb.one('idles', 'G1').status, 'open', '通过后落库状态应为 open');

  /* auditor_id 不采信客户端：留痕的意义就是「谁审的不可抵赖」 */
  const wantRow = await R.succeed(OZ, 'want.audit', {
    id: 'W1',
    payload: { audit_status: 'pass', auditor_id: 'U3' }
  }, '审核通过 W1（伪造 auditor_id）');
  eq(wantRow.auditor_id, 'U9', 'auditor_id 应取 OPENID 对应的用户，不采信 payload');
  eq(wantRow.status, 'valid', '求物帖通过后落到 valid 而不是 open');

  /* 已上架的帖子不能再「通过」一次，否则 status 与 audit_status 会错位 */
  await R.reject(OZ, 'goods.audit', { id: 'G1', payload: { audit_status: 'pass' } },
    CODE.STATE_INVALID, '该帖子当前状态无需审核', '重复通过已上架的帖子');

  /* 驳回：status=rejected，驳回原因优先取 payload.reject_reason */
  const rejRow = await R.succeed(OZ, 'goods.audit', {
    id: 'G2',
    payload: { audit_status: 'manual_reject', audit_remark: '图片与描述不符', reject_reason: '请补充实物照片' }
  }, '人工驳回 G2');
  eq(rejRow.status, 'rejected', '驳回后状态为 rejected');
  eq(rejRow.audit_status, 'manual_reject', '驳回后审核态为 manual_reject');
  eq(rejRow.reject_reason, '请补充实物照片', '驳回原因取 payload.reject_reason');
  eq(rejRow.auditor_id, 'U9', '驳回也要留审核人');

  /* 不给 reject_reason 时回落到 audit_remark，再回落到兜底文案 */
  seedGoods('G4', { title: '第三条待审帖', create_time: T0 + 5000 });
  const rej2 = await R.succeed(OZ, 'goods.audit', {
    id: 'G4', payload: { audit_status: 'manual_reject', audit_remark: '涉嫌广告' }
  }, '驳回 G4（只给 audit_remark）');
  eq(rej2.reject_reason, '涉嫌广告', '无 reject_reason 时回落到 audit_remark');

  seedGoods('G5', { title: '第四条待审帖', create_time: T0 + 6000 });
  const rej3 = await R.succeed(OZ, 'goods.audit', {
    id: 'G5', payload: { audit_status: 'manual_reject' }
  }, '驳回 G5（什么理由都不给）');
  eq(rej3.reject_reason, '内容不符合社区规范', '两个理由都缺时用兜底文案');

  /* 驳回态的帖子仍可被改判通过（AUDITABLE_STATUS 含 rejected） */
  const back = await R.succeed(OZ, 'goods.audit', {
    id: 'G5', payload: { audit_status: 'pass', audit_remark: '复核后放行' }
  }, '复核后改判通过 G5');
  eq(back.status, 'open', '改判通过后重新上架');
  eq(back.reject_reason, '', '改判通过后驳回原因清空');

  const logs = sb.dump('operation_logs', { action: 'review.post.audit' });
  ok(logs.length >= 5, '每次审核都应写 operation_logs 留痕（实际 ' + logs.length + ' 条）');
}

/* ---------- C. 下架与删除 ---------- */

async function scenarioOfflineRemove() {
  group('C. 下架与删除（offline / remove）');

  seedGoods('G1', { status: 'open', audit_status: 'pass' });
  seedGoods('G2', { title: '已成交的帖子', status: 'done', audit_status: 'pass' });
  seedWant('W1', { status: 'valid', audit_status: 'pass' });

  await R.reject('', 'goods.offline', { id: 'G1' }, CODE.NOT_LOGIN, '请先登录', '未登录下架');
  await R.reject(OC, 'goods.offline', { id: 'G1' }, CODE.NO_PERMISSION, null, '第三人下架他人帖子');
  await R.reject(OA, 'goods.offline', { id: 'G_NOT_EXIST' }, CODE.NOT_FOUND, null, '下架不存在的帖子');

  /* event.operatorId 被忽略：身份只信 OPENID。这里让王五冒充张三，仍然应被拒 */
  await R.reject(OC, 'goods.offline', { id: 'G1', operatorId: 'U1' },
    CODE.NO_PERMISSION, null, '伪造 operatorId 下架他人帖子');

  const off = await R.succeed(OA, 'goods.offline', { id: 'G1' }, '本人下架');
  eq(off.status, 'offline', '下架后状态为 offline');
  eq(off.offline_reason, '用户主动下架', '未给 reason 时用兜底文案');

  await R.reject(OA, 'goods.offline', { id: 'G1' }, CODE.STATE_INVALID, '当前状态无需下架', '重复下架');
  await R.reject(OA, 'goods.offline', { id: 'G2' }, CODE.STATE_INVALID, '当前状态无需下架', '下架已成交的帖子');

  /* 管理员可强制下架他人内容，并留下自己的处置原因 */
  const forced = await R.succeed(OZ, 'want.offline', { id: 'W1', reason: '举报核实后强制下架' }, '管理员强制下架求物帖');
  eq(forced.status, 'offline', '强制下架后状态为 offline');
  eq(forced.offline_reason, '举报核实后强制下架', '强制下架应记录处置原因');

  /* remove 是最不可逆的操作：mock 无鉴权，云端必须管理员 */
  await R.reject(OA, 'goods.remove', { id: 'G2' }, CODE.NO_PERMISSION, '需要管理员权限', '普通用户删帖');
  await R.reject(OZ, 'goods.remove', { id: 'G_NOT_EXIST' }, CODE.NOT_FOUND, null, '删除不存在的帖子');

  const removed = await R.succeed(OZ, 'goods.remove', { id: 'G2' }, '管理员删帖');
  eq(removed, true, 'remove 应返回 true');
  eq(sb.one('idles', 'G2'), null, '删除后行应不存在');
  ok(sb.dump('operation_logs', { action: 'review.post.remove' }).length === 1, '删帖应写 operation_logs 留痕');
}

/* ---------- D. 评价审核 ---------- */

async function scenarioEvaluateAudit() {
  group('D. 评价审核（evaluate.*）');

  sb.seed('swap_records', [{
    _id: 'R1', post_id: 'G1', post_type: 'exchange',
    from_user_id: 'U1', to_user_id: 'U2', status: 'done',
    deal_time: Date.now(), from_evaluated: 1, to_evaluated: 0, create_time: T0
  }]);
  sb.seed('evaluates', [
    {
      _id: 'E1', record_id: 'R1', post_id: 'G1', post_type: 'exchange',
      from_user_id: 'U1', from_nickName: '张三', to_user_id: 'U2', to_nickName: '李四',
      score: 5, tags: ['守时'], content: '邻居很守时', images: [], anonymous: 0,
      status: 'pending_audit', audit_remark: '命中辱骂骚扰内容：傻逼', create_time: T0 + 1000
    },
    {
      _id: 'E2', record_id: 'R1', post_id: 'G1', post_type: 'exchange',
      from_user_id: 'U2', from_nickName: '李四', to_user_id: 'U1', to_nickName: '张三',
      score: 4, tags: [], content: '物品与描述一致', images: [], anonymous: 0,
      status: 'pass', audit_remark: '', create_time: T0 + 2000
    }
  ]);

  const q = await R.succeed(OZ, 'evaluate.listPendingAudit', {}, '管理员读待审评价');
  eq(q.total, 1, '待审评价只捞 pending_audit（E2 已通过不计）');
  eq(q.list[0].id, 'E1', '待审评价应命中 E1');
  ok(q.list[0].time_text && q.list[0].stars.length === 5, '待审评价应经过 evalDecorate');
  eq(q.list[0].is_mine, false, '审核台不传 viewer，is_mine 应为 false');
  eq(q.list[0].audit_remark, '命中辱骂骚扰内容：傻逼', '机审判定理由应可见，审核员据此复核');

  /* 位置参数形态：(id, status, remark)，与帖子的 (id, payload) 不同 */
  await R.reject(OZ, 'evaluate.audit', { id: 'E1', status: 'machine_reject' },
    CODE.PARAM_INVALID, '审核结论只能是 pass / pending_audit / rejected', '评价审核写帖子词表的值');
  await R.reject(OZ, 'evaluate.audit', { id: 'E1', status: 'whatever' },
    CODE.PARAM_INVALID, '审核结论只能是 pass / pending_audit / rejected', '评价审核写任意字符串');
  await R.reject(OZ, 'evaluate.audit', { id: 'E1' },
    CODE.PARAM_INVALID, '审核结论只能是 pass / pending_audit / rejected', '评价审核缺 status');
  await R.reject(OZ, 'evaluate.audit', { id: 'E_NOT_EXIST', status: 'pass' },
    CODE.NOT_FOUND, '评价不存在', '审核不存在的评价');

  /* 驳回要回写「本方已评价」，否则评价人那边永远是「查看评价」，没机会重评 */
  const rej = await R.succeed(OZ, 'evaluate.audit', { id: 'E1', status: 'rejected', remark: '含人身攻击' }, '驳回 E1');
  eq(rej.status, 'rejected', '驳回后状态为 rejected');
  eq(rej.audit_remark, '含人身攻击', '审核备注应落库');
  eq(rej.time_text, undefined, 'evaluate.audit 返回原始行，不做 decorate（与 mock 一致）');
  eq(sb.one('evaluates', 'E1').status, 'rejected', '驳回后落库状态为 rejected');
  eq(sb.one('swap_records', 'R1').from_evaluated, 0, 'E1 是 from 方发的，应回写 from_evaluated=0');
  eq(sb.one('swap_records', 'R1').to_evaluated, 0, 'to 方标记不应被误改');

  /* 通过：不回写成交记录（评价仍然有效） */
  const pass = await R.succeed(OZ, 'evaluate.audit', { id: 'E2', status: 'pass', remark: '' }, '通过 E2');
  eq(pass.status, 'pass', '通过后状态为 pass');
  eq(pass.audit_remark, '', '未给 remark 时应写空串而不是 undefined');

  /* 打回队列重排：pending_audit 也在白名单内，后台可以「先放回队列稍后再判」 */
  const requeue = await R.succeed(OZ, 'evaluate.audit', { id: 'E2', status: 'pending_audit', remark: '待补充证据' }, '把 E2 打回队列');
  eq(requeue.status, 'pending_audit', '打回后状态为 pending_audit');
  const q2 = await R.succeed(OZ, 'evaluate.listPendingAudit', {}, '打回后重读待审队列');
  eq(q2.list.map(function (e) { return e.id; }), ['E2'], '打回队列后应重新出现在待审列表');

  ok(sb.dump('operation_logs', { action: 'review.evaluate.audit' }).length >= 3, '评价审核应写 operation_logs 留痕');
}

/* ---------- E. 举报创建与校验 ---------- */

async function scenarioReportCreate() {
  group('E. 举报创建（report.create）');

  seedGoods('G1', { status: 'open', audit_status: 'pass' });
  sb.seed('messages', [
    { _id: 'M1', id: 'M1', session_id: 'S1', from_user_id: 'U1', to_user_id: 'U2', content: '加我微信私下交易更便宜', type: 'text', create_time: T0 }
  ]);

  const base = { target_type: 'goods', target_id: 'G1', type: '违禁物品', description: '这东西不允许在小区流转' };

  /* 校验顺序与 mock 逐条一致：换顺序会让同一次误操作在两种模式下报出不同提示 */
  await R.reject(OB, 'report.create', { payload: Object.assign({}, base, { target_id: '' }) },
    CODE.PARAM_INVALID, '缺少举报对象', '缺 target_id');
  await R.reject(OB, 'report.create', { payload: Object.assign({}, base, { type: '随便写一个' }) },
    CODE.PARAM_INVALID, '请选择举报类型', '举报类型非法');
  await R.reject(OB, 'report.create', { payload: Object.assign({}, base, { description: '   ' }) },
    CODE.PARAM_INVALID, '请填写举报说明', '举报说明为空白');
  await R.reject(OB, 'report.create', {
    payload: Object.assign({}, base, { description: new Array(202).join('长') })
  }, CODE.PARAM_INVALID, '举报说明不超过 200 字', '举报说明超长');
  await R.reject(OB, 'report.create', {
    payload: Object.assign({}, base, { images: ['i1', 'i2', 'i3', 'i4'] })
  }, CODE.PARAM_INVALID, '最多上传 3 张凭证', '凭证图超张数');
  /* target_type 校验排在上面 5 条之后，不能提前（'dazi' 在 P8 已入白名单，此处须用清单外值） */
  await R.reject(OB, 'report.create', {
    payload: { target_id: 'G1', type: '违禁物品', description: '说明', target_type: 'video' }
  }, CODE.PARAM_INVALID, '举报对象类型不合法', 'target_type 非法');

  await R.reject(OB, 'report.create', {
    payload: Object.assign({}, base, { target_id: 'G_NOT_EXIST' })
  }, CODE.NOT_FOUND, '举报对象不存在', '举报不存在的帖子');
  await R.reject(OB, 'report.create', {
    payload: Object.assign({}, base, { target_type: 'user', target_id: 'U_NOT_EXIST' })
  }, CODE.NOT_FOUND, '用户不存在', '举报不存在的用户');

  /* 伪造 reporter_id / target_user_id：两个都必须被服务端回读值覆盖 */
  const rp = await R.succeed(OB, 'report.create', {
    payload: Object.assign({}, base, {
      reporter_id: 'U3', reporter_nickName: '王五', target_user_id: 'U3',
      images: ['i1'], evidence: 'EV1'
    })
  }, '举报闲置帖');
  ok(String(rp.id).indexOf('RP') === 0, '工单号应以 RP 开头，实际 ' + rp.id);
  eq(rp.reporter_id, 'U2', 'reporter_id 应取 OPENID 对应的用户，不采信 payload');
  eq(rp.reporter_nickName, '李四', '举报人昵称应取真实档案');
  eq(rp.target_user_id, 'U1', '被举报人应回读帖子作者，不采信 payload');
  eq(rp.target_title, '九成新婴儿推车', '被举报标题应回读原帖');
  eq(rp.status, 'pending', '新工单为待处理');
  eq(rp.status_text, '待处理', '状态文案应渲染');
  eq(rp.handler_id, '', '新工单还没有处理人');
  eq(rp.handle_time, 0, '新工单还没有处理时间');
  eq(rp.handle_time_text, '', '处理时间为 0 时文案应为空串');
  eq(rp.evidence, 'EV1', '证据编号应落库');
  eq(rp.images, ['i1'], '凭证图应落库');

  /* 举报用户：标题取昵称 */
  const rpUser = await R.succeed(OB, 'report.create', {
    payload: { target_type: 'user', target_id: 'U3', type: '辱骂骚扰', description: '在聊天里骂人' }
  }, '举报用户');
  eq(rpUser.target_title, '王五', '举报用户时标题取昵称');
  eq(rpUser.target_user_id, 'U3', '举报用户时被举报人就是目标本人');

  /* 举报消息：命中时标题取消息内容，并带上会话以便调证据 */
  const rpMsg = await R.succeed(OB, 'report.create', {
    payload: { target_type: 'message', target_id: 'M1', type: '诱导站外交易', description: '让我加微信私下转账', session_id: 'S1' }
  }, '举报聊天消息');
  eq(rpMsg.target_title, '加我微信私下交易更便宜', '举报消息时标题取消息内容');
  eq(rpMsg.target_user_id, 'U1', '举报消息时被举报人取发送方');
  eq(rpMsg.session_id, 'S1', '会话 ID 应落库，详情页据此拉聊天证据');

  /* 消息可能已被撤回：找不到目标不报错，否则「举报一条已消失的消息」会失败 */
  const rpGone = await R.succeed(OB, 'report.create', {
    payload: { target_type: 'message', target_id: 'M_GONE', type: '其他', description: '这条消息被撤回了' }
  }, '举报已消失的消息');
  eq(rpGone.target_title, '聊天消息', '目标消息不存在时标题兜底');
  eq(rpGone.target_user_id, '', '目标消息不存在时被举报人留空');

  ok(sb.dump('operation_logs', { action: 'report.create' }).length >= 4, '举报创建应写 operation_logs 留痕');
}

/* ---------- F. 举报查询 ---------- */

async function scenarioReportQuery() {
  group('F. 举报查询（listMine / list / getById）');

  seedReport('RP1', { create_time: T0 + 1000 });
  seedReport('RP2', {
    reporter_id: 'U3', reporter_nickName: '王五', target_type: 'user', target_id: 'U1',
    target_title: '张三', target_user_id: 'U1',
    type: '辱骂骚扰', description: '在聊天里骂人', status: 'handled',
    handler_id: 'U9', handle_result: 'warn', handle_time: T0 + 9000, create_time: T0 + 2000
  });
  seedReport('RP3', {
    target_type: 'message', target_id: 'M1', target_title: '加我微信私下交易更便宜',
    type: '诱导站外交易', description: '对方卖的是 iPhone 山寨机', session_id: 'S1',
    status: 'processing', create_time: T0 + 3000
  });
  sb.seed('messages', [
    { _id: 'M1', id: 'M1', session_id: 'S1', from_user_id: 'U1', to_user_id: 'U2', content: '加我微信私下交易更便宜', type: 'text', create_time: T0 },
    { _id: 'M2', id: 'M2', session_id: 'S1', from_user_id: 'U2', to_user_id: 'U1', content: '不行，走平台', type: 'text', create_time: T0 + 10 }
  ]);

  /* listMine：只能看自己的；管理员可代查他人（后台按举报人筛工单） */
  const mine = await R.succeed(OB, 'report.listMine', {}, '读我提交的举报');
  eq(mine.list.map(function (x) { return x.id; }), ['RP3', 'RP1'], '我的举报按时间倒序');

  const forged = await R.succeed(OB, 'report.listMine', { userId: 'U3' }, '普通用户伪造 userId 代查他人');
  eq(forged.list.map(function (x) { return x.id; }), ['RP3', 'RP1'], '普通用户的 userId 参数应被忽略');

  const proxy = await R.succeed(OZ, 'report.listMine', { userId: 'U3' }, '管理员代查他人的举报');
  eq(proxy.list.map(function (x) { return x.id; }), ['RP2'], '管理员代查应命中 U3 的工单');

  /* list：待处理优先，其余按时间倒序 */
  const all = await R.succeed(OZ, 'report.list', {}, '管理员读全部工单');
  eq(all.total, 3, '工单总量');
  eq(all.list.map(function (x) { return x.id; }), ['RP1', 'RP3', 'RP2'], '待处理优先，其余按时间倒序');
  eq(all.pending, 1, 'pending 角标应为全量待处理数');
  eq(all.list[0].result_text, '', '未处理的工单没有处置结论文案');
  eq(all.list[2].result_text, '警告教育', '已处理的工单应渲染处置结论文案');

  const byStatus = await R.succeed(OZ, 'report.list', { query: { status: 'handled' } }, '按状态筛工单');
  eq(byStatus.list.map(function (x) { return x.id; }), ['RP2'], '状态筛选应下推到 where');
  eq(byStatus.pending, 1, 'pending 是全量统计，不随筛选条件变');

  const byType = await R.succeed(OZ, 'report.list', { query: { type: '诱导站外交易' } }, '按举报类型筛工单');
  eq(byType.list.map(function (x) { return x.id; }), ['RP3'], '类型筛选应生效');

  const byTarget = await R.succeed(OZ, 'report.list', { query: { target_type: 'user' } }, '按对象类型筛工单');
  eq(byTarget.list.map(function (x) { return x.id; }), ['RP2'], '对象类型筛选应生效');

  /* keyword 是裸 indexOf，大小写敏感 —— 这是刻意与 mock 对齐的，别「顺手优化」 */
  const kwHit = await R.succeed(OZ, 'report.list', { query: { keyword: 'iPhone' } }, 'keyword 精确大小写');
  eq(kwHit.list.map(function (x) { return x.id; }), ['RP3'], 'keyword 应命中描述');
  const kwMiss = await R.succeed(OZ, 'report.list', { query: { keyword: 'iphone' } }, 'keyword 小写');
  eq(kwMiss.total, 0, 'keyword 大小写敏感，小写查不到');
  const kwTitle = await R.succeed(OZ, 'report.list', { query: { keyword: '婴儿推车' } }, 'keyword 命中标题');
  eq(kwTitle.list.map(function (x) { return x.id; }), ['RP1'], 'keyword 也应匹配 target_title');

  /* getById：举报人 + 管理员可读，第三人不可读 */
  await R.reject(OZ, 'report.getById', { id: 'RP_NOT_EXIST' }, CODE.NOT_FOUND, '工单不存在', '读不存在的工单');
  await R.reject(OC, 'report.getById', { id: 'RP1' }, CODE.NO_PERMISSION, null, '第三人读他人工单');

  const detail = await R.succeed(OB, 'report.getById', { id: 'RP3' }, '举报人读工单详情');
  eq(detail.chat_evidence.length, 2, '带 session_id 的工单应附上整段聊天作为证据');
  eq(detail.target_user.id, 'U1', '应带上被举报人的档案');
  eq(detail.target_user.password, undefined, '被举报人档案应经过 safeUser 脱敏（password）');
  eq(detail.target_user._openid, undefined, '被举报人档案应经过 safeUser 脱敏（_openid）');

  const asAdmin = await R.succeed(OZ, 'report.getById', { id: 'RP1' }, '管理员读工单详情');
  eq(asAdmin.chat_evidence, undefined, '无 session_id 的工单不该带聊天证据字段');
  eq(asAdmin.target_user.nickName, '张三', '管理员同样能读到被举报人');
}

/* ---------- G. 举报处置 ---------- */

async function scenarioReportHandle() {
  group('G. 举报处置（report.handle / statistics）');

  seedGoods('G1', { status: 'open', audit_status: 'pass' });
  seedGoods('G2', { title: '另一条帖子', status: 'open', audit_status: 'pass' });

  /* ignore：只结案，不产生任何副作用 */
  seedReport('RP1', { type: '其他', description: '看错了' });
  const ignored = await R.succeed(OZ, 'report.handle', {
    payload: { report_id: 'RP1', handle_result: 'ignore', handle_remark: '经核实无违规' }
  }, '处置为不予处理');
  eq(ignored.status, 'handled', '结案后状态为 handled');
  eq(ignored.handler_id, 'U9', '应记录处理人');
  eq(ignored.handle_result, 'ignore', '应记录处置结论');
  eq(ignored.handle_remark, '经核实无违规', '应记录处置说明');
  eq(ignored.result_text, '不予处理', '处置结论应渲染文案');
  eq(ignored.side_effects, '', '不予处理不该有副作用');
  ok(ignored.handle_time > 0, '应记录处理时间');
  eq(sb.one('idles', 'G1').status, 'open', '不予处理不该动帖子');

  await R.reject(OZ, 'report.handle', { payload: { report_id: 'RP1', handle_result: 'warn' } },
    CODE.STATE_INVALID, '该工单已处理', '重复处置');
  await R.reject(OZ, 'report.handle', { payload: { report_id: 'RP_NOT_EXIST', handle_result: 'warn' } },
    CODE.NOT_FOUND, '工单不存在', '处置不存在的工单');

  /* warn：警告教育，同样不下架不封禁 */
  seedReport('RP2', { type: '辱骂骚扰', description: '说话难听' });
  const warned = await R.succeed(OZ, 'report.handle', {
    payload: { report_id: 'RP2', handle_result: 'warn' }
  }, '处置为警告教育');
  eq(warned.side_effects, '', '警告教育不该有副作用');
  eq(sb.dump('user_controls').length, 0, '警告教育不该下管控');
  eq(sb.one('idles', 'G1').status, 'open', '警告教育不该下架帖子');

  /* offline：下架被举报内容 */
  seedReport('RP3', { target_id: 'G1' });
  const offlined = await R.succeed(OZ, 'report.handle', {
    payload: { report_id: 'RP3', handle_result: 'offline' }
  }, '处置为下架内容');
  eq(offlined.side_effects, '帖子已下架', '下架应留下副作用文案');
  eq(sb.one('idles', 'G1').status, 'offline', '被举报帖子应下架');
  eq(sb.one('idles', 'G1').offline_reason, '举报处理下架：违禁物品', '下架原因应带上举报类型');

  /* 已终态的帖子不重复下架，副作用文案也不该出现 */
  seedReport('RP4', { target_id: 'G1' });
  const again = await R.succeed(OZ, 'report.handle', {
    payload: { report_id: 'RP4', handle_result: 'offline' }
  }, '对已下架的帖子再次处置为下架');
  eq(again.side_effects, '', '已下架的帖子不该重复产生副作用');

  /* limit_publish：下管控，end_time = start_time + days */
  seedReport('RP5', { target_id: 'G2' });
  const limited = await R.succeed(OZ, 'report.handle', {
    payload: { report_id: 'RP5', handle_result: 'limit_publish', days: 3 }
  }, '处置为限制发布 3 天');
  eq(limited.side_effects, '帖子已下架；已限制该用户发布 3 天', '限发同时下架帖子并下管控，副作用文案拼接');
  eq(sb.one('idles', 'G2').status, 'offline', '限制发布同时下架被举报内容');

  const controls = sb.dump('user_controls');
  eq(controls.length, 1, '应新增 1 条管控记录');
  const ctl = controls[0];
  eq(ctl.type, 'limit_publish', '管控类型为限制发布');
  eq(ctl.user_id, 'U1', '管控对象为被举报人');
  eq(ctl.status, 'effective', '管控立即生效');
  eq(ctl.report_id, 'RP5', '管控应回链工单，便于申诉时溯源');
  eq(ctl.operator_id, 'U9', '管控应记录操作人');
  eq(ctl.end_time - ctl.start_time, 3 * DAY, '限发时长按天折算成 end_time');
  eq(ctl.release_time, 0, '尚未解除');
  ok(ctl.reason.indexOf('举报工单 RP5') === 0, '管控原因应带上工单号，实际「' + ctl.reason + '」');
  eq(ctl._openid, undefined, '管控行不写 _openid：它不是用户自己的数据');

  /* ban：永久封禁，end_time = 0 */
  seedReport('RP6', { target_id: 'G2', type: '广告刷屏', description: '反复发广告' });
  const banned = await R.succeed(OZ, 'report.handle', {
    payload: { report_id: 'RP6', handle_result: 'ban' }
  }, '处置为模块封禁');
  eq(banned.side_effects, '已永久封禁该用户的模块权限', '封禁应留下副作用文案');
  const ban = sb.dump('user_controls', { type: 'ban' })[0];
  eq(ban.end_time, 0, '永久封禁的 end_time 为 0');
  eq(ban.status, 'effective', '封禁立即生效');

  /* days 缺省为 7 */
  seedReport('RP7', { target_id: 'G2', reporter_id: 'U3' });
  await R.succeed(OZ, 'report.handle', { payload: { report_id: 'RP7', handle_result: 'warn' } }, '结案 RP7');

  /* 处置结论白名单 */
  seedReport('RP8', { target_id: 'G2' });
  await R.reject(OZ, 'report.handle', { payload: { report_id: 'RP8', handle_result: 'delete_account' } },
    CODE.PARAM_INVALID, '处置结果不合法', '处置结论非法');
  await R.reject(OZ, 'report.handle', { payload: { report_id: 'RP8' } },
    CODE.PARAM_INVALID, '处置结果不合法', '缺处置结论');

  /* 管控类处置必须有被举报人：message 举报找不到目标时 target_user_id 为空 */
  seedReport('RP9', { target_type: 'message', target_id: 'M_GONE', target_title: '聊天消息', target_user_id: '' });
  await R.reject(OZ, 'report.handle', { payload: { report_id: 'RP9', handle_result: 'ban' } },
    CODE.PARAM_INVALID, '缺少被处置用户', '封禁一个查无此人的工单');

  /* 跨函数：被封禁的用户连发布都不允许（post 云函数读同一张 user_controls） */
  await P.reject(OA, 'goods.create', {
    data: {
      title: '被封禁者的帖子', description: '换个邻居试试', category: '母婴用品',
      type: 'exchange', exchange_for: '滑板车', condition: '九成新',
      longitude: COORDS.longitude, latitude: COORDS.latitude
    }
  }, CODE.CONTROLLED, '举报工单', '封禁期间发布应被 post 云函数拦下');

  /* statistics：后台看板 */
  const st = await R.succeed(OZ, 'report.statistics', {}, '读工单统计');
  eq(st.total, 9, '工单总量');
  eq(st.handled, 7, '已处理数');
  eq(st.pending, 2, '待处理数（RP8/RP9 校验失败，仍停在 pending）');
  eq(st.processing, 0, '处理中数');
  eq(st.by_type['违禁物品'], 6, '按类型分布：违禁物品');
  eq(st.by_type['广告刷屏'], 1, '按类型分布：广告刷屏');

  ok(sb.dump('operation_logs', { action: 'report.handle' }).length >= 7, '每次处置都应写 operation_logs 留痕');
}

/* ---------- H. 服务端机器初审 ---------- */

const risk = require(path.join(sb.FN_ROOT, 'review', 'risk'));

function goodsPayload(title, extra) {
  return Object.assign({
    title: title,
    description: '孩子长大了用不上，找个邻居换一换',
    category: '母婴用品',
    type: 'exchange',
    exchange_for: '滑板车',
    condition: '九成新'
  }, COORDS, extra || {});
}

async function scenarioMachineAudit() {
  group('H. 服务端机器初审（_shared/risk.js）');

  /* --- H1. risk.js 单元行为：词库内联后逻辑仍与客户端 core/risk.js 同源 --- */
  eq(risk.checkForbiddenGoods('出售管制刀具').pass, false, '违禁物品应被拦下');
  eq(risk.checkForbiddenGoods('九成新婴儿推车').pass, true, '正常物品应放行');
  eq(risk.checkPublish({ title: '九成新婴儿推车' }).pass, true, '正常文本应放行');

  const im = risk.checkIM('我的手机号13812345678，加我');
  eq(im.blocked, true, 'IM 文本里的手机号应被拦下');
  eq(im.hits[0].name, '手机号', 'IM 命中应带上规则名');

  /* normalize 会去空白：「私 下 转 账」不能绕过词库 */
  eq(risk.checkPublish({ description: '私 下 转 账 更 便宜' }).pass, false, '插空格不能绕过词库');

  /* 云函数就是生产侧，图片必须走异步内容安全，needAsyncAudit 恒为 true */
  eq(risk.checkImages(['c1', 'c2'], 9).needAsyncAudit, true, '图片审核应恒为异步');
  eq(risk.checkImages(['c1'], 9).pass, true, '张数未超限时图片校验通过');

  /* forbiddenTip 的文案由调用方把后台配置传进来，缺省回落到内置兜底 */
  eq(risk.forbiddenTip('后台自定义文案'), '后台自定义文案', 'forbiddenTip 应优先用后台配置');
  ok(risk.forbiddenTip('').indexOf('违禁') > -1, 'forbiddenTip 缺省应回落到兜底文案');

  /* --- H2. post 云函数：命中词库的帖子直接机审驳回，不进人工队列 --- */
  const bad = await P.succeed(OA, 'goods.create', { data: goodsPayload('出售管制刀具') }, '发布违禁物品');
  eq(sb.one('idles', bad.id).audit_status, 'machine_reject', '命中违禁清单应为机审驳回');
  eq(sb.one('idles', bad.id).status, 'rejected', '机审驳回的帖子不该上架');
  eq(sb.one('idles', bad.id).reject_reason, '命中违禁物品清单：管制刀具', '驳回原因由服务端算');

  const ad = await P.succeed(OA, 'goods.create', {
    data: goodsPayload('闲置婴儿推车', { description: '招代理，日入过千，详情私聊' })
  }, '发布广告文案');
  eq(sb.one('idles', ad.id).audit_status, 'machine_reject', '命中广告词应为机审驳回');
  ok(sb.one('idles', ad.id).reject_reason.indexOf('命中广告营销内容') === 0,
    '广告类驳回原因应带类型文案，实际「' + sb.one('idles', ad.id).reject_reason + '」');

  const good = await P.succeed(OA, 'goods.create', { data: goodsPayload('九成新婴儿推车') }, '发布正常内容');
  eq(sb.one('idles', good.id).audit_status, 'pass', '未命中词库应机审通过');
  eq(sb.one('idles', good.id).status, 'open', '未命中词库的帖子直接上架，不进人工队列');
  eq(sb.one('idles', good.id).reject_reason, '', '未命中词库不该有驳回原因');

  /* 客户端声明的 audit_status / reject_reason 一律丢弃：改包删掉客户端机审也拦得住 */
  const forged = await P.succeed(OA, 'goods.create', {
    data: goodsPayload('出售管制刀具', { audit_status: 'pass', reject_reason: '', status: 'open' })
  }, '伪造 audit_status=pass 发布违禁物品');
  eq(sb.one('idles', forged.id).audit_status, 'machine_reject', '伪造 audit_status 应被服务端覆盖');
  eq(sb.one('idles', forged.id).status, 'rejected', '伪造 status 应被服务端覆盖');
  eq(sb.one('idles', forged.id).reject_reason, '命中违禁物品清单：管制刀具', '伪造的 reject_reason 应被服务端覆盖');

  /* --- H3. 编辑：机审基于「打完补丁后的完整帖子」，与客户端 edit() 同构 --- */
  const worse = await P.succeed(OA, 'goods.update', {
    id: good.id, patch: { title: '出售管制刀具', audit_status: 'pass' }
  }, '把正常帖改成违禁内容');
  eq(worse.audit_status, 'machine_reject', '改成违禁后应为机审驳回');
  eq(worse.status, 'rejected', '改成违禁后应下架');

  const better = await P.succeed(OA, 'goods.update', {
    id: good.id, patch: { title: '九成新婴儿推车（已改）', audit_status: 'pass', reject_reason: '伪造' }
  }, '把违禁帖改回正常内容');
  eq(better.audit_status, 'pass', '改回正常后机审通过');
  eq(better.status, 'open', '改回正常后直接回上架态，不再排队人工复审');
  eq(better.reject_reason, '', '改回正常后驳回原因应清空，不采信伪造值');

  /* --- H4. user 云函数：违规评价写 pending_audit（留在审核台），正常评价直接 pass --- */
  sb.seed('swap_records', [
    { _id: 'R1', post_id: 'G1', post_type: 'exchange', from_user_id: 'U1', to_user_id: 'U2', status: 'done', deal_time: Date.now(), from_evaluated: 0, to_evaluated: 0, create_time: T0 },
    { _id: 'R2', post_id: 'G1', post_type: 'exchange', from_user_id: 'U2', to_user_id: 'U1', status: 'done', deal_time: Date.now(), from_evaluated: 0, to_evaluated: 0, create_time: T0 }
  ]);

  const badEval = await U.succeed(OA, 'evaluate.create', {
    payload: { record_id: 'R1', score: 1, content: '这个卖家是傻逼', tags: ['描述不符'] }
  }, '提交违规评价');
  eq(badEval.status, 'pending_audit', '违规评价应进人工审核队列（不是 rejected，否则审核台看不见）');
  ok(badEval.audit_remark.indexOf('命中') === 0, '违规评价应留下机审理由，实际「' + badEval.audit_remark + '」');

  const goodEval = await U.succeed(OA, 'evaluate.create', {
    payload: { record_id: 'R2', score: 5, content: '邻居很守时，物品和描述一致', tags: ['守时'] }
  }, '提交正常评价');
  eq(goodEval.status, 'pass', '正常评价应直接通过');
  eq(goodEval.audit_remark, '', '正常评价不该有机审理由');

  /* 伪造 status 同样无效 */
  const forgedEval = await U.succeed(OB, 'evaluate.create', {
    payload: { record_id: 'R1', score: 1, content: '这个卖家是傻逼', status: 'pass', audit_remark: '' }
  }, '伪造 status=pass 提交违规评价');
  eq(forgedEval.status, 'pending_audit', '伪造的评价 status 应被服务端覆盖');

  /* 违规评价确实出现在 review 的待审队列里 —— 两个云函数共用同一套词表 */
  const q = await R.succeed(OZ, 'evaluate.listPendingAudit', {}, '管理员读待审评价');
  eq(q.total, 2, '两条违规评价都应进审核台');
  q.list.forEach(function (e) {
    ok(e.audit_remark.indexOf('命中') === 0, '审核台应能看到机审理由');
  });
}

/* ---------- 入口 ---------- */

async function main() {
  const started = Date.now();
  out('review 云函数运行时冒烟测试（' + review.actions.length + ' 个 action）');

  sb.reset(); seedBase();
  await scenarioRouting();

  sb.reset(); seedBase();
  await scenarioPostAudit();

  sb.reset(); seedBase();
  await scenarioOfflineRemove();

  sb.reset(); seedBase();
  await scenarioEvaluateAudit();

  sb.reset(); seedBase();
  await scenarioReportCreate();

  sb.reset(); seedBase();
  await scenarioReportQuery();

  sb.reset(); seedBase();
  await scenarioReportHandle();

  sb.reset(); seedBase();
  await scenarioMachineAudit();

  out('\n────────────────────────────────');
  out('通过 ' + passed + ' 项，失败 ' + failures.length + ' 项，耗时 ' + (Date.now() - started) + 'ms');
  if (failures.length) {
    out('\n失败清单：');
    failures.forEach(function (f, i) { out('  ' + (i + 1) + '. ' + f); });
    process.exitCode = 1;
  } else {
    out('全部通过');
  }
}

/* 兜底：任何未捕获异常都要让退出码非 0，否则会伪装成通过 */
main().then(function () {
  /* 事件循环排空后自然退出，不调 process.exit 以免丢掉未 flush 的 stdout */
}).catch(function (e) {
  out('\n冒烟测试自身异常：' + (e && e.stack || e));
  process.exitCode = 1;
});
