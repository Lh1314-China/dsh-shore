/**
 * server/tunnel.js —— 对 Cloudflare Quick Tunnel 的开关（阀门）。
 * 与 dsh-videocall 的隧道模块同思路：临时借道，能一键切断；不写死二进制路径。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import dns from 'node:dns'

/**
 * 本机 IPv4 强制 CONNECT 代理（只给 cloudflared 的 HTTPS_PROXY 用）。
 * 手机热点下 api.trycloudflare.com 走 IPv6 连接会被重置（ECONNRESET）；
 * 走这里后 cloudflared 的 API 请求改由 IPv4 连接 —— 2026-12-14 实测：ECONNRESET 变成正常响应（429/成功）。
 */
function startIpv4Proxy() {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('CONNECT only')
    })
    server.on('connect', (req, clientSocket, head) => {
      const m = /^([^:]+):(\d+)$/.exec(req.url || '')
      if (!m) { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return }
      dns.lookup(m[1], { family: 4 }, (err, addr) => {
        if (err) { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return }
        const up = net.connect(Number(m[2]) || 443, addr, () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head && head.length) up.write(head)
          up.pipe(clientSocket)
          clientSocket.pipe(up)
        })
        up.on('error', () => { try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch { /* ignore */ } })
        clientSocket.on('error', () => { try { up.destroy() } catch { /* ignore */ } })
      })
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, close: () => { try { server.close() } catch { /* ignore */ } } })
    })
  })
}

const URL_RE = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/iu
const RESERVED_HOSTS = new Set(['api.trycloudflare.com', 'www.trycloudflare.com'])
const START_TIMEOUT_MS = 40_000

/** cloudflared 的报错里也会出现 https://api.trycloudflare.com/tunnel —— 那不是隧道地址，必须排除 */
export function extractQuickUrl(text) {
  for (const m of String(text).matchAll(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/giu)) {
    try {
      if (!RESERVED_HOSTS.has(new URL(m[0]).hostname.toLowerCase())) return m[0]
    } catch { /* skip malformed */ }
  }
  return ''
}

export function createTunnel({
  binPath = '', targetPort = 8792, log = () => {}, onExit = () => {},
  spawnImpl = spawn, setTimer = setTimeout, clearTimer = clearTimeout,
  startTimeoutMs = START_TIMEOUT_MS, proxyFactory = startIpv4Proxy,
  platform = process.platform,
} = {}) {
  let child = null
  let url = ''
  let startedAt = 0
  let lastError = ''
  let lastOutput = ''
  let proxy = null
  let stopRequested = false
  let generation = 0
  let startTimer = null
  let activeDone = null

  const isRunning = () => Boolean(child && child.exitCode === null)

  function clearStartTimer() {
    if (startTimer) {
      try { clearTimer(startTimer) } catch { /* ignore */ }
      startTimer = null
    }
  }

  function killChild() {
    if (child) {
      try {
        if (platform === 'win32') {
          spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
        } else {
          child.kill('SIGTERM')
        }
      } catch { /* 已经没了 */ }
      child = null
    }
    try { proxy?.close() } catch { /* ignore */ }
    proxy = null
  }

  async function start() {
    if (!binPath) return Promise.resolve({ ok: false, reason: 'missing-bin', message: '没找到 cloudflared（请安装并加入 PATH，或配置 tunnelBin）' })
    if (!existsSync(binPath)) return Promise.resolve({ ok: false, reason: 'bin-not-found', message: `找不到 ${binPath}` })
    if (isRunning()) {
      return Promise.resolve(url
        ? { ok: true, already: true, url }
        : { ok: false, reason: 'starting', message: 'cloudflared 还在启动中，稍后再试' })
    }

    clearStartTimer()
    if (activeDone) { try { activeDone({ ok: false, reason: 'superseded', message: '被新一轮启动取代' }) } catch { /* ignore */ } activeDone = null }
    const gen = ++generation
    url = ''
    lastError = ''
    lastOutput = ''
    startedAt = Date.now()
    stopRequested = false

    try { proxy = await proxyFactory() } catch { proxy = null }
    if (gen !== generation) {
      try { proxy?.close() } catch { /* ignore */ }
      proxy = null
      return { ok: false, reason: 'stopped', message: '启动期间已被停止' }
    }
    const proxyEnv = proxy
      ? {
          HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
          http_proxy: `http://127.0.0.1:${proxy.port}`, https_proxy: `http://127.0.0.1:${proxy.port}`,
          NO_PROXY: '', no_proxy: '',
        }
      : {}
    log(`cloudflared 启动：IPv4代理=${proxy ? `http://127.0.0.1:${proxy.port}` : '无（代理未起来，将直连）'}，env=${Object.keys(proxyEnv).join(',') || '无'}`)

    return new Promise((resolve) => {
      let settled = false
      const done = (v) => {
        if (settled) return
        settled = true
        if (activeDone === done) activeDone = null
        clearStartTimer()
        resolve(v)
      }
      activeDone = done

      let myChild = null
      try {
        // 国内网络下 QUIC/IPv6 常被卡：强制 HTTP/2 + IPv4 更容易通
        myChild = spawnImpl(binPath, [
          'tunnel',
          '--no-autoupdate',
          '--protocol', 'http2',
          '--edge-ip-version', '4',
          '--url', `http://127.0.0.1:${targetPort}`,
        ], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...proxyEnv },
        })
        child = myChild
      } catch (e) {
        done({ ok: false, reason: 'spawn-failed', message: String(e?.message ?? e) })
        return
      }

      const onData = (buf) => {
        if (gen !== generation) return
        const text = String(buf)
        lastOutput = (lastOutput + text).slice(-4000)
        const m = extractQuickUrl(text) || extractQuickUrl(lastOutput)
        if (m && !url) {
          url = m
          log(`隧道已建立：${url}`)
          done({ ok: true, url })
        }
        if (/ERR_|failed|error/i.test(text)) lastError = text.trim().slice(0, 300)
      }
      myChild.stdout?.on('data', onData)
      myChild.stderr?.on('data', onData)
      myChild.on('exit', (code) => {
        if (gen !== generation) return // 属于旧一代，不能写回/影响新一代 child
        const wasRunning = Boolean(url)
        const deadUrl = url
        if (child === myChild) child = null
        try { proxy?.close() } catch { /* ignore */ }
        proxy = null
        if (!wasRunning) done({ ok: false, reason: 'exited', code, message: lastError || lastOutput.slice(-300) })
        else {
          log(`隧道进程退出 code=${code}`)
          // 异常退出（不是 stop() 主动切断）通知上层按退避重连
          if (!stopRequested) { try { onExit({ code, url: deadUrl }) } catch { /* ignore */ } }
        }
      })
      myChild.on('error', (e) => {
        if (gen !== generation) return
        lastError = String(e?.message ?? e)
        try { proxy?.close() } catch { /* ignore */ }
        proxy = null
        done({ ok: false, reason: 'error', message: lastError })
      })

      let myTimer = null
      myTimer = setTimer(() => {
        if (gen !== generation) return
        if (startTimer === myTimer) startTimer = null
        if (!url) {
          done({ ok: false, reason: 'timeout', message: lastError || lastOutput.slice(-300) || '40 秒内没拿到隧道地址' })
          killChild() // 超时也要收掉子进程，否则 isRunning() 卡住、下次 start 返回无 url
        }
      }, startTimeoutMs)
      startTimer = myTimer
      try { startTimer?.unref?.() } catch { /* ignore */ }
    })
  }

  function stop() {
    const had = isRunning()
    const wasUrl = url
    stopRequested = true
    generation += 1
    clearStartTimer()
    if (activeDone) {
      const d = activeDone
      activeDone = null
      try { d({ ok: false, reason: 'stopped', message: '隧道已停止' }) } catch { /* ignore */ }
    }
    killChild()
    url = ''
    startedAt = 0
    log(had ? `隧道已切断（原地址 ${wasUrl}）` : '隧道本来就没开')
    return { ok: true, stopped: had, previousUrl: wasUrl }
  }

  function status() {
    const running = isRunning()
    return {
      running,
      url: running ? (url || '') : '',
      lastUrl: url || '',
      uptimeSec: running && startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0,
      lastError,
    }
  }

  return { start, stop, status, isRunning }
}
