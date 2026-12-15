// 0.7.0 Phase B：轻量实时进度（状态机 + TTL + HTTP 接线）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiveTracker, LIVE_DEFAULT_TTL_MS, LIVE_DEFAULT_MAX_RUN_MS } from '../src/live.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const log = { info() {}, debug() {}, error() {} };

test('live 状态机：turn/start → tool/call → assistant/step/tool/result → turn/end；未知事件忽略', () => {
  let t = 1000;
  const live = createLiveTracker({ now: () => t, ttlMs: 5000 });
  assert.equal(live.get('s1'), null);
  assert.equal(live.size(), 0);

  live.onEvent('s1', 'turn/start', { data: { turn: 3 } });
  assert.deepEqual(live.get('s1'), { running: true, toolName: '', turn: 3, lastType: 'turn/start', at: 1000 });

  t = 1100;
  live.onEvent('s1', 'tool/call', { data: { name: 'pwsh' } });
  assert.deepEqual(live.get('s1'), { running: true, toolName: 'pwsh', turn: 3, lastType: 'tool/call', at: 1100 });

  t = 1200;
  live.onEvent('s1', 'assistant/message', { data: {} });
  assert.deepEqual(live.get('s1'), { running: true, toolName: 'pwsh', turn: 3, lastType: 'assistant/message', at: 1200 });

  t = 1300;
  live.onEvent('s1', 'step/start', {});
  assert.equal(live.get('s1').lastType, 'step/start');
  assert.equal(live.get('s1').running, true);
  assert.equal(live.get('s1').toolName, 'pwsh');

  t = 1400;
  live.onEvent('s1', 'tool/result', {});
  assert.equal(live.get('s1').lastType, 'tool/result');
  assert.equal(live.get('s1').running, true);

  // 未知事件忽略：不改状态
  t = 1500;
  live.onEvent('s1', 'delta/chunk', { data: { text: 'x' } });
  assert.deepEqual(live.get('s1'), { running: true, toolName: 'pwsh', turn: 3, lastType: 'tool/result', at: 1400 });
  live.onEvent('s1', 'some/unknown', {});
  assert.equal(live.get('s1').lastType, 'tool/result');

  t = 2000;
  live.onEvent('s1', 'turn/end', { data: {} });
  assert.deepEqual(live.get('s1'), { running: false, toolName: '', turn: 3, lastType: 'turn/end', at: 2000 });

  // 空/未知 sid 安全
  live.onEvent('', 'turn/start', { data: { turn: 1 } });
  live.onEvent(null, 'turn/start', {});
  live.onEvent(undefined, 'tool/call', {});
  assert.equal(live.size(), 1);
  assert.equal(live.get(''), null);
  assert.equal(live.get('nope'), null);
});

test('live TTL：超过 ttl 的条目被惰性清理', () => {
  let t = 0;
  const live = createLiveTracker({ now: () => t, ttlMs: 1000 });
  live.onEvent('a', 'turn/start', { data: { turn: 1 } });
  t = 500;
  live.onEvent('b', 'tool/call', { data: { name: 'read' } });
  assert.equal(live.size(), 2);
  t = 1001;
  // a 的 at=0，已超 1000；b 的 at=500 未超
  assert.equal(live.get('a'), null);
  assert.equal(live.size(), 1);
  assert.equal(live.get('b').toolName, 'read');
  t = 1501;
  live.prune();
  assert.equal(live.size(), 0);
  assert.equal(live.get('b'), null);
});

test('live maxRunMs：丢 turn/end 后超过 10 分钟 running 归 false；区间内仍 true；turn/end 正常置 false；TTL 保留', () => {
  let t = 1000;
  const live = createLiveTracker({ now: () => t, ttlMs: 3600000, maxRunMs: 600000 });
  live.onEvent('s1', 'turn/start', { data: { turn: 1 } });
  t = 1000 + 599999;
  assert.equal(live.get('s1').running, true, '10 分钟内仍 running');
  t = 1000 + 600000;
  assert.equal(live.get('s1').running, true, '刚好 10 分钟不算超过');
  t = 1000 + 600001;
  const stale = live.get('s1');
  assert.equal(stale.running, false, '超过 maxRunMs 归为不在运行');
  assert.equal(stale.toolName, '');
  assert.equal(stale.lastType, 'turn/start', '保留 lastType/at 供 UI 展示与 TTL 清理');
  // 归一后新事件前状态已是 false（assistant/message 不会把 running 重新挂成 true）
  t += 1000;
  live.onEvent('s1', 'assistant/message', {});
  assert.equal(live.get('s1').running, false);
  assert.equal(live.get('s1').lastType, 'assistant/message');
  // turn/end 正常置 false
  live.onEvent('s2', 'turn/start', { data: { turn: 2 } });
  t += 500;
  live.onEvent('s2', 'turn/end', {});
  assert.equal(live.get('s2').running, false);
  assert.equal(live.get('s2').lastType, 'turn/end');
  // TTL 清理仍生效
  t += 3600001;
  assert.equal(live.get('s1'), null);
  assert.equal(live.size(), 0);
});

test('live 默认参数（0.11.1 P3-2）：不改 ttlMs 也走得到 10 分钟边界；默认 TTL 1h 清理（不先 prune 返回 null）', () => {
  assert.equal(LIVE_DEFAULT_MAX_RUN_MS, 600000);
  assert.equal(LIVE_DEFAULT_TTL_MS, 3600000);
  let t = 1000;
  const live = createLiveTracker({ now: () => t }); // 生产默认路径：不传 ttlMs / maxRunMs
  live.onEvent('s1', 'turn/start', { data: { turn: 1 } });
  t = 1000 + 599999;
  assert.equal(live.get('s1').running, true, '599999ms 仍运行');
  t = 1000 + 600000;
  assert.equal(live.get('s1').running, true, '刚好 10 分钟不算超过');
  t = 1000 + 600001;
  const stale = live.get('s1');
  assert.ok(stale, '默认 TTL 下 10 分钟条目不应被提前 prune 成 null');
  assert.equal(stale.running, false, '超过 maxRunMs 归一为不在运行');
  assert.equal(stale.toolName, '');
  // 超过默认 TTL（1 小时）后清理：get null、size 清空
  t = 1000 + LIVE_DEFAULT_TTL_MS + 1;
  assert.equal(live.get('s1'), null);
  assert.equal(live.size(), 0);
});

test('HTTP 接线：detail 带 live；/live 返回 {ok,live}；readonly 可用；未登录 401', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-live-http-'));
  const store = createStore({ dataDir: path.join(dir, 'shore') });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('readonly');
  const paired = auth.pair({ code, name: 'RO' });
  const cookie = `shore_sess=${paired.token}`;
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const liveState = { running: true, toolName: 'pwsh', turn: 2, lastType: 'tool/call', at: 12345 };
  const live = { get: (id) => (id === 's1' ? liveState : null) };
  const sessions = {
    listSessions: async () => [],
    sessionDetail: async (id) => ({ id, title: 'T', running: true, messages: [] }),
    promptSession: async () => ({ accepted: true }),
    cancelSession: async () => ({ cancelled: true }),
    createSession: async () => ({ sessionId: 's' }),
    origins: async () => ({ ok: true }),
    readQueue: () => ({ available: false, items: [] }),
    updateQueueItem: async () => ({ ok: false }),
  };
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, live });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/sessions/s1`)).status, 401);
    assert.equal((await fetch(`${base}/api/sessions/s1/live`)).status, 401);

    const detail = await fetch(`${base}/api/sessions/s1`, { headers: { cookie } });
    assert.equal(detail.status, 200);
    const dj = await detail.json();
    assert.equal(dj.ok, true);
    assert.equal(dj.session.title, 'T');
    assert.deepEqual(dj.session.live, liveState);

    const detail2 = await fetch(`${base}/api/sessions/s2`, { headers: { cookie } });
    assert.equal((await detail2.json()).session.live, null);

    const liveRes = await fetch(`${base}/api/sessions/s1/live`, { headers: { cookie } });
    assert.equal(liveRes.status, 200);
    assert.deepEqual(await liveRes.json(), { ok: true, live: liveState });
    const liveNone = await fetch(`${base}/api/sessions/s2/live`, { headers: { cookie } });
    assert.deepEqual(await liveNone.json(), { ok: true, live: null });
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
