/**
 * 发布求物表单（P4 publish-swap 壳内嵌组件）
 * 原型 pswWant（需求文档/index1.html L1580-1590）：标题 + 分类 + 需求描述 +
 *   「我可以拿什么交换（置换必填；也可填"不置换，当面购买）」+ 参考图片 6 张 + 可见范围。
 * 对模型的适配（core/dict.js）：
 *   - 模型 want_type 必填且置换/求购必填字段不同（offer_desc / max_price），
 *     原型漏画了类型选择，这里按模型补两枚 mode chips（求置换 / 求购）；
 *   - 分类 chip 用原型词汇，落库前经 swapToCat() 取本地代表值；
 *   - 可见范围两档映射 expose_radius 1|3。
 * 页面提交时 selectComponent().getData() 取 { ok, msg, form }。
 */
const config = require('../../core/config');
const dict = require('../../core/dict');

Component({
  data: {
    modes: [
      { value: config.WANT_TYPE.EXCHANGE, label: '以物换物' },
      { value: config.WANT_TYPE.PURCHASE, label: '求购' }
    ],
    swapCats: dict.SWAP_CATS_BIZ,
    imageMax: config.LIMITS.MAX_WANT_IMAGES,
    titleMax: config.LIMITS.TITLE_MAX,
    descMax: config.LIMITS.DESC_MAX,
    mode: config.WANT_TYPE.EXCHANGE,
    title: '',
    titleLen: 0,
    swapCat: '',
    desc: '',
    offer: '',
    maxPrice: '',
    images: [],
    radius: 1
  },

  methods: {
    onMode: function (e) {
      const v = e.currentTarget.dataset.value;
      if (!v || v === this.data.mode) return;
      this.setData({ mode: v });
    },

    onTitle: function (e) {
      this.setData({ title: e.detail.value, titleLen: (e.detail.value || '').length });
    },

    onCat: function (e) {
      const i = Number(e.detail.value) || 0;
      this.setData({ swapCat: this.data.swapCats[i] || '' });
    },

    onDesc: function (e) {
      this.setData({ desc: e.detail.value });
    },

    onOffer: function (e) {
      this.setData({ offer: e.detail.value });
    },

    onMaxPrice: function (e) {
      this.setData({ maxPrice: e.detail.value });
    },

    onImages: function (e) {
      this.setData({ images: e.detail || [] });
    },

    /** 编辑态回填：详情字段 → 表单字段（与 getData 对偶） */
    fill: function (d) {
      d = d || {};
      this.setData({
        mode: d.want_type || config.WANT_TYPE.EXCHANGE,
        swapCat: dict.catToSwap(d.category || ''),
        title: d.title || '',
        titleLen: (d.title || '').length,
        desc: d.description || '',
        offer: d.offer_desc || '',
        maxPrice: d.max_price === undefined || d.max_price === null ? '' : String(d.max_price),
        images: d.images || [],
        radius: d.expose_radius || 1
      });
    },

    onRadius: function (e) {
      const r = Number(e.currentTarget.dataset.r) || 1;
      this.setData({ radius: r });
    },

    /** 前端必填拦截；其余规则交给 services.want.validate */
    getData: function () {
      const d = this.data;
      const title = String(d.title || '').trim();
      const desc = String(d.desc || '').trim();
      const offer = String(d.offer || '').trim();
      const maxPrice = String(d.maxPrice || '').trim();

      if (!title) return { ok: false, msg: '请填写标题：如「求一台婴儿餐椅」' };
      if (!d.swapCat) return { ok: false, msg: '请选择物品分类' };
      if (!desc) return { ok: false, msg: '请填写需求描述：想要什么、成色要求…' };
      if (d.mode === config.WANT_TYPE.EXCHANGE && !offer) {
        return { ok: false, msg: '请填写可交换物品（也可填「不置换，当面购买）」' };
      }
      if (d.mode === config.WANT_TYPE.PURCHASE && !maxPrice) {
        return { ok: false, msg: '求购模式请填写预算上限' };
      }

      return {
        ok: true,
        form: {
          title: title,
          description: desc,
          category: dict.swapToCat(d.swapCat),
          want_type: d.mode,
          offer_desc: d.mode === config.WANT_TYPE.EXCHANGE ? offer : '',
          max_price: d.mode === config.WANT_TYPE.PURCHASE ? maxPrice : '',
          images: d.images || [],
          expose_radius: d.radius
        }
      };
    }
  }
});
