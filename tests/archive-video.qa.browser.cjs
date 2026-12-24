const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { runCleanups, stopService } = require("./helpers/browser-cleanup.cjs");
const { createServiceEnv } = require("./helpers/service-env.cjs");

const project = path.resolve(__dirname, "..");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
  "base64"
);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function resolveFfmpegSync() {
  const candidates = [];
  if (typeof process.env.JOURNAL_FFMPEG === "string" && process.env.JOURNAL_FFMPEG.trim()) {
    candidates.push(process.env.JOURNAL_FFMPEG.trim());
  }
  if (!candidates.includes("ffmpeg")) candidates.push("ffmpeg");
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["-version"], { encoding: "utf8", timeout: 8000, windowsHide: true });
    if (result.status === 0 && /ffmpeg version/iu.test(result.stdout || "")) return candidate;
  }
  return null;
}

const ffmpegPath = resolveFfmpegSync();
let browser;
let rootDir;
let openVaultModule;
let validateVideoFileModule;
let fixtureHelpers;
let fixtures;

async function waitForReady(child, stderrRef, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Service failed to start.\n" + stderrRef.value)), timeout);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Service exited with status " + code + ".\n" + stderrRef.value));
    });
  });
}

async function newCallsFile(tag) {
  const file = path.join(rootDir, `calls-${tag}-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "", "utf8");
  return file;
}

async function readCalls(file) {
  const text = await readFile(file, "utf8");
  return text.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
}

function countCalls(calls, kind, url) {
  return calls.filter(call => call.kind === kind && call.url === url).length;
}

async function startHarness(t, vaultDir, mode, callsFile, tag) {
  const stderrRef = { value: "" };
  const overrides = {
    QA_CALLS_FILE: callsFile,
    ...(ffmpegPath ? { JOURNAL_FFMPEG: ffmpegPath } : {}),
    ...(fixtures ? { QA_VIDEO_DIR: fixtures.dir } : {})
  };
  const child = spawn(process.execPath, [path.join(project, "tests", "helpers", "archive-qa-server.mjs"), vaultDir, mode], {
    cwd: project,
    env: createServiceEnv(overrides),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const base = await waitForReady(child, stderrRef);
  t.after(() => stopService(child, "archive-video.qa.browser " + tag).catch(() => {}));
  return { child, base, stderr: stderrRef };
}

async function startLocalService(t, cwd, overrides, tag) {
  const stderrRef = { value: "" };
  const child = spawn(process.execPath, ["local.mjs"], {
    cwd,
    env: createServiceEnv({ PORT: "0", ...overrides }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const base = await waitForReady(child, stderrRef);
  t.after(() => stopService(child, "archive-video.qa.browser " + tag).catch(() => {}));
  return { child, base, stderr: stderrRef };
}

async function newVault(t, prefix = "vault-") {
  const dir = await mkdtemp(path.join(rootDir, prefix));
  await openVaultModule(dir);
  return { dir };
}

async function openPage(t, base, { width, height, mobile }) {
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: Boolean(mobile), hasTouch: Boolean(mobile)
  });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(12000);
  const errors = [];
  const requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(request.url()));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(base);
  assert.equal(response?.status(), 200);
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
  return { context, page, requests, errors, base };
}

function articleWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function sendText(page, text) {
  const box = page.getByRole("textbox", { name: "消息内容" });
  await box.fill(text);
  const [response] = await Promise.all([
    page.waitForResponse(item => item.url().endsWith("/api/messages") && item.request().method() === "POST"),
    page.getByRole("button", { name: "发送", exact: true }).click()
  ]);
  const payload = await response.json();
  assert.equal(response.status(), 201, JSON.stringify(payload));
  const article = articleWith(page, text);
  await article.waitFor();
  return { id: payload.message.id, payload, article, status: response.status() };
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

async function backToChat(page) {
  await page.getByRole("link", { name: "返回原来的记录" }).click();
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
}

function snapshotIdFromHref(href) {
  return new URLSearchParams(href.slice(href.indexOf("?") + 1)).get("id");
}

async function waitRowState(row, state, options = {}) {
  await row.locator(`.archive-state-${state}`).waitFor(options);
}

async function searchAndLocate(page, query, caption) {
  await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
  await page.getByRole("searchbox", { name: "搜索聊天" }).fill(query);
  await page.getByRole("button", { name: "查找" }).tap();
  const result = articleWith(page, caption);
  await result.waitFor();
  await result.getByRole("link", { name: "定位到这条消息" }).tap();
  const located = articleWith(page, caption);
  await located.getByText("已定位", { exact: true }).waitFor();
  return located;
}

async function inspectVideo(page, seekTimes) {
  const video = page.locator("video.archive-video");
  await video.waitFor();
  const attrs = {
    controls: await video.getAttribute("controls"),
    playsinline: await video.getAttribute("playsinline"),
    preload: await video.getAttribute("preload"),
    src: await video.getAttribute("src")
  };
  const info = await video.evaluate(async (element, times) => {
    if (!(element.readyState >= 1)) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("metadata timeout")), 8000);
        element.addEventListener("loadedmetadata", () => { clearTimeout(timer); resolve(); }, { once: true });
        element.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("video error " + (element.error?.code ?? "unknown")));
        }, { once: true });
      });
    }
    const frames = [];
    for (const time of times) {
      element.currentTime = time;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("seek timeout " + time)), 7000);
        const onSeeked = () => { clearTimeout(timer); element.removeEventListener("seeked", onSeeked); resolve(); };
        element.addEventListener("seeked", onSeeked);
      });
      const canvas = document.createElement("canvas");
      canvas.width = element.videoWidth;
      canvas.height = element.videoHeight;
      const context = canvas.getContext("2d");
      context.drawImage(element, 0, 0, canvas.width, canvas.height);
      const pixel = context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
      frames.push({ time: element.currentTime, r: pixel[0], g: pixel[1], b: pixel[2] });
    }
    return {
      width: element.videoWidth,
      height: element.videoHeight,
      duration: element.duration,
      readyState: element.readyState,
      error: element.error ? element.error.code : null,
      frames
    };
  }, seekTimes);
  return { attrs, info };
}

function assertRed(frame) {
  assert.ok(frame.r > 150 && frame.g < 100 && frame.b < 100, "前段应为红色画面: " + JSON.stringify(frame));
}

function assertBlue(frame) {
  assert.ok(frame.b > 150 && frame.r < 100 && frame.g < 100, "后段应为蓝色画面: " + JSON.stringify(frame));
}

async function fetchServedVideo(base, snapshotId, headers = {}) {
  const response = await fetch(base + "/api/archives/" + snapshotId + "/video", { headers });
  return { response, body: Buffer.from(await response.arrayBuffer()) };
}

async function listReleaseFiles(dir, prefix = "") {
  const rows = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) rows.push(...await listReleaseFiles(path.join(dir, entry.name), relative));
    else rows.push(relative);
  }
  return rows;
}

before(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "shiji-video-qa-browser-"));
  ({ openVault: openVaultModule } = await import(pathToFileURL(path.join(project, "vault.mjs")).href));
  ({ validateVideoFile: validateVideoFileModule } = await import(pathToFileURL(path.join(project, "archive-video.mjs")).href));
  if (ffmpegPath) {
    fixtureHelpers = await import(pathToFileURL(path.join(project, "tests", "helpers", "archive-qa-video.mjs")).href);
    fixtures = await fixtureHelpers.generateVideoFixtures(ffmpegPath, path.join(rootDir, "fixtures"));
  }
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  await runCleanups([
    () => browser?.close(),
    () => rootDir && rm(rootDir, { recursive: true, force: true, maxRetries: 5 })
  ]);
});

test("R76/R79 SQLite 模式无归档能力：视频端点 404 且不泄露类型/长度，不创建归档目录", async t => {
  const dataDir = path.join(rootDir, "sqlite-video-data");
  await mkdir(dataDir, { recursive: true });
  const service = await startLocalService(t, project, { JOURNAL_DATA: dataDir }, "sqlite-video");
  const session = await openPage(t, service.base, { width: 390, height: 844, mobile: true });
  await sendText(session.page, "SQLite 视频链接 https://media.qatopic.dev/video/av.mp4");
  assert.equal(await session.page.locator(".message-archive").count(), 0);
  assert.equal(await session.page.locator("video").count(), 0);
  const listed = await (await session.page.request.get(service.base + "/api/messages")).json();
  assert.equal(listed.capabilities.archive, false);
  const snapshotId = crypto.randomUUID();
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(service.base + `/api/archives/${snapshotId}/video`, {
      method, headers: { range: "bytes=0-15" }
    });
    assert.equal(response.status, 404, "SQLite 视频端点 " + method);
    assert.equal(Boolean(response.headers.get("content-type")?.startsWith("video/")), false);
    assert.equal(response.headers.get("accept-ranges"), null);
    assert.equal(response.headers.get("content-range"), null);
    const body = Buffer.from(await response.arrayBuffer());
    if (method === "HEAD") assert.equal(body.length, 0);
    else assert.equal(body.subarray(0, 4).toString("latin1") === "ftyp", false);
  }
  assert.ok((await readdir(dataDir)).includes("journal.sqlite"));
  assert.equal((await readdir(dataDir)).includes("archives"), false);
  assert.equal(session.requests.some(url => !url.startsWith(service.base)), false);
});

if (ffmpegPath) {
  test("R78/R76/R79 音画与无音轨视频：保存摘要、断源重启后全新会话从搜索进入原消息，实际解码音画、拖动画面变化、无音轨标记与零回源", async t => {
    const avUrl = "https://media.qatopic.dev/video/av.mp4";
    const noAudioUrl = "https://media.qatopic.dev/video/noaudio.mp4";
    const avCaption = "音画视频附言 合成样例";
    const noAudioCaption = "无音轨视频附言 合成样例";
    const callsFile = await newCallsFile("playback");
    const vault = await newVault(t);
    const mock = await startHarness(t, vault.dir, "mock", callsFile, "playback-mock");
    const phone = await openPage(t, mock.base, { width: 390, height: 844, mobile: true });

    const av = await sendText(phone.page, `${avCaption} ${avUrl}`);
    const avRow = av.article.locator(".archive-link").first();
    await waitRowState(avRow, "saved", { timeout: 12000 });
    assert.equal(await av.article.getByRole("link", { name: avUrl, exact: true }).getAttribute("href"), avUrl);
    assert.equal(await av.article.locator(".message-text").textContent(), `${avCaption} ${avUrl}`);
    assert.match(await avRow.locator(".archive-state").textContent(), /已保存服务器副本 · 保存于/u);
    assert.equal((await avRow.locator(".archive-state").textContent()).includes("无音轨"), false);
    assert.equal(await avRow.locator(".archive-video-meta").textContent(), "320×240 · 00:03 · 含原声");
    assert.equal(await avRow.getByRole("link", { name: "播放服务器副本" }).count(), 1);
    assert.equal(await phone.page.locator("video").count(), 0, "消息列表不得创建 video 元素");
    const avHref = await avRow.getByRole("link", { name: "播放服务器副本" }).getAttribute("href");
    const avSnapshotId = snapshotIdFromHref(avHref);
    assert.match(avSnapshotId, /^[0-9a-f-]{36}$/u);

    const noAudio = await sendText(phone.page, `${noAudioCaption} ${noAudioUrl}`);
    const noAudioRow = noAudio.article.locator(".archive-link").first();
    await waitRowState(noAudioRow, "saved", { timeout: 12000 });
    assert.match(await noAudioRow.locator(".archive-state").textContent(), /已保存服务器副本 · 保存于/u);
    assert.ok((await noAudioRow.locator(".archive-state").textContent()).includes("无音轨"));
    assert.equal(await noAudioRow.locator(".archive-video-meta").textContent(), "320×240 · 00:03 · 无音轨");
    assert.equal(await noAudioRow.getByRole("link", { name: "播放服务器副本" }).count(), 1);
    const noAudioHref = await noAudioRow.getByRole("link", { name: "播放服务器副本" }).getAttribute("href");
    const noAudioSnapshotId = snapshotIdFromHref(noAudioHref);
    await noHorizontalScroll(phone.page);

    // 原文件摘要与清单一致。
    const avManifestRaw = await readFile(path.join(vault.dir, "archives", "snapshots", avSnapshotId, "manifest.json"), "utf8");
    const noAudioManifestRaw = await readFile(path.join(vault.dir, "archives", "snapshots", noAudioSnapshotId, "manifest.json"), "utf8");
    const avManifest = JSON.parse(avManifestRaw);
    const noAudioManifest = JSON.parse(noAudioManifestRaw);
    assert.equal(avManifest.kind, "video");
    assert.equal(avManifest.video.sha256, fixtures.av.sha256);
    assert.equal(avManifest.video.size, fixtures.av.size);
    assert.equal(avManifest.video.hasAudio, true);
    assert.equal(avManifest.video.audioCodec, "aac");
    assert.equal(noAudioManifest.kind, "video");
    assert.equal(noAudioManifest.video.sha256, fixtures.noaudio.sha256);
    assert.equal(noAudioManifest.video.size, fixtures.noaudio.size);
    assert.equal(noAudioManifest.video.hasAudio, false);
    assert.equal(noAudioManifest.video.audioCodec, null);
    assert.equal(/token=|secret|#frag/u.test(avManifestRaw + noAudioManifestRaw), false);
    assert.deepEqual(await readFile(path.join(vault.dir, "archives", "snapshots", avSnapshotId, fixtures.av.sha256 + ".mp4")), fixtures.av.body);
    assert.deepEqual(await readFile(path.join(vault.dir, "archives", "snapshots", noAudioSnapshotId, fixtures.noaudio.sha256 + ".mp4")), fixtures.noaudio.body);
    // 双队列下每次抓取经历识别与交接/正式取回两个阶段日志（空闲复用同一 HTTP 响应，发布次数各 1）。两次消息串行，视频队列空闲，故各 2 个阶段。
    let calls = await readCalls(callsFile);
    assert.equal(countCalls(calls, "article", avUrl), 2);
    assert.equal(countCalls(calls, "article", noAudioUrl), 2);
    assert.equal((await readdir(path.join(vault.dir, "archives", "staging"))).length, 0);

    // 原站断开并重启服务，使用全新浏览器会话从搜索进入原消息并播放。
    await stopService(mock.child, "archive-video.qa.browser playback-mock");
    const offlineCallsFile = await newCallsFile("playback-offline");
    const offline = await startHarness(t, vault.dir, "offline", offlineCallsFile, "playback-offline");
    const fresh = await openPage(t, offline.base, { width: 390, height: 844, mobile: true });
    const locatedAv = await searchAndLocate(fresh.page, "音画视频附言", `${avCaption} ${avUrl}`);
    const locatedAvRow = locatedAv.locator(".archive-link").first();
    await waitRowState(locatedAvRow, "saved", { timeout: 8000 });
    assert.equal(await locatedAv.getByRole("link", { name: avUrl, exact: true }).getAttribute("href"), avUrl);
    await locatedAvRow.getByRole("link", { name: "播放服务器副本" }).tap();
    await fresh.page.locator(".archive-snapshot-title").filter({ hasText: "av.mp4" }).waitFor();
    const avMetaText = await fresh.page.locator(".archive-snapshot-meta").textContent();
    assert.ok(avMetaText.includes("服务器副本 · 保存于"), avMetaText);
    assert.ok(avMetaText.includes("视频"), avMetaText);
    assert.ok(avMetaText.includes("320×240") && avMetaText.includes("00:03") && avMetaText.includes("含原声"), avMetaText);
    assert.equal(await fresh.page.locator(".archive-snapshot-source").textContent(), "https://media.qatopic.dev/video/av.mp4");
    const avPlay = await inspectVideo(fresh.page, [0.15, 2.2]);
    assert.equal(avPlay.attrs.controls, "");
    assert.equal(avPlay.attrs.playsinline, "");
    assert.equal(avPlay.attrs.preload, "metadata");
    assert.equal(avPlay.attrs.src, "/api/archives/" + avSnapshotId + "/video");
    assert.equal(new URL(avPlay.attrs.src, fresh.base + "/").origin, new URL(fresh.base).origin);
    assert.equal(avPlay.info.error, null);
    assert.equal(avPlay.info.width, 320);
    assert.equal(avPlay.info.height, 240);
    assert.ok(Math.abs(avPlay.info.duration - 3) < 0.35, "duration=" + avPlay.info.duration);
    assertRed(avPlay.info.frames[0]);
    assertBlue(avPlay.info.frames[1]);
    assert.ok(avPlay.info.frames[1].time >= 2.1, "拖动后播放位置应前进: " + avPlay.info.frames[1].time);
    assert.notDeepEqual(
      [avPlay.info.frames[0].r, avPlay.info.frames[0].g, avPlay.info.frames[0].b],
      [avPlay.info.frames[1].r, avPlay.info.frames[1].g, avPlay.info.frames[1].b]
    );
    assert.equal(await fresh.page.locator(".archive-video-status").textContent(), "");
    await noHorizontalScroll(fresh.page);

    // 同源服务器副本字节即原文件；独立 FFmpeg 解码 HTTP 字节确认音画均存在。
    const servedAv = await fetchServedVideo(offline.base, avSnapshotId);
    assert.equal(servedAv.response.status, 200);
    assert.equal(servedAv.response.headers.get("content-type"), "video/mp4");
    assert.deepEqual(servedAv.body, fixtures.av.body);
    const servedAvPath = path.join(rootDir, "served-av.mp4");
    await writeFile(servedAvPath, servedAv.body);
    const probedAv = await validateVideoFileModule(servedAvPath, { ffmpegPath });
    assert.equal(probedAv.hasAudio, true);
    assert.equal(probedAv.audioCodec, "aac");
    const audioEvidence = await fixtureHelpers.inspectDecodedAv(ffmpegPath, servedAvPath);
    assert.ok(audioEvidence.rms > 0.02, "rms=" + audioEvidence.rms);
    assert.ok(audioEvidence.approxHz > 380 && audioEvidence.approxHz < 500, "Hz=" + audioEvidence.approxHz);
    assertRed(audioEvidence.first);
    assertBlue(audioEvidence.second);

    await backToChat(fresh.page);
    const locatedNoAudio = await searchAndLocate(fresh.page, "无音轨视频附言", `${noAudioCaption} ${noAudioUrl}`);
    const locatedNoAudioRow = locatedNoAudio.locator(".archive-link").first();
    await waitRowState(locatedNoAudioRow, "saved", { timeout: 8000 });
    assert.equal(await locatedNoAudioRow.locator(".archive-video-meta").textContent(), "320×240 · 00:03 · 无音轨");
    await locatedNoAudioRow.getByRole("link", { name: "播放服务器副本" }).tap();
    await fresh.page.locator(".archive-snapshot-title").filter({ hasText: "noaudio.mp4" }).waitFor();
    const noAudioMetaText = await fresh.page.locator(".archive-snapshot-meta").textContent();
    assert.ok(noAudioMetaText.includes("无音轨"), noAudioMetaText);
    assert.equal(noAudioMetaText.includes("含原声"), false, noAudioMetaText);
    const noAudioPlay = await inspectVideo(fresh.page, [0.15, 2.2]);
    assert.equal(noAudioPlay.attrs.src, "/api/archives/" + noAudioSnapshotId + "/video");
    assert.equal(noAudioPlay.info.error, null);
    assert.equal(noAudioPlay.info.width, 320);
    assert.equal(noAudioPlay.info.height, 240);
    assertRed(noAudioPlay.info.frames[0]);
    assertBlue(noAudioPlay.info.frames[1]);
    const servedNoAudio = await fetchServedVideo(offline.base, noAudioSnapshotId);
    assert.equal(servedNoAudio.response.status, 200);
    assert.deepEqual(servedNoAudio.body, fixtures.noaudio.body);
    const servedNoAudioPath = path.join(rootDir, "served-noaudio.mp4");
    await writeFile(servedNoAudioPath, servedNoAudio.body);
    const probedNoAudio = await validateVideoFileModule(servedNoAudioPath, { ffmpegPath });
    assert.equal(probedNoAudio.hasAudio, false);
    assert.equal(probedNoAudio.audioCodec, null);
    await noHorizontalScroll(fresh.page);

    // 全新会话从搜索到播放全程只请求拾记本机同源地址，未回源。
    assert.equal(fresh.requests.some(url => !url.startsWith(offline.base)), false,
      "存在非同源请求: " + JSON.stringify(fresh.requests.filter(url => !url.startsWith(offline.base)).slice(0, 5)));
    assert.equal(fresh.requests.some(url => url.includes("qatopic.dev")), false);
    await sleep(80);
    const offlineCalls = await readCalls(offlineCallsFile);
    assert.equal(offlineCalls.filter(call => call.kind === "article" || call.kind === "image").length, 0,
      "离线读取已有副本不得尝试抓取原站");
  });

  test("R78/R72/R75/R79 混发慢视频/文章/书签不阻塞分类与展示；失败视频不误报成功、单条重试只重抓目标并成功播放", async t => {
    const vault = await newVault(t);
    const callsFile = await newCallsFile("mixed-retry");
    const mock = await startHarness(t, vault.dir, "mock", callsFile, "mixed-retry");
    const { page, requests } = await openPage(t, mock.base, { width: 390, height: 844, mobile: true });

    const slowVideoUrl = "https://media.qatopic.dev/video/slow.mp4";
    const articleUrl = "https://tutorial.qatopic.dev/learn/guide";
    const bookmarkUrl = "https://site.qatopic.dev/";
    const mixedText = `慢混发视频 ${slowVideoUrl} 教程 ${articleUrl} 首页 ${bookmarkUrl}`;
    const started = Date.now();
    const box = page.getByRole("textbox", { name: "消息内容" });
    await box.fill(mixedText);
    const [postResponse] = await Promise.all([
      page.waitForResponse(item => item.url().endsWith("/api/messages") && item.request().method() === "POST"),
      page.getByRole("button", { name: "发送", exact: true }).click()
    ]);
    const receiptMs = Date.now() - started;
    const postBody = await postResponse.json();
    assert.equal(postResponse.status(), 201, JSON.stringify(postBody));
    assert.ok(receiptMs < 1500, "慢视频时消息回执应立即返回: " + receiptMs + "ms");
    const mixedArticle = articleWith(page, mixedText);
    await mixedArticle.waitFor();
    const panel = mixedArticle.locator(".message-archive");
    const videoRow = panel.locator(".archive-link").filter({ hasText: slowVideoUrl });
    const articleRow = panel.locator(".archive-link").filter({ hasText: articleUrl });
    const bookmarkRow = panel.locator(".archive-link").filter({ hasText: bookmarkUrl });
    await waitRowState(articleRow, "saved", { timeout: 8000 });
    await waitRowState(bookmarkRow, "bookmark", { timeout: 8000 });
    assert.equal(await videoRow.locator(".archive-state-saved").count(), 0,
      "文章与书签先完成时，慢视频应仍在等待/转存中而非已保存");
    await waitRowState(videoRow, "saved", { timeout: 12000 });
    assert.equal(await videoRow.locator(".archive-video-meta").textContent(), "320×240 · 00:03 · 含原声");
    assert.equal(await bookmarkRow.locator(".archive-state").textContent(), "已收藏");
    // 阶段日志各 2 次（识别 + 交接/正式取回）；每条链接只发布 1 次（视频快照/文章快照/书签各 1）。
    let calls = await readCalls(callsFile);
    assert.equal(countCalls(calls, "article", slowVideoUrl), 2);
    assert.equal(countCalls(calls, "article", articleUrl), 2);
    assert.equal(countCalls(calls, "article", bookmarkUrl), 2);
    assert.equal((await readdir(path.join(vault.dir, "archives", "staging"))).length, 0);

    // 失败视频：原因明确、不显示播放入口、原话和链接保留。
    const flakyUrl = "https://media.qatopic.dev/video/flaky.mp4";
    const flakyText = `可重试视频 ${flakyUrl}`;
    const flaky = await sendText(page, flakyText);
    const flakyRow = flaky.article.locator(".archive-link").first();
    await waitRowState(flakyRow, "failed", { timeout: 12000 });
    const failedState = await flakyRow.locator(".archive-state").textContent();
    assert.ok(failedState.includes("视频文件不完整或无法解码，未保存服务器副本。"), failedState);
    assert.equal(await flakyRow.getByRole("link", { name: "播放服务器副本" }).count(), 0);
    assert.equal(await flakyRow.getByRole("button", { name: "重试", exact: true }).count(), 1);
    assert.equal(await flaky.article.locator(".message-text").textContent(), flakyText);
    assert.equal(await flaky.article.getByRole("link", { name: flakyUrl, exact: true }).getAttribute("href"), flakyUrl);
    calls = await readCalls(callsFile);
    assert.equal(countCalls(calls, "article", flakyUrl), 2);
    const slowHrefBefore = await videoRow.getByRole("link", { name: "播放服务器副本" }).getAttribute("href");

    // 界面单条重试：只提交 revision/linkIndex，只重抓失败链接，其他行不变。
    const retryRequestPromise = page.waitForRequest(item => item.url().includes("/archive/retry"));
    const retryResponsePromise = page.waitForResponse(item => item.url().includes("/archive/retry"));
    await flakyRow.getByRole("button", { name: "重试", exact: true }).tap();
    const retryPayload = JSON.parse((await retryRequestPromise).postData() || "{}");
    const retryResponse = await retryResponsePromise;
    assert.equal(retryResponse.status(), 200);
    assert.deepEqual(Object.keys(retryPayload).sort(), ["linkIndex", "revision"]);
    assert.equal(retryPayload.linkIndex, 0);
    await waitRowState(flakyRow, "saved", { timeout: 12000 });
    calls = await readCalls(callsFile);
    assert.equal(countCalls(calls, "article", flakyUrl), 4, "重试仅目标新增一次识别+交接阶段（原 2 + 重试 2）");
    assert.equal(countCalls(calls, "article", slowVideoUrl), 2);
    assert.equal(countCalls(calls, "article", articleUrl), 2);
    assert.equal(countCalls(calls, "article", bookmarkUrl), 2);
    assert.equal(await flakyRow.locator(".archive-video-meta").textContent(), "160×120 · 00:01 · 含原声");
    assert.equal(await videoRow.getByRole("link", { name: "播放服务器副本" }).getAttribute("href"), slowHrefBefore);
    const flakyHref = await flakyRow.getByRole("link", { name: "播放服务器副本" }).getAttribute("href");
    const flakySnapshotId = snapshotIdFromHref(flakyHref);

    await flakyRow.getByRole("link", { name: "播放服务器副本" }).tap();
    await page.locator(".archive-snapshot-title").filter({ hasText: "flaky.mp4" }).waitFor();
    const flakyPlay = await inspectVideo(page, [0.2, 0.75]);
    assert.equal(flakyPlay.info.error, null);
    assert.equal(flakyPlay.info.width, 160);
    assert.equal(flakyPlay.info.height, 120);
    assert.ok(Math.abs(flakyPlay.info.duration - 1) < 0.35, "duration=" + flakyPlay.info.duration);
    assert.ok(flakyPlay.info.frames[1].time >= 0.7);
    const servedFlaky = await fetchServedVideo(mock.base, flakySnapshotId);
    assert.equal(servedFlaky.response.status, 200);
    assert.deepEqual(servedFlaky.body, fixtures.alt.body);
    const servedFlakyPath = path.join(rootDir, "served-alt.mp4");
    await writeFile(servedFlakyPath, servedFlaky.body);
    const probedFlaky = await validateVideoFileModule(servedFlakyPath, { ffmpegPath });
    assert.equal(probedFlaky.hasAudio, true);
    assert.equal(probedFlaky.width, 160);
    assert.equal(probedFlaky.height, 120);
    await backToChat(page);

    // 混发文章快照仍可在回归路径打开本地图文。
    const locatedMixed = articleWith(page, mixedText);
    await locatedMixed.waitFor();
    await locatedMixed.locator(".archive-link").filter({ hasText: articleUrl })
      .getByRole("link", { name: "打开本地正文" }).tap();
    await page.locator(".archive-snapshot-title").filter({ hasText: "合成教程：从零开始" }).waitFor();
    assert.ok((await page.locator(".archive-snapshot-body").textContent()).includes("组件拆分和状态组织"));
    await backToChat(page);
    await noHorizontalScroll(page);
    assert.equal(requests.some(url => !url.startsWith(mock.base)), false);
    assert.equal(requests.some(url => url.includes("qatopic.dev")), false);
  });

  test("R80 隔离备份复制到新目录，用交付包断源播放视频并打开第一包图文；交付包清单含校验模块且不含媒体/本机工具路径", async t => {
    const videoCaption = "交付包备份视频附言";
    const articleCaption = "交付包备份文章附言";
    const videoUrl = "https://media.qatopic.dev/video/av.mp4";
    const articleUrl = "https://blog.qatopic.dev/saved";
    const callsFile = await newCallsFile("release-seed");
    const vault = await newVault(t, "release-source-vault-");
    const mock = await startHarness(t, vault.dir, "mock", callsFile, "release-seed");
    const phone = await openPage(t, mock.base, { width: 390, height: 844, mobile: true });
    const videoMessage = await sendText(phone.page, `${videoCaption} ${videoUrl}`);
    const videoRow = videoMessage.article.locator(".archive-link").first();
    await waitRowState(videoRow, "saved", { timeout: 12000 });
    const snapshotId = snapshotIdFromHref(await videoRow.getByRole("link", { name: "播放服务器副本" }).getAttribute("href"));
    const articleMessage = await sendText(phone.page, `${articleCaption} ${articleUrl}`);
    const articleRow = articleMessage.article.locator(".archive-link").first();
    await waitRowState(articleRow, "saved", { timeout: 8000 });
    const articleSnapshotId = snapshotIdFromHref(await articleRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href"));
    await stopService(mock.child, "archive-video.qa.browser release-seed");

    // 隔离备份：停服复制整个 Vault 到另一个目录，原目录保持不变。
    const backupDir = path.join(rootDir, "release-backup-vault");
    await cp(vault.dir, backupDir, { recursive: true });
    const originalManifest = await readFile(path.join(vault.dir, "archives", "snapshots", snapshotId, "manifest.json"), "utf8");
    const backupManifest = await readFile(path.join(backupDir, "archives", "snapshots", snapshotId, "manifest.json"), "utf8");
    assert.equal(backupManifest, originalManifest);

    // 使用已解包的交付包目录；未提供时从当前干净提交打包并解包。
    let releaseDir = process.env.QA_VIDEO_RELEASE_DIR;
    if (!releaseDir) {
      const releasePackage = await import(pathToFileURL(path.join(project, "scripts", "release-package.mjs")).href);
      const releaseArchive = await import(pathToFileURL(path.join(project, "scripts", "release-archive.mjs")).href);
      const releaseRuntime = await import(pathToFileURL(path.join(project, "scripts", "release-runtime.mjs")).href);
      const output = path.join(rootDir, `release-${crypto.randomUUID()}.tar.gz`);
      await releasePackage.packRelease({ root: project, output });
      const entries = releaseArchive.readTarGz(await readFile(output));
      releaseDir = path.join(rootDir, `release-unpacked-${crypto.randomUUID()}`);
      await releaseRuntime.extractReleaseEntries(entries, releaseDir);
    }
    const releaseFiles = await listReleaseFiles(releaseDir);
    assert.ok(releaseFiles.includes("archive-video.mjs"), "交付包必须包含 archive-video.mjs");
    assert.ok(releaseFiles.includes("RELEASE-MANIFEST.json"), "交付包必须包含清单");
    const releaseManifestText = await readFile(path.join(releaseDir, "RELEASE-MANIFEST.json"), "utf8");
    assert.ok(releaseManifestText.includes("archive-video.mjs"), "发布清单应列出 archive-video.mjs");
    const mediaPattern = /\.(?:mp4|m4a|mov|webm|mkv|avi|mp3|wav|aac|m3u8|mpd)$/iu;
    assert.deepEqual(releaseFiles.filter(name => mediaPattern.test(name)), [], "交付包不得包含媒体文件");
    const escapedFfmpeg = ffmpegPath.replaceAll("\\", "/");
    if (escapedFfmpeg) {
      for (const relative of releaseFiles) {
        const content = await readFile(path.join(releaseDir, ...relative.split("/")));
        const text = content.toString("latin1");
        assert.equal(text.includes("imageio_ffmpeg"), false, "交付包不得含本机 FFmpeg 路径: " + relative);
        assert.equal(text.includes("AppData/Roaming/Python"), false, "交付包不得含本机工具路径: " + relative);
        assert.equal(text.includes(escapedFfmpeg), false, "交付包不得含本机 FFmpeg 路径: " + relative);
      }
    }

    // 用解包后的交付包启动 local.mjs 指向备份恢复目录，断源。
    const unpacked = await startLocalService(t, releaseDir, {
      JOURNAL_VAULT: backupDir,
      ...(ffmpegPath ? { JOURNAL_FFMPEG: ffmpegPath } : {})
    }, "unpacked-release");
    const restored = await openPage(t, unpacked.base, { width: 390, height: 844, mobile: true });
    const locatedVideo = await searchAndLocate(restored.page, videoCaption, `${videoCaption} ${videoUrl}`);
    const locatedVideoRow = locatedVideo.locator(".archive-link").first();
    await waitRowState(locatedVideoRow, "saved", { timeout: 8000 });
    await locatedVideoRow.getByRole("link", { name: "播放服务器副本" }).tap();
    await restored.page.locator(".archive-snapshot-title").filter({ hasText: "av.mp4" }).waitFor();
    const play = await inspectVideo(restored.page, [0.15, 2.2]);
    assert.equal(play.info.error, null);
    assert.equal(play.info.width, 320);
    assert.equal(play.info.height, 240);
    assertRed(play.info.frames[0]);
    assertBlue(play.info.frames[1]);
    const served = await fetchServedVideo(unpacked.base, snapshotId);
    assert.equal(served.response.status, 200);
    assert.deepEqual(served.body, fixtures.av.body);
    await backToChat(restored.page);

    const locatedArticle = await searchAndLocate(restored.page, articleCaption, `${articleCaption} ${articleUrl}`);
    const locatedArticleRow = locatedArticle.locator(".archive-link").first();
    await waitRowState(locatedArticleRow, "saved", { timeout: 8000 });
    await locatedArticleRow.getByRole("link", { name: "打开本地正文" }).tap();
    await restored.page.locator(".archive-snapshot-title").filter({ hasText: "本地保存文章" }).waitFor();
    const bodyText = await restored.page.locator(".archive-snapshot-body").textContent();
    assert.ok(bodyText.includes("第一段合成正文"), bodyText.slice(0, 200));
    assert.ok(bodyText.includes("第二段合成正文"), bodyText.slice(0, 200));
    const image = restored.page.locator(".archive-figure img").first();
    await image.waitFor();
    const imageSrc = await image.getAttribute("src");
    const imageUrl = new URL(imageSrc, unpacked.base + "/");
    assert.equal(imageUrl.origin, new URL(unpacked.base).origin);
    assert.equal(imageUrl.pathname, "/api/archives/" + articleSnapshotId + "/images/0");
    await restored.page.waitForFunction(() => {
      const element = document.querySelector(".archive-figure img");
      return Boolean(element && element.complete && element.naturalWidth > 0);
    });
    const imageResponse = await restored.page.request.get(imageUrl.href);
    assert.equal(imageResponse.status(), 200);
    assert.deepEqual(Buffer.from(await imageResponse.body()), png);
    await backToChat(restored.page);
    await noHorizontalScroll(restored.page);
    assert.equal(restored.requests.some(url => !url.startsWith(unpacked.base)), false);
    assert.equal(restored.requests.some(url => url.includes("qatopic.dev")), false);
    assert.equal(unpacked.stderr.value.includes("init_error"), false, unpacked.stderr.value);
    assert.equal((await readdir(path.join(backupDir, "archives", "staging"))).length, 0);
  });
}
