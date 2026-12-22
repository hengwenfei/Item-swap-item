/**
 * 我提供的周边信息（P7 建，P8 补 info_type 展示；原型 myNearby L1269-1278）
 * 数据：news.listMine（我的全部投稿，含待审核 / 已发布 / 未通过状态徽章）。
 * P8 投稿带 info_type（商家/停车场/公共卫生间/加油站/学校/医疗/其他），
 * 行上优先显示投稿类型 + 目标资讯栏（学校/医疗/其他映射到「街道」栏）；
 * 旧投稿（仅 cat 链路）回落显示资讯栏类目。核实通过奖励读 coin.rules 的
 * near_info（后台可配；停用则只显示发布状态）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** 状态徽章样式（与 mock/cloud listMine 的 status/status_text 对应） */
const STATUS_CLS = {
  draft: '',
  pending: 'tag-primary',
  published: 'tag-info',
  rejected: 'tag-warn'
};

Page({
  data: {
    list: [],
    page: 1,
    hasMore: false,
    loading: false,
    loaded: false,
    /** 核实通过奖励（coin.rules near_info，后台可配） */
    reward: 5,
    rewardOn: true,
    emptyText: '还没有提供过周边信息，提供一条可得 5 柚币'
  },

  onShow: function () {
    const self = this;
    self.applyRule().then(function () { self.reload(); });
  },

  /** 奖励文案：数值/启停在 coin.rules 的 near_info（失败静默保留默认） */
  applyRule: function () {
    const self = this;
    return services.coin.rules().then(function (res) {
      if (!res || !res.ok) { return; }
      const r = (res.data && res.data.map && res.data.map.near_info) || null;
      const d = r ? (Number(r.delta) || 0) : 5;
      const on = !!r && r.enabled !== false && d > 0;
      self.setData({
        reward: on ? d : 0,
        rewardOn: on,
        emptyText: on
          ? '还没有提供过周边信息，提供一条可得 ' + d + ' 柚币'
          : '还没有提供过周边信息，提供一条帮邻居补全周边'
      });
    }).catch(function () {});
  },

  onPullDownRefresh: function () {
    this.reload();
    wx.stopPullDownRefresh();
  },

  onReachBottom: function () {
    if (!this.data.hasMore || this.data.loading) return;
    this.load(this.data.page + 1);
  },

  reload: function () {
    this.setData({ list: [], page: 1, hasMore: false, loaded: false });
    this.load(1);
  },

  load: function (page) {
    const self = this;
    this.setData({ loading: true });
    services.news.listMine({ page: page }).then(function (res) {
      self.setData({ loading: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const on = self.data.rewardOn;
      const rw = self.data.reward;
      const rows = (d.list || []).map(function (r) {
        const o = Object.assign({}, r);
        o.status_cls = STATUS_CLS[r.status] || '';
        o.coin_text = on
          ? (r.status === 'published' ? '已发布 · +' + rw + '柚币' : '核实通过后 +' + rw + '柚币')
          : (r.status === 'published' ? '已发布' : '核实通过后自动发布');
        /* P8：投稿类型优先展示（并标注映射到的资讯栏），旧投稿回落 cat */
        o.type_text = r.info_type
          ? (r.info_type + ' · 发布到「' + (r.cat || '资讯') + '」栏')
          : (r.cat_text || r.cat || '');
        return o;
      });
      self.setData({
        list: self.data.list.concat(rows),
        page: page,
        hasMore: !!d.hasMore,
        loaded: true
      });
    }).catch(function () {
      self.setData({ loading: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 投稿详情（已发布可跳资讯详情；待审 / 未通过仅提示状态） */
  onItem: function (e) {
    const item = e.currentTarget.dataset.item;
    if (item.status !== 'published') {
      util.toast(item.status === 'pending' ? '管理员核实中，通过后自动发布' : '未通过：' + (item.reject_reason || '内容不符合规范'));
      return;
    }
    wx.navigateTo({ url: config.ROUTE.newsDetail + '?id=' + item.id });
  },

  onAdd: function () {
    wx.navigateTo({ url: config.ROUTE.publishNearby });
  }
});
