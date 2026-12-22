/**
 * 首页 · 社区资讯段（P3 homeSeg=news）
 * 原型 homeNewsSec()（开发需求1119/index.html L1522-1530）：
 *   轻简文字分类 + 商家一店一卡 / 物业街道同卡分行 + 底部「已展示全部 N 条」。
 * 受控组件：active 由页面传入，切换 emit catchip；rows/total 由页面供给。
 * 事件契约：catchip({cat}) / itemtap({id})。
 */
const config = require('../../core/config');
const util = require('../../core/util');

Component({
  properties: {
    active: { type: String, value: '' },
    rows: { type: Array, value: [] },
    total: { type: Number, value: 0 }
  },

  data: {
    cats: config.NEWS_CATS,
    mRows: []
  },

  observers: {
    'active, rows': function (active, rows) {
      const list = rows || [];
      if (active !== '商家') {
        this.setData({ mRows: [] });
        return;
      }
      this.setData({
        mRows: list.map(function (n) {
          const icon = config.NEWS_ICONS[n.cat] || { ic: '🏪', bg: '#EAF6EF' };
          const media = (n.media && n.media.length) ? n.media : [];
          const first = media[0];
          /* 概览图优先取用户上传的首张图片（原型 merchantRow 右侧缩略图） */
          const thumb = (n.images && n.images[0]) ||
            n.cover ||
            (!first ? '' : (first.type === 'video' ? (first.poster || '') : first.url)) ||
            '';
          const open = util.shopOpen(n.hours);
          return Object.assign({}, n, {
            ic: icon.ic,
            bg: icon.bg,
            thumb: thumb,
            open_text: open === null ? '以门店为准' : (open ? '营业中' : '已休息'),
            open_cls: open === null ? 'na' : (open ? 'on' : 'off')
          });
        })
      });
    }
  },

  methods: {
    onChip: function (e) {
      this.triggerEvent('catchip', { cat: e.currentTarget.dataset.cat });
    },

    onRow: function (e) {
      const id = (e.detail && e.detail.id) || e.currentTarget.dataset.id;
      this.triggerEvent('itemtap', { id: id });
    }
  }
});
