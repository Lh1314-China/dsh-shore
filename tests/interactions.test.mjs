import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInteractions } from '../src/interactions.js';

const tick = () => new Promise((r) => setTimeout(r, 10));

function fakeCtx() {
  const handlers = {};
  const ctx = {
    on(name, fn) {
      handlers[name] = fn;
      return () => { if (handlers[name] === fn) delete handlers[name]; };
    },
    _approval(req, next) { return handlers['approval/request'](req, next); },
    _question(req, next) { return handlers['user-questions/request'](req, next); },
  };
  return { ctx, handlers };
}

test('approval: phone answers first, host loses', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  const dispose = it.install(ctx);
  const ac = new AbortController();
  const req = { agent: { id: 'session-1' }, toolName: 'pwsh', reason: '测试', signal: ac.signal };
  const p = ctx._approval(req, () => new Promise(() => {}));
  await tick();
  const pending = it.listPending();
  assert.equal(pending.approvals.length, 1);
  assert.equal(pending.approvals[0].sessionId, 'session-1');
  assert.equal(pending.approvals[0].toolName, 'pwsh');
  const id = pending.approvals[0].id;
  const r = it.decideApproval(id, 'allow');
  assert.equal(r.ok, true);
  assert.equal(r.outcome, 'allowed-once');
  assert.equal(await p, 'allowed-once');
  assert.equal(it.listPending().approvals.length, 0);
  assert.equal(it.decideApproval(id, 'deny').status, 404);
  dispose();
});

test('approval: host answers first, pending cleared', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const req = { agent: { id: 'session-2' }, toolName: 'tool', signal: new AbortController().signal };
  const outcome = await ctx._approval(req, async () => 'rejected');
  assert.equal(outcome, 'rejected');
  assert.equal(it.listPending().approvals.length, 0);
});

test('approval: turn abort → cancelled', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const ac = new AbortController();
  const req = { agent: { id: 'session-3' }, toolName: 'tool', signal: ac.signal };
  const p = ctx._approval(req, () => new Promise(() => {}));
  await tick();
  assert.equal(it.listPending().approvals.length, 1);
  ac.abort();
  assert.equal(await p, 'cancelled');
  assert.equal(it.listPending().approvals.length, 0);
});

test('approval: no approver passes through', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => false });
  it.install(ctx);
  const req = { agent: { id: 'session-4' }, signal: new AbortController().signal };
  const outcome = await ctx._approval(req, async () => 'allowed-once');
  assert.equal(outcome, 'allowed-once');
  assert.equal(it.listPending().approvals.length, 0);
});

test('approval: bad decision is rejected and pending survives', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const req = { agent: { id: 'session-5' }, toolName: 'tool', signal: new AbortController().signal };
  const p = ctx._approval(req, () => new Promise(() => {}));
  await tick();
  const id = it.listPending().approvals[0].id;
  assert.equal(it.decideApproval(id, 'maybe').status, 400);
  assert.equal(it.listPending().approvals.length, 1);
  it.decideApproval(id, 'deny');
  assert.equal(await p, 'rejected');
});

test('question: phone answers first; invalid answers rejected without consuming', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const ac = new AbortController();
  const req = {
    agent: { id: 'session-6' },
    questions: [
      { id: 'q1', header: '选择', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false },
      { id: 'q2', question: '补充说明', options: [] },
    ],
    signal: ac.signal,
  };
  const p = ctx._question(req, () => new Promise(() => {}));
  await tick();
  const pending = it.listPending();
  assert.equal(pending.questions.length, 1);
  const id = pending.questions[0].id;
  // 选了不存在的选项、且没有 custom → 400
  assert.equal(it.answerQuestion(id, [{ id: 'q1', selected: ['Z'] }, { id: 'q2', custom: 'x' }]).status, 400);
  assert.equal(it.listPending().questions.length, 1);
  // 缺题 → 400
  assert.equal(it.answerQuestion(id, [{ id: 'q1', selected: ['A'] }]).status, 400);
  // 合法作答
  const r = it.answerQuestion(id, [
    { id: 'q1', selected: ['B'] },
    { id: 'q2', selected: [], custom: '补充' },
  ]);
  assert.equal(r.ok, true);
  const value = await p;
  assert.deepEqual(value, { answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: [], custom: '补充' }] });
  assert.equal(it.listPending().questions.length, 0);
});

test('question: multiSelect keeps several labels; single-select trims to one', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const req = {
    agent: { id: 'session-7' },
    questions: [
      { id: 'q1', question: '多选', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
      { id: 'q2', question: '单选', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: false },
    ],
    signal: new AbortController().signal,
  };
  const p = ctx._question(req, () => new Promise(() => {}));
  await tick();
  const id = it.listPending().questions[0].id;
  const r = it.answerQuestion(id, [
    { id: 'q1', selected: ['A', 'B'] },
    { id: 'q2', selected: ['X', 'Y'] },
  ]);
  assert.equal(r.ok, true);
  const value = await p;
  assert.deepEqual(value.answers[0].selected, ['A', 'B']);
  assert.deepEqual(value.answers[1].selected, ['X']);
});

test('question: host answers first', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const req = {
    agent: { id: 'session-8' },
    questions: [{ id: 'q', question: '?', options: [{ label: 'A' }] }],
    signal: new AbortController().signal,
  };
  const value = await ctx._question(req, async () => ({ answers: [{ id: 'q', selected: ['A'] }] }));
  assert.deepEqual(value, { answers: [{ id: 'q', selected: ['A'] }] });
  assert.equal(it.listPending().questions.length, 0);
});

test('question: abort rejects with ASK_ABORTED', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  it.install(ctx);
  const ac = new AbortController();
  const req = {
    agent: { id: 'session-9' },
    questions: [{ id: 'q', question: '?', options: [{ label: 'A' }] }],
    signal: ac.signal,
  };
  const p = ctx._question(req, () => new Promise(() => {}));
  await tick();
  ac.abort();
  await assert.rejects(p, (err) => err.code === 'ASK_ABORTED');
  assert.equal(it.listPending().questions.length, 0);
});

test('onChange fires when pending appears / is resolved', async () => {
  const { ctx } = fakeCtx();
  let changes = 0;
  const it = createInteractions({ hasApprover: () => true, onChange: () => { changes += 1; } });
  it.install(ctx);
  const req = { agent: { id: 's' }, toolName: 't', signal: new AbortController().signal };
  const p = ctx._approval(req, () => new Promise(() => {}));
  await tick();
  const afterAdd = changes;
  assert.ok(afterAdd >= 1);
  it.decideApproval(it.listPending().approvals[0].id, 'allow');
  await p;
  assert.ok(changes > afterAdd);
});

test('dispose clears pending and releases waiters', async () => {
  const { ctx } = fakeCtx();
  const it = createInteractions({ hasApprover: () => true });
  const dispose = it.install(ctx);
  const reqA = { agent: { id: 's' }, toolName: 't', signal: new AbortController().signal };
  const reqQ = { agent: { id: 's' }, questions: [{ id: 'q', question: '?', options: [{ label: 'A' }] }], signal: new AbortController().signal };
  const pa = ctx._approval(reqA, () => new Promise(() => {}));
  const pq = ctx._question(reqQ, () => new Promise(() => {}));
  await tick();
  assert.equal(it.listPending().approvals.length, 1);
  assert.equal(it.listPending().questions.length, 1);
  dispose();
  assert.equal(await pa, 'cancelled');
  await assert.rejects(pq, (err) => err.code === 'ASK_ABORTED');
  assert.equal(it.listPending().approvals.length, 0);
  assert.equal(it.listPending().questions.length, 0);
});
