/**
 * 发布 / 编辑求物帖
 * 职责：采集「我想要什么」的信息并提交机器初审 + 物业管理员人工复核。
 * 关键规则：
 *  1. options.id 存在即编辑态，走 services.want.detail 回填，提交走 services.want.edit。
 *  2. 求物帖的类型字段名是 want_type（不是 type），置换模式必填 offer_desc，求购模式必填 max_price。
 *  3. 求物帖无成色与瑕疵说明，图片仅作示意，列表封面会用标题首字占位。
 *  4. 错误码 3002 = 机器初审未通过（res.data.reason），4002 = 当日发布次数超限。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const auth = require('../../core/auth');
const store = require('../../core/store');

const L = config.LIMITS;

Page({
  data: {
    id: '',
    isEdit: false,
    disclaimer: '',
    notice: '发布后先进入物业管理员人工复核，通过后才会展示给周边邻居',
    categories: config.CATEGORY_OPTIONS,
    categoryIndex: 0,
    typeOptions: config.WANT_TYPE_OPTIONS,

    imageMax: L.MAX_WANT_IMAGES,
    titleMax: L.TITLE_MAX,
    descMax: L.DESC_MAX,
    wantItemMax: L.WANT_ITEM_MAX,
    titleLen: 0,
    descLen: 0,
    images: [],
    errText: '',
    submitting: false,
    /** 注册后未实名（verified=0）时顶部展示实名引导条；缺省字段的老用户不受影响 */
    needVerify: false,
    form: {
      title: '',
      description: '',
      category: '',
      want_type: config.WANT_TYPE.EXCHANGE,
      offer_desc: '',
      max_price: '',
      images: [],
      expose_radius: 1
    }
  },

  onLoad: function (options) {
    /* 审核合规「先逛后登」：允许先看发布表单，提交时才引导登录 */
    const o = options || {};
    const me = services.user.current();
    const patch = {
      disclaimer: services.config.texts().publishDisclaimer,
      'form.expose_radius': services.config.maxRadius(),
      needVerify: !!(me && (me.verified === 0 || me.verified === '0'))
    };
    if (o.id) {
      patch.id = String(o.id);
      patch.isEdit = true;
      wx.setNavigationBarTitle({ title: '编辑求物' });
    }
    this.setData(patch);
    if (o.id) this.loadDetail(String(o.id));
  },

  /** 编辑态回填详情 */
  loadDetail: function (id) {
    const self = this;
    /* rawIds：回填原始 cloud:// fileID，编辑保存原样写回永久地址（同闲置编辑） */
    services.want.detail(id, { rawIds: 1 }).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      self.fill(res.data || {});
    }).catch(function () {});
  },

  fill: function (d) {
    const cats = this.data.categories;
    const ci = cats.indexOf(d.category);
    const form = {
      title: d.title || '',
      description: d.description || '',
      category: d.category || '',
      want_type: d.want_type || config.WANT_TYPE.EXCHANGE,
      offer_desc: d.offer_desc || '',
      max_price: d.max_price === undefined || d.max_price === null || d.max_price === '' ? '' : String(d.max_price),
      images: d.images || [],
      /* 统一 3 公里曝光：旧帖的 1km / 2km 值在编辑时一并归一到上限 */
      expose_radius: services.config.maxRadius()
    };
    this.setData({
      form: form,
      images: form.images,
      categoryIndex: ci > -1 ? ci : 0,
      titleLen: form.title.length,
      descLen: form.description.length
    });
  },

  /** 通用文本输入：data-key 指定 form 字段名 */
  onField: function (e) {
    const key = e.currentTarget.dataset.key;
    const val = e.detail.value;
    const patch = {};
    patch['form.' + key] = val;
    if (key === 'title') patch.titleLen = String(val).length;
    if (key === 'description') patch.descLen = String(val).length;
    this.setData(patch);
  },

  /** 标题 / 描述失焦时做一次实时校验，结果写在提交按钮上方 */
  onBlur: function (e) {
    const key = e.currentTarget.dataset.key;
    if (key !== 'title' && key !== 'description') return;
    const check = services.want.validate(this.data.form);
    this.setData({ errText: check.pass ? '' : check.msg });
  },

  /** 物品分类 */
  onCategory: function (e) {
    const idx = parseInt(e.detail.value, 10);
    this.setData({
      categoryIndex: idx,
      'form.category': this.data.categories[idx] || ''
    });
  },

  /** 求物类型：以物换物 / 当面购买 */
  onType: function (e) {
    const v = e.currentTarget.dataset.value;
    if (!v || v === this.data.form.want_type) return;
    this.setData({ 'form.want_type': v });
  },

  /** 图片选择回调：e.detail 直接是最新数组 */
  onImages: function (e) {
    const list = e.detail || [];
    this.setData({ images: list, 'form.images': list });
  },

  /** 提交发布 / 保存修改 */
  onSubmit: function () {
    const self = this;
    if (this.data.submitting) return;
    if (!auth.guestGuard('登录后才能发布')) return;

    const form = this.data.form;
    const check = services.want.validate(form);
    if (!check.pass) {
      this.setData({ errText: check.msg });
      util.toast(check.msg);
      return;
    }
    this.setData({ errText: '' });

    if (!services.user.hasAgreed()) {
      util.confirm('发布前需同意《免责声明与社区公约》', '请先同意').then(function (yes) {
        if (yes) wx.navigateTo({ url: config.ROUTE.agreement + '?confirm=1' });
      }).catch(function () {});
      return;
    }

    this.setData({ submitting: true });
    util.loading('提交中');
    const task = this.data.isEdit
      ? services.want.edit(this.data.id, form)
      : services.want.publish(form);

    task.then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (res && res.ok) {
        util.toast(res.msg || '已提交');
        setTimeout(function () {
          /* 新建发布 → 回到邻里帮求物置换；编辑 → 留在原详情页 */
          if (!self.data.id) {
            store.setPendingNav({ block: 'swap', tab: 'want' });
            wx.switchTab({
              url: config.ROUTE.neighbor,
              fail: function () { wx.reLaunch({ url: config.ROUTE.index }); }
            });
            return;
          }
          wx.navigateBack({
            fail: function () { wx.reLaunch({ url: config.ROUTE.index }); }
          });
        }, 1200);
        return;
      }
      const code = res && res.code;
      if (code === 3002) {
        wx.showModal({
          title: '内容未通过审核',
          content: (res.data && res.data.reason) || res.msg || '内容不符合社区规范',
          showCancel: false,
          confirmColor: '#1FA45B'
        });
        return;
      }
      if (code === 4002) {
        wx.showModal({
          title: '今日发布已达上限',
          content: (res && res.msg) || '请明天再试',
          showCancel: false,
          confirmColor: '#1FA45B'
        });
        return;
      }
      util.toast((res && res.msg) || '操作失败');
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  }
});
