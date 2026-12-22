/**
 * 业主认证（subpackage_me）
 *
 * 与「实名认证」区分：
 *   实名 = 身份证实名（verify 页），微信登录已自动落档；
 *   业主 = 证明你是「当前所选小区」的业主，凭小区凭证照片认证。
 * 流程（对齐原型 verify L2136-2175）：勾选凭证类型（至少 1 项）→ 上传凭证照片
 *   → 云端 OCR 识别 → 与小区名匹配 → 命中自动通过（owner_verified=1），
 *   未命中转人工审核（owner_status=1）。房号沿用档案值（OCR 识别），无手输框。
 * 角标口径：只有 owner_verified=1 才在帖子展示「已认证业主」，未认证不展示任何身份角标。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

/** 凭证类型（原型 L2164：水电物业缴费凭证 / 购房合同 / 租房合同 / 房主证明，可多选） */
const DOC_OPTS = ['水电物业缴费凭证', '购房合同', '租房合同', '房主证明'];

Page({
  data: {
    /** none 未认证 / pending 审核中 / ok 已通过 / rejected 已驳回 */
    status: 'none',
    communityId: '',
    communityName: '',
    room: '',
    remark: '',
    images: [],
    imgMax: 3,
    docOpts: DOC_OPTS,
    /** { 凭证类型: true } 选中映射 */
    docTypes: {},
    submitting: false
  },

  onLoad: function () {
    this.refresh();
  },

  /** 读本地档案（登录态由 bootstrap 恢复，requireLogin 在提交时兜底） */
  refresh: function () {
    const me = services.user.current();
    if (!me) {
      this.setData({ status: 'none' });
      return;
    }
    const ok = Number(me.owner_verified) === 1 || me.owner_verified === true;
    let status = 'none';
    if (ok) status = 'ok';
    else if (Number(me.owner_status) === config.VERIFY_STATUS.PENDING) status = 'pending';
    else if (Number(me.owner_status) === config.VERIFY_STATUS.REJECTED) status = 'rejected';

    this.setData({
      status: status,
      communityId: me.community_id || '',
      room: me.owner_building_room || '',
      remark: me.owner_remark || '',
      images: me.owner_bill ? [me.owner_bill] : []
    });
    this.loadCommName(me.community_id || '');
  },

  loadCommName: function (cid) {
    const self = this;
    if (!cid) {
      this.setData({ communityName: '' });
      return;
    }
    services.user.listCommunities({ ids: [cid] }).then(function (res) {
      if (!res || !res.ok) return;
      const hit = ((res.data && res.data.list) || [])[0];
      self.setData({ communityName: hit ? (hit.name || '') : '' });
    }).catch(function () {});
  },

  /** 凭证类型多选（原型 S.verifyDocs 交互） */
  onDocToggle: function (e) {
    const doc = e.currentTarget.dataset.doc || '';
    if (!doc) return;
    const docTypes = Object.assign({}, this.data.docTypes);
    if (docTypes[doc]) delete docTypes[doc];
    else docTypes[doc] = true;
    this.setData({ docTypes: docTypes });
  },

  /** 上传凭证照片（追加，imgMax 上限） */
  onUpload: function () {
    const self = this;
    const left = this.data.imgMax - (this.data.images || []).length;
    if (left <= 0) {
      util.toast('最多上传 ' + this.data.imgMax + ' 张');
      return;
    }
    wx.chooseMedia({
      count: left,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: function (res) {
        const add = (res.tempFiles || []).map(function (f) { return f.tempFilePath; });
        if (!add.length) return;
        self.setData({ images: self.data.images.concat(add).slice(0, self.data.imgMax) });
      }
    });
  },

  onDelImage: function (e) {
    const i = Number(e.currentTarget.dataset.index);
    if (isNaN(i)) return;
    const images = this.data.images.slice();
    images.splice(i, 1);
    this.setData({ images: images });
  },

  /** 稍后再说：返回上一页继续浏览 */
  goBack: function () {
    wx.navigateBack({ fail: function () { wx.switchTab({ url: '/pages/index/index' }); } });
  },

  onSubmit: function () {
    const self = this;
    if (this.data.submitting) return;
    if (this.data.status === 'ok') {
      util.toast('已完成业主认证');
      return;
    }
    if (this.data.status === 'pending') {
      util.toast('认证审核中，请耐心等待');
      return;
    }
    if (!this.data.communityId) {
      util.toast('请先在「我的」页选择需要认证的小区');
      return;
    }
    const docTypes = Object.keys(this.data.docTypes || {}).filter(function (k) { return self.data.docTypes[k]; });
    if (!docTypes.length) {
      util.toast('请选择凭证类型（至少 1 项）');
      return;
    }
    const bill = (this.data.images || [])[0];
    if (!bill) {
      util.toast('请上传小区凭证照片');
      return;
    }

    this.setData({ submitting: true });
    util.loading('识别凭证中');
    services.user.submitOwnerVerify({
      bill: bill,
      doc_types: docTypes,
      community_id: this.data.communityId,
      building_room: String(this.data.room || '').trim()
    }).then(function (res) {
      wx.hideLoading();
      self.setData({ submitting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '提交失败，请稍后再试');
        return;
      }
      if (res.data && res.data.auto_passed) {
        util.toast('认证通过，你现在是已认证业主', true);
      } else {
        util.toast('已提交，工作人员会在 1 个工作日内完成审核', true);
      }
      self.refresh();
      setTimeout(function () { wx.navigateBack(); }, 800);
    }).catch(function () {
      wx.hideLoading();
      self.setData({ submitting: false });
      util.toast('网络异常，请稍后重试');
    });
  }
});
