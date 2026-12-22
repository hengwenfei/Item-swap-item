/**
 * 发闲置（单页表单）
 * 原型 publishSwap（index.html L2554-2589）：交易方式 + 模式核心字段 + 标题 +
 *   商品详情 + 物品描述 + 备注说明 + 实拍图片 + 固定底栏，不带页内 Tab / 协议勾选。
 * 表单体抽成 swap-form-idle / swap-form-want 组件（页面提交时 selectComponent 取数），
 * 支持 `?tab=idle|want` 直达对应表单。
 * 规则：service validate 完整校验；错误码 3002（机器初审未过）/4002（当日超限）用 modal 提示。
 * 埋点：publish_submit（P4 白名单事件）。
 */
const services = require('../../services/index');
const store = require('../../core/store');
const util = require('../../core/util');
const config = require('../../core/config');
const cloud = require('../../core/cloud');
const auth = require('../../core/auth');

/** 交易方式 → 邻里帮圆点筛选文案（发布后回到对应筛选，确保能立刻看到刚发的内容） */
const MODE_TEXT = { sale: '卖', rent: '租', give: '送' };

Page({
  data: {
    tab: 'idle',
    isEdit: false,
    editId: '',
    submitting: false
  },

  onLoad: function (options) {
    /* 审核合规「先逛后登」：允许先看发布表单，提交时才引导登录 */
    const o = options || {};
    const tab = o.tab === 'want' ? 'want' : 'idle';
    const patch = { tab: tab };
    if (o.id) {
      patch.isEdit = true;
      patch.editId = String(o.id);
      wx.setNavigationBarTitle({ title: tab === 'want' ? '编辑求物' : '编辑闲置' });
    }
    this.setData(patch);
    if (o.id) this.loadDetail(String(o.id));
  },

  /** 编辑态：加载详情并回填表单组件 */
  loadDetail: function (id) {
    const self = this;
    const task = this.data.tab === 'want' ? services.want.detail(id) : services.goods.detail(id);
    task.then(function (res) {
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '加载失败');
        return;
      }
      /* 等组件渲染完成后再回填 */
      setTimeout(function () {
        const comp = self.selectComponent('#form');
        if (comp && comp.fill) comp.fill(res.data || {});
      }, 50);
    }).catch(function () {});
  },

  onSubmit: function () {
    const self = this;
    if (this.data.submitting) return;
    if (!auth.guestGuard('登录后才能发布')) return;

    const comp = this.selectComponent('#form');
    if (!comp) return;
    const r = comp.getData();
    if (!r.ok) {
      util.toast(r.msg);
      return;
    }

    const isWant = this.data.tab === 'want';
    const form = r.form;
    const check = isWant ? services.want.validate(form) : services.goods.validate(form);
    if (!check.pass) {
      util.toast(check.msg);
      return;
    }

    this.setData({ submitting: true });
    util.loading('提交中');
    const isEdit = this.data.isEdit;
    const task = isEdit
      ? (isWant ? services.want.edit(this.data.editId, form) : services.goods.edit(this.data.editId, form))
      : (isWant ? services.want.publish(form) : services.goods.publish(form));

    task.then(function (res) {
      util.hideLoading();
      self.setData({ submitting: false });
      if (res && res.ok) {
        cloud.track('publish_submit', { kind: self.data.tab });
        if (isEdit) {
          util.toast('已保存');
          setTimeout(function () { wx.navigateBack({ fail: function () { wx.reLaunch({ url: config.ROUTE.index }); } }); }, 800);
          return;
        }
        /* 发布成功 → 直接回邻里帮：闲置回「卖/租/送」对应筛选，求物回「想要」Tab */
        const mode = MODE_TEXT[(form && form.type) || ''] || '卖';
        store.setPendingNav({ block: 'swap', tab: isWant ? 'want' : 'idle', mode: mode });
        util.toast('发布成功');
        wx.switchTab({ url: config.ROUTE.neighbor });
        return;
      }
      const code = res && res.code;
      if (code === 3002) {
        wx.showModal({
          title: '内容未通过审核',
          content: (res.data && res.data.reason) || res.msg || '内容不符合社区规范',
          showCancel: false,
          confirmColor: '#1FA45B'
        });
        return;
      }
      if (code === 4002) {
        wx.showModal({
          title: '今日发布已达上限',
          content: (res && res.msg) || '请明天再试',
          showCancel: false,
          confirmColor: '#1FA45B'
        });
        return;
      }
      /* 未勾选免责协议：给出可执行的确认入口，确认落库后自动重试发布 */
      if (res && String(res.msg || '').indexOf('免责协议') > -1) {
        wx.showModal({
          title: '邻里二手置换免责协议',
          content: '发布闲置前需阅读并同意《邻里二手置换免责协议》，同意后将记录本次确认。',
          confirmText: '同意并发布',
          cancelText: '取消',
          confirmColor: '#1FA45B',
          success: function (m) {
            if (!m.confirm) return;
            services.user.agreeDisclaimer().then(function (r2) {
              if (!r2 || !r2.ok) {
                util.toast((r2 && r2.msg) || '操作失败，请稍后重试');
                return;
              }
              self.onSubmit();
            });
          }
        });
        return;
      }
      util.toast((res && res.msg) || '操作失败');
    }).catch(function () {
      util.hideLoading();
      self.setData({ submitting: false });
    });
  }
});
