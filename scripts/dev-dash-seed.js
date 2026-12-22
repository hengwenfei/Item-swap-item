/**
 * 真实环境看板「注册成功量」造数 / 一键清理
 *
 * 与 scripts/check-dash-reg.js 的区别：
 *   check-dash-reg.js  → 内存沙箱，验证计算逻辑，不碰线上
 *   本脚本             → 真实云环境，造数后可在后台管理页面肉眼验收，用完一键清
 *
 * 前置：admin 云函数已部署（含 admin/devseed.js 提供的 3 个 action）
 *       admin.devPlan / admin.devSeed / admin.devClean，均要求 super_admin。
 *
 * 用法：
 *   node scripts/dev-dash-seed.js plan           只读预览（不改库）
 *   node scripts/dev-dash-seed.js seed           先清后写，幂等
 *   node scripts/dev-dash-seed.js clean          按批次标记精确清理
 *
 * 可选参数：
 *   --cli            尝试用 CloudBase CLI 直接调用云函数（默认只打印命令）
 *   --batch=xxx      自定义批次标记（默认 dashreg，清理按它精确匹配）
 *   --env=xxx        覆盖环境 ID（默认读 env.config.js 的 cloudEnv）
 *
 * 不加 --cli 时脚本不产生任何网络请求，只输出「该执行的命令 + 期望验收值」。
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);

const MODE = argv.filter(function (a) { return a.indexOf('--') !== 0; })[0] || 'plan';
const WITH_CLI = argv.indexOf('--cli') > -1;
const batchArg = argv.filter(function (a) { return a.indexOf('--batch=') === 0; })[0];
const envArg = argv.filter(function (a) { return a.indexOf('--env=') === 0; })[0];

const BATCH = batchArg ? batchArg.split('=')[1] : 'dashreg';

if (['plan', 'seed', 'clean'].indexOf(MODE) === -1) {
  console.error('未知动作 "' + MODE + '"，只支持 plan / seed / clean');
  process.exit(1);
}

/* 读环境配置；读不到就让用户显式传 --env */
let env = {};
try {
  env = require(path.join(ROOT, 'env.config.js'));
} catch (e) {
  env = {};
}
const ENV_ID = envArg ? envArg.split('=')[1] : (env.cloudEnv || '');

const ACTION = {
  plan: 'admin.devPlan',
  seed: 'admin.devSeed',
  clean: 'admin.devClean'
}[MODE];

/* 与 cloudfunctions/admin/devseed.js 的 EXPECTED 保持一致 */
const EXPECTED = {
  days30: 5,
  days30IncludeFake: 6,
  days7: 3,
  days7IncludeFake: 4,
  days365: 9,
  uv30: 2
};

function out(s) { console.log(s); }

function printExpected() {
  out('');
  out('验收口径（后台 → 数据看板）：');
  out('  · 近30天 · 不勾含水军 · 全部小区   → 注册成功量应为 ' + EXPECTED.days30);
  out('  · 近30天 · 勾选「含水军数据」       → 应为 ' + EXPECTED.days30IncludeFake);
  out('  · 近一周 · 不勾含水军              → 应为 ' + EXPECTED.days7);
  out('  · 近一周 · 勾选「含水军数据」       → 应为 ' + EXPECTED.days7IncludeFake);
  out('  · 今年   · 不勾含水军              → 应为 ' + EXPECTED.days365);
  out('  · 近30天 UV                        → 应为 ' + EXPECTED.uv30);
  out('');
  out('注意：这批数据会同时出现在「用户管理」列表里（4 个「测试业主-x」），clean 后消失。');
}

function printManual() {
  out('');
  out('手工执行方式（任选其一）：');
  out('  A. 云开发控制台 → 云函数 → admin → 测试，请求参数填：');
  out('       {"action": "' + ACTION + '", "batch": "' + BATCH + '"}');
  out('  B. 开发者工具 → cloudfunctions/admin 右键「上传并部署」后，用 A 的方式触发');
  out('  C. 已登录 CloudBase CLI 时，加 --cli 重跑本脚本');
}

/** 用 CloudBase CLI 调云函数；返回是否成功 */
function invokeViaCli() {
  const params = JSON.stringify({ action: ACTION, batch: BATCH });
  const args = [
    '--yes', '@cloudbase/cli@latest',
    'functions:invoke', 'admin',
    '--params', params
  ];
  if (ENV_ID) { args.push('--envId', ENV_ID); }

  out('');
  out('执行：npx ' + args.join(' '));
  const res = spawnSync('npx', args, { stdio: 'inherit', shell: true });
  return res.status === 0;
}

function main() {
  out('真实环境看板造数 / 清理');
  out('  动作      ' + MODE + '（' + ACTION + '）');
  out('  批次标记  ' + BATCH);
  out('  云环境    ' + (ENV_ID || '(未配置，可用 --env=xxx 指定)'));

  if (MODE === 'plan') {
    out('');
    out('将写入：stats 20 条（15 条 register_done + 10 条 app_launch 干扰项）、users 4 条');
    printExpected();
  }

  if (MODE === 'seed') { printExpected(); }
  if (MODE === 'clean') {
    out('');
    out('将按 seed_batch="' + BATCH + '" 精确删除本工具造的行，不影响任何真实数据。');
  }

  if (WITH_CLI) {
    if (!ENV_ID) {
      out('');
      out('✗ 未拿到云环境 ID，无法调用。请在 env.config.js 配置 cloudEnv，或加 --env=xxx');
      process.exit(1);
    }
    const ok = invokeViaCli();
    if (!ok) {
      out('');
      out('✗ CloudBase CLI 调用失败（常见原因：未登录 / 未装 CLI / 网络受限）。');
      printManual();
      process.exit(1);
    }
    out('');
    out('✓ 已完成。' + (MODE === 'seed' ? '请到后台看板核对上面的验收口径。' : ''));
    return;
  }

  printManual();
}

main();
