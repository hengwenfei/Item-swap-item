/**
 * 生成 admin-web 自定义登录 ticket（一次性，本地跑）
 * 规范：控制台「环境 → 登录授权 → 自定义登录 → 私钥文件」JSON 里的
 *   private_key_id / env_id / private_key（PKCS#1 PEM），签发格式
 *   `<private_key_id>/@@/<JWT>` —— ⚠️ 不是裸 JWT，前缀那段是私钥 ID，
 *   服务端靠它定位公钥验签，漏了就报「无效的自定义登录token」。
 * JWT header：{ alg: RS256, typ: JWT }（kid 不进 header，在前缀里）
 * JWT payload：{ alg, env, iat, exp, uid, refresh, expire }，全部毫秒时间戳
 *   · uid    = 该 openid 在 users 表须有 role=super_admin / property_admin（管理员全量视图）
 *              或 role=host（主理人受限视图），否则 track.overview 报无权限
 *   · exp    = iat + 7200000（按运营要求放宽为 2 小时；官方服务端对 ticket 的实际
 *              有效期限制为 10 分钟，若粘贴后报「token 无效/过期」需把本值改回 600*1000）
 *   · refresh= 登录态自动续期窗口（毫秒），expire = iat + 7 天
 * 用法：node scripts/make-admin-ticket.js <openid> [--key <私钥json路径>] [--env <环境ID>]
 *   例：node scripts/make-admin-ticket.js oXxxxxxxxxxxxxxxxxxxxxxxxxxxxx
 *       --key "docs/tcb_custom_login_key(cloud1-d9gkbz6qaccc54044).json"
 *       --env cloud1-d9gkbz6qaccc54044
 * 产出粘到 admin-web 左下角登录框。默认私钥文件按 docs/tcb_custom_login_key(<env>).json 找。
 * 格式来源：官方 @cloudbase/node-sdk auth().createTicket() 实测比对（零依赖复刻，
 *   本项目 scripts 不装 npm 包；本脚本末尾用私钥导出公钥自验签，格式跑偏会当场报错）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ENV = 'cloud1-d9gkbz6qaccc54044';
const TICKET_EXP_MS = 2 * 60 * 60 * 1000;  // ticket 声明有效期 2 小时（官方服务端实际限制约 10 分钟，见文件头说明）
const REFRESH_MS = 60 * 60 * 1000;       // 登录态续期窗口，官方默认 1 小时
const EXPIRE_MS = 7 * 24 * 60 * 60 * 1000; // 官方固定 7 天

function arg(flag, dft) {
  const i = process.argv.indexOf(flag);
  return (i > -1 && process.argv[i + 1]) ? process.argv[i + 1] : dft;
}

const openid = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : '';
const envId = arg('--env', DEFAULT_ENV);
const keyPath = path.resolve(arg('--key', path.join(__dirname, '..', 'docs', `tcb_custom_login_key(${envId}).json`)));

if (!openid) {
  console.error('用法: node scripts/make-admin-ticket.js <openid> [--key <私钥json路径>] [--env <环境ID>]');
  process.exit(2);
}
if (!fs.existsSync(keyPath)) {
  console.error(`✗ 找不到私钥文件: ${keyPath}\n  请到控制台「环境 → 登录授权 → 自定义登录」下载私钥，或先开启自定义登录`);
  process.exit(2);
}

const keyJson = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
const privateKey = keyJson.private_key;
const keyId = keyJson.private_key_id;
if (!privateKey || !keyId) {
  console.error('✗ 私钥文件结构不符：缺 private_key / private_key_id 字段');
  process.exit(2);
}
if (keyJson.env_id && keyJson.env_id !== envId) {
  console.error(`✗ 私钥文件属于环境 ${keyJson.env_id}，与 --env ${envId} 不一致`);
  process.exit(2);
}

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const now = Date.now();
const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
/* 字段名与顺序对齐官方 SDK 实测产物 */
const payload = b64url(JSON.stringify({
  alg: 'RS256',
  env: envId,
  iat: now,
  exp: now + TICKET_EXP_MS,
  uid: openid,
  refresh: REFRESH_MS,
  expire: now + EXPIRE_MS
}));

const sig = b64url(crypto.createSign('RSA-SHA256').update(`${header}.${payload}`).end().sign(privateKey));
const ticket = `${keyId}/@@/${header}.${payload}.${sig}`;

/* 自验签：由私钥导出公钥回验，防手写签名/编码跑偏后静默产出废票 */
const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
const verified = crypto.createVerify('RSA-SHA256').update(`${header}.${payload}`).end()
  .verify(pub, Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));

console.log(ticket);
console.log('');
console.log(`uid=${openid}  env=${envId}  kid=${keyId}`);
console.log(`ticket 有效期 2 小时（至 ${new Date(now + TICKET_EXP_MS).toLocaleString('zh-CN')}），过期重跑本脚本即可`);
console.log(`自验签 ${verified ? '✓ 通过' : '✗ 失败——ticket 不可用，检查私钥格式'}`);
if (!verified) process.exit(1);
console.log('');
console.log('用法：打开 admin-web → 左下角登录框粘贴 → 登录');
console.log('前提：控制台已开启「自定义登录」，且该 openid 在 users 表 role 为管理员/主理人');
