/**
 * 手机上答审批 / 答提问（M2）。
 * 接入 DSH 的两个 waterfall：
 *   - approval/request       → 返回 Outcome（'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'）
 *   - user-questions/request → 返回 { answers: [{ id, selected: [...], custom? }] }
 * 与宿主（Web/TUI/QQ）并行：谁先答谁赢；手机先答时 abort 私有的 AbortController 撤掉宿主卡片。
 * 没有可作答设备（approve/full）时直接 next()，不改变原有行为。
 */
import crypto from 'node:crypto';

function commandOf(request, clip = 500) {
  if (request?.callId === undefined) return undefined;
  try {
    const events = request.agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events)) return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (!event || event.type !== 'tool/call') continue;
      const data = event.data;
      if (String(data?.callId) !== String(request.callId)) continue;
      const raw = data?.arguments;
      if (typeof raw !== 'string') return undefined;
      try {
        const parsed = JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object' && 'command' in parsed && typeof parsed.command === 'string') {
          return parsed.command.slice(0, clip);
        }
      } catch { /* fall through */ }
      return raw.length <= clip ? raw : `${raw.slice(0, clip)}…`;
    }
  } catch { /* ignore */ }
  return undefined;
}

function normalizeQuestions(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  return arr.map((q, i) => ({
    id: String(q?.id ?? `q${i + 1}`),
    header: typeof q?.header === 'string' ? q.header : '',
    question: typeof q?.question === 'string' ? q.question : (typeof q?.prompt === 'string' ? q.prompt : ''),
    options: Array.isArray(q?.options)
      ? q.options
          .map((o) => ({ label: String(o?.label ?? ''), description: typeof o?.description === 'string' ? o.description : '' }))
          .filter((o) => o.label)
      : [],
    multiSelect: q?.multiSelect === true,
  }));
}

function normalizeAnswers(entry, raw) {
  if (!Array.isArray(raw)) return { error: 'answers 需要是数组' };
  const out = [];
  for (const q of entry.questions) {
    const a = raw.find((x) => x && String(x.id) === String(q.id));
    if (!a) return { error: `缺少问题 ${q.id} 的答案` };
    const labels = new Set(q.options.map((o) => o.label));
    let selected = Array.isArray(a.selected) ? a.selected.map(String).filter((s) => labels.has(s)) : [];
    if (!q.multiSelect && selected.length > 1) selected = selected.slice(0, 1);
    const custom = typeof a.custom === 'string' ? a.custom.trim().slice(0, 2000) : '';
    if (selected.length === 0 && !custom) return { error: `问题 ${q.id} 还没有作答` };
    const ans = { id: q.id, selected };
    if (custom) ans.custom = custom;
    out.push(ans);
  }
  return { answers: out };
}

function abortedError(message) {
  const err = new Error(message);
  err.code = 'ASK_ABORTED';
  return err;
}

export function createInteractions({
  log = { info() {}, debug() {}, error() {} },
  hasApprover = () => true,
  onChange = () => {},
  approvalTtlMs = 10 * 60 * 1000,
  questionTtlMs = 10 * 60 * 1000,
} = {}) {
  /** @type {Map<string, any>} */
  const approvals = new Map();
  /** @type {Map<string, any>} */
  const questions = new Map();
  let seq = 0;
  const nextId = (prefix) => `${prefix}-${Date.now().toString(36)}-${(seq += 1)}`;
  const notify = () => { try { onChange(); } catch { /* ignore */ } };

  function clearEntry(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.onAbort && entry.signal) {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch { /* ignore */ }
    }
    entry.onAbort = null;
  }

  function listPending() {
    const now = Date.now();
    return {
      approvals: [...approvals.values()]
        .filter((e) => e.expiresAt > now)
        .map((e) => ({
          id: e.id, sessionId: e.sessionId, toolName: e.toolName, reason: e.reason, command: e.command,
          callId: e.callId ?? null, createdAt: e.createdAt, expiresAt: e.expiresAt,
        })),
      questions: [...questions.values()]
        .filter((e) => e.expiresAt > now)
        .map((e) => ({
          id: e.id, sessionId: e.sessionId, questions: e.questions, createdAt: e.createdAt, expiresAt: e.expiresAt,
        })),
    };
  }

  function decideApproval(id, decision) {
    const entry = approvals.get(String(id));
    if (!entry) return { ok: false, status: 404, error: '审批不存在或已经处理' };
    if (decision !== 'allow' && decision !== 'deny') return { ok: false, status: 400, error: 'decision 只能是 allow 或 deny' };
    approvals.delete(entry.id);
    const outcome = decision === 'allow' ? 'allowed-once' : 'rejected';
    clearEntry(entry);
    entry.settle(outcome);
    log.info(`手机处理审批 ${entry.id} 会话=${entry.sessionId} → ${outcome}`);
    notify();
    return { ok: true, id: entry.id, outcome };
  }

  function answerQuestion(id, rawAnswers) {
    const entry = questions.get(String(id));
    if (!entry) return { ok: false, status: 404, error: '提问不存在或已经处理' };
    const normalized = normalizeAnswers(entry, rawAnswers);
    if (normalized.error) return { ok: false, status: 400, error: normalized.error };
    questions.delete(entry.id);
    clearEntry(entry);
    entry.settle({ answers: normalized.answers });
    log.info(`手机回答提问 ${entry.id} 会话=${entry.sessionId}`);
    notify();
    return { ok: true, id: entry.id, answers: normalized.answers };
  }

  async function handleApproval(request, next) {
    if (!hasApprover()) return next();
    const sessionId = request?.agent?.id;
    if (!sessionId) return next();
    if (request.signal?.aborted) return 'cancelled';

    const turnSignal = request.signal;
    const ac = new AbortController();
    const forwardAbort = () => ac.abort(turnSignal?.reason);
    turnSignal?.addEventListener('abort', forwardAbort, { once: true });
    request.signal = ac.signal;

    const id = nextId('apr');
    let settlePhone;
    const phone = new Promise((resolve) => { settlePhone = resolve; });
    const entry = {
      id,
      sessionId,
      toolName: String(request.toolName ?? 'tool'),
      reason: String(request.reason ?? ''),
      command: commandOf(request) ?? '',
      callId: request.callId,
      createdAt: Date.now(),
      expiresAt: Date.now() + approvalTtlMs,
      settle: settlePhone,
      signal: ac.signal,
    };
    entry.onAbort = () => {
      if (approvals.get(id) === entry) approvals.delete(id);
      clearEntry(entry);
      settlePhone('cancelled');
      notify();
    };
    ac.signal.addEventListener('abort', entry.onAbort, { once: true });
    entry.timer = setTimeout(() => {
      if (approvals.get(id) === entry) approvals.delete(id);
      clearEntry(entry);
      notify();
    }, approvalTtlMs);
    approvals.set(id, entry);
    notify();
    log.info(`审批待手机处理 ${id} 会话=${sessionId} 工具=${entry.toolName}`);

    let answeredByPhone = false;
    const phoneP = phone.then((outcome) => { answeredByPhone = true; return outcome; });
    const hostP = Promise.resolve().then(() => next()).catch((err) => {
      log.info(`宿主审批异常（继续等手机）：${String(err?.message ?? err)}`);
      return new Promise(() => {});
    });
    try {
      return await Promise.race([hostP, phoneP]);
    } finally {
      if (approvals.get(id) === entry) approvals.delete(id);
      clearEntry(entry);
      notify();
      turnSignal?.removeEventListener('abort', forwardAbort);
      if (answeredByPhone) {
        try { ac.abort(new Error('answered on phone')); } catch { /* ignore */ }
      }
    }
  }

  async function handleQuestion(request, next) {
    if (!hasApprover()) return next();
    const sessionId = request?.agent?.id;
    if (!sessionId) return next();
    const turnSignal = request.signal;
    if (turnSignal?.aborted) throw abortedError('ask_user_question was aborted before delivery');

    const questionsList = normalizeQuestions(request.questions);
    if (questionsList.length === 0) return next();

    const ac = new AbortController();
    const forwardAbort = () => ac.abort(turnSignal?.reason);
    turnSignal?.addEventListener('abort', forwardAbort, { once: true });
    request.signal = ac.signal;

    const id = nextId('q');
    let settlePhone;
    let rejectPhone;
    const phone = new Promise((resolve, reject) => { settlePhone = resolve; rejectPhone = reject; });
    const entry = {
      id,
      sessionId,
      questions: questionsList,
      createdAt: Date.now(),
      expiresAt: Date.now() + questionTtlMs,
      settle: settlePhone,
      reject: rejectPhone,
      signal: ac.signal,
    };
    entry.onAbort = () => {
      if (questions.get(id) === entry) questions.delete(id);
      clearEntry(entry);
      rejectPhone(abortedError('ask_user_question was aborted before the user answered'));
      notify();
    };
    ac.signal.addEventListener('abort', entry.onAbort, { once: true });
    entry.timer = setTimeout(() => {
      if (questions.get(id) === entry) questions.delete(id);
      clearEntry(entry);
      rejectPhone(abortedError('ask_user_question timed out before the user answered'));
      notify();
    }, questionTtlMs);
    questions.set(id, entry);
    notify();
    log.info(`提问待手机回答 ${id} 会话=${sessionId} 题数=${questionsList.length}`);

    let answeredByPhone = false;
    const phoneP = phone.then((value) => { answeredByPhone = true; return value; });
    phoneP.catch(() => {});
    const hostP = Promise.resolve().then(() => next()).catch((err) => {
      const code = err?.code;
      if (code !== 'NO_PROVIDER' && code !== 'ASK_ABORTED') {
        log.info(`宿主提问回答器异常（继续等手机）：${String(err?.message ?? err)}`);
      }
      return new Promise(() => {});
    });
    try {
      return await Promise.race([hostP, phoneP]);
    } finally {
      if (questions.get(id) === entry) questions.delete(id);
      clearEntry(entry);
      notify();
      turnSignal?.removeEventListener('abort', forwardAbort);
      if (answeredByPhone) {
        try { ac.abort(abortedError('the question was answered on phone')); } catch { /* ignore */ }
      }
    }
  }

  function install(ctx) {
    const disposers = [];
    disposers.push(ctx.on('approval/request', (request, next) => handleApproval(request, next), { global: true, prepend: true }));
    disposers.push(ctx.on('user-questions/request', (request, next) => handleQuestion(request, next), { global: true, prepend: true }));
    log.info('已挂上 approval/request 与 user-questions/request 监听（手机可作答）');
    return () => {
      for (const dispose of disposers) { try { dispose?.(); } catch { /* ignore */ } }
      for (const [, entry] of approvals) {
        clearEntry(entry);
        try { entry.settle('cancelled'); } catch { /* ignore */ }
      }
      approvals.clear();
      for (const [, entry] of questions) {
        clearEntry(entry);
        try { entry.reject(abortedError('随身岸已卸载')); } catch { /* ignore */ }
      }
      questions.clear();
      notify();
    };
  }

  return { install, listPending, decideApproval, answerQuestion, _approvals: approvals, _questions: questions };
}
