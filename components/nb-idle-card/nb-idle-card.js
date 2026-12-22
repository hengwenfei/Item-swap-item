/**
 * 闲置瀑布流卡（原型 idleCard() 需求文档/index1.html L2914-2940）
 * 竖版大图 + 左上角交易模式圆标 + 2 行标题 + 价格/想换 + 头像「用户 · 小区」；
 * 置顶卡走浅绿底 + 品牌绿描边；已完成叠轻中性蒙版 + 印章（原型 soldMask）。
 * item 约定：页面经 dict.postToView('goods', row) 后传入；commName 由页面附加。
 * 事件契约：tap({ id })。
 */
const dict = require('../../core/dict');

Component({
  properties: {
    item: { type: Object, value: {}, observer: '_calc' }
  },

  data: {
    done: false,
    isTop: false,
    mode: '',
    modeCls: 'exchange',
    modeIcon: '🔄',
    priceText: '',
    doneText: '',
    stampCls: 'done',
    coverText: '',
    avatarText: '邻'
  },

  methods: {
    _calc: function (v) {
      if (!v) return;
      /* 已完成判定：状态归组命中，或成交落过 deal_time（老数据兜底） */
      const done = dict.statusToFilter('goods', v.status) === dict.FILTER.DONE || !!v.deal_time;
      const type = v.type || '';
      const isSale = type === 'sale';
      const isRent = type === 'rent';
      const isGive = type === 'give';
      const mode = v.mode || dict.typeToMode('goods', type) || '置换';
      const raw = v.want || v.exchange_for || '';
      const exchange = String(raw).replace(/^想换[:：]?/, '').slice(0, 10);
      const nick = String(v.nickName || '邻居');
      const unit = v.price_unit ? '/' + v.price_unit : '';

      let priceText = exchange ? '🔄 ' + exchange : '🔄 置换';
      if (isSale) priceText = '￥' + (v.price || '面议');
      if (isRent) priceText = v.price ? '￥' + v.price + unit : '面议';
      if (isGive) priceText = '免费 · 自取';

      this.setData({
        done: done,
        isTop: Number(v.top) === 1,
        mode: mode,
        modeCls: isSale ? 'sale' : isRent ? 'rent' : isGive ? 'give' : 'exchange',
        modeIcon: isSale ? '🏷️' : isRent ? '🔁' : isGive ? '🎁' : '🔄',
        priceText: priceText,
        /* 完成标记统一「已完成」，与甲方标注一致 */
        doneText: '已完成',
        stampCls: 'done',
        coverText: v.cover_text || String(v.title || '闲').slice(0, 1),
        avatarText: nick.slice(0, 1)
      });
    },

    onTap: function () {
      this.triggerEvent('tap', { id: this.data.item.id });
    }
  }
});
