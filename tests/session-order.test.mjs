// 0.13.2 Phase G：手机端会话分区 / 本地置顶 / 本地排序纯函数 + 接线断言
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeSessionOrders, buildSessionSections, moveSessionInPartition,
  togglePin, toggleFavorite, sortWithFavorites,
} from '../public/ui-logic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

const S = (id, updatedAt, extra = {}) => ({ id, title: id.toUpperCase(), updatedAt, ...extra });

test('normalizeSessionOrders：只收非空字符串 id、去重保序、非数组丢弃、容错', () => {
  assert.deepEqual(normalizeSessionOrders(null), {});
  assert.deepEqual(normalizeSessionOrders([]), {});
  assert.deepEqual(normalizeSessionOrders('bad'), {});
  assert.deepEqual(normalizeSessionOrders({
    w1: ['b', 'a', 'b', '', 3, null, 'c'],
    w2: 'not-array',
    '': ['u2', 'u1'],
  }), { w1: ['b', 'a', 'c'], '': ['u2', 'u1'] });
  const input = { w1: ['a'] };
  normalizeSessionOrders(input);
  assert.deepEqual(input, { w1: ['a'] }, '不修改入参');
});

test('buildSessionSections：默认顺序同 DSH（分区顺序、置顶前、updatedAt desc、同时间 id asc）', () => {
  const sessions = [
    S('a1', 100, { workspaceId: 'w1', pinned: false }),
    S('a2', 300, { workspaceId: 'w1', pinned: false }),
    S('a3', 300, { workspaceId: 'w1', pinned: true }),
    S('a4', 300, { workspaceId: 'w1', pinned: false }),
    S('b1', 500, { workspaceId: 'w2', pinned: false }),
    S('u1', 400, { workspaceId: '', pinned: false }),
    S('u2', 400, { workspaceId: '', pinned: true }),
  ];
  const groups = [
    { id: 'w1', title: '工作区一', path: '/w1', sessionIds: ['a1', 'a2', 'a3', 'a4'] },
    { id: 'w2', title: '工作区二', path: '/w2', sessionIds: ['b1'] },
    { id: 'w3', title: '', path: '/x/empty', sessionIds: [] },
    { id: '', title: '', path: '', sessionIds: ['u1', 'u2'] },
  ];
  const sections = buildSessionSections(sessions, groups, [], {});
  assert.deepEqual(sections.map((s) => s.key), ['w1', 'w2', 'w3', '']);
  assert.equal(sections[0].title, '工作区一');
  assert.equal(sections[2].title, 'empty', '空标题回退 basename(path)');
  assert.equal(sections[3].title, '未分组');
  assert.deepEqual(sections[0].sessions.map((s) => s.id), ['a3', 'a2', 'a4', 'a1'], 'DSH pinned 前，updatedAt desc，同时间 id asc');
  assert.deepEqual(sections[0].pinnedIds, ['a3']);
  assert.equal(sections[0].count, 4);
  assert.deepEqual(sections[1].sessions.map((s) => s.id), ['b1']);
  assert.deepEqual(sections[2].sessions, [], '空分区保留');
  assert.deepEqual(sections[3].sessions.map((s) => s.id), ['u2', 'u1']);
  assert.deepEqual(sections[3].pinnedIds, ['u2']);
});

test('buildSessionSections：DSH pinned 与手机本地置顶都进置顶分区；保存顺序生效、新 id 追加末尾', () => {
  const sessions = [
    S('dsh', 100, { workspaceId: 'w1', pinned: true }),
    S('local', 50, { workspaceId: 'w1', pinned: false }),
    S('n1', 300, { workspaceId: 'w1', pinned: false }),
    S('n2', 200, { workspaceId: 'w1', pinned: false }),
    S('newer', 999, { workspaceId: 'w1', pinned: false }),
    S('newpin', 1000, { workspaceId: 'w1', pinned: false }),
  ];
  const groups = [{ id: 'w1', title: 'W1', path: '/w1', sessionIds: sessions.map((s) => s.id) }];

  // 无本地顺序：置顶分区 [dsh, local] 按 updatedAt desc（dsh 100 > local 50），普通按 updatedAt desc
  let sections = buildSessionSections(sessions, groups, ['local'], {});
  assert.deepEqual(sections[0].pinnedIds, ['dsh', 'local']);
  assert.deepEqual(sections[0].sessions.map((s) => s.id), ['dsh', 'local', 'newpin', 'newer', 'n1', 'n2']);

  // 有本地保存顺序：置顶与普通各自按保存顺序，新 id 追加在各自分区末尾（按 updatedAt desc）
  // 保存顺序里有 normal 排在 pinned 前也不允许跨分区（置顶永远在前）
  const orders = { w1: ['local', 'dsh', 'n2', 'n1'] };
  sections = buildSessionSections(sessions, groups, ['local', 'newpin'], orders);
  assert.deepEqual(sections[0].pinnedIds, ['local', 'dsh', 'newpin']);
  assert.deepEqual(
    sections[0].sessions.map((s) => s.id),
    ['local', 'dsh', 'newpin', 'n2', 'n1', 'newer'],
    '置顶内保存顺序 + 新置顶追加到置顶末尾；普通内保存顺序 + 新 id 追加到普通末尾',
  );
});

test('buildSessionSections：无 groups/非法 groups 降级单未分组；空标题与孤儿会话容错', () => {
  const sessions = [
    S('a', 10, { workspaceId: '' }),
    S('b', 20, { workspaceId: '' }),
    S('dup', 1), S('dup', 99),
  ];
  const degraded = buildSessionSections(sessions, null, [], {});
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].key, '');
  assert.equal(degraded[0].title, '未分组');
  assert.deepEqual(degraded[0].sessions.map((s) => s.id), ['b', 'a', 'dup']);
  assert.equal(degraded[0].count, 3);

  const emptyGroups = buildSessionSections(sessions, [], [], { '': ['a'] });
  assert.equal(emptyGroups.length, 1);
  assert.equal(emptyGroups[0].key, '');
  // 本地保存顺序生效（旧 id 在前，新 id 追加）
  assert.deepEqual(emptyGroups[0].sessions.map((s) => s.id), ['a', 'b', 'dup']);

  // 有 workspace 分区但没有未分组分区，孤儿会话补到末尾未分组分区
  const orphan = buildSessionSections(
    [S('w1s', 1, { workspaceId: 'w1' }), S('u', 5, { workspaceId: '' })],
    [{ id: 'w1', title: 'W1', path: '/w1', sessionIds: ['w1s'] }],
    [], {},
  );
  assert.deepEqual(orphan.map((s) => s.key), ['w1', '']);
  assert.deepEqual(orphan[1].sessions.map((s) => s.id), ['u']);

  assert.deepEqual(buildSessionSections(null, null, null, null)[0].sessions, []);
});

test('moveSessionInPartition：同分区相邻交换、边界/跨分区/非法返回 null、不改入参、返回完整顺序', () => {
  const order = ['p1', 'p2', 'n1', 'n2'];
  const pins = new Set(['p1', 'p2']);
  assert.deepEqual(moveSessionInPartition(order, pins, 'p2', 'up'), ['p2', 'p1', 'n1', 'n2']);
  assert.deepEqual(moveSessionInPartition(order, pins, 'p1', 'down'), ['p2', 'p1', 'n1', 'n2']);
  assert.deepEqual(moveSessionInPartition(order, pins, 'n1', 'down'), ['p1', 'p2', 'n2', 'n1']);
  assert.deepEqual(moveSessionInPartition(order, pins, 'p1', 'up'), null, '置顶顶边界');
  assert.deepEqual(moveSessionInPartition(order, pins, 'n1', 'up'), null, '不能跨分区（普通不能越过置顶）');
  assert.deepEqual(moveSessionInPartition(order, pins, 'p2', 'down'), null, '置顶不能下到普通区');
  assert.deepEqual(moveSessionInPartition(order, pins, 'n2', 'down'), null, '底边界');
  assert.deepEqual(moveSessionInPartition(order, Array.from(pins), 'n2', 'up'), ['p1', 'p2', 'n2', 'n1'], '支持数组 pinnedSet');
  assert.deepEqual(moveSessionInPartition(order, pins, 'nope', 'up'), null);
  assert.deepEqual(moveSessionInPartition(order, pins, 'n1', 'sideways'), null);
  assert.deepEqual(moveSessionInPartition(null, pins, 'n1', 'up'), null);
  assert.deepEqual(order, ['p1', 'p2', 'n1', 'n2'], '不修改入参');
});

test('togglePin / toggleFavorite 兼容；sortWithFavorites 保留旧行为', () => {
  assert.deepEqual(togglePin([], 's1'), ['s1']);
  assert.deepEqual(togglePin(['s1'], 's1'), []);
  assert.deepEqual(toggleFavorite(undefined, 'x'), ['x']);
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(sortWithFavorites(list, ['c']).map((s) => s.id), ['c', 'a', 'b']);
});

test('源码接线：app.js 使用分区/本地排序/置顶/恢复默认；ui-logic 导出新函数', () => {
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  const logic = fs.readFileSync(path.join(PUBLIC, 'ui-logic.js'), 'utf8');
  assert.match(app, /buildSessionSections\(/);
  assert.match(app, /moveSessionInPartition\(/);
  assert.match(app, /normalizeSessionOrders\(/);
  assert.match(app, /shore_session_order_v1/);
  assert.match(app, /⇅ 排序/);
  assert.match(app, /恢复默认/);
  assert.match(app, /togglePin\(/);
  assert.match(app, /电脑置顶/);
  assert.match(app, /已恢复与 DSH 相同的默认排序/);
  assert.match(app, /暂无会话/);
  assert.match(app, /没有会话/);
  assert.match(app, /lastGroups\s*=\s*Array\.isArray\(r\.groups\)/);
  assert.match(app, /sortMode/);
  assert.match(logic, /export function normalizeSessionOrders\(/);
  assert.match(logic, /export function buildSessionSections\(/);
  assert.match(logic, /export function moveSessionInPartition\(/);
  assert.match(logic, /export function togglePin\(/);
  assert.match(logic, /export function toggleFavorite\(/);
  assert.match(logic, /export function sortWithFavorites\(/);
});
