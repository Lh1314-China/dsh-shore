// 0.13.5 发布前审计修复测试：P0-1 SSE 吊销 / P1-1 push 归属 / P1-7 E2EE_BAD / P1-8 .git 删除保护 + 空 roots
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createEventsHub } from '../src/events.js';
import { deriveE2eeKey, e2eeDisableProof } from '../src/e2ee.js';
import { createAuth } from '../src/auth.js';
import { createStore } from '../src/store.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';
import { createPushService } from '../src/push.js';
import { createFileService } from '../src/files.js';
import { apply } from '../index.js';
import { classifyE2eResponse, decideApiResponse, getE2eeErrorHeader } from '../public/ui-logic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const log = { info() {}, warn() {}, error() {}, debug() {} };
const silentLogger = { info() {}, warn() {}, debug() {}, error() {} };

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
    removeHeader() {},
    setHeader() {},
  };
}
function fakeReq() {
  const handlers = {};
  return {
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    emit(ev) { for (const f of handlers[ev] || []) f(); },
  };
}

// ── P0-1 events hub ──

test('P0-1 events.closeDevice：只断开目标设备；明文收 close 并 end；E2EE 不发明文 close 但 end；重复调用安全', () => {
  const hub = createEventsHub({ heartbeatMs: 1_000_000, maxLifetimeMs: 0 });
  const key = deriveE2eeKey('A'.repeat(43));
  const rD1Plain = fakeRes();
  const rD1E2e = fakeRes();
  const rD2 = fakeRes();
  const rAnon = fakeRes();
  hub.subscribe(fakeReq(), rD1Plain, { deviceId: 'd1' });
  hub.subscribe(fakeReq(), rD1E2e, { deviceId: 'd1', e2eKey: key, e2eAad: 'GET /api/events' });
  hub.subscribe(fakeReq(), rD2, { deviceId: 'd2' });
  hub.subscribe(fakeReq(), rAnon);
  assert.equal(hub.count(), 4);

  const closed = hub.closeDevice('d1');
  assert.equal(closed, 2);
  assert.equal(rD1Plain.ended, true);
  assert.match(rD1Plain.chunks.join(''), /event: close\ndata: \{\}\n\n/);
  assert.equal(rD1E2e.ended, true);
  assert.equal(rD1E2e.chunks.join('').includes('event: close'), false, 'E2EE 连接绝不发明文 close 帧');
  assert.equal(rD2.ended, false);
  assert.equal(rAnon.ended, false);
  assert.equal(hub.count(), 2);

  // 关闭后广播 change/stream 都不会再发给 d1（被吊销设备旧 SSE 不再收到正文）
  const d1PlainBefore = rD1Plain.chunks.length;
  const d1E2eBefore = rD1E2e.chunks.length;
  hub.broadcast('session-1', 'assistant/message', 1);
  hub.broadcastStream('session-1', { sessionId: 'session-1', turn: 1, step: 1, kind: 'text', text: 'SECRET-TEXT' });
  assert.equal(rD1Plain.chunks.length, d1PlainBefore, '已关闭的 d1 明文连接不再收到帧');
  assert.equal(rD1E2e.chunks.length, d1E2eBefore, '已关闭的 d1 E2EE 连接不再收到帧');
  assert.equal(rD1Plain.chunks.join('').includes('SECRET-TEXT'), false);
  assert.equal(rD1E2e.chunks.join('').includes('SECRET-TEXT'), false);
  assert.match(rD2.chunks.join(''), /event: stream/);
  assert.match(rAnon.chunks.join(''), /event: stream/);

  // 重复调用 / 空 deviceId 安全
  assert.equal(hub.closeDevice('d1'), 0);
  assert.equal(hub.closeDevice(''), 0);
  assert.equal(hub.closeDevice(null), 0);
  assert.equal(hub.count(), 2);
  assert.equal(hub.closeDevice('d2'), 1);
  assert.equal(rD2.ended, true);
  hub.closeAll();
  assert.equal(hub.count(), 0);
});

test('P0-1 auth 注入 onDeviceInvalidated：revoke / setPermission / logoutDevice / e2eeDisable / e2eeDisableWithProof 均触发', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-auth-inv-'));
  try {
    const store = createStore({ dataDir: dir, log });
    const calls = [];
    const auth = createAuth({
      store,
      log,
      codeTtlMs: 60_000,
      deviceDays: 30,
      onDeviceInvalidated: (id, reason) => calls.push([id, reason]),
    });
    const pairOne = (perm) => {
      const { code } = auth.makeCode(perm);
      return auth.pair({ code, name: 't' }).device;
    };
    const d1 = pairOne('full');
    const d2 = pairOne('approve');
    const d3 = pairOne('approve');
    const d4 = pairOne('approve');
    const d5 = pairOne('approve');
    auth.setPermission(d1.id, 'readonly');
    assert.deepEqual(calls.pop(), [d1.id, 'permission_changed']);
    auth.revoke(d2.id);
    assert.deepEqual(calls.pop(), [d2.id, 'revoked']);
    // logoutDevice 经由 revoke
    const { code: c3 } = auth.makeCode('approve');
    const p3 = auth.pair({ code: c3, name: 'logout' });
    const req = { headers: { cookie: `shore_sess=${p3.token}` } };
    auth.logoutDevice(req);
    assert.deepEqual(calls.pop(), [p3.device.id, 'revoked']);
    // e2eeDisable / e2eeDisableWithProof
    auth.e2eeProvision(d3.id);
    calls.length = 0;
    auth.e2eeDisable(d3.id);
    assert.deepEqual(calls.pop(), [d3.id, 'e2ee_off']);
    const prov = auth.e2eeProvision(d4.id);
    assert.equal(typeof prov.key, 'string');
    calls.length = 0;
    // 错误 proof 不触发
    const bad = auth.e2eeDisableWithProof(d4.id, 'wrong');
    assert.equal(bad.ok, false);
    assert.equal(calls.length, 0);
    // 正确 proof 触发 e2ee_off
    const good = auth.e2eeDisableWithProof(d4.id, e2eeDisableProof(prov.key));
    assert.equal(good.ok, true);
    assert.equal(good.disabled, true);
    assert.deepEqual(calls.pop(), [d4.id, 'e2ee_off']);
    // e2eeActivate 也触发 e2ee_changed（E2EE 状态切换断开旧明文连接）
    const prov5 = auth.e2eeProvision(d5.id);
    calls.length = 0;
    const { e2eeActivationProof } = await import('../src/e2ee.js');
    const act = auth.e2eeActivate(d5.id, e2eeActivationProof(prov5.key));
    assert.ok(act);
    assert.deepEqual(calls.pop(), [d5.id, 'e2ee_changed']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── P1-1 push 订阅归属与清理 ──

function validSub(endpoint) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url'),
    },
  };
}

test('P1-1 push：subscribe 存 deviceId（兼容旧签名/旧记录）；unsubscribe 跨设备被拒；旧记录按 endpoint 兼容；removeByDevice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-push-own-'));
  try {
    const sentUrls = [];
    const fetchImpl = async (url) => { sentUrls.push(String(url)); return { status: 201 }; };
    const push = createPushService({ dataDir: dir, log: silentLogger, fetchImpl });
    const epA1 = 'https://fcm.googleapis.com/fcm/send/devA-1';
    const epA2 = 'https://fcm.googleapis.com/fcm/send/devA-2';
    const epB = 'https://fcm.googleapis.com/fcm/send/devB-1';
    const epLegacy = 'https://fcm.googleapis.com/fcm/send/legacy-1';
    const epLegacy2 = 'https://fcm.googleapis.com/fcm/send/legacy-2';
    // 新签名 subscribe(deviceId, subscription) + 旧签名 subscribe(subscription)
    const a1 = push.subscribe('dev-A', validSub(epA1), { ua: 'A' });
    assert.equal(a1.ok, true);
    const a2 = push.subscribe('dev-A', validSub(epA2));
    assert.equal(a2.ok, true);
    const b1 = push.subscribe('dev-B', validSub(epB));
    assert.equal(b1.ok, true);
    assert.equal(push.countForDevice('dev-A'), 2);
    assert.equal(push.countForDevice('dev-B'), 1);
    assert.equal(push.countForDevice('dev-X'), 0);
    // 旧签名（无 deviceId）记录
    const legacy1 = push.subscribe(validSub(epLegacy));
    const legacy2 = push.subscribe(validSub(epLegacy2));
    assert.equal(legacy1.ok, true);
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'push_subscriptions.json'), 'utf8'));
    const rowA1 = persisted.find((s) => s.endpoint === epA1);
    assert.equal(rowA1.deviceId, 'dev-A', '订阅必须持久化 deviceId');
    const rowLegacy = persisted.find((s) => s.endpoint === epLegacy);
    assert.equal(Object.prototype.hasOwnProperty.call(rowLegacy, 'deviceId'), false, '旧签名记录保持无 deviceId 形状');

    // 跨设备拒绝：dev-B 不能按 dev-A 的 id 或 endpoint 删除
    assert.equal(push.unsubscribe('dev-B', { id: a1.id }).removed, 0);
    assert.equal(push.unsubscribe('dev-B', { endpoint: epA1 }).removed, 0);
    assert.equal(push.unsubscribe('dev-B', { id: a1.id, endpoint: epA1 }).removed, 0);
    assert.equal(push.countForDevice('dev-A'), 2);
    // 没传 deviceId 的旧调用不能删有归属的订阅
    assert.equal(push.unsubscribe({ endpoint: epA1 }).removed, 0);
    assert.equal(push.unsubscribe({ id: a1.id }).removed, 0);

    // 自己设备可以按 id 或 endpoint 删除
    assert.equal(push.unsubscribe('dev-A', { id: a1.id }).removed, 1);
    assert.equal(push.countForDevice('dev-A'), 1);
    assert.equal(push.unsubscribe('dev-A', { endpoint: epA2 }).removed, 1);
    assert.equal(push.countForDevice('dev-A'), 0);

    // 旧记录无 deviceId：endpoint 匹配允许删除（老用户退订兼容）；仅 id 不允许删
    assert.equal(push.unsubscribe('dev-X', { id: legacy2.id }).removed, 0);
    assert.equal(push.unsubscribe('dev-X', { endpoint: epLegacy }).removed, 1);
    assert.equal(push.list().some((s) => s.endpoint === epLegacy), false);
    assert.equal(push.list().some((s) => s.endpoint === epLegacy2), true);

    // removeByDevice 删除该设备全部订阅，返回条数，不影响其他设备/旧记录
    const a3 = push.subscribe('dev-A', validSub('https://fcm.googleapis.com/fcm/send/devA-3'));
    assert.equal(a3.ok, true);
    assert.equal(push.removeByDevice('dev-A'), 1);
    assert.equal(push.countForDevice('dev-A'), 0);
    assert.equal(push.removeByDevice('dev-A'), 0, '重复清理安全');
    assert.equal(push.removeDeviceSubscriptions('dev-A'), 0);
    assert.equal(push.countForDevice('dev-B'), 1);
    assert.equal(push.list().some((s) => s.endpoint === epLegacy2), true);

    // revoke 清理后的设备不再收到 push 发送
    sentUrls.length = 0;
    const r = await push.notify({ title: 't', body: 'b', tag: 'x' });
    assert.equal(r.ok, true);
    assert.deepEqual(sentUrls, [epB, epLegacy2], '只发给仍在订阅里的设备');
    assert.equal(sentUrls.includes(epA1), false);
    assert.equal(sentUrls.includes(epA2), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── P1-8 .git 保护 + 空 roots ──

test('P1-8 .git 删除/重命名保护（大小写不敏感、含子路径），普通文件不受影响', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-git-'));
  try {
    const root = path.join(dir, 'root');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'config'), 'x');
    fs.writeFileSync(path.join(root, 'A.txt'), 'a');
    const svc = createFileService({ roots: [root], log: silentLogger });
    for (const rel of ['.git', '.GIT', '.git/config', '.Git/config']) {
      const r = svc.remove('r0', rel);
      assert.equal(r.ok, false, `remove(${rel}) 应拒绝`);
      assert.equal(r.status, 400);
      assert.match(r.error, /\.git/);
    }
    for (const [rel, newName] of [['.git', 'x'], ['.git/config', 'y'], ['A.txt', '.git'], ['A.txt', '.GIT']]) {
      const r = svc.rename('r0', rel, newName);
      assert.equal(r.ok, false, `rename(${rel} -> ${newName}) 应拒绝`);
      assert.equal(r.status, 400);
    }
    assert.equal(fs.existsSync(path.join(root, '.git', 'config')), true);
    assert.equal(fs.existsSync(path.join(root, 'A.txt')), true);
    // 普通文件删除/重命名仍正常
    assert.equal(svc.rename('r0', 'A.txt', 'B.txt').ok, true);
    assert.equal(svc.remove('r0', 'B.txt').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-8/P1-3 空配置：workspaceRoots 空且 newSessionCwd 空 → 文件根为空（不回退 home/默认 workspace），HTTP roots=[]', async () => {
  const svc = createFileService({ roots: [], log: silentLogger });
  assert.deepEqual(svc.listRoots(), []);
  const list = svc.list('r0');
  assert.equal(list.ok, false);
  assert.equal(list.status, 400);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-roots-'));
  try {
    const store = createStore({ dataDir: dir, log });
    const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30, log });
    const { code } = auth.makeCode('approve');
    const p = auth.pair({ code, name: 'p' });
    const cookie = `shore_sess=${p.token}`;
    const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
    const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions: {}, recent: [], log, files: svc });
    const server = (await import('node:http')).createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/files/roots`, { headers: { cookie } });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.roots, []);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── P1-7 E2EE_BAD ──

test('P1-7 classifyE2eResponse：400 + x-shore-e2ee-error: bad → e2ee_bad（不是 downgrade）；其它仍 downgrade', () => {
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 400, hasE2eHeader: false, e2eeErrorHeader: 'bad' }), 'e2ee_bad');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 400, hasE2eHeader: false, e2eeErrorHeader: 'BAD' }), 'e2ee_bad');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 400, hasE2eHeader: false }), 'downgrade');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 400, hasE2eHeader: false, e2eeErrorHeader: '' }), 'downgrade');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 400, hasE2eHeader: false, e2eeErrorHeader: 'other' }), 'downgrade');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 400, hasE2eHeader: true, e2eeErrorHeader: 'bad' }), 'decrypt', '有加密头仍走解密');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 426, hasE2eHeader: false, e2eeErrorHeader: 'bad' }), 'e2ee_required');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 401, hasE2eHeader: false, e2eeErrorHeader: 'bad' }), 'unauthorized');
  assert.equal(classifyE2eResponse({ e2eOn: true, status: 409, hasE2eHeader: false, e2eeErrorHeader: 'bad' }), 'conflict_plain');
  assert.equal(classifyE2eResponse({ e2eOn: false, status: 400, hasE2eHeader: false, e2eeErrorHeader: 'bad' }), 'plain');
  assert.equal(decideApiResponse({ e2eOn: true, status: 400, hasE2eHeader: false, e2eeErrorHeader: 'bad' }), 'e2ee_bad');
  assert.equal(decideApiResponse({ e2eOn: true, status: 409, hasE2eHeader: false, e2eeErrorHeader: 'bad', bodyError: 'other' }), 'downgrade');
  // header helper 兼容 Headers 与普通对象
  assert.equal(getE2eeErrorHeader(new Headers({ 'x-shore-e2ee-error': 'Bad' })), 'bad');
  assert.equal(getE2eeErrorHeader({ 'x-shore-e2ee-error': 'bad' }), 'bad');
  assert.equal(getE2eeErrorHeader(null), '');
  // app 源码接线：读取头并处理 e2ee_bad（不弹降级 toast，抛 e2ee_bad）
  const app = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  assert.match(app, /getE2eeErrorHeader\(res\.headers\)/);
  assert.match(app, /action === 'e2ee_bad'/);
  assert.match(app, /err\.code = 'e2ee_bad'/);
  assert.match(app, /端到端解密失败（口令不对或请求被改）/);
});

test('P1-7 HTTP E2EE_BAD：解密失败回 400 明文控制响应带 x-shore-e2ee-error: bad（无 x-shore-e2e）；426 不受影响', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-e2eebad-'));
  const store = createStore({ dataDir: dir, log });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30, log });
  const { code } = auth.makeCode('approve');
  const p = auth.pair({ code, name: 'p' });
  const prov = auth.e2eeProvision(p.device.id);
  auth.e2eeActivate(p.device.id, (await import('../src/e2ee.js')).e2eeActivationProof(prov.key));
  const cookie = `shore_sess=${p.token}`;
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions: {}, recent: [], log });
  const server = (await import('node:http')).createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 无 x-shore-e2e 头 → 426 e2ee_required（不变）
    const r426 = await fetch(`${base}/api/e2ee/activate`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(r426.status, 426);
    assert.equal((await r426.json()).error, 'e2ee_required');

    // 有 x-shore-e2e 但 body 不是加密信封 → E2EE_BAD 明文 400 + 标记头
    const r400 = await fetch(`${base}/api/e2ee/activate`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' },
      body: JSON.stringify({ plain: 'not-an-envelope' }),
    });
    assert.equal(r400.status, 400);
    assert.equal(r400.headers.get('x-shore-e2ee-error'), 'bad');
    assert.equal(r400.headers.get('x-shore-e2e'), null, '明文控制响应不能带 x-shore-e2e: 1');
    const body = await r400.json();
    assert.equal(body.ok, false);
    assert.equal(typeof body.error, 'string');
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'data'), false, '控制响应不含业务数据');

    // 带错误信封（解密失败）同样 400 + 标记头
    const rBadEnv = await fetch(`${base}/api/e2ee/activate`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' },
      body: JSON.stringify({ e2e: 'v1:AAAA' }),
    });
    assert.equal(rBadEnv.status, 400);
    assert.equal(rBadEnv.headers.get('x-shore-e2ee-error'), 'bad');
    assert.equal(rBadEnv.headers.get('x-shore-e2e'), null);
    const src = fs.readFileSync(path.join(ROOT, 'src', 'http.js'), 'utf8');
    assert.match(src, /x-shore-e2ee-error/);
    assert.match(src, /function sendE2eeBad\(/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── apply 装配级：revoke / set_permission / logout / e2ee_off 断开 SSE；push 清理 ──

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function startApplied() {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-apply-fix-'));
  const effects = [];
  const handlers = {};
  const tools = {};
  const ctx = {
    logger: silentLogger,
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
  apply(ctx, {
    host: '127.0.0.1',
    port,
    lanProxyPort: 0,
    dataDir: path.join(dir, 'shore'),
    autoStartTunnel: false,
    debug: false,
    publicUrl: 'https://your-host.example',
    preferChannel: 'public',
  });
  const base = `http://127.0.0.1:${port}`;
  let ok = false;
  for (let i = 0; i < 60 && !ok; i += 1) {
    try { const r = await fetch(`${base}/__ping`); ok = r.ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
  }
  assert.equal(ok, true, 'apply 测试服务器应启动');
  const stop = () => {
    for (const d of effects) { try { d(); } catch { /* ignore */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  return { base, tools, handlers, ctx, dir, stop };
}

function cookieOf(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const one = raw.find((c) => c.startsWith('shore_sess=')) || '';
  return one.split(';')[0];
}

async function pairThroughTool(app, permission) {
  const link = await app.tools.shore.execute({ action: 'link', permission, channel: 'public' });
  assert.equal(link.ok, true, 'link 应生成配对码');
  const res = await fetch(`${app.base}/auth`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: link.code, name: 'TestPhone' }).toString(),
  });
  assert.equal(res.status, 302);
  const cookie = cookieOf(res);
  const devs = (await app.tools.shore.execute({ action: 'devices' })).devices;
  const dev = [...devs].filter((d) => !d.revoked).pop();
  assert.ok(dev, '新配对设备应在 devices 中');
  return { cookie, deviceId: dev.id };
}

async function openSse(base, cookie) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: { cookie }, signal: ac.signal });
  assert.equal(res.status, 200, 'SSE 应建立成功');
  void res.headers.get('content-type');
  // 稍等确保 subscribe 完成（fetch 已返回 headers）
  await new Promise((r) => setTimeout(r, 50));
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  let done = false;
  const donePromise = (async () => {
    try {
      for (;;) {
        const { value, done: d } = await reader.read();
        if (d) break;
        text += dec.decode(value, { stream: true });
      }
    } catch { /* aborted */ }
    done = true;
  })();
  const waitClosed = async (ms = 2500) => {
    const r = await Promise.race([
      donePromise.then(() => true),
      new Promise((resolve) => { const t = setTimeout(() => resolve(false), ms); t.unref?.(); }),
    ]);
    if (!r) { try { ac.abort(); } catch { /* ignore */ } }
    return r;
  };
  const abort = () => { try { ac.abort(); } catch { /* ignore */ } };
  return { res, waitClosed, abort, get text() { return text; }, isDone: () => done };
}

test('P0-1 apply 装配级：revoke / set_permission / logout / e2ee_off 立即断 SSE（明文收 close）', async () => {
  const app = await startApplied();
  try {
    // 1) revoke
    const a = await pairThroughTool(app, 'full');
    const sseA = await openSse(app.base, a.cookie);
    const rv = await app.tools.shore.execute({ action: 'revoke', deviceId: a.deviceId });
    assert.equal(rv.ok, true);
    assert.equal(await sseA.waitClosed(), true, 'revoke 后 SSE 应断开');
    assert.match(sseA.text, /event: close/);
    assert.equal(sseA.text.includes('event: stream'), false);
    // 旧 cookie 立即 401
    const meA = await fetch(`${app.base}/api/me`, { headers: { cookie: a.cookie } });
    assert.equal(meA.status, 401);

    // 2) set_permission（任何权限变更都断）
    const b = await pairThroughTool(app, 'approve');
    const sseB = await openSse(app.base, b.cookie);
    const sp = await app.tools.shore.execute({ action: 'set_permission', deviceId: b.deviceId, permission: 'readonly' });
    assert.equal(sp.ok, true);
    assert.equal(await sseB.waitClosed(), true, 'set_permission 后 SSE 应断开');
    assert.match(sseB.text, /event: close/);

    // 3) logout（POST /api/logout → auth.logoutDevice → revoke → onDeviceInvalidated）
    const c = await pairThroughTool(app, 'approve');
    const sseC = await openSse(app.base, c.cookie);
    const lo = await fetch(`${app.base}/api/logout`, { method: 'POST', headers: { cookie: c.cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(lo.status, 200);
    assert.equal(await sseC.waitClosed(), true, 'logout 后 SSE 应断开');
    assert.match(sseC.text, /event: close/);
    const meC = await fetch(`${app.base}/api/me`, { headers: { cookie: c.cookie } });
    assert.equal(meC.status, 401);

    // 4) e2ee_off（设备已 provision 但未激活 → 仍是明文 SSE；e2ee_off 后应断开）
    const d = await pairThroughTool(app, 'full');
    const e2 = await app.tools.shore.execute({ action: 'e2ee', deviceId: d.deviceId });
    assert.equal(e2.ok, true);
    const sseD = await openSse(app.base, d.cookie);
    const off = await app.tools.shore.execute({ action: 'e2ee_off', deviceId: d.deviceId });
    assert.equal(off.ok, true);
    assert.equal(await sseD.waitClosed(), true, 'e2ee_off 后 SSE 应断开');
    assert.match(sseD.text, /event: close/);

    // 5) 未吊销设备的 SSE 不受影响：另一设备仍收到广播（session/event）
    const e = await pairThroughTool(app, 'approve');
    const sseE = await openSse(app.base, e.cookie);
    app.handlers['session/event'][0]({ header: { id: 'session-1' } }, { type: 'turn/end', seq: 1 });
    await new Promise((r) => setTimeout(r, 80));
    assert.match(sseE.text, /event: change/, '其他设备的 SSE 应继续收到广播');
    sseE.abort();
  } finally {
    app.stop();
  }
});

test('P1-1 apply 装配级：HTTP push 订阅带 device.id、跨设备退订被拒、revoke 清该设备订阅', async () => {
  const app = await startApplied();
  try {
    const p = await pairThroughTool(app, 'approve');
    const q = await pairThroughTool(app, 'approve');
    const epP = 'https://fcm.googleapis.com/fcm/send/apply-p';
    const epQ = 'https://fcm.googleapis.com/fcm/send/apply-q';
    const post = (cookie, pathname, body) => fetch(`${app.base}${pathname}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const sP = await post(p.cookie, '/api/push/subscribe', { subscription: validSub(epP) });
    assert.equal(sP.status, 200);
    const rP = await sP.json();
    assert.equal(rP.ok, true);
    const sQ = await post(q.cookie, '/api/push/subscribe', { subscription: validSub(epQ) });
    assert.equal(sQ.status, 200);
    const rQ = await sQ.json();
    assert.equal(rQ.ok, true);

    // GET /api/push/key 按设备给出订阅数（内部传 deviceId）
    const kP = await (await fetch(`${app.base}/api/push/key`, { headers: { cookie: p.cookie } })).json();
    assert.equal(kP.deviceSubscriptions, 1);
    const statusQ = await (await fetch(`${app.base}/api/notify/status`, { headers: { cookie: q.cookie } })).json();
    assert.equal(statusQ.channels.webpush.subscriptions, 2);

    // Q 不能按 endpoint/id 删 P 的订阅
    const uCross = await (await post(q.cookie, '/api/push/unsubscribe', { endpoint: epP, id: rP.id })).json();
    assert.equal(uCross.removed, 0);
    assert.equal(uCross.count, 2);

    // P 自己退订成功
    const uOwn = await (await post(p.cookie, '/api/push/unsubscribe', { endpoint: epP, id: rP.id })).json();
    assert.equal(uOwn.removed, 1);
    assert.equal(uOwn.count, 1);

    // 重新订阅 P，再 revoke P → 该设备订阅被清理，只剩 Q 的
    const sP2 = await post(p.cookie, '/api/push/subscribe', { subscription: validSub(epP) });
    assert.equal(sP2.status, 200);
    const statusQ2 = await (await fetch(`${app.base}/api/notify/status`, { headers: { cookie: q.cookie } })).json();
    assert.equal(statusQ2.channels.webpush.subscriptions, 2);
    const rv = await app.tools.shore.execute({ action: 'revoke', deviceId: p.deviceId });
    assert.equal(rv.ok, true);
    const statusQ3 = await (await fetch(`${app.base}/api/notify/status`, { headers: { cookie: q.cookie } })).json();
    assert.equal(statusQ3.channels.webpush.subscriptions, 1, 'revoke 后该设备 push 订阅应被清理');
    assert.ok(rQ.id);
  } finally {
    app.stop();
  }
});
