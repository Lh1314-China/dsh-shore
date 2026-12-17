// 0.13.5 发布前审计 P1-5：客户端分片上传循环 runAdaptiveChunkedUpload 真执行行为测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runAdaptiveChunkedUpload,
  UPLOAD_CLIENT_CHUNK_BYTES,
  UPLOAD_CLIENT_CHUNK_MIN,
  UPLOAD_CLIENT_CHUNK_MAX,
} from '../public/ui-logic.js';

const KB = 1024;
const b64 = (len, fill = 1) => Buffer.alloc(len, fill).toString('base64');

function makeHarness({ size, chunkSize = UPLOAD_CLIENT_CHUNK_BYTES, sendImpl, statusImpl }) {
  const sent = [];
  const slices = [];
  const progress = [];
  const sleeps = [];
  let offset = 0;
  let index = 0;
  let received = 0;
  let nextIndex = 0;
  let sendCalls = 0;
  let statusCalls = 0;
  const serverSend = async (idx, dataB64) => {
    sendCalls += 1;
    const raw = Buffer.from(dataB64, 'base64');
    sent.push({ index: idx, length: raw.length });
    if (sendImpl) return sendImpl({ idx, raw, sent, state: () => ({ offset, index, received, nextIndex }), set: (p) => { received = p.received; nextIndex = p.nextIndex; } });
    assert.equal(idx, nextIndex, '服务端要求严格顺序');
    received += raw.length;
    nextIndex += 1;
    return { nextIndex, received };
  };
  const serverStatus = async () => {
    statusCalls += 1;
    if (statusImpl) return statusImpl({ state: () => ({ offset, index, received, nextIndex }) });
    return { nextIndex, received };
  };
  const runner = (overrides = {}) => runAdaptiveChunkedUpload({
    size,
    uploadId: 'u1',
    initialChunkBytes: chunkSize,
    minChunkBytes: UPLOAD_CLIENT_CHUNK_MIN,
    maxChunkBytes: UPLOAD_CLIENT_CHUNK_MAX,
    sliceBase64: async (off, len) => { slices.push({ off, len }); return b64(len); },
    sendChunk: serverSend,
    fetchStatus: serverStatus,
    onProgress: (p) => progress.push(p),
    sleep: async (ms) => { sleeps.push(ms); },
    ...overrides,
  });
  return {
    runner, sent, slices, progress, sleeps,
    stats: () => ({ sendCalls, statusCalls }),
  };
}

test('P1-5 行为 1：正常 2 片成功（64KB 起，连续成功 <3 不放大），返回 uploaded/chunks', async () => {
  const size = 100 * KB; // 64KB + 36KB
  const h = makeHarness({ size });
  const r = await h.runner();
  assert.equal(r.uploaded, size);
  assert.equal(r.chunks, 2);
  assert.deepEqual(h.sent.map((x) => x.length), [64 * KB, 36 * KB]);
  assert.equal(h.sent[0].index, 0);
  assert.equal(h.sent[1].index, 1);
  assert.equal(h.stats().statusCalls, 0);
  assert.equal(h.sleeps.length, 0);
  // 第二片仍按 64KB 窗口（没到连续 3 片不放大）
  assert.deepEqual(h.slices.map((s) => [s.off, s.len]), [[0, 64 * KB], [64 * KB, 36 * KB]]);
  // onProgress 收到进度
  assert.equal(h.progress.length, 2);
  assert.equal(h.progress[1].offset, size);
});

test('P1-5 行为 2：首片失败 1 次后缩到 32KB 成功（断言发送片长、offset 前进、退避 sleep）', async () => {
  const size = 80 * KB;
  let failedOnce = false;
  let serverReceived = 0;
  let serverNext = 0;
  const h = makeHarness({
    size,
    sendImpl: async ({ idx, raw }) => {
      if (!failedOnce) {
        failedOnce = true;
        const e = new Error('network');
        e.status = 0;
        e.retryable = true;
        throw e;
      }
      assert.equal(idx, serverNext);
      serverReceived += raw.length;
      serverNext += 1;
      return { nextIndex: serverNext, received: serverReceived };
    },
    statusImpl: async () => ({ nextIndex: serverNext, received: serverReceived }),
  });
  const r = await h.runner();
  assert.equal(r.uploaded, size);
  assert.equal(r.chunks, 3);
  // 第一次切片 64KB 失败；之后缩到 32KB：32 + 32 + 16 = 80KB
  assert.deepEqual(h.sent.map((x) => x.length), [64 * KB, 32 * KB, 32 * KB, 16 * KB]);
  assert.deepEqual(h.sent.map((x) => x.index), [0, 0, 1, 2]);
  assert.equal(h.sleeps.length, 1);
  assert.equal(h.sleeps[0], 500);
  assert.equal(h.slices[1].off, 0, '重试仍从同一 offset 重切');
  assert.equal(h.slices[1].len, 32 * KB, '重试片长减半');
  const retryProgress = h.progress.find((p) => p.retrying);
  assert.ok(retryProgress, '应有慢网重试 onProgress 提示');
  assert.equal(retryProgress.chunkBytes, 32 * KB);
  assert.equal(retryProgress.attempt, 1);
  // offset 最终推进到 size
  assert.equal(h.progress[h.progress.length - 1].offset, size);
});

test('P1-5 行为 3：失败但 status 显示服务端已收（nextIndex 前进）→ 不重发、追平 offset/index', async () => {
  const size = 128 * KB;
  let serverReceived = 0;
  let serverNext = 0;
  let failFirst = true;
  const h = makeHarness({
    size,
    sendImpl: async ({ idx, raw }) => {
      if (failFirst) {
        failFirst = false;
        // 服务端其实写入成功，但响应丢了
        serverReceived += raw.length;
        serverNext += 1;
        const e = new Error('timeout');
        e.status = 0;
        e.retryable = true;
        throw e;
      }
      assert.equal(idx, serverNext);
      serverReceived += raw.length;
      serverNext += 1;
      return { nextIndex: serverNext, received: serverReceived };
    },
    statusImpl: async () => ({ nextIndex: serverNext, received: serverReceived }),
  });
  const r = await h.runner();
  assert.equal(r.uploaded, size);
  assert.equal(r.chunks, 2);
  // index 0 发了 1 次（失败但已收），之后直接发 index 1，不重发 index 0
  assert.deepEqual(h.sent.map((x) => x.index), [0, 1]);
  assert.deepEqual(h.sent.map((x) => x.length), [64 * KB, 64 * KB]);
  assert.equal(h.stats().statusCalls, 1);
  assert.equal(h.sleeps.length, 0, '已收追平不等待重试');
});

test('P1-5 行为 4：status 404 → 抛会话失效错误（upload_not_found），不重试', async () => {
  const size = 64 * KB;
  const h = makeHarness({
    size,
    sendImpl: async () => {
      const e = new Error('network reset');
      e.status = 0;
      e.retryable = true;
      throw e;
    },
    statusImpl: async () => {
      const se = new Error('upload_not_found');
      se.status = 404;
      throw se;
    },
  });
  await assert.rejects(
    () => h.runner(),
    (e) => {
      assert.equal(e.code, 'upload_not_found');
      assert.equal(e.status, 404);
      assert.match(e.message, /上传会话已失效/);
      return true;
    },
  );
  assert.equal(h.stats().sendCalls, 1, 'status 404 后不再发送分片');
  assert.equal(h.stats().statusCalls, 1);
  assert.equal(h.sleeps.length, 0);
});

test('P1-5 行为 5：某片连续失败到 maxAttempts → 抛最后错误且不再请求；onStatusLost 可注入', async () => {
  const size = 64 * KB;
  let lost = 0;
  const h = makeHarness({
    size,
    sendImpl: async () => {
      const e = new Error('boom-500');
      e.status = 500;
      throw e;
    },
    statusImpl: async () => ({ nextIndex: 0, received: 0 }),
  });
  await assert.rejects(() => h.runner({ onStatusLost: () => { lost += 1; } }), /boom-500/);
  assert.equal(h.stats().sendCalls, 6, '默认 maxAttempts=6：正好 6 次');
  assert.equal(h.stats().statusCalls, 6);
  assert.equal(h.sleeps.length, 5, '最后一次失败不再 sleep');
  assert.deepEqual(h.sleeps, [500, 1000, 1500, 2000, 2500]);
  assert.equal(lost, 0, '非 404 不触发 onStatusLost');
  // 不可重试错误（400/413/401/403）直接抛，不查 status 不重试
  for (const status of [400, 413, 401, 403]) {
    const h2 = makeHarness({
      size,
      sendImpl: async () => { const e = new Error(`err-${status}`); e.status = status; throw e; },
      statusImpl: async () => ({ nextIndex: 0, received: 0 }),
    });
    await assert.rejects(() => h2.runner(), new RegExp(`err-${status}`));
    assert.equal(h2.stats().sendCalls, 1, `${status} 不重试`);
    assert.equal(h2.stats().statusCalls, 0, `${status} 不查 status`);
    assert.equal(h2.sleeps.length, 0);
  }
});

test('P1-5 行为 6：连续 3 片成功后片长翻倍（64→128），且不超过 maxChunkBytes', async () => {
  const size = 512 * KB;
  const maxChunk = 128 * KB;
  const h = makeHarness({ size });
  const r = await h.runner({ maxChunkBytes: maxChunk });
  assert.equal(r.uploaded, size);
  // 64,64,64 → 翻倍 128；128 连续成功后 adaptive 想翻到 256 但被 maxChunkBytes=128 夹住
  assert.deepEqual(h.sent.map((x) => x.length), [64 * KB, 64 * KB, 64 * KB, 128 * KB, 128 * KB, 64 * KB]);
  assert.equal(h.sent.every((x) => x.length <= maxChunk), true, '单片长度不能超过 maxChunkBytes');
  assert.equal(r.chunks, 6);
  // 服务端返回不一致 → 查 status 校准；status nextIndex <= index 抛「分片序号异常」
  const h3 = makeHarness({
    size: 64 * KB,
    sendImpl: async () => ({ nextIndex: 0, received: 0 }),
    statusImpl: async () => ({ nextIndex: 0, received: 0 }),
  });
  await assert.rejects(() => h3.runner(), /分片序号异常/);
  // 服务端返回不一致但 status 前进到 1 → 追平不重发
  const h4 = makeHarness({
    size: 64 * KB,
    sendImpl: async () => ({ nextIndex: 99, received: 1 }),
    statusImpl: async () => ({ nextIndex: 1, received: 64 * KB }),
  });
  const r4 = await h4.runner();
  assert.equal(r4.uploaded, 64 * KB);
  assert.equal(r4.chunks, 1);
  assert.equal(h4.stats().sendCalls, 1);
});

test('P1-5 契约：函数不自己调 abort；空文件安全；不修改常量', async () => {
  const size = 0;
  const h = makeHarness({ size });
  const r = await h.runner();
  assert.equal(r.uploaded, 0);
  assert.equal(r.chunks, 0);
  assert.equal(h.stats().sendCalls, 0);
  // 源码不含 abort 调用（abort 由 app 外层保留）
  const src = (await import('node:fs')).readFileSync(new URL('../public/ui-logic.js', import.meta.url), 'utf8');
  const fnStart = src.indexOf('export async function runAdaptiveChunkedUpload');
  const fnEnd = src.indexOf('export function checkLargeUploadSize', fnStart);
  const fnSrc = src.slice(fnStart, fnEnd);
  assert.equal(fnSrc.includes('abort'), false, '核心循环不应自己调 abort');
  assert.equal(fnSrc.includes('/api/files/upload/abort'), false);
  // 常量保持
  assert.equal(UPLOAD_CLIENT_CHUNK_BYTES, 64 * KB);
  assert.equal(UPLOAD_CLIENT_CHUNK_MIN, 16 * KB);
  assert.equal(UPLOAD_CLIENT_CHUNK_MAX, 256 * KB);
});
