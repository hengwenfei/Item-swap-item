/**
 * 全局搜索（原型 globalSearch / searchResultsHTML L1417-1446）
 * 覆盖：动态 / 商家 / 社区资讯 / 社区活动 / 闲置 / 找搭子 / 求购。
 * 结果按类型分组，供搜索页与首页行内搜索复用。
 */
const services = require('../services/index');

const TYPE_ORDER = ['动态', '商家', '社区资讯', '社区活动', '闲置', '找搭子', '求购'];
const PAGE_SIZE = 30;

function listOf(res) {
  return (res && res.ok && res.data && res.data.list) || [];
}

function joinText(arr) {
  return arr.filter(Boolean).join(' · ');
}

function hit(kw, fields) {
  return fields.some(function (v) {
    return String(v == null ? '' : v).toLowerCase().indexOf(kw) > -1;
  });
}

/**
 * @param {String} keyword
 * @returns {Promise<{ groups: Array<{type:String,count:Number,rows:Array}>, total:Number }>}
 */
function search(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return Promise.resolve({ groups: [], total: 0 });
  const lower = kw.toLowerCase();

  return Promise.all([
    services.feed.list({ kw: kw, pageSize: PAGE_SIZE }),
    services.news.list({ kw: kw, pageSize: PAGE_SIZE * 2 }),
    services.goods.list({ keyword: kw, pageSize: PAGE_SIZE }),
    services.want.list({ keyword: kw, pageSize: PAGE_SIZE }),
    services.dazi.list({ pageSize: PAGE_SIZE * 2 })
  ]).then(function (all) {
    const bucket = {};
    const add = function (type, title, sub, kind, id) {
      if (!title) return;
      (bucket[type] = bucket[type] || []).push({
        key: type + '-' + id,
        id: id,
        kind: kind,
        title: title,
        sub: sub || ''
      });
    };

    listOf(all[0]).forEach(function (f) {
      add('动态', f.content, joinText([f.nickName || '邻居', f.cat]), 'feed', f.id);
    });

    listOf(all[1]).forEach(function (n) {
      const cat = String(n.cat || '');
      const type = cat === '活动' ? '社区活动' : (cat === '商家' ? '商家' : '社区资讯');
      add(type, n.title, joinText([n.source || cat, cat]), 'news', n.id);
    });

    listOf(all[2]).forEach(function (it) {
      add('闲置', it.title, joinText([it.type_text, it.category, it.distance_text]), 'goods', it.id);
    });

    listOf(all[3]).forEach(function (it) {
      add('求购', it.title, joinText([it.category, it.type_text]), 'want', it.id);
    });

    listOf(all[4]).filter(function (it) {
      return hit(lower, [it.title, it.description, it.cat]);
    }).forEach(function (it) {
      add('找搭子', it.title, joinText([it.cat, it.nickName]), 'dazi', it.id);
    });

    let total = 0;
    const groups = TYPE_ORDER.filter(function (t) { return bucket[t] && bucket[t].length; })
      .map(function (t) {
        total += bucket[t].length;
        return { type: t, count: bucket[t].length, rows: bucket[t] };
      });
    return { groups: groups, total: total };
  });
}

module.exports = {
  TYPE_ORDER: TYPE_ORDER,
  search: search
};
