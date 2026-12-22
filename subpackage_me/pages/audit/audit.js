/**
 * 人工审核队列（物业管理员）—— P8 起扩为六类队列，P9 增「动态」扩为七类
 * 职责：闲置帖 / 求物帖 / 互评 / 举报工单 / 实名认证 / 周边信息投稿 / 邻居动态 的复核与处置。
 * 关键规则：
 *  1. services.user.isAdmin() 返回布尔值；非管理员时展示引导，可点「以管理员身份继续」进入模拟自测态（data.force）。
 *  2. 队列数据源按 kind 分派（统一 { list, total, page, pageSize, hasMore } 形态）：
 *     goods/want → services[kind].pendingAudit（升序，先审提交早的）
 *     evaluate   → services.evaluate.pendingAudit（status='pending_audit'）
 *     report     → services.report.list（待处理优先、时间倒序；已处理的可回看处置结果）
 *     verify     → services.user.listVerify（verify_status=1 待审核，P7 实名队列）
 *     nearby     → services.news.pendingAudit（status='pending'，升序，P8 周边信息投稿）
 *     feed       → services.feed.pendingAudit（status='pending'，升序，P9 邻居动态）
 *  3. 审核动作按 kind 分派：goods/want 走 audit(pass/manual_reject)；evaluate 走 audit('pass'/'rejected')；
 *     report 走 handle（六档处置，P8 增 valid 核实有效=不处置被举报方、只奖励报错人）；
 *     nearby 走 news.audit({pass, remark})（通过 → published + 投稿人 near_info 奖励）；
 *     feed 走 feed.audit({pass, remark})（通过 → online，不再发币，P9 起仅发布）；
 *     verify 走 auditVerify（驳回必填原因，服务端校验兜底）。
 *  4. mock 层成功响应的 msg 默认是英文 'success'，展示前需替换成中文文案。
 *  5. 通过用 util.confirm 二次确认，驳回用 wx.showModal({editable:true}) 强制填写理由。
 *  6. 实名队列的证件号原文仅本队列可见（管理端），页面渲染一律脱敏，不回显原文。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** 帖子审核状态 → 标签样式兜底映射（config.STATUS_TAG 未覆盖审核态） */
const AUDIT_TAG = {
  pending: 'tag-warn',
  machine_reject: 'tag-danger',
  pass: 'tag-primary',
  manual_reject: 'tag-danger'
};

/** 队列表：kind → 拉取函数 */
const QUEUE = {
  goods: function (q) { return services.goods.pendingAudit(q); },
  want: function (q) { return services.want.pendingAudit(q); },
  evaluate: function (q) { return services.evaluate.pendingAudit(q); },
  report: function (q) { return services.report.list(q); },
  verify: function (q) { return services.user.listVerify(q); },
  nearby: function (q) { return services.news.pendingAudit(q); },
  feed: function (q) { return services.feed.pendingAudit(q); }
};

/** 举报处置结果 → 中文（管理端六档，与 report.service.handleResults 同源；
    P8 增 valid=核实有效：不处置被举报方，只奖励报错人 near_info 奖励） */
const HANDLE_TEXT = {
  ignore: '不予处理', warn: '警告教育', offline: '下架内容',
  limit_publish: '限制发布', ban: '模块封禁', valid: '核实有效'
};

/** 规则快照（coin.rules，未拉取时回退内置默认；delta 正数发放） */
function ruleOf(key, def) {
  const r = services.coin.rule(key);
  const d = r ? (Number(r.delta) || 0) : def;
  return { on: !!r ? (r.enabled !== false && d > 0) : def > 0, delta: d };
}

/** 处置结果文案：valid 档奖励额读 near_info（停用则不带数值） */
function handleText(key, nearReward) {
  if (key === 'valid' && nearReward && nearReward.on) {
    return '核实有效（+' + nearReward.delta + ' 柚币）';
  }
  return HANDLE_TEXT[key] || '';
}

/** 举报状态 → 标签样式 */
const REPORT_TAG = {
  pending: 'tag-warn',
  processing: 'tag-info',
  handled: 'tag-primary',
  archived: 'tag'
};

/** 证件号脱敏：保留前 6 位与后 4 位（管理端也只见掩码，原文不落页面） */
function maskIdCard(no) {
  const s = String(no || '');
  if (s.length < 8) return s ? s.substr(0, 1) + '****' : '';
  return s.substr(0, 6) + '********' + s.substr(-4);
}

Page({
  data: {
    isAdmin: false,
    force: false,
    kind: 'goods',
    list: [],
    total: 0,
    page: 1,
    pageSize: config.LIMITS.PAGE_SIZE,
    hasMore: false,
    loading: false,
    loadingMore: false,
    processing: false,
    /** 周边队列顶部奖励后缀（coin.rules near_info，后台可配） */
    nearText: ' · 核实通过 +5 柚币'
  },

  onLoad: function () {
    const admin = !!services.user.isAdmin();
    this.setData({ isAdmin: admin });
    if (admin) this.reload();
    this.refreshRules();
  },

  /** 预热规则快照并刷新队列顶部奖励文案（后台停用则不显示数值） */
  refreshRules: function () {
    const self = this;
    services.coin.rules().then(function () {
      const n = ruleOf('near_info', 5);
      self.setData({ nearText: n.on ? ' · 核实通过 +' + n.delta + ' 柚币' : '' });
    });
  },

  onShow: function () {
    if (!this.data.isAdmin && !this.data.force) return;
    if (!this._shown) {
      this._shown = true;
      return;
    }
    this.reload();
  },

  onPullDownRefresh: function () {
    this.reload().then(function () {
      wx.stopPullDownRefresh();
    }).catch(function () {
      wx.stopPullDownRefresh();
    });
  },

  onReachBottom: function () {
    const d = this.data;
    if (d.loading || d.loadingMore || !d.hasMore) return;
    this.load(d.page + 1, true);
  },

  /** 非管理员：以管理员身份继续（模拟模式自测） */
  onForce: function () {
    this.setData({ force: true });
    this.reload();
  },

  /** 切换队列：闲置帖 / 求物帖 / 互评 / 举报 / 实名 */
  onKind: function (e) {
    const kind = e.currentTarget.dataset.kind;
    if (!kind || kind === this.data.kind) return;
    this.setData({ kind: kind, list: [], total: 0, page: 1, hasMore: false });
    this.reload();
  },

  reload: function () {
    return this.load(1, false);
  },

  load: function (page, append) {
    const self = this;
    const kind = this.data.kind;
    const fetch = QUEUE[kind] || QUEUE.goods;
    const patch = append ? { loadingMore: true } : { loading: true };
    this.setData(patch);

    return fetch({ page: page, pageSize: this.data.pageSize }).then(function (res) {
      if (self.data.kind !== kind) return;
      if (!res || !res.ok) {
        self.setData({ loading: false, loadingMore: false });
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const rows = (d.list || []).map(function (it) { return self.decorate(it); });
      const list = append ? self.data.list.concat(rows) : rows;
      self.setData({
        list: list,
        total: d.total || 0,
        page: d.page || page,
        hasMore: !!d.hasMore,
        loading: false,
        loadingMore: false
      });
    }).catch(function () {
      self.setData({ loading: false, loadingMore: false });
    });
  },

  /** 按队列补充展示字段 */
  decorate: function (it) {
    const kind = this.data.kind;

    if (kind === 'verify') {
      const o = Object.assign({}, it);
      o.id_card_mask = maskIdCard(o.id_card);
      o.verify_text = config.VERIFY_STATUS_TEXT[Number(o.verify_status)] || '待审核';
      o.verify_tag = 'tag-warn';
      o.time_text = util.timeAgo(o.submit_time);
      return o;
    }

    if (kind === 'report') {
      const o = Object.assign({}, it);
      o.status_tag = REPORT_TAG[o.status] || 'tag';
      o.result_text = handleText(o.handle_result, ruleOf('near_info', 5));
      return o;
    }

    /* nearby：投稿行自带 status_text / time_text（双侧 decorate 同形），此处兜底 */
    if (kind === 'nearby') {
      const o = Object.assign({}, it);
      o.status_text = o.status_text || '待人工复核';
      o.time_text = o.time_text || util.timeAgo(o.create_time);
      o.thumbs = (o.images || []).slice(0, 3);
      o.has_img = o.thumbs.length > 0;
      return o;
    }

    /* feed：动态行自带 status_text / time_text / thumbs（双侧 decorate 同形），此处兜底 */
    if (kind === 'feed') {
      const o = Object.assign({}, it);
      o.status_text = o.status_text || '待人工复核';
      o.time_text = o.time_text || util.timeAgo(o.create_time);
      o.thumbs = o.thumbs || (o.images || []).slice(0, 3);
      o.has_img = o.thumbs.length > 0;
      o.nickName = o.nickName || '邻居';
      return o;
    }

    if (kind === 'evaluate') {
      const o = Object.assign({}, it);
      const n = Number(o.score) || 0;
      o.star_text = '★★★★★'.substr(0, n) + '☆☆☆☆☆'.substr(0, Math.max(0, 5 - n));
      o.show_name = o.show_name || o.anonymous_text || '邻居';
      o.time_text = o.time_text || util.timeAgo(o.create_time);
      return o;
    }

    /* goods / want：待审队列自算 audit_text / 摘要 */
    const o = Object.assign({}, it);
    const st = o.audit_status || config.AUDIT_STATUS.PENDING;
    o.audit_text = config.AUDIT_STATUS_TEXT[st] || st;
    o.audit_tag = config.STATUS_TAG[st] || AUDIT_TAG[st] || 'tag-warn';
    o.type_text = o.type_text || (o.type ? config.GOODS_TYPE_TEXT[o.type] : config.WANT_TYPE_TEXT[o.want_type]);
    o.summary = buildSummary(o);
    o.thumbs = (o.images || []).slice(0, 3);
    o.has_img = o.thumbs.length > 0;
    o.nickName = o.nickName || '邻居';
    return o;
  },

  /** 通过审核（goods/want/互评/实名/周边投稿共用入口；举报走 onHandle） */
  onPass: function (e) {
    const self = this;
    const item = this.itemOf(e);
    if (!item) return;
    const kind = this.data.kind;

    if (kind === 'verify') {
      const v = ruleOf('verify', 20);
      util.confirm('确认通过「' + item.nickName + '」的实名申请？通过后标记为实名业主'
        + (v.on ? '并奖励 ' + v.delta + ' 柚币（同一用户仅发放一次）' : '（当前实名奖励未开放）'), '实名通过')
        .then(function (yes) {
          if (!yes) return;
          self.submit(item.user_id, function () {
            return services.user.auditVerify({ user_id: item.user_id, pass: true });
          }, '已通过实名认证');
        }).catch(function () {});
      return;
    }

    if (kind === 'evaluate') {
      util.confirm('确认通过这条评价？通过后将在交易双方主页展示', '评价通过').then(function (yes) {
        if (!yes) return;
        self.submit(item.id, function () {
          return services.evaluate.audit(item.id, 'pass', '');
        }, '已通过');
      }).catch(function () {});
      return;
    }

    if (kind === 'nearby') {
      const n = ruleOf('near_info', 5);
      util.confirm('确认核实通过《' + item.title + '》？通过后发布到「' + (item.cat || '资讯') + '」栏'
        + (n.on ? '，并奖励投稿人 ' + n.delta + ' 柚币（同一投稿仅发放一次）' : ''), '核实通过')
        .then(function (yes) {
          if (!yes) return;
          self.submit(item.id, function () {
            return services.news.audit(item.id, { pass: true });
          }, '已核实通过并发布');
        }).catch(function () {});
      return;
    }

    if (kind === 'feed') {
      util.confirm('确认通过这条动态？通过后展示给周边邻居', '动态通过')
        .then(function (yes) {
          if (!yes) return;
          self.submit(item.id, function () {
            return services.feed.audit(item.id, { pass: true });
          }, '已通过并发布');
        }).catch(function () {});
      return;
    }

    util.confirm('确认通过《' + item.title + '》？通过后将立即展示给周边邻居', '审核通过').then(function (yes) {
      if (!yes) return;
      self.submit(item.id, function () {
        const svc = kind === 'want' ? services.want : services.goods;
        return svc.audit(item.id, { audit_status: config.AUDIT_STATUS.PASS });
      }, '已通过，正在展示给周边邻居');
    }).catch(function () {});
  },

  /** 驳回：必须填写理由，理由会告知对方（各队列共用弹窗） */
  onReject: function (e) {
    const self = this;
    const item = this.itemOf(e);
    if (!item) return;
    const kind = this.data.kind;
    wx.showModal({
      title: '驳回理由',
      editable: true,
      placeholderText: '请填写驳回理由，会告知对方',
      confirmColor: '#D9534F',
      success: function (res) {
        if (!res.confirm) return;
        const content = String(res.content || '').trim();
        if (!content) {
          util.toast('请填写驳回理由');
          return;
        }
        if (kind === 'verify') {
          self.submit(item.user_id, function () {
            return services.user.auditVerify({ user_id: item.user_id, pass: false, remark: content });
          }, '已驳回并通知用户');
          return;
        }
        if (kind === 'evaluate') {
          self.submit(item.id, function () {
            return services.evaluate.audit(item.id, 'rejected', content);
          }, '已驳回');
          return;
        }
        if (kind === 'nearby') {
          self.submit(item.id, function () {
            return services.news.audit(item.id, { pass: false, remark: content });
          }, '已驳回并通知投稿人');
          return;
        }
        if (kind === 'feed') {
          self.submit(item.id, function () {
            return services.feed.audit(item.id, { pass: false, remark: content });
          }, '已驳回并通知发布人');
          return;
        }
        self.submit(item.id, function () {
          const svc = kind === 'want' ? services.want : services.goods;
          return svc.audit(item.id, {
            audit_status: config.AUDIT_STATUS.MANUAL_REJECT,
            reject_reason: content,
            audit_remark: content
          });
        }, '已驳回并通知发布者');
      }
    });
  },

  /** 举报处置：六档结果（与 report.service.handleResults 同源；P8 增 valid 核实有效），
      处置后回告举报人；valid 档不处置被举报方、只奖励报错人 near_info 奖励 */
  onHandle: function (e) {
    const self = this;
    const item = this.itemOf(e);
    if (!item || item.status === config.REPORT_STATUS.HANDLED) return;
    const keys = ['ignore', 'warn', 'offline', 'limit_publish', 'ban', 'valid'];
    const near = ruleOf('near_info', 5);
    wx.showActionSheet({
      itemList: keys.map(function (k) { return handleText(k, near); }),
      success: function (res) {
        const result = keys[res.tapIndex];
        if (!result) return;
        self.submit(item.id, function () {
          return services.report.handle({ report_id: item.id, handle_result: result });
        }, '处置完成：' + HANDLE_TEXT[result]);
      }
    });
  },

  itemOf: function (e) {
    const i = parseInt(e.currentTarget.dataset.index, 10);
    return this.data.list[i] || null;
  },

  /** 通用提交：防重 + loading + 成功后从本地列表移除该条 */
  submit: function (id, fn, okText) {
    const self = this;
    if (this.data.processing) return;
    this.setData({ processing: true });
    util.loading('处理中');
    fn().then(function (res) {
      util.hideLoading();
      self.setData({ processing: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      util.toast((res.msg && res.msg !== 'success') ? res.msg : okText, true);
      self.removeItem(id);
    }).catch(function () {
      util.hideLoading();
      self.setData({ processing: false });
    });
  },

  removeItem: function (id) {
    const list = this.data.list.slice();
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      if (String(list[i].id || list[i].user_id) === String(id)) { idx = i; break; }
    }
    if (idx > -1) list.splice(idx, 1);
    this.setData({
      list: list,
      total: Math.max(0, this.data.total - 1)
    });
  }
});

/** 生成卡片摘要：闲置帖拼成色 + 价格/期望交换物，求物帖拼预算/可提供交换物 */
function buildSummary(o) {
  if (o.post_type === 'want' || o.want_type !== undefined) {
    if (o.want_type === config.WANT_TYPE.PURCHASE) {
      return '预算上限 ￥' + (o.max_price === undefined || o.max_price === null ? '面议' : o.max_price);
    }
    return '可换：' + (o.offer_desc || '面议');
  }
  const parts = [];
  if (o.condition) parts.push(o.condition);
  if (o.type === config.GOODS_TYPE.SALE) {
    parts.push('￥' + (o.price === undefined || o.price === null ? '面议' : o.price));
  } else if (o.exchange_for) {
    parts.push('想换 ' + o.exchange_for);
  }
  return parts.join(' · ');
}
