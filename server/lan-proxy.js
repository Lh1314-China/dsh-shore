/**
 * server/lan-proxy.js —— 独立的 node.exe 局域网反代（端口默认 8793 -> 127.0.0.1:8792）。
 *
 * 为什么单独一个进程：DSH 宿主是 "DeepSeek Harness.exe"，这台机器的 Windows
 * 防火墙对它有 Public 入站 Block 规则；而 node.exe 有既有的入站 Allow 规则。
 * 本反代只做纯 HTTP 转发（不读 body、不落盘），监听 0.0.0.0，供同一 Wi-Fi 下的
 * 手机访问插件自己的 H5 页面。认证仍由 8792 的主服务负责。
 *
 * 0.10.0 P1-4：启动参数加 dataDir，监听成功后写 <dataDir>/lan-proxy.pid；退出只清自己的
 * pidfile；内置 GET /__lan_proxy_id 供新主进程识别并接管旧孤儿。
 * 0.10.0 P1-6：转发时强制覆盖 x-forwarded-for 为真实 socket 地址，x-forwarded-proto: http。
 * 0.10.1 P2-2：/__lan_proxy_id 仍只返回 {provider, pid}（同用户本地边界，不加秘密）；
 *   接管旧进程由 channels 侧 pidfile + probe 双确认（pid 一致）后才允许杀。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROVIDER = 'dsh-shore-lan-proxy';

// GET /__lan_proxy_id 的响应体（纯函数，形状固定为 {provider, pid}，不加秘密）。
// 安全边界说明：这是同用户本地接口，仅用于「pidfile + probe 双确认」降低接管时误杀；
// 不防同用户恶意进程（同用户本来就能杀任意进程 / 伪造本地端口）。
export function probeIdentity(pid = process.pid) {
  return { provider: PROVIDER, pid: Number(pid) };
}

export function normalizeRemoteAddress(addr) {
  return String(addr || '').replace(/^::ffff:/, '');
}

/** 转发到上游的请求头：绝不透传客户端自带的 XFF/XFP；Host 保持原样（主服务 Origin 栅栏要求）。 */
export function buildForwardHeaders(headers, remoteAddress) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = String(k).toLowerCase();
    if (lk === 'x-forwarded-for' || lk === 'x-forwarded-proto') continue;
    out[k] = v;
  }
  out['x-forwarded-for'] = normalizeRemoteAddress(remoteAddress);
  out['x-forwarded-proto'] = 'http';
  out.connection = 'keep-alive';
  return out;
}

export function pidfilePath(dataDir) {
  if (!dataDir) return '';
  return path.join(String(dataDir), 'lan-proxy.pid');
}

export function writeProxyPidfile(dataDir, { pid = process.pid, proxyPort, targetPort } = {}) {
  const file = pidfilePath(dataDir);
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = JSON.stringify({ pid, proxyPort, targetPort, startedAt: new Date().toISOString() });
    fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function removeOwnPidfile(dataDir, pid = process.pid) {
  const file = pidfilePath(dataDir);
  if (!file) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Number(raw?.pid) !== Number(pid)) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const targetPort = Number(process.argv[2] || 8792);
  const listenPort = Number(process.argv[3] || 8793);
  const dataDir = String(process.argv[4] || '');
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  const server = http.createServer((req, res) => {
    const pathname = String(req.url || '').split('?')[0];
    if (req.method === 'GET' && pathname === '/__lan_proxy_id') {
      const body = JSON.stringify(probeIdentity(process.pid));
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }
    const upstream = http.request({
      host: '127.0.0.1',
      port: targetPort,
      path: req.url,
      method: req.method,
      agent,
      headers: buildForwardHeaders(req.headers, req.socket?.remoteAddress),
    }, (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', (err) => {
      try {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('lan proxy error: ' + String(err?.message ?? err));
      } catch { /* ignore */ }
    });
    // 客户端半路断开（Safari 取消请求/刷新）时别把上游挂着
    req.on('aborted', () => { try { upstream.destroy(); } catch { /* ignore */ } });
    req.pipe(upstream);
  });

  // 与主服务一致：给 iOS Safari 的 keep-alive 复用留足时间，避免复用已关连接时的偶发失败
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.on('error', (err) => {
    console.error('[lan-proxy] listen error:', String(err?.message ?? err));
    process.exit(1);
  });
  server.listen(listenPort, '0.0.0.0', () => {
    writeProxyPidfile(dataDir, { pid: process.pid, proxyPort: listenPort, targetPort });
    console.log(`[lan-proxy] listening 0.0.0.0:${listenPort} -> 127.0.0.1:${targetPort}`);
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    removeOwnPidfile(dataDir, process.pid);
  };
  process.on('exit', cleanup);
  const onSignal = () => {
    cleanup();
    try { server.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}

function isMainModule() {
  try {
    const arg = process.argv[1] ? path.resolve(process.argv[1]) : '';
    const self = path.resolve(fileURLToPath(import.meta.url));
    return arg !== '' && arg.toLowerCase() === self.toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule()) main();
