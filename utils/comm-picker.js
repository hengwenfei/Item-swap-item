/**
 * 小区检索数据源（V2-plan.2 小区主数据 = docs/西安-二手房小区数据.csv，1w+ 条）
 *
 * 主数据量级上万条，选择器页不可能一次性拉到本地再过滤，所以统一走
 * services.user.listCommunities 的服务端检索：
 *   关键词 → keyword（全数字按小区编号、纯字母数字按拼音、含中文按名称，
 *            择一逻辑见 adapters/mock/user.js#kwField 与云侧 user/comm.js）
 *   定位   → lng + lat + radius，按距离升序，每行附 distance 文案
 *   分页   → page / pageSize，hasMore 驱动触底加载
 *
 * register step2 与 community-add 的检索交互完全一致，只有「选中后干什么」不同，
 * 因此本模块只管数据源与 comm.* 命名空间下的渲染态，选择态留给页面自己维护。
 *
 * 设计约束：
 *  1. seq 序号丢弃过期响应：连续改关键词时前一次请求可能后到，直接覆盖会让
 *     列表与输入框不一致，所以每次发请求都 bump seq，回来时比对。
 *  2. 关键词与定位正交：定位态下也能搜，query 同时带 keyword 与 lng/lat，
 *     服务端先按 geo_key 网格收窄候选再过滤名称。
 *  3. 定位半径固定取 config.COMMUNITY.MAX_RADIUS_KM：LBS 走 3×3 网格
 *     （gridKey 0.01° ≈ 1km），再大的半径超出网格覆盖，服务端也会 clamp 掉。
 *  4. 失败不清空已渲染列表：只把 loading 收掉，避免网络抖动让页面变白。
 *  5. 定位失败不再 toast：core/location.js#getLocation 非 silent 时已经
 *     弹过提示（含授权失败跳设置），这里重复弹会盖掉引导文案。
 */
const services = require('../services/index');
const util = require('../core/util');
const config = require('../core/config');
const location = require('../core/location');

/** 每页条数：与 db.paginate 默认档一致，够填满两屏又不至于一次拉太多 */
const PAGE_SIZE = 20;
/** 输入防抖：太短会把每个字符都打成一个请求，太长手感迟钝 */
const DEBOUNCE_MS = 350;

/** 页面 data 里 comm 命名空间的初始值 */
function defaults() {
  return {
    list: [],       // 已加载的小区行（追加式）
    kw: '',         // 搜索框受控值
    mode: 'score',  // score 评分降序 / loc 定位按距离升序
    total: 0,
    hasMore: false,
    loading: false,
    locating: false
  };
}

/**
 * @param {Object} page 页面实例（只用它的 setData）
 * @param {Object} opt
 *   opt.ns        data 命名空间，默认 'comm'
 *   opt.onChange  列表刷新后的回调 (rows)，页面在此加工派生态（如已加入标记）
 */
function create(page, opt) {
  const o = opt || {};
  const ns = o.ns || 'comm';

  const st = {
    list: [], kw: '', mode: 'score',
    lng: 0, lat: 0,
    page: 1, total: 0, hasMore: false,
    loading: false, locating: false, seq: 0
  };

  function set(patch) {
    const data = {};
    Object.keys(patch).forEach(function (k) { data[ns + '.' + k] = patch[k]; });
    page.setData(data);
  }

  /** 把内部态同步到 data 并通知页面 */
  function flush(extra) {
    set(Object.assign({
      list: st.list, total: st.total, hasMore: st.hasMore,
      loading: st.loading, locating: st.locating, mode: st.mode
    }, extra || {}));
    if (o.onChange) o.onChange(st.list);
  }

  function buildQuery(pg) {
    const q = { page: pg, pageSize: PAGE_SIZE };
    if (st.kw) q.keyword = st.kw;
    if (st.mode === 'loc' && st.lng) {
      q.lng = st.lng;
      q.lat = st.lat;
      q.radius = config.COMMUNITY.MAX_RADIUS_KM;
    }
    return q;
  }

  /**
   * 拉第 pg 页。pg=1 覆盖列表，pg>1 追加。
   * force=true 时无视在飞请求强行发起（靠 seq 让旧响应作废）——
   * 否则用户改关键词时若上一次还没回来，这次 reset 会被吞掉，列表与输入框不一致。
   */
  function fetch(pg, force) {
    if (st.loading && !force) return Promise.resolve();
    st.loading = true;
    const seq = ++st.seq;
    set({ loading: true });
    return services.user.listCommunities(buildQuery(pg)).then(function (res) {
      if (seq !== st.seq) return;
      st.loading = false;
      if (!res || !res.ok) { flush(); return; }
      const d = res.data || {};
      const rows = d.list || [];
      st.list = pg === 1 ? rows : st.list.concat(rows);
      st.page = pg;
      st.total = Number(d.total) || 0;
      st.hasMore = !!d.hasMore;
      flush();
    }).catch(function () {
      if (seq !== st.seq) return;
      st.loading = false;
      flush();
    });
  }

  /** 回到第一页重搜（改关键词、切定位、进出页面都用它） */
  function reset() {
    st.page = 1;
    return fetch(1, true);
  }

  /** 触底加载下一页 */
  function loadMore() {
    if (st.loading || !st.hasMore) return Promise.resolve();
    return fetch(st.page + 1, false);
  }

  const searchLater = util.debounce(function () { reset(); }, DEBOUNCE_MS);

  /** 搜索框 bindinput：受控写值 + 防抖重搜 */
  function input(e) {
    const raw = String((e && e.detail && e.detail.value) || '');
    st.kw = raw.trim();
    set({ kw: raw });
    searchLater();
  }

  /** 清空关键词：立即重搜，不等防抖 */
  function clearKw() {
    st.kw = '';
    set({ kw: '' });
    return reset();
  }

  /**
   * 切到定位模式（附近 MAX_RADIUS_KM 内按距离升序）；失败保持原模式与列表。
   * silent=true 时不弹任何提示（进页自动定位用），静默回退评分排序。
   */
  function locate(opt) {
    const silent = !!(opt && opt.silent);
    if (st.locating) return Promise.resolve();
    st.locating = true;
    set({ locating: true });
    const task = silent ? location.getLocationSilent() : location.getLocation({ force: true });
    return Promise.resolve(task).then(function (loc) {
      if (!loc) {
        st.locating = false;
        set({ locating: false });
        return;
      }
      st.locating = false;
      st.mode = 'loc';
      st.lng = loc.longitude;
      st.lat = loc.latitude;
      return reset();
    }).catch(function () {
      st.locating = false;
      set({ locating: false });
    });
  }

  /** 退出定位：回到全量评分降序 */
  function exitLoc() {
    st.mode = 'score';
    st.lng = 0;
    st.lat = 0;
    return reset();
  }

  return {
    defaults: defaults,
    init: reset,
    reset: reset,
    loadMore: loadMore,
    input: input,
    clearKw: clearKw,
    locate: locate,
    exitLoc: exitLoc,
    state: st
  };
}

module.exports = {
  create: create,
  defaults: defaults,
  PAGE_SIZE: PAGE_SIZE
};
