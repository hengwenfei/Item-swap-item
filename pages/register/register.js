/**
 * 注册页（P2）：2 步注册流
 *   step0 手机号快捷登录（open-type=getPhoneNumber，一次授权直接登录，不发短信验证码）
 *   step2 选择小区（toggleComm：最少 1 个、最多 3 个）→ 开启邻里生活
 *
 * 关键规则：
 *  1. ⚠️ PRD 口径：注册完仍为 base（verified=0 不可发布），原型 finishReg 直接给
 *     owner 是错的；实名引导在发布拦截处体现，verify 页 P7 落地。
 *  2. 「注册即同意」：完成后调 agreeDisclaimer 落库留存（硬约束：勾选行为留痕）。
 *  3. 埋点 register_done 静默上报；完成后 reLaunch swap-index?guide=1 触发新手引导。
 *  4. 两条登录路径的号码可信来源不同，但都收敛到 services.user：
 *       · 一键取号 → loginByWechat({ code })，号码由微信服务端解密，客户端拿不到明文；
 *       · 验证码   → sendSmsCode(phone) 真发短信，loginByPhone({ phone, code }) 由服务端核对。
 *     「是否模拟环境」不在页面里猜，一律看 sendSmsCode 返回的 mock 字段。
 */
const services = require('../../services/index');
const cloud = require('../../core/cloud');
const util = require('../../core/util');
const config = require('../../core/config');
const share = require('../../utils/share');
const commPicker = require('../../utils/comm-picker');

const COUNTDOWN = 60;

Page({
  data: {
    step: 0,
    phone: '',
    phoneFocus: false,
    /** 邀请码（选填）：扫码/点分享链接进入自动带入，也可手填（V2-plan.2） */
    inviteCode: '',
    code: '',
    codeArr: ['', '', '', '', '', ''],
    codeFocus: false,
    counting: false,
    seconds: 0,
    /** 验证码请求在途（发送中）：与 counting 分开，失败时不该把用户锁在倒计时里 */
    sending: false,
    submitting: false,
    /** step2 小区检索态（列表/关键词/定位/分页），由 utils/comm-picker.js 维护 */
    comm: commPicker.defaults(),
    /** 定位检索半径，只用于 wxml 文案，值与 config.COMMUNITY.MAX_RADIUS_KM 同源 */
    locRadius: config.COMMUNITY.MAX_RADIUS_KM,
    selected: [],
    /** selected 的对象映射（id → true）：WXML 不支持 indexOf 等方法调用，勾选态只能查 map */
    checkedMap: {},
    max: config.LIMITS.MAX_COMMUNITIES,
    /** 协议勾选（审核合规）：默认不勾选，用户主动点选后才能登录 */
    agree: false
  },

  onLoad: function () {
    // 从 launch reLaunch 进入时 boot 已完成；ensure 幂等，直接进也保证适配层就绪
    services.bootstrap.ensure({});
    // 分享/渠道码进入：app.globalData.ref.inv 自动带入邀请码输入条
    const ref = (getApp().globalData && getApp().globalData.ref) || {};
    if (ref.inv) this.setData({ inviteCode: String(ref.inv) });
    // 小区主数据上万条，改按需检索：实例先建好，真正拉数据等进到 step2 再触发
    this._picker = commPicker.create(this);
  },

  onUnload: function () {
    this.stopTimer();
  },

  /** 触底翻页：小区列表是服务端分页，滚到底再取下一页 */
  onReachBottom: function () {
    if (this.data.step === 2 && this._picker) this._picker.loadMore();
  },

  /* ---------------- step0：登录 + 手机号 ---------------- */

  /** 协议勾选（审核合规）：默认不勾选，用户主动点选 */
  onToggleAgree: function () {
    this.setData({ agree: !this.data.agree });
  },

  /**
   * 登录按钮 bindtap：未勾选协议时按钮已降级为普通按钮（open-type 为空），
   * 这里负责提示先勾选；已勾选时本函数静默通过，授权弹窗由 open-type 触发。
   */
  onBtnTap: function () {
    if (!this.data.agree) {
      util.toast('请先阅读并勾选《用户协议》与《隐私政策》');
    }
  },

  /** 《隐私政策》：agreement 页 type=privacy 模式（独立于《用户协议》的可点链接，审核要求） */
  goPrivacy: function () {
    wx.navigateTo({ url: config.ROUTE.agreement + '?type=privacy' });
  },

  /**
   * 手机号快捷登录（一键取号）。e.detail.code 由 <button open-type="getPhoneNumber"> 给出，
   * 只有云端 openapi.phonenumber.getPhoneNumber 能换成真实手机号，
   * 所以这里既不发短信、也不让用户手输号码，拿到 code 直接交给服务端建档登录。
   *
   * 用户点「拒绝」、基础库过低、或小程序主体不是已认证企业，detail 里就只有 errMsg
   * 而没有 code —— 当前手机号验证码登录已暂时停用，只能提示用户重试登录。
   */
  onGetPhone: function (e) {
    const self = this;
    const code = String((e.detail || {}).code || '');
    if (!code) {
      /* 手机号验证码登录暂时停用，授权失败只能引导重试快捷登录 */
      util.toast('未获取到手机号授权，请重新点击手机号快捷登录');
      return;
    }
    /* 防御性兜底：open-type 已按 agree 条件降级，正常不会未勾选进到这里 */
    if (!this.data.agree) {
      util.toast('请先阅读并勾选《用户协议》与《隐私政策》');
      return;
    }
    if (this.data.submitting) return;

    this.setData({ submitting: true });
    util.loading('登录中');
    services.user.loginByWechat({ code: code }).then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '登录失败');
        return;
      }
      const isNew = !!(res.data && res.data.isNew);
      if (isNew) {
        /* 新用户：走选小区 → 绑定小区 → 免责协议 → 进首页 */
        self.gotoStep2();
      } else {
        /* 老用户：直接进首页，不再走选小区与手机号校验 */
        util.toast('登录成功');
        setTimeout(function () {
          wx.reLaunch({ url: config.ROUTE.home });
        }, 600);
      }
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  },

  /* ⚠️ 输入回调里绝不能动 phoneFocus：focus 属性 true→false 会让输入框失焦，
     表现为「点一键登录弹键盘后，输一个数字键盘就收起」。失焦同步交给 bindblur。 */
  onPhone: function (e) {
    this.setData({ phone: e.detail.value });
  },

  /** blur 时把 phoneFocus 归位，保证一键取号失败后可以再次触发聚焦 */
  onPhoneBlur: function () {
    if (this.data.phoneFocus) this.setData({ phoneFocus: false });
  },

  /** 邀请码输入（regbar change）；注册完成时随 settleAfterRegister 一起结算 */
  onInviteCode: function (e) {
    this.setData({ inviteCode: (e.detail && e.detail.value) || '' });
  },

  /** 获取验证码：校验手机号 → 真发短信 → 进入 step1 → 启动 60s 倒计时 */
  onSendCode: function () {
    this.requestCode(true);
  },

  /**
   * 下发验证码。首发成功后跳 step1，重发留在当前步，其余逻辑共用。
   * ⚠️ 倒计时必须在请求成功之后才启动：发送失败（限频、网关异常）就先计时，
   *    用户会被自己的倒计时锁住 60s 却什么也没收到。
   */
  requestCode: function (first) {
    const self = this;
    if (this.data.counting || this.data.sending) return;
    const phone = String(this.data.phone || '').trim();
    if (!util.isPhone(phone)) {
      util.toast('请输入正确的手机号');
      return;
    }
    this.setData({ sending: true });
    services.user.sendSmsCode(phone).then(function (res) {
      self.setData({ sending: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '验证码发送失败，请稍后重试');
        return;
      }
      self.startTimer();
      /* 是否模拟环境由数据源如实回传（mock 模式不真发短信），页面不自己判 apiMode，
         避免又出现「云模式下仍提示固定 123456」那种与实际不符的文案 */
      const isMock = !!(res.data && res.data.mock);
      util.toast(isMock ? '模拟环境验证码固定 123456' : '验证码已发送');
      if (first) self.setData({ step: 1, codeFocus: true });
    }).catch(function () {
      self.setData({ sending: false });
      util.toast('验证码发送失败，请稍后重试');
    });
  },

  /** 查看用户协议 */
  goAgreement: function () {
    wx.navigateTo({ url: config.ROUTE.agreement });
  },

  /* ---------------- step1：验证码 ---------------- */

  /** 6 格验证码：单 input 承载，codeArr 驱动 6 个格子渲染 */
  onCode: function (e) {
    const v = String(e.detail.value || '').replace(/\D/g, '').slice(0, 6);
    const arr = ['', '', '', '', '', ''];
    for (let i = 0; i < v.length; i++) arr[i] = v[i];
    this.setData({ code: v, codeArr: arr });
  },

  /** 重发：与首发共用下发链路，倒计时只在成功后才重启 */
  onResend: function () {
    this.requestCode(false);
  },

  /**
   * 下一步：手机号 + 验证码交给服务端核对并建档。
   * 云模式在 login 云函数里查 sms_codes（码错/过期都会带 msg 回来），
   * 模拟模式在 core/auth.js 本地比对固定值 —— 页面不区分，只负责展示 msg。
   */
  onNext: function () {
    const self = this;
    if (this.data.submitting) return;
    const phone = String(this.data.phone || '').trim();
    const code = String(this.data.code || '').trim();
    if (code.length < 6) {
      util.toast('请输入 6 位验证码');
      return;
    }
    this.setData({ submitting: true });
    util.loading('登录中');
    services.user.loginByPhone({ phone: phone, code: code }).then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '登录失败');
        return;
      }
      self.gotoStep2();
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  },

  /** 一键取号与验证码两条路的共同落点：停倒计时 → 进选小区 → 初始化小区检索 */
  gotoStep2: function () {
    this.stopTimer();
    this.setData({ step: 2 });
    this._picker.init();
  },

  /* ---------------- step2：选小区 ---------------- */

  /** 关键词检索走服务端（名称/拼音/编号由 kwField 择一），不再本地 filter 全量 */
  onKw: function (e) { this._picker.input(e); },

  onClearKw: function () { this._picker.clearKw(); },

  /** 定位：按距离升序取附近小区 */
  onLocate: function () { this._picker.locate(); },

  /** 退出定位：回到评分降序的全量检索 */
  onExitLoc: function () { this._picker.exitLoc(); },

  /**
   * toggleComm：点选/再点取消（可取消到 0，提交时 onFinish 再引导「至少选择 1 个」）。
   * 注意不再在取消唯一小区时拦截：用户可能想清空后重新选，拦截会表现为「点了没反应」。
   */
  onToggleComm: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    const selected = this.data.selected.slice();
    const i = selected.indexOf(id);
    if (i > -1) {
      selected.splice(i, 1);
    } else {
      if (selected.length >= this.data.max) {
        util.toast('最多加入 ' + this.data.max + ' 个小区');
        return;
      }
      selected.push(id);
    }
    const checkedMap = {};
    selected.forEach(function (x) { checkedMap[x] = true; });
    this.setData({ selected: selected, checkedMap: checkedMap });
  },

  /** 开启邻里生活：绑定小区 → 免责协议落库 → register_done 埋点 → GUIDE */
  onFinish: function () {
    const self = this;
    if (this.data.submitting) return;
    if (!this.data.selected.length) {
      util.toast('请先选择 1 个小区');
      return;
    }
    this.setData({ submitting: true });
    util.loading('进入小区');
    services.user.bindComms(this.data.selected).then(function (res) {
      util.hideLoading();
      if (!res || !res.ok) {
        self.setData({ submitting: false });
        util.toast((res && res.msg) || '绑定小区失败');
        return;
      }
      // 注册即同意：免责勾选行为落库留存（硬约束）
      services.user.agreeDisclaimer();
      cloud.track('register_done', { comms: self.data.selected.length });
      // 邀请归因结算（V2-plan.2）：resolve 落归因行 → bind 给邀请人 +30；
      // fire-and-forget，失败静默，绝不阻断注册跳转
      share.settleAfterRegister(self.data.inviteCode);
      // P3 起注册完成进 home 并触发新手引导（原型 finishReg → home + guide）
      wx.reLaunch({ url: config.ROUTE.home + '?guide=1' });
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  },

  /* ---------------- 60s 倒计时（沿用 swap-login 模式） ---------------- */

  startTimer: function () {
    const self = this;
    this.stopTimer();
    this.setData({ counting: true, seconds: COUNTDOWN });
    this._timer = setInterval(function () {
      const left = self.data.seconds - 1;
      if (left <= 0) {
        self.stopTimer();
        self.setData({ counting: false, seconds: 0 });
        return;
      }
      self.setData({ seconds: left });
    }, 1000);
  },

  stopTimer: function () {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
});
