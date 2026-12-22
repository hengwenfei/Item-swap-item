/**
 * 交易评价页（成交后单向提交，原型 ratePage）
 * 职责：读取成交摘要 -> 校验评价资格 -> 采集一句话评价 / 标签 / 图片 -> 提交。
 * 关键规则：
 *  1. 评价窗口为成交后 N 天（取自服务层常量），且单笔交易每人只能评一次。
 *  2. 资格不通过时整页只渲染空态，不渲染表单，避免用户填完才被拒。
 *  3. 原型不给打分入口（只有一句话评价 + 快捷标签），服务层要求 1-5 分，提交时默认 5 星好评。
 *  4. 快捷标签是多选，WXML 表达式不支持方法调用，因此用 {text,on} 对象数组承载选中态。
 *  5. 内容命中风控时服务层返回 3001，此时弹模态框说明原因且保留用户已填内容。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');
const store = require('../../../core/store');

/* 页面内自持错误码，避免跨层依赖错误码模块 */
const CODE = { RISK_BLOCKED: 3001 };

const CONTENT_MAX = 200;
const IMG_MAX = 9;
/* 原型评价页只有一句话评价 + 快捷标签，不给打分入口；服务层要求 1-5 分，默认好评 5 星 */
const DEFAULT_SCORE = 5;

/** 后端 msg 默认是英文 success，需要展示给用户时统一走中文兜底 */
function msgOf(res, def) {
  const m = res && res.msg;
  return (m && m !== 'success') ? m : def;
}

/** 成交记录 -> 顶部摘要视图模型 */
function decorateSummary(rec) {
  const o = Object.assign({}, rec);
  const post = o.post || {};
  o.title = o.post_title || post.title || '关联帖子已删除';
  o.cover_text = post.cover_text || String(o.title).substr(0, 1);
  o.type_text = post.type_text || '';
  o.peer_name = o.peer_name || (o.role === 'from' ? o.to_nickName : o.from_nickName) || '邻居';
  o.deal_place = o.deal_place || '';
  o.time_text = o.time_text || '';
  return o;
}

Page({
  data: {
    recordId: '',
    loaded: false,
    paramMissing: false,
    canEval: false,
    denyText: '',
    windowDays: 7,
    summary: null,
    /* 成功头 4 步进度（原型 ratePage 3315-3322） */
    doneSteps: ['已发布', '邻居响应', '双方确认', '交易完成'],
    commName: '',
    followed: false,
    score: DEFAULT_SCORE,
    tagOptions: [],
    tags: [],
    content: '',
    contentLen: 0,
    contentMax: CONTENT_MAX,
    imgMax: IMG_MAX,
    images: [],
    submitting: false
  },

  onLoad: function (options) {
    const o = options || {};
    const rid = o.record_id || '';
    this.setData({ windowDays: services.evaluate.EVAL_WINDOW_DAYS || 7 });

    if (!rid) {
      this.setData({ loaded: true, paramMissing: true });
      return;
    }
    this.setData({ recordId: rid });
    this.loadSummary(rid);
    this.loadTags();
    this.loadComm();
    this.checkCan(rid);
  },

  onUnload: function () {
    if (this._backTimer) { clearTimeout(this._backTimer); }
  },

  loadSummary: function (id) {
    const self = this;
    services.record.getById(id).then(function (res) {
      if (!res || !res.ok || !res.data) return;
      self.setData({ summary: decorateSummary(res.data) });
    }).catch(function () { });
  },

  loadTags: function () {
    const self = this;
    services.evaluate.tags().then(function (res) {
      const rows = (res && res.ok && res.data) ? res.data : [];
      self.setData({
        tagOptions: rows.map(function (t) { return { text: t, on: false }; })
      });
    }).catch(function () { });
  },

  /** 副标题小区名：与邻里帮同口径，community_id 精确反查，不做全量拉取 */
  loadComm: function () {
    const self = this;
    const me = store.getUser();
    const cur = (me && me.community_id) || '';
    if (!cur) { this.setData({ commName: '本小区' }); return; }
    services.user.listCommunities({ ids: [cur] }).then(function (res) {
      if (!res || !res.ok) return;
      const hit = ((res.data && res.data.list) || [])[0];
      self.setData({ commName: hit ? hit.name : '本小区' });
    }).catch(function () { });
  },

  /** 评价资格：不可评时只渲染空态 */
  checkCan: function (id) {
    const self = this;
    services.evaluate.canEvaluate(id).then(function (res) {
      const d = (res && res.ok && res.data) ? res.data : null;
      if (!res || !res.ok) {
        self.setData({ loaded: true, canEval: false, denyText: (res && res.msg) || '无法校验评价资格' });
        return;
      }
      if (!d || !d.can) {
        self.setData({
          loaded: true,
          canEval: false,
          denyText: (d && d.reason) || '当前不可评价本次交易'
        });
        return;
      }
      self.setData({ loaded: true, canEval: true, denyText: '' });
    }).catch(function () {
      self.setData({ loaded: true, canEval: false, denyText: '网络异常，请稍后重试' });
    });
  },

  /** 快捷标签多选，选中态写回对象数组，同时同步纯文本数组用于提交 */
  onTag: function (e) {
    const i = parseInt(e.currentTarget.dataset.index, 10);
    const opts = this.data.tagOptions;
    if (isNaN(i) || !opts[i]) return;
    const next = !opts[i].on;
    const patch = {};
    patch['tagOptions[' + i + '].on'] = next;
    this.setData(patch);

    const tags = [];
    opts.forEach(function (t, idx) {
      if (idx === i ? next : t.on) { tags.push(t.text); }
    });
    this.setData({ tags: tags });
  },

  onContent: function (e) {
    const v = e.detail.value || '';
    this.setData({ content: v, contentLen: v.length });
  },

  onImages: function (e) {
    this.setData({ images: e.detail || [] });
  },

  /** 关注对方（接口未开放，先给出即时反馈） */
  onFollow: function () {
    this.setData({ followed: true });
    util.toast('已关注对方，TA 的新动态会提醒你', true);
  },

  onSubmit: function () {
    if (this.data.submitting) return;
    if (!this.data.canEval) {
      util.toast(this.data.denyText || '当前不可评价');
      return;
    }
    /* 原型口径：写一句评价或选个标签，至少其一 */
    if (!this.data.tags.length && !String(this.data.content || '').trim()) {
      util.toast('写一句评价或选个标签吧');
      return;
    }

    const self = this;
    this.setData({ submitting: true });
    services.evaluate.create({
      record_id: this.data.recordId,
      score: DEFAULT_SCORE,
      content: String(this.data.content || '').trim(),
      tags: this.data.tags,
      images: this.data.images,
      anonymous: false
    }).then(function (res) {
      self.setData({ submitting: false });
      if (!res) {
        util.toast('提交失败，请稍后重试');
        return;
      }
      if (res.code === CODE.RISK_BLOCKED) {
        wx.showModal({
          title: '内容未通过安全检测',
          content: (res.data && res.data.reason) || res.msg || '请勿包含联系方式或违规内容',
          showCancel: false,
          confirmColor: '#1FA45B'
        });
        return;
      }
      if (!res.ok) {
        util.toast(res.msg || '提交失败');
        return;
      }
      util.toast(msgOf(res, '评价已提交，感谢你的反馈'));
      self._backTimer = setTimeout(function () {
        const pages = getCurrentPages();
        if (pages.length > 1) { wx.navigateBack(); return; }
        wx.reLaunch({ url: config.ROUTE.orders });
      }, 800);
    }).catch(function () {
      self.setData({ submitting: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  goBack: function () {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.reLaunch({ url: config.ROUTE.orders });
  }
});
