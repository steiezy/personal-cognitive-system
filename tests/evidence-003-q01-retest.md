# 003 Q01 修复复验证据（R42–R44，随包 R58–R60）

- 结论：**PASS**（D1–D5 与 O1 均已修复并通过独立复验；另记非阻塞提示 O2，见第 5 节）。
- 产品 SHA：`9de5d05b0efd2b20a751100eb1da12cc6a941876`（设计基线 `bd5e4af1ba316f79eed20cdc4a560072d364e4b6`）
- QA 测试 SHA：`810a09adbb2c3b60dabc2e9afe277de92ed077c7`（在补充回执 `5e7bc53beb1725d7c60462035c5910669fb475e3` 之上追加 4 项独立复验回归；原测试 `b20d4e6e916bdfc24a2993f21c7e226ab0ab18cc` 与更早提交保留）
- 复验回执提交：本文件与 `tests/README.md` 追加记录所在提交（完整 SHA 见工作台 handoff 与回复）
- QA 工作树：`D:/orcaWorkspace/Personal Cognitive System/qa-003-engineering-quality`，分支 `qa/003-engineering-quality`；从 `5e7bc53` 干净快进到产品 `9de5d05`，未改产品代码、主目录或其它工作树。
- 环境：本机 Windows；Node `v24.24.0`；npm `12.2.3`；Playwright `1.65.1` + 已安装 Microsoft Edge（390×844 触屏）；Git 继承 `core.autocrlf=true`。所有测试使用临时目录/合成副本，执行前清除 `JOURNAL_*`、`SHIJI_*`，未读写真实 Vault、凭据或正式服务。
- 报告路径：首轮失败证据保留在 `tests/evidence-003-q01.md`；本文件记录产品 `9de5d05` 复验。

## 1. 接续与独立差异审查

开工在 `E:/AIProject/Personal Cognitive System` 与 QA 工作树运行 `node "F:/AI Workplace/scripts/workbench.mjs" context`，刷新并读取 `F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`，核对项目 `CLAUDE.md`、`docs/tasks/003-engineering-quality.md`、`tests/README.md`。QA 分支原 HEAD `5e7bc53` 干净，产品分支 `claude/003-engineering-quality` 为 `9de5d05b0efd2b20a751100eb1da12cc6a941876`，为 `5e7bc53` 的直接后继，`git merge --ff-only` 快进成功，未改写历史。

独立核对 `5e7bc53..9de5d05` 差异（7 文件，+636/-65），确认修复只涉及 Q01 允许范围：

- `package.json` / `package-lock.json`：根 devDependencies 显式增加 `acorn: 8.19.2`（锁文件原有间接依赖版本一致，`npm ci` 安装成功并 `npm ls` 显示 `acorn@8.19.2`）。
- `scripts/check-browser-assets.mjs`：以属性解析器读取 `script`/`link` 的 `src`/`href`，支持单/双引号、无引号属性值及大小写/空白；`data-src` 不会被误当入口（开发侧已加正例）。
- `scripts/check-lint.mjs`：从实际目录收集应检查的源码/脚本/测试文件并与 ESLint 结果及忽略状态核对，替代原先 7 个文件的静态必需列表（O1）。
- `scripts/check-migrations.mjs`：用 acorn 解析 `local.mjs`，核对从 `./migrations.mjs` 导入、`/* as */` 别名、`openSqlite` 内唯一 for-of 循环且迭代导入清单的 `.entries()`，拒绝另一份/反向清单、变量遮蔽或重赋值。
- `scripts/check-test-suites.mjs`：静态解析自动脚本的 `&&` 命令链、`npm run`/`npm test` 与 `--prefix` 别名、Windows 路径、前后生命周期钩子（pre/post），校验 `scripts.test` 能到达 API 与浏览器两套并拒绝直接或间接真实服务脚本；不执行被检查脚本。
- `tests/quality.test.mjs`：文本替换/追加统一归一化 CRLF（D1），新增 10 项开发侧回归（Windows 路径、pretest 钩子、CRLF 夹具、无引号入口、data 属性、迁移替代/反向迭代、总入口漏浏览器/别名、忽略源码覆盖）。业务代码（`worker.mjs`、`api.mjs`、`search.mjs`、`vault*.mjs` 等）与 `local.mjs` 未变；未改弱既有业务断言。

## 2. D1–D5 与 O1 复验结果

| 项目 | 首轮问题 | 本次独立验证 | 状态 |
| --- | --- | --- | --- |
| D1 | 默认 Windows CRLF 新检出 `quality.test.mjs:155` 多行夹具失败 | 用默认 `core.autocrlf=true` 新建 detached 工作树于产品 `9de5d05`（`git ls-files --eol` 断言 `w/crlf`），安装后完整 `npm --prefix tests test` 退出 0；另在 LF 工作树最终测试 SHA 完整回归退出 0。QA 20 项在 CRLF 副本与 LF 工作树均 20/20 通过。 | **通过** |
| D2 | R43 未加引号的合法 HTML 入口属性引用缺失脚本仍退出 0 | QA 用例“首页未加引号的合法属性引用不存在脚本也失败”与新增“未加引号且带空格的大写入口属性引用不存在脚本失败”均确认 `verify:quick` 退出 1 并输出 `[R43] client/index.html` 缺失 `/qa-missing-entry.js`；带引号/data 属性正反例由开发 31 项套件覆盖通过。 | **通过** |
| D3 | R44 `local.mjs` 导入保留但实际使用乱序清单仍退出 0 | QA 原用例（`actualMigrations` 乱序清单）与新增（`reversedMigrations = [...migrations].reverse()` 中间别名）均确认 `verify:quick` 退出 1 并报 `[R44] local.mjs ... openSqlite`；开发侧替代数组与直接反向迭代用例通过。 | **通过** |
| D4 | R44 `tests/package.json` 的 `scripts.test=npm run test:api` 漏浏览器仍退出 0 | QA 用例确认 `verify:quick` 退出 1 并报 `[R44] tests/package.json` 未运行 `test:browser`；开发侧同场景通过。 | **通过** |
| D5 | R44 `scripts.test` 追加 `&& npm run test:live` 间接运行真实服务脚本仍退出 0 | QA 用例确认 `verify:quick` 退出 1 并定位 `serve-live-check.mjs must not auto-run`；新增 `posttest` 钩子变体也正确拒绝；开发侧 Windows 路径 `node .\serve-live-check.mjs` 与 `pretest` 钩子用例通过。仅静态检查，未执行改过的测试脚本。 | **通过** |
| O1 | ESLint 忽略产品源码文件时覆盖守卫不完整 | QA 新增用例在 `eslint.config.js` ignores 加入 `api.mjs` 并注入未定义变量，`verify:quick` 退出 1 报 `[R42] api.mjs: required product, build, or test file was not covered by ESLint`；独立探测忽略 `vault.mjs` 同样退出 1。 | **通过** |

## 3. 执行与完整回归

所有命令前清除 `JOURNAL_*`、`SHIJI_*`；测试仅用临时目录与合成副本。

| 场景/命令 | 结果 | 耗时 | 说明 |
| --- | --- | --- | --- |
| 复验工作树 `npm ci` / `npm --prefix tests ci` | 通过 | 1.76 s / 1.33 s | 安装 80 + 2 包，`acorn@8.19.2` 就位 |
| 复验工作树 `npm run verify:quick` | 通过（退出 0） | 1.32 s（最终 2.13 s） | 不启动用户服务 |
| 复验工作树 `npm run lint` | 通过（退出 0） | 1.14 s（最终 1.10 s） | `eslint .` |
| 开发侧套件 `npm run test:quality` | **31/31 通过**（退出 0） | 33.73 s | 含新增 10 项 |
| QA API 套件（原 16 项，追加前） | **16/16 通过**（退出 0） | 18.43 s | D2–D5 回归全部转绿 |
| QA API 套件（追加复验回归后 20 项，LF） | **20/20 通过**（退出 0） | 22.67 s | 新增 O1、无引号大写空格属性、反向别名、posttest 钩子 |
| QA API 套件（CRLF 副本 20 项） | **20/20 通过**（退出 0） | 22.96 s | 验证新增回归在默认 CRLF 工作树也通过 |
| 默认 CRLF 新检出 detached 工作树：`npm ci` / `tests ci` / `verify:quick` | 通过 | 1.90 s / 2.31 s / 1.33 s | 产品 `9de5d05`，全部文件 `w/crlf` |
| 默认 CRLF 新检出：完整 `npm --prefix tests test` | **通过（退出 0）** | 62.81 s | API 95 项：92 通过、0 失败、3 个 Linux 跳过（duration 38.85 s）；浏览器 34 项全通过（22.50 s）。此时含开发 31 + 当时 QA 16 共 47 项质量用例 |
| LF 工作树最终测试 SHA：完整 `npm --prefix tests test` | **通过（退出 0）** | 63.52 s | API 99 项：96 通过、0 失败、3 个 Linux 跳过（duration 40.19 s）；浏览器 34 项全通过（21.90 s）。含开发 31 + QA 20 共 51 项质量用例，其余 48 项既有 API/搜索用例全通过 |
| 独立复验总墙钟 | — | 约 6 分钟（13:23:39 快进至 13:29 复验完成） | 不含开发自检；开发侧自报 verify:quick 1.24 s、47/47 约 32 s，独立实测见上表 |

独立复验未发现自动化漏报或误报加重新失败；本轮两次完整回归未复现首轮 R28 动态端口波动（上一轮记录见旧证据）。

## 4. 跳过、未执行与限制

- 3 个仅 Linux 的 Tailscale 服务端用例（R32 相关）在 Windows API 中按平台跳过，本轮未在 Linux 重跑；Q01 未改 Vault 服务与部署逻辑（业务源码无差异）。
- 真实 Caddy HTTPS、Tailscale Serve、systemd、`test:private-https`、`test:live`、`vault-server-check.mjs`、发布包 Q05 与手机真机 H01 不在本轮范围，未运行；改坏的测试入口从未执行，真实服务脚本未运行。
- 浏览器仅本机已安装 Edge（Playwright 1.65.1，Windows，390×844 移动视口），未覆盖其它浏览器/真机；Edge 自动请求 `/favicon.ico` 既有 404 不列为 Q01 资源失败。
- 保持原限制：未推送、未发 PR、未合并到 main、未部署；主目录未跟踪工单与其它工作树未改动；QA 分支保留首轮失败与补充回执提交历史。

## 5. 非阻塞提示 O2（不计入本轮失败）

- 复验探测（仅合成副本，仅运行 `verify:quick`，未执行改过的测试脚本）发现：根 `package.json` 的自动入口脚本未纳入 `scripts/check-test-suites.mjs` 的 `automaticScripts` 检查（目前只从 `tests/package.json` 的 `test`/`test:api`/`test:browser` 出发，并解析其中的 `npm run` 别名到根包）。
  - 输入 A：根 `package.json` 的 `scripts.test` 改为 `npm --prefix tests run test:api && npm --prefix tests run test:live`；
  - 输入 B：根 `package.json` 增加 `scripts.pretest = "npm --prefix tests run test:live"`；
  - 实际：两种合成副本 `node scripts/verify-quick.mjs --root <副本>` 均退出 0 `verify:quick passed...`（探测日志 `%TEMP%/opencode/shiji-q01-retest-root-probe-20261218-132940.log`）。
- 分类：当前交付的根脚本保持原安全别名（`test` 仅调 `tests test:api`，`test:browser` 调 `tests test:browser`），没有真实服务钩子；D1–D5/O1 均已修复，因此记为后续加固提示而非本轮失败。若后续希望根入口别名/hooks 也被防回归，可把根 `test`/`test:browser` 及生命周期钩子纳入同一静态解析器校验。
