/**
 * 添加小区页（P2 community-add）
 * 从「我的 → 我的小区」进入，补加 / 移除已加入的小区。
 * 约束（与 register step2 同一套 toggleComm 规则）：
 *   最少保留 1 个、最多加入 MAX_COMMUNITIES 个；操作即调 bindComms 持久化。
 * 新加入的小区置顶为当前小区（对齐原型 addComm：加入并切换）。
 *
 * 小区主数据换成 docs/西安-二手房小区数据.csv（1w+ 条）后，本页不再一次性拉全量：
 *   待加入列表 → utils/comm-picker.js 走服务端检索（关键词 / 定位 / 分页）
 *   已加入列表 → listCommunities({ ids }) 批量反查，顺序按 mine 重排（mine[0] 是当前小区）
 * 因此列表里会出现已加入的小区，用 joined 旁路标记打「已加入」并禁用点击，
 * 而不是像旧实现那样从列表里剔除（分页下剔除会让每页条数忽多忽少）。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const config = require('../../core/config');
const commPicker = require('../../utils/comm-picker');

Page({
  data: {
    /** 检索态（列表/关键词/定位/分页），由 utils/comm-picker.js 维护 */
    comm: commPicker.defaults(),
    /** 定位检索半径，只用于 wxml 文案，值与 config.COMMUNITY.MAX_RADIUS_KM 同源 */
    locRadius: config.COMMUNITY.MAX_RADIUS_KM,
    mine: [],       // 已加入小区 id
    mineList: [],   // 已加入小区完整行
    joined: {},     // id → true，待加入列表据此打标禁用
    max: config.LIMITS.MAX_COMMUNITIES,
    saving: false
  },

  onLoad: function () {
    services.bootstrap.ensure({});
    const self = this;
    this._picker = commPicker.create(this, {
      onChange: function () { self._syncJoined(); }
    });
    /* 进页自动定位一次：与手动点「定位」等效，成功则按距离升序展示附近小区；
       silent 静默模式：首次会走系统授权弹窗（预期内），拒绝 / 异常时
       不弹二次提示，静默回退评分降序 */
    this._picker.locate({ silent: true }).then(function () {
      if (self._picker.state.mode !== 'loc') self._picker.init();
    });
    this._loadMine();
  },

  /** 触底翻页 */
  onReachBottom: function () {
    this._picker.loadMore();
  },

  /** 已加入 id → joined 映射（列表变化与 mine 变化后都要重算） */
  _syncJoined: function () {
    const joined = {};
    this.data.mine.forEach(function (id) { joined[id] = true; });
    this.setData({ joined: joined });
  },

  /**
   * 已加入小区：mine 只是 id 列表，名称/户数等展示字段用 ids 批量反查主数据。
   * 反查结果按服务端排序返回，这里用 mine.map 重排以保持「首个是当前小区」的语义；
   * 主数据里查不到的 id（历史脏数据）回落成 id 本身，保证条数与 mine 一致。
   */
  _loadMine: function () {
    const self = this;
    const mine = services.user.myComms();
    this.setData({ mine: mine });
    this._syncJoined();
    if (!mine.length) {
      this.setData({ mineList: [] });
      return;
    }
    services.user.listCommunities({ ids: mine }).then(function (res) {
      if (!res || !res.ok) return;
      const rows = (res.data && res.data.list) || [];
      const list = mine.map(function (id) {
        const hit = rows.filter(function (c) { return String(c.id) === String(id); })[0];
        return hit || { id: id, name: id, district: '', households: 0, distance: '' };
      });
      self.setData({ mineList: list });
    }).catch(function () {});
  },

  /** 关键词检索走服务端（名称/拼音/编号由 kwField 择一），不再本地 filter 全量 */
  onKw: function (e) { this._picker.input(e); },

  onClearKw: function () { this._picker.clearKw(); },

  /** 定位：按距离升序取附近小区 */
  onLocate: function () { this._picker.locate(); },

  /** 退出定位：回到评分降序的全量检索 */
  onExitLoc: function () { this._picker.exitLoc(); },

  /** 加入：置顶为当前小区（bindComms 会把 community_id 对齐到 comms[0]） */
  onAdd: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    if (this.data.joined[id]) return;
    if (this.data.mine.length >= this.data.max) {
      util.toast('已达 ' + this.data.max + ' 个小区上限');
      return;
    }
    this._save([id].concat(this.data.mine), '已加入并切换');
  },

  /** 移除：至少保留 1 个 */
  onRemove: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    if (this.data.mine.length <= 1) {
      util.toast('至少保留 1 个小区');
      return;
    }
    this._save(this.data.mine.filter(function (x) { return x !== id; }), '已移除');
  },

  _save: function (mine, tip) {
    const self = this;
    if (this.data.saving) return;
    this.setData({ saving: true });
    services.user.bindComms(mine).then(function (res) {
      self.setData({ saving: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '保存失败');
        return;
      }
      self._loadMine();
      util.toast(tip || '已保存');
    }).catch(function () {
      self.setData({ saving: false });
    });
  }
});
