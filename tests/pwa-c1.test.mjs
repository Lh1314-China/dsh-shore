import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toggleFavorite, isUnread, sortWithFavorites, markSeen, installTipText, estimateImagePayload, IMAGE_MAX_BYTES, classifySseFrame, parseSseFrame } from '../public/ui-logic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

test('ui-logic：toggleFavorite 切换收藏（返回新数组，不改原数组）', () => {
  const a = [];
  const b = toggleFavorite(a, 's1');
  assert.deepEqual(a, []);
  assert.deepEqual(b, ['s1']);
  const c = toggleFavorite(b, 's2');
  assert.deepEqual(c, ['s1', 's2']);
  const d = toggleFavorite(c, 's1');
  assert.deepEqual(d, ['s2']);
  assert.deepEqual(toggleFavorite(undefined, 'x'), ['x']);
  assert.deepEqual(toggleFavorite(['x'], ''), ['x']);
});

test('ui-logic：isUnread 比较 updatedAt 与 last_seen；当前会话/无时间不算未读', () => {
  const lastSeen = { s1: 1000, s2: 5000 };
  assert.equal(isUnread({ id: 's1', updatedAt: 2000 }, lastSeen), true);
  assert.equal(isUnread({ id: 's1', updatedAt: 1000 }, lastSeen), false);
  assert.equal(isUnread({ id: 's1', updatedAt: 999 }, lastSeen), false);
  assert.equal(isUnread({ id: 's2', updatedAt: 5000 }, lastSeen), false);
  assert.equal(isUnread({ id: 's2', updatedAt: 6000 }, lastSeen), true);
  assert.equal(isUnread({ id: 's2', updatedAt: 6000 }, lastSeen, 's2'), false, '当前打开不算未读');
  assert.equal(isUnread({ id: 's1', updatedAt: 2000 }, lastSeen, 's2'), true);
  assert.equal(isUnread({ id: 's3', updatedAt: 1 }, {}), true, '从未看过且有更新时间 → 未读');
  assert.equal(isUnread({ id: 's3', updatedAt: 0 }, lastSeen), false);
  assert.equal(isUnread(null, lastSeen), false);
});

test('ui-logic：sortWithFavorites 收藏排前且两组内保持原顺序', () => {
  const sessions = [
    { id: 'a', title: 'A' },
    { id: 'b', title: 'B' },
    { id: 'c', title: 'C' },
    { id: 'd', title: 'D' },
  ];
  const sorted = sortWithFavorites(sessions, ['c', 'b']);
  assert.deepEqual(sorted.map((s) => s.id), ['b', 'c', 'a', 'd']);
  assert.deepEqual(sessions.map((s) => s.id), ['a', 'b', 'c', 'd'], '不改原数组');
  assert.deepEqual(sortWithFavorites(sessions, []).map((s) => s.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(sortWithFavorites(null, ['a']), []);
});

test('ui-logic：markSeen 写入时间戳（返回新对象）', () => {
  const a = { x: 1 };
  const b = markSeen(a, 's1', 12345);
  assert.deepEqual(a, { x: 1 });
  assert.deepEqual(b, { x: 1, s1: 12345 });
  assert.deepEqual(markSeen(null, 's2', 9), { s2: 9 });
  assert.deepEqual(markSeen({ a: 1 }, '', 9), { a: 1 });
});

test('ui-logic：installTipText（iOS / Android / standalone）', () => {
  assert.equal(installTipText({ standalone: true, userAgent: 'Mozilla iPhone' }), '');
  assert.match(installTipText({ standalone: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }), /Safari 分享 → 添加到主屏幕/);
  assert.match(installTipText({ standalone: false, userAgent: 'Mozilla/5.0 (Linux; Android 14)' }), /菜单 → 安装应用/);
  assert.match(installTipText({}), /菜单 → 安装应用/);
});

test('manifest.webmanifest 合法 JSON，含 PWA 必需字段与 shortcuts（会话/文件）', () => {
  const text = fs.readFileSync(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8');
  const m = JSON.parse(text);
  assert.equal(typeof m.name, 'string');
  assert.ok(m.name.length > 0);
  assert.equal(typeof m.short_name, 'string');
  assert.equal(m.start_url, './');
  assert.equal(m.scope, './');
  assert.equal(m.display, 'standalone');
  assert.equal(typeof m.background_color, 'string');
  assert.equal(typeof m.theme_color, 'string');
  assert.equal(typeof m.description, 'string');
  assert.ok(Array.isArray(m.icons) && m.icons.length > 0);
  for (const icon of m.icons) {
    const file = path.join(PUBLIC, icon.src.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(file), `icon 文件必须存在：${icon.src}`);
  }
  assert.ok(Array.isArray(m.shortcuts) && m.shortcuts.length >= 2);
  const urls = m.shortcuts.map((s) => s.url);
  assert.ok(urls.includes('./#/'), '缺「会话」shortcut');
  assert.ok(urls.includes('./#/files'), '缺「文件」shortcut');
  for (const s of m.shortcuts) {
    assert.equal(typeof s.name, 'string');
    for (const icon of s.icons || []) {
      assert.ok(fs.existsSync(path.join(PUBLIC, icon.src.replace(/^\.\//, ''))), `shortcut icon 必须存在：${icon.src}`);
    }
  }
});

test('sw.js 语法合法（node --check），含离线壳策略与排除逻辑', () => {
  const swPath = path.join(PUBLIC, 'sw.js');
  const check = spawnSync(process.execPath, ['--check', swPath], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr || 'sw.js 语法错误');
  const src = fs.readFileSync(swPath, 'utf8');
  assert.match(src, /shore-shell-20261215-3000/, 'cache 名需带版本');
  assert.match(src, /networkFirst/);
  assert.match(src, /addEventListener\('fetch'/);
  assert.match(src, /addEventListener\('push'/);
  assert.match(src, /addEventListener\('notificationclick'/);
  assert.match(src, /skipWaiting/);
  assert.match(src, /clients\.claim/);
  assert.match(src, /\/api\//, '必须显式排除 /api/');
  assert.match(src, /\/auth/);
  assert.match(src, /__ping/);
  assert.match(src, /\/sw\.js/);
  assert.match(src, /request\.method !== 'GET'/);
  assert.match(src, /request\.mode === 'navigate'/);
  assert.match(src, /\/index\.html/);
  assert.match(src, /event\.data\.json\(\)/);
});

test('index.html / app.js 资源版本号统一为 20261215-3000', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  assert.match(html, /style\.css\?v=20261215-3000/);
  assert.match(html, /app\.js\?v=20261215-3000/);
  assert.match(app, /ui-logic\.js\?v=20261215-3000/);
  assert.match(app, /outbox\.js\?v=20261215-3000/);
  assert.match(app, /markdown\.js\?v=20261215-3000/);
  for (const old of ['20261215-2900', '20261215-2600', '20261215-2500', '20261215-2400', '20261215-2300']) {
    assert.equal(html.includes(old), false, `index.html 不应残留旧版本 ${old}`);
    assert.equal(app.includes(old), false, `app.js 不应残留旧版本 ${old}`);
  }
});

test('SW 缓存名与静态资源 ?v= 版本一致（都用 20261215-3000，旧版不存在）', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
  const m = /const SHELL_CACHE = 'shore-shell-([0-9-]+)';/.exec(sw);
  assert.ok(m, 'sw.js 必须有 SHELL_CACHE 常量');
  const swVer = m[1];
  assert.equal(swVer, '20261215-3000');
  const htmlVers = [...html.matchAll(/\?v=([0-9-]+)/g)].map((x) => x[1]);
  const appVers = [...app.matchAll(/\?v=([0-9-]+)/g)].map((x) => x[1]);
  assert.ok(htmlVers.length >= 2 && appVers.length >= 3);
  for (const v of [...htmlVers, ...appVers]) {
    assert.equal(v, swVer, `资源版本 ${v} 必须与 SW 缓存版本 ${swVer} 一致`);
  }
  assert.equal(sw.includes('20261215-2900'), false, '旧缓存名不应残留');
  assert.equal(sw.includes('20261215-2300'), false, '旧缓存名不应残留');
  assert.equal(sw.includes('20261215-2600'), false, '旧缓存名不应残留');
});

test('ui-logic：发图体积预检 estimateImagePayload（>8MB 原始 / ≈11MB base64 提前拒绝）', () => {
  const b64Of = (bytes) => Buffer.alloc(bytes, 7).toString('base64');
  // 8MB 整 → 允许；8MB+1 → 拒绝
  const ok = estimateImagePayload(`data:image/jpeg;base64,${b64Of(IMAGE_MAX_BYTES)}`);
  assert.equal(ok.ok, true);
  assert.equal(ok.bytes, IMAGE_MAX_BYTES);
  assert.equal(ok.reason, '');
  const big = estimateImagePayload(`data:image/jpeg;base64,${b64Of(IMAGE_MAX_BYTES + 1)}`);
  assert.equal(big.ok, false);
  assert.equal(big.reason, 'too_large');
  assert.ok(big.base64Chars > IMAGE_MAX_BYTES);
  // fallback size 超限也拒绝（压缩后 res.size 估计）
  assert.equal(estimateImagePayload(`data:image/png;base64,${b64Of(100)}`, IMAGE_MAX_BYTES + 1).reason, 'too_large');
  // 格式/编码不合法
  assert.equal(estimateImagePayload('not-a-data-url').reason, 'bad_format');
  assert.equal(estimateImagePayload('data:image/png;base64,@@@@').reason, 'bad_base64');
  // 0.11.1 P3-3：reported = 真实解码字节（不含 data: 前缀）；恰好 8MB + 精确 fallback 允许，+1 拒绝
  const exact = b64Of(IMAGE_MAX_BYTES);
  assert.equal(Buffer.from(exact, 'base64').length, IMAGE_MAX_BYTES, '边界数据本身必须精确 8MB');
  assert.equal(Buffer.from(b64Of(IMAGE_MAX_BYTES + 1), 'base64').length, IMAGE_MAX_BYTES + 1);
  const exactWithFb = estimateImagePayload(`data:image/jpeg;base64,${exact}`, IMAGE_MAX_BYTES);
  assert.equal(exactWithFb.ok, true);
  assert.equal(exactWithFb.bytes, IMAGE_MAX_BYTES);
  assert.equal(exactWithFb.reported, IMAGE_MAX_BYTES);
  const overWithFb = estimateImagePayload(`data:image/jpeg;base64,${b64Of(IMAGE_MAX_BYTES + 1)}`, IMAGE_MAX_BYTES + 1);
  assert.equal(overWithFb.ok, false);
  assert.equal(overWithFb.reason, 'too_large');
  // 接线：app.js 发图路径使用 estimateImagePayload 并在选择阶段拦截
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  assert.match(app, /estimateImagePayload\(res\.dataUrl/);
});

test('ui-logic P2-1：classifySseFrame 分类（close 控制帧 / ping / 加密 change / 无信封降级）', () => {
  const closeEvt = parseSseFrame('event: close\ndata: {}');
  assert.deepEqual(classifySseFrame(closeEvt), { kind: 'control_close', frame: closeEvt });
  assert.equal(classifySseFrame('event: close\ndata: {}').kind, 'control_close', '支持原始帧字符串');
  assert.equal(classifySseFrame(parseSseFrame('event: ping\ndata: {"t":1}')).kind, 'ping');
  const encEvt = parseSseFrame('event: change\ndata: {"e2e":"v1:AAAA"}');
  const enc = classifySseFrame(encEvt);
  assert.equal(enc.kind, 'decrypt');
  assert.equal(enc.envelope, 'v1:AAAA');
  assert.equal(enc.frame, encEvt);
  // 无信封明文 change / 坏 JSON / 非法信封 → 仍按降级失败（P1-1 不放宽）
  assert.equal(classifySseFrame(parseSseFrame('event: change\ndata: {"sessionId":"s1"}')).kind, 'downgrade');
  assert.equal(classifySseFrame(parseSseFrame('event: change\ndata: {broken')).kind, 'downgrade');
  assert.equal(classifySseFrame(parseSseFrame('event: change\ndata: {"e2e":"v2:AAAA"}')).kind, 'downgrade');
  assert.equal(classifySseFrame(parseSseFrame('event: change\ndata: {"e2e":"v1:not allowed"}')).kind, 'downgrade');
  // app.js 接线用 classifySseFrame（不再自己拼帧判定）
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  assert.match(app, /classifySseFrame\(/);
  assert.match(app, /kind === 'control_close'/);
});
