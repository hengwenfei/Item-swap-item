/**
 * 找搭子卡（P5 邻里帮 nbDazi 列表，原型 topCard() L1510-1522 / daziCard() L1551-1562）
 * 92×92 封面（无图用 DAZI_ICONS 分类占位）+ 标题 + 分类 tag + 发布时间 +
 * 发起人（头像+昵称）+ 💬 评论数 + top/official 标签（置顶帖渲染黄底 top-card 样式）。
 *
 * D5 降级（dev-plan-v2 P5）：cur/max 人、fee、成员头像叠放、成团状态 tag
 * 一律不渲染、不留假数据；报名/成团/进组 +10 柚币明确缓做。
 * item 约定：adapters.dazi.list/detail 的原始行（id/title/cat/images/nickName/avatar/
 * top/official/comment_count/create_time），time_text 由本组件派生（两侧适配层不装饰）。
 * 事件契约：tap({id})。
 */
const config = require('../../core/config');
const util = require('../../core/util');

Component({
  properties: {
    item: { type: Object, value: {}, observer: '_calc' }
  },

  data: {
    isTop: false,
    isOfficial: false,
    timeText: '',
    phIcon: '🎯',
    phBg: '#F3F4F6',
    commentCount: 0
  },

  methods: {
    _calc: function (v) {
      if (!v) return;
      const ph = config.DAZI_ICONS[v.cat] || config.DAZI_ICONS['其他'] || {};
      this.setData({
        isTop: Number(v.top) === 1,
        isOfficial: Number(v.official) === 1,
        timeText: util.timeAgo(v.create_time),
        phIcon: ph.ic || '🎯',
        phBg: ph.bg || '#F3F4F6',
        commentCount: Number(v.comment_count) || 0
      });
    },

    onTap: function () {
      this.triggerEvent('tap', { id: this.data.item.id });
    }
  }
});
