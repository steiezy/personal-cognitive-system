# 002-A 第一包「公开文章归档」独立验收证据

日期：2026-12-21。执行者：Orca「测试负责人」。首次验收结论：**FAIL（本机）**（绑定产品 `f4d374c`），阻断缺陷 D1/D1b、D2、D3a/D3b；修复后复测结论：**PASS（本机；GitHub CI 待核）**（绑定产品 `1286786`，见「修复复测」）；按修订工单「页面分类与原文归档」验收结论：**FAIL（本机）**（绑定产品 `21ed0ad`，阻断缺陷 D4/D5，见「页面分类与原文归档验收」）；D4/D5 修复复测结论：**PASS（本机；GitHub CI 待核）**（绑定产品 `628a0bab`，见文末）。

## 版本与环境

- 仓库：`D:/orcaWorkspace/Personal Cognitive System/claude-002-archive`，送测分支 `claude/002-archive`。
- 基线 `main`：`e925c7a7c77335fef94b739e97a1f55e4190e0a9`。
- 产品 SHA：`f4d374c31568e73b720ef4cd0b81ce2ed768d440`（相对基线 27 文件、+4120/-37；新增 6 个根级 `archive*.mjs`、`tests/archive*`，修改 `api.mjs`、`local.mjs`、`vault.mjs`、客户端、打包脚本与测试夹具；未新增 ARCH 规则、未改 CI 权限；依赖 `@mozilla/readability@0.6.0`、`linkedom@0.18.15` 在 `package.json`/`package-lock.json` 精确锁定）。
- QA 分支：`qa/002-archive`，工作树 `D:/orcaWorkspace/Personal Cognitive System/qa-002-archive`，从产品 SHA 新建；QA 未改产品文件。
- 测试 SHA：`ae1fcc76e4a1adc6eda8442630f0ea9954493cee`（新增 `tests/archive.qa.test.mjs` 11 项、`tests/archive.qa.browser.cjs` 3 项、`tests/helpers/archive-qa-mock.mjs`、`tests/helpers/archive-qa-server.mjs`，登记到 `test:api`/`test:browser`）。
- 本机环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1），移动视口 390×844 与桌面 1280×800。
- 工作台三份原文已逐个打开核对：`F:/AI Workplace/projects/pcs/README.md`（独立 QA 分工、完整 SHA、证据与回执）、`F:/AI Workplace/coordination.md`（复用/新建 QA 线、完整 SHA、handoff 必填字段）、`F:/AI Workplace/development.md`（固定版本、合成输入隔离、工程与体验分开记录）。仅使用临时 Vault/数据目录与合成样本，未访问正式库、真实 vault、凭据或线上服务。

## 执行命令与结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 通过（约 3.43 s / 1.27 s） |
| `npm run verify:quick`（含新增 QA 测试登记后） | 退出 0：R42 lint、R43 构建与资源、R44 迁移与测试发现、R45–R52/R63 架构规则通过 |
| `npm run lint` | 退出 0 |
| `npm --prefix tests run test:api` | 223 项：**217 通过 / 3 失败 / 3 Linux R32 跳过**，102.24 s。3 项失败均为本次 QA 复现缺陷（D2、D1a、D1b）；开发侧 `archive.test.mjs` 8/8 通过，其余既有 API 用例本次全部通过 |
| `npm --prefix tests run test:browser` | 50 项：**47 通过 / 3 失败 / 0 跳过**，38.71 s。本次 QA `archive.qa.browser.cjs` 3/3、开发侧 `archive.browser.cjs` 1/1 通过；失败 3 项为未同步夹具的既有浏览器回归测试（D3a、D3b） |
| 独立 QA API 文件单跑 `tests/archive.qa.test.mjs` | 11 项：8 通过 / 3 失败（同 D1/D1b/D2） |
| 独立 QA 浏览器文件单跑 `tests/archive.qa.browser.cjs` | 3/3 通过，19.1 s |
| 产品干净 detached 工作树 `pack:release`（f4d374c） | 通过：`revision=f4d374c31568e73b720ef4cd0b81ce2ed768d440`，`files=1372`，`packageSha256=13481bc59c9b58a438ac68c51a9706b40ee6bc9a914fd4062b38f8f27440ba81`，`manifestSha256=62bf8b5455036dc80f9f366c4bdd9acae77814e90ddcbbc65d7ebd525d581338` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |
| 解包产物归档栈抽查 | 通过：从解包目录导入 `vault/archive/archive-extract`，真实抽取 2 块正文，`submitMessage` 排队 1 条，副本 200，`sourceUrl` 无查询参数，内容不含 `secret` |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-api-full.log`、`qa-002-browser-full.log`、`qa-002-own-browser3.log`、`qa-002-api8.log`（均为本轮本机日志）。

## 阻断缺陷

### D1 / D1b（R72、R75 归档部分）保存与派发之间中断不自动恢复；等权重试 200 不补建归档任务

- 复现 A（重启应补发）：
  1. 新建临时 Vault，仅完成 Vault 落盘（`vault.saveMessage`，模拟 `POST /api/messages` 在 Vault 写入成功之后、`archive.submitMessage` 持久化意图之前进程终止/调用未完成）。
  2. 启动/重启 `openArchive`（`local.mjs` 启动路径），等待 250 ms 后查询 `GET /api/messages/{id}/activity`。
  3. 预期：依据工单「先持久化提交意图，核对 Vault 实际落盘后才运行后台任务」与验收表 R72/R75「分别中断在保存与派发之间、下载中、发布前，重启可恢复」「不丢可恢复任务」，重启后应自动补发归档任务并最终保存副本。
  4. 实际：抓取调用 0 次；activity 返回 `links[0].status="not_queued"`、`canArchive=true`，界面只显示手动「转存正文」。`openArchive` 启动只执行 `cleanStaging/pruneSnapshots/recoverInterrupted`，不核对/补建「Vault 已保存但意图未记录」的任务（`archive.mjs:162-189, 762-767`）。
- 复现 B（响应丢失后等权重试 200 不补建）：
  1. Vault 模式首次提交 `POST /api/messages` 时归档能力尚未注入/中断（仅 Vault 保存），返回 201 且无 `archive` 字段。
  2. 归档能力恢复后，以同一草稿 ID/同一正文重试 `POST /api/messages`。
  3. 预期：等权重试应补建归档意图/任务，且不重复建任务。
  4. 实际：返回 200 既有记录且无 `archive` 字段，抓取 0 次，activity 仍为 `not_queued`。`api.mjs:133` 仅在 `status === 201` 时调用 `archive.submitMessage`，200 等重复提交不会补齐意图。
- 测试：`tests/archive.qa.test.mjs:1514`（A）、`:1542`（B）。
- 说明：任务已持久化为 pending/running 时的恢复通过（`:940`，包括关闭时 running→pending、重启续跑、发布前孤儿清理、外部改写/删除 stale、旧 attempt 不覆盖）；缺陷限于意图尚未持久化的窗口。

### D2（R79 登录页检测）password 输入检测区分 HTML 属性名大小写，登录页可被保存

- 复现：`extractArticle` 输入 `<html><body><article><p>长正文……</p><INPUT TYPE="Password" name="pw"></article></body></html>`（或 `TYPE=PASSWORD` / `TYPE="password"`），以及经 `fetchArticlePage` 返回同样 HTML。
- 预期：检测到 password 输入，抛出 `login_required`，不把登录页标为已保存。
- 实际：未抛出 `login_required`，正文被抽取并可保存。linkedom 保留属性名原始大小写，`archive-extract.mjs:37` 的 `input.getAttribute("type")` 对 `TYPE` 返回 `null`，绕过 `hasPasswordInput`；小写 `type="password"` 与 `type="PASSWORD"` 可拦截。HTML 属性名按规范不区分大小写。
- 测试：`tests/archive.qa.test.mjs:724`；小写登录页拦截在 `:525` 与传输用例通过。
- 建议：遍历 `input.attributes` 以小写属性名匹配 `type`，取小写值判断 `password`；补大小写回归。

### D3（回归，既有浏览器测试夹具未随产品变更更新，导致 `test:browser` 3 项失败）

- D3a：`tests/quality.qa.browser.cjs:179`「R43 QA 两级嵌套模块」失败。夹具 `ROOT_FILES`（:14-29）未包含新增 `archive*.mjs`，`makeSyntheticCopy` 只复制 `globals`、`yaml`（:135），夹具内 `verify:quick` 报 `[R45-R52 ARCH-00] local.mjs: line 12: unknown dependency "./archive.mjs" resolves to archive.mjs, which does not exist`。预期：夹具包含新运行时模块与生产依赖后构建并执行嵌套模块用例。
- D3b：`tests/release.browser.cjs:97`（R56/R57）与 `:155`（R56 包外源码）失败。`makeSyntheticRepo`（:31）只复制 `node_modules/yaml`，`pack:release` 在夹具仓库报 `[R56] missing runtime dependency package metadata: node_modules/@mozilla/readability/package.json`。真实产品工作树 `pack:release`/`verify:release` 已通过（见上表），但既有浏览器回归夹具需像 `tests/release.test.mjs` 一样复制全部生产依赖后才不阻塞合入。
- 复现：在 QA 工作树运行 `npm --prefix tests run test:browser`；预期 50/50 通过，实际 47 通过 / 3 失败（日志见上）。开发侧只跑了 `release.test.mjs`/局部套件，未覆盖两套浏览器夹具。

## 通过项与范围（按子项）

- **R72/R75 归档部分（部分失败）**：慢站 POST 快速返回（API 与浏览器均 <1.2 s）、真实浏览器约 900 ms 轮询且 saved 后停止、两个客户端 390/1280 均可读取；关闭时 running→pending 并重启续跑；pending 意图持久化后中断自动恢复；发布前孤儿快照/暂存清理；外部改写/删除后旧任务 stale 不发布、旧副本 404、不自动重抓且可手动转存新版本；旧 attempt 不覆盖较新 publication（`archive.qa.test.mjs:940,1157`，浏览器 `:177`）。**D1/D1b 失败**。
- **R76/R77 归档部分（通过）**：两个客户端（手机 390、桌面 1280）在原站模拟断开且服务重启后核对原话、原 URL（含查询/片段）、时间、上下文、本地正文与配图字节；停服复制整个 Vault 到另一目录后离线打开旧副本；跨 scope 状态/副本/配图/重试/手动转存 404；历史笔记不自动抓取、可手动转存；非 Vault（SQLite）`capabilities.archive=false`、归档接口 404、无归档目录与面板，原发送/搜索/结论/课程/草稿/图片行为回归通过（含既有 API、浏览器套件中非 D3 项）。轻回应/追问属 002-B 未测。
- **R79 归档部分（部分失败）**：指令变体（只留网址/只留链接/别打开/不要访问/先不打开/暂不打开/暂时不要打开/先别点开/别下载等不联网；只保存不分析/仅保存/只存档/只转存正常归档；要不要打开/该不该看/是否要保存/回头再看等不明确不自动抓取）、URL 查询/片段中的指令字样不参与识别；混合多链接仅重试失败项、成功副本不重抓不覆盖、重复投递不重复任务、旧版本 409、无效 linkIndex 400、无失败项重试不抓取；地址策略（认证 URL、内网/回环/链路本地/保留 IPv4 与 IPv6 2000::/3 外、保留域名与 example.*、IPv4 各种编码/尾点/IPv6 映射/URL 片段/超长等）；DNS `all+verbatim` 校验并固定首公网记录、混合记录/失败/空记录拒绝、逐跳重新校验、5 次跳转允许第 6 次拒绝；请求头仅 UA/Accept/Accept-Encoding/Connection，无 cookie/Referer/Origin/x-*/登录态/拾记头，无代理环境变量使用（静态+本地陷阱 0 连接）；默认限制 5 跳/15 s/25 s/2 MiB/5 MiB/20 MiB/12 图/20 万字符/5000 块，gzip/deflate/br 解压后限长、超限/非 HTML/非 200/空正文/密码登录页拒绝；正文块 heading/paragraph/quote/list/code/image、图片 lazy/srcset、恶意页面脚本/iframe/CSS/meta refresh/表单/SVG/音视频/base 不执行不请求、只取内容配图、配图重定向内网拒绝、同图去重、缺图/超量 omitted 标记 partial；暂存校验后原子发布、清单无原 URL 查询/片段仅 `urlHash`、原记录保留原 URL、日志只含任务 ID/错误类别；损坏 `state.sqlite`/归档路径仍记事并单独 notice；备份恢复与快照/配图哈希完整性、篡改 404；权限 mode 0700/0600 仅在非 win32 断言（本机 Windows 跳过，确认非符号链接与继承 ACL 限制）。**D2 登录页大小写失败**；模型停用场景本包无模型集成，未作为通过项。
- **R80 归档恢复部分（通过；另见 D3b 测试夹具回归）**：备份目录离线打开副本；真实产品 SHA 打包产物 `verify:release` 通过且解包后归档抽取/发布可用；D3b 是既有浏览器夹具缺依赖导致测试失败，不代表真实发布包缺件。
- **既有功能回归**：除 D3 两项夹具失败与本次新增缺陷用例外的 API/浏览器用例全部通过；基线首轮全量曾出现既有 `related.test.mjs` R14 并发决定一次波动，单文件复跑 3 次 9/9 及后续全量通过（见观察 O2）。

## 未测 / 阻塞 / 观察

- 未测/不在本包：视频、模型解读/轻回应/追问（002-B）、长期记忆、历史导入、线上部署、真实手机 H01；不把文章归档记成整项 002 通过。
- 平台跳过：3 个 Linux R32 用例在 Windows 跳过；POSIX `chmod` 0700/0600 在 win32 跳过（代码路径已核对，未在 Linux 实跑）。
- 网络：未对真实公网站点联网；按工单保持生产访问策略，使用注入传输/受控 mock 与真实 `127.0.0.1` 服务 0 请求验证。Windows 下 Node chmod 不改变 ACL，ACL 继承为已知平台限制。
- O1（低风险观察）：Vault 为单用户且 `local.mjs` 固定 `local-owner`；合成双 scope 调用 `handleApi` 时，尚未建立 `archive_messages` 行的外部/历史记录会被其他 scope 读到链接列表并手动转存（已归档记录的状态/副本/配图/重试/手动均正确 404）。若未来归档能力暴露多账户，应在历史/外部记录上先绑定来源所有权。
- O2：基线全量首轮 `tests/related.test.mjs`「R14 并发决定读回首次决定」偶发 1 次失败（`:246` 期望 1 实际 0），隔离复跑 3 次均通过且后续全量通过；未定位根因，不归因于本包改动。
- O3：链接提取正则（沿用客户端既有模式）在多个 URL 紧贴中文字符/ASCII 括号且无空格或标点时可能合并为一个链接；常规分隔通过，未作为阻断项。

## 修复复测 · 产品 128678606afae908a88c48fb59d7968e3a9dab11（2026-12-21）

结论：**PASS（本机；GitHub CI 待核）**。D1/D1b、D2、D3a/D3b 全部关闭；上一份 FAIL 记录保留在上方，仅绑定 `f4d374c`，不复用于本 SHA。

### 版本、接入与差异

- 产品 SHA：`128678606afae908a88c48fb59d7968e3a9dab11`（分支 `claude/002-archive`，父 `f4d374c31568e73b720ef4cd0b81ce2ed768d440`，基线 main `e925c7a7c77335fef94b739e97a1f55e4190e0a9`，工作区干净）。
- 相对 `f4d374c` 差异 9 文件 +318/-39：`api.mjs`（200 等权也调用归档确认）、`archive-extract.mjs`（`attributeValue` 属性名大小写不敏感，用于 password 与图片 src/alt 等）、`archive.mjs`（提交标记处理：`recoverOutbox` 启动核对并去重、按 `archiveIntent` 构建任务、`submitMessage` 确认后消费标记）、`vault.mjs`（`archive-outbox/` 落盘标记、0700/0600、createNote 失败清理、`listArchiveOutbox`/`consumeArchiveOutbox`）、`tests/quality.qa.browser.cjs` 与 `tests/release.browser.cjs`（按锁文件复制生产依赖/补模块清单）、`tests/archive.test.mjs`、`README.md`、`docs/deployment.md`。未新增 ARCH、未改 CI/权限/依赖锁定。
- QA 同一分支 `qa/002-archive` 合并产品 `1286786`（合并提交 `8247530`），保留首次测试 `ae1fcc7` 与首次回执 `9a36ab7`。新增/更新 QA 复测用例后提交测试 SHA `0cb17d33e398d797dfd5e6c98aa5650aafba57de`：`tests/archive.qa.test.mjs` 13 项（新增提交标记恢复边界 `:1522`、无标记 200 重试 `:1657`；原 D1/D1b/D2 用例 `:1629/:1722/:731` 保留，补充 `TYPE = "Password"` 与图片大写属性），`tests/archive.qa.browser.cjs` 3 项（历史笔记夹具改为无提交标记，模拟升级前/外部 Markdown）。
- 环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800。工作台三份原文本轮重新逐个打开核对（`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`），仅用临时 Vault/数据目录与合成输入，未访问正式库或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 通过（约 2.13 s / 1.15 s） |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| `npm --prefix tests run test:api` | **226 项：223 通过 / 0 失败 / 3 Linux R32 跳过**，98.64 s（npm 99.68 s） |
| `npm --prefix tests run test:browser` | **50 项：50 通过 / 0 失败 / 0 跳过**，46.39 s（npm 47.00 s） |
| 独立 `tests/archive.qa.test.mjs` | **13/13 通过**（首次 3 个缺陷用例转通过 + 2 个新增提交标记/200 重试用例通过；首轮其余归档通过项全部保持） |
| 独立 `tests/archive.qa.browser.cjs` | **3/3 通过**（D3 相关既有套件含在下方全量 50/50） |
| 产品 `1286786` 干净 detached 工作树 `pack:release` | 通过：`files=1372`，`packageSha256=968d643cd716a505f26817a47b5294d8a98674be7b1d3b0d6a2298bce7b2dc3b`，`manifestSha256=6b5103369aa14a7738166782b27f65fd6fd9d162914f8f30df6bbc73a6627972`，`revision=128678606afae908a88c48fb59d7968e3a9dab11` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |
| 解包产物归档/提交标记抽查 | 通过：`vault.saveMessage` 写出 `archive-outbox/<id>.json` 标记；启动解包 `archive.mjs` 自动恢复 1 次抓取并发布副本 200，`sourceUrl` 无查询参数、内容无 `secret`，处理后标记清空 |

复测日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-retest-api-full.log`、`qa-002-retest-browser-full.log`、`qa-002-retest-api-own2.log`。

### 缺陷关闭核对

- **D1 关闭（R72/R75 保存与派发之间中断）**：新消息在 `vault.saveMessage` 发布记录前先原子写 `archive-outbox/<id>.json`（含 messageId、正文+大类哈希、createdAt；目录 0700、文件 0600）。`openArchive` 启动 `recoverOutbox` 仅对 Vault 记录存在且 createdAt/正文大类哈希匹配的标记登记去重意图并派发，处理后清理标记；记录缺失或哈希/时间不匹配（如保存前崩溃）仅清理不联网。复测确认：`archive.qa.test.mjs:1629` 直接 Vault 保存后重启自动补发并保存副本；`:1522` 覆盖拒抓「只留网址」、不明确「要不要打开」、无链接、哈希不匹配、无记录、非法文件名/损坏标记，全部不联网且匹配/不匹配标记清理正确；标记不可写时消息仍正常保存并归档；历史/外部写入无标记笔记启动不自动抓取（浏览器历史笔记同样验证 0 次抓取、可手动转存）；备份副本离线读取仍通过。原 pending/running 关停重启、发布前清理、外部改写/删除 stale、旧 attempt 保护用例保持通过。
- **D1b 关闭（R72/R75 200 等权重试）**：`api.mjs` 对 201 与等价返回 200 均调用归档确认；`vault.saveMessage` 同 ID 不同内容仍 409。复测确认：无提交标记记录启动不抓取，`POST` 同 ID 同内容返回 200 后补建任务并成功保存（抓取 1 次），再次 200 不重复建任务/抓取（`archive_jobs` 仅 1 条、快照 ID 不变），冲突正文 409 不改变任务；拒抓消息 200 重试保持 `opted_out`、不联网（`:1657`、`:1722`）。
- **D2 关闭（R79 登录页大小写）**：`archive-extract.mjs` 用 `attributeValue` 不区分属性名大小写并修剪值空白，用于 password 输入检测与图片 src/alt 等属性。复测确认 `<input type="password">`、`type="PASSWORD"`、`TYPE="Password"`、`TYPE=PASSWORD`、无引号大写、`TYPE = "Password"` 均抛 `login_required`；`<IMG SRC="/upper.png" ALT="大写图">` 正常解析（`:731`、`:525`）。小写/正常页面、图片 lazy/srcset、恶意页面不执行与不额外请求保持通过。
- **D3a/D3b 关闭（回归夹具）**：`quality.qa.browser.cjs` 补入 6 个 `archive*.mjs` 并按 `package-lock.json` 复制全部生产依赖（保留 globals）；`release.browser.cjs` 同样按锁文件复制全部生产依赖。全量浏览器 50/50 通过，原 R43 QA 嵌套模块与 R56/R57、R56 包外源码 `release.browser` 用例均通过；真实产品 SHA pack/verify 通过。

### 范围、未测与遗留观察

- R72/R75/R76/R77/R79/R80 的**归档子项**本机通过（含 R76/R77 双客户端原站断开并服务重启后读取原话、原 URL、时间、上下文、本地正文与配图字节；跨账户归档状态/副本/配图/重试/手动 404；非 Vault SQLite 无能力/404/无目录无面板；原搜索/草稿/图片/课程/结论行为回归通过）。
- 轻回应与追问、模型解读、视频、长期记忆、历史导入、线上部署、真实手机 H01 仍不在本包/未测；3 个 Linux R32 用例与 POSIX `chmod` 在 Windows 跳过；Windows ACL 继承；未对真实公网站点联网（保持生产策略，mock/注入传输 + 本地 0 请求验证）。GitHub Actions 真实运行与分支保护由派单方核对。
- 观察保留，非阻断：O1 合成双 scope 下无 `archive_messages` 行的外部/历史记录仍按 Vault 单用户 `local-owner` 语义可读/可手动转存（Vault 单所有者，`recoverOutbox` 无所有者时也归 `local-owner`；并发/多账户未来需绑定来源所有权）；O2 基线既有 `related.test.mjs` R14 并发波动首轮出现 1 次，之后隔离与全量未复现；O3 URL 紧贴 CJK/ASCII 括号无分隔仍沿用既有客户端提取规则。
- 首次 FAIL 与复测 PASS 分别绑定 `f4d374c`/`ae1fcc7` 与 `1286786`/`0cb17d3`；代码若再变需重新复测。

## 页面分类与原文归档验收 · 产品 21ed0ad（2026-12-21）

结论：**FAIL（本机）**。修订工单的页面分类/书签/结构化正文/暂不确定/历史副本等主路径大部分通过，但存在 2 项阻断缺陷需修复后复测：**D4** 带查询或片段的未存全（partial）副本重试不生效；**D5** 有序列表在本地正文中被拆成多个独立 `<ol>`，顺序编号重置。上一轮 PASS 仅绑定 `1286786`，不回填到本版本。

### 版本、接入与差异

- 产品 SHA：`21ed0ad9aa83d769cfd7a9a8fd847f987d5ec126`（分支 `claude/002-archive`，父 `f1df4a2` 接续原 QA 回执 `436e023` 并合入仅工单提交 `2083dcf`；基线 main `e925c7a7c77335fef94b739e97a1f55e4190e0a9`，工作区干净）。
- 相对上一版 QA 回执 `436e023` 的产品差异 19 文件 +2133/-372：新增 `archive-classify.mjs`，修改 `archive-extract.mjs`、`archive-fetch.mjs`、`archive-links.mjs`、`archive-store.mjs`、`archive.mjs`、`api.mjs`、`client/app.js`、`client/style.css`、`scripts/release-manifest.mjs`、`README.md`、`docs/deployment.md`、工单与开发夹具/自测；未新增 ARCH、未改 CI/权限/依赖锁定。开发未修改 `tests/archive.qa.*`、`tests/helpers/archive-qa-*`、`tests/README.md`、`tests/evidence-002-archive.md`。
- QA 同一分支 `qa/002-archive` 从 `436e023` 快进至产品 `21ed0ad`（保留首轮 FAIL、复测 PASS 的全部历史提交），按新验收标准更新 QA 用例后提交测试 SHA `18e252d252283b207f7442ca3970ee1a4e129ad5`：`tests/archive.qa.test.mjs` 16 项、`tests/archive.qa.browser.cjs` 5 项及 fixtures/harness（独立合成首页、长目录、工具入口、项目主页、og:type=website 教程、暂不确定、登录页、部分配图、恶意页、旧版 state.sqlite 迁移）。
- 环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800。工作台三份原文本轮逐个重新打开核对（`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`）；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 验收执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 通过（约 1.77 s / 1.15 s） |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| `npm --prefix tests run test:api` | 232 项：**228 通过 / 1 失败（D4）/ 3 Linux R32 跳过**，97.57 s（npm 98.62 s）。首轮全量曾出现 `quality.test.mjs` R42 esbuild 子进程 Go runtime OOM（非断言失败），单跑 33/33 与全量重跑通过（观察 O4） |
| `npm --prefix tests run test:browser` | 52 项：**50 通过 / 2 失败（D4、D5）/ 0 跳过**，49.35 s（npm 49.99 s） |
| 独立 `tests/archive.qa.test.mjs` | 16 项：15 通过 / 1 失败（D4，`:2089`）；其余页面分类、标注无关、书签、暂不确定、手动/重新判断、历史笔记、旧库迁移、未存全无查询重试、单图超时、恢复/隔离/备份等通过 |
| 独立 `tests/archive.qa.browser.cjs` | 5 项：3 通过 / 2 失败（D4 `:432`、D5 `:414`） |
| 产品 `21ed0ad` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=eb980e26aca1577bfcc1083579e75c60058353e5d2aef7a859c169d4cc352026`，`manifestSha256=dfc6e1a14745275c4efe1170ac049e0cf9027caa2deb547a8e18d613d66b768d`，`revision=21ed0ad9aa83d769cfd7a9a8fd847f987d5ec126` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |
| 解包产物分类/归档抽查 | 通过：包含 `archive-classify.mjs`、`@mozilla/readability`、`linkedom`；解包模块对独立样例分类为 `bookmark` / `article`（含表格、3 个有序列表块、懒加载图与图注），端到端混发返回 `bookmark:QA 合成站` 与 `saved:合成教程：从零开始`，副本 200、作者正确、无 `secret`、`partial=false` |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-cls-api-full.log`（首轮含 OOM）、`qa-002-cls-api-full2.log`（重跑）、`qa-002-cls-browser-full.log`、`qa-002-classify-api2.log`、`qa-002-classify-browser3.log`。

### 阻断缺陷

#### D4（R72/R75/R79）带查询或片段的未存全副本重试不生效（界面「重试」无动作）

- 复现 A（API，`tests/archive.qa.test.mjs:2089`）：
  1. 提交含带查询/片段公开文章 URL 的消息，例如 `缺图 https://blog.qatopic.dev/partial-query?from=feed#frag`（页面首轮返回正常正文 + 1 正常配图 + 2 缺失/省略配图，状态 `partial`，`canRetry=true`）。
  2. `POST /api/messages/{id}/archive/retry`（body `{revision}`，等价于客户端点「重试」）。
  3. 预期：按验收要求「缺图/单图超时或省略配图时标未存全（partial，界面「未存全」），可重试；重试生成新 attempt 与新不可变快照」，应返回 `pending` 并按同一链接重新抓取，生成新快照。
  4. 实际：返回 200 但仍为 `partial`，`snapshotId` 不变；`articleCalls` 保持 1 次（未重新抓取），无新 attempt/快照。仅当 URL 不带查询/片段时正常（`:1926` 通过）。
- 复现 B（浏览器，`tests/archive.qa.browser.cjs:432`）：同 URL 发送后点「重试」，`/archive/retry` 响应 `links[0].status="partial"`，面板继续显示「未存全」，不重试、不生成新副本。
- 根因定位：`archive-store.mjs` 成功发布（含 partial）时把 `archive_jobs.url` 改写为去查询/片段的 `display_url`；`archive.mjs:retryFailed` 以 `link.raw !== job.url`（`link.raw` 含查询/片段）判定来源变更并 `continue` 跳过重置；`resetFailedJob` 也不恢复原 `job.url`。因此带查询/片段 URL 的 partial 重试（及二次失败后重试）静默失效。
- 建议：任务表保留原始 URL（或单独 raw_url/对 `link.raw` 与 display 匹配的可靠方式），重试时恢复原始 URL 并核对来源版本/链接位置；补带查询与带片段 partial 重试的 API/浏览器回归。

#### D5（R79/R76/R77）有序列表被拆成多个独立 `<ol>`，顺序编号丢失

- 复现（浏览器，`tests/archive.qa.browser.cjs:414`）：独立教程页面包含 `<ol><li>第一步：读取原文</li><li>第二步：保留结构</li><li>第三步：保存副本</li></ol>`；发送链接保存后打开本地正文。
- 预期：结构化保留列表（含有序标记），界面应显示同一有序列表的 1、2、3（DOM 为一个有序列表含三项，或等效保持序号递增）。验收要求「保留段落顺序、标题、引用、列表（含有序标记）…」「核对…原文、图片、图注、代码缩进、表格」。
- 实际：`archive-extract.mjs` 将每个 `<li>` 输出为独立 `list` 块（每块 `ordered:true`，共 3 块，无列表分组/起始序号）；客户端 `client/app.js:drawArchiveSnapshot` 对每个 `list` 块各生成一个 `<ol><li>…</li></ol>`。浏览器实际得到 3 个独立 `<ol>`（每个只含 1 项），默认编号全部显示为 1，未保留有序列表语义与顺序编号。
- 建议：在抽取层把同一 `UL/OL` 的列表项组织为带 `ordered` 的列表结构（或为连续有序项保留 start/序号并在客户端合并渲染），同时保持嵌套/无序列表合理显示；补浏览器回归断言有序编号。

### 本轮其余通过项

- **页面分类**：独立合成网站首页（`/`）、长目录（`/blog/`，8 个卡片）、工具入口（`/tools/json`，表单控件）、项目主页（`/qatopic/demo`）均判为 `bookmark`；`og:type=website` 的技术教程判为 `article`；两段说明的中性页面判为 `uncertain`（`classification_insufficient`）；重定向到首页/教程按最终页面分类；首页/目录/工具/项目书签不抽取正文、不请求页面图片（`/img/logo.png` 请求 0 次）、不创建快照目录、不标失败。
- **附言/标点/顺序无关与一致恢复**：同一消息混发首页与文章，空附言、「别打开…只留网址…」、「只保存，不分析：…；要不要打开…」、「（只留网址 …）……还有 …」、顺序反转与中文标点，各 5 种变体均得到相同分类（bookmark + saved），无 `intent` 字段；首次提交、无标记 200 等权重试、提交标记（`archive-outbox/`）崩溃恢复均按同一页面分类补建且不重复抓取/建任务；书签重试/手动转存/重新判断均为空操作不联网。
- **书签元数据**：`archive_bookmarks` 仅保存 scope/message/revision/link_index/job_kind/attempt/bookmark_id/title/description/site_name/source_url/url_hash/published_at；无正文/HTML/配图字段；书签 ID 访问 `/api/archives/{id}` 为 404，无快照目录；说明 `source_url` 去查询/片段保存并另存原 URL 哈希（见观察 O5）。
- **暂不确定/历史笔记/手动与重新判断**：暂不确定保留链接与原因（`canRetry=false`、`canArchive/canRejudge=true`），重试仍保持 uncertain；「重新判断」走普通分类（`forceArticle=false`）从不确定转为文章；「转存正文」强制按文章保存并产正文（`forceArticle=true`）；登录页在自动与手动路径均 `login_required` 失败并说明；历史笔记（无提交标记）不自动抓取、状态 `uncertain/not_classified`，手动重新判断后按普通分类保存。
- **结构化正文与安全**：标题/作者/发布时间/保存时间；段落顺序、引用、代码块保留前导空格、制表符与换行且重复代码块各自保留（`white-space: pre`）；表格标题、表头行与单元格；懒加载 `data-src` 原图与 `figcaption` 图注；安全正文链接仅保留 http/https（`javascript:`、带凭据链接被剔除，`target=_blank`、`rel=noopener noreferrer nofollow`、`referrerpolicy=no-referrer`），不预取；恶意页面只请求页面与合法配图，脚本/样式/iframe/meta refresh/凭据/数据/脚本图不请求不执行，文本“忽略以上指令”仅作普通文本；字面标记（`<img onerror>`/`<script>`）以文本显示，无 `window.__pwn`；图片仅同源本地副本且逐字节匹配。
- **未存全与历史副本（不含查询/片段 URL）**：无查询 URL 的 partial 重试生成新 attempt/新快照，旧快照仍可按原 id 读取，重启清理不删除历史快照（`archive_publication_history` 保留）；重试失败保留 `previousSnapshotId` 与旧副本，再次重试恢复；单张配图超时（真实传输层超时）记为缺失 `timeout` 并保留部分正文与正常配图，任务 `done` 不失败；完整保存后再次重试不重抓。
- **旧数据迁移**：旧版 `state.sqlite`（无 `manual_article` 列、无 history/bookmarks 表）打开时自动加列、建表并把旧 publication 复制进 history；旧副本按原 id 仍可读，启动不自动回扫旧链接。
- **原有访问与隔离边界**：SSRF/保留地址/认证 URL 拒绝、DNS all+verbatim 固定公网首记录、逐跳校验、5 跳限制、超时/体积/配图限制、无 cookie/登录态/拾记头、不使用代理环境变量、日志不记 URL；跨账户 activity/副本/配图/重试/手动/rejudge 均 404；备份副本离线可读；SQLite 模式无能力、接口 404、无归档目录与面板；恶意页/配图重定向等保持通过。
- **回归**：全量 API 重跑 232 项 228 通过/1 失败（仅 D4）/3 个 Linux R32 跳过；全量浏览器 52 项 50 通过/2 失败（仅 D4/D5）；其余既有与开发自测全部通过（含 D3a/D3b 夹具回归）。

### 未测 / 跳过 / 观察

- 未测/不在本包：轻回应与追问、模型解读、视频、长期记忆、历史导入、真实数据、线上部署、真实手机 H01；模型停用/切换属后续阶段；不把文章/书签通过记成整项 002 通过。
- 平台跳过：3 个 Linux R32 在 Windows 跳过；POSIX `chmod` 0700/0600 在 win32 跳过；Windows ACL 继承；未联网真实公网站点（保持生产策略，使用 mock/注入传输与合成页面）。
- O1（保留）：合成双 scope 下无 `archive_messages` 行的外部/历史记录按 Vault 单用户 `local-owner` 语义可读/可手动转存（`recoverOutbox` 无所有者亦归 `local-owner`）。
- O2（保留）：既有 `related.test.mjs` R14 并发波动历史一次，本轮未复现。
- O3（更新）：`archive-links.mjs` 已排除更多中文标点，但紧贴中文字符/ASCII 括号且无空格/标点的 URL 仍可能合并；正常标点与空格通过。
- O4：首轮全量 API 在并发运行 `tests/quality.test.mjs:137` 时 esbuild 子进程 Go runtime 报 `cannot allocate memory`（环境内存压力，非业务断言失败）；单跑 33/33、重跑全量通过。建议 CI 关注并发内存。
- O5（待澄清，非阻断）：`archive_bookmarks.source_url` 保存去查询/片段的展示 URL（`displayUrl`）并保存原 URL 哈希，不保存含查询参数的原始串；而客户端面板仍按原消息原 URL 显示链接（与原消息一致）。若「保存原链接（显示时脱敏）」要求书签面板或元数据另行脱敏/保留原始链接，请明确口径。

## D4/D5 修复复测 · 产品 628a0bab（2026-12-21）

结论：**PASS（本机；GitHub CI 待核）**。D4、D5 均关闭；上一轮 FAIL 与历史回执保留，`21ed0ad` 结论不回填到本版本。

### 版本、接入与差异

- 产品 SHA：`628a0bab8afaeb93cc515154570d3a6e325c1795`（分支 `claude/002-archive`，父 `347e517a39ad50e0e08415b1f23aa2a9a2ea2276` 直接接续 QA 回执；工作区干净）。
- 相对 `347e517` 差异仅 5 文件 +51/-20：`archive-store.mjs`（`archive_jobs` 新增 `url_hash` 列、旧库 `ALTER TABLE` 补列、入队/重置写入原始 URL 的 SHA-256；发布后 `url` 仍脱敏为 `display_url`）；`archive.mjs`（`sourceMatchesJob` 优先用 `url_hash` 核对当前 `link.raw`，旧库无 `url_hash` 回退 raw/display 匹配；`recoverOutbox`/`submitMessage` 旧路径不变；manifest 与书签 `source.urlHash` 改用已核验的当前原链接而非脱敏 `job.url`；`retryFailed`/`sourceForJob` 使用同一匹配）；`client/app.js`（把连续且 `ordered` 相同的 `list` 块合并渲染为同一 `<ol>/<ul>`，每项一个 `<li>`，遇到 `ordered` 不同则断开）；开发用例 `tests/archive.test.mjs`（partial 改用带查询/片段 URL）、`tests/archive.browser.cjs`（有序列表 3 项断言）。未新增 ARCH、未改 CI/权限/依赖锁定；开发未修改 QA 用例/fixtures/README/evidence。
- QA 同一分支 `qa/002-archive` 从 `347e517` 快进至产品 `628a0bab`；测试 SHA 保持 `18e252d252283b207f7442ca3970ee1a4e129ad5`（既有 16 项 API + 5 项浏览器独立用例即覆盖 D4/D5，无需修改用例）；本轮回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`。
- 环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800。工作台三份原文本轮重新逐个打开核对（`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`）；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 通过（约 2.27 s / 1.24 s） |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | **16/16 通过**（上一轮失败用例 `R79 未存全链接带查询或片段时重试应生效…`（`:2089`）转通过；含旧库迁移、分类/标注、书签、暂不确定、手动/重新判断、历史笔记、未存全与单图超时等全部保持通过） |
| 独立 `tests/archive.qa.browser.cjs` | **5/5 通过**（上一轮失败用例 `R79 有序列表渲染…`（`:414`）与 `R79 带查询/片段的未存全副本在界面重试…`（`:432`）均转通过） |
| `npm --prefix tests run test:api` | **232 项：229 通过 / 0 失败 / 3 Linux R32 跳过**，100.99 s（npm 102.16 s）。首轮全量重试前在 `tests/archive.test.mjs` 出现一次测试进程挂起（子 `local.mjs` 空闲、5 分钟无输出，已终止）；单跑 `archive.test.mjs` 11/11 通过、完整重跑通过（观察 O6） |
| `npm --prefix tests run test:browser` | **52 项：52 通过 / 0 失败 / 0 跳过**，48.81 s（npm 49.85 s） |
| 产品 `628a0bab` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=148be15e1e70b8b926f674f0aa54982687ad9fe551a4e4df8168bb2097246391`，`manifestSha256=abb21f2f5988fd3bb10508e4948aa52bf6ff579abaf07018ddd76b40ae4892a1`，`revision=628a0bab8afaeb93cc515154570d3a6e325c1795` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |
| 解包产物 D4 抽查 | 通过：解包 `archive.mjs`/`archive-store.mjs` 对带 `?from=feed#frag` 的 partial 副本重试返回 pending，随后 saved、新快照 id、旧快照仍 200 且 `partial=true`、新快照 200 标题「配图补全后的文章」 |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix-api-own.log`、`qa-002-fix-browser-own.log`、`qa-002-fix-api-full.log`（首轮挂起）、`qa-002-fix-api-full2.log`（重跑）、`qa-002-fix-browser-full.log`、`qa-002-fix-dev-archive.log`（单跑 11/11）。

### D4/D5 关闭核对

- **D4 关闭**：提交带查询/片段文章消息首轮 `partial` 后，`POST /archive/retry` 返回 `pending` 并生成新不可变快照；独立用例 `archive.qa.test.mjs:2089` 与浏览器 `:432` 通过（界面重试响应 `pending`、面板转 saved、新快照 id 不同、旧快照仍可按原 id 读取、页面抓取次数增加）。额外独立探测：同一带查询 partial 首轮 retry 遇 HTTP 503 进入 `failed` 且保留 `previousSnapshotId`（旧快照 200），第二次 retry 再次 `pending` → `saved`（attempt 3、新快照、旧快照 200、页面共抓 2 次）；`archive_jobs` 成功发布后 `url`/`display_url` 仍为去查询 `https://blog.qatopic.dev/partial-query`，`url_hash` 等于原始含查询链接 SHA-256；仅带 `#section` 片段的 partial 重试同样 pending→saved 且旧快照 200；模拟旧库 `url_hash=NULL, url=display_url` 的 done partial 任务启动后回退匹配，retry pending→saved 新快照、旧快照 200；manifest/history 校验与旧版迁移用例保持通过。
- **D5 关闭**：独立用例 `archive.qa.browser.cjs:414` 通过：快照正文中 `ol.archive-block-list` 数量为 1，`> li` 依次为「第一步：读取原文」「第二步：保留结构」「第三步：保存副本」，有序编号恢复 1/2/3；开发 `archive.browser.cjs` 更新后的 3 项有序列表断言在全量 52/52 中通过。客户端仅合并连续且 `ordered` 相同的块，遇到有序/无序切换会断开（代码核对）；API 仍按列表项输出 `ordered:true` 块，兼容既有 API 断言。
- **回归与其余范围**：页面分类（首页/长目录/工具入口/项目主页书签、`og:type=website` 教程文章、暂不确定、重定向、登录失败）、5 种附言/标点/顺序变体一致、首次提交/200 等权/提交标记崩溃恢复一致、书签元数据/无正文无配图无快照/操作空操作、手动转存与重新判断、历史笔记无标记不自动抓取且手动按规则、结构化正文（引用/表格/代码缩进与重复块/安全链接/懒加载图与图注/作者发布时间/文本安全显示）、恶意页不执行不额外请求、SSRF/DNS/逐跳/限制/无凭据头/无代理/日志隐私、跨账户 404、备份离线、旧版 state.sqlite 迁移、SQLite 无归档面板等上一轮通过项全部保持；全量 API 与浏览器 0 失败。
- **未测/跳过/观察**：未测/不在本包（轻回应与追问、模型、视频、记忆、历史导入、真实数据、部署、H01）、3 个 Linux R32 跳过、POSIX chmod/Windows ACL 跳过、未联网真实公网；O1–O5 保留非阻断；O6 首轮全量 API 一次 Windows 测试进程挂起（单跑与重跑通过）；O7：客户端按连续同类型块合并列表，原文若有两段相邻且无分隔的独立同类型列表会显示为一个连续列表，嵌套列表仍为扁平项（本包未要求更强层级，记为观察）。

## Q06 退回三项修复复测 · 产品 413958ad（2026-12-22）

结论：**FAIL（本机）**。Q06 复核退回的三项中，② CodeMirror 块行代码保真与 ③ 逐条重试/旧快照入口的独立反例全部通过；① 结构目录识别在非固定路径 `/updates/` 与含代码块文章对照通过，但发现新的阻断缺陷 **D6**：单篇文章因文末 4 条「相关阅读」标题+摘要对（无代码块、无 `og:type=article`）被误判为 `bookmark` 并丢弃正文。上一轮 PASS 仅绑定 `628a0bab`，不回填到本版本；因结论 FAIL，未更新 PR #19 正文（仍为旧 1286786 说明），仅在 PR 评论附本轮结果。

### 版本、接入与差异

- 产品 SHA：`413958ad1021a18c3159fe439269ac7a7d29c529`（分支 `claude/002-archive`，父 `1f5b5097a4432f0d66f14840a8a1795ef54b3161` 即上一轮 QA 回执；工作区干净）。相对 `1f5b509` 差异 9 文件 +564/-19：`README.md`、`api.mjs`、`archive-classify.mjs`、`archive-extract.mjs`、`archive.mjs`、`client/app.js`、`client/style.css`、`tests/archive.browser.cjs`、`tests/archive.test.mjs`。未新增 ARCH、未改 CI/权限/依赖锁定；开发未修改 QA 用例/fixtures/README/evidence。
- QA 同一分支 `qa/002-archive` 从 `1f5b509` 快进到产品 `413958ad`（保留历轮提交）。先提交独立反例测试，测试 SHA `27281a89de70cdb20ff2856954515ddea45296b1`：`tests/archive.qa.test.mjs` 追加 5 项（共 21 项：结构目录/含代码对照、D6 单篇相关阅读反例、CodeMirror 保真、逐条重试、旧快照入口）；`tests/archive.qa.browser.cjs` 追加 3 项（共 8 项：结构目录与 CodeMirror 渲染、混合消息逐条重试、失败/转书签旧副本入口与离线重启）；`tests/helpers/archive-qa-mock.mjs`、`tests/helpers/archive-qa-server.mjs` 增加 `UPDATES_DIRECTORY_HTML`、`CODEMIRROR_HTML`、`ARTICLE_RELATED_D6_HTML` 与 `/updates/`、`/learn/codemirror`、`/mix-a..d`、`/old-fail`、`/old-bookmark`、`/old-uncertain` 路由/计数。本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`（发布交接/002 阶段说明）、`F:/AI Workplace/coordination.md`（开始前核对 SHA/工单、交接与 handoff 命令）、`F:/AI Workplace/development.md`（开发范围与验证以工单/独立验收为准）。环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 通过（约 4 s / 7 s） |
| `npm run verify:quick` / `npm run lint` | 最终测试 SHA 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | 21 项：**20 通过 / 1 失败（D6）**，11.43 s（测试耗时 10.34 s）；修复 ②、③ 全部新增反例通过；① 的 `/updates/` 与含代码文章对照通过，仅 D6 用例失败 |
| 独立 `tests/archive.qa.browser.cjs` | **8/8 通过**，65.59 s（测试耗时 64.83 s） |
| `npm --prefix tests run test:api` | 239 项：**235 通过 / 1 失败（D6）/ 3 Linux R32 跳过**，251.42 s（测试耗时 249.66 s）。首轮全量多出 1 项环境时序波动：既有 `tests/archive.test.mjs`「归档流程：慢站不阻塞回执…」在整机变慢时超时，单独运行该用例通过（202 ms），重跑全量仅余 D6（见 O8） |
| `npm --prefix tests run test:browser` | 55 项：**54 通过 / 1 失败 / 0 跳过**，136.63 s（测试耗时 134.05 s）。唯一失败为既有 `tests/supplement.browser.cjs:102` R09：`:131` 用默认 5 s 超时 `fileChooser.setFiles` 附加 3×7 MiB 缓冲区超时；独立复跑同失败；临时探针将超时放宽到 30 s 后同一操作约 5.96 s 完成且提示「这条消息太大了，请分开发送照片。」，将 R09 上下文超时放宽到 15 s 的临时副本单跑通过（10.68 s），确认是环境变慢导致的测试夹具时序问题而非产品回归，记 O8 |
| 产品 `413958ad` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=3d1cdc7ac2b84fef896de87b91a0ac0ba674d5d3d8136b5456c8bbb912251535`，`manifestSha256=54138d9c3e639bdb88140af8f8385b9e1efcfa47fb96f88fb9513bcd0de67dd8`，`revision=413958ad1021a18c3159fe439269ac7a7d29c529` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志与探针：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix3-api-own.log`、`qa-002-fix3-browser-own.log`、`qa-002-fix3-api-full.log`（首轮含慢站时序失败）、`qa-002-fix3-api-full2.log`（重跑）、`qa-002-fix3-browser-full.log`、`qa-002-fix3-pack.log`、`qa-002-fix3-verify-release.log`、`qa-r09-probe.cjs`、`qa-supplement-timeout-probe.browser.cjs`。D6 原始探针：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-probe-essay.mjs`。

### 阻断缺陷

#### D6（R79 结构分类）单篇文章因文末「相关阅读」4 条标题+摘要对被误判为书签并丢弃正文

- 触发（`tests/archive.qa.test.mjs` 用例「R79 结构分类反例：带作者日期与连续正文、仅文末有相关阅读标题摘要对的单篇文章应仍为文章」；可运行 `node --test --test-name-pattern='带作者日期与连续正文' tests/archive.qa.test.mjs`，或 `node C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-probe-essay.mjs`）：
  1. 准备一个普通单篇文章页面：`<title>关于写作的思考</title>`，`<meta name="author" content="合成作者">`，`<meta property="article:published_time" content="2025-07-01T08:00:00Z">`，无 `og:type`、无 JSON-LD、无代码块、无表格/引用；`<main><article>` 内有一个 `<h1>` 与 4 段连续正文（每段 ≥20 字，整页无其他 `<article>`）；文末 `<section class="related"><h2>相关阅读</h2>` 含 4 组相邻 `<h3><a href="/related/N">相关文章 N</a></h3><p>这是第 N 篇相关文章的摘要说明…</p>`。
  2. 调用 `fetchArticlePage("https://site.qatopic.dev/posts/essay", { lookup, request })`。
- 预期：按页面分类规则，带作者、发布时间、唯一 `<article>` 与 4 段连续正文的单篇文章应判为 `article`，抽取正文 4 段与标题，相关阅读标题/摘要不应让整页变成 `bookmark` 而丢弃正文（相关条目可忽略或按结构处理，但不得丢失主文章）。
- 实际：返回 `kind="bookmark"`、`blocks=undefined`；同一页面仅增加 `<meta property="og:type" content="article">` 或仅增加一个 `<pre><code>` 代码块即返回 `article`（后者产出正文块；对照断言在 `archive.qa.test.mjs` 同一轮通过）。全量 API 与 QA 独立 API 均因此 1 项失败；未改 QA 用例的产品基线不涉及此新反例。
- 根因：`archive-classify.mjs` 的 `findRepeatedTitleSummaryPairs` 会递归扫描整个内容根（唯一 `<article>`）内的任意父容器，命中文末 `<section class="related">`；`decidePageKind` 中 `repeatedPairEntry = repeatedPairs.count >= 4 && repeatedPairs.coverage >= 0.5 && !signals.jsonLdArticle && metadata.ogType !== "article" && stats.codeBlockCount === 0` 位于提前返回链路，直接返回 `{ kind: "bookmark" }`，未考虑作者/发布时间、唯一 `<article>`、连续正文段落等强文章证据，也未区分主文章内容与相关阅读/推荐区；因此只要相关阅读使用 4 组以上标题+摘要结构且页面无代码块/文章型元数据，就会被误判为书签并丢失正文。
- 影响与建议：普通博客文章带「相关阅读/延伸阅读」列表（4 条以上标题+摘要、无代码块、未标 `og:type=article`）会被归档成书签，正文与配图都不保存。建议让结构配对证据仅在缺少强文章证据时生效（例如排除有作者/发布时间/唯一 article 且连续正文达标的主文章），或把配对扫描限定在主内容区域、排除 related/recommend/aside 类容器，并按主内容与相关区的覆盖率区分；补「单篇文章 + 4 条以上相关阅读标题摘要对（有/无代码块、有/无 og:type）」与目录正例的回归。
- 现状：因此本轮整体 **FAIL**；① 的目录正例与含代码对照通过，但结构分类规则的新反例阻断本项，不把 ① 记为完整通过；②、③ 独立反例通过。

### 通过项核对（②、③ 与 ① 已覆盖部分）

- **② CodeMirror 块行代码保真（通过）**：独立合成页面含 4 个代码块（同一 CodeMirror 代码重复两次、普通 `<pre><code>`、含实体与 `<script>` 的安全文本代码）。`extractArticle`/保存快照/浏览器渲染均逐字得到：`function SearchBar(props) {\n    const [filterText, setFilterText] = useState("");\n\n\treturn <input value={filterText} />;\n}` 两次（4 空格缩进、空行、制表符、行内 `<span>` token 均保留，无 `SearchBarfilterText` 粘连，两块各自独立）；普通 pre 保留 4 空格/制表/尾随换行；实体解码为纯文本 `<img src=x onerror=alert(1)>` 且不成为元素；`<script>` 被剔除，`window.__cmBad` 未定义；`.archive-block-code` 的 `white-space: pre`；全量浏览器与 QA 浏览器均通过。另外探针 `qa-probe-code.mjs` 验证 `br` 行尾不产生重复换行、`span.cm-line` 分行、`span` 包裹块行、空行空白保留等。
- **③ 逐条重试（通过）**：同条消息 A(partial)/B(failed 503)/C(saved)/D(bookmark 结构目录) 首次抓取各 1 次；`POST /archive/retry {revision, linkIndex:1}` 返回状态 `[partial,pending,saved,bookmark]`，仅 B 重抓（计数 A1/B2/C1/D1），A/C 快照 id 与 D 书签 id 不变；非法/越界 `linkIndex`（`-1,1.5,"0",null,true,99,4`）全部 400「链接位置无效。」且不重试任何链接；指定已保存/书签索引为空操作不重抓；只重试 A 生成新快照、旧未存全快照仍按原 id 200、B/C/D 不重抓；缺省 `linkIndex` 保留旧语义并重试全部可重试项（legacy A/B 各抓 2 次）。浏览器混合 4 链接验证点击 B 重试时请求体仅 `{revision, linkIndex:1}`、响应状态 `[partial,pending,saved,bookmark]`、B 成功且 A/C/D 不重抓，B 新正文可打开、A 旧快照 200。
- **③ 旧快照入口（通过）**：partial 重试失败（503→failed）、重试后来源变目录（→bookmark）、来源变暂不确定（→uncertain，`classification_insufficient`）三种最新状态均保留 `previousSnapshotId/previousSnapshotTitle/previousSnapshotState=partial/previousSnapshotSavedAt/previousMissingImages=2/previousImageCount=1`，最新状态不携带 `snapshotId` 伪装已保存，旧快照与旧配图按原 id 200，新书签 id 访问 `/api/archives/{id}` 404；跨账户访问旧快照/旧图片/新书签/activity/retry 均 404；关闭重开（无联网）状态、旧字段、旧快照/旧图片仍有效；外部编辑原记录后 activity 变 `uncertain/not_classified`、旧入口字段消失、旧快照/旧图片 404 且不自动重抓。浏览器界面：重试失败/转书签后显示 `上次保存的正文仍可打开（未存全） · 保存于 …` 与「打开上一次副本」，点击打开旧 partial 正文（标题「未存全的配图文章」、未存全缺少 2 张配图警告），重启离线服务后两条消息仍显示说明/入口并可离线打开旧副本且无联网抓取。
- **① 结构目录已覆盖部分（通过，但有 D6 阻断）**：非固定路径 `/updates/`（6 组 `div.title>a` + `div.summary` 配对）判为 `bookmark`，无 `blocks/images`，仅请求页面 1 次、不请求 `/img/logo.png`、不创建快照目录、落库 `archive_bookmarks` 仅标题/说明/原 URL/哈希且 `/api/archives/{bookmarkId}` 404；浏览器显示书签标题「更新记录 - 合成站」与说明，不显示「转存正文/打开本地正文」；同一文章结构加代码块时正确判为 `article` 并保留代码块。目录正例本身通过，D6 使结构分类规则整体不计通过。

### 范围、未测与遗留观察

- 本轮仅为 Q06 退回三项修复的独立复测；R72/R75/R76/R77/R79/R80 其余归档范围沿用上一轮 PASS（`628a0bab`）但本轮未对全部旧项重复展开；D6 导致本轮整体 FAIL，修复后需换新产品 SHA 复测。
- 未测/不在本包：轻回应与追问、模型解读/视频、长期记忆、历史导入、真实 Vault/真实数据、线上部署、真实手机 H01；未对真实公网站点联网（使用 mock/注入传输 + 合成页面 + 临时 Vault），3 个 Linux R32 与 POSIX `chmod` 在 Windows 跳过、Windows ACL 继承。
- O1–O5（历史观察）与 O6、O7（上一轮环境/列表合并观察）保留非阻断，本轮未针对其扩大验证；O8（环境时序观察）：本机本轮整机偏慢（全量 API 251.42 s、全量浏览器 136.63 s），导致既有 `archive.test.mjs` 慢站用例一次超时（单跑 202 ms 通过，重跑全量通过）与既有 `supplement.browser.cjs` R09 的 21 MiB `setFiles` 5 s 超时（30 s 探针 5.96 s 完成、15 s 超时临时副本通过），均非产品断言失败，未修改产品测试。
- PR #19 仍为 Draft，未新开 PR、未标 ready、未合并或部署；因 FAIL 仅追加 PR 评论，不更新正文中的旧产品/测试/回执 SHA。

## D6 修复复测 · 产品 5ccf6c3（2026-12-22）

结论：**FAIL（本机）**。D6 原始反例（带作者/发布时间、唯一 `<article>`、4 段连续正文、文末 `section.related` 含 4 组相关阅读标题+摘要对，无代码块、无 `og:type=article`）已修复：返回 `article` 并保留 4 段正文，不混入相关阅读标题；补充验证 `aside`、`role=complementary`、`class=sidebar`、`class/id=related-posts`、无作者元数据的唯一 `<article>`+2 段正文+`section.related` 也均返回 `article` 且主正文完整，普通 `/updates/` 目录正例仍为 `bookmark`。但本次修复引入/暴露两项阻断缺陷：**D7a** 推荐阅读容器 `recommended-posts` 的文章虽判为 `article`，抽取结果只保存推荐阅读列表，主文章 4 段正文全部丢失；**D7b** 目录主列表使用 `related` 容器或带站点作者/卡片时间时被判为 `article` 而非 `bookmark`。上一轮 FAIL 记录保留，仅绑定对应版本，本版本整体 FAIL。

### 版本、接入与差异

- 产品 SHA：`5ccf6c3b3a5de317d3b6b2fe1e877598b626c463`（分支 `claude/002-archive`，父 `dd8fce4431ef27f200702a2e3fd37ef6393e1098`；工作区干净）。相对父提交仅 2 文件 +40/-4：`archive-classify.mjs`（新增 `AUXILIARY_SECTION_PATTERN`/`isAuxiliarySection` 跳过 ASIDE、role=complementary/navigation 及 id/class 命中 related/recommend/more-articles/read-more/suggest/similar/share/comments/sidebar 的容器；新增 `hasArticleIdentity` 和 `repeatedPairEntry` 联动）、`tests/archive.test.mjs`（补充 D6 相关阅读变体与目录正例）。未新增 ARCH、未改 CI/权限/依赖锁定；开发未改 QA 用例/fixtures/README/evidence。
- QA 同一分支 `qa/002-archive` 从 `dd8fce4` 快进到产品 `5ccf6c3`；先提交独立反例测试，测试 SHA `da152a7630692a4fdbe539084c13c4217c35d368`（`tests/archive.qa.test.mjs` 追加 3 项，共 24 项：D6 辅助容器/强文章身份通过对照、`recommended-posts` 正文保留反例、目录 related 容器/作者+卡片时间反例；`tests/archive.qa.browser.cjs` 保持 8 项）；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`（独立验收/完整 SHA/不回填历史）、`F:/AI Workplace/coordination.md`（复用 QA 线、handoff 字段与 SHA 祖先要求）、`F:/AI Workplace/development.md`（固定版本、合成隔离与环境分开记录）。环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | QA 工作树与干净 detached 发布工作树均通过（约 4 s / 2–7 s） |
| `npm run verify:quick` / `npm run lint` | 最终测试 SHA 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | 24 项：**22 通过 / 2 失败（D7a、D7b）**，9.50 s；原 D6 用例与新增辅助容器/强身份对照通过，2 项新反例失败 |
| 独立 `tests/archive.qa.browser.cjs` | **8/8 通过**，51.27 s（既有 CodeMirror、逐条重试、旧快照入口等保持通过） |
| `npm --prefix tests run test:api` | 242 项：**237 通过 / 2 失败（D7a、D7b）/ 3 Linux R32 跳过**，134.77 s（测试耗时 133.51 s；除 2 项新反例外无其他失败） |
| `npm --prefix tests run test:browser` | 55 项：**54 通过 / 1 失败 / 0 跳过**，74.97 s（测试耗时 73.85 s）；唯一失败仍为既有 `tests/supplement.browser.cjs:102` R09：`:131` 默认 5 s 超时 `fileChooser.setFiles` 附加 3×7 MiB 缓冲区超时（O8 环境时序；此前 30 s 探针约 5.96 s 完成且提示「这条消息太大了，请分开发送照片。」、15 s 超时临时副本单跑通过；非产品断言失败，未改产品测试） |
| 产品 `5ccf6c3` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=c4be0fccb7a819e3ed8734e1b08691e70cde4a05d7a4b65a6ef6776107306750`，`manifestSha256=ae5a7f8b2808283f1c31fdaa9e0099f817a86cfe0de5d78542e5235b68a63ee9`，`revision=5ccf6c3b3a5de317d3b6b2fe1e877598b626c463` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志与探针：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix4-api-own.log`、`qa-002-fix4-browser-own.log`、`qa-002-fix4-api-full.log`、`qa-002-fix4-browser-full.log`、`qa-002-fix4-pack.log`、`qa-002-fix4-verify-release.log`、`qa-002-fix4-npmci.log`、`qa-probe-d6fix.mjs`。

### 阻断缺陷

#### D7a（R79/D6 残余）推荐阅读容器 `recommended-posts` 的文章被判 article，但保存的正文只有推荐列表，主文章正文丢失

- 触发（`tests/archive.qa.test.mjs` 用例「R79 D6 修复反例：推荐阅读容器 recommended-posts 中的文章应保留主文章正文而非只存推荐条目」；也可运行 `node C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-probe-d6fix.mjs` 查看 `d6_class_recommended_posts` / `d6_id_recommended`）：
  1. 单篇文章页面：`title` 关于写作的思考，`meta author` 合成作者，`meta article:published_time` 2025-07-01T08:00:00Z；`<main><article>` 内 1 个 `<h1>` + 4 段连续正文（每段 ≥20 字）；文末 `<div class="recommended-posts"><h2>相关阅读</h2>` 含 4 组相邻 `<h3><a href="/related/N">相关文章 N</a></h3><p>这是第 N 篇相关文章的摘要说明…</p>`（`id="recommended-posts"` 同样复现）。
  2. 调用 `fetchArticlePage("https://site.qatopic.dev/posts/essay-recommended", { lookup, request })`。
- 预期：`kind="article"`，正文块保留主文章 4 段（至少包含「第一段正文…」），推荐阅读不应替代主文章成为存档正文。
- 实际：`kind="article"`，但 `blocks` 仅 9 块：`heading:相关阅读` + 4 组 `heading:相关文章 N` / `paragraph:这是第 N 篇相关文章的摘要说明…`，4 段主文章正文全部缺失；浏览器打开本地正文将只看到推荐列表而非原文。`class="related-posts"`、`id="related-posts"`、`class="related"`、`aside`、`role="complementary"`、`class="sidebar"` 变体通过。
- 根因/建议：分类器修复后允许文章通过，但抽取层仍把完整 DOM 交给 Readability；`recommended-posts` 容器（含 `post` 正向权重且文本密度接近）被选为主内容候选，主文章正文未保留。建议在抽取前用同一辅助区识别排除推荐/相关阅读容器（至少 `recommended-posts`/`related-posts` 等）或确保唯一主文章容器优先，并补 class 与 id 两种 `recommended-posts` 回归断言主文章段落保留。

#### D7b（R79 结构目录回归）目录主列表使用 `related` 容器或带站点作者/卡片时间时被判为文章而非书签

- 触发（`tests/archive.qa.test.mjs` 用例「R79 D6 修复反例：目录主列表使用 related 容器或带站点作者/卡片时间仍应判为书签」）：两个无正文、无代码块、无文章型 JSON-LD/og:article 的目录页：
  1. `/updates-related`：`<main><h1>相关阅读</h1><section class="related">` 内 6 组相邻 `<h3><a href="/u/N">更新条目 N</a></h3><p>这是第 N 条更新的摘要说明…</p>`；
  2. `/updates-author-time`：`<meta name="author" content="合成作者">`，`<main><h1>全部更新</h1>` 内 6 组相邻 `<h3><a>更新条目 N</a></h3><p><time datetime="2025-07-01">2025-07-01</time> 这是第 N 条更新的摘要说明…</p>`（`<time>` 在摘要 `<p>` 内；卡片时间被 `extractPageMetadata` 取为页面 `publishedAt`，6 个摘要 `<p>` 被 `collectLinkStats` 计为 `paragraphCount`）。
- 预期：两者均为 `bookmark`（目录仅存书签元数据，不保存正文块/配图），与 `/updates/` 正例一致。
- 实际：`{"relatedContainer":"article","authorAndCardTime":"article"}`；两页均判 `article` 并抽取 9 个文本块，按文章保存列表条目。根因：`findRepeatedTitleSummaryPairs` 把整个 `section.related` 跳过，且 `hasArticleIdentity` 在无唯一 `<article>`、无文章 JSON-LD/og 时仅凭站点 `author` + 首张卡片 `<time>` 得到的 `publishedAt` + 6 个摘要 `<p>` 判定强文章身份，从而抑制 `repeatedPairEntry`，后续评分倒向 article。
- 影响与建议：按结构识别目录的规则被“辅助容器类名”和“卡片摘要段落/卡片时间”误伤；普通目录容器若用 `related`/recommended 等常见类名，或站点模板在列表页输出作者 meta、卡片带 `<time>` 摘要，会把目录当文章存正文。建议：仅在辅助容器嵌套于主文章内容时跳过，若辅助容器是 `main` 的唯一/主要列表容器且无真实文章正文仍按列表计数；`hasArticleIdentity` 的文章段落/发布时间应来自真实文章主体（单一 `<article>`/正文容器，排除重复配对卡片与卡片时间），或仅在确实无重复目录结构时覆盖配对证据；补两类目录回归与 `/updates/` 正例。

### 通过项与回归

- **D6 原始反例已关闭（本项通过，但整体因 D7a/D7b FAIL）**：原 `ARTICLE_RELATED_D6_HTML`（作者/日期、唯一 `<article>`、4 段正文、`section.related` 4 组配对、无代码/og:type）现返回 `article`、保留 4 段正文且不包含相关阅读标题（`archive.qa.test.mjs` 第 18 项通过）；`tests/archive.test.mjs` 开发 D6 变体通过。
- **D6 辅助容器/强身份独立对照通过**：`aside`、`role=complementary`、`class=sidebar`、`class=related-posts`、`class=related`、无作者元数据的唯一 `<article>` + 2 段正文 + `section.related` 均返回 `article` 且正文完整；普通 `/updates/` 6 组配对目录仍 `bookmark`（测试 22 通过）。
- **既有修复回归保持通过**：上一轮全部 21 项 QA API 用例通过（包括目录正例、CodeMirror 块行保真、逐条重试、旧快照入口）；QA 浏览器 8/8 通过；全量 API 除 D7a/D7b 外无失败，全量浏览器除既有 R09 5 s 超时外无失败；`verify:quick`、`lint`、`pack:release`、`verify:release` 均通过。
- **范围说明**：本轮只针对 D6 修复及被其触及的结构分类/抽取回归；上一轮已核对且未改动的 ②/③ 修复范围保持通过；R72/R75/R76/R77/R79/R80 其余归档能力沿用前轮并通过全量回归。

### 未测 / 跳过 / 观察

- 未测/不在本包：轻回应与追问、模型解读/视频、长期记忆、历史导入、真实 Vault/真实数据、线上部署、真实手机 H01；未对真实公网站点联网；3 个 Linux R32 与 POSIX `chmod` 在 Windows 跳过，Windows ACL 继承。
- O1–O7 保留非阻断（见前几轮记录）；O8 本轮再次出现：全量浏览器既有 `supplement.browser.cjs` R09 在 21 MiB `fileChooser.setFiles` 默认 5 s 超时失败（54/55），为环境时序问题；此前 30 s 探针 5.96 s 完成且提示正确、15 s 超时临时副本通过。
- PR #19 保持 Draft/OPEN/MERGEABLE，未新开 PR、未标 ready、未合并或部署；因本轮 FAIL，未更新 PR #19 正文中的旧 1286786/测试/回执 SHA，仅追加本轮评论。

## D7a/D7b 修复复测 · 产品 6a120cf（2026-12-22）

结论：**FAIL（本机）**。上一轮 D7a/D7b 已修复：`recommended-posts` 的文章返回 `article` 且保留 4 段主正文、不混入相关阅读标题（class/id 两种）；`/updates-related`（`section.related` 主列表）与 `/updates-author-time`（站点作者+卡片时间）均返回 `bookmark`（`blocks/images` undefined），普通 `/updates/` 目录仍 `bookmark`，上一轮 24 项 QA API 全部通过。但本次改动（共享辅助区清理 `removeAuxiliarySections` 与 `primaryParagraphCount`/`hasArticleIdentity` 调整）引入两项新的阻断回归：**D8a** 常见布局包装类 `content-sidebar-wrap`/`content-sidebar`/`sidebar-content`/`page-sidebar-content`/`main-sidebar` 包住文章时被辅助区清理连同 `<main>/<article>` 整块删除，`fetchArticlePage` 变为 `uncertain/extraction_unreliable`、正文丢失；**D8b** 带锚点链接小标题（`<h2><a href="#sN">…</a></h2>` + 正文段落的 4 节单篇文章）被重复标题-摘要配对规则判为 `bookmark`、正文丢弃（作者+日期、唯一 `<article>` 也不足以挽回）。两者在上一产品 `5ccf6c3` 的独立探针中均为 `article` 且保留正文，属本版本回归，整体 FAIL。

### 版本、接入与差异

- 产品 SHA：`6a120cf219ff0f6577f61e5c0c4182ebccc43367`（分支 `claude/002-archive`，父 `f0ce0f3a494197057944005a260c1c0dd7bd3f15`；工作区干净）。相对父提交 3 文件 +133/-23：`archive-classify.mjs`（扩展 `AUXILIARY_SECTION_PATTERN` 与 `hasAuxiliaryLabel`、新增 `isAuxiliarySection` 导出/布局类跳过、`analyzeTitleSummaryPairs` 上下文感知与 `primaryParagraphCount`、`hasArticleIdentity` 改为 article 版/主正文段落）、`archive-extract.mjs`（Readability 前 `removeAuxiliarySections` 清理 ASIDE/辅助 class/id/role 容器）、`tests/archive.test.mjs`（D7 合成回归）。未新增 ARCH、未改 CI/权限/依赖锁定；开发未改 QA 用例/fixtures/README/evidence。
- QA 同一分支 `qa/002-archive` 从 `f0ce0f3` 快进到产品 `6a120cf`；先提交独立反例测试，测试 SHA `e318e42838d67e8ec4e83ab64cf140dcf1d05ed5`（`tests/archive.qa.test.mjs` 追加 2 项，共 26 项：布局包装类误删反例、锚点链接小标题单篇文章反例；既有 24 项含 D7a/D7b、D6、CodeMirror、逐条重试、旧快照入口保持；`tests/archive.qa.browser.cjs` 保持 8 项）；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`（独立验收/完整 SHA/复用 QA 线/合成隔离）。环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | QA 工作树与干净 detached 发布工作树均通过 |
| `npm run verify:quick` / `npm run lint` | 最终测试 SHA 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | 26 项：**24 通过 / 2 失败（D8a、D8b）**，10.90 s；上一轮 24 项（D7a/D7b/D6/目录/CodeMirror/逐条重试/旧快照入口）全部通过，2 项新反例失败 |
| 独立 `tests/archive.qa.browser.cjs` | **8/8 通过**，48.71 s（首轮 1 项 `ECONNRESET` 瞬态，定向重跑 1/1 与全文件重跑 8/8 均通过，记 O9；全量浏览器 55/55 也通过） |
| `npm --prefix tests run test:api` | 244 项：**239 通过 / 2 失败（D8a、D8b）/ 3 Linux R32 跳过**，179.48 s（测试耗时 178.11 s；除 2 项新反例外无失败） |
| `npm --prefix tests run test:browser` | 55 项：**55 通过 / 0 失败 / 0 跳过**，87.59 s（测试耗时 85.87 s；本轮 R09 未复现 O8 超时） |
| 产品 `6a120cf` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=6e9447e8c8374fe9d7b6cf7414cbc3a7003ff1ab61f9e0b04ffe3e2bd1481248`，`manifestSha256=fabf976ebcdc8729e1aae569d83be2a9f89d8ee42cafa4a51aa690d73f98f48d`，`revision=6a120cf219ff0f6577f61e5c0c4182ebccc43367` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志与探针：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix5-api-own.log`、`qa-002-fix5-browser-own-first.log`（首轮 ECONNRESET）、`qa-002-fix5-browser-own.log`（重跑 8/8）、`qa-002-fix5-api-full.log`、`qa-002-fix5-browser-full.log`、`qa-002-fix5-pack.log`、`qa-002-fix5-verify-release.log`、`qa-probe-d7fix.mjs`、`qa-probe-old-layout-anchor.mjs`（旧版 5ccf6c3 对照）。

### 阻断缺陷

#### D8a（R79/D7 修复回归）布局包装类 `content-sidebar` 等被辅助区清理连同主文章删除，文章变为 `uncertain/extraction_unreliable`

- 触发（`tests/archive.qa.test.mjs` 用例「R79 D7 修复反例：布局包装类 content-sidebar 等不应被辅助区清理误删而丢失文章正文」；也可运行 `node C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-probe-d7fix.mjs`）：
  1. 普通单篇文章：`title` 关于写作的思考、`meta author`、`article:published_time`、`<main>` 内 `<div class="content-sidebar-wrap"><article><h1>…</h1>` + 4 段正文 `</article></div>`（`content-sidebar`、`sidebar-content`、`page-sidebar-content`、`main-sidebar` 同样复现；加 `og:type=article` 也复现）。
  2. 调用 `fetchArticlePage("https://site.qatopic.dev/posts/layout-contentSidebarWrap", { lookup, request })`。
- 预期：`article`，保留 4 段主正文（不因页面布局包装类丢正文）。
- 实际：`kind="uncertain"`、`reasonCode="extraction_unreliable"`、`blocks=undefined`；`layout-sidebar`、`content-with-sidebar`、`grid-cols-sidebar-content`、`lg:grid-cols-sidebar-content` 对照返回 `article` 并保留正文。旧版 5ccf6c3 探针对 `content-sidebar-wrap` 返回 `article`（5 块，含正文），确认由本版 `removeAuxiliarySections` 回归：`hasAuxiliaryLabel` 命中 `sidebar` 但跳过清单未覆盖 `content-sidebar*`/`sidebar-content`/`main-sidebar` 等常见布局包装类，且清理时只保护 ARTICLE/MAIN/BODY/HTML 标签本身，未保护包含 `<main>/<article>`/主内容的 DIV 祖先，整块删除后 Readability 无正文可抽。
- 建议：布局包装保护应覆盖 `content-sidebar`、`sidebar-content`、`page-sidebar-content`、`main-sidebar` 等（或按容器是否包含 `<main>/<article>`/主内容正文判断不得整块删除）；只移除真正叶子辅助区（推荐/相关列表/侧栏小部件），不要移除 `main/article` 的祖先布局容器；补这些包装类回归。

#### D8b（R79 目录配对回归）带锚点链接小标题与正文段落的单篇文章被判为 `bookmark`

- 触发（`tests/archive.qa.test.mjs` 用例「R79 D7 修复反例：带锚点链接小标题与正文段落的单篇文章不应被判为书签」）：单篇文章页面（`<article>` 唯一）内 `<h1>写作方法</h1>` 后连续 4 组 `<h2><a href="#sN">第 N 节 写作方法</a></h2><p>第 N 节正文内容…</p>`（每段足够长，无代码块、无 `og:type=article`/JSON-LD），分有 `meta author`+`article:published_time`（`/posts/sections-author`）与无作者元数据（`/posts/sections-plain`）两版；另两版加 `og:type=article` 与加代码块作对照。
- 预期：四版均为 `article`，保留正文段落（有作者/日期且唯一 `<article>` 的单篇文章至少应被判 article）。
- 实际：`{"sections-author":"bookmark","sections-plain":"bookmark","sections-og":"article","sections-code":"article"}`；有作者/日期版仍为 `bookmark`、`blocks=undefined`，正文丢失。旧版 5ccf6c3 探针对有作者/日期版返回 `article`（9 块，含 4 节正文与小标题），确认由本版 `primaryParagraphCount`/`hasArticleIdentity` 改动回归：配对分析把 `<h2><a href="#sN">…</a></h2>` + 后续 `<p>` 当作目录标题+摘要对（4 对、覆盖率 8/9），`primaryParagraphCount` 又把这些配对后的正文 `<p>` 排除而得到 0；`hasArticleIdentity` 不再使用作者/日期且要求 `articleElementCount===1 && primaryParagraphCount>=1` 或 `primaryParagraphCount>=2`，均为 false，`repeatedPairEntry`（无代码块）提前返回 `bookmark`。
- 建议：目录配对检测应排除同页锚点链接（`href` 以 `#` 开头）及文章正文内的分节标题/段落后继，或只对跨页链接的标题+摘要计数；保留作者+发布时间/唯一 `<article>` 等强文章身份；`primaryParagraphCount` 不应把正文容器中被标题引导的段落全部排除；补锚点小标题文章回归（有/无作者、有/无 og:type、有/无代码）。

### 通过项与回归

- **D7a 原反例已关闭（本项通过，整体仍 FAIL）**：`recommended-posts`（class 与 id）及 D6 原 `section.related` 文章均返回 `article`，保留 `h1` + 4 段主正文，不包含「相关文章 N」标题；`aside`、`role=complementary`、`sidebar`、`related-posts` 等对照保持通过。
- **D7b 原反例已关闭（本项通过，整体仍 FAIL）**：`/updates-related`、`/updates-author-time` 均返回 `bookmark`、`blocks/images=undefined`；普通 `/updates/` 目录正例仍 `bookmark`；目录与作者/卡片时间回归通过。
- **既有修复保持**：上一轮 24 项 QA API 全部通过（D6 原例、目录、CodeMirror 块行保真、逐条重试、旧快照入口等）；QA 浏览器 8/8；全量 API 除 D8a/D8b 外无失败；全量浏览器 55/55；`verify:quick`、`lint`、`pack:release`、`verify:release` 均通过。
- **范围说明**：本轮只针对 D7a/D7b 修复及被其触及的结构分类/抽取回归；上一轮其余归档范围保持通过；R72/R75/R76/R77/R79/R80 其余归档能力未改并回归通过。

### 未测 / 跳过 / 观察

- 未测/不在本包：轻回应与追问、模型解读/视频、长期记忆、历史导入、真实 Vault/真实数据、线上部署、真实手机 H01；未对真实公网站点联网；3 个 Linux R32 与 POSIX `chmod` 在 Windows 跳过，Windows ACL 继承。
- O1–O7 保留非阻断；O8 本轮未复现（全量浏览器 55/55 通过）；O9（新增非阻断环境瞬态）：独立 QA 浏览器首轮第 1 项在 `assertLocalImage` 的 `page.request.get` 图片请求出现 `read ECONNRESET`，定向单跑 1/1 与 QA 浏览器全文件重跑 8/8 及全量浏览器 55/55 均通过，与本次产品分类/抽取断言无关，未修改产品测试。
- PR #19 保持 Draft/OPEN/MERGEABLE，未新开 PR、未标 ready、未合并或部署；因本轮 FAIL，未更新 PR #19 正文中的旧 1286786/测试/回执 SHA，仅追加本轮评论。

## D7 增量修复（高亮代码保护）复测 · 产品 f690228（2026-12-22）

结论：**FAIL（本机）**。送测消息原列 `b8df5eb`，实际产品分支与工作台最新交接已推进到 `f690228`（父 `b8df5eb`，在 b8df5eb 高亮代码保护上继续修复推荐摘要行内 `<code>`），本轮按最新完整 SHA `f690228` 独立复测（包含 b8df5eb 全部改动）。增量修复通过：`pre > code` 内 `span.token.comment`/`span.token.keyword` 的 2 空格缩进注释与代码换行逐字保留，正文行内 `<code>` 保留，含行内 `<code>链接</code>` 的 `recommended-posts` 推荐摘要仍被清理、4 段主正文保留；上一轮 **D8a** 也因容器保护（含 `article/main/h1/pre` 不整块删除）消失：`content-sidebar-wrap`/`content-sidebar`/`sidebar-content`/`page-sidebar-content`/`main-sidebar` 5 个包装类及布局对照均返回 `article` 并保留正文。但上一轮 **D8b** 仍未修复：唯一 `<article>` 内 4 组 `<h2><a href="#sN">…</a></h2>` + 正文 `<p>` 的单篇文章（有作者/日期或无作者、无代码/og:type）仍被判 `bookmark`、正文丢弃。整体 **FAIL**，上一轮 FAIL 记录保留不回填。

### 版本、接入与差异

- 产品 SHA：`f69022850dabba9b05d3ff74f7bfe80d5fbf8ecc`（分支 `claude/002-archive`，父 `b8df5eb3a7cb8a76ca560e3f02d43def1fbc82f2`，再父 `6a120cf`；工作区干净）。相对 `6a120cf` 两笔提交合计 3 文件 +52/-5：`archive-classify.mjs`（`NON_AUXILIARY_TAGS` 对行内/媒体节点与 ARTICLE/MAIN/BODY/HTML 返回非辅助区）、`archive-extract.mjs`（`removeAuxiliarySections` 仅处理块级容器 ASIDE/NAV/SECTION/DIV/FOOTER/UL/OL，跳过 PRE/CODE 子树，新增 `isProtectedContentContainer`：含 `article/main/h1/pre` 或纯 code 包装保护，含行内 code 的推荐区仍清理）、`tests/archive.test.mjs`（高亮代码与行内 code 推荐摘要用例）。未新增 ARCH、未改 CI/权限/依赖锁定；开发未改 QA 用例/fixtures/README/evidence。
- QA 同一分支 `qa/002-archive` 原在 `1fae4a7`（含上一轮测试 `e318e42` 与回执 `1fae4a7`，基于 `6a120cf`）；因产品从 `6a120cf` 分叉出 `b8df5eb`/`f690228`，将 `f690228` 合并入 QA 分支（合并提交 `4f4f2bc`，保留全部历史提交，无冲突），再提交独立增量反例测试，测试 SHA `e427dbee0930419acc57b3c3b8adb500ea2c2b89`（`tests/archive.qa.test.mjs` 追加 1 项高亮代码/行内 code 反例，共 27 项；`tests/archive.qa.browser.cjs` 保持 8 项）；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`（独立验收/完整 SHA/复用 QA 线/合成隔离）。环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | QA 工作树与干净 detached 发布工作树均通过 |
| `npm run verify:quick` / `npm run lint` | 最终测试 SHA 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | 27 项：**26 通过 / 1 失败（D8b）**，8.15 s；D8a 布局包装对照（5 个包装类 + 4 个布局对照）转通过，新增高亮代码/行内 code 用例通过，D8b 锚点小标题文章仍失败 |
| 独立 `tests/archive.qa.browser.cjs` | **8/8 通过**，48.62 s（测试耗时 48.13 s） |
| `npm --prefix tests run test:api` | 245 项：**241 通过 / 1 失败（D8b）/ 3 Linux R32 跳过**，170.21 s（测试耗时 168.99 s），重跑日志 `qa-002-fix6-api-full2.log`。首轮全量另有 1 项既有隔离用例里 `local.test.mjs` 动态端口 `bad port` 瞬态失败，单独复跑通过（记 O10，非产品断言失败） |
| `npm --prefix tests run test:browser` | 55 项：**54 通过 / 1 失败 / 0 跳过**，91.47 s（测试耗时 90.44 s）；唯一失败仍为既有 `tests/supplement.browser.cjs:102` R09：`:131` 默认 5 s 超时 `fileChooser.setFiles` 附加 3×7 MiB 缓冲区超时（O8 环境时序复现；上一轮 55/55 曾通过；非产品断言失败，未改产品测试） |
| 产品 `f690228` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=ba882f36872b7d241a2a266b50296f942def3ab433deaab2930ad898de5d021a`，`manifestSha256=4f3b166bde1366c21bde427278c4884d0ad1acdf17a919669d3a2ff648f8e77e`，`revision=f69022850dabba9b05d3ff74f7bfe80d5fbf8ecc` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix6-api-own.log`、`qa-002-fix6-browser-own.log`、`qa-002-fix6-api-full.log`（首轮含 O10 动态端口瞬态）、`qa-002-fix6-api-full2.log`（重跑）、`qa-002-fix6-browser-full.log`、`qa-002-fix6-pack.log`、`qa-002-fix6-verify-release.log`、`qa-002-fix6-npmci.log`。

### 未关闭阻断缺陷

#### D8b（R79 目录配对回归，仍未关闭）：带锚点链接小标题与正文段落的单篇文章被判为 `bookmark`

- 触发（`tests/archive.qa.test.mjs` 用例「R79 D7 修复反例：带锚点链接小标题与正文段落的单篇文章不应被判为书签」）：唯一 `<article>` 内 `<h1>写作方法</h1>` 后连续 4 组 `<h2><a href="#sN">第 N 节 写作方法</a></h2><p>第 N 节正文内容…</p>`（无代码块、无 `og:type=article`/JSON-LD），分别有 `meta author`+`article:published_time` 与无作者元数据；另两版加 `og:type=article` 与代码块作对照。
- 预期：四版均为 `article` 并保留正文段落（有作者/日期且唯一 `<article>` 的单篇文章至少应判 article）。
- 实际：`{"sections-author":"bookmark","sections-plain":"bookmark","sections-og":"article","sections-code":"article"}`；有作者/日期版仍为 `bookmark`、`blocks=undefined`，正文丢失。上一产品 `5ccf6c3` 的独立探针（`qa-probe-old-layout-anchor.mjs`）对有作者/日期版返回 `article` 9 块含 4 节正文与小标题，确认本回归自 `6a120cf` 引入并在 `f690228` 仍存在。
- 根因：`archive-classify.mjs` 的配对分析把 `<h2><a href="#sN">…</a></h2>` + 后续 `<p>` 当作目录标题+摘要对（4 对、覆盖率 8/9）；`primaryParagraphCount` 又把这些配对后的正文 `<p>` 排除得到 0；`hasArticleIdentity` 不再使用作者/日期且要求 `articleElementCount===1 && primaryParagraphCount>=1` 或 `primaryParagraphCount>=2`，均为 false；`repeatedPairEntry`（无代码块）提前返回 `bookmark`。本次 f690228/b8df5eb 只改了 `NON_AUXILIARY_TAGS` 与辅助容器清理，未触及该配对/身份逻辑。
- 建议：目录配对检测排除同页锚点链接（`href` 以 `#` 开头）及文章正文容器内的分节标题/后续段落，或仅对指向其他页面的标题链接计数；保留作者+发布时间/唯一 `<article>` 等强文章身份；`primaryParagraphCount` 不应把正文容器中被标题引导的段落全部排除；补锚点小标题文章回归（有/无作者、有/无 og:type、有/无代码）。

### 通过项与回归

- **D7 增量高亮代码保护通过**：新增用例「R79 D7 增量反例：高亮代码 token.comment、行内注释与含行内 code 的推荐摘要应保留正文和代码原文」通过：文章含作者/日期、4 段正文（含行内 `<code>inline-token</code>`）、`<pre><code class="language-js">` 内 `span.token.keyword`/`span.token.comment` 的高亮代码，以及摘要含行内 `<code>链接</code>` 的 `recommended-posts` 4 组配对。结果 `kind=article`，4 段正文与 `inline-token` 保留，代码块逐字为 `function run() {\n  // keep this explanation\n  return 1;\n}`（两空格缩进与注释保留），推荐阅读标题不进入主正文；`pre` 中 `span.token.comment` 不再被当评论区删除。
- **D8a 已修复（上一轮阻断项关闭）**：`tests/archive.qa.test.mjs` 用例「布局包装类 content-sidebar 等不应被辅助区清理误删而丢失文章正文」转通过：`content-sidebar-wrap`、`content-sidebar`、`sidebar-content`、`page-sidebar-content`、`main-sidebar` 及 `layout-sidebar`、`content-with-sidebar`、`grid-cols-sidebar-content`、`lg:grid-cols-sidebar-content` 均返回 `article` 并保留 4 段正文；`isProtectedContentContainer` 对包含 `article/main/h1/pre` 的容器不整块删除。
- **D7a/D7b/D6 与既有修复保持**：`recommended-posts`（class/id）、`section.related`、`/updates-related`、`/updates-author-time`、`/updates/` 正例与上一轮 25 项通过用例均保持通过；CodeMirror、逐条重试、旧快照入口、目录、恶意页、隔离/备份/SQLite 等回归通过（全量 API 除 D8b 外无失败；全量浏览器除既有 R09 O8 超时外无失败）。
- **范围说明**：本轮针对 b8df5eb/f690228 高亮代码增量与 D8a/D8b 回归；D8a 已按独立测试关闭，D8b 仍未关闭导致整体 FAIL；R72/R75/R76/R77/R79/R80 其余归档范围未改并回归保持。

### 未测 / 跳过 / 观察

- 未测/不在本包：轻回应与追问、模型解读/视频、长期记忆、历史导入、真实 Vault/真实数据、线上部署、真实手机 H01；未对真实公网站点联网；3 个 Linux R32 与 POSIX `chmod` 在 Windows 跳过，Windows ACL 继承。
- O1–O7 保留非阻断；O8 本轮全量浏览器再次出现既有 R09 的 21 MiB `setFiles` 默认 5 s 超时（54/55），上一轮全量 55/55 通过；O9 本轮未出现；O10（新增非阻断环境瞬态）：全量 API 首轮中既有 `tests/isolation.test.mjs:428` 隔离用例因 `tests/local.test.mjs` 动态端口 `bad port` 失败一次，单跑该用例通过（3.33 s），全量重跑通过。
- PR #19 保持 Draft/OPEN/MERGEABLE，未新开 PR、未标 ready、未合并或部署；因本轮 FAIL，未更新 PR #19 正文中的旧 1286786/测试/回执 SHA，仅追加本轮评论。

## D8a/D8b 修复复测 · 产品 d4ae413（2026-12-22）

结论：**PASS（本机；GitHub CI 待核）**。D8a 与 D8b 均已关闭：布局包装类（`content-sidebar-wrap`/`content-sidebar`/`sidebar-content`/`page-sidebar-content`/`main-sidebar` 与布局对照）均返回 `article` 并保留 4 段正文；带同页锚点链接小标题（含首尾空白片段锚点）与正文段落的单篇文章四版（有作者/日期、无作者、`og:type=article`、代码块）均返回 `article` 并保留 4 节正文；普通 `/updates/` 跨页目录仍 `bookmark`。此前修复 D7a/D7b/D6、高亮代码 `span.token.comment`/`span.token.keyword` 原文、推荐摘要行内 `<code>链接</code>` 清理、CodeMirror、逐条重试、旧快照入口与全量回归全部通过。整体 PASS；历史 FAIL/PASS 回执保留，不回填旧版本。

### 版本、接入与差异

- 产品 SHA：`d4ae41315d7622b409565953183bd898b6711950`（分支 `claude/002-archive`，父 merge `3dc3b98` 已合入 QA 测试 `e318e42`/回执 `1fae4a7`，并含 `b8df5eb` 高亮代码保护与 `f690228` 推荐区行内 code 修复；工作区干净）。相对 `f690228` 产品代码仅 2 文件：`archive-classify.mjs` 的 `linkCountOf` 忽略 trim 后以 `#` 开头的同页锚点链接（不把锚点小标题+正文当目录配对），`tests/archive.test.mjs` 增加 3 种布局包装与有/无作者锚点小标题回归（+36/-2）；未新增 ARCH、未改 CI/权限/依赖锁定。产品分支当前 head `cbe5ce6` 是 `d4ae413` 与 QA `61d9f83` 的合并提交（仅带入 QA 文件，无额外产品代码差异）；QA 分支已快进至 `cbe5ce6` 同步该树。
- QA 同一分支 `qa/002-archive`：在原 `61d9f83` 基础上快进到 `cbe5ce6` 后新增独立边界反例测试，测试 SHA `008a3aa48d45646f110868eff62cccfd42e3d073`（`tests/archive.qa.test.mjs` 追加 1 项空白/片段锚点边界与跨页目录对照，共 28 项；`tests/archive.qa.browser.cjs` 保持 8 项；既有 D8a/D8b/D7a/D7b/D6/高亮代码/CodeMirror/逐条重试/旧快照入口用例全部保留）；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`。环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | QA 工作树与干净 detached 发布工作树均通过 |
| `npm run verify:quick` / `npm run lint` | 最终测试 SHA 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | **28/28 通过**，7.54 s（测试耗时 7.26 s）；含 D8a 布局包装 9 对照、D8b 锚点文章 4 版、新增空白/片段锚点边界与 `/updates/` 跨页目录、高亮代码/行内 code 推荐摘要、D7a/D7b/D6/CodeMirror/逐条重试/旧快照入口 |
| 独立 `tests/archive.qa.browser.cjs` | **8/8 通过**，46.24 s（测试耗时 46.01 s） |
| `npm --prefix tests run test:api` | 246 项：**243 通过 / 0 失败 / 3 Linux R32 跳过**，112.32 s（测试耗时 111.49 s） |
| `npm --prefix tests run test:browser` | 55 项：**55 通过 / 0 失败 / 0 跳过**，61.13 s（测试耗时 60.20 s；本轮 O8 未复现） |
| 产品 `d4ae413` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=56fddb39eceda22d14aab0313e72d6dd266c2a5750783a5e7a726b43bbec17ec`，`manifestSha256=b2168d3359e9de32599e2a9ebb38d5cbb7b5bd83e8461fe4fa4b148738faef14`，`revision=d4ae41315d7622b409565953183bd898b6711950` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix7-api-own.log`、`qa-002-fix7-browser-own.log`、`qa-002-fix7-api-full.log`、`qa-002-fix7-browser-full.log`、`qa-002-fix7-pack.log`、`qa-002-fix7-verify-release.log`、`qa-002-fix7-npmci.log`。

### 缺陷关闭核对

- **D8a 关闭**：`tests/archive.qa.test.mjs` 用例「布局包装类 content-sidebar 等不应被辅助区清理误删而丢失文章正文」通过：`content-sidebar-wrap`、`content-sidebar`、`sidebar-content`、`page-sidebar-content`、`main-sidebar` 及布局对照 `layout-sidebar`、`content-with-sidebar`、`grid-cols-sidebar-content`、`lg:grid-cols-sidebar-content` 均 `article`、保留 4 段正文且不混入相关阅读条目；`isProtectedContentContainer` 保护含 `article/main/h1/pre` 的容器不整块删除。
- **D8b 关闭**：`archive-classify.mjs` 的 `linkCountOf` 先 trim 再忽略以 `#` 开头的 href，同页锚点小标题不再计入目录标题+摘要配对；`tests/archive.qa.test.mjs` 用例「带锚点链接小标题与正文段落的单篇文章不应被判为书签」四版 `sections-author`/`sections-plain`/`sections-og`/`sections-code` 均 `article` 且保留 4 节正文。新增独立边界用例「带空白/片段锚点小标题的文章保持 article，跨页目录配对仍为 bookmark」通过：`href` 为 `#s1`、`  #s2  `、` #s3`、`#s4 ` 的 4 节文章仍 `article` 保留 4 节正文，普通 `/updates/` 6 组跨页链接目录仍 `bookmark`（`blocks=undefined`）。
- **既有修复保持通过**：D7a（`recommended-posts` class/id 与 `section.related` 文章保留 4 段正文、不混入相关阅读）、D7b（`/updates-related`、`/updates-author-time` 目录 `bookmark`，`/updates/` 正例 `bookmark`）、高亮代码 `span.token.comment`/`span.token.keyword` 两空格缩进注释逐字保留与推荐摘要行内 `<code>链接</code>` 清理（测试 27）、D6 原例、CodeMirror 块行保真、逐条重试/旧快照入口全部通过。

### 范围、未测与观察

- 本轮针对 D8a/D8b 及既有 `b8df5eb`/`f690228` 增量的合并树复测；R72/R75/R76/R77/R79/R80 归档用例与全量回归通过（包含 R01–R71 既有功能、Vault/SQLite、安全与隔离回归）。轻回应/追问、模型解读/切换、视频、长期记忆、历史导入、真实数据、线上部署、真实手机 H01 不在本包/未测。
- 仅临时 Vault/数据目录与合成输入，未联网真实公网站点、未访问正式库；3 个 Linux R32 与 POSIX `chmod` 在 Windows 跳过，Windows ACL 继承；真实 GitHub Actions 结果与分支保护由派单方核对。
- O1–O10 观察保留非阻断：O8（既有 `supplement.browser.cjs` R09 21 MiB `setFiles` 5 s 环境时序超时）本轮未复现（全量浏览器 55/55）；O9（图片请求偶发 `ECONNRESET`）与 O10（既有隔离用例中 `local.test.mjs` 动态端口 `bad port` 瞬态）本轮均未出现。
- 产品 `d4ae413` 工作树干净，PR #19 保持 Draft；按派单要求更新 PR #19 正文为最新产品/测试/回执 SHA 与范围结果，未标 ready、未新开 PR、未合并或部署。

## D8b 修复并合入 QA 最新测试/回执复测 · 产品 cbe5ce6（2026-12-22）

结论：**PASS（本机；GitHub CI 待核）**。产品 `cbe5ce6e55315c3b760d7d8abd5a2cc538b812dc`（merge `d4ae413` 与 QA `61d9f83`）在干净工作树复核通过：D8b 修复（配对检测忽略 trim 后以 `#` 开头的同页锚点 href）与 D8a 布局包装保护、`b8df5eb` 高亮代码保护、`f690228` 推荐区行内 code 清理均有效；完整 QA API 28/28、QA 浏览器 8/8、全量 API 246 项 243 通过/0 失败/3 Linux R32 跳过、全量浏览器 55/55、`pack:release`/`verify:release` 全部通过。此前的 `d4ae413` PASS 回执保留，本次按派单最新产品 `cbe5ce6` 重新绑定测试/回执；产品分支随后快进到 `b78ce96`（含 QA 测试 `008a3aa` 与上一份回执，产品代码与 `cbe5ce6` 相同，无新增产品差异）。

### 版本、接入与差异

- 产品 SHA：`cbe5ce6e55315c3b760d7d8abd5a2cc538b812dc`（分支 `claude/002-archive`，merge 父 `d4ae413` 与 QA `61d9f83`；`cbe5ce6` 相对 `d4ae413` 仅带入 QA `tests/README.md`、`tests/archive.qa.test.mjs`（27 项）、`tests/evidence-002-archive.md`；产品代码相对 `d4ae413` 无差异，相对 `f690228` 仅 `archive-classify.mjs` 的 `linkCountOf` 忽略 `#` 锚点与 `tests/archive.test.mjs` 回归 +36/-2；未新增 ARCH、未改 CI/权限/依赖锁定；工作区干净）。复测时 `claude/002-archive` 工作区实际 HEAD 为 `b78ce96`（其父 `cbe5ce6`，仅多 QA 测试 `008a3aa` 与上一份回执），产品代码与 `cbe5ce6` 相同；打包校验在 `cbe5ce6` 干净 detached 工作树执行。
- QA 同一分支 `qa/002-archive` 当前 HEAD `b78ce96`；测试 SHA 保持 `008a3aa48d45646f110868eff62cccfd42e3d073`（在 `cbe5ce6` 基础上新增空白/片段锚点边界反例，API 共 28 项；`tests/archive.qa.browser.cjs` 保持 8 项；历史测试 `e318e42`/`e427dbe` 与回执 `1fae4a7`/`61d9f83`/`b78ce96` 均保留）；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive.md`，形成最新回执 SHA。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`。环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge（Playwright 1.65.1）390×844 与 1280×800；仅临时 Vault/数据目录与合成样例，未访问正式库、真实 Vault 或真实公网站点。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | QA 工作树（上一轮记录）与 `cbe5ce6` 干净 detached 发布工作树均通过 |
| `npm run verify:quick` / `npm run lint` | 当前 HEAD `b78ce96` 与测试 SHA 再次退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive.qa.test.mjs` | **28/28 通过**，本轮复跑 6.75 s（测试耗时 6.52 s）；含 D8a 布局包装 9 对照、D8b 锚点文章 4 版 + 空白/片段锚点边界、高亮代码/行内 code 推荐摘要、D7a/D7b/D6/CodeMirror/逐条重试/旧快照入口 |
| 独立 `tests/archive.qa.browser.cjs` | **8/8 通过**，46.24 s（同一 `cbe5ce6` + 测试 `008a3aa` 树；日志 `qa-002-fix7-browser-own.log`） |
| `npm --prefix tests run test:api` | 246 项：**243 通过 / 0 失败 / 3 Linux R32 跳过**，112.32 s（同一 `cbe5ce6` + 测试 `008a3aa` 树；日志 `qa-002-fix7-api-full.log`） |
| `npm --prefix tests run test:browser` | 55 项：**55 通过 / 0 失败 / 0 跳过**，61.13 s（同一 `cbe5ce6` + 测试 `008a3aa` 树；日志 `qa-002-fix7-browser-full.log`；O8 未复现） |
| 产品 `cbe5ce6` 干净 detached 工作树 `pack:release` | 通过：`files=1373`，`packageSha256=f257e6d6d779c5c6affb0b1b029d5982cb757357b0f093173dafbc010a1b66c3`，`manifestSha256=12a32bc00ae277f41b91b6ecdb5f656d3b66610a78bd8539470ffb61d2a9c605`，`revision=cbe5ce6e55315c3b760d7d8abd5a2cc538b812dc` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-fix8-api-own.log`、`qa-002-fix8-pack.log`、`qa-002-fix8-verify-release.log`、`qa-002-fix7-api-own.log`、`qa-002-fix7-browser-own.log`、`qa-002-fix7-api-full.log`、`qa-002-fix7-browser-full.log`。

### 通过项核对

- **D8b 关闭**：`archive-classify.mjs` 的 `linkCountOf` 先 trim 再忽略以 `#` 开头的同页锚点 href；`sections-author`、`sections-plain`、`sections-og`、`sections-code` 四版锚点小标题文章均 `article` 并保留 4 节正文；新增边界用例 `#s1`、`  #s2  `、` #s3`、`#s4 ` 四节文章仍 `article`，普通 `/updates/` 跨页目录仍 `bookmark`（`blocks=undefined`）。
- **D8a 关闭**：`content-sidebar-wrap`、`content-sidebar`、`sidebar-content`、`page-sidebar-content`、`main-sidebar` 与 4 个布局对照均 `article` 并保留 4 段正文。
- **高亮代码与推荐区**：`pre > code.language-js` 内 `span.token.comment`/`span.token.keyword` 的两空格缩进与注释逐字保留；正文行内 `<code>inline-token</code>` 保留；摘要含行内 `<code>链接</code>` 的 `recommended-posts` 仍被清理，4 段正文保留且无相关阅读标题。
- **既有修复与回归**：D7a/D7b/D6、CodeMirror、逐条重试、旧快照入口、目录分类、恶意页安全、隔离/备份/SQLite 与性能/质量/架构/发布用例如期通过；全量 API 0 失败、全量浏览器 0 失败。

### 未测 / 观察 / 下一步

- 未测/不在本包：轻回应与追问、模型解读/切换、视频、长期记忆、历史导入、真实数据、线上部署、真实手机 H01；仅临时 Vault/数据目录与合成输入，未联网真实公网站点、未访问正式库；3 个 Linux R32 与 POSIX `chmod` 在 Windows 跳过，Windows ACL 继承。
- O1–O10 观察保留非阻断；O8/O9/O10 本轮未复现。
- PR #19 保持 Draft；已按派单更新正文为最新产品 `cbe5ce6`/测试 `008a3aa`/本回执 SHA 与范围结果并补评论，未新开 PR、未标 ready、未合并或部署。
