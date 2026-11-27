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

每项功能或修复从 `main` 开一个短期分支。主负责人制定验收条件，默认调度 GPT-6.2 Sol Medium，复杂任务才使用 High。代码就绪后，Orca 从送测提交独立测试，在[验收单](tests/README.md)回填结果。本轮约定的必测项通过后，主负责人审查改动，将代码、测试和回执一起合入 `main`。日常记录与找回、相关旧记录的本机验收分别随 PR #1、#2 合入主分支。

开发从 `client/` 的界面与路由开始。`worker.mjs` 处理请求，`api.mjs` 保存原消息与附件，`search.mjs` 排序检索结果并匹配正文线索，`related.mjs` 读写关联关系。`local.mjs` 用 SQLite 和图片目录运行同一套服务，数据库结构在 `drizzle/`。测试代码、测试依赖和验收记录统一放在 `tests/`。
