/**
 * login 云函数私有模块 —— 短信验证码下发与校验（腾讯云 SMS）
 *
 * ── 为什么放在 login/ 而不是 _shared/ ──────────────────────────
 * _shared 下的文件会被 scripts/sync-cloud-lib.js 复制到全部 12 个云函数目录，
 * 短信能力只有 login 用得上，放公共层会让另外 11 个函数白白背上一份代码。
 * check-cloud-routes.js 的成员断言只覆盖 SHARED_FILES 里声明的模块，
 * 所以 account.js 里的 require('./sms') 不会被守卫脚本误判。
 *
 * ── 为什么手写签名而不是引 tencentcloud-sdk-nodejs ──────────────
 * 该 SDK 会拉进十几个传递依赖，云函数冷启动要解压安装，登录又是全项目
 * 最延迟敏感的入口。TC3-HMAC-SHA256 只有二十来行，用 Node 内置的
 * crypto + https 就够，package.json 保持零新增依赖。
 *
 * ── 凭证从哪来 ───────────────────────────────────────────────
 * 云开发控制台 → 云函数 → login → 配置 → 环境变量：
 *   TENCENTCLOUD_SECRETID    腾讯云 API 密钥 ID
 *   TENCENTCLOUD_SECRETKEY   腾讯云 API 密钥 Key
 *   SMS_SDKAPPID             短信应用 SdkAppId
 *   SMS_SIGN                 已审核通过的签名内容（不带【】）
 *   SMS_TEMPLATEID           已审核通过的模板 ID
 *   SMS_REGION               可选，默认 ap-guangzhou
 *   SMS_MOCK_CODE            可选，未配凭证时用的降级码，默认 123456
 * 五项凭证缺任意一项即进入降级模式：不真发短信，但仍照常写 sms_codes，
 * 客户端链路和真机行为完全一致，方便本地联调与冒烟。
 *
 * ⚠️ 降级模式必须能在日志里被看见：静默降级会让「短信发了但用户没收到」
 *    变成极难排查的线上事故，所以每次降级发送都打 console.warn。
 */
const crypto = require('crypto');
const https = require('https');
const lib = require('./lib');

const CODE = lib.CODE;
const biz = lib.biz;

/** 集合键名，需在 core/config.js 的 CLOUD.coll 里登记，由 enums.js 下发到云端 */
const COLL_KEY = 'smsCodes';

/** 验证码有效期 5 分钟；同号 60s 内不可重发；同号每日上限 10 次 */
const TTL_MS = 5 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const DAILY_LIMIT = 10;

const ENDPOINT = 'sms.tencentcloudapi.com';
const SERVICE = 'sms';
const VERSION = '2021-01-11';
const ACTION = 'SendSms';

/** 读凭证；缺任意一项返回 null，调用方据此走降级 */
function readCred() {
  const p = process.env;
  const cred = {
    secretId: p.TENCENTCLOUD_SECRETID || '',
    secretKey: p.TENCENTCLOUD_SECRETKEY || '',
    sdkAppId: p.SMS_SDKAPPID || '',
    sign: p.SMS_SIGN || '',
    templateId: p.SMS_TEMPLATEID || '',
    region: p.SMS_REGION || 'ap-guangzhou'
  };
  const filled = cred.secretId && cred.secretKey && cred.sdkAppId && cred.sign && cred.templateId;
  return filled ? cred : null;
}

function isConfigured() {
  return !!readCred();
}

function genCode() {
  /* randomInt 需要 Node >= 14.10，用 randomBytes 取模保证低版本容器也能跑 */
  const n = crypto.randomBytes(4).readUInt32BE(0);
  return String(100000 + (n % 900000));
}

/* ---------------- TC3-HMAC-SHA256 签名 ---------------- */

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function hmac(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

/**
 * 拼签名并 POST。腾讯云要求 content-type 的字面值参与签名，
 * 所以这里写死的字符串必须和 headers 里发出的完全一致，改一处要改两处。
 */
function request(cred, payload) {
  return new Promise(function (resolve, reject) {
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    const contentType = 'application/json; charset=utf-8';
    const canonicalHeaders = 'content-type:' + contentType + '\n' + 'host:' + ENDPOINT + '\n';
    const signedHeaders = 'content-type;host';
    const canonicalRequest = [
      'POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(body)
    ].join('\n');
    const scope = date + '/' + SERVICE + '/tc3_request';
    const stringToSign = ['TC3-HMAC-SHA256', ts, scope, sha256hex(canonicalRequest)].join('\n');
    const kDate = hmac('TC3' + cred.secretKey, date);
    const signature = hmac(hmac(hmac(kDate, SERVICE), 'tc3_request'), stringToSign).toString('hex');
    const authorization = 'TC3-HMAC-SHA256 Credential=' + cred.secretId + '/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;

    const req = https.request({
      hostname: ENDPOINT,
      path: '/',
      method: 'POST',
      timeout: 8000,
      headers: {
        'Content-Type': contentType,
        'Content-Length': Buffer.byteLength(body),
        'Host': ENDPOINT,
        'X-TC-Action': ACTION.toLowerCase(),
        'X-TC-Version': VERSION,
        'X-TC-Timestamp': String(ts),
        'X-TC-Region': cred.region,
        'Authorization': authorization
      }
    }, function (res) {
      let raw = '';
      res.on('data', function (c) { raw += c; });
      res.on('end', function () {
        let json;
        try { json = JSON.parse(raw); } catch (e) { reject(new Error('短信网关返回非 JSON：' + raw.slice(0, 200))); return; }
        const resp = (json && json.Response) || {};
        if (resp.Error) { reject(new Error(resp.Error.Code + ' ' + resp.Error.Message)); return; }
        resolve(resp);
      });
    });
    req.on('timeout', function () { req.destroy(new Error('短信网关请求超时')); });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * 真正调用腾讯云发短信。模板必须是「{1}为您的验证码，{2}分钟内有效」这类两参数形式，
 * TemplateParamSet 的顺序即模板里 {1}{2} 的顺序，改模板要同步改这里。
 */
async function dispatch(cred, phone, code) {
  const resp = await request(cred, {
    SmsSdkAppId: cred.sdkAppId,
    SignName: cred.sign,
    TemplateId: cred.templateId,
    TemplateParamSet: [code, String(Math.round(TTL_MS / 60000))],
    PhoneNumberSet: ['+86' + phone]
  });
  const item = ((resp.SendStatusSet || [])[0]) || null;
  /* 网关 200 不等于发送成功，单条状态要再看 SendStatusSet[0].Code */
  if (!item || item.Code !== 'Ok') {
    throw new Error('短信发送失败：' + (item ? item.Code + ' ' + item.Message : '网关无返回明细'));
  }
  return item;
}

/* ---------------- sms_codes 集合读写 ---------------- */

/** 顺手清理该号一天前的记录，避免 sms_codes 无限膨胀 */
async function purge(phone) {
  try {
    const stale = await lib.findAll(COLL_KEY, {
      phone: phone,
      send_time: lib._.lt(Date.now() - 24 * 60 * 60 * 1000)
    }, null, 50);
    /* 逐条删而不是 where().remove()：单号每天上限 10 条，量极小，
       而批量删除是云函数独有能力，cloud-sandbox 的替身没实现，
       用逐条删能让同一段逻辑在沙箱和真实云环境里表现一致。 */
    for (let i = 0; i < (stale || []).length; i++) {
      await lib.remove(COLL_KEY, stale[i].id);
    }
  } catch (e) {
    /* 清理失败不影响发送，最多是集合大一点 */
    console.warn('[login/sms] 清理历史验证码失败', e && e.message);
  }
}

/**
 * 下发验证码。限频失败一律抛 biz，让 createApp 转成标准错误包，
 * 客户端直接展示 msg 即可，不需要额外判分支。
 *
 * @returns {Promise<{mock:Boolean, seconds:Number, daily:Number}>}
 */
async function sendCode(opts) {
  const o = opts || {};
  const phone = String(o.phone || '').trim();
  if (!lib.isPhone(phone)) { throw biz(CODE.PARAM_INVALID, '手机号格式不正确'); }

  const now = Date.now();
  /* 同 phone 可能有多条历史记录，必须按 send_time 倒排取最新一条来判间隔 */
  const recent = await lib.findAll(COLL_KEY, { phone: phone }, { field: 'send_time', dir: 'desc' }, 1);
  const last = recent && recent[0];
  if (last && now - last.send_time < RESEND_GAP_MS) {
    const wait = Math.ceil((RESEND_GAP_MS - (now - last.send_time)) / 1000);
    throw biz(CODE.LIMIT_EXCEED, '发送太频繁，请 ' + wait + ' 秒后再试');
  }

  const today = await lib.findAll(COLL_KEY, {
    phone: phone,
    send_time: lib._.gte(lib.startOfToday())
  }, null, DAILY_LIMIT + 1);
  const daily = (today || []).length;
  if (daily >= DAILY_LIMIT) {
    throw biz(CODE.LIMIT_EXCEED, '今日验证码获取次数已达上限，请明天再试');
  }

  const cred = readCred();
  const code = cred ? genCode() : String(process.env.SMS_MOCK_CODE || '123456');
  const isMock = !cred;
  if (cred) {
    try {
      await dispatch(cred, phone, code);
    } catch (e) {
      console.error('[login/sms] 腾讯云发送异常', e && e.message);
      throw biz(CODE.SYSTEM_ERROR, '短信发送失败，请稍后重试');
    }
  } else {
    console.warn('[login/sms] 未配置腾讯云短信凭证，本次为降级发送，code=' + code +
      '（正式环境请在 login 云函数配齐 TENCENTCLOUD_SECRETID/SECRETKEY、SMS_SDKAPPID/SMS_SIGN/SMS_TEMPLATEID）');
  }

  await purge(phone);
  await lib.add(COLL_KEY, {
    phone: phone,
    phone_mask: lib.maskPhone(phone),
    code: code,
    scene: o.scene || 'login',
    used: 0,
    send_time: now,
    expire_at: now + TTL_MS,
    ip: o.ip || '',
    mock: isMock ? 1 : 0
  }, { openid: o.openid || '' });

  return { mock: isMock, seconds: Math.round(RESEND_GAP_MS / 1000), daily: daily + 1 };
}

/**
 * 校验验证码。通过即标记 used=1，同一码不可复用。
 * 所有失败分支都抛 biz，调用方不需要处理返回值。
 */
async function verifyCode(phone, code) {
  const p = String(phone || '').trim();
  const c = String(code || '').trim();
  if (!lib.isPhone(p)) { throw biz(CODE.PARAM_INVALID, '手机号格式不正确'); }
  if (!c) { throw biz(CODE.PARAM_INVALID, '请输入验证码'); }

  const rows = await lib.findAll(COLL_KEY, { phone: p, used: 0 }, { field: 'send_time', dir: 'desc' }, 1);
  const row = rows && rows[0];
  if (!row) { throw biz(CODE.NOT_FOUND, '验证码已失效，请重新获取'); }
  if (Date.now() > row.expire_at) { throw biz(CODE.STATE_INVALID, '验证码已过期，请重新获取'); }
  if (row.code !== c) { throw biz(CODE.PARAM_INVALID, '验证码错误'); }

  await lib.patch(COLL_KEY, row.id, { used: 1, use_time: Date.now() });
  return row;
}

module.exports = {
  isConfigured: isConfigured,
  sendCode: sendCode,
  verifyCode: verifyCode,
  TTL_MS: TTL_MS,
  RESEND_GAP_MS: RESEND_GAP_MS
};
