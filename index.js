/**
 * dsh-shore —— 随身岸 2.0（新包）
 *
 * 与旧版 dsh-mobile-console 的差别：
 *   - 认证换成「一次性配对码 → 设备令牌（只存 SHA-256）→ HttpOnly cookie」；多设备、可吊销、可改权限
 *   - 集中 Host/Origin 栅栏；管理面只在工具里（不经 HTTP）
 *   - 状态原子写 + 损坏隔离；日志追加轮转（重载不清空）
 *   - 模块拆分（src/*.js），路由/鉴权/会话/通道各自独立
 *   - 端口错开（8794 / 8795），可与旧版并存
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createLog } from './src/log.js';
import { createStore, ensureDir } from './src/store.js';
import { createAuth } from './src/auth.js';
import { createGate } from './src/gate.js';
import { createSessionsApi, isSubagentSession } from './src/sessions.js';
import { createChannels, choosePrimaryUrls, orderLinkUrls } from './src/channels.js';
import { createInteractions } from './src/interactions.js';
import { createEventsHub } from './src/events.js';
import { createStreamRelay } from './src/stream.js';
import { writePairQr } from './src/qr.js';
import { createHttpHandler } from './src/http.js';
import { createAttachmentReader } from './src/attachments.js';
import { createPushService } from './src/push.js';
import { createNotifier } from './src/notify.js';
import { createFileService } from './src/files.js';
import { createLiveTracker } from './src/live.js';

export const name = 'dsh-shore';
export const inject = ['tools', 'sessionController', 'sessionQuery'];

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
let PKG_VERSION = '0.0.0';
try {
  PKG_VERSION = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).version || PKG_VERSION;
} catch { /* keep default */ }

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PUBLIC_DIR = path.join(PLUGIN_DIR, 'public');

export function apply(ctx, rawConfig = {}) {
  const cfg = {
    host: '127.0.0.1',
    port: 8794,
    lanProxyPort: 8795,
    tunnelBin: '',
    codeTtlMinutes: 10,
    deviceDays: 30,
    cfCooldownMinutes: 5,
    serveoSubdomain: '',
    serveoKey: '',
    preferTailscale: true,
    publicUrl: '',
    preferChannel: 'auto',
    autoStartTunnel: false,
    newSessionCwd: '',
    workspaceRoots: [],
    // 0.13.5 发布前审计 P1-2：留空 = 自动探测（cfg.nodeBin 优先，其次 process.execPath / 环境变量 / PATH / 平台常见路径）
    nodeBin: '',
    debug: false,
    dataDir: '',
    extraHosts: [],
    barkPushUrl: 'https://api.day.app/push',
    barkKey: '',
    telegramBotToken: '',
    telegramChatId: '',
    // 0.11.0：push endpoint 白名单追加（默认常见推送服务见 src/push.js）、SSE 连接最长寿命（秒，0 关闭）、文件读取上限（字节）
    pushAllowedHosts: [],
    sseMaxLifetimeSec: 1800,
    filesMaxBytes: 4 * 1024 * 1024,
    // 0.13.3 Phase H：分片上传总大小上限（默认 64MB，夹在 4MB..512MB）
    filesMaxUploadBytes: 64 * 1024 * 1024,
    ...rawConfig,
  };
  const logger = ctx.logger ?? console;
  const dataDir = cfg.dataDir ? String(cfg.dataDir) : path.join(DSH_HOME, 'shore');
  const log = createLog({ dir: dataDir, debug: Boolean(cfg.debug), logger });
  log.info(`启动 dsh-shore v${PKG_VERSION}（${cfg.host}:${cfg.port}，数据目录 ${dataDir}）`);

  const store = createStore({ dataDir, log });
  const codeTtlMs = Math.max(1, Number(cfg.codeTtlMinutes) || 10) * 60 * 1000;
  const deviceDays = Math.max(1, Number(cfg.deviceDays) || 30);

  // ── 手机上的实时信号（SSE）：会话事件 / 待办变化 → 推一个「刷新」信号 ──
  const sseLifetimeSec = Number(cfg.sseMaxLifetimeSec);
  const events = createEventsHub({
    log,
    maxLifetimeMs: Number.isFinite(sseLifetimeSec) && sseLifetimeSec > 0 ? sseLifetimeSec * 1000 : 0,
  });

  // 0.13.0 Phase F：逐 token 文本流（只转发 assistant 的 text-delta，经 SSE `event: stream` 发出）
  const streamRelay = createStreamRelay({ events, log });

  // ── 通知：Web Push（RFC8291 正文）+ Bark / Telegram 备用通道（index.js 统一走 notifier）──
  const push = createPushService({ dataDir, log, pushAllowedHosts: cfg.pushAllowedHosts });
  const notifier = createNotifier({ cfg, log, fetchImpl: globalThis.fetch, push });

  // 0.13.5 发布前审计 P0-1 / P1-1：设备被吊销 / 权限变更 / 登出 / e2ee 变更时，
  // 统一在这里关掉该设备已建立的 SSE 并清理其 Web Push 订阅。
  const auth = createAuth({
    store,
    log,
    codeTtlMs,
    deviceDays,
    onDeviceInvalidated: (deviceId, reason) => {
      try { events.closeDevice?.(deviceId, reason || 'device_changed'); } catch { /* ignore */ }
      try { push.removeByDevice?.(deviceId); } catch { /* ignore */ }
    },
  });
  let lastPendingIds = new Set();
  function pendingBodyText(approvals, questions) {
    const parts = [];
    if (approvals > 0) parts.push(`${approvals} 个审批`);
    if (questions > 0) parts.push(`${questions} 个提问`);
    return `有 ${parts.join('、')}在等你`;
  }
  function maybePushPending() {
    try {
      if (!notifier.hasAnyChannel()) return;
      const p = interactions.listPending();
      const approvals = Array.isArray(p?.approvals) ? p.approvals : [];
      const questions = Array.isArray(p?.questions) ? p.questions : [];
      const ids = new Set([
        ...approvals.map((a) => 'a:' + a.id),
        ...questions.map((q) => 'q:' + q.id),
      ]);
      const fresh = [...ids].filter((x) => !lastPendingIds.has(x));
      lastPendingIds = ids;
      if (!fresh.length) return;
      if (typeof events.count === 'function' && events.count() > 0) return; // 页面开着就不重复推
      const body = approvals.length || questions.length
        ? pendingBodyText(approvals.length, questions.length)
        : '点开随身岸查看待确认事项';
      notifier.notify({ title: '有待确认的事项', body, tag: 'pending' }).catch(() => {});
    } catch { /* ignore */ }
  }

  // ── 手机上答审批 / 答提问（waterfall 竞争：手机与宿主谁先答谁赢）──
  const interactions = createInteractions({
    log,
    onChange: () => { events.broadcast('', 'pending'); maybePushPending(); },
    hasApprover: () => auth.list().some((d) => !d.revoked && d.permission !== 'readonly' && (!d.expiresAt || d.expiresAt > Date.now())),
  });

  // ── 来源辨别：sent.jsonl 里记手机发出的 requestId ──
  const sentFile = path.join(dataDir, 'sent.jsonl');
  const mobileSent = new Set();
  try {
    for (const line of fs.readFileSync(sentFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row.requestId === 'string') mobileSent.add(row.requestId);
      } catch { /* skip bad line */ }
    }
  } catch { /* first run */ }
  function rememberMobileSent(requestId, sessionId) {
    mobileSent.add(requestId);
    try {
      ensureDir(dataDir);
      fs.appendFileSync(sentFile, JSON.stringify({ requestId, sessionId, at: Date.now() }) + '\n', 'utf8');
      // sent.jsonl 简单轮转：超过 2MB 只留最近 300 行（文件不大的情况下顺手做）
      try {
        if (fs.statSync(sentFile).size > 2 * 1024 * 1024) {
          const lines = fs.readFileSync(sentFile, 'utf8').split(/\r?\n/).filter(Boolean);
          fs.writeFileSync(sentFile, lines.slice(-300).join('\n') + '\n', 'utf8');
        }
      } catch { /* ignore */ }
    } catch { /* ignore */ }
  }

  // 附件对象库：内容寻址路径 $DSH_HOME/attachments/v1/objects/<前2位>/<sha256>
  // 只读（看图片用）；0.10.0 P1-2 起请求失败不再自动删除附件对象（避免并发互删）。
  const ATTACH_ROOT = path.join(DSH_HOME, 'attachments', 'v1', 'objects');
  const sessions = createSessionsApi({
    ctx,
    cfg,
    mobileSent,
    rememberMobileSent,
    log,
    onDetailFresh: (sid) => events.broadcast(sid, 'detail'),
  });
  const channels = createChannels({ pluginDir: PLUGIN_DIR, cfg, dataDir, log });
  const extraHosts = Array.isArray(cfg.extraHosts) ? [...cfg.extraHosts] : [];
  if (String(cfg.publicUrl || '').trim()) {
    try { extraHosts.push(new URL(String(cfg.publicUrl).trim()).hostname); } catch { /* ignore */ }
  }
  const gate = createGate({
    port: cfg.port,
    lanIps: channels.lanIps,
    getTunnelHosts: channels.tunnelHosts,
    extraHosts,
  });
  const recent = [];
  // 给 H5 读图片附件用：只放行图片魔数 + ≤10MB（实现见 src/attachments.js，可单测）
  const readAttachment = createAttachmentReader({ root: ATTACH_ROOT });
  // 工作区文件只读（0.7.0）：workspaceRoots 为空时回退到 newSessionCwd；再空就是没有根（UI 会明说未配置）
  const configuredRoots = Array.isArray(cfg.workspaceRoots)
    ? cfg.workspaceRoots.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
    : [];
  const fallbackCwd = typeof cfg.newSessionCwd === 'string' ? cfg.newSessionCwd.trim() : '';
  const workspaceRoots = configuredRoots.length ? configuredRoots : (fallbackCwd ? [fallbackCwd] : []);
  const rawUploadMax = Number(cfg.filesMaxUploadBytes);
  const filesMaxUploadBytes = Number.isFinite(rawUploadMax) && rawUploadMax > 0
    ? Math.min(512 * 1024 * 1024, Math.max(4 * 1024 * 1024, Math.floor(rawUploadMax)))
    : 64 * 1024 * 1024;
  const files = createFileService({ roots: workspaceRoots, log, maxFileBytes: cfg.filesMaxBytes, maxUploadBytes: filesMaxUploadBytes });
  log.info(`工作区只读根数量：${files.listRoots().length}${configuredRoots.length ? '' : (fallbackCwd ? '（回退到 newSessionCwd）' : '（未配置 workspaceRoots）')}`);
  // 轻量实时进度（turn/start → tool/call → turn/end），无定时器纯内存
  const live = createLiveTracker();
  // 前端资源指纹：app.js 改过 mtime 就变 → 手机页面轮询 /api/version 能弹出「有新版本」提示
  let assetTag = PKG_VERSION;
  try {
    const st = fs.statSync(path.join(PUBLIC_DIR, 'app.js'));
    assetTag = `${PKG_VERSION}-${Math.round(st.mtimeMs).toString(36)}`;
  } catch { /* keep version */ }
  const handler = createHttpHandler({ publicDir: PUBLIC_DIR, auth, gate, sessions, interactions, events, recent, log, readAttachment, version: PKG_VERSION, assetTag, push, files, live, notifier });

  let server = null;
  const listen = () => {
    if (server) return;
    server = http.createServer(handler);
    server.on('error', (err) => {
      log.error(`HTTP 监听失败 ${cfg.host}:${cfg.port}: ${String(err?.message ?? err)}`);
    });
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.listen(cfg.port, cfg.host, () => {
      // 0.11.1 P3-7：支持 port: 0（测试/临时端口），日志与 shore status 都报实际监听端口
      const bound = (() => { try { const a = server?.address?.(); return a && typeof a === 'object' ? a.port : cfg.port; } catch { return cfg.port; } })();
      log.info(`已监听 http://${cfg.host}:${bound}`);
    });
  };
  const shutdown = () => {
    try { streamRelay.flushAll(); } catch { /* ignore */ }
    try { events.closeAll(); } catch { /* ignore */ }
    try { channels.stopAllTunnels(); } catch { /* ignore */ }
    try { channels.stopLanProxy(); } catch { /* ignore */ }
    try { files.cleanupUploads(); } catch { /* ignore */ }
    try {
      server?.closeAllConnections?.();
      server?.close();
    } catch { /* ignore */ }
    server = null;
  };
  ctx.effect(() => {
    listen();
    Promise.resolve(channels.startLanProxy()).catch((err) => log.error(`局域网反代启动异常：${String(err?.message ?? err)}`));
    if (cfg.autoStartTunnel === true) {
      channels.startPublicTunnel()
        .then((r) => { if (!r?.ok) log.error(`隧道自动启动失败：${r?.error ?? 'unknown'}`); })
        .catch((err) => log.error(`隧道自动启动异常：${String(err?.message ?? err)}`));
    }
    return shutdown;
  }, 'dsh-shore.http');

  const disposeInteractions = interactions.install(ctx);
  if (typeof disposeInteractions === 'function') ctx.effect(() => disposeInteractions, 'dsh-shore.interactions');

  // 0.13.0 Phase F：逐 token 文本流来自实时事件 agent/assistant-stream（不是持久化 session/event）
  // frame: start / chunk / end；按 attemptId 关联 turn/step。只转发 text-delta，reasoning/tool 不转。
  const disposeAssistantStream = ctx.on?.('agent/assistant-stream', ({ agent, frame } = {}) => {
    try {
      const sid = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.sessionId ?? '';
      if (sid) streamRelay.onFrame(sid, frame);
    } catch { /* ignore */ }
  }, { global: true });
  if (typeof disposeAssistantStream === 'function') ctx.effect(() => disposeAssistantStream, 'dsh-shore.assistant-stream');

  // session/event 按会话作用域派发 → 根作用域必须带 global
  const disposeSessionEvents = ctx.on?.('session/event', (session, event) => {
    try {
      const type = String(event?.type ?? '');
      const sid = session?.header?.id ?? session?.id ?? '';
      // 轻量进度对所有事件都过一遍（live 自己忽略 delta/未知事件）；原有 invalidate/broadcast 语义不变
      try { live.onEvent(sid, type, event); } catch { /* ignore */ }
      // 0.13.0 Phase F：assistant/chunk → 只把可见 text-delta 走 SSE stream 帧；不 invalidate/broadcast change
      if (type === 'assistant/chunk') {
        try { streamRelay.onChunk(sid, event); } catch { /* ignore */ }
        return;
      }
      // 流式增量（delta/chunk 等）不触发手机端刷新，避免一轮回复里刷屏式重拉详情
      if (/(delta|chunk|partial|thinking|stream)/i.test(type)) return;
      // 0.13.0：assistant/message / step/end / turn/end 先把残余流式文本 flush 出去，
      // 让客户端先收完 stream 帧，再收到随后的 change 帧（清空流式气泡并刷新最终消息）。
      try {
        if (type === 'assistant/message' || type === 'step/end' || type === 'turn/end') streamRelay.onEnd(sid);
      } catch { /* ignore */ }
      // tool/call、tool/result 这类中间事件只广播信号，不把详情标脏：
      // 手机可以刷（命中缓存很便宜），但不必为每个工具事件全量重读会话；
      // 等 assistant/message、turn/end 等非 tool 事件再统一重建。
      if (!/^tool\//.test(type)) {
        try { sessions.invalidateDetail?.(sid); } catch { /* ignore */ }
      }
      events.broadcast(sid, type, event?.seq ?? null);
      // 一轮结束后若手机页面没开着，推一条系统通知（带会话标题作正文）
      // 0.11.0 P2：子会话（subagent / delegationDepth>0）的 turn/end 不推通知（复用列表可见性判断）。
      if (type === 'turn/end' && !isSubagentSession(session) && notifier.hasAnyChannel() && !(typeof events.count === 'function' && events.count() > 0)) {
        const rawTitle = session?.projections?.values?.title
          ?? session?.projectionValues?.title
          ?? session?.header?.title
          ?? '';
        const body = typeof rawTitle === 'string' && rawTitle.trim()
          ? rawTitle.trim().slice(0, 200)
          : '点开随身岸查看最新回复';
        const tag = 'turn-' + String(sid || '').slice(-8);
        notifier.notify({ title: '助手回复了', body, tag }).catch(() => {});
      }
    } catch { /* ignore */ }
  }, { global: true });
  if (typeof disposeSessionEvents === 'function') ctx.effect(() => disposeSessionEvents, 'dsh-shore.session-events');

  async function linkResult(permission, preferOverride) {
    // 每次生成新链接都清掉旧的一次性码：旧链接立即作废，只留最新这条
    try { auth.clearCodes?.(); } catch { /* ignore */ }
    const made = auth.makeCode(permission || 'approve');
    const { code, expiresAt } = made;
    const qs = `?code=${encodeURIComponent(code)}`;
    const publicBase = String(cfg.publicUrl || '').trim().replace(/\/+$/, '');
    const publicUrls = publicBase ? [`${publicBase}/${qs}`] : [];
    const tailscaleUrls = channels.tailscaleBaseUrls().map((b) => `${b}/${qs}`);
    const prefer = String(preferOverride || cfg.preferChannel || 'auto');
    const preferTs = cfg.preferTailscale !== false;
    // 主通道选择（纯函数见 src/channels.js choosePrimaryUrls）：
    //   preferChannel=public    → publicUrl（C: Tailscale Funnel / 任意固定反代）最前
    //   preferChannel=tailscale → 100.x（B: Tailscale 直连）最前
    //   preferChannel=tunnel    → 不使用 public/ts，直接拉起公网隧道（A: serveo 固定子域 …）
    //   auto（默认）             → 有 publicUrl 时 publicUrl 优先（手机通常没装 Tailscale）；
    //                             否则有 100.x 且 preferTailscale!==false 时用 100.x；否则公网隧道
    const chosenPrimary = choosePrimaryUrls({ prefer, preferTailscale: preferTs, publicUrls, tailscaleUrls });
    const primaryUrls = chosenPrimary.primaryUrls;
    let t = null;
    let tunnelUrl = null;
    if (primaryUrls.length === 0) {
      t = await channels.startPublicTunnel();
      const base = t?.ok && t.url ? String(t.url).replace(/\/+$/, '') : '';
      tunnelUrl = base ? `${base}/${qs}` : null;
    }
    // 也把「已经在跑」的隧道地址列进来（用来对比/备用）；主通道仍按上面选的
    const st = channels.tunnelStatus();
    const runningTunnelUrls = [st?.serveoTunnel?.url, st?.tunnel?.url, st?.sshTunnel?.url]
      .filter(Boolean)
      .map((b) => `${String(b).replace(/\/+$/, '')}/${qs}`);
    const tunnelUrls = [...new Set([...(tunnelUrl ? [tunnelUrl] : []), ...runningTunnelUrls])];
    const lanAll = channels.lanBaseUrls().map((b) => `${b}/${qs}`);
    const lanUrls = lanAll.filter((u) => !tailscaleUrls.includes(u));
    const urls = orderLinkUrls({ prefer, primaryUrls, publicUrls, tailscaleUrls, tunnelUrls, lanUrls });
    const chosen = urls[0] || '';
    let qrFile = null;
    try { if (chosen) qrFile = writePairQr(dataDir, chosen); } catch { /* 二维码失败不影响链接 */ }
    const primaryChannel = chosen
      ? (tailscaleUrls.includes(chosen) ? 'tailscale'
        : publicUrls.includes(chosen) ? 'publicUrl'
          : tunnelUrls.includes(chosen) ? (t?.provider || 'tunnel')
            : 'lan')
      : null;
    return {
      ok: urls.length > 0,
      url: chosen || null,
      urls,
      primaryChannel,
      tailscaleUrl: tailscaleUrls[0] || null,
      publicUrl: publicUrls[0] || null,
      tunnelUrl,
      tunnelProvider: t?.provider ?? null,
      lanUrls,
      code,
      permission: made.permission,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlMinutes: codeTtlMs / 60000,
      qrFile,
      ...channels.tunnelStatus(),
      ...(urls.length ? {} : { warning: '没有可用通道：Tailscale 未连上、publicUrl 未配置、隧道没起来、也没有局域网地址' }),
    };
  }

  const disposeTool = ctx.tools.register({
    name: 'shore',
    description: '管理「随身岸 2.0」手机控制台（新包 dsh-shore，与旧 mobile_console 并存）：action=link 生成一次性配对链接（主通道 Tailscale：有 100.x 地址时优先用它、不拉公网隧道；否则自动拉起公网隧道：先 Cloudflare quick，失败退回 serveo（可用注册 key + 固定子域），再退回 localhost.run SSH；同时给局域网链接；可选 permission=readonly|approve|full，默认 approve）；status 看服务/通道/设备/最近请求/待办数/Tailscale 地址；tunnel_start / tunnel_stop 开关隧道；origins 查某会话用户消息来源（要 sessionId，可选 limit）；devices 列设备；revoke 吊销设备（要 deviceId）；set_permission 改设备权限（deviceId + permission）；e2ee 给设备生成端到端加密口令（要 deviceId，返回 key 只显示一次，抄到手机列表页 🔐 面板启用）；e2ee_off 关闭该设备加密（要 deviceId）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['link', 'status', 'tunnel_start', 'tunnel_stop', 'origins', 'devices', 'revoke', 'set_permission', 'e2ee', 'e2ee_off'], description: '要做的动作' },
        sessionId: { type: 'string', description: 'origins 用：会话 id（如 session-…）' },
        limit: { type: 'number', description: 'origins 用：返回最近几条用户消息，默认 5' },
        deviceId: { type: 'string', description: 'revoke / set_permission 用：设备 id' },
        permission: { type: 'string', enum: ['readonly', 'approve', 'full'], description: 'link 或 set_permission 用：权限档位（link 默认 approve）' },
        channel: { type: 'string', enum: ['auto', 'tailscale', 'public', 'tunnel'], description: 'link 用：强制主通道（auto=按配置；tailscale=B 直连；public=C Funnel/固定公网 URL；tunnel=A 公网隧道如 serveo 固定子域）' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const action = String(args?.action ?? 'status');
      if (action === 'status') {
        return {
          ok: true,
          package: 'dsh-shore',
          version: PKG_VERSION,
          listening: Boolean(server?.listening),
          host: cfg.host,
          // 0.11.1 P3-7：port: 0 时返回实际绑定端口（server.address().port）；未监听时回退配置值
          port: (() => { try { const a = server?.address?.(); return a && typeof a === 'object' ? a.port : cfg.port; } catch { return cfg.port; } })(),
          dataDir,
          lanProxy: channels.lanProxyAlive(),
          lanUrls: channels.lanBaseUrls(),
          pingUrls: channels.lanBaseUrls().map((b) => `${b}/__ping`),
          tailscale: { ips: channels.tailscaleIps(), baseUrls: channels.tailscaleBaseUrls() },
          channels: {
            preferChannel: cfg.preferChannel || 'auto',
            preferTailscale: cfg.preferTailscale !== false,
            publicUrl: cfg.publicUrl || '',
            serveoSubdomain: cfg.serveoSubdomain || '',
            serveoKey: Boolean(cfg.serveoKey || channels.hasServeoKey?.()),
          },
          recentRequests: recent.slice(-15),
          ...channels.tunnelStatus(),
          activeCodes: auth.activeCodes(),
          codeTtlMinutes: codeTtlMs / 60000,
          deviceDays,
          devices: auth.list(),
          workspaceRoots: files.listRoots(),
          sseClients: events.count(),
          pending: (() => { const p = interactions.listPending(); return { approvals: p.approvals.length, questions: p.questions.length }; })(),
        };
      }
      if (action === 'tunnel_stop') {
        channels.stopAllTunnels();
        return { ok: true, ...channels.tunnelStatus() };
      }
      if (action === 'tunnel_start') {
        const r = await channels.startPublicTunnel();
        return { ...r, ...channels.tunnelStatus() };
      }
      if (action === 'link') return linkResult(args?.permission, args?.channel);
      if (action === 'origins') return sessions.origins(args?.sessionId, args?.limit);
      if (action === 'devices') return { ok: true, devices: auth.list() };
      if (action === 'revoke') {
        const id = String(args?.deviceId || '').trim();
        if (!id) return { ok: false, error: 'revoke 需要 deviceId' };
        const dev = auth.revoke(id);
        return dev ? { ok: true, revoked: dev.id } : { ok: false, error: 'device not found or already revoked' };
      }
      if (action === 'set_permission') {
        const id = String(args?.deviceId || '').trim();
        const perm = String(args?.permission || '');
        if (!id) return { ok: false, error: 'set_permission 需要 deviceId' };
        const dev = auth.setPermission(id, perm);
        return dev ? { ok: true, device: { id: dev.id, permission: dev.permission } } : { ok: false, error: 'device not found, revoked, or bad permission' };
      }
      if (action === 'e2ee') {
        const id = String(args?.deviceId || '').trim();
        if (!id) return { ok: false, error: 'e2ee 需要 deviceId' };
        const r = auth.e2eeProvision?.(id);
        if (!r) return { ok: false, error: 'device not found or revoked' };
        return {
          ok: true,
          ...r,
          instructions: '把 key 抄到手机「随身岸」列表页的 🔐 面板 → 启用加密。激活后：该设备的 /api JSON 请求/响应、附件图片、SSE change 信号走 AES-256-GCM；SSE ping/静态壳/配对页明文，Web Push 走 RFC8291（见 docs/E2EE.md）。重新生成会替换旧 key，旧口令立即失效，需重新激活。key 只显示这一次。',
        };
      }
      if (action === 'e2ee_off') {
        const id = String(args?.deviceId || '').trim();
        if (!id) return { ok: false, error: 'e2ee_off 需要 deviceId' };
        const dev = auth.e2eeDisable?.(id);
        return dev ? { ok: true, deviceId: dev.id, e2ee: false } : { ok: false, error: 'device not found or revoked' };
      }
      return { ok: false, error: `unknown action: ${action}` };
    },
  });
  if (typeof disposeTool === 'function') ctx.effect(() => disposeTool, 'dsh-shore.tool');

  log.debug('loaded');
}
