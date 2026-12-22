/**
 * 我的关注 / 我的粉丝（原型 followList / fansList，index.html L2431-2458）
 * 入口：我的页「已关注 N 人」「粉丝 N 人」
 * 交互：点击整行进入该用户主页；关注列表可取关，粉丝列表可回关；右侧可发起聊天。
 */
const services = require('../../../services/index');
const util = require('../../../core/util');
const config = require('../../../core/config');

Page({
  data: {
    type: 'follow',
    isFans: false,
    list: [],
    total: 0,
    loading: true,
    acting: false
  },

  onLoad: function (options) {
    const type = (options && options.type) === 'fans' ? 'fans' : 'follow';
    this.setData({ type: type, isFans: type === 'fans' });
    wx.setNavigationBarTitle({ title: type === 'fans' ? '我的粉丝' : '我的关注' });
    this.load();
  },

  onShow: function () {
    /* 从用户主页返回后刷新：对方可能在主页里改了关注关系 */
    if (this._loaded) this.load();
  },

  load: function () {
    const self = this;
    this.setData({ loading: true });
    const req = this.data.isFans ? services.user.listFans() : services.user.listFollowing();
    req.then(function (res) {
      const ok = res && res.ok;
      const list = ok ? ((res.data && res.data.list) || []) : [];
      self._loaded = true;
      self.setData({
        loading: false,
        total: ok ? (res.data.total || list.length) : 0,
        list: list.map(function (u) {
          return Object.assign({}, u, {
            avatarText: String(u.nickName || '邻').substr(0, 1),
            tagLabel: u.owner_verified ? '认证业主' : '业主'
          });
        })
      });
      if (!ok) util.toast((res && res.msg) || '列表加载失败');
    }).catch(function () {
      self._loaded = true;
      self.setData({ loading: false, list: [], total: 0 });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 点击整行：进入该用户主页 */
  onUser: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: config.ROUTE.userHome + '?id=' + id });
  },

  /** 关注列表：取消关注并移出列表 */
  onUnfollow: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id || this.data.acting) return;
    const self = this;
    this.setData({ acting: true });
    services.user.toggleFollow(id).then(function (res) {
      self.setData({ acting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      const list = self.data.list.filter(function (u) { return String(u.id) !== String(id); });
      self.setData({ list: list, total: list.length });
      util.toast('已取消关注');
    }).catch(function () {
      self.setData({ acting: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 粉丝列表：回关 / 取消回关 */
  onFollowBack: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id || this.data.acting) return;
    const self = this;
    this.setData({ acting: true });
    services.user.toggleFollow(id).then(function (res) {
      self.setData({ acting: false });
      if (!res || !res.ok) {
        util.toast((res && res.msg) || '操作失败');
        return;
      }
      const following = !!(res.data && res.data.following);
      const list = self.data.list.map(function (u) {
        return String(u.id) === String(id) ? Object.assign({}, u, { following: following }) : u;
      });
      self.setData({ list: list });
      util.toast(following ? '已回关' : '已取消回关');
    }).catch(function () {
      self.setData({ acting: false });
      util.toast('网络异常，请稍后重试');
    });
  },

  /** 空态：回首页逛逛 */
  onGoIndex: function () {
    wx.switchTab({ url: config.ROUTE.home });
  },

  /** 打招呼：幂等建 greet 会话后进入聊天页 */
  onChat: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    util.loading('打开会话');
    services.chat.ensureConv('greet', id).then(function (res) {
      util.hideLoading();
      const sid = res && res.ok && res.data ? res.data.session_id : '';
      if (!sid) {
        util.toast((res && res.msg) || '暂时无法发起聊天');
        return;
      }
      wx.navigateTo({ url: config.ROUTE.chat + '?session_id=' + sid });
    }).catch(function () {
      util.hideLoading();
      util.toast('网络异常，请稍后重试');
    });
  }
});
