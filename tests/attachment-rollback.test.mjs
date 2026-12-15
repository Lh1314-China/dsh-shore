// 0.10.0 P1-2：发消息失败不自动删除附件对象（避免并发请求互删共享的内容寻址对象）。
// 0.10.1：改为真正走「会记账的假 attachments 服务」的行为测试：
//   - 断言 saveImage 被调用、参数/返回值/attachmentId 正确；
//   - 失败后对象仍可被假服务读到（未被 remove/删除）、磁盘文件仍在；
//   - 假服务存在 exists/remove 但调用次数为 0（不是空断言：若真去删，remove 会被记账/抛错）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';
import { createSessionsApi } from '../src/sessions.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const PNG_ID = `sha256:${crypto.createHash('sha256').update(PNG).digest('hex')}`;

function makeLogger() {
  const lines = [];
  return { lines, debug() {}, info(m) { lines.push(String(m)); }, error(m) { lines.push(String(m)); } };
}

// 会记账的假附件服务：把对象存在内存 map + 可选落盘；remove 若被调用会记录并删对象/文件。
function makeFakeAttachments({ rootDir = '', removeThrows = false } = {}) {
  const calls = { saveImage: [], exists: [], remove: [] };
  const objects = new Map();
  return {
    calls,
    objects,
    async saveImage({ data, mediaType, name }) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const id = `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
      calls.saveImage.push({ id, mediaType, name, data: buf });
      if (rootDir) fs.writeFileSync(path.join(rootDir, id.slice('sha256:'.length)), buf);
      const obj = { id, data: buf, mediaType, bytes: buf.length, width: 1, height: 1, name };
      objects.set(id, obj);
      return { attachmentId: id, mediaType, bytes: buf.length, width: 1, height: 1, name };
    },
    exists(id) {
      calls.exists.push(id);
      return objects.has(id);
    },
    remove(id) {
      calls.remove.push(id);
      if (removeThrows) throw new Error('unlink exploded');
      objects.delete(id);
      if (rootDir) {
        try { fs.unlinkSync(path.join(rootDir, id.slice('sha256:'.length))); } catch { /* ignore */ }
      }
      return true;
    },
    read(id) { return objects.get(id); },
  };
}

function makeCtx({ promptImpl, attachments }) {
  return {
    get(name) { return name === 'attachments' ? attachments : undefined; },
    sessionController: { prompt: promptImpl },
  };
}

function makeSessions({ promptImpl, log, attachments }) {
  const ctx = makeCtx({ promptImpl, attachments });
  return createSessionsApi({
    ctx,
    cfg: {},
    mobileSent: new Set(),
    rememberMobileSent() {},
    log,
  });
}

async function withServer(sessions, fn, logArg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-rollback-'));
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const paired = auth.pair({ code, name: 'TestPhone' });
  const cookie = `shore_sess=${paired.token}`;
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const log = logArg || makeLogger();
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, cookie });
  } finally {
    await new Promise((r) => server.close(r));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const sendImage = (base, cookie) => fetch(`${base}/api/sessions/s1/send`, {
  method: 'POST',
  headers: { cookie, 'content-type': 'application/json' },
  body: JSON.stringify({ text: '看图', image: { dataUrl: `data:image/png;base64,${PNG.toString('base64')}`, name: 'a.png' } }),
});

test('P1-2：saveImageAttachment 调用 attachment.saveImage（参数/返回值正确）、无 fresh、不依赖 exists/remove', async () => {
  const log = makeLogger();
  const attachments = makeFakeAttachments();
  const api = makeSessions({ promptImpl: async () => ({}), attachments, log });
  const ref = await api.saveImageAttachment({ data: PNG, mediaType: 'image/png', name: 'a.png' });

  assert.equal(attachments.calls.saveImage.length, 1, '必须把图片交给 attachments.saveImage');
  assert.equal(attachments.calls.saveImage[0].id, PNG_ID);
  assert.equal(attachments.calls.saveImage[0].mediaType, 'image/png');
  assert.equal(attachments.calls.saveImage[0].name, 'a.png');
  assert.deepEqual(attachments.calls.saveImage[0].data, PNG);

  assert.equal(ref.attachmentId, PNG_ID);
  assert.equal(ref.mediaType, 'image/png');
  assert.equal(ref.bytes, PNG.length);
  assert.equal(ref.width, 1);
  assert.equal(ref.height, 1);
  assert.equal(ref.name, 'a.png');
  assert.equal(Object.prototype.hasOwnProperty.call(ref, 'fresh'), false, '不再有 fresh 标记');
  assert.equal(api.discardNewAttachment, undefined, 'discardNewAttachment 已移除');
  assert.equal(attachments.calls.exists.length, 0, '不得查询附件是否存在');
  assert.equal(attachments.calls.remove.length, 0, '不得删除附件对象');
  assert.equal(attachments.read(PNG_ID)?.data.equals(PNG), true, '对象仍可被附件服务读到');
});

test('P1-2：/send prompt 抛错 → 仍返回 500 原始错误；对象未被删、可被假服务/磁盘读到、只记「发消息失败」日志', async () => {
  const log = makeLogger();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-keep-'));
  const attachments = makeFakeAttachments({ rootDir: root });
  try {
    const sessions = makeSessions({
      attachments, log,
      promptImpl: async () => { throw new Error('prompt boom'); },
    });
    await withServer(sessions, async ({ base, cookie }) => {
      const res = await sendImage(base, cookie);
      assert.equal(res.status, 500);
      const j = await res.json();
      assert.match(j.error, /prompt boom/);

      assert.equal(attachments.calls.saveImage.length, 1, '失败请求确实调用过 saveImage');
      assert.equal(attachments.calls.saveImage[0].id, PNG_ID);
      assert.equal(attachments.calls.remove.length, 0, '失败时绝不调用 remove');
      assert.equal(attachments.calls.exists.length, 0, '失败时不做存在性查询');

      const obj = attachments.read(PNG_ID);
      assert.ok(obj, '对象必须仍留在假附件服务里（未被删/移除）');
      assert.deepEqual(obj.data, PNG);
      const diskFile = path.join(root, PNG_ID.slice('sha256:'.length));
      assert.equal(fs.existsSync(diskFile), true, '磁盘对象文件必须保留');
      assert.deepEqual(fs.readFileSync(diskFile), PNG);
      assert.ok(log.lines.some((l) => /发消息失败/.test(l) && l.includes(PNG_ID)), '失败只记日志并带上附件 id');
    }, log);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('P1-2：/send prompt 成功 → 对象保留可读、remove 不被调用、响应 image 不含内部 fresh 字段', async () => {
  const log = makeLogger();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-ok-'));
  const attachments = makeFakeAttachments({ rootDir: root });
  try {
    let promptCalls = 0;
    const sessions = makeSessions({
      attachments, log,
      promptImpl: async () => { promptCalls += 1; return { accepted: true }; },
    });
    await withServer(sessions, async ({ base, cookie }) => {
      const res = await sendImage(base, cookie);
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(promptCalls, 1);
      assert.equal(attachments.calls.saveImage.length, 1);
      assert.equal(j.image.attachmentId, PNG_ID);
      assert.equal(Object.prototype.hasOwnProperty.call(j.image, 'fresh'), false, 'fresh 不外泄');
      assert.equal(attachments.calls.remove.length, 0);
      assert.equal(attachments.read(PNG_ID)?.data.equals(PNG), true);
      assert.equal(fs.existsSync(path.join(root, PNG_ID.slice('sha256:'.length))), true);
    });
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('P1-2：并发两请求同一新图，一个成功一个失败 → 对象仍在可读，失败方不删除', async () => {
  const log = makeLogger();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-conc-'));
  const attachments = makeFakeAttachments({ rootDir: root });
  try {
    let n = 0;
    const sessions = makeSessions({
      attachments, log,
      promptImpl: async () => {
        n += 1;
        if (n === 1) return { accepted: true };
        throw new Error('second failed');
      },
    });
    await withServer(sessions, async ({ base, cookie }) => {
      const [okRes, failRes] = await Promise.all([sendImage(base, cookie), sendImage(base, cookie)]);
      const statuses = [okRes.status, failRes.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 500]);
      assert.equal(attachments.calls.saveImage.length, 2, '两个请求各自入库');
      assert.equal(attachments.calls.saveImage.every((c) => c.id === PNG_ID), true);
      assert.equal(attachments.calls.remove.length, 0);
      assert.equal(attachments.read(PNG_ID)?.data.equals(PNG), true, '共享对象不得被失败请求删除');
      assert.equal(fs.existsSync(path.join(root, PNG_ID.slice('sha256:'.length))), true);
    });
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('P1-2：失败路径即使假服务 remove 会抛错也不会被调用，原始错误返回 500 且对象可读', async () => {
  const log = makeLogger();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-att-rm-'));
  const attachments = makeFakeAttachments({ rootDir: root, removeThrows: true });
  try {
    const sessions = makeSessions({
      attachments, log,
      promptImpl: async () => { throw new Error('original prompt failure'); },
    });
    await withServer(sessions, async ({ base, cookie }) => {
      const res = await sendImage(base, cookie);
      assert.equal(res.status, 500);
      const j = await res.json();
      assert.match(j.error, /original prompt failure/);
      assert.equal(attachments.calls.saveImage.length, 1);
      assert.equal(attachments.calls.remove.length, 0, 'remove 不应被调用（若调用会抛 unlink exploded）');
      assert.equal(attachments.read(PNG_ID)?.data.equals(PNG), true);
      assert.equal(fs.existsSync(path.join(root, PNG_ID.slice('sha256:'.length))), true);
    });
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
