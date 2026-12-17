/**
 * 配对与设备凭证：
 *   一次性码（短 TTL、单次、新码不废旧码但每次 link 会清旧码）→ 长期设备令牌（只存 SHA-256）
 *   → 手机拿 HttpOnly cookie 存原始令牌；每次请求算哈希查设备表。
 * 撤销设备 = 标记 revokedAt；之后旧 cookie 立即无效。
 */
import crypto from 'node:crypto';
import { makeE2eeKeyString, e2eeActivationProof, e2eeDisableProof } from './e2ee.js';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './store.js';

const COOKIE_NAME = 'shore_sess';
export const PERMISSIONS = ['readonly', 'approve', 'full'];
export const PERM_LEVEL = { readonly: 1, approve: 2, full: 3 };

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

export function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const seg of String(header).split(';')) {
    const at = seg.indexOf('=');
    if (at <= 0) continue;
    const k = seg.slice(0, at).trim();
    const v = seg.slice(at + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function can(device, need) {
  if (!device) return false;
  const have = PERM_LEVEL[device.permission] ?? 0;
  const want = PERM_LEVEL[need] ?? 99;
  return have >= want;
}

function cleanName(name) {
  const s = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s.slice(0, 40);
}

export function createAuth({ store, log = { info() {} }, codeTtlMs, deviceDays, codesFile = '', onDeviceInvalidated = null }) {
  // 0.13.5 发布前审计 P0-1 / P1-1：设备被吊销 / 权限变更 / 登出 / E2EE 变更时通知外部
  // （index.js 注入：关闭该设备已建立的 SSE 连接 + 清理该设备的 Web Push 订阅）。
  function notifyInvalidated(dev, reason) {
    if (!dev || typeof onDeviceInvalidated !== 'function') return;
    try { onDeviceInvalidated(dev.id, reason); } catch { /* ignore */ }
  }
  /** @type {Map<string, {hash:string, expiresAt:number, permission:string}>} 键是 sha256(code)，不存原文 */
  const codes = new Map();
  const deviceDaysMs = Math.max(1, Number(deviceDays) || 30) * 24 * 60 * 60 * 1000;
  const codesPath = codesFile || path.join(store.dataDir, 'codes.json');

  function saveCodes() {
    try {
      atomicWriteJson(codesPath, { version: 1, codes: [...codes.values()] });
    } catch (err) {
      log.info(`保存配对码失败：${String(err?.message ?? err)}`);
    }
  }

  // 重载/重启后仍认之前发出去的码（TTL 内）——别让刚给的链接因为一次重载就作废
  try {
    const loaded = readJsonSafe(codesPath, null);
    if (loaded.corrupt) log.info('codes.json 损坏，已隔离（配对码从空开始）');
    const raw = loaded.value && Array.isArray(loaded.value.codes) ? loaded.value.codes : [];
    const now = Date.now();
    for (const row of raw) {
      if (!row || typeof row.hash !== 'string' || typeof row.expiresAt !== 'number') continue;
      if (row.expiresAt <= now) continue;
      if (!PERMISSIONS.includes(row.permission)) continue;
      codes.set(row.hash, { hash: row.hash, expiresAt: row.expiresAt, permission: row.permission });
    }
    if (raw.length > codes.size) saveCodes();
  } catch { /* first run */ }

  function pruneCodes() {
    const now = Date.now();
    let removed = 0;
    for (const [key, rec] of codes) {
      if (rec.expiresAt <= now) { codes.delete(key); removed += 1; }
    }
    if (removed > 0) saveCodes();
  }

  function makeCode(permission = 'approve') {
    pruneCodes();
    const perm = PERMISSIONS.includes(permission) ? permission : 'approve';
    const code = crypto.randomBytes(8).toString('base64url'); // 11 字符，~64 bit
    const hash = sha256(code);
    const expiresAt = Date.now() + codeTtlMs;
    codes.set(hash, { hash, expiresAt, permission: perm });
    saveCodes();
    return { code, expiresAt, permission: perm };
  }

  /** 单次消费；过期码也删掉（消费即落盘，重载也不会复活）。 */
  function consumeCode(code) {
    if (typeof code !== 'string' || code.length < 6) return null;
    const hash = sha256(code);
    const rec = codes.get(hash);
    if (!rec) return null;
    codes.delete(hash);
    saveCodes();
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  function makeToken() {
    return crypto.randomBytes(32).toString('base64url');
  }

  function pair({ code, name }) {
    const rec = consumeCode(code);
    if (!rec) return null;
    const token = makeToken();
    const device = {
      id: `dev-${crypto.randomBytes(6).toString('hex')}`,
      name: cleanName(name) || '新设备',
      permission: rec.permission,
      createdAt: Date.now(),
      lastSeenAt: null,
      expiresAt: Date.now() + deviceDaysMs,
      tokenHash: sha256(token),
      revokedAt: null,
    };
    store.devices.push(device);
    store.save();
    log.info(`设备配对成功 ${device.id}（${device.name}，权限=${device.permission}）`);
    return { device, token };
  }

  function activeDeviceFromToken(token) {
    if (typeof token !== 'string' || token.length < 20) return null;
    const h = sha256(token);
    const dev = store.devices.find((d) => d.tokenHash === h);
    if (!dev || dev.revokedAt) return null;
    if (dev.expiresAt && dev.expiresAt <= Date.now()) return null;
    return dev;
  }

  function touch(dev) {
    const now = Date.now();
    if (!dev.lastSeenAt || now - dev.lastSeenAt > 60_000) {
      dev.lastSeenAt = now;
      try { store.save(); } catch { /* ignore */ }
    }
  }

  /** 滑动续期：剩余有效期不足一半时把设备有效期/浏览器 cookie 延到整整 deviceDays（用得勤就一直连着）。 */
  function renewIfNeeded(req, res, dev) {
    if (!dev || !dev.expiresAt) return false;
    if (dev.expiresAt - Date.now() > deviceDaysMs / 2) return false;
    dev.expiresAt = Date.now() + deviceDaysMs;
    try { store.save(); } catch { /* ignore */ }
    const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (raw) setDeviceCookie(req, res, raw);
    return true;
  }

  /** 自己退出：吊销当前 cookie 对应的设备并清 cookie。 */
  function logoutDevice(req) {
    const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const dev = activeDeviceFromToken(raw);
    if (!dev) return null;
    return revoke(dev.id);
  }

  function authenticate(req) {
    const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const dev = activeDeviceFromToken(raw);
    if (dev) touch(dev);
    return dev;
  }

  function setDeviceCookie(req, res, token) {
    const attrs = [
      `${COOKIE_NAME}=${token}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.floor(deviceDaysMs / 1000)}`,
    ];
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto === 'https') attrs.push('Secure');
    res.setHeader('Set-Cookie', attrs.join('; '));
  }

  function clearDeviceCookie(res) {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  function revoke(id) {
    const dev = store.devices.find((d) => d.id === id);
    if (!dev || dev.revokedAt) return null;
    dev.revokedAt = Date.now();
    store.save();
    log.info(`设备已吊销 ${dev.id}`);
    notifyInvalidated(dev, 'revoked');
    return dev;
  }

  function setPermission(id, permission) {
    if (!PERMISSIONS.includes(permission)) return null;
    const dev = store.devices.find((d) => d.id === id);
    if (!dev || dev.revokedAt) return null;
    dev.permission = permission;
    store.save();
    log.info(`设备权限已改 ${dev.id} → ${permission}`);
    // 任何权限变更都断开旧 SSE，让客户端重连并拿到新权限（P0-1）
    notifyInvalidated(dev, 'permission_changed');
    return dev;
  }

  function list() {
    return store.devices.map((d) => ({
      id: d.id,
      name: d.name,
      permission: d.permission,
      createdAt: d.createdAt ?? null,
      lastSeenAt: d.lastSeenAt ?? null,
      expiresAt: d.expiresAt ?? null,
      revoked: Boolean(d.revokedAt),
      revokedAt: d.revokedAt ?? null,
      e2ee: Boolean(d.e2e),
    }));
  }

  // ── E2EE 设备密钥：工具 shore e2ee 生成 key（只给用户看一次）→ 手机 🔐 面板用 proof 激活 ──
  function e2eeProvision(id) {
    const dev = store.devices.find((d) => d.id === id);
    if (!dev || dev.revokedAt) return null;
    const key = makeE2eeKeyString();
    dev.e2eKey = key;
    dev.e2e = false; // 手机拿到 key 并激活前，先不强制加密，避免把已有页面锁外面
    store.save();
    log.info(`设备已生成 E2EE 口令 ${dev.id}（等待手机激活）`);
    notifyInvalidated(dev, 'e2ee_changed');
    return { deviceId: dev.id, key, e2ee: false };
  }

  function e2eeActivate(id, proof) {
    const dev = store.devices.find((d) => d.id === id);
    if (!dev || dev.revokedAt || !dev.e2eKey) return null;
    const expected = Buffer.from(e2eeActivationProof(dev.e2eKey));
    const got = Buffer.from(String(proof || ''));
    if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) return null;
    dev.e2e = true;
    store.save();
    log.info(`设备 E2EE 已激活 ${dev.id}`);
    notifyInvalidated(dev, 'e2ee_changed');
    return dev;
  }

  // 本机工具 shore e2ee_off 直接调用（不经 HTTP，不需要 proof）
  function e2eeDisable(id) {
    const dev = store.devices.find((d) => d.id === id);
    if (!dev || dev.revokedAt) return null;
    dev.e2eKey = '';
    dev.e2e = false;
    store.save();
    log.info(`设备 E2EE 已关闭 ${dev.id}`);
    notifyInvalidated(dev, 'e2ee_off');
    return dev;
  }

  // HTTP POST /api/e2ee/disable：设备当前有 key 时必须带正确 HMAC 证明；
  // 没启用（e2eKey 空）时幂等返回 {ok:true, disabled:false}，不要求 proof。
  function e2eeDisableWithProof(id, proof) {
    const dev = store.devices.find((d) => d.id === id);
    if (!dev || dev.revokedAt) return { ok: false, error: 'not_found' };
    if (!dev.e2eKey) return { ok: true, disabled: false, dev };
    const expected = Buffer.from(e2eeDisableProof(dev.e2eKey));
    const got = Buffer.from(String(proof || ''));
    if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) {
      return { ok: false, error: 'bad_proof' };
    }
    dev.e2eKey = '';
    dev.e2e = false;
    store.save();
    log.info(`设备 E2EE 已关闭 ${dev.id}`);
    notifyInvalidated(dev, 'e2ee_off');
    return { ok: true, disabled: true, dev };
  }

  function e2eeKeyOf(dev) {
    return dev && dev.e2e && dev.e2eKey ? String(dev.e2eKey) : '';
  }

  function activeCodes() {
    pruneCodes();
    return codes.size;
  }

  /** 清掉所有未用的一次性码（新 link 生成时调用：旧链接立即作废，只留最新一条） */
  function clearCodes() {
    const n = codes.size;
    if (n > 0) { codes.clear(); saveCodes(); }
    return n;
  }

  return {
    makeCode,
    clearCodes,
    consumeCode,
    pair,
    authenticate,
    activeDeviceFromToken,
    setDeviceCookie,
    clearDeviceCookie,
    revoke,
    setPermission,
    list,
    activeCodes,
    renewIfNeeded,
    logoutDevice,
    e2eeProvision,
    e2eeActivate,
    e2eeDisable,
    e2eeDisableWithProof,
    e2eeKeyOf,
  };
}
