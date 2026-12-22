/**
 * 举报页：提交报错 / 举报 + 我的工单（P8 报错与举报统一工单）
 * 参数契约：
 *   ?target_type=<goods|want|user|message|news|feed|dazi>&target_id=<id>&session_id=<sid>
 *   ?t=<资讯|动态|闲置|搭子>  → 原型 go('report',{t:...}) 模式（不带 target_id）
 *   ?tab=mine  → 直接进入「我的举报」
 * 主选四类报错对象（资讯/动态/闲置/搭子，原型 L1242-1256）；want/user/message 为
 * 详情页锁定值（不在主选 chips，query 传入仍接受并锁定不可切换）。
 * 核实有效（handle 第六档 valid）由管理员在 audit 页触发，奖励读 coin.rules 的
 * near_info（后台可配；停用则只答复处理结果不发币）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');
const cloud = require('../../../core/cloud');

/** 页面本地状态标签：config 未提供举报状态的 tag 样式 */
const REPORT_TAG = {
  pending: 'tag-warn',
  processing: 'tag-info',
  handled: 'tag-primary',
  archived: 'tag'
};

/** 主选四类报错对象（chips 展示）；全量白名单以 config.REPORT_TARGET_TYPES 7 类为准 */
const TARGET_TYPES = [
  { value: 'news', text: '资讯' },
  { value: 'feed', text: '动态' },
  { value: 'goods', text: '闲置' },
  { value: 'dazi', text: '搭子' }
];

/** 全量类型中文（锁定值 want/user/message 的锁定态展示也走这里） */
const TYPE_TEXT = {
  news: '资讯', feed: '动态', goods: '闲置', dazi: '搭子',
  want: '求物帖', user: '用户', message: '聊天消息'
};

/** 原型 ?t= 中文模式 → target_type（news-detail/feed-detail P8 起直接传 target_type，此处保留兼容） */
const T_ALIAS = { '资讯': 'news', '动态': 'feed', '闲置': 'goods', '搭子': 'dazi' };

/** 可拉摘要卡的类型：services[type].detail(id) 同形；user/message 不支持摘要 */
const SUMMARY_TYPES = ['goods', 'want', 'news', 'feed', 'dazi'];

const PAGE_SIZE = 10;
const DESC_MAX = config.LIMITS.REMARK_MAX;          // 200
const IMG_MAX = config.LIMITS.MAX_REPORT_IMAGES;    // 3
const CODE = { PARAM_INVALID: 1001 };

const EMPTY_FORM = {
  target_type: 'news',
  target_id: '',
  type: '',
  description: '',
  images: [],
  session_id: '',
  evidence: ''
};

/** mock 成功响应 msg 是英文 'success'，需要中文兜底 */
function msgOf(res, def) {
  const m = res && res.msg;
  return (m && m !== 'success') ? m : def;
}

/** 处置结果 value -> 中文 label */
function buildResultMap(list) {
  const map = {};
  (list || []).forEach(function (it) {
    if (it && it.value) map[it.value] = it.label || it.value;
  });
  return map;
}

/** 举报工单行 -> 视图模型 */
function decorateReport(row, resultMap) {
  const o = Object.assign({}, row);
  o.status_tag = REPORT_TAG[o.status] || 'tag';
  o.status_text = o.status_text || config.REPORT_STATUS_TEXT[o.status] || o.status || '';
  o.time_text = o.time_text || util.timeAgo(o.create_time);
  // 处置结果文案以页面本地映射表为准，行里自带的 result_text 只作兜底
  o.result_text = (resultMap && resultMap[o.handle_result]) || o.result_text || '';
  o.show_result = !!(o.result_text || o.handle_remark);
  return o;
}

Page({
  data: {
    tab: 'form',
    targetTypes: TARGET_TYPES,
    lockedTypeText: '',
    typeOptions: [],
    form: Object.assign({}, EMPTY_FORM, { images: [] }),
    targetLocked: false,
    target: null,
    targetLoading: false,
    descLen: 0,
    descMax: DESC_MAX,
    imgMax: IMG_MAX,
    submitting: false,
    /** 核实有效奖励（coin.rules near_info，后台可配） */
    rewardOn: true,
    rewardText: '5',
    barText: '🪙 报错 / 举报经管理员核实有效后，可获得 5 枚柚币奖励',
    list: [],
    page: 1,
    pageSize: PAGE_SIZE,
    hasMore: false,
    total: 0,
    loading: false,
    loadingMore: false
  },

  onLoad: function (options) {
    const q = options || {};
    const form = Object.assign({}, EMPTY_FORM, { images: [] });
    let locked = false;

    /* target_type 白名单 = config.REPORT_TARGET_TYPES 7 类（主选四类 + 锁定三类）；
       ?t= 中文模式为原型兼容入口，映射后等价 target_type */
    const rawType = q.target_type || T_ALIAS[q.t] || '';
    if (rawType && config.REPORT_TARGET_TYPES.indexOf(rawType) > -1) {
      form.target_type = rawType;
    }
    if (q.target_id) {
      form.target_id = q.target_id;
      locked = true;
    }
    if (q.session_id) form.session_id = q.session_id;

    this._first = true;
    this._resultMap = {};
    this.setData({
      form: form,
      targetLocked: locked,
      lockedTypeText: TYPE_TEXT[form.target_type] || form.target_type,
      tab: (!q.target_id && q.tab === 'mine') ? 'mine' : 'form'
    });

    this.loadTypes();
    this.loadHandleResults();
    this.applyRule();
    if (form.target_id) this.loadTarget();
    if (this.data.tab === 'mine') this.reload();
  },

  onShow: function () {
    if (this._first) {
      this._first = false;
      return;
    }
    if (this.data.tab === 'mine') this.reload();
  },

  onReachBottom: function () {
    if (this.data.tab !== 'mine') return;
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  /* ---------------- 选项字典 ---------------- */

  /** 核实有效奖励文案：数值/启停读 coin.rules 的 near_info（停用则只说答复处理结果） */
  applyRule: function () {
    const self = this;
    services.coin.rules().then(function (res) {
      if (!res || !res.ok) { return; }
      const r = (res.data && res.data.map && res.data.map.near_info) || null;
      const d = r ? (Number(r.delta) || 0) : 5;
      const on = !!r && r.enabled !== false && d > 0;
      self.setData({
        rewardOn: on,
        rewardText: String(on ? d : 0),
        barText: on
          ? '🪙 报错 / 举报经管理员核实有效后，可获得 ' + d + ' 枚柚币奖励'
          : '🪙 报错 / 举报经管理员核实有效后，将反馈处理结果'
      });
    });
  },

  loadTypes: function () {
    const self = this;
    services.report.types().then(function (res) {
      const arr = (res && res.ok && Array.isArray(res.data)) ? res.data : config.REPORT_TYPES;
      self.setData({
        typeOptions: arr.map(function (t) { return { value: t, text: t }; })
      });
    }).catch(function () {
      self.setData({
        typeOptions: config.REPORT_TYPES.map(function (t) { return { value: t, text: t }; })
      });
    });
  },

  loadHandleResults: function () {
    const self = this;
    services.report.handleResults().then(function (res) {
      if (!res || !res.ok || !Array.isArray(res.data)) return;
      self._resultMap = buildResultMap(res.data);
      const map = self._resultMap;
      self.setData({
        list: self.data.list.map(function (row) { return decorateReport(row, map); })
      });
    }).catch(function () { /* 字典缺失时退化为 mock 自带的 result_text */ });
  },

  /* ---------------- 表单 ---------------- */

  onTab: function (e) {
    const tab = e.currentTarget.dataset.tab;
    if (tab === this.data.tab) return;
    this.setData({ tab: tab });
    if (tab === 'mine') this.reload();
  },

  onTargetType: function (e) {
    const v = e.currentTarget.dataset.value;
    if (v === this.data.form.target_type) return;
    this.setData({ 'form.target_type': v });
    this.loadTarget();
  },

  onTargetId: function (e) {
    this.setData({ 'form.target_id': e.detail.value || '' });
  },

  onTargetIdBlur: function (e) {
    const v = String(e.detail.value || '').trim();
    this.setData({ 'form.target_id': v });
    this.loadTarget();
  },

  onType: function (e) {
    this.setData({ 'form.type': e.currentTarget.dataset.value });
  },

  onDesc: function (e) {
    const v = e.detail.value || '';
    this.setData({ 'form.description': v, descLen: v.length });
  },

  onImages: function (e) {
    // image-uploader 的 detail 直接是新数组
    this.setData({ 'form.images': e.detail || [] });
  },

  /**
   * 举报对象摘要卡：goods/want/news/feed/dazi 五类可查（SUMMARY_TYPES）；
   * feed 无 title 用 content 截 30 字（与 createReport 落库 target_title 同口径）；
   * user/message 不支持摘要。detail 失败一律静默，绝不阻塞表单填写
   */
  loadTarget: function () {
    const self = this;
    const f = this.data.form;
    const id = f.target_id;
    const type = f.target_type;
    if (!id || SUMMARY_TYPES.indexOf(type) === -1) {
      this.setData({ target: null, targetLoading: false });
      return;
    }

    this.setData({ target: null, targetLoading: true });
    services[type].detail(id).then(function (res) {
      const cur = self.data.form;
      if (cur.target_id !== id || cur.target_type !== type) return;   // 竞态守卫
      self.setData({ targetLoading: false });
      if (!res || !res.ok || !res.data) return;
      const p = res.data;
      const title = type === 'feed'
        ? String(p.content || '').slice(0, 30)
        : (p.title || '');
      const target = {
        title: title,
        cover_text: String(title || '').substr(0, 1),
        want: type === 'want',
        nick: ''
      };
      self.setData({ target: target });
      if (p.user_id) self.loadTargetNick(p.user_id, target);
    }).catch(function () {
      const cur = self.data.form;
      if (cur.target_id !== id || cur.target_type !== type) return;
      self.setData({ targetLoading: false, target: null });
    });
  },

  loadTargetNick: function (userId, target) {
    const self = this;
    services.user.getById(userId).then(function (res) {
      if (!res || !res.ok || !res.data) return;
      const cur = self.data.target;
      if (!cur || cur.cover_text !== target.cover_text) return;   // 竞态守卫
      self.setData({ 'target.nick': res.data.nickName || '邻居' });
    }).catch(function () { /* 昵称取不到不影响举报提交 */ });
  },

  resetForm: function () {
    this.setData({
      form: Object.assign({}, EMPTY_FORM, { images: [] }),
      descLen: 0,
      target: null,
      targetLocked: false
    });
  },

  onSubmit: function () {
    if (this.data.submitting) return;   // 幂等守卫
    const f = this.data.form;
    if (!f.target_id) { util.toast('请填写举报对象 ID'); return; }
    if (!f.type) { util.toast('请选择举报类型'); return; }
    if (!String(f.description || '').trim()) { util.toast('请填写举报说明，便于物业核实'); return; }

    const self = this;
    this.setData({ submitting: true });
    services.report.create({
      target_type: f.target_type,
      target_id: f.target_id,
      type: f.type,
      description: String(f.description).trim(),
      images: f.images || [],
      session_id: f.session_id || '',
      evidence: ''
    }).then(function (res) {
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        // 业务校验失败（含 PARAM_INVALID）：保留已填内容，只提示
        const isParam = res && res.code === CODE.PARAM_INVALID;
        util.toast(msgOf(res, isParam ? '提交内容有误，请检查后重试' : '提交失败，请稍后重试'));
        return;
      }
      util.toast(msgOf(res, self.data.rewardOn
        ? '举报已提交，核实有效后可获得 ' + self.data.rewardText + ' 柚币奖励'
        : '举报已提交，核实有效后将反馈处理结果'));
      cloud.track('report', { target_type: f.target_type });   // TRACK_EVENTS P7 已登记
      self.resetForm();
      self.setData({ tab: 'mine' });
      self.reload();
    }).catch(function () {
      self.setData({ submitting: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /* ---------------- 我的举报 ---------------- */

  reload: function () {
    this.setData({ page: 1, list: [], hasMore: false, total: 0, loading: true, loadingMore: false });
    this.load(1, false);
  },

  load: function (page, append) {
    const self = this;
    const tab = this.data.tab;
    if (append) this.setData({ loadingMore: true });
    else this.setData({ loading: true });

    services.report.mine({ page: page, pageSize: PAGE_SIZE }).then(function (res) {
      if (self.data.tab !== tab) return;   // 竞态守卫
      self.setData({ loading: false, loadingMore: false });
      if (!res || !res.ok) {
        util.toast(msgOf(res, '加载失败，请稍后重试'));
        return;
      }
      const d = res.data || {};
      const isArr = Array.isArray(d);
      const map = self._resultMap;
      const rows = (isArr ? d : (d.list || [])).map(function (row) {
        return decorateReport(row, map);
      });
      const list = append ? self.data.list.concat(rows) : rows;
      self.setData({
        list: list,
        page: page,
        total: isArr ? list.length : (d.total || list.length),
        hasMore: isArr ? false : !!d.hasMore
      });
    }).catch(function () {
      if (self.data.tab !== tab) return;
      self.setData({ loading: false, loadingMore: false });
      util.toast('网络异常，请稍后重试');
    });
  }
});
