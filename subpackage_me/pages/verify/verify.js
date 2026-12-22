/**
 * 实名认证（P7，原型 verify L1087-1124；dev-plan-v2 §3 P7 + 风险 R7/R9）
 * 状态机（users.verify_status）：0=未提交 / 1=待审核（存量）/ 2=已通过 / 3=已驳回。
 * 前期自动审核：格式校验（含身份证强校验）通过即实名通过，不人工审核；
 * 人脸核验插件位（face_checked 由服务端写 0，二期接插件后置 1）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');
const cloud = require('../../../core/cloud');
const upload = require('../../../core/upload');
const action = require('../../../utils/action');

/**
 * 身份证号强校验（与 mock/cloud 适配层 isIdCard 同规则）：
 *  ① 18 位（末位 X/x）；
 *  ② 出生日期（第 7-14 位 YYYYMMDD）真实存在且不晚于今天（含闰年 2/29）；
 *  ③ 校验位 ISO 7064 MOD 11-2（加权和 mod 11 映射 10X98765432）。
 */
function isIdCard(v) {
  const s = String(v || '').trim().toUpperCase();
  if (!/^\d{17}[\dX]$/.test(s)) return false;
  const y = Number(s.substr(6, 4));
  const m = Number(s.substr(10, 2));
  const d = Number(s.substr(12, 2));
  if (m < 1 || m > 12) return false;
  const lastDay = new Date(y, m, 0).getDate();
  if (d < 1 || d > lastDay) return false;
  if (new Date(y, m - 1, d).getTime() > Date.now()) return false;
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const CHECK = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * W[i];
  return CHECK[sum % 11] === s[17];
}

/** 认证后你可以（原型 bonus 四条） */
const BONUS = [
  { icon: '🪪', title: '升级为「实名认证业主」', desc: '发布闲置、求物、找搭子与小区动态' },
  { icon: '🏅', title: '进入热心邻居榜', desc: '动态、成交、组局都会累积趣味标签' },
  { icon: '🤝', title: '邻居更信任你', desc: '动态与置换详情页展示「实名用户」标识' },
  { icon: '🎁', title: '可兑换柚币好物', desc: '实名后柚币兑换无需额外人工核验' }
];

Page({
  data: {
    /** none=未提交 / pending=审核中 / rejected=已驳回 / ok=已实名 */
    status: 'none',
    verifyRemark: '',
    bonus: BONUS,
    /** 认证凭证类型（仅作人工复核辅助，不影响格式校验流程） */
    docs: [
      { name: '水电物业缴费凭证', on: false },
      { name: '购房合同', on: false },
      { name: '租房合同', on: false },
      { name: '房主证明', on: false }
    ],
    uploaded: false,
    docPreview: '',
    tipText: config.TEXTS.verifyTip,
    rewardText: '+20',
    /** 认证奖励是否开启（coin.rules verify，后台可配；停用则只认证不发放） */
    rewardOn: true,

    realName: '',
    idCard: '',
    buildingRoom: '',

    /* 输入长度上限（config.LIMITS） */
    maxName: config.LIMITS.REAL_NAME_MAX,
    maxIdCard: config.LIMITS.ID_CARD_MAX,
    maxRoom: config.LIMITS.BUILDING_MAX,

    submitting: false
  },

  onShow: function () {
    const self = this;
    /* ⚠️ 必须等 bootstrap 就绪再读配置与登录态：登录用户缓存在本地 storage，
       只有 boot/ensure 里的 auth.init 才会恢复到内存 store。重编译或直接
       进入本页时若不 ensure，current() 为 null，已登录用户会被误弹回登录页。
       ensure 幂等：正常从 launch 进来时立即 resolve，无额外开销。 */
    services.bootstrap.ensure({}).then(function () {
      const texts = services.config.texts();
      self.setData({ tipText: texts.verifyTip });
      services.coin.rules().then(function (rr) {
        const r = rr && rr.ok && rr.data && rr.data.map && rr.data.map.verify;
        const d = r ? (Number(r.delta) || 0) : 20;
        const on = !!r && r.enabled !== false && d > 0;
        self.setData({ rewardOn: on, rewardText: on ? '+' + d : '0' });
      });
      self.loadState();
    });
  },

  /** 从本地登录态同步实名状态（submitVerify 成功后 service 层已 persistUser） */
  loadState: function () {
    const me = services.user.current();
    if (!me) {
      wx.navigateTo({ url: config.ROUTE.login });
      return;
    }
    const verifyOk = (me.verified !== 0 && me.verified !== '0')
      || Number(me.verify_status) === config.VERIFY_STATUS.PASSED;
    let status = 'none';
    if (verifyOk) status = 'ok';
    else if (Number(me.verify_status) === config.VERIFY_STATUS.PENDING) status = 'pending';
    else if (Number(me.verify_status) === config.VERIFY_STATUS.REJECTED) status = 'rejected';

    this.setData({
      status: status,
      verifyRemark: status === 'rejected' ? (me.verify_remark || '请核对认证信息后重新提交') : '',
      /* 驳回重填：带回上次提交的姓名/房号（证件号不回显原文） */
      realName: me.real_name || '',
      buildingRoom: me.building_room || ''
    });
  },

  /* ---------------- 表单 ---------------- */

  onName: function (e) { this.setData({ realName: e.detail.value }); },
  onIdCard: function (e) { this.setData({ idCard: e.detail.value }); },
  onRoom: function (e) { this.setData({ buildingRoom: e.detail.value }); },

  /** 凭证类型多选（仅前端选中态，提交仍走格式校验） */
  onDoc: function (e) {
    const v = e.currentTarget.dataset.v;
    const docs = this.data.docs.map(function (d) {
      return d.name === v ? { name: d.name, on: !d.on } : d;
    });
    this.setData({ docs: docs });
  },

  /** 上传凭证照片（复用 core/upload，与发布图片同链路） */
  onUpload: function () {
    const self = this;
    upload.pick(1, []).then(function (urls) {
      const url = (urls && urls[0]) || '';
      if (!url) return;
      self.setData({ uploaded: true, docPreview: url });
    }).catch(function () {});
  },

  /** 人脸核验插件位（R9）：一期未接插件，只做提示，face_checked 由服务端写 0 */
  onFace: function () {
    util.toast('人脸核验插件档期待确认，一期为自动审核（格式校验）');
  },

  onSubmit: function () {
    if (this.data.submitting) return;
    const p = {
      real_name: String(this.data.realName || '').trim(),
      id_card: String(this.data.idCard || '').trim(),
      building_room: String(this.data.buildingRoom || '').trim()
    };
    if (!p.real_name) return util.toast('请填写真实姓名');
    if (p.real_name.length > this.data.maxName) return util.toast('姓名过长');
    if (!isIdCard(p.id_card)) return util.toast('身份证号格式不正确');
    if (p.building_room.length > this.data.maxRoom) return util.toast('房号过长');

    this.setData({ submitting: true });
    const self = this;
    services.user.submitVerify(p).then(function (res) {
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '提交失败，请稍后重试');
        return;
      }
      /* verify_submit 事件流 + verify 行为流（双通道各记一次，user_actions 供活跃 panel） */
      cloud.track('verify_submit', { face: 0 });
      action.act('verify', 'user', (res.data && res.data.user_id) || '');
      util.toast(res.data && res.data.rewarded ? '实名认证已通过，+柚币已到账' : '实名认证已通过');
      self.loadState();
    }).catch(function () {
      self.setData({ submitting: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 稍后再说，先浏览（原型） */
  onBack: function () {
    wx.navigateBack();
  }
});
