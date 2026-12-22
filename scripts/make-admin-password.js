/**
 * 管理后台账密登录 · 密码哈希生成器（方案 A：一次性设置管理员密码）
 *
 * 用法：node scripts/make-admin-password.js <新密码>
 * 输出：H$ 开头的哈希串 → 复制到云开发控制台 users 表该管理员的 password 字段
 *
 * 哈希算法与 cloudfunctions/_shared/crypto.js 的 hashPassword 完全一致
 * （djb2 变体 + 固定盐，输出 'H$' 前缀），login.admin.login 的
 * verifyPassword 拿它直接比对通过。
 * 注意：脚本只在本地算哈希，密码本身不出本机；粘贴时确认控制台登录的是
 * 你自己的腾讯云账号。
 */
const SALT = 'mx_exchange_2024';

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

const pwd = process.argv[2];
if (!pwd) {
  console.error('用法：node scripts/make-admin-password.js <新密码>');
  process.exit(1);
}
if (pwd.length < 8) {
  console.error('密码太短：至少 8 位');
  process.exit(1);
}
console.log(hashPassword(pwd));

function hashPassword(pwd) {
  return 'H$' + hash(pwd);
}
