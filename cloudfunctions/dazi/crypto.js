/**
 * 轻量加密工具（模拟模式使用）
 * 需求 6.2：模拟模式账号密码加密存储；生产环境敏感信息由后端统一加密
 */
const SALT = 'mx_exchange_2024';

/** djb2 变体哈希，输出 base36（演示级，非商用加密强度） */
function hash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  const s = SALT + String(text || '');
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = ((h1 << 5) - h1 + c) >>> 0;
    h2 = ((h2 << 7) ^ c) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}

function hashPassword(pwd) {
  return 'H$' + hash(pwd);
}

function verifyPassword(pwd, hashed) {
  if (!hashed) return false;
  return hashPassword(pwd) === hashed;
}

/** 简单可逆混淆，用于本地存储非关键敏感串 */
function encode(text) {
  const s = String(text || '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    out += String.fromCharCode(s.charCodeAt(i) ^ SALT.charCodeAt(i % SALT.length));
  }
  return 'E$' + encodeURIComponent(out);
}

function decode(text) {
  const s = String(text || '');
  if (s.indexOf('E$') !== 0) return s;
  let raw;
  try {
    raw = decodeURIComponent(s.slice(2));
  } catch (e) {
    return '';
  }
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    out += String.fromCharCode(raw.charCodeAt(i) ^ SALT.charCodeAt(i % SALT.length));
  }
  return out;
}

module.exports = {
  hash: hash,
  hashPassword: hashPassword,
  verifyPassword: verifyPassword,
  encode: encode,
  decode: decode
};
