/**
 * 发起置换申请半屏面板（P4）
 * 原型 applySheet（需求文档/index1.html L1640-1653）：标题 + 选一件自己的闲置
 *   （横滑 108px 卡、选中主色描边）+ 留言 + 柚币 guide + 提交。
 * 事件契约：close（关面板）/ success（申请落库成功，detail={id}）。
 * 提交走 services.apply.create（统一状态机入口），失败分支与 swap-apply 页
 *   保持同口径：风控拦截 / 重复申请 / 账号受限用 showModal 提示，其余 toast。
 * 埋点：want_apply（P4 白名单事件，闲置申请与求物回应共用）。
 * 旧 swap-apply 整页保留（管理入口仍引用），此面板为详情页主路径。
 */
const services = require('../../services/index');
const util = require('../../core/util');
const cloud = require('../../core/cloud');
const config = require('../../core/config');
const errcode = require('../../core/errcode');
const CODE = errcode.CODE;

Component({
  properties: {
    show: { type: Boolean, value: false },
    /** goods | want，与 apply.create 的 post_type 一致 */
    postType: { type: String, value: 'goods' },
    postId: { type: String, value: '' }
  },

  data: {
    offers: [],
    loaded: false,
    offerPostId: '',
    offerTitle: '',
    message: '',
    submitting: false,
    /** 成交奖励文案（coin.rules respond_success，后台可配；仅响应方获得） */
    guideText: '🍊 交易完成后，你将获得 15 枚柚币。'
  },

  lifetimes: {
    attached: function () {
      const self = this;
      services.coin.rules().then(function (res) {
        if (!res || !res.ok) { return; }
        const r = (res.data && res.data.map && res.data.map.respond_success) || null;
        const d = r ? (Number(r.delta) || 0) : 15;
        const on = !!r && r.enabled !== false && d > 0;
        self.setData({
          guideText: on
            ? '🍊 交易完成后，你将获得 ' + d + ' 枚柚币。'
            : '🍊 交易完成后可提升邻里信用。'
        });
      });
    }
  },

  observers: {
    show: function (v) {
      if (v) {
        // 复用面板时重置上次表单，再拉取可选闲置
        this.setData({ message: '', offerPostId: '', offerTitle: '', submitting: false });
        this.loadOffers();
      }
    }
  },

  methods: {
    /** 拦截面板内部点击冒泡到 mask，避免误关 */
    noop: function () {},

    /** 我的可交换闲置（selectable：本人 + visible + 非 pause；这里再排除目标帖与已完成） */
    loadOffers: function () {
      const self = this;
      return services.goods.selectable({}).then(function (res) {
        const rows = (res && res.ok)
          ? (Array.isArray(res.data) ? res.data : ((res.data && res.data.list) || []))
          : [];
        const offers = rows
          .filter(function (p) {
            return String(p.id) !== String(self.data.postId) && p.status !== 'done';
          })
          .map(function (p) {
            return {
              id: p.id,
              title: p.title || '',
              images: p.images || [],
              cover_text: p.cover_text || (p.title || '物').substr(0, 1)
            };
          });
        self.setData({ offers: offers, loaded: true });
      }).catch(function () {
        self.setData({ offers: [], loaded: true });
      });
    },

    /** 选择交换物：再次点击已选项可取消 */
    onSelectOffer: function (e) {
      const id = e.currentTarget.dataset.id;
      if (String(id) === String(this.data.offerPostId)) {
        this.setData({ offerPostId: '', offerTitle: '' });
        return;
      }
      this.setData({ offerPostId: id, offerTitle: e.currentTarget.dataset.title || '' });
    },

    /** 清空已选的交换物（显式入口，避免用户不知道要再点一次卡片） */
    onClearOffer: function () {
      this.setData({ offerPostId: '', offerTitle: '' });
    },

    onMessageInput: function (e) {
      this.setData({ message: e.detail.value || '' });
    },

    onClose: function () {
      if (this.data.submitting) return;
      this.triggerEvent('close');
    },

    goPublish: function () {
      wx.navigateTo({ url: config.ROUTE.publishGoods });
    },

    onSubmit: function () {
      const self = this;
      if (this.data.submitting) return;
      const message = String(this.data.message || '').trim();
      if (!message) {
        util.toast('请填写申请留言');
        return;
      }

      this.setData({ submitting: true });
      util.loading('提交中');
      services.apply.create({
        post_type: this.data.postType,
        post_id: this.data.postId,
        message: message,
        offer_post_id: this.data.offerPostId || '',
        offer_title: this.data.offerTitle || ''
      }).then(function (res) {
        util.hideLoading();
        self.setData({ submitting: false });

        if (res && res.ok) {
          cloud.track('want_apply', {
            post_type: self.data.postType,
            post_id: self.data.postId,
            has_offer: !!self.data.offerPostId
          });
          util.toast(res.msg || '置换申请已发送，对方同意后自动创建会话', true);
          self.triggerEvent('success', { id: res.data && res.data.id });
          return;
        }

        const code = (res && res.code) || 0;
        const msg = (res && res.msg) || '操作失败';
        if (code === CODE.RISK_BLOCKED) {
          wx.showModal({ title: '内容被安全拦截', content: msg, showCancel: false, confirmColor: '#1FA45B' });
        } else if (code === CODE.DUPLICATE) {
          wx.showModal({ title: '重复申请', content: msg, showCancel: false, confirmColor: '#1FA45B' });
        } else if (code === CODE.CONTROLLED) {
          wx.showModal({ title: '账号已被限制', content: msg, showCancel: false, confirmColor: '#1FA45B' });
        } else {
          util.toast(msg);
        }
      }).catch(function () {
        util.hideLoading();
        self.setData({ submitting: false });
      });
    }
  }
});
