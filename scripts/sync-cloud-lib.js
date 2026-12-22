/**
 * 云函数公共代码同步
 *
 * 云函数各自独立部署、无法互相 require，所以 cloudfunctions/_shared/ 下的公共代码
 * 必须复制到每个云函数目录。本脚本做两件事：
 *
 * 1. 生成（codegen）—— 从客户端的单一事实源产出云函数侧的常量表，杜绝手写漂移
 *      _shared/codes.js  ← core/errcode.js
 *      _shared/enums.js  ← core/config.js
 *      _shared/risk.js   ← mock-data/words.js（词库内联）
 *                          + core/risk.js（逻辑原样搬，剥掉 store 依赖）
 * 2. 同步（copy）—— 把 _shared/*.js 复制到 11 个云函数目录
 *
 * 用法：
 *   node scripts/sync-cloud-lib.js           生成 + 同步
 *   node scripts/sync-cloud-lib.js --check   只校验：生成内容是否已过期、副本是否漂移
 *
 * --check 会挂到 CI / 提交前，任何人手改了某个函数目录下的 lib.js 副本都会被拦住。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SHARED = path.join(ROOT, 'cloudfunctions', '_shared');
const CLOUD_ROOT = path.join(ROOT, 'cloudfunctions');
const CORE = path.join(ROOT, 'core');

/** 与 core/config.js 的 CLOUD.fn 保持一致的 12 个云函数（V2-plan.2 新增 invite） */
const FUNCTIONS = [
  'login', 'user', 'post', 'review', 'coin',
  'banner', 'news', 'track', 'msg', 'dazi', 'admin', 'invite'
];

/** 要复制的公共文件名（lib.js / postView.js / chatCore.js 手写，codes.js / enums.js / risk.js 生成，crypto.js / funtags.js 取自 core） */
const SHARED_FILES = ['lib.js', 'codes.js', 'enums.js', 'postView.js', 'chatCore.js', 'crypto.js', 'risk.js', 'funtags.js'];

/** 其中手写的部分：只做在位检查，不参与 codegen */
const HANDWRITTEN = ['lib.js', 'postView.js', 'chatCore.js'];

/**
 * 原样复制、不做转换的文件：{ 目标名: core 下的源文件 }。
 * crypto.js 是纯 JS（无 wx 依赖），login 的账号密码登录要用，
 * 复制而非重写是为了保证「同一个密码在 mock 与 cloud 两种模式下哈希结果一致」，
 * 否则切换数据源后已注册的账号会全部登不进去。
 */
const COPY_FROM_CORE = { 'crypto.js': 'crypto.js', 'funtags.js': 'funtags.js' };

const CHECK = process.argv.indexOf('--check') > -1;

let fails = 0;
let writes = 0;

function fail(msg) {
  fails += 1;
  console.log('  x ' + msg);
}

function pass(msg) {
  console.log('  \u2713 ' + msg);
}

/* ---------------- 1. 生成 codes.js ---------------- */

/** 把字符串转成单引号字面量，与项目代码风格一致（不用 JSON.stringify 的双引号） */
function quote(s) {
  return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'";
}

function buildCodes() {
  const errcode = require(path.join(CORE, 'errcode'));
  const codeLines = Object.keys(errcode.CODE).map(function (k) {
    return '  ' + k + ': ' + errcode.CODE[k];
  });
  const msgLines = Object.keys(errcode.MSG).sort(function (a, b) {
    return Number(a) - Number(b);
  }).map(function (k) {
    return '  ' + k + ': ' + quote(errcode.MSG[k]);
  });
  return [
    '/*',
    ' * \u4e91\u51fd\u6570\u4fa7\u9519\u8bef\u7801\u8868',
    ' *',
    ' * \u2757 \u672c\u6587\u4ef6\u7531 scripts/sync-cloud-lib.js \u81ea\u52a8\u751f\u6210\uff0c\u4e0d\u8981\u624b\u6539\u3002',
    ' * \u552f\u4e00\u4e8b\u5b9e\u6e90\uff1acore/errcode.js',
    ' * \u91cd\u65b0\u751f\u6210\uff1anode scripts/sync-cloud-lib.js',
    ' */',
    'const CODE = {',
    codeLines.join(',\n'),
    '};',
    '',
    'const MSG = {',
    msgLines.join(',\n'),
    '};',
    '',
    'module.exports = { CODE: CODE, MSG: MSG };',
    ''
  ].join('\n');
}

/* ---------------- 2. 生成 enums.js ---------------- */

/** 需要从 core/config.js 搬到云函数侧的常量；只搬云函数真正要用的，不做全量镜像 */
const ENUM_KEYS = [
  'GOODS_TYPE', 'WANT_TYPE',
  'GOODS_STATUS', 'WANT_STATUS',
  'AUDIT_STATUS', 'APPLY_STATUS', 'REPORT_STATUS',
  'CONTROL_TYPE', 'CONTROL_STATUS', 'CREDIT',
  'REPORT_TYPES', 'REPORT_TARGET_TYPES',
  'CATEGORY_OPTIONS', 'CONDITION_OPTIONS',
  'TRACK_EVENTS', 'NEWS_CATS', 'DAZI_CATS', 'FEED_CATS',
  'BANNER_POS', 'BANNER_TYPES',
  'LIMITS', 'DEFAULT_CONFIG',
  /* 小区主数据：兜底 community_id 与 LBS 半径上限
     （user 云函数 listCommunities 的网格收窄、login/post 的 community_id 兜底依赖） */
  'COMMUNITY',
  /* 文案映射：云函数要直接返回渲染就绪的行（见 _shared/postView.js），
     否则页面拿到的 status_text / type_text 全是空的。与客户端共用同一事实源。 */
  'STATUS_TEXT', 'STATUS_TAG',
  'GOODS_TYPE_TEXT', 'WANT_TYPE_TEXT',
  'AUDIT_STATUS_TEXT', 'APPLY_STATUS_TEXT', 'REPORT_STATUS_TEXT',
  'CONTROL_TYPE_TEXT', 'CREDIT_TEXT',
  /* P6 会话：类型白名单 + 分类文案（msg 云函数 ensureConv/listSessions 依赖） */
  'CONV_KINDS', 'CONV_CAT_TEXT',
  /* P7 实名：状态机 + 文案（user 云函数 verify.js 的 listVerify/auditVerify 依赖） */
  'VERIFY_STATUS', 'VERIFY_STATUS_TEXT',
  /* P8 周边信息：投稿类型 + cat 映射（news 云函数 submit / review 云函数 newsAudit 依赖） */
  'NEARBY_TYPES', 'NEARBY_TO_CAT',
  /* V2-plan.2 柚币规则引擎（D6）：15 条默认规则 + 发布消耗键映射
     （coin 云函数 rules.js 的默认回退、post 云函数发布 spend 依赖） */
  'COIN_RULES', 'PUBLISH_COST_RULES',
  /* V2-plan.2 行为与交易埋点（D5）：track.act/track.trade 白名单
     （track 云函数分流写 user_actions / trade_events 依赖） */
  'USER_ACTION_NAMES', 'BIZ_KINDS', 'TRADE_STEPS'
];

/** 把任意 JSON 可序列化的值转成源码字面量（缩进 2 空格，字符串用单引号） */
function literal(value, indent) {
  const pad = new Array(indent + 1).join(' ');
  const padIn = pad + '  ';
  if (value === null) { return 'null'; }
  if (typeof value === 'number' || typeof value === 'boolean') { return String(value); }
  if (typeof value === 'string') { return quote(value); }
  if (Array.isArray(value)) {
    if (!value.length) { return '[]'; }
    const items = value.map(function (v) { return padIn + literal(v, indent + 2); });
    return '[\n' + items.join(',\n') + '\n' + pad + ']';
  }
  const keys = Object.keys(value);
  if (!keys.length) { return '{}'; }
  const lines = keys.map(function (k) {
    const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : quote(k);
    return padIn + key + ': ' + literal(value[k], indent + 2);
  });
  return '{\n' + lines.join(',\n') + '\n' + pad + '}';
}

function buildEnums() {
  const config = require(path.join(CORE, 'config'));
  const parts = [];
  ENUM_KEYS.forEach(function (k) {
    if (config[k] === undefined) {
      throw new Error('core/config.js \u7f3a\u5c11\u5e38\u91cf ' + k + '\uff0c\u8bf7\u5148\u786e\u8ba4\u662f\u5426\u6539\u540d');
    }
    parts.push('const ' + k + ' = ' + literal(config[k], 0) + ';');
  });
  const exports = ENUM_KEYS.concat(['COLL']).map(function (k) {
    return '  ' + k + ': ' + k;
  });
  return [
    '/*',
    ' * \u4e91\u51fd\u6570\u4fa7\u4e1a\u52a1\u679a\u4e3e\u4e0e\u96c6\u5408\u540d',
    ' *',
    ' * \u2757 \u672c\u6587\u4ef6\u7531 scripts/sync-cloud-lib.js \u81ea\u52a8\u751f\u6210\uff0c\u4e0d\u8981\u624b\u6539\u3002',
    ' * \u552f\u4e00\u4e8b\u5b9e\u6e90\uff1acore/config.js',
    ' * \u91cd\u65b0\u751f\u6210\uff1anode scripts/sync-cloud-lib.js',
    ' *',
    ' * \u96c6\u5408\u540d\u53d6 COLL\uff08\u6e90\uff1aCLOUD.coll\uff09\uff0c\u4e91\u51fd\u6570\u5185\u4e00\u5f8b\u7528 lib.coll(\u952e\u540d) \u8bbf\u95ee\uff0c',
    ' * \u4e0d\u5199\u786c\u7f16\u7801\u5b57\u7b26\u4e32\uff0c\u907f\u514d\u96c6\u5408\u6539\u540d\u65f6\u6f0f\u6539\u3002',
    ' */',
    'const COLL = ' + literal(config.CLOUD.coll, 0) + ';',
    ''
  ].concat(parts).concat([
    '',
    'module.exports = {',
    exports.join(',\n'),
    '};',
    ''
  ]).join('\n');
}

/* ---------------- 3. 生成 risk.js ---------------- */

/**
 * 把词库内联进代码，让 core/risk.js 的逻辑体可以零改写地搬到云函数侧。
 *
 * 关键取巧点：生成的文件里声明一个同样叫 `words` 的本地常量，
 * 而 core/risk.js 的逻辑本来就写 `words.FORBIDDEN_WORDS` / `words.TYPE_TEXT` / ...，
 * 所以从 `const store = require('./store');` 那一行切开后的整段代码可以直接粘贴，
 * 不需要任何变量名重写 —— 零改写就意味着零逻辑漂移。
 *
 * 与客户端 core/risk.js 的三点刻意差异：
 *   ① 词库从 require 改为内联字面量（云函数目录里没有 mock-data/）
 *   ② needAsyncAudit 恒为 true（云函数就是生产侧，图片必须走 mediaCheckAsync）
 *   ③ forbiddenTip(cfgText) 由调用方把 lib.getConfig('text_forbidden') 的结果传进来，
 *      因为 store 在云函数侧不存在；默认文案抄成 DEFAULT_FORBIDDEN_TIP 常量
 */
const RISK_STORE_MARKER = "const store = require('./store');";

function buildRisk() {
  const wordsData = require(path.join(ROOT, 'mock-data', 'words'));
  const coreSrc = fs.readFileSync(path.join(CORE, 'risk.js'), 'utf8');

  /* 切掉文件头注释与两个 require，只留逻辑体 + module.exports */
  const parts = coreSrc.split(RISK_STORE_MARKER);
  if (parts.length !== 2) {
    throw new Error('core/risk.js 的 store 引入行结构变了（命中 ' + (parts.length - 1) +
      ' 处），请更新 scripts/sync-cloud-lib.js 的 buildRisk()');
  }
  let body = parts[1];

  /* ② needAsyncAudit：客户端按「是否 mock 数据源」判断，云函数恒为生产 */
  const beforeAsync = body;
  body = body.replace('needAsyncAudit: !store.isMockApi()', 'needAsyncAudit: true');
  if (body === beforeAsync) {
    throw new Error('core/risk.js 的 needAsyncAudit 表达式变了，请更新 buildRisk()');
  }

  /* ③ forbiddenTip：默认文案抽成常量，配置值由调用方传入 */
  const tipMatch = coreSrc.match(/store\.cfg\('text_forbidden',\s*('[^']*')\)/);
  if (!tipMatch) {
    throw new Error("core/risk.js 里找不到 text_forbidden 的默认文案，请更新 buildRisk()");
  }
  body = body.replace('function forbiddenTip() {', 'function forbiddenTip(cfgText) {');
  body = body.replace(
    /return store\.cfg\('text_forbidden',\s*'[^']*'\);/,
    'return cfgText || DEFAULT_FORBIDDEN_TIP;'
  );

  /* 兜底断言：逻辑体里不允许再出现任何 store 依赖 */
  if (/\bstore\./.test(body)) {
    throw new Error('core/risk.js 仍有 store 依赖未处理，请更新 buildRisk()');
  }

  /* RegExp 不能走 literal()（会渲染成 {}），逐条转成 new RegExp(source, flags) */
  const imLines = wordsData.IM_BLOCK_RULES.map(function (r) {
    return '    { name: ' + quote(r.name) +
      ', type: ' + quote(r.type) +
      ', reg: new RegExp(' + quote(r.reg.source) + ', ' + quote(r.reg.flags) + ')' +
      ', tip: ' + quote(r.tip) + ' }';
  });

  return [
    '/**',
    ' * \u4e91\u51fd\u6570\u4fa7\u5185\u5bb9\u5b89\u5168\u98ce\u63a7\uff08\u673a\u5668\u521d\u5ba1\uff09',
    ' *',
    ' * \u2757 \u672c\u6587\u4ef6\u7531 scripts/sync-cloud-lib.js \u81ea\u52a8\u751f\u6210\uff0c\u4e0d\u8981\u624b\u6539\u3002',
    ' * \u552f\u4e00\u4e8b\u5b9e\u6e90\uff1amock-data/words.js\uff08\u8bcd\u5e93\uff09',
    ' *           + core/risk.js\uff08\u68c0\u6d4b\u903b\u8f91\uff09',
    ' * \u91cd\u65b0\u751f\u6210\uff1anode scripts/sync-cloud-lib.js',
    ' *',
    ' * \u4e0e\u5ba2\u6237\u7aef core/risk.js \u7684\u4e09\u70b9\u5dee\u5f02\uff08\u5747\u7531 buildRisk() \u5f3a\u5236\uff09\uff1a',
    ' *   1. \u8bcd\u5e93\u5185\u8054\u4e3a\u672c\u5730\u5e38\u91cf\uff08\u4e91\u51fd\u6570\u76ee\u5f55\u91cc\u6ca1\u6709 mock-data/\uff09',
    ' *   2. checkImages \u7684 needAsyncAudit \u6052\u4e3a true\uff08\u4e91\u51fd\u6570\u5c31\u662f\u751f\u4ea7\u4fa7\uff09',
    ' *   3. forbiddenTip(cfgText) \u7531\u8c03\u7528\u65b9\u4f20\u5165\u540e\u53f0\u914d\u7f6e\u503c\uff1a',
    ' *      risk.forbiddenTip(await lib.getConfig(\'text_forbidden\', DEFAULT_FORBIDDEN_TIP))',
    ' *',
    ' * \u8bcd\u5e93\u540c\u6e90\u662f\u786c\u7ea6\u675f\uff1a\u5ba2\u6237\u7aef\u5148\u8dd1\u4e00\u904d\u673a\u5ba1\u53ea\u662f\u4e3a\u4e86\u63d0\u524d\u62e6\u4f4f\u7528\u6237\uff0c',
    ' * \u670d\u52a1\u7aef\u5fc5\u987b\u518d\u8dd1\u4e00\u904d\u540c\u4e00\u5957\u8bcd\u5e93\uff0c\u5426\u5219\u76f4\u63a5\u8c03\u4e91\u51fd\u6570\u5c31\u80fd\u7ed5\u8fc7\u5ba1\u6838\u3002',
    ' */',
    'const words = {',
    '  FORBIDDEN_GOODS: ' + literal(wordsData.FORBIDDEN_GOODS, 2) + ',',
    '  FORBIDDEN_WORDS: ' + literal(wordsData.FORBIDDEN_WORDS, 2) + ',',
    '  IM_BLOCK_RULES: [',
    imLines.join(',\n'),
    '  ],',
    '  TYPE_TEXT: ' + literal(wordsData.TYPE_TEXT, 2),
    '};',
    '',
    '/** \u540e\u53f0\u672a\u914d\u7f6e text_forbidden \u65f6\u7684\u515c\u5e95\u63d0\u793a\u6587\u6848 */',
    'const DEFAULT_FORBIDDEN_TIP = ' + tipMatch[1] + ';',
    body.replace(/^\n/, ''),
    ''
  ].join('\n');
}

/* ---------------- 4. 写盘 / 校验 ---------------- */

function ensureDir(dir) {
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
}

/** 生成并落盘一个 _shared 文件；--check 模式下只比对不写 */
function emitShared(name, content, sourceLabel) {
  const file = path.join(SHARED, name);
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (current === content) {
    pass('_shared/' + name + ' 已是最新');
    return;
  }
  if (CHECK) {
    fail('_shared/' + name + ' 已过期（与 ' + (sourceLabel || 'core/config.js') +
      ' 不一致），请跑 node scripts/sync-cloud-lib.js');
    return;
  }
  ensureDir(SHARED);
  fs.writeFileSync(file, content, 'utf8');
  writes += 1;
  pass('生成 _shared/' + name);
}

/** 把 _shared 下的公共文件同步到一个云函数目录 */
function syncTo(fnName) {
  const dir = path.join(CLOUD_ROOT, fnName);
  if (!fs.existsSync(dir)) {
    fail('cloudfunctions/' + fnName + ' \u76ee\u5f55\u4e0d\u5b58\u5728\uff08\u5c1a\u672a\u521b\u5efa\uff09');
    return;
  }
  SHARED_FILES.forEach(function (name) {
    const src = path.join(SHARED, name);
    const dst = path.join(dir, name);
    if (!fs.existsSync(src)) {
      fail('_shared/' + name + ' \u7f3a\u5931');
      return;
    }
    const content = fs.readFileSync(src, 'utf8');
    const current = fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : null;
    if (current === content) { return; }
    if (CHECK) {
      fail('cloudfunctions/' + fnName + '/' + name + ' \u4e0e _shared \u4e0d\u4e00\u81f4\uff08\u526f\u672c\u88ab\u624b\u6539\u6216\u672a\u540c\u6b65\uff09');
      return;
    }
    fs.writeFileSync(dst, content, 'utf8');
    writes += 1;
  });
}

function main() {
  console.log(CHECK ? '\u6821\u9a8c\u4e91\u51fd\u6570\u516c\u5171\u4ee3\u7801\u4e00\u81f4\u6027' : '\u540c\u6b65\u4e91\u51fd\u6570\u516c\u5171\u4ee3\u7801');

  emitShared('codes.js', buildCodes(), 'core/errcode.js');
  emitShared('enums.js', buildEnums(), 'core/config.js');
  emitShared('risk.js', buildRisk(), 'mock-data/words.js + core/risk.js');

  /* 原样复制 core 下的纯 JS 工具 */
  Object.keys(COPY_FROM_CORE).forEach(function (name) {
    const rel = COPY_FROM_CORE[name];
    const src = path.join(CORE, rel);
    if (!fs.existsSync(src)) {
      fail('core/' + rel + ' 缺失，无法同步到 _shared/' + name);
      return;
    }
    emitShared(name, fs.readFileSync(src, 'utf8'), 'core/' + rel);
  });

  /* 手写文件不生成，但要确认在位，否则各函数目录会同步出一套跑不起来的副本 */
  HANDWRITTEN.forEach(function (name) {
    if (!fs.existsSync(path.join(SHARED, name))) {
      fail('cloudfunctions/_shared/' + name + ' 缺失');
    }
  });

  const missing = [];
  FUNCTIONS.forEach(function (fn) {
    if (!fs.existsSync(path.join(CLOUD_ROOT, fn))) { missing.push(fn); return; }
    syncTo(fn);
  });

  if (missing.length) {
    console.log('  \u2022 \u5c1a\u672a\u521b\u5efa\u7684\u4e91\u51fd\u6570\uff08\u8df3\u8fc7\uff09\uff1a' + missing.join(', '));
  }

  /* --check 额外校验：已存在的函数目录必须齐全三件公共文件 */
  if (CHECK) {
    FUNCTIONS.forEach(function (fn) {
      const dir = path.join(CLOUD_ROOT, fn);
      if (!fs.existsSync(dir)) { return; }
      SHARED_FILES.forEach(function (name) {
        if (!fs.existsSync(path.join(dir, name))) {
          fail('cloudfunctions/' + fn + '/' + name + ' \u7f3a\u5931');
        }
      });
    });
  }

  console.log('');
  if (CHECK) {
    if (fails) {
      console.log('\u6821\u9a8c\u5931\u8d25\uff1a' + fails + ' \u9879');
      process.exit(1);
    }
    console.log('\u6821\u9a8c\u901a\u8fc7\uff08\u672a\u5199\u5165\u4efb\u4f55\u6587\u4ef6\uff09');
    return;
  }
  console.log('\u5b8c\u6210\uff1a\u5199\u5165 ' + writes + ' \u4e2a\u6587\u4ef6' + (fails ? '\uff0c' + fails + ' \u9879\u5f02\u5e38' : ''));
  if (fails) { process.exit(1); }
}

main();
