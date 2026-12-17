import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createAuth, can, sha256 } from '../src/auth.js';
import { createGate } from '../src/gate.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shore-test-'));
}
const reqWithCookie = (cookie) => ({ headers: { cookie } });

test('pairing code is single-use', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code, permission } = auth.makeCode('approve');
  assert.equal(permission, 'approve');
  const first = auth.pair({ code, name: 'iPhone' });
  assert.ok(first && first.device && first.token);
  assert.equal(first.device.permission, 'approve');
  assert.equal(first.device.name, 'iPhone');
  assert.equal(auth.pair({ code, name: 'again' }), null);
});

test('expired code is rejected and removed', async () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 5, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(auth.pair({ code, name: 'late' }), null);
  assert.equal(auth.activeCodes(), 0);
});

test('bad code never pairs', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  assert.equal(auth.pair({ code: 'nope-nope', name: 'x' }), null);
  assert.equal(auth.pair({ code: '', name: 'x' }), null);
  assert.equal(auth.pair({ code: 'a'.repeat(20), name: 'x' }), null);
});

test('token is stored only as sha256 hash; cookie authenticates; revoke kills it', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const { device, token } = auth.pair({ code, name: 'Phone' });
  assert.notEqual(device.tokenHash, token);
  assert.equal(device.tokenHash, sha256(token));
  const rawFile = fs.readFileSync(store.devicesFile, 'utf8');
  assert.equal(rawFile.includes(token), false);
  assert.equal(auth.authenticate(reqWithCookie(`shore_sess=${token}`))?.id, device.id);
  assert.equal(auth.authenticate(reqWithCookie('shore_sess=wrong-token-wrong-token-wrong')), null);
  auth.revoke(device.id);
  assert.equal(auth.authenticate(reqWithCookie(`shore_sess=${token}`)), null);
  const listed = auth.list().find((d) => d.id === device.id);
  assert.equal(listed.revoked, true);
  // 已吊销设备不能再改权限
  assert.equal(auth.setPermission(device.id, 'full'), null);
});

test('expired device is rejected', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const { device, token } = auth.pair({ code, name: 'Old' });
  device.expiresAt = Date.now() - 1;
  store.save();
  assert.equal(auth.authenticate(reqWithCookie(`shore_sess=${token}`)), null);
});

test('permission ladder', () => {
  assert.equal(can({ permission: 'readonly' }, 'readonly'), true);
  assert.equal(can({ permission: 'readonly' }, 'approve'), false);
  assert.equal(can({ permission: 'approve' }, 'approve'), true);
  assert.equal(can({ permission: 'approve' }, 'full'), false);
  assert.equal(can({ permission: 'full' }, 'full'), true);
  assert.equal(can(null, 'readonly'), false);
  assert.equal(can({ permission: 'bogus' }, 'readonly'), false);
});

test('setPermission updates and persists', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const { device } = auth.pair({ code, name: 'P' });
  assert.ok(auth.setPermission(device.id, 'readonly'));
  assert.equal(auth.list().find((d) => d.id === device.id).permission, 'readonly');
  assert.equal(auth.setPermission(device.id, 'root'), null);
  // 重读磁盘确认持久化
  const store2 = createStore({ dataDir: dir });
  assert.equal(store2.devices.find((d) => d.id === device.id).permission, 'readonly');
});

test('corrupt devices.json is isolated and store starts empty', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'devices.json'), '{not-json', 'utf8');
  const store = createStore({ dataDir: dir });
  assert.equal(store.loadedCorrupt, true);
  assert.equal(store.devices.length, 0);
  const corrupts = fs.readdirSync(dir).filter((f) => f.startsWith('devices.json.corrupt-'));
  assert.equal(corrupts.length, 1);
});

test('pairing codes survive an auth reload within TTL', () => {
  const dir = tmpDir();
  const authA = createAuth({ store: createStore({ dataDir: dir }), codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = authA.makeCode('approve');
  // 模拟插件重载：同一数据目录重新创建 store/auth
  const storeB = createStore({ dataDir: dir });
  const authB = createAuth({ store: storeB, codeTtlMs: 60_000, deviceDays: 30 });
  assert.equal(authB.activeCodes(), 1);
  const paired = authB.pair({ code, name: 'AfterReload' });
  assert.ok(paired && paired.token);
  // 用过之后，再重载也不能再用
  const authC = createAuth({ store: createStore({ dataDir: dir }), codeTtlMs: 60_000, deviceDays: 30 });
  assert.equal(authC.pair({ code, name: 'again' }), null);
});

test('expired codes are not restored after reload', async () => {
  const dir = tmpDir();
  const authA = createAuth({ store: createStore({ dataDir: dir }), codeTtlMs: 5, deviceDays: 30 });
  const { code } = authA.makeCode('approve');
  await new Promise((r) => setTimeout(r, 25));
  const authB = createAuth({ store: createStore({ dataDir: dir }), codeTtlMs: 60_000, deviceDays: 30 });
  assert.equal(authB.activeCodes(), 0);
  assert.equal(authB.pair({ code, name: 'late' }), null);
});

test('codes.json stores hashes, not raw codes', () => {
  const dir = tmpDir();
  const auth = createAuth({ store: createStore({ dataDir: dir }), codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const raw = fs.readFileSync(path.join(dir, 'codes.json'), 'utf8');
  assert.equal(raw.includes(code), false);
  assert.equal(raw.includes(sha256(code)), true);
});

test('sliding cookie renewal: near-expiry device is extended and cookie re-set; fresh device is not', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const { device, token } = auth.pair({ code, name: 'Phone' });
  const req = { headers: { cookie: `shore_sess=${token}`, 'x-forwarded-proto': 'https' } };
  // 剩余充足：不续期、不重设 cookie
  const before = device.expiresAt;
  let sets = 0;
  const resFresh = { setHeader(k) { if (k === 'Set-Cookie') sets += 1; } };
  assert.equal(auth.renewIfNeeded(req, resFresh, device), false);
  assert.equal(device.expiresAt, before);
  assert.equal(sets, 0);
  // 剩余不足一半：续期并重设 cookie（带 Max-Age，且 https 带 Secure）
  device.expiresAt = Date.now() + 1000;
  const cookies = [];
  const resRenew = { setHeader(k, v) { if (k === 'Set-Cookie') cookies.push(v); } };
  assert.equal(auth.renewIfNeeded(req, resRenew, device), true);
  assert.ok(device.expiresAt - Date.now() > 25 * 24 * 3600 * 1000);
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^shore_sess=/);
  assert.match(cookies[0], /Max-Age=/);
  assert.match(cookies[0], /Secure/);
  // 已落盘
  const store2 = createStore({ dataDir: dir });
  assert.ok(store2.devices.find((d) => d.id === device.id).expiresAt > Date.now() + 25 * 24 * 3600 * 1000);
  // 有效设备但无 cookie 头：不抛错（刚续过期，不会再续）
  assert.equal(auth.renewIfNeeded({ headers: {} }, { setHeader() {} }, device), false);
});

test('logoutDevice revokes the current device and invalidates its token', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const { code } = auth.makeCode('approve');
  const { device, token } = auth.pair({ code, name: 'Phone' });
  const req = { headers: { cookie: `shore_sess=${token}` } };
  const out = auth.logoutDevice(req);
  assert.ok(out && out.id === device.id);
  assert.equal(auth.authenticate(req), null);
  assert.equal(auth.logoutDevice(req), null);
  assert.equal(auth.list().find((d) => d.id === device.id).revoked, true);
});

test('P1-6 Secure cookie：x-forwarded-proto=https（Funnel）时 Set-Cookie 带 Secure；直连 loopback 不带', () => {
  const dir = tmpDir();
  const store = createStore({ dataDir: dir });
  const auth = createAuth({ store, codeTtlMs: 60_000, deviceDays: 30 });
  const grab = (headers) => {
    const out = [];
    auth.setDeviceCookie({ headers }, { setHeader(k, v) { if (k === 'Set-Cookie') out.push(v); } }, 'tok123');
    return out[0] || '';
  };
  const https = grab({ 'x-forwarded-proto': 'https' });
  assert.match(https, /^shore_sess=tok123;/);
  assert.match(https, /HttpOnly/);
  assert.match(https, /Secure/);
  const plain = grab({});
  assert.match(plain, /^shore_sess=tok123;/);
  assert.equal(/\bSecure\b/.test(plain), false, '直连 http 不加 Secure（否则 loopback 直连 cookie 不生效）');
  // 逗号分隔时取第一段（Funnel 目前只带 https；真机行为待实测确认）
  assert.match(grab({ 'x-forwarded-proto': 'https, http' }), /Secure/);
});

test('gate: host allow list, origin and sec-fetch-site', () => {
  const gate = createGate({
    lanIps: () => ['192.168.1.5'],
    getTunnelHosts: () => ['abc.trycloudflare.com'],
    extraHosts: ['custom.example.com'],
  });
  const check = (headers) => gate.check({ headers });
  assert.equal(check({ host: '127.0.0.1:8794' }).ok, true);
  assert.equal(check({ host: 'localhost:8794' }).ok, true);
  assert.equal(check({ host: '192.168.1.5:8795' }).ok, true);
  assert.equal(check({ host: 'abc.trycloudflare.com' }).ok, true);
  assert.equal(check({ host: 'custom.example.com' }).ok, true);
  assert.equal(check({ host: 'evil.example.com' }).ok, false);
  assert.equal(check({ host: '192.168.1.6:8795' }).ok, false);
  assert.equal(check({ host: '127.0.0.1:8794', origin: 'http://127.0.0.1:8794' }).ok, true);
  assert.equal(check({ host: '127.0.0.1:8794', origin: 'http://evil.example.com' }).reason, 'origin');
  assert.equal(check({ host: '127.0.0.1:8794', 'sec-fetch-site': 'cross-site' }).reason, 'sec-fetch-site');
  assert.equal(check({ host: '127.0.0.1:8794', 'sec-fetch-site': 'same-origin' }).ok, true);
});
