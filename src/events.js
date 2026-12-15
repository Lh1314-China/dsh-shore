/**
 * SSE 事件中心：把 DSH 的 session/event 变成「该刷新了」的信号推给手机。
 * 只广播信号（sessionId / type / seq），不广播内容：数据仍由 /api/sessions/:id 鉴权后读。
 * 心跳用 15 秒的数据事件（不是注释），既防中间代理掐连接，也给客户端一个「还活着」的证据。
 * E2EE v2（0.9.0）：订阅时可带 { e2eKey, e2eAad }，change 帧 data 改成 { e2e: 'v1:...' } 信封；
 * 心跳 ping 保持明文（不含敏感信息）。
 */
import { encryptJson } from './e2ee.js';

export function createEventsHub({
  log = { info() {} },
  maxClients = 16,
  heartbeatMs = 15000,
  maxLifetimeMs = 30 * 60 * 1000, // 0.11.0 P2：每连接最长寿命（默认 1800s；0 关闭）
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  /** @type {Set<{res: any, timer: any, lifeTimer: any, cleanup: Function}>} */
  const clients = new Set();
  const lifetimeMs = Number(maxLifetimeMs) > 0 ? Number(maxLifetimeMs) : 0;

  function send(res, chunk) {
    try { res.write(chunk); } catch { /* 客户端断了 */ }
  }

  // 0.11.1 P2-1：结束一个连接。
  // - 明文客户端：先写 `event: close\ndata: {}\n\n`（兼容旧客户端，明确告知是服务端主动关闭）。
  // - E2EE 客户端：绝不发这个明文控制帧——E2EE 客户端只接受 ping 明文与 {e2e} change 帧，
  //   多一个明文帧会被判定为「可能被中间人降级」。直接 cleanup()/res.end()，由客户端断流重连。
  function endClient(client, reason) {
    if (!client) return;
    const e2e = Boolean(client.e2eKey);
    if (!e2e) send(client.res, 'event: close\ndata: {}\n\n');
    log.debug?.(`SSE 客户端结束 reason=${reason} e2e=${e2e ? 1 : 0}`);
    try { client.cleanup?.(reason); } catch { /* ignore */ }
  }

  function subscribe(req, res, opts = {}) {
    // 0.11.0 P2：满员时驱逐最老的连接，新连接仍接入（E2EE 连接不发明文 close 帧，见 endClient）。
    if (clients.size >= maxClients) {
      const oldest = clients.values().next().value;
      if (oldest) {
        log.info?.(`SSE 连接已满（${maxClients}），驱逐最老客户端以接入新连接`);
        endClient(oldest, 'evicted');
      }
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...(opts.e2eKey ? { 'x-shore-e2e': '1' } : {}),
    });
    res.write('retry: 3000\n\n');
    const client = {
      res,
      timer: null,
      lifeTimer: null,
      e2eKey: opts.e2eKey || null,
      e2eAad: opts.e2eAad || '',
      cleanup: null,
    };
    clients.add(client);
    client.timer = setInterval(() => {
      send(res, `event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`);
    }, heartbeatMs);
    if (typeof client.timer.unref === 'function') client.timer.unref();
    let cleaned = false;
    const cleanup = (reason = 'client_closed') => {
      if (cleaned) return;
      cleaned = true;
      client.cleanupReason = reason;
      clients.delete(client);
      clearInterval(client.timer);
      if (client.lifeTimer) {
        try { clearTimer(client.lifeTimer); } catch { /* ignore */ }
        client.lifeTimer = null;
      }
      try { res.end(); } catch { /* ignore */ }
    };
    client.cleanup = cleanup;
    if (lifetimeMs > 0) {
      client.lifeTimer = setTimer(() => {
        // 到期主动结束（客户端会重连）：明文客户端先告知 close；E2EE 连接直接结束（endClient）。
        endClient(client, 'lifetime');
      }, lifetimeMs);
      if (typeof client.lifeTimer?.unref === 'function') client.lifeTimer.unref();
    }
    req.on?.('close', cleanup);
    res.on?.('error', cleanup);
    log.debug?.(`SSE 客户端接入（当前 ${clients.size}）`);
    return cleanup;
  }

  function broadcast(sessionId, type, seq = null) {
    if (clients.size === 0) return;
    const payloadObj = {
      sessionId: String(sessionId ?? ''),
      type: String(type ?? ''),
      seq: seq ?? null,
      at: Date.now(),
    };
    const plain = JSON.stringify(payloadObj);
    for (const c of [...clients]) {
      if (c.e2eKey) {
        let frame;
        try {
          frame = JSON.stringify({ e2e: encryptJson(payloadObj, c.e2eKey, c.e2eAad) });
        } catch (err) {
          log.warn?.(`SSE e2e 加密失败：${String(err?.message ?? err)}`);
          continue;
        }
        send(c.res, `event: change\ndata: ${frame}\n\n`);
      } else {
        send(c.res, `event: change\ndata: ${plain}\n\n`);
      }
    }
  }

  function closeAll() {
    for (const c of [...clients]) {
      try {
        clearInterval(c.timer);
        if (c.lifeTimer) clearTimer(c.lifeTimer);
        c.lifeTimer = null;
        c.res.end();
      } catch { /* ignore */ }
    }
    clients.clear();
  }

  return { subscribe, broadcast, closeAll, count: () => clients.size };
}
