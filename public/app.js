// 随身岸 —— 手机 H5 控制台（零依赖）
import { pruneEchoes, mergeMessageList, formatSize, joinRelPath, parentRelPath, togglePin, isUnread, normalizeSessionOrders, buildSessionSections, moveSessionInPartition, markSeen, installTipText, parseSseChunk, classifySseFrame, isEncryptedResponse, getE2eeErrorHeader, classifyE2eResponse, decideApiResponse, estimateImagePayload, createStreamState, applyStreamDelta, streamRevealStep, validateUploadName, checkUploadSize, uploadRelPath, UPLOAD_MAX_BYTES, checkLargeUploadSize, UPLOAD_MAX_LARGE_BYTES, UPLOAD_CHUNK_SIZE, UPLOAD_CLIENT_CHUNK_BYTES, UPLOAD_CLIENT_CHUNK_MIN, UPLOAD_CLIENT_CHUNK_MAX, UPLOAD_DIRECT_MAX_BYTES, adaptiveChunkBytes, runAdaptiveChunkedUpload, DOWNLOAD_CHUNK_BYTES, normalizeHostUrl, normalizeHosts, addHost, removeHost, encodeHostsForTransfer, decodeHostsForTransfer } from './ui-logic.js?v=20261217-1600';
import { loadOutbox, saveOutbox, addOutboxItem, removeOutboxItem, newClientId } from './outbox.js?v=20261217-1600';
import { parseMarkdown, parseInline } from './markdown.js?v=20261217-1600';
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

// ── 本地状态（本地置顶 shore_favs / 本地排序 / 最后查看时间 / 安装引导已关闭）──
const FAVS_KEY = 'shore_favs'; // 0.13.2 起语义为「手机本地置顶 id 列表」（旧收藏自动成为手机置顶）
const SESSION_ORDER_KEY = 'shore_session_order_v1';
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
function readSessionOrders() {
  return normalizeSessionOrders(readJsonLocal(SESSION_ORDER_KEY, {}));
}
function saveSessionOrders(map) {
  try { localStorage.setItem(SESSION_ORDER_KEY, JSON.stringify(normalizeSessionOrders(map))); } catch { /* quota */ }
}
function clearSessionOrders() {
  try { localStorage.removeItem(SESSION_ORDER_KEY); } catch { /* quota */ }
}
function readLastSeen() {
  const v = readJsonLocal(LAST_SEEN_KEY, {});
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function saveLastSeen(map) {
  try { localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(map && typeof map === 'object' ? map : {})); } catch { /* quota */ }
}
// 0.13.3 Phase H：多主机切换（轻量版）——只存名字与地址；各站点 cookie/E2EE/本地置顶与排序各自保存
const HOSTS_KEY = 'shore_hosts';
function readHosts() {
  try { return normalizeHosts(readJsonLocal(HOSTS_KEY, [])); } catch { return []; }
}
function saveHosts(list) {
  try { localStorage.setItem(HOSTS_KEY, JSON.stringify(normalizeHosts(list))); } catch { /* quota */ }
}
function currentHostBase() {
  try {
    const r = normalizeHostUrl(location.origin + location.pathname);
    if (r.ok) return r.url;
  } catch { /* ignore */ }
  return String(location.origin || '').replace(/\/+$/, '');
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
      app.replaceChildren(el('div', 'empty', '登录已失效，请用助手给的新链接重新打开。'));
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
      app.replaceChildren(el('div', 'empty', '登录已失效，请用助手给的新链接重新打开。'));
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
  const e2eeErrorHeader = getE2eeErrorHeader(res.headers);
  const action = classifyE2eResponse({ e2eOn, status: res.status, hasE2eHeader, e2eeErrorHeader });
  if (action === 'e2ee_required') {
    try { if (typeof openE2eSheet === 'function') openE2eSheet(); } catch { /* ignore */ }
    const err = new Error('需要端到端口令，请在 🔐 面板输入');
    err.code = 'e2ee_required';
    err.status = 426;
    throw err;
  }
  // 401 明文控制响应：在降级判定之前处理，绝不读取/使用 body（含带头的异常 401）
  if (res.status === 401) {
    app.replaceChildren(el('div', 'empty', '登录已失效，请用助手给的新链接重新打开。'));
    throw new Error('unauthorized');
  }
  if (action === 'e2ee_bad') {
    // 0.13.5 发布前审计 P1-7：服务端解密失败（口令不对/请求被改）的明文控制响应；
    // 只读取其中明文 error 作为错误文案，不当业务数据使用，也不弹「可能被降级」toast。
    let serverError = '';
    try {
      const text400 = await res.text();
      const j = text400 ? JSON.parse(text400) : null;
      if (j && typeof j === 'object' && typeof j.error === 'string') serverError = j.error;
    } catch { serverError = ''; }
    const err = new Error(serverError || '端到端解密失败（口令不对或请求被改）');
    err.code = 'e2ee_bad';
    err.status = 400;
    throw err;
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
    const decision = decideApiResponse({ e2eOn: true, status: res.status, hasE2eHeader, e2eeErrorHeader, bodyError });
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

// 端到端加密面板（列表页 🔐）：粘贴助手给的口令 → 只发 HMAC 证明给服务端 → 本地保存口令并刷新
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
    : `在电脑对助手说「给手机开 E2EE」，把返回的口令抄/贴进来（只显示一次）。口令本身不会发给服务器，只发一个 HMAC 证明。${boundary}`);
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
      app.replaceChildren(el('div', 'empty', '已退出。要再用，让助手给一条新的配对链接。'));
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
  const hostsBtn = el('button', null, '🖥 主机');
  hostsBtn.type = 'button';
  hostsBtn.addEventListener('click', () => { location.hash = '#/hosts'; });
  newBar.append(newBtn, filesBtn, hostsBtn);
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

  // 手机本地置顶 / 本地排序工具条（0.13.2 Phase G）
  const listTools = el('div', 'list-tools');
  const sortToggleBtn = el('button', 'list-tool', '⇅ 排序');
  sortToggleBtn.type = 'button';
  sortToggleBtn.title = '在分区内上移 / 下移会话（手机本地排序，不改电脑端）';
  const resetBtn = el('button', 'list-tool', '恢复默认');
  resetBtn.type = 'button';
  resetBtn.hidden = true;
  resetBtn.title = '清除手机本地排序与本地置顶，恢复与 DSH 相同的默认排序';
  listTools.append(sortToggleBtn, resetBtn);
  body.append(listTools);

  const conn = el('div', 'connnote');
  conn.hidden = true;
  body.append(conn);
  const listWrap = el('div');
  body.append(listWrap);
  let loading = false;
  let lastSessions = [];
  let lastGroups = [];
  let favs = readFavs();
  let orders = readSessionOrders();
  let sortMode = false;
  let searchSeq = 0;

  function updateResetButton() {
    const hasOrders = Object.values(orders).some((arr) => Array.isArray(arr) && arr.length > 0);
    resetBtn.hidden = !(favs.length > 0 || hasOrders);
  }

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
      lastSessions = Array.isArray(r.sessions) ? r.sessions : [];
      lastGroups = Array.isArray(r.groups) ? r.groups : [];
      renderList();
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

  function renderList() {
    const wrap = listWrap;
    wrap.replaceChildren();
    updateResetButton();
    if (!lastSessions.length) {
      wrap.append(el('div', 'empty', '还没有会话。点上面新建一个吧。'));
      return;
    }
    const lastSeen = readLastSeen();
    const sections = buildSessionSections(lastSessions, lastGroups, favs, orders);
    for (const sec of sections) {
      const groupEl = el('div', 'session-group');
      const ghead = el('div', 'group-head');
      const groupTitle = sec.key ? ('📁 ' + sec.title) : (sec.title || '未分组');
      ghead.append(el('span', 'group-title', groupTitle));
      const countText = sec.pinnedIds.length
        ? `${sec.count} 个会话 · 置顶 ${sec.pinnedIds.length}`
        : `${sec.count} 个会话`;
      ghead.append(el('span', 'group-count', countText));
      groupEl.append(ghead);
      if (!sec.sessions.length) {
        groupEl.append(el('div', 'group-empty', '暂无会话'));
        wrap.append(groupEl);
        continue;
      }
      const pinnedSet = new Set(sec.pinnedIds.map((x) => String(x)));
      const orderIds = sec.sessions.map((x) => String(x.id));
      for (let idx = 0; idx < sec.sessions.length; idx += 1) {
        const s = sec.sessions[idx];
        const sid = String(s.id);
        const isPinnedLocal = favs.includes(sid);
        const isPinnedDsh = s.pinned === true;
        const unread = isUnread(s, lastSeen, '');
        const card = el('div', 'card' + (unread ? ' unread' : '') + (sortMode ? ' sorting' : ''));
        const mainBtn = el('button', 'card-main');
        mainBtn.type = 'button';
        const row1 = el('div', 'row1');
        if (unread) row1.append(el('span', 'unread-dot'));
        const ttl = el('span', 'ttl', s.title || s.id);
        row1.append(ttl);
        if (isPinnedDsh) row1.append(el('span', 'badge pc-pin', '电脑置顶'));
        const badge = el('span', 'badge' + (s.running ? ' run' : ''), s.running ? '运行中' : '空闲');
        row1.append(badge);
        const row2 = el('div', 'row2');
        row2.append(el('span', 'ws', s.workspaceTitle || s.workspace || '（工作区未知）'));
        row2.append(el('span', 'id', s.id));
        const when = relTime(s.updatedAt);
        if (when) row2.append(el('span', 'when', when));
        mainBtn.append(row1, row2);
        mainBtn.addEventListener('click', () => {
          if (sortMode) return; // 排序模式下点卡片主体不打开会话（避免误触）
          openSession(sid);
        });
        const favBtn = el('button', 'favbtn' + (isPinnedLocal ? ' on' : ''), isPinnedLocal ? '★' : '☆');
        favBtn.type = 'button';
        favBtn.title = isPinnedLocal ? '取消置顶（手机本地）' : '置顶（手机本地）';
        favBtn.setAttribute('aria-label', isPinnedLocal ? '取消置顶（手机本地）' : '置顶（手机本地）');
        favBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          favs = togglePin(favs, sid);
          saveFavs(favs);
          renderList();
        });
        if (sortMode) {
          const pinnedHere = pinnedSet.has(sid);
          const canUp = idx > 0 && pinnedSet.has(String(sec.sessions[idx - 1].id)) === pinnedHere;
          const canDown = idx < sec.sessions.length - 1 && pinnedSet.has(String(sec.sessions[idx + 1].id)) === pinnedHere;
          const applyMove = (dir) => {
            const next = moveSessionInPartition(orderIds, pinnedSet, sid, dir);
            if (!next) return;
            orders = { ...orders, [sec.key]: next };
            saveSessionOrders(orders);
            renderList();
          };
          const upBtn = el('button', 'movebtn', '↑');
          upBtn.type = 'button';
          upBtn.disabled = !canUp;
          upBtn.title = '上移';
          upBtn.setAttribute('aria-label', '上移');
          upBtn.addEventListener('click', (ev) => { ev.stopPropagation(); applyMove('up'); });
          const downBtn = el('button', 'movebtn', '↓');
          downBtn.type = 'button';
          downBtn.disabled = !canDown;
          downBtn.title = '下移';
          downBtn.setAttribute('aria-label', '下移');
          downBtn.addEventListener('click', (ev) => { ev.stopPropagation(); applyMove('down'); });
          card.append(mainBtn, upBtn, downBtn, favBtn);
        } else {
          card.append(mainBtn, favBtn);
        }
        groupEl.append(card);
      }
      wrap.append(groupEl);
    }
  }

  sortToggleBtn.addEventListener('click', () => {
    sortMode = !sortMode;
    sortToggleBtn.classList.toggle('on', sortMode);
    sortToggleBtn.textContent = sortMode ? '✓ 完成' : '⇅ 排序';
    renderList();
  });
  resetBtn.addEventListener('click', () => {
    if (!window.confirm('恢复与 DSH 相同的默认排序？会清除手机本地排序和手机本地置顶（不影响电脑端的 DSH 置顶/归档）。')) return;
    favs = [];
    orders = {};
    saveFavs([]);
    clearSessionOrders();
    sortMode = false;
    sortToggleBtn.classList.remove('on');
    sortToggleBtn.textContent = '⇅ 排序';
    renderList();
    toast('已恢复与 DSH 相同的默认排序');
  });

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
      clearStream();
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
  // 0.13.0 Phase F：逐 token 文本流状态与流式气泡（只显示 assistant text-delta，不显示 reasoning）
  // 0.13.1：deepseek-flash 吐字很快（一两百字常在 0.4~1s 内到齐），直接渲染看起来像「一整段」；
  //   ｜ 这里做客户端打字机节流：收到的文本先入缓冲，按可读速度逐字显示；最终消息到达后
  //   ｜ 先隐藏重复的正式气泡，等流式显示追上再交棒给正式 Markdown 消息。
  let streamState = createStreamState();
  let streamBubbleEl = null;
  let streamRevealTimer = null;
  let streamShownCount = 0;
  let streamFinalSeen = false;
  let streamBaseSeq = null;

  function stopRevealTimer() {
    if (streamRevealTimer) { try { clearInterval(streamRevealTimer); } catch { /* ignore */ } streamRevealTimer = null; }
  }
  function clearStream() {
    stopRevealTimer();
    streamState = createStreamState();
    streamShownCount = 0;
    streamFinalSeen = false;
    streamBaseSeq = null;
    if (streamBubbleEl) { try { streamBubbleEl.remove(); } catch { /* ignore */ } streamBubbleEl = null; }
    const stale = body.querySelector('#stream-bubble');
    if (stale) stale.remove();
  }
  function streamChars() {
    try { return Array.from(String(streamState.text || '')); } catch { return []; }
  }
  // 0.13.1：新流开始时记下当前最大 seq；显示期间，seq 更大的新 assistant 消息先不画（否则和流式气泡重复）
  function isStreamHiddenMessage(m) {
    if (!streamState.text || streamBaseSeq === null || !m || m.role !== 'assistant') return false;
    const n = Number(m.seq);
    return Number.isFinite(n) && n > streamBaseSeq;
  }
  function ensureStreamBubble() {
    if (!streamState.text) {
      if (streamBubbleEl) { try { streamBubbleEl.remove(); } catch { /* ignore */ } streamBubbleEl = null; }
      return null;
    }
    let row = streamBubbleEl && streamBubbleEl.isConnected ? streamBubbleEl : body.querySelector('#stream-bubble');
    if (!row) {
      row = el('div', 'msg assistant streaming');
      row.id = 'stream-bubble';
      const bubble = el('div', 'bubble');
      bubble.append(el('span', 'tag', '助手 · 流式中'));
      const textEl = document.createElement('div');
      textEl.className = 'stream-text';
      bubble.append(textEl);
      row.append(bubble);
    }
    const textEl = row.querySelector('.stream-text');
    if (textEl) {
      const chars = streamChars();
      const shown = chars.slice(0, Math.max(0, Math.min(chars.length, streamShownCount))).join('');
      textEl.textContent = shown;
    }
    if (row.parentNode !== body) body.append(row);
    streamBubbleEl = row;
    return row;
  }
  function finishStreamAfterReveal() {
    stopRevealTimer();
    const had = Boolean(streamState.text);
    clearStream();
    if (!had) return;
    try {
      renderMessages(body, sortedMsgs(), hasMore, pendingEcho);
      updateSub();
      if (!userScrolledUp || forceBottom) body.scrollTop = body.scrollHeight;
      toBottomBtn.hidden = (body.scrollHeight - body.scrollTop - body.clientHeight) <= 200;
    } catch { /* ignore */ }
    // 最终消息可能还在路上（广播先到）；补一次刷新让正式消息接替
    if (!loading) scheduleRefresh();
  }
  function requestStreamFinish() {
    if (!streamState.text) { clearStream(); return; }
    streamFinalSeen = true;
    const total = streamChars().length;
    if (streamShownCount >= total) { finishStreamAfterReveal(); return; }
    ensureRevealTimer();
  }
  function stepReveal() {
    if (!streamState.text) { clearStream(); return; }
    const total = streamChars().length;
    if (streamShownCount >= total) {
      stopRevealTimer();
      if (streamFinalSeen) finishStreamAfterReveal();
      return;
    }
    const atBottom = (body.scrollHeight - body.scrollTop - body.clientHeight) <= 160;
    const remaining = total - streamShownCount;
    // 每 26ms 至少 2 字（约 77 字/秒）；长文本按 remaining/150 加速，最多约 3.9 秒把积压放完
    streamShownCount = Math.min(total, streamShownCount + streamRevealStep(remaining));
    ensureStreamBubble();
    if (atBottom && (!userScrolledUp || forceBottom)) {
      body.scrollTop = body.scrollHeight;
      forceBottom = false;
    }
    toBottomBtn.hidden = (body.scrollHeight - body.scrollTop - body.clientHeight) <= 200;
    if (streamShownCount >= total) {
      stopRevealTimer();
      if (streamFinalSeen) finishStreamAfterReveal();
    }
  }
  function ensureRevealTimer() {
    if (streamRevealTimer) return;
    streamRevealTimer = setInterval(stepReveal, 26);
  }
  function handleStreamPayload(d) {
    if (!d || typeof d !== 'object') return;
    if (String(d.sessionId ?? '') !== String(id)) return;
    if (d.kind !== 'text') return;
    if (typeof d.text !== 'string' || !d.text.length) return;
    const atBottom = (body.scrollHeight - body.scrollTop - body.clientHeight) <= 160;
    if (streamBaseSeq === null) {
      let maxSeq = 0;
      try { for (const k of msgMap.keys()) { const n = Number(k); if (Number.isFinite(n) && n > maxSeq) maxSeq = n; } } catch { /* ignore */ }
      streamBaseSeq = maxSeq;
    }
    streamState = applyStreamDelta(streamState, d);
    streamFinalSeen = false;
    ensureStreamBubble();
    ensureRevealTimer();
    if (atBottom && (!userScrolledUp || forceBottom)) {
      body.scrollTop = body.scrollHeight;
      forceBottom = false;
    }
    toBottomBtn.hidden = (body.scrollHeight - body.scrollTop - body.clientHeight) <= 200;
  }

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
        if (isStreamHiddenMessage(m)) { i += 1; continue; }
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
    // 重建消息列表后把仍在流式的气泡重新挂到最底部（只重挂/改文本，不重绘整列表）
    if (container === body) {
      if (streamBubbleEl && streamBubbleEl.parentNode !== body) streamBubbleEl = null;
      ensureStreamBubble();
    }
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
    clearStream();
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
      // 0.13.0：最终 assistant 消息已落盘（或会话已不运行）→ 清掉流式气泡，让最终消息（Markdown 渲染）接替，不重复显示
      if (added.some((m) => m && m.role === 'assistant') || (!runningNow && streamState.text)) requestStreamFinish();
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
    if (!d) return;
    // 当前会话的最终消息/一轮结束 → 进入「等流式显示追上再交棒」；detail 只刷新，不打断流式
    if (d.sessionId && d.sessionId === id && (d.type === 'assistant/message' || d.type === 'turn/end')) {
      requestStreamFinish();
    }
    if (!d.sessionId || d.sessionId === id || d.type === 'pending') scheduleRefresh();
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
        app.replaceChildren(el('div', 'empty', '登录已失效，请用助手给的新链接重新打开。'));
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
            if (cls.kind !== 'decrypt' && cls.kind !== 'decrypt_stream') {
              // 0.10.0 P1-1：E2EE 模式下 change/stream 帧必须是 {e2e:'v1:...'} 信封；不明文兼容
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
            if (cls.kind === 'decrypt_stream' || evt.event === 'stream') handleStreamPayload(d);
            else if (evt.event === 'change' || evt.event === 'message' || !evt.event) handleSseChangePayload(d);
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
      // 0.13.0 Phase F：逐 token 文本流帧（明文 EventSource 模式）
      sse.addEventListener('stream', (ev) => {
        let d = null;
        try { d = JSON.parse(ev.data); } catch { return; }
        handleStreamPayload(d);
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

// ───────────────────────── 工作区文件（浏览/下载 + full 权限上传） ─────────────────────────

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
  titleWrap.append(el('h1', null, '文件'));
  const subEl = el('div', 'sub', '可浏览/下载；上传/重命名/删除需 full 权限');
  titleWrap.append(subEl);
  head.append(back, titleWrap);

  const body = el('div', 'files-body');
  const bar = el('div', 'files-bar');
  const rootWrap = el('div', 'files-root');
  const upBtn = el('button', 'iconbtn', '↑ 上级');
  upBtn.type = 'button';
  upBtn.disabled = true;
  const uploadBtn = el('button', 'iconbtn', '⬆ 上传文件');
  uploadBtn.type = 'button';
  uploadBtn.hidden = true;
  uploadBtn.title = '上传文件到当前目录（需要 full 权限；≤256KB 直传，更大分片上传，默认上限 64MB）';
  const uploadInput = document.createElement('input');
  uploadInput.type = 'file';
  uploadInput.style.display = 'none';
  const pathEl = el('div', 'files-path', '');
  const statusEl = el('div', 'files-status', '');
  statusEl.hidden = true;
  const listWrap = el('div', 'files-list');
  bar.append(rootWrap, upBtn, uploadBtn);
  body.append(bar, pathEl, statusEl, listWrap, uploadInput);
  page.append(head, body);
  app.replaceChildren(page);

  const state = { roots: [], rootId: '', path: '', canUpload: false };
  let loading = false;
  let uploading = false;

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
      const row = el('div', 'files-item');
      const main = el('button', 'files-main');
      main.type = 'button';
      const icon = el('span', 'files-ico', ent.type === 'dir' ? '📁' : '📄');
      const name = el('span', 'files-name', ent.name);
      const meta = el('span', 'files-meta', ent.type === 'dir' ? '' : formatSize(ent.size));
      main.append(icon, name, meta);
      if (ent.type === 'dir') {
        main.addEventListener('click', () => {
          state.path = joinRelPath(state.path, ent.name);
          renderPath();
          loadList();
        });
      } else {
        main.addEventListener('click', () => { downloadFile(ent.name, ent.size); });
      }
      row.append(main);
      if (state.canUpload) {
        const actions = el('div', 'files-actions');
        const renameBtn = el('button', 'files-act', '✎');
        renameBtn.type = 'button';
        renameBtn.title = '重命名';
        renameBtn.setAttribute('aria-label', '重命名 ' + ent.name);
        renameBtn.addEventListener('click', (ev) => { ev.stopPropagation(); renameEntry(ent); });
        const delBtn = el('button', 'files-act', '🗑');
        delBtn.type = 'button';
        delBtn.title = '删除';
        delBtn.setAttribute('aria-label', '删除 ' + ent.name);
        delBtn.addEventListener('click', (ev) => { ev.stopPropagation(); deleteEntry(ent); });
        actions.append(renameBtn, delBtn);
        row.append(actions);
      }
      listWrap.append(row);
    }
  }
  async function renameEntry(ent) {
    const input = window.prompt('重命名', ent.name);
    if (input === null) return;
    const newName = String(input).trim();
    if (!newName) return;
    if (newName === ent.name) return;
    const rel = joinRelPath(state.path, ent.name);
    try {
      await api('/api/files/rename', {
        method: 'POST',
        body: JSON.stringify({ root: state.rootId, path: rel, newName }),
      });
      toast('已重命名');
      loadList();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      setStatus('重命名失败：' + msg, true);
      toast('重命名失败：' + msg);
    }
  }
  async function deleteEntry(ent) {
    if (!window.confirm('删除「' + ent.name + '」？此操作不可撤销。')) return;
    const rel = joinRelPath(state.path, ent.name);
    try {
      await api('/api/files/delete', {
        method: 'POST',
        body: JSON.stringify({ root: state.rootId, path: rel }),
      });
      toast('已删除');
      loadList();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      setStatus('删除失败：' + msg, true);
      toast('删除失败：' + msg);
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
  function saveBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1500);
  }
  async function downloadFileChunked(name, rel, total) {
    const parts = [];
    let mime = '';
    let filename = name;
    let received = 0;
    let expectedTotal = total;
    setStatus('下载中：' + name + '（已下 ' + formatMb(0) + '/' + formatMb(expectedTotal) + ' MB）', false);
    try {
      for (;;) {
        const r = await api('/api/files/read-slice?root=' + encodeURIComponent(state.rootId) + '&path=' + encodeURIComponent(rel) + '&offset=' + received + '&limit=' + DOWNLOAD_CHUNK_BYTES, { timeoutMs: 60000 });
        if (!mime && r.mime) mime = r.mime;
        if (r.name) filename = r.name;
        const serverSize = Number(r.size);
        if (Number.isFinite(serverSize) && serverSize >= 0) expectedTotal = serverSize;
        const bin = atob(String(r.base64 || ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const got = bytes.length;
        if (got > 0) parts.push(bytes);
        received += got;
        setStatus('下载中：' + name + '（已下 ' + formatMb(received) + '/' + formatMb(expectedTotal) + ' MB）', false);
        if (r.done === true || received >= expectedTotal) break;
        if (got === 0 || !(Number(r.length) > 0)) throw new Error('分片读取异常：返回空片但未完成');
      }
      if (received !== expectedTotal) throw new Error('下载不完整（' + formatMb(received) + '/' + formatMb(expectedTotal) + ' MB）');
      const blob = new Blob(parts, { type: mime || 'application/octet-stream' });
      saveBlobDownload(blob, filename);
      setStatus('', false);
      toast('已开始下载：' + filename);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      setStatus('下载失败：' + msg, true);
      toast('下载失败：' + msg);
    }
  }
  async function downloadFile(name, size) {
    const rel = joinRelPath(state.path, name);
    const total = Number(size);
    if (Number.isFinite(total) && total > UPLOAD_MAX_BYTES) {
      await downloadFileChunked(name, rel, total);
      return;
    }
    setStatus('下载中：' + name, false);
    try {
      const r = await api('/api/files/read?root=' + encodeURIComponent(state.rootId) + '&path=' + encodeURIComponent(rel), { timeoutMs: 30000 });
      const bin = atob(String(r.base64 || ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: r.mime || 'application/octet-stream' });
      saveBlobDownload(blob, r.name || name);
      setStatus('', false);
      toast('已开始下载：' + (r.name || name));
    } catch (e) {
      setStatus('下载失败：' + e.message, true);
      toast('下载失败：' + e.message);
    }
  }

  function readBlobBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.onload = () => {
        const raw = String(fr.result || '');
        const comma = raw.indexOf(',');
        resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
      };
      fr.readAsDataURL(blob);
    });
  }
  function setUploading(on) {
    uploading = on;
    uploadBtn.disabled = on || !state.canUpload;
    uploadBtn.textContent = on ? '上传中…' : '⬆ 上传文件';
  }
  function applyPermission() {
    uploadBtn.hidden = !state.canUpload;
    uploadBtn.disabled = uploading || !state.canUpload;
    subEl.textContent = state.canUpload
      ? '可浏览/下载/上传/重命名/删除；≤256KB 直传，更大分片上传（默认上限 64MB）'
      : '可浏览/下载；上传/重命名/删除需 full 权限';
  }
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  // 0.13.4 Phase H3：≤4MB 直传失败且可重试（网络/超时/5xx）时自动重试 1 次（等待 800ms）；
  // 409 冲突不在此重试（交给上层覆盖确认逻辑）。
  async function handleUploadFile(f, rootId, dirPath, overwrite = false) {
    const pathRel = uploadRelPath(dirPath, f.name);
    const body = JSON.stringify({ root: rootId, path: pathRel, dataBase64: await readBlobBase64(f), overwrite: overwrite === true });
    try {
      return await api('/api/files/upload', { method: 'POST', timeoutMs: 120000, body });
    } catch (e) {
      if (!(e && e.retryable === true)) throw e;
      setStatus('上传中…网络中断，稍后重试（第 1 次）', false);
      await sleep(800);
      return api('/api/files/upload', { method: 'POST', timeoutMs: 120000, body });
    }
  }
  function formatMb(n) {
    return (Number(n) / (1024 * 1024)).toFixed(1);
  }
  // 0.13.5 Phase H4：单次分片发送（不含状态核对/重试）。由 runAdaptiveChunkedUpload 循环统一处理。
  async function uploadChunkOnce(uploadId, index, dataBase64) {
    const r = await api('/api/files/upload/chunk', {
      method: 'POST',
      timeoutMs: 60000,
      body: JSON.stringify({ uploadId, index, dataBase64 }),
    });
    return { ok: true, nextIndex: Number(r?.nextIndex), received: Number(r?.received) };
  }
  // 0.13.5 Phase H4：查上传会话状态（校准偏移/序号，timeoutMs 15000）。
  async function fetchUploadStatus(uploadId) {
    return api('/api/files/upload/status', {
      method: 'POST',
      timeoutMs: 15000,
      body: JSON.stringify({ uploadId }),
    });
  }
  // 0.13.5 发布前审计 P1-5：核心循环已抽到 public/ui-logic.js 的 runAdaptiveChunkedUpload（可注入依赖、Node 单测真跑）；
  // 这里仅保留 FileReader / api / abort / 进度文案 / finish 等薄封装：
  // - 起始 64KB（UPLOAD_CLIENT_CHUNK_BYTES），失败自动减半到 16KB（UPLOAD_CLIENT_CHUNK_MIN），
  //   连续成功 3 片后翻倍，最高 min(服务端 chunkSize, 256KB)（UPLOAD_CLIENT_CHUNK_MAX）；
  // - 每片独立重试预算最多 6 次，退避 500 * attempt ms；chunk timeoutMs 仍 60000；
  // - 失败后查 POST /api/files/upload/status（timeoutMs 15000）的规则见 ui-logic 注释；
  // - 不自己调 abort 的契约：任何失败（含 finish）在外层 catch 统一 abort。
  async function handleChunkedUploadOnce(f, rootId, dirPath, overwrite) {
    const pathRel = uploadRelPath(dirPath, f.name);
    const start = await api('/api/files/upload/start', {
      method: 'POST',
      timeoutMs: 30000,
      body: JSON.stringify({ root: rootId, path: pathRel, size: f.size, overwrite: overwrite === true }),
    });
    const uploadId = String(start?.uploadId || '');
    if (!uploadId) throw new Error('服务端未返回 uploadId');
    const serverChunk = Number(start?.chunkSize) > 0 ? Number(start.chunkSize) : UPLOAD_CHUNK_SIZE;
    const maxChunk = Math.min(serverChunk, UPLOAD_CLIENT_CHUNK_MAX);
    let offset = 0;
    let lastChunkBytes = Math.min(maxChunk, UPLOAD_CLIENT_CHUNK_BYTES);
    const progressText = () => '已传 ' + formatMb(Math.min(f.size, offset)) + '/' + formatMb(f.size) + ' MB';
    try {
      await runAdaptiveChunkedUpload({
        size: f.size,
        uploadId,
        initialChunkBytes: Math.min(maxChunk, UPLOAD_CLIENT_CHUNK_BYTES),
        minChunkBytes: UPLOAD_CLIENT_CHUNK_MIN,
        maxChunkBytes: maxChunk,
        sliceBase64: (off, len) => readBlobBase64(f.slice(off, off + len)),
        sendChunk: (index, dataBase64) => uploadChunkOnce(uploadId, index, dataBase64),
        fetchStatus: () => fetchUploadStatus(uploadId),
        onProgress: (p) => {
          offset = Number(p?.offset) || 0;
          if (Number(p?.chunkBytes) > 0) lastChunkBytes = Number(p.chunkBytes);
          if (p?.retrying) {
            setStatus('上传中…网络较慢，改用 ' + Math.round(Number(p.chunkBytes) / 1024) + 'KB 分片重试（第 ' + p.attempt + ' 次，已传 ' + formatMb(Math.min(f.size, offset)) + ' MB）', false);
          } else {
            setStatus('上传中…（已传 ' + formatMb(Math.min(f.size, offset)) + '/' + formatMb(f.size) + ' MB，分片 ' + Math.round(Number(p?.chunkBytes || lastChunkBytes) / 1024) + 'KB）', false);
          }
        },
        sleep,
      });
      return await api('/api/files/upload/finish', {
        method: 'POST',
        timeoutMs: 120000,
        body: JSON.stringify({ uploadId }),
      });
    } catch (e) {
      try {
        await api('/api/files/upload/abort', { method: 'POST', body: JSON.stringify({ uploadId }) });
      } catch { /* ignore */ }
      const baseMsg = e && e.message ? e.message : String(e);
      const status = Number(e?.status) || 0;
      const explicit = e?.code === 'upload_not_found' || e?.code === 'file_exists' || e?.code === 'cancelled' || (status >= 400 && status < 500 && status !== 408 && status !== 429);
      const slowNet = !explicit && (e?.retryable === true || status >= 500 || status === 0);
      const err = new Error(baseMsg + '（' + progressText() + '；分片 ' + Math.round(lastChunkBytes / 1024) + 'KB' + (slowNet ? '；网络较慢，可换 Wi‑Fi/Tailscale 直连后重试' : '') + '）');
      err.code = e?.code;
      err.status = e?.status;
      err.retryable = e?.retryable === true;
      err.slowNet = slowNet;
      throw err;
    }
  }
  async function uploadChunkedWithConflict(f, rootId, dirPath) {
    try {
      return await handleChunkedUploadOnce(f, rootId, dirPath, false);
    } catch (e) {
      // 只把 file_exists 当覆盖确认；分片序号冲突 409 upload_index 不是文件冲突
      if (!(e && (e.code === 'file_exists' || (e.status === 409 && e.code !== 'upload_index')))) throw e;
      if (!window.confirm('文件已存在，是否覆盖？')) {
        const err = new Error('cancelled');
        err.code = 'cancelled';
        throw err;
      }
      return handleChunkedUploadOnce(f, rootId, dirPath, true);
    }
  }
  async function uploadSelectedFile(f) {
    if (!f || uploading) return;
    const nameCheck = validateUploadName(f.name);
    if (!nameCheck.ok) {
      toast('文件名不合法：' + nameCheck.reason);
      try { uploadInput.value = ''; } catch { /* ignore */ }
      return;
    }
    if (f.size <= UPLOAD_DIRECT_MAX_BYTES) {
      const sizeCheck = checkUploadSize(f.size, UPLOAD_DIRECT_MAX_BYTES);
      if (!sizeCheck.ok) {
        toast(sizeCheck.reason);
        try { uploadInput.value = ''; } catch { /* ignore */ }
        return;
      }
    } else {
      const largeCheck = checkLargeUploadSize(f.size, UPLOAD_MAX_LARGE_BYTES);
      if (!largeCheck.ok) {
        toast('文件太大（分片上传上限 64MB）');
        try { uploadInput.value = ''; } catch { /* ignore */ }
        return;
      }
    }
    if (!state.canUpload) {
      toast('上传文件需要 full 权限');
      try { uploadInput.value = ''; } catch { /* ignore */ }
      return;
    }
    const rootId = state.rootId;
    const dirPath = state.path;
    setUploading(true);
    setStatus('上传中…', false);
    try {
      let r;
      if (f.size > UPLOAD_DIRECT_MAX_BYTES) {
        try {
          r = await uploadChunkedWithConflict(f, rootId, dirPath);
        } catch (e) {
          if (e && e.code === 'cancelled') { setStatus('已取消上传（文件已存在）', false); return; }
          throw e;
        }
      } else {
        try {
          r = await handleUploadFile(f, rootId, dirPath, false);
        } catch (e) {
          if (e && (e.status === 409 || e.code === 'file_exists')) {
            const yes = window.confirm('文件已存在，是否覆盖？');
            if (!yes) { setStatus('已取消上传（文件已存在）', false); return; }
            r = await handleUploadFile(f, rootId, dirPath, true);
          } else {
            throw e;
          }
        }
      }
      setStatus('', false);
      toast('已上传：' + (r?.name || f.name));
      loadList();
    } catch (e) {
      let msg = e && e.message ? e.message : String(e);
      const status = Number(e?.status) || 0;
      const explicit = e?.code === 'upload_not_found' || e?.code === 'file_exists' || e?.code === 'cancelled' || (status >= 400 && status < 500 && status !== 408 && status !== 429);
      if (!explicit && (e?.retryable === true || status >= 500 || status === 0) && !msg.includes('网络较慢，可换 Wi‑Fi/Tailscale 直连后重试')) {
        msg += '（网络较慢，可换 Wi‑Fi/Tailscale 直连后重试）';
      }
      setStatus('上传失败：' + msg, true);
      toast('上传失败：' + msg);
    } finally {
      setUploading(false);
      try { uploadInput.value = ''; } catch { /* ignore */ }
    }
  }
  uploadBtn.addEventListener('click', () => {
    if (uploading || !state.canUpload) return;
    uploadInput.click();
  });
  uploadInput.addEventListener('change', () => {
    const f = uploadInput.files && uploadInput.files[0];
    if (!f) { try { uploadInput.value = ''; } catch { /* ignore */ } return; }
    uploadSelectedFile(f);
  });

  async function init() {
    setStatus('读取中…', false);
    try {
      const r = await api('/api/files/roots');
      const roots = Array.isArray(r.roots) ? r.roots : [];
      state.roots = roots;
      try {
        const me = await api('/api/me');
        state.canUpload = me?.device?.permission === 'full';
      } catch { state.canUpload = false; }
      applyPermission();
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

function mountHosts() {
  stopTimer();
  stopSse();
  sessionLoadToken += 1;
  document.title = '主机 · 随身岸';
  // 从别的站点切换过来时 hash 带 ?h=<base64url>：合并进本地主机列表，然后清掉参数（不重复处理）
  try {
    const hash = location.hash || '';
    const qi = hash.indexOf('?');
    if (qi >= 0) {
      const params = new URLSearchParams(hash.slice(qi + 1));
      const h = params.get('h');
      if (h) {
        const dec = decodeHostsForTransfer(h);
        if (dec.ok) {
          let hosts = readHosts();
          for (const item of dec.hosts) {
            const r = addHost(hosts, item.name, item.url);
            if (r.ok) hosts = r.hosts;
          }
          saveHosts(hosts);
        }
      }
      try { history.replaceState(null, '', '#/hosts'); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const page = el('div', 'page');
  const head = el('div', 'page-head');
  const back = el('button', 'iconbtn', '‹ 返回');
  back.type = 'button';
  back.addEventListener('click', () => { location.hash = '#/'; });
  const titleWrap = el('div', 'head-main');
  titleWrap.append(el('h1', null, '主机'));
  titleWrap.append(el('div', 'sub', '多台 DSH 各自配对；切换只打开地址，不迁移 cookie/E2EE/本地置顶与排序'));
  head.append(back, titleWrap);

  const body = el('div', 'hosts-body');
  const cur = currentHostBase();
  const hostsNow = readHosts();
  const curSaved = hostsNow.find((h) => h.url === cur);

  const curCard = el('div', 'hosts-card');
  const curRow = el('div', 'hosts-row');
  const curMain = el('div', 'hosts-main');
  const curName = el('div', 'hosts-name');
  curName.append(el('span', null, curSaved ? curSaved.name : '当前主机'));
  curName.append(document.createTextNode(' '));
  curName.append(el('span', 'hosts-badge', '当前'));
  curMain.append(curName, el('div', 'hosts-url', cur));
  curRow.append(curMain);
  curCard.append(curRow);
  body.append(curCard);

  body.append(el('div', 'hosts-section-title', '已保存的主机'));
  const listWrap = el('div', 'hosts-list');
  body.append(listWrap);

  function switchTo(target, allHosts) {
    if (!target || !target.url || target.url === cur) return;
    const transfer = normalizeHosts([{ name: '当前主机', url: cur }, ...allHosts]);
    const enc = encodeHostsForTransfer(transfer);
    location.href = target.url + '/#/hosts?h=' + enc;
  }

  function renderHosts() {
    const list = readHosts();
    listWrap.replaceChildren();
    if (!list.length) {
      listWrap.append(el('div', 'empty', '还没有保存其他主机'));
      return;
    }
    for (const h of list) {
      const row = el('div', 'hosts-row');
      const main = el('div', 'hosts-main');
      main.append(el('div', 'hosts-name', h.name), el('div', 'hosts-url', h.url));
      const actions = el('div', 'hosts-actions');
      const isCur = h.url === cur;
      const swBtn = el('button', 'hosts-btn', isCur ? '当前' : '切换');
      swBtn.type = 'button';
      swBtn.disabled = isCur;
      if (!isCur) swBtn.addEventListener('click', () => { switchTo(h, list); });
      const delBtn = el('button', 'hosts-btn danger', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        saveHosts(removeHost(readHosts(), h.url));
        renderHosts();
      });
      actions.append(swBtn, delBtn);
      row.append(main, actions);
      listWrap.append(row);
    }
  }
  renderHosts();

  body.append(el('div', 'hosts-section-title', '添加主机'));
  const form = el('div', 'hosts-form');
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'hosts-input';
  nameInput.placeholder = '名字（可选）';
  nameInput.maxLength = 40;
  nameInput.setAttribute('aria-label', '主机名字');
  const urlInput = document.createElement('input');
  urlInput.type = 'url';
  urlInput.className = 'hosts-input';
  urlInput.placeholder = 'https://host.example 或 http://100.x.x.x:8795';
  urlInput.setAttribute('aria-label', '主机地址');
  urlInput.autocapitalize = 'off';
  urlInput.autocorrect = 'off';
  urlInput.spellcheck = false;
  const addBtn = el('button', 'hosts-add', '添加主机');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => {
    const r = addHost(readHosts(), nameInput.value, urlInput.value);
    if (!r.ok) { toast(r.reason || '地址不合法'); return; }
    saveHosts(r.hosts);
    nameInput.value = '';
    urlInput.value = '';
    renderHosts();
    toast('已添加主机');
  });
  form.append(nameInput, urlInput, addBtn);
  body.append(form);

  page.append(head, body);
  app.replaceChildren(page);
}

function route() {
  try { closeLightbox(); } catch { /* ignore */ }
  const hash = location.hash || '';
  if (hash === '#/hosts' || hash.startsWith('#/hosts?')) {
    mountHosts();
    return;
  }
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
