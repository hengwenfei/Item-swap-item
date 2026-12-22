/**
 * 求物帖卡片
 * 求物帖无实物图，封面固定用标题首字占位
 */
Component({
  properties: {
    item: { type: Object, value: {} },
    showFavorite: { type: Boolean, value: false },
    showStatus: { type: Boolean, value: true },
    showMeta: { type: Boolean, value: true }
  },
  methods: {
    onTap: function () { this.triggerEvent('tap', { item: this.data.item }); },
    onFavorite: function () { this.triggerEvent('favorite', { item: this.data.item }); }
  }
});
