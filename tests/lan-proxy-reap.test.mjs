// 0.10.0 P1-4：局域网反代旧孤儿接管 / 非自家占用不杀 / pidfile；P1-6 转发头覆盖。
// 全部注入 spawn/probe/kill/timer/pidfile，不真占端口、不真杀进程。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createChannels } from '../src/channels.js';
import {
  buildForwardHeaders, normalizeRemoteAddress,
  writeProxyPidfile, removeOwnPidfile, pidfilePath, PROVIDER, probeIdentity,
} from '../server/lan-proxy.js';

const log = { info() {}, debug() {}, error() {} };

function makeClock() {
  let seq = 0;
  const timers = new Map();
  return {
    timers,
    setTimer(fn, ms) {
      const h = { id: (seq += 1), fn, ms, cleared: false, unref() { return this; } };
      timers.set(h.id, h);
      return h;
    },
    clearTimer(h) {
      if (!h) return;
      h.cleared = true;
      timers.delete(h.id);
    },
    pending() { return [...timers.values()].filter((t) => !t.cleared); },
  };
}

function makeHarness({ probe, pidfiles = new Map(), alive = new Set() } = {}) {
  const clock = makeClock();
  const killed = [];
  const spawned = [];
  const children = [];
  const deps = {
    setTimer: clock.setTimer.bind(clock),
    clearTimer: clock.clearTimer.bind(clock),
    spawn: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      const child = new EventEmitter();
      child.pid = 5000 + spawned.length;
      child.exitCode = null;
      child.kill = () => { child.exitCode = 1; };
      children.push(child);
      return child;
    },
    probeProxy: async (port) => (typeof probe === 'function' ? probe(port) : probe),
    readPidfile: (file) => (file && pidfiles.has(file) ? pidfiles.get(file) : null),
    writePidfile: (file, info) => {
      if (!file) return false;
      pidfiles.set(file, { ...info });
      return true;
    },
    removePidfile: (file, pid) => {
      if (file && pidfiles.get(file)?.pid === pid) { pidfiles.delete(file); return true; }
      return false;
    },
    isPidAlive: (pid) => alive.has(Number(pid)),
    killPid: (pid, sig) => {
      killed.push({ pid: Number(pid), sig });
      alive.delete(Number(pid));
      return true;
    },
    waitPortFree: async () => true,
    sleep: async () => {},
  };
  const channels = createChannels({
    pluginDir: process.cwd(),
    cfg: { port: 8794, lanProxyPort: 8795, host: '0.0.0.0', nodeBin: process.execPath },
    dataDir: '/virtual-shore-data',
    log,
    deps,
  });
  return { channels, clock, killed, spawned, children, pidfiles, alive };
}

const PIDFILE = path.join('/virtual-shore-data', 'lan-proxy.pid');

test('P2-1/P2-2：probe 与 pidfile 双确认（provider 匹配且 pid 一致）→ SIGTERM 结束并启动新 child（带 dataDir 参数）', async () => {
  const alive = new Set([35716]);
  const pidfiles = new Map([[PIDFILE, { pid: 35716, proxyPort: 8795, targetPort: 8794 }]]);
  const h = makeHarness({
    probe: { provider: PROVIDER, pid: 35716 },
    pidfiles, alive,
  });
  await h.channels.startLanProxy();
  assert.deepEqual(h.killed[0], { pid: 35716, sig: 'SIGTERM' });
  assert.equal(h.spawned.length, 1);
  const [script, port, proxyPort, dataDir] = h.spawned[0].args;
  assert.match(script, /server[\\/]lan-proxy\.js$/);
  assert.equal(port, '8794');
  assert.equal(proxyPort, '8795');
  assert.equal(dataDir, '/virtual-shore-data');
  assert.equal(h.channels.lanProxyAlive(), true);
  assert.equal(h.channels.tunnelStatus().lanProxyError, null);
  // 新 child 的 pidfile 已写
  const pf = h.pidfiles.get(PIDFILE);
  assert.equal(pf.pid, h.children[0].pid);
  assert.equal(pf.proxyPort, 8795);
  assert.equal(pf.targetPort, 8794);
});

test('P2-1：端口空闲 + pidfile 有存活 pid → 不杀任何进程（忽略 pidfile），清旧 pidfile 后直接 spawn', async () => {
  const alive = new Set([4321]);
  const pidfiles = new Map([[PIDFILE, { pid: 4321, proxyPort: 8795, targetPort: 8794 }]]);
  const h = makeHarness({ probe: { free: true }, pidfiles, alive });
  await h.channels.startLanProxy();
  assert.equal(h.killed.length, 0, '端口空闲时绝不因残留 pidfile 杀进程');
  assert.equal(alive.has(4321), true, '旧 pid 仍存活（没被误杀）');
  assert.equal(h.spawned.length, 1, '直接 spawn');
  assert.equal(h.pidfiles.get(PIDFILE).pid, h.children[0].pid, '旧 pidfile 已被新 child 的 pidfile 取代');
});

test('P2-2：probe 说是自家但无 pidfile → 不杀不 spawn，记 lanProxyError', async () => {
  const alive = new Set([35716]);
  const h = makeHarness({ probe: { provider: PROVIDER, pid: 35716 }, alive });
  await h.channels.startLanProxy();
  assert.equal(h.killed.length, 0, '无 pidfile 不得单凭探针杀人');
  assert.equal(h.spawned.length, 0);
  assert.equal(h.channels.lanProxyAlive(), false);
  assert.match(h.channels.tunnelStatus().lanProxyError, /身份不一致/);
  assert.equal(h.clock.pending().length, 0, '不进入重试循环');
});

test('P2-2：probe 与 pidfile 的 pid 不一致 → 不杀不 spawn，记 lanProxyError', async () => {
  const alive = new Set([35716, 9999]);
  const pidfiles = new Map([[PIDFILE, { pid: 9999, proxyPort: 8795, targetPort: 8794 }]]);
  const h = makeHarness({ probe: { provider: PROVIDER, pid: 35716 }, pidfiles, alive });
  await h.channels.startLanProxy();
  assert.equal(h.killed.length, 0, 'pid 不一致不得杀');
  assert.equal(alive.has(35716), true);
  assert.equal(alive.has(9999), true);
  assert.equal(h.spawned.length, 0);
  assert.match(h.channels.tunnelStatus().lanProxyError, /身份不一致/);
  assert.equal(h.clock.pending().length, 0);
});

test('P2-2：/__lan_proxy_id 响应体纯函数只含 {provider, pid}，无额外秘密字段', () => {
  const p = probeIdentity(4321);
  assert.deepEqual(p, { provider: PROVIDER, pid: 4321 });
  assert.deepEqual(Object.keys(p).sort(), ['pid', 'provider']);
});

test('P1-4：端口被非自家进程占用 → 不杀、不 spawn、不重启循环，lanProxyError 标明原因', async () => {
  const alive = new Set([777]);
  const pidfiles = new Map([[PIDFILE, { pid: 777 }]]);
  const h = makeHarness({ probe: { occupied: true, foreign: true, status: 401 }, pidfiles, alive });
  await h.channels.startLanProxy();
  assert.equal(h.killed.length, 0, '绝不杀非自家占用进程');
  assert.equal(h.spawned.length, 0, '不 spawn 失败循环');
  assert.equal(h.channels.lanProxyAlive(), false);
  const st = h.channels.tunnelStatus();
  assert.match(st.lanProxyError, /端口 8795 被其他进程占用/);
  assert.equal(h.clock.pending().length, 0, '不应留下重启定时器');
});

test('P1-4：端口空闲正常启动；stopLanProxy 清 pidfile / 取消重启定时器', async () => {
  const h = makeHarness({ probe: { free: true } });
  await h.channels.startLanProxy();
  assert.equal(h.spawned.length, 1);
  assert.equal(h.pidfiles.has(PIDFILE), true);
  const child = h.children[0];
  h.channels.stopLanProxy();
  assert.deepEqual(h.killed.at(-1), { pid: child.pid, sig: 'SIGTERM' });
  assert.equal(h.pidfiles.has(PIDFILE), false, 'stop 后 pidfile 清理');
  assert.equal(h.channels.lanProxyAlive(), false);
  // 子进程退出事件（stop 之后）不触发重启
  child.exitCode = 1;
  child.emit('exit', 1);
  assert.equal(h.clock.pending().length, 0);
  assert.equal(h.spawned.length, 1);
});

test('P1-4：异常退出后安排 5s 重启；stopLanProxy 取消该定时器', async () => {
  const h = makeHarness({ probe: { free: true } });
  await h.channels.startLanProxy();
  const child = h.children[0];
  child.exitCode = 1;
  child.emit('exit', 1);
  const pending = h.clock.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 5000);
  h.channels.stopLanProxy();
  assert.equal(h.clock.pending().length, 0);
});

test('P1-6 lan-proxy：转发头覆盖客户端 XFF（::ffff: 归一）并设 x-forwarded-proto: http；Host 保留', () => {
  assert.equal(normalizeRemoteAddress('::ffff:192.168.1.9'), '192.168.1.9');
  const out = buildForwardHeaders({
    host: '192.168.1.5:8795',
    'x-forwarded-for': '6.6.6.6, 7.7.7.7',
    'X-Forwarded-For': '8.8.8.8',
    'x-forwarded-proto': 'https',
    cookie: 'shore_sess=x',
  }, '::ffff:192.168.1.9');
  assert.equal(out['x-forwarded-for'], '192.168.1.9', '客户端自带 XFF 必须被覆盖');
  assert.equal(out['x-forwarded-proto'], 'http');
  assert.equal(out.host, '192.168.1.5:8795', 'Host 不改（Origin 栅栏要求）');
  assert.equal(out.cookie, 'shore_sess=x');
  const xffKeys = Object.keys(out).filter((k) => k.toLowerCase() === 'x-forwarded-for');
  assert.equal(xffKeys.length, 1, '不能同时留下大小写重复 XFF');
});

test('P1-4 lan-proxy pidfile 纯函数：写 JSON / 只清自己的 pid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-lanpid-'));
  try {
    const file = pidfilePath(dir);
    assert.equal(writeProxyPidfile(dir, { pid: 12345, proxyPort: 8795, targetPort: 8794 }), true);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.pid, 12345);
    assert.equal(raw.proxyPort, 8795);
    assert.equal(raw.targetPort, 8794);
    assert.ok(raw.startedAt);
    assert.equal(removeOwnPidfile(dir, 999), false, 'pid 不匹配不能清');
    assert.equal(fs.existsSync(file), true);
    assert.equal(removeOwnPidfile(dir, 12345), true);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
