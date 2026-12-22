/**
 * 字典映射层（dev-plan-v2 D3 / P0 / R5 / R6）
 *
 * 为什么需要这一层：
 *   柚安觅原型（需求文档/index1.html）的分类、筛选、字段命名与本项目已有模型**不一致**，
 *   而已有模型的枚举已经写进了 DB、service 校验、11 个云函数与 1317 项冒烟断言。
 *   D3 的结论是：**DB / service 层枚举一律不动，差异只在展示层收敛**。
 *   本文件就是那个收敛点 —— 页面与组件只跟原型词汇打交道，往下走之前翻译成模型词汇。
 *
 * 三条铁律：
 *   1. 本文件**不写数据**、不调 service、不碰 store，纯函数 + 常量表，可在任何层安全 require。
 *   2. 分类映射是**多对一**的（本地 11 项 → 原型 8 项），因此反向只能给「一组候选」或「一个代表值」，
 *      往返不保真。筛选场景用 swapToCats()（拿整组去查），发布场景用 swapToCat()（拿代表值落库）。
 *   3. 状态收敛只服务原型的两态筛选（进行中 / 已完成），**不改状态机**；
 *      待审核 / 已下架 / 已驳回三个状态在原型筛选里没有位置，返回 null（R6：待审核仅发布者与审核者可见）。
 */
const config = require('./config');

/* ==================== 一、分类：CATEGORY_OPTIONS(11) ↔ swapCats(9) ==================== */

/**
 * 原型分类（index1.html L197 逐字照抄，含首位『全部』）—— 分类展示的唯一事实源（R5）。
 * 顺序即 chip 的渲染顺序，不要重排。
 */
const SWAP_CATS = [
  '全部', '数码家电', '家居家具', '母婴用品', '服饰鞋包',
  '图书文具', '运动户外', '美妆个护', '其他'
];

/** 发布表单用的业务分类（原型 L1569 用的就是 swapCats.slice(1)，去掉『全部』） */
const SWAP_CATS_BIZ = SWAP_CATS.slice(1);

/**
 * 本地分类 → 原型分类。
 *
 * 三处刻意的多对一：厨具餐具 / 绿植园艺 归入『家居家具』，日用百货 归入『其他』。
 * 原型没有这三个品类，硬造 chip 会破坏视觉一致性；归并后信息不丢（详情页仍显示本地原分类）。
 */
const CAT_TO_SWAP = {
  '家具家居': '家居家具',
  '数码电子': '数码家电',
  '母婴玩具': '母婴用品',
  '图书文具': '图书文具',
  '服饰鞋包': '服饰鞋包',
  '运动户外': '运动户外',
  '厨具餐具': '家居家具',
  '绿植园艺': '家居家具',
  '日用百货': '其他',
  '美妆个护': '美妆个护',
  '其他': '其他'
};

/**
 * 由 CAT_TO_SWAP 反推两张反向表，避免手写三张表互相漂移。
 *
 * 代表值（canonical）的选取规则：优先取「与原型分类同名」的本地项（这样『其他』的代表值是
 * 『其他』而不是同组里排在更前的『日用百货』），否则取 CATEGORY_OPTIONS 里的首个同组项。
 */
const SWAP_TO_CATS = {};   // 原型分类 → 本地分类数组（筛选用，拿整组去查）
const SWAP_TO_CAT = {};    // 原型分类 → 本地分类代表值（发布用，落库存这个）

(function buildInverse() {
  const groups = {};
  config.CATEGORY_OPTIONS.forEach(function (cat) {
    const swapCat = CAT_TO_SWAP[cat];
    if (!swapCat) {
      throw new Error('core/dict.js：CATEGORY_OPTIONS 里的「' + cat + '」缺少 CAT_TO_SWAP 映射，请补齐');
    }
    if (!groups[swapCat]) groups[swapCat] = [];
    groups[swapCat].push(cat);
  });

  SWAP_CATS_BIZ.forEach(function (swapCat) {
    const list = groups[swapCat];
    if (!list || !list.length) {
      throw new Error('core/dict.js：原型分类「' + swapCat + '」在 CATEGORY_OPTIONS 中没有任何对应项，字典有缺口');
    }
    SWAP_TO_CATS[swapCat] = list;
    SWAP_TO_CAT[swapCat] = list.indexOf(swapCat) >= 0 ? swapCat : list[0];
  });
})();

/**
 * 本地分类 → 原型分类（详情页 / 卡片 chip 展示）
 * @returns {String} 未知分类回落『其他』，保证 UI 永远有可渲染的文案
 */
function catToSwap(category) {
  return CAT_TO_SWAP[category] || '其他';
}

/**
 * 原型分类 → 本地分类代表值（发布表单选了原型 chip 之后，落库存哪个字符串）
 * @returns {String} 传入『全部』或未知值时返回空串，由调用方按「未选择」处理
 */
function swapToCat(swapCat) {
  return SWAP_TO_CAT[swapCat] || '';
}

/**
 * 原型分类 → 本地分类候选组（列表筛选：选中『家居家具』要查出家具家居+厨具餐具+绿植园艺）
 * @returns {Array<String>} 传入『全部』或未知值时返回空数组，语义是「不按分类过滤」
 */
function swapToCats(swapCat) {
  return SWAP_TO_CATS[swapCat] || [];
}

/* ==================== 二、状态：GOODS_STATUS(7) / WANT_STATUS(6) → 原型 2 态 ==================== */

/** 原型筛选项（index1.html L198 逐字照抄） */
const SWAP_FILTERS = ['全部', '进行中', '已完成'];

const FILTER = { ALL: '全部', ONGOING: '进行中', DONE: '已完成' };

const G = config.GOODS_STATUS;
const W = config.WANT_STATUS;

/**
 * 两类帖子各自的状态归组。
 *
 * 刻意**没有**收进来的三个状态（原型筛选里不存在，statusToFilter 对它们返回 null）：
 *   · pending_audit —— R6 明确「进行中不含待审核」，待审核帖只有发布者与审核者看得见
 *   · offline       —— 终态但没成交，公开列表本就不展示
 *   · rejected      —— 终态且被驳回，同上
 * 所以『全部』= 进行中 ∪ 已完成 = 公开列表可见的全集，不是「所有状态」。
 */
const STATUS_BY_KIND = {
  goods: {
    ongoing: [G.OPEN, G.APPLYING, G.NEGOTIATING],
    done: [G.DONE]
  },
  want: {
    ongoing: [W.VALID, W.NEGOTIATING],
    done: [W.DONE]
  }
};

function kindGroup(kind) {
  const g = STATUS_BY_KIND[kind];
  if (!g) throw new Error('core/dict.js：未知帖子类型「' + kind + '」，只支持 goods / want');
  return g;
}

/**
 * 状态 → 原型筛选项
 * @returns {String|null} null 表示该状态不出现在公开列表的任何筛选项下
 */
function statusToFilter(kind, status) {
  const g = kindGroup(kind);
  if (g.ongoing.indexOf(status) >= 0) return FILTER.ONGOING;
  if (g.done.indexOf(status) >= 0) return FILTER.DONE;
  return null;
}

/**
 * 原型筛选项 → 需要查询的状态数组（交给 adapter 做 in 查询）
 * @returns {Array<String>} 未知筛选项返回空数组（宁可查出空列表暴露问题，也不要静默放开成全量）
 */
function filterToStatuses(kind, filter) {
  const g = kindGroup(kind);
  if (filter === FILTER.ONGOING) return g.ongoing.slice();
  if (filter === FILTER.DONE) return g.done.slice();
  if (filter === FILTER.ALL) return g.ongoing.concat(g.done);
  return [];
}

/** 『全部』筛选项对应的状态集合，等价于 filterToStatuses(kind, '全部')，单独给出便于列表页初始化 */
function visibleStatuses(kind) {
  const g = kindGroup(kind);
  return g.ongoing.concat(g.done);
}

/* ==================== 三、字段别名：type↔mode  condition↔cond  exchange_for↔want  offer_desc↔offer ==================== */

/**
 * 本地字段名 → 原型字段名。
 *
 * 注意 `mode` 不是纯改名：原型里它是**中文文案**（'置换' / '出售'），本地存的是枚举值
 * （'exchange' / 'sale'），所以 postToView / viewToPost 对 mode 额外做一层文案翻译，
 * 翻译表直接复用 config.GOODS_TYPE_TEXT / WANT_TYPE_TEXT（其取值与原型逐字一致）。
 *
 * `cond` 是纯改名：原型发布表单（L1570）列的 5 档成色与 config.CONDITION_OPTIONS 完全相同。
 * 原型 mock 数据里出现过的『明显使用』是原型自身的笔误，不纳入映射。
 *
 * 刻意**不做**的一对：求物帖的「想要什么」在原型里叫 `want`（L211），在本地模型里就是
 * `description`；而闲置帖的 `want` 对应的是 `exchange_for`。同一个原型字段名指向两个不同的
 * 本地字段，改名会把语义搅浑，因此这里保持 description 原名，由 want-card 组件直接读。
 *
 * 同理 `offer` 也不加『可交换：』前缀：原型 L211 的数据自带前缀、L1545 的模板又加了一次
 * （重复前缀是原型 bug），本地只存裸文本，前缀由模板负责。
 */
const FIELD_ALIASES = {
  goods: { type: 'mode', condition: 'cond', exchange_for: 'want' },
  want: { want_type: 'mode', offer_desc: 'offer' }
};

const TYPE_TEXT = { goods: config.GOODS_TYPE_TEXT, want: config.WANT_TYPE_TEXT };

/** 枚举值 → 原型 mode 文案 */
function typeToMode(kind, typeValue) {
  kindGroup(kind);
  return TYPE_TEXT[kind][typeValue] || '';
}

/** 原型 mode 文案 → 枚举值（发布表单反向提交），未知文案返回空串交给 service 校验拦截 */
function modeToType(kind, modeText) {
  kindGroup(kind);
  const text = TYPE_TEXT[kind];
  const keys = Object.keys(text);
  for (let i = 0; i < keys.length; i++) {
    if (text[keys[i]] === modeText) return keys[i];
  }
  return '';
}

/** 取某类帖子的类型字段名（goods 用 type，want 用 want_type，与 post.service 的 KINDS.typeField 一致） */
function typeField(kind) {
  kindGroup(kind);
  return kind === 'goods' ? 'type' : 'want_type';
}

/**
 * 模型对象 → 原型视图对象（列表 / 详情渲染前调一次）
 *
 * 浅拷贝后**追加**这 4 个别名字段，原字段保留不删：现有 wxml 里已经在用
 * `post.type === 'exchange'` 这类判断，删掉会直接把详情页打断。
 * 其余字段（title / description / images / price / defect / expose_radius / status …）原样带过去。
 */
function postToView(kind, post) {
  const alias = FIELD_ALIASES[kind];
  if (!alias) throw new Error('core/dict.js：未知帖子类型「' + kind + '」，只支持 goods / want');

  const p = post || {};
  const view = {};
  Object.keys(p).forEach(function (k) { view[k] = p[k]; });

  const tf = typeField(kind);
  Object.keys(alias).forEach(function (localKey) {
    if (!(localKey in p)) return;
    view[alias[localKey]] = localKey === tf ? typeToMode(kind, p[localKey]) : p[localKey];
  });
  return view;
}

/**
 * 原型视图对象 → 模型对象（发布表单提交前调一次，postToView 的逆变换）
 * 别名之外的字段原样保留，因此可以拿它直接喂给 post.service.validate()。
 */
function viewToPost(kind, view) {
  const v = view || {};
  const alias = FIELD_ALIASES[kind];
  if (!alias) throw new Error('core/dict.js：未知帖子类型「' + kind + '」，只支持 goods / want');

  const post = {};
  Object.keys(v).forEach(function (k) { post[k] = v[k]; });

  Object.keys(alias).forEach(function (localKey) {
    const viewKey = alias[localKey];
    if (!(viewKey in v)) return;
    post[localKey] = viewKey === 'mode' ? modeToType(kind, v[viewKey]) : v[viewKey];
    delete post[viewKey];
  });
  return post;
}

module.exports = {
  SWAP_CATS,
  SWAP_CATS_BIZ,
  CAT_TO_SWAP,
  SWAP_TO_CATS,
  SWAP_TO_CAT,
  catToSwap,
  swapToCat,
  swapToCats,

  SWAP_FILTERS,
  FILTER,
  STATUS_BY_KIND,
  statusToFilter,
  filterToStatuses,
  visibleStatuses,

  FIELD_ALIASES,
  typeField,
  typeToMode,
  modeToType,
  postToView,
  viewToPost
};
