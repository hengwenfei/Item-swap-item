/**
 * 趣味标签引擎（dev-plan-v2 §3 P3 homeHotSec：服务端 8 条规则，每人 ≤2 个）
 *
 * ❗ 本文件是 mock / cloud 两侧共用的唯一事实源：
 *   · mock 侧 adapters/mock/* 直接 require 本文件；
 *   · 云函数侧由 scripts/sync-cloud-lib.js 按 COPY_FROM_CORE 原样复制为
 *     _shared/funtags.js（与 crypto.js 同机制），保证两侧规则零漂移。
 *   · 命名避开 profile.js：user 云函数目录下的 profile.js 是档案业务文件，两者无关联。
 *
 * 输入为五维行为统计（counts）：swap 成交数 / want 求物数 / dazi 搭子数 /
 * feed 动态数 / news 投稿数，全部是非负整数。
 *
 * 组局类标签（组团高手 / 局气担当 / 六边形邻居 / 自来熟）依赖 dazi 维度统计，
 * dev-plan-v2 标注「组局类标注二期」：规则保留、数据从 dazi_posts 现有集合统计，
 * 一期该集合已有数据（smoke-cloud-p3 已覆盖 dazi 域），不违背降级决策。
 */
function funTags(c) {
  const u = {
    swap: Number(c && c.swap) || 0,
    want: Number(c && c.want) || 0,
    dazi: Number(c && c.dazi) || 0,
    feed: Number(c && c.feed) || 0,
    news: Number(c && c.news) || 0
  };
  const t = [];
  if (u.swap >= 10) { t.push('旧物中转站'); } else if (u.swap >= 5) { t.push('置换热心人'); }
  if (u.want >= 4) { t.push('捡漏猎手'); }
  if (u.dazi >= 12) { t.push('组团高手'); } else if (u.dazi >= 6) { t.push('局气担当'); }
  if (u.feed >= 30) { t.push('小区百事通'); } else if (u.feed >= 16) { t.push('生活观察家'); }
  if (u.news >= 12) { t.push('周边活地图'); } else if (u.news >= 6) { t.push('热心播报员'); }
  if (u.swap >= 8 && u.dazi >= 8 && u.feed >= 15) { t.push('六边形邻居'); }
  if (u.dazi >= 6 && u.feed >= 16 && t.length < 2) { t.push('自来熟'); }
  if (!t.length) { t.push('低调好邻居'); }
  return t.slice(0, 2);
}

module.exports = {
  funTags: funTags
};
