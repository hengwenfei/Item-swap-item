/**
 * 云函数侧内容安全风控（机器初审）
 *
 * ❗ 本文件由 scripts/sync-cloud-lib.js 自动生成，不要手改。
 * 唯一事实源：mock-data/words.js（词库）
 *           + core/risk.js（检测逻辑）
 * 重新生成：node scripts/sync-cloud-lib.js
 *
 * 与客户端 core/risk.js 的三点差异（均由 buildRisk() 强制）：
 *   1. 词库内联为本地常量（云函数目录里没有 mock-data/）
 *   2. checkImages 的 needAsyncAudit 恒为 true（云函数就是生产侧）
 *   3. forbiddenTip(cfgText) 由调用方传入后台配置值：
 *      risk.forbiddenTip(await lib.getConfig('text_forbidden', DEFAULT_FORBIDDEN_TIP))
 *
 * 词库同源是硬约束：客户端先跑一遍机审只是为了提前拦住用户，
 * 服务端必须再跑一遍同一套词库，否则直接调云函数就能绕过审核。
 */
const words = {
  FORBIDDEN_GOODS: [
    '管制刀具',
    '匕首',
    '弹簧刀',
    '三棱刀',
    '易燃易爆',
    '烟花',
    '爆竹',
    '汽油',
    '酒精',
    '煤气罐',
    '药品',
    '处方药',
    '医疗器械',
    '血压计',
    '血糖仪',
    '食品',
    '生鲜',
    '熟食',
    '保健品',
    '奶粉',
    '活体宠物',
    '猫',
    '狗',
    '仓鼠',
    '鹦鹉',
    '乌龟',
    '盗版',
    '高仿',
    'A货',
    '侵权',
    '假货',
    '烟酒',
    '香烟',
    '白酒',
    '啤酒',
    '废旧电池',
    '动力电池',
    '三无电器',
    '色情',
    '暴力'
  ],
  FORBIDDEN_WORDS: [
    {
      word: '管制刀具',
      type: 'contraband'
    },
    {
      word: '匕首',
      type: 'contraband'
    },
    {
      word: '弹簧刀',
      type: 'contraband'
    },
    {
      word: '枪',
      type: 'contraband'
    },
    {
      word: '仿真枪',
      type: 'contraband'
    },
    {
      word: '弹药',
      type: 'contraband'
    },
    {
      word: '易燃',
      type: 'contraband'
    },
    {
      word: '易爆',
      type: 'contraband'
    },
    {
      word: '烟花爆竹',
      type: 'contraband'
    },
    {
      word: '汽油',
      type: 'contraband'
    },
    {
      word: '毒品',
      type: 'contraband'
    },
    {
      word: '迷药',
      type: 'contraband'
    },
    {
      word: '处方药',
      type: 'contraband'
    },
    {
      word: '药品',
      type: 'contraband'
    },
    {
      word: '医疗器械',
      type: 'contraband'
    },
    {
      word: '疫苗',
      type: 'contraband'
    },
    {
      word: '活体',
      type: 'contraband'
    },
    {
      word: '宠物活体',
      type: 'contraband'
    },
    {
      word: '盗版',
      type: 'contraband'
    },
    {
      word: '高仿',
      type: 'contraband'
    },
    {
      word: 'A货',
      type: 'contraband'
    },
    {
      word: '假货',
      type: 'contraband'
    },
    {
      word: '侵权',
      type: 'contraband'
    },
    {
      word: '香烟',
      type: 'contraband'
    },
    {
      word: '白酒',
      type: 'contraband'
    },
    {
      word: '废旧电池',
      type: 'contraband'
    },
    {
      word: '动力电池',
      type: 'contraband'
    },
    {
      word: '三无',
      type: 'contraband'
    },
    {
      word: '食品',
      type: 'contraband'
    },
    {
      word: '生鲜',
      type: 'contraband'
    },
    {
      word: '代理',
      type: 'ad'
    },
    {
      word: '招代理',
      type: 'ad'
    },
    {
      word: '微商',
      type: 'ad'
    },
    {
      word: '兼职日结',
      type: 'ad'
    },
    {
      word: '刷单',
      type: 'ad'
    },
    {
      word: '日入过千',
      type: 'ad'
    },
    {
      word: '月入过万',
      type: 'ad'
    },
    {
      word: '免费领取',
      type: 'ad'
    },
    {
      word: '点击链接',
      type: 'ad'
    },
    {
      word: '优惠券批发',
      type: 'ad'
    },
    {
      word: '招商加盟',
      type: 'ad'
    },
    {
      word: '贷款',
      type: 'ad'
    },
    {
      word: '办证',
      type: 'ad'
    },
    {
      word: '发票',
      type: 'ad'
    },
    {
      word: '色情',
      type: 'porn'
    },
    {
      word: '裸聊',
      type: 'porn'
    },
    {
      word: '约炮',
      type: 'porn'
    },
    {
      word: '成人用品',
      type: 'porn'
    },
    {
      word: '暴力',
      type: 'violence'
    },
    {
      word: '砍人',
      type: 'violence'
    },
    {
      word: '傻逼',
      type: 'abuse'
    },
    {
      word: '滚蛋',
      type: 'abuse'
    },
    {
      word: '垃圾人',
      type: 'abuse'
    },
    {
      word: '站外交易',
      type: 'drainage'
    },
    {
      word: '私下转账',
      type: 'drainage'
    },
    {
      word: '先付款',
      type: 'drainage'
    },
    {
      word: '定金',
      type: 'drainage'
    },
    {
      word: '货到付款给我',
      type: 'drainage'
    }
  ],
  IM_BLOCK_RULES: [
    { name: '手机号', type: 'phone', reg: new RegExp('1[3-9]\\d{9}', 'g'), tip: '请勿在聊天中发送手机号，建议通过平台协商面交。' },
    { name: '手机号(分隔)', type: 'phone', reg: new RegExp('1[3-9]\\d[\\s\\-]?\\d{4}[\\s\\-]?\\d{4}', 'g'), tip: '请勿在聊天中发送手机号，建议通过平台协商面交。' },
    { name: '微信号', type: 'wechat', reg: new RegExp('(微信|wx|weixin|vx|v信|威信|薇信)\\s*[:：号]?\\s*[a-zA-Z0-9_\\-]{5,20}', 'gi'), tip: '检测到疑似微信号，禁止引导站外交易。' },
    { name: '加V', type: 'wechat', reg: new RegExp('(加\\s*v|加\\s*薇|加\\s*威|加\\s*微信|扫码加|私聊加)', 'gi'), tip: '检测到引导添加联系方式，已被拦截。' },
    { name: 'QQ', type: 'qq', reg: new RegExp('(qq|扣扣|企鹅)\\s*[:：号]?\\s*\\d{5,12}', 'gi'), tip: '检测到疑似 QQ 号，禁止引导站外交易。' },
    { name: '二维码', type: 'qrcode', reg: new RegExp('(二维码|扫码|扫一扫|图中二维码)', 'gi'), tip: '请勿发送二维码，谨防诈骗。' },
    { name: '转账', type: 'transfer', reg: new RegExp('(转账|打款|汇款|付定金|交押金|先付款|支付宝账号|银行卡号|收款码)', 'gi'), tip: '平台不提供线上支付，请勿转账，建议公共区域当面验货交割。' },
    { name: '站外链接', type: 'link', reg: new RegExp('(https?:\\/\\/|www\\.)[a-zA-Z0-9./?=&_%\\-]{4,}', 'gi'), tip: '请勿发送站外链接，谨防诈骗。' }
  ],
  TYPE_TEXT: {
    contraband: '违禁物品',
    ad: '广告营销内容',
    porn: '色情低俗内容',
    violence: '暴力内容',
    abuse: '辱骂骚扰内容',
    drainage: '诱导站外交易'
  }
};

/** 后台未配置 text_forbidden 时的兜底提示文案 */
const DEFAULT_FORBIDDEN_TIP = '您发布的内容存在违禁或违规信息，已被拦截，请修改后重新提交。';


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
  return { pass: true, reason: '', needAsyncAudit: true };
}

/** 取后台可覆盖的拦截提示文案 */
function forbiddenTip(cfgText) {
  return cfgText || DEFAULT_FORBIDDEN_TIP;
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

