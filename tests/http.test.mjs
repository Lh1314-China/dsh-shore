import { test, before, after } from 'node:test';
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

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));

let server;
let base;
let auth;
let calls;
let tempDir;
let fakeInteractions;

function resetInteractions() {
  fakeInteractions = {
    listPending: () => ({
      approvals: [{ id: 'apr-1', sessionId: 'session-1', toolName: 'pwsh', reason: 'r', command: 'ls', callId: null, createdAt: 1, expiresAt: Date.now() + 60000 }],
      questions: [{ id: 'q-1', sessionId: 'session-1', questions: [{ id: 'q1', header: '', question: '?', options: [{ label: 'A' }], multiSelect: false }], createdAt: 1, expiresAt: Date.now() + 60000 }],
    }),
    decideApproval: (id, decision) => {
      if (id !== 'apr-1') return { ok: false, status: 404, error: 'not found' };
      if (decision !== 'allow' && decision !== 'deny') return { ok: false, status: 400, error: 'bad decision' };
      return { ok: true, id, outcome: decision === 'allow' ? 'allowed-once' : 'rejected' };
    },
    answerQuestion: (id, answers) => {
      if (id !== 'q-1') return { ok: false, status: 404, error: 'not found' };
      if (!Array.isArray(answers) || !answers.length) return { ok: false, status: 400, error: 'bad answers' };
      return { ok: true, id, answers };
    },
  };
}

function cookieOf(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const one = raw.find((c) => c.startsWith('shore_sess=')) || '';
  return one.split(';')[0];
}

async function pairVia(permission, name = 'TestPhone') {
  const { code } = auth.makeCode(permission);
  const res = await fetch(`${base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, name }).toString(),
  });
  assert.equal(res.status, 302);
  return cookieOf(res);
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-http-'));
  const store = createStore({ dataDir: tempDir });
  auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const log = { info() {}, debug() {}, error() {} };
  calls = { prompts: [], cancels: [], created: 0 };
  const sessions = {
    async listSessions() { return [{ id: 'session-1', title: '测试会话' }]; },
    async sessionDetail(id) { return { id, title: 'T', messages: [] }; },
    async promptSession(id, text) { calls.prompts.push([id, text]); return { accepted: true }; },
    async cancelSession(id) { calls.cancels.push(id); return { cancelled: true }; },
    async createSession() { calls.created += 1; return { sessionId: 'session-new' }; },
    async origins(sid) { return { ok: true, sessionId: sid, total: 0, items: [] }; },
    readQueue() { return { available: true, items: [{ id: 'm1', lane: 'next-turn', text: '排队', at: null }] }; },
    async updateQueueItem(id, itemId, kind) {
      if (kind !== 'remove' && kind !== 'steer') return { ok: false, error: 'bad action' };
      return { ok: true, result: { id, itemId, kind } };
    },
  };
  resetInteractions();
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, interactions: fakeInteractions, recent: [], log });
  server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  try { server.close(); } catch { /* ignore */ }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('ping is public', async () => {
  const res = await fetch(`${base}/__ping`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /^pong /);
});

test('without cookie: / is 401, /api/sessions is 401', async () => {
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 401);
  const api = await fetch(`${base}/api/sessions`);
  assert.equal(api.status, 401);
});

test('bad code rejected; good code sets HttpOnly cookie and enters', async () => {
  const bad = await fetch(`${base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: 'wrong-code', name: 'x' }).toString(),
  });
  assert.equal(bad.status, 401);

  const { code } = auth.makeCode('approve');
  const good = await fetch(`${base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, name: 'My Phone' }).toString(),
  });
  assert.equal(good.status, 302);
  const setCookies = typeof good.headers.getSetCookie === 'function' ? good.headers.getSetCookie() : [good.headers.get('set-cookie') || ''];
  const sc = setCookies.find((c) => c.startsWith('shore_sess=')) || '';
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  const cookie = cookieOf(good);
  const home = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<html/i);
});

test('one-time link ?code= pairs automatically; reused link is 403 without cookie', async () => {
  const { code } = auth.makeCode('approve');
  const res = await fetch(`${base}/?code=${encodeURIComponent(code)}`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const cookie = cookieOf(res);
  assert.match(cookie, /^shore_sess=/);
  const again = await fetch(`${base}/?code=${encodeURIComponent(code)}`, { redirect: 'manual' });
  assert.equal(again.status, 403);
  // 旧链接 + 有效 cookie：直接放行，不卡在过期页
  const withCookie = await fetch(`${base}/?code=${encodeURIComponent(code)}`, { redirect: 'manual', headers: { cookie } });
  assert.equal(withCookie.status, 200);
  assert.match(await withCookie.text(), /<html/i);
});

test('approve device can read and send; readonly is blocked on writes', async () => {
  const approve = await pairVia('approve');
  const list = await fetch(`${base}/api/sessions`, { headers: { cookie: approve } });
  assert.equal(list.status, 200);
  const j = await list.json();
  assert.equal(j.sessions[0].id, 'session-1');
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie: approve } })).json();
  assert.equal(me.device.permission, 'approve');

  const send = await fetch(`${base}/api/sessions/session-1/send`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '你好' }),
  });
  assert.equal(send.status, 200);
  assert.deepEqual(calls.prompts.at(-1), ['session-1', '你好']);

  const stop = await fetch(`${base}/api/sessions/session-1/stop`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(stop.status, 200);
  assert.deepEqual(calls.cancels.at(-1), 'session-1');

  const readonly = await pairVia('readonly');
  const rlist = await fetch(`${base}/api/sessions`, { headers: { cookie: readonly } });
  assert.equal(rlist.status, 200);
  const rsend = await fetch(`${base}/api/sessions/session-1/send`, {
    method: 'POST',
    headers: { cookie: readonly, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '不该发出去' }),
  });
  assert.equal(rsend.status, 403);
  const rnew = await fetch(`${base}/api/sessions/new`, {
    method: 'POST',
    headers: { cookie: readonly, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(rnew.status, 403);
});

test('revoked device cookie is rejected immediately', async () => {
  const cookie = await pairVia('approve');
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie } })).json();
  const dev = auth.list().find((d) => d.id === me.device.id);
  auth.revoke(dev.id);
  const after = await fetch(`${base}/api/sessions`, { headers: { cookie } });
  assert.equal(after.status, 401);
});

test('bad Host header is forbidden (DNS rebinding gate)', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: '/__ping',
      method: 'GET',
      headers: { host: 'evil.example.com' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('empty message and too-long message are rejected', async () => {
  const cookie = await pairVia('approve');
  const empty = await fetch(`${base}/api/sessions/session-1/send`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  assert.equal(empty.status, 400);
  const long = await fetch(`${base}/api/sessions/session-1/send`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(6001) }),
  });
  assert.equal(long.status, 400);
});

test('origins endpoint requires sessionId', async () => {
  const cookie = await pairVia('approve');
  const res = await fetch(`${base}/api/origins`, { headers: { cookie } });
  assert.equal(res.status, 400);
  const ok = await fetch(`${base}/api/origins?sessionId=session-1`, { headers: { cookie } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ok, true);
});

test('pending list requires auth; decide/answer need approve; readonly blocked', async () => {
  resetInteractions();
  const noCookie = await fetch(`${base}/api/pending`);
  assert.equal(noCookie.status, 401);

  const approve = await pairVia('approve');
  const p = await fetch(`${base}/api/pending`, { headers: { cookie: approve } });
  assert.equal(p.status, 200);
  const pj = await p.json();
  assert.equal(pj.approvals.length, 1);
  assert.equal(pj.questions.length, 1);

  const allow = await fetch(`${base}/api/approvals/apr-1/decide`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  });
  assert.equal(allow.status, 200);
  assert.equal((await allow.json()).outcome, 'allowed-once');

  const bad = await fetch(`${base}/api/approvals/apr-1/decide`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'maybe' }),
  });
  assert.equal(bad.status, 400);

  const missing = await fetch(`${base}/api/approvals/apr-404/decide`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  });
  assert.equal(missing.status, 404);

  const ans = await fetch(`${base}/api/questions/q-1/answer`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ answers: [{ id: 'q1', selected: ['A'] }] }),
  });
  assert.equal(ans.status, 200);
  assert.equal((await ans.json()).ok, true);

  const readonly = await pairVia('readonly');
  const blocked = await fetch(`${base}/api/approvals/apr-1/decide`, {
    method: 'POST',
    headers: { cookie: readonly, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  });
  assert.equal(blocked.status, 403);
  const blockedQ = await fetch(`${base}/api/questions/q-1/answer`, {
    method: 'POST',
    headers: { cookie: readonly, 'content-type': 'application/json' },
    body: JSON.stringify({ answers: [{ id: 'q1', selected: ['A'] }] }),
  });
  assert.equal(blockedQ.status, 403);
});

test('security headers on HTML responses', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('logout clears cookie and revokes the device', async () => {
  const cookie = await pairVia('approve');
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie } })).json();
  const res = await fetch(`${base}/api/logout`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.loggedOut, true);
  const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie().join(';') : (res.headers.get('set-cookie') || '');
  assert.match(sc, /Max-Age=0/);
  const after = await fetch(`${base}/api/sessions`, { headers: { cookie } });
  assert.equal(after.status, 401);
  const dev = auth.list().find((d) => d.id === me.device.id);
  assert.equal(dev.revoked, true);
  // 未登录不能 logout
  const anon = await fetch(`${base}/api/logout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(anon.status, 401);
});

test('pairing attempts are rate-limited per source (10 bad tries → 429)', async () => {
  const ip = '203.0.113.77';
  for (let i = 0; i < 10; i += 1) {
    const r = await fetch(`${base}/auth`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
      body: new URLSearchParams({ code: `wrong-${i}-xxxx`, name: 'x' }).toString(),
    });
    assert.equal(r.status, 401);
  }
  const blocked = await fetch(`${base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
    body: new URLSearchParams({ code: 'wrong-again', name: 'x' }).toString(),
  });
  assert.equal(blocked.status, 429);
  // 另一个来源不受影响，用合法码仍能配对
  const { code } = auth.makeCode('approve');
  const ok = await fetch(`${base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.78' },
    body: new URLSearchParams({ code, name: 'Other' }).toString(),
  });
  assert.equal(ok.status, 302);
});

test('queue endpoints: list needs cookie; update needs approve and a valid action', async () => {
  const noCookie = await fetch(`${base}/api/sessions/session-1/queue`);
  assert.equal(noCookie.status, 401);

  const readonly = await pairVia('readonly');
  const list = await fetch(`${base}/api/sessions/session-1/queue`, { headers: { cookie: readonly } });
  assert.equal(list.status, 200);
  const lj = await list.json();
  assert.equal(lj.available, true);
  assert.equal(lj.items[0].id, 'm1');

  const blocked = await fetch(`${base}/api/sessions/session-1/queue/m1`, {
    method: 'POST',
    headers: { cookie: readonly, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'remove' }),
  });
  assert.equal(blocked.status, 403);

  const approve = await pairVia('approve');
  const ok = await fetch(`${base}/api/sessions/session-1/queue/m1`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'remove' }),
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ok, true);

  const bad = await fetch(`${base}/api/sessions/session-1/queue/m1`, {
    method: 'POST',
    headers: { cookie: approve, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'boom' }),
  });
  assert.equal(bad.status, 400);
});
