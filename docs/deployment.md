# 拾记的私有部署与恢复

[返回项目首页](../README.md)

以下安装命令都从仓库根目录开始。部署前请先[在本机运行](../README.md#本地运行)，确认要使用的数据目录并做好备份。

- 使用专用域名、Caddy 和系统服务时，按第一节操作。示例会替换 Caddy 的主配置，请先备份原有配置。
- 只在自己的 Tailscale 网络内使用时，跳到[家用服务器](#在家用-linux-服务器上通过-tailscale-使用)。

## 在 Linux 服务器上私有部署

准备一台使用 systemd 的 Linux 服务器，安装 Node.js 22.13 或更新版本、npm、OpenSSL，以及带 `caddy.service` 的 Caddy 2.8 或更新版本。确保系统服务的 `PATH` 能找到 `node`。将专用域名的 DNS 指向服务器，开放 TCP 80 和 443 供 Caddy 申请证书及提供 HTTPS。此示例使用服务器上的 Caddy 专门运行拾记。Node 只监听 `127.0.0.1:4783`。

1. 将代码放在 `/opt/shiji`，让 `shiji` 服务账号能读取代码和构建产物。在项目目录运行 `npm ci --include=dev` 和 `npm run build`。用以下命令创建专用账号并安装配置。

   ```sh
   sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin shiji
   sudo install -d -m 0700 /etc/shiji
   sudo install -d /etc/systemd/system/caddy.service.d
   sudo install -m 0644 deploy/shiji.service /etc/systemd/system/shiji.service
   sudo install -m 0644 deploy/caddy-shiji.conf /etc/systemd/system/caddy.service.d/shiji.conf
   sudo install -m 0644 deploy/Caddyfile /etc/caddy/Caddyfile
   ```

2. 把下面的示例 origin 换成自己的 `https://域名`，省略末尾斜杠。运行命令并按提示输入自己设置的 `owner` 登录密码。命令把 Caddy 的 bcrypt 密码哈希和随机代理凭据直接写入只有 root 能读取的配置文件。保管好该文件和密码。

   ```sh
   sudo sh -c '
     set -euC
     umask 077
     hash=$(caddy hash-password --algorithm bcrypt)
     token=$(openssl rand -hex 32)
     printf "JOURNAL_ORIGIN=%s\nSHIJI_PASSWORD_HASH=%s\nJOURNAL_PROXY_TOKEN=%s\n" "$1" "$hash" "$token" > /etc/shiji/private.env
   ' sh https://journal.example.com
   ```

3. 如果要迁移本机记录，先停止本机服务，把整个 `data/` 目录通过安全渠道复制到服务器。首次启动前，把目录中的全部内容复制到 `/var/lib/shiji/`，将目录和文件的所有者设为 `shiji:shiji`，并把目录权限设为 `0700`。新库由服务首次启动时创建。

4. 启动服务并在浏览器打开配置的 HTTPS 地址。用 `owner` 和步骤 2 设置的密码登录。Caddy 在转发页面、接口和原图请求前统一验证密码。Node 校验代理凭据与域名，并要求写入的 `Origin` 与配置完全一致。已有本机数据仍属于同一固定用户。

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable shiji caddy
   sudo systemctl start shiji
   sudo systemctl restart caddy
   sudo systemctl status shiji caddy
   ```

   停服时先 `sudo systemctl stop caddy`，再 `sudo systemctl stop shiji`。修改配置后重启对应服务。修改 `/etc/shiji/private.env` 后重启两项服务。用 `sudo journalctl -u shiji -u caddy` 查看启动日志。

### 停服备份与恢复

1. 停止 Caddy 和拾记，确认拾记停止后，把整个 `/var/lib/shiji/` 复制到一个新的私有备份目录。保留 `journal.sqlite`、`images/` 和目录里的其他文件。备份完成后先启动 `shiji`，再启动 `caddy`。
2. 恢复时再次停服，把当前 `/var/lib/shiji/` 移到另一个保留目录。将备份复制成新的 `/var/lib/shiji/`，设置所有者为 `shiji:shiji` 和目录权限 `0700`。启动两项服务后，登录核对消息 ID、原话、原图和课程章节。备份原件保留在原位置。

## 在家用 Linux 服务器上通过 Tailscale 使用

服务器、手机和电脑都需加入同一 tailnet。服务器须启用 MagicDNS 和 HTTPS 证书，手机和电脑用同一位所有者的 Tailscale 账号连接，设备须有该用户身份。手机连上 Tailscale 后，在 Safari 或 Chrome 打开 Serve 提供的 `https://设备名.tailnet名.ts.net`。关闭 Wi-Fi 后也可以经蜂窝网络访问。Tailscale Serve 只向 tailnet 提供入口，保留现有 tailnet 访问规则。这里使用 Serve，部署时请保持 Funnel 关闭。使用包含 Unix 后端安全修复的 Tailscale 1.104.4 或更新版本。参阅 [Tailscale Serve 文档](https://tailscale.com/docs/features/tailscale-serve)与 [TS-2026-016](https://tailscale.com/security-bulletins#ts-2026-016)。

1. 以日常运行拾记的服务器用户准备构建目录及 Node.js 22.13 或更新版本。下例的 `current` 可以是指向已构建版本的链接。把 Node.js 安装在 `~/.local/share/shiji/runtime`，保证 `runtime/bin/node` 可执行。用户服务使用 Linux 的 `/usr/bin/flock` 保证只有一个实例负责恢复 socket。在 `~/.local/share/shiji/current` 构建应用并安装用户服务。

   ```sh
   cd "$HOME/.local/share/shiji/current"
   export PATH="$HOME/.local/share/shiji/runtime/bin:$PATH"
   npm ci --include=dev
   npm run build
   install -d -m 0700 "$HOME/.config/shiji" "$HOME/.config/systemd/user" \
     "$HOME/.local/share/shiji/run" "$HOME/.local/share/shiji/vault"
   install -m 0644 deploy/shiji-tailnet.service "$HOME/.config/systemd/user/"
   ```

2. 创建 `~/.config/shiji/tailnet.env`，设为 `0600`。将以下域名、账号和路径替换为实际值。域名取自 Serve 的 HTTPS 地址，省略末尾斜杠。账号须与 Tailscale 显示的登录名逐字一致。环境文件使用完整绝对路径。

   ```ini
   JOURNAL_ORIGIN=https://device.example-tailnet.ts.net
   JOURNAL_TAILSCALE_LOGIN=owner@example.com
   JOURNAL_SOCKET=/home/owner/.local/share/shiji/run/serve.sock
   JOURNAL_VAULT=/home/owner/.local/share/shiji/vault
   ```

   `JOURNAL_SOCKET` 的父目录必须由服务用户拥有、权限为 `0700`，并使用实际路径。`JOURNAL_VAULT` 放在版本目录之外。需要继续用 SQLite 时，省去 `JOURNAL_VAULT`，改设绝对路径 `JOURNAL_DATA`。

3. 启动用户服务。管理员运行最后一条命令，为此用户开启 linger，并将 Tailscale HTTPS 入口转发到拾记的 Unix socket。linger 让服务在服务器启动后、用户登录前运行。检查返回的 HTTPS 地址与 `JOURNAL_ORIGIN` 一致。

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now shiji-tailnet.service
   sudo sh -c 'loginctl enable-linger "$1" && tailscale serve --bg "unix:$2"' sh \
     "$(id -un)" "$HOME/.local/share/shiji/run/serve.sock"
   tailscale serve status
   ```

   拾记只监听该 socket。页面、接口和图片都要求 Serve 传来的所有者登录名匹配，写入还要求浏览器的 `Origin` 与 HTTPS 配置一致。用 `systemctl --user status shiji-tailnet.service` 和 `journalctl --user -u shiji-tailnet.service` 查看运行状态。更新配置后运行 `systemctl --user restart shiji-tailnet.service`。

### Markdown 文件与备份

启用 `JOURNAL_VAULT` 后，记录、课程、章节和结论存为 UTF-8 Markdown，分别位于 `records/`、`courses/`、`chapters/` 和 `conclusions/`，原图也保存在 vault 里。公开文章归档与书签使用同目录下的 `archives/`（`state.sqlite`、`snapshots/` 和临时 `staging/`，目录 0700、文件 0600）和暂存提交标记的 `archive-outbox/`，也随 vault 一起备份。书签只在 `state.sqlite` 中保存链接与标题、描述等元数据，不创建快照文件；文章副本和配图按不可变版本保存在 `snapshots/<id>/`，重试生成的新版本不会覆盖旧副本，历史版本仍可凭原链接读取。可以用编辑器打开已生成的记录，保留文件名与文件开头的元数据，修改正文并保存。下次网页加载记录或执行搜索时读取更新后的内容；修改原记录后，旧版本的文章副本不再展示。结论的每一版单独保存，旧版文件不再改写。

备份前运行 `systemctl --user stop shiji-tailnet.service`，暂停编辑，复制整个 vault 到私有备份目录，然后重新启动服务。恢复时用备份的独立副本作为新的 `JOURNAL_VAULT`，保留原 vault 和备份原件。启动后核对消息 ID、正文、原图、续记、课程章节、已接受的关联和已保存的文章副本。SQLite 部署按[数据与备份](../README.md#数据与备份)中的步骤复制整个 `JOURNAL_DATA`。

### 平台视频下载工具与可选出口

平台视频归档可选用以下环境变量；默认不启用，不影响现网。家服隔离工具位于用户目录（如 `~/.local/share/shiji/tools/yt-dlp/<version>/yt-dlp`、`~/.local/share/shiji/tools/ffmpeg/<release>/bin/ffmpeg` 与 `ffprobe`）；JS 运行时复用 `~/.local/share/shiji/runtime/bin/node`（Node 22 及以上）。

抖音解析需要包含 [yt-dlp PR #17826](https://github.com/yt-dlp/yt-dlp/pull/17826) 的构建；2026.12.12 官方版对抖音作品页返回 403。仓库保存该版本使用的补丁 [deploy/yt-dlp-pr17826.patch](../deploy/yt-dlp-pr17826.patch)（只改 `yt_dlp/extractor/tiktok.py`，基于 2026.12.12），构建时同时带上 `yt-dlp-ejs 0.9.0` 以保留 YouTube EJS 支持。家服隔离工具位于 `~/.local/share/shiji/tools/yt-dlp/2026.12.12-pr17826/yt-dlp`，由 `JOURNAL_YTDLP` 指向其绝对路径；上游正式版包含等价修复后可换用新版，只更新 `JOURNAL_YTDLP`。

- `JOURNAL_YTDLP`、`JOURNAL_FFMPEG`、`JOURNAL_JS_RUNTIME`：指定真实工具与 JS 运行时绝对路径或运行时名。
- `JOURNAL_VIDEO_MIHOMO=1`：仅平台视频下载适配器的受限代理启用固定回环 mihomo 出口：DNS `127.0.0.1:1053`、上游 HTTP CONNECT `127.0.0.1:7890`。所有解析地址先按公网策略校验，向上游只发送通过校验的 IP 和端口，保留 Host/SNI，HTTP/HTTPS 均不直连；不访问 9090，不改系统网络；开启失败不降级，开关关闭时保持原行为。
- `JOURNAL_YOUTUBE_COOKIES` 和 `JOURNAL_DOUYIN_COOKIES` 分别指向用户提供的独立 Netscape 格式文件绝对路径。两项均可选，未设置的平台匿名访问。前者仅接受 `youtube.com` 及其子域，后者仅接受 `douyin.com` 及其子域。仅导出当前站点，不使用全浏览器导出，不把文件放进仓库、资料库或日志。
- 单个文件最多 64 KiB，须为普通文件，不能是符号链接。家服上文件须归服务用户所有，权限设为 0600。每次任务只读对应平台的文件并复制到私有临时目录，任务结束后清理。混域、文件无效或权限过宽时停止该任务。会话过期后由用户重新导出，替换同一路径的文件后单条重试。不要发送 Cookie 内容或原始工具日志。

默认视频限制：最终文件 2 GiB（含边界），时长 2 小时，视频任务总时限 60 分钟，解码校验 20 分钟；平台下载分轨合计 2 GiB、合并临时峰值 4 GiB，元数据 stdout 上限 128 MiB；归档目录配额 32 GiB 并保留可用空间 2 GiB。消息图片单张 20 MiB、总计 80 MiB；正文配图单张 20 MiB、总计 80 MiB、最多 12 张。升级或回退前先停止服务，避免旧版本以更低上限读取新归档。

## Sites 托管配置

托管配置使用 Sites 的账号身份、D1 数据库和 R2 图片存储。更新托管数据库时，按编号依次应用 [drizzle/](../drizzle/) 中尚未安装的迁移。跨设备读取需在私有站点上另行验收。
