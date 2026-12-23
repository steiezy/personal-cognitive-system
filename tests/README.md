# 拾记 · Orca 验收单

本轮验收「随手记录，日后找回」。从一条含原话、链接和照片的消息开始，检查它保存在哪里，换个说法能否找回，点开后是不是当时那条。开发范围和后续迭代见[项目说明](../README.md)。

## 003 Q03 · 本地与 GitHub 检查

在项目根目录运行 `npm ci`、`npm --prefix tests ci`。Windows 默认使用已安装的 Edge。Linux 进入 tests/ 运行 `./node_modules/.bin/playwright install --with-deps chromium`，再回到项目根目录运行 `npm run verify`。完整入口依次运行下表三个命令，遇错停止。仅做日常快速检查时使用第一条。

| GitHub 检查 | 本地命令 | 核对内容 |
| --- | --- | --- |
| static-quality | `npm run verify:quick` | 代码环境、资源、迁移、测试入口与依赖方向 |
| api-linux | `npm test` | API、存储、质量和架构用例。Linux 要求三项 R32 均有通过记录且无跳过 |
| browser | `npm run test:browser` | 锁文件对应的 Playwright 与 Chromium |

面向 main 的 PR 及推送到 main 使用相同工作流。三个任务使用独立运行器与只读权限，不部署。合入前按当前 PR 最新提交逐项核对检查和独立 QA 回执，缺失、取消、过期、失败都不能当作通过。若仓库没有强制保护，由合并负责人完成核对。

自动 API 套件始终使用当前检出目录，只有单独执行 vault-tailnet.test.mjs 时才读取 SHIJI_RELEASE。测试服务只使用用例指定的临时存储和端口。不要用真实个人库进行故障验证。真实 HTTPS、Tailscale Serve、systemd、test:live 和手机 H01 另行记录，不加入自动入口。

## 通过 Git 交接

先看实际差异。发现夹带新增 ARCH 架构约束时，按[规则变更流程](../docs/architecture.md#规则变更)拆出独立草稿，核对正反例与完整 SHA。第 4 步的常规合并流程不适用于新增 ARCH 规则 PR，QA 不能代替所有者批准。

1. **开发。** Codex 在[开发工单](../docs/tasks/)中写明必测编号和通过条件，Claude Code 实现后直接将工单、分支、完整产品提交 SHA、验收编号与已知限制发给 Orca「测试负责人」。
2. **送测。** Orca 在独立工作区从该 SHA 建 `qa/<主题>`，负责设计、编写和执行自动化及手工测试。先提交新增或修改的用例，再记录运行时的 HEAD。回执写明产品 SHA、测试 SHA 和逐项证据，单独提交到 QA 分支。缺环境的用例标记「阻塞」，其余用例继续执行。
3. **修复与复测。** 若测试失败，Orca 将复现步骤、预期与实际结果、QA 分支和回执 SHA 直接回复 Claude Code。Claude Code 从回执提交继续修复，将新的产品 SHA 发回同一 QA 聊天。Orca 复测并追加回执。
4. **合入。** Orca 将包含产品、测试和回执的 QA 分支推送到 GitHub，向 `main` 提 PR。主负责人核对必测项、回执和对应提交后合并。若处理冲突改变了送测内容，由 Orca 对更新后的版本复测。

首次接手现有功能时，直接用当前 `main` 的提交送测，从第 2 步开始。后续功能从第 1 步开始。

## 在独立工作区运行

在 Orca 的工作区根目录运行以下命令。第一条命令输出**测试 SHA**，派单中指定的版本是**产品 SHA**。Node.js 最低版本为 22.13。

```sh
git rev-parse HEAD
node --version
npm ci
npm --prefix tests ci
npm --prefix tests test
```

Windows 默认使用已安装的 Microsoft Edge。其他平台可先在 `tests/` 下执行 `npx playwright install chromium`，也可以通过环境变量 `PLAYWRIGHT_EXECUTABLE_PATH` 指定已有 Chromium。服务端与搜索可单独运行 `npm --prefix tests run test:api`，浏览器可单独运行 `npm --prefix tests run test:browser`。全量命令遇到失败会停止，回执中应标出尚未执行的用例。

自动化会构建工作区的应用，启动临时端口并创建临时数据库和图片目录。手动验收另设 `JOURNAL_DATA` 指向空的临时目录，再运行 `npm start`。所有样本使用测试文字和测试图片。

启用 `JOURNAL_VAULT` 的用例使用独立的临时 vault。Tailscale 服务端用例只在 Linux 上执行：把 `vault-tailnet.test.mjs` 与 `vault-server-check.mjs` 放到服务器临时目录，设置 `SHIJI_RELEASE` 指向已构建的发布目录后运行 `node --test tests/vault-tailnet.test.mjs`；真实 QA 用户服务用 `node tests/vault-server-check.mjs --release <发布目录> --env ~/.config/shiji/qa.env --service shiji-qa.service`。后者会启停该 QA 服务并模拟异常终止，不要对正式服务运行。

## 本轮需求与通过条件

「自动」后的文件在本目录内。「补测」由 Orca 通过浏览器、服务或补充测试完成。一行同时包含两种方式时，两部分都满足才记为通过。

| 编号 | 操作 | 通过条件 | 核验方式 | Orca 状态 |
| --- | --- | --- | --- | --- |
| R01 自然输入 | 第一次打开「随手聊」，分别只发文字、只发链接、只发一张图，再发送含换行、链接和两张图的消息 | 无需指定分类也能发送。组合输入只生成一条消息，原话、空格、换行、可点击链接、图片顺序均保留 | 自动 `browser.cjs`、`local.test.mjs`；补测纯链接、纯图和默认大类 | 通过 |
| R02 持久化 | 保存图文，停止服务，用相同数据目录重启 | 消息 ID、大类、正文、照片名均相同。通过图片 URL 读回的内容与上传原件逐字节一致 | 自动 `local.test.mjs` | 通过 |
| R03 重试与旧记录 | 模拟图片写入中断，重启后用原 ID 重发。再用同一 ID 提交不同正文，另重试一条使用旧换行格式的记录 | 未完成的记录不可见。成功重试后只有一条完整消息。变更正文返回 409。旧记录能按等价换行重试，原记录保持原样 | 自动 `local.test.mjs` | 通过 |
| R04 检索 | 保存「小的invest…寻找输小赢大的牌局」和几条无关记录，搜「即使经常失败，也值得小成本试一下的事」。另试英文别名、大小写、相反立场及无关词 | 示例牌局原文排首位，相关大类和别名可命中。同一主题下准确措辞优先，无关查询结果为空 | 自动 `search.test.mjs`、`browser.cjs` | 通过 |
| R05 回到上下文 | 在一个大类连续发三条，搜索中间那条并点「定位到这条消息」，刷新，再从大类时间线定位同一条 | 聊天中标出同一 ID，前后两条可见。时间线最近在前。定位链接刷新后仍指向原消息，手机宽度下无需横向滚动 | 自动 `browser.cjs` | 通过 |
| R06 草稿恢复 | 在当前标签页选大类、写两行文字、附两张图片后刷新，再从该页打开另一个标签页 | 当前页恢复原文、大类和两张可解码图片，新页输入框为空。发送后核对两张原图，刷新后该草稿已清除 | 自动 `browser.cjs` | 通过 |
| R07 发送结果未知 | 分别在消息到达服务前断开请求、服务保存后丢弃响应，每次刷新 | 前一种情况能恢复并重试草稿。后一种情况已保存的消息只有一条，草稿清除 | 自动 `browser.cjs` | 通过 |
| R08 账号与草稿 | 用与当前账号不符的草稿标识提交，再用有效标识及旧客户端格式提交 | 标识不符返回 409，消息数量不变，该 ID 仍可使用。有效标识和兼容请求均可发送 | 自动 `local.test.mjs` | 通过 |
| R09 输入边界 | 在空编辑框尝试发送，选择 7 张图片、超过 8 MiB 的单张图片、超过 20 MiB 的组合及不支持的图片格式。最后换成有效 PNG、JPEG、GIF、WebP | 空消息无法发送。超限或格式错误有明确反馈，原输入可继续编辑；有效图片能够发送并查看 | Orca 补测 | 通过 |
| R10 草稿存储不可用或过期 | 在隔离的浏览器环境里禁用草稿存储，再输入并发送。另准备同账号过期草稿和新草稿，推进测试时钟后重新打开 | 存储不可用时提示刷新风险，仍可发送。最后一次写入满 30 天的草稿清理，新草稿和已发送记录保留 | Orca 补测 | 通过 |
| R11 本机备份 | 在临时库保存带图消息，停服，复制整份数据目录，用副本单独启动 | 从副本搜索可定位同一消息，恢复后的图片与原件一致 | Orca 补测 | 通过 |
| H01 跨设备读取 | 在手机关闭 Wi-Fi、开启蜂窝数据并接入 tailnet 后，用同一所有者账号打开私有 HTTPS 测试站点。发一条带图和链接的消息，再在电脑上搜索并定位 | 两端消息 ID 一致，电脑能读到同一条原文、链接、原图和上下文 | 隔离的 Tailscale Serve 环境与真机 | 阻塞（真实入口已可用；未操作手机真机，电脑已只读验证首页与身份） |

## 第二轮 · 相关旧记录

R12–R15 与 R01–R11 回归均通过本机验收，相关改动已随 PR #2 合入主分支。H01 继续单独跟踪。

| 编号 | 操作与通过条件 | Orca 状态 |
| --- | --- | --- |
| R12 发现旧记录 | 先记一条关于「输小赢大」的牌局，再在另一大类写「收益不对称」。发送成功后最多出现一条建议，理由指出两条原文实际共有的线索。只有无关旧记录或仅大类相同时，消息照常保存，不显示建议。 | 通过 |
| R13 回看原文 | 从建议分别打开新旧两端，核对消息 ID、原话、已有附件与各自上下文。在手机宽度下也能操作。 | 通过 |
| R14 接受或忽略 | 接受后从两端均能再次找到关系，刷新和服务重启后仍可查看。重复提交同一决定只产生一条关系。换一组记录选择忽略，刷新后这对记录不再被推荐。两种操作都保留原消息。 | 通过 |
| R15 旧库与账号隔离 | 从上一版临时数据库升级，旧消息和图片可读，旧消息可成为候选。不同账号的记录不会出现在候选或已接受的关系中，也无法通过提供另一账号的消息 ID 建立或修改关系。 | 通过 |

## 第三阶段 · 从原话接着记

本轮必测 R16–R18，并回归 R01–R15。H01 继续单独跟踪。

| 编号 | 验收操作与通过条件 | 状态 |
| --- | --- | --- |
| R16 接着记与回看 | 在手机宽度下先写草稿并加图，再从消息上选择「接着记」。输入区显示可辨认的引用，原有文字和图片保留。取消引用后可再次选择。发送后得到一条独立的新消息，从续记可以回到同账号原文并查看前后文。 | 通过 |
| R17 草稿恢复与重试 | 引用随当前草稿在刷新后恢复，切换到另一个草稿时互不串用。模拟服务已保存但客户端未收到结果，重试后只有一条续记且引用正确。取消引用、普通发送和旧客户端继续可用。 | 通过 |
| R18 校验与旧库升级 | 只有同账号且已完整保存的消息可以引用。跨账号、缺失、未完成和自引用均被拒绝，且不会留下半成品。升级旧库后，旧消息仍可读并可作为原文。重启后续记仍能定位原文。 | 通过 |

## 第四阶段 · 按课程章节记录与复习

本轮必测 R19–R22，并回归 R01–R18。H01 仍需私有站点与真机。

| 编号 | 验收操作与通过条件 | 状态 |
| --- | --- | --- |
| R19 创建课程与记录 | 在手机宽度下创建课程，按学习顺序添加两个有标题的章节，从指定章节发送笔记。笔记是可在聊天中查看的正常消息，课程独立于大类，旧消息无需重分类。 | 通过 |
| R20 按章节复习 | 先往第二章写，再往第一章写并在同章写多条。复习页按章节创建顺序展示，同章消息从早到晚。点开可定位同一消息及前后文，也能从该章继续记录。 | 通过 |
| R21 草稿与重试 | 在两个章节和普通聊天分别留下草稿，刷新后核对各自的内容和章节归属。模拟服务保存后丢弃响应，再重试，核对只有一条完整消息，正文、图片、引用和章节均正确。 | 通过 |
| R22 隔离、升级与重启 | 用两个账号创建课程和记录，确认课程、章节及关联消息隔离。无效或跨账号章节提交被拒绝。旧库升级后原消息可读，普通输入及旧客户端照常发送，重启后仍可复习。 | 通过 |

## 第五阶段 · 单用户私有自托管

| 编号 | 通过条件 | 状态 |
| --- | --- | --- |
| R23 私有入口 | 通过 Caddy 的 HTTPS 入口访问。未认证时页面、消息接口和已知原图地址都受保护。认证后能录入、查询和打开原图。 | 通过 |
| R24 来源与信任边界 | 自托管模式显式配置固定的外部 HTTPS origin。匹配的域名与来源可正常使用，错误的域名、跨站写入和缺失来源的写入被拒绝。客户端转发头不能改变信任边界。配置无效或认证配置缺失时服务不公开。 | 通过 |
| R25 持久目录与恢复 | 用测试数据模拟本机旧库。固定单用户能读取原有消息和图片。使用同一数据目录重启，停服备份，再从独立副本恢复，核对消息 ID、原话、原图字节以及课程与章节归属。 | 通过 |
| R26 启动与回归 | 按 README 复现自托管启动路径和服务启停，用两个独立客户端经 HTTPS 写入与查找。逐项记录环境缺项，单组件模拟只作为局部证据。回归 R01–R22。H01 仍需私有站点和手机真机。 | 通过 |

## 第六阶段 · Markdown Vault 与 Tailscale 手机入口

本轮必测 R27–R33，并回归 R01–R26。服务端验收在独立工作区和隔离部署中进行，分别使用独立的临时 vault、环境文件和运行目录，样本为测试文字、链接和图片。确认启动配置不会访问真实 vault、实际数据目录或已有客户端草稿。H01 需要手机真机经蜂窝网络访问测试部署，分别记录服务器端和真机证据。

| 编号 | 通过条件 | 状态 |
| --- | --- | --- |
| R27 Markdown 原件 | 从网页发送带多行正文、链接、图片和大类的消息。在 vault 中能打开对应的 UTF-8 Markdown，正文和链接可读，文件名及元数据保留稳定 ID。用编辑器改正文并保存，重新打开网页和搜索皆能读到修改，定位的仍是同一个 ID。 | 通过 |
| R28 原图、搜索与重启 | 发送多张图片与相邻测试消息。验证 Markdown 中的引用可找到 vault 内的附件，图片顺序和字节一致。重启后以编辑后的原话或链接检索，打开相同 ID 的原消息、原图和上下文。 | 通过 |
| R29 重试与并发 | 模拟写入中断、已保存但客户端丢失响应及同 ID 并发请求。等价请求能重试，冲突请求返回 409。可见状态始终只有完整记录和附件，不丢失其他并发发送的记录。 | 通过 |
| R30 课程、续记和关联 | 建课程并依次添加章节，写入带原消息引用的章节笔记，并接受一组相关建议。检查 vault 内的 Markdown 引用。重启后课程与笔记顺序一致，章节笔记和关联两端仍能定位到原消息及上下文，原始链接可点击。 | 通过 |
| R31 备份与恢复 | 停服后复制整个测试 vault，用备份独立副本启动，核对 Markdown 正文、原图字节、消息 ID、续记、章节和关联。另在 SQLite 模式读取旧测试库并核对原图，验证默认本机与原 Caddy 模式仍可用。 | 通过 |
| R32 Tailscale 信任边界 | 用真实 Serve 验证所有者可以访问页面、接口和原图。验证缺失、不同或重复的登录标识均被拒绝，客户端提供的身份不能覆盖 Serve 验证的身份。错误 Host 或缺失、错误 Origin 的写入被拒绝。配置缺项、非绝对数据路径、非私有 socket 目录或启动模式冲突时拒绝启动。 | 通过（真实入口只读验证页面/health/静态资源与身份；Serve 转发格式、图片与写入在隔离实例验证） |
| R33 服务生命周期 | 使用隔离的用户服务与 Serve，验证 Node 只绑定 Unix socket，其他本机普通用户无法连接。先检查正常启停，再模拟异常终止，确认 systemd 在相同路径恢复监听，服务重启后数据仍可读。同一路径启动第二实例失败时，第一实例仍可访问。 | 通过 |

## 第七阶段 · 从多条原始记录整理一条结论

本轮必测 R34–R37，并回归 R01–R33。服务端与浏览器用例均使用独立临时 vault；SQLite 检查只验证入口隐藏、原有记录可读和结论接口返回 404。

| 编号 | 通过条件 | 状态 |
| --- | --- | --- |
| R34 创建与找回 | 从聊天选两条，再从搜索补选一条，手写一条结论。刷新后能再次打开结论，并分别回到三条原话。带图的来源能打开原图。SQLite 模式隐藏入口，原有记录可读。 | 通过 |
| R35 反向查看 | 从任一来源能打开引用它的结论。一条来源被两条结论引用时，两条都可见；无关记录不显示它们。 | 通过 |
| R36 修订与追溯 | 加入第四条反例，修正判断并移除一条旧依据。当前版本及来源页反映新选择；仍可打开旧版，读到原判断及其当时的三条依据。 | 通过 |
| R37 持久性与重试 | 在隔离 Vault 重启后可读当前版与历史版。模拟响应丢失，重试只保存一次。两端基于同一版本分别修订，仅一方成功，另一方看到冲突且保留输入。再次重放早先已成功的请求，版本数和当前判断均不变。 | 通过 |

开发侧另加输入上限（正文 100,000 字符、每条结论最多 100 条依据、来源 ID 不得重复），Orca 记为观察项；选择托盘以「清空」取消当前选择。R32/R33 的服务器专用用例本轮未在 Windows 上重跑，见回执。

### 审查修复复验

审查退回后产品 `91c1f3c5` 修复了编辑器状态、首版标识与列表失败提示。R38–R41 及其全量回归通过；首版 `revisionId` 现必须等于 `conclusionId`，历史不一致文件仍可读、可重放，只拒绝新写入。

| 编号 | 通过条件 | 状态 |
| --- | --- | --- |
| R38 首版标识与迟到响应 | 新结论首版两个 ID 不同返回 400 且不落盘；相同的首版 201。保存 A 后切到 B，A 的迟到 201 只刷新列表，不清空或阻断 B。旧的不一致文件仍可读、可重放、可继续修订。 | 通过 |
| R39 保存中编辑 | 保存未返回时改正文并移除依据，成功后保留输入、提示再次保存；再保存得到版本 2，依据为修改后的集合。 | 通过 |
| R40 首版失败重试 | 首版提交失败后修改再保存，只有一个版本且 `revisionId === conclusionId`。 | 通过 |
| R41 列表失败与重试 | 列表加载失败显示错误与重试，而不是空列表；已有数据时显示更新失败横幅；恢复后结论与反向入口可见。 | 通过 |

## 第八阶段 · 003 工程质量 Q01（R42–R44，随包 R58–R60）

本轮按 Q06 高风险流程独立验收，产品 `7e976d36170e862faa4104abdf06a5a2a08b05ff`，测试 `b20d4e6e916bdfc24a2993f21c7e226ab0ab18cc`，Q06 风险校准、正反例与缺陷见 [evidence-003-q01.md](evidence-003-q01.md)。结论 **FAIL**，修复后需换 SHA 复测。

| 编号 | 操作与通过条件 | Orca 状态 |
| --- | --- | --- |
| R42 | 从锁文件安装后快速检查覆盖产品、构建脚本与测试，区分浏览器/Worker/Node ESM/测试 CJS；合法全局通过，未定义变量、重复键、不可达语句失败；不启动用户服务 | 通过（附覆盖守卫观察 O1） |
| R43 | 用 esbuild 解析浏览器依赖并核对实际 Worker 资源；入口缺少文件、文件存在未随 Worker 提供、语法错误均失败；有效嵌套模块在页面加载，首页/样式/app.js/drafts.js 仍可访问 | 失败（D2：未加引号合法 HTML 入口属性漏报；其余正反例与 Edge 原页/嵌套模块通过） |
| R44 | 核对 drizzle 文件、`meta/_journal.json` 与 `local.mjs` 实际迁移顺序，漏项/乱序/重复编号失败；API 与浏览器套件发现全部用例，含 `browser.cjs`，不自动运行真实服务脚本 | 失败（D3：`local.mjs` 实际循环清单未核对；D4：`scripts.test` 漏掉浏览器套件；D5：`scripts.test` 经 `test:live` 别名间接引入真实服务脚本；D1：新增 `quality.test.mjs` 在默认 CRLF 新检出工作树失败） |
| R58–R60 | 高风险定级、结论绑定版本/输入/期望/实际/证据，旧 SHA/缺失检查/忽略退出码不能判通过，记录耗时与漏报 | 已执行并记录；结论绑定本文件产品与测试 SHA，详见证据文件 |

### Q01 修复复验 · 产品 9de5d05

2026-12-18，产品 `9de5d05b0efd2b20a751100eb1da12cc6a941876`，QA 测试 `810a09adbb2c3b60dabc2e9afe277de92ed077c7`，独立复验结论 **PASS**（D1–D5、O1 均修复；另记非阻塞提示 O2 见 [evidence-003-q01-retest.md](evidence-003-q01-retest.md)）。复验沿用 `qa/003-engineering-quality`，从 `5e7bc53` 快进到新产品，保留首轮记录。

| 编号 | 复验状态 | 证据 |
| --- | --- | --- |
| R42 | 通过（O1 已修复） | 忽略 `api.mjs`/`vault.mjs` 并注入未定义变量时 `verify:quick` 退出 1 报 `[R42] ... not covered`；开发 31 项与 QA 20 项质量用例全通过 |
| R43 | 通过（D2 已修复） | 未加引号及带空格大写属性引用缺失脚本均退出 1 报 `[R43] client/index.html`；嵌套模块/Edge 用例通过 |
| R44 | 通过（D1/D3/D4/D5 已修复） | `local.mjs` 乱序别名与反向清单、`scripts.test` 漏浏览器/别名 `test:live`、`posttest` 钩子均失败；默认 CRLF 新检出与 LF 工作树完整 API/浏览器回归通过 |
| R58–R60 | 通过 | D1–D5/O1 绑定产品与测试 SHA、输入、期望、实际与日志；计时、跳过项、O2 提示见复验证据 |

## 第九阶段 · 003 工程质量 Q02（R45–R52，随包 R58–R60）

本轮按 Q06 高风险流程独立验收，产品 `d0e102bc0dc77c270d544e97df14a284485e0245`（基线 main `c6e0d6d38dfb745c6e9e8288d8615c3022b3ea6b`，已含 Q01 PR #9），QA 测试 `e0b32237224ba468f58cd3f8ed0fc66a98139b1e`。结论 **PASS**；23 项独立合成正反例与边界探测、完整回归、计时、跳过项及非阻塞提示 O3/O4 见 [evidence-003-q02.md](evidence-003-q02.md)。

| 编号 | 操作与通过条件 | Orca 状态 |
| --- | --- | --- |
| R45 | ARCH-01 客户端不得导入服务端；未引用客户端经中间模块/模板动态导入间接引入 `api.mjs` 及内置/外部包均拒绝并报完整链；仅经 HTTP 调用的客户端通过 | 通过 |
| R46 | ARCH-02 基础计算与存储解耦；`search.mjs` 经中间文件到 `sql-journal.mjs`、`images.mjs` 经中间文件到 `api.mjs` 均报完整链；纯辅助模块/调用方传数据通过 | 通过 |
| R47 | ARCH-03 Worker 依赖链无 Node 专属模块；`api.mjs` 经中间模块导入 `node:crypto` 与模板动态 `node:fs/promises` 均报链；纯模块与既有 `journal:assets`、注入路径通过 | 通过 |
| R48 | ARCH-04 格式模块不得依赖 Vault 操作；`vault-format.mjs` 经中间再导出间接依赖 `vault.mjs` 拒绝；既有 `node:crypto` 与 `yaml` 正例通过（另记 O3 加固提示，不影响必测结论） | 通过 |
| R49 | ARCH-05 两套存储实现互不导入；`related.mjs` 经中间模块导入 Vault 及 `vault.mjs` 反向导入 `related.mjs` 均拒绝并报完整链；既有 SQL 回退与 Vault 注入组合根通过 | 通过 |
| R50 | ARCH-06 产品不得依赖测试；产品再导出测试工具及 `migrations.mjs` 导入测试均报 R50 并跳过 Worker/迁移加载，哨兵测试模块未执行；产品公开入口正例通过（另记 O4 边界提示，常规路径通过且未静默放过） | 通过 |
| R51 | ARCH-07 产品模块无循环依赖；四模块经再导出与模板动态导入成环，报完整环路；新增无环菱形依赖通过 | 通过 |
| R52 | ARCH-08 浏览器依赖必须可交付；新增客户端模块登记资产后由 Worker 实际提供并通过，磁盘存在但未登记的动态依赖保留原 R43 文案并附 `[R52 ARCH-08]` 拒绝 | 通过 |
| R58–R60 | 高风险定级与低/中/高样例校准，成果绑定产品/测试/回执，逐项独立合成输入、期望、实际与日志，计时与未测项单列；旧 SHA 回执不用于当前版本，失败断言绑定非零退出码与具体规则 | 通过（O3/O4 与未运行项见证据） |

### Q02 修复复验 · 产品 9e23cec（O4 关闭）

2026-12-18，产品 `9e23cec795c4a958fca594f098d7c31431f699a5`（直接继承首轮 QA 回执 `8b139c4`），QA 测试 `7c88d65490d502a897324fa511e39a2fac0b3f30`，独立复验结论 **PASS**。保留首轮 23 项独立用例并追加 9 项 O4 复验，详见 [evidence-003-q02-retest.md](evidence-003-q02-retest.md)；首轮证据 [evidence-003-q02.md](evidence-003-q02.md) 保留。

| 编号 | 复验状态 | 证据 |
| --- | --- | --- |
| R45–R52 / ARCH-00 | 通过（首轮 23 项独立正反例全部保留通过；R58–R60 复验通过） | QA 独立架构套件 32/32 通过（51.09 s）；完整 API 160 项 157 通过/0 失败/3 Linux 跳过、浏览器 34 通过；O3 仍为建议、O5 反斜杠边界仅记录 |
| R50 / O4 | 通过（已关闭） | 文件 URL（带查询串/片段）、百分号编码测试路径（两种）、Windows 绝对路径及 Worker 链文件 URL 测试导入均报 `[R50 ARCH-06]` 并跳过 Worker/迁移加载，哨兵未执行；不可静态解析动态导入（迁移直接/中间产品模块/Worker 链）均报 `[R45-R52 ARCH-00]`，迁移加载被跳过且哨兵未执行；合法百分号编码/查询串/片段相对产品依赖退出 0 且不跳过迁移检查；非测试产品文件 URL 仍按 ARCH-00 拒绝并跳过迁移加载 |

## 第十阶段 · 003 工程质量 Q03（R53–R55，随包 R58–R60）

2026-12-18，本机独立验收产品 `a32c25b4d0534d03531f32054a460e5cf350015c`（开发分支 `claude/003-engineering-quality`，父提交/基线 main `c898108ef567343d16e59da5864b2d6d24861935` 已含 PR #10），QA 从干净 `2954accddcb33874654db69ae427d03743773c2c` 快进至产品后新增 `tests/isolation.qa.test.mjs` 5 项（`test:api`）与 `tests/isolation.qa.browser.cjs` 1 项（`test:browser`），最终测试 SHA `330f9cd0dcfb7214030a0c6e5624f876aad6ac90`。结论 **本机通过（PASS）**；逐项输入、期望、实际、耗时、跳过与非阻塞提示见 [evidence-003-q03.md](evidence-003-q03.md)。补充修订说明：初版测试 `1295fed` 曾把浏览器隔离验证放在 API 套件内，经补充核对确认 GitHub `api-linux` 无 Chromium 会在合并后失败，已移入 `test:browser` 并加入套件边界静态断言（产品测试套件本身边界正确，仅修订 QA 用例），初版回执保留历史但不用于最终结论。远端 GitHub 真实运行、分支保护核对及获准测试 PR 的失败/修复两次运行由 Codex 单独执行，本轮标为**待核**，未推送、未开 PR、未合并或部署。

| 编号 | 操作与通过条件 | Orca 状态 |
| --- | --- | --- |
| R53 | 所有启动测试服务的自动子进程清理继承的存储、代理、身份、服务路径与端口配置（含 `JOURNAL_*`、`SHIJI_*`、代理、`SHIJI_RELEASE` 等，大小写不敏感），按用例显式设置临时目录与端口；伪造父环境下含标记文件的临时假 Vault 与假数据目录逐文件快照不变，SQLite 实际写临时 SQLite，Vault 只写自身临时目录 | 通过（独立环境清理、实际 API 用例与 `test:browser` 中浏览器用例、直接 SQLite/Vault 分流均通过） |
| R54 | 根与 `tests/` 分别 `npm ci`；工作流在 PR 与 main 推送复用同一命令，分开报告 static-quality、api-linux、browser，只读权限、隔离运行器、Linux R32 统计且拒绝跳过；Playwright/Chromium 锁定；`npm run verify` 覆盖快速检查与两类套件；O2 根脚本与钩子不得自动运行真实服务；API 套件不得含浏览器文件 | 本机通过（完整 `npm run verify` 退出 0，API 172 通过/3 Linux 跳过 + 浏览器 35 通过；Linux 实跑与 GitHub Actions 真实运行待核） |
| R55 | 先在隔离副本验证故障再验证恢复；远端获准测试 PR 上验证失败与修复两次运行，记录提交/运行链接/失败原因/跳过项，缺失/取消/过期不算通过 | 本机隔离合成副本通过（双模块循环按 `[R51 ARCH-07]` 失败、根钩子/入口漏项按 `[R44]` 失败，恢复后退出 0）；远端失败/修复 PR 两次运行待核（Codex） |
| R58–R60 | 高风险定级与校准，结论绑定产品/测试/回执与输入/期望/实际/证据；先独立核对实际差异再看自检；记录耗时、漏报/误报与未运行项 | 通过（本机；详见证据文件） |

## 002-A 第一包 · 公开文章归档（R72/R75/R76/R77/R79/R80 归档子项）

2026-12-21，本机独立验收产品 `f4d374c31568e73b720ef4cd0b81ce2ed768d440`（基线 main `e925c7a7c77335fef94b739e97a1f55e4190e0a9`，送测分支 `claude/002-archive`），QA 从该 SHA 新建 `qa/002-archive`，新增 `tests/archive.qa.test.mjs`（11 项，`test:api`）、`tests/archive.qa.browser.cjs`（3 项，`test:browser`）与 `tests/helpers/archive-qa-mock.mjs`、`tests/helpers/archive-qa-server.mjs`，测试 SHA `ae1fcc76e4a1adc6eda8442630f0ea9954493cee`。结论 **FAIL（本机）**：阻断缺陷 D1/D1b、D2、D3a/D3b 需修复后以新产品 SHA 复测。逐项输入、预期、实际、日志与范围见 [evidence-002-archive.md](evidence-002-archive.md)。

| 编号 | 操作与通过条件 | Orca 状态 |
| --- | --- | --- |
| R72/R75 归档 | 慢站发送不阻塞、关闭/重启续跑、保存与派发之间中断重启恢复、下载中/发布前中断恢复、外部改写删除 stale、旧 attempt 不覆盖 | 失败（D1/D1b：Vault 保存后意图未持久化窗口中断/等权重试 200 不补建任务；其余慢站回执、约 900ms 轮询、pending/running 关闭重开、发布前清理、stale 与旧 attempt 通过） |
| R76/R77 归档 | 双客户端在原站断开并重启后读取原话、原 URL、时间、上下文、正文、配图；跨账户隔离；旧功能可用 | 通过（归档部分；轻回应与追问属 002-B 未测） |
| R79 归档 | 保存指令变体、历史笔记、混合多链接与只重试失败项、限制/重定向/DNS/配图、登录页与恶意页面、日志与清单隐私 | 失败（D2：`INPUT TYPE="Password"` 等属性名大写绕过登录页检测；其余指令、SSRF 边界、限制、恶意页、缺图/省略、多链接重试通过；模型停用不属本包） |
| R80 归档恢复 | 备份到另一目录离线打开旧副本；打包产物启动与归档可用、无缺件 | 通过（归档部分；真实产品 SHA pack/verify:release 与解包归档栈抽查通过；模型切换/重建属后续阶段未测） |
| 回归 | 搜索、草稿、图片、课程、结论、非 Vault 模式与既有测试套件 | 失败（D3a/D3b：`quality.qa.browser.cjs` 与 `release.browser.cjs` 合成夹具未复制新增 runtime 模块/依赖，`test:browser` 3 项失败；其余既有 API/浏览器用例通过） |

### 002-A 修复复测 · 产品 1286786（通过）

2026-12-21，产品 `128678606afae908a88c48fb59d7968e3a9dab11`（分支 `claude/002-archive`，父 `f4d374c`，工作区干净）在本机同一 QA 分支 `qa/002-archive` 复测，QA 合并产品提交 `8247530` 并保留首次测试 `ae1fcc7` 与首次回执 `9a36ab7`；新增提交标记恢复与无标记 200 重试用例后测试 SHA `0cb17d33e398d797dfd5e6c98aa5650aafba57de`。结论 **PASS（本机；GitHub CI 待核）**：D1/D1b、D2、D3a/D3b 全部关闭。完整证据见 [evidence-002-archive.md](evidence-002-archive.md#修复复测--产品-128678606afae908a88c48fb59d7968e3a9dab11-2026-12-21)。

| 编号 | 复测状态 | 证据 |
| --- | --- | --- |
| R72/R75 归档 | 通过（D1/D1b 关闭） | `archive-outbox/` 提交标记在 Vault 发布前原子写入（0700/0600），启动仅对匹配记录恢复意图并清理；拒抓/不明确/无链接/不匹配/无记录/损坏标记均不联网且不误抓；标记不可写仍正常记事归档；无标记 200 重试补建任务、重复 200 不重复建任务/抓取、冲突 409、拒抓 200 仍不联网；慢站、约 900ms 轮询、关停重启、pending/running、发布前清理、stale 与旧 attempt 全部保持通过（`archive.qa.test.mjs:1522,1629,1657,1722`） |
| R76/R77 归档 | 通过（归档部分） | 双客户端 390/1280 在原站断开并重启后读取原话、原 URL、时间、上下文、本地正文与配图字节；备份副本离线打开；跨账户归档状态/副本/配图/重试/手动 404；SQLite 无归档能力/接口 404/无目录无面板；原功能回归通过；轻回应/追问属 002-B 未测 |
| R79 归档 | 通过（D2 关闭） | `attributeValue` 不区分 HTML 属性名大小写并修剪值空白：`type=password`、`type=PASSWORD`、`TYPE=Password`、`TYPE=PASSWORD`、无引号大写、`TYPE = "Password"` 均 `login_required`；图片大写 `SRC`/`ALT` 正确读取；其余指令、SSRF/DNS 固定与逐跳、限制、恶意页不执行/不额外请求、混合重试、partial 缺图/省略、日志/清单隐私保持通过；模型停用不属本包 |
| R80 归档恢复 | 通过 | 备份副本离线打开；产品 `1286786` 干净工作树 `pack:release`（1372 文件）与 `verify:release`（sqlite/vault/R34/R41）通过；解包产物真实写入提交标记并自动恢复发布副本，无查询参数/无 `secret`、标记清空；模型切换/重建属后续阶段未测 |
| 回归 | 通过（D3a/D3b 关闭） | API 226 项 223 通过/0 失败/3 Linux R32 跳过（98.64 s）；浏览器 50 项 50 通过/0 失败（46.39 s）；`verify:quick` 与 `lint` 退出 0；QA 独立 API 13/13、浏览器 3/3；`quality.qa.browser.cjs` 与 `release.browser.cjs` 夹具已同步模块与锁文件生产依赖 |

### 002-A 页面分类与原文归档验收 · 产品 21ed0ad（失败）

2026-12-21，修订工单按页面性质区分书签/文章/暂不确定后的独立验收。产品 `21ed0ad9aa83d769cfd7a9a8fd847f987d5ec126`（父 `f1df4a2`，接续 `436e023` 并合入仅工单提交 `2083dcf`，工作区干净），QA 同一分支 `qa/002-archive` 从 `436e023` 快进至 `21ed0ad`，按新标准重写 QA 用例/夹具后提交测试 SHA `18e252d252283b207f7442ca3970ee1a4e129ad5`。结论 **FAIL（本机）**：页面分类、标注无关、书签、暂不确定、手动/重新判断、历史笔记、结构化正文、旧库迁移、无查询 URL 的未存全重试、单图超时、隔离/备份/SQLite 等通过；阻断缺陷 **D4**（带查询或片段的 partial 副本重试不生效）与 **D5**（有序列表被拆成多个独立 `<ol>`，1/2/3 编号重置为 1）。完整证据见 [evidence-002-archive.md](evidence-002-archive.md#页面分类与原文归档验收--产品-21ed0ad2026-12-21)。

| 编号 | 复测/验收状态 | 证据 |
| --- | --- | --- |
| R72/R75 归档 | 失败（D4） | 慢站回执/约 900ms 轮询/关停重开/提交标记崩溃恢复/无标记 200 等权重试/历史笔记不自动抓取/外部编辑 stale/旧 attempt 保持通过；未存全无查询 URL 重试与历史副本保留通过；**带 `?from=feed#frag` 的未存全副本 `archive/retry` 与界面「重试」返回原 partial、不重新抓取、不生成新快照**（`archive.qa.test.mjs:2089`、`archive.qa.browser.cjs:432`） |
| R76/R77 归档 | 失败（D5，其余通过） | 双客户端 390/1280 在断源并重启后读取附言/原 URL/时间/原文/作者/发布时间/图片/图注/代码缩进/表格/引用/上下文；历史笔记手动转存；备份恢复；跨账户 404；SQLite 无面板；恶意页不执行/不额外请求；**有序列表三项渲染为 3 个独立 `<ol>`，编号全部为 1**（`archive.qa.browser.cjs:414`） |
| R79 归档 | 失败（D4、D5） | 独立样例首页/长目录/工具入口/项目主页为书签、`og:type=website` 教程为文章、信息不足暂不确定；空附言/别打开/只留网址/只保存不分析/问句/中文标点/顺序 5 种变体分类一致；书签无正文/无配图请求/无快照目录/仅元数据；首次提交/200 重试/崩溃恢复一致；不能识别保留链接并可手动/重新判断；登录失败单独说明；历史笔记/重定向/配图与访问限制/脚本/超限保持通过；D4/D5 见上 |
| R80 归档恢复 | 通过 | 备份目录离线打开旧副本；旧版 `state.sqlite` 无新列/新表自动迁移且旧副本可读、不回扫；产品 `21ed0ad` 干净工作树 `pack:release`（1373 文件，packageSha256 `eb980e26aca1577bfcc1083579e75c60058353e5d2aef7a859c169d4cc352026`，manifestSha256 `dfc6e1a14745275c4efe1170ac049e0cf9027caa2deb547a8e18d613d66b768d`）与 `verify:release`（sqlite/vault/R34/R41）通过，解包分类/书签/文章副本抽查通过 |
| 回归 | 通过（D4/D5 范围外） | API 232 项 228 通过/1 失败（D4）/3 Linux R32 跳过（97.57 s）；浏览器 52 项 50 通过/2 失败（D4/D5，49.35 s）；`verify:quick` 与 `lint` 退出 0；QA 独立 API 16 项 15 通过/1 失败、浏览器 5 项 3 通过/2 失败；首轮全量 API 曾出现 `quality.test.mjs` R42 esbuild 子进程 Go runtime OOM，单跑 33/33 与全量重跑通过（O4） |

### 002-A D4/D5 修复复测 · 产品 628a0bab（通过）

2026-12-21，产品 `628a0bab8afaeb93cc515154570d3a6e325c1795`（分支 `claude/002-archive`，父 `347e517` 直接接续 QA 回执，工作区干净；相对父提交仅 5 文件 +51/-20：`archive-store.mjs`、`archive.mjs`、`client/app.js`、`tests/archive.test.mjs`、`tests/archive.browser.cjs`；未改 QA 用例/fixtures/回执）。QA 同一分支 `qa/002-archive` 快进 `347e517→628a0bab`，测试 SHA 保持 `18e252d252283b207f7442ca3970ee1a4e129ad5`，本轮回执单独提交。结论 **PASS（本机；GitHub CI 待核）**：D4、D5 关闭，上一轮其余通过项与全量回归保持通过。完整证据见 [evidence-002-archive.md](evidence-002-archive.md#d4d5-修复复测--产品-628a0bab2026-12-21)。

| 编号 | 复测状态 | 证据 |
| --- | --- | --- |
| R72/R75 归档 | 通过（D4 关闭） | 独立 API `archive.qa.test.mjs:2089` 与浏览器 `archive.qa.browser.cjs:432` 通过：带 `?from=feed#frag` 的 partial 重试返回 pending→重新抓取→新 attempt/新不可变快照，旧快照按原 id 仍 200；额外探测首轮 retry 503 failed 保留 previousSnapshotId 后二次 retry saved（attempt 3、旧快照 200）、仅 `#section` 片段重试通过、旧库 `url_hash=NULL` fallback 重试通过；发布后 `url` 仍为 display_url、`url_hash` 为原始链接 SHA-256；慢站/900ms 轮询/关停重启/提交标记恢复/200 重试/历史笔记/单图超时/历史快照保留保持通过 |
| R76/R77 归档 | 通过（D5 关闭） | `archive.qa.browser.cjs:414` 通过：`ol.archive-block-list` 为 1 个、3 个 `li` 依次为「第一步：读取原文/第二步：保留结构/第三步：保存副本」，有序编号恢复 1/2/3；开发 `archive.browser.cjs` 3 项断言在全量通过；结构化引用/表格/代码缩进与重复块/安全链接/懒加载图与图注/作者时间/文本安全/双客户端离线读取/历史笔记/备份/SQLite 无面板保持通过 |
| R79 归档 | 通过（D4/D5 关闭） | 分类/标注无关/书签元数据/暂不确定/手动与重新判断/历史笔记/首次-200-崩溃恢复一致/恶意页不执行不额外请求/访问限制与 SSRF/DNS/限制/隐私全部保持通过；D4/D5 见上 |
| R80 归档恢复 | 通过 | 备份副本离线可读；旧库自动迁移 `url_hash`/`manual_article`/history/bookmarks 且旧副本可读不回扫；产品 `628a0bab` 干净工作树 `pack:release`（1373 文件，packageSha256 `148be15e1e70b8b926f674f0aa54982687ad9fe551a4e4df8168bb2097246391`，manifestSha256 `abb21f2f5988fd3bb10508e4948aa52bf6ff579abaf07018ddd76b40ae4892a1`）与 `verify:release`（sqlite/vault/R34/R41）通过；解包产物带查询 partial 重试 pending→saved、新快照 200、旧快照 partial 200 抽查通过 |
| 回归 | 通过 | API 232 项 229 通过/0 失败/3 Linux R32 跳过（100.99 s）；浏览器 52 项 52 通过/0 失败（48.81 s）；QA 独立 API 16/16、浏览器 5/5；`verify:quick` 与 `lint` 退出 0；首轮全量 API 一次 Windows `archive.test.mjs` 测试进程挂起（单跑 11/11 与重跑通过，记 O6）；观察 O1–O7 非阻断 |

## 002-A 第二包 · 视频直链归档（R72/R75/R76/R78/R79/R80/R83 视频子项）

2026-12-23，独立验收产品 `39fa3000acd1796415eacc2aa6526b856c45bbdd`（分支 `claude/002-archive`，父 `46771424906d2dc33cb8c45ca6b5d85b78d1092f`，工作区干净）。QA 沿用原 `qa/002-archive` 分支并从原回执 `c5359ea` 快进至该产品 SHA；新增 `tests/archive-video.qa.test.mjs`（15 项，`test:api`）、`tests/archive-video.qa.browser.cjs`（4 项，`test:browser`，含 1 项始终运行的 SQLite 视频端点用例）、`tests/helpers/archive-qa-video.mjs`，并扩展 QA 夹具 `tests/helpers/archive-qa-server.mjs` 与 `tests/package.json`。测试提交 SHA `3908d86baffb7dabc2e723cba18d4d24005f7e49`；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive-video.md`。结论 **FAIL（本机；GitHub Actions 未运行）**：其余验收项通过，阻断缺陷 **D9** 为慢视频独占活动任务时后续新消息中的文章/链接任务停留在 `pending`，直到慢视频完成，违反 R72/R75/R83“慢视频不能阻塞新消息落盘或拖住后续文章”。完整逐项证据、版本、命令日志与未测/真机范围见 [evidence-002-archive-video.md](evidence-002-archive-video.md)。

| 验收项 | 状态与证据 |
| --- | --- |
| R78 音画与拖动 | 通过：真实 FFmpeg 合成红/蓝 H.264+AAC 与无音轨样例保存后摘要/大小/元数据/原文件字节一致；原站断开并重启后全新浏览器上下文从搜索进入原消息播放，320×240、时长≈3s、0.15s 红帧与 2.2s 蓝帧实际解码且拖动前进、无错误；HTTP 副本字节独立 FFmpeg 解码有 AAC 音轨（RMS>0.02、约 440Hz）；无音轨样例 `hasAudio:false/audioCodec:null` 且界面标明「无音轨」；零回源、请求全部同源、离线抓取 0 次。真实 `local.mjs` HTTP 200/HEAD/206/416 与断开释放句柄后继续服务通过。 |
| R72/R75/R83 归档部分 | 失败（D9）；其余通过：混发回执不阻塞且文章/书签先完成、重复提交不重复下载、两路慢视频暂存/校验串行（最大并发 1）、下载中/校验中/发布前残留中断重启清理并恢复一次、发布后重启不重复下载、来源改写/删除迟到结果 stale、旧 attempt 被 superseded、历史笔记不自动下载、手动重新判断、单条重试只抓目标（计数与快照 ID/字节核对）、重试失败与工具缺失保留旧副本、来源改写后旧版本不可见。**D9**：慢视频仍 `running` 时新消息中后续文章持续 `pending`（`tests/archive-video.qa.test.mjs` 缺陷复现用例；根因 `archive.mjs` `runLoop` 等待 `Promise.race(activeJobs)` 且 `scheduleLoop` 不唤醒循环）。 |
| R76/R79 视频部分 | 通过：元数据仅 `kind:"video"` + `video`；GET 200/HEAD 无体/首尾开放越界 206/越界 416 与多段或非法 Range 忽略 200 的字节和响应头精确匹配；跨账户、来源失效、清单/文件异常、非法 ID、文章快照 `/video`、无归档能力/ SQLite 模式统一 404 且不泄露类型/长度；无后缀与通用二进制/缺失类型保存为视频，HTML `.mp4` 仍走第一包，伪装格式与跳转非公网拒绝且不暂存，跳转公网保留原链接哈希；6 种附言变体不变；旧版无 `kind` 清单与旧 `state.sqlite` 自动迁移、旧文章图文可读不回扫，迁移后新视频可保存。 |
| R78 失败与 R80 恢复 | 通过：声明/缺失长度超限、长度不符、下载停顿、整体/校验超时、磁盘上限与可用空间、工具缺失、真实截断/非 H264/MP3 音轨/封面/纯音频/过长/探测超时均失败不发布、清理暂存、保留原话并可重试；单条重试由真实截断转为保存成功；隔离备份断源可读视频全量/范围与首包图文，交付包解包后用 `local.mjs` 断源实际播放视频并打开图文；`pack:release` 1374 文件含 `archive-video.mjs`、无媒体与本机工具路径，`verify:release` 通过。 |
| 回归 | 通过（除 D9 新用例外）：`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0；QA 新 API 15 项 14 通过/1 失败（D9，10.53s）、浏览器 4/4 通过（20.27s）；全量 API 263 项 259 通过/1 失败（D9）/3 Linux R32 跳过（118.53s），全量浏览器 59/59 通过（60.45s）；既有 R01–R71、001、草稿、搜索、非 Vault、第一包文章书签与质量/架构/隔离/发布用例保持通过。 |

### 002-A 第二包 D9 修复复测 · 产品 ef64b96（通过）

2026-12-23，产品 `ef64b963bc8ef2a8269ce64264cf4c3430c438e5`（分支 `claude/002-archive`，父 `39fa300`，干净；仅改 `archive.mjs`、`tests/archive.test.mjs` +79/-3）在原 `qa/002-archive` 分支复测；合并产品提交为 `ec53d2d8b472bc312c31f31a64393810eea10e9f`（无冲突，保留首轮测试 `3908d86` 与回执 `01cc031`），测试 SHA 保持 `3908d86baffb7dabc2e723cba18d4d24005f7e49`，本回执单独提交。结论 **PASS（本机；GitHub Actions 待核）**：D9 关闭，第二包与全量回归通过。详情见 [evidence-002-archive-video.md](evidence-002-archive-video.md#d9-修复复测--产品-ef64b962026-12-23pass)。

| 验收项 | 复测状态与证据 |
| --- | --- |
| D9 / R72/R75/R83 归档 | 通过（D9 关闭）：独立 D9 复现用例 1/1 通过（749 ms，慢视频保持 512 字节后不结束，后续纯文字消息立即落盘、后续文章在慢视频仍 running 时自动 saved）；开发新增回归 `archive.test.mjs` 16/16；混发/重复提交/并发串行/中断恢复/迟到 stale/旧 attempt/历史笔记/单条重试/旧副本保持通过 |
| R78/R76/R79 视频与播放 | 通过：真实 FFmpeg 音画与无音轨保存校验、断源重启全新 Edge 搜索进入解码拖动、零回源、无音轨标记、真实 local.mjs HTTP 200/HEAD/206/416 与断开释放、元数据与 404 不泄露、分流/伪装/跳转/附言/旧库迁移保持通过 |
| R78 失败与 R80 恢复 / 回归 | 通过：失败路径与重试、备份恢复、`ef64b96` 解包交付包断源播放与首包图文；`verify:quick`/`lint` 退出 0；全量 API 264 项 261 通过/0 失败/3 Linux R32 跳过（119.14 s），全量浏览器 59/59（61.74 s）；`pack:release` 1374 文件（packageSha256 `37def0a4429986fb5f4eb95144cf9303e5d60b597e53bd398b378e5f941dbc7f`，manifestSha256 `071978dbd5f3bc4f6938467171fa624a09eb825133ab7b34a8c44eb830f37a69`，revision `ef64b96`）与 `verify:release` 通过；真机未跑单列，O-V1 解释关闭、O-V2 保留非阻断 |

### 002-A 第二包 PR #20 复核修复复测 · 产品 4f2b3e5（通过）

2026-12-23，产品 `4f2b3e50bb68e07ba16316902417e9088a538400`（分支 `claude/002-archive`，父 `cc22ba148f1267a8ae95202b414772def15611e8`，干净；相对父仅 `archive.mjs`、`archive-store.mjs`、`tests/archive.test.mjs` +381/-53，未改 ARCH/CI/权限/依赖/打包/客户端/API；工单更新 `cc22ba1` 已包含）。QA 同一 `qa/002-archive` 从 `957b5e6` 快进至产品 SHA，新增独立两项回归后测试 SHA `5b74345e02dec515ef611a689e356c4f911bc676`，本回执单独提交。结论 **PASS（本机；GitHub Actions 待核）**：两项复核修复通过，D9 与第二包全部验收项及全量回归保持通过。详情见 [evidence-002-archive-video.md](evidence-002-archive-video.md#pr-20-复核修复复测--产品-4f2b3e52026-12-23pass)。

| 验收项 | 复测状态与证据 |
| --- | --- |
| PR #20 修复 1（慢视频排队与文章保存） | 通过：独立回归覆盖 3 条慢视频 1 活动+2 等待时文章立即落盘并在视频仍 running 时 saved（快照/配图可读），每条视频仅请求/发布一次、字节一致、校验并发 1；5 条积压仅 3 条连接、第 4/5 条 pending 零请求，满额新视频探测中止回 pending 后释放时全部保存；3 条等待中关闭全部响应中止/暂存清理/回 pending，重启全部保存一次；parked/活动超时均 timeout 且清理 |
| PR #20 修复 2（磁盘预留预算） | 通过：`freeDiskBytes` 模拟 64 MiB 预留 + 1024 B，16,671 B 视频按 512 B 分块，带/不带 `Content-Length` 均 `storage_full`、暂存清理、旧副本保持可读；恢复空间为 64 MiB + 16,671 B 后两条重试均成功且字节一致（预算不重复计入）；旧副本 ID/字节不变 |
| 真实 FFmpeg 用例（本机/CI 区分） | 本机配置 FFmpeg 9.0.2：QA API 17/17（3 项真实 FFmpeg/真实媒体用例实际执行通过），全量浏览器 59/59（QA 视频浏览器 4 项含 3 项真实媒体执行）；无 FFmpeg 模拟（取消环境/ PATH 无 ffmpeg）：QA API 14/14、浏览器 1/1（真实媒体用例未注册且 0 跳过，工具缺失由确定性 `video_tool_unavailable` 覆盖）；实际 GitHub Actions 待核，不得用本机总数代替 CI |
| 全量回归 / 发布包 | 通过：`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0；独立 `archive.test.mjs` 18/18；全量 API 268 项 **265 通过 / 0 失败 / 3 Linux R32 跳过**（126.67 s），全量浏览器 **59/59**（66.77 s）；`4f2b3e5` 干净 detached `pack:release` 1374 文件（packageSha256 `6023efd60cf1ef1ab1a335abd08e6846370729db8b0d4d19297daaf116d5e6cf`，manifestSha256 `2df458c1b6cd6c6cb8dd625ef077dfa12218159b4220ed185695a6f0123d8187`，revision `4f2b3e5`）与 `verify:release`（sqlite/vault/R34/R41）通过；原草稿 PR #20 更新正文保持 Draft；真机未跑单列，O-R3-1 为非阻断观察 |

## 测试回执

开发侧记录：2026-11-25，Sol 在 `b4e2772` 用 Node 24.22.3 和 Edge 的 390 × 844 触屏视口通过 7 个服务端及搜索用例、3 个浏览器用例。测试迁入独立目录后，主负责人在 `e554bb7` 重新安装两套依赖，用上面的全量命令复跑，10 个用例均通过。Orca 正式回执待填写。

Orca 在上表回填「通过」「失败」「阻塞」或「待复测」，再在下表追加一行。用例未运行保留「待测」。失败时写明触发步骤、预期与实际，可附日志或截图路径。修复后保留首次失败的记录，追加修复提交和复测结果。

| 产品 SHA / 测试 SHA | 日期 / 执行者 / 环境 | 需求编号 | 结论与证据 | 修复提交 / 复测 |
| --- | --- | --- | --- | --- |
| `f2fcf77` / `beb0c6b` | 2026-11-26 / Orca / Node 26.13.1，Edge 390×844 触屏 | R01–R11、H01 | R01–R11 全部通过，H01 阻塞（无私有托管地址与真机）。18 个用例通过：`npm --prefix tests test` 全量跑通，服务端与搜索 11 个（含新增 `supplement.test.mjs` 4 个：纯链接/纯图/默认大类、输入边界、四格式读回、本机备份），浏览器 7 个（含新增 `supplement.browser.cjs` 4 个：输入边界反馈、四格式查看、草稿存储不可用、过期草稿清理）。全部使用临时数据目录。未发现缺陷。 | — |
| `f2fcf77` / `f5ea22b` | 2026-11-26 / Orca / Node 26.13.1，Edge 390×844 触屏 | R01–R11、H01 | 复审修订后复跑：18 个用例全部通过。按审核意见：①R09 浏览器用例改为先写草稿，再依次触发 7 图、>8 MiB、>20 MiB、非法格式拒绝，逐次核对原文未丢失，最后编辑并实际发送，核对界面与 `/api/messages` 保存内容一致且无被拒绝图片；②构建从两套浏览器测试的 `before` 移到 `test:browser` 串行前置，两套浏览器测试只各自启动服务，避免并行写 `dist`。R01–R11 通过，H01 保持阻塞（无私有托管地址与真机）。 | — |
| `5f5c296` / `f1e02f0` | 2026-11-26 / Orca / Node 26.13.1，Edge 390×844 触屏 | R12–R15、R01–R11、H01 | 第二轮「相关旧记录」：R12–R15 全部通过，R01–R11 回归通过；H01 保持阻塞（无私有托管地址与真机）。全量 `npm --prefix tests test` 通过 30 个用例（服务端与搜索 20 + 浏览器 10）：新增 `related.test.mjs` 9 个（R12 跨大类/多候选/无关/建议失败仍保存；R14 接受、忽略、并发首次决定；R15 旧库升级、账号隔离），新增 `related.browser.cjs` 3 个（R12 建议与共有线索、R13 手机宽度回看新旧两端、R14 接受两端可见与忽略）。全部使用临时数据目录，未发现缺陷。 | — |
| `93c26d251680aaa3a3c2dda6a92a51ab11e1a1eb` / `181e7ec16a8ffa19be96f101f5e0f75ff51023fa` | 2026-11-26 / Orca / Node 26.13.1，Edge 390×844 触屏 | R16–R18、R01–R15、H01 | 第三阶段「从原话接着记」：R16–R18 全部通过，R01–R15 回归通过；H01 保持阻塞（无私有托管地址与真机）。全量 `npm --prefix tests test` 通过 36 个用例（服务端与搜索 24 + 浏览器 12）：新增 `continue.test.mjs` 4 个（R18 跨账号/缺失/未完成/自引用均拒绝且无半成品；R17 同 ID 重试仅一条、改引用 409、旧客户端无 parentId 仍可保存；R18 从上一版库升级、旧消息与图片可读可作原文、重启后仍定位），新增 `continue.browser.cjs` 2 个（R16 接着记引用可辨认、取消后再选、发送为独立新消息并回到原文看前后文；R17 引用随草稿刷新恢复、切换草稿互不串用、服务已保存后重试只有一条）。全部使用临时数据目录，未发现缺陷。 | — |
| `93c26d251680aaa3a3c2dda6a92a51ab11e1a1eb` / `8fd6746288cf0697c965f562e426d8d0a5e00cab` | 2026-11-26 / Orca / Node 26.13.1，Edge 390×844 触屏 | R16–R18、R01–R15、H01 | 复审修订后复跑：36 个用例全部通过。按审核意见：①浏览器用例直接对 `/api/messages` 返回的原始 messages 数组按正文计数，不再经 Map，重复项不会被隐去；②R17 覆盖「服务已保存但响应丢失后实际点重试」：先让服务保存成功并丢弃响应，断言服务端仅一条且 parentId 正确、客户端草稿仍在，再实际点重试读回，断言仍只有一条、引用正确且界面清空。R16–R18 通过，R01–R15 回归通过，H01 保持阻塞。 | — |
| `09581f13f36f7221789ff027e8a5ca83d607c34f` / `577c0aa98b691265b5a07abe29c5b413b6b8ad29` | 2026-11-26 / Orca / Node 26.13.1，Edge 390×844 触屏 | R19–R22、R01–R18、H01 | 第四阶段「按课程章节记录与复习」：R19–R22 全部通过，R01–R18 回归通过；H01 保持阻塞（无私有站点与真机）。全量 `npm --prefix tests test` 通过 42 个用例（服务端与搜索 27 + 浏览器 15）：新增 `course.test.mjs` 3 个（R19/R20 章节创建顺序、章节笔记进入原有大类且同章按时间；R22 无效/跨账号章节拒绝、课程与消息账号隔离；R22 旧库升级、旧客户端、重启复习），新增 `course.browser.cjs` 3 个（R19 手机宽度建课建章并从指定章发笔记；R20 复习页章序/章内顺序/定位同一消息看前后文/从本章继续记录；R21 两章与普通聊天草稿隔离+刷新恢复+保存后丢响应再重试，正文/图片/引用/章节正确）。随新迁移把 R18 的 user_version 断言更新为 4，原有升级与重启覆盖保留。全部使用临时数据目录，未发现缺陷。 | — |
| `7a80d7bfa53af7f71e554a976d8155f24988a5d8` / `c24d84f3f2c366fac481827a67516c95398d8be8` | 2026-11-26 / Orca / Windows；Node 26.13.1；Caddy 2.11.9（便携二进制）；OpenSSL 1.1.1s；curl 8.0.1（OpenSSL）；Edge 390×844 | R23–R26、R01–R22、H01 | 第五阶段「单用户私有自托管」：R23–R26 全部通过，R01–R22 回归通过；H01 保持阻塞（仍缺私有站点与手机真机）。全量 `npm --prefix tests test` 通过 45 个用例（服务端/搜索 30 + 浏览器 15）：新增 `private.test.mjs` 3 个（R24 配置无效/凭据缺失时启动失败、信任边界与转发头、R25 旧库重启备份恢复），`private-https.mjs` 用真实 Caddy + 临时 CA + curl/Node 两客户端经 HTTPS 执行 15 项检查全部通过（未认证页面/接口/原图 401；认证后录入/查询/原图字节一致；缺失/跨站 Origin 403；错误域名 421；两客户端写入查找）。环境缺项：Windows 无 systemd/systemctl、无公网 DNS/ACME、端口 80 不可用；测试用临时证书与环回高端口，未改系统信任。详见 `tests/evidence-private-https.md`。 | — |
| `7a80d7bfa53af7f71e554a976d8155f24988a5d8` / `54311bed1e42dfde32605bc05f753392413757b1` | 2026-11-27 / Orca / Windows；Node 26.13.1；Caddy 2.11.9（便携二进制）；OpenSSL 1.1.1s；curl 8.0.1（OpenSSL）；Edge 390×844 | R23–R26、R01–R22、H01 | 复审修订后复跑：临时 Caddyfile 改为直接读 `deploy/Caddyfile` 派生，只注入 `bind 127.0.0.1`、`tls <临时证书>`、`auto_https disable_redirects`，其余 `strict_sni_host`/`basic_auth`/`reverse_proxy` 头处理保持产品原样；派生后校验这些指令仍在。真实 Caddy HTTPS 15/15 通过；全量 `npm --prefix tests test` 45 个用例全部通过。R23–R26 通过，R01–R22 回归通过，H01 保持阻塞。 | — |
| `6b8ab3a96ab2e7afc194b567fdb16a83a303a7b0` / `f1902fb141032babc568b5ba7de3054628a8328a` | 2026-12-09 / Orca / 本机 Windows Node 24.22.3 + Edge 390×844；服务器 Debian 13 Node 24.23.0；Caddy 2.11.9 + OpenSSL 1.1.1s | R27–R33、R01–R26、H01 | 第六阶段「Markdown Vault 与 Tailscale 手机入口」：R27–R31、R33 通过，R01–R26 回归通过；R32 阻塞（配置校验与 socket 信任边界通过；当时尚未启用 Serve 与 ts.net HTTPS 证书，无真实入口），H01 阻塞（无 HTTPS 入口且手机离线）。本机全量 51 个用例通过（服务端/搜索 35 + 浏览器 16；R32 的 2 个 Linux 用例在 Windows 跳过）：新增 `vault.test.mjs` 5 个（R27 原件与外部编辑、R28 原图/重启/检索、R29 重试与并发、R30 课程/续记/关联、R31 备份恢复与 SQLite 回归）、`vault.browser.cjs` 1 个（编辑 Markdown 后网页/搜索/定位/原图）。真实 Caddy HTTPS 15/15 回归通过。服务器专用 QA 实例：`vault-tailnet.test.mjs` 2/2（R32 配置拒绝与 socket 边界）、`vault-server-check.mjs` 10/10（R32 真实服务信任边界、R33 仅 Unix socket/正常启停/SIGKILL 恢复/第二实例失败）。证据见 `tests/evidence-hosted-vault.md`。未发现产品缺陷；附件 wikilink 的 YAML 折行仅影响原始 frontmatter 可读性。 | — |
| `e9794a57199c3b9c3638c9f0a82c7b72b3a08bae` / `0e3e8660ce849abebeca193d7818ca4d6256cdac` | 2026-12-09 / Orca / 本机 Windows Node 24.22.3 + Edge 390×844；服务器 Debian 13 Node 24.23.0；Caddy 2.11.9 + OpenSSL 1.1.1s | R32 复验、R27–R31/R33 与 R01–R26 回归 | 修复 `e9794a5` 接受 Tailscale Serve Unix socket 的 `Host: localhost` 与单一 `X-Forwarded-Host` 后复验：真实 Serve 首页 200、`/api/health` 就绪、静态资源 200；伪造登录头仍以所有者身份返回（Serve 覆盖，不能越权）；`http://` 入口不可用。隔离 QA 实例 11/11：转发域名缺失/重复/错误、重复 Host、错误身份与来源均拒绝，图片读写正常，R33 生命周期保持；`vault-tailnet.test.mjs` 3/3。本机全量 51 个用例通过（35 服务端/搜索 + 16 浏览器；3 个 Linux 用例跳过），真实 Caddy HTTPS 15/15。真实入口仅只读访问页面、health 与静态资源，未查看私人内容、未写入正式库、未读取正式原图；手机真机仍未操作，H01 阻塞。证据见 `tests/evidence-hosted-vault.md`。 | — |
| `95a2e4248bd99eeb6729da02bd5480915a3f87dc` / `c350ff70e96498cfe20c68e5b6c9b6a5a06fc9f0` | 2026-12-12 / Orca / 本机 Windows Node 26.13.1，Edge 390×844 触屏（Playwright 1.65.1） | R34–R37、R01–R33、H01 | 第七阶段「从多条原始记录整理一条结论」：R34–R37 全部通过，R01–R31 回归通过；R32/R33 的服务器专用用例本轮未在 Windows 重跑（3 个 Linux 用例按平台跳过，产品未改 `deploy/` 与服务入口），H01 仍阻塞（无手机真机）。全量 `npm --prefix tests test` 70 个用例：服务端/搜索 46（43 通过 + 3 跳过），浏览器 24 全部通过。开发侧 `conclusions.test.mjs` 4 个、`conclusions.browser.cjs` 4 个通过；Orca 补充 `conclusions.qa.test.mjs` 4 个（修订后反向链接只反映当前版、同一基准版本真并发仅一方成功、revisionId 不可跨结论复用、来源移走后历史引用保留、10 万字符/413 边界与 CRLF 归一）、`conclusions.qa.browser.cjs` 4 个（已移除来源的反向入口消失、旧版三条依据顺序与逐条定位、响应丢失后实际点重试只保存一版、原记录不可用、SQLite 直接访问结论路由提示）。全部使用临时 vault/数据目录；输入上限与「清空」操作按开发侧说明记为观察项。未发现阻断缺陷。证据见 `tests/evidence-conclusions.md`。 | — |
| `91c1f3c5fdd39d8364ce17c863000f0cb380fc36` / `5811ac9bbf0839072fcb0ab2b46cca6ca9cb5247` | 2026-12-12 / Orca / 本机 Windows Node 26.13.1，Edge 390×844 触屏（Playwright 1.65.1） | R38–R41、R34–R37、R01–R33、H01 | 审查修复复验：R38–R41 全部通过，R34–R37 回归通过，R01–R31 回归通过；R32/R33 服务器专用用例未重跑（同上），H01 仍阻塞。全量 `npm --prefix tests test` 80 个用例：服务端/搜索 48（45 通过 + 3 跳过），浏览器 32 全部通过。服务端边界实测：新结论首版两个 ID 不同 400 且不产生版本或文件；相同的首版 201；已有更新版本时重放首版 200；同一 revisionId 改正文或来源 409；旧的不一致首版文件仍可读、可重放并在其上继续修订，未被迁移或删除。浏览器实测：保存 A 后切到 B，A 的迟到 201 只刷新列表、B 可继续保存；保存未返回时改正文并移除依据，201 后保留输入、再次保存得到版本 2 且依据为修改后的集合；首版提交失败后修改再保存只有一个版本且两个 ID 相同；列表加载失败显示错误与重试并可恢复。按新规则更新了此前把“首版两个 ID 可不同”当作合法新写入的用例。测试基础设施调整：浏览器用例固定 `--test-concurrency=4`，临时实例遇到 Node fetch 拒绝的动态端口时重试。全部使用临时 vault/数据目录。证据见 `tests/evidence-conclusions.md`。 | — |
| `7e976d36170e862faa4104abdf06a5a2a08b05ff` / `b20d4e6e916bdfc24a2993f21c7e226ab0ab18cc` | 2026-12-18 / Orca / 本机 Windows Node v24.24.0，Edge 390×844 触屏（Playwright 1.65.1，Git core.autocrlf=true） | R42–R44、R58–R60、完整回归 | **FAIL**。快速检查默认工作树通过（1.38 s；含 QA 用例后 1.94 s），QA 独立 API 16 项 12 通过 4 失败（D2 未加引号 HTML 缺失入口漏报、D3 `local.mjs` 实际乱序清单漏报、D4 `tests/package.json` 的 `scripts.test` 漏掉浏览器套件仍通过、D5 `scripts.test` 追加 `&& npm run test:live` 间接引入真实服务脚本仍通过；只运行 verify:quick，未执行改过的测试脚本）；QA 独立 Edge 2 项通过（实际 Worker 首页/样式/app.js/drafts.js 逐字节一致，两级嵌套模块实际执行）。默认 CRLF 新检出 `npm --prefix tests test` 在 `quality.test.mjs:155` 失败（D1，23.65 s，浏览器套件未执行）；恢复 LF 后既有全量 69 项 API（66 通过 + 3 Linux 跳过）与 32 项浏览器全通过（47.6 s），最终测试 SHA 全量 API 85 项 78 通过/4 失败/3 跳过，浏览器单独 34/34 通过（23.1 s）；一次 API 复跑出现既有 R28 动态端口 `bad port` 波动，重跑恢复。未读写真实 Vault/服务；R32/R33 服务器专用 3 项、真实 HTTPS/Serve/systemd、Q05 与 H01 未在本轮执行。详见 `tests/evidence-003-q01.md`。 | 待开发修复 D1–D5 后以新产品 SHA 复测 |
| `9de5d05b0efd2b20a751100eb1da12cc6a941876` / `810a09adbb2c3b60dabc2e9afe277de92ed077c7` | 2026-12-18 / Orca / 本机 Windows Node v24.24.0，Edge 390×844 触屏（Playwright 1.65.1，Git core.autocrlf=true） | R42–R44、R58–R60、完整回归 | **PASS**。`npm ci` 1.76 s、`tests ci` 1.33 s、`verify:quick` 1.32 s（最终 2.13 s）、`lint` 1.14 s 通过；开发质量 31/31、QA API 20/20（CRLF 20/20）通过。默认 CRLF 新检出工作树完整 `npm --prefix tests test` 62.81 s 通过：API 95 项 92 通过/0 失败/3 Linux 跳过 + 浏览器 34 项全通过；LF 工作树最终测试 SHA 完整回归 63.52 s 通过：API 99 项 96 通过/0 失败/3 Linux 跳过 + 浏览器 34 项全通过。D1–D5、O1 均复验通过；非阻塞提示 O2（根 `package.json` 自动入口脚本未纳入静态检查，当前根脚本安全）。未读写真实 Vault/服务；R32/R33 服务器专用 3 项、真实 HTTPS/Serve/systemd、Q05 与 H01 未运行。详见 `tests/evidence-003-q01-retest.md`。 | D1–D5/O1 复验通过 |
| `d0e102bc0dc77c270d544e97df14a284485e0245` / `e0b32237224ba468f58cd3f8ed0fc66a98139b1e` | 2026-12-18 / Orca / 本机 Windows Node v24.24.0，Edge 390×844 触屏（Playwright 1.65.1，Git core.autocrlf=true） | R45–R52、R58–R60、完整回归 | **PASS**。`npm ci` 2.06 s、`tests ci` 1.36 s、基线 `verify:quick` 1.48 s、最终 `verify:quick` 2.03 s 均退出 0；QA 独立架构套件 23/23 通过（29.03 s）：R45 客户端间接/动态导入与内置/外部包、R46 search/images 经中间文件到存储、R47 Worker 经中间模块导入静态/模板动态 Node 内置、R48 vault-format 经中间再导出依赖 vault、R49 SQL 与 Vault 双向经中间模块互导、R50 再导出测试与 migrations 依赖测试跳过执行（哨兵未写）、R51 四模块再导出/模板动态成环、R52 未登记动态依赖保留 R43 文案并附 R52 标签及登记正例、ARCH-00 未声明作用域包/裸 test/非产品文件/不可静态解析动态导入/local 虚拟入口/api 生成物逐项拒绝，全部断言指定规则编号、完整链、推荐入口与非零退出码并排除无关语法错误。完整 `npm --prefix tests test` 116.51 s 退出 0：API 148 项 145 通过/0 失败/3 个 Linux 跳过（76.78 s），浏览器 34 项全通过（37.66 s）；较产品基线 125/122/3 + 34 仅新增 23 项 QA 用例无回归。未读写真实 Vault/服务；3 个 Linux 专项、R32/R33 服务器专用、真实 HTTPS/Serve/systemd、Q03/O2、Q05 与 H01 未运行。非阻塞提示 O3（vault-format 其他 Node 内置）与 O4（file: URL 测试导入报 ARCH-00 未触发 R50 跳过但仍非零拒绝）见 `tests/evidence-003-q02.md`。 | — |
| `9e23cec795c4a958fca594f098d7c31431f699a5` / `7c88d65490d502a897324fa511e39a2fac0b3f30` | 2026-12-18 / Orca / 本机 Windows Node v24.24.0，Edge 390×844 触屏（Playwright 1.65.1，Git core.autocrlf=true） | R45–R52、R58–R60、O4 复验、完整回归 | **PASS**（O4 已关闭）。`npm ci` 4.50 s、`tests ci` 1.68 s、基线 `verify:quick` 2.54 s、最终测试 SHA `verify:quick` 1.83 s 均退出 0；QA 独立架构套件 32/32 通过（51.09 s，原 23 + 新 9）：文件 URL（带查询串/片段）、百分号编码测试路径（`./tests/%73earch.test.mjs?qa=1#probe`、`./%74ests/search.test.mjs#fragment`）、Windows 绝对路径、Worker 链文件 URL 测试导入均报 `[R50 ARCH-06]` 并输出 `R50: skipped Worker build and migration loading`，测试顶层哨兵均未产生；直接/中间产品模块/Worker 链不可静态解析动态导入均报 `[R45-R52 ARCH-00]`，迁移路径跳过加载且哨兵未执行；合法产品 `./qa-query-%74arget.mjs?qa=1#frag` 退出 0 且输出无 `skipped migration loading`；非测试文件 URL 仍按 ARCH-00 拒绝并跳过迁移加载；首轮 23 项反例与开发 29 项架构用例全部通过。完整 `npm --prefix tests test` 146.84 s 退出 0：API 160 项 157 通过/0 失败/3 Linux 跳过（108.87 s），浏览器 34 项全通过（35.68 s）；较首轮新增开发 3 + QA 9 共 12 项无回归。未读写真实 Vault/服务；3 个 Linux 专项、R32/R33 服务器专用、真实 HTTPS/Serve/systemd、Q03/O2、Q05 与 H01 未运行。O3 仍为格式层白名单建议；O5 反斜杠字样相对测试导入仍拒绝且哨兵未执行但未归 R50，仅记录。详见 `tests/evidence-003-q02-retest.md`。 | O4 修复复验通过 |
| `a32c25b4d0534d03531f32054a460e5cf350015c` / `1295fedfce6a0c6aa6e97a8f2c322067a5ab63f6` | 2026-12-18 / Orca / 本机 Windows Node v24.24.0，npm 12.2.3，Edge 390×844 触屏（Playwright 1.65.1，Git core.autocrlf=true） | R53–R55、R58–R60、完整回归（初版，已被最终版取代） | **PASS（本机；远端待核）**。初版回执：`npm ci` 2.08 s、`tests ci` 1.11 s、基线 `verify:quick` 1.66 s、初版测试 SHA `verify:quick` 2.21 s 均退出 0；QA 独立套件 5/5 通过（24.14 s）；完整 `npm run verify` 104.8 s 退出 0：API 175 项 172 通过/0 失败/3 Linux 跳过（78.94 s），浏览器 34/34 通过（22.05 s）。补充核对发现初版 QA 套件把浏览器验证放在 API 测试中，GitHub `api-linux` 未装 Chromium 会导致合并后失败；已移入 `test:browser` 并以最终测试 SHA `330f9cd` 重新验证，本行仅保留历史，不用于最终结论。详见 `tests/evidence-003-q03.md`。 | — |
| `a32c25b4d0534d03531f32054a460e5cf350015c` / `330f9cd0dcfb7214030a0c6e5624f876aad6ac90` | 2026-12-18 / Orca / 本机 Windows Node v24.24.0，npm 12.2.3，Edge 390×844 触屏（Playwright 1.65.1，Git core.autocrlf=true） | R53–R55、R58–R60、完整回归（最终） | **PASS（本机；远端待核）**。`npm ci` 2.08 s、`tests ci` 1.11 s、基线 `verify:quick` 1.66 s、最终测试 SHA `verify:quick` 1.49 s 均退出 0；QA 独立 API 套件 `tests/isolation.qa.test.mjs` 5/5 通过（13.12 s），浏览器独立文件 `tests/isolation.qa.browser.cjs` 1/1 通过（7.98 s）：独立构造混合大小写继承配置（代理、身份、`SHIJI_RELEASE` 等）清理；伪造父环境下实际 `related.test.mjs`/`private.test.mjs`/`conclusions.qa.test.mjs`（API）与 `conclusions.browser.cjs`（仅 `test:browser`）通过且假 Vault/父数据逐文件 SHA-256 快照不变；工作流与根/tests 脚本同源、只读权限、三任务、两套 `npm ci`、Playwright 1.65.1 锁定、TAP 统计三 R32 与 `# skipped 0`（临时 TAP 探针验证格式），且静态断言 `test:api` 不含浏览器文件、`test:browser` 发现全部浏览器文件；合成副本注入 `qa-probe-alpha.mjs`↔`qa-probe-beta.mjs` 双模块循环按 `[R51 ARCH-07]` 报完整环路非零退出，移除后恢复退出 0；根 `preverify` 真实脚本钩子与根 `test` 漏 `test:api` 均按 `[R44] package.json` 非零拒绝，恢复后退出 0。完整 `npm run verify` 退出 0，总耗时 98.84 s：API 175 项 172 通过/0 失败/3 Linux 跳过（71.09 s），浏览器 35/35 通过（24.33 s）；较开发自报 API 167 通过/3 跳过新增 QA 5 项 API + 1 项浏览器后为 172 通过/3 跳过与 35 通过，数量一致无回归。未读写真实 Vault/服务；3 个 Linux R32 用例按平台跳过（Linux 实跑与 GitHub Actions 真实运行/分支保护待 Codex 远端核对）；R55 远端失败/修复 PR 两次运行待核；真实 HTTPS/Serve/systemd/test:live/vault-server-check、Q05、Q04、H01 未运行。范围提示：`scripts/check-test-suites.mjs` 不在 Q03 允许清单逐字列举中但为 O2 留待项且仅扩大检查。详见 `tests/evidence-003-q03.md`。 | — |
| `f4d374c31568e73b720ef4cd0b81ce2ed768d440` / `ae1fcc76e4a1adc6eda8442630f0ea9954493cee` | 2026-12-21 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A 第一包 R72/R75/R76/R77/R79/R80 归档子项、回归 | **FAIL（本机）**。`npm ci` 3.43 s、`tests ci` 1.27 s、`verify:quick` 与 `lint` 退出 0；API 223 项 217 通过/3 失败/3 Linux R32 跳过（102.24 s），3 失败为 QA 新建 `tests/archive.qa.test.mjs:724`（D2 登录页 `INPUT TYPE="Password"` 属性名大写绕过 `hasPasswordInput`，实际保存而非 `login_required`）、`:1514`（D1 Vault 保存成功但意图未持久化时中断，重启后 fetch 0 次、`not_queued`，应按 R72/R75 自动补发）、`:1542`（D1b 响应丢失后同 ID 同内容重试返回 200 但 `api.mjs:133` 仅 201 调 `archive.submitMessage`，200 等重复提交未补建任务）；其余 API 用例含开发 `archive.test.mjs` 8/8 与既有套件通过（基线首轮一次 `related.test.mjs` R14 并发波动，隔离 3 次及全量通过，记 O2）。浏览器 50 项 47 通过/3 失败（38.71 s）：QA `archive.qa.browser.cjs` 3/3（慢站约 900ms 轮询并停止、混合重试只抓失败项、手动转存、partial 缺图/省略、本地正文与图片字节、字面标记安全、离线重启双客户端、备份副本、SQLite 无面板）与开发 `archive.browser.cjs` 1/1 通过；失败 D3a `quality.qa.browser.cjs:179` 合成夹具缺 `archive*.mjs`/生产依赖致 `verify:quick` 报 ARCH-00 找不到 `./archive.mjs`，D3b `release.browser.cjs:97,155` 合成仓库只复制 yaml 致 `pack:release` 报缺 `node_modules/@mozilla/readability/package.json`。真实产品 SHA 干净工作树 `pack:release`（files=1372，packageSha256 `13481bc59c9b58a438ac68c51a9706b40ee6bc9a914fd4062b38f8f27440ba81`，manifestSha256 `62bf8b5455036dc80f9f366c4bdd9acae77814e90ddcbbc65d7ebd525d581338`）与 `verify:release`（sqlite/vault/R34/R41）通过，解包归档抽取/发布抽查通过。全程仅临时 Vault 与合成输入、未联网真实公网站点、未访问正式库；POSIX 权限与 3 个 Linux R32 按平台跳过；详见 `tests/evidence-002-archive.md`。 | 待开发修复 D1/D1b、D2、D3a/D3b 后以新产品 SHA 复测 |
| `128678606afae908a88c48fb59d7968e3a9dab11` / `0cb17d33e398d797dfd5e6c98aa5650aafba57de` | 2026-12-21 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A 第一包 R72/R75/R76/R77/R79/R80 归档子项复测、回归 | **PASS（本机；GitHub CI 待核）**。产品 `128678606afae908a88c48fb59d7968e3a9dab11`（父 `f4d374c`，相对差异 9 文件 +318/-39，无新 ARCH/CI/依赖锁定变化）；QA 合并 `8247530`，新增测试提交 `0cb17d3`（原 `ae1fcc7`/`9a36ab7` 保留），独立 API 13/13、浏览器 3/3。`npm ci` 2.13 s、`tests ci` 1.15 s、`verify:quick`/`lint` 退出 0；全量 API 226 项 223 通过/0 失败/3 Linux R32 跳过（98.64 s），浏览器 50 项 50 通过/0 失败（46.39 s）。D1/D1b 关闭：`archive-outbox/` 发布前原子标记（含 messageId、正文+大类哈希、createdAt；目录 0700/文件 0600）启动仅对匹配记录去重补发并清理，拒抓/不明确/无链接/不匹配/缺失/损坏标记不联网不误抓，标记不可写仍正常记事归档；无标记 200 重试补建且重复 200 不重复建任务/抓取（1 条 job、快照不变）、冲突 409、拒抓 200 不联网；慢站/约 900ms 轮询/关停重启/pending/stale/旧 attempt/partial/混合重试/所有权/备份/SQLite 无归档/双客户端离线读取保持通过。D2 关闭：`attributeValue` 属性名大小写不敏感，`TYPE=Password`/`TYPE=PASSWORD`/`TYPE = "Password"` 等均 `login_required`，图片大写 `SRC`/`ALT` 正常。D3a/D3b 关闭：`quality.qa.browser.cjs` 与 `release.browser.cjs` 夹具同步模块与锁文件生产依赖，既有浏览器套件全绿。真实产品 SHA 干净工作树 `pack:release`（files=1372，packageSha256 `968d643cd716a505f26817a47b5294d8a98674be7b1d3b0d6a2298bce7b2dc3b`，manifestSha256 `6b5103369aa14a7738166782b27f65fd6fd9d162914f8f30df6bbc73a6627972`）与 `verify:release`（sqlite/vault/R34/R41）通过，解包归档/提交标记恢复抽查通过。全程临时 Vault/合成输入，未联网真实公网站点、未访问正式库；POSIX chmod 与 3 个 Linux R32 在 win32 跳过，Windows ACL 继承；轻回应/追问/模型/视频/记忆/导入/部署/H01 不在本包未测；观察 O1/O2/O3 保留非阻断。详见 `tests/evidence-002-archive.md`。 | D1/D1b、D2、D3a/D3b 修复复测通过 |
| `21ed0ad9aa83d769cfd7a9a8fd847f987d5ec126` / `18e252d252283b207f7442ca3970ee1a4e129ad5` | 2026-12-21 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A 按页面分类与原文归档（修订工单 R72/R75/R76/R77/R79/R80 归档子项） | **FAIL（本机）**。产品 `21ed0ad9aa83d769cfd7a9a8fd847f987d5ec126`（父 `f1df4a2`，接续 `436e023` 并合入仅工单 `2083dcf`，相对 `436e023` 19 文件 +2133/-372，无新增 ARCH/CI/权限/依赖锁定变化）；QA 同分支快进至 `21ed0ad`，保留历史回执，新测试 SHA `18e252d`（旧 `archive.qa.test.mjs` 16 项、`archive.qa.browser.cjs` 5 项、helpers/fixtures 更新）。`npm ci` 1.77 s、`tests ci` 1.15 s、`verify:quick` 与 `lint` 退出 0；全量 API 232 项 228 通过/1 失败/3 Linux R32 跳过（97.57 s；首轮并发 esbuild OOM 重跑通过），浏览器 52 项 50 通过/2 失败（49.35 s）。**D4**：带查询或片段的 partial 副本 `POST /archive/retry`/界面重试返回原 partial、不重新抓取、不生成新快照（`archive.qa.test.mjs:2089`、`archive.qa.browser.cjs:432`；根因 `archive_jobs.url` 发布后改写为 display_url，`retryFailed` 以 `link.raw !== job.url` 跳过重置），无查询 URL 的 partial 重试/历史副本/重试失败保留旧副本通过。**D5**：有序列表 `<ol>` 三项被拆成 3 个独立 `<ol>`，编号重置为 1，未保留有序列表语义（`archive.qa.browser.cjs:414`；抽取层每 `<li>` 单块 + 客户端每块单 `<ol>`）。其余通过：独立首页/长目录/工具入口/项目主页书签、og:type=website 教程文章、暂不确定/重定向/登录失败；5 种附言/中文标点/顺序变体分类一致；书签无正文/无配图请求/无快照目录/仅 archive_bookmarks 元数据/可达操作不联网；首次/200 等价重试/崩溃提交标记恢复一致；手动转存与重新判断、历史笔记无标记不自动抓取且手动按规则；结构化引用/表格/代码缩进与重复块/安全 HTTP(S) 链接/懒加载图与图注/作者发布时间；恶意页不执行不额外请求；未存全无查询重试与单图超时保留部分正文；旧 state.sqlite 自动迁移且旧副本可读不回扫；访问/隔离/备份/SQLite 回归通过。真实产品 SHA 干净工作树 `pack:release`（1373 文件，packageSha256 `eb980e26aca1577bfcc1083579e75c60058353e5d2aef7a859c169d4cc352026`，manifestSha256 `dfc6e1a14745275c4efe1170ac049e0cf9027caa2deb547a8e18d613d66b768d`）与 `verify:release` 通过，解包分类/书签/文章副本抽查通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；POSIX chmod 与 3 Linux R32 按平台跳过、Windows ACL 继承；轻回应/模型/视频/记忆/导入/部署/H01 不在本包未测；观察 O1–O5 见证据。 | 待开发修复 D4/D5 后以新产品 SHA 复测 |
| `628a0bab8afaeb93cc515154570d3a6e325c1795` / `18e252d252283b207f7442ca3970ee1a4e129ad5` | 2026-12-21 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A D4/D5 修复复测（R72/R75/R76/R77/R79/R80 归档子项，页面分类与原文归档） | **PASS（本机；GitHub CI 待核）**。产品 `628a0bab8afaeb93cc515154570d3a6e325c1795`（父 `347e517` 直接接续 QA 回执，相对父提交 5 文件 +51/-20：`archive-store.mjs` 新增 `url_hash` 列/旧库 ALTER/入队重置写原 URL 哈希；`archive.mjs` `sourceMatchesJob` 按 `url_hash` 核对并兼容旧库回退、manifest/书签 `source.urlHash` 用当前原链接；`client/app.js` 合并连续同 `ordered` 列表块；开发用例含查询/片段 partial 与 3 项有序列表断言；未改 QA 用例/fixtures/回执，无新 ARCH/CI/依赖锁定变化）。QA 同分支快进 `347e517→628a0bab`，测试 SHA 保持 `18e252d`。`npm ci` 2.27 s、`tests ci` 1.24 s、`verify:quick` 与 `lint` 退出 0；QA 独立 API 16/16、浏览器 5/5（上轮失败用例 `archive.qa.test.mjs:2089`、`archive.qa.browser.cjs:414,432` 均转通过）；全量 API 232 项 229 通过/0 失败/3 Linux R32 跳过（100.99 s；首轮一次 `archive.test.mjs` 进程挂起，单跑 11/11 与重跑通过记 O6），浏览器 52 项 52 通过/0 失败（48.81 s）。D4 关闭：带查询/片段 partial 重试 pending→重抓→新快照，旧快照按原 id 200；额外探测首轮 503 failed 保留 previousSnapshotId 后二次重试 saved（attempt 3）、仅片段重试通过、旧库 `url_hash=NULL` 回退重试通过；发布后 url 仍 display_url、url_hash=原始链接 SHA-256。D5 关闭：有序列表渲染为 1 个 `<ol>` 含 3 个 `li`「第一步：读取原文/第二步：保留结构/第三步：保存副本」，编号 1/2/3；其余分类/标注无关/书签/暂不确定/手动与重新判断/历史笔记/结构化正文/恶意页/旧库迁移/备份/SQLite 回归全部通过。真实产品 SHA 干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `148be15e1e70b8b926f674f0aa54982687ad9fe551a4e4df8168bb2097246391`，manifestSha256 `abb21f2f5988fd3bb10508e4948aa52bf6ff579abaf07018ddd76b40ae4892a1`）与 `verify:release`（sqlite/vault/R34/R41）通过；解包产物带查询 partial 重试 pending→saved、新快照 200、旧快照 partial 200 抽查通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；轻回应/模型/视频/记忆/导入/部署/H01 不在本包未测；观察 O1–O7 见证据。 | D4/D5 修复复测通过 |
| `413958ad1021a18c3159fe439269ac7a7d29c529` / `27281a89de70cdb20ff2856954515ddea45296b1` | 2026-12-22 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A Q06 复核退回三项修复复测（R72/R75/R76/R77/R79/R80 归档子项） | **FAIL（本机）**。产品 `413958ad1021a18c3159fe439269ac7a7d29c529`（父 `1f5b509` 即上一轮 QA 回执，相对差异 9 文件 +564/-19：`README.md`、`api.mjs`、`archive-classify.mjs`、`archive-extract.mjs`、`archive.mjs`、`client/app.js`、`client/style.css`、`tests/archive.browser.cjs`、`tests/archive.test.mjs`；无新增 ARCH/CI/权限/依赖锁定变化，未改 QA 文件）。QA 同分支 `qa/002-archive` 快进 `1f5b509→413958ad`，新增独立反例测试提交 `27281a8`（API 21 项、浏览器 8 项及 helpers fixtures/routes），本回执单独提交。`npm ci`/`tests ci` 通过，`verify:quick` 与 `lint` 退出 0。**D6**：带作者/日期/4 段连续正文/唯一 `<article>`/无代码块/无 `og:type=article` 的单篇文章，文末含 4 条「相关阅读」标题+摘要对（`<h3><a>…</a></h3><p>摘要…</p>`）被判为 `bookmark`、`blocks=undefined`，应为 `article` 并保留正文；加 `og:type=article` 或代码块则判 `article`；根因 `findRepeatedTitleSummaryPairs` 扫描进 related 区块，`decidePageKind` 的 `repeatedPairEntry`（≥4 对/覆盖率≥50%/无文章 JSON-LD 与 og:article/无代码块）提前返回 bookmark，忽略作者/日期/唯一 article/段落连续性；`archive.qa.test.mjs` 用例失败。修复 ② CodeMirror 块行保真通过：4 个代码块（重复 CodeMirror 两次、普通 pre、实体+script 安全文本）逐字保留 4 空格/制表/空行/行内 token/重复独立，实体为纯文本、script 不执行，API 快照与浏览器 DOM 一致。修复 ③ 逐条重试与旧快照入口通过：A(partial)/B(failed)/C(saved)/D(bookmark) 仅重试 B 时只抓 B（计数 1/2/1/1），非法/越界 `linkIndex` 均 400 不退化为全部，已保存/书签为空操作，只重试 A 生成新快照且旧快照 200，缺省 `linkIndex` 兼容重试全部；失败/转书签/暂不确定均保留 `previousSnapshotId` 等字段与旧快照/图片，最新状态不伪装已保存，跨账户 404，重启离线可读且不联网，外部编辑后旧入口消失且旧快照 404；浏览器重试发送 `{revision,linkIndex}`，显示「上次保存的正文仍可打开（未存全） · 保存于 …」与「打开上一次副本」且重启后仍可打开。① 非固定路径 `/updates/` 结构目录与含代码对照通过，但 D6 阻断结构分类整体通过。独立 QA API 21 项 20 通过/1 失败（D6）、浏览器 8/8 通过；全量 API 239 项 235 通过/1 失败（D6）/3 Linux R32 跳过（251.42 s；首轮另有既有慢站用例环境时序失败，单跑 202 ms 通过后重跑仅余 D6），全量浏览器 55 项 54 通过/1 失败（既有 `supplement.browser.cjs` R09 的 21 MiB `setFiles` 5 s 超时；30 s 探针 5.96 s 完成且提示正确，15 s 超时临时副本通过，记 O8 环境时序）。真实产品 SHA 干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `3d1cdc7ac2b84fef896de87b91a0ac0ba674d5d3d8136b5456c8bbb912251535`，manifestSha256 `54138d9c3e639bdb88140af8f8385b9e1efcfa47fb96f88fb9513bcd0de67dd8`）与 `verify:release`（sqlite/vault/R34/R41）通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；PR #19 保持 Draft，FAIL 未更新正文。详见 `tests/evidence-002-archive.md`。 | 待开发修复 D6 后以新产品 SHA 复测 |
| `5ccf6c3b3a5de317d3b6b2fe1e877598b626c463` / `da152a7630692a4fdbe539084c13c4217c35d368` | 2026-12-22 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A D6 修复复测（R72/R75/R76/R77/R79/R80 归档子项） | **FAIL（本机）**。产品 `5ccf6c3b3a5de317d3b6b2fe1e877598b626c463`（父 `dd8fce4`，仅 2 文件 +40/-4：`archive-classify.mjs` 辅助容器跳过/强文章身份、`tests/archive.test.mjs` D6 变体；未改 QA/ARCH/CI/依赖）。QA 同分支 `qa/002-archive` 快进 `dd8fce4→5ccf6c3`，新增独立反例测试提交 `da152a7`（API 24 项，浏览器 8 项不变），本回执单独提交。D6 原始反例已关闭：带作者日期/唯一 article/4 段正文/文末 `section.related` 4 组配对返回 article 且保留 4 段正文、不混入相关阅读标题；aside、role=complementary、class=sidebar、class/id=related-posts、无作者唯一 article+2 段正文+section.related 对照通过，`/updates/` 目录正例仍 bookmark。但发现两项阻断缺陷：**D7a** 单篇文章文末推荐阅读容器 `class="recommended-posts"`（或 `id` 同名）时虽判 article，抽取结果仅 9 块推荐列表（相关阅读+4 组相关文章标题/摘要），主文章 4 段正文全部丢失；**D7b** 无正文/代码/文章元数据的目录页，主列表使用 `<section class="related">` 6 组标题+摘要对，或带站点 `<meta name="author">` + 每卡 `<time>` 摘要 `<p>`（6 组配对），均被判 article 而非 bookmark（实际 `{"relatedContainer":"article","authorAndCardTime":"article"}`，根因辅助容器直接跳过主列表配对计数，以及 `hasArticleIdentity` 将站点作者+首卡时间+卡片摘要 p 误作强文章身份）。修复 ②/③ 及上一轮 21 项保持通过。`npm ci`/`tests ci` 通过，`verify:quick`/`lint` 退出 0；独立 QA API 24 项 22 通过/2 失败（D7a/D7b），浏览器 8/8；全量 API 242 项 237 通过/2 失败（D7a/D7b）/3 Linux R32 跳过（134.77 s），全量浏览器 55 项 54 通过/1 失败（既有 `supplement.browser.cjs` R09 的 21 MiB `setFiles` 5 s 环境时序超时，O8 未变，非产品回归，74.97 s）。真实产品 SHA 干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `c4be0fccb7a819e3ed8734e1b08691e70cde4a05d7a4b65a6ef6776107306750`，manifestSha256 `ae5a7f8b2808283f1c31fdaa9e0099f817a86cfe0de5d78542e5235b68a63ee9`）与 `verify:release`（sqlite/vault/R34/R41）通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；PR #19 保持 Draft，FAIL 仅评论未更新正文。详见 `tests/evidence-002-archive.md`。 | 待开发修复 D7a/D7b 后以新产品 SHA 复测 |
| `6a120cf219ff0f6577f61e5c0c4182ebccc43367` / `e318e42838d67e8ec4e83ab64cf140dcf1d05ed5` | 2026-12-22 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A D7a/D7b 修复复测（R72/R75/R76/R77/R79/R80 归档子项） | **FAIL（本机）**。产品 `6a120cf219ff0f6577f61e5c0c4182ebccc43367`（父 `f0ce0f3`，相对差异 3 文件 +133/-23：`archive-classify.mjs` 辅助区/上下文感知配对/主正文段与文章身份、`archive-extract.mjs` 抽取前 `removeAuxiliarySections`、`tests/archive.test.mjs`；未改 QA/ARCH/CI/依赖）。QA 同分支 `qa/002-archive` 快进 `f0ce0f3→6a120cf`，新增独立反例测试提交 `e318e42`（API 26 项，浏览器 8 项不变），本回执单独提交。上一轮 D7a/D7b 已关闭：`recommended-posts`（class/id）与 D6 `section.related` 文章返回 article 保留 4 段正文且不混入相关阅读；`/updates-related`、`/updates-author-time` 均 bookmark（blocks/images undefined），`/updates/` 目录正例仍 bookmark；上一轮 24 项 QA API 全部通过。但引入两项新阻断回归：**D8a** 常见布局包装类 `content-sidebar-wrap`/`content-sidebar`/`sidebar-content`/`page-sidebar-content`/`main-sidebar` 包住文章时被辅助区清理连同 `<main>/<article>` 整块删除，`fetchArticlePage` 变为 `uncertain/extraction_unreliable`、正文丢失（加 `og:type=article` 同样复现；`layout-sidebar`/`content-with-sidebar`/`grid-cols-sidebar-content`/`lg:` 对照通过；旧版 `5ccf6c3` 探针对该包装返回 article 5 块，确认本版回归，根因跳过清单未覆盖这些布局类且未保护含 main/article 的 DIV 祖先）；**D8b** 唯一 `<article>` 内 4 组 `<h2><a href="#sN">…</a></h2>` + 正文 `<p>` 的单篇文章（有作者/日期或无作者、无代码/og:type）被判 bookmark、blocks undefined，加 `og:type=article` 或代码块则 article；旧版 `5ccf6c3` 探针有作者版返回 article 9 块，确认回归（配对规则把锚点小标题+正文当目录对，`primaryParagraphCount` 排除配对后正文段落为 0，`hasArticleIdentity` 不再用作者/日期且 article 版要求主正文≥1，`repeatedPairEntry` 提前返回 bookmark）。独立 QA API 26 项 24 通过/2 失败（D8a/D8b），浏览器 8/8（首轮 1 项 `ECONNRESET` 瞬态，定向及全文件重跑与全量 55/55 通过，记 O9）；全量 API 244 项 239 通过/2 失败（D8a/D8b）/3 Linux R32 跳过（179.48 s），全量浏览器 55 项 55 通过/0 失败（87.59 s，本轮 O8 未复现）；`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0。真实产品 SHA 干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `6e9447e8c8374fe9d7b6cf7414cbc3a7003ff1ab61f9e0b04ffe3e2bd1481248`，manifestSha256 `fabf976ebcdc8729e1aae569d83be2a9f89d8ee42cafa4a51aa690d73f98f48d`）与 `verify:release`（sqlite/vault/R34/R41）通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；PR #19 保持 Draft，FAIL 仅评论未更新正文。详见 `tests/evidence-002-archive.md`。 | 待开发修复 D8a/D8b 后以新产品 SHA 复测 |
| `f69022850dabba9b05d3ff74f7bfe80d5fbf8ecc` / `e427dbee0930419acc57b3c3b8adb500ea2c2b89` | 2026-12-22 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A D7 增量修复（高亮代码保护）与 D8a/D8b 复测（R72/R75/R76/R77/R79/R80 归档子项） | **FAIL（本机）**。实际产品分支与工作台最新交接已从送测消息的 `b8df5eb` 推进到 `f69022850dabba9b05d3ff74f7bfe80d5fbf8ecc`（父 `b8df5eb`、再父 `6a120cf`；相对 `6a120cf` 两笔提交 3 文件 +52/-5：`archive-classify.mjs` `NON_AUXILIARY_TAGS`、`archive-extract.mjs` 块级容器清理与 `isProtectedContentContainer`、`tests/archive.test.mjs`；未改 QA/ARCH/CI/依赖），按最新 `f690228` 独立复测。QA 分支原在 `1fae4a7`（含 `e318e42`/`1fae4a7`），已合并 `f690228`（merge `4f4f2bc`，无冲突、保留历史），新增独立增量反例测试提交 `e427dbe`（API 27 项，浏览器 8 项不变），本回执单独提交。增量修复通过：`pre > code` 内 `span.token.comment`/`span.token.keyword` 高亮代码逐字保留 `function run() {\n  // keep this explanation\n  return 1;\n}` 与两空格缩进，正文行内 `<code>inline-token</code>` 保留，含行内 `<code>链接</code>` 的 `recommended-posts` 摘要仍清理且 4 段正文保留；上一轮 **D8a 关闭**：`content-sidebar-wrap`/`content-sidebar`/`sidebar-content`/`page-sidebar-content`/`main-sidebar` 及 4 个布局对照均返回 article 并保留正文（容器含 article/main/h1/pre 不整块删除）。但上一轮 **D8b 仍未关闭**：唯一 `<article>` 内 4 组 `<h2><a href="#sN">…</a></h2>`+正文 `<p>` 的单篇文章（有作者/日期或无作者、无代码/og:type）仍返回 `bookmark`、`blocks=undefined`，`{"sections-author":"bookmark","sections-plain":"bookmark","sections-og":"article","sections-code":"article"}`；`5ccf6c3` 有作者版曾为 article 9 块；根因配对规则把锚点小标题+正文当目录对、`primaryParagraphCount` 排除配对正文得 0、`hasArticleIdentity` 不再用作者/日期且 article 版要求主正文≥1，`f690228` 未触及该逻辑。D7a/D7b/D6/CodeMirror/逐条重试/旧快照入口保持通过。`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0；独立 QA API 27 项 26 通过/1 失败（D8b），QA 浏览器 8/8；全量 API 245 项 241 通过/1 失败（D8b）/3 Linux R32 跳过（170.21 s；首轮另有既有隔离用例动态端口 `bad port` 瞬态，单跑与重跑通过，记 O10），全量浏览器 55 项 54 通过/1 失败（既有 R09 21 MiB `setFiles` 5 s 超时 O8 复现，非产品回归，91.47 s）。真实产品 SHA 干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `ba882f36872b7d241a2a266b50296f942def3ab433deaab2930ad898de5d021a`，manifestSha256 `4f3b166bde1366c21bde427278c4884d0ad1acdf17a919669d3a2ff648f8e77e`）与 `verify:release`（sqlite/vault/R34/R41）通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；PR #19 保持 Draft，FAIL 仅评论未更新正文。详见 `tests/evidence-002-archive.md`。 | 待开发修复 D8b 后以新产品 SHA 复测 |
| `d4ae41315d7622b409565953183bd898b6711950` / `008a3aa48d45646f110868eff62cccfd42e3d073` | 2026-12-22 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A D8a/D8b 修复复测（R72/R75/R76/R77/R79/R80 归档子项，含 b8df5eb/f690228 增量） | **PASS（本机；GitHub CI 待核）**。产品 `d4ae41315d7622b409565953183bd898b6711950`（父 merge `3dc3b98` 已合 QA 测试 `e318e42`/回执 `1fae4a7`，含 `b8df5eb` 高亮代码保护与 `f690228` 推荐区行内 code 清理；相对 `f690228` 仅 2 文件：`archive-classify.mjs` 的 `linkCountOf` 忽略 trim 后以 `#` 开头的同页锚点 href、`tests/archive.test.mjs` 增布局包装与锚点文章对照 +36/-2；未改 QA/ARCH/CI/依赖；产品分支 head `cbe5ce6` 为 `d4ae413` 与 QA `61d9f83` 合并，仅带入 QA 文件）。QA 分支 `qa/002-archive` 由 `61d9f83` 快进至 `cbe5ce6` 同步后新增独立边界反例测试提交 `008a3aa`（API 28 项，浏览器 8 项不变），本回执单独提交。D8a/D8b 均关闭：布局包装 5 类与 4 个布局对照均 article 保留 4 段正文；`sections-author`/`sections-plain`/`sections-og`/`sections-code` 四版锚点小标题文章均 article 保留 4 节正文；新增 `#s1`/`  #s2  `/` #s3`/`#s4 ` 空白/片段锚点边界文章仍 article，`/updates/` 跨页目录仍 bookmark（blocks=undefined）；D7a/D7b/D6、高亮代码 `span.token.comment`/`keyword` 原文与行内 `<code>链接</code>` 推荐摘要清理、CodeMirror、逐条重试、旧快照入口全部保持通过。`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0；独立 QA API 28/28（7.54 s）、浏览器 8/8（46.24 s）；全量 API 246 项 243 通过/0 失败/3 Linux R32 跳过（112.32 s）；全量浏览器 55 项 55 通过/0 失败/0 跳过（61.13 s，O8 本轮未复现）；产品干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `56fddb39eceda22d14aab0313e72d6dd266c2a5750783a5e7a726b43bbec17ec`，manifestSha256 `b2168d3359e9de32599e2a9ebb38d5cbb7b5bd83e8461fe4fa4b148738faef14`，revision `d4ae413`）与 `verify:release`（sqlite/vault/R34/R41）通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；轻回应/追问、模型/视频/记忆/历史导入/部署/H01 不在本包；O1–O10 非阻断保留；PR #19 保持 Draft，正文更新为最新产品/测试/回执 SHA 与范围结果，未 ready/合并/部署。详见 `tests/evidence-002-archive.md`。 | D8a/D8b 修复复测通过 |
| `cbe5ce6e55315c3b760d7d8abd5a2cc538b812dc` / `008a3aa48d45646f110868eff62cccfd42e3d073` | 2026-12-22 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 390×844 与 1280×800（Playwright 1.65.1） | 002-A D8b 修复并合入 QA 最新测试/回执复测（R72/R75/R76/R77/R79/R80 归档子项） | **PASS（本机；GitHub CI 待核）**。产品 `cbe5ce6e55315c3b760d7d8abd5a2cc538b812dc`（merge `d4ae413` 与 QA `61d9f83`；相对 `d4ae413` 仅带入 QA 文件；产品代码含 `d4ae413` 的 `linkCountOf` 忽略 `#` 锚点、D8a 布局保护、`b8df5eb` 高亮代码保护、`f690228` 推荐区行内 code 清理；未改 QA/ARCH/CI/依赖；复测时 `claude/002-archive` 工作区实际快进到 `b78ce96`，产品代码与 `cbe5ce6` 相同）。QA 分支当前 `b78ce96`；测试 SHA `008a3aa`（`cbe5ce6` 基础上新增空白/片段锚点边界反例，API 28 项，浏览器 8 项不变），本回执单独提交。复测通过：D8b `sections-author/plain/og/code` 均 article 保留 4 节正文；新增 `#s1`/`  #s2  `/` #s3`/`#s4 ` 锚点边界文章仍 article，`/updates/` 跨页目录仍 bookmark；D8a 5 类布局包装与 4 对照均 article 保留 4 段正文；高亮代码 token.comment/keyword 两空格注释逐字保留、推荐摘要行内 `<code>链接</code>` 清理；D7a/D7b/D6、CodeMirror、逐条重试、旧快照入口全部保持通过。当前 HEAD `b78ce96` 复跑 `verify:quick`/`lint` 退出 0、QA API 28/28（6.75 s）；同一 `cbe5ce6` + 测试 `008a3aa` 树全量 API 246 项 243 通过/0 失败/3 Linux R32 跳过（112.32 s），全量浏览器 55 项 55 通过/0 失败/0 跳过（61.13 s，O8 未复现）；`cbe5ce6` 干净 detached 工作树 `pack:release`（1373 文件，packageSha256 `f257e6d6d779c5c6affb0b1b029d5982cb757357b0f093173dafbc010a1b66c3`，manifestSha256 `12a32bc00ae277f41b91b6ecdb5f656d3b66610a78bd8539470ffb61d2a9c605`，revision `cbe5ce6`）与 `verify:release`（sqlite/vault/R34/R41）通过。仅临时 Vault/合成输入，未联网真实公网、未访问正式库；3 Linux R32/POSIX chmod/Windows ACL 跳过；轻回应/追问、模型/视频/记忆/历史导入/部署/H01 不在本包；O1–O10 非阻断保留；PR #19 保持 Draft，正文更新为最新产品/测试/回执 SHA 与范围结果，未 ready/合并/部署。详见 `tests/evidence-002-archive.md`。 | D8b 修复与 QA 合并树复测通过 |
| 9fa3000acd1796415eacc2aa6526b856c45bbdd / 908d86baffb7dabc2e723cba18d4d24005f7e49 | 2026-12-23 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 158.0.4370.61（Playwright 1.65.1），FFmpeg 9.0.2 | 002-A 第二包 视频直链归档（R72/R75/R76/R78/R79/R80/R83 视频子项） | **FAIL（本机；GitHub Actions 未运行）**。产品 9fa3000acd1796415eacc2aa6526b856c45bbdd（分支 claude/002-archive，父 &77142，干净；15 文件 +1593/-105，新增 rchive-video.mjs，未改 ARCH/CI/权限/依赖锁定）。QA 同一分支 qa/002-archive 从 c5359ea 快进至产品 SHA，测试 SHA 908d86（新增 	ests/archive-video.qa.test.mjs 15 项、	ests/archive-video.qa.browser.cjs 4 项、	ests/helpers/archive-qa-video.mjs，扩展 QA 夹具/发现清单），回执单独提交。**D9（阻断）**：慢视频是唯一活动任务时，后续新消息中的文章/链接任务一直 pending，直到慢视频完成（rchive-video.qa.test.mjs:1022 复现；预期慢视频仍 unning 时后续文章应自动完成，实际 2s 后仍 pending；根因 rchive.mjs unLoop 等待 Promise.race(activeJobs)，scheduleLoop 仅置 loopWanted 不唤醒循环）。**其余通过**：真实 FFmpeg 红/蓝 H.264+AAC 与无音轨保存摘要/字节/元数据一致；断源重启后全新 Edge 会话从搜索进入原消息实际解码 320×240、0.15s 红帧/2.2s 蓝帧、拖动前进、HTTP 字节解码 440Hz AAC、无音轨标明、零回源；真实 local.mjs HTTP 200/HEAD/206/416 与断开释放句柄；同条混发回执不阻塞且文章/书签先完成、两路慢视频暂存校验串行、重复提交与发布后重启不重复下载、下载/校验/发布前残留中断恢复清理、来源改写删除迟到 stale、旧 attempt superseded、历史笔记不自动下载与手动重新判断、单条重试只抓目标且失败保留旧副本、来源改写旧版本 404；元数据仅元信息，GET/HEAD/206/416 字节响应头、多段/非法 Range 忽略 200，跨账户/异常/无能力统一 404 不泄露；无后缀/通用二进制/缺失类型、HTML .mp4 走首包、伪装格式与跳转非公网拒绝、附言变体不变、旧清单/旧状态库迁移不回扫；声明/缺失超限、长度不符、停顿/整体/校验超时、磁盘/空间、工具缺失、真实截断/非H264/MP3/封面/纯音频/过长/探测超时均不误报成功，单条重试转成功；备份恢复断源与交付包解包断源播放+首包图文；pack:release（1374 文件，packageSha256 c40455ec20ed4c1316d499cd50a7bc62bed42ed16db0affc4762036b4b8fe1fc，manifestSha256 0d3803a0819a5a8f031f2d6b3ea4ffd665a2dbef545425199a105575830b8aa，revision 9fa300）与 erify:release（sqlite/vault/R34/R41）通过（送测自报包摘要不同，记 O-V1）。pm ci/	ests ci、erify:quick/lint 退出 0；QA 新 API 15 项 14 通过/1 失败（D9，10.53s）、浏览器 4/4（20.27s）；全量 API 263 项 259 通过/1 失败（D9）/3 Linux R32 跳过（118.53s），全量浏览器 59/59（60.45s）。仅临时 Vault/合成样例，未联网真实公网、未访问正式库、未部署；真机未跑单列（H01 与第二包手机真机播放/拖动/音频外放未操作），真实公网视频站点/HLS/DASH/转码/平台解析/线上 CI 未测，3 Linux R32/POSIX chmod/ACL 未在本机运行。失败按流程未开 PR、未合并。详见 	ests/evidence-002-archive-video.md。 | 待开发修复 D9 后以新产品 SHA 复测 |
| `ef64b963bc8ef2a8269ce64264cf4c3430c438e5` / `3908d86baffb7dabc2e723cba18d4d24005f7e49` | 2026-12-23 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 158.0.4370.61（Playwright 1.65.1），FFmpeg 9.0.2 | 002-A 第二包 D9 修复复测（R72/R75/R76/R78/R79/R80/R83 视频子项、回归） | **PASS（本机；GitHub Actions 待核）**。产品 `ef64b963bc8ef2a8269ce64264cf4c3430c438e5`（分支 `claude/002-archive`，父 `39fa300`，干净；仅 `archive.mjs` 的 `loopWake/wakeLoop` 唤醒器与 `runLoop` 竞速唤醒及 `tests/archive.test.mjs` 新增回归 +79/-3，未改 ARCH/CI/权限/依赖/打包）。QA 原分支 `qa/002-archive` 合并产品为 `ec53d2d8b472bc312c31f31a64393810eea10e9f`（保留测试 `3908d86` 与首轮回执 `01cc031`），测试 SHA 保持 `3908d86`，回执单独提交。**D9 关闭**：独立复现用例从 2s 超时失败转为 1/1 通过（749 ms，慢视频 512 字节后保持不结束，后续纯文字消息立即 201 落盘，后续文章在慢视频仍 running 时自动 saved），开发新增回归 `archive.test.mjs` 16/16。其余复核通过：真实 FFmpeg 音画/无音轨校验、断源重启全新 Edge 搜索进入实际解码红/蓝帧拖动、无音轨标记、零回源、真实 `local.mjs` HTTP 200/HEAD/206/416 与断开释放、元数据/隔离/异常 404 不泄露、分流/伪装/跳转/附言/旧库迁移、混发/并发串行/中断恢复/迟到/旧 attempt/历史笔记/单条重试/旧副本、失败与工具缺失不误报、备份恢复与 `ef64b96` 交付包解包断源播放及首包图文。`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0；独立 QA 视频 API 15/15（8.18 s），独立 `archive.test.mjs` 16/16（4.93 s）；全量 API 264 项 **261 通过 / 0 失败 / 3 Linux R32 跳过**（119.14 s），全量浏览器 **59/59 通过 / 0 失败 / 0 跳过**（61.74 s）；产品 `ef64b96` 干净 detached `pack:release`（1374 文件，packageSha256 `37def0a4429986fb5f4eb95144cf9303e5d60b597e53bd398b378e5f941dbc7f`，manifestSha256 `071978dbd5f3bc4f6938467171fa624a09eb825133ab7b34a8c44eb830f37a69`，revision `ef64b96`）与 `verify:release`（sqlite/vault/R34/R41）通过，解包含 `archive-video.mjs`、无媒体与本机工具路径。仅临时 Vault/合成样例，未联网真实公网、未访问正式库、未部署；真机未跑单列（H01 与第二包手机真机播放/拖动/音频外放未操作，模拟视口不能代签），真实公网视频站点/HLS/DASH/转码/平台解析、线上 CI、3 Linux R32/POSIX 权限未测；O-V1 打包摘要行尾差异由开发解释关闭，O-V2 保留非阻断。详见 `tests/evidence-002-archive-video.md` 与 `tests/README.md` 新节。 | D9 关闭，复测通过；交送测方/Codex 审查草稿 PR 与 GitHub Actions |
| `4f2b3e50bb68e07ba16316902417e9088a538400` / `5b74345e02dec515ef611a689e356c4f911bc676` | 2026-12-23 / Orca / 本机 Windows 11，Node v26.13.1，npm 12.2.3，Edge 158.0.4370.61（Playwright 1.65.1），FFmpeg 9.0.2 | 002-A 第二包 PR #20 复核修复复测（R72/R75/R76/R78/R79/R80/R83 视频子项、全量回归） | **PASS（本机；GitHub Actions 待核）**。产品 `4f2b3e50bb68e07ba16316902417e9088a538400`（分支 `claude/002-archive`，父 `cc22ba1`，其父为 QA 回执 `957b5e6`；干净；相对父仅 `archive.mjs`、`archive-store.mjs`、`tests/archive.test.mjs` +381/-53，未改 ARCH/CI/权限/依赖/打包/客户端/API）。QA 同一 `qa/002-archive` 从 `957b5e6` 快进至产品 SHA，新增独立两项回归后测试 SHA `5b74345e02dec515ef611a689e356c4f911bc676`，回执单独提交。**独立新增回归均通过**：① 3 条慢视频（1 活动+2 等待）暂停时文章立即落盘并在视频仍 running 时 saved（快照/配图可读）、各视频仅请求/发布 1 次、校验并发 1；5 条积压仅 3 条连接且第 4/5 条 pending 零请求，满额新视频探测中止回 pending、释放后全部保存；3 条等待中关闭全部响应中止/暂存清理/回 pending 重启全部保存一次；parked/活动超时均 timeout 且清理；② `freeDiskBytes` 模拟 64 MiB 预留 + 1024 B，16,671 B 视频按 512 B 分块带/不带 `Content-Length` 均 `storage_full`、暂存清理、旧副本保持可读；恢复空间为 64 MiB + 16,671 B 后两条重试成功且字节一致（预算不重复计入）、旧副本 ID/字节不变。**真实 FFmpeg 用例区分**：本机配置 FFmpeg 9.0.2 时 QA API 17/17（3 项真实 FFmpeg/真实媒体用例实际执行通过），全量浏览器 59/59（QA 视频浏览器 4 项含 3 项真实媒体执行，交付包用例用 `4f2b3e5` 解包目录）；本机取消 `JOURNAL_FFMPEG` 且 PATH 无 ffmpeg 模拟 CI：QA API 14/14、浏览器 1/1（3+3 项真实媒体用例未注册且 0 跳过，工具缺失由确定性 `video_tool_unavailable` 覆盖）；实际 GitHub Actions 待核，预计 Linux 无 FFmpeg API 265 项、浏览器 56 项，不得以本机总数代替。其余保持通过：D9 回归、R78 音画/无音轨与真实播放拖动零回源、local.mjs HTTP 200/HEAD/206/416 与断开释放、R76/R79 404 不泄露/分流/伪装/跳转/附言/旧库迁移、失败与重试/旧副本、备份恢复与交付包断源播放及首包图文。`npm ci`/`tests ci`、`verify:quick`/`lint` 退出 0；独立 `archive.test.mjs` 18/18（5.31 s）；全量 API 268 项 **265 通过 / 0 失败 / 3 Linux R32 跳过**（126.67 s），全量浏览器 **59/59**（66.77 s）；产品 `4f2b3e5` 干净 detached `pack:release` 1374 文件（packageSha256 `6023efd60cf1ef1ab1a335abd08e6846370729db8b0d4d19297daaf116d5e6cf`，manifestSha256 `2df458c1b6cd6c6cb8dd625ef077dfa12218159b4220ed185695a6f0123d8187`，revision `4f2b3e5`）与 `verify:release`（sqlite/vault/R34/R41）通过，解包含 `archive-video.mjs`、无媒体与本机工具路径。仅临时 Vault/合成样例，未联网真实公网、未访问正式库、未安装软件、未改全局配置、未部署；真机未跑单列（H01 与第二包手机真机播放/拖动/音频外放未操作，模拟视口不能代签），真实公网视频站点/HLS/DASH/多档选档/平台解析/转码、线上 CI、3 Linux R32/POSIX 权限未测；O-V1 关闭、O-V2 保留，O-R3-1（重启后历史 pending 文章与 3 条 pending 慢视频同时恢复时文章等容量释放）为非阻断观察。原草稿 PR #20 更新正文保持 Draft、未新建 PR/未转 ready/未合并。详见 `tests/evidence-002-archive-video.md` 与 `tests/README.md` 新节。 | 两项复核修复与独立回归通过；交送测方/Codex 复核并核对 GitHub Actions |
