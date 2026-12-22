/**
 * Mock 种子数据
 * 目的：开发自测时无需手工录入，即可覆盖全部状态机分支与列表筛选场景。
 * 特点：
 *  1. 全部时间基于 Date.now() 相对生成，数据永远"新鲜"
 *  2. 坐标以西安钟楼一带（默认小区 太和广场）为原点按公里偏移生成，可验证 LBS 双重半径过滤
 *  3. 不包含任何图片资源，images 均为空数组，由 CSS 占位渲染
 *  4. seed_version 控制幂等，版本变更时自动重置
 */
const db = require('../adapters/mock/db');
const config = require('../core/config');
const crypto = require('../core/crypto');
/* 小区主数据子集（300 条真实西安小区，源自 docs/西安-二手房小区数据.csv）。
   原点与经纬度换算系数都由它给出，保证种子帖子坐标与小区坐标在同一座城市。 */
const COMM = require('./communities');

const SEED_VERSION = 'v1.9.3';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 原点：默认小区 太和广场（碑林 · 南大街 · 东柳巷，钟楼一带，全城最中心） */
const CENTER = COMM.CENTER;
const KM_LAT = COMM.KM_LAT;   // 每纬度约 111km
const KM_LNG = COMM.KM_LNG;   // 北纬 34° 每经度约 92km

/** 按公里偏移生成坐标 */
function at(dxKm, dyKm) {
  return {
    longitude: +(CENTER.longitude + dxKm / KM_LNG).toFixed(6),
    latitude: +(CENTER.latitude + dyKm / KM_LAT).toFixed(6)
  };
}

/** 相对当前时间的时间戳 */
function ago(ms) {
  return Date.now() - ms;
}

/** 相对天前的东八区日期串（与规则引擎 active7/daily_login 的 ref_id 格式同源） */
function dateAgo(days) {
  const d = new Date(Date.now() - days * DAY + 8 * HOUR);
  const p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
  return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
}

const COMMUNITY = COMM.DEFAULT_ID;
const PWD = crypto.hashPassword('123456');

/**
 * 小区主数据（mock 侧清单，对齐 docs/cloud-collections.md §2.4 communities 集合）。
 * 事实源是 docs/西安-二手房小区数据.csv，经 scripts/build-communities.js 产出：
 *   mock-data/communities.js      300 条子集（20 区县各 15 条）—— 本常量直接引用它
 *   docs/import/communities.json  10263 条全量（云开发控制台导入 communities 集合）
 * id 就是 CSV 的「小区编号」，与云端 _id 逐字一致，不建映射表。
 * 检索走 services.user.listCommunities（keyword / 经纬度定位 / ids 反查），
 * 本常量只作为种子入库与 bindComms 的存在性校验依据。
 */
const COMMUNITIES = COMM.LIST;

/* ================= 用户 ================= */
function buildUsers() {
  /* coins 与 buildCoinLogs 流水因果一致（V2-plan.2 D6 口径：邀请成功 +30 ×2、积极响应 +15 ×2）。
     U8001/U8002 为水军样本（isFake=1）：带历史流水但被 rank / 看板默认剔除（D7） */
  const base = [
    { id: 'U1001', nickName: '邻居小王', phone: '13800138000', role: 'user', coins: 90 },
    { id: 'U2001', nickName: '楼下老张', phone: '13900139001', role: 'user' },
    { id: 'U2002', nickName: '甜甜妈妈', phone: '13700137002', role: 'user' },
    { id: 'U2003', nickName: '数码爱好者', phone: '13600136003', role: 'user' },
    { id: 'U2004', nickName: '阳台种菜', phone: '13500135004', role: 'user' },
    { id: 'U2005', nickName: '搬家清仓', phone: '13400134005', role: 'user' },
    { id: 'U2006', nickName: '学生党', phone: '13300133006', role: 'user' },
    { id: 'U9001', nickName: '物业管理员', phone: '13200132001', role: 'property_admin' },
    { id: 'U9000', nickName: '超级管理员', phone: '13100131001', role: 'super_admin' },
    { id: 'U8001', nickName: '暖居体验官', phone: '13000131081', role: 'user', coins: 40, isFake: true },
    { id: 'U8002', nickName: '邻里福利社', phone: '13000131082', role: 'user', coins: 32, isFake: true }
  ];
  return base.map(function (u, i) {
    const row = {
      id: u.id,
      user_id: u.id,
      nickName: u.nickName,
      avatar: '',
      phone: u.phone,
      phone_mask: u.phone.substr(0, 3) + '****' + u.phone.substr(7),
      password: PWD,
      community_id: COMMUNITY,
      /* P2/P3 新字段说明：
         - verified 刻意缺省：存量老用户没有该字段，正是「缺省视为已实名」兼容语义的活样本
           （smoke-register C4 断言依赖这一点，显式写 1 会让存量用户与新实名用户失去区分意义）；
         - comms 与 community_id 对齐（老档案按 P2 语义补齐多小区数组） */
      comms: [COMMUNITY],
      coins: u.coins || 0,
      role: u.role,
      agree_disclaimer: u.id === 'U1001' ? 1 : 0,
      agree_time: u.id === 'U1001' ? ago(30 * DAY) : 0,
      create_time: ago((30 - i) * DAY),
      update_time: ago((30 - i) * DAY)
    };
    /* V2-plan.2 D7：水军标记仅水军行携带，缺省视为真实用户（与云侧口径一致） */
    if (u.isFake) { row.isFake = 1; }
    return row;
  });
}

/* ================= 闲置帖 ================= */
function buildGoods() {
  const now = Date.now();
  // [id, user_id, nickName, title, category, type, condition, exchange_for, price, dx, dy, radius, status, hours_ago]
  const rows = [
    ['G1001', 'U2001', '楼下老张', '折叠婴儿推车', '母婴玩具', 'exchange', '轻微使用', '想换儿童餐椅或学步车', 0, -0.3, 0.25, 2, 'open', 3],
    ['G1002', 'U2002', '甜甜妈妈', '儿童绘本30本打包', '图书文具', 'exchange', '几乎全新', '想换小学课外读物或文具', 0, 0.5, 0.5, 1, 'open', 6],
    ['G1003', 'U2003', '数码爱好者', 'iPad保护壳两个', '数码电子', 'exchange', '全新', '想换机械键盘键帽', 0, -0.8, 0.85, 2, 'open', 10],
    ['G1004', 'U2004', '阳台种菜', '多肉植物五盆', '绿植园艺', 'exchange', '全新', '想换绿萝或花盆', 0, 0.2, -0.25, 1, 'open', 20],
    ['G1005', 'U2005', '搬家清仓', '实木书桌1.2米', '家具家居', 'sale', '明显瑕疵', '', 120, 1.3, -1.2, 3, 'applying', 30],
    ['G1006', 'U2006', '学生党', '羽毛球拍一对', '运动户外', 'exchange', '轻微使用', '想换乒乓球拍', 0, 0.6, 0.65, 2, 'negotiating', 40],
    ['G1007', 'U2001', '楼下老张', '电热水壶1.7L', '厨具餐具', 'sale', '几乎全新', '', 35, -0.35, -0.35, 1, 'pending_audit', 1],
    ['G1008', 'U2002', '甜甜妈妈', '婴儿健身架', '母婴玩具', 'exchange', '明显瑕疵', '想换儿童玩具', 0, 0.45, -0.4, 2, 'done', 96],
    ['G1009', 'U2003', '数码爱好者', '旧安卓手机', '数码电子', 'exchange', '破损', '想换数据线或充电宝', 0, -1.7, 1.8, 3, 'done', 140],
    ['G1010', 'U2004', '阳台种菜', '仿真枪模型摆件', '其他', 'exchange', '全新', '想换任意摆件', 0, 0.3, 0.3, 1, 'rejected', 50],
    ['G1011', 'U2005', '搬家清仓', '20寸行李箱', '日用百货', 'exchange', '轻微使用', '想换收纳箱', 0, 2.3, -2.3, 1, 'open', 15],
    ['G1012', 'U1001', '邻居小王', '小米手环6', '数码电子', 'exchange', '几乎全新', '想换蓝牙耳机', 0, 0.1, 0.15, 2, 'open', 2],
    ['G1013', 'U1001', '邻居小王', '民谣吉他41寸', '运动户外', 'exchange', '明显瑕疵', '想换电子琴或音箱', 0, -0.2, 0.1, 2, 'pending_audit', 0.5],
    ['G1014', 'U1001', '邻居小王', '电脑桌椅套装', '家具家居', 'sale', '轻微使用', '', 200, 0.15, -0.2, 1, 'offline', 200],
    /* 租 / 送 各 2 条，供邻里帮三圆点筛选与详情页验收 */
    ['G1015', 'U2003', '数码爱好者', '极米投影仪 · 按天租', '数码电子', 'rent', '几乎全新', '', 30, -0.7, 0.75, 2, 'open', 4],
    ['G1016', 'U2006', '学生党', '双人露营帐篷出租', '运动户外', 'rent', '轻微使用', '', 10, 0.65, 0.7, 2, 'open', 12],
    ['G1017', 'U2002', '甜甜妈妈', '婴儿浴盆免费送', '母婴玩具', 'give', '轻微使用', '', 0, 0.42, -0.38, 1, 'open', 7],
    ['G1018', 'U2004', '阳台种菜', '宜家落地灯免费送', '家具家居', 'give', '几乎全新', '', 0, 0.25, 0.28, 1, 'open', 18]
  ];

  const defects = {
    G1001: '车轮有轻微磨损，刹车正常，扶手海绵有一处小破口。',
    G1005: '桌面右下角有一处烫痕，抽屉滑轨略紧，结构稳固不晃。',
    G1006: '手胶已更换过一次，拍框有一处掉漆，不影响使用。',
    G1008: '悬挂玩具少了两个，支架有一处变形，已用扎带加固。',
    G1009: '屏幕右上角有裂纹，电池不耐用，仅适合拆件或练手。',
    G1013: '琴颈有轻微弯曲，六弦有一根需更换，附带琴包和变调夹。',
    G1002: '',
    G1003: '',
    G1004: '',
    G1007: '',
    G1010: '',
    G1011: '拉杆有一处划痕，内衬干净，轮子顺滑。',
    G1012: '',
    G1014: '椅子气压杆略松，桌面有浅划痕。',
    G1015: '遥控器电池仓有轻微磨损，镜头无划痕。',
    G1016: '外帐有一处小补丁，支架齐全。',
    G1017: '',
    G1018: ''
  };

  const descs = {
    G1001: '孩子长大了用不上，一直放在阳台。整体很干净，折叠后不占地方，适合小区里遛娃用。',
    G1002: '都是正版绘本，孩子看完闲置了，适合3到6岁。打包出，不拆开单卖。',
    G1003: '买重复了，全新未拆封。适配10.2寸和10.9寸机型，颜色一个深灰一个浅蓝。',
    G1004: '自己叶插繁殖的，长势很好，带盆一起给。希望找个同样爱种花的邻居。',
    G1005: '搬家带不走，实木的很重，需要自提。小区门口有推车可以借。',
    G1006: '大学体育课买的，用得不多。想换一副乒乓球拍，最近迷上打球了。',
    G1007: '家里换了净水器，这个闲置了。功能完好，加热很快，已清洗消毒。',
    G1008: '宝宝不用了，已经和邻居换掉了。',
    G1009: '备用机，能开机能通话，屏幕裂了，已完成置换。',
    G1010: '朋友送的摆件，家里没地方放。',
    G1011: '出差用的，现在改用双肩包了。',
    G1012: '换了新手环，这个功能都正常，表带换过一次新的。',
    G1013: '大学买的，工作后没再弹过，希望找个能继续用它的邻居。',
    G1014: '已下架，不出了。',
    G1015: '投影仪闲置，支持 HDMI 和手机投屏，按天出租，需要提前一天预约。',
    G1016: '双人帐篷，防雨系数够用，周末露营可以租，附近小区自取。',
    G1017: '宝宝长大了用不上，已经清洗消毒，免费送给有需要的邻居。',
    G1018: '搬家带不走，灯罩完好，灯泡需要自备，免费自取。'
  };

  /* 租 / 送模式的核心字段（原型 swCore：取货地址 / 租用要求 / 计价单位） */
  const modeExtras = {
    G1015: { price_unit: '天', rent_req: '提前预约' },
    G1016: { price_unit: '天', rent_req: '需押金' },
    G1017: { pickup_addr: '5 栋 2 单元楼下储物柜' },
    G1018: { pickup_addr: '3 栋 1 单元门口' }
  };

  return rows.map(function (r) {
    const pos = at(r[9], r[10]);
    const id = r[0];
    const status = r[12];
    const createTime = ago(r[13] * HOUR);
    const auditStatus = status === 'pending_audit' ? config.AUDIT_STATUS.PENDING
      : status === 'rejected' ? config.AUDIT_STATUS.MACHINE_REJECT
        : config.AUDIT_STATUS.PASS;
    return {
      id: id,
      user_id: r[1],
      nickName: r[2],
      avatar: '',
      title: r[3],
      category: r[4],
      type: r[5],
      condition: r[6],
      exchange_for: r[7],
      price: r[8],
      price_unit: (modeExtras[id] && modeExtras[id].price_unit) || '',
      rent_req: (modeExtras[id] && modeExtras[id].rent_req) || '',
      pickup_addr: (modeExtras[id] && modeExtras[id].pickup_addr) || '',
      neg: r[5] === 'sale' ? '可协商' : '',
      note: '',
      description: descs[id] || '',
      defect: defects[id] || '',
      images: [],
      longitude: pos.longitude,
      latitude: pos.latitude,
      expose_radius: r[11],
      community_id: COMMUNITY,
      status: status,
      audit_status: auditStatus,
      audit_remark: status === 'rejected' ? '机器初审命中违禁词：仿真枪' : '',
      reject_reason: status === 'rejected' ? '涉及仿真枪械类物品，属于平台违禁发布范围，请勿再次发布。' : '',
      pause_flag: 0,
      apply_count: status === 'applying' ? 2 : status === 'negotiating' ? 1 : status === 'done' ? 1 : 0,
      view_count: 20 + (id.charCodeAt(4) % 7) * 13,
      favorite_count: id === 'G1001' ? 1 : 0,
      deal_time: status === 'done' ? createTime : 0,
      create_time: createTime,
      update_time: now
    };
  });
}

/* ================= 求物帖 ================= */
function buildWants() {
  // [id, user_id, nickName, title, want_type, category, offer_desc, max_price, dx, dy, radius, status, hours_ago]
  const rows = [
    ['W1001', 'U2001', '楼下老张', '求一台儿童自行车', 'exchange', '母婴玩具', '可用婴儿推车或儿童餐椅交换', 0, -0.35, 0.3, 2, 'valid', 5],
    ['W1002', 'U2002', '甜甜妈妈', '求小学生课外书', 'purchase', '图书文具', '', 60, 0.5, 0.45, 1, 'valid', 9],
    ['W1003', 'U2003', '数码爱好者', '求一把机械键盘', 'exchange', '数码电子', '可用平板保护壳、旧手机交换', 0, -0.85, 0.9, 2, 'negotiating', 26],
    ['W1004', 'U2005', '搬家清仓', '求一张四人餐桌', 'purchase', '家具家居', '', 300, 1.25, -1.15, 3, 'valid', 34],
    ['W1005', 'U1001', '邻居小王', '求一个小烤箱', 'purchase', '厨具餐具', '', 150, 0.1, 0.12, 2, 'valid', 4],
    ['W1006', 'U1001', '邻居小王', '求婴儿餐椅', 'exchange', '母婴玩具', '可用小米手环交换', 0, -0.15, 0.2, 2, 'pending_audit', 0.4]
  ];

  const descs = {
    W1001: '孩子四岁，想给他找一台12寸或14寸的儿童自行车，车况好就行，最好是邻居闲置的。',
    W1002: '家里孩子上小学三年级，想收一些课外读物，科普类和故事类都可以，按本计价。',
    W1003: '想要一把87键或104键的机械键盘，红轴茶轴都行，能用就好，可以拿闲置数码配件交换。',
    W1004: '刚搬来小区，缺一张餐桌，实木或岩板都可以，尺寸1.4米以上，需要自提。',
    W1005: '想找个20L左右的小烤箱，功能正常就行，可以当面验货后付款。',
    W1006: '宝宝开始吃辅食了，想收一台可折叠的婴儿餐椅，可以拿闲置手环交换。'
  };

  return rows.map(function (r) {
    const pos = at(r[8], r[9]);
    const id = r[0];
    const status = r[11];
    const createTime = ago(r[12] * HOUR);
    const auditStatus = status === 'pending_audit' ? config.AUDIT_STATUS.PENDING : config.AUDIT_STATUS.PASS;
    return {
      id: id,
      user_id: r[1],
      nickName: r[2],
      avatar: '',
      title: r[3],
      want_type: r[4],
      category: r[5],
      offer_desc: r[6],
      max_price: r[7],
      description: descs[id] || '',
      images: [],
      longitude: pos.longitude,
      latitude: pos.latitude,
      expose_radius: r[10],
      community_id: COMMUNITY,
      status: status,
      audit_status: auditStatus,
      audit_remark: '',
      reject_reason: '',
      pause_flag: 0,
      apply_count: status === 'negotiating' ? 1 : 0,
      view_count: 12 + (id.charCodeAt(4) % 5) * 9,
      favorite_count: id === 'W1001' ? 1 : 0,
      create_time: createTime,
      update_time: Date.now()
    };
  });
}

/* ================= 置换申请 ================= */
function buildApplies() {
  // [id, post_type, post_id, post_title, from, fromName, to, toName, status, message, hours_ago, session]
  const rows = [
    ['A1001', 'goods', 'G1005', '实木书桌1.2米', 'U1001', '邻居小王', 'U2005', '搬家清仓', 'pending', '书桌还在吗？我这周末可以上门自提。', 8, ''],
    ['A1002', 'goods', 'G1005', '实木书桌1.2米', 'U2006', '学生党', 'U2005', '搬家清仓', 'pending', '想要，能不能便宜点？', 5, ''],
    ['A1003', 'goods', 'G1006', '羽毛球拍一对', 'U2001', '楼下老张', 'U2006', '学生党', 'agreed', '我有一副乒乓球拍，九成新的，想跟你换。', 36, 'S1001'],
    ['A1004', 'goods', 'G1003', 'iPad保护壳两个', 'U1001', '邻居小王', 'U2003', '数码爱好者', 'rejected', '我有一套键帽想换你的保护壳。', 60, ''],
    ['A1005', 'want', 'W1003', '求一把机械键盘', 'U2004', '阳台种菜', 'U2003', '数码爱好者', 'agreed', '我有一把樱桃87键的，闲置半年，可以换。', 20, 'S1002'],
    ['A1006', 'want', 'W1002', '求小学生课外书', 'U1001', '邻居小王', 'U2002', '甜甜妈妈', 'pending', '家里有一批少儿科普，大概20本，可以按本算。', 12, ''],
    ['A1007', 'goods', 'G1008', '婴儿健身架', 'U1001', '邻居小王', 'U2002', '甜甜妈妈', 'done', '我有闲置的儿童玩具想换这个健身架。', 92, ''],
    ['A1008', 'goods', 'G1001', '折叠婴儿推车', 'U1001', '邻居小王', 'U2001', '楼下老张', 'canceled', '推车还在吗？', 70, ''],
    ['A1009', 'goods', 'G1009', '旧安卓手机', 'U1001', '邻居小王', 'U2003', '数码爱好者', 'done', '我有几根新数据线，换你这台旧手机拆件用。', 138, '']
  ];

  return rows.map(function (r) {
    const status = r[8];
    const createTime = ago(r[10] * HOUR);
    return {
      id: r[0],
      post_type: r[1],
      post_id: r[2],
      post_title: r[3],
      from_user_id: r[4],
      from_nickName: r[5],
      to_user_id: r[6],
      to_nickName: r[7],
      message: r[9],
      status: status,
      reject_reason: status === 'rejected' ? '已经和其他邻居约好了，不好意思。' : '',
      session_id: r[11],
      create_time: createTime,
      agree_time: status === 'agreed' || status === 'done' ? createTime + 2 * HOUR : 0,
      cancel_time: status === 'canceled' ? createTime + HOUR : 0,
      update_time: status === 'pending' ? createTime : createTime + 2 * HOUR
    };
  });
}

/* ================= 成交记录 ================= */
function buildRecords() {
  return [
    {
      id: 'R1001',
      apply_id: 'A1007',
      post_type: 'goods',
      post_id: 'G1008',
      post_title: '婴儿健身架',
      from_user_id: 'U1001',
      from_nickName: '邻居小王',
      to_user_id: 'U2002',
      to_nickName: '甜甜妈妈',
      community_id: COMMUNITY,
      deal_place: '小区南门快递柜旁',
      status: 'done',
      from_confirm: 1,
      to_confirm: 1,
      from_confirm_time: ago(90 * HOUR),
      to_confirm_time: ago(89 * HOUR),
      deal_time: ago(89 * HOUR),
      from_evaluated: 1,
      to_evaluated: 1,
      remark: '',
      create_time: ago(90 * HOUR),
      update_time: ago(89 * HOUR)
    },
    {
      id: 'R1002',
      apply_id: 'A1009',
      post_type: 'goods',
      post_id: 'G1009',
      post_title: '旧安卓手机',
      from_user_id: 'U1001',
      from_nickName: '邻居小王',
      to_user_id: 'U2003',
      to_nickName: '数码爱好者',
      community_id: COMMUNITY,
      deal_place: '小区中心花园凉亭',
      status: 'done',
      from_confirm: 1,
      to_confirm: 1,
      from_confirm_time: ago(136 * HOUR),
      to_confirm_time: ago(135 * HOUR),
      deal_time: ago(135 * HOUR),
      from_evaluated: 1,
      to_evaluated: 1,
      remark: '',
      create_time: ago(136 * HOUR),
      update_time: ago(135 * HOUR)
    }
  ];
}

/* ================= 评价 ================= */
function buildEvaluates() {
  return [
    {
      id: 'E1001', record_id: 'R1001', post_id: 'G1008', post_type: 'goods',
      from_user_id: 'U1001', from_nickName: '邻居小王', to_user_id: 'U2002',
      score: 5, tags: ['物品与描述一致', '守时'], content: '物品和描述完全一致，当面验货很顺利，邻居也很热情。',
      images: [], anonymous: 0, status: 'pass', audit_remark: '',
      create_time: ago(88 * HOUR), update_time: ago(88 * HOUR)
    },
    {
      id: 'E1002', record_id: 'R1001', post_id: 'G1008', post_type: 'goods',
      from_user_id: 'U2002', from_nickName: '甜甜妈妈', to_user_id: 'U1001',
      score: 5, tags: ['守时', '沟通顺畅'], content: '约好时间准时到，交换很愉快，推荐给其他邻居。',
      images: [], anonymous: 0, status: 'pass', audit_remark: '',
      create_time: ago(87 * HOUR), update_time: ago(87 * HOUR)
    },
    {
      id: 'E1003', record_id: 'R1002', post_id: 'G1009', post_type: 'goods',
      from_user_id: 'U1001', from_nickName: '邻居小王', to_user_id: 'U2003',
      score: 4, tags: ['物品与描述一致'], content: '屏幕裂纹比图片看起来更明显，不过提前说明了，可以接受。',
      images: [], anonymous: 0, status: 'pass', audit_remark: '',
      create_time: ago(134 * HOUR), update_time: ago(134 * HOUR)
    },
    {
      id: 'E1004', record_id: 'R1002', post_id: 'G1009', post_type: 'goods',
      from_user_id: 'U2003', from_nickName: '数码爱好者', to_user_id: 'U1001',
      score: 3, tags: ['沟通一般'], content: '面交时迟到了二十分钟，东西没问题。',
      images: [], anonymous: 0, status: 'pass', audit_remark: '',
      create_time: ago(133 * HOUR), update_time: ago(133 * HOUR)
    }
  ];
}

/* ================= 举报与管控 ================= */
function buildReports() {
  return [
    {
      id: 'RP1001', reporter_id: 'U1001', reporter_nickName: '邻居小王',
      target_type: 'goods', target_id: 'G1010', target_user_id: 'U2004',
      target_title: '仿真枪模型摆件', type: '违禁物品',
      description: '帖子图片里是仿真枪，这类物品不应该在邻里模块流转，担心吓到小孩。',
      images: [], session_id: '',
      status: 'handled', handler_id: 'U9001',
      handle_result: 'warn', handle_remark: '已核实属违禁发布范围，帖子已驳回并对发布人做一次警告。',
      evidence: '帖子标题命中违禁词库[contraband]：仿真枪',
      create_time: ago(48 * HOUR), handle_time: ago(45 * HOUR), update_time: ago(45 * HOUR)
    },
    {
      id: 'RP1002', reporter_id: 'U2002', reporter_nickName: '甜甜妈妈',
      target_type: 'goods', target_id: 'G1004', target_user_id: 'U2004',
      target_title: '多肉植物五盆', type: '广告刷屏',
      description: '同一个人一天发了好几条一样的内容，怀疑是商家在刷广告。',
      images: [], session_id: '',
      status: 'pending', handler_id: '', handle_result: '', handle_remark: '', evidence: '',
      create_time: ago(6 * HOUR), handle_time: 0, update_time: ago(6 * HOUR)
    }
  ];
}

function buildControls() {
  return [
    {
      id: 'CT1001', user_id: 'U2003', nickName: '数码爱好者',
      type: 'limit_publish', reason: '举报核实：帖子描述与实物不符，隐瞒屏幕裂纹程度',
      report_id: 'RP9001', operator_id: 'U9001',
      start_time: ago(20 * DAY), end_time: ago(13 * DAY),
      status: 'released', release_time: ago(13 * DAY), release_operator_id: 'U9001',
      release_remark: '限制期满自动解除，用户已补充瑕疵说明。',
      create_time: ago(20 * DAY), update_time: ago(13 * DAY)
    }
  ];
}

/* ================= IM 消息 ================= */
function buildMessages() {
  const t = ago(30 * HOUR);
  return [
    {
      id: 'M1001', session_id: 'S1001', post_type: 'goods', post_id: 'G1006', apply_id: 'A1003',
      from_user_id: 'system', to_user_id: '', type: 'system', content: '双方已就《羽毛球拍一对》达成置换意向，请约定公共区域当面验货，勿线上转账。',
      blocked: 0, block_reason: '', read_flag: 1, create_time: t, update_time: t
    },
    {
      id: 'M1002', session_id: 'S1001', post_type: 'goods', post_id: 'G1006', apply_id: 'A1003',
      from_user_id: 'U2001', to_user_id: 'U2006', type: 'text', content: '你好，球拍还在吗？',
      blocked: 0, block_reason: '', read_flag: 1, create_time: t + 5 * MIN, update_time: t + 5 * MIN
    },
    {
      id: 'M1003', session_id: 'S1001', post_type: 'goods', post_id: 'G1006', apply_id: 'A1003',
      from_user_id: 'U2006', to_user_id: 'U2001', type: 'text', content: '在的，随时可以面交。',
      blocked: 0, block_reason: '', read_flag: 1, create_time: t + 12 * MIN, update_time: t + 12 * MIN
    },
    {
      id: 'M1004', session_id: 'S1001', post_type: 'goods', post_id: 'G1006', apply_id: 'A1003',
      from_user_id: 'U2001', to_user_id: 'U2006', type: 'text', content: '加我微信 13812345678 方便联系',
      blocked: 1, block_reason: '命中引流规则：手机号', read_flag: 1, create_time: t + 20 * MIN, update_time: t + 20 * MIN
    },
    {
      id: 'M1005', session_id: 'S1001', post_type: 'goods', post_id: 'G1006', apply_id: 'A1003',
      from_user_id: 'U2006', to_user_id: 'U2001', type: 'text', content: '周末下午小区南门见？我带球拍过去。',
      blocked: 0, block_reason: '', read_flag: 0, create_time: t + 40 * MIN, update_time: t + 40 * MIN
    },
    {
      id: 'M1006', session_id: 'S1002', post_type: 'want', post_id: 'W1003', apply_id: 'A1005',
      from_user_id: 'system', to_user_id: '', type: 'system', content: '双方已就《求一把机械键盘》达成置换意向，请约定公共区域当面验货，勿线上转账。',
      blocked: 0, block_reason: '', read_flag: 1, create_time: ago(18 * HOUR), update_time: ago(18 * HOUR)
    },
    {
      id: 'M1007', session_id: 'S1002', post_type: 'want', post_id: 'W1003', apply_id: 'A1005',
      from_user_id: 'U2004', to_user_id: 'U2003', type: 'text', content: '我那把是樱桃87键红轴，用了半年，配件齐全。',
      blocked: 0, block_reason: '', read_flag: 1, create_time: ago(17 * HOUR), update_time: ago(17 * HOUR)
    },
    {
      id: 'M1008', session_id: 'S1002', post_type: 'want', post_id: 'W1003', apply_id: 'A1005',
      from_user_id: 'U2003', to_user_id: 'U2004', type: 'text', content: '可以，那我用两个保护壳加一根数据线换，行吗？',
      blocked: 0, block_reason: '', read_flag: 0, create_time: ago(16 * HOUR), update_time: ago(16 * HOUR)
    }
  ];
}

/* ================= P6 非申请类会话（convs） ================= */

/**
 * 会话 id 与 cloudfunctions/msg/chat.js ensureConv 同款确定性规则：
 * 双人会话 'CV_' + kind + '_' + [uidA, uidB].sort().join('_')；sys 会话 'CV_sys_' + uid。
 * 状态数组（pinned_by/muted_by/deleted_by/forced_unread）按用户维度维护，
 * 与云数据库 convs 集合字段一一对应（docs/cloud-collections.md §2.5）。
 */
function buildConvs() {
  return [
    {
      id: 'CV_dazi_U1001_U2001', kind: 'dazi', members: ['U1001', 'U2001'], ref_id: 'DZ1001',
      pinned_by: ['U1001'], muted_by: [], deleted_by: [], forced_unread: [],
      create_time: ago(26 * HOUR), update_time: ago(2 * HOUR)
    },
    {
      id: 'CV_greet_U1001_U2002', kind: 'greet', members: ['U1001', 'U2002'], ref_id: '',
      pinned_by: [], muted_by: ['U1001'], deleted_by: [], forced_unread: [],
      create_time: ago(3 * DAY), update_time: ago(28 * HOUR)
    },
    {
      id: 'CV_sys_U1001', kind: 'sys', members: ['U1001'], ref_id: '',
      pinned_by: [], muted_by: [], deleted_by: [], forced_unread: [],
      create_time: ago(5 * DAY), update_time: ago(30 * HOUR)
    }
  ];
}

/** convs 会话的消息种子（post_type/post_id/apply_id 为空串，与申请派生消息区分） */
function buildConvMessages() {
  return [
    {
      id: 'M2001', session_id: 'CV_dazi_U1001_U2001', post_type: '', post_id: '', apply_id: '',
      from_user_id: 'U2001', to_user_id: 'U1001', type: 'text', content: '兄弟周三晚上别忘了，我带新球。',
      blocked: 0, block_reason: '', read_flag: 0, create_time: ago(2 * HOUR), update_time: ago(2 * HOUR)
    },
    {
      id: 'M2002', session_id: 'CV_greet_U1001_U2002', post_type: '', post_id: '', apply_id: '',
      from_user_id: 'U2002', to_user_id: 'U1001', type: 'text', content: '来拿番茄呀，给你留了一盒。',
      blocked: 0, block_reason: '', read_flag: 1, create_time: ago(28 * HOUR), update_time: ago(28 * HOUR)
    },
    {
      id: 'M2003', session_id: 'CV_greet_U1001_U2002', post_type: '', post_id: '', apply_id: '',
      from_user_id: 'U1001', to_user_id: 'U2002', type: 'text', content: '好嘞，周末过去，谢谢你呀！',
      blocked: 0, block_reason: '', read_flag: 1, create_time: ago(27 * HOUR), update_time: ago(27 * HOUR)
    },
    {
      id: 'M2004', session_id: 'CV_sys_U1001', post_type: '', post_id: '', apply_id: '',
      from_user_id: 'system', to_user_id: 'U1001', type: 'text', content: '你发布的动态已通过审核。',
      blocked: 0, block_reason: '', read_flag: 1, create_time: ago(30 * HOUR), update_time: ago(30 * HOUR)
    },
    {
      id: 'M2005', session_id: 'CV_sys_U1001', post_type: '', post_id: '', apply_id: '',
      from_user_id: 'system', to_user_id: 'U1001', type: 'text', content: '你提供的「周边信息」已核实发布，+5 柚币已到账。',
      blocked: 0, block_reason: '', read_flag: 0, create_time: ago(50 * MIN), update_time: ago(50 * MIN)
    }
  ];
}

/* ================= 收藏 ================= */
function buildFavorites() {
  return [
    { id: 'F1001', user_id: 'U1001', post_type: 'goods', post_id: 'G1001', create_time: ago(2 * HOUR), update_time: ago(2 * HOUR) },
    { id: 'F1002', user_id: 'U1001', post_type: 'want', post_id: 'W1001', create_time: ago(4 * HOUR), update_time: ago(4 * HOUR) }
  ];
}

/* ================= 配置 ================= */
function buildConfigs() {
  return config.DEFAULT_CONFIG.map(function (c, i) {
    return {
      id: 'CF' + (1001 + i),
      config_key: c.config_key,
      config_value: c.config_value,
      remark: c.remark,
      create_time: ago(60 * DAY),
      update_time: ago(60 * DAY)
    };
  });
}

/* ================= 小区主数据（P3 起入库，读侧仍走 seed.COMMUNITIES 常量） ================= */
function buildCommunities() {
  return COMMUNITIES.map(function (c) {
    return Object.assign({}, c, { create_time: ago(90 * DAY), update_time: ago(90 * DAY) });
  });
}

/* ================= 轮播位（P3，banners 集合） ================= */
/** 字段对齐 cloudfunctions/banner/banner.js 行结构；原型：需求文档/index1.html bannerHome 4 条 */
function buildBanners() {
  return [
    {
      id: 'BNR1001', pos: 'home', title: '邻里置换周开始啦', sub: '闲置好物换个遍，柚币拿到手软',
      images: [],
      type: 'page', url: '/pages/swap-index/swap-index', video: '', sort: 1, status: 'online', comms: [],
      create_time: ago(2 * DAY), update_time: ago(2 * DAY)
    },
    {
      id: 'BNR1002', pos: 'home', title: '小区花园改造征求意见', sub: '街道办委托物业收集邻里意见',
      images: [],
      type: 'none', url: '', video: '', sort: 2, status: 'online', comms: [],
      create_time: ago(3 * DAY), update_time: ago(3 * DAY)
    },
    {
      id: 'BNR1003', pos: 'home', title: '柚币商城上新', sub: '环保帆布袋 15 柚币限量兑换',
      images: [],
      type: 'page', url: '/pages/exchange/exchange', video: '', sort: 3, status: 'online', comms: [],
      create_time: ago(5 * DAY), update_time: ago(5 * DAY)
    },
    {
      id: 'BNR1004', pos: 'swap', title: '置换发布得柚币', sub: '完成一次置换，积极响应的邻居可获柚币奖励',
      images: [],
      type: 'none', url: '', video: '', sort: 1, status: 'online', comms: [],
      create_time: ago(4 * DAY), update_time: ago(4 * DAY)
    },
    {
      id: 'BNR1005', pos: 'dazi', title: '【公益课】中学英语提分 · 宋老师',
      sub: '本周日 15:00 · 社区服务中心三楼 · 免费',
      images: [],
      type: 'page', url: '/pages/dazi-detail/dazi-detail?id=DZ1001', video: '', sort: 1, status: 'online', comms: [],
      create_time: ago(2 * DAY), update_time: ago(2 * DAY)
    },
    {
      id: 'BNR1006', pos: 'dazi', title: '【公益课】周三晚社区瑜伽公开课',
      sub: '每周三 19:00 · 零基础可参加，自带瑜伽垫',
      images: [],
      type: 'page', url: '/pages/dazi-detail/dazi-detail?id=DZ1002', video: '', sort: 2, status: 'online', comms: [],
      create_time: ago(3 * DAY), update_time: ago(3 * DAY)
    }
  ];
}

/* ================= 社区资讯（P3，news 集合） ================= */
/**
 * 字段对齐 cloudfunctions/news/news.js 行结构；7 分类各 ≥2 条，覆盖 homeNewsSec 横滑与 news 页分组。
 * status 只有 published（用户投稿 pending / 管理端 draft 由链路自产生，种子只铺可读内容）。
 * 位置字段供 news-detail「一键导航」使用，坐标沿用 at() 生成。
 */
function buildNews() {
  // [id, cat, title, source, address, dx, dy, hours_ago]
  const rows = [
    ['N1001', '商家', '南门生鲜超市周三会员日', '商家发布', '永宁门里南大街底商', 0.2, 0.1, 5],
    ['N1002', '商家', '小区西门便利店夜间延时营业', '商家发布', '太和广场西门 · 东柳巷', -0.4, -0.2, 26],
    ['N1003', '街道', '周末社区义诊进小区', '街道发布', '太和广场中心广场', 0, 0, 9],
    ['N1004', '街道', '碑林街道旧物回收日活动', '街道发布', '湘子庙街南门集散点', 0.5, 0.4, 33],
    ['N1005', '物业', '本周三小区停水检修通知', '物业发布', '太和广场全小区', 0, 0, 2],
    ['N1006', '物业', '地下车库消防月检安排', '物业发布', '太和广场 B1 车库', 0, 0, 50],
    ['N1007', '政府', '2026 年城乡居民医保缴费开始', '政务转发', '碑林街道便民服务中心', 1.2, 0.8, 72],
    ['N1008', '政府', '养犬登记年检办理指引', '政务转发', '南大街派出所', 1.5, -1.0, 120],
    ['N1009', '停车场', '小区北门立体车库投入使用', '物业发布', '太和广场北门', 0.3, 0.35, 16],
    ['N1010', '停车场', '访客车辆错峰停放提示', '物业发布', '太和广场 B2 车库', 0, 0, 60],
    ['N1011', '公厕', '中心花园公厕完成无障碍改造', '街道发布', '太和广场中心花园西侧', 0.05, -0.05, 44],
    ['N1012', '公厕', '南门公厕增设母婴设施', '街道发布', '太和广场南门内侧', 0.1, -0.15, 90],
    ['N1013', '加油站', '太华路加油站周二满减', '商家发布', '太华路加油站', 2.2, 1.5, 20],
    ['N1014', '加油站', '附近充电桩分布图更新', '邻居提供', '建国路东充电站', 1.6, -1.4, 66]
  ];
  const descs = {
    N1001: '每周三会员日，蔬果全场九折，凭小区门禁卡再送一枚鸡蛋。营业时间 7:00-22:00，缺货可门店预订。',
    N1002: '应上班族需求，本周起便利店延时至 24:00，关东煮与鲜食同步补货，欢迎错峰选购。',
    N1003: '本周六上午街道卫生服务中心进社区义诊，含血压血糖检测与内科咨询，60 岁以上优先，免预约。',
    N1004: '每月最后一个周六为旧物回收日，可交投旧衣物、小家电与废纸，按重量兑换生活用品。',
    N1005: '周三 9:00-15:00 全小区停水检修管网，请提前储水；15:00 后恢复，如延期将另行通知。',
    N1006: '本周四上午对地下车库消防栓与喷淋系统例行检查，检查期间部分车位临时封闭，请配合挪车。',
    N1007: '本年度城乡居民医保缴费已开始，可通过陕西医保小程序办理，困难群体资助政策同步生效，详情见街道公告栏。',
    N1008: '养犬登记年检工作开始，请携带犬证与免疫证明到辖区派出所办理，新养犬家庭需先完成登记。',
    N1009: '北门立体车库试运行，新增车位 96 个，业主包月与访客临停同步开放，首两小时临停免费。',
    N1010: '工作日 18:00-21:00 为访客车辆高峰，请访客优先停 B2 车库负二层，地面车位保留给搬家用车。',
    N1011: '中心花园公厕完成无障碍改造，新增坡道、扶手与紧急呼叫按钮，母婴室与第三卫生间同步启用。',
    N1012: '南门公厕增设母婴护理台与温奶器，开放时间与公园同步（6:00-22:00），夜间请使用南门商超公厕。',
    N1013: '每周二加油满 200 减 15，持加油卡另享折扣，加油站提供免费洗车与胎压检测，高峰请排队。',
    N1014: '邻居实测整理了小区 3 公里内充电桩分布：快充集中在建国路东侧，慢充见各商场地下车库。'
  };
  /* 商家营业时间：详情页与列表「已休息」状态按此计算 */
  const hoursMap = { N1001: '7:00-22:00', N1002: '6:00-24:00' };
  return rows.map(function (r) {
    const pos = at(r[5], r[6]);
    const content = descs[r[0]] || '';
    return {
      id: r[0],
      cat: r[1],
      title: r[2],
      summary: content.slice(0, 40),
      content: content,
      source: r[3],
      hours: hoursMap[r[0]] || '',
      cover: '',
      images: [],
      address: r[4],
      longitude: pos.longitude,
      latitude: pos.latitude,
      user_id: r[1] === '邻居提供' ? 'U1001' : 'U9001',
      nickName: r[1] === '邻居提供' ? '邻居小王' : '物业管理员',
      status: 'published',
      audit_status: 'pass',
      reject_reason: '',
      comms: [],
      view_count: 10 + (r[0].charCodeAt(4) % 7) * 6,
      create_time: ago(r[7] * HOUR),
      update_time: ago(r[7] * HOUR)
    };
  });
}

/* ================= 小区新鲜事（P3，feeds 集合） ================= */
/**
 * 字段对齐 cloudfunctions/post/feed.js 行结构（role/verified 为发布时身份快照）。
 * 8 条覆盖 FEED_CATS 主要分类；个别帖预置点赞与评论，验证列表渲染与互动链路。
 */
function buildFeeds() {
  // [id, user_id, nickName, cat, content, hours_ago, likedBy, comments, like_count, view_count]
  const rows = [
    ['F1001', 'U2002', '甜甜妈妈', '亲子', '小区遛娃搭子群又添了三位妈妈，周三上午中心花园见，欢迎带娃来玩～', 3, ['U1001'], [['U1001', '邻居小王', '已到花园，带了两桶泡泡机']], 1, 26],
    ['F1002', 'U2004', '阳台种菜', '美食', '自种的小番茄熟了第一茬，酸甜味特别浓，明早放两筐在单元门口，邻居自取。', 8, ['U2001', 'U2002'], [], 2, 41],
    ['F1003', 'U2001', '楼下老张', '公益', '南门旧衣回收箱满了还没清运，物业说这周五来收，大家先放驿站旁临时筐里。', 12, [], [], 0, 18],
    ['F1004', 'U2003', '数码爱好者', '数码', '谁家路由器信号差？我用闲置的旧路由做了个 Mesh 组网方案，成本零元，欢迎交流。', 20, ['U1006'], [['U1006', '学生党', '求方案细节！我家正好两个旧路由']], 1, 33],
    ['F1005', 'U2005', '搬家清仓', '家居', '搬家倒计时一周，剩余的挂钩、置物架陆续挂到置换区了，一分钱不收只换柚币故事。', 26, [], [], 0, 15],
    ['F1006', 'U2006', '学生党', '健身', '晚上八点小区西门羽毛球约起，缺一位双打搭子，水平不限来就行！', 30, ['U2001'], [], 1, 22],
    ['F1007', 'U2002', '甜甜妈妈', '宠物', '流浪猫「橘子」绝育归来，恢复得很好，感谢捐猫粮的几位邻居，附康复照三张。', 40, ['U1001', 'U2004', 'U2006'], [['U1004', '阳台种菜', '橘子胖了一圈，好养活']], 3, 52],
    ['F1008', 'U2004', '阳台种菜', '美食', '楼下的南瓜藤爬到我家阳台了，两家商量好各收一半，邻里版「共享菜园」成立。', 55, [], [], 0, 19]
  ];
  return rows.map(function (r) {
    const createTime = ago(r[5] * HOUR);
    const comments = (r[7] || []).map(function (c, i) {
      return {
        id: 'FCMT' + r[0].substr(1) + '-' + (i + 1),
        user_id: c[0],
        nickName: c[1],
        avatar: '',
        content: c[2],
        create_time: createTime + (i + 1) * 20 * MIN
      };
    });
    return {
      id: r[0],
      user_id: r[1],
      nickName: r[2],
      avatar: '',
      role: 'user',
      verified: 1,
      content: r[4],
      images: [],
      cat: r[3],
      like_count: r[8],
      liked_by: r[6],
      comments: comments,
      comment_count: comments.length,
      view_count: r[9],
      status: 'online',
      audit_status: 'pass',
      reject_reason: '',
      comms: [COMMUNITY],
      create_time: createTime,
      update_time: createTime
    };
  });
}

/* ================= 柚币礼品（P3，gifts 集合） ================= */
/** 字段对齐 coin 云函数 exchange 所用（name/coin/stock/status）+ 卡片展示；原型：giftData 4 条 */
function buildGifts() {
  return [
    {
      id: 'GIFT1001', name: '环保帆布袋', coin: 15, stock: 40, sort: 1, status: 'online',
      desc: '加厚帆布，印社区 LOGO', cover: '',
      create_time: ago(20 * DAY), update_time: ago(20 * DAY)
    },
    {
      id: 'GIFT1002', name: '洗衣液 2kg', coin: 30, stock: 25, sort: 2, status: 'online',
      desc: '中性温和，母婴可用', cover: '',
      create_time: ago(20 * DAY), update_time: ago(20 * DAY)
    },
    {
      id: 'GIFT1003', name: '抽纸整箱 24 包', coin: 45, stock: 12, sort: 3, status: 'online',
      desc: '四层加厚，整箱自提', cover: '',
      create_time: ago(18 * DAY), update_time: ago(18 * DAY)
    },
    {
      id: 'GIFT1004', name: '小区停车券 ×2', coin: 60, stock: 6, sort: 4, status: 'online',
      desc: '访客临停 2 小时 ×2 张', cover: '',
      create_time: ago(15 * DAY), update_time: ago(15 * DAY)
    }
  ];
}

/* ================= 柚币流水（P3，coin_logs 集合） ================= */
/**
 * V2-plan.2 D6 口径重塑：成交奖励只发响应方（apply.from_user_id，respond_success +15），
 * 发布方不加分；rule 字段与规则引擎 applyDelta 落库格式一致，供后台柚币配置聚合与查重。
 * 与 users.coins 种子值因果一致（U1001 = 30+30+15+15 = 90）；rank 只统计 delta>0。
 * U8001/U8002 为水军样本流水：金额足以进榜但被 coin.rank 的 isFake 剔除逻辑挡下。
 */
function buildCoinLogs() {
  return [
    {
      id: 'CL1001', user_id: 'U1001', delta: 30, reason: '邀请成功', type: 'reward', rule: 'invite_success',
      ref_id: 'invite_U2006', balance_after: 30, create_time: ago(9 * DAY), update_time: ago(9 * DAY)
    },
    {
      id: 'CL1002', user_id: 'U1001', delta: 30, reason: '邀请成功', type: 'reward', rule: 'invite_success',
      ref_id: 'invite_U2005', balance_after: 60, create_time: ago(6 * DAY), update_time: ago(6 * DAY)
    },
    {
      id: 'CL1003', user_id: 'U1001', delta: 15, reason: '积极响应成功', type: 'reward', rule: 'respond_success',
      ref_id: 'R1002', balance_after: 75, create_time: ago(135 * HOUR), update_time: ago(135 * HOUR)
    },
    {
      id: 'CL1004', user_id: 'U1001', delta: 15, reason: '积极响应成功', type: 'reward', rule: 'respond_success',
      ref_id: 'R1001', balance_after: 90, create_time: ago(89 * HOUR), update_time: ago(89 * HOUR)
    },
    {
      id: 'CL1005', user_id: 'U8001', delta: 20, reason: '连续7天活跃激励', type: 'reward', rule: 'active7',
      ref_id: 'active7_' + dateAgo(13), balance_after: 20, create_time: ago(13 * DAY), update_time: ago(13 * DAY)
    },
    {
      id: 'CL1006', user_id: 'U8001', delta: 20, reason: '连续7天活跃激励', type: 'reward', rule: 'active7',
      ref_id: 'active7_' + dateAgo(6), balance_after: 40, create_time: ago(6 * DAY), update_time: ago(6 * DAY)
    },
    {
      id: 'CL1007', user_id: 'U8002', delta: 30, reason: '邀请成功', type: 'reward', rule: 'invite_success',
      ref_id: 'invite_U8098', balance_after: 30, create_time: ago(10 * DAY), update_time: ago(10 * DAY)
    },
    {
      id: 'CL1008', user_id: 'U8002', delta: 2, reason: '每日登录', type: 'reward', rule: 'daily_login',
      ref_id: 'daily_login_' + dateAgo(2), balance_after: 32, create_time: ago(2 * DAY), update_time: ago(2 * DAY)
    }
  ];
}

/* ================= 邀请裂变（V2-plan.2，invites/shares/referrals 集合） ================= */
/**
 * 字段与 cloudfunctions/invite/invite.js 行结构一致；归因主键 to_openid 在 mock 世界存
 * mock 用户 id（与 adapters/mock/invite.js 的约定一致）。计数因果一致：
 *   IV1001 reg_count=2 ↔ RF1001/RF1002；IV1002 reg_count=3 ↔ RF1004~RF1006；
 *   SH1001 reg_count=0 ↔ RF1003 为「已打开 · 待注册」样本。
 */
function buildInvites() {
  return [
    {
      id: 'IV1001', type: 'user', name: '邻居小王 的专属码', code: 'YAMWANG8', owner_user_id: 'U1001',
      open_count: 12, reg_count: 2, enabled: true, create_time: ago(20 * DAY), update_time: ago(6 * DAY)
    },
    {
      id: 'IV1002', type: 'channel', name: '社区公告栏投放', code: 'GONGGAO2', owner_user_id: '',
      open_count: 45, reg_count: 3, enabled: true, create_time: ago(25 * DAY), update_time: ago(1 * DAY)
    }
  ];
}

function buildShares() {
  return [
    {
      id: 'SH1001', page: '/pages/swap-goods-detail/swap-goods-detail?id=G1003', title: 'iPad保护壳两个，置换优先',
      sharer_user_id: 'U2003', view_count: 6, reg_count: 0,
      create_time: ago(3 * DAY), update_time: ago(5 * HOUR)
    }
  ];
}

function buildReferrals() {
  return [
    {
      id: 'RF1001', to_openid: 'U2005', via_type: 'invite', via_id: 'IV1001', reg: 1,
      reg_time: ago(6 * DAY), create_time: ago(6 * DAY + 2 * HOUR), update_time: ago(6 * DAY)
    },
    {
      id: 'RF1002', to_openid: 'U2006', via_type: 'invite', via_id: 'IV1001', reg: 1,
      reg_time: ago(9 * DAY), create_time: ago(9 * DAY + 2 * HOUR), update_time: ago(9 * DAY)
    },
    {
      id: 'RF1003', to_openid: 'U2004', via_type: 'share', via_id: 'SH1001', reg: 0,
      reg_time: 0, create_time: ago(5 * HOUR), update_time: ago(5 * HOUR)
    },
    {
      id: 'RF1004', to_openid: 'U2001', via_type: 'invite', via_id: 'IV1002', reg: 1,
      reg_time: ago(20 * DAY), create_time: ago(20 * DAY + 3 * HOUR), update_time: ago(20 * DAY)
    },
    {
      id: 'RF1005', to_openid: 'U2002', via_type: 'invite', via_id: 'IV1002', reg: 1,
      reg_time: ago(15 * DAY), create_time: ago(15 * DAY + 3 * HOUR), update_time: ago(15 * DAY)
    },
    {
      id: 'RF1006', to_openid: 'U2003', via_type: 'invite', via_id: 'IV1002', reg: 1,
      reg_time: ago(12 * DAY), create_time: ago(12 * DAY + 3 * HOUR), update_time: ago(12 * DAY)
    }
  ];
}

/* ================= 关注关系（P3，follows 集合） ================= */
function buildFollows() {
  return [
    {
      id: 'FLW1001', follower_id: 'U1001', follower_nickName: '邻居小王',
      following_id: 'U2004', following_nickName: '阳台种菜',
      create_time: ago(6 * HOUR), update_time: ago(6 * HOUR)
    },
    {
      id: 'FLW1002', follower_id: 'U1001', follower_nickName: '邻居小王',
      following_id: 'U2002', following_nickName: '甜甜妈妈',
      create_time: ago(2 * DAY), update_time: ago(2 * DAY)
    },
    {
      id: 'FLW1003', follower_id: 'U2006', follower_nickName: '学生党',
      following_id: 'U2003', following_nickName: '数码爱好者',
      create_time: ago(3 * DAY), update_time: ago(3 * DAY)
    },
    {
      id: 'FLW1004', follower_id: 'U2003', follower_nickName: '数码爱好者',
      following_id: 'U1001', following_nickName: '邻居小王',
      create_time: ago(4 * DAY), update_time: ago(4 * DAY)
    },
    {
      id: 'FLW1005', follower_id: 'U2005', follower_nickName: '搬家清仓',
      following_id: 'U1001', following_nickName: '邻居小王',
      create_time: ago(5 * DAY), update_time: ago(5 * DAY)
    }
  ];
}

/* ================= 找搭子帖（P5，dazi_posts 集合） ================= */
/**
 * 字段对齐 cloudfunctions/dazi/dazi.js 行结构；原型：需求文档/index1.html daziData。
 * 全部 online（pending/rejected 由链路自产生）；置顶官方 2 条挂物业管理员（official 标签呈现「官方公益」，
 * 不虚构「柚安觅官方」账号）；相对时间避免落在统计窗口外。
 * 分类覆盖 DAZI_CATS 前 5 项，「拼车出行/其他」留空态（冒烟与页面空态文案验证依赖）。
 * 时间/人数上限/地点/费用等组局字段按 dev-plan-v2 P5 降级约束不存在。
 */
function buildDaziPosts() {
  // [id, user_id, nickName, cat, title, description, top, official, view_count, hours_ago]
  const rows = [
    ['DZ1001', 'U9001', '物业管理员', '学习备考', '【公益课】中学生英语提分技巧 · 宋老师',
      '针对初一至初三：中考英语阅读与完形提分技巧、作文高分模板、常见失分点拆解。家长可陪同，现场发放讲义，自带笔记本即可。本周日 15:00-16:30 社区服务中心三楼报告厅，免费参加。',
      1, 1, 42, 30],
    ['DZ1002', 'U9001', '物业管理员', '运动健身', '【公益课】周三晚社区瑜伽公开课',
      '柚安觅联合街道办开设的公益课程，专业老师带队，零基础可参加，自带瑜伽垫。每周三 19:00 社区服务中心二楼。',
      1, 1, 35, 50],
    ['DZ1003', 'U2001', '楼下老张', '运动健身', '周三晚羽毛球局 · 缺2人',
      '中等强度，自带球拍，新手友好。打完可以一起撸串。', 0, 0, 18, 4],
    ['DZ1004', 'U2002', '甜甜妈妈', '遛娃亲子', '周末遛娃小分队 · 中央草坪野餐',
      '带2-5岁娃的邻居一起野餐，各家带点吃的分享。', 0, 0, 12, 9],
    ['DZ1005', 'U2006', '学生党', '饭搭子', '周五火锅搭子！新开的那家潮汕牛肉',
      '就馋这口，限4人，能吃的来。', 0, 0, 8, 20],
    ['DZ1006', 'U1001', '邻居小王', '学习备考', '考公自习搭子 · 图书馆早鸟位',
      '互相监督打卡，迟到请喝奶茶。', 0, 0, 15, 45],
    ['DZ1007', 'U2004', '阳台种菜', '宠物', '遛狗小队 · 每天晚7点集合',
      '狗狗社交+主人社交，欢迎中小型犬。', 0, 0, 22, 70]
  ];
  return rows.map(function (r) {
    const createTime = ago(r[9] * HOUR);
    return {
      id: r[0],
      user_id: r[1],
      nickName: r[2],
      avatar: '',
      title: r[4],
      cat: r[3],
      description: r[5],
      images: [],
      top: r[6],
      official: r[7],
      status: 'online',
      audit_status: 'pass',
      reject_reason: '',
      comms: [COMMUNITY],
      view_count: r[8],
      comment_count: 0,
      create_time: createTime,
      update_time: createTime
    };
  });
}

/* ================= 找搭子评论（P5，dazi_comments 集合） ================= */
/**
 * 独立表（区别于 feeds 内嵌评论）。入参为 buildDaziPosts() 的结果：
 * 评论时间 = 帖发布时间 + 分钟偏移（保证时间正序的对话感），
 * comment_count 在此写回帖行（两侧因果一致，与 dazi.comment 的 inc 同构）。
 */
function buildDaziComments(posts) {
  const byId = {};
  (posts || []).forEach(function (p) { byId[p.id] = p; });
  // [post_id, [[user_id, nickName, content, mins_after_post]]]
  const groups = [
    ['DZ1001', [
      ['U1001', '邻居小王', '请问家长可以旁听吗？想给孩子报个名。', 35],
      ['U2002', '甜甜妈妈', '已报名，周日准时到！', 80],
      ['U9001', '物业管理员', '可以旁听，现场座位先到先得。', 120]
    ]],
    ['DZ1003', [
      ['U2006', '学生党', '带我一个，正好周三没课！', 30],
      ['U1001', '邻居小王', '+1，我也去。', 65]
    ]],
    ['DZ1007', [
      ['U2002', '甜甜妈妈', '小型泰迪可以加入吗？', 45]
    ]]
  ];
  const list = [];
  groups.forEach(function (g) {
    const post = byId[g[0]];
    if (!post) { throw new Error('seed dazi 评论指向不存在的帖子：' + g[0]); }
    g[1].forEach(function (c, i) {
      const t = post.create_time + c[3] * MIN;
      list.push({
        id: 'DCMT' + g[0].substr(2) + '-' + (i + 1),
        post_id: g[0],
        user_id: c[0],
        nickName: c[1],
        avatar: '',
        content: c[2],
        status: 'online',
        create_time: t,
        update_time: t
      });
    });
    post.comment_count = g[1].length;
  });
  return list;
}

/** 全量写入种子数据 */
function install() {
  const T = db.TABLE;
  db.seed(T.USER, buildUsers());
  db.seed(T.GOODS, buildGoods());
  db.seed(T.WANT, buildWants());
  db.seed(T.APPLY, buildApplies());
  db.seed(T.RECORD, buildRecords());
  db.seed(T.EVALUATE, buildEvaluates());
  db.seed(T.REPORT, buildReports());
  db.seed(T.CONTROL, buildControls());
  db.seed(T.MESSAGE, buildMessages().concat(buildConvMessages()));
  db.seed(T.CONV, buildConvs());
  db.seed(T.FAVORITE, buildFavorites());
  db.seed(T.CONFIG, buildConfigs());
  db.seed(T.COMMUNITY, buildCommunities());
  db.seed(T.BANNER, buildBanners());
  db.seed(T.NEWS, buildNews());
  db.seed(T.FEED, buildFeeds());
  db.seed(T.GIFT, buildGifts());
  db.seed(T.COIN_LOG, buildCoinLogs());
  db.seed(T.FOLLOW, buildFollows());
  db.seed(T.INVITE, buildInvites());
  db.seed(T.SHARE, buildShares());
  db.seed(T.REFERRAL, buildReferrals());
  const daziPosts = buildDaziPosts();
  db.seed(T.DAZI_POST, daziPosts);
  db.seed(T.DAZI_COMMENT, buildDaziComments(daziPosts));
  require('../core/storage').set('seed_version', SEED_VERSION);
}

/** 幂等初始化：版本不一致或表为空时重装 */
function ensure() {
  const storage = require('../core/storage');
  const ver = storage.get('seed_version', '');
  if (ver !== SEED_VERSION || db.all(db.TABLE.GOODS).length === 0) {
    install();
    return true;
  }
  return false;
}

/** 恢复出厂（我的页面「清空模块数据」） */
function reset() {
  db.clearAll();
  install();
}

module.exports = {
  SEED_VERSION: SEED_VERSION,
  CENTER: CENTER,
  COMMUNITY: COMMUNITY,
  COMMUNITIES: COMMUNITIES,
  install: install,
  ensure: ensure,
  reset: reset,
  at: at
};
