// 0.11.0 P2：push 超时/并发、vapid.json 损坏不覆盖、endpoint 白名单（SSRF 打点）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPushService, validatePushEndpoint } from '../src/push.js';

const silentLog = { info() {}, debug() {}, error() {} };

function makeLog() {
  const lines = [];
  return {
    lines,
    info(m) { lines.push(String(m)); },
    debug(m) { lines.push(String(m)); },
    error(m) { lines.push(String(m)); },
  };
}

function makeUa() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { pub: ecdh.getPublicKey(), auth: crypto.randomBytes(16) };
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function subscription(endpoint, ua = makeUa()) {
  return { endpoint, keys: { p256dh: b64url(ua.pub), auth: b64url(ua.auth) } };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shore-p2-push-'));
}

test('P2-1 push 发送超时 + 并发：一个订阅超时不影响另一个；有界时间返回、记录 failed、日志不泄露完整 endpoint/keys', async () => {
  const dir = tmpDir();
  try {
    const ua1 = makeUa();
    const ua2 = makeUa();
    let active = 0;
    let maxActive = 0;
    const seen = [];
    const fetchImpl = (url, init) => {
      seen.push(url);
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (String(url).endsWith('/hang')) {
        // 永不 resolve，直到 AbortSignal 超时触发 → 模拟挂起连接
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            active -= 1;
            const err = new Error('aborted');
            err.name = 'TimeoutError';
            reject(err);
          };
          if (init?.signal) {
            if (init.signal.aborted) onAbort();
            else init.signal.addEventListener('abort', onAbort, { once: true });
          }
        });
      }
      return new Promise((resolve) => {
        setTimeout(() => {
          active -= 1;
          resolve({ status: 201 });
        }, 15);
      });
    };
    const log = makeLog();
    const push = createPushService({
      dataDir: dir,
      log,
      fetchImpl,
      fetchTimeoutMs: 40, // 注入短超时，测试不真等 10s
      // 注入 ref 定时器版超时信号：AbortSignal.timeout 在 Node 22 下是 unref 的，
      // 测试里的挂起 mock 会让事件循环提前空掉，导致本用例被 cancelled；生产不受影响。
      timeoutSignal: (ms) => {
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), ms);
        return ctrl.signal;
      },
    });
    const s1 = subscription('https://fcm.googleapis.com/hang', ua1);
    const s2 = subscription('https://fcm.googleapis.com/ok', ua2);
    assert.equal(push.subscribe(s1).ok, true);
    assert.equal(push.subscribe(s2).ok, true);

    const started = Date.now();
    const r = await push.notify({ title: 'hi', body: 'b', tag: 't' });
    const elapsed = Date.now() - started;
    assert.equal(r.ok, true);
    assert.equal(r.sent, 1, '成功订阅计 sent');
    assert.equal(r.failed, 1, '超时订阅计 failed');
    assert.equal(r.removed, 0, '超时不是 404/410，不删订阅');
    assert.equal(r.total, 2);
    assert.ok(elapsed < 1000, `应在限定时间内返回（实际 ${elapsed}ms）`);
    assert.equal(maxActive, 2, '两个订阅应并发发送（Promise.allSettled）');
    // 日志：有超时记录，但不打印完整 endpoint 路径/密钥
    const allLog = log.lines.join('\n');
    assert.match(allLog, /超时/);
    assert.equal(allLog.includes('/hang'), false, '日志不打印 endpoint 全量');
    assert.equal(allLog.includes(b64url(ua1.pub)), false, '日志不打印 p256dh');
    assert.equal(allLog.includes(b64url(ua1.auth)), false, '日志不打印 auth');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-1 push 发送异常：单订阅抛错计 failed、不抛全局、不挡其它订阅', async () => {
  const dir = tmpDir();
  try {
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/boom')) throw new Error('network down');
      return { status: 201 };
    };
    const log = makeLog();
    const push = createPushService({ dataDir: dir, log, fetchImpl, fetchTimeoutMs: 1000 });
    push.subscribe(subscription('https://fcm.googleapis.com/boom'));
    push.subscribe(subscription('https://fcm.googleapis.com/fine'));
    const r = await push.notify({ title: 'x', body: 'y', tag: 'z' });
    assert.equal(r.ok, true);
    assert.equal(r.sent, 1);
    assert.equal(r.failed, 1);
    assert.match(log.lines.join('\n'), /异常/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2 vapid.json 损坏：不覆盖原文件、不假装成功（publicKey/subscribe/notify 明确失败）', async () => {
  const dir = tmpDir();
  try {
    const badContent = '{ not valid json';
    const vapidFile = path.join(dir, 'vapid.json');
    fs.writeFileSync(vapidFile, badContent, 'utf8');
    const log = makeLog();
    let fetchCalls = 0;
    const push = createPushService({
      dataDir: dir,
      log,
      fetchImpl: async () => { fetchCalls += 1; return { status: 201 }; },
    });
    // publicKey 明确抛 VAPID_CORRUPT
    assert.throws(() => push.publicKey(), (err) => err && err.code === 'VAPID_CORRUPT');
    assert.equal(fs.readFileSync(vapidFile, 'utf8'), badContent, '损坏文件不得被覆盖/改动');
    assert.ok(log.lines.some((l) => l.includes('vapid.json 损坏，请修复或删除后重新订阅')), '日志写明修复指引');
    // subscribe 明确失败（503），不写订阅
    const subR = push.subscribe(subscription('https://fcm.googleapis.com/x'));
    assert.equal(subR.ok, false);
    assert.equal(subR.status, 503);
    assert.equal(subR.error, 'vapid_corrupt');
    assert.equal(fs.readFileSync(vapidFile, 'utf8'), badContent);
    // notify 明确失败（503），不发任何请求
    const nR = await push.notify({ title: 'hi', body: 'b', tag: 't' });
    assert.equal(nR.ok, false);
    assert.equal(nR.status, 503);
    assert.equal(nR.error, 'vapid_corrupt');
    assert.equal(fetchCalls, 0, '损坏期间不得假装发送成功');
    assert.equal(fs.readFileSync(vapidFile, 'utf8'), badContent, 'notify 后损坏文件仍保持原样');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2 vapid.json 不完整（缺 privateKeyPem / 非法 PEM）同样视为损坏不覆盖', () => {
  const dir = tmpDir();
  try {
    const vapidFile = path.join(dir, 'vapid.json');
    for (const content of [
      JSON.stringify({ publicKey: 'abc' }),
      JSON.stringify({ publicKey: 'abc', privateKeyPem: '-----BEGIN PRIVATE KEY-----\ngarbage\n-----END PRIVATE KEY-----' }),
    ]) {
      fs.writeFileSync(vapidFile, content, 'utf8');
      const push = createPushService({ dataDir: dir, log: silentLog });
      assert.throws(() => push.publicKey(), (err) => err && err.code === 'VAPID_CORRUPT');
      assert.equal(fs.readFileSync(vapidFile, 'utf8'), content, '不完整文件不得被覆盖');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-5 vapid.json 校验 EC P-256 曲线与公私钥配对：错曲线/错配 → VAPID_CORRUPT 且文件不变；配对正常通过', () => {
  const dir = tmpDir();
  try {
    const vapidFile = path.join(dir, 'vapid.json');
    const raw65 = (pubKeyObj) => {
      const der = pubKeyObj.export({ type: 'spki', format: 'der' });
      return der.subarray(der.length - 65);
    };
    const fakePub65 = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]).toString('base64url');

    // 1) 非 P-256 曲线（P-384 私钥）→ VAPID_CORRUPT
    const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const wrongCurve = JSON.stringify({
      publicKey: fakePub65,
      privateKeyPem: p384.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    fs.writeFileSync(vapidFile, wrongCurve, 'utf8');
    const pushCurve = createPushService({ dataDir: dir, log: silentLog });
    assert.throws(() => pushCurve.publicKey(), (err) => err && err.code === 'VAPID_CORRUPT');
    assert.equal(fs.readFileSync(vapidFile, 'utf8'), wrongCurve, '错曲线文件不得被覆盖');
    const subCurve = pushCurve.subscribe(subscription('https://fcm.googleapis.com/x'));
    assert.equal(subCurve.ok, false);
    assert.equal(subCurve.status, 503);
    assert.equal(subCurve.error, 'vapid_corrupt');

    // 2) 两条 P-256 密钥（各自合法），但公私钥不配对 → VAPID_CORRUPT
    const pairA = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pairB = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const mismatched = JSON.stringify({
      publicKey: raw65(pairB.publicKey).toString('base64url'),
      privateKeyPem: pairA.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    fs.writeFileSync(vapidFile, mismatched, 'utf8');
    const pushMismatch = createPushService({ dataDir: dir, log: silentLog });
    assert.throws(() => pushMismatch.publicKey(), (err) => err && err.code === 'VAPID_CORRUPT');
    assert.equal(fs.readFileSync(vapidFile, 'utf8'), mismatched, '错配文件不得被覆盖');
    const subMismatch = pushMismatch.subscribe(subscription('https://fcm.googleapis.com/x'));
    assert.equal(subMismatch.ok, false);
    assert.equal(subMismatch.status, 503);
    assert.equal(subMismatch.error, 'vapid_corrupt');

    // 3) 配对的 P-256 公私钥 → 正常通过
    const pairOk = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const okPub = raw65(pairOk.publicKey).toString('base64url');
    fs.writeFileSync(vapidFile, JSON.stringify({
      publicKey: okPub,
      privateKeyPem: pairOk.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }), 'utf8');
    const pushOk = createPushService({ dataDir: dir, log: silentLog });
    assert.equal(pushOk.publicKey(), okPub);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2 vapid.json 缺失时新建（0600）；正常文件复用不重写', () => {
  const dir = tmpDir();
  try {
    const vapidFile = path.join(dir, 'vapid.json');
    assert.equal(fs.existsSync(vapidFile), false);
    const push1 = createPushService({ dataDir: dir, log: silentLog });
    const pub1 = push1.publicKey();
    assert.equal(fs.existsSync(vapidFile), true, '缺失时生成');
    const raw = JSON.parse(fs.readFileSync(vapidFile, 'utf8'));
    assert.equal(raw.publicKey, pub1);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(vapidFile).mode & 0o777, 0o600, '新文件权限 0600');
    }
    const before = fs.readFileSync(vapidFile, 'utf8');
    const mtimeBefore = fs.statSync(vapidFile).mtimeMs;
    // 重新创建服务读取同一文件：复用且不重写
    const push2 = createPushService({ dataDir: dir, log: silentLog });
    assert.equal(push2.publicKey(), pub1);
    assert.equal(push2.publicKey(), pub1);
    assert.equal(fs.readFileSync(vapidFile, 'utf8'), before);
    assert.equal(fs.statSync(vapidFile).mtimeMs, mtimeBefore, '正常文件不重写');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-3 endpoint 白名单校验：默认推送服务通过；evil/http/userinfo/非 443 拒绝；配置追加主机/后缀生效', () => {
  const ok = (ep, extra) => validatePushEndpoint(ep, extra).ok;
  assert.equal(ok('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(ok('https://android.googleapis.com/gcm/send/abc'), true);
  assert.equal(ok('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
  assert.equal(ok('https://push.services.mozilla.com/wpush/v1/abc'), true);
  assert.equal(ok('https://web.push.apple.com/abc'), true);
  assert.equal(ok('https://wns2-par02p.notify.windows.com/w/?token=abc'), true);
  assert.equal(ok('https://notify.windows.com/x'), false, '后缀条目不让根域通过');
  assert.equal(ok('https://fcm.googleapis.com:443/x'), true, '显式 443 允许');

  assert.equal(ok('https://evil.example/x'), false, '非白名单主机拒绝');
  assert.equal(ok('http://fcm.googleapis.com/x'), false, 'http 拒绝');
  assert.equal(ok('https://user:pass@fcm.googleapis.com/x'), false, '带 userinfo 拒绝');
  assert.equal(ok('https://user@fcm.googleapis.com/x'), false, '带用户名拒绝');
  assert.equal(ok('https://fcm.googleapis.com:8443/x'), false, '非 443 端口拒绝');
  assert.equal(ok('not a url'), false);

  // 配置追加自定义主机 / 后缀（含 *.suffix 写法）
  assert.equal(ok('https://push.myserver.test/x'), false);
  assert.equal(ok('https://push.myserver.test/x', ['push.myserver.test']), true);
  assert.equal(ok('https://a.b.push2.test/x', ['.push2.test']), true);
  assert.equal(ok('https://a.b.push2.test/x', ['*.push2.test']), true);
  assert.equal(ok('https://other.test/x', ['push.myserver.test']), false);
});

test('P2-3 subscribe 拒绝非白名单（400 明确错误）；自定义主机可订阅；发送时再校验拦截旧数据', async () => {
  const dir = tmpDir();
  try {
    const ua = makeUa();
    const calls = [];
    const log = makeLog();
    const push = createPushService({
      dataDir: dir,
      log,
      fetchImpl: async (url) => { calls.push(url); return { status: 201 }; },
      pushAllowedHosts: ['push.myserver.test'],
    });
    const evil = push.subscribe(subscription('https://evil.example/x', ua));
    assert.equal(evil.ok, false);
    assert.equal(evil.status, 400);
    assert.match(evil.error, /白名单/);
    assert.equal(push.subscribe(subscription('https://fcm.googleapis.com/x', ua)).ok, true);
    assert.equal(push.subscribe(subscription('https://push.myserver.test/x', ua)).ok, true);
    assert.equal(push.list().length, 2);

    // 旧数据/绕过：直接往 push_subscriptions.json 塞 evil endpoint（带合法密钥），发送时必须再校验拒绝
    const subsFile = path.join(dir, 'push_subscriptions.json');
    const subs = JSON.parse(fs.readFileSync(subsFile, 'utf8'));
    subs.push({
      id: 'evil0000000000000',
      endpoint: 'https://evil.example/collect',
      keys: subscription('https://evil.example/collect', ua).keys,
      createdAt: Date.now(),
      ua: 'legacy',
    });
    fs.writeFileSync(subsFile, JSON.stringify(subs), 'utf8');
    const push2 = createPushService({
      dataDir: dir,
      log,
      fetchImpl: async (url) => { calls.push(url); return { status: 201 }; },
      pushAllowedHosts: ['push.myserver.test'],
    });
    const r = await push2.notify({ title: 'hi', body: 'b', tag: 't' });
    assert.equal(r.ok, true);
    assert.equal(r.sent, 2, '两条白名单订阅正常发送');
    assert.equal(r.failed, 1, '旧数据的 evil endpoint 被拒绝发送并计 failed');
    assert.equal(calls.some((u) => String(u).includes('evil.example')), false, '绝不向非白名单 endpoint 发请求');
    assert.equal(r.removed, 0);
    assert.equal(push2.list().length, 3, '被拦截的旧订阅不清除（非 404/410），留待人工删除');
    assert.match(log.lines.join('\n'), /不在白名单/);
    assert.equal(log.lines.join('\n').includes('evil.example/collect'), false, '日志不打印完整 endpoint');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
