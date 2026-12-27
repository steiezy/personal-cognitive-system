import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { handleApi } from "../api.mjs";
import {
  ARCHIVE_LIMITS, fetchArticlePage, fetchImageResource
} from "../archive-fetch.mjs";
import {
  VideoValidationError, isIsoBmffMp4, parseVideoProbe, parseVideoProgress, validateVideoFile
} from "../archive-video.mjs";
import { openArchive, videoStorageBudget } from "../archive.mjs";
import { openArchiveStore } from "../archive-store.mjs";
import { openVault } from "../vault.mjs";
import serviceEnvModule from "./helpers/service-env.cjs";
import {
  HOME_HTML, PNG, PNG_HASH, SAVED_HTML, TUTORIAL_HTML
} from "./helpers/archive-qa-mock.mjs";
import {
  createVideoTransport, ffmpegVersion, generateVideoFixtures,
  inspectDecodedAv, makeFixtureValidator, resolveFfmpeg, sha256Hex, sleep
} from "./helpers/archive-qa-video.mjs";

const { createServiceEnv } = serviceEnvModule;
const require = createRequire(import.meta.url);
const { stopService } = require("./helpers/browser-cleanup.cjs");
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ffmpegPath = resolveFfmpeg();
const fixtureState = { fixtures: null, dir: null };

before(async () => {
  if (!ffmpegPath) return;
  fixtureState.dir = await mkdtemp(path.join(tmpdir(), "shiji-qa-video-fixtures-"));
  fixtureState.fixtures = await generateVideoFixtures(ffmpegPath, fixtureState.dir);
});

after(async () => {
  if (fixtureState.dir) await rm(fixtureState.dir, { recursive: true, force: true, maxRetries: 5 });
});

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

function syntheticVideo(tag, overrides = {}) {
  const { size: overrideSize, ...metaOverrides } = overrides;
  const meta = {
    container: "mp4", videoCodec: "h264", audioCodec: "aac", hasAudio: true,
    width: 320, height: 240, durationMs: 3000, frameCount: 30, ...metaOverrides
  };
  const size = overrideSize ?? 4096;
  const length = Math.max(64, size);
  const body = Buffer.alloc(length, (tag.codePointAt(0) ?? 65) & 0xff);
  const head = Buffer.alloc(24);
  head.writeUInt32BE(20, 0);
  head.write("ftyp", 4, "latin1");
  head.write("isom", 8, "latin1");
  head.writeUInt32BE(512, 12);
  head.write("isommp42", 16, "latin1");
  head.copy(body, 0);
  for (let index = 24; index < Math.min(length, 64); index++) body[index] = (tag.codePointAt(0) + index) & 0xff;
  return {
    name: tag + ".mp4", tag, body, size: body.length, sha256: sha256Hex(body), meta
  };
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
  const transport = createVideoTransport(options => {
    const url = new URL(options.path, "https://" + options.hostname);
    const route = routes[url.pathname];
    if (typeof route === "function") return route(options, url);
    if (route) return route;
    if (extra.defaultRoute !== undefined) return extra.defaultRoute;
    return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
  }, extra);
  return transport;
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

async function activity(env, id, owner = "local-owner") {
  return await apiJson(env, `/api/messages/${id}/activity`, { owner });
}

async function waitFor(env, id, predicate, { owner = "local-owner", timeout = 8000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const result = await activity(env, id, owner);
    last = result;
    if (result.status === 200 && Array.isArray(result.body.links) && predicate(result.body.links, result.body)) {
      return result.body;
    }
    await sleep(12);
  }
  throw new Error("archive activity did not settle: " + JSON.stringify(last?.body ?? last));
}

async function openVideoArchive(t, {
  dir, transport, validateVideo, ffmpeg, limits, fetchArticle, fetchImage, freeDiskBytes
}) {
  const vault = await openVault(dir);
  const archive = await openTracked(t, {
    vault,
    vaultRoot: vault.rootPath(),
    ...(limits ? { limits } : {}),
    ...(ffmpeg ? { ffmpegPath: ffmpeg } : {}),
    ...(validateVideo ? { validateVideo } : {}),
    ...(freeDiskBytes ? { freeDiskBytes } : {}),
    fetchArticle: fetchArticle ?? ((url, options) => fetchArticlePage(url, {
      ...options, lookup: transport.lookup, request: transport.request
    })),
    fetchImage: fetchImage ?? ((url, options) => fetchImageResource(url, {
      ...options, lookup: transport.lookup, request: transport.request
    }))
  });
  return { vault, archive, env: { JOURNAL: vault, ARCHIVE: archive.capability } };
}

async function stageEntries(dir) {
  const staging = path.join(dir, "archives", "staging");
  const entries = await readdir(staging).catch(() => []);
  return entries;
}

async function snapshotEntries(dir) {
  const snapshots = path.join(dir, "archives", "snapshots");
  const entries = await readdir(snapshots).catch(() => []);
  return entries;
}

function readDb(dir) {
  return new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
}

// ---------------------------------------------------------------------------
// R79 默认上限、运行时清单与 ISO BMFF 分流判定
// ---------------------------------------------------------------------------
test("R79 视频默认上限、运行时清单、本地校验参数约束与 ISO BMFF 判定", async () => {
  assert.deepEqual({
    maxRedirects: ARCHIVE_LIMITS.maxRedirects,
    requestTimeoutMs: ARCHIVE_LIMITS.requestTimeoutMs,
    jobTimeoutMs: ARCHIVE_LIMITS.jobTimeoutMs,
    maxHtmlBytes: ARCHIVE_LIMITS.maxHtmlBytes,
    maxImageBytes: ARCHIVE_LIMITS.maxImageBytes,
    maxTotalImageBytes: ARCHIVE_LIMITS.maxTotalImageBytes,
    maxImages: ARCHIVE_LIMITS.maxImages,
    maxTextChars: ARCHIVE_LIMITS.maxTextChars,
    maxBlocks: ARCHIVE_LIMITS.maxBlocks
  }, {
    maxRedirects: 5,
    requestTimeoutMs: 15000,
    jobTimeoutMs: 25000,
    maxHtmlBytes: 2 * 1024 * 1024,
    maxImageBytes: 20 * 1024 * 1024,
    maxTotalImageBytes: 80 * 1024 * 1024,
    maxImages: 12,
    maxTextChars: 200000,
    maxBlocks: 5000
  });
  assert.deepEqual({
    maxVideoBytes: ARCHIVE_LIMITS.maxVideoBytes,
    maxVideoDurationMs: ARCHIVE_LIMITS.maxVideoDurationMs,
    videoJobTimeoutMs: ARCHIVE_LIMITS.videoJobTimeoutMs,
    videoProbeTimeoutMs: ARCHIVE_LIMITS.videoProbeTimeoutMs,
    videoValidationTimeoutMs: ARCHIVE_LIMITS.videoValidationTimeoutMs,
    maxArchiveDiskBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes,
    minFreeDiskBytes: ARCHIVE_LIMITS.minFreeDiskBytes,
    maxConcurrentJobs: ARCHIVE_LIMITS.maxConcurrentJobs,
    maxConcurrentVideos: ARCHIVE_LIMITS.maxConcurrentVideos
  }, {
    maxVideoBytes: 2 * 1024 * 1024 * 1024,
    maxVideoDurationMs: 2 * 60 * 60 * 1000,
    videoJobTimeoutMs: 60 * 60 * 1000,
    videoProbeTimeoutMs: 30000,
    videoValidationTimeoutMs: 20 * 60 * 1000,
    maxArchiveDiskBytes: 32 * 1024 * 1024 * 1024,
    minFreeDiskBytes: 2 * 1024 * 1024 * 1024,
    maxConcurrentJobs: 3,
    maxConcurrentVideos: 1
  });
  const manifestMod = await import("../scripts/release-manifest.mjs");
  assert.ok(manifestMod.RUNTIME_ROOT_FILES.includes("archive-video.mjs"));
  assert.ok(manifestMod.RUNTIME_ROOT_FILES.includes("archive-fetch.mjs"));
  const source = await readFile(path.join(projectRoot, "archive-video.mjs"), "utf8");
  assert.match(source, /shell:\s*false/u);
  assert.equal(source.includes("shell: true"), false);
  assert.match(source, /\[[\s\S]*?"-nostdin"[\s\S]*?"-hide_banner"[\s\S]*?"-f",\s*"mov"[\s\S]*?"-i",\s*filePath/u);
  assert.match(source, /"-f",\s*"null",\s*"-"/u);
  assert.equal(/https?:\/\//u.test(source), false, "校验模块不应拼接或接收网址");

  const box = (size, type, payload = Buffer.alloc(0)) => {
    const buffer = Buffer.alloc(8 + payload.length);
    buffer.writeUInt32BE(size || buffer.length, 0);
    buffer.write(type, 4, "latin1");
    payload.copy(buffer, 8);
    return buffer;
  };
  const ftyp = brand => {
    const buffer = Buffer.alloc(24);
    buffer.writeUInt32BE(24, 0);
    buffer.write("ftyp", 4, "latin1");
    buffer.write(brand, 8, "latin1");
    buffer.writeUInt32BE(512, 12);
    buffer.write("isommp42", 16, "latin1");
    return buffer;
  };
  assert.equal(isIsoBmffMp4(ftyp("isom")), true);
  assert.equal(isIsoBmffMp4(ftyp("mp42")), true);
  assert.equal(isIsoBmffMp4(ftyp("M4A ")), true);
  assert.equal(isIsoBmffMp4(ftyp("avc1")), true);
  assert.equal(isIsoBmffMp4(Buffer.concat([box(0, "free"), ftyp("isom")])), true);
  assert.equal(isIsoBmffMp4(ftyp("qt  ")), false, "QuickTime 应拒绝");
  assert.equal(isIsoBmffMp4(ftyp("3gp4")), false, "3GP 应拒绝");
  assert.equal(isIsoBmffMp4(ftyp("3gr6")), false);
  assert.equal(isIsoBmffMp4(box(16, "mdat")), false);
  assert.equal(isIsoBmffMp4(Buffer.from("<!doctype html><html>")), false);
  assert.equal(isIsoBmffMp4(Buffer.from("ftypisom")), false);
  assert.equal(isIsoBmffMp4(ftyp("isom").subarray(0, 10)), false);
  assert.equal(isIsoBmffMp4("not a buffer"), false);
  const badType = ftyp("isom");
  badType.write("ft@l", 4, "latin1");
  assert.equal(isIsoBmffMp4(badType), false);

  const probe = parseVideoProbe([
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'C:\\tmp\\demo.mp4':",
    "  Duration: 00:00:03.00, start: 0.000000, bitrate: 76 kb/s",
    "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x240, 30 fps",
    "  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 64 kb/s",
    "  Stream #0:2[0x0]: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 160x120, 90k tbr, 90k tbn (attached pic)",
    ""
  ].join("\n"));
  assert.equal(probe.format, "mov,mp4,m4a,3gp,3g2,mj2");
  assert.equal(probe.durationMs, 3000);
  assert.deepEqual(probe.streams.map(stream => [stream.kind, stream.codec, stream.attachedPic, stream.width, stream.height]), [
    ["video", "h264", false, 320, 240],
    ["audio", "aac", false, null, null],
    ["video", "mjpeg", true, null, null]
  ]);
  const progress = parseVideoProgress("frame=30\nout_time_us=3000000\nprogress=end\n");
  assert.deepEqual(progress, { frame: 30, outTimeUs: 3000000, ended: true });
});

// ---------------------------------------------------------------------------
// R78 本地 FFmpeg 校验（真实 FFmpeg；无工具的环境不注册，避免 skip）
// ---------------------------------------------------------------------------
if (ffmpegPath) {
  test("R78 本地 FFmpeg 校验：音画/无音轨成功，封面/纯音频/编码/截断/超限/超时/工具缺失失败，路径安全", async t => {
    const fixtures = fixtureState.fixtures;
    // 本机单独验收也可用现有 Git 快照构建（N-<build>-g<hash>），功能断言不变。
    assert.match(ffmpegVersion(ffmpegPath), /^ffmpeg version (?:\d+\.|N-\d+-g[0-9a-f]+)/u);
    const av = await validateVideoFile(fixtures.av.path, { ffmpegPath, limits: ARCHIVE_LIMITS });
    assert.deepEqual({
      container: av.container, videoCodec: av.videoCodec, audioCodec: av.audioCodec,
      hasAudio: av.hasAudio, width: av.width, height: av.height, durationMs: av.durationMs
    }, {
      container: "mp4", videoCodec: "h264", audioCodec: "aac",
      hasAudio: true, width: 320, height: 240, durationMs: 3000
    });
    assert.ok(av.frameCount >= 2);
    const decoded = await inspectDecodedAv(ffmpegPath, fixtures.av.path);
    assert.ok(decoded.first.r > 150 && decoded.first.g < 100 && decoded.first.b < 100,
      "前段应为红色画面: " + JSON.stringify(decoded.first));
    assert.ok(decoded.second.b > 150 && decoded.second.r < 100 && decoded.second.g < 100,
      "后段应为蓝色画面: " + JSON.stringify(decoded.second));
    assert.ok(decoded.rms > 0.02, "音轨应可解码出非静音测试音: rms=" + decoded.rms);
    assert.ok(decoded.approxHz > 380 && decoded.approxHz < 500, "测试音应接近 440Hz: " + decoded.approxHz);

    const noaudio = await validateVideoFile(fixtures.noaudio.path, { ffmpegPath, limits: ARCHIVE_LIMITS });
    assert.equal(noaudio.hasAudio, false);
    assert.equal(noaudio.audioCodec, null);
    assert.equal(noaudio.width, 320);
    assert.equal(noaudio.height, 240);
    assert.equal(noaudio.videoCodec, "h264");

    const rejectCode = async (filePath, expected, options = { limits: ARCHIVE_LIMITS }) => {
      await assert.rejects(validateVideoFile(filePath, { ffmpegPath, ...options }),
        error => error?.code === expected, filePath + " 应为 " + expected);
    };
    await rejectCode(fixtures.cover.path, "video_cover_only");
    await rejectCode(fixtures.audioOnly.path, "video_audio_only");
    await rejectCode(fixtures.otherCodec.path, "video_codec_unsupported");
    await rejectCode(fixtures.mp3audio.path, "video_audio_unsupported");
    await rejectCode(fixtures.truncated.path, "video_incomplete");
    await rejectCode(fixtures.av.path, "too_large", {
      limits: { ...ARCHIVE_LIMITS, maxVideoBytes: fixtures.av.size - 1 }
    });
    await rejectCode(fixtures.av.path, "video_too_long", {
      limits: { ...ARCHIVE_LIMITS, maxVideoDurationMs: 1000 }
    });
    await rejectCode(fixtures.av.path, "video_timeout", {
      limits: { ...ARCHIVE_LIMITS, videoProbeTimeoutMs: 1, videoValidationTimeoutMs: 1 }
    });
    const missingTool = path.join(await tempDir(t, "shiji-qa-missing-ffmpeg-"), "no-such-ffmpeg.exe");
    await assert.rejects(validateVideoFile(fixtures.av.path, { ffmpegPath: missingTool, limits: ARCHIVE_LIMITS }),
      error => error?.code === "video_tool_unavailable");
    await assert.rejects(validateVideoFile("relative.mp4", { ffmpegPath, limits: ARCHIVE_LIMITS }),
      error => error?.code === "video_invalid");
    await assert.rejects(validateVideoFile(path.join(fixtures.dir, "missing.mp4"), { ffmpegPath, limits: ARCHIVE_LIMITS }),
      error => error?.code === "video_invalid");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(validateVideoFile(fixtures.av.path, {
      ffmpegPath, limits: ARCHIVE_LIMITS, signal: controller.signal
    }), error => error?.code === "aborted");

    // 本地路径可含空格、中文与 shell 元字符；不得经由 shell 解释。
    const specialDir = path.join(await tempDir(t, "shiji-qa-ffmpeg-path-"), "qa video & 音画 'test' (1)");
    await mkdir(specialDir, { recursive: true });
    const specialFile = path.join(specialDir, "av & 视频 'x' (1).mp4");
    await writeFile(specialFile, fixtures.av.body);
    const special = await validateVideoFile(specialFile, { ffmpegPath, limits: ARCHIVE_LIMITS });
    assert.equal(special.durationMs, 3000);
    assert.equal(special.hasAudio, true);
  });
}

// ---------------------------------------------------------------------------
// R76/R79/R78 视频归档清单、元数据与按需播放范围
// ---------------------------------------------------------------------------
test("R76/R79/R78 视频归档写入不可变清单，元数据仅信息，GET/HEAD 200、首尾/开放 206 与越界 416", async t => {
  const video = syntheticVideo("A", { size: 4096 });
  const rawUrl = "https://media.qatopic.dev/clips/demo.mp4?token=secret#frag";
  const transport = transportRoutes({ "/clips/demo.mp4": videoSpec(video) });
  const dir = await tempDir(t, "shiji-qa-video-play-");
  const { archive, env } = await openVideoArchive(t, {
    dir, transport, validateVideo: makeFixtureValidator({ a: video })
  });
  const messageId = randomUUID();
  const text = "视频附言 " + rawUrl;
  const posted = await sendMessage(env, { id: messageId, text });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.ok, true);
  assert.equal(posted.body.archive.queued, 1);
  const saved = await waitFor(env, messageId, links => links[0].status === "saved");
  const link = saved.links[0];
  assert.equal(link.kind, "video");
  assert.equal(link.url, rawUrl);
  assert.equal(link.title, "demo.mp4");
  assert.deepEqual(link.video, {
    size: video.body.length,
    durationMs: 3000,
    width: 320,
    height: 240,
    hasAudio: true,
    videoCodec: "h264",
    audioCodec: "aac"
  });
  assert.equal(link.imageCount, 0);
  assert.equal(link.missingImages, 0);
  assert.equal(link.canRetry, false);
  assert.match(link.savedAt, /^\d{4}-\d{2}-\d{2}T/u);
  const snapshotId = link.snapshotId;

  const recordText = await readFile(path.join(dir, "records", messageId + ".md"), "utf8");
  assert.ok(recordText.includes(text), "原消息必须保留原话和原 URL");
  const manifestPath = path.join(dir, "archives", "snapshots", snapshotId, "manifest.json");
  const manifestRaw = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.kind, "video");
  assert.equal(manifest.id, snapshotId);
  assert.equal(manifest.title, "demo.mp4");
  assert.equal(manifest.sourceUrl, "https://media.qatopic.dev/clips/demo.mp4");
  assert.deepEqual(manifest.source, {
    scope: "local-owner",
    messageId,
    revision: saved.revision,
    linkIndex: 0,
    jobKind: "article",
    urlHash: sha256Hex(rawUrl)
  });
  assert.deepEqual(manifest.video, {
    file: video.sha256 + ".mp4",
    sha256: video.sha256,
    size: video.body.length,
    durationMs: 3000,
    width: 320,
    height: 240,
    hasAudio: true,
    videoCodec: "h264",
    audioCodec: "aac"
  });
  assert.equal("blocks" in manifest, false);
  assert.equal("images" in manifest, false);
  assert.equal(/token=|secret|#frag/u.test(manifestRaw), false, "清单不得记录查询参数或片段");
  assert.deepEqual((await readdir(path.join(dir, "archives", "snapshots", snapshotId))).sort(),
    [video.sha256 + ".mp4", "manifest.json"]);
  const stored = await readFile(path.join(dir, "archives", "snapshots", snapshotId, video.sha256 + ".mp4"));
  assert.deepEqual(stored, video.body);
  assert.deepEqual(await stageEntries(dir), [], "发布后不得残留暂存目录");
  assert.equal((await lstat(path.join(dir, "archives", "snapshots", snapshotId, video.sha256 + ".mp4"))).isSymbolicLink(), false);

  const db = readDb(dir);
  try {
    const job = db.prepare("SELECT * FROM archive_jobs WHERE message_id=?").get(messageId);
    assert.equal(job.job_kind, "article", "沿用同一链接任务与去重键");
    assert.equal(job.state, "done");
    assert.equal(job.attempt, 1);
    assert.equal(job.url, "https://media.qatopic.dev/clips/demo.mp4");
    assert.equal(job.url_hash, sha256Hex(rawUrl));
    const publication = db.prepare("SELECT * FROM archive_publications WHERE message_id=?").get(messageId);
    assert.equal(publication.kind, "video");
    assert.equal(publication.state, "saved");
    assert.equal(publication.snapshot_id, snapshotId);
    assert.deepEqual(JSON.parse(publication.video_meta), {
      size: video.body.length, durationMs: 3000, width: 320, height: 240,
      hasAudio: true, videoCodec: "h264", audioCodec: "aac"
    });
    const history = db.prepare("SELECT kind, snapshot_id FROM archive_publication_history WHERE message_id=?").all(messageId);
    assert.deepEqual(history.map(row => ({ kind: row.kind, snapshot_id: row.snapshot_id })),
      [{ kind: "video", snapshot_id: snapshotId }]);
  } finally {
    db.close();
  }

  const meta = await apiJson(env, "/api/archives/" + snapshotId);
  assert.equal(meta.status, 200);
  assert.deepEqual(Object.keys(meta.body).sort(), [
    "id", "kind", "linkIndex", "messageId", "savedAt", "sourceUrl", "title", "video"
  ]);
  assert.equal(meta.body.kind, "video");
  assert.equal(meta.body.id, snapshotId);
  assert.equal(meta.body.messageId, messageId);
  assert.equal(meta.body.linkIndex, 0);
  assert.equal(meta.body.title, "demo.mp4");
  assert.equal(meta.body.sourceUrl, "https://media.qatopic.dev/clips/demo.mp4");
  assert.equal(meta.body.savedAt, link.savedAt);
  assert.deepEqual(meta.body.video, {
    url: "/api/archives/" + snapshotId + "/video",
    size: video.body.length,
    sha256: video.sha256,
    durationMs: 3000,
    width: 320,
    height: 240,
    hasAudio: true,
    videoCodec: "h264",
    audioCodec: "aac"
  });
  assert.equal("blocks" in meta.body, false);
  assert.equal("images" in meta.body, false);
  assert.equal((await apiRaw(env, "/api/archives/" + snapshotId + "/images/0")).status, 404);

  const videoRoute = "/api/archives/" + snapshotId + "/video";
  const expectHeaders = (headers, {
    length = video.body.length, contentType = "video/mp4", contentRange = null
  } = {}) => {
    if (contentType !== undefined) assert.equal(headers.get("content-type"), contentType);
    assert.equal(headers.get("accept-ranges"), "bytes");
    assert.equal(headers.get("cache-control"), "private, no-store");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    if (length !== null) assert.equal(headers.get("content-length"), String(length));
    if (contentRange === null) assert.equal(headers.get("content-range"), null);
    else assert.equal(headers.get("content-range"), contentRange);
  };

  const full = await apiRaw(env, videoRoute);
  assert.equal(full.status, 200);
  expectHeaders(full.headers);
  assert.deepEqual(full.body, video.body);
  const headFull = await apiRaw(env, videoRoute, { method: "HEAD" });
  assert.equal(headFull.status, 200);
  expectHeaders(headFull.headers);
  assert.equal(headFull.body.length, 0, "HEAD 不得返回响应体");

  const size = video.body.length;
  const rangeCases = [
    ["bytes=0-0", 0, 0],
    ["bytes=0-99", 0, 99],
    ["bytes=100-199", 100, 199],
    ["bytes=100-", 100, size - 1],
    ["bytes=-50", size - 50, size - 1],
    ["bytes=-99999", 0, size - 1],
    ["bytes=4000-999999", 4000, size - 1],
    ["BYTES = 0 - 9", 0, 9]
  ];
  for (const [header, start, end] of rangeCases) {
    const expected = video.body.subarray(start, end + 1);
    const ranged = await apiRaw(env, videoRoute, { headers: { range: header } });
    assert.equal(ranged.status, 206, header);
    expectHeaders(ranged.headers, {
      length: expected.length,
      contentRange: `bytes ${start}-${end}/${size}`
    });
    assert.deepEqual(ranged.body, expected, header);
    const rangedHead = await apiRaw(env, videoRoute, { method: "HEAD", headers: { range: header } });
    assert.equal(rangedHead.status, 206, "HEAD " + header);
    expectHeaders(rangedHead.headers, {
      length: expected.length,
      contentRange: `bytes ${start}-${end}/${size}`
    });
    assert.equal(rangedHead.body.length, 0, "HEAD range 不得返回响应体");
  }

  for (const header of ["bytes=4096-", "bytes=5000-5100", "bytes=-0", "bytes=999999999999999999999-"]) {
    for (const method of ["GET", "HEAD"]) {
      const unsatisfied = await apiRaw(env, videoRoute, { method, headers: { range: header } });
      assert.equal(unsatisfied.status, 416, method + " " + header);
      expectHeaders(unsatisfied.headers, { length: 0, contentRange: "bytes */" + size, contentType: null });
      assert.equal(unsatisfied.body.length, 0, method + " " + header);
    }
  }

  for (const header of [
    "bytes=0-1,5-6", "items=0-5", "bytes=abc", "bytes=", "bytes=10-5",
    "bytes=0-1, 4-5", "bytes=abc-def", "bytes=--1", "bytes=0-1,"
  ]) {
    const ignored = await apiRaw(env, videoRoute, { headers: { range: header } });
    assert.equal(ignored.status, 200, "非法或多段 Range 按 RFC 忽略: " + header);
    expectHeaders(ignored.headers);
    assert.deepEqual(ignored.body, video.body, header);
    const ignoredHead = await apiRaw(env, videoRoute, { method: "HEAD", headers: { range: header } });
    assert.equal(ignoredHead.status, 200, "HEAD " + header);
    expectHeaders(ignoredHead.headers);
    assert.equal(ignoredHead.body.length, 0);
  }
  await archive.close();
});

// ---------------------------------------------------------------------------
// R76/R79 跨账户、来源失效、清单/文件异常与无归档能力不泄露
// ---------------------------------------------------------------------------
test("R76/R79 跨账户/来源改写/清单与文件异常统一 404，不泄露媒体长度或类型；旧版文章不受影响", async t => {
  const video = syntheticVideo("B", { size: 8192 });
  const rawUrl = "https://media.qatopic.dev/clips/secure.mp4?token=hidden";
  const transport = transportRoutes({
    "/clips/secure.mp4": videoSpec(video),
    "/saved": htmlSpec(SAVED_HTML),
    "/img/real.png": PNG_SPEC
  });
  const dir = await tempDir(t, "shiji-qa-video-sec-");
  const { archive, env } = await openVideoArchive(t, {
    dir, transport, validateVideo: makeFixtureValidator({ b: video })
  });
  const videoId = randomUUID();
  await sendMessage(env, { owner: "owner-a", id: videoId, text: "隔离视频 " + rawUrl });
  const videoActivity = await waitFor(env, videoId, links => links[0].status === "saved", { owner: "owner-a" });
  const snapshotId = videoActivity.links[0].snapshotId;
  const videoRoute = "/api/archives/" + snapshotId + "/video";
  const metaRoute = "/api/archives/" + snapshotId;

  const assertNoMediaLeak = (result, method) => {
    assert.equal(Boolean(result.headers.get("content-type")?.startsWith("video/")), false);
    assert.equal(result.headers.get("accept-ranges"), null);
    assert.equal(result.headers.get("content-range"), null);
    assert.notEqual(result.headers.get("content-length"), String(video.body.length));
    if (method === "HEAD") {
      assert.equal(result.body.length, 0);
      assert.equal(result.headers.get("content-length"), null);
    } else {
      assert.equal(result.body.subarray(0, 4).toString("latin1") === "ftyp", false);
    }
    assert.equal(result.body.includes(video.body.subarray(24, 64)), false);
  };
  for (const method of ["GET", "HEAD"]) {
    const cross = await apiRaw(env, videoRoute, { owner: "owner-b", method });
    assert.equal(cross.status, 404, "跨账户 " + method);
    assertNoMediaLeak(cross, method);
    const crossRange = await apiRaw(env, videoRoute, {
      owner: "owner-b", method, headers: { range: "bytes=0-15" }
    });
    assert.equal(crossRange.status, 404, "跨账户 Range " + method);
    assertNoMediaLeak(crossRange, method);
  }
  const crossMeta = await apiJson(env, metaRoute, { owner: "owner-b" });
  assert.equal(crossMeta.status, 404);
  assert.equal(crossMeta.raw.toString("utf8").includes("secure.mp4"), false);
  assert.equal((await apiJson(env, "/api/archives/" + snapshotId + "/images/0", { owner: "owner-b" })).status, 404);
  assert.equal((await apiRaw(env, videoRoute, { owner: "owner-a" })).status, 200, "所有者仍可读取");

  // 旧版文章快照：没有 kind 字段，仍按文章返回正文与图片；视频端点 404。
  const article = await (async () => {
    const id = randomUUID();
    await sendMessage(env, { owner: "owner-a", id, text: "旧版文章 https://blog.qatopic.dev/saved" });
    const saved = await waitFor(env, id, links => links[0].status === "saved", { owner: "owner-a" });
    return { id, snapshotId: saved.links[0].snapshotId };
  })();
  const articleMeta = await apiJson(env, "/api/archives/" + article.snapshotId, { owner: "owner-a" });
  assert.equal(articleMeta.status, 200);
  assert.ok(Array.isArray(articleMeta.body.blocks));
  assert.equal("kind" in articleMeta.body, false);
  for (const method of ["GET", "HEAD"]) {
    const wrong = await apiRaw(env, "/api/archives/" + article.snapshotId + "/video", { owner: "owner-a", method });
    assert.equal(wrong.status, 404, "文章快照的视频端点 " + method);
    assertNoMediaLeak(wrong, method);
  }
  assert.equal((await apiRaw(env, "/api/archives/" + article.snapshotId + "/images/0", { owner: "owner-a" })).status, 200);

  for (const bad of ["not-a-uuid", "..%2F..%2Fetc", "00000000-0000-0000-0000-000000000000"]) {
    for (const method of ["GET", "HEAD"]) {
      const result = await apiRaw(env, "/api/archives/" + bad + "/video", { method });
      assert.equal(result.status, 404, method + " " + bad);
      assertNoMediaLeak(result, method);
    }
  }

  const noVideoEnv = { ...env, ARCHIVE: { ...archive.capability, getVideo: undefined } };
  const sqliteEnv = {};
  for (const targetEnv of [noVideoEnv, sqliteEnv]) {
    for (const method of ["GET", "HEAD"]) {
      const result = await apiRaw(targetEnv, videoRoute, { method, owner: "owner-a" });
      assert.equal(result.status, 404, "无归档能力 " + method);
      assertNoMediaLeak(result, method);
    }
  }

  // 清单/文件被篡改或缺失：统一 404，不泄露媒体信息；恢复后重新可用。
  const snapshotDir = path.join(dir, "archives", "snapshots", snapshotId);
  const mp4Path = path.join(snapshotDir, video.sha256 + ".mp4");
  const manifestPath = path.join(snapshotDir, "manifest.json");
  const manifestRaw = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw);
  const originalMp4 = await readFile(mp4Path);
  const checkVideo404 = async (label, { metadata = null } = {}) => {
    for (const method of ["GET", "HEAD"]) {
      const result = await apiRaw(env, videoRoute, { owner: "owner-a", method, headers: { range: "bytes=0-63" } });
      assert.equal(result.status, 404, label + " " + method);
      assertNoMediaLeak(result, method);
    }
    if (metadata !== null) {
      const metaResult = await apiJson(env, metaRoute, { owner: "owner-a" });
      assert.equal(metaResult.status, metadata, label + " metadata");
    }
  };
  const restore = async () => {
    await writeFile(manifestPath, manifestRaw);
    await writeFile(mp4Path, originalMp4);
  };
  await writeFile(mp4Path, Buffer.concat([originalMp4, Buffer.from("x")]));
  await checkVideo404("追加字节", { metadata: 200 });
  await restore();
  assert.equal((await apiRaw(env, videoRoute, { owner: "owner-a" })).status, 200);

  await rm(mp4Path);
  await checkVideo404("缺失文件", { metadata: 200 });
  await restore();

  const variants = [
    { label: "坏 urlHash", value: { ...manifest, source: { ...manifest.source, urlHash: "0".repeat(64) } } },
    { label: "kind 不匹配", value: { ...manifest, kind: "article" } },
    { label: "video 字段非法", value: { ...manifest, video: { ...manifest.video, hasAudio: "yes" } }, metadata: 404 },
    { label: "大小不符", value: { ...manifest, video: { ...manifest.video, size: manifest.video.size - 1 } }, metadata: 200 },
    { label: "错误 sha", value: { ...manifest, video: { ...manifest.video, file: "0".repeat(64) + ".mp4", sha256: "0".repeat(64) } }, metadata: 200 }
  ];
  for (const variant of variants) {
    await writeFile(manifestPath, JSON.stringify(variant.value));
    await checkVideo404(variant.label, { metadata: variant.metadata ?? 404 });
    await restore();
  }
  await writeFile(manifestPath, "{broken");
  await checkVideo404("损坏清单", { metadata: 404 });
  await restore();
  const restored = await apiRaw(env, videoRoute, { owner: "owner-a" });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body, video.body);

  // 来源版本改写：旧副本元数据与字节全部不可见，且不自动重新抓取。
  const requestsBeforeEdit = transport.requests.length;
  const recordPath = path.join(dir, "records", videoId + ".md");
  const recordRaw = await readFile(recordPath, "utf8");
  await writeFile(recordPath, recordRaw.replace(rawUrl, rawUrl + "\n外部改写"), "utf8");
  assert.equal((await apiJson(env, metaRoute, { owner: "owner-a" })).status, 404);
  await checkVideo404("来源改写");
  for (const method of ["GET", "HEAD"]) {
    const never = await apiRaw(env, videoRoute, { owner: "owner-b", method });
    assert.equal(never.status, 404);
    assertNoMediaLeak(never, method);
  }
  const afterEdit = await activity(env, videoId, "owner-a");
  assert.equal(afterEdit.body.links[0].status, "uncertain");
  assert.equal("snapshotId" in afterEdit.body.links[0], false);
  await sleep(80);
  assert.equal(transport.requests.length, requestsBeforeEdit, "来源改写不得自动重抓");
  await rm(recordPath);
  assert.equal((await apiJson(env, metaRoute, { owner: "owner-a" })).status, 404);
  await checkVideo404("来源删除");
  await archive.close();
});

function memoryVideoHooks() {
  const state = { acquired: 0, stagingOpened: 0, aborted: 0, chunks: [], finished: false };
  const hooks = {
    async acquire() { state.acquired++; },
    async openStaging({ declaredBytes } = {}) {
      state.stagingOpened++;
      state.declaredBytes = declaredBytes;
      state.chunks = [];
      return {
        async write(buffer) { state.chunks.push(Buffer.from(buffer)); },
        async finish(sha256) {
          state.finished = true;
          state.finishedSha = sha256;
          return sha256 + ".mp4";
        },
        async abort() { state.aborted++; }
      };
    }
  };
  return { state, hooks };
}

function parseVideoBoxFtyp(brand) {
  const buffer = Buffer.alloc(24);
  buffer.writeUInt32BE(24, 0);
  buffer.write("ftyp", 4, "latin1");
  buffer.write(brand, 8, "latin1");
  buffer.writeUInt32BE(512, 12);
  buffer.write("isommp42", 16, "latin1");
  return buffer;
}

test("R79/R76 按最终响应类型与文件头分流：无后缀/通用二进制/缺失类型为视频，HTML .mp4 仍走第一包，伪装格式与跳转非公网拒绝", async () => {
  const video = syntheticVideo("C");
  const routes = {
    "/stream": videoSpec(video),
    "/ct/app-mp4": videoSpec(video, { headers: { "content-type": "application/mp4" } }),
    "/ct/octet": videoSpec(video, { headers: { "content-type": "application/octet-stream" } }),
    "/ct/binary": videoSpec(video, { headers: { "content-type": "binary/octet-stream" } }),
    "/ct/app-binary": videoSpec(video, { headers: { "content-type": "application/binary" } }),
    "/ct/missing": { status: 200, headers: { "content-length": String(video.body.length) }, body: video.body },
    "/ct/video-param": videoSpec(video, { headers: { "content-type": "video/mp4; charset=binary" } }),
    "/fake.mp4": htmlSpec(TUTORIAL_HTML),
    "/home.mp4": htmlSpec(HOME_HTML),
    "/img/real.png": PNG_SPEC,
    "/lie-html.mp4": { status: 200, headers: { "content-type": "video/mp4", "content-length": "16" }, body: Buffer.from("<!doctype html>") },
    "/lie-png": { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(PNG.length) }, body: PNG },
    "/lie-qt": { status: 200, headers: { "content-type": "video/mp4", "content-length": "24" }, body: parseVideoBoxFtyp("qt  ") },
    "/lie-3gp": { status: 200, headers: { "content-type": "video/mp4", "content-length": "24" }, body: parseVideoBoxFtyp("3gp4") },
    "/lie-text": { status: 200, headers: { "content-type": "text/plain" }, body: video.body },
    "/lie-mdat": { status: 200, headers: { "content-type": "video/mp4", "content-length": "16" }, body: Buffer.from("000000106d64617400", "hex") },
    "/redir-local": { status: 302, headers: { location: "http://127.0.0.1/video.mp4" }, body: Buffer.alloc(0) },
    "/redir-dns": { status: 302, headers: { location: "https://internal.qatopic.dev/video.mp4" }, body: Buffer.alloc(0) },
    "/redir-video": { status: 302, headers: { location: "https://cdn.qatopic.dev/final.mp4?from=redir" }, body: Buffer.alloc(0) },
    "/final.mp4": videoSpec(video),
    "/redir-html.mp4": { status: 302, headers: { location: "/fake.mp4" }, body: Buffer.alloc(0) }
  };
  const transport = transportRoutes(routes, {
    hostRecords: { "internal.qatopic.dev": [{ address: "10.0.0.5", family: 4 }] }
  });
  const fetchOptions = { lookup: transport.lookup, request: transport.request };

  // 无后缀与各类二进制类型。
  for (const pathname of [
    "/stream?id=1", "/ct/app-mp4", "/ct/octet", "/ct/binary", "/ct/app-binary",
    "/ct/missing", "/ct/video-param"
  ]) {
    const memory = memoryVideoHooks();
    const result = await fetchArticlePage("https://media.qatopic.dev" + pathname, {
      ...fetchOptions, video: memory.hooks
    });
    assert.equal(result.kind, "video", pathname);
    assert.equal(result.sha256, video.sha256, pathname);
    assert.equal(result.size, video.body.length, pathname);
    assert.equal(result.file, video.sha256 + ".mp4", pathname);
    assert.equal(memory.state.acquired, 1, pathname);
    assert.equal(memory.state.stagingOpened, 1, pathname);
    assert.equal(memory.state.finished, true, pathname);
    assert.equal(memory.state.aborted, 0, pathname);
    assert.deepEqual(Buffer.concat(memory.state.chunks), video.body, pathname);
    assert.equal(result.sourceUrl, "https://media.qatopic.dev" + new URL(pathname, "https://x").pathname);
  }
  assert.equal((await fetchArticlePage("https://media.qatopic.dev/stream?id=1", {
    ...fetchOptions, video: memoryVideoHooks().hooks
  })).title, "stream");

  // HTML 即使路径以 .mp4 结尾，仍走第一包分类，不调用视频暂存。
  for (const [pathname, kind] of [["/fake.mp4", "article"], ["/home.mp4", "bookmark"], ["/redir-html.mp4", "article"]]) {
    const memory = memoryVideoHooks();
    const result = await fetchArticlePage("https://media.qatopic.dev" + pathname, {
      ...fetchOptions, video: memory.hooks
    });
    assert.equal(result.kind, kind, pathname);
    assert.equal(memory.state.acquired, 0, pathname + " 不应进入视频分支");
    assert.equal(memory.state.stagingOpened, 0, pathname);
  }

  // 伪装格式或非视频类型拒绝，不创建暂存或写入。
  for (const [pathname, code] of [
    ["/lie-html.mp4", "unsupported_format"], ["/lie-png", "unsupported_format"],
    ["/lie-qt", "unsupported_format"], ["/lie-3gp", "unsupported_format"],
    ["/lie-text", "unsupported_format"], ["/lie-mdat", "unsupported_format"]
  ]) {
    const memory = memoryVideoHooks();
    await assert.rejects(fetchArticlePage("https://media.qatopic.dev" + pathname, {
      ...fetchOptions, video: memory.hooks
    }), error => error?.code === code, pathname);
    assert.equal(memory.state.acquired, 0, pathname);
    assert.equal(memory.state.stagingOpened, 0, pathname);
  }

  // 跳转到非公网地址被拒绝，且不连接目标地址。
  for (const pathname of ["/redir-local", "/redir-dns"]) {
    const before = transport.requests.length;
    const memory = memoryVideoHooks();
    await assert.rejects(fetchArticlePage("https://media.qatopic.dev" + pathname, {
      ...fetchOptions, video: memory.hooks
    }), error => error?.code === "blocked_address", pathname);
    assert.equal(transport.requests.length, before + 1, pathname + " 只应请求初始 URL");
    assert.equal(memory.state.stagingOpened, 0);
  }

  const redirected = await fetchArticlePage("https://media.qatopic.dev/redir-video", {
    ...fetchOptions, video: memoryVideoHooks().hooks
  });
  assert.equal(redirected.kind, "video");
  assert.equal(redirected.sha256, video.sha256);
  assert.equal(redirected.sourceUrl, "https://cdn.qatopic.dev/final.mp4");
  assert.equal(redirected.title, "final.mp4");
});

test("R79/R72 视频直链归档：附言变化与首包分类不变，通用类型/缺失类型保存，伪装/跳转非公网失败且不发布，跳转公网保留原链接哈希", async t => {
  const video = syntheticVideo("D", { size: 4096 });
  const video2 = syntheticVideo("E", { size: 3072 });
  const rawUrl = "https://media.qatopic.dev/direct?x=1#frag";
  const routes = {
    "/direct": videoSpec(video),
    "/noct": { status: 200, headers: { "content-length": String(video.body.length) }, body: video.body },
    "/binary": videoSpec(video, { headers: { "content-type": "binary/octet-stream" } }),
    "/app-binary": videoSpec(video, { headers: { "content-type": "application/binary" } }),
    "/app-mp4": videoSpec(video, { headers: { "content-type": "application/mp4" } }),
    "/fake.mp4": htmlSpec(TUTORIAL_HTML),
    "/home.mp4": htmlSpec(HOME_HTML),
    "/img/real.png": PNG_SPEC,
    "/lie.mp4": { status: 200, headers: { "content-type": "video/mp4", "content-length": "16" }, body: Buffer.from("<!doctype html>") },
    "/lie-png": { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(PNG.length) }, body: PNG },
    "/redir-public": { status: 302, headers: { location: "https://cdn.qatopic.dev/final.mp4?t=2" }, body: Buffer.alloc(0) },
    "/final.mp4": videoSpec(video2),
    "/redir-private": { status: 302, headers: { location: "http://10.0.0.8/v.mp4" }, body: Buffer.alloc(0) }
  };
  const transport = transportRoutes(routes);
  const dir = await tempDir(t, "shiji-qa-video-classify-");
  const { archive, env } = await openVideoArchive(t, {
    dir, transport, validateVideo: makeFixtureValidator({ d: video, e: video2 })
  });

  const variants = [
    rawUrl,
    `别打开 ${rawUrl}`,
    `只留网址 ${rawUrl}`,
    `只保存，不分析 ${rawUrl}`,
    `问一下这个视频讲了什么：${rawUrl}`,
    `（${rawUrl}）`
  ];
  const variantSnapshots = [];
  for (let index = 0; index < variants.length; index++) {
    const id = randomUUID();
    const posted = await sendMessage(env, { id, text: variants[index] });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const saved = await waitFor(env, id, links => links[0].status === "saved");
    assert.equal(saved.links[0].kind, "video", variants[index]);
    assert.equal(saved.links[0].video.hasAudio, true);
    assert.equal(saved.links[0].video.width, 320);
    variantSnapshots.push(saved.links[0].snapshotId);
  }
  assert.equal(transport.requests.filter(options => options.path.split("?")[0] === "/direct").length, variants.length,
    "每条消息各取一次视频流，附言不改变分类");
  assert.equal(new Set(variantSnapshots).size, variants.length, "每条消息生成独立快照");

  const contentTypes = ["/noct", "/binary", "/app-binary", "/app-mp4"];
  for (const pathname of contentTypes) {
    const id = randomUUID();
    const posted = await sendMessage(env, { id, text: "类型 " + "https://media.qatopic.dev" + pathname });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const saved = await waitFor(env, id, links => links[0].status === "saved");
    assert.equal(saved.links[0].kind, "video", pathname);
    assert.equal(saved.links[0].video.size, video.body.length, pathname);
  }

  const articleId = randomUUID();
  await sendMessage(env, { id: articleId, text: "伪装后缀文章 https://blog.qatopic.dev/fake.mp4" });
  const article = await waitFor(env, articleId, links => links[0].status === "saved");
  assert.notEqual(article.links[0].kind, "video");
  const articleSnapshot = await apiJson(env, "/api/archives/" + article.links[0].snapshotId);
  assert.equal(articleSnapshot.status, 200);
  assert.ok(articleSnapshot.body.blocks.some(block => block.type === "heading"));
  const articleFiles = await readdir(path.join(dir, "archives", "snapshots", article.links[0].snapshotId));
  assert.equal(articleFiles.some(name => name.endsWith(".mp4")), false);
  const bookmarkId = randomUUID();
  await sendMessage(env, { id: bookmarkId, text: "伪装后缀首页 https://site.qatopic.dev/home.mp4" });
  const bookmark = await waitFor(env, bookmarkId, links => links[0].status === "bookmark");
  assert.equal(bookmark.links[0].status, "bookmark");

  for (const pathname of ["/lie.mp4", "/lie-png"]) {
    const id = randomUUID();
    const beforeSnapshots = (await snapshotEntries(dir)).length;
    await sendMessage(env, { id, text: "伪装视频 https://media.qatopic.dev" + pathname });
    const failed = await waitFor(env, id, links => links[0].status === "failed");
    assert.equal(failed.links[0].errorCode, "unsupported_format", pathname);
    assert.equal(failed.links[0].reason, "不支持这种内容格式。");
    assert.equal(failed.links[0].canRetry, true);
    assert.equal("snapshotId" in failed.links[0], false);
    assert.equal((await snapshotEntries(dir)).length, beforeSnapshots, pathname);
    assert.equal((await apiJson(env, "/api/messages")).body.messages.some(message => message.id === id), true);
  }

  const redirectRaw = "https://media.qatopic.dev/redir-public?token=secret#frag";
  const redirectId = randomUUID();
  await sendMessage(env, { id: redirectId, text: "跳转公网 " + redirectRaw });
  const redirected = await waitFor(env, redirectId, links => links[0].status === "saved");
  assert.equal(redirected.links[0].kind, "video");
  assert.equal(redirected.links[0].url, redirectRaw);
  assert.equal(redirected.links[0].title, "final.mp4");
  const redirectMeta = await apiJson(env, "/api/archives/" + redirected.links[0].snapshotId);
  assert.equal(redirectMeta.status, 200);
  assert.equal(redirectMeta.body.sourceUrl, "https://cdn.qatopic.dev/final.mp4");
  assert.equal(redirectMeta.body.video.size, video2.body.length);
  const redirectManifestRaw = await readFile(
    path.join(dir, "archives", "snapshots", redirected.links[0].snapshotId, "manifest.json"), "utf8");
  const redirectManifest = JSON.parse(redirectManifestRaw);
  assert.equal(redirectManifest.sourceUrl, "https://cdn.qatopic.dev/final.mp4");
  assert.equal(redirectManifest.source.urlHash, sha256Hex(redirectRaw), "去重哈希仍按原链接计算");
  assert.equal(/token=|secret|#frag|t=2/u.test(redirectManifestRaw), false);
  const redirectRecord = await readFile(path.join(dir, "records", redirectId + ".md"), "utf8");
  assert.ok(redirectRecord.includes(redirectRaw), "原消息保留用户原始链接");

  const beforePrivate = transport.requests.length;
  const privateId = randomUUID();
  await sendMessage(env, { id: privateId, text: "跳转内网 https://media.qatopic.dev/redir-private" });
  const privateFailed = await waitFor(env, privateId, links => links[0].status === "failed");
  assert.equal(privateFailed.links[0].errorCode, "blocked_address");
  assert.equal(privateFailed.links[0].reason, "不是可访问的公网地址。");
  assert.equal(transport.requests.length, beforePrivate + 1, "被拒绝的跳转不得连接目标地址");
  assert.equal((await stageEntries(dir)).length, 0, "失败/完成后暂存必须清空");
  await archive.close();
});

// ---------------------------------------------------------------------------
// R72/R75/R83 慢视频混发、回执不阻塞、并发上限、重复提交与发布后重启不重复下载
// ---------------------------------------------------------------------------
test("R72/R75/R83 慢视频未完成时继续发送新消息与后续文章不应被阻塞（缺陷复现）", async t => {
  const video = syntheticVideo("F", { size: 4096 });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const transport = transportRoutes({
    "/slow.mp4": videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate }),
    "/article": htmlSpec(TUTORIAL_HTML),
    "/home": htmlSpec(HOME_HTML),
    "/plain": htmlSpec(SAVED_HTML),
    "/img/real.png": PNG_SPEC
  });
  const dir = await tempDir(t, "shiji-qa-video-block-");
  const opened = await openVideoArchive(t, {
    dir, transport, validateVideo: makeFixtureValidator({ f: video }),
    limits: { ...ARCHIVE_LIMITS, maxConcurrentJobs: 3, maxConcurrentVideos: 1 }
  });
  const { archive, env } = opened;
  try {
    const msg1Id = randomUUID();
    const msg1Text = "混发 慢视频 https://media.qatopic.dev/slow.mp4 文章 https://tutorial.qatopic.dev/article 首页 https://site.qatopic.dev/home";
    const started = Date.now();
    const posted = await sendMessage(env, { id: msg1Id, text: msg1Text });
    const postMs = Date.now() - started;
    assert.ok(postMs < 1500, "慢视频时发送回执不应等待下载: " + postMs + "ms");
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 3);
    const mixed = await waitFor(env, msg1Id, links =>
      links[0].status === "running" && links[1].status === "saved" && links[2].status === "bookmark");
    assert.equal(mixed.links[0].status, "running", "慢视频仍在下载时文章与书签应先完成");
    assert.equal(mixed.links[1].title, "合成教程：从零开始");
    assert.equal(mixed.links[2].title, "QA 合成站");
    const stagingWhileHeld = await stageEntries(dir);
    assert.equal(stagingWhileHeld.length, 1, "慢视频应有且仅有一个暂存目录");
    const part = await lstat(path.join(dir, "archives", "staging", stagingWhileHeld[0], "video.part"));
    assert.ok(part.size >= 512);

    // 重复提交同 ID 同内容不新增任务、不重复下载。
    const replay = await sendMessage(env, { id: msg1Id, text: msg1Text });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.archive?.queued ?? 0, 0);
    const db = readDb(dir);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM archive_jobs WHERE message_id=?").get(msg1Id).count, 3);
    } finally {
      db.close();
    }
    assert.equal(transport.requests.filter(options => options.path === "/slow.mp4").length, 1);

    // 慢视频未完成时继续发送新消息（纯文字）应立即落盘。
    const newMessageId = randomUUID();
    const newStarted = Date.now();
    const newMessage = await sendMessage(env, { id: newMessageId, text: "慢视频旁边继续记一条新消息" });
    assert.ok(Date.now() - newStarted < 1000, "新消息落盘不得被慢视频阻塞");
    assert.equal(newMessage.status, 201);
    const listed = await apiJson(env, "/api/messages");
    assert.ok(listed.body.messages.some(message => message.id === newMessageId));

    // 后续文章也应在慢视频完成前自动处理；若停留在 pending 说明调度被慢视频阻塞。
    const plainId = randomUUID();
    await sendMessage(env, { id: plainId, text: "慢视频旁边继续发一篇文章 https://blog.qatopic.dev/plain" });
    let plainSaved;
    try {
      plainSaved = await waitFor(env, plainId, links => links[0].status === "saved", { timeout: 2000 });
    } catch (error) {
      const activityNow = await activity(env, plainId);
      const stagingNow = await stageEntries(dir);
      const videoNow = await activity(env, msg1Id);
      throw new Error(
        "慢视频仍为 " + videoNow.body?.links?.[0]?.status + " 时，后续文章停留在 " +
        JSON.stringify(activityNow.body?.links?.map(link => link.status)) +
        "；暂存目录=" + JSON.stringify(stagingNow) +
        "。预期慢视频未完成时后续文章应自动处理完成。原始错误: " + error.message
      );
    }
    assert.equal(plainSaved.links[0].title, "本地保存文章");
    const stillRunning = await activity(env, msg1Id);
    assert.equal(stillRunning.body.links[0].status, "running");
  } finally {
    release();
    await archive.close();
  }
});

test("R72/R75/R83 同条两路慢视频暂存校验串行、重复提交与发布后重启不重复下载", async t => {
  const v1 = syntheticVideo("G", { size: 4096 });
  const v2 = syntheticVideo("H", { size: 3072, width: 160, height: 120, durationMs: 1000 });
  let release1;
  const gate1 = new Promise(resolve => { release1 = resolve; });
  const routes = {
    "/slow-a.mp4": videoSpec(v1, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate1 }),
    "/slow-b.mp4": videoSpec(v2, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate1 })
  };
  const transport = transportRoutes(routes);
  const dir = await tempDir(t, "shiji-qa-video-serial-");
  const baseValidate = makeFixtureValidator({ g: v1, h: v2 });
  let activeValidations = 0;
  let maxActiveValidations = 0;
  const validateVideo = async (filePath, options) => {
    activeValidations++;
    maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
    try {
      return await baseValidate(filePath, options);
    } finally {
      activeValidations--;
    }
  };
  const first = await openVideoArchive(t, {
    dir, transport, validateVideo,
    limits: { ...ARCHIVE_LIMITS, maxConcurrentJobs: 3, maxConcurrentVideos: 1 }
  });
  const id = randomUUID();
  const text = "两路视频 https://media.qatopic.dev/slow-a.mp4 https://media.qatopic.dev/slow-b.mp4";
  const posted = await sendMessage(first.env, { id, text });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.queued, 2);
  await waitFor(first.env, id, links =>
    links[0].status === "running" && links[1].status === "running");
  await waitCondition(async () => (await stageEntries(dir)).length === 1, { message: "one video staging dir" });
  await waitCondition(async () =>
    transport.requests.filter(options => options.path === "/slow-a.mp4").length === 1 &&
    transport.requests.filter(options => options.path === "/slow-b.mp4").length === 1 &&
    transport.responses.length === 2,
  { message: "both videos recognized once" });
  await sleep(120);
  assert.equal(baseValidate.calls.length, 0, "两路视频均未取完数据前不得开始校验");
  assert.equal((await stageEntries(dir)).length, 1, "同时只能存在一个视频暂存目录");
  assert.equal(transport.requests.filter(options => options.path === "/slow-a.mp4").length, 1);
  assert.equal(transport.requests.filter(options => options.path === "/slow-b.mp4").length, 1);
  assert.equal(transport.responses.filter(response => response.qaState.aborted).length, 1,
    "排队的第二路视频在有限识别后应关闭响应，不占用连接");

  release1();
  const saved = await waitFor(first.env, id, links =>
    links[0].status === "saved" && links[1].status === "saved");
  assert.equal(maxActiveValidations, 1, "视频校验并发不得超过 1");
  assert.equal(baseValidate.calls.length, 2, "两个视频各完整下载并校验一次");
  assert.equal(saved.links[0].kind, "video");
  assert.equal(saved.links[1].kind, "video");
  assert.equal(saved.links[0].video.width, 320);
  assert.equal(saved.links[1].video.width, 160);
  assert.deepEqual(await stageEntries(dir), []);
  // 双队列语义：一条视频空闲复用响应 1 次，另一条排队后为有限识别 1 次 + 正式取回 1 次（HTTP 合计 3 次，完整下载各 1 次）。
  const finalSlowCounts = ["/slow-a.mp4", "/slow-b.mp4"].map(pathname =>
    transport.requests.filter(options => options.path === pathname).length).sort((left, right) => left - right);
  assert.deepEqual(finalSlowCounts, [1, 2]);
  const requestsAfterVideos = transport.requests.length;
  const snapA = saved.links[0].snapshotId;
  const snapB = saved.links[1].snapshotId;
  assert.notEqual(snapA, snapB);
  assert.deepEqual(await readFile(path.join(dir, "archives", "snapshots", snapA, v1.sha256 + ".mp4")), v1.body);
  assert.deepEqual(await readFile(path.join(dir, "archives", "snapshots", snapB, v2.sha256 + ".mp4")), v2.body);

  const replay = await sendMessage(first.env, { id, text });
  assert.equal(replay.status, 200);
  await sleep(80);
  assert.equal(transport.requests.length, requestsAfterVideos, "发布后重复提交不重新识别或下载");

  await first.archive.close();
  const requestsBeforeRestart = transport.requests.length;
  const restarted = await openVideoArchive(t, { dir, transport, validateVideo });
  await sleep(100);
  assert.equal(transport.requests.length, requestsBeforeRestart, "发布后重启不得重新下载");
  const afterRestart = await activity(restarted.env, id);
  assert.equal(afterRestart.body.links[0].snapshotId, snapA);
  assert.equal(afterRestart.body.links[1].snapshotId, snapB);
  const full = await apiRaw(restarted.env, "/api/archives/" + snapA + "/video");
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, v1.body);
  const ranged = await apiRaw(restarted.env, "/api/archives/" + snapB + "/video", { headers: { range: "bytes=-32" } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(ranged.body, v2.body.subarray(-32));
  assert.equal((await stageEntries(dir)).length, 0);
  await restarted.archive.close();
});

test("R72/R75/R83 下载中、校验中与发布前残留中断后重启恢复，清理半成品，历史消息不自动下载", async t => {
  // 1) 下载中关闭：取消在途请求，清理半成品，回到 pending；重启重新下载并发布一次。
  {
    const video = syntheticVideo("H", { size: 4096 });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let gated = false;
    const transport = transportRoutes({
      "/slow.mp4": () => {
        if (!gated) {
          gated = true;
          return videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
        }
        return videoSpec(video);
      }
    });
    const dir = await tempDir(t, "shiji-qa-video-abort-download-");
    const first = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ h: video })
    });
    const id = randomUUID();
    await sendMessage(first.env, { id, text: "下载中关闭 https://media.qatopic.dev/slow.mp4" });
    await waitFor(first.env, id, links => links[0].status === "running");
    const staging = await waitCondition(async () => {
      const entries = await stageEntries(dir);
      if (entries.length !== 1) return null;
      try {
        const info = await lstat(path.join(dir, "archives", "staging", entries[0], "video.part"));
        return info.size >= 512 ? entries : null;
      } catch {
        return null;
      }
    }, { message: "staging video.part >= 512 bytes" });
    const part = await lstat(path.join(dir, "archives", "staging", staging[0], "video.part"));
    assert.ok(part.size >= 512);
    await first.archive.close();
    release();
    assert.deepEqual(await stageEntries(dir), [], "关闭后必须清理下载半成品");
    const db = readDb(dir);
    try {
      const job = db.prepare("SELECT state, attempt, snapshot_id FROM archive_jobs WHERE message_id=?").get(id);
      assert.equal(job.state, "pending", "关闭后中断任务应回到 pending");
      assert.equal(job.attempt, 1);
      assert.equal(job.snapshot_id, null);
    } finally {
      db.close();
    }
    assert.equal((await snapshotEntries(dir)).length, 0);
    const responsesBefore = transport.responses.length;
    const restarted = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ h: video })
    });
    const saved = await waitFor(restarted.env, id, links => links[0].status === "saved");
    assert.equal(saved.links[0].kind, "video");
    assert.equal(saved.links[0].video.size, video.body.length);
    assert.equal(transport.requests.filter(options => options.path === "/slow.mp4").length, 2, "重启后重新下载一次");
    assert.equal(transport.responses.slice(responsesBefore).filter(response => response.qaState.completed).length, 1);
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", saved.links[0].snapshotId, video.sha256 + ".mp4"
    )), video.body);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 1, "只发布一个快照");
    await restarted.archive.close();
  }

  // 2) 校验中关闭：取消校验、清理完整暂存文件，重启后重新下载校验并发布一次。
  {
    const video = syntheticVideo("I", { size: 3072 });
    const transport = transportRoutes({ "/validated.mp4": videoSpec(video) });
    const dir = await tempDir(t, "shiji-qa-video-abort-validate-");
    let notifyEntered;
    const entered = new Promise(resolve => { notifyEntered = resolve; });
    let releaseValidation;
    const validationGate = new Promise(resolve => { releaseValidation = resolve; });
    let calls = 0;
    const validateVideo = async (filePath, { signal } = {}) => {
      calls++;
      if (calls === 1) {
        const staged = await readFile(filePath);
        assert.deepEqual(staged, video.body, "校验时应已写入完整文件");
        notifyEntered();
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "aborted" }));
          signal.addEventListener("abort", onAbort, { once: true });
          validationGate.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      }
      return video.meta;
    };
    const first = await openVideoArchive(t, { dir, transport, validateVideo });
    const id = randomUUID();
    await sendMessage(first.env, { id, text: "校验中关闭 https://media.qatopic.dev/validated.mp4" });
    await entered;
    const staging = await stageEntries(dir);
    assert.equal(staging.length, 1);
    assert.deepEqual(await readdir(path.join(dir, "archives", "staging", staging[0])), [video.sha256 + ".mp4"]);
    await first.archive.close();
    releaseValidation();
    assert.equal(calls, 1);
    assert.deepEqual(await stageEntries(dir), [], "关闭后必须清理已暂存的完整视频文件");
    const db = readDb(dir);
    try {
      const job = db.prepare("SELECT state, attempt FROM archive_jobs WHERE message_id=?").get(id);
      assert.equal(job.state, "pending");
      assert.equal(job.attempt, 1);
    } finally {
      db.close();
    }
    const restarted = await openVideoArchive(t, { dir, transport, validateVideo });
    const saved = await waitFor(restarted.env, id, links => links[0].status === "saved");
    assert.equal(calls, 2, "重启后重新下载并再次校验");
    assert.equal(transport.requests.filter(options => options.path === "/validated.mp4").length, 2);
    assert.equal(saved.links[0].video.size, video.body.length);
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", saved.links[0].snapshotId, video.sha256 + ".mp4"
    )), video.body);
    assert.equal((await snapshotEntries(dir)).length, 1);
    assert.deepEqual(await stageEntries(dir), []);
    await restarted.archive.close();
  }

  // 3) 发布前崩溃残留（任务 running、暂存含 video.part 与旧清单）：启动清理并重新下载发布。
  {
    const video = syntheticVideo("J", { size: 4096 });
    const transport = transportRoutes({ "/crash.mp4": videoSpec(video) });
    const dir = await tempDir(t, "shiji-qa-video-crash-");
    const vault = await openVault(dir);
    const id = randomUUID();
    const rawUrl = "https://media.qatopic.dev/crash.mp4";
    const text = "发布前崩溃残留 " + rawUrl;
    await vault.saveMessage({
      id, text, category: "随手聊", parentId: null, chapterId: null, attachments: [], images: []
    });
    await vault.consumeArchiveOutbox(id);
    const record = await vault.readRecord(id);
    const now = new Date().toISOString();
    const store = await openArchiveStore(vault.rootPath());
    let leftoverStaging;
    try {
      const recorded = store.recordIntents({
        scope: "local-owner", messageId: id, revision: record.revision, createdAt: record.row.created_at,
        now, intents: [{ linkIndex: 0, jobKind: "article", url: rawUrl, displayUrl: rawUrl }]
      });
      assert.equal(recorded.ok, true);
      const job = store.claimNextJob(now);
      assert.equal(job.message_id, id);
      leftoverStaging = await store.createStagingDir(job.id, job.attempt);
      const writer = await store.openStagingVideoFile(leftoverStaging);
      await writer.write(video.body.subarray(0, 700));
      await writer.finish();
      await store.writeStagingFile(leftoverStaging, "manifest.json", Buffer.from("{\"version\":1}"));
    } finally {
      store.close();
    }
    const crashed = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ j: video })
    });
    const saved = await waitFor(crashed.env, id, links => links[0].status === "saved");
    assert.equal(saved.links[0].kind, "video");
    assert.equal(transport.requests.filter(options => options.path === "/crash.mp4").length, 1);
    await assert.rejects(lstat(path.join(dir, "archives", "staging", leftoverStaging)), "启动必须清理遗留暂存目录");
    assert.deepEqual(await stageEntries(dir), []);
    assert.deepEqual(await snapshotEntries(dir), [saved.links[0].snapshotId]);
    const db = readDb(dir);
    try {
      const job = db.prepare("SELECT state, attempt, snapshot_id FROM archive_jobs WHERE message_id=?").get(id);
      assert.equal(job.state, "done");
      assert.equal(job.attempt, 1);
      assert.equal(job.snapshot_id, saved.links[0].snapshotId);
    } finally {
      db.close();
    }
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", saved.links[0].snapshotId, video.sha256 + ".mp4"
    )), video.body);
    await crashed.archive.close();
  }

  // 4) 历史笔记（无提交意图）：不得自动联网下载视频；手动重新判断后才抓取。
  {
    const video = syntheticVideo("K", { size: 2048 });
    const transport = transportRoutes({ "/history.mp4": videoSpec(video) });
    const dir = await tempDir(t, "shiji-qa-video-history-");
    const vault = await openVault(dir);
    const id = randomUUID();
    const rawUrl = "https://media.qatopic.dev/history.mp4";
    await vault.saveMessage({
      id, text: "历史笔记里的视频 " + rawUrl, category: "旧思",
      parentId: null, chapterId: null, attachments: [], images: []
    });
    await vault.consumeArchiveOutbox(id);
    const opened = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ k: video })
    });
    await sleep(150);
    assert.equal(transport.requests.length, 0, "历史消息不得触发新下载");
    assert.equal((await snapshotEntries(dir)).length, 0);
    const history = await activity(opened.env, id);
    assert.equal(history.status, 200);
    assert.equal(history.body.links[0].status, "uncertain");
    assert.equal(history.body.links[0].errorCode, "not_classified");
    assert.equal(history.body.links[0].canRetry, false);
    assert.equal(history.body.links[0].canArchive, true);
    assert.equal(history.body.links[0].canRejudge, true);
    const rejudge = await apiJson(opened.env, `/api/messages/${id}/archive/rejudge`, {
      method: "POST", json: { revision: history.body.revision, linkIndex: 0 }
    });
    assert.equal(rejudge.status, 200, JSON.stringify(rejudge.body));
    const saved = await waitFor(opened.env, id, links => links[0].status === "saved");
    assert.equal(saved.links[0].kind, "video");
    assert.equal(transport.requests.filter(options => options.path === "/history.mp4").length, 1);
    await opened.archive.close();
  }
});

async function waitCondition(predicate, { timeout = 4000, interval = 15, message = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error("timed out waiting for " + message);
}

// ---------------------------------------------------------------------------
// R72/R75/R83 迟到结果、来源改写不发布、旧 attempt 不覆盖新版本
// ---------------------------------------------------------------------------
test("R72/R75/R83 来源在下载/校验中改写或删除后迟到结果不发布；旧 attempt 视频不得覆盖新版本", async t => {
  // 下载中改写原消息：迟到视频不得发布，原版本不可见。
  {
    const video = syntheticVideo("L", { size: 4096 });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const transport = transportRoutes({
      "/late-download.mp4": videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate })
    });
    const dir = await tempDir(t, "shiji-qa-video-late-download-");
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: makeFixtureValidator({ l: video }) });
    const id = randomUUID();
    const rawUrl = "https://media.qatopic.dev/late-download.mp4";
    await sendMessage(opened.env, { id, text: "下载中改写 " + rawUrl });
    await waitFor(opened.env, id, links => links[0].status === "running");
    await waitCondition(async () => (await stageEntries(dir)).length === 1, { message: "staging created" });
    const recordPath = path.join(dir, "records", id + ".md");
    const recordRaw = await readFile(recordPath, "utf8");
    await writeFile(recordPath, recordRaw.replace(rawUrl, rawUrl + "\n外部改写，旧结果应作废"), "utf8");
    release();
    await waitCondition(() => {
      const db = readDb(dir);
      try {
        const job = db.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=?").get(id);
        return job?.state === "stale" && job.error_code === "source_changed";
      } finally { db.close(); }
    }, { message: "stale job after download change" });
    assert.equal((await snapshotEntries(dir)).length, 0, "改写的旧结果不得发布快照");
    assert.deepEqual(await stageEntries(dir), [], "放弃结果必须清理暂存");
    assert.equal(transport.requests.filter(options => options.path === "/late-download.mp4").length, 1, "不得自动重抓");
    const after = await activity(opened.env, id);
    assert.equal(after.body.links[0].status, "uncertain");
    assert.equal(after.body.links[0].errorCode, "not_classified");
    assert.equal("previousSnapshotId" in after.body.links[0], false);
    await opened.archive.close();
  }

  // 校验中删除原消息：校验完成的迟到结果不得发布，旧版本不可见。
  {
    const video = syntheticVideo("M", { size: 3072 });
    const transport = transportRoutes({ "/late-validate.mp4": videoSpec(video) });
    const dir = await tempDir(t, "shiji-qa-video-late-validate-");
    let notifyEntered;
    const entered = new Promise(resolve => { notifyEntered = resolve; });
    let releaseValidation;
    const gate = new Promise(resolve => { releaseValidation = resolve; });
    let calls = 0;
    const validateVideo = async filePath => {
      calls++;
      if (calls === 1) {
        assert.deepEqual(await readFile(filePath), video.body);
        notifyEntered();
        await gate;
      }
      return video.meta;
    };
    const opened = await openVideoArchive(t, { dir, transport, validateVideo });
    const id = randomUUID();
    await sendMessage(opened.env, { id, text: "校验中删除 https://media.qatopic.dev/late-validate.mp4" });
    await entered;
    const recordPath = path.join(dir, "records", id + ".md");
    await rm(recordPath);
    releaseValidation();
    await waitCondition(() => {
      const db = readDb(dir);
      try {
        const job = db.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=?").get(id);
        return job?.state === "stale" && job.error_code === "source_changed";
      } finally { db.close(); }
    }, { message: "stale job after validation-source delete" });
    assert.equal((await snapshotEntries(dir)).length, 0, "删除来源后迟到结果不得发布");
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await activity(opened.env, id)).status, 404);
    assert.equal(transport.requests.filter(options => options.path === "/late-validate.mp4").length, 1);
    await opened.archive.close();
  }

  // 旧 attempt 1 迟到：新 attempt 2 的视频快照已发布，旧结果必须被拒绝且不残留旧目录。
  {
    const dir = await tempDir(t, "shiji-qa-video-attempt-");
    const vault = await openVault(dir);
    const store = await openArchiveStore(vault.rootPath());
    try {
      const messageId = randomUUID();
      const rawUrl = "https://media.qatopic.dev/order.mp4";
      await vault.saveMessage({
        id: messageId, text: "顺序视频 " + rawUrl, category: "随手聊",
        parentId: null, chapterId: null, attachments: [], images: []
      });
      const record = await vault.readRecord(messageId);
      const now = new Date().toISOString();
      store.recordIntents({
        scope: "local-owner", messageId, revision: record.revision, createdAt: record.row.created_at,
        now, intents: [{ linkIndex: 0, jobKind: "article", url: rawUrl, displayUrl: rawUrl }]
      });
      const job = store.claimNextJob(now);
      const videoNew = syntheticVideo("N", { size: 2048 });
      const videoOld = syntheticVideo("O", { size: 1024 });
      const db = readDb(dir);
      db.prepare("UPDATE archive_jobs SET attempt=2 WHERE id=?").run(job.id);
      db.close();
      const newerSnapshot = randomUUID();
      const stagingNew = await store.createStagingDir(job.id, 2);
      await store.writeStagingFile(stagingNew, videoNew.sha256 + ".mp4", videoNew.body);
      await store.writeStagingFile(stagingNew, "manifest.json", Buffer.from(JSON.stringify({
        version: 1, kind: "video", id: newerSnapshot, savedAt: now, title: "新视频",
        sourceUrl: rawUrl,
        source: {
          scope: "local-owner", messageId, revision: record.revision,
          linkIndex: 0, jobKind: "article", urlHash: sha256Hex(rawUrl)
        },
        video: {
          file: videoNew.sha256 + ".mp4", sha256: videoNew.sha256, size: videoNew.body.length,
          durationMs: 3000, width: 320, height: 240, hasAudio: true, videoCodec: "h264", audioCodec: "aac"
        }
      })));
      const metaNew = {
        size: videoNew.body.length, durationMs: 3000, width: 320, height: 240,
        hasAudio: true, videoCodec: "h264", audioCodec: "aac"
      };
      const publishedNew = await store.publishStagedSnapshot({
        stagingPath: stagingNew, snapshotId: newerSnapshot, jobId: job.id, attempt: 2,
        state: "saved", title: "新视频", missingImages: 0, imageCount: 0, publishedAt: now, now,
        kind: "video", videoMeta: metaNew
      });
      assert.equal(publishedNew.ok, true);
      const db2 = readDb(dir);
      db2.prepare("UPDATE archive_jobs SET state='running', attempt=1 WHERE id=?").run(job.id);
      db2.close();
      const oldSnapshot = randomUUID();
      const stagingOld = await store.createStagingDir(job.id, 1);
      await store.writeStagingFile(stagingOld, videoOld.sha256 + ".mp4", videoOld.body);
      await store.writeStagingFile(stagingOld, "manifest.json", Buffer.from(JSON.stringify({
        version: 1, kind: "video", id: oldSnapshot, savedAt: now, title: "旧视频",
        sourceUrl: rawUrl,
        source: {
          scope: "local-owner", messageId, revision: record.revision,
          linkIndex: 0, jobKind: "article", urlHash: sha256Hex(rawUrl)
        },
        video: {
          file: videoOld.sha256 + ".mp4", sha256: videoOld.sha256, size: videoOld.body.length,
          durationMs: 3000, width: 320, height: 240, hasAudio: true, videoCodec: "h264", audioCodec: "aac"
        }
      })));
      const older = await store.publishStagedSnapshot({
        stagingPath: stagingOld, snapshotId: oldSnapshot, jobId: job.id, attempt: 1,
        state: "saved", title: "旧视频", missingImages: 0, imageCount: 0, publishedAt: now, now,
        kind: "video", videoMeta: metaNew
      });
      assert.equal(older.ok, false);
      assert.equal(older.reason, "superseded");
      const publication = store.getPublicationByKey({
        scope: "local-owner", messageId, revision: record.revision, linkIndex: 0, jobKind: "article"
      });
      assert.equal(publication.snapshot_id, newerSnapshot);
      assert.equal(publication.kind, "video");
      assert.equal(publication.title, "新视频");
      const newerManifest = await store.readSnapshotManifest(newerSnapshot);
      assert.equal(newerManifest.kind, "video");
      assert.equal(newerManifest.video.sha256, videoNew.sha256);
      await assert.rejects(lstat(path.join(dir, "archives", "snapshots", oldSnapshot)));
      const oldStagingPath = path.join(dir, "archives", "staging", stagingOld.split(/[\\/]/u).pop());
      await assert.rejects(lstat(oldStagingPath), "被拒旧暂存目录不得残留");
    } finally {
      store.close();
    }
  }
});

// ---------------------------------------------------------------------------
// R78 失败路径（确定性注入）：长度、超限、超时、空间、工具缺失不误报成功
// ---------------------------------------------------------------------------
test("R78 声明/缺失长度超限、长度不符、下载停顿与整体超时、空间不足、校验超时与工具缺失均失败且不发布，旧副本仍可读", async t => {
  const video = syntheticVideo("P", { size: 4096 });
  const validate = makeFixtureValidator({ p: video });

  const expectFailure = async ({
    prefix, routes, text, limits, validateVideo, ffmpeg, expectedCode, expectedReason, assertions
  }) => {
    const dir = await tempDir(t, "shiji-qa-video-fail-" + prefix + "-");
    const transport = transportRoutes(routes);
    const opened = await openVideoArchive(t, {
      dir, transport,
      ...(limits ? { limits } : {}),
      ...(validateVideo ? { validateVideo } : {}),
      ...(ffmpeg ? { ffmpeg } : {})
    });
    const id = randomUUID();
    const posted = await sendMessage(opened.env, { id, text });
    assert.equal(posted.status, 201, prefix + " 原消息仍应保存: " + JSON.stringify(posted.body));
    const failed = await waitFor(opened.env, id, links => links[0].status === "failed", { timeout: 6000 });
    const link = failed.links[0];
    assert.equal(link.status, "failed", prefix);
    assert.equal(link.errorCode, expectedCode, prefix + " 实际=" + link.errorCode + " reason=" + link.reason);
    if (expectedReason) assert.equal(link.reason, expectedReason, prefix);
    assert.equal(link.canRetry, true, prefix);
    assert.equal("snapshotId" in link, false, prefix + " 不得伪装已保存");
    assert.equal((await snapshotEntries(dir)).length, 0, prefix + " 不得发布快照");
    await waitCondition(async () => (await stageEntries(dir)).length === 0, { message: prefix + " staging cleanup" });
    const record = await readFile(path.join(dir, "records", id + ".md"), "utf8");
    assert.ok(record.includes(text), prefix + " 原消息保留原话和链接");
    const messages = await apiJson(opened.env, "/api/messages");
    assert.ok(messages.body.messages.some(message => message.id === id), prefix + " 仍可搜索/列出原消息");
    if (assertions) await assertions({ dir, transport, opened, id, link });
    await opened.archive.close();
  };

  // 声明长度超过上限：不创建暂存。
  await expectFailure({
    prefix: "declared-large",
    routes: { "/too-large.mp4": videoSpec(video, { headers: { "content-length": "2048" } }) },
    text: "声明超限 https://media.qatopic.dev/too-large.mp4",
    limits: { ...ARCHIVE_LIMITS, maxVideoBytes: 1024 },
    validateVideo: validate,
    expectedCode: "too_large",
    expectedReason: "内容超过保存上限。",
    assertions: async ({ dir, transport }) => {
      assert.equal(transport.requests.filter(options => options.path === "/too-large.mp4").length, 1);
      assert.equal((await stageEntries(dir)).length, 0);
    }
  });

  // 缺失长度时仍执行 maxVideoBytes，写入中途超限后清理暂存。
  await expectFailure({
    prefix: "missing-large",
    routes: {
      "/missing-large.mp4": {
        status: 200, headers: { "content-type": "video/mp4" }, body: video.body, chunkSize: 512
      }
    },
    text: "缺失长度超限 https://media.qatopic.dev/missing-large.mp4",
    limits: { ...ARCHIVE_LIMITS, maxVideoBytes: 1024 },
    validateVideo: validate,
    expectedCode: "too_large",
    expectedReason: "内容超过保存上限。"
  });

  // 实际字节与声明长度不符：incomplete_transfer。
  await expectFailure({
    prefix: "mismatch",
    routes: {
      "/mismatch.mp4": videoSpec(video, { headers: { "content-length": String(video.body.length + 100) }, chunkSize: 512 })
    },
    text: "长度不符 https://media.qatopic.dev/mismatch.mp4",
    validateVideo: validate,
    expectedCode: "incomplete_transfer",
    expectedReason: "下载不完整，未保存服务器副本。"
  });

  // 下载停顿超时：在途请求被中止，清理暂存。
  await expectFailure({
    prefix: "stall",
    routes: {
      "/stall.mp4": videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: new Promise(() => {}) })
    },
    text: "下载停顿 https://media.qatopic.dev/stall.mp4",
    limits: { ...ARCHIVE_LIMITS, requestTimeoutMs: 180, jobTimeoutMs: 1500, videoJobTimeoutMs: 1500 },
    validateVideo: validate,
    expectedCode: "timeout",
    expectedReason: "网站响应超时。",
    assertions: async ({ transport }) => {
      assert.ok(transport.responses.some(response => response.qaState.aborted), "停顿请求应被销毁中止");
    }
  });

  // 整体视频任务超时：未完成的校验被中止。
  await expectFailure({
    prefix: "job-timeout",
    routes: { "/job-timeout.mp4": videoSpec(video) },
    text: "任务整体超时 https://media.qatopic.dev/job-timeout.mp4",
    limits: { ...ARCHIVE_LIMITS, requestTimeoutMs: 5000, jobTimeoutMs: 5000, videoJobTimeoutMs: 150 },
    validateVideo: async () => new Promise(() => {}),
    expectedCode: "timeout",
    expectedReason: "网站响应超时。"
  });

  // 校验工具报告视频校验超时：video_timeout。
  await expectFailure({
    prefix: "validation-timeout",
    routes: { "/validation-timeout.mp4": videoSpec(video) },
    text: "校验超时 https://media.qatopic.dev/validation-timeout.mp4",
    validateVideo: async () => { throw new VideoValidationError("video_timeout"); },
    expectedCode: "video_timeout",
    expectedReason: "视频校验超时，未保存服务器副本。"
  });

  // 磁盘归档上限：声明长度阶段与缺失长度写入阶段都拒绝。
  await expectFailure({
    prefix: "disk-declared",
    routes: { "/disk-declared.mp4": videoSpec(video) },
    text: "磁盘上限声明 https://media.qatopic.dev/disk-declared.mp4",
    limits: { ...ARCHIVE_LIMITS, maxArchiveDiskBytes: 100 },
    validateVideo: validate,
    expectedCode: "storage_full",
    expectedReason: "存储空间不足，暂时无法保存视频。",
    assertions: async ({ dir }) => assert.equal((await stageEntries(dir)).length, 0)
  });
  await expectFailure({
    prefix: "disk-write",
    routes: {
      "/disk-write.mp4": { status: 200, headers: { "content-type": "video/mp4" }, body: video.body, chunkSize: 512 }
    },
    text: "磁盘上限写入 https://media.qatopic.dev/disk-write.mp4",
    limits: { ...ARCHIVE_LIMITS, maxArchiveDiskBytes: 1000 },
    validateVideo: validate,
    expectedCode: "storage_full",
    expectedReason: "存储空间不足，暂时无法保存视频。"
  });
  await expectFailure({
    prefix: "free-space",
    routes: { "/free-space.mp4": videoSpec(video) },
    text: "可用空间不足 https://media.qatopic.dev/free-space.mp4",
    limits: { ...ARCHIVE_LIMITS, minFreeDiskBytes: Number.MAX_SAFE_INTEGER },
    validateVideo: validate,
    expectedCode: "storage_full",
    expectedReason: "存储空间不足，暂时无法保存视频。"
  });

  // 校验工具缺失：真实 spawn 不存在路径，失败为 video_tool_unavailable；旧视频与旧文章副本照常播放/读取。
  {
    const dir = await tempDir(t, "shiji-qa-video-missing-tool-");
    const oldVideo = syntheticVideo("Q", { size: 2048 });
    const newVideo = syntheticVideo("R", { size: 3072 });
    const seedTransport = transportRoutes({
      "/old.mp4": videoSpec(oldVideo, { headers: { "content-type": "application/octet-stream" } }),
      "/saved": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC
    });
    const seeded = await openVideoArchive(t, {
      dir, transport: seedTransport, validateVideo: makeFixtureValidator({ q: oldVideo })
    });
    const oldId = randomUUID();
    await sendMessage(seeded.env, { id: oldId, text: "旧视频 https://media.qatopic.dev/old.mp4" });
    const oldSaved = await waitFor(seeded.env, oldId, links => links[0].status === "saved");
    const articleId = randomUUID();
    await sendMessage(seeded.env, { id: articleId, text: "旧文章 https://blog.qatopic.dev/saved" });
    const articleSaved = await waitFor(seeded.env, articleId, links => links[0].status === "saved");
    await seeded.archive.close();

    let newAttempts = 0;
    const transport = transportRoutes({
      "/new.mp4": () => { newAttempts++; return videoSpec(newVideo); }
    });
    const missingFfmpeg = path.join(dir, "no-such", "ffmpeg.exe");
    const opened = await openVideoArchive(t, { dir, transport, ffmpeg: missingFfmpeg });
    const newId = randomUUID();
    await sendMessage(opened.env, { id: newId, text: "工具缺失 https://media.qatopic.dev/new.mp4" });
    let failed = await waitFor(opened.env, newId, links => links[0].status === "failed");
    assert.equal(failed.links[0].errorCode, "video_tool_unavailable");
    assert.equal(failed.links[0].reason, "视频校验工具不可用，未保存服务器副本。");
    assert.equal(newAttempts, 1);
    assert.equal((await snapshotEntries(dir)).length, 2, "工具缺失不得发布新快照");
    assert.deepEqual(await stageEntries(dir), []);
    const oldSnapshotId = oldSaved.links[0].snapshotId;
    const oldArticleId = articleSaved.links[0].snapshotId;
    const oldFull = await apiRaw(opened.env, "/api/archives/" + oldSnapshotId + "/video");
    assert.equal(oldFull.status, 200);
    assert.deepEqual(oldFull.body, oldVideo.body);
    const oldRange = await apiRaw(opened.env, "/api/archives/" + oldSnapshotId + "/video", { headers: { range: "bytes=0-15" } });
    assert.equal(oldRange.status, 206);
    assert.deepEqual(oldRange.body, oldVideo.body.subarray(0, 16));
    const oldArticle = await apiJson(opened.env, "/api/archives/" + oldArticleId);
    assert.equal(oldArticle.status, 200);
    assert.ok(oldArticle.body.blocks.length > 0);
    const oldImage = await apiRaw(opened.env, "/api/archives/" + oldArticleId + "/images/0");
    assert.equal(oldImage.status, 200);
    assert.deepEqual(oldImage.body, PNG);

    // 重试仍失败：回执可重试，旧副本继续可读且不被替换。
    const retried = await apiJson(opened.env, `/api/messages/${newId}/archive/retry`, {
      method: "POST", json: { revision: failed.revision, linkIndex: 0 }
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    failed = await waitFor(opened.env, newId, links => links[0].status === "failed" && links[0].attempt === 2);
    assert.equal(failed.links[0].errorCode, "video_tool_unavailable");
    assert.equal(newAttempts, 2);
    assert.equal((await snapshotEntries(dir)).length, 2);
    const oldAgain = await apiRaw(opened.env, "/api/archives/" + oldSnapshotId + "/video");
    assert.equal(oldAgain.status, 200);
    assert.deepEqual(oldAgain.body, oldVideo.body);
    const oldArticleAgain = await apiJson(opened.env, "/api/archives/" + oldArticleId);
    assert.equal(oldArticleAgain.status, 200);
    await opened.archive.close();
  }
});

// ---------------------------------------------------------------------------
// R72/R75/R83 单条重试只抓目标链接，重试失败保留旧副本，成功后其余链接不变
// ---------------------------------------------------------------------------
test("R72/R75/R83 单条重试仅重抓目标视频，失败保留旧副本与其余链接，成功后生成新快照且不重抓其他链接", async t => {
  const videoA = syntheticVideo("S", { size: 2048 });
  const videoB = syntheticVideo("T", { size: 3072 });
  const videoC = syntheticVideo("U", { size: 1536, width: 160, height: 120, durationMs: 1000 });
  let bCalls = 0;
  let bRecognitionQueued = false;
  let releaseBRecognition;
  const bRecognitionGate = new Promise(resolve => { releaseBRecognition = resolve; });
  let releaseVideo;
  const videoGate = new Promise(resolve => { releaseVideo = resolve; });
  // Hold both candidate links after recognition so whichever claims the single
  // video slot keeps it busy until B has deterministically queued behind it.
  const heldVideo = video => videoSpec(video, {
    chunkSize: 512, holdAfterBytes: 512, holdGate: videoGate
  });
  const routes = {
    "/a.mp4": () => heldVideo(videoA),
    "/b.mp4": () => {
      bCalls++;
      // 双队列：第 1 次为 B 的有限识别，由响应屏障保持到其他视频已占住视频名额，
      // 识别成功后关闭句柄并排队；第 2 次为首次正式取回（长度不符失败）；
      // 第 3 次为重试的识别（503 失败）；第 4 次为重试空闲复用成功。
      if (bCalls === 1) {
        return {
          ...videoSpec(videoB, {
            chunkSize: 512, holdAfterBytes: 512, holdGate: new Promise(() => {})
          }),
          responseGate: bRecognitionGate,
          onAbort: () => { bRecognitionQueued = true; }
        };
      }
      if (bCalls === 2) {
        return videoSpec(videoB, { headers: { "content-length": String(videoB.body.length + 64) } });
      }
      if (bCalls === 3) {
        return { status: 503, headers: { "content-type": "text/plain" }, body: Buffer.from("unavailable") };
      }
      return videoSpec(videoB);
    },
    "/c.mp4": () => heldVideo(videoC),
    "/saved": htmlSpec(SAVED_HTML),
    "/img/real.png": PNG_SPEC
  };
  const transport = transportRoutes(routes);
  const dir = await tempDir(t, "shiji-qa-video-retry-");
  const { archive, env } = await openVideoArchive(t, {
    dir, transport, validateVideo: makeFixtureValidator({ s: videoA, t: videoB, u: videoC })
  });
  const id = randomUUID();
  const text = "重试 https://media.qatopic.dev/a.mp4 https://media.qatopic.dev/b.mp4 https://media.qatopic.dev/c.mp4 文章 https://blog.qatopic.dev/saved";
  const posted = await sendMessage(env, { id, text });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.queued, 4);
  await waitCondition(async () => (await stageEntries(dir)).length === 1,
    { message: "one video actively downloading before releasing B recognition" });
  releaseBRecognition();
  await waitCondition(() => bRecognitionQueued,
    { message: "B recognition queued while the video slot is busy" });
  releaseVideo();
  let state = await waitFor(env, id, links =>
    links[0].status === "saved" && links[1].status === "failed" &&
    links[2].status === "saved" && links[3].status === "saved");
  const [aSaved, bFailed, cSaved, articleSaved] = state.links;
  assert.equal(bFailed.errorCode, "incomplete_transfer");
  assert.equal(bFailed.reason, "下载不完整，未保存服务器副本。");
  assert.equal(bFailed.canRetry, true);
  assert.equal("snapshotId" in bFailed, false);
  const aSnap = aSaved.snapshotId;
  const cSnap = cSaved.snapshotId;
  const articleSnap = articleSaved.snapshotId;
  const articleHref = articleSaved.kind;
  assert.equal(articleSaved.status, "saved");
  assert.equal(articleHref, undefined);
  const countPath = pathname => transport.requests.filter(options => options.path === pathname).length;
  // 双队列识别/取回分开计数：A/C 三路视频中一条空闲复用 1 次、一条排队识别+取回 2 次；B 为识别 1 次 + 正式取回 1 次；文章与配图各完整处理 1 次。
  const initialCounts = {
    a: countPath("/a.mp4"), b: countPath("/b.mp4"), c: countPath("/c.mp4"),
    saved: countPath("/saved"), image: countPath("/img/real.png")
  };
  assert.equal(initialCounts.b, 2, "B 排队视频：有限识别 1 次 + 正式取回 1 次");
  assert.equal(initialCounts.saved, 1, "空闲文章响应复用 1 次");
  assert.equal(initialCounts.image, 1, "文章配图只取一次");
  assert.ok(initialCounts.a >= 1 && initialCounts.a <= 2 && initialCounts.c >= 1 && initialCounts.c <= 2);
  assert.equal(initialCounts.a + initialCounts.c, 3, "A/C 两条视频：一条空闲复用 1 次 + 一条排队识别/取回 2 次");
  const otherCounts = () => ({
    a: countPath("/a.mp4"), c: countPath("/c.mp4"), saved: countPath("/saved"), image: countPath("/img/real.png")
  });
  const baselineCounts = otherCounts();

  // 第一次单条重试（失败）：只抓 B，其他链接快照不变且仍可读取。
  const retry1 = await apiJson(env, `/api/messages/${id}/archive/retry`, {
    method: "POST", json: { revision: state.revision, linkIndex: 1 }
  });
  assert.equal(retry1.status, 200, JSON.stringify(retry1.body));
  assert.equal(retry1.body.links[0].snapshotId, aSnap);
  assert.equal(retry1.body.links[2].snapshotId, cSnap);
  assert.equal(retry1.body.links[3].snapshotId, articleSnap);
  state = await waitFor(env, id, links => links[1].status === "failed" && links[1].attempt === 2);
  assert.equal(state.links[1].errorCode, "http_503");
  assert.equal(state.links[1].reason, "网站返回错误（HTTP 503）。");
  assert.equal(state.links[0].snapshotId, aSnap);
  assert.equal(state.links[2].snapshotId, cSnap);
  assert.equal(state.links[3].snapshotId, articleSnap);
  assert.equal(countPath("/b.mp4"), 3, "失败重试仅新增 B 的一次识别请求（503），不重新取回完整文件");
  assert.deepEqual(otherCounts(), baselineCounts, "其他链接计数与快照不变");
  const aStill = await apiRaw(env, "/api/archives/" + aSnap + "/video");
  assert.equal(aStill.status, 200);
  assert.deepEqual(aStill.body, videoA.body);
  const aRange = await apiRaw(env, "/api/archives/" + aSnap + "/video", { headers: { range: "bytes=10-29" } });
  assert.equal(aRange.status, 206);
  assert.deepEqual(aRange.body, videoA.body.subarray(10, 30));
  const cStill = await apiRaw(env, "/api/archives/" + cSnap + "/video");
  assert.deepEqual(cStill.body, videoC.body);
  const articleStill = await apiJson(env, "/api/archives/" + articleSnap);
  assert.equal(articleStill.status, 200);
  assert.ok(articleStill.body.blocks.length > 0);
  const articleImage = await apiRaw(env, "/api/archives/" + articleSnap + "/images/0");
  assert.equal(articleImage.status, 200);
  assert.deepEqual(articleImage.body, PNG);

  // 非法/越界 linkIndex 返回 400，不退化为全部重试；已保存链接手动转存/重新判断为无操作。
  for (const bad of [-1, 4, 99]) {
    const badRetry = await apiJson(env, `/api/messages/${id}/archive/retry`, {
      method: "POST", json: { revision: state.revision, linkIndex: bad }
    });
    assert.equal(badRetry.status, bad === -1 ? 400 : 400, "bad linkIndex " + bad);
  }
  for (const [route, body] of [
    ["archive", { revision: state.revision, linkIndex: 0 }],
    ["archive/rejudge", { revision: state.revision, linkIndex: 0 }]
  ]) {
    const noop = await apiJson(env, `/api/messages/${id}/${route}`, { method: "POST", json: body });
    assert.equal(noop.status, 200, route);
    assert.equal(noop.body.links[0].status, "saved");
    assert.equal(noop.body.links[1].status, "failed");
  }
  await sleep(60);
  assert.equal(countPath("/b.mp4"), 3);
  assert.deepEqual(otherCounts(), baselineCounts, "非法重试或对已保存链接操作不得触发抓取");

  // 第二次单条重试（成功）：只抓 B，生成新快照；A/C/文章快照 ID 不变。
  const retry2 = await apiJson(env, `/api/messages/${id}/archive/retry`, {
    method: "POST", json: { revision: state.revision, linkIndex: 1 }
  });
  assert.equal(retry2.status, 200, JSON.stringify(retry2.body));
  assert.equal(retry2.body.links[0].snapshotId, aSnap);
  assert.equal(retry2.body.links[2].snapshotId, cSnap);
  assert.equal(retry2.body.links[3].snapshotId, articleSnap);
  state = await waitFor(env, id, links => links.every(link => link.status === "saved"));
  assert.equal(state.links[1].kind, "video");
  assert.equal(state.links[1].snapshotId !== aSnap && state.links[1].snapshotId !== cSnap, true);
  assert.equal(state.links[0].snapshotId, aSnap);
  assert.equal(state.links[2].snapshotId, cSnap);
  assert.equal(state.links[3].snapshotId, articleSnap);
  assert.equal(countPath("/b.mp4"), 4, "成功重试：空闲视频队列复用识别响应 1 次完成（总 4 次：识别1+取回1+失败识别1+成功识别1）");
  assert.deepEqual(otherCounts(), baselineCounts, "A/C/文章/配图未被重抓");
  const bNew = await apiRaw(env, "/api/archives/" + state.links[1].snapshotId + "/video");
  assert.equal(bNew.status, 200);
  assert.deepEqual(bNew.body, videoB.body);
  // 无失败项后再次重试不重新抓取。
  const noopRetry = await apiJson(env, `/api/messages/${id}/archive/retry`, {
    method: "POST", json: { revision: state.revision }
  });
  assert.equal(noopRetry.status, 200);
  await sleep(60);
  assert.equal(countPath("/b.mp4"), 4);
  assert.deepEqual(otherCounts(), baselineCounts);
  assert.deepEqual(await stageEntries(dir), []);
  await archive.close();
});

// ---------------------------------------------------------------------------
// R78 真实 FFmpeg 端到端：成功音画/无音轨，失败封套/编码/截断/时长/超时，重试转成功
// ---------------------------------------------------------------------------
if (ffmpegPath) {
  test("R78 真实 FFmpeg 归档：音画与无音轨保存成功且可独立解码，截断/非H264/MP3音轨/封面/纯音频/过长/校验超时失败不发布，单条重试转成功", async t => {
    const fixtures = fixtureState.fixtures;
    const routes = {
      "/av.mp4": videoSpec(fixtures.av),
      "/noaudio.mp4": videoSpec(fixtures.noaudio),
      "/truncated.mp4": videoSpec(fixtures.truncated),
      "/other-codec.mp4": videoSpec(fixtures.otherCodec),
      "/mp3audio.mp4": videoSpec(fixtures.mp3audio),
      "/cover.mp4": videoSpec(fixtures.cover),
      "/audio.m4a": videoSpec(fixtures.audioOnly, { headers: { "content-type": "application/mp4" } })
    };
    const transport = transportRoutes(routes);
    const dir = await tempDir(t, "shiji-qa-video-ffmpeg-");
    const { archive, env } = await openVideoArchive(t, { dir, transport, ffmpeg: ffmpegPath });

    const savedMessages = {};
    for (const [pathname, fixture, expectAudio] of [
      ["/av.mp4", fixtures.av, true],
      ["/noaudio.mp4", fixtures.noaudio, false]
    ]) {
      const id = randomUUID();
      const text = "真实视频 " + pathname + " https://media.qatopic.dev" + pathname;
      await sendMessage(env, { id, text });
      const saved = await waitFor(env, id, links => links[0].status === "saved", { timeout: 12000 });
      const link = saved.links[0];
      assert.equal(link.kind, "video");
      assert.deepEqual(link.video, {
        size: fixture.size, durationMs: 3000, width: 320, height: 240,
        hasAudio: expectAudio, videoCodec: "h264", audioCodec: expectAudio ? "aac" : null
      });
      const meta = await apiJson(env, "/api/archives/" + link.snapshotId);
      assert.equal(meta.status, 200);
      assert.equal(meta.body.video.sha256, fixture.sha256);
      assert.equal(meta.body.video.size, fixture.size);
      assert.equal(meta.body.video.hasAudio, expectAudio);
      const stored = await readFile(path.join(dir, "archives", "snapshots", link.snapshotId, fixture.sha256 + ".mp4"));
      assert.deepEqual(stored, fixture.body, pathname + " 保存原文件字节");
      const overHttp = await apiRaw(env, "/api/archives/" + link.snapshotId + "/video");
      assert.equal(overHttp.status, 200);
      assert.deepEqual(overHttp.body, fixture.body);
      if (expectAudio) {
        const evidence = await inspectDecodedAv(ffmpegPath, path.join(dir, "archives", "snapshots", link.snapshotId, fixture.sha256 + ".mp4"));
        assert.ok(evidence.first.r > 150 && evidence.first.b < 100, JSON.stringify(evidence.first));
        assert.ok(evidence.second.b > 150 && evidence.second.r < 100, JSON.stringify(evidence.second));
        assert.ok(evidence.rms > 0.02 && evidence.approxHz > 380 && evidence.approxHz < 500, JSON.stringify(evidence));
      }
      savedMessages[pathname] = { id, snapshotId: link.snapshotId };
    }
    const snapshotsBeforeFailures = (await snapshotEntries(dir)).length;
    assert.equal(snapshotsBeforeFailures, 2);

    const failures = [
      ["/truncated.mp4", "video_incomplete", "视频文件不完整或无法解码，未保存服务器副本。"],
      ["/other-codec.mp4", "video_codec_unsupported", "暂不支持这种视频编码，目前只保存 H.264 视频。"],
      ["/mp3audio.mp4", "video_audio_unsupported", "暂不支持这种音频编码，目前只保存 AAC 音轨。"],
      ["/cover.mp4", "video_cover_only", "文件只有封面，不是可播放的视频。"],
      ["/audio.m4a", "video_audio_only", "文件只有音频，没有可播放的画面。"]
    ];
    for (const [pathname, code, reason] of failures) {
      const id = randomUUID();
      const text = "失败样例 " + pathname;
      await sendMessage(env, { id, text: text + " https://media.qatopic.dev" + pathname });
      const failed = await waitFor(env, id, links => links[0].status === "failed", { timeout: 12000 });
      assert.equal(failed.links[0].errorCode, code, pathname);
      assert.equal(failed.links[0].reason, reason, pathname);
      assert.equal(failed.links[0].canRetry, true, pathname);
      assert.equal("snapshotId" in failed.links[0], false, pathname);
      assert.equal((await snapshotEntries(dir)).length, snapshotsBeforeFailures, pathname + " 不得发布快照");
      assert.deepEqual(await stageEntries(dir), [], pathname + " 暂存必须清理");
      assert.equal((await apiJson(env, "/api/archives/" + (failed.links[0].snapshotId ?? randomUUID()))).status, 404);
    }
    const listed = await apiJson(env, "/api/messages");
    for (const [pathname] of failures) {
      assert.ok(listed.body.messages.some(message => message.text.includes(pathname)), pathname + " 原消息保留");
    }
    for (const [pathname, entry] of Object.entries(savedMessages)) {
      const still = await apiRaw(env, "/api/archives/" + entry.snapshotId + "/video");
      assert.equal(still.status, 200, pathname + " 旧快照仍可读");
    }

    // 单条重试：首次真实校验截断失败，重试抓取另一有效视频后保存。
    const retryFixture = fixtures.alt;
    let retryCalls = 0;
    const retryTransport = transportRoutes({
      "/retry.mp4": () => {
        retryCalls++;
        return videoSpec(retryCalls === 1 ? fixtures.truncated : retryFixture);
      }
    });
    const retryDir = await tempDir(t, "shiji-qa-video-ffmpeg-retry-");
    const retryOpened = await openVideoArchive(t, { dir: retryDir, transport: retryTransport, ffmpeg: ffmpegPath });
    const retryId = randomUUID();
    await sendMessage(retryOpened.env, { id: retryId, text: "真实校验重试 https://media.qatopic.dev/retry.mp4" });
    let retryState = await waitFor(retryOpened.env, retryId, links => links[0].status === "failed", { timeout: 12000 });
    assert.equal(retryState.links[0].errorCode, "video_incomplete");
    assert.equal(retryCalls, 1);
    const retryPost = await apiJson(retryOpened.env, `/api/messages/${retryId}/archive/retry`, {
      method: "POST", json: { revision: retryState.revision, linkIndex: 0 }
    });
    assert.equal(retryPost.status, 200, JSON.stringify(retryPost.body));
    retryState = await waitFor(retryOpened.env, retryId, links => links[0].status === "saved", { timeout: 12000 });
    assert.equal(retryCalls, 2);
    assert.equal(retryState.links[0].kind, "video");
    assert.deepEqual(retryState.links[0].video, {
      size: retryFixture.size, durationMs: 1000, width: 160, height: 120,
      hasAudio: true, videoCodec: "h264", audioCodec: "aac"
    });
    assert.deepEqual(await readFile(path.join(
      retryDir, "archives", "snapshots", retryState.links[0].snapshotId, retryFixture.sha256 + ".mp4"
    )), retryFixture.body);
    await retryOpened.archive.close();

    // 时长超限与校验工具自身超时。
    const longDir = await tempDir(t, "shiji-qa-video-too-long-");
    const longTransport = transportRoutes({ "/long.mp4": videoSpec(fixtures.av) });
    const longOpened = await openVideoArchive(t, {
      dir: longDir, transport: longTransport, ffmpeg: ffmpegPath,
      limits: { ...ARCHIVE_LIMITS, maxVideoDurationMs: 1000 }
    });
    const longId = randomUUID();
    await sendMessage(longOpened.env, { id: longId, text: "过长 https://media.qatopic.dev/long.mp4" });
    const longFailed = await waitFor(longOpened.env, longId, links => links[0].status === "failed", { timeout: 12000 });
    assert.equal(longFailed.links[0].errorCode, "video_too_long");
    assert.equal(longFailed.links[0].reason, "视频时长超过保存上限。");
    assert.equal((await snapshotEntries(longDir)).length, 0);
    await longOpened.archive.close();

    const timeoutDir = await tempDir(t, "shiji-qa-video-probe-timeout-");
    const timeoutTransport = transportRoutes({ "/timeout.mp4": videoSpec(fixtures.av) });
    const timeoutOpened = await openVideoArchive(t, {
      dir: timeoutDir, transport: timeoutTransport, ffmpeg: ffmpegPath,
      limits: { ...ARCHIVE_LIMITS, videoProbeTimeoutMs: 1, videoValidationTimeoutMs: 1 }
    });
    const timeoutId = randomUUID();
    await sendMessage(timeoutOpened.env, { id: timeoutId, text: "校验超时 https://media.qatopic.dev/timeout.mp4" });
    const timeoutFailed = await waitFor(timeoutOpened.env, timeoutId, links => links[0].status === "failed", { timeout: 12000 });
    assert.equal(timeoutFailed.links[0].errorCode, "video_timeout");
    assert.equal(timeoutFailed.links[0].reason, "视频校验超时，未保存服务器副本。");
    assert.equal((await snapshotEntries(timeoutDir)).length, 0);
    assert.deepEqual(await stageEntries(timeoutDir), []);
    await timeoutOpened.archive.close();
    await archive.close();
  });

  // -------------------------------------------------------------------------
  // R76/R79 真实 local.mjs HTTP：200/HEAD/206/416，断开释放句柄并继续服务
  // -------------------------------------------------------------------------
  test("R76/R79 真实 local.mjs HTTP：视频 200/HEAD/206/416 字节与响应头，客户端断开后释放句柄并继续服务", async t => {
    const fixtures = fixtureState.fixtures;
    const dir = await mkdtemp(path.join(tmpdir(), "shiji-qa-video-local-http-"));
    const seedTransport = transportRoutes({ "/av.mp4": videoSpec(fixtures.av) });
    const seeded = await openVideoArchive(t, {
      dir, transport: seedTransport, ffmpeg: ffmpegPath
    });
    const messageId = randomUUID();
    await sendMessage(seeded.env, { id: messageId, text: "本机 HTTP 视频 https://media.qatopic.dev/av.mp4" });
    const saved = await waitFor(seeded.env, messageId, links => links[0].status === "saved", { timeout: 12000 });
    const snapshotId = saved.links[0].snapshotId;
    await seeded.archive.close();

    const stderrRef = { value: "" };
    const child = spawn(process.execPath, ["local.mjs"], {
      cwd: projectRoot,
      env: createServiceEnv({ PORT: "0", JOURNAL_VAULT: dir, JOURNAL_FFMPEG: ffmpegPath }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    t.after(async () => {
      await stopService(child, "archive-video.qa.test local.mjs").catch(() => {});
      await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    });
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
    const videoUrl = base + "/api/archives/" + snapshotId + "/video";
    const size = fixtures.av.size;

    const full = await fetch(videoUrl);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-length"), String(size));
    assert.equal(full.headers.get("cache-control"), "private, no-store");
    assert.equal(full.headers.get("x-content-type-options"), "nosniff");
    assert.equal(full.headers.get("content-range"), null);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), fixtures.av.body);

    const head = await fetch(videoUrl, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "video/mp4");
    assert.equal(head.headers.get("accept-ranges"), "bytes");
    assert.equal(head.headers.get("content-length"), String(size));
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    for (const [header, start, end] of [
      ["bytes=0-15", 0, 15], ["bytes=-32", size - 32, size - 1],
      ["bytes=100-", 100, size - 1], ["bytes=20-29", 20, 29]
    ]) {
      const ranged = await fetch(videoUrl, { headers: { range: header } });
      assert.equal(ranged.status, 206, header);
      assert.equal(ranged.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
      assert.equal(ranged.headers.get("content-length"), String(end - start + 1));
      assert.equal(ranged.headers.get("accept-ranges"), "bytes");
      assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), fixtures.av.body.subarray(start, end + 1));
    }
    const multi = await fetch(videoUrl, { headers: { range: "bytes=0-1,5-6" } });
    assert.equal(multi.status, 200);
    assert.equal(multi.headers.get("content-range"), null);
    assert.deepEqual(Buffer.from(await multi.arrayBuffer()), fixtures.av.body);
    const unsatisfied = await fetch(videoUrl, { headers: { range: "bytes=" + size + "-" } });
    assert.equal(unsatisfied.status, 416);
    assert.equal(unsatisfied.headers.get("content-range"), "bytes */" + size);
    assert.equal(unsatisfied.headers.get("accept-ranges"), "bytes");
    assert.equal((await unsatisfied.arrayBuffer()).byteLength, 0);

    // 中途断开连接：服务继续可用，且快照文件句柄应被释放（Windows 上可重命名验证）。
    await new Promise((resolve, reject) => {
      const request = http.request(videoUrl, { headers: { range: "bytes=0-" } }, response => {
        response.once("data", () => {
          response.destroy();
          request.destroy();
          resolve();
        });
        response.on("error", () => {});
      });
      request.on("error", error => { if (error.code !== "ECONNRESET") reject(error); else resolve(); });
      request.end();
    });
    const mp4Path = path.join(dir, "archives", "snapshots", snapshotId, fixtures.av.sha256 + ".mp4");
    let released = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        await rename(mp4Path, mp4Path + ".rename-check");
        await rename(mp4Path + ".rename-check", mp4Path);
        released = true;
        break;
      } catch (error) {
        if (error.code === "ENOENT") break;
        await sleep(50);
      }
    }
    if (process.platform === "win32") {
      assert.equal(released, true, "客户端断开后应释放视频文件句柄（可重命名/删除）");
    }
    const afterDisconnect = await fetch(videoUrl);
    assert.equal(afterDisconnect.status, 200);
    assert.deepEqual(Buffer.from(await afterDisconnect.arrayBuffer()), fixtures.av.body);
    const afterHead = await fetch(videoUrl, { method: "HEAD" });
    assert.equal(afterHead.status, 200);
    assert.equal((await afterHead.arrayBuffer()).byteLength, 0);
    const afterRange = await fetch(videoUrl, { headers: { range: "bytes=0-7" } });
    assert.equal(afterRange.status, 206);
    assert.deepEqual(Buffer.from(await afterRange.arrayBuffer()), fixtures.av.body.subarray(0, 8));
  });
}

// ---------------------------------------------------------------------------
// R76/R80 视频备份恢复、旧版 state.sqlite/文章清单迁移兼容
// ---------------------------------------------------------------------------
test("R76/R80 备份复制到新目录断源可读视频范围与首包图文；旧版无 kind/video_meta 的 state.sqlite 与文章清单自动迁移且不回扫", async t => {
  // 1) 备份恢复：停服复制整个 Vault 到新目录，断源读取原话、原链接、视频字节/范围与文章配图。
  {
    const video = syntheticVideo("V", { size: 3072 });
    const routes = {
      "/backup.mp4": videoSpec(video),
      "/saved": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC
    };
    const transport = transportRoutes(routes);
    const dir = await tempDir(t, "shiji-qa-video-backup-src-");
    const opened = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ v: video })
    });
    const videoId = randomUUID();
    const videoText = "备份视频附言 https://media.qatopic.dev/backup.mp4?token=secret";
    await sendMessage(opened.env, { id: videoId, text: videoText });
    const savedVideo = await waitFor(opened.env, videoId, links => links[0].status === "saved");
    const articleId = randomUUID();
    const articleText = "备份图文 https://blog.qatopic.dev/saved";
    await sendMessage(opened.env, { id: articleId, text: articleText });
    const savedArticle = await waitFor(opened.env, articleId, links => links[0].status === "saved");
    await opened.archive.close();

    const backupDir = await tempDir(t, "shiji-qa-video-backup-copy-");
    await cp(dir, backupDir, { recursive: true });
    const offlineTransport = createVideoTransport(() => ({
      error: Object.assign(new Error("offline"), { code: "ECONNREFUSED" })
    }));
    const backup = await openVideoArchive(t, {
      dir: backupDir, transport: offlineTransport, validateVideo: makeFixtureValidator({ v: video })
    });
    const snapId = savedVideo.links[0].snapshotId;
    const articleSnap = savedArticle.links[0].snapshotId;
    assert.equal((await apiJson(backup.env, "/api/archives/" + snapId)).status, 200);
    const full = await apiRaw(backup.env, "/api/archives/" + snapId + "/video");
    assert.equal(full.status, 200);
    assert.deepEqual(full.body, video.body);
    const range = await apiRaw(backup.env, "/api/archives/" + snapId + "/video", { headers: { range: "bytes=-64" } });
    assert.equal(range.status, 206);
    assert.deepEqual(range.body, video.body.subarray(-64));
    const metaArticle = await apiJson(backup.env, "/api/archives/" + articleSnap);
    assert.equal(metaArticle.status, 200);
    assert.ok(metaArticle.body.blocks.some(block => block.type === "paragraph"));
    const image = await apiRaw(backup.env, "/api/archives/" + articleSnap + "/images/0");
    assert.equal(image.status, 200);
    assert.deepEqual(image.body, PNG);
    const searched = await apiJson(backup.env, "/api/search?q=" + encodeURIComponent("备份视频附言"));
    assert.equal(searched.status, 200);
    assert.equal(searched.body.messages[0].id, videoId);
    assert.ok(searched.body.messages[0].text.includes("https://media.qatopic.dev/backup.mp4?token=secret"));
    assert.equal(offlineTransport.requests.length, 0, "断源读取已有副本不得访问原站");
    assert.deepEqual(await stageEntries(backupDir), []);
    await backup.archive.close();
  }

  // 2) 旧版状态库与清单：没有 kind/video_meta 列、文章清单无 kind 字段，自动迁移并保持可读不回扫。
  {
    const dir = await tempDir(t, "shiji-qa-video-old-schema-");
    const vault = await openVault(dir);
    const messageId = randomUUID();
    const rawUrl = "https://blog.qatopic.dev/old?token=secret#frag";
    const rawText = "旧版文章 " + rawUrl;
    await vault.saveMessage({
      id: messageId, text: rawText, category: "随手聊", parentId: null, chapterId: null, attachments: [], images: []
    });
    await vault.consumeArchiveOutbox(messageId);
    const record = await vault.readRecord(messageId);
    const snapshotId = randomUUID();
    const archivedAt = "2025-01-02T03:04:05.000Z";
    const snapshotDir = path.join(dir, "archives", "snapshots", snapshotId);
    await mkdir(snapshotDir, { recursive: true });
    await mkdir(path.join(dir, "archives", "staging"), { recursive: true });
    const manifest = {
      version: 1, id: snapshotId, savedAt: archivedAt, title: "旧版保存文章", siteName: "合成站",
      sourceUrl: "https://blog.qatopic.dev/old",
      source: {
        scope: "local-owner", messageId, revision: record.revision,
        linkIndex: 0, jobKind: "article", urlHash: sha256Hex(rawUrl)
      },
      blocks: [
        { type: "heading", level: 2, text: "旧版保存文章" },
        { type: "paragraph", text: "旧版保存的正文副本内容足够长，用于验证升级迁移后仍可独立阅读。" },
        { type: "image", imageIndex: 0 }
      ],
      images: [{ status: "saved", alt: "旧图", type: "image/png", size: PNG.length, sha256: PNG_HASH, file: PNG_HASH + ".png" }],
      omittedImages: 0, partial: false
    };
    await writeFile(path.join(snapshotDir, "manifest.json"), JSON.stringify(manifest));
    await writeFile(path.join(snapshotDir, PNG_HASH + ".png"), PNG);
    const db = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
    db.exec(`
      CREATE TABLE archive_messages (message_id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE archive_jobs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, message_id TEXT NOT NULL, revision TEXT NOT NULL, link_index INTEGER NOT NULL, job_kind TEXT NOT NULL, url TEXT NOT NULL, display_url TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL, error_code TEXT, error_detail TEXT, snapshot_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, UNIQUE (scope, message_id, revision, link_index, job_kind));
      CREATE TABLE archive_publications (scope TEXT NOT NULL, message_id TEXT NOT NULL, revision TEXT NOT NULL, link_index INTEGER NOT NULL, job_kind TEXT NOT NULL, attempt INTEGER NOT NULL, snapshot_id TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL, missing_images INTEGER NOT NULL, image_count INTEGER NOT NULL, published_at TEXT NOT NULL, PRIMARY KEY (scope, message_id, revision, link_index, job_kind));
      CREATE TABLE archive_publication_history (scope TEXT NOT NULL, message_id TEXT NOT NULL, revision TEXT NOT NULL, link_index INTEGER NOT NULL, job_kind TEXT NOT NULL, attempt INTEGER NOT NULL, snapshot_id TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL, missing_images INTEGER NOT NULL, image_count INTEGER NOT NULL, published_at TEXT NOT NULL, PRIMARY KEY (scope, message_id, revision, link_index, job_kind, snapshot_id));
    `);
    db.prepare("INSERT INTO archive_messages (message_id, scope, revision, created_at) VALUES (?,?,?,?)")
      .run(messageId, "local-owner", record.revision, record.row.created_at);
    const jobId = randomUUID();
    db.prepare("INSERT INTO archive_jobs (id, scope, message_id, revision, link_index, job_kind, url, display_url, state, attempt, snapshot_id, created_at, updated_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(jobId, "local-owner", messageId, record.revision, 0, "article",
        "https://blog.qatopic.dev/old", "https://blog.qatopic.dev/old", "done", 1, snapshotId,
        archivedAt, archivedAt, archivedAt);
    db.prepare("INSERT INTO archive_publications (scope, message_id, revision, link_index, job_kind, attempt, snapshot_id, state, title, missing_images, image_count, published_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("local-owner", messageId, record.revision, 0, "article", 1, snapshotId, "saved", "旧版保存文章", 0, 1, archivedAt);
    db.close();

    const newVideo = syntheticVideo("W", { size: 2048 });
    const transport = transportRoutes({ "/new-video.mp4": videoSpec(newVideo) });
    const opened = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ w: newVideo })
    });
    await sleep(100);
    assert.equal(transport.requests.length, 0, "旧版已发布文章不得因升级自动回扫");
    const oldActivity = await waitFor(opened.env, messageId, links => links[0].status === "saved", { timeout: 1000 });
    assert.equal(oldActivity.links[0].snapshotId, snapshotId);
    const oldMeta = await apiJson(opened.env, "/api/archives/" + snapshotId);
    assert.equal(oldMeta.status, 200);
    assert.equal("kind" in oldMeta.body, false, "旧版文章快照保持原结构");
    assert.equal(oldMeta.body.title, "旧版保存文章");
    assert.ok(oldMeta.body.blocks.some(block => block.type === "paragraph" && block.text.includes("升级迁移")));
    const oldImage = await apiRaw(opened.env, "/api/archives/" + snapshotId + "/images/0");
    assert.equal(oldImage.status, 200);
    assert.deepEqual(oldImage.body, PNG);
    for (const method of ["GET", "HEAD"]) {
      assert.equal((await apiRaw(opened.env, "/api/archives/" + snapshotId + "/video", { method })).status, 404, "旧版文章无视频端点 " + method);
    }
    const migrated = readDb(dir);
    try {
      for (const table of ["archive_publications", "archive_publication_history"]) {
        const columns = migrated.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
        assert.ok(columns.includes("kind"), table + " 应有 kind 列");
        assert.ok(columns.includes("video_meta"), table + " 应有 video_meta 列");
      }
      const publication = migrated.prepare("SELECT * FROM archive_publications WHERE message_id=?").get(messageId);
      assert.equal(publication.kind, "article");
      assert.equal(publication.video_meta, null);
      const history = migrated.prepare("SELECT * FROM archive_publication_history WHERE message_id=?").all(messageId);
      assert.equal(history.length, 1);
      assert.equal(history[0].kind, "article");
      assert.equal(history[0].video_meta, null);
      const jobColumns = migrated.prepare("PRAGMA table_info(archive_jobs)").all().map(row => row.name);
      assert.ok(jobColumns.includes("manual_article"));
      assert.ok(jobColumns.includes("url_hash"));
    } finally {
      migrated.close();
    }

    // 迁移后新视频可正常保存，旧文章仍可读。
    const newId = randomUUID();
    await sendMessage(opened.env, { id: newId, text: "迁移后新视频 https://media.qatopic.dev/new-video.mp4" });
    const newSaved = await waitFor(opened.env, newId, links => links[0].status === "saved");
    assert.equal(newSaved.links[0].kind, "video");
    assert.equal(newSaved.links[0].video.size, newVideo.body.length);
    const newFull = await apiRaw(opened.env, "/api/archives/" + newSaved.links[0].snapshotId + "/video");
    assert.equal(newFull.status, 200);
    assert.deepEqual(newFull.body, newVideo.body);
    assert.equal((await apiJson(opened.env, "/api/archives/" + snapshotId)).status, 200);
    assert.equal(transport.requests.filter(options => options.path === "/new-video.mp4").length, 1);
    assert.equal(transport.requests.length, 1);
    await opened.archive.close();
  }
});

// ---------------------------------------------------------------------------
// PR #20 复核修复 1 / R72、R83：慢视频队列不挤占文章，等待连接有界，取消/超时/重启恢复
// ---------------------------------------------------------------------------
test("R72/R83 PR20 双队列回归：三条/五条慢视频排队时文章保存，单活动连接、有限识别+正式取回、关闭与超时恢复", async t => {
  // 1) 同条 3 条慢视频：仅活动视频保留 1 条连接，其余排队视频识别后关闭响应；单发文章在视频仍暂停时保存。
  {
    const videos = [
      syntheticVideo("Q", { size: 2048 }),
      syntheticVideo("R", { size: 2560 }),
      syntheticVideo("S", { size: 3072 })
    ];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const transport = transportRoutes({
      "/q1.mp4": guarded(videos[0]),
      "/q2.mp4": guarded(videos[1]),
      "/q3.mp4": guarded(videos[2]),
      "/plain": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-queue-3-");
    const baseValidate = makeFixtureValidator({ q: videos[0], r: videos[1], s: videos[2] });
    let activeValidations = 0;
    let maxActiveValidations = 0;
    const validateVideo = async (filePath, options) => {
      activeValidations++;
      maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
      try {
        return await baseValidate(filePath, options);
      } finally {
        activeValidations--;
      }
    };
    const opened = await openVideoArchive(t, { dir, transport, validateVideo });
    const videoId = randomUUID();
    const videoText = "队列三视频 https://media.qatopic.dev/q1.mp4 https://media.qatopic.dev/q2.mp4 https://media.qatopic.dev/q3.mp4";
    const posted = await sendMessage(opened.env, { id: videoId, text: videoText });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 3);
    await waitCondition(async () =>
      ["/q1.mp4", "/q2.mp4", "/q3.mp4"].every(pathname =>
        transport.requests.filter(options => options.path === pathname).length === 1),
    { message: "three slow videos recognized once" });
    await waitFor(opened.env, videoId, links =>
      links.length === 3 && links.every(link => link.status === "running"), { timeout: 3000 });
    await waitCondition(async () => (await stageEntries(dir)).length === 1 && openVideos === 1,
      { message: "single active video connection and staging" });
    await sleep(100);
    assert.equal(openVideos, 1, "默认仅 1 条活动视频保留连接；排队视频识别响应已关闭");
    assert.equal(transport.responses.filter(response => response.qaState.aborted).length, 2,
      "两条排队视频的有限识别响应应关闭，不挂在连接上");
    assert.equal((await stageEntries(dir)).length, 1, "只有活动视频写暂存，排队视频不落盘");
    assert.equal((await snapshotEntries(dir)).length, 0);
    assert.equal(baseValidate.calls.length, 0, "视频未放行前不得开始完整校验");

    const articleId = randomUUID();
    const articleStarted = Date.now();
    const articlePosted = await sendMessage(opened.env, {
      id: articleId, text: "排队期间的文章 https://blog.qatopic.dev/plain"
    });
    assert.equal(articlePosted.status, 201, JSON.stringify(articlePosted.body));
    assert.ok(Date.now() - articleStarted < 1500, "排队视频不阻塞文章回执");
    const articleSaved = await waitFor(opened.env, articleId, links => links[0].status === "saved", { timeout: 3000 });
    assert.equal(articleSaved.links[0].title, "本地保存文章");
    const stillHeld = await activity(opened.env, videoId);
    assert.deepEqual(stillHeld.body.links.map(link => link.status), ["running", "running", "running"],
      "文章保存时三条慢视频仍处于运行/排队暂停状态");
    assert.equal((await snapshotEntries(dir)).length, 1, "视频放行前仅应有文章快照");
    const articleImage = await apiRaw(opened.env, "/api/archives/" + articleSaved.links[0].snapshotId + "/images/0");
    assert.equal(articleImage.status, 200);
    assert.deepEqual(articleImage.body, PNG);
    for (const pathname of ["/q1.mp4", "/q2.mp4", "/q3.mp4"]) {
      assert.equal(transport.requests.filter(options => options.path === pathname).length, 1,
        pathname + " 等候期间不得发起正式取回或反复请求");
    }
    assert.equal(transport.requests.filter(options => options.path === "/plain").length, 1);

    release();
    const saved = await waitFor(opened.env, videoId, links => links.every(link => link.status === "saved"), { timeout: 10000 });
    assert.equal(openVideos, 0, "全部视频完成后连接/响应应释放");
    assert.equal(maxActiveValidations, 1, "视频完整下载/校验并发仍为 1");
    assert.equal(baseValidate.calls.length, 3, "每个视频完整下载并校验仅一次");
    const counts = ["/q1.mp4", "/q2.mp4", "/q3.mp4"]
      .map(pathname => transport.requests.filter(options => options.path === pathname).length)
      .sort((left, right) => left - right);
    assert.deepEqual(counts, [1, 2, 2], "一条空闲复用 1 次，两条排队为有限识别+正式取回各 2 次");
    const snapshotIds = saved.links.map(link => link.snapshotId);
    assert.equal(new Set(snapshotIds).size, 3);
    for (let index = 0; index < videos.length; index++) {
      assert.equal(saved.links[index].kind, "video");
      assert.equal(saved.links[index].video.size, videos[index].body.length);
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", snapshotIds[index], videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }

  // 2) 同条 5 条慢视频：仅 1 条活动连接，其余 4 条识别后排队关闭响应；释放后各完整下载/发布一次。
  {
    const videos = Array.from({ length: 5 }, (_, index) =>
      syntheticVideo(String.fromCharCode(84 + index), { size: 1536 + index * 256 }));
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const routes = {};
    videos.forEach((video, index) => { routes[`/b${index + 1}.mp4`] = guarded(video); });
    const transport = transportRoutes(routes);
    const dir = await tempDir(t, "shiji-qa-r4-queue-5-");
    const baseValidate = makeFixtureValidator(Object.fromEntries(videos.map(video => [video.tag, video])));
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const backlogId = randomUUID();
    const backlogText = "积压五视频 " + videos.map((_, index) =>
      `https://media.qatopic.dev/b${index + 1}.mp4`).join(" ");
    const posted = await sendMessage(opened.env, { id: backlogId, text: backlogText });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 5);
    await waitCondition(async () =>
      videos.every((_, index) =>
        transport.requests.filter(options => options.path === `/b${index + 1}.mp4`).length === 1) &&
      transport.responses.length === 5,
    { message: "five slow videos recognized once" });
    await waitFor(opened.env, backlogId, links =>
      links.length === 5 && links.every(link => link.status === "running"), { timeout: 3000 });
    await waitCondition(async () => (await stageEntries(dir)).length === 1 && openVideos === 1,
      { message: "five-video backlog single active connection" });
    await sleep(100);
    assert.equal(openVideos, 1, "五条积压仅保留 1 条活动视频连接");
    assert.equal(transport.responses.filter(response => response.qaState.aborted).length, 4,
      "四条排队视频的识别响应已关闭");
    assert.equal((await stageEntries(dir)).length, 1);
    assert.equal((await snapshotEntries(dir)).length, 0);
    for (let index = 0; index < 5; index++) {
      assert.equal(transport.requests.filter(options => options.path === `/b${index + 1}.mp4`).length, 1,
        `积压视频 b${index + 1} 等候期间只允许 1 次有限识别请求`);
    }

    release();
    const backlogSaved = await waitFor(opened.env, backlogId, links =>
      links.every(link => link.status === "saved"), { timeout: 12000 });
    assert.equal(baseValidate.calls.length, 5, "五个视频各完整下载并校验一次");
    const finalCounts = videos.map((_, index) =>
      transport.requests.filter(options => options.path === `/b${index + 1}.mp4`).length)
      .sort((left, right) => left - right);
    assert.deepEqual(finalCounts, [1, 2, 2, 2, 2], "一条空闲复用 1 次，四条排队识别+取回各 2 次");
    for (let index = 0; index < videos.length; index++) {
      assert.equal(backlogSaved.links[index].kind, "video");
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", backlogSaved.links[index].snapshotId, videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    assert.equal((await snapshotEntries(dir)).length, 5);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal(openVideos, 0);
    await opened.archive.close();
  }

  // 3) 3 条慢视频（1 活动 + 2 排队）关闭：活动响应中止、排队标识清理并回 pending、暂存清理；重启全部保存一次且已发布副本重启不重下。
  {
    const videos = [
      syntheticVideo("A", { size: 2048 }),
      syntheticVideo("B", { size: 2560 }),
      syntheticVideo("C", { size: 3072 })
    ];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const transport = transportRoutes({
      "/c1.mp4": guarded(videos[0]),
      "/c2.mp4": guarded(videos[1]),
      "/c3.mp4": guarded(videos[2])
    });
    const dir = await tempDir(t, "shiji-qa-r4-close-queue-");
    const first = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ a: videos[0], b: videos[1], c: videos[2] })
    });
    const id = randomUUID();
    const text = "关闭三视频 https://media.qatopic.dev/c1.mp4 https://media.qatopic.dev/c2.mp4 https://media.qatopic.dev/c3.mp4";
    await sendMessage(first.env, { id, text });
    await waitCondition(async () =>
      ["/c1.mp4", "/c2.mp4", "/c3.mp4"].every(pathname =>
        transport.requests.filter(options => options.path === pathname).length === 1) &&
      (await stageEntries(dir)).length === 1 && openVideos === 1,
    { message: "close case three videos recognized and one active" });
    await waitFor(first.env, id, links => links.length === 3 && links.every(link => link.status === "running"));
    await first.archive.close();
    release();
    assert.equal(openVideos, 0, "关闭时活动视频连接应中止/关闭");
    assert.equal(transport.responses.length, 3);
    for (const response of transport.responses) {
      assert.equal(response.qaState.aborted, true, "活动与已关闭的排队识别响应均为中止状态");
      assert.equal(response.qaState.completed, false);
    }
    assert.deepEqual(await stageEntries(dir), [], "关闭后暂存半成品必须清理");
    assert.equal((await snapshotEntries(dir)).length, 0);
    {
      const db = readDb(dir);
      try {
        const rows = db.prepare("SELECT state, attempt, snapshot_id, error_code FROM archive_jobs WHERE message_id=? ORDER BY link_index").all(id);
        assert.equal(rows.length, 3);
        for (const row of rows) {
          assert.equal(row.state, "pending");
          assert.equal(row.attempt, 1);
          assert.equal(row.snapshot_id, null);
          assert.equal(row.error_code, null);
        }
      } finally { db.close(); }
    }

    const transport2 = transportRoutes({
      "/c1.mp4": () => videoSpec(videos[0]),
      "/c2.mp4": () => videoSpec(videos[1]),
      "/c3.mp4": () => videoSpec(videos[2])
    });
    const restarted = await openVideoArchive(t, {
      dir, transport: transport2,
      validateVideo: makeFixtureValidator({ a: videos[0], b: videos[1], c: videos[2] })
    });
    const saved = await waitFor(restarted.env, id, links => links.every(link => link.status === "saved"), { timeout: 8000 });
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 3);
    const restartedCounts = ["/c1.mp4", "/c2.mp4", "/c3.mp4"]
      .map(pathname => transport2.requests.filter(options => options.path === pathname).length)
      .sort((left, right) => left - right);
    assert.deepEqual(restartedCounts, [1, 2, 2], "重启后一条空闲复用 1 次、两条排队识别+取回各 2 次");
    for (let index = 0; index < videos.length; index++) {
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", saved.links[index].snapshotId, videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    const replay = await sendMessage(restarted.env, { id, text });
    assert.equal(replay.status, 200);
    await sleep(60);
    assert.equal(transport2.requests.length, 5, "发布后重复提交不重新下载或识别");
    await restarted.archive.close();

    const transport3 = transportRoutes({
      "/c1.mp4": () => videoSpec(videos[0]),
      "/c2.mp4": () => videoSpec(videos[1]),
      "/c3.mp4": () => videoSpec(videos[2])
    });
    const reopened = await openVideoArchive(t, {
      dir, transport: transport3,
      validateVideo: makeFixtureValidator({ a: videos[0], b: videos[1], c: videos[2] })
    });
    await sleep(100);
    assert.equal(transport3.requests.length, 0, "已发布副本重启后不得重新下载/识别");
    const after = await activity(reopened.env, id);
    assert.deepEqual(after.body.links.map(link => link.snapshotId), saved.links.map(link => link.snapshotId));
    const full = await apiRaw(reopened.env, "/api/archives/" + saved.links[0].snapshotId + "/video");
    assert.equal(full.status, 200);
    assert.deepEqual(full.body, videos[0].body);
    await reopened.archive.close();
  }

  // 4) 活动与排队视频均受 videoJobTimeoutMs 计时：3 条均超时失败、清理暂存、无快照。
  {
    const videos = [
      syntheticVideo("D", { size: 2048 }),
      syntheticVideo("E", { size: 2560 }),
      syntheticVideo("F", { size: 3072 })
    ];
    const never = new Promise(() => {});
    const transport = transportRoutes({
      "/t1.mp4": () => videoSpec(videos[0], { chunkSize: 512, holdAfterBytes: 512, holdGate: never }),
      "/t2.mp4": () => videoSpec(videos[1], { chunkSize: 512, holdAfterBytes: 512, holdGate: never }),
      "/t3.mp4": () => videoSpec(videos[2], { chunkSize: 512, holdAfterBytes: 512, holdGate: never })
    });
    const dir = await tempDir(t, "shiji-qa-r4-parked-timeout-");
    const opened = await openVideoArchive(t, {
      dir, transport,
      validateVideo: makeFixtureValidator({ d: videos[0], e: videos[1], f: videos[2] }),
      limits: { ...ARCHIVE_LIMITS, maxConcurrentJobs: 3, maxConcurrentVideos: 1, videoJobTimeoutMs: 250 }
    });
    const id = randomUUID();
    await sendMessage(opened.env, {
      id,
      text: "等待超时 https://media.qatopic.dev/t1.mp4 https://media.qatopic.dev/t2.mp4 https://media.qatopic.dev/t3.mp4"
    });
    const failed = await waitFor(opened.env, id, links => links.every(link => link.status === "failed"), { timeout: 5000 });
    for (const link of failed.links) {
      assert.equal(link.errorCode, "timeout");
      assert.equal(link.reason, "网站响应超时。");
      assert.equal(link.canRetry, true);
      assert.equal("snapshotId" in link, false);
    }
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal((await snapshotEntries(dir)).length, 0);
    assert.equal(transport.responses.length, 3);
    for (const response of transport.responses) {
      assert.equal(response.qaState.aborted, true, "超时后活动与排队识别响应均应中止");
    }
    {
      const db = readDb(dir);
      try {
        const rows = db.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=? ORDER BY link_index").all(id);
        assert.equal(rows.length, 3);
        for (const row of rows) {
          assert.equal(row.state, "failed");
          assert.equal(row.error_code, "timeout");
        }
      } finally { db.close(); }
    }
    await opened.archive.close();
  }
});

// ---------------------------------------------------------------------------
// PR #20 复核修复 2 / R78、R80：未知/已知长度均按同一份磁盘预算写入，不侵占 2 GiB 预留
// ---------------------------------------------------------------------------
test("R78/R80 PR20 修复：2 GiB 预留 + 1024 B 可用空间下 16,671 B 视频带/不带 Content-Length 均在写前报 storage_full，清理暂存保留旧副本，恢复空间后精确预算重试成功", async t => {
  const MB = 1024 * 1024;
  const MIN_FREE = 2 * 1024 * MB;
  const SIZE = 16671;
  assert.equal(ARCHIVE_LIMITS.minFreeDiskBytes, MIN_FREE, "默认预留空间应为 2 GiB");
  assert.equal(videoStorageBudget({
    freeBytes: MIN_FREE + 1024, usageBytes: 0, minFreeBytes: MIN_FREE,
    maxArchiveBytes: 4 * 1024 * MB, declaredBytes: SIZE
  }), null, "声明长度超过可用余量时预算应直接拒绝");
  const exactBudget = videoStorageBudget({
    freeBytes: MIN_FREE + SIZE, usageBytes: 0, minFreeBytes: MIN_FREE,
    maxArchiveBytes: 4 * 1024 * MB, declaredBytes: SIZE
  });
  assert.equal(exactBudget.freeSlack, SIZE);
  assert.equal(exactBudget.archiveSlack, 4 * 1024 * MB);
  assert.equal(exactBudget.required, SIZE);

  const oldVideo = syntheticVideo("O", { size: 4096 });
  const video = syntheticVideo("P", { size: SIZE });
  const transport = transportRoutes({
    "/old.mp4": () => videoSpec(oldVideo),
    "/declared.mp4": () => videoSpec(video, { chunkSize: 512 }),
    "/unknown.mp4": () => ({
      status: 200,
      headers: { "content-type": "video/mp4" },
      body: video.body,
      chunkSize: 512
    })
  });
  const dir = await tempDir(t, "shiji-qa-r3-disk-budget-");
  let freeBytes = MIN_FREE + 4 * MB;
  const baseValidate = makeFixtureValidator({ o: oldVideo, p: video });
  const opened = await openVideoArchive(t, {
    dir, transport, validateVideo: baseValidate,
    freeDiskBytes: async () => freeBytes
  });

  // 先保留一份旧副本，后续失败与重试不得覆盖/破坏它。
  const oldId = randomUUID();
  await sendMessage(opened.env, { id: oldId, text: "旧副本 https://media.qatopic.dev/old.mp4" });
  const oldSaved = await waitFor(opened.env, oldId, links => links[0].status === "saved");
  const oldSnapshotId = oldSaved.links[0].snapshotId;
  assert.deepEqual(await readFile(path.join(
    dir, "archives", "snapshots", oldSnapshotId, oldVideo.sha256 + ".mp4"
  )), oldVideo.body);

  // 模拟可用空间 = 2 GiB 预留 + 1024 B；同一份 16,671 B 视频按 512 B 分块，带与不带长度。
  freeBytes = MIN_FREE + 1024;
  const declaredId = randomUUID();
  const declaredText = "带长度磁盘预算 https://media.qatopic.dev/declared.mp4";
  await sendMessage(opened.env, { id: declaredId, text: declaredText });
  const declaredFailed = await waitFor(opened.env, declaredId, links => links[0].status === "failed", { timeout: 5000 });
  assert.equal(declaredFailed.links[0].errorCode, "storage_full");
  assert.equal(declaredFailed.links[0].reason, "存储空间不足，暂时无法保存视频。");
  assert.equal(declaredFailed.links[0].canRetry, true);
  assert.equal("snapshotId" in declaredFailed.links[0], false);
  assert.deepEqual(await stageEntries(dir), [], "声明长度超预算不得留下暂存目录/文件");
  assert.equal((await snapshotEntries(dir)).length, 1, "失败不得发布新快照");

  const unknownId = randomUUID();
  const unknownText = "未知长度磁盘预算 https://media.qatopic.dev/unknown.mp4";
  await sendMessage(opened.env, { id: unknownId, text: unknownText });
  const unknownFailed = await waitFor(opened.env, unknownId, links => links[0].status === "failed", { timeout: 5000 });
  assert.equal(unknownFailed.links[0].errorCode, "storage_full");
  assert.equal(unknownFailed.links[0].reason, "存储空间不足，暂时无法保存视频。");
  assert.equal(unknownFailed.links[0].canRetry, true);
  assert.equal("snapshotId" in unknownFailed.links[0], false);
  assert.deepEqual(await stageEntries(dir), [], "未知长度写入越界后必须清理暂存文件与目录");
  assert.equal((await snapshotEntries(dir)).length, 1, "未知长度越界不得发布快照");

  // 原消息保留、可搜；旧视频副本仍可读且字节/范围一致。
  const listed = await apiJson(opened.env, "/api/messages");
  assert.ok(listed.body.messages.some(message => message.id === declaredId && message.text === declaredText));
  assert.ok(listed.body.messages.some(message => message.id === unknownId && message.text === unknownText));
  const oldFull = await apiRaw(opened.env, "/api/archives/" + oldSnapshotId + "/video");
  assert.equal(oldFull.status, 200);
  assert.deepEqual(oldFull.body, oldVideo.body);
  const oldRange = await apiRaw(opened.env, "/api/archives/" + oldSnapshotId + "/video", {
    headers: { range: "bytes=-32" }
  });
  assert.equal(oldRange.status, 206);
  assert.deepEqual(oldRange.body, oldVideo.body.subarray(-32));
  assert.equal(transport.requests.filter(options => options.path === "/declared.mp4").length, 1);
  assert.equal(transport.requests.filter(options => options.path === "/unknown.mp4").length, 1);

  // 恢复空间（恰好 MIN_FREE + SIZE，验证累计写入只扣同一份预算、不重复或重复计入）。
  freeBytes = MIN_FREE + SIZE;
  const declaredRetry = await apiJson(opened.env, `/api/messages/${declaredId}/archive/retry`, {
    method: "POST", json: { revision: declaredFailed.revision, linkIndex: 0 }
  });
  assert.equal(declaredRetry.status, 200, JSON.stringify(declaredRetry.body));
  const declaredSaved = await waitFor(opened.env, declaredId, links => links[0].status === "saved", { timeout: 6000 });
  assert.equal(declaredSaved.links[0].kind, "video");
  assert.equal(declaredSaved.links[0].video.size, SIZE);
  assert.deepEqual(await readFile(path.join(
    dir, "archives", "snapshots", declaredSaved.links[0].snapshotId, video.sha256 + ".mp4"
  )), video.body);

  const unknownRetry = await apiJson(opened.env, `/api/messages/${unknownId}/archive/retry`, {
    method: "POST", json: { revision: unknownFailed.revision, linkIndex: 0 }
  });
  assert.equal(unknownRetry.status, 200, JSON.stringify(unknownRetry.body));
  const unknownSaved = await waitFor(opened.env, unknownId, links => links[0].status === "saved", { timeout: 6000 });
  assert.equal(unknownSaved.links[0].kind, "video");
  assert.equal(unknownSaved.links[0].video.size, SIZE);
  assert.deepEqual(await readFile(path.join(
    dir, "archives", "snapshots", unknownSaved.links[0].snapshotId, video.sha256 + ".mp4"
  )), video.body);

  assert.deepEqual(await stageEntries(dir), []);
  assert.equal((await snapshotEntries(dir)).length, 3);
  assert.equal(transport.requests.filter(options => options.path === "/declared.mp4").length, 2);
  assert.equal(transport.requests.filter(options => options.path === "/unknown.mp4").length, 2);
  // 恢复与重试后旧副本仍保持原 ID 与原字节。
  const oldAfter = await apiRaw(opened.env, "/api/archives/" + oldSnapshotId + "/video");
  assert.equal(oldAfter.status, 200);
  assert.deepEqual(oldAfter.body, oldVideo.body);
  const oldMeta = await apiJson(opened.env, "/api/archives/" + oldSnapshotId);
  assert.equal(oldMeta.status, 200);
  assert.equal(oldMeta.body.video.size, oldVideo.body.length);
  await opened.archive.close();
});

// ---------------------------------------------------------------------------
// PR #20 第二轮复核：双队列识别与独立网页/视频队列
// ---------------------------------------------------------------------------
test("第二轮复核：三条慢视频后接文章的三种时序与反向暂停文章时视频保存", async t => {
  // 1) 同条混发：3 条慢视频 + 文章同一消息，文章在视频仍暂停时保存。
  {
    const videos = [
      syntheticVideo("Q", { size: 2048 }),
      syntheticVideo("R", { size: 2560 }),
      syntheticVideo("S", { size: 3072 })
    ];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const transport = transportRoutes({
      "/m1.mp4": guarded(videos[0]),
      "/m2.mp4": guarded(videos[1]),
      "/m3.mp4": guarded(videos[2]),
      "/plain": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-timing-mixed-");
    const baseValidate = makeFixtureValidator({ q: videos[0], r: videos[1], s: videos[2] });
    let activeValidations = 0;
    let maxActiveValidations = 0;
    const validateVideo = async (filePath, options) => {
      activeValidations++;
      maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
      try { return await baseValidate(filePath, options); } finally { activeValidations--; }
    };
    const opened = await openVideoArchive(t, { dir, transport, validateVideo });
    const id = randomUUID();
    const text = "同条混发 https://media.qatopic.dev/m1.mp4 https://media.qatopic.dev/m2.mp4 https://media.qatopic.dev/m3.mp4 https://blog.qatopic.dev/plain";
    const posted = await sendMessage(opened.env, { id, text });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 4);
    const settled = await waitFor(opened.env, id, links =>
      links.length === 4 && links[3].status === "saved" &&
      links.slice(0, 3).every(link => link.status === "running"), { timeout: 4000 });
    assert.equal(settled.links[3].title, "本地保存文章");
    assert.equal(settled.links[3].imageCount, 1);
    await waitCondition(async () => (await stageEntries(dir)).length === 1 && openVideos === 1 &&
      ["/m1.mp4", "/m2.mp4", "/m3.mp4"].every(pathname =>
        transport.requests.filter(options => options.path === pathname).length === 1),
    { timeout: 8000, message: "mixed videos recognized once and single active connection" });
    await sleep(80);
    assert.equal(openVideos, 1, "文章保存后视频仍只有 1 条活动连接");
    assert.equal((await snapshotEntries(dir)).length, 1, "视频放行前只有文章快照");
    const articleImage = await apiRaw(opened.env, "/api/archives/" + settled.links[3].snapshotId + "/images/0");
    assert.equal(articleImage.status, 200);
    assert.deepEqual(articleImage.body, PNG);
    for (const pathname of ["/m1.mp4", "/m2.mp4", "/m3.mp4"]) {
      assert.equal(transport.requests.filter(options => options.path === pathname).length, 1);
    }
    release();
    const saved = await waitFor(opened.env, id, links => links.every(link => link.status === "saved"), { timeout: 10000 });
    assert.equal(openVideos, 0);
    assert.equal(maxActiveValidations, 1);
    assert.equal(baseValidate.calls.length, 3);
    const counts = ["/m1.mp4", "/m2.mp4", "/m3.mp4"].map(pathname =>
      transport.requests.filter(options => options.path === pathname).length).sort((a, b) => a - b);
    assert.deepEqual(counts, [1, 2, 2], "空闲复用 1 次，排队两条各有限识别+正式取回 2 次");
    for (let index = 0; index < 3; index++) {
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", saved.links[index].snapshotId, videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }

  // 2) 视频响应头返回前另发文章：3 条视频识别占满并发 3 时文章先排队；放行响应头且视频暂停首块后文章保存。
  {
    const videos = [
      syntheticVideo("A", { size: 2048 }),
      syntheticVideo("B", { size: 2560 }),
      syntheticVideo("C", { size: 3072 })
    ];
    let releaseHeaders;
    const headerGate = new Promise(resolve => { releaseHeaders = resolve; });
    let releaseVideo;
    const videoGate = new Promise(resolve => { releaseVideo = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, {
        chunkSize: 512, holdAfterBytes: 512, holdGate: videoGate, responseGate: headerGate
      });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const transport = transportRoutes({
      "/h1.mp4": guarded(videos[0]),
      "/h2.mp4": guarded(videos[1]),
      "/h3.mp4": guarded(videos[2]),
      "/plain": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-timing-headers-");
    const baseValidate = makeFixtureValidator({ a: videos[0], b: videos[1], c: videos[2] });
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const videoId = randomUUID();
    await sendMessage(opened.env, {
      id: videoId,
      text: "响应头前视频 https://media.qatopic.dev/h1.mp4 https://media.qatopic.dev/h2.mp4 https://media.qatopic.dev/h3.mp4"
    });
    await waitCondition(async () =>
      transport.requests.length === 3 && transport.responses.length === 0,
    { message: "three video recognition requests waiting for response headers" });
    const articleId = randomUUID();
    const articlePosted = await sendMessage(opened.env, {
      id: articleId, text: "响应头前另发文章 https://blog.qatopic.dev/plain"
    });
    assert.equal(articlePosted.status, 201, JSON.stringify(articlePosted.body));
    await sleep(100);
    const waiting = await activity(opened.env, articleId);
    assert.equal(waiting.status, 200);
    assert.equal(waiting.body.links[0].status, "pending",
      "3 条视频响应头未返回占满识别并发时，新文章任务先排队且不误报保存");
    assert.equal(transport.requests.filter(options => options.path === "/plain").length, 0);
    assert.equal((await snapshotEntries(dir)).length, 0);
    assert.deepEqual(await stageEntries(dir), []);

    releaseHeaders();
    const articleSaved = await waitFor(opened.env, articleId, links => links[0].status === "saved", { timeout: 4000 });
    assert.equal(articleSaved.links[0].title, "本地保存文章");
    const videosHeld = await activity(opened.env, videoId);
    assert.deepEqual(videosHeld.body.links.map(link => link.status), ["running", "running", "running"],
      "文章保存时三条视频仍暂停在首块前");
    await waitCondition(async () => (await stageEntries(dir)).length === 1 && openVideos === 1 &&
      ["/h1.mp4", "/h2.mp4", "/h3.mp4"].every(pathname =>
        transport.requests.filter(options => options.path === pathname).length === 1),
    { timeout: 8000, message: "header-release videos paused with single active connection" });
    await sleep(80);
    assert.equal(openVideos, 1, "响应头返回后仅 1 条活动视频连接，其余识别响应关闭");
    assert.equal(transport.requests.filter(options => options.path === "/h1.mp4").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/h2.mp4").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/h3.mp4").length, 1);
    assert.equal((await snapshotEntries(dir)).length, 1);

    releaseVideo();
    const saved = await waitFor(opened.env, videoId, links => links.every(link => link.status === "saved"), { timeout: 10000 });
    assert.equal(baseValidate.calls.length, 3);
    const counts = ["/h1.mp4", "/h2.mp4", "/h3.mp4"].map(pathname =>
      transport.requests.filter(options => options.path === pathname).length).sort((a, b) => a - b);
    assert.deepEqual(counts, [1, 2, 2]);
    for (let index = 0; index < 3; index++) {
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", saved.links[index].snapshotId, videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }

  // 3) 首块暂停后另发文章：视频已在首块暂停，再发文章，文章先保存。
  {
    const videos = [
      syntheticVideo("D", { size: 2048 }),
      syntheticVideo("E", { size: 2560 }),
      syntheticVideo("F", { size: 3072 })
    ];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const transport = transportRoutes({
      "/p1.mp4": guarded(videos[0]),
      "/p2.mp4": guarded(videos[1]),
      "/p3.mp4": guarded(videos[2]),
      "/plain": htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-timing-paused-");
    const baseValidate = makeFixtureValidator({ d: videos[0], e: videos[1], f: videos[2] });
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const videoId = randomUUID();
    await sendMessage(opened.env, {
      id: videoId,
      text: "首块暂停视频 https://media.qatopic.dev/p1.mp4 https://media.qatopic.dev/p2.mp4 https://media.qatopic.dev/p3.mp4"
    });
    await waitCondition(async () => (await stageEntries(dir)).length === 1 && openVideos === 1 &&
      ["/p1.mp4", "/p2.mp4", "/p3.mp4"].every(pathname =>
        transport.requests.filter(options => options.path === pathname).length === 1),
    { timeout: 8000, message: "paused videos recognized and held at first chunk" });
    await sleep(80);
    const heldActivity = await waitFor(opened.env, videoId, links =>
      links.length === 3 && links.every(link => link.status === "running"), { timeout: 3000 });
    assert.equal(heldActivity.links.length, 3);
    assert.equal((await snapshotEntries(dir)).length, 0);

    const articleId = randomUUID();
    await sendMessage(opened.env, { id: articleId, text: "首块暂停后文章 https://blog.qatopic.dev/plain" });
    const articleSaved = await waitFor(opened.env, articleId, links => links[0].status === "saved", { timeout: 3000 });
    assert.equal(articleSaved.links[0].title, "本地保存文章");
    assert.deepEqual((await activity(opened.env, videoId)).body.links.map(link => link.status),
      ["running", "running", "running"]);
    assert.equal((await snapshotEntries(dir)).length, 1);
    for (const pathname of ["/p1.mp4", "/p2.mp4", "/p3.mp4"]) {
      assert.equal(transport.requests.filter(options => options.path === pathname).length, 1);
    }
    release();
    const saved = await waitFor(opened.env, videoId, links => links.every(link => link.status === "saved"), { timeout: 10000 });
    assert.equal(baseValidate.calls.length, 3);
    const counts = ["/p1.mp4", "/p2.mp4", "/p3.mp4"].map(pathname =>
      transport.requests.filter(options => options.path === pathname).length).sort((a, b) => a - b);
    assert.deepEqual(counts, [1, 2, 2]);
    for (let index = 0; index < 3; index++) {
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", saved.links[index].snapshotId, videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }

  // 4) 反向：文章正文暂停时，视频独立队列仍能完整保存。
  {
    const video = syntheticVideo("G", { size: 2048 });
    let releaseArticle;
    const articleGate = new Promise(resolve => { releaseArticle = resolve; });
    const articleSpec = { ...htmlSpec(SAVED_HTML), holdBefore: articleGate };
    const transport = transportRoutes({
      "/paused-article": () => articleSpec,
      "/img/real.png": PNG_SPEC,
      "/video-fast.mp4": () => videoSpec(video)
    });
    const dir = await tempDir(t, "shiji-qa-r4-reverse-");
    const baseValidate = makeFixtureValidator({ g: video });
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const articleId = randomUUID();
    await sendMessage(opened.env, { id: articleId, text: "暂停文章 https://blog.qatopic.dev/paused-article" });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/paused-article").length === 1 &&
      transport.responses.length === 1,
    { timeout: 8000, message: "paused article response opened" });
    await sleep(80);
    const articleWaiting = await activity(opened.env, articleId);
    assert.equal(articleWaiting.body.links[0].status, "running");
    assert.equal((await snapshotEntries(dir)).length, 0);

    const videoId = randomUUID();
    await sendMessage(opened.env, { id: videoId, text: "反向视频 https://media.qatopic.dev/video-fast.mp4" });
    const videoSaved = await waitFor(opened.env, videoId, links => links[0].status === "saved", { timeout: 3000 });
    assert.equal(videoSaved.links[0].kind, "video");
    assert.equal((await activity(opened.env, articleId)).body.links[0].status, "running",
      "视频保存时文章仍因正文暂停而未完成");
    assert.equal((await snapshotEntries(dir)).length, 1, "仅视频快照发布");
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", videoSaved.links[0].snapshotId, video.sha256 + ".mp4"
    )), video.body);
    assert.equal(baseValidate.calls.length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/video-fast.mp4").length, 1,
      "视频空闲队列直接复用识别响应，共 1 次请求");
    assert.equal(transport.requests.filter(options => options.path === "/paused-article").length, 1);
    assert.deepEqual(await stageEntries(dir), []);

    releaseArticle();
    const articleSaved = await waitFor(opened.env, articleId, links => links[0].status === "saved", { timeout: 4000 });
    assert.equal(articleSaved.links[0].title, "本地保存文章");
    assert.equal(articleSaved.links[0].imageCount, 1);
    assert.equal((await snapshotEntries(dir)).length, 2);
    assert.equal(transport.requests.filter(options => options.path === "/paused-article").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/img/real.png").length, 1);
    await opened.archive.close();
  }
});

test("第二轮复核：多文章多视频双向并行且各类完整下载峰值 1、FIFO 单类放行；五条慢视频后跟文章；无后缀视频与 .mp4 网页", async t => {
  // 1) 多篇文章 + 多个视频：先暂停首篇文章和首个视频，两类同时活动；再发其余文章/视频排队。只放行一类时该类按 FIFO 继续，另一类保持暂停。
  {
    const videos = [
      syntheticVideo("H", { size: 2048 }),
      syntheticVideo("I", { size: 2560 })
    ];
    let releaseArticle;
    const articleGate = new Promise(resolve => { releaseArticle = resolve; });
    let releaseVideo;
    const videoGate = new Promise(resolve => { releaseVideo = resolve; });
    let openHeld = 0;
    const track = spec => () => {
      openHeld++;
      return {
        ...spec,
        onDone: () => { openHeld--; },
        onAbort: () => { openHeld--; }
      };
    };
    const transport = transportRoutes({
      "/a1": track({ ...htmlSpec(SAVED_HTML), holdBefore: articleGate }),
      "/a2": track(htmlSpec(SAVED_HTML)),
      "/v1.mp4": track(videoSpec(videos[0], { chunkSize: 512, holdAfterBytes: 512, holdGate: videoGate })),
      "/v2.mp4": track(videoSpec(videos[1])),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-parallel-");
    const baseValidate = makeFixtureValidator({ h: videos[0], i: videos[1] });
    let activeValidations = 0;
    let maxActiveValidations = 0;
    const validateVideo = async (filePath, options) => {
      activeValidations++;
      maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
      try { return await baseValidate(filePath, options); } finally { activeValidations--; }
    };
    const opened = await openVideoArchive(t, { dir, transport, validateVideo });
    const countPath = pathname => transport.requests.filter(options => options.path === pathname).length;
    const a1Id = randomUUID();
    await sendMessage(opened.env, { id: a1Id, text: "暂停首篇文章 https://blog.qatopic.dev/a1" });
    await waitCondition(async () => countPath("/a1") === 1 && openHeld === 1,
      { timeout: 8000, message: "first article active and paused" });
    await sleep(60);
    const v1Id = randomUUID();
    await sendMessage(opened.env, { id: v1Id, text: "暂停首个视频 https://media.qatopic.dev/v1.mp4" });
    await waitCondition(async () =>
      countPath("/v1.mp4") === 1 && openHeld === 2 && (await stageEntries(dir)).length === 1,
    { timeout: 8000, message: "first video active while article paused" });
    await sleep(60);
    const a2Id = randomUUID();
    await sendMessage(opened.env, { id: a2Id, text: "排队文章 https://blog.qatopic.dev/a2" });
    await waitCondition(async () =>
      countPath("/a2") === 1 && (await activity(opened.env, a2Id)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "second article recognized and queued behind held article" });
    await sleep(60);
    const v2Id = randomUUID();
    await sendMessage(opened.env, { id: v2Id, text: "排队视频 https://media.qatopic.dev/v2.mp4" });
    await waitCondition(async () =>
      countPath("/v2.mp4") === 1 && (await activity(opened.env, v2Id)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "second video recognized and queued behind held video" });
    await sleep(100);
    assert.equal(openHeld, 2, "只应保留一篇活动文章正文连接和一个活动视频连接");
    assert.equal((await stageEntries(dir)).length, 1, "仅活动视频写暂存");
    assert.equal((await snapshotEntries(dir)).length, 0);
    assert.deepEqual([countPath("/a1"), countPath("/a2"), countPath("/v1.mp4"), countPath("/v2.mp4")], [1, 1, 1, 1],
      "两类同时活动、其余排队：等候期间每个排队项只完成一次有限识别，不反复请求或正式取回");
    assert.equal((await activity(opened.env, a1Id)).body.links[0].status, "running");
    assert.equal((await activity(opened.env, v1Id)).body.links[0].status, "running");

    // 只放行文章类：文章 1 完成、文章 2 按 FIFO 正式取回完成；视频 1/2 保持暂停/排队。
    releaseArticle();
    const a1Saved = await waitFor(opened.env, a1Id, links => links[0].status === "saved", { timeout: 4000 });
    const a2Saved = await waitFor(opened.env, a2Id, links => links[0].status === "saved", { timeout: 4000 });
    assert.equal(a1Saved.links[0].title, "本地保存文章");
    assert.equal(a2Saved.links[0].title, "本地保存文章");
    assert.equal(countPath("/a1"), 1, "文章 1 空闲复用识别响应 1 次");
    assert.equal(countPath("/a2"), 2, "文章 2 排队后为识别 1 次 + 正式取回 1 次");
    assert.equal(countPath("/v1.mp4"), 1);
    assert.equal(countPath("/v2.mp4"), 1, "视频未放行时第二条视频不得正式取回");
    assert.equal((await activity(opened.env, v1Id)).body.links[0].status, "running");
    assert.equal((await activity(opened.env, v2Id)).body.links[0].status, "running");
    assert.equal((await snapshotEntries(dir)).length, 2, "仅两篇文章发布快照");
    assert.equal((await stageEntries(dir)).length, 1, "视频 1 仍停在自己的暂存");
    assert.equal(openHeld, 1, "仅活动视频连接保持打开");

    // 放行视频类：视频 1 完成、视频 2 正式取回完成，两视频各完整下载一次。
    releaseVideo();
    const v1Saved = await waitFor(opened.env, v1Id, links => links[0].status === "saved", { timeout: 6000 });
    const v2Saved = await waitFor(opened.env, v2Id, links => links[0].status === "saved", { timeout: 6000 });
    assert.equal(countPath("/v1.mp4"), 1, "视频 1 空闲复用识别响应 1 次");
    assert.equal(countPath("/v2.mp4"), 2, "视频 2 排队后识别 1 次 + 正式取回 1 次");
    assert.equal(maxActiveValidations, 1, "视频完整下载/校验峰值 1");
    assert.equal(baseValidate.calls.length, 2, "每个视频完整下载一次");
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", v1Saved.links[0].snapshotId, videos[0].sha256 + ".mp4"
    )), videos[0].body);
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", v2Saved.links[0].snapshotId, videos[1].sha256 + ".mp4"
    )), videos[1].body);
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal(openHeld, 0);
    await opened.archive.close();
  }

  // 2) 五条慢视频同一消息后跟文章：文章完成；每条视频仅 1 次识别 + 最多 1 次正式取回、完整下载/发布各 1 次。
  {
    const videos = Array.from({ length: 5 }, (_, index) =>
      syntheticVideo(String.fromCharCode(74 + index), { size: 1536 + index * 256 }));
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const guarded = video => {
      const spec = videoSpec(video, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate });
      return () => {
        openVideos++;
        return {
          ...spec,
          onDone: () => { openVideos--; },
          onAbort: () => { openVideos--; }
        };
      };
    };
    const routes = {};
    videos.forEach((video, index) => { routes[`/five${index + 1}.mp4`] = guarded(video); });
    routes["/five-article"] = htmlSpec(SAVED_HTML);
    routes["/img/real.png"] = PNG_SPEC;
    const transport = transportRoutes(routes);
    const dir = await tempDir(t, "shiji-qa-r4-five-");
    const baseValidate = makeFixtureValidator(Object.fromEntries(videos.map(video => [video.tag, video])));
    let activeValidations = 0;
    let maxActiveValidations = 0;
    const validateVideo = async (filePath, options) => {
      activeValidations++;
      maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
      try { return await baseValidate(filePath, options); } finally { activeValidations--; }
    };
    const opened = await openVideoArchive(t, { dir, transport, validateVideo });
    const id = randomUUID();
    const text = "五条慢视频后跟文章 " + videos.map((_, index) =>
      `https://media.qatopic.dev/five${index + 1}.mp4`).join(" ") + " https://blog.qatopic.dev/five-article";
    const posted = await sendMessage(opened.env, { id, text });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 6);
    const articleSaved = await waitFor(opened.env, id, links =>
      links.length === 6 && links[5].status === "saved" &&
      links.slice(0, 5).every(link => link.status === "running"), { timeout: 5000 });
    assert.equal(articleSaved.links[5].title, "本地保存文章");
    await waitCondition(async () =>
      videos.every((_, index) =>
        transport.requests.filter(options => options.path === `/five${index + 1}.mp4`).length === 1) &&
      openVideos === 1 && (await stageEntries(dir)).length === 1,
    { timeout: 8000, message: "five videos recognized once and one active held" });
    await sleep(100);
    for (let index = 0; index < 5; index++) {
      assert.equal(transport.requests.filter(options => options.path === `/five${index + 1}.mp4`).length, 1,
        `five${index + 1}.mp4 等候期间不得反复请求或正式取回`);
    }
    assert.equal(openVideos, 1);
    assert.equal((await snapshotEntries(dir)).length, 1, "文章先保存，视频尚未发布");
    assert.equal(transport.requests.filter(options => options.path === "/five-article").length, 1);

    release();
    const saved = await waitFor(opened.env, id, links => links.every(link => link.status === "saved"), { timeout: 12000 });
    assert.equal(maxActiveValidations, 1);
    assert.equal(baseValidate.calls.length, 5, "五个视频各完整下载一次");
    const counts = videos.map((_, index) =>
      transport.requests.filter(options => options.path === `/five${index + 1}.mp4`).length)
      .sort((left, right) => left - right);
    assert.deepEqual(counts, [1, 2, 2, 2, 2], "一条空闲复用 1 次，四条排队识别+取回各 2 次");
    for (let index = 0; index < 5; index++) {
      assert.deepEqual(await readFile(path.join(
        dir, "archives", "snapshots", saved.links[index].snapshotId, videos[index].sha256 + ".mp4"
      )), videos[index].body);
    }
    assert.equal((await snapshotEntries(dir)).length, 6);
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal(openVideos, 0);
    await opened.archive.close();
  }

  // 3) 无后缀视频与路径以 .mp4 结尾的 HTML 网页：按响应类型/文件头识别，后缀不参与分类。
  {
    const video = syntheticVideo("O", { size: 1792, width: 160, height: 120, durationMs: 1000 });
    const transport = transportRoutes({
      "/stream": () => ({
        status: 200, headers: { "content-type": "application/octet-stream" }, body: video.body
      }),
      "/fake.mp4": () => htmlSpec(TUTORIAL_HTML),
      "/home.mp4": () => htmlSpec(HOME_HTML),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-suffix-");
    const baseValidate = makeFixtureValidator({ o: video });
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const videoId = randomUUID();
    await sendMessage(opened.env, { id: videoId, text: "无后缀视频 https://media.qatopic.dev/stream" });
    const videoSaved = await waitFor(opened.env, videoId, links => links[0].status === "saved");
    assert.equal(videoSaved.links[0].kind, "video");
    assert.equal(videoSaved.links[0].title, "stream");
    assert.equal(transport.requests.filter(options => options.path === "/stream").length, 1,
      "无后缀视频空闲复用识别响应，仅 1 次请求");
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", videoSaved.links[0].snapshotId, video.sha256 + ".mp4"
    )), video.body);

    const articleId = randomUUID();
    await sendMessage(opened.env, { id: articleId, text: "伪装 mp4 网页 https://blog.qatopic.dev/fake.mp4" });
    const articleSaved = await waitFor(opened.env, articleId, links => links[0].status === "saved");
    assert.notEqual(articleSaved.links[0].kind, "video");
    const articleMeta = await apiJson(opened.env, "/api/archives/" + articleSaved.links[0].snapshotId);
    assert.equal(articleMeta.status, 200);
    assert.ok(articleMeta.body.blocks.some(block => block.type === "heading"));
    const articleFiles = await readdir(path.join(dir, "archives", "snapshots", articleSaved.links[0].snapshotId));
    assert.equal(articleFiles.some(name => name.endsWith(".mp4")), false);
    assert.equal(transport.requests.filter(options => options.path === "/fake.mp4").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/img/real.png").length, 1);

    const bookmarkId = randomUUID();
    await sendMessage(opened.env, { id: bookmarkId, text: "伪装 mp4 首页 https://site.qatopic.dev/home.mp4" });
    const bookmarkSaved = await waitFor(opened.env, bookmarkId, links => links[0].status === "bookmark");
    assert.equal(bookmarkSaved.links[0].title, "QA 合成站");
    assert.equal(transport.requests.filter(options => options.path === "/home.mp4").length, 1);
    assert.equal(transport.requests.some(options => options.path === "/img/logo.png"), false);
    assert.equal(baseValidate.calls.length, 1, "仅无后缀视频进入完整校验");
    assert.equal((await snapshotEntries(dir)).length, 2);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }
});

test("第二轮复核：等候改写不发布不取回、关闭重启重建双队列、识别超时只影响该链接、取回类型变化有限重分流与 type_changed", async t => {
  // 1) 等候中的视频/网页被外部改写：不发起正式取回、不发布旧内容、不遗留暂存。
  {
    const blocker = syntheticVideo("P", { size: 2048 });
    const queued = syntheticVideo("Q", { size: 2560 });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const held = () => {
      openVideos++;
      return {
        ...videoSpec(blocker, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate }),
        onDone: () => { openVideos--; },
        onAbort: () => { openVideos--; }
      };
    };
    const transport = transportRoutes({
      "/block.mp4": held,
      "/queued-v.mp4": () => videoSpec(queued)
    });
    const dir = await tempDir(t, "shiji-qa-r4-rewrite-video-");
    const opened = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ p: blocker, q: queued })
    });
    const blockerId = randomUUID();
    const blockerUrl = "https://media.qatopic.dev/block.mp4";
    await sendMessage(opened.env, { id: blockerId, text: "阻塞视频 " + blockerUrl });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/block.mp4").length === 1 &&
      (await stageEntries(dir)).length === 1 && openVideos === 1,
    { timeout: 8000, message: "video blocker active" });
    const queuedId = randomUUID();
    const queuedUrl = "https://media.qatopic.dev/queued-v.mp4";
    await sendMessage(opened.env, { id: queuedId, text: "等候视频 " + queuedUrl });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/queued-v.mp4").length === 1 &&
      (await activity(opened.env, queuedId)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "queued video recognized while active busy" });
    await sleep(80);
    assert.equal(transport.requests.filter(options => options.path === "/queued-v.mp4").length, 1,
      "排队视频等候期间只做一次有限识别，不正式取回");
    assert.equal((await stageEntries(dir)).length, 1, "排队视频不写暂存");
    const queuedRecord = path.join(dir, "records", queuedId + ".md");
    const originalQueued = await readFile(queuedRecord, "utf8");
    await writeFile(queuedRecord, originalQueued.replace(queuedUrl, queuedUrl + "\n外部改写，排队结果应作废"), "utf8");
    release();
    await waitFor(opened.env, blockerId, links => links[0].status === "saved", { timeout: 5000 });
    await waitCondition(() => {
      const db = readDb(dir);
      try {
        const row = db.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=?").get(queuedId);
        return row?.state === "stale" && row.error_code === "source_changed";
      } finally { db.close(); }
    }, { message: "queued video marked stale after source rewrite" });
    assert.equal(transport.requests.filter(options => options.path === "/queued-v.mp4").length, 1,
      "改写来源后的排队任务不得正式取回");
    const queuedAfter = await activity(opened.env, queuedId);
    assert.equal(queuedAfter.body.links[0].status, "uncertain");
    assert.equal(queuedAfter.body.links[0].errorCode, "not_classified");
    assert.equal("snapshotId" in queuedAfter.body.links[0], false);
    assert.equal((await snapshotEntries(dir)).length, 1, "只发布阻塞视频快照");
    assert.deepEqual(await stageEntries(dir), []);
    assert.equal(openVideos, 0);
    await opened.archive.close();
  }
  {
    let blockerGateResolve;
    const blockerGate = new Promise(resolve => { blockerGateResolve = resolve; });
    const blockerHtml = { ...htmlSpec(SAVED_HTML), holdBefore: blockerGate };
    const transport = transportRoutes({
      "/hold-web": () => blockerHtml,
      "/queued-web": () => htmlSpec(TUTORIAL_HTML),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-rewrite-web-");
    const opened = await openVideoArchive(t, { dir, transport });
    const blockerId = randomUUID();
    const blockerUrl = "https://blog.qatopic.dev/hold-web";
    await sendMessage(opened.env, { id: blockerId, text: "阻塞网页 " + blockerUrl });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/hold-web").length === 1 &&
      transport.responses.length === 1,
    { timeout: 8000, message: "web blocker active" });
    await sleep(60);
    const queuedId = randomUUID();
    const queuedUrl = "https://tutorial.qatopic.dev/queued-web";
    await sendMessage(opened.env, { id: queuedId, text: "等候网页 " + queuedUrl });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/queued-web").length === 1 &&
      (await activity(opened.env, queuedId)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "queued web recognized while active busy" });
    await sleep(80);
    const queuedRecord = path.join(dir, "records", queuedId + ".md");
    const originalQueued = await readFile(queuedRecord, "utf8");
    await writeFile(queuedRecord, originalQueued.replace(queuedUrl, queuedUrl + "\n外部改写，排队结果应作废"), "utf8");
    blockerGateResolve();
    await waitFor(opened.env, blockerId, links => links[0].status === "saved", { timeout: 5000 });
    await waitCondition(() => {
      const db = readDb(dir);
      try {
        const row = db.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=?").get(queuedId);
        return row?.state === "stale" && row.error_code === "source_changed";
      } finally { db.close(); }
    }, { message: "queued web marked stale after source rewrite" });
    assert.equal(transport.requests.filter(options => options.path === "/queued-web").length, 1,
      "改写来源后的排队网页不得正式取回");
    assert.equal(transport.requests.filter(options => options.path === "/img/real.png").length, 1,
      "仅阻塞文章取图一次，作废网页不取图");
    assert.equal((await snapshotEntries(dir)).length, 1);
    assert.equal((await activity(opened.env, queuedId)).body.links[0].status, "uncertain");
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }

  // 2) 等候中的文章与视频关闭：活动任务与排队标识全部回 pending、释放连接与暂存；重启重建双队列并全部保存，已发布副本重启不重下。
  {
    let articlesHoldResolve;
    const articlesHoldGate = new Promise(resolve => { articlesHoldResolve = resolve; });
    let videoHoldResolve;
    const videoHoldGate = new Promise(resolve => { videoHoldResolve = resolve; });
    const video1 = syntheticVideo("T", { size: 2048 });
    const video2 = syntheticVideo("U", { size: 2560 });
    let openHeld = 0;
    const track = spec => () => {
      openHeld++;
      return {
        ...spec,
        onDone: () => { openHeld--; },
        onAbort: () => { openHeld--; }
      };
    };
    const transport = transportRoutes({
      // 两条同类都使用同一暂停闸门：无论识别/入队先后，活动的一篇/一个视频均暂停，避免第二个先完成造成测试竞态。
      "/ca1": track({ ...htmlSpec(SAVED_HTML), holdBefore: articlesHoldGate }),
      "/ca2": track({ ...htmlSpec(SAVED_HTML), holdBefore: articlesHoldGate }),
      "/cv1.mp4": track(videoSpec(video1, { chunkSize: 512, holdAfterBytes: 512, holdGate: videoHoldGate })),
      "/cv2.mp4": track(videoSpec(video2, { chunkSize: 512, holdAfterBytes: 512, holdGate: videoHoldGate })),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-close-both-");
    const first = await openVideoArchive(t, {
      dir, transport, validateVideo: makeFixtureValidator({ t: video1, u: video2 })
    });
    const id = randomUUID();
    await sendMessage(first.env, {
      id,
      text: "关闭双队列 https://blog.qatopic.dev/ca1 https://blog.qatopic.dev/ca2 https://media.qatopic.dev/cv1.mp4 https://media.qatopic.dev/cv2.mp4"
    });
    const baseActivities = () => activity(first.env, id);
    await waitCondition(async () => {
      const current = await baseActivities();
      return current.status === 200 &&
        current.body.links.length === 4 &&
        current.body.links.every(link => link.status === "running") &&
        ["/ca1", "/ca2", "/cv1.mp4", "/cv2.mp4"].every(pathname =>
          transport.requests.filter(options => options.path === pathname).length === 1) &&
        openHeld === 2;
    }, { timeout: 8000, message: "both queues active and queued before close" });
    await first.archive.close();
    articlesHoldResolve();
    videoHoldResolve();
    assert.equal(openHeld, 0, "关闭后活动文章与视频响应均中止/释放");
    assert.deepEqual(await stageEntries(dir), [], "关闭后视频暂存清理");
    assert.equal((await snapshotEntries(dir)).length, 0);
    {
      const db = readDb(dir);
      try {
        const rows = db.prepare("SELECT state, attempt, snapshot_id, error_code FROM archive_jobs WHERE message_id=? ORDER BY link_index").all(id);
        assert.equal(rows.length, 4);
        for (const row of rows) {
          assert.equal(row.state, "pending");
          assert.equal(row.attempt, 1);
          assert.equal(row.snapshot_id, null);
          assert.equal(row.error_code, null);
        }
      } finally { db.close(); }
    }

    const transport2 = transportRoutes({
      "/ca1": () => htmlSpec(SAVED_HTML),
      "/ca2": () => htmlSpec(SAVED_HTML),
      "/cv1.mp4": () => videoSpec(video1),
      "/cv2.mp4": () => videoSpec(video2),
      "/img/real.png": PNG_SPEC
    });
    const restarted = await openVideoArchive(t, {
      dir, transport: transport2, validateVideo: makeFixtureValidator({ t: video1, u: video2 })
    });
    const saved = await waitFor(restarted.env, id, links => links.every(link => link.status === "saved"), { timeout: 8000 });
    assert.equal(saved.links[2].kind, "video");
    assert.equal(saved.links[3].kind, "video");
    const restartedCounts = ["/ca1", "/ca2", "/cv1.mp4", "/cv2.mp4"].map(pathname =>
      transport2.requests.filter(options => options.path === pathname).length);
    for (const count of restartedCounts) assert.ok(count >= 1 && count <= 2, "每个排队项最多识别+取回各一次: " + count);
    assert.equal(restartedCounts.reduce((sum, count) => sum + count, 0), 6,
      "重启后 4 项中 2 项空闲复用（各1次），2 项排队识别+取回（各2次），合计 6 次");
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", saved.links[2].snapshotId, video1.sha256 + ".mp4"
    )), video1.body);
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", saved.links[3].snapshotId, video2.sha256 + ".mp4"
    )), video2.body);
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    await restarted.archive.close();

    const transport3 = transportRoutes({
      "/ca1": () => htmlSpec(SAVED_HTML),
      "/ca2": () => htmlSpec(SAVED_HTML),
      "/cv1.mp4": () => videoSpec(video1),
      "/cv2.mp4": () => videoSpec(video2),
      "/img/real.png": PNG_SPEC
    });
    const reopened = await openVideoArchive(t, {
      dir, transport: transport3, validateVideo: makeFixtureValidator({ t: video1, u: video2 })
    });
    await sleep(100);
    assert.equal(transport3.requests.length, 0, "已发布副本重启后不重新识别或下载");
    assert.equal((await activity(reopened.env, id)).body.links.every(link => link.status === "saved"), true);
    await reopened.archive.close();
  }

  // 3) 识别超时只影响该链接：一条响应头迟迟不返回链接 timeout，同条与后续文章继续保存。
  {
    const transport = transportRoutes({
      "/hang": () => ({ ...htmlSpec(HOME_HTML), delayMs: 600 }),
      "/plain": () => htmlSpec(SAVED_HTML),
      "/img/real.png": PNG_SPEC,
      "/later": () => htmlSpec(HOME_HTML)
    });
    const dir = await tempDir(t, "shiji-qa-r4-recognize-timeout-");
    const opened = await openVideoArchive(t, {
      dir, transport, limits: { ...ARCHIVE_LIMITS, requestTimeoutMs: 250, jobTimeoutMs: 1500 }
    });
    const id = randomUUID();
    await sendMessage(opened.env, {
      id,
      text: "识别超时 https://media.qatopic.dev/hang https://blog.qatopic.dev/plain"
    });
    const plainSaved = await waitFor(opened.env, id, links =>
      links[0].status !== "saved" && links[1].status === "saved", { timeout: 1200 });
    assert.equal(plainSaved.links[1].title, "本地保存文章");
    const laterId = randomUUID();
    await sendMessage(opened.env, { id: laterId, text: "超时后新链接 https://site.qatopic.dev/later" });
    const laterSaved = await waitFor(opened.env, laterId, links => links[0].status === "bookmark", { timeout: 3000 });
    assert.equal(laterSaved.links[0].title, "QA 合成站");
    const settled = await waitFor(opened.env, id, links =>
      links[0].status === "failed" && links[1].status === "saved", { timeout: 3000 });
    assert.equal(settled.links[0].errorCode, "timeout");
    assert.equal(settled.links[0].reason, "网站响应超时。");
    assert.equal(settled.links[0].canRetry, true);
    assert.equal("snapshotId" in settled.links[0], false);
    const laterStill = await activity(opened.env, laterId);
    assert.equal(laterStill.body.links[0].status, "bookmark");
    assert.equal(transport.requests.filter(options => options.path === "/hang").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/plain").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/img/real.png").length, 1);
    assert.equal(transport.requests.filter(options => options.path === "/later").length, 1);
    assert.equal((await snapshotEntries(dir)).length, 1);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }

  // 4) 正式取回时类型变化：视频→网页成功有限重分流，不发布旧视频、不丢任务、不泄漏名额/暂存；后续链接继续。
  {
    const blocker = syntheticVideo("J", { size: 2048 });
    const flipVideo = syntheticVideo("K", { size: 2048 });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let openVideos = 0;
    const held = () => {
      openVideos++;
      return {
        ...videoSpec(blocker, { chunkSize: 512, holdAfterBytes: 512, holdGate: gate }),
        onDone: () => { openVideos--; },
        onAbort: () => { openVideos--; }
      };
    };
    let flipCalls = 0;
    const transport = transportRoutes({
      "/blocker.mp4": held,
      "/flip-once.mp4": () => {
        flipCalls++;
        return flipCalls === 1 ? videoSpec(flipVideo) : htmlSpec(SAVED_HTML);
      },
      "/img/real.png": PNG_SPEC,
      "/after": () => htmlSpec(HOME_HTML)
    });
    const dir = await tempDir(t, "shiji-qa-r4-reroute-once-");
    const baseValidate = makeFixtureValidator({ j: blocker, k: flipVideo });
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const blockerId = randomUUID();
    await sendMessage(opened.env, { id: blockerId, text: "阻塞视频 https://media.qatopic.dev/blocker.mp4" });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/blocker.mp4").length === 1 &&
      (await stageEntries(dir)).length === 1 && openVideos === 1,
    { timeout: 8000, message: "reroute blocker active" });
    const flipId = randomUUID();
    await sendMessage(opened.env, { id: flipId, text: "类型变化 https://media.qatopic.dev/flip-once.mp4" });
    await waitCondition(async () =>
      transport.requests.filter(options => options.path === "/flip-once.mp4").length === 1 &&
      (await activity(opened.env, flipId)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "flip target recognized as queued video" });
    await sleep(60);
    release();
    await waitFor(opened.env, blockerId, links => links[0].status === "saved", { timeout: 5000 });
    const flipSaved = await waitFor(opened.env, flipId, links => links[0].status === "saved", { timeout: 5000 });
    assert.notEqual(flipSaved.links[0].kind, "video");
    const flipMeta = await apiJson(opened.env, "/api/archives/" + flipSaved.links[0].snapshotId);
    assert.equal(flipMeta.status, 200);
    assert.ok(flipMeta.body.blocks.some(block => block.type === "heading"),
      "应重分流为文章并保存网页正文");
    const flipFiles = await readdir(path.join(dir, "archives", "snapshots", flipSaved.links[0].snapshotId));
    assert.equal(flipFiles.some(name => name.endsWith(".mp4")), false, "不得发布旧视频文件");
    assert.equal(flipCalls, 2, "识别 1 次视频 + 正式取回 1 次网页，重分流复用该响应不再请求");
    assert.equal(transport.requests.filter(options => options.path === "/flip-once.mp4").length, 2);
    assert.equal(baseValidate.calls.length, 1, "仅阻塞视频进入完整校验，重分流网页不校验视频");
    assert.deepEqual(await readFile(path.join(
      dir, "archives", "snapshots", flipSaved.links[0].snapshotId, PNG_HASH + ".png"
    )), PNG);
    assert.equal((await snapshotEntries(dir)).length, 2);
    assert.deepEqual(await stageEntries(dir), []);

    const afterId = randomUUID();
    await sendMessage(opened.env, { id: afterId, text: "分流后继续 https://site.qatopic.dev/after" });
    const afterSaved = await waitFor(opened.env, afterId, links => links[0].status === "bookmark");
    assert.equal(afterSaved.links[0].title, "QA 合成站");
    assert.equal(transport.requests.filter(options => options.path === "/after").length, 1);
    await opened.archive.close();
  }

  // 5) 类型反复变化超过 2 次：type_changed 失败，不发布、不丢其他任务、不泄漏名额或暂存，后续链接继续。
  {
    let webBlockerResolve;
    const webBlockerGate = new Promise(resolve => { webBlockerResolve = resolve; });
    let video1Resolve;
    const video1Gate = new Promise(resolve => { video1Resolve = resolve; });
    let video2Resolve;
    const video2Gate = new Promise(resolve => { video2Resolve = resolve; });
    const webBlocker = { ...htmlSpec(SAVED_HTML), holdBefore: webBlockerGate };
    const videoBlocker1 = syntheticVideo("L", { size: 2048 });
    const videoBlocker2 = syntheticVideo("M", { size: 2048 });
    const flipVideo = syntheticVideo("N", { size: 2048 });
    const afterVideo = syntheticVideo("O", { size: 1536 });
    let flipCalls = 0;
    const transport = transportRoutes({
      "/w-hold": () => webBlocker,
      "/v-hold.mp4": () => videoSpec(videoBlocker1, { chunkSize: 512, holdAfterBytes: 512, holdGate: video1Gate }),
      "/v2-hold.mp4": () => videoSpec(videoBlocker2, { chunkSize: 512, holdAfterBytes: 512, holdGate: video2Gate }),
      "/flip-many.mp4": () => {
        flipCalls++;
        return flipCalls % 2 === 1 ? videoSpec(flipVideo) : htmlSpec(SAVED_HTML);
      },
      "/after-bookmark": () => htmlSpec(HOME_HTML),
      "/after-video.mp4": () => videoSpec(afterVideo),
      "/img/real.png": PNG_SPEC
    });
    const dir = await tempDir(t, "shiji-qa-r4-reroute-many-");
    const baseValidate = makeFixtureValidator({
      l: videoBlocker1, m: videoBlocker2, n: flipVideo, o: afterVideo
    });
    const opened = await openVideoArchive(t, { dir, transport, validateVideo: baseValidate });
    const countPath = pathname => transport.requests.filter(options => options.path === pathname).length;

    const webId = randomUUID();
    await sendMessage(opened.env, { id: webId, text: "阻塞文章 https://blog.qatopic.dev/w-hold" });
    await waitCondition(async () =>
      countPath("/w-hold") === 1 && transport.responses.length === 1,
    { timeout: 8000, message: "web blocker active for reroute limit" });
    await sleep(60);
    const video1Id = randomUUID();
    await sendMessage(opened.env, { id: video1Id, text: "阻塞视频1 https://media.qatopic.dev/v-hold.mp4" });
    await waitCondition(async () =>
      countPath("/v-hold.mp4") === 1 && (await stageEntries(dir)).length === 1,
    { timeout: 8000, message: "video blocker 1 active for reroute limit" });
    await sleep(60);
    const flipId = randomUUID();
    await sendMessage(opened.env, { id: flipId, text: "反复变化 https://media.qatopic.dev/flip-many.mp4" });
    await waitCondition(async () =>
      countPath("/flip-many.mp4") === 1 &&
      (await activity(opened.env, flipId)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "flip-many queued in video queue" });

    video1Resolve();
    await waitFor(opened.env, video1Id, links => links[0].status === "saved", { timeout: 5000 });
    await waitCondition(async () => countPath("/flip-many.mp4") === 2,
      { timeout: 8000, message: "flip-many formal video fetch 1 returns web queued behind web blocker" });
    const flipWaitingWeb = await activity(opened.env, flipId);
    assert.equal(flipWaitingWeb.body.links[0].status, "running", "类型变化后任务仍在队列中，不丢任务");

    const video2Id = randomUUID();
    await sendMessage(opened.env, { id: video2Id, text: "阻塞视频2 https://media.qatopic.dev/v2-hold.mp4" });
    await waitCondition(async () =>
      countPath("/v2-hold.mp4") === 1 && (await activity(opened.env, video2Id)).body?.links?.[0]?.status === "running",
    { timeout: 8000, message: "video blocker 2 active while flip waits web queue" });
    await sleep(60);

    webBlockerResolve();
    await waitFor(opened.env, webId, links => links[0].status === "saved", { timeout: 5000 });
    await waitCondition(async () => countPath("/flip-many.mp4") === 3,
      { timeout: 8000, message: "flip-many formal web fetch returns video queued behind video blocker 2" });
    const flipWaitingVideo = await activity(opened.env, flipId);
    assert.equal(flipWaitingVideo.body.links[0].status, "running", "第二次类型变化后任务仍保留并排队");

    video2Resolve();
    await waitFor(opened.env, video2Id, links => links[0].status === "saved", { timeout: 5000 });
    const flipFailed = await waitFor(opened.env, flipId, links => links[0].status === "failed", { timeout: 5000 });
    assert.equal(flipFailed.links[0].errorCode, "type_changed");
    assert.equal(flipFailed.links[0].reason, "链接返回的内容类型反复变化，未保存服务器副本。");
    assert.equal(flipFailed.links[0].canRetry, true);
    assert.equal("snapshotId" in flipFailed.links[0], false);
    assert.equal(flipCalls, 4, "识别 1 次 + 三次正式取回（video/web/video）后超过 2 次重分流上限");
    assert.equal(countPath("/flip-many.mp4"), 4);
    assert.equal(baseValidate.calls.length, 2, "仅两个阻塞视频进入完整校验");
    assert.equal((await snapshotEntries(dir)).length, 3, "仅阻塞文章与两个视频发布快照");
    assert.deepEqual(await stageEntries(dir), [], "type_changed 失败后台清理暂存，不遗留半成品");

    const afterId = randomUUID();
    await sendMessage(opened.env, { id: afterId, text: "失败后网页继续 https://site.qatopic.dev/after-bookmark" });
    const afterBookmark = await waitFor(opened.env, afterId, links => links[0].status === "bookmark");
    assert.equal(afterBookmark.links[0].title, "QA 合成站");
    const afterVideoId = randomUUID();
    await sendMessage(opened.env, { id: afterVideoId, text: "失败后视频继续 https://media.qatopic.dev/after-video.mp4" });
    const afterVideoSaved = await waitFor(opened.env, afterVideoId, links => links[0].status === "saved", { timeout: 5000 });
    assert.equal(afterVideoSaved.links[0].kind, "video");
    assert.equal(baseValidate.calls.length, 3, "后续链接名额未被 type_changed 任务泄漏");
    assert.equal((await snapshotEntries(dir)).length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    await opened.archive.close();
  }
});
