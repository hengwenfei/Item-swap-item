/**
 * 首页轮播卡（P3）：banners 集合线上数据 + 自绘指示点
 * 原型 banner()（需求文档/index1.html L478-500）：浅黄卡 + 主标/副标 +
 *   右侧块（视频缩略或 emoji）+ 自绘点位切换（当前档加宽）。
 *
 * 图片数组（banner.images，最多 9 张，本次新增）：
 *   有 images → 首张做 banner 背景图（aspectFill 铺满），文字叠在上层；
 *              点击 banner 先 wx.previewImage 把全部图铺开，再触发 emit tap 让页面跳转。
 *   无 images → 保持原 emoji / video 块右侧布局。
 *
 * 点击 emit tap({index, banner})；跳转分发与 banner_click 埋点由页面处理。
 */
Component({
  properties: {
    banners: { type: Array, value: [] }
  },

  data: {
    cur: 0
  },

  methods: {
    onChange: function (e) {
      this.setData({ cur: e.detail.current });
    },

    onDot: function (e) {
      this.setData({ cur: e.currentTarget.dataset.i });
    },

    onTap: function (e) {
      var i = Number(e.currentTarget.dataset.i);
      var banner = this.data.banners[i];
      if (!banner) return;
      /* 有图 banner：先 previewImage 全部图片，再走常规跳转 */
      var imgs = Array.isArray(banner.images) ? banner.images.filter(Boolean) : [];
      if (imgs.length) {
        wx.previewImage({ current: imgs[0], urls: imgs });
      }
      this.triggerEvent('tap', { index: i, banner: banner });
    }
  }
});
