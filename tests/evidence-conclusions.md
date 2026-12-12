# 第七阶段证据 · 从多条原始记录整理一条结论

- 产品 SHA：`95a2e4248bd99eeb6729da02bd5480915a3f87dc`（`claude/001-conclusions`）
- 测试 SHA：`c350ff70e96498cfe20c68e5b6c9b6a5a06fc9f0`（`qa/conclusions`）
- 执行者：Orca 测试负责人
- 日期：2026-12-12
- 本机隔离工作区：`D:\orcaWorkspace\Personal Cognitive System\qa-conclusions`，分支 `qa/conclusions`，从产品 SHA 新建
- 本机：Windows，Node v26.13.1，npm 11，Playwright 1.65.1，Microsoft Edge 390 × 844 触屏视口
- 样本：全部为测试文字、测试链接与 1×1 测试 PNG；每个用例用 `mkdtemp` 临时 vault / 数据目录，未触碰真实 vault、实际数据目录或客户端草稿

## 1. 命令与整体结果

在独立工作区依次执行 `git rev-parse HEAD`（= 产品 SHA）、`node --version`、`npm ci`、`npm --prefix tests ci`、`npm --prefix tests test`。
全量命令退出码 0：

| 套件 | 用例 | 通过 | 跳过 | 失败 |
| --- | --- | --- | --- | --- |
| 服务端/搜索（`test:api`） | 46 | 43 | 3（`vault-tailnet.test.mjs`，按平台仅 Linux） | 0 |
| 浏览器（`test:browser`） | 24 | 24 | 0 | 0 |

共 70 个用例，67 通过、3 跳过。开发侧自带的 `conclusions.test.mjs` 4 个、`conclusions.browser.cjs` 4 个全部通过；Orca 新增
`conclusions.qa.test.mjs` 4 个、`conclusions.qa.browser.cjs` 4 个全部通过，并已接入 `test:api` / `test:browser`。

## 2. R34–R37 逐项证据

| 编号 | 覆盖的用例 | 结果 |
| --- | --- | --- |
| R34 创建与找回 | `conclusions.test.mjs` R34（三条依据写入不可变 Markdown、来源 wikilink 顺序、`capabilities.conclusions`、列表/详情、带图来源原图字节、SQLite 下能力 false 与接口 404、原有记录可读）；`conclusions.browser.cjs` R34（聊天选两条 + 搜索补选一条、托盘计数与移除后再选、手写保存、刷新后从列表再打开、三条依据定位回原话、带图来源打开原图、SQLite 入口隐藏） | 通过 |
| R35 反向查看 | `conclusions.test.mjs` R35（同一来源被两条结论引用、无关记录不出现在任一条）；`conclusions.browser.cjs` R35（共享来源显示两条结论、无关记录无反向入口）；`conclusions.qa.browser.cjs` 首例（修订后被移除的来源不再显示反向入口，当前来源与无关记录表现正确） | 通过 |
| R36 修订与追溯 | `conclusions.test.mjs` R36（两版文件各自只读、列表只含当前版、详情版本倒序、旧版来源顺序）；`conclusions.browser.cjs` R36（编辑器移除一条、通过对话框补一条、当前来源页反映新选择、旧版原判断与三条来源）；`conclusions.qa.browser.cjs` 首例（旧版三条依据按原顺序展示，逐条定位回原话并可返回）；`conclusions.qa.test.mjs` 首例（当前版来源不含已移除记录，旧版保留原三条） | 通过 |
| R37 持久性与重试 | `conclusions.test.mjs` R37（重启后可读当前版与历史版；重放已成功请求返回 200 且版本数与当前判断不变；基准版本过期 409；同 revisionId 改正文/来源 409；缺失来源 404；非法输入 400；SQLite 404）；`conclusions.browser.cjs` R37（重启后历史可读，另一端基于同版本修订后本端冲突并保留输入、可打开最新版）；`conclusions.qa.test.mjs` 第二例（同一基准版本真并发仅一方 201、另一方 409 且不落盘；revisionId 跨结论复用 409 且不覆盖）；`conclusions.qa.browser.cjs` 第二例（服务已保存但响应丢失，实际点重试后只有一版、进入详情） | 通过 |

## 3. 通过条件之外的补充检查

- `conclusions.qa.test.mjs` 第三例：来源记录文件被移走后，结论详情仍保留历史引用（原顺序两条来源），原记录列表已读不到；新版本引用缺失记录返回 404，改用剩余来源成功。对应技术方案「若来源文件后来移走，显示“原记录不可用”，保留历史引用」的数据层。
- `conclusions.qa.browser.cjs` 第三例：上述场景的界面表现——来源卡片显示「原记录不可用」、不提供定位链接，其余来源仍可定位；历史版本数不变。
- `conclusions.qa.browser.cjs` 第四例：SQLite 模式下导航无「结论」入口，直接打开 `#conclusions` 显示「当前模式暂不支持结论」，原有记录可读，`GET /api/conclusions` 404。
- `conclusions.qa.test.mjs` 第四例：正文恰好 100,000 字符可保存；100,001 字符返回 413；正文 CRLF 归一为 LF；空白正文 400。

## 4. 观察项（不阻断）

1. 开发侧新增的输入上限与工单不同：正文 100,000 字符（超出 413）、每条结论最多 100 条依据、来源 ID 不得重复；客户端文本域 `maxLength=100000`。工单只要求正文非空、至少一条来源、ID 合法且不重复。已按开发侧「已知限制」记录，验收按 413/400 结果如实记录，不视为失败。
2. 选择托盘以「清空」取消当前全部选择，没有单独的“退出选择模式”按钮；与开发侧说明一致。
3. 浏览器自检仅在本机 Edge（Chromium 内核）完成，其他浏览器与真实手机未覆盖；H01 仍缺手机真机。
4. R32/R33 的服务器专用用例（Tailscale Serve、systemd 生命周期）本轮在 Windows 上按平台跳过（3 个 `vault-tailnet.test.mjs` 用例），未重跑服务器实例；本轮产品改动只涉及 `api.mjs`、`vault.mjs`、`vault-format.mjs`、`client/*` 与文档/测试，`deploy/` 未变，沿用第六阶段服务器实测结果，不作为本轮新证据。

## 5. 结论

R34–R37 全部通过；R01–R31 全量回归通过；R32/R33 服务器专用用例本轮未重跑（Windows 无对应环境，见上）；H01 阻塞（无手机真机与私有站点入口）。未发现阻断缺陷。
