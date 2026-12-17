// 0.13.0 Phase F：逐 token 文本流（src/stream.js + events.broadcastStream + 客户端纯函数 + 装配）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createStreamRelay } from '../src/stream.js';
import { createEventsHub } from '../src/events.js';
import { deriveE2eeKey, decryptEnvelope } from '../src/e2ee.js';
import { apply } from '../index.js';
import {
  createStreamState, applyStreamDelta, streamKey, streamRevealStep, STREAM_MAX_CHARS,
  validateUploadName, checkUploadSize, uploadRelPath, UPLOAD_MAX_BYTES,
  checkLargeUploadSize, UPLOAD_MAX_LARGE_BYTES, UPLOAD_CHUNK_SIZE, UPLOAD_CLIENT_CHUNK_BYTES, UPLOAD_CLIENT_CHUNK_MIN, UPLOAD_CLIENT_CHUNK_MAX, UPLOAD_DIRECT_MAX_BYTES, adaptiveChunkBytes, decideUploadChunkRetry, DOWNLOAD_CHUNK_BYTES,
  classifySseFrame, parseSseFrame, parseSseChunk,
} from '../public/ui-logic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeFakeTimers() {
  const timers = new Map();
  const created = [];
  const cleared = [];
  let seq = 0;
  const setTimer = (fn, ms) => {
    const t = { id: ++seq, fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
    timers.set(t.id, t);
    created.push(t);
    return t;
  };
  const clearTimer = (t) => { if (t) cleared.push(t); timers.delete(t?.id); };
  const tickAll = () => {
    for (const t of [...timers.values()]) { timers.delete(t.id); t.fn(); }
  };
  return { setTimer, clearTimer, created, cleared, tickAll, timers };
}

function makeEventsStub({ clients = 1 } = {}) {
  const sent = [];
  let count = clients;
  return {
    sent,
    setCount(n) { count = n; },
    count: () => count,
    broadcastStream(sid, payload) { sent.push({ sid, payload }); },
  };
}

function textDelta(turn, step, text) {
  return { data: { turn, step, chunk: { type: 'text-delta', index: 0, text } } };
}

test('stream relay：只缓冲 text-delta；reasoning/tool-call/block-start/block-end 被忽略', () => {
  const events = makeEventsStub();
  const timers = makeFakeTimers();
  const relay = createStreamRelay({ events, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 1234 });
  // 这些都不该被缓冲/调度
  relay.onChunk('s1', { data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'secret-think' } } });
  relay.onChunk('s1', { data: { turn: 1, step: 1, chunk: { type: 'tool-call-delta', index: 1, id: 't', argumentsDelta: '{"cmd":"secret"}' } } });
  relay.onChunk('s1', { data: { turn: 1, step: 1, chunk: { type: 'block-start', index: 0, blockType: 'text' } } });
  relay.onChunk('s1', { data: { turn: 1, step: 1, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } } } });
  relay.onChunk('s1', { data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '' } } });
  relay.onChunk('s1', { data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 123 } } });
  relay.onChunk('s1', { data: {} });
  assert.equal(relay.pending('s1'), '');
  assert.equal(relay.size(), 0);
  assert.equal(timers.created.length, 0);
  assert.equal(relay.flush('s1'), undefined);
  assert.equal(events.sent.length, 0);
});

test('stream relay：50ms 合并多条 text-delta 为一条；payload 字段正确；timer unref 且清掉', () => {
  const events = makeEventsStub();
  const timers = makeFakeTimers();
  const logs = [];
  const log = { debug: (m) => logs.push(String(m)), info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) };
  const relay = createStreamRelay({ events, log, flushMs: 50, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 777 });
  relay.onChunk('s1', textDelta(1, 2, '你'));
  relay.onChunk('s1', textDelta(1, 2, '好'));
  relay.onChunk('s1', textDelta(1, 2, '！'));
  assert.equal(timers.created.length, 1, '多条 delta 只排一个 flush 定时器');
  assert.equal(timers.created[0].ms, 50);
  assert.equal(timers.created[0].unrefed, true, 'flush 定时器必须 unref');
  assert.equal(events.sent.length, 0, '未到时间不发送');
  assert.equal(relay.pending('s1'), '你好！');
  timers.tickAll();
  assert.equal(events.sent.length, 1);
  assert.deepEqual(events.sent[0], {
    sid: 's1',
    payload: { sessionId: 's1', turn: 1, step: 2, kind: 'text', text: '你好！', at: 777 },
  });
  assert.equal(timers.cleared.length, 1, 'flush 时清掉定时器');
  assert.equal(relay.pending('s1'), '');
});

test('stream relay：turn/step 变化先 flush 旧缓冲再开新键；onEnd 立即 flush；无缓冲 no-op', () => {
  const events = makeEventsStub();
  const timers = makeFakeTimers();
  let t = 1;
  const relay = createStreamRelay({ events, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => t++ });
  relay.onChunk('s1', textDelta(1, 1, 'A'));
  relay.onChunk('s1', textDelta(2, 1, 'B'));
  assert.equal(events.sent.length, 1, '换 turn 时旧缓冲立即 flush');
  assert.equal(events.sent[0].payload.text, 'A');
  assert.equal(events.sent[0].payload.turn, 1);
  assert.equal(relay.pending('s1'), 'B');
  t = 50;
  relay.onEnd('s1');
  assert.equal(events.sent.length, 2, 'onEnd flush 残余文本');
  assert.deepEqual(events.sent[1].payload, { sessionId: 's1', turn: 2, step: 1, kind: 'text', text: 'B', at: 50 });
  assert.equal(timers.cleared.length, 2, '旧 timer 与新 timer 都被清掉');
  assert.equal(relay.pending('s1'), '');
  // 没有缓冲时不再发
  relay.onEnd('s1');
  relay.flush('s1');
  relay.onEnd('missing');
  relay.flushAll();
  assert.equal(events.sent.length, 2);
  assert.equal(relay.size(), 0);
});

test('stream relay：无 SSE 客户端（count=0）不攒数据不发；无 count 方法按有客户端处理', () => {
  const events = makeEventsStub({ clients: 0 });
  const timers = makeFakeTimers();
  const relay = createStreamRelay({ events, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  relay.onChunk('s1', textDelta(1, 1, 'hidden'));
  assert.equal(relay.pending('s1'), '');
  assert.equal(timers.created.length, 0, 'count=0 不排定时器');
  timers.tickAll();
  assert.equal(events.sent.length, 0);
  // 已有缓冲时客户端断开 → flush 丢弃
  events.setCount(1);
  relay.onChunk('s1', textDelta(1, 1, 'visible'));
  events.setCount(0);
  relay.flush('s1');
  assert.equal(events.sent.length, 0);
  assert.equal(relay.pending('s1'), '');

  // 没提供 count 的 stub：按有客户端处理
  const stub = { broadcastStream(sid, payload) { this.got = { sid, payload }; } };
  const timers2 = makeFakeTimers();
  const relay2 = createStreamRelay({ events: stub, setTimer: timers2.setTimer, clearTimer: timers2.clearTimer });
  relay2.onChunk('s2', textDelta(1, 1, 'ok'));
  timers2.tickAll();
  assert.equal(stub.got.payload.text, 'ok');
});

test('stream relay：超过 maxChunkBytes 分段发送（不超上限、不切坏多字节、拼接等于原文）', () => {
  const events = makeEventsStub();
  const timers = makeFakeTimers();
  const relay = createStreamRelay({
    events, maxChunkBytes: 8, flushMs: 10,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 1,
  });
  const text = 'abcdefghijklmnopqrst'; // 20B ASCII → 8+8+4
  relay.onChunk('s1', textDelta(1, 1, text));
  timers.tickAll();
  assert.deepEqual(events.sent.map((x) => x.payload.text), ['abcdefgh', 'ijklmnop', 'qrst']);
  for (const { payload } of events.sent) {
    assert.ok(Buffer.byteLength(payload.text, 'utf8') <= 8);
    assert.equal(payload.kind, 'text');
  }
  assert.equal(events.sent.map((x) => x.payload.text).join(''), text);

  // 多字节：每字 3B，limit 7 → 两字 6B 一段
  events.sent.length = 0;
  const relay2 = createStreamRelay({
    events, maxChunkBytes: 7, flushMs: 10,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 2,
  });
  const zh = '你好世界';
  relay2.onChunk('s2', textDelta(1, 1, zh));
  timers.tickAll();
  assert.equal(events.sent.map((x) => x.payload.text).join(''), zh);
  for (const { payload } of events.sent) assert.ok(Buffer.byteLength(payload.text, 'utf8') <= 7);

  // 单字符就超过上限时也不丢字
  events.sent.length = 0;
  const relay3 = createStreamRelay({
    events, maxChunkBytes: 2, flushMs: 10,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 3,
  });
  relay3.onChunk('s3', textDelta(1, 1, '你a'));
  timers.tickAll();
  assert.equal(events.sent.map((x) => x.payload.text).join(''), '你a');
});

test('stream relay：日志不记录正文内容（只记长度/次数）', () => {
  const events = makeEventsStub();
  const timers = makeFakeTimers();
  const logs = [];
  const log = {
    debug: (m) => logs.push(String(m)),
    info: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)),
  };
  const relay = createStreamRelay({ events, log, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const secret = 'TOP_SECRET_TOKEN_DO_NOT_LOG';
  relay.onChunk('s1', textDelta(1, 1, secret));
  timers.tickAll();
  relay.onChunk('s1', textDelta(1, 2, secret + '2'));
  relay.onEnd('s1');
  assert.ok(logs.length > 0, '应该有 debug 日志');
  for (const line of logs) {
    assert.equal(line.includes(secret), false, '日志不得包含正文');
  }
  const all = logs.join('\n');
  assert.match(all, /sid=s1/);
  assert.match(all, /chars=/);
  assert.match(all, /chunks|parts/);
});

test('stream relay：onFrame（agent/assistant-stream）按 attemptId 关联 turn/step，只发 text-delta，end flush', () => {
  const events = makeEventsStub();
  const timers = makeFakeTimers();
  const relay = createStreamRelay({ events, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 42 });
  relay.onFrame('s1', { type: 'start', attemptId: 'a1', revision: 0, startedAfterSeq: -1, turn: 3, step: 2 });
  relay.onFrame('s1', { type: 'chunk', attemptId: 'a1', index: 0, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'secret-think' } });
  relay.onFrame('s1', { type: 'chunk', attemptId: 'a1', index: 1, time: 2, chunk: { type: 'tool-call-delta', index: 1, id: 't', argumentsDelta: 'secret-args' } });
  relay.onFrame('s1', { type: 'chunk', attemptId: 'a1', index: 2, time: 3, chunk: { type: 'text-delta', index: 0, text: '你' } });
  relay.onFrame('s1', { type: 'chunk', attemptId: 'a1', index: 3, time: 4, chunk: { type: 'text-delta', index: 0, text: '好' } });
  assert.equal(relay.pending('s1'), '你好');
  timers.tickAll();
  assert.equal(events.sent.length, 1);
  assert.deepEqual(events.sent[0], {
    sid: 's1',
    payload: { sessionId: 's1', turn: 3, step: 2, kind: 'text', text: '你好', at: 42 },
  });
  assert.equal(JSON.stringify(events.sent).includes('secret'), false, 'reasoning/tool 内容不得外发');
  // 新 attempt（换 turn/step）：旧缓冲先 flush
  relay.onFrame('s1', { type: 'chunk', attemptId: 'a1', index: 4, time: 5, chunk: { type: 'text-delta', index: 0, text: 'A' } });
  relay.onFrame('s1', { type: 'start', attemptId: 'a2', revision: 0, turn: 4, step: 1 });
  relay.onFrame('s1', { type: 'chunk', attemptId: 'a2', index: 0, time: 6, chunk: { type: 'text-delta', index: 0, text: 'B' } });
  assert.equal(events.sent.length, 2, '换 turn/step 先 flush 旧文本');
  assert.equal(events.sent[1].payload.text, 'A');
  assert.equal(events.sent[1].payload.turn, 3);
  relay.onFrame('s1', { type: 'end', attemptId: 'a2', revision: 0 });
  assert.equal(events.sent.length, 3, 'end flush 残余');
  assert.equal(events.sent[2].payload.text, 'B');
  assert.equal(events.sent[2].payload.turn, 4);
  assert.equal(relay.pending('s1'), '');
  assert.equal(relay.size(), 0);
  // 未知 attempt 的 chunk（没有 start）不应炸；turn/step 为 null 也走 legacy chunk 形状可接收
  relay.onFrame('s1', { type: 'chunk', attemptId: 'zzz', chunk: { type: 'text-delta', index: 0, text: 'x' } });
  assert.equal(relay.pending('s1'), 'x');
  relay.onEnd('s1');
});

// ── events.broadcastStream ──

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

test('events.broadcastStream：明文客户端收到 event: stream 明文 JSON；e2e 客户端收到 {e2e} 信封可解；混合各自正确；无客户端不炸', () => {
  const hub = createEventsHub({ heartbeatMs: 100000 });
  // 无客户端时不炸
  assert.doesNotThrow(() => hub.broadcastStream('s0', { sessionId: 's0', kind: 'text', text: 'x' }));

  const key = deriveE2eeKey('C'.repeat(43));
  const aad = 'GET /api/events';
  const plainRes = fakeRes();
  const e2eRes = fakeRes();
  hub.subscribe(fakeReq(), plainRes);
  hub.subscribe(fakeReq(), e2eRes, { e2eKey: key, e2eAad: aad });
  const payload = { sessionId: 'session-1', turn: 2, step: 3, kind: 'text', text: '你好，世界', at: 1700000000000 };
  hub.broadcastStream('session-1', payload);

  const plainAll = plainRes.chunks.join('');
  assert.match(plainAll, /^[\s\S]*event: stream\ndata: \{.*\}\n\n$/);
  const plainData = plainAll.split('\n').find((l) => l.startsWith('data: ')).slice(6);
  assert.deepEqual(JSON.parse(plainData), payload);

  const e2eAll = e2eRes.chunks.join('');
  assert.match(e2eAll, /event: stream\ndata: \{"e2e":"v1:/);
  assert.equal(e2eAll.includes('session-1'), false, 'E2EE stream 帧不得含明文 sessionId');
  assert.equal(e2eAll.includes('你好'), false, 'E2EE stream 帧不得含明文正文');
  const e2eData = e2eAll.split('\n').find((l) => l.startsWith('data: ')).slice(6);
  const outer = JSON.parse(e2eData);
  assert.equal(typeof outer.e2e, 'string');
  assert.equal(outer.sessionId, undefined);
  const inner = JSON.parse(decryptEnvelope(outer.e2e, key, aad));
  assert.deepEqual(inner, payload);

  // 不修改 seq/既有 broadcast 行为
  hub.broadcast('session-1', 'assistant/message', 9);
  const plainAfter = plainRes.chunks.join('');
  const changes = plainAfter.split('\n').filter((l) => l.startsWith('data: '));
  assert.equal(changes.length, 2);
  const change = JSON.parse(changes[1].slice(6));
  assert.equal(change.sessionId, 'session-1');
  assert.equal(change.type, 'assistant/message');
  assert.equal(change.seq, 9);
  assert.equal(change.at !== undefined, true);
  // 缺 sessionId 的 payload 补齐
  const plainRes2 = fakeRes();
  hub.subscribe(fakeReq(), plainRes2);
  hub.broadcastStream('s2', { kind: 'text', text: 'y' });
  const line2 = plainRes2.chunks.join('').split('\n').find((l) => l.startsWith('data: ')).slice(6);
  assert.equal(JSON.parse(line2).sessionId, 's2');
  hub.closeAll();
});

// ── 客户端纯函数 ──

test('ui-logic stream state：拼接、换 turn/step 重置、忽略非 text、上限截断保留尾部（不改原对象）', () => {
  assert.equal(streamKey(1, 2), '1:2');
  assert.equal(streamKey(0, 0), '0:0');
  assert.equal(streamKey(null, undefined), ':');

  const s0 = createStreamState();
  assert.deepEqual(s0, { key: '', turn: null, step: null, text: '' });
  const s1 = applyStreamDelta(s0, { sessionId: 's', turn: 1, step: 1, kind: 'text', text: '你' });
  assert.notEqual(s1, s0);
  assert.equal(s0.text, '', '不修改原状态');
  const s2 = applyStreamDelta(s1, { sessionId: 's', turn: 1, step: 1, kind: 'text', text: '好' });
  assert.equal(s2.text, '你好');
  assert.equal(s2.key, '1:1');
  assert.equal(s2.turn, 1);
  assert.equal(s2.step, 1);
  // 同 key 不同 turn 类型不影响
  const s3 = applyStreamDelta(s2, { kind: 'text', turn: 1, step: 1, text: '！' });
  assert.equal(s3.text, '你好！');
  // 换 step / turn → 重置
  const s4 = applyStreamDelta(s3, { turn: 1, step: 2, kind: 'text', text: '新' });
  assert.deepEqual(s4, { key: '1:2', turn: 1, step: 2, text: '新' });
  const s5 = applyStreamDelta(s4, { turn: 2, step: 2, kind: 'text', text: '再新' });
  assert.deepEqual(s5, { key: '2:2', turn: 2, step: 2, text: '再新' });
  // 非 text / 空 text / 非对象：原样返回
  assert.equal(applyStreamDelta(s5, { kind: 'reasoning', turn: 2, step: 2, text: 'x' }), s5);
  assert.equal(applyStreamDelta(s5, { kind: 'text', turn: 2, step: 2, text: '' }), s5);
  assert.equal(applyStreamDelta(s5, { kind: 'text', turn: 2, step: 2, text: 123 }), s5);
  assert.equal(applyStreamDelta(s5, null), s5);
  // 上限：保留尾部
  const capped = applyStreamDelta(createStreamState(), { turn: 1, step: 1, kind: 'text', text: 'abcdefgh' }, 5);
  assert.equal(capped.text, 'defgh', '超过上限时截断保留尾部');
  const capped2 = applyStreamDelta(capped, { turn: 1, step: 1, kind: 'text', text: 'XY' }, 5);
  assert.equal(capped2.text, 'fghXY', '追加后再超限继续截断保留尾部');
  // 默认上限 200000
  assert.equal(STREAM_MAX_CHARS, 200000);
  const huge = 'a'.repeat(STREAM_MAX_CHARS + 10) + 'END';
  const big = applyStreamDelta(createStreamState(), { turn: 1, step: 1, kind: 'text', text: huge });
  assert.equal(big.text.length, STREAM_MAX_CHARS);
  assert.equal(big.text.endsWith('END'), true);
});

test('ui-logic streamRevealStep：每拍至少 2 字、长文本按剩余量加速、非正/非法返回 0', () => {
  assert.equal(streamRevealStep(0), 0);
  assert.equal(streamRevealStep(-5), 0);
  assert.equal(streamRevealStep(null), 0);
  assert.equal(streamRevealStep('abc'), 0);
  assert.equal(streamRevealStep(NaN), 0);
  assert.equal(streamRevealStep(1), 2);
  assert.equal(streamRevealStep(150), 2);
  assert.equal(streamRevealStep(300), 2);
  assert.equal(streamRevealStep(301), 3);
  assert.equal(streamRevealStep(1500), 10);
  assert.equal(streamRevealStep(15000), 100);
});

test('ui-logic 上传纯函数：validateUploadName / checkUploadSize / uploadRelPath', () => {
  for (const okName of ['a.txt', '中文 文件.md', 'photo-1.PNG', 'a.b.c.json', '.hidden']) {
    assert.equal(validateUploadName(okName).ok, true, `应允许 ${okName}`);
  }
  const bad = [
    '', '   ', '.', '..', 'a/b.txt', 'a\\b.txt', 'a:b.txt', 'a<b.txt', 'a>b.txt',
    'a"b.txt', 'a|b.txt', 'a?b.txt', 'a*b.txt', 'a\tb.txt', 'a\u0000b.txt',
    'tail.', 'tail ', 'CON', 'con.txt', 'NUL.md', 'COM1', 'LPT9.txt', 'A'.repeat(256),
  ];
  for (const name of bad) {
    const r = validateUploadName(name);
    assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(name)}`);
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length > 0);
  }
  assert.equal(validateUploadName('CONSOLE.txt').ok, true, 'CONSOLE 不是保留名');

  assert.equal(UPLOAD_MAX_BYTES, 4 * 1024 * 1024);
  assert.equal(checkUploadSize(0).ok, true);
  assert.equal(checkUploadSize(UPLOAD_MAX_BYTES).ok, true);
  const over = checkUploadSize(UPLOAD_MAX_BYTES + 1);
  assert.equal(over.ok, false);
  assert.match(over.reason, /4MB/);
  assert.equal(checkUploadSize(1025, 1024).ok, false);
  assert.match(checkUploadSize(1025, 1024).reason, /上限/);
  assert.equal(checkUploadSize(-1).ok, false);
  assert.equal(checkUploadSize('abc').ok, false);

  assert.equal(uploadRelPath('', 'a.txt'), 'a.txt');
  assert.equal(uploadRelPath('Alpha/sub', 'a.txt'), 'Alpha/sub/a.txt');
  assert.equal(uploadRelPath('Alpha', 'a.txt'), 'Alpha/a.txt');
});

test('classifySseFrame：stream 帧带信封 → decrypt_stream；缺信封/明文 → downgrade；旧矩阵不变', () => {
  const streamEvt = parseSseFrame('event: stream\ndata: {"e2e":"v1:AAAA"}');
  const cls = classifySseFrame(streamEvt);
  assert.equal(cls.kind, 'decrypt_stream');
  assert.equal(cls.envelope, 'v1:AAAA');
  assert.equal(cls.frame, streamEvt);
  assert.equal(classifySseFrame('event: stream\ndata: {"e2e":"v1:AAAA"}').kind, 'decrypt_stream');
  // stream 缺信封 / 明文 payload / 坏 JSON / 非法信封 → 仍然降级（不放宽）
  assert.equal(classifySseFrame(parseSseFrame('event: stream\ndata: {"sessionId":"s","text":"hi"}')).kind, 'downgrade');
  assert.equal(classifySseFrame(parseSseFrame('event: stream\ndata: {broken')).kind, 'downgrade');
  assert.equal(classifySseFrame(parseSseFrame('event: stream\ndata: {"e2e":"v2:AAAA"}')).kind, 'downgrade');
  // 旧矩阵
  assert.equal(classifySseFrame(parseSseFrame('event: ping\ndata: {"t":1}')).kind, 'ping');
  assert.equal(classifySseFrame(parseSseFrame('event: close\ndata: {}')).kind, 'control_close');
  assert.equal(classifySseFrame(parseSseFrame('event: change\ndata: {"e2e":"v1:AAAA"}')).kind, 'decrypt');
  assert.equal(classifySseFrame(parseSseFrame('event: change\ndata: {"sessionId":"s"}')).kind, 'downgrade');
  // parseSseChunk 可切出 event: stream 帧
  const p = parseSseChunk('', 'event: stream\ndata: {"e2e":"v1:AAAA"}\n\n');
  assert.deepEqual(p.events, [{ event: 'stream', data: '{"e2e":"v1:AAAA"}' }]);
});

// ── 装配级：index.js 接 session/event assistant/chunk → SSE event: stream ──

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

test('装配：apply 后 agent/assistant-stream 经 relay 发 SSE stream 帧（只发 text-delta），assistant/message 先 flush 再 change', async () => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-stream-apply-'));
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
    sessionQuery: {
      async readSession() { return { events: [], session: {} }; },
      async listSessions() { return []; },
    },
  };
  apply(ctx, {
    host: '127.0.0.1', port, lanProxyPort: 0, dataDir: path.join(dir, 'shore'),
    autoStartTunnel: false, debug: false, publicUrl: 'https://shore.example.test',
  });
  const ac = new AbortController();
  try {
    let ready = false;
    for (let i = 0; i < 40 && !ready; i += 1) {
      try { const r = await fetch(`http://127.0.0.1:${port}/__ping`); ready = r.ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.equal(ready, true);
    // 走工具 link（publicUrl 已配置，不会拉隧道）拿一次性码 → 配对设备 cookie
    const link = await tools.shore.execute({ action: 'link', permission: 'approve' });
    assert.equal(link.ok, true);
    const code = link.code;
    const pairRes = await fetch(`http://127.0.0.1:${port}/?code=${encodeURIComponent(code)}`, { redirect: 'manual', headers: { host: '127.0.0.1' } });
    assert.equal(pairRes.status, 302);
    const sc = typeof pairRes.headers.getSetCookie === 'function' ? pairRes.headers.getSetCookie() : [pairRes.headers.get('set-cookie') || ''];
    const cookie = (sc.find((c) => c.startsWith('shore_sess=')) || '').split(';')[0];
    assert.match(cookie, /^shore_sess=/);

    const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie }, signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const events = [];
    let waiters = [];
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const parsed = parseSseChunk(buf, dec.decode(value, { stream: true }));
          buf = parsed.rest;
          for (const evt of parsed.events) { events.push(evt); for (const w of waiters) w(); waiters = []; }
        }
      } catch { /* aborted */ }
    })();
    const waitFor = async (pred, ms = 2000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return true;
        await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 20); });
      }
      return pred();
    };
    await new Promise((r) => setTimeout(r, 50));
    const listener = handlers['session/event'][0];
    const streamListener = handlers['agent/assistant-stream'][0];
    const session = { header: { id: 'session-stream-1' } };
    const agent = { session };
    // 真实宿主走 agent/assistant-stream（start → chunk → end）；只转发 text-delta
    streamListener({ agent, frame: { type: 'start', attemptId: 'a1', revision: 0, startedAfterSeq: -1, turn: 1, step: 1 } });
    streamListener({ agent, frame: { type: 'chunk', attemptId: 'a1', index: 0, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'SECRET_THINK' } } });
    streamListener({ agent, frame: { type: 'chunk', attemptId: 'a1', index: 1, time: 2, chunk: { type: 'tool-call-delta', index: 1, id: 'x', argumentsDelta: '{"p":"secret"}' } } });
    streamListener({ agent, frame: { type: 'chunk', attemptId: 'a1', index: 2, time: 3, chunk: { type: 'text-delta', index: 0, text: '你好' } } });
    streamListener({ agent, frame: { type: 'chunk', attemptId: 'a1', index: 3, time: 4, chunk: { type: 'text-delta', index: 0, text: '，淬' } } });
    // assistant/message 会先 flush 再广播 change（session/event 的持久事件）
    listener(session, { type: 'assistant/message', seq: 11, data: {} });
    const ok = await waitFor(() => events.some((e) => e.event === 'stream') && events.some((e) => e.event === 'change'));
    assert.equal(ok, true, '应收到 stream 帧与 change 帧');
    const streamFrames = events.filter((e) => e.event === 'stream').map((e) => JSON.parse(e.data));
    assert.ok(streamFrames.length >= 1);
    const joined = streamFrames.map((p) => p.text).join('');
    assert.equal(joined, '你好，淬');
    for (const p of streamFrames) {
      assert.equal(p.sessionId, 'session-stream-1');
      assert.equal(p.kind, 'text');
      assert.equal(p.turn, 1);
      assert.equal(p.step, 1);
      assert.equal(typeof p.at, 'number');
      assert.equal(JSON.stringify(p).includes('SECRET'), false, '不得泄漏 reasoning/tool 内容');
    }
    // stream 帧在 change 帧之前送达（先收完流再收到最终消息信号）
    const firstStreamIdx = events.findIndex((e) => e.event === 'stream');
    const changeIdx = events.findIndex((e) => e.event === 'change' && JSON.parse(e.data).type === 'assistant/message');
    assert.ok(changeIdx >= 0);
    assert.ok(firstStreamIdx < changeIdx, 'stream 帧应早于 assistant/message 的 change 帧');
    try { await reader.cancel(); } catch { /* ignore */ }
    await pump;
  } finally {
    ac.abort();
    for (const d of effects) { try { d(); } catch { /* ignore */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('源码接线：app.js/ui-logic 接入 stream 帧与上传（补充行为测试）', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /addEventListener\('stream'/);
  assert.match(app, /handleStreamPayload/);
  assert.match(app, /applyStreamDelta\(streamState/);
  assert.match(app, /id = 'stream-bubble'/);
  // 0.13.1：客户端打字机节流 + 最终消息到达后等显示追上再交棒 + 隐藏重复的正式气泡
  assert.match(app, /streamRevealStep\(remaining\)/);
  assert.match(app, /function stepReveal\(\)/);
  assert.match(app, /function requestStreamFinish\(\)/);
  assert.match(app, /function finishStreamAfterReveal\(\)/);
  assert.match(app, /function isStreamHiddenMessage\(m\)/);
  assert.match(app, /streamFinalSeen = true/);
  assert.doesNotMatch(app, /d\.type === 'detail'\)\s*\{\s*clearStream\(\)/);
  assert.match(app, /decrypt_stream/);
  assert.match(app, /\/api\/files\/upload/);
  assert.match(app, /api\/me/);
  assert.match(app, /validateUploadName\(f\.name\)/);
  assert.match(app, /checkUploadSize\(f\.size/);
  assert.match(app, /文件已存在，是否覆盖？/);
  assert.match(app, /overwrite: overwrite === true/);
  const httpSrc = fs.readFileSync(path.join(ROOT, 'src', 'http.js'), 'utf8');
  assert.match(httpSrc, /pathname === '\/api\/files\/upload'/);
  assert.match(httpSrc, /can\(device, 'full'\)/);
  const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(idx, /createStreamRelay/);
  assert.match(idx, /agent\/assistant-stream/);
  assert.match(idx, /streamRelay\.onFrame\(sid, frame\)/);
  assert.match(idx, /streamRelay\.onEnd\(sid\)/);
});

// ── 0.13.3 Phase H：大文件分片纯函数 + 重命名/删除/分片客户端与服务端接线 ──

test('checkLargeUploadSize：边界（0 / 4MB / 64MB / 64MB+1）与非法输入；常量 2MB/64MB', () => {
  assert.equal(UPLOAD_MAX_LARGE_BYTES, 64 * 1024 * 1024);
  assert.equal(UPLOAD_CHUNK_SIZE, 2 * 1024 * 1024);
  assert.equal(UPLOAD_MAX_BYTES, 4 * 1024 * 1024);
  assert.deepEqual(checkLargeUploadSize(0), { ok: true, reason: '' });
  assert.deepEqual(checkLargeUploadSize(UPLOAD_MAX_BYTES), { ok: true, reason: '' });
  assert.deepEqual(checkLargeUploadSize(UPLOAD_MAX_BYTES + 1), { ok: true, reason: '' });
  assert.deepEqual(checkLargeUploadSize(UPLOAD_MAX_LARGE_BYTES), { ok: true, reason: '' });
  const over = checkLargeUploadSize(UPLOAD_MAX_LARGE_BYTES + 1);
  assert.equal(over.ok, false);
  assert.match(over.reason, /文件太大（分片上传上限 64MB）/);
  const custom = checkLargeUploadSize(2049, 2048);
  assert.equal(custom.ok, false);
  assert.match(custom.reason, /上限/);
  for (const bad of [-1, 1.5, NaN, Infinity, 'abc', null, undefined]) {
    assert.equal(checkLargeUploadSize(bad).ok, false, `非法 size 应拒绝: ${String(bad)}`);
  }
});

test('源码接线：文件重命名/删除 + 大文件分片上传（路由 / prompt / confirm / 分片读取 / 进度 / 409 覆盖）', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /\/api\/files\/rename/);
  assert.match(app, /\/api\/files\/delete/);
  assert.match(app, /\/api\/files\/upload\/start/);
  assert.match(app, /\/api\/files\/upload\/chunk/);
  assert.match(app, /\/api\/files\/upload\/finish/);
  assert.match(app, /\/api\/files\/upload\/abort/);
  assert.match(app, /window\.prompt\('重命名'/);
  assert.match(app, /window\.confirm\('删除「'/);
  assert.match(app, /已重命名/);
  assert.match(app, /已删除/);
  assert.match(app, /state\.canUpload/);
  assert.match(app, /files-actions/);
  assert.match(app, /runAdaptiveChunkedUpload\(/);
  const uiSrc = fs.readFileSync(path.join(ROOT, 'public', 'ui-logic.js'), 'utf8');
  assert.match(uiSrc, /分片序号异常/);
  assert.match(app, /UPLOAD_CHUNK_SIZE/);
  assert.match(app, /UPLOAD_MAX_LARGE_BYTES/);
  assert.match(app, /checkLargeUploadSize\(f\.size/);
  assert.match(app, /function readBlobBase64\(blob\)/);
  assert.match(app, /f\.slice\(off, off \+ len\)/);
  assert.match(app, /上传中…（已传 /);
  assert.match(app, /文件太大（分片上传上限 64MB）/);
  assert.match(app, /文件已存在，是否覆盖？/);
  assert.match(app, /已取消上传（文件已存在）/);
  assert.match(app, /重命名\/删除文件需要 full 权限|重命名失败：/);
  assert.match(app, /loadList\(\)/);

  const httpSrc = fs.readFileSync(path.join(ROOT, 'src', 'http.js'), 'utf8');
  assert.match(httpSrc, /pathname === '\/api\/files\/rename'/);
  assert.match(httpSrc, /pathname === '\/api\/files\/delete'/);
  assert.match(httpSrc, /\/api\/files\/upload\/start/);
  assert.match(httpSrc, /\/api\/files\/upload\/chunk/);
  assert.match(httpSrc, /\/api\/files\/upload\/finish/);
  assert.match(httpSrc, /\/api\/files\/upload\/abort/);
  assert.match(httpSrc, /重命名\/删除文件需要 full 权限/);
  assert.match(httpSrc, /export function decodeStrictBase64/);
  assert.match(httpSrc, /8 \* 1024 \* 1024/);

  const filesSrc = fs.readFileSync(path.join(ROOT, 'src', 'files.js'), 'utf8');
  assert.match(filesSrc, /function rename\(rootId, relPath, newName\)/);
  assert.match(filesSrc, /function remove\(rootId, relPath\)/);
  assert.match(filesSrc, /function startUpload\(/);
  assert.match(filesSrc, /function appendUploadChunk\(/);
  assert.match(filesSrc, /function finishUpload\(/);
  assert.match(filesSrc, /function abortUpload\(/);
  assert.match(filesSrc, /function cleanupUploads\(/);
  assert.match(filesSrc, /files\.rename root=/);
  assert.match(filesSrc, /files\.remove root=/);
  assert.match(filesSrc, /files\.upload\.start root=/);
  assert.match(filesSrc, /files\.upload\.finish root=/);

  const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(idx, /filesMaxUploadBytes/);
  assert.match(idx, /maxUploadBytes/);

  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.files-main/);
  assert.match(css, /\.files-actions/);
  assert.match(css, /\.files-act/);
});

// ── 0.13.3 Phase H2：大文件分片下载（服务端切片 + 客户端循环拼接）源码接线 ──

test('源码接线：大文件分片下载（/api/files/read-slice、DOWNLOAD_CHUNK_BYTES、分片循环、进度文案、done 防死循环）', () => {
  assert.equal(DOWNLOAD_CHUNK_BYTES, 2 * 1024 * 1024);

  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /downloadFile\(ent\.name, ent\.size\)/);
  assert.match(app, /function downloadFile\(name, size\)/);
  assert.match(app, /\/api\/files\/read-slice\?root=/);
  assert.match(app, /offset=' \+ received \+ '&limit=' \+ DOWNLOAD_CHUNK_BYTES/);
  assert.match(app, /timeoutMs: 60000/);
  assert.match(app, /下载中：.*已下 /);
  assert.match(app, /r\.done === true/);
  assert.match(app, /分片读取异常：返回空片但未完成/);
  assert.match(app, /new Blob\(parts/);
  assert.match(app, /\/api\/files\/read\?root=/);
  assert.match(app, /total > UPLOAD_MAX_BYTES/);

  const ui = fs.readFileSync(path.join(ROOT, 'public', 'ui-logic.js'), 'utf8');
  assert.match(ui, /export const DOWNLOAD_CHUNK_BYTES = 2 \* 1024 \* 1024;/);

  const filesSrc = fs.readFileSync(path.join(ROOT, 'src', 'files.js'), 'utf8');
  assert.match(filesSrc, /function readSlice\(rootId, relPath = '', \{ offset = 0, limit = MAX_READ_SLICE_BYTES \} = \{\}\)/);
  assert.match(filesSrc, /files\.readSlice root=/);
  assert.match(filesSrc, /readSlice, write, upload: write/);

  const httpSrc = fs.readFileSync(path.join(ROOT, 'src', 'http.js'), 'utf8');
  assert.match(httpSrc, /pathname === '\/api\/files\/read-slice'/);
  assert.match(httpSrc, /files\.readSlice\(root, relPath, \{ offset, limit \}\)/);
  assert.match(httpSrc, /files\.readSlice 拒绝 root=/);

  const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(idx, /files\.cleanupUploads\(\)/);
});

// ── 0.13.4 Phase H3 / 0.13.5 Phase H4：弱网中断——自适应小片 + status 续传 + 自动重试 ──

test('0.13.5 Phase H4 常量：起始 64KB / 最小 16KB / 最大 256KB / 直传阈值 256KB（服务端上限 UPLOAD_CHUNK_SIZE 仍 2MB）', () => {
  assert.equal(UPLOAD_CLIENT_CHUNK_BYTES, 64 * 1024);
  assert.equal(UPLOAD_CLIENT_CHUNK_MIN, 16 * 1024);
  assert.equal(UPLOAD_CLIENT_CHUNK_MAX, 256 * 1024);
  assert.equal(UPLOAD_DIRECT_MAX_BYTES, 256 * 1024);
  assert.equal(UPLOAD_CHUNK_SIZE, 2 * 1024 * 1024);
  assert.equal(UPLOAD_MAX_BYTES, 4 * 1024 * 1024);
  assert.ok(UPLOAD_CLIENT_CHUNK_MAX < UPLOAD_CHUNK_SIZE, '客户端片上限必须小于服务端单请求上限');
  assert.notEqual(UPLOAD_CLIENT_CHUNK_BYTES, 512 * 1024, '旧 512KB 起始片常量必须改掉');
});

test('0.13.5 Phase H4 adaptiveChunkBytes：失败减半到 16KB 停、连续成功 3 片才放大到 256KB、夹边界、非法 current、纯函数', () => {
  // 成功但连续 < 3：不变
  assert.equal(adaptiveChunkBytes(64 * 1024, { ok: true, consecutiveOk: 1 }), 64 * 1024);
  assert.equal(adaptiveChunkBytes(64 * 1024, { ok: true, consecutiveOk: 2 }), 64 * 1024);
  assert.equal(adaptiveChunkBytes(64 * 1024, {}), 64 * 1024);
  // 连续成功 >= 3：翻倍
  assert.equal(adaptiveChunkBytes(64 * 1024, { ok: true, consecutiveOk: 3 }), 128 * 1024);
  assert.equal(adaptiveChunkBytes(128 * 1024, { ok: true, consecutiveOk: 4 }), 256 * 1024);
  // 翻倍不超过 256KB
  assert.equal(adaptiveChunkBytes(256 * 1024, { ok: true, consecutiveOk: 5 }), 256 * 1024);
  assert.equal(adaptiveChunkBytes(200 * 1024, { ok: true, consecutiveOk: 3 }), 256 * 1024);
  // 失败减半
  assert.equal(adaptiveChunkBytes(64 * 1024, { ok: false }), 32 * 1024);
  assert.equal(adaptiveChunkBytes(32 * 1024, { ok: false }), 16 * 1024);
  assert.equal(adaptiveChunkBytes(256 * 1024, { ok: false }), 128 * 1024);
  // 减半到 16KB 停（下限）
  assert.equal(adaptiveChunkBytes(16 * 1024, { ok: false }), 16 * 1024);
  assert.equal(adaptiveChunkBytes(20 * 1024, { ok: false }), 16 * 1024);
  // 夹边界
  assert.equal(adaptiveChunkBytes(1024, { ok: true, consecutiveOk: 0 }), 16 * 1024);
  assert.equal(adaptiveChunkBytes(1024, { ok: false }), 16 * 1024);
  assert.equal(adaptiveChunkBytes(1024 * 1024, { ok: true, consecutiveOk: 0 }), 256 * 1024);
  assert.equal(adaptiveChunkBytes(1024 * 1024, { ok: false }), 128 * 1024);
  // 非法 current 用起始 64KB
  for (const bad of [undefined, null, NaN, Infinity, -1, 0, 'abc', {}]) {
    assert.equal(adaptiveChunkBytes(bad, { ok: true, consecutiveOk: 0 }), 64 * 1024, `非法 current ${String(bad)} 应用 64KB`);
    assert.equal(adaptiveChunkBytes(bad, { ok: false }), 32 * 1024);
  }
  // 纯函数：不修改入参对象
  const opts = { ok: true, consecutiveOk: 3 };
  adaptiveChunkBytes(64 * 1024, opts);
  assert.deepEqual(opts, { ok: true, consecutiveOk: 3 });
});

test('0.13.4 Phase H3 decideUploadChunkRetry：服务端已收到→received；404→session_lost；可重试→retry（800*attempt）；不可重试/次数用尽→fail', () => {
  // status 显示 nextIndex > index：服务端已写入（响应丢了），直接成功返回，不重发
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 3, errorRetryable: true }), { action: 'received' });
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 4, errorStatus: 500 }), { action: 'received' });
  // status 仍是 index（未前进）+ 可重试 → retry，等待 800 * attempt
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 2, errorRetryable: true }), { action: 'retry', attempt: 1, delayMs: 800 });
  assert.deepEqual(decideUploadChunkRetry({ attempt: 2, maxAttempts: 4, index: 2, statusNextIndex: 2, errorStatus: 500 }), { action: 'retry', attempt: 2, delayMs: 1600 });
  assert.deepEqual(decideUploadChunkRetry({ attempt: 3, maxAttempts: 4, index: 2, statusNextIndex: 2, errorStatus: 409 }), { action: 'retry', attempt: 3, delayMs: 2400 });
  // status 缺失（status 请求本身也失败）仍按原错误可重试判断
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 0, statusNextIndex: null, errorRetryable: true }), { action: 'retry', attempt: 1, delayMs: 800 });
  // 次数用尽（4 次都失败）→ fail
  assert.deepEqual(decideUploadChunkRetry({ attempt: 4, maxAttempts: 4, index: 2, statusNextIndex: 2, errorRetryable: true }), { action: 'fail', reason: 'error' });
  // status 404（会话没了）→ 立即失败，不再重试
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: null, statusLost: true, errorRetryable: true }), { action: 'fail', reason: 'session_lost' });
  // 不可重试错误（400/413/401）→ fail
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 2, errorStatus: 400 }), { action: 'fail', reason: 'error' });
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 2, errorStatus: 413 }), { action: 'fail', reason: 'error' });
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 2, errorStatus: 401 }), { action: 'fail', reason: 'error' });
  // status 显示服务端落后/未取到但错误是 409 → 仍属可重试
  assert.deepEqual(decideUploadChunkRetry({ attempt: 1, maxAttempts: 4, index: 2, statusNextIndex: 2, errorStatus: 409 }), { action: 'retry', attempt: 1, delayMs: 800 });
});

test('0.13.4 Phase H3 源码接线（0.13.5 更新）：status 路由、timeout、nextIndex 校准、直传 retryable 重试、sleep；服务端 status + 10 分钟残留清理', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  // status 核对
  assert.match(app, /\/api\/files\/upload\/status/);
  assert.match(app, /timeoutMs: 60000/);
  assert.match(app, /timeoutMs: 15000/);
  assert.match(app, /timeoutMs: 30000/);
  assert.match(app, /timeoutMs: 120000/);
  assert.match(app, /function sleep\(ms\)/);
  // nextIndex 校准（0.13.5 起核心循环在 ui-logic）
  assert.match(fs.readFileSync(path.join(ROOT, 'public', 'ui-logic.js'), 'utf8'), /分片序号异常/);
  // 进度保留在错误信息里
  assert.match(app, /已传 ' \+ formatMb/);
  // 失败仍 abort 清理
  assert.match(app, /\/api\/files\/upload\/abort/);
  // ≤256KB 直传 retryable 重试 1 次（等待 800ms）
  assert.match(app, /if \(!\(e && e\.retryable === true\)\) throw e;/);
  assert.match(app, /await sleep\(800\)/);
  assert.match(app, /overwrite: overwrite === true \}\);/);
  // 0.13.5 起 app 的慢网分片循环不再依赖 decideUploadChunkRetry（该纯函数仍由 ui-logic 导出并单测）
  assert.equal(app.includes('decideUploadChunkRetry'), false, 'app 新循环自行处理片大小变化，不应再调用旧固定片决策');

  const ui = fs.readFileSync(path.join(ROOT, 'public', 'ui-logic.js'), 'utf8');
  assert.match(ui, /export const UPLOAD_CLIENT_CHUNK_BYTES = 64 \* 1024;/);
  assert.match(ui, /export const UPLOAD_CLIENT_CHUNK_MIN = 16 \* 1024;/);
  assert.match(ui, /export const UPLOAD_CLIENT_CHUNK_MAX = 256 \* 1024;/);
  assert.match(ui, /export const UPLOAD_DIRECT_MAX_BYTES = 256 \* 1024;/);
  assert.match(ui, /export function adaptiveChunkBytes\(/);
  assert.match(ui, /export function decideUploadChunkRetry\(/);
  assert.match(ui, /export const UPLOAD_CHUNK_SIZE = 2 \* 1024 \* 1024;/);
  assert.equal(ui.includes('UPLOAD_CLIENT_CHUNK_BYTES = 512 * 1024'), false, '旧 512KB 起始片常量不应残留');

  const filesSrc = fs.readFileSync(path.join(ROOT, 'src', 'files.js'), 'utf8');
  assert.match(filesSrc, /function uploadStatus\(\{ uploadId, deviceId = '' \} = \{\}\)/);
  assert.match(filesSrc, /startUpload, appendUploadChunk, uploadStatus, finishUpload, abortUpload, cleanupUploads,/);
  assert.match(filesSrc, /UPLOAD_STALE_PART_MS = 10 \* 60 \* 1000/);
  assert.match(filesSrc, /files\.upload\.status 异常/);

  const httpSrc = fs.readFileSync(path.join(ROOT, 'src', 'http.js'), 'utf8');
  assert.match(httpSrc, /pathname === '\/api\/files\/upload\/status'/);
  assert.match(httpSrc, /files\.uploadStatus\(\{ uploadId, deviceId: device\.id \}\)/);
  assert.match(httpSrc, /files\.upload\.status uploadId=/);
  assert.match(httpSrc, /缺少或错误参数：uploadId 必须为非空字符串/);
});

test('0.13.5 H4 源码接线：核心循环已抽到 ui-logic runAdaptiveChunkedUpload，app 薄封装保留进度文案/abort/>256KB 全分片', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'ui-logic.js'), 'utf8');
  // 导入与自适应分片
  assert.match(app, /adaptiveChunkBytes/);
  assert.match(app, /runAdaptiveChunkedUpload/);
  assert.match(app, /UPLOAD_CLIENT_CHUNK_MIN/);
  assert.match(app, /UPLOAD_CLIENT_CHUNK_MAX/);
  assert.match(app, /UPLOAD_DIRECT_MAX_BYTES/);
  assert.match(app, /UPLOAD_CLIENT_CHUNK_BYTES/);
  // app 只注入依赖：slice/send/status/onProgress/sleep
  assert.match(app, /sliceBase64: \(off, len\) => readBlobBase64\(f\.slice\(off, off \+ len\)\)/);
  assert.match(app, /sendChunk: \(index, dataBase64\) => uploadChunkOnce\(uploadId, index, dataBase64\)/);
  assert.match(app, /fetchStatus: \(\) => fetchUploadStatus\(uploadId\)/);
  assert.match(app, /onProgress: \(p\) => \{/);
  assert.match(app, /sleep,/);
  // 核心循环在 ui-logic（真执行行为测试见 tests/upload-chunked.test.mjs）
  assert.match(ui, /export async function runAdaptiveChunkedUpload\(/);
  assert.match(ui, /while \(offset < totalSize\)/);
  assert.match(ui, /let offset = 0;/);
  assert.match(ui, /let index = 0;/);
  assert.match(ui, /let chunkBytes = /);
  assert.match(ui, /let consecutiveOk = 0;/);
  assert.match(ui, /consecutiveOk \+= 1;/);
  assert.match(ui, /nextChunkBytes\(\{ ok: false, consecutiveOk: 0 \}\)/);
  assert.match(ui, /nextChunkBytes\(\{ ok: true, consecutiveOk \}\)/);
  // 分片发送与重切片
  assert.match(app, /function uploadChunkOnce\(uploadId, index, dataBase64\)/);
  assert.match(app, /\/api\/files\/upload\/status/);
  assert.match(app, /function fetchUploadStatus\(uploadId\)/);
  // 重试预算 6 次 + 退避 sleep
  assert.match(ui, /attempt <= attemptsMax/);
  assert.match(ui, /await sleepFn\(500 \* attempt\)/);
  assert.match(ui, /maxAttempts = 6/);
  // 进度文案 + 慢网重试文案 + 错误里的慢网提示
  assert.match(app, /上传中…（已传 ' \+ formatMb.*分片 ' \+ Math\.round/);
  assert.match(app, /上传中…网络较慢，改用 ' \+ Math\.round\(Number\(p\.chunkBytes\) \/ 1024\) \+ 'KB 分片重试（第 ' \+ p\.attempt \+ ' 次，已传 '/);
  assert.match(app, /网络较慢，可换 Wi‑Fi\/Tailscale 直连后重试/);
  // 错误保留进度与片大小
  assert.match(app, /progressText\(\) \+ '；分片 ' \+ Math\.round\(lastChunkBytes \/ 1024\) \+ 'KB'/);
  // >256KB 走分片，≤256KB 直传
  assert.match(app, /if \(f\.size <= UPLOAD_DIRECT_MAX_BYTES\)/);
  assert.match(app, /if \(f\.size > UPLOAD_DIRECT_MAX_BYTES\)/);
  assert.match(app, /uploadChunkedWithConflict\(f, rootId, dirPath\)/);
  // 旧固定片循环已移除
  assert.equal(app.includes('Math.ceil(f.size / clientChunk)'), false, '固定片数循环应改为按字节偏移 while 循环');
  assert.equal(app.includes('const clientChunk ='), false, '不再依赖固定 clientChunk');
  assert.equal(app.includes('uploadChunkResilient'), false, '旧 uploadChunkResilient 已由偏移循环替代');
});
