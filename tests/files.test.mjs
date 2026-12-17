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
import { deriveE2eeKey, decryptEnvelope, encryptJson, e2eeActivationProof } from '../src/e2ee.js';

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
      '/etc/passwd', '\\Windows', 'C:\\Windows', 'c:/x', 'D:foo',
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

// ── 0.13.0 Phase F：工作区文件上传（files.write）──

function findTempFiles(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.name.startsWith('.shore-upload-')) out.push(full);
    if (name.isDirectory()) out.push(...findTempFiles(full));
  }
  return out;
}

test('files.write：新建/已存在 409/overwrite 覆盖/空文件/Unicode 空格/未知 root/父目录缺失/目录目标/上限 413/alias upload', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    assert.equal(svc.upload, svc.write, 'upload 是 write 的别名');
    const buf = Buffer.from('hello 新世界');
    const r = svc.write('r0', 'Alpha/new.txt', buf);
    assert.deepEqual(r, { ok: true, rootId: 'r0', path: 'Alpha/new.txt', name: 'new.txt', size: buf.length, overwritten: false });
    assert.deepEqual(fs.readFileSync(path.join(root, 'Alpha', 'new.txt')), buf);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(root, 'Alpha', 'new.txt')).mode & 0o777, 0o600, '落盘文件应 0600');
    }
    // 已存在且未覆盖 → 409 file_exists，原内容不变
    const again = svc.write('r0', 'Alpha/new.txt', Buffer.from('changed'));
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
    assert.equal(again.error, 'file_exists');
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'new.txt'), 'utf8'), 'hello 新世界');
    // overwrite:true → 覆盖成功
    const over = svc.write('r0', 'Alpha/new.txt', Buffer.from('changed'), { overwrite: true });
    assert.equal(over.ok, true);
    assert.equal(over.overwritten, true);
    assert.equal(over.size, 7);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'new.txt'), 'utf8'), 'changed');
    // 空文件允许
    const empty = svc.write('r0', 'Alpha/empty.bin', Buffer.alloc(0));
    assert.equal(empty.ok, true);
    assert.equal(empty.size, 0);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'empty.bin')).length, 0);
    // Unicode + 空格文件名
    const uni = svc.write('r0', 'Alpha/中文 文件.txt', Buffer.from('ok'));
    assert.equal(uni.ok, true);
    assert.equal(uni.name, '中文 文件.txt');
    assert.equal(uni.path, 'Alpha/中文 文件.txt');
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', '中文 文件.txt'), 'utf8'), 'ok');
    // 未知 root / 父目录缺失 / 目标是目录
    assert.equal(svc.write('r9', 'x.txt', buf).status, 400);
    const noParent = svc.write('r0', 'nope/x.txt', buf);
    assert.equal(noParent.ok, false);
    assert.equal(noParent.status, 404);
    const toDir = svc.write('r0', 'Alpha/sub', buf);
    assert.equal(toDir.ok, false);
    assert.equal(toDir.status, 400);
    assert.equal(svc.write('r0', '', buf).status, 400);
    // 上限：恰好 1024 允许，1025 拒绝 413
    const small = createFileService({ roots: [root], log, maxFileBytes: 1024 });
    assert.equal(small.write('r0', 'Alpha/exact.bin', Buffer.alloc(1024, 1)).ok, true);
    const tooBig = small.write('r0', 'Alpha/over.bin', Buffer.alloc(1025, 1));
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.error, /文件太大（上限/);
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'over.bin')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.write：坏文件名/非法字符/保留名/尾点/冒号/.. / 绝对路径/盘符/空字节/编码绕过/空段/过长 → 400 且不落盘', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    const before = svc.list('r0', 'Alpha').entries.map((e) => e.name).sort();
    const bad = [
      '', '   ', '.', '..', 'Alpha/.', 'Alpha/..',
      'a<b.txt', 'a>b.txt', 'a|b.txt', 'a"b.txt', 'a?b.txt', 'a*b.txt', 'a:b.txt', 'a:stream',
      'CON', 'con.txt', 'NUL.md', 'PRN', 'AUX.txt', 'COM1', 'LPT9.txt', 'Alpha/CON.txt',
      'tail.', 'tail ', 'Alpha/tail.',
      'a\tb.txt', 'a\nb.txt', 'x\u0000y', 'Alpha/x\u0000y',
      'Alpha//x.txt', '//x.txt',
      '../x.txt', 'Alpha/../../x.txt', '..\\x.txt',
      '/etc/passwd', '\\Windows\\x', 'C:\\Windows\\x.txt', 'c:/x.txt', 'D:x.txt',
      '%2e%2e/x.txt', 'Alpha/%2e%2e/%2e%2e/x.txt',
      'a'.repeat(256), 'Alpha/' + 'b'.repeat(256),
      'a/'.repeat(2050) + 'x.txt',
    ];
    for (const p of bad) {
      const r = svc.write('r0', p, Buffer.from('x'));
      assert.equal(r.ok, false, `write 应拒绝 ${JSON.stringify(p)}`);
      assert.equal(r.status, 400, `write ${JSON.stringify(p)} status=${r.status}`);
    }
    const after = svc.list('r0', 'Alpha').entries.map((e) => e.name).sort();
    assert.deepEqual(after, before, '拒绝的写入不应改变目录内容');
    assert.equal(svc.write('r0', 123, Buffer.from('x')).status, 400);
    assert.equal(svc.write('r0', 'Alpha/x.txt', 'not buffer').status, 400);
    // Uint8Array 也接受
    const u8 = svc.write('r0', 'Alpha/u8.bin', new Uint8Array([1, 2, 3]));
    assert.equal(u8.ok, true);
    assert.deepEqual([...fs.readFileSync(path.join(root, 'Alpha', 'u8.bin'))], [1, 2, 3]);
    assert.deepEqual(findTempFiles(root), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.write：父级 symlink/junction 逃逸 → 400，根外不产生文件（无权限创建则显式 skip）', (t) => {
  const { dir, root } = makeTree();
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const link = path.join(root, 'jump');
  try {
    try {
      fs.symlinkSync(outside, link, 'junction');
    } catch {
      t.skip('当前环境无权限创建 symlink/junction');
      return;
    }
    const svc = createFileService({ roots: [root], log });
    const r = svc.write('r0', 'jump/evil.txt', Buffer.from('pwn'));
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(fs.existsSync(path.join(outside, 'evil.txt')), false);
    // 指向根内目录的 junction（不逃逸）仍可写？至少不能逃出根外的路径被拒
    const inside = path.join(root, 'Alpha');
    const linkIn = path.join(root, 'alias');
    try { fs.symlinkSync(inside, linkIn, 'junction'); } catch { /* ignore */ }
    if (fs.existsSync(linkIn)) {
      const okIn = svc.write('r0', 'alias/inner.txt', Buffer.from('in'));
      assert.equal(okIn.ok, true, '父级 symlink 指向根内允许（realpath 仍在根内）');
      assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'inner.txt'), 'utf8'), 'in');
    }
  } finally {
    try { fs.rmSync(link, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(path.join(root, 'alias'), { recursive: true, force: true }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.write：目标是 symlink → 400 拒绝（不写穿链接；无权限创建则显式 skip）', (t) => {
  const { dir, root } = makeTree();
  const outsideFile = path.join(dir, 'outside.txt');
  fs.writeFileSync(outsideFile, 'original');
  const link = path.join(root, 'Alpha', 'link.txt');
  try {
    try {
      fs.symlinkSync(outsideFile, link, 'file');
    } catch {
      t.skip('当前环境无权限创建文件 symlink');
      return;
    }
    const svc = createFileService({ roots: [root], log });
    const r = svc.write('r0', 'Alpha/link.txt', Buffer.from('overwritten'), { overwrite: true });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'original', '不得写穿 symlink 到根外文件');
    assert.equal(fs.existsSync(outsideFile), true);
  } finally {
    try { fs.rmSync(link, { force: true }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.write：重复覆盖写后最终内容完整、无临时文件残留（原子写 rename）', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    const contents = ['AAA', 'BBBBBB', 'CC'];
    for (const c of contents) {
      const r = svc.write('r0', 'Alpha/race.txt', Buffer.from(c), { overwrite: true });
      assert.equal(r.ok, true);
      assert.equal(r.size, Buffer.byteLength(c));
    }
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'race.txt'), 'utf8'), 'CC');
    // 被拒绝的 409 也不能留下临时文件
    assert.equal(svc.write('r0', 'Alpha/race.txt', Buffer.from('DD')).status, 409);
    assert.deepEqual(findTempFiles(root), [], '不应残留 .shore-upload-*.tmp');
    // 重复多次写入不同大小，验证不会出现半截文件
    const big = Buffer.alloc(4096, 9);
    for (let i = 0; i < 6; i += 1) {
      const data = i % 2 === 0 ? big : Buffer.from('small');
      assert.equal(svc.write('r0', 'Alpha/race2.bin', data, { overwrite: true }).ok, true);
      const onDisk = fs.readFileSync(path.join(root, 'Alpha', 'race2.bin'));
      assert.equal(onDisk.equals(data), true, `第 ${i} 次覆盖后磁盘内容必须完整`);
    }
    assert.deepEqual(findTempFiles(root), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeServer({ files, live = null, log: srvLog = log }) {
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
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log: srvLog, files, live });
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

test('HTTP POST /api/files/upload：401 / readonly+approve 403 / full 200 / 坏字段与 base64 400 / 409 / 413 / 覆盖 / 404 / 400 / 旧路由不变', async () => {
  const { dir, root } = makeTree();
  const files = createFileService({ roots: [root], log, maxFileBytes: 1024 });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (cookie, body, extraHeaders = {}) => fetch(`${base}/api/files/upload`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...extraHeaders },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

    // 无 cookie → 401
    assert.equal((await post('', { root: 'r0', path: 'x.txt', dataBase64: 'aGk=' })).status, 401);

    // readonly / approve → 403 forbidden + 文案
    for (const perm of ['readonly', 'approve']) {
      const dev = pairCookie(auth, perm);
      const r = await post(dev.cookie, { root: 'r0', path: 'Alpha/nope.txt', dataBase64: 'aGk=' });
      assert.equal(r.status, 403, `${perm} 上传应 403`);
      const j = await r.json();
      assert.equal(j.ok, false);
      assert.equal(j.error, 'forbidden');
      assert.match(j.message, /上传文件需要 full 权限/);
      assert.equal(fs.existsSync(path.join(root, 'Alpha', 'nope.txt')), false);
    }

    const full = pairCookie(auth, 'full');

    // full 新建文件 → 200，落盘内容正确，响应形状正确且不泄漏绝对路径
    const okRes = await post(full.cookie, { root: 'r0', path: 'Alpha/up.txt', dataBase64: Buffer.from('hello').toString('base64') });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.equal(okText.includes(root), false, '响应不得泄漏绝对路径');
    const okJson = JSON.parse(okText);
    assert.deepEqual(okJson, { ok: true, rootId: 'r0', path: 'Alpha/up.txt', name: 'up.txt', size: 5, overwritten: false });
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'up.txt'), 'utf8'), 'hello');

    // 无 padding 的 base64 也接受
    const noPad = await post(full.cookie, { root: 'r0', path: 'Alpha/nopad.txt', dataBase64: 'aGVsbG8' });
    assert.equal(noPad.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'nopad.txt'), 'utf8'), 'hello');

    // 已存在未覆盖 → 409 file_exists，原内容不变；overwrite:true 覆盖成功
    const conflict = await post(full.cookie, { root: 'r0', path: 'A.txt', dataBase64: Buffer.from('NEW').toString('base64') });
    assert.equal(conflict.status, 409);
    const cj = await conflict.json();
    assert.equal(cj.ok, false);
    assert.equal(cj.error, 'file_exists');
    assert.equal(fs.readFileSync(path.join(root, 'A.txt'), 'utf8'), 'A');
    const overRes = await post(full.cookie, { root: 'r0', path: 'A.txt', dataBase64: Buffer.from('NEW').toString('base64'), overwrite: true });
    assert.equal(overRes.status, 200);
    const oj = await overRes.json();
    assert.equal(oj.ok, true);
    assert.equal(oj.overwritten, true);
    assert.equal(oj.size, 3);
    assert.equal(fs.readFileSync(path.join(root, 'A.txt'), 'utf8'), 'NEW');

    // 缺字段 / 类型错 → 400
    const badBodies = [
      {},
      { root: 'r0' },
      { root: 'r0', path: 'x.txt' },
      { root: 1, path: 'x.txt', dataBase64: 'aGk=' },
      { root: 'r0', path: 2, dataBase64: 'aGk=' },
      { root: 'r0', path: 'x.txt', dataBase64: 3 },
      { root: 'r0', path: 'x.txt', dataBase64: 'aGk=', overwrite: 'yes' },
      [],
      'not json',
    ];
    for (const b of badBodies) {
      const r = await post(full.cookie, b);
      assert.equal(r.status, 400, `坏请求体应 400: ${JSON.stringify(b)}`);
      assert.equal((await r.json()).ok, false);
    }
    // 坏 base64 → 400
    for (const bad64 of ['@@@@', 'abcde', 'A===', 'AB==', 'aGVs bG8=', 'aGVsbG8!', 'a-b_']) {
      const r = await post(full.cookie, { root: 'r0', path: 'Alpha/bad.txt', dataBase64: bad64 });
      assert.equal(r.status, 400, `坏 base64 应 400: ${bad64}`);
      assert.equal(fs.existsSync(path.join(root, 'Alpha', 'bad.txt')), false);
    }
    // 路径问题 → 400 / 父目录缺失 404 / 目录目标 400
    assert.equal((await post(full.cookie, { root: 'r0', path: '../x.txt', dataBase64: 'aGk=' })).status, 400);
    assert.equal((await post(full.cookie, { root: 'r0', path: 'CON', dataBase64: 'aGk=' })).status, 400);
    assert.equal((await post(full.cookie, { root: 'r0', path: 'Alpha/a:b.txt', dataBase64: 'aGk=' })).status, 400);
    assert.equal((await post(full.cookie, { root: 'r9', path: 'x.txt', dataBase64: 'aGk=' })).status, 400);
    assert.equal((await post(full.cookie, { root: 'r0', path: 'nope/x.txt', dataBase64: 'aGk=' })).status, 404);
    assert.equal((await post(full.cookie, { root: 'r0', path: 'Alpha/sub', dataBase64: 'aGk=' })).status, 400);

    // 超限 → 413
    const tooBig = await post(full.cookie, { root: 'r0', path: 'Alpha/big-up.bin', dataBase64: Buffer.alloc(1025, 7).toString('base64') });
    assert.equal(tooBig.status, 413);
    const tj = await tooBig.json();
    assert.equal(tj.ok, false);
    assert.match(tj.error, /文件太大（上限/);
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'big-up.bin')), false);

    // 旧路由不变：roots/list/read 正常，能读到刚上传的文件
    const rootsRes = await fetch(`${base}/api/files/roots`, { headers: { cookie: full.cookie } });
    assert.equal(rootsRes.status, 200);
    assert.deepEqual((await rootsRes.json()).roots, [{ id: 'r0', name: 'ws' }]);
    const listRes = await fetch(`${base}/api/files/list?root=r0&path=Alpha`, { headers: { cookie: full.cookie } });
    assert.equal(listRes.status, 200);
    const lj = await listRes.json();
    assert.ok(lj.entries.some((e) => e.name === 'up.txt' && e.type === 'file'));
    const readRes = await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('Alpha/up.txt')}`, { headers: { cookie: full.cookie } });
    assert.equal(readRes.status, 200);
    assert.equal(Buffer.from((await readRes.json()).base64, 'base64').toString('utf8'), 'hello');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /api/files/upload E2EE（full）：明文 426；带 x-shore-e2e:1 + 加密 body 成功解密、响应自动加密、落盘正确；缺信封 400；错误响应也加密', async () => {
  const { dir, root } = makeTree();
  const files = createFileService({ roots: [root], log });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const dev = pairCookie(auth, 'full');
    const prov = auth.e2eeProvision(dev.device.id);
    assert.ok(auth.e2eeActivate(dev.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const aad = 'POST /api/files/upload';
    const encHeaders = { cookie: dev.cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' };
    const inner = { root: 'r0', path: 'Alpha/e2e.txt', dataBase64: Buffer.from('加密上传').toString('base64'), overwrite: false };

    // 明文请求（无 header）→ 426
    const plain = await fetch(`${base}/api/files/upload`, {
      method: 'POST', headers: { cookie: dev.cookie, 'content-type': 'application/json' }, body: JSON.stringify(inner),
    });
    assert.equal(plain.status, 426);
    assert.equal((await plain.json()).error, 'e2ee_required');
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'e2e.txt')), false);

    // 带 header 但缺信封 → 400（明文错误，不加密）
    const noEnv = await fetch(`${base}/api/files/upload`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify(inner),
    });
    assert.equal(noEnv.status, 400);
    assert.equal((await noEnv.json()).error, '缺少加密信封');

    // 正确加密请求 → 200，响应自动加密可解，磁盘内容正确
    const encRes = await fetch(`${base}/api/files/upload`, {
      method: 'POST',
      headers: encHeaders,
      body: JSON.stringify({ e2e: encryptJson(inner, keyBuf, aad) }),
    });
    assert.equal(encRes.status, 200);
    assert.equal(encRes.headers.get('x-shore-e2e'), '1');
    const outerText = await encRes.text();
    assert.equal(outerText.includes('e2e.txt'), false, 'E2EE 响应不得含明文路径');
    const outer = JSON.parse(outerText);
    assert.match(outer.e2e, /^v1:/);
    const resp = JSON.parse(decryptEnvelope(outer.e2e, keyBuf, aad));
    assert.deepEqual(resp, { ok: true, rootId: 'r0', path: 'Alpha/e2e.txt', name: 'e2e.txt', size: Buffer.byteLength('加密上传'), overwritten: false });
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'e2e.txt'), 'utf8'), '加密上传');

    // 错误响应（409 已存在）同样自动加密可解
    const conflict = await fetch(`${base}/api/files/upload`, {
      method: 'POST',
      headers: encHeaders,
      body: JSON.stringify({ e2e: encryptJson(inner, keyBuf, aad) }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.headers.get('x-shore-e2e'), '1');
    const cOuter = await conflict.json();
    const cInner = JSON.parse(decryptEnvelope(cOuter.e2e, keyBuf, aad));
    assert.equal(cInner.ok, false);
    assert.equal(cInner.error, 'file_exists');
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'e2e.txt'), 'utf8'), '加密上传');

    // E2EE 下 overwrite:true 覆盖成功
    const overBody = { ...inner, dataBase64: Buffer.from('v2').toString('base64'), overwrite: true };
    const overRes = await fetch(`${base}/api/files/upload`, {
      method: 'POST',
      headers: encHeaders,
      body: JSON.stringify({ e2e: encryptJson(overBody, keyBuf, aad) }),
    });
    assert.equal(overRes.status, 200);
    const oInner = JSON.parse(decryptEnvelope((await overRes.json()).e2e, keyBuf, aad));
    assert.equal(oInner.overwritten, true);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'e2e.txt'), 'utf8'), 'v2');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 0.13.3 Phase H：文件重命名 / 删除（service）──

test('files.rename：文件/目录成功、内容保留、旧路径消失、同名 no-op、目标已存在 409、坏 newName 400、源缺失 404、穿越 400', () => {
  const { dir, root } = makeTree();
  try {
    const logs = [];
    const svc = createFileService({ roots: [root], log: { info: (m) => logs.push(m), debug() {}, error() {} } });
    assert.equal(typeof svc.rename, 'function');
    assert.equal(typeof svc.remove, 'function');

    // 文件改名
    const r1 = svc.rename('r0', 'Alpha/hello.txt', 'hi.txt');
    assert.deepEqual(r1, { ok: true, rootId: 'r0', path: 'Alpha/hi.txt', oldPath: 'Alpha/hello.txt', name: 'hi.txt' });
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'hi.txt'), 'utf8'), 'hello world\n');
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'hello.txt')), false);
    assert.ok(logs.some((m) => m.includes('files.rename') && m.includes('from=Alpha/hello.txt') && m.includes('to=Alpha/hi.txt')));

    // 目录改名（内容保留）
    const r2 = svc.rename('r0', 'Alpha/sub', 'sub2');
    assert.equal(r2.ok, true);
    assert.equal(r2.path, 'Alpha/sub2');
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'sub2', 'deep.json'), 'utf8'), '{"a":1}');
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'sub')), false);

    // 同名 no-op
    const noop = svc.rename('r0', 'Alpha/hi.txt', 'hi.txt');
    assert.equal(noop.ok, true);
    assert.equal(noop.path, 'Alpha/hi.txt');
    assert.equal(noop.oldPath, 'Alpha/hi.txt');
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'hi.txt'), 'utf8'), 'hello world\n');

    // 目标已存在 → 409（不覆盖）
    const conflict = svc.rename('r0', 'Alpha/hi.txt', 'sub2');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.error, 'file_exists');
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'hi.txt')), true);

    // 坏 newName
    const badNames = ['', '   ', '.', '..', 'a/b', 'a\\b', 'a<b.txt', 'a>b.txt', 'a|b.txt', 'a"b.txt', 'a?b.txt', 'a*b.txt', 'a:b.txt', 'CON', 'con.txt', 'NUL.md', 'tail.', 'tail ', 'a\tb.txt', 'x\u0000y', 'a'.repeat(256)];
    for (const nm of badNames) {
      const r = svc.rename('r0', 'Alpha/hi.txt', nm);
      assert.equal(r.ok, false, `坏 newName 应拒绝: ${JSON.stringify(nm)}`);
      assert.equal(r.status, 400, `坏 newName status: ${JSON.stringify(nm)}`);
    }
    assert.equal(svc.rename('r0', 'Alpha/hi.txt', 123).status, 400);

    // 源不存在 → 404
    const missing = svc.rename('r0', 'Alpha/nope.txt', 'x.txt');
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    // 穿越 / 非法 relPath → 400
    assert.equal(svc.rename('r0', '../x.txt', 'y.txt').status, 400);
    assert.equal(svc.rename('r0', 'Alpha/../../x.txt', 'y.txt').status, 400);
    assert.equal(svc.rename('r0', '', 'y.txt').status, 400);
    assert.equal(svc.rename('r9', 'Alpha/hi.txt', 'y.txt').status, 400);
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'hi.txt')), true, '拒绝后源文件仍在');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.remove：文件/空目录成功、非空目录 409 dir_not_empty、不存在 404、根/空路径 400、穿越 400、symlink 拒绝（无权限显式 skip）', (t) => {
  const { dir, root } = makeTree();
  try {
    const logs = [];
    const svc = createFileService({ roots: [root], log: { info: (m) => logs.push(m), debug() {}, error() {} } });
    // 文件删除
    fs.writeFileSync(path.join(root, 'Alpha', 'del.txt'), 'bye');
    const f = svc.remove('r0', 'Alpha/del.txt');
    assert.deepEqual(f, { ok: true, rootId: 'r0', path: 'Alpha/del.txt', type: 'file' });
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'del.txt')), false);
    assert.ok(logs.some((m) => m.includes('files.remove') && m.includes('path=Alpha/del.txt') && m.includes('type=file')));
    // 空目录删除
    fs.mkdirSync(path.join(root, 'Alpha', 'emptyDir'));
    const d = svc.remove('r0', 'Alpha/emptyDir');
    assert.deepEqual(d, { ok: true, rootId: 'r0', path: 'Alpha/emptyDir', type: 'dir' });
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'emptyDir')), false);
    // 非空目录 → 409
    const ne = svc.remove('r0', 'Alpha');
    assert.equal(ne.ok, false);
    assert.equal(ne.status, 409);
    assert.equal(ne.error, 'dir_not_empty');
    assert.match(ne.message, /目录非空/);
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'hi.txt')) || fs.existsSync(path.join(root, 'Alpha', 'hello.txt')), true);
    // 不存在 404
    assert.equal(svc.remove('r0', 'Alpha/nope.txt').status, 404);
    // 根 / 空路径 / 穿越 400
    assert.equal(svc.remove('r0', '').status, 400);
    assert.equal(svc.remove('r0', '.').status, 400);
    assert.equal(svc.remove('r0', '../x').status, 400);
    assert.equal(svc.remove('r0', 'Alpha/../../x').status, 400);
    assert.equal(svc.remove('r9', 'A.txt').status, 400);
    // 目标 symlink → 400（无权限显式 skip）
    const outsideFile = path.join(dir, 'outside-del.txt');
    fs.writeFileSync(outsideFile, 'keep');
    const link = path.join(root, 'Alpha', 'link-del.txt');
    try {
      fs.symlinkSync(outsideFile, link, 'file');
    } catch {
      t.skip('当前环境无权限创建文件 symlink');
      return;
    }
    const rmLink = svc.remove('r0', 'Alpha/link-del.txt');
    assert.equal(rmLink.ok, false);
    assert.equal(rmLink.status, 400);
    assert.equal(fs.existsSync(outsideFile), true, '不得删除 symlink 指向的文件');
    const rnLink = svc.rename('r0', 'Alpha/link-del.txt', 'moved.txt');
    assert.equal(rnLink.ok, false);
    assert.equal(rnLink.status, 400);
    assert.equal(svc.startUpload('r0', 'Alpha/link-del.txt', 1).status, 400);
  } finally {
    try { fs.rmSync(path.join(root, 'Alpha', 'link-del.txt'), { force: true }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 0.13.3 Phase H：分片上传（service）──

test('分片上传 service：start/分片顺序/乱序 409/超片 413/超大小 413/finish 内容正确/不完整 400/abort/owner 绑定/覆盖与冲突/临时无残留', () => {
  const { dir, root } = makeTree();
  try {
    const logs = [];
    const svc = createFileService({ roots: [root], log: { info: (m) => logs.push(m), debug() {}, error() {} } });
    assert.equal(typeof svc.startUpload, 'function');
    assert.equal(typeof svc.appendUploadChunk, 'function');
    assert.equal(typeof svc.finishUpload, 'function');
    assert.equal(typeof svc.abortUpload, 'function');
    assert.equal(typeof svc.cleanupUploads, 'function');

    // start
    const start = svc.startUpload('r0', 'Alpha/chunked.bin', 5, { deviceId: 'devA' });
    assert.equal(start.ok, true);
    assert.match(start.uploadId, /^[0-9a-f]{32}$/);
    assert.equal(start.chunkSize, 2 * 1024 * 1024);
    assert.ok(logs.some((m) => m.includes('files.upload.start') && m.includes('path=Alpha/chunked.bin')));
    const parts0 = findTempFiles(root).filter((f) => f.endsWith('.part'));
    assert.equal(parts0.length, 1, '临时文件应在目标目录');
    assert.equal(path.dirname(parts0[0]), path.join(root, 'Alpha'));

    // owner 绑定：deviceId 不匹配 → 404（不泄露存在性）
    assert.equal(svc.appendUploadChunk({ uploadId: start.uploadId, index: 0, data: Buffer.from('ab'), deviceId: 'devB' }).status, 404);
    assert.equal(svc.appendUploadChunk({ uploadId: start.uploadId, index: 0, data: Buffer.from('ab') }).status, 404);
    assert.equal(svc.finishUpload({ uploadId: start.uploadId, deviceId: 'devB' }).status, 404);
    // 乱序 index → 409 upload_index
    const badIdx = svc.appendUploadChunk({ uploadId: start.uploadId, index: 1, data: Buffer.from('ab'), deviceId: 'devA' });
    assert.equal(badIdx.status, 409);
    assert.equal(badIdx.error, 'upload_index');
    // 顺序分片
    assert.deepEqual(svc.appendUploadChunk({ uploadId: start.uploadId, index: 0, data: Buffer.from('ab'), deviceId: 'devA' }), { ok: true, received: 2, nextIndex: 1 });
    assert.deepEqual(svc.appendUploadChunk({ uploadId: start.uploadId, index: 1, data: Buffer.from('cde'), deviceId: 'devA' }), { ok: true, received: 5, nextIndex: 2 });
    // 超大小/超片/坏数据
    assert.equal(svc.appendUploadChunk({ uploadId: start.uploadId, index: 2, data: Buffer.from('x'), deviceId: 'devA' }).status, 413);
    assert.equal(svc.appendUploadChunk({ uploadId: start.uploadId, index: 2, data: Buffer.alloc(2 * 1024 * 1024 + 1, 1), deviceId: 'devA' }).status, 413);
    assert.equal(svc.appendUploadChunk({ uploadId: start.uploadId, index: 2, data: 'not-buffer', deviceId: 'devA' }).status, 400);
    // finish
    const fin = svc.finishUpload({ uploadId: start.uploadId, deviceId: 'devA' });
    assert.deepEqual(fin, { ok: true, rootId: 'r0', path: 'Alpha/chunked.bin', name: 'chunked.bin', size: 5, overwritten: false });
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'chunked.bin'), 'utf8'), 'abcde');
    assert.ok(logs.some((m) => m.includes('files.upload.finish') && m.includes('bytes=5')));
    assert.deepEqual(findTempFiles(root), []);
    assert.equal(svc.finishUpload({ uploadId: start.uploadId, deviceId: 'devA' }).status, 404);

    // 不完整 finish 400（保留会话可续传）
    const stInc = svc.startUpload('r0', 'Alpha/inc.bin', 10, { deviceId: 'd' });
    svc.appendUploadChunk({ uploadId: stInc.uploadId, index: 0, data: Buffer.from('12345'), deviceId: 'd' });
    const inc = svc.finishUpload({ uploadId: stInc.uploadId, deviceId: 'd' });
    assert.equal(inc.ok, false);
    assert.equal(inc.status, 400);
    assert.equal(inc.error, 'upload_incomplete');
    assert.equal(fs.existsSync(path.join(root, 'Alpha', 'inc.bin')), false);
    svc.appendUploadChunk({ uploadId: stInc.uploadId, index: 1, data: Buffer.from('67890'), deviceId: 'd' });
    assert.equal(svc.finishUpload({ uploadId: stInc.uploadId, deviceId: 'd' }).ok, true);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'inc.bin'), 'utf8'), '1234567890');

    // abort：deviceId 不匹配不删；匹配清理临时文件；不存在也返回 ok
    const stAb = svc.startUpload('r0', 'Alpha/abort.bin', 4, { deviceId: 'd' });
    svc.appendUploadChunk({ uploadId: stAb.uploadId, index: 0, data: Buffer.from('ab'), deviceId: 'd' });
    assert.equal(findTempFiles(root).filter((f) => f.endsWith('.part')).length, 1);
    assert.deepEqual(svc.abortUpload({ uploadId: stAb.uploadId, deviceId: 'other' }), { ok: true });
    assert.equal(findTempFiles(root).filter((f) => f.endsWith('.part')).length, 1, '不匹配不能删他人会话');
    assert.deepEqual(svc.abortUpload({ uploadId: stAb.uploadId, deviceId: 'd' }), { ok: true });
    assert.deepEqual(findTempFiles(root), []);
    assert.deepEqual(svc.abortUpload({ uploadId: 'nope' }), { ok: true });

    // 已存在目标未 overwrite → 409；overwrite:true 覆盖
    assert.equal(svc.startUpload('r0', 'Alpha/chunked.bin', 1).status, 409);
    const stOver = svc.startUpload('r0', 'Alpha/chunked.bin', 3, { overwrite: true });
    assert.equal(stOver.ok, true);
    svc.appendUploadChunk({ uploadId: stOver.uploadId, index: 0, data: Buffer.from('NEW') });
    const finOver = svc.finishUpload({ uploadId: stOver.uploadId });
    assert.equal(finOver.overwritten, true);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'chunked.bin'), 'utf8'), 'NEW');

    // finish 时并发出现同名 → 409 file_exists + 清理临时文件
    const stRace = svc.startUpload('r0', 'Alpha/race.bin', 2);
    svc.appendUploadChunk({ uploadId: stRace.uploadId, index: 0, data: Buffer.from('hi') });
    fs.writeFileSync(path.join(root, 'Alpha', 'race.bin'), 'existing');
    const finRace = svc.finishUpload({ uploadId: stRace.uploadId });
    assert.equal(finRace.ok, false);
    assert.equal(finRace.status, 409);
    assert.equal(finRace.error, 'file_exists');
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'race.bin'), 'utf8'), 'existing');
    assert.deepEqual(findTempFiles(root), []);

    // 非法路径 / 目录目标 / 超 64MB / 非整数 size / 父目录缺失
    assert.equal(svc.startUpload('r0', '../x.bin', 1).status, 400);
    assert.equal(svc.startUpload('r0', 'Alpha', 1).status, 400);
    assert.equal(svc.startUpload('r0', 'nope/x.bin', 1).status, 404);
    assert.equal(svc.startUpload('r0', 'Alpha/x.bin', -1).status, 400);
    assert.equal(svc.startUpload('r0', 'Alpha/x.bin', 1.5).status, 400);
    const big = svc.startUpload('r0', 'Alpha/big64.bin', 64 * 1024 * 1024 + 1);
    assert.equal(big.ok, false);
    assert.equal(big.status, 413);
    assert.match(big.error, /文件太大（上限 64 MB）/);
    // 自定义上限
    const smallSvc = createFileService({ roots: [root], log, maxUploadBytes: 1024 });
    assert.equal(smallSvc.startUpload('r0', 'Alpha/smallcap.bin', 2048).status, 413);

    // cleanupUploads 清理全部临时文件
    const stLeft = svc.startUpload('r0', 'Alpha/left.bin', 1);
    assert.equal(findTempFiles(root).filter((f) => f.endsWith('.part')).length, 1);
    svc.cleanupUploads();
    assert.deepEqual(findTempFiles(root), []);
    assert.equal(svc.abortUpload({ uploadId: stLeft.uploadId }).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 0.13.4 Phase H3：上传状态查询 + 孤儿 .part 清理 ──

test('分片上传 service · uploadStatus：新会话 received=0/nextIndex=0/size；分片后前进；owner 不匹配/不存在 404；不泄漏绝对路径', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    assert.equal(typeof svc.uploadStatus, 'function');
    const start = svc.startUpload('r0', 'Alpha/status.bin', 10, { deviceId: 'devA' });
    const st0 = svc.uploadStatus({ uploadId: start.uploadId, deviceId: 'devA' });
    assert.deepEqual(st0, {
      ok: true,
      uploadId: start.uploadId,
      rootId: 'r0',
      path: 'Alpha/status.bin',
      size: 10,
      received: 0,
      nextIndex: 0,
      chunkSize: 2 * 1024 * 1024,
    });
    // 不泄漏临时路径/target 绝对路径
    const text = JSON.stringify(st0);
    assert.equal(text.includes(root), false, 'status 不得包含根绝对路径');
    assert.equal(text.includes(dir), false, 'status 不得包含临时目录绝对路径');
    assert.equal(text.includes('.part'), false, 'status 不得泄漏临时文件名');
    assert.equal(Object.keys(st0).some((k) => /tmp|target/i.test(k)), false, 'status 不应有 tmp/target 字段');

    // 分片后前进；重复发送同一 index 的场景由 status 消除歧义（nextIndex 已 > index）
    assert.deepEqual(svc.appendUploadChunk({ uploadId: start.uploadId, index: 0, data: Buffer.from('abc'), deviceId: 'devA' }), { ok: true, received: 3, nextIndex: 1 });
    const st1 = svc.uploadStatus({ uploadId: start.uploadId, deviceId: 'devA' });
    assert.equal(st1.ok, true);
    assert.equal(st1.received, 3);
    assert.equal(st1.nextIndex, 1);
    assert.equal(st1.size, 10);
    assert.equal(st1.path, 'Alpha/status.bin');
    // 服务端仍严格顺序：重发已收 index → 409 upload_index（客户端应先看 status）
    const dup = svc.appendUploadChunk({ uploadId: start.uploadId, index: 0, data: Buffer.from('abc'), deviceId: 'devA' });
    assert.equal(dup.status, 409);
    assert.equal(dup.error, 'upload_index');

    // owner 不匹配 / 缺 deviceId / 不存在 / 缺参 → 404 upload_not_found
    assert.deepEqual(svc.uploadStatus({ uploadId: start.uploadId, deviceId: 'devB' }), { ok: false, status: 404, error: 'upload_not_found' });
    assert.deepEqual(svc.uploadStatus({ uploadId: start.uploadId }), { ok: false, status: 404, error: 'upload_not_found' });
    assert.deepEqual(svc.uploadStatus({ uploadId: 'deadbeef', deviceId: 'devA' }), { ok: false, status: 404, error: 'upload_not_found' });
    assert.deepEqual(svc.uploadStatus({}), { ok: false, status: 404, error: 'upload_not_found' });
    assert.deepEqual(svc.uploadStatus(), { ok: false, status: 404, error: 'upload_not_found' });
    assert.deepEqual(svc.uploadStatus({ uploadId: 123, deviceId: 'devA' }), { ok: false, status: 404, error: 'upload_not_found' });

    // 补完 + finish 后会话消失 → 404
    svc.appendUploadChunk({ uploadId: start.uploadId, index: 1, data: Buffer.from('defghij'), deviceId: 'devA' });
    assert.equal(svc.finishUpload({ uploadId: start.uploadId, deviceId: 'devA' }).ok, true);
    assert.equal(svc.uploadStatus({ uploadId: start.uploadId, deviceId: 'devA' }).status, 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('分片上传 service · startUpload 清理 10 分钟以上孤儿 .part；活跃会话 .part 不被清；非该命名模式不动', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    const alpha = path.join(root, 'Alpha');
    const oldTime = new Date(Date.now() - 11 * 60 * 1000);
    const freshTime = new Date(Date.now() - 5 * 60 * 1000);
    const orphanOld = path.join(alpha, '.shore-upload-' + 'a'.repeat(32) + '.part');
    const orphanFresh = path.join(alpha, '.shore-upload-' + 'b'.repeat(32) + '.part');
    const otherPart = path.join(alpha, '.shore-upload-nothex.part');
    fs.writeFileSync(orphanOld, 'old');
    fs.writeFileSync(orphanFresh, 'fresh');
    fs.writeFileSync(otherPart, 'other');
    fs.utimesSync(orphanOld, oldTime, oldTime);
    fs.utimesSync(orphanFresh, freshTime, freshTime);
    fs.utimesSync(otherPart, oldTime, oldTime);

    // startUpload 触发 sweep：>10min 孤儿被清；<10min 孤儿 / 非命名模式保留
    const active = svc.startUpload('r0', 'Alpha/active.bin', 4, { deviceId: 'd' });
    assert.equal(active.ok, true);
    assert.equal(fs.existsSync(orphanOld), false, '>10 分钟的孤儿 .part 应被清理');
    assert.equal(fs.existsSync(orphanFresh), true, '<10 分钟的孤儿 .part 不应被清理');
    assert.equal(fs.existsSync(otherPart), true, '非 .shore-upload-<32hex>.part 命名不应被清理');
    const activeTmp = path.join(alpha, `.shore-upload-${active.uploadId}.part`);
    assert.equal(fs.existsSync(activeTmp), true, '活跃会话临时文件应存在');

    // 把活跃会话的临时文件 mtime 改到 11 分钟前，再触发一次 sweep：活跃会话对应文件不能被删
    fs.utimesSync(activeTmp, oldTime, oldTime);
    const trigger = svc.startUpload('r0', 'Alpha/trigger.bin', 1, { deviceId: 'd' });
    assert.equal(trigger.ok, true);
    assert.equal(fs.existsSync(activeTmp), true, '活跃会话的 .part 即使 mtime 很旧也不能删');
    assert.equal(svc.uploadStatus({ uploadId: active.uploadId, deviceId: 'd' }).ok, true, '活跃会话仍可查询');

    // 收尾：cleanupUploads 清掉活跃会话临时文件；0.13.5 P2-2 起 shutdown/cleanupUploads 扫 workspaceRoots 清理孤儿 .part；
    // 非 .shore-upload-<32hex>.part 命名的文件不动
    svc.cleanupUploads();
    assert.equal(fs.existsSync(activeTmp), false);
    assert.equal(fs.existsSync(orphanFresh), false, 'cleanupUploads 应清理根内残留孤儿 .part');
    assert.equal(fs.existsSync(otherPart), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 0.13.3 Phase H：HTTP 重命名/删除 + 分片上传 ──

test('HTTP /api/files/rename|delete：401 / readonly+approve 403 / full 200 / 坏 JSON 与缺字段 400 / 404 / 409 / E2EE 加密成功', async () => {
  const { dir, root } = makeTree();
  const files = createFileService({ roots: [root], log });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (cookie, pathname, body, extraHeaders = {}) => fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...extraHeaders },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal((await post('', '/api/files/rename', { root: 'r0', path: 'A.txt', newName: 'B.txt' })).status, 401);
    assert.equal((await post('', '/api/files/delete', { root: 'r0', path: 'A.txt' })).status, 401);

    for (const perm of ['readonly', 'approve']) {
      const dev = pairCookie(auth, perm);
      for (const [pn, body] of [
        ['/api/files/rename', { root: 'r0', path: 'A.txt', newName: 'B.txt' }],
        ['/api/files/delete', { root: 'r0', path: 'A.txt' }],
      ]) {
        const r = await post(dev.cookie, pn, body);
        assert.equal(r.status, 403, `${perm} ${pn} 应 403`);
        const j = await r.json();
        assert.equal(j.ok, false);
        assert.equal(j.error, 'forbidden');
        assert.match(j.message, /重命名\/删除文件需要 full 权限/);
      }
    }

    const full = pairCookie(auth, 'full');
    // 坏 JSON / 缺字段 / 类型错 → 400
    for (const bad of ['not json', '[]', '{}', { root: 'r0' }, { root: 1, path: 'A.txt', newName: 'B.txt' }, { root: 'r0', path: 'A.txt' }, { root: 'r0', path: 'A.txt', newName: 3 }]) {
      assert.equal((await post(full.cookie, '/api/files/rename', bad)).status, 400, `rename 坏体: ${JSON.stringify(bad)}`);
    }
    for (const bad of ['not json', '[]', '{}', { root: 'r0' }, { root: 1, path: 'A.txt' }, { root: 'r0', path: 2 }]) {
      assert.equal((await post(full.cookie, '/api/files/delete', bad)).status, 400, `delete 坏体: ${JSON.stringify(bad)}`);
    }
    // 重命名成功
    const rnRes = await post(full.cookie, '/api/files/rename', { root: 'r0', path: 'A.txt', newName: 'B.txt' });
    assert.equal(rnRes.status, 200);
    const rnText = await rnRes.text();
    assert.equal(rnText.includes(root), false, '响应不泄漏绝对路径');
    assert.deepEqual(JSON.parse(rnText), { ok: true, rootId: 'r0', path: 'B.txt', oldPath: 'A.txt', name: 'B.txt' });
    assert.equal(fs.readFileSync(path.join(root, 'B.txt'), 'utf8'), 'A');
    assert.equal(fs.existsSync(path.join(root, 'A.txt')), false);
    // 400 穿越 / 404 缺失 / 409 已存在
    assert.equal((await post(full.cookie, '/api/files/rename', { root: 'r0', path: '../x', newName: 'y' })).status, 400);
    assert.equal((await post(full.cookie, '/api/files/rename', { root: 'r0', path: 'nope.txt', newName: 'y.txt' })).status, 404);
    assert.equal((await post(full.cookie, '/api/files/rename', { root: 'r0', path: 'B.txt', newName: 'beta' })).status, 409);
    assert.equal((await post(full.cookie, '/api/files/rename', { root: 'r0', path: 'B.txt', newName: 'bad:name' })).status, 400);
    // 删除成功 / 非空目录 409 / 404 / 400
    const delRes = await post(full.cookie, '/api/files/delete', { root: 'r0', path: 'B.txt' });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { ok: true, rootId: 'r0', path: 'B.txt', type: 'file' });
    assert.equal(fs.existsSync(path.join(root, 'B.txt')), false);
    const neRes = await post(full.cookie, '/api/files/delete', { root: 'r0', path: 'Alpha' });
    assert.equal(neRes.status, 409);
    assert.equal((await neRes.json()).error, 'dir_not_empty');
    assert.equal((await post(full.cookie, '/api/files/delete', { root: 'r0', path: 'nope.txt' })).status, 404);
    assert.equal((await post(full.cookie, '/api/files/delete', { root: 'r0', path: '' })).status, 400);
    assert.equal((await post(full.cookie, '/api/files/delete', { root: 'r0', path: '../x' })).status, 400);

    // E2EE 设备（full）：明文 426，加密 rename/delete 成功且响应加密、磁盘结果正确
    const e2e = pairCookie(auth, 'full');
    const prov = auth.e2eeProvision(e2e.device.id);
    assert.ok(auth.e2eeActivate(e2e.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const encHeaders = { cookie: e2e.cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' };
    const rnAad = 'POST /api/files/rename';
    const renameInner = { root: 'r0', path: 'Beta-file.txt', newName: 'After.txt' };
    fs.writeFileSync(path.join(root, 'Beta-file.txt'), 'e2e-file');
    const plain = await fetch(`${base}/api/files/rename`, {
      method: 'POST', headers: { cookie: e2e.cookie, 'content-type': 'application/json' }, body: JSON.stringify(renameInner),
    });
    assert.equal(plain.status, 426);
    const encRn = await fetch(`${base}/api/files/rename`, {
      method: 'POST',
      headers: encHeaders,
      body: JSON.stringify({ e2e: encryptJson(renameInner, keyBuf, rnAad) }),
    });
    assert.equal(encRn.status, 200);
    assert.equal(encRn.headers.get('x-shore-e2e'), '1');
    const rnOuterText = await encRn.text();
    assert.equal(rnOuterText.includes('After.txt'), false, 'E2EE 响应不得含明文文件名');
    const rnOuter = JSON.parse(rnOuterText);
    assert.match(rnOuter.e2e, /^v1:/);
    const rnInnerResp = JSON.parse(decryptEnvelope(rnOuter.e2e, keyBuf, rnAad));
    assert.deepEqual(rnInnerResp, { ok: true, rootId: 'r0', path: 'After.txt', oldPath: 'Beta-file.txt', name: 'After.txt' });
    assert.equal(fs.readFileSync(path.join(root, 'After.txt'), 'utf8'), 'e2e-file');
    assert.equal(fs.existsSync(path.join(root, 'Beta-file.txt')), false);

    const delAad = 'POST /api/files/delete';
    const delInner = { root: 'r0', path: 'After.txt' };
    const encDel = await fetch(`${base}/api/files/delete`, {
      method: 'POST',
      headers: encHeaders,
      body: JSON.stringify({ e2e: encryptJson(delInner, keyBuf, delAad) }),
    });
    assert.equal(encDel.status, 200);
    assert.equal(encDel.headers.get('x-shore-e2e'), '1');
    const delOuter = await encDel.json();
    const delResp = JSON.parse(decryptEnvelope(delOuter.e2e, keyBuf, delAad));
    assert.deepEqual(delResp, { ok: true, rootId: 'r0', path: 'After.txt', type: 'file' });
    assert.equal(fs.existsSync(path.join(root, 'After.txt')), false);
    // 错误响应也加密（404）
    const enc404 = await fetch(`${base}/api/files/delete`, {
      method: 'POST',
      headers: encHeaders,
      body: JSON.stringify({ e2e: encryptJson(delInner, keyBuf, delAad) }),
    });
    assert.equal(enc404.status, 404);
    assert.equal(enc404.headers.get('x-shore-e2e'), '1');
    const e404 = JSON.parse(decryptEnvelope((await enc404.json()).e2e, keyBuf, delAad));
    assert.equal(e404.ok, false);

    // 旧路由不回归
    const listRes = await fetch(`${base}/api/files/list?root=r0&path=`, { headers: { cookie: full.cookie } });
    assert.equal(listRes.status, 200);
    assert.ok((await listRes.json()).entries.some((e) => e.name === 'Alpha'));
    const readRes = await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}`, { headers: { cookie: full.cookie } });
    assert.equal(readRes.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /api/files/upload/start|chunk|finish|abort：401/403/404/409/413/400/200；多片上传；E2EE full 加密请求/响应且明文 426；旧 /api/files/upload 仍可用', async () => {
  const { dir, root } = makeTree();
  const files = createFileService({ roots: [root], log });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (cookie, pathname, body, extraHeaders = {}) => fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...extraHeaders },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

    // 无 cookie 401
    assert.equal((await post('', '/api/files/upload/start', { root: 'r0', path: 'Alpha/a.bin', size: 1 })).status, 401);
    assert.equal((await post('', '/api/files/upload/chunk', { uploadId: 'x', index: 0, dataBase64: 'YQ==' })).status, 401);
    assert.equal((await post('', '/api/files/upload/finish', { uploadId: 'x' })).status, 401);
    assert.equal((await post('', '/api/files/upload/abort', { uploadId: 'x' })).status, 401);
    // readonly / approve 403
    for (const perm of ['readonly', 'approve']) {
      const dev = pairCookie(auth, perm);
      for (const [pn, body] of [
        ['/api/files/upload/start', { root: 'r0', path: 'Alpha/a.bin', size: 1 }],
        ['/api/files/upload/chunk', { uploadId: 'x', index: 0, dataBase64: 'YQ==' }],
        ['/api/files/upload/finish', { uploadId: 'x' }],
        ['/api/files/upload/abort', { uploadId: 'x' }],
      ]) {
        const r = await post(dev.cookie, pn, body);
        assert.equal(r.status, 403, `${perm} ${pn} 应 403`);
        const j = await r.json();
        assert.equal(j.ok, false);
        assert.equal(j.error, 'forbidden');
        assert.match(j.message, /上传文件需要 full 权限/);
      }
    }

    const full = pairCookie(auth, 'full');
    // 400 参数校验
    for (const bad of ['not json', '[]', '{}', { root: 'r0', path: 'Alpha/a.bin' }, { root: 'r0', path: 'Alpha/a.bin', size: -1 }, { root: 'r0', path: 'Alpha/a.bin', size: 1.5 }, { root: 'r0', path: 'Alpha/a.bin', size: 1, overwrite: 'yes' }, { root: 1, path: 'Alpha/a.bin', size: 1 }]) {
      assert.equal((await post(full.cookie, '/api/files/upload/start', bad)).status, 400, `start 坏体: ${JSON.stringify(bad)}`);
    }
    for (const bad of ['not json', '[]', {}, { uploadId: 'x', index: 0 }, { uploadId: 1, index: 0, dataBase64: 'YQ==' }, { uploadId: 'x', index: -1, dataBase64: 'YQ==' }, { uploadId: 'x', index: 0, dataBase64: '@@@' }]) {
      assert.equal((await post(full.cookie, '/api/files/upload/chunk', bad)).status, 400, `chunk 坏体: ${JSON.stringify(bad)}`);
    }
    for (const bad of ['not json', '[]', {}, { uploadId: 1 }]) {
      assert.equal((await post(full.cookie, '/api/files/upload/finish', bad)).status, 400, `finish 坏体: ${JSON.stringify(bad)}`);
      assert.equal((await post(full.cookie, '/api/files/upload/abort', bad)).status, 400, `abort 坏体: ${JSON.stringify(bad)}`);
    }

    // 413 超 64MB / 404 未知 uploadId / 409 已存在
    const tooBig = await post(full.cookie, '/api/files/upload/start', { root: 'r0', path: 'Alpha/big.bin', size: 64 * 1024 * 1024 + 1 });
    assert.equal(tooBig.status, 413);
    assert.match((await tooBig.json()).error, /文件太大（上限 64 MB）/);
    assert.equal((await post(full.cookie, '/api/files/upload/chunk', { uploadId: 'deadbeef', index: 0, dataBase64: 'YQ==' })).status, 404);
    assert.equal((await post(full.cookie, '/api/files/upload/finish', { uploadId: 'deadbeef' })).status, 404);
    assert.deepEqual(await (await post(full.cookie, '/api/files/upload/abort', { uploadId: 'deadbeef' })).json(), { ok: true });
    assert.equal((await post(full.cookie, '/api/files/upload/start', { root: 'r0', path: 'Alpha/hello.txt', size: 1 })).status, 409);
    assert.equal((await post(full.cookie, '/api/files/upload/start', { root: 'r0', path: '../x.bin', size: 1 })).status, 400);

    // 成功：小数据两片（非 E2EE）
    const payload = Buffer.from('hello-chunked-world');
    const st = await post(full.cookie, '/api/files/upload/start', { root: 'r0', path: 'Alpha/multi.txt', size: payload.length });
    assert.equal(st.status, 200);
    const stJson = await st.json();
    assert.equal(stJson.ok, true);
    assert.equal(stJson.chunkSize, 2 * 1024 * 1024);
    const uploadId = stJson.uploadId;
    // 乱序 409
    assert.equal((await post(full.cookie, '/api/files/upload/chunk', { uploadId, index: 1, dataBase64: payload.slice(10).toString('base64') })).status, 409);
    const c0 = await post(full.cookie, '/api/files/upload/chunk', { uploadId, index: 0, dataBase64: payload.slice(0, 10).toString('base64') });
    assert.equal(c0.status, 200);
    assert.deepEqual(await c0.json(), { ok: true, received: 10, nextIndex: 1 });
    // 不完整 finish 400
    const inc = await post(full.cookie, '/api/files/upload/finish', { uploadId });
    assert.equal(inc.status, 400);
    assert.equal((await inc.json()).error, 'upload_incomplete');
    const c1 = await post(full.cookie, '/api/files/upload/chunk', { uploadId, index: 1, dataBase64: payload.slice(10).toString('base64') });
    assert.equal(c1.status, 200);
    assert.deepEqual(await c1.json(), { ok: true, received: payload.length, nextIndex: 2 });
    const fin = await post(full.cookie, '/api/files/upload/finish', { uploadId });
    assert.equal(fin.status, 200);
    assert.deepEqual(await fin.json(), { ok: true, rootId: 'r0', path: 'Alpha/multi.txt', name: 'multi.txt', size: payload.length, overwritten: false });
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'multi.txt'), 'utf8'), payload.toString());
    assert.deepEqual(findTempFiles(root), []);

    // abort 正常清理
    const stAb = await (await post(full.cookie, '/api/files/upload/start', { root: 'r0', path: 'Alpha/ab.bin', size: 1 })).json();
    await post(full.cookie, '/api/files/upload/chunk', { uploadId: stAb.uploadId, index: 0, dataBase64: 'YQ==' });
    assert.equal(findTempFiles(root).filter((f) => f.endsWith('.part')).length, 1);
    assert.equal((await post(full.cookie, '/api/files/upload/abort', { uploadId: stAb.uploadId })).status, 200);
    assert.deepEqual(findTempFiles(root), []);

    // E2EE full：明文 426，加密 start/chunk/finish 两片以上（2MB + 几 KB）成功，响应加密
    const e2e = pairCookie(auth, 'full');
    const prov = auth.e2eeProvision(e2e.device.id);
    assert.ok(auth.e2eeActivate(e2e.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const encHeaders = { cookie: e2e.cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' };
    const bigLen = 2 * 1024 * 1024 + 1024;
    const bigData = Buffer.alloc(bigLen, 0x5a);
    const startInner = { root: 'r0', path: 'Alpha/big-e2e.bin', size: bigLen };
    const startAad = 'POST /api/files/upload/start';
    const plainStart = await fetch(`${base}/api/files/upload/start`, {
      method: 'POST', headers: { cookie: e2e.cookie, 'content-type': 'application/json' }, body: JSON.stringify(startInner),
    });
    assert.equal(plainStart.status, 426);
    const encStart = await fetch(`${base}/api/files/upload/start`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify({ e2e: encryptJson(startInner, keyBuf, startAad) }),
    });
    assert.equal(encStart.status, 200);
    assert.equal(encStart.headers.get('x-shore-e2e'), '1');
    const encStartOuter = await encStart.json();
    const startResp = JSON.parse(decryptEnvelope(encStartOuter.e2e, keyBuf, startAad));
    assert.equal(startResp.ok, true);
    assert.equal(startResp.chunkSize, 2 * 1024 * 1024);
    const e2eUploadId = startResp.uploadId;

    const chunkAad = 'POST /api/files/upload/chunk';
    const chunk0Inner = { uploadId: e2eUploadId, index: 0, dataBase64: bigData.slice(0, 2 * 1024 * 1024).toString('base64') };
    const encChunk0 = await fetch(`${base}/api/files/upload/chunk`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify({ e2e: encryptJson(chunk0Inner, keyBuf, chunkAad) }),
    });
    assert.equal(encChunk0.status, 200);
    assert.equal(encChunk0.headers.get('x-shore-e2e'), '1');
    const chunk0Resp = JSON.parse(decryptEnvelope((await encChunk0.json()).e2e, keyBuf, chunkAad));
    assert.deepEqual(chunk0Resp, { ok: true, received: 2 * 1024 * 1024, nextIndex: 1 });
    const chunk1Inner = { uploadId: e2eUploadId, index: 1, dataBase64: bigData.slice(2 * 1024 * 1024).toString('base64') };
    const encChunk1 = await fetch(`${base}/api/files/upload/chunk`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify({ e2e: encryptJson(chunk1Inner, keyBuf, chunkAad) }),
    });
    assert.equal(encChunk1.status, 200);
    const chunk1Resp = JSON.parse(decryptEnvelope((await encChunk1.json()).e2e, keyBuf, chunkAad));
    assert.deepEqual(chunk1Resp, { ok: true, received: bigLen, nextIndex: 2 });

    const finishAad = 'POST /api/files/upload/finish';
    const finishInner = { uploadId: e2eUploadId };
    const encFinish = await fetch(`${base}/api/files/upload/finish`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify({ e2e: encryptJson(finishInner, keyBuf, finishAad) }),
    });
    assert.equal(encFinish.status, 200);
    assert.equal(encFinish.headers.get('x-shore-e2e'), '1');
    const encFinishText = await encFinish.text();
    assert.equal(encFinishText.includes('big-e2e.bin'), false, 'E2EE 响应不得含明文路径');
    const finishResp = JSON.parse(decryptEnvelope(JSON.parse(encFinishText).e2e, keyBuf, finishAad));
    assert.deepEqual(finishResp, { ok: true, rootId: 'r0', path: 'Alpha/big-e2e.bin', name: 'big-e2e.bin', size: bigLen, overwritten: false });
    const disk = fs.readFileSync(path.join(root, 'Alpha', 'big-e2e.bin'));
    assert.equal(disk.length, bigLen);
    assert.equal(disk[0], 0x5a);
    assert.equal(disk[bigLen - 1], 0x5a);
    assert.deepEqual(findTempFiles(root), []);

    // 旧 /api/files/upload 仍可用（≤4MB 直传）
    const legacy = await post(full.cookie, '/api/files/upload', { root: 'r0', path: 'Alpha/legacy.txt', dataBase64: Buffer.from('old-way').toString('base64') });
    assert.equal(legacy.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'legacy.txt'), 'utf8'), 'old-way');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 0.13.4 Phase H3：HTTP 上传状态查询 ──

test('HTTP POST /api/files/upload/status：401 / 403 approve+readonly / 400 / 400 空 uploadId / 404 / 200 且不泄漏绝对路径；E2EE full 加密响应且明文 426；旧接口不回归', async () => {
  const { dir, root } = makeTree();
  const logs = [];
  const collectLog = { info: (m) => logs.push(m), debug() {}, error() {} };
  const files = createFileService({ roots: [root], log: collectLog });
  const { dir: srvDir, auth, server } = makeServer({ files, log: collectLog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (cookie, pathname, body, extraHeaders = {}) => fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...extraHeaders },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

    // 401 无 cookie
    assert.equal((await post('', '/api/files/upload/status', { uploadId: 'x' })).status, 401);
    // 403 readonly / approve
    for (const perm of ['readonly', 'approve']) {
      const dev = pairCookie(auth, perm);
      const r = await post(dev.cookie, '/api/files/upload/status', { uploadId: 'x' });
      assert.equal(r.status, 403, `${perm} status 应 403`);
      const j = await r.json();
      assert.equal(j.ok, false);
      assert.equal(j.error, 'forbidden');
      assert.match(j.message, /上传文件需要 full 权限/);
    }
    const full = pairCookie(auth, 'full');
    // 400 参数校验
    for (const bad of ['not json', '[]', '{}', { uploadId: 1 }, { uploadId: '' }, { uploadId: null }]) {
      assert.equal((await post(full.cookie, '/api/files/upload/status', bad)).status, 400, `status 坏体: ${JSON.stringify(bad)}`);
    }
    // 404 不存在
    const nf = await post(full.cookie, '/api/files/upload/status', { uploadId: 'deadbeef' });
    assert.equal(nf.status, 404);
    assert.deepEqual(await nf.json(), { ok: false, status: 404, error: 'upload_not_found' });

    // 200：start → status(0/0) → chunk → status(3/1)；不泄漏绝对路径
    const stStart = await (await post(full.cookie, '/api/files/upload/start', { root: 'r0', path: 'Alpha/st.bin', size: 5 })).json();
    const uploadId = stStart.uploadId;
    const s0 = await post(full.cookie, '/api/files/upload/status', { uploadId });
    assert.equal(s0.status, 200);
    const s0Text = await s0.text();
    assert.equal(s0Text.includes(root), false, 'status 响应不得泄漏根绝对路径');
    assert.equal(s0Text.includes('.part'), false, 'status 响应不得泄漏临时文件');
    assert.deepEqual(JSON.parse(s0Text), { ok: true, uploadId, rootId: 'r0', path: 'Alpha/st.bin', size: 5, received: 0, nextIndex: 0, chunkSize: 2 * 1024 * 1024 });
    assert.equal((await post(full.cookie, '/api/files/upload/chunk', { uploadId, index: 0, dataBase64: Buffer.from('abc').toString('base64') })).status, 200);
    const s1 = await (await post(full.cookie, '/api/files/upload/status', { uploadId })).json();
    assert.deepEqual(s1, { ok: true, uploadId, rootId: 'r0', path: 'Alpha/st.bin', size: 5, received: 3, nextIndex: 1, chunkSize: 2 * 1024 * 1024 });
    assert.ok(logs.some((m) => m.includes('files.upload.status') && m.includes('received=3') && m.includes('nextIndex=1')), '应有 files.upload.status 日志');
    assert.equal(logs.some((m) => m.includes('files.upload.status') && m.includes('abc')), false, '日志不得记内容');
    // 另一个 full 设备（owner 不匹配）→ 404
    const full2 = pairCookie(auth, 'full');
    assert.equal((await post(full2.cookie, '/api/files/upload/status', { uploadId })).status, 404);
    // finish 后会话消失 → 404
    await post(full.cookie, '/api/files/upload/chunk', { uploadId, index: 1, dataBase64: Buffer.from('de').toString('base64') });
    assert.equal((await post(full.cookie, '/api/files/upload/finish', { uploadId })).status, 200);
    assert.equal((await post(full.cookie, '/api/files/upload/status', { uploadId })).status, 404);
    // 旧接口不回归：旧直传仍可用（≤4MB）
    const legacy = await post(full.cookie, '/api/files/upload', { root: 'r0', path: 'Alpha/legacy-st.txt', dataBase64: Buffer.from('ok').toString('base64') });
    assert.equal(legacy.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'Alpha', 'legacy-st.txt'), 'utf8'), 'ok');

    // E2EE full：明文 426；加密 start + 加密 status 响应解密后形状正确且响应里看不到明文路径
    const e2e = pairCookie(auth, 'full');
    const prov = auth.e2eeProvision(e2e.device.id);
    assert.ok(auth.e2eeActivate(e2e.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const encHeaders = { cookie: e2e.cookie, 'content-type': 'application/json', 'x-shore-e2e': '1' };
    const plainSt = await fetch(`${base}/api/files/upload/status`, {
      method: 'POST', headers: { cookie: e2e.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ uploadId: 'x' }),
    });
    assert.equal(plainSt.status, 426);
    const startAad = 'POST /api/files/upload/start';
    const startInner = { root: 'r0', path: 'Alpha/e2e-st.bin', size: 9 };
    const encStart = await fetch(`${base}/api/files/upload/start`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify({ e2e: encryptJson(startInner, keyBuf, startAad) }),
    });
    assert.equal(encStart.status, 200);
    const e2eUploadId = JSON.parse(decryptEnvelope((await encStart.json()).e2e, keyBuf, startAad)).uploadId;
    const stAad = 'POST /api/files/upload/status';
    const encStatus = await fetch(`${base}/api/files/upload/status`, {
      method: 'POST', headers: encHeaders, body: JSON.stringify({ e2e: encryptJson({ uploadId: e2eUploadId }, keyBuf, stAad) }),
    });
    assert.equal(encStatus.status, 200);
    assert.equal(encStatus.headers.get('x-shore-e2e'), '1');
    const encStatusText = await encStatus.text();
    assert.equal(encStatusText.includes('e2e-st.bin'), false, 'E2EE 响应不得含明文路径');
    const statusResp = JSON.parse(decryptEnvelope(JSON.parse(encStatusText).e2e, keyBuf, stAad));
    assert.deepEqual(statusResp, { ok: true, uploadId: e2eUploadId, rootId: 'r0', path: 'Alpha/e2e-st.bin', size: 9, received: 0, nextIndex: 0, chunkSize: 2 * 1024 * 1024 });
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 0.13.3 Phase H2：大文件分片下载（service readSlice）──

test('files.readSlice：首片/中片/尾片/空片/截断/默认 2MB 边界/内容一致/不改文件/日志', () => {
  const { dir, root } = makeTree();
  try {
    const logs = [];
    const svc = createFileService({ roots: [root], log: { info: (m) => logs.push(m), debug() {}, error() {} } });
    assert.equal(typeof svc.readSlice, 'function');
    const src = Buffer.from('0123456789');
    fs.writeFileSync(path.join(root, 'Alpha', 'slice.bin'), src);
    const beforeStat = fs.statSync(path.join(root, 'Alpha', 'slice.bin'));

    // 首片
    const s0 = svc.readSlice('r0', 'Alpha/slice.bin', { offset: 0, limit: 4 });
    assert.equal(s0.ok, true);
    assert.equal(s0.rootId, 'r0');
    assert.equal(s0.path, 'Alpha/slice.bin');
    assert.equal(s0.name, 'slice.bin');
    assert.equal(s0.mime, 'application/octet-stream');
    assert.equal(s0.size, 10);
    assert.equal(s0.offset, 0);
    assert.equal(s0.length, 4);
    assert.equal(s0.done, false);
    assert.equal(Buffer.from(s0.base64, 'base64').toString('utf8'), '0123');
    // 中片
    const s1 = svc.readSlice('r0', 'Alpha/slice.bin', { offset: 4, limit: 4 });
    assert.equal(s1.length, 4);
    assert.equal(s1.done, false);
    assert.equal(Buffer.from(s1.base64, 'base64').toString('utf8'), '4567');
    // 尾片：limit 超出剩余，截断到 size
    const s2 = svc.readSlice('r0', 'Alpha/slice.bin', { offset: 8, limit: 4 });
    assert.equal(s2.length, 2);
    assert.equal(s2.done, true);
    assert.equal(Buffer.from(s2.base64, 'base64').toString('utf8'), '89');
    // 空片：offset >= size
    for (const off of [10, 11, 999]) {
      const e = svc.readSlice('r0', 'Alpha/slice.bin', { offset: off, limit: 4 });
      assert.equal(e.ok, true);
      assert.equal(e.offset, off);
      assert.equal(e.length, 0);
      assert.equal(e.base64, '');
      assert.equal(e.done, true);
      assert.equal(e.size, 10);
    }
    // mime 同现有逻辑
    const j = svc.readSlice('r0', 'Alpha/sub/deep.json', { offset: 0, limit: 100 });
    assert.equal(j.mime, 'application/json; charset=utf-8');
    assert.equal(Buffer.from(j.base64, 'base64').toString('utf8'), '{"a":1}');
    assert.equal(j.done, true);

    // 默认 limit = 2MB（边界）
    const big = Buffer.alloc(2 * 1024 * 1024 + 123, 0x3c);
    for (let i = 0; i < big.length; i += 1) big[i] = i % 251;
    fs.writeFileSync(path.join(root, 'Alpha', 'two-mb.bin'), big);
    const b0 = svc.readSlice('r0', 'Alpha/two-mb.bin');
    assert.equal(b0.ok, true);
    assert.equal(b0.offset, 0);
    assert.equal(b0.length, 2 * 1024 * 1024);
    assert.equal(b0.done, false);
    assert.equal(Buffer.from(b0.base64, 'base64').equals(big.subarray(0, 2 * 1024 * 1024)), true);
    const b1 = svc.readSlice('r0', 'Alpha/two-mb.bin', { offset: 2 * 1024 * 1024 });
    assert.equal(b1.length, 123);
    assert.equal(b1.done, true);
    assert.equal(Buffer.from(b1.base64, 'base64').equals(big.subarray(2 * 1024 * 1024)), true);
    assert.equal(b0.length + b1.length, big.length);

    // 不改文件
    const afterStat = fs.statSync(path.join(root, 'Alpha', 'slice.bin'));
    assert.equal(afterStat.size, beforeStat.size);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.deepEqual(fs.readFileSync(path.join(root, 'Alpha', 'slice.bin')), src);
    // 日志只记 root/path/offset/length，不记内容
    assert.ok(logs.some((m) => m.includes('files.readSlice') && m.includes('root=r0') && m.includes('path=Alpha/slice.bin') && m.includes('offset=0') && m.includes('length=4')));
    assert.equal(logs.some((m) => m.includes('0123')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files.readSlice：非法 offset/limit 400、路径穿越/空路径/目录 400、不存在 404、超 filesMaxUploadBytes 413', () => {
  const { dir, root } = makeTree();
  try {
    const svc = createFileService({ roots: [root], log });
    // 非法 offset（undefined 走默认 0，不算非法）
    for (const off of [-1, 1.5, '0', NaN, Infinity, null]) {
      const r = svc.readSlice('r0', 'Alpha/hello.txt', { offset: off, limit: 4 });
      assert.equal(r.ok, false, `坏 offset 应拒绝: ${String(off)}`);
      assert.equal(r.status, 400);
    }
    // 非法 limit（undefined 走默认 2MB，不算非法）
    for (const lim of [0, -1, 1.5, 2 * 1024 * 1024 + 1, '4', NaN, Infinity, null]) {
      const r = svc.readSlice('r0', 'Alpha/hello.txt', { offset: 0, limit: lim });
      assert.equal(r.ok, false, `坏 limit 应拒绝: ${String(lim)}`);
      assert.equal(r.status, 400);
    }
    // 缺省 { offset, limit } 走默认
    const defaults = svc.readSlice('r0', 'Alpha/hello.txt');
    assert.equal(defaults.ok, true);
    assert.equal(defaults.offset, 0);
    assert.equal(defaults.length, 12);
    assert.equal(defaults.done, true);
    // 路径穿越 / 绝对路径 / 空路径 / 根 / 目录
    for (const p of ['', '.', 'Alpha', 'Alpha/sub', '../x', 'Alpha/../../x', '/etc/passwd', 'C:\\x', 'Alpha/%2e%2e/%2e%2e/x']) {
      const r = svc.readSlice('r0', p, { offset: 0, limit: 4 });
      assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(p)}`);
      assert.equal(r.status, 400, `status for ${JSON.stringify(p)}`);
    }
    assert.equal(svc.readSlice('nope', 'A.txt').status, 400);
    // 不存在 404
    assert.equal(svc.readSlice('r0', 'Alpha/nope.txt').status, 404);
    // 超 maxUploadBytes（默认 64MB 路径，用小配置验证同上传上限与 413 文案）
    const small = createFileService({ roots: [root], log, maxUploadBytes: 2 * 1024 * 1024 });
    fs.writeFileSync(path.join(root, 'Alpha', 'over.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 1));
    const over = small.readSlice('r0', 'Alpha/over.bin', { offset: 0, limit: 10 });
    assert.equal(over.ok, false);
    assert.equal(over.status, 413);
    assert.match(over.error, /文件太大（上限 2 MB）/);
    // 旧 read 仍受 filesMaxBytes 限制（不回归）
    assert.equal(svc.read('r0', 'Alpha/over.bin').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP GET /api/files/read-slice：401 / readonly 403 / approve 200 / 400 / 404 / 413 / 503 / 大文件两片拼接 / 旧 read 不回归', async () => {
  const { dir, root } = makeTree();
  const bigBuf = Buffer.alloc(4 * 1024 * 1024 + 1234);
  for (let i = 0; i < bigBuf.length; i += 1) bigBuf[i] = (i * 31 + 7) % 256;
  fs.writeFileSync(path.join(root, 'Alpha', 'big4.bin'), bigBuf);
  const files = createFileService({ roots: [root], log });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 401
    assert.equal((await fetch(`${base}/api/files/read-slice?root=r0&path=A.txt`)).status, 401);
    // readonly 403
    const ro = pairCookie(auth, 'readonly');
    const roRes = await fetch(`${base}/api/files/read-slice?root=r0&path=A.txt`, { headers: { cookie: ro.cookie } });
    assert.equal(roRes.status, 403);
    const roJson = await roRes.json();
    assert.equal(roJson.ok, false);
    assert.equal(roJson.error, 'forbidden');
    assert.match(roJson.message, /只读设备不能浏览工作区文件/);

    const ap = pairCookie(auth, 'approve');
    // 200 形状 + 不泄漏绝对路径
    const okRes = await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}&offset=0&limit=5`, { headers: { cookie: ap.cookie } });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.equal(okText.includes(root), false, '响应不得泄漏绝对路径');
    const okJson = JSON.parse(okText);
    assert.deepEqual(okJson, {
      ok: true, rootId: 'r0', path: 'Alpha/hello.txt', name: 'hello.txt',
      mime: 'text/plain; charset=utf-8', size: 12, offset: 0, length: 5,
      base64: Buffer.from('hello').toString('base64'), done: false,
    });
    // 缺省 offset/limit
    const defRes = await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}`, { headers: { cookie: ap.cookie } });
    assert.equal(defRes.status, 200);
    const defJson = await defRes.json();
    assert.equal(defJson.offset, 0);
    assert.equal(defJson.length, 12);
    assert.equal(defJson.done, true);
    // 空片
    const eofRes = await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}&offset=12&limit=5`, { headers: { cookie: ap.cookie } });
    assert.equal(eofRes.status, 200);
    const eofJson = await eofRes.json();
    assert.equal(eofJson.length, 0);
    assert.equal(eofJson.base64, '');
    assert.equal(eofJson.done, true);

    // 400 参数
    const badQueries = [
      'offset=-1', 'offset=1.5', 'offset=1e3', 'offset=abc', 'offset=0x10',
      'limit=0', 'limit=-1', 'limit=1.5', 'limit=1e3', `limit=${2 * 1024 * 1024 + 1}`,
    ];
    for (const q of badQueries) {
      const r = await fetch(`${base}/api/files/read-slice?root=r0&path=A.txt&${q}`, { headers: { cookie: ap.cookie } });
      assert.equal(r.status, 400, `坏参数应 400: ${q}`);
      assert.equal((await r.json()).ok, false);
    }
    // 400 路径问题
    for (const p of ['', 'Alpha', '../x', 'Alpha/%2e%2e/%2e%2e/x']) {
      const r = await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent(p)}`, { headers: { cookie: ap.cookie } });
      assert.equal(r.status, 400, `坏路径应 400: ${JSON.stringify(p)}`);
    }
    assert.equal((await fetch(`${base}/api/files/read-slice?root=r9&path=A.txt`, { headers: { cookie: ap.cookie } })).status, 400);
    // 404
    assert.equal((await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('nope.txt')}`, { headers: { cookie: ap.cookie } })).status, 404);

    // 大文件（4MB+1234）按 2MB 分片循环读出并拼接等于原文件（共 3 片：2MB + 2MB + 1234）
    const LIMIT = 2 * 1024 * 1024;
    const chunks = [];
    let off = 0;
    let slices = 0;
    for (;;) {
      const res = await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('Alpha/big4.bin')}&offset=${off}&limit=${LIMIT}`, { headers: { cookie: ap.cookie } });
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.ok, true);
      assert.equal(j.size, bigBuf.length);
      assert.equal(j.offset, off);
      assert.equal(j.length, Math.min(LIMIT, bigBuf.length - off));
      chunks.push(Buffer.from(j.base64, 'base64'));
      off += j.length;
      slices += 1;
      if (j.done === true) break;
      assert.ok(slices < 10, '分片循环不应死循环');
    }
    assert.equal(slices, 3);
    assert.equal(off, bigBuf.length);
    const joined = Buffer.concat(chunks);
    assert.equal(joined.length, bigBuf.length);
    assert.equal(joined.equals(bigBuf), true, '分片拼接必须等于原文件');

    // 旧 /api/files/read 不回归：小文件 200，大文件仍 413
    const oldSmall = await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}`, { headers: { cookie: ap.cookie } });
    assert.equal(oldSmall.status, 200);
    assert.equal(Buffer.from((await oldSmall.json()).base64, 'base64').toString('utf8'), 'hello world\n');
    const oldBig = await fetch(`${base}/api/files/read?root=r0&path=${encodeURIComponent('Alpha/big4.bin')}`, { headers: { cookie: ap.cookie } });
    assert.equal(oldBig.status, 413);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP GET /api/files/read-slice：413（超 maxUploadBytes）；files 未启用 503；E2EE approve/full 加密响应解密后与明文一致', async () => {
  const { dir, root } = makeTree();
  fs.writeFileSync(path.join(root, 'Alpha', 'over-cap.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 7));
  const files = createFileService({ roots: [root], log, maxUploadBytes: 2 * 1024 * 1024 });
  const { dir: srvDir, auth, server } = makeServer({ files });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { dir: srvDir2, auth: auth2, server: server2 } = makeServer({ files: null });
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  try {
    // 413：文件总大小超 maxUploadBytes
    const ap = pairCookie(auth, 'approve');
    const res413 = await fetch(`${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('Alpha/over-cap.bin')}`, { headers: { cookie: ap.cookie } });
    assert.equal(res413.status, 413);
    const j413 = await res413.json();
    assert.equal(j413.ok, false);
    assert.match(j413.error, /文件太大（上限 2 MB）/);

    // 503：files 未启用
    const ap2 = pairCookie(auth2, 'approve');
    const res503 = await fetch(`${base2}/api/files/read-slice?root=r0&path=A.txt`, { headers: { cookie: ap2.cookie } });
    assert.equal(res503.status, 503);
    assert.equal((await res503.json()).ok, false);

    // E2EE：approve 与 full 两种权限
    for (const perm of ['approve', 'full']) {
      const dev = pairCookie(auth, perm);
      const prov = auth.e2eeProvision(dev.device.id);
      assert.ok(auth.e2eeActivate(dev.device.id, e2eeActivationProof(prov.key)));
      const keyBuf = deriveE2eeKey(prov.key);
      const aad = 'GET /api/files/read-slice';
      const url = `${base}/api/files/read-slice?root=r0&path=${encodeURIComponent('Alpha/hello.txt')}&offset=2&limit=4`;

      const plain = await fetch(url, { headers: { cookie: dev.cookie } });
      assert.equal(plain.status, 426);
      assert.equal((await plain.json()).error, 'e2ee_required');

      const enc = await fetch(url, { headers: { cookie: dev.cookie, 'x-shore-e2e': '1' } });
      assert.equal(enc.status, 200);
      assert.equal(enc.headers.get('x-shore-e2e'), '1');
      const outerText = await enc.text();
      assert.equal(outerText.includes('hello.txt'), false, 'E2EE 响应不得含明文文件名');
      assert.equal(outerText.includes(Buffer.from('llo ').toString('base64')), false, 'E2EE 响应不得含明文 base64 内容');
      const outer = JSON.parse(outerText);
      assert.match(outer.e2e, /^v1:/);
      const inner = JSON.parse(decryptEnvelope(outer.e2e, keyBuf, aad));

      // 与明文响应（非 E2EE 设备）形状/内容一致
      const plainOther = pairCookie(auth, 'approve');
      const refRes = await fetch(url, { headers: { cookie: plainOther.cookie } });
      assert.equal(refRes.status, 200);
      const ref = await refRes.json();
      assert.deepEqual(inner, ref);
      assert.equal(Buffer.from(inner.base64, 'base64').toString('utf8'), 'llo ');
      assert.equal(inner.done, false);
    }

    // 大文件 E2EE 两片拼接内容一致（full + 默认 1MB 上限在此服务会被 413，用现有服务读取默认 maxUploadBytes? 此服务上限 1024，
    // 因此仅验证 E2EE 小片；大文件两片已在上一个测试覆盖）
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => server2.close(r));
    fs.rmSync(srvDir, { recursive: true, force: true });
    fs.rmSync(srvDir2, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
