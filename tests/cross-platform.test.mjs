// 0.12.0：跨平台兼容（node/cloudflared 自动探测、跨平台结束进程）与公开包元数据卫生。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { findNodeBin, findTunnelBin, killPidForPlatform } from '../src/channels.js';
import { createTunnel } from '../server/tunnel.js';
import { createSshTunnel } from '../server/ssh-tunnel.js';
import { createServeoTunnel } from '../server/serveo-tunnel.js';
import { createSessionsApi } from '../src/sessions.js';

const ROOT = process.cwd();
const ROOT_NORM = path.resolve(ROOT);

const makeExists = (set) => (p) => set.has(String(p));
const noExists = () => false;

test('findNodeBin：Windows 常见安装路径（ProgramFiles / LOCALAPPDATA）', () => {
  const pfPath = 'D:\\Program Files\\nodejs\\node.exe';
  const r1 = findNodeBin({
    platform: 'win32',
    env: { ProgramFiles: 'D:\\Program Files' },
    existsSync: makeExists(new Set([pfPath])),
  });
  assert.equal(r1, pfPath);

  const ladPath = 'D:\\Users\\demo\\AppData\\Local\\Programs\\nodejs\\node.exe';
  const r2 = findNodeBin({
    platform: 'win32',
    env: { LOCALAPPDATA: 'D:\\Users\\demo\\AppData\\Local' },
    existsSync: makeExists(new Set([ladPath])),
  });
  assert.equal(r2, ladPath);
});

test('findNodeBin：macOS / Linux 常见路径', () => {
  assert.equal(
    findNodeBin({ platform: 'darwin', env: {}, execPath: '/Applications/Electron', existsSync: makeExists(new Set(['/opt/homebrew/bin/node'])) }),
    '/opt/homebrew/bin/node',
  );
  assert.equal(
    findNodeBin({ platform: 'linux', env: {}, execPath: '/usr/bin/electron', existsSync: makeExists(new Set(['/usr/local/bin/node'])) }),
    '/usr/local/bin/node',
  );
  assert.equal(
    findNodeBin({ platform: 'linux', env: {}, execPath: '/usr/bin/electron', existsSync: makeExists(new Set(['/usr/bin/node'])) }),
    '/usr/bin/node',
  );
});

test('findNodeBin：cfg.nodeBin 优先于环境变量和 PATH', () => {
  const cfg = 'X:\\custom\\node.exe';
  const r = findNodeBin({
    cfgNodeBin: cfg,
    platform: 'win32',
    env: { DSH_SHORE_NODE_BIN: 'Y:\\env\\node.exe', NODE_BIN: 'Z:\\nodebin\\node.exe', PATH: 'Z:\\pathdir' },
    existsSync: makeExists(new Set([cfg, 'Y:\\env\\node.exe', 'Z:\\nodebin\\node.exe', 'Z:\\pathdir\\node.exe'])),
  });
  assert.equal(r, cfg);

  // cfg 不存在 → 回退 env（DSH_SHORE_NODE_BIN 优先 NODE_BIN）
  const r2 = findNodeBin({
    cfgNodeBin: 'X:\\missing\\node.exe',
    platform: 'win32',
    env: { DSH_SHORE_NODE_BIN: 'Y:\\env\\node.exe', NODE_BIN: 'Z:\\nodebin\\node.exe' },
    existsSync: makeExists(new Set(['Y:\\env\\node.exe', 'Z:\\nodebin\\node.exe'])),
  });
  assert.equal(r2, 'Y:\\env\\node.exe');
  const r3 = findNodeBin({
    platform: 'win32',
    env: { NODE_BIN: 'Z:\\nodebin\\node.exe' },
    existsSync: makeExists(new Set(['Z:\\nodebin\\node.exe'])),
  });
  assert.equal(r3, 'Z:\\nodebin\\node.exe');
});

test('findNodeBin：execPath 仅在 basename 为 node/node.exe 时采用；PATH 命中返回绝对路径', () => {
  assert.equal(
    findNodeBin({
      platform: 'win32',
      env: {},
      execPath: 'D:\\Program Files\\nodejs\\node.exe',
      existsSync: makeExists(new Set(['D:\\Program Files\\nodejs\\node.exe'])),
    }),
    'D:\\Program Files\\nodejs\\node.exe',
  );
  // Electron 等非 node 的 execPath 跳过
  assert.equal(
    findNodeBin({
      platform: 'win32',
      env: {},
      execPath: 'D:\\Apps\\Harness\\DeepSeek Harness.exe',
      existsSync: makeExists(new Set(['D:\\Apps\\Harness\\DeepSeek Harness.exe'])),
    }),
    '',
  );
  // PATH 逐目录查找（Windows 用 ; 与 .exe）
  const rWin = findNodeBin({
    platform: 'win32',
    env: { PATH: 'D:\\nope;D:\\tools;D:\\nodejs' },
    existsSync: makeExists(new Set(['D:\\nodejs\\node.exe'])),
  });
  assert.equal(rWin, 'D:\\nodejs\\node.exe');
  // 非 Windows 用 : 与 node
  const rLinux = findNodeBin({
    platform: 'linux',
    env: { PATH: '/missing:/opt/node/bin' },
    existsSync: makeExists(new Set(['/opt/node/bin/node'])),
  });
  assert.equal(rLinux, '/opt/node/bin/node');
});

test('findNodeBin：全部找不到返回空字符串', () => {
  assert.equal(findNodeBin({ platform: 'win32', env: {}, execPath: '/x/electron', existsSync: noExists }), '');
  assert.equal(findNodeBin({ platform: 'linux', env: {}, execPath: '/x/electron', existsSync: noExists }), '');
  assert.equal(findNodeBin({ platform: 'darwin', env: {}, execPath: '/x/electron', existsSync: noExists }), '');
});

test('findTunnelBin：配置优先 → pluginDir/bin → PATH → 空', () => {
  assert.equal(
    findTunnelBin({ cfgTunnelBin: '/custom/cloudflared', pluginDir: '/p', platform: 'linux', existsSync: makeExists(new Set(['/p/bin/cloudflared'])) }),
    '/custom/cloudflared',
  );
  assert.equal(
    findTunnelBin({ pluginDir: '/p', platform: 'linux', existsSync: makeExists(new Set(['/p/bin/cloudflared'])) }),
    '/p/bin/cloudflared',
  );
  assert.equal(
    findTunnelBin({ pluginDir: 'D:\\p', platform: 'win32', env: { PATH: 'D:\\tools' }, existsSync: makeExists(new Set(['D:\\p\\bin\\cloudflared.exe'])) }),
    'D:\\p\\bin\\cloudflared.exe',
  );
  assert.equal(
    findTunnelBin({ pluginDir: '/p', platform: 'linux', env: { PATH: '/usr/bin:/usr/local/bin' }, existsSync: makeExists(new Set(['/usr/local/bin/cloudflared'])) }),
    '/usr/local/bin/cloudflared',
  );
  assert.equal(
    findTunnelBin({ pluginDir: 'D:\\p', platform: 'win32', env: { PATH: 'D:\\tools;D:\\bin' }, existsSync: makeExists(new Set(['D:\\bin\\cloudflared.exe'])) }),
    'D:\\bin\\cloudflared.exe',
  );
  assert.equal(findTunnelBin({ pluginDir: '/p', platform: 'linux', env: { PATH: '/usr/bin' }, existsSync: noExists }), '');
});

test('killPidForPlatform：非 Windows 用 process.kill，不调用 taskkill；Windows 用 taskkill /T /F', () => {
  const spawned = [];
  const killed = [];
  const spawnImpl = (cmd, args) => { spawned.push({ cmd, args }); return {}; };
  const killImpl = (pid, sig) => { killed.push({ pid, sig }); };

  assert.equal(killPidForPlatform(1234, 'SIGTERM', { platform: 'linux', spawnImpl, killImpl }), true);
  assert.deepEqual(killed, [{ pid: 1234, sig: 'SIGTERM' }]);
  assert.equal(spawned.length, 0, 'linux 不得调用 taskkill');

  assert.equal(killPidForPlatform(99, 'SIGKILL', { platform: 'darwin', spawnImpl, killImpl }), true);
  assert.deepEqual(killed.at(-1), { pid: 99, sig: 'SIGKILL' });
  assert.equal(spawned.length, 0, 'darwin 不得调用 taskkill');

  assert.equal(killPidForPlatform(4321, 'SIGTERM', { platform: 'win32', spawnImpl, killImpl }), true);
  assert.deepEqual(spawned, [{ cmd: 'taskkill', args: ['/PID', '4321', '/T', '/F'] }]);
  assert.equal(killed.length, 2, 'win32 走 taskkill，不再 process.kill');

  // killImpl 抛错时返回 false
  assert.equal(killPidForPlatform(1, 'SIGTERM', { platform: 'linux', spawnImpl, killImpl: () => { throw new Error('ESRCH'); } }), false);
  assert.equal(killPidForPlatform(0, 'SIGTERM', { platform: 'linux', spawnImpl, killImpl: () => { throw new Error('ESRCH'); } }), false);
});

function makeFakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (sig) => { child.kills = [...(child.kills || []), sig]; child.exitCode = 1; };
  return child;
}

test('隧道 stop：模拟 platform=linux 走 child.kill，不 spawn taskkill', async () => {
  const spawnCalls = [];
  const children = [];
  const child = makeFakeChild(50001);
  function spawnImpl(cmd, args) {
    spawnCalls.push({ cmd, args });
    if (cmd === 'taskkill') return { pid: 1, on() {} };
    children.push(child);
    return child;
  }
  const cases = [
    createTunnel({ binPath: process.execPath, targetPort: 1, proxyFactory: async () => null, platform: 'linux', spawnImpl, setTimer: () => ({ unref() {} }), clearTimer: () => {} }),
    createSshTunnel({ sshBin: 'ssh', port: 1, platform: 'linux', spawnImpl, setTimer: () => ({ unref() {} }), clearTimer: () => {} }),
    createServeoTunnel({ sshBin: 'ssh', port: 1, platform: 'linux', spawnImpl, setTimer: () => ({ unref() {} }), clearTimer: () => {} }),
  ];
  for (const inst of cases) {
    const p = inst.start();
    // 等 spawn 真正发生（cloudflared 的代理 factory 是异步的）再 stop
    await new Promise((r) => setImmediate(r));
    inst.stop();
    await p;
  }
  assert.equal(spawnCalls.some((c) => c.cmd === 'taskkill'), false, 'linux 上 stop 不得调用 taskkill');
  assert.ok((child.kills || []).length >= 1, '非 Windows stop 应调 child.kill(SIGTERM)');
  assert.ok(child.kills.every((s) => s === 'SIGTERM'));
});

test('createSession：newSessionCwd 为空时不传 cwd；有值时传 cwd', async () => {
  const calls = [];
  const ctx = {
    sessionController: { create: async (req) => { calls.push(req); return { sessionId: 's1' }; } },
    sessionQuery: {},
  };
  const log = { info() {}, debug() {}, error() {} };
  const apiEmpty = createSessionsApi({ ctx, cfg: { newSessionCwd: '' }, mobileSent: new Set(), rememberMobileSent() {}, log });
  await apiEmpty.createSession();
  assert.deepEqual(calls[0], {});
  const apiSet = createSessionsApi({ ctx, cfg: { newSessionCwd: '  /work/demo  ' }, mobileSent: new Set(), rememberMobileSent() {}, log });
  await apiSet.createSession();
  assert.deepEqual(calls[1], { cwd: '/work/demo' });
});

test('公开配置与包元数据：去个人化、版本 0.12.1、files 不含 tests/docs/scripts/bin', () => {
  const yml = fs.readFileSync(path.join(ROOT_NORM, 'cordis.patch.yml'), 'utf8');
  assert.match(yml, /newSessionCwd: ''/);
  assert.match(yml, /workspaceRoots: \[\]/);
  assert.match(yml, /nodeBin: ''/);
  assert.match(yml, /debug: false/);
  assert.equal(yml.includes('Users'), false);
  assert.equal(yml.includes('Program Files'), false);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_NORM, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.12.1');
  assert.equal(Object.prototype.hasOwnProperty.call(pkg, 'private'), false);
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.repository.url, 'https://github.com/Lh1314-China/dsh-shore.git');
  assert.equal(pkg.homepage, 'https://github.com/Lh1314-China/dsh-shore#readme');
  assert.equal(pkg.bugs.url, 'https://github.com/Lh1314-China/dsh-shore/issues');
  for (const bad of ['tests', 'docs', 'scripts', 'bin']) {
    assert.equal(pkg.files.some((f) => f === bad || f.startsWith(bad + '/')), false, `files 不应包含 ${bad}`);
  }
  const idx = fs.readFileSync(path.join(ROOT_NORM, 'index.js'), 'utf8');
  assert.match(idx, /nodeBin: ''/);
  const lanProxy = fs.readFileSync(path.join(ROOT_NORM, 'server', 'lan-proxy.js'), 'utf8');
  assert.equal(/taskkill/.test(lanProxy), false, 'lan-proxy 不直接调用 taskkill（跨平台由 channels killPidForPlatform 处理）');
  const app = fs.readFileSync(path.join(ROOT_NORM, 'public', 'app.js'), 'utf8');
  assert.match(app, /未配置 workspaceRoots/);
});
