/**
 * 资讯行（P3 首页资讯段 / news 列表页复用）
 * 原型 newsRow()（需求文档/index1.html L1463-1475）：
 *   标题 2 行 + 摘要 2 行 + [分类 tag + 来源/时间] + 右侧 64×64 图块。
 * 系统 news 无封面图（种子 cover=''），右侧渲染分类 emoji 色块（config.NEWS_ICONS 映射）。
 * time_text 由调用方页面预格式化（mock/cloud list 均不内嵌）。
 * 事件契约：tap({id})。
 */
const config = require('../../core/config');
const util = require('../../core/util');

Component({
  properties: {
    item: { type: Object, value: {}, observer: '_calc' },
    first: { type: Boolean, value: false }
  },

  data: {
    ic: '🏪',
    bg: '#EAF6EF',
    hasThumb: false,
    thumb: '',
    isVideo: false,
    layout: 'normal',
    /** 商家：按营业时间判断，已休息才提示（营业中不提示） */
    closed: false
  },

  methods: {
    _calc: function (v) {
      if (!v) return;
      var m = config.NEWS_ICONS[v.cat] || { ic: '🏪', bg: '#EAF6EF' };
      var cat = String(v.cat || '');
      var list = (v.media && v.media.length) ? v.media : [];
      if (!list.length) {
        var cover = v.cover || ((v.images && v.images[0]) || '');
        if (cover) { list = [{ type: 'image', url: cover }]; }
      }
      var first = list[0] || null;
      var isVideo = !!first && first.type === 'video';
      var thumb = !first ? '' : (isVideo ? (first.poster || '') : first.url);
      this.setData({
        ic: m.ic,
        bg: m.bg,
        hasThumb: !!thumb,
        thumb: thumb,
        isVideo: isVideo,
        layout: cat === '街道' ? 'street' : (cat === '物业' ? 'property' : 'normal'),
        closed: cat === '商家' && util.shopOpen(v.hours) === false
      });
    },

    onTap: function () {
      this.triggerEvent('tap', { id: this.data.item.id });
    }
  }
});
