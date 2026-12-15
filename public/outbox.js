// 离线待补发队列（按会话存 localStorage；纯逻辑，可被 node --test 直接测）

const KEY_PREFIX = 'shore_outbox:';

export function outboxKey(sessionId) {
  return KEY_PREFIX + String(sessionId);
}

// 读回该会话的待补发项；坏数据/无存储都返回 []
export function loadOutbox(storage, sessionId) {
  try {
    const raw = storage?.getItem(outboxKey(sessionId));
    const arr = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => x && typeof x.id === 'string' && typeof x.text === 'string');
  } catch { return []; }
}

// 存：先存整队；配额不够时只存「纯文字」的项（图片项留在内存队列，刷新后不冒充文字重发）
// 返回 { ok, persistedIds }：ok 表示至少保住了文字项（或整队都存下了）
export function saveOutbox(storage, sessionId, items) {
  if (!storage) return { ok: false, persistedIds: [] };
  const list = Array.isArray(items) ? items : [];
  const tryWrite = (arr) => {
    try { storage.setItem(outboxKey(sessionId), JSON.stringify(arr)); return true; } catch { return false; }
  };
  if (tryWrite(list)) return { ok: true, persistedIds: list.map((x) => x.id) };
  const textOnly = list.filter((x) => !x.imageSrc);
  const ok = tryWrite(textOnly);
  return { ok, persistedIds: ok ? textOnly.map((x) => x.id) : [] };
}

export function addOutboxItem(items, item) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (!item || typeof item.id !== 'string' || typeof item.text !== 'string') return list;
  if (!list.some((x) => x.id === item.id)) list.push(item);
  return list;
}

export function removeOutboxItem(items, id) {
  return (Array.isArray(items) ? items : []).filter((x) => x.id !== id);
}

// 生成客户端幂等 id（重试时带同一个，服务端据此只 prompt 一次）
export function newClientId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* ignore */ }
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return `c${t}${r}`.slice(0, 40);
}
