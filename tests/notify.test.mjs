import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNotifier, DEFAULT_BARK_URL } from '../src/notify.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));

function makeLog() {
  const lines = [];
  return { lines, info: (m) => lines.push(String(m)), debug() {}, error: (m) => lines.push(String(m)) };
}

test('notifier：通道配置为空时不发请求；hasAnyChannel 为 false', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 200 }; };
  const log = makeLog();
  const n = createNotifier({ cfg: {}, log, fetchImpl, push: null });
  assert.equal(n.hasAnyChannel(), false);
  const r = await n.notify({ title: 't', body: 'b', tag: 'x' });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 0);
  assert.equal(r.channels.bark.disabled, true);
  assert.equal(r.channels.telegram.disabled, true);
  assert.equal(r.channels.webpush.disabled, true);
  assert.equal(n.status().channels.bark.enabled, false);
  assert.equal(n.status().channels.telegram.enabled, false);
});

test('notifier：webpush 转发 + hasAnyChannel（push 有订阅）', async () => {
  const seen = [];
  const push = {
    hasSubscriptions: () => true,
    list: () => [{ id: 'a' }, { id: 'b' }],
    notify: async (payload) => { seen.push(payload); return { ok: true, sent: 2, removed: 0, total: 2 }; },
  };
  const n = createNotifier({ cfg: {}, log: makeLog(), fetchImpl: async () => ({ status: 200 }), push });
  assert.equal(n.hasAnyChannel(), true);
  const r = await n.notify({ title: '助手回复了', body: '标题', tag: 'turn-1' });
  assert.equal(r.ok, true);
  assert.equal(r.channels.webpush.sent, 2);
  assert.deepEqual(seen[0], { title: '助手回复了', body: '标题', tag: 'turn-1' });
  assert.equal(n.status().channels.webpush.subscriptions, 2);
});

test('notifier：Bark 配置后 URL/JSON 形状正确（默认 URL 与自定义 URL）', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 200 }; };
  const n = createNotifier({ cfg: { barkKey: 'bark-secret-1' }, log: makeLog(), fetchImpl });
  assert.equal(n.hasAnyChannel(), true);
  assert.equal(n.status().channels.bark.enabled, true);
  const r = await n.notify({ title: 'T', body: 'B', tag: 'tag' });
  assert.equal(r.channels.bark.ok, true);
  assert.equal(r.channels.bark.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DEFAULT_BARK_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.ok(calls[0].init.signal, '应带超时 AbortSignal');
  const json = JSON.parse(calls[0].init.body);
  assert.deepEqual(json, { device_key: 'bark-secret-1', title: 'T', body: 'B', group: 'shore' });

  const calls2 = [];
  const n2 = createNotifier({
    cfg: { barkKey: 'k', barkPushUrl: 'https://bark.example/push' },
    log: makeLog(),
    fetchImpl: async (url, init) => { calls2.push({ url, init }); return { status: 200 }; },
  });
  await n2.notify({ title: 'T2', body: 'B2', tag: 't' });
  assert.equal(calls2[0].url, 'https://bark.example/push');
});

test('notifier：Telegram 需 token + chatId 同时配置；仅在两者都有时启用', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 200 }; };
  const onlyToken = createNotifier({ cfg: { telegramBotToken: 'tok' }, log: makeLog(), fetchImpl });
  assert.equal(onlyToken.hasAnyChannel(), false);
  await onlyToken.notify({ title: 't', body: 'b' });
  assert.equal(calls.length, 0);

  const token = '123456:SUPER_SECRET_TOKEN';
  const n = createNotifier({ cfg: { telegramBotToken: token, telegramChatId: '-100123' }, log: makeLog(), fetchImpl });
  assert.equal(n.hasAnyChannel(), true);
  const r = await n.notify({ title: '标题', body: '正文', tag: 't' });
  assert.equal(r.channels.telegram.ok, true);
  assert.equal(r.channels.telegram.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.telegram.org/bot${token}/sendMessage`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.ok(calls[0].init.signal);
  const json = JSON.parse(calls[0].init.body);
  assert.deepEqual(json, { chat_id: '-100123', text: '标题\n正文', disable_web_page_preview: true });
});

test('notifier：一个通道抛错/非 2xx 不影响另一个；notify 永不抛', async () => {
  const log = makeLog();
  const cfg = {
    barkKey: 'BARK_KEY_ABC',
    telegramBotToken: '999:TG_TOKEN_XYZ',
    telegramChatId: '42',
  };
  // bark 抛错，telegram 200
  const n1 = createNotifier({
    cfg, log,
    fetchImpl: async (url) => {
      if (String(url).includes('day.app')) throw new Error('network boom');
      return { status: 200 };
    },
  });
  const r1 = await n1.notify({ title: 't', body: 'b' });
  assert.equal(r1.ok, true);
  assert.equal(r1.channels.bark.ok, false);
  assert.equal(r1.channels.telegram.ok, true);
  assert.equal(r1.channels.telegram.status, 200);

  // bark 500，telegram 500：都记录失败但返回结构仍在
  const n2 = createNotifier({ cfg, log, fetchImpl: async () => ({ status: 500 }) });
  const r2 = await n2.notify({ title: 't', body: 'b' });
  assert.equal(r2.ok, true);
  assert.equal(r2.channels.bark.ok, false);
  assert.equal(r2.channels.bark.status, 500);
  assert.equal(r2.channels.telegram.ok, false);
  assert.equal(r2.channels.telegram.status, 500);

  // push.notify 抛错也不影响 webpush 外的其它通道
  const n3 = createNotifier({
    cfg, log,
    push: { hasSubscriptions: () => true, list: () => [{}], notify: async () => { throw new Error('push boom'); } },
    fetchImpl: async () => ({ status: 200 }),
  });
  const r3 = await n3.notify({ title: 't', body: 'b' });
  assert.equal(r3.channels.webpush.ok, false);
  assert.equal(r3.channels.bark.ok, true);
  assert.equal(r3.channels.telegram.ok, true);
});

test('notifier：日志不泄露 barkKey / telegram token / 完整 URL', async () => {
  const log = makeLog();
  const barkKey = 'BARK_SECRET_98765';
  const token = '111222:TG_SECRET_ABCDEF';
  const n = createNotifier({
    cfg: { barkKey, telegramBotToken: token, telegramChatId: '7' },
    log,
    fetchImpl: async (url) => {
      throw new Error(`fetch failed for ${url} token=${token} key=${barkKey}`);
    },
  });
  const r = await n.notify({ title: 't', body: 'b' });
  assert.equal(r.ok, true);
  assert.equal(r.channels.bark.ok, false);
  assert.equal(r.channels.telegram.ok, false);
  const text = log.lines.join('\n');
  assert.equal(text.includes(barkKey), false, '日志不能含 barkKey');
  assert.equal(text.includes(token), false, '日志不能含 telegram token');
  assert.equal(text.includes('api.telegram.org'), false, '日志不能含完整 Telegram URL');
  assert.equal(text.includes('day.app'), false, '日志不能含 Bark URL/key');
  assert.ok(log.lines.some((l) => l.includes('bark 发送异常')));
  assert.ok(log.lines.some((l) => l.includes('telegram 发送异常')));
});

test('HTTP：/api/notify/status 不泄露 secret；/api/notify/test 需 approve 并走全通道', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-notify-http-'));
  const calls = [];
  const log = makeLog();
  const notifier = createNotifier({
    cfg: { barkKey: 'BARK_SECRET_KEY', telegramBotToken: '333:TG_SECRET_TOKEN', telegramChatId: '9' },
    log,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { status: 200 }; },
    push: null,
  });
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const sessions = { listSessions: async () => [] };
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, notifier });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const pair = async (perm) => {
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
    };
    const anon = await fetch(`${base}/api/notify/status`);
    assert.equal(anon.status, 401);

    const readonly = await pair('readonly');
    const st = await fetch(`${base}/api/notify/status`, { headers: { cookie: readonly } });
    assert.equal(st.status, 200);
    const stText = await st.text();
    assert.equal(stText.includes('BARK_SECRET_KEY'), false);
    assert.equal(stText.includes('TG_SECRET_TOKEN'), false);
    const stJson = JSON.parse(stText);
    assert.equal(stJson.ok, true);
    assert.equal(stJson.channels.bark.enabled, true);
    assert.equal(stJson.channels.telegram.enabled, true);
    assert.equal(typeof stJson.channels.webpush.subscriptions, 'number');

    const blocked = await fetch(`${base}/api/notify/test`, { method: 'POST', headers: { cookie: readonly }, body: '{}' });
    assert.equal(blocked.status, 403);

    const approve = await pair('approve');
    const ok = await fetch(`${base}/api/notify/test`, { method: 'POST', headers: { cookie: approve }, body: '{}' });
    assert.equal(ok.status, 200);
    const okJson = await ok.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.channels.bark.ok, true);
    assert.equal(okJson.channels.telegram.ok, true);
    assert.equal(calls.length, 2);
  } finally {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
