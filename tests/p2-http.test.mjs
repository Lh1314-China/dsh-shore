// 0.11.0 P2：/api/notify/test 限流（注入时钟）；vapid 损坏时 push 路由明确 503 JSON
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';
import { createPushService } from '../src/push.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const log = { info() {}, debug() {}, error() {} };

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function pairDevice(base, auth, perm = 'approve') {
  const { code } = auth.makeCode(perm);
  const res = await fetch(`${base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, name: 'Phone' }).toString(),
  });
  assert.equal(res.status, 302);
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  return (raw.find((c) => c.startsWith('shore_sess=')) || '').split(';')[0];
}

test('P2-4 /api/notify/test 限流：同设备 10s 1 次、每小时 ≤5 次；429 JSON + Retry-After；不同设备互不影响；失败也计数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-ratelimit-'));
  let clock = 1_000_000;
  let notifyCalls = 0;
  let shouldThrow = false;
  const notifier = {
    status: () => ({ ok: true, channels: {} }),
    async notify() {
      notifyCalls += 1;
      if (shouldThrow) throw new Error('boom');
      return { ok: true, channels: { bark: { ok: true } } };
    },
  };
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const sessions = { listSessions: async () => [] };
  const handler = createHttpHandler({
    publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, notifier,
    now: () => clock,
  });
  const { server, base } = await startServer(handler);
  try {
    const devA = await pairDevice(base, auth);
    const devB = await pairDevice(base, auth);
    const devC = await pairDevice(base, auth);

    const hit = (cookie) => fetch(`${base}/api/notify/test`, { method: 'POST', headers: { cookie }, body: '{}' });

    // 第一次成功
    const r1 = await hit(devA);
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).ok, true);
    assert.equal(notifyCalls, 1);

    // 立即第二次 → 429 + Retry-After（秒 > 0）
    const r2 = await hit(devA);
    assert.equal(r2.status, 429);
    const ra = Number(r2.headers.get('retry-after'));
    assert.ok(Number.isFinite(ra) && ra > 0, `Retry-After 应 >0（实际 ${r2.headers.get('retry-after')}）`);
    assert.deepEqual(await r2.json(), { ok: false, error: 'rate_limited', retryAfter: ra });
    assert.equal(notifyCalls, 1, '被限流不应调用 notifier');

    // 不同设备互不影响
    const rb = await hit(devB);
    assert.equal(rb.status, 200);
    assert.equal(notifyCalls, 2);

    // 过 10s 后可再发；累计每小时最多 5 次（A 已用 1 次）
    clock += 10001;
    for (let i = 0; i < 4; i += 1) {
      const r = await hit(devA);
      assert.equal(r.status, 200, `第 ${i + 2} 次（间隔>10s）应允许`);
      if (i < 3) clock += 10001;
    }
    assert.equal(notifyCalls, 6);
    clock += 10001; // 距上次 >10s，但 A 这一小时已满 5 次
    const rHour = await hit(devA);
    assert.equal(rHour.status, 429);
    const raHour = Number(rHour.headers.get('retry-after'));
    assert.ok(raHour > 0);
    assert.deepEqual(await rHour.json(), { ok: false, error: 'rate_limited', retryAfter: raHour });

    // 失败也计数：C 第一次 notifier 抛错 → 500；紧接着第二次 → 429
    shouldThrow = true;
    const c1 = await hit(devC);
    assert.equal(c1.status, 500);
    shouldThrow = false;
    const c2 = await hit(devC);
    assert.equal(c2.status, 429, '失败请求也计数，防被当探针刷');

    // 过一小时窗口后恢复正常（A 重新有额度）
    clock += 3600_000;
    const rNextHour = await hit(devA);
    assert.equal(rNextHour.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-1 /api/push/test 复用限流：连发第二次 429 不调用 push.notify；失败也计数；过 10s 恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-push-test-rl-'));
  let clock = 2_000_000;
  let pushCalls = 0;
  let shouldFail = false;
  const push = {
    publicKey: () => 'test-pub',
    async notify() {
      pushCalls += 1;
      if (shouldFail) return { ok: false, status: 500, error: 'boom' };
      return { ok: true, sent: 1 };
    },
  };
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const sessions = { listSessions: async () => [] };
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, push, now: () => clock });
  const { server, base } = await startServer(handler);
  try {
    const devA = await pairDevice(base, auth);
    const devB = await pairDevice(base, auth);
    const hit = (cookie) => fetch(`${base}/api/push/test`, { method: 'POST', headers: { cookie }, body: '{}' });

    const r1 = await hit(devA);
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).ok, true);
    assert.equal(pushCalls, 1);

    const r2 = await hit(devA);
    assert.equal(r2.status, 429);
    const ra = Number(r2.headers.get('retry-after'));
    assert.ok(Number.isFinite(ra) && ra > 0, 'Retry-After 应 >0');
    assert.deepEqual(await r2.json(), { ok: false, error: 'rate_limited', retryAfter: ra });
    assert.equal(pushCalls, 1, '被限流不应调用 push.notify');

    // 过 10s 后可再发
    clock += 10001;
    const r3 = await hit(devA);
    assert.equal(r3.status, 200);
    assert.equal(pushCalls, 2);

    // 失败也计数：B 第一次发送失败 → 500；紧接着第二次 → 429 且不调用 push.notify
    shouldFail = true;
    const b1 = await hit(devB);
    assert.equal(b1.status, 500);
    assert.equal(pushCalls, 3);
    shouldFail = false;
    const b2 = await hit(devB);
    assert.equal(b2.status, 429, '失败请求也计数');
    assert.deepEqual(await b2.json(), { ok: false, error: 'rate_limited', retryAfter: Number(b2.headers.get('retry-after')) });
    assert.equal(pushCalls, 3);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2 HTTP：vapid.json 损坏时 /api/push/key、/subscribe、/test 均明确 503 JSON，不破坏原文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-vapid-http-'));
  const dataDir = path.join(dir, 'shore');
  fs.mkdirSync(dataDir, { recursive: true });
  const bad = '{ broken vapid';
  fs.writeFileSync(path.join(dataDir, 'vapid.json'), bad, 'utf8');
  const push = createPushService({ dataDir, log });
  const store = createStore({ dataDir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const sessions = { listSessions: async () => [] };
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, push });
  const { server, base } = await startServer(handler);
  try {
    const cookie = await pairDevice(base, auth);

    const keyRes = await fetch(`${base}/api/push/key`, { headers: { cookie } });
    assert.equal(keyRes.status, 503);
    const kj = await keyRes.json();
    assert.equal(kj.ok, false);
    assert.equal(kj.error, 'vapid_corrupt');
    assert.match(kj.message, /vapid\.json 损坏/);

    const subRes = await fetch(`${base}/api/push/subscribe`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'BP'.repeat(20), auth: 'AAAA' } } }),
    });
    assert.equal(subRes.status, 503);
    const sj = await subRes.json();
    assert.equal(sj.ok, false);
    assert.equal(sj.error, 'vapid_corrupt');
    assert.equal('status' in sj, false, 'status 走 HTTP 状态码，不混进 JSON');

    const testRes = await fetch(`${base}/api/push/test`, { method: 'POST', headers: { cookie }, body: '{}' });
    assert.equal(testRes.status, 503);
    const tj = await testRes.json();
    assert.equal(tj.ok, false);
    assert.equal(tj.error, 'vapid_corrupt');

    assert.equal(fs.readFileSync(path.join(dataDir, 'vapid.json'), 'utf8'), bad, '损坏文件必须原样保留');

    // 订阅白名单拒绝：POST /api/push/subscribe evil → 400（需要正常 vapid）
    const dataDir2 = path.join(dir, 'shore2');
    const push2 = createPushService({ dataDir: dataDir2, log });
    const handler2 = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, push: push2 });
    const s2 = await startServer(handler2);
    try {
      const evilRes = await fetch(`${s2.base}/api/push/subscribe`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ subscription: { endpoint: 'https://evil.example/x', keys: { p256dh: 'BP'.repeat(20), auth: 'AAAA' } } }),
      });
      assert.equal(evilRes.status, 400);
      const ej = await evilRes.json();
      assert.equal(ej.ok, false);
      assert.match(ej.error, /白名单/);
    } finally {
      await new Promise((r) => s2.server.close(r));
    }
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
