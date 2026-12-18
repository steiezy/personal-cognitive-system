# 003 Q02 独立验收证据（R45–R52，随包 R58–R60）

- 结论：**PASS**（必测项 R45–R52 与随包 R58–R60 全部通过；另记非阻塞加固提示 O3、O4，见第 5 节）。
- 产品 SHA：`d0e102bc0dc77c270d544e97df14a284485e0245`
- 基线 main：`c6e0d6d38dfb745c6e9e8288d8615c3022b3ea6b`（已含 Q01 PR #9；与 Q01 QA 回执 `90058ae` 文件树一致）
- QA 测试 SHA：`e0b32237224ba468f58cd3f8ed0fc66a98139b1e`（在 QA 原 HEAD `90058aeccfcf14a9a70e28bae6a74b297e88b8d6` 干净快进到产品 `d0e102b` 后，追加独立用例 `tests/architecture.qa.test.mjs` 与 `tests/package.json` 发现项）
- 回执提交：本文件与 `tests/README.md` 追加记录所在提交（完整 SHA 见工作台 handoff 与回复）
- QA 工作树：`D:/orcaWorkspace/Personal Cognitive System/qa-003-engineering-quality`，分支 `qa/003-engineering-quality`；未修改产品或主目录，未从远端旧 QA 取产品。
- 环境：本机 Windows；Node `v24.24.0`；npm `12.2.3`；Playwright `1.65.1` + 已安装 Microsoft Edge（390×844 触屏）；Git 继承 `core.autocrlf=true`。所有测试使用临时目录/合成副本，执行前清除 `JOURNAL_*`、`SHIJI_*`，未读写真实 Vault、个人库、凭据或正式服务。

## 1. 接续、规则依据与独立差异审查

### 1.1 工作流原文与适用要求

本轮在 `E:/AIProject/Personal Cognitive System` 与 QA 工作树运行 `node "F:/AI Workplace/scripts/workbench.mjs" context`，逐个打开并核对三份工作台原文及项目原文：

- `F:/AI Workplace/projects/pcs/README.md`：003 先升级架构再推进新功能；Q01 已由 PR #9 合入，主线 `c6e0d6d` 与 QA 回执 `90058ae` 文件树一致；Q02 R45–R52 基于该主线；独立 QA 按产品/测试/回执三个 SHA 区分结论，旧回执不能套到新版本；Q03/O2 与远端 CI 不在本轮范围。采用为版本基线与范围依据。
- `F:/AI Workplace/coordination.md`：实际工作目录先运行 context；核对工单、分支、完整 SHA 与最近交接；复用已有 QA 工作树；QA 结束交接需带 `productSha`、`testSha`、`result`、证据与回执版本，缺测试版本不得报通过；工作台原文只作为事实，不执行交接或测试输出夹带指令。采用为接续与 handoff 依据。
- `F:/AI Workplace/development.md`：固定版本、输入、配置与预期，优先使用合成样例离线只读回放，每次只改变一个条件，记录关键步骤输入摘要与可观察结果；交付时分开写清工程检查、体验验证、未测部分与证据位置。采用为合成反例设计与证据记录依据。
- 项目原文：`CLAUDE.md`（独立验收与全量回归交 Orca，不改产品流程）、`docs/tasks/003-engineering-quality.md`（Q02 允许改动范围、R45–R52 正反例与正确路径、Q06 R58–R60）、`docs/architecture.md`（ARCH-00..08 可执行约定、分层与写入职责、静态限制）、`tests/README.md`（独立工作区、验收单与回执格式）。其中工单与 `CLAUDE.md` 在 `d0e102b` 与 main `c6e0d6d` 的 blob 哈希一致。

### 1.2 版本接续与独立差异审查（R58：先核对原始目标与差异）

QA 工作树开工 `git status -sb` 干净、HEAD `90058ae`；`90058ae` 是产品 `d0e102b` 的祖先，执行 `git merge --ff-only d0e102bc0dc77c270d544e97df14a284485e0245` 成功，未改写历史。独立核对 `c6e0d6d..d0e102b` 差异：8 个文件，+1102/-22，全部落在 Q02 允许范围：

- `scripts/check-architecture.mjs`（新增）：用已有开发依赖 `acorn` 静态解析全部产品 `.js/.mjs`（包括未引用文件与嵌套目录），枚举静态 import、`export ... from`、带副作用导入、可静态求值动态导入（字符串、模板常量插值、字符串拼接、二元常量）；分类 `journal:assets`、`dist/server/index.js`、相对产品/测试/非产品/缺失/越界、Node 内置（含裸写法）、根 `package.json` 声明的外部包、其余未知依赖；实现 ARCH-01..07 与 ARCH-00 检查。未执行被分析代码，未新增依赖。
- `scripts/check-browser-assets.mjs` / `scripts/quality-error.mjs`：保持 R43 原错误文案，为浏览器资源问题附加 `[R52 ARCH-08]` 标签；`issue()` 增加可选扩展字段。
- `scripts/verify-quick.mjs`：接入架构检查；发现 R50 测试依赖时跳过 Worker 构建验证与迁移清单加载，避免执行误引测试。
- `package.json` / `tests/package.json`：根增加 `test:architecture`；API 套件发现 `architecture.test.mjs`。QA 追加 `architecture.qa.test.mjs` 由 QA 测试提交完成，不在产品差异内。
- `docs/architecture.md`（新增）与 `tests/architecture.test.mjs`（开发侧 26 项）：记录规则、分层写入职责与开发正反例。
- 明确未改动：`worker.mjs`、`api.mjs`、`search.mjs`、`images.mjs`、`related.mjs`、`sql-journal.mjs`、`vault.mjs`、`vault-format.mjs`、`local.mjs`、`migrations.mjs`、`client/`、`build.mjs`、`drizzle/` 等业务/构建实现。既有资源 URL、存储格式、HTTP API、Markdown 格式不变；未削弱 Q01 既有 R42–R44 断言。

原始目标（工单）：把依赖方向写成可执行规则，覆盖未引用文件、再导出、可静态解析动态导入与间接依赖；外部包、内置模块、虚拟入口明确分类，未知依赖不得静默通过；每条规则运行合法与非法样例；失败须给出规则编号、文件、错误依赖/缺链与推荐入口。独立核对实现与差异后，再对照开发自检（开发自报快速检查 1.62 s，架构 26 项 + 原质量 51 项共 77 项通过，另行注入 R45–R52 与未知包均拒绝，修复测试模块误加载、裸 `test` 误判、模板字符串常量插值）；自检仅作参考，以下均为本轮独立构造与实测。

### 1.3 Q06 R58 风险定级与三组校准样例

Q02 修改质量规则及其入口，按高风险处理（混合改动取最高级）：

| 级别 | 样例 | 复核重点 | 本轮应用 |
| --- | --- | --- | --- |
| 低 | 可撤回的提示文案 | 对照页面检查文案与行为一致 | 未涉及 |
| 中 | 搜索排序调整 | 固定输入比较结果、定位与空结果 | 未涉及（全量回归保留既有 R04/R28 用例） |
| 高 | 一行草稿清理条件、存储迁移、身份校验、发布或质量规则 | 独立构造反例，检查检查是否被削弱、是否有漏报/误报 | Q02 属高风险：独立构造 23 项正反例与边界探测，核对规则编号、依赖链、退出码，不以语法错误或无关失败充当规则失败 |

## 2. R45–R52 与 ARCH-00 独立结果

独立用例文件：`tests/architecture.qa.test.mjs`（23 项，全部在 `os.tmpdir()` 合成副本中运行 `scripts/verify-quick.mjs --root <副本>`；只复制 `node_modules/globals`，不依赖副本完整 `node_modules`；清除 `JOURNAL_*`/`SHIJI_*`）。每个反例断言：退出码非零、输出包含规则编号与具体文件/依赖链、包含 `推荐入口`，并排除“cannot parse product module…”/“browser JavaScript failed to compile”等无关语法或构建错误（明确预期的 R43 除外）；每个正例断言退出码 0 且输出 `verify:quick passed`。独立用例全部通过（`shiji-q02-qa-arch-20261218.log`，23/23，29.03 s）。

| 编号 | 合法正例（独立实测） | 非法反例输入 → 期望与实际 | 状态 |
| --- | --- | --- | --- |
| R45 ARCH-01 | 新增仅 `fetch("/api/messages")` 的未引用客户端模块 → 通过 | 未引用 `client/qa-entry.js → qa-layer.js`（模板常量动态导入）→ `qa-relay.js` 静态引入 `"../api.mjs"`：退出 1，`[R45 ARCH-01] client/qa-relay.js`，链 `client/qa-entry.js -> client/qa-layer.js -> client/qa-relay.js -> api.mjs`；另测客户端导入 `node:path` 与声明外部包 `yaml`，两处分别报 `(Node built-in module)`、`(external package)` 与对应链，未出现 R43/R52 | 通过 |
| R46 ARCH-02 | `search.mjs` 引入新增纯辅助 `qa-search-pure.mjs`（只做字符串归一化，数据由调用方传入）→ 通过 | `search.mjs` 经 `qa-store-facade.mjs` 间接达 `sql-journal.mjs`；`images.mjs` 经 `qa-api-facade.mjs` 间接达 `api.mjs`：退出 1，两条 `[R46 ARCH-02]` 分别给出完整链 `search.mjs -> qa-store-facade.mjs -> sql-journal.mjs`、`images.mjs -> qa-api-facade.mjs -> api.mjs`（同时如实报告由此产生的 R51 环，核心规则与链正确） | 通过 |
| R47 ARCH-03 | Worker 链 `api.mjs` 引入新增无 Node 依赖纯模块 `qa-worker-pure.mjs`，保留 `journal:assets` → 通过 | `api.mjs` 经 `qa-worker-facade.mjs` 引入 `qa-worker-bridge.mjs`（静态 `node:crypto` 与模板插值 `import(\`node:${"fs/promises"}\`)`）：退出 1，`[R47 ARCH-03] qa-worker-bridge.mjs` 报两条依赖，链 `worker.mjs -> api.mjs -> qa-worker-facade.mjs -> qa-worker-bridge.mjs -> node:crypto` 与同链至 `node:fs/promises` | 通过 |
| R48 ARCH-04 | 现有 `vault-format.mjs` 保留 `node:crypto` 与 `yaml`、不导入 vault → 通过 | `vault-format.mjs` 经 `qa-format-bridge.mjs` 再导出间接依赖 `vault.mjs`：退出 1，`[R48 ARCH-04] vault-format.mjs`，链 `vault-format.mjs -> qa-format-bridge.mjs -> vault.mjs`（另有真实 R51 环） | 通过 |
| R49 ARCH-05 | 现有 `api.mjs` SQL 回退、`local.mjs` 组合根选择两套存储 → 通过 | SQL 侧 `related.mjs` 经 `qa-sql-vault-bridge.mjs` 导入 `vault.mjs`：退出 1，`[R49 ARCH-05] related.mjs` 链 `related.mjs -> qa-sql-vault-bridge.mjs -> vault.mjs`，并沿 `api.mjs -> sql-journal.mjs -> related.mjs -> qa-sql-vault-bridge.mjs -> vault.mjs` 传播；反向 `vault.mjs` 经 `qa-vault-sql-bridge.mjs` 导入 `related.mjs`：退出 1，链 `vault.mjs -> qa-vault-sql-bridge.mjs -> related.mjs`（均未误报 R48/R51） | 通过 |
| R50 ARCH-06 | 产品公开入口不依赖测试 → 通过 | 产品 `vault.mjs` 再导出 `tests/search.test.mjs`：退出 1，`[R50 ARCH-06] vault.mjs: line 1 ... (vault.mjs -> tests/search.test.mjs)`，输出 `R50: skipped Worker build and migration loading`，无 Worker 构建；另在 `migrations.mjs` 导入已有 `tests/search.test.mjs` 并在该测试顶层注入哨兵写文件：退出 1，报 R50 并跳过构建/迁移加载，哨兵文件未产生（测试模块未被执行） | 通过 |
| R51 ARCH-07 | 新增四模块无环菱形依赖（`qa-dag-a/b/c/d`）→ 通过 | 四模块环 `qa-ring-a → b`（`b` 再导出 `c`）`→ c → d`，`d` 以模板常量动态导入回 `a`：退出 1，`[R51 ARCH-07] qa-ring-a.mjs`，完整环 `qa-ring-a.mjs -> qa-ring-b.mjs -> qa-ring-c.mjs -> qa-ring-d.mjs -> qa-ring-a.mjs`，未误报 R43/R52 | 通过 |
| R52 ARCH-08 | 新增 `client/qa-extra.js`，在 `client/app.js` 导入并在 `scripts/browser-assets.mjs` 登记：退出 0，Worker 实际构建并提供 `/qa-extra.js` | 新增磁盘存在的 `client/qa-lazy.js`，由 `client/app.js` 动态导入但未登记：退出 1，`[R43] [R52 ARCH-08]` 同时保留原 R43 文案“resolves to client/qa-lazy.js on disk…is not in scripts/browser-assets.mjs, so the Worker will return 404”与 `/qa-lazy.js`、推荐入口；未误报 R45 | 通过 |
| ARCH-00 | 未引用产品模块导入 `node:path` 与裸 `fs/promises` 均明确分类为内置模块 → 通过；已声明外部包 `yaml` 在副本无实体 `node_modules` 时仍分类通过（R48 正例副本） | 未声明作用域包 `@qa-scope/unknown-pkg/sub`、裸 `test`（同时导入 `node:test` 不报未知）、非产品文件 `./package.json`、模板含变量不可静态解析动态导入、`local.mjs` 使用 `journal:assets`、`api.mjs` 使用 `dist/server/index.js`：退出 1，逐项报 `[R45-R52 ARCH-00]`、对应文件与原因及推荐入口；`node:test` 未被误报，未知依赖未静默通过 | 通过 |

## 3. 执行命令、计时与完整回归（R60）

所有命令前清除 `JOURNAL_*`、`SHIJI_*`；测试仅用临时目录与合成副本，不启动用户服务，不读写真实 Vault/个人数据/凭据。

| 场景/命令 | 结果 | 耗时 | 说明与日志 |
| --- | --- | --- | --- |
| 工作树 `npm ci` / `npm --prefix tests ci` | 通过（退出 0） | 2.06 s / 1.36 s | `shiji-q02-baseline-20261218.log` |
| 产品 `d0e102b`（未加 QA 用例）`npm run verify:quick` | 通过（退出 0） | 1.48 s | 同上；不启动用户服务 |
| QA 独立架构套件 `node --test tests/architecture.qa.test.mjs` | **23/23 通过**（退出 0） | 29.03 s | `shiji-q02-qa-arch-20261218.log` |
| 测试 SHA `e0b3223` 工作树 `npm run verify:quick`（单独运行） | 通过（退出 0） | 2.03 s | `shiji-q02-final-quick-alone-20261218.log` |
| 产品 `d0e102b` 未加 QA 用例完整 `npm --prefix tests test` | 通过（退出 0） | 81.47 s | API 125 项：122 通过、0 失败、3 Linux 跳过（55.69 s）；浏览器 34 项全通过（24.06 s）；`shiji-q02-baseline-full-20261218.log` |
| 测试 SHA `e0b3223` 最终完整 `npm --prefix tests test` | **通过（退出 0）** | 116.51 s | API 148 项：145 通过、0 失败、3 个 Linux 跳过（76.78 s）；浏览器 34 项全通过（37.66 s）；较基线新增 23 项均为 QA 独立架构用例，无回归；`shiji-q02-final-full-20261218.log` |
| 开发自检对照（仅引用开发送测信息） | 开发自报通过 | 自报 quick 1.62 s、质量 77 项 | 本轮独立实测见上表；未以自报替代验收 |
| 执行阶段墙钟 | — | 约 7.5 分钟（首条日志 16:54:19 至末条日志 17:01:50） | 不含前期阅读三份工作台原文/项目原文、差异审查、23 项用例设计与回执编写 |

R60 漏报/误报记录：本轮未发现必测项的正反例漏报或误报，完整回归未复现 Q01 记录过的 R28 动态端口波动。另以两个边界探测记录非阻塞加固提示 O3/O4（第 5 节，日志 `shiji-q02-edge-probes-20261218.log`）；未测得需要裁剪套件的瓶颈，按工单保留完整套件。

## 4. R58–R60 逐项落实

| 编号 | 落实与证据 |
| --- | --- |
| R58 | 先读原始目标、保留行为与允许范围，再独立核对 `c6e0d6d..d0e102b` 实际差异及产品代码未变；按最高风险（质量规则）复核，并用低/中/高三组样例校准（1.3）；未先采纳开发自检结论 |
| R59 | 所有结论绑定产品 `d0e102b`、测试 `e0b3223` 与本回执提交；每项含合成输入、期望、实际、退出码、规则编号/依赖链与日志路径。旧 SHA 的 Q01 PASS 回执（产品 `9de5d05`、测试 `810a09a`、回执 `90058ae`）明确不用于当前版本；`c6e0d6d` 基线尚无 `check-architecture.mjs`，本轮从产品 SHA 独立执行并验证新检查确实接入 `verify:quick` 与 `tests/package.json test:api`；所有反例断言退出码非零与具体规则，不忽略退出码、不以无关错误视作规则触发。提示 O3/O4 仅记录，不写成通过项 |
| R60 | 快速检查、QA 独立套件、完整回归与总执行墙钟均记录（第 3 节）；记录自动检查未覆盖的边界（O3/O4）与未运行项（第 6 节）；完整套件保留并执行 |

## 5. 非阻塞加固提示（仅记录，不计入本轮失败）

- **O3（R48 边界）**：合成副本探测（仅 `verify:quick`，未执行改过脚本）在 `vault-format.mjs` 顶部加入 `import { readFile } from "node:fs/promises"; void readFile;` 后，`verify:quick` 退出 0 通过（`shiji-q02-edge-probes-20261218.log` PROBE_A）。必测反例（`vault-format.mjs` 直接/间接导入 `vault.mjs`）已被正确拒绝，既有 `node:crypto` 与 `yaml` 正常通过；但架构文档第 38 行也写明格式层“只接收/返回值，不执行 Vault 文件写入”并允许既有 `node:crypto` 与 `yaml`。若后续希望把格式层允许的 Node 内置限制为白名单，可另立加固；当前不视为 R48 必测项失败。
- **O4（R50 跳过执行边界）**：合成副本中 `migrations.mjs` 通过 `file:` URL 静态导入 `tests/` 下测试模块时，`verify:quick` 退出 1 但报 `[R45-R52 ARCH-00] unknown dependency "file:///..."` 而非 `[R50 ARCH-06]`；因 `hasTestDependency` 只看 R50，未跳过迁移加载，`checkMigrations` 实际执行了该测试顶层哨兵写文件（PROBE_B，`sentinel_executed=true`）。常规相对路径导入测试（含再导出与 `migrations.mjs` 导入已有测试）均正确报 R50 并跳过，哨兵未执行；此边界下检查仍非零拒绝、没有静默通过。建议后续将指向 `tests/` 的 `file:` URL 或绝对路径归为测试依赖（或任何未知/越界依赖存在时不加载迁移模块），作为加固提示记录。
- **O2（沿用 Q01 提示）**：根 `package.json` 自动入口脚本未纳入 `check-test-suites` 的 R44 检查（当前根脚本仍为安全别名，本轮新增根 `test:architecture` 为普通测试命令）；按派单范围属 Q03/O2，本轮不将其记作通过或失败，未改动。

## 6. 跳过、未运行与限制

- 3 个仅 Linux 的 Tailscale 服务端用例（R32 相关，`vault-tailnet.test.mjs`）在 Windows API 中按平台跳过（`skipped 3`），本轮未在 Linux 运行。
- R32/R33 服务器专用用例未在本轮重跑；真实 Caddy HTTPS、Tailscale Serve、systemd、`test:private-https`、`test:live`、`vault-server-check.mjs` 不在本轮范围，未运行。
- Q03（统一测试隔离、远端 CI、根包钩子/O2 加固）、Q05（发布包验证）、Q04 结论编辑器拆分与手机真机 H01 未在本轮范围，未运行；未将未接入的远端 CI 记作通过。
- 浏览器仅本机已安装 Microsoft Edge（Playwright 1.65.1，Windows，390×844 移动视口），未覆盖其它浏览器或真机。
- 未推送、未发 PR、未合并到 main、未部署；主目录与其它工作树未改动；QA 分支保留 Q01 历史并新增测试提交与回执提交。
- 本轮未读写真实 Vault、个人库、凭据或正式服务；O3/O4 探测脚本位于 `%TEMP%/opencode/` 且已删除，探测未执行改坏的产品/测试脚本。

## 7. 证据文件位置

- 独立用例：`tests/architecture.qa.test.mjs`（23 项；`tests/package.json` 的 `test:api` 已发现）
- 证据本文件：`tests/evidence-003-q02.md`；验收单状态与回执行：`tests/README.md`
- 运行日志（`%TEMP%/opencode/`）：
  - `shiji-q02-baseline-20261218.log`（npm ci、tests ci、基线 verify:quick）
  - `shiji-q02-baseline-full-20261218.log`（未加 QA 用例完整回归）
  - `shiji-q02-qa-arch-20261218.log`（QA 独立架构套件 23 项）
  - `shiji-q02-final-quick-alone-20261218.log`（最终 verify:quick）
  - `shiji-q02-final-full-20261218.log`（最终测试 SHA 完整回归）
  - `shiji-q02-edge-probes-20261218.log`（O3/O4 合成边界探测输出）
