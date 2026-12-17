# 随身岸 2.0 · 连接通道指南（三条路径）

插件同时兼容三条「从手机连回电脑」的路径，主通道可以在配置里挑。电脑端始终是同一个服务：
`0.0.0.0:8794`（主服务）+ `0.0.0.0:8795`（node 局域网反代，绕开 DeepSeek Harness.exe 的防火墙规则；`nodeBin` 默认留空自动探测，跨平台，见 README 配置节）。

## 路径 A：Serveo 固定子域（浏览器即可，零 App）

- **怎么配**：
  1. 在电脑上生成专用 SSH key（默认 `~/.dsh/shore/serveo_key`，插件已生成）。
  2. 打开 `https://console.serveo.net/ssh/keys?add=<公钥指纹>`，用 Google / GitHub 登录（或注册 console 账号并点验证邮件）后注册这把 key。
  3. 在配置里写：
     ```yaml
     serveoSubdomain: your-subdomain
     ```
  4. `shore tunnel_start` 或 `shore link`。
- **得到**：`https://<your-subdomain>.serveousercontent.com`（固定子域，重连/重载都不变）。
- **手机端**：Safari 直接打开链接；第一次配对后 cookie 30 天（滑动续期）。
- **优点**：不用装 App，不用换 Apple ID；TLS 由 serveo 终结；HTTP/WS 都通。
- **缺点**：serveo 免费隧道可能被限流或被网络掐断；同一来源同时开两个会话会互相挤掉（别在测试时另开第二个连接）；重连后如果服务端给新子域请检查日志里的 URL。
- **配置项**：`serveoKey`（默认 dataDir/serveo_key）、`serveoSubdomain`。

## 路径 B：Tailscale 直连（固定 100.x 内网地址，最稳）

- **怎么配**：
  1. 电脑装 Tailscale（Windows 客户端），登录一个账号（Microsoft / Google / GitHub / Apple）。
  2. iPhone 装 Tailscale App（**需非中国大陆 Apple ID**，中国区 App Store 没有 VPN 类应用），登录**同一账号**，打开 VPN 开关。
  3. 插件会自动发现 `100.64.0.0/10` 的地址（`preferChannel: tailscale`，或 `auto` 且未配 `publicUrl` 且 `preferTailscale !== false` 时当主通道）。
- **得到**：`http://100.x.x.x:8795`（固定、不需要公网域名/隧道、WireGuard 加密出站）。
- **优点**：校园网 AP 隔离也挡不住；断网重连后还是同一个地址；cookie 不换域名一直有效；延迟最低。
- **缺点**：iPhone 需要外区 Apple ID + 装 App；Tailscale 控制面在部分网络下可能较慢。
- **配置项**：`preferChannel: tailscale`、`preferTailscale: true`。

## 路径 C：Tailscale Funnel（不装 iPhone App 的固定 HTTPS 网址）

- **怎么配**：
  1. 电脑 Tailscale 已登录（同路径 B 第 1 步）。
  2. 在 Tailscale admin console 打开该 tailnet 的 **HTTPS 证书** 与 **Funnel**（Funnel 需要 MagicDNS、HTTPS、ACL 里的 `funnel` 节点属性，见 Tailscale 文档）。
  3. 电脑执行：`tailscale funnel 8794`（把本机 8794 发布到 `https://<机器名>.<tailnet>.ts.net`）。
  4. 插件配置写 `publicUrl: https://<机器名>.<tailnet>.ts.net`，`preferChannel: public`（或 `auto`，有 `publicUrl` 时 public 自动优先）。
- **得到**：固定 HTTPS 网址，**手机 Safari 直接开，不用装 App、不用外区 Apple ID**。
- **优点**：固定域名、HTTPS、跨网可用、实现简单（就是把一个公网 URL 写进配置）。
- **缺点**：Funnel 是 Tailscale beta 功能；公开到互联网（靠设备 cookie 保护，仍建议只给自己用）；Tailscale 控制面需可达；流量经 Tailscale 边缘。

## 通道选择优先级（配置）

```yaml
preferChannel: auto        # auto | tailscale | public | tunnel
publicUrl: ''              # C 通道：固定公网 URL，如 https://your-host.example
serveoSubdomain: ''        # A 通道：注册 key 后填固定子域，如 your-subdomain
serveoKey: ''              # 默认 <dataDir>/serveo_key
preferTailscale: true      # 仅在没配 publicUrl 且 preferChannel=auto 时生效
```

- `auto`（与 `src/channels.js` 的 `choosePrimaryUrls()` 一致）：**有 `publicUrl` → 用 C（public 优先，即使有 100.x、即使 `preferTailscale=true`）**；没配 `publicUrl` 且有 100.x 且 `preferTailscale !== false` → 用 B；都没有 → 公网隧道（cloudflared quick → serveo → localhost.run）或局域网。
- `preferChannel: public`：只用 publicUrl（没配则无主通道，不回退 100.x）；`tailscale`：只用 100.x；`tunnel`：直接拉起公网隧道。
- `shore link` 返回里 `primaryChannel` 会告诉你这次主通道是哪条（`tailscale` / `publicUrl` / `serveo` / `cloudflare` / `lan`），`urls` 会同时列出当前可用的所有通道。

## 手机端不需要改任何东西

三条路径最终都指向同一台电脑上的同一套 HTTP API（8794）：
- 认证：一次性码 → 设备令牌（只存 SHA-256）→ HttpOnly + SameSite cookie（30 天、滑动续期、可退出）
- 栅栏：Host 白名单 + Origin 同源 + Sec-Fetch-Site；失败配对限流
- 数据：会话列表/详情（分页 20 条非工具/页，上滑加载更早）/发消息/发图（手机压缩 + 类型魔数校验）/停止/新建/队列（插队、撤回）/审批/提问/SSE 推送
- 来源辨别：`sent.jsonl` 记手机发出的 rpcId；`clientTimeZone` 判电脑；其余为其他通道

## 对比

| 维度 | A serveo 固定子域 | B Tailscale 直连 | C Tailscale Funnel |
|---|---|---|---|
| 是否需要 iPhone 装 App | 否（只用 Safari） | **是**（需外区 Apple ID） | 否（只用 Safari） |
| 是否需要电脑账号 | serveo console（Google/GitHub） | Tailscale 账号（Microsoft/Google/GitHub/Apple） | 同 B |
| 固定网址 | 是（注册 key + 固定子域后） | 是（100.x 内网地址） | 是（*.ts.net） |
| 校园网 AP 隔离 | 绕开（公网中转） | 绕开（WireGuard） | 绕开（Tailscale 边缘） |
| 断网重连 | 自动重连；域名固定则无需重配 | 自动恢复 | 自动恢复 |
| 依赖外部服务可用性 | serveo（可能限流/被掐） | Tailscale 控制面/DERP | Tailscale 控制面 + Funnel |
| HTTPS | 是（serveo 证书） | 否（WireGuard 内的明文 HTTP） | 是（ts.net 证书） |
| 上手难度 | 低 | 中（外区 Apple ID + App） | 中（需 admin 开 Funnel） |

## 配置示例

最小可用配置（三选一即可，插件不内置任何个人实例/域名）：

```yaml
# C：固定公网 HTTPS（推荐，手机不用装 App）
preferChannel: auto
publicUrl: 'https://your-host.example'

# A：serveo 固定子域（备胎）
# serveoSubdomain: your-subdomain
# serveoKey: 默认 ~/.dsh/shore/serveo_key

# B：Tailscale 直连（需 iPhone 装 Tailscale）
# preferChannel: tailscale
```

- **A serveo 注意**：免费账号限制同时 3 条隧道 / 短时间开太多会拒绝（`remote port forwarding failed for listen port 80`），等 1 分钟再试即可；Cloudflare quick 常 429，会自动退到 serveo。
- **B Tailscale 直连**：电脑与 iPhone 登录同一 tailnet 账号后，`shore status` 的 `tailscale.baseUrls` 会自动出现 `http://100.x.x.x:8795`。
- **C Tailscale Funnel**：在 admin 开启 Funnel（HTTPS 证书 + Funnel ACL）后执行 `tailscale funnel --bg 8794`，把固定地址填进 `publicUrl`、Host 白名单会放行。
- **`shore link channel=`**：`auto | tailscale | public | tunnel`，可强制某条通道生成配对链接，方便逐条对比；`urls` 会同时列出当前在跑的所有通道。
- **安全**：Funnel/serveo 暴露在公网，靠一次性码 + 设备 cookie + Host/Origin 栅栏 + 配对限流防护；公网会有扫描请求（均 401）。不要外泄配对链接/码。

## 0.3.0 修复记录

- **8795 反代修复**：`server/lan-proxy.js` 不再改写 Host，带 `Origin` 的 POST（发送/审批/退出/新建/队列/配对）可正常通过 Origin 栅栏；局域网/100.x 仍在 Host 白名单内。
- 详情缓存改 SWR：事件只标脏，请求先回旧数据秒回（热读 ~0.03–0.06s），后台重建（最小间隔 2s）完成后 SSE `detail` 通知；`readSession` 30s 超时。
- 附件接口只放行图片（≤10MB，魔数判类型）；发图服务端按魔数校验真实类型。
- `shore link` 每次会清掉旧的一次性码；`preferChannel: auto` 在有 `publicUrl` 时 **public 优先**（没配 publicUrl 才优先 100.x）；**手机主用 Funnel 时直接收藏你的固定地址（如 `https://your-host.example`）即可**（或 `shore link channel=public`）。
