# 第六阶段证据 · Markdown Vault 与 Tailscale 手机入口

- 产品 SHA：`6b8ab3a96ab2e7afc194b567fdb16a83a303a7b0`
- 执行者：Orca 测试负责人
- 日期：2026-12-09
- 本机隔离工作区：`D:\orcaWorkspace\Personal Cognitive System\qa-hosted-vault`，分支 `qa/hosted-vault`
- 服务器：`home-server`（Debian 13，x86_64），Tailscale 1.106.4，Node v24.23.0（发布目录自带运行时）
- 本机：Windows，Node v24.22.3，Microsoft Edge 390 × 844 触屏视口

## 1. 本机（vault 模式）新增用例

命令：`npm --prefix tests test`（先 `npm ci`、`npm --prefix tests ci`）

| 文件 | 用例 | 结果 |
| --- | --- | --- |
| `tests/vault.test.mjs` | R27 Markdown 原件与外部编辑后网页/搜索读取 | 通过 |
| `tests/vault.test.mjs` | R28 多图顺序、字节一致、重启后按编辑后正文与链接检索并带上下文 | 通过 |
| `tests/vault.test.mjs` | R29 附件写入中断无残留、等权重试一条、同 ID 并发、冲突 409、并发互不丢失 | 通过 |
| `tests/vault.test.mjs` | R30 课程/章节/续记/关联写入 Markdown，重启后顺序与两端定位 | 通过 |
| `tests/vault.test.mjs` | R31 停服复制整个 vault 后独立副本恢复；SQLite 默认模式回归 | 通过 |
| `tests/vault.browser.cjs` | R27/R28 浏览器：外部编辑后页面、搜索、定位、原图字节 | 通过 |

全量结果：服务端/搜索 37 个用例（35 通过、2 个 R32 用例在 Windows 上按平台跳过）；浏览器 16 个用例全部通过。回归覆盖 R01–R26（含 `private.test.mjs` 的 R24/R25）。

真实 Caddy HTTPS 回归：`SHIJI_CADDY=…caddy 2.11.9`、`SHIJI_OPENSSL=F:\git\Git\usr\bin\openssl.exe`、
`SHIJI_CURL=F:\git\Git\mingw64\bin\curl.exe` 运行 `node tests/private-https.mjs`，15/15 通过
（`C:\Users\Lenovo\AppData\Local\Temp\shiji-private-https-67a26bdb`）。测试配置仍由 `deploy/Caddyfile` 派生。

所有本机样本写入 `mkdtemp` 临时目录，未触碰真实 vault、实际数据目录或客户端草稿。

## 2. 服务器（专用 QA 实例）

服务：`systemctl --user shiji-qa.service`；环境 `~/.config/shiji/qa.env`；
socket `~/.local/share/shiji/qa-run/serve.sock`；vault `~/.local/share/shiji/qa-vault`。
发布目录 `~/.local/share/shiji/releases/6b8ab3a96ab2e7af`。正式 `shiji-tailnet.service`、vault 与 Serve 配置未改动。

- `node --test tests/vault-tailnet.test.mjs`（`SHIJI_RELEASE=…`）：2/2 通过
  - R32 配置缺项、非 HTTPS/末尾斜杠 origin、登录名缺失/含逗号/含空格、相对 vault/data/socket 路径、
    socket 目录缺失或权限 0755、socket 路径过长、`--private` 与 `--tailscale` 冲突、仅 `--recover-stale-socket`
    均拒绝启动。
  - R32 socket 上按 Serve 转发形态实测：缺失/不同/重复登录标识 403；错误 Host 403；缺失/错误 Origin 写入 403；
    正确 Origin 携带伪造 `x-forwarded-host` 仍按固定 origin 处理；客户端伪造身份头不能替代登录名；
    认证后可写入、检索并逐字节读回原图。
- `node tests/vault-server-check.mjs --release … --env ~/.config/shiji/qa.env --service shiji-qa.service`：10/10 通过
  - R32 真实 QA 服务：页面、消息、原图仅所有者可读；缺失/不同/重复登录标识 403；错误 Host 与 Origin 拒绝。
  - R33：Node 只监听 Unix socket（`ss -ltnp` 无该进程 TCP 监听），socket 与目录不对同组/其他用户开放；
    正常停止/启动后同一 socket 与原数据可读；`SIGKILL` 后 systemd 在原路径恢复监听且数据仍可读；
    同一路径启动第二实例失败而第一实例仍可访问。

## 3. 阻塞与限制

- **手机真机**：H01 需要手机经蜂窝网络打开真实入口、发送带图和链接的消息，再由电脑检索定位。
  本轮未操作手机真机，只从本机完成只读检查，故 H01 仍阻塞。
- **正式入口的私人内容**：为保护私人记录，未对正式库调用消息、课程或原图接口，也未写入正式库。
  图片读写与写入边界改在隔离 QA 实例上按相同 Serve 转发格式验证。
- **首次启用 Serve 时的阻塞（已解除）**：当时尚未启用 Serve 与 ts.net HTTPS 证书，入口不可用；
  启用后入口可访问，修复 `e9794a5` 解决了首次 403。此前“账号不支持证书”的结论是当时未启用所致。

## 4. 观察（未判失败）

- 附件链接写在 YAML 属性中；由于 64 位哈希超过 yaml 默认 80 列宽度，文件里的
  `"[[attachments/<hash>.png]]"` 会被折行转义成 `…\` + 换行 + 缩进。按 YAML 解析后仍是完整链接，
  Obsidian 属性可解析，产品读写与图片字节均正常；仅影响直接阅读原始 frontmatter 的观感。
- 首次基线运行时 Windows 动态端口（1024–15000）随机落到 undici 保留端口，出现 2 个 `bad port` 失败；
  重跑即通过。属测试环境端口分配噪声，与产品无关。

## 5. 修复复验（产品 `e9794a5`，测试 `0e3e866`）

- **问题与修复**：Tailscale Serve 1.106.4 经 Unix socket 转发时把 `Host` 设为 `localhost`，原域名放在
  `X-Forwarded-Host`。旧逻辑只比对 `Host`，真实入口首次访问 403。`e9794a5` 仅在 `Host=localhost` 时改用
  单一 `X-Forwarded-Host` 作为站点域名，并要求 `Host` 与 `X-Forwarded-Host` 各恰好一条。
- **隔离 QA 实例**（`shiji-qa.service`，`qa.env`，`qa-vault`，发布目录 `releases/e9794a57199c3b9c`）：
  - `vault-tailnet.test.mjs` 3/3：新增 Serve 转发用例覆盖 localhost + 单一转发域名通过，缺失/错误/重复
    转发域名拒绝，重复 Host 头不能绕过，缺失/不同/重复身份拒绝，写入仍要求固定 Origin，图片读写正常，
    直接使用原域名 Host 的旧行为保持。
  - `vault-server-check.mjs` 11/11：在真实 QA 服务上复跑上述转发格式与身份/来源边界，并保留 R33
    （仅 Unix socket、权限、正常启停、`SIGKILL` 恢复、第二实例失败）。
- **本机经真实 Serve 只读检查**（`node tests/serve-live-check.mjs --origin <入口>`）6/6：
  首页 200、`/api/health` 就绪、静态资源 200；伪造 `tailscale-user-login` 请求仍以所有者身份返回 200
  （Serve 覆盖客户端身份，不能越权），健康接口同样；`http://` 入口不可用。未访问消息、课程或原图。
- **回归**：本机 51 个用例通过（35 服务端/搜索 + 16 浏览器；3 个 Linux 用例在 Windows 跳过）；
  真实 Caddy HTTPS 15/15 通过。`R27–R31`、`R33` 证据保留，未发现新缺陷。
- **仍未验证**：手机真机（H01）、正式入口的原图与写入（隐私与数据保护原因，改在隔离实例验证）。
