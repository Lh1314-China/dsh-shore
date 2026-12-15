// 0.7.0 Phase B：工作区只读文件服务 + HTTP 路由 + E2EE 设备
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createFileService, mimeForName } from '../src/files.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';
import { deriveE2eeKey, decryptEnvelope, e2eeActivationProof } from '../src/e2ee.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const log = { info() {}, debug() {}, error() {} };

function makeTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-files-'));
  const root = path.join(dir, 'ws');
  fs.mkdirSync(path.join(root, 'beta'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Alpha', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'beta', 'b.txt'), 'beta');
  fs.writeFileSync(path.join(root, 'Alpha', 'hello.txt'), 'hello world\n');
  fs.writeFileSync(path.join(root, 'Alpha', 'sub', 'deep.json'), '{"a":1}');
  fs.writeFileSync(path.join(root, 'A.txt'), 'A');
  fs.writeFileSync(path.join(root, 'blob.xyz'), Buffer.from([0, 1, 2, 3]));
  return { dir, root };
}

test('files.listRoots 只返回 {id,name}；过滤相对路径；空 roots 安全', () => {
  const { dir, root } = makeTree();
  try {
    const missing = path.join(dir, 'no-such-dir');
    const svc = createFileService({ roots: [root, 'relative/path', '', missing], log });
    const roots = svc.listRoots();
    assert.deepEqual(roots.map((r) => r.id), ['r0', 'r1']);
    assert.equal(roots[0].name, 'ws');
    assert.deepEqual(Object.keys(roots[0]).sort(), ['id', 'name']);
    assert.equal(roots[1].name, 'no-such-dir');
    // 无效（不存在）目录安全返回 404，不抛
    const miss = svc.list('r1', '');
    assert.equal(miss.ok, false);
    assert.equal(miss.status, 404);
    // 空 roots
    const empty = createFileService({ roots: [], log });
    assert.deepEqual(empty.listRoots(), []);
    const none = empty.list('r0', '');
    assert.equal(none.ok, false);
    assert.equal(none.status, 400);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.list 排序（目录在前、名字不区分大小写）、条目形状、parent/path', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    const r = svc.list('r0', '');
    assert.equal(r.ok, true);
    assert.equal(r.rootId, 'r0');
    assert.equal(r.rootName, 'ws');
    assert.equal(r.path, '');
    assert.equal(r.parent, null);
    assert.equal(r.truncated, false);
    assert.deepEqual(r.entries.map((e) => e.name), ['Alpha', 'beta', 'A.txt', 'blob.xyz']);
    assert.deepEqual(r.entries.map((e) => e.type), ['dir', 'dir', 'file', 'file']);
    for (const e of r.entries) {
      assert.equal(typeof e.name, 'string');
      assert.ok(e.type === 'dir' || e.type === 'file');
      assert.equal(typeof e.size, 'number');
      assert.equal(typeof e.mtimeMs, 'number');
    }
    const nested = svc.list('r0', 'Alpha');
    assert.equal(nested.ok, true);
    assert.equal(nested.path, 'Alpha');
    assert.equal(nested.parent, '');
    assert.deepEqual(nested.entries.map((e) => e.name), ['sub', 'hello.txt']);
    const deep = svc.list('r0', 'Alpha/sub');
    assert.equal(deep.path, 'Alpha/sub');
    assert.equal(deep.parent, 'Alpha');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.list 缺失目录 / 文件当目录 → 404', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    assert.equal(svc.list('r0', 'nope').status, 404);
    assert.equal(svc.list('r0', 'Alpha/hello.txt').status, 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.read 返回 base64/mime/size/name；目录 400；缺失 404；超大 413', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    const r = svc.read('r0', 'Alpha/hello.txt');
    assert.equal(r.ok, true);
    assert.equal(r.name, 'hello.txt');
    assert.equal(r.size, 12);
    assert.equal(r.mime, 'text/plain; charset=utf-8');
    assert.equal(Buffer.from(r.base64, 'base64').toString('utf8'), 'hello world\n');
    const j = svc.read('r0', 'Alpha/sub/deep.json');
    assert.equal(j.mime, 'application/json; charset=utf-8');
    assert.equal(Buffer.from(j.base64, 'base64').toString('utf8'), '{"a":1}');
    assert.equal(mimeForName('x.unknown'), 'application/octet-stream');
    assert.equal(mimeForName('x.PNG'), 'image/png');

    const dirRead = svc.read('r0', 'Alpha');
    assert.equal(dirRead.ok, false);
    assert.equal(dirRead.status, 400);
    const rootRead = svc.read('r0', '');
    assert.equal(rootRead.ok, false);
    assert.equal(rootRead.status, 400);
    const miss = svc.read('r0', 'no/such/file.txt');
    assert.equal(miss.ok, false);
    assert.equal(miss.status, 404);

    fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(2048, 7));
    const small = createFileService({ roots: [root], log, maxFileBytes: 1024 });
    const big = small.read('r0', 'big.bin');
    assert.equal(big.ok, false);
    assert.equal(big.status, 413);
    assert.match(big.error, /文件太大（上限/);
    const ok = small.read('r0', 'A.txt');
    assert.equal(ok.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('文件读取默认上限为 4MB：4MB+1 字节 → 413（上限 4 MB）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-files-4mb-'));
  try {
    const root = path.join(dir, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'exact.bin'), Buffer.alloc(4 * 1024 * 1024, 1));
    fs.writeFileSync(path.join(root, 'over.bin'), Buffer.alloc(4 * 1024 * 1024 + 1, 1));
    const svc = createFileService({ roots: [root], log });
    const over = svc.read('r0', 'over.bin');
    assert.equal(over.ok, false);
    assert.equal(over.status, 413);
    assert.match(over.error, /文件太大（上限 4 MB）/);
    const exact = svc.read('r0', 'exact.bin');
    assert.equal(exact.ok, true);
    assert.equal(exact.size, 4 * 1024 * 1024);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('路径安全：未知 root / 绝对路径 / 盘符 / .. / 编码绕过 / 空字节 → 400', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    const bad = [
      '..', '../x', '..\\x', 'a/../../x', 'Alpha/../../beta',
      '/etc/passwd', '\\Windows', 'Z:\\Windows', 'z:/x', 'D:foo',
      '%2e%2e/x', 'Alpha/%2e%2e/%2e%2e/x', 'a%5c..%5cx',
      'x\u0000y',
    ];
    for (const p of bad) {
      const lr = svc.list('r0', p);
      assert.equal(lr.ok, false, `list 应拒绝 ${JSON.stringify(p)}`);
      assert.equal(lr.status, 400, `list ${JSON.stringify(p)} status`);
      const rr = svc.read('r0', p);
      assert.equal(rr.ok, false, `read 应拒绝 ${JSON.stringify(p)}`);
      assert.equal(rr.status, 400, `read ${JSON.stringify(p)} status`);
    }
    for (const fun of [(s) => s.list('nope', ''), (s) => s.read('nope', 'A.txt')]) {
      const r = fun(svc);
      assert.equal(r.ok, false);
      assert.equal(r.status, 400);
    }
    // 直接调 resolveInside 也拒绝
    assert.equal(svc.resolveInside('r0', '../x').ok, false);
    assert.equal(svc.resolveInside('r0', '/abs').ok, false);
    // ../ 但通过分隔符规范化后不逃逸
    assert.equal(svc.list('r0', './Alpha/./sub').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('条目超过 maxEntries 截断并标记 truncated', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log, maxEntries: 2 });
    const r = svc.list('r0', '');
    assert.equal(r.ok, true);
    assert.equal(r.truncated, true);
    assert.equal(r.entries.length, 2);
    assert.deepEqual(r.entries.map((e) => e.name), ['Alpha', 'beta']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('指向根外的 symlink/junction 条目不显示、读取被拒（无权限创建则跳过）', (t) => {
  const { dir, root } = makeTree();
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
  const link = path.join(root, 'escape');
  try {
    try {
      fs.symlinkSync(outside, link, 'junction');
    } catch {
      t.skip('当前环境无权限创建 symlink/junction');
      return;
    }
    const svc = createFileService({ roots: [root], log });
    const listed = svc.list('r0', '');
    assert.equal(listed.ok, true);
    assert.equal(listed.entries.some((e) => e.name === 'escape'), false, '指向根外的链接不应显示');
    const readLink = svc.read('r0', 'escape/secret.txt');
    assert.equal(readLink.ok, false);
    assert.equal(readLink.status, 400);
  } finally {
    try { fs.rmSync(link, { recursive: true, force: true }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeServer({ files, live = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-files-http-'));
  const store = createStore({ dataDir: path.join(dir, 'shore') });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const sessions = {
    listSessions: async () => [],
    sessionDetail: async (id) => ({ id, title: 'T', messages: [] }),
    promptSession: async () => ({ accepted: true }),
    cancelSession: async () => ({ cancelled: true }),
    createSession: async () => ({ sessionId: 's' }),
    origins: async () => ({ ok: true }),
    readQueue: () => ({ available: false, items: [] }),
    updateQueueItem: async () => ({ ok: false }),
  };
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log, files, live });
  const server = http.createServer(handler);
  return { dir, auth, server };
}

function pairCookie(auth, permission = 'readonly') {
  const { code } = auth.makeCode(permission);
  const paired = auth.pair({ code, name: 'TestPhone' });
  return { cookie: `shore_sess=${paired.token}`, device: paired.device };
}

test('HTTP /api/files/*：无 cookie 401；readonly 403；approve 可 list/read；坏 root/路径 400；缺失 404；413；E2EE 426/加密可解', async () => {
  const { dir, root } = makeTree();
  fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(2048, 7));
  const files = createFileService({ roots: [root], log, maxFileBytes: 1024 });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 无 cookie
    assert.equal((await fetch(`${base}/api/files/roots`)).status, 401);
    assert.equal((await fetch(`${base}/api/files/list?root=r0`)).status, 401);
    assert.equal((await fetch(`${base}/api/files/read?root=r0&path=A.txt`)).status, 401);

    // 0.10.0 P1-5：readonly 三个文件路由一律 403 forbidden
    const ro = pairCookie(auth, 'readonly');
    for (const url of ['/api/files/roots', '/api/files/list?root=r0', `/api/files/read?root=r0&path=${encodeURIComponent('A.txt')}`]) {
      const r = await fetch(`${base}${url}`, { headers: { cookie: ro.cookie } });
      assert.equal(r.status, 403, `readonly 访问 ${url} 应 403`);
      const j = await r.json();
      assert.equal(j.ok, false);
      assert.equal(j.error, 'forbidden');
      assert.match(j.message, /只读设备不能浏览工作区文件/);
    }
    // 其他只读路由不受影响（会话列表仍可读）
    assert.equal((await fetch(`${base}/api/sessions`, { headers: { cookie: ro.cookie } })).status, 200);

    // approve 设备可浏览/读取
    const ap = pairCookie(auth, 'approve');
    const rootsRes = await fetch(`${base}/api/files/roots`, { headers: { cookie: ap.cookie } });
    assert.equal(rootsRes.status, 200);
    const rootsJson = await rootsRes.json();
    assert.equal(rootsJson.ok, true);
    assert.deepEqual(rootsJson.roots, [{ id: 'r0', name: 'ws' }]);

    const listRes = await fetch(`${base}/api/files/list?root=r0&path=`, { headers: { cookie: ap.cookie } });
    assert.equal(listRes.status, 200);
    const lj = await listRes.json();
    assert.equal(lj.ok, true);
    assert.ok(lj.entries.some((e) => e.name === 'Alpha' && e.type === 'dir'));

    const readRes = await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}`, { headers: { cookie: ap.cookie } });
    assert.equal(readRes.status, 200);
    const rj = await readRes.json();
    assert.equal(rj.ok, true);
    assert.equal(Buffer.from(rj.base64, 'base64').toString('utf8'), 'hello world\n');

    // 坏 root / 坏路径 / 目录读取
    assert.equal((await fetch(`${base}/api/files/list?root=r9`, { headers: { cookie: ap.cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/files/list?root=r0&path=${encodeURIComponent('../x')}`, { headers: { cookie: ap.cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('A.txt')}&path2=1`, { headers: { cookie: ap.cookie } })).status, 200);
    assert.equal((await fetch(`${base}/api/files/read?root=r0&path=`, { headers: { cookie: ap.cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('nope.txt')}`, { headers: { cookie: ap.cookie } })).status, 404);
    // 413
    const bigRes = await fetch(`${base}/api/files/read?root=r0&path=big.bin`, { headers: { cookie: ap.cookie } });
    assert.equal(bigRes.status, 413);
    const bj = await bigRes.json();
    assert.equal(bj.ok, false);
    assert.match(bj.error, /文件太大/);

    // E2EE 设备：激活后明文 426，加密响应可解密
    const e2e = pairCookie(auth, 'approve');
    const prov = auth.e2eeProvision(e2e.device.id);
    const act = auth.e2eeActivate(e2e.device.id, e2eeActivationProof(prov.key));
    assert.ok(act);
    const plain = await fetch(`${base}/api/files/roots`, { headers: { cookie: e2e.cookie } });
    assert.equal(plain.status, 426);
    assert.equal((await plain.json()).error, 'e2ee_required');
    const enc = await fetch(`${base}/api/files/roots`, {
      headers: { cookie: e2e.cookie, 'x-shore-e2e': '1' },
    });
    assert.equal(enc.status, 200);
    assert.equal(enc.headers.get('x-shore-e2e'), '1');
    const outer = await enc.json();
    assert.equal(typeof outer.e2e, 'string');
    const inner = JSON.parse(decryptEnvelope(outer.e2e, deriveE2eeKey(prov.key), 'GET /api/files/roots'));
    assert.equal(inner.ok, true);
    assert.deepEqual(inner.roots, [{ id: 'r0', name: 'ws' }]);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
