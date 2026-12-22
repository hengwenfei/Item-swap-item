/**
 * 邀请码输入条（V2-plan.2，dev-plan-v2 §3 P2；原型 register step0 L592-602）
 * 注册 step0 的选填邀请码输入 + 奖励提示；纯受控组件，值由宿主页持有：
 *   <regbar value="{{inviteCode}}" bind:change="onInviteCode" />
 * change 事件 detail = { value }；奖励值读 coin.rules 的 invite_success（后台可配，
 * 未拉取时回退内置默认，禁止写死）。
 */
const services = require('../../services/index');

Component({
  properties: {
    value: { type: String, value: '' }
  },

  data: {
    /** 填写邀请码注册成功后邀请人获得的柚币（invite_success 内置默认） */
    reward: 30
  },

  lifetimes: {
    attached: function () {
      const self = this;
      const apply = function () {
        const r = services.coin.rule('invite_success');
        const d = r ? (Number(r.delta) || 0) : 0;
        if (r && r.enabled !== false && d > 0) { self.setData({ reward: d }); }
      };
      apply();                              // 未拉取时先按内置默认渲染
      services.coin.rules().then(apply);    // 拉到后台配置后再校正
    }
  },

  methods: {
    onInput: function (e) {
      this.triggerEvent('change', { value: e.detail.value });
    }
  }
});
