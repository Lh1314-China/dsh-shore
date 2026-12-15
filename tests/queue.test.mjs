import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionsApi } from '../src/sessions.js';

function makeApi(agent, onUpdate) {
  const ctx = {
    get(name) { if (name === 'agents') return { get: (id) => (id === 's1' ? agent : undefined) }; },
    sessionController: { async updateQueue(req) { if (onUpdate) onUpdate(req); return { queued: true }; } },
  };
  return createSessionsApi({ ctx, cfg: {}, mobileSent: new Set(), rememberMobileSent() {}, log: { debug() {} } });
}

test('readQueue lists nextStep and nextTurn messages; missing agent is available:false', () => {
  const api = makeApi({
    inbox: {
      nextStep: [{ id: 'm0', content: [{ type: 'text', text: '下一步' }] }],
      nextTurn: [{ id: 'm1', content: [{ type: 'text', text: '下一轮' }], createdAt: 123 }],
    },
  });
  const q = api.readQueue('s1');
  assert.equal(q.available, true);
  assert.deepEqual(q.items.map((i) => [i.id, i.lane, i.text]), [['m0', 'next-step', '下一步'], ['m1', 'next-turn', '下一轮']]);
  assert.equal(q.items[1].at, 123);
  const q2 = api.readQueue('nope');
  assert.equal(q2.available, false);
  assert.deepEqual(q2.items, []);
});

test('readQueue without inbox reports unavailable instead of pretending empty', () => {
  const api = makeApi({});
  assert.equal(api.readQueue('s1').available, false);
});

test('updateQueueItem validates action and forwards remove/steer', async () => {
  const calls = [];
  const api = makeApi({}, (req) => calls.push(req));
  assert.equal((await api.updateQueueItem('s1', 'm1', 'boom')).ok, false);
  assert.equal((await api.updateQueueItem('s1', '', 'remove')).ok, false);
  assert.equal((await api.updateQueueItem('s1', 'm1', 'remove')).ok, true);
  assert.equal((await api.updateQueueItem('s1', 'm2', 'steer')).ok, true);
  assert.deepEqual(calls, [
    { sessionId: 's1', itemId: 'm1', action: { kind: 'remove' } },
    { sessionId: 's1', itemId: 'm2', action: { kind: 'steer' } },
  ]);
});

test('updateQueueItem turns controller exceptions into ok:false', async () => {
  const ctx = {
    get() { return undefined; },
    sessionController: { async updateQueue() { throw new Error('session/queue-item-not-found'); } },
  };
  const api = createSessionsApi({ ctx, cfg: {}, mobileSent: new Set(), rememberMobileSent() {}, log: { debug() {} } });
  const r = await api.updateQueueItem('s1', 'm1', 'remove');
  assert.equal(r.ok, false);
  assert.match(r.error, /queue-item-not-found/);
});
