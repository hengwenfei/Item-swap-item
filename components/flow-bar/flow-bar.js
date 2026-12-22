/**
 * 交易进度条（只读 5 步）
 * 对齐原型 flowBar：步骤圆点 + 连接线 + 顶部当前步骤文案。
 * 步骤含义：0 已发布 / 1 邻居响应 / 2 双方确认 / 3 交易完成 / 4 评价
 */
Component({
  properties: {
    step: { type: Number, value: 0 },
    title: { type: String, value: '交易进度' },
    labels: {
      type: Array,
      value: ['已发布', '邻居响应', '双方确认', '交易完成', '评价']
    }
  }
});
