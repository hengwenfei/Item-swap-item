/**
 * 发布闲置表单（publish-swap 壳内嵌组件）
 * 对齐原型 publishSwap L2554-2589 + swCore L3038-3062：
 *   交易方式（送 / 租 / 卖）+ 模式核心必填区 + 标题 +
 *   商品详情（类型/品牌/型号/原价/成色，竖排）+ 物品描述 + 备注说明 + 实拍图片。
 * 对模型的适配（core/dict.js）：
 *   - 分类 chip 用原型词汇（SWAP_CATS_BIZ），落库前经 swapToCat() 取本地代表值；
 *   - 交易方式直接用枚举 give|rent|sale（config.GOODS_TYPE）；
 *   - 品牌/型号/原价模型无独立字段，提交时并入 description；
 *   - 模式核心字段（取货地址 / 租用要求+计价单位 / 议价说明）落独立字段；
 *   - 可见范围原型未提供，固定 expose_radius=1（仅本小区）。
 * 页面在提交时通过 selectComponent().getData() 取数：
 *   返回 { ok, msg, form }，form 为可直接喂给 services.goods.validate/publish 的模型词汇。
 */
const config = require('../../core/config');
const dict = require('../../core/dict');

Component({
  data: {
    modes: [
      { value: config.GOODS_TYPE.SALE, label: '卖' },
      { value: config.GOODS_TYPE.RENT, label: '租' },
      { value: config.GOODS_TYPE.GIVE, label: '送' }
    ],
    swapCats: dict.SWAP_CATS_BIZ,
    conditions: config.CONDITION_OPTIONS,
    imageMax: config.LIMITS.MAX_GOODS_IMAGES,
    titleMax: config.LIMITS.TITLE_MAX,
    descMax: config.LIMITS.DESC_MAX,
    mode: config.GOODS_TYPE.SALE,

    /* 卖：议价说明（必填） */
    negOpts: ['可协商', '一口价'],
    neg: '',
    /* 租：租用要求 + 价格单位（均必填） */
    rentReqs: ['提前预约', '需押金', '免押金', '可协商'],
    rentReq: '',
    priceUnits: ['小时', '天', '月', '季', '年', '次数'],
    priceUnit: '',
    /* 送：取货地址（必填） */
    giveAddr: '',

    title: '',
    titleLen: 0,
    swapCat: '',
    cond: '',
    desc: '',
    brand: '',
    model: '',
    origPrice: '',
    price: '',
    /* 备注说明：面交时间 / 自取方式等（原型「备注说明」） */
    note: '',
    images: [],
    err: {}
  },

  methods: {
    onMode: function (e) {
      const v = e.currentTarget.dataset.value;
      if (!v || v === this.data.mode) return;
      this.setData({ mode: v, err: {} });
    },

    onNeg: function (e) {
      this.setData({ neg: e.currentTarget.dataset.v, 'err.neg': false });
    },

    onRentReq: function (e) {
      const i = Number(e.detail.value) || 0;
      this.setData({ rentReq: this.data.rentReqs[i] || '', 'err.rentReq': false });
    },

    onUnit: function (e) {
      const i = Number(e.detail.value) || 0;
      this.setData({ priceUnit: this.data.priceUnits[i] || '', 'err.unit': false });
    },

    onAddr: function (e) {
      this.setData({ giveAddr: e.detail.value, 'err.addr': false });
    },

    onTitle: function (e) {
      this.setData({ title: e.detail.value, titleLen: (e.detail.value || '').length, 'err.title': false });
    },

    onCat: function (e) {
      const i = Number(e.detail.value) || 0;
      this.setData({ swapCat: this.data.swapCats[i] || '', 'err.cat': false });
    },

    onCond: function (e) {
      const i = Number(e.detail.value) || 0;
      this.setData({ cond: this.data.conditions[i] || '', 'err.cond': false });
    },

    onDesc: function (e) {
      this.setData({ desc: e.detail.value, 'err.desc': false });
    },

    onBrand: function (e) {
      this.setData({ brand: e.detail.value });
    },

    onModel: function (e) {
      this.setData({ model: e.detail.value });
    },

    onOrigPrice: function (e) {
      this.setData({ origPrice: e.detail.value });
    },

    onPrice: function (e) {
      this.setData({ price: e.detail.value, 'err.price': false });
    },

    onNote: function (e) {
      this.setData({ note: e.detail.value });
    },

    onImages: function (e) {
      this.setData({ images: e.detail || [] });
    },

    /** 编辑态回填：详情字段 → 表单字段（与 getData 对偶） */
    fill: function (d) {
      d = d || {};
      const mode = d.type || config.GOODS_TYPE.SALE;
      const swapCat = dict.catToSwap(d.category || '');
      this.setData({
        mode: mode,
        swapCat: swapCat,
        title: d.title || '',
        titleLen: (d.title || '').length,
        cond: d.condition || '',
        desc: d.description || '',
        brand: d.brand || '',
        model: d.model || '',
        origPrice: d.orig_price ? String(d.orig_price) : '',
        price: (d.price === undefined || d.price === null) ? '' : String(d.price),
        neg: d.neg || '',
        rentReq: d.rent_req || '',
        priceUnit: d.price_unit || '',
        giveAddr: d.pickup_addr || '',
        note: d.defect || d.note || '',
        images: d.images || [],
        err: {}
      });
    },

    /** 前端必填拦截：模式核心字段优先（原型独立红框），其余交给 services.goods.validate */
    getData: function () {
      const d = this.data;
      const mode = d.mode;
      const isGive = mode === config.GOODS_TYPE.GIVE;
      const isRent = mode === config.GOODS_TYPE.RENT;

      const giveAddr = String(d.giveAddr || '').trim();
      const rentReq = String(d.rentReq || '').trim();
      const priceUnit = String(d.priceUnit || '').trim();
      const price = String(d.price || '').trim();
      const neg = String(d.neg || '').trim();
      const title = String(d.title || '').trim();
      const desc = String(d.desc || '').trim();
      const note = String(d.note || '').trim();
      const brand = String(d.brand || '').trim();
      const model = String(d.model || '').trim();
      const origPrice = String(d.origPrice || '').trim();

      const err = {};
      let msg = '';

      if (isGive && !giveAddr) { err.addr = true; msg = '请填写取货地址（必填）'; }
      if (isRent) {
        if (!rentReq) { err.rentReq = true; msg = msg || '请选择租用要求（必填）'; }
        if (!price) { err.price = true; msg = msg || '请填写租用价格（必填）'; }
        if (!priceUnit) { err.unit = true; msg = msg || '请选择计价单位（必填）'; }
      }
      if (!isGive && !isRent) {
        if (!neg) { err.neg = true; msg = msg || '请选择议价说明（必填）'; }
        if (!price) { err.price = true; msg = msg || '请填写出售价格（必填）'; }
      }
      if (!title) { err.title = true; msg = msg || '请填写标题：一句话说清物品'; }
      if (!d.swapCat) { err.cat = true; msg = msg || '请选择物品分类'; }
      if (!d.cond) { err.cond = true; msg = msg || '请选择成色'; }
      if (!desc) { err.desc = true; msg = msg || '请填写物品描述'; }

      if (msg) {
        this.setData({ err: err });
        return { ok: false, msg: msg };
      }

      return {
        ok: true,
        form: {
          title: title,
          /* 描述只保留用户原文；品牌 / 型号 / 原价独立提交，详情页分标签渲染 */
          description: desc,
          brand: brand,
          model: model,
          orig_price: origPrice ? (parseFloat(origPrice) || 0) : 0,
          category: dict.swapToCat(d.swapCat),
          type: mode,
          condition: d.cond,
          exchange_for: '',
          /* 模式核心字段：随类型落库，详情页按交易方式读取 */
          price: (isGive ? '' : price),
          price_unit: isRent ? priceUnit : '',
          rent_req: isRent ? rentReq : '',
          pickup_addr: isGive ? giveAddr : '',
          neg: isGive || isRent ? '' : neg,
          /* 详情页「备注说明」读 defect；表单字段名为 note */
          defect: note,
          note: note,
          images: d.images || [],
          expose_radius: 1
        }
      };
    }
  }
});
