// 随身岸 —— 手机 H5 控制台（零依赖）
import { pruneEchoes, mergeMessageList, formatSize, joinRelPath, parentRelPath, toggleFavorite, isUnread, sortWithFavorites, markSeen, installTipText, parseSseChunk, classifySseFrame, isEncryptedResponse, classifyE2eResponse, decideApiResponse, estimateImagePayload } from './ui-logic.js?v=20261215-3000';
import { loadOutbox, saveOutbox, addOutboxItem, removeOutboxItem, newClientId } from './outbox.js?v=20261215-3000';
import { parseMarkdown, parseInline } from './markdown.js?v=20261215-3000';
const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
let toastTimer = null;

function toast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

// 0.10.0 P1-1：E2EE 模式下收到未加密响应 = 可能被中间人降级；提示限频防刷屏。
let e2eDowngradeToastAt = 0;
function notifyE2eDowngrade() {
  const now = Date.now();
  if (now - e2eDowngradeToastAt < 5000) return;
  e2eDowngradeToastAt = now;
  toast('⚠️ 响应未加密，可能被中间人降级；请检查网络或重新启用加密');
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// ── 本地状态（收藏 / 最后查看时间 / 安装引导已关闭）──
const FAVS_KEY = 'shore_favs';
const LAST_SEEN_KEY = 'shore_last_seen';
const INSTALL_TIP_KEY = 'shore_install_tip_dismissed';
function readJsonLocal(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch { return fallback; }
}
function readFavs() {
  const v = readJsonLocal(FAVS_KEY, []);
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
}
function saveFavs(list) {
  try { localStorage.setItem(FAVS_KEY, JSON.stringify(Array.isArray(list) ? list : [])); } catch { /* quota */ }
}
function readLastSeen() {
  const v = readJsonLocal(LAST_SEEN_KEY, {});
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function saveLastSeen(map) {
  try { localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(map && typeof map === 'object' ? map : {})); } catch { /* quota */ }
}

// ── Markdown 渲染（结构化 parser → DOM，全程 textContent，绝不 innerHTML）──
function appendInline(parent, text) {
  for (const span of parseInline(text)) {
    if (!span) continue;
    if (span.type === 'text') {
      const parts = String(span.text || '').split('\n');
      for (let k = 0; k < parts.length; k += 1) {
        if (k > 0) parent.append(document.createElement('br'));
        if (parts[k]) parent.append(document.createTextNode(parts[k]));
      }
    } else if (span.type === 'code') {
      parent.append(el('code', 'md-inline', span.text));
    } else if (span.type === 'strong') {
      parent.append(el('strong', null, span.text));
    } else if (span.type === 'link') {
      if (!/^https?:\/\//i.test(String(span.href || ''))) {
        parent.append(document.createTextNode(String(span.text || '')));
        continue;
      }
      const a = document.createElement('a');
      a.href = span.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = String(span.text || span.href);
      parent.append(a);
    }
  }
}
async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to legacy fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}
function renderRichText(container, text) {
  const blocks = parseMarkdown(text);
  for (const block of blocks) {
    if (block.type === 'code') {
      const wrap = el('div', 'md-code-wrap');
      if (block.lang) wrap.append(el('span', 'md-lang', block.lang));
      const pre = el('pre', 'md-code');
      const code = document.createElement('code');
      code.textContent = block.text;
      pre.append(code);
      const copyBtn = el('button', 'md-copy', '复制');
      copyBtn.type = 'button';
      copyBtn.setAttribute('aria-label', '复制代码');
      copyBtn.addEventListener('click', async () => {
        copyBtn.disabled = true;
        try {
          const ok = await copyToClipboard(block.text);
          if (ok) {
            copyBtn.textContent = '已复制';
            setTimeout(() => { try { copyBtn.textContent = '复制'; copyBtn.disabled = false; } catch { /* ignore */ } }, 1400);
          } else {
            toast('复制失败，请手动长按选择代码');
            copyBtn.disabled = false;
          }
        } catch (e) {
          toast('复制失败：' + (e?.message || e));
          copyBtn.disabled = false;
        }
      });
      wrap.append(pre, copyBtn);
      container.append(wrap);
    } else if (block.type === 'heading') {
      const tag = block.level === 1 ? 'h3' : (block.level === 2 ? 'h4' : 'h5');
      const h = el(tag, 'md-h');
      appendInline(h, block.text);
      container.append(h);
    } else if (block.type === 'list') {
      const list = el(block.ordered ? 'ol' : 'ul', 'md-list');
      for (const item of block.items) {
        const li = document.createElement('li');
        appendInline(li, item);
        list.append(li);
      }
      container.append(list);
    } else if (block.type === 'quote') {
      const q = el('blockquote', 'md-quote');
      appendInline(q, block.text);
      container.append(q);
    } else {
      const p = el('div', 'md-p');
      appendInline(p, block.text);
      container.append(p);
    }
  }
}

// ── 图片灯箱（点击缩略图全屏查看；点击背景/关闭按钮/Esc 关闭）──
let lightboxEl = null;
let lightboxEsc = null;
function closeLightbox() {
  if (lightboxEl) { try { lightboxEl.remove(); } catch { /* ignore */ } lightboxEl = null; }
  if (lightboxEsc) { try { document.removeEventListener('keydown', lightboxEsc, true); } catch { /* ignore */ } lightboxEsc = null; }
}
function openLightbox(src, alt) {
  closeLightbox();
  const box = el('div', 'lightbox');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const img = document.createElement('img');
  img.src = src;
  img.alt = alt || '图片';
  const closeBtn = el('button', 'lightbox-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭图片');
  closeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); closeLightbox(); });
  box.addEventListener('click', (ev) => { if (ev.target === box) closeLightbox(); });
  box.addEventListener('dblclick', (ev) => { if (ev.target === box) closeLightbox(); });
  lightboxEsc = (ev) => { if (ev.key === 'Escape') closeLightbox(); };
  document.addEventListener('keydown', lightboxEsc, true);
  box.append(img, closeBtn);
  document.body.append(box);
  lightboxEl = box;
}

// ── 端到端加密（v2，0.9.0）：口令存 localStorage；JSON / 附件 / SSE 用 AES-256-GCM 信封 ──
const E2E_STORAGE = 'shore_e2e_key';
let e2eCache = null; // { raw, key }
// 解密后的附件图片 blob URL 缓存：key=attachmentId，value=Promise<string>（防并发重复请求）
const attachmentObjectUrls = new Map();
const attachmentBlobUrls = new Set();
let attachmentToastShown = false;

function clearAttachmentCache() {
  for (const url of attachmentBlobUrls) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
  attachmentBlobUrls.clear();
  attachmentObjectUrls.clear();
}

function getE2eRaw() {
  try { return localStorage.getItem(E2E_STORAGE) || ''; } catch { return ''; }
}
function setE2eRaw(v) {
  try { if (v) localStorage.setItem(E2E_STORAGE, v); else localStorage.removeItem(E2E_STORAGE); } catch { /* ignore */ }
  e2eCache = null;
  clearAttachmentCache();
}
function b64uEncode(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64uDecode(str) {
  const s = String(str || '');
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
async function e2eCryptoKey() {
  const raw = getE2eRaw();
  if (!raw) return null;
  if (e2eCache && e2eCache.raw === raw) return e2eCache.key;
  if (!(globalThis.crypto && crypto.subtle)) throw new Error('这个浏览器不支持 WebCrypto（要用 HTTPS 打开）');
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(raw), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('shore-e2ee-v1'), info: enc.encode('ds-shore-e2ee-v1') },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  e2eCache = { raw, key };
  return key;
}
async function e2eEncrypt(text, aad) {
  const key = await e2eCryptoKey();
  if (!key) return null;
  const enc = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(String(text))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return 'v1:' + b64uEncode(out);
}
async function e2eDecryptBytes(envelope, aad) {
  const key = await e2eCryptoKey();
  if (!key) throw new Error('缺少端到端口令');
  const s = String(envelope || '');
  if (!/^v1:[A-Za-z0-9_-]+$/.test(s)) throw new Error('密文格式不对');
  const buf = b64uDecode(s.slice(3));
  if (buf.length < 12 + 16) throw new Error('密文太短');
  const iv = buf.slice(0, 12);
  const ct = buf.slice(12);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) }, key, ct);
  return new Uint8Array(pt);
}
async function e2eDecrypt(envelope, aad) {
  const bytes = await e2eDecryptBytes(envelope, aad);
  return new TextDecoder().decode(bytes);
}

function sniffImageMime(bytes) {
  const b = bytes || [];
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

// E2EE 下取附件：fetch（带 x-shore-e2e）→ 解密 v1 信封 → Blob → objectURL。
// 非 E2EE 直接返回原 URL（旧行为）。attachmentObjectUrls 缓存 Promise 防并发重复请求。
async function fetchAttachment(src, mediaType) {
  if (!getE2eRaw()) return src;
  const pathOnly = String(src || '').split('?')[0];
  const m = /^\/api\/attachments\/(.+)$/.exec(pathOnly);
  let attachmentId = pathOnly;
  if (m) { try { attachmentId = decodeURIComponent(m[1]); } catch { attachmentId = m[1]; } }
  const cached = attachmentObjectUrls.get(attachmentId);
  if (cached) return cached;
  const promise = (async () => {
    let res;
    try {
      res = await fetch(src, { headers: { 'x-shore-e2e': '1' }, credentials: 'same-origin' });
    } catch (err) {
      throw new Error('图片请求失败：' + (err && err.message ? err.message : err));
    }
    if (res.status === 401) {
      app.replaceChildren(el('div', 'empty', '登录已失效，请用电脑端生成的新配对链接重新打开。'));
      const err = new Error('unauthorized');
      err.status = 401;
      throw err;
    }
    if (res.status === 426) {
      try { openE2eSheet(); } catch { /* ignore */ }
      const err = new Error('需要端到端口令，请在 🔐 面板输入');
      err.status = 426;
      throw err;
    }
    // 0.10.0 P1-1：E2EE 模式下附件响应必须带 x-shore-e2e: 1，否则按降级失败处理
    if (!isEncryptedResponse(res.headers)) {
      notifyE2eDowngrade();
      const err = new Error('响应未加密，可能被中间人降级；请检查网络或重新启用加密');
      err.code = 'e2e_downgrade';
      err.status = res.status;
      throw err;
    }
    if (res.status === 401) {
      app.replaceChildren(el('div', 'empty', '登录已失效，请用电脑端生成的新配对链接重新打开。'));
      const err = new Error('unauthorized');
      err.status = 401;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`图片加载失败（HTTP ${res.status}）`);
      err.status = res.status;
      throw err;
    }
    const text = (await res.text()).trim();
    if (!/^v1:[A-Za-z0-9_-]+$/.test(text)) {
      notifyE2eDowngrade();
      const err = new Error('响应不是加密信封，可能被中间人降级；请检查网络或重新启用加密');
      err.code = 'e2e_downgrade';
      err.status = res.status;
      throw err;
    }
    const pathname = new URL(src, location.href).pathname;
    let bytes;
    try {
      bytes = await e2eDecryptBytes(text, 'GET ' + pathname);
    } catch (err) {
      if (err && err.message === '缺少端到端口令') throw err;
      throw new Error('图片解密失败：口令可能不对');
    }
    const wantType = typeof mediaType === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(mediaType) ? mediaType : '';
    const mt = wantType || sniffImageMime(bytes) || 'image/jpeg';
    const blob = new Blob([bytes], { type: mt });
    const url = URL.createObjectURL(blob);
    attachmentBlobUrls.add(url);
    return url;
  })().catch((err) => {
    attachmentObjectUrls.delete(attachmentId);
    throw err;
  });
  attachmentObjectUrls.set(attachmentId, promise);
  return promise;
}
async function e2eHmacProof(raw, purpose) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', baseKey, enc.encode(purpose));
  return b64uEncode(new Uint8Array(sig));
}
async function e2eProof(raw) {
  return e2eHmacProof(raw, 'shore-e2ee-activate-v1');
}
// 0.10.0 P0-1：关闭加密的 proof（服务端用同一 key 校验 HMAC(key,'shore-e2ee-disable-v1')）
async function e2eDisableProof(raw) {
  return e2eHmacProof(raw, 'shore-e2ee-disable-v1');
}

async function api(path, options) {
  const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const opts = { ...(options || {}) };
  delete opts.timeoutMs;
  const callerHeaders = opts.headers || {};
  delete opts.headers;
  const method = String(opts.method || 'GET').toUpperCase();
  const pathname = String(path || '').split('?')[0];
  const aad = `${method} ${pathname}`;
  // /api/version 是文档写明的公开明文边界（服务器路由在鉴权/E2EE 之前），不参与加密/降级检测
  const e2eOn = Boolean(getE2eRaw()) && pathname !== '/api/version';
  const headers = { 'content-type': 'application/json', ...callerHeaders };
  let bodyOut = opts.body;
  if (e2eOn) {
    try {
      headers['x-shore-e2e'] = '1';
      if (typeof opts.body === 'string' && opts.body.length) {
        const enc = await e2eEncrypt(opts.body, aad);
        bodyOut = JSON.stringify({ e2e: enc });
      }
    } catch (err) {
      throw new Error('端到端加密失败：' + (err && err.message ? err.message : err));
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      headers,
      ...opts,
      body: bodyOut,
      signal: ctrl.signal,
    });
  } catch (err) {
    const e = new Error(err?.name === 'AbortError' ? '请求超时' : (err?.message || '网络错误'));
    e.retryable = true; // 网络层失败（断网/超时）：可进离线补发队列
    throw e;
  } finally {
    clearTimeout(timer);
  }
  // 0.10.1 P1-F：E2EE 模式下按 (状态码 + 加密头 + 409 body error) 分类，顺序不能乱：
  //   - 401 是明文登录失效控制响应：先按状态处理，不读/不用 body，不弹降级 toast；
  //   - 409 明文控制响应：安全读 JSON，仅 error==='e2ee_not_active' 才清本地 key 切回明文，
  //     其它 409 按降级失败，绝不把明文当业务数据；
  //   - 426 → e2ee_required；其它缺头 → 降级失败（toast 限频 + 抛错，不解析明文）；
  //   - 有 x-shore-e2e: 1 头 → decrypt，仍要求 { e2e: 'v1:...' } 信封。
  const hasE2eHeader = isEncryptedResponse(res.headers);
  const action = classifyE2eResponse({ e2eOn, status: res.status, hasE2eHeader });
  if (action === 'e2ee_required') {
    try { if (typeof openE2eSheet === 'function') openE2eSheet(); } catch { /* ignore */ }
    const err = new Error('需要端到端口令，请在 🔐 面板输入');
    err.code = 'e2ee_required';
    err.status = 426;
    throw err;
  }
  // 401 明文控制响应：在降级判定之前处理，绝不读取/使用 body（含带头的异常 401）
  if (res.status === 401) {
    app.replaceChildren(el('div', 'empty', '登录已失效，请用电脑端生成的新配对链接重新打开。'));
    throw new Error('unauthorized');
  }
  if (action === 'downgrade') {
    notifyE2eDowngrade();
    const err = new Error('响应未加密，可能被中间人降级；请检查网络或重新启用加密');
    err.code = 'e2e_downgrade';
    err.status = res.status;
    throw err;
  }
  let body = null;
  if (action === 'conflict_plain') {
    // 409 明文控制响应：安全读 body 只识别 e2ee_not_active，其余一律按降级失败
    let text409 = '';
    try { text409 = await res.text(); } catch { text409 = ''; }
    let bodyError;
    try {
      const j = text409 ? JSON.parse(text409) : null;
      bodyError = j && typeof j === 'object' ? j.error : undefined;
    } catch { bodyError = undefined; }
    const decision = decideApiResponse({ e2eOn: true, status: res.status, hasE2eHeader, bodyError });
    if (decision !== 'e2ee_not_active') {
      notifyE2eDowngrade();
      const err = new Error('响应未加密，可能被中间人降级；请检查网络或重新启用加密');
      err.code = 'e2e_downgrade';
      err.status = res.status;
      throw err;
    }
    try { body = text409 ? JSON.parse(text409) : null; } catch { body = null; }
  } else {
    try {
      const text = await res.text();
      if (e2eOn) {
        // action === 'decrypt'（带加密头）：body 必须是 { e2e: 'v1:...' }
        let outer = null;
        try { outer = text ? JSON.parse(text) : null; } catch { outer = null; }
        if (!outer || typeof outer.e2e !== 'string' || !/^v1:[A-Za-z0-9_-]+$/.test(outer.e2e)) {
          notifyE2eDowngrade();
          const err = new Error('响应不是加密信封，可能被中间人降级；请检查网络或重新启用加密');
          err.code = 'e2e_downgrade';
          err.status = res.status;
          throw err;
        }
        body = JSON.parse(await e2eDecrypt(outer.e2e, aad));
      } else {
        if (text) {
          const outer = JSON.parse(text);
          if (hasE2eHeader && outer && typeof outer.e2e === 'string') {
            body = JSON.parse(await e2eDecrypt(outer.e2e, aad));
          } else {
            body = outer;
          }
        }
      }
    } catch (err) {
      if (err && err.code === 'e2e_downgrade') throw err;
      // 响应解不开：不用旧的错误 JSON 去猜；明确告诉用户口令可能不对
      if (e2eOn) throw new Error('端到端解密失败：口令可能不对');
      body = null;
    }
  }
  if (body && body.error === 'e2ee_required') {
    try { if (typeof openE2eSheet === 'function') openE2eSheet(); } catch { /* ignore */ }
    throw new Error('需要端到端口令，请在 🔐 面板输入');
  }
  if (body && body.error === 'e2ee_not_active') {
    // 服务端已关闭 E2EE：清本地 key、revoke 附件缓存（setE2eRaw 内会清）、提示并切回明文
    setE2eRaw('');
    toast('服务端已关闭端到端加密，已切回明文');
  }
  if (!res.ok || body?.ok === false) {
    const e = new Error(body?.message || body?.error || `HTTP ${res.status}`);
    e.status = res.status;
    e.code = body?.error || undefined;
    e.retryable = res.status >= 500 || res.status === 429 || res.status === 408;
    throw e;
  }
  return body;
}

let timer = null;
let outboxTimer = null;
let activeOutboxFlush = null;
let sse = null;
let sseAbort = null;
let sseRetryTimer = null;
let sseSeq = 0;
let e2eSseWarned = false;
let sessionLoadToken = 0;
let searchTimer = null;

function stopTimer() {
  if (timer) { clearInterval(timer); clearTimeout(timer); timer = null; }
  if (outboxTimer) { clearInterval(outboxTimer); outboxTimer = null; }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  activeOutboxFlush = null;
}

// 网络恢复时，若当前在聊天页就立刻补发
window.addEventListener('online', () => { try { activeOutboxFlush?.(); } catch { /* ignore */ } });

function stopSse() {
  sseSeq += 1;
  if (sse) { try { sse.close(); } catch { /* ignore */ } sse = null; }
  if (sseAbort) { try { sseAbort.abort(); } catch { /* ignore */ } sseAbort = null; }
  if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
}

function openSession(id) {
  const next = '#/s/' + encodeURIComponent(id);
  if (location.hash === next) route();
  else location.hash = next;
}

function relTime(ts) {
  if (!ts) return '';
  const ms = Number(ts);
  if (!Number.isFinite(ms)) return '';
  const diff = Date.now() - ms;
  if (diff < 0) return '';
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return Math.floor(diff / 60_000) + ' 分钟前';
  if (diff < 86400_000) return Math.floor(diff / 3600_000) + ' 小时前';
  if (diff < 7 * 86400_000) return Math.floor(diff / 86400_000) + ' 天前';
  try { return new Date(ms).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }); } catch { return ''; }
}

// 手机上「有新版本就提示刷新」：服务器 /api/version 的 asset 跟着 app.js mtime 变
let bootAsset = null;
let updateBtn = null;
async function checkVersion() {
  try {
    const r = await api('/api/version');
    const asset = String(r?.asset || '');
    if (!asset) return;
    if (!bootAsset) { bootAsset = asset; return; }
    if (asset !== bootAsset && !updateBtn) {
      updateBtn = el('button', 'update-banner', '↻ 有新版本，点此刷新');
      updateBtn.type = 'button';
      updateBtn.addEventListener('click', () => location.reload());
      document.body.append(updateBtn);
    }
  } catch { /* 网络不稳时不打扰 */ }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (String(base64String).length % 4)) % 4);
  const base64 = (String(base64String) + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

function isStandalone() {
  try {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  } catch { return false; }
}

// 端到端加密面板（列表页 🔐）：粘贴电脑端生成的口令 → 只发 HMAC 证明给服务端 → 本地保存口令并刷新
async function openE2eSheet() {
  if (document.querySelector('.sheet-mask.e2e')) return;
  const mask = el('div', 'sheet-mask e2e');
  const sheet = el('div', 'sheet');
  const head = el('div', 'sheet-head');
  head.append(el('div', 'sheet-title', '端到端加密（实验）'));
  const close = el('button', 'iconbtn', '关闭');
  close.type = 'button';
  close.addEventListener('click', () => mask.remove());
  head.append(close);
  const hasKey = Boolean(getE2eRaw());
  const boundary = '注意：E2EE v2 加密 /api 的 JSON 请求/响应、附件图片和 SSE change 信号；SSE 心跳 ping 明文（不含敏感内容），静态壳/配对页与 /api/version 明文，Web Push 正文按 RFC8291 加密到浏览器订阅密钥（不走 E2EE 信封，见 docs/E2EE.md）。';
  const info = el('div', 'sheet-info', hasKey
    ? `本机已保存口令：/api JSON、图片附件与 SSE 信号会加密。${boundary}`
    : `在电脑端生成 E2EE 口令（shore e2ee），把返回的口令抄/贴进来（只显示一次）。口令本身不会发给服务器，只发一个 HMAC 证明。${boundary}`);
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'sheet-select';
  input.placeholder = '粘贴 32 字节口令（base64url）';
  input.autocapitalize = 'off';
  input.autocorrect = 'off';
  input.spellcheck = false;
  input.value = getE2eRaw() || '';
  const btnRow = el('div', 'sheet-row');
  const enableBtn = el('button', 'sheet-btn', '启用加密');
  enableBtn.type = 'button';
  const disableBtn = el('button', 'sheet-btn secondary', '关闭加密');
  disableBtn.type = 'button';
  disableBtn.hidden = !hasKey;
  btnRow.append(enableBtn, disableBtn);
  sheet.append(head, info, input, btnRow);
  mask.append(sheet);
  mask.addEventListener('click', (ev) => { if (ev.target === mask) mask.remove(); });
  document.body.append(mask);
  enableBtn.addEventListener('click', async () => {
    const raw = input.value.trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(raw)) { toast('口令格式不对（32–128 位 base64url）'); return; }
    enableBtn.disabled = true;
    try {
      const proof = await e2eProof(raw);
      // 激活请求明文：先摘掉本地旧口令，避免 api() 自动加密；服务端 e2eeProvision 会把 e2e 置 false
      setE2eRaw('');
      await api('/api/e2ee/activate', { method: 'POST', body: JSON.stringify({ proof }) });
      setE2eRaw(raw);
      toast('端到端加密已启用，正在刷新…');
      setTimeout(() => location.reload(), 600);
    } catch (e) {
      toast('启用失败：' + (e && e.message ? e.message : e));
      enableBtn.disabled = false;
    }
  });
  disableBtn.addEventListener('click', async () => {
    disableBtn.disabled = true;
    try {
      const raw = getE2eRaw();
      if (!raw) { toast('本机没有保存口令，无法关闭加密'); disableBtn.disabled = false; return; }
      // 0.10.0 P0-1：关闭加密也必须带口令证明（HMAC），不能只凭 cookie
      const proof = await e2eDisableProof(raw);
      await api('/api/e2ee/disable', { method: 'POST', body: JSON.stringify({ proof }) });
      setE2eRaw('');
      toast('端到端加密已关闭，正在刷新…');
      setTimeout(() => location.reload(), 600);
    } catch (e) {
      toast('关闭失败：' + (e && e.message ? e.message : e));
      disableBtn.disabled = false;
    }
  });
}

async function refreshNotifyButton(btn) {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) { btn.textContent = '🔕'; return; }
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    btn.textContent = sub ? '🔔' : '🔕';
  } catch { /* ignore */ }
}

// 点一下开/关系统通知（Web Push）：注册 sw.js → 要权限 → 订阅 → 上报 /api/push/subscribe
async function togglePush(btn) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast('这个浏览器不支持系统通知（iPhone 请先「添加到主屏幕」再从主屏幕打开）');
    return;
  }
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  if (isIOS && !isStandalone()) {
    toast('iPhone 要先「添加到主屏幕」，再从主屏幕图标打开这里，才能开通知');
    return;
  }
  btn.disabled = true;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    let sub = null;
    try { sub = await reg.pushManager.getSubscription(); } catch { sub = null; }
    if (sub) {
      const endpoint = sub.endpoint;
      try { await sub.unsubscribe(); } catch { /* ignore */ }
      try { await api('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) }); } catch { /* ignore */ }
      btn.textContent = '🔕';
      toast('已关闭系统通知');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('没有拿到通知权限（' + perm + '）'); return; }
    const keyRes = await api('/api/push/key');
    if (!keyRes || !keyRes.publicKey) { toast('服务端还没准备好 Web Push'); return; }
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey) });
    await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
    btn.textContent = '🔔';
    toast('系统通知已开启（手机页面没开着时，助手回复/待确认会推送）');
  } catch (e) {
    toast('通知开关失败：' + (e && e.message ? e.message : e));
  } finally {
    btn.disabled = false;
  }
}

// ───────────────────────── 会话列表 ─────────────────────────

function mountList() {
  stopTimer();
  stopSse();
  sessionLoadToken += 1;
  document.title = '随身岸';
  const page = el('div', 'page');
  const head = el('div', 'page-head');
  const dot = el('span', 'dot');
  const main = el('div', 'head-main');
  const h1 = el('h1', null, '随身岸');
  const sub = el('div', 'sub', '选择要接入的会话');
  main.append(h1, sub);
  const logoutBtn = el('button', 'iconbtn', '退出');
  logoutBtn.addEventListener('click', async () => {
    if (!window.confirm('退出这台设备的登录？退出后要用新的配对链接重新进。')) return;
    logoutBtn.disabled = true;
    try {
      await api('/api/logout', { method: 'POST', body: '{}' });
      stopTimer();
      stopSse();
      app.replaceChildren(el('div', 'empty', '已退出。要再用，让电脑端生成一条新的配对链接。'));
    } catch (e) {
      toast('退出失败：' + e.message);
      logoutBtn.disabled = false;
    }
  });
  const notifyBtn = el('button', 'iconbtn', '🔕');
  notifyBtn.type = 'button';
  notifyBtn.title = '开启 / 关闭系统通知（Web Push）';
  notifyBtn.addEventListener('click', () => togglePush(notifyBtn));
  refreshNotifyButton(notifyBtn);
  const e2eBtn = el('button', 'iconbtn', '🔐');
  e2eBtn.type = 'button';
  e2eBtn.title = '端到端加密（实验）';
  e2eBtn.addEventListener('click', () => openE2eSheet());
  head.append(dot, main, e2eBtn, notifyBtn, logoutBtn);
  const body = el('div', 'list-scroll');
  page.append(head, body);
  app.replaceChildren(page);

  const newBar = el('div', 'newbar');
  const newBtn = el('button', null, '＋ 新会话');
  newBtn.addEventListener('click', async () => {
    newBtn.disabled = true;
    try {
      const r = await api('/api/sessions/new', { method: 'POST', body: '{}' });
      if (r.sessionId) openSession(r.sessionId);
      else toast('没有拿到会话 id');
    } catch (e) {
      toast('新建失败：' + e.message);
    } finally {
      newBtn.disabled = false;
    }
  });
  const filesBtn = el('button', null, '📁 文件');
  filesBtn.type = 'button';
  filesBtn.addEventListener('click', () => { location.hash = '#/files'; });
  newBar.append(newBtn, filesBtn);
  body.append(newBar);

  // 安装引导（可关闭；standalone 不显示）
  if (!readJsonLocal(INSTALL_TIP_KEY, false)) {
    const tipText = installTipText({ standalone: isStandalone(), userAgent: navigator.userAgent || '' });
    if (tipText) {
      const tip = el('div', 'install-tip');
      tip.append(el('span', 'install-tip-text', tipText));
      const tipClose = el('button', 'iconbtn', '知道了');
      tipClose.type = 'button';
      tipClose.addEventListener('click', () => {
        try { localStorage.setItem(INSTALL_TIP_KEY, '1'); } catch { /* quota */ }
        tip.remove();
      });
      tip.append(tipClose);
      body.append(tip);
    }
  }

  // 搜索框（newBar 下）：debounce 300ms，独立结果区，不覆盖正常列表
  const searchBar = el('div', 'searchbar');
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'search-input';
  searchInput.placeholder = '搜索会话内容…';
  searchInput.autocapitalize = 'off';
  searchInput.autocorrect = 'off';
  searchInput.spellcheck = false;
  searchInput.setAttribute('aria-label', '搜索会话内容');
  searchBar.append(searchInput);
  body.append(searchBar);
  const searchWrap = el('div', 'search-results');
  searchWrap.hidden = true;
  body.append(searchWrap);

  const conn = el('div', 'connnote');
  conn.hidden = true;
  body.append(conn);
  const listWrap = el('div');
  body.append(listWrap);
  let loading = false;
  let lastSessions = [];
  let favs = readFavs();
  let searchSeq = 0;

  async function runSearch(q) {
    const seq = ++searchSeq;
    searchWrap.hidden = false;
    searchWrap.replaceChildren(el('div', 'search-note', '搜索中…'));
    try {
      const r = await api('/api/sessions/search?q=' + encodeURIComponent(q));
      if (seq !== searchSeq) return; // 防竞态：只采用最后一次请求
      const items = Array.isArray(r.items) ? r.items : [];
      searchWrap.replaceChildren();
      if (!items.length) {
        searchWrap.append(el('div', 'search-note', '没有找到相关内容'));
        return;
      }
      for (const it of items) {
        const btn = el('button', 'search-item');
        btn.type = 'button';
        const known = lastSessions.find((s) => s.id === it.sessionId);
        btn.append(el('div', 'search-item-title', known && known.title ? known.title : it.sessionId));
        btn.append(el('div', 'search-item-id', it.sessionId));
        if (it.snippet) btn.append(el('div', 'search-item-snippet', it.snippet));
        btn.addEventListener('click', () => openSession(it.sessionId));
        searchWrap.append(btn);
      }
      if (r.hasMore) searchWrap.append(el('div', 'search-note', '结果较多，只显示前一部分'));
    } catch (e) {
      if (seq !== searchSeq) return;
      searchWrap.replaceChildren(el('div', 'search-note err', '搜索失败：' + e.message));
    }
  }
  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim();
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    if (!q) {
      searchSeq += 1; // 作废在途请求
      searchWrap.hidden = true;
      searchWrap.replaceChildren();
      return;
    }
    searchTimer = setTimeout(() => { searchTimer = null; runSearch(q); }, 300);
  });

  async function refresh() {
    if (loading || document.hidden) return;
    loading = true;
    try {
      const r = await api('/api/sessions');
      dot.classList.remove('off');
      conn.hidden = true;
      lastSessions = r.sessions || [];
      renderList(listWrap, lastSessions);
    } catch (e) {
      dot.classList.add('off');
      if (e.message !== 'unauthorized') {
        conn.hidden = false;
        conn.textContent = '网络不稳，正自动重连…（' + e.message + '）';
        if (!listWrap.childElementCount) listWrap.append(el('div', 'empty', '连接不上 DSH：' + e.message));
      }
    } finally {
      loading = false;
    }
  }

  function renderList(wrap, sessions) {
    wrap.replaceChildren();
    if (!sessions.length) {
      wrap.append(el('div', 'empty', '还没有会话。点上面新建一个吧。'));
      return;
    }
    const lastSeen = readLastSeen();
    const sorted = sortWithFavorites(sessions, favs);
    for (const s of sorted) {
      const isFav = favs.includes(s.id);
      const unread = isUnread(s, lastSeen, '');
      const card = el('div', 'card' + (unread ? ' unread' : ''));
      const mainBtn = el('button', 'card-main');
      mainBtn.type = 'button';
      const row1 = el('div', 'row1');
      if (unread) row1.append(el('span', 'unread-dot'));
      const ttl = el('span', 'ttl', s.title || s.id);
      const badge = el('span', 'badge' + (s.running ? ' run' : ''), s.running ? '运行中' : '空闲');
      row1.append(ttl, badge);
      const row2 = el('div', 'row2');
      row2.append(el('span', 'ws', s.workspace || '（工作区未知）'));
      row2.append(el('span', 'id', s.id));
      const when = relTime(s.updatedAt);
      if (when) row2.append(el('span', 'when', when));
      mainBtn.append(row1, row2);
      mainBtn.addEventListener('click', () => openSession(s.id));
      const favBtn = el('button', 'favbtn' + (isFav ? ' on' : ''), isFav ? '★' : '☆');
      favBtn.type = 'button';
      favBtn.title = isFav ? '取消收藏' : '收藏';
      favBtn.setAttribute('aria-label', isFav ? '取消收藏' : '收藏');
      favBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        favs = toggleFavorite(favs, s.id);
        saveFavs(favs);
        renderList(wrap, sessions);
      });
      card.append(mainBtn, favBtn);
      wrap.append(card);
    }
  }

  refresh();
  timer = setInterval(refresh, 8000);
}

// ───────────────────────── 会话详情 ─────────────────────────

function mountChat(id) {
  stopTimer();
  stopSse();
  const token = ++sessionLoadToken;
  document.title = '会话 · 随身岸';
  const page = el('div', 'page');

  const head = el('div', 'page-head');
  const back = el('button', 'iconbtn', '‹ 返回');
  back.addEventListener('click', () => { location.hash = '#/'; });
  const titleEl = el('div', 'head-main');
  const h1 = el('h1', null, '…');
  const sub = el('div', 'sub', '');
  titleEl.append(h1, sub);
  let currentTitle = '';
  h1.classList.add('renameable');
  h1.title = '点按重命名';
  h1.addEventListener('click', async () => {
    const next = window.prompt('重命名会话', currentTitle || '');
    if (next === null) return;
    const title = next.trim();
    if (!title) { toast('标题不能为空'); return; }
    if (title.length > 80) { toast('标题太长（上限 80 字）'); return; }
    try {
      const r = await api('/api/sessions/' + encodeURIComponent(id) + '/rename', {
        method: 'POST',
        body: JSON.stringify({ title }),
      });
      currentTitle = r.title || title;
      h1.textContent = currentTitle;
      toast('已重命名');
      refresh();
    } catch (e) {
      toast('重命名失败：' + e.message);
    }
  });
  const stopBtn = el('button', 'iconbtn warn', '停止');
  stopBtn.addEventListener('click', async () => {
    stopBtn.disabled = true;
    try {
      await api('/api/sessions/' + encodeURIComponent(id) + '/stop', { method: 'POST', body: '{}' });
      toast('已请求停止');
      refresh();
    } catch (e) {
      toast('停止失败：' + e.message);
    } finally {
      stopBtn.disabled = false;
    }
  });
  const cacheBtn = el('button', 'iconbtn', '清缓存');
  cacheBtn.title = '清空本页的消息缓存（消息/图片/scroll），只重新加载最近一屏';
  cacheBtn.addEventListener('click', () => clearLocalCache());
  const gearBtn = el('button', 'iconbtn', '⚙');
  gearBtn.type = 'button';
  gearBtn.title = '模型 / 预设';
  gearBtn.addEventListener('click', () => openControls());
  head.append(back, titleEl, gearBtn, cacheBtn, stopBtn);

  const body = el('div', 'chat-body');
  const pendingWrap = el('div', 'pending-wrap');
  const outboxWrap = el('div', 'queue-wrap outbox-wrap');
  const queueWrap = el('div', 'queue-wrap');
  const composer = el('div', 'composer');
  const input = document.createElement('textarea');
  input.placeholder = '对助手说点什么…';
  input.rows = 1;
  input.setAttribute('enterkeyhint', 'send');
  const sendBtn = el('button', null, '发送');
  // 发图：选择 → 本地预览 → 随消息一起发（jpg/png/webp/gif，≤8MB）
  const imgBtn = el('button', 'imgbtn', '📷');
  imgBtn.type = 'button';
  imgBtn.title = '发图片（jpg/png/webp/gif，≤8MB）';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.style.display = 'none';
  let selectedImage = null;
  const previewWrap = el('div', 'img-prev');
  previewWrap.hidden = true;
  const prevImg = document.createElement('img');
  prevImg.alt = '待发送图片';
  const prevTxt = el('span', 'img-prev-txt', '');
  const prevClear = el('button', 'iconbtn', '移除');
  prevClear.type = 'button';
  previewWrap.append(prevImg, prevTxt, prevClear);
  function clearImage() {
    selectedImage = null;
    try { fileInput.value = ''; } catch { /* ignore */ }
    prevImg.removeAttribute('src');
    previewWrap.hidden = true;
  }
  prevClear.addEventListener('click', clearImage);
  imgBtn.addEventListener('click', () => fileInput.click());
  // 上传前先在手机上压一下图：最长边 1600、JPEG 0.82 —— 几 MB 的照片压到几百 KB，
  // 慢网（校园网经 Funnel）也传得动，不再卡超时。
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('读取图片失败'));
      fr.onload = () => {
        const raw = String(fr.result || '');
        const fallback = () => resolve({ dataUrl: raw, name: file.name || 'photo', size: file.size });
        const img = new Image();
        img.onerror = fallback;
        img.onload = () => {
          try {
            const maxSide = 1600;
            const w0 = img.naturalWidth || img.width;
            const h0 = img.naturalHeight || img.height;
            if (!w0 || !h0) { fallback(); return; }
            const scale = Math.min(1, maxSide / Math.max(w0, h0));
            const w = Math.max(1, Math.round(w0 * scale));
            const h = Math.max(1, Math.round(h0 * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const g = canvas.getContext('2d');
            if (!g) { fallback(); return; }
            g.fillStyle = '#ffffff';
            g.fillRect(0, 0, w, h);
            g.drawImage(img, 0, 0, w, h);
            const out = canvas.toDataURL('image/jpeg', 0.82);
            if (out && out.length > 100 && out.length < raw.length) {
              // 0.11.1 P3-3：用真实 base64 解码字节数（不含 data: 前缀），避免展示/预检偏大 ~17B
              const b64 = out.slice(out.indexOf(',') + 1);
              const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
              const outBytes = Math.floor((b64.length * 3) / 4) - pad;
              resolve({ dataUrl: out, name: (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg', size: outBytes });
            } else fallback();
          } catch { fallback(); }
        };
        img.src = raw;
      };
      fr.readAsDataURL(file);
    });
  }
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    if (!/^image\//.test(f.type)) {
      toast('只能选图片文件');
      fileInput.value = '';
      return;
    }
    if (f.size > 20 * 1024 * 1024) {
      toast('图片太大了（原图上限 20MB）');
      fileInput.value = '';
      return;
    }
    compressImage(f).then((res) => {
      const mt = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(res.dataUrl || '');
      if (!mt || !/^image\/(png|jpeg|webp|gif)$/i.test(mt[1])) {
        toast('只支持 jpg / png / webp / gif（HEIC 请先转成 JPG）');
        fileInput.value = '';
        return;
      }
      // 0.11.0 P2：压缩后按真实 base64 估算原始字节提前拒绝（>8MB 原始 / ≈11MB base64），不撞 16MB 请求体上限
      const sizeCheck = estimateImagePayload(res.dataUrl, res.size);
      if (!sizeCheck.ok) {
        toast(sizeCheck.reason === 'too_large' ? '图片太大了（压缩后仍超过 8MB）' : '图片数据格式不对');
        fileInput.value = '';
        return;
      }
      selectedImage = res;
      prevImg.src = res.dataUrl;
      prevTxt.textContent = (res.name || 'photo') + ' · ' + Math.max(1, Math.round(res.size / 1024)) + 'KB';
      previewWrap.hidden = false;
    }).catch((e) => { toast('读取图片失败：' + (e?.message || e)); fileInput.value = ''; });
  });
  composer.append(imgBtn, input, sendBtn);
  composer.append(fileInput);

  // 「回到最新」浮动按钮：往上翻历史时出现，点一下回到底部（新消息来了也能快速回底）
  const toBottomBtn = el('button', 'to-bottom', '↓');
  toBottomBtn.type = 'button';
  toBottomBtn.title = '回到最新';
  toBottomBtn.hidden = true;
  toBottomBtn.addEventListener('click', () => {
    userScrolledUp = false;
    forceBottom = true;
    body.scrollTop = body.scrollHeight;
    toBottomBtn.hidden = true;
  });

  page.append(head, pendingWrap, outboxWrap, queueWrap, body, previewWrap, composer, toBottomBtn);
  app.replaceChildren(page);

  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = Math.min(130, input.scrollHeight) + 'px';
  }
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      send();
    }
  });

  let sending = false;
  async function postSend(item) {
    await api('/api/sessions/' + encodeURIComponent(id) + '/send', {
      method: 'POST',
      timeoutMs: 120000,
      body: JSON.stringify({
        text: item.text || '',
        clientId: item.id,
        ...(item.imageSrc ? { image: { dataUrl: item.imageSrc, name: item.imageName || 'photo' } } : {}),
      }),
    });
  }
  async function send() {
    const text = input.value.trim();
    const image = selectedImage;
    if ((!text && !image) || sending) return;
    sending = true;
    sendBtn.disabled = true;
    // 乐观回显：立刻把「自己说的话/图片」画出来，不等服务器刷新（之前要等 4 秒）
    const echoText = text + (image ? (text ? '\n[图片]' : '[图片]') : '');
    const echo = { text: echoText, ...(image ? { imageSrc: image.dataUrl } : {}) };
    pendingEcho.push(echo);
    forceBottom = true;
    renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
    input.value = '';
    autoGrow();
    const item = {
      id: newClientId(),
      text,
      ...(image ? { imageSrc: image.dataUrl, imageName: image.name } : {}),
      echoText,
      createdAt: Date.now(),
    };
    try {
      await postSend(item);
      clearImage();
      setTimeout(refresh, 250);
    } catch (e) {
      if (e && e.retryable) {
        // 断网/超时/服务端 5xx：保留回显，进待补发队列（重试用同一个 clientId，服务端幂等）
        outbox = addOutboxItem(outbox, item);
        persistOutbox();
        renderOutbox();
        clearImage();
        toast('网络不稳，已排队自动补发（' + outbox.length + ' 条待补发）');
      } else {
        pendingEcho = pendingEcho.filter((x) => x !== echo);
        input.value = text;
        autoGrow();
        renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
        toast('发送失败：' + e.message);
      }
    } finally {
      sending = false;
      sendBtn.disabled = false;
    }
  }
  sendBtn.addEventListener('click', send);

  // ── 消息状态（性能优先）：首屏只拿最近一屏；更早的消息等用户上滑时再拉 ──
  const msgMap = new Map();      // seq -> 消息
  let oldestSeq = null;
  let hasMore = false;
  let olderLoaded = false;
  let loadingOlder = false;
  let outbox = loadOutbox(window.localStorage, id);   // 离线待补发队列（按会话）
  let pendingEcho = outbox.map((x) => ({
    text: x.echoText || (String(x.text || '') + (x.imageSrc ? (x.text ? '\n[图片]' : '[图片]') : '')),
    ...(x.imageSrc ? { imageSrc: x.imageSrc } : {}),
  }));
  let flushing = false;
  let subBase = '';              // 会话副标题（缓存信息拼在后面）
  let liveState = null;          // 轻量实时进度（s.live）

  function persistOutbox() {
    try { saveOutbox(window.localStorage, id, outbox); } catch { /* ignore */ }
  }
  function renderOutbox() {
    outboxWrap.replaceChildren();
    if (!outbox.length) return;
    outboxWrap.append(el('div', 'qtitle', '⏳ 待补发 ×' + outbox.length + (navigator.onLine === false ? '（离线中，连上自动发）' : '')));
    for (const item of outbox) {
      const row = el('div', 'qitem');
      const label = ((String(item.text || '') + (item.imageSrc ? ' [图片]' : '')).trim()) || '（图片）';
      row.append(el('div', 'qtext', label));
      const btns = el('div', 'qbtns');
      const retry = el('button', null, '重试');
      const drop = el('button', 'danger', '删掉');
      retry.addEventListener('click', () => { retry.disabled = true; flushOutbox().finally(() => { try { retry.disabled = false; } catch { /* ignore */ } }); });
      drop.addEventListener('click', () => {
        outbox = removeOutboxItem(outbox, item.id);
        const et = String(item.echoText || '').trim();
        const idx = pendingEcho.findIndex((x) => String(x.text || '').trim() === et);
        if (idx >= 0) pendingEcho.splice(idx, 1);
        persistOutbox(); renderOutbox();
        renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
      });
      btns.append(retry, drop);
      row.append(btns);
      outboxWrap.append(row);
    }
  }
  async function flushOutbox() {
    if (flushing || !outbox.length || token !== sessionLoadToken) return;
    flushing = true;
    let sent = 0;
    try {
      while (outbox.length) {
        const item = outbox[0];
        try {
          await postSend(item);
          outbox.shift();
          persistOutbox();
          renderOutbox();
          sent += 1;
        } catch (e) {
          if (e && e.retryable) break; // 还在离线/抖动：等下一轮（10s 后 / online 事件）
          outbox.shift(); // 永久失败（4xx）：移出队列 + 撤掉对应回显
          persistOutbox();
          renderOutbox();
          const et = String(item.echoText || '').trim();
          const idx = pendingEcho.findIndex((x) => String(x.text || '').trim() === et);
          if (idx >= 0) pendingEcho.splice(idx, 1);
          renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
          toast('补发失败：' + e.message);
        }
      }
      if (sent > 0) {
        toast('已补发 ' + sent + ' 条');
        setTimeout(refresh, 250);
      }
    } finally {
      flushing = false;
    }
  }

  function mergeMessages(list) {
    return mergeMessageList(msgMap, list);
  }
  function sortedMsgs() {
    return [...msgMap.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }
  async function loadOlder() {
    if (loadingOlder || !hasMore || oldestSeq == null) return;
    loadingOlder = true;
    const prevH = body.scrollHeight;
    const prevTop = body.scrollTop;
    try {
      const r = await api('/api/sessions/' + encodeURIComponent(id) + '?beforeSeq=' + encodeURIComponent(oldestSeq));
      if (token !== sessionLoadToken) return;
      const s = r.session || {};
      const incoming = Array.isArray(s.messages) ? s.messages : [];
      const before = msgMap.size;
      mergeMessages(incoming);
      if (s.oldestSeq != null) oldestSeq = Math.min(oldestSeq, Number(s.oldestSeq));
      hasMore = Boolean(s.hasMore) && incoming.length > 0 && msgMap.size > before;
      olderLoaded = true;
      // 手机内存保护：本地缓存消息超过 360 条时，自动丢掉最旧的，只留最近 300 条
      let trimmed = false;
      if (msgMap.size > 360) {
        const seqs = [...msgMap.keys()].sort((a, b) => a - b);
        const drop = seqs.slice(0, seqs.length - 300);
        for (const k of drop) msgMap.delete(k);
        oldestSeq = Math.min(...msgMap.keys());
        hasMore = true;
        trimmed = true;
      }
      renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
      updateSub();
      // 保持当前阅读位置（内容加在上方）；裁掉旧消息时回到顶部
      body.scrollTop = trimmed ? 0 : prevTop + (body.scrollHeight - prevH);
    } catch (e) {
      toast('加载更早消息失败：' + e.message);
    } finally {
      loadingOlder = false;
    }
  }

  let firstRender = true;
  let forceBottom = false;
  let loadError = null;
  let loading = false;
  // 用户主动往上翻时暂停自动跟随；翻回底部恢复。内容自己变长不算「翻上去」
  let userScrolledUp = false;
  body.addEventListener('scroll', () => {
    const gap = body.scrollHeight - body.scrollTop - body.clientHeight;
    if (gap > 160) userScrolledUp = true;
    else if (gap < 24) userScrolledUp = false;
    toBottomBtn.hidden = gap <= 200;
    // 特意往上翻到顶 → 再加载一页更早的消息（不翻不加载）
    if (body.scrollTop < 90 && hasMore && !loadingOlder) loadOlder();
  });

  function displayText(m) {
    const t = typeof m.text === 'string' ? m.text : '';
    if (!Array.isArray(m.images) || !m.images.length) return t;
    return t.split('\n').filter((line) => line.trim() !== '[图片]').join('\n').trim();
  }
  function appendImages(bubble, images) {
    const e2eOn = Boolean(getE2eRaw());
    for (const img of images || []) {
      // 乐观回显：本机 dataURL 字符串，直接设 src
      if (typeof img === 'string') {
        if (!img) continue;
        const im = document.createElement('img');
        im.className = 'msgimg';
        im.loading = 'lazy';
        im.alt = '图片';
        im.src = img;
        im.title = '点击放大';
        im.addEventListener('click', () => openLightbox(img, '图片'));
        bubble.append(im);
        continue;
      }
      if (!img || !img.attachmentId) continue;
      const attachmentId = String(img.attachmentId);
      const alt = img.name || '图片';
      const mediaType = typeof img.mediaType === 'string' ? img.mediaType : '';
      // 服务端路由按字面量 sha256:<hex> 匹配；保留冒号（%3A 也兼容但规范 URL 更直观）
      const src = '/api/attachments/' + encodeURIComponent(attachmentId).replace(/%3A/i, ':');
      const im = document.createElement('img');
      im.className = 'msgimg';
      im.loading = 'lazy';
      im.alt = alt;
      bubble.append(im);
      if (!e2eOn) {
        im.src = src;
        im.title = '点击放大';
        im.addEventListener('click', () => openLightbox(src, alt));
        continue;
      }
      // E2EE：先占位，异步解密成 blob URL 再设 src；点击只打开已加载的 blob URL
      im.classList.add('msgimg-loading');
      im.title = '图片加载中…';
      let loadedSrc = '';
      im.addEventListener('click', () => { if (loadedSrc) openLightbox(loadedSrc, alt); });
      fetchAttachment(src, mediaType).then((url) => {
        loadedSrc = url;
        im.src = url;
        im.classList.remove('msgimg-loading');
        im.title = '点击放大';
      }).catch((err) => {
        if (err && err.status === 401) return;
        im.classList.remove('msgimg-loading');
        im.classList.add('msgimg-error');
        im.alt = '图片加载失败';
        im.title = '图片加载失败：' + (err && err.message ? err.message : err);
        if (!attachmentToastShown) {
          attachmentToastShown = true;
          toast('有图片加载失败：' + (err && err.message ? err.message : err));
        }
      });
    }
  }
  function renderMessages(container, msgs, truncated, echoes) {
    // 记住哪些工具组是展开的（按组内第一条消息的 seq 认），重绘后恢复，别让手机每 2 秒闪一下收起来
    const openToolSeqs = new Set();
    for (const d of container.querySelectorAll('details.toolgroup[open]')) {
      if (d.dataset.seq) openToolSeqs.add(d.dataset.seq);
    }
    const frag = document.createDocumentFragment();
    if (truncated) {
      const tip = el('div', 'empty', '↑ 向上滑加载更早的消息');
      tip.style.cursor = 'pointer';
      tip.addEventListener('click', () => loadOlder());
      frag.append(tip);
    }
    let i = 0;
    while (i < msgs.length) {
      const m = msgs[i];
      if (m.role === 'tool' || m.role === 'tool_error') {
        // 连续的工具调用折成一组（默认收起），别让它们把对话顶出屏幕
        const tools = [];
        while (i < msgs.length && (msgs[i].role === 'tool' || msgs[i].role === 'tool_error')) {
          tools.push(msgs[i]);
          i += 1;
        }
        const d = document.createElement('details');
        d.className = 'toolgroup';
        if (tools[0] && tools[0].seq != null) d.dataset.seq = String(tools[0].seq);
        if (d.dataset.seq && openToolSeqs.has(d.dataset.seq)) d.open = true;
        const sum = document.createElement('summary');
        sum.textContent = '🔧 工具 ×' + tools.length;
        d.append(sum);
        for (const t of tools) {
          const item = el('div', 'toolitem');
          if (t.role === 'tool_error') {
            item.append(el('div', 'toollerr', '⚠️ ' + t.text));
          } else {
            item.append(el('div', 'tlname', t.name || 'tool'));
            const pre = document.createElement('pre');
            pre.textContent = t.args || '';
            item.append(pre);
          }
          d.append(item);
        }
        frag.append(d);
        continue;
      }
      if (m.role === 'user') {
        const row = el('div', 'msg user');
        const ub = el('div', 'bubble');
        const originLabel = m.origin === 'mobile' ? '📱 手机' : (m.origin === 'desktop' ? '🖥 电脑' : '');
        if (originLabel) ub.append(el('span', 'tag', originLabel));
        const ut = displayText(m);
        if (ut) renderRichText(ub, ut);
        appendImages(ub, m.images);
        row.append(ub);
        frag.append(row);
      } else if (m.role === 'assistant') {
        const row = el('div', 'msg assistant');
        const b = el('div', 'bubble');
        b.append(el('span', 'tag', m.interrupted ? '助手 · 被中断' : '助手'));
        const at = displayText(m);
        if (at) renderRichText(b, at);
        appendImages(b, m.images);
        row.append(b);
        frag.append(row);
      } else {
        const row = el('div', 'msg');
        row.append(el('div', 'info', m.text));
        frag.append(row);
      }
      i += 1;
    }
    // 乐观回显（还没被服务器确认的本地消息）
    for (const e of (echoes || [])) {
      const row = el('div', 'msg user');
      const ub = el('div', 'bubble');
      ub.append(el('span', 'tag', '📱 手机'));
      const et = String(e.text || '').split('\n').filter((l) => l.trim() !== '[图片]').join('\n').trim();
      if (et) renderRichText(ub, et);
      if (e.imageSrc) appendImages(ub, [e.imageSrc]);
      row.append(ub);
      frag.append(row);
    }
    container.replaceChildren(frag);
    if (firstRender || !userScrolledUp || forceBottom) {
      body.scrollTop = body.scrollHeight;
      forceBottom = false;
    }
    toBottomBtn.hidden = (body.scrollHeight - body.scrollTop - body.clientHeight) <= 200;
    firstRender = false;
  }

  let pendingSig = '';
  let queueSig = '';

  function renderQueue(q) {
    const items = q?.available ? (q.items || []) : [];
    const sig = JSON.stringify(items.map((i) => [i.id, i.text]));
    if (sig === queueSig) return;
    queueSig = sig;
    queueWrap.replaceChildren();
    if (!items.length) return;
    const title = el('div', 'qtitle', '⏳ 待处理消息 ×' + items.length);
    queueWrap.append(title);
    for (const item of items) {
      const row = el('div', 'qitem');
      row.append(el('div', 'qtext', item.text || '（无文字）'));
      const btns = el('div', 'qbtns');
      const steer = el('button', null, '插队');
      const remove = el('button', 'danger', '撤回');
      const act = async (action) => {
        steer.disabled = true;
        remove.disabled = true;
        try {
          await api('/api/sessions/' + encodeURIComponent(id) + '/queue/' + encodeURIComponent(item.id), {
            method: 'POST',
            body: JSON.stringify({ action }),
          });
          toast(action === 'steer' ? '已插队' : '已撤回');
          queueSig = '';
          refresh();
        } catch (e) {
          toast((action === 'steer' ? '插队' : '撤回') + '失败：' + e.message);
          steer.disabled = false;
          remove.disabled = false;
        }
      };
      steer.addEventListener('click', () => act('steer'));
      remove.addEventListener('click', () => act('remove'));
      btns.append(steer, remove);
      row.append(btns);
      queueWrap.append(row);
    }
  }

  function renderPending(p) {
    const apr = (p?.approvals || []).filter((a) => a.sessionId === id);
    const qs = (p?.questions || []).filter((q) => q.sessionId === id);
    const sig = JSON.stringify([apr.map((a) => a.id), qs.map((q) => q.id)]);
    if (sig === pendingSig) return;
    pendingSig = sig;
    pendingWrap.replaceChildren();
    for (const a of apr) {
      const card = el('div', 'pending');
      card.append(el('div', 'ptitle', '🔐 需要你审批'));
      card.append(el('div', 'pbody', '工具：' + (a.toolName || 'tool') + (a.reason ? ' — ' + a.reason : '')));
      if (a.command) { const pre = document.createElement('pre'); pre.textContent = a.command; card.append(pre); }
      const row = el('div', 'prow');
      const allow = el('button', 'ok', '允许一次');
      const deny = el('button', 'danger', '拒绝');
      const decide = async (decision) => {
        allow.disabled = true;
        deny.disabled = true;
        try {
          await api('/api/approvals/' + encodeURIComponent(a.id) + '/decide', { method: 'POST', body: JSON.stringify({ decision }) });
          toast(decision === 'allow' ? '已允许' : '已拒绝');
          pendingSig = '';
          refresh();
        } catch (e) {
          toast('审批失败：' + e.message);
          allow.disabled = false;
          deny.disabled = false;
        }
      };
      allow.addEventListener('click', () => decide('allow'));
      deny.addEventListener('click', () => decide('deny'));
      row.append(allow, deny);
      card.append(row);
      pendingWrap.append(card);
    }
    for (const q of qs) {
      const card = el('div', 'pending');
      card.append(el('div', 'ptitle', '❓ 助手在等你回答'));
      const states = [];
      for (const question of q.questions || []) {
        const block = el('div', 'pq');
        if (question.header) block.append(el('div', 'pheader', question.header));
        block.append(el('div', 'ptext', (question.question || '') + (question.multiSelect ? '（可多选）' : '')));
        const state = { selected: new Set(), custom: '', multi: question.multiSelect === true };
        states.push({ question, state });
        for (const o of question.options || []) {
          const b = el('button', 'opt', o.label);
          if (o.description) b.title = o.description;
          b.type = 'button';
          b.addEventListener('click', () => {
            if (state.multi) {
              if (state.selected.has(o.label)) { state.selected.delete(o.label); b.classList.remove('on'); }
              else { state.selected.add(o.label); b.classList.add('on'); }
            } else {
              state.selected.clear();
              state.selected.add(o.label);
              for (const sib of b.parentElement?.children || []) sib.classList?.remove('on');
              b.classList.add('on');
            }
          });
          block.append(b);
        }
        const custom = document.createElement('input');
        custom.placeholder = (question.options || []).length ? '或者写你的想法…' : '输入你的回答…';
        custom.addEventListener('input', () => { state.custom = custom.value; });
        block.append(custom);
        card.append(block);
      }
      const row = el('div', 'prow');
      const submit = el('button', 'ok', '提交答案');
      submit.addEventListener('click', async () => {
        const answers = [];
        for (const { question, state } of states) {
          if (!state.selected.size && !state.custom.trim()) { toast('每一题都要作答'); return; }
          const ans = { id: question.id, selected: [...state.selected] };
          if (state.custom.trim()) ans.custom = state.custom.trim();
          answers.push(ans);
        }
        submit.disabled = true;
        try {
          await api('/api/questions/' + encodeURIComponent(q.id) + '/answer', { method: 'POST', body: JSON.stringify({ answers }) });
          toast('答案已送达');
          pendingSig = '';
          refresh();
        } catch (e) {
          toast('回答失败：' + e.message);
          submit.disabled = false;
        }
      });
      row.append(submit);
      card.append(row);
      pendingWrap.append(card);
    }
  }

  // 模型 / 推理强度 / 预设的底部面板（走宿主公开接口：modelCatalog / selectModel / agentPresets）
  function openControls() {
    const mask = el('div', 'sheet-mask');
    const sheet = el('div', 'sheet');
    const headRow = el('div', 'sheet-head');
    headRow.append(el('div', 'sheet-title', '模型 / 预设'));
    const closeBtn = el('button', 'iconbtn', '关闭');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => mask.remove());
    headRow.append(closeBtn);
    const info = el('div', 'sheet-info', '读取中…');
    const form = el('div', 'sheet-body');
    sheet.append(headRow, info, form);
    mask.append(sheet);
    mask.addEventListener('click', (ev) => { if (ev.target === mask) mask.remove(); });
    page.append(mask);
    (async () => {
      try {
        const r = await api('/api/sessions/' + encodeURIComponent(id) + '/controls');
        form.replaceChildren();
        const cur = r.current || {};
        const curModel = cur.model || {};
        info.textContent = '当前模型：' + (curModel.provider ? curModel.provider + ' / ' + curModel.model : '（未知）')
          + (curModel.reasoningEffort ? ' · ' + curModel.reasoningEffort : '')
          + (cur.preset ? ' · 预设：' + cur.preset : '');
        const cat = r.catalog;
        if (cat && Array.isArray(cat.groups) && cat.groups.length) {
          const label = el('div', 'sheet-label', '模型');
          const sel = document.createElement('select');
          sel.className = 'sheet-select';
          for (const g of cat.groups) {
            const og = document.createElement('optgroup');
            og.label = g.name || g.id;
            for (const m of g.models || []) {
              const opt = document.createElement('option');
              opt.value = g.id + '\u0001' + m.id;
              opt.textContent = (m.name || m.id) + (m.badge && m.badge.text ? ' · ' + m.badge.text : '');
              if (m.description) opt.title = m.description;
              if (curModel.provider === g.id && curModel.model === m.id) opt.selected = true;
              og.append(opt);
            }
            if (og.children.length) sel.append(og);
          }
          const effortSel = document.createElement('select');
          effortSel.className = 'sheet-select';
          effortSel.setAttribute('aria-label', '推理强度');
          effortSel.hidden = true;
          function syncEfforts() {
            const [gid, mid] = String(sel.value || '').split('\u0001');
            const g = (cat.groups || []).find((x) => x.id === gid);
            const m = g && (g.models || []).find((x) => x.id === mid);
            const efforts = m && m.reasoning && Array.isArray(m.reasoning.efforts) ? m.reasoning.efforts : [];
            effortSel.replaceChildren();
            if (!efforts.length) { effortSel.hidden = true; return; }
            effortSel.hidden = false;
            for (const e of efforts) {
              const opt = document.createElement('option');
              opt.value = e.id;
              opt.textContent = e.name || e.id;
              if ((curModel.reasoningEffort && curModel.reasoningEffort === e.id)
                || (!curModel.reasoningEffort && m.reasoning.defaultEffort === e.id)) opt.selected = true;
              effortSel.append(opt);
            }
          }
          sel.addEventListener('change', syncEfforts);
          syncEfforts();
          const applyModel = el('button', null, '应用模型');
          applyModel.type = 'button';
          applyModel.className = 'sheet-btn';
          applyModel.addEventListener('click', async () => {
            const [provider, model] = String(sel.value || '').split('\u0001');
            if (!provider || !model) return;
            applyModel.disabled = true;
            try {
              const body = { provider, model, ...(effortSel.hidden ? {} : { reasoningEffort: effortSel.value }) };
              await api('/api/sessions/' + encodeURIComponent(id) + '/model', { method: 'POST', body: JSON.stringify(body) });
              toast('模型已切换');
              mask.remove();
              setTimeout(refresh, 150);
            } catch (e) {
              toast('切换模型失败：' + e.message);
              applyModel.disabled = false;
            }
          });
          form.append(label, sel, effortSel, applyModel);
        } else {
          form.append(el('div', 'sheet-note', '读不到模型目录：' + (r.catalogError || (cat && cat.failures && cat.failures[0] && cat.failures[0].message) || '宿主没有返回')));
        }
        const presets = r.presets;
        if (presets && presets.available && Array.isArray(presets.list) && presets.list.length) {
          form.append(el('div', 'sheet-label', '预设（agent preset）'));
          const psel = document.createElement('select');
          psel.className = 'sheet-select';
          for (const p of presets.list) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = (p.name || p.id) + (p.isDefault ? '（默认）' : '') + (p.broken ? '（不可用）' : '');
            if (p.id === cur.preset) opt.selected = true;
            psel.append(opt);
          }
          const applyPreset = el('button', null, '应用预设');
          applyPreset.type = 'button';
          applyPreset.className = 'sheet-btn';
          applyPreset.addEventListener('click', async () => {
            applyPreset.disabled = true;
            try {
              await api('/api/sessions/' + encodeURIComponent(id) + '/preset', { method: 'POST', body: JSON.stringify({ agentPreset: psel.value }) });
              toast('预设已切换');
              mask.remove();
              setTimeout(refresh, 150);
            } catch (e) {
              toast('切换预设失败：' + e.message);
              applyPreset.disabled = false;
            }
          });
          form.append(psel, applyPreset);
        } else if (presets && presets.error) {
          form.append(el('div', 'sheet-note', '预设列表不可用：' + presets.error));
        }
      } catch (e) {
        info.textContent = '读取失败：' + e.message;
      }
    })();
  }

  function cacheStats() {
    let chars = 0;
    for (const m of msgMap.values()) {
      if (typeof m.text === 'string') chars += m.text.length;
      if (typeof m.args === 'string') chars += m.args.length;
    }
    const count = msgMap.size;
    return { count, kb: Math.max(1, Math.round(chars / 1024)) };
  }
  function updateSub() {
    const c = cacheStats();
    sub.textContent = subBase + ' · 缓存 ' + c.count + ' 条 ~' + c.kb + 'KB';
    cacheBtn.title = '已缓存 ' + c.count + ' 条消息（约 ' + c.kb + 'KB）。点一下清空本页缓存并重新加载最近一屏';
  }
  function clearLocalCache() {
    clearAttachmentCache();
    msgMap.clear();
    pendingEcho = outbox.map((x) => ({
      text: x.echoText || (String(x.text || '') + (x.imageSrc ? (x.text ? '\n[图片]' : '[图片]') : '')),
      ...(x.imageSrc ? { imageSrc: x.imageSrc } : {}),
    }));
    oldestSeq = null;
    hasMore = false;
    olderLoaded = false;
    firstRender = true;
    forceBottom = true;
    renderMessages(body, [], false, []);
    updateSub();
    toast('已清空本地缓存，重新加载最近消息…');
    refresh();
  }

  let refreshQueued = false;
  async function refresh() {
    // 正在刷新时又来了信号（SSE detail / 轮询）→ 记一笔，本轮结束后立刻再刷一次，不丢更新
    if (loading) { refreshQueued = true; return; }
    loading = true;
    refreshQueued = false;
    try {
      const r = await api('/api/sessions/' + encodeURIComponent(id));
      if (token !== sessionLoadToken) return;
      const s = r.session;
      liveState = s.live || null;
      currentTitle = s.title || s.id;
      h1.textContent = currentTitle;
      const live = s.live;
      const runningNow = Boolean(live?.running) || Boolean(s.running);
      const liveText = live?.running
        ? '运行中' + (live.toolName ? '：' + live.toolName : '')
        : (s.running ? '运行中…' : '空闲');
      subBase = (s.workspace ? s.workspace + ' · ' : '') + liveText + ' · ' + s.id.slice(0, 13);
      document.title = (runningNow ? '⏳ ' : '') + (s.title || '会话') + ' · 随身岸';
      const incoming = Array.isArray(s.messages) ? s.messages : [];
      const added = mergeMessages(incoming);
      pendingEcho = pruneEchoes(pendingEcho, added);
      if (!olderLoaded) {
        oldestSeq = s.oldestSeq != null ? Number(s.oldestSeq) : oldestSeq;
        hasMore = Boolean(s.hasMore);
      }
      renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
      updateSub();
      loadError = null;
      // 进入会话成功刷新后记下已读时间（列表页未读圆点据此判断）
      saveLastSeen(markSeen(readLastSeen(), id, Date.now()));
      try {
        const [p, q] = await Promise.allSettled([
          api('/api/pending'),
          api('/api/sessions/' + encodeURIComponent(id) + '/queue'),
        ]);
        if (token === sessionLoadToken) {
          if (p.status === 'fulfilled') renderPending(p.value);
          if (q.status === 'fulfilled') renderQueue(q.value);
        }
      } catch { /* 待办/队列拉取失败不影响对话 */ }
    } catch (e) {
      if (e.message !== 'unauthorized' && token === sessionLoadToken) {
        sub.textContent = '网络不稳，重连中…';
        if (!loadError) {
          loadError = e.message;
          toast('读取失败：' + e.message);
        }
      }
    } finally {
      loading = false;
      if (refreshQueued && token === sessionLoadToken) {
        refreshQueued = false;
        setTimeout(refresh, 0);
      }
    }
  }

  let pollDelay = 2500;
  function pollTick() {
    refresh();
    clearTimeout(timer);
    timer = setTimeout(pollTick, pollDelay);
  }
  let debounceTimer = null;
  function scheduleRefresh() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (token === sessionLoadToken) refresh();
    }, 200);
  }
  // SSE：服务端把 session/event 与待办变化推成「刷新」信号；断了自动重连，轮询兜底
  function handleSseChangePayload(d) {
    if (!d || !d.sessionId || d.sessionId === id || d.type === 'pending') scheduleRefresh();
  }
  if (getE2eRaw()) {
    // E2EE：EventSource 无法加 x-shore-e2e 头 → fetch + ReadableStream 读 SSE，data 是 { e2e: 'v1:...' }
    const mySeq = ++sseSeq;
    const alive = () => mySeq === sseSeq && token === sessionLoadToken;
    const scheduleRetry = () => {
      if (!alive()) return;
      if (sseRetryTimer) clearTimeout(sseRetryTimer);
      sseRetryTimer = setTimeout(() => { sseRetryTimer = null; connectE2eSse(); }, 3000);
    };
    const connectE2eSse = async () => {
      if (!alive()) return;
      const ctrl = new AbortController();
      sseAbort = ctrl;
      let res;
      try {
        res = await fetch('/api/events', {
          headers: { 'x-shore-e2e': '1' },
          credentials: 'same-origin',
          signal: ctrl.signal,
        });
      } catch (err) {
        if (!alive() || (err && err.name === 'AbortError')) return;
        pollDelay = 3000;
        scheduleRetry();
        return;
      }
      if (!alive()) { try { ctrl.abort(); } catch { /* ignore */ } return; }
      if (res.status === 426) {
        pollDelay = 3000; // 轮询兜底，不无限重连
        if (!e2eSseWarned) {
          e2eSseWarned = true;
          toast('SSE 需要端到端口令，已改用轮询（请检查 🔐 面板）');
          try { openE2eSheet(); } catch { /* ignore */ }
        }
        return;
      }
      // 0.10.0 P1-1：E2EE 流响应必须带 x-shore-e2e: 1；缺失即视为降级，停止重连并提示
      if (!isEncryptedResponse(res.headers)) {
        pollDelay = 3000;
        notifyE2eDowngrade();
        return;
      }
      if (res.status === 401) {
        app.replaceChildren(el('div', 'empty', '登录已失效，请用电脑端生成的新配对链接重新打开。'));
        return;
      }
      if (!res.ok || !res.body) {
        pollDelay = 3000;
        scheduleRetry();
        return;
      }
      pollDelay = 30000;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buffer = '';
      let serverClosed = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!alive()) { try { await reader.cancel(); } catch { /* ignore */ } return; }
          const parsed = parseSseChunk(buffer, dec.decode(value, { stream: true }));
          buffer = parsed.rest;
          for (const evt of parsed.events) {
            if (!alive()) return;
            // 0.11.1 P2-1：帧分类抽到 ui-logic（ping 忽略 / close 控制帧静默重连 / 其它必须 {e2e} 信封）
            const cls = classifySseFrame(evt);
            if (cls.kind === 'ping') continue;
            if (cls.kind === 'control_close') {
              // 服务端主动结束（满员驱逐/寿命到期）：控制帧不含数据，不解析 data、不弹降级，按现有逻辑重连
              try { await reader.cancel(); } catch { /* ignore */ }
              serverClosed = true;
              break;
            }
            let d = null;
            if (cls.kind !== 'decrypt') {
              // 0.10.0 P1-1：E2EE 模式下 change 帧必须是 {e2e:'v1:...'} 信封；不明文兼容
              notifyE2eDowngrade();
              continue;
            }
            try {
              d = JSON.parse(await e2eDecrypt(cls.envelope, 'GET /api/events'));
            } catch (err) {
              if (!alive()) return;
              if (!e2eSseWarned) {
                e2eSseWarned = true;
                toast('SSE 事件解密失败：口令可能不对');
              }
              continue;
            }
            if (evt.event === 'change' || evt.event === 'message' || !evt.event) handleSseChangePayload(d);
          }
          if (serverClosed) break;
        }
      } catch (err) {
        if (!alive() || (err && err.name === 'AbortError')) return;
      }
      if (!alive()) return;
      pollDelay = 3000;
      scheduleRetry();
    };
    connectE2eSse();
  } else if (typeof EventSource !== 'undefined') {
    try {
      sse = new EventSource('/api/events');
      sse.addEventListener('open', () => { pollDelay = 30000; });
      sse.addEventListener('change', (ev) => {
        let d = null;
        try { d = JSON.parse(ev.data); } catch { /* ignore */ }
        handleSseChangePayload(d);
      });
      sse.addEventListener('error', () => { pollDelay = 3000; });
    } catch { sse = null; }
  }
  renderOutbox();
  activeOutboxFlush = () => { if (token === sessionLoadToken) flushOutbox(); };
  if (outbox.length) flushOutbox();
  outboxTimer = setInterval(() => { if (outbox.length) flushOutbox(); }, 10000);
  pollTick();
}

// ───────────────────────── 工作区文件（只读） ─────────────────────────

function mountFiles() {
  stopTimer();
  stopSse();
  sessionLoadToken += 1;
  document.title = '文件 · 随身岸';
  const page = el('div', 'page');
  const head = el('div', 'page-head');
  const back = el('button', 'iconbtn', '‹ 返回');
  back.type = 'button';
  back.addEventListener('click', () => { location.hash = '#/'; });
  const titleWrap = el('div', 'head-main');
  titleWrap.append(el('h1', null, '文件 · 只读'));
  titleWrap.append(el('div', 'sub', '只读：可浏览/下载，不能改/传'));
  head.append(back, titleWrap);

  const body = el('div', 'files-body');
  const bar = el('div', 'files-bar');
  const rootWrap = el('div', 'files-root');
  const upBtn = el('button', 'iconbtn', '↑ 上级');
  upBtn.type = 'button';
  upBtn.disabled = true;
  const pathEl = el('div', 'files-path', '');
  const statusEl = el('div', 'files-status', '');
  statusEl.hidden = true;
  const listWrap = el('div', 'files-list');
  bar.append(rootWrap, upBtn);
  body.append(bar, pathEl, statusEl, listWrap);
  page.append(head, body);
  app.replaceChildren(page);

  const state = { roots: [], rootId: '', path: '' };
  let loading = false;

  function setStatus(text, isErr) {
    statusEl.className = 'files-status' + (isErr ? ' err' : '');
    if (!text) { statusEl.hidden = true; statusEl.textContent = ''; return; }
    statusEl.hidden = false;
    statusEl.textContent = text;
  }
  function rootOf(id) {
    return state.roots.find((r) => r.id === id) || null;
  }
  function renderPath() {
    const root = rootOf(state.rootId);
    const name = root ? root.name : '';
    const rel = state.path ? state.path.split('/').join(' / ') : '';
    pathEl.textContent = name + ' /' + (rel ? ' ' + rel : '');
    upBtn.disabled = !state.path;
  }
  function renderEntries(r) {
    listWrap.replaceChildren();
    const entries = Array.isArray(r.entries) ? r.entries : [];
    if (!entries.length) {
      listWrap.append(el('div', 'empty', '空目录'));
      return;
    }
    for (const ent of entries) {
      const row = el('button', 'files-item');
      row.type = 'button';
      const icon = el('span', 'files-ico', ent.type === 'dir' ? '📁' : '📄');
      const name = el('span', 'files-name', ent.name);
      const meta = el('span', 'files-meta', ent.type === 'dir' ? '' : formatSize(ent.size));
      row.append(icon, name, meta);
      if (ent.type === 'dir') {
        row.addEventListener('click', () => {
          state.path = joinRelPath(state.path, ent.name);
          renderPath();
          loadList();
        });
      } else {
        row.addEventListener('click', () => { downloadFile(ent.name); });
      }
      listWrap.append(row);
    }
  }
  async function loadList() {
    if (loading) return;
    loading = true;
    setStatus('读取中…', false);
    try {
      const r = await api('/api/files/list?root=' + encodeURIComponent(state.rootId) + '&path=' + encodeURIComponent(state.path));
      renderEntries(r);
      setStatus(r.truncated ? '只显示前 500 项（目录条目过多已截断）' : '', false);
    } catch (e) {
      listWrap.replaceChildren();
      setStatus('加载失败：' + e.message, true);
    } finally {
      loading = false;
    }
  }
  async function downloadFile(name) {
    const rel = joinRelPath(state.path, name);
    setStatus('下载中：' + name, false);
    try {
      const r = await api('/api/files/read?root=' + encodeURIComponent(state.rootId) + '&path=' + encodeURIComponent(rel), { timeoutMs: 30000 });
      const bin = atob(String(r.base64 || ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: r.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = r.name || name;
      a.rel = 'noopener';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1500);
      setStatus('', false);
      toast('已开始下载：' + (r.name || name));
    } catch (e) {
      setStatus('下载失败：' + e.message, true);
      toast('下载失败：' + e.message);
    }
  }

  async function init() {
    setStatus('读取中…', false);
    try {
      const r = await api('/api/files/roots');
      const roots = Array.isArray(r.roots) ? r.roots : [];
      state.roots = roots;
      if (!roots.length) {
        rootWrap.replaceChildren();
        listWrap.replaceChildren(el('div', 'empty', '未配置 workspaceRoots'));
        setStatus('未配置 workspaceRoots：在 dsh-shore 配置里填 workspaceRoots（或 newSessionCwd）', true);
        return;
      }
      if (roots.length > 1) {
        const sel = document.createElement('select');
        sel.className = 'sheet-select files-rootsel';
        sel.setAttribute('aria-label', '选择根目录');
        for (const rt of roots) {
          const opt = document.createElement('option');
          opt.value = rt.id;
          opt.textContent = rt.name;
          sel.append(opt);
        }
        state.rootId = roots[0].id;
        sel.value = state.rootId;
        sel.addEventListener('change', () => {
          state.rootId = sel.value;
          state.path = '';
          renderPath();
          loadList();
        });
        rootWrap.append(sel);
      } else {
        state.rootId = roots[0].id;
        rootWrap.append(el('span', 'files-rootname', '📁 ' + roots[0].name));
      }
      renderPath();
      loadList();
    } catch (e) {
      setStatus('读取根目录失败：' + e.message, true);
    }
  }

  upBtn.addEventListener('click', () => {
    const parent = parentRelPath(state.path);
    if (parent === null) return;
    state.path = parent;
    renderPath();
    loadList();
  });

  init();
}

function route() {
  try { closeLightbox(); } catch { /* ignore */ }
  const hash = location.hash || '';
  if (hash === '#/files' || hash.startsWith('#/files?')) {
    mountFiles();
    return;
  }
  const m = /^#\/s\/(.+)$/.exec(hash);
  if (m) {
    const id = decodeURIComponent(m[1]);
    mountChat(id);
  } else {
    mountList();
  }
}

window.addEventListener('hashchange', route);
route();
checkVersion();
setInterval(checkVersion, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
