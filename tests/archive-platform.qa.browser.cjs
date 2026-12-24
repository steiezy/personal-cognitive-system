// Orca 独立验收浏览器用例：第三包「平台视频归档」在真实 local.mjs + Edge 中的失败提示与播放/拖动/零回源。
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtemp, readFile, readdir, rm, writeFile, cp } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { runCleanups, stopService } = require("./helpers/browser-cleanup.cjs");
const { createServiceEnv } = require("./helpers/service-env.cjs");

const project = path.resolve(__dirname, "..");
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
let openArchiveModule;
let handleApiModule;
let fixtureHelpers;
let fixtures;

async function waitForReady(child, stderrRef, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Service failed to start.\n" + stderrRef.value)), timeout);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/u);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Service exited with status " + code + ".\n" + stderrRef.value));
    });
  });
}

async function startLocal(t, cwd, overrides, tag) {
  const stderrRef = { value: "" };
  const child = spawn(process.execPath, ["local.mjs"], {
    cwd,
    env: createServiceEnv({ PORT: "0", ...overrides }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const base = await waitForReady(child, stderrRef);
  return { child, base, stderr: stderrRef, stop: () => stopService(child, "archive-platform.qa.browser " + tag).catch(() => {}) };
}

async function openPage(t, base, { width, height, mobile }) {
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: Boolean(mobile), hasTouch: Boolean(mobile)
  });
  const page = await context.newPage();
  context.setDefaultTimeout(12000);
  const errors = [];
  const requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(request.url()));
  const response = await page.goto(base);
  assert.equal(response?.status(), 200);
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
  return {
    context, page, requests, errors, base,
    close: async () => {
      assert.deepEqual(errors, []);
      await context.close();
    }
  };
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

async function backToChat(page) {
  await page.getByRole("link", { name: "返回原来的记录" }).click();
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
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

function snapshotIdFromHref(href) {
  return new URLSearchParams(href.slice(href.indexOf("?") + 1)).get("id");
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

async function sendSeed(env, text) {
  const id = randomUUID();
  const form = new FormData();
  form.set("id", id);
  form.set("text", text);
  form.set("category", "随手聊");
  const response = await handleApiModule.handleApi(new Request("http://127.0.0.1/api/messages", {
    method: "POST", headers: { "oai-authenticated-user-id": "local-owner" }, body: form
  }), env);
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  const deadline = Date.now() + 15000;
  let last = null;
  while (Date.now() < deadline) {
    const activityResponse = await handleApiModule.handleApi(new Request(
      "http://127.0.0.1/api/messages/" + id + "/activity",
      { headers: { "oai-authenticated-user-id": "local-owner" } }
    ), env);
    last = await activityResponse.json();
    if (last.links?.[0]?.status === "saved") return { id, link: last.links[0] };
    await sleep(25);
  }
  throw new Error("seed did not save: " + JSON.stringify(last));
}

before(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "shiji-platform-qa-browser-"));
  ({ openVault: openVaultModule } = await import(pathToFileURL(path.join(project, "vault.mjs")).href));
  openArchiveModule = await import(pathToFileURL(path.join(project, "archive.mjs")).href);
  handleApiModule = await import(pathToFileURL(path.join(project, "api.mjs")).href);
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

test("R81/R76 真实 local.mjs：平台链接在缺少 yt-dlp 时界面明确失败、保留原话与链接、无播放副本入口、不访问原站", async t => {
  const vaultDir = await mkdtemp(path.join(rootDir, "local-missing-"));
  await openVaultModule(vaultDir);
  const service = await startLocal(t, project, {
    JOURNAL_VAULT: vaultDir,
    JOURNAL_YTDLP: path.join(rootDir, "no-such-yt-dlp.exe"),
    ...(ffmpegPath ? { JOURNAL_FFMPEG: ffmpegPath } : {})
  }, "local-missing");
  try {
    const session = await openPage(t, service.base, { width: 390, height: 844, mobile: true });
    try {
      const text = "平台缺工具附言 https://www.youtube.com/watch?v=jjjjjjjjjjj&list=PLUI";
      const message = await sendText(session.page, text);
      const row = message.article.locator(".archive-link").first();
      await row.locator(".archive-state-failed").waitFor({ timeout: 10000 });
      const state = await row.locator(".archive-state").textContent();
      assert.ok(state.includes("平台下载工具不可用，未保存服务器副本。"), state);
      assert.equal(await row.getByRole("link", { name: "播放服务器副本" }).count(), 0);
      assert.equal(await row.getByRole("button", { name: "重试", exact: true }).count(), 1);
      assert.equal(await message.article.locator(".message-text").textContent(), text);
      assert.equal(await message.article.getByRole("link", {
        name: "https://www.youtube.com/watch?v=jjjjjjjjjjj&list=PLUI", exact: true
      }).getAttribute("href"), "https://www.youtube.com/watch?v=jjjjjjjjjjj&list=PLUI");
      assert.equal(session.requests.some(url => !url.startsWith(service.base)), false);
      assert.equal(session.requests.some(url => /youtube\.com|douyin\.com/u.test(url)), false);
      assert.deepEqual(await readdir(path.join(vaultDir, "archives", "staging")).catch(() => []), []);
      assert.ok(await session.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    } finally {
      await session.close();
    }
  } finally {
    await service.stop();
  }
});

if (ffmpegPath) {
  test("R81/R78/R80 平台视频真实 FFmpeg 发布后：断源重启全新 Edge 搜索定位、播放拖动、音画解码、静音标记、短链与零回源", async t => {
    const vaultDir = await mkdtemp(path.join(rootDir, "vault-platform-"));
    const vault = await openVaultModule(vaultDir);
    const staged = {
      audio: { body: fixtures.av.body, title: "合成平台 720p 作品", expectAudio: true },
      silent: { body: fixtures.noaudio.body, title: "合成静音抖音作品", expectAudio: false },
      short: { body: fixtures.alt.body, title: "合成短链抖音作品", expectAudio: true }
    };
    const downloadCalls = [];
    const adapter = {
      async download(job) {
        downloadCalls.push({ url: job.url, originalUrl: job.originalUrl, platform: job.platform });
        const selected = job.workId === "aaaaaaaaaaa" ? staged.audio
          : job.workId === "7345678901234567890" ? staged.silent : staged.short;
        const target = path.join(job.stagingDir, "platform.mp4");
        await writeFile(target, selected.body);
        return {
          status: "staged", file: target,
          metadata: { title: selected.title, expectAudio: selected.expectAudio }
        };
      }
    };
    const archive = await openArchiveModule.openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      ffmpegPath,
      platformAdapter: adapter,
      resolveShortLink: async url => {
        assert.equal(url, "https://v.douyin.com/browserShort/");
        return { finalUrl: "https://www.douyin.com/video/7345678901234567891" };
      }
    });
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const captions = {
      youtube: "平台播放浏览器附言",
      silent: "静音平台浏览器附言",
      short: "短链平台浏览器附言"
    };
    const seeded = {};
    try {
      seeded.youtube = await sendSeed(env, `${captions.youtube} https://www.youtube.com/watch?v=aaaaaaaaaaa&list=PLBROWSER`);
      seeded.silent = await sendSeed(env, `${captions.silent} https://www.douyin.com/video/7345678901234567890`);
      seeded.short = await sendSeed(env, `${captions.short} https://v.douyin.com/browserShort/?share=TOKENUI`);
      assert.equal(downloadCalls.length, 3);
      assert.equal(downloadCalls[0].url, "https://www.youtube.com/watch?v=aaaaaaaaaaa");
      assert.equal(downloadCalls[0].originalUrl, "https://www.youtube.com/watch?v=aaaaaaaaaaa&list=PLBROWSER");
      assert.equal(downloadCalls[2].url, "https://www.douyin.com/video/7345678901234567891");
      const ytManifestRaw = await readFile(
        path.join(vaultDir, "archives", "snapshots", seeded.youtube.link.snapshotId, "manifest.json"), "utf8");
      assert.equal(ytManifestRaw.includes("PLBROWSER"), false);
      const shortManifestRaw = await readFile(
        path.join(vaultDir, "archives", "snapshots", seeded.short.link.snapshotId, "manifest.json"), "utf8");
      assert.equal(shortManifestRaw.includes("TOKENUI"), false);
    } finally {
      await archive.close();
    }

    // 重启真实 local.mjs：yt-dlp 指向不存在路径，已发布副本不得再次下载。
    const missingTool = path.join(rootDir, "no-yt-dlp-browser.exe");
    let service = await startLocal(t, project, {
      JOURNAL_VAULT: vaultDir, JOURNAL_YTDLP: missingTool, JOURNAL_FFMPEG: ffmpegPath
    }, "platform-play");
    try {
      const session = await openPage(t, service.base, { width: 390, height: 844, mobile: true });
      try {
        // YouTube 平台视频：从搜索进入原消息，播放、拖动、画面变化与音频
        const located = await searchAndLocate(session.page, captions.youtube, captions.youtube);
        const row = located.locator(".archive-link").first();
        await row.locator(".archive-state-saved").waitFor({ timeout: 8000 });
        assert.equal(await row.locator(".archive-video-meta").textContent(), "320×240 · 00:03 · 含原声");
        const href = await row.getByRole("link", { name: "播放服务器副本" }).getAttribute("href");
        assert.equal(snapshotIdFromHref(href), seeded.youtube.link.snapshotId);
        await row.getByRole("link", { name: "播放服务器副本" }).tap();
        await session.page.locator(".archive-snapshot-title").filter({ hasText: "合成平台 720p 作品" }).waitFor();
        const play = await inspectVideo(session.page, [0.3, 2.2]);
        assert.equal(play.info.error, null);
        assert.equal(play.info.width, 320);
        assert.equal(play.info.height, 240);
        assert.ok(Math.abs(play.info.duration - 3) < 0.4, "duration=" + play.info.duration);
        assertRed(play.info.frames[0]);
        assertBlue(play.info.frames[1]);
        assert.ok(play.info.frames[1].time >= 2.0);
        assert.notEqual(play.attrs.controls, null);
        assert.notEqual(play.attrs.playsinline, null);
        assert.ok(play.attrs.src.startsWith("/api/archives/" + seeded.youtube.link.snapshotId + "/video"),
          "播放源必须为同源副本: " + play.attrs.src);
        const served = await fetchServedVideo(service.base, seeded.youtube.link.snapshotId);
        assert.equal(served.response.status, 200);
        assert.deepEqual(served.body, fixtures.av.body);
        const servedPath = path.join(rootDir, "served-platform-av.mp4");
        await writeFile(servedPath, served.body);
        const decoded = await fixtureHelpers.inspectDecodedAv(ffmpegPath, servedPath);
        assert.ok(decoded.first.r > 150 && decoded.first.b < 100, JSON.stringify(decoded.first));
        assert.ok(decoded.second.b > 150 && decoded.second.r < 100, JSON.stringify(decoded.second));
        assert.ok(decoded.rms > 0.02, "rms=" + decoded.rms);
        assert.ok(decoded.approxHz > 380 && decoded.approxHz < 500, "hz=" + decoded.approxHz);
        await backToChat(session.page);

        // 静音抖音作品：界面标明无音轨且可播放拖动
        const silent = await searchAndLocate(session.page, captions.silent, captions.silent);
        const silentRow = silent.locator(".archive-link").first();
        await silentRow.locator(".archive-state-saved").waitFor({ timeout: 8000 });
        assert.equal(await silentRow.locator(".archive-video-meta").textContent(), "320×240 · 00:03 · 无音轨");
        await silentRow.getByRole("link", { name: "播放服务器副本" }).tap();
        await session.page.locator(".archive-snapshot-title").filter({ hasText: "合成静音抖音作品" }).waitFor();
        const silentPlay = await inspectVideo(session.page, [0.3, 2.2]);
        assert.equal(silentPlay.info.error, null);
        assert.equal(silentPlay.info.width, 320);
        assert.equal(silentPlay.info.height, 240);
        assertRed(silentPlay.info.frames[0]);
        assertBlue(silentPlay.info.frames[1]);
        const silentServed = await fetchServedVideo(service.base, seeded.silent.link.snapshotId);
        assert.deepEqual(silentServed.body, fixtures.noaudio.body);
        await backToChat(session.page);

        // 抖音短链作品
        const short = await searchAndLocate(session.page, captions.short, captions.short);
        const shortRow = short.locator(".archive-link").first();
        await shortRow.locator(".archive-state-saved").waitFor({ timeout: 8000 });
        assert.equal(await shortRow.locator(".archive-video-meta").textContent(), "160×120 · 00:01 · 含原声");
        await shortRow.getByRole("link", { name: "播放服务器副本" }).tap();
        await session.page.locator(".archive-snapshot-title").filter({ hasText: "合成短链抖音作品" }).waitFor();
        const shortPlay = await inspectVideo(session.page, [0.2, 0.75]);
        assert.equal(shortPlay.info.error, null);
        assert.equal(shortPlay.info.width, 160);
        assert.equal(shortPlay.info.height, 120);
        const shortServed = await fetchServedVideo(service.base, seeded.short.link.snapshotId);
        assert.deepEqual(shortServed.body, fixtures.alt.body);

        // 零回源：全部请求只连拾记自身
        assert.equal(session.requests.some(url => !url.startsWith(service.base)), false,
          "不得请求外部资源: " + session.requests.filter(url => !url.startsWith(service.base)).join(","));
        assert.equal(session.requests.some(url => /youtube\.com|douyin\.com|qatopic\.dev/u.test(url)), false);
        assert.ok(await session.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      } finally {
        await session.close();
      }
    } finally {
      await service.stop();
    }

    // 停服重启 + 全新浏览器会话再次播放，服务端副本字节不变
    service = await startLocal(t, project, {
      JOURNAL_VAULT: vaultDir, JOURNAL_YTDLP: missingTool, JOURNAL_FFMPEG: ffmpegPath
    }, "platform-restart");
    try {
      const session = await openPage(t, service.base, { width: 390, height: 844, mobile: true });
      try {
        const located = await searchAndLocate(session.page, captions.youtube, captions.youtube);
        const row = located.locator(".archive-link").first();
        await row.locator(".archive-state-saved").waitFor({ timeout: 8000 });
        await row.getByRole("link", { name: "播放服务器副本" }).tap();
        const play = await inspectVideo(session.page, [2.2]);
        assert.equal(play.info.error, null);
        assertBlue(play.info.frames[0]);
        const ranged = await fetchServedVideo(service.base, seeded.youtube.link.snapshotId, { range: "bytes=-64" });
        assert.equal(ranged.response.status, 206);
        assert.deepEqual(ranged.body, fixtures.av.body.subarray(fixtures.av.size - 64));
        const full = await fetchServedVideo(service.base, seeded.youtube.link.snapshotId);
        assert.deepEqual(full.body, fixtures.av.body);
        const stored = await readFile(
          path.join(vaultDir, "archives", "snapshots", seeded.youtube.link.snapshotId, fixtures.av.sha256 + ".mp4"));
        assert.deepEqual(stored, fixtures.av.body);
        assert.deepEqual(await readdir(path.join(vaultDir, "archives", "staging")).catch(() => []), []);
        assert.equal(session.requests.some(url => !url.startsWith(service.base)), false);
      } finally {
        await session.close();
      }
    } finally {
      await service.stop();
    }

    // 隔离备份到新目录，断源用 local.mjs 打开平台副本
    const backupDir = path.join(await mkdtemp(path.join(rootDir, "backup-platform-")), "vault");
    await cp(vaultDir, backupDir, { recursive: true });
    service = await startLocal(t, project, {
      JOURNAL_VAULT: backupDir, JOURNAL_YTDLP: missingTool, JOURNAL_FFMPEG: ffmpegPath
    }, "platform-backup");
    try {
      const session = await openPage(t, service.base, { width: 390, height: 844, mobile: true });
      try {
        const located = await searchAndLocate(session.page, captions.youtube, captions.youtube);
        const row = located.locator(".archive-link").first();
        await row.locator(".archive-state-saved").waitFor({ timeout: 8000 });
        await row.getByRole("link", { name: "播放服务器副本" }).tap();
        const play = await inspectVideo(session.page, [0.3, 2.2]);
        assert.equal(play.info.error, null);
        assertRed(play.info.frames[0]);
        assertBlue(play.info.frames[1]);
        const served = await fetchServedVideo(service.base, seeded.youtube.link.snapshotId);
        assert.deepEqual(served.body, fixtures.av.body);
        assert.equal(session.requests.some(url => !url.startsWith(service.base)), false);
      } finally {
        await session.close();
      }
    } finally {
      await service.stop();
    }
  });
}
