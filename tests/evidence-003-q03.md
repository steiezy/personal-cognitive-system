# 003 Q03 独立验收证据（R53–R55，随包 R58–R60；本机）

- 结论：**本机通过（PASS）**。R53 隔离、R54 本机包脚本/工作流同源与 O2 根脚本/钩子检查、R55 合成副本故障→恢复、R58–R60 均通过；远端 GitHub Actions 真实运行、分支保护核对以及获准测试 PR 上的失败/修复两次运行由 Codex 单独执行，本轮标为**待核**，未代操作。
- 产品 SHA：`a32c25b4d0534d03531f32054a460e5cf350015c`（开发分支 `claude/003-engineering-quality`；父提交/基线 `main` `c898108ef567343d16e59da5864b2d6d24861935`，已含 Q02 PR #10）
- 基线 QA HEAD：`2954accddcb33874654db69ae427d03743773c2c`（对应 Q02 复验产品 `9e23cec`，树与 `main` `c898108` 相同）
- QA 测试 SHA：`330f9cd0dcfb7214030a0c6e5624f876aad6ac90`（最终；在初版 `1295fedfce6a0c6aa6e97a8f2c322067a5ab63f6` 基础上追加修订提交，将浏览器隔离验证从 API 套件移入 `tests/isolation.qa.browser.cjs` 并由 `test:browser` 运行；最终 `tests/isolation.qa.test.mjs` 5 项接入 `test:api`，`tests/isolation.qa.browser.cjs` 1 项接入 `test:browser`）。在 QA 工作树从干净 `2954acc` 快进至产品 `a32c25b`；未修改产品代码、已有断言或开发分支。
- 回执提交：本文件与 `tests/README.md` 追加记录所在提交（完整 SHA 见工作台 handoff 与回复）
- QA 工作树：`D:/orcaWorkspace/Personal Cognitive System/qa-003-engineering-quality`，分支 `qa/003-engineering-quality`；未使用远端旧 QA，未推送、未开 PR、未合并或部署
- 环境：本机 Windows；Node `v24.24.0`；npm `12.2.3`；Playwright `1.65.1` + 已安装 Microsoft Edge（390×844 触屏）；Git 继承 `core.autocrlf=true`。所有测试进程只使用临时目录/合成副本；每次执行前清除 `JOURNAL_*`、`SHIJI_*`，未读写真实 Vault、个人库、凭据或正式服务。

## 1. 接续、原文核对与差异审查（R58）

### 1.1 工作台原文与项目原文

本轮在 QA 工作树运行 `node "F:/AI Workplace/scripts/workbench.mjs" context .`，并逐个重新打开三份工作台原文与项目原文：

- `F:/AI Workplace/projects/pcs/README.md`：采用 003 按包执行 Q06 与独立 QA；Q02 已合入 PR #10，main 为 `c898108`，QA 旧回执只证明对应版本；Q03 从 PR #10 合并提交启动，用户允许另开草稿 PR 验故障恢复但不合入 Q03、不改保护、不部署；旧回执不套用到当前版本。
- `F:/AI Workplace/coordination.md`：采用实际工作目录先 context、核对完整 SHA 与交接、复用已有 QA 线；QA handoff 需带 `productSha`、`testSha`、`result`、证据与回执版本，缺测试版本不得报通过。
- `F:/AI Workplace/development.md`：采用固定版本/输入/配置与预期，在隔离合成副本只读回放，每次只改一个条件，记录可观察结果；分开记录工程检查、未测部分与证据位置。
- 项目原文：`docs/tasks/003-engineering-quality.md`（Q03 R53–R55 与 Q06 R58–R60）、`CLAUDE.md`、`tests/README.md`（基线 main 版本与产品版新增 Q03 说明）。历史交接仅作事实参考，自检未作为验收替代。

### 1.2 Q06 风险定级与实际差异

本轮涉及测试隔离、质量规则、CI 工作流和完整回归，按**高风险（质量规则/存储隔离）**复核。独立核对 `main c898108..a32c25b` 实际差异：单笔提交 `a32c25b`，28 个文件，+773/-67；未改任何业务源码（`local.mjs`、`api.mjs`、`worker.mjs`、`vault*.mjs`、`client/`、`drizzle/`、`build.mjs` 等均未变）：

- `.github/workflows/quality.yml`（新增）：`pull_request`/`push` 到 `main` 同一工作流；`permissions: contents: read`；矩阵 `static-quality`、`api-linux`、`browser`，`runs-on: ubuntu-24.04`；两套 `npm ci`；static 跑 `npm run verify:quick`；api-linux 用 `npm test | tee` 生成 TAP，统计 `^ok [0-9]+ - R32 ` 并强制 `-ge 3` 与 `^# skipped 0$`；browser 在 `tests/` 执行 `./node_modules/.bin/playwright install --with-deps chromium` 后跑 `npm run test:browser`；checkout/setup-node 固定提交 SHA 且 `persist-credentials: false`。
- `package.json`：新增根 `verify` = `npm run verify:quick && npm test && npm run test:browser`。
- `scripts/check-test-suites.mjs`：将既有自动入口静态检查扩展到根 `package.json` 的 `test`、`test:browser`、`verify:quick`、`verify`，沿 `pre*/post*` 钩子与 npm 别名链检查真实服务脚本、缺失套件与环，不执行脚本；现行 tests 检查保留。
- `tests/helpers/service-env.cjs`（新增）：`createServiceEnv` 清除继承的 `PORT`、代理（`*_PROXY`、`NPM_CONFIG_*PROXY` 等）、`JOURNAL_*`（含代理凭据、身份、socket/origin/data/vault）、`SHIJI_*`（含 `SHIJI_RELEASE`、Caddy/OpenSSL/curl/密码哈希）与 CA 变量，大小写不敏感，覆盖值显式优先（`undefined` 表示删除），不修改父对象。
- 测试文件环境改造：`browser.cjs`、`conclusions.browser.cjs`、`conclusions.qa.browser.cjs`、`conclusions.qa.test.mjs`、`conclusions.test.mjs`、`continue.browser.cjs`、`continue.test.mjs`、`course.browser.cjs`、`course.test.mjs`、`local.test.mjs`、`private-https.mjs`、`private.test.mjs`、`quality.qa.browser.cjs`、`related.browser.cjs`、`related.test.mjs`、`supplement.browser.cjs`、`supplement.test.mjs`、`vault-tailnet.test.mjs`、`vault.browser.cjs`、`vault.test.mjs` 均改用共享辅助构造子进程环境（仅环境构造变化，无断言削弱）；`vault-tailnet.test.mjs` 另以 `fileURLToPath` 处理含空格路径，并仅在非 `npm test:api` 生命周期（单独执行）时读取 `SHIJI_RELEASE`。
- `tests/isolation.test.mjs`（新增 8 项）：辅助单元测试、直接 SQLite/Vault 分流、private 错误配置、伪造父环境下实际 `local.test.mjs`/`vault.test.mjs`、静态防回归。
- `tests/quality.test.mjs` 追加 2 项（根 `test`/钩子不得间接启动真实服务；根 `verify` 必须含静态检查和两套回归）；`tests/package.json` 的 `test:api` 增加 `--test-reporter=tap` 与 `isolation.test.mjs`；`tests/README.md` 顶部新增 Q03 本地/GitHub 检查说明。
- 范围观察（提示，不计失败）：`scripts/check-test-suites.mjs` 不在 Q03 允许清单逐字列举中，但 Q01/Q02 交接均将 O2 根入口与钩子检查留待 Q03，且本改动只扩大静态检查、未削弱规则；如需严格限制文件清单可在后续工单注明。

### 1.3 补充修订：API 与浏览器运行器边界

本轮初版测试 `1295fed` 将“伪造父环境下运行 `conclusions.browser.cjs`”放在 `tests/isolation.qa.test.mjs`（`test:api`）内。派单补充指出 GitHub `api-linux` 任务不安装 Chromium，合并后会在 Linux API 任务失败。复核确认：产品既有 `tests/package.json` 已正确将 `conclusions.browser.cjs` 只放在 `test:browser`，问题仅在 QA 新增用例的归属。修订提交 `330f9cd` 把该浏览器验证完整移入新文件 `tests/isolation.qa.browser.cjs` 并登记到 `test:browser`，保留原断言与覆盖，同时在 R54 用例增加静态边界断言：`test:api` 不得包含任何 `browser.cjs`/`*.browser.cjs`，`test:browser` 必须发现全部浏览器文件且不运行 `.test.mjs`。修订未改产品代码。本机 Windows 已安装 Edge，初版在本机未触发真实失败；该问题属于 CI 运行器环境边界而非本机产品失败，修订后按最终测试 SHA 重新执行完整 `npm run verify`（见第 3/5 节）；初版回执与测试提交保留历史，不用于最终结论。

## 2. R53 测试隔离与假 Vault 保护

独立用例文件 `tests/isolation.qa.test.mjs`（5 项 API，最终单独运行 5/5 通过，13.12 s）与 `tests/isolation.qa.browser.cjs`（1 项浏览器，单独运行 1/1 通过，7.98 s）；全量运行中也通过：

| 独立输入/操作 | 期望 | 实际结果 | 状态 |
| --- | --- | --- | --- |
| 独立构造父环境：含混合大小写 `Journal_Vault`、`journal_origin`、`SHIJI_RELEASE`、`shiji_live_origin`、`SHIJI_CADDY/OPENSSL/CURL/PASSWORD_HASH`、`JOURNAL_PROXY_TOKEN`、`JOURNAL_TAILSCALE_LOGIN`、`JOURNAL_SOCKET`、`PORT/port`、`HTTP(S)_PROXY`、`ALL_PROXY`、`NO_PROXY`、`npm_config_proxy`、`NPM_CONFIG_HTTPS_PROXY`、`NODE_USE_ENV_PROXY`、`GLOBAL_AGENT_HTTPS_PROXY`、`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE/DIR`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE` | 只保留 `PATH`/`SystemRoot`/`TEMP`/`HOME`/`QA_KEEP`；辅助不修改父对象；显式覆盖优先、`undefined` 清除、故意错误值保留 | 保留键与预期完全一致；大小写键与全部配置均判定为继承敏感键；显式 `PORT:0`、相对路径、空哈希、错误 origin 保留，`journal_origin`/`JOURNAL_PROXY_TOKEN` 等被清除 | 通过 |
| 伪造父环境（假 Vault、假数据目录均含 `marker.txt` 与 `nested/keep.md` 标记；含伪造 origin/proxy token/登录身份/socket/`SHIJI_RELEASE`/无效 `PORT=70001` 与代理）逐个运行实际自动用例 `related.test.mjs`、`private.test.mjs`、`conclusions.qa.test.mjs` | 用例全部通过（未泄漏配置），假 Vault 与父数据目录逐文件 SHA-256 快照前后完全不变 | 三个文件退出码均为 0，假 Vault/假数据快照完全一致；私有模式故意错误配置仍失败退出，显式临时配置仍启动 | 通过 |
| 浏览器独立文件 `tests/isolation.qa.browser.cjs`（登记在 `test:browser`，不进入 `test:api`）在伪造父环境（存储/身份/`SHIJI_*`/无效端口，不含代理以免影响客户端浏览器）下运行实际 `conclusions.browser.cjs` | 通过且假 Vault 与父数据目录不变 | 退出码 0，假 Vault/假数据快照完全一致（Vault 与 SQLite 两种模式仅用自身临时目录） | 通过 |
| 直接 SQLite 与 Vault 分流（产品 `isolation.test.mjs` 8 项，由完整 API 运行覆盖） | SQLite 在自身临时数据目录创建 `journal.sqlite`；Vault 只在显式临时 Vault 写 `records/*.md` 且不创建 SQLite；假 Vault/父数据不变 | 8/8 通过；直接验证临时库写入 1 条、Vault 记录 1 条且无 SQLite，标记与文件清单不变 | 通过 |
| 静态核对启动 `local.mjs` 的全部自动测试文件与辅助覆盖 | 每个自动启动服务文件均通过 `createServiceEnv`，不展开继承 `process.env`，Linux 路径无 `.pathname` | `git grep spawn` 列出的自动文件与 `isolation.test.mjs` 期望 19 个一致且静态防回归通过；产品代码实际读取的环境名仅 `JOURNAL_*`、`SHIJI_*`、`PORT`、`PATH`、`USER`、`npm_lifecycle_event`，均被清理或无害保留 | 通过 |

环境波动记录：QA 独立套件首次单独运行时既有 `related.test.mjs` 的一个用例遇到 Windows 随机临时端口触发 Node fetch `bad port`（与 Q01 记录过的既有 R28 动态端口波动同类，非隔离逻辑失败）；新增 QA 用例仅对该明确 `bad port` 现象重试一次后全部通过，完整 `npm run verify` 最终退出 0。

## 3. R54 本地入口、三任务工作流与 O2

| 检查项 | 期望 | 实际结果 | 状态 |
| --- | --- | --- | --- |
| QA 独立用例 `R54 工作流与根/tests 包脚本同源...` | 触发事件、只读权限、三任务名、隔离运行器、两套 `npm ci`、各任务命令、Playwright 精确锁定、套件发现全部 `.test.mjs`/浏览器文件，且 API 套件不含浏览器文件、浏览器套件不含 API 用例 | 全部断言通过；YAML 用 `yaml` 解析成功，`on` 含 `pull_request`/`push`，矩阵 `static-quality,api-linux,browser`，权限 `read`；`playwright` `1.65.1` 与 `tests/package-lock.json` 一致；`isolation.qa.test.mjs` 在 `test:api`，`isolation.qa.browser.cjs` 仅在所有 `browser.cjs`/`*.browser.cjs` 的 `test:browser` 中；API/Browser 运行器边界由断言固定 | 通过 |
| 根 `npm run verify` 本机完整执行（最终测试 SHA `330f9cd`） | 覆盖快速检查 + API + 浏览器并退出 0 | 退出 0；总耗时 **98.84 s**；`verify:quick passed`；API 175 项 **172 通过 / 0 失败 / 3 Linux 跳过**（71.09 s）；浏览器 **35/35 通过**（24.33 s）；无回归 | 通过 |
| 单独快速检查（最终测试 SHA） | 退出 0 | 1.49 s，退出 0 | 通过 |
| CI Linux R32 统计逻辑 | `grep -Ec '^ok [0-9]+ - R32 '` 能匹配 TAP 通过项，`-ge 3` 与 `^# skipped 0$` 生效 | 用临时 TAP 探针验证 `node --test --test-reporter=tap` 输出三行 `ok N - R32 ...` 可被同一正则计数为 3 且包含精确 `# skipped 0`；Windows 本机全量 TAP 为 3 项 `# SKIP` + `# skipped 3`，因此本机不满足该断言，符合仅 Linux 实跑的预期 | 通过（逻辑）；Linux 实跑待核 |

R54 的“Linux 专属用例必须报告运行结果”由工作流 `api-linux` 任务强制统计并写入 `GITHUB_STEP_SUMMARY`，本机 Windows 无法实际运行 3 个 Linux Tailscale 用例；GitHub 真实运行结果由 Codex 远端执行后核对，本轮标为**待核**。

## 4. R55 合成副本故障与恢复（仅隔离副本）

独立用例在 `os.tmpdir()` 合成副本（仅复制源码/测试夹具/`node_modules/globals`，每次子进程清除服务环境变量）执行 `scripts/verify-quick.mjs --root <副本>`，不修改 QA 工作树或产品分支：

| 场景 | 注入 | 期望 | 实际结果 | 状态 |
| --- | --- | --- | --- | --- |
| 基线 | 无 | 退出 0 | 退出 0，`verify:quick passed` | 通过 |
| R51 双模块循环（不同于开发自测的 `ci-probe/cycle.mjs` 自循环） | 新增 `qa-probe-alpha.mjs` ↔ `qa-probe-beta.mjs` 互相导入 | 非零退出，报 `[R51 ARCH-07]`、完整环路、文件与推荐入口，非语法错误 | 非零退出；输出含 `[R51 ARCH-07]`、`qa-probe-alpha.mjs`、`qa-probe-beta.mjs`、`qa-probe-alpha.mjs -> qa-probe-beta.mjs -> qa-probe-alpha.mjs`、`推荐入口`；无 `SyntaxError`/解析错误 | 通过 |
| 恢复 | 删除两个探针模块 | 退出 0 | 退出 0，`verify:quick passed` | 通过 |
| O2 根钩子 | 根 `package.json` 增加 `preverify: node tests/vault-server-check.mjs` | 非零退出，报 `[R44] package.json`、禁止自动运行真实脚本与推荐入口 | 非零退出；输出含 `[R44] package.json: preverify must not auto-run real server script tests/vault-server-check.mjs` 与 `推荐入口` | 通过 |
| O2 根入口 | 根 `test` 改为 `npm run verify:quick`（漏 `test:api`） | 非零退出，报 `[R44] package.json`、`test skips test:api` | 非零退出；输出含 `[R44] package.json: test skips test:api` 与 `推荐入口` | 通过 |
| 恢复 | 写回原始根 `package.json` | 退出 0 | 退出 0，`verify:quick passed` | 通过 |

R55 的远端部分（获准草稿/测试 PR 上实际制造失败与修复后的两次 GitHub 运行、记录提交/运行链接/失败原因/跳过项、缺失/取消/过期检查不能算通过、分支未强制保护时由合并负责人核对最新提交）由 Codex 单独执行，本轮**待核**；本机只完成隔离副本的失败与恢复验证，未推送、未开 PR、未改保护设置。

## 5. 执行命令、计时与未测项（R60）

所有命令前清除 `JOURNAL_*`、`SHIJI_*`；仅临时目录/合成副本，不启动用户服务，不读写真实 Vault/个人库/凭据。

| 命令/场景 | 结果 | 耗时 | 日志/说明 |
| --- | --- | --- | --- |
| `npm ci`（根） | 通过退出 0 | 2.08 s | `shiji-q03-ci-20261218.log` |
| `npm --prefix tests ci` | 通过退出 0 | 1.11 s | `shiji-q03-tests-ci-20261218.log`（Playwright 1.65.1） |
| 基线产品 `a32c25b`（未加 QA 用例）`npm run verify:quick` | 通过退出 0 | 1.66 s | `shiji-q03-baseline-quick-20261218.log` |
| 最终测试 SHA `330f9cd` QA 独立 API 套件 `node --test isolation.qa.test.mjs` | 5/5 通过退出 0 | 13.12 s | `shiji-q03-qa-iso-v2-20261218.log`（初版 `1295fed` 同类运行 24.14 s 见 `shiji-q03-qa-iso-20261218.log`，已被最终提交取代） |
| 最终测试 SHA `330f9cd` QA 独立浏览器套件 `node --test isolation.qa.browser.cjs` | 1/1 通过退出 0 | 7.98 s | `shiji-q03-qa-browser-20261218.log`（需 Edge，仅在 `test:browser`） |
| 最终测试 SHA `330f9cd` `npm run verify:quick` | 通过退出 0 | 1.49 s | `shiji-q03-quick-v2-20261218.log`（初版 2.21 s 见 `shiji-q03-quick-20261218.log`） |
| 最终测试 SHA `330f9cd` 完整 `npm run verify` | **通过退出 0** | **98.84 s** | API 175 项：172 通过/0 失败/3 Linux 跳过（71.09 s）；浏览器 35/35 通过（24.33 s）；`shiji-q03-full-verify-v2-20261218.log`；初版 `1295fed` 104.8 s（API 172/3、浏览器 34）见 `shiji-q03-full-verify-20261218.log`，初版回执已被最终版取代 |
| 开发自检对照（仅引用送测信息） | 开发自报两套 `npm ci` 与 `npm run verify` 通过，API 167 通过/3 Linux 跳过、Edge 34 通过 | 未用自检替代验收 | 本轮加入 QA 5 项 API + 1 项浏览器后实测 API 172 通过/3 跳过与浏览器 35 通过（原有 34 + 新 1），数量一致；另开发自报隔离副本 `ci-probe/cycle.mjs` 命中 R51 属自检线索，QA 独立用不同反例重验 |

R60 漏报/误报记录：本轮未发现 Q03 必测项的产品漏报或误报；Q03 改动扩大静态检查且未削弱规则。发现并记录 1 项范围提示（第 1.2 节 `scripts/check-test-suites.mjs` 不在 Q03 逐字允许清单）。QA 自身新增用例曾将浏览器验证放在 API 套件，经补充核对确认 GitHub `api-linux` 无 Chromium 会导致合并后失败，已按第 1.3 节修订到 `test:browser` 并加套件边界断言；本机首轮独立套件还遇到既有 `related.test.mjs` 一次随机端口 `bad port` 波动（仅对该现象重试一次后通过），均如实记录、未当作产品通过依据。O3（格式层 Node 白名单）与 O5（反斜杠相对测试导入归类）保持 Q02 记录，不属于 Q03 范围。未测得需裁剪套件的瓶颈，保留完整套件。

未运行/待核项：

- 3 个 Linux Tailscale/R32 用例在 Windows 按平台跳过（`skipped 3`）；实际 Linux 执行结果与 GitHub Actions 真实运行/分支保护核对由 Codex 远端执行，本轮**待核**。
- R55 远端获准测试 PR 的失败与修复两次运行由 Codex 执行，本轮**待核**。
- 真实 HTTPS（Caddy）、Tailscale Serve、systemd、`test:live`、`vault-server-check.mjs`、Q05、Q04、手机 H01 未运行。
- 未推送、未开 PR、未合并 main、未部署；未改动主目录与开发分支；未读写真实个人库、凭据或正式服务。

## 6. 证据文件位置

- QA 独立测试：`tests/isolation.qa.test.mjs`（API，5 项）登记 `test:api`；`tests/isolation.qa.browser.cjs`（浏览器，1 项）登记 `test:browser`；本报告 `tests/evidence-003-q03.md`；回执 `tests/README.md`。
- 日志（`%TEMP%/opencode/`）：`shiji-q03-ci-20261218.log`、`shiji-q03-tests-ci-20261218.log`、`shiji-q03-baseline-quick-20261218.log`、`shiji-q03-qa-iso-20261218.log`（初版）、`shiji-q03-qa-iso-v2-20261218.log`（最终）、`shiji-q03-qa-browser-20261218.log`、`shiji-q03-quick-20261218.log`（初版）、`shiji-q03-quick-v2-20261218.log`（最终）、`shiji-q03-full-verify-20261218.log`（初版）、`shiji-q03-full-verify-v2-20261218.log`（最终）。
