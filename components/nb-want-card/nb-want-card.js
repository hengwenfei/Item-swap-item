/**
 * 求物瀑布流卡（原型 wantCard() 需求文档/index1.html L2958-2967）
 * 珊瑚橘底 + 深色字：标题 + 状态 tag + 🙏想要（=description）+ 🎁可交换 + 头像「用户 · 时间」+ 分类。
 * item 约定：页面经 dict.postToView('want', row) 后传入；offer 为 offer_desc 的原型别名。
 * 事件契约：tap({ id })。
 */
const dict = require('../../core/dict');

Component({
  properties: {
    item: { type: Object, value: {}, observer: '_calc' }
  },

  data: {
    done: false,
    catSwap: '',
    offer: '',
    avatarText: '邻'
  },

  methods: {
    _calc: function (v) {
      if (!v) return;
      const done = dict.statusToFilter('want', v.status) === dict.FILTER.DONE;
      const nick = String(v.nickName || '邻居');
      this.setData({
        done: done,
        catSwap: dict.catToSwap(v.category),
        offer: v.offer || v.offer_desc || '',
        avatarText: nick.slice(0, 1)
      });
    },

    onTap: function () {
      this.triggerEvent('tap', { id: this.data.item.id });
    }
  }
});
