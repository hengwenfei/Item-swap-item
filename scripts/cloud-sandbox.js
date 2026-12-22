/**
 * 云函数运行时沙箱 —— 在 Node 里跑云函数，不需要微信开发者工具、不需要真实云环境
 *
 * 用途：scripts/check-cloud-routes.js 只能做静态断言（action 表对齐、参数是否被读走），
 * 抓不住「handler 里把 lib.getOne 写成 lib.getone」这类要到运行时才炸的问题。
 * 本模块用一个内存版云数据库替身把云函数真正跑起来，补上这一层。
 *
 * 用法：
 *   const sandbox = require('./cloud-sandbox').create();
 *   const fn = sandbox.load('post');          // 载入 cloudfunctions/post/index.js
 *   sandbox.seed('users', [{ _id: 'U1', _openid: 'oA', nickName: '张三' }]);
 *   sandbox.as('oA');                          // 设定本次调用的 OPENID
 *   const res = await fn({ action: 'goods.list', query: {} });
 *
 * ── 替身的忠实度边界（刻意不模拟的部分）────────────────
 * 1. 只实现 lib.js 真正用到的 API 面：collection().where/orderBy/limit/get/count/add
 *    与 doc().get/update/remove，command 只实现 in/nin/neq/eq/gt/gte/lt/lte/exists
 *    与 inc/addToSet/push/pull/remove，外加 db.RegExp（小区名称/拼音搜索）。
 *    云函数一旦用了没实现的 API，替身会抛「未实现」而不是静默返回错值——
 *    静默降级会让冒烟测试假绿，比直接崩更危险。
 * 2. 不模拟网络延迟、超时、并发写冲突、单集合 1000 条读取上限。
 *    并发与配额问题只能上真实云环境验，沙箱负责的是业务逻辑正确性。
 * 3. doc().get() 在文档不存在时**抛错**（与真实 SDK 一致），
 *    lib.getOne 靠 try/catch 把它转成 null——这条路径必须被真实触发才算覆盖到。
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const FN_ROOT = path.join(ROOT, 'cloudfunctions');

/** command 对象的识别标记。用 Symbol 避免和业务字段撞名 */
const CMD = Symbol('cloudCommand');

function cmd(op, value) {
  const o = {};
  o[CMD] = op;
  o.value = value;
  return o;
}

function isCmd(v) {
  return !!v && typeof v === 'object' && v[CMD] !== undefined;
}

function clone(v) {
  if (v === undefined) { return undefined; }
  return JSON.parse(JSON.stringify(v));
}

/** 沙箱不支持的 API 一律抛错，绝不返回 undefined 冒充成功 */
function notImplemented(what) {
  return new Error('[cloud-sandbox] 未实现的能力：' + what
    + '（请在 cloud-sandbox.js 里补齐后再跑，不要让冒烟测试假绿）');
}

function create() {
  /** 集合名 → 文档数组。reset 只清空内容，db 对象本身保持稳定（lib.js 在 require 时就抓住了它） */
  const store = {};
  /** 本次调用的微信上下文 */
  let wxctx = { OPENID: '', APPID: 'wxcac38b1bda7063ab', UNIONID: '', CLIENTIP: '127.0.0.1', PLATFORM: 'devtools' };
  /** cloud.callFunction 的调用留痕，供断言「成交后是否触发了柚币记账」 */
  const callLog = [];
  /** 云函数互调嵌套深度（防循环调用的保险丝） */
  let depth = 0;

  let autoSeq = 0;
  function autoId(name) {
    autoSeq += 1;
    return 'auto_' + name + '_' + autoSeq;
  }

  function rows(name) {
    if (!store[name]) { store[name] = []; }
    return store[name];
  }

  /* ---------- where 匹配 ---------- */

  function matchOne(doc, key, cond) {
    const v = doc[key];
    if (!isCmd(cond)) {
      if (cond === null) { return v === null || v === undefined; }
      return v === cond;
    }
    switch (cond[CMD]) {
      case 'in': return [].concat(cond.value).indexOf(v) > -1;
      case 'nin': return [].concat(cond.value).indexOf(v) === -1;
      case 'neq': return v !== cond.value;
      case 'eq': return v === cond.value;
      case 'gt': return v > cond.value;
      case 'gte': return v >= cond.value;
      case 'lt': return v < cond.value;
      case 'lte': return v <= cond.value;
      case 'exists': return cond.value ? v !== undefined : v === undefined;
      case 'regexp': {
        /* 真实云数据库的 db.RegExp 只作用于字符串字段，非字符串一律不命中 */
        if (typeof v !== 'string') { return false; }
        const o = cond.value || {};
        return new RegExp(o.regexp, o.options || '').test(v);
      }
      default: throw notImplemented('db.command.' + cond[CMD]);
    }
  }

  function matchWhere(doc, where) {
    const q = where || {};
    const keys = Object.keys(q);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === '$or' || k === '$and') { throw notImplemented('where 的 ' + k + '（云数据库不支持跨字段 or，业务代码不该用到）'); }
      if (!matchOne(doc, k, q[k])) { return false; }
    }
    return true;
  }

  /* ---------- update 应用 ---------- */

  function applyUpdate(doc, data) {
    const keys = Object.keys(data || {});
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.indexOf('.') > -1) { throw notImplemented('点号路径更新 ' + k + '（业务代码统一用整字段覆盖）'); }
      const v = data[k];
      if (!isCmd(v)) { doc[k] = clone(v); continue; }
      switch (v[CMD]) {
        case 'inc': doc[k] = (Number(doc[k]) || 0) + (Number(v.value) || 0); break;
        case 'addToSet': {
          const arr = Array.isArray(doc[k]) ? doc[k].slice() : [];
          if (arr.indexOf(v.value) === -1) { arr.push(clone(v.value)); }
          doc[k] = arr;
          break;
        }
        case 'push': {
          const arr2 = Array.isArray(doc[k]) ? doc[k].slice() : [];
          arr2.push(clone(v.value));
          doc[k] = arr2;
          break;
        }
        case 'pull': {
          doc[k] = (Array.isArray(doc[k]) ? doc[k] : []).filter(function (x) { return x !== v.value; });
          break;
        }
        case 'remove': delete doc[k]; break;
        default: throw notImplemented('db.command.' + v[CMD] + ' 作为更新操作');
      }
    }
  }

  /* ---------- 集合与查询构造器 ---------- */

  function collection(name) {
    if (!name || typeof name !== 'string') { throw new Error('[cloud-sandbox] db.collection 需要集合名，收到：' + name); }

    function builder() {
      const b = { _where: null, _order: null, _limit: 0, _skip: 0 };

      b.where = function (q) { b._where = q; return b; };
      b.orderBy = function (field, dir) { b._order = { field: field, dir: dir || 'asc' }; return b; };
      b.limit = function (n) { b._limit = n; return b; };
      b.skip = function (n) { b._skip = n; return b; };
      b.field = function () { throw notImplemented('query.field（业务代码整行读取，不做投影）'); };

      b._run = function () {
        let out = rows(name).filter(function (d) { return matchWhere(d, b._where); });
        if (b._order) {
          const f = b._order.field;
          const sign = b._order.dir === 'desc' ? -1 : 1;
          out = out.slice().sort(function (x, y) {
            const a = x[f]; const c = y[f];
            if (typeof a === 'number' && typeof c === 'number') { return (a - c) * sign; }
            return String(a === undefined ? '' : a).localeCompare(String(c === undefined ? '' : c)) * sign;
          });
        }
        if (b._skip) { out = out.slice(b._skip); }
        if (b._limit) { out = out.slice(0, b._limit); }
        return out;
      };

      b.get = async function () { return { data: b._run().map(clone) }; };
      b.count = async function () { return { total: b._run().length }; };

      b.add = async function (payload) {
        const data = clone((payload || {}).data);
        if (!data || typeof data !== 'object') { throw new Error('[cloud-sandbox] add 需要 { data: {...} }'); }
        if (!data._id) { data._id = autoId(name); }
        const dup = rows(name).some(function (d) { return d._id === data._id; });
        if (dup) { throw new Error('[cloud-sandbox] ' + name + ' 主键重复：' + data._id); }
        rows(name).push(data);
        return { _id: data._id };
      };

      b.doc = function (id) {
        function find() {
          for (let i = 0; i < rows(name).length; i++) {
            if (rows(name)[i]._id === id) { return { doc: rows(name)[i], index: i }; }
          }
          return null;
        }
        return {
          /* 真实 SDK 在文档不存在时抛错，lib.getOne 靠 catch 转 null，必须保持一致 */
          get: async function () {
            const hit = find();
            if (!hit) { throw new Error('document.get:fail {' + name + '/' + id + '} not exists'); }
            return { data: clone(hit.doc) };
          },
          update: async function (payload) {
            const hit = find();
            if (!hit) { throw new Error('document.update:fail {' + name + '/' + id + '} not exists'); }
            applyUpdate(hit.doc, (payload || {}).data);
            return { stats: { updated: 1 } };
          },
          set: async function (payload) {
            const hit = find();
            if (!hit) { throw new Error('document.set:fail {' + name + '/' + id + '} not exists'); }
            const keep = hit.doc._id;
            rows(name)[hit.index] = Object.assign({ _id: keep }, clone((payload || {}).data));
            return { stats: { updated: 1 } };
          },
          remove: async function () {
            const hit = find();
            if (!hit) { throw new Error('document.remove:fail {' + name + '/' + id + '} not exists'); }
            rows(name).splice(hit.index, 1);
            return { stats: { removed: 1 } };
          }
        };
      };

      b.aggregate = function () { throw notImplemented('aggregate（一期查询策略刻意不用，见 lib.js 文件头）'); };
      return b;
    }

    return builder();
  }

  /* ---------- wx-server-sdk 替身 ---------- */

  const db = {
    collection: collection,
    command: {
      in: function (arr) { return cmd('in', arr); },
      nin: function (arr) { return cmd('nin', arr); },
      neq: function (v) { return cmd('neq', v); },
      eq: function (v) { return cmd('eq', v); },
      gt: function (v) { return cmd('gt', v); },
      gte: function (v) { return cmd('gte', v); },
      lt: function (v) { return cmd('lt', v); },
      lte: function (v) { return cmd('lte', v); },
      inc: function (n) { return cmd('inc', n); },
      addToSet: function (v) { return cmd('addToSet', v); },
      push: function (v) { return cmd('push', v); },
      pull: function (v) { return cmd('pull', v); },
      remove: function () { return cmd('remove'); },
      or: function () { throw notImplemented('db.command.or'); },
      and: function () { throw notImplemented('db.command.and'); }
    },
    /**
     * 正则查询。真实云数据库原生支持（where 里直接放 db.RegExp({regexp, options})），
     * 不属于 aggregate / GeoPoint 那类被刻意禁用的能力，因此这里如实实现：
     * 小区名称、拼音的模糊搜索靠它把过滤下推到数据库，
     * 否则得把 1w 条主数据全捞回函数内再筛，撞 lib.findAll 的 1000 条上限。
     */
    RegExp: function (o) { return cmd('regexp', o || {}); },
    serverDate: function () { throw notImplemented('db.serverDate（业务代码统一用 Date.now() 毫秒时间戳）'); },
    GeoPoint: function () { throw notImplemented('db.GeoPoint（一期用经纬度数值 + 函数内 haversine 过滤）'); }
  };

  const cloudStub = {
    DYNAMIC_CURRENT_ENV: Symbol('DYNAMIC_CURRENT_ENV'),
    init: function () { /* 沙箱无需初始化 */ },
    database: function () { return db; },
    getWXContext: function () { return Object.assign({}, wxctx); },
    /**
     * 云函数互调：真实执行被调函数（不再 stub）。
     * V2-plan.2 D6 规则引擎里 lib.grant/spend/touch → coin 的返回值
     * {granted,delta,balance} 是业务链路的一部分（rewarded 判定 / 幂等 / 配置驱动
     * 数值都从这来），纯 stub 会把记账结果伪装成 {stub:true} 让断言失真。
     * 互调身份按微信真实语义：被调方 SOURCE 为服务器来源（assertServerCall 放行，
     * 客户端直调 coin.* 的拒绝语义保持可测）。
     */
    callFunction: async function (opts) {
      callLog.push(clone(opts));
      depth += 1;
      if (depth > 3) {
        depth -= 1;
        throw notImplemented('云函数互调嵌套超过 3 层（疑似循环调用）');
      }
      const savedSource = wxctx.SOURCE;
      wxctx.SOURCE = 'wx_server';
      try {
        const target = load((opts || {}).name);
        const result = await target((opts || {}).data || {});
        return { result: result === undefined
          ? { ok: false, code: -1, msg: '[sandbox] 被调云函数无返回值' }
          : result };
      } catch (e) {
        /* 被调方 createApp 已把 throw biz 转为 fail 包装正常返回；这里只兜
           JS 运行时异常/超时，语义对齐真实微信互调的 errCode 包装：
           发起方拿 {ok:false} 走静默或转抛分支，不会把断言炸成 Error */
        return { result: { ok: false, code: -1, msg: '[sandbox] 云函数互调失败：' + (e && e.message) } };
      } finally {
        wxctx.SOURCE = savedSource;
        depth -= 1;
      }
    },
    /**
     * 微信 openapi 替身：文本内容安全恒判通过。
     * 离线冒烟只关心业务流程，真实拦截效果必须在云开发环境用真机验证；
     * 图片异步检测（mediaCheckAsync）一期未接入，调用即抛未实现，防止假绿。
     */
    openapi: {
      security: {
        msgSecCheck: async function () {
          return { result: { suggest: 'pass', label: 100 } };
        },
        mediaCheckAsync: function () {
          throw notImplemented('cloud.openapi.security.mediaCheckAsync（一期未接入）');
        }
      },
      phonenumber: {
        /** 一键取号替身：固定 13900000000（与 mock 侧 MOCK_WX_PHONE 同号，两侧用例可同比）。真机取号必须在云环境验证。 */
        getPhoneNumber: async function () {
          return { phoneInfo: { purePhoneNumber: '13900000000' } };
        }
      }
    },
    getOpenData: function () { throw notImplemented('cloud.getOpenData'); },
    uploadFile: function () { throw notImplemented('cloud.uploadFile（文件上传走客户端 wx.cloud）'); },
    downloadFile: function () { throw notImplemented('cloud.downloadFile'); }
  };

  /* ---------- 模块加载：把 require('wx-server-sdk') 劫持到替身 ---------- */

  const origLoad = Module._load;
  let patched = false;
  function patch() {
    if (patched) { return; }
    Module._load = function (request) {
      if (request === 'wx-server-sdk') { return cloudStub; }
      return origLoad.apply(this, arguments);
    };
    patched = true;
  }
  function unpatch() {
    if (!patched) { return; }
    Module._load = origLoad;
    patched = false;
  }

  /**
   * 载入一个云函数目录，返回其 exports.main。
   * 每次载入前清掉该目录的 require 缓存：lib.js 在模块顶层就抓住了 db 与 command，
   * 不清缓存会拿到上一个沙箱实例的 db（跨测试串数据）。
   */
  function load(fnName) {
    const dir = path.join(FN_ROOT, fnName);
    const entry = path.join(dir, 'index.js');
    if (!fs.existsSync(entry)) { throw new Error('[cloud-sandbox] 云函数不存在：' + entry); }
    patch();
    const prefix = dir + path.sep;
    Object.keys(require.cache).forEach(function (k) {
      if (k.indexOf(prefix) === 0) { delete require.cache[k]; }
    });
    let mod;
    try {
      mod = require(entry);
    } finally {
      unpatch();
    }
    if (typeof mod.main !== 'function') { throw new Error('[cloud-sandbox] ' + fnName + ' 没有导出 main'); }

    /** 调用云函数。永远带超时：handler 里若有一个 await 不 settle，Node 会静默退出伪装成全绿 */
    async function call(event, opts) {
      const o = opts || {};
      if (o.openid !== undefined) { as(o.openid); }
      const run = Promise.resolve().then(function () { return mod.main(event); });
      const guard = new Promise(function (resolve) {
        setTimeout(function () { resolve({ __timeout: true }); }, o.timeout || 10000).unref();
      });
      const res = await Promise.race([run, guard]);
      if (res && res.__timeout) { throw new Error('[cloud-sandbox] ' + (event && event.action) + ' 超时未返回'); }
      return res;
    }
    call.actions = mod.actions || [];
    return call;
  }

  /* ---------- 测试辅助 ---------- */

  /** 清空全部集合与调用留痕（不改 autoSeq，避免主键跨场景撞车） */
  function reset() {
    Object.keys(store).forEach(function (k) { delete store[k]; });
    callLog.length = 0;
    wxctx = { OPENID: '', APPID: 'wxaa9b118d24112c03', UNIONID: '', CLIENTIP: '127.0.0.1', PLATFORM: 'devtools' };
  }

  /** 直接写入种子数据（集合名用真实集合名，如 'users' / 'idles'） */
  function seed(collName, docs) {
    [].concat(docs || []).forEach(function (d) {
      const doc = clone(d);
      if (!doc._id) { doc._id = autoId(collName); }
      rows(collName).push(doc);
    });
  }

  /** 直读集合内容，供断言落库结果（绕过 lib.pub，看到的是 _id 而非 id） */
  function dump(collName, where) {
    return rows(collName)
      .filter(function (d) { return matchWhere(d, where); })
      .map(clone);
  }

  function one(collName, id) {
    const hit = dump(collName).filter(function (d) { return d._id === id; })[0];
    return hit || null;
  }

  /** 直接改一行（模拟尚未落地的 review 云函数把帖子审核通过） */
  function patchRow(collName, id, data) {
    const hit = rows(collName).filter(function (d) { return d._id === id; })[0];
    if (!hit) { throw new Error('[cloud-sandbox] patchRow 目标不存在：' + collName + '/' + id); }
    applyUpdate(hit, data);
    return clone(hit);
  }

  /** 设定后续调用的 OPENID；传 '' 表示未登录 */
  function as(openid) {
    wxctx.OPENID = openid === undefined || openid === null ? '' : String(openid);
    return wxctx.OPENID;
  }

  return {
    load: load,
    reset: reset,
    seed: seed,
    dump: dump,
    one: one,
    patchRow: patchRow,
    as: as,
    callLog: callLog,
    ROOT: ROOT,
    FN_ROOT: FN_ROOT
  };
}

module.exports = { create: create, CMD: CMD };
