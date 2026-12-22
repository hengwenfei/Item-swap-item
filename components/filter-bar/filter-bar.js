/**
 * 列表筛选条
 * kind = goods | want，决定「类型」一栏取哪套选项
 * value = { category, type, radius, sort }，全部为空字符串时表示不限
 * 任何一次选择都会 triggerEvent('change', 新的完整 value 对象)
 */
const config = require('../../core/config');

function labelOf(list, value) {
  if (!value || !list) return '';
  for (let i = 0; i < list.length; i++) {
    if (list[i].value === value) return list[i].label;
  }
  return '';
}

Component({
  properties: {
    kind: {
      type: String,
      value: 'goods',
      observer: function () { this.refresh(); }
    },
    value: {
      type: Object,
      value: {},
      observer: function () { this.refresh(); }
    },
    showRadius: { type: Boolean, value: true }
  },

  data: {
    open: '',
    categories: [],
    types: [],
    radiusList: [],
    sorts: [],
    categoryLabel: '分类',
    typeLabel: '类型',
    radiusLabel: '距离',
    sortLabel: '排序',
    activeCount: 0
  },

  lifetimes: {
    attached: function () { this.refresh(); }
  },

  methods: {
    /** 依据当前 kind / value 重算选项与触发器文案 */
    refresh: function () {
      const isWant = this.data.kind === 'want';
      const types = isWant ? config.WANT_TYPE_OPTIONS : config.GOODS_TYPE_OPTIONS;
      const sorts = config.SORT_OPTIONS;
      const v = this.data.value || {};

      let n = 0;
      if (v.category) n++;
      if (v.type) n++;
      if (v.radius) n++;
      if (v.sort) n++;

      this.setData({
        categories: config.CATEGORY_OPTIONS,
        types: types,
        radiusList: config.RADIUS_OPTIONS,
        sorts: sorts,
        categoryLabel: v.category || '分类',
        typeLabel: labelOf(types, v.type) || '类型',
        radiusLabel: v.radius ? v.radius + 'km' : '距离',
        sortLabel: labelOf(sorts, v.sort) || '排序',
        activeCount: n
      });
    },

    toggle: function (e) {
      const name = e.currentTarget.dataset.name;
      this.setData({ open: this.data.open === name ? '' : name });
    },

    close: function () {
      if (this.data.open) this.setData({ open: '' });
    },

    emit: function (patch) {
      const next = Object.assign({}, this.data.value || {}, patch);
      this.setData({ open: '' });
      this.triggerEvent('change', next);
    },

    /** 再次点击已选项 = 取消该维度筛选 */
    onCategory: function (e) {
      const val = e.currentTarget.dataset.value;
      const cur = this.data.value || {};
      this.emit({ category: cur.category === val ? '' : val });
    },

    onType: function (e) {
      const val = e.currentTarget.dataset.value;
      const cur = this.data.value || {};
      this.emit({ type: cur.type === val ? '' : val });
    },

    onRadius: function (e) {
      const val = Number(e.currentTarget.dataset.value) || 0;
      this.emit({ radius: val > 0 ? val : '' });
    },

    onSort: function (e) {
      this.emit({ sort: e.currentTarget.dataset.value });
    },

    onReset: function () {
      this.setData({ open: '' });
      this.triggerEvent('change', { category: '', type: '', radius: '', sort: '' });
    }
  }
});
