/**
 * 发布 / 编辑闲置帖
 * 职责：采集闲置物品信息并提交机器初审 + 物业管理员人工复核。
 * 关键规则：
 *  1. options.id 存在即编辑态，走 services.goods.detail 回填，提交走 services.goods.edit。
 *  2. 表单字段名必须与 post.service 的 validate 完全一致（type / condition / exchange_for / price / defect / expose_radius）。
 *  3. 提交前需已同意《免责声明与社区公约》，未同意则引导到 agreement?confirm=1。
 *  4. 错误码 3002 = 机器初审未通过（res.data.reason 为命中理由），4002 = 当日发布次数超限。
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
    conditions: config.CONDITION_OPTIONS,
    conditionIndex: 0,
    typeOptions: config.GOODS_TYPE_OPTIONS,

    imageMax: L.MAX_GOODS_IMAGES,
    titleMax: L.TITLE_MAX,
    descMax: L.DESC_MAX,
    defectMax: L.DEFECT_MAX,
    wantItemMax: L.WANT_ITEM_MAX,
    titleLen: 0,
    descLen: 0,
    defectLen: 0,
    images: [],
    errText: '',
    submitting: false,
    /** 注册后未实名（verified=0）时顶部展示实名引导条；缺省字段的老用户不受影响 */
    needVerify: false,
    form: {
      title: '',
      description: '',
      category: '',
      type: config.GOODS_TYPE.EXCHANGE,
      condition: '',
      exchange_for: '',
      price: '',
      defect: '',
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
      wx.setNavigationBarTitle({ title: '编辑闲置' });
    }
    this.setData(patch);
    if (o.id) this.loadDetail(String(o.id));
  },

  /** 编辑态回填详情 */
  loadDetail: function (id) {
    const self = this;
    /* rawIds：回填原始 cloud:// fileID（image 组件可直接渲染），
       编辑保存原样写回永久地址，杜绝「编辑后过一会图片变灰」 */
    services.goods.detail(id, { rawIds: 1 }).then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      self.fill(res.data || {});
    }).catch(function () {});
  },

  fill: function (d) {
    const cats = this.data.categories;
    const conds = this.data.conditions;
    const ci = cats.indexOf(d.category);
    const di = conds.indexOf(d.condition);
    const form = {
      title: d.title || '',
      description: d.description || '',
      category: d.category || '',
      type: d.type || config.GOODS_TYPE.EXCHANGE,
      condition: d.condition || '',
      exchange_for: d.exchange_for || '',
      price: d.price === undefined || d.price === null || d.price === '' ? '' : String(d.price),
      defect: d.defect || '',
      images: d.images || [],
      /* 统一 3 公里曝光：旧帖的 1km / 2km 值在编辑时一并归一到上限，详情页文案才不会自相矛盾 */
      expose_radius: services.config.maxRadius()
    };
    this.setData({
      form: form,
      images: form.images,
      categoryIndex: ci > -1 ? ci : 0,
      conditionIndex: di > -1 ? di : 0,
      titleLen: form.title.length,
      descLen: form.description.length,
      defectLen: form.defect.length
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
    if (key === 'defect') patch.defectLen = String(val).length;
    this.setData(patch);
  },

  /** 标题 / 描述失焦时做一次实时校验，结果写在提交按钮上方 */
  onBlur: function (e) {
    const key = e.currentTarget.dataset.key;
    if (key !== 'title' && key !== 'description') return;
    const check = services.goods.validate(this.data.form);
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

  /** 物品成色 */
  onCondition: function (e) {
    const idx = parseInt(e.detail.value, 10);
    this.setData({
      conditionIndex: idx,
      'form.condition': this.data.conditions[idx] || ''
    });
  },

  /** 处理方式：置换 / 出售 */
  onType: function (e) {
    const v = e.currentTarget.dataset.value;
    if (!v || v === this.data.form.type) return;
    this.setData({ 'form.type': v });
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
    const check = services.goods.validate(form);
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
      ? services.goods.edit(this.data.id, form)
      : services.goods.publish(form);

    task.then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (res && res.ok) {
        util.toast(res.msg || '已提交');
        setTimeout(function () {
          /* 新建发布 → 回到邻里帮闲置置换；编辑 → 留在原详情页 */
          if (!self.data.id) {
            store.setPendingNav({ block: 'swap', tab: 'idle' });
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
