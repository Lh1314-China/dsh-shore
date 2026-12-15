import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPushService } from '../src/push.js';

function makeUa() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey(); // 65B uncompressed
  const auth = crypto.randomBytes(16);
  return { ecdh, pub, auth };
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function subscription(ua) {
  return {
    endpoint: 'https://fcm.googleapis.com/x',
    keys: { p256dh: b64url(ua.pub), auth: b64url(ua.auth) },
  };
}

// RFC8291 反向解密（UA 侧）
function decryptRfc8291(body, ua, authSecret = ua.auth) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const asPub = body.subarray(21, 21 + idlen);
  assert.equal(asPub[0], 0x04);
  const ct = body.subarray(21 + idlen, body.length - 16);
  const tag = body.subarray(body.length - 16);
  const shared = ua.ecdh.computeSecret(asPub);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), ua.pub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  assert.equal(pt[pt.length - 1], 0x02, '最后一条记录 delimiter 必须是 0x02');
  return JSON.parse(pt.subarray(0, pt.length - 1).toString('utf8'));
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shore-push8291-'));
}

test('RFC8291：aes128gcm 加密推送，headers/body 结构/JWT 正确，UA 能解出原始 JSON', async () => {
  const dir = tmpDir();
  try {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 201 }; };
    const log = { info() {}, debug() {}, error() {} };
    const push = createPushService({ dataDir: dir, log, fetchImpl });
    const ua = makeUa();
    assert.equal(push.subscribe(subscription(ua), { ua: 'TestUA' }).ok, true);

    const payload = { title: '助手回复了', body: '会话标题 A', tag: 'turn-abc12345', url: './#/s/session-1' };
    const r = await push.notify(payload);
    assert.equal(r.ok, true);
    assert.equal(r.sent, 1);
    assert.equal(r.removed, 0);
    assert.equal(r.total, 1);
    assert.equal(calls.length, 1);

    const { url, init } = calls[0];
    assert.equal(url, 'https://fcm.googleapis.com/x');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
    assert.equal(init.headers['Content-Type'], 'application/octet-stream');
    assert.equal(init.headers['TTL'], '3600');
    assert.equal(init.headers['Urgency'], 'normal');
    const body = init.body;
    assert.ok(Buffer.isBuffer(body));
    assert.equal(init.headers['Content-Length'], String(body.length));

    // body 头部：salt(16) || rs(4BE=4096) || idlen(1=65) || keyid(65=临时公钥)
    assert.ok(body.length > 16 + 4 + 1 + 65 + 16);
    assert.equal(body.readUInt32BE(16), 4096);
    assert.equal(body[20], 65);
    const asPub = body.subarray(21, 86);
    assert.equal(asPub[0], 0x04);
    assert.equal(asPub.length, 65);

    // Authorization VAPID JWT 可验
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(init.headers.Authorization);
    assert.ok(m);
    const [h, p, sig] = m[1].split('.');
    const rawPub = Buffer.from(m[2], 'base64url');
    assert.equal(rawPub.length, 65);
    const spki = Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), rawPub]);
    const verified = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
    assert.equal(verified, true);
    const jwtPayload = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.equal(jwtPayload.aud, 'https://fcm.googleapis.com');

    // UA 解密得到原始 JSON 且字段一致
    const decoded = decryptRfc8291(body, ua);
    assert.deepEqual(decoded, payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RFC8291：title≤60 / body≤200 截断；notify({}) 仍发送非空正文默认 payload', async () => {
  const dir = tmpDir();
  try {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 200 }; };
    const push = createPushService({ dataDir: dir, log: { info() {}, debug() {}, error() {} }, fetchImpl });
    const ua = makeUa();
    push.subscribe(subscription(ua));
    await push.notify({ title: 'T'.repeat(100), body: 'B'.repeat(500), tag: 'x' });
    const decoded = decryptRfc8291(calls[0].init.body, ua);
    assert.equal(decoded.title.length, 60);
    assert.equal(decoded.body.length, 200);
    assert.equal(decoded.tag, 'x');

    await push.notify({});
    const def = decryptRfc8291(calls[1].init.body, ua);
    assert.equal(def.title, '助手在找你');
    assert.equal(typeof def.body, 'string');
    assert.equal(calls[1].init.headers['Content-Length'], String(calls[1].init.body.length));
    assert.ok(calls[1].init.body.length > 65, '不能发空 body');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RFC8291：篡改 ciphertext 或 auth 不对 → UA 解密失败', async () => {
  const dir = tmpDir();
  try {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 201 }; };
    const push = createPushService({ dataDir: dir, log: { info() {}, debug() {}, error() {} }, fetchImpl });
    const ua = makeUa();
    // 服务端拿到的 auth 与 UA 真实 auth 不同（错 auth）
    const wrongAuth = crypto.randomBytes(16);
    push.subscribe({
      endpoint: 'https://fcm.googleapis.com/x',
      keys: { p256dh: b64url(ua.pub), auth: b64url(wrongAuth) },
    });
    await push.notify({ title: 'secret', body: 'b', tag: 't' });
    const body = calls[0].init.body;

    // 错 auth 解密失败
    assert.throws(() => decryptRfc8291(body, ua));
    // 正确 auth 可解
    const ok = decryptRfc8291(body, ua, wrongAuth);
    assert.equal(ok.title, 'secret');

    // 篡改 ciphertext → 解密失败
    const tampered = Buffer.from(body);
    tampered[tampered.length - 17] ^= 0xff;
    assert.throws(() => decryptRfc8291(tampered, ua, wrongAuth));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('非法订阅密钥：发送时回退空 payload、不抛全局、不影响其它订阅', async () => {
  const dir = tmpDir();
  try {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 201 }; };
    const push = createPushService({ dataDir: dir, log: { info() {}, debug() {}, error() {} }, fetchImpl });
    // 校验仍接受（保持旧行为/旧测试），但发送时密钥长度非法
    const legacy = { endpoint: 'https://fcm.googleapis.com/legacy', keys: { p256dh: 'BP'.repeat(20), auth: 'abcd' } };
    assert.equal(push.subscribe(legacy).ok, true);
    // 再加一个合法 UA 订阅
    const ua = makeUa();
    assert.equal(push.subscribe({ endpoint: 'https://fcm.googleapis.com/ok', keys: { p256dh: b64url(ua.pub), auth: b64url(ua.auth) } }).ok, true);

    const r = await push.notify({ title: 'hi', body: 'b', tag: 't' });
    assert.equal(r.ok, true);
    assert.equal(r.sent, 2);
    const legacyCall = calls.find((c) => c.url === 'https://fcm.googleapis.com/legacy');
    const okCall = calls.find((c) => c.url === 'https://fcm.googleapis.com/ok');
    assert.equal(legacyCall.init.headers['Content-Length'], '0');
    assert.equal(legacyCall.init.headers['Content-Encoding'], undefined);
    assert.equal(okCall.init.headers['Content-Encoding'], 'aes128gcm');
    const decoded = decryptRfc8291(okCall.init.body, ua);
    assert.equal(decoded.title, 'hi');
    // 订阅校验仍拒绝非 https / 缺 keys
    assert.equal(push.subscribe({ endpoint: 'http://insecure', keys: { p256dh: 'a', auth: 'b' } }).ok, false);
    assert.equal(push.subscribe({ endpoint: 'https://fcm.googleapis.com/y', keys: {} }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
