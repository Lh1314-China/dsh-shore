// 0.10.0 P1-3：隧道启动超时定时器必须在 settle/stop 清理或做 generation 校验，
// 旧代定时器不得误杀新 child / 写回旧结果。全部注入 spawn 与 timer，不真起进程、不真等 30–40s。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTunnel } from '../server/tunnel.js';
import { createSshTunnel } from '../server/ssh-tunnel.js';
import { createServeoTunnel } from '../server/serveo-tunnel.js';

const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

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
    run(h) {
      if (!h || h.cleared) return false;
      timers.delete(h.id);
      h.fn();
      return true;
    },
  };
}

function makeFakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (sig) => { child.kills = [...(child.kills || []), sig]; child.exitCode = 1; };
  return child;
}

function makeSpawnRecorder() {
  let nextPid = 40000;
  const children = [];
  const spawnCalls = [];
  const killCalls = [];
  function spawnImpl(cmd, args) {
    if (cmd === 'taskkill') {
      killCalls.push({ cmd, args });
      return { pid: 1, on() {} };
    }
    spawnCalls.push({ cmd, args });
    const child = makeFakeChild(nextPid);
    nextPid += 1;
    children.push(child);
    return child;
  }
  return { spawnImpl, children, spawnCalls, killCalls };
}

const CASES = [
  {
    name: 'cloudflare',
    timeoutMs: 40000,
    url: 'https://abc-def.trycloudflare.com',
    make: (opts) => createTunnel({ binPath: process.execPath, targetPort: 1, proxyFactory: async () => null, ...opts }),
  },
  {
    name: 'ssh',
    timeoutMs: 30000,
    url: 'https://abc-def.lhr.life',
    make: (opts) => createSshTunnel({ sshBin: 'fake-ssh', port: 1, ...opts }),
  },
  {
    name: 'serveo',
    timeoutMs: 30000,
    url: 'https://abc-def.serveousercontent.com',
    make: (opts) => createServeoTunnel({ sshBin: 'fake-ssh', port: 1, ...opts }),
  },
];

for (const c of CASES) {
  test(`P1-3 ${c.name}：start gen1 → stop → start gen2 → 强触发 gen1 旧超时定时器 → 不杀 gen2 child、gen2 仍正常、不触发 onExit`, async () => {
    const clock = makeClock();
    const rec = makeSpawnRecorder();
    const exits = [];
    const inst = c.make({
      spawnImpl: rec.spawnImpl,
      setTimer: clock.setTimer.bind(clock),
      clearTimer: clock.clearTimer.bind(clock),
      startTimeoutMs: c.timeoutMs,
      onExit: (e) => exits.push(e),
    });
    // gen1
    const p1 = inst.start();
    await flush();
    assert.equal(rec.children.length, 1, 'gen1 应 spawn 出子进程');
    const timers1 = clock.pending();
    assert.equal(timers1.length, 1);
    assert.equal(timers1[0].ms, c.timeoutMs);
    const oldTimer = timers1[0];

    inst.stop();
    assert.equal(clock.pending().length, 0, 'stop() 必须 clearTimeout 启动定时器');
    const r1 = await p1;
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'stopped');
    const killsAfterStop = rec.killCalls.length;

    // gen2（新 child + 新超时定时器）
    const p2 = inst.start();
    await flush();
    assert.equal(rec.children.length, 2, 'gen2 应 spawn 新 child');
    const child2 = rec.children[1];
    const newTimer = clock.pending()[0];
    assert.ok(newTimer && newTimer !== oldTimer, 'gen2 应有自己的超时定时器');

    // 强行触发 gen1 的旧超时回调（即使 timer 没被清，也必须靠 generation 挡住）
    oldTimer.cleared = false;
    oldTimer.fn();
    await flush();
    assert.equal(rec.killCalls.length, killsAfterStop, '旧定时器不得 kill gen2 的 child');
    assert.equal(child2.exitCode, null, 'gen2 child 必须还活着');
    assert.equal(exits.length, 0, '旧代不得触发 onExit/重连');
    assert.equal(inst.isRunning(), true, 'gen2 仍在运行');

    // gen2 正常拿到 URL 并 settle 成功
    let settled2 = false;
    p2.then(() => { settled2 = true; });
    child2.stdout.emit('data', Buffer.from(`Forwarding ${c.url}`));
    const r2 = await p2;
    assert.equal(settled2, true);
    assert.equal(r2.ok, true);
    assert.equal(r2.url, c.url);
    assert.equal(inst.isRunning(), true);
    assert.equal(inst.status().url, c.url);
    assert.equal(rec.killCalls.length, killsAfterStop, 'gen2 成功路径不应额外 kill');
    assert.equal(exits.length, 0);
    assert.equal(clock.pending().length, 0, 'settle 后 gen2 超时定时器已清');
  });

  test(`P1-3 ${c.name}：启动超时正常触发一次，收掉子进程并 settle`, async () => {
    const clock = makeClock();
    const rec = makeSpawnRecorder();
    const inst = c.make({
      spawnImpl: rec.spawnImpl,
      setTimer: clock.setTimer.bind(clock),
      clearTimer: clock.clearTimer.bind(clock),
      startTimeoutMs: c.timeoutMs,
    });
    const p = inst.start();
    await flush();
    assert.equal(rec.children.length, 1);
    const timer = clock.pending()[0];
    assert.ok(timer);
    clock.run(timer);
    const r = await p;
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'timeout');
    assert.equal(rec.killCalls.length, 1, '超时应 killChild 一次');
    assert.deepEqual(rec.killCalls[0].args.slice(0, 2), ['/PID', String(rec.children[0].pid)]);
    assert.equal(clock.pending().length, 0, 'settle 后定时器已清理');
    assert.equal(inst.isRunning(), false);
  });

  test(`P1-3 ${c.name}：连续 start/stop 不串代（旧 child 事件/旧定时器不影响新一代）`, async () => {
    const clock = makeClock();
    const rec = makeSpawnRecorder();
    const exits = [];
    const inst = c.make({
      spawnImpl: rec.spawnImpl,
      setTimer: clock.setTimer.bind(clock),
      clearTimer: clock.clearTimer.bind(clock),
      startTimeoutMs: c.timeoutMs,
      onExit: (e) => exits.push(e),
    });
    const p1 = inst.start();
    await flush();
    const oldChild = rec.children[0];
    const oldTimer = clock.pending()[0];
    inst.stop();
    assert.equal((await p1).reason, 'stopped');

    const p2 = inst.start();
    await flush();
    assert.equal(rec.children.length, 2);
    const newChild = rec.children[1];
    const newTimer = clock.pending()[0];
    assert.ok(newTimer && newTimer !== oldTimer, '应有新一代的超时定时器');

    // 旧代定时器强行触发：不能杀新 child
    oldTimer.cleared = false;
    oldTimer.fn();
    await flush();
    assert.equal(newChild.exitCode, null, '新一代 child 不能被旧定时器杀掉');
    assert.equal(rec.killCalls.length, 1, '只有 stop 时那一次 taskkill');

    // 旧 child 发 URL / exit：不能写回新一代状态、不能触发 onExit
    oldChild.stdout.emit('data', Buffer.from(c.url));
    oldChild.exitCode = 1;
    oldChild.emit('exit', 1);
    await flush();
    assert.equal(inst.status().url, '', '旧 child 的 URL 不应写进新一代');
    assert.equal(exits.length, 0, '旧 child 的 exit 不应触发重连回调');
    assert.equal(inst.isRunning(), true, '新一代仍在运行');

    // 新 child 正常给出 URL
    let settled2 = false;
    p2.then(() => { settled2 = true; });
    newChild.stdout.emit('data', Buffer.from(`Forwarding ${c.url}`));
    const r2 = await p2;
    assert.equal(settled2, true);
    assert.equal(r2.ok, true);
    assert.equal(r2.url, c.url);
    assert.equal(clock.pending().length, 0, '成功后清理启动超时定时器');
    assert.equal(inst.status().url, c.url);
  });
}
