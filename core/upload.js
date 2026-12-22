/**
 * 图片选择 / 压缩 / 上传
 * - 云开发模式：wx.cloud.uploadFile 直传云存储，落 fileID（cloud-collections.md 契约）
 * - 独立模拟模式：模块自有上传能力（本地 saveFile 持久化，保证 Mock 数据跨会话可见）
 * - 宿主集成模式：调用宿主上传接口（附录D 前端契约第 4 条）
 */
const store = require('./store');
const util = require('./util');
const env = require('./env');

/** 选择图片（相册/拍照） */
function chooseImages(count) {
  return new Promise(function (resolve, reject) {
    wx.chooseMedia({
      count: count,
      mediaType: ['image'],
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: function (res) {
        resolve((res.tempFiles || []).map(function (f) { return f.tempFilePath; }));
      },
      fail: reject
    });
  });
}

/** 压缩图片（失败时回退原图） */
function compress(filePath) {
  return new Promise(function (resolve) {
    wx.compressImage({
      src: filePath,
      quality: 70,
      success: function (res) { resolve(res.tempFilePath || filePath); },
      fail: function () { resolve(filePath); }
    });
  });
}

/** 模拟模式：保存为本地持久文件，保证刷新后仍可预览 */
function saveLocal(filePath) {
  return new Promise(function (resolve) {
    try {
      wx.getFileSystemManager().saveFile({
        tempFilePath: filePath,
        success: function (res) { resolve(res.savedFilePath || filePath); },
        fail: function () { resolve(filePath); }
      });
    } catch (e) {
      resolve(filePath);
    }
  });
}

/**
 * 上传到指定 HTTP 接口，带宿主下发的 token
 * 只有宿主集成模式会走到，与 apiMode 无关，故直接放在本文件而不是抽一层网络封装
 */
function uploadFile(url, filePath, name, formData) {
  const user = store.getUser() || {};
  return new Promise(function (resolve, reject) {
    wx.uploadFile({
      url: url,
      filePath: filePath,
      name: name || 'file',
      formData: formData || {},
      header: { 'authorization': user.token ? 'Bearer ' + user.token : '' },
      success: function (res) {
        try {
          const body = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
          // 宿主返回体形态不固定，url / data 有一个就算成功
          if (body && (body.code === 0 || body.url || body.data)) resolve(body.data || body);
          else reject(body || res);
        } catch (e) {
          reject(e);
        }
      },
      fail: reject
    });
  });
}

/** 宿主集成模式：上传到宿主接口，返回可访问 URL */
function uploadToHost(filePath) {
  const url = store.getRuntime().hostUploadUrl;
  if (!url) {
    // 未配置宿主上传接口时降级为本地保存，保证流程不中断（仅开发期）
    return saveLocal(filePath);
  }
  return uploadFile(url, filePath, 'file', {
    scene: 'exchange',
    user_id: store.getUserId()
  }).then(function (res) {
    return (res && (res.url || res.fileUrl || res.path)) || filePath;
  }).catch(function () {
    return filePath;
  });
}

/** 取文件扩展名（微信临时路径一般带后缀，取不到时按类型兜底） */
function extOf(filePath, kind) {
  const m = /\.(png|jpe?g|gif|webp|bmp|mp4|mov|m4v|3gp|webm)$/i.exec(String(filePath || ''));
  if (m) { return m[0].toLowerCase(); }
  return kind === 'video' ? '.mp4' : '.jpg';
}

/** 标记「上传阶段失败」，供 pick 区分「用户取消选图」与「真的没传上去」 */
function uploadError(err) {
  const e = new Error('图片上传失败');
  e.uploadFailed = true;
  e.cause = err;
  return e;
}

/**
 * 云开发模式：直传云存储拿 fileID（P6 图片消息链路）
 * 集合字段按 fileID 设计（cloud-collections.md）。
 * 失败必须抛出：绝不能把设备本地临时路径写进云端数据库——
 * 那个路径只有发送者本机存在，对方拿到的就是一张永远加载不出来的图。
 */
function uploadToCloud(filePath, kind) {
  return new Promise(function (resolve, reject) {
    try {
      if (!env.isCloudAvailable() || !wx.cloud || !wx.cloud.uploadFile) {
        reject(uploadError('云开发不可用'));
        return;
      }
      const cloudPath = 'im/' + (store.getUserId() || 'anon') + '/'
        + Date.now() + '_' + Math.floor(Math.random() * 1000000) + extOf(filePath, kind);
      wx.cloud.uploadFile({
        cloudPath: cloudPath,
        filePath: filePath,
        success: function (res) {
          if (res && res.fileID) { resolve(res.fileID); return; }
          reject(uploadError('未返回 fileID'));
        },
        fail: function (err) { reject(uploadError(err)); }
      });
    } catch (e) {
      reject(uploadError(e));
    }
  });
}

/** 按运行模式选上传落点：cloud 直传云存储 > host 宿主接口 > 本地持久化 */
function pickSink() {
  if (store.isCloudApi() && env.isCloudAvailable()) { return uploadToCloud; }
  if (store.isHost()) { return uploadToHost; }
  return saveLocal;
}

/**
 * 选择 + 压缩 + 上传，返回可直接入库的图片地址数组
 * 云模式上传失败时整体放弃并提示，避免把仅本机可用的路径写进云端
 * @param {Number} count 最多可选张数
 * @param {Array} exist 已有图片（用于计算剩余额度）
 */
function pick(count, exist) {
  const used = (exist || []).length;
  const remain = Math.max(0, Number(count) - used);
  if (remain <= 0) {
    util.toast('最多上传 ' + count + ' 张图片');
    return Promise.resolve([]);
  }
  return chooseImages(remain).then(function (paths) {
    return Promise.all(paths.map(function (p) { return compress(p); })).then(function (compressed) {
      const handler = pickSink();
      return Promise.all(compressed.map(function (p) { return handler(p); }));
    });
  }).catch(function (err) {
    /* 用户取消选图时静默退出，真正的上传失败要明确提示 */
    if (err && err.uploadFailed) {
      util.toast('图片上传失败，请检查网络后重试');
    }
    return [];
  });
}

/**
 * 把编辑场景回填的图片地址归一为可长期入库的形态（云模式）：
 *  - cloud:// fileID 原样保留；
 *  - 本机临时路径（wxfile:// / http://tmp/）直传云存储；
 *  - https 临时链接（详情接口 resolveFileIds 签发的带签名地址）下载后转存——
 *    否则「编辑不改图直接保存」会把过期即死的签名链接写回库，重新登录后图片全灰。
 * 任一环失败都保留原地址，不阻塞编辑保存。
 */
function normalizeToCloud(urls) {
  return Promise.all(([].concat(urls || [])).map(function (u) {
    if (!u) { return Promise.resolve(u); }
    if (/^cloud:\/\//.test(u)) { return Promise.resolve(u); }
    if (/^https?:\/\//i.test(u)) {
      /* 存量坏数据自愈：旧版本编辑保存过签名链接的帖子，再次编辑保存时
         用原生 wx.downloadFile 拉回本地转存为永久 fileID。
         注意 wx.cloud.downloadFile 只认 fileID 不认 url，不能用它下载签名链接。 */
      return new Promise(function (resolve) {
        if (!env.isCloudAvailable()) { resolve(u); return; }
        wx.downloadFile({
          url: u,
          success: function (r) {
            if (r.statusCode !== 200 || !r.tempFilePath) { resolve(u); return; }
            uploadToCloud(r.tempFilePath).then(resolve).catch(function () { resolve(u); });
          },
          fail: function () { resolve(u); }
        });
      });
    }
    /* 本机临时路径：直传，失败保留原地址 */
    return uploadToCloud(u).catch(function () { return u; });
  }));
}

/** 图片预览 */
function preview(urls, current) {
  if (!urls || !urls.length) return;
  wx.previewImage({ urls: urls, current: current || urls[0] });
}

/** 选择图片 + 视频（动图按图片返回，保留原始动画） */
function chooseMixed(count) {
  return new Promise(function (resolve, reject) {
    wx.chooseMedia({
      count: count,
      mediaType: ['image', 'video'],
      sizeType: ['compressed', 'original'],
      sourceType: ['album', 'camera'],
      maxDuration: 60,
      camera: 'back',
      success: function (res) { resolve(res.tempFiles || []); },
      fail: reject
    });
  });
}

/** GIF/动图与视频不压缩：压缩会丢动画帧或损坏视频 */
function needCompress(path, kind) {
  if (kind === 'video') return false;
  return !/\.(gif|webp)$/i.test(String(path || ''));
}

/** 按运行模式上传单个文件（kind 决定云存储扩展名兜底） */
function uploadOne(path, kind) {
  return pickSink()(path, kind);
}

/**
 * 选择并上传「图片 / 动图 / 视频」混合媒体，返回可入库的有序数组：
 *   [{ type:'image'|'video', url, poster, w, h, duration }]
 * 顺序即展示顺序，首项作为封面；视频的 poster 由 chooseMedia 首帧缩略图上传得到。
 * @param {Number} count 最多可选数量（含已有）
 * @param {Array} exist 已有媒体
 */
function pickMedia(count, exist) {
  const used = (exist || []).length;
  const remain = Math.max(0, Number(count) - used);
  if (remain <= 0) {
    util.toast('最多上传 ' + count + ' 个图片或视频');
    return Promise.resolve([]);
  }
  return chooseMixed(remain).then(function (files) {
    return Promise.all(files.map(function (f) {
      const kind = f.fileType === 'video' ? 'video' : 'image';
      const src = f.tempFilePath;
      const item = {
        type: kind,
        url: '',
        poster: '',
        w: Number(f.width) || 0,
        h: Number(f.height) || 0,
        duration: Number(f.duration) || 0
      };
      const task = needCompress(src, kind) ? compress(src) : Promise.resolve(src);
      return task.then(function (path) {
        return uploadOne(path, kind);
      }).then(function (url) {
        item.url = url;
        if (kind !== 'video' || !f.thumbTempFilePath) { return item; }
        /* 视频封面：chooseMedia 自带首帧缩略图，一并上传，列表/详情可直接展示 */
        return uploadOne(f.thumbTempFilePath, 'image').then(function (poster) {
          item.poster = poster || '';
          return item;
        });
      });
    }));
  }).catch(function (err) {
    if (err && err.uploadFailed) {
      util.toast('图片/视频上传失败，请检查网络后重试');
    }
    return [];
  });
}

/** 混合媒体预览：优先 wx.previewMedia，低版本降级为只预览图片 */
function previewMedia(media, index) {
  const items = media || [];
  if (!items.length) return;
  const i = Math.max(0, Math.min(Number(index) || 0, items.length - 1));
  if (wx.previewMedia) {
    wx.previewMedia({
      sources: items.map(function (m) {
        return {
          url: m.url,
          type: m.type === 'video' ? 'video' : 'image',
          poster: m.poster || ''
        };
      }),
      current: i
    });
    return;
  }
  let current = '';
  const urls = [];
  items.forEach(function (m) {
    if (m.type === 'video') return;
    if (urls.length === i) { current = m.url; }
    urls.push(m.url);
  });
  if (urls.length) { wx.previewImage({ urls: urls, current: current || urls[0] }); }
}

module.exports = {
  chooseImages: chooseImages,
  compress: compress,
  saveLocal: saveLocal,
  uploadToHost: uploadToHost,
  uploadToCloud: uploadToCloud,
  pick: pick,
  pickMedia: pickMedia,
  normalizeToCloud: normalizeToCloud,
  preview: preview,
  previewMedia: previewMedia
};
