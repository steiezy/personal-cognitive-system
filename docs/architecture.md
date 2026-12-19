# 拾记架构边界与写入职责

本文记录 `npm run verify:quick` 中 Q02（R45–R52 / ARCH-01..08）、Q04（R63 / ARCH-09）以及公共依赖分类（ARCH-00）的可执行约定。规则由 `scripts/check-architecture.mjs` 静态执行；R52（ARCH-08）复用现有 R43 浏览器资源检查，在保留 `[R43]` 原错误信息的同时附加 `[R52 ARCH-08]` 标签。检查只读取源码并解析语法（`acorn` 与 ESLint 作用域分析），不执行任何被分析的产品或测试代码，不启动真实服务。

## 依赖方向规则

| 编号 | 架构编号 | 规则 | 违规反例 | 正确路径 |
| --- | --- | --- | --- | --- |
| R45 | ARCH-01 | 客户端不得导入服务端 | `client/` 模块直接或经中间模块导入 `api.mjs` 等 `client/` 外模块、Node 内置模块或外部包 | 客户端只依赖 `client/` 内经浏览器资源映射的模块，经 HTTP 调用服务端 |
| R46 | ARCH-02 | 基础计算与存储解耦 | `search.mjs` 导入 `sql-journal.mjs`，或 `images.mjs` 导入 `api.mjs` | 调用方读取/写入数据后把值传给纯计算模块 |
| R47 | ARCH-03 | Worker 依赖链无 Node 专属模块 | `worker.mjs` 经中间文件、再导出或可静态解析动态导入引入 `node:fs`、`fs` 等 Node 内置模块 | Node 操作放在 `local.mjs`，经 `env` 注入（例如 `env.JOURNAL`）；保留构建期虚拟入口 `journal:assets` |
| R48 | ARCH-04 | 格式模块不得依赖 Vault 操作 | `vault-format.mjs` 直接或间接导入 `vault.mjs` | 格式层只接收和返回值，保留既有 `node:crypto`、`yaml` 及对纯常量模块 `images.mjs` 的依赖 |
| R49 | ARCH-05 | 两套存储实现互不导入 | SQL 侧（`api.mjs`、`sql-journal.mjs`、`related.mjs`）导入 Vault 实现，或 `vault.mjs` 导入 SQL 侧 | 保留 `api.mjs` 的 SQL 回退与 Vault 注入；由 `worker.mjs`/`local.mjs` 组合根按环境选择实现 |
| R50 | ARCH-06 | 产品不得依赖测试 | 产品模块静态导入、再导出或动态导入 `tests/` 下文件 | 测试调用产品公开入口，产品不导入测试工具 |
| R51 | ARCH-07 | 产品模块无循环依赖 | A → B → C → A 的导入环 | 提取共同逻辑或反转依赖，报告完整环路 |
| R52 | ARCH-08 | 浏览器依赖必须可交付 | 路径在磁盘存在，但未在 `scripts/browser-assets.mjs` 声明或 Worker 未提供 | 复用 R43 的同一套资源图与 Worker 提供检查，保持原错误文案 |
| R63 | ARCH-09 | 编辑状态规则只接收纯数据 | `client/conclusions/editor-state.js` 直接或经本地模块访问 `document`、`fetch`、`localStorage`、`indexedDB` 等 DOM/网络/存储/浏览器全局，或反向依赖 `client/app.js`、`client/conclusions/editor-view.js` | 状态规则只做普通数据计算；DOM 留在 `editor-view.js`，请求与导航留在 `app.js`，经显式注入的能力或纯函数调用 |
| 定位 | ARCH-00 | 依赖必须可分类 | 依赖无法解析、未在 `package.json` 声明的裸模块、不可静态解析的动态导入、放置错误的 `journal:assets` 或生成物、语法解析失败 | 使用现有产品模块相对路径、声明的外部包、正确的内置模块或允许的虚拟/生成入口；不得静默通过 |

## 检查范围与依赖分类

- **产品模块全集**：递归扫描仓库根目录及子目录中的 `.js`/`.mjs` 产品源码（包含未被入口或资源列表引用的目录与文件），排除质量工具与构建脚本目录（`scripts/`、`tests/`、`build.mjs`、`eslint.config.js`）、生成/数据目录（`dist/`、`data/`、`node_modules/`）以及 `drizzle/`、`deploy/`、`docs/`。新增嵌套客户端模块即使未登记进浏览器资源，也仍会被架构规则扫描到（其可交付性另由 R43/R52 检查可达资源图）。
- **依赖形式**：静态 `import`、`export ... from` 再导出、带副作用导入，以及可静态求值的 `import()`（字符串字面量、仅含可静态解析字符串的模板字面量、字符串字面量拼接）。不可静态求值的动态导入报告 `ARCH-00`，不会静默跳过。
- **分类优先级**：`journal:assets`（构建期虚拟模块）→ 相对路径（产品模块 / 测试 / 生成物 / 非产品文件 / 不存在 / 越出仓库）→ `node:` 或裸写法的 Node 内置模块 → 根 `package.json` 中 `dependencies`、`devDependencies`、`optionalDependencies`、`peerDependencies` 声明的外部包 → 其他一律为未知依赖。
- **外部包不依赖副本的完整 `node_modules`**：分类依据根 `package.json` 声明，因此现有 `--root` 合成副本只复制 `node_modules/globals` 时，`vault-format.mjs` 的 `yaml` 仍被识别为已声明外部包，`node:crypto` 仍被识别为 Node 内置模块。
- **虚拟入口与生成物**：`journal:assets` 只允许出现在 `worker.mjs` 的依赖链内；`dist/server/index.js` 只允许 `local.mjs` 导入，且按生成物识别，不要求该文件在静态检查时已经存在于磁盘。其他位置使用报告 `ARCH-00`。
- **实现选择**：复用已有开发依赖 `acorn` 做纯语法分析，不新增依赖。相比让 esbuild 重新解析/打包整个产品图，acorn 不需要被分析项目安装外部包、不会因解析失败去执行或加载产品代码，并能完整枚举未被引用的文件、再导出和动态导入；浏览器资源的可交付性仍由 R43 的 esbuild/Worker 实测负责。

## 编辑状态纯度（R63 / ARCH-09）

`client/conclusions/editor-state.js` 是结论编辑器的纯状态规则入口：创建新结论/修订编辑器、编辑正文与来源、准备保存请求、落地成功/失败/冲突响应都只接收和返回普通数据。静态检查从该入口沿产品依赖图（静态导入、再导出、可静态解析的动态导入）遍历所有可达本地模块：

- **禁止全局**：DOM（`document`、`window`、`self`、`location`、`history`、元素/事件/观察器等）、网络（`fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`Request`/`Response`、`navigator`、`Worker` 等）、存储（`localStorage`、`sessionStorage`、`indexedDB`、`IDB*`、`caches`、`cookieStore` 等）、其他浏览器宿主全局（`globals.browser` 中非 ECMAScript 内置项，如 `URL`、`setTimeout`、`crypto` 等）以及绕过边界的宿主全局 `globalThis`（含 `globalThis.fetch`、`globalThis["document"]` 成员访问）。普通 ECMAScript 内置对象（`JSON`、`Object`、`Array`、`Map`、`Set` 等）不受限制。
- **禁止反向依赖**：从 `editor-state.js` 直接或经本地辅助模块到达 `client/app.js`（页面入口）或 `client/conclusions/editor-view.js`（编辑器视图）时失败，并输出完整依赖链。
- **不误伤**：全局引用由 ESLint 作用域分析识别，注释、字符串、对象属性名、方法名、标签名与局部/参数/导入同名变量不会被当作全局访问；纯本地辅助模块只要不访问上述全局且不反向依赖页面或视图即可被 `editor-state.js` 导入。
- **错误定位**：输出 `[R63 ARCH-09]`、仓库相对文件路径、行号、完整依赖链与“推荐入口”修复提示；`verify:quick` 以非零状态退出。

## 分层与写入职责

| 层 / 模块 | 职责与边界 | 写入归属 |
| --- | --- | --- |
| `client/app.js` | 浏览器界面、路由与输入；只经 HTTP 调用 `/api/*`，不导入服务端模块；组装结论编辑器状态、视图与保存依赖 | 提交保存请求 |
| `client/conclusions/editor-state.js` | 结论编辑器纯状态规则：创建编辑器、编辑正文/来源、准备保存请求（冻结正文、按顺序复制来源、保持首版/重试标识与基础版本）、落地成功/失败/冲突响应 | 只接收和返回普通数据；不访问 DOM、网络、存储，不导入页面或视图 |
| `client/conclusions/save-conclusion.js` | 异步保存流程：通过显式注入的 `getEditor`/`setEditor`/`isMounted`/`saveRevision`/`refreshConclusions`/`makeId`/`view`/`onSaved` 能力协调请求与视图，处理迟到响应与保存中编辑 | 不直接访问 DOM、网络或存储；请求细节在 `app.js` 边界 |
| `client/conclusions/editor-view.js` | 结论编辑器 DOM 渲染：表单、来源列表、依据选择弹窗、保存状态与冲突链接 | 只负责编辑器 DOM 输出与事件回调，不直接调用服务或存储 |
| `client/drafts.js` | 浏览器草稿存储适配 | **IndexedDB 由 `client/drafts.js` 管理**：按作用域/标签页/路由分类保存草稿、过期清理与跨标签认领 |
| `worker.mjs` | Worker 入口；只依赖 `journal:assets` 与 `api.mjs`，不含 Node 专属模块 | 分发请求与静态资源 |
| `api.mjs` | HTTP 校验、请求边界与存储适配选择：`env.JOURNAL ?? sqlJournal(env.DB, env.BUCKET, owner)` | 通过所选 `journal` 接口写入；保留 SQL 回退及 Vault 注入，不导入 `vault.mjs` |
| `sql-journal.mjs`、`related.mjs` | SQL 适配层与相关记录 SQL 操作；由 `api.mjs` 组合使用 | 通过 `db.prepare(...).bind(...).run()` 与 `bucket.put()` 写入 SQL/Bucket，保留适配层 |
| `images.mjs`、`search.mjs` | 纯基础计算（图片类型/哈希工具、搜索排序与相关主题） | 不读写存储；数据由调用方传入 |
| `vault-format.mjs` | Markdown frontmatter 与 Vault 笔记格式编解码；允许 `node:crypto` 与 `yaml`，不得依赖 `vault.mjs` | 只接收/返回值，不执行 Vault 文件写入 |
| `vault.mjs` | Vault 存储实现；导出 `openVault`，内部以单实例 Promise 队列 `mutate(operation)` 串行协调文件变更 | **Vault 写入经 `mutate` 串行协调**：消息、课程章节、结论修订、相关记录决定均在 `mutate` 内完成原子发布 |
| `local.mjs` | Node 启动入口/组合根；构造 SQLite 适配器或注入 `env.JOURNAL = openVault(...)`，并导入构建产物 `dist/server/index.js` | 启动、身份/来源校验与依赖注入；不承载格式或计算逻辑 |
| `migrations.mjs` | 无副作用迁移文件名清单，由 `local.mjs` 应用 | 只导出有序清单，不启动服务 |

### 写入边界与顺序证明的限制

- 客户端草稿只写浏览器 IndexedDB（`client/drafts.js`）；已发送内容通过 HTTP 写入服务端，由 `api.mjs` 选择 SQL 或 Vault 实现。
- SQL 路径保留 `local.mjs` 的 `openSqlite`/`DB`/`BUCKET` 适配层、`api.mjs` 的 SQL 回退以及 `sql-journal.mjs`/`related.mjs` 的 SQL 语句；Vault 路径由 `local.mjs` 注入 `env.JOURNAL`，所有变更经 `vault.mjs` 的 `mutate` 串行执行。
- 两套存储实现互不导入；`api.mjs` 只依赖共同接口和 `env.JOURNAL` 注入，`local.mjs` 是允许同时看到两套实现的组合根。
- 静态依赖图只能证明“谁导入了谁”，**无法证明写入顺序、重试幂等、并发冲突或外部编辑后的版本一致**。这些行为继续由既有测试保障：R27、R29、R34–R41 以及 R11、R14、R15 等外部编辑、重试、并发与版本验证不得因架构检查而被替代或删除。

## 违规输出与修复

违规时 `verify:quick` 以非零状态退出，输出规则编号与 `ARCH-xx`、完整仓库相对文件路径/依赖链和“推荐入口”修复建议，例如：

```
[R45 ARCH-01] client/bridge.js: line 1: client imports "../api.mjs" (server module outside client/): client/app.js -> client/bridge.js -> api.mjs; ...
  推荐入口: ...
```

发现 R50 时，快速检查跳过需要执行模块的 Worker 构建验证和迁移清单加载，避免执行误引的测试。测试路径识别包括文件 URL、百分号编码、查询串与片段。存在无法分类的依赖时，跳过迁移清单加载并报告失败。修复后须重新运行全部检查。

即使 Worker 构建同时失败，架构检查也会独立运行并报告具体架构错误；R43/R52 的原始浏览器资源错误信息保持不变。

## 规则变更

只有项目所有者能决定哪些长期约束生效。这里采用人工审批流程，共用 GitHub 账号时平台无法识别实际操作者。

1. **先判断是否需要改规则。** 一次性问题修好即可。补业务回归、修正文案、能证明判定结果与覆盖范围不变的重构，走普通流程。按改动效果审核，即使只改测试、排除目录、配置或开发指令，只要改变长期要求、检查范围、例外或阻断条件，就按规则变更处理。
2. **一项决策一份草稿。** 从功能 PR 拆出，选用[规则模板](../.github/PULL_REQUEST_TEMPLATE/rule.md)说明取舍。网页创建时加查询参数 `template=rule.md`，用工具创建时按模板填写正文。新增、修改、合并、删除都要送审。每条新增规则单独提 PR。合并已有规则须列出所有原编号与承接范围。能分别同意或拒绝的改动分开送审。
3. **先验收，再请所有者决定。** 独立 QA 对照变更前后，验证应拦截和应放行的案例。删除规则时说明原反例今后由谁覆盖或为何接受风险。核对最新提交的三项 [CI 检查](../tests/README.md) 和 QA 回执，向所有者展示 PR、规则编号、最终差异与完整 HEAD SHA。
4. **等明确批准。** 所有者可亲自合并。代合并须有所有者针对该 PR、规则和版本的明确批准及代合并授权。聊天确认可直接回复包含这些信息的单一提案。AI、QA、勾选框和 CI 通过均不能代批。HEAD 改变，或基线更新改变了送审差异，原确认失效，须重新验收并请批。拒绝则关闭，暂缓则留在草稿。
5. **遇到问题再复核。** 误报、冲突、例外增多、目标迁移或删除时，用原反例核对还保护什么、是否已有等效保障。仍有独立价值就保留。需要缩小范围、合并或删除时，回到第 2 步。低命中率本身不足以废止规则。当前约束以 `main` 为准，取舍与退出条件留在 PR，历史查 Git。
