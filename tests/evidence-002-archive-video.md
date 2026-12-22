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
