/**
 * server/serveo-tunnel.js —— 备用隧道：serveo.net 的 SSH 反向隧道。
 * 2026-12-14 实测：热点网络下 localhost.run 的 lhr.life 不可达、Cloudflare quick 被 429 限流；
 * 只有 serveo.net 能连上并给出可访问的 https 地址（*.serveousercontent.com）。
 */
import { spawn } from 'node:child_process'

const URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]*\.serveousercontent\.com/iu
const START_TIMEOUT_MS = 30_000

/** 去掉 serveo 输出里的 ANSI 色码再抽隧道地址；console.serveo.net 之类的链接不算 */
export function extractServeoUrl(text) {
  const clean = String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '')
  const m = clean.match(URL_RE)
  return m ? m[0] : ''
}

export function createServeoTunnel({
  sshBin = 'ssh', port = 8794, remoteHost = 'serveo.net', sshKey = '', subdomain = '', log = () => {}, onExit = () => {},
  spawnImpl = spawn, setTimer = setTimeout, clearTimer = clearTimeout, startTimeoutMs = START_TIMEOUT_MS,
  platform = process.platform,
} = {}) {
  let child = null
  let url = ''
  let startedAt = 0
  let lastError = ''
  let lastOutput = ''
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
    if (!child) return
    try {
      if (platform === 'win32') {
        spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      } else {
        child.kill('SIGTERM')
      }
    } catch { /* 已经没了 */ }
    child = null
  }

  function start() {
    if (isRunning()) {
      return Promise.resolve(url
        ? { ok: true, already: true, url, provider: 'serveo' }
        : { ok: false, reason: 'starting', message: 'serveo 隧道还在启动中，稍后再试' })
    }
    clearStartTimer()
    if (activeDone) { try { activeDone({ ok: false, reason: 'superseded', message: '被新一轮启动取代' }) } catch { /* ignore */ } activeDone = null }
    const gen = ++generation
    url = ''
    lastError = ''
    lastOutput = ''
    startedAt = Date.now()
    stopRequested = false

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
        const sshArgs = ['-T']
        if (sshKey) sshArgs.push('-i', sshKey, '-o', 'IdentitiesOnly=yes')
        sshArgs.push(
          '-o', 'StrictHostKeyChecking=accept-new',
          '-o', 'ConnectTimeout=10',
          '-o', 'ServerAliveInterval=15',
          '-o', 'ExitOnForwardFailure=yes',
          '-R', subdomain ? `${subdomain}:80:127.0.0.1:${port}` : `80:127.0.0.1:${port}`,
          remoteHost,
        )
        myChild = spawnImpl(sshBin, sshArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        child = myChild
      } catch (e) {
        done({ ok: false, reason: 'spawn-failed', message: String(e?.message ?? e) })
        return
      }

      const onData = (buf) => {
        if (gen !== generation) return
        const text = String(buf)
        // serveo 输出带 ANSI 色码：先去掉再匹配
        const clean = text.replace(/\u001b\[[0-9;]*m/g, '')
        lastOutput = (lastOutput + clean).slice(-6000)
        const found = extractServeoUrl(clean) || extractServeoUrl(lastOutput)
        if (found && !url) {
          url = found
          log(`serveo 隧道已建立：${url}`)
          done({ ok: true, url, provider: 'serveo' })
        }
        if (/Permission denied|Could not|failed|error|Warning/i.test(clean)) lastError = clean.trim().slice(0, 300)
      }
      myChild.stdout?.on('data', onData)
      myChild.stderr?.on('data', onData)
      myChild.on('exit', (code) => {
        if (gen !== generation) return
        const hadUrl = Boolean(url)
        const deadUrl = url
        if (child === myChild) child = null
        if (!hadUrl) done({ ok: false, reason: 'exited', code, message: lastError || lastOutput.slice(-300) })
        else {
          log(`serveo 隧道进程退出 code=${code}（原地址 ${deadUrl}）`)
          if (!stopRequested) { try { onExit({ code, url: deadUrl }) } catch { /* ignore */ } }
        }
      })
      myChild.on('error', (e) => {
        if (gen !== generation) return
        lastError = String(e?.message ?? e)
        done({ ok: false, reason: 'error', message: lastError })
      })

      let myTimer = null
      myTimer = setTimer(() => {
        if (gen !== generation) return
        if (startTimer === myTimer) startTimer = null
        if (!url) {
          done({ ok: false, reason: 'timeout', message: lastError || lastOutput.slice(-300) || '30 秒内没拿到 serveo 隧道地址' })
          killChild()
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
      try { d({ ok: false, reason: 'stopped', message: 'serveo 隧道已停止' }) } catch { /* ignore */ }
    }
    killChild()
    url = ''
    startedAt = 0
    log(had ? `serveo 隧道已切断（原地址 ${wasUrl}）` : 'serveo 隧道本来就没开')
    return { ok: true, stopped: had, previousUrl: wasUrl }
  }

  function status() {
    const running = isRunning()
    return {
      running,
      url: running ? (url || '') : '', // 死了就不再报旧地址（防 status / Host 白名单误把死域名当活的）
      lastUrl: url || '',
      provider: 'serveo',
      uptimeSec: running && startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0,
      lastError,
    }
  }

  return { start, stop, status, isRunning }
}
