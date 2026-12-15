import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeUa() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { ecdh, pub: ecdh.getPublicKey(), auth: crypto.randomBytes(16) };
}

function decryptBody(body, ua) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPub = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen, body.length - 16);
  const tag = body.subarray(body.length - 16);
  const shared = ua.ecdh.computeSecret(asPub);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ua.pub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, ua.auth, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(tag);
  const pt = Buffer.concat([d.update(ct), d.final()]);
  return JSON.parse(pt.subarray(0, pt.length - 1).toString('utf8'));
}

test('index.js 通知触发：turn/end 带会话标题正文与 tag；待办通知带数量；统一走 notifier', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-trigger-'));
  const originalFetch = globalThis.fetch;
  const sends = [];
  const captureFetch = async (url, init) => {
    sends.push({ url: String(url), init });
    return { status: 201, ok: true };
  };
  globalThis.fetch = captureFetch; // push service 在 apply 时捕获 fetchImpl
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
  let serverPing = false;
  let port = 0;
  try {
    // 0.11.1 P3-7：port: 0 由内核分配，再从 shore status 读实际端口（消除 freePort TOCTOU 竞态）
    apply(ctx, {
      host: '127.0.0.1', port: 0, lanProxyPort: 0, dataDir: path.join(dir, 'shore'),
      autoStartTunnel: false, debug: false,
      publicUrl: 'https://node.example.test',
    });
    const deadline = Date.now() + 8000;
    while (!port && Date.now() < deadline) {
      const st = await tools.shore.execute({ action: 'status' });
      if (st.listening && Number.isInteger(st.port) && st.port > 0) port = st.port;
      else await sleep(50);
    }
    assert.ok(port > 0, 'port:0 时应从 shore status 读到实际监听端口');
    for (let i = 0; i < 80 && !serverPing; i += 1) {
      try { const r = await originalFetch(`http://127.0.0.1:${port}/__ping`); if (r.ok) serverPing = true; else await sleep(50); } catch { await sleep(50); }
    }
    assert.equal(serverPing, true);

    // 用 shore link 取配对码（publicUrl 已配，不会拉隧道），再 /auth 配对
    const link = await tools.shore.execute({ action: 'link', permission: 'approve', channel: 'public' });
    assert.equal(link.ok, true);
    assert.ok(link.code);
    const pairing = await originalFetch(`http://127.0.0.1:${port}/auth`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: link.code, name: 'TriggerPhone' }).toString(),
    });
    assert.equal(pairing.status, 302);
    const rawCookies = typeof pairing.headers.getSetCookie === 'function' ? pairing.headers.getSetCookie() : [pairing.headers.get('set-cookie') || ''];
    const cookie = (rawCookies.find((c) => c.startsWith('shore_sess=')) || '').split(';')[0];
    assert.match(cookie, /^shore_sess=/);

    const ua = makeUa();
    const subRes = await originalFetch(`http://127.0.0.1:${port}/api/push/subscribe`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/trigger',
          keys: { p256dh: ua.pub.toString('base64url'), auth: ua.auth.toString('base64url') },
        },
      }),
    });
    assert.equal(subRes.status, 200);
    assert.equal((await subRes.json()).ok, true);

    // 1) turn/end：会话标题作正文，tag=turn-<sid 后 8 位>
    const sid = 'session-abcdef1234';
    handlers['session/event'][0](
      { header: { id: sid }, projections: { values: { title: '关于潮汐的讨论' } } },
      { type: 'turn/end', seq: 9 },
    );
    for (let i = 0; i < 40 && sends.length < 1; i += 1) await sleep(20);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].url, 'https://fcm.googleapis.com/trigger');
    const p1 = decryptBody(sends[0].init.body, ua);
    assert.equal(p1.title, '助手回复了');
    assert.equal(p1.body, '关于潮汐的讨论');
    assert.equal(p1.tag, 'turn-' + sid.slice(-8));

    // 2) turn/end 无标题 → 兜底正文
    handlers['session/event'][0]({ header: { id: 'session-noname' } }, { type: 'turn/end', seq: 10 });
    for (let i = 0; i < 40 && sends.length < 2; i += 1) await sleep(20);
    assert.equal(sends.length, 2);
    const p2 = decryptBody(sends[1].init.body, ua);
    assert.equal(p2.body, '点开随身岸查看最新回复');
    assert.equal(p2.tag, 'turn-' + 'session-noname'.slice(-8));

    // 2b) 子会话 turn/end 不推通知（origin=subagent 或 delegationDepth>0）
    handlers['session/event'][0]({ header: { id: 'session-sub-origin', origin: 'subagent' } }, { type: 'turn/end', seq: 11 });
    handlers['session/event'][0]({ header: { id: 'session-sub-depth', delegationDepth: 1 } }, { type: 'turn/end', seq: 12 });
    handlers['session/event'][0]({ header: { id: 'session-sub-top' }, origin: 'subagent' }, { type: 'turn/end', seq: 13 });
    await sleep(200);
    assert.equal(sends.length, 2, '子会话 turn/end 不应触发系统通知');

    // 3) 待办审批新增 → title/body 带数量（1 个审批）
    const outcome = await handlers['approval/request'][0](
      { agent: { id: 'session-1' }, signal: new AbortController().signal },
      async () => 'allowed-once',
    );
    assert.equal(outcome, 'allowed-once');
    for (let i = 0; i < 40 && sends.length < 3; i += 1) await sleep(20);
    assert.ok(sends.length >= 3, '待办新增应触发通知');
    const pendingSend = sends.slice(2).find((s) => {
      try { return decryptBody(s.init.body, ua).title === '有待确认的事项'; } catch { return false; }
    });
    assert.ok(pendingSend, '应推一条「有待确认的事项」');
    const p3 = decryptBody(pendingSend.init.body, ua);
    assert.equal(p3.body, '有 1 个审批在等你');
    assert.equal(p3.tag, 'pending');
  } finally {
    globalThis.fetch = originalFetch;
    for (const d of effects) { try { d(); } catch { /* ignore */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
