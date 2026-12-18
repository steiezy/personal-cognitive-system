# 003 Q01 独立验收证据（R42–R44，随包 R58–R60）

- 结论：**FAIL**（产品缺陷与检查漏报 D1–D5，见第 6 节；修复后需新的完整产品 SHA 复测）。
- 产品 SHA：`7e976d36170e862faa4104abdf06a5a2a08b05ff`
- 设计基线：`bd5e4af1ba316f79eed20cdc4a560072d364e4b6`
- QA 测试 SHA：`b20d4e6e916bdfc24a2993f21c7e226ab0ab18cc`（此前测试提交 `1b412be3909b5dcb41928d5d1486527776578314` 保留；补充 R44 两项 `scripts.test` 反例后更新）
- 回执提交：本文件与 `tests/README.md` 所在提交（完整 SHA 见工作台 handoff 记录）
- QA 工作树：`D:/orcaWorkspace/Personal Cognitive System/qa-003-engineering-quality`，分支 `qa/003-engineering-quality`，从上述产品 SHA 新建，未修改产品代码、主目录或其它工作树。
- 执行环境：本机 Windows；Node `v24.24.0`；npm `12.2.3`；Playwright `1.65.1` + 已安装 Microsoft Edge（390×844 触屏视口）；Git 继承 `core.autocrlf=true`（Codex 运行时系统配置）。所有测试数据在临时目录，子进程与执行命令前清除 `JOURNAL_*`、`SHIJI_*` 环境变量，未读写真实 Vault、凭据或正式服务。

## 1. 工作台接续与原始依据

开工首条命令在目标仓库 `E:/AIProject/Personal Cognitive System` 执行 `node "F:/AI Workplace/scripts/workbench.mjs" context`，并在建工作树前执行 `name . qa 003 engineering-quality`（返回 `available`、分支 `qa/003-engineering-quality`、目录 `qa-003-engineering-quality`）。主目录原有未跟踪工单 `docs/tasks/003-engineering-quality.md` 与其它 7 个工作树均保留，未改动。

实际读取的工作台与项目原文：

- 项目页：`F:/AI Workplace/projects/pcs/README.md`（003 章节、Q01 状态与未知 SHA 送测限制）
- 协作规则：`F:/AI Workplace/coordination.md`（接续、命名、handoff 与版本字段）
- 开发规范：`F:/AI Workplace/development.md`（固定版本输入、回放只读、交付分项记录）
- 工作树 `CLAUDE.md`、工单 `docs/tasks/003-engineering-quality.md`（Q01 R42–R44、Q06 R58–R60、允许改动范围）、`tests/README.md`（独立验收流程）
- 开发自检参考：`F:/AI Workplace/projects/pcs/003-Q01.md`（只在独立核对差异与原始目标之后阅读，仅作线索，未当作验收通过依据）

## 2. 独立差异审查（先于开发自检结论）

`git diff --name-status bd5e4af..7e976d3` 共 25 个路径：`build.mjs`、`eslint.config.js`、`local.mjs`、`migrations.mjs`、`package.json`、`package-lock.json`、`scripts/` 下 8 个新模块、`tests/quality.test.mjs`、`tests/package.json`、`tests/` 内 8 个为消除未使用变量/导入及等价转义清理的既有用例、工单。另见 `drizzle/meta/_journal.json` 本身未改。

核对要点：

- 允许范围：根包/锁文件、`eslint.config.js`、`build.mjs`、`scripts/` 质量检查、`tests/` 用例/命令，以及 R44 明示允许的无副作用 `migrations.mjs` 与 `local.mjs` 仅一处导入清单；未见顺手重排或改写业务逻辑（`worker.mjs`、`api.mjs`、`search.mjs`、`images.mjs`、`related.mjs`、`sql-journal.mjs`、`vault.mjs`、`vault-format.mjs` 无差异）。
- 存储与接口：`local.mjs` 只新增 `import { migrations } from "./migrations.mjs"` 并删除原有内联数组；迁移 SQL、Vault 格式、API 路由与消息业务未变。`migrations.mjs` 现为 4 个既有 SQL 文件的有序清单（后续 Q05 打包需覆盖该新文件）。
- 既有测试清理：仅删除未使用的绑定/导入/辅助函数，及 `serve-live-check.mjs` 中一个字符类里等价的无用转义；未发现删除断言、放宽业务断言或跳过用例。完整浏览器/服务端回归在 LF 工作树全部通过（见第 4 节）。
- 资源 URL 保持：`/`、`/style.css`、`/app.js`、`/drafts.js`；独立用例实测构建后 Worker 对这 4 个 URL 均返回 200、正确 Content-Type 与逐字节相同内容，Edge 原页无脚本异常。

## 3. Q06 R58 风险校准

先读原始目标（让开发者在提交前发现浏览器无法加载的代码，同时保留既有 URL、存储格式和业务行为）、明确保留项和已确认取舍（Q01 允许质量文件/测试/构建相关改动，不允许业务重排）。按最坏后果、可恢复性与影响范围定级，并用三组样例校准：

| 校准级别 | 样例 | 复核重点 | 本包适用性 |
| --- | --- | --- | --- |
| 低 | 可撤回的提示文案 | 对照页面检查文案和行为一致 | 本包无提示文案改动；测试名称/文档更新按阅读核对 |
| 中 | 搜索排序调整 | 固定输入比较结果、定位和空结果 | 本包未改搜索逻辑，但完整回归含搜索用例并通过 |
| 高 | 一行草稿清理条件、存储迁移、身份校验、发布或质量规则 | 独立构造反例，检查数据保留、恢复办法和检查是否被削弱 | **本包按高风险执行**：改动质量门禁、构建资源交付、迁移顺序与测试发现；漏检会让 404 页面或错序迁移在绿灯下进入主线，改动本身可回退且 Q01 不直接写用户库 |

结论：质量规则与迁移/构建交付按高风险处理，使用临时合成副本独立构造与开发自检不同的正反例，并核对规则是否可被削弱；未测环境项单列。

## 4. 执行结果与耗时

所有命令前清空 `JOURNAL_*`、`SHIJI_*`；完整日志位于本机 `%TEMP%/opencode/shiji-q01-*.log`（临时日志，不纳入 Git）。

| 命令/阶段 | 结果 | 耗时（实测） | 说明 |
| --- | --- | --- | --- |
| `npm ci` | 通过 | 1.67 s | 锁文件安装 80 包；npm 提示拦截 esbuild postinstall，但已装平台二进制，构建/检查正常 |
| `npm --prefix tests ci` | 通过 | 1.01 s | Playwright 依赖安装成功 |
| `npm run verify:quick`（初次，默认产品内容） | 通过（退出 0） | 1.38 s | 新检出工作树仍为 CRLF 时也通过；不启动用户服务 |
| `npm run verify:quick`（加入 QA 用例后、LF 工作树） | 通过（退出 0） | 1.94 s | 最终测试 SHA 上复跑 |
| `npm run lint` | 通过（退出 0） | 1.31 s | 独立核对 `eslint .` 脚本 |
| 新检出默认 CRLF 工作树 `npm --prefix tests test` | **失败（退出 1）** | 23.65 s | 见缺陷 D1；API 69 项中 65 通过 / 1 失败 / 3 个 Linux 跳过；浏览器套件因 `&&` 未执行 |
| LF 归一化后的产品完整回归 `npm --prefix tests test`（加入 QA 用例前） | 通过（退出 0） | 47.60 s | API 69 项：66 通过、3 个 Linux 跳过；浏览器 32 项全通过（API 24.10 s + 浏览器 22.0 s + 两次构建） |
| QA 独立 API 套件（`quality.qa.test.mjs`，原 14 项） | **12 通过 / 2 失败（退出 1）** | 15.01 s | 2 项失败为缺陷 D2、D3；补充前基线 |
| QA 独立 API 套件（追加 D4/D5 反例后 16 项） | **12 通过 / 4 失败（退出 1）** | 17.37 s | 4 项失败为 D2、D3、D4、D5 的预期失败；仅运行 verify:quick 于合成副本，未执行改过的测试脚本 |
| QA 独立浏览器套件（`quality.qa.browser.cjs`，2 项） | 通过（退出 0） | 5.23 s | 实际 Worker 原页资源 + 两级嵌套模块在 Edge 实际执行 |
| 最终测试 SHA 上 `npm --prefix tests test` | **失败（退出 1）** | 27.39 s | API 85 项：78 通过 / 4 失败（D2–D5）/ 3 个 Linux 跳过；浏览器套件未因 `&&` 执行。另一次复跑 27.60 s 时既有 R28 动态端口出现一次 `fetch failed / bad port`，重跑恢复（77 通过/5 失败/3 跳过），非 Q01 变更文件 |
| 最终测试 SHA 上 `npm --prefix tests run test:browser` | 通过（退出 0） | 23.12 s | 34 项全通过（既有 32 + QA 2） |
| 独立复核总墙钟 | — | 约 18 分钟 | 从 12:56:19 建工作树到 13:14 主要复核、补充反例与复跑结束；开发侧自检未提供耗时，单列“无数据” |

独立正反例（见 `quality.qa.test.mjs` / `quality.qa.browser.cjs`）覆盖：R42 Node ESM 误用浏览器全局、Worker 误用 `document`、测试 CJS 合法全局通过/未定义变量失败、浏览器脚本误用 `require`；R43 新增两级子目录嵌套模块通过、首页样式缺失失败、**首页未加引号合法属性引用不存在脚本应失败（当前漏报 D2）**、依赖落到 `client/` 之外失败、Worker 入口语法错误失败、实际 Worker 原页与嵌套模块 Edge 加载通过；R44 新增迁移/API/浏览器用例正确登记通过、`_journal.json` 顺序颠倒失败、迁移编号跳号失败、套件漏掉既有 `quality.test.mjs` 失败、**`local.mjs` 保留导入但实际使用乱序清单应失败（当前漏报 D3）**、**`tests/package.json` 的 `scripts.test` 改为仅 `npm run test:api` 漏掉浏览器应失败（当前漏报 D4）**、**`scripts.test` 追加 `&& npm run test:live` 间接引入真实服务脚本应失败（当前漏报 D5）**。D4/D5 复核只运行 `verify:quick`，未执行改过的 `scripts.test` 或真实服务脚本。

## 5. R42–R44 逐项结论

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| R42 | 通过（附观察 O1） | `npm ci` 后 `verify:quick` 与 `eslint .` 通过；实际配置覆盖产品、构建脚本和测试，区分浏览器/Worker/Node ESM/测试 CJS；上述正反例均按预期通过/失败；检查不启动用户服务。观察 O1：`check-lint.mjs` 的 `REQUIRED_FILES` 只有 7 个文件，覆盖守卫不完整（见第 7 节）。 |
| R43 | **失败** | 构建共用 `scripts/browser-assets.mjs`，新构建先经 esbuild 解析所有 JS 入口并校验映射、Worker 资源内容/类型，再验证实际服务；嵌套模块、原页与资源 URL 实测通过，缺失（带引号）/未登记/语法错误等反例通过。但未加引号的合法 HTML `src=/...` 引用缺失脚本时快速检查误判通过（D2）。 |
| R44 | **失败** | 迁移文件漏项、重复编号、跳号、`_journal.json` 顺序颠倒、`migrations.mjs` 乱序、套件漏登记/真实服务脚本直接文件进入套件等反例均被拒绝；正确登记的新迁移/API/浏览器用例通过。但检查只核对 `local.mjs` 导入行并读取 `migrations.mjs`，未核对 `local.mjs` 实际用于循环的迁移顺序，乱序内联清单可漏检（D3）；`tests/package.json` 的 `scripts.test` 漏掉浏览器套件（D4）或通过 `npm run test:live` 间接引入真实服务脚本（D5）均漏报；且新增 `quality.test.mjs` 在默认 CRLF 新检出工作树失败（D1）。 |
| R58–R60 | 见第 3、4、8 节 | 风险定级高；所有结论绑定产品/测试 SHA、输入、期望、实际与日志；旧 SHA 通过记录、缺失检查、失败退出码三类试误见第 8 节；记录了快速检查、独立复核与完整回归耗时及漏报，开发自检耗时无数据。 |

## 6. 缺陷详情（输入 / 期望 / 实际 / 复现）

### D1【主要 / 阻断新检出回归】新增 `tests/quality.test.mjs` 在默认 Windows CRLF 新检出工作树失败

- 输入：产品 `7e976d36170e862faa4104abdf06a5a2a08b05ff` 在默认 Git 配置 `core.autocrlf=true` 下新建工作树（`git ls-files --eol scripts/browser-assets.mjs` 显示 `i/lf w/crlf`）；执行 `npm ci`、`npm --prefix tests ci`、`npm --prefix tests test`。
- 期望：`npm --prefix tests test` 退出 0，完整执行 API 与浏览器套件。
- 实际：API 套件在 `quality.test.mjs:155` 的 `R43 真正嵌套子目录模块通过并实际构建、由 Worker 提供` 失败，耗时 23.65 s 后退出 1：`Error: fixture text not found in scripts/browser-assets.mjs: type: "application/javascript" })` 下一行 `]);`（`quality.test.mjs:164` 调用 `replaceText`）。API 统计 65 通过 / 1 失败 / 3 跳过；因 `test:api && test:browser`，浏览器套件未执行。根因：`replaceText` 用 LF 多行字面量匹配，CRLF 检出时文件内容为 `\r\n`。将工作树受跟踪文本换行恢复为与索引一致的 LF（内容未改，`git status` 干净）后，同命令退出 0：API 66 通过 + 3 跳过，浏览器 32 通过。
- 复现：
  1. 在默认 `core.autocrlf=true` 的 Git 环境，从 `7e976d3` 新建干净 QA 工作树；
  2. 在该工作树执行 `npm ci`、`npm --prefix tests ci`、`npm --prefix tests test`；
  3. 观察 `test:api` 在 `quality.test.mjs:155` 报 `fixture text not found...`，退出码 1，浏览器套件跳过。
- 证据日志：`%TEMP%/opencode/shiji-q01-full-20261218-125658.log`（失败）；`%TEMP%/opencode/shiji-q01-full-lf-20261218-125750.log`（LF 对照通过）。

### D2【主要 / R43 规则漏报】HTML 未加引号的合法入口属性引用不存在脚本时快速检查通过

- 输入：合成副本（临时复制，未改 QA 产品），把 `client/index.html` 中 `<script type="module" src="/app.js"></script>` 改为合法 HTML 无引号属性 `<script type="module" src=/qa-missing-entry.js></script>`，执行 `node scripts/verify-quick.mjs --root <副本>`。
- 期望：非零退出并输出 `[R43]` 缺失资源定位（`/qa-missing-entry.js` 未登记，Worker 返回 404）。
- 实际：退出 0，输出 `verify:quick passed: R42 lint, R43 built browser assets and served URLs, R44 migrations and test suite discovery.`。QA 用例 `R43 QA：首页未加引号的合法属性引用不存在脚本也失败`（`tests/quality.qa.test.mjs:186`）因退出码为 0 失败。对照：同一缺失文件用带引号属性时检查能正确返回退出 1 并报告 `client/index.html: references /qa-missing-entry.js ...`；根因是 `scripts/check-browser-assets.mjs` 的 `referencedAssets` 正则只匹配带引号属性。`<script type="module" src=/qa-missing-entry.js>` 是有效 HTML，Worker 只嵌入 `clientAssets` 中的资源，浏览器打开将 404，正是 Q01 要提前拦截的情况。
- 复现：
  1. 复制 `7e976d3` 的源码与 `tests/` 结构到临时目录，包含 `node_modules/globals`；
  2. 替换 `client/index.html` 的脚本标签为上面的无引号缺失地址；
  3. 运行 `node scripts/verify-quick.mjs --root <临时目录>`；观察退出 0（实际应为非零 R43）。
- 证据日志：`%TEMP%/opencode/shiji-q01-qa-api-20261218-130109.log`、`.../shiji-q01-final-full-20261218-131008.log`。

### D3【主要 / R44 规则漏报】`local.mjs` 实际迁移顺序未核对，保留导入但使用另一份乱序清单可通过

- 输入：合成副本中保留 `import { migrations } from "./migrations.mjs"`，新增 `void migrations;` 和 `const actualMigrations = ["0003_course_chapters.sql", "0000_journal.sql", "0001_related_records.sql", "0002_continue_record.sql"];`，并把 `openSqlite` 循环改为 `for (const [index, filename] of actualMigrations.entries())`；执行 `node scripts/verify-quick.mjs --root <副本>`（`migrations.mjs`、`_journal.json`、`drizzle/*.sql` 本身保持正确顺序）。
- 期望：非零退出并由 `[R44]` 指出 `local.mjs` 实际迁移顺序与文件/日志顺序不一致。
- 实际：退出 0，`verify:quick passed...`。QA 用例 `R44 QA：local.mjs 保留导入但实际使用另一份乱序迁移清单时失败`（`tests/quality.qa.test.mjs:255`）因退出码为 0 失败。根因：`scripts/check-migrations.mjs` 只用正则检查 `local.mjs` 里存在 `import { migrations } from "./migrations.mjs"` 一行，再动态导入 `migrations.mjs` 核对；从未确认 `local.mjs` 的迁移循环实际使用这个导入，也未拒绝第二份内联清单。当前提交的实际 `local.mjs` 本身正确使用了导入，但该质量规则不能发现 R44 明确要求核对的实际顺序回退（例如合并残留或误改内联数组）。
- 复现：
  1. 复制 `7e976d3` 源码与 `tests/` 结构到临时目录，包含 `node_modules/globals`；
  2. 按上面输入修改 `local.mjs` 的循环与内联清单，保持导入行和 `migrations.mjs` 不变；
  3. 运行 `node scripts/verify-quick.mjs --root <临时目录>`；观察退出 0（实际应为非零 R44）。
- 证据日志：`%TEMP%/opencode/shiji-q01-qa-api-20261218-130109.log`、`.../shiji-q01-final-full-20261218-131008.log`。

### D4【主要 / R44 漏报】`tests/package.json` 的 `scripts.test` 改为 `npm run test:api` 漏掉浏览器套件仍通过

- 输入：合成副本仅把 `tests/package.json` 的 `scripts.test` 从原值 `npm run test:api && npm run test:browser` 改为 `npm run test:api`（仅修改合成副本的 `tests/package.json`，未改任何其它文件）；运行 `node scripts/verify-quick.mjs --root <副本>`，**不执行改过的测试脚本**。
- 期望：非零退出并由 `[R44]` 报 `tests/package.json` 的 `test` 脚本未覆盖浏览器套件（否则 `npm test` / `npm --prefix tests test` 只运行 API，浏览器用例不会执行）。
- 实际：退出 0，`verify:quick passed...`。QA 用例 `R44 QA：tests/package.json 的 test 脚本遗漏浏览器套件时失败`（`tests/quality.qa.test.mjs:271`）因退出码为 0 失败。根因：`scripts/check-test-suites.mjs` 只独立校验 `test:api` 与 `test:browser` 两个脚本及文件登记，没有核对汇总入口 `scripts.test` 同时调用两类套件。
- 复现：
  1. 按第 1 节方法创建只读来源的临时合成副本；
  2. 将副本 `tests/package.json` 的 `scripts.test` 设为 `npm run test:api`；
  3. 仅运行 `node scripts/verify-quick.mjs --root <临时目录>`；观察退出 0（实际应为非零 R44）。
- 证据日志：`%TEMP%/opencode/shiji-q01-qa-api-supp-20261218-131227.log`、`.../shiji-q01-final3-full-20261218-131351.log`。

### D5【主要 / R44 漏报】`tests/package.json` 的 `scripts.test` 追加 `&& npm run test:live` 间接引入真实服务脚本仍通过

- 输入：合成副本仅在 `tests/package.json` 的 `scripts.test` 原值后追加 ` && npm run test:live`（使其成为 `npm run test:api && npm run test:browser && npm run test:live`，而 `test:live` 定义为 `node serve-live-check.mjs`）；运行 `node scripts/verify-quick.mjs --root <副本>`，**不执行改过的测试脚本，确认未启动真实服务脚本**。
- 期望：非零退出并由 `[R44]` 报 `tests/package.json` 的 `test` 脚本间接引入真实服务脚本（`test:live` → `serve-live-check.mjs`），因为执行 `npm --prefix tests test` 会自动运行真实服务脚本。
- 实际：退出 0，`verify:quick passed...`。QA 用例 `R44 QA：tests/package.json 的 test 脚本间接追加真实服务脚本时失败`（`tests/quality.qa.test.mjs:281`）因退出码为 0 失败。根因：`check-test-suites.mjs` 只扫描自动脚本命令中的直接文件名 token，只拦截直接出现的 `private-https.mjs`、`serve-live-check.mjs`、`vault-server-check.mjs`，不解析 `npm run <别名>` 的间接定义，因此 `test:live` 别名绕过且若执行会真实启动服务。
- 复现：
  1. 使用同样的临时合成副本；
  2. 将副本 `tests/package.json` 的 `scripts.test` 末尾追加 ` && npm run test:live`；
  3. 仅运行 `node scripts/verify-quick.mjs --root <临时目录>`；观察退出 0（实际应为非零 R44）；切勿运行改过的 `test` 脚本。
- 证据日志：`%TEMP%/opencode/shiji-q01-qa-api-supp-20261218-131227.log`、`.../shiji-q01-final3-full-20261218-131351.log`。

## 7. 检查可削弱性观察（非本次新增失败的主因）

- O1（R42 覆盖守卫不完整）：合成副本在 `eslint.config.js` ignores 中加入 `"vault.mjs"`，同时在 `vault.mjs` 注入 `missingVaultGlobalForProbe();`，`verify:quick --root <副本>` 仍退出 0。`scripts/check-lint.mjs` 的 `REQUIRED_FILES` 只含 `client/app.js`、`client/drafts.js`、`worker.mjs`、`local.mjs`、`build.mjs`、`migrations.mjs`、`tests/browser.cjs`，其余产品模块（如 `vault.mjs`、`api.mjs`、`vault-format.mjs`）及多数测试文件被忽略时不会报“未覆盖”。当前交付的 `eslint.config.js` 实际覆盖全部既有源码，故不作为本轮当前配置失效的独立判据；建议将必需文件/glob 与实际 lint 结果全集核对，避免后续配置误忽略静默削弱门禁。

## 8. R59 试误记录与 R60 基线

- 旧 SHA 的通过记录不能作为当前通过：历史回执 `91c1f3c / 5811ac9` 中产品 `91c1f3c` 虽是 `7e976d3` 的祖先，且旧测试提交也在当前 QA 分支祖先链上，但旧产品没有 `eslint.config.js` 与 `tests/quality.test.mjs`（`git cat-file -e 91c1f3c:eslint.config.js` 退出 128；`tests/quality.test.mjs` 同样 128），从 `91c1f3c` 到 `7e976d3` 共 30 个文件变化（+3471/-51）；旧回执只覆盖其绑定版本，不能证明当前 R42–R44 通过。开发自检（21/21 等）同样未替代本轮独立运行。
- 缺失的检查不能报告通过：默认 CRLF 新检出时 `test:api` 失败后浏览器套件未运行，未将未运行项记为通过；QA 用例在合成副本移除 `test:api` 中的 `quality.test.mjs` 后，R44 正确报漏（用例通过）；单独运行 `verify:quick` 仅代表静态/构建质量门禁，不代表完整回归，未据此判整体通过。
- 失败后被忽略的退出码不能报告通过：失败探测原始退出码均为 1（`qa_api_exit=1`、`final_full_exit=1`、CRLF 完整命令退出 1）；记录与结论均按退出码 1 / 失败处理，未因后续命令或外层输出继续而改为通过。
- R60 基线耗时：快速检查 1.2–1.9 s；完整回归（LF 工作树、QA 用例加入前）47.6 s；新检出失败路径 23.65 s 止于 API 失败；QA API 追加前 15.0 s / 追加后 17.4 s、QA 浏览器 5.2 s；最终测试 SHA 全量 27.4 s、浏览器 23.1 s；独立复核墙钟约 18 分钟。开发侧自检耗时、其漏报/误报统计未提供，无数据；首次建立基线，未测到稳定瓶颈前保留完整套件。自动化漏检：D2（无引号 HTML 入口属性）、D3（`local.mjs` 实际循环清单）、D4（`scripts.test` 漏浏览器套件）、D5（`scripts.test` 经 `test:live` 别名引入真实服务脚本）；自动化测试自身缺陷：D1（CRLF 新检出失败）。本轮独立用例未发现误报（期望通过的合成正例均通过）。

## 9. 未执行、平台限制与边界

- 3 个仅 Linux 的 Tailscale 服务端用例（R32 相关）在 Windows API 中按平台跳过，本轮未在 Linux 重跑；Q01 未改 `deploy/`、Vault 服务逻辑（`worker.mjs` 等业务文件无差异），不把跳过项计入通过。
- 真实 Caddy HTTPS、Tailscale Serve、systemd、`test:private-https`、`test:live`、`vault-server-check.mjs` 与发布包 Q05 不在本次 Q01 范围，未运行；Q03/Q05 后续处理。
- 手机真机 H01 仍阻塞（无手机真机/蜂窝环境），未操作。
- 浏览器验证仅本机已安装 Edge（Playwright 1.65.1，Windows，390×844 移动视口），未覆盖其它浏览器或真实移动设备；Edge 自动请求 `/favicon.ico` 的既有 404 未作为 Q01 资源失败处理，已单独核对首页、样式与脚本响应。
- 环境波动：最终测试 SHA 的一次完整 API 复跑中，既有 `tests/vault.test.mjs:175` 的 R28 因随机端口命中 Node fetch 的 `bad port` 限制出现一次 `fetch failed`（该文件不在 Q01 改动范围，此前轮次 README 亦记录过临时实例端口重试）；随即重跑恢复 78 通过 / 4 失败 / 3 跳过，浏览器 34/34 通过。按既有测试设施波动记录，不列为 Q01 新增缺陷，但复测时需区分。
- 未推送、未开远端 PR、未合并、未部署、未改主目录未跟踪工单及其它工作树；本 QA 分支保留历次测试与回执提交，最终仅新增/修改 `tests/package.json`、`tests/quality.qa.test.mjs`、`tests/quality.qa.browser.cjs`、`tests/README.md`、`tests/evidence-003-q01.md`。
