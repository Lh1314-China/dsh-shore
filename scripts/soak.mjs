#!/usr/bin/env node
/**
 * dsh-shore 只读压测脚本（零依赖 ESM，不写任何文件）
 *
 * ⚠️ 注意：E2EE 已启用的设备跑不了本脚本（/api 会返回 426 e2ee_required）。
 *    请只用未加密设备，或先在电脑执行 `shore e2ee_off deviceId=...` 关闭加密再来。
 *
 * 只读接口：
 *   GET /api/version
 *   GET /api/sessions
 *   GET /api/sessions/:id   （--session 不传就取列表第一个）
 *   GET /api/events         （SSE，统计 event: change 次数）
 * 不发消息、不停止、不改模型、不订阅 push；单个请求失败不会让脚本崩溃。
 * 有任何失败（含 HTTP 非 2xx / 网络错误 / SSE 建连失败）→ exit code 1。
 *
 * 用法：
 *   node scripts/soak.mjs --base http://127.0.0.1:8794 --cookie 'shore_sess=...'
 *   SHORE_COOKIE='shore_sess=...' node scripts/soak.mjs --rounds 20 --interval-ms 300 --sse-sec 10
 *   node scripts/soak.mjs --cookie 'shore_sess=...' --session session-xxxx
 */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[a.slice(2)] = next; i += 1; }
      else out[a.slice(2)] = 'true';
    }
  }
  return out;
}

function numArg(v, fallback, min = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`用法: node scripts/soak.mjs --cookie 'shore_sess=...' [选项]
  --base <url>          默认 http://127.0.0.1:8794（本机直连；远程/隧道地址请显式传入）
  --cookie <cookie>     必需；也可以用环境变量 SHORE_COOKIE（形如 shore_sess=...）
  --rounds <n>          默认 20
  --interval-ms <ms>    默认 300
  --sse-sec <sec>       默认 10
  --session <id>        可选；不传就取 /api/sessions 列表第一个
说明: 只读 GET，不写文件；E2EE 已启用设备会 426，请用未加密设备或先 shore e2ee_off。`);
  process.exit(0);
}

const base = String(args.base || 'http://127.0.0.1:8794').replace(/\/+$/, '');
const rawCookie = String(args.cookie || process.env.SHORE_COOKIE || '').trim();
if (!rawCookie) {
  console.error('缺少 cookie：请传 --cookie \'shore_sess=...\' 或设置环境变量 SHORE_COOKIE');
  process.exit(2);
}
const cookie = rawCookie.includes('=') ? rawCookie : `shore_sess=${rawCookie}`;
const rounds = Math.max(1, Math.floor(numArg(args.rounds, 20, 1)));
const intervalMs = Math.floor(numArg(args['interval-ms'], 300, 0));
const sseSec = numArg(args['sse-sec'], 10, 0);
const forcedSession = String(args.session || '').trim();

const REQUEST_TIMEOUT_MS = 15000;

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function makeStat(label) {
  return { label, ok: [], statuses: new Map(), failures: [] };
}

const stats = new Map();
function statOf(label) {
  if (!stats.has(label)) stats.set(label, makeStat(label));
  return stats.get(label);
}

function recordSuccess(label, ms, status) {
  const s = statOf(label);
  s.ok.push(ms);
  const key = String(status);
  s.statuses.set(key, (s.statuses.get(key) || 0) + 1);
}

function recordFailure(label, status, error) {
  const s = statOf(label);
  const key = status === null || status === undefined ? 'ERR' : String(status);
  s.statuses.set(key, (s.statuses.get(key) || 0) + 1);
  s.failures.push({ status: key, error: String(error || '') });
}

async function getJson(label, pathname, withCookie = true) {
  const url = `${base}${pathname}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  const started = performance.now();
  let status = null;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...(withCookie ? { cookie } : {}),
      },
      signal: controller.signal,
    });
    status = res.status;
    const text = await res.text();
    const ms = Math.round(performance.now() - started);
    let body = null;
    try { body = JSON.parse(text); } catch { /* 非 JSON */ }
    if (!res.ok || (body && body.ok === false)) {
      let msg = body?.error || body?.message || text.slice(0, 160).replace(/\s+/g, ' ');
      if (res.status === 426 || body?.error === 'e2ee_required') {
        msg = '426 e2ee_required：该设备已开 E2EE，本脚本跑不了；请用未加密设备或先 `shore e2ee_off deviceId=...`';
      }
      recordFailure(label, res.status, msg);
      return { ok: false, status: res.status, body, error: msg, ms };
    }
    recordSuccess(label, ms, res.status);
    return { ok: true, status: res.status, body, ms };
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    const msg = err?.name === 'AbortError' ? `请求超时（${REQUEST_TIMEOUT_MS}ms）` : String(err?.message ?? err);
    recordFailure(label, status, msg);
    return { ok: false, status, error: msg, ms };
  } finally {
    clearTimeout(timer);
  }
}

async function runSse() {
  const label = 'GET /api/events (SSE)';
  if (sseSec <= 0) return { skipped: true };
  const url = `${base}/api/events`;
  const controller = new AbortController();
  const started = performance.now();
  let changes = 0;
  let events = 0;
  let stopTimer = null;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'text/event-stream', cookie },
      signal: controller.signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      if (res.status === 426) msg = '426 e2ee_required：SSE 被拒';
      else if (res.status === 401) msg = '401 unauthorized：cookie 无效或已过期';
      try { await res.text(); } catch { /* ignore */ }
      recordFailure(label, res.status, msg);
      return { ok: false, status: res.status, error: msg, changes: 0 };
    }
    stopTimer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, sseSec * 1000);
    if (typeof stopTimer.unref === 'function') stopTimer.unref();
    const reader = res.body?.getReader?.();
    if (!reader) {
      recordFailure(label, res.status, '响应没有可读流');
      return { ok: false, status: res.status, error: 'no body stream', changes: 0 };
    }
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line.startsWith('event:')) {
            events += 1;
            if (line.slice(6).trim() === 'change') changes += 1;
          }
        }
      }
    } catch (err) {
      // 到时间主动 abort 是正常收尾
      if (!(err?.name === 'AbortError' || controller.signal.aborted)) throw err;
    }
    recordSuccess(label, Math.round(performance.now() - started), res.status);
    return { ok: true, status: res.status, changes, events, ms: Math.round(performance.now() - started) };
  } catch (err) {
    if (controller.signal.aborted) {
      // sse-sec 到了，正常
      recordSuccess(label, Math.round(performance.now() - started), 200);
      return { ok: true, status: 200, changes, events, ms: Math.round(performance.now() - started) };
    }
    const msg = String(err?.message ?? err);
    recordFailure(label, null, msg);
    return { ok: false, error: msg, changes, events };
  } finally {
    if (stopTimer) clearTimeout(stopTimer);
  }
}

function printReport(sseResult, sessionId, detailNote) {
  console.log(`\ndsh-shore 只读压测：${base}`);
  console.log(`rounds=${rounds} interval=${intervalMs}ms sseSec=${sseSec} session=${sessionId || '(未确定)'}`);
  console.log('');
  const pad = (s, n) => {
    const str = String(s);
    // 按显示宽度粗略对齐（中文算 2）
    let w = 0;
    for (const ch of str) w += ch.charCodeAt(0) > 0x2e80 ? 2 : 1;
    return str + ' '.repeat(Math.max(0, n - w));
  };
  console.log(`${pad('接口', 26)} ${pad('成功', 6)} ${pad('失败', 6)} ${pad('p50', 8)} ${pad('p95', 8)} ${pad('max', 8)} 状态码`);
  let totalFailures = 0;
  for (const s of stats.values()) {
    const sorted = [...s.ok].sort((a, b) => a - b);
    const failCount = s.failures.length;
    totalFailures += failCount;
    const statusText = [...s.statuses.entries()].map(([k, v]) => `${k}×${v}`).join(' ') || '-';
    const p50 = pct(sorted, 0.5);
    const p95 = pct(sorted, 0.95);
    const max = sorted.length ? sorted[sorted.length - 1] : null;
    console.log(`${pad(s.label, 26)} ${pad(sorted.length, 6)} ${pad(failCount, 6)} ${pad(p50 ?? '-', 8)} ${pad(p95 ?? '-', 8)} ${pad(max ?? '-', 8)} ${statusText}`);
    for (const f of s.failures.slice(0, 8)) {
      console.log(`    ✗ [${f.status}] ${f.error}`);
    }
    if (s.failures.length > 8) console.log(`    …还有 ${s.failures.length - 8} 条失败`);
  }
  if (detailNote) console.log(`\n提示：${detailNote}`);
  if (sseResult && !sseResult.skipped) {
    console.log(`\nSSE：change 事件 ${sseResult.changes ?? 0} 次（含心跳共 ${sseResult.events ?? 0} 个 event），持续 ${sseSec}s，${sseResult.ok ? '连接正常' : '失败：' + (sseResult.error || '')}`);
  } else if (sseResult?.skipped) {
    console.log('\nSSE：已跳过（--sse-sec 0）');
  }
  return totalFailures;
}

async function main() {
  console.log(`开始只读压测 ${base}（${rounds} 轮，间隔 ${intervalMs}ms，SSE ${sseSec}s）`);
  let sessionId = forcedSession;
  let detailNote = '';

  for (let round = 1; round <= rounds; round += 1) {
    await getJson('GET /api/version', '/api/version', false);
    await getJson('GET /api/sessions', '/api/sessions', true).then((r) => {
      if (!sessionId && r.ok && Array.isArray(r.body?.sessions)) {
        const first = r.body.sessions[0];
        const id = first && (first.id || first.sessionId);
        if (id) sessionId = String(id);
      }
    });
    if (sessionId) {
      await getJson('GET /api/sessions/:id', `/api/sessions/${encodeURIComponent(sessionId)}`, true);
    } else if (!stats.has('GET /api/sessions/:id')) {
      // 记一条提示，不算失败（可能确实还没有会话）
      detailNote = '没有可用 sessionId（/api/sessions 为空或失败），跳过 /api/sessions/:id';
    }
    if (round < rounds && intervalMs > 0) await sleep(intervalMs);
  }

  const sseResult = await runSse();
  const totalFailures = printReport(sseResult, sessionId, detailNote);
  if (totalFailures > 0) {
    console.error(`\n压测结束：有 ${totalFailures} 次失败（exit 1）`);
    process.exit(1);
  }
  console.log('\n压测结束：全部成功');
}

main().catch((err) => {
  console.error(`压测脚本异常：${String(err?.stack ?? err?.message ?? err)}`);
  process.exit(1);
});
