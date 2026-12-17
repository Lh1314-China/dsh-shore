import crypto from 'node:crypto';

/**
 * DSH 会话访问 + 消息来源辨别（手机 / 电脑输入框 / 其他通道）。
 * 来源规则与旧版一致：手机 = rpcId 在 sent.jsonl 里；电脑输入框 = source.clientTimeZone 存在；
 * 其余用户消息 = 其他通道（QQ 机器人等）。
 */
export const ORIGIN_LABELS = {
  mobile: '手机（随身岸 2.0）',
  desktop: '电脑输入框（DSH Web GUI）',
  other: '其他通道（QQ 机器人等）',
};

export function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') parts.push('[图片]');
    else if (block.type === 'file') parts.push(`[文件${block.name ? ': ' + block.name : ''}]`);
  }
  return parts.join('\n').trim();
}

export function messageImages(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type !== 'image' || !block.attachment || typeof block.attachment.attachmentId !== 'string') continue;
    const a = block.attachment;
    out.push({
      attachmentId: a.attachmentId,
      mediaType: typeof a.mediaType === 'string' ? a.mediaType : '',
      width: typeof a.width === 'number' ? a.width : 0,
      height: typeof a.height === 'number' ? a.height : 0,
      bytes: typeof a.bytes === 'number' ? a.bytes : 0,
      name: typeof a.name === 'string' ? a.name : '',
    });
  }
  return out;
}

export function classifyOrigin(source, mobileSent) {
  if (!source || typeof source !== 'object') return 'other';
  if (source.kind !== undefined && source.kind !== 'user' && source.kind !== 'retry') return 'other';
  const rpc = source.rpcId;
  if (typeof rpc === 'string' && mobileSent.has(rpc)) return 'mobile';
  if (typeof source.clientTimeZone === 'string' && source.clientTimeZone) return 'desktop';
  return 'other';
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function cwdBase(cwd) {
  if (!cwd) return '';
  return String(cwd).split(/[\\/]/).filter(Boolean).pop() || '';
}

// 0.11.0 P2：子会话（subagent 或 delegationDepth > 0）判定；列表过滤与 turn/end 通知过滤共用。
export function isSubagentSession(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const header = raw.header && typeof raw.header === 'object' ? raw.header : {};
  const origin = raw.origin ?? header.origin ?? null;
  const depth = Number(raw.delegationDepth ?? header.delegationDepth ?? 0) || 0;
  return origin === 'subagent' || depth > 0;
}

// ── 会话列表视图（0.13.2 Phase G）：默认分区/顺序与 DSH 相同 + 手机本地排序/置顶的服务端数据 ──

// 规范化工作区路径用于 cwd ↔ workspace.path 匹配：\ → /、去尾部斜杠、大小写不敏感（Windows 盘符差异）。
export function normalizeWorkspacePath(p) {
  let s = String(p ?? '').trim().replace(/\\/g, '/');
  s = s.replace(/\/+$/, '');
  return s.toLowerCase();
}

export function matchWorkspaceByCwd(workspaces, cwd) {
  const target = normalizeWorkspacePath(cwd);
  if (!target) return null;
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || typeof ws !== 'object') continue;
    if (normalizeWorkspacePath(ws.path) === target) return ws;
  }
  return null;
}

// blank 会话判定：raw.blank 显式 false 优先；否则看 raw.blank === true 或 projection 的 blank（新字段优先，兼容旧路径）。
export function isBlankSession(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw.blank === false) return false;
  if (raw.blank === true) return true;
  const v1 = raw.projectionValues?.sessionListMetadata?.blank;
  if (typeof v1 === 'boolean') return v1;
  const v2 = raw.projections?.values?.sessionListMetadata?.blank;
  if (typeof v2 === 'boolean') return v2;
  return false;
}

// 默认显示顺序（DSH updated 模式）：置顶分区在前、普通在后；两个分区内 updatedAt 降序，同时间按 id 升序。
export function compareSessionOrder(a, b) {
  const ap = a?.pinned === true;
  const bp = b?.pinned === true;
  if (ap !== bp) return ap ? -1 : 1;
  const at = numOrNull(a?.updatedAt) ?? 0;
  const bt = numOrNull(b?.updatedAt) ?? 0;
  if (at !== bt) return bt - at;
  const aid = String(a?.id ?? '');
  const bid = String(b?.id ?? '');
  if (aid === bid) return 0;
  return aid < bid ? -1 : 1;
}

export function orderSessionIds(sessions) {
  return (Array.isArray(sessions) ? sessions.slice() : [])
    .filter((s) => s && typeof s === 'object')
    .sort(compareSessionOrder)
    .map((s) => String(s?.id ?? ''));
}

function workspaceDisplayTitle(ws) {
  const t = typeof ws?.title === 'string' ? ws.title.trim() : '';
  if (t) return t;
  const base = cwdBase(ws?.path);
  if (base) return base;
  const p = typeof ws?.path === 'string' ? ws.path.trim() : '';
  if (p) return p;
  return '未命名工作区';
}

// 规范化 registry.list() 返回值；任一工作区条目字段缺失/非法（无 id、sessionIds 非数组）→ 返回 null 触发降级。
function normalizeWorkspaceList(workspaces) {
  if (!Array.isArray(workspaces)) return null;
  const out = [];
  for (const ws of workspaces) {
    if (!ws || typeof ws !== 'object') return null;
    let rawId;
    try { rawId = ws.id ?? ws.workspaceId; } catch { return null; }
    if (rawId === undefined || rawId === null || String(rawId) === '') return null;
    let rawIds;
    try { rawIds = ws.sessionIds; } catch { return null; }
    if (!Array.isArray(rawIds)) return null;
    out.push({
      id: String(rawId),
      title: workspaceDisplayTitle(ws),
      path: typeof ws.path === 'string' ? ws.path : '',
      sessionIds: rawIds.map((x) => String(x)).filter(Boolean),
    });
  }
  return out;
}

// 纯函数：把已归一化的会话条目按 DSH 规则分组/排序，过滤 blank/archived/重复 id。
//   - workspaces 为 null/非法 → 降级为单个「未分组」分组；
//   - 分组顺序严格按 workspaces 顺序，空 Workspace 保留；不属于任何 Workspace 的会话放末尾「未分组」桶；
//   - 一个会话只归入第一个包含它的 Workspace（重复 id 防御）；
//   - groups[].sessionIds / sessions 均按默认显示顺序（pinned 前、updatedAt desc、id asc）。
export function groupSessionView({ items, workspaces, pinnedSessionIds = [], archivedSessionIds = [] } = {}) {
  const pins = Array.isArray(pinnedSessionIds)
    ? pinnedSessionIds.map((x) => String(x)).filter(Boolean)
    : [];
  const archived = Array.isArray(archivedSessionIds)
    ? archivedSessionIds.map((x) => String(x)).filter(Boolean)
    : [];
  const pinSet = new Set(pins);
  const archivedSet = new Set(archived);

  const seen = new Set();
  const visible = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== 'object') continue;
    const id = String(it.id ?? '');
    if (!id || seen.has(id)) continue;
    if (it.blank === true) continue;
    if (archivedSet.has(id)) continue;
    seen.add(id);
    visible.push({ ...it, id, pinned: pinSet.has(id), workspaceId: '', workspaceTitle: '' });
  }
  const byId = new Map(visible.map((s) => [s.id, s]));
  const wsList = normalizeWorkspaceList(workspaces);
  const groups = [];

  if (!wsList) {
    const ordered = visible.slice().sort(compareSessionOrder);
    groups.push({ id: '', title: '', path: '', sessionIds: ordered.map((s) => s.id) });
  } else {
    const assigned = new Set();
    for (const ws of wsList) {
      const memberSeen = new Set();
      const memberIds = [];
      for (const sid of ws.sessionIds) {
        if (assigned.has(sid) || memberSeen.has(sid)) continue;
        if (!byId.has(sid)) continue;
        memberSeen.add(sid);
        assigned.add(sid);
        memberIds.push(sid);
      }
      const ordered = memberIds.map((sid) => byId.get(sid)).sort(compareSessionOrder);
      for (const s of ordered) {
        s.workspaceId = ws.id;
        s.workspaceTitle = ws.title;
      }
      groups.push({ id: ws.id, title: ws.title, path: ws.path, sessionIds: ordered.map((s) => s.id) });
    }
    const orphans = visible.filter((s) => !assigned.has(s.id)).sort(compareSessionOrder);
    if (orphans.length) {
      groups.push({ id: '', title: '', path: '', sessionIds: orphans.map((s) => s.id) });
    }
  }

  const sessionOut = [];
  const emitted = new Set();
  for (const g of groups) {
    for (const sid of g.sessionIds) {
      if (emitted.has(sid)) continue;
      const s = byId.get(sid);
      if (!s) continue;
      emitted.add(sid);
      sessionOut.push(s);
    }
  }
  return {
    sessions: sessionOut,
    groups,
    pinnedSessionIds: pins.slice(),
    archivedSessionIds: archived.slice(),
  };
}

// 读宿主 workspaceRegistry（try/catch 安全）；取不到/调用抛错/字段非法 → 降级（不修改 registry 数据）。
async function readWorkspaceRegistry(ctx) {
  const degraded = { ok: false, workspaces: null, pinnedSessionIds: [], archivedSessionIds: [] };
  let svc = null;
  try {
    svc = (typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined) ?? ctx?.workspaceRegistry ?? null;
  } catch { svc = null; }
  if (!svc || typeof svc.list !== 'function') return degraded;
  try {
    const rawList = await svc.list();
    const ws = normalizeWorkspaceList(rawList);
    if (!ws) return degraded;
    const pinnedRaw = svc.pinnedSessionIds;
    const archivedRaw = svc.archivedSessionIds;
    const pinned = Array.isArray(pinnedRaw) ? pinnedRaw.map((x) => String(x)).filter(Boolean) : [];
    const archived = Array.isArray(archivedRaw) ? archivedRaw.map((x) => String(x)).filter(Boolean) : [];
    return { ok: true, workspaces: ws, pinnedSessionIds: pinned, archivedSessionIds: archived };
  } catch {
    return degraded;
  }
}

export function createSessionsApi({ ctx, cfg, mobileSent, rememberMobileSent, log, onDetailFresh }) {
  const debug = (tag, value) => {
    if (typeof value === 'string') log.debug(`${tag} ${value}`);
    else { try { log.debug(`${tag} ${JSON.stringify(value)}`); } catch { /* ignore */ } }
  };

  // 详情缓存（SWR + 后台重建）：readSession 要解压/解析整个会话（大会话 ~1s），
  // 不能让手机每次刷新都干等它。事件到来只把缓存标脏；手机请求先拿旧数据秒回，
  // 同时后台重建一次；重建完推 SSE 'detail' 信号，手机再拉就拿到新的（此时已缓存）。
  // 没有手机来请求（没人在看这个会话）时不做任何重建，省 CPU。
  const detailCache = new Map();
  const DETAIL_TTL_MS = 300000;
  const DETAIL_MAX = 8;
  // readSession 读整个会话文件，可能挂住（磁盘锁/大文件）；给上限，避免 building 永久卡住
  const READ_TIMEOUT_MS = Math.max(200, Number(cfg?.detailReadTimeoutMs) || 30000);
  // 同一会话两次全量重建的最小间隔（默认 2s，leading+trailing 合并窗口）：防止一轮工具调用把 CPU 钉在连续解析上
  const REBUILD_MIN_INTERVAL_MS = Math.max(0, cfg?.rebuildMinIntervalMs === undefined ? 2000 : (Number(cfg.rebuildMinIntervalMs) || 0));
  const inflight = new Map();

  function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
      if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function clearEntryTimer(entry) {
    if (entry?.timer) {
      try { clearTimeout(entry.timer); } catch { /* ignore */ }
      entry.timer = null;
    }
  }

  function trimDetailCache() {
    while (detailCache.size > DETAIL_MAX) {
      const oldest = detailCache.keys().next().value;
      const old = detailCache.get(oldest);
      clearEntryTimer(old);
      detailCache.delete(oldest);
    }
  }

  // 节流调度：同一会话两次重建开始时间至少隔 REBUILD_MIN_INTERVAL_MS。
  // 已有实时的定时器就不再重复排；没定时器时由下一次 GET 触发（没人在看就不白读）。
  function scheduleRebuild(key, entry) {
    if (!entry || entry.building || entry.timer) return;
    const since = Date.now() - (entry.lastStartAt || 0);
    const wait = Math.max(0, REBUILD_MIN_INTERVAL_MS - since);
    if (wait <= 0) { startRebuild(key, entry); return; }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const cur = detailCache.get(key);
      if (cur !== entry) return;
      startRebuild(key, entry);
    }, wait);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  // 后台重建：同一时刻只跑一个；期间来的事件（invalidateDetail）只记 dirty，
  // 等这次重建完再补一次（同样受最小间隔约束）。invalidateDetail 不会把 fresh 改回 true；
  // 只有真正 rebuild 成功才标 fresh，避免「重建期间的事件被旧快照吞掉」。
  function startRebuild(key, entry) {
    if (entry.building) return;
    clearEntryTimer(entry);
    entry.building = true;
    entry.dirty = false;
    entry.lastStartAt = Date.now();
    buildDetailFull(key).then((data) => {
      const cur = detailCache.get(key);
      if (cur !== entry) { entry.building = false; return; } // 已被淘汰/替换，旧快照丢弃
      cur.data = data;
      cur.at = Date.now();
      cur.fresh = true;
      cur.building = false;
      try { onDetailFresh?.(key); } catch { /* ignore */ }
      if (cur.dirty) {
        cur.dirty = false;
        cur.fresh = false;
        scheduleRebuild(key, cur);
      }
    }).catch((err) => {
      entry.building = false;
      entry.dirty = false;
      debug('detail.rebuild.error', { id: key, error: String(err?.message ?? err) });
    });
  }

  async function getFullDetail(key) {
    let entry = detailCache.get(key);
    if (!entry) {
      // 冷读合并：同一会话并发多个首次请求只解析一次
      if (inflight.has(key)) {
        const data = await inflight.get(key);
        const ready = detailCache.get(key);
        if (ready) return ready.data;
        const e = { at: Date.now(), lastStartAt: Date.now(), data, fresh: true, building: false, dirty: false, timer: null };
        detailCache.set(key, e);
        trimDetailCache();
        return e.data;
      }
      const startedAt = Date.now();
      const p = buildDetailFull(key);
      inflight.set(key, p);
      let data;
      try { data = await p; }
      finally { if (inflight.get(key) === p) inflight.delete(key); }
      entry = detailCache.get(key);
      if (!entry) {
        entry = { at: Date.now(), lastStartAt: startedAt, data, fresh: true, building: false, dirty: false, timer: null };
        detailCache.set(key, entry);
        trimDetailCache();
      }
      return entry.data;
    }
    // LRU：命中就挪到 Map 末尾（淘汰的是最久没被请求的条目）
    detailCache.delete(key);
    detailCache.set(key, entry);
    const expired = Date.now() - entry.at >= DETAIL_TTL_MS;
    if (!entry.fresh || expired) {
      entry.fresh = false;
      scheduleRebuild(key, entry); // 不 await：先回旧数据
    }
    return entry.data;
  }

  function invalidateDetail(id) {
    const key = String(id);
    const entry = detailCache.get(key);
    if (!entry) return;
    entry.fresh = false;
    // 重建窗口里到来的事件不能丢：标 dirty，等这次 rebuild 完成后补一次
    if (entry.building) entry.dirty = true;
  }

  async function loadSessionView() {
    let rawItems = [];
    let source = 'controller';
    try {
      const result = await ctx.sessionController.list({}, AbortSignal.timeout(20000));
      rawItems = Array.isArray(result) ? result : (result?.items ?? []);
    } catch (err) {
      debug('list.controller.error', String(err?.message ?? err));
      source = 'sessionQuery';
      try {
        rawItems = await ctx.sessionQuery.listSessions(AbortSignal.timeout(20000));
      } catch (err2) {
        debug('list.query.error', String(err2?.message ?? err2));
        throw err2;
      }
    }
    debug('list.source', source);

    const reg = await readWorkspaceRegistry(ctx);
    const items = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const header = raw.header ?? {};
      const id = raw.sessionId ?? raw.id ?? header.id;
      if (!id) continue;
      if (isSubagentSession(raw)) continue;
      let agent = null;
      try { agent = ctx.get?.('agents')?.get?.(id) ?? null; } catch { /* ignore */ }
      const running = raw.running === true || raw.status === 'running' || agent?.status === 'running' || raw.agent?.status === 'running';
      const projTitle = raw.projections?.values?.title ?? raw.projectionValues?.title;
      const projPreset = raw.projections?.values?.agentPreset;
      const createdAt = numOrNull(raw.createdAt ?? header.createdAt);
      const updatedAt = numOrNull(raw.updatedAt ?? raw.projectionValues?.sessionListMetadata?.lastPromptAt ?? raw.projections?.values?.sessionListMetadata?.lastPromptAt ?? raw.lastPromptAt ?? raw.lastActivityAt ?? raw.lastActiveAt ?? raw.activityAt ?? raw.time ?? header.updatedAt ?? createdAt);
      const lastPromptAt = numOrNull(raw.projectionValues?.sessionListMetadata?.lastPromptAt ?? raw.projections?.values?.sessionListMetadata?.lastPromptAt ?? raw.lastPromptAt ?? null);
      items.push({
        id: String(id),
        title: typeof projTitle === 'string' ? projTitle : (typeof raw.title === 'string' ? raw.title : (typeof raw.name === 'string' ? raw.name : '')),
        cwd: String(raw.cwd ?? header.cwd ?? ''),
        workspace: cwdBase(raw.cwd ?? header.cwd ?? ''),
        running,
        live: raw.live === true || Boolean(agent?.session) || Boolean(raw.active),
        updatedAt,
        createdAt,
        presets: raw.agentPreset ?? projPreset ?? header.agentPreset ?? '',
        workspaceId: '',
        workspaceTitle: '',
        pinned: false,
        blank: isBlankSession(raw),
        lastPromptAt,
      });
    }
    const view = groupSessionView({
      items,
      workspaces: reg.ok ? reg.workspaces : null,
      pinnedSessionIds: reg.pinnedSessionIds,
      archivedSessionIds: reg.archivedSessionIds,
    });
    for (const it of view.sessions) {
      if (!it.title) it.title = `未命名会话 ${it.id.replace(/^session-/, '').slice(0, 8)}`;
    }
    return view;
  }

  // 旧接口保持：返回按分组顺序 + 组内默认显示顺序排好的 sessions 数组。
  async function listSessions() {
    const view = await loadSessionView();
    return view.sessions;
  }

  // 0.13.2 Phase G：完整列表视图 { sessions, groups, pinnedSessionIds, archivedSessionIds }。
  async function listSessionView() {
    const view = await loadSessionView();
    return view;
  }

  function extractMessages(events) {
    const messages = [];
    let title = '';
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const d = ev.data ?? {};
      switch (ev.type) {
        case 'session/title': {
          if (typeof d.title === 'string' && d.title.trim()) title = d.title.trim();
          break;
        }
        case 'user/message': {
          const kind = d.source?.kind;
          if (kind !== 'user' && kind !== 'retry' && kind !== undefined) break;
          const text = messageText(d.content);
          const images = messageImages(d.content);
          if (text || images.length) {
            messages.push({
              seq: ev.seq,
              time: ev.time ?? null,
              role: 'user',
              text,
              origin: classifyOrigin(d.source, mobileSent),
              ...(images.length ? { images } : {}),
            });
          }
          break;
        }
        case 'assistant/message': {
          const text = messageText(d.message?.content);
          const images = messageImages(d.message?.content);
          const interrupted = d.interrupted === true;
          if (text || interrupted || images.length) {
            messages.push({
              seq: ev.seq,
              time: ev.time ?? null,
              role: 'assistant',
              text: text || (interrupted ? '（被中断）' : ''),
              interrupted,
              ...(images.length ? { images } : {}),
            });
          }
          break;
        }
        case 'tool/call': {
          messages.push({
            seq: ev.seq,
            time: ev.time ?? null,
            role: 'tool',
            name: typeof d.name === 'string' ? d.name : 'tool',
            args: typeof d.arguments === 'string' ? d.arguments.slice(0, 300) : '',
          });
          break;
        }
        case 'tool/result': {
          if (d.message?.isError === true) {
            const text = messageText(d.message?.content);
            messages.push({ seq: ev.seq, time: ev.time ?? null, role: 'tool_error', text: text.slice(0, 600) || '工具调用失败' });
          }
          break;
        }
        case 'turn/end': {
          const kind = d.reason?.kind;
          if (kind && kind !== 'completed' && kind !== 'aborted') {
            messages.push({ seq: ev.seq, time: ev.time ?? null, role: 'info', text: `本轮结束：${kind}` });
          }
          break;
        }
        default:
          break;
      }
    }
    return { title, messages };
  }

  // 首屏/每页条数：只发最近一屏，手机经 Funnel 的响应从 118KB 降到几 KB；更早的消息由用户上滑时再拉
  const DETAIL_PAGE_MSGS = 20;
  // 每页最多带最近 8 次工具调用（再多会撑爆响应和 DOM）；更早的工具调用手机上不显示，
  // 也不再插提示行占位置（DSH 本体/会话文件里完整保留）。
  const DETAIL_PAGE_TOOLS = 8;

  async function buildDetailFull(id) {
    let snap;
    try {
      snap = await withTimeout(
        Promise.resolve().then(() => ctx.sessionQuery.readSession(id, AbortSignal.timeout(READ_TIMEOUT_MS))),
        READ_TIMEOUT_MS + 100,
        'readSession',
      );
    } catch (err) {
      debug('detail.read.error', { id, error: String(err?.message ?? err) });
      throw err;
    }
    const events = Array.isArray(snap?.events) ? snap.events : [];
    const { title, messages } = extractMessages(events);
    const header = snap?.session ?? {};
    let running = false;
    try {
      const agent = ctx.get('agents')?.get?.(id);
      running = agent?.status === 'running';
    } catch { /* ignore */ }
    debug('detail.sample', { id, events: events.length });
    return {
      id,
      title: title || `未命名会话 ${String(id).replace(/^session-/, '').slice(0, 8)}`,
      cwd: String(header.cwd ?? ''),
      workspace: cwdBase(header.cwd ?? ''),
      running,
      messages,
      eventCount: events.length,
    };
  }

  async function sessionDetail(id, opts = {}) {
    const key = String(id);
    const full = await getFullDetail(key);
    const beforeRaw = Number(opts?.beforeSeq);
    const beforeSeq = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : null;
    const all = full.messages;
    const pool = beforeSeq != null ? all.filter((m) => (m.seq ?? 0) < beforeSeq) : all;
    const nonTool = pool.filter((m) => m.role !== 'tool' && m.role !== 'tool_error');
    // 先定「倒数第 20 条非工具消息」的 seq 作为本页边界，再在边界之后取：
    //   - 全部非工具消息（正好最多 20 条）
    //   - 最近 8 条工具调用（一次工具风暴 200+ 条也不撑爆响应/DOM）
    // 更早的工具调用手机上直接不显示（不再插一行计数说明占位置）；DSH 本体完整保留。
    const cutoff = nonTool.length > DETAIL_PAGE_MSGS
      ? Number(nonTool[nonTool.length - DETAIL_PAGE_MSGS].seq)
      : -Infinity;
    const inRange = pool.filter((m) => (Number.isFinite(cutoff) ? (Number(m.seq) || 0) >= cutoff : true));
    const nonToolKept = inRange.filter((m) => m.role !== 'tool' && m.role !== 'tool_error');
    const toolsInRange = inRange.filter((m) => m.role === 'tool' || m.role === 'tool_error');
    const keptTools = toolsInRange.slice(-DETAIL_PAGE_TOOLS);
    const kept = [...nonToolKept, ...keptTools].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const oldestSeq = kept.length ? Math.min(...kept.map((m) => Number(m.seq) || 0)) : null;
    const hasMore = oldestSeq != null ? all.some((m) => (Number(m.seq) || 0) < oldestSeq) : false;
    debug('detail.page', { id, beforeSeq, count: kept.length, hasMore });
    return {
      id: full.id,
      title: full.title,
      cwd: full.cwd,
      workspace: full.workspace,
      running: full.running,
      messages: kept,
      truncated: hasMore,
      hasMore,
      oldestSeq,
      eventCount: full.eventCount,
    };
  }

  /** 把手机发来的图片存进 DSH 附件库，返回原生 image block 需要的元数据
   *  0.10.0 P1-2：不再计算 fresh、不再在请求失败时删除附件对象（并发请求可共享同一内容寻址对象，
   *  自动删除会互删另一条成功消息正在引用的图）；孤儿对象留给将来离线清理。 */
  async function saveImageAttachment({ data, mediaType, name }) {
    const attachments = ctx.get?.('attachments');
    if (!attachments || typeof attachments.saveImage !== 'function') {
      throw new Error('附件服务没挂上（ctx.get("attachments") 为空）');
    }
    const ref = await attachments.saveImage({ data, mediaType, name });
    return {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...(ref.name === undefined ? {} : { name: ref.name }),
    };
  }

  // 手机补发幂等：客户端带同一个 clientId 重发（网络抖动/离线队列）时只 prompt 一次
  const handledRequests = new Map();
  function rememberHandledRequest(id) {
    handledRequests.set(id, Date.now());
    while (handledRequests.size > 500) {
      const oldest = handledRequests.keys().next().value;
      handledRequests.delete(oldest);
    }
  }

  async function promptSession(id, text, images = [], opts = {}) {
    const cid = typeof opts?.clientId === 'string' && /^[A-Za-z0-9_-]{12,80}$/.test(opts.clientId) ? opts.clientId : '';
    const requestId = cid || crypto.randomUUID();
    if (handledRequests.has(requestId)) {
      return { accepted: true, duplicate: true };
    }
    const content = [];
    const body = String(text ?? '').trim();
    if (body) content.push({ type: 'text', text: body });
    for (const img of Array.isArray(images) ? images : []) {
      if (!img || typeof img.attachmentId !== 'string') continue;
      const attachment = {
        attachmentId: img.attachmentId,
        mediaType: img.mediaType,
        bytes: img.bytes,
        width: img.width,
        height: img.height,
      };
      if (typeof img.name === 'string' && img.name) attachment.name = img.name;
      content.push({ type: 'image', attachment });
    }
    if (!content.length) throw new Error('消息不能为空');
    const request = {
      sessionId: id,
      content,
      requestId,
      mode: 'queue',
    };
    const result = await ctx.sessionController.prompt(request, AbortSignal.timeout(20000));
    rememberMobileSent(requestId, id);
    rememberHandledRequest(requestId);
    invalidateDetail(id);
    return result ?? { accepted: true };
  }

  async function cancelSession(id) {
    const out = await ctx.sessionController.cancel({ sessionId: id });
    invalidateDetail(id);
    return out;
  }

  async function createSession() {
    const request = {};
    const cwd = String(cfg.newSessionCwd || '').trim();
    let matched = null;
    if (cwd) {
      const reg = await readWorkspaceRegistry(ctx);
      if (reg.ok && Array.isArray(reg.workspaces)) {
        matched = matchWorkspaceByCwd(reg.workspaces, cwd);
      }
    }
    // 0.13.2 Phase G：能匹配到 Workspace 时只传 workspaceId（gateway 拒绝 workspaceId 与 cwd 并存）；
    // 匹配不到/无 workspaceRegistry 时退回 { cwd }（旧行为）。
    if (matched && matched.id) request.workspaceId = matched.id;
    else if (cwd) request.cwd = cwd;
    const result = await ctx.sessionController.create(request);
    debug('create.result', result);
    return result;
  }

  async function origins(sessionId, limit = 5) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { ok: false, error: 'origins 需要 sessionId' };
    const lim = Math.min(20, Math.max(1, Number(limit) || 5));
    try {
      const snap = await ctx.sessionQuery.readSession(sid);
      const events = Array.isArray(snap?.events) ? snap.events : [];
      const items = [];
      for (const ev of events) {
        if (ev?.type !== 'user/message') continue;
        const d = ev.data ?? {};
        const kind = d.source?.kind;
        if (kind !== 'user' && kind !== 'retry' && kind !== undefined) continue;
        const text = messageText(d.content).replace(/\s+/g, ' ').slice(0, 100);
        if (!text) continue;
        const origin = classifyOrigin(d.source, mobileSent);
        items.push({
          seq: ev.seq,
          time: typeof ev.time === 'number' ? new Date(ev.time).toISOString() : null,
          origin,
          originLabel: ORIGIN_LABELS[origin] || origin,
          rpcId: d.source?.rpcId ?? null,
          text,
        });
      }
      return { ok: true, sessionId: sid, total: items.length, items: items.slice(-lim) };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  /** 读某会话的待处理队列（agent.inbox 的 nextStep/nextTurn），只读不保证可用 */
  function readQueue(id) {
    let agent = null;
    try { agent = ctx.get('agents')?.get?.(id) ?? null; } catch { agent = null; }
    if (!agent) return { available: false, items: [] };
    const inbox = agent.inbox;
    if (!inbox) return { available: false, items: [] };
    const out = [];
    for (const lane of ['nextStep', 'nextTurn']) {
      const list = Array.isArray(inbox[lane]) ? inbox[lane] : [];
      for (const m of list) {
        if (!m) continue;
        out.push({
          id: String(m.id ?? ''),
          lane: lane === 'nextTurn' ? 'next-turn' : 'next-step',
          text: messageText(m.content).slice(0, 400),
          at: typeof m.createdAt === 'number' ? m.createdAt : (typeof m.time === 'number' ? m.time : null),
        });
      }
    }
    return { available: true, items: out };
  }

  /** 撤回（remove）或插队（steer）一条排队消息 → sessionController.updateQueue */
  async function updateQueueItem(id, itemId, kind) {
    if (kind !== 'remove' && kind !== 'steer') return { ok: false, error: 'action 只能是 remove 或 steer' };
    const iid = String(itemId || '').trim();
    if (!iid) return { ok: false, error: '需要 itemId' };
    try {
      const result = await ctx.sessionController.updateQueue({ sessionId: id, itemId: iid, action: { kind } });
      return { ok: true, result: result ?? null };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  // ── 会话控制：模型 / 推理强度 / 预设切换（走 DSH 宿主公开接口，不直接碰会话文件）──
  async function projectionValues(id) {
    try {
      const p = await ctx.sessionController.projections({ sessionId: id }, AbortSignal.timeout(10000));
      const values = p && p.values && typeof p.values === 'object' ? p.values : {};
      return values;
    } catch { return {}; }
  }

  function normalizeCatalog(cat) {
    const groups = Array.isArray(cat?.groups) ? cat.groups : [];
    return {
      default: cat?.default && typeof cat.default === 'object' ? {
        provider: String(cat.default.provider || ''),
        model: String(cat.default.model || ''),
        ...(cat.default.reasoningEffort ? { reasoningEffort: String(cat.default.reasoningEffort) } : {}),
      } : null,
      groups: groups.map((g) => ({
        id: String(g.id ?? ''),
        name: String(g.name ?? g.id ?? ''),
        models: (Array.isArray(g.models) ? g.models : []).map((m) => ({
          id: String(m.id ?? ''),
          name: String(m.name ?? m.id ?? ''),
          description: m.description ? String(m.description) : '',
          badge: m.badge ? {
            text: typeof m.badge.text === 'string' ? m.badge.text : String(m.badge.text?.zh ?? m.badge.text?.en ?? ''),
            tone: String(m.badge.tone ?? ''),
          } : null,
          reasoning: m.reasoning && Array.isArray(m.reasoning.efforts) ? {
            defaultEffort: m.reasoning.defaultEffort ? String(m.reasoning.defaultEffort) : '',
            efforts: m.reasoning.efforts.map((e) => ({
              id: String(e.id ?? ''),
              name: String(e.name ?? e.id ?? ''),
              description: e.description ? String(e.description) : '',
            })),
          } : null,
        })),
      })),
      failures: (Array.isArray(cat?.failures) ? cat.failures : []).map((f) => ({
        id: String(f.id ?? ''),
        name: String(f.name ?? f.id ?? ''),
        message: String(f.message ?? ''),
      })),
    };
  }

  async function listPresets() {
    const svc = ctx.get?.('agentPresets');
    if (!svc || typeof svc.list !== 'function') return { available: false, list: [] };
    const raw = await svc.list();
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.presets) ? raw.presets : []);
    return {
      available: true,
      list: arr.map((p) => ({
        id: String(p.id ?? ''),
        name: String(p.name ?? p.id ?? ''),
        description: p.description ? String(p.description) : '',
        isDefault: p.isDefault === true,
        broken: p.broken ? String(p.broken) : '',
      })),
    };
  }

  async function getControls(id) {
    const key = String(id);
    const values = await projectionValues(key);
    // 宿主 projection 的 modelSelection 形状是 { lastUsed?, next? }（各为 {provider,model,reasoningEffort?}）
    // 也兼容直接是平铺的 ModelSelection —— 统一归一成平铺后再发给手机。
    const rawModel = values.modelSelection && typeof values.modelSelection === 'object' ? values.modelSelection : null;
    const flatModel = (m) => (m && typeof m === 'object' && typeof m.provider === 'string' && typeof m.model === 'string')
      ? { provider: m.provider, model: m.model, ...(m.reasoningEffort ? { reasoningEffort: String(m.reasoningEffort) } : {}) }
      : null;
    const currentModel = rawModel ? (flatModel(rawModel.next) || flatModel(rawModel.lastUsed) || flatModel(rawModel)) : null;
    const out = {
      ok: true,
      id: key,
      current: {
        model: currentModel,
        preset: typeof values.agentPreset === 'string' ? values.agentPreset : '',
      },
      catalog: null,
      presets: { available: false, list: [] },
    };
    try {
      const cat = await ctx.sessionController.modelCatalog();
      out.catalog = normalizeCatalog(cat);
      if (!out.current.model && out.catalog.default) out.current.model = out.catalog.default;
    } catch (err) {
      out.catalogError = String(err?.message ?? err);
    }
    try { out.presets = await listPresets(); } catch (err) { out.presets = { available: false, list: [], error: String(err?.message ?? err) }; }
    debug('controls', { id: key, current: out.current, models: out.catalog?.groups?.length ?? 0, presets: out.presets.list.length });
    return out;
  }

  async function selectSessionModel(id, sel) {
    const provider = String(sel?.provider ?? '').trim();
    const model = String(sel?.model ?? '').trim();
    if (!provider || !model) return { ok: false, error: 'provider / model 不能为空' };
    const req = { sessionId: id, provider, model };
    if (typeof sel?.reasoningEffort === 'string' && sel.reasoningEffort) req.reasoningEffort = sel.reasoningEffort;
    try {
      const res = await ctx.sessionController.selectModel(req);
      invalidateDetail(id);
      return { ok: true, selected: res?.selected ?? { provider, model, ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}) } };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  async function selectSessionPreset(id, presetId) {
    const pid = String(presetId ?? '').trim();
    if (!pid) return { ok: false, error: 'preset 不能为空' };
    const svc = ctx.get?.('agentPresets');
    if (!svc || typeof svc.select !== 'function') return { ok: false, error: '宿主没有 agentPresets 服务' };
    try {
      const resolved = await ctx.sessionController.resolveAgent(id);
      const agent = resolved?.agent;
      if (!agent) return { ok: false, error: String(resolved?.error?.message ?? '会话没有可用的 Agent') };
      const value = await svc.select(agent, pid);
      invalidateDetail(id);
      return { ok: true, preset: typeof value === 'string' && value ? value : pid };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  /** 会话重命名：trim 后 1–80 字；走宿主 sessionController.rename */
  async function renameSession(id, title) {
    const clean = String(title ?? '').trim();
    if (!clean) return { ok: false, error: '标题不能为空' };
    if (clean.length > 80) return { ok: false, error: '标题太长（上限 80 字）' };
    try {
      const res = await ctx.sessionController.rename({ sessionId: id, title: clean });
      invalidateDetail(id);
      return { ok: true, title: typeof res?.title === 'string' && res.title ? res.title : clean };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  // 0.11.1 P3-4：搜索结果的可见会话集合（排除 subagent / delegationDepth>0）。
  // search 返回项通常只有 {sessionId, snippet} 不带 header，所以用宿主列表的 header 判断；
  // 宿主列表不可用（抛错）时返回 null，退回只按结果自身字段过滤。
  async function visibleSessionIdSet() {
    const collect = (rawItems) => {
      const set = new Set();
      for (const raw of Array.isArray(rawItems) ? rawItems : []) {
        if (!raw || typeof raw !== 'object') continue;
        if (isSubagentSession(raw)) continue;
        const header = raw.header ?? {};
        const id = raw.sessionId ?? raw.id ?? header.id;
        if (id) set.add(String(id));
      }
      return set;
    };
    try {
      const result = await ctx.sessionController.list({}, AbortSignal.timeout(20000));
      const rawItems = Array.isArray(result) ? result : (result?.items ?? []);
      return collect(rawItems);
    } catch {
      try {
        const rawItems = await ctx.sessionQuery.listSessions(AbortSignal.timeout(20000));
        return collect(rawItems);
      } catch { return null; }
    }
  }

  /** 会话内容搜索：trim 后 1–100 字；走宿主 sessionController.search（15s 超时）；过滤子会话（0.11.1 P3-4） */
  async function searchSessions(query) {
    const q = String(query ?? '').trim();
    if (!q) return { ok: false, error: '搜索关键词不能为空' };
    if (q.length > 100) return { ok: false, error: '搜索关键词太长（上限 100 字）' };
    try {
      const res = await ctx.sessionController.search({ query: q }, AbortSignal.timeout(15000));
      const rawItems = Array.isArray(res?.items) ? res.items : [];
      const visible = await visibleSessionIdSet();
      const items = rawItems
        .filter((it) => it && typeof it === 'object')
        .filter((it) => !isSubagentSession(it))
        .map((it) => ({
          sessionId: String(it.sessionId ?? ''),
          snippet: String(it.snippet ?? ''),
        }))
        .filter((it) => it.sessionId)
        .filter((it) => !visible || visible.has(it.sessionId));
      return { ok: true, items, hasMore: Boolean(res?.hasMore) };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  return {
    listSessions, listSessionView, sessionDetail, promptSession, cancelSession, createSession, origins,
    readQueue, updateQueueItem, invalidateDetail, saveImageAttachment,
    getControls, selectSessionModel, selectSessionPreset, renameSession, searchSessions,
  };
}
