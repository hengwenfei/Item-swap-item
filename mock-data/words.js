/**
 * 违禁词库与风控规则（模拟模式内置；宿主集成/生产环境由后台 module_exchange_config.forbidden_words 下发覆盖）
 * 覆盖需求 7.1 违禁物品清单 + 广告刷屏 + IM 引流拦截
 */

/** 违禁物品清单（需求 7.1） */
const FORBIDDEN_GOODS = [
  '管制刀具', '匕首', '弹簧刀', '三棱刀', '易燃易爆', '烟花', '爆竹', '汽油', '酒精', '煤气罐',
  '药品', '处方药', '医疗器械', '血压计', '血糖仪', '食品', '生鲜', '熟食', '保健品', '奶粉',
  '活体宠物', '猫', '狗', '仓鼠', '鹦鹉', '乌龟', '盗版', '高仿', 'A货', '侵权', '假货',
  '烟酒', '香烟', '白酒', '啤酒', '废旧电池', '动力电池', '三无电器', '色情', '暴力'
];

/** 违规词库：type 用于返回拦截原因分类 */
const FORBIDDEN_WORDS = [
  // 违禁物品
  { word: '管制刀具', type: 'contraband' }, { word: '匕首', type: 'contraband' },
  { word: '弹簧刀', type: 'contraband' }, { word: '枪', type: 'contraband' },
  { word: '仿真枪', type: 'contraband' }, { word: '弹药', type: 'contraband' },
  { word: '易燃', type: 'contraband' }, { word: '易爆', type: 'contraband' },
  { word: '烟花爆竹', type: 'contraband' }, { word: '汽油', type: 'contraband' },
  { word: '毒品', type: 'contraband' }, { word: '迷药', type: 'contraband' },
  { word: '处方药', type: 'contraband' }, { word: '药品', type: 'contraband' },
  { word: '医疗器械', type: 'contraband' }, { word: '疫苗', type: 'contraband' },
  { word: '活体', type: 'contraband' }, { word: '宠物活体', type: 'contraband' },
  { word: '盗版', type: 'contraband' }, { word: '高仿', type: 'contraband' },
  { word: 'A货', type: 'contraband' }, { word: '假货', type: 'contraband' },
  { word: '侵权', type: 'contraband' }, { word: '香烟', type: 'contraband' },
  { word: '白酒', type: 'contraband' }, { word: '废旧电池', type: 'contraband' },
  { word: '动力电池', type: 'contraband' }, { word: '三无', type: 'contraband' },
  { word: '食品', type: 'contraband' }, { word: '生鲜', type: 'contraband' },
  // 广告刷屏 / 营销
  { word: '代理', type: 'ad' }, { word: '招代理', type: 'ad' }, { word: '微商', type: 'ad' },
  { word: '兼职日结', type: 'ad' }, { word: '刷单', type: 'ad' }, { word: '日入过千', type: 'ad' },
  { word: '月入过万', type: 'ad' }, { word: '免费领取', type: 'ad' }, { word: '点击链接', type: 'ad' },
  { word: '优惠券批发', type: 'ad' }, { word: '招商加盟', type: 'ad' }, { word: '贷款', type: 'ad' },
  { word: '办证', type: 'ad' }, { word: '发票', type: 'ad' },
  // 色情 / 暴力
  { word: '色情', type: 'porn' }, { word: '裸聊', type: 'porn' }, { word: '约炮', type: 'porn' },
  { word: '成人用品', type: 'porn' }, { word: '暴力', type: 'violence' }, { word: '砍人', type: 'violence' },
  // 辱骂
  { word: '傻逼', type: 'abuse' }, { word: '滚蛋', type: 'abuse' }, { word: '垃圾人', type: 'abuse' },
  // 诱导站外交易 / 引流
  { word: '站外交易', type: 'drainage' }, { word: '私下转账', type: 'drainage' },
  { word: '先付款', type: 'drainage' }, { word: '定金', type: 'drainage' },
  { word: '货到付款给我', type: 'drainage' }
];

/** IM 聊天引流拦截规则（需求 2.4） */
const IM_BLOCK_RULES = [
  { name: '手机号', type: 'phone', reg: /1[3-9]\d{9}/g, tip: '请勿在聊天中发送手机号，建议通过平台协商面交。' },
  { name: '手机号(分隔)', type: 'phone', reg: /1[3-9]\d[\s\-]?\d{4}[\s\-]?\d{4}/g, tip: '请勿在聊天中发送手机号，建议通过平台协商面交。' },
  { name: '微信号', type: 'wechat', reg: /(微信|wx|weixin|vx|v信|威信|薇信)\s*[:：号]?\s*[a-zA-Z0-9_\-]{5,20}/gi, tip: '检测到疑似微信号，禁止引导站外交易。' },
  { name: '加V', type: 'wechat', reg: /(加\s*v|加\s*薇|加\s*威|加\s*微信|扫码加|私聊加)/gi, tip: '检测到引导添加联系方式，已被拦截。' },
  { name: 'QQ', type: 'qq', reg: /(qq|扣扣|企鹅)\s*[:：号]?\s*\d{5,12}/gi, tip: '检测到疑似 QQ 号，禁止引导站外交易。' },
  { name: '二维码', type: 'qrcode', reg: /(二维码|扫码|扫一扫|图中二维码)/gi, tip: '请勿发送二维码，谨防诈骗。' },
  { name: '转账', type: 'transfer', reg: /(转账|打款|汇款|付定金|交押金|先付款|支付宝账号|银行卡号|收款码)/gi, tip: '平台不提供线上支付，请勿转账，建议公共区域当面验货交割。' },
  { name: '站外链接', type: 'link', reg: /(https?:\/\/|www\.)[a-zA-Z0-9./?=&_%\-]{4,}/gi, tip: '请勿发送站外链接，谨防诈骗。' }
];

/** 违规类型中文说明 */
const TYPE_TEXT = {
  contraband: '违禁物品',
  ad: '广告营销内容',
  porn: '色情低俗内容',
  violence: '暴力内容',
  abuse: '辱骂骚扰内容',
  drainage: '诱导站外交易'
};

module.exports = {
  FORBIDDEN_GOODS: FORBIDDEN_GOODS,
  FORBIDDEN_WORDS: FORBIDDEN_WORDS,
  IM_BLOCK_RULES: IM_BLOCK_RULES,
  TYPE_TEXT: TYPE_TEXT
};
