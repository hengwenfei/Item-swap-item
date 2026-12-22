/**
 * 状态标签
 * type 同时兼容 'warn' 与配置表里的 'tag-warn' 两种写法
 */
function normalize(val) {
  const s = String(val || '').replace('tag-', '');
  if (!s || s === 'tag') return 'plain';
  return s;
}

Component({
  options: {
    multipleSlots: false,
    addGlobalClass: false
  },

  properties: {
    text: { type: String, value: '' },
    type: {
      type: String,
      value: 'plain',
      observer: function (val) {
        this.setData({ cls: normalize(val) });
      }
    },
    size: { type: String, value: 'md' }
  },

  data: {
    cls: 'plain'
  },

  lifetimes: {
    attached: function () {
      this.setData({ cls: normalize(this.data.type) });
    }
  }
});
