# 发布包打包与验证（003 Q05 / R56–R57）

候选包采用平铺的 `tar.gz` 格式。解压到 `current` 后根目录直接包含 `local.mjs`、
`dist/server/index.js`、`drizzle/`、运行依赖和应用运行文件，供
`deploy/shiji-tailnet.service` 在工作目录内执行 `local.mjs`。Node Runtime 仍在发布目录之外。

## 打包

```sh
npm ci
npm run pack:release -- ../shiji-candidate.tar.gz
```

- 从干净的 Git 工作树读取 `git rev-parse HEAD` 作为完整提交 SHA，并重新构建浏览器资源和服务入口。
  工作树有未提交或未跟踪文件时拒绝打包，使 `REVISION` 与包内容真实对应。
- 只包含运行所需文件：`local.mjs`、`migrations.mjs`、`vault.mjs`、`vault-format.mjs`、
  `images.mjs`、`search.mjs`、`dist/server/index.js`、`package.json`、`package-lock.json`、
  `drizzle/`（迁移与 `meta/_journal.json`）、按锁文件解析的生产依赖 `node_modules/yaml`、
  `REVISION` 和独立完整性清单 `RELEASE-MANIFEST.json`。不打包 `tests/`、`scripts/`、`client/`
  源码、文档或开发依赖。
- `RELEASE-MANIFEST.json` 记录版本、提交 SHA、Node 版本要求、锁定运行依赖、静态资源摘要、迁移顺序，
  以及除清单自身外每个文件的 SHA-256 与字节数。归档条目按路径排序、固定元数据，同一内容重复打包摘要一致。
- 在仓库外选一个新文件名。打包使用同目录硬链接完成写入，拒绝覆盖已有文件。隔离测试或合成副本可用
  `node scripts/pack-release.mjs --root <干净 Git 副本> <仓库外输出>.tar.gz`，仍执行相同的干净工作树与输出路径检查。

## 验证候选包

使用同一份归档和配套的验证工具。按[测试说明](../tests/README.md)准备 Edge 或 Chromium。

```sh
npm --prefix tests ci
npm run verify:release -- ../shiji-candidate.tar.gz
```

只验证自己从可信代码构建的包。清单可发现缺件或内容不一致，不能验证发布者身份。
验证器使用仓库的测试工具和静态资源清单。子服务以解压目录为工作目录，验证器拦截指向解压目录以外的模块导入。
应用使用单独的临时数据目录。子服务仅继承必要的系统变量（不继承 `JOURNAL_*`、`SHIJI_*`、`PORT`、
代理或 `NODE_OPTIONS`），并显式设置临时 SQLite 数据目录或临时 Vault 目录。

- R56：严格解析归档（只接受普通文件，拒绝目录逃逸、绝对路径、反斜杠、符号/硬链接和重复项），
  核对 `REVISION`、版本元数据、独立完整性清单的逐文件摘要、锁定运行依赖与本地解析、
  `drizzle/` 迁移文件与顺序、静态资源清单；缺失或篡改均在启动服务前失败。
- R57：用同一解压目录分别启动空 SQLite（建库、写入合成消息、重启后仍可读、结论入口隐藏）和合成
  Vault（写入合成消息与结论、重启后仍可读），两模式均检查 `/api/health`、首页与全部静态资源内容摘要，
  并用 Playwright 至少抽查 R34（聊天+搜索选依据、保存结论、回看原话与带图来源）与 R41（列表加载失败、
  重试恢复、保存后更新失败横幅与重试恢复）。
- 输出 `packageSha256`、`manifestSha256`、`revision`、`version` 与各阶段结果。即使摘要相同，重新打包也必须重新运行 `verify:release`。验证成功不代表发布授权，不部署、不修改服务或正式数据。
