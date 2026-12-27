// Orca 独立验收：002-A 第三包「平台视频归档」（R81 及 R72/R75/R76/R78/R79/R80/R83 平台子项）。
// 只使用临时 Vault、合成媒体和受控 yt-dlp 子进程；不访问真实平台、私有库、Cookie、密钥或全局配置。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import {
  chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { handleApi } from "../api.mjs";
import {
  ARCHIVE_LIMITS, ArchiveFetchError, fetchArticlePage, fetchImageResource, resolveShortLinkUrl
} from "../archive-fetch.mjs";
import {
  MIHOMO_DNS_SERVERS, MIHOMO_UPSTREAM, createRestrictedProxy
} from "../archive-network-proxy.mjs";
import {
  classifyPlatformWorkFiles, createPlatformAdapter, measurePlatformWork, parsePlatformMetadataOutput,
  platformUsageViolation, PLATFORM_ADAPTER_LIMITS
} from "../archive-platform-adapter.mjs";
import {
  isYoutubeCookieDomain, mergePlatformCandidates, normalizePlatformCandidates, recognizePlatformLink,
  selectPlatformFormat, validateYouTubeCookieText, PLATFORM_TARGET_SHORT_SIDE, YOUTUBE_COOKIES_MAX_BYTES
} from "../archive-platform.mjs";
import { openArchive, videoStorageBudget } from "../archive.mjs";
import { VideoValidationError } from "../archive-video.mjs";
import { openVault } from "../vault.mjs";
import { RUNTIME_ROOT_FILES } from "../scripts/release-manifest.mjs";
import serviceEnvModule from "./helpers/service-env.cjs";
import {
  HOME_HTML, PNG, SAVED_HTML
} from "./helpers/archive-qa-mock.mjs";
import {
  createVideoTransport, generateVideoFixtures, inspectDecodedAv, resolveFfmpeg, runFfmpeg,
  sha256Hex, sleep
} from "./helpers/archive-qa-video.mjs";

const { createServiceEnv } = serviceEnvModule;
const require = createRequire(import.meta.url);
const { stopService } = require("./helpers/browser-cleanup.cjs");
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ffmpegPath = resolveFfmpeg();
const fixtureState = { dir: null, fixtures: null, platform720: null };

before(async () => {
  if (!ffmpegPath) return;
  fixtureState.dir = await mkdtemp(path.join(tmpdir(), "shiji-platform-qa-fixtures-"));
  fixtureState.fixtures = await generateVideoFixtures(ffmpegPath, fixtureState.dir);
  const target = path.join(fixtureState.dir, "platform-720.mp4");
  runFfmpeg(ffmpegPath, [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=red:s=1280x720:d=1:r=10",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-c:a", "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart", target
  ]);
  const body = await readFile(target);
  fixtureState.platform720 = {
    name: "platform-720.mp4", path: target, body, sha256: sha256Hex(body), size: body.length
  };
});

after(async () => {
  if (fixtureState.dir) await rm(fixtureState.dir, { recursive: true, force: true, maxRetries: 5 });
});

// ---------------------------------------------------------------------------
// 通用夹具与 API 辅助
// ---------------------------------------------------------------------------
const cleanupStates = new WeakMap();
function cleanupState(t) {
  let state = cleanupStates.get(t);
  if (!state) {
    state = { dirs: [], closes: [] };
    cleanupStates.set(t, state);
    t.after(async () => {
      for (const close of state.closes.reverse()) {
        try { await close(); } catch {}
      }
      for (const dir of state.dirs) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  }
  return state;
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupState(t).dirs.push(dir);
  return dir;
}

async function openTracked(t, options) {
  const archive = await openArchive(options);
  cleanupState(t).closes.push(() => archive.close());
  return archive;
}

function fakeMp4(tag, size = 2048, overrides = {}) {
  const body = Buffer.alloc(Math.max(64, size), (tag.codePointAt(0) ?? 65) & 0xff);
  const head = Buffer.alloc(24);
  head.writeUInt32BE(20, 0);
  head.write("ftyp", 4, "latin1");
  head.write("isom", 8, "latin1");
  head.writeUInt32BE(512, 12);
  head.write("isommp42", 16, "latin1");
  head.copy(body, 0);
  for (let index = 24; index < Math.min(body.length, 64); index++) body[index] = (tag.codePointAt(0) + index) & 0xff;
  const meta = {
    container: "mp4", videoCodec: "h264", audioCodec: "aac", hasAudio: true,
    width: 320, height: 240, durationMs: 3000, frameCount: 30, ...overrides
  };
  return { body, sha256: sha256Hex(body), size: body.length, meta };
}

const syntheticMeta = new Map();
function synthVideo(tag, options = {}) {
  const video = fakeMp4(tag, options.size ?? 2048, options);
  syntheticMeta.set(video.sha256, video.meta);
  return video;
}

async function validateSynthetic(filePath) {
  const data = await readFile(filePath);
  const meta = syntheticMeta.get(sha256Hex(data));
  if (!meta) throw new VideoValidationError("video_invalid");
  return { ...meta };
}

function videoSpec(video, { headers = {}, status = 200, ...extra } = {}) {
  return {
    status,
    headers: {
      "content-type": "video/mp4",
      "content-length": String(video.body.length),
      ...headers
    },
    body: video.body,
    ...extra
  };
}

function htmlSpec(body) {
  return {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: Buffer.from(body, "utf8")
  };
}

const PNG_SPEC = {
  status: 200,
  headers: { "content-type": "image/png", "content-length": String(PNG.length) },
  body: PNG
};

function transportRoutes(routes, extra = {}) {
  return createVideoTransport(options => {
    const url = new URL(options.path, "https://" + options.hostname);
    const key = url.hostname + url.pathname;
    const route = routes[key] ?? routes[url.pathname];
    if (typeof route === "function") return route(options, url);
    if (route) return route;
    if (extra.defaultRoute !== undefined) return extra.defaultRoute;
    return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
  }, extra);
}

async function sendMessage(env, { owner = "local-owner", id = randomUUID(), text, category = "随手聊" }) {
  const form = new FormData();
  form.set("id", id);
  form.set("text", text);
  form.set("category", category);
  const request = new Request("http://127.0.0.1/api/messages", {
    method: "POST", headers: { "oai-authenticated-user-id": owner }, body: form
  });
  const response = await handleApi(request, env);
  return { status: response.status, body: await response.json() };
}

async function apiJson(env, route, { owner = "local-owner", method = "GET", json, headers = {} } = {}) {
  const init = { method, headers: { "oai-authenticated-user-id": owner, ...headers } };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["content-type"] = "application/json";
  }
  const response = await handleApi(new Request("http://127.0.0.1" + route, init), env);
  const raw = Buffer.from(await response.arrayBuffer());
  let body = null;
  try { body = JSON.parse(raw.toString("utf8")); } catch {}
  return { status: response.status, body, headers: response.headers, raw };
}

async function apiRaw(env, route, { owner = "local-owner", method = "GET", headers = {} } = {}) {
  const response = await handleApi(new Request("http://127.0.0.1" + route, {
    method, headers: { "oai-authenticated-user-id": owner, ...headers }
  }), env);
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body };
}

async function waitActivity(env, id, predicate, { owner = "local-owner", timeout = 8000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const result = await apiJson(env, `/api/messages/${id}/activity`, { owner });
    last = result;
    if (result.status === 200 && Array.isArray(result.body?.links) && predicate(result.body.links, result.body, result)) {
      return result.body;
    }
    await sleep(12);
  }
  throw new Error("archive activity did not settle: " + JSON.stringify(last?.body ?? last));
}

async function waitLink(env, id, index, predicate, options = {}) {
  return await waitActivity(env, id, links => predicate(links[index], links), options);
}

async function stageEntries(dir) {
  return await readdir(path.join(dir, "archives", "staging")).catch(() => []);
}

async function snapshotEntries(dir) {
  return await readdir(path.join(dir, "archives", "snapshots")).catch(() => []);
}

async function stagePlatformFile(job, body, metadata = {}) {
  const target = path.join(job.stagingDir, "platform.mp4");
  await writeFile(target, body);
  return {
    status: "staged",
    file: target,
    metadata: {
      title: metadata.title ?? "合成平台作品",
      expectAudio: metadata.expectAudio ?? true,
      ...metadata
    }
  };
}

function fakePlatformAdapter(handler) {
  const calls = [];
  let active = 0;
  let peak = 0;
  return {
    calls,
    peak() { return peak; },
    async download(job) {
      calls.push({
        jobId: job.jobId, attempt: job.attempt, url: job.url, originalUrl: job.originalUrl,
        platform: job.platform, workId: job.workId, quality: job.quality, byteLimit: job.byteLimit,
        limits: job.limits, deadline: job.deadline, stagingDir: job.stagingDir, signal: job.signal
      });
      active++;
      peak = Math.max(peak, active);
      try {
        return await handler(job, calls.length);
      } finally {
        active--;
      }
    }
  };
}

async function openTestArchive(t, {
  dir, vault: existingVault = null, transport = null, platformAdapter = undefined,
  resolveShortLink = undefined, validateVideo = validateSynthetic, limits, freeDiskBytes, ffmpeg
}) {
  const vault = existingVault ?? await openVault(dir);
  const safeTransport = transport ?? createVideoTransport(() => ({
    status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("qa-no-network")
  }));
  const archive = await openTracked(t, {
    vault,
    vaultRoot: vault.rootPath(),
    ...(ffmpeg !== undefined ? { ffmpegPath: ffmpeg } : (ffmpegPath ? { ffmpegPath } : {})),
    ...(validateVideo !== null ? { validateVideo } : {}),
    ...(limits ? { limits } : {}),
    ...(freeDiskBytes ? { freeDiskBytes } : {}),
    ...(platformAdapter !== undefined ? { platformAdapter } : {}),
    ...(resolveShortLink ? { resolveShortLink } : {}),
    fetchArticle: (url, options) => fetchArticlePage(url, {
      ...options, lookup: safeTransport.lookup, request: safeTransport.request
    }),
    fetchImage: (url, options) => fetchImageResource(url, {
      ...options, lookup: safeTransport.lookup, request: safeTransport.request
    })
  });
  return { vault, archive, env: { JOURNAL: vault, ARCHIVE: archive.capability } };
}

// ---------------------------------------------------------------------------
// R81 链接识别、元数据规范化与选档纯函数
// ---------------------------------------------------------------------------
function rawFormat(id, width, height, overrides = {}) {
  return {
    format_id: id, ext: "mp4", vcodec: "avc1.64001f", acodec: "none",
    width, height, fps: 30, tbr: 400, filesize: 40000, protocol: "https", ...overrides
  };
}

function audioFormat(overrides = {}) {
  return {
    format_id: "a128", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2",
    fps: null, tbr: 128, filesize: 2048, protocol: "https", ...overrides
  };
}

function platformFormats(sides, { vertical = false, muxed = false, reverse = false } = {}) {
  const list = sides.map(side => {
    const width = vertical ? side : Math.round(side * 16 / 9);
    const height = vertical ? Math.round(side * 16 / 9) : side;
    return rawFormat("v" + side, width, height, {
      acodec: muxed ? "mp4a.40.2" : "none", tbr: side, filesize: 100000 + side
    });
  });
  if (!muxed) list.push(audioFormat());
  list.push({ format_id: "jpg0", ext: "jpg", vcodec: "mjpeg", acodec: "none", width: 1280, height: 720 });
  list.push({ format_id: "sb0", ext: "mhtml", vcodec: "none", acodec: "none", format_note: "storyboard", protocol: "mhtml" });
  return reverse ? list.reverse() : list;
}

function selectFrom(metadata, options = {}) {
  const normalized = normalizePlatformCandidates(metadata);
  assert.equal(normalized.isPlaylist, false);
  return selectPlatformFormat({
    formats: normalized.formats,
    durationMs: normalized.durationMs,
    maxDurationMs: 3600000,
    byteLimit: 8 * 1024 * 1024,
    ...options
  });
}

test("R81 平台链接识别边界、元数据清洗与选档表（含竖屏/分离流/缺尺寸/DRM/等距/预算）", () => {
  assert.equal(PLATFORM_TARGET_SHORT_SIDE, 720);
  const yt = (id = "dQw4w9WgXcQ") => ({
    platform: "youtube", kind: "work", workId: id,
    canonicalUrl: "https://www.youtube.com/watch?v=" + id
  });
  assert.deepEqual(recognizePlatformLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL9&t=42s#frag"), yt());
  assert.deepEqual(recognizePlatformLink("https://youtu.be/dQw4w9WgXcQ?si=track"), yt());
  assert.deepEqual(recognizePlatformLink("https://m.youtube.com/shorts/dQw4w9WgXcQ"), yt());
  assert.deepEqual(recognizePlatformLink("https://music.youtube.com/live/dQw4w9WgXcQ"), yt());
  assert.deepEqual(recognizePlatformLink("https://www.youtube.com./watch?v=dQw4w9WgXcQ"), yt());
  assert.deepEqual(recognizePlatformLink("https://www.youtube.com:443/watch?v=dQw4w9WgXcQ"), yt());
  assert.deepEqual(recognizePlatformLink("http://youtube.com/watch?v=dQw4w9WgXcQ"), yt());
  const dy = (id = "7345678901234567890") => ({
    platform: "douyin", kind: "work", workId: id,
    canonicalUrl: "https://www.douyin.com/video/" + id
  });
  assert.deepEqual(recognizePlatformLink("https://www.douyin.com/video/7345678901234567890?previous_page=app"), dy());
  assert.deepEqual(recognizePlatformLink("https://www.iesdouyin.com/share/video/7345678901234567890/?region=CN"), dy());
  assert.deepEqual(recognizePlatformLink("https://v.douyin.com/Abc_123-xyz/?share=1"), {
    platform: "douyin", kind: "short", shortCode: "Abc_123-xyz",
    canonicalUrl: "https://v.douyin.com/Abc_123-xyz/"
  });
  for (const rejected of [
    "https://www.youtube.com/playlist?list=PL9",
    "https://www.youtube.com/watch?list=PL9",
    "https://www.youtube.com/watch?",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=aaaaaaaaaaa",
    "https://www.youtube.com/@somechannel",
    "https://www.youtube.com/channel/UC123",
    "https://www.youtube.com/results?search_query=x",
    "https://www.youtube.com/watch/",
    "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com.evil.test/watch?v=dQw4w9WgXcQ",
    "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtu.be/dQw4w9WgXcQ",
    "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
    "ftp://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.douyin.com/",
    "https://www.douyin.com/user/abc",
    "https://www.douyin.com/note/7345678901234567890",
    "https://www.douyin.com/video/123",
    "https://www.douyin.com/video/7345678901234567890/extra",
    "https://www.douyin.com/share/video/7345678901234567890",
    "https://www.douyin.com.evil.test/video/7345678901234567890",
    "https://v.douyin.com/",
    "https://v.douyin.com/abc/",
    "https://v.douyin.com/Abc_123/extra",
    "https://v.douyin.com/Abc_123.evil.test/x",
    "https://v.douyin.com/" + "a".repeat(33),
    "https://example.com/watch?v=dQw4w9WgXcQ",
    "not a url",
    "",
    null,
    42,
    "https://www.youtube.com/watch?v=" + "a".repeat(11) + "&x=" + "b".repeat(4100)
  ]) {
    assert.equal(recognizePlatformLink(rejected), null, String(rejected));
  }

  assert.equal(normalizePlatformCandidates(null), null);
  assert.equal(normalizePlatformCandidates([]), null);
  const playlist = normalizePlatformCandidates({ _type: "playlist", title: "列表", entries: [{ format_id: "v1" }] });
  assert.deepEqual(playlist, { isPlaylist: true, isLive: false, title: "列表", durationMs: null, formats: [] });
  assert.equal(normalizePlatformCandidates({ entries: [] }).isPlaylist, true);

  const rawInput = {
    title: "  合成\u0000标题\n第二行  ",
    duration: 12.345,
    live_status: "was_live",
    formats: [
      { format_id: "v720", ext: "mp4", vcodec: "avc1.64001f", acodec: "none", width: 1280, height: 720, url: "https://signed.qatopic.dev/a?token=SECRET", filesize: 5000 },
      { format_id: "v720", ext: "mp4", vcodec: "avc1.64001f", acodec: "none", width: 1280, height: 720, filesize: 9999 },
      { format_id: "../bad", ext: "mp4", vcodec: "avc1", width: 1280, height: 720 },
      { format_id: "bad id", ext: "mp4", vcodec: "avc1", width: 1280, height: 720 },
      { format_id: "a128", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", filesize: 700 },
      { format_id: "drm1", ext: "mp4", vcodec: "avc1", acodec: "mp4a.40.2", width: 1920, height: 1080, has_drm: true },
      { format_id: "thumb", ext: "jpg", vcodec: "mjpeg", width: 1280, height: 720 },
      { format_id: "story", ext: "mhtml", vcodec: "none", acodec: "none", format_note: "storyboard", protocol: "mhtml" },
      { format_id: "vp9", ext: "webm", vcodec: "vp9", acodec: "none", width: 1280, height: 720 }
    ],
    extraSecretField: "TOPSECRET"
  };
  const inputCopy = JSON.parse(JSON.stringify(rawInput));
  const normalized = normalizePlatformCandidates(rawInput);
  assert.deepEqual(rawInput, inputCopy, "规范化不得修改输入");
  assert.equal(normalized.isLive, false);
  assert.equal(normalized.durationMs, 12345);
  assert.equal(normalized.title, "合成标题第二行");
  assert.equal(normalized.formats.length, 6, JSON.stringify(normalized.formats));
  assert.equal(normalized.formats.filter(item => item.formatId === "v720").length, 1);
  assert.equal(normalized.formats.find(item => item.formatId === "v720").bytes, 5000);
  const serialized = JSON.stringify(normalized);
  assert.equal(serialized.includes("SECRET"), false);
  assert.equal(serialized.includes("TOPSECRET"), false);
  assert.equal(serialized.includes("signed.qatopic.dev"), false);
  assert.equal(Object.hasOwn(normalized.formats[0], "url"), false);
  const thumb = normalized.formats.find(item => item.formatId === "thumb");
  assert.equal(thumb.isImage, true);
  assert.equal(thumb.hasVideo, false);
  assert.equal(normalized.formats.find(item => item.formatId === "story").isImage, true);
  assert.equal(normalized.formats.find(item => item.formatId === "drm1").drm, true);
  assert.equal(normalized.formats.find(item => item.formatId === "vp9").videoCodec, "other");
  assert.equal(normalizePlatformCandidates({ title: "长".repeat(400) }).title.length, 300);
  assert.equal(normalizePlatformCandidates({ is_live: true }).isLive, true);
  assert.equal(normalizePlatformCandidates({ live_status: "is_upcoming" }).isLive, true);
  assert.equal(normalizePlatformCandidates({ duration: -5 }).durationMs, null);
  // 无 formats 数组时回退单条格式对象
  const single = normalizePlatformCandidates({ format_id: "18", ext: "mp4", vcodec: "avc1", acodec: "mp4a", width: 640, height: 360, duration: 3 });
  assert.equal(single.formats.length, 1);
  assert.equal(single.formats[0].formatId, "18");
  assert.equal(single.durationMs, 3000);

  // R81 六组表（逆序输入，证明不依赖顺序）
  for (const [sides, expected] of [
    [[360, 720, 1080], 720],
    [[480, 1080], 480],
    [[360, 1440], 360],
    [[1440, 2160], 1440],
    [[360, 1080], 1080],
    [[2160], 2160]
  ]) {
    const selected = selectFrom({
      title: "表", duration: 5,
      formats: platformFormats(sides, { reverse: true })
    });
    assert.equal(selected.ok, true, JSON.stringify({ sides, selected }));
    assert.equal(selected.shortSide, expected);
    assert.equal(selected.videoFormatId, "v" + expected);
    assert.equal(selected.audioFormatId, "a128");
    assert.equal(selected.formatSelector, "v" + expected + "+a128");
    assert.equal(selected.requiresMerge, true);
    assert.equal(selected.hasAudio, true);
    assert.equal(selected.sourceHasAudio, true);
    assert.equal(selected.width, Math.round(expected * 16 / 9));
    assert.equal(selected.height, expected);
  }
  // 等距取较高短边
  const tie = selectFrom({ formats: [rawFormat("v480", 854, 480), rawFormat("v960", 1707, 960), audioFormat()] });
  assert.equal(tie.shortSide, 960);
  const vertical = selectFrom({ formats: platformFormats([720], { vertical: true }) });
  assert.equal(vertical.shortSide, 720);
  assert.equal(vertical.width, 720);
  assert.equal(vertical.height, 1280);
  assert.equal(vertical.formatSelector, "v720+a128");
  // 单档原样不转码
  const singleTier = selectFrom({ formats: platformFormats([2160]) });
  assert.equal(singleTier.shortSide, 2160);
  assert.equal(singleTier.formatSelector, "v2160+a128");
  const muxed = selectFrom({ formats: platformFormats([1440], { muxed: true }) });
  assert.equal(muxed.ok, true);
  assert.equal(muxed.formatSelector, "v1440");
  assert.equal(muxed.audioFormatId, null);
  assert.equal(muxed.requiresMerge, false);
  assert.equal(muxed.hasAudio, true);
  // 静音作品：无音轨候选且视频自身无音轨，直接选视频
  const silent = selectFrom({
    formats: [rawFormat("v720", 1280, 720, { acodec: "none", filesize: 1000 })]
  });
  assert.equal(silent.ok, true);
  assert.equal(silent.sourceHasAudio, false);
  assert.equal(silent.hasAudio, false);
  assert.equal(silent.formatSelector, "v720");
  // 源有声但仅非 AAC 音轨 -> audio_unavailable
  assert.equal(selectFrom({
    formats: [rawFormat("v720", 1280, 720), audioFormat({ format_id: "a251", acodec: "opus" })]
  }).code, "audio_unavailable");
  assert.equal(selectFrom({
    formats: [rawFormat("v720", 1280, 720, { acodec: "mp3" }), audioFormat()]
  }).code, "audio_unavailable");
  // 非 H.264 / 非 MP4 / 封面 / DRM / 纯音频 -> 无可用视频格式
  for (const formats of [
    [audioFormat()],
    [rawFormat("v720", 1280, 720, { vcodec: "vp9" }), audioFormat()],
    [rawFormat("v720", 1280, 720, { ext: "webm" }), audioFormat()],
    [rawFormat("v720", 1280, 720, { vcodec: "av01.0.05M.08" }), audioFormat()],
    [rawFormat("v720", 1280, 720, { has_drm: true, acodec: "mp4a.40.2" })],
    [rawFormat("cover", 1280, 720, { ext: "jpg", vcodec: "mjpeg" }), audioFormat()]
  ]) {
    assert.equal(selectFrom({ formats }).ok, false, JSON.stringify(formats));
  }
  // 尺寸未知：不当作 720p；混合时仍选已知尺寸；全未知给出 size_unknown
  assert.equal(selectFrom({
    formats: [rawFormat("unk", null, null), audioFormat()]
  }).code, "size_unknown");
  assert.equal(selectFrom({
    formats: [rawFormat("unk", 1280, null), audioFormat()]
  }).code, "size_unknown");
  const mixedUnknown = selectFrom({
    formats: [rawFormat("unknown", null, 720, { filesize: 100 }), rawFormat("v720", 1280, 720, { filesize: 500 }), audioFormat()]
  });
  assert.equal(mixedUnknown.ok, true);
  assert.equal(mixedUnknown.videoFormatId, "v720");
  // 字节上限：单条超限跳过，改用可容纳档位；全部超限 too_large；恰好等于允许
  const pickFits = selectFrom({
    formats: [
      rawFormat("v1080", 1920, 1080, { filesize: 3000 }),
      rawFormat("v720", 1280, 720, { filesize: 800 }),
      audioFormat({ filesize: 200 })
    ]
  }, { byteLimit: 1500 });
  assert.equal(pickFits.ok, true);
  assert.equal(pickFits.videoFormatId, "v720");
  assert.equal(pickFits.estimatedBytes, 1000);
  assert.equal(selectFrom({
    formats: [rawFormat("v720", 1280, 720, { filesize: 800 }), audioFormat({ filesize: 200 })]
  }, { byteLimit: 1000 }).ok, true);
  assert.equal(selectFrom({
    formats: [rawFormat("v720", 1280, 720, { filesize: 800 }), audioFormat({ filesize: 201 })]
  }, { byteLimit: 1000 }).code, "too_large");
  assert.equal(selectFrom({
    formats: [rawFormat("v720", 1280, 720, { filesize: 9000 }), audioFormat()]
  }, { byteLimit: 1000 }).code, "too_large");
  // 时长上限
  assert.equal(selectFrom({ duration: 10, formats: platformFormats([720]) }, { maxDurationMs: 9999 }).code, "video_too_long");
  assert.equal(selectFrom({ duration: 10, formats: platformFormats([720]) }, { maxDurationMs: 10000 }).ok, true);
  // 非数组与异常格式 ID
  assert.equal(selectPlatformFormat({ formats: null }).code, "format_unavailable");
  assert.equal(selectFrom({
    formats: [rawFormat("v720+a128", 1280, 720, { acodec: "mp4a.40.2" })]
  }).code, "no_video_format");
});

// ---------------------------------------------------------------------------
// R79/R76 受限代理真实监听与短链逐跳解析
// ---------------------------------------------------------------------------
function proxyConnect(port, authority) {
  return new Promise(resolve => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let text = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve((text.split("\r\n")[0] || "").trim());
    };
    socket.on("data", chunk => {
      text += chunk.toString("utf8");
      if (text.includes("\r\n\r\n")) finish();
    });
    socket.on("error", finish);
    socket.on("close", finish);
    setTimeout(finish, 2000).unref?.();
  });
}

function proxyHttpStatus(port, requestPath) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port, method: "GET", path: requestPath,
      headers: { host: "ignored.qatopic.dev" }
    }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    request.on("error", reject);
    request.end();
  });
}

test("R79/R76 受限代理真实监听：拒绝非公网/内部域名/凭据/非 80,443 并钉住解析地址；短链逐跳解析与归档分流", async t => {
  const lookups = {
    "allowed.qatopic.dev": [{ address: "93.184.216.34", family: 4 }],
    "public6.qatopic.dev": [{ address: "2606:4700:4700::1111", family: 6 }],
    "private.qatopic.dev": [{ address: "10.0.0.5", family: 4 }],
    "mixed.qatopic.dev": [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }],
    "linklocal.qatopic.dev": [{ address: "169.254.169.254", family: 4 }],
    "empty.qatopic.dev": []
  };
  const connectCalls = [];
  const proxy = await createRestrictedProxy({
    lookup: async host => {
      if (host === "dnsfail.qatopic.dev") throw new Error("dns down");
      if (Object.hasOwn(lookups, host)) return lookups[host];
      return [{ address: "93.184.216.34", family: 4 }];
    },
    connect: options => {
      connectCalls.push(options);
      const upstream = new PassThrough();
      upstream.connecting = false;
      upstream.readyState = "open";
      setImmediate(() => upstream.emit("connect"));
      return upstream;
    }
  });
  t.after(() => proxy.close().catch(() => {}));
  const port = Number(new URL(proxy.url).port);
  assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+$/u);

  for (const denied of [
    "127.0.0.1:443",
    "localhost:443",
    "[::1]:443",
    "10.0.0.1:443",
    "172.16.0.5:443",
    "192.168.1.2:443",
    "169.254.169.254:80",
    "100.64.0.1:443",
    "0.0.0.0:443",
    "[::ffff:127.0.0.1]:443",
    "private.qatopic.dev:443",
    "mixed.qatopic.dev:443",
    "linklocal.qatopic.dev:443",
    "empty.qatopic.dev:443",
    "printer.local:443",
    "service.internal:443",
    "example.com:443",
    "dnsfail.qatopic.dev:443",
    "allowed.qatopic.dev:8443",
    "allowed.qatopic.dev:22",
    "allowed.qatopic.dev:0",
    "allowed.qatopic.dev:65536",
    "user:pass@allowed.qatopic.dev:443",
    "user@allowed.qatopic.dev:443",
    "allowed.qatopic.dev",
    "allowed.qatopic.dev:abc",
    "[::1:443",
    ":443"
  ]) {
    const status = await proxyConnect(port, denied);
    assert.match(status, /^HTTP\/1\.1 403 /u, denied);
  }
  assert.equal(connectCalls.length, 0, "拒绝目标不得建立上游连接");

  assert.equal(await proxyConnect(port, "allowed.qatopic.dev:443"), "HTTP/1.1 200 Connection Established");
  assert.equal(await proxyConnect(port, "allowed.qatopic.dev:80"), "HTTP/1.1 200 Connection Established");
  assert.equal(await proxyConnect(port, "public6.qatopic.dev:443"), "HTTP/1.1 200 Connection Established");
  assert.deepEqual(connectCalls, [
    { host: "93.184.216.34", port: 443, family: 4 },
    { host: "93.184.216.34", port: 80, family: 4 },
    { host: "2606:4700:4700::1111", port: 443, family: 6 }
  ]);
  const denials = proxy.denials();
  for (const code of ["blocked_address", "blocked_hostname", "credentials_url", "dns_failed", "invalid_url"]) {
    assert.ok(denials.includes(code), code + " denial recorded: " + JSON.stringify(denials));
  }

  // 纯 HTTP 代理路径拒绝私网、凭据与非 http 协议
  assert.equal(await proxyHttpStatus(port, "http://private.qatopic.dev/x"), 403);
  assert.equal(await proxyHttpStatus(port, "http://user:pass@allowed.qatopic.dev/x"), 403);
  assert.equal(await proxyHttpStatus(port, "ftp://allowed.qatopic.dev/x"), 403);
  assert.equal(await proxyHttpStatus(port, "http://allowed.qatopic.dev:8080/x"), 403);
  assert.equal(connectCalls.length, 3, "HTTP 路径拒绝也不得上游连接");

  // 成功隧道真实转发字节
  await new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write("CONNECT allowed.qatopic.dev:443 HTTP/1.1\r\nHost: allowed.qatopic.dev:443\r\n\r\n");
    });
    let stage = "headers";
    let text = "";
    const timer = setTimeout(() => reject(new Error("tunnel timeout: " + text)), 2500);
    socket.on("data", chunk => {
      text += chunk.toString("utf8");
      if (stage === "headers" && text.includes("\r\n\r\n")) {
        assert.match(text, /^HTTP\/1\.1 200 Connection Established/u);
        stage = "payload";
        socket.write("PING-FROM-CLIENT");
      } else if (stage === "payload" && text.includes("PING-FROM-CLIENT")) {
        clearTimeout(timer);
        socket.destroy();
        resolve();
      }
    });
    socket.on("error", reject);
  });
  await proxy.close();
  await proxy.close();

  // 短链逐跳解析
  const redirectTransport = createVideoTransport(options => {
    const url = new URL(options.path, "https://" + options.hostname);
    if (url.hostname === "v.douyin.com" && url.pathname === "/twoHop/") {
      return { status: 302, headers: { location: "https://v.douyin.com/midHop/" } };
    }
    if (url.hostname === "v.douyin.com" && url.pathname === "/midHop/") {
      return { status: 301, headers: { location: "https://www.iesdouyin.com/redirect" } };
    }
    if (url.hostname === "www.iesdouyin.com" && url.pathname === "/redirect") {
      return { status: 302, headers: { location: "/share/video/7345678901234567890?region=CN" } };
    }
    if (url.hostname === "www.iesdouyin.com" && url.pathname === "/share/video/7345678901234567890") {
      return htmlSpec("<html><body>work</body></html>");
    }
    if (url.hostname === "v.douyin.com" && url.pathname === "/toPrivate/") {
      return { status: 302, headers: { location: "http://127.0.0.1:8080/secret" } };
    }
    if (url.hostname === "v.douyin.com" && url.pathname === "/toPrivateDns/") {
      return { status: 302, headers: { location: "https://internal.qatopic.dev/secret" } };
    }
    if (url.hostname === "v.douyin.com" && url.pathname === "/toCreds/") {
      return { status: 302, headers: { location: "https://user:pass@www.douyin.com/video/7345678901234567890" } };
    }
    if (url.hostname === "v.douyin.com" && url.pathname === "/loop/") {
      return { status: 302, headers: { location: "https://v.douyin.com/loop/" } };
    }
    return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
  }, {
    lookup: async host => host === "internal.qatopic.dev"
      ? [{ address: "10.0.0.8", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]
  });
  const resolveOptions = {
    lookup: redirectTransport.lookup, request: redirectTransport.request,
    limits: ARCHIVE_LIMITS, timeoutMs: 3000
  };
  const resolved = await resolveShortLinkUrl("https://v.douyin.com/twoHop/", resolveOptions);
  assert.deepEqual(resolved, { finalUrl: "https://www.iesdouyin.com/share/video/7345678901234567890?region=CN" });
  assert.deepEqual(redirectTransport.requests.map(req => req.hostname), [
    "v.douyin.com", "v.douyin.com", "www.iesdouyin.com", "www.iesdouyin.com"
  ]);
  await assert.rejects(resolveShortLinkUrl("https://v.douyin.com/toPrivate/", resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === "blocked_address");
  await assert.rejects(resolveShortLinkUrl("https://v.douyin.com/toPrivateDns/", resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === "blocked_address");
  await assert.rejects(resolveShortLinkUrl("https://v.douyin.com/toCreds/", resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === "credentials_url");
  await assert.rejects(resolveShortLinkUrl("https://v.douyin.com/loop/", resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === "too_many_redirects");
  assert.equal(redirectTransport.requests.some(req => req.hostname === "127.0.0.1" || req.hostname === "internal.qatopic.dev"), false);
});

// ---------------------------------------------------------------------------
// 受控 yt-dlp 子进程脚本（真实 Node 子进程，不访问网络）
// ---------------------------------------------------------------------------
async function writeFakeYtdlp(t) {
  const dir = await tempDir(t, "shiji-platform-fake-tool-");
  const script = path.join(dir, "fake-ytdlp.cjs");
  const log = path.join(dir, "calls.jsonl");
  const config = path.join(dir, "config.json");
  await writeFile(log, "", "utf8");
  const source = `
const fs = require("node:fs");
const net = require("node:net");
const LOG = ${JSON.stringify(log)};
const CFG = ${JSON.stringify(config)};
function readLog() {
  try {
    return fs.readFileSync(LOG, "utf8").split(/\\r?\\n/u).filter(Boolean).map(line => JSON.parse(line));
  } catch { return []; }
}
function append(entry) { fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n"); }
function probe(proxyUrl, authority) {
  return new Promise(resolve => {
    let settled = false;
    const done = status => { if (settled) return; settled = true; try { socket.destroy(); } catch {} resolve(status); };
    const url = new URL(proxyUrl);
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write("CONNECT " + authority + " HTTP/1.1\\r\\nHost: " + authority + "\\r\\n\\r\\n");
    });
    let text = "";
    socket.on("data", chunk => {
      text += chunk.toString("utf8");
      if (text.includes("\\r\\n\\r\\n")) done((text.split("\\r\\n")[0] || "").trim());
    });
    socket.on("error", error => done("ERR:" + (error.code || error.message)));
    setTimeout(() => done("TIMEOUT"), 2500);
  });
}
function projectValue(value, fields) {
  const output = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return output;
  for (const key of fields) if (Object.hasOwn(value, key)) output[key] = value[key];
  return output;
}
function renderProjected(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return JSON.stringify(data);
  if (data._type === "playlist" || Array.isArray(data.entries)) {
    return "PLAYLIST\\t" + JSON.stringify(projectValue(data, ["_type", "title", "playlist_count"])) + "\\n";
  }
  const info = projectValue(data, ["_type", "title", "duration", "is_live", "live_status"]);
  const formats = (Array.isArray(data.formats) ? data.formats : []).map(item => projectValue(item, [
    "format_id", "ext", "vcodec", "acodec", "width", "height", "fps", "tbr",
    "filesize", "filesize_approx", "protocol", "format_note", "has_drm"
  ]));
  return "INFO\\t" + JSON.stringify(info) + "\\nFORMATS\\t" + JSON.stringify(formats) + "\\n";
}
async function main() {
  const cfg = JSON.parse(fs.readFileSync(CFG, "utf8"));
  const args = process.argv.slice(2);
  const prior = readLog();
  const isMeta = args.includes("--dump-single-json") || args.includes("--print");
  const base = {
    phase: isMeta ? "meta" : "download",
    args,
    cwd: process.cwd(),
    env: {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY
    },
    envKeys: Object.keys(process.env),
    pid: process.pid,
    cookieCopy: (() => {
      const cookieIndex = args.indexOf("--cookies");
      if (cookieIndex < 0) return null;
      try {
        const cookiePath = args[cookieIndex + 1];
        const data = fs.readFileSync(cookiePath);
        const stats = fs.statSync(cookiePath);
        return {
          arg: cookiePath,
          size: data.length,
          sha256: require("node:crypto").createHash("sha256").update(data).digest("hex"),
          mode: stats.mode & 0o777
        };
      } catch (error) {
        return { error: error.code || "ERR" };
      }
    })()
  };
  if (isMeta) {
    const index = prior.filter(item => item.phase === "meta").length;
    const spec = cfg.metadata[Math.min(index, cfg.metadata.length - 1)];
    if (spec.hang) {
      fs.writeFileSync(cfg.marker, String(process.pid));
      append({ ...base, hang: true });
      setInterval(() => {}, 1000);
      return;
    }
    if (spec.stdoutBytes) {
      append({ ...base, stdoutBytes: spec.stdoutBytes });
      process.stdout.write("x".repeat(spec.stdoutBytes), () => process.exit(0));
      setInterval(() => {}, 1000);
      return;
    }
    const metaExtra = {};
    if (spec.proxyProbe) {
      const proxyIndex = args.indexOf("--proxy");
      const proxyUrl = args[proxyIndex + 1];
      metaExtra.proxyStatuses = [];
      for (const authority of spec.proxyProbe) metaExtra.proxyStatuses.push(await probe(proxyUrl, authority));
    }
    if (spec.stderr) process.stderr.write(spec.stderr);
    if (spec.rawFile) {
      const data = fs.readFileSync(spec.rawFile);
      append({ ...base, ...metaExtra, rawFileBytes: data.length });
      process.stdout.write(data, () => process.exit(0));
      return;
    }
    if (spec.exitCode) {
      append({ ...base, ...metaExtra, exitCode: spec.exitCode });
      process.exit(spec.exitCode);
    }
    append({ ...base, ...metaExtra });
    const output = typeof spec.raw === "string"
      ? spec.raw
      : isMeta && args.includes("--print")
        ? renderProjected(spec.data)
        : JSON.stringify(spec.data);
    // Drain stdout before exiting: process.exit() can truncate large piped
    // output on Linux, turning valid projected metadata into invalid JSON.
    process.stdout.write(output, () => process.exit(0));
    return;
  }
  const extra = {};
  if (cfg.proxyProbe) {
    const proxyIndex = args.indexOf("--proxy");
    const proxyUrl = args[proxyIndex + 1];
    extra.proxyStatuses = [];
    for (const authority of cfg.proxyProbe) extra.proxyStatuses.push(await probe(proxyUrl, authority));
  }
  const spec = cfg.download || {};
  if (spec.hang) {
    fs.writeFileSync(cfg.marker, String(process.pid));
    append({ ...base, ...extra, hang: true });
    setInterval(() => {}, 1000);
    return;
  }
  const outputIndex = args.indexOf("-o");
  const template = outputIndex >= 0 ? args[outputIndex + 1] : null;
  const outputPath = template ? template.replace("%(ext)s", "mp4") : null;
  if (spec.mkdirOutput && outputPath) fs.mkdirSync(outputPath, { recursive: true });
  if (spec.fixturePath && outputPath) fs.copyFileSync(spec.fixturePath, outputPath);
  if (spec.bytes && outputPath) fs.writeFileSync(outputPath, Buffer.alloc(spec.bytes, 0x5a));
  if (spec.extraFile) fs.writeFileSync(require("node:path").join(process.cwd(), spec.extraFile), "junk");
  if (spec.stderr) process.stderr.write(spec.stderr);
  append({ ...base, ...extra, exitCode: spec.exitCode ?? 0 });
  process.exit(spec.exitCode ?? 0);
}
main().catch(error => { process.stderr.write(String(error && error.stack || error)); process.exit(9); });
`;
  await writeFile(script, source, "utf8");
  const spawned = [];
  const wrapper = (command, args, options) => {
    spawned.push({ command, args: [...args], options });
    return spawn(process.execPath, [script, ...args], options);
  };
  const configure = async cfg => {
    await writeFile(log, "", "utf8");
    await writeFile(config, JSON.stringify(cfg), "utf8");
  };
  const callLog = async () => {
    const text = await readFile(log, "utf8");
    return text.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
  };
  return { dir, script, log, config, resolve: path.resolve(script), wrapper, spawned, configure, callLog };
}

function platformMeta(sides = [480, 720, 1080], overrides = {}) {
  const formats = platformFormats(sides, { reverse: false }).map(item => {
    if (item.format_id === "jpg0" || item.format_id === "sb0") return item;
    if (item.format_id === "a128") return item;
    return { ...item, url: "https://signed.qatopic.dev/v?token=TOPSECRET" };
  });
  return {
    id: "dQw4w9WgXcQ", title: "合成平台作品\n标题", duration: 8.5, is_live: false,
    formats, ...overrides
  };
}

function adapterJob(stagingDir, overrides = {}) {
  return {
    jobId: randomUUID(), attempt: 1,
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    originalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123",
    platform: "youtube", workId: "dQw4w9WgXcQ", quality: { targetShortSide: 720 },
    byteLimit: 8 * 1024 * 1024,
    limits: { maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000 },
    deadline: Date.now() + 30000, signal: new AbortController().signal,
    stagingDir, ...overrides
  };
}

async function platformStaging(t, prefix) {
  const dir = await tempDir(t, prefix);
  const staging = path.join(dir, "staging");
  await mkdir(staging);
  return staging;
}

test("R81 适配器真实子进程与真实受限代理：固定参数、隔离环境、精确格式、缺尺寸补查、代理拒绝、超时取消与失败清理", async t => {
  const tool = await writeFakeYtdlp(t);
  const fixtureBytes = fakeMp4("A", 4096).body;
  const fixturePath = path.join(tool.dir, "media-fixture.mp4");
  await writeFile(fixturePath, fixtureBytes);
  const previousSecret = process.env.QA_SECRET_TOKEN;
  process.env.QA_SECRET_TOKEN = "qa-secret-must-not-leak";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.QA_SECRET_TOKEN;
    else process.env.QA_SECRET_TOKEN = previousSecret;
  });

  await t.test("固定参数、隔离环境、代理强制、R81 精确格式下载与暂存产物", async t => {
    const staging = await platformStaging(t, "shiji-platform-adapter-ok-");
    const stagingReal = await realpath(staging);
    await tool.configure({
      metadata: [{ data: platformMeta() }],
      proxyProbe: ["private.qatopic.dev:443", "public.qatopic.dev:443"],
      download: { fixturePath }
    });
    const connectCalls = [];
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp",
      ffmpegPath: "C:\\Tools\\ffmpeg.exe",
      spawn: tool.wrapper,
      lookup: async host => host === "private.qatopic.dev"
        ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }],
      connect: options => {
        connectCalls.push(options);
        const socket = new PassThrough();
        socket.connecting = false;
        socket.readyState = "open";
        setImmediate(() => socket.emit("connect"));
        return socket;
      },
      monitorIntervalMs: 20
    });
    tool.spawned.length = 0;
    const result = await adapter.download(adapterJob(staging));
    assert.equal(result.status, "staged", JSON.stringify(result));
    assert.equal(result.file, path.join(stagingReal, "platform.mp4"));
    assert.deepEqual(await readFile(result.file), fixtureBytes);
    assert.equal(result.metadata.title, "合成平台作品标题");
    assert.equal(result.metadata.platform, "youtube");
    assert.equal(result.metadata.workId, "dQw4w9WgXcQ");
    assert.equal(result.metadata.expectAudio, true);
    assert.equal(result.metadata.selected.targetShortSide, 720);
    assert.equal(result.metadata.selected.shortSide, 720);
    assert.equal(result.metadata.selected.width, 1280);
    assert.equal(result.metadata.selected.height, 720);
    assert.equal(result.metadata.selected.videoFormatId, "v720");
    assert.equal(result.metadata.selected.audioFormatId, "a128");
    assert.equal(result.metadata.selected.formatSelector, "v720+a128");
    assert.equal(result.metadata.selected.requiresMerge, true);
    assert.equal(JSON.stringify(result).includes("TOPSECRET"), false);
    assert.equal(JSON.stringify(result).includes("signed.qatopic.dev"), false);
    assert.deepEqual(await readdir(staging), ["platform.mp4"], "暂存只留最终产物，工作目录已清理");
    assert.deepEqual(connectCalls, [{ host: "93.184.216.34", port: 443, family: 4 }]);

    assert.equal(tool.spawned.length, 2);
    assert.deepEqual(tool.spawned.map(item => item.command), ["fake-yt-dlp", "fake-yt-dlp"]);
    const calls = await tool.callLog();
    assert.equal(calls.length, 2);
    const metaCall = calls[0];
    const downloadCall = calls[1];
    assert.equal(metaCall.phase, "meta");
    assert.equal(downloadCall.phase, "download");
    for (const flag of [
      "--ignore-config", "--no-playlist", "--no-progress", "--no-cache-dir", "--no-mtime",
      "--proxy", "--socket-timeout", "--retries", "--fragment-retries"
    ]) {
      assert.ok(metaCall.args.includes(flag), "metadata " + flag);
      assert.ok(downloadCall.args.includes(flag), "download " + flag);
    }
    assert.ok(metaCall.args.includes("--skip-download"));
    assert.equal(metaCall.args.includes("--dump-single-json"), false);
    const printTemplates = metaCall.args.filter((arg, index) => metaCall.args[index - 1] === "--print");
    assert.equal(printTemplates.length, 3);
    assert.ok(printTemplates[0].startsWith("playlist:PLAYLIST\t"));
    assert.ok(printTemplates[1].startsWith("video:INFO\t"));
    assert.ok(printTemplates[2].startsWith("video:FORMATS\t"));
    assert.match(printTemplates[1], /_type,title,duration,is_live,live_status/u);
    assert.match(printTemplates[2], /format_id,ext,vcodec,acodec,width,height,fps,tbr,filesize,filesize_approx,protocol,format_note,has_drm/u);
    assert.equal(printTemplates.some(template => /description|thumbnail|url|http_headers/iu.test(template)), false);
    const metaProxy = metaCall.args[metaCall.args.indexOf("--proxy") + 1];
    assert.match(metaProxy, /^http:\/\/127\.0\.0\.1:\d+$/u);
    assert.equal(metaCall.args.at(-1), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.equal(metaCall.args.some(arg => arg.includes("PL123")), false);
    assert.equal(downloadCall.args.at(-1), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.equal(downloadCall.args[downloadCall.args.indexOf("-f") + 1], "v720+a128");
    assert.equal(downloadCall.args[downloadCall.args.indexOf("--merge-output-format") + 1], "mp4");
    assert.equal(downloadCall.args[downloadCall.args.indexOf("--max-filesize") + 1], String(8 * 1024 * 1024));
    assert.equal(downloadCall.args[downloadCall.args.indexOf("--ffmpeg-location") + 1], "C:\\Tools\\ffmpeg.exe");
    for (const item of tool.spawned) {
      assert.equal(item.options.shell, false);
      assert.equal(item.options.cwd, path.join(stagingReal, "work"));
      assert.equal(item.options.env.HOME, path.join(stagingReal, "work", "home"));
      assert.equal(item.options.env.TEMP, path.join(stagingReal, "work", "tmp"));
      assert.equal(item.options.env.HTTPS_PROXY, metaProxy);
      assert.equal(item.options.env.NO_PROXY, "");
    }
    for (const call of [metaCall, downloadCall]) {
      assert.equal(call.cwd, path.join(stagingReal, "work"));
      for (const key of ["HOME", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"]) {
        assert.ok(String(call.env[key]).startsWith(path.join(stagingReal, "work")), key + "=" + call.env[key]);
      }
      assert.equal(call.env.HTTP_PROXY, metaProxy);
      assert.equal(call.env.HTTPS_PROXY, metaProxy);
      assert.equal(call.env.ALL_PROXY, metaProxy);
      assert.equal(call.env.NO_PROXY, "");
      assert.equal(call.envKeys.some(key => /^(?:JOURNAL_|QA_SECRET|.*(?:COOKIE|SECRET|TOKEN|API_KEY).*)$/iu.test(key)), false,
        "不得继承进程凭据/配置环境变量: " + call.envKeys.filter(key => /JOURNAL|SECRET|TOKEN|COOKIE|API_KEY/iu.test(key)).join(","));
    }
    assert.deepEqual(downloadCall.proxyStatuses, [
      "HTTP/1.1 403 Forbidden", "HTTP/1.1 200 Connection Established"
    ], "子进程经受限代理：私网域名被拒绝，公网目标放行");
  });

  await t.test("尺寸缺失补查一次；仍缺失不下载；播放列表/直播/无合规格式/超限/时长失败", async t => {
    const missing = platformMeta([720]);
    missing.formats = [
      { format_id: "v720", ext: "mp4", vcodec: "avc1", acodec: "none", filesize: 5000 },
      { format_id: "a128", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", filesize: 500 }
    ];
    const recheckStaging = await platformStaging(t, "shiji-platform-adapter-recheck-");
    await tool.configure({ metadata: [{ data: missing }, { data: platformMeta() }], download: { fixturePath } });
    tool.spawned.length = 0;
    const rechecked = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(recheckStaging));
    assert.equal(rechecked.status, "staged", JSON.stringify(rechecked));
    assert.equal(rechecked.metadata.selected.formatSelector, "v720+a128");
    assert.equal(tool.spawned.length, 3);
    assert.deepEqual((await tool.callLog()).map(item => item.phase), ["meta", "meta", "download"]);

    const missingStaging = await platformStaging(t, "shiji-platform-adapter-missing-");
    await tool.configure({ metadata: [{ data: missing }, { data: missing }] });
    tool.spawned.length = 0;
    const failedMissing = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(missingStaging));
    assert.deepEqual(failedMissing, { status: "failed", reason: "platform_format_unavailable", retryable: false });
    assert.equal(tool.spawned.length, 2);
    assert.deepEqual(await readdir(missingStaging), []);

    const cases = [
      ["playlist", { metadata: [{ data: { _type: "playlist", entries: [platformMeta()] } }] },
        { status: "failed", reason: "platform_unsupported_target", retryable: false }, 1],
      ["live", { metadata: [{ data: platformMeta([720], { is_live: true }) }] },
        { status: "failed", reason: "platform_live_unsupported", retryable: false }, 1],
      ["onlyVp9", { metadata: [{ data: platformMeta([720], { formats: [
        rawFormat("v720", 1280, 720, { vcodec: "vp9", ext: "webm" }), audioFormat()
      ] }) }] },
        { status: "failed", reason: "platform_format_unavailable", retryable: false }, 1],
      ["onlyOpusAudio", { metadata: [{ data: platformMeta([720], { formats: [
        rawFormat("v720", 1280, 720, { acodec: "none" }), audioFormat({ format_id: "a251", acodec: "opus" })
      ] }) }] },
        { status: "failed", reason: "platform_format_unavailable", retryable: false }, 1],
      ["drmOnly", { metadata: [{ data: platformMeta([720], { formats: [
        rawFormat("v720", 1280, 720, { acodec: "mp4a.40.2", has_drm: true })
      ] }) }] },
        { status: "failed", reason: "platform_format_unavailable", retryable: false }, 1],
      ["tooLong", { metadata: [{ data: platformMeta([720], { duration: 4000 }) }] },
        { status: "failed", reason: "video_too_long", retryable: false }, 1],
      ["metaTooLarge", { metadata: [{ data: platformMeta([720], { formats: [
        rawFormat("v720", 1280, 720, { filesize: 9000000 }), audioFormat({ filesize: 1000 })
      ] }) }] },
        { status: "failed", reason: "too_large", retryable: false }, 1]
    ];
    for (const [name, cfg, expected, invocationCount] of cases) {
      const staging = await platformStaging(t, "shiji-platform-adapter-" + name + "-");
      await tool.configure(cfg);
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
        .download(adapterJob(staging));
      assert.deepEqual(result, expected, name);
      assert.equal(tool.spawned.length, invocationCount, name + " invocations");
      assert.deepEqual(await readdir(staging), [], name + " 暂存清理");
    }

    // byteLimit 小于 maxVideoBytes 时映射 storage_full（可重试），且不调用下载
    const budgetStaging = await platformStaging(t, "shiji-platform-adapter-budget-");
    await tool.configure({ metadata: [{ data: platformMeta([720]) }] });
    tool.spawned.length = 0;
    const budgetFail = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(budgetStaging, {
        byteLimit: 2048, limits: { maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000 }
      }));
    assert.deepEqual(budgetFail, { status: "failed", reason: "storage_full", retryable: true });
    assert.equal(tool.spawned.length, 1, "预算不足在下载前失败");
    assert.deepEqual(await readdir(budgetStaging), []);
  });

  await t.test("真实子进程缺失工具、退出失败、缺产物/目录产物、超限、取消与超时、输出过大、隔离不可用", async t => {
    const dir = await tempDir(t, "shiji-platform-adapter-failures-");
    // 真实 spawn 缺失工具
    const missingStaging = path.join(dir, "missing-staging");
    await mkdir(missingStaging);
    const missing = await createPlatformAdapter({
      ytdlpPath: path.join(dir, "no-such-ytdlp.cjs"), ffmpegPath: "ffmpeg"
    }).download(adapterJob(missingStaging, { deadline: Date.now() + 8000 }));
    assert.deepEqual(missing, { status: "failed", reason: "platform_tool_unavailable", retryable: true });
    assert.deepEqual(await readdir(missingStaging), []);

    // 非作品 URL / 平台不匹配 / 暂存目录非法 / 隔离不可用，均不启动工具
    const preStaging = path.join(dir, "pre-staging");
    await mkdir(preStaging);
    await tool.configure({ metadata: [{ data: platformMeta() }], download: { fixturePath } });
    tool.spawned.length = 0;
    const adapterPre = createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper });
    assert.equal((await adapterPre.download(adapterJob(preStaging, {
      url: "https://www.youtube.com/playlist?list=PL1"
    }))).reason, "platform_unsupported_target");
    assert.equal((await adapterPre.download(adapterJob(preStaging, {
      url: "https://www.douyin.com/video/7345678901234567890", platform: "youtube"
    }))).reason, "platform_unsupported_target");
    assert.equal((await adapterPre.download(adapterJob("relative/staging"))).reason, "platform_invalid_output");
    assert.equal((await adapterPre.download(adapterJob(path.join(dir, "absent")))).reason, "platform_invalid_output");
    const noProxy = await createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
      createProxy: async () => { throw new Error("listen failed"); }
    }).download(adapterJob(preStaging));
    assert.deepEqual(noProxy, { status: "failed", reason: "platform_isolation_unavailable", retryable: true });
    assert.equal(tool.spawned.length, 0);

    const simpleFailure = async (name, cfg, overrides = {}, expected) => {
      const staging = await platformStaging(t, "shiji-platform-adapter-fail-" + name + "-");
      await tool.configure(cfg);
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, monitorIntervalMs: 15 })
        .download(adapterJob(staging, overrides));
      assert.equal(result.status, "failed", name);
      assert.equal(result.reason, expected.reason, name + ": " + JSON.stringify(result));
      if (expected.retryable !== undefined) assert.equal(result.retryable, expected.retryable, name);
      assert.deepEqual(await readdir(staging), [], name + " 暂存清理");
      return result;
    };
    await simpleFailure("metaExit", { metadata: [{ exitCode: 4, stderr: "ERROR: HTTP Error 403: Forbidden" }] },
      {}, { reason: "platform_failed", retryable: true });
    await simpleFailure("downloadExit", {
      metadata: [{ data: platformMeta() }], download: { exitCode: 1, stderr: "ERROR: unable to download" }
    }, {}, { reason: "platform_failed", retryable: true });
    await simpleFailure("missingOutput", {
      metadata: [{ data: platformMeta() }], download: {}
    }, {}, { reason: "platform_invalid_output", retryable: false });
    await simpleFailure("directoryOutput", {
      metadata: [{ data: platformMeta() }], download: { mkdirOutput: true }
    }, {}, { reason: "platform_invalid_output", retryable: false });
    await simpleFailure("oversize", {
      metadata: [{ data: platformMeta() }], download: { bytes: 4096 }
    }, { byteLimit: 2048 }, { reason: "storage_full", retryable: true });
    await simpleFailure("ffmpegMissing", {
      metadata: [{ data: platformMeta() }],
      download: { exitCode: 1, stderr: "ERROR: ffmpeg is not installed. Aborting" }
    }, {}, { reason: "platform_tool_unavailable", retryable: true });
    await simpleFailure("badJson", { metadata: [{ raw: "not json" }] },
      {}, { reason: "platform_invalid_metadata", retryable: false });
    await simpleFailure("stdoutLimit", { metadata: [{ stdoutBytes: 5 * 1024 * 1024 }] },
      {}, { reason: "platform_invalid_metadata", retryable: false });

    // 取消：真实子进程被终止并清理暂存
    const cancelStaging = await platformStaging(t, "shiji-platform-adapter-cancel-");
    const cancelMarker = path.join(tool.dir, "cancel-started.marker");
    await tool.configure({ metadata: [{ hang: true }], marker: cancelMarker });
    const controller = new AbortController();
    const cancelAdapter = createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper });
    const cancelPromise = cancelAdapter.download(adapterJob(cancelStaging, { signal: controller.signal }));
    const cancelWait = Date.now() + 5000;
    while (Date.now() < cancelWait) {
      try { await lstat(cancelMarker); break; } catch { await sleep(15); }
    }
    await lstat(cancelMarker);
    const cancelStarted = Date.now();
    controller.abort();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.status, "failed");
    assert.equal(cancelled.reason, "aborted");
    assert.ok(Date.now() - cancelStarted < 3500, "取消应终止子进程并快速返回");
    assert.deepEqual(await readdir(cancelStaging), []);

    // 超时：deadline 到期终止子进程
    const timeoutStaging = await platformStaging(t, "shiji-platform-adapter-timeout-");
    const timeoutMarker = path.join(tool.dir, "timeout-started.marker");
    await tool.configure({ metadata: [{ hang: true }], marker: timeoutMarker });
    const timeoutStarted = Date.now();
    const timedOut = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(timeoutStaging, { deadline: Date.now() + 80 }));
    assert.equal(timedOut.status, "failed");
    assert.equal(timedOut.reason, "platform_timeout");
    assert.ok(Date.now() - timeoutStarted < 3500, "超时应终止子进程并快速返回");
    assert.deepEqual(await readdir(timeoutStaging), []);
  });
});

// ---------------------------------------------------------------------------
// R81/R72/R78/R83 归档集成（受控替身校验，保证无 FFmpeg 的 CI 也覆盖）
// ---------------------------------------------------------------------------
test("R81/R72/R78/R83 平台视频归档（受控校验）：混发文章/直链双队列峰值 1、反序与 FIFO、短链逐跳与失败原因、旧链接兼容", async t => {
  await t.test("同条混发平台视频/直链/文章：平台占视频名额时文章先保存，直链等待，发布后各一次", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-mixed-");
    const direct = synthVideo("D", { size: 2048 });
    const platform = synthVideo("P", { size: 2048 });
    const articleTransport = transportRoutes({
      "/tutorial": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC,
      "/real.png": PNG_SPEC,
      "/direct.mp4": { ...videoSpec(direct), delayMs: 60 }
    });
    let releasePlatform;
    const platformGate = new Promise(resolve => { releasePlatform = resolve; });
    let validationActive = 0;
    let validationPeak = 0;
    const adapter = fakePlatformAdapter(async job => {
      await platformGate;
      return await stagePlatformFile(job, platform.body, { title: "合成 YouTube 720p 作品", expectAudio: true });
    });
    const { archive, env } = await openTestArchive(t, {
      dir, transport: articleTransport,
      validateVideo: async filePath => {
        validationActive++;
        validationPeak = Math.max(validationPeak, validationActive);
        try {
          await sleep(30);
          return await validateSynthetic(filePath);
        } finally {
          validationActive--;
        }
      },
      platformAdapter: adapter
    });
    const id = randomUUID();
    const posted = await sendMessage(env, {
      id,
      text: "平台 https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123 直链 https://media.qatopic.dev/direct.mp4 文章 https://blog.qatopic.dev/tutorial"
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const deadline = Date.now() + 5000;
    let mid = null;
    while (Date.now() < deadline) {
      mid = await apiJson(env, `/api/messages/${id}/activity`);
      if (adapter.calls.length === 1 && mid.body?.links?.[2]?.status === "saved") break;
      await sleep(15);
    }
    assert.equal(adapter.calls.length, 1);
    assert.equal(mid.body.links[2].status, "saved");
    assert.equal(mid.body.links[0].status, "running");
    assert.ok(["pending", "running"].includes(mid.body.links[1].status), JSON.stringify(mid.body.links[1]));
    assert.equal(mid.body.links[1].snapshotId, undefined);
    assert.equal(adapter.calls[0].url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.equal(adapter.calls[0].originalUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123");
    assert.equal(adapter.calls[0].quality.targetShortSide, 720);
    const stagingRoot = path.join(await realpath(dir), "archives", "staging");
    assert.ok(adapter.calls[0].stagingDir.startsWith(stagingRoot + path.sep));
    assert.equal(articleTransport.requests.some(req => /youtube|douyin/u.test(req.hostname)), false,
      "平台链接不得走网页抓取");
    releasePlatform();
    const saved = await waitLink(env, id, 0, link => link.status === "saved", { timeout: 8000 });
    const finalState = await waitLink(env, id, 1, link => link.status === "saved", { timeout: 8000 });
    assert.equal(saved.links[0].kind, "video");
    assert.equal(saved.links[0].video.width, 320);
    assert.equal(finalState.links[1].kind, "video");
    assert.equal(finalState.links[2].status, "saved");
    assert.equal(adapter.calls.length, 1, "平台作品只下载一次");
    assert.equal(validationPeak, 1, "视频校验峰值 1");
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 3);
    const manifest = JSON.parse(await readFile(
      path.join(dir, "archives", "snapshots", saved.links[0].snapshotId, "manifest.json"), "utf8"));
    assert.equal(manifest.kind, "video");
    assert.equal(manifest.sourceUrl, "https://www.youtube.com/watch");
    assert.equal(JSON.stringify(manifest).includes("PL123"), false);
    const video = await apiRaw(env, "/api/archives/" + saved.links[0].snapshotId + "/video");
    assert.equal(video.status, 200);
    assert.deepEqual(video.body, platform.body);
    await archive.close();
  });

  await t.test("反向暂停直链：平台排队不提前调用工具；平台作品与短链按 FIFO 各发布一次", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-fifo-");
    const direct = synthVideo("Q", { size: 2048 });
    const videos = {
      rev: synthVideo("R", { size: 2048 }),
      fifo1: synthVideo("S", { size: 2048 }),
      fifo2: synthVideo("T", { size: 2048 }),
      fifo3: synthVideo("U", { size: 2048 })
    };
    let releaseDirect;
    const directGate = new Promise(resolve => { releaseDirect = resolve; });
    const transport = createVideoTransport(options => {
      const url = new URL(options.path, "https://" + options.hostname);
      if (url.pathname === "/direct.mp4") {
        return { ...videoSpec(direct), chunkSize: 512, holdAfterBytes: 512, holdGate: directGate };
      }
      if (url.hostname === "v.douyin.com" && url.pathname === "/shortFifo/") {
        return { status: 302, headers: { location: "https://www.douyin.com/video/7345678901234567891" } };
      }
      if (url.hostname === "www.douyin.com" && url.pathname === "/video/7345678901234567891") {
        return htmlSpec("<html><body>work</body></html>");
      }
      return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
    });
    const order = [];
    let releaseFifo;
    const fifoGate = new Promise(resolve => { releaseFifo = resolve; });
    let fifoStarted = false;
    const adapter = fakePlatformAdapter(async job => {
      order.push("adapter:" + job.url);
      if (job.workId === "bbbbbbbbbbb") {
        fifoStarted = true;
        await fifoGate;
      }
      const video = job.workId === "aaaaaaaaaaa" ? videos.rev
        : job.workId === "bbbbbbbbbbb" ? videos.fifo1
          : job.workId === "7345678901234567890" ? videos.fifo2 : videos.fifo3;
      return await stagePlatformFile(job, video.body, { title: "合成平台视频", expectAudio: true });
    });
    const resolveShortLink = async url => {
      if (url === "https://v.douyin.com/shortFifo/") {
        return { finalUrl: "https://www.douyin.com/video/7345678901234567891" };
      }
      throw new Error("unexpected short link " + url);
    };
    const { archive, env } = await openTestArchive(t, {
      dir, transport, platformAdapter: adapter, resolveShortLink
    });
    try {
      const directId = randomUUID();
      assert.equal((await sendMessage(env, {
        id: directId, text: "慢直链 https://media.qatopic.dev/direct.mp4"
      })).status, 201);
      const heldDeadline = Date.now() + 4000;
      while (Date.now() < heldDeadline) {
        if (transport.responses.some(response =>
          response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted)) break;
        await sleep(10);
      }
      assert.ok(transport.responses.some(response =>
        response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted));
      const revId = randomUUID();
      assert.equal((await sendMessage(env, {
        id: revId, text: "排队平台 https://www.youtube.com/watch?v=aaaaaaaaaaa"
      })).status, 201);
      await sleep(140);
      assert.equal(adapter.calls.length, 0, "直链占用视频名额时不得调用平台工具");
      const waiting = await apiJson(env, `/api/messages/${revId}/activity`);
      assert.ok(["pending", "running"].includes(waiting.body.links[0].status));
      assert.equal(waiting.body.links[0].snapshotId, undefined);
      releaseDirect();
      const revSaved = await waitLink(env, revId, 0, link => link.status === "saved", { timeout: 6000 });
      const directSaved = await waitLink(env, directId, 0, link => link.status === "saved", { timeout: 6000 });
      assert.equal(revSaved.links[0].kind, "video");
      assert.equal(directSaved.links[0].kind, "video");
      assert.equal(adapter.calls.length, 1);
      assert.deepEqual(order, ["adapter:https://www.youtube.com/watch?v=aaaaaaaaaaa"]);

      const fifo1 = randomUUID();
      const fifo2 = randomUUID();
      const fifo3 = randomUUID();
      assert.equal((await sendMessage(env, {
        id: fifo1, text: "FIFO1 https://www.youtube.com/watch?v=bbbbbbbbbbb"
      })).status, 201);
      const fifoStart = Date.now() + 3000;
      while (adapter.calls.length < 2 && Date.now() < fifoStart) await sleep(10);
      assert.equal(adapter.calls.length, 2);
      assert.equal(fifoStarted, true);
      assert.equal((await sendMessage(env, {
        id: fifo2, text: "FIFO2 https://www.douyin.com/video/7345678901234567890"
      })).status, 201);
      assert.equal((await sendMessage(env, {
        id: fifo3, text: "FIFO3 https://v.douyin.com/shortFifo/"
      })).status, 201);
      await sleep(160);
      assert.equal(adapter.calls.length, 2, "视频名额被第一项占用时后续平台任务等待");
      releaseFifo();
      for (const id of [fifo1, fifo2, fifo3]) {
        await waitLink(env, id, 0, link => link.status === "saved", { timeout: 6000 });
      }
      assert.deepEqual(order, [
        "adapter:https://www.youtube.com/watch?v=aaaaaaaaaaa",
        "adapter:https://www.youtube.com/watch?v=bbbbbbbbbbb",
        "adapter:https://www.douyin.com/video/7345678901234567890",
        "adapter:https://www.douyin.com/video/7345678901234567891"
      ]);
      assert.equal(adapter.calls.length, 4);
      assert.equal(adapter.peak(), 1);
      assert.deepEqual(await stageEntries(dir), []);
      assert.equal((await snapshotEntries(dir)).length, 5, "直链 + 4 个平台作品各发布一份快照");
    } finally {
      releaseDirect();
      releaseFifo();
      await archive.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 真实 FFmpeg 平台视频发布/播放/范围/跨账户/重启/备份（无 FFmpeg 时不注册）
// ---------------------------------------------------------------------------
if (ffmpegPath) {
  test("R81/R78/R76/R80 真实 FFmpeg：平台 720p 成片归档、音画解码、范围播放、跨账户 404、重启与备份恢复、静音作品与短链", async t => {
    const fixtures = fixtureState.fixtures;
    const p720 = fixtureState.platform720;
    const dir = await tempDir(t, "shiji-platform-qa-real-");
    const shortTransport = createVideoTransport(options => {
      const url = new URL(options.path, "https://" + options.hostname);
      if (url.hostname === "v.douyin.com" && url.pathname === "/realShort/") {
        return { status: 302, headers: { location: "https://www.douyin.com/video/7345678901234567891" } };
      }
      if (url.hostname === "www.douyin.com" && url.pathname === "/video/7345678901234567891") {
        return htmlSpec("<html><body>work</body></html>");
      }
      return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
    });
    const resolveShortLink = (url, options) => resolveShortLinkUrl(url, {
      ...options, lookup: shortTransport.lookup, request: shortTransport.request
    });
    const makeAdapter = () => fakePlatformAdapter(async job => {
      if (job.workId === "aaaaaaaaaaa") {
        return await stagePlatformFile(job, p720.body, { title: "合成 720p 平台作品", expectAudio: true });
      }
      if (job.workId === "7345678901234567890") {
        return await stagePlatformFile(job, fixtures.noaudio.body, { title: "合成无音轨抖音作品", expectAudio: false });
      }
      return await stagePlatformFile(job, fixtures.av.body, { title: "合成短链抖音作品", expectAudio: true });
    });
    const adapter = makeAdapter();
    const opened = await openTestArchive(t, {
      dir, transport: shortTransport, platformAdapter: adapter,
      validateVideo: null, resolveShortLink
    });
    const { vault, env } = opened;
    const ytId = randomUUID();
    assert.equal((await sendMessage(env, {
      id: ytId, text: "平台播放附言 https://www.youtube.com/watch?v=aaaaaaaaaaa&list=PLSECRET"
    })).status, 201);
    const saved = await waitLink(env, ytId, 0, link => link.status === "saved", { timeout: 15000 });
    const ytLink = saved.links[0];
    assert.equal(ytLink.kind, "video");
    assert.deepEqual(ytLink.video, {
      size: p720.size, durationMs: 1000, width: 1280, height: 720,
      hasAudio: true, videoCodec: "h264", audioCodec: "aac"
    });
    assert.equal(adapter.calls[0].url, "https://www.youtube.com/watch?v=aaaaaaaaaaa");
    assert.equal(adapter.calls[0].originalUrl, "https://www.youtube.com/watch?v=aaaaaaaaaaa&list=PLSECRET");
    const meta = await apiJson(env, "/api/archives/" + ytLink.snapshotId);
    assert.equal(meta.status, 200);
    assert.equal(meta.body.video.sha256, p720.sha256);
    assert.equal(meta.body.video.size, p720.size);
    assert.equal(meta.body.kind, "video");
    const manifestRaw = await readFile(
      path.join(dir, "archives", "snapshots", ytLink.snapshotId, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.sourceUrl, "https://www.youtube.com/watch");
    assert.equal(manifestRaw.includes("PLSECRET"), false);
    assert.equal(manifestRaw.includes("signed.qatopic.dev"), false);
    const full = await apiRaw(env, "/api/archives/" + ytLink.snapshotId + "/video");
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-length"), String(p720.size));
    assert.deepEqual(full.body, p720.body);
    const head = await apiRaw(env, "/api/archives/" + ytLink.snapshotId + "/video", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers.get("content-length"), String(p720.size));
    for (const [range, start, end] of [
      ["bytes=0-63", 0, 63], ["bytes=-40", p720.size - 40, p720.size - 1], ["bytes=100-", 100, p720.size - 1]
    ]) {
      const ranged = await apiRaw(env, "/api/archives/" + ytLink.snapshotId + "/video", { headers: { range } });
      assert.equal(ranged.status, 206, range);
      assert.equal(ranged.headers.get("content-range"), `bytes ${start}-${end}/${p720.size}`);
      assert.deepEqual(ranged.body, p720.body.subarray(start, end + 1));
    }
    const unsatisfied = await apiRaw(env, "/api/archives/" + ytLink.snapshotId + "/video", {
      headers: { range: "bytes=" + p720.size + "-" }
    });
    assert.equal(unsatisfied.status, 416);
    const intruder = await apiRaw(env, "/api/archives/" + ytLink.snapshotId + "/video", { owner: "intruder" });
    assert.equal(intruder.status, 404);
    assert.equal(intruder.headers.get("content-type") === "video/mp4", false);
    assert.equal(intruder.headers.get("content-range"), null);
    assert.equal(intruder.body.includes(p720.body.subarray(0, 16)), false, "不得泄露媒体字节");
    assert.notEqual(intruder.body.length, p720.size);
    const intruderMeta = await apiJson(env, "/api/archives/" + ytLink.snapshotId, { owner: "intruder" });
    assert.equal(intruderMeta.status, 404);

    assert.equal(shortTransport.requests.length, 0, "YouTube 平台归档不得产生原站请求");

    const silentId = randomUUID();
    assert.equal((await sendMessage(env, {
      id: silentId, text: "无音轨平台附言 https://www.douyin.com/video/7345678901234567890"
    })).status, 201);
    const silentSaved = await waitLink(env, silentId, 0, link => link.status === "saved", { timeout: 15000 });
    assert.equal(silentSaved.links[0].kind, "video");
    assert.equal(silentSaved.links[0].video.hasAudio, false);
    assert.equal(silentSaved.links[0].video.audioCodec, null);
    assert.equal(silentSaved.links[0].video.width, 320);
    assert.equal(silentSaved.links[0].video.height, 240);
    const silentMeta = await apiJson(env, "/api/archives/" + silentSaved.links[0].snapshotId);
    assert.equal(silentMeta.status, 200);
    assert.equal(silentMeta.body.video.sha256, fixtures.noaudio.sha256);
    const silentVideo = await apiRaw(env, "/api/archives/" + silentSaved.links[0].snapshotId + "/video");
    assert.deepEqual(silentVideo.body, fixtures.noaudio.body);

    const shortId = randomUUID();
    assert.equal((await sendMessage(env, {
      id: shortId, text: "短链平台附言 https://v.douyin.com/realShort/?share_token=SHORTSECRET"
    })).status, 201);
    const shortSaved = await waitLink(env, shortId, 0, link => link.status === "saved", { timeout: 15000 });
    assert.equal(shortSaved.links[0].url, "https://v.douyin.com/realShort/?share_token=SHORTSECRET");
    assert.equal(shortSaved.links[0].kind, "video");
    assert.equal(adapter.calls.at(-1).url, "https://www.douyin.com/video/7345678901234567891");
    const shortManifest = await readFile(
      path.join(dir, "archives", "snapshots", shortSaved.links[0].snapshotId, "manifest.json"), "utf8");
    assert.equal(shortManifest.includes("SHORTSECRET"), false);
    const shortVideo = await apiRaw(env, "/api/archives/" + shortSaved.links[0].snapshotId + "/video");
    assert.deepEqual(shortVideo.body, fixtures.av.body);
    assert.equal(shortTransport.requests.some(req => req.hostname === "127.0.0.1"), false);
    // 平台归档成片（经真实 FFmpeg 校验发布）实际解码：前后画面变化与约 440Hz 音轨
    const decodedPath = path.join(await tempDir(t, "shiji-platform-qa-decode-"), "served.mp4");
    await writeFile(decodedPath, shortVideo.body);
    const decoded = await inspectDecodedAv(ffmpegPath, decodedPath);
    assert.ok(decoded.first.r > 150 && decoded.first.b < 100, JSON.stringify(decoded.first));
    assert.ok(decoded.second.b > 150 && decoded.second.r < 100, JSON.stringify(decoded.second));
    assert.ok(decoded.rms > 0.02, "rms=" + decoded.rms);
    assert.ok(decoded.approxHz > 380 && decoded.approxHz < 500, "hz=" + decoded.approxHz);

    await opened.archive.close();
    const silentAdapter = fakePlatformAdapter(async () => { throw new Error("published copy must not download again"); });
    const reopened = await openTestArchive(t, {
      dir, vault, platformAdapter: silentAdapter, validateVideo: null
    });
    try {
      await sleep(120);
      assert.equal(silentAdapter.calls.length, 0);
      const again = await apiRaw(reopened.env, "/api/archives/" + ytLink.snapshotId + "/video");
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, p720.body);
      const searched = await apiJson(reopened.env, "/api/search?q=" + encodeURIComponent("平台播放附言"));
      assert.equal(searched.status, 200);
      assert.ok(searched.body.messages.some(message => message.id === ytId));
      const activity = await apiJson(reopened.env, `/api/messages/${ytId}/activity`);
      assert.equal(activity.body.links[0].status, "saved");
      assert.deepEqual(await stageEntries(dir), []);
    } finally {
      await reopened.archive.close();
    }

    const backupDir = path.join(await tempDir(t, "shiji-platform-qa-backup-"), "vault");
    await cp(dir, backupDir, { recursive: true });
    const backupAdapter = fakePlatformAdapter(async () => { throw new Error("backup must be offline"); });
    const backup = await openTestArchive(t, {
      dir: backupDir, platformAdapter: backupAdapter, validateVideo: null
    });
    try {
      const backupVideo = await apiRaw(backup.env, "/api/archives/" + ytLink.snapshotId + "/video");
      assert.equal(backupVideo.status, 200);
      assert.deepEqual(backupVideo.body, p720.body);
      const backupSearch = await apiJson(backup.env, "/api/search?q=" + encodeURIComponent("平台播放附言"));
      assert.ok(backupSearch.body.messages.some(message => message.id === ytId));
      const backupManifest = await readFile(
        path.join(backupDir, "archives", "snapshots", ytLink.snapshotId, "manifest.json"), "utf8");
      assert.equal(backupManifest, manifestRaw);
      assert.equal(backupAdapter.calls.length, 0);
    } finally {
      await backup.archive.close();
    }
  });

  test("R78/R81 真实 FFmpeg 失败与重试：源有声但成片缺音轨报 platform_audio_missing、截断失败保留旧副本，重试成功且静音源正常", async t => {
    const fixtures = fixtureState.fixtures;
    const dir = await tempDir(t, "shiji-platform-qa-real-fail-");
    const returned = { audioMissingCalls: 0 };
    const adapter = fakePlatformAdapter(async job => {
      if (job.workId === "aaaaaaaaaaa") {
        return await stagePlatformFile(job, fixtures.av.body, { title: "旧副本", expectAudio: true });
      }
      if (job.workId === "ccccccccccc") {
        returned.audioMissingCalls++;
        return await stagePlatformFile(job,
          returned.audioMissingCalls === 1 ? fixtures.noaudio.body : fixtures.av.body,
          { title: "音轨重试作品", expectAudio: true });
      }
      if (job.workId === "ddddddddddd") {
        return await stagePlatformFile(job,
          job.attempt > 1 ? fixtures.alt.body : fixtures.truncated.body,
          { title: "截断重试作品", expectAudio: true });
      }
      return await stagePlatformFile(job, fixtures.noaudio.body, { title: "静音作品", expectAudio: false });
    });
    const { archive, env } = await openTestArchive(t, {
      dir, platformAdapter: adapter, validateVideo: null
    });
    try {
      const oldId = randomUUID();
      assert.equal((await sendMessage(env, { id: oldId, text: "旧平台副本 https://www.youtube.com/watch?v=aaaaaaaaaaa" })).status, 201);
      const oldSaved = await waitLink(env, oldId, 0, link => link.status === "saved", { timeout: 15000 });
      const oldSnapshot = oldSaved.links[0].snapshotId;
      assert.deepEqual((await apiRaw(env, "/api/archives/" + oldSnapshot + "/video")).body, fixtures.av.body);

      const missingId = randomUUID();
      assert.equal((await sendMessage(env, { id: missingId, text: "缺音轨 https://www.youtube.com/watch?v=ccccccccccc" })).status, 201);
      const missing = await waitLink(env, missingId, 0, link => link.status === "failed", { timeout: 15000 });
      assert.equal(missing.links[0].errorCode, "platform_audio_missing");
      assert.equal(missing.links[0].reason, "下载结果缺少原声音轨，未保存服务器副本。");
      assert.equal(missing.links[0].canRetry, true);
      assert.equal("snapshotId" in missing.links[0], false);
      assert.deepEqual(await stageEntries(dir), []);
      assert.equal((await snapshotEntries(dir)).length, 1);
      const oldStill = await apiRaw(env, "/api/archives/" + oldSnapshot + "/video");
      assert.equal(oldStill.status, 200);
      assert.deepEqual(oldStill.body, fixtures.av.body);
      const retried = await apiJson(env, `/api/messages/${missingId}/archive/retry`, {
        method: "POST", json: { revision: missing.revision, linkIndex: 0 }
      });
      assert.equal(retried.status, 200, JSON.stringify(retried.body));
      const recovered = await waitLink(env, missingId, 0, link => link.status === "saved", { timeout: 15000 });
      assert.equal(recovered.links[0].kind, "video");
      assert.notEqual(recovered.links[0].snapshotId, oldSnapshot);
      assert.deepEqual((await apiRaw(env, "/api/archives/" + recovered.links[0].snapshotId + "/video")).body, fixtures.av.body);
      assert.deepEqual((await apiRaw(env, "/api/archives/" + oldSnapshot + "/video")).body, fixtures.av.body);
      assert.equal(returned.audioMissingCalls, 2);

      const truncatedId = randomUUID();
      assert.equal((await sendMessage(env, { id: truncatedId, text: "截断视频 https://www.youtube.com/watch?v=ddddddddddd" })).status, 201);
      const truncated = await waitLink(env, truncatedId, 0, link => link.status === "failed", { timeout: 15000 });
      assert.equal(truncated.links[0].errorCode, "video_incomplete");
      assert.equal(truncated.links[0].canRetry, true);
      assert.deepEqual(await stageEntries(dir), []);
      assert.equal((await snapshotEntries(dir)).length, 2);
      const retryTruncated = await apiJson(env, `/api/messages/${truncatedId}/archive/retry`, {
        method: "POST", json: { revision: truncated.revision, linkIndex: 0 }
      });
      assert.equal(retryTruncated.status, 200, JSON.stringify(retryTruncated.body));
      const altSaved = await waitLink(env, truncatedId, 0, link => link.status === "saved", { timeout: 15000 });
      assert.equal(altSaved.links[0].video.width, 160);
      assert.equal(altSaved.links[0].video.height, 120);
      assert.deepEqual((await apiRaw(env, "/api/archives/" + altSaved.links[0].snapshotId + "/video")).body, fixtures.alt.body);

      const silentId = randomUUID();
      assert.equal((await sendMessage(env, { id: silentId, text: "静音源 https://www.youtube.com/watch?v=eeeeeeeeeee" })).status, 201);
      const silent = await waitLink(env, silentId, 0, link => link.status === "saved", { timeout: 15000 });
      assert.equal(silent.links[0].video.hasAudio, false);
      assert.equal(silent.links[0].video.audioCodec, null);
      assert.deepEqual((await apiRaw(env, "/api/archives/" + silent.links[0].snapshotId + "/video")).body, fixtures.noaudio.body);
      assert.deepEqual(await stageEntries(dir), []);
    } finally {
      await archive.close();
    }
  });
}

// ---------------------------------------------------------------------------
// R78/R80/R76 预算、超时、关闭重启、迟到改写、无 FFmpeg 环境
// ---------------------------------------------------------------------------
test("R78/R80/R76 平台视频恢复：存储预算与上限、任务超时重试、关闭取消重启一次、来源改写迟到拒绝、无 FFmpeg 失败保留旧件", async t => {
  await t.test("存储不足与归档上限在调用工具前/接管前失败；恢复空间重试成功且旧暂存清理", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-budget-");
    const video = synthVideo("B", { size: 4096 });
    const adapter = fakePlatformAdapter(async job => await stagePlatformFile(job, video.body, {
      title: "预算视频", expectAudio: true
    }));
    let free = ARCHIVE_LIMITS.minFreeDiskBytes - 1;
    const { archive, env } = await openTestArchive(t, {
      dir, platformAdapter: adapter, freeDiskBytes: async () => free
    });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(env, { id, text: "预算不足 https://www.youtube.com/watch?v=ppppppppppp" })).status, 201);
      const failed = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
      assert.equal(failed.links[0].errorCode, "storage_full");
      assert.equal(failed.links[0].reason, "存储空间不足，暂时无法保存视频。");
      assert.equal(failed.links[0].canRetry, true);
      assert.equal(adapter.calls.length, 0, "无余量时不得调用平台工具");
      assert.deepEqual(await stageEntries(dir), []);

      free = ARCHIVE_LIMITS.minFreeDiskBytes + 1024;
      const retry = await apiJson(env, `/api/messages/${id}/archive/retry`, {
        method: "POST", json: { revision: failed.revision, linkIndex: 0 }
      });
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      const tooBig = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
      assert.equal(tooBig.links[0].errorCode, "storage_full");
      assert.equal(adapter.calls.length, 1);
      assert.equal(adapter.calls[0].byteLimit, 1024);
      assert.equal(adapter.calls[0].limits.maxVideoBytes, ARCHIVE_LIMITS.maxVideoBytes);
      assert.equal(adapter.calls[0].limits.maxVideoDurationMs, ARCHIVE_LIMITS.maxVideoDurationMs);
      assert.deepEqual(await stageEntries(dir), []);
      assert.equal((await snapshotEntries(dir)).length, 0);

      free = ARCHIVE_LIMITS.minFreeDiskBytes + 64 * 1024 * 1024;
      const retry2 = await apiJson(env, `/api/messages/${id}/archive/retry`, {
        method: "POST", json: { revision: tooBig.revision, linkIndex: 0 }
      });
      assert.equal(retry2.status, 200, JSON.stringify(retry2.body));
      const saved = await waitLink(env, id, 0, link => link.status === "saved", { timeout: 6000 });
      assert.equal(saved.links[0].kind, "video");
      assert.equal(adapter.calls.length, 2);
      assert.deepEqual(await stageEntries(dir), []);
      assert.deepEqual((await apiRaw(env, "/api/archives/" + saved.links[0].snapshotId + "/video")).body, video.body);
    } finally {
      await archive.close();
    }

    const dir2 = await tempDir(t, "shiji-platform-qa-archive-limit-");
    const adapter2 = fakePlatformAdapter(async job => await stagePlatformFile(job, video.body, {
      title: "归档上限", expectAudio: true
    }));
    const limited = await openTestArchive(t, {
      dir: dir2, platformAdapter: adapter2, freeDiskBytes: async () => 1024 * 1024 * 1024,
      limits: { ...ARCHIVE_LIMITS, maxArchiveDiskBytes: 2048 }
    });
    try {
      const id2 = randomUUID();
      assert.equal((await sendMessage(limited.env, { id: id2, text: "归档上限 https://www.youtube.com/watch?v=qqqqqqqqqqq" })).status, 201);
      const failed2 = await waitLink(limited.env, id2, 0, link => link.status === "failed", { timeout: 6000 });
      assert.equal(failed2.links[0].errorCode, "storage_full");
      assert.equal(failed2.links[0].canRetry, true);
      assert.equal(adapter2.calls.length, 0, "归档配额已无余量时不得调用平台工具");
      assert.deepEqual(await stageEntries(dir2), []);
      assert.equal((await snapshotEntries(dir2)).length, 0);
    } finally {
      await limited.archive.close();
    }
  });

  await t.test("任务超时终止平台下载并标 platform_timeout，暂存清理，单条重试成功", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-timeout-");
    const video = synthVideo("M", { size: 2048 });
    let calls = 0;
    const adapter = fakePlatformAdapter(job => {
      calls++;
      if (calls === 1) {
        return new Promise(resolve => {
          job.signal.addEventListener("abort", () => resolve({ status: "failed", reason: "aborted", retryable: true }), { once: true });
        });
      }
      return stagePlatformFile(job, video.body, { title: "超时重试", expectAudio: true });
    });
    const { archive, env } = await openTestArchive(t, {
      dir, platformAdapter: adapter,
      limits: { ...ARCHIVE_LIMITS, videoJobTimeoutMs: 120 }
    });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(env, { id, text: "平台超时 https://www.youtube.com/watch?v=rrrrrrrrrrr" })).status, 201);
      const failed = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
      assert.equal(failed.links[0].errorCode, "platform_timeout");
      assert.equal(failed.links[0].reason, "平台视频下载超时，未保存服务器副本。");
      assert.equal(failed.links[0].canRetry, true);
      assert.equal(adapter.calls.length, 1);
      assert.deepEqual(await stageEntries(dir), []);
      const retried = await apiJson(env, `/api/messages/${id}/archive/retry`, {
        method: "POST", json: { revision: failed.revision, linkIndex: 0 }
      });
      assert.equal(retried.status, 200, JSON.stringify(retried.body));
      const saved = await waitLink(env, id, 0, link => link.status === "saved", { timeout: 6000 });
      assert.equal(saved.links[0].kind, "video");
      assert.equal(adapter.calls.length, 2);
      assert.deepEqual(await stageEntries(dir), []);
    } finally {
      await archive.close();
    }
  });

  await t.test("关闭取消在途平台下载、重启恢复只发布一次、发布后重启不再下载；改写来源迟到结果拒绝", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-restart-");
    const video = synthVideo("N", { size: 2048 });
    let firstSignal = null;
    const firstAdapter = fakePlatformAdapter(job => new Promise(resolve => {
      firstSignal = job.signal;
      job.signal.addEventListener("abort", () => resolve({ status: "failed", reason: "aborted", retryable: true }), { once: true });
    }));
    const first = await openTestArchive(t, { dir, platformAdapter: firstAdapter });
    const env = first.env;
    const id = randomUUID();
    assert.equal((await sendMessage(env, { id, text: "平台重启 https://www.youtube.com/watch?v=sssssssssss" })).status, 201);
    const started = Date.now() + 3000;
    while (firstAdapter.calls.length === 0 && Date.now() < started) await sleep(10);
    assert.equal(firstAdapter.calls.length, 1);
    await first.archive.close();
    assert.equal(firstSignal.aborted, true);
    assert.deepEqual(await stageEntries(dir), []);
    const secondAdapter = fakePlatformAdapter(async job => await stagePlatformFile(job, video.body, {
      title: "重启恢复", expectAudio: true
    }));
    const second = await openTestArchive(t, { dir, vault: first.vault, platformAdapter: secondAdapter });
    let snapshotId = null;
    try {
      const saved = await waitLink(second.env, id, 0, link => link.status === "saved", { timeout: 6000 });
      snapshotId = saved.links[0].snapshotId;
      assert.equal(secondAdapter.calls.length, 1);
      assert.equal(secondAdapter.calls[0].url, "https://www.youtube.com/watch?v=sssssssssss");
      assert.deepEqual((await apiRaw(second.env, "/api/archives/" + snapshotId + "/video")).body, video.body);
    } finally {
      await second.archive.close();
    }
    const thirdAdapter = fakePlatformAdapter(async () => { throw new Error("published copy must not download again"); });
    const third = await openTestArchive(t, { dir, vault: first.vault, platformAdapter: thirdAdapter });
    try {
      await sleep(130);
      assert.equal(thirdAdapter.calls.length, 0);
      const again = await apiRaw(third.env, "/api/archives/" + snapshotId + "/video");
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, video.body);
    } finally {
      await third.archive.close();
    }

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const fourthAdapter = fakePlatformAdapter(async job => {
      await gate;
      return await stagePlatformFile(job, video.body, { title: "迟到结果", expectAudio: true });
    });
    const fourth = await openTestArchive(t, { dir, vault: first.vault, platformAdapter: fourthAdapter });
    try {
      const staleId = randomUUID();
      const staleUrl = "https://www.youtube.com/watch?v=ttttttttttt";
      assert.equal((await sendMessage(fourth.env, { id: staleId, text: "平台改写 " + staleUrl })).status, 201);
      const staleStart = Date.now() + 3000;
      while (fourthAdapter.calls.length === 0 && Date.now() < staleStart) await sleep(10);
      assert.equal(fourthAdapter.calls.length, 1);
      const recordPath = path.join(dir, "records", staleId + ".md");
      const rawRecord = await readFile(recordPath, "utf8");
      await writeFile(recordPath, rawRecord.replace(staleUrl, "https://www.youtube.com/watch?v=uuuuuuuuuuu"));
      const snapshotsBefore = (await snapshotEntries(dir)).length;
      release();
      let jobState = null;
      let jobCode = null;
      const staleDeadline = Date.now() + 5000;
      while (Date.now() < staleDeadline) {
        try {
          const db = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
          const row = db.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id = ?").get(staleId);
          db.close();
          jobState = row?.state ?? null;
          jobCode = row?.error_code ?? null;
          if (jobState === "stale" && jobCode === "source_changed") break;
        } catch {}
        await sleep(20);
      }
      assert.equal(jobState, "stale");
      assert.equal(jobCode, "source_changed");
      assert.equal((await snapshotEntries(dir)).length, snapshotsBefore);
      assert.deepEqual(await stageEntries(dir), []);
      const oldCopy = await apiRaw(fourth.env, "/api/archives/" + snapshotId + "/video");
      assert.deepEqual(oldCopy.body, video.body);
    } finally {
      release();
      await fourth.archive.close();
    }
  });

  await t.test("FFmpeg 不可用（无 FFmpeg 环境差异）：平台成片校验失败为 video_tool_unavailable，不发布、清理暂存、旧副本保留", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-noffmpeg-");
    const video = synthVideo("F", { size: 2048 });
    const adapter = fakePlatformAdapter(async job => await stagePlatformFile(job, video.body, {
      title: "无 FFmpeg", expectAudio: true
    }));
    const { archive, env } = await openTestArchive(t, {
      dir, platformAdapter: adapter, validateVideo: null,
      ffmpeg: path.join(dir, "no-such-ffmpeg.exe")
    });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(env, { id, text: "无校验工具 https://www.youtube.com/watch?v=vvvvvvvvvvv" })).status, 201);
      const failed = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
      assert.equal(failed.links[0].errorCode, "video_tool_unavailable");
      assert.equal(failed.links[0].reason, "视频校验工具不可用，未保存服务器副本。");
      assert.equal(failed.links[0].canRetry, true);
      assert.equal("snapshotId" in failed.links[0], false);
      assert.deepEqual(await stageEntries(dir), []);
      assert.equal((await snapshotEntries(dir)).length, 0);
    } finally {
      await archive.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R76/R79 原因码映射、输出越界/接管校验、无适配器与网页旧路径兼容
// ---------------------------------------------------------------------------
test("R76/R79 平台失败原因码、越界/异常暂存输出拒绝、无适配器降级与旧网页链接分类不变", async t => {
  await t.test("适配器失败原因码逐项映射与文案，失败不发布不留暂存", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-reasons-");
    const reasons = {
      platform_tool_unavailable: "平台下载工具不可用，未保存服务器副本。",
      platform_isolation_unavailable: "网络限制不可用，未下载平台视频。",
      platform_format_unavailable: "没有符合手机播放和原声音轨要求且可用的清晰度。",
      platform_audio_missing: "下载结果缺少原声音轨，未保存服务器副本。",
      platform_invalid_metadata: "平台返回的信息无法识别，未保存服务器副本。",
      platform_invalid_output: "平台下载结果无效，未保存服务器副本。",
      platform_unsupported_target: "链接未指向单个作品，未下载。",
      platform_failed: "平台视频下载失败，未保存服务器副本。",
      platform_live_unsupported: "暂不支持归档直播或首播。",
      platform_timeout: "平台视频下载超时，未保存服务器副本。",
      storage_full: "存储空间不足，暂时无法保存视频。",
      too_large: "内容超过保存上限。",
      video_too_long: "视频时长超过保存上限。",
      blocked_address: "不是可访问的公网地址。",
      blocked_hostname: "不是可访问的公网地址。",
      credentials_url: "不支持带登录信息的网址。"
    };
    const rawMappings = [
      ["platform_tool_unavailable", "platform_tool_unavailable"],
      ["platform_isolation_unavailable", "platform_isolation_unavailable"],
      ["platform_format_unavailable", "platform_format_unavailable"],
      ["platform_audio_missing", "platform_audio_missing"],
      ["platform_invalid_metadata", "platform_invalid_metadata"],
      ["platform_invalid_output", "platform_invalid_output"],
      ["platform_unsupported_target", "platform_unsupported_target"],
      ["platform_failed", "platform_failed"],
      ["platform_live_unsupported", "platform_live_unsupported"],
      ["platform_timeout", "platform_timeout"],
      ["timeout", "platform_timeout"],
      ["storage_full", "storage_full"],
      ["too_large", "too_large"],
      ["video_too_long", "video_too_long"],
      ["blocked_address", "blocked_address"],
      ["blocked_hostname", "blocked_hostname"],
      ["credentials_url", "credentials_url"],
      ["unknown_reason_xyz", "platform_failed"]
    ];
    const queue = rawMappings.map(item => item[0]);
    const adapterQueue = fakePlatformAdapter(async () => {
      const raw = queue.shift();
      return { status: "failed", reason: raw, retryable: true };
    });
    const { archive, env } = await openTestArchive(t, { dir, platformAdapter: adapterQueue });
    try {
      let index = 0;
      for (const [raw, expectedCode] of rawMappings) {
        const workId = "x" + String(index++).padStart(10, "0");
        const id = randomUUID();
        const posted = await sendMessage(env, {
          id, text: "原因 " + expectedCode + " https://www.youtube.com/watch?v=" + workId
        });
        assert.equal(posted.status, 201, JSON.stringify(posted.body));
        const failed = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
        assert.equal(failed.links[0].errorCode, expectedCode, raw);
        assert.equal(failed.links[0].reason, reasons[expectedCode], raw);
        assert.equal(failed.links[0].canRetry, true, raw);
        assert.equal("snapshotId" in failed.links[0], false, raw);
        assert.deepEqual(await stageEntries(dir), [], raw);
      }
      assert.equal((await snapshotEntries(dir)).length, 0);

      const anomalies = new Map([
        ["wwwwwwwwww1", async () => { throw new Error("adapter crashed"); }],
        ["wwwwwwwwww2", async () => null],
        ["wwwwwwwwww3", async () => ({ status: "failed" })]
      ]);
      adapterQueue.download = async job => anomalies.get(job.workId)(job);
      for (const [name, workId] of [["throw", "wwwwwwwwww1"], ["null", "wwwwwwwwww2"], ["empty", "wwwwwwwwww3"]]) {
        const id = randomUUID();
        assert.equal((await sendMessage(env, { id, text: "异常 " + name + " https://www.youtube.com/watch?v=" + workId })).status, 201);
        const failed = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
        assert.equal(failed.links[0].errorCode, "platform_failed", name);
        assert.equal(failed.links[0].reason, "平台视频下载失败，未保存服务器副本。", name);
        assert.deepEqual(await stageEntries(dir), []);
      }
    } finally {
      await archive.close();
    }
  });

  await t.test("越界/空/目录/相对穿越输出拒绝 platform_invalid_output；嵌套合法产物被接管并清理其他暂存内容", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-output-");
    const video = synthVideo("O", { size: 2048 });
    const outside = path.join(dir, "outside.mp4");
    await writeFile(outside, video.body);
    const escape = path.join(dir, "archives", "escape.mp4");
    const adapter = fakePlatformAdapter(async job => {
      if (job.workId === "outside0001") {
        return { status: "staged", file: outside, metadata: { title: "越界", expectAudio: true } };
      }
      if (job.workId === "traversal01") {
        await mkdir(path.dirname(escape), { recursive: true });
        await writeFile(escape, video.body);
        return { status: "staged", file: "./../escape.mp4", metadata: { title: "穿越", expectAudio: true } };
      }
      if (job.workId === "emptyyyyyy1") {
        const empty = path.join(job.stagingDir, "empty.mp4");
        await writeFile(empty, Buffer.alloc(0));
        return { status: "staged", file: empty, metadata: { title: "空文件", expectAudio: true } };
      }
      if (job.workId === "directory01") {
        const folder = path.join(job.stagingDir, "folder.mp4");
        await mkdir(folder, { recursive: true });
        return { status: "staged", file: folder, metadata: { title: "目录", expectAudio: true } };
      }
      if (job.workId === "nulpath0001") {
        return { status: "staged", file: path.join(job.stagingDir, "bad\0.mp4"), metadata: { title: "空字节", expectAudio: true } };
      }
      const nested = path.join(job.stagingDir, "sub", "dir", "result.mp4");
      await mkdir(path.dirname(nested), { recursive: true });
      await writeFile(nested, video.body);
      await writeFile(path.join(job.stagingDir, "junk.bin"), "junk");
      await mkdir(path.join(job.stagingDir, "work-stray"), { recursive: true });
      await writeFile(path.join(job.stagingDir, "work-stray", "tmp.part"), "part");
      return { status: "staged", file: "sub/dir/result.mp4", metadata: { title: "嵌套合法产物", expectAudio: true } };
    });
    const { archive, env } = await openTestArchive(t, { dir, platformAdapter: adapter });
    try {
      for (const [workId, name] of [
        ["outside0001", "绝对越界"], ["traversal01", "相对穿越"], ["emptyyyyyy1", "空文件"],
        ["directory01", "目录"], ["nulpath0001", "空字节路径"]
      ]) {
        const id = randomUUID();
        assert.equal((await sendMessage(env, { id, text: name + " https://www.youtube.com/watch?v=" + workId })).status, 201);
        const failed = await waitLink(env, id, 0, link => link.status === "failed", { timeout: 6000 });
        assert.equal(failed.links[0].errorCode, "platform_invalid_output", name);
        assert.equal(failed.links[0].reason, "平台下载结果无效，未保存服务器副本。", name);
        assert.deepEqual(await stageEntries(dir), [], name);
      }
      assert.deepEqual(await readFile(outside), video.body, "越界文件不得被改动");
      assert.deepEqual(await readFile(escape), video.body, "穿越文件不得被改动");
      assert.equal((await snapshotEntries(dir)).length, 0);

      const okId = randomUUID();
      assert.equal((await sendMessage(env, { id: okId, text: "嵌套产物 https://www.youtube.com/watch?v=nestedok001" })).status, 201);
      const saved = await waitLink(env, okId, 0, link => link.status === "saved", { timeout: 6000 });
      assert.equal(saved.links[0].kind, "video");
      assert.deepEqual(await stageEntries(dir), [], "接管后清理其他暂存内容与空暂存目录");
      assert.deepEqual((await apiRaw(env, "/api/archives/" + saved.links[0].snapshotId + "/video")).body, video.body);
    } finally {
      await archive.close();
    }
  });

  await t.test("未注入适配器：平台链接明确工具不可用，频道/列表/note/书签/直链仍按原分类；历史消息不自动触发", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-legacy-");
    const direct = synthVideo("L", { size: 2048 });
    const transport = transportRoutes({
      "www.youtube.com/@channel": htmlSpec(HOME_HTML),
      "www.youtube.com/playlist": htmlSpec(HOME_HTML),
      "www.douyin.com/note/7345678901234567890": htmlSpec(HOME_HTML),
      "media.qatopic.dev/ok.mp4": videoSpec(direct)
    });
    let shortResolveCalls = 0;
    const { archive, env } = await openTestArchive(t, {
      dir, transport,
      resolveShortLink: async url => {
        shortResolveCalls++;
        assert.equal(url, "https://v.douyin.com/abcdefgh/");
        return { finalUrl: "https://www.douyin.com/video/7345678901234567891" };
      }
    });
    try {
      const id = randomUUID();
      const text = [
        "频道 https://www.youtube.com/@channel",
        "列表 https://www.youtube.com/playlist?list=PL1",
        "笔记 https://www.douyin.com/note/7345678901234567890",
        "作品 https://www.youtube.com/watch?v=hhhhhhhhhhh",
        "抖音 https://www.douyin.com/video/7345678901234567890",
        "短链 https://v.douyin.com/abcdefgh/",
        "直链 https://media.qatopic.dev/ok.mp4"
      ].join(" ");
      assert.equal((await sendMessage(env, { id, text })).status, 201);
      const settled = await waitActivity(env, id, links => links.length === 7 && links.every(link =>
        ["saved", "failed", "bookmark", "uncertain"].includes(link.status)), { timeout: 8000 });
      for (const index of [0, 1, 2]) {
        assert.notEqual(settled.links[index].status, "failed", "旧网页链接不应失败: " + JSON.stringify(settled.links[index]));
        assert.ok(["bookmark", "saved"].includes(settled.links[index].status), JSON.stringify(settled.links[index]));
      }
      for (const index of [3, 4, 5]) {
        assert.equal(settled.links[index].status, "failed", JSON.stringify(settled.links[index]));
        assert.equal(settled.links[index].errorCode, "platform_tool_unavailable");
        assert.equal(settled.links[index].reason, "平台下载工具不可用，未保存服务器副本。");
        assert.equal(settled.links[index].canRetry, true);
      }
      assert.equal(settled.links[6].status, "saved");
      assert.equal(settled.links[6].kind, "video");
      assert.deepEqual((await apiRaw(env, "/api/archives/" + settled.links[6].snapshotId + "/video")).body, direct.body);
      assert.ok(transport.requests.some(req => req.path === "/@channel"));
      assert.ok(transport.requests.some(req => req.path.startsWith("/playlist")));
      assert.ok(transport.requests.some(req => req.path === "/note/7345678901234567890"));
      assert.equal(transport.requests.some(req => /watch|video\/|v\.douyin/u.test(req.path)), false);
      assert.equal(shortResolveCalls, 1, "短链经逐跳解析后再遇到适配器缺失");
      assert.deepEqual(await stageEntries(dir), []);

      const historyDir = await tempDir(t, "shiji-platform-qa-history-");
      const historyVault = await openVault(historyDir);
      const historyId = randomUUID();
      assert.equal((await sendMessage({ JOURNAL: historyVault }, {
        id: historyId, text: "历史平台 https://www.youtube.com/watch?v=iiiiiiiiiii"
      })).status, 201);
      // 模拟历史笔记：没有待派发的 archive-outbox 标记，仅原话保留在 Vault 中。
      await historyVault.consumeArchiveOutbox(historyId);
      const historyAdapter = fakePlatformAdapter(async () => { throw new Error("history must not download"); });
      const historyOpened = await openTestArchive(t, {
        dir: historyDir, vault: historyVault, platformAdapter: historyAdapter
      });
      try {
        await sleep(160);
        assert.equal(historyAdapter.calls.length, 0);
        assert.deepEqual(await stageEntries(historyDir), []);
        assert.equal((await snapshotEntries(historyDir)).length, 0);
      } finally {
        await historyOpened.archive.close();
      }
    } finally {
      await archive.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R80/R56 交付范围与 local.mjs 注入
// ---------------------------------------------------------------------------
test("R80/R56 第三包范围：运行时清单与依赖未越界，真实 local.mjs 注入缺失 yt-dlp 时平台链接明确失败并保留原话", async t => {
  for (const file of [
    "archive-platform.mjs", "archive-platform-adapter.mjs", "archive-network-proxy.mjs",
    "archive.mjs", "archive-fetch.mjs", "archive-store.mjs", "archive-video.mjs", "local.mjs"
  ]) {
    assert.ok(RUNTIME_ROOT_FILES.includes(file), "RUNTIME_ROOT_FILES 必须包含 " + file);
  }
  const pkg = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@mozilla/readability", "linkedom", "yaml"]);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ["acorn", "esbuild", "eslint", "globals"]);
  assert.equal(pkg.dependencies["yt-dlp"], undefined);
  const lock = JSON.parse(await readFile(path.join(projectRoot, "package-lock.json"), "utf8"));
  for (const name of ["@mozilla/readability", "linkedom", "yaml"]) {
    assert.ok(lock.packages["node_modules/" + name], "lock 必须锁定生产依赖 " + name);
  }
  for (const file of ["archive-platform.mjs", "archive-platform-adapter.mjs", "archive-network-proxy.mjs"]) {
    const source = await readFile(path.join(projectRoot, file), "utf8");
    for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/gu)) {
      const specifier = match[1];
      assert.ok(specifier.startsWith("node:") || specifier.startsWith("./"),
        file + " 不得引入未声明依赖: " + specifier);
      if (specifier.startsWith("./")) {
        await lstat(path.join(projectRoot, specifier));
      }
    }
  }

  const dir = await tempDir(t, "shiji-platform-qa-local-");
  const stderrRef = { value: "" };
  const missingTool = path.join(dir, "no-such-yt-dlp.exe");
  const child = spawn(process.execPath, ["local.mjs"], {
    cwd: projectRoot,
    env: createServiceEnv({
      PORT: "0", JOURNAL_VAULT: dir, JOURNAL_YTDLP: missingTool,
      JOURNAL_FFMPEG: path.join(dir, "no-such-ffmpeg.exe")
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("local.mjs did not start: " + stderrRef.value)), 15000);
      child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
      child.stdout.setEncoding("utf8").on("data", chunk => {
        const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/u);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => { clearTimeout(timer); reject(new Error("local.mjs exited " + code + ": " + stderrRef.value)); });
    });
    const text = "本地平台缺工具附言 https://www.youtube.com/watch?v=jjjjjjjjjjj&list=PLKEEP";
    const form = new FormData();
    const messageId = randomUUID();
    form.set("id", messageId);
    form.set("text", text);
    form.set("category", "随手聊");
    const post = await fetch(base + "/api/messages", { method: "POST", body: form });
    const posted = await post.json();
    assert.equal(post.status, 201, JSON.stringify(posted));
    assert.equal(posted.message.id, messageId);
    let activity = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const response = await fetch(base + "/api/messages/" + messageId + "/activity");
      activity = await response.json();
      if (activity.links?.[0]?.status === "failed") break;
      await sleep(40);
    }
    assert.equal(activity?.links?.[0]?.status, "failed", JSON.stringify(activity));
    assert.equal(activity.links[0].errorCode, "platform_tool_unavailable");
    assert.equal(activity.links[0].reason, "平台下载工具不可用，未保存服务器副本。");
    assert.equal(activity.links[0].url, "https://www.youtube.com/watch?v=jjjjjjjjjjj&list=PLKEEP");
    assert.equal(activity.links[0].canRetry, true);
    assert.equal("snapshotId" in activity.links[0], false);
    const listed = await (await fetch(base + "/api/messages")).json();
    const stored = listed.messages.find(message => message.id === messageId);
    assert.ok(stored, "消息原话必须保留");
    assert.equal(stored.text, text);
    const staging = await readdir(path.join(dir, "archives", "staging")).catch(() => []);
    assert.deepEqual(staging, []);
  } finally {
    await stopService(child, "platform.qa.test local.mjs").catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 2026-12-26 补修：混合合格未知尺寸补查与收窄回退（b4f5e8c / b3c5890）
// ---------------------------------------------------------------------------
test("R81 补查范围独立边界：混合合格未知尺寸标记、不适用格式不触发、显式超限优先与候选合并", () => {
  const audio = (over = {}) => ({
    format_id: "a128", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", filesize: 500, protocol: "https", ...over
  });
  const known360 = (over = {}) => rawFormat("v360", 640, 360, { filesize: 5000, ...over });
  const unknown720 = (over = {}) => rawFormat("v720", null, null, { filesize: 7000, ...over });

  const allKnown = selectFrom({
    formats: [known360(), rawFormat("v720", 1280, 720, { filesize: 7000 }), audio()]
  });
  assert.equal(allKnown.ok, true);
  assert.equal(allKnown.videoFormatId, "v720");
  assert.equal(allKnown.needsSizeRecheck, false);

  const mixed360 = selectFrom({ formats: [known360(), unknown720(), audio()] });
  assert.equal(mixed360.ok, true);
  assert.equal(mixed360.videoFormatId, "v360");
  assert.equal(mixed360.shortSide, 360);
  assert.equal(mixed360.formatSelector, "v360+a128");
  assert.equal(mixed360.needsSizeRecheck, true, "合格未知尺寸候选与已知候选并存必须标记补查");

  const mixedKnown720 = selectFrom({
    formats: [rawFormat("v720", 1280, 720, { filesize: 7000 }), unknown720({ format_id: "v360" }), audio()]
  });
  assert.equal(mixedKnown720.ok, true);
  assert.equal(mixedKnown720.videoFormatId, "v720");
  assert.equal(mixedKnown720.needsSizeRecheck, true);
  assert.equal(mixedKnown720.formatSelector, "v720+a128");

  for (const formats of [
    [known360(), rawFormat("v720", 1280, null, { filesize: 7000 }), audio()],
    [known360(), rawFormat("v720", 0, 720, { filesize: 7000 }), audio()],
    [known360(), rawFormat("v720", null, 720, { filesize: 7000 }), audio()]
  ]) {
    const partial = selectFrom({ formats });
    assert.equal(partial.ok, true);
    assert.equal(partial.videoFormatId, "v360");
    assert.equal(partial.needsSizeRecheck, true, "缺少任一维尺寸或 0 尺寸均视为未知");
  }

  const unknownOnly = selectFrom({
    formats: [unknown720(), audio(), { format_id: "cover", ext: "jpg", vcodec: "mjpeg", acodec: "none", filesize: 10 }]
  });
  assert.equal(unknownOnly.ok, false);
  assert.equal(unknownOnly.code, "size_unknown");

  const inapplicable = selectFrom({
    formats: [
      known360(),
      unknown720({ format_id: "unk_vp9", vcodec: "vp9" }),
      unknown720({ format_id: "unk_av1", vcodec: "av01.0.05M.08" }),
      unknown720({ format_id: "unk_webm", ext: "webm" }),
      unknown720({ format_id: "unk_drm", has_drm: true }),
      unknown720({ format_id: "unk_thumb", ext: "jpg", vcodec: "mjpeg" }),
      unknown720({ format_id: "unk_story", ext: "mhtml", format_note: "storyboard", protocol: "mhtml" }),
      unknown720({ format_id: "unk_mp3", acodec: "mp3" }),
      { format_id: "unk_opus", ext: "m4a", vcodec: "none", acodec: "opus", filesize: 100 },
      unknown720({ format_id: "unk_big", filesize: 9 * 1024 * 1024 }),
      audio()
    ]
  });
  assert.equal(inapplicable.ok, true);
  assert.equal(inapplicable.videoFormatId, "v360");
  assert.equal(inapplicable.formatSelector, "v360+a128");
  assert.equal(inapplicable.needsSizeRecheck, false, "不适用/超限/非音视频未知候选不得触发补查");

  assert.equal(selectFrom({
    formats: [
      unknown720({ format_id: "u1", ext: "jpg", vcodec: "mjpeg" }),
      unknown720({ format_id: "u2", vcodec: "vp9" }),
      unknown720({ format_id: "u3", has_drm: true })
    ]
  }).code, "no_video_format");
  assert.equal(selectFrom({
    formats: [
      known360(),
      unknown720({ format_id: "unk_opus_v", acodec: "none" }),
      audio({ format_id: "a_opus", acodec: "opus" })
    ]
  }).code, "audio_unavailable");

  // 无可用已知候选时显式超限优先于未知尺寸
  assert.equal(selectFrom({
    formats: [known360({ filesize: 9000 }), unknown720({ filesize: 1000 }), audio()]
  }, { byteLimit: 5000 }).code, "too_large");
  assert.equal(selectFrom({
    formats: [known360({ filesize: 9000 }), unknown720({ filesize: 5500 }), audio({ filesize: 500 })]
  }, { byteLimit: 6000 }).code, "too_large");

  // 候选合并：按 format id 合并，右值已知尺寸/大小优先，未知/null 不覆盖左值已知值，保留左侧部分候选
  const left = normalizePlatformCandidates({
    title: "左标题", duration: 10, is_live: false,
    formats: [rawFormat("v360", 640, 360, { filesize: 5000 }), rawFormat("v720", null, null, { filesize: 7000 }), audio()]
  });
  const right = normalizePlatformCandidates({
    title: "右标题", duration: 12, is_live: false,
    formats: [
      rawFormat("v720", 1280, 720, { filesize: 8000 }),
      audio(),
      rawFormat("v1080", 1920, 1080, { filesize: 20000 }),
      { format_id: "bad id", ext: "mp4", vcodec: "avc1", width: 1, height: 1 }
    ]
  });
  const leftCopy = JSON.parse(JSON.stringify(left));
  const rightCopy = JSON.parse(JSON.stringify(right));
  const merged = mergePlatformCandidates(left, right);
  assert.deepEqual(left, leftCopy, "合并不得修改左侧输入");
  assert.deepEqual(right, rightCopy, "合并不得修改右侧输入");
  assert.equal(merged.title, "右标题");
  assert.equal(merged.durationMs, 12000);
  assert.equal(merged.isPlaylist, false);
  assert.equal(merged.isLive, false);
  assert.deepEqual(merged.formats.map(item => item.formatId), ["v360", "v720", "a128", "v1080"]);
  assert.equal(merged.formats.find(item => item.formatId === "v720").width, 1280);
  assert.equal(merged.formats.find(item => item.formatId === "v720").height, 720);
  assert.equal(merged.formats.find(item => item.formatId === "v720").bytes, 8000);
  assert.equal(merged.formats.find(item => item.formatId === "v360").width, 640);
  assert.equal(merged.formats.find(item => item.formatId === "v360").bytes, 5000);
  assert.equal(merged.formats.find(item => item.formatId === "a128").bytes, 500);
  const mergedSelection = selectPlatformFormat({
    formats: merged.formats, durationMs: merged.durationMs,
    maxDurationMs: 3600000, byteLimit: 8 * 1024 * 1024
  });
  assert.equal(mergedSelection.ok, true);
  assert.equal(mergedSelection.videoFormatId, "v720");
  assert.equal(mergedSelection.formatSelector, "v720+a128");

  // 右侧部分缺失/仍未知：保留左侧已知候选；右侧未知/null 不抹掉左侧已知尺寸/大小
  const partial = mergePlatformCandidates(left, normalizePlatformCandidates({
    title: "部分补查", duration: 11, formats: [rawFormat("v720", null, null, { filesize: null })]
  }));
  assert.equal(partial.formats.some(item => item.formatId === "v360"), true);
  assert.equal(partial.formats.find(item => item.formatId === "v720").width, null);
  assert.equal(partial.formats.find(item => item.formatId === "v720").bytes, 7000);
  const partialSelection = selectPlatformFormat({
    formats: partial.formats, durationMs: partial.durationMs, maxDurationMs: 3600000, byteLimit: 8 * 1024 * 1024
  });
  assert.equal(partialSelection.ok, true);
  assert.equal(partialSelection.videoFormatId, "v360");
  assert.equal(partialSelection.needsSizeRecheck, true);

  const knownLeft = normalizePlatformCandidates({
    title: "L", duration: 5, is_live: false,
    formats: [rawFormat("v720", 1280, 720, { filesize: 8000 })]
  });
  const unknownRight = mergePlatformCandidates(knownLeft, normalizePlatformCandidates({
    title: "", duration: null, is_live: true,
    formats: [rawFormat("v720", null, null, { ext: "webm", filesize: null })]
  }));
  const preserved = unknownRight.formats.find(item => item.formatId === "v720");
  assert.equal(preserved.width, 1280);
  assert.equal(preserved.height, 720);
  assert.equal(preserved.bytes, 8000);
  assert.equal(preserved.ext, "webm");
  assert.equal(unknownRight.title, "L");
  assert.equal(unknownRight.durationMs, 5000);
  assert.equal(unknownRight.isLive, true);
  assert.equal(unknownRight.isPlaylist, false);
  assert.equal(mergePlatformCandidates(left, { isPlaylist: true, formats: [] }).isPlaylist, true);

  assert.deepEqual(mergePlatformCandidates(null, right), right);
  assert.deepEqual(mergePlatformCandidates(left, null), left);
  assert.equal(mergePlatformCandidates(null, null), null);
});

test("R81 补查独立回归（真实子进程+真实代理）：混合尺寸补查合并、仍未知取最优已知、可恢复失败回退、取消/阻断/直播/播放列表/超限/不可用停止下载", async t => {
  const tool = await writeFakeYtdlp(t);
  const fixtureBytes = fakeMp4("B", 2048).body;
  const fixturePath = path.join(tool.dir, "recheck-fixture.mp4");
  await writeFile(fixturePath, fixtureBytes);
  const fmt = (id, width, height, over = {}) => ({
    format_id: id, ext: "mp4", vcodec: "avc1", acodec: "none",
    width, height, fps: 30, tbr: 100, filesize: 5000, protocol: "https", ...over
  });
  const aud = (over = {}) => ({
    format_id: "a128", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2",
    filesize: 500, protocol: "https", ...over
  });
  const adapterMeta = (formats, over = {}) => ({ title: "补查作品", duration: 12, is_live: false, formats, ...over });
  const mixedMeta = (over = {}) => adapterMeta([
    fmt("v360", 640, 360, { filesize: 5000 }),
    fmt("v720", null, null, { filesize: 7000 }),
    aud()
  ], over);
  const runCase = async (name, cfg, { jobOverrides = {}, adapterOptions = {}, configureDownload = true } = {}) => {
    const staging = await platformStaging(t, "shiji-platform-qa-recheck-" + name + "-");
    const config = { ...cfg };
    if (configureDownload && !config.download) config.download = { fixturePath };
    await tool.configure(config);
    tool.spawned.length = 0;
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, monitorIntervalMs: 20, ...adapterOptions
    });
    const result = await adapter.download(adapterJob(staging, {
      deadline: Date.now() + 30000,
      ...jobOverrides
    }));
    return { result, staging, log: await tool.callLog(), spawned: tool.spawned.slice() };
  };

  await t.test("混合已知 360 + 未知 720 补查一次：补齐 720 选 720（部分元数据合并保留 360）；仍未知取 360；全已知不补查；不适用未知格式不补查", async () => {
    const filled = await runCase("filled-partial", {
      metadata: [{ data: mixedMeta() }, { data: adapterMeta([fmt("v720", 1280, 720, { filesize: 7000 }), aud()]) }]
    });
    assert.equal(filled.result.status, "staged", JSON.stringify(filled.result));
    assert.equal(filled.result.metadata.selected.formatSelector, "v720+a128");
    assert.equal(filled.result.metadata.selected.shortSide, 720);
    assert.equal(filled.result.metadata.selected.width, 1280);
    assert.equal(filled.result.metadata.selected.height, 720);
    assert.equal(filled.result.metadata.selected.estimatedBytes, 7500);
    assert.deepEqual(await readFile(filled.result.file), fixtureBytes);
    assert.deepEqual(filled.log.map(item => item.phase), ["meta", "meta", "download"]);
    assert.equal(filled.log[2].args[filled.log[2].args.indexOf("-f") + 1], "v720+a128");
    assert.equal(filled.log[2].args.at(-1), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.deepEqual(await readdir(filled.staging), ["platform.mp4"]);

    const stillUnknown = await runCase("still-unknown", {
      metadata: [{ data: mixedMeta() }, { data: mixedMeta() }]
    });
    assert.equal(stillUnknown.result.status, "staged", JSON.stringify(stillUnknown.result));
    assert.equal(stillUnknown.result.metadata.selected.formatSelector, "v360+a128");
    assert.equal(stillUnknown.result.metadata.selected.shortSide, 360);
    assert.deepEqual(stillUnknown.log.map(item => item.phase), ["meta", "meta", "download"]);
    assert.equal(stillUnknown.log[2].args[stillUnknown.log[2].args.indexOf("-f") + 1], "v360+a128");
    assert.deepEqual(await readdir(stillUnknown.staging), ["platform.mp4"]);

    const alreadyKnown = await runCase("all-known", {
      metadata: [{ data: adapterMeta([
        fmt("v360", 640, 360, { filesize: 5000 }),
        fmt("v720", 1280, 720, { filesize: 7000 }),
        aud()
      ]) }]
    });
    assert.equal(alreadyKnown.result.status, "staged", JSON.stringify(alreadyKnown.result));
    assert.equal(alreadyKnown.result.metadata.selected.formatSelector, "v720+a128");
    assert.deepEqual(alreadyKnown.log.map(item => item.phase), ["meta", "download"]);
    assert.equal(alreadyKnown.spawned.length, 2);

    const inapplicable = await runCase("inapplicable", {
      metadata: [{ data: adapterMeta([
        fmt("v360", 640, 360, { filesize: 5000 }),
        fmt("unkvp9", null, null, { vcodec: "vp9" }),
        fmt("unkdrm", null, null, { has_drm: true }),
        { format_id: "unkjpg", ext: "jpg", vcodec: "mjpeg", acodec: "none", width: null, height: null, filesize: 10 },
        { format_id: "unkopus", ext: "m4a", vcodec: "none", acodec: "opus", width: null, height: null, filesize: 100 },
        fmt("unkbig", null, null, { filesize: 9 * 1024 * 1024 }),
        aud()
      ]) }]
    });
    assert.equal(inapplicable.result.status, "staged", JSON.stringify(inapplicable.result));
    assert.equal(inapplicable.result.metadata.selected.formatSelector, "v360+a128");
    assert.deepEqual(inapplicable.log.map(item => item.phase), ["meta", "download"]);
    assert.equal(inapplicable.spawned.length, 2);
  });

  await t.test("可恢复查询失败仅限 platform_failed / platform_timeout / dns_failed 且旧已知候选有效时回退；无已知候选不回退", async () => {
    for (const [name, cfg, adapterOptions] of [
      ["platform-failed", { metadata: [{ data: mixedMeta() }, { exitCode: 1, stderr: "ERROR: network down" }] }, {}],
      // 同一 metadataTimeoutMs 也覆盖首次元数据；并行全量运行时给子进程启动留足余量。
      ["platform-timeout", {
        metadata: [{ data: mixedMeta() }, { hang: true }],
        marker: path.join(tool.dir, "recheck-timeout.marker")
      }, { metadataTimeoutMs: 1500 }],
      ["dns-failed", { metadata: [{ data: mixedMeta() }, { exitCode: 1, stderr: "ERROR: dns down" }] }, {
        createProxy: async () => ({
          url: "http://127.0.0.1:9", denials: () => ["dns_failed"], close: async () => {}
        })
      }]
    ]) {
      const run = await runCase(name, cfg, { adapterOptions });
      assert.equal(run.result.status, "staged", name + ": " + JSON.stringify(run.result));
      assert.equal(run.result.metadata.selected.formatSelector, "v360+a128", name);
      assert.equal(run.result.metadata.selected.shortSide, 360, name);
      assert.deepEqual(run.log.map(item => item.phase), ["meta", "meta", "download"], name);
      assert.ok(run.log[2].args.includes("v360+a128"), name);
      assert.deepEqual(await readdir(run.staging), ["platform.mp4"], name);
    }

    const unknownOnly = adapterMeta([
      fmt("v720", null, null, { filesize: 7000 }), aud(),
      { format_id: "cover", ext: "jpg", vcodec: "mjpeg", acodec: "none", filesize: 10 }
    ]);
    const noKnown = await runCase("unknown-only-failed", {
      metadata: [{ data: unknownOnly }, { exitCode: 1, stderr: "ERROR: network down" }]
    }, { configureDownload: false });
    assert.deepEqual(noKnown.result, { status: "failed", reason: "platform_failed", retryable: true });
    assert.deepEqual(noKnown.log.map(item => item.phase), ["meta", "meta"]);
    assert.deepEqual(await readdir(noKnown.staging), []);
  });

  await t.test("补查取消/安全阻断/直播/播放列表/超时长/超字节与盘限/DRM/非 AAC 不可用一律停止下载并如实失败", async t => {
    const mixedFull = () => adapterMeta([
      fmt("v360", 640, 360, { filesize: 5000 }),
      fmt("v720", 1280, 720, { filesize: 7000 }),
      aud()
    ]);
    const diskFirst = () => adapterMeta([
      fmt("v360", 640, 360, { filesize: 5000 }),
      fmt("v720", null, null, { filesize: 5500 }),
      aud()
    ]);
    const diskSecond = () => adapterMeta([
      fmt("v360", 640, 360, { filesize: 9000 }),
      fmt("v720", null, null, { filesize: 5500 }),
      aud()
    ]);
    const cases = [
      ["playlist", { metadata: [{ data: mixedMeta() }, { data: { _type: "playlist", entries: [] } }] }, {},
        { status: "failed", reason: "platform_unsupported_target", retryable: false }],
      ["live", { metadata: [{ data: mixedMeta() }, { data: { ...mixedFull(), is_live: true } }] }, {},
        { status: "failed", reason: "platform_live_unsupported", retryable: false }],
      ["tooLong", { metadata: [{ data: mixedMeta() }, { data: adapterMeta(mixedFull().formats, { duration: 999999 }) }] }, {},
        { status: "failed", reason: "video_too_long", retryable: false }],
      ["overBytes", { metadata: [{ data: mixedMeta() }, { data: adapterMeta([
        fmt("v360", 640, 360, { filesize: 9 * 1024 * 1024 }),
        fmt("v720", null, null, { filesize: 7000 }),
        aud()
      ]) }] }, {}, { status: "failed", reason: "too_large", retryable: false }],
      ["diskLimited", { metadata: [{ data: diskFirst() }, { data: diskSecond() }] }, {
        jobOverrides: { byteLimit: 6000, limits: { maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000 } }
      }, { status: "failed", reason: "storage_full", retryable: true }],
      ["drm", { metadata: [{ data: mixedMeta() }, { data: adapterMeta([
        fmt("v360", 640, 360, { has_drm: true }),
        fmt("v720", null, null, { filesize: 7000 }),
        aud()
      ]) }] }, {}, { status: "failed", reason: "platform_format_unavailable", retryable: false }],
      ["nonAac", { metadata: [{ data: mixedMeta() }, { data: adapterMeta([
        fmt("v360", 640, 360, { acodec: "mp3" }),
        fmt("v720", null, null, { filesize: 7000 }),
        aud()
      ]) }] }, {}, { status: "failed", reason: "platform_format_unavailable", retryable: false }]
    ];
    for (const [name, cfg, options, expected] of cases) {
      const run = await runCase("stop-" + name, cfg, { ...options, configureDownload: false });
      assert.deepEqual(run.result, expected, name);
      assert.deepEqual(run.log.map(item => item.phase), ["meta", "meta"], name + " 不得启动下载");
      assert.deepEqual(await readdir(run.staging), [], name);
    }

    // 真实受限代理阻断：补查元数据发起私网 CONNECT 被拒绝，按 blocked_address 停止而非回退旧格式
    const blocked = await runCase("blocked", {
      metadata: [{
        data: mixedMeta()
      }, {
        proxyProbe: ["private.qatopic.dev:443"], exitCode: 4, stderr: "ERROR: blocked by proxy"
      }]
    }, {
      configureDownload: false,
      adapterOptions: {
        lookup: async host => host === "private.qatopic.dev"
          ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]
      }
    });
    assert.deepEqual(blocked.result, { status: "failed", reason: "blocked_address", retryable: false });
    assert.deepEqual(blocked.log.map(item => item.phase), ["meta", "meta"]);
    assert.deepEqual(blocked.log[1].proxyStatuses, ["HTTP/1.1 403 Forbidden"]);
    assert.deepEqual(await readdir(blocked.staging), []);

    // 取消发生在补查元数据阶段：不下载、清理暂存
    const cancelStaging = await platformStaging(t, "shiji-platform-qa-recheck-cancel-");
    const marker = path.join(tool.dir, "recheck-cancel.marker");
    await tool.configure({ metadata: [{ data: mixedMeta() }, { hang: true }], marker });
    tool.spawned.length = 0;
    const controller = new AbortController();
    const promise = createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(cancelStaging, { signal: controller.signal }));
    const waitMarker = Date.now() + 4000;
    while (Date.now() < waitMarker) {
      try { await lstat(marker); break; } catch { await sleep(15); }
    }
    await lstat(marker);
    await sleep(30);
    controller.abort();
    const cancelled = await promise;
    assert.deepEqual(cancelled, { status: "failed", reason: "aborted", retryable: true });
    assert.deepEqual((await tool.callLog()).map(item => item.phase), ["meta", "meta"]);
    assert.deepEqual(await readdir(cancelStaging), []);
  });
});

test("R81/R72/R78 补查回归经归档全链路（真实适配器 + 受控 yt-dlp 子进程 + 真实本地代理）：混合尺寸补查到 720 保存；补查直播/阻断不发布且旧副本保留", async t => {
  const tool = await writeFakeYtdlp(t);
  const fixture = synthVideo("K", { size: 4096, width: 1280, height: 720, durationMs: 3000, frameCount: 30 });
  const fixturePath = path.join(tool.dir, "archive-fixture.mp4");
  await writeFile(fixturePath, fixture.body);
  const fmt = (id, width, height, over = {}) => ({
    format_id: id, ext: "mp4", vcodec: "avc1", acodec: "none",
    width, height, fps: 30, tbr: 100, filesize: 5000, protocol: "https", ...over
  });
  const aud = () => ({
    format_id: "a128", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", filesize: 500, protocol: "https"
  });
  const adapterMeta = (formats, over = {}) => ({ title: "补查归档作品", duration: 12, is_live: false, formats, ...over });
  const mixedMeta = () => adapterMeta([
    fmt("v360", 640, 360, { filesize: 5000 }),
    fmt("v720", null, null, { filesize: 7000 }),
    aud()
  ]);
  const adapter = createPlatformAdapter({
    ytdlpPath: "fake-yt-dlp", ffmpegPath: "ffmpeg", spawn: tool.wrapper, monitorIntervalMs: 20,
    lookup: async host => host === "private.qatopic.dev"
      ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]
  });
  const dir = await tempDir(t, "shiji-platform-qa-recheck-e2e-");
  const { archive, env } = await openTestArchive(t, { dir, platformAdapter: adapter });
  try {
    await tool.configure({
      metadata: [
        { data: mixedMeta() },
        { data: adapterMeta([fmt("v720", 1280, 720, { filesize: 7000 }), aud()]) }
      ],
      download: { fixturePath }
    });
    const id1 = randomUUID();
    assert.equal((await sendMessage(env, {
      id: id1, text: "补查归档 https://www.youtube.com/watch?v=recheck720x&list=PLKEEP"
    })).status, 201);
    const saved = await waitLink(env, id1, 0, link => link.status === "saved", { timeout: 10000 });
    assert.equal(saved.links[0].kind, "video");
    assert.equal(saved.links[0].video.width, 1280);
    assert.equal(saved.links[0].video.height, 720);
    assert.equal(saved.links[0].video.hasAudio, true);
    const snapshotId = saved.links[0].snapshotId;
    assert.deepEqual((await apiRaw(env, "/api/archives/" + snapshotId + "/video")).body, fixture.body);
    const calls1 = await tool.callLog();
    assert.deepEqual(calls1.map(item => item.phase), ["meta", "meta", "download"]);
    assert.equal(calls1[2].args[calls1[2].args.indexOf("-f") + 1], "v720+a128");
    assert.equal(calls1[2].args.at(-1), "https://www.youtube.com/watch?v=recheck720x");
    assert.equal(calls1.some(item => item.args?.some(arg => String(arg).includes("PLKEEP"))), false);
    const manifestRaw = await readFile(path.join(dir, "archives", "snapshots", snapshotId, "manifest.json"), "utf8");
    assert.equal(manifestRaw.includes("PLKEEP"), false);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 1);

    // 补查元数据为直播：如实失败、不下载、不发布、旧副本保留
    await tool.configure({
      metadata: [
        { data: mixedMeta() },
        { data: adapterMeta([fmt("v360", 640, 360), fmt("v720", 1280, 720, { filesize: 7000 }), aud()], { is_live: true }) }
      ]
    });
    const id2 = randomUUID();
    assert.equal((await sendMessage(env, {
      id: id2, text: "补查直播 https://www.youtube.com/watch?v=rrrliveaaaa"
    })).status, 201);
    const live = await waitLink(env, id2, 0, link => link.status === "failed", { timeout: 10000 });
    assert.equal(live.links[0].errorCode, "platform_live_unsupported");
    assert.equal(live.links[0].reason, "暂不支持归档直播或首播。");
    assert.equal(live.links[0].canRetry, true);
    assert.deepEqual((await tool.callLog()).map(item => item.phase), ["meta", "meta"]);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 1);
    assert.deepEqual((await apiRaw(env, "/api/archives/" + snapshotId + "/video")).body, fixture.body);

    // 补查元数据经真实受限代理访问私网被阻断：如实失败、不回退旧格式、不发布
    await tool.configure({
      metadata: [
        { data: mixedMeta() },
        { proxyProbe: ["private.qatopic.dev:443"], exitCode: 4, stderr: "ERROR: blocked" }
      ]
    });
    const id3 = randomUUID();
    assert.equal((await sendMessage(env, {
      id: id3, text: "补查阻断 https://www.youtube.com/watch?v=rrrblockaaa"
    })).status, 201);
    const blocked = await waitLink(env, id3, 0, link => link.status === "failed", { timeout: 10000 });
    assert.equal(blocked.links[0].errorCode, "blocked_address");
    assert.equal(blocked.links[0].reason, "不是可访问的公网地址。");
    assert.equal(blocked.links[0].canRetry, true);
    const blockedLog = await tool.callLog();
    assert.deepEqual(blockedLog.map(item => item.phase), ["meta", "meta"]);
    assert.deepEqual(blockedLog[1].proxyStatuses, ["HTTP/1.1 403 Forbidden"]);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 1);
    assert.deepEqual((await apiRaw(env, "/api/archives/" + snapshotId + "/video")).body, fixture.body);
  } finally {
    await archive.close();
  }
});

test("R81 JS 运行时参数独立回归：默认不传、裸名称/显式前缀/绝对路径保留、非法值与相对路径忽略、环境变量默认与显式覆盖", async t => {
  const tool = await writeFakeYtdlp(t);
  const fixtureBytes = fakeMp4("J", 2048).body;
  const fixturePath = path.join(tool.dir, "jsruntime-fixture.mp4");
  await writeFile(fixturePath, fixtureBytes);
  const previousEnv = process.env.JOURNAL_JS_RUNTIME;
  t.after(() => {
    if (previousEnv === undefined) delete process.env.JOURNAL_JS_RUNTIME;
    else process.env.JOURNAL_JS_RUNTIME = previousEnv;
  });
  const runRuntime = async (jsRuntime, envValue) => {
    // Prefix intentionally contains "-e" so substring checks would match the
    // staging path instead of the ignored JS runtime value.
    const staging = await platformStaging(t, "shiji-platform-qa-jsruntime-e-");
    await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
    tool.spawned.length = 0;
    if (envValue === undefined) delete process.env.JOURNAL_JS_RUNTIME;
    else process.env.JOURNAL_JS_RUNTIME = envValue;
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
      ...(jsRuntime !== undefined ? { jsRuntime } : {})
    });
    const result = await adapter.download(adapterJob(staging));
    assert.equal(result.status, "staged", JSON.stringify(result));
    return await tool.callLog();
  };
  const runtimeValues = calls => calls.map(call => {
    const index = call.args.indexOf("--js-runtimes");
    return index >= 0 ? call.args[index + 1] : null;
  });
  const assertValid = async (jsRuntime, expected, envValue) => {
    const calls = await runRuntime(jsRuntime, envValue);
    assert.deepEqual(calls.map(call => call.phase), ["meta", "download"], String(jsRuntime));
    assert.deepEqual(runtimeValues(calls), [expected, expected], String(jsRuntime));
    for (const call of calls) {
      assert.equal(call.args.at(-1), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
      assert.ok(call.args.indexOf("--js-runtimes") < call.args.length - 1);
    }
  };
  const assertNotLeaked = (call, rawValue, label) => {
    if (typeof rawValue !== "string" || !rawValue.trim()) return;
    const trimmed = rawValue.trim();
    assert.equal(call.args.includes(trimmed), false, label + " 原始值不得作为独立参数泄露");
    for (const token of trimmed.split(/\s+/u).filter(Boolean)) {
      assert.equal(call.args.includes(token), false, label + " 注入片段不得作为参数泄露");
      if (token.startsWith("-")) {
        const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
        assert.equal(call.args.some(arg => arg === flag || arg.startsWith(flag + "=")), false,
          label + " 参数标志不得泄露: " + flag);
      }
    }
  };
  const assertIgnored = async (jsRuntime, label, envValue) => {
    const calls = await runRuntime(jsRuntime, envValue);
    assert.deepEqual(calls.map(call => call.phase), ["meta", "download"], label);
    assert.deepEqual(runtimeValues(calls), [null, null], label);
    for (const call of calls) {
      assert.equal(call.args.some(arg => arg === "--js-runtimes"), false, label);
      if (typeof jsRuntime === "string") assertNotLeaked(call, jsRuntime, label);
      else if (jsRuntime === undefined) assertNotLeaked(call, envValue, label);
    }
  };

  const defaults = await runRuntime(undefined, undefined);
  assert.deepEqual(runtimeValues(defaults), [null, null]);
  for (const call of defaults) {
    assert.equal(call.args.some(arg => arg === "--js-runtimes"), false);
  }
  await assertValid(undefined, "node:/opt/env-runtime/bin/node", "/opt/env-runtime/bin/node");
  await assertValid("deno", "deno", "/opt/env-runtime/bin/node");
  await assertValid(" node ", "node", "--config-locations=/tmp/ignored");
  await assertValid(" /opt/trimmed/node ", "node:/opt/trimmed/node", undefined);
  for (const bare of ["node", "deno", "bun", "quickjs"]) {
    await assertValid(bare, bare, undefined);
  }
  for (const [value, expected] of [
    ["node:/usr/local/bin/node", "node:/usr/local/bin/node"],
    ["deno:/opt/deno/bin/deno", "deno:/opt/deno/bin/deno"],
    ["bun:/opt/bun/bin/bun", "bun:/opt/bun/bin/bun"],
    ["quickjs:/opt/qjs/bin/qjs", "quickjs:/opt/qjs/bin/qjs"],
    ["node:C:\\Tools\\node.exe", "node:C:\\Tools\\node.exe"],
    ["/usr/local/bin/node", "node:/usr/local/bin/node"],
    ["/opt/node-24/bin/node", "node:/opt/node-24/bin/node"],
    ["C:\\Tools\\node.exe", "node:C:\\Tools\\node.exe"],
    ["C:/Tools/node.exe", "node:C:/Tools/node.exe"],
    ["node:/", "node:/"]
  ]) {
    await assertValid(value, expected, undefined);
  }
  for (const invalid of [
    "--config-locations=/tmp/x", "-e", "./node", "../bin/node", "node:./node", "node:../node",
    "node:relative/node", "C:relative\\node.exe", "node:C:relative/node", "python3", "node:",
    "node:/path with space", "/path with space", "node:/tmp/node --evil", "no de", "node\n--evil"
  ]) {
    await assertIgnored(invalid, JSON.stringify(invalid), undefined);
  }
  await assertIgnored(undefined, "invalid env ignored", "--config-locations=/tmp/x");
  await assertIgnored("", "empty explicit", "/opt/env-runtime/bin/node");
  const localSource = await readFile(path.join(projectRoot, "local.mjs"), "utf8");
  assert.match(localSource, /jsRuntime:\s*process\.env\.JOURNAL_JS_RUNTIME\s*\|\|\s*""/u,
    "local.mjs 必须将 JOURNAL_JS_RUNTIME 传给平台适配器");
});
// ---------------------------------------------------------------------------
// 2026-12-26 be86186：可选 mihomo 出口与 YouTube 专用登录文件独立验收
// ---------------------------------------------------------------------------
async function startMockConnectUpstream(t, handler) {
  const connects = [];
  const ends = [];
  const closes = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(405, { "content-type": "text/plain" }).end();
  });
  server.on("connect", (request, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.once("end", () => ends.push(request.url));
    clientSocket.once("close", () => {
      sockets.delete(clientSocket);
      closes.push(request.url);
    });
    connects.push({ authority: request.url, headers: request.headers, rawHeaders: request.rawHeaders });
    handler({ request, clientSocket, head, authority: request.url });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const close = () => new Promise(resolve => {
    for (const socket of sockets) {
      try { socket.destroy(); } catch {}
    }
    try { server.close(() => resolve()); } catch { resolve(); }
  });
  t.after(close);
  return { port: server.address().port, connects, ends, closes, close };
}

function openProxyTunnel(port, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("tunnel timeout " + authority));
    }, 2500);
    timer.unref?.();
    socket.on("data", chunk => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        statusLine: buffer.subarray(0, end).toString("latin1").split("\r\n")[0],
        leftover: buffer.subarray(end + 4),
        socket
      });
    });
    socket.on("error", error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitSocketData(socket, predicate, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    let text = "";
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = chunk => {
      text += chunk.toString("latin1");
      if (predicate(text)) finish(null, text);
    };
    const onError = error => finish(error);
    const timer = setTimeout(() => finish(new Error("socket data timeout")), timeoutMs);
    timer.unref?.();
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

function proxyHttpGet(proxyUrl, requestPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(proxyUrl);
    const target = new URL(requestPath);
    const request = http.request({
      host: "127.0.0.1",
      port: Number(parsed.port),
      method: "GET",
      path: requestPath,
      headers: { host: target.host, ...extraHeaders }
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

async function startMockDnsServer(t, records) {
  const queries = [];
  const socket = dgram.createSocket("udp4");
  socket.on("message", (message, rinfo) => {
    try {
      if (message.length < 17) return;
      const id = message.subarray(0, 2);
      let offset = 12;
      const labels = [];
      while (offset < message.length && message[offset] !== 0) {
        const length = message[offset];
        labels.push(message.subarray(offset + 1, offset + 1 + length).toString("ascii"));
        offset += 1 + length;
      }
      offset += 1;
      const qtype = message.readUInt16BE(offset);
      const question = message.subarray(12, offset + 4);
      const host = labels.join(".").toLowerCase();
      queries.push({ host, qtype });
      const entry = records[host] ?? { rcode: 3 };
      const answers = [];
      if (!entry.rcode && qtype === 1) {
        for (const address of entry.a ?? []) {
          const octets = address.split(".").map(Number);
          if (octets.length !== 4 || octets.some(value => !Number.isInteger(value))) continue;
          answers.push(Buffer.concat([
            Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x1e, 0x00, 0x04]),
            Buffer.from(octets)
          ]));
        }
      }
      const header = Buffer.alloc(12);
      id.copy(header, 0);
      header.writeUInt16BE(0x8180 | (entry.rcode ?? 0), 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(answers.length, 6);
      header.writeUInt16BE(0, 8);
      header.writeUInt16BE(0, 10);
      socket.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
    } catch {}
  });
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", resolve);
  });
  const port = socket.address().port;
  let closed = false;
  const close = () => new Promise(resolve => {
    if (closed) { resolve(); return; }
    closed = true;
    try { socket.close(() => resolve()); } catch { resolve(); }
  });
  t.after(close);
  return { port, queries, close };
}

test("R81 mihomo 出口独立回归：固定常量、全地址校验、上游 IP:port 与 Host/SNI、HTTP/HTTPS 不直连、失败不降级与取消超时清理", async t => {
  await t.test("固定常量与源码开关接线；HTTPS/HTTP/公网 IPv6/IP 字面量均经上游且仅发送校验 IP:port", async t => {
    assert.deepEqual([...MIHOMO_DNS_SERVERS], ["127.0.0.1:1053"]);
    assert.deepEqual({ ...MIHOMO_UPSTREAM }, { host: "127.0.0.1", port: 7890 });
    const proxySource = await readFile(path.join(projectRoot, "archive-network-proxy.mjs"), "utf8");
    const adapterSource = await readFile(path.join(projectRoot, "archive-platform-adapter.mjs"), "utf8");
    const localSource = await readFile(path.join(projectRoot, "local.mjs"), "utf8");
    assert.equal(proxySource.includes("9090"), false);
    assert.equal(adapterSource.includes("9090"), false);
    assert.match(localSource, /videoMihomo:\s*process\.env\.JOURNAL_VIDEO_MIHOMO\s*===\s*"1"/u);
    assert.match(localSource, /youtubeCookies:\s*process\.env\.JOURNAL_YOUTUBE_COOKIES\s*\|\|\s*""/u);

    const rawHttpRequests = [];
    const upstream = await startMockConnectUpstream(t, ({ authority, clientSocket, head }) => {
      if (authority.endsWith(":80")) {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        let requestText = head?.length ? head.toString("latin1") : "";
        let responded = false;
        const maybeRespond = () => {
          if (responded || !requestText.includes("\r\n\r\n")) return;
          responded = true;
          rawHttpRequests.push(requestText);
          clientSocket.write("HTTP/1.1 201 Created\r\nX-Upstream: qa\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody");
          clientSocket.end();
        };
        clientSocket.on("data", chunk => {
          requestText += chunk.toString("latin1");
          maybeRespond();
        });
        maybeRespond();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) clientSocket.write(head);
      clientSocket.on("data", chunk => clientSocket.write(chunk));
    });
    const resolveCalls = [];
    const records = new Map([
      ["pub.qatopic.dev", [{ address: "93.184.216.34", family: 4 }]],
      ["www.youtube.com", [{ address: "93.184.216.34", family: 4 }]],
      ["pub6.qatopic.dev", [{ address: "2606:4700:4700::1111", family: 6 }]],
      ["mixed.qatopic.dev", [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]],
      ["private.qatopic.dev", [{ address: "10.0.0.5", family: 4 }]]
    ]);
    const directLookups = [];
    const directConnects = [];
    const proxy = await createRestrictedProxy({
      timeoutMs: 1200,
      lookup: async () => {
        directLookups.push("lookup");
        throw new Error("system lookup must not run in mihomo mode");
      },
      connect: () => {
        directConnects.push("connect");
        throw new Error("direct connect must not run in mihomo mode");
      },
      mihomo: {
        resolve: async host => {
          resolveCalls.push(host);
          return records.get(host) ?? [];
        },
        upstream: { host: "127.0.0.1", port: upstream.port }
      }
    });
    t.after(() => proxy.close());
    const proxyPort = Number(new URL(proxy.url).port);

    const https = await openProxyTunnel(proxyPort, "pub.qatopic.dev:443");
    assert.equal(https.statusLine, "HTTP/1.1 200 Connection Established");
    https.socket.write(Buffer.from("SYNTHETIC-TLS-CLIENT-HELLO-SNI", "latin1"));
    const echoed = await waitSocketData(https.socket, text => text.includes("SYNTHETIC-TLS-CLIENT-HELLO-SNI"));
    assert.match(echoed, /SYNTHETIC-TLS-CLIENT-HELLO-SNI/u);
    https.socket.destroy();
    assert.equal(upstream.connects[0].authority, "93.184.216.34:443");
    assert.equal(upstream.connects[0].headers.host, "93.184.216.34:443");
    assert.equal(upstream.connects[0].rawHeaders.join("|").toLowerCase().includes("pub.qatopic.dev"), false);

    const ipv6 = await openProxyTunnel(proxyPort, "pub6.qatopic.dev:443");
    assert.equal(ipv6.statusLine, "HTTP/1.1 200 Connection Established");
    ipv6.socket.write(Buffer.from("IPV6-ECHO", "latin1"));
    assert.match(await waitSocketData(ipv6.socket, text => text.includes("IPV6-ECHO")), /IPV6-ECHO/u);
    ipv6.socket.destroy();
    assert.equal(upstream.connects.at(-1).authority, "[2606:4700:4700::1111]:443");

    const literal = await openProxyTunnel(proxyPort, "93.184.216.34:443");
    assert.equal(literal.statusLine, "HTTP/1.1 200 Connection Established");
    literal.socket.destroy();
    assert.equal(upstream.connects.at(-1).authority, "93.184.216.34:443");
    assert.equal(resolveCalls.includes("93.184.216.34"), false, "IP 字面量不得触发 DNS");

    const httpResult = await proxyHttpGet(proxy.url, "http://www.youtube.com/page?q=1");
    assert.equal(httpResult.status, 201);
    assert.equal(httpResult.body, "body");
    assert.equal(httpResult.headers["x-upstream"], "qa");
    assert.ok(upstream.connects.some(item => item.authority === "93.184.216.34:80"));
    assert.equal(rawHttpRequests.length, 1);
    assert.match(rawHttpRequests[0], /^GET \/page\?q=1 HTTP\/1\.1\r\n/u);
    assert.match(rawHttpRequests[0], /\r\nhost: www\.youtube\.com\r\n/iu);

    const connectsBeforeDenied = upstream.connects.length;
    assert.equal(await proxyConnect(proxyPort, "mixed.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(await proxyConnect(proxyPort, "private.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(await proxyConnect(proxyPort, "10.0.0.5:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(await proxyConnect(proxyPort, "unknown.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(upstream.connects.length, connectsBeforeDenied, "地址校验失败不得打开上游连接");
    const deniedHttp = await proxyHttpGet(proxy.url, "http://private.qatopic.dev/secret");
    assert.equal(deniedHttp.status, 403);
    assert.equal(upstream.connects.length, connectsBeforeDenied);
    const denials = proxy.denials();
    assert.ok(denials.includes("blocked_address"));
    assert.ok(denials.includes("dns_failed"));
    assert.deepEqual(directLookups, []);
    assert.deepEqual(directConnects, []);
  });

  await t.test("上游拒绝/超时/过早关闭/超长响应头/客户端取消与代理关闭均清理且不降级", async t => {
    const directLookups = [];
    const directConnects = [];
    const baseOptions = {
      timeoutMs: 500,
      lookup: async () => { directLookups.push("lookup"); return [{ address: "93.184.216.34", family: 4 }]; },
      connect: () => { directConnects.push("connect"); return new PassThrough(); }
    };
    const resolvePublic = async () => [{ address: "93.184.216.34", family: 4 }];

    const reject = await startMockConnectUpstream(t, ({ clientSocket }) => {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    const rejectProxy = await createRestrictedProxy({
      ...baseOptions,
      mihomo: { resolve: resolvePublic, upstream: { host: "127.0.0.1", port: reject.port } }
    });
    t.after(() => rejectProxy.close());
    const rejectPort = Number(new URL(rejectProxy.url).port);
    assert.equal(await proxyConnect(rejectPort, "www.youtube.com:443"), "HTTP/1.1 502 Bad Gateway");
    assert.ok(rejectProxy.denials().includes("mihomo_unavailable"));
    const rejectHttp = await proxyHttpGet(rejectProxy.url, "http://www.youtube.com/x");
    assert.equal(rejectHttp.status, 502);
    assert.ok(rejectProxy.denials().includes("mihomo_unavailable"));

    const hang = await startMockConnectUpstream(t, ({ clientSocket }) => { clientSocket.resume(); });
    const hangProxy = await createRestrictedProxy({
      ...baseOptions,
      timeoutMs: 140,
      mihomo: { resolve: resolvePublic, upstream: { host: "127.0.0.1", port: hang.port } }
    });
    t.after(() => hangProxy.close());
    const hangStarted = Date.now();
    assert.equal(await proxyConnect(Number(new URL(hangProxy.url).port), "www.youtube.com:443"), "HTTP/1.1 502 Bad Gateway");
    assert.ok(Date.now() - hangStarted >= 100, "超时应等待配置的 timeoutMs 上限后再失败");
    assert.ok(hangProxy.denials().includes("mihomo_unavailable"));
    const hangDeadline = Date.now() + 1500;
    while (hang.ends.length + hang.closes.length === 0 && Date.now() < hangDeadline) await sleep(10);
    assert.ok(hang.ends.length + hang.closes.length >= 1, "超时后上游连接必须关闭");

    const oversized = await startMockConnectUpstream(t, ({ clientSocket }) => {
      clientSocket.write(`HTTP/1.1 200 Connection Established\r\nX-Pad: ${"a".repeat(17000)}`);
    });
    const oversizedProxy = await createRestrictedProxy({
      ...baseOptions,
      mihomo: { resolve: resolvePublic, upstream: { host: "127.0.0.1", port: oversized.port } }
    });
    t.after(() => oversizedProxy.close());
    assert.equal(await proxyConnect(Number(new URL(oversizedProxy.url).port), "www.youtube.com:443"), "HTTP/1.1 502 Bad Gateway");
    assert.ok(oversizedProxy.denials().includes("mihomo_unavailable"));

    const cancelHang = await startMockConnectUpstream(t, ({ clientSocket }) => { clientSocket.resume(); });
    const cancelProxy = await createRestrictedProxy({
      ...baseOptions,
      timeoutMs: 1800,
      mihomo: { resolve: resolvePublic, upstream: { host: "127.0.0.1", port: cancelHang.port } }
    });
    t.after(() => cancelProxy.close());
    const cancelPort = Number(new URL(cancelProxy.url).port);
    const client = net.connect(cancelPort, "127.0.0.1", () => {
      client.write("CONNECT www.youtube.com:443 HTTP/1.1\r\nHost: www.youtube.com:443\r\n\r\n");
    });
    client.on("error", () => {});
    const connectDeadline = Date.now() + 1500;
    while (cancelHang.connects.length === 0 && Date.now() < connectDeadline) await sleep(10);
    assert.equal(cancelHang.connects.length, 1);
    client.destroy();
    const cancelDeadline = Date.now() + 1500;
    while (cancelHang.ends.length + cancelHang.closes.length === 0 && Date.now() < cancelDeadline) await sleep(10);
    assert.ok(cancelHang.ends.length + cancelHang.closes.length >= 1, "客户端取消后上游连接必须关闭");
    assert.equal(cancelProxy.denials().includes("mihomo_unavailable"), false);

    const closeEcho = await startMockConnectUpstream(t, ({ clientSocket }) => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSocket.on("data", chunk => clientSocket.write(chunk));
    });
    const closeProxy = await createRestrictedProxy({
      ...baseOptions,
      timeoutMs: 1500,
      mihomo: { resolve: resolvePublic, upstream: { host: "127.0.0.1", port: closeEcho.port } }
    });
    const closePort = Number(new URL(closeProxy.url).port);
    const openTunnel = await openProxyTunnel(closePort, "www.youtube.com:443");
    assert.equal(openTunnel.statusLine, "HTTP/1.1 200 Connection Established");
    const clientClosed = new Promise(resolve => openTunnel.socket.once("close", resolve));
    await closeProxy.close();
    await Promise.race([clientClosed, sleep(1500)]);
    const closeDeadline = Date.now() + 1500;
    while (closeEcho.ends.length + closeEcho.closes.length === 0 && Date.now() < closeDeadline) await sleep(10);
    assert.ok(closeEcho.ends.length + closeEcho.closes.length >= 1, "代理关闭须清理已建立上游连接");
    assert.equal(openTunnel.socket.destroyed || openTunnel.socket.readyState === "closed", true);
    assert.deepEqual(directLookups, []);
    assert.deepEqual(directConnects, []);
  });

  await t.test("未注入解析器时经指定回环 DNS 查询 A/AAAA 并逐地址校验；DNS 关闭后失败不降级", async t => {
    const dns = await startMockDnsServer(t, {
      "pub.qatopic.dev": { a: ["93.184.216.34"] },
      "private.qatopic.dev": { a: ["10.0.0.5"] },
      "mixed.qatopic.dev": { a: ["93.184.216.34", "10.0.0.5"] },
      "empty.qatopic.dev": { a: [] }
    });
    const upstream = await startMockConnectUpstream(t, ({ clientSocket }) => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
    const directLookups = [];
    const directConnects = [];
    const proxy = await createRestrictedProxy({
      timeoutMs: 1000,
      lookup: async () => { directLookups.push("lookup"); throw new Error("system lookup must not run"); },
      connect: () => { directConnects.push("connect"); throw new Error("direct connect must not run"); },
      mihomo: {
        dnsServers: [`127.0.0.1:${dns.port}`],
        upstream: { host: "127.0.0.1", port: upstream.port }
      }
    });
    t.after(() => proxy.close());
    const proxyPort = Number(new URL(proxy.url).port);
    const tunnel = await openProxyTunnel(proxyPort, "pub.qatopic.dev:443");
    assert.equal(tunnel.statusLine, "HTTP/1.1 200 Connection Established");
    tunnel.socket.destroy();
    assert.equal(upstream.connects[0].authority, "93.184.216.34:443");
    const pubQueries = dns.queries.filter(item => item.host === "pub.qatopic.dev").map(item => item.qtype).sort();
    assert.deepEqual(pubQueries, [1, 28], "应分别查询 A 与 AAAA");
    assert.equal(await proxyConnect(proxyPort, "private.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(await proxyConnect(proxyPort, "mixed.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(await proxyConnect(proxyPort, "empty.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(await proxyConnect(proxyPort, "nxdomain.qatopic.dev:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(upstream.connects.length, 1);
    const denials = proxy.denials();
    assert.ok(denials.includes("blocked_address"));
    assert.ok(denials.includes("dns_failed"));
    assert.deepEqual(directLookups, []);
    assert.deepEqual(directConnects, []);

    await dns.close();
    const downProxy = await createRestrictedProxy({
      timeoutMs: 250,
      mihomo: {
        dnsServers: [`127.0.0.1:${dns.port}`],
        upstream: { host: "127.0.0.1", port: upstream.port }
      }
    });
    t.after(() => downProxy.close());
    assert.equal(await proxyConnect(Number(new URL(downProxy.url).port), "pub.qatopic.dev:443"), "HTTP/1.1 502 Bad Gateway");
    assert.ok(downProxy.denials().includes("mihomo_unavailable"));
  });

  await t.test("适配器开关仅精确环境值 1 开启、显式覆盖、真实 mihomo 代理与子进程、拒绝原因映射", async t => {
    const tool = await writeFakeYtdlp(t);
    const fixtureBytes = fakeMp4("H", 1024).body;
    const fixturePath = path.join(tool.dir, "mihomo-fixture.mp4");
    await writeFile(fixturePath, fixtureBytes);
    const previous = process.env.JOURNAL_VIDEO_MIHOMO;
    t.after(() => {
      if (previous === undefined) delete process.env.JOURNAL_VIDEO_MIHOMO;
      else process.env.JOURNAL_VIDEO_MIHOMO = previous;
    });
    const captured = [];
    const fakeProxy = { url: "http://127.0.0.1:9", denials: () => [], close: async () => {} };
    const runSwitch = async (envValue, explicit) => {
      const staging = await platformStaging(t, "shiji-platform-qa-mihomo-switch-");
      await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
      tool.spawned.length = 0;
      if (envValue === undefined) delete process.env.JOURNAL_VIDEO_MIHOMO;
      else process.env.JOURNAL_VIDEO_MIHOMO = envValue;
      const adapter = createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
        createProxy: async options => {
          captured.push(JSON.parse(JSON.stringify(options ?? {})));
          return fakeProxy;
        },
        ...(explicit !== undefined ? { videoMihomo: explicit } : {})
      });
      const result = await adapter.download(adapterJob(staging));
      assert.equal(result.status, "staged", JSON.stringify(result));
      return captured.at(-1);
    };
    for (const value of ["1", "true", "01", " 1", "yes", "0", "2", ""]) {
      const options = await runSwitch(value, undefined);
      assert.equal(options.mihomo, value === "1" ? true : undefined, "JOURNAL_VIDEO_MIHOMO=" + JSON.stringify(value));
      if (value !== "1") assert.equal(Object.hasOwn(options, "mihomo"), false);
    }
    const explicitOn = await runSwitch(undefined, true);
    assert.equal(explicitOn.mihomo, true);
    const explicitOff = await runSwitch("1", false);
    assert.equal(Object.hasOwn(explicitOff, "mihomo"), false);
    assert.equal(captured.every(options => Object.hasOwn(options, "mihomo") ? options.mihomo === true : true), true);

    // 真实 mihomo 代理 + 真实子进程：探针经本地代理 → 上游仅收到校验 IP:port
    const upstream = await startMockConnectUpstream(t, ({ clientSocket }) => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
    const directLookups = [];
    const directConnects = [];
    const staging = await platformStaging(t, "shiji-platform-qa-mihomo-adapter-");
    await tool.configure({
      metadata: [{ data: platformMeta([720]), proxyProbe: ["www.youtube.com:443"] }],
      download: { fixturePath }
    });
    tool.spawned.length = 0;
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp",
      spawn: tool.wrapper,
      videoMihomo: true,
      lookup: async () => {
        directLookups.push("lookup");
        throw new Error("mihomo adapter must not use direct lookup");
      },
      connect: () => {
        directConnects.push("connect");
        throw new Error("mihomo adapter must not use direct connect");
      },
      createProxy: async options => createRestrictedProxy({
        ...options,
        mihomo: {
          resolve: async host => host === "www.youtube.com" ? [{ address: "93.184.216.34", family: 4 }] : [],
          upstream: { host: "127.0.0.1", port: upstream.port }
        }
      })
    });
    const staged = await adapter.download(adapterJob(staging));
    assert.equal(staged.status, "staged", JSON.stringify(staged));
    assert.equal(staged.metadata.selected.formatSelector, "v720+a128");
    const calls = await tool.callLog();
    assert.equal(calls[0].proxyStatuses?.[0], "HTTP/1.1 200 Connection Established");
    assert.ok(upstream.connects.some(item => item.authority === "93.184.216.34:443"));
    assert.equal(upstream.connects.some(item => String(item.authority).includes("youtube.com")), false);
    assert.deepEqual(directLookups, []);
    assert.deepEqual(directConnects, []);
    assert.deepEqual(await readdir(staging), ["platform.mp4"]);

    // mihomo_unavailable 映射 platform_isolation_unavailable；私网地址仍 blocked_address
    const noMihomoStaging = await platformStaging(t, "shiji-platform-qa-mihomo-down-");
    await tool.configure({ metadata: [{ exitCode: 1, stderr: "ERROR: proxy unavailable" }] });
    tool.spawned.length = 0;
    const unavailable = await createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, videoMihomo: true,
      createProxy: async () => ({
        url: "http://127.0.0.1:9", denials: () => ["mihomo_unavailable"], close: async () => {}
      })
    }).download(adapterJob(noMihomoStaging));
    assert.deepEqual(unavailable, { status: "failed", reason: "platform_isolation_unavailable", retryable: true });
    assert.equal(tool.spawned.length, 1);
    assert.deepEqual(await readdir(noMihomoStaging), []);

    const blockedStaging = await platformStaging(t, "shiji-platform-qa-mihomo-blocked-");
    await tool.configure({
      metadata: [{ proxyProbe: ["private.qatopic.dev:443"], exitCode: 1, stderr: "ERROR: blocked" }]
    });
    tool.spawned.length = 0;
    const blocked = await createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, videoMihomo: true,
      createProxy: async options => createRestrictedProxy({
        ...options,
        mihomo: {
          resolve: async () => [{ address: "10.0.0.5", family: 4 }],
          upstream: { host: "127.0.0.1", port: upstream.port }
        }
      })
    }).download(adapterJob(blockedStaging));
    assert.deepEqual(blocked, { status: "failed", reason: "blocked_address", retryable: false });
    const blockedLog = await tool.callLog();
    assert.deepEqual(blockedLog[0].proxyStatuses, ["HTTP/1.1 403 Forbidden"]);
    assert.deepEqual(await readdir(blockedStaging), []);
  });
});

test("R81 YouTube 登录文件独立回归：Netscape 校验域范围、合成只读复制与清理、仅 YouTube 传递、安全失败/登录提示、不泄露与原因码", async t => {
  const COOKIE_TEXT = [
    "# Netscape HTTP Cookie File",
    "# synthetic QA cookies only",
    ".youtube.com\tTRUE\t/\tTRUE\t1800000000\tQA_SID\tSYNTH_SECRET_ONE",
    "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t__Secure-QA\tSYNTH_SECRET_TWO",
    ""
  ].join("\n");
  const COOKIE_SHA = createHash("sha256").update(COOKIE_TEXT).digest("hex");
  const COOKIE_SIZE = Buffer.byteLength(COOKIE_TEXT);
  const writeCookie = async (content, { name = "cookies.txt", mode = 0o600 } = {}) => {
    const dir = await tempDir(t, "shiji-platform-qa-cookie-src-");
    const file = path.join(dir, name);
    await writeFile(file, content, { mode });
    try { await chmod(file, mode); } catch {}
    return { dir, file };
  };

  await t.test("域范围与 Netscape 严格 7 字段格式、BOM/CRLF、域拒绝对照与大小上限", () => {
    assert.equal(YOUTUBE_COOKIES_MAX_BYTES, 64 * 1024);
    for (const allowed of [
      "youtube.com", ".youtube.com", "www.youtube.com", ".www.youtube.com", "m.youtube.com",
      "music.youtube.com", "#HttpOnly_.youtube.com", "#HttpOnly_youtube.com", "WWW.YOUTUBE.COM"
    ]) {
      assert.equal(isYoutubeCookieDomain(allowed), true, allowed);
    }
    for (const denied of [
      "", " ", ".", "..", ".com", "com", "google.com", ".google.com", "youtu.be", ".youtu.be",
      "youtube.com.evil.test", "evil-youtube.com", "notyoutube.com", "youtube.com.", ".youtube.com.",
      "youtube..com", ".youtube.com.evil", "-bad.youtube.com", "bad-.youtube.com", "*.youtube.com",
      "127.0.0.1", "[::1]", "localhost", " youtube.com", "youtube.com ", "#HttpOnly_evil.com", "#HttpOnly_"
    ]) {
      assert.equal(isYoutubeCookieDomain(denied), false, denied);
    }
    assert.deepEqual(validateYouTubeCookieText(COOKIE_TEXT), { ok: true, count: 2 });
    const bomCrlf = "\uFEFF# Netscape HTTP Cookie File\r\n\r\n# comment line\r\nwww.youtube.com\tTRUE\t/\tFALSE\t0\tA\t1\r\nm.youtube.com\tfalse\t/feed\tfalse\t123\tB\t2\r\n";
    assert.deepEqual(validateYouTubeCookieText(bomCrlf), { ok: true, count: 2 });
    assert.deepEqual(validateYouTubeCookieText(".youtube.com\tTRUE\t/\tTRUE\t0\tEMPTYVAL\t\n"), { ok: true, count: 1 });
    assert.deepEqual(validateYouTubeCookieText(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tvälue-汉字\n"), { ok: true, count: 1 });
    for (const [label, content] of [
      ["empty", ""],
      ["comment-only", "# Netscape HTTP Cookie File\n# comment\n\n"],
      ["blank-only", " \n\t\n"],
      ["six-fields", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\n"],
      ["eight-fields", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tvalue\textra\n"],
      ["space-separated", ".youtube.com TRUE / TRUE 0 SID value\n"],
      ["bad-flag", ".youtube.com\tYES\t/\tTRUE\t0\tSID\tvalue\n"],
      ["bad-secure", ".youtube.com\tTRUE\t/\t1\t0\tSID\tvalue\n"],
      ["bad-path", ".youtube.com\tTRUE\tfeed\tTRUE\t0\tSID\tvalue\n"],
      ["negative-expiry", ".youtube.com\tTRUE\t/\tTRUE\t-1\tSID\tvalue\n"],
      ["empty-name", ".youtube.com\tTRUE\t/\tTRUE\t0\t\tvalue\n"],
      ["name-with-space", ".youtube.com\tTRUE\t/\tTRUE\t0\tBAD NAME\tvalue\n"],
      ["name-too-long", ".youtube.com\tTRUE\t/\tTRUE\t0\t" + "N".repeat(257) + "\tvalue\n"],
      ["value-too-long", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\t" + "v".repeat(4097) + "\n"],
      ["nul", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0000ue\n"],
      ["foreign-mixed", ".google.com\tTRUE\t/\tTRUE\t0\tSID\tx\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\ty\n"],
      ["youtu-be", "youtu.be\tTRUE\t/\tTRUE\t0\tSID\tx\n"],
      ["broad", ".com\tTRUE\t/\tTRUE\t0\tSID\tx\n"],
      ["oversize", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\t" + "a".repeat(YOUTUBE_COOKIES_MAX_BYTES) + "\n"]
    ]) {
      const result = validateYouTubeCookieText(content);
      assert.equal(result.ok, false, label + " should be rejected");
    }
  });

  await t.test("cookie 记录与临时副本校验：合成文件只读复制到私有暂存并清理，仅 YouTube 传 --cookies，环境默认注入", async t => {
    const source = await writeCookie(COOKIE_TEXT);
    const tool = await writeFakeYtdlp(t);
    const fixtureBytes = fakeMp4("U", 1024).body;
    const fixturePath = path.join(tool.dir, "cookie-fixture.mp4");
    await writeFile(fixturePath, fixtureBytes);
    const staging = await platformStaging(t, "shiji-platform-qa-cookie-valid-");
    await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
    tool.spawned.length = 0;
    const previousCookies = process.env.JOURNAL_YOUTUBE_COOKIES;
    delete process.env.JOURNAL_YOUTUBE_COOKIES;
    let result;
    try {
      result = await createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, youtubeCookies: source.file
      }).download(adapterJob(staging));
    } finally {
      if (previousCookies === undefined) delete process.env.JOURNAL_YOUTUBE_COOKIES;
      else process.env.JOURNAL_YOUTUBE_COOKIES = previousCookies;
    }
    assert.equal(result.status, "staged", JSON.stringify(result));
    assert.equal(result.metadata.selected.formatSelector, "v720+a128");
    const log = await tool.callLog();
    assert.deepEqual(log.map(item => item.phase), ["meta", "download"]);
    for (const entry of log) {
      assert.ok(entry.args.includes("--cookies"));
      const cookieArg = entry.args[entry.args.indexOf("--cookies") + 1];
      assert.notEqual(cookieArg, source.file);
      assert.equal(cookieArg, path.join(entry.cwd, "cookies", "cookies.txt"));
      assert.equal(cookieArg.startsWith(path.join(await realpath(staging), "work") + path.sep), true);
      assert.equal(entry.args.includes(source.file), false);
      assert.equal(entry.cookieCopy.arg, cookieArg);
      assert.equal(entry.cookieCopy.size, COOKIE_SIZE);
      assert.equal(entry.cookieCopy.sha256, COOKIE_SHA);
      if (process.platform !== "win32") assert.equal(entry.cookieCopy.mode, 0o600);
      assert.equal(await lstat(cookieArg).catch(() => null), null);
    }
    assert.equal(await readFile(source.file, "utf8"), COOKIE_TEXT, "源文件必须保持只读不变");
    const serialized = JSON.stringify(result) + JSON.stringify(log.map(item => ({ ...item, args: undefined })));
    assert.equal(serialized.includes(source.file), false);
    assert.equal(serialized.includes("SYNTH_SECRET"), false);
    assert.equal(serialized.includes("Netscape"), false);
    assert.deepEqual(await readdir(staging), ["platform.mp4"]);

    // 环境变量默认注入（仅 YouTube）与抖音不读取/不传 --cookies（即使路径不存在）
    const envStaging = await platformStaging(t, "shiji-platform-qa-cookie-env-");
    await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
    delete process.env.JOURNAL_YOUTUBE_COOKIES;
    process.env.JOURNAL_YOUTUBE_COOKIES = source.file;
    try {
      const envResult = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
        .download(adapterJob(envStaging));
      assert.equal(envResult.status, "staged", JSON.stringify(envResult));
      const envLog = await tool.callLog();
      for (const entry of envLog) {
        assert.ok(entry.args.includes("--cookies"));
        assert.equal(entry.cookieCopy.sha256, COOKIE_SHA);
      }
    } finally {
      if (previousCookies === undefined) delete process.env.JOURNAL_YOUTUBE_COOKIES;
      else process.env.JOURNAL_YOUTUBE_COOKIES = previousCookies;
    }

    const douyinStaging = await platformStaging(t, "shiji-platform-qa-cookie-douyin-");
    const missingPath = path.join(await tempDir(t, "shiji-platform-qa-cookie-missing-"), "absent.txt");
    await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
    const douyin = await createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, youtubeCookies: missingPath
    }).download(adapterJob(douyinStaging, {
      url: "https://www.douyin.com/video/7300000000000000001",
      originalUrl: "https://www.douyin.com/video/7300000000000000001",
      platform: "douyin",
      workId: "7300000000000000001"
    }));
    assert.equal(douyin.status, "staged", JSON.stringify(douyin));
    const douyinLog = await tool.callLog();
    for (const entry of douyinLog) {
      assert.equal(entry.args.includes("--cookies"), false);
      assert.equal(entry.cookieCopy, null);
      assert.equal(JSON.stringify(entry).includes(missingPath), false);
    }
    assert.equal(JSON.stringify(douyin).includes(missingPath), false);
    assert.deepEqual(await readdir(douyinStaging), ["platform.mp4"]);
  });

  const CONTROL_COOKIE_CASES = [
    ["value-0x01", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0001ue\n"],
    ["value-0x1f", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u001fue\n"],
    ["value-0x7f", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u007fue\n"],
    ["value-0x80", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0080ue\n"],
    ["value-0x85", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0085ue\n"],
    ["value-0x9f", ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u009fue\n"],
    ["name-0x01", ".youtube.com\tTRUE\t/\tTRUE\t0\tSI\u0001D\tvalue\n"],
    ["name-0x80", ".youtube.com\tTRUE\t/\tTRUE\t0\tSI\u0080D\tvalue\n"],
    ["path-0x01", ".youtube.com\tTRUE\t/\u0001\tTRUE\t0\tSID\tvalue\n"],
    ["path-0x9f", ".youtube.com\tTRUE\t/\u009f\tTRUE\t0\tSID\tvalue\n"]
  ];
  await t.test("cookie 控制字符纯校验：值/名称/路径中的 C0 或 DEL 控制字符必须拒绝", () => {
    for (const [label, content] of CONTROL_COOKIE_CASES) {
      assert.equal(validateYouTubeCookieText(content).ok, false, label + " 应被纯校验拒绝");
    }
  });
  await t.test("cookie 控制字符文件经适配器必须安全失败，不得启动工具", async t => {
    const tool = await writeFakeYtdlp(t);
    const fixturePath = path.join(tool.dir, "cookie-control-fixture.mp4");
    await writeFile(fixturePath, fakeMp4("C", 512).body);
    for (const [label, content] of CONTROL_COOKIE_CASES) {
      const bad = await writeCookie(content);
      const staging = await platformStaging(t, "shiji-platform-qa-cookie-control-");
      await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, youtubeCookies: bad.file
      }).download(adapterJob(staging));
      assert.deepEqual(result, { status: "failed", reason: "youtube_cookies_invalid", retryable: false }, label);
      assert.equal(tool.spawned.length, 0, label + " 不得启动工具");
      assert.deepEqual(await readdir(staging), [], label);
      assert.equal(JSON.stringify(result).includes(bad.file), false, label);
    }
  });

  await t.test("无效登录文件安全失败：路径/缺失/目录/无效 UTF-8/格式/域/大小/符号链接/权限", async t => {
    const valid = await writeCookie(COOKIE_TEXT);
    const tool = await writeFakeYtdlp(t);
    const fixturePath = path.join(tool.dir, "cookie-invalid-fixture.mp4");
    await writeFile(fixturePath, fakeMp4("I", 512).body);
    const invalidCases = [
      ["relative", "cookies.txt"],
      ["missing", path.join(await tempDir(t, "shiji-platform-qa-cookie-none-"), "nope.txt")],
      ["directory", await tempDir(t, "shiji-platform-qa-cookie-dir-")],
      ["invalid-utf8", (await writeCookie(Buffer.from([0xff, 0xfe, 0x00, 0x41]))).file],
      ["format", (await writeCookie("not a netscape cookie file\n")).file],
      ["foreign", (await writeCookie(".google.com\tTRUE\t/\tTRUE\t0\tSID\tx\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\ty\n")).file],
      ["broad", (await writeCookie(".com\tTRUE\t/\tTRUE\t0\tSID\tx\n")).file],
      ["oversize", (await writeCookie(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\t" + "a".repeat(YOUTUBE_COOKIES_MAX_BYTES) + "\n")).file],
      ["nul", (await writeCookie(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0000ue\n")).file]
    ];
    const linkDir = await tempDir(t, "shiji-platform-qa-cookie-link-");
    const linkPath = path.join(linkDir, "link.txt");
    try {
      await symlink(valid.file, linkPath);
      invalidCases.push(["symlink", linkPath]);
    } catch {}
    if (process.platform !== "win32") {
      invalidCases.push(["permissions-0644", (await writeCookie(COOKIE_TEXT, { mode: 0o644 })).file]);
    }
    for (const [label, cookiePath] of invalidCases) {
      const staging = await platformStaging(t, "shiji-platform-qa-cookie-invalid-");
      await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, youtubeCookies: cookiePath
      }).download(adapterJob(staging));
      assert.deepEqual(result, { status: "failed", reason: "youtube_cookies_invalid", retryable: false }, label);
      assert.equal(tool.spawned.length, 0, label + " 不得启动工具");
      assert.deepEqual(await readdir(staging), [], label);
      assert.equal(JSON.stringify(result).includes(cookiePath), false, label);
    }
  });

  await t.test("匿名/过期登录验证可重试提示、工具拒绝文件安全失败、抖音不误判、原 stderr/路径/内容不泄露", async t => {
    const tool = await writeFakeYtdlp(t);
    const fixturePath = path.join(tool.dir, "cookie-login-fixture.mp4");
    await writeFile(fixturePath, fakeMp4("L", 512).body);
    const valid = await writeCookie(COOKIE_TEXT);
    const loginStderr = "ERROR: [youtube] synth: Sign in to confirm you're not a bot. Use --cookies for the authentication.\n";
    const assertNoLeak = (result, extra = []) => {
      const text = JSON.stringify(result);
      for (const forbidden of ["Sign in", "not a bot", "cookies-from-browser", "Netscape", "SYNTH_SECRET", valid.file, ...extra]) {
        assert.equal(text.includes(forbidden), false, "结果不得泄露: " + forbidden);
      }
    };

    const runFailure = async (name, cfg, adapterOptions = {}, jobOverrides = {}) => {
      const staging = await platformStaging(t, "shiji-platform-qa-cookie-login-" + name + "-");
      await tool.configure(cfg);
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, ...adapterOptions
      }).download(adapterJob(staging, jobOverrides));
      return { result, staging, spawned: tool.spawned.length, log: await tool.callLog() };
    };

    const anonymous = await runFailure("anonymous", { metadata: [{ exitCode: 1, stderr: loginStderr }] });
    assert.deepEqual(anonymous.result, { status: "failed", reason: "youtube_login_required", retryable: true });
    assert.equal(anonymous.spawned, 1);
    assert.deepEqual(await readdir(anonymous.staging), []);
    assertNoLeak(anonymous.result);

    const expired = await runFailure("expired", { metadata: [{ exitCode: 1, stderr: loginStderr }] },
      { youtubeCookies: valid.file });
    assert.deepEqual(expired.result, { status: "failed", reason: "youtube_login_required", retryable: true });
    assert.equal(expired.spawned, 1);
    assert.equal(expired.log[0].cookieCopy.sha256, COOKIE_SHA);
    assert.deepEqual(await readdir(expired.staging), []);
    assertNoLeak(expired.result);
    assert.equal(await readFile(valid.file, "utf8"), COOKIE_TEXT);

    const downloadLogin = await runFailure("download", {
      metadata: [{ data: platformMeta([720]) }],
      download: { exitCode: 1, stderr: loginStderr }
    });
    assert.deepEqual(downloadLogin.result, { status: "failed", reason: "youtube_login_required", retryable: true });
    assert.equal(downloadLogin.spawned, 2);
    assert.deepEqual(await readdir(downloadLogin.staging), []);
    assertNoLeak(downloadLogin.result);

    const badJsonLogin = await runFailure("badjson-login", {
      metadata: [{ raw: "not json", stderr: loginStderr }]
    });
    assert.deepEqual(badJsonLogin.result, { status: "failed", reason: "youtube_login_required", retryable: true });
    assertNoLeak(badJsonLogin.result);

    const cookieRefused = await runFailure("cookie-refused", {
      metadata: [{ exitCode: 1, stderr: "ERROR: does not look like a Netscape format cookies file\n" }]
    }, { youtubeCookies: valid.file });
    assert.deepEqual(cookieRefused.result, { status: "failed", reason: "youtube_cookies_invalid", retryable: false });
    assert.equal(cookieRefused.spawned, 1);
    assert.equal(cookieRefused.log[0].cookieCopy.sha256, COOKIE_SHA);
    assert.deepEqual(await readdir(cookieRefused.staging), []);
    assertNoLeak(cookieRefused.result);

    const badJsonCookie = await runFailure("badjson-cookie", {
      metadata: [{ raw: "not json", stderr: "ERROR: invalid cookie file\n" }]
    }, { youtubeCookies: valid.file });
    assert.deepEqual(badJsonCookie.result, { status: "failed", reason: "youtube_cookies_invalid", retryable: false });

    const douyinLogin = await runFailure("douyin", { metadata: [{ exitCode: 1, stderr: loginStderr }] },
      { youtubeCookies: valid.file },
      {
        url: "https://www.douyin.com/video/7300000000000000001",
        originalUrl: "https://www.douyin.com/video/7300000000000000001",
        platform: "douyin",
        workId: "7300000000000000001"
      });
    assert.deepEqual(douyinLogin.result, { status: "failed", reason: "platform_failed", retryable: true });
    assert.equal(douyinLogin.spawned, 1);
    assert.equal(douyinLogin.log[0].cookieCopy, null);
    assert.equal(douyinLogin.log[0].args.includes("--cookies"), false);
    assert.deepEqual(await readdir(douyinLogin.staging), []);
    assertNoLeak(douyinLogin.result);
  });

  await t.test("活动接口原因码/文案与真实适配器归档全链路：合成登录文件只用于 YouTube 任务且不泄漏", async t => {
    const dir = await tempDir(t, "shiji-platform-qa-cookie-reasons-");
    const adapter = fakePlatformAdapter(async job => {
      if (job.workId === "loginreq001") return { status: "failed", reason: "youtube_login_required", retryable: true };
      return { status: "failed", reason: "youtube_cookies_invalid", retryable: false };
    });
    const reasonArchive = await openTestArchive(t, { dir, platformAdapter: adapter });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(reasonArchive.env, {
        id,
        text: "登录原因 https://www.youtube.com/watch?v=loginreq001 文件原因 https://www.youtube.com/watch?v=invalidck01"
      })).status, 201);
      const failed = await waitActivity(reasonArchive.env, id, links =>
        links.length === 2 && links.every(link => link.status === "failed"), { timeout: 6000 });
      assert.equal(failed.links[0].errorCode, "youtube_login_required");
      assert.equal(failed.links[0].canRetry, true);
      assert.match(failed.links[0].reason, /YouTube 要求登录验证/u);
      assert.match(failed.links[0].reason, /重试/u);
      assert.match(failed.links[0].reason, /登录文件/u);
      assert.equal(failed.links[1].errorCode, "youtube_cookies_invalid");
      assert.equal(failed.links[1].canRetry, true);
      assert.match(failed.links[1].reason, /YouTube 登录文件不可用/u);
      assert.equal(JSON.stringify(failed).includes("SYNTH_SECRET"), false);
      assert.equal(JSON.stringify(failed).includes("cookies.txt"), false);
      assert.equal("snapshotId" in failed.links[0], false);
      assert.equal("snapshotId" in failed.links[1], false);
      assert.deepEqual(await stageEntries(dir), []);
      assert.equal((await snapshotEntries(dir)).length, 0);
    } finally {
      await reasonArchive.archive.close();
    }

    const tool = await writeFakeYtdlp(t);
    const fixture = synthVideo("W", { size: 1024 });
    const fixturePath = path.join(tool.dir, "cookie-archive-fixture.mp4");
    await writeFile(fixturePath, fixture.body);
    const source = await writeCookie(COOKIE_TEXT);
    await tool.configure({ metadata: [{ data: platformMeta([720]) }], download: { fixturePath } });
    const realAdapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, youtubeCookies: source.file
    });
    const archiveDir = await tempDir(t, "shiji-platform-qa-cookie-e2e-");
    const e2e = await openTestArchive(t, { dir: archiveDir, platformAdapter: realAdapter });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(e2e.env, {
        id, text: "合成登录文件归档 https://www.youtube.com/watch?v=cookiee2e01"
      })).status, 201);
      const saved = await waitLink(e2e.env, id, 0, link => link.status === "saved", { timeout: 8000 });
      assert.equal(saved.links[0].kind, "video");
      assert.equal(saved.links[0].video.width, 320);
      const snapshotId = saved.links[0].snapshotId;
      assert.deepEqual((await apiRaw(e2e.env, "/api/archives/" + snapshotId + "/video")).body, fixture.body);
      const log = await tool.callLog();
      assert.deepEqual(log.map(item => item.phase), ["meta", "download"]);
      for (const entry of log) {
        assert.ok(entry.args.includes("--cookies"));
        assert.equal(entry.cookieCopy.sha256, COOKIE_SHA);
        assert.equal(entry.args.includes(source.file), false);
      }
      const manifestRaw = await readFile(path.join(archiveDir, "archives", "snapshots", snapshotId, "manifest.json"), "utf8");
      assert.equal(manifestRaw.includes(source.file), false);
      assert.equal(manifestRaw.includes("SYNTH_SECRET"), false);
      assert.equal(await readFile(source.file, "utf8"), COOKIE_TEXT);
      assert.deepEqual(await stageEntries(archiveDir), []);
      assert.equal(JSON.stringify(saved).includes(source.file), false);
    } finally {
      await e2e.archive.close();
    }
  });
});
// ---------------------------------------------------------------------------
// 2026-12-26 9715979：平台元数据投影/128 MiB、2 GiB 与分轨/合并峰值独立回归
// ---------------------------------------------------------------------------
const QA_MIB = 1024 * 1024;
const QA_GIB = 1024 * QA_MIB;
const QA_METADATA_INFO_FIELDS = ["_type", "title", "duration", "is_live", "live_status"];
const QA_METADATA_FORMAT_FIELDS = [
  "format_id", "ext", "vcodec", "acodec", "width", "height", "fps", "tbr",
  "filesize", "filesize_approx", "protocol", "format_note", "has_drm"
];

function qaProjectFields(value, fields) {
  const output = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return output;
  for (const key of fields) if (Object.hasOwn(value, key)) output[key] = value[key];
  return output;
}

function qaProjectedMetadata(data) {
  if (data && typeof data === "object" && (data._type === "playlist" || Array.isArray(data.entries))) {
    return "PLAYLIST\t" + JSON.stringify(qaProjectFields(data, ["_type", "title", "playlist_count"])) + "\n";
  }
  const info = qaProjectFields(data, QA_METADATA_INFO_FIELDS);
  const formats = (Array.isArray(data?.formats) ? data.formats : []).map(item => qaProjectFields(item, QA_METADATA_FORMAT_FIELDS));
  return "INFO\t" + JSON.stringify(info) + "\nFORMATS\t" + JSON.stringify(formats) + "\n";
}

function qaWaitClose(child) {
  return new Promise(resolve => {
    if (child.killed) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 500);
    timer.unref?.();
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function qaControlledTool(fixtureBytes, metaSpec, downloadSpec = {}) {
  const invocations = [];
  const spawnFake = (command, args, options) => {
    const isMeta = args.includes("--print") || args.includes("--dump-single-json");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.pid = 91000 + invocations.length;
    let closed = false;
    const close = (code = 0, signal = null) => {
      if (closed) return;
      closed = true;
      setImmediate(() => child.emit("close", code, signal));
    };
    child.kill = () => {
      child.killed = true;
      if (!closed) {
        closed = true;
        setImmediate(() => child.emit("close", null, "SIGKILL"));
      }
    };
    invocations.push({ kind: isMeta ? "meta" : "download", args: [...args], options, child });
    setImmediate(async () => {
      try {
        const spec = isMeta ? metaSpec : downloadSpec;
        for (const chunk of spec?.stderrChunks ?? []) {
          if (child.killed) return;
          child.stderr.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        for (const chunk of spec?.stdoutChunks ?? []) {
          if (child.killed) return;
          child.stdout.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          if (spec?.delayMs) await sleep(spec.delayMs);
          if (child.killed) return;
        }
        if (spec?.exitCode) {
          close(spec.exitCode, null);
          return;
        }
        if (isMeta) {
          close(0, null);
          return;
        }
        if (downloadSpec.handler) {
          await downloadSpec.handler({ args, child, close });
          return;
        }
        const outputIndex = args.indexOf("-o");
        const outputPath = args[outputIndex + 1].replace("%(ext)s", "mp4");
        await writeFile(outputPath, spec?.body ?? fixtureBytes);
        close(0, null);
      } catch (error) {
        child.stderr.emit("data", Buffer.from(String(error)));
        close(1, null);
      }
    });
    return child;
  };
  return { spawn: spawnFake, invocations };
}

test("R81 9715979 平台元数据投影与 128 MiB 独立回归：仅必要字段、解析边界、大投影/跨块 UTF-8、严格上限与分类", async t => {
  const fixtureBytes = fakeMp4("M", 2048).body;

  await t.test("默认上限 128 MiB、下载/错误输出仍 64 KiB，旧 4/32 MiB 与整份元数据字段不再用于参数", async () => {
    assert.equal(PLATFORM_ADAPTER_LIMITS.metadataStdoutLimitBytes, 128 * QA_MIB);
    assert.equal(PLATFORM_ADAPTER_LIMITS.downloadOutputLimitBytes, 64 * 1024);
    assert.equal(PLATFORM_ADAPTER_LIMITS.stderrLimitBytes, 64 * 1024);
    assert.equal(PLATFORM_ADAPTER_LIMITS.metadataTimeoutMs, 60000);
    assert.equal(Object.hasOwn(PLATFORM_ADAPTER_LIMITS, "stdoutLimitBytes"), false);
    const adapterSource = await readFile(path.join(projectRoot, "archive-platform-adapter.mjs"), "utf8");
    assert.equal(adapterSource.includes("stdoutLimitBytes"), false, "旧 stdoutLimitBytes 名称应移除");
    assert.equal(adapterSource.includes("--dump-single-json"), false, "不应回退整份元数据输出");
    const archiveSource = await readFile(path.join(projectRoot, "archive.mjs"), "utf8");
    assert.match(archiveSource, /platform_metadata_too_large:\s*"平台返回的元数据超过大小上限，未保存服务器副本。"/u);
  });

  await t.test("投影解析纯函数：标签/重复块/播放列表/非法 JSON/非数组/未知行分类准确，允许空行与 CRLF", () => {
    assert.deepEqual(parsePlatformMetadataOutput(""), { ok: false, code: "invalid" });
    assert.deepEqual(parsePlatformMetadataOutput("PLAYLIST\t{\"_type\":\"playlist\",\"title\":\"列表\"}\n"),
      { ok: false, code: "unsupported_target" });
    assert.deepEqual(parsePlatformMetadataOutput(
      "INFO\t{\"_type\":\"video\",\"title\":\"A\"}\nFORMATS\t[]\nINFO\t{\"_type\":\"video\",\"title\":\"B\"}\nFORMATS\t[]\n"
    ), { ok: false, code: "unsupported_target" });
    assert.deepEqual(parsePlatformMetadataOutput(
      "INFO\t{\"_type\":\"video\",\"title\":\"A\"}\nFORMATS\t[]\nFORMATS\t[]\n"
    ), { ok: false, code: "unsupported_target" });
    assert.deepEqual(parsePlatformMetadataOutput("INFO\t{\"_type\":\"playlist\",\"entries\":[]}\nFORMATS\t[]\n"),
      { ok: false, code: "unsupported_target" });
    assert.deepEqual(parsePlatformMetadataOutput("INFO\t{\"title\":\"A\"}\nFORMATS\t["),
      { ok: false, code: "invalid" });
    assert.deepEqual(parsePlatformMetadataOutput("INFO\t{\"title\":\"A\"}\nFORMATS\t{}"),
      { ok: false, code: "invalid" });
    assert.deepEqual(parsePlatformMetadataOutput("INFO\t[]\nFORMATS\t[]\n"),
      { ok: false, code: "invalid" });
    assert.deepEqual(parsePlatformMetadataOutput("UNKNOWN\t{}\nINFO\t{\"title\":\"A\"}\nFORMATS\t[]\n"),
      { ok: false, code: "invalid" });
    assert.deepEqual(parsePlatformMetadataOutput("INFO\t{\"title\":\"A\"}\n"), { ok: false, code: "invalid" });
    const compact = parsePlatformMetadataOutput(
      "\r\nINFO\t{\"_type\":\"video\",\"title\":\"A\",\"duration\":3}\r\n\r\nFORMATS\t[{\"format_id\":\"v720\",\"width\":1280,\"height\":720}]\r\n"
    );
    assert.equal(compact.ok, true);
    assert.equal(compact.metadata.title, "A");
    assert.equal(compact.metadata.duration, 3);
    assert.equal(compact.metadata.formats.length, 1);
  });

  await t.test("真实子进程 5 MiB 投影元数据（长 UTC-8 标题）超过旧 4 MiB 仍成功；未投影的描述/签名/请求头不进入参数或结果", async t => {
    const tool = await writeFakeYtdlp(t);
    const fixturePath = path.join(tool.dir, "projection-large-fixture.mp4");
    await writeFile(fixturePath, fixtureBytes);
    const base = platformMeta([720]);
    const largeTitle = "合成大标题🎬" + "中".repeat(Math.ceil((5 * QA_MIB) / 3)) + "尾部";
    const metadata = {
      ...base,
      title: largeTitle,
      description: "PROJECTION_SECRET_DESC_" + "x".repeat(2 * QA_MIB),
      thumbnail: "https://signed.qatopic.dev/thumb?token=SECRET_THUMB",
      formats: base.formats.map(item => ({
        ...item,
        url: "https://signed.qatopic.dev/v?token=SECRET_URL",
        http_headers: { Authorization: "SECRET_HEADER" }
      }))
    };
    const projectedBytes = Buffer.byteLength(qaProjectedMetadata(metadata), "utf8");
    assert.ok(projectedBytes > 4 * QA_MIB && projectedBytes < 128 * QA_MIB);
    const staging = await platformStaging(t, "shiji-platform-qa-projection-large-");
    await tool.configure({ metadata: [{ data: metadata }], download: { fixturePath } });
    tool.spawned.length = 0;
    const result = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(staging));
    assert.equal(result.status, "staged", JSON.stringify(result));
    assert.ok(result.metadata.title.startsWith("合成大标题🎬"));
    assert.ok(result.metadata.title.length <= 300);
    assert.equal(result.metadata.selected.formatSelector, "v720+a128");
    assert.equal(JSON.stringify(result).includes("PROJECTION_SECRET"), false);
    assert.equal(JSON.stringify(result).includes("SECRET_URL"), false);
    assert.equal(JSON.stringify(result).includes("SECRET_THUMB"), false);
    assert.equal(JSON.stringify(result).includes("SECRET_HEADER"), false);
    const log = await tool.callLog();
    assert.deepEqual(log.map(item => item.phase), ["meta", "download"]);
    assert.equal(log[0].args.includes("--dump-single-json"), false);
    const templates = log[0].args.filter((arg, index) => log[0].args[index - 1] === "--print");
    assert.equal(templates.length, 3);
    assert.equal(templates.some(template => /description|thumbnail|http_headers|%\(formats\)|%(url)/iu.test(template)), false);
    assert.equal(log[0].args.some(arg => arg.includes("PROJECTION_SECRET") || arg.includes("SECRET_URL")), false);
    assert.deepEqual(await readdir(staging), ["platform.mp4"]);
  });

  const runChunked = async (name, metaSpec, limit, downloadSpec = {}) => {
    const staging = await platformStaging(t, "shiji-platform-qa-projection-" + name + "-");
    const tool = qaControlledTool(fixtureBytes, metaSpec, downloadSpec);
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.spawn,
      ...(limit !== undefined ? { metadataStdoutLimitBytes: limit } : {})
    });
    const result = await adapter.download(adapterJob(staging));
    return { result, staging, invocations: tool.invocations };
  };

  await t.test("严格字节边界与跨块 UTF-8：恰好等于上限通过、多 1 字节终止 platform_metadata_too_large、非法/尾部坏 UTF-8 与非法 JSON 区分且不泄露", async () => {
    const boundaryText = qaProjectedMetadata(platformMeta([720], { title: "边界🎬标题" }));
    const boundaryBuffer = Buffer.from(boundaryText, "utf8");
    const emojiIndex = boundaryBuffer.indexOf(Buffer.from("🎬", "utf8"));
    assert.ok(emojiIndex > 0);
    const splitAt = emojiIndex + 1;
    const exactChunks = [boundaryBuffer.subarray(0, splitAt), boundaryBuffer.subarray(splitAt)];

    const exact = await runChunked("exact", { stdoutChunks: exactChunks }, boundaryBuffer.length);
    assert.equal(exact.result.status, "staged", JSON.stringify(exact.result));
    assert.equal(exact.result.metadata.title, "边界🎬标题");
    assert.equal(exact.result.metadata.selected.formatSelector, "v720+a128");
    assert.equal(exact.invocations.filter(item => item.kind === "meta").length, 1);
    assert.equal(exact.invocations.filter(item => item.kind === "download").length, 1);
    assert.deepEqual(await readdir(exact.staging), ["platform.mp4"]);

    const over = await runChunked("over", { stdoutChunks: [...exactChunks, Buffer.from(" ")] }, boundaryBuffer.length);
    assert.deepEqual(over.result, { status: "failed", reason: "platform_metadata_too_large", retryable: false });
    assert.equal(over.invocations.length, 1);
    assert.equal(over.invocations[0].kind, "meta");
    assert.equal(over.invocations[0].child.killed, true);
    assert.deepEqual(await readdir(over.staging), []);

    const fallbackLimit = await runChunked("fallback-limit", { stdoutChunks: exactChunks }, 0);
    assert.equal(fallbackLimit.result.status, "staged", JSON.stringify(fallbackLimit.result));
    assert.equal(fallbackLimit.result.metadata.title, "边界🎬标题");

    const invalidUtf8 = await runChunked("invalid-utf8", {
      stdoutChunks: [Buffer.concat([
        Buffer.from("INFO\t{\"_type\":\"video\",\"title\":\"", "utf8"), Buffer.from([0xff, 0xfe]), Buffer.from("\"}\nFORMATS\t[]\n", "utf8")
      ])]
    });
    assert.deepEqual(invalidUtf8.result, { status: "failed", reason: "platform_invalid_metadata", retryable: false });
    assert.equal(invalidUtf8.invocations.length, 1);
    assert.deepEqual(await readdir(invalidUtf8.staging), []);

    const trailingInvalidUtf8 = await runChunked("trailing-invalid-utf8", {
      stdoutChunks: [boundaryBuffer, Buffer.from([0xff])]
    });
    assert.deepEqual(trailingInvalidUtf8.result, { status: "failed", reason: "platform_invalid_metadata", retryable: false });
    assert.equal(trailingInvalidUtf8.invocations.length, 1);
    assert.deepEqual(await readdir(trailingInvalidUtf8.staging), []);

    const invalidJson = await runChunked("invalid-json", {
      stdoutChunks: [Buffer.from("INFO\t{\"secret_raw_output\":\"DO_NOT_LEAK_RAW", "utf8")]
    });
    assert.deepEqual(invalidJson.result, { status: "failed", reason: "platform_invalid_metadata", retryable: false });
    assert.equal(invalidJson.invocations.length, 1);
    assert.equal(JSON.stringify(invalidJson.result).includes("DO_NOT_LEAK_RAW"), false);
    assert.deepEqual(await readdir(invalidJson.staging), []);

    const duplicate = await runChunked("duplicate", {
      stdoutChunks: [
        Buffer.from(qaProjectedMetadata(platformMeta([720])) + qaProjectedMetadata(platformMeta([720])), "utf8")
      ]
    });
    assert.deepEqual(duplicate.result, { status: "failed", reason: "platform_unsupported_target", retryable: false });
    assert.equal(duplicate.invocations.length, 1);
    assert.deepEqual(await readdir(duplicate.staging), []);

    const playlist = await runChunked("playlist", {
      stdoutChunks: [Buffer.from("PLAYLIST\t{\"_type\":\"playlist\",\"title\":\"列表\"}\n", "utf8")]
    });
    assert.deepEqual(playlist.result, { status: "failed", reason: "platform_unsupported_target", retryable: false });
    assert.equal(playlist.invocations.length, 1);
    assert.deepEqual(await readdir(playlist.staging), []);

    const live = await runChunked("live", {
      stdoutChunks: [Buffer.from(qaProjectedMetadata(platformMeta([720], { is_live: false, live_status: "is_upcoming" })), "utf8")]
    });
    assert.deepEqual(live.result, { status: "failed", reason: "platform_live_unsupported", retryable: false });
    assert.equal(live.invocations.length, 1);
    assert.deepEqual(await readdir(live.staging), []);

    const drmOnly = platformMeta([720], { formats: [
      rawFormat("v720", 1280, 720, { acodec: "mp4a.40.2", has_drm: true })
    ] });
    const drm = await runChunked("drm-only", {
      stdoutChunks: [Buffer.from(qaProjectedMetadata(drmOnly), "utf8")]
    });
    assert.deepEqual(drm.result, { status: "failed", reason: "platform_format_unavailable", retryable: false });
    assert.equal(drm.invocations.length, 1);
    assert.deepEqual(await readdir(drm.staging), []);

    const drmError = await runChunked("drm-error", {
      exitCode: 1,
      stderrChunks: [Buffer.from("ERROR: [generic] x: This video is DRM protected\n", "utf8")]
    });
    assert.deepEqual(drmError.result, { status: "failed", reason: "platform_format_unavailable", retryable: false });
    assert.equal(drmError.invocations.length, 1);
    assert.deepEqual(await readdir(drmError.staging), []);

    const customOverflow = await runChunked("custom-overflow", {
      stdoutChunks: [Buffer.alloc(1024, 0x20), Buffer.alloc(1024, 0x20)]
    }, 1024);
    assert.deepEqual(customOverflow.result, { status: "failed", reason: "platform_metadata_too_large", retryable: false });
    assert.equal(customOverflow.invocations.length, 1);
    assert.equal(customOverflow.invocations[0].child.killed, true);
    assert.deepEqual(await readdir(customOverflow.staging), []);

    const downloadStdout = await runChunked("download-stdout", {
      stdoutChunks: [Buffer.from(qaProjectedMetadata(platformMeta([720])), "utf8")]
    }, undefined, {
      stdoutChunks: [Buffer.alloc(100 * 1024, 0x78)]
    });
    assert.equal(downloadStdout.result.status, "staged", JSON.stringify(downloadStdout.result));
    assert.equal(downloadStdout.invocations.length, 2);
    assert.equal(downloadStdout.invocations[1].child.killed, false);
    assert.deepEqual(await readdir(downloadStdout.staging), ["platform.mp4"]);

    const largeStderr = await runChunked("large-stderr", {
      exitCode: 1,
      stderrChunks: [
        Buffer.from("ERROR: [youtube] x: Sign in to confirm you're not a bot.\n", "utf8"),
        Buffer.alloc(200 * 1024, 0x65)
      ]
    });
    assert.deepEqual(largeStderr.result, { status: "failed", reason: "youtube_login_required", retryable: true });
    assert.equal(largeStderr.invocations.length, 1);
    assert.equal(JSON.stringify(largeStderr.result).includes("Sign in"), false);
    assert.deepEqual(await readdir(largeStderr.staging), []);
  });
});

test("R81/R78 9715979 视频 2 GiB、平台分轨 2 GiB/合并峰值 4 GiB 与磁盘预算独立回归：默认值、纯函数、实际峰值与归档参数", async t => {
  await t.test("默认常量、时长/超时/磁盘预算与 2 GiB/分轨/峰值含边界 +1 分类", () => {
    assert.equal(ARCHIVE_LIMITS.maxVideoBytes, 2 * QA_GIB);
    assert.equal(ARCHIVE_LIMITS.maxPlatformTrackBytes, 2 * QA_GIB);
    assert.equal(ARCHIVE_LIMITS.maxPlatformMergePeakBytes, 4 * QA_GIB);
    assert.equal(ARCHIVE_LIMITS.maxArchiveDiskBytes, 32 * QA_GIB);
    assert.equal(ARCHIVE_LIMITS.minFreeDiskBytes, 2 * QA_GIB);
    assert.equal(ARCHIVE_LIMITS.maxVideoDurationMs, 2 * 60 * 60 * 1000);
    assert.equal(ARCHIVE_LIMITS.videoJobTimeoutMs, 60 * 60 * 1000);
    assert.equal(ARCHIVE_LIMITS.videoValidationTimeoutMs, 20 * 60 * 1000);
    assert.equal(ARCHIVE_LIMITS.videoProbeTimeoutMs, 30 * 1000);
    assert.equal(ARCHIVE_LIMITS.maxImageBytes, 20 * QA_MIB);
    assert.equal(ARCHIVE_LIMITS.maxTotalImageBytes, 80 * QA_MIB);
    assert.equal(ARCHIVE_LIMITS.maxImages, 12);

    const selectionMeta = (duration, videoBytes) => normalizePlatformCandidates(platformMeta([720], {
      duration,
      formats: [
        rawFormat("v720", 1280, 720, { filesize: videoBytes }),
        audioFormat({ format_id: "a128", filesize: 512 })
      ]
    }));
    const selectBoundary = (duration, videoBytes) => {
      const metadata = selectionMeta(duration, videoBytes);
      return selectPlatformFormat({
        formats: metadata.formats, durationMs: metadata.durationMs,
        maxDurationMs: ARCHIVE_LIMITS.maxVideoDurationMs, byteLimit: ARCHIVE_LIMITS.maxVideoBytes
      });
    };
    assert.equal(selectBoundary(7200, 2 * QA_GIB - 512).ok, true);
    assert.equal(selectBoundary(7200.001, 2 * QA_GIB - 512).code, "video_too_long");
    assert.equal(selectBoundary(60, 2 * QA_GIB - 512).ok, true);
    assert.equal(selectBoundary(60, 2 * QA_GIB - 511).code, "too_large");

    const minFree = 2 * QA_GIB;
    const maxArchive = 32 * QA_GIB;
    assert.deepEqual(videoStorageBudget({
      freeBytes: minFree + 2 * QA_GIB, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive,
      declaredBytes: 2 * QA_GIB
    }), { freeSlack: 2 * QA_GIB, archiveSlack: maxArchive, required: 2 * QA_GIB });
    assert.equal(videoStorageBudget({
      freeBytes: minFree + 2 * QA_GIB, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive,
      declaredBytes: 2 * QA_GIB + 1
    }), null);
    assert.ok(videoStorageBudget({
      freeBytes: minFree + 2 * QA_GIB, usageBytes: maxArchive - 2 * QA_GIB,
      minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 2 * QA_GIB
    }));
    assert.equal(videoStorageBudget({
      freeBytes: minFree + 2 * QA_GIB, usageBytes: maxArchive - 2 * QA_GIB,
      minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 2 * QA_GIB + 1
    }), null);
    assert.deepEqual(videoStorageBudget({
      freeBytes: minFree + 1024, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 1024
    }), { freeSlack: 1024, archiveSlack: maxArchive, required: 1024 });
    assert.equal(videoStorageBudget({
      freeBytes: minFree + 1024, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 1025
    }), null);

    const defaults = {
      maxVideoBytes: 2 * QA_GIB, maxPlatformTrackBytes: 2 * QA_GIB, maxPlatformMergePeakBytes: 4 * QA_GIB,
      byteLimit: 2 * QA_GIB, trackLimit: 2 * QA_GIB, peakLimit: 4 * QA_GIB
    };
    const usage = files => classifyPlatformWorkFiles(files);
    assert.equal(platformUsageViolation(usage([
      { relative: "media.f137.mp4", size: 2 * QA_GIB - 1024 },
      { relative: "media.f140.m4a", size: 1024 }
    ]), defaults), null);
    assert.equal(platformUsageViolation(usage([
      { relative: "media.f137.mp4", size: 2 * QA_GIB - 1023 },
      { relative: "media.f140.m4a", size: 1024 }
    ]), defaults), "too_large");
    assert.equal(platformUsageViolation(usage([{ relative: "media.mp4", size: 2 * QA_GIB }]), defaults), null);
    assert.equal(platformUsageViolation(usage([{ relative: "media.mp4", size: 2 * QA_GIB + 1 }]), defaults), "too_large");
    assert.equal(platformUsageViolation(usage([
      { relative: "media.f137.mp4", size: 2 * QA_GIB },
      { relative: "media.temp.mp4", size: 2 * QA_GIB }
    ]), defaults), null);
    assert.equal(platformUsageViolation(usage([
      { relative: "media.f137.mp4", size: 2 * QA_GIB },
      { relative: "media.temp.mp4", size: 2 * QA_GIB + 1 }
    ]), defaults), "too_large");
    assert.deepEqual(usage([{ relative: "media.f137.mp4", size: 500 }, { relative: "media.temp.mp4", size: 700 }]),
      { trackBytes: 500, outputBytes: 700, peakBytes: 1200 });
    const tight = { ...defaults, byteLimit: 3 * QA_GIB, trackLimit: 2 * QA_GIB, peakLimit: 3 * QA_GIB };
    assert.equal(platformUsageViolation({ trackBytes: 2 * QA_GIB, outputBytes: QA_GIB, peakBytes: 3 * QA_GIB }, tight), null);
    assert.equal(platformUsageViolation({ trackBytes: 2 * QA_GIB, outputBytes: QA_GIB + 1, peakBytes: 3 * QA_GIB + 1 }, tight),
      "storage_full");
    assert.equal(platformUsageViolation({ trackBytes: 2 * QA_GIB + 1, outputBytes: 0, peakBytes: 2 * QA_GIB + 1 }, tight),
      "too_large");
    assert.equal(platformUsageViolation({ trackBytes: 1.5 * QA_GIB + 1, outputBytes: 0, peakBytes: 1.5 * QA_GIB + 1 }, {
      ...defaults, trackLimit: 1.5 * QA_GIB, peakLimit: 4 * QA_GIB
    }), "storage_full");
  });

  await t.test("measurePlatformWork 不计 cookies 目录，分轨/临时输出/最终输出分类与真实子进程峰值预算", async t => {
    const measureDir = await tempDir(t, "shiji-platform-qa-measure-");
    await mkdir(path.join(measureDir, "cookies"), { recursive: true });
    await mkdir(path.join(measureDir, "nested"), { recursive: true });
    await writeFile(path.join(measureDir, "cookies", "cookies.txt"), Buffer.alloc(123, 0x61));
    await writeFile(path.join(measureDir, "media.f137.mp4"), Buffer.alloc(1000, 0x62));
    await writeFile(path.join(measureDir, "nested", "fragment.part"), Buffer.alloc(500, 0x63));
    await writeFile(path.join(measureDir, "media.temp.mp4"), Buffer.alloc(700, 0x64));
    assert.deepEqual(await measurePlatformWork(measureDir), { trackBytes: 1500, outputBytes: 700, peakBytes: 2200 });

    const fixtureBytes = fakeMp4("M", 2048).body;
    const metadataText = qaProjectedMetadata(platformMeta([720], { formats: [
      rawFormat("v720", 1280, 720, { filesize: 2000 }), audioFormat({ filesize: 500 })
    ] }));
    const runCase = async (name, jobOverrides, downloadHandler) => {
      const staging = await platformStaging(t, "shiji-platform-qa-peak-" + name + "-");
      const combined = qaControlledTool(fixtureBytes, { stdoutChunks: [Buffer.from(metadataText, "utf8")] }, { handler: downloadHandler });
      const realAdapter = createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: combined.spawn, monitorIntervalMs: 10
      });
      const result = await realAdapter.download(adapterJob(staging, {
        byteLimit: 6000, trackLimit: 6000, peakLimit: 12000,
        limits: {
          maxVideoBytes: 8000, maxPlatformTrackBytes: 8000, maxPlatformMergePeakBytes: 16000,
          maxVideoDurationMs: 3600000
        },
        ...jobOverrides
      }));
      return { result, staging, combined };
    };

    let peakObserved = false;
    const mergeOk = await runCase("merge-ok", {}, async ({ args, child, close }) => {
      const work = path.dirname(args[args.indexOf("-o") + 1]);
      await writeFile(path.join(work, "media.f137.mp4"), fakeMp4("T", 4500).body);
      await writeFile(path.join(work, "media.temp.mp4"), fakeMp4("U", 4500).body);
      await sleep(80);
      if (child.killed) return;
      peakObserved = true;
      await rm(path.join(work, "media.f137.mp4"), { force: true });
      await rm(path.join(work, "media.temp.mp4"), { force: true });
      await writeFile(path.join(work, "media.mp4"), fakeMp4("V", 4500).body);
      close(0, null);
    });
    assert.equal(mergeOk.result.status, "staged", JSON.stringify(mergeOk.result));
    assert.equal(peakObserved, true);
    assert.equal(mergeOk.combined.invocations[1].child.killed, false);
    assert.deepEqual(await readdir(mergeOk.staging), ["platform.mp4"]);

    const trackOver = await runCase("track-over", {}, async ({ args, child }) => {
      const work = path.dirname(args[args.indexOf("-o") + 1]);
      await writeFile(path.join(work, "media.f137.mp4"), fakeMp4("A", 3500).body);
      await writeFile(path.join(work, "media.f140.m4a"), fakeMp4("B", 3500).body);
      await qaWaitClose(child);
    });
    assert.deepEqual(trackOver.result, { status: "failed", reason: "storage_full", retryable: true });
    assert.equal(trackOver.combined.invocations[1].child.killed, true);
    assert.deepEqual(await readdir(trackOver.staging), []);

    const peakOver = await runCase("peak-over", { peakLimit: 8000 }, async ({ args, child }) => {
      const work = path.dirname(args[args.indexOf("-o") + 1]);
      await writeFile(path.join(work, "media.f137.mp4"), fakeMp4("C", 4500).body);
      await writeFile(path.join(work, "media.temp.mp4"), fakeMp4("D", 4500).body);
      await qaWaitClose(child);
    });
    assert.deepEqual(peakOver.result, { status: "failed", reason: "storage_full", retryable: true });
    assert.equal(peakOver.combined.invocations[1].child.killed, true);
    assert.deepEqual(await readdir(peakOver.staging), []);

    const hardTrackOver = await runCase("hard-track-over", {
      limits: {
        maxVideoBytes: 8000, maxPlatformTrackBytes: 4000, maxPlatformMergePeakBytes: 16000,
        maxVideoDurationMs: 3600000
      }
    }, async ({ args, child }) => {
      const work = path.dirname(args[args.indexOf("-o") + 1]);
      await writeFile(path.join(work, "media.f137.mp4"), fakeMp4("E", 4500).body);
      await qaWaitClose(child);
    });
    assert.deepEqual(hardTrackOver.result, { status: "failed", reason: "too_large", retryable: false });
    assert.equal(hardTrackOver.combined.invocations[1].child.killed, true);
    assert.deepEqual(await readdir(hardTrackOver.staging), []);

    const finalOver = await runCase("final-over", {
      byteLimit: 3000, limits: {
        maxVideoBytes: 8000, maxPlatformTrackBytes: 8000, maxPlatformMergePeakBytes: 16000,
        maxVideoDurationMs: 3600000
      }
    }, async ({ args, child }) => {
      const work = path.dirname(args[args.indexOf("-o") + 1]);
      await writeFile(path.join(work, "media.mp4"), fakeMp4("F", 3500).body);
      await qaWaitClose(child);
    });
    assert.deepEqual(finalOver.result, { status: "failed", reason: "storage_full", retryable: true });
    assert.equal(finalOver.combined.invocations[1].child.killed, true);
    assert.deepEqual(await readdir(finalOver.staging), []);
  });

  await t.test("直链 2 GiB+1 拒绝、归档将磁盘余量映射为 byteLimit/trackLimit/peakLimit 并传硬上限；最终产物超限不发布", async t => {
    const overTransport = transportRoutes({
      "/over.mp4": () => ({
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(2 * QA_GIB + 1) },
        body: Buffer.from("x")
      })
    });
    await assert.rejects(fetchArticlePage("https://video.qatopic.dev/over.mp4", {
      lookup: overTransport.lookup, request: overTransport.request
    }), error => error instanceof ArchiveFetchError && error.code === "too_large");

    const video = synthVideo("B", { size: 2048 });
    const dir = await tempDir(t, "shiji-platform-qa-budget-fields-");
    const adapter = fakePlatformAdapter(async job => {
      await writeFile(path.join(job.stagingDir, "platform.mp4"), video.body);
      return { status: "staged", file: path.join(job.stagingDir, "platform.mp4"), metadata: { title: "预算字段", expectAudio: true } };
    });
    // Add trackLimit/peakLimit to the recorded fake adapter call like production adapter contract.
    const calls = [];
    const recordingAdapter = {
      async download(job) {
        calls.push({ byteLimit: job.byteLimit, trackLimit: job.trackLimit, peakLimit: job.peakLimit, limits: job.limits });
        return adapter.download(job);
      }
    };
    const opened = await openTestArchive(t, {
      dir, platformAdapter: recordingAdapter,
      limits: {
        ...ARCHIVE_LIMITS,
        maxVideoBytes: 8000,
        maxPlatformTrackBytes: 8000,
        maxPlatformMergePeakBytes: 16000,
        maxArchiveDiskBytes: 100000000,
        minFreeDiskBytes: 0
      },
      freeDiskBytes: async () => 12000
    });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(opened.env, {
        id, text: "预算字段 https://www.youtube.com/watch?v=bbbbbbbbbbb"
      })).status, 201);
      const saved = await waitLink(opened.env, id, 0, link => link.status === "saved", { timeout: 8000 });
      assert.equal(saved.links[0].kind, "video");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].byteLimit, 8000);
      assert.equal(calls[0].trackLimit, 8000);
      assert.equal(calls[0].peakLimit, 12000);
      assert.equal(calls[0].limits.maxVideoBytes, 8000);
      assert.equal(calls[0].limits.maxPlatformTrackBytes, 8000);
      assert.equal(calls[0].limits.maxPlatformMergePeakBytes, 16000);
    } finally {
      await opened.archive.close();
    }

    const overDir = await tempDir(t, "shiji-platform-qa-final-over-");
    const big = synthVideo("O", { size: 9000 });
    const overAdapter = fakePlatformAdapter(async job => {
      await writeFile(path.join(job.stagingDir, "platform.mp4"), big.body);
      return { status: "staged", file: path.join(job.stagingDir, "platform.mp4"), metadata: { title: "超限", expectAudio: true } };
    });
    const overArchive = await openTestArchive(t, {
      dir: overDir, platformAdapter: overAdapter,
      limits: { ...ARCHIVE_LIMITS, maxVideoBytes: 8000, maxPlatformTrackBytes: 8000, maxPlatformMergePeakBytes: 16000,
        maxArchiveDiskBytes: 100000000, minFreeDiskBytes: 0 },
      freeDiskBytes: async () => 12000
    });
    try {
      const id = randomUUID();
      assert.equal((await sendMessage(overArchive.env, {
        id, text: "最终超限 https://www.youtube.com/watch?v=ccccccccccc"
      })).status, 201);
      const failed = await waitLink(overArchive.env, id, 0, link => link.status === "failed", { timeout: 8000 });
      assert.equal(failed.links[0].errorCode, "too_large");
      assert.equal(failed.links[0].canRetry, true);
      assert.equal("snapshotId" in failed.links[0], false);
      assert.deepEqual(await stageEntries(overDir), []);
      assert.equal((await snapshotEntries(overDir)).length, 0);
    } finally {
      await overArchive.archive.close();
    }
  });
});
