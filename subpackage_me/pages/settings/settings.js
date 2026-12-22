/**
 * 个人信息设置（P7，原型 settings L1064-1086）：资料卡 + 实名与身份 + 我的小区
 * 一期编辑：头像（选图上传云存储）/ 昵称 / 签名走 showModal editable，性别 / 生日走 picker；
 * 均经 services.user.update 落库并 persistUser（服务层已处理）。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');
const upload = require('../../../core/upload');

const GENDER = ['保密', '男', '女'];

/**
 * 身份角标：业主角标只认业主认证（owner_verified），未认证时不展示；
 * 物业 / 平台管理员与主理人保留各自身份标签。
 */
function roleBadge(me) {
  if (me.role === 'property_admin' || me.role === 'super_admin') {
    return config.ROLE_BADGE[me.role];
  }
  if (me.role === 'host') return config.ROLE_BADGE.host;
  if (me.owner_verified === 1 || me.owner_verified === true) {
    return config.ROLE_BADGE.ownerVerified;
  }
  return config.ROLE_BADGE.none;
}

Page({
  data: {
    logged: false,
    avatarText: '邻',
    avatar: '',
    /** 头像图加载失败兜底标记：true 时回落到首字母头像 */
    avatarErr: false,
    nickName: '',
    gender: 0,
    genderRange: GENDER,
    genderText: '保密',
    birthday: '',
    signature: '',
    roleTag: { label: '', cls: '' },
    /* comms 主数据：[{ id, name, current }] */
    comms: [],
    commCount: 0,
    commMax: config.LIMITS.MAX_COMMUNITIES
  },

  onShow: function () {
    this.loadUser();
  },

  loadUser: function () {
    const self = this;
    const me = services.user.current();
    if (!me) {
      wx.navigateTo({ url: config.ROUTE.login });
      return;
    }
    const gIdx = GENDER.indexOf(me.gender || '保密');
    this.setData({
      logged: true,
      avatarText: String(me.nickName || '邻').substr(0, 1),
      avatar: me.avatar || '',
      avatarErr: false,
      nickName: me.nickName || '',
      gender: gIdx > -1 ? gIdx : 0,
      genderText: GENDER[gIdx > -1 ? gIdx : 0],
      birthday: me.birthday || '',
      signature: me.signature || '',
      roleTag: roleBadge(me),
      commCount: (me.comms && me.comms.length) || (me.community_id ? 1 : 0)
    });
    this.loadComms(me);
  },

  /** comms id 列表 → 主数据名称（当前小区打标） */
  loadComms: function (me) {
    const self = this;
    const mine = (me.comms && me.comms.length ? me.comms : (me.community_id ? [me.community_id] : []));
    if (!mine.length) { this.setData({ comms: [] }); return; }
    services.user.listCommunities({ ids: mine }).then(function (res) {
      if (!res || !res.ok) return;
      const all = (res.data && res.data.list) || [];
      const rows = mine.map(function (id) {
        const hit = all.filter(function (c) { return String(c.id) === String(id); })[0];
        return {
          id: id,
          name: hit ? hit.name : id,
          current: String(id) === String(me.community_id || '')
        };
      });
      self.setData({ comms: rows });
    }).catch(function () {});
  },

  /* ---------------- 资料编辑 ---------------- */

  /**
   * 更换头像：选图 → 压缩 → 上传（云开发落 fileID）→ 落库。
   * 复用 core/upload.pick，与发布图片同一条链路（云模式直传云存储）。
   * 落库后 persistUser 刷新本地 user，列表/详情的头像靠 hydrateAuthors 实时回填。
   */
  onAvatar: function () {
    const self = this;
    upload.pick(1, []).then(function (urls) {
      const url = (urls && urls[0]) || '';
      if (!url) return;
      util.loading('保存中');
      services.user.update({ avatar: url }).then(function (r) {
        util.hideLoading();
        if (!r || !r.ok) {
          util.toast((r && r.msg) || '保存失败');
          return;
        }
        util.toast('头像已更新');
        self.loadUser();
      }).catch(function () {
        util.hideLoading();
        util.toast('保存失败');
      });
    }).catch(function () {});
  },

  /** showModal editable 通用输入弹窗 */
  editField: function (title, value, key, cb) {
    const self = this;
    wx.showModal({
      title: title,
      editable: true,
      placeholderText: title,
      content: value || '',
      success: function (res) {
        if (!res.confirm) return;
        const v = String(res.content || '').trim();
        if (!v) return util.toast('内容不能为空');
        const patch = {};
        patch[key] = v;
        services.user.update(patch).then(function (r) {
          if (!r || !r.ok) {
            util.toast((r && r.msg) || '保存失败');
            return;
          }
          util.toast('已保存');
          self.loadUser();
          if (cb) cb(v);
        });
      }
    });
  },

  onNick: function () {
    this.editField('修改昵称', this.data.nickName, 'nickName');
  },

  onSignature: function () {
    this.editField('修改个性签名', this.data.signature, 'signature');
  },

  onGender: function (e) {
    const self = this;
    const idx = Number(e.detail.value) || 0;
    services.user.update({ gender: GENDER[idx] }).then(function (r) {
      if (!r || !r.ok) return;
      self.loadUser();
    });
  },

  onBirthday: function (e) {
    const self = this;
    services.user.update({ birthday: e.detail.value }).then(function (r) {
      if (!r || !r.ok) return;
      self.loadUser();
    });
  },

  /** 头像图加载失败（云图偶发超时等）：回落首字母头像，不留空白 */
  onAvatarErr: function () {
    if (!this.data.avatarErr) this.setData({ avatarErr: true });
  },

  /* ---------------- 跳转 ---------------- */

  onAddComm: function () {
    wx.navigateTo({ url: config.ROUTE.communityAdd });
  },

  onAgreement: function () {
    wx.navigateTo({ url: config.ROUTE.agreement });
  }
});
