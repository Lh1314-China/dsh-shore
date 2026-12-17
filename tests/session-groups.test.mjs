// 0.13.2 Phase G：会话列表默认分区/顺序同 DSH + 新会话归属工作区
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSessionsApi, isBlankSession, isSubagentSession, orderSessionIds, groupSessionView,
  normalizeWorkspacePath, matchWorkspaceByCwd,
} from '../src/sessions.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';
import { deriveE2eeKey, decryptEnvelope, e2eeActivationProof } from '../src/e2ee.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const log = { info() {}, debug() {}, error() {}, warn() {} };

function makeRegistry({ workspaces = [], pinned = [], archived = [] } = {}) {
  return {
    _workspaces: workspaces,
    _pinned: pinned,
    _archived: archived,
    list() { return this._workspaces; },
    get pinnedSessionIds() { return this._pinned; },
    get archivedSessionIds() { return this._archived; },
  };
}

function makeApi({ items = [], registry = undefined, cfg = {}, useGet = true } = {}) {
  const calls = { create: [], list: 0 };
  const ctx = {
    sessionController: {
      async list() { calls.list += 1; return { items }; },
      async create(req) { calls.create.push(req); return { sessionId: 'new-1' }; },
    },
    sessionQuery: {
      async listSessions() { return items; },
      async readSession() { return { events: [], session: {} }; },
    },
    get(name) {
      if (!useGet) return undefined;
      if (name === 'workspaceRegistry') return registry;
      return undefined;
    },
  };
  if (!useGet) ctx.workspaceRegistry = registry;
  const api = createSessionsApi({
    ctx, cfg, mobileSent: new Set(), rememberMobileSent() {}, log,
  });
  return { api, calls };
}

const baseItems = () => [
  { sessionId: 'a1', updatedAt: 100, title: 'A1' },
  { sessionId: 'a2', updatedAt: 300, title: 'A2' },
  { sessionId: 'a3', updatedAt: 200, title: 'A3' },
  { sessionId: 'b1', updatedAt: 500, title: 'B1' },
  { sessionId: 'u1', updatedAt: 400, title: 'U1' },
  { sessionId: 'u2', updatedAt: 400, title: 'U2' },
  { sessionId: 'blank1', blank: true, updatedAt: 999 },
  { sessionId: 'blank2', projectionValues: { sessionListMetadata: { blank: true } }, updatedAt: 999 },
  { sessionId: 'blank3', projections: { values: { sessionListMetadata: { blank: true } } }, updatedAt: 999 },
  { sessionId: 'blankfalse', blank: false, updatedAt: 50 },
  { sessionId: 'arch1', updatedAt: 999 },
  { sessionId: 'sub1', header: { origin: 'subagent' }, updatedAt: 999 },
  { sessionId: 'sub2', delegationDepth: 2, updatedAt: 999 },
];

const baseRegistry = () => makeRegistry({
  workspaces: [
    { id: 'w1', title: '工作区一', path: 'C:\\work\\one', sessionIds: ['a1', 'a2', 'a3', 'blank1', 'blank2', 'blank3', 'arch1', 'missing'] },
    { id: 'w2', title: '', path: 'C:/work/two', sessionIds: ['b1'] },
    { id: 'w3', title: '', path: '', sessionIds: [] },
  ],
  pinned: ['a3', 'u2'],
  archived: ['arch1'],
});

test('isBlankSession：raw.blank 显式 false 优先；raw.blank / 新旧 projection 的 blank 都识别', () => {
  assert.equal(isBlankSession({ blank: true }), true);
  assert.equal(isBlankSession({ blank: false }), false);
  assert.equal(isBlankSession({ blank: false, projectionValues: { sessionListMetadata: { blank: true } } }), false);
  assert.equal(isBlankSession({ projectionValues: { sessionListMetadata: { blank: true } } }), true);
  assert.equal(isBlankSession({ projectionValues: { sessionListMetadata: { blank: false } }, projections: { values: { sessionListMetadata: { blank: true } } } }), false);
  assert.equal(isBlankSession({ projections: { values: { sessionListMetadata: { blank: true } } } }), true);
  assert.equal(isBlankSession({}), false);
  assert.equal(isBlankSession(null), false);
});

test('orderSessionIds：pinned 前、updatedAt desc、同时间 id asc；缺失 updatedAt 按 0 不炸', () => {
  const list = [
    { id: 'b' },
    { id: 'a', updatedAt: null },
    { id: 'c', updatedAt: 10, pinned: true },
    { id: 'd', updatedAt: 10 },
    { id: 'aa', updatedAt: 10 },
  ];
  assert.deepEqual(orderSessionIds(list), ['c', 'aa', 'd', 'a', 'b']);
  assert.deepEqual(list.map((x) => x.id), ['b', 'a', 'c', 'd', 'aa'], '不修改入参');
  assert.deepEqual(orderSessionIds(null), []);
});

test('groupSessionView：分区顺序同 registry；组内置顶前+updatedAt desc+id asc；空分区保留；未分组最后', () => {
  const reg = baseRegistry();
  const snapshot = JSON.parse(JSON.stringify({
    ws: reg._workspaces, pinned: reg._pinned, archived: reg._archived,
  }));
  const view = groupSessionView({
    items: baseItems().filter((raw) => !isSubagentSession(raw)).map((raw) => ({
      id: raw.sessionId,
      title: raw.title || '',
      updatedAt: raw.updatedAt ?? null,
      blank: isBlankSession(raw),
      lastPromptAt: raw.projectionValues?.sessionListMetadata?.lastPromptAt ?? null,
    })),
    workspaces: reg.list(),
    pinnedSessionIds: reg.pinnedSessionIds,
    archivedSessionIds: reg.archivedSessionIds,
  });
  assert.deepEqual(reg._workspaces, snapshot.ws);
  assert.deepEqual(reg._pinned, snapshot.pinned);
  assert.deepEqual(reg._archived, snapshot.archived);
  assert.deepEqual(view.groups.map((g) => g.id), ['w1', 'w2', 'w3', '']);
  assert.equal(view.groups[0].title, '工作区一');
  assert.equal(view.groups[1].title, 'two', '空标题回退 basename(path)');
  assert.equal(view.groups[2].title, '未命名工作区');
  assert.deepEqual(view.groups[0].sessionIds, ['a3', 'a2', 'a1'], 'w1：DSH pinned a3 前，其后 updatedAt desc');
  assert.deepEqual(view.groups[1].sessionIds, ['b1']);
  assert.deepEqual(view.groups[2].sessionIds, [], '空 Workspace 保留');
  assert.deepEqual(view.groups[3].sessionIds, ['u2', 'u1', 'blankfalse'], '未分组：pinned 前、同时间 id asc、blank=false 正常显示');
  assert.deepEqual(view.sessions.map((s) => s.id), ['a3', 'a2', 'a1', 'b1', 'u2', 'u1', 'blankfalse']);
  const a3 = view.sessions.find((s) => s.id === 'a3');
  assert.equal(a3.workspaceId, 'w1');
  assert.equal(a3.workspaceTitle, '工作区一');
  assert.equal(a3.pinned, true);
  assert.equal(a3.blank, false);
  const u1 = view.sessions.find((s) => s.id === 'u1');
  assert.equal(u1.workspaceId, '');
  assert.equal(u1.workspaceTitle, '');
  assert.equal(u1.pinned, false);
  // 隐藏：blank / archived / subagent / delegationDepth > 0
  for (const hidden of ['blank1', 'blank2', 'blank3', 'arch1', 'sub1', 'sub2', 'missing']) {
    assert.equal(view.sessions.some((s) => s.id === hidden), false, `${hidden} 不应出现`);
  }
  assert.deepEqual(view.pinnedSessionIds, ['a3', 'u2']);
  assert.deepEqual(view.archivedSessionIds, ['arch1']);
  assert.deepEqual(view.pinnedSessionIds, snapshot.pinned, '返回副本');
  assert.notEqual(view.pinnedSessionIds, reg.pinnedSessionIds);
});

test('groupSessionView：跨组重复 id 只归第一个 Workspace；id 不在任何组进未分组；缺 groups 降级单未分组', () => {
  const view = groupSessionView({
    items: [
      { id: 'dup', updatedAt: 10, blank: false },
      { id: 'dup', updatedAt: 99, blank: false },
      { id: 'only', updatedAt: 5, blank: false },
    ],
    workspaces: [
      { id: 'w1', title: 'W1', path: '/w1', sessionIds: ['dup', 'dup', 'ghost'] },
      { id: 'w2', title: 'W2', path: '/w2', sessionIds: ['dup'] },
    ],
    pinnedSessionIds: [],
    archivedSessionIds: [],
  });
  assert.deepEqual(view.groups.map((g) => g.id), ['w1', 'w2', '']);
  assert.deepEqual(view.groups[0].sessionIds, ['dup']);
  assert.deepEqual(view.groups[1].sessionIds, []);
  assert.deepEqual(view.groups[2].sessionIds, ['only']);
  assert.equal(view.sessions.length, 2, '重复 id 只算第一个');

  const degraded = groupSessionView({
    items: [
      { id: 'x', updatedAt: 10, blank: false },
      { id: 'y', updatedAt: 20, blank: false },
    ],
    workspaces: null,
  });
  assert.deepEqual(degraded.groups, [{ id: '', title: '', path: '', sessionIds: ['y', 'x'] }]);
  assert.deepEqual(degraded.sessions.map((s) => s.id), ['y', 'x']);
});

test('listSessionView：registry 顺序/默认顺序/未分组/隐藏与字段完整', async () => {
  const { api } = makeApi({ items: baseItems(), registry: baseRegistry() });
  const view = await api.listSessionView();
  assert.deepEqual(view.groups.map((g) => g.id), ['w1', 'w2', 'w3', '']);
  assert.deepEqual(view.sessions.map((s) => s.id), ['a3', 'a2', 'a1', 'b1', 'u2', 'u1', 'blankfalse']);
  const a1 = view.sessions.find((s) => s.id === 'a1');
  assert.equal(a1.title, 'A1');
  assert.equal(a1.workspaceId, 'w1');
  assert.equal(a1.workspaceTitle, '工作区一');
  assert.equal(a1.pinned, false);
  assert.equal(a1.blank, false);
  assert.equal('lastPromptAt' in a1, true);
  assert.equal(a1.lastPromptAt, null);
  // 旧接口 listSessions 保持返回 sessions 数组且顺序一致
  const legacy = await api.listSessions();
  assert.ok(Array.isArray(legacy));
  assert.deepEqual(legacy.map((s) => s.id), view.sessions.map((s) => s.id));
});

test('listSessionView：lastPromptAt 从 projectionValues / 旧 projections / raw.lastPromptAt 取，非数字为 null', async () => {
  const items = [
    { sessionId: 'p1', updatedAt: 1, projectionValues: { sessionListMetadata: { lastPromptAt: 123 } } },
    { sessionId: 'p2', updatedAt: 2, projections: { values: { sessionListMetadata: { lastPromptAt: 456 } } } },
    { sessionId: 'p3', updatedAt: 3, lastPromptAt: 789 },
    { sessionId: 'p4', updatedAt: 4, lastPromptAt: 'bad' },
  ];
  const { api } = makeApi({ items, registry: baseRegistry() });
  const view = await api.listSessionView();
  const byId = new Map(view.sessions.map((s) => [s.id, s]));
  assert.equal(byId.get('p1').lastPromptAt, 123);
  assert.equal(byId.get('p2').lastPromptAt, 456);
  assert.equal(byId.get('p3').lastPromptAt, 789);
  assert.equal(byId.get('p4').lastPromptAt, null);
});

test('workspaceRegistry 缺失/抛错/字段非法 → 降级单未分组分组，不 500，不修改 registry 数据', async () => {
  const checkDegraded = (view) => {
    assert.deepEqual(view.groups, [{ id: '', title: '', path: '', sessionIds: ['a2', 'a1'] }]);
    assert.deepEqual(view.sessions.map((s) => s.id), ['a2', 'a1']);
    assert.equal(view.sessions[0].workspaceId, '');
    assert.equal(view.sessions[0].workspaceTitle, '');
    assert.deepEqual(view.pinnedSessionIds, []);
    assert.deepEqual(view.archivedSessionIds, []);
  };
  const items = [{ sessionId: 'a1', updatedAt: 100 }, { sessionId: 'a2', updatedAt: 200 }];

  // 缺失
  checkDegraded(await makeApi({ items, registry: undefined }).api.listSessionView());
  // list() 抛错
  const boom = { list() { throw new Error('registry down'); }, pinnedSessionIds: ['x'], archivedSessionIds: ['y'] };
  checkDegraded(await makeApi({ items, registry: boom }).api.listSessionView());
  // sessionIds 非数组
  const badIds = makeRegistry({ workspaces: [{ id: 'w1', title: 'W', path: '/w', sessionIds: 'nope' }], pinned: ['a1'] });
  checkDegraded(await makeApi({ items, registry: badIds }).api.listSessionView());
  // list() 返回非数组
  const badList = { list() { return { nope: true }; }, pinnedSessionIds: [], archivedSessionIds: [] };
  checkDegraded(await makeApi({ items, registry: badList }).api.listSessionView());
  // 属性 getter 抛错
  const throwProps = {
    list() { return [{ id: 'w1', title: 'W', path: '/w', sessionIds: ['a1'] }]; },
    get pinnedSessionIds() { throw new Error('pinned boom'); },
    archivedSessionIds: [],
  };
  checkDegraded(await makeApi({ items, registry: throwProps }).api.listSessionView());
  // 通过 ctx.workspaceRegistry（无 ctx.get）也能读到
  const viaProp = await makeApi({ items: baseItems(), registry: baseRegistry(), useGet: false }).api.listSessionView();
  assert.deepEqual(viaProp.groups.map((g) => g.id), ['w1', 'w2', 'w3', '']);
});

test('normalizeWorkspacePath / matchWorkspaceByCwd：反斜杠、尾部斜杠、Windows 大小写不敏感', () => {
  assert.equal(normalizeWorkspacePath('C:\\Users\\Me\\Work\\'), 'c:/users/me/work');
  assert.equal(normalizeWorkspacePath('c:/users/me/work'), 'c:/users/me/work');
  const workspaces = [
    { id: 'w1', path: 'C:\\Users\\Me\\Work' },
    { id: 'w2', path: 'D:/Other' },
  ];
  assert.equal(matchWorkspaceByCwd(workspaces, 'c:/users/me/work/').id, 'w1');
  assert.equal(matchWorkspaceByCwd(workspaces, 'C:\\USERS\\me\\WORK\\').id, 'w1');
  assert.equal(matchWorkspaceByCwd(workspaces, 'd:\\other').id, 'w2');
  assert.equal(matchWorkspaceByCwd(workspaces, 'E:/nowhere'), null);
  assert.equal(matchWorkspaceByCwd(workspaces, ''), null);
});

test('createSession：cwd 匹配 workspace → 只传 workspaceId；不匹配/无 registry → 传 cwd', async () => {
  const reg = makeRegistry({
    workspaces: [
      { id: 'w1', title: 'W1', path: 'C:\\Users\\Me\\Work', sessionIds: [] },
    ],
  });
  const matched = makeApi({ items: [], registry: reg, cfg: { newSessionCwd: 'c:/users/me/work/' } });
  await matched.api.createSession();
  assert.deepEqual(matched.calls.create[0], { workspaceId: 'w1' });
  assert.equal('cwd' in matched.calls.create[0], false, 'workspaceId 与 cwd 不能并存');

  const unmatched = makeApi({ items: [], registry: reg, cfg: { newSessionCwd: 'D:/elsewhere' } });
  await unmatched.api.createSession();
  assert.deepEqual(unmatched.calls.create[0], { cwd: 'D:/elsewhere' });

  const noReg = makeApi({ items: [], registry: undefined, cfg: { newSessionCwd: 'C:\\Users\\Me\\Work' } });
  await noReg.api.createSession();
  assert.deepEqual(noReg.calls.create[0], { cwd: 'C:\\Users\\Me\\Work' });

  const noCwd = makeApi({ items: [], registry: reg, cfg: {} });
  await noCwd.api.createSession();
  assert.deepEqual(noCwd.calls.create[0], {});
});

test('HTTP GET /api/sessions：approve/readonly 可读四字段；E2EE 加密解密后形状一致', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-session-groups-'));
  const { api } = makeApi({ items: baseItems(), registry: baseRegistry() });
  const expected = await api.listSessionView();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions: api, recent: [], log });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const pair = (perm) => {
      const { code } = auth.makeCode(perm);
      const paired = auth.pair({ code, name: 'Phone' });
      return { cookie: `shore_sess=${paired.token}`, device: paired.device };
    };
    const approveCookie = pair('approve').cookie;
    const readonlyCookie = pair('readonly').cookie;

    const res = await fetch(`${base}/api/sessions`, { headers: { cookie: approveCookie } });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.sessions));
    assert.ok(Array.isArray(json.groups));
    assert.ok(Array.isArray(json.pinnedSessionIds));
    assert.ok(Array.isArray(json.archivedSessionIds));
    assert.equal(json.sessions[0].id, 'a3');
    assert.deepEqual(json.sessions.map((s) => s.id), expected.sessions.map((s) => s.id));
    assert.deepEqual(json.groups, expected.groups);
    assert.deepEqual(json.pinnedSessionIds, expected.pinnedSessionIds);
    assert.deepEqual(json.archivedSessionIds, expected.archivedSessionIds);

    const ro = await fetch(`${base}/api/sessions`, { headers: { cookie: readonlyCookie } });
    assert.equal(ro.status, 200);
    assert.equal((await ro.json()).ok, true);

    // E2EE：设备激活后带 x-shore-e2e:1 拉列表，解密后与原形状一致
    const e2eDev = pair('approve');
    const e2eCookie = e2eDev.cookie;
    const prov = auth.e2eeProvision(e2eDev.device.id);
    assert.ok(auth.e2eeActivate(e2eDev.device.id, e2eeActivationProof(prov.key)));
    const keyBuf = deriveE2eeKey(prov.key);
    const encRes = await fetch(`${base}/api/sessions`, {
      headers: { cookie: e2eCookie, 'x-shore-e2e': '1' },
    });
    assert.equal(encRes.status, 200);
    assert.equal(encRes.headers.get('x-shore-e2e'), '1');
    const outer = await encRes.json();
    assert.equal(typeof outer.e2e, 'string');
    const inner = JSON.parse(decryptEnvelope(outer.e2e, keyBuf, 'GET /api/sessions'));
    assert.equal(inner.ok, true);
    assert.deepEqual(inner, json, 'E2EE 解密后形状与明文响应一致');
  } finally {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
