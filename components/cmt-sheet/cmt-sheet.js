/**
 * 小红书式评论输入半屏弹层（原型 cmtSheet，开发需求1119/index.html L1348-1374）
 * 文本输入 + 表情面板 + 图片入口 + 发布。
 * 事件：close / send({ text, images })
 * 图片评论：一级评论可带 ≤3 图（noImage 属性为真时隐藏图片入口，回复场景用），
 * 选图走与聊天发图同源的 upload.pick（云模式落 cloud:// fileID / mock 落本地持久文件）。
 */
const util = require('../../core/util');
const upload = require('../../core/upload');

/** 原型 CMT_EMOJIS 同款 24 枚 */
const EMOJIS = [
  '😀', '😂', '🥰', '😍', '😜', '🤔', '😅', '😢', '😎', '🙄', '😭', '👍',
  '👏', '💪', '🎉', '❤️', '🔥', '✨', '🌈', '🍊', '🏠', '👋', '🙏', '💡'
];

/** 最多配几张评论图（与云端 comment 校验同值） */
const IMG_MAX = 3;

Component({
  properties: {
    show: { type: Boolean, value: false, observer: '_onShow' },
    placeholder: { type: String, value: '说点什么…' },
    maxlength: { type: Number, value: 200 },
    /** 回复场景禁用图片入口（回复暂不支持图） */
    noImage: { type: Boolean, value: false }
  },

  data: {
    text: '',
    emojiOpen: false,
    imgs: [],
    picking: false,
    /* 键盘高度（px）：弹层按此上移，避免被键盘遮挡；页面本身不随键盘上推 */
    kbH: 0,
    emojis: EMOJIS
  },

  methods: {
    _onShow: function (v) {
      if (v) this.setData({ text: '', emojiOpen: false, imgs: [], picking: false });
      else this.setData({ kbH: 0 });
    },

    noop: function () {},

    /** 键盘高度变化：adjust-position=false 时由弹层自己抬升 */
    onKbHeight: function (e) {
      const h = Math.max(0, Number(e && e.detail && e.detail.height) || 0);
      this.setData({ kbH: h });
    },

    onClose: function () {
      this.setData({ kbH: 0 });
      this.triggerEvent('close');
    },

    onInput: function (e) {
      this.setData({ text: e.detail.value });
    },

    onEmojiToggle: function () {
      this.setData({ emojiOpen: !this.data.emojiOpen });
    },

    /** 表情插入到光标末尾（与原型 cmtEmojiIns 一致） */
    onEmoji: function (e) {
      const emo = e.currentTarget.dataset.e || '';
      const next = (this.data.text || '') + emo;
      this.setData({ text: next.slice(0, this.data.maxlength) });
    },

    /** 选图（每次 1 张，选即压缩上传，聊天发图同链路），上限 3 张可删 */
    onImg: function () {
      if (this.data.picking) return;
      if (this.data.imgs.length >= IMG_MAX) {
        util.toast('最多配 ' + IMG_MAX + ' 张图');
        return;
      }
      const self = this;
      this.setData({ picking: true });
      console.log('[图评自检] 点了选图按钮');
      upload.pick(1).then(function (paths) {
        self.setData({ picking: false });
        console.log('[图评自检] 选图上传结果:', JSON.stringify(paths));
        if (!paths || !paths.length) return;   /* 用户取消选图 / 上传失败 */
        const imgs = self.data.imgs.concat(paths).slice(0, IMG_MAX);
        self.setData({ imgs: imgs });
      }).catch(function (e) {
        self.setData({ picking: false });
        console.log('[图评自检] 选图异常:', e && e.message);
      });
    },

    /** 删除已选图 */
    onImgDel: function (e) {
      const i = Number(e.currentTarget.dataset.i);
      if (!(i >= 0)) return;
      const imgs = this.data.imgs.slice();
      imgs.splice(i, 1);
      this.setData({ imgs: imgs });
    },

    /** 已选图放大预览 */
    onImgPreview: function (e) {
      const i = Number(e.currentTarget.dataset.i);
      if (!(i >= 0)) return;
      wx.previewImage({ urls: this.data.imgs, current: this.data.imgs[i] });
    },

    onSend: function () {
      const text = String(this.data.text || '').trim();
      const imgs = this.data.imgs;
      if (!text && !imgs.length) {
        util.toast('说点什么或配张图吧');
        return;
      }
      this.setData({ text: '', imgs: [] });
      console.log('[图评自检] 弹层发布, 文字:', JSON.stringify(text), '图:', JSON.stringify(imgs));
      this.triggerEvent('send', { text: text, images: imgs });
    }
  }
});
