/**
 * 内容安全风控
 * - 模拟模式：本地词库机器初审（等价于生产的 msgSecCheck）
 * - 宿主集成/生产：由后端调用 msgSecCheck / mediaCheckAsync，本模块仅做前置提示与二次校验
 */
const words = require('../mock-data/words');
const store = require('./store');

/** 归一化文本：去空白与常见分隔符，防止"微 信"绕过 */
function normalize(text) {
  if (!text) return '';
  return String(text)
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[\-_.·~!@#$%^&*()+=|/\\,，。、;；:：'"“”‘’()\[\]【】<>《》?？*]/g, '')
    .replace(/[０-９ａ-ｚＡ-Ｚ]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    });
}

/** 单段文本检测，返回命中词 */
function checkText(text) {
  const norm = normalize(text);
  const hits = [];
  if (!norm) return { pass: true, hits: hits };
  words.FORBIDDEN_WORDS.forEach(function (item) {
    if (hits.length >= 5) return;
    if (norm.indexOf(normalize(item.word)) > -1) {
      hits.push({ word: item.word, type: item.type, typeText: words.TYPE_TEXT[item.type] || '违规内容' });
    }
  });
  return { pass: hits.length === 0, hits: hits };
}

/** 多字段合并检测（发布内容机器初审） */
function checkPublish(fields) {
  const all = [];
  Object.keys(fields || {}).forEach(function (k) {
    const v = fields[k];
    if (typeof v === 'string' && v.trim()) all.push(v);
  });
  const hits = [];
  all.forEach(function (t) {
    checkText(t).hits.forEach(function (h) { hits.push(h); });
  });
  // 去重
  const seen = {};
  const uniq = hits.filter(function (h) {
    if (seen[h.word]) return false;
    seen[h.word] = true;
    return true;
  });
  if (uniq.length === 0) return { pass: true, hits: [], reason: '' };
  const reason = '命中' + uniq[0].typeText + '：' + uniq.map(function (h) { return h.word; }).join('、');
  return { pass: false, hits: uniq, reason: reason };
}

/** 违禁物品清单命中检测（按分类/标题/描述） */
function checkForbiddenGoods(text) {
  const norm = normalize(text);
  const found = [];
  words.FORBIDDEN_GOODS.forEach(function (g) {
    if (found.length >= 3) return;
    if (norm.indexOf(normalize(g)) > -1) found.push(g);
  });
  return { pass: found.length === 0, found: found };
}

/** IM 消息风控拦截（需求 2.4） */
function checkIM(text) {
  const raw = String(text || '');
  const hits = [];
  words.IM_BLOCK_RULES.forEach(function (rule) {
    rule.reg.lastIndex = 0;
    if (rule.reg.test(raw)) {
      hits.push({ name: rule.name, type: rule.type, tip: rule.tip });
    }
    rule.reg.lastIndex = 0;
  });
  // 同时叠加通用违禁词检测
  const textCheck = checkText(raw);
  textCheck.hits.forEach(function (h) {
    hits.push({ name: h.word, type: h.type, tip: '消息含' + h.typeText + '，已被拦截。' });
  });
  if (hits.length === 0) return { blocked: false, hits: [], tip: '' };
  return { blocked: true, hits: hits, tip: hits[0].tip };
}

/**
 * 图片内容安全
 * 模拟模式：仅做数量与格式校验；生产模式由后端 mediaCheckAsync 异步复核
 */
function checkImages(images, max) {
  const list = images || [];
  if (list.length > max) return { pass: false, reason: '图片最多上传 ' + max + ' 张' };
  return { pass: true, reason: '', needAsyncAudit: !store.isMockApi() };
}

/** 取后台可覆盖的拦截提示文案 */
function forbiddenTip() {
  return store.cfg('text_forbidden', '您发布的内容存在违禁或违规信息，已被拦截，请修改后重新提交。');
}

module.exports = {
  normalize: normalize,
  checkText: checkText,
  checkPublish: checkPublish,
  checkForbiddenGoods: checkForbiddenGoods,
  checkIM: checkIM,
  checkImages: checkImages,
  forbiddenTip: forbiddenTip
};
