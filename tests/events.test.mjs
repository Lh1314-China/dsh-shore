import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEventsHub } from '../src/events.js';
import { deriveE2eeKey, decryptEnvelope } from '../src/e2ee.js';

function fakeRes() {
  return {
    chunks: [],
    status: 0,
    headers: null,
    ended: false,
    write(s) { this.chunks.push(String(s)); return true; },
    end() { this.ended = true; },
    writeHead(code, headers) { this.status = code; this.headers = headers; },
    on() {},
  };
}

function fakeReq() {
  const handlers = {};
  return {
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    emit(ev) { for (const f of handlers[ev] || []) f(); },
  };
}

test('SSE hub: subscribe gets headers, retry, heartbeat and change broadcasts', async () => {
  const hub = createEventsHub({ heartbeatMs: 10 });
  const res = fakeRes();
  const req = fakeReq();
  const cleanup = hub.subscribe(req, res);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.match(res.chunks[0], /retry: 3000/);

  hub.broadcast('session-1', 'assistant/message', 42);
  const all = res.chunks.join('');
  assert.match(all, /event: change/);
  assert.match(all, /"sessionId":"session-1"/);
  assert.match(all, /"seq":42/);

  await new Promise((r) => setTimeout(r, 30));
  assert.match(res.chunks.join(''), /event: ping/);

  req.emit('close');
  assert.equal(hub.count(), 0);
  assert.equal(res.ended, true);
  cleanup();
});

test('SSE hub: 满员驱逐最老客户端（写 event: close 后结束），新连接仍接入', () => {
  // 0.11.0 P2：行为变更——旧行为是满员静默 503；现改为驱逐最老连接，避免手机断网占坑导致新连接进不来。
  const hub = createEventsHub({ maxClients: 2, heartbeatMs: 1000 });
  const r1 = fakeRes();
  const r2 = fakeRes();
  const r3 = fakeRes();
  const reqFirst = fakeReq();
  hub.subscribe(reqFirst, r1);
  hub.subscribe(fakeReq(), r2);
  assert.equal(hub.count(), 2);
  hub.subscribe(fakeReq(), r3);
  assert.equal(r3.status, 200, '新连接仍接入');
  assert.equal(r1.ended, true, '最老连接被结束');
  assert.match(r1.chunks.join(''), /event: close\ndata: \{\}\n\n/);
  assert.equal(r2.ended, false, '第二老连接不受影响');
  assert.equal(hub.count(), 2);
  // 被驱逐的连接不应再收到广播
  hub.broadcast('s', 'assistant/message', 1);
  assert.equal(r1.chunks.join('').includes('event: change'), false);
  assert.match(r2.chunks.join(''), /event: change/);
  assert.match(r3.chunks.join(''), /event: change/);
  // 被驱逐连接的 req close 不会再误删新客户端
  reqFirst.emit('close');
  assert.equal(hub.count(), 2);
  hub.closeAll();
  assert.equal(hub.count(), 0);
});

test('SSE hub P2-1：E2EE 连接被满员驱逐不发明文 event: close；明文仍收到 close；E2EE change 仍加密', () => {
  const keyBuf = deriveE2eeKey('A'.repeat(43));
  const AAD = 'GET /api/events';
  const hub = createEventsHub({ maxClients: 2, heartbeatMs: 100000 });
  const r1 = fakeRes();
  const r2 = fakeRes();
  const r3 = fakeRes();
  hub.subscribe(fakeReq(), r1, { e2eKey: keyBuf, e2eAad: AAD });
  hub.subscribe(fakeReq(), r2);

  hub.broadcast('s-e2e', 'assistant/message', 7);
  const e2eText = r1.chunks.join('');
  assert.match(e2eText, /event: change\ndata: \{"e2e":"v1:/, 'E2EE change 帧必须加密');
  assert.equal(e2eText.includes('s-e2e'), false, 'E2EE 帧不应含明文 sessionId');
  const m = /event: change\ndata: (\{[^\n]*\})\n\n/.exec(e2eText);
  assert.ok(m);
  const inner = JSON.parse(decryptEnvelope(JSON.parse(m[1]).e2e, keyBuf, AAD));
  assert.equal(inner.sessionId, 's-e2e');
  assert.equal(inner.seq, 7);

  // 第三个连接接入 → 驱逐最老的 E2EE 连接：直接结束，绝不写明文 event: close
  hub.subscribe(fakeReq(), r3);
  assert.equal(r1.ended, true);
  assert.equal(r1.chunks.join('').includes('event: close'), false, 'E2EE 连接不得收到明文 close 控制帧');
  assert.equal(r2.ended, false);

  // 第四个连接接入 → 驱逐最老的明文连接：仍写 event: close（兼容旧客户端）
  hub.subscribe(fakeReq(), fakeRes());
  assert.equal(hub.count(), 2);
  assert.equal(r2.ended, true);
  assert.match(r2.chunks.join(''), /event: close\ndata: \{\}\n\n/);
  hub.closeAll();
});

test('SSE hub P2-1：E2EE 连接寿命到期不发明文 event: close（直接结束）；明文到期仍收到 close', () => {
  const keyBuf = deriveE2eeKey('B'.repeat(43));
  const AAD = 'GET /api/events';
  const scheduled = [];
  let seq = 0;
  const fakeSet = (fn, ms) => { const t = { id: ++seq, fn, ms, unref() { return this; } }; scheduled.push(t); return t; };
  const hub = createEventsHub({ maxClients: 4, heartbeatMs: 100000, maxLifetimeMs: 2000, setTimer: fakeSet, clearTimer() {} });
  const rE2e = fakeRes();
  const rPlain = fakeRes();
  hub.subscribe(fakeReq(), rE2e, { e2eKey: keyBuf, e2eAad: AAD });
  hub.subscribe(fakeReq(), rPlain);
  const timers = scheduled.filter((t) => t.ms === 2000);
  assert.equal(timers.length, 2);
  for (const t of timers) t.fn();
  assert.equal(rE2e.ended, true);
  assert.equal(rE2e.chunks.join('').includes('event: close'), false, 'E2EE 寿命到期不得发明文 close');
  assert.equal(rPlain.ended, true);
  assert.match(rPlain.chunks.join(''), /event: close\ndata: \{\}\n\n/);
  assert.equal(hub.count(), 0);
  hub.closeAll();
});

test('SSE hub: 每连接最长寿命（注入假定时器，unref；0 关闭；断开清理定时器）', () => {
  const scheduled = [];
  const cleared = [];
  let seq = 0;
  const fakeSet = (fn, ms) => {
    const t = { id: ++seq, fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
    scheduled.push(t);
    return t;
  };
  const fakeClear = (t) => { cleared.push(t); };
  const hub = createEventsHub({ maxClients: 4, heartbeatMs: 100000, maxLifetimeMs: 1800000, setTimer: fakeSet, clearTimer: fakeClear });
  const r1 = fakeRes();
  const req1 = fakeReq();
  hub.subscribe(req1, r1);
  const lifeTimers = scheduled.filter((t) => t.ms === 1800000);
  assert.equal(lifeTimers.length, 1);
  assert.equal(lifeTimers[0].unrefed, true, '寿命定时器必须 unref');
  // 假时钟推进到 maxLifetime：触发回调 → 写 close、结束、清理
  lifeTimers[0].fn();
  assert.equal(r1.ended, true);
  assert.match(r1.chunks.join(''), /event: close\ndata: \{\}\n\n/);
  assert.equal(hub.count(), 0);
  assert.ok(cleared.includes(lifeTimers[0]), '到期/清理时清掉寿命定时器');

  // 客户端主动断开：清理寿命定时器
  cleared.length = 0;
  scheduled.length = 0;
  const r2 = fakeRes();
  const req2 = fakeReq();
  hub.subscribe(req2, r2);
  const t2 = scheduled.find((t) => t.ms === 1800000);
  assert.ok(t2);
  req2.emit('close');
  assert.equal(r2.ended, true);
  assert.ok(cleared.includes(t2), '断开时清掉寿命定时器');
  assert.equal(hub.count(), 0);

  // maxLifetimeMs=0 关闭：不排寿命定时器
  const scheduled2 = [];
  const hubOff = createEventsHub({ heartbeatMs: 100000, maxLifetimeMs: 0, setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; scheduled2.push(t); return t; }, clearTimer() {} });
  hubOff.subscribe(fakeReq(), fakeRes());
  assert.equal(scheduled2.length, 0);
  hubOff.closeAll();
  hub.closeAll();
});
