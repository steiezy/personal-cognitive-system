# 002-A 第一包「公开文章归档」独立验收证据

日期：2026-12-21。执行者：Orca「测试负责人」。首次验收结论：**FAIL（本机）**（绑定产品 `f4d374c`），阻断缺陷 D1/D1b、D2、D3a/D3b；修复后复测结论：**PASS（本机；GitHub CI 待核）**（绑定产品 `1286786`，见文末「修复复测」）。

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
