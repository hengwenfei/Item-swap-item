/**
 * 混合媒体上传九宫格：图片 / 动图 / 视频
 * 与 image-uploader 的差异：value 为有序媒体数组
 *   [{ type:'image'|'video', url, poster, w, h, duration }]
 * 首项作为封面；GIF 不压缩保留动画，视频自动上传首帧作为 poster。
 * 事件契约：change(新数组)。
 */
const upload = require('../../core/upload');

/** 兼容旧字符串数组：字符串一律视为图片 */
function norm(val) {
  return (val || []).map(function (m) {
    if (typeof m === 'string') { return { type: 'image', url: m, poster: '' }; }
    if (!m || !m.url) { return null; }
    return {
      type: m.type === 'video' ? 'video' : 'image',
      url: m.url,
      poster: m.poster || '',
      w: Number(m.w) || 0,
      h: Number(m.h) || 0,
      duration: Number(m.duration) || 0
    };
  }).filter(Boolean);
}

Component({
  properties: {
    value: {
      type: Array,
      value: [],
      observer: function (val) { this.setData({ list: norm(val) }); }
    },
    max: { type: Number, value: 9 },
    disabled: { type: Boolean, value: false },
    tip: { type: String, value: '' }
  },

  data: { list: [] },

  lifetimes: {
    attached: function () { this.setData({ list: norm(this.data.value) }); }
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
      upload.pickMedia(this.data.max, list).then(function (items) {
        if (!items || !items.length) return;
        self.emit(list.concat(items));
      }).catch(function () { /* 用户取消选择，忽略 */ });
    },

    onPreview: function (e) {
      const list = this.data.list || [];
      const i = Number(e.currentTarget.dataset.index) || 0;
      upload.previewMedia(list, i);
    },

    onRemove: function (e) {
      if (this.data.disabled) return;
      const i = Number(e.currentTarget.dataset.index);
      const list = (this.data.list || []).slice();
      list.splice(i, 1);
      this.emit(list);
    }
  }
});
