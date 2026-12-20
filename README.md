# 拾记 · Personal Cognitive System

[![主线质量检查](https://github.com/steiezy/personal-cognitive-system/actions/workflows/quality.yml/badge.svg?branch=main)](https://github.com/steiezy/personal-cognitive-system/actions/workflows/quality.yml)　[本地运行](#本地运行) · [数据与备份](#数据与备份) · [私有部署](docs/deployment.md) · [开发与测试](#开发与测试)

拾记是一个可以在自己电脑上运行的个人笔记应用。像发消息一样记下想法、链接和照片。过一阵子，哪怕只记得几个词，也能找回当时的原话和前后文。

**一条判断是怎么来的？** 比如，你两次记下读书的感受，后来搜「合上书」，把这两条记录选为依据，写下自己的读书方法。下次改变想法，可以修订结论，也可以回到旧版本，看看当时依据的是哪几句话。

<p align="center">
  <img src="docs/images/capture.png" width="32%" alt="随手聊中，两条读书笔记分别记录了画线和复述的体验">
  <img src="docs/images/search.png" width="32%" alt="搜索合上书，找到两条相关消息，可定位原文或选为依据">
  <img src="docs/images/conclusion.png" width="32%" alt="结论详情中，读书方法下列出两条依据，并提供原文链接和修订入口">
</p>

上图使用示例笔记。默认的 **SQLite** 模式支持记录、搜索、续记和课程。想按图操作，启动时选 **Markdown Vault**，它还支持整理结论和查看历史版本。

## 本地运行

准备 Git、Node.js 22.13 或更高版本和 npm。项目的持续集成使用 Node.js 24。

```sh
git clone https://github.com/steiezy/personal-cognitive-system.git
cd personal-cognitive-system
npm ci
```

**直接试用**　运行 `npm start`。打开终端显示的地址，默认是 <http://127.0.0.1:4783>。服务只监听本机，按 Ctrl+C 停止。

**使用 Markdown Vault**　如果刚才启动过服务，先停止它。选择一个项目目录以外的空文件夹，在项目目录执行对应命令。

```powershell
# Windows PowerShell
$env:JOURNAL_VAULT = Join-Path $HOME 'shiji-vault'
npm start
```

```sh
# macOS 或 Linux
JOURNAL_VAULT="$HOME/shiji-vault" npm start
```

`JOURNAL_VAULT` 必须是绝对路径。切换模式会打开另一套数据，已有记录不会自动迁移。在 PowerShell 中，停止服务后运行 `Remove-Item Env:JOURNAL_VAULT`，再执行 `npm start` 即可回到 SQLite。

## 第一次使用

1. 在「随手聊」发两条消息，例如「合上书，想不起例子」和「合上书试着复述，发现有一段没懂」。
2. 打开「搜索聊天」，输入「合上书」，点「查找」。点「定位到这条消息」可以回到原来的对话。想补充想法时点「接着记」，新消息会保留对原话的引用。
3. 在 Vault 模式下，把两条消息分别「选为依据」，点「整理结论」。写下判断并保存。刷新后从「结论」打开它，点任一依据返回原话。

读一门课时，可以在「课程」里按顺序添加章节。点「从本章接着记」写下的笔记，既能按章复习，也能在对应大类的聊天里找到。

搜索覆盖正文、链接、大类和词表里的部分近义表达。命中相同主题时，拾记会列出新旧记录的共同线索，由你接受或忽略关联。图片按原件保存，暂不检索图片里的文字。

## 数据与备份

| 存储方式 | 数据位置 | 备份范围 |
| --- | --- | --- |
| SQLite | 默认是项目下的 `data/journal.sqlite` 和 `data/images/`，可用 `JOURNAL_DATA` 指定目录 | 整个数据目录，包含数据库和原图 |
| Markdown Vault | `JOURNAL_VAULT` 下的 `records/`、`courses/`、`chapters/`、`conclusions/` 和原图 | 整个 Vault，包含每版结论及其依据 |

先停止服务，暂停外部编辑，再把整个目录复制到私有位置。恢复时让对应的环境变量指向备份的**副本**，启动后核对原话、原图和引用。SQLite 启动时会自动升级旧库。请勿将个人数据、备份或部署凭据提交到 Git。

未发送的草稿只暂存在当前设备。同一标签页刷新可以恢复已保存的文字、大类、图片和引用。草稿自最后编辑或尝试发送起满 30 天，下次打开时会清理。

选图后，请等「正在保存图片，请稍后刷新」消失、缩略图出现再刷新。如果提示无法保存草稿，图片仍可预览，请先发送再刷新。图片未保存时，浏览器可能询问是否离开，请选择留下。某些浏览器不会弹窗，强制离开可能丢失未保存的图片。

需要在其他设备访问时，请看 [Linux 私有部署与恢复](docs/deployment.md)。手机蜂窝网络下的跨设备使用仍待真机验收。

## 开发与测试

在已经运行过 `npm ci` 的项目根目录安装测试依赖。

```sh
npm --prefix tests ci
npm run verify:quick
```

快速检查覆盖 ESLint、浏览器实际加载的资源、数据库迁移、测试入口和[架构依赖规则](docs/architecture.md)。完整回归运行 `npm run verify`，包含 API 和浏览器测试。Windows 默认使用 Edge。在 Linux 上，先进入 `tests/` 运行 `./node_modules/.bin/playwright install --with-deps chromium`，再回到项目根目录运行完整回归。

提交到 `main` 的变更需要通过 [GitHub Actions](.github/workflows/quality.yml) 的 `static-quality`、`api-linux` 和 `browser`。Linux 任务还会检查本机 Windows 回归中跳过的 Unix socket 用例。

- [界面与路由](client/) · [本机入口](local.mjs) · [请求处理](worker.mjs) · [搜索](search.mjs)
- [验收方法与记录](tests/README.md) · [开发工单](docs/tasks/)
