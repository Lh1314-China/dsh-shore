/**
 * Web Push（VAPID + RFC8291 aes128gcm）：零依赖，只用 node:crypto + fetch。
 * - 首次运行生成 P-256 VAPID 密钥（vapid.json，权限 0600）；公钥给浏览器做 applicationServerKey。
 * - 发送时签 ES256 JWT，并把 { title, body, tag, url? } JSON 用 RFC8291 aes128gcm 加密后推送：
 *   ECDH(临时 P-256 私钥, 订阅 p256dh) → HKDF-SHA256 → AES-128-GCM；空 payload 的旧式推送仅作为
 *   非法订阅密钥（历史假订阅）的兼容回退（仍然发 POST，不抛全局错误）。
 * - 订阅存 push_subscriptions.json；404/410 的失效订阅自动清掉；任何 key/token 不写日志。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_SUBS = 8;
const RECORD_SIZE = 4096;
const MAX_TITLE = 60;
const MAX_BODY = 200;
const DEFAULT_FETCH_TIMEOUT_MS = 10000;
// 0.11.0 P2：push endpoint 白名单（防 SSRF 打点）。后缀条以 '.' 开头，匹配任意子域。
const DEFAULT_PUSH_ALLOWED_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'web.push.apple.com',
  '.notify.windows.com',
];

function normalizeHostRule(rule) {
  let s = String(rule || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('*.')) s = s.slice(1); // '*.x' → '.x'
  return s;
}

/** 校验 push endpoint：https、无 userinfo、端口 443/默认、主机在白名单（默认常见推送服务 + extraHosts）。 */
export function validatePushEndpoint(endpoint, extraHosts = []) {
  const raw = String(endpoint || '');
  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: '订阅 endpoint 不是合法 URL' }; }
  if (u.protocol !== 'https:') return { ok: false, error: '订阅 endpoint 必须是 https' };
  if (u.username || u.password) return { ok: false, error: '订阅 endpoint 不允许带用户名/密码' };
  if (u.port && u.port !== '443') return { ok: false, error: '订阅 endpoint 端口必须是 443' };
  let host = String(u.hostname || '').toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return { ok: false, error: '订阅 endpoint 缺少主机名' };
  const rules = [...DEFAULT_PUSH_ALLOWED_HOSTS, ...(Array.isArray(extraHosts) ? extraHosts : [])]
    .map(normalizeHostRule)
    .filter(Boolean);
  const allowed = rules.some((r) => (r.startsWith('.') ? host.length > r.length && host.endsWith(r) : host === r));
  if (!allowed) return { ok: false, error: '订阅 endpoint 不在允许的推送服务白名单（可用 pushAllowedHosts 追加自定义主机）' };
  return { ok: true, endpoint: raw };
}

function hostOf(endpoint) {
  try { return new URL(String(endpoint)).hostname.slice(0, 80) || 'invalid'; } catch { return 'invalid'; }
}

function defaultTimeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  } catch { /* ignore */ }
  return undefined;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
}

function hkdf(ikm, salt, info, len) {
  // Node: hkdfSync(digest, ikm, salt, info, keylen) → ArrayBuffer
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
}

function b64urlDecodeStrict(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(text)) return null;
  try {
    const buf = Buffer.from(text, 'base64url');
    if (!buf.length) return null;
    // 再编码回来校验（容许省略 padding）
    if (buf.toString('base64url') !== text.replace(/=+$/g, '')) return null;
    return buf;
  } catch { return null; }
}

function truncate(text, max) {
  const s = String(text ?? '');
  // 按字符（码点）截断，避免截断 surrogate pair
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('') : s;
}

/** RFC8291 加密：返回 packed body（salt(16)||rs(4BE)||idlen(1)||keyid(65)||ciphertext||tag16） */
export function encryptWebPush(payload, { uaPublic, authSecret, asEcdh = null } = {}) {
  const ecdh = asEcdh || crypto.createECDH('prime256v1');
  if (!asEcdh) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(); // 65 字节未压缩点
  const sharedSecret = ecdh.computeSecret(uaPublic); // 32 字节
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublic,
    asPublic,
  ]);
  const ikm = hkdf(sharedSecret, authSecret, keyInfo, 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  const plaintext = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  const record = Buffer.concat([plaintext, Buffer.from([0x02])]); // 最后一条记录 delimiter
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final()]);
  const tag = cipher.getAuthTag();
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE, 0);
  return Buffer.concat([salt, rs, Buffer.from([0x41]), asPublic, ciphertext, tag]);
}

export function createPushService({
  dataDir,
  log = { info() {}, debug() {}, error() {} },
  subject = 'mailto:shore@localhost',
  fetchImpl = globalThis.fetch,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  timeoutSignal = defaultTimeoutSignal,
  pushAllowedHosts = [],
} = {}) {
  const vapidFile = path.join(dataDir, 'vapid.json');
  const subsFile = path.join(dataDir, 'push_subscriptions.json');
  const allowedHosts = Array.isArray(pushAllowedHosts) ? pushAllowedHosts : [];
  const timeoutMs = Number(fetchTimeoutMs) > 0 ? Number(fetchTimeoutMs) : DEFAULT_FETCH_TIMEOUT_MS;
  let keyState = null; // { publicKey (base64url raw65), privateKeyPem }
  let corruptLogged = false;
  let subs = [];

  function vapidCorruptError() {
    const err = new Error('vapid.json 损坏，请修复或删除后重新订阅');
    err.code = 'VAPID_CORRUPT';
    return err;
  }

  function loadKey() {
    if (keyState) return keyState;
    let exists = false;
    try { exists = fs.existsSync(vapidFile); } catch { exists = false; }
    if (exists) {
      // 0.11.0 P2：文件存在但非法/不完整 → 绝不覆盖重建（否则旧订阅全废），明确报错。
      let raw = null;
      let bad = false;
      try {
        raw = JSON.parse(fs.readFileSync(vapidFile, 'utf8'));
      } catch { bad = true; }
      if (!bad) {
        if (!raw || typeof raw !== 'object' || typeof raw.publicKey !== 'string' || typeof raw.privateKeyPem !== 'string'
          || !raw.publicKey || !raw.privateKeyPem) {
          bad = true;
        } else {
          try {
            // 0.11.1 P3-5：不仅验 PEM/长度，还验 EC 曲线为 prime256v1/P-256 且公私钥配对一致。
            const priv = crypto.createPrivateKey(raw.privateKeyPem);
            const details = priv.asymmetricKeyDetails || {};
            if (priv.asymmetricKeyType !== 'ec' || details.namedCurve !== 'prime256v1') bad = true;
            if (!bad) {
              const pubBuf = b64urlDecodeStrict(raw.publicKey);
              if (!pubBuf || pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
                bad = true;
              } else {
                const derived = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' });
                const derivedRaw = derived.subarray(derived.length - 65);
                if (derivedRaw.length !== 65 || derivedRaw[0] !== 0x04 || !derivedRaw.equals(pubBuf)) bad = true;
              }
            }
          } catch { bad = true; }
        }
      }
      if (bad) {
        if (!corruptLogged) {
          corruptLogged = true;
          log.error?.('vapid.json 损坏，请修复或删除后重新订阅');
        }
        throw vapidCorruptError();
      }
      corruptLogged = false;
      keyState = { publicKey: raw.publicKey, privateKeyPem: raw.privateKeyPem };
      return keyState;
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const raw65 = der.subarray(der.length - 65); // 未压缩点 0x04||X||Y
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    keyState = { publicKey: b64url(raw65), privateKeyPem };
    try {
      ensureDir(dataDir);
      const tmp = vapidFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ publicKey: keyState.publicKey, privateKeyPem, createdAt: Date.now() }, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, vapidFile);
    } catch (err) {
      log.error?.(`VAPID 密钥落盘失败：${String(err?.message ?? err)}`);
    }
    return keyState;
  }

  function loadSubs() {
    try {
      const arr = JSON.parse(fs.readFileSync(subsFile, 'utf8'));
      subs = Array.isArray(arr) ? arr.filter((s) => s && typeof s.endpoint === 'string') : [];
    } catch { subs = []; }
  }
  function saveSubs() {
    try {
      ensureDir(dataDir);
      const tmp = subsFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(subs, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, subsFile);
    } catch (err) {
      log.error?.(`push 订阅落盘失败：${String(err?.message ?? err)}`);
    }
  }
  loadSubs();

  function publicKey() {
    return loadKey().publicKey;
  }

  function hasSubscriptions() {
    return subs.length > 0;
  }

  function list() {
    return subs.map((s) => ({ id: s.id, endpoint: s.endpoint, createdAt: s.createdAt, ua: s.ua || '' }));
  }

  // 0.13.5 发布前审计 P1-1：按设备统计订阅数（给 GET /api/push/key 按设备展示用）。
  function countForDevice(deviceId) {
    const id = String(deviceId ?? '');
    if (!id) return 0;
    return subs.filter((s) => String(s.deviceId || '') === id).length;
  }

  // 0.13.5 发布前审计 P1-1：删除某设备的全部 Web Push 订阅（设备吊销/登出/e2ee_off 时调用）。
  function removeByDevice(deviceId) {
    const id = String(deviceId ?? '');
    if (!id) return 0;
    const before = subs.length;
    subs = subs.filter((s) => String(s.deviceId || '') !== id);
    const removed = before - subs.length;
    if (removed > 0) {
      saveSubs();
      log.info?.(`push 已清理设备 ${id} 的订阅 ${removed} 条`);
    }
    return removed;
  }

  function validSubscription(sub) {
    if (!sub || typeof sub !== 'object') return { ok: false, error: '订阅格式不对（需要 subscription 对象）' };
    const ep = validatePushEndpoint(sub.endpoint, allowedHosts);
    if (!ep.ok) return { ok: false, error: ep.error };
    const keys = sub.keys && typeof sub.keys === 'object' ? sub.keys : {};
    const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh : '';
    const auth = typeof keys.auth === 'string' ? keys.auth : '';
    if (!p256dh || !auth || p256dh.length > 200 || auth.length > 100) return { ok: false, error: '订阅格式不对（endpoint 必须是 https，且带 p256dh/auth）' };
    return { ok: true, value: { endpoint: ep.endpoint, keys: { p256dh, auth } } };
  }

  // 兼容两种调用：
  //   subscribe(deviceId, subscription, meta?)   ← 0.13.5 起 HTTP 路由用（记录归属设备）
  //   subscribe(subscription, meta?)             ← 旧调用/旧测试（无 deviceId 时按旧记录处理）
  function subscribe(subArg, maybeSubOrMeta = {}, maybeMeta = {}) {
    let sub = subArg;
    let meta = maybeSubOrMeta && typeof maybeSubOrMeta === 'object' ? maybeSubOrMeta : {};
    if (typeof subArg === 'string') {
      sub = maybeSubOrMeta;
      meta = { ...(maybeMeta && typeof maybeMeta === 'object' ? maybeMeta : {}), deviceId: subArg };
    }
    try { loadKey(); } catch (err) {
      if (err?.code === 'VAPID_CORRUPT') {
        return { ok: false, status: 503, error: 'vapid_corrupt', message: err.message };
      }
      throw err;
    }
    const checked = validSubscription(sub);
    if (!checked.ok) return { ok: false, status: 400, error: checked.error };
    const clean = checked.value;
    const id = sha256(clean.endpoint).slice(0, 16);
    const deviceId = String(meta.deviceId || '').slice(0, 80);
    const item = {
      id,
      endpoint: clean.endpoint,
      keys: clean.keys,
      createdAt: Date.now(),
      ua: String(meta.ua || '').slice(0, 80),
      ...(deviceId ? { deviceId } : {}),
    };
    const idx = subs.findIndex((s) => s.endpoint === clean.endpoint);
    if (idx >= 0) subs[idx] = item;
    else subs.push(item);
    while (subs.length > MAX_SUBS) subs.shift();
    saveSubs();
    return { ok: true, id, count: subs.length };
  }

  // 兼容两种调用：
  //   unsubscribe(deviceId, { endpoint, id })   ← 0.13.5 起 HTTP 路由用（只删自己设备的订阅）
  //   unsubscribe({ endpoint, id, deviceId? })  ← 旧调用/旧测试
  // 归属规则（P1-1）：
  //   - 有 deviceId 的订阅：只能被同一 deviceId 删除（按 endpoint 或 id 匹配）；
  //   - 旧记录（无 deviceId）：仅在 endpoint 匹配时允许删除（兼容老用户退订）；不能按 id 删。
  function unsubscribe(arg = {}, maybeOpts = null) {
    let deviceId = '';
    let opts = {};
    if (typeof arg === 'string') {
      deviceId = arg;
      opts = maybeOpts || {};
    } else {
      opts = arg || {};
      deviceId = String(opts.deviceId || '');
    }
    const endpoint = String(opts.endpoint || '');
    const id = String(opts.id || '');
    if (!endpoint && !id) return { ok: true, removed: 0, count: subs.length };
    const before = subs.length;
    subs = subs.filter((s) => {
      const sDev = String(s.deviceId || '');
      const matchEndpoint = Boolean(endpoint) && s.endpoint === endpoint;
      const matchId = Boolean(id) && s.id === id;
      if (!matchEndpoint && !matchId) return true;
      if (!sDev) return !matchEndpoint; // 旧记录：只有 endpoint 匹配才删
      if (!deviceId) return true; // 别人的/有归属的订阅不能无 deviceId 删除
      if (sDev !== deviceId) return true; // 不能删别的设备的
      return false; // 自己设备的匹配项 → 删除
    });
    if (subs.length !== before) saveSubs();
    return { ok: true, removed: before - subs.length, count: subs.length };
  }

  function vapidAuthorization(endpoint) {
    const { publicKey: pub, privateKeyPem } = loadKey();
    let aud = '';
    try { aud = new URL(endpoint).origin; } catch { /* caller validated */ }
    const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const payload = b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
    const data = `${header}.${payload}`;
    const sig = crypto.sign('sha256', Buffer.from(data), { key: privateKeyPem, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${data}.${b64url(sig)}, k=${pub}`;
  }

  function buildPayload(info) {
    const input = info && typeof info === 'object' ? info : {};
    const title = truncate(input.title ? String(input.title) : '助手在找你', MAX_TITLE);
    const body = truncate(input.body != null ? String(input.body) : '', MAX_BODY);
    const tag = String(input.tag || 'shore').slice(0, 80);
    const out = { title, body, tag };
    if (typeof input.url === 'string' && input.url) out.url = input.url.slice(0, 500);
    return out;
  }

  // 解析订阅密钥；非法时返回 null（发送时回退旧式空 payload，避免历史假订阅炸掉整轮）
  function subKeys(sub) {
    const uaPublic = b64urlDecodeStrict(sub?.keys?.p256dh || '');
    const authSecret = b64urlDecodeStrict(sub?.keys?.auth || '');
    if (!uaPublic || uaPublic.length !== 65 || uaPublic[0] !== 0x04) return null;
    if (!authSecret || authSecret.length !== 16) return null;
    return { uaPublic, authSecret };
  }

  async function sendOne(sub, payload) {
    const keys = subKeys(sub);
    const headers = {
      Authorization: vapidAuthorization(sub.endpoint),
      TTL: '3600',
      Urgency: 'normal',
    };
    let body = null;
    if (keys) {
      try {
        body = encryptWebPush(payload, keys);
      } catch (err) {
        // 单条订阅加密失败（如非曲线点）：记通用错误，回退空 payload，不影响其它订阅
        log.info?.(`push 加密失败，回退空 payload：${String(err?.name || 'error')}`);
        body = null;
      }
    } else {
      log.info?.('push 订阅密钥格式非法，回退空 payload');
    }
    const signal = timeoutSignal(timeoutMs);
    if (body) {
      headers['Content-Encoding'] = 'aes128gcm';
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Length'] = String(body.length);
      const res = await fetchImpl(sub.endpoint, { method: 'POST', headers, body, signal });
      return { status: res.status, ok: res.status === 200 || res.status === 201 || res.status === 202, encrypted: true };
    }
    headers['Content-Length'] = '0';
    const res = await fetchImpl(sub.endpoint, { method: 'POST', headers, signal });
    return { status: res.status, ok: res.status === 200 || res.status === 201 || res.status === 202, encrypted: false };
  }

  async function notify(info = {}) {
    // 0.11.0 P2：vapid 损坏时不假装成功（明确失败，不发送；即使当前没有订阅也要报错）
    try { loadKey(); } catch (err) {
      if (err?.code === 'VAPID_CORRUPT') {
        return { ok: false, status: 503, error: 'vapid_corrupt', message: err.message, sent: 0, removed: 0, failed: 0, total: subs.length };
      }
      return { ok: false, status: 500, error: 'push_key_error', message: String(err?.message ?? err), sent: 0, removed: 0, failed: 0, total: subs.length };
    }
    if (!subs.length) return { ok: true, sent: 0, removed: 0, total: 0 };
    if (typeof fetchImpl !== 'function') return { ok: false, status: 503, error: '当前 Node 没有 fetch（需要 Node 22+）', sent: 0, removed: 0, total: 0 };
    const payload = buildPayload(info);
    let sent = 0;
    let removed = 0;
    let failed = 0;
    const dead = [];
    const snapshot = [...subs];
    // 0.11.0 P2：并发发送（Promise.allSettled），单个订阅超时/抛错不影响其它订阅，也不让整轮被一个挂起拖死。
    const settled = await Promise.allSettled(snapshot.map(async (sub) => {
      // 发送时再校验一次 endpoint（防御旧数据/绕过白名单）；不合法则拒绝发送，不算 404/410，不删订阅。
      const ep = validatePushEndpoint(sub.endpoint, allowedHosts);
      if (!ep.ok) return { sub, blocked: ep.error };
      try {
        const r = await sendOne(sub, payload);
        return { sub, r };
      } catch (err) {
        const name = String(err?.name || err?.code || 'error');
        const timedOut = name === 'TimeoutError' || name === 'AbortError' || name === 'ABORT_ERR';
        return { sub, error: timedOut ? 'timeout' : name };
      }
    }));
    for (const item of settled) {
      if (item.status !== 'fulfilled') {
        failed += 1;
        log.info?.(`push 发送异常：${String(item.reason?.name || 'error')}`);
        continue;
      }
      const { sub, r, error, blocked } = item.value;
      if (blocked) {
        failed += 1;
        log.info?.(`push 订阅 endpoint 不在白名单，拒绝发送（host=${hostOf(sub.endpoint)}）`);
        continue;
      }
      if (error) {
        failed += 1;
        log.info?.(`push 发送${error === 'timeout' ? '超时' : '异常'}（host=${hostOf(sub.endpoint)}）：${error}`);
        continue;
      }
      if (r.ok) { sent += 1; continue; }
      if (r.status === 404 || r.status === 410) { dead.push(sub); removed += 1; continue; }
      failed += 1;
      log.info?.(`push 发送失败 status=${r.status}（host=${hostOf(sub.endpoint)}）`);
    }
    if (dead.length) {
      subs = subs.filter((s) => !dead.includes(s));
      saveSubs();
    }
    return {
      ok: true, sent, removed, total: subs.length,
      ...(failed ? { failed } : {}),
      ...(info && info.hasOwnProperty('tag') ? { tag: String(info.tag) } : {}),
    };
  }

  return {
    publicKey, hasSubscriptions, list, countForDevice, subscribe, unsubscribe,
    removeByDevice, removeDeviceSubscriptions: removeByDevice,
    notify, _loadSubs: loadSubs,
  };
}
