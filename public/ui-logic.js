// 手机 H5 的纯函数（可被 node --test 直接测，不依赖 DOM）

// 把一页消息合并进 map（seq -> 消息），返回这次真正新加的（按 seq 去重）。
// 客户端靠「新加的」而不是「整页里有没有」来判断哪些消息刚到达。
export function mergeMessageList(map, list) {
  const added = [];
  for (const m of list || []) {
    if (!m || typeof m.seq !== 'number') continue;
    if (!map.has(m.seq)) added.push(m);
    map.set(m.seq, m);
  }
  return added;
}

// 乐观回显消费：只按「这次新到的那条手机消息」一条条消费回显。
// 不能用「页内有没有同文本」判断（否则页里早就有「继续」「好」时会把新回显误删）。
export function pruneEchoes(pendingEcho, added) {
  if (!Array.isArray(pendingEcho) || !pendingEcho.length) return Array.isArray(pendingEcho) ? pendingEcho : [];
  if (!Array.isArray(added) || !added.length) return pendingEcho.slice();
  const out = pendingEcho.slice();
  for (const m of added) {
    if (!m || m.role !== 'user') continue;
    if (m.origin && m.origin !== 'mobile') continue;
    const t = String(m.text || '').trim();
    const idx = out.findIndex((e) => String(e.text || '').trim() === t);
    if (idx >= 0) out.splice(idx, 1);
  }
  return out;
}

// ── 文件页纯函数（0.7.0 Phase B，可单测）──
export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return Math.round(n) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let idx = 0;
  while (v >= 1024 && idx < units.length - 1) { v /= 1024; idx += 1; }
  const fixed = v >= 100 ? Math.round(v).toString() : (v >= 10 ? v.toFixed(1) : v.toFixed(2));
  return fixed.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1') + ' ' + units[idx];
}

export function joinRelPath(base, name) {
  const b = String(base || '').replace(/^\/+|\/+$/g, '');
  const n = String(name || '').replace(/^\/+|\/+$/g, '');
  if (!b) return n;
  if (!n) return b;
  return b + '/' + n;
}

export function parentRelPath(relPath) {
  const p = String(relPath || '').replace(/^\/+|\/+$/g, '');
  if (!p) return null;
  const at = p.lastIndexOf('/');
  return at < 0 ? '' : p.slice(0, at);
}

// ── 会话列表增强（0.8.0 Phase C1）：收藏 / 未读 / 排序 / 安装引导 ──
export function toggleFavorite(favs, id) {
  const sid = String(id || '');
  const list = Array.isArray(favs) ? favs.slice() : [];
  if (!sid) return list;
  const idx = list.indexOf(sid);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(sid);
  return list;
}

export function isUnread(session, lastSeen, currentId = '') {
  if (!session || typeof session !== 'object') return false;
  const sid = String(session.id || '');
  if (!sid) return false;
  if (currentId && sid === String(currentId)) return false;
  const updatedAt = Number(session.updatedAt);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  const seenRaw = lastSeen && typeof lastSeen === 'object' ? Number(lastSeen[sid]) : 0;
  const seen = Number.isFinite(seenRaw) ? seenRaw : 0;
  return updatedAt > seen;
}

export function sortWithFavorites(sessions, favs) {
  const list = Array.isArray(sessions) ? sessions.slice() : [];
  const set = new Set(Array.isArray(favs) ? favs.map((x) => String(x)) : []);
  const fav = [];
  const rest = [];
  for (const s of list) {
    if (s && set.has(String(s.id))) fav.push(s);
    else rest.push(s);
  }
  return [...fav, ...rest];
}

export function markSeen(lastSeen, id, now = Date.now()) {
  const sid = String(id || '');
  const out = lastSeen && typeof lastSeen === 'object' ? { ...lastSeen } : {};
  if (sid) out[sid] = Number(now);
  return out;
}

export function installTipText({ standalone = false, userAgent = '' } = {}) {
  if (standalone) return '';
  const ua = String(userAgent || '');
  if (/iphone|ipad|ipod/i.test(ua)) {
    return 'Safari 分享 → 添加到主屏幕，可像 App 一样打开并收通知';
  }
  return '菜单 → 安装应用';
}

// ── SSE 帧解析（0.9.0 Phase C2：E2EE 下用 fetch 读流，不再用 EventSource）──
// 纯函数：把一次 chunk 追加到 buffer，切出所有完整帧（空行分隔），剩余半帧放回 rest。
// 支持 CRLF / 裸 CR / LF；多行 data: 用 \n 连接；忽略注释（: 开头）与无 data 的帧（如 retry）。
export function parseSseFrame(frame) {
  let event = 'message';
  const dataLines = [];
  for (const line of String(frame || '').split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const idx = line.indexOf(':');
    const field = idx < 0 ? line : line.slice(0, idx);
    let value = idx < 0 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (!dataLines.length) return null;
  return { event, data: dataLines.join('\n') };
}

// ── E2EE 降级检测纯函数（0.10.0 P1-1，可单测）──
// 响应是否带 x-shore-e2e: 1 头（支持 Headers 实例或普通对象）。
export function isEncryptedResponse(headers) {
  if (!headers) return false;
  let v;
  if (typeof headers.get === 'function') v = headers.get('x-shore-e2e');
  else v = headers['x-shore-e2e'] ?? headers['X-Shore-E2e'];
  return String(v || '') === '1';
}

// E2EE 模式下分类响应（0.10.1 P1-F）：
//   'plain'          未启用 E2EE（保持旧明文行为）
//   'decrypt'        带 x-shore-e2e: 1 头，必须解信封（失败即报错）
//   'e2ee_required'  426：服务端要求加密，提示重新激活；不使用 body 数据
//   'unauthorized'   401 且缺头：明文登录失效控制响应，放行给 401 处理，不使用 body 数据
//   'conflict_plain' 409 且缺头：明文控制响应，允许调用方安全读 body 仅识别 e2ee_not_active；
//                    其它 409 由 decideApiResponse 判为降级失败，不把明文当业务数据
//   'downgrade'      其它缺头响应：视为可能被中间人降级
// ── 发图体积预检（0.11.0 P2，可单测）──
// 服务端附件/图片上限 8MB（原始字节）；base64 后约 ×4/3（≈11MB 字符）。
// 客户端在把 dataUrl 发出去之前先用真实 base64 长度估算原始字节，过大提前拒绝，不撞 16MB 请求体上限。
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const IMAGE_MAX_BASE64_CHARS = Math.ceil(IMAGE_MAX_BYTES / 3) * 4;
export function estimateImagePayload(dataUrl, fallbackSize = 0) {
  const s = String(dataUrl || '');
  const m = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]*)$/i.exec(s);
  if (!m) return { ok: false, reason: 'bad_format', bytes: 0, base64Chars: 0, maxBytes: IMAGE_MAX_BYTES, maxBase64Chars: IMAGE_MAX_BASE64_CHARS };
  const b64 = m[1].replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    return { ok: false, reason: 'bad_base64', bytes: 0, base64Chars: b64.length, maxBytes: IMAGE_MAX_BYTES, maxBase64Chars: IMAGE_MAX_BASE64_CHARS };
  }
  let pad = 0;
  if (b64.endsWith('==')) pad = 2;
  else if (b64.endsWith('=')) pad = 1;
  const bytes = Math.floor((b64.length * 3) / 4) - pad;
  // 0.11.1 P3-3：reported 以 base64 解码后的真实字节数为准（fallbackSize 仅作解析失败时的兜底，
  // 以及独立的超限安全边界；旧实现把含 data URL 前缀的估算值当 reported，会偏大 ~17B 误拒恰好 8MB 的图）。
  const fallback = Number(fallbackSize) > 0 ? Number(fallbackSize) : 0;
  const reported = Number.isFinite(bytes) && bytes >= 0 ? bytes : fallback;
  const tooLarge = reported > IMAGE_MAX_BYTES || b64.length > IMAGE_MAX_BASE64_CHARS || fallback > IMAGE_MAX_BYTES;
  return {
    ok: !tooLarge,
    reason: tooLarge ? 'too_large' : '',
    bytes,
    reported,
    base64Chars: b64.length,
    maxBytes: IMAGE_MAX_BYTES,
    maxBase64Chars: IMAGE_MAX_BASE64_CHARS,
  };
}

export function classifyE2eResponse({ e2eOn = false, status = 0, hasE2eHeader = false } = {}) {
  if (!e2eOn) return 'plain';
  if (hasE2eHeader) return 'decrypt';
  const s = Number(status);
  if (s === 426) return 'e2ee_required';
  if (s === 401) return 'unauthorized';
  if (s === 409) return 'conflict_plain';
  return 'downgrade';
}

// 结合 409 明文 body 的 error 做最终决策（0.10.1 P1-F，供 api() 使用，可纯函数单测）：
// 只有 error === 'e2ee_not_active' 才放行切回明文；其它 409（或 body 读不出 error）一律按降级失败。
export function decideApiResponse({ e2eOn = false, status = 0, hasE2eHeader = false, bodyError } = {}) {
  const action = classifyE2eResponse({ e2eOn, status, hasE2eHeader });
  if (action !== 'conflict_plain') return action;
  return bodyError === 'e2ee_not_active' ? 'e2ee_not_active' : 'downgrade';
}

// ── E2EE SSE 帧分类（0.11.1 P2-1，可单测）──
// 服务端 SSE 允许的明文控制帧只有 ping 与 close（均不含业务数据）：
//   'ping'          心跳，忽略
//   'control_close' 服务端主动结束连接（满员驱逐/寿命到期），客户端静默结束循环并重连，不弹降级
//   'decrypt'       change 帧，data 必须带 {e2e:'v1:...'} 信封（P1-1：缺信封/非信封一律按降级失败）
//   'downgrade'     其它无信封/坏 JSON 帧 → 可能被中间人降级
export function classifySseFrame(frame) {
  let ev = frame;
  if (typeof frame === 'string') ev = parseSseFrame(frame);
  if (!ev || typeof ev !== 'object') return { kind: 'downgrade', frame: null };
  const event = String(ev.event ?? '');
  if (event === 'ping') return { kind: 'ping', frame: ev };
  if (event === 'close') return { kind: 'control_close', frame: ev };
  let msg = null;
  try { msg = JSON.parse(String(ev.data ?? '')); } catch { msg = null; }
  if (msg && typeof msg === 'object' && typeof msg.e2e === 'string' && /^v1:[A-Za-z0-9_-]+$/.test(msg.e2e)) {
    return { kind: 'decrypt', envelope: msg.e2e, frame: ev };
  }
  return { kind: 'downgrade', frame: ev };
}

export function parseSseChunk(buffer, chunk = '') {
  let buf = String(buffer || '') + String(chunk || '');
  // 末尾孤立的 \r 可能是被 chunk 切开的 \r\n：先留着，下个 chunk 拼起来再统一换行
  let tail = '';
  if (buf.endsWith('\r')) { tail = '\r'; buf = buf.slice(0, -1); }
  buf = buf.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const parts = buf.split('\n\n');
  const rest = (parts.pop() ?? '') + tail;
  const events = [];
  for (const frame of parts) {
    const ev = parseSseFrame(frame);
    if (ev) events.push(ev);
  }
  return { events, rest };
}
