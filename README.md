# dsh-shore · 随身岸 2.0（0.12.0）

> 公开仓库：<https://github.com/Lh1314-China/dsh-shore>。升级前请先备份 profile/插件目录。E2EE 设计与限制见 [docs/E2EE.md](https://github.com/Lh1314-China/dsh-shore/blob/main/docs/E2EE.md)（v2 已实现：`/api` JSON、附件图片、SSE change 均加密；SSE `ping`/`close` 两个控制帧允许明文（`close` 仅表示服务端结束连接、不含业务数据，E2EE 客户端静默重连不告警）；Web Push 正文走 RFC8291 加密到浏览器订阅密钥，不走 E2EE 信封；静态壳/配对页/`/api/version`/`/__ping` 明文）。iPhone 真机验收清单见 [docs/IPHONE-ACCEPTANCE.md](https://github.com/Lh1314-China/dsh-shore/blob/main/docs/IPHONE-ACCEPTANCE.md)。

手机 H5 控制台：把手机变成 DSH 的第二个入口（会话、发消息、发图、审批/提问、队列），只影响手机插件本身，**不改 DSH 本体**。
与旧版 `dsh-mobile-console` 并存：旧版端口 8792/8793、工具 `mobile_console`；本包端口 **8794 / 8795**、工具 **`shore`**。

连接通道（A serveo 固定子域 / B Tailscale 直连 / C Tailscale Funnel）的配置与对比见 **[docs/CONNECT.md](https://github.com/Lh1314-China/dsh-shore/blob/main/docs/CONNECT.md)**。
全部改动记录见 **[CHANGELOG.md](https://github.com/Lh1314-China/dsh-shore/blob/main/CHANGELOG.md)**。

## 安装

要求：DeepSeek Harness（DSH）与 **Node ≥22**；本插件只通过 DSH 插件机制挂载，**不改 DSH 本体**。

```bash
# npm（推荐）：先关闭 DSH，安装后重启 DSH
dsh plugin --profile desktop add dsh-shore@latest
```

- `desktop` 换成你在用的 profile 名（`dsh plugin --help` 可看用法）。
- 装完后 profile 的 `cordis.patch.yml` 里会出现 `dsh-shore` 配置块，默认值见 [cordis.patch.yml](https://github.com/Lh1314-China/dsh-shore/blob/main/cordis.patch.yml)：默认 `host: 0.0.0.0`、端口 `8794`、局域网反代 `8795`；只在本机使用请把 `host` 改回 `127.0.0.1` 并把 `lanProxyPort` 设为 `0`。`newSessionCwd` / `workspaceRoots` 默认留空（不指定工作目录、文件页无根）。
- 重启后对 DSH 说「生成手机的随身岸配对链接」（或直接调用 `shore` 工具 `link`），用返回的链接/二维码在手机上配对。远程通道配置见 [docs/CONNECT.md](https://github.com/Lh1314-China/dsh-shore/blob/main/docs/CONNECT.md)。
- 可选外部程序：`cloudflared`（Cloudflare quick 隧道）、`ssh`（serveo / localhost.run）；不装也能用 Funnel/`publicUrl`、局域网反代等通道，详见下方「兼容性」。

## 这个版本能做什么

- **配对与设备**：一次性配对码（默认 10 分钟、单次、只存 SHA-256；每次 `shore link` 清掉旧码）→ 设备令牌（`devices.json` 只存哈希）→ `shore_sess` HttpOnly + SameSite=Lax cookie（HTTPS 下加 Secure，30 天、滑动续期、可 `logout` 退出）。
- **权限**：`readonly < approve < full`；发送/审批/新建/队列等写操作需 approve+。多设备；`shore devices / revoke / set_permission`。
- **集中栅栏**（`src/gate.js`）：Host 白名单（localhost / 本机 IP / 隧道域名 / `publicUrl` 主机名 / `extraHosts`）+ Origin 同宿主 + `Sec-Fetch-Site`；失败配对限流（10 分钟 10 次，来源 IP 仅 loopback 才信 XFF，且取 XFF **最后一段**——最近受信代理写入的值，过滤空段、截断 64 字符；非 loopback 完全忽略 XFF；`src/http.js` 的 `pickClientIp()` 可单测）。局域网反代转发时覆盖 `x-forwarded-for` 为真实 socket 地址（`::ffff:` 归一）并设 `x-forwarded-proto: http`，不信任客户端自带 XFF；`shore_sess` 在 `x-forwarded-proto` 首段为 `https` 时加 `Secure`（loopback 直连不加）。Tailscale Funnel 是否覆盖/追加 XFF、是否带 `x-forwarded-proto` 需真机实测确认。
- **通道**：Tailscale Funnel / Cloudflare quick（429 冷却）→ serveo 固定子域（DNS 自检）→ localhost.run → 局域网反代（独立 node.exe，`0.0.0.0:8795`，异常退出 5s 自动重启）。`shore link channel=auto|tailscale|public|tunnel` 可强制某条。
  - **8795 端口接管（0.10.0；0.10.1 双确认 + 空闲忽略 pidfile）**：`server/lan-proxy.js` 监听成功后写 `<dataDir>/lan-proxy.pid`（`{pid,proxyPort,targetPort,startedAt}`），退出/SIGTERM 只清自己的 pidfile，并提供 `GET /__lan_proxy_id` → `{provider:'dsh-shore-lan-proxy',pid}`（同用户本地边界，仅返回这两个字段、不加秘密；只用于降低误杀，不防同用户恶意进程）。`channels.startLanProxy()` 启动前探测端口：**端口确认空闲时直接忽略 pidfile 里的 pid（不杀任何进程），清掉旧 pidfile 后 spawn**；只有端口被占且 **probe 返回 provider=dsh-shore-lan-proxy 且 pidfile 存在且 pidfile.pid === probe.pid（双确认）** 才 SIGTERM→等待→SIGKILL 并等端口释放后 spawn；非自家占用或身份不一致（无 pidfile / pid 不一致）一律不杀、不 spawn、不重试循环，记日志并在 `tunnelStatus()`/`status` 给出 `lanProxyError`（当前没有自动重试入口，需排查端口或重载插件），`lanBaseUrls` 回退保持。`stopLanProxy`/`stopAllTunnels`/shutdown 负责 kill 子进程、清 pidfile 与重启定时器。进程/端口/定时操作可注入 deps（`tests/lan-proxy-reap.test.mjs` 不真占端口不真杀进程）。注意：0.9.0 的旧孤儿进程没有 pidfile / 新识别端点，需手动清一次后由 0.10.0+ 接管。
  - **默认链接顺序（auto）**：有 `publicUrl`（如 Funnel `https://your-host.example`）时 **public 优先**（即使有 100.x、即使 `preferTailscale=true`，因为手机多半没装 Tailscale）；没配 publicUrl 才看 100.x（`preferTailscale!==false` 时）；都没有才起公网隧道。规则抽在 `src/channels.js` 的 `choosePrimaryUrls()`，可单测。
  - **隧道自愈 + 健康检查**：`shore` 主动拉起的 cloudflared / serveo / localhost.run 异常退出会按退避重连（3s → 6s → 12s → 24s → 48s → 60s 封顶，成功后重置）；`tunnel_stop`/`stopAllTunnels()`/`stopLanProxy` 会取消全部待定重连与健康检查定时器。健康检查每 `tunnelHealthIntervalSec` 秒（默认 90，0 关闭，夹在 30–600）对当前活跃隧道做 DNS + `GET https://<host>/__ping`（4s 超时）；连续 2 次失败标记 unhealthy 并先 stop 再走启动/回退流程，成功清零。`tunnelStatus().health`（`shore status` 透传）给出 `{ url, status, lastCheckAt, consecutiveFailures, lastError }`。
- **会话**：列表（只读元数据，8s 轮询、页面隐藏时跳过，不加载未打开会话的消息；卡片显示相对时间）/ 详情 / 发消息 / 发图 / 停止 / 新建 / 队列（插队、撤回）。
- **详情分页 + 省流**：
  - 首屏/每页：倒数第 20 条非工具消息起整段（含夹在中间的 tool）；`?beforeSeq=<seq>` 取更早页；响应带 `hasMore` / `oldestSeq`；
  - 客户端 `msgMap` 合并、上滑加载更早并保持阅读位置；本地缓存 >360 条自动裁到 300；
  - 头部「清缓存」一键清空本地消息并重拉首屏；副标题显示「缓存 N 条 ~XKB」。
- **详情缓存（SWR）**：`readSession` 全量解析 ~1s，所以缓存最多 8 个会话（LRU，TTL 5 分钟）；事件只标脏，手机请求先拿旧数据秒回，后台重建（同一会话两次重建至少隔 2s，`rebuildMinIntervalMs`），完成后推 SSE `detail` 再刷新；`readSession` 30s 超时（`detailReadTimeoutMs`）；`tool/*` 中间事件只广播不标脏；冷读并发合并。
- **发图 / 看图**：
  - 手机端选图后 canvas 压缩（最长边 1600、JPEG 0.82；压不了退回原图），发送超时 120s；
  - `POST /api/sessions/:id/send { text, image:{ dataUrl, name } }`：校验 base64、真实魔数必须与声明一致、≤8MB；`attachments.saveImage` 入库后作为原生 image block 发给模型；**0.10.0 P1-2 起 prompt 失败不再自动删除附件对象**（内容寻址对象可能被并发请求共用，自动回滚会互删；失败只记日志，孤儿对象留给将来离线清理），响应 `image` 不含内部标记；
  - 详情里消息带 `images` 元数据；`GET /api/attachments/sha256:<hex>` 只返回图片（png/jpeg/gif/webp 魔数，≤10MB，否则 404/413，`private, immutable` 缓存）；H5 显示缩略图（点开看原图），发送时有本地乐观回显 + 本地缩略图。
- **乐观回显**：发送后立刻画自己的消息（`pendingEcho`），只按「本次新增的手机 user 消息」逐条消费（`public/ui-logic.js` 纯函数，可单测）。
- **发消息失败自动重试 / 离线队列**：断网/超时/5xx 失败时保留回显并进该会话待补发队列（`public/outbox.js` + `localStorage`；纯文字可跨刷新保留，带图项配额够才持久化、存不下只留内存不冒充文字重发）；顶部「⏳ 待补发 ×N」可重试/删掉；每 10s、网络恢复、重新进会话自动补发；补发带同一个 `clientId`，服务端按 requestId 幂等（重复只回 duplicate，不再 prompt）。4xx 永久失败移出队列并提示。
- **实时信号**：`GET /api/events` SSE —— `session/event` 与待办变化广播 `change`（只带 sessionId/type/seq，不带内容），重建完成广播 `detail`；15s 心跳；客户端 EventSource，断线重连 + 轮询兜底（SSE 连上 30s 轮询，否则 2.5s）；上限 16 客户端；满员时驱逐最老连接让新连接接入；每连接最长寿命 `sseMaxLifetimeSec`（默认 1800s，0 关闭，到期主动结束，客户端重连）；**0.11.1 P2-1**：明文连接驱逐/到期仍写 `event: close\ndata: {}\n\n` 兼容旧客户端，带 `e2eKey` 的 E2EE 连接**不发明文 close 控制帧**，直接 `cleanup()`/`res.end()`（日志记 reason=evicted|lifetime），客户端侧 `event: close` 也被 `classifySseFrame` 归为控制帧静默重连，不再误报降级。
- **轻量实时进度（0.7.0）**：持久化事件里没有逐 token delta 文本，`src/live.js` 用纯内存状态机从 `turn/start` / `tool/call` / `assistant/message` / `step/start` / `tool/result` / `turn/end` 推断 `{ running, toolName, turn, lastType, at }`（无定时器，惰性 TTL 清理）；**0.11.1 P3-2**：超过 `maxRunMs`（默认 10 分钟）无新事件即归一为 `running:false`、清空 `toolName`（保留 `lastType`/`at`）；默认 TTL 为 1 小时（且始终大于 maxRunMs），超过 TTL 才清理条目；`GET /api/sessions/:id` 的 `session.live` 与 `GET /api/sessions/:id/live` 返回；聊天页副标题显示「运行中：工具名」、标签页标题带 ⏳。**不是 token 流式**。
- **工作区文件只读（0.7.0；0.10.0 权限收紧）**：列表页「📁 文件」进入 `#/files`；`/api/files/roots|list|read` 需要 **approve/full**，只读（readonly）设备 → `403 {ok:false,error:'forbidden',message:'只读设备不能浏览工作区文件'}`。`workspaceRoots`（绝对目录数组，空时回退 `newSessionCwd`，都空则 UI 明示「未配置 workspaceRoots」）；**未配置 `workspaceRoots` 且 `newSessionCwd` 非空时，默认根是整个 `newSessionCwd`**，需要缩小范围请配置 `workspaceRoots`；公开默认配置两者都为空，文件页无根并提示未配置。`src/files.js` 只读列出/读取：拒绝绝对路径/盘符/`..`/空字节/编码绕过，词法 + realpath 双重越界校验（防 symlink/junction 逃逸），目录在前名字排序，超过 `maxEntries`（500）截断标记；读取上限 **4MB**（0.11.0 由 8MB 下调，`filesMaxBytes` 可配置；先 stat 再读，超限 413「文件太大（上限 N MB）」；E2EE 下 JSON base64 信封体积约 ×1.33），返回 `{ name, size, mime, base64 }`。H5 点击文件走 `api()`（E2EE 设备自动加密信封）→ base64 → Blob → 下载；只读，不能改/传。**限制**：不提供写/删/上传；大文件走 JSON base64 信封，仅适合中小文件。
- **Markdown / 代码块 / 复制 / 图片放大（0.7.0）**：`public/markdown.js` 纯数据解析器（围栏代码块含未闭合、`#`~`###` 标题、无序/有序列表、引用、段落、行内 code/bold/仅 http(s) 链接；非 http/https 链接与原始 HTML 只当字面文本；**不生成 HTML 字符串**）。客户端 `renderRichText` 全用 DOM/textContent 渲染，代码块右上角「复制」（clipboard + execCommand 回退，失败 toast）、行内 code/粗体/安全外链（`noopener noreferrer`）；图片缩略图点击打开全屏 lightbox（点背景/关闭按钮/Esc 关闭），不再跳新标签。
- **手机上答审批 / 提问**：`approval/request`、`user-questions/request` waterfall 竞争（手机与宿主谁先答谁赢）；`GET /api/pending`、`POST /api/approvals/:id/decide`、`POST /api/questions/:id/answer`；只有存在 approve/full 设备时才拦截。
- **模型 / 推理强度 / 预设切换**：聊天页头部 ⚙ 打开底部面板；`GET /api/sessions/:id/controls`（宿主 projections + `modelCatalog` + `agentPresets.list`）、`POST /api/sessions/:id/model`（`sessionController.selectModel`）、`POST /api/sessions/:id/preset`（`resolveAgent` + `agentPresets.select`）；都需要 approve。
- **E2EE（v2，0.9.0；0.10.0 加固）**：`shore e2ee deviceId=…` 生成 32B 口令（只显示一次，抄到手机列表页 🔐 面板 → 启用加密；只发 HMAC 证明，口令不过公网）→ 该设备 `/api` 的 JSON 请求/响应、图片附件、SSE change 信号强制 AES-256-GCM（AAD=`method pathname` / `GET /api/events`，信封 `v1:…`）+ HKDF；拒绝降级（426）。**0.10.0 P0-1**：`POST /api/e2ee/disable` 需 body `{proof}`（`HMAC-SHA256(key,'shore-e2ee-disable-v1')` base64url，`timingSafeEqual` 校验），缺/错 → 400 `e2ee_disable_failed` 不关闭；未启用设备幂等 200 `disabled:false`；本机 `shore e2ee_off` 不需 proof 直接关。**0.10.0 P1-1 / 0.10.1 P1-F**：E2EE 模式下客户端拒绝未带 `x-shore-e2e: 1` 的普通响应（`e2e_downgrade`，提示可能被中间人降级，限频 toast，不解析明文）；**明文控制响应**只允许 401（登录失效，先于降级判定处理，不使用其 body 数据、不弹降级 toast）与 409（仅 `error === 'e2ee_not_active'` 时清本地 key/缓存并提示切回明文；其它 409 按降级失败，不把明文当业务数据），426 走 `e2ee_required`；附件 fetch 先 401 再检查加密头，E2EE SSE 缺头停止重连并提示；服务端加密失败不再回退明文，返回 500 `e2ee_encrypt_failed` 纯错误（无敏感数据、无加密头、`connection: close`）。**威胁模型诚实说明**：E2EE 防被动抓包/中继翻看；静态壳与前端脚本未做 SRI/pinning，能替换证书的主动 MITM 也能替换前端脚本拿到 localStorage key（详见 docs/E2EE.md）。E2EE 下图片走 fetch + 解密 → blob URL（`attachmentObjectUrls` 缓存），SSE 用 fetch 读流 + `parseSseChunk` 解析并解密 `{e2e}` 帧。密钥轮换：`shore e2ee deviceId=<id>` 重新生成会替换旧 key 并把该手机置 `e2e=false`，需重新 🔐 激活（旧口令立即失效）；`shore e2ee_off` 清 key。**明文边界**：SSE 心跳 `ping` 明文（`{t}`，无敏感内容）；静态壳/配对页/`/api/version`/`/__ping` 明文；Web Push 正文按 RFC8291 加密到浏览器订阅密钥（不走 E2EE 信封）；iOS 真机 E2EE 图片/SSE 仍需真机验证；详见 docs/E2EE.md。
- **Web Push 系统通知（0.8.0 带正文）**：列表页头部 🔔 开关；`GET /api/push/key`、`POST /api/push/subscribe|unsubscribe|test`；`src/push.js` 按 **RFC8291 aes128gcm** 加密 `{title, body, tag, url?}`（临时 P-256 ECDH + HKDF-SHA256 + AES-128-GCM，title≤60 / body≤200 截断），`public/sw.js` 用 `event.data.json()` 读正文并弹通知；`turn/end` → title=`助手回复了`、body=会话标题（空则「点开随身岸查看最新回复」）、tag=`turn-<sid后8位>`；待办（approval/question）→ title=`有待确认的事项`、body=`有 N 个审批、M 个提问在等你`；均只在新增待办/一轮结束且手机页面没开着（SSE 客户端=0）时推。非法订阅密钥回退旧式空 payload 不抛全局；404/410 自动清订阅。**0.11.0**：每订阅 fetch 10s 超时（`AbortSignal.timeout`），多订阅并发 `Promise.allSettled`，单个超时/异常只计 `failed` 不影响其它（日志不打印完整 endpoint/keys）；push endpoint 白名单要求 `https`、无用户名密码、端口 443 且主机命中默认推送服务（`fcm.googleapis.com`、`android.googleapis.com`、`updates.push.services.mozilla.com`、`push.services.mozilla.com`、`web.push.apple.com`、`.notify.windows.com` 后缀）或配置 `pushAllowedHosts`（精确主机/`.suffix`/`*.suffix`；订阅与发送时都校验）；`vapid.json` 只在缺失时新建（0600），损坏/不完整时不覆盖，`/api/push/key`、订阅、发送明确 503 JSON `vapid_corrupt` 并在日志提示「vapid.json 损坏，请修复或删除后重新订阅」。**0.11.1**：`POST /api/push/test` 复用 `/api/notify/test` 同设备限流桶（10s/1 次 + 每小时 ≤5 次，成败都计数，超限 429 + `Retry-After`）；`vapid.json` 校验 EC 曲线为 P-256 且公私钥配对一致，错曲线/错配按 `VAPID_CORRUPT` 处理不覆盖。iPhone 需「添加到主屏幕」从图标打开才能订阅。
- **备用通知通道 Bark / Telegram（0.8.0）**：`src/notify.js` `createNotifier` 把通知扇出到 Web Push / Bark / Telegram（彼此隔离、永不抛错）。配置 `barkKey`（可选 `barkPushUrl`，默认 `https://api.day.app/push`）启用 Bark：POST `{device_key,title,body,group:'shore'}`，8s 超时；同时配置 `telegramBotToken` + `telegramChatId` 启用 Telegram：POST `sendMessage`（10s 超时）。**默认全部关闭，需用户自行填写密钥（不要提交到公开仓库）**；日志不打印任何 key/token/完整 URL；`GET /api/notify/status` 只返回启用状态与订阅数（不含 secret），`POST /api/notify/test`（需 approve）发全通道测试；0.11.0 起限流：同一设备 10s 内至多 1 次、每小时 ≤5 次（成功/失败都计数），超限 429 JSON `{ok:false,error:'rate_limited'}` + `Retry-After`（秒）。
- **会话管理（0.8.0）**：聊天页点标题 → prompt 重命名（`POST /api/sessions/:id/rename`，1–80 字，需 approve，走 `sessionController.rename`）；列表页搜索框（debounce 300ms，`GET /api/sessions/search?q=` → `sessionController.search`，1–100 字，独立结果区 + 防竞态 + 点击进会话；0.11.1 P3-4：搜索结果过滤子会话——按宿主列表的 `isSubagentSession` 可见会话集合过滤，宿主列表不可用时仅按结果自身标记过滤）；列表卡片本地收藏 `shore_favs`（★/☆ 独立按钮，收藏排前）与未读 `shore_last_seen`（updatedAt 较新且非当前会话显示圆点/加粗；进入会话刷新成功后写时间戳）。纯函数 `toggleFavorite`/`isUnread`/`sortWithFavorites`/`markSeen` 在 `public/ui-logic.js`。
- **PWA（0.8.0）**：manifest（name/short_name/description/start_url/scope/display/colors/icons + `shortcuts`：会话 `./#/`、文件 `./#/files`；`icon.svg` 复制到 `public/`）；`public/sw.js` 新增**离线壳**：只对同源 GET 静态壳白名单（`/`、`/index.html`、`/app.js`、`/ui-logic.js`、`/outbox.js`、`/markdown.js`、`/style.css`、`/manifest.webmanifest`、`/icon.svg`、`/apple-touch-icon.png`、`/icon-512.png`，带 `?v=` 按 pathname 匹配）做 network-first + 离线 cache 回退（导航 fallback `./index.html`，cache 名 `shore-shell-20261215-3000`（与资源 `?v=` 同步，0.12.0 统一），activate 清旧 cache）；**绝不缓存 `/api/*`、`/auth`、`/__ping`、`/sw.js`，其他路径不拦截**；不缓存任何会话数据。列表页有可关闭安装引导（`localStorage shore_install_tip_dismissed`；iOS 显示 Safari 分享→添加到主屏幕，其他显示菜单→安装应用，standalone 不显示）。旧版 SW 可能需第一次在线后（或清一下站点数据）才切到新离线壳。
- **`docs/IPHONE-ACCEPTANCE.md`**：iPhone 真机验收清单见 [docs/IPHONE-ACCEPTANCE.md](https://github.com/Lh1314-China/dsh-shore/blob/main/docs/IPHONE-ACCEPTANCE.md)。
- 其他 PWA：`index.html`/`app.js` 静态资源带 `?v=20261215-3000` 版本号（与 SW 缓存名一致）。手机页面每 60s / 回到前台调用 `GET /api/version`，`asset`（跟 `app.js` mtime 变）变了会弹「↻ 有新版本，点此刷新」，不用再靠手动猜刷新。
- **请求体**：`readBody` 先看 `Content-Length`、边收边限，超限统一回 413 JSON（`请求体太大`）；发图文件名做字符清洗（去 `\ / : * ? " < > |`、控制字符、开头点号，≤80 字）。
- **安全头**：CSP(`script-src 'self'`)、X-Frame-Options: DENY、Referrer-Policy、Permissions-Policy；响应 gzip（≥1KB 且客户端支持）。
- **状态**：原子写（tmp+fsync+rename）、0600；`devices.json` 损坏隔离告警；`shore.log` 2MiB 轮转；`sent.jsonl` 超 2MB 只留最近 300 行。

## 工具 `shore`

| action | 说明 |
|---|---|
| `link` | 生成一次性配对链接（`channel` 可选 `auto\|tailscale\|public\|tunnel`；`permission` 默认 approve）。每次生成会清掉旧的一次性码。返回 `url/urls/code/expiresAt` 与通道状态 |
| `status` | 服务、端口、lanProxy、Tailscale IP、通道配置、隧道状态、设备列表、SSE 客户端数、pending 数 |
| `tunnel_start` / `tunnel_stop` | 开关公网隧道（cloudflared→serveo→localhost.run） |
| `origins` | `sessionId` + `limit`（默认 5）查最近用户消息来源 |
| `devices` | 设备列表 |
| `revoke` | `deviceId` 吊销 |
| `set_permission` | `deviceId` + `permission`（readonly/approve/full） |

## HTTP 路由（摘要）

公开：`GET /__ping`、`GET /api/version`、静态 `/index.html /app.js /ui-logic.js /outbox.js /markdown.js /style.css /manifest.webmanifest /icon.svg /apple-touch-icon.png /icon-512.png`、`GET /`（配对页/入口）、`GET /?code=`（一键配对）、`POST /auth`。
需 cookie：`GET /api/me`、`GET /api/sessions`、`GET /api/sessions/search?q=`（任意已配对设备；路由在 `/:id` 前）、`GET /api/sessions/:id[?beforeSeq=]`、`GET /api/sessions/:id/live`、`GET /api/attachments/sha256:<64hex>`、`GET /api/events`（SSE）、`GET /api/pending`、`GET /api/sessions/:id/queue`、`GET /api/origins?sessionId=`、`GET /api/files/roots`、`GET /api/files/list?root=<id>&path=<rel>`、`GET /api/files/read?root=<id>&path=<rel>`、`GET /api/push/key`、`GET /api/notify/status`、`POST /api/sessions/new`、`POST /api/sessions/:id/rename`（approve）、`POST /api/sessions/:id/send`、`POST /api/sessions/:id/stop`、`POST /api/sessions/:id/queue/:itemId`、`POST /api/approvals/:id/decide`、`POST /api/questions/:id/answer`、`POST /api/push/subscribe|unsubscribe|test`、`POST /api/notify/test`（approve）、`POST /api/e2ee/activate` / `POST /api/e2ee/disable`（均需 HMAC proof）、`POST /api/logout`。
文件路由都在设备鉴权之后、**不在 E2EE 豁免名单**里：已激活 E2EE 的设备自动走 JSON 加密信封（明文 426）。`/api/files/*` 需要 **approve/full**（readonly → 403 forbidden），无写操作；未知/非法路径按 400，缺失按 404，超大文件按 413，统一 `{ ok:false, status, error }`。

## 配置（`cordis.patch.yml` 的 `dsh-shore` 块）

`host`, `port`(8794), `lanProxyPort`(8795), `tunnelBin`（空=自动探测：`pluginDir/bin/cloudflared(.exe)` → PATH 中 `cloudflared`；都没有则 quick 隧道报 `missing-bin`，可配置本机路径）, `codeTtlMinutes`(10), `deviceDays`(30), `cfCooldownMinutes`(5), `preferChannel`(auto), `preferTailscale`(true), `publicUrl`（C 固定 URL，如 `https://your-host.example`）, `serveoKey`, `serveoSubdomain`, `autoStartTunnel`(false), `newSessionCwd`（可选：新会话默认工作目录；留空=不指定，用宿主默认）, `workspaceRoots`（`[]`；只读文件页的绝对目录数组；留空且未设 `newSessionCwd` 时文件页无根，UI 显示「未配置 workspaceRoots」；only approve/full 设备可访问）, `nodeBin`（空=自动探测：`cfg.nodeBin` → `DSH_SHORE_NODE_BIN`/`NODE_BIN` → 当前 `process.execPath`(仅 node) → PATH → 平台常见安装路径）, `extraHosts`([]), `debug`(false), `dataDir`(''), `detailReadTimeoutMs`(30000), `rebuildMinIntervalMs`(2000), `tunnelHealthIntervalSec`(90；0 关闭；夹在 30–600), `barkPushUrl`(`https://api.day.app/push`), `barkKey`(''；**默认关闭，用户自行填写，不要提交到公开仓库**), `telegramBotToken`(''；**默认关闭，用户自行填写，不要提交到公开仓库**), `telegramChatId`(''；与 token 同时填才启用 Telegram), `pushAllowedHosts`([]；追加 push endpoint 白名单，支持精确主机/`.suffix`/`*.suffix`), `sseMaxLifetimeSec`(1800；0 关闭), `filesMaxBytes`(4194304，默认 4MB)。

> **监听地址**：默认 `host: 0.0.0.0`（方便局域网反代与手机直连）。如果只在本机使用，请把 `host` 改回 `127.0.0.1` 并把 `lanProxyPort` 设为 `0`（关闭局域网反代）。
>
> 备用通道密钥（`barkKey` / `telegramBotToken`）不要提交到公开仓库或日志；`GET /api/notify/status` 只返回启用状态与订阅数，不返回任何 secret。

### npm 包与可选外部程序

- npm 包**不带** `cloudflared`（`package.json` 的 `files` 不含 `bin/*`）。
- `cloudflared`（可选，Cloudflare quick 隧道）：`tunnelBin` 留空时自动查找插件目录 `bin/cloudflared(.exe)`，再查 PATH 中的 `cloudflared`/`cloudflared.exe`；都找不到时 quick 隧道返回 `missing-bin` 并提示安装 cloudflared 或配置 `tunnelBin`，不影响其他通道（Funnel/`publicUrl`、serveo、localhost.run、局域网反代）。
- `ssh`（可选，serveo 固定子域 / localhost.run 兜底）：需要系统 PATH 中有 `ssh`（Windows 为 OpenSSH 客户端）；没有则这两条 SSH 隧道不可用。

### 兼容性

- **Node ≥22**；Windows / macOS / Linux。
- **外部程序（均可选）**：`cloudflared`（quick 隧道，可 `tunnelBin` 指定或 PATH 查找）；`ssh`（serveo / localhost.run）。
- **跨平台进程管理**：Windows 用 `taskkill /PID /T /F` 结束子进程；macOS/Linux 用 `process.kill(pid, 'SIGTERM'/'SIGKILL')`，不会调用 `taskkill`。
- **node 可执行文件（局域网反代用）**：`nodeBin` 留空自动探测（配置 → `DSH_SHORE_NODE_BIN`/`NODE_BIN` → 当前 `process.execPath`（仅 node）→ PATH → 平台常见路径：Windows `%ProgramFiles%\nodejs\node.exe` / `%LOCALAPPDATA%\Programs\nodejs\node.exe`；macOS `/opt/homebrew/bin/node`、`/usr/local/bin/node`；Linux `/usr/bin/node`、`/usr/local/bin/node`）；找不到则记日志跳过局域网反代。
- **数据目录**：默认 `$DSH_HOME/shore`（`DSH_HOME` 未设则 `~/.dsh/shore`）。
- **可选配置**：`newSessionCwd` / `workspaceRoots` 默认留空（不指定工作目录、文件页无根并提示）；`tunnelBin` / `nodeBin` 默认留空自动探测。
- **如何回退**：停用插件 → 恢复旧版插件目录/配置 → 如需彻底清理可删除数据目录（`$DSH_HOME/shore`：设备、配对码、推送订阅、vapid、日志、pidfile）；回退插件版本不会自动删除数据目录文件（`devices.json` 向下兼容）。

数据目录默认 `$DSH_HOME/shore`：`devices.json`、`codes.json`、`sent.jsonl`、`shore.log`、`pair-qr.svg`、`lan-proxy.pid`（0.10.0，反代自己的 pidfile）。
`attachments` 读取的是 DSH 附件库 `$DSH_HOME/attachments/v1/objects/<前2位>/<sha256>`（只读，只放行图片）。

## 只读压测脚本 `scripts/soak.mjs`

```bash
SHORE_COOKIE='shore_sess=...' node scripts/soak.mjs --base http://127.0.0.1:8794 --rounds 20 --interval-ms 300 --sse-sec 10
```

零依赖 ESM；只读 `GET /api/version`、`/api/sessions`、`/api/sessions/:id`、`/api/events`（SSE 统计 `change`），输出各接口 p50/p95/max、失败次数/状态码与 SSE 事件数；有失败 exit 1；不写任何文件。**E2EE 已启用的设备会 426，跑不了**（请用未加密设备或先 `shore e2ee_off deviceId=...`）。

## 测试

```bash
node --test     # 191 pass / 0 fail（0.12.0）
```

覆盖：配对/令牌/权限/损坏隔离、栅栏、HTTP 端到端、审批/提问/队列、SSE、隧道 URL 解析、二维码、装配级联调；`tests/review-fixes.test.mjs`（SWR dirty、readSession 超时、分页、附件读取与接口、发图校验、回显去重、重建节流与冷读合并、旧码清理）；`tests/channels.test.mjs`（Funnel 优先的 `choosePrimaryUrls`、`orderLinkUrls` 去重与顺序、隧道异常退出退避重连、健康检查 1/2 次失败与成功清零、停止取消定时器、interval=0 关闭；P2-3：启动途中 stop 停掉刚起的隧道/不继续 serveo/ssh/返回 stopped、stop 后新 gen 不被旧 gen 影响）；`tests/attachment-rollback.test.mjs`（P1-2：注入记账假 attachments 服务，断言 saveImage 被调用/参数与返回值/失败后对象仍可被假服务与磁盘读到、exists/remove 调用计数 0、并发一成一败保留、响应无 fresh）；`tests/files.test.mjs`（只读文件服务的根/排序/截断/mime/大小 413/缺失各状态/路径安全含编码与空字节/symlink 越界、HTTP 401/readonly 三路由 403/approve 可 list 与 read/400/404/413/roots 形状、E2EE 426 与加密解密）；`tests/tunnel-timers.test.mjs`（P1-3：cloudflare/ssh/serveo 注入假时钟与假 child：start gen1→stop→start gen2→强触发 gen1 旧超时→不杀 gen2 child/gen2 正常/不 onExit、超时正常一次、连续 start/stop 不串代）；`tests/lan-proxy-reap.test.mjs`（P1-4/P1-6/P2-1/P2-2：probe+pidfile 双确认才杀、端口空闲忽略 pidfile 不杀直接 spawn、无 pidfile/pid 不一致不杀不 spawn 且 `lanProxyError`、非自家占用不杀不 spawn、stop 清理 pidfile 与重启定时器、转发头覆盖 XFF/设置 proto、pidfile 与 probeIdentity 纯函数）；`tests/core.test.mjs` 含 Secure cookie `x-forwarded-proto` 判据；`tests/live.test.mjs`（轻量进度状态机、未知事件、TTL、HTTP detail `/live` 接线）；`tests/markdown.test.mjs`（代码块/未闭合围栏/标题/列表/引用/行内/危险链接/HTML 注入字面/空输入 + 文件页纯函数）；`tests/push-rfc8291.test.mjs`（RFC8291 加密/请求头/body 结构/JWT 验签/UA 反向解密/截断/篡改与错 auth 失败/非法密钥回退不炸）；`tests/notify.test.mjs`（Bark/Telegram 空配置不发请求、URL/JSON 形状、通道隔离、日志不含 token、`/api/notify/status` 不泄 secret、`/api/notify/test` 权限）；`tests/notify-triggers.test.mjs`（`turn/end` 正文/tag 兜底、待办数量通知走 notifier）；`tests/sessions-manage.test.mjs`（rename/search 校验/宿主异常/HTTP 路由顺序与权限）；`tests/pwa-c1.test.mjs`（收藏/未读/排序/安装引导纯函数、manifest JSON+shortcuts+图标存在、sw.js 语法与离线壳排除逻辑、资源版本号与 SW 缓存名统一 `20261215-3000`；`tests/cross-platform.test.mjs`（`findNodeBin`/`findTunnelBin` 自动探测、`killPidForPlatform` 跨平台分支、隧道非 Windows 不调 taskkill、`createSession` 空 cwd 不传、公开配置/包元数据检查）、发图体积预检 `estimateImagePayload`）；`tests/p2-push.test.mjs`（0.11.0：push 超时/并发/失败计数/日志脱敏、vapid 损坏不覆盖且明确失败/缺失生成 0600/正常复用不重写、endpoint 白名单含 evil/http/userinfo/端口/自定义主机与发送时再校验）；`tests/p2-http.test.mjs`（0.11.0：`/api/notify/test` 限流注入时钟 429/Retry-After/不同设备独立/失败也计数；vapid 损坏时 push 路由 503 JSON 与文件不变；订阅白名单 400）；`tests/e2ee-v2.test.mjs` 扩展 P0-1（disable proof 缺/错 400 不关闭、正确 200 清 key、幂等、426、本机 `e2eeDisable`）与 P1-1/P1-F（加密失败 500 纯错误不泄漏、SSE 带 `x-shore-e2e:1`、`isEncryptedResponse`/`classifyE2eResponse` 分类矩阵、`decideApiResponse` 409 body error 决策、源码接线断言）；`tests/review-fixes.test.mjs` 更新 disable 带 proof 与 XFF 最后一段。

## 还没做 / 已知

- **流式仍是轻量进度，不是 token 级**（持久化事件里没有 delta 文本）；真正的逐 token 流式需 DSH 宿主提供事件源。
- 文件页只读（不写/删/上传）；单文件上限 **4MB**（`filesMaxBytes`），E2EE 下走 JSON base64 信封（体积约 ×1.33，4MB 原始约 5.4MB base64，仍适合中小文件）；发图客户端压缩后按原始 >8MB/约 11MB base64 提前拒绝（服务端仍保留 8MB 图片校验与 16MB 请求体 413）；客户端发图体积预检与 SSE/live 超时策略真机尚未逐项复验。
- 扩展热更新未做。
- 隧道重连/退避/健康检查的真实网络故障时序仍需现场验证（单测已全注入 mock，不连公网）；`attachments.saveImage` 的内部校验在 DSH 宿主里，黑盒对待。
- 0.10.0 P1-4：0.9.0 遗留的旧 `lan-proxy.js 8794 8795` 孤儿进程没有 pidfile 和新 `/__lan_proxy_id` 端点，会被新逻辑视为非自家占用而不杀；需手动清一次旧进程后重载插件，之后 0.10.0 自己留下的孤儿可自动接管清理。
- 0.10.0 P1-6：Tailscale Funnel 是否覆盖/追加 `X-Forwarded-For`、是否带 `x-forwarded-proto: https` 需真机实测确认；代码按可信代理最后一跳处理，反代侧覆盖 XFF 防客户端自带污染。浏览器端 E2EE 降级检测（toast/SSE/附件）只有纯函数与服务端响应头单测，未跑真实浏览器。
- 0.10.0 P1-2：prompt 失败不再自动删除已入库的附件对象（避免并发互删），孤儿对象需将来离线清理（本轮未做）。
- 0.10.1：端口 8795 被非自家进程占用或身份不一致时不再重试/不杀，只在 `lanProxyError` 里可见（暂无自动重试入口，需排查端口或重载插件）。
- 0.10.1：E2EE 威胁模型诚实边界——静态壳与 `public/app.js` 未做 SRI/pinning，能替换 TLS 证书的主动 MITM 也能替换前端脚本读到 localStorage 里的 key；E2EE 防的是被动抓包与中继翻看，不防主动篡改前端（详见 docs/E2EE.md）。
- 0.11.1（Phase E2，修 0.11.0 复审）：SSE `event: close` 明文控制帧不再让 E2EE 客户端误报降级（服务端 E2EE 连接不发 close + 客户端 `classifySseFrame` 静默重连）；`/api/push/test` 限流与 notify/test 共用桶；live 默认 TTL 1h 使 10 分钟 maxRun 生产可达；发图预检按真实解码字节（恰好 8MB 允许）；搜索过滤 subagent + 列表过滤单测；vapid 校验 P-256 曲线与公私钥配对；`apply` 支持 `port: 0` 且 `shore status` 返回实际端口（测试端口竞态修复，连跑 5 次全绿）；SW 缓存/资源版本 `20261215-2900`。仍未做：真机 SSE 寿命/驱逐与 8MB 图边界实测。
- 0.11.0 已清旧 P2 清单：push fetch 超时/并发、vapid 损坏不重建、push endpoint 白名单（SSRF 打点）、`/api/notify/test` 限流、SSE 满员驱逐 + 最长寿命、live.running 10 分钟兜底、文件默认 4MB + E2EE base64 放大说明、发图客户端体积预检、turn/end 过滤 subagent、SW 缓存名与资源版本一致。仍未做：RFC8291 官方测试向量（无可靠向量，未编造）；P3 遗留——8795 端口被非自家进程占用后无自动重试入口（需排查/重载）、带 cookie+`x-shore-e2e` 打无 body 路由等边角探测面按已接受记录；404/400 存在性探测风险：approve 设备本来就能 list 工作区，记为已接受/不另改。发图预检与真机 SSE 寿命/驱逐行为未真机验证。
- E2EE 明文边界（v2）：`/api` JSON、附件图片、SSE change 均已加密；SSE 心跳 `ping`（`{t}`）明文；静态壳/配对页/`/api/version`/`/__ping` 明文；Web Push 正文按 RFC8291 加密到浏览器订阅密钥（不走 E2EE 信封，服务端仍持有明文 payload）；`#k=` fragment 仍未实现（手工口令）；真机 E2EE 图片/SSE 仍需真机验证。
- PWA 离线壳只缓存静态壳文件，**不缓存任何会话数据**（`/api/*` 永远走网络）；旧版 SW 可能需第一次在线后（或清站点数据）才切到新离线壳；离线时只能打开壳页面，数据区会显示网络错误/重连提示。
- 会话搜索依赖宿主 `sessionController.search`；不同宿主版本返回片段可能为空；0.11.1 起按可见会话集合过滤子会话（`isSubagentSession`），宿主列表不可用时退回仅按搜索结果自身 `header` 标记过滤。收藏/已读仅存本机 `localStorage`，不跨设备同步。
- 二维码图片：`shore link` 会生成 `pair-qr.svg`（`qrFile`），页面里显示链接与配对码表单。
