/**
 * 闲置帖卡片
 * 不内置任何图片资源：无图时用标题首字做 CSS 占位
 */
Component({
  properties: {
    item: { type: Object, value: {} },
    showFavorite: { type: Boolean, value: false },
    showStatus: { type: Boolean, value: true },
    showMeta: { type: Boolean, value: true }
  },

  methods: {
    onTap: function () {
      this.triggerEvent('tap', { item: this.data.item });
    },
    onFavorite: function () {
      this.triggerEvent('favorite', { item: this.data.item });
    }
  }
});
