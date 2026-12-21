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
