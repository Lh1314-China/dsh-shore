// 0.13.5 发布前审计 P1-2：跨平台 nodeBin 解析（不写死路径）+ 源码默认值检查
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNodeBin } from '../src/channels.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function fakeFs(paths) {
  const set = new Set(paths);
  return { existsSync: (p) => set.has(p), set };
}

test('resolveNodeBin：cfg.nodeBin 优先（存在时直接用）', () => {
  const { existsSync } = fakeFs(['/custom/node', '/usr/bin/node', process.execPath]);
  const r = resolveNodeBin({ cfgNodeBin: '/custom/node', execPath: process.execPath, env: {}, platform: 'linux', existsSync });
  assert.equal(r.bin, '/custom/node');
  assert.equal(r.source, 'cfg');
  assert.equal(r.found, true);
});

test('resolveNodeBin：execPath 仅在 basename 为 node/node.exe 时使用（避免 Electron）', () => {
  const { existsSync } = fakeFs(['/usr/bin/node', '/opt/app/electron', '/opt/app/electron.exe']);
  const ok = resolveNodeBin({ cfgNodeBin: '', execPath: '/usr/bin/node', env: {}, platform: 'linux', existsSync });
  assert.equal(ok.bin, '/usr/bin/node');
  assert.equal(ok.source, 'execPath');
  const electron = resolveNodeBin({
    cfgNodeBin: '',
    execPath: '/opt/app/electron',
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    existsSync,
  });
  assert.equal(electron.bin, '/usr/bin/node', 'Electron 可执行文件不能当 node 用，应走 PATH');
  assert.equal(electron.source, 'path');
});

test('resolveNodeBin：环境变量 DSH_SHORE_NODE_BIN / NODE_BIN 优先于 PATH', () => {
  const { existsSync } = fakeFs(['/env/node', '/bin/node2', '/usr/bin/node']);
  const dsh = resolveNodeBin({
    cfgNodeBin: '',
    execPath: '/opt/app/electron',
    env: { DSH_SHORE_NODE_BIN: '/env/node', NODE_BIN: '/bin/node2', PATH: '/usr/bin' },
    platform: 'linux',
    existsSync,
  });
  assert.equal(dsh.bin, '/env/node');
  assert.match(dsh.source, /^env:/);
  const nodeBin = resolveNodeBin({
    cfgNodeBin: '',
    execPath: '/opt/app/electron',
    env: { NODE_BIN: '/bin/node2', PATH: '/usr/bin' },
    platform: 'linux',
    existsSync,
  });
  assert.equal(nodeBin.bin, '/bin/node2');
  assert.match(nodeBin.source, /^env:/);
});

test('resolveNodeBin：PATH（Windows 用 node.exe）、平台常见路径（mac/linux/windows 环境变量）', () => {
  const linuxEnv = { PATH: '/usr/local/bin:/usr/bin' };
  const rLinux = resolveNodeBin({
    cfgNodeBin: '',
    execPath: '/opt/app/electron',
    env: linuxEnv,
    platform: 'linux',
    existsSync: fakeFs(['/usr/local/bin/node']).existsSync,
  });
  assert.equal(rLinux.bin, '/usr/local/bin/node');
  assert.equal(rLinux.source, 'path');

  const rMac = resolveNodeBin({
    cfgNodeBin: '',
    execPath: '/Applications/Electron.app/Contents/MacOS/Electron',
    env: { PATH: '/bin' },
    platform: 'darwin',
    existsSync: fakeFs(['/opt/homebrew/bin/node']).existsSync,
  });
  assert.equal(rMac.bin, '/opt/homebrew/bin/node');
  assert.equal(rMac.source, 'platform');

  const winEnv = { PATH: 'C:\\Windows\\System32', ProgramFiles: 'D:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
  const rWin = resolveNodeBin({
    cfgNodeBin: '',
    execPath: 'C:\\Program Files\\DSH\\DSH.exe',
    env: winEnv,
    platform: 'win32',
    existsSync: fakeFs(['D:\\Program Files\\nodejs\\node.exe']).existsSync,
  });
  assert.equal(rWin.bin, 'D:\\Program Files\\nodejs\\node.exe');
  assert.equal(rWin.source, 'platform');

  const rWinPath = resolveNodeBin({
    cfgNodeBin: '',
    execPath: 'C:\\Program Files\\DSH\\DSH.exe',
    env: { PATH: 'C:\\Tools;D:\\bin' },
    platform: 'win32',
    existsSync: fakeFs(['D:\\bin\\node.exe']).existsSync,
  });
  assert.equal(rWinPath.bin, 'D:\\bin\\node.exe');
  assert.equal(rWinPath.source, 'path');
});

test('resolveNodeBin：非 Windows 不出现 C:/Program Files 硬编码；无 nodeBin 时不崩（按平台兜底）', () => {
  for (const platform of ['linux', 'darwin']) {
    const r = resolveNodeBin({
      cfgNodeBin: '',
      execPath: '/app/electron',
      env: { PATH: '', ProgramFiles: 'C:\\Program Files' },
      platform,
      existsSync: () => false,
    });
    assert.equal(r.bin, 'node');
    assert.equal(r.source, 'fallback');
    assert.equal(r.found, false);
    for (const p of r.tried) {
      assert.equal(/C:\/Program Files/i.test(p), false, `非 Windows 不应尝试 Windows 路径: ${p}`);
      assert.equal(/C:\\Program Files/i.test(p), false);
    }
  }
  // 空配置 + 真实 existsSync 也不抛
  const real = resolveNodeBin({ cfgNodeBin: '', execPath: process.execPath });
  assert.equal(typeof real.bin, 'string');
  assert.ok(real.bin.length > 0);
});

test('P1-2 源码断言：index.js 默认 nodeBin/newSessionCwd 为通用空值，channels.js 无写死盘符路径', () => {
  const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(idx, /nodeBin:\s*''/);
  assert.equal(/nodeBin:\s*'C:\/Program Files/i.test(idx), false, 'index.js 默认 nodeBin 不能写死 Windows 路径');
  assert.match(idx, /newSessionCwd:\s*''/);
  assert.equal(/newSessionCwd:\s*'[A-Za-z]:\//.test(idx), false, 'newSessionCwd 默认不能指向本机路径');

  const channels = fs.readFileSync(path.join(ROOT, 'src', 'channels.js'), 'utf8');
  assert.equal(channels.includes("'C:/Program Files/nodejs/node.exe'"), false, 'channels.js 不能写死 node.exe 路径');
  assert.equal(channels.includes('C:/Windows/System32/OpenSSH/ssh.exe'), false, 'ssh 路径不能写死盘符');
  assert.match(channels, /process\.env\.SystemRoot/);
  assert.match(channels, /export function resolveNodeBin\(/);
  assert.match(channels, /process\.execPath/);
  assert.match(channels, /DSH_SHORE_NODE_BIN/);
  assert.match(channels, /NODE_BIN/);
  assert.match(channels, /LOCALAPPDATA/);
  assert.match(channels, /\/usr\/local\/bin\/node/);
  assert.match(channels, /\/opt\/homebrew\/bin\/node/);
});
