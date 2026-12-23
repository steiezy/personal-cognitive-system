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
