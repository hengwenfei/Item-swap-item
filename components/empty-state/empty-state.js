Component({
  properties: {
    text: { type: String, value: '暂无内容' },
    sub: { type: String, value: '' },
    icon: { type: String, value: '空' },
    sticker: { type: String, value: '' },
    btnText: { type: String, value: '' }
  },

  methods: {
    onAction: function () {
      this.triggerEvent('action');
    }
  }
});
