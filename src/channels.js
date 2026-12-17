/**
 * 出站通道：局域网反代（node.exe 独立进程）+ 公网隧道（cloudflared quick → serveo → localhost.run SSH）。
 * M1 保持「先不花钱的多通道回退」；M3 再做 provider 协调器重写。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn as cpSpawn } from 'node:child_process';
import { lookup, Resolver } from 'node:dns/promises';
import { createTunnel } from '../server/tunnel.js';
import { createSshTunnel } from '../server/ssh-tunnel.js';
import { createServeoTunnel } from '../server/serveo-tunnel.js';

/**
 * 主通道选择（纯函数，可单测）：
 *   prefer='public'    → publicUrls（没有则返回 []，由调用方走隧道兜底）
 *   prefer='tailscale' → tailscaleUrls（没有则返回 []，由调用方走隧道兜底）
 *   prefer='tunnel'    → []（直接起公网隧道）
 *   prefer='auto'      → 有 publicUrls 时优先 publicUrls（Funnel/固定反代，手机用着最省事；
 *                        即使有 100.x、即使 preferTailscale=true）；否则有 100.x 且 preferTailscale!==false
 *                        时用 tailscaleUrls；否则 []（起隧道）
 * 返回 primaryChannel：'publicUrl' | 'tailscale' | null。
 */
export function choosePrimaryUrls({ prefer = 'auto', preferTailscale = true, publicUrls = [], tailscaleUrls = [] } = {}) {
  const pub = Array.isArray(publicUrls) ? publicUrls.filter(Boolean) : [];
  const ts = Array.isArray(tailscaleUrls) ? tailscaleUrls.filter(Boolean) : [];
  const p = String(prefer || 'auto');
  if (p === 'public') return { primaryUrls: pub, primaryChannel: pub.length ? 'publicUrl' : null };
  if (p === 'tailscale') return { primaryUrls: ts, primaryChannel: ts.length ? 'tailscale' : null };
  if (p === 'tunnel') return { primaryUrls: [], primaryChannel: null };
  if (pub.length > 0) return { primaryUrls: pub, primaryChannel: 'publicUrl' };
  if (preferTailscale !== false && ts.length > 0) return { primaryUrls: ts, primaryChannel: 'tailscale' };
  return { primaryUrls: [], primaryChannel: null };
}

/**
 * 汇总 link 返回的 urls：primaryUrls 最前 → 其余可用通道（public/tailscale/tunnel）→ lanUrls，去重。
 * prefer='tunnel' 时把隧道地址顶到最前（保持原有强制语义）。
 */
export function orderLinkUrls({ prefer = 'auto', primaryUrls = [], publicUrls = [], tailscaleUrls = [], tunnelUrls = [], lanUrls = [] } = {}) {
  let urls = [...new Set([...primaryUrls, ...tailscaleUrls, ...publicUrls, ...tunnelUrls, ...lanUrls].filter(Boolean))];
  if (prefer === 'tunnel' && tunnelUrls.length > 0) urls = [...new Set([...tunnelUrls, ...urls].filter(Boolean))];
  return urls;
}

/**
 * 解析局域网反代用的 node 可执行文件（0.13.5 发布前审计 P1-2：跨平台，不写死路径）。
 * 优先级：
 *   1) cfg.nodeBin（显式配置，trim；文件存在才用）
 *   2) process.execPath（仅当 basename 是 node / node.exe，避免 Electron 等其他可执行文件）
 *   3) 环境变量 DSH_SHORE_NODE_BIN / NODE_BIN
 *   4) PATH 中的 node（Windows: node.exe）
 *   5) 平台常见路径（Windows 用 %ProgramFiles%/%LOCALAPPDATA% 环境变量拼；
 *      macOS /opt/homebrew/bin/node、/usr/local/bin/node；Linux /usr/bin/node、/usr/local/bin/node）
 *   6) 'node' 兜底（found=false，由调用方记日志/报告）
 * 返回 { bin, source, found, tried }；不抛错，便于单测。
 */
export function resolveNodeBin({
  cfgNodeBin = '',
  execPath = process.execPath,
  env = process.env,
  platform = process.platform,
  existsSync = fs.existsSync,
} = {}) {
  const isWin = platform === 'win32';
  const exeName = isWin ? 'node.exe' : 'node';
  const sep = isWin ? '\\' : '/';
  const isFile = (p) => {
    if (!p || typeof p !== 'string') return false;
    try { return Boolean(existsSync(p)); } catch { return false; }
  };
  const baseName = (p) => {
    const m = /[\\/]([^\\/]+)$/.exec(String(p || ''));
    return (m ? m[1] : String(p || '')).toLowerCase();
  };
  const tried = [];

  const tryCandidate = (value, source) => {
    const p = typeof value === 'string' ? value.trim() : '';
    if (!p) return null;
    tried.push(p);
    if (isFile(p)) return { bin: p, source, found: true, tried };
    return null;
  };

  // 1) 显式配置优先
  let hit = tryCandidate(cfgNodeBin, 'cfg');
  if (hit) return hit;

  // 2) 当前 node 进程（仅真正的 node 可执行文件）
  const execBase = baseName(execPath);
  if (execBase === 'node' || execBase === 'node.exe') {
    hit = tryCandidate(execPath, 'execPath');
    if (hit) return hit;
  }

  // 3) 环境变量
  for (const [key, val] of [['DSH_SHORE_NODE_BIN', env.DSH_SHORE_NODE_BIN], ['NODE_BIN', env.NODE_BIN]]) {
    const p = typeof val === 'string' ? val.trim() : '';
    if (!p) continue;
    hit = tryCandidate(p, `env:${key}`);
    if (hit) return hit;
  }

  // 4) PATH 扫描
  const pathEnv = String(env.PATH || env.Path || env.path || '');
  const pathDelim = isWin ? ';' : ':';
  for (const rawDir of pathEnv.split(pathDelim)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '');
    if (!dir) continue;
    const cand = dir.endsWith(sep) ? dir + exeName : dir + sep + exeName;
    tried.push(cand);
    if (isFile(cand)) return { bin: cand, source: 'path', found: true, tried };
  }

  // 5) 平台常见路径
  const platformCandidates = [];
  if (isWin) {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA];
    for (const r of roots) {
      const s = typeof r === 'string' ? r.trim() : '';
      if (s) platformCandidates.push(`${s}\\nodejs\\node.exe`);
    }
    const local = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    if (local) platformCandidates.push(`${local}\\Programs\\nodejs\\node.exe`);
  } else if (platform === 'darwin') {
    platformCandidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  } else {
    platformCandidates.push('/usr/bin/node', '/usr/local/bin/node');
  }
  for (const p of platformCandidates) {
    tried.push(p);
    if (isFile(p)) return { bin: p, source: 'platform', found: true, tried };
  }

  // 6) 兜底：交给 PATH 解析 'node'
  return { bin: 'node', source: 'fallback', found: false, tried };
}

/** 隧道健康检查间隔：默认 90 秒；0 关闭；其余夹在 30–600 秒 */
export function normalizeTunnelHealthIntervalSec(value) {
  if (value === false || value === 0 || value === '0') return 0;
  const n = value === undefined || value === null || value === '' ? 90 : Number(value);
  if (!Number.isFinite(n)) return 90;
  if (n <= 0) return 0;
  return Math.min(600, Math.max(30, Math.round(n)));
}

export function createChannels({ pluginDir, cfg, dataDir = '', log, deps = {} }) {
  // 可注入的调度/网络依赖：单测不真等 90s、不真连网
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : (h) => clearTimeout(h);
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : ((...a) => fetch(...a));
  const injectionLookup = typeof deps.dnsLookup === 'function' ? deps.dnsLookup : null;

  // ── 局域网反代（P1-4）可注入的进程/端口依赖：单测不真占端口、不真杀进程 ──
  const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : cpSpawn;
  const sleepImpl = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const readPidfile = typeof deps.readPidfile === 'function' ? deps.readPidfile : (file) => {
    if (!file) return null;
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      return v && typeof v === 'object' ? v : null;
    } catch { return null; }
  };
  const writePidfile = typeof deps.writePidfile === 'function' ? deps.writePidfile : (file, info) => {
    if (!file) return false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...info, startedAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch { return false; }
  };
  const removePidfile = typeof deps.removePidfile === 'function' ? deps.removePidfile : (file, pid) => {
    if (!file) return false;
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Number(v?.pid) !== Number(pid)) return false;
      fs.unlinkSync(file);
      return true;
    } catch { return false; }
  };
  const isPidAlive = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : (pid) => {
    if (!(Number(pid) > 0)) return false;
    try { process.kill(Number(pid), 0); return true; } catch (err) { return err?.code === 'EPERM'; }
  };
  const killPid = typeof deps.killPid === 'function' ? deps.killPid : (pid, sig = 'SIGTERM') => {
    try { process.kill(Number(pid), sig); return true; } catch { return false; }
  };
  const probeProxy = typeof deps.probeProxy === 'function' ? deps.probeProxy : (port, timeoutMs = 800) => new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = http.request({
        host: '127.0.0.1', port: Number(port), path: '/__lan_proxy_id', method: 'GET',
        headers: { host: `127.0.0.1:${port}` }, timeout: timeoutMs,
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (text.length < 4096) text += c; });
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(text); } catch { /* not json */ }
          if (res.statusCode === 200 && j && j.provider === 'dsh-shore-lan-proxy'
            && Number.isInteger(Number(j.pid)) && Number(j.pid) > 0) {
            finish({ provider: j.provider, pid: Number(j.pid) });
          } else {
            finish({ occupied: true, foreign: true, status: res.statusCode });
          }
        });
      });
    } catch (err) {
      finish({ occupied: true, foreign: true, reason: String(err?.message ?? err) });
      return;
    }
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } finish({ occupied: true, foreign: true, reason: 'timeout' }); });
    req.on('error', (err) => {
      if (err?.code === 'ECONNREFUSED') finish({ free: true });
      else finish({ occupied: true, foreign: true, reason: String(err?.code || err?.message || err) });
    });
    req.end();
  });
  const waitPortFree = typeof deps.waitPortFree === 'function' ? deps.waitPortFree : async (port, timeoutMs = 3000) => {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const r = await probeProxy(port);
      if (r && r.free) return true;
      if (!r || !r.occupied) return true;
      await sleepImpl(200);
    }
    const last = await probeProxy(port);
    return Boolean(last && last.free);
  };

  function unrefTimer(h) {
    try { if (h && typeof h.unref === 'function') h.unref(); } catch { /* ignore */ }
    return h;
  }
  function timer(fn, ms) { return unrefTimer(setTimer(fn, ms)); }
  function cancelTimer(h) {
    if (!h) return;
    try { clearTimer(h); } catch { /* ignore */ }
  }
  function withTimeout(promise, ms, label, onTimeout) {
    let handle = null;
    const timeout = new Promise((_, reject) => {
      handle = timer(() => {
        try { onTimeout?.(); } catch { /* ignore */ }
        reject(new Error(`${label} 超时（${ms}ms）`));
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => cancelTimer(handle));
  }

  const tunnelBin = String(cfg.tunnelBin || '').trim() || path.join(pluginDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  const tunnelFactory = deps.tunnelFactory || createTunnel;
  const sshTunnelFactory = deps.sshTunnelFactory || createSshTunnel;
  const serveoTunnelFactory = deps.serveoTunnelFactory || createServeoTunnel;

  // 哪个隧道是「我们主动拉起、应当自愈」的（同一时间只有一个主隧道）
  const wanted = { cloudflare: false, serveo: false, ssh: false };
  let stoppingAll = false;
  let stopGen = 0;
  // 0.10.1 P2-3：每次 startPublicTunnel 的启动序号；用于「停止后新 gen 不被旧 gen 误停/误清 wanted」
  let tunnelStartSeq = 0;

  const tunnel = tunnelFactory({
    binPath: tunnelBin,
    targetPort: cfg.port,
    log: (m) => log.info(m),
    onExit: () => onTunnelExit('cloudflare'),
  });
  // 0.13.5 发布前审计 P1-2：Windows 上不写死盘符，用 %SystemRoot% 拼 OpenSSH 路径，否则走 PATH 的 ssh
  const winRoot = String(process.env.SystemRoot || process.env.windir || '').trim();
  const winSshPath = winRoot ? path.join(winRoot, 'System32', 'OpenSSH', 'ssh.exe') : '';
  const sshBin = process.platform === 'win32'
    ? (winSshPath && fs.existsSync(winSshPath) ? winSshPath : 'ssh')
    : 'ssh';
  const sshTunnel = sshTunnelFactory({
    sshBin,
    port: cfg.port,
    log: (m) => log.info(m),
    onExit: () => onTunnelExit('ssh'),
  });
  // 注册过的 serveo SSH key + 固定子域（需在 console.serveo.net 用 GitHub/Google 登录注册 key）
  const dataRoot = dataDir || String(cfg.dataDir || '');
  const serveoKey = String(cfg.serveoKey || '').trim() || (dataRoot ? path.join(dataRoot, 'serveo_key') : '');
  const serveoSubdomain = String(cfg.serveoSubdomain || '').trim();
  const serveoTunnel = serveoTunnelFactory({
    sshBin,
    port: cfg.port,
    sshKey: serveoKey && fs.existsSync(serveoKey) ? serveoKey : '',
    subdomain: serveoSubdomain,
    log: (m) => log.info(m),
    onExit: () => onTunnelExit('serveo'),
  });

  function tunnelByProvider(provider) {
    if (provider === 'serveo') return serveoTunnel;
    if (provider === 'ssh') return sshTunnel;
    return tunnel;
  }

  // ── 统一退避重连/重启：3s → 6s → 12s → 24s → 48s → 60s 封顶 ──
  // 异常退出按原 provider 重连；健康检查连续失败则先 stop 再走 startPublicTunnel 回退流程。
  // 同一时间只允许一个待定/进行中的重连任务，避免并发重连；停止时必须能全部取消。
  let retryTimer = null;
  let retryDelay = 3000;
  let retryInFlight = false;
  let retryTask = null; // { type: 'exit', provider } | { type: 'health' }

  function cancelPendingRetry() {
    if (retryTimer) {
      cancelTimer(retryTimer);
      retryTimer = null;
    }
    retryTask = null;
  }

  function onTunnelExit(provider) {
    if (stoppingAll || !wanted[provider]) return;
    log.info(`${provider} 隧道异常退出，准备按退避重连`);
    scheduleRetry({ type: 'exit', provider });
  }

  function scheduleRetry(task) {
    if (stoppingAll || !task) return;
    if (retryTimer || retryInFlight) return; // 不并发重连
    if (task.type === 'exit' && !wanted[task.provider]) return;
    retryTask = task;
    const delay = retryDelay;
    const gen = stopGen;
    retryTimer = timer(async () => {
      retryTimer = null;
      const current = retryTask;
      retryTask = null;
      if (gen !== stopGen || stoppingAll || !current) return;
      if (current.type === 'exit' && !wanted[current.provider]) return;
      retryInFlight = true;
      let r = null;
      try {
        if (current.type === 'exit') {
          log.info(`${current.provider} 隧道断了，正在重连（等待 ${Math.round(delay / 1000)}s 后）`);
          r = await tunnelByProvider(current.provider).start();
        } else {
          log.info(`隧道健康检查失败，正在重启隧道（等待 ${Math.round(delay / 1000)}s 后）`);
          r = await startPublicTunnel();
        }
      } catch (e) {
        r = { ok: false, message: String(e?.message ?? e) };
      } finally {
        retryInFlight = false;
      }
      if (gen !== stopGen || stoppingAll) return;
      if (r?.ok) {
        retryDelay = 3000;
        if (current.type === 'exit') {
          const t = tunnelByProvider(current.provider);
          let url = String(r.url || '');
          if (!url) { try { url = String(t.status?.().url || ''); } catch { /* ignore */ } }
          noteTunnelUp(current.provider, url);
        } else {
          noteTunnelUp(providerOfResult(r), String(r.url || ''));
        }
        log.info(`隧道已重连：${r.url || ''}`);
      } else {
        retryDelay = Math.min(60000, Math.max(3000, retryDelay * 2));
        log.info(`隧道重连失败（${r?.message || r?.reason || r?.error || 'unknown'}），${Math.round(retryDelay / 1000)}s 后再试`);
        scheduleRetry(current);
      }
    }, delay);
  }

  function providerOfResult(r) {
    if (r?.provider === 'serveo') return 'serveo';
    if (r?.provider === 'cloudflare') return 'cloudflare';
    if (r?.provider === 'localhost.run') return 'ssh';
    return null;
  }

  // M3 起步：Cloudflare 被 429 后冷却一段时间，别每次 link 都白等一次隧道启动
  const cfCooldownMs = Math.max(0, Number(cfg.cfCooldownMinutes ?? 5)) * 60 * 1000;
  let cfCooldownUntil = 0;

  // ── 健康检查状态（tunnelStatus().health 透传给 shore status）──
  const healthIntervalSec = normalizeTunnelHealthIntervalSec(cfg.tunnelHealthIntervalSec);
  const health = { url: '', status: 'unknown', consecutiveFailures: 0, lastCheckAt: null, lastError: null };
  let healthTimer = null;
  let healthChecking = false;

  function resetHealth() {
    health.url = '';
    health.status = 'unknown';
    health.consecutiveFailures = 0;
    health.lastCheckAt = null;
    health.lastError = null;
  }

  function noteTunnelUp(provider, url) {
    if (provider && Object.prototype.hasOwnProperty.call(wanted, provider)) {
      for (const k of Object.keys(wanted)) wanted[k] = k === provider;
    }
    cancelPendingRetry();
    retryDelay = 3000;
    const clean = String(url || '').replace(/\/+$/, '');
    if (clean && health.url !== clean) {
      health.url = clean;
      health.status = 'unknown';
      health.consecutiveFailures = 0;
      health.lastCheckAt = null;
      health.lastError = null;
    } else if (clean) {
      health.status = 'unknown';
      health.lastError = null;
    }
    scheduleHealthTick();
  }

  function activeTunnel() {
    // 只看「我们主动拉起」的公网隧道；LAN / Tailscale 不参与
    for (const provider of ['serveo', 'cloudflare', 'ssh']) {
      if (!wanted[provider]) continue;
      let st = null;
      try { st = tunnelByProvider(provider).status?.(); } catch { /* ignore */ }
      if (st?.running && st.url) return { provider, url: String(st.url) };
    }
    return null;
  }

  function scheduleHealthTick() {
    if (healthTimer || stoppingAll || healthIntervalSec <= 0) return;
    if (!activeTunnel()) return;
    const gen = stopGen;
    healthTimer = timer(() => {
      healthTimer = null;
      if (gen !== stopGen || stoppingAll) return;
      runHealthCheck()
        .catch(() => { /* 健康检查失败已在状态里记录 */ })
        .finally(() => {
          if (gen === stopGen && !stoppingAll) scheduleHealthTick();
        });
    }, healthIntervalSec * 1000);
  }

  async function lookupHost(host) {
    if (injectionLookup) return injectionLookup(host);
    return hostResolves(host);
  }

  async function checkTunnelUrl(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch { return { ok: false, error: '隧道 URL 不合法' }; }
    if (!host) return { ok: false, error: '隧道 URL 缺少主机名' };
    let dnsOk = false;
    let dnsErr = '';
    try {
      const r = await withTimeout(Promise.resolve().then(() => lookupHost(host)), 4000, 'dns');
      dnsOk = r !== false && r !== null && r !== undefined && !(Array.isArray(r) && r.length === 0);
    } catch (e) {
      dnsErr = String(e?.message ?? e);
    }
    if (!dnsOk) {
      return { ok: false, error: dnsErr ? `DNS 解析失败：${host}（${dnsErr}）` : `DNS 解析不到 ${host}` };
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      const fetchPromise = Promise.resolve().then(() => fetchImpl(`https://${host}/__ping`, controller ? { signal: controller.signal } : {}));
      const res = await withTimeout(fetchPromise, 4000, 'ping', () => { try { controller?.abort(); } catch { /* ignore */ } });
      if (!res || !res.ok) return { ok: false, error: `__ping 返回 HTTP ${res?.status ?? '?'}` };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `__ping 失败：${String(e?.message ?? e)}` };
    }
  }

  async function runHealthCheck() {
    if (healthChecking || stoppingAll) return;
    const active = activeTunnel();
    if (!active) return;
    healthChecking = true;
    const gen = stopGen;
    try {
      if (health.url !== active.url) {
        health.url = active.url;
        health.status = 'unknown';
        health.consecutiveFailures = 0;
        health.lastError = null;
      }
      health.lastCheckAt = new Date(now()).toISOString();
      const r = await checkTunnelUrl(active.url);
      if (gen !== stopGen || stoppingAll) return;
      if (r.ok) {
        health.status = 'ok';
        health.consecutiveFailures = 0;
        health.lastError = null;
        return;
      }
      health.consecutiveFailures += 1;
      health.lastError = r.error || 'health check failed';
      if (health.consecutiveFailures >= 2) {
        health.status = 'down';
        if (!retryTimer && !retryInFlight) {
          log.info(`隧道健康检查连续失败 ${health.consecutiveFailures} 次（${health.lastError}），重启隧道`);
          triggerHealthRestart(active.provider);
        }
      }
    } finally {
      healthChecking = false;
    }
  }

  function triggerHealthRestart(provider) {
    if (stoppingAll) return;
    cancelPendingRetry();
    // 先 stop 再走原有启动/回退流程（startPublicTunnel）
    for (const k of Object.keys(wanted)) wanted[k] = false;
    try { tunnelByProvider(provider).stop?.(); } catch { /* ignore */ }
    scheduleRetry({ type: 'health' });
  }

  async function hostResolves(host) {
    for (const servers of [['223.5.5.5', '223.6.6.6'], ['1.1.1.1', '8.8.8.8']]) {
      try {
        const resolver = new Resolver({ timeout: 3000, tries: 1 });
        resolver.setServers(servers);
        await resolver.resolve4(host);
        return true;
      } catch { /* try next */ }
    }
    try {
      await Promise.race([
        lookup(host),
        new Promise((_, reject) => setTimeout(() => reject(new Error('dns timeout')), 3000)),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  async function dnsSelfCheck(host) {
    for (let attempt = 0; attempt < 3 && host; attempt += 1) {
      if (await lookupHost(host)) return true;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  }

  async function startPublicTunnel() {
    // 0.10.1 P2-3：记下启动代数与序号；每个 await 之后都要检查是否已被手动 stop，
    // 已停止则停掉刚起的子隧道、清 wanted、返回 stopped，不再尝试后续 provider。
    const gen = stopGen;
    const mySeq = ++tunnelStartSeq;
    const aborted = () => stoppingAll || gen !== stopGen;
    const onAborted = (inst) => {
      // 只有没有更新的启动时，才停掉子隧道/清 wanted；避免旧 gen 误停新 gen 的隧道
      if (mySeq === tunnelStartSeq) {
        try { inst.stop(); } catch { /* ignore */ }
        for (const k of Object.keys(wanted)) wanted[k] = false;
        resetHealth();
      }
      return { ok: false, reason: 'stopped', provider: null, error: '隧道启动期间已停止' };
    };
    let cfError = '';
    const cfSkipped = now() < cfCooldownUntil;
    if (cfSkipped) {
      cfError = `cloudflared 冷却中（上次 429），还需 ${Math.ceil((cfCooldownUntil - now()) / 1000)} 秒`;
    }
    const cf = cfSkipped ? null : await tunnel.start();
    if (aborted()) return onAborted(tunnel);
    const cfUrl = cf?.ok ? String(cf.url || tunnel.status().url || '') : '';
    if (cfUrl && tunnel.status().running) {
      let host = '';
      try { host = new URL(cfUrl).hostname; } catch { host = ''; }
      const dnsOk = await dnsSelfCheck(host);
      if (aborted()) return onAborted(tunnel);
      if (dnsOk) {
        noteTunnelUp('cloudflare', cfUrl);
        return { ok: true, url: cfUrl, provider: 'cloudflare' };
      }
      cfError = `DNS 解析不到 ${host}`;
      log.info(`cloudflared 给了 ${host}，但公共 DNS 解析不到，停掉它改试 SSH 隧道`);
      try { tunnel.stop(); } catch { /* ignore */ }
    } else if (cfUrl) {
      cfError = 'cloudflared 给出地址后马上退出了';
      log.info(`cloudflared 不稳定（${cfError}），改试 SSH 隧道`);
      try { tunnel.stop(); } catch { /* ignore */ }
    } else if (!cfSkipped) {
      cfError = cf?.message || cf?.reason || 'unknown';
      if (/429/.test(cfError) && cfCooldownMs > 0) {
        cfCooldownUntil = now() + cfCooldownMs;
        log.info(`cloudflared 被限流（429），冷却 ${cfCooldownMs / 60000} 分钟再试`);
      }
      log.info(`cloudflared 不可用（${cfError}），改试 serveo 隧道`);
    }

    const serveo = await serveoTunnel.start();
    if (aborted()) return onAborted(serveoTunnel);
    const serveoUrl = serveo?.ok ? String(serveo.url || serveoTunnel.status().url || '') : '';
    let serveoError = '';
    if (serveoUrl) {
      let host = '';
      try { host = new URL(serveoUrl).hostname; } catch { host = ''; }
      const dnsOk = await dnsSelfCheck(host);
      if (aborted()) return onAborted(serveoTunnel);
      if (dnsOk) {
        noteTunnelUp('serveo', serveoUrl);
        return { ok: true, url: serveoUrl, provider: 'serveo', cloudflareError: cfError };
      }
      serveoError = `DNS 解析不到 ${host}`;
      log.info(`serveo 给了 ${host}，但公共 DNS 解析不到，停掉它改试 localhost.run`);
      try { serveoTunnel.stop(); } catch { /* ignore */ }
    } else {
      serveoError = serveo?.message || serveo?.reason || '';
    }
    log.info(`serveo 不可用（${serveoError}），改试 localhost.run SSH 隧道`);
    const ssh = await sshTunnel.start();
    if (aborted()) return onAborted(sshTunnel);
    const sshUrl = ssh?.ok ? String(ssh.url || sshTunnel.status().url || '') : '';
    if (sshUrl) {
      noteTunnelUp('ssh', sshUrl);
      return { ok: true, url: sshUrl, provider: 'localhost.run', cloudflareError: cfError, serveoError };
    }
    for (const k of Object.keys(wanted)) wanted[k] = false;
    return {
      ok: false,
      provider: null,
      error: ssh?.message || serveoError || cfError || '没有可用的隧道',
      cloudflareError: cfError,
      sshError: ssh?.message || ssh?.reason || '',
      serveoError,
    };
  }

  function stopAllTunnels() {
    stoppingAll = true;
    stopGen += 1;
    for (const k of Object.keys(wanted)) wanted[k] = false;
    // 停止时取消所有待定重连/健康检查定时器，绝不能「停了又自己连」
    cancelPendingRetry();
    cancelTimer(healthTimer);
    healthTimer = null;
    retryDelay = 3000;
    try { tunnel.stop(); } catch { /* ignore */ }
    try { sshTunnel.stop(); } catch { /* ignore */ }
    try { serveoTunnel.stop(); } catch { /* ignore */ }
    resetHealth();
    stoppingAll = false;
  }

  function tunnelHosts() {
    const hosts = [];
    for (const st of [tunnel.status(), sshTunnel.status(), serveoTunnel.status()]) {
      if (st?.url) {
        try { hosts.push(new URL(st.url).hostname); } catch { /* ignore */ }
      }
    }
    return hosts;
  }

  function lanIps() {
    const out = [];
    try {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const ni of list || []) {
          if (ni && ni.family === 'IPv4' && !ni.internal && !String(ni.address).startsWith('169.254.')) out.push(ni.address);
        }
      }
    } catch { /* ignore */ }
    return [...new Set(out)];
  }

  let lanProxy = null;
  let lanProxyWanted = false;
  let lanProxyRestartTimer = null;
  let lanProxyStarting = false;
  let lanProxyError = '';
  const LAN_PROXY_RESTART_MS = 5000;
  const lanProxyAlive = () => Boolean(lanProxy && lanProxy.exitCode === null);
  const lanProxyPidfile = dataDir ? path.join(dataDir, 'lan-proxy.pid') : '';

  async function startLanProxy() {
    if (lanProxyAlive() || lanProxyRestartTimer || lanProxyStarting) return;
    const proxyPort = Number(cfg.lanProxyPort);
    if (!(proxyPort > 0)) return;
    const script = path.join(pluginDir, 'server', 'lan-proxy.js');
    const resolvedNode = resolveNodeBin({ cfgNodeBin: cfg.nodeBin });
    if (String(cfg.nodeBin || '').trim() && resolvedNode.source !== 'cfg') {
      log.info(`配置的 nodeBin 不可用（${String(cfg.nodeBin).trim()}），改用 ${resolvedNode.bin}（来源 ${resolvedNode.source}）`);
    }
    if (resolvedNode.source === 'fallback') {
      // 找不到具体 node 文件：记日志 + lanProxyError，仍用 PATH 的 node 兜底试一次（spawn 失败会走 error/exit 处理）
      lanProxyError = '找不到 node 可执行文件（请配置 nodeBin 或把 node 加入 PATH）';
      log.info(`找不到 node 可执行文件（nodeBin 未配置，PATH/常见路径也没有），尝试兜底 'node'`);
    }
    const nodeBin = resolvedNode.bin;
    lanProxyWanted = true;
    lanProxyStarting = true;
    try {
      // 1) 先看端口上是谁：探测 /__lan_proxy_id；同时参考 pidfile + 存活检查
      let probe = null;
      try { probe = await probeProxy(proxyPort); } catch { probe = { occupied: true, foreign: true, reason: 'probe-error' }; }
      const portFree = Boolean(probe && probe.free);
      const pf = readPidfile(lanProxyPidfile);
      if (portFree) {
        // 0.10.1 P2-1：端口确认空闲时直接忽略 pidfile 里的 pid（可能是残留或 Windows PID 复用），
        // 不杀任何进程；只清掉旧 pidfile 再 spawn。
        if (pf && lanProxyPidfile) removePidfile(lanProxyPidfile, pf.pid);
      } else {
        const probeOwn = Boolean(probe && probe.provider === 'dsh-shore-lan-proxy' && Number(probe.pid) > 0);
        if (!probeOwn) {
          // 端口被非自家/不可识别进程占用：只记录原因，绝不杀，也不反复 spawn 失败循环
          lanProxyError = `端口 ${proxyPort} 被其他进程占用`;
          log.info(`局域网反代未启动：${lanProxyError}（非本插件进程，不杀）`);
          lanProxyWanted = false;
          return;
        }
        // 0.10.1 P2-2：必须 pidfile 与 probe 双确认（provider 匹配且 pidfile.pid === probe.pid）才允许杀；
        // 无 pidfile 或 pid 不一致 → 身份不一致，不杀、不 spawn、不重试（仅同用户本地边界，降低误杀）。
        const probePid = Number(probe.pid);
        const pfPid = pf ? Number(pf.pid) : 0;
        if (!pf || !(pfPid > 0) || pfPid !== probePid) {
          lanProxyError = `端口 ${proxyPort} 上旧反代身份不一致（probe pid=${probePid}，pidfile ${pf ? pfPid : '缺失'}），不杀`;
          log.info(`局域网反代未启动：${lanProxyError}`);
          lanProxyWanted = false;
          return;
        }
        const ownPid = probePid;
        log.info(`发现旧局域网反代进程 pid=${ownPid}，正在结束以接管端口 ${proxyPort}`);
        killPid(ownPid, 'SIGTERM');
        await sleepImpl(500);
        if (isPidAlive(ownPid)) {
          killPid(ownPid, 'SIGKILL');
          await sleepImpl(300);
        }
        const free = await waitPortFree(proxyPort);
        if (!free) {
          lanProxyError = `端口 ${proxyPort} 未能释放（旧反代 pid=${ownPid}）`;
          log.info(`局域网反代未启动：${lanProxyError}`);
          lanProxyWanted = false;
          return;
        }
      }
      lanProxyError = '';
      try {
        const child = spawnImpl(nodeBin, [script, String(cfg.port), String(proxyPort), dataDir], { windowsHide: true, stdio: 'ignore' });
        lanProxy = child;
        if (child?.pid) writePidfile(lanProxyPidfile, { pid: child.pid, proxyPort, targetPort: Number(cfg.port) });
        child.on('exit', (code) => {
          log.info(`局域网反代退出 code=${code}`);
          if (lanProxy === child) lanProxy = null;
          if (child?.pid) removePidfile(lanProxyPidfile, child.pid);
          // 异常退出后自动重启（5 秒一次），别让 8795 一挂就永久失效
          if (lanProxyWanted && !lanProxyRestartTimer) {
            lanProxyRestartTimer = timer(() => {
              lanProxyRestartTimer = null;
              startLanProxy();
            }, LAN_PROXY_RESTART_MS);
          }
        });
        child.on?.('error', (err) => {
          lanProxyError = `局域网反代启动失败：${String(err?.message ?? err)}`;
          log.info(lanProxyError);
          if (lanProxy === child) lanProxy = null;
          lanProxyWanted = false;
        });
        log.info(`局域网反代已启动：0.0.0.0:${proxyPort} -> 127.0.0.1:${cfg.port}`);
      } catch (err) {
        lanProxyError = `局域网反代启动失败：${String(err?.message ?? err)}`;
        log.info(lanProxyError);
        lanProxy = null;
        lanProxyWanted = false;
      }
    } finally {
      lanProxyStarting = false;
    }
  }

  function stopLanProxy() {
    lanProxyWanted = false;
    if (lanProxyRestartTimer) {
      cancelTimer(lanProxyRestartTimer);
      lanProxyRestartTimer = null;
    }
    if (!lanProxy) return;
    const child = lanProxy;
    lanProxy = null;
    try {
      const ok = killPid(child.pid, 'SIGTERM');
      if (!ok && typeof child.kill === 'function') child.kill('SIGTERM');
    } catch { /* ignore */ }
    if (child.pid) removePidfile(lanProxyPidfile, child.pid);
  }

  /** Tailscale 的 100.64.0.0/10 内网地址（主通道 B） */
  function tailscaleIps() {
    return lanIps().filter((ip) => {
      const m = /^100\.(\d+)\./.exec(String(ip));
      return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127;
    });
  }

  function lanBaseUrls() {
    if (cfg.host !== '0.0.0.0' && cfg.host !== '::') return [];
    const port = lanProxyAlive() && Number(cfg.lanProxyPort) > 0 ? Number(cfg.lanProxyPort) : cfg.port;
    return lanIps().map((ip) => `http://${ip}:${port}`);
  }

  function tailscaleBaseUrls() {
    if (cfg.host !== '0.0.0.0' && cfg.host !== '::') return [];
    const port = lanProxyAlive() && Number(cfg.lanProxyPort) > 0 ? Number(cfg.lanProxyPort) : cfg.port;
    return tailscaleIps().map((ip) => `http://${ip}:${port}`);
  }

  function tunnelStatus() {
    const active = activeTunnel();
    if (!health.url && active) health.url = active.url;
    return {
      tunnel: tunnel.status(),
      serveoTunnel: serveoTunnel.status(),
      sshTunnel: sshTunnel.status(),
      cfCooldownUntil: cfCooldownUntil > now() ? new Date(cfCooldownUntil).toISOString() : null,
      serveoAutoRestart: Boolean(wanted.serveo),
      lanProxyError: lanProxyError || null,
      health: {
        url: health.url || '',
        status: health.status,
        consecutiveFailures: health.consecutiveFailures,
        lastCheckAt: health.lastCheckAt,
        lastError: health.lastError,
      },
    };
  }

  return {
    hostResolves,
    startPublicTunnel,
    stopAllTunnels,
    tunnelHosts,
    lanIps,
    lanBaseUrls,
    tailscaleIps,
    tailscaleBaseUrls,
    hasServeoKey: () => Boolean(serveoKey && fs.existsSync(serveoKey)),
    lanProxyAlive,
    startLanProxy,
    stopLanProxy,
    tunnelStatus,
    // 供测试/诊断用：立即跑一次健康检查（不改变定时器节奏）
    checkHealthNow: () => runHealthCheck(),
  };
}
