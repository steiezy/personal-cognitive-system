# 拾记

在「随手聊」写下想法、粘贴链接、附上照片，一起发送。以后在「搜索聊天」里输入还记得的几个词，点「定位到这条消息」，就能看见原话、配图和前后文。

## 在这台电脑上使用

安装 Node.js 22.13 或更新版本。在项目目录运行以下命令。

```sh
npm ci
npm start
```

打开终端显示的网址，默认是 `http://127.0.0.1:4783`。第一次打开时记录为空。关闭服务后再用同一个数据目录启动，之前发送的内容仍在。

发送前，在同一浏览器标签页刷新可以恢复文字、所选大类、照片和引用。草稿只在当前设备上暂存。草稿最后一次编辑或尝试发送满 30 天后，下次打开应用时会清理过期草稿。如果浏览器提示无法保存草稿，请在刷新前发送。

在对话里点一条消息的「接着记」，输入区会显示原文摘要，并保留已经输入的文字和照片。可以取消引用，也可以选另一条消息替换它。发送后，新想法会单独保存。点续记里的「查看引用的原文」可以回到当时的对话并查看前后文。

打开「课程」，创建课程并按学习顺序添加章节。点「从本章接着记」写笔记。每章独立保存草稿，发送后的笔记也会出现在所选大类的聊天里。返回课程复习时，章节按添加顺序展示，每章笔记从早到晚排列。点「定位到这条消息」可查看原话和前后文。

发送后，如果新旧正文命中词表中的同一主题，新消息下方会显示一条「相关旧记录建议」。建议会列出两边命中的词，可以分别定位新旧原文。接受后，两条消息下方都能打开对方的原文。忽略后，同一对记录的建议会消失。两项决定都会保留，原文、附件和所在大类照常可查。

## 数据与备份

本机版将消息存在 `data/journal.sqlite`，图片原件存在 `data/images/`。按 Ctrl+C 停止服务后，复制整个 `data/` 目录即可备份。要单独查看备份，可以把环境变量 `JOURNAL_DATA` 指向备份的副本，再启动服务。

课程、章节、续记引用、关联建议和决定与消息存在同一数据库。本机启动时会自动升级旧库。托管配置使用 Sites 的账号身份、D1 数据库和 R2 图片存储。更新托管数据库时，按编号依次应用 `drizzle/` 中尚未安装的迁移。跨设备读取需在私有站点上另行验收。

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

启用 `JOURNAL_VAULT` 后，记录、课程和章节存为 UTF-8 Markdown，分别位于 `records/`、`courses/` 和 `chapters/`，原图也保存在 vault 里。可以用编辑器打开已生成的记录，保留文件名与文件开头的元数据，修改正文并保存。下次网页加载记录或执行搜索时读取更新后的内容。

备份前运行 `systemctl --user stop shiji-tailnet.service`，暂停编辑，复制整个 vault 到私有备份目录，然后重新启动服务。恢复时用备份的独立副本作为新的 `JOURNAL_VAULT`，保留原 vault 和备份原件。启动后核对消息 ID、正文、原图、续记、课程章节和已接受的关联。SQLite 部署按上节的停服备份方式复制整个 `JOURNAL_DATA`。

## 搜索范围

目前可以搜索消息原文、链接、大类和部分近义表达。例如「小成本试一下」能找回包含「寻找输小赢大的牌局」的消息。检索使用分词和词表。旧记录建议使用同一词表，只比较同账号消息的正文，跳过链接地址。图片按原件保存，图片文字识别、视频内容解析和 AI 关联建议属于后续开发。

## 开发方向与交接

| 阶段 | 用户需求与交付条件 | 开发进度 |
| --- | --- | --- |
| 日常记录与找回 | 一次发送保留原话、链接、图片和大类。在当前标签页刷新可继续草稿。按大类或用近义表达搜索，可以定位原消息并阅读前后文。 | 本机验收通过，跨设备 H01 待验证 |
| 相关旧记录 | 写下新想法时，能看到一条有理由的关联建议，打开两端原文，选择接受或忽略。接受后关系可再次找到，原话始终保留。 | 本机验收通过 |
| 从原话接着记 | 在原消息上选择「接着记」，发送带一条引用的新消息。日后可从续记回到原文和前后文。 | 本机验收通过 |
| 按课程章节记录与复习 | 在课程章节里继续记录，按学习顺序复习，定位原消息和前后文。 | PR #4 本机验收通过 |
| 基于原话的对话与学习 | 从记录继续提问。回答引用原消息，证据不足时明确指出缺什么。 | 待开发 |
| 历史材料与知识网络 | 导入历史笔记时保留原分类和来源，能审核重复、补充及冲突建议，沿已确认的关系回看观点变化。 | 待开发 |

Codex 负责方案、验收条件和合并审查。每次开始开发前，在本节的「当前任务」写明目标、范围、起点提交、实现约束和可观察的通过条件。每轮覆盖同一处，已完成任务的过程保存在 Git 和 PR 中。

Claude Code 在项目目录的短期开发分支上完成当前任务。通常从 `main` 开分支，依赖尚在评审的改动时，按任务注明的提交起步。实现完成后提交产品代码，把分支名、提交 SHA 和待验收项回填到当前任务。Codex 据此将任务交给 Orca 的「测试负责人」。测试负责人在独立 QA 分支上编写和运行测试，在[验收单](tests/README.md)记录证据并提 PR。Codex 审查，若需修复则交回 Claude Code，复验通过后合并。

**当前任务**　接手服务器 Vault 版本。请先读第六阶段验收回执，再沿“网页发送带图记录、保存为 Markdown 和附件、搜索找回”梳理实现，并向用户指出对应文件。交接起点为 PR #6 的 `5be8604`，其中产品修复为 `e9794a5`。手机已经读到健康检查结果，H01 的手机发送和电脑找回仍待真机确认。下一项功能由 Codex 在本段写明后开始实现。

开发从 `client/` 的界面与路由开始。`worker.mjs` 处理请求，`api.mjs` 保存原消息与附件，`search.mjs` 排序检索结果并匹配正文线索，`related.mjs` 读写关联关系。`local.mjs` 在本机运行同一套服务，SQLite 结构在 `drizzle/`。测试代码、测试依赖和验收记录统一放在 `tests/`。
