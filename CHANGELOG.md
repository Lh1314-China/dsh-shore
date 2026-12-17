# CHANGELOG · dsh-shore

## 0.13.5 — 2026-12-17

发布前独立只读复审修复 + 0.13.x 功能收口（真实发布版）。

- **逐 token 文本流**：订阅宿主实时事件 `agent/assistant-stream`（start/chunk/end，按 attemptId 关联 turn/step），只转发可见正文 `text-delta`（reasoning / tool-call 不转发）；服务端 50ms 合并、单帧 ≤8192 字节；手机端 26ms 打字机逐字揭示（约 77 字/秒，长文本自动加速），最终消息到达后等揭示追上再交棒；E2EE 下 `event: stream` 走同一加密信封。
- **会话列表**：默认分区/顺序与 DSH 一致——按 Workspace 注册顺序分组、未分组最后；置顶分区在前，其余按最近用户提示词时间（`updatedAt`）降序、同时间按 id 升序；空白/已归档/子代理会话隐藏；新会话按 `newSessionCwd` 匹配 Workspace 归属。手机本地置顶（沿用 `shore_favs`）与本地排序（`shore_session_order_v1`，排序模式 ↑/↓ 仅同分区内移动；恢复默认只清手机本地）。
- **工作区文件**：full 权限上传、重命名、删除（目录只删空目录；`.git` 受保护）；>256KB 走分片上传（客户端起始 64KB，失败自动减半至 16KB 重试，连续成功 3 片后翻倍至最高 256KB；每片失败查 `/api/files/upload/status` 校准，最多 6 次尝试；服务端单请求上限 2MB、总大小默认上限 64MB，可配 4MB..512MB）；≤256KB 走直传；大文件下载（>4MB）按 2MB 分片读取；上传会话按设备绑定与配额、10 分钟孤儿临时文件清理、finish 重新校验父目录。
- **多主机切换（轻量版）**：列表页「主机」入口管理多台随身岸地址，一键切换；只传主机列表，不传凭据、不跨源调用；每台首次各自配对，cookie/E2EE/本地置顶与排序各自保存。
- **发布前只读复审修复**：
  - 设备吊销、登出、权限变更、E2EE 切换后立即断开该设备已建立的 SSE 连接（旧连接不再收到 `event: stream` / `event: change`）。
  - Web Push 订阅绑定设备：吊销/登出/E2EE 切换时清理该设备订阅；退订只能删自己的订阅（旧记录按 endpoint 兼容）。
  - 跨平台 `nodeBin` 自动探测（配置 → `process.execPath`（仅 node/node.exe）→ 环境变量 → PATH → 平台常见路径 → `node` 兜底），不再写死 Windows 路径；ssh 路径不再写死盘符；运行时默认 `nodeBin` / `newSessionCwd` 为空。
  - E2EE 解密失败（`E2EE_BAD`）返回带 `x-shore-e2ee-error: bad` 的明文 400 控制响应，客户端归类为 `e2ee_bad` 并提示口令/请求错误，不再误报「可能被中间人降级」。
  - 空 `workspaceRoots` + 空 `newSessionCwd` 时文件根为空（不静默回退 home 或默认 workspace）；读路径与写路径统一拒绝 `:`、控制字符与 Windows 保留名；上传临时文件 0600、按设备配额、shutdown 清理。
- **版本/资源**：`?v=` 与 SW 缓存名统一 **`20261217-1600`**（`shore-shell-20261217-1600`）；测试 266 项：264 pass / 0 fail / 2 skip（Windows 无创建 symlink 权限的环境 skip）。

## 0.13.4 — 2026-12-16

- 分片上传增加 `POST /api/files/upload/status`（owner 绑定、返回 received/nextIndex）；每片失败先查状态再重试，最多 4 次尝试（后续 0.13.5 改为自适应分片最多 6 次）；10 分钟孤儿 `.part` 清理；分片初始 512KB（0.13.5 改为 64KB 起始 + 自适应）；≤4MB 直传网络类失败重试 1 次。

## 0.13.3 — 2026-12-16

- 新增 `POST /api/files/rename`、`POST /api/files/delete`（full 权限、路径安全、`.git` 不受后续版本保护在 0.13.5 补齐）；分片上传/下载（默认总上限 64MB）；多主机切换轻量版（`#/hosts`）；版本/资源 `20261216-1100`。

## 0.13.2 — 2026-12-16

- 会话列表默认与 DSH 同分区（Workspace）同顺序（置顶在前、updatedAt 降序）；隐藏空白/归档/子代理；新建会话按 cwd 归属 Workspace；手机本地置顶（原收藏键迁移）与本地排序；版本/资源 `20261216-1000`。

## 0.13.1 — 2026-12-16

- 逐 token 流源修正为 `agent/assistant-stream`；手机端加 26ms 打字机节流，最终消息到达后等待显示追上再交棒；版本/资源 `20261216-0900`。

## 0.13.0 — 2026-12-16

- 新增逐 token 文本流（SSE `event: stream`）与 full 权限文件上传（`POST /api/files/upload`）；版本/资源 `20261216-0130`。

## 0.12.1 — 2026-12-15

- README 补「安装」小节（`dsh plugin --profile desktop add dsh-shore@latest`、默认监听地址说明、可选外部程序）；npm 页文档链接改为 GitHub 绝对链接。
- `package.json` `files` 补根 `icon.svg`（`exports["./icon"]` 在 npm 安装后可用）；版本 0.12.1（0.12.0 已发布但 README/打包清单略旧且 npm 不允许覆盖，故以 0.12.1 为最终版）。
- 未改代码行为；`node --test` 191 pass / 0 fail；资源版本仍 `20261215-3000`。

## 0.12.0 — 2026-12-15

公开发布版：去个人化 + 跨平台兼容 + 打包卫生（不改功能行为）。

- **去个人化**：README / CHANGELOG / docs / 配置注释 / UI 文案 / 推送标题全部改为中性词（`助手` / `用户` / `随身岸`）；`docs/CONNECT.md` 重写为通用部署指南（占位域名/子域/内网 IP，无个人账号/邮箱/实测记录）；`cordis.patch.yml` 默认 `newSessionCwd: ''`、`workspaceRoots: []`、`nodeBin: ''`、`debug: false`；测试示例域名/IP 改为通用占位（`your-host.example`、RFC 5737 `192.0.2.x`）。`scripts/soak.mjs` 默认 `--base` 改为 `http://127.0.0.1:8794`。
- **跨平台兼容**：
  - `src/channels.js` 新增纯函数 `resolveNodeBin()`（`cfg.nodeBin` → `DSH_SHORE_NODE_BIN`/`NODE_BIN` → 当前 `process.execPath`（仅 node）→ PATH → 平台常见安装路径：Windows `%ProgramFiles%\nodejs\node.exe` / `%LOCALAPPDATA%\Programs\nodejs\node.exe`、macOS `/opt/homebrew/bin/node` / `/usr/local/bin/node`、Linux `/usr/bin/node` / `/usr/local/bin/node`）；全部找不到返回 `''` 并记日志跳过局域网反代。`index.js` 默认 `nodeBin: ''`，删除写死路径。
  - `findTunnelBin()`（后续 0.13.5 托管给 `resolveNodeBin`）：`tunnelBin` 留空时按 `pluginDir/bin/cloudflared(.exe)` → PATH 中 `cloudflared`/`cloudflared.exe` 查找；都无则 quick 隧道返回 `missing-bin` 并提示安装或配置 `tunnelBin`。Windows SSH 路径改为由 `%SystemRoot%` 拼接，不再写死盘符。
  - `killPidForPlatform()`：Windows `taskkill /PID /T /F`；非 Windows `process.kill(pid, sig)`；`server/lan-proxy.js` 不直接调用 `taskkill`。`server/tunnel.js`、`ssh-tunnel.js`、`serveo-tunnel.js` 支持注入 `platform`，非 Windows 走 `child.kill('SIGTERM')`。
  - README 补充兼容性说明（Node ≥22、三平台、可选外部程序；数据目录/回退见发布说明）；`docs/CONNECT.md` 标注 `ssh`/`cloudflared` 外部依赖。
  - 测试：新增 `tests/cross-platform.test.mjs`（`resolveNodeBin` 的 cfg/env/PATH/平台路径优先级与源码默认值；0.13.5 继续扩充跨平台断言）。
- **打包卫生与元数据**：`package.json` → `0.12.0`，删除 `"private": true`，`description` 通用化，新增 `author` / `repository` / `homepage` / `bugs`（`Lh1314-China/dsh-shore`），扩展 `keywords`，保留 `license: MIT` 与 `files` 白名单（不含 `tests/`、`docs/`、`scripts/`、`bin/`）。
- **版本/资源**：`public/index.html` 与 `public/app.js` 资源 `?v=20261215-3000`；`public/sw.js` 缓存名 `shore-shell-20261215-3000`；`tests/pwa-c1.test.mjs` 同步断言；`tests/e2ee-v2.test.mjs` 版本断言 0.12.0 与 CHANGELOG 0.12.0。
- **测试**（当时）：全量 `node --test` **191 pass / 0 fail**（原有 181 条保留，新增 `tests/cross-platform.test.mjs` 跨平台/卫生用例）。

## 0.11.1 — 2026-12-15（Phase E2：修复独立复审 0.11.0 复审 P2-1 + P3-1~7 + 文档）

- **P2-1 SSE `event: close` 明文控制帧导致 E2EE 客户端误报降级（发版前必做）**：
  - 服务端 `src/events.js`：新增 `endClient(client, reason)`；满员驱逐（`reason=evicted`）与寿命到期（`reason=lifetime`）时，**对带 `e2eKey` 的连接不发明文 `event: close\ndata: {}\n\n`**，直接 `cleanup()`/`res.end()`（日志可打 reason）；明文连接保持发 `event: close` 兼容旧客户端。`cleanup(reason)` 记录 `cleanupReason`。
  - 客户端 `public/ui-logic.js`：新增纯函数 `classifySseFrame(frame)` → `{kind:'ping'|'control_close'|'decrypt'|'downgrade', frame, envelope?}`；`public/app.js` E2EE SSE 循环改用该函数：`ping` 忽略、`close` 静默结束循环并走现有 3s 重连（不解析 data、不弹降级）、其它无信封/坏帧仍 `notifyE2eDowngrade()`（P1-1 不放宽）。
  - 测试：`tests/events.test.mjs` 新增 E2EE 驱逐/到期不发明文 close、明文仍收到 close、E2EE change 仍加密可解密；`tests/pwa-c1.test.mjs` 新增 `classifySseFrame` 分类矩阵（close/ping/`{e2e}`/无信封/坏 JSON/非 v1）；`tests/e2ee-v2.test.mjs` 源码接线断言改为 `classifySseFrame(` 与 `e2eDecrypt(cls.envelope, 'GET /api/events')`（随重构更新，非放宽）。
  - 文档：`docs/E2EE.md` 版本头 → 0.11.1，写明 `event: close` 是允许的明文控制帧（非业务数据），E2EE 客户端静默重连不报告警。
- **P3-1 `/api/push/test` 限流**（`src/http.js`）：复用 `checkNotifyTest`（与 `/api/notify/test` 共用同一设备桶，10s/1 次 + 每小时 ≤5 次，成功/失败都计数），超限 `429 {ok:false,error:'rate_limited',retryAfter}` + `Retry-After`，被限流不调用 `push.notify`；测试 `tests/p2-http.test.mjs` 新增连发第二次 429/不调用发送/失败也计数/10s 后恢复。
- **P3-2 live maxRun 生产默认可达**（`src/live.js`）：导出 `LIVE_DEFAULT_MAX_RUN_MS=600000`、`LIVE_DEFAULT_TTL_MS=3600000`；未传 `ttlMs` 时默认 `max(LIVE_DEFAULT_TTL_MS, maxRunMs+300000)`；`get()` 先 normalize 再判 TTL prune，保证默认参数下 10 分钟边界返回 `running:false`（非 null）。测试 `tests/live.test.mjs` 新增默认参数路径（599999 true / 600000 true / 600001 false 非 null / 超过 1h null 且 size=0），原自定义 ttl 测试保留。README 写明「10 分钟无新事件判不在运行；TTL 1 小时清理」。
- **P3-3 `estimateImagePayload` reported 偏保守约 17B**（`public/ui-logic.js` + `public/app.js`）：判断改用 base64 解码后的真实字节（返回 `reported` = 真实字节；`fallbackSize` 仅作解析兜底与独立超限边界）；`app.js` 压缩后 `size` 改为真实 base64 解码字节数（不再含 data URL 前缀）。测试 `tests/pwa-c1.test.mjs` 补恰好 8MB（精确 8*1024*1024 字节）允许（含精确 fallback）、+1 拒绝、fallback 超限拒绝、坏 base64 拒绝。
- **P3-4 subagent 过滤覆盖搜索 + 列表过滤单测**（`src/sessions.js` + 测试）：`searchSessions` 通过宿主会话列表构建可见会话集合（排除 `isSubagentSession`）过滤结果，同时过滤结果自身带子会话标记的项；列表不可用（抛错）时退回仅按结果自身标记过滤不炸。`tests/sessions-manage.test.mjs` 新增 `listSessions` 子会话过滤单测（`header.origin='subagent'` / `header.delegationDepth>0`）与 `searchSessions` 过滤测试，并更新测试 stub 的 `sessionController.list` 返回普通会话以适配可见集判定。
- **P3-5 vapid 校验曲线/配对**（`src/push.js`）：校验 `privateKeyPem` 为 EC `prime256v1`/P-256，且从私钥导出的公钥未压缩点（65B，0x04）与存储 `publicKey` 逐字节一致；不一致/错曲线 → `VAPID_CORRUPT`，不覆盖文件。测试 `tests/p2-push.test.mjs` 新增 P-384 错曲线、P-256 公私钥错配 → 抛 `VAPID_CORRUPT` / subscribe 503 且文件不变；配对正常通过。
- **P3-7 测试端口竞态**（`index.js` + `tests/notify-triggers.test.mjs`）：`apply` 支持 `port: 0`，日志与 `shore status` 的 `port` 返回 `server.address().port` 实际监听端口；`notify-triggers` 改用 `port: 0` + 轮询 `shore status` 读实际端口（移除 `freePort()` TOCTOU 与 2s 预算）。
- **版本/资源/文档**：`package.json` → **0.11.1**；`public/sw.js` 缓存名与 `index.html`/`app.js` `?v=` 统一 **`20261215-2900`**（含 `tests/pwa-c1.test.mjs` 断言与旧版残留检查）；`docs/E2EE.md` 版本头 0.11.1 + close 控制帧语义；README 版本/测试数/限流/live/搜索过滤说明同步。全量测试 173 → **181 pass / 0 fail**（本机连跑 5 次全绿）。

## 0.11.0 — 2026-12-15（Phase E：清旧 P2 清单）

- **P2-1 push 发送超时 + 并发不串行卡死**（`src/push.js`）：每个订阅 `fetch` 带 `AbortSignal.timeout(fetchTimeoutMs)`（默认 10000ms，可注入 `fetchTimeoutMs`/`timeoutSignal`）；多订阅用 `Promise.allSettled` 并发（≤8），单订阅超时/抛错只计 `failed`、记日志（只打 host/错误类型，不打完整 endpoint 与 keys），不影响其它订阅；总耗时不再被一个挂起拖死。404/410 清理保留。测试 `tests/p2-push.test.mjs`（注入 40ms 超时 + 永不 resolve 的 mock fetch + 并发计数）。
- **P2-2 `vapid.json` 损坏不再静默重建**（`src/push.js` + `src/http.js`）：仅当文件不存在时新建（0600）；存在但 JSON 非法/缺字段/PEM 不可用/公钥格式错 → 不覆盖不落盘，抛 `code:'VAPID_CORRUPT'`，日志「vapid.json 损坏，请修复或删除后重新订阅」；`/api/push/key`、`/api/push/subscribe`、`/api/push/test` 明确 503 JSON `{ok:false,error:'vapid_corrupt',message}`，`notify()` 返回 `ok:false`（即使无订阅也检查）。正常文件复用不重写。测试含文件内容/mtime 不变断言。
- **P2-3 push endpoint 白名单（SSRF 打点）**（`src/push.js` + `index.js` + `cordis.patch.yml`）：新增导出 `validatePushEndpoint(endpoint, extraHosts)`：必须 `https`、无用户名/密码、端口 443/默认、主机命中默认白名单（`fcm.googleapis.com`、`android.googleapis.com`、`updates.push.services.mozilla.com`、`push.services.mozilla.com`、`web.push.apple.com`、后缀 `.notify.windows.com`）或配置 `pushAllowedHosts`（精确主机 / `.suffix` / `*.suffix`）。订阅不匹配 → 400 明确错误；发送时再校验一次（旧数据/绕过被拒绝发送、计 `failed`、不删订阅、日志只打 host）。旧测试里 `https://push.example/...` 假订阅改为 `https://fcm.googleapis.com/...`（安全收紧：非白名单域名不再接受）。
- **P2-4 `/api/notify/test` 限流**（`src/http.js`）：同一设备 10s 内至多 1 次且每小时 ≤5 次（`notifyTestMinIntervalMs`/`notifyTestMaxPerHour` 可注入，`now` 可注入便于单测）；超限 429 JSON `{ok:false,error:'rate_limited',retryAfter}` + `Retry-After` 头（秒）；成功和失败（500）都计数；不同设备互不影响。测试 `tests/p2-http.test.mjs` 用注入时钟，不真等。
- **P2-5 SSE 满员驱逐 + 最长寿命**（`src/events.js` + `index.js`）：满员不再静默 503，改为驱逐最老连接（先写 `event: close\ndata: {}\n\n` 再结束并清理定时器），新连接照常接入并记日志；新增每连接最长存活 `maxLifetimeMs`（默认 30 分钟，由配置 `sseMaxLifetimeSec` 控制，默认 1800，0 关闭），到期写 `event: close` 后主动结束（客户端重连），定时器 `unref`，断开/关闭/到期都清理定时器；响应头与 E2EE SSE（`x-shore-e2e`、ping 明文）不变。`tests/events.test.mjs` 旧「满员 503」断言改为驱逐行为（安全/可用性收紧，非放宽），新增注入假定时器的寿命/清理/0 关闭测试。
- **P2-6 live.running 丢 turn/end 不永远 true**（`src/live.js`）：`createLiveTracker({ now, ttlMs, maxRunMs=600000 })`；`get(sid)` 与后续 `onEvent` 前 normalize：`running && now - at > maxRunMs` → `running=false`、`toolName=''`（保留 `lastType`/`at`，TTL 清理保留）。测试假时钟推进 10min+1ms 变 false、区间内仍 true、`turn/end` 正常、TTL 仍生效。
- **P2-7 其它小项**：
  - 文件读取默认上限 8MB → **4MB**（`src/files.js`，配置 `filesMaxBytes` 可调，`index.js` 传入）；README 写明；新测试 4MB 整可读、4MB+1 字节 413「文件太大（上限 4 MB）」。E2EE base64 信封放大（×1.33）在 README/docs/E2EE.md 写明。
  - E2EE 发图体积：`public/ui-logic.js` 新增纯函数 `estimateImagePayload(dataUrl, fallbackSize)` + 常量 `IMAGE_MAX_BYTES=8MB`/`IMAGE_MAX_BASE64_CHARS≈11MB`，按真实 base64 估算原始字节，>8MB 原始或 base64 超限在选择图片阶段提前拒绝（`public/app.js` 接线），不发往服务端；服务端 8MB 图片校验与 16MB 请求体上限/413 保留。**真机未验**。
  - turn/end 通知过滤 subagent：`src/sessions.js` 导出 `isSubagentSession(raw)`（origin=subagent 或 delegationDepth>0），`listSessions` 复用；`index.js` turn/end 推通知前调用，子会话不推。测试 stub 子会话（header.origin / header.delegationDepth / session.origin）不推、普通会话仍推。
  - SW 缓存名与资源版本统一：`public/sw.js` `SHELL_CACHE='shore-shell-20261215-2800'`（加注释提醒同步）；`public/index.html`/`public/app.js` `?v=` 统一 `20261215-2800`；`tests/pwa-c1.test.mjs` 增加一致性断言（SW 缓存版本 == index/app 所有 `?v=` == 2800，旧版不存在）。
  - RFC8291 官方测试向量：**未做（无可靠向量）**（不确定 RFC 8291 Appendix A 精确字节，不编造）；现有 UA 侧反向解密测试保留。
- **版本/收尾**：`package.json` → 0.11.0；`tests` 159 → **173 pass / 0 fail**（新增 `tests/p2-push.test.mjs`、`tests/p2-http.test.mjs` 及 events/live/files/pwa/notify-triggers 补充）。

## 0.10.1 — 2026-12-15（Phase D2：修复独立复审复审 P1-F + 新 P2 + 测试空断言 + 文档）

- **P1-F 客户端 401/409 不再被降级判定吃掉**：
  - `public/ui-logic.js`：`classifyE2eResponse` 改为「有 `x-shore-e2e: 1` 头 → `decrypt`；无头 401 → `unauthorized`；无头 409 → `conflict_plain`；无头 426 → `e2ee_required`；其它缺头 → `downgrade`」。新增纯函数 `decideApiResponse({e2eOn,status,hasE2eHeader,bodyError})`：409 仅 `bodyError === 'e2ee_not_active'` 才放行，其它 409/无 error 一律降级失败。
  - `public/app.js` `api()`：先处理 426；401 在降级判定之前按原逻辑提示登录失效（不读/不用 body、不弹降级 toast）；无头 409 安全读 JSON 仅识别 `e2ee_not_active` → 清本地 key/revoke 缓存（`setE2eRaw('')`）并提示「服务端已关闭端到端加密，已切回明文」；其它 409 → `e2e_downgrade`；其余缺头才走降级。`fetchAttachment` 保持先 401 再加密头；E2EE SSE 保持缺头停止重连。
  - 测试：`tests/e2ee-v2.test.mjs` 重写分类矩阵（有头/无头 × 200/401/409/426/500、409 body `e2ee_not_active` 与非该 error、`decideApiResponse` 决策）；旧「401/409 一律 downgrade」是把 bug 当规格，已改（非放宽）。
- **测试质量修正**：
  - `tests/attachment-rollback.test.mjs`：注入会记账的假 attachments 服务（存对象+可选落盘），断言 `saveImage` 被调用/参数与返回值/`attachmentId`、失败后对象仍可被假服务与磁盘读到、`exists/remove` 调用计数为 0（`remove` 会抛错场景也验证）；保留无 `fresh`/无 `discardNewAttachment`。
  - `tests/tunnel-timers.test.mjs`：第一条改为真正跨代测试：start gen1 → stop → start gen2 → 强触发 gen1 旧超时 → gen2 child 不被 kill、gen2 正常拿到 URL、不触发 onExit、不串代；去掉 generation 会失败。
- **P2-1 端口空闲时忽略 pidfile**：`src/channels.js` `startLanProxy` 在 `probeProxy` 明确 `{free:true}` 时不再采信 pidfile 里的 pid（不杀任何进程），只清掉旧 pidfile 后直接 spawn；仅端口被占且双确认自家时才杀。测试改为「端口空闲 + pidfile 有存活 pid → 不杀、直接 spawn」。
- **P2-2 接管旧反代双确认**：必须探针返回 `provider==='dsh-shore-lan-proxy'` 且 pidfile 存在且 `pidfile.pid === probe.pid` 才允许杀；无 pidfile/pid 不一致 → 记 `lanProxyError`，不杀不 spawn 不重试。`server/lan-proxy.js` 导出纯函数 `probeIdentity(pid)` 保持 `{provider,pid}` 形状（无秘密；同用户本地边界，仅降低误杀、不防同用户恶意进程）。
- **P2-3 启动途中 stop 不再继续拉 serveo**：`src/channels.js` `startPublicTunnel()` 记录 `stopGen` 与启动序号，每个 `await`（cloudflared start / dnsSelfCheck / serveo start / ssh start）后检查 `stoppingAll || gen !== stopGen`，已停止则停掉刚起的子隧道、清 wanted、返回 `{ok:false, reason:'stopped'}` 且不再尝试后续 provider；旧 gen 迟到 resolve 不会误停/误清更新 gen 的隧道。新增两条 channels 测试（慢 start + stop；stop 后新 gen 不受旧 gen 影响）。
- **文档/命令**：README/package.json 测试命令改为 `node --test`（兼容 Node 22/26）；`docs/E2EE.md` 威胁模型删除「防证书替换」过度承诺（诚实说明静态壳/app.js 无 SRI/pinning，主动 MITM 可替换前端脚本拿到 localStorage key），并写明 401/409 是允许但不使用的明文控制响应；README 写明 8795 被非自家占用时不重试、`lanProxyError` 可见（当前无重试入口，需重载/排查）。
- **版本/资源**：`package.json` 0.10.1；`public/index.html` 与 `public/app.js` 静态资源 `?v=20261215-2600`。

## 0.10.0 — 2026-12-15（Phase D：修复独立复审 P0-1 + P1-1~P1-6）

- **P0-1 `POST /api/e2ee/disable` 需要口令证明（HMAC）**：
  - `src/e2ee.js` 新增 `e2eeDisableProof(keyStr)` = `HMAC-SHA256(key, 'shore-e2ee-disable-v1')` base64url（与激活 proof 同编码）；`src/auth.js` 新增 `e2eeDisableWithProof(id, proof)`，`timingSafeEqual` 校验，缺/错 proof 不关闭；设备未启用 E2EE（`e2eKey` 空）时幂等返回 `{ok:true,disabled:false}`。
  - `src/http.js`：`POST /api/e2ee/disable` 读取（自动解密后的）body 8KB 内 `proof`；缺/错 → `400 {ok:false,error:'e2ee_disable_failed',message:'关闭加密需要口令证明'}` 且不关闭；正确才清 key；明文无 `x-shore-e2e:1` 仍先 426。本机工具 `shore e2ee_off` 不经 HTTP，行为不变。
  - 手机 `public/app.js` 🔐 面板关闭按钮用本地 key 计算 disable proof 发送 `{proof}`，失败明确提示，成功才清本地 key。
  - 测试：`tests/e2ee-v2.test.mjs`（明文 426、缺/错/空 proof 400 且仍加密、正确 proof 200 并之后 409、非 e2e 幂等 200、本机 `e2eeDisable` 清盘上 key）；`tests/review-fixes.test.mjs` 原 disable HTTP 测试改为带 proof 正确流程。
- **P1-1 E2EE 模式下拒绝未加密响应（防降级）**：
  - 服务端 `src/http.js`：`sendJson` 加密失败不再回退明文；改为记 error 日志 → `500 {ok:false,error:'e2ee_encrypt_failed',message:'响应加密失败'}`（纯错误、无敏感数据）、无 `x-shore-e2e` 头、`connection: close`；附件 `encryptBytes` 失败走同一 500 纯错误；`createHttpHandler` 支持注入 `encryptJsonImpl` 仅用于测试故障注入。`src/events.js`：SSE 200 响应（e2e 客户端）补 `x-shore-e2e: 1` 头供客户端校验。
  - 客户端 `public/app.js`：本地有 e2e key 时，`api()` 对缺 `x-shore-e2e: 1` 头的响应一律失败（`code:'e2e_downgrade'`，提示「响应未加密，可能被中间人降级；请检查网络或重新启用加密」，限频 5s toast），不解析明文；有头但非 `v1:` 信封/解密失败同样失败；426 走 `e2ee_required` 提示；`/api/version` 明文边界除外。`fetchAttachment` 与 E2EE SSE 同样要求响应头，缺失则报错/停止重连并提示；SSE 非 ping 帧缺 `{e2e}` 信封也提示降级。非 E2EE 设备保持旧行为。
  - 纯函数抽到 `public/ui-logic.js`：`isEncryptedResponse(headers)`、`classifyE2eResponse({e2eOn,status,hasE2eHeader})`。
  - 测试：`tests/e2ee-v2.test.mjs`（加密失败注入 → 500 纯错误/无加密头/connection:close/不泄漏、正常 e2e 响应必带 `x-shore-e2e:1`（含 SSE）、客户端降级判定纯函数）。
- **P1-2 附件孤儿回滚并发互删 → 不再自动删除附件对象**：
  - 采用最稳方案：删除 prompt 失败自动回滚删除附件的逻辑（`sessions.js` 移除 `fresh` 标记与 `discardNewAttachment`；`http.js` `/send` 失败只记日志、不调用 remove；`index.js` 不再为请求失败路径持有 attachmentStore 删除入口）。任何失败都不再 `unlinkSync` 内容寻址附件对象，避免并发请求互删正在使用的共享对象；孤儿对象留给将来离线清理。
  - 测试：`tests/attachment-rollback.test.mjs` 改为断言「永不删/不调用 remove」、失败日志、成功响应不含 `fresh`、并发一成一败文件保留。
- **P1-3 隧道启动超时定时器跨代误杀**：
  - `server/tunnel.js` / `ssh-tunnel.js` / `serveo-tunnel.js`：注入 `spawnImpl/setTimer/clearTimer/startTimeoutMs`，引入 generation 代际校验；启动超时定时器在 settle/stop 时 `clearTimeout`，旧代定时器回调不得 kill 新 child、不得写回旧结果、不得清掉新代计时器句柄；`stop()` 会 settle 待定 start 为 `{ok:false,reason:'stopped'}`；子进程 exit/data/error 旧代事件忽略。
  - 测试：新 `tests/tunnel-timers.test.mjs`（假时钟/假 child/taskkill：start→立刻 stop→推进旧超时不 kill/不 onExit/pending 停止；超时正常触发一次；连续 start/stop 不串代），不真等 30–40s。
- **P1-4 局域网反代 8795 孤儿进程 / 接管**：
  - `server/lan-proxy.js`：接收第三参数 `dataDir`（`channels.js` 传 `[script, targetPort, proxyPort, dataDir]`）；监听成功写 `<dataDir>/lan-proxy.pid`（JSON `{pid,proxyPort,targetPort,startedAt}`），退出/SIGTERM/SIGINT 只清自己的 pidfile；内置 `GET /__lan_proxy_id` 返回 `{provider:'dsh-shore-lan-proxy',pid}` 不代理。
  - `src/channels.js`：`startLanProxy()` 启动前探测 pidfile + `/__lan_proxy_id`，仅识别为自家（provider 匹配或 pidfile 存活且端口探测非外部服务）才 SIGTERM→等待→SIGKILL 并等端口释放后 spawn；非自家占用记日志警告、不杀、不反复 spawn，`lanProxyError` 写入 `tunnelStatus()`/status/health，`lanBaseUrls` 回退保持。`stopLanProxy()`/`stopAllTunnels()`/shutdown 正确 kill、清 pidfile、清重启定时器。进程/端口/定时操作可注入 deps。`index.js` 捕获 startLanProxy 异步异常；shutdown/dispose 保持调用 `stopLanProxy`。
  - 测试：新 `tests/lan-proxy-reap.test.mjs`（自家旧进程被杀后启动、pidfile 存活被杀、非自家占用不杀不 spawn 并报 `lanProxyError`、正常启动与 stop 清理、异常退出 5s 重启与 stop 取消、`buildForwardHeaders`、pidfile 读写只清自己的）。
- **P1-5 `/api/files/*` 权限档位**：
  - `src/http.js`：`GET /api/files/roots|list|read` 要求 approve/full，readonly → `403 {ok:false,error:'forbidden',message:'只读设备不能浏览工作区文件'}`。
  - 默认 `workspaceRoots` 仍回退 `newSessionCwd`；README 与 `cordis.patch.yml` 注释明确默认根是整个 `newSessionCwd`（宿主默认工作目录），需缩小范围自行配置 `workspaceRoots`，只读设备无权访问。
  - 测试：`tests/files.test.mjs` 更新 readonly 三路由 403、只读其他路由不受影响、approve 可 roots/list/read、未鉴权 401、E2EE 用 approve 设备。
- **P1-6 XFF 只信最近一跳代理**：
  - `src/http.js`：新导出纯函数 `pickClientIp(sockIp, xff)`：仅 loopback 来源采信 XFF，取最后一段（最近受信代理写入）、过滤空段、截断 64 字符、`::ffff:` 归一；非 loopback 完全忽略 XFF。
  - `server/lan-proxy.js`：转发时覆盖 `x-forwarded-for` 为真实 socket remoteAddress（归一），强制 `x-forwarded-proto: http`（不信任客户端自带 XFF/协议头），保留 Host。
  - `src/auth.js`：确认 Secure cookie 判据为 `x-forwarded-proto` 首段 `https`（支持 `https, http` 多段），loopback 直连不加；新增单测。Funnel 是否覆盖/追加 XFF 与是否带 `x-forwarded-proto: https` 需真机实测确认，代码按可信代理最后一跳处理。
  - 测试：`tests/review-fixes.test.mjs`（XFF 最后一段/空段/非 loopback 忽略/长度截断）、`tests/core.test.mjs`（Secure cookie 与 `x-forwarded-proto`）。
- **版本/资源**：`package.json` 0.10.0；`public/index.html` 与 `public/app.js` 静态资源 `?v=20261215-2500`。P2 项留待下一轮。

## 0.9.0 — 2026-12-15（Phase C2：E2EE v2 —— 附件 + SSE + 文档/轮换）

- **E2EE 附件加密（v2）**：
  - `src/e2ee.js` 新增 `encryptBytes(buf, keyBuf, aad)` / `decryptEnvelopeBytes(envelope, keyBuf, aad)`：与 JSON 信封同格式 `v1:<base64url(iv12||ct||tag16)>`、同 AES-256-GCM/AAD；空 Buffer 与任意二进制字节可往返；内部共享 raw 加解密，`encryptJson` / `decryptEnvelope` 行为不变。
  - `src/http.js`：E2EE 豁免名单取消（`/api/attachments/*`、`/api/events` 都强制 `x-shore-e2e: 1`，无 header 426）。附件路由对 e2e 设备返回 `200 text/plain; charset=utf-8` + `x-shore-e2e: 1` + `cache-control: no-store` + `x-content-type-options: nosniff`，body 是 `encryptBytes(data, key, 'GET ' + pathname)` 信封（不走 gzip）；非 e2e 设备保持原图 `image/*` + `private, immutable`。404/413 JSON 仍自动加密。
  - CSP `img-src` 增加 `blob:`（解密后的图片用 blob URL 显示）。
  - 客户端 `public/app.js`：`e2eDecryptBytes()`（WebCrypto AES-GCM → Uint8Array）、`fetchAttachment(src, mediaType)`（带 `x-shore-e2e: 1` fetch → 解密 → Blob → objectURL；401/426/其他错误明确处理；`attachmentObjectUrls` Map 缓存 Promise 防并发重复；`clearLocalCache()` 与切换口令时 revoke 并清空）；`appendImages()` 兼容 dataURL 字符串与 `{attachmentId, mediaType, name}`，E2EE 下骨架占位异步换 blob URL，失败标 `msgimg-error` + 限一次 toast；点击灯箱用已解密的 blob URL。
- **E2EE SSE 加密（v2）**：
  - `src/events.js`：`subscribe(req, res, { e2eKey, e2eAad })`；`broadcast()` 对普通客户端保持原明文 JSON 帧，对 e2e 客户端发 `{ e2e: 'v1:...' }`（`encryptJson`，AAD=`GET /api/events`），事件名仍 `change`；心跳 `event: ping` 保持明文 `{t}`。
  - `src/http.js`：`GET /api/events` 传入 `e2eKey`/`e2eAad`；e2e 设备无 header 426；非 e2e 旧 EventSource 行为不变。
  - 客户端 `public/app.js`：E2EE 下不用 EventSource，改 `fetch('/api/events', {headers:{'x-shore-e2e':'1'}})` + `res.body.getReader()` 流式读；用 `public/ui-logic.js` 新纯函数 `parseSseChunk(buffer, chunk)` / `parseSseFrame(frame)` 分帧（跨 chunk、CRLF、多行 data、注释/retry 忽略）；`event: ping` 忽略，`data` 为 `{e2e}` 时 `e2eDecrypt(..., 'GET /api/events')` 后 JSON.parse 再走统一 `handleSseChangePayload`；流断/异常 `pollDelay=3000` 3s 重连，连接成功 `pollDelay=30000`；`stopSse()` 同时 abort fetch、清重试定时器、close EventSource；426 时回退轮询并提示一次。
- **文档/版本**：
  - `docs/E2EE.md` 更新为 v2 已实现：覆盖 `/api` JSON、附件图片、SSE change；ping 明文；Web Push 走 RFC8291（到浏览器订阅密钥，不走 E2EE 信封）；静态壳/配对页/`/api/version`/`/__ping` 明文；密钥轮换与旧口令立即失效；`#k=` fragment 仍未实现；威胁模型与限制保持诚实。
  - `README.md` E2EE 段与 🔐 面板文案更新为 v2；`package.json` **0.9.0**；`index.html` / `app.js` 静态资源 `?v=20261215-2400`。
  - 新测试 `tests/e2ee-v2.test.mjs`：二进制信封往返/异常、JSON 信封不变、SSE hub 明文+e2e+ping、HTTP 附件 e2e（426/200 解密/404/413/非 e2e 原图/编码路径）、HTTP /api/events e2e 流可解 + 非 e2e 明文、SSE 帧解析纯函数、客户端源码接线与版本/CHANGELOG。
  - 限制：浏览器端 E2EE 图片与 SSE 需真机验证（Node 测试覆盖服务端与纯函数，不跑真实浏览器 WebCrypto/流）。

## 0.8.0 — 2026-12-15（Phase C1：通知正文/备用通道 + 会话管理 + PWA 增强）

- **Web Push 带正文（RFC8291 aes128gcm，零依赖）**（`src/push.js`）：
  - 每次发送生成临时 P-256 ECDH 密钥；`sharedSecret=ECDH(as, ua)` → HKDF-SHA256（`keyInfo='WebPush: info\0'||uaPublic||asPublic`，salt=auth 16B）→ IKM；再派生 CEK(16)/NONCE(12)（salt 16B 随机）；AES-128-GCM 加密 `UTF-8(JSON)||0x02`；打包 `salt(16)||rs(4BE=4096)||0x41||asPublic(65)||ciphertext||tag(16)`。
  - 请求头：`Content-Encoding: aes128gcm`、`Content-Type: application/octet-stream`、`Content-Length`、`TTL: 3600`、`Urgency: normal`、原有 `Authorization: vapid t=..., k=...`；payload 为 `{title,body,tag,url?}`，title≤60 / body≤200 截断，`notify({})` 默认标题「助手在找你」且绝不发空 body。
  - 非法订阅密钥（历史假订阅）发送时回退旧式空 payload，不抛全局错误；404/410 仍自动清订阅；日志不打印 key/token。
  - `public/sw.js` 继续 `event.data.json()` 读 `{title,body,tag,url}`，无 data 兜底旧文案，补 `icon`/`badge`（`./apple-touch-icon.png`）。
- **通知内容与触发**（`index.js`）：`turn/end` → title=`助手回复了`、body=会话标题（取不到则「点开随身岸查看最新回复」）、tag=`turn-<sid 后 8 位>`；待办（approval/question）→ title=`有待确认的事项`、body=`有 N 个审批、M 个提问在等你`，保持只在新增 pending id 且手机页面未打开（SSE=0）时推；全部统一走 notifier。
- **备用通道 Bark / Telegram**（新 `src/notify.js`）：
  - `createNotifier({cfg, log, fetchImpl, push})`：`hasAnyChannel()` / `notify({title,body,tag})` / `status()`；扇出彼此隔离、`notify()` 永不抛，返回 `{ok:true, channels:{webpush, bark:{ok,status?}, telegram:{ok,status?}}}`。
  - Bark：`barkPushUrl`（默认 `https://api.day.app/push`）+ `barkKey` → POST JSON `{device_key,title,body,group:'shore'}`，8s 超时；Telegram：`telegramBotToken` + `telegramChatId` 同时配置才启用 → POST `sendMessage` JSON `{chat_id,text,disable_web_page_preview:true}`，10s 超时；日志绝不打印 token / 完整 URL。
  - 路由：`GET /api/notify/status`（已鉴权，返回通道启用状态与 Web Push 订阅数，不含任何 secret）、`POST /api/notify/test`（需 approve，发全通道测试）；`/api/push/test` 保持兼容（走 Web Push 带正文）。
  - 配置新增 `barkPushUrl`/`barkKey`/`telegramBotToken`/`telegramChatId`（默认关闭；`cordis.patch.yml` 列出空值）。
- **会话管理**（`src/sessions.js` + `src/http.js` + `public/app.js`）：
  - `renameSession(id,title)`：trim，1–80 字，调 `sessionController.rename({sessionId,title})`，成功 invalidateDetail；`POST /api/sessions/:id/rename`（approve，8KB limit）→ 200 `{ok:true,title}` / 400 `{ok:false,error}`。
  - `searchSessions(query)`：trim，1–100 字（空/超长返回 `{ok:false,error}`），调 `sessionController.search({query}, AbortSignal.timeout(15000))` → `{ok:true,items:[{sessionId,snippet}],hasMore}`；`GET /api/sessions/search?q=`（任意已配对设备；路由置于 `/api/sessions/:id` 之前避免被吃）。
  - H5：聊天页标题可点重命名（prompt → POST → toast + refresh）；列表页搜索框（debounce 300ms、独立结果区、token 防竞态、loading/无结果/错误文案、点击进会话）；本地收藏 `shore_favs`（★/☆ 独立按钮、卡片改 `div.card` 不嵌套 button、收藏排前）与未读 `shore_last_seen`（updatedAt 较新且非当前会话显示圆点/加粗，进入会话刷新成功后写入）；纯函数 `toggleFavorite`/`isUnread`/`sortWithFavorites`/`markSeen` 在 `public/ui-logic.js`。
- **PWA 增强**：
  - `public/manifest.webmanifest`：补齐 description、`shortcuts`（会话 `./#/`、文件 `./#/files`），图标引用都存在（补 `public/icon.svg`）。
  - `public/sw.js`：新增离线壳 network-first fetch 处理（仅同源 GET 静态壳白名单含 `?v=` 路径；显式放行 `/api/*`、`/auth`、`/__ping`、`/sw.js`，其他路径不拦截；导航 fallback `./index.html`；cache 名 `shore-shell-20261215-2300`，activate 清旧 cache）；保留 push/notificationclick；**不缓存任何数据**。
  - 安装引导：列表页可关闭提示（`localStorage shore_install_tip_dismissed`；iOS 非 standalone 显示 Safari 分享→添加到主屏幕，其他显示菜单→安装应用，standalone 不显示）。
  - `src/http.js` staticMap 增 `/index.html`；`index.html` 与 `app.js` 的 `?v=` 统一 `20261215-2300`。
- 版本 **0.8.0**；测试 **125 pass / 0 fail**（新增 `push-rfc8291`、`notify`、`notify-triggers`、`sessions-manage`、`pwa-c1`；原 100 条全部保留）。

## 0.7.0 — 2026-12-15（Phase B：工作区文件只读 + 轻量进度 + Markdown 渲染）

- **工作区文件只读**（`src/files.js` + `src/http.js` + `public/app.js`）：
  - `createFileService({ roots, log, maxFileBytes=8MB, maxEntries=500 })`：只认绝对 roots，`listRoots()` 返回 `[{id:'r0',name}]`；路径解析拒绝空字节、绝对路径、盘符、`..`（含 URL 编码绕过），`path.resolve` + `realpathSync` 双重根内校验（防 symlink/junction 逃逸，Windows 大小写不敏感比较）；`list` 只列目录（目录在前、名字排序、根外 symlink 条目隐藏、超 `maxEntries` 截断 `truncated:true`）；`read` 只读普通文件，先 `stat` 再读、超限 413「文件太大（上限 N MB）」，返回 `{ name, size, mime, base64 }`；错误统一 `{ ok:false, status, error }`。
  - 配置 `workspaceRoots: []`（空回退 `[newSessionCwd]`，再空 UI 明示「未配置 workspaceRoots」）；`index.js` 创建 service 传入 handler；`shore status` 附带 `workspaceRoots`。
  - 路由（设备鉴权后、不在 E2EE 豁免名单，E2EE 设备自动加密信封/明文 426）：`GET /api/files/roots`、`GET /api/files/list?root=&path=`、`GET /api/files/read?root=&path=`；未知 root/坏路径 400、缺失 404、超大 413。
  - H5：列表页「📁 文件」→ `#/files`；根选择/上级/面包屑/条目列表（📁/📄 + 大小格式化）/下载（`api()` → base64 → Blob → `<a download>` → 延时 revoke）/loading/空目录/错误/413 提示/截断提示/「只读：可浏览/下载，不能改/传」。全部 DOM API/textContent。
  - 纯函数 `formatSize/joinRelPath/parentRelPath` 抽到 `public/ui-logic.js` 并单测。
- **轻量实时进度**（不是 token 流式）：`src/live.js` `createLiveTracker({ now, ttlMs=300000 })` 纯内存状态机（`turn/start`→运行中、`tool/call`→工具名、`assistant/message`/`step/start`/`step/end`/`tool/result` 更新 `lastType/at`、`turn/end` 停止，未知事件忽略，TTL 惰性清理，无定时器）；`index.js` 对 `session/event` 全量喂给 live（原有 invalidate/broadcast 语义不变）；`GET /api/sessions/:id` 附 `session.live`、`GET /api/sessions/:id/live` 返回 `{ok:true,live}`（E2EE 自动加密）；聊天页副标题优先显示 `运行中：<工具名>`，标签页运行中带 ⏳。
- **Markdown / 代码块 / 复制 / 图片放大**：
  - `public/markdown.js` 零依赖纯数据解析：围栏代码块（含未闭合）、`#`~`###` 标题、无序/有序列表、引用、段落、行内 `` `code` ``/`**bold**`/`http(s)` 链接；非 http/https 链接（`javascript:`/`data:` 等）降级为字面文本；**绝不生成 HTML 字符串**，原始 HTML/脚本样本按字面文本保留。
  - `public/app.js` `renderRichText` 用 DOM/textContent 渲染用户/助手气泡；代码块 `<pre class="md-code">` + 右上角「复制」（`navigator.clipboard` + `execCommand` 回退，失败 toast）；标题/列表/引用/行内 code/粗体/外链（`target=_blank rel=noopener noreferrer`）；段落内换行转 `<br>`。
  - 图片缩略图点击打开全屏 `.lightbox`（点背景/关闭按钮/Esc 关闭，不再跳新标签；重复打开先关旧灯箱）；工具 args/info 仍纯文本。
  - CSS 新增 `.md-code/.md-code-wrap/.md-inline/.md-copy/.md-lang/.md-quote/.md-list/.md-h/.md-p/.lightbox/.lightbox-close` 与文件页样式，窄屏横向滚动与安全区适配。
- 版本 `package.json` 0.6.0 → **0.7.0**；`public/index.html` 与 `app.js` 的 `?v=` 统一 `20261215-2200`；`src/http.js` staticMap 加 `/markdown.js`。
- 测试：**100 pass / 0 fail**（新增 `tests/files.test.mjs`、`tests/live.test.mjs`、`tests/markdown.test.mjs`；原 80 条全部保留）。
- **限制**：文件只读不写；E2EE 下文件走 JSON base64 信封（体积膨胀，仅适合中小文件）；流式仍是轻量进度，非 token 级。

## 0.6.0 — 2026-12-15（Phase A：连接可靠性 + P2 清尾 + 验收文档）

- **默认链接顺序改为 Funnel/publicUrl 优先（`auto`）**：
  - `src/channels.js` 新增纯函数 `choosePrimaryUrls({ prefer, preferTailscale, publicUrls, tailscaleUrls })` → `{ primaryUrls, primaryChannel }` 与 `orderLinkUrls(...)`（urls 汇总去重/顺序），`index.js` 的 `linkResult()` 改用它；
  - `auto`（默认）：有 `publicUrl` 时 publicUrls 最前（即使有 100.x、即使 `preferTailscale=true`；手机通常没装 Tailscale）；没有 publicUrl 才在 `preferTailscale!==false` 且存在 100.x 时用 tailscale；都没有才起公网隧道；
  - `channel=public|tailscale|tunnel` 强制语义保持；`urls` 汇总顺序保持 primary → 其余通道 → lan，去重；`primaryChannel` 语义不变。
- **隧道异常退出自动重连 + 健康检查**：
  - `server/tunnel.js`（cloudflared）、`server/ssh-tunnel.js`（localhost.run）、`server/serveo-tunnel.js`（serveo）增加 `onExit`（仅异常退出触发，`stop()` 主动切断不触发）；
  - `src/channels.js` 统一退避重连：3s → 6s → 12s → 24s → 48s → 60s 封顶，成功后重置；`stopAllTunnels()` / `stopLanProxy` 取消所有待定重连与健康检查定时器，停止后绝不自己重连；定时器全部 `unref`；
  - 健康检查（可注入 `dnsLookup/fetchImpl/setTimer/clearTimer/now`）：每 `cfg.tunnelHealthIntervalSec` 秒（默认 90，0 关闭，夹在 30–600）对当前活跃公网隧道（serveo/cloudflared/localhost.run，不含 LAN/Tailscale）做 DNS + `GET https://<host>/__ping`（4s 超时）；**连续 2 次失败** → unhealthy、先 stop 再走 `startPublicTunnel()` 启动/回退流程（带退避）；成功清零；不并发重连；
  - `tunnelStatus()` 新增 `health: { url, status: 'ok'|'down'|'unknown', consecutiveFailures, lastCheckAt, lastError }`（`shore status` 透传），原有字段保留。
- **P2-3a 发图失败不留孤儿附件**：`index.js` 基于 `$DSH_HOME/attachments/v1/objects` 构造 `attachmentStore { exists, remove }` 传给 `createSessionsApi`；`saveImageAttachment` 先算 sha256 判断 `fresh`（无 store 默认 false，绝不删）；`http.js` `/send` 在 `promptSession` 失败时仅对 `fresh===true` 调 `discardNewAttachment`，remove 抛错只记日志不覆盖原始错误；响应的 `image` 去掉内部 `fresh` 字段。
- **P2-3b 打包体积**：`package.json` 的 `files` 去掉 `"bin/*"`（本地 `bin/cloudflared.exe` 保留，`tunnelBin` 检测不变）；README 写明 npm 包不带 cloudflared，需要 quick 隧道用 `tunnelBin` 指定或手动放 `bin/cloudflared(.exe)`。
- **P2-3c E2EE 明文边界写清**：`public/app.js` 的 `openE2eSheet()` 文案明确写出「E2EE v1 只加密 `/api` 的 JSON 请求/响应；图片附件、SSE 元数据（sessionId/type/seq）、Web Push 仍是明文」；README/CHANGELOG 同步；不改加密行为。
- **P2-3d 真机验收清单**：新增 `docs/IPHONE-ACCEPTANCE.md`（10 步 checkbox + 预期结果 + 失败记录栏）。
- **只读压测脚本**：新增 `scripts/soak.mjs`（零依赖 ESM，只读 GET + SSE 计数，p50/p95/max + 失败统计，失败 exit 1，不写文件；E2EE 开启设备会 426 需先关）；README 增用法。
- **前端资源指纹**：`public/index.html` 两处 `?v=` 与 `public/app.js` 两处 import 的 `?v=` 同步为 `20261215-2000`。
- 测试：**80 pass / 0 fail**（新增 `tests/channels.test.mjs`、`tests/attachment-rollback.test.mjs`；原 65 条全保留）。
- **未做**：Phase B（工作区文件 / 流式预览 / Markdown 渲染）留待下一轮。

## 0.5.1 — 2026-12-15

- **隐藏工具调用折叠提示行**：手机详情页不再返回/渲染「…本页还有 N 次更早的工具调用被折叠」那行占位文字；工具调用每页仍最多带最近 8 条（DSH 本体/会话文件完整保留）。
- 工具组折叠条更紧凑：「🔧 工具调用 ×N（点开）」→「🔧 工具 ×N」，间距/内边距收紧。
- 聊天页新增「回到最新」浮动按钮 **↓**：往上翻历史时出现，点一下回到底部；翻回底部或首屏自动隐藏。
- 修 `api()`：调用方传入 `headers` 时不再覆盖内部构造的 `x-shore-e2e` / `content-type`（E2EE 下更稳）。
- 测试：65 pass（分页断言更新为「不插折叠提示行」）。

## 0.5.0 — 2026-12-15（实验版 · E2EE v1；0.3.2 快照保留可回滚）

- **E2EE v1（端到端加密，仅 /api 的 JSON 请求/响应；图片附件与 SSE 元数据仍明文，见 docs/E2EE.md）**：
  - `src/e2ee.js`：HKDF-SHA256(salt `shore-e2ee-v1` / info `ds-shore-e2ee-v1`) → AES-256-GCM；信封 `v1:<base64url(iv12||ct||tag16)>`；AAD=`${method} ${pathname}`；`makeE2eeKeyString`(32B base64url) / `validE2eeKeyString` / `e2eeActivationProof`(HMAC)。
  - `src/auth.js`：设备记录加 `e2eKey` + `e2e`；`e2eeProvision`（生成口令，e2e=false 等手机激活，避免锁人）/`e2eeActivate`（只收 HMAC 证明，timingSafeEqual）/`e2eeDisable`（清 key）；`list()` 不返回 key。
  - `shore` 工具新增 action `e2ee`（要 deviceId；返回口令一次，抄到手机 🔐 面板）与 `e2ee_off`。
  - `src/http.js`：已激活设备强制 `X-Shore-E2E: 1`（否则 426 e2ee_required）；`readBody` 解 `{e2e:...}` 信封（失败 400 E2EE_BAD，明文回错）；`sendJson` 自动把响应包成 `{e2e:...}` + `x-shore-e2e:1`；`POST /api/e2ee/activate`（明文 proof）/`/api/e2ee/disable`（加密）；附件与 SSE 豁免；未启用设备带 header → 409 e2ee_not_active。
  - `public/app.js`：WebCrypto（HKDF/AES-GCM/HMAC）与 `api()` 透明加解密；列表页 🔐 面板：粘贴口令 → HMAC proof 激活 → localStorage 保存 → 刷新；可关闭加密；收到 `e2ee_required` 自动弹面板；`e2ee_not_active` 自动清本地口令并提示。
- 测试：65 pass（新增 E2EE 纯模块 + HTTP 端到端：激活前明文兼容、激活后 426 拒明文、加密 GET/POST 往返、伪造 header 400、disable 恢复明文、list 不泄露 key）。
- 限制（文档已写）：附件图片与 SSE（只含 sessionId/type/seq）未加密；空 payload Web Push 未加密；口令需用户手动抄一次；重配对/换设备需重新 `shore e2ee`。

## 0.4.0 — 2026-12-15（实验版；0.3.2 快照保留可回滚）

- **模型 / 推理强度 / 预设切换**（聊天页头部 ⚙ 面板）：
  - `GET /api/sessions/:id/controls` → 当前 `modelSelection` / `agentPreset`（读宿主 projections）+ `modelCatalog()` 归一化 + `agentPresets.list()`；
  - `POST /api/sessions/:id/model { provider, model, reasoningEffort? }` → `sessionController.selectModel`；
  - `POST /api/sessions/:id/preset { agentPreset }` → `resolveAgent` + `agentPresets.select`；
  - H5 底部面板：按 provider 分组选模型、按模型带出推理强度、选预设；应用后 toast + 刷新。
- **Web Push 系统通知**（列表页头部 🔔）：
  - `src/push.js`：首次生成 P-256 VAPID 密钥（`vapid.json` 0600），ES256 JWT 签名，空 payload POST 到订阅 endpoint；订阅存 `push_subscriptions.json`（最多 8 个，404/410 自动清理）；`public/sw.js` 负责 `push`/`notificationclick`；
  - 路由：`GET /api/push/key`、`POST /api/push/subscribe|unsubscribe|test`；
  - 触发：审批/提问新增待办（去重）与 `turn/end`，且**只有手机页面没开着（SSE 客户端=0）时**才推；iPhone 需先「添加到主屏幕」从图标打开才能订阅；
  - 限制：空 payload 只能弹固定文案（「助手在找你 / 助手回复了」）；带正文需 RFC8291 加密，留待后续。
- **E2EE**：仅落设计文档 `docs/E2EE.md`（威胁模型 / 密钥来源 / AES-256-GCM 信封 / 分期），**未实现**。
- 测试：63 pass（新增模型/预设控制会话 API + HTTP 路由、Web Push 密钥/订阅/JWT 验签/410 清理）。
- 回滚：升级前请先备份插件目录。

## 0.3.2 — 2026-12-15

- **发消息失败自动重试 / 离线队列**：
  - `api()` 给网络层失败（断网/超时）与 5xx/429/408 标 `retryable`；
  - 发送失败且可重试时保留乐观回显，消息进该会话的待补发队列（`localStorage`，纯文字项可跨刷新保留；带图片的项在配额允许时也保留，存不下就只留在内存，刷新后不会冒充文字重发）；输入框内容已清空；
  - 聊天页顶部出现「⏳ 待补发 ×N」条（重试 / 删掉），每 10 秒或网络恢复（`online`）+ 重新打开该会话时自动补发；4xx 等永久失败会移出队列并提示原因；
  - 补发使用同一个 `clientId`（`public/outbox.js` → `/send { clientId }`）；服务端 `promptSession` 记最近 500 个 requestId，重复 clientId 直接返回 `{accepted:true, duplicate:true}`，不会重复 prompt。
- 测试：61 pass（新增离线队列存储/配额降级、clientId 幂等两条）。

## 0.3.1 — 2026-12-15

- `readBody` 超限不再直接 `destroy` 连接：先看 `Content-Length`、边收边限，超限统一回 **413 JSON「请求体太大」**（手机能看到原因，而不是「网络错误」）。
- 发图 `image.name` 清洗：去掉 `\ / : * ? " < > |`、控制字符、开头点号，长度 ≤80 再交给附件库。
- 新公开接口 `GET /api/version`（`{version, asset}`；`asset` 跟 `app.js` 的 mtime 变）：手机页面每 60 秒/回到前台检查一次，发现新版本弹「↻ 有新版本，点此刷新」，不用再靠手动猜刷新。
- 会话列表卡片显示「最近活动时间」（刚刚 / N 分钟前 / N 小时前 / 月-日）。
- 测试：59 pass（在既有用例里补了 `/api/version`、413、`name` 清洗断言）。

## 0.3.0 — 2026-12-15

独立复审修复批 + 体验/性能/安全收口（只影响手机插件，DSH 本体不变）。

### 修复（独立复审 P0/P1）
- **P0-1** `server/lan-proxy.js` 不再改写 Host：从 8795 反代打开的页面，带 Origin 的 POST（发送/审批/退出/新建/队列/配对）不再被 Origin 栅栏 403。
- **P1-1** SWR 丢更新：重建期间的 `invalidateDetail` 会记 `dirty`，重建完成后自动补建一次并再推 `detail`；旧快照不会写进新缓存条目。
- **P1-2** `readSession` 加 30s 超时 + `withTimeout` 兜底（`cfg.detailReadTimeoutMs` 可调），超时复位 `building`，不会永久卡死。
- **P1-3** 重建节流：同一会话两次重建开始至少隔 2s（`cfg.rebuildMinIntervalMs`，默认 2000）；`tool/call`、`tool/result` 事件只广播、不标脏；冷读并发合并为一次 `readSession`。
- **P1-4** 发图校验：先校验 6000 字文本（超长不再先落盘附件）；校验 base64 字符合法性；按魔数确认真实图片类型并与声明一致（不一致 400）。
- **P1-5** 附件接口只放行图片（png/jpeg/gif/webp 魔数）且 ≤10MB（超了 413），非图片/不存在 404；实现抽到 `src/attachments.js`（可单测）。
- **P1-6** 客户端刷新信号不丢：`refresh()` 忙时记 `refreshQueued`，本轮结束自动补跑。
- **P1-7** 乐观回显按「本次新增的手机 user 消息」逐条消费（`public/ui-logic.js` 的 `mergeMessageList` / `pruneEchoes`），页内旧同文本不再误删回显。
- **P1-8** 来源 IP 只对 loopback（本机反代/Funnel）采信 `X-Forwarded-For`，外部直连伪造 XFF 绕不过配对限流。

### 修复（P2 顺手）
- 分页改为「倒数第 20 条非工具消息的 seq 起整段取」：夹在中间的 tool 不再永远漏掉；连续几十个 tool 也随页走。
- 详情缓存 LRU（命中挪末尾）、淘汰时清理定时器；缓存最多 8 个会话。
- `sent.jsonl` 超过 2MB 只留最近 300 行。
- 新 `shore link` 会清掉旧的一次性码（旧链接立即作废，只留最新一条）。
- 三条隧道：start 超时收掉子进程；「还在启动中」不再返回 `{ok:true,url:''}`；SSH 改为 `StrictHostKeyChecking=accept-new`。
- 局域网反代异常退出后 5s 自动重启。
- H5：重建 DOM 时保留已展开的工具组（按组首 seq）；选图压缩后仍 >8MB 直接拦下（不再撞 16MB 请求体上限）。
- README 按 0.3.0 现状重写；本文件新增。

### 之前（0.2.0 → 0.3.0 之间的改动）
- 手机发图：手机端 canvas 压缩（最长边 1600 / JPEG 0.82）+ 120s 超时；服务端 `attachments.saveImage` 入库并作为原生 image block 发送。
- 手机看图：消息带 `images` 元数据；`GET /api/attachments/sha256:<hex>` 返回图片；聊天内缩略图，点开看原图。
- 详情分页：首屏/每页 20 条非工具消息 + tool；`?beforeSeq=` 加载更早；客户端上滑加载，本地缓存 >360 裁到 300。
- 详情缓存 SWR（后台重建 + SSE `detail` 推送）、gzip 响应、发送乐观回显、头部「清缓存」+ 缓存条数估算。
- 列表页 8s 轮询、`document.hidden` 跳过；只读元数据，不加载未打开会话的消息。

### 测试
`node --test` → **59 pass / 0 fail**（新增 `tests/review-fixes.test.mjs` 9 条回归：SWR dirty、超时、分页、附件读取/接口、发图校验、回显去重、重建节流/冷读合并、旧码清理）。
