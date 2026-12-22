/**
 * 登录页（独立模式）
 * 职责：手机号 + 验证码登录，落地模块内用户身份。
 * 关键规则：
 *  1. 宿主集成模式下身份由宿主注入，本页整页降级为提示 + 返回，表单不再展示。
 *  2. options.step === 'phone' 表示由 requirePhone 守卫跳入，顶部提示先完成手机号校验。
 *  3. 必须勾选《免责声明与社区公约》才允许提交；验证码倒计时用 setInterval，onUnload 里清理。
 *  4. 只经 services 门面访问数据，先判 res.ok；路由统一取 config.ROUTE。
 *  5. 验证码由谁核对取决于数据源：cloud 走腾讯云短信 + 服务端查 sms_codes，
 *     mock 不发短信、由 core/auth.js 本地比对固定值。页面不自己判模式，
 *     「是否模拟环境」看 sendSmsCode 回传的 mock 字段，文案才不会与实际不符。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');

const COUNTDOWN = 60;

Page({
  data: {
    isHost: false,
    needPhone: false,
    agreed: false,
    counting: false,
    seconds: 0,
    /** 验证码请求在途：与 counting 分开，发送失败时不该把用户锁在倒计时里 */
    sending: false,
    /** 是否模拟环境短信（不发真短信，码固定 123456），由 sendSmsCode 回传 */
    smsMock: true,
    /** 当前数据源是否 mock，只用于页脚那句数据来源说明 */
    isMockApi: true,
    submitting: false,
    form: {
      nickName: '',
      phone: '',
      code: ''
    }
  },

  onLoad: function (options) {
    const o = options || {};
    const patch = {};
    patch.isHost = !!services.user.isHost();
    patch.needPhone = String(o.step || '') === 'phone';
    patch['form.nickName'] = '邻居' + randomSuffix();
    patch.agreed = !!services.user.hasAgreed();
    const rt = services.runtime();
    patch.isMockApi = !!(rt && rt.data && rt.data.apiMode === config.API_MODE.MOCK);
    patch.smsMock = patch.isMockApi;
    this.setData(patch);
  },

  onUnload: function () {
    this.stopTimer();
  },

  /** 昵称输入 */
  onNick: function (e) {
    this.setData({ 'form.nickName': e.detail.value });
  },

  /** 手机号输入 */
  onPhone: function (e) {
    this.setData({ 'form.phone': e.detail.value });
  },

  /** 验证码输入 */
  onCode: function (e) {
    this.setData({ 'form.code': e.detail.value });
  },

  /**
   * 获取验证码：云模式真发短信，模拟模式不发（码固定 123456）。
   * ⚠️ 倒计时必须在发送成功之后才启动，否则限频/网关失败时用户会被自己的倒计时锁住。
   */
  onSendCode: function () {
    const self = this;
    if (this.data.counting || this.data.sending) return;
    const phone = String(this.data.form.phone || '').trim();
    if (!util.isPhone(phone)) {
      util.toast('请先填写正确的手机号');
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
      const isMock = !!(res.data && res.data.mock);
      self.setData({ smsMock: isMock });
      util.toast(isMock ? '模拟环境验证码固定 123456' : '验证码已发送');
    }).catch(function () {
      self.setData({ sending: false });
      util.toast('验证码发送失败，请稍后重试');
    });
  },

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
  },

  /** 勾选 / 取消勾选免责声明 */
  onToggleAgree: function () {
    this.setData({ agreed: !this.data.agreed });
  },

  /** 查看免责声明与社区公约全文 */
  goAgreement: function () {
    wx.navigateTo({ url: config.ROUTE.agreement });
  },

  /** 宿主模式下的返回 */
  onBack: function () {
    back();
  },

  /** 提交登录 */
  onSubmit: function () {
    const self = this;
    if (this.data.isHost) {
      util.toast('已由宿主小程序完成身份校验');
      return;
    }
    if (this.data.submitting) return;

    const form = this.data.form;
    const phone = String(form.phone || '').trim();
    const code = String(form.code || '').trim();
    const nickName = String(form.nickName || '').trim();

    if (!util.isPhone(phone)) {
      util.toast('请填写正确的手机号');
      return;
    }
    if (!code) {
      util.toast('请填写验证码');
      return;
    }
    if (!this.data.agreed) {
      util.toast('请先阅读并同意《免责声明与社区公约》');
      return;
    }

    this.setData({ submitting: true });
    util.loading('登录中');
    services.user.loginByPhone({
      phone: phone,
      code: code,
      nickName: nickName || '邻居' + randomSuffix()
    }).then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '登录失败');
        return;
      }
      util.toast(res.msg || '登录成功');
      self.stopTimer();
      setTimeout(function () { back(); }, 600);
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  }
});

/** 生成 4 位随机后缀，用于默认昵称 */
function randomSuffix() {
  return String(Math.floor(Math.random() * 9000) + 1000);
}

/** 返回上一页，无上一页时回首页 */
function back() {
  wx.navigateBack({
    fail: function () {
      wx.reLaunch({ url: config.ROUTE.index });
    }
  });
}
