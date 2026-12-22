/**
 * 图片上传九宫格
 * 复用 core/upload：模拟模式走 saveFile 本地持久化，宿主模式走宿主上传接口
 * 内部维护 list 与外部 value 双向同步，任何变更都 triggerEvent('change', 新数组)
 */
const upload = require('../../core/upload');

Component({
  properties: {
    value: {
      type: Array,
      value: [],
      observer: function (val) { this.setData({ list: val || [] }); }
    },
    max: { type: Number, value: 9 },
    disabled: { type: Boolean, value: false },
    tip: { type: String, value: '' }
  },

  data: { list: [] },

  lifetimes: {
    attached: function () { this.setData({ list: this.data.value || [] }); }
  },

  methods: {
    emit: function (list) {
      this.setData({ list: list });
      this.triggerEvent('change', list);
    },

    onAdd: function () {
      if (this.data.disabled) return;
      const self = this;
      const list = this.data.list || [];
      upload.pick(this.data.max, list).then(function (urls) {
        if (!urls || !urls.length) return;
        self.emit(list.concat(urls));
      }).catch(function () { /* 用户取消选图，忽略 */ });
    },

    onPreview: function (e) {
      const list = this.data.list || [];
      const i = Number(e.currentTarget.dataset.index) || 0;
      upload.preview(list, list[i]);
    },

    onRemove: function (e) {
      if (this.data.disabled) return;
      const i = Number(e.currentTarget.dataset.index);
      const list = (this.data.list || []).slice();
      list.splice(i, 1);
      this.emit(list);
    },

    /** 阻止删除按钮的点击冒泡到预览 */
    noop: function () {}
  }
});
