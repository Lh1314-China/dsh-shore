/**
 * 端到端加密（v2，0.9.0：覆盖 /api JSON、附件图片二进制信封、SSE change 帧）：
 * - 密钥字符串由服务端生成（32B base64url），用户通过可信通道（DSH 聊天）抄到手机 🔐 面板一次；
 * - 双方用 HKDF-SHA256 派生 AES-256-GCM 密钥（salt/info 固定，和 app.js 保持一致）；
 * - 信封格式：`v1:<base64url(iv12 || ciphertext || tag16)>`，AAD 绑定 `${method} ${pathname}`；
 * - 激活用 HMAC 证明（手机只发 proof，不发 key），服务端存 key 并标记 e2e=true；
 * - 之后该设备的每个 /api 请求（含附件、SSE）必须带 X-Shore-E2E: 1 且加密（防降级）。
 */
import crypto from 'node:crypto';

const SALT = Buffer.from('shore-e2ee-v1', 'utf8');
const INFO = Buffer.from('ds-shore-e2ee-v1', 'utf8');

export function deriveE2eeKey(keyStr) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(keyStr), 'utf8'), SALT, INFO, 32));
}

export function makeE2eeKeyString() {
  return crypto.randomBytes(32).toString('base64url');
}

export function validE2eeKeyString(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value.trim());
}

export function e2eeActivationProof(keyStr) {
  return crypto.createHmac('sha256', String(keyStr)).update('shore-e2ee-activate-v1').digest('base64url');
}

// 0.10.0 P0-1：关闭 E2EE 也需要口令证明（HMAC），防止只凭 cookie 就把设备降级成明文。
export function e2eeDisableProof(keyStr) {
  return crypto.createHmac('sha256', String(keyStr)).update('shore-e2ee-disable-v1').digest('base64url');
}

// ── 内部共享：AES-256-GCM 原始字节加/解密（JSON 与二进制信封共用）──
function encryptRaw(buf, keyBuf, aad) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const ct = Buffer.concat([cipher.update(buf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ct, tag]);
}

function decryptRaw(envelope, keyBuf, aad) {
  const m = /^v1:([A-Za-z0-9_-]+)$/.exec(String(envelope || ''));
  if (!m) throw new Error('密文格式不对');
  const raw = Buffer.from(m[1], 'base64url');
  if (raw.length < 12 + 16) throw new Error('密文太短');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function encryptJson(obj, keyBuf, aad) {
  return `v1:${encryptRaw(Buffer.from(JSON.stringify(obj), 'utf8'), keyBuf, aad).toString('base64url')}`;
}

export function decryptEnvelope(envelope, keyBuf, aad) {
  return decryptRaw(envelope, keyBuf, aad).toString('utf8');
}

// 二进制信封（0.9.0 Phase C2）：与 JSON 信封同格式 `v1:<base64url(iv12||ct||tag16)>`，
// 空 Buffer 也能加解密；AAD 仍绑定 `${method} ${pathname}`。
export function encryptBytes(buf, keyBuf, aad) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  return `v1:${encryptRaw(data, keyBuf, aad).toString('base64url')}`;
}

export function decryptEnvelopeBytes(envelope, keyBuf, aad) {
  return decryptRaw(envelope, keyBuf, aad);
}
