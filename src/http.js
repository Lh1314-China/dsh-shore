/**
 * 随身岸 2.0 的 HTTP 路由：
 *   GET  /__ping              公开探针（还过 Host 栅栏）
 *   GET  /                    有设备 cookie → H5；?code= → 一次配对；否则配对页
 *   POST /auth                表单配对（code + name）
 *   GET  /api/me              当前设备信息
 *   GET  /api/sessions        会话列表
 *   GET  /api/sessions/:id    会话详情
 *   POST /api/sessions/new    新建会话           （需 approve 及以上）
 *   POST /api/sessions/:id/send  发消息          （需 approve 及以上）
 *   POST /api/sessions/:id/stop  停止生成        （需 approve 及以上）
 *   GET  /api/origins         消息来源（?sessionId=&limit=）
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { can } from './auth.js';
import { sniffImageType } from './attachments.js';
import { deriveE2eeKey, decryptEnvelope, encryptJson, encryptBytes } from './e2ee.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// 0.10.0 P1-6：loopback 反代/Funnel 来源才采信 XFF，且只信最后一跳（最近受信代理写入的值）。
// 第一段可被客户端伪造；非 loopback 来源完全忽略 XFF。
export function pickClientIp(sockIpRaw, xffHeader) {
  const sockIp = String(sockIpRaw || '').replace(/^::ffff:/, '');
  const fromLoopback = sockIp === '127.0.0.1' || sockIp === '::1';
  if (!fromLoopback) return sockIp;
  const parts = String(xffHeader || '').split(',').map((s) => s.trim()).filter(Boolean);
  const last = parts.length ? parts[parts.length - 1].slice(0, 64) : '';
  return last || sockIp;
}

// 严格 base64 解码（/api/files/upload 与 /api/files/upload/chunk 共用）：
// 只允许标准字母表与尾部 padding；允许省略 padding；拒绝空白/URL-safe/非规范编码。
export function decodeStrictBase64(dataBase64) {
  if (typeof dataBase64 !== 'string') return { ok: false, error: 'base64 数据不合法' };
  const b64 = dataBase64;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return { ok: false, error: 'base64 数据不合法' };
  const hasPad = b64.includes('=');
  if (hasPad ? b64.length % 4 !== 0 : b64.length % 4 === 1) return { ok: false, error: 'base64 长度不合法' };
  let normalized = b64;
  if (!hasPad) {
    const rem = b64.length % 4;
    if (rem === 2) normalized += '==';
    else if (rem === 3) normalized += '=';
  }
  let buf;
  try {
    buf = Buffer.from(normalized, 'base64');
  } catch {
    return { ok: false, error: 'base64 数据不合法' };
  }
  if (buf.toString('base64') !== normalized) return { ok: false, error: 'base64 数据不合法' };
  return { ok: true, buf };
}

export function createHttpHandler({ publicDir, auth, gate, sessions, interactions = null, events = null, recent, log, readAttachment = null, version = '', assetTag = '', push = null, files = null, live = null, notifier = null, encryptJsonImpl = encryptJson, now = () => Date.now(), notifyTestMinIntervalMs = 10000, notifyTestMaxPerHour = 5 }) {
  // ── /api/notify/test 限流（0.11.0 P2）：同一设备 10s 内至多 1 次且每小时 ≤5 次；成功/失败都计数。
  // 用注入的 now() 便于单测；429 带 Retry-After（秒）。──
  const notifyTestHits = new Map();
  function checkNotifyTest(deviceId) {
    const t = now();
    const key = String(deviceId || '');
    let rec = notifyTestHits.get(key);
    if (!rec) { rec = { lastAt: null, hourStart: t, hourCount: 0 }; notifyTestHits.set(key, rec); }
    if (t - rec.hourStart >= 3600_000) { rec.hourStart = t; rec.hourCount = 0; }
    if (rec.lastAt !== null && t - rec.lastAt < notifyTestMinIntervalMs) {
      const retryAfter = Math.max(1, Math.ceil((notifyTestMinIntervalMs - (t - rec.lastAt)) / 1000));
      return { ok: false, retryAfter };
    }
    if (rec.hourCount >= notifyTestMaxPerHour) {
      const retryAfter = Math.max(1, Math.ceil((rec.hourStart + 3600_000 - t) / 1000));
      return { ok: false, retryAfter };
    }
    rec.lastAt = t;
    rec.hourCount += 1;
    if (notifyTestHits.size > 500) {
      for (const [k, v] of notifyTestHits) {
        if (t - v.hourStart >= 3600_000) notifyTestHits.delete(k);
        if (notifyTestHits.size <= 250) break;
      }
    }
    return { ok: true };
  }
  // ── 配对尝试限流（按来源 IP；10 分钟窗口内最多 10 次失败）──
  const PAIR_WINDOW_MS = 10 * 60 * 1000;
  const PAIR_MAX_FAILS = 10;
  const pairFailures = new Map();
  function pairBlockSeconds(ip) {
    const rec = pairFailures.get(ip);
    if (!rec) return 0;
    const now = Date.now();
    if (now - rec.first >= PAIR_WINDOW_MS) { pairFailures.delete(ip); return 0; }
    if (rec.count < PAIR_MAX_FAILS) return 0;
    return Math.ceil((PAIR_WINDOW_MS - (now - rec.first)) / 1000);
  }
  function notePairFailure(ip) {
    const now = Date.now();
    const rec = pairFailures.get(ip);
    if (!rec || now - rec.first >= PAIR_WINDOW_MS) pairFailures.set(ip, { first: now, count: 1 });
    else rec.count += 1;
    if (pairFailures.size > 1000) {
      for (const [k, v] of pairFailures) {
        if (now - v.first >= PAIR_WINDOW_MS) pairFailures.delete(k);
        if (pairFailures.size <= 500) break;
      }
    }
  }
  function notePairSuccess(ip) { pairFailures.delete(ip); }

  // 响应体 gzip：手机经 Funnel/校园网时，118KB 的会话详情压完只剩 ~1/4，慢网下差别很大
  function writeBody(res, status, headers, body) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const ae = String(res.req?.headers?.['accept-encoding'] || '');
    if (buf.length >= 1024 && /\bgzip\b/i.test(ae)) {
      try {
        const gz = zlib.gzipSync(buf, { level: 6 });
        res.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'vary': 'Accept-Encoding', 'content-length': gz.length });
        res.end(gz);
        return;
      } catch { /* fall through to plain */ }
    }
    res.writeHead(status, { ...headers, 'content-length': buf.length });
    res.end(buf);
  }

  // 0.10.0 P1-1：响应加密失败时绝不悄悄回退明文数据，只回纯错误并关连接。
  function sendE2eEncryptFailed(res, aad = '') {
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    try { res.removeHeader?.('x-shore-e2e'); } catch { /* ignore */ }
    try { res.setHeader('connection', 'close'); } catch { /* ignore */ }
    const body = JSON.stringify({ ok: false, error: 'e2ee_encrypt_failed', message: '响应加密失败' });
    writeBody(res, 500, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'connection': 'close',
    }, body);
  }

  function sendJson(res, status, obj) {
    let body;
    if (res._shoreE2eKey) {
      try {
        body = JSON.stringify({ e2e: encryptJsonImpl(obj, res._shoreE2eKey, res._shoreE2eAad || '') });
        res.setHeader('x-shore-e2e', '1');
      } catch (err) {
        const where = res._shoreE2eAad || '';
        log.error(`E2EE 响应加密失败（${where}）：${String(err?.message ?? err)}`);
        delete res._shoreE2eKey;
        delete res._shoreE2eAad;
        sendE2eEncryptFailed(res, where);
        return;
      }
    } else {
      body = JSON.stringify(obj);
    }
    writeBody(res, status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }, body);
  }

  // 0.13.5 发布前审计 P1-7：请求解密失败（E2EE_BAD）时的明文 400 控制响应。
  // 注意：这是控制响应，不是业务数据，不含任何敏感内容（只有错误文案）；
  // 带 x-shore-e2ee-error: bad 头让客户端区分「口令不对/请求被改」与「中间人降级」，
  // 不把解密失败误报成 downgrade。E2EE 设备的真实业务响应仍必须带 x-shore-e2e: 1。
  function sendE2eeBad(res, payload) {
    delete res._shoreE2eKey;
    delete res._shoreE2eAad;
    try { res.removeHeader?.('x-shore-e2e'); } catch { /* ignore */ }
    try { res.setHeader('x-shore-e2ee-error', 'bad'); } catch { /* ignore */ }
    sendJson(res, 400, payload);
  }

  function sendHtml(res, status, html) {
    writeBody(res, status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    }, html);
  }

  // 读取 JSON/表单请求体：超限时抛 BODY_TOO_LARGE（由上层回 413 JSON），
  // 不再直接 destroy 连接（否则手机只看到「网络错误」，不知道是图太大/请求太大）。
  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers?.['content-length']);
      const makeErr = () => {
        const e = new Error('请求体太大');
        e.code = 'BODY_TOO_LARGE';
        e.status = 413;
        return e;
      };
      if (Number.isFinite(declared) && declared > limit) {
        reject(makeErr());
        return;
      }
      let size = 0;
      let done = false;
      const chunks = [];
      const fail = () => {
        if (done) return;
        done = true;
        req.removeListener('data', onData);
        reject(makeErr());
      };
      function onData(chunk) {
        if (done) return;
        size += chunk.length;
        if (size > limit) { fail(); return; }
        chunks.push(chunk);
      }
      req.on('data', onData);
      req.on('end', () => {
        if (done) return;
        done = true;
        const text = Buffer.concat(chunks).toString('utf8');
        const key = req._shoreE2eKey;
        if (!key) { resolve(text); return; }
        // E2EE：body 必须是 { e2e: 'v1:...' } 信封；解密后把内层 JSON 字符串交给路由
        try {
          let outer = null;
          try { outer = JSON.parse(text || '{}'); } catch { outer = null; }
          const envelope = outer && typeof outer.e2e === 'string' ? outer.e2e : '';
          if (!envelope) { reject(Object.assign(new Error('缺少加密信封'), { code: 'E2EE_BAD', status: 400 })); return; }
          resolve(decryptEnvelope(envelope, key, req._shoreE2eAad || ''));
        } catch {
          reject(Object.assign(new Error('端到端解密失败（口令不对或请求被改）'), { code: 'E2EE_BAD', status: 400 }));
        }
      });
      req.on('error', (err) => {
        if (done) return;
        done = true;
        reject(err);
      });
    });
  }

  function safeImageName(raw) {
    let s = String(raw ?? '').trim().slice(0, 120);
    s = s.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '');
    return (s || 'photo').slice(0, 80);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pairPage({ code = '', error = '' } = {}) {
    const note = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b1a2a">
<title>随身岸 2.0</title>
<style>
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1a2a;color:#e8f4ff;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
 .card{width:min(92vw,380px);background:#12283d;border:1px solid #24445f;border-radius:18px;padding:26px 22px;box-shadow:0 10px 40px rgba(0,0,0,.35)}
 h1{margin:0 0 6px;font-size:20px} p{margin:8px 0;color:#9fb8cc;font-size:13px;line-height:1.6}
 input{width:100%;box-sizing:border-box;margin:10px 0;padding:12px 14px;border-radius:12px;border:1px solid #2a4c68;background:#0e2132;color:#e8f4ff;font-size:16px}
 button{width:100%;padding:12px;border:0;border-radius:12px;background:#2fb6c9;color:#04202a;font-weight:700;font-size:16px}
 .err{color:#ff8f8f}
</style></head>
<body><div class="card">
<h1>随身岸 2.0</h1>
<p>这里需要配对。用助手给的一次性链接打开，或者把配对码贴进来；第一次配对会给这台设备起个名字。</p>
${note}
<form method="POST" action="/auth" autocomplete="off">
  <input name="code" value="${escapeHtml(code)}" placeholder="配对码" autocapitalize="off" autocorrect="off" spellcheck="false" required>
  <input name="name" placeholder="设备名（可选，例如 iPhone）" maxlength="40">
  <button type="submit">进入</button>
</form>
</div></body></html>`;
  }

  function serveStatic(res, filename) {
    try {
      const data = fs.readFileSync(path.join(publicDir, filename));
      writeBody(res, 200, {
        'content-type': MIME[path.extname(filename)] || 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }, data);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    // 来源 IP：优先直连 socket；只有来自本机反代/Funnel（loopback）的请求才采信 XFF，
    // 否则外部请求自带一个假的 X-Forwarded-For 就能绕过配对限流、把日志 IP 也带歪。
    const sockIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    const remote = pickClientIp(sockIp, req.headers['x-forwarded-for']);
    const ua = String(req.headers['user-agent'] || '').slice(0, 60);
    recent.push(`${new Date().toTimeString().slice(0, 8)} ${req.method} ${pathname} from ${remote} [${ua}]`);
    if (recent.length > 40) recent.shift();
    log.debug(`${req.method} ${pathname} from=${remote} ua=${ua}`);

    const g = gate.check(req);
    if (!g.ok) {
      log.info(`拒绝来源（${g.reason}）：${req.method} ${pathname} Host=${req.headers.host || ''}`);
      sendJson(res, 403, { ok: false, error: 'forbidden', reason: g.reason });
      return;
    }

    if (req.method === 'GET' && pathname === '/__ping') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`pong ${new Date().toISOString()}\n`);
      return;
    }

    // 版本探针（公开、无敏感信息）：手机页面据此提示「有新版本，点此刷新」
    if (req.method === 'GET' && pathname === '/api/version') {
      sendJson(res, 200, { ok: true, version: String(version || ''), asset: String(assetTag || '') });
      return;
    }

    const staticMap = {
      '/index.html': 'index.html',
      '/app.js': 'app.js',
      '/ui-logic.js': 'ui-logic.js',
      '/outbox.js': 'outbox.js',
      '/markdown.js': 'markdown.js',
      '/sw.js': 'sw.js',
      '/style.css': 'style.css',
      '/manifest.webmanifest': 'manifest.webmanifest',
      '/icon.svg': 'icon.svg',
      '/apple-touch-icon.png': 'apple-touch-icon.png',
      '/icon-512.png': 'icon-512.png',
    };
    if (req.method === 'GET' && Object.hasOwn(staticMap, pathname)) {
      serveStatic(res, staticMap[pathname]);
      return;
    }

    if (req.method === 'GET' && pathname === '/') {
      const device = auth.authenticate(req);
      if (device) {
        try { auth.renewIfNeeded?.(req, res, device); } catch { /* ignore */ }
        try {
          sendHtml(res, 200, fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8'));
        } catch {
          sendHtml(res, 500, '页面文件缺失');
        }
        return;
      }
      const code = url.searchParams.get('code');
      if (code) {
        const blocked = pairBlockSeconds(remote);
        if (blocked > 0) {
          sendHtml(res, 429, pairPage({ error: `尝试太多次了，${blocked} 秒后再试。` }));
          return;
        }
        const paired = auth.pair({ code, name: '手机' });
        if (paired) {
          notePairSuccess(remote);
          auth.setDeviceCookie(req, res, paired.token);
          log.info(`一次性链接配对成功：${paired.device.id}`);
          res.writeHead(302, { location: './', 'cache-control': 'no-store' });
          res.end();
          return;
        }
        notePairFailure(remote);
        sendHtml(res, 403, pairPage({ error: '链接已失效、已被使用，或者口令不对。让助手再给一个吧。' }));
        return;
      }
      sendHtml(res, 401, pairPage());
      return;
    }

    if (req.method === 'POST' && pathname === '/auth') {
      let body = '';
      try { body = await readBody(req, 8 * 1024); } catch { /* ignore */ }
      const blocked = pairBlockSeconds(remote);
      if (blocked > 0) {
        sendHtml(res, 429, pairPage({ error: `尝试太多次了，${blocked} 秒后再试。` }));
        return;
      }
      const params = new URLSearchParams(body);
      const code = (params.get('code') || '').trim();
      const name = params.get('name') || '手机';
      const paired = auth.pair({ code, name });
      if (paired) {
        notePairSuccess(remote);
        auth.setDeviceCookie(req, res, paired.token);
        res.writeHead(302, { location: './', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      notePairFailure(remote);
      sendHtml(res, 401, pairPage({ error: '口令不对，或者已经过期了。', code }));
      return;
    }

    if (pathname.startsWith('/api/')) {
      const device = auth.authenticate(req);
      if (!device) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      try { auth.renewIfNeeded?.(req, res, device); } catch { /* ignore */ }
      // ── 端到端加密（v2，0.9.0）：已激活的设备强制加密所有 /api（JSON、附件、SSE 均不豁免）──
      const hasHeader = String(req.headers['x-shore-e2e'] || '') === '1';
      if (device.e2e) {
        if (!hasHeader) {
          sendJson(res, 426, { ok: false, error: 'e2ee_required', message: '此设备已开启端到端加密，请在手机 🔐 面板输入口令' });
          return;
        }
        const keyStr = auth.e2eeKeyOf?.(device) || '';
        if (!keyStr) { sendJson(res, 426, { ok: false, error: 'e2ee_required' }); return; }
        const keyBuf = deriveE2eeKey(keyStr);
        const aad = `${req.method} ${pathname}`;
        req._shoreE2eKey = keyBuf;
        req._shoreE2eAad = aad;
        res._shoreE2eKey = keyBuf;
        res._shoreE2eAad = aad;
      } else if (hasHeader) {
        sendJson(res, 409, { ok: false, error: 'e2ee_not_active', message: '服务端未启用端到端加密（请让助手重新生成口令）' });
        return;
      }
      try {
        if (req.method === 'POST' && pathname === '/api/e2ee/activate') {
          const raw = await readBody(req, 8 * 1024);
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch { /* invalid json */ }
          const dev = auth.e2eeActivate?.(device.id, body?.proof);
          if (!dev) { sendJson(res, 400, { ok: false, error: 'e2ee_activate_failed', message: '口令不对，或者还没让助手生成 E2EE 口令' }); return; }
          sendJson(res, 200, { ok: true, e2ee: true });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/e2ee/disable') {
          // 0.10.0 P0-1：关闭加密必须带口令证明（HMAC(key,'shore-e2ee-disable-v1')）；
          // 没启用（e2eKey 空）时按幂等返回 disabled:false，不要求 proof。
          let raw = '';
          try {
            raw = await readBody(req, 8 * 1024);
          } catch (err) {
            if (err && err.code === 'E2EE_BAD') {
              // 设备已激活 E2EE（res._shoreE2eKey 已派生）→ 保持加密错误响应（与历史行为/测试一致）；
              // 外层 catch 的 E2EE_BAD（如请求无法解密）才走明文控制响应 + x-shore-e2ee-error: bad。
              sendJson(res, 400, { ok: false, error: 'e2ee_disable_failed', message: '关闭加密需要口令证明' });
              return;
            }
            throw err;
          }
          let body = {};
          try { body = JSON.parse(raw || '{}') || {}; } catch { body = {}; }
          const r = auth.e2eeDisableWithProof?.(device.id, body?.proof);
          if (!r || !r.ok) {
            sendJson(res, 400, { ok: false, error: 'e2ee_disable_failed', message: '关闭加密需要口令证明' });
            return;
          }
          sendJson(res, 200, { ok: true, e2ee: false, disabled: Boolean(r.disabled) });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/logout') {
          const dev = auth.logoutDevice?.(req);
          auth.clearDeviceCookie(res);
          log.info(`设备自己退出：${device.id}（${device.name}）${dev ? '' : '（设备已不在）'}`);
          sendJson(res, 200, { ok: true, loggedOut: Boolean(dev) });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/me') {
          sendJson(res, 200, {
            ok: true,
            device: {
              id: device.id,
              name: device.name,
              permission: device.permission,
              createdAt: device.createdAt ?? null,
              expiresAt: device.expiresAt ?? null,
            },
          });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/sessions') {
          // 0.13.2 Phase G：返回完整视图（sessions 兼容 + groups/pinnedSessionIds/archivedSessionIds）；
          // 旧测试/旧 sessions 对象只有 listSessions 时退化但仍带齐四个字段。
          let view;
          if (typeof sessions.listSessionView === 'function') {
            view = await sessions.listSessionView();
          } else {
            const list = await sessions.listSessions();
            view = { sessions: Array.isArray(list) ? list : [], groups: [], pinnedSessionIds: [], archivedSessionIds: [] };
          }
          const safeView = view && typeof view === 'object' ? view : {};
          sendJson(res, 200, {
            ok: true,
            sessions: Array.isArray(safeView.sessions) ? safeView.sessions : [],
            groups: Array.isArray(safeView.groups) ? safeView.groups : [],
            pinnedSessionIds: Array.isArray(safeView.pinnedSessionIds) ? safeView.pinnedSessionIds : [],
            archivedSessionIds: Array.isArray(safeView.archivedSessionIds) ? safeView.archivedSessionIds : [],
          });
          return;
        }
        // ── 工作区文件只读（0.7.0 Phase B）：根/列表/读取；不含写能力；E2EE 设备自动走加密信封 ──
        // 0.10.0 P1-5：至少 approve/full；readonly 不能浏览整个工作区。
        if (req.method === 'GET' && pathname === '/api/files/roots') {
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'forbidden', message: '只读设备不能浏览工作区文件' }); return; }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          sendJson(res, 200, { ok: true, roots: files.listRoots() });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/files/list') {
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'forbidden', message: '只读设备不能浏览工作区文件' }); return; }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          const root = url.searchParams.get('root') || '';
          const relPath = url.searchParams.get('path') || '';
          const r = files.list(root, relPath);
          sendJson(res, r.ok ? 200 : (r.status || 400), r);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/files/read') {
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'forbidden', message: '只读设备不能浏览工作区文件' }); return; }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          const root = url.searchParams.get('root') || '';
          const relPath = url.searchParams.get('path') || '';
          const r = files.read(root, relPath);
          if (!r.ok) log.info(`files.read 拒绝 root=${root} path=${relPath} status=${r.status}（${r.error}）`);
          sendJson(res, r.ok ? 200 : (r.status || 400), r);
          return;
        }
        // 0.13.3 Phase H2：大文件分片读取（权限同 /api/files/read；每次最多 2MB）
        if (req.method === 'GET' && pathname === '/api/files/read-slice') {
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'forbidden', message: '只读设备不能浏览工作区文件' }); return; }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          const root = url.searchParams.get('root') || '';
          const relPath = url.searchParams.get('path') || '';
          const offsetRaw = url.searchParams.get('offset');
          const limitRaw = url.searchParams.get('limit');
          const parseIntParam = (raw, fallback) => {
            if (raw === null || raw === '') return fallback;
            if (!/^\d+$/.test(raw)) return null;
            const n = Number(raw);
            return Number.isInteger(n) ? n : null;
          };
          const offset = parseIntParam(offsetRaw, 0);
          const limit = parseIntParam(limitRaw, 2 * 1024 * 1024);
          if (offset === null) {
            sendJson(res, 400, { ok: false, status: 400, error: 'offset 必须为非负整数' });
            return;
          }
          if (limit === null || limit <= 0 || limit > 2 * 1024 * 1024) {
            sendJson(res, 400, { ok: false, status: 400, error: limit !== null && limit > 2 * 1024 * 1024 ? 'limit 不能超过 2MB' : 'limit 必须为正整数' });
            return;
          }
          const r = files.readSlice(root, relPath, { offset, limit });
          if (!r.ok) log.info(`files.readSlice 拒绝 root=${root} path=${relPath} status=${r.status}（${r.error}）`);
          sendJson(res, r.ok ? 200 : (r.status || 400), r);
          return;
        }
        // 0.13.0 Phase F：工作区文件上传（写操作，必须 full 权限；不在 E2EE 豁免名单里）
        if (req.method === 'POST' && pathname === '/api/files/upload') {
          if (!can(device, 'full')) {
            sendJson(res, 403, { ok: false, error: 'forbidden', message: '上传文件需要 full 权限' });
            return;
          }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          const raw = await readBody(req, 16 * 1024 * 1024);
          let body = null;
          try { body = JSON.parse(raw || '{}'); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
            return;
          }
          const { root, path: relPath, dataBase64 } = body;
          if (typeof root !== 'string' || typeof relPath !== 'string' || typeof dataBase64 !== 'string') {
            sendJson(res, 400, { ok: false, error: '缺少或错误参数：root/path/dataBase64 必须是字符串' });
            return;
          }
          if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'overwrite 必须是布尔值' });
            return;
          }
          const decoded = decodeStrictBase64(dataBase64);
          if (!decoded.ok) {
            sendJson(res, 400, { ok: false, error: decoded.error });
            return;
          }
          const buf = decoded.buf;
          const result = files.write(root, relPath, buf, { overwrite: body.overwrite === true });
          if (!result.ok) log.info(`files.write 拒绝 root=${root} path=${String(relPath).slice(0, 200)} status=${result.status || 400}（${result.error}）`);
          sendJson(res, result.ok ? 200 : (result.status || 400), result);
          return;
        }
        // 0.13.3 Phase H：文件重命名 / 删除（full 权限；不在 E2EE 豁免名单里）
        if (req.method === 'POST' && (pathname === '/api/files/rename' || pathname === '/api/files/delete')) {
          const isRename = pathname === '/api/files/rename';
          if (!can(device, 'full')) {
            sendJson(res, 403, { ok: false, error: 'forbidden', message: '重命名/删除文件需要 full 权限' });
            return;
          }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          const raw = await readBody(req, 64 * 1024);
          let body = null;
          try { body = JSON.parse(raw || '{}'); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
            return;
          }
          const { root, path: relPath } = body;
          if (typeof root !== 'string' || typeof relPath !== 'string' || (isRename && typeof body.newName !== 'string')) {
            sendJson(res, 400, {
              ok: false,
              error: isRename ? '缺少或错误参数：root/path/newName 必须是字符串' : '缺少或错误参数：root/path 必须是字符串',
            });
            return;
          }
          const result = isRename
            ? files.rename(root, relPath, body.newName)
            : files.remove(root, relPath);
          if (!result.ok) {
            log.info(`${isRename ? 'files.rename' : 'files.remove'} 拒绝 root=${root} path=${String(relPath).slice(0, 200)} status=${result.status || 400}（${result.error}）`);
          }
          sendJson(res, result.ok ? 200 : (result.status || 400), result);
          return;
        }
        // 0.13.3 Phase H：大文件分片上传（start / chunk / finish / abort；均 full 权限，E2EE 自动）
        // 0.13.4 Phase H3：新增 upload/status（弱网中断后核对服务端已收字节/下一片序号，不含内容）
        if (req.method === 'POST' && (pathname === '/api/files/upload/start' || pathname === '/api/files/upload/chunk' || pathname === '/api/files/upload/finish' || pathname === '/api/files/upload/abort' || pathname === '/api/files/upload/status')) {
          if (!can(device, 'full')) {
            sendJson(res, 403, { ok: false, error: 'forbidden', message: '上传文件需要 full 权限' });
            return;
          }
          if (!files) { sendJson(res, 503, { ok: false, error: '文件服务未启用' }); return; }
          const limit = pathname === '/api/files/upload/chunk' ? 8 * 1024 * 1024 : 64 * 1024;
          const raw = await readBody(req, limit);
          let body = null;
          try { body = JSON.parse(raw || '{}'); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
            return;
          }
          let result;
          if (pathname === '/api/files/upload/start') {
            const { root, path: relPath, size } = body;
            if (typeof root !== 'string' || typeof relPath !== 'string' || typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
              sendJson(res, 400, { ok: false, error: '缺少或错误参数：root/path 必须为字符串，size 必须为非负整数' });
              return;
            }
            if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') {
              sendJson(res, 400, { ok: false, error: 'overwrite 必须是布尔值' });
              return;
            }
            result = files.startUpload(root, relPath, size, { overwrite: body.overwrite === true, deviceId: device.id });
          } else if (pathname === '/api/files/upload/chunk') {
            const { uploadId, index, dataBase64 } = body;
            if (typeof uploadId !== 'string' || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || typeof dataBase64 !== 'string') {
              sendJson(res, 400, { ok: false, error: '缺少或错误参数：uploadId/dataBase64 必须为字符串，index 必须为非负整数' });
              return;
            }
            const decoded = decodeStrictBase64(dataBase64);
            if (!decoded.ok) {
              sendJson(res, 400, { ok: false, error: decoded.error });
              return;
            }
            result = files.appendUploadChunk({ uploadId, index, data: decoded.buf, deviceId: device.id });
          } else if (pathname === '/api/files/upload/status') {
            const { uploadId } = body;
            if (typeof uploadId !== 'string' || !uploadId) {
              sendJson(res, 400, { ok: false, error: '缺少或错误参数：uploadId 必须为非空字符串' });
              return;
            }
            result = files.uploadStatus({ uploadId, deviceId: device.id });
            if (result.ok) {
              try { log.info(`files.upload.status uploadId=${uploadId} received=${result.received} nextIndex=${result.nextIndex}`); } catch { /* ignore */ }
            }
          } else {
            const { uploadId } = body;
            if (typeof uploadId !== 'string') {
              sendJson(res, 400, { ok: false, error: '缺少或错误参数：uploadId 必须为字符串' });
              return;
            }
            result = pathname === '/api/files/upload/finish'
              ? files.finishUpload({ uploadId, deviceId: device.id })
              : files.abortUpload({ uploadId, deviceId: device.id });
          }
          if (!result.ok) {
            log.info(`files.upload 拒绝 path=${pathname} status=${result.status || 400}（${result.error}）`);
          }
          sendJson(res, result.ok ? 200 : (result.status || 400), result);
          return;
        }
        // 图片附件（H5 聊天里显示缩略图）：只给已配对设备看
        const mAttach = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
        if (mAttach && req.method === 'GET') {
          let attachmentId = '';
          try { attachmentId = decodeURIComponent(mAttach[1]); } catch { attachmentId = ''; }
          if (!/^sha256:[0-9a-f]{64}$/.test(attachmentId)) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
          const r = typeof readAttachment === 'function' ? readAttachment(attachmentId) : null;
          if (r && r.tooLarge) { sendJson(res, 413, { ok: false, error: 'attachment too large' }); return; }
          if (!r || !r.data) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
          const b = r.data;
          // 只放行图片魔数；readAttachment 没给合法图片类型时也再按字节兜底一次
          let mt = typeof r.mediaType === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(r.mediaType) ? r.mediaType : '';
          if (!mt) {
            if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) mt = 'image/png';
            else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) mt = 'image/jpeg';
            else if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) mt = 'image/gif';
            else if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) mt = 'image/webp';
          }
          if (!mt) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
          // E2EE v2 设备：返回二进制信封（纯文本 base64url），不做 public 缓存；客户端 fetch + 解密成 blob URL
          if (res._shoreE2eKey) {
            let env;
            try {
              env = encryptBytes(b, res._shoreE2eKey, `GET ${pathname}`);
            } catch (err) {
              log.error(`E2EE 附件加密失败（${pathname}）：${String(err?.message ?? err)}`);
              delete res._shoreE2eKey;
              delete res._shoreE2eAad;
              sendE2eEncryptFailed(res, `GET ${pathname}`);
              return;
            }
            const envBuf = Buffer.from(env, 'utf8');
            res.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'content-length': envBuf.length,
              'x-shore-e2e': '1',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            res.end(envBuf);
            return;
          }
          res.writeHead(200, {
            'content-type': mt,
            'content-length': b.length,
            'cache-control': 'private, max-age=86400, immutable',
            'x-content-type-options': 'nosniff',
          });
          res.end(b);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/origins') {
          const sid = url.searchParams.get('sessionId') || '';
          if (!sid) {
            sendJson(res, 400, { ok: false, error: 'origins 需要 sessionId' });
            return;
          }
          const r = await sessions.origins(sid, url.searchParams.get('limit') || 5);
          sendJson(res, r.ok === false ? 400 : 200, r);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/pending' && interactions) {
          sendJson(res, 200, { ok: true, ...interactions.listPending() });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/events' && events) {
          events.subscribe(req, res, {
            deviceId: device.id,
            e2eKey: res._shoreE2eKey || null,
            e2eAad: res._shoreE2eAad || '',
          });
          return;
        }
        const mApprove = /^\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
        if (mApprove && req.method === 'POST' && interactions) {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mApprove[1]);
          const raw = await readBody(req, 16 * 1024);
          let decision = '';
          try { decision = String(JSON.parse(raw)?.decision ?? ''); } catch { /* invalid json */ }
          const r = interactions.decideApproval(id, decision);
          if (r.ok) log.info(`设备 ${device.id}（${device.name}）处理审批 ${id} → ${r.outcome}`);
          sendJson(res, r.ok ? 200 : (r.status || 400), r.ok ? { ok: true, id: r.id, outcome: r.outcome } : { ok: false, error: r.error });
          return;
        }
        const mAnswer = /^\/api\/questions\/([^/]+)\/answer$/.exec(pathname);
        if (mAnswer && req.method === 'POST' && interactions) {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mAnswer[1]);
          const raw = await readBody(req, 64 * 1024);
          let answers = null;
          try { answers = JSON.parse(raw)?.answers; } catch { /* invalid json */ }
          const r = interactions.answerQuestion(id, answers);
          if (r.ok) log.info(`设备 ${device.id}（${device.name}）回答提问 ${id}`);
          sendJson(res, r.ok ? 200 : (r.status || 400), r.ok ? { ok: true, id: r.id, answers: r.answers } : { ok: false, error: r.error });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/sessions/new') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const created = await sessions.createSession();
          sendJson(res, 200, { ok: true, sessionId: created?.sessionId ?? null });
          return;
        }
        // ── 会话搜索：必须排在 /api/sessions/:id 之前，避免 "search" 被当会话 id ──
        if (req.method === 'GET' && pathname === '/api/sessions/search') {
          if (typeof sessions.searchSessions !== 'function') {
            sendJson(res, 400, { ok: false, error: '搜索不可用' });
            return;
          }
          const q = url.searchParams.get('q') || '';
          const r = await sessions.searchSessions(q);
          sendJson(res, r.ok ? 200 : 400, r.ok ? r : { ok: false, error: r.error || '搜索失败' });
          return;
        }
        const mRename = /^\/api\/sessions\/([^/]+)\/rename$/.exec(pathname);
        if (mRename && req.method === 'POST') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          if (typeof sessions.renameSession !== 'function') {
            sendJson(res, 400, { ok: false, error: '重命名不可用' });
            return;
          }
          const id = decodeURIComponent(mRename[1]);
          const raw = await readBody(req, 8 * 1024);
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch { /* invalid json */ }
          const r = await sessions.renameSession(id, body.title);
          if (r.ok) log.info(`设备 ${device.id}（${device.name}）重命名会话 ${id} → ${r.title}`);
          sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, title: r.title } : { ok: false, error: r.error });
          return;
        }
        const mLive = /^\/api\/sessions\/([^/]+)\/live$/.exec(pathname);
        if (mLive && req.method === 'GET') {
          const id = decodeURIComponent(mLive[1]);
          sendJson(res, 200, { ok: true, live: live ? (live.get?.(id) ?? null) : null });
          return;
        }
        const m = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
        if (m && req.method === 'GET') {
          const id = decodeURIComponent(m[1]);
          const beforeSeq = url.searchParams.get('beforeSeq') || undefined;
          const detail = await sessions.sessionDetail(id, { beforeSeq });
          detail.live = live ? (live.get?.(id) ?? null) : null;
          sendJson(res, 200, { ok: true, session: detail });
          return;
        }
        const mQueue = /^\/api\/sessions\/([^/]+)\/queue$/.exec(pathname);
        if (mQueue && req.method === 'GET' && typeof sessions.readQueue === 'function') {
          const id = decodeURIComponent(mQueue[1]);
          sendJson(res, 200, { ok: true, sessionId: id, ...sessions.readQueue(id) });
          return;
        }
        const mQueueItem = /^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/.exec(pathname);
        if (mQueueItem && req.method === 'POST' && typeof sessions.updateQueueItem === 'function') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mQueueItem[1]);
          const itemId = decodeURIComponent(mQueueItem[2]);
          const raw = await readBody(req, 8 * 1024);
          let action = '';
          try { action = String(JSON.parse(raw)?.action ?? ''); } catch { /* invalid json */ }
          const r = await sessions.updateQueueItem(id, itemId, action);
          if (r.ok) log.info(`设备 ${device.id}（${device.name}）队列操作 ${action} 会话=${id} item=${itemId}`);
          sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error });
          return;
        }
        // ── Web Push（系统通知）──
        if (req.method === 'GET' && pathname === '/api/push/key') {
          if (!push) { sendJson(res, 503, { ok: false, error: 'Web Push 未启用' }); return; }
          try {
            // 按设备给出是否已订阅（可选字段，兼容旧客户端；key 本身是全局 VAPID 公钥）
            const deviceSubscriptions = typeof push.countForDevice === 'function' ? push.countForDevice(device.id) : undefined;
            sendJson(res, 200, {
              ok: true,
              publicKey: push.publicKey(),
              ...(deviceSubscriptions === undefined ? {} : { deviceSubscriptions }),
            });
          } catch (err) {
            if (err && err.code === 'VAPID_CORRUPT') {
              sendJson(res, 503, { ok: false, error: 'vapid_corrupt', message: 'vapid.json 损坏，请修复或删除后重新订阅' });
              return;
            }
            throw err;
          }
          return;
        }
        if (req.method === 'POST' && pathname === '/api/push/subscribe') {
          if (!push) { sendJson(res, 503, { ok: false, error: 'Web Push 未启用' }); return; }
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' }); return; }
          const raw = await readBody(req, 8 * 1024);
          let body = {};
          try { body = JSON.parse(raw || '{}') || {}; } catch { /* invalid json */ }
          const r = push.subscribe(device.id, body.subscription, { ua });
          if (r.ok) log.info(`设备 ${device.id} 订阅系统通知（共 ${r.count} 个）`);
          const { status: errStatus, ...payload } = r || {};
          sendJson(res, r.ok ? 200 : (errStatus || 400), payload);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/push/unsubscribe') {
          if (!push) { sendJson(res, 503, { ok: false, error: 'Web Push 未启用' }); return; }
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' }); return; }
          const raw = await readBody(req, 8 * 1024);
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch { /* invalid json */ }
          const r = push.unsubscribe(device.id, { endpoint: String(body.endpoint || ''), id: String(body.id || '') });
          sendJson(res, 200, r);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/push/test') {
          if (!push) { sendJson(res, 503, { ok: false, error: 'Web Push 未启用' }); return; }
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' }); return; }
          // 0.11.1 P3-1：push/test 与 notify/test 共用同一设备限流桶（10s/1 次 + 每小时 5 次，成败都计数）。
          const lim = checkNotifyTest(device.id);
          if (!lim.ok) {
            try { res.setHeader('retry-after', String(lim.retryAfter)); } catch { /* ignore */ }
            sendJson(res, 429, { ok: false, error: 'rate_limited', retryAfter: lim.retryAfter });
            return;
          }
          const r = await push.notify({ title: '测试通知', body: '这是来自随身岸的测试通知', tag: 'shore-test' });
          const { status: errStatus, ...payload } = r || {};
          sendJson(res, r && r.ok === false ? (errStatus || 500) : 200, payload);
          return;
        }
        // ── 多通道通知（0.8.0）：状态不泄露任何 key/token；测试走全通道扇出 ──
        if (req.method === 'GET' && pathname === '/api/notify/status') {
          if (notifier && typeof notifier.status === 'function') {
            sendJson(res, 200, notifier.status());
            return;
          }
          const subscriptions = push && typeof push.list === 'function' ? push.list().length : 0;
          sendJson(res, 200, { ok: true, channels: { webpush: { subscriptions }, bark: { enabled: false }, telegram: { enabled: false } } });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/notify/test') {
          if (!notifier || typeof notifier.notify !== 'function') { sendJson(res, 503, { ok: false, error: '通知服务未启用' }); return; }
          if (!can(device, 'approve')) { sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' }); return; }
          const lim = checkNotifyTest(device.id);
          if (!lim.ok) {
            try { res.setHeader('retry-after', String(lim.retryAfter)); } catch { /* ignore */ }
            sendJson(res, 429, { ok: false, error: 'rate_limited', retryAfter: lim.retryAfter });
            return;
          }
          const r = await notifier.notify({ title: '测试通知', body: '这是来自随身岸的测试通知', tag: 'shore-test' });
          sendJson(res, 200, r);
          return;
        }
        const mControls = /^\/api\/sessions\/([^/]+)\/controls$/.exec(pathname);
        if (mControls && req.method === 'GET' && typeof sessions.getControls === 'function') {
          const id = decodeURIComponent(mControls[1]);
          sendJson(res, 200, await sessions.getControls(id));
          return;
        }
        const mModel = /^\/api\/sessions\/([^/]+)\/model$/.exec(pathname);
        if (mModel && req.method === 'POST' && typeof sessions.selectSessionModel === 'function') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mModel[1]);
          const raw = await readBody(req, 8 * 1024);
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch { /* invalid json */ }
          const r = await sessions.selectSessionModel(id, body);
          if (r.ok) log.info(`设备 ${device.id}（${device.name}）切换模型 会话=${id} → ${r.selected?.provider}/${r.selected?.model}${r.selected?.reasoningEffort ? '/' + r.selected.reasoningEffort : ''}`);
          sendJson(res, r.ok ? 200 : 400, r);
          return;
        }
        const mPreset = /^\/api\/sessions\/([^/]+)\/preset$/.exec(pathname);
        if (mPreset && req.method === 'POST' && typeof sessions.selectSessionPreset === 'function') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mPreset[1]);
          const raw = await readBody(req, 8 * 1024);
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch { /* invalid json */ }
          const r = await sessions.selectSessionPreset(id, body.agentPreset ?? body.preset ?? '');
          if (r.ok) log.info(`设备 ${device.id}（${device.name}）切换预设 会话=${id} → ${r.preset}`);
          sendJson(res, r.ok ? 200 : 400, r);
          return;
        }
        const mSend = /^\/api\/sessions\/([^/]+)\/send$/.exec(pathname);
        if (mSend && req.method === 'POST') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mSend[1]);
          const raw = await readBody(req, 16 * 1024 * 1024);
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch { /* invalid json */ }
          const text = String(body.text ?? '').trim();
          if (text.length > 6000) { sendJson(res, 400, { ok: false, error: '消息太长了（上限 6000 字）' }); return; }
          const imgIn = body.image && typeof body.image === 'object' ? body.image : null;
          let imageRef = null;
          if (imgIn) {
            const dataUrl = String(imgIn.dataUrl ?? '');
            const mm = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUrl);
            if (!mm) { sendJson(res, 400, { ok: false, error: '图片数据格式不对' }); return; }
            const mediaType = mm[1].toLowerCase();
            if (!/^image\/(png|jpeg|webp|gif)$/.test(mediaType)) {
              sendJson(res, 400, { ok: false, error: '只支持 jpg / png / webp / gif 图片' });
              return;
            }
            const b64 = mm[2].replace(/\s+/g, '');
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
              sendJson(res, 400, { ok: false, error: '图片 base64 数据不合法' });
              return;
            }
            const data = Buffer.from(b64, 'base64');
            if (!data.length) { sendJson(res, 400, { ok: false, error: '图片是空的' }); return; }
            if (data.length > 8 * 1024 * 1024) { sendJson(res, 413, { ok: false, error: '图片太大了（上限 8MB）' }); return; }
            // 类型必须以真实字节为准：声明 png 却给 jpeg/SVG 字节 → 400，别把「标签错」的对象写进附件库
            const realType = sniffImageType(data);
            if (!realType) { sendJson(res, 400, { ok: false, error: '图片内容不是有效的 jpg / png / webp / gif' }); return; }
            if (realType !== mediaType) { sendJson(res, 400, { ok: false, error: '图片类型与内容不符' }); return; }
            try {
              imageRef = await sessions.saveImageAttachment({ data, mediaType, name: safeImageName(imgIn.name) });
            } catch (e) {
              sendJson(res, 500, { ok: false, error: '保存图片失败：' + String(e?.message ?? e) });
              return;
            }
          }
          if (!text && !imageRef) { sendJson(res, 400, { ok: false, error: '消息不能为空' }); return; }
          const clientId = typeof body.clientId === 'string' ? body.clientId : '';
          let result;
          try {
            result = await sessions.promptSession(id, text, imageRef ? [imageRef] : [], { clientId });
          } catch (err) {
            // 0.10.0 P1-2：不再自动删除附件对象（内容寻址对象可能正被另一条并发成功消息引用）。
            // 失败只记日志；孤儿对象留给将来离线清理。
            log.info(`发消息失败（不删附件 ${imageRef?.attachmentId || '无'}）：${String(err?.message ?? err)}`);
            throw err;
          }
          log.info(`手机发消息：设备=${device.id} 会话=${id} 字数=${text.length}${imageRef ? ` 图片=${imageRef.attachmentId}(${imageRef.bytes}B)` : ''}`);
          // 注意：重复 clientId 时 promptSession 返回 {accepted:true, duplicate:true}，这里照常 200（幂等）
          const publicImageRef = imageRef || null;
          sendJson(res, 200, { ok: true, result, ...(publicImageRef ? { image: publicImageRef } : {}) });
          return;
        }
        const mStop = /^\/api\/sessions\/([^/]+)\/stop$/.exec(pathname);
        if (mStop && req.method === 'POST') {
          if (!can(device, 'approve')) {
            sendJson(res, 403, { ok: false, error: 'permission_denied', need: 'approve' });
            return;
          }
          const id = decodeURIComponent(mStop[1]);
          const result = await sessions.cancelSession(id);
          sendJson(res, 200, { ok: true, result });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      } catch (err) {
        if (err && err.code === 'E2EE_BAD') {
          // 解密失败：用明文回控制错误（客户端此时可能没有正确口令，加密回它只会变成看不懂的密文）
          delete res._shoreE2eKey;
          delete res._shoreE2eAad;
          sendE2eeBad(res, { ok: false, error: err.message || '端到端解密失败' });
          return;
        }
        if (err && err.code === 'BODY_TOO_LARGE') {
          // 请求体太大：回 413 并让连接关闭（不 keep-alive 复用未读完的请求）
          res.setHeader('connection', 'close');
          sendJson(res, 413, { ok: false, error: err.message || '请求体太大' });
          return;
        }
        const msg = String(err?.message ?? err);
        log.error(`api.error ${pathname}: ${msg}`);
        sendJson(res, 500, { ok: false, error: msg });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  return async function handler(req, res) {
    try {
      await handle(req, res);
    } catch (err) {
      try {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
        else res.end();
      } catch { /* ignore */ }
    }
  };
}
