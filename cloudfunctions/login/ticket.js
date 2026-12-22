/**
 * login 云函数 —— admin-web 自定义登录 ticket 云端签发（账密登录的出票段）
 *
 * 签发规范与 scripts/make-admin-ticket.js 逐行一致（零依赖复刻官方
 * @cloudbase/node-sdk auth().createTicket() 的产物格式）：
 *   `<private_key_id>/@@/<JWT>` —— 前缀是私钥 ID，服务端靠它定位公钥验签；
 *   JWT header { alg: RS256, typ: JWT }，payload { alg, env, iat, exp, uid,
 *   refresh, expire }（毫秒时间戳）。uid 必须是该管理员的 _openid ——
 *   lib.buildCtx() 对 web 端调用按 TCB_CUSTOM_USER_ID（即 uid）反查
 *   users._openid 认人，签错人整个后台都会 NOT_LOGIN。
 *
 * 私钥经云函数环境变量注入（控制台 → 云函数 login → 配置 → 环境变量），
 * 不进代码库、不进 git：
 *   TICKET_PRIVATE_KEY_ID  私钥 ID（控制台「登录授权 → 自定义登录」下载的 JSON 里的 private_key_id）
 *   TICKET_PRIVATE_KEY     私钥 PEM 全文（-----BEGIN RSA PRIVATE KEY----- … 多行原样粘贴）
 *   TICKET_ENV_ID          云开发环境 ID（与 env.config.js 的 cloudEnv 同值）
 * 三个都配齐才能出票；缺任意一个走 make-admin-ticket.js 本地出票的老通道。
 */
'use strict';

const nodeCrypto = require('crypto');   // Node 内置（bare 名不会命中同目录的 crypto.js）
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;

/** ticket 有效期：服务端固定 10 分钟；refresh/expire 对齐官方默认（1 小时续期 / 7 天登录态） */
const TICKET_EXP_MS = 600 * 1000;
const REFRESH_MS = 60 * 60 * 1000;
const EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 读环境变量拼好的私钥配置；缺配置返回 null（由调用方决定报错文案） */
function readKeyConfig() {
  /* 控制台环境变量不支持换行，PEM 可压成 \n 字面量粘贴，这里展开 */
  const pem = String(process.env.TICKET_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  const keyId = String(process.env.TICKET_PRIVATE_KEY_ID || '').trim();
  const envId = String(process.env.TICKET_ENV_ID || '').trim();
  if (!pem || !keyId || !envId) { return null; }
  return { pem: pem, keyId: keyId, envId: envId };
}

/**
 * 签发自定义登录 ticket。
 * @param {String} uid  目标用户在 users 表的 _openid
 * @returns {String} 形如 `<keyId>/@@/<header>.<payload>.<sig>`
 * @throws 缺环境变量 / 私钥格式非法 / 自验签失败时抛 biz，文案直接可给到运营者
 */
function signTicket(uid) {
  const key = readKeyConfig();
  if (!key) {
    throw biz(CODE.STATE_INVALID,
      '后台未配置自定义登录私钥：请在云开发控制台为 login 云函数配置环境变量 ' +
      'TICKET_PRIVATE_KEY_ID / TICKET_PRIVATE_KEY / TICKET_ENV_ID（取自控制台「登录授权 → 自定义登录」下载的私钥 JSON）');
  }
  const now = Date.now();
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  /* 字段名与顺序对齐官方 SDK 实测产物（make-admin-ticket.js 同款） */
  const payload = b64url(JSON.stringify({
    alg: 'RS256',
    env: key.envId,
    iat: now,
    exp: now + TICKET_EXP_MS,
    uid: uid,
    refresh: REFRESH_MS,
    expire: now + EXPIRE_MS
  }));
  let sig;
  try {
    sig = b64url(nodeCrypto.createSign('RSA-SHA256')
      .update(header + '.' + payload).end().sign(key.pem));
  } catch (e) {
    throw biz(CODE.STATE_INVALID, '自定义登录私钥不可用（格式非法？）：' + (e && e.message));
  }

  /* 自验签：私钥导出公钥回验，防编码/签名跑偏后静默产出废票 */
  const pub = nodeCrypto.createPublicKey(key.pem).export({ type: 'spki', format: 'pem' });
  const verified = nodeCrypto.createVerify('RSA-SHA256')
    .update(header + '.' + payload).end()
    .verify(pub, Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  if (!verified) {
    throw biz(CODE.STATE_INVALID, 'ticket 自验签失败，私钥与算法不匹配');
  }
  return key.keyId + '/@@/' + header + '.' + payload + '.' + sig;
}

module.exports = { signTicket: signTicket };
