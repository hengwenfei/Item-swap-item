/**
 * track / banner / news / dazi 四个云函数的运行时冒烟测试（c3-8）
 *
 * 这四个函数没有客户端 ROUTES（一期末 / P3+ 页面的服务端数据源，
 * 已在 check-cloud-routes.js 的 SERVER_ONLY 登记），本脚本证明：
 *   ① track：report 未登录可写 stats、事件名白名单卡死；list / daily 仅管理员，
 *      daily 按天 group 且 UV 按 openid 去重（P9 数据看板「活跃 UV = 去重 openid」）；
 *   ② banner：list 公开读只出 online、sort 升序、comms 小区隔离生效；
 *      管理端 CRUD 的 pos/type 校验（type=page 必须有 url）与上下线；
 *   ③ news：list/detail 只出 published；用户 submit 机审分流（通过 → pending
 *      待人工复核 / 命中 → rejected 落库留档）；管理端录入直接 draft/published；
 *   ④ dazi：帖子先审后发（机审 → pending/rejected，list 只出 online、置顶优先），
 *      评论机审拦截直发，删帖连带删评论、删评论联动 comment_count。
 *
 * 运行：node scripts/smoke-cloud-p3.js
 */
const fs = require('fs');
const path = require('path');
const sandboxFactory = require('./cloud-sandbox');

const sb = sandboxFactory.create();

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

const track = sb.load('track');
const banner = sb.load('banner');
const news = sb.load('news');
const dazi = sb.load('dazi');
const CODE = require(path.join(sb.FN_ROOT, 'track', 'codes')).CODE;

function helpers(fn) {
  function call(openid, action, extra) {
    sb.as(openid);
    return fn(Object.assign({ action: action }, extra || {}));
  }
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

const T = helpers(track);
const B = helpers(banner);
const N = helpers(news);
const D = helpers(dazi);

/* ==================== 种子 ==================== */

const OA = 'oA';   // 张三 U1：普通用户，小区 C001
const OB = 'oB';   // 李四 U2：普通用户，小区 C002
const OZ = 'oZ';   // 物业 U9：super_admin
const T0 = 1700000000000;

function seedUsers() {
  sb.seed('users', [
    { _id: 'U1', _openid: OA, nickName: '张三', role: 'user', community_id: 'C001', coins: 0, create_time: T0 },
    { _id: 'U2', _openid: OB, nickName: '李四', role: 'user', community_id: 'C002', coins: 0, create_time: T0 + 1000 },
    { _id: 'U9', _openid: OZ, nickName: '物业管理员', role: 'super_admin', community_id: 'C001', coins: 0, create_time: T0 + 2000 }
  ]);
}

function seedConfigs() {
  sb.seed('configs', [
    { _id: 'CFG1', config_key: 'text_forbidden', config_value: '测试拦截提示文案', create_time: T0, update_time: T0 }
  ]);
}

/* ==================== A. track ==================== */

async function testTrackReport() {
  group('A1. track.report —— 未登录可写、事件名白名单、extra 限长');
  sb.reset();
  seedUsers();

  const r1 = await T.succeed('', 'track.report', { event: 'app_launch', page: 'pages/launch/launch' }, '未登录上报 app_launch');
  eq(r1 && r1.tracked, true, '未登录上报返回 tracked');
  const rows1 = sb.dump('stats');
  eq(rows1.length, 1, 'stats 落库 1 条');
  eq(rows1[0].openid, '', '未登录 openid 为空串');
  eq(rows1[0].event, 'app_launch', 'event 原样落库');

  await T.succeed(OA, 'track.report', { event: 'page_view', page: 'pages/home/home', comm: 'C001', extra: { seg: 'news' }, ts: T0 }, '登录上报 page_view');
  const rows2 = sb.dump('stats', { event: 'page_view' });
  eq(rows2.length, 1, '第二条 stats 落库');
  eq(rows2[0].openid, OA, '登录用户 openid 落库');
  eq(rows2[0].comm, 'C001', 'comm 原样落库');

  await T.succeed(OA, 'track.report', { event: 'app_launch', page: 'pages/launch/launch' }, '同用户再报一条');
  await T.reject(OA, 'track.report', { event: 'foo_bar', page: 'x' }, CODE.PARAM_INVALID, '未知的埋点事件', '白名单外事件');
  await T.reject(OA, 'track.report', { event: '', page: 'x' }, CODE.PARAM_INVALID, null, '空事件名');
  await T.reject(OA, 'track.report',
    { event: 'page_view', page: 'x', extra: { s: 'x'.repeat(2000) } },
    CODE.PARAM_INVALID, 'extra', 'extra 超 1KB');
}

async function testTrackReadGuard() {
  group('A2. track.list / track.daily —— 管理端专属，UV 按 openid 去重');
  sb.reset();
  seedUsers();

  await T.reject('', 'track.list', {}, CODE.NOT_LOGIN, null, '未登录 list');
  await T.reject(OA, 'track.list', {}, CODE.NO_PERMISSION, '管理员', '普通用户 list');
  await T.reject(OA, 'track.daily', {}, CODE.NO_PERMISSION, null, '普通用户 daily');

  /* 造数：oA 两条 + oB 一条 + 未登录一条 → 今天 pv=4，uv=2（空 openid 不计 UV） */
  await T.succeed(OA, 'track.report', { event: 'app_launch', page: 'p1' });
  await T.succeed(OA, 'track.report', { event: 'home_seg', page: 'p2' });
  await T.succeed(OB, 'track.report', { event: 'app_launch', page: 'p1' });
  await T.succeed('', 'track.report', { event: 'app_launch', page: 'p1' });

  const list = await T.succeed(OZ, 'track.list', { query: { event: 'app_launch' } }, '管理员按事件过滤');
  eq(list.total, 3, 'app_launch 明细 3 条');

  const daily = await T.succeed(OZ, 'track.daily', { query: { days: 30 } }, '管理员 daily');
  eq(daily.list.length, 1, '全部落在同一天');
  const today = daily.list[0];
  eq(today.pv, 4, '当天 pv=4');
  eq(today.uv, 2, '当天 uv=2（空 openid 不计）');
  eq(today.events.app_launch, 3, 'app_launch 3 次');
  eq(today.events.home_seg, 1, 'home_seg 1 次');
}

/* ==================== B. banner ==================== */

function seedBanners() {
  sb.seed('banners', [
    { _id: 'B1', pos: 'home', title: '全站一', sub: '', type: 'none', url: '', video: '', sort: 2, status: 'online', comms: [], create_time: T0, update_time: T0 },
    { _id: 'B2', pos: 'home', title: '本小区', sub: '', type: 'none', url: '', video: '', sort: 1, status: 'online', comms: ['C001'], create_time: T0 + 1, update_time: T0 + 1 },
    { _id: 'B3', pos: 'home', title: '已下线', sub: '', type: 'none', url: '', video: '', sort: 0, status: 'offline', comms: [], create_time: T0 + 2, update_time: T0 + 2 },
    { _id: 'B4', pos: 'home', title: '别的小区', sub: '', type: 'none', url: '', video: '', sort: 3, status: 'online', comms: ['C002'], create_time: T0 + 3, update_time: T0 + 3 },
    { _id: 'B5', pos: 'swap', title: '置换位', sub: '', type: 'none', url: '', video: '', sort: 0, status: 'online', comms: [], create_time: T0 + 4, update_time: T0 + 4 }
  ]);
}

async function testBannerList() {
  group('B1. banner.list —— 公开读：online + sort 升序 + comms 隔离');
  sb.reset();
  seedUsers();
  seedBanners();

  const c001 = await B.succeed('', 'banner.list', { query: { pos: 'home', community_id: 'C001' } }, '未登录读 home');
  eq(c001.map(function (r) { return r.id; }), ['B2', 'B1'], 'C001 只看到全站 + 本小区，sort 升序');

  const noComm = await B.succeed('', 'banner.list', { query: { pos: 'home' } }, '不带小区读 home');
  eq(noComm.map(function (r) { return r.id; }), ['B2', 'B1', 'B4'], '不带小区看到全部 online');

  const swap = await B.succeed('', 'banner.list', { query: { pos: 'swap' } }, '读 swap 位');
  eq(swap.map(function (r) { return r.id; }), ['B5'], 'pos 过滤生效');

  await B.reject('', 'banner.list', { query: { pos: 'xxx' } }, CODE.PARAM_INVALID, '投放位', '非法 pos');
  await B.reject('', 'banner.list', { query: {} }, CODE.PARAM_INVALID, null, '缺 pos');
}

async function testBannerAdmin() {
  group('B2. banner 管理端 CRUD —— 鉴权 + pos/type 校验 + 上下线');
  sb.reset();
  seedUsers();
  seedBanners();

  await B.reject(OA, 'banner.listAll', {}, CODE.NO_PERMISSION, null, '普通用户 listAll');
  await B.reject(OA, 'banner.create', { payload: { pos: 'home', title: 'x' } }, CODE.NO_PERMISSION, null, '普通用户 create');

  const all = await B.succeed(OZ, 'banner.listAll', { query: { pos: 'home' } }, '管理员 listAll');
  eq(all.length, 4, 'listAll 含下线共 4 条');

  await B.reject(OZ, 'banner.create', { payload: { pos: 'xxx', title: 'x' } }, CODE.PARAM_INVALID, '投放位', 'pos 非法');
  await B.reject(OZ, 'banner.create', { payload: { pos: 'home', title: '' } }, CODE.PARAM_INVALID, '主标题', '缺标题');
  await B.reject(OZ, 'banner.create', { payload: { pos: 'home', title: 'x', type: 'page' } }, CODE.PARAM_INVALID, '页面路径', 'type=page 缺 url');
  await B.reject(OZ, 'banner.create', { payload: { pos: 'home', title: 'x', type: 'video' } }, CODE.PARAM_INVALID, '视频地址', 'type=video 缺 video');

  const created = await B.succeed(OZ, 'banner.create',
    { payload: { pos: 'dazi', title: '搭子位', sub: '副标', type: 'page', url: '/pages/dazi/dazi', sort: 5 } },
    '合法 create');
  eq(created.pos, 'dazi', 'create 落库 pos');
  eq(created.status, 'online', 'create 默认 online');

  await B.reject(OZ, 'banner.update', { id: created.id, payload: { type: 'page', url: '' } },
    CODE.PARAM_INVALID, '页面路径', 'update 合并后缺 url');
  const off = await B.succeed(OZ, 'banner.update', { id: created.id, payload: { status: 'offline' } }, 'update 下线');
  eq(off.status, 'offline', 'update 落库 offline');
  const daziList = await B.succeed('', 'banner.list', { query: { pos: 'dazi' } }, '下线后公开读');
  eq(daziList.length, 0, '下线后公开列表为空');

  await B.succeed(OZ, 'banner.remove', { id: created.id }, 'remove');
  eq(sb.one('banners', created.id), null, 'remove 后文档不存在');
  await B.reject(OZ, 'banner.remove', { id: 'NO_SUCH' }, CODE.NOT_FOUND, null, 'remove 不存在');
  await B.reject(OZ, 'banner.update', { id: 'NO_SUCH', payload: {} }, CODE.NOT_FOUND, null, 'update 不存在');
}

/* ==================== C. news ==================== */

function seedNews() {
  sb.seed('news', [
    { _id: 'N1', cat: '商家', title: '超市开业', summary: '摘', content: '正文一', source: '街道发布', status: 'published', comms: [], view_count: 0, create_time: T0, update_time: T0 },
    { _id: 'N2', cat: '商家', title: '药店营业', summary: '摘', content: '正文二', source: '邻居提供', status: 'published', comms: ['C002'], view_count: 0, create_time: T0 + 1, update_time: T0 + 1 },
    { _id: 'N3', cat: '物业', title: '草稿', summary: '', content: '未发布', source: '物业', status: 'draft', comms: [], view_count: 0, create_time: T0 + 2, update_time: T0 + 2 }
  ]);
}

async function testNewsRead() {
  group('C1. news.list / news.detail —— 只出 published + 不按小区隔离 + 浏览数');
  sb.reset();
  seedUsers();
  seedNews();

  const c001 = await N.succeed('', 'news.list', { query: { cat: '商家', community_id: 'C001' } }, 'C001 读商家');
  eq(c001.list.map(function (r) { return r.id; }), ['N2', 'N1'], 'C001 视角不再按小区隔离（N1 + N2 均可见）');

  const c002 = await N.succeed('', 'news.list', { query: { cat: '商家', community_id: 'C002' } }, 'C002 读商家');
  eq(c002.list.map(function (r) { return r.id; }), ['N2', 'N1'], 'C002 按时间倒序看到两条');

  const all = await N.succeed('', 'news.list', { query: {} }, '全量读');
  eq(all.total, 2, '草稿不出现在公开列表');

  const d = await N.succeed('', 'news.detail', { id: 'N1' }, '详情浏览数 +1');
  eq(d.view_count, 1, '返回值含本次浏览');
  eq(sb.one('news', 'N1').view_count, 1, '落库浏览数 +1');

  await N.reject('', 'news.detail', { id: 'N3' }, CODE.NOT_FOUND, null, '草稿详情不可见');
  await N.reject('', 'news.detail', { id: 'NO_SUCH' }, CODE.NOT_FOUND, null, '详情不存在');
}

async function testNewsSubmit() {
  group('C2. news.submit —— 用户投稿先审后发（pending 待人工核实 / rejected 留档）');
  sb.reset();
  seedUsers();
  seedConfigs();

  await N.reject('', 'news.submit', { payload: { cat: '停车场', title: 'x', content: 'y' } }, CODE.NOT_LOGIN, null, '未登录投稿');
  await N.reject(OA, 'news.submit', { payload: { cat: '不存在类', title: 'x', content: 'y' } }, CODE.PARAM_INVALID, '分类', '分类非法');
  await N.reject(OA, 'news.submit', { payload: { cat: '停车场', title: '', content: 'y' } }, CODE.PARAM_INVALID, '标题', '缺标题');

  const created = await N.succeed(OA, 'news.submit',
    { payload: { cat: '停车场', title: '东门停车场维修', content: '本周五起维修三天，请绕行西门。' } },
    '合法投稿');
  eq(created.status, 'pending', '机审通过 → pending 待人工核实（先审后发）');
  eq(created.audit_status, 'pending', 'audit_status 留痕 pending');
  eq(created.source, '邻居提供', '投稿来源默认「邻居提供」');
  eq(created.comms, ['C001'], '投稿 comms 取用户小区');

  const pub = await N.succeed('', 'news.list', { query: { cat: '停车场' } }, '投稿公开读');
  eq(pub.total, 0, '待审核投稿不进公开列表');

  await N.reject(OA, 'news.submit',
    { payload: { cat: '商家', title: '管制刀具甩卖', content: '好东西快来' } },
    CODE.RISK_BLOCKED, '测试拦截提示文案', '机审命中');
  const rej = sb.dump('news', { title: '管制刀具甩卖' });
  eq(rej.length, 1, '机审命中仍落库留档');
  eq(rej[0].status, 'rejected', '命中行 status=rejected');
  eq(rej[0].audit_status, 'machine_reject', '命中行 audit_status=machine_reject');
  ok(String(rej[0].reject_reason || '').length > 0, 'reject_reason 由服务端算出');
}

async function testNewsAdmin() {
  group('C3. news 管理端 CRUD —— 直接 draft/published，不跑机审');
  sb.reset();
  seedUsers();
  seedNews();

  await N.reject(OA, 'news.listAll', {}, CODE.NO_PERMISSION, null, '普通用户 listAll');
  const all = await N.succeed(OZ, 'news.listAll', { query: { status: 'draft' } }, '管理员按状态过滤');
  eq(all.total, 1, 'listAll 能看到草稿');

  const created = await N.succeed(OZ, 'news.create',
    { payload: { cat: '物业', title: '停水通知', content: '周三上午停水检修。', status: 'published' } },
    '管理端直接发布');
  eq(created.status, 'published', '管理端录入直接 published');
  eq(created.audit_status, 'pass', '管理端录入 audit_status=pass');
  const pub = await N.succeed('', 'news.list', { query: { cat: '物业' } }, '发布后公开读');
  eq(pub.total, 1, '发布后公开可见');

  await N.reject(OZ, 'news.create',
    { payload: { cat: '物业', title: 'x', content: 'y', status: 'pending' } },
    CODE.PARAM_INVALID, 'draft / published', '管理端不能录入 pending');

  const upd = await N.succeed(OZ, 'news.update', { id: created.id, payload: { title: '停水通知（改）', status: 'draft' } }, '管理端改回草稿');
  eq(upd.title, '停水通知（改）', 'update 标题落库');
  eq(upd.status, 'draft', 'update 状态落库');

  await N.succeed(OZ, 'news.remove', { id: created.id }, '管理端删除');
  eq(sb.one('news', created.id), null, 'remove 后文档不存在');
}

/* ==================== D. dazi ==================== */

async function testDaziCreate() {
  group('D1. dazi.create —— 先审后发：机审 → pending/rejected，list 只出 online');
  sb.reset();
  seedUsers();
  seedConfigs();

  await D.reject('', 'dazi.create', { payload: { title: 'x', cat: '运动健身', description: 'y' } }, CODE.NOT_LOGIN, null, '未登录发布');
  await D.reject(OA, 'dazi.create', { payload: { title: 'x', cat: '不存在', description: 'y' } }, CODE.PARAM_INVALID, '分类', '分类非法');
  await D.reject(OA, 'dazi.create',
    { payload: { title: 'x', cat: '运动健身', description: 'y', images: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] } },
    CODE.PARAM_INVALID, '9 张', '图片超 9 张');

  const created = await D.succeed(OA, 'dazi.create',
    { payload: { title: '周末羽毛球局', cat: '运动健身', description: '周六上午九点，球馆见。', images: ['a.jpg'] } },
    '合法发布');
  eq(created.status, 'online', '机审通过 → online 直接展示');
  eq(created.audit_status, 'pass', 'audit_status 留痕 pass');
  eq(created.comms, ['C001'], 'comms 取发起人小区');

  const pub = await D.succeed('', 'dazi.list', { query: {} }, '发布后公开读');
  eq(pub.total, 1, '机审通过的帖子直接上公开列表');

  await D.reject(OA, 'dazi.create',
    { payload: { title: '组队买管制刀具', cat: '不存在', description: '懂的都懂' } },
    CODE.PARAM_INVALID, '分类', '机审前先卡分类白名单（「其他」自 P5 起为合法分类，样本须用永真非法值）');
  await D.reject(OA, 'dazi.create',
    { payload: { title: '管制刀具拼单', cat: '学习备考', description: '懂的都懂' } },
    CODE.RISK_BLOCKED, '测试拦截提示文案', '机审命中');
  const rej = sb.dump('dazi_posts', { title: '管制刀具拼单' });
  eq(rej.length, 1, '命中落库留档');
  eq(rej[0].status, 'rejected', '命中行 rejected');

  const mine = await D.succeed(OA, 'dazi.listMine', { query: {} }, '我的发布');
  eq(mine.total, 2, 'listMine 含 online 与 rejected');
}

async function testDaziListDetail() {
  group('D2. dazi.list / detail —— online 可见、置顶优先、浏览数、非上线帖权限');
  sb.reset();
  seedUsers();
  sb.seed('dazi_posts', [
    { _id: 'DZ1', user_id: 'U1', nickName: '张三', title: '普通帖', cat: '饭搭子', description: '正文', images: [], top: 0, official: 0, status: 'online', comms: [], view_count: 0, comment_count: 0, create_time: T0 + 100, update_time: T0 },
    { _id: 'DZ2', user_id: 'U2', nickName: '李四', title: '置顶帖', cat: '饭搭子', description: '正文', images: [], top: 1, official: 0, status: 'online', comms: [], view_count: 0, comment_count: 0, create_time: T0 + 50, update_time: T0 },
    { _id: 'DZ3', user_id: 'U1', nickName: '张三', title: '待审帖', cat: '饭搭子', description: '正文', images: [], top: 0, official: 0, status: 'pending', comms: [], view_count: 0, comment_count: 0, create_time: T0 + 200, update_time: T0 }
  ]);

  const list = await D.succeed('', 'dazi.list', { query: {} }, '公开读列表');
  eq(list.list.map(function (r) { return r.id; }), ['DZ2', 'DZ1'], '置顶优先，其余时间倒序，pending 不可见');

  const d = await D.succeed('', 'dazi.detail', { id: 'DZ1' }, 'online 详情');
  eq(d.view_count, 1, 'online 浏览数 +1');

  await D.reject(OB, 'dazi.detail', { id: 'DZ3' }, CODE.NOT_FOUND, null, '他人看不到 pending 帖');
  const ownPending = await D.succeed(OA, 'dazi.detail', { id: 'DZ3' }, '本人可见 pending 帖');
  eq(ownPending.id, 'DZ3', '本人 pending 详情可见');
  eq(ownPending.view_count, 0, 'pending 不计浏览');
  const adminView = await D.succeed(OZ, 'dazi.detail', { id: 'DZ3' }, '管理员可见 pending 帖');
  eq(adminView.id, 'DZ3', '管理员 pending 详情可见');
}

async function testDaziComments() {
  group('D3. dazi 评论 —— 机审拦截直发、计数联动、归属校验');
  sb.reset();
  seedUsers();
  seedConfigs();
  sb.seed('dazi_posts', [
    { _id: 'DZ1', user_id: 'U1', nickName: '张三', title: '球局', cat: '运动健身', description: '正文', images: [], top: 0, official: 0, status: 'online', comms: [], view_count: 0, comment_count: 0, create_time: T0, update_time: T0 },
    { _id: 'DZ9', user_id: 'U1', nickName: '张三', title: '待审', cat: '运动健身', description: '正文', images: [], top: 0, official: 0, status: 'pending', comms: [], view_count: 0, comment_count: 0, create_time: T0, update_time: T0 }
  ]);

  await D.reject('', 'dazi.comment', { payload: { post_id: 'DZ1', content: 'x' } }, CODE.NOT_LOGIN, null, '未登录评论');
  await D.reject(OB, 'dazi.comment', { payload: { post_id: 'DZ9', content: 'x' } }, CODE.NOT_FOUND, null, 'pending 帖不可评论');
  await D.reject(OB, 'dazi.comment', { payload: { post_id: 'DZ1', content: '' } }, CODE.PARAM_INVALID, '评论内容', '空评论');

  const c1 = await D.succeed(OB, 'dazi.comment', { payload: { post_id: 'DZ1', content: '还带人吗' } }, '合法评论');
  eq(c1.status, 'online', '评论直发 online');
  eq(sb.one('dazi_posts', 'DZ1').comment_count, 1, '评论数 +1');

  const c2 = await D.succeed(OA, 'dazi.comment', { payload: { post_id: 'DZ1', content: '还有一个位' } }, '楼主回复');
  eq(sb.one('dazi_posts', 'DZ1').comment_count, 2, '评论数再 +1');

  await D.reject(OB, 'dazi.comment', { payload: { post_id: 'DZ1', content: '出售管制刀具' } },
    CODE.RISK_BLOCKED, '测试拦截提示文案', '评论机审命中');
  eq(sb.one('dazi_posts', 'DZ1').comment_count, 2, '命中不入库不计数');

  const list = await D.succeed('', 'dazi.comments', { query: { post_id: 'DZ1' } }, '评论列表');
  eq(list.list.map(function (r) { return r.id; }), [c1.id, c2.id], '按时间正序');

  await D.reject(OA, 'dazi.removeComment', { id: c1.id }, CODE.NO_PERMISSION, null, '删他人评论');
  await D.succeed(OB, 'dazi.removeComment', { id: c1.id }, '删自己的评论');
  eq(sb.one('dazi_posts', 'DZ1').comment_count, 1, '删评论计数 -1');
}

async function testDaziRemove() {
  group('D4. dazi.remove —— 删帖连带删评论，归属校验');
  sb.reset();
  seedUsers();
  sb.seed('dazi_posts', [
    { _id: 'DZ1', user_id: 'U1', nickName: '张三', title: '球局', cat: '运动健身', description: '正文', images: [], top: 0, official: 0, status: 'online', comms: [], view_count: 0, comment_count: 2, create_time: T0, update_time: T0 }
  ]);
  sb.seed('dazi_comments', [
    { _id: 'DC1', post_id: 'DZ1', user_id: 'U2', nickName: '李四', content: '报名', status: 'online', create_time: T0 + 1, update_time: T0 + 1 },
    { _id: 'DC2', post_id: 'DZ1', user_id: 'U1', nickName: '张三', content: '满员', status: 'online', create_time: T0 + 2, update_time: T0 + 2 }
  ]);

  await D.reject(OB, 'dazi.remove', { id: 'DZ1' }, CODE.NO_PERMISSION, null, '删他人帖');
  const res = await D.succeed(OA, 'dazi.remove', { id: 'DZ1' }, '删自己的帖');
  eq(res.removed_comments, 2, '连带删 2 条评论');
  eq(sb.one('dazi_posts', 'DZ1'), null, '帖已删');
  eq(sb.dump('dazi_comments', { post_id: 'DZ1' }).length, 0, '评论已清空');
}

/* ==================== 主流程 ==================== */

async function main() {
  out('track / banner / news / dazi 云函数运行时冒烟');
  await testTrackReport();
  await testTrackReadGuard();
  await testBannerList();
  await testBannerAdmin();
  await testNewsRead();
  await testNewsSubmit();
  await testNewsAdmin();
  await testDaziCreate();
  await testDaziListDetail();
  await testDaziComments();
  await testDaziRemove();

  out('\n结果：通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
  if (failures.length) {
    out('失败清单：');
    failures.forEach(function (f) { out('  - ' + f); });
    process.exitCode = 1;
  }
}

main().catch(function (e) {
  out('冒烟脚本自身异常：' + (e && e.stack || e));
  process.exitCode = 1;
});
