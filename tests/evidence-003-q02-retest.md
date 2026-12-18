# 003 Q02 修复复验证据（R45–R52，随包 R58–R60；O4 修复）

- 结论：**PASS**。O4 已修复：文件 URL、百分号编码测试路径、绝对路径测试路径与不可静态解析动态导入均被拒绝且测试模块不执行；合法查询串/片段/百分号编码相对产品依赖无误报；首轮全部独立反例与 R45–R52/ARCH-00 规则无回归。
- 产品 SHA：`9e23cec795c4a958fca594f098d7c31431f699a5`（直接继承首轮 QA 回执 `8b139c445c93621bc0723131ff432fa4ecd05fb7`）
- 基线/首轮回执：`8b139c445c93621bc0723131ff432fa4ecd05fb7`（对应首轮产品 `d0e102bc0dc77c270d544e97df14a284485e0245`，测试 `e0b32237224ba468f58cd3f8ed0fc66a98139b1e`）
- QA 测试 SHA：`7c88d65490d502a897324fa511e39a2fac0b3f30`（在 QA 原 HEAD `8b139c4` 干净快进到产品 `9e23cec` 后，保留原有 23 项并在 `tests/architecture.qa.test.mjs` 追加 9 项 O4 独立复验）
- 复验回执提交：本文件与 `tests/README.md` 追加记录所在提交（完整 SHA 见工作台 handoff 与回复）
- QA 工作树：`D:/orcaWorkspace/Personal Cognitive System/qa-003-engineering-quality`，分支 `qa/003-engineering-quality`；未修改产品或主目录，未从远端旧 QA 取产品。
- 环境：本机 Windows；Node `v24.24.0`；npm `12.2.3`；Playwright `1.65.1` + 已安装 Microsoft Edge（390×844 触屏）；Git 继承 `core.autocrlf=true`。所有测试使用临时目录/合成副本，执行前清除 `JOURNAL_*`、`SHIJI_*`，未读写真实 Vault、个人库、凭据或正式服务。

## 1. 接续、工作流原文与差异审查

### 1.1 工作流原文与适用要求

本轮在 QA 工作树运行 `node "F:/AI Workplace/scripts/workbench.mjs" context`，逐个重新打开并核对三份工作台原文及项目原文：

- `F:/AI Workplace/projects/pcs/README.md`：003 按包执行 Q06 与独立 QA；Q01 已由 PR #9 合入 main `c6e0d6d`；Q02 基于该主线沿用 `claude/003-engineering-quality`；按产品/测试/回执三 SHA 区分结论，旧回执只证明对应版本；Q03/O2 留待后续，Q05/Q04 未开始。采用为本轮范围与版本依据。
- `F:/AI Workplace/coordination.md`：实际工作目录先 context；核对工单、分支、完整 SHA 与最近交接；复用已有 QA 工作树/分支；QA 交接需带 `productSha`、`testSha`、`result`、证据与回执版本，缺测试版本不得报通过。采用为接续与 handoff 依据。
- `F:/AI Workplace/development.md`：固定版本、输入、配置与预期，在隔离合成副本只读回放，只改一个条件并记录输入摘要与可观察结果；分开记录工程检查、未测部分与证据位置。采用为 O4 反例设计与证据记录依据。
- 项目原文：`docs/tasks/003-engineering-quality.md`（R45–R52 与 Q06 R58–R60，与首轮一致）、`docs/architecture.md`（本轮更新了 R50/未知依赖跳过迁移加载的说明）、`CLAUDE.md`、`tests/README.md`。本轮产品只改 scripts/docs/tests，未改任何业务源码、构建入口、资源 URL、存储格式或生产部署。

### 1.2 Q06 R58 高风险定级与实际差异

修复直接修改质量规则、依赖分类与迁移加载跳过逻辑，按最高风险（质量规则）复核。独立核对 `8b139c4..9e23cec` 差异：4 个文件，+52/-8：

- `scripts/check-architecture.mjs`：引入 `node:url`；新增导出 `hasUnknownDependency(issues)`（识别 `[R45-R52 ARCH-00]` 分类问题）；`classifyDependency` 对相对、`path.isAbsolute` 或 `file:` 说明符用 `new URL(specifier, base)` / `fileURLToPath`（Windows 盘符绝对路径用 `path.resolve`）解析，解析失败归为 unknown；先按 `path.relative(root/tests, resolved)` 判定是否 `tests/` 子树（含百分号编码/查询串/片段），是则归为 test 并返回 `tests/<rel>`；非相对且非测试路径仍归 unknown；相对路径继续原有产品/测试目录外/非产品/缺失/生成物分类。
- `scripts/verify-quick.mjs`：发现 R50 测试依赖仍跳过 Worker 构建与迁移加载；新增当没有 R50 但存在 unknown/ARCH-00 问题时跳过 `checkMigrations`，输出 `ARCH-00: skipped migration loading until dependencies can be classified.` 并保持非零退出。
- `docs/architecture.md`：同步说明测试路径识别包括文件 URL、百分号编码、查询串与片段；存在无法分类依赖时跳过迁移清单加载并报告失败。
- `tests/architecture.test.mjs`：追加 3 项开发侧回归（file URL、encoded、dynamic），保留原有 26 项；未改弱既有断言。
- QA 侧保留首轮全部 23 项独立用例并新增 9 项 O4 复验（覆盖文件 URL/编码/绝对路径/不可静态解析动态导入、Worker 链边界与合法编码产品依赖），未修改产品代码。

## 2. O4 修复复验结果（新增 9 项独立用例，全部通过）

独立用例文件：`tests/architecture.qa.test.mjs`（共 32 项：原 23 项 + 新 9 项；均在 `os.tmpdir()` 合成副本运行 `scripts/verify-quick.mjs --root <副本>`，仅复制 `node_modules/globals`，清除 `JOURNAL_*`/`SHIJI_*`）。所有反例都断言退出码非零、输出包含指定规则/文件/原因/推荐入口（或跳过提示），排除 `cannot parse product module…`/`browser JavaScript failed to compile` 等无关语法/构建错误，并用测试文件顶层写哨兵确认测试模块未被执行。

| 复验输入（合成副本） | 期望 | 实际 | 状态 |
| --- | --- | --- | --- |
| `migrations.mjs` 顶层 `import "<file:///.../tests/search.test.mjs?qa=1#probe>";`，该测试顶层写哨兵 | 报 R50 测试依赖，跳过 Worker/迁移加载，退出非零，哨兵不存在 | 退出 1，`[R50 ARCH-06] migrations.mjs: line 1 ... (migrations.mjs -> tests/search.test.mjs)`，`R50: skipped Worker build and migration loading`，哨兵不存在（未输出 `TEST_MODULE_EXECUTED`） | 通过 |
| `migrations.mjs` 导入百分号编码相对测试路径 `./tests/%73earch.test.mjs?qa=1#probe` 与 `./%74ests/search.test.mjs#fragment`（逐项副本） | 均报 R50、目标 `tests/search.test.mjs`，跳过加载且不执行 | 两项均退出 1，`[R50 ARCH-06]` 指向 `tests/search.test.mjs`，跳过 Worker/迁移加载，哨兵均不存在 | 通过 |
| `migrations.mjs` 导入 Windows 绝对路径测试模块 `C:\\...\\tests\\search.test.mjs` | 报 R50，跳过加载且不执行 | 退出 1，`[R50 ARCH-06]` 目标 `tests/search.test.mjs`，跳过 Worker/迁移加载，哨兵不存在 | 通过 |
| Worker 链 `api.mjs` 导入带查询串文件 URL 测试模块 | 报 R50，跳过 Worker 构建与迁移加载，无 R43，哨兵不存在 | 退出 1，`[R50 ARCH-06] api.mjs ... (api.mjs -> tests/search.test.mjs)`，`R50: skipped Worker build and migration loading`，未出现 `[R43]`/`Worker build failed`，哨兵不存在 | 通过 |
| `migrations.mjs` 不可静态解析动态导入：`const qaDynamicTarget="./tests/search.test.mjs"; await import(qaDynamicTarget);` | 报 ARCH-00，跳过迁移加载，退出非零，测试不执行 | 退出 1，`[R45-R52 ARCH-00] migrations.mjs: line 2: dynamic import cannot be statically resolved`，`ARCH-00: skipped migration loading until dependencies can be classified.`，无 R50，哨兵不存在 | 通过 |
| `migrations.mjs` 静态导入中间产品模块 `qa-migrate-helper.mjs`，该模块顶层不可静态解析动态导入测试 | 报 ARCH-00（中间文件），跳过迁移加载，测试不执行 | 退出 1，`[R45-R52 ARCH-00] qa-migrate-helper.mjs: line 2 ...`，`ARCH-00: skipped migration loading...`，无 R50，哨兵不存在 | 通过 |
| Worker 链 `api.mjs` 不可静态解析动态导入测试（导出函数内 `import(variable)`） | 报 ARCH-00，构建验证不执行测试，退出非零 | 退出 1，`[R45-R52 ARCH-00] api.mjs: line 2: dynamic import cannot be statically resolved`，哨兵不存在 | 通过 |
| 合法产品依赖：新增 `qa-query-target.mjs`，未引用产品模块以 `./qa-query-%74arget.mjs?qa=1#frag` 导入它 | 分类为产品相对依赖并通过，不跳过迁移检查 | 退出 0，`verify:quick passed: ... R45-R52 architecture rules.`，输出无 `skipped migration loading` | 通过 |
| 文件 URL 指向非测试产品模块 `search.mjs`（未引用模块） | 仍按未知依赖 ARCH-00 拒绝，不静默通过，跳过迁移加载，退出非零 | 退出 1，`[R45-R52 ARCH-00] qa-file-url-product.mjs: line 1: unknown dependency "file:///..."`，`ARCH-00: skipped migration loading...`，哨兵不存在 | 通过 |

原有 23 项 R45–R52/ARCH-00 独立正反例与开发侧 29 项架构用例在本产品上全部通过：R45 间接/动态/内置外部、R46 间接存储、R47 中间与模板动态 Node 内置、R48 中间再导出依赖 vault、R49 双向间接互导、R50 再导出与哨兵跳过、R51 四模块环、R52 未登记动态依赖与登记正例、ARCH-00 未知依赖不静默通过均保持。

额外合成边界探测（`shiji-q02-retest-probes-20261218.log`，仅探测日志，未改仓库）：`api.mjs` 以 Windows 反斜杠字样 `.\\\\tests\\\\search.test.mjs` 导入测试时，退出 1，报 `[R45-R52 ARCH-00]` 未知依赖与 `[R43] Worker build failed: Could not resolve`，哨兵未执行；说明该非标准写法仍被拒绝且不执行，但未归类为 R50，仅记为 O5 边界提示。

## 3. 执行命令、计时与完整回归（R60）

所有命令前清除 `JOURNAL_*`、`SHIJI_*`；仅使用临时目录/合成副本，不启动用户服务，不读写真实 Vault/数据/凭据。

| 场景/命令 | 结果 | 耗时 | 说明与日志 |
| --- | --- | --- | --- |
| 工作树 `npm ci` / `npm --prefix tests ci` | 通过（退出 0） | 4.50 s / 1.68 s | `shiji-q02-retest-baseline-20261218.log` |
| 产品 `9e23cec`（未加 QA 新用例）`npm run verify:quick` | 通过（退出 0） | 2.54 s | 同上；不启动用户服务 |
| 测试 SHA `7c88d65` QA 独立架构套件 `node --test tests/architecture.qa.test.mjs` | **32/32 通过**（退出 0） | 51.09 s | `shiji-q02-retest-qa-arch-20261218.log`（原 23 + 新 9） |
| 测试 SHA `7c88d65` `npm run verify:quick` | 通过（退出 0） | 1.83 s | `shiji-q02-retest-quick-20261218.log` |
| 测试 SHA `7c88d65` 完整 `npm --prefix tests test` | **通过（退出 0）** | 146.84 s | API 160 项：157 通过、0 失败、3 个 Linux 跳过（108.87 s）；浏览器 34 项全通过（35.68 s）；较首轮 148 项 API 新增开发 3 + QA 9 = 12 项，无回归；`shiji-q02-retest-full-20261218.log` |
| 开发自检对照（仅引用送测信息） | 开发自报通过 | 自报 quick 1.71 s、质量 103 项 | 103 = 原质量 51 + 开发架构 29 + 首轮 QA 架构 23；本轮独立追加 QA 9 项后实测为上表数字，未以自报替代验收 |
| 执行阶段墙钟 | — | 约 4.5 分钟（首条日志 17:20:59 至末条正式日志 17:25:12，不含探测与写作） | 不含原文阅读、差异审查、O4 用例设计、回执与回复编写 |

R60 漏报/误报记录：首轮 O4 缺陷已由新 SHA `9e23cec` 修复并独立复验关闭；本轮未发现必测项的正反例漏报或误报，全量回归无波动。未测得需裁剪套件的瓶颈，保留完整套件；O3 仍仅为格式层依赖白名单建议，O2 留待 Q03。

## 4. R58–R60 逐项落实

| 编号 | 落实与证据 |
| --- | --- |
| R58 | 先核对工作流原文、原始目标和 `8b139c4..9e23cec` 实际差异与业务代码未变，再对照开发自检；按高风险质量规则复核，低/中/高样例沿用首轮证据（Q02 为高），未以开发自检替代 |
| R59 | 结论绑定当前产品 `9e23cec`、测试 `7c88d65` 与本回执提交；每项含合成输入、期望、实际退出码、规则/原因/跳过提示、哨兵结果与日志。首轮 d0e102b/8b139c4 的 PASS 只证明首轮；新旧版本均独立执行，本轮全部 32 项 QA 架构用例与全量回归通过。失败断言同时校验非零退出码、指定规则/文件/原因（或明确跳过提示），并排除无关语法/构建错误；未忽略退出码 |
| R60 | 快速检查、QA 独立套件、完整回归与执行墙钟均记录（第 3 节）；O4 漏报已补回归并独立验证；O3/O5 与未运行项单列（第 5/6 节）；完整套件保留执行 |

## 5. 非阻塞提示与边界

- **O4（已关闭）**：首轮记录的 file: URL 测试导入报 ARCH-00 且迁移加载执行测试哨兵的问题，在产品 `9e23cec` 已修复：文件 URL、百分号编码/绝对路径测试依赖归为 R50 并跳过 Worker/迁移加载；任何不可静态解析动态导入等未知依赖存在时跳过迁移加载；哨兵测试均未执行。
- **O3（仍为建议）**：格式层允许 Node 内置白名单不在本轮修复范围；本轮未将其记作必测通过项或失败项。
- **O5（新增边界提示，不计失败）**：Windows 反斜杠写法的相对测试导入（如 `import ".\\tests\\search.test.mjs"`）仍报 `[R45-R52 ARCH-00]` 未知依赖并因 Worker 构建 `Could not resolve` 失败，未被归类为 R50，但退出非零且哨兵未执行；若后续要覆盖非标准分隔符写法，可并入测试路径识别加固。

## 6. 跳过、未运行与限制

- 3 个仅 Linux 的 Tailscale 服务端用例（R32 相关）在 Windows API 中按平台跳过（`skipped 3`），本轮未在 Linux 重跑。
- R32/R33 服务器专用用例、真实 Caddy HTTPS、Tailscale Serve、systemd、`test:private-https`、`test:live`、`vault-server-check.mjs`、Q05 发布包、Q04、H01 手机真机与远端 CI 不在本轮范围，未运行。
- Q03 与 O2 根包钩子留待 Q03；浏览器仅本机 Microsoft Edge（Playwright 1.65.1，Windows，390×844），未覆盖其它浏览器或真机。
- 未推送、未发 PR、未合并到 main、未部署；主目录与其它工作树未改动；未读写真实 Vault、个人库、凭据或正式服务。

## 7. 证据文件位置

- 独立用例：`tests/architecture.qa.test.mjs`（32 项；`tests/package.json` 的 `test:api` 已发现）
- 首轮证据保留：`tests/evidence-003-q02.md`；本复验证据：`tests/evidence-003-q02-retest.md`；验收单与回执行：`tests/README.md`
- 运行日志（`%TEMP%/opencode/`）：
  - `shiji-q02-retest-baseline-20261218.log`（npm ci、tests ci、基线 verify:quick）
  - `shiji-q02-retest-qa-arch-20261218.log`（QA 独立架构套件 32 项）
  - `shiji-q02-retest-quick-20261218.log`（最终测试 SHA verify:quick）
  - `shiji-q02-retest-full-20261218.log`（最终测试 SHA 完整回归）
  - `shiji-q02-retest-probes-20261218.log`（额外合成边界探测）
