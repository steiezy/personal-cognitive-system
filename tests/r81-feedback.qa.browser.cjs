// Orca 独立验收：002-A R81 真机反馈的浏览器界面回归（真实 local.mjs + Edge）。
// 只使用临时 Vault、合成视频与合成 WebVTT 字幕；已发布副本播放/字幕切换零回源。
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtemp, readdir, rm, writeFile } = require("node:fs/promises");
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
  return { child, base, stderr: stderrRef, stop: () => stopService(child, "r81-feedback.qa.browser " + tag).catch(() => {}) };
}

async function openPage(t, base) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true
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

async function backToChat(page) {
  await page.getByRole("link", { name: "返回原来的记录" }).click();
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
}

async function openSnapshot(page, caption, query, title) {
  const located = await searchAndLocate(page, query, caption);
  const row = located.locator(".archive-link").first();
  await row.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  await row.getByRole("link", { name: "播放服务器副本" }).tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: title }).waitFor();
}

async function videoInfo(page) {
  const video = page.locator("video.archive-video");
  await video.waitFor();
  return await video.evaluate(async element => {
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
    const tracks = [...element.querySelectorAll("track")].map(track => ({
      srcLang: track.srclang, label: track.label, kind: track.kind, src: track.src
    }));
    const textTracks = [...element.textTracks].map(track => ({
      language: track.language, label: track.label, mode: track.mode,
      cues: track.cues ? [...track.cues].map(cue => cue.text) : []
    }));
    return {
      width: element.videoWidth, height: element.videoHeight, duration: element.duration,
      error: element.error ? element.error.code : null, tracks, textTracks
    };
  });
}

async function waitShowingText(page, expected) {
  await page.waitForFunction(expectedText => {
    const video = document.querySelector("video.archive-video");
    if (!video) return false;
    const showing = [...video.textTracks].filter(track => track.mode === "showing");
    return showing.length === 1 && showing[0].cues && [...showing[0].cues].some(cue => cue.text.includes(expectedText));
  }, expected, { timeout: 8000 });
  return await videoInfo(page);
}

async function selectSubtitle(page, value) {
  const select = page.locator("#archive-video-subtitle-select");
  await select.waitFor();
  await select.selectOption(value);
  return select;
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

if (ffmpegPath) before(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "shiji-r81-qa-browser-"));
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

if (ffmpegPath) after(async () => {
  await runCleanups([
    () => browser?.close(),
    () => rootDir && rm(rootDir, { recursive: true, force: true, maxRetries: 5 })
  ]);
});

const ZH_VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:02.800\n你好字幕\n";
const EN_VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:02.800\nHello subtitle\n";

if (ffmpegPath) {
  test("R81 字幕界面：关闭/中文/English 单轨切换、单轨缺失禁用、无字幕提示、历史副本、音频语言与零回源", async t => {
    const vaultDir = await mkdtemp(path.join(rootDir, "vault-r81-"));
    const vault = await openVaultModule(vaultDir);
    const staged = {
      aaaaaaaaaaa: {
        title: "合成双语字幕作品", expectAudio: true, audioLanguage: "en-US",
        subtitles: [{ lang: "zh", vtt: ZH_VTT }, { lang: "en", vtt: EN_VTT }]
      },
      bbbbbbbbbbb: {
        title: "合成中文单轨作品", expectAudio: true, audioLanguage: "zh-Hans",
        subtitles: [{ lang: "zh", vtt: ZH_VTT }]
      },
      ccccccccccc: {
        title: "合成无字幕作品", expectAudio: true, audioLanguage: "en-US", subtitles: []
      },
      ddddddddddd: {
        title: "合成历史无字幕作品", expectAudio: true
      },
      eeeeeeeeeee: {
        title: "合成英文单轨作品", expectAudio: true, audioLanguage: "en-GB",
        subtitles: [{ lang: "en", vtt: EN_VTT }]
      }
    };
    const adapter = {
      async download(job) {
        const selected = staged[job.workId];
        assert.ok(selected, "unexpected work id " + job.workId);
        const target = path.join(job.stagingDir, "platform.mp4");
        await writeFile(target, fixtures.av.body);
        return {
          status: "staged", file: target,
          metadata: {
            title: selected.title, expectAudio: selected.expectAudio,
            ...(selected.audioLanguage ? { audioLanguage: selected.audioLanguage } : {}),
            ...(selected.subtitles ? { subtitles: selected.subtitles } : {})
          }
        };
      }
    };
    const archive = await openArchiveModule.openArchive({
      vault, vaultRoot: vault.rootPath(), ffmpegPath, platformAdapter: adapter
    });
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const captions = {
      both: "双语字幕浏览器附言",
      zh: "中文单轨浏览器附言",
      none: "无字幕浏览器附言",
      legacy: "历史副本浏览器附言",
      en: "英文单轨浏览器附言"
    };
    const seeded = {};
    try {
      seeded.both = await sendSeed(env, `${captions.both} https://www.youtube.com/watch?v=aaaaaaaaaaa`);
      seeded.zh = await sendSeed(env, `${captions.zh} https://www.youtube.com/watch?v=bbbbbbbbbbb`);
      seeded.none = await sendSeed(env, `${captions.none} https://www.youtube.com/watch?v=ccccccccccc`);
      seeded.legacy = await sendSeed(env, `${captions.legacy} https://www.youtube.com/watch?v=ddddddddddd`);
      seeded.en = await sendSeed(env, `${captions.en} https://www.youtube.com/watch?v=eeeeeeeeeee`);
    } finally {
      await archive.close();
    }
    // 重启真实 local.mjs：yt-dlp 不存在，只读本地副本与字幕，零下载零回源
    const service = await startLocal(t, project, {
      JOURNAL_VAULT: vaultDir,
      JOURNAL_YTDLP: path.join(rootDir, "no-yt-dlp-r81.exe"),
      JOURNAL_FFMPEG: ffmpegPath
    }, "r81");
    try {
      const session = await openPage(t, service.base);
      try {
        // 1. 双语字幕：默认关闭；中文/English 一次显示一轨；关闭/重开恢复关闭
        await openSnapshot(session.page, captions.both, captions.both, "合成双语字幕作品");
        const metaText = await session.page.locator(".archive-snapshot-meta").textContent();
        assert.ok(metaText.includes("320×240") && metaText.includes("00:03") && metaText.includes("含原声"), metaText);
        assert.ok(metaText.includes("音频语言：") && metaText.includes("英语"), metaText);
        assert.equal(await session.page.locator(".archive-video-subtitle-label").textContent(), "字幕");
        const select = session.page.locator("#archive-video-subtitle-select");
        assert.equal(await select.inputValue(), "off");
        const options = await select.locator("option").evaluateAll(elements => elements.map(element => ({
          text: element.textContent, value: element.value, disabled: element.disabled
        })));
        assert.deepEqual(options, [
          { text: "关闭", value: "off", disabled: false },
          { text: "中文", value: "zh", disabled: false },
          { text: "English", value: "en", disabled: false }
        ]);
        let info = await videoInfo(session.page);
        assert.equal(info.error, null);
        assert.equal(info.width, 320);
        assert.equal(info.height, 240);
        assert.equal(info.tracks.length, 2, "仅创建存在的中英两轨");
        assert.deepEqual(info.tracks.map(track => track.srcLang), ["zh", "en"]);
        assert.deepEqual(info.tracks.map(track => track.label), ["中文", "English"]);
        assert.equal(info.tracks.every(track => track.kind === "subtitles"), true);
        assert.deepEqual(info.textTracks.map(track => track.mode), ["disabled", "disabled"]);

        await selectSubtitle(session.page, "zh");
        info = await waitShowingText(session.page, "你好字幕");
        assert.deepEqual(info.textTracks.map(track => track.mode), ["showing", "disabled"]);
        assert.ok(info.textTracks[0].cues.some(cue => cue.includes("你好字幕")));

        await selectSubtitle(session.page, "en");
        info = await waitShowingText(session.page, "Hello subtitle");
        assert.deepEqual(info.textTracks.map(track => track.mode), ["disabled", "showing"]);
        assert.ok(info.textTracks[1].cues.some(cue => cue.includes("Hello subtitle")));

        await selectSubtitle(session.page, "off");
        await session.page.waitForFunction(() => {
          const video = document.querySelector("video.archive-video");
          return video && [...video.textTracks].every(track => track.mode === "disabled");
        }, null, { timeout: 8000 });
        info = await videoInfo(session.page);
        assert.deepEqual(info.textTracks.map(track => track.mode), ["disabled", "disabled"]);
        // 再选中文后离开并重新打开，默认关闭、仍可切换
        await selectSubtitle(session.page, "zh");
        await waitShowingText(session.page, "你好字幕");
        await backToChat(session.page);
        await openSnapshot(session.page, captions.both, captions.both, "合成双语字幕作品");
        assert.equal(await session.page.locator("#archive-video-subtitle-select").inputValue(), "off");
        info = await videoInfo(session.page);
        assert.deepEqual(info.textTracks.map(track => track.mode), ["disabled", "disabled"]);
        assert.ok(await session.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

        // 2. 仅中文轨：English 选项禁用，仅一轨可显示
        await backToChat(session.page);
        await openSnapshot(session.page, captions.zh, captions.zh, "合成中文单轨作品");
        const zhMeta = await session.page.locator(".archive-snapshot-meta").textContent();
        assert.ok(zhMeta.includes("音频语言：") && zhMeta.includes("中文"), zhMeta);
        const zhSelect = session.page.locator("#archive-video-subtitle-select");
        const zhOptions = await zhSelect.locator("option").evaluateAll(elements => elements.map(element => ({
          value: element.value, disabled: element.disabled
        })));
        assert.deepEqual(zhOptions, [
          { value: "off", disabled: false },
          { value: "zh", disabled: false },
          { value: "en", disabled: true }
        ]);
        info = await videoInfo(session.page);
        assert.equal(info.tracks.length, 1);
        assert.deepEqual(info.tracks.map(track => track.srcLang), ["zh"]);
        await selectSubtitle(session.page, "zh");
        info = await waitShowingText(session.page, "你好字幕");
        assert.deepEqual(info.textTracks.map(track => track.mode), ["showing"]);
        assert.equal(await zhSelect.inputValue(), "zh");

        // 3. 仅英文轨：中文选项禁用
        await backToChat(session.page);
        await openSnapshot(session.page, captions.en, captions.en, "合成英文单轨作品");
        const enSelect = session.page.locator("#archive-video-subtitle-select");
        const enOptions = await enSelect.locator("option").evaluateAll(elements => elements.map(element => ({
          value: element.value, disabled: element.disabled
        })));
        assert.deepEqual(enOptions, [
          { value: "off", disabled: false },
          { value: "zh", disabled: true },
          { value: "en", disabled: false }
        ]);
        await selectSubtitle(session.page, "en");
        info = await waitShowingText(session.page, "Hello subtitle");
        assert.deepEqual(info.textTracks.map(track => track.mode), ["showing"]);
        assert.equal(await enSelect.inputValue(), "en");

        // 4. 新归档无字幕：提示未取得字幕，无选择器，仍可播放
        await backToChat(session.page);
        await openSnapshot(session.page, captions.none, captions.none, "合成无字幕作品");
        const unavailable = session.page.locator(".archive-video-subtitle-unavailable");
        await unavailable.waitFor();
        assert.equal(await unavailable.textContent(), "这份副本未取得中文或英文字幕。");
        assert.equal(await session.page.locator("#archive-video-subtitle-select").count(), 0);
        assert.equal(await session.page.locator("video.archive-video track").count(), 0);
        const noneMeta = await session.page.locator(".archive-snapshot-meta").textContent();
        assert.ok(noneMeta.includes("音频语言：") && noneMeta.includes("英语"), noneMeta);
        info = await videoInfo(session.page);
        assert.equal(info.error, null);
        assert.equal(info.width, 320);
        assert.equal(info.height, 240);
        assert.ok(info.duration > 2.5 && info.duration < 3.5, "duration=" + info.duration);

        // 5. 历史无字幕副本（无 subtitles 字段）：不显示选择器也不误报未取得
        await backToChat(session.page);
        await openSnapshot(session.page, captions.legacy, captions.legacy, "合成历史无字幕作品");
        const legacyMeta = await session.page.locator(".archive-snapshot-meta").textContent();
        assert.equal(legacyMeta.includes("音频语言"), false, legacyMeta);
        assert.equal(await session.page.locator("#archive-video-subtitle-select").count(), 0);
        assert.equal(await session.page.locator(".archive-video-subtitle-unavailable").count(), 0);
        assert.equal(await session.page.locator(".archive-video-subtitles").count(), 0);
        info = await videoInfo(session.page);
        assert.equal(info.error, null);
        assert.equal(info.width, 320);
        assert.equal(info.height, 240);
        assert.ok(await session.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

        // 6. 全部请求只连拾记自身（零回源）；字幕仅使用本页生成的 blob: 本地轨
        const external = session.requests.filter(url =>
          !url.startsWith(service.base) && !url.startsWith("blob:" + service.base));
        assert.deepEqual(external, [], "不得请求外部资源");
        assert.ok(session.requests.some(url => url.startsWith("blob:" + service.base)), "字幕使用本地 blob 轨");
        assert.equal(session.requests.some(url => /youtube\.com|douyin\.com/u.test(url)), false);
        assert.deepEqual(await readdir(path.join(vaultDir, "archives", "staging")).catch(() => []), []);
      } finally {
        await session.close();
      }
    } finally {
      await service.stop();
    }
  });
}
