# 002-A 第二包 · 视频直链归档独立验收

结论：**FAIL（本机；GitHub Actions 未运行）**。阻断缺陷 **D9**：慢视频是唯一活动任务时，新消息中的后续文章/链接任务停留在 `pending`，直到慢视频完成，违反 R72/R75/R83“慢视频不能阻塞新消息落盘或拖住后续文章”。其余验收项通过。

## 版本、接入与范围

- 产品 SHA：`39fa3000acd1796415eacc2aa6526b856c45bbdd`（分支 `claude/002-archive`，父 `46771424906d2dc33cb8c45ca6b5d85b78d1092f`，工作区干净；相对父提交 15 文件 +1593/-105，新增 `archive-video.mjs`，更新 `archive-fetch.mjs`、`archive.mjs`、`archive-store.mjs`、`api.mjs`、`local.mjs`、`client/app.js`、`client/style.css`、`scripts/release-manifest.mjs` 及开发用例/既有夹具；未新增 ARCH、未改 CI/权限/依赖锁定）。
- QA 同一分支 `qa/002-archive`：从原 QA 回执 `c5359ea82ec8f286a5cda14e507e8ef4b20ba44f` 干净快进至 `39fa300`，新增/修改测试后单独提交测试 SHA `3908d86baffb7dabc2e723cba18d4d24005f7e49`；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive-video.md`。
- 本轮新增 `tests/archive-video.qa.test.mjs`（15 项，`test:api`）、`tests/archive-video.qa.browser.cjs`（4 项，`test:browser`，含 1 项始终运行 SQLite 视频端点用例）、`tests/helpers/archive-qa-video.mjs`（合成视频生成、流式传输、解码核验）；扩展 `tests/helpers/archive-qa-server.mjs`（仅 QA 夹具的视频路由）与 `tests/package.json`（发现清单）。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`。本轮遵守 handoff 要求：沿用原 `qa/002-archive` 分支与工作目录，未新建 QA 分支/工作区。
- 实际环境：Windows 11，Node `v26.13.1`，npm `12.2.3`，Microsoft Edge `158.0.4370.61`（Playwright `1.65.1`，`msedge` 通道），FFmpeg `9.0.2-essentials_build-www.gyan.dev`（`JOURNAL_FFMPEG` 指向本机工具，测试代码与交付包不含本机路径）；本机无独立 `ffprobe`，Path 默认无 `ffmpeg`。
- 仅使用临时 Vault/数据目录与临时合成视频（红/蓝两段 H.264 + 440Hz AAC、无音轨、封面、其他编码、MP3 音轨、截断等），未访问正式库/真实 Vault，未联网真实公网站点，未部署，未合并。

## 阻断缺陷 D9：慢视频阻塞后续消息的归档任务调度

- **严重级别**：阻断（R72/R75/R83 归档部分；实现概要“慢视频不阻塞消息落盘和后续文章”）。
- **复现用例**：`tests/archive-video.qa.test.mjs`，用例 `R72/R75/R83 慢视频未完成时继续发送新消息与后续文章不应被阻塞（缺陷复现）`（约 1022 行，失败断言约 1089 行）；日志 `C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-video-api-own.log` / `qa-video-full-api2.log`。
- **复现步骤**：
  1. 打开归档 `openArchive`（默认上限 `maxConcurrentJobs=3`、`maxConcurrentVideos=1`），视频传输在写出 512 字节后保持不结束（模拟慢视频）。
  2. 发送同一条消息，包含慢视频、文章和书签（`https://media.qatopic.dev/slow.mp4`、`https://tutorial.qatopic.dev/article`、`https://site.qatopic.dev/home`），等待慢视频 `running`、文章 `saved`、书签 `bookmark`。
  3. 慢视频仍未完成时，继续发送一条纯文字新消息和一条带文章链接的新消息（`https://blog.qatopic.dev/plain`）。
  4. 观察新文章任务：2 秒内一直为 `pending`（直到释放慢视频后才继续处理）。
- **预期**：慢视频继续 `running` 时，新消息立即落盘，后续文章任务应被自动派发并完成（`saved`），不被慢视频拖住。
- **实际**：纯文字新消息立即 201 落盘；新文章 `POST /api/messages` 也立即 201，但归档状态一直 `pending`（`archive_jobs` 已建、未派发），此时慢视频仍 `running`，暂存目录仍存在；必须等慢视频完成后才被处理。输出示例：`慢视频仍为 running 时，后续文章停留在 ["pending"]`。
- **根因定位（供修复参考）**：`archive.mjs` `runLoop()` 在 `activeJobs` 非空时执行 `await Promise.race(activeJobs)`；新任务由 `submitMessage/retry/...` 落库后 `scheduleLoop()` 因 `loopPromise` 已存在只设置 `loopWanted = true`，不会唤醒正在等待慢视频的循环，也没有在 `scheduleLoop()` 内直接补 claim。当慢视频是唯一活动任务时，后续新任务要等到该慢视频结束才会被 claim（慢视频预算 `videoJobTimeoutMs` 默认 10 分钟）。
- **影响**：慢视频下载/校验期间，后续新消息中的文章、书签或视频归档全部排队等待；原消息落盘与回执不受影响，但“拖住后续文章”成立。已有快速任务在飞时（如混发文章/书签仍在执行）可能被调度空隙掩盖，故开发自检未暴露。
- **修复建议**：让 `scheduleLoop()` 能唤醒等待中的 `runLoop`（例如 `activeJobs` 与 wake promise 一起 `race`，或在循环中响应 `loopWanted`），或直接把新任务 claim 纳入通知路径；补“慢视频独占时继续发送文章”回归。

## 逐项结果

| 验收项 | 状态 | 独立证据 |
| --- | --- | --- |
| R78 音画与拖动 | **通过** | 真实 FFmpeg 样例 `av.mp4`（320×240、3s、前 1.5s 红/后 1.5s 蓝、440Hz AAC）与 `noaudio.mp4`：归档后清单 `kind: "video"`、`video.sha256/size/durationMs/width/height/hasAudio/videoCodec:"h264"/audioCodec` 与原件一致，快照目录为 `manifest.json` + `<sha256>.mp4`，保存字节逐字节等于原文件；`GET /api/archives/{id}` 只返回元数据（无 `blocks/images`）。原站断开并重启后（离线 harness），全新浏览器上下文（390×844，无共享会话）从搜索进入原消息点「播放服务器副本」：`<video controls playsinline preload="metadata">` 同源 `/api/archives/{id}/video`；实际解码 `videoWidth=320/videoHeight=240/duration≈3`，先后在 0.15s/2.2s 取帧像素为红/蓝（画面变化、拖动位置前进），无错误；独立 FFmpeg 探测该 HTTP 响应字节 `hasAudio=true/audioCodec=aac`，解码音频 RMS>0.02、频率约 440Hz；无音轨样例清单 `hasAudio:false/audioCodec:null`，行与快照页显示「无音轨」而非「含原声」，浏览器播放同样红/蓝帧，FFmpeg 探测 `hasAudio=false`。全程请求全部同源 `offline.base`，无 `qatopic.dev` 请求，离线服务端调用日志 0 次抓取。真实 `local.mjs` HTTP 另验 200/HEAD/206（首/尾/开放/中段）/416 的实际字节与 `Content-Type/Content-Length/Content-Range/Accept-Ranges/Cache-Control/X-Content-Type-Options`，客户端中途断开后服务继续可用且 Windows 上快照文件句柄已释放（可重命名）。 |
| R72/R75/R83 归档部分 | **失败（D9）**；其余通过 | 慢视频回执 <1.5s 返回且 201；同条混发文章/书签在慢视频 `running` 时先完成（`saved`/`bookmark`）；重复提交同 ID 同内容 200、不新增任务不重抓（请求数保持 1）；同条两路视频在首块后同时保持时只有一个暂存目录、0 次校验并发，释放后 `maxActiveValidations=1`、两个快照字节正确，重复提交与重启后不再下载；下载中关闭（取消在途请求、清理 `video.part`、任务回 `pending`）、校验中关闭（清理完整暂存）、发布前崩溃残留（任务 `running` + `video.part`/旧清单）重启均清理半成品并重新下载发布一次；发布后关闭重启无新请求，旧快照 200/206 可读；下载中改写原消息、校验中删除原消息后迟到结果均 `stale/source_changed`，不发布快照、不残留暂存、不自动重抓；旧 attempt 1 迟到被 `superseded`，新 attempt 2 视频清单/快照保留、旧目录清理；历史笔记无提交意图不自动下载（请求 0、`not_classified`、`canArchive/canRejudge=true`），手动重新判断后成功；单条重试只重抓目标（A/B/C/文章计数 1/2/1/1 与 1/3/1/1，其余快照 ID 与字节不变），非法/越界 `linkIndex` 400 不退化为全部，已保存链接手动转存/重新判断不抓取；重试失败（HTTP 503）与工具缺失时旧视频/旧文章副本仍 200/206 可读，成功后新快照字节正确；来源改写/删除后旧快照元数据与视频全部 404 且不自动重抓。**D9**：慢视频独占时后续新文章 `pending`（详见上节）。 |
| R76/R79 视频部分 | **通过** | `GET /api/archives/{id}/video`：200 完整字节；HEAD 同响应头且响应体 0 字节；`bytes=0-0`、`bytes=0-99`、`bytes=100-199`、`bytes=100-`、`bytes=4000-999999`、`bytes=-50`、`bytes=-99999`、`BYTES = 0 - 9` 均为 206 且 `Content-Range: bytes s-e/size`、`Content-Length` 与字节切片精确匹配（HEAD 同样）；`bytes=4096-`、`bytes=5000-5100`、`bytes=-0`、超大数均为 416、`Content-Range: bytes */size`、`Content-Length: 0`、`Accept-Ranges: bytes`、无响应体（GET/HEAD）；多段 `bytes=0-1,5-6`、`bytes=0-1, 4-5`、非法 `items=0-5`、`bytes=abc`、`bytes=`、`bytes=10-5`、`bytes=abc-def`、`bytes=--1`、`bytes=0-1,` 一律忽略返回 200 完整字节且无 `Content-Range`（HEAD 同）。跨账户 owner-b：元数据/GET/HEAD/带 Range 视频、配图、活动、重试均 404，响应头无 `video/*`、`Accept-Ranges`、`Content-Range`、原长度，响应体无 `ftyp`/媒体片段；非法/未知 snapshotId 与文章快照 `/video` 均 404；无归档能力（env 缺 `getVideo` 或 SQLite 模式）GET/HEAD 404 不泄露。文件追加字节/缺失、清单坏 `urlHash`/`kind` 不匹配/非法 `video`/大小不符/错误 sha/损坏 JSON 均使视频字节 404（相关元数据按清单校验/文件缺失分别为 200/404），恢复后重新 200；来源外部改写/删除后全部 404。分流：最终响应 `video/mp4`、`application/mp4`、`application/octet-stream`、`binary/octet-stream`、`application/binary`、缺失 Content-Type 时检查前 64 字节 ISO BMFF，无后缀直链保存成功；HTML 即使路径 `.mp4` 仍走第一包文章/书签，不创建视频暂存；HTML/PNG/QuickTime `qt  `/3GP `3gp4`/`mdat`/text + 视频类型或伪装扩展名均 `unsupported_format`，不暂存不发布；跳转 `127.0.0.1` 与 DNS 解析 `10.0.0.5` 均 `blocked_address` 且只请求初始 URL；跳转公网视频保存成功，`sourceUrl`/标题取最终 URL，清单 `source.urlHash` 仍为原链接哈希，清单与原消息不泄露查询参数；6 种附言变体与标点顺序均保存为视频，每条 1 次抓取；旧版无 `kind` 文章清单与旧 `state.sqlite`（两表均无 `kind/video_meta` 列）自动迁移，旧文章正文/配图可读、不回扫，`/video` 404，迁移后新视频可保存。 |
| R78 失败与 R80 恢复 | **通过** | 确定性注入与真实 FFmpeg 双路径：声明长度超限、缺失长度流式超限、实际字节与声明长度不符（`incomplete_transfer`）、下载停顿（`timeout`，在途响应中止）、整体视频任务超时（`timeout`）、校验工具报告超时（`video_timeout`）、最大归档磁盘（声明阶段/写入阶段）、可用空间不足（`storage_full`）、工具缺失（真实 spawn 不存在路径，`video_tool_unavailable`）、截断（`video_incomplete`）、非 H.264（`video_codec_unsupported`）、MP3 音轨（`video_audio_unsupported`）、单帧封面（`video_cover_only`）、纯音频（`video_audio_only`）、时长超过 `maxVideoDurationMs`（`video_too_long`）、探测超时（`video_timeout`）均失败且不发布、无快照、暂存清理、原话/链接保留可搜、`canRetry=true`，`reason` 文案对应；旧视频/文章在工具缺失与重试失败后仍可读可播。备份：停服复制整个 Vault 到新目录，离线传输请求 0 次，哈希/文件名不变，视频元数据/完整字节/范围末尾 64 字节、文章正文/配图 PNG、搜索原消息均通过；备份恢复目录用交付包解包后的 `local.mjs` 启动，断源下全新浏览器完成视频实际播放（红/蓝帧）与第一包图文打开（正文、同源图片字节 PNG），请求全部同源、无 `qatopic.dev`、无归档初始化错误。交付包：产品 `39fa300` 干净工作树两次 `pack:release` 结果一致且 `verify:release` 通过（sqlite/vault/R34/R41），解包 1374 文件含 `archive-video.mjs`/`RELEASE-MANIFEST.json`（清单列出该文件），无 `.mp4/.m4a/.mov/...` 媒体文件，全部文件不含本机 `imageio_ffmpeg`/`AppData/Roaming/Python`/FFmpeg 路径。 |
| 回归 | **通过（除 D9 新用例外）** | `npm ci`、`npm --prefix tests ci`、`verify:quick`、`lint` 退出 0；QA 新 API `tests/archive-video.qa.test.mjs` 15 项 **14 通过 / 1 失败（D9）**，10.53s；QA 新浏览器 `tests/archive-video.qa.browser.cjs` **4/4 通过**，20.27s；全量 API 263 项 **259 通过 / 1 失败（D9）/ 3 Linux R32 跳过**，118.53s（其余既有 R01–R71、001、草稿、搜索、非 Vault、第一包文章书签、质量/架构/隔离/发布用例均 0 失败）；全量浏览器 59 项 **59/59 通过 / 0 失败 / 0 跳过**，60.45s（既有 55 项 + 新增 4 项）。 |

## 执行命令与日志

- 工作目录：`D:/orcaWorkspace/Personal Cognitive System/qa-002-archive`（`qa/002-archive`）。
- 命令：`npm ci`；`npm --prefix tests ci`；`npm run verify:quick`；`npm run lint`；`node --test --test-reporter=spec tests/archive-video.qa.test.mjs`；`node --test --test-reporter=spec tests/archive-video.qa.browser.cjs`；`npm test`；`npm run test:browser`；`npm run pack:release -- <外部 tar>`；`npm run verify:release -- <外部 tar>`。其中视频真实验证设置 `JOURNAL_FFMPEG=<本机 FFmpeg 9.0.2>`；交付包复测设置 `QA_VIDEO_RELEASE_DIR=<解包后的产品包目录>`。
- 日志（工作台临时目录）：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-video-quick-final.log`、`qa-002-video-lint-final.log`、`qa-002-video-api-own.log`、`qa-video-browser-run2.log`、`qa-video-full-api2.log`、`qa-video-full-browser.log`、`qa-002-video-release/pack.log`、`qa-002-video-release/verify-release.log`。
- 发布包：`files=1374`，`packageSha256=c40455ec20ed4c1316d499cd50a7bc62bed42ed16db0affc4762036b4b8fe1fc`，`manifestSha256=60d3803a0819a5a8f031f2d6b3ea4ffd665a2dbef545425199a105575830b8aa`，`revision=39fa3000acd1796415eacc2aa6526b856c45bbdd`，`verify:release` 通过（`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok`）。

## 已测 / 未测 / 真机与观察

- 已测：上述 R72/R75/R76/R78/R79/R80/R83 第二包范围与全量自动回归；真实 FFmpeg 校验与真实 Edge 视频解码/拖动/音轨探测/无音轨样例；真实 `local.mjs` HTTP 范围与断开；离线备份恢复与交付包解包断源播放；旧版文章/状态库迁移。
- **未测/真机单列**：未操作真实手机，真机跨设备播放、拖动、音频外放/耳机与弱网切换（H01 及第二包真机验收）未跑；390×844 模拟视口不能代签。真实公网授权视频站点、真实平台/HLS/DASH/播放列表、转码、多文件 MP4、字幕/播放器页面、HEVC/H.265 或非 AAC 转码支持按已知限制不在本包（仅验证拒绝其他编码/音轨）；线上部署、GitHub Actions 真实结果与分支保护、Linux 服务器运行未执行；3 个 Linux R32 用例在 Windows 跳过，POSIX `chmod`/ACL 未在本机验证；真实 Vault/正式库未访问。无 FFmpeg 的运行器上真实校验用例按设计不注册（不产生 skip，保持 Linux `# skipped 0`），确定性注入用例始终运行；本机真实用例已实际执行。
- 观察（非阻断）：
  - **O-V1**：送测自检报告 `packageSha256=9fbdafc5163ce143a469afd13e023f83f619e2954782db26d72ed6c955b5e4a7`、`manifestSha256=6b48ad7610bd6c2205a0a15f03cfbf98104cd7b1d5d8cfb948caab45683ba04d`；QA 从精确产品 SHA `39fa300` 干净工作树两次独立重打均得到 `packageSha256=c40455ec20ed4c1316d499cd50a7bc62bed42ed16db0affc4762036b4b8fe1fc`、`manifestSha256=60d3803a0819a5a8f031f2d6b3ea4ffd665a2dbef545425199a105575830b8aa`（同为 1374 文件、revision 正确），且本机包 `verify:release` 通过。请开发核对自检包生成时点/内容差异，不属于本次 D9 阻断判断。
  - **O-V2**：整体视频任务超时（超过 `videoJobTimeoutMs`）最终错误码为既有 `timeout`（原因“网站响应超时。”），而校验工具内部超时为 `video_timeout`；两者均失败不发布，语义可接受，记录口径。
- 下一步：开发修复 D9 后以新产品 SHA 复测；测试分支与回执保留，复测通过后再按派单要求提草稿 PR；本轮失败按流程未开 PR、未合并、未部署。

## D9 修复复测 · 产品 ef64b96（2026-12-23，PASS）

结论：**PASS（本机；GitHub Actions 待核）**。D9 已关闭；第二包 R72/R75/R76/R78/R79/R80/R83 视频子项复测与全量回归通过。

### 版本、接入与差异

- 产品 SHA：`ef64b963bc8ef2a8269ce64264cf4c3430c438e5`（分支 `claude/002-archive`，父 `39fa3000acd1796415eacc2aa6526b856c45bbdd`，工作区干净；相对 `39fa300` 仅 2 文件 `archive.mjs`、`tests/archive.test.mjs`，+79/-3；未新增 ARCH、未改 CI/权限/依赖/打包逻辑）。
- 修复核对：`archive.mjs` 新增 `loopWake`/`wakeLoop()`；`scheduleLoop()` 在 `loopPromise` 已存在时唤醒循环；`runLoop()` 将 `Promise.race(activeJobs)` 与唤醒 promise 竞速，唤醒后按 `maxConcurrentJobs` 重新 claim，claim 后复位 `loopWanted`，`finally` 清理 `loopWake` 并等待在途任务；`close()` 置 `closing` 后不再调度并仍等待 `loopPromise`。断言逻辑覆盖慢视频仍 `running` 时新消息与后续文章完成、释放后收尾慢视频。
- QA 同一分支 `qa/002-archive`：从原 `01cc031` 合并产品 `ef64b96`，合并提交 `ec53d2d8b472bc312c31f31a64393810eea10e9f`（无冲突，保留测试提交 `3908d86` 与首轮回执 `01cc031`，产品与测试均为当前 HEAD 祖先）；本轮未改测试代码，测试 SHA 保持 `3908d86baffb7dabc2e723cba18d4d24005f7e49`；回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive-video.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`。环境沿用并实测：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge `158.0.4370.61`（Playwright `1.65.1`，`msedge`），FFmpeg `9.0.2-essentials_build-www.gyan.dev`（`JOURNAL_FFMPEG`）；仅临时 Vault/数据目录与合成视频，未访问正式库/真实 Vault，未联网真实公网站点，未部署。

### D9 关闭核对

- 独立复现用例 `tests/archive-video.qa.test.mjs`「R72/R75/R83 慢视频未完成时继续发送新消息与后续文章不应被阻塞（缺陷复现）」从首轮 2 秒超时失败转为 **1/1 通过**（749 ms，日志 `qa-002-video-r2-d9-only.log`）：慢视频在写出 512 字节后保持不结束、同条慢视频+文章+书签中文章/书签先完成后，继续发送纯文字新消息立即 201 落盘，继续发送带文章链接的新消息在慢视频仍 `running` 时自动完成 `saved`，不再停留 `pending`；释放慢视频后原任务正常收尾。
- 开发新增回归用例 `tests/archive.test.mjs`「归档调度：慢视频未完成时新消息与后续文章任务不被阻塞」通过；独立文件 **16/16 通过**（4.93 s，`qa-002-video-r2-dev-archive.log`）；24 项既有 QA 第一包 API 与全量回归均通过，修复未引入调度/取消/关闭回归（下载中/校验中关闭回 `pending`、发布后重启不重下、旧 attempt、来源改写、并发槽位串行等均保持通过）。

### 复测执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 退出 0（QA 工作树及 `ef64b96` 干净 detached 工作树均通过） |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive-video.qa.test.mjs` | **15/15 通过**，8.18 s（含 D9 复现用例、真实 FFmpeg 校验/归档/范围 HTTP、跨账户/篡改、失败与重试、备份/旧库迁移） |
| 独立 `tests/archive-video.qa.browser.cjs`（全量浏览器套件内） | 新增 4 项通过；全量浏览器 **59/59 通过 / 0 失败 / 0 跳过**，61.74 s（390×844 模拟视口，无 O8 波动；交付包用例使用 `ef64b96` 解包目录） |
| 独立 `tests/archive.test.mjs` | **16/16 通过**，4.93 s（含新增 D9 回归） |
| `npm test` 全量 API | 264 项：**261 通过 / 0 失败 / 3 Linux R32 跳过**，119.14 s（日志 `qa-002-video-r2-full-api.log`） |
| 产品 `ef64b96` 干净 detached 工作树 `pack:release` | 通过：`files=1374`，`packageSha256=37def0a4429986fb5f4eb95144cf9303e5d60b597e53bd398b378e5f941dbc7f`，`manifestSha256=071978dbd5f3bc4f6938467171fa624a09eb825133ab7b34a8c44eb830f37a69`，`revision=ef64b963bc8ef2a8269ce64264cf4c3430c438e5` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)`；解包 1374 文件含 `archive-video.mjs`/`RELEASE-MANIFEST.json`，无媒体与本机工具路径（浏览器 R80 用例对 `QA_VIDEO_RELEASE_DIR` 解包目录全文件扫描通过） |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-video-r2-npmci.log`、`qa-002-video-r2-testsci.log`、`qa-002-video-r2-quick.log`、`qa-002-video-r2-lint.log`、`qa-002-video-r2-api-own.log`、`qa-002-video-r2-d9-only.log`、`qa-002-video-r2-dev-archive.log`、`qa-002-video-r2-full-api.log`、`qa-002-video-r2-full-browser.log`、`qa-002-video-r2-release/pack.log`、`qa-002-video-r2-release/verify-release.log`。

### 逐项复核与范围

- R78 音画与拖动：真实 FFmpeg 红/蓝 H.264+AAC 与无音轨保存、摘要/元数据/原文件字节一致；断源重启后全新浏览器上下文搜索进入原消息、实际解码 320×240/3s、0.15s 红帧与 2.2s 蓝帧拖动、HTTP 字节独立解码 440Hz AAC、无音轨标明、零回源全部保持通过。
- R72/R75/R83 归档部分：**D9 关闭**；慢视频不阻塞后续新消息/文章、混发文章书签先完成、重复提交不重复下载、暂存校验串行、下载中/校验中/发布前残留中断恢复清理、发布后重启不重下、来源改写/删除迟到 stale、旧 attempt superseded、历史笔记不手动不下载、单条重试只抓目标、失败/工具缺失保留旧副本、来源改写旧版本不可见均通过。
- R76/R79 视频部分：元数据仅元信息；GET/HEAD/206/416 与多段/非法 Range 忽略 200 的字节响应头、跨账户/来源失效/清单文件异常/无能力统一 404 不泄露、无后缀/通用二进制/缺失类型、HTML `.mp4` 走首包、伪装格式与跳转非公网拒绝、附言变体、旧清单/旧状态库迁移不回扫均保持通过。
- R78 失败与 R80 恢复：声明/缺失超限、长度不符、停顿/整体/校验超时、磁盘/空间、工具缺失、真实截断/非H264/MP3/封面/纯音频/过长/探测超时失败不发布与清理；单条重试转成功；备份恢复断源与 `ef64b96` 交付包解包断源播放及首包图文均通过。
- 回归：全量 API 0 失败（除 3 个 Linux R32 平台跳过），全量浏览器 59/59，`verify:quick`/`lint` 通过；001、草稿、搜索、非 Vault、第一包文章书签及质量/架构/隔离/发布用例保持通过。
- 未测/真机单列：未操作真实手机，真机跨设备播放、拖动、音频外放/耳机与弱网切换（H01 与第二包真机验收）未跑，390×844 模拟视口不能代签；真实公网视频站点/HLS/DASH/平台解析/转码、线上部署、GitHub Actions 真实运行与分支保护未执行；3 个 Linux R32 与 POSIX `chmod`/ACL 未在本机运行；真实 Vault/正式库未访问。无 FFmpeg 运行器上真实校验用例按设计不注册以保持 `# skipped 0`（确定性用例仍运行）。
- 观察：**O-V1 已解释关闭**：开发确认首轮打包摘要差异仅来自全新检出 CRLF 与开发工作树 LF 新写文件的行尾字节，非产品差异；本轮从 `ef64b96` 干净 detached 检出独立打包得到上述新摘要并通过 `verify:release`。**O-V2 保留非阻断**：整体视频任务超时错误码为 `timeout`，校验工具内部超时为 `video_timeout`，两者均失败不发布。
- 下一步：推送 `qa/002-archive` 并向 `main` 提草稿 PR，交送测方/Codex 审查与核对 GitHub Actions；未合并、未发布、未部署。

## PR #20 复核修复复测 · 产品 4f2b3e5（2026-12-23，PASS）

结论：**PASS（本机；GitHub Actions 待核）**。PR #20 复核提出的两项反例（三条慢视频排队时文章保存与等待连接有界；未知/已知长度不侵占磁盘预留）修复通过，独立新增两项回归并复测第二包全部验收项与全量回归通过。

### 版本、接入与差异

- 产品 SHA：`4f2b3e50bb68e07ba16316902417e9088a538400`（分支 `claude/002-archive`，父 `cc22ba148f1267a8ae95202b414772def15611e8`，其父为 QA 上一轮回执 `957b5e6aeb8333765d65539401123052acbd0eef`；工作区干净）。相对父 `cc22ba1` 仅改 `archive.mjs`、`archive-store.mjs`、`tests/archive.test.mjs`（+381/-53）；未改 ARCH/CI/权限/依赖/打包/客户端/API 约定；工单更新在 `cc22ba1`（新增「PR #20 复核修复」两项及平台选档说明，后者留到合并后，不在本轮范围）。
- 修复核对：`archive.mjs` 用 `createVideoGate`（活动上限 1、等待上限 `maxConcurrentJobs - maxConcurrentVideos`=2）替代原信号量；等待视频进入 parked 且不计入通用任务槽（`parkedVideoJobs`），`freshJobs`/`deferredJobs` 与 `claimJobById` 让容量满后新入队请求优先尝试、历史积压留在 pending；新入队视频在等待满时以 `video_wait_full` 中止响应、回同 attempt `pending` 并被 defer，不残留暂存/连接；parked 任务仍受 `videoJobTimeoutMs` 与关闭中止；`videoStorageBudget` 统一计算 `freeSlack` / `archiveSlack`，声明长度先比余量、流式写入按累计 `written + chunk` 对比同一份余量，失败清理暂存且不覆盖旧副本；`openArchive` 支持可选 `freeDiskBytes` 注入。
- QA 同一分支 `qa/002-archive`：因产品分支已包含上一轮回执，QA 直接干净快进 `957b5e6→4f2b3e5`（保留既有测试与回执，无合并提交）；新增独立两项回归到 `tests/archive-video.qa.test.mjs`（+473/-2），单独提交测试 SHA `5b74345e02dec515ef611a689e356c4f911bc676`；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive-video.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`。环境沿用并实测：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge `158.0.4370.61`（Playwright `1.65.1`，`msedge`），FFmpeg `9.0.2-essentials_build-www.gyan.dev`（`JOURNAL_FFMPEG`）；仅临时 Vault/数据目录与合成视频，未访问正式库/真实 Vault，未联网真实公网站点，未安装软件、未改全局配置、未部署。

### 独立新增两项回归

1. **`R72/R83 PR20 修复：三条慢视频占满通道时文章仍保存，等待连接有界、积压不重复下载，关闭与超时可恢复`**（`tests/archive-video.qa.test.mjs`）通过（1.03 s）：
   - 同条 3 条不同 MP4 直链（均在首个 512 字节后暂停）：默认通道下稳定为 1 活动 + 2 等待共 3 条视频连接；仅活动视频有 1 个暂存目录，等待视频不落盘；此时单发文章立即 201 落盘并在慢视频仍全部 `running` 时 `saved`（正文快照与 PNG 配图可读）；放行后 3 条视频各自只请求 1 次、各发布 1 个快照且保存字节与原件一致，校验并发最大 1，暂存清空。
   - 同条 5 条慢视频积压：仅建立 3 条视频连接（1 活动 + 2 等待，连接峰值=3）；第 4/5 条活动状态保持 `pending` 且网络请求为 0，不占用连接；满额时新发视频首次探测被中止并回到 `pending`（同 attempt 1、无暂存、无快照、不残留连接），释放后 5 条积压各请求 1 次、满额视频经重新排队共 2 次请求，6 条视频全部各发布 1 个快照且字节正确、连接/暂存归零。
   - 3 条慢视频（1 活动 + 2 等待）暂停中关闭：3 个响应全部 `aborted`（未完成），暂存清空、快照 0，数据库 3 个任务全部 `pending`（attempt 1、无 snapshot/error）；重启后全部保存一次、字节正确。
   - 等待视频超时：`videoJobTimeoutMs=250` 下 1 活动 + 2 等待三路均 `failed`、`errorCode=timeout`、原因“网站响应超时。”、响应全部中止、暂存清空、无快照。
2. **`R78/R80 PR20 修复：64 MiB 预留 + 1024 B 可用空间下 16,671 B 视频带/不带 Content-Length 均在写前报 storage_full，清理暂存保留旧副本，恢复空间后精确预算重试成功`**（`tests/archive-video.qa.test.mjs`）通过（0.26 s）：
   - 先保存旧视频副本；通过 `openArchive({ freeDiskBytes })` 模拟可用空间 = 默认 64 MiB 预留（`ARCHIVE_LIMITS.minFreeDiskBytes` 断言）+ 1,024 B，同一份 16,671 B 合成 MP4 按 512 B 分块：带 `Content-Length` 在暂存打开前直接 `storage_full`（无任何暂存残留）；不带 `Content-Length` 流式写入在侵占预留前 `storage_full`，暂存文件与目录清理、无快照；两者原因“存储空间不足，暂时无法保存视频。”，`canRetry=true`，原消息保留可搜，旧视频完整/后缀 Range 仍可读且字节一致。
   - 恢复空间为恰好 64 MiB + 16,671 B（验证累计写入只对比同一份余量、不重复计入也不重复扣减），对两条失败消息分别 `archive/retry` 均成功保存 1 个新快照且字节逐字节一致（各 URL 共 2 次请求：失败 1 + 重试 1）；旧副本保持原 ID/原字节；暂存清空、总快照 3。

### 真实 FFmpeg 用例执行结果（区分本机与 CI）

- **本机（配置 `JOURNAL_FFMPEG` 为 FFmpeg 9.0.2）**：真实 FFmpeg 用例全部实际执行并通过。
  - QA `tests/archive-video.qa.test.mjs` **17/17 通过**（9.64 s），其中真实 FFmpeg/真实媒体用例 3 项：「R78 本地 FFmpeg 校验：音画/无音轨成功，封面/纯音频/编码/截断/超限/超时/工具缺失失败，路径安全」「R78 真实 FFmpeg 归档：音画与无音轨保存成功且可独立解码，截断/非H264/MP3音轨/封面/纯音频/过长/校验超时失败不发布，单条重试转成功」「R76/R79 真实 local.mjs HTTP：视频 200/HEAD/206/416 字节与响应头，客户端断开后释放句柄并继续服务」；其余 14 项为确定性注入/合成样例（含新增两项与工具缺失 `video_tool_unavailable`）。
  - 全量浏览器 **59/59 通过**（66.77 s），其中 QA 视频浏览器 4 项全部执行（3 项真实 FFmpeg/真实播放：音画与无音轨保存+断源重启全新 Edge 搜索进入实际解码拖动+零回源、混发慢视频/文章/书签与失败重试播放、`4f2b3e5` 交付包解包断源播放+首包图文；1 项始终运行 SQLite 404 用例）。
- **CI / 无 FFmpeg 模拟（本机取消 `JOURNAL_FFMPEG` 且 PATH 无 `ffmpeg`）**：真实媒体用例按设计不注册（不产生 skip），确定性用例仍运行通过：QA API **14/14 通过**（6.51 s，0 跳过；缺少 3 项真实 FFmpeg 用例），QA 浏览器 **1/1 通过**（2.36 s，0 跳过；缺少 3 项真实媒体浏览器用例）；工具缺失场景由确定性 `video_tool_unavailable` 用例覆盖，但无 FFmpeg 运行器不覆盖真实 FFmpeg 解码/编码矩阵与真实播放媒体校验。实际 GitHub Actions 尚未运行/待核，预计 Linux 无 FFmpeg 任务 API 265 项、浏览器 56 项（含 3 个 Linux R32），不得以本机总数代替 CI 记录。

### 复测执行结果与范围

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 退出 0（QA 工作树与 `4f2b3e5` 干净 detached 工作树均通过） |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive-video.qa.test.mjs`（本机 FFmpeg） | **17/17 通过**，9.64 s；含新增两项 PR #20 回归、D9 复现及上一轮 15 项全部保持通过 |
| 独立 `tests/archive.test.mjs`（开发用例） | **18/18 通过**，5.31 s（含开发新增两条：多条慢视频排队时文章保存、未知长度磁盘预算） |
| `npm test` 全量 API（本机 FFmpeg） | 268 项：**265 通过 / 0 失败 / 3 Linux R32 跳过**，126.67 s |
| `npm run test:browser` 全量浏览器（本机 FFmpeg） | **59/59 通过 / 0 失败 / 0 跳过**，66.77 s（交付包用例使用 `4f2b3e5` 解包目录） |
| 产品 `4f2b3e5` 干净 detached 工作树 `pack:release` | 通过：`files=1374`，`packageSha256=6023efd60cf1ef1ab1a335abd08e6846370729db8b0d4d19297daaf116d5e6cf`，`manifestSha256=2df458c1b6cd6c6cb8dd625ef077dfa12218159b4220ed185695a6f0123d8187`，`revision=4f2b3e50bb68e07ba16316902417e9088a538400` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)`；解包 1374 文件含 `archive-video.mjs`/`RELEASE-MANIFEST.json`、无媒体与本机工具路径 |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-video-r3-api-own.log`、`qa-002-video-r3-api-noffmpeg.log`、`qa-002-video-r3-browser-noffmpeg.log`、`qa-002-video-r3-dev-archive.log`、`qa-002-video-r3-full-api.log`、`qa-002-video-r3-full-browser.log`、`qa-002-video-r3-quick.log`、`qa-002-video-r3-lint.log`、`qa-002-video-r3-npmci.log`、`qa-002-video-r3-testsci.log`、`qa-002-video-r3-release/pack.log`、`qa-002-video-r3-release/verify-release.log`。

- 第二包其余复核保持通过：R78 真实音画/无音轨保存与独立解码、断源重启全新 Edge 搜索进入实际拖动、零回源；真实 `local.mjs` HTTP 200/HEAD/206/416 与断开释放句柄；R76/R79 元数据与隔离/异常 404 不泄露、无后缀/通用类型/HTML `.mp4` 首包/伪装与跳转非公网/附言变体/旧清单与旧状态库迁移；R72/R75/R83 D9 回归、混发/重复提交/中断恢复/迟到 stale/旧 attempt/历史笔记/单条重试/旧副本；R78 失败与工具缺失不误报、单条重试、备份恢复与交付包解包断源播放及首包图文；001、草稿、搜索、非 Vault、第一包文章书签与质量/架构/隔离/发布用例全量通过。
- 未测/真机单列（不变）：真实手机跨设备播放/拖动/音频外放/耳机与弱网、H01 与第二包真机验收未操作，390×844 模拟视口不能代签；真实公网视频站点/HLS/DASH/多档选档/平台解析/转码、线上部署、真实 GitHub Actions 与分支保护未执行；3 个 Linux R32 与 POSIX `chmod`/ACL 未在本机运行；真实 Vault/正式库未访问。平台选档按工单留到 PR #20 合入后，不在本轮范围。
- 观察（非阻断）：**O-V1 已关闭**（行尾差异解释；本轮 `4f2b3e5` 干净 detached 打包摘要如上）；**O-V2 保留**（整体任务超时 `timeout` / 校验工具超时 `video_timeout`）。**O-R3-1**：若重启前数据库已留下 3 条 pending 慢视频与 1 条同样未开始的 pending 文章（运行中新增文章场景不受影响），重启后初始 claim 仍先领取 3 条视频并形成 1 活动 + 2 等待，历史 pending 文章会等视频容量释放后才处理（探针：3 条 held 视频 + 预置 pending 文章，300 ms 后文章仍 `pending`，释放后文章与 3 视频全部保存）；本轮两项验收与“关闭后重启视频全部恢复”均通过，若要求重启后历史 pending 文章也优先于满额视频队列，建议后续单独评估。
- 下一步：更新原草稿 PR #20 的正文与验证摘要（保持 Draft，不新建 PR、不转 ready、不合并、不部署），回传产品/测试/回执 SHA 与限制；交送测方/Codex 复核并核对 GitHub Actions。

## PR #20 第二轮复核「链接识别与双队列」复测 · 产品 0f2e950（2026-12-23，PASS）

结论：**PASS（本机；GitHub Actions 待核）**。有限链接识别与独立网页/视频双队列实现通过；按新语义独立更新旧计数断言并新增双队列回归，第二包全部验收项与全量回归通过。

### 版本、接入与差异

- 产品 SHA：`0f2e95077298c905944035ffd39ce57d9adb2aaa`（分支 `claude/002-archive`，父 `a364ec2259a76e048b0d461254debbaefa78eedb`，其父为 QA 上一轮回执 `5fe981c1de068d41a285378db27657078e795fa2`；工作区干净）。`a364ec2` 为工单更新（「链接识别与双队列（第二轮复核）」，平台选档留后续）；`0f2e950` 相对父仅改 `archive-fetch.mjs`、`archive.mjs`、`archive-store.mjs`、`tests/archive.test.mjs`（+919/-373），未改 ARCH/CI/权限/依赖/打包/客户端/API 约定；存储仅新增只读 `getJobById`。
- 修复核对：`archive-fetch.mjs` 增加 `archivePhase`（recognize/web/video/web-fetch/video-fetch）与识别句柄/`closeRecognition`；识别按最终响应类型/前 64 字节文件头判别，沿用逐跳公网校验与限制；`archive.mjs` 改为识别并发（`maxConcurrentJobs` 默认 3）与网页/视频各 1 个 FIFO 执行名额，空闲复用识别响应、忙时关闭响应仅排标识，出队复核任务/来源/attempt/响应类型，类型变化最多 2 次 reroute 后报 `type_changed`，保留超时 deadline、关闭将活动与排队任务回 pending 并清理暂存、重启重建队列、磁盘预算、旧副本保护与失败重试。
- QA 同一分支 `qa/002-archive`：因产品分支已包含上一轮回执，QA 直接干净快进 `5fe981c→0f2e950`；修改 5 个测试文件并新增双队列回归后单独提交测试 SHA `5d1b2435e667fe1cca34028930a27ad0a28b0c67`；本回执单独提交 `tests/README.md` 与 `tests/evidence-002-archive-video.md`。
- 工作台三份原文本轮逐个重新打开核对：`F:/AI Workplace/projects/pcs/README.md`、`F:/AI Workplace/coordination.md`、`F:/AI Workplace/development.md`。环境沿用并实测：Windows 11，Node `v26.13.1`，npm `12.2.3`，Edge `158.0.4370.61`（Playwright `1.65.1`，`msedge`），FFmpeg `9.0.2-essentials_build-www.gyan.dev`（`JOURNAL_FFMPEG`）；仅临时 Vault/数据目录与合成视频，未访问正式库/真实 Vault，未联网真实公网站点，未安装软件、未改全局配置、未部署。

### 旧断言独立更新（区分识别请求、完整下载、发布次数）

- 新语义：空闲链接识别后复用同一响应直接交接（HTTP 1 次）；因同类队列忙而排队的链接为有限识别 1 次（读取 ≤64 B 后关闭响应）+ 正式取回 1 次（最多 2 次 HTTP）；每个链接完整处理/完整下载/发布各 1 次。有限识别不计为重复下载。
- `tests/archive.qa.test.mjs`（28/28 通过）：
  - 页面分类变体：5 条消息各 2 链接，由 10 次改为 15 次（每消息 3 次：1 空闲复用 + 1 排队识别+正式取回）；配图仍各 1 次、书签无配图请求。
  - 提交标记恢复：三条链接（首页、教程、unknown）请求计数为多重集 `[1,2,2]`、配图 1 次（不绑定哪一条先占用网页队列），`forceFlags` 按识别/处理与手动/重判阶段核对（`/unknown-rejudge` 4 次不强制，`/unknown-manual`、`/login` 为 `[false,false,true,true]`）。
  - 无提交标记 200 重试：两条链接合计 3 次页面请求（各 1~2 次），配图 1 次，再次等价 200 重试不增加请求。
  - 逐条重试：改为测试在重试前显式切换响应（避免识别请求被旧计数器误当正式次数）；初始 `/mix-b` 识别即 503 为 1 次，`/mix-a/c/d` 各 1~2 次；重试 B 仅 B 新增 1 次，重试 A 仅 A 新增 1 次，非法/空操作不变；缺省重试两条新增计数为 `[1,2]`（非重复下载）。
- `tests/archive.qa.browser.cjs`（8/8 通过）：QA 夹具 `fetchArticle` 阶段日志在双队列下每次完整处理有 2 条阶段记录（识别 + 交接/正式取回）或按排队次数（正常 2、重试累加）；按此更新分类/混合/未存全/查询片段重试/历史笔记手动转存/恶意页/目录/CodeMirror/逐条重试的阶段计数与注释；页面行为、快照 ID、配图字节、跨账户/离线/备份/ SQLite 断言保持不变。
- `tests/archive-video.qa.test.mjs`（20/20 通过）：
  - 同条两路慢视频：仅 1 条活动连接、另一条排队识别后关闭响应；释放后两条各完整下载/校验一次，HTTP 次数为 `[1,2]`，重复提交与重启不增加请求。
  - 单条重试：B 路由按「排队识别 → 首次正式取回长度不符（`incomplete_transfer`）→ 重试识别 503（`http_503`）→ 重试空闲复用成功」4 次阶段请求；A/C/文章/配图计数与快照不变。
  - 原 PR20 队列用例更新为双队列语义：3/5 条慢视频仅 1 条活动连接、其余识别后关闭响应；文字/文章在视频暂停时保存；关闭后活动响应中止、排队标识回 pending、暂存清理，重启全部保存一次且已发布副本再重启零请求；超时均 `timeout` 清理。
- `tests/archive-video.qa.browser.cjs`（4/4 通过）：按阶段日志调整单链接/混合/重试计数（正常 2 条阶段日志、重试 4 条等），不改变真实播放、拖动、无音轨、零回源、失败重试、备份与交付包断言。

### 独立新增双队列回归

1. **`第二轮复核：三条慢视频后接文章的三种时序与反向暂停文章时视频保存`**（1.76 s 通过）：
   - 同条混发 3 慢视频 + 文章：文章在 3 条视频均 `running`/首块暂停时 `saved`（正文快照与 PNG 配图可读），仅 1 条活动视频连接、暂存 1 个、其余 2 条识别响应关闭；等候期间各视频仅 1 次请求，放行后完整校验各 1 次、请求次数 `[1,2,2]`、4 个快照字节一致、暂存清空。
   - 视频响应头返回前另发文章：3 条视频识别请求占满默认识别并发 3 且响应头未返回时，新文章任务确定性先排队 `pending`、无文章请求/无快照；放行响应头后视频暂停首块，文章自动识别/保存；视频仍各自仅请求 1 次，放行后 `[1,2,2]` 与 3 次校验、4 快照字节一致。
   - 首块暂停后另发文章：文章在视频暂停时保存，验证同上。
   - 反向暂停文章正文时：视频独立队列仍完整下载/校验并发布快照，期间文章保持 `running`；放行文章后图文快照完成；视频/文章各仅 1 次 HTTP 与 1 次配图。
2. **`第二轮复核：多文章多视频双向并行且各类完整下载峰值 1、FIFO 单类放行；五条慢视频后跟文章；无后缀视频与 .mp4 网页`**（1.49 s 通过）：
   - 首篇文章与首个视频分别暂停：两类同时活动（2 条活动连接、1 个视频暂存）；其余文章/视频排队后各仅 1 次有限识别、不正式取回、无暂存/快照。只放行文章类：文章 1 完成、文章 2 按 FIFO 正式取回完成（请求 1→2），视频 1 暂存保留、视频 2 仍排队（请求保持 1），仅 2 篇文章快照。再放行视频类：视频 1 完成、视频 2 正式取回，校验峰值 1、各完整下载一次，4 个快照字节一致，暂存/连接归零。
   - 同条五条慢视频后跟文章：文章在 5 条视频暂停/排队时 `saved`；5 条视频等候期间各仅 1 次识别请求、仅 1 条活动连接与 1 个暂存；放行后各完整下载/校验一次，请求次数 `[1,2,2,2,2]`，6 个快照、暂存清空、连接归零，不反复探测。
   - 无后缀视频（`application/octet-stream`，`/stream`）空闲复用 1 次请求保存为视频并字节一致；`.mp4` 路径 HTML 识别为网页文章（保留正文/配图、无 `.mp4` 快照、仅 1 次请求）与书签（`/home.mp4` 仅 1 次请求、不取站点 logo）。
3. **`第二轮复核：等候改写不发布不取回、关闭重启重建双队列、识别超时只影响该链接、取回类型变化有限重分流与 type_changed`**（2.11 s 通过）：
   - 等候中的视频与网页分别被外部改写：正式取回前复核来源失败标 `stale/source_changed`，不发起正式取回（请求保持 1 次识别）、不发布旧内容/不取作废网页图片、不遗留暂存；旧版本不可见。
   - 2 文章 + 2 视频（活动文章/视频暂停、其余排队）关闭：活动响应中止、排队标识与活动任务全部回 `pending`（attempt 1、无 snapshot/error）、暂存清理、0 快照；重启后两类队列重建全部保存，4 项请求计数各 1~2 合计 6（2 空闲复用 + 2 排队识别/取回）、4 快照、暂存清空；再次重启零请求且结果可读。
   - 识别超时：响应头延迟链接在 `requestTimeoutMs=250` 下仅该链接 `failed/timeout`（原因“网站响应超时。”、可重试），同条文章与随后新链接均正常完成（各 1 次请求、1 次配图、1 快照）。
   - 正式取回类型变化（视频→网页）：视频队列排队目标正式取回返回 HTML，有限重分流 1 次复用该响应保存为文章、无旧 `.mp4` 快照、不调用视频校验、仅阻塞视频仍校验、后续链接继续。
   - 类型反复变化（video/html/video/html，超过 2 次）：`failed/type_changed`（原因“链接返回的内容类型反复变化，未保存服务器副本。”、可重试、无快照/无 mp4/暂存清空），期间阻塞文章与两个视频正常保存，失败后新网页书签与新视频均成功（名额未泄漏、暂存清空）。

### 真实 FFmpeg 用例执行结果（区分本机与 CI）

- **本机（`JOURNAL_FFMPEG` 指向 FFmpeg 9.0.2）**：真实 FFmpeg/真实媒体用例实际执行并通过。
  - QA `tests/archive-video.qa.test.mjs` **20/20 通过**（15.37 s），其中 3 项真实用例实际执行：「R78 本地 FFmpeg 校验…」「R78 真实 FFmpeg 归档…」「R76/R79 真实 local.mjs HTTP…」；其余 17 项为确定性注入/合成/双队列回归（含工具缺失 `video_tool_unavailable`）。
  - 全量浏览器 **59/59 通过**（65.02 s），QA 视频浏览器 4 项全部执行（3 项真实 FFmpeg/真实播放 + 1 项 SQLite 404；交付包用例使用 `0f2e950` 解包目录）。
- **CI / 无 FFmpeg 模拟（取消 `JOURNAL_FFMPEG` 且 PATH 无 ffmpeg）**：真实媒体用例按设计不注册且 0 跳过；QA API **17/17 通过**（10.47 s），QA 浏览器 **1/1 通过**（2.74 s）；工具缺失由确定性 `video_tool_unavailable` 用例覆盖，但无 FFmpeg 运行器不覆盖真实解码矩阵/真实播放媒体校验。实际 GitHub Actions 尚未完成/待核；预计 Linux 无 FFmpeg 任务 API 270 项、浏览器 56 项（含 3 个 Linux R32），不得以本机 273/59 代替 CI 记录。

### 复测执行结果与范围

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 退出 0（QA 工作树与 `0f2e950` 干净 detached 工作树均通过） |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/archive-video.qa.test.mjs`（本机 FFmpeg） | **20/20 通过**，15.37 s（含新增 3 项双队列回归、更新旧断言、D9/PR20/磁盘预算及真实 FFmpeg） |
| 独立 `tests/archive.qa.test.mjs` | **28/28 通过**，7.15 s（旧阶段计数按双队列语义更新） |
| 独立 `tests/archive.test.mjs`（开发用例） | **20/20 通过**，5.75 s（含调整后的调度用例与磁盘预算） |
| `npm test` 全量 API（本机 FFmpeg） | 273 项：**270 通过 / 0 失败 / 3 Linux R32 跳过**，156.55 s |
| `npm run test:browser` 全量浏览器（本机 FFmpeg） | **59/59 通过 / 0 失败 / 0 跳过**，65.02 s |
| 产品 `0f2e950` 干净 detached 工作树 `pack:release` | 通过：`files=1374`，`packageSha256=1a33f207daf7487ae09be053e7773ac0ba2c5b16eba33e4f9efd1d45559f1f98`，`manifestSha256=18608904bc6661c25281b329021f980c6734271da82f423a698c7575d65fa406`，`revision=0f2e95077298c905944035ffd39ce57d9adb2aaa` |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)`；解包 1374 文件含 `archive-video.mjs`/`RELEASE-MANIFEST.json`、无媒体与本机工具路径 |

日志：`C:/Users/Lenovo/AppData/Local/Temp/opencode/qa-002-video-r4-api-own-final.log`、`qa-002-video-r4-archive-qa-final.log`、`qa-002-video-r4-dev-archive.log`、`qa-002-video-r4-full-api-final2.log`、`qa-002-video-r4-full-browser2.log`、`qa-002-video-r4-api-noffmpeg-final.log`、`qa-002-video-r4-browser-noffmpeg-final.log`、`qa-002-video-r4-quick-final.log`、`qa-002-video-r4-lint-final.log`、`qa-002-video-r4-npmci.log`、`qa-002-video-r4-testsci.log`、`qa-002-video-r4-release/pack.log`、`qa-002-video-r4-release/verify-release.log`。

- 第二包其余复核保持通过：D9、R78 真实音画/无音轨保存与独立解码、断源重启全新 Edge 搜索进入实际拖动、零回源；真实 `local.mjs` HTTP 200/HEAD/206/416 与断开释放句柄；R76/R79 元数据与隔离/异常 404 不泄露、无后缀/通用类型/HTML `.mp4` 首包/伪装与跳转非公网/附言变体/旧清单与旧状态库迁移；R72/R75/R83 混发/重复提交/中断恢复/迟到 stale/旧 attempt/历史笔记/单条重试/旧副本；R78 失败与工具缺失不误报、磁盘预留与恢复重试、备份恢复与交付包解包断源播放及首包图文；001、草稿、搜索、非 Vault、第一包文章书签与质量/架构/隔离/发布用例全量通过。
- 未测/真机单列（不变）：真实手机跨设备播放、拖动、音频外放/耳机与弱网、H01 与第二包真机验收未操作，390×844 模拟视口不能代签；真实公网视频站点/HLS/DASH/多档选档/平台解析/转码、线上部署、真实 GitHub Actions 与分支保护未执行；3 个 Linux R32 与 POSIX `chmod`/ACL 未在本机运行；真实 Vault/正式库未访问。平台选档/yt-dlp 按工单留到 PR #20 合入后，不在本轮范围。
- 观察：O-V1 关闭；O-V2 保留（整体任务超时 `timeout` / 校验工具超时 `video_timeout`）；上轮 O-R3-1（重启后历史 pending 文章与 3 条 pending 慢视频同时恢复时文章等容量释放）在本版双队列下不再复现：重启后任务重新经识别并发进入独立网页/视频队列，文章与视频可并行；本轮重启双队列（2 文章+2 视频）与五条慢视频后跟文章用例均通过。
- 下一步：更新原草稿 PR #20 正文/验证摘要（保持 Draft，不新建 PR、不转 ready、不合并、不部署），回传产品/测试/回执 SHA 与限制；交送测方/Codex 复核并核对 GitHub Actions。

## 002-A 第三包「平台视频归档」独立验收 · 产品 47ac611（2026-12-24，PASS（本机；实站/真实 yt-dlp 阻塞；GitHub Actions 待核））

### 版本、范围与结论

- 工单：`docs/tasks/002-memory-recall.md`「第三包送测」与 R81；基线 `main@a7dd483`（PR #20 已合入，未改写；复核时主仓库 `main` 仍为 `a7dd483`，`#20` 未改）。产品基线父提交 `466a3c82b902a6ff4cb35bc4b05c6c7ed2b48679`。
- 产品：`47ac61100bbce4ab90fcf6cd775cec1c5894532c`（分支 `claude/002-archive`，产品工作树干净；相对父仅 11 文件 +2631/-14：`archive-platform.mjs`、`archive-platform-adapter.mjs`、`archive-network-proxy.mjs`、`archive.mjs`、`archive-fetch.mjs`、`archive-store.mjs`、`local.mjs`、`scripts/release-manifest.mjs`、`tests/archive.test.mjs`、`tests/quality.test.mjs`、`tests/release.test.mjs`；未改 `docs/architecture.md`、ARCH 规则、`.github`、`package.json`/锁文件、`client`、`api.mjs`、`deploy`、安全策略；未安装/更新工具，未部署）。
- QA：沿用干净 QA 目录 `D:/orcaWorkspace/Personal Cognitive System/qa-002-archive` 与分支 `qa/002-archive`，从原回执 `4e87c4b7c61fcc7c75e88a0746a2ca2e0cde7d74` 仅快进至产品 SHA，保留既有历史与回执；**测试 SHA** `168a8abff6e93bfbef29ed8a4d6eccb8b387cc45`；本回执（`tests/README.md` 与 `tests/evidence-002-archive-video.md`）单独提交。
- **结论：PASS（本机，受控样例与真实 FFmpeg 工具链；真实平台/真实 yt-dlp 端到端阻塞；GitHub Actions 待核），未发现阻断缺陷。** 受控假 yt-dlp 脚本/注入传输/本地代理不计为真实平台站通过；全程仅临时 Vault、合成媒体与受控测试服务，未访问真实平台、正式库、私有库、Cookie、密钥或全局配置，未安装/更新工具。

### 本机环境与工具版本

- Windows 11，Node `v24.24.0`，npm `12.2.3`，Edge `158.0.4370.61`（Playwright 1.65.1，`msedge`），`core.autocrlf=true`。
- PATH 无 `yt-dlp`、`ffmpeg`、`ffprobe`（真实平台下载 **阻塞**，工具版本不可得）。
- 真实 FFmpeg 用例主轴：本机既有 `F:\…\DouyinLiveRecorder_v4.0.7\ffmpeg\ffmpeg.exe`，`ffmpeg version N-118350-ge20ee9f9ae-20250124`（Git 快照构建，含 `libx264`/`aac`）。
- 另用本机既有 FFmpeg `6.1.1-essentials_build-www.gyan.dev`（`F:\OpenChatCutData\AppData\remotion-binaries-0.2.17\ffmpeg.exe`）对照，见观察 O-P1。

### 独立新增/更新用例

- 新增 `tests/platform.qa.test.mjs`（接入 `tests/package.json` 的 `test:api`）：本机 FFmpeg 下 **21 项通过**（9 个顶级 + 12 个子项）；无 FFmpeg 下 **19 项通过**（2 项真实 FFmpeg 用例按设计不注册，0 跳过）。
- 新增 `tests/archive-platform.qa.browser.cjs`（接入 `test:browser`）：本机 FFmpeg 下 **2/2 通过**；无 FFmpeg 下 **1/1 通过**（真实播放用例按设计不注册）。
- 更新 `tests/quality.qa.test.mjs`、`tests/quality.qa.browser.cjs` 的 `ROOT_FILES` 合成副本清单，加入 `archive-platform.mjs`、`archive-platform-adapter.mjs`、`archive-network-proxy.mjs`。
- 更新 `tests/archive-video.qa.test.mjs` 的 FFmpeg 版本断言，接受官方版本号或 Git 快照构建标识（`N-<build>-g<hash>`）；功能断言不变。

### 逐项验收证据

1. **R81 链接识别与选档纯函数（`R81 平台链接识别边界、元数据清洗与选档表`）**：YouTube `watch?v=`（忽略 `list` 等参数并保留单作品）、`youtu.be`、`shorts`/`live`、`m.youtube`/`music`、尾点与显式默认端口 `:443`、HTTP 升级规范 URL；抖音 `video/<id>`、`iesdouyin.com/share/video/<id>`、`v.douyin.com/<code>` 短码。拒绝频道、主页、纯列表、`note`、多 `v`、凭据、非默认端口、欺骗后缀域名、非法短码、超长与非字符串。元数据规范化去除签名 URL/原始工具字段/控制字符与额外秘密字段，标题规范化并截 300，重复 `format_id` 去重，单条格式对象回退；候选保留 `has_drm`、`isImage`、编解码归一化。六组 R81 表（逆序输入）分别选中 720/480/360/1440/1080/2160，且要求独立 AAC 音频流 `v+audio`；竖屏 720×1280 短边 720；等距取较高短边（480 vs 960 取 960；表内 360 vs 1080 取 1080）；单档 2160 原样不转码；muxed 单格式无 `+`；静音源选无音轨视频；非 AAC/Opus/MP3 音轨、非 H.264、VP9/AV1、WebM、仅封面/故事板、DRM、纯音频均不可选；尺寸缺失不当作 720p、混合时仍选已知尺寸、全缺为 `size_unknown`；字节上限跳过超限档改选可容纳档、全部超限 `too_large`、恰好等于允许；时长边界 `video_too_long`；非法 `format_id` 被拒绝。
2. **R79/R76 受限网络与短链（`R79/R76 受限代理真实监听…`）**：真实本地监听代理拒绝回环 IPv4/IPv6、RFC1918 私网、CGNAT、链路本地/云 metadata、IPv4 映射 IPv6、`.local`/`.internal`/`example.com` 保留域名、混合公网+私网任一记录、非 80/443 端口、凭据、畸形权威、DNS 失败与空记录；允许公网 IPv4/IPv6 与 80/443 并只连接钉住的解析地址；所有拒绝目标上游连接数 0；纯 HTTP 代理路径对私网/凭据/非 HTTP/非允许端口 403；成功 CONNECT 隧道真实转发字节；`close` 幂等。`resolveShortLinkUrl` 经 302→301→相对 `Location` 多跳逐跳校验并返回最终 URL；跳转到 `127.0.0.1`、私网 DNS、凭据 URL、循环均按 `blocked_address`/`credentials_url`/`too_many_redirects` 拒绝且不请求内部地址。
3. **R81 平台适配器（真实子进程 + 真实受限代理 + 受控 yt-dlp 脚本）**：在临时目录生成假 yt-dlp Node 脚本，经真实 `child_process.spawn`（`shell:false`）运行；脚本真实通过本地代理做 CONNECT 探测（私网域名 403、公网 200）。验证 metadata/download 固定参数 `--ignore-config --no-playlist --no-progress --no-cache-dir --no-mtime --proxy --socket-timeout --retries --fragment-retries`、canonical URL 末位、无 `PL123`、下载参数 `-f v720+a128`、`--merge-output-format mp4`、`--max-filesize`、自定义 `--ffmpeg-location`；工作目录与 `HOME`/`USERPROFILE`/`TEMP`/`TMP`/`APPDATA`/`LOCALAPPDATA`/`XDG_CONFIG_HOME` 均在任务暂存内；`HTTP(S)_PROXY`/`ALL_PROXY` 为代理 URL、`NO_PROXY` 为空；不继承进程 `JOURNAL_*`/`SECRET`/`TOKEN`/`COOKIE`/`API_KEY`；返回结果只含清洗元数据与 `selected`，无签名 URL/秘密；暂存只留 `platform.mp4`，工作目录清理。缺尺寸时尺寸缺失元数据补查一次成功（2 次元数据 + 1 次下载），两次仍缺失败 `platform_format_unavailable` 且不下载；playlist→`platform_unsupported_target`、直播→`platform_live_unsupported`、仅 VP9/仅 Opus 音轨/仅 DRM→`platform_format_unavailable`、超时长→`video_too_long`、元数据字节超限→`too_large`、`byteLimit<maxVideoBytes` 超限→`storage_full`（不下载）。真实 spawn 缺失工具→`platform_tool_unavailable`；非法 URL/平台不匹配/暂存路径非法/代理启动失败不启动工具；退出非零、缺产物、目录产物、实际写入超 `byteLimit`、ffmpeg 缺失文本、坏 JSON、stdout 超 4 MiB、取消（脚本 marker 确认启动后 abort）、deadline 超时均失败并清理暂存，取消/超时在 3.5 s 内终止子进程。
4. **R72/R75/R83 混发、双队列与 FIFO（受控校验）**：同条「YouTube（带 `list` 参数）+ 直链 MP4 + 文章」中平台占视频名额时文章先 `saved`（正文与配图可读），直链等待（无快照），平台适配器只调用 1 次且参数为规范 URL/保留原始链接；放行后平台与直链均 `saved`，视频校验峰值 1，3 个快照，平台 manifest 源 URL 不带 `list`，平台链接不产生网页抓取请求。反向慢直链占名额时平台适配器 0 调用，直链释放后平台才运行；随后 YouTube、抖音作品页、抖音短链（经注入解析）依次按 FIFO 完成，适配器调用顺序与规范 URL 精确一致、峰值 1，总 5 个快照（1 直链 + 4 平台），暂存清空。
5. **R78/R76/R80 真实 FFmpeg 平台成片与恢复（`R81/R78/R76/R80 真实 FFmpeg…`、`R78/R81 真实 FFmpeg 失败与重试…`）**：真实 1280×720 H.264/AAC 合成平台成片经真实 FFmpeg 校验保存：元数据 `1280×720`、时长 1000ms、`hasAudio:true`、`audioCodec:aac`、sha256/大小与原件一致；GET 200、HEAD 无响应体、首/尾/开放 Range 206 精确字节与 `Content-Range`、越界 416；跨账户 404 不泄露媒体字节、视频类型、Range 或视频长度；独立 FFmpeg 解码保存副本得到前段红帧→后段蓝帧与约 440Hz 有声音轨（RMS>0.02）；YouTube 归档零原站传输请求。抖音作品页静音源保存 `hasAudio:false`/`audioCodec:null` 且回放字节一致；抖音短链经真实 `resolveShortLinkUrl`（受控 302）解析为规范抖音作品 URL 后归档并可解码；manifest/短链均不含分享令牌/签名参数。关闭归档重启后适配器 0 调用、旧副本仍可读、`/api/search` 可定位原话、暂存空；隔离备份到新目录断源读取、搜索与清单一致。真实 FFmpeg 负例：源有声但成片缺音轨→`platform_audio_missing`，不发布、暂存清理、旧副本仍可读；单条重试返回有声成片后保存成功且旧快照不变；截断成片→`video_incomplete`、重试换有效成片成功；静音源（`expectAudio:false`）正常保存为无音轨。
6. **R78/R80/R76 预算、超时、重启与迟到（`R78/R80/R76 平台视频恢复…`）**：可用空间 `minFree-1` 在调用工具前 `storage_full`（适配器 0 调用）；`minFree+1024` 时适配器 `byteLimit=1024` 且传入 `limits.maxVideoBytes`/`maxVideoDurationMs`，成片 4096 B 接管前 `storage_full`、暂存清理，恢复空间后重试保存成功；`maxArchiveDiskBytes` 已无余量时提前 `storage_full` 不调用工具。任务 `videoJobTimeoutMs=120` 时中止信号、`platform_timeout`、暂存清理，单条重试成功。关闭取消在途平台下载（signal aborted、暂存清理），重启恢复只下载并发布一次，发布后重启零下载且旧副本可读；下载中外部改写来源后迟到结果记 `stale/source_changed`，不发布、暂存清理、既有副本保留。FFmpeg 指向不存在路径时平台成片校验失败 `video_tool_unavailable`，不发布、暂存清理（覆盖无 FFmpeg 环境差异）。
7. **R76/R79 原因码、暂存校验与兼容（`R76/R79 平台失败原因码…`）**：逐项验证 `platform_tool_unavailable`、`platform_isolation_unavailable`、`platform_format_unavailable`、`platform_audio_missing`、`platform_invalid_metadata`、`platform_invalid_output`、`platform_unsupported_target`、`platform_failed`、`platform_live_unsupported`、`platform_timeout`、`timeout`→`platform_timeout`、`storage_full`、`too_large`、`video_too_long`、`blocked_address`、`blocked_hostname`、`credentials_url` 及未知原因→`platform_failed` 的 `errorCode`、中文文案、`canRetry:true`、无快照、无残留暂存；适配器抛异常/返回 null/空对象→`platform_failed`。绝对越界文件、相对 `../` 穿越、空文件、目录、NUL 路径→`platform_invalid_output` 且外部/穿越文件字节不变；嵌套合法产物 `sub/dir/result.mp4` 与额外 junk/work-stray 被接管保存并清理暂存。未注入适配器时 YouTube 作品/抖音作品页/短链明确 `platform_tool_unavailable`，但 `youtube.com/@channel`、`playlist?list=`、`douyin.com/note/…` 仍按网页分类（书签/文章）、直链视频照常保存，平台链接无网页抓取；历史消息（移除 outbox 标记，仅存 Vault 原话）打开归档后 0 下载。
8. **真实 local.mjs + Edge 浏览器（`archive-platform.qa.browser.cjs`）**：缺 yt-dlp 时通过真实 UI 发送 YouTube 链接，回执 201，行显示失败「平台下载工具不可用，未保存服务器副本。」、有重试按钮、无播放副本入口，原话与原始链接保留，请求全同源、无横向滚动、暂存空。真实 FFmpeg 发布 YouTube（320×240 00:03 含原声）、抖音静音作品（320×240 00:03 无音轨）、抖音短链作品（160×120 00:01 含原声）后关闭归档，用真实 `local.mjs`（`JOURNAL_YTDLP` 指向不存在路径、`JOURNAL_FFMPEG` 指向真实 FFmpeg）断源重启：全新 Edge 会话从搜索定位每条原消息并进入播放，`<video controls playsinline>` 同源 `src=/api/archives/<id>/video`，实际拖动 0.3s 红帧→2.2s 蓝帧、静音作品同画面变化、短链作品可播放；HTTP 副本独立 FFmpeg 解码确认红/蓝帧与约 440Hz 音轨；全程请求只连拾记、零外部/原站请求；停服重启后全新会话再播放且 Range 206/全量字节与清单一致、暂存空；隔离备份目录用 `local.mjs` 打开仍可搜索并播放成功。
9. **R80/R56 范围（`R80/R56 第三包范围…`）**：`RUNTIME_ROOT_FILES` 含三个新模块与既有归档模块；`package.json` 生产/开发依赖列表未变、无 `yt-dlp` 依赖、锁文件仍锁定既有生产依赖；三个新模块仅导入 `node:*` 与存在的本地 `./` 模块；真实 `local.mjs` 注入默认适配器，`JOURNAL_YTDLP`/`JOURNAL_FFMPEG` 缺失时通过 HTTP 提交平台链接回执 201，后台失败 `platform_tool_unavailable`，原话与链接保留、暂存空。

### 真实 FFmpeg / 无 FFmpeg 与执行结果

| 检查 | 结果 |
| --- | --- |
| `npm ci` / `npm --prefix tests ci` | 退出 0 |
| `npm run verify:quick` / `npm run lint` | 退出 0（R42–R44、R45–R52/R63 通过） |
| 独立 `tests/platform.qa.test.mjs`（FFmpeg `N-118350-…`） | **21/21 通过**（约 9 s，含 2 项真实 FFmpeg 平台用例） |
| 独立 `tests/platform.qa.test.mjs`（无 FFmpeg） | **19/19 通过**，6.49 s，0 跳过（2 项真实 FFmpeg 用例未注册） |
| 独立 `tests/archive-platform.qa.browser.cjs`（FFmpeg） | **2/2 通过**，约 9.2 s |
| 独立 `tests/archive-platform.qa.browser.cjs`（无 FFmpeg） | **1/1 通过**，3.41 s（真实播放用例未注册） |
| 独立 `tests/archive-video.qa.test.mjs`（FFmpeg `N-118350-…`） | **20/20 通过**，15.05 s（3 项真实 FFmpeg/真实媒体执行通过） |
| 无 FFmpeg 定向 QA 套件（`archive.qa` + `archive-video.qa` + `quality.qa`） | **65/65 通过**（28 + 17 + 20），0 跳过 |
| 开发 `tests/archive.test.mjs` | 35/35 通过（FFmpeg 与无 FFmpeg 隔离运行均通过；见 O-P2） |
| 全量 `npm test`（测试 SHA `168a8ab` 干净工作树，FFmpeg `N-118350-…`） | 309 项：**306 通过 / 0 失败 / 3 Linux R32 跳过**，188.86 s |
| 全量 `npm run test:browser`（测试 SHA `168a8ab` 干净工作树，FFmpeg `N-118350-…`） | **61/61 通过 / 0 失败 / 0 跳过**，79.64 s |
| 全量 `npm test`（无 FFmpeg 模拟 CI，首轮） | 304 项：299 通过 / 2 失败（同一开发自检父+子项时序波动，见 O-P2）/ 3 Linux R32 跳过，203.09 s；QA 平台 19/19 与定向 QA 65/65 通过 |
| 测试 SHA `168a8ab` 干净工作树 `pack:release` | 通过：`files=1377`，`packageSha256=483411f1743673abe6cc65f65f572e82fea0f05058409914e0634fdd6920a719`，`manifestSha256=5ff273aee8ab81991276dc2375fe7412ebf7f545650645d65884f0272cba0ec7`，`revision=168a8abff6e93bfbef29ed8a4d6eccb8b387cc45`；包内含 `archive-platform.mjs`/`archive-platform-adapter.mjs`/`archive-network-proxy.mjs`/`archive-video.mjs`，无媒体文件 |
| 同一发布包 `verify:release` | 通过：`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok (failure recovery)` |

日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`）：`qa-002-platform-own6.log`、`qa-002-platform-noffmpeg2.log`、`qa-002-platform-browser1.log`、`qa-002-platform-browser-noffmpeg.log`、`qa-002-platform-avideo-ff2b.log`、`qa-002-platform-full-api-clean.log`、`qa-002-platform-full-browser2.log`、`qa-002-platform-full-api-noffmpeg.log`、`qa-002-platform-quick.log`、`qa-002-platform-lint.log`、`qa-002-platform-pack.log`、`qa-002-platform-verify-release.log`。

### 阻塞、未测与非阻断观察

- **阻塞（真实平台）**：真实 YouTube 作品页、抖音作品页与抖音短链的实站下载未运行（PATH 无 `yt-dlp`、无授权实站样例；按约束不安装/不自动更新工具、不读取 Cookie/配置/私有库）。无法记录真实 yt-dlp 版本、实站候选尺寸或实站成片播放结果；受控假 yt-dlp 子进程 + 真实本地代理 + 真实 FFmpeg 结果仅证明适配器/选档/归档契约，不冒充实站通过。按送测单列，不阻断其余受控验收。
- **未测/环境**：真实 GitHub Actions 结果待核（本机未推送/未运行远端 CI）；真实手机跨设备播放、拖动、音频外放与 H01 未操作，390×844 模拟视口不能代签；3 个 Linux R32 与 POSIX `chmod`/ACL 按平台跳过；真实 Vault/正式库未访问；未部署。
- **O-P1（非阻断，FFmpeg 版本兼容观察）**：另用本机 FFmpeg `6.1.1-essentials_build-www.gyan.dev` 运行时，旧的封面单帧样例解码 `out_time_us=0`，`validateVideoFile` 在检查帧数前按 `outTimeUs<=0` 判为 `video_incomplete`（预期 `video_cover_only`），`archive-video.qa.test.mjs` 两处精确原因码断言因此不匹配；仍为失败、不发布、清理暂存并允许重试，未误报成功。主轴 FFmpeg `N-118350-ge20ee9f9ae-20250124` 上 `out_time_us=100000`，两项断言及全部 20/20 通过。建议后续兼容旧版 FFmpeg 时把封面判定提前或放宽 `out_time_us`，不阻断本包。
- **O-P2（非阻断，开发自检时序波动）**：无 FFmpeg 的全量并行 API 首轮运行中，开发自检 `tests/archive.test.mjs:2866` 取消用例失败一次（`cancelTool.invocations.length` 实际 0，预期 1：取消在 20 ms 后触发，而真实代理建立/伪子进程启动在并行负载下尚未完成），父/子合计 2 个失败计数；该文件单独运行 **35/35 通过**，FFmpeg 全量运行也 35/35 通过。QA 独立取消/超时用例用脚本启动 marker 同步后再取消，稳定通过。建议开发将自检改为等待启动信号而非固定 20 ms。
- **非阻断说明**：QA 旧 `archive-video.qa.test.mjs` 的 FFmpeg 版本文本正则原先仅接受数字开头版本号，本机主轴为 Git 快照构建 `N-118350-…`，本轮将测试放宽为同时接受 `N-<build>-g<hash>`（产品代码未改，功能断言不变）。

## 002-A 第三包补修复测、JS 运行时与家服真实工具链离线验收 · 产品 adae8b7（2026-12-26，PASS（本机受控 + 家服离线；实站未测；GitHub Actions 待核））

### 版本、范围与结论

- 最终产品：`adae8b7c2485b657d0627f87036b94ae5dfd5ce8`（分支 `claude/002-archive`，父 `18d0c50`，其父链 `b3c5890`→`b4f5e8c`→`47ac611`；产品工作树干净）。相对 `47ac611` 仅 4 文件 +384/-20：`archive-platform.mjs`（混合合格未知尺寸 `needsSizeRecheck`、`mergePlatformCandidates`、无可用已知候选时显式超限优先）、`archive-platform-adapter.mjs`（最多补查一次并按 format id 合并、收窄补查失败回退、`--js-runtimes` 参数白名单）、`local.mjs`（注入 `JOURNAL_JS_RUNTIME`）、`tests/archive.test.mjs`；未改 ARCH/CI/权限/依赖锁定/客户端/API/部署；`main@a7dd483`（PR #20）未改写。
- QA：沿用 `qa/002-archive`，已将 `b3c5890` 与 `adae8b7` 合并纳入（merge `c3a52f8`、`e689b75`，保留全部既有 QA 历史与回执，不改写历史）；**测试 SHA** `626b0efcd1bb6ade374743494df727296f7860aa`；本回执单独提交后更新同一草稿 PR #21（不新开 PR、不转 ready、不合并）。
- **结论：PASS（本机受控回归 + 家服真实工具链离线验收；实站未测；GitHub Actions 待核），未发现阻断缺陷。** 按最新指令停止所有实站尝试，未修改网络/现网/生产库，未使用私有凭据/Cookie/用户配置，未部署。

### 最新差异独立回归（本机，测试 SHA 626b0ef，FFmpeg N-118350-ge20ee9f9ae-20250124）

- **R81 补查范围与合并（`R81 补查范围独立边界…`）**：混合已知 360 + 合格未知 720 返回 `needsSizeRecheck:true` 且仍选已知 360；全已知为 `false`；缺任一维或 0 尺寸按未知触发；仅未知返回 `size_unknown`；VP9/AV1/WebM/DRM/封面/故事板/MP3 音轨/非 AAC 音轨/超字节/未知音频等不适用格式不触发补查；无可用已知候选时显式 `too_large` 优先于 `size_unknown`；`mergePlatformCandidates` 不改输入、按 id 合并、右侧已知尺寸/大小优先、右侧 null/未知不覆盖左侧已知值、部分补查保留左侧候选、追加新 id、丢弃非法 id、标题/时长/live/playlist 合并与空输入回退，合并后选 720 且部分仍未知时选已知 360 并保留补查标记。
- **R81 补查适配器（`R81 补查独立回归（真实子进程+真实代理）…`）**：真实 Node 子进程受控 yt-dlp + 真实本地受限代理：混合 360+未知 720 一次补查合并到 720（部分元数据只含 720/音频仍保留 360）→ `-f v720+a128` 且暂存只留 `platform.mp4`；两次仍未知选 360（仅补查一次）；全已知不补查；不适用未知格式不补查；可恢复失败 `platform_failed`、`platform_timeout`（元数据挂起，子进程终止）、`dns_failed` 只在旧已知有效时回退 360；无已知候选补查失败如实 `platform_failed` 不下载；补查得到播放列表/直播/超时长/超字节/盘限（`storage_full`）/DRM 或非 AAC 不可用均停止下载、如实失败并清理暂存；真实代理在补查元数据时拒绝私网 CONNECT（日志 403）→ `blocked_address` 不回退；补查阶段取消 → `aborted`、不下载、清暂存。
- **R81/R72/R78 补查归档全链路（`R81/R72/R78 补查回归经归档全链路…`）**：真实适配器经归档发布：混合 360+未知 720 补查为 720 后真实归档保存（1280×720、hasAudio、视频字节与清单一致、参数无 `list`、暂存空）；补查为直播 → `platform_live_unsupported` 不下载不发布旧副本保留；补查经真实受限代理访问私网被阻断 → `blocked_address` 不回退旧格式不发布，旧副本保持可读。
- **JS 运行时参数（`R81 JS 运行时参数独立回归…`）**：默认无 `--js-runtimes`；`JOURNAL_JS_RUNTIME` 环境默认生效、显式参数覆盖环境、空显式覆盖环境；裸名称 `node`/`deno`/`bun`/`quickjs` 原样；显式 `node:|deno:|bun:|quickjs:<绝对路径>` 原样保留；裸绝对路径（Unix `/...` 与 Windows `C:\...`/`C:/...`）规范为 `node:<路径>`；首尾空白裁剪；`--config-locations=...`、`-e`、`./node`、`../...`、`node:./...`、`node:../...`、相对盘符、未知名称、空路径、含空格/换行的值、注入样式全部忽略且原始值不泄漏到参数；metadata 与 download 两次调用均验证；`local.mjs` 源码确认传递 `JOURNAL_JS_RUNTIME`。

### 家服隔离离线验收（真实 yt-dlp / FFmpeg / ffprobe / Node 工具链）

- **环境**：`home-server`（Debian 13，`Linux 6.12.117+deb13-amd64` x86_64，用户 `lxy`）。真实工具：`~/.local/share/shiji/tools/yt-dlp/2026.12.12/yt-dlp`（`2026.12.12`，`--help` 确认支持 `--js-runtimes RUNTIME[:PATH]`）；`~/.local/share/shiji/tools/ffmpeg/autobuild-2026-12-25-19-54/bin/{ffmpeg,ffprobe}`（`N-130785-g19653953bc-20261225`）；`~/.local/share/shiji/runtime/bin/node`（`v24.23.0`）。
- **隔离目录与清理**：仅在 `~/.local/share/shiji/tools/validation/` 下新建私有临时目录 `qa-platform-20261226-56f11ab1`（`0700`）；所有样片、HTTP 源、下载、解包应用、隔离 Vault、日志均在其中。验收后已停止全部本地服务/源，`rm -rf` 该目录并确认不存在；`validation/` 仅保留原有 `code`、`tmp`；`current` 仍指向 `e925c7a7c77335fe`，未改现网/服务/生产库/网络/全局配置。
- **应用构建包**：从干净测试 SHA `626b0ef` 本机 `pack:release`（`files=1377`，`packageSha256=f354c29f633143f8a34c6772d8823268d650d8b5b3d4ba967f7f9c19851b8b39`，`manifestSha256=3fbbcc2a1f87a5d006773a789114cb1d4ee4752bf4b1fd56c8515380e409840a`，`revision=626b0efcd1bb6ade374743494df727296f7860aa`）并 `verify:release` 通过（`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok`）；解包到私有临时目录，用家服 `runtime/bin/node` 运行。
- **合成长视频**：用家服 FFmpeg 在私有目录生成 `1280×720`、H.264、1 fps、1740 帧 + AAC 44.1kHz 单声道，时长 `1740.000 s`（29 分钟）、大小 `33,376,603` 字节（约 31.8 MiB）、码率约 153 kbps，SHA-256 `cee8cab77ca49cd8535e2fa3536edb2631af36d2411219bb3e44f7d3e6c73c01`；符合产品 256 MiB / 2 h 上限，生成耗时约 52 s。
- **真实 yt-dlp 独立取得**：仅启动绑定 `127.0.0.1` 的临时回环 HTTP 源（服务该已知文件）；真实 `yt-dlp 2026.12.12` 以 `--ignore-config --no-playlist --no-progress --no-cache-dir --no-mtime --js-runtimes node:<家服 node 绝对路径>` 运行，`HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`TMPDIR` 均指向私有空目录（未读取用户配置/Cookie，未改代理策略）。`--dump-single-json --skip-download` 退出 0（generic 直链，`format_id=mp4`、`vcodec` 与尺寸/大小为空）；下载退出 0（约 3 s），产物 `33,376,603` 字节且 SHA-256 与源逐字节一致。下载完成后停止回环源（确认进程不存在）。
- **产品校验与发布（受控暂存 + 真实 FFmpeg）**：以解包交付包的 `openVault`/`openArchive` 在隔离 Vault 建消息（YouTube 规范作品链接，附言与 `list` 参数保留在原文但清单不泄漏），受控暂存适配器仅将真实 yt-dlp 取得的文件复制到任务暂存；产品默认真实 `validateVideoFile`（家服 FFmpeg）校验并发布：`kind=video`、`size=33,376,603`、`durationMs=1,740,000`、`width=1280`、`height=720`、`hasAudio=true`、`videoCodec=h264`、`audioCodec=aac`、SHA-256 与源一致；从派发到保存约 8.7 s（校验约 6.3 s，远低于 10 分钟任务超时），暂存空、快照 1 个。**明确区分**：此步骤为「受控暂存适配器 + 真实 yt-dlp 成片 + 真实 FFmpeg 产品校验/归档」；真实 `yt-dlp` 未经过产品强制受限代理访问回环源（产品策略按设计阻止回环/私网且未改动），真实平台站点未尝试。
- **真实 `local.mjs` 应用重启与断源播放**：用家服 `runtime/bin/node` 启动解包交付包的 `local.mjs`（`PORT=0`，`JOURNAL_VAULT` 指向隔离 Vault，`JOURNAL_FFMPEG`/`JOURNAL_YTDLP` 为家服真实工具，`JOURNAL_JS_RUNTIME` 为家服 node，`HOME`/XDG/TMP 隔离），回环源已停止：
  1. 应用运行 1（原隔离 Vault）：12/12 检查通过——首页 200；搜索附言定位原消息且原文/链接保留；活动为已保存视频且元数据 1280×720/h264/aac/29min；快照元数据 SHA-256/大小一致；全量 GET 200、`video/mp4`、`accept-ranges=bytes`、字节与源逐字节一致；HEAD 无响应体；头段 Range 206 一致；**尾部 4 MiB Range 206 与源尾部逐字节一致**；越界 Range 416。对应用返回的完整副本用家服真实 FFmpeg 解码：10 s 与 1735 s（靠近尾部）各解码出 `2,764,800` 字节 RGB 帧（1280×720×3），两帧 SHA-256 不同（画面随时间变化）；1735 s 起 3 秒音轨解码出 `96,000` 字节 PCM（非空）；ffprobe 确认 h264 1280×720、aac、时长 1740 s。
  2. 停止后重启应用运行 2（同一隔离 Vault）：12/12 检查再次通过，全量字节/尾部 Range/元数据一致，证明重启后断源播放仍可用。
  3. 复制隔离 Vault 为备份后启动应用运行 3（仅备份目录）：12/12 检查通过，证明隔离恢复副本可播放。
  - 三次运行服务日志仅 `Journal ready at http://127.0.0.1:<port>`，stderr 为空，无任务错误；退出后进程均不存在；原 Vault `staging` 条目 0、快照 1 个。
- **家服结果小结**：真实 yt-dlp 2026.12.12 在本机离线回环源独立取得已知长视频成功且字节一致；真实 FFmpeg/ffprobe 产品校验接受 29 分钟 720p/1fps H.264+AAC 成片（音轨/时长/尺寸/摘要正确）；解包应用 `local.mjs` 断源、重启、备份恢复下均能搜索定位、完整/头尾 Range 播放并解码靠近尾部画面与音频。**缺口**：真实平台站点与真实平台多格式元数据/选档未测（最新指令停止实站；回环 generic 元数据无 vcodec/尺寸/大小，不构成平台选档证据）；真实 yt-dlp 经产品受限代理下载未测（策略阻止回环且未改）；未在真机浏览器/手机播放（家服无浏览器；以 HTTP Range + 真实 FFmpeg 解码分段验收）；30 分钟长下载未触发 10 分钟超时限制（校验 6.3 s）；受控模拟平台覆盖见前两轮与本次补查回归。

### 本机执行结果（测试 SHA 626b0ef 干净工作树）

| 检查 | 结果 |
| --- | --- |
| `npm run verify:quick` / `npm run lint` | 退出 0 |
| 独立 `tests/platform.qa.test.mjs`（FFmpeg N-118350-…） | **28/28 通过**（含补查 6 项与 JS 运行时回归） |
| 独立 `tests/platform.qa.test.mjs`（无 FFmpeg） | **26/26 通过**，20.47 s，0 跳过 |
| 无 FFmpeg 定向（`archive.qa` + `archive-video.qa` + `quality.qa` + 开发 `archive.test`） | **103/103 通过**（28+17+20+38），61.42 s |
| 全量 `npm test`（FFmpeg N-118350-…） | 319 项：**316 通过 / 0 失败 / 3 Linux R32 跳过**，204.22 s |
| 全量 `npm run test:browser`（FFmpeg N-118350-…） | **61/61 通过 / 0 失败 / 0 跳过**，84.20 s（首轮 60/61 为既有 `archive.qa.browser.cjs:635` 8 s waitFor 瞬态；单文件 8/8 通过后完整复跑通过，记 O-P3） |
| 测试 SHA `626b0ef` 干净 `pack:release` | 1377 文件，packageSha256 `f354c29f633143f8a34c6772d8823268d650d8b5b3d4ba967f7f9c19851b8b39`，manifestSha256 `3fbbcc2a1f87a5d006773a789114cb1d4ee4752bf4b1fd56c8515380e409840a`，revision `626b0ef`；`verify:release` 通过 |
| 家服隔离离线验收 | 上述全部通过；私有临时目录已清理，现网/生产库未改 |

日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`）：`qa-002-platform-jsruntime1.log`、`qa-002-platform-recheck2.log`、`qa-002-platform-recheck-noffmpeg.log`、`qa-002-platform-recheck-dev.log`、`qa-002-platform-final-full-api.log`、`qa-002-platform-final-full-browser.log`、`qa-002-platform-final-full-browser2.log`、`qa-002-platform-final-archive-browser.log`、`qa-002-platform-final-noffmpeg.log`、`qa-002-platform-final-noffmpeg-targeted.log`、`qa-002-platform-final-quick.log`、`qa-002-platform-final-lint.log`、`qa-002-platform-final-pack.log`、`qa-002-platform-final-verify-release.log`、`qa-home-offline-run1.log`、`qa-002-home-evidence/`（seed-result、verify-1/2/3、ytdlp-metadata、ytdlp-download、脚本副本）。

### 观察与非阻断项

- **O-P1（保留）**：FFmpeg 6.1.1 对单帧封面样例报 `out_time_us=0` 导致 `video_incomplete` 而非 `video_cover_only`（仍失败、不发布）；主轴 FFmpeg 上精确原因码通过。
- **O-P2（保留）**：开发自检取消用例固定 20 ms 时序波动；QA 取消/超时用例使用启动 marker 同步。
- **O-P3（本轮瞬态）**：本机并行全量运行出现两次既有非平台用例瞬态：`isolation.test.mjs:320` 一次 `fetch failed`（单文件 13/13 通过；后续全量 316 通过）；`archive.qa.browser.cjs:635` 一次 8 s `waitFor` 超时（单文件 8/8 与完整浏览器 61/61 通过）。均与本次平台补查/JS 运行时改动无直接关系，记非阻断环境时序观察。
- **实站未测**：按最新指令停止所有实站尝试；授权实站目标不写入仓库，未访问真实站点/平台、未运行真实平台提取；真实 yt-dlp 工具链只在回环临时源离线验证（见上），不计实站通过。

## 002-A 第三包 be86186 独立验收（可选 mihomo 出口 + YouTube 登录文件）· 2026-12-26，FAIL（本机 D-P1；家服匿名实站路径停在登录验证，实站选档/下载阻塞）

### 版本、范围与结论

- 产品：`be8618684df9a6c84d8aff5ae88b756a3619b164`（分支 `claude/002-archive`，父 `adae8b7c2485b657d0627f87036b94ae5dfd5ce8`，链含 `18d0c50`/`b3c5890`/`b4f5e8c`/`47ac611`；工作区干净）。相对 `adae8b7` 改 8 文件 +1151/-28：`archive-network-proxy.mjs`（可选 mihomo 固定 DNS/上游 CONNECT 模式）、`archive-platform-adapter.mjs`（mihomo 开关、YouTube 登录文件临时副本/失败分类/不泄露）、`archive-platform.mjs`（`validateYouTubeCookieText`/`isYoutubeCookieDomain`）、`archive.mjs`（`youtube_login_required`/`youtube_cookies_invalid` 原因码）、`local.mjs`（`JOURNAL_VIDEO_MIHOMO`/`JOURNAL_YOUTUBE_COOKIES`）、`docs/deployment.md`、`docs/tasks/002-memory-recall.md`、`tests/archive.test.mjs`；无新运行时文件/依赖/ARCH/CI/发布清单变更；未写入样例地址。
- QA：沿用 `qa/002-archive`，合并 `be86186`（merge `4c185cf`，保留既有 QA 历史与回执）；**测试 SHA** `96fe76de29a31718b3ba23a6700a43a7ab9819b7`（含新增 mihomo 与 YouTube 登录文件独立回归、控制字符反例）；本回执单独提交。
- **结论：FAIL（本机，新阻断缺陷 D-P1）；家服匿名真实应用路径按预期停在 YouTube 登录验证，实站元数据/选档/容量/下载阻塞未测。** 其余 mihomo 开关/代理、YouTube 登录文件其余校验/隔离/失败分类、既有全量回归与发布包通过。按约束未改网络/现网/生产库/工具目录、未读取任何真实 Cookie/登录文件、未访问 9090、未绕过验证或反爬、未部署。

### 阻断缺陷 D-P1：YouTube 登录文件校验接受 cookie 记录中的控制字符

- **要求**：本轮送测与工单增补要求源文件严格 7 字段 Netscape 格式并拒绝格式错误、控制字符（除字段分隔制表符/行分隔外）。当前 `validateYouTubeCookieText` 仅拒绝 NUL（`textValue.includes("\u0000")`），其余 C0/DEL 控制字符在 cookie 值/名称/路径中被接受。
- **复现 1（纯函数）**：运行 `validateYouTubeCookieText(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0001ue\n")`。预期 `{ok:false, reason:"format"}`；实际 `{ok:true, count:1}`。同族均错误通过：值含 `\u001f`、`\u007f`；名称含 `\u0001`（`SI\u0001D`）；路径含 `\u0001`（`/\u0001`）。
- **复现 2（适配器）**：将上述任一样例写入临时 0600 合成文件 `cookies.txt`，以 `createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn, youtubeCookies: 该路径 }).download(adapterJob(staging))` 执行。预期 `{ status: "failed", reason: "youtube_cookies_invalid", retryable: false }` 且工具不启动；实际返回 `{ status: "staged", file: ".../staging/platform.mp4", metadata: {...} }`，工具被启动 2 次并把该文件复制到 `work/cookies/cookies.txt` 通过 `--cookies` 传递。
- **定位**：`archive-platform.mjs` `validateYouTubeCookieText` 只检查 NUL；`COOKIE_NAME`/path/value 未拒绝其他控制字符；`prepareYoutubeCookies` 依赖该纯校验即放行。独立用例：`tests/platform.qa.test.mjs` 的「cookie 控制字符纯校验：值/名称/路径中的 C0 或 DEL 控制字符必须拒绝」与「cookie 控制字符文件经适配器必须安全失败，不得启动工具」（本机 2 子项失败并带出父用例失败）。
- **建议**：对 cookie 行（非分隔符）拒绝 `[\u0000-\u001f\u007f-\u009f]` 等控制字符（保留 TAB 字段分隔、CR/LF/CRLF 行分隔；注释行可按需限制），并补回归覆盖值/名称/路径及适配器安全失败。修复后需以新产品 SHA 复测。

### 其余独立验证通过项（本机）

- **mihomo 出口**（`R81 mihomo 出口独立回归…`，5 项通过）：`MIHOMO_DNS_SERVERS=["127.0.0.1:1053"]`、`MIHOMO_UPSTREAM={host:"127.0.0.1",port:7890}`，代理/适配器源码无 `9090`；`JOURNAL_VIDEO_MIHOMO` 仅精确 `"1"` 开启，`"true"/"01"/" 1"/"yes"/"0"/"2"/""` 均关闭，显式参数可覆盖；真实子进程 + 真实本地受限代理（mihomo 模式）探针对 `www.youtube.com:443` 得到 200 且上游仅收到 `93.184.216.34:443`，系统 lookup/直连 connect 调用 0；HTTPS 隧道保留客户端 TLS SNI 载荷并回显，HTTP GET 经上游 CONNECT 到 `93.184.216.34:80`，原始请求行为 `GET /page?q=1 HTTP/1.1` 且保留 `Host: www.youtube.com`；公网 IPv6 上游目标为 `[2606:4700:4700::1111]:443`，IP 字面量不触发 DNS；混合公网+私网、私网、私网 IP、未知域、空结果、NXDOMAIN 均 403 且不打开上游，DNS 故障 502 `mihomo_unavailable`；上游 403/挂起超时/超长响应头（>16 KiB）均 502 不降级并关闭上游连接，客户端取消与代理关闭清理上游连接，直连 lookup/connect 始终 0；未注入解析器时真实本地 UDP DNS 收到 A 与 AAAA 查询，解析结果逐地址校验，DNS 关闭后 502 `mihomo_unavailable`；适配器将 `mihomo_unavailable` 映射 `platform_isolation_unavailable`（可重试），私网补查仍 `blocked_address`。
- **YouTube 登录文件其余项**（`R81 YouTube 登录文件独立回归…` 其余 5 子项通过）：域允许 `youtube.com`/`*.youtube.com`/`#HttpOnly_` 变体并拒绝 `.com`/`.google.com`/`youtu.be`/伪造后缀/锚点/IP/空白/`*.youtube.com`/`#HttpOnly_evil.com` 等；严格 7 字段 Netscape、BOM/CRLF/注释/空值、6/8 字段、空格分隔、错误标志/路径/过期/空名/超长名/超长值/NUL/混合域/超 64 KiB 拒绝；合成有效文件（仅合成 `QA_SID`/`__Secure-QA`）只读复制到 `work/cookies/cookies.txt`，metadata 与 download 均 `--cookies <临时副本>`，副本 SHA-256/大小与原文件一致，临时目录与副本在成功/失败后清理，源文件字节与权限不变，结果/日志无源路径、cookie 值或 stderr 泄漏；仅 YouTube 传递，抖音任务不读取不传 `--cookies`（缺失路径也不影响）；相对/缺失/目录/无效 UTF-8/格式/域/超限/符号链接（以及 Linux 本地 0644 权限）安全失败 `youtube_cookies_invalid`（不可重试）、不启动工具、暂存空；匿名与过期断言登录均 `youtube_login_required`（可重试）且不泄漏 stderr/路径/内容，下载阶段及元数据坏 JSON + 登录 stderr 同样识别，工具拒绝 cookie 文件与坏 JSON + cookie 错误均 `youtube_cookies_invalid`，抖音同 stderr 仍 `platform_failed` 不误判；活动接口返回两个新原因码与中文文案、可重试、无快照无暂存；真实适配器经归档全链路用合成登录文件保存视频成功且无泄漏。
- **家服 Linux POSIX 登录文件权限/符号链接合成检查**（私有目录内，未读真实文件）：0600 合成文件被接受，工具调用期间临时副本 `work/cookies/cookies.txt` 为 0600（384）、目录 `cookies` 为 0700（448）、内容与 SHA-256 一致，结束后副本/目录删除、源文件不变、结果无泄漏；0644 文件与指向有效文件的符号链接均 `youtube_cookies_invalid` 且工具 0 调用、暂存空。未验证非当前属主文件（无 root/无需切换用户）。

### 家服匿名真实应用路径（可选出入口 + 真实工具链，隔离 Vault）

- 环境：`home-server` Debian 13 x86_64；真实 `yt-dlp 2026.12.12`、`ffmpeg/ffprobe N-130785-g19653953bc-20261225`、`runtime/bin/node v24.23.0`；私有临时目录 `~/.local/share/shiji/tools/validation/qa-platform-be86186-56f11ab1`（0700），解包测试 SHA `96fe76d` 交付包（`files=1377`，packageSha256 `ff08d2391a444a4f3732bff7a78ee6f5c690095aa23ef27b47739aa6a1beb574`，manifestSha256 `601f5868205606d4ccccaba7fbc6b510372991e2b5f8369e5bfaa2d470334283`，revision `96fe76d`；`verify:release` 通过）。
- 启动解包 `local.mjs`（`PORT=0`、隔离 `JOURNAL_VAULT`、真实工具路径、`JOURNAL_JS_RUNTIME`、`JOURNAL_VIDEO_MIHOMO=1`，未设置/未读取 `JOURNAL_YOUTUBE_COOKIES`，未访问 9090），通过 HTTP 向隔离 Vault 提交上次授权公开作品链接（地址按约定不写入仓库/回执）。消息回执 201，后台约 4.1 s 后失败：`errorCode=youtube_login_required`，`reason=YouTube 要求登录验证，未保存服务器副本；可稍后重试，或配置自己的 YouTube 登录文件。`，`canRetry=true`，无快照、无视频、暂存 0 条；消息原文与链接保留；服务 stdout 仅 `Journal ready at ...`，stderr 仅 `journal_archive_job_error <jobId> youtube_login_required`，无 stderr/路径/凭据泄漏；随后停止服务并确认进程不存在。按约束停在登录验证提示，未继续下载、未读取任何登录文件/Cookie、未绕过验证或反爬。
- 结论：真实匿名应用路径经 mihomo 出口可达并准确返回登录验证提示（不伪造成功/不落快照）；真实平台元数据规模/清晰度/容量及 256 MiB / 2h / 10min 实际超限仍无法实测（无真实参数），现有限额保留未改；有界建议维持待用户专用文件后确认，本轮未调整默认。待用户提供专用登录文件后另测并核对最接近 720p、实际音轨、断源重启、片尾拖动与原文。

### 本机执行结果（测试 SHA 96fe76d 干净工作树）

| 检查 | 结果 |
| --- | --- |
| `npm run verify:quick` / `npm run lint` | 退出 0 |
| 新独立 mihomo 回归 | **5/5 通过** |
| 新独立 YouTube 登录文件回归 | 8 项中 **5 通过 / 3 失败计数**（D-P1：纯校验与适配器控制字符两子项及父项失败；其余通过） |
| 全量 `npm test`（FFmpeg N-118350-…） | 342 项：**336 通过 / 3 失败（均为 D-P1 计数）/ 3 Linux R32 跳过**，167.80 s；开发 `tests/archive.test.mjs` 48/48 通过，其余既有套件通过 |
| 全量 `npm run test:browser`（FFmpeg N-118350-…） | **61/61 通过 / 0 失败 / 0 跳过**，71.77 s |
| 测试 SHA `96fe76d` 干净 `pack:release` | 1377 文件，packageSha256 `ff08d2391a444a4f3732bff7a78ee6f5c690095aa23ef27b47739aa6a1beb574`，manifestSha256 `601f5868205606d4ccccaba7fbc6b510372991e2b5f8369e5bfaa2d470334283`，revision `96fe76d`；`verify:release`（sqlite/vault/R34/R41）通过 |
| 家服匿名应用路径 | 通过（停在登录验证）：4.1 s 返回 `youtube_login_required`，无快照/暂存 0/无泄漏；真实选档/下载/容量阻塞未测 |
| 家服 POSIX 登录文件合成检查 | 通过：0600 接受/副本 0600+目录 0700/清理/源不变；0644 与符号链接安全失败 0 调用 |

日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`）：`qa-002-platform-be86186-own3.log`、`qa-002-be86186-full-api.log`、`qa-002-be86186-full-browser.log`、`qa-002-be86186-quick.log`、`qa-002-be86186-lint.log`、`qa-002-platform-be86186-pack.log`、`qa-002-platform-be86186-verify-release.log`、`qa-002-be86186-home-anon.log`、`qa-002-platform-be86186-release.tar.gz`；家服证据副本 `qa-002-home-evidence-be86186/`（anon-result.json、local-anon.log/err、anon-probe、cookie-posix-result.json、脚本副本）。

### 清理与下一步

- 家服已停止本应用进程，确认无残留进程；删除私有临时目录 `qa-platform-be86186-56f11ab1`；`tools/validation/` 仅保留既有 `code`/`tmp`；`current` 仍 `e925c7a7c77335fe`，未改现网/服务/生产库/网络/SSH/全局配置/工具目录；未写入样例地址到仓库。
- **下一步**：开发修复 D-P1（控制字符拒绝并补测试）后送新产品 SHA；QA 复测本机缺陷与全量回归后更新回执/PR #21。用户专用 YouTube 登录文件提供后再进行真实站点元数据/选档/下载/超限/断源重启/片尾拖动/原文验收；当前实站选档与下载阻塞未测。保持草稿 PR #21、不合并、不部署。

## 002-A 第三包 c7e007d D-P1 修复复测 · 2026-12-26，PASS（本机；家服匿名真实应用路径停在登录验证；真实选档/下载阻塞未测）

### 版本、差异与结论

- 产品：`c7e007db4dbe8f73d2794fec0efd3c9da28c0427`（分支 `claude/002-archive`，父 `be8618684df9a6c84d8aff5ae88b756a3619b164`，工作树干净）。相对 `be86186` 仅 2 文件 +23/-1：`archive-platform.mjs` 新增 `hasControlCharacter` 并在拆出的 Netscape 7 字段上拒绝 C0（U+0000..U+001F）、DEL（U+007F）、C1（U+0080..U+009F）控制字符（保留 NUL 全文拒绝、域仅 `youtube.com`/`*.youtube.com`、严格 7 字段、制表符分隔不变）；`tests/archive.test.mjs` 同步补回归。未改 mihomo/代理/网络/家服/现网/依赖/ARCH/CI/发布清单。
- QA：沿用 `qa/002-archive` 合并 `c7e007d`（merge `bd9dfbb`，保留全部历史与回执）；测试 SHA `d75dd969d91350593922f5db03755fe41ce6a1bb`（扩展 C1 `0x80/0x85/0x9f` 值/名称/路径与合法非 ASCII 值用例）；本回执单独提交。
- **结论：PASS（本机 D-P1 修复复测；家服匿名路径停登录验证；实站选档/下载阻塞未测；GitHub Actions 待核），D-P1 关闭。** 此前 be86186 的 FAIL 与 D-P1 记录保留在历史小节，本轮不覆盖。

### D-P1 复测证据

- 原失败样例全部转为拒绝：`validateYouTubeCookieText(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0001ue\n")` 及 `\u001f`、`\u007f`、`\u0080`、`\u0085`、`\u009f` 值、`SI\u0001D`/`SI\u0080D` 名称、`/\u0001`/`/\u009f` 路径均返回 `{ok:false, reason:"format"}`。
- 适配器对上述全部 10 类合成 0600 文件返回 `{status:"failed",reason:"youtube_cookies_invalid",retryable:false}`，`yt-dlp` 0 调用、暂存空、结果不含源路径/内容；未复制、未传 `--cookies`。
- 未过度拒绝：合成合法文件（注释、`#HttpOnly_`、BOM/CRLF、空值、可打印 UTF-8 `välue-汉字`、大小写 TRUE/FALSE）仍 `{ok:true}`；制表符分隔/7 字段、域范围、64 KiB 上限、权限/符号链接/无效 UTF-8/坏格式/外来域/过宽域继续按原规则失败。
- 其余 mihomo 与登录文件独立回归 13/13 全通过（mihomo 固定 1053/7890 无 9090、仅精确 `1` 开启/显式覆盖、DNS A/AAAA 全地址校验、上游仅校验 IP:port 与 Host/SNI、HTTP/HTTPS 不直连、失败不降级、超时/取消/关闭清理、真实子进程探针 200；合成登录文件只读复制/清理/仅 YouTube 传递/失败分类/登录提示/no leak/归档全链路/活动原因码）。

### 回归、发布包与家服状态

| 检查 | 结果 |
| --- | --- |
| `npm run verify:quick` / `npm run lint` | 退出 0 |
| 独立平台新增 mihomo + YouTube 登录文件回归（FFmpeg N-118350-…） | **13/13 通过**（4.76 s） |
| 全量 `npm test`（FFmpeg N-118350-…） | 342 项：**339 通过 / 0 失败 / 3 Linux R32 跳过**，171.03 s（开发 `archive.test.mjs` 48/48；此前 3 个 D-P1 失败计数清零） |
| 全量 `npm run test:browser`（FFmpeg N-118350-…） | **61/61 通过 / 0 失败 / 0 跳过**，71.60 s |
| 测试 SHA `d75dd96` 干净 `pack:release` | 1377 文件，packageSha256 `91bc1beb5983f736dabd0cae28021682ab58438c35a7d204766f5f3119cf3628`，manifestSha256 `2077fd4003dca7d9ff6cb26cb36ca74ae7221058a4506dc107f56a71fd3c0cfa`，revision `d75dd969d91350593922f5db03755fe41ce6a1bb`；`verify:release`（sqlite/vault/R34/R41）通过 |
| 家服匿名真实应用路径（继承 be86186 结果） | 仍停登录验证：`be86186` 上以真实 `yt-dlp 2026.12.12`/`ffmpeg+ffprobe N-130785-g19653953bc-20261225`/`node v24.23.0`、`JOURNAL_VIDEO_MIHOMO=1`、无登录文件，约 4.1 s 返回 `youtube_login_required`（可重试），无快照/暂存 0/原文保留/无泄漏；`c7e007d` 仅改登录文件控制字符校验、未改 mihomo/代理/工具/网络路径且匿名路径未配置登录文件，不改变该结果，未重复发起实站尝试。真实元数据/选档/容量/完整下载与 256 MiB/2h/10min 实际超限仍待用户专用登录文件后另测，现有限额未改。 |

日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`）：`qa-002-duty-retest1.log`、`qa-002-duty-full-api.log`、`qa-002-duty-full-browser.log`、`qa-002-duty-quick.log`、`qa-002-duty-lint.log`、`qa-002-duty-pack.log`、`qa-002-duty-verify-release.log`；家服历史证据保留于 `qa-002-home-evidence-be86186/` 与 `qa-002-be86186-home-anon.log`（私有目录已清理）。

### 清理与下一步

- 家服未新增写入；此前私有目录已删除、无残留进程、`validation/` 仅原有 `code`/`tmp`、`current` 仍 `e925c7a7c77335fe`；未改现网/服务/生产库/网络/SSH/全局配置/工具目录；样例地址未写入仓库。
- 下一步：交送测方/Codex 复核草稿 PR #21（产品 `c7e007d`、测试 `d75dd96`、本回执）与 GitHub Actions；用户专用 YouTube 登录文件提供后另测真实站点选档/容量/完整下载/超限/断源重启/片尾拖动/原文。保持 Draft，不合并、不部署。

## 002-A 第三包 fff4bd3 D-P2 修复复测与家服授权长视频实站验收 · 2026-12-26（D-P2 本机 PASS；实站 FAIL：现有 256 MiB 下载/合并预算触发 `too_large`）

### 版本、范围与结论

- 产品：`fff4bd35793b4234dbbdcddddf2c7898db698c1f`（分支 `claude/002-archive`，父 `c7e007db4dbe8f73d2794fec0efd3c9da28c0427`，工作树干净）。相对 `c7e007d` 仅 3 文件 +181/-15：`archive-platform-adapter.mjs`（元数据 stdout 独立上限 32 MiB、按字节有界块收集与严格 UTF-8 解码、超限 `platform_metadata_too_large`，stderr/下载 stdout 仍 64 KiB 有界且下载不终止）、`archive.mjs`（新原因码文案）、`tests/archive.test.mjs`；未改 mihomo/代理/登录文件校验/媒体与磁盘预算/双队列/ARCH/CI/发布清单，未改家服/现网/网络/工具/生产库。
- QA：沿用 `qa/002-archive` 合并 `fff4bd3`（merge `8773907`，保留历史）；新增独立 D-P2 回归后测试 SHA `74ff3282ba2c050a27a0daace0b7c3a176139a1a`；本回执单独提交。
- **结论：D-P2 修复本机复验 PASS（旧 4 MiB 截断与误分类关闭）；真实授权长视频经用户专用登录文件已通过登录并成功取得/解析元数据、按 R81 选中 `136+140-0`（1280×720 H.264 + AAC，最短边 720，距离 0），但在下载/合并阶段约 57.5 s 被现有 256 MiB 平台字节预算终止，应用返回 `too_large`（“内容超过保存上限。”），未产生快照。实站完整归档验收 FAIL/阻塞于该限额，实际成片音轨、断源重启、片尾拖动与原文回放未验；现有限额保留未改，附有界建议。**

### D-P2 本机独立回归（全部通过）

- 上限常量：`metadataStdoutLimitBytes=32*1024*1024`、`downloadOutputLimitBytes=64*1024`、`stderrLimitBytes=64*1024`，旧 `stdoutLimitBytes` 名称/常量已移除。
- 真实子进程 5 MiB 合法元数据（含底部长字段与 UTF-8 中文/emoji 标题）不再被 4 MiB 截断：staged 成功，标题保留、选中 `v720+a128`，仅暂存 `platform.mp4`，长字段不泄漏到结果对象。
- 确定性跨块 UTF-8/字节边界：JSON 恰等于自定上限且多字节字符跨块时通过；多 1 字节即终止子进程、`{status:"failed",reason:"platform_metadata_too_large",retryable:false}`、无下载且暂存清空；上限配置为 0 时回退默认 32 MiB。
- 非法/尾部坏 UTF-8 与非法 JSON 仍为 `platform_invalid_metadata`（不可重试），不误报 `platform_metadata_too_large`，不泄露原始输出；默认 32 MiB 溢出即 killed + `platform_metadata_too_large`、无残留；下载 stdout 100 KiB 超限仍不终止并 staged；大 stderr 有界收集且登录提示仍正确识别、结果不泄露 stderr。
- 归档活动接口区分 `platform_metadata_too_large`（“平台返回的元数据超过大小上限，未保存服务器副本。”）与 `platform_invalid_metadata`（“平台返回的信息无法识别，未保存服务器副本。”），不发布快照、不留暂存。

### 家服隔离应用实站验收（真实工具链 + 专用登录文件只读注入）

- 环境：`home-server` Debian 13 x86_64，真实 `yt-dlp 2026.12.12`、`ffmpeg/ffprobe N-130785-g19653953bc-20261225`、`runtime/bin/node v24.23.0`；复用测试 SHA `74ff328` 干净且 `verify:release` 通过的交付包（1377 文件，packageSha256 `d9619244a747e234d4774d57ec78675abcdfdc8f209abf1619d9859e3ccebed8`，manifestSha256 `dfc9ecd7d39e86868db2b3e3b85e075ef1830e75dfa6299cec0f7c11a4be65e2`，revision `74ff328`）；全新私有临时 Vault 与私有临时目录，仅应用启动时注入 `JOURNAL_YOUTUBE_COOKIES`（用户专用文件仅由产品按已审核逻辑只读复制使用，未手工查看/打印/下载/覆盖）、`JOURNAL_VIDEO_MIHOMO=1` 与工具路径；样片地址不写入仓库/回执。
- **应用运行结果（本次指定授权长视频）**：HTTP 提交回执 201；后台应用真实路径约 **57,526 ms** 后失败 `errorCode=too_large`（原因“内容超过保存上限。”，可重试），未产生快照/视频；消息原文、附言与链接保留（`storedTextMatches=true`、`storedTextHasLink=true`）；暂存条目 0、快照 0；服务 stdout 仅 ready、stderr 仅 `journal_archive_job_error <jobId> too_large`，无登录文件路径/内容/原始 stderr 泄漏；进程退出后不存在。未出现 `youtube_login_required`/`youtube_cookies_invalid`，说明用户专用登录文件经产品校验后生效并已通过站点登录。
- **脱敏同路径元数据诊断（仅输出非敏感数值，不下载）**：真实元数据进程 `exitCode=0`、stdout **11,556,280 字节**（小于新 32 MiB 上限，不再被截断）、JSON 解析成功、87 顶层键、115 个候选、非播放列表/非直播；时长 **1,692,000 ms（28.2 分钟）**，小于 2 h。H.264 视频候选含 160(256×144, 7,853,373 B)、133(426×240, 16,394,797 B)、134(640×360, 33,432,068 B)、18(640×360 H.264+AAC, 95,444,581 B)、135(854×480, 59,929,222 B)、136(1280×720, 101,461,747 B)、137(1920×1080, 323,683,594 B)；AAC 音频候选含 140-drc(27,391,440 B) 与 140-0..20(27,392,825 B)。R81 选择 `136+140-0`（最短边 720、距离 0、1280×720、H.264+AAC 分离流需合并、hasAudio true、估算总字节 **128,854,572 B ≈122.9 MiB**），低于 256 MiB。stderr 169 字节、0 error 行、1 warning 行，无 sign-in/cookie/EJS 标记；参数含 `--cookies`/`--js-runtimes`/`--proxy`。
- **受限阶段与数值**：元数据 11,556,280 B（<32 MiB 上限）与 2 h 时长（28.2 min）均未触限；应用在选档成功后进入下载/合并，约 57.5 s 返回 `too_large`，对应平台 256 MiB（268,435,456 B）字节预算（适配器会监控任务工作目录总字节并检查产物大小；下载源流估算合计约 122.9 MiB，但合并阶段可能同时存在视频流+音频流+合并产物或实际大小高于估算，触发 256 MiB 上限；产品未暴露精确峰值字节，暂存已按设计清理）。`videoJobTimeoutMs=10 min` 未触达。未绕过限额、未修改默认。
- **有界建议（保留现有限额，待决定）**：将平台 `maxVideoBytes` 有界提高到如 1 GiB（硬上限不超过 2 GiB），或在保持有界归档配额与 64 MiB 磁盘预留前提下仅按最终产物/受控临时峰值计预算并允许视频+音频+合并产物的瞬时双份空间；`maxVideoDurationMs` 2 h 对 28 分钟样例已足够；`videoJobTimeoutMs` 10 min 在 57.5 s 失败时尚有富余，可按真实长片结果再评估 45–60 min。当前未改任何默认值。

### 本机回归与发布包（测试 SHA 74ff328 干净工作树）

| 检查 | 结果 |
| --- | --- |
| `npm run verify:quick` / `npm run lint` | 退出 0 |
| 独立 D-P2 新增回归 | **5/5 通过**（1.67 s） |
| 全量 `npm test`（FFmpeg N-118350-…） | 348 项：**345 通过 / 0 失败 / 3 Linux R32 跳过**，262.30 s（开发 `archive.test.mjs` 49/49） |
| 全量 `npm run test:browser`（FFmpeg N-118350-…） | **61/61 通过 / 0 失败 / 0 跳过**，94.37 s |
| 测试 SHA `74ff328` 干净 `pack:release` | 1377 文件，packageSha256 `d9619244a747e234d4774d57ec78675abcdfdc8f209abf1619d9859e3ccebed8`，manifestSha256 `dfc9ecd7d39e86868db2b3e3b85e075ef1830e75dfa6299cec0f7c11a4be65e2`，revision `74ff3282ba2c050a27a0daace0b7c3a176139a1a`；`verify:release`（sqlite/vault/R34/R41）通过 |
| 家服实站接受 | FAIL（`too_large`）：登录通过、元数据与选档成功，但下载/合并受 256 MiB 限额终止；无成片，音轨/重启/片尾拖动/原文回放阻塞未测 |

日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`，均为脱敏输出）：`qa-002-dp2-own2.log`、`qa-002-dp2-full-api.log`、`qa-002-dp2-full-browser.log`、`qa-002-dp2-quick.log`、`qa-002-dp2-lint.log`、`qa-002-dp2-pack.log`、`qa-002-dp2-verify-release.log`、`qa-002-fff4bd3-live-run.log`、`qa-002-fff4bd3-meta-diag.log`、`qa-002-home-evidence-fff4bd3/`（live-result.json、meta-diag.json，均无样片地址/登录内容/原始日志/签名 URL）。

### 清理、未测与下一步

- 家服：应用进程已停止，无残留；私有临时目录 `qa-platform-fff4bd3-56f11ab1` 已删除；`validation/` 仅剩原有 `code`/`tmp`；`current` 仍 `e925c7a7c77335fe`；未改现网/服务/生产库/网络/SSH/全局/工具/用户登录文件（仅应用只读复制使用，不改源文件）；未访问 9090，未绕过站点验证或反爬，未重复重试下载；样片地址未写入仓库/回执。
- 未测/阻塞：实际成片下载/大小/音轨、断源重启读取、片尾拖动、原文回放均因 `too_large` 未验；真实选档后续下载未完成；家服无浏览器/真机播放。
- 下一步：由 Codex/用户决定是否按有界建议调整平台字节上限/合并临时预算（当前保留现有限额）；新 SHA 后 QA 再按同隔离路径复验完整下载与播放；保持 Draft PR #21，不合并、不上线。

## 002-A 第三包 9715979 独立复验（2 GiB/图片 20-80 MiB/平台峰值/128 MiB 元数据投影）· 2026-12-26（PASS：本机 + 家服实站；GitHub Actions/真机待核）

### 版本、范围与结论

- 产品：`9715979d8ee59e37d2d5b0851f02b28deeb6b161`（分支 `claude/002-archive`，父 `fff4bd35793b4234dbbdcddddf2c7898db698c1f`，工作树干净）。相对父仅 14 文件 +698/-129：`archive-platform-adapter.mjs`（元数据改为 `--print` 仅输出必要 INFO/FORMATS/PLAYLIST 投影字段、128 MiB 独立上限、增量严格 UTF-8、分轨/临时峰值核算与 4 GiB 峰值/2 GiB 分轨/2 GiB 成片分类）、`archive-fetch.mjs`（2 GiB 视频、32 GiB 配额、2 GiB 留空、20/80 MiB 图片、60 min 任务/20 min 校验/30 s 探测）、`archive.mjs`（平台预算字段/2 GiB 终检、新限制传递）、`archive-platform.mjs`（投影字段长度边界/DRM）、`archive-store.mjs`（20 MiB 快照图读取）、`api.mjs`/`images.mjs`/`local.mjs`/`client/app.js`（图片 20/80 MiB 与 512 KiB 编码开销、SQL/归档读回；`vault.mjs` 未改动，经共享 `MAX_IMAGE_SIZE` 统一 20 MiB）、`archive-video.mjs`、`README.md`/`docs/`、`tests/archive.test.mjs`；未新增 ARCH/依赖/CI/权限/发布清单，未改现网/网络/SSH/全局/登录文件/生产库；样片地址未入库。
- QA：沿用 `qa/002-archive` 合并 `9715979`（merge `11b876b4b148a4ef19847008c0dd4719bfe33a7b`，保留历史）；新增独立测试并更新因新需求失效的旧断言后，测试 SHA `e0be5e1cd9ccd4a09f30d50d49cec9d0d7a371f0`；本回执单独提交。QA 未改产品代码。
- **结论：PASS（本机 + 家服隔离应用指定授权长视频实站；未发现阻断缺陷）**。上轮 256 MiB 平台预算失败已关闭：新版 2 GiB 成片/分轨、4 GiB 合并峰值下，家服真实路径提交 201、约 179.6 s 保存成功，成片 1280×720 H.264+AAC、28.2 分钟、**129,247,352 B（约 123.3 MiB）**；断源式本地副本读取（重启同一隔离 Vault）全量/HEAD/首尾 Range/416 与完整解码、片尾帧与 3 s 音轨均通过。

### 本机独立检查与回归（测试 SHA e0be5e1 干净工作树）

- `npm ci`、`npm --prefix tests ci`、`npm run verify:quick`、`npm run lint` 均退出 0。
- 新增 `tests/limits.qa.test.mjs`（4 项）**4/4 通过**（2.51 s）；独立 `tests/platform.qa.test.mjs` **50/50 通过**（30.65 s；新增“平台元数据投影与 128 MiB”和“视频 2 GiB/分轨 2 GiB/峰值 4 GiB/磁盘预算”两项独立回归）；`tests/supplement.test.mjs` 4/4、`tests/supplement.browser.cjs` 4/4、`tests/archive-video.qa.test.mjs` 20/20、`tests/archive.qa.test.mjs` 28/28 单独复跑通过。
- 全量 API **358 项：355 通过 / 0 失败 / 3 Linux R32 跳过**（186.81 s；含开发 `archive.test.mjs` 51/51）。
- 全量浏览器 **61/61 通过 / 0 失败 / 0 跳过**（83.06 s；墙钟 84.48 s）。
- 测试 SHA `e0be5e1` 干净 `pack:release`：1377 文件，packageSha256 `7d4daa8a5cdab2a52efcef15e084c1d344bd6fa008b0c5c5db4bfc537257a805`，manifestSha256 `a8b8bfe60b176fbad8d4efd5bfc8983b88f1bae28132faf09dadb060a8ef2022`，revision `e0be5e1cd9ccd4a09f30d50d49cec9d0d7a371f0`；`verify:release`（sqlite/vault/R34/R41）通过。

### 新增/更新的独立验收覆盖

- **视频默认值与边界**：`ARCHIVE_LIMITS` 为 2 GiB 最终/分轨、4 GiB 合并峰值、32 GiB 归档配额、2 GiB 保留空间、2 h 时长、60 min 任务、20 min 校验、30 s 探测；`videoStorageBudget` 精确 2 GiB 通过、2 GiB+1/配额或余量不足拒绝；纯函数与边界选档 7200 s/2 GiB 含边界通过、+1 ms/+1 B 拒绝；直链 `Content-Length` 2 GiB+1 拒绝 `too_large`；归档最终产物超 2 GiB（小阈值注入）失败不发布且暂存清空；归档向适配器传入 `byteLimit/trackLimit/peakLimit` 与硬限制字段。
- **平台临时峰值**：`classifyPlatformWorkFiles` 正确区分 `media.mp4`/`media.temp.mp4` 成片输出与分轨/临时文件，`measurePlatformWork` 不计 `cookies` 目录；2 GiB 分轨+2 GiB 临时合并峰值恰 4 GiB 通过、+1 拒绝；真实子进程注入小文件验证合并期分轨+临时输出峰值不被重复计为成片：峰值内成功、分轨/峰值超存储余量 `storage_full` 可重试、超硬限制 `too_large` 不可重试，均终止子进程并清暂存。
- **平台元数据投影**：真实子进程参数仅含 `--print` 的 `playlist:PLAYLIST`/`video:INFO`/`video:FORMATS` 三模板，无 `--dump-single-json`，模板仅列必要字段（无 description/thumbnail/url/http_headers）；5 MiB 长 UTF-8 标题投影元数据（>旧 4 MiB）在 128 MiB 默认上限下成功选档，长字段与签名/请求头不进入结果；纯函数与分块子进程覆盖投影标签解析、CRLF/空行、严格字节边界与跨块 UTF-8、+1 字节立即终止并报 `platform_metadata_too_large`（不可重试、无下载、清暂存）、上限 0 回退默认、非法/尾部坏 UTF-8 与非法 JSON 仍 `platform_invalid_metadata` 且不泄露，重复 INFO/FORMATS 与 PLAYLIST 报 `platform_unsupported_target`，直播 `is_upcoming`/DRM（投影标志与工具 stderr）报预期失败；下载 stdout 100 KiB 不终止、stderr 200 KiB 有界且登录分类保持。
- **真实 yt-dlp 离线投影核对**：在家服临时私有目录用同版本 `yt-dlp 2026.12.12` 对合成 `--load-info-json`（无网络、无登录文件、无真实 URL）执行与产品相同的三模板，退出 0、stdout 498 字节、真实制表符 `INFO\t`+`FORMATS\t`、无 PLAYLIST 行，字段仅投影字段；随后清理临时目录。
- **图片 20/80 MiB**：`MAX_IMAGE_SIZE=20 MiB`、`MAX_TOTAL_IMAGE_SIZE=80 MiB`、`MAX_IMAGE_REQUEST_OVERHEAD=512 KiB`、消息 6 张；纯函数含边界/+1/数量/空值；API 纯文字请求 20 MiB+1 拒绝及含图上限请求 80 MiB+512 KiB+1 拒绝；真实 SQLite 本机服务上传 20 MiB 图片成功并逐字节读回、20 MiB+1 返回 413 `/20 MiB/`、4×20 MiB=80 MiB 成功且 4 张读回字节/长度一致；Vault 直接保存/读回 20 MiB 图片字节一致；正文配图 20 MiB 归档抓取、快照保存与 `/api/archives/{id}/images/0` 读回字节一致（旧 8 MiB 读回限制关闭）；浏览器界面 20 MiB 含边界可添加/移除、20 MiB+1 提示 `/20 MB/`、4×20 MiB+1 提示 `/80 MB/`，拒绝后草稿原文保留。
- **旧断言按新需求更新**：`archive-video.qa.test.mjs`/`archive.qa.test.mjs` 更新图片、视频、超时与磁盘预留默认常量（64 MiB→2 GiB 等），`supplement.test.mjs`/`supplement.browser.cjs` 更新单张/合计为 20/80 MiB；均为需求变化后的断言同步，未削弱安全与失败清理断言；`tests/package.json` 将 `limits.qa.test.mjs` 接入 `test:api`。

### 家服隔离应用实站验收（真实工具链 + 专用登录文件只读注入）

- 环境：`home-server` Debian 13 x86_64，真实 `yt-dlp 2026.12.12`、`ffmpeg/ffprobe N-130785-g19653953bc-20261225`、`runtime/bin/node v24.23.0`；测试 SHA `e0be5e1` 干净交付包（1377 文件、package/manifest 摘要见上）；全新私有临时 Vault 与私有临时目录；仅应用启动时注入 `JOURNAL_YOUTUBE_COOKIES`（QA 未手工查看/打印/下载/复制/修改专用登录文件，仅产品按已审核逻辑只读复制使用）、`JOURNAL_VIDEO_MIHOMO=1` 与工具路径；未访问 9090、未绕过站点验证/反爬、未改现网/服务/生产库/网络/SSH/全局/工具/登录文件；样片地址不写入仓库/回执。
- **应用路径结果**：HTTP 提交指定授权长视频回执 201；后台真实路径约 **179,619 ms** 后 `status=saved`、`kind=video`，生成 1 个快照；成片 **129,247,352 B（约 123.3 MiB）**、`durationMs=1,692,550`（28.2 min；ffprobe 容器时长 1692.548934 s）、**1280×720**、`h264` 视频 + `aac` 音轨（44,100 Hz 双声道）、`hasAudio=true`、文件 SHA-256 `67a38043112ad17bce45283c504809ebf2ce8ef8beeae4829e9254ffa5a9a02e`；原文、附言与链接保留（`storedTextMatches=true`、`storedTextHasLink=true`，长度 40）；上轮元数据诊断的候选/最接近 720p 选择（`136+140-0`、1280×720、估算约 122.9 MiB）与实际 720p 成片一致，新投影元数据下登录与选档/下载/合并/校验全部通过。
- **本地副本读取与重启**：同一隔离 Vault 首次运行与停止重启后，各执行 10 项核对全部通过（10/10）：搜索定位原消息、原文/原链接保留、活动仍为已保存视频、快照 ID 未变、元数据接口 200、完整 GET 200 字节数与 SHA-256 一致、HEAD 200 无体且 content-length 一致、首段 Range 206（65,536 B）、末段 4 MiB Range 206（4,194,304 B，SHA-256 `98eac05d57851dc07ea412eea0e44caa695a5dd898c51e1199860fdfbe241fdd`）、越界 Range 416；重启前后同一快照 SHA/大小一致（`restart_same_sha=true`）。
- **真实解码验证**：ffprobe 确认为 H.264 1280×720 + AAC 44.1k 双声道；ffmpeg 解码 1 s 与片尾 1687.55 s 帧各 2,764,800 B，SHA-256 不同（起始 `bf73fd43…`、尾部 `a05b927f…`）；片尾 3 s 音轨 PCM 96,000 B 非空（SHA-256 `cf2c8f10…`）。
- **清理与资源**：应用进程均停止（死进程确认），私有临时目录已删除；`validation/` 仅剩原有 `code`/`tmp`；`current` 仍 `e925c7a7c77335fe`；暂存 0、快照 1，服务两次运行日志均仅 ready、stderr 0 行、无登录文件路径泄漏。单次实站尝试，无重复下载/重试。

### 未测/下一步

- 家服无浏览器/手机真机播放，未操作手机外放/真实触摸拖动（本机 Edge 61/61 与真实 local.mjs HTTP/Range/FFmpeg 解码已覆盖）；GitHub Actions 实际运行待核；未部署、未合并、不上线。
- 下一步：交 Codex 复核并运行/核验 PR #21 草稿与 CI；保持 Draft，不合并、不部署。日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`，均为脱敏输出）：`qa-002-9715979-platform-target3.log`、`qa-002-9715979-limits-target.log`、`qa-002-9715979-full-api2.log`、`qa-002-9715979-full-browser2.log`、`qa-002-9715979-pack.log`、`qa-002-9715979-verify-release.log`、`qa-002-9715979-live-run.log`、`qa-002-home-evidence-9715979/`（live-result.json、verify-1.json、verify-2.json）。

## 002-A 第三包 9715979 Linux CI 夹具修复复验 · 2026-12-27（本机 PASS；首轮 CI 失败均为 QA 夹具根因，非产品缺陷；新 Actions 待核）

### 背景、范围与结论

- 首轮 GitHub Actions [51944728462](https://github.com/steiezy/personal-cognitive-system/actions/runs/51944728462)（head `8f8bd183f89785d9fe59634bf0b1c4b26563ba6f`，产品 `9715979d8ee59e37d2d5b0851f02b28deeb6b161`，测试 `e0be5e1cd9ccd4a09f30d50d49cec9d0d7a371f0`）：`static-quality` 通过；`api-linux`（job 160603003880）4 项失败（`archive-video.qa.test.mjs:1819` test 77 与 `platform.qa.test.mjs:2763/2807`、`3894/3940/3964`），`browser`（job 160603003464）1 项失败（`archive.qa.browser.cjs:635/653`）。逐项核对 CI 日志与源码夹具后，全部为 QA 夹具/时序/匹配根因，**产品 `9715979` 未改动、无产品缺陷**。
- QA 仅在原 `qa/002-archive` 修改测试夹具/断言：测试提交 `2a4896bdfa16bf1d5ef75c51ef65b4c9e381fa1d`（3 文件 +57/-13）；本回执单独提交。未改动产品代码、未访问家服/登录文件/样片、未联网下载、未新增文档；保持未合并、未部署。
- 本机修复复验 **PASS**：定向回归、重复运行与干净测试 SHA 全量 API/浏览器均通过；新 GitHub Actions 运行待推送后跟踪。

### 根因与修复

1. **`platform.qa.test.mjs` 5 MiB 投影 `platform_invalid_metadata`（CI 3940/3964）**：`writeFakeYtdlp` 写投影 JSON 后立即 `process.exit(0)`，Linux 管道未排空时大数据 stdout 被截断，合法投影被解析为非法元数据；不是产品投影/解析缺陷。改为 `process.stdout.write(output, () => process.exit(0))` 排空后再退出（保留 `rawFile`/`stdoutBytes` 既有回调路径），5 MiB UTF-8 投影、严格边界、+1 超限与不泄漏断言全部保持。
2. **`platform.qa.test.mjs:2807` JS 运行时限 `-e` 子串误报**：`assertIgnored` 使用 `arg.includes(jsRuntime.trim())`，在 Linux 上临时目录路径含 `-e` 段时误命中，与产品拒绝 `-e` 的行为无关。测试 staging 前缀固定含 `-e` 以形成确定性回归；改为精确独立参数及空白分割 token、`-flag`/`--flag=` 标志检查，继续拒绝 `--config-locations=/tmp/x`、`-e`、相对路径、空白/换行注入等原始值，保留全部非法值与参数注入防护；有效路径/环境默认/显式覆盖断言不变。
3. **`archive-video.qa.test.mjs:1819` 依赖 20 ms 调度（CI test 77 超时）**：`/b.mp4` 首次识别响应仅用 `delayMs: 20` 试图让其他视频先占名额；CI 上 B 抢到视频名额并复用正确响应而保存，测试等待 `incomplete_transfer` 失败超时。改为确定性屏障：A/C 识别后在视频体中段由闸门持有，等待首个视频占住唯一视频名额并出现暂存后，释放 B 的首次识别响应（响应头屏障）；等待 B 在视频名额忙时入队并关闭识别句柄（`onAbort` 确认）后再释放视频闸门，使 B 必走正式取回长度不符失败及后续 503/成功重试路径。状态、计数、旧副本与重试断言全部保留，移除 20 ms 调度依赖。
4. **`archive.qa.browser.cjs:635/653` 混合消息等不到 `partial`**：mock harness `/mix-a` 按请求次数第 2 次切换为 `GOOD_ONLY_HTML`；双队列下 A 合法排队后正式取回会拿到第 2 次响应而变成 `saved`，测试却假设 A 始终是首次识别的 `partial`。核实该浏览器用例仅重试 B、不重试 A（API 同名用例已用显式开关避免该问题），将 `/mix-a` 夹具固定为 `PARTIAL_HTML`，保留 A 的 `partial` 状态、旧副本链接/状态、调用计数 `[2,1,2,2]` 及仅 B 重试后 `[2,3,2,2]` 等全部断言，不增加等待、不跳过、不放宽重抓检查。

### 本机验证（干净测试 SHA 2a4896b；仅本地合成）

- `npm run verify:quick`、`npm run lint` 退出 0。
- 定向回归：`platform.qa.test.mjs` JS 运行时+投影 6/6 通过；`archive-video.qa.test.mjs` 单条重试修复用例连续 **5 次**通过；`archive.qa.browser.cjs` 混合重试修复用例连续 **3 次**通过。
- 全量 API **358 项：355 通过 / 0 失败 / 3 Linux R32 跳过**（185.60 s；开发 `archive.test.mjs` 51/51）。
- 全量浏览器 **61/61 通过 / 0 失败 / 0 跳过**（76.70 s；墙钟 77.89 s）。
- 日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`）：首轮 CI 失败 `qa-002-ci-api-linux-51944728462.log`、`qa-002-ci-browser-51944728462.log`；本机修复 `qa-002-fixci-platform-target.log`、`qa-002-fixci-video-target2.log`、`qa-002-fixci-browser-target.log`、`qa-002-fixci-full-api.log`、`qa-002-fixci-full-browser.log`。

### 未测与下一步

- 产品与需求未变，上一轮家服实站通过项与发布包无需重跑；本轮未再联网/接触家服或凭据；新 GitHub Actions 运行尚待推送后核验。
- 推送测试 SHA `2a4896b` 与本回执到 `origin/qa/002-archive`，更新同一草稿 PR #21 并跟踪新 Actions 运行；保持 Draft、不合并、不部署、不上线。

## 002-A 第三包 R81 真机反馈补充独立验收（YouTube 语言/字幕、抖音独立 Cookie 与 PR #17826 补丁）· 2026-12-27（PASS：本机 + 家服实站；GitHub Actions/真机待核）

### 版本、范围与结论

- 产品：`e709a7c23bb4223ed37171d3fac842c82f977709`（分支 `codex/002-archive`，基线 `0d77874a846b17bc5cf108b6ea5130d7473d94f9` 为 #21 已合入 main，产品工作树干净）。相对基线 10 文件 +472/-40：`archive-platform.mjs`（语言/偏好/默认标记规范化，YouTube 英语→中文→平台默认回退，抖音不参与，`PLATFORM_COOKIES_MAX_BYTES` 与域拆分）、`archive-platform-adapter.mjs`（`language`/`language_preference` 投影与 `CAPS` 字幕标记、同代理下载中英 WebVTT、字幕文件/预算/超时/取消清理、`JOURNAL_DOUYIN_COOKIES` 分平台只读副本与 `douyin_login_required`/`douyin_cookies_invalid`）、`archive.mjs`（字幕清洗与语言持久化、原因码文案）、`client/app.js`/`client/style.css`（关闭/中文/English 单轨切换、单轨禁用、缺字幕提示、音频语言标注、blob 清理）、`local.mjs`（传递 `JOURNAL_DOUYIN_COOKIES`）、`deploy/yt-dlp-pr17826.patch`（仅改 `yt_dlp/extractor/tiktok.py`）、`docs/deployment.md`/`docs/tasks/002-memory-recall.md`、`tests/archive.test.mjs`；未改 ARCH/CI/权限/依赖锁定/正式或候选服务配置，未改运行时接口/存储格式/限额/选档规则。
- QA：沿用 `qa/002-archive` 从 `19e9eec` 快进至产品 `e709a7c`（保留历史回执），新增 `tests/r81-feedback.qa.test.mjs`（语言/Cookie/字幕/Cookie 隔离/归档全链路/部署补丁 17 项）与 `tests/r81-feedback.qa.browser.cjs`（真实 `local.mjs` + Edge 字幕界面与单轨/历史副本 1 项）并接入 `tests/package.json`，**测试 SHA `97eda188865b49f0dfbebceba50bc81fbc848156`**；本回执单独提交。QA 未改产品代码、未读取或打印真实 Cookie 内容/文件内容/原始工具日志，样例地址未写入仓库或回执。
- **结论：PASS（本机 + 家服指定授权样例实站；未发现阻断缺陷）**。YouTube 新归档在真实元数据候选中选中英语 `140-drc`（`en-US`，platform default），不再选此前按字节/码率排在前面的 `140-0`（`ar`）；真实成片 1280×720/28.2 min/129,245,967 B，保存 English 自动 WebVTT 并在重启后不回源；同一样例的独立产品字幕路径在平台返回多轨时保存 zh-Hant→`zh` 与 `en` 两轨。抖音短链与作品页均经补丁版工具保存 29,417,719 B/1280×720/402.9 s 成片；独立 Cookie 拒绝原因、原链接保留、重启后单条重试、旧副本可用均通过。
- 工作台三份原文本轮在 QA 工作树重读：`F:/AI Workplace/projects/pcs/README.md`（R81 现况、候选版等待、保留现网/不部署；采用当前状态与保留现网边界）、`F:/AI Workplace/coordination.md`（入口 context、核对实际目录/分支/完整 SHA、handoff 证据与清理；采用本轮独立验收与留痕要求）、`F:/AI Workplace/development.md`（用户当前授权优先、证据与未测单列、沿用原项目验收；采用原项目验收单与授权边界）。工单 `docs/tasks/002-memory-recall.md`、`tests/README.md` 基线本轮核对，差异（采用 yt-dlp 补丁版而非 TikTokDownloader）与工单记录一致。

### 本机独立检查与回归（测试 SHA 97eda18 干净工作树）

- `npm ci`、`npm --prefix tests ci`、`npm run verify:quick`、`npm run lint` 均退出 0。
- 新增 `tests/r81-feedback.qa.test.mjs` **17/17 通过**（7 项顶层 + 10 子项）。覆盖：语言规范化（`language`/`language_preference`/默认标记/非法值丢弃/不从普通备注猜测/不保留签名 URL 与请求头）；YouTube 英语优先（覆盖非默认、更低偏好/码率）、中文次之（`zh-Hans`/`zh-CN`/`cmn`/`yue` 同档按偏好与音质）、无英语/中文时平台默认优先于普通偏好、无默认按 `language_preference` 高者、缺少语言不输出 `audioLanguage`、英语/中文/其他同档沿用最接近 720p（含竖屏、等距取高）、混流英语/中文与分离英语音轨优先、英语音轨超预算回退中文与仅超限 `too_large`；抖音同元数据按字节/码率选 `140-it` 且无 `audioLanguage`；Cookie 域拆分（YouTube/抖音域互拒、混域拒绝、大小恰 64 KiB 接受 +1 拒绝、单值 >4096 拒绝、C0/DEL/C1 控制字符拒绝、过宽域拒绝、未知平台拒绝）；CAPS 四组合 `00/10/01/11` 与旧版无 CAPS 解析；适配器真实子进程 + 真实本地受限代理：同代理/隔离环境/JS 运行时/只读 Cookie 临时副本下载英中 WebVTT（首选码 `zh-Hans`/`en`，排除 `zh-TW`/`en-orig`/`fr`，临时副本与工作目录清理、源文件不变、无路径/内容/TOPSECRET 泄漏）、单轨缺失与仅不支持语言、字幕失败/空/非 UTF-8/无头/无时间轴/目录/符号链接/硬链接/超 1 MiB 跳过且视频仍保存、`CAPS00` 不额外调用字幕子进程、峰值预算仅容纳小字幕、字幕挂起取消终止无残留子进程并清理工作目录/Cookie 副本/字幕目录；抖音独立 Cookie 同配置互不传递、完成后清理、跨平台/混域/相对/缺失/超限文件 0 工具调用 `douyin_cookies_invalid`/`youtube_cookies_invalid`、stderr 分类 `douyin_login_required` 可重试/`douyin_cookies_invalid` 不可重试/匿名 403 `platform_failed` 且不泄露路径或内容；归档全链路清洗字幕（仅 zh/en 去重、保留 BOM 合法 VTT、拒绝非法 lang/重复/STYLE/NUL/无时间轴/超限/空项）、语言与字幕持久化、单轨/空/历史无字段副本、跨账户 404 不泄露媒体字节/类型/Range、重启复用旧 vault 0 下载且快照/字幕不变；抖音 `douyin_login_required` 与 `douyin_cookies_invalid` 原因文案/`canRetry`/原话与链接保留/失败不发布旧副本可用/单条重试成功/坏凭据修好后可重试；部署补丁仅 `yt_dlp/extractor/tiktok.py` 且含 `_SEC_SALT`/`_REQUIRED_COOKIES`/`_get_ttwid`/`check_and_get_required_cookies`/`_get_uifid`/`_sign_query`/`x-secsdk-web-signature`/`_get_aweme_detail`/`Referer`，部署文档记录补丁/家服路径/`yt-dlp-ejs 0.9.0`/两个 Cookie 变量，运行时清单与依赖未引入 yt-dlp。
- 新增 `tests/r81-feedback.qa.browser.cjs` **1/1 通过**（Edge 158.0.4370.61/Playwright 1.65.1，390×844 手机视口，真实 FFmpeg 9.0.2 合成 320×240 H.264+AAC）：双语副本默认「关闭」、选「中文」仅 zh 轨 `showing` 且 cues 含中文、选「English」仅 en 轨 `showing` 且 cues 含英文、再选关闭两轨 `disabled`、离开重开恢复关闭；仅中文轨时 English 选项禁用且仅 1 个 track，仅英文轨时中文选项禁用；新归档 `subtitles: []` 显示「这份副本未取得中文或英文字幕。」无选择器且视频元数据/时长可读；历史无 `subtitles`/`audioLanguage` 副本无选择器、无误报未取得、可播放；`音频语言：…英语/中文` 标注正确；页面无错误、无横向滚动、所有网络请求仅同源且字幕轨为同页 `blob:`，零回源、暂存空。
- 开发 `archive.test.mjs` **55/55 通过**；既有 `platform.qa.test.mjs` **50/50 通过**（R81 平台/代理/元数据/限额回归未受本次改动破坏）。
- 全量 API **379 项：376 通过 / 0 失败 / 3 Linux R32 跳过**（334.25 s；读取 `tests/package.json` 同一 25 个文件，含 `r81-feedback.qa.test.mjs`；本机默认并发首次因系统可用内存不足在启动阶段退出未执行用例，随后以 `node --test --test-concurrency=2` 执行同一完整套件；一次并发运行期间误并行 `npm ci` 造成 3 项依赖缺失/EBUSY 失败，`npm ci` 完成后复跑为 0 失败，均非产品缺陷）。
- 全量浏览器 **62 项：62 通过 / 0 失败 / 0 跳过**（193.24 s；`npm --prefix tests run test:browser` 默认并发 4 在本机低内存下出现 Edge target crashed/`ERR_INSUFFICIENT_RESOURCES` 环境失败，改用同一浏览器套件文件清单 `--test-concurrency=1` 执行；含新增 `r81-feedback.qa.browser.cjs`）。
- 测试 SHA `97eda18` 干净 `pack:release`：1377 文件，packageSha256 `85082855d28121df7aacb0de1d14713984e57b0f990b338e8bc8c4bd0b2f3d19`，manifestSha256 `53c56110b85a2e043b7ad5f8da8d6bc028fc029044666c70fecad174fb06bc85`，revision `97eda188865b49f0dfbebceba50bc81fbc848156`，version `0.1.0`；`verify:release` **通过**（`sqlite=ok`、`vault=ok`、`playwright=R34 ok, R41 ok`；同一 package/manifest 摘要）。

### 家服隔离应用实站验收（真实补丁工具链、受限 mihomo、授权样例与专用 Cookie 只读注入）

- 环境：`home-server` Debian 13 x86_64，真实 `yt-dlp 2026.12.12`（`~/.local/share/shiji/tools/yt-dlp/2026.12.12-pr17826/yt-dlp`，由补丁源码目录、启动脚本与 `yt-dlp-ejs 0.9.0` 组成；`yt_dlp_ejs` 导入成功）、`ffmpeg/ffprobe N-130785-g19653953bc-20261225`、`node v24.23.0`；测试 SHA `97eda18` 已校验交付包解包到私有临时目录。仅使用隔离 Vault 与私有运行目录；仅应用启动时注入 `JOURNAL_YOUTUBE_COOKIES` 与 `JOURNAL_DOUYIN_COOKIES` 的专用文件绝对路径（QA 未读取/打印/复制/修改 Cookie 内容，产品按既有校验只读复制到任务私有目录并清理）、`JOURNAL_VIDEO_MIHOMO=1` 与工具路径；未访问 9090、未改现网/服务/生产库/网络/SSH/全局配置/工具目录/正式或候选配置；样例地址未写入仓库或回执。
- **补丁与隔离工具核对**：`deploy/yt-dlp-pr17826.patch` 仅 1 个 diff 头 `yt_dlp/extractor/tiktok.py`；家服安装的 `tiktok.py` 包含补丁全部 64 行新增内容（`_SEC_SALT`、`_REQUIRED_COOKIES`、`_get_ttwid`、`check_and_get_required_cookies`、`_get_uifid`、`_sign_query`、`x-secsdk-web-signature`、`_get_aweme_detail`、`Referer`），`yt-dlp --version` 输出 `2026.12.12`；旧 `2026.12.12/yt-dlp` 原样保留；`yt_dlp_ejs-0.9.0.dist-info` 存在；未新增运行时接口/依赖/配置。
- **YouTube 真实选档（元数据诊断）**：经产品 `createPlatformAdapter`（真实补丁 yt-dlp、受限代理、Cookie 临时副本）仅运行元数据（115 候选）：`metadataCalls=1`、`parseOk=true`、`hasCaptions=true`、`durationMs=1,692,000`、`formatCount=115`、22 个 AAC 音频候选。候选中 `140-drc` 为 `en-US`、`language_preference=10`、默认标记、27,391,440 B；`140-0` 为 `ar`、偏好 -1、27,392,825 B（旧按字节排序会先选它），其余为 bn/de-DE/es-US/fr-FR/hi/id/it/iw/ja/ko/ml/nl-NL/pa/pl/pt-BR/ru/ta/te/uk 与 `140-20` en-US；视频 720p 为 `136`（1280×720，101,461,747 B）。新选档结果 `136+140-drc`、`audioLanguage=en-US`、估算 128,853,187 B；同元数据以抖音平台选档为 `140-0` 且无 `audioLanguage`（抖音不参与语言排序）。该授权样例无中文音轨；英语/中文/默认/偏好回退及抖音对照由本机独立纯函数与子进程用例覆盖。
- **YouTube 应用全链路（授权公开作品）**：HTTP 提交回执 201，约 **194.7 s** 后 `saved`（kind=video，快照 `5a0c01ee-7442-48e9-a931-e8e9e19c89ef`）；成片 **129,245,967 B**、**1280×720**、H.264 + AAC 44.1 kHz 双声道、`durationMs=1,692,460`（ffprobe 1692.456 s）、SHA-256 `961c05780fafe646b2efcb783252f264c7c9e6d8bf5668b24181f21a7cb7f759`；`audioLanguage=en-US`；字幕 1 轨 English 自动 WebVTT（174,866 B，1148 cues，`WEBVTT`/时间轴有效，Latin，SHA-256 `6d8233dcfd05cafe02edc62105b31d0db50f7d68c373a3e2799a8b912d043b1d`）。原文/附言/链接保留、搜索可定位（`searchFound=true`、`storedTextMatches=true`、`storedTextHasLink=true`）。首次与重启（同隔离 Vault、`JOURNAL_YTDLP` 指向不存在路径、无 Cookie）各 **10/10** 校验：搜索定位、原文/链接、活动 saved、快照 ID 不变、元数据接口 200、完整 GET 字节与 SHA、HEAD 无体、首段 65,536 B 与末段 4 MiB Range 206、越界 416；重启后 SHA/大小/字幕摘要完全一致，暂存 0、快照数未增（3→3），零回源。真实 FFmpeg 解码 1 s 与片尾 1687.46 s 帧各 2,764,800 B 且 SHA 不同（`bf73fd43…`/`6d71dab4…`），片尾 3 s 音轨 PCM 96,000 B 非空。
- **YouTube 字幕多轨与平台限流核对**：同一授权样例 `--list-subs`（经产品适配器参数与 Cookie 临时副本、受限代理）显示仅有自动字幕（`Available automatic captions`），可用语言含 `zh-Hans`/`zh-Hant`/`en`/`en-orig`，无人工字幕。首次应用全链路字幕子进程遇到平台限流（6 行 ERROR、其中 2 行 429/Too Many Requests，stderr 无原文入库），仅产出 `media.en-orig.vtt`，产品按设计保存 English 单轨且视频正常可播（缺中文时界面禁用中文选项）；另一次独立产品适配器字幕路径（真实元数据、下载阶段以合成占位文件拦截、真实字幕命令/同一代理与 Cookie 副本）成功产出 `media.zh-Hant.vtt`（187,121 B，含汉字，映射为 `zh`，153,822 字符）与 `media.en-orig.vtt`（174,866 B），适配器返回 staged 且含 zh/en 两轨。说明平台返回多轨时产品可保存中英两轨；首轮完整应用副本因平台 429 得到单 English 轨，属于已约定的「字幕下载失败/单轨缺失仍可播放」范围。观察 O-R81-1：已保存副本的缺轨不会在之后自动补字幕（仅重新归档生成新快照可重取）。
- **抖音短链与作品页（真实补丁工具 + 受限代理 + 独立抖音 Cookie 只读副本）**：短链经产品 `resolveShortLinkUrl` 解析到作品页（主机 `www.douyin.com`、`/video/<数字>` 匹配，路径外查询参数不进入清单）。短链提交 201，约 **42.4 s** 保存快照 `fb09eebf-31a3-40fa-b60f-610953b21967`；作品页提交 201，约 **40.4 s** 保存快照 `1ad23194-e6fc-4249-9224-937d81cd4ae3`；两者均为 **29,417,719 B**、**1280×720**、H.264+AAC、`hasAudio=true`、`durationMs=402,890`、SHA-256 `a808b3addec948be254abd5e0f30ec0575cabbd95e915bb49dfcabcb59988ae5`，无 `audioLanguage`/`subtitles` 字段（抖音不参与语言与字幕）；各 10/10 校验通过（搜索定位、原文/链接、完整 GET/HEAD/首尾 Range/416），重启后短链副本 SHA/大小一致，暂存 0。
- **抖音失败原因、重启后重试与旧副本**：启动应用时把 `JOURNAL_DOUYIN_COOKIES` 指向 YouTube 专用文件（跨平台复用测试；QA 未读内容）：新短链提交 201，约 **1.02 s** 失败 `douyin_cookies_invalid`，文案「抖音专用 Cookie 文件不可用，请检查文件格式、域名和权限后重试。」，`canRetry=true`，无快照、暂存 0，原话/附言/原链接保留（`storedTextMatches=true`、`storedTextHasLink=true`、搜索定位为真），服务日志仅错误码；失败后旧 YouTube 副本元数据 200、HEAD 200、完整校验 10/10 且 SHA 与失败前一致。停止应用后以有效独立 Cookie 重启，对同一失败消息 `POST /api/messages/{id}/archive/retry` 返回 200，约 **42.8 s** 后保存新快照 `15c4902a-82e0-4bb5-9585-94cffe45e6f6`，成片 SHA/大小与原抖音成片一致且快照不同；重试后旧 YouTube 与旧抖音快照均 200/HEAD 200、暂存 0、快照数 5。（QA 探针首次误把 revision 转为数字导致 400，已改为字符串 revision 复测成功，非产品缺陷。）
- **抖音登录拒绝分支说明**：另用合成合法格式的 `.douyin.com` 文件（无真实凭据）注入 `JOURNAL_DOUYIN_COOKIES` 实测，补丁版工具自动生成所需 Cookie 后被平台接受并保存 29,417,719 B、同一 SHA 的快照 `d69d4e47-6386-4316-8c97-8c6cf5d9c995`（约 41.5 s），未触发平台拒绝；`douyin_login_required` 的分类、可重试语义、原因文案与不泄露由本机真实子进程假工具/归档全链路用例独立覆盖。未强行制造平台拒绝或绕过验证。
- **日志、清理与状态**：应用日志仅 ready（40 B）、stderr 0 行；日志与摘要 JSON 不含 Cookie 路径或样例地址（`cookie_path_leaked=no`、`target_url_leaked=no`）；服务无残留进程；家服私有目录已删除，`validation/` 仅保留原有 `code`/`tmp`；`current` 仍为 `e925c7a7c77335fe`，候选服务与 tailnet 服务 active，未改现网/候选/生产库/网络/SSH/全局/工具目录。

### 未测与下一步

- 家服无浏览器/手机真机，未操作手机外放/真实触摸切换字幕；本机 Edge 390×844 与真实 `local.mjs` 覆盖界面切换/禁用/历史副本/零回源，家服以 HTTP/FFmpeg 解码覆盖真实成片。H01 真机仍需用户复验。
- 授权 YouTube 样例无中文音轨；中文音轨优先、平台默认/偏好回退、抖音不参与语言排序由本机独立用例覆盖。完整应用实站首轮因平台 429 只保存 English 单轨；同一样例的产品字幕路径第二次实测保存 zh+en 两轨，未再重复整片下载以取得应用级双语副本。
- 抖音 `douyin_login_required` 的真实平台拒绝未在本轮触发（补丁工具自动生成所需 Cookie 后平台接受）；由确定性测试覆盖分类与文案。GitHub Actions 实际结果待推送后核验；3 个 Linux R32 用例在 Windows 跳过；未部署、未合并、未上线。
- 下一步：交送测方/Codex 复核新草稿 PR 与 GitHub Actions；保留现网与候选配置，不合并、不部署。
- 日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`，脱敏输出）：`qa-002-r81-full-api2.log`、`qa-002-r81-full-browser2.log`、`qa-002-r81-pack.log`、`qa-002-r81-live-run.log`、`qa-002-home-evidence-r81/`（live 摘要、meta-diag、subs-diag、subs-avail、verify JSON）。

### R81 Linux CI 夹具修复复验 · 2026-12-28（本机定向 PASS；首轮 CI 失败均为 QA 夹具/钩子根因，非产品缺陷；新 Actions 待核）

- 背景：产品未变 `e709a7c23bb4223ed37171d3fac842c82f977709`（QA 回执 `70a313e`）。首轮 Actions `52111730275`（head `70a313e6a69088defbb9b0bf329d70d48fa88bfb`）：`static-quality` success；`api-linux` 5 个失败计数（`r81-feedback.qa.test.mjs` 的「双轨」「同配置下 YouTube 与抖音各用各的只读副本」「元数据/下载阶段登录要求与损坏 Cookie 分类」3 个子用例及 2 个父项）均因 `writeCookie` 以默认 0644 创建合成 Cookie，Linux 上被产品既有 POSIX 权限检查（仅属主、`mode & 0o077 === 0`）正确拒绝为 `youtube_cookies_invalid`/`douyin_cookies_invalid`；产品实现无误。`browser` 20 分钟超时 cancelled：`r81-feedback.qa.browser.cjs` 的 `before`/`after` 钩子未按 `ffmpegPath` 守卫，Linux runner 无 FFmpeg 时测试未注册但钩子仍启动 Chromium/清理不闭合；本地无 ffmpeg 直接运行该文件复现超过 15 s 不退出，守卫后 0.44 s 正常退出（有 FFmpeg 时用例照常执行）。
- QA 修复（仅测试，2 文件 +13/-6）：`tests/r81-feedback.qa.test.mjs` 的 `writeCookie` 改为 `writeFile(..., { encoding: "utf8", mode: 0o600 })` + POSIX `chmod`；保留产品权限检查并新增仅 POSIX 的 0644 过宽权限负例（`douyin_cookies_invalid`、0 工具调用）及临时 Cookie 副本 mode=0600 断言；`tests/r81-feedback.qa.browser.cjs` 将 `before`/`after` 置于 `if (ffmpegPath)` 守卫内，未放宽/跳过任何已注册用例断言。测试提交 **`357b77ca32b791068919246cf6185b254a2ff18e`**；本回执单独提交。
- 本机定向验证（测试 SHA 357b77c）：`node --test tests/r81-feedback.qa.test.mjs` **17/17 通过**（4.28 s）；无 FFmpeg 运行 `node --test tests/r81-feedback.qa.browser.cjs` **440 ms 正常退出**；设置 FFmpeg 9.0.2 后该浏览器用例 **1/1 通过**（7.34 s）；`npm run verify:quick`、`npm run lint` 退出 0。
- 修复后 CI：Actions **`52191992489`**（head **`357b77ca32b791068919246cf6185b254a2ff18e`**）结论 **success**：`static-quality` success（12 s）；`api-linux` success（3m21s，**374/374 通过 / 0 失败 / 0 跳过**，含新增 R81 17 项与 Linux R32 三项；Linux runner 无 FFmpeg，真实 FFmpeg 用例未注册故总数低于本机）；`browser` success（1m29s，**58/58 通过 / 0 失败 / 0 跳过**，54.50 s；Linux runner 无 FFmpeg，真实媒体用例未注册，`r81-feedback.qa.browser.cjs` 0.53 s 文件级通过）。首轮失败记录保留为历史，不作为当前结论。
- 范围：未改产品代码、需求、ARCH/CI/依赖、正式/候选配置或其他文件；未合并、未部署、未上线；草稿 PR #22 更新至测试 SHA 357b77c 与修复回执。
- 日志（`C:/Users/Lenovo/AppData/Local/Temp/opencode/`，脱敏）：首轮失败 `qa-002-r81-ci-api-fail.log`、`qa-002-r81-ci-browser.log`；修复后 CI `qa-002-r81-ci2-api-linux.log`、`qa-002-r81-ci2-browser.log`；本地复现/定向 `qa-002-r81-browser-noffmpeg.out` 等。
