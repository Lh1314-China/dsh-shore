// 2026-12-15 独立复审修复批的回归测试：SWR 丢更新、readSession 超时、分页、附件读取、发图校验、回显去重
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler, pickClientIp } from '../src/http.js';
import { createSessionsApi } from '../src/sessions.js';
import { createAttachmentReader, sniffImageType } from '../src/attachments.js';
import { createPushService } from '../src/push.js';
import { deriveE2eeKey, makeE2eeKeyString, validE2eeKeyString, e2eeActivationProof, e2eeDisableProof, encryptJson, decryptEnvelope } from '../src/e2ee.js';
import { pruneEchoes, mergeMessageList } from '../public/ui-logic.js';
import { loadOutbox, saveOutbox, addOutboxItem, removeOutboxItem, newClientId } from '../public/outbox.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const log = { debug() {}, info() {}, error() {} };

function userEv(seq, text, source = { kind: 'user' }) {
  return { seq, type: 'user/message', data: { source, content: [{ type: 'text', text }] } };
}
function toolEv(seq) {
  return { seq, type: 'tool/call', data: { name: 'pwsh', arguments: '{}' } };
}
function snap(events) {
  return { events, session: { cwd: 'C:/work' } };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
function makeSessions({ readSession, cfg = {}, onDetailFresh, mobileSent = new Set() }) {
  const ctx = {
    sessionQuery: { readSession },
    get() { return undefined; },
  };
  return createSessionsApi({
    ctx,
    cfg: { rebuildMinIntervalMs: 0, ...cfg },
    mobileSent,
    rememberMobileSent() {},
    log,
    ...(onDetailFresh ? { onDetailFresh } : {}),
  });
}

test('P1-1 SWR：重建期间来的事件不被旧快照吞掉，会补一次重建并再推 detail', async () => {
  const pending = [];
  let calls = 0;
  const readSession = () => { calls += 1; const d = deferred(); pending.push(d); return d.promise; };
  const fresh = [];
  const api = makeSessions({ readSession, onDetailFresh: (k) => fresh.push(k) });

  // 冷读
  const p0 = api.sessionDetail('s1');
  await tick();
  pending[0].resolve(snap([userEv(1, '旧')]));
  const d0 = await p0;
  assert.equal(d0.messages[0].text, '旧');
  assert.equal(calls, 1);

  // 失效 → 先拿旧数据 + 启动一次后台重建（读的是只有「旧」的快照）
  api.invalidateDetail('s1');
  const d1 = await api.sessionDetail('s1');
  assert.equal(d1.messages[0].text, '旧');
  assert.equal(calls, 2);

  // 重建窗口里又来了一条事件（此时没有新的 GET）
  api.invalidateDetail('s1');
  await tick();
  pending[1].resolve(snap([userEv(1, '旧')]));
  await new Promise((r) => setTimeout(r, 30));

  // 必须自动补一次重建（旧实现这里会停住，新消息被吞）
  assert.equal(calls, 3, '重建期间的事件应该触发 dirty 再重建');
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0], 's1');

  await tick();
  pending[2].resolve(snap([userEv(1, '旧'), userEv(2, '新')]));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fresh.length, 2);
  const d2 = await api.sessionDetail('s1');
  assert.equal(d2.messages.at(-1).text, '新');
  assert.equal(calls, 3, '没有新事件时不应多建');
});

test('P1-2 readSession 超时：building 复位，后续还能重新重建', async () => {
  const pending = [];
  let calls = 0;
  const readSession = () => { calls += 1; const d = deferred(); pending.push(d); return d.promise; };
  const fresh = [];
  const api = makeSessions({ readSession, cfg: { detailReadTimeoutMs: 200 }, onDetailFresh: (k) => fresh.push(k) });

  const p0 = api.sessionDetail('s1');
  await tick();
  pending[0].resolve(snap([userEv(1, 'v1')]));
  const d0 = await p0;
  assert.equal(d0.messages[0].text, 'v1');

  api.invalidateDetail('s1');
  const d1 = await api.sessionDetail('s1'); // 拿旧数据，启动一个永远不返回的重建
  assert.equal(d1.messages[0].text, 'v1');
  assert.equal(calls, 2);

  await new Promise((r) => setTimeout(r, 450)); // > 200 + 100 的超时窗口
  assert.equal(fresh.length, 0);

  // building 已复位：再请求能重新起一次重建
  const d2 = await api.sessionDetail('s1');
  await tick();
  assert.equal(calls, 3);
  assert.equal(d2.messages[0].text, 'v1');
  pending[2].resolve(snap([userEv(1, 'v1'), userEv(2, 'v2')]));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fresh.length, 1);
  const d3 = await api.sessionDetail('s1');
  assert.equal(d3.messages.at(-1).text, 'v2');
});

test('分页：首屏 20 非工具 + 夹层 tool 不漏；beforeSeq 翻页无重复、全量覆盖；非法值回退首屏', async () => {
  const events = [];
  let seq = 1;
  for (let i = 1; i <= 25; i += 1) {
    events.push(userEv(seq, `消息${i}`));
    seq += 1;
    if (i % 2 === 0) { events.push(toolEv(seq)); seq += 1; }
  }
  const api = makeSessions({ readSession: async () => snap(events) });
  const p1 = await api.sessionDetail('s1');
  assert.equal(p1.messages.filter((m) => m.role === 'user').length, 20);
  // 工具调用每页最多 8 条（一次工具风暴 200+ 也不撑爆响应/DOM）；多余的给计数说明，不静默丢
  assert.ok(p1.messages.filter((m) => m.role === 'tool').length <= 8);
  assert.equal(p1.messages.filter((m) => m.role === 'info').length, 0, '不再插折叠提示行占位置');
  assert.equal(p1.messages.filter((m) => m.role === 'user').at(-1).text, '消息25');
  assert.equal(p1.hasMore, true);
  assert.equal(p1.oldestSeq, Math.min(...p1.messages.filter((m) => m.role !== 'info').map((m) => m.seq)));

  const seen = new Set(p1.messages.filter((m) => m.role !== 'info').map((m) => m.seq));
  let cur = p1;
  let guard = 0;
  while (cur.hasMore && guard < 10) {
    guard += 1;
    const p2 = await api.sessionDetail('s1', { beforeSeq: cur.oldestSeq });
    assert.ok(p2.messages.length > 0);
    for (const m of p2.messages) {
      if (m.role === 'info') continue;
      assert.equal(seen.has(m.seq), false, `翻页出现重复 seq ${m.seq}`);
      seen.add(m.seq);
    }
    assert.ok(p2.oldestSeq < cur.oldestSeq);
    cur = p2;
  }
  // 25 条 user 都必须被某一页覆盖到（tool 超量会折叠计数）
  for (const e of events.filter((x) => x.type === 'user/message')) assert.ok(seen.has(e.seq), `漏了 user seq ${e.seq}`);

  for (const bad of [0, -1, 'abc']) {
    const r = await api.sessionDetail('s1', { beforeSeq: bad });
    assert.equal(r.oldestSeq, p1.oldestSeq);
  }
  const r15 = await api.sessionDetail('s1', { beforeSeq: 1.5 });
  assert.ok(r15.messages.every((m) => m.seq < 1.5));
});

test('P1-3 重建节流：最小间隔内只排一次 trailing；冷读并发合并只解析一次', async () => {
  const pending = [];
  let calls = 0;
  const readSession = () => { calls += 1; const d = deferred(); pending.push(d); return d.promise; };
  const fresh = [];
  const api = makeSessions({ readSession, cfg: { rebuildMinIntervalMs: 80 }, onDetailFresh: (k) => fresh.push(k) });
  // 两个并发冷读 → 只调一次 readSession
  const a = api.sessionDetail('s1');
  const b = api.sessionDetail('s1');
  await tick();
  assert.equal(calls, 1, '并发冷读应该合并成一次 readSession');
  pending[0].resolve(snap([userEv(1, 'v1')]));
  const [da, db] = await Promise.all([a, b]);
  assert.equal(da.messages[0].text, 'v1');
  assert.equal(db.messages[0].text, 'v1');
  // 失效后并发多次 GET：只排一个 trailing 定时器，80ms 内不立刻重读
  api.invalidateDetail('s1');
  await api.sessionDetail('s1');
  await api.sessionDetail('s1');
  assert.equal(calls, 1, '最小间隔内不应立即重建');
  await new Promise((r) => setTimeout(r, 130));
  await tick();
  assert.equal(calls, 2, '间隔到了应该只补一次重建');
  pending[1].resolve(snap([userEv(1, 'v1'), userEv(2, 'v2')]));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fresh.length, 1);
  const d = await api.sessionDetail('s1');
  assert.equal(d.messages.at(-1).text, 'v2');
});

test('P1-5 附件读取：只放行图片魔数、超上限 tooLarge、非法 id 拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-'));
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
    const h1 = 'a'.repeat(64);
    fs.mkdirSync(path.join(dir, h1.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(dir, h1.slice(0, 2), h1), png);
    const read = createAttachmentReader({ root: dir });
    const r = read(`sha256:${h1}`);
    assert.equal(r.mediaType, 'image/png');
    assert.deepEqual(r.data, png);

    const h2 = 'b'.repeat(64);
    fs.mkdirSync(path.join(dir, h2.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(dir, h2.slice(0, 2), h2), Buffer.from('this is definitely not an image'));
    assert.equal(read(`sha256:${h2}`), null);

    const h3 = 'c'.repeat(64);
    fs.mkdirSync(path.join(dir, h3.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(dir, h3.slice(0, 2), h3), Buffer.concat([png, Buffer.alloc(64)]));
    assert.deepEqual(createAttachmentReader({ root: dir, maxBytes: 32 })(`sha256:${h3}`), { tooLarge: true });

    for (const bad of [`../${h1}`, `sha256:${'A'.repeat(64)}`, 'sha256:xyz', `sha256:${'a'.repeat(63)}`, '']) {
      assert.equal(read(bad), null);
    }
    assert.equal(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(sniffImageType(Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
    assert.equal(sniffImageType(Buffer.alloc(16)), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5 附件接口：无 cookie 401、图片 200、非图片 404、过大 413', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-srv-'));
  const root = path.join(dir, 'objects');
  fs.mkdirSync(root, { recursive: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  const pngHash = 'a'.repeat(64);
  fs.mkdirSync(path.join(root, pngHash.slice(0, 2)), { recursive: true });
  fs.writeFileSync(path.join(root, pngHash.slice(0, 2), pngHash), png);
  const txtHash = 'b'.repeat(64);
  fs.mkdirSync(path.join(root, txtHash.slice(0, 2)), { recursive: true });
  fs.writeFileSync(path.join(root, txtHash.slice(0, 2), txtHash), Buffer.from('not an image'));
  const largeHash = 'e'.repeat(64);
  const realRead = createAttachmentReader({ root });
  const readAttachment = (id) => (id === `sha256:${largeHash}` ? { tooLarge: true } : realRead(id));

  const store = createStore({ dataDir: path.join(dir, 'shore') });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const paired = auth.pair({ code, name: 'TestPhone' });
  const cookie = `shore_sess=${paired.token}`;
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
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, readAttachment });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const noAuth = await fetch(`${base}/api/attachments/sha256:${pngHash}`);
    assert.equal(noAuth.status, 401);
    const ok = await fetch(`${base}/api/attachments/sha256:${pngHash}`, { headers: { cookie } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
    const notImg = await fetch(`${base}/api/attachments/sha256:${txtHash}`, { headers: { cookie } });
    assert.equal(notImg.status, 404);
    const big = await fetch(`${base}/api/attachments/sha256:${largeHash}`, { headers: { cookie } });
    assert.equal(big.status, 413);
    const missing = await fetch(`${base}/api/attachments/sha256:${'f'.repeat(64)}`, { headers: { cookie } });
    assert.equal(missing.status, 404);
    const badId = await fetch(`${base}/api/attachments/sha256:xyz`, { headers: { cookie } });
    assert.equal(badId.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 /send 带图：拒绝 SVG / 类型不符 / 坏 base64；超长文本不先落盘附件；合法图正常', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-send-'));
  const store = createStore({ dataDir: path.join(dir, 'shore') });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const paired = auth.pair({ code, name: 'TestPhone' });
  const cookie = `shore_sess=${paired.token}`;
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const calls = { images: [], prompts: [], models: [], presets: [], pushSubs: [] };
  const sessions = {
    listSessions: async () => [],
    sessionDetail: async (id) => ({ id, messages: [] }),
    promptSession: async (id, text, images) => { calls.prompts.push({ id, text, images }); return { accepted: true }; },
    cancelSession: async () => ({ cancelled: true }),
    createSession: async () => ({ sessionId: 's' }),
    origins: async () => ({ ok: true }),
    readQueue: () => ({ available: false, items: [] }),
    updateQueueItem: async () => ({ ok: false }),
    getControls: async (id) => ({
      ok: true, id,
      current: { model: { provider: 'deepseek', model: 'deepseek-chat' }, preset: 'default' },
      catalog: { default: null, groups: [], failures: [] },
      presets: { available: true, list: [{ id: 'default', name: '默认', isDefault: true }] },
    }),
    selectSessionModel: async (id, sel) => { calls.models.push([id, sel]); return { ok: true, selected: { provider: sel.provider, model: sel.model } }; },
    selectSessionPreset: async (id, pid) => { calls.presets.push([id, pid]); return { ok: true, preset: pid }; },
    saveImageAttachment: async ({ data, mediaType, name }) => {
      calls.images.push({ bytes: data.length, mediaType, name });
      return { attachmentId: `sha256:${'d'.repeat(64)}`, mediaType, bytes: data.length, width: 1, height: 1, name };
    },
  };
  const fakePush = {
    publicKey: () => 'FAKE_PUBLIC_KEY',
    subscribe: (sub, meta) => { calls.pushSubs.push({ sub, meta }); return { ok: true, id: 'p1', count: calls.pushSubs.length }; },
    unsubscribe: () => ({ ok: true, removed: 1, count: 0 }),
    notify: async () => ({ ok: true, sent: 1, removed: 0, total: 1 }),
  };
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, version: '9.9.9', assetTag: 'asset-abc', push: fakePush });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (body) => fetch(`${base}/api/sessions/s1/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
  const pngUrl = `data:image/png;base64,${png.toString('base64')}`;
  const jpegUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  try {
    assert.equal((await send({ text: 'x', image: { dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` } })).status, 400);
    assert.equal((await send({ text: 'x', image: { dataUrl: pngUrl.replace('image/png', 'image/png').replace(png.toString('base64'), jpeg.toString('base64')) } })).status, 400);
    assert.equal((await send({ text: 'x', image: { dataUrl: 'data:image/png;base64,@@@@' } })).status, 400);
    const tooLong = await send({ text: 'a'.repeat(6001), image: { dataUrl: pngUrl, name: 'a.png' } });
    assert.equal(tooLong.status, 400);
    assert.equal(calls.images.length, 0, '文本超长时不应先写附件');
    const ok = await send({ text: 'hi', image: { dataUrl: pngUrl, name: '..\\evil:na\u0000me.png' } });
    assert.equal(ok.status, 200);
    assert.equal(calls.images.length, 1);
    assert.equal(calls.images[0].mediaType, 'image/png');
    assert.match(calls.images[0].name, /^[^\\/:*?"<>|\u0000-\u001f]+$/);
    assert.equal(calls.images[0].name.startsWith('.'), false);
    assert.equal(calls.prompts.length, 1);
    assert.equal(calls.prompts[0].images.length, 1);
    assert.equal(calls.prompts[0].images[0].mediaType, 'image/png');
    const onlyImg = await send({ text: '', image: { dataUrl: jpegUrl, name: 'b.jpg' } });
    assert.equal(onlyImg.status, 200);
    assert.equal(calls.prompts.at(-1).text, '');
    assert.equal(calls.prompts.at(-1).images[0].mediaType, 'image/jpeg');
    // 空消息
    assert.equal((await send({ text: '   ' })).status, 400);
    // 版本探针（公开）
    const ver = await fetch(`${base}/api/version`);
    assert.equal(ver.status, 200);
    const vj = await ver.json();
    assert.equal(vj.version, '9.9.9');
    assert.equal(vj.asset, 'asset-abc');
    // 请求体超限：回 413 JSON，而不是把连接掐掉让手机只看到「网络错误」
    const big = await fetch(`${base}/api/sessions/s1/queue/m1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action: 'remove', pad: 'x'.repeat(9 * 1024) }),
    });
    assert.equal(big.status, 413);
    const bj = await big.json();
    assert.equal(bj.ok, false);
    assert.match(bj.error, /请求体太大/);
    // 模型/预设控制路由
    const ctl = await fetch(`${base}/api/sessions/s1/controls`, { headers: { cookie } });
    assert.equal(ctl.status, 200);
    assert.equal((await ctl.json()).current.preset, 'default');
    const mres = await fetch(`${base}/api/sessions/s1/model`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ provider: 'deepseek', model: 'deepseek-reasoner' }) });
    assert.equal(mres.status, 200);
    assert.deepEqual(calls.models.at(-1), ['s1', { provider: 'deepseek', model: 'deepseek-reasoner' }]);
    const pres = await fetch(`${base}/api/sessions/s1/preset`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ agentPreset: 'coder' }) });
    assert.equal(pres.status, 200);
    assert.deepEqual(calls.presets.at(-1), ['s1', 'coder']);
    // Web Push 路由
    const pk = await fetch(`${base}/api/push/key`, { headers: { cookie } });
    assert.equal(pk.status, 200);
    assert.equal((await pk.json()).publicKey, 'FAKE_PUBLIC_KEY');
    const ps = await fetch(`${base}/api/push/subscribe`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'a', auth: 'b' } } }) });
    assert.equal(ps.status, 200);
    assert.equal(calls.pushSubs.length, 1);
    const pt = await fetch(`${base}/api/push/test`, { method: 'POST', headers: { cookie }, body: '{}' });
    assert.equal(pt.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-7 pruneEchoes：页内旧同文本不误删；新到的手机消息一条条消费回显', () => {
  const map = new Map([[1, { seq: 1, role: 'user', origin: 'mobile', text: '继续' }]]);
  let echoes = [{ text: '继续' }];
  // 同一页重复拉到 seq1（不是新消息）→ 不消费
  echoes = pruneEchoes(echoes, mergeMessageList(map, [{ seq: 1, role: 'user', origin: 'mobile', text: '继续' }]));
  assert.equal(echoes.length, 1);
  // 新到的手机消息 → 消费一条
  const added = mergeMessageList(map, [{ seq: 2, role: 'user', origin: 'mobile', text: '继续' }]);
  assert.equal(added.length, 1);
  echoes = pruneEchoes(echoes, added);
  assert.equal(echoes.length, 0);
  // 两条同文本回显：一条新消息只消费一条
  const two = [{ text: '好' }, { text: '好' }];
  assert.deepEqual(pruneEchoes(two, [{ seq: 4, role: 'user', origin: 'mobile', text: '好' }]), [{ text: '好' }]);
  // 桌面来的同文本 / 助手消息不消费
  assert.deepEqual(pruneEchoes([{ text: '好' }], [{ seq: 5, role: 'user', origin: 'desktop', text: '好' }]), [{ text: '好' }]);
  assert.deepEqual(pruneEchoes([{ text: '好' }], [{ seq: 6, role: 'assistant', text: '好' }]), [{ text: '好' }]);
  // 空数组安全
  assert.deepEqual(pruneEchoes([], [{ seq: 7, role: 'user', origin: 'mobile', text: 'x' }]), []);
});

test('离线队列：入队/去重/删除/存储配额降级（只持久化纯文字，不冒充重发图片）', () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { if (v.length > 5000) throw new Error('quota'); mem.set(k, v); },
  };
  let items = [];
  const a = { id: 'id-aaaaaaaaaaaa', text: 'hello', echoText: 'hello', createdAt: 1 };
  const b = { id: 'id-bbbbbbbbbbbb', text: '', imageSrc: 'data:image/png;base64,' + 'x'.repeat(5000), imageName: 'a.png', echoText: '[图片]', createdAt: 2 };
  items = addOutboxItem(items, a);
  let r = saveOutbox(storage, 's1', items);
  assert.equal(r.ok, true);
  assert.deepEqual(loadOutbox(storage, 's1').map((x) => x.id), [a.id]);
  // 加入大图项：整队超配额 → 降级只持久化纯文字；内存里两条都在
  items = addOutboxItem(items, b);
  assert.deepEqual(items.map((x) => x.id), [a.id, b.id]);
  r = saveOutbox(storage, 's1', items);
  assert.equal(r.ok, true);
  assert.deepEqual(loadOutbox(storage, 's1').map((x) => x.id), [a.id]);
  // 同 id 不重复入队
  assert.equal(addOutboxItem(items, a).length, 2);
  // 删除
  items = removeOutboxItem(items, a.id);
  assert.deepEqual(items.map((x) => x.id), [b.id]);
  // 坏数据 / 无存储
  storage.setItem('shore_outbox:bad', '{not json');
  assert.deepEqual(loadOutbox(storage, 'bad'), []);
  assert.deepEqual(loadOutbox(null, 's1'), []);
  assert.ok(newClientId().length >= 12);
});

test('补发幂等：同 clientId 重复 /send 只 prompt 一次', async () => {
  let calls = 0;
  const ctx = {
    sessionController: { async prompt() { calls += 1; return { accepted: true }; } },
    get() { return undefined; },
  };
  const api = createSessionsApi({ ctx, cfg: {}, mobileSent: new Set(), rememberMobileSent() {}, log });
  const cid = 'c'.repeat(24);
  const r1 = await api.promptSession('s1', 'hi', [], { clientId: cid });
  const r2 = await api.promptSession('s1', 'hi', [], { clientId: cid });
  assert.equal(calls, 1);
  assert.deepEqual(r1, { accepted: true });
  assert.equal(r2.duplicate, true);
  await api.promptSession('s1', 'hi2', [], { clientId: 'd'.repeat(24) });
  assert.equal(calls, 2);
});

test('模型/预设切换：读目录与当前值，selectModel/selectSessionPreset 走宿主接口', async () => {
  const calls = { selectModel: [], selectPreset: [] };
  const ctx = {
    sessionController: {
      async modelCatalog() {
        return {
          default: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
          groups: [{ id: 'deepseek', name: 'DeepSeek', models: [
            { id: 'deepseek-chat', name: 'Chat', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }] } },
            { id: 'deepseek-reasoner', name: 'Reasoner' },
          ] }],
          failures: [],
        };
      },
      async projections() {
        return {
          kind: 'sequenced',
          values: {
            modelSelection: {
              lastUsed: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
              next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
            },
            agentPreset: 'default',
          },
        };
      },
      async selectModel(req) { calls.selectModel.push(req); return { selected: { provider: req.provider, model: req.model, ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}) } }; },
      async resolveAgent(id) { return { agent: { id } }; },
    },
    get(name) {
      if (name === 'agentPresets') {
        return {
          async list() { return [{ id: 'default', name: '默认', isDefault: true }, { id: 'coder', name: 'Coder' }]; },
          async select(agent, id) { calls.selectPreset.push([agent.id, id]); return id; },
        };
      }
      return undefined;
    },
  };
  const api = createSessionsApi({ ctx, cfg: {}, mobileSent: new Set(), rememberMobileSent() {}, log });
  const c = await api.getControls('s1');
  assert.equal(c.ok, true);
  assert.equal(c.current.preset, 'default');
  assert.equal(c.current.model.model, 'deepseek-chat');
  assert.equal(c.catalog.groups[0].models[0].reasoning.efforts.length, 2);
  assert.equal(c.presets.list.length, 2);
  const r = await api.selectSessionModel('s1', { provider: 'deepseek', model: 'deepseek-reasoner' });
  assert.equal(r.ok, true);
  assert.deepEqual(calls.selectModel[0], { sessionId: 's1', provider: 'deepseek', model: 'deepseek-reasoner' });
  assert.equal((await api.selectSessionModel('s1', { provider: '', model: '' })).ok, false);
  const p = await api.selectSessionPreset('s1', 'coder');
  assert.equal(p.ok, true);
  assert.deepEqual(calls.selectPreset[0], ['s1', 'coder']);
  assert.equal((await api.selectSessionPreset('s1', '')).ok, false);
});

test('Web Push：VAPID 密钥生成/复用、订阅校验与上限、JWT 可验、410 清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-push-'));
  try {
    let sent = 0;
    let last = null;
    let status = 201;
    const fetchImpl = async (url, init) => {
      sent += 1;
      last = { url, init };
      const st = status;
      status = 201;
      return { status: st, ok: st >= 200 && st < 300 };
    };
    const push = createPushService({ dataDir: dir, log, fetchImpl });
    const pub = push.publicKey();
    const raw = Buffer.from(pub, 'base64url');
    assert.equal(raw.length, 65);
    assert.equal(raw[0], 0x04);
    // 重开复用同一对密钥
    assert.equal(createPushService({ dataDir: dir, log, fetchImpl }).publicKey(), pub);
    // 订阅校验
    assert.equal(push.subscribe({ endpoint: 'http://insecure', keys: { p256dh: 'a', auth: 'b' } }).ok, false);
    assert.equal(push.subscribe({ endpoint: 'https://fcm.googleapis.com/x', keys: {} }).ok, false);
    const good = { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'BP'.repeat(20), auth: 'abcd' } };
    assert.equal(push.subscribe(good, { ua: 'Test' }).ok, true);
    push.subscribe(good, { ua: 'Test2' });
    assert.equal(push.list().length, 1); // 同 endpoint 更新不重复
    const r = await push.notify({ title: 'hi' });
    assert.equal(r.sent, 1);
    assert.equal(sent, 1);
    // ES256 JWT 用原始公钥验签
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(last.init.headers.Authorization);
    assert.ok(m);
    const [h, p, sig] = m[1].split('.');
    const spki = Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), raw]);
    const verified = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
    assert.equal(verified, true);
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.equal(payload.aud, 'https://fcm.googleapis.com');
    assert.ok(payload.exp > Math.floor(Date.now() / 1000));
    // 410 Gone：自动清理失效订阅
    status = 410;
    const r2 = await push.notify({});
    assert.equal(r2.removed, 1);
    assert.equal(push.hasSubscriptions(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2EE 纯模块：HKDF+AES-256-GCM 往返；AAD/口令/篡改必失败；key 形状与 proof', () => {
  const keyStr = makeE2eeKeyString();
  assert.equal(validE2eeKeyString(keyStr), true);
  assert.equal(validE2eeKeyString('short'), false);
  const key = deriveE2eeKey(keyStr);
  const env = encryptJson({ hello: '世界', n: 1 }, key, 'POST /api/x');
  assert.match(env, /^v1:/);
  assert.deepEqual(JSON.parse(decryptEnvelope(env, key, 'POST /api/x')), { hello: '世界', n: 1 });
  assert.throws(() => decryptEnvelope(env, key, 'POST /api/y')); // AAD 不符
  assert.throws(() => decryptEnvelope(env, deriveE2eeKey(makeE2eeKeyString()), 'POST /api/x')); // 错口令
  const raw = Buffer.from(env.slice(3), 'base64url');
  raw[raw.length - 1] ^= 0xff;
  assert.throws(() => decryptEnvelope(`v1:${raw.toString('base64url')}`, key, 'POST /api/x')); // 篡改
  assert.equal(e2eeActivationProof(keyStr), crypto.createHmac('sha256', keyStr).update('shore-e2ee-activate-v1').digest('base64url'));
  assert.equal(e2eeDisableProof(keyStr), crypto.createHmac('sha256', keyStr).update('shore-e2ee-disable-v1').digest('base64url'));
});

test('P1-6 XFF：loopback 只信最近一跳（最后一段）；非 loopback 忽略 XFF；空段过滤与截断', () => {
  assert.equal(pickClientIp('127.0.0.1', '1.2.3.4, 5.6.7.8'), '5.6.7.8');
  assert.equal(pickClientIp('::1', '1.2.3.4, 5.6.7.8, , '), '5.6.7.8', '空段要过滤');
  assert.equal(pickClientIp('::ffff:127.0.0.1', '9.9.9.9'), '9.9.9.9');
  assert.equal(pickClientIp('127.0.0.1', ''), '127.0.0.1');
  assert.equal(pickClientIp('127.0.0.1', ' , '), '127.0.0.1');
  // 非 loopback 来源完全忽略客户端自带的 XFF
  assert.equal(pickClientIp('203.0.113.9', '1.2.3.4, 5.6.7.8'), '203.0.113.9');
  assert.equal(pickClientIp('192.168.1.20', '1.2.3.4'), '192.168.1.20');
  // 长度截断
  assert.equal(pickClientIp('127.0.0.1', 'a'.repeat(200)).length, 64);
});

test('E2EE 端到端（HTTP）：激活前兼容明文；激活后强制加密（拒明文）；请求/响应可解密；list 不泄露 key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-e2ee-'));
  const store = createStore({ dataDir: path.join(dir, 'shore') });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const paired = auth.pair({ code, name: 'E2E Phone' });
  const cookie = `shore_sess=${paired.token}`;
  const provision = auth.e2eeProvision(paired.device.id);
  const keyStr = provision.key;
  assert.equal(JSON.stringify(auth.list()).includes(keyStr), false, '设备列表不能泄露 e2eeKey');
  assert.ok(Array.isArray(auth.list()) && 'e2eeKey' in auth.list()[0] === false);
  const keyBuf = deriveE2eeKey(keyStr);
  const calls = { queue: [] };
  const sessions = {
    listSessions: async () => [{ id: 's1', title: 'T' }],
    sessionDetail: async (id) => ({ id, messages: [] }),
    promptSession: async () => ({ accepted: true }),
    cancelSession: async () => ({ cancelled: true }),
    createSession: async () => ({ sessionId: 's' }),
    origins: async () => ({ ok: true }),
    readQueue: () => ({ available: false, items: [] }),
    updateQueueItem: async (id, itemId, kind) => { calls.queue.push([id, itemId, kind]); return { ok: true }; },
  };
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const encHeaders = (extra = {}) => ({ 'content-type': 'application/json', cookie, 'x-shore-e2e': '1', ...extra });
  try {
    // 激活前：明文可用（不锁人）
    const before = await fetch(`${base}/api/sessions`, { headers: { cookie } });
    assert.equal(before.status, 200);
    // 错误 proof 400
    const badAct = await fetch(`${base}/api/e2ee/activate`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ proof: 'wrong' }) });
    assert.equal(badAct.status, 400);
    // 正确 proof 激活（明文，只发 proof）
    const act = await fetch(`${base}/api/e2ee/activate`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ proof: e2eeActivationProof(keyStr) }) });
    assert.equal(act.status, 200);
    assert.equal((await act.json()).e2ee, true);
    // 激活后：明文被拒 426
    const plain = await fetch(`${base}/api/sessions`, { headers: { cookie } });
    assert.equal(plain.status, 426);
    const pj = await plain.json();
    assert.equal(pj.error, 'e2ee_required');
    // 加密 GET：响应是信封，能解开
    const enc = await fetch(`${base}/api/sessions`, { headers: encHeaders() });
    assert.equal(enc.status, 200);
    assert.equal(enc.headers.get('x-shore-e2e'), '1');
    const outer = await enc.json();
    assert.equal(typeof outer.e2e, 'string');
    const inner = JSON.parse(decryptEnvelope(outer.e2e, keyBuf, 'GET /api/sessions'));
    assert.equal(inner.ok, true);
    assert.equal(inner.sessions[0].id, 's1');
    // 加密 POST（请求体也是信封）：服务端解密后交给路由
    const aad = 'POST /api/sessions/s1/queue/m1';
    const reqBody = JSON.stringify({ e2e: encryptJson({ action: 'remove' }, keyBuf, aad) });
    const post = await fetch(`${base}/api/sessions/s1/queue/m1`, { method: 'POST', headers: encHeaders(), body: reqBody });
    assert.equal(post.status, 200);
    const pOuter = await post.json();
    const pInner = JSON.parse(decryptEnvelope(pOuter.e2e, keyBuf, aad));
    assert.equal(pInner.ok, true);
    assert.deepEqual(calls.queue.at(-1), ['s1', 'm1', 'remove']);
    // 头部伪造（有 header 没信封）→ 400
    const fake = await fetch(`${base}/api/sessions/s1/queue/m1`, { method: 'POST', headers: encHeaders(), body: JSON.stringify({ action: 'remove' }) });
    assert.equal(fake.status, 400);
    // 关闭加密需要口令证明（P0-1 修复）：正确 proof 才 200，响应仍是加密信封
    const disableAad = 'POST /api/e2ee/disable';
    const offBody = JSON.stringify({ e2e: encryptJson({ proof: e2eeDisableProof(keyStr) }, keyBuf, disableAad) });
    const off = await fetch(`${base}/api/e2ee/disable`, { method: 'POST', headers: encHeaders(), body: offBody });
    assert.equal(off.status, 200);
    assert.equal(off.headers.get('x-shore-e2e'), '1');
    const offOuter = await off.json();
    const offInner = JSON.parse(decryptEnvelope(offOuter.e2e, keyBuf, disableAad));
    assert.equal(offInner.ok, true);
    assert.equal(offInner.e2ee, false);
    assert.equal(offInner.disabled, true);
    const after = await fetch(`${base}/api/sessions`, { headers: { cookie } });
    assert.equal(after.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('新 link 清旧码：clearCodes 让未用过的旧码立即作废', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-codes-'));
  try {
    const store = createStore({ dataDir: dir });
    const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
    const c1 = auth.makeCode('approve').code;
    const c2 = auth.makeCode('approve').code;
    assert.equal(auth.activeCodes(), 2);
    assert.equal(auth.clearCodes(), 2);
    assert.equal(auth.activeCodes(), 0);
    assert.equal(auth.consumeCode(c1), null);
    assert.equal(auth.consumeCode(c2), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
