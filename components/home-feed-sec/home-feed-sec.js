/**
 * 首页 · 小区新鲜事段（P3 homeSeg=feed）
 * 原型 homeFeedSec()（需求文档/index1.html L662-674）：
 *   feedCats chips（含「全部」前缀）+ 奇偶分桶双列瀑布流 + 空态。
 * active 传 '' 表示「全部」；分桶在 observer 内完成。
 * 事件契约：catchip({cat}) / itemtap({id})。
 */
const config = require('../../core/config');

function buildChips(cats) {
  return [{ key: '', label: '全部' }].concat(
    (cats && cats.length ? cats : config.FEED_CATS).map(function (c) { return { key: c, label: c }; })
  );
}

Component({
  properties: {
    active: { type: String, value: '' },
    feeds: { type: Array, value: [] },
    /* 词条由后台配置下发（services.config.feedCats），缺省回退 config.FEED_CATS */
    cats: { type: Array, value: [] }
  },

  data: {
    chips: buildChips(config.FEED_CATS),
    col1: [],
    col2: []
  },

  observers: {
    feeds: function (list) {
      var c1 = [];
      var c2 = [];
      (list || []).forEach(function (f, i) {
        (i % 2 === 0 ? c1 : c2).push(f);
      });
      this.setData({ col1: c1, col2: c2 });
    },

    cats: function (cats) {
      this.setData({ chips: buildChips(cats) });
    }
  },

  methods: {
    onChip: function (e) {
      this.triggerEvent('catchip', { cat: e.currentTarget.dataset.key });
    },

    onCard: function (e) {
      this.triggerEvent('itemtap', { id: e.detail.id });
    }
  }
});
