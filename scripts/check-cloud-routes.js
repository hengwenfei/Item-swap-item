#!/usr/bin/env node
/**
 * c3-7 断言脚本 —— 云函数侧 action 表与客户端 ROUTES 严格对齐
 *
 * 用法：node scripts/check-cloud-routes.js
 * 退出码：0 = 全部通过；1 = 存在 FAIL
 *
 * ── 为什么必须静态解析而不能 require ─────────────────────
 * 两侧都 require 不动：
 *   · adapters/cloud/index.js → core/cloud.js → wx.cloud，Node 里没有 wx
 *   · cloudfunctions/<fn>/lib.js → wx-server-sdk，本仓库零 npm 依赖，没装
 * 所以这里对源文件做正则/花括号配对解析。代价是解析器只认现有书写风格
 * （ROUTES 一行一条、mount 表键名带引号），风格大改时脚本要跟着改 ——
 * 换来的是「不需要为了跑检查而安装依赖」，与项目零依赖约束一致。
 *
 * ── 三组断言 ─────────────────────────────────────────────
 * A. action 双向对齐（FAIL）
 *    客户端每条路由展开成 '<group>.<method>' 并按 CLOUD.fn 归到云函数，
 *    与云函数目录里 lib.mount({...}) 的键名集合逐一比对：
 *      · 客户端有、云函数没有 → 调用必然落到 createApp 的「不支持的 action」分支
 *      · 云函数有、客户端没有 → 死代码，通常是改名时漏了一侧
 *    云函数目录尚未创建的（post / review / …）计为 PENDING，不判失败，
 *    这样脚本可以在 c3 搬迁过程中反复跑，只盯已完成的部分。
 *
 * B. 公共模块成员存在性（FAIL）
 *    handler 里写的 lib.xxx / postView.xxx / enums.xxx / crypto.xxx
 *    必须真的在 _shared 对应文件的 module.exports 里。
 *    拼错一个字母在本地 node --check 是查不出来的，只会在云上运行时
 *    抛 TypeError，然后被 createApp 兜底成 5000 SYSTEM_ERROR，排查成本极高。
 *
 * C. 位置参数是否被读取（WARN / INFO）
 *    ROUTES 声明的参数名会以具名字段进 event。handler 没读它有两种情况：
 *      · userId / viewerId / operatorId 这类身份参数 —— 云端刻意改从 OPENID
 *        取身份，客户端传的值只作参考，属设计意图，记 INFO
 *      · 其它参数没读 —— 大概率是字段名写错（写成 userId 而 ROUTES 是 uid），
 *        会静默拿到 undefined，记 WARN
 *    两者都不判失败：WARN 允许存在，但新增 WARN 应当在 review 时被追问。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CLOUD_ROOT = path.join(ROOT, 'cloudfunctions');
const ADAPTER = path.join(ROOT, 'adapters', 'cloud', 'index.js');
const CONFIG = path.join(ROOT, 'core', 'config.js');
const SYNC = path.join(ROOT, 'scripts', 'sync-cloud-lib.js');

/** 身份类参数：云端从 OPENID 反查身份，客户端传的这几个字段本就不作数 */
const IDENTITY_PARAMS = ['userId', 'viewerId', 'operatorId'];

/**
 * 服务端专用 action：客户端 ROUTES 刻意不声明，不判「未声明」FAIL。
 * 新增条目必须附设计理由，否则这张白名单就成了绕开双向对齐的后门：
 *   · admin.seed  —— R8 逃生通道：首个管理员无法由后台任命，只能云开发
 *                    控制台手动 callFunction 触发，客户端永远不该有路由指向它
 *   · coin.reward —— 柚币记账唯一出口（项目硬约束）：仅由 record / evaluate
 *                    等业务云函数在服务端经 _shared/lib.js 的 reward() 转发，
 *                    客户端直连等于绕过业务校验任意加币
 *   · banner.listAll/create/update/remove、news.listAll/create/update/remove
 *                  —— 管理端 CRUD，属 P9 admin-panel（needAdmin 鉴权 + 审计），
 *                    一期客户端无对应界面，路由随 P9 落地时再开
 *   · gift.listAll/create/update/remove、exchange.listAll/ship/redeem/alerts
 *                  —— P9 admin-web「柚币与礼品」panel 专用（coin/giftAdmin.js，
 *                    needAdmin + 审计）：礼品与订单是平台资产无小区归属，
 *                    小程序端只保留公开读 gift.list 与用户自助兑换，管理动作不经客户端
 *                    （exchange.redeem 为商家券核销、exchange.alerts 为后台兑换提醒轮询）
 *   · host.list/appoint/dismiss
 *                  —— P9 admin-web「权限与主理人」panel 专用（admin/host.js，
 *                    needAdmin + 审计）：任命直接改 users.role，属组织管理动作，
 *                    只允许后台发起，小程序端无对应界面
 */
const SERVER_ONLY_ACTIONS = [
  'admin.seed',
  /* 看板「注册成功量」造数 / 清理：只从云开发控制台或 scripts/dev-dash-seed.js 触发，
     小程序端 ROUTES 不声明，避免测试数据被普通用户写入 */
  'admin.devPlan',
  'admin.devSeed',
  'admin.devClean',
  /* admin-web 账密登录：login 云函数校验角色/密码后云端签自定义登录 ticket，
     仅后台网页调用（小程序端已有 user.loginByPassword 走客户端 ROUTES） */
  'admin.login',
  'coin.reward',
  /* V2-plan.2 D6 柚币规则引擎：记账与签到只由云函数间调用（assertServerCall
     挡小程序端直调）；coin.rules 已开放给客户端（规则展示，P7 coin-log 等页面读） */
  'coin.saveRule',
  'coin.grant',
  'coin.spend',
  'coin.touch',
  'banner.listAll',
  'banner.create',
  'banner.update',
  'banner.remove',
  'news.listAll',
  'news.create',
  'news.update',
  'news.remove',
  'gift.listAll',
  'gift.create',
  'gift.update',
  'gift.remove',
  'exchange.listAll',
  'exchange.ship',
  'exchange.redeem',
  'exchange.alerts',
  'host.list',
  'host.appoint',
  'host.dismiss',
  /* V2-plan.2 邀请裂变：渠道码管理与转化统计是 admin-web「邀请码管理」/
     「分享转化」panel 专用（小程序端 myCode/shareCreate/shareView/resolve/
     bind 五个入口走客户端 ROUTES.invite） */
  'invite.gen',
  'invite.list',
  'invite.update',
  'invite.stats',
  /* V2-plan.2 D6/D7 admin-web 12 panel：数据看板三面板（dash/active/funnel）、
     水军号管理（fakeList/fakeMark）、柚币规则配置（coinRules/saveCoinRule）、
     积分商城（shopList/shopSave/shopToggle）、内容下架删除
     （contentOffline/contentRemove）——均由后台页面直调，无小程序界面 */
  'admin.dash',
  /* 信息看板：admin-web 直调，小程序端无路由（与 admin.dash 同属后台专用） */
  'admin.userInfo',
  'admin.active',
  'admin.funnel',
  'admin.fakeList',
  'admin.fakeMark',
  'admin.coinRules',
  'admin.saveCoinRule',
  'admin.shopList',
  'admin.shopSave',
  'admin.shopToggle',
  'admin.contentOffline',
  'admin.contentRemove'
];

const fails = [];
const warns = [];
const infos = [];

function out(s) { fs.writeSync(1, s + '\n'); }
function fail(msg) { fails.push(msg); out('  FAIL  ' + msg); }
function warn(msg) { warns.push(msg); out('  WARN  ' + msg); }

/* ==================== 解析工具 ==================== */

/**
 * 去掉注释，保留字符串字面量与换行结构。
 *
 * 必须先做这一步再跑正则：本项目的对象字面量里带大量行尾注释与分组块注释
 * （CLOUD.fn 每行一个 `// 说明`，lib.js 的 module.exports 用 `/* 分组 *\/` 分节），
 * 直接用 `,` 或 `{` 定位键名会漏掉紧跟在注释后面的那一个键 —— 实测会把
 * CLOUD.fn 解析成只剩 login 一项，把 lib.js 的 genId 误判成未导出。
 *
 * 换行原样保留，是因为 parseRouteLines 用 ^ 多行锚定逐行读路由。
 */
function stripComments(src) {
  let res = '';
  let quote = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      if (c === '\\') { res += c + (n === undefined ? '' : n); i += 2; continue; }
      res += c;
      if (c === quote) { quote = ''; }
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; res += c; i++; continue; }
    if (c === '/' && n === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') { i++; }
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') { res += '\n'; }
        i++;
      }
      i += 2;
      continue;
    }
    res += c;
    i++;
  }
  return res;
}

/** 从 marker 处起做花括号配对，返回含首尾花括号的完整块 */
function blockAfter(src, marker, file) {
  const at = src.indexOf(marker);
  if (at < 0) { throw new Error(file + ' 未找到 ' + marker); }
  const start = src.indexOf('{', at);
  if (start < 0) { throw new Error(file + ' ' + marker + ' 后没有 {'); }
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; } else if (src[i] === '}') {
      depth--;
      if (depth === 0) { return src.slice(start, i + 1); }
    }
  }
  throw new Error(file + ' ' + marker + ' 花括号未闭合');
}

/** 提取对象字面量里的键名（只认 `key:` 形式，本项目公共模块全部如此书写） */
function objectKeys(block) {
  const keys = new Set();
  const re = /(?:^|[{,])\s*([A-Za-z_$][\w$]*)\s*:/g;
  let m;
  while ((m = re.exec(block))) { keys.add(m[1]); }
  return keys;
}

/** 解析形如 `name: ['fn', ['a', 'b']],` 的路由行 */
function parseRouteLines(block) {
  const out = [];
  const re = /^\s*(\w+)\s*:\s*\[\s*'(\w+)'\s*,\s*\[([^\]]*)\]\s*\]/gm;
  let m;
  while ((m = re.exec(block))) {
    const params = m[3]
      .split(',')
      .map(function (s) { return s.trim().replace(/^'|'$/g, ''); })
      .filter(Boolean);
    out.push({ name: m[1], fn: m[2], params: params });
  }
  return out;
}

/** 读取并去注释。本脚本解析的全是 JS 源码，去注释是统一前置步骤 */
function read(file) {
  if (!fs.existsSync(file)) { throw new Error('缺少文件：' + path.relative(ROOT, file)); }
  return stripComments(fs.readFileSync(file, 'utf8'));
}

/* ==================== 1. 客户端 ROUTES ==================== */

/** core/config.js 的 CLOUD.fn：fnKey → 云函数名 */
function loadFnMap() {
  const src = read(CONFIG);
  const cloud = blockAfter(src, 'const CLOUD = {', 'core/config.js');
  return objectKeys(blockAfter(cloud, 'fn: {', 'core/config.js CLOUD.fn'));
}

/**
 * 客户端期望表：云函数名 → Map(action → { group, method, params })
 * POST_ROUTES 由 goods / want 两个 group 共用，展开成两套 action。
 */
function loadExpected(fnMap) {
  const src = read(ADAPTER);
  const rel = 'adapters/cloud/index.js';
  const routes = blockAfter(src, 'const ROUTES = {', rel);
  const postRoutes = parseRouteLines(blockAfter(src, 'const POST_ROUTES = {', rel));

  const expected = new Map();

  function put(fnKey, action, info) {
    if (!fnMap.has(fnKey)) {
      fail(rel + ' 路由 ' + action + ' 指向未声明的云函数键名 ' + fnKey + '（core/config.js CLOUD.fn 里没有）');
      return;
    }
    const fn = fnKey;   // CLOUD.fn 的键名与值同名，故键名即云函数名
    if (!expected.has(fn)) { expected.set(fn, new Map()); }
    if (expected.get(fn).has(action)) {
      fail(rel + ' action 重复声明：' + action);
      return;
    }
    expected.get(fn).set(action, info);
  }

  /* ROUTES：按 group 分块 */
  const groupRe = /^\s{2}(\w+)\s*:\s*\{/gm;
  let gm;
  while ((gm = groupRe.exec(routes))) {
    const group = gm[1];
    const body = blockAfter(routes.slice(gm.index), group + ': {', rel);
    parseRouteLines(body).forEach(function (r) {
      put(r.fn, group + '.' + r.name, {
        group: group, method: r.name, params: r.params, fnKey: r.fn
      });
    });
  }

  /* POST_ROUTES：goods 与 want 共用一份声明 */
  ['goods', 'want'].forEach(function (group) {
    postRoutes.forEach(function (r) {
      put(r.fn, group + '.' + r.name, {
        group: group, method: r.name, params: r.params, fnKey: r.fn
      });
    });
  });

  return { expected: expected };
}

/* ==================== 2. 云函数侧 action 表 ==================== */

/** sync-cloud-lib.js 的 SHARED_FILES，避免两处硬编码漂移 */
function loadSharedFiles() {
  const src = read(SYNC);
  const m = /const\s+SHARED_FILES\s*=\s*\[([^\]]*)\]/.exec(src);
  if (!m) { throw new Error('scripts/sync-cloud-lib.js 未找到 SHARED_FILES'); }
  return m[1].split(',').map(function (s) { return s.trim().replace(/^'|'$/g, ''); }).filter(Boolean);
}

/** mount 表条目：`'user.getById': getById,` → action 与其 handler 函数名 */
function parseMountActions(src) {
  const actions = [];
  const re = /'([A-Za-z_]\w*)\.([A-Za-z_]\w*)'\s*:\s*(\w+)/g;
  let m;
  while ((m = re.exec(src))) {
    actions.push({ action: m[1] + '.' + m[2], handler: m[3] });
  }
  return actions;
}

/**
 * 取某个 handler 的函数体（含首尾花括号）。
 *
 * 断言 C 必须按函数体而非整个文件来判：同一个文件里 listForUser 读了
 * event.userId，会把 canEvaluate 没读 userId 的问题完全遮掉 —— 那样这条
 * 断言就只是装饰。找不到函数声明时返回 null，由调用方降级成整文件匹配并记 INFO。
 */
function handlerBody(src, name) {
  const marker = 'function ' + name + '(';
  if (src.indexOf(marker) < 0) { return null; }
  try {
    return blockAfter(src, marker, 'handler ' + name);
  } catch (e) {
    return null;
  }
}

/**
 * 扫描一个云函数目录：
 *   actions  action → { file, handler, body }
 *   handlers 非公共文件列表（用于断言 B）
 */
function scanFunction(dir, sharedFiles) {
  const actions = new Map();
  const handlers = [];

  fs.readdirSync(dir).forEach(function (name) {
    if (!/\.js$/.test(name)) { return; }
    if (sharedFiles.indexOf(name) !== -1) { return; }
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) { return; }
    handlers.push({ name: name, full: full, src: read(full) });
  });

  handlers.forEach(function (h) {
    parseMountActions(h.src).forEach(function (item) {
      if (actions.has(item.action)) {
        fail('云函数内 action 重复挂载：' + item.action
          + '（' + actions.get(item.action).file + ' 与 ' + h.name + '）');
        return;
      }
      actions.set(item.action, {
        file: h.name,
        handler: item.handler,
        body: handlerBody(h.src, item.handler),
        src: h.src
      });
    });
  });

  return { actions: actions, handlers: handlers };
}

/* ==================== 3. 公共模块导出面（断言 B） ==================== */

function loadSharedExports(sharedFiles) {
  const exportsOf = new Map();
  sharedFiles.forEach(function (name) {
    const full = path.join(CLOUD_ROOT, '_shared', name);
    if (!fs.existsSync(full)) { return; }
    const mod = name.replace(/\.js$/, '');
    exportsOf.set(mod, objectKeys(blockAfter(read(full), 'module.exports = {', '_shared/' + name)));
  });
  return exportsOf;
}

/** 逐 handler 检查 `const lib = require('./lib')` 之后用到的 lib.xxx 是否都存在 */
function checkMembers(handlers, exportsOf, fnName) {
  handlers.forEach(function (h) {
    const aliasRe = /(?:const|let|var)\s+(\w+)\s*=\s*require\(['"]\.\/(\w+)['"]\)/g;
    const aliasOf = new Map();
    let am;
    while ((am = aliasRe.exec(h.src))) {
      if (exportsOf.has(am[2])) { aliasOf.set(am[1], am[2]); }
    }
    if (!aliasOf.size) { return; }

    const used = new Set();
    aliasOf.forEach(function (mod, alias) {
      const useRe = new RegExp('\\b' + alias + '\\.(\\w+)', 'g');
      let um;
      while ((um = useRe.exec(h.src))) { used.add(mod + '|' + um[1]); }
    });

    used.forEach(function (key) {
      const parts = key.split('|');
      if (!exportsOf.get(parts[0]).has(parts[1])) {
        fail(fnName + '/' + h.name + ' 使用了 ' + parts[0] + '.' + parts[1] + '，但 _shared/' + parts[0] + '.js 没有导出它');
      }
    });
  });
}

/** 断言 C：ROUTES 声明的位置参数有没有被对应 handler 读走 */
function checkParams(actions, expected, fnName) {
  actions.forEach(function (loc, action) {
    const info = expected.get(action);
    if (!info || !info.params.length) { return; }
    if (!loc.body) {
      infos.push(fnName + '/' + loc.file + ' ' + action + ' 找不到 handler '
        + loc.handler + ' 的函数声明，已跳过参数读取检查');
      return;
    }
    info.params.forEach(function (p) {
      if (new RegExp('\\b' + p + '\\b').test(loc.body)) { return; }
      const where = fnName + '/' + loc.file + ' ' + action + '（' + loc.handler + '）未读取 event.' + p;
      if (IDENTITY_PARAMS.indexOf(p) !== -1) {
        infos.push(where + ' —— 身份改从 OPENID 取，符合设计');
      } else {
        warn(where + ' —— 客户端会传该字段，确认字段名与 ROUTES 一致');
      }
    });
  });
}

/* ==================== 主流程 ==================== */

function main() {
  const sharedFiles = loadSharedFiles();
  const fnMap = loadFnMap();
  const loaded = loadExpected(fnMap);
  const expected = loaded.expected;
  const exportsOf = loadSharedExports(sharedFiles);

  const existing = fs.existsSync(CLOUD_ROOT)
    ? fs.readdirSync(CLOUD_ROOT).filter(function (n) {
      return n.charAt(0) !== '_' && fs.statSync(path.join(CLOUD_ROOT, n)).isDirectory();
    })
    : [];

  out('云函数 action 对齐检查');
  out('  客户端路由：' + Array.from(expected.values()).reduce(function (s, m) { return s + m.size; }, 0)
    + ' 条，分布在 ' + expected.size + ' 个云函数');
  out('  已建目录：' + (existing.join(', ') || '（无）'));
  out('');

  let checked = 0;
  let pending = 0;

  expected.forEach(function (expActions, fn) {
    const dir = path.join(CLOUD_ROOT, fn);
    if (existing.indexOf(fn) === -1 || !fs.existsSync(dir)) {
      pending += expActions.size;
      out('[' + fn + '] 目录未创建，' + expActions.size + ' 个 action 待搬迁（PENDING）');
      return;
    }

    const scanned = scanFunction(dir, sharedFiles);
    checked += expActions.size;
    out('[' + fn + '] 期望 ' + expActions.size + ' 个 action，实际挂载 ' + scanned.actions.size + ' 个');

    /* A. 双向对齐 */
    expActions.forEach(function (info, action) {
      if (!scanned.actions.has(action)) {
        fail(fn + ' 缺少 action：' + action + '（客户端 ' + info.group + '.' + info.method
          + ' 会调用云函数 ' + info.fnKey + '）');
      }
    });
    scanned.actions.forEach(function (loc, action) {
      if (!expActions.has(action)) {
        if (SERVER_ONLY_ACTIONS.indexOf(action) > -1) {
          infos.push(fn + '/' + loc.file + ' ' + action + ' 为服务端专用 action（客户端无路由，符合设计）');
          return;
        }
        fail(fn + '/' + loc.file + ' 挂载了客户端未声明的 action：' + action);
      }
    });

    /* B. 公共模块成员存在性 */
    checkMembers(scanned.handlers, exportsOf, fn);

    /* C. 位置参数读取情况 */
    checkParams(scanned.actions, expActions, fn);
  });

  /* 反向：目录里出现了 CLOUD.fn 未声明的函数。
     P3 起 coin / banner / news 已有客户端 ROUTES（coin.rank/exchange/log、
     banner.list、news.list/detail/submit、gift.list 经 coin 承载），
     P5 起 dazi 已有客户端 ROUTES（ROUTES.dazi 8 action）。
     track 仍是服务端专用云函数：埋点上报无返回值 UI，无客户端路由。 */
  const SERVER_ONLY = ['track'];
  existing.forEach(function (fn) {
    if (expected.has(fn)) { return; }
    if (SERVER_ONLY.indexOf(fn) > -1) {
      out('[' + fn + '] 服务端专用云函数（无客户端 ROUTES，符合设计：客户端路由随对应阶段页面落地再接）');
      return;
    }
    warn('cloudfunctions/' + fn + ' 已创建，但客户端没有任何路由指向它');
  });

  out('');
  if (infos.length) {
    out('身份参数由 OPENID 推导（' + infos.length + ' 处，符合设计）：');
    infos.forEach(function (s) { out('  INFO  ' + s); });
    out('');
  }
  out('结果：已核对 ' + checked + ' 个 action，待搬迁 ' + pending + ' 个，FAIL ' + fails.length + '，WARN ' + warns.length);
  if (fails.length) { process.exitCode = 1; }
}

try {
  main();
} catch (e) {
  out('  FAIL  检查脚本自身出错：' + e.message);
  process.exitCode = 1;
}
