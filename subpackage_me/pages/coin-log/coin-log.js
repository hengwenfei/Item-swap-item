/**
 * 柚币明细（P7，原型 coinLog L1125-1144）：余额卡 + 获取规则 + 收支流水
 * 累计获得 / 已兑换按一次拉取的流水页（pageSize=100）内求和，
 * 一期数据量下即全量口径；超过后为「近 100 条」口径（P9 埋点体系再升云端统计）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');

/**
 * 规则行：可配置数值来自 coin.rules（后台改了即时生效，最多 60s 缓存）。
 * 产品口径：获取规则暂时只有「每日登录 +1」，其余获取类规则即使后台残留启用也不展示；
 * 消耗规则保留（礼品兑换按定价扣币）。
 */
function ruleRows(list) {
  const earn = [];
  const spend = [];
  (list || []).forEach(function (r) {
    if (!r || r.enabled === false) { return; }
    const d = Number(r.delta) || 0;
    if (d > 0) {
      if (r.key !== 'daily_login') { return; }
      earn.push({ key: r.key, label: r.name, value: '+' + d, minus: false });
    } else if (d < 0) {
      spend.push({ key: r.key, label: r.name, value: '−' + Math.abs(d), minus: true });
    } else if (r.key === 'exchange_gift' || r.key === 'merchant_coupon') {
      spend.push({ key: r.key, label: r.name, value: '− 礼品所需柚币', minus: true });
    }
  });
  return { earn: earn, spend: spend, rows: earn.concat(spend) };
}

/** 日期分组标题：今天 / 昨天 / MM-DD */
function dayLabel(ts) {
  const t = Number(ts) || 0;
  if (!t) return '更早';
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const DAY = 86400000;
  if (t >= start) return '今天';
  if (t >= start - DAY) return '昨天';
  const d = new Date(t);
  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/** 流水按日期分组（保持现有倒序） */
function groupRows(rows) {
  const groups = [];
  let cur = null;
  (rows || []).forEach(function (r) {
    const label = dayLabel(r.create_time);
    if (!cur || cur.label !== label) {
      cur = { label: label, rows: [] };
      groups.push(cur);
    }
    cur.rows.push(r);
  });
  return groups;
}

Page({
  data: {
    balance: 0,
    totalGot: 0,
    totalUsed: 0,
    earnRules: [],
    spendRules: [],
    rules: [],
    rulesLoaded: false,
    list: [],
    groups: [],
    page: 1,
    hasMore: false,
    loading: false,
    loaded: false
  },

  onLoad: function () {},

  onShow: function () {
    /* 每次进入都强刷后台规则，避免 60s 缓存导致「获取规则」与后台配置不一致 */
    this.loadRules(true);
    this.reload();
  },

  onPullDownRefresh: function () {
    this.loadRules(true);
    this.reload(true);
    wx.stopPullDownRefresh();
  },

  /** force=true 跳过 60s 缓存（下拉刷新时拿后台最新配置） */
  loadRules: function (force) {
    const self = this;
    services.coin.rules({ force: force }).then(function (res) {
      if (!res || !res.ok) { return; }
      const rows = ruleRows((res.data && res.data.list) || []);
      self.setData({ earnRules: rows.earn, spendRules: rows.spend, rules: rows.rows, rulesLoaded: true });
    });
  },

  onReachBottom: function () {
    if (!this.data.hasMore || this.data.loading) return;
    this.load(this.data.page + 1);
  },

  reload: function (keepToast) {
    this.setData({ list: [], groups: [], page: 1, hasMore: false, loaded: false });
    this.load(1, keepToast);
  },

  /** 流水分页；首页顺带算累计获得 / 已兑换与余额 */
  load: function (page) {
    const self = this;
    this.setData({ loading: true });
    services.coin.log({ page: page, pageSize: 100 }).then(function (res) {
      self.setData({ loading: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const rows = (d.list || []).map(function (l) {
        const o = Object.assign({}, l);
        o.delta = Number(l.delta) || 0;
        o.delta_text = (o.delta > 0 ? '+' : '') + o.delta;
        o.plus = o.delta > 0;
        return o;
      });
      if (page === 1) {
        let got = 0;
        let used = 0;
        rows.forEach(function (l) {
          if (l.delta > 0) got += l.delta;
          else used -= l.delta;
        });
        self.setData({ totalGot: got, totalUsed: used });
      }
      self.setData({
        list: self.data.list.concat(rows),
        page: page,
        hasMore: !!d.hasMore,
        balance: d.balance !== undefined ? d.balance : self.data.balance,
        loaded: true
      });
      self.setData({ groups: groupRows(self.data.list) });
    }).catch(function () {
      self.setData({ loading: false });
      util.toast('网络异常，请稍后重试');
    });
  }
});
