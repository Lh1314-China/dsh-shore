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

// ── 会话列表增强（0.8.0 Phase C1）：本地置顶（原收藏）/ 未读 / 排序 / 安装引导 ──
// 0.13.2 起 shore_favs 语义为「手机本地置顶 id 列表」；toggleFavorite 保留旧名兼容旧测试。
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

// 兼容旧测试/旧调用：sortWithFavorites 语义仍是「本地置顶（原收藏）排前、两组内保持原顺序」。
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

// ── 会话分区 / 手机本地置顶 / 本地排序（0.13.2 Phase G，可单测）──
// togglePin 是「手机本地置顶」的显式别名（与 toggleFavorite 等价，旧收藏数据自动成为手机置顶）。
export function togglePin(pins, id) {
  const sid = String(id || '');
  const list = Array.isArray(pins) ? pins.slice() : [];
  if (!sid) return list;
  const idx = list.indexOf(sid);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(sid);
  return list;
}

// shore_session_order_v1 的形状：{ [groupKey]: [sessionId...] }。
// 容错：非对象/数组 → {}；每组只收非空字符串 id、去重、保序；非数组值丢弃。
export function normalizeSessionOrders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of Object.keys(raw)) {
    const val = raw[key];
    if (!Array.isArray(val)) continue;
    const seen = new Set();
    const arr = [];
    for (const x of val) {
      if (typeof x !== 'string' || !x) continue;
      if (seen.has(x)) continue;
      seen.add(x);
      arr.push(x);
    }
    out[String(key)] = arr;
  }
  return out;
}

function sessionTime(s) {
  const n = Number(s?.updatedAt);
  return Number.isFinite(n) ? n : 0;
}

// 同一分区内的默认顺序：updatedAt desc，相同按 id 升序（字符串比较）。
function compareDefaultSession(a, b) {
  const at = sessionTime(a);
  const bt = sessionTime(b);
  if (at !== bt) return bt - at;
  const aid = String(a?.id ?? '');
  const bid = String(b?.id ?? '');
  if (aid === bid) return 0;
  return aid < bid ? -1 : 1;
}

function basenameOfPath(p) {
  if (!p) return '';
  return String(p).split(/[\\/]/).filter(Boolean).pop() || '';
}

function sectionTitle(group, key) {
  if (key === '') return '未分组';
  const t = typeof group?.title === 'string' ? group.title.trim() : '';
  if (t) return t;
  const base = basenameOfPath(group?.path);
  if (base) return base;
  const p = typeof group?.path === 'string' ? group.path.trim() : '';
  if (p) return p;
  return '未命名工作区';
}

// 按本地保存顺序（若该分区有）排列某个分区的会话：
//   - 保存顺序里出现的 id 按保存索引排前面；
//   - 不在保存顺序里的新 id 按 updatedAt desc、id asc 追加到末尾；
//   - 无保存顺序 → 全部按 updatedAt desc、id asc。
function orderPartition(list, savedOrder) {
  const base = list.slice();
  const saved = Array.isArray(savedOrder) ? savedOrder : [];
  if (!saved.length) return base.sort(compareDefaultSession);
  const savedIndex = new Map();
  saved.forEach((id, i) => {
    const sid = String(id);
    if (!savedIndex.has(sid)) savedIndex.set(sid, i);
  });
  const inSaved = [];
  const fresh = [];
  for (const s of base) {
    if (savedIndex.has(String(s.id))) inSaved.push(s);
    else fresh.push(s);
  }
  inSaved.sort((a, b) => savedIndex.get(String(a.id)) - savedIndex.get(String(b.id)));
  fresh.sort(compareDefaultSession);
  return [...inSaved, ...fresh];
}

// 纯函数：把服务端 sessions/groups 组装成手机列表分区。
//   - 分区顺序同 groups；空分区保留；无有效 groups 时退化为单个「未分组」分区（按默认顺序排）；
//   - 置顶分区 = DSH pinned（session.pinned === true） ∪ 手机本地置顶（localPins）；
//   - 两个分区内：若该分区有本地保存顺序则按保存顺序（新 id 追加末尾），否则 updatedAt desc、id asc；
//   - 返回 [{ key, title, path, sessions, pinnedIds, count }]。
export function buildSessionSections(sessions, groups, localPins, orders) {
  const pinSet = new Set((Array.isArray(localPins) ? localPins : []).map((x) => String(x)));
  const orderMap = normalizeSessionOrders(orders);
  const seen = new Set();
  const list = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.id ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push({ ...s, id });
  }
  const byId = new Map(list.map((s) => [s.id, s]));
  const validGroups = Array.isArray(groups)
    ? groups.filter((g) => g && typeof g === 'object' && (typeof g.id === 'string' || typeof g.id === 'number'))
    : [];
  const normalizedGroups = validGroups.length
    ? validGroups.map((g) => ({
      key: String(g.id ?? ''),
      group: g,
      sessionIds: Array.isArray(g.sessionIds) ? g.sessionIds.map((x) => String(x)) : [],
    }))
    : [{ key: '', group: { id: '', title: '', path: '' }, sessionIds: [] }];

  // 会话归属：先按 group.sessionIds（第一个包含它的分区），再按 session.workspaceId 匹配；剩下的进未分组。
  const assignment = new Map(); // key index -> session[]
  normalizedGroups.forEach((_, idx) => assignment.set(idx, []));
  const used = new Set();
  normalizedGroups.forEach((g, idx) => {
    for (const sid of g.sessionIds) {
      if (used.has(sid) || !byId.has(sid)) continue;
      used.add(sid);
      assignment.get(idx).push(byId.get(sid));
    }
  });
  const orphan = [];
  for (const s of list) {
    if (used.has(s.id)) continue;
    const wsId = String(s.workspaceId ?? '');
    let idx = -1;
    if (wsId) idx = normalizedGroups.findIndex((g) => g.key === wsId);
    if (idx < 0) idx = normalizedGroups.findIndex((g) => g.key === '');
    if (idx >= 0) {
      used.add(s.id);
      assignment.get(idx).push(s);
    } else {
      orphan.push(s);
    }
  }
  // 有孤儿且没有未分组分区 → 末尾追加一个未分组分区
  if (orphan.length && !normalizedGroups.some((g) => g.key === '')) {
    normalizedGroups.push({ key: '', group: { id: '', title: '', path: '' }, sessionIds: [] });
    assignment.set(normalizedGroups.length - 1, orphan);
  }

  return normalizedGroups.map((g, idx) => {
    const key = g.key;
    const members = assignment.get(idx) || [];
    const pinned = [];
    const normal = [];
    for (const s of members) {
      if (s.pinned === true || pinSet.has(String(s.id))) pinned.push(s);
      else normal.push(s);
    }
    const savedOrder = orderMap[key];
    const orderedPinned = orderPartition(pinned, savedOrder);
    const orderedNormal = orderPartition(normal, savedOrder);
    const ordered = [...orderedPinned, ...orderedNormal];
    return {
      key,
      title: sectionTitle(g.group, key),
      path: typeof g.group.path === 'string' ? g.group.path : '',
      sessions: ordered,
      pinnedIds: orderedPinned.map((s) => s.id),
      count: ordered.length,
    };
  });
}

// 纯函数：在分区内上移/下移一张卡片（dir: 'up' | 'down'），不跨置顶/普通分区。
// orderIds 是完整显示顺序；pinnedSet 是 Set 或 id 数组（该分区置顶 id）。
// 返回交换后的新数组（完整顺序，供保存）；非法/无邻居/跨分区返回 null；不修改入参。
export function moveSessionInPartition(orderIds, pinnedSet, id, dir) {
  if (!Array.isArray(orderIds)) return null;
  const sid = String(id ?? '');
  if (!sid) return null;
  let step = 0;
  if (dir === 'up' || dir === -1 || dir === '↑') step = -1;
  else if (dir === 'down' || dir === 1 || dir === '↓') step = 1;
  else return null;
  const idx = orderIds.findIndex((x) => String(x) === sid);
  if (idx < 0) return null;
  const target = idx + step;
  if (target < 0 || target >= orderIds.length) return null;
  let pins;
  if (pinnedSet instanceof Set) pins = new Set([...pinnedSet].map((x) => String(x)));
  else if (Array.isArray(pinnedSet)) pins = new Set(pinnedSet.map((x) => String(x)));
  else pins = new Set();
  const aPinned = pins.has(sid);
  const bPinned = pins.has(String(orderIds[target]));
  if (aPinned !== bPinned) return null; // 不允许跨分区（置顶永远在普通前）
  const out = orderIds.slice();
  const tmp = out[idx];
  out[idx] = out[target];
  out[target] = tmp;
  return out;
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

// 0.13.5 发布前审计 P1-7：读取 x-shore-e2ee-error 头（解密失败的明文控制响应用，兼容 Headers/普通对象）。
export function getE2eeErrorHeader(headers) {
  if (!headers) return '';
  let v;
  if (typeof headers.get === 'function') v = headers.get('x-shore-e2ee-error');
  else v = headers['x-shore-e2ee-error'] ?? headers['X-Shore-E2ee-Error'];
  return String(v || '').toLowerCase();
}

// E2EE 模式下分类响应（0.10.1 P1-F）：
//   'plain'          未启用 E2EE（保持旧明文行为）
//   'decrypt'        带 x-shore-e2e: 1 头，必须解信封（失败即报错）
//   'e2ee_required'  426：服务端要求加密，提示重新激活；不使用 body 数据
//   'unauthorized'   401 且缺头：明文登录失效控制响应，放行给 401 处理，不使用 body 数据
//   'conflict_plain' 409 且缺头：明文控制响应，允许调用方安全读 body 仅识别 e2ee_not_active；
//                    其它 409 由 decideApiResponse 判为降级失败，不把明文当业务数据
//   'e2ee_bad'       400 且缺头但带 x-shore-e2ee-error: bad：服务端解密失败（口令不对/请求被改）的
//                    明文控制响应，不是降级、也不是业务数据（0.13.5 发布前审计 P1-7）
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

export function classifyE2eResponse({ e2eOn = false, status = 0, hasE2eHeader = false, e2eeErrorHeader = '' } = {}) {
  if (!e2eOn) return 'plain';
  if (hasE2eHeader) return 'decrypt';
  const s = Number(status);
  if (s === 426) return 'e2ee_required';
  if (s === 401) return 'unauthorized';
  if (s === 409) return 'conflict_plain';
  if (s === 400 && String(e2eeErrorHeader || '').toLowerCase() === 'bad') return 'e2ee_bad';
  return 'downgrade';
}

// 结合 409 明文 body 的 error 做最终决策（0.10.1 P1-F，供 api() 使用，可纯函数单测）：
// 只有 error === 'e2ee_not_active' 才放行切回明文；其它 409（或 body 读不出 error）一律按降级失败。
export function decideApiResponse({ e2eOn = false, status = 0, hasE2eHeader = false, e2eeErrorHeader = '', bodyError } = {}) {
  const action = classifyE2eResponse({ e2eOn, status, hasE2eHeader, e2eeErrorHeader });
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
    if (event === 'stream') return { kind: 'decrypt_stream', envelope: msg.e2e, frame: ev };
    return { kind: 'decrypt', envelope: msg.e2e, frame: ev };
  }
  return { kind: 'downgrade', frame: ev };
}

// ── 逐 token 文本流（0.13.0 Phase F，可单测）──
export const STREAM_MAX_CHARS = 200000;

export function streamKey(turn, step) {
  return `${turn === undefined || turn === null ? '' : turn}:${step === undefined || step === null ? '' : step}`;
}

export function createStreamState() {
  return { key: '', turn: null, step: null, text: '' };
}

// 0.13.1：客户端打字机节流每拍（26ms）显示多少字：至少 2 字，长文本按剩余量加速（约 150 拍放完积压）
export function streamRevealStep(remaining) {
  const n = Number(remaining);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(2, Math.ceil(n / 150));
}

// 收到 { sessionId, turn, step, kind:'text', text } 的 stream 帧：
//   - kind 必须为 'text'，text 必须是非空字符串；其它返回原状态（不改）
//   - turn/step 变化（key 不同）→ 重新开始一段（清空旧文本）
//   - 同 key → 追加；超过 maxChars（默认 200000）截断保留尾部（最新文本）
// 返回新对象，不修改入参。
export function applyStreamDelta(state, evt, maxChars = STREAM_MAX_CHARS) {
  const base = state && typeof state === 'object' ? state : createStreamState();
  if (!evt || typeof evt !== 'object') return base;
  if (evt.kind !== 'text') return base;
  if (typeof evt.text !== 'string' || evt.text.length === 0) return base;
  const turn = evt.turn === undefined ? null : evt.turn;
  const step = evt.step === undefined ? null : evt.step;
  const key = streamKey(turn, step);
  const limit = Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : STREAM_MAX_CHARS;
  const prevText = base.key === key && typeof base.text === 'string' ? base.text : '';
  let text = prevText + evt.text;
  if (text.length > limit) text = text.slice(text.length - limit);
  return { key, turn, step, text };
}

// ── 工作区文件上传纯函数（0.13.0 Phase F，可单测）──
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
const UPLOAD_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// 与服务端一致的本地文件名校验（提前在手机端拒绝非法名，避免白跑一趟上传）
export function validateUploadName(name) {
  const s = typeof name === 'string' ? name : '';
  if (!s || !s.trim()) return { ok: false, reason: '文件名不能为空' };
  if (s.length > 255) return { ok: false, reason: '文件名太长（上限 255）' };
  if (/[\\/]/.test(s)) return { ok: false, reason: '文件名不能包含路径分隔符' };
  if (/[<>:"|?*]/.test(s)) return { ok: false, reason: '文件名包含非法字符（<>:"|?*）' };
  if (/[\u0000-\u001f\u007f]/.test(s)) return { ok: false, reason: '文件名包含控制字符' };
  if (/[. ]$/.test(s)) return { ok: false, reason: '文件名不能以点或空格结尾' };
  if (s === '.' || s === '..') return { ok: false, reason: '文件名不合法' };
  const base = s.split('.')[0].trim();
  if (UPLOAD_RESERVED_RE.test(base)) return { ok: false, reason: '文件名使用了系统保留名' };
  return { ok: true, reason: '' };
}

export function checkUploadSize(bytes, maxBytes = UPLOAD_MAX_BYTES) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return { ok: false, reason: '文件大小未知' };
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : UPLOAD_MAX_BYTES;
  if (n > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    return { ok: false, reason: `文件太大（上限 ${mb}MB）` };
  }
  return { ok: true, reason: '' };
}

export function uploadRelPath(base, name) {
  return joinRelPath(base, name);
}

// 0.13.3 Phase H：大文件分片上传（默认上限 64MB；服务端单请求上限 2MB 原始字节）
export const UPLOAD_MAX_LARGE_BYTES = 64 * 1024 * 1024;
export const UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024;
// 0.13.5 Phase H4：手机慢网/中途断流——客户端起始 64KB，失败自动减半到 16KB，连续成功 3 片后翻倍到 256KB；
// 服务端单请求上限保持 UPLOAD_CHUNK_SIZE（2MB）不变。
export const UPLOAD_CLIENT_CHUNK_BYTES = 64 * 1024;
export const UPLOAD_CLIENT_CHUNK_MIN = 16 * 1024;
export const UPLOAD_CLIENT_CHUNK_MAX = 256 * 1024;
// >256KB 的文件全部走分片上传（旧 ≤4MB 直传在慢网一断全废）；UPLOAD_MAX_BYTES 保留给读取阈值/旧语义。
export const UPLOAD_DIRECT_MAX_BYTES = 256 * 1024;
// 0.13.3 Phase H2：大文件分片下载（每次最多 2MB 原始字节）
export const DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

// 0.13.5 Phase H4：自适应分片大小的纯函数（不修改入参）。
// - 先夹到 [UPLOAD_CLIENT_CHUNK_MIN, UPLOAD_CLIENT_CHUNK_MAX]（非法 current 用起始 64KB）；
// - ok === false → max(MIN, floor(current/2))（失败减半，最低 16KB）；
// - ok === true 且 consecutiveOk >= 3 → min(MAX, current*2)（连续成功 3 片才放大，最高 256KB）；
// - 否则保持不变。
export function adaptiveChunkBytes(current, { ok, consecutiveOk = 0 } = {}) {
  const valid = typeof current === 'number' && Number.isFinite(current) && current > 0;
  let n = valid ? Math.floor(current) : UPLOAD_CLIENT_CHUNK_BYTES;
  if (n < UPLOAD_CLIENT_CHUNK_MIN) n = UPLOAD_CLIENT_CHUNK_MIN;
  if (n > UPLOAD_CLIENT_CHUNK_MAX) n = UPLOAD_CLIENT_CHUNK_MAX;
  if (ok === false) return Math.max(UPLOAD_CLIENT_CHUNK_MIN, Math.floor(n / 2));
  if (ok === true && Number(consecutiveOk) >= 3) return Math.min(UPLOAD_CLIENT_CHUNK_MAX, n * 2);
  return n;
}

// 0.13.4 Phase H3：分片失败后（已查过 status）的重试决策纯函数。
// 入参：
//   attempt          当前失败的尝试序号（1 起；1 次正常 + 3 次重试 = 最多 4 次）
//   maxAttempts      最多尝试次数（默认 4）
//   index            本次要发送的分片序号
//   statusNextIndex  status 返回的 nextIndex（未取到/失败传 null/undefined）
//   statusLost       status 返回 404（会话已失效：服务端重启/过期）→ 立即失败不重试
//   errorStatus      本次失败的错误状态码（网络层错误无 status → 0）
//   errorRetryable   本次失败是否标记 retryable
// 返回：
//   { action: 'received' }                             服务端已收到该片（nextIndex > index），不再重发
//   { action: 'retry', attempt, delayMs }              稍后重试同一 index（delayMs = 800 * attempt）
//   { action: 'fail', reason: 'session_lost'|'error' } 不可重试/次数用尽
export function decideUploadChunkRetry({ attempt, maxAttempts = 4, index, statusNextIndex = null, statusLost = false, errorStatus = 0, errorRetryable = false } = {}) {
  const ni = Number(statusNextIndex);
  if (!statusLost && statusNextIndex !== null && statusNextIndex !== undefined && Number.isFinite(ni) && ni > Number(index)) {
    return { action: 'received' };
  }
  if (statusLost) return { action: 'fail', reason: 'session_lost' };
  const att = Number(attempt) > 0 ? Math.floor(Number(attempt)) : 1;
  const max = Number(maxAttempts) > 0 ? Math.floor(Number(maxAttempts)) : 4;
  const retryable = errorRetryable === true || Number(errorStatus) >= 500 || Number(errorStatus) === 409;
  if (att < max && retryable) return { action: 'retry', attempt: att, delayMs: 800 * att };
  return { action: 'fail', reason: 'error' };
}

// 0.13.5 发布前审计 P1-5：把分片上传核心循环从 app.js 抽成可注入依赖的纯异步函数（可在 Node 下真跑单测）。
// 契约：
//   - 按字节 offset 循环切片：sliceBase64(offset, length) → base64 字符串；
//   - 成功：校验 sendChunk(index, data) 返回的 nextIndex === index+1 且 received === offset+len；
//     不一致查 fetchStatus() 校准（nextIndex <= index 抛「分片序号异常」）；
//     成功 1 片 consecutiveOk += 1，连续 3 片后按 adaptiveChunkBytes 放大（不超过 maxChunkBytes）。
//   - 失败：不可重试错误（400/413/401/403 等，由 isRetryableError 判定）直接抛；
//     可重试错误先查 fetchStatus()：404（或 fetchStatus 抛 status=404）→ 抛会话失效错误
//     （code='upload_not_found', status=404）；nextIndex > index → 视为服务端已收，按 status 追平 offset/index 不重发；
//     否则 attempt < maxAttempts → consecutiveOk=0，chunkBytes 按 adaptiveChunkBytes({ok:false}) 缩小，
//     onProgress({..., ok:false, retrying:true, attempt, chunkBytes}) 提示，sleep(500*attempt) 后按更小片重切同一 offset/index；
//     次数用尽抛最后错误。
//   - 不自己调用 abort/清理：由调用方（app.js）在外层 catch 里 abort；会话失效可注入 onStatusLost(err) 钩子。
// 返回 { uploaded: offset, chunks: index }。
export async function runAdaptiveChunkedUpload({
  size,
  uploadId = '',
  initialChunkBytes = UPLOAD_CLIENT_CHUNK_BYTES,
  minChunkBytes = UPLOAD_CLIENT_CHUNK_MIN,
  maxChunkBytes = UPLOAD_CLIENT_CHUNK_MAX,
  sliceBase64,
  sendChunk,
  fetchStatus,
  onProgress = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxAttempts = 6,
  adaptiveChunkBytes: adaptiveFn = adaptiveChunkBytes,
  isRetryableError = (e) => {
    const status = Number(e?.status) || 0;
    return e?.retryable === true || status === 0 || status >= 500 || status === 409;
  },
  onStatusLost = null,
} = {}) {
  const totalSize = Number(size);
  if (!Number.isFinite(totalSize) || totalSize < 0) throw new Error('文件大小不合法');
  const minChunk = Number(minChunkBytes) > 0 ? Math.floor(Number(minChunkBytes)) : UPLOAD_CLIENT_CHUNK_MIN;
  const maxLimitRaw = Number(maxChunkBytes) > 0 ? Math.floor(Number(maxChunkBytes)) : UPLOAD_CLIENT_CHUNK_MAX;
  const maxChunk = Math.max(minChunk, maxLimitRaw);
  const clampInitial = (v) => {
    const n = Number(v) > 0 ? Math.floor(Number(v)) : UPLOAD_CLIENT_CHUNK_BYTES;
    return Math.min(maxChunk, Math.max(minChunk, n));
  };
  const attemptsMax = Number(maxAttempts) > 0 ? Math.floor(Number(maxAttempts)) : 6;
  const sleepFn = typeof sleep === 'function' ? sleep : async () => {};
  const progressFn = typeof onProgress === 'function' ? onProgress : () => {};
  const adaptive = typeof adaptiveFn === 'function' ? adaptiveFn : adaptiveChunkBytes;

  let offset = 0;
  let index = 0;
  let chunkBytes = clampInitial(initialChunkBytes);
  let consecutiveOk = 0;

  const nextChunkBytes = (opts) => Math.min(maxChunk, Math.max(minChunk, adaptive(chunkBytes, opts)));
  const sessionLostError = () => {
    const err = new Error('上传会话已失效（服务端已重启或会话过期），请重新上传');
    err.status = 404;
    err.code = 'upload_not_found';
    return err;
  };
  const notifyLost = (err) => {
    try { if (typeof onStatusLost === 'function') onStatusLost(err); } catch { /* ignore */ }
  };

  while (offset < totalSize) {
    let advanced = false;
    let lastError = null;
    for (let attempt = 1; attempt <= attemptsMax; attempt += 1) {
      const len = Math.min(chunkBytes, totalSize - offset);
      const dataBase64 = await sliceBase64(offset, len);
      let r;
      try {
        r = await sendChunk(index, dataBase64);
      } catch (e) {
        lastError = e;
        if (!isRetryableError(e)) throw e;
        let st = null;
        let statusLost = false;
        try {
          st = await fetchStatus();
        } catch (se) {
          if (Number(se?.status) === 404) statusLost = true;
        }
        if (statusLost) {
          const err = sessionLostError();
          notifyLost(err);
          throw err;
        }
        if (st && Number(st?.nextIndex) > index) {
          // 服务端其实收到了（响应丢失）：按 status 追平 offset/index，不重发
          const stReceived = Number(st?.received);
          offset = Number.isFinite(stReceived) && stReceived > offset ? stReceived : offset + len;
          index = Number(st.nextIndex);
          consecutiveOk = 0;
          progressFn({ offset, size: totalSize, chunkBytes: len, nextChunkBytes: chunkBytes, ok: true, fromStatus: true });
          advanced = true;
          break;
        }
        if (attempt < attemptsMax) {
          consecutiveOk = 0;
          chunkBytes = nextChunkBytes({ ok: false, consecutiveOk: 0 });
          progressFn({ offset, size: totalSize, chunkBytes, ok: false, retrying: true, attempt });
          await sleepFn(500 * attempt);
          continue;
        }
        throw e;
      }
      const expectedOffset = offset + len;
      const nextIndex = Number(r?.nextIndex);
      const received = Number(r?.received);
      if (nextIndex !== index + 1 || !Number.isFinite(received) || received !== expectedOffset) {
        // 与服务端返回不一致：查 status 校准
        let st = null;
        try {
          st = await fetchStatus();
        } catch (se) {
          if (Number(se?.status) === 404) {
            const err = sessionLostError();
            notifyLost(err);
            throw err;
          }
          throw se;
        }
        const stni = Number(st?.nextIndex);
        const strec = Number(st?.received);
        if (!Number.isFinite(stni) || stni <= index) throw new Error('分片序号异常');
        offset = Number.isFinite(strec) && strec > offset ? strec : expectedOffset;
        index = stni;
        consecutiveOk = 0;
        progressFn({ offset, size: totalSize, chunkBytes: len, nextChunkBytes: chunkBytes, ok: true, fromStatus: true });
        advanced = true;
        break;
      }
      offset = received;
      index = nextIndex;
      consecutiveOk += 1;
      chunkBytes = nextChunkBytes({ ok: true, consecutiveOk });
      progressFn({ offset, size: totalSize, chunkBytes: len, nextChunkBytes: chunkBytes, ok: true, consecutiveOk });
      advanced = true;
      break;
    }
    if (!advanced) throw lastError || new Error('分片上传失败');
  }
  return { uploaded: offset, chunks: index, uploadId: String(uploadId ?? '') };
}

export function checkLargeUploadSize(bytes, maxBytes = UPLOAD_MAX_LARGE_BYTES) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || !Number.isInteger(bytes) || bytes < 0) {
    return { ok: false, reason: '文件大小未知' };
  }
  const n = bytes;
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : UPLOAD_MAX_LARGE_BYTES;
  if (n > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    return { ok: false, reason: `文件太大（分片上传上限 ${mb}MB）` };
  }
  return { ok: true, reason: '' };
}

// ── 0.13.3 Phase H：多主机切换（轻量版，纯函数；不传凭据、不共享站点数据）──
export function normalizeHostUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: '地址不合法' };
  const s = raw.trim();
  if (!s) return { ok: false, reason: '地址不能为空' };
  if (!/^https?:\/\//i.test(s)) return { ok: false, reason: '只支持 http/https 地址' };
  let u;
  try { u = new URL(s); } catch { return { ok: false, reason: '地址格式不合法' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: '只支持 http/https 地址' };
  if (u.username || u.password) return { ok: false, reason: '地址不能包含账号密码' };
  if (!u.hostname) return { ok: false, reason: '地址缺少主机名' };
  const p = String(u.pathname || '/').replace(/\/+$/, '');
  const url = p ? (u.origin + p) : u.origin;
  if (url.length > 2048) return { ok: false, reason: '地址太长（上限 2048）' };
  return { ok: true, url };
}

export function normalizeHosts(raw) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const n = normalizeHostUrl(item.url);
    if (!n.ok) continue;
    if (seen.has(n.url)) continue;
    seen.add(n.url);
    let name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) name = '主机';
    if (name.length > 40) name = name.slice(0, 40);
    out.push({ name, url: n.url });
    if (out.length >= 20) break;
  }
  return out;
}

export function addHost(hosts, name, url) {
  const n = normalizeHostUrl(url);
  if (!n.ok) return { ok: false, reason: n.reason };
  const list = normalizeHosts(hosts);
  let nm = typeof name === 'string' ? name.trim() : '';
  if (!nm) nm = '主机';
  if (nm.length > 40) nm = nm.slice(0, 40);
  const idx = list.findIndex((h) => h.url === n.url);
  if (idx >= 0) {
    list[idx] = { name: nm, url: n.url };
    return { ok: true, hosts: list };
  }
  if (list.length >= 20) return { ok: false, reason: '最多保存 20 台主机' };
  list.push({ name: nm, url: n.url });
  return { ok: true, hosts: list };
}

export function removeHost(hosts, url) {
  const n = normalizeHostUrl(url);
  const target = n.ok ? n.url : String(url ?? '');
  return normalizeHosts(hosts).filter((h) => h.url !== target);
}

const B64U_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function bytesToBase64Url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64U_ALPHABET[b0 >> 2] + B64U_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += B64U_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += B64U_ALPHABET[b2 & 63];
  }
  return out;
}

function base64UrlToBytes(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) return null;
  const bytes = [];
  for (let i = 0; i < str.length; i += 4) {
    const has1 = i + 1 < str.length;
    const has2 = i + 2 < str.length;
    const has3 = i + 3 < str.length;
    const c0 = B64U_ALPHABET.indexOf(str[i]);
    const c1 = has1 ? B64U_ALPHABET.indexOf(str[i + 1]) : 0;
    const c2 = has2 ? B64U_ALPHABET.indexOf(str[i + 2]) : 0;
    const c3 = has3 ? B64U_ALPHABET.indexOf(str[i + 3]) : 0;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    bytes.push((c0 << 2) | (c1 >> 4));
    if (has2) bytes.push(((c1 & 15) << 4) | (c2 >> 2));
    if (has3) bytes.push(((c2 & 3) << 6) | c3);
  }
  return Uint8Array.from(bytes);
}

export function encodeHostsForTransfer(hosts) {
  const list = normalizeHosts(hosts).map((h) => ({ name: h.name, url: h.url }));
  const bytes = new TextEncoder().encode(JSON.stringify(list));
  return bytesToBase64Url(bytes);
}

export function decodeHostsForTransfer(str) {
  try {
    if (typeof str !== 'string' || !str || str.length > 4096) return { ok: false };
    const bytes = base64UrlToBytes(str);
    if (!bytes) return { ok: false };
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return { ok: false }; }
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { ok: false }; }
    if (!Array.isArray(parsed)) return { ok: false };
    return { ok: true, hosts: normalizeHosts(parsed) };
  } catch {
    return { ok: false };
  }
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
