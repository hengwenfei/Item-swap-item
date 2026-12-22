/**
 * 热心邻居榜（榜单页 / 荣誉墙）
 * 原型：hotWall()（index.html L535-557）+ rankBoard()（L559-583）+
 *   myRankBanner()（L585-602）+ hot()（L1549-1585）。
 * 结构：时间范围 chips → 荣誉墙（三行双向无缝滚动胶囊）→ 我的排名卡（浅绿底）→
 *   领奖台（前三名金银铜）→ 低语榜单（排名 / 头像 / 昵称 / 进度条 / 柚币）。
 * 数据：coin.rank 的 {list, me}；me 由页面补充 nickName/avatar。
 * 事件契约：catchange({range}) / usertap({userId}) / metap()。
 */
const config = require('../../core/config');

function initial(name) {
  return String(name || '邻').slice(0, 1);
}

Component({
  properties: {
    range: {
      type: String,
      value: 'week',
      observer: function () { this._calc(this.data.rank); }
    },
    rank: { type: Object, value: {}, observer: '_calc' },
    me: {
      type: Object,
      value: {},
      observer: function () { this._calc(this.data.rank); }
    }
  },

  data: {
    ranges: config.HOT_RANGES,
    rangeLabel: '近一周',
    rows: [],
    showRows: [],
    podium: [],
    totalCoins: 0,
    meInfo: null,
    expanded: false,
    hasMore: false
  },

  methods: {
    _calc: function (v) {
      var list = (v && v.list) || [];
      var self = this;
      var rangeLabel = '近一周';
      (config.HOT_RANGES || []).forEach(function (r) {
        if (r.value === self.data.range) rangeLabel = r.label;
      });
      if (!list.length) {
        this.setData({
          rangeLabel: rangeLabel,
          rows: [],
          showRows: [],
          podium: [],
          totalCoins: 0,
          meInfo: null,
          expanded: false,
          hasMore: false
        });
        return;
      }

      var top = list[0].coins || 1;
      var totalCoins = 0;
      var rows = list.map(function (u, i) {
        totalCoins += Number(u.coins) || 0;
        return Object.assign({}, u, {
          rank: u.rank || i + 1,
          av: initial(u.nickName),
          pct: Math.max(8, Math.round((u.coins / top) * 100)),
          ownerVerified: u.owner_verified === 1 || u.owner_verified === true
        });
      });

      /* 领奖台展示顺序：亚军 / 冠军 / 季军；金银铜边框 */
      var podium = [];
      if (rows[1]) podium.push({ key: 2, cls: 'p2', no: 2, uid: rows[1].user_id, av: rows[1].av, name: rows[1].nickName, coins: rows[1].coins });
      if (rows[0]) podium.push({ key: 1, cls: 'p1', no: 1, crown: true, uid: rows[0].user_id, av: rows[0].av, name: rows[0].nickName, coins: rows[0].coins });
      if (rows[2]) podium.push({ key: 3, cls: 'p3', no: 3, uid: rows[2].user_id, av: rows[2].av, name: rows[2].nickName, coins: rows[2].coins });

      var me = this.data.me || {};
      var meRank = Number(me.rank) || 0;
      var meCoins = Number(me.coins) || 0;
      var total = Math.max(rows.length, meRank);
      var gap = 0;
      if (meRank > 1 && rows[meRank - 2]) gap = Number(rows[meRank - 2].coins) - meCoins;
      var meInfo = {
        uid: me.user_id,
        rank: meRank,
        coins: meCoins,
        total: total,
        beat: total ? Math.round((1 - meRank / total) * 100) : 0,
        gapText: meRank === 0
          ? '还未上榜，去攒柚币吧'
          : (meRank === 1 ? '榜首 · 继续保持' : '距第 ' + (meRank - 1) + ' 名还差 ' + Math.max(0, gap) + ' 热心值'),
        name: me.nickName || '我',
        av: initial(me.nickName)
      };

      this.setData({
        rangeLabel: rangeLabel,
        rows: rows,
        showRows: this.data.expanded ? rows.slice(3) : rows.slice(3, 8),
        podium: podium,
        totalCoins: totalCoins,
        meInfo: meInfo,
        hasMore: rows.length > 8
      });
    },

    onChip: function (e) {
      this.triggerEvent('catchange', { range: e.currentTarget.dataset.v });
    },

    onUser: function (e) {
      var id = e.currentTarget.dataset.uid;
      if (id) this.triggerEvent('usertap', { userId: id });
    },

    onMe: function () {
      this.triggerEvent('metap');
    },

    onMore: function () {
      var expanded = !this.data.expanded;
      this.setData({
        expanded: expanded,
        showRows: expanded ? this.data.rows.slice(3) : this.data.rows.slice(3, 8)
      });
    }
  }
});
