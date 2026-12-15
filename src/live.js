/**
 * 轻量实时进度追踪（0.7.0 Phase B）：
 *   会话日志里没有逐 token delta 文本，只能从事件类型推断「正在跑 / 正在用哪个工具 / 最近一步」。
 *   纯内存、无定时器（惰性 TTL 清理），可单测。
 * 状态形状：{ running, toolName, turn, lastType, at } 或 null。
 * 0.11.0 P2：maxRunMs（默认 10 分钟）——running 超过这么久没收到新事件（丢了 turn/end）就归一为 false，不永远显示「运行中」。
 * 0.11.1 P3-2：默认 TTL = 1 小时（且必须 > maxRunMs），否则 5 分钟 TTL 先 prune 掉条目，
 *   get() 返回 null，10 分钟「不在运行」分支在生产默认参数下永远走不到。
 *   行为约定：10 分钟无新事件 → running=false（保留 lastType/at）；超过 TTL(默认 1h) 清理条目。
 */
export const LIVE_DEFAULT_MAX_RUN_MS = 600000;
export const LIVE_DEFAULT_TTL_MS = 3600000;
export function createLiveTracker({ now = () => Date.now(), ttlMs, maxRunMs } = {}) {
  const states = new Map();
  const maxRun = Number(maxRunMs) > 0 ? Number(maxRunMs) : LIVE_DEFAULT_MAX_RUN_MS;
  // 未显式指定 ttlMs 时：默认 1h，且始终大于 maxRunMs（保证 maxRun 边界可达）。
  const ttl = ttlMs === undefined
    ? Math.max(LIVE_DEFAULT_TTL_MS, maxRun + 300000)
    : (Number(ttlMs) >= 0 ? Number(ttlMs) : Math.max(LIVE_DEFAULT_TTL_MS, maxRun + 300000));

  // 超时未收到 turn/end：保留 lastType/at（仍受 TTL 清理），running 置 false、toolName 清空。
  function normalize(st, t) {
    if (!st) return st;
    if (st.running && t - st.at > maxRun) {
      st.running = false;
      st.toolName = '';
    }
    return st;
  }

  function prune() {
    const t = now();
    for (const [sid, st] of states) {
      if (t - st.at > ttl) states.delete(sid);
    }
  }

  function ensure(sid) {
    let st = states.get(sid);
    if (!st) {
      st = { running: false, toolName: '', turn: null, lastType: '', at: now() };
      states.set(sid, st);
    }
    return st;
  }

  function onEvent(sid, type, event) {
    if (sid === undefined || sid === null) return;
    const id = String(sid).trim();
    if (!id) return;
    const t = String(type || '').trim();
    if (!t) return;
    const at = now();
    // 处理新事件前先按 maxRunMs 归一旧状态（防丢 turn/end 后工具/消息事件继续挂着 running=true）
    const prev = states.get(id);
    if (prev) normalize(prev, at);
    if (t === 'turn/start') {
      const turn = event && event.data && event.data.turn !== undefined ? event.data.turn : null;
      states.set(id, { running: true, toolName: '', turn, lastType: t, at });
      return;
    }
    if (t === 'tool/call') {
      const st = ensure(id);
      st.toolName = String(event?.data?.name || '');
      st.running = true;
      st.lastType = t;
      st.at = at;
      return;
    }
    if (t === 'turn/end') {
      const st = ensure(id);
      st.running = false;
      st.toolName = '';
      st.lastType = t;
      st.at = at;
      return;
    }
    if (t === 'assistant/message' || t === 'step/start' || t === 'step/end' || t === 'tool/result') {
      const st = ensure(id);
      st.lastType = t;
      st.at = at;
      return;
    }
    // 其他事件忽略
  }

  function get(sid) {
    if (sid === undefined || sid === null) return null;
    const id = String(sid).trim();
    if (!id) return null;
    const t = now();
    const st0 = states.get(id);
    if (!st0) return null;
    // 0.11.1 P3-2：先 normalize（让 maxRun 边界在 TTL 内必然可达），再按 TTL prune；
    // 否则自定义 ttlMs < maxRunMs 时 get() 会先删掉条目返回 null，走不到 running=false。
    normalize(st0, t);
    if (t - st0.at > ttl) { states.delete(id); return null; }
    prune();
    const st = states.get(id);
    if (!st) return null;
    normalize(st, t);
    return {
      running: st.running === true,
      toolName: st.toolName || '',
      turn: st.turn === undefined ? null : st.turn,
      lastType: st.lastType || '',
      at: st.at,
    };
  }

  function size() {
    prune();
    return states.size;
  }

  return { onEvent, get, prune, size };
}
