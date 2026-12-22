/**
 * 成交记录页
 * 职责：列表模式汇总我的成交记录并驱动双向确认；详情模式展示单笔记录的确认进度与双方互评。
 * 关键规则：
 *  1. options.id 存在 -> 详情模式；否则列表模式（分页 + 状态筛选）。
 *  2. 记录状态不在全局标签表里，标签样式由本页 RECORD_TAG 派生。
 *  3. 列表行不下发 my_confirmed / peer_confirmed，由 role + from_confirm / to_confirm 在页面侧推算。
 *  4. 确认成交为提交类操作：先弹免责文案二次确认，再弹面交地点输入框。
 *  5. 平台不参与实物交割，任何成功文案都以后端返回为准，缺失时用中文兜底。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/* 成交记录状态 -> status-tag 组件 type */
const RECORD_TAG = {
  pending: 'tag-warn',
  done: 'tag-primary',
  canceled: 'tag'
};

/** 后端 msg 默认是英文 success，需要展示给用户时统一走中文兜底 */
function msgOf(res, def) {
  const m = res && res.msg;
  return (m && m !== 'success') ? m : def;
}

/**
 * 弹出可编辑输入框，Promise 化 wx.showModal
 * @param {Object} opts { title, placeholder, confirmText }
 * @returns {Promise<{confirm:boolean, content:string}>}
 */
function prompt(opts) {
  const o = opts || {};
  return new Promise(function (resolve) {
    wx.showModal({
      title: o.title || '请输入',
      editable: true,
      placeholderText: o.placeholder || '',
      confirmText: o.confirmText || '确定',
      cancelText: '取消',
      confirmColor: '#1FA45B',
      success: function (res) {
        resolve({ confirm: !!res.confirm, content: res.content || '' });
      },
      fail: function () {
        resolve({ confirm: false, content: '' });
      }
    });
  });
}

/** 把评分拆成实心 / 空心两段字符串，避免在模板里循环布尔数组 */
function starPair(score) {
  const n = Math.max(0, Math.min(5, parseInt(score, 10) || 0));
  let on = '';
  let off = '';
  for (let i = 0; i < n; i++) { on += '★'; }
  for (let j = n; j < 5; j++) { off += '☆'; }
  return { on: on, off: off };
}

/** 身份标签：发布方按交易方式分为我在卖/租/送，响应方统一我想要 */
const TYPE_LABEL = { '出售': '我在卖', '出租': '我在租', '赠送': '我在送' };

function identityOf(o) {
  if (o.role !== 'to') return o.post_type === 'want' ? '我有TA要的' : '我想要';
  if (o.post_type === 'want') return '我要求';
  return TYPE_LABEL[o.type_text] || '我在换';
}

/** 成交记录行 -> 视图模型 */
function decorateRow(rec) {
  const o = Object.assign({}, rec);
  const post = o.post || {};

  o.status_tag = RECORD_TAG[o.status] || 'tag';
  o.status_text = o.status_text || '待双方确认';
  /* 帖子行优先（标题可能被修改过），帖子删除才回落到申请快照 */
  o.title = post.title || o.post_title || '关联帖子已删除';
  o.cover = post.cover || '';
  o.cover_text = post.cover_text || String(o.title).substr(0, 1);
  o.type_text = post.type_text || '';
  o.peer_name = o.peer_name || (o.role === 'from' ? o.to_nickName : o.from_nickName) || '邻居';
  o.avatar_text = String(o.peer_name).substr(0, 1);
  o.deal_place = o.deal_place || '';
  o.remark = o.remark || '';

  /* 列表接口不给确认态，按 role 从原始字段推算；详情接口已给则直接沿用 */
  const isFrom = o.role === 'from';
  o.my_confirmed = typeof o.my_confirmed === 'boolean' ? o.my_confirmed : (isFrom ? !!o.from_confirm : !!o.to_confirm);
  o.peer_confirmed = typeof o.peer_confirmed === 'boolean' ? o.peer_confirmed : (isFrom ? !!o.to_confirm : !!o.from_confirm);

  /* 操作态（V96 原型：按钮常驻只切换可用/禁用，op 只标「收货/评价」可用性）
     - 买家（role=from）：已交付待收货 → got（收货可点）；已完成未评价 → rate；已评价 → rated
     - 卖家（role=to）：成交记录已生成即已交付，婉拒/交付一律灰（老数据未确认走详情页） */
  o.role_side = o.role === 'to' ? 'seller' : 'buyer';
  if (o.status === 'done') {
    o.op = o.my_evaluated ? 'rated' : 'rate';
  } else if (o.status === 'canceled') {
    o.op = '';
  } else if (o.my_confirmed) {
    o.op = '';
  } else {
    o.op = 'got';
  }

  /* 身份标签：发布方=我在卖/租/送；响应方=我想要 */
  o.identity = identityOf(o);
  o.tag_tone = o.role === 'to' ? '' : 'want';

  o.done = o.status === 'done';
  /* V92 四标签 + V93 灰字（原型 DEAL_LABEL / DEAL_DESC）：
     已拍下→待交付；已交付→待确认；已完成→低碳+1 */
  o.status_text = o.status === 'pending' ? '已交付'
    : o.status === 'done' ? '已完成' : (o.status_text || '已交付');
  o.subline = o.status === 'pending' ? '待确认'
    : o.status === 'done' ? '低碳+1'
    : o.status_text + ' · 当面交易';

  /* 5 步只读进度：0 已发布 / 1 邻居响应 / 2 双方确认 / 3 交易完成 / 4 评价 */
  if (o.status === 'done') {
    o.flowStep = o.my_evaluated ? 4 : 3;
  } else if (o.status === 'canceled') {
    o.flowStep = 1;
  } else {
    o.flowStep = (o.my_confirmed || o.peer_confirmed) ? 2 : 1;
  }
  return o;
}

/** 洽谈中的申请行（apply.mine pending）-> 订单卡同形视图模型：买家已拍下待交付 */
function decorateApply(a) {
  const post = a.post || {};
  const o = Object.assign({}, a);
  o.is_apply = true;
  o.apply_id = a.id;   /* 「联系」按钮走 chat?apply_id=，复用申请会话 */
  o.role = 'from';
  o.done = false;
  o.offline = false;
  o.status = 'pending';
  o.status_tag = 'tag-warn';
  o.status_text = '已拍下';
  o.title = post.title || a.post_title || '关联帖子已删除';
  o.cover = post.cover || '';
  o.cover_text = post.cover_text || String(o.title).substr(0, 1);
  o.type_text = post.type_text || '';
  o.peer_name = a.to_nickName || '邻居';
  o.avatar_text = String(o.peer_name).substr(0, 1);
  o.identity = identityOf(o);
  o.tag_tone = 'want';
  o.my_confirmed = false;
  o.peer_confirmed = false;
  o.role_side = 'buyer';
  o.op = 'wait';          /* 已拍下：收货/评价均灰，等卖家交付 */
  o.flowStep = 1;
  o.subline = '待交付';
  return o;
}

/** 收到的申请（apply.received pending）-> 订单卡同形视图模型：卖家婉拒/交付可点 */
function decorateReceived(a) {
  const post = a.post || {};
  const o = Object.assign({}, a);
  o.is_apply = true;
  o.apply_id = a.id;
  o.role = 'to';
  o.done = false;
  o.offline = false;
  o.status = 'pending';
  o.status_tag = 'tag-warn';
  o.status_text = '已拍下';
  o.title = post.title || a.post_title || '关联帖子已删除';
  o.cover = post.cover || '';
  o.cover_text = post.cover_text || String(o.title).substr(0, 1);
  o.type_text = post.type_text || '';
  o.peer_name = a.from_nickName || '邻居';
  o.avatar_text = String(o.peer_name).substr(0, 1);
  o.identity = 'TA想要';
  o.tag_tone = 'want';
  o.my_confirmed = false;
  o.peer_confirmed = false;
  o.role_side = 'seller';
  o.op = 'review';
  o.can_decline = true;
  o.can_deliver = true;
  o.flowStep = 1;
  o.subline = '待交付';
  return o;
}

/** 评价行 -> 视图模型 */
function decorateEval(ev) {
  const o = Object.assign({}, ev);
  const s = starPair(o.score);
  o.star_on = s.on;
  o.star_off = s.off;
  o.tags = o.tags || [];
  o.images = o.images || [];
  o.content = o.content || '';
  o.time_text = o.time_text || '';
  o.show_name = o.anonymous ? '匿名邻居' : (o.from_nickName || '邻居');
  return o;
}

Page({
  data: {
    mode: 'list',
    recordId: '',
    kw: '',
    filter: '',
    list: [],           /* 成交记录（role=from/to 的买卖双方） */
    applyList: [],      /* 洽谈中的申请（apply.mine pending），未确认成交前也展示在交易记录 */
    receivedList: [],   /* 收到的申请（apply.received pending），「待处理 N」角标的落点 */
    viewList: [],
    page: 1,
    pageSize: 10,
    hasMore: false,
    loading: false,
    loaded: false,
    detail: null,
    myEval: null,
    peerEval: null,
    /* 我发布的闲置（goods.mine），置顶混排 */
    mineList: [],
    mineLoading: false,
    /* 下架/上架 底部确认弹窗 */
    sheet: { show: false, title: '', desc: '', okText: '', action: '', id: '' }
  },

  onLoad: function (options) {
    const o = options || {};
    if (o.id) {
      this.setData({ mode: 'detail', recordId: o.id });
      this.loadDetail(o.id);
      return;
    }
    this.reload();
  },

  onShow: function () {
    /* 首次进入由 onLoad 负责，返回本页时刷新确认态与评价态 */
    if (this._shown) { this.reload(); }
    this._shown = true;
  },

  onPullDownRefresh: function () {
    this.reload();
    const t = setTimeout(function () { wx.stopPullDownRefresh(); }, 600);
    this._stopTimer = t;
  },

  onReachBottom: function () {
    if (this.data.mode !== 'list') return;
    if (this.data.loading || !this.data.hasMore) return;
    this.load(this.data.page + 1, true);
  },

  onUnload: function () {
    if (this._stopTimer) { clearTimeout(this._stopTimer); }
  },

  reload: function () {
    if (this.data.mode === 'detail') {
      this.loadDetail(this.data.recordId);
      return;
    }
    /* 原型：我发布的订单置顶 + 收到的申请 + 洽谈中申请 + 成交记录混排；四路并行加载 */
    this.loadMine();
    this.loadReceived();
    this.loadApplies();
    this.load(1, false);
  },

  /** 加载「洽谈中」的申请（我发出的 pending 申请），确认成交前也显示在交易记录 */
  loadApplies: function () {
    const self = this;
    services.apply.mine({ page: 1, pageSize: 20, status: 'pending' }).then(function (res) {
      const rows = (res && res.ok && res.data && res.data.list || []).map(decorateApply);
      self.setData({ applyList: rows }, function () { self.applyView(); });
    }).catch(function () {
      self.setData({ applyList: [] }, function () { self.applyView(); });
    });
  },

  /** 加载「收到的申请」（apply.received pending），与「我的」页待处理角标同源 */
  loadReceived: function () {
    const self = this;
    services.apply.received({ page: 1, pageSize: 20, status: 'pending' }).then(function (res) {
      const rows = (res && res.ok && res.data && res.data.list || []).map(decorateReceived);
      self.setData({ receivedList: rows }, function () { self.applyView(); });
    }).catch(function () {
      self.setData({ receivedList: [] }, function () { self.applyView(); });
    });
  },

  /** 加载「我发布的」闲置列表（goods.mine），置顶混排 */
  loadMine: function () {
    const self = this;
    this.setData({ mineLoading: true });
    services.goods.mine({ page: 1, pageSize: 50 }).then(function (res) {
      self.setData({ mineLoading: false });
      if (!res || !res.ok) { self.applyView(); return; }
      const d = res.data || {};
      const rows = (d.list || []).map(function (p) {
        const o = Object.assign({}, p);
        o.is_mine = true;
        o.cover_text = o.cover_text || String(o.title || '').substr(0, 1);
        /* 身份标签：我在卖/我在租/我在送（按 type_text） */
        o.identity = TYPE_LABEL[o.type_text] || '我在卖';
        o.tag_tone = '';
        /* V92 四标签 + V93 灰字：进行中(无灰字) / 已拍下→待交付 / 已下架 / 已完成→低碳+1 */
        const locked = o.status === 'negotiating' || o.status === 'applying';
        o.locked = locked;
        o.offline = o.status === 'offline' || o.status === 'hidden';
        o.done = o.status === 'done';
        o.status_text = o.done ? '已完成' : o.offline ? '已下架' : locked ? '已拍下' : '进行中';
        o.subline = o.done ? '低碳+1'
          : o.offline ? '已下架 · 不在社区展示'
          : locked ? '待交付'
          : '';
        /* 角色钮（婉拒/交付）仅在有待处理拍下时可点，apply_id 由 applyView 注入 */
        o.role_side = o.offline ? '' : 'seller';
        o.can_decline = false;
        o.can_deliver = false;
        /* 锁定期间不可编辑 / 下架，避免破坏进行中的拍下交易 */
        o.can_edit = !o.offline && !locked;
        o.can_offline = !o.offline && !locked;
        o.op = '';
        o.apply_id = '';
        return o;
      });
      self.setData({ mineList: rows });
      self.applyView();
    }).catch(function () {
      self.setData({ mineLoading: false });
      self.applyView();
    });
  },

  /** 我发布的 → 编辑（复用发布页编辑态） */
  onMineEdit: function (e) {
    const id = e.currentTarget.dataset.id;
    wx.navigateTo({ url: config.ROUTE.publishSwap + '?tab=idle&id=' + id });
  },

  /** 我发布的 → 隐藏：弹底部确认弹窗（原型样式） */
  onMineHide: function (e) {
    this.setData({
      sheet: {
        show: true,
        title: '下架这件闲置？',
        desc: '下架后不再在社区闲置展示，可随时重新上架',
        okText: '确定',
        action: 'offline',
        id: e.currentTarget.dataset.id
      }
    });
  },

  /** 我发布的（已下架）→ 重新上架：同样弹底部确认弹窗 */
  onMineOnline: function (e) {
    this.setData({
      sheet: {
        show: true,
        title: '重新上架这件闲置？',
        desc: '上架后将重新在社区闲置展示给周边邻居',
        okText: '确定',
        action: 'online',
        id: e.currentTarget.dataset.id
      }
    });
  },

  onSheetCancel: function () {
    this.setData({ 'sheet.show': false });
  },

  /** 弹窗确定：执行下架 / 重新上架 */
  onSheetOk: function () {
    const self = this;
    const s = this.data.sheet;
    if (!s.id || this._sheetBusy) return;
    this._sheetBusy = true;
    const call = s.action === 'online'
      ? services.goods.republish(s.id)
      : services.goods.offline(s.id);
    util.loading('处理中');
    call.then(function (res) {
      util.hideLoading();
      self._sheetBusy = false;
      self.setData({ 'sheet.show': false });
      if (res && res.ok) {
        util.toast(s.action === 'online' ? '已重新上架' : '已下架');
        self.loadMine();
      } else {
        util.toast((res && res.msg) || '操作失败');
      }
    }).catch(function () {
      util.hideLoading();
      self._sheetBusy = false;
      self.setData({ 'sheet.show': false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 弹窗遮罩穿透拦截 */
  noop: function () {},

  /** 找搭子模块本轮不开放 */
  onDaziSoon: function () {
    util.toast('找搭子模块暂未开放');
  },

  /** 收到的拍下 → 卖家交付（其余待处理自动婉拒，帖子保持锁定到买家收货） */
  onAgreeApply: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    if (!id || this._busy) return;
    util.confirm('确认已将物品交付给买家？交付后等待买家确认收货', '确认交付').then(function (ok) {
      if (!ok) return;
      self._busy = true;
      util.loading('处理中');
      services.apply.agree(id).then(function (res) {
        util.hideLoading();
        self._busy = false;
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast(res.msg || '已交付');
        self.reload();
        const sid = (res.data && res.data.session_id) || services.chat.sessionOf(id);
        wx.showModal({
          title: '已交付',
          content: '买家确认收货后订单完成，去聊天提醒买家？',
          confirmText: '去聊天',
          cancelText: '稍后',
          confirmColor: '#1FA45B',
          success: function (r) {
            if (!r.confirm || !sid) return;
            wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + sid });
          }
        });
      }).catch(function () {
        util.hideLoading();
        self._busy = false;
        util.toast('网络异常，请稍后重试');
      });
    }).catch(function () { });
  },

  /** 收到的拍下 → 婉拒（理由选填，帖子释放回可拍，理由会告知对方） */
  onRejectApply: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    if (!id || this._busy) return;
    prompt({ title: '婉拒理由', placeholder: '选填，会告知对方' }).then(function (r) {
      if (!r.confirm) return;
      self._busy = true;
      util.loading('处理中');
      services.apply.reject(id, String(r.content || '').trim()).then(function (res) {
        util.hideLoading();
        self._busy = false;
        if (!res || !res.ok) {
          util.toast((res && res.msg) || '操作失败');
          return;
        }
        util.toast('已婉拒，物品重新可拍');
        self.reload();
      }).catch(function () {
        util.hideLoading();
        self._busy = false;
        util.toast('网络异常，请稍后重试');
      });
    });
  },

  /**
   * 加载成交记录列表
   * @param {Number} page 页码
   * @param {Boolean} append 是否追加
   */
  load: function (page, append) {
    const self = this;
    if (this.data.loading) return;
    this.setData({ loading: true });

    const query = { page: page, pageSize: this.data.pageSize };

    services.record.mine(query).then(function (res) {
      self.setData({ loading: false });
      if (!res || !res.ok) {
        self.setData({ loaded: true });
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      const d = res.data || {};
      const rows = (d.list || []).map(decorateRow);
      self.setData({
        list: append ? self.data.list.concat(rows) : rows,
        page: page,
        hasMore: !!d.hasMore,
        loaded: true
      }, function () {
        self.applyView();
        self.fillMissingType(rows);
      });
    }).catch(function () {
      self.setData({ loading: false, loaded: true });
      util.toast('网络异常，请稍后重试');
    });
  },

  /**
   * 老接口的成交列表可能不带帖子交易方式，导致身份标签回落成「我在换」。
   * 仅对缺失行按帖子 id 补一次详情，拿到 type_text 后重算标签。
   */
  fillMissingType: function (rows) {
    const self = this;
    const targets = (rows || []).filter(function (o) {
      return o.role === 'to' && o.post_type !== 'want' && !o.type_text && o.post_id;
    });
    if (!targets.length) return;
    targets.forEach(function (t) {
      services.goods.detail(t.post_id).then(function (res) {
        const p = (res && res.ok && res.data) || null;
        const txt = p ? (p.type_text || '') : '';
        if (!txt) return;
        let changed = false;
        const list = self.data.list.map(function (o) {
          if (o.id !== t.id) return o;
          changed = true;
          return Object.assign({}, o, { type_text: txt, identity: identityOf(Object.assign({}, o, { type_text: txt })) });
        });
        if (changed) self.setData({ list: list }, function () { self.applyView(); });
      }).catch(function () {});
    });
  },

  /** 本地搜索 + 发布/想要筛选 + 置顶混排（原型 orders L2258） */
  applyView: function () {
    const kw = String(this.data.kw || '').trim();
    const f = this.data.filter;
    /* 我发布的锁定卡注入待处理拍下的 applyId：婉拒/交付按钮据此激活（原型卖家单卡模型） */
    const pendingByPost = {};
    (this.data.receivedList || []).forEach(function (a) {
      if (a.op === 'review' && a.post_id && !pendingByPost[a.post_id]) {
        pendingByPost[a.post_id] = a.id;
      }
    });
    const mineList = (this.data.mineList || []).map(function (o) {
      if (o.locked && pendingByPost[o.id]) {
        return Object.assign({}, o, {
          apply_id: pendingByPost[o.id],
          can_decline: true,
          can_deliver: true
        });
      }
      return o;
    });
    this.setData({ mineList: mineList });
    /* 我发布的(mineList) 置顶，收到的申请(receivedList)、我发出的洽谈(applyList) 次之，成交记录(list) 在后 */
    const all = mineList.concat(this.data.receivedList || [])
      .concat(this.data.applyList || []).concat(this.data.list || []);
    const rows = all.filter(function (o) {
      if (f === '发布' && o.role !== 'to' && !o.is_mine) return false;
      if (f === '想要' && o.role !== 'from') return false;
      if (!kw) return true;
      return (o.title || '').indexOf(kw) > -1 ||
        (o.status_text || '').indexOf(kw) > -1 ||
        (o.identity || '').indexOf(kw) > -1;
    });
    this.setData({ viewList: rows });
  },

  onKwInput: function (e) {
    this.setData({ kw: e.detail.value || '' }, this.applyView);
  },

  onKwConfirm: function () {
    this.applyView();
  },

  onClearKw: function () {
    this.setData({ kw: '' }, this.applyView);
  },

  onFilter: function (e) {
    const f = e.currentTarget.dataset.f;
    if (!f) return;
    this.setData({ filter: this.data.filter === f ? '' : f }, this.applyView);
  },

  /** 找搭子模块本轮不开放 */
  onDazi: function () {
    util.toast('找搭子模块暂未开放');
  },

  loadDetail: function (id) {
    const self = this;
    if (!id) {
      this.setData({ loaded: true });
      return;
    }
    this.setData({ loaded: false, detail: null, myEval: null, peerEval: null });
    services.record.getById(id).then(function (res) {
      if (!res || !res.ok || !res.data) {
        self.setData({ loaded: true });
        util.toast((res && res.msg) || '成交记录不存在');
        return;
      }
      const row = decorateRow(res.data);
      self.setData({ detail: row, loaded: true });
      wx.setNavigationBarTitle({ title: '成交详情' });
      self.loadEvals(id);
      /* 详情同样兜底补帖子交易方式，避免身份标签显示「我在换」 */
      if (row.role === 'to' && row.post_type !== 'want' && !row.type_text && row.post_id) {
        services.goods.detail(row.post_id).then(function (r2) {
          const txt = (r2 && r2.ok && r2.data && r2.data.type_text) || '';
          if (!txt) return;
          const next = Object.assign({}, self.data.detail, { type_text: txt });
          next.identity = identityOf(next);
          self.setData({ detail: next });
        }).catch(function () {});
      }
    }).catch(function () {
      self.setData({ loaded: true });
      util.toast('网络异常，请稍后重试');
    });
  },

  loadEvals: function (id) {
    const self = this;
    services.evaluate.byRecord(id).then(function (res) {
      const rows = (res && res.ok && res.data) ? res.data.map(decorateEval) : [];
      let mine = null;
      let peer = null;
      rows.forEach(function (e) {
        if (e.is_mine) { mine = mine || e; } else { peer = peer || e; }
      });
      self.setData({ myEval: mine, peerEval: peer });
    }).catch(function () { });
  },

  onOpen: function (e) {
    const ds = e.currentTarget.dataset;
    /* 我发布的卡：id 是商品 id，查看走商品详情 */
    if (ds.mine) {
      wx.navigateTo({ url: config.ROUTE.goodsDetail + '?id=' + ds.id });
      return;
    }
    /* 申请卡（我发出的洽谈 / 收到的待处理）：查看跳对应商品详情 */
    if (ds.apply) {
      wx.navigateTo({ url: config.ROUTE.goodsDetail + '?id=' + ds.post });
      return;
    }
    /* 已完成的成交：按原型 go('swapDetail') 进闲置详情完成态（黄标签+印章+进度），
       未完成的保留成交详情页（双方确认进度在那里） */
    if (ds.done) {
      wx.navigateTo({ url: config.ROUTE.goodsDetail + '?id=' + ds.post });
      return;
    }
    wx.navigateTo({ url: config.ROUTE.orders + '?id=' + ds.id });
  },

  /**
   * 确认成交（发布方「确认完成」/ 响应方「我已收货」共用）
   * 幂等：提交中直接忽略重复点击；已确认的按钮在视图层灰化，后端亦会拒绝重复提交。
   */
  onConfirm: function (e) {
    const ds = e.currentTarget.dataset;
    const applyId = ds.applyId;
    if (!applyId) {
      util.toast('缺少申请参数');
      return;
    }
    if (this._busy) return;
    this._busy = true;
    const self = this;
    const release = function () { self._busy = false; };

    util.confirm(services.record.confirmTip(), '确认收货').then(function (yes) {
      if (!yes) { release(); return null; }
      return prompt({ title: '面交地点', placeholder: '如：3栋楼下快递柜' }).then(function (input) {
        if (!input.confirm) { release(); return null; }
        util.loading('提交中');
        return services.record.confirm({
          apply_id: applyId,
          deal_place: String(input.content || '').trim(),
          remark: ''
        }).then(function (res) {
          util.hideLoading();
          release();
          if (!res || !res.ok) {
            util.toast((res && res.msg) || '操作失败');
            return null;
          }
          /* 原型 orderGot：双方确认完成直接进评价页；单方确认留在列表等对方 */
          const d = res.data || {};
          const rec = d.record || {};
          if (d.finished && rec.id) {
            util.toast('交易完成');
            self.reload();
            wx.navigateTo({ url: config.ROUTE.evaluate + '?record_id=' + rec.id });
            return null;
          }
          util.toast(msgOf(res, '已确认，等待对方确认'));
          self.reload();
          return null;
        });
      });
    }).catch(function () {
      util.hideLoading();
      release();
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 买家「收货」：仅已交付待收货可点（原型按钮常驻，禁用态点击无响应） */
  onGotBtn: function (e) {
    const ds = e.currentTarget.dataset;
    const id = String(ds.id || '');
    const row = (this.data.list || []).filter(function (o) { return String(o.id) === id; })[0];
    if (!row || row.op !== 'got') return;
    this.onConfirm(e);
  },

  /** 买家「评价」：仅已完成未评价可点 */
  onRateBtn: function (e) {
    const ds = e.currentTarget.dataset;
    const id = String(ds.id || '');
    const row = (this.data.list || []).filter(function (o) { return String(o.id) === id; })[0];
    if (!row || row.op !== 'rate') return;
    this.onEvaluate(e);
  },

  /** 去评价：先校验评价窗口，再跳转 */
  onEvaluate: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    services.evaluate.canEvaluate(id).then(function (res) {
      const d = (res && res.ok && res.data) ? res.data : null;
      if (!d || !d.can) {
        util.toast((d && d.reason) || (res && res.msg) || '当前不可评价');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.evaluate + '?record_id=' + id });
    }).catch(function () {
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 预览评价图片（用户自行上传的本地图，是唯一允许使用 image 的场景） */
  onPreview: function (e) {
    const ds = e.currentTarget.dataset;
    const list = ds.list || [];
    if (!ds.src || !list.length) return;
    wx.previewImage({ current: ds.src, urls: list });
  },

  /** 从成交详情跳到对应协商会话 */
  onChat: function (e) {
    const applyId = e.currentTarget.dataset.applyId;
    if (!applyId) return;
    wx.navigateTo({ url: config.ROUTE.chat + '?apply_id=' + applyId });
  },

  /**
   * 「联系」（原型所有订单卡常驻）：
   * 我发布的卡 → 已拍下有会话直接进聊天，否则进详情页（聊一聊入口在详情）；
   * 申请 / 成交记录卡 → 对应申请会话；缺会话兜底进详情页。
   */
  onChatBtn: function (e) {
    const ds = e.currentTarget.dataset;
    if (ds.applyId) {
      wx.navigateTo({ url: config.ROUTE.chat + '?apply_id=' + ds.applyId });
      return;
    }
    this.onOpen(e);
  },

  goIndex: function () {
    /* 交易记录空态「去逛逛」→ 邻里帮 tab（卖/租/送版） */
    wx.switchTab({ url: config.ROUTE.neighbor });
  },

  goPublish: function () {
    wx.navigateTo({ url: config.ROUTE.publishSwap });
  },

  goBack: function () {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.reLaunch({ url: config.ROUTE.index });
  }
});
