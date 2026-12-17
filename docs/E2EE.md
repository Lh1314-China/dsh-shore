# E2EE 设计与实现（v2，2026-12-15 / 0.11.1；0.13.5 发布前审计同步）

> 状态：**v2 已实现**（0.9.0 Phase C2；0.11.1 明确 SSE 控制帧语义）。覆盖范围 = `/api` 的 JSON 请求/响应 + 附件图片（`/api/attachments/*`）+ SSE 的 `change` 帧与 `stream` 文本流帧（0.13.0；`stream` 是加密数据帧，不是明文控制帧）。**不在覆盖范围（明文）**：SSE 心跳 `ping`（`event: ping`，data 只有 `{"t":...}`，不含敏感内容）、SSE 控制帧 `close`（`event: close`，data `{}`，仅表示服务端主动结束连接，**不含业务数据**；0.11.1 起对 E2EE 连接服务端不再发送该帧，直接结束由客户端静默重连）、`/api/version`、`/__ping`、静态壳（`/`、`/index.html`、`/app.js` 等）、配对页与 `/auth` 表单。**Web Push** 正文用 RFC8291 `aes128gcm` 加密到浏览器订阅密钥（服务端在发送前构造明文 payload，再按订阅密钥加密；不走 E2EE 信封）。密钥来源仍是手工口令（`shore e2ee deviceId=<id>` → 手机列表页 🔐 面板粘贴），`#k=` fragment 方案**仍未实现**（真机验证后再做）。**0.13.5 发布前审计 P1-7**：解密失败的明文 400 控制响应带 `x-shore-e2ee-error: bad` 头（无 `x-shore-e2e`，仅含 `{ok:false,error}` 不含业务数据），客户端归类为 `e2ee_bad` 显示「端到端解密失败（口令不对或请求被改）」，不再误报降级 toast。测试见 `tests/e2ee-v2.test.mjs`、`tests/events.test.mjs`、`tests/review-fixes.test.mjs`、`tests/files.test.mjs`、`tests/release-fixes.test.mjs`。

## 威胁模型（到底防谁）

DSH 已在电脑上落盘（会话文件、附件库都在本机），手机页面要发消息、给模型喂图，**电脑/插件进程必然看到明文** —— 所以 E2EE 不可能防「电脑被黑」或「插件自己」。它只防一层：

- **公网链路上的中间人 / 中继方**：Tailscale Funnel 边缘、Cloudflare/serveo/localhost.run 的 SSH 跳板、校园网网关、同 Wi-Fi 抓包者——它们能看到 TLS 之外的字节，但不应该看到消息正文、会话标题、审批内容、图片字节、SSE 里的会话活动标识（sessionId/type/seq）。
- 现有 TLS 已经挡住「纯被动抓包」；E2EE 额外挡住「中继方终止 TLS 后翻看内容」。**诚实边界**：静态壳与 `public/app.js` 本身未做 SRI / 证书 pinning，能替换 TLS 证书的主动 MITM 也能顺手替换前端脚本，进而读到 `localStorage` 里保存的口令/key；所以 E2EE 防的是被动抓包与「中继翻看业务数据」，不是能篡改前端代码的主动攻击者。

不防：电脑被入侵、浏览器被 XSS/恶意扩展、手机被入侵、插件日志自己写明文、时间/流量侧信道（仍能看出「有请求、多长、什么时候」）。base64 信封让 JSON/附件/Sse 流量略大（约为原始字节的 4/3）。SSE `ping` 的时间戳与频率可见。

## 密钥怎么来（关键，不能走公网）

不能用配对码派生密钥：配对链接里的 `?code=` 是发给服务器的，TLS 终止点（中继）能看到它，知道 code 就能推出同把钥匙——等于白做。

当前方案（已实现）：**手工口令**。

1. 电脑 `shore e2ee deviceId=<设备id>` 生成 32 字节随机 `e2eKey`（base64url 43 字符），只显示一次；服务端存进该设备记录（`devices.json`，0600；`auth.list()` 与 `/api/me` 不返回 `e2eeKey`），并把设备置 `e2e=false`（等待手机激活）。
2. 手机在列表页 🔐 面板粘贴口令 → 客户端只发 **HMAC 证明**（`HMAC-SHA256(key, 'shore-e2ee-activate-v1')`），口令本身不过公网；服务端 `timingSafeEqual` 校验后把设备标记 `e2e=true`。
3. 客户端把口令存进 `localStorage`（`shore_e2e_key`，JS 需要它；这是 XSS 风险点，靠 CSP + DOM `textContent` 渲染守住），并用 HKDF-SHA256 派生 AES-256-GCM 密钥（salt `shore-e2ee-v1` / info `ds-shore-e2ee-v1`）。
4. 激活后的设备**所有 `/api/*` 请求**必须带 `x-shore-e2e: 1`；无 header 回 `426 {error:'e2ee_required'}`，拒绝降级到明文。未激活设备继续走明文（兼容旧客户端/旧页面）。

`#k=<e2eKey>` 链接 fragment 方案**未实现**：fragment 不随 HTTP 请求发给服务器/中继，方向是对的，但 302 跳转后 fragment 是否保留因浏览器而异，需真机验证后再说；当前仍用「手工粘贴口令」。

## 传输格式（v2）

- 算法：AES-256-GCM；每次随机 12B IV；密钥 = HKDF-SHA256(e2eKey, salt='shore-e2ee-v1', info='ds-shore-e2ee-v1', 32B)。
- 信封格式统一：`v1:<base64url(iv12 || ciphertext || tag16)>`。
- AAD 绑定 `${METHOD} ${pathname}`（例如 `GET /api/sessions`、`GET /api/attachments/sha256:<hex>`、`POST /api/sessions/s1/send`），防重放/串路径改包。
- **JSON**（`/api/*`）：请求体 `{ "e2e": "v1:..." }`（内层是 JSON 字符串）；响应 `{ "e2e": "v1:..." }` + 响应头 `x-shore-e2e: 1`。加密/解密函数 `encryptJson` / `decryptEnvelope`；失败回 `400` 明文控制响应 + `x-shore-e2ee-error: bad`（`sendE2eeBad()`，删掉任何 `x-shore-e2e` 头、仅含错误 JSON、不含业务数据；0.13.5 P1-7）或客户端提示口令不对，不静默降级。
- **附件**（`GET /api/attachments/sha256:<hex>`）：
  - 非 E2EE 设备：保持原图 `image/*` + `private, max-age=86400, immutable`。
  - E2EE 设备：`200 text/plain; charset=utf-8`、`x-shore-e2e: 1`、`cache-control: no-store`、`x-content-type-options: nosniff`，body 为 `encryptBytes(图片字节, key, 'GET ' + pathname)` 得到的 `v1:` 信封（不走 gzip）。404/413 仍走 JSON 错误（自动加密）。客户端 `fetch(url, {headers:{'x-shore-e2e':'1'}})` → `e2eDecryptBytes` → Blob（mediaType 取消息 `m.images[].mediaType`，缺失按魔数 sniff）→ `URL.createObjectURL`，用 `attachmentObjectUrls` Map 缓存 Promise；`clearLocalCache()` / 切换口令时 revoke 并清空；CSP `img-src` 已允许 `blob:`。注意：E2EE 下密文响应不做 public 缓存，图片 blob 仅存在当前页面内存。
- **SSE**（`GET /api/events`）：
  - E2EE 设备无 `x-shore-e2e: 1` → `426`（客户端据此提示/走轮询兜底）。
  - 普通客户端（无 key）：`event: change` + `data: {"sessionId","type","seq","at"}`（与 v1 完全兼容）。
  - E2EE 客户端：`event: change` + `data: {"e2e":"v1:..."}`，内层 payload 仍是 `{sessionId,type,seq,at}`，AAD=`GET /api/events`。
  - 心跳 `event: ping` 保持明文 `data: {"t":...}`（不含敏感信息，见威胁模型里的流量侧信道说明）。
  - **控制帧 `event: close`（0.11.1 P2-1）**：用于服务端主动结束连接（满员驱逐/寿命到期，data 恒为 `{}`，不含业务数据），属于**允许的明文控制帧**，与 `ping` 同列。E2EE 客户端收到 `close` 时视为控制帧：静默结束读流循环并按现有 3s 逻辑重连，不解析 data、不弹「可能被中间人降级」告警；`ping` 继续忽略；其它无 `{e2e}` 信封/非信封帧仍按降级失败处理（P1-1 不放宽）。**双保险**：服务端对带 `e2eKey` 的连接在驱逐/寿命到期时不再发送明文 `close` 帧，直接 `cleanup()`/`res.end()`（日志记 `reason=evicted|lifetime`）；明文客户端仍收到 `event: close` 以兼容旧客户端。客户端分类纯函数见 `public/ui-logic.js` `classifySseFrame(frame)` → `{kind:'ping'|'control_close'|'decrypt'|'downgrade'}`。**0.13.5 发布前审计 P0-1**：SSE 连接记录 `deviceId`；设备吊销/权限变更/登出/`e2ee_off`/E2EE 密钥切换时 `events.closeDevice(deviceId, reason)` 断开该设备全部连接（明文收 `event: close` 并 end；E2EE 连接不发明文 close 直接 end，旧连接不再收到任何 `change`/`stream` 帧）。
  - **文本流帧 `event: stream`（0.13.0 Phase F）**：逐 token 文本流属于**加密数据帧**（不是明文控制帧）。普通客户端收到 `event: stream` + 明文 JSON `{sessionId,turn,step,kind:'text',text,at}`；E2EE 客户端收到与 `change` 相同的 `{e2e:"v1:..."}` 信封（AAD 仍为 `GET /api/events`，内层 payload 为上述对象）。客户端 `classifySseFrame` 对 `event: stream` 且带合法 `v1:` 信封返回 `{kind:'decrypt_stream', envelope, frame}`，用 `e2eDecrypt(envelope, 'GET /api/events')` 解密后只接受 `kind === 'text'` 的可见正文；**缺信封/明文/坏信封的 `stream` 帧仍按 P1-1 降级失败处理，绝不当数据用**。服务端只转发 `assistant/chunk` 的 `text-delta`，不转发 `reasoning-delta`（内部思考）与 `tool-call-delta`（工具入参），因此 E2EE 密文里也不含 reasoning/工具入参；日志只记长度/次数不记正文。
  - 浏览器端 E2EE 模式不能用 `EventSource`（无法加自定义 header），改成 `fetch('/api/events', {headers:{'x-shore-e2e':'1'}})` + `res.body.getReader()` 读流；`public/ui-logic.js` 的纯函数 `parseSseChunk(buffer, chunk)` / `parseSseFrame(frame)` 处理 `\n\n` 分帧、CRLF、多行 `data:`、跨 chunk；`classifySseFrame(evt)` 分类：`ping` 忽略、`control_close` 静默结束并重连、`decrypt` 用 `e2eDecrypt(cls.envelope, 'GET /api/events')` 解密再 JSON.parse、其余 `downgrade` 走降级提示；断流/异常 3s 重连（`pollDelay=3000`），连上后轮询兜底 30s；`stopSse()` 同时 abort fetch、清重试定时器、close EventSource。
- **401 / 静态壳 / 配对页 / `/auth` / `/api/version` / `/__ping`**：保持明文。
- 失败行为：解密失败 → 400/提示「口令可能不对」；不静默降级到明文。
- **响应防降级（0.10.0；0.10.1 P1-F 修正 401/409）**：E2EE 激活设备（本地有 key）下，客户端 `api()` 要求每个业务响应带 `x-shore-e2e: 1` 头且 body 是 `v1:` 信封；缺头且不是下列明文控制响应 → 直接失败（`code: 'e2e_downgrade'`，提示「响应未加密，可能被中间人降级；请检查网络或重新启用加密」，5s 限频 toast），不解析明文 body；有头但信封/解密失败同样失败。明文控制响应仅限：`401`（登录失效，先于降级判定处理，**不使用 body 数据**，不弹降级 toast）、`409`（服务端已关闭 E2EE，安全读 JSON **仅**在 `error === 'e2ee_not_active'` 时清本地 key/缓存并切回明文；其它 409 一律按降级失败，不把明文当业务数据）、`426`（`e2ee_required` 提示）、**`400` 且响应头 `x-shore-e2ee-error: bad`（0.13.5 P1-7：服务端解密失败错误，`classifyE2eResponse` 归为 `e2ee_bad`，客户端只读明文 JSON `error` 作错误文案，不弹降级 toast、不当业务数据）**。`/api/version` 明文边界除外；非 E2EE 设备保持旧明文行为。`fetchAttachment` 先判 401 再判加密头，同样要求 `x-shore-e2e: 1`；E2EE SSE 缺头停止重连并提示；SSE 的 `ping` 与 `close` 是两个允许的明文控制帧（不含业务数据，`close` 静默重连不告警），其它帧缺 `{e2e}` 信封仍提示降级。服务端 `sendJson` 加密失败**不回退明文**：记日志后返回 `500 {ok:false,error:'e2ee_encrypt_failed',message:'响应加密失败'}`（纯错误、无敏感数据、无 `x-shore-e2e` 头、`connection: close`）；附件加密失败同此。SSE 200 响应对 e2e 客户端也带 `x-shore-e2e: 1`。

## 密钥轮换与设备变更

- **重新生成口令**：`shore e2ee deviceId=<id>` 会生成新 key 替换旧 key（旧 key 立即失效），并把该设备置 `e2e=false`；手机会收到 `e2ee_required`/`e2ee_not_active` 之类回应（或下次请求 409/激活失败），需要在手机 🔐 面板重新粘贴新口令并 🔐 激活。旧口令在服务端已无法通过 HMAC 验证，也解不开任何新密文。
- **关闭 E2EE（0.10.0 起需证明）**：
  - 本机工具 `shore e2ee_off deviceId=<id>` 直接操作 `devices.json`，不经 HTTP，清除该设备 key（`e2eKey=''`）并置 `e2e=false`，恢复明文。
  - 手机端/HTTP `POST /api/e2ee/disable` 必须携带（自动解密后的）body `{proof}`，`proof = base64url(HMAC-SHA256(e2eKey, 'shore-e2ee-disable-v1'))`，服务端用设备当前 key `timingSafeEqual` 校验；缺/错 proof → `400 {ok:false,error:'e2ee_disable_failed',message:'关闭加密需要口令证明'}` 且**不关闭**（避免 cookie 泄露者无口令就降级）。正确才清 key，随后照常清本地口令。明文无 `x-shore-e2e: 1` 仍先 426。设备本身未启用 E2EE（`e2eKey` 空）调 disable 幂等返回 `200 {ok:true,e2ee:false,disabled:false}`。手机 🔐 面板「关闭加密」用本地保存的口令计算 proof 发送，失败会明确提示。
- **XFF / Secure cookie（0.10.0）**：仅 loopback 来源采信 XFF 且取最后一段（最近受信代理写入）；非 loopback 忽略 XFF；局域网反代转发时覆盖 `x-forwarded-for` 为真实 socket 地址并设 `x-forwarded-proto: http`。`shore_sess` 在 `x-forwarded-proto` 首段为 `https` 时加 `Secure`（loopback 直连不加）。Funnel 是否覆盖/追加 XFF 以及是否带 `x-forwarded-proto: https` **需真机实测确认**（代码已按「可信代理最后一跳」处理并能防客户端自带 XFF 污染限流键）。
- **换设备 / 清站点数据 / 换浏览器**：`localStorage` 里的口令丢失，需要电脑重新 `shore e2ee deviceId=<id>` 生成（或沿用未轮换的口令重新粘贴）并在新页面 🔐 激活；只清站点数据不吊销服务端设备（cookie/口令另算）。
- **多设备**：每个设备独立 key（`devices.json` 每设备一条 `e2eKey`），互不影响。
- `#k=` fragment 方案仍未实现（见上）。

## 服务端落地位置

- `src/e2ee.js`：`deriveE2eeKey` / `makeE2eeKeyString` / `validE2eeKeyString` / `e2eeActivationProof` / `encryptJson` / `decryptEnvelope` / `encryptBytes` / `decryptEnvelopeBytes`（内部共享 raw AES-GCM；纯函数可单测）。
- `src/http.js`：E2EE 强制块覆盖所有 `/api/*`（不再豁免附件/SSE/文件上传；无 header 426）；`readBody` 解密请求信封；`sendJson` 自动加密响应；附件路由按 `res._shoreE2eKey` 返回二进制信封；`/api/events` 把 `deviceId`/`e2eKey`/`e2eAad` 传给 events hub；`E2EE_BAD` 明文 400 经 `sendE2eeBad()` 加 `x-shore-e2ee-error: bad`（0.13.5 P1-7）。
- `src/events.js`：`subscribe(req, res, { deviceId, e2eKey, e2eAad })`（0.13.5 起记录 `deviceId`），`closeDevice(deviceId, reason)` 断开某设备全部 SSE（明文 close / E2EE 直接 end）；`broadcast` 对 e2e 客户端发 `{e2e}`，普通客户端保持明文；`broadcastStream(sessionId, payload)`（0.13.0）写 `event: stream`，e2e 客户端同一 `{e2e}` 信封/AAD，普通客户端明文 JSON，空客户端 no-op、不改 seq；ping 明文；驱逐/寿命到期经 `endClient(client, reason)`：明文连接发 `event: close`，E2EE 连接不发任何明文控制帧直接结束。
- `src/auth.js`：设备记录 `e2eKey`/`e2e`；`e2eeProvision`（生成 key 并置 e2e=false）/ `e2eeActivate`（HMAC proof，timingSafeEqual）/ `e2eeDisable`（本机工具清 key）/ `e2eeDisableWithProof`（HTTP 关闭需 HMAC proof）；`list()` 过滤 key。
- `src/http.js`：`sendJson` 加密失败 → 500 纯错误（不回退明文）；附件加密失败同；`/api/e2ee/disable` 校验 body `proof`。
- `public/app.js`：`api()` 透明加密 JSON 且 E2EE 模式拒绝未带 `x-shore-e2e:1` 的响应；`e2eDecryptBytes` / `fetchAttachment` / `appendImages`（blob URL + 灯箱）；E2EE 下 `fetch` SSE 流 + `parseSseChunk`；`stopSse` 清理两种模式。
- `public/ui-logic.js`：`parseSseChunk` / `parseSseFrame` / `isEncryptedResponse` / `classifyE2eResponse` / `decideApiResponse` / `getE2eeErrorHeader`（0.13.5 P1-7，`e2eeErrorHeader` 可选参数）纯函数（node 可测）。
- 测试：`tests/e2ee-v2.test.mjs`（二进制信封、SSE hub 明文/e2e/ping、HTTP 附件 e2e 426/200 解密/404/413/非 e2e、HTTP /api/events e2e 流可解与非 e2e 明文、SSE 帧解析、源码接线/版本）；`tests/release-fixes.test.mjs`（0.13.5：E2EE_BAD 分类矩阵、HTTP 400 `x-shore-e2ee-error: bad` 且无 `x-shore-e2e`、426 不变、`closeDevice` E2EE 不发明文 close、revoke/logout/set_permission/e2ee_off 断 SSE）；`tests/stream.test.mjs`（0.13.0：`broadcastStream` 明文/E2EE/混合、`event: stream` 帧 E2EE 加密可解、缺信封/明文 stream 帧降级、`decrypt_stream` 分类）；`tests/files.test.mjs`（0.13.0：E2EE full 设备上传 426/加密成功/响应加密）；原有 E2EE 测试（`tests/review-fixes.test.mjs`、`tests/files.test.mjs`）全部保留。

## 限制与未完成

- **真机未实测**：浏览器端 WebCrypto 解密附件图（blob URL / CSP / 灯箱）与 E2EE SSE fetch 流解析在 Node 测试中只覆盖服务端协议与纯函数，**需要用真实手机 Safari/Chrome 验证**。
- `#k=` fragment 方案未实现（手工口令）。
- E2EE 不能防本机被入侵/插件进程/恶意扩展/XSS；Web Push 明文 payload 在服务端构造（随后按订阅密钥 RFC8291 加密），Bark/Telegram 通道内容不经 E2EE 信封，属于另外的信任边界。
- 附件 E2EE 响应为 base64url 文本信封，体积约原始图片 ×1.33（8MB 原始图片 ≈ 10.7MB base64；因此文件页默认上限 0.11.0 起为 4MB，发图客户端 >8MB 原始提前拒绝），且 `no-store` 不复用缓存，每次页面加载需重新 fetch+解密（同一页面会话内由 `attachmentObjectUrls` 缓存）。
- 回滚：用升级前自行备份的插件目录（只读备份，不要直接修改）；0.9.0 无破坏性配置变更，旧客户端/未激活设备继续明文兼容。
