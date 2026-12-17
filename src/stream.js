/**
 * 逐 token 文本流中继（0.13.0 Phase F）：
 *   DSH 的实时增量走插件事件 `agent/assistant-stream`（frame 型：start / chunk / end），
 *   不走持久化 `session/event`（session/event 只在 step 结束时给 assistant/message，
 *   v2 把紧凑 stream 嵌在 assistant/message.data.stream 里，不实时）。
 *   frame 字段：start {type,attemptId,revision,startedAfterSeq,turn,step}；
 *              chunk {type,attemptId,revision,index,time,chunk: StreamChunk}；
 *              end   {type,attemptId,revision,...}。
 *   本模块用 attemptId 记住 turn/step，只转发 `text-delta`（可见回复正文）：
 *     - 不转发 reasoning-delta（内部思考不显示、省流量/避隐私）
 *     - 不转发 tool-call-delta（工具入参可能敏感/很大）
 *     - 不转发 block-start / block-end
 *   同 turn:step 的 delta 合并到缓冲里，flushMs（默认 50ms）后通过 events.broadcastStream 发出。
 *   日志只记长度/次数，不记正文。
 */
export function createStreamRelay({
  events,
  log = { debug() {}, info() {}, warn() {} },
  flushMs = 50,
  maxChunkBytes = 8192,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, {key:string, turn:any, step:any, text:string, timer:any, chunks:number}>} */
  const buffers = new Map();
  /** @type {Map<string, {turn:any, step:any}>}  attemptId（带 sid 前缀）→ turn/step */
  const attempts = new Map();

  const flushDelay = Number(flushMs) >= 0 ? Number(flushMs) : 50;
  const maxBytes = Number(maxChunkBytes) > 0 ? Math.floor(Number(maxChunkBytes)) : 8192;
  // 0.13.5 发布前审计 P2-6：attempts 条目 TTL 清理（宿主只发 start 不发 end 时也会过期释放）
  const ATTEMPT_TTL_MS = 10 * 60 * 1000;

  function pruneAttempts() {
    if (attempts.size === 0) return;
    const t = now();
    for (const [k, v] of attempts) {
      if (!v || t - Number(v.at || 0) > ATTEMPT_TTL_MS) attempts.delete(k);
    }
  }

  function hasClients() {
    if (!events || typeof events.count !== 'function') return true;
    try { return events.count() > 0; } catch { return true; }
  }

  function clearBufTimer(buf) {
    if (buf && buf.timer) {
      try { clearTimer(buf.timer); } catch { /* ignore */ }
      buf.timer = null;
    }
  }

  function drop(sid) {
    const buf = buffers.get(sid);
    if (!buf) return;
    clearBufTimer(buf);
    buffers.delete(sid);
  }

  // 按 UTF-8 字节切分（不切坏多字节字符）；单字符超过上限时单独成段（不丢字）
  function splitByBytes(text, limit) {
    if (Buffer.byteLength(text, 'utf8') <= limit) return [text];
    const parts = [];
    let cur = '';
    let curBytes = 0;
    for (const ch of text) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (cur && curBytes + b > limit) {
        parts.push(cur);
        cur = '';
        curBytes = 0;
      }
      cur += ch;
      curBytes += b;
    }
    if (cur) parts.push(cur);
    return parts;
  }

  function flush(sid) {
    const key = String(sid ?? '');
    const buf = buffers.get(key);
    if (!buf) return;
    clearBufTimer(buf);
    buffers.delete(key);
    if (!buf.text) return;
    const text = buf.text;
    if (!hasClients()) return; // 没 SSE 客户端时不攒/不发
    const segments = splitByBytes(text, maxBytes);
    try {
      log.debug?.(`stream flush sid=${key} turn=${String(buf.turn)} step=${String(buf.step)} chars=${text.length} bytes=${Buffer.byteLength(text, 'utf8')} parts=${segments.length}`);
    } catch { /* ignore */ }
    for (const seg of segments) {
      if (!seg) continue;
      try {
        events?.broadcastStream?.(key, {
          sessionId: key,
          turn: buf.turn,
          step: buf.step,
          kind: 'text',
          text: seg,
          at: now(),
        });
      } catch (err) {
        try { log.warn?.(`stream 广播失败：${String(err?.message ?? err)}`); } catch { /* ignore */ }
      }
    }
  }

  function scheduleFlush(sid) {
    const buf = buffers.get(sid);
    if (!buf || buf.timer) return;
    const timer = setTimer(() => {
      flush(sid);
    }, flushDelay);
    if (typeof timer?.unref === 'function') timer.unref();
    buf.timer = timer;
  }

  function onChunk(sid, event) {
    if (sid === undefined || sid === null) return;
    const id = String(sid).trim();
    if (!id) return;
    const data = event?.data;
    const chunk = data?.chunk;
    if (!chunk || typeof chunk !== 'object') return;
    if (chunk.type !== 'text-delta') return; // reasoning / tool-call / block-start/end 一律忽略
    if (typeof chunk.text !== 'string' || chunk.text.length === 0) return;
    if (!hasClients()) { drop(id); return; }

    const turn = data?.turn ?? null;
    const step = data?.step ?? null;
    const key = `${turn}:${step}`;
    let buf = buffers.get(id);
    if (buf && buf.key !== key) {
      // 换了 turn/step：先把旧缓冲发掉再开新键
      flush(id);
      buf = null;
    }
    if (!buf) {
      buf = { key, turn, step, text: '', timer: null, chunks: 0 };
      buffers.set(id, buf);
    }
    buf.text += chunk.text;
    buf.chunks += 1;
    scheduleFlush(id);
  }

  function onEnd(sid) {
    if (sid === undefined || sid === null) return;
    const id = String(sid).trim();
    if (!id) return;
    flush(id);
    drop(id);
    for (const k of [...attempts.keys()]) {
      if (k.startsWith(id + '|')) attempts.delete(k);
    }
    pruneAttempts();
  }

  function onFrame(sid, frame) {
    if (sid === undefined || sid === null) return;
    const id = String(sid).trim();
    if (!id || !frame || typeof frame !== 'object') return;
    const attemptKey = (aid) => `${id}|${String(aid ?? '')}`;
    const type = String(frame.type ?? '');
    if (type === 'start') {
      pruneAttempts();
      if (frame.attemptId !== undefined && frame.attemptId !== null) {
        attempts.set(attemptKey(frame.attemptId), { turn: frame.turn ?? null, step: frame.step ?? null, at: now() });
      }
      return;
    }
    if (type === 'end') {
      if (frame.attemptId !== undefined && frame.attemptId !== null) attempts.delete(attemptKey(frame.attemptId));
      onEnd(id);
      return;
    }
    if (type === 'chunk') {
      pruneAttempts();
      const at = frame.attemptId !== undefined && frame.attemptId !== null ? attempts.get(attemptKey(frame.attemptId)) : null;
      onChunk(id, { data: { turn: frame.turn ?? at?.turn ?? null, step: frame.step ?? at?.step ?? null, chunk: frame.chunk } });
      return;
    }
    // 兼容旧形状：{turn,step,chunk} 直接给（单测/未来宿主变化）
    if (frame.chunk && typeof frame.chunk === 'object') {
      const at = frame.attemptId !== undefined && frame.attemptId !== null ? attempts.get(attemptKey(frame.attemptId)) : null;
      onChunk(id, { data: { turn: frame.turn ?? at?.turn ?? null, step: frame.step ?? at?.step ?? null, chunk: frame.chunk } });
    }
  }

  function flushAll() {
    for (const sid of [...buffers.keys()]) flush(sid);
  }

  function pending(sid) {
    const buf = buffers.get(String(sid ?? ''));
    return buf ? buf.text : '';
  }

  return { onChunk, onFrame, flush, flushAll, onEnd, pending, size: () => buffers.size };
}
