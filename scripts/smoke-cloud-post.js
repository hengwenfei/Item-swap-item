/**
 * post 云函数运行时冒烟测试
 *
 *   node scripts/smoke-cloud-post.js
 *
 * 用 scripts/cloud-sandbox.js 的内存云数据库把 cloudfunctions/post 真跑一遍，
 * 覆盖 36 个 action 里状态最复杂的 apply / record 全链路，以及 goods / want 的发布与流转。
 * check-cloud-routes.js 只能证明「路由表和参数对得上」，本脚本证明「跑起来结果对」。
 *
 * 断言口径：
 *  - 成功路径断言 code === 0 且关键落库字段正确
 *  - 失败路径断言 code 与文案，文案是前端直接展示的，改了就是破坏性变更
 *  - 越权路径一律断言 NO_PERMISSION，这是本次云端化相对 mock 的核心加固点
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

const post = sb.load('post');
const CODE = require(path.join(sb.FN_ROOT, 'post', 'codes')).CODE;

/** 以指定 openid 调一次云函数。openid 传 '' 表示未登录 */
function call(openid, action, extra) {
  sb.as(openid);
  return post(Object.assign({ action: action }, extra || {}));
}

/** 断言成功并返回 data */
async function succeed(openid, action, extra, label) {
  const res = await call(openid, action, extra);
  if (!ok(res && res.ok === true, (label || action) + ' 应成功')) {
    out('        实际返回 ' + JSON.stringify(res));
    return null;
  }
  return res.data;
}

/** 断言业务失败，并校验 code 与文案片段 */
async function reject(openid, action, extra, code, msgPart, label) {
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

/* ---------- 种子 ---------- */

const OA = 'oA';   // 张三 U1：发布者
const OB = 'oB';   // 李四 U2：申请人
const OC = 'oC';   // 王五 U3：竞争申请人 / 越权者
const OZ = 'oZ';   // 管理员 U9

function seedBase() {
  sb.reset();
  /* coins:100 —— V2-plan.2 发布消耗（publish_swap −5 / publish_want −2 / publish_feed −1）
     由 spendCore 拦截，种子须预置足额柚币，否则发布链路全被 1001 拦截 */
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', avatar: 'a1', role: 'user', community_id: 'C001', credit_score: 100, coins: 100 },
    { _id: 'U2', _openid: OB, nickName: '李四', avatar: 'a2', role: 'user', community_id: 'C001', credit_score: 100, coins: 100 },
    { _id: 'U3', _openid: OC, nickName: '王五', avatar: 'a3', role: 'user', community_id: 'C002', credit_score: 90, coins: 100 },
    { _id: 'U9', _openid: OZ, nickName: '物业管理员', avatar: '', role: 'super_admin', community_id: 'C001', credit_score: 100, coins: 100 }
  ]);
  sb.seed('configs', [
    { _id: 'CFG1', config_key: 'module_switch', config_value: '1' },
    { _id: 'CFG2', config_key: 'max_daily_publish', config_value: '5' }
  ]);
}

const COORDS = { longitude: 116.397, latitude: 39.908 };

function goodsData(title, extra) {
  return Object.assign({
    title: title,
    description: '孩子长大了用不上，找个邻居换一换',
    category: '母婴用品',
    type: 'exchange',
    exchange_for: '滑板车',
    condition: '九成新'
  }, COORDS, extra || {});
}

function wantData(title, extra) {
  return Object.assign({
    title: title,
    description: '家里缺一台空气净化器，可以用小家电换',
    category: '家用电器',
    want_type: 'exchange',
    offer_desc: '电风扇 / 加湿器'
  }, COORDS, extra || {});
}

/** 发一条已过审、正在上架的闲置帖，返回帖子对象 */
async function publishGoods(openid, title, extra) {
  const created = await succeed(openid, 'goods.create', { data: goodsData(title, extra) }, '发布 ' + title);
  if (!created) { return null; }
  sb.patchRow('idles', created.id, { status: 'open', audit_status: 'pass' });
  return Object.assign({}, created, { status: 'open', audit_status: 'pass' });
}

/* ==================== 场景 ==================== */

async function scenarioRouting() {
  group('A. 路由与鉴权基线');

  eq(post.actions.length, 42, 'post 云函数应挂载 42 个 action（36 帖子域 + P3 feed 六个）');

  const res = await call(OA, 'goods.notExist');
  eq(res.ok, false, '未知 action 应失败');
  eq(res.code, CODE.PARAM_INVALID, '未知 action 的 code');

  const noAction = await call(OA, undefined);
  eq(noAction.code, CODE.PARAM_INVALID, '缺 action 的 code');

  await reject('', 'apply.listMine', {}, CODE.NOT_LOGIN, '请先登录', '未登录读我的申请');
  await reject('', 'record.listMine', {}, CODE.NOT_LOGIN, '请先登录', '未登录读成交记录');
  await reject('', 'goods.listMine', {}, CODE.NOT_LOGIN, '请先登录', '未登录读我的帖子');

  /* 客户端传的身份参数不能顶替 OPENID：U3 声称自己是 U1，仍应按 U3 鉴权 */
  const spoof = await succeed(OB, 'apply.listMine', { query: { user_id: 'U1' } }, '带伪造 user_id 的申请列表');
  if (spoof) {
    ok(spoof.list.every(function (a) { return a.from_user_id === 'U2'; }),
      'query.user_id 应被忽略，只返回 OPENID 本人的申请');
  }
}

async function scenarioPublish() {
  group('B. 发布与列表（goods）');

  await reject(OA, 'goods.create', { data: goodsData('', {}) }, CODE.PARAM_INVALID, '请填写标题', '空标题');
  await reject(OA, 'goods.create', { data: goodsData('标题', { description: '' }) }, CODE.PARAM_INVALID, '请填写详细描述', '空描述');
  await reject(OA, 'goods.create', { data: goodsData('标题', { category: '' }) }, CODE.PARAM_INVALID, '请选择物品分类', '缺分类');
  await reject(OA, 'goods.create', {
    data: goodsData('标题', { title: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一' })
  }, CODE.PARAM_INVALID, '标题不超过', '超长标题');
  await reject(OA, 'goods.create', { data: goodsData('无定位', { longitude: 0, latitude: 0 }) },
    CODE.STATE_INVALID, '请先开启定位', '无定位');

  const created = await succeed(OA, 'goods.create', { data: goodsData('九成新婴儿车') }, '发布婴儿车');
  if (!created) { return; }
  eq(created.status, 'open', '新帖机审通过应直接上架');
  eq(created.audit_status, 'pass', '新帖审核态应为机审通过');
  eq(created.nickName, '张三', '帖子应冗余发布者昵称（apply/record 的装饰依赖它）');
  eq(created.community_id, 'C001', 'community_id 应取自发布者');

  /* 客户端声称已审核通过也不能生效——审核结论只能由 review 云函数写 */
  const lied = await succeed(OA, 'goods.create', {
    data: goodsData('自称已过审', { audit_status: 'pass' })
  }, '发布时伪造 audit_status');
  if (lied) {
    eq(lied.audit_status, 'pass', '伪造的 audit_status 应被服务端重算结果覆盖');
    eq(lied.status, 'open', '伪造 audit_status 不改变服务端机审结论');
  }

  /* 机审通过的帖子直接进公开列表，不再等人工复核 */
  const pub = await succeed(OB, 'goods.list', { query: Object.assign({ community_id: 'C001' }, COORDS) }, '公开列表');
  if (pub) { eq(pub.list.length, 2, '机审通过的 2 条应直接出现在公开列表'); }

  const mine = await succeed(OA, 'goods.listMine', { query: {} }, '我的发布');
  if (mine) { eq(mine.total, 2, '我的发布应含刚发的 2 条'); }

  /* 后台人工下架仍然生效：下架态不再曝光 */
  sb.patchRow('idles', lied.id, { status: 'offline' });

  const pub2 = await succeed(OB, 'goods.list', { query: Object.assign({ community_id: 'C001' }, COORDS) }, '下架后的公开列表');
  if (pub2) { eq(pub2.list.length, 1, '下架后应只曝光剩下的 1 条'); }

  const detail = await succeed(OB, 'goods.detail', { id: created.id, viewerId: 'U2' }, '帖子详情');
  if (detail) {
    eq(detail.view_count, 1, '详情页应自增浏览数');
    eq(detail.id, created.id, '详情 id');
  }

  await reject(OB, 'goods.detail', { id: 'ID_NOT_EXIST' }, CODE.NOT_FOUND, null, '不存在的帖子详情');

  const daily = await succeed(OA, 'goods.dailyCount', {}, '今日发布数');
  eq(daily, 2, '张三今日应已发布 2 条');
}

async function scenarioApplyCreate() {
  group('C. 申请创建与校验');

  const g = await publishGoods(OA, '九成新婴儿车');
  if (!g) { return; }

  await reject(OA, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '我想换' } },
    CODE.STATE_INVALID, '不能对自己的帖子', '不能申请自己的帖子');

  await reject(OB, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '   ' } },
    CODE.PARAM_INVALID, '请填写申请留言', '空留言');

  const longMsg = new Array(120).join('换');
  await reject(OB, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: longMsg } },
    CODE.PARAM_INVALID, '申请留言不超过', '超长留言');

  await reject(OB, 'apply.create', { payload: { post_type: 'goods', post_id: 'ID_NOT_EXIST', message: '想换' } },
    CODE.NOT_FOUND, '帖子不存在', '不存在的帖子');

  /* 交换物必须是本人名下的帖子：拿别人的帖子当自己的交换物应被服务端挡住 */
  const g3 = await publishGoods(OC, '王五的滑板车');
  if (g3) {
    await reject(OB, 'apply.create', {
      payload: { post_type: 'goods', post_id: g.id, message: '用滑板车换', offer_post_id: g3.id }
    }, CODE.PARAM_INVALID, '所选交换物不可用', '拿他人帖子当交换物');
  }

  const a1 = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '我用儿童安全座椅跟你换' }
  }, '李四发起申请');
  if (!a1) { return; }
  eq(a1.status, 'pending', '新申请应为待处理');
  eq(a1.status_text, '待处理', '状态文案');
  eq(a1.from_user_id, 'U2', '申请人取自 OPENID');
  eq(a1.from_nickName, '李四', '申请人昵称');
  eq(a1.to_user_id, 'U1', '被申请人取自帖子');
  eq(a1.to_nickName, '张三', '被申请人昵称取自帖子冗余字段');
  eq(a1.post && a1.post.title, '九成新婴儿车', '装饰出的帖子标题');
  eq(a1.offer_post_id, '', '未选交换物时应为空串');
  eq(a1.time_text !== undefined, true, '应带 time_text');

  const postRow = sb.one('idles', g.id);
  eq(postRow.status, 'applying', '收到待处理申请后帖子应转为待处理申请');
  eq(postRow.apply_count, 1, '申请数应自增');

  await reject(OB, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '再申请一次' } },
    CODE.DUPLICATE, '您已提交过申请', '重复申请');

  /* 竞争申请：不同用户可以同时申请同一帖子 */
  const a2 = await succeed(OC, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '我出平衡车' }
  }, '王五竞争申请');
  if (a2) { eq(a2.id !== a1.id, true, '两条申请应是不同记录'); }

  const pending = await succeed(OA, 'apply.countPending', {}, '待处理申请数');
  eq(pending, 2, '张三应收到 2 条待处理申请');

  /* 未登录读单条申请不报错，但不给身份标记 */
  const anon = await succeed('', 'apply.getById', { applyId: a1.id }, '未登录读申请详情');
  if (anon) {
    eq(anon.is_owner, undefined, '未登录不应带 is_owner');
    eq(anon.is_applicant, undefined, '未登录不应带 is_applicant');
  }
  const asOwner = await succeed(OA, 'apply.getById', { applyId: a1.id, viewerId: 'U1' }, '发布者读申请详情');
  if (asOwner) {
    eq(asOwner.is_owner, true, '发布者 is_owner');
    eq(asOwner.is_applicant, false, '发布者 is_applicant');
  }
  await reject(OA, 'apply.getById', { applyId: 'A_NOT_EXIST' }, CODE.NOT_FOUND, '申请记录不存在', '不存在的申请');

  return { g: g, a1: a1, a2: a2 };
}

async function scenarioAgree() {
  /* C 组的申请创建校验是 D 组的前置数据，先跑它再打 D 组标题，输出顺序才与组名一致 */
  const ctxData = await scenarioApplyCreate();
  if (!ctxData || !ctxData.a1 || !ctxData.a2) { return null; }
  group('D. 申请处理：同意 / 婉拒 / 取消 / 终止');
  const g = ctxData.g; const a1 = ctxData.a1; const a2 = ctxData.a2;

  /* listMine / listReceived / listByPost 三个列表口径 */
  const sent = await succeed(OB, 'apply.listMine', { query: {} }, '我发出的申请');
  if (sent) {
    eq(sent.total, 1, '李四发出 1 条');
    eq(sent.list[0].post.status_text, '待处理申请', '列表装饰出的帖子状态文案');
  }
  const received = await succeed(OA, 'apply.listReceived', { query: {} }, '我收到的申请');
  if (received) { eq(received.total, 2, '张三收到 2 条'); }
  const byPost = await succeed(OA, 'apply.listByPost', { postId: g.id }, '帖子维度的申请列表');
  if (byPost) { eq(byPost.length, 2, '该帖子下张三可见 2 条'); }
  const byPostAsStranger = await succeed(OB, 'apply.listByPost', { postId: g.id }, '申请人看帖子维度列表');
  if (byPostAsStranger) { eq(byPostAsStranger.length, 1, '李四只应看到自己那 1 条'); }
  await reject('', 'apply.listByPost', { postId: g.id }, CODE.NOT_LOGIN, null, '未登录读帖子申请列表');
  await reject(OA, 'apply.listByPost', {}, CODE.PARAM_INVALID, '缺少帖子参数', '缺 postId');

  /* 越权与状态校验 */
  await reject(OB, 'apply.agree', { applyId: a1.id, operatorId: 'U2' },
    CODE.NO_PERMISSION, '只有发布者可以处理申请', '申请人自己同意自己的申请');
  await reject(OZ, 'apply.agree', { applyId: a1.id, operatorId: 'U9' },
    CODE.NO_PERMISSION, '只有发布者可以处理申请', '管理员代同意（业务动作不给管理员放行）');
  await reject(OA, 'apply.agree', { applyId: 'A_NOT_EXIST', operatorId: 'U1' },
    CODE.NOT_FOUND, '申请记录不存在', '同意不存在的申请');
  /* 发布者不是申请人，无权取消（mock 靠 operatorId 自证身份，云端只认 OPENID） */
  await reject(OA, 'apply.cancel', { applyId: a1.id, operatorId: 'U1' },
    CODE.NO_PERMISSION, '只有申请人可以取消', '发布者越权取消他人的申请');

  /* 同意 a1：a2 应被批量婉拒，帖子转协商中，并建立 IM 会话 */
  const agreed = await succeed(OA, 'apply.agree', { applyId: a1.id, operatorId: 'U1' }, '张三同意李四的申请');
  if (!agreed) { return null; }
  eq(agreed.status, 'agreed', '申请应转为已同意');
  eq(agreed.status_text, '已同意', '已同意文案');
  eq(agreed.agree_time > 0, true, '应记录同意时间');
  eq(agreed.session_id, 'S_' + a1.id, '会话 id 应为 S_ + apply_id');
  eq(agreed.post.status, 'negotiating', '装饰出的帖子状态应为协商中');

  const a2Row = sb.one('applies', a2.id);
  eq(a2Row.status, 'rejected', '同帖其余待处理申请应被批量婉拒');
  eq(a2Row.reject_reason, '发布者已与其他邻居达成置换意向', '批量婉拒理由');

  eq(sb.one('idles', g.id).status, 'negotiating', '帖子应转为协商中');
  const sysMsg = sb.dump('messages', { session_id: 'S_' + a1.id });
  ok(sysMsg.length >= 1, '同意后应写入首条系统消息');

  /* 已处理过的申请不能重复处理 */
  await reject(OA, 'apply.agree', { applyId: a1.id, operatorId: 'U1' },
    CODE.STATE_INVALID, '该申请已处理', '重复同意');
  await reject(OA, 'apply.reject', { applyId: a1.id, operatorId: 'U1' },
    CODE.STATE_INVALID, '该申请已处理', '同意后再婉拒');
  await reject(OB, 'apply.cancel', { applyId: a1.id, operatorId: 'U2' },
    CODE.STATE_INVALID, '对方已处理，无法取消', '已同意后取消');
  await reject(OA, 'apply.agree', { applyId: a2.id, operatorId: 'U1' },
    CODE.STATE_INVALID, '该申请已处理', '同意已被婉拒的申请');

  /* 协商中不能再接新申请 */
  await reject(OC, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '我也想换' } },
    CODE.STATE_INVALID, '正在与他人协商中', '协商中的帖子接新申请');

  /* 终止：只有协商双方可以，且帖子要回到上架 */
  await reject(OC, 'apply.terminate', { applyId: a1.id, operatorId: 'U3' },
    CODE.NO_PERMISSION, '只有协商双方可以终止', '第三人终止协商');
  await reject(OZ, 'apply.terminate', { applyId: a1.id, operatorId: 'U9' },
    CODE.NO_PERMISSION, '只有协商双方可以终止', '管理员终止协商（刻意不放行）');

  return { g: g, a1: a1, a2: a2 };
}

async function scenarioTerminate() {
  group('E. 协商终止后帖子回到上架');

  sb.reset();
  seedBase();
  const g = await publishGoods(OA, '可终止的婴儿车');
  if (!g) { return; }
  const a = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '换安全座椅' }
  }, '发起申请');
  if (!a) { return; }
  const agreed = await succeed(OA, 'apply.agree', { applyId: a.id }, '同意申请');
  if (!agreed) { return; }

  const terminated = await succeed(OB, 'apply.terminate', { applyId: a.id, reason: '临时不想换了' }, '申请人终止协商');
  if (!terminated) { return; }
  eq(terminated.status, 'canceled', '终止后申请应为已取消');
  eq(terminated.reject_reason, '临时不想换了', '终止理由应落库');
  eq(terminated.cancel_time > 0, true, '应记录取消时间');
  eq(sb.one('idles', g.id).status, 'open', '终止后帖子应回到待置换');

  /* 帖子回到上架后应可再次被申请 */
  const again = await succeed(OC, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '我出平衡车' }
  }, '终止后可再次申请');
  if (again) { eq(again.status, 'pending', '新申请应为待处理'); }

  await reject(OB, 'apply.terminate', { applyId: a.id },
    CODE.STATE_INVALID, '仅协商中的申请可终止', '重复终止');
}

async function scenarioRejectAndCancel() {
  group('F. 婉拒与取消后帖子状态回落');

  sb.reset();
  seedBase();
  const g = await publishGoods(OA, '会被婉拒的婴儿车');
  if (!g) { return; }

  /* 取消：唯一一条申请被取消后，帖子应从 applying 回到 open */
  const a1 = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '换一下' }
  }, '李四发起申请');
  if (!a1) { return; }
  eq(sb.one('idles', g.id).status, 'applying', '申请后帖子转待处理申请');

  const canceled = await succeed(OB, 'apply.cancel', { applyId: a1.id, operatorId: 'U2' }, '李四取消申请');
  if (canceled) {
    eq(canceled.status, 'canceled', '取消后状态');
    eq(canceled.cancel_time > 0, true, '取消时间');
  }
  eq(sb.one('idles', g.id).status, 'open', '全部申请结束后帖子回到待置换');

  /* 婉拒：自定义理由与默认理由 */
  const a2 = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '再试试' }
  }, '李四再次申请');
  if (!a2) { return; }
  const rejected = await succeed(OA, 'apply.reject', { applyId: a2.id, reason: '已经答应邻居了' }, '张三婉拒');
  if (rejected) {
    eq(rejected.status, 'rejected', '婉拒后状态');
    eq(rejected.reject_reason, '已经答应邻居了', '自定义婉拒理由');
  }
  eq(sb.one('idles', g.id).status, 'open', '婉拒后帖子回到待置换');

  const a3 = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '第三次' }
  }, '李四第三次申请');
  if (!a3) { return; }
  const rejectedDefault = await succeed(OA, 'apply.reject', { applyId: a3.id }, '张三无理由婉拒');
  if (rejectedDefault) { eq(rejectedDefault.reject_reason, '物品已置换出去', '缺省婉拒理由'); }

  await reject(OA, 'apply.reject', { applyId: 'A_NOT_EXIST' }, CODE.NOT_FOUND, '申请记录不存在', '婉拒不存在的申请');
}

async function scenarioRecordHappyPath() {
  group('G. 成交确认双方闭环');

  sb.reset();
  seedBase();
  const g = await publishGoods(OA, '成交用婴儿车');
  if (!g) { return; }
  const a = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '换安全座椅' }
  }, '发起申请');
  if (!a) { return; }

  /* 未同意前不能确认成交 */
  await reject(OB, 'record.confirmDeal', { payload: { apply_id: a.id, deal_place: '1 号楼下' } },
    CODE.STATE_INVALID, '请先与对方达成置换意向', 'pending 状态下确认成交');
  await reject(OB, 'record.confirmDeal', { payload: { apply_id: 'A_NOT_EXIST' } },
    CODE.NOT_FOUND, '申请记录不存在', '对不存在的申请确认成交');

  const agreed = await succeed(OA, 'apply.agree', { applyId: a.id }, '同意申请');
  if (!agreed) { return; }

  const remarkLong = new Array(220).join('备');
  await reject(OA, 'record.confirmDeal', { payload: { apply_id: a.id, remark: remarkLong } },
    CODE.PARAM_INVALID, '备注不超过', '超长备注（服务端强制，mock 只在 service 层拦）');

  await reject(OC, 'record.confirmDeal', { payload: { apply_id: a.id, deal_place: '1 号楼下' } },
    CODE.NO_PERMISSION, null, '第三人确认成交');

  /* 发布者（张三 = apply.to_user_id）先确认：记录生成但仍为 pending */
  const first = await succeed(OA, 'record.confirmDeal', {
    payload: { apply_id: a.id, deal_place: '1 号楼快递柜旁', remark: '周六上午方便' }
  }, '张三确认成交');
  if (!first) { return; }
  eq(first.finished, false, '单方确认时 finished 应为 false');
  const rec = first.record;
  eq(rec.status, 'pending', '单方确认后记录仍为待双方确认');
  eq(rec.status_text, '待双方确认', '待确认文案');
  eq(rec.from_user_id, 'U2', 'record.from_user_id 应为申请人李四');
  eq(rec.to_user_id, 'U1', 'record.to_user_id 应为发布者张三');
  eq(rec.to_confirm, 1, '发布者已确认');
  eq(rec.from_confirm, 0, '申请人尚未确认');
  eq(rec.to_confirm_time > 0, true, '发布者确认时间');
  eq(rec.deal_time, 0, '未闭环时 deal_time 应为 0');
  eq(rec.community_id, 'C001', 'community_id 应从帖子行回读，而非写死');
  eq(rec.post.title, '成交用婴儿车', '装饰出的帖子标题');
  eq(rec.evaluated_count, 0, '尚无评价');

  eq(sb.one('applies', a.id).status, 'agreed', '单方确认后申请仍为已同意');
  eq(sb.one('idles', g.id).status, 'negotiating', '单方确认后帖子仍为协商中');

  /* 重复确认不应新建第二条记录 */
  const again = await succeed(OA, 'record.confirmDeal', {
    payload: { apply_id: a.id, deal_place: '换个地方' }
  }, '张三重复确认');
  if (again) {
    eq(again.record.id, rec.id, '重复确认应命中同一条记录');
    eq(again.finished, false, '发布者重复确认不应闭环');
    eq(sb.dump('swap_records').length, 1, '成交记录应只有 1 条');
  }

  /* 发布者在申请人确认前可以撤回 */
  const revoked = await succeed(OA, 'record.revokeConfirm', { recordId: rec.id, userId: 'U1' }, '张三撤回确认');
  if (revoked) {
    eq(revoked.to_confirm, 0, '撤回后发布者确认位应清零');
    eq(revoked.to_confirm_time, 0, '撤回后确认时间应清零');
    eq(revoked.status, 'pending', '撤回后仍为待双方确认');
  }
  await reject(OC, 'record.revokeConfirm', { recordId: rec.id, userId: 'U3' },
    CODE.NO_PERMISSION, null, '第三人撤回确认');

  /* 发布者重新确认 + 申请人确认 → 闭环 */
  const reConfirm = await succeed(OA, 'record.confirmDeal', {
    payload: { apply_id: a.id, deal_place: '1 号楼快递柜旁', remark: '周六上午方便' }
  }, '张三重新确认');
  if (!reConfirm) { return; }
  eq(reConfirm.finished, false, '仍等待申请人');

  const second = await succeed(OB, 'record.confirmDeal', { payload: { apply_id: a.id } }, '李四确认成交');
  if (!second) { return; }
  eq(second.finished, true, '双方确认后 finished 应为 true');
  eq(second.record.status, 'done', '记录应转为已成交');
  eq(second.record.status_text, '已成交', '已成交文案');
  eq(second.record.deal_time > 0, true, '应记录成交时间');
  eq(second.record.deal_place, '1 号楼快递柜旁', '后确认方未填地点时应沿用先前的值');
  eq(second.record.remark, '周六上午方便', '后确认方未填备注时应沿用先前的值');
  eq(second.record.from_confirm, 1, '申请人已确认');

  eq(sb.one('applies', a.id).status, 'done', '闭环后申请应转为已完成');
  eq(sb.one('idles', g.id).status, 'done', '闭环后帖子应归档为已完成');
  eq(sb.one('idles', g.id).deal_time > 0, true, '帖子应记录成交时间');

  /* 闭环后不可再改 */
  await reject(OA, 'record.revokeConfirm', { recordId: rec.id, userId: 'U1' },
    CODE.STATE_INVALID, '双方已确认成交，无法撤回', '闭环后撤回');
  await reject(OA, 'record.confirmDeal', { payload: { apply_id: a.id } },
    CODE.STATE_INVALID, '无需重复操作', '闭环后重复确认');
  await reject(OC, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '还想换' } },
    CODE.STATE_INVALID, null, '已成交的帖子不再接申请');

  /* 读取口径 */
  const detail = await succeed(OB, 'record.getById', { recordId: rec.id, userId: 'U2' }, '申请人读成交详情');
  if (detail) {
    eq(detail.role, 'from', '李四（申请人）的角色应为 from');
    eq(detail.my_confirmed, true, '李四已确认');
    eq(detail.peer_confirmed, true, '对方已确认');
    eq(detail.peer_id, 'U1', '对方 id');
    eq(detail.peer_name, '张三', '对方昵称');
  }
  const asOwner = await succeed(OA, 'record.getById', { recordId: rec.id, userId: 'U1' }, '发布者读成交详情');
  if (asOwner) { eq(asOwner.role, 'to', '张三（发布者）的角色应为 to'); }
  await reject(OC, 'record.getById', { recordId: rec.id, userId: 'U3' },
    CODE.NO_PERMISSION, null, '第三人读成交详情');
  await reject(OZ, 'record.getById', { recordId: rec.id, userId: 'U9' },
    CODE.NO_PERMISSION, null, '管理员读成交详情（含地址备注，一律不给）');
  await reject(OA, 'record.getById', { recordId: 'R_NOT_EXIST' },
    CODE.NOT_FOUND, '成交记录不存在', '读不存在的成交记录');

  /* getByApply：当事方可读，查不到时返回 null 而非 NOT_FOUND */
  const byApply = await succeed(OA, 'record.getByApply', { applyId: a.id }, '按申请查成交记录');
  if (byApply) { eq(byApply.id, rec.id, '按申请查到的记录 id'); }
  await reject(OC, 'record.getByApply', { applyId: a.id }, CODE.NO_PERMISSION, null, '第三人按申请查成交记录');

  const none = await succeed(OA, 'record.getByApply', { applyId: 'A_NOT_EXIST' }, '按不存在的申请查成交记录');
  eq(none, null, '没有成交记录时应返回 null（前端靠它判定是否展示确认入口）');

  const mine = await succeed(OB, 'record.listMine', { query: {} }, '我的成交列表');
  if (mine) {
    eq(mine.total, 1, '李四共 1 条成交记录');
    eq(mine.list[0].role, 'from', '列表应带 role（李四为申请人）');
    eq(mine.list[0].peer_name, '张三', '列表应带对方昵称');
    eq(mine.list[0].my_evaluated, false, '列表应带 my_evaluated');
  }
  const strangerMine = await succeed(OC, 'record.listMine', { query: {} }, '无关用户的成交列表');
  if (strangerMine) { eq(strangerMine.total, 0, '无关用户不应看到他人成交记录'); }

  const stat = await succeed(OA, 'record.statistics', { userId: 'U1' }, '成交统计');
  if (stat) {
    eq(stat.total, 1, '已成交 1 次');
    eq(stat.pending, 0, '无待确认');
    eq(stat.all, 1, '合计 1 条');
  }
}

async function scenarioWantFlow() {
  group('H. 求物帖链路 + 交换物校验');

  sb.reset();
  seedBase();

  const w = await succeed(OB, 'want.create', { kind: 'want', data: wantData('求一台空气净化器') }, '发布求物帖');
  if (!w) { return; }
  eq(w.status, 'valid', '求物帖机审通过应直接生效');
  eq(w.want_type, 'exchange', '求物类型');
  sb.patchRow('wants', w.id, { status: 'valid', audit_status: 'pass' });

  const wantList = await succeed(OA, 'want.list', { kind: 'want', query: Object.assign({ community_id: 'C001' }, COORDS) }, '求物帖公开列表');
  if (wantList) { eq(wantList.total, 1, '应能查到 1 条求物帖'); }

  /* 张三用名下的闲置帖作为交换物去响应求物帖 */
  const g1 = await publishGoods(OA, '九成新电风扇');
  if (!g1) { return; }

  const badOffer = await succeed(OA, 'goods.listSelectableForApply', {}, '可选交换物列表');
  if (badOffer) { eq(badOffer.length, 1, '张三名下应有 1 件可选交换物'); }

  const applyWant = await succeed(OA, 'apply.create', {
    payload: { post_type: 'want', post_id: w.id, message: '我有一台电风扇可以换', offer_post_id: g1.id }
  }, '张三响应求物帖');
  if (!applyWant) { return; }
  eq(applyWant.post_type, 'want', '申请应记为求物帖类型');
  eq(applyWant.offer_post_id, g1.id, '交换物 id');
  eq(applyWant.offer_title, '九成新电风扇', 'offer_title 应由服务端回读，而非采信客户端');

  /* 客户端伪造 offer_title 应被服务端覆盖 */
  const w2 = await succeed(OB, 'want.create', { kind: 'want', data: wantData('再求一个加湿器') }, '发布第二条求物帖');
  if (w2) {
    sb.patchRow('wants', w2.id, { status: 'valid', audit_status: 'pass' });
    const forged = await succeed(OA, 'apply.create', {
      payload: {
        post_type: 'want', post_id: w2.id, message: '这个也能换',
        offer_post_id: g1.id, offer_title: '伪造的黄金标题'
      }
    }, '伪造 offer_title 的申请');
    if (forged) { eq(forged.offer_title, '九成新电风扇', '伪造的 offer_title 应被服务端回读值覆盖'); }
  }

  /* 求物帖不参与 applying 状态流转 */
  eq(sb.one('wants', w.id).status, 'valid', '求物帖收到申请后状态不变（无 applying 态）');

  /* 求物帖的成交闭环：community_id 同样从帖子行回读 */
  const agreed = await succeed(OB, 'apply.agree', { applyId: applyWant.id }, '李四同意求物申请');
  if (!agreed) { return; }
  eq(sb.one('wants', w.id).status, 'negotiating', '同意后求物帖转协商中');

  const confirm1 = await succeed(OA, 'record.confirmDeal', {
    payload: { apply_id: applyWant.id, deal_place: '小区门口' }
  }, '张三确认成交');
  if (!confirm1) { return; }
  eq(confirm1.record.community_id, 'C001', '求物帖成交的 community_id 取自帖子');
  const confirm2 = await succeed(OB, 'record.confirmDeal', { payload: { apply_id: applyWant.id } }, '李四确认成交');
  if (confirm2) {
    eq(confirm2.finished, true, '双方确认后闭环');
    eq(sb.one('wants', w.id).status, 'done', '闭环后求物帖归档');
  }

  /* 求物帖终止后回到 valid（而非 open）。
     另开一条 w3：w2 上已有李四那笔伪造标题的 pending 申请，
     同一人在同一帖子上再申请会被查重挡住，那是 C 组已断言过的行为。 */
  const w3 = await succeed(OB, 'want.create', { kind: 'want', data: wantData('求一个加湿器') }, '发布第三条求物帖');
  if (w3) {
    sb.patchRow('wants', w3.id, { status: 'valid', audit_status: 'pass' });
    const a3 = await succeed(OA, 'apply.create', {
      payload: { post_type: 'want', post_id: w3.id, message: '我这个能换', offer_post_id: g1.id }
    }, '对第三条求物帖发起申请');
    if (a3) {
      const ag3 = await succeed(OB, 'apply.agree', { applyId: a3.id }, '同意第三条');
      if (ag3) {
        eq(sb.one('wants', w3.id).status, 'negotiating', '同意后求物帖转协商中');
        const t3 = await succeed(OB, 'apply.terminate', { applyId: a3.id }, '终止第三条协商');
        if (t3) { eq(sb.one('wants', w3.id).status, 'valid', '求物帖终止后应回到有效'); }
      }
    }
  }
}

async function scenarioPauseAndOffline() {
  group('I. 暂停 / 下架对申请的影响');

  sb.reset();
  seedBase();
  const g = await publishGoods(OA, '可暂停的婴儿车');
  if (!g) { return; }

  const paused = await succeed(OA, 'goods.setPause', { id: g.id, flag: 1 }, '暂停接受申请');
  if (paused) { eq(paused.pause_flag, 1, '暂停标记'); }

  await reject(OB, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '想换' } },
    CODE.STATE_INVALID, '对方已暂停接受申请', '暂停中发起申请');

  const hidden = await succeed(OB, 'goods.list', { query: Object.assign({ community_id: 'C001' }, COORDS) }, '暂停期间的公开列表');
  if (hidden) { eq(hidden.total, 0, '暂停的帖子不应在公开列表曝光'); }

  const selectable = await succeed(OA, 'goods.listSelectableForApply', {}, '暂停期间的可选交换物');
  if (selectable) { eq(selectable.length, 0, '暂停的帖子不能作为交换物'); }

  await succeed(OA, 'goods.setPause', { id: g.id, flag: 0 }, '恢复接受申请');
  const resumed = await succeed(OB, 'apply.create', {
    payload: { post_type: 'goods', post_id: g.id, message: '现在能换了吗' }
  }, '恢复后发起申请');

  /* 下架后不能同意申请 */
  if (resumed) {
    await succeed(OA, 'goods.setStatus', { id: g.id, status: 'offline' }, '手动下架');
    eq(sb.one('idles', g.id).status, 'offline', '帖子应已下架');
    await reject(OA, 'apply.agree', { applyId: resumed.id },
      CODE.STATE_INVALID, '帖子已结束，无法同意申请', '下架后同意申请');
  }

  /* 已下架的帖子不能再接新申请 */
  await reject(OC, 'apply.create', { payload: { post_type: 'goods', post_id: g.id, message: '换吗' } },
    CODE.STATE_INVALID, '当前状态不可申请', '下架后发起新申请');
}

async function scenarioControls() {
  group('J. 管控与模块开关对写操作的拦截');

  sb.reset();
  seedBase();

  /* 封禁用户不能发布 */
  sb.seed('user_controls', [{
    _id: 'CTL1', user_id: 'U2', type: 'ban', status: 'effective',
    reason: '发布违规信息', start_time: Date.now() - 1000, end_time: 0
  }]);
  await reject(OB, 'goods.create', { data: goodsData('被封禁者的帖子') },
    CODE.CONTROLLED, '发布违规信息', '封禁期间发布');

  /* 限发到期应被惰性判定为过期，不再拦发布 */
  sb.reset();
  seedBase();
  sb.seed('user_controls', [{
    _id: 'CTL2', user_id: 'U2', type: 'limit_publish', status: 'effective',
    reason: '短期限制发布', start_time: Date.now() - 86400000, end_time: Date.now() - 1000
  }]);
  const afterExpire = await succeed(OB, 'goods.create', { data: goodsData('限发已过期的帖子') }, '限发期满后发布');
  if (afterExpire) { eq(afterExpire.status, 'open', '过期管控不应再拦发布'); }
  eq(sb.one('user_controls', 'CTL2').status, 'expired', '过期管控应被回写为 expired');

  /* 模块总开关关闭 */
  sb.reset();
  seedBase();
  sb.patchRow('configs', 'CFG1', { config_value: '0' });
  await reject(OA, 'goods.create', { data: goodsData('模块关闭时的帖子') },
    CODE.MODULE_CLOSED, null, '模块维护中禁止发布');
  const readStillWorks = await succeed(OA, 'goods.listMine', { query: {} }, '模块关闭时仍可读取');
  if (readStillWorks) { eq(readStillWorks.total, 0, '读取不受模块开关影响'); }
}

/* ==================== 入口 ==================== */

async function main() {
  const started = Date.now();
  out('post 云函数运行时冒烟测试（' + post.actions.length + ' 个 action）');

  seedBase();
  await scenarioRouting();

  sb.reset(); seedBase();
  await scenarioPublish();

  sb.reset(); seedBase();
  await scenarioAgree();

  await scenarioTerminate();
  await scenarioRejectAndCancel();
  await scenarioRecordHappyPath();
  await scenarioWantFlow();
  await scenarioPauseAndOffline();
  await scenarioControls();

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
