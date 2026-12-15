import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { apply } from '../index.js';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

test('apply wires plugin: tool, interaction handlers, session events, HTTP server', async () => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-apply-'));
  const effects = [];
  const handlers = {};
  const tools = {};
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); },
    on(name, fn) { (handlers[name] ||= []).push(fn); return () => {}; },
    tools: { register(def) { tools[def.name] = def; return () => {}; } },
    get() { return undefined; },
    sessionController: {
      async list() { return { items: [] }; },
      async prompt() { return { accepted: true }; },
      async cancel() { return {}; },
      async create() { return { sessionId: 'session-new' }; },
    },
    sessionQuery: { async readSession() { return { events: [], session: {} }; }, async listSessions() { return []; } },
  };
  apply(ctx, { host: '127.0.0.1', port, lanProxyPort: 0, dataDir: path.join(dir, 'shore'), autoStartTunnel: false, debug: false });
  try {
    assert.ok(tools.shore, 'shore tool registered');
    assert.equal(handlers['approval/request']?.length, 1);
    assert.equal(handlers['user-questions/request']?.length, 1);
    assert.equal(handlers['session/event']?.length, 1);

    let ok = false;
    for (let i = 0; i < 40 && !ok; i += 1) {
      try { const r = await fetch(`http://127.0.0.1:${port}/__ping`); ok = r.ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.equal(ok, true);

    const st = await tools.shore.execute({ action: 'status' });
    assert.equal(st.ok, true);
    assert.equal(st.listening, true);
    assert.equal(st.package, 'dsh-shore');

    const dev = await tools.shore.execute({ action: 'devices' });
    assert.deepEqual(dev.devices, []);

    const or = await tools.shore.execute({ action: 'origins', sessionId: 'session-1' });
    assert.equal(or.ok, true);

    // session/event 监听器能安全接收事件（广播不炸）
    handlers['session/event'][0]({ header: { id: 'session-1' } }, { type: 'turn/end', seq: 3 });

    // 没有设备时审批 waterfall 原样放行
    const outcome = await handlers['approval/request'][0](
      { agent: { id: 'session-1' }, signal: new AbortController().signal },
      async () => 'allowed-once',
    );
    assert.equal(outcome, 'allowed-once');
  } finally {
    for (const d of effects) { try { d(); } catch { /* ignore */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
