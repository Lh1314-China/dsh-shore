// 0.9.0 Phase C2：E2EE v2（附件二进制信封 + SSE 加密 + 客户端 SSE 帧解析）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';
import { createAttachmentReader } from '../src/attachments.js';
import { createEventsHub } from '../src/events.js';
import {
  deriveE2eeKey, makeE2eeKeyString, encryptJson, decryptEnvelope,
  encryptBytes, decryptEnvelopeBytes, e2eeActivationProof, e2eeDisableProof,
} from '../src/e2ee.js';
import { parseSseChunk, parseSseFrame, classifySseFrame, isEncryptedResponse, classifyE2eResponse, decideApiResponse } from '../public/ui-logic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const log = { info() {}, warn() {}, error() {}, debug() {} };

// ── 1a：二进制信封 ──

test('E2EE 二进制信封：往返（空 Buffer / 二进制非 UTF-8）、格式 v1:base64url', () => {
  const key = deriveE2eeKey(makeE2eeKeyString());
  const aad = 'GET /api/attachments/sha256:abc';
  // 空 Buffer
  const envEmpty = encryptBytes(Buffer.alloc(0), key, aad);
  assert.match(envEmpty, /^v1:[A-Za-z0-9_-]+$/);
  const outEmpty = decryptEnvelopeBytes(envEmpty, key, aad);
  assert.ok(Buffer.isBuffer(outEmpty));
  assert.equal(outEmpty.length, 0);
  // 全部 0..255 字节（非 UTF-8 也能原样还原）
  const bin = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const env = encryptBytes(bin, key, aad);
  assert.match(env, /^v1:[A-Za-z0-9_-]+$/);
  assert.notEqual(env, encryptBytes(bin, key, aad), '每次随机 IV，密文应不同');
  const out = decryptEnvelopeBytes(env, key, aad);
  assert.ok(Buffer.isBuffer(out));
  assert.deepEqual(out, bin);
});

test('E2EE 二进制信封：AAD 不符 / 错 key / 篡改 / 格式错 必 throw', () => {
  const key = deriveE2eeKey(makeE2eeKeyString());
  const env = encryptBytes(Buffer.from([1, 2, 3, 4, 250, 251]), key, 'GET /api/attachments/sha256:aa');
  assert.throws(() => decryptEnvelopeBytes(env, key, 'GET /api/attachments/sha256:bb'));
  assert.throws(() => decryptEnvelopeBytes(env, deriveE2eeKey(makeE2eeKeyString()), 'GET /api/attachments/sha256:aa'));
  const raw = Buffer.from(env.slice(3), 'base64url');
  raw[raw.length - 1] ^= 0xff;
  assert.throws(() => decryptEnvelopeBytes(`v1:${raw.toString('base64url')}`, key, 'GET /api/attachments/sha256:aa'));
  assert.throws(() => decryptEnvelopeBytes('not-v1:x', key, 'a'));
  assert.throws(() => decryptEnvelopeBytes('v1:AAAA', key, 'a'));
});

test('E2EE JSON 信封行为不变，且与二进制信封同格式（但不互读）', () => {
  const key = deriveE2eeKey(makeE2eeKeyString());
  const aad = 'POST /api/x';
  const env = encryptJson({ hello: '世界' }, key, aad);
  assert.match(env, /^v1:[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(decryptEnvelope(env, key, aad)), { hello: '世界' });
  assert.throws(() => decryptEnvelope(env, key, 'POST /api/y'));
  // JSON 明文不以合法二进制信封语义互读：decryptEnvelopeBytes 拿到的是 JSON 字节
  assert.equal(decryptEnvelopeBytes(env, key, aad).toString('utf8'), JSON.stringify({ hello: '世界' }));
  // 二进制信封用 decryptEnvelope 会得到非 JSON 文本（可接受）；同为 v1 格式
  const benv = encryptBytes(Buffer.from([0xff, 0x00]), key, aad);
  assert.match(benv, /^v1:[A-Za-z0-9_-]+$/);
});

// ── 2a：SSE 单元（明文 + e2e 客户端）──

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

test('SSE hub v2：明文客户端保持旧 JSON；e2e 客户端收到 {e2e:v1} 可解；错 AAD 解不开；ping 明文', async () => {
  const hub = createEventsHub({ heartbeatMs: 10 });
  const key = deriveE2eeKey(makeE2eeKeyString());
  const aad = 'GET /api/events';
  const plainRes = fakeRes();
  const e2eRes = fakeRes();
  const c1 = hub.subscribe(fakeReq(), plainRes);
  const c2 = hub.subscribe(fakeReq(), e2eRes, { e2eKey: key, e2eAad: aad });
  assert.equal(hub.count(), 2);

  hub.broadcast('session-1', 'assistant/message', 42);

  const plainAll = plainRes.chunks.join('');
  assert.match(plainAll, /event: change\ndata: \{"sessionId":"session-1","type":"assistant\/message","seq":42,"at":\d+\}\n\n/);
  const plainData = plainAll.split('\n').find((l) => l.startsWith('data: ')).slice(6);
  assert.equal(JSON.parse(plainData).sessionId, 'session-1');

  const e2eAll = e2eRes.chunks.join('');
  assert.match(e2eAll, /event: change/);
  const e2eData = e2eAll.split('\n').find((l) => l.startsWith('data: ')).slice(6);
  const outer = JSON.parse(e2eData);
  assert.equal(typeof outer.e2e, 'string');
  assert.match(outer.e2e, /^v1:/);
  assert.equal(outer.sessionId, undefined, 'e2e 帧不应带明文 sessionId');
  const inner = JSON.parse(decryptEnvelope(outer.e2e, key, aad));
  assert.equal(inner.sessionId, 'session-1');
  assert.equal(inner.type, 'assistant/message');
  assert.equal(inner.seq, 42);
  assert.equal(typeof inner.at, 'number');
  assert.throws(() => decryptEnvelope(outer.e2e, key, 'GET /api/other'));

  await new Promise((r) => setTimeout(r, 30));
  const pingAll = e2eRes.chunks.join('');
  assert.match(pingAll, /event: ping\ndata: \{"t":\d+\}\n\n/, '心跳 ping 保持明文');
  c1();
  c2();
  hub.closeAll();
  assert.equal(hub.count(), 0);
});

// ── 1b / 2b：HTTP 端到端 ──

function makeServer({ readAttachment = null, events = null, encryptJsonImpl = undefined } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-v2-'));
  const store = createStore({ dataDir: path.join(dir, 'shore') });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const sessions = {
    listSessions: async () => [],
    sessionDetail: async (id) => ({ id, messages: [] }),
    promptSession: async () => ({ accepted: true }),
    cancelSession: async () => ({ cancelled: true }),
    createSession: async () => ({ sessionId: 's' }),
    origins: async () => ({ ok: true }),
    readQueue: () => ({ available: false, items: [] }),
    updateQueueItem: async () => ({ ok: false }),
  };
  const handler = createHttpHandler({
    publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, readAttachment, events,
    ...(encryptJsonImpl ? { encryptJsonImpl } : {}),
  });
  const server = http.createServer(handler);
  return { dir, auth, server };
}

function pairCookie(auth, permission = 'approve') {
  const { code } = auth.makeCode(permission);
  const paired = auth.pair({ code, name: 'TestPhone' });
  return { cookie: `shore_sess=${paired.token}`, device: paired.device };
}

test('HTTP 附件 E2EE v2：无 header 426；带 header 返回 v1 信封可解出原 PNG；404/413 加密可解；非 e2e 原图不变', async () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0xff, 0x10, 0x20, 0x7f, 0x80]),
  ]);
  const pngHash = 'a'.repeat(64);
  const txtHash = 'b'.repeat(64);
  const bigHash = 'e'.repeat(64);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-v2-'));
  const root = path.join(dir, 'objects');
  fs.mkdirSync(path.join(root, pngHash.slice(0, 2)), { recursive: true });
  fs.writeFileSync(path.join(root, pngHash.slice(0, 2), pngHash), png);
  fs.mkdirSync(path.join(root, txtHash.slice(0, 2)), { recursive: true });
  fs.writeFileSync(path.join(root, txtHash.slice(0, 2), txtHash), Buffer.from('not an image'));
  const realRead = createAttachmentReader({ root });
  const readAttachment = (id) => (id === `sha256:${bigHash}` ? { tooLarge: true } : realRead(id));

  const { dir: srvDir, auth, server } = makeServer({ readAttachment });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 非 e2e 设备：原图 + image/png + immutable
    const plainDev = pairCookie(auth);
    const plainImg = await fetch(`${base}/api/attachments/sha256:${pngHash}`, { headers: { cookie: plainDev.cookie } });
    assert.equal(plainImg.status, 200);
    assert.equal(plainImg.headers.get('content-type'), 'image/png');
    assert.match(plainImg.headers.get('cache-control'), /immutable/);
    assert.deepEqual(Buffer.from(await plainImg.arrayBuffer()), png);

    // e2e 设备
    const e2eDev = pairCookie(auth);
    const prov = auth.e2eeProvision(e2eDev.device.id);
    assert.ok(auth.e2eeActivate(e2eDev.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const encHeaders = { cookie: e2eDev.cookie, 'x-shore-e2e': '1' };

    // 无 header → 426
    const noHeader = await fetch(`${base}/api/attachments/sha256:${pngHash}`, { headers: { cookie: e2eDev.cookie } });
    assert.equal(noHeader.status, 426);

    // 带 header → 200 text/plain x-shore-e2e=1 no-store，body 是 v1 信封
    const enc = await fetch(`${base}/api/attachments/sha256:${pngHash}`, { headers: encHeaders });
    assert.equal(enc.status, 200);
    assert.equal(enc.headers.get('x-shore-e2e'), '1');
    assert.match(enc.headers.get('content-type'), /^text\/plain/);
    assert.equal(enc.headers.get('cache-control'), 'no-store');
    assert.equal(enc.headers.get('x-content-type-options'), 'nosniff');
    const bodyText = await enc.text();
    assert.match(bodyText, /^v1:/);
    assert.equal(Number(enc.headers.get('content-length')), Buffer.byteLength(bodyText));
    const out = decryptEnvelopeBytes(bodyText, keyBuf, `GET /api/attachments/sha256:${pngHash}`);
    assert.deepEqual(out, png);

    // 不存在 / 非图片 / 过大：状态正确，JSON 响应自动加密可用 key 解
    const missing = await fetch(`${base}/api/attachments/sha256:${'f'.repeat(64)}`, { headers: encHeaders });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('x-shore-e2e'), '1');
    const mOuter = await missing.json();
    const mInner = JSON.parse(decryptEnvelope(mOuter.e2e, keyBuf, `GET /api/attachments/sha256:${'f'.repeat(64)}`));
    assert.equal(mInner.ok, false);

    const notImg = await fetch(`${base}/api/attachments/sha256:${txtHash}`, { headers: encHeaders });
    assert.equal(notImg.status, 404);

    const tooBig = await fetch(`${base}/api/attachments/sha256:${bigHash}`, { headers: encHeaders });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.headers.get('x-shore-e2e'), '1');
    const bOuter = await tooBig.json();
    const bInner = JSON.parse(decryptEnvelope(bOuter.e2e, keyBuf, `GET /api/attachments/sha256:${bigHash}`));
    assert.equal(bInner.ok, false);

    // 编码过的 %3A 路径也兼容（按解码后的 attachmentId 查）
    const encoded = await fetch(`${base}/api/attachments/sha256%3A${pngHash}`, { headers: encHeaders });
    assert.equal(encoded.status, 200);
    const encBody = await encoded.text();
    assert.deepEqual(
      decryptEnvelopeBytes(encBody, keyBuf, `GET /api/attachments/sha256%3A${pngHash}`),
      png,
    );
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /api/events E2EE v2：无 header 426；带 header 流里 change 为 {e2e} 可解；非 e2e 明文兼容', async () => {
  const events = createEventsHub({ heartbeatMs: 100000 });
  const { dir, auth, server } = makeServer({ events });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const e2eDev = pairCookie(auth);
    const prov = auth.e2eeProvision(e2eDev.device.id);
    assert.ok(auth.e2eeActivate(e2eDev.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);

    const noHeader = await fetch(`${base}/api/events`, { headers: { cookie: e2eDev.cookie } });
    assert.equal(noHeader.status, 426);
    assert.equal((await noHeader.json()).error, 'e2ee_required');

    const ac = new AbortController();
    let res;
    try {
      res = await fetch(`${base}/api/events`, {
        headers: { cookie: e2eDev.cookie, 'x-shore-e2e': '1' },
        signal: ac.signal,
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/event-stream/);
      assert.equal(res.headers.get('x-shore-e2e'), '1', 'E2EE SSE 响应必须带加密头（客户端据此防降级）');
      // 等订阅建立后广播
      await new Promise((r) => setTimeout(r, 30));
      events.broadcast('session-9', 'assistant/message', 7);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let data = null;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('SSE 读超时')), 2000)),
        ]);
        if (done) break;
        const parsed = parseSseChunk(buf, dec.decode(value, { stream: true }));
        buf = parsed.rest;
        for (const evt of parsed.events) {
          if (evt.event === 'change') { data = evt.data; break; }
        }
        if (data) break;
      }
      assert.ok(data, '应收到 change 帧');
      const outer = JSON.parse(data);
      assert.equal(typeof outer.e2e, 'string');
      assert.match(outer.e2e, /^v1:/);
      const payload = JSON.parse(decryptEnvelope(outer.e2e, keyBuf, 'GET /api/events'));
      assert.equal(payload.sessionId, 'session-9');
      assert.equal(payload.type, 'assistant/message');
      assert.equal(payload.seq, 7);
      try { await reader.cancel(); } catch { /* ignore */ }
    } finally {
      ac.abort();
    }

    // 非 e2e 设备：明文 EventSource 兼容
    const plainDev = pairCookie(auth);
    const ac2 = new AbortController();
    try {
      const res2 = await fetch(`${base}/api/events`, { headers: { cookie: plainDev.cookie }, signal: ac2.signal });
      assert.equal(res2.status, 200);
      await new Promise((r) => setTimeout(r, 30));
      events.broadcast('session-plain', 'assistant/message', 1);
      const reader2 = res2.body.getReader();
      const dec2 = new TextDecoder();
      let buf2 = '';
      let plainData = null;
      const deadline2 = Date.now() + 3000;
      while (Date.now() < deadline2) {
        const { value, done } = await reader2.read();
        if (done) break;
        const parsed = parseSseChunk(buf2, dec2.decode(value, { stream: true }));
        buf2 = parsed.rest;
        for (const evt of parsed.events) {
          if (evt.event === 'change') { plainData = evt.data; break; }
        }
        if (plainData) break;
      }
      assert.ok(plainData, '非 e2e 应收到明文 change 帧');
      const obj = JSON.parse(plainData);
      assert.equal(obj.sessionId, 'session-plain');
      assert.equal(obj.e2e, undefined);
      try { await reader2.cancel(); } catch { /* ignore */ }
    } finally {
      ac2.abort();
    }
  } finally {
    events.closeAll();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2c：SSE 帧解析纯函数 ──

test('ui-logic parseSseChunk：跨 chunk 分帧、多行 data、CRLF、只含 data、event 行、忽略 retry/注释', () => {
  // 基本 + retry 帧（无 data 忽略）
  let r = parseSseChunk('', 'retry: 3000\n\nevent: change\ndata: {"a":1}\n\n');
  assert.deepEqual(r.events, [{ event: 'change', data: '{"a":1}' }]);
  assert.equal(r.rest, '');

  // 跨 chunk：帧被切在中间
  r = parseSseChunk('', 'event: chan');
  assert.deepEqual(r.events, []);
  assert.equal(r.rest, 'event: chan');
  r = parseSseChunk(r.rest, 'ge\ndata: {"a"');
  assert.deepEqual(r.events, []);
  r = parseSseChunk(r.rest, ':2}\n\nevent: ping\ndata: {"t":1}\n\n');
  assert.deepEqual(r.events, [
    { event: 'change', data: '{"a":2}' },
    { event: 'ping', data: '{"t":1}' },
  ]);
  assert.equal(r.rest, '');

  // 多行 data 用 \n 连接
  r = parseSseChunk('', 'event: change\ndata: line1\ndata: line2\n\n');
  assert.deepEqual(r.events, [{ event: 'change', data: 'line1\nline2' }]);

  // CRLF（含跨 chunk 的 \r|\n）
  r = parseSseChunk('', 'event: change\r\ndata: {"x":1}\r');
  assert.deepEqual(r.events, []);
  r = parseSseChunk(r.rest, '\n\r\n');
  assert.deepEqual(r.events, [{ event: 'change', data: '{"x":1}' }]);

  // 只含 data（默认 event=message）
  r = parseSseChunk('', 'data: {"t":123}\n\n');
  assert.deepEqual(r.events, [{ event: 'message', data: '{"t":123}' }]);

  // 注释行忽略；data 冒号后的单个空格去掉；无空格保留
  r = parseSseChunk('', ': hello\ndata:{"k":"v"}\n\n');
  assert.deepEqual(r.events, [{ event: 'message', data: '{"k":"v"}' }]);

  // 半帧留在 rest，等下一块
  r = parseSseChunk('', 'event: change\ndata: {"partial"');
  assert.deepEqual(r.events, []);
  assert.equal(r.rest, 'event: change\ndata: {"partial"');
  assert.equal(parseSseFrame('event: x\n\n'), null);
});

test('客户端源码接线：E2EE 附件 / SSE / 版本 / CSP blob', () => {
  const app = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  assert.match(app, /function e2eDecryptBytes/);
  assert.match(app, /function fetchAttachment/);
  assert.match(app, /attachmentObjectUrls/);
  assert.match(app, /clearAttachmentCache/);
  assert.match(app, /x-shore-e2e/);
  assert.match(app, /parseSseChunk/);
  assert.match(app, /classifySseFrame\(/);
  assert.match(app, /decideApiResponse\(/);
  // 0.11.1 P2-1：帧分类后按 cls.envelope 解密（原断言 msg.e2e 随重构更新，行为测试见 pwa-c1/events）
  assert.match(app, /e2eDecrypt\(cls\.envelope, 'GET \/api\/events'\)/);
  assert.match(app, /'GET ' \+ pathname/);
  const httpSrc = fs.readFileSync(path.join(ROOT, 'src', 'http.js'), 'utf8');
  assert.match(httpSrc, /img-src 'self' blob: data:/);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.13.5');
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /## 0\.13\.5 — 2026-12-17/);
  assert.match(changelog, /## 0\.13\.4 — 2026-12-16/);
  assert.match(changelog, /## 0\.13\.3 — 2026-12-16/);
  assert.match(changelog, /## 0\.13\.2 — 2026-12-16/);
  assert.match(changelog, /## 0\.13\.0 — 2026-12-16/);
  assert.match(changelog, /## 0\.11\.1 — 2026-12-15/);
  assert.match(changelog, /## 0\.11\.0 — 2026-12-15/);
  assert.match(changelog, /## 0\.10\.1 — 2026-12-15/);
  assert.match(changelog, /## 0\.10\.0 — 2026-12-15/);
  assert.match(changelog, /## 0\.9\.0 — 2026-12-15/);
});

// ── 0.10.0 P0-1 / P1-1 ──

test('P0-1 HTTP /api/e2ee/disable 需要口令证明：缺/错/空 → 400 不关闭；正确 → 200 清 key；无 e2ee 幂等；明文 426', async () => {
  const { dir, auth, server } = makeServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const dev = pairCookie(auth, 'approve');
    const prov = auth.e2eeProvision(dev.device.id);
    assert.ok(auth.e2eeActivate(dev.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const aad = 'POST /api/e2ee/disable';
    const encHeaders = { cookie: dev.cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' };
    const callDisable = (bodyText) => fetch(`${base}/api/e2ee/disable`, { method: 'POST', headers: encHeaders, body: bodyText });
    const decryptRes = async (res) => {
      assert.equal(res.headers.get('x-shore-e2e'), '1', 'e2e 设备的错误/成功响应都应加密');
      const outer = await res.json();
      assert.equal(typeof outer.e2e, 'string');
      return JSON.parse(decryptEnvelope(outer.e2e, keyBuf, aad));
    };

    // 明文（无 header）→ 426（在 proof 校验之前）
    const plain = await fetch(`${base}/api/e2ee/disable`, { method: 'POST', headers: { cookie: dev.cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(plain.status, 426);
    assert.equal((await plain.json()).error, 'e2ee_required');

    // 空对象（无 proof）
    let r = await callDisable(JSON.stringify({ e2e: encryptJson({}, keyBuf, aad) }));
    assert.equal(r.status, 400);
    let inner = await decryptRes(r);
    assert.equal(inner.error, 'e2ee_disable_failed');
    assert.equal(inner.message, '关闭加密需要口令证明');

    // 错 proof
    r = await callDisable(JSON.stringify({ e2e: encryptJson({ proof: 'wrong-proof' }, keyBuf, aad) }));
    assert.equal(r.status, 400);
    inner = await decryptRes(r);
    assert.equal(inner.error, 'e2ee_disable_failed');

    // 空 body（有 header 但无信封）
    r = await callDisable('');
    assert.equal(r.status, 400);
    inner = await decryptRes(r);
    assert.equal(inner.error, 'e2ee_disable_failed');

    // 设备仍处于 e2ee：加密请求依旧可用
    let devNow = auth.list().find((d) => d.id === dev.device.id);
    assert.equal(devNow.e2ee, true);
    const me = await fetch(`${base}/api/me`, { headers: { cookie: dev.cookie, 'x-shore-e2e': '1' } });
    assert.equal(me.status, 200);
    const meOuter = await me.json();
    const meInner = JSON.parse(decryptEnvelope(meOuter.e2e, keyBuf, 'GET /api/me'));
    assert.equal(meInner.ok, true);

    // 正确 proof → 200，e2ee false，key 清空（响应仍是加密的）
    r = await callDisable(JSON.stringify({ e2e: encryptJson({ proof: e2eeDisableProof(prov.key) }, keyBuf, aad) }));
    assert.equal(r.status, 200);
    inner = await decryptRes(r);
    assert.equal(inner.ok, true);
    assert.equal(inner.e2ee, false);
    assert.equal(inner.disabled, true);
    devNow = auth.list().find((d) => d.id === dev.device.id);
    assert.equal(devNow.e2ee, false);

    // 之后再带 header → 409（e2ee_not_active）
    const after = await fetch(`${base}/api/me`, { headers: { cookie: dev.cookie, 'x-shore-e2e': '1' } });
    assert.equal(after.status, 409);

    // 非 e2e 设备调 disable → 200 幂等 disabled:false（不要求 proof）
    const plainDev = pairCookie(auth, 'approve');
    const idle = await fetch(`${base}/api/e2ee/disable`, { method: 'POST', headers: { cookie: plainDev.cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(idle.status, 200);
    const idleJson = await idle.json();
    assert.equal(idleJson.ok, true);
    assert.equal(idleJson.e2ee, false);
    assert.equal(idleJson.disabled, false);

    // 本机工具 auth.e2eeDisable 不受 HTTP proof 约束，仍可直接关闭并清 key
    const toolDev = pairCookie(auth, 'approve');
    const p2 = auth.e2eeProvision(toolDev.device.id);
    auth.e2eeActivate(toolDev.device.id, e2eeActivationProof(p2.key));
    const offDev = auth.e2eeDisable(toolDev.device.id);
    assert.ok(offDev);
    const rawRec = auth.list().find((d) => d.id === toolDev.device.id);
    assert.equal(rawRec.e2ee, false);
    const diskDevices = JSON.parse(fs.readFileSync(path.join(dir, 'shore', 'devices.json'), 'utf8'));
    const diskDev = (Array.isArray(diskDevices) ? diskDevices : diskDevices.devices || [])
      .find((d) => d.id === toolDev.device.id);
    assert.ok(diskDev);
    assert.equal(diskDev.e2e, false);
    assert.equal(diskDev.e2eKey, '', '本机工具关闭后 e2eKey 必须清空');
    // 再调 HTTP disable（e2eKey 已空）→ 幂等 200
    const again = await fetch(`${base}/api/e2ee/disable`, { method: 'POST', headers: { cookie: toolDev.cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).disabled, false);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1 服务端：响应加密失败 → 500 纯错误（无加密头、不含敏感数据、connection: close）', async () => {
  const { dir, auth, server } = makeServer({
    encryptJsonImpl: () => { throw new Error('encrypt boom'); },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const dev = pairCookie(auth, 'approve');
    const prov = auth.e2eeProvision(dev.device.id);
    auth.e2eeActivate(dev.device.id, e2eeActivationProof(prov.key));
    const res = await fetch(`${base}/api/me`, { headers: { cookie: dev.cookie, 'x-shore-e2e': '1' } });
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('x-shore-e2e'), null, '失败响应不得带 x-shore-e2e 头');
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    assert.equal(String(res.headers.get('connection') || '').toLowerCase(), 'close');
    const text = await res.text();
    const j = JSON.parse(text);
    assert.deepEqual(j, { ok: false, error: 'e2ee_encrypt_failed', message: '响应加密失败' });
    assert.equal(text.includes(dev.device.id), false, '不得泄漏设备数据');
    assert.equal(text.includes('TestPhone'), false, '不得泄漏设备数据');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1 / P1-F 客户端纯函数：响应加密头检测 + 分类矩阵（有头/无头 × 200/401/409/426/500）+ 409 body error 决策', () => {
  assert.equal(isEncryptedResponse(new Headers({ 'x-shore-e2e': '1' })), true);
  assert.equal(isEncryptedResponse(new Headers({ 'x-shore-e2e': '0' })), false);
  assert.equal(isEncryptedResponse(new Headers()), false);
  assert.equal(isEncryptedResponse({ 'x-shore-e2e': '1' }), true);
  assert.equal(isEncryptedResponse(null), false);

  // 非 E2EE 模式：任何状态/头都保持旧明文行为
  for (const status of [200, 401, 409, 426, 500]) {
    for (const hasE2eHeader of [false, true]) {
      assert.equal(classifyE2eResponse({ e2eOn: false, status, hasE2eHeader }), 'plain');
    }
  }

  // 带 x-shore-e2e: 1 头 → 一律 decrypt（仍由调用方校验 v1 信封，解密失败报错）
  for (const status of [200, 401, 409, 426, 500]) {
    assert.equal(classifyE2eResponse({ e2eOn: true, status, hasE2eHeader: true }), 'decrypt', `有头 status=${status}`);
  }

  // 无头：401 → unauthorized（明文登录失效控制响应，放行给 401 处理）
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 401, hasE2eHeader: false }), 'unauthorized');
  // 无头：409 → conflict_plain（放行给调用方安全读 body 判断 e2ee_not_active）
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 409, hasE2eHeader: false }), 'conflict_plain');
  // 无头：426 → e2ee_required
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 426, hasE2eHeader: false }), 'e2ee_required');
  // 无头：其它（200/400/403/500）→ downgrade
  for (const status of [200, 400, 403, 500]) {
    assert.equal(classifyE2eResponse({ e2eOn: true, status, hasE2eHeader: false }), 'downgrade', `无头 status=${status}`);
  }

  // decideApiResponse（api() 使用的最终决策）：409 无头只有 body error === e2ee_not_active 才放行
  assert.equal(decideApiResponse({ e2eOn: true, status: 409, hasE2eHeader: false, bodyError: 'e2ee_not_active' }), 'e2ee_not_active');
  assert.equal(decideApiResponse({ e2eOn: true, status: 409, hasE2eHeader: false, bodyError: 'other_error' }), 'downgrade');
  assert.equal(decideApiResponse({ e2eOn: true, status: 409, hasE2eHeader: false, bodyError: undefined }), 'downgrade');
  assert.equal(decideApiResponse({ e2eOn: true, status: 409, hasE2eHeader: false }), 'downgrade');
  // 非 409 的决策与 classifyE2eResponse 一致（顺序：401/426 不被降级判定吃掉）
  assert.equal(decideApiResponse({ e2eOn: true, status: 401, hasE2eHeader: false, bodyError: 'anything' }), 'unauthorized');
  assert.equal(decideApiResponse({ e2eOn: true, status: 426, hasE2eHeader: false, bodyError: 'anything' }), 'e2ee_required');
  assert.equal(decideApiResponse({ e2eOn: true, status: 200, hasE2eHeader: false, bodyError: 'e2ee_not_active' }), 'downgrade');
  assert.equal(decideApiResponse({ e2eOn: true, status: 409, hasE2eHeader: true, bodyError: 'e2ee_not_active' }), 'decrypt');
  assert.equal(decideApiResponse({ e2eOn: false, status: 401, hasE2eHeader: false }), 'plain');
});
