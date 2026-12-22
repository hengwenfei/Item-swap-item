/**
 * 帖子服务工厂（闲置帖 / 求物帖共用）
 *
 * 两类帖子字段与状态机高度同构，差异用 KINDS 元数据描述，避免两份实现行为漂移。
 * 本层负责：登录与管控守卫、字段校验、机器初审、频次限制、免责协议、操作日志、通知。
 * 数据读写一律委派给 adapters，不感知 mock / cloud。
 */
const config = require('../core/config');
const store = require('../core/store');
const util = require('../core/util');
const risk = require('../core/risk');
const logger = require('../core/logger');
const location = require('../core/location');
const subscribe = require('../core/subscribe');
const errcode = require('../core/errcode');
const upload = require('../core/upload');
const adapters = require('../adapters/index');
const action = require('../utils/action');
const configService = require('./config.service');
const userService = require('./user.service');

const KINDS = {
  goods: {
    label: '闲置帖',
    postType: 'goods',
    imageMax: config.LIMITS.MAX_GOODS_IMAGES,
    publishAction: logger.ACTION.PUBLISH_GOODS,
    typeField: 'type',
    typeValues: [
      config.GOODS_TYPE.EXCHANGE,
      config.GOODS_TYPE.SALE,
      config.GOODS_TYPE.RENT,
      config.GOODS_TYPE.GIVE
    ],
    typeText: config.GOODS_TYPE_TEXT,
    detailRoute: config.ROUTE.goodsDetail,
    openStatus: config.GOODS_STATUS.OPEN
  },
  want: {
    label: '求物帖',
    postType: 'want',
    imageMax: config.LIMITS.MAX_WANT_IMAGES,
    publishAction: logger.ACTION.PUBLISH_WANT,
    typeField: 'want_type',
    typeValues: [config.WANT_TYPE.EXCHANGE, config.WANT_TYPE.PURCHASE],
    typeText: config.WANT_TYPE_TEXT,
    detailRoute: config.ROUTE.wantDetail,
    openStatus: config.WANT_STATUS.VALID
  }
};

function api(kind) { return adapters[kind]; }
function meta(kind) { return KINDS[kind]; }

function create(kind) {
  const m = meta(kind);

  /* ---------------- 校验 ---------------- */

  /**
   * 表单校验，供发布页实时提示与提交前统一拦截
   * @returns {{pass:Boolean, msg:String}}
   */
  function validate(form) {
    const f = form || {};
    const L = config.LIMITS;
    const title = String(f.title || '').trim();
    if (!title) return { pass: false, msg: '请填写标题' };
    if (title.length > L.TITLE_MAX) return { pass: false, msg: '标题不超过 ' + L.TITLE_MAX + ' 字' };

    const desc = String(f.description || '').trim();
    if (!desc) return { pass: false, msg: '请填写详细描述' };
    if (desc.length > L.DESC_MAX) return { pass: false, msg: '描述不超过 ' + L.DESC_MAX + ' 字' };

    if (!f.category) return { pass: false, msg: '请选择物品分类' };

    const typeVal = f[m.typeField];
    if (!typeVal || m.typeValues.indexOf(typeVal) === -1) {
      return { pass: false, msg: '请选择' + m.label + '类型' };
    }

    const images = f.images || [];
    if (images.length > m.imageMax) return { pass: false, msg: '图片最多 ' + m.imageMax + ' 张' };

    const radius = parseInt(f.expose_radius, 10);
    if (radius && (radius < 1 || radius > configService.maxRadius())) {
      return { pass: false, msg: '曝光半径可选 1-' + configService.maxRadius() + 'km' };
    }

    if (kind === 'goods') {
      if (!f.condition) return { pass: false, msg: '请选择物品成色' };
      if (typeVal === config.GOODS_TYPE.EXCHANGE) {
        const ex = String(f.exchange_for || '').trim();
        if (!ex) return { pass: false, msg: '置换模式下需填写期望交换的物品' };
        if (ex.length > L.WANT_ITEM_MAX) return { pass: false, msg: '期望交换物品不超过 ' + L.WANT_ITEM_MAX + ' 字' };
      } else if (typeVal === config.GOODS_TYPE.RENT) {
        const price = parseFloat(f.price);
        if (isNaN(price) || price <= 0) return { pass: false, msg: '请填写正确的租用价格' };
        if (!String(f.price_unit || '').trim()) return { pass: false, msg: '请选择计价单位' };
      } else if (typeVal === config.GOODS_TYPE.GIVE) {
        if (!String(f.pickup_addr || '').trim()) return { pass: false, msg: '请填写取货地址' };
      } else {
        const price = parseFloat(f.price);
        if (isNaN(price) || price < 0) return { pass: false, msg: '请填写正确的出售价格' };
      }
      if (String(f.defect || '').length > L.DEFECT_MAX) {
        return { pass: false, msg: '瑕疵说明不超过 ' + L.DEFECT_MAX + ' 字' };
      }
    } else {
      if (typeVal === config.WANT_TYPE.EXCHANGE) {
        const offer = String(f.offer_desc || '').trim();
        if (!offer) return { pass: false, msg: '置换模式下需填写可提供的交换物' };
        if (offer.length > L.WANT_ITEM_MAX) return { pass: false, msg: '可提供交换物不超过 ' + L.WANT_ITEM_MAX + ' 字' };
      } else {
        const price = parseFloat(f.max_price);
        if (isNaN(price) || price < 0) return { pass: false, msg: '请填写正确的可接受价格' };
      }
    }
    return { pass: true, msg: '' };
  }

  /** 机器初审：违禁物品 + 违禁词 + 图片数量 */
  function machineAudit(form) {
    const f = form || {};
    const goodsCheck = risk.checkForbiddenGoods([f.title, f.description, f.category, f.exchange_for, f.offer_desc].join(' '));
    if (!goodsCheck.pass) {
      return {
        pass: false,
        reason: '命中违禁物品清单：' + goodsCheck.found.join('、'),
        hits: goodsCheck.found.map(function (w) { return { word: w, typeText: '违禁物品' }; })
      };
    }
    const fields = {
      title: f.title,
      description: f.description,
      exchange_for: f.exchange_for,
      offer_desc: f.offer_desc,
      defect: f.defect,
      pickup_addr: f.pickup_addr,
      rent_req: f.rent_req,
      neg: f.neg
    };
    const textCheck = risk.checkPublish(fields);
    if (!textCheck.pass) {
      return { pass: false, reason: textCheck.reason, hits: textCheck.hits };
    }
    const imgCheck = risk.checkImages(f.images, m.imageMax);
    if (!imgCheck.pass) return { pass: false, reason: imgCheck.reason, hits: [] };
    return { pass: true, reason: '', hits: [], needAsyncAudit: imgCheck.needAsyncAudit };
  }

  /* ---------------- 查询 ---------------- */

  /** 注入定位、分页等上下文，页面只需传业务筛选条件。
   *  列表按 3 公里曝光、不再按小区隔离；community_id 仅作为无定位时的圆心兜底。 */
  function withContext(query) {
    const q = Object.assign({}, query || {});
    const loc = store.getLocation();
    if (loc && q.longitude === undefined) {
      q.longitude = loc.longitude;
      q.latitude = loc.latitude;
    }
    if (!q.community_id) {
      const user = store.getUser();
      q.community_id = (user && user.community_id) || '';
    }
    q.viewer = store.getUser();
    q.page = q.page || 1;
    q.pageSize = q.pageSize || config.LIMITS.PAGE_SIZE;
    q.radius = q.radius || configService.maxRadius();
    q.has_location = !!(q.longitude && q.latitude);
    return q;
  }

  function list(query) {
    return api(kind).list(withContext(query));
  }

  /**
   * 详情。opts.rawIds 为真时返回原始 cloud:// fileID（编辑回填专用）：
   * 默认出口会把 fileID 换成 10 分钟签名链接，编辑保存若原样写回，签名过期即挂图。
   */
  function detail(id, opts) {
    const user = store.getUser();
    return api(kind).detail(id, user ? user.user_id : '', opts && opts.rawIds ? 1 : undefined);
  }

  /** 我的发布（含待审核 / 已驳回 / 已下架全部状态） */
  function mine(query) {
    return userService.requireLogin().then(function (me) {
      const q = Object.assign({}, query || {});
      q.page = q.page || 1;
      q.pageSize = q.pageSize || config.LIMITS.PAGE_SIZE;
      return api(kind).listMine(me.user_id, q);
    }).catch(function (e) { return e; });
  }

  /** 申请置换时可选的「我的在架帖子」 */
  function selectable() {
    return userService.requireLogin().then(function (me) {
      return api(kind).listSelectableForApply(me.user_id);
    }).catch(function (e) { return e; });
  }

  function dailyCount() {
    const user = store.getUser();
    if (!user) return Promise.resolve(util.ok(0));
    return api(kind).dailyCount(user.user_id);
  }

  /* ---------------- 写入 ---------------- */

  /**
   * 发布
   * 流程：守卫 → 开关 → 免责 → 定位 → 校验 → 频次 → 机器初审 → 落库 → 日志
   */
  function publish(form) {
    return userService.guard().then(function (me) {
      if (!configService.isOpen()) {
        return Promise.reject(util.fail(errcode.CODE.MODULE_CLOSED, configService.closedTip()));
      }
      if (!userService.hasAgreed()) {
        return Promise.reject(util.fail(errcode.CODE.STATE_INVALID, '请先阅读并勾选《邻里二手置换免责协议》'));
      }
      const check = validate(form);
      if (!check.pass) return Promise.reject(util.fail(errcode.CODE.PARAM_INVALID, check.msg));

      // 需求：开启定位后才可发布帖子
      const loc = store.getLocation();
      const locPromise = location.isValidCoords(loc && loc.longitude, loc && loc.latitude)
        ? Promise.resolve(loc)
        : location.getLocation({ force: true }).catch(function () { return null; });

      return locPromise.then(function (pos) {
        if (!location.isValidCoords(pos && pos.longitude, pos && pos.latitude)) {
          return Promise.reject(util.fail(errcode.CODE.STATE_INVALID, configService.text('text_location_tip', config.TEXTS.locationTip)));
        }

        const limit = configService.maxDailyPublish();
        return api(kind).dailyCount(me.user_id).then(function (cntRes) {
          const used = cntRes.ok ? (cntRes.data || 0) : 0;
          if (used >= limit) {
            return Promise.reject(util.fail(errcode.CODE.LIMIT_EXCEED, configService.text('text_daily_limit', config.TEXTS.dailyLimit), { used: used, limit: limit }));
          }

          const audit = machineAudit(form);
          const payload = Object.assign({}, form, {
            user_id: me.user_id,
            nickName: me.nickName,
            avatar: me.avatar || '',
            community_id: (me.community_id || form.community_id || config.COMMUNITY.DEFAULT_ID),
            longitude: pos.longitude,
            latitude: pos.latitude,
            expose_radius: parseInt(form.expose_radius, 10) || 1,
            audit_status: audit.pass ? config.AUDIT_STATUS.PASS : config.AUDIT_STATUS.MACHINE_REJECT,
            reject_reason: audit.pass ? '' : audit.reason
          });

          return api(kind).create(payload).then(function (res) {
            if (!res.ok) return res;
            const post = res.data;

            if (!audit.pass) {
              logger.write({
                action: logger.ACTION.MACHINE_REJECT,
                target_type: m.postType,
                target_id: post.id,
                remark: audit.reason,
                operator_id: me.user_id
              });
              return util.fail(errcode.CODE.AUDIT_REJECT, risk.forbiddenTip(), { post: post, reason: audit.reason, hits: audit.hits });
            }

            logger.write({
              action: m.publishAction,
              target_type: m.postType,
              target_id: post.id,
              remark: post.title,
              operator_id: me.user_id
            });
            /* V2-plan.2 埋点：行为流记发布（机审通过即直接上架的提交），
               交易漏斗记 swap 域发起（bizId=帖子 id，与 admin.funnel 明细回查口径一致） */
            action.act(kind === 'goods' ? 'publish_swap' : 'publish_want', m.postType, post.id);
            action.trade('swap', post.id, 'create');
            return util.ok(post, '发布成功，已展示给周边邻居');
          });
        });
      });
    }).catch(function (e) { return e; });
  }

  /** 编辑（仅本人，且未成交） */
  function edit(id, form) {
    return userService.requireLogin().then(function (me) {
      return api(kind).detail(id, me.user_id).then(function (res) {
        if (!res.ok) return res;
        const post = res.data;
        if (String(post.user_id) !== String(me.user_id)) {
          return util.fail(errcode.CODE.NO_PERMISSION, '只能修改自己发布的内容');
        }
        if ([config.GOODS_STATUS.DONE, config.GOODS_STATUS.NEGOTIATING].indexOf(post.status) > -1) {
          return util.fail(errcode.CODE.STATE_INVALID, '当前状态下不可修改');
        }
        const merged = Object.assign({}, post, form || {});
        const check = validate(merged);
        if (!check.pass) return util.fail(errcode.CODE.PARAM_INVALID, check.msg);

        const audit = machineAudit(merged);
        const patch = Object.assign({}, form);
        delete patch.id;
        delete patch.user_id;
        // 内容变更后重跑机审：通过 → 直接回上架态；命中 → rejected 留档，不允许留在上架态
        patch.audit_status = audit.pass ? config.AUDIT_STATUS.PASS : config.AUDIT_STATUS.MACHINE_REJECT;
        patch.reject_reason = audit.pass ? '' : audit.reason;
        patch.status = audit.pass ? m.openStatus : 'rejected';

        const doUpdate = function (p) {
          return api(kind).update(id, p, me.user_id).then(function (upRes) {
            if (!upRes.ok) return upRes;
            if (!audit.pass) {
              logger.write({ action: logger.ACTION.MACHINE_REJECT, target_type: m.postType, target_id: id, remark: audit.reason, operator_id: me.user_id });
              return util.fail(errcode.CODE.AUDIT_REJECT, risk.forbiddenTip(), { reason: audit.reason, hits: audit.hits });
            }
            logger.write({ action: m.publishAction, target_type: m.postType, target_id: id, remark: '编辑重提：' + (p.title || post.title), operator_id: me.user_id });
            return util.ok(upRes.data, '修改已保存');
          });
        };
        /* 编辑回填的图片：详情接口给的是带签名的临时链接，原样存回会在签名过期后变灰。
           这里统一归一为云存储 fileID（cloud:// 透传、https 下载转存、本地路径直传），
           已损坏的历史 https 图也能在编辑保存时顺势转存自愈。 */
        if (patch.images && patch.images.length) {
          return upload.normalizeToCloud(patch.images).then(function (ids) {
            patch.images = ids;
            return doUpdate(patch);
          });
        }
        return doUpdate(patch);
      });
    }).catch(function (e) { return e; });
  }

  /** 下架（本人或管理员） */
  function offline(id, reason) {
    return userService.requireLogin().then(function (me) {
      return api(kind).offline(id, me.user_id, reason || '用户主动下架').then(function (res) {
        if (res.ok) {
          logger.write({ action: logger.ACTION.OFFLINE, target_type: m.postType, target_id: id, remark: reason || '用户主动下架', operator_id: me.user_id });
        }
        return res;
      });
    }).catch(function (e) { return e; });
  }

  /** 重新上架（仅已下架可恢复，恢复后重新参与排序曝光） */
  function republish(id) {
    return userService.requireLogin().then(function (me) {
      return api(kind).republish(id, me.user_id).then(function (res) {
        if (res.ok) {
          logger.write({ action: logger.ACTION.REPUBLISH, target_type: m.postType, target_id: id, operator_id: me.user_id });
        }
        return res;
      });
    }).catch(function (e) { return e; });
  }

  /** 暂停 / 恢复接收申请 */
  function setPause(id, flag) {
    return userService.requireLogin().then(function (me) {
      return api(kind).setPause(id, flag ? 1 : 0, me.user_id).then(function (res) {
        if (res.ok) {
          logger.write({
            action: flag ? logger.ACTION.PAUSE_APPLY : logger.ACTION.RESUME_APPLY,
            target_type: m.postType,
            target_id: id,
            operator_id: me.user_id
          });
        }
        return res;
      });
    }).catch(function (e) { return e; });
  }

  /* ---------------- 管理端 ---------------- */

  function pendingAudit(query) {
    return api(kind).listPendingAudit(Object.assign({ page: 1, pageSize: config.LIMITS.PAGE_SIZE }, query || {}));
  }

  /**
   * 人工审核
   * @param {Object} payload { audit_status: pass|manual_reject, audit_remark, reject_reason, operator_id }
   */
  function audit(id, payload) {
    const p = payload || {};
    return userService.requireLogin().then(function (me) {
      const body = Object.assign({}, p, { operator_id: p.operator_id || me.user_id });
      return api(kind).audit(id, body).then(function (res) {
        if (!res.ok) return res;
        const post = res.data || {};
        const passed = post.status !== 'rejected';
        logger.write({
          action: passed ? logger.ACTION.AUDIT_PASS : logger.ACTION.AUDIT_REJECT,
          target_type: m.postType,
          target_id: id,
          remark: post.reject_reason || body.audit_remark || '',
          operator_id: body.operator_id
        });
        subscribe.notify({
          user_id: post.user_id,
          type: passed ? 'audit_pass' : 'audit_reject',
          title: passed ? '帖子审核通过' : '帖子审核未通过',
          content: passed ? '《' + post.title + '》已通过审核，正在展示给周边邻居。'
            : '《' + post.title + '》未通过审核：' + (post.reject_reason || '内容不符合社区规范'),
          route: m.detailRoute + '?id=' + id,
          biz_id: id
        });
        return res;
      });
    }).catch(function (e) { return e; });
  }

  /**
   * 置顶 / 取消置顶（管理台，P7）：is_top 只影响公开列表默认排序，
   * 云侧 needAdmin 兜底；本地快检避免无谓请求。
   */
  function setTop(id, flag) {
    if (!userService.isAdmin()) {
      return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
    }
    return api(kind).setTop(id, flag ? 1 : 0).then(function (res) {
      if (res.ok) {
        logger.write({
          action: logger.ACTION.SET_TOP,
          target_type: m.postType,
          target_id: id,
          remark: flag ? '管理台置顶' : '管理台取消置顶',
          operator_id: (store.getUser() || {}).user_id || ''
        });
      }
      return res;
    });
  }

  /** 物理删除（仅 admin，云侧 needAdmin 兜底；删帖不可逆，本地快检先行） */
  function remove(id) {
    if (!userService.isAdmin()) {
      return Promise.resolve(util.fail(errcode.CODE.NO_PERMISSION, '需要管理员权限'));
    }
    return api(kind).remove(id).then(function (res) {
      if (res.ok) {
        logger.write({
          action: logger.ACTION.POST_REMOVE,
          target_type: m.postType,
          target_id: id,
          remark: '管理台删除',
          operator_id: (store.getUser() || {}).user_id || ''
        });
      }
      return res;
    });
  }

  return {
    kind: kind,
    meta: m,
    validate: validate,
    machineAudit: machineAudit,
    list: list,
    detail: detail,
    mine: mine,
    selectable: selectable,
    dailyCount: dailyCount,
    publish: publish,
    edit: edit,
    offline: offline,
    republish: republish,
    setPause: setPause,
    setTop: setTop,
    remove: remove,
    pendingAudit: pendingAudit,
    audit: audit,
    withContext: withContext
  };
}

/* ---------------- 物品评论（goods / want 共用） ---------------- */

/** 解析评论目标类型：只接受 goods / want，避免拼错时静默落到某一类 */
function commentKind(payload) {
  const type = payload && payload.post_type;
  return (type === 'goods' || type === 'want') ? type : '';
}

/**
 * 发表评论。payload: { post_type: 'goods'|'want', post_id, content, reply_to }
 * reply_to 非空表示回复某条评论（挂到该评论的 replies 下，不新增一级评论）。
 * 落库与通知由适配层完成（mock 本地表 / cloud post 云函数）。
 */
function comment(payload) {
  const p = payload || {};
  const kind = commentKind(p);
  if (!kind) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '帖子类型不合法'));
  if (!p.post_id) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '缺少帖子 id'));
  const content = String(p.content || '').trim();
  if (!content) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '请填写评论内容'));
  return userService.requireLogin().then(function () {
    return adapters[kind].comment(p.post_id, content, p.reply_to || '');
  }).catch(function (e) { return e; });
}

/** 删除评论。payload: { post_type: 'goods'|'want', post_id, comment_id } */
function deleteComment(payload) {
  const p = payload || {};
  const kind = commentKind(p);
  if (!kind) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '帖子类型不合法'));
  if (!p.post_id) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '缺少帖子 id'));
  if (!p.comment_id) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '缺少评论 id'));
  return userService.requireLogin().then(function () {
    return adapters[kind].deleteComment(p.post_id, p.comment_id);
  }).catch(function (e) { return e; });
}

/** 删除回复。payload: { post_type, post_id, comment_id, reply_id } */
function deleteReply(payload) {
  const p = payload || {};
  const kind = commentKind(p);
  if (!kind) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '帖子类型不合法'));
  if (!p.post_id) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '缺少帖子 id'));
  if (!p.comment_id || !p.reply_id) return Promise.resolve(util.fail(errcode.CODE.PARAM_INVALID, '缺少回复参数'));
  return userService.requireLogin().then(function () {
    return adapters[kind].deleteReply(p.post_id, p.comment_id, p.reply_id);
  }).catch(function (e) { return e; });
}

module.exports = {
  create: create,
  KINDS: KINDS,
  comment: comment,
  deleteComment: deleteComment,
  deleteReply: deleteReply
};
