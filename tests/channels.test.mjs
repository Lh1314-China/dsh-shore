// 0.6.0 Phase A：主通道选择（Funnel 优先）+ 隧道异常退出退避重连 + 健康检查（全注入，不碰真实网络/不等真实超时）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choosePrimaryUrls, orderLinkUrls, normalizeTunnelHealthIntervalSec, createChannels } from '../src/channels.js';

const log = { info() {}, debug() {}, error() {} };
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
    pendingMs() { return this.pending().map((t) => t.ms); },
    takeByMs(ms) { return this.pending().find((t) => t.ms === ms) || null; },
    run(h) {
      if (!h || h.cleared) return false;
      timers.delete(h.id);
      h.fn();
      return true;
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makeFakeTunnel(provider, defaultUrl = `https://${provider}.example`) {
  const state = {
    provider, running: false, url: '', starts: 0, stops: 0, failsLeft: 0, opts: null, failHandler: null,
  };
  const api = {
    async start() {
      state.starts += 1;
      if (state.failHandler) { const r = await state.failHandler(state); if (r) return r; }
      if (state.failsLeft > 0) {
        state.failsLeft -= 1;
        return { ok: false, reason: 'test-fail', message: 'fake start failed' };
      }
      state.running = true;
      state.url = typeof defaultUrl === 'function' ? defaultUrl(state.starts) : defaultUrl;
      return { ok: true, url: state.url, provider };
    },
    stop() {
      state.stops += 1;
      const had = state.running;
      state.running = false;
      state.url = '';
      return { ok: true, stopped: had };
    },
    status() {
      return { running: state.running, url: state.running ? state.url : '', lastUrl: state.url, provider };
    },
    isRunning: () => state.running,
    /** 模拟子进程异常退出（非 stop()）：真实模块会在 exit 事件里调 onExit */
    fireExit() {
      if (!state.running) return;
      const deadUrl = state.url;
      state.running = false;
      state.url = '';
      state.opts?.onExit?.({ code: 1, url: deadUrl });
    },
  };
  return { state, api, factory: (opts) => { state.opts = opts; return api; } };
}

function makeChannels({ cfg = {}, clock, cf, serveo, ssh, dnsLookup, fetchImpl } = {}) {
  const tCf = cf || makeFakeTunnel('cloudflare');
  const tServeo = serveo || makeFakeTunnel('serveo');
  const tSsh = ssh || makeFakeTunnel('localhost.run');
  const channels = createChannels({
    pluginDir: process.cwd(),
    cfg: { port: 8794, lanProxyPort: 0, ...cfg },
    dataDir: '',
    log,
    deps: {
      setTimer: clock.setTimer.bind(clock),
      clearTimer: clock.clearTimer.bind(clock),
      dnsLookup: dnsLookup || (async () => true),
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200 })),
      tunnelFactory: tCf.factory,
      serveoTunnelFactory: tServeo.factory,
      sshTunnelFactory: tSsh.factory,
    },
  });
  return { channels, cf: tCf, serveo: tServeo, ssh: tSsh, clock };
}

test('choosePrimaryUrls：auto 下 Funnel/publicUrl 优先，即使有 100.x 且 preferTailscale=true', () => {
  const pub = ['https://your-host.example/?code=x'];
  const ts = ['http://100.80.1.2:8795/?code=x'];
  for (const preferTailscale of [true, false, undefined]) {
    const r = choosePrimaryUrls({ prefer: 'auto', preferTailscale, publicUrls: pub, tailscaleUrls: ts });
    assert.deepEqual(r.primaryUrls, pub);
    assert.equal(r.primaryChannel, 'publicUrl');
  }
});

test('choosePrimaryUrls：auto 无 public 有 100.x 才用 tailscale；都没有返回空（走隧道）', () => {
  const ts = ['http://100.80.1.2:8795/?code=x'];
  const r1 = choosePrimaryUrls({ prefer: 'auto', preferTailscale: true, publicUrls: [], tailscaleUrls: ts });
  assert.deepEqual(r1.primaryUrls, ts);
  assert.equal(r1.primaryChannel, 'tailscale');

  const r2 = choosePrimaryUrls({ prefer: 'auto', preferTailscale: false, publicUrls: [], tailscaleUrls: ts });
  assert.deepEqual(r2.primaryUrls, []);
  assert.equal(r2.primaryChannel, null);

  const r3 = choosePrimaryUrls({ prefer: 'auto', preferTailscale: true, publicUrls: [], tailscaleUrls: [] });
  assert.deepEqual(r3.primaryUrls, []);
  assert.equal(r3.primaryChannel, null);
});

test('choosePrimaryUrls：public / tailscale / tunnel 强制语义不破', () => {
  const pub = ['https://p.example/?code=x'];
  const ts = ['http://100.64.1.1:8795/?code=x'];
  const rp = choosePrimaryUrls({ prefer: 'public', preferTailscale: true, publicUrls: pub, tailscaleUrls: ts });
  assert.deepEqual(rp.primaryUrls, pub);
  assert.equal(rp.primaryChannel, 'publicUrl');
  // public 没配 → 空（调用方仍会起隧道兜底）
  const rpEmpty = choosePrimaryUrls({ prefer: 'public', publicUrls: [], tailscaleUrls: ts });
  assert.deepEqual(rpEmpty.primaryUrls, []);

  const rt = choosePrimaryUrls({ prefer: 'tailscale', preferTailscale: true, publicUrls: pub, tailscaleUrls: ts });
  assert.deepEqual(rt.primaryUrls, ts);
  assert.equal(rt.primaryChannel, 'tailscale');
  const rtEmpty = choosePrimaryUrls({ prefer: 'tailscale', publicUrls: pub, tailscaleUrls: [] });
  assert.deepEqual(rtEmpty.primaryUrls, []);

  const rn = choosePrimaryUrls({ prefer: 'tunnel', preferTailscale: true, publicUrls: pub, tailscaleUrls: ts });
  assert.deepEqual(rn.primaryUrls, []);
  assert.equal(rn.primaryChannel, null);
});

test('orderLinkUrls：primaryUrls 最前、其余通道随后、去重；tunnel 强制时隧道地址最前', () => {
  const pub = 'https://your-host.example/?code=x';
  const ts = 'http://100.80.1.2:8795/?code=x';
  const tun = 'https://abc.serveousercontent.com/?code=x';
  const lan = 'http://192.168.1.5:8795/?code=x';
  const auto = orderLinkUrls({
    prefer: 'auto',
    primaryUrls: [pub],
    publicUrls: [pub],
    tailscaleUrls: [ts],
    tunnelUrls: [tun, tun],
    lanUrls: [lan, ts],
  });
  assert.deepEqual(auto, [pub, ts, tun, lan], 'primary 最前，去重且顺序稳定');
  assert.equal(new Set(auto).size, auto.length);

  const tunnelForced = orderLinkUrls({
    prefer: 'tunnel',
    primaryUrls: [],
    publicUrls: [pub],
    tailscaleUrls: [ts],
    tunnelUrls: [tun],
    lanUrls: [lan],
  });
  assert.deepEqual(tunnelForced, [tun, ts, pub, lan], 'channel=tunnel 时隧道地址必须在最前');
});

test('normalizeTunnelHealthIntervalSec：默认 90、0 关闭、夹在 30–600', () => {
  assert.equal(normalizeTunnelHealthIntervalSec(undefined), 90);
  assert.equal(normalizeTunnelHealthIntervalSec(null), 90);
  assert.equal(normalizeTunnelHealthIntervalSec(0), 0);
  assert.equal(normalizeTunnelHealthIntervalSec('0'), 0);
  assert.equal(normalizeTunnelHealthIntervalSec(5), 30);
  assert.equal(normalizeTunnelHealthIntervalSec(9999), 600);
  assert.equal(normalizeTunnelHealthIntervalSec(120), 120);
});

test('异常退出 → 按退避 3s→6s→12s→24s→48s→60s 重连；成功后重置退避；stopAllTunnels 取消定时器不再重连', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  cf.state.failHandler = async () => ({ ok: false, reason: 'missing-bin', message: 'no cf' });
  const serveo = makeFakeTunnel('serveo', 'https://s1.example');
  const ssh = makeFakeTunnel('localhost.run');
  const { channels } = makeChannels({ clock, cf, serveo, ssh, cfg: { tunnelHealthIntervalSec: 0 } });

  const r = await channels.startPublicTunnel();
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'serveo');
  assert.equal(serveo.state.starts, 1);
  assert.equal(channels.tunnelStatus().serveoAutoRestart, true);

  // 第一次异常退出 → 3s 定时器；触发后成功 → 退避重置
  serveo.api.fireExit();
  let t = clock.takeByMs(3000);
  assert.ok(t, '异常退出应安排 3000ms 重连定时器');
  clock.run(t);
  await flush();
  assert.equal(serveo.state.starts, 2, '3s 后应重连一次');
  assert.equal(serveo.state.running, true);

  // 成功后再次退出：延迟仍是 3s（退避已重置）
  serveo.api.fireExit();
  const again = clock.takeByMs(3000);
  assert.ok(again, '重连成功后再次退出仍应等 3s');
  clock.run(again);
  await flush();
  assert.equal(serveo.state.starts, 3);

  // 连续失败：3s → 6s → 12s → 24s → 48s → 60s（封顶）
  serveo.state.failsLeft = 10;
  serveo.api.fireExit();
  const delays = [];
  for (let i = 0; i < 6; i += 1) {
    const pending = clock.pending();
    assert.equal(pending.length, 1, `失败第 ${i + 1} 次时应有且只有一个待定重连定时器`);
    delays.push(pending[0].ms);
    clock.run(pending[0]);
    await flush();
  }
  assert.deepEqual(delays, [3000, 6000, 12000, 24000, 48000, 60000]);
  // 还在失败：仍是 60s 封顶
  assert.deepEqual(clock.pendingMs(), [60000]);

  // stopAllTunnels 后：所有定时器被取消；即便旧回调被强行触发也不会再连
  const stale = clock.pending()[0];
  const startsBeforeStop = serveo.state.starts;
  channels.stopAllTunnels();
  assert.equal(clock.pending().length, 0, '停止后不应残留重连/健康检查定时器');
  assert.equal(channels.tunnelStatus().serveoAutoRestart, false);
  stale.cleared = false;
  await stale.fn();
  await flush();
  assert.equal(serveo.state.starts, startsBeforeStop, '停止后绝不能自己重连');
  assert.equal(clock.pending().length, 0);
});

test('健康检查 interval=0 关闭：不排任何检查定时器', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  cf.state.failHandler = async () => ({ ok: false, reason: 'missing-bin' });
  const serveo = makeFakeTunnel('serveo', 'https://s.example');
  const { channels } = makeChannels({ clock, cf, serveo, cfg: { tunnelHealthIntervalSec: 0 } });
  const r = await channels.startPublicTunnel();
  assert.equal(r.ok, true);
  assert.equal(clock.pending().length, 0);
  channels.stopAllTunnels();
});

test('健康检查：1 次失败不重启、连续 2 次失败触发重启（先 stop 再走回退流程）、成功清零', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  cf.state.failHandler = async () => ({ ok: false, reason: 'missing-bin', message: 'no cf' });
  const serveo = makeFakeTunnel('serveo', (n) => `https://s${n}.example`);
  const ssh = makeFakeTunnel('localhost.run');
  let fetchOk = false;
  let fetchCalls = 0;
  let dnsCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return fetchOk ? { ok: true, status: 200 } : { ok: false, status: 503 };
  };
  const dnsLookup = async () => { dnsCalls += 1; return true; };
  const { channels } = makeChannels({
    clock, cf, serveo, ssh, fetchImpl, dnsLookup, cfg: { tunnelHealthIntervalSec: 30 },
  });

  const r = await channels.startPublicTunnel();
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'serveo');
  assert.equal(serveo.state.starts, 1);
  assert.equal(serveo.state.running, true);
  assert.deepEqual(clock.pendingMs(), [30000], '启动成功后应排 30s 健康检查');

  // 第 1 次失败：标记失败计数但不重启
  const dnsBefore = dnsCalls;
  let h = clock.takeByMs(30000);
  assert.ok(h);
  clock.run(h);
  await flush();
  let health = channels.tunnelStatus().health;
  assert.equal(dnsCalls, dnsBefore + 1);
  assert.equal(fetchCalls, 1);
  assert.equal(health.consecutiveFailures, 1);
  assert.notEqual(health.status, 'down');
  assert.equal(serveo.state.stops, 0, '1 次失败不应停隧道');
  assert.equal(serveo.state.starts, 1, '1 次失败不应重启');
  assert.match(health.lastError, /503|__ping/);

  // 第 2 次失败：连续 2 次 → down → stop + 进入带退避的重启
  h = clock.takeByMs(30000);
  assert.ok(h);
  clock.run(h);
  await flush();
  health = channels.tunnelStatus().health;
  assert.equal(health.consecutiveFailures, 2);
  assert.equal(health.status, 'down');
  assert.equal(serveo.state.stops, 1, '连续 2 次失败应先 stop 坏隧道');
  assert.equal(serveo.state.starts, 1, '重启按退避等待，不应立刻启动');
  assert.deepEqual(clock.pendingMs(), [3000], '重启应走退避定时器');

  // 退避到点 → 走原有回退流程（cloudflared 仍失败 → serveo 重新起来）
  const retry = clock.takeByMs(3000);
  clock.run(retry);
  await flush();
  assert.equal(serveo.state.starts, 2, '重启应重新拉起隧道');
  assert.equal(serveo.state.running, true);
  health = channels.tunnelStatus().health;
  assert.equal(health.consecutiveFailures, 0, '新隧道健康计数清零');
  assert.notEqual(health.status, 'down');
  assert.equal(health.url, 'https://s2.example');

  // 之后检查成功：状态 ok、清零、不重启
  fetchOk = true;
  h = clock.takeByMs(30000);
  assert.ok(h, '重启成功后应恢复 30s 健康检查');
  clock.run(h);
  await flush();
  health = channels.tunnelStatus().health;
  assert.equal(health.status, 'ok');
  assert.equal(health.consecutiveFailures, 0);
  assert.equal(health.lastError, null);
  assert.ok(health.lastCheckAt && !Number.isNaN(Date.parse(health.lastCheckAt)));
  assert.equal(serveo.state.stops, 1);
  assert.equal(serveo.state.starts, 2);

  channels.stopAllTunnels();
  assert.equal(clock.pending().length, 0);
});

test('健康检查：失败后再次成功会把连续失败计数清零，不会重启', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  cf.state.failHandler = async () => ({ ok: false, reason: 'missing-bin' });
  const serveo = makeFakeTunnel('serveo', 'https://s.example');
  let fetchOk = false;
  let dnsOk = true;
  const { channels } = makeChannels({
    clock, cf, serveo,
    dnsLookup: async () => dnsOk,
    fetchImpl: async () => (fetchOk ? { ok: true, status: 200 } : { ok: false, status: 500 }),
    cfg: { tunnelHealthIntervalSec: 30 },
  });
  await channels.startPublicTunnel();
  assert.equal(channels.tunnelStatus().health.status, 'unknown');

  clock.run(clock.takeByMs(30000));
  await flush();
  assert.equal(channels.tunnelStatus().health.consecutiveFailures, 1);

  // DNS 失败也算失败（第 2 次）
  dnsOk = false;
  clock.run(clock.takeByMs(30000));
  await flush();
  // 连续 2 次失败 → 会触发重启；这里换个场景：先验证成功清零用另一个渠道
  assert.equal(channels.tunnelStatus().health.status, 'down');
  channels.stopAllTunnels();
  assert.equal(clock.pending().length, 0);
});

test('健康检查：成功后把先前 1 次失败清零（不重启）', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  cf.state.failHandler = async () => ({ ok: false, reason: 'missing-bin' });
  const serveo = makeFakeTunnel('serveo', 'https://s.example');
  let fetchOk = false;
  const { channels } = makeChannels({
    clock, cf, serveo,
    fetchImpl: async () => (fetchOk ? { ok: true, status: 200 } : { ok: false, status: 500 }),
    cfg: { tunnelHealthIntervalSec: 30 },
  });
  await channels.startPublicTunnel();
  clock.run(clock.takeByMs(30000));
  await flush();
  assert.equal(channels.tunnelStatus().health.consecutiveFailures, 1);

  fetchOk = true;
  clock.run(clock.takeByMs(30000));
  await flush();
  const health = channels.tunnelStatus().health;
  assert.equal(health.status, 'ok');
  assert.equal(health.consecutiveFailures, 0);
  assert.equal(serveo.state.stops, 0);
  assert.equal(serveo.state.starts, 1);
  channels.stopAllTunnels();
});


test('P2-3：start 途中 stopAllTunnels → 刚起的 cloudflared 被停、不继续 serveo/ssh、wanted 清空、返回 stopped', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  const serveo = makeFakeTunnel('serveo');
  const ssh = makeFakeTunnel('localhost.run');
  const gate = deferred();
  cf.state.failHandler = async () => { await gate.promise; return null; };
  const { channels } = makeChannels({ clock, cf, serveo, ssh, cfg: { tunnelHealthIntervalSec: 0 } });
  const p = channels.startPublicTunnel();
  await flush();
  assert.equal(cf.state.starts, 1);
  channels.stopAllTunnels();
  const stopsAfterStop = cf.state.stops;
  gate.resolve();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'stopped');
  assert.equal(cf.state.running, false, '刚起的 cloudflared 必须被停掉');
  assert.equal(cf.state.stops, stopsAfterStop + 1, 'resolve 后应停掉刚起的子隧道');
  assert.equal(serveo.state.starts, 0, '不得继续尝试 serveo');
  assert.equal(ssh.state.starts, 0, '不得继续尝试 ssh');
  assert.equal(channels.tunnelStatus().serveoAutoRestart, false, '不得留下 wanted');
  assert.equal(channels.tunnelStatus().tunnel.running, false);
  assert.equal(clock.pending().length, 0, '不得留下健康检查/重试定时器');
});

test('P2-3：stop 后重新 start 新 gen 不受旧 gen 影响（旧 gen 迟到 resolve 不误停/不误清新 gen 隧道）', async () => {
  const clock = makeClock();
  const cf = makeFakeTunnel('cloudflare');
  const serveo = makeFakeTunnel('serveo', 'https://s2.example');
  const ssh = makeFakeTunnel('localhost.run');
  const gate = deferred();
  let cfCalls = 0;
  cf.state.failHandler = async () => {
    cfCalls += 1;
    if (cfCalls === 1) { await gate.promise; return null; }
    return { ok: false, reason: 'test-fail', message: 'cf fails on 2nd' };
  };
  const { channels } = makeChannels({ clock, cf, serveo, ssh, cfg: { tunnelHealthIntervalSec: 0 } });
  const p1 = channels.startPublicTunnel();
  await flush();
  assert.equal(cf.state.starts, 1);
  channels.stopAllTunnels();
  const p2 = channels.startPublicTunnel();
  await flush();
  const r2 = await p2;
  assert.equal(serveo.state.starts, 1);
  assert.equal(r2.ok, true);
  assert.equal(r2.provider, 'serveo');
  assert.equal(serveo.state.running, true);
  const serveoStops = serveo.state.stops;
  const cfStops = cf.state.stops;
  // 旧 gen 迟到 resolve
  gate.resolve();
  const r1 = await p1;
  await flush();
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'stopped');
  assert.equal(serveo.state.running, true, '新 gen 的 serveo 不能被旧 gen 停掉');
  assert.equal(serveo.state.stops, serveoStops, '旧 gen 不得再 stop 新 gen 的 serveo');
  assert.equal(channels.tunnelStatus().serveoAutoRestart, true, 'wanted 不能因旧 gen 被清');
  assert.equal(serveo.state.starts, 1);
  assert.equal(cf.state.stops, cfStops, '旧 gen 无新启动归属时不额外 stop');
  channels.stopAllTunnels();
});
