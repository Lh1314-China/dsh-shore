/**
 * server/ssh-tunnel.js —— 备用隧道：localhost.run 的 SSH 反向隧道。
 * 当 Cloudflare quick tunnel 被限流（429）或拉不起来时兜底。
 * 主机托管转发、TLS 在它那边终结；url 随机、会轮换；用完可一键切断。
 */
import { spawn } from 'node:child_process'

const URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]*\.lhr\.life/iu
const START_TIMEOUT_MS = 30_000

export function createSshTunnel({
  sshBin = 'ssh', port = 8792, remoteHost = 'nokey@localhost.run', log = () => {}, onExit = () => {},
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
        ? { ok: true, already: true, url, provider: 'localhost.run' }
        : { ok: false, reason: 'starting', message: 'SSH 隧道还在启动中，稍后再试' })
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
        myChild = spawnImpl(sshBin, [
          '-T',
          '-o', 'StrictHostKeyChecking=accept-new',
          '-o', 'ConnectTimeout=10',
          '-o', 'ServerAliveInterval=15',
          '-o', 'ExitOnForwardFailure=yes',
          '-R', `80:127.0.0.1:${port}`,
          remoteHost,
        ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        child = myChild
      } catch (e) {
        done({ ok: false, reason: 'spawn-failed', message: String(e?.message ?? e) })
        return
      }

      const onData = (buf) => {
        if (gen !== generation) return
        const text = String(buf)
        lastOutput = (lastOutput + text).slice(-6000)
        const m = text.match(URL_RE) || lastOutput.match(URL_RE)
        if (m && !url) {
          url = m[0]
          log(`SSH 隧道已建立：${url}`)
          done({ ok: true, url, provider: 'localhost.run' })
        }
        if (/Permission denied|Could not|failed|error/i.test(text)) lastError = text.trim().slice(0, 300)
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
          log(`SSH 隧道进程退出 code=${code}`)
          // 异常退出（不是 stop() 主动切断）通知上层按退避重连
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
          done({ ok: false, reason: 'timeout', message: lastError || lastOutput.slice(-300) || '30 秒内没拿到 SSH 隧道地址' })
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
      try { d({ ok: false, reason: 'stopped', message: 'SSH 隧道已停止' }) } catch { /* ignore */ }
    }
    killChild()
    url = ''
    startedAt = 0
    log(had ? `SSH 隧道已切断（原地址 ${wasUrl}）` : 'SSH 隧道本来就没开')
    return { ok: true, stopped: had, previousUrl: wasUrl }
  }

  function status() {
    const running = isRunning()
    return {
      running,
      url: running ? (url || '') : '',
      lastUrl: url || '',
      provider: 'localhost.run',
      uptimeSec: running && startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0,
      lastError,
    }
  }

  return { start, stop, status, isRunning }
}
