import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionsApi } from '../src/sessions.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createGate } from '../src/gate.js';
import { createHttpHandler } from '../src/http.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const log = { info() {}, debug() {}, error() {} };

function makeApi({ rename, search, list } = {}) {
  const calls = { rename: [], search: [], invalidated: [] };
  const ctx = {
    sessionController: {
      async rename(req) {
        calls.rename.push(req);
        if (rename) return rename(req);
        return { title: req.title, seq: 5 };
      },
      async search(req, signal) {
        calls.search.push({ req, hasSignal: Boolean(signal) });
        if (search) return search(req, signal);
        return {
          items: [
            { sessionId: 'session-1', snippet: '含有 ' + req.query + ' 的片段' },
            { sessionId: 'session-2', snippet: '另一条' },
            { sessionId: '', snippet: '坏数据应过滤' },
          ],
          hasMore: true,
        };
      },
      async list() {
        if (list) return list();
        // 0.11.1 P3-4：搜索过滤用「可见会话集合」，默认列表包含 search 返回的两个普通会话
        return {
          items: [
            { sessionId: 'session-1', header: { id: 'session-1' } },
            { sessionId: 'session-2', header: { id: 'session-2' } },
          ],
        };
      },
    },
    sessionQuery: { async readSession() { return { events: [], session: {} }; } },
    get() { return undefined; },
  };
  const api = createSessionsApi({
    ctx,
    cfg: {},
    mobileSent: new Set(),
    rememberMobileSent() {},
    log,
    onDetailFresh: (sid) => calls.invalidated.push(sid),
  });
  return { api, calls };
}

test('renameSession：正常 trim 并调用宿主 rename；返回 title', async () => {
  const { api, calls } = makeApi();
  const r = await api.renameSession('session-1', '  新标题  ');
  assert.deepEqual(r, { ok: true, title: '新标题' });
  assert.deepEqual(calls.rename[0], { sessionId: 'session-1', title: '新标题' });
  // 宿主返回不同 title 时以宿主为准
  const { api: api2 } = makeApi({ rename: async () => ({ title: '宿主标题', seq: 9 }) });
  assert.deepEqual(await api2.renameSession('s', 'x'), { ok: true, title: '宿主标题' });
});

test('renameSession：空/全空白/超过 80 字被拒绝（不调宿主）；宿主抛错返回 ok:false', async () => {
  const { api, calls } = makeApi();
  assert.equal((await api.renameSession('s', '')).ok, false);
  assert.equal((await api.renameSession('s', '   ')).ok, false);
  assert.equal((await api.renameSession('s', undefined)).ok, false);
  const long = await api.renameSession('s', 'x'.repeat(81));
  assert.equal(long.ok, false);
  assert.match(long.error, /80/);
  // 正好 80 字允许
  const exact = await api.renameSession('s', 'x'.repeat(80));
  assert.equal(exact.ok, true);
  assert.equal(calls.rename.length, 1);

  const { api: bad } = makeApi({ rename: async () => { throw new Error('host down'); } });
  const r = await bad.renameSession('s', 'ok');
  assert.equal(r.ok, false);
  assert.match(r.error, /host down/);
});

test('searchSessions：正常 trim 查询并返回 {ok,items,hasMore}；过滤空 sessionId', async () => {
  const { api, calls } = makeApi();
  const r = await api.searchSessions('  你好  ');
  assert.equal(r.ok, true);
  assert.equal(r.hasMore, true);
  assert.deepEqual(r.items, [
    { sessionId: 'session-1', snippet: '含有 你好 的片段' },
    { sessionId: 'session-2', snippet: '另一条' },
  ]);
  assert.deepEqual(calls.search[0].req, { query: '你好' });
  assert.equal(calls.search[0].hasSignal, true);
});

test('searchSessions：空/超过 100 字返回 ok:false（不调宿主）；宿主抛错返回 ok:false', async () => {
  const { api, calls } = makeApi();
  for (const q of ['', '   ', null, undefined]) {
    const r = await api.searchSessions(q);
    assert.equal(r.ok, false);
    assert.ok(r.error);
  }
  const long = await api.searchSessions('x'.repeat(101));
  assert.equal(long.ok, false);
  assert.match(long.error, /100/);
  assert.equal(calls.search.length, 0);
  // 正好 100 字允许
  const exact = await api.searchSessions('x'.repeat(100));
  assert.equal(exact.ok, true);

  const { api: bad } = makeApi({ search: async () => { throw new Error('search failed'); } });
  const r = await bad.searchSessions('abc');
  assert.equal(r.ok, false);
  assert.match(r.error, /search failed/);
});

test('P3-4 listSessions 过滤子会话（header.origin=subagent / header.delegationDepth>0），普通会话保留', async () => {
  const { api } = makeApi({
    list: async () => ({
      items: [
        { sessionId: 'normal-1', updatedAt: 300, header: { id: 'normal-1' } },
        { sessionId: 'sub-origin', updatedAt: 400, header: { id: 'sub-origin', origin: 'subagent' } },
        { sessionId: 'sub-depth', updatedAt: 500, header: { id: 'sub-depth', delegationDepth: 1 } },
        { sessionId: 'normal-2', updatedAt: 200, header: { id: 'normal-2' } },
      ],
    }),
  });
  const list = await api.listSessions();
  assert.deepEqual(list.map((s) => s.id), ['normal-1', 'normal-2'], '子会话不得列出，普通按 updatedAt 倒序');
});

test('P3-4 searchSessions 过滤子会话：按可见会话集合与结果自身标记过滤，只留普通会话；列表不可用时不炸', async () => {
  const { api } = makeApi({
    list: async () => ({
      items: [
        { sessionId: 'normal-1', header: { id: 'normal-1' } },
        { sessionId: 'sub-origin', header: { id: 'sub-origin', origin: 'subagent' } },
        { sessionId: 'sub-depth', header: { id: 'sub-depth', delegationDepth: 2 } },
      ],
    }),
    search: async () => ({
      items: [
        { sessionId: 'normal-1', snippet: 'ok' },
        { sessionId: 'sub-origin', snippet: 'secret' },
        { sessionId: 'sub-depth', snippet: 'secret2' },
        { sessionId: 'sub-own-header', snippet: 'x', header: { origin: 'subagent' } },
        { sessionId: '', snippet: '坏数据应过滤' },
      ],
      hasMore: false,
    }),
  });
  const r = await api.searchSessions('x');
  assert.equal(r.ok, true);
  assert.deepEqual(r.items, [{ sessionId: 'normal-1', snippet: 'ok' }]);

  // 宿主列表不可用（抛错）→ 退回只按结果自身字段过滤，不抛错
  const { api: apiDown } = makeApi({
    list: async () => { throw new Error('list down'); },
    search: async () => ({
      items: [
        { sessionId: 'n1', snippet: 'a' },
        { sessionId: 's1', snippet: 'b', header: { origin: 'subagent' } },
      ],
    }),
  });
  const r2 = await apiDown.searchSessions('x');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.items, [{ sessionId: 'n1', snippet: 'a' }]);
});

test('HTTP：/api/sessions/search 不被 /:id 吃掉；权限（readonly 200 / rename 403）与状态码', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-sessman-'));
  const calls = { rename: [], search: [], detail: [] };
  const ctx = {
    sessionController: {
      // 0.11.1 P3-4：搜索过滤按可见列表判断，列表需含普通会话 session-42
      async list() { return { items: [{ sessionId: 'session-42', header: { id: 'session-42' } }] }; },
      async rename(req) {
        calls.rename.push(req);
        if (req.title === '失败') throw new Error('rename boom');
        return { title: req.title, seq: 1 };
      },
      async search(req) {
        calls.search.push(req);
        if (req.query === '失败') throw new Error('search boom');
        return { items: [{ sessionId: 'session-42', snippet: '片段' + req.query }], hasMore: false };
      },
    },
    sessionQuery: {
      async readSession(id) {
        calls.detail.push(id);
        return { events: [], session: { id } };
      },
    },
    get() { return undefined; },
  };
  const sessions = createSessionsApi({ ctx, cfg: {}, mobileSent: new Set(), rememberMobileSent() {}, log });
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const gate = createGate({ lanIps: () => [], getTunnelHosts: () => [] });
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, recent: [], log });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const pair = async (perm) => {
      const { code } = auth.makeCode(perm);
      const res = await fetch(`${base}/auth`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, name: 'Phone' }).toString(),
      });
      assert.equal(res.status, 302);
      const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
      return (raw.find((c) => c.startsWith('shore_sess=')) || '').split(';')[0];
    };
    const readonly = await pair('readonly');
    const approve = await pair('approve');

    // 匿名 401
    assert.equal((await fetch(`${base}/api/sessions/search?q=x`)).status, 401);

    // readonly 可以搜索；必须是搜索路由（而不是 sessionDetail('search')）
    const s = await fetch(`${base}/api/sessions/search?q=你好`, { headers: { cookie: readonly } });
    assert.equal(s.status, 200);
    const sj = await s.json();
    assert.equal(sj.ok, true);
    assert.deepEqual(sj.items, [{ sessionId: 'session-42', snippet: '片段你好' }]);
    assert.equal(sj.hasMore, false);
    assert.equal(calls.search.length, 1);
    assert.equal(calls.detail.length, 0, 'search 不能被当作 sessionId 调 sessionDetail');

    // 空 q → 400；超长 → 400；宿主抛错 → 400
    assert.equal((await fetch(`${base}/api/sessions/search?q=`, { headers: { cookie: readonly } })).status, 400);
    assert.equal((await fetch(`${base}/api/sessions/search?q=${'x'.repeat(101)}`, { headers: { cookie: readonly } })).status, 400);
    const boom = await fetch(`${base}/api/sessions/search?q=失败`, { headers: { cookie: readonly } });
    assert.equal(boom.status, 400);
    assert.equal((await boom.json()).ok, false);

    // rename：readonly 403；approve 成功 200；空/超长/宿主抛错 400
    const rForbidden = await fetch(`${base}/api/sessions/session-1/rename`, {
      method: 'POST',
      headers: { cookie: readonly, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '新名' }),
    });
    assert.equal(rForbidden.status, 403);
    assert.equal(calls.rename.length, 0);

    const rOk = await fetch(`${base}/api/sessions/session-1/rename`, {
      method: 'POST',
      headers: { cookie: approve, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '  新名字  ' }),
    });
    assert.equal(rOk.status, 200);
    assert.deepEqual(await rOk.json(), { ok: true, title: '新名字' });
    assert.deepEqual(calls.rename[0], { sessionId: 'session-1', title: '新名字' });

    for (const title of ['', 'x'.repeat(81), '失败']) {
      const r = await fetch(`${base}/api/sessions/session-1/rename`, {
        method: 'POST',
        headers: { cookie: approve, 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      assert.equal(r.status, 400);
      const j = await r.json();
      assert.equal(j.ok, false);
      assert.ok(j.error);
    }

    // 普通详情路由仍正常（GET /api/sessions/session-1）
    const d = await fetch(`${base}/api/sessions/session-1`, { headers: { cookie: readonly } });
    assert.equal(d.status, 200);
    assert.equal(calls.detail.length, 1);
    assert.equal(calls.detail[0], 'session-1');
  } finally {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
