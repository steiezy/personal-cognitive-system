项目背景见 README.md。当前工单为 [002 自然对话、资料存档与长期记忆](docs/tasks/002-memory-recall.md)，本次只做 002-A 第二包「视频直链归档」。开始前用 `git status -sb` 核对工作区和分支。按本包列出的验收范围送测，保留第一包的文章与书签行为和 001 功能。

按工单的技术方案实现。动手前在会话里简述用户操作、数据读写路径和计划改动的文件，方案一致即可继续。函数拆分、命名和布局细节由你决定。若需改变用户流程、存储格式、接口约定或验收条件，先说明原因、影响和替代方案，交 Codex 确认相应部分。交付时注明与工单的差异。

开发和修复后，自选最简方式确认改动的核心功能能用即可送测。独立验收和全量回归交给 Orca「测试负责人」。

提交后直接向 Orca 的 `bot:测试负责人` 派单。消息包含仓库位置、工单路径、分支、`git rev-parse HEAD` 的完整产品 SHA、验收编号、自检结果和已知限制。请它独立验收，失败时把复现步骤和 QA 提交回复给你，通过后提交 PR 并回传链接。送测细节见 [Git 交接](tests/README.md#通过-git-交接)。

仅新增 ARCH 架构约束时，按[规则变更流程](docs/architecture.md#规则变更)拆出独立草稿 PR，由所有者逐条批准。

在本机用 Orca CLI 的 `orchestration send --to "bot:测试负责人" --chat new --type handoff --subject "<工单号> 独立验收" --body-file "<送测消息文件>" --json` 发起首次送测。若终端找不到 CLI，Windows 安装位置为 `%LOCALAPPDATA%/Programs/orca/resources/bin/orca.exe`。若提示缺少发送方，在该项目用 `terminal create` 创建自己的派单终端，把返回的 handle 传给 `send --from`。保存成功响应的 messageId，复测沿用同一个 QA 聊天，发送新的修复 SHA。将 PR 链接和剩余待确认项交给 Codex 审查。
