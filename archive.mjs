import { createHash, randomUUID } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { ExtractError } from "./archive-extract.mjs";
import {
  ARCHIVE_LIMITS, ArchiveFetchError, closeRecognition, fetchArticlePage, fetchImageResource, resolveShortLinkUrl
} from "./archive-fetch.mjs";
import { extractMessageLinks } from "./archive-links.mjs";
import { PLATFORM_TARGET_SHORT_SIDE, recognizePlatformLink } from "./archive-platform.mjs";
import { displayUrl, validateUrlSyntax } from "./archive-policy.mjs";
import { openArchiveStore } from "./archive-store.mjs";
import { validateVideoFile } from "./archive-video.mjs";
import { rasterImageType } from "./images.mjs";

const JOB_KIND = "article";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const NOTICE_QUEUE_FAILED = "消息已保存，但后台转存暂时未能排队。";
const NOTICE_ARCHIVE_UNAVAILABLE = "后台转存暂时不可用，请稍后重试。";
const EXTENSIONS = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp"
});
const REASONS = Object.freeze({
  invalid_url: "链接格式无效。",
  unsupported_protocol: "不支持这种链接。",
  credentials_url: "不支持带登录信息的网址。",
  blocked_address: "不是可访问的公网地址。",
  blocked_hostname: "不是可访问的公网地址。",
  dns_failed: "无法解析这个网站。",
  timeout: "网站响应超时。",
  too_many_redirects: "跳转次数过多。",
  too_large: "内容超过保存上限。",
  unsupported_format: "不支持这种内容格式。",
  unsupported_encoding: "不支持这种压缩格式。",
  login_required: "页面要求登录，未保存。",
  no_content: "没有读到正文。",
  network_error: "暂时无法连接这个网站。",
  tls_error: "网站证书校验失败。",
  source_changed: "原消息已更新。",
  superseded: "已有更新的服务器副本。",
  internal_error: "保存时出错，请重试。",
  classification_conflict: "页面特征不一致，暂不确定是书签还是文章。",
  classification_insufficient: "页面信息不足，暂不确定是书签还是文章。",
  extraction_unreliable: "未能可靠提取正文，暂不确定是书签还是文章。",
  not_classified: "尚未判断页面性质，可手动转存或重新判断。",
  video_tool_unavailable: "视频校验工具不可用，未保存服务器副本。",
  video_invalid: "不是可播放的视频文件，未保存服务器副本。",
  video_incomplete: "视频文件不完整或无法解码，未保存服务器副本。",
  video_cover_only: "文件只有封面，不是可播放的视频。",
  video_audio_only: "文件只有音频，没有可播放的画面。",
  video_no_picture: "没有可播放的画面，未保存服务器副本。",
  video_codec_unsupported: "暂不支持这种视频编码，目前只保存 H.264 视频。",
  video_audio_unsupported: "暂不支持这种音频编码，目前只保存 AAC 音轨。",
  video_too_long: "视频时长超过保存上限。",
  video_timeout: "视频校验超时，未保存服务器副本。",
  incomplete_transfer: "下载不完整，未保存服务器副本。",
  storage_full: "存储空间不足，暂时无法保存视频。",
  type_changed: "链接返回的内容类型反复变化，未保存服务器副本。",
  platform_tool_unavailable: "平台下载工具不可用，未保存服务器副本。",
  platform_isolation_unavailable: "网络限制不可用，未下载平台视频。",
  platform_format_unavailable: "没有符合手机播放和原声音轨要求且可用的清晰度。",
  platform_audio_missing: "下载结果缺少原声音轨，未保存服务器副本。",
  platform_invalid_metadata: "平台返回的信息无法识别，未保存服务器副本。",
  platform_metadata_too_large: "平台返回的元数据超过大小上限，未保存服务器副本。",
  platform_invalid_output: "平台下载结果无效，未保存服务器副本。",
  platform_unsupported_target: "链接未指向单个作品，未下载。",
  platform_failed: "平台视频下载失败，未保存服务器副本。",
  douyin_login_required: "抖音未接受当前会话，请更新抖音专用 Cookie 后重试。原链接已保留。",
  douyin_cookies_invalid: "抖音专用 Cookie 文件不可用，请检查文件格式、域名和权限后重试。",
  platform_live_unsupported: "暂不支持归档直播或首播。",
  platform_timeout: "平台视频下载超时，未保存服务器副本。",
  youtube_login_required: "YouTube 要求登录验证，未保存服务器副本；可稍后重试，或配置自己的 YouTube 登录文件。",
  youtube_cookies_invalid: "YouTube 登录文件不可用，未保存服务器副本。"
});

const VIDEO_FILE = /^[0-9a-f]{64}\.mp4$/u;
const MIME_VIDEO = "video/mp4";

function hashText(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function messageContentHash(text, category) {
  return createHash("sha256").update(String(text) + "\0" + String(category), "utf8").digest("hex");
}

function reasonFor(code) {
  if (typeof code === "string") {
    if (code.startsWith("http_") && /^\d{3}$/u.test(code.slice(5))) {
      return `网站返回错误（HTTP ${code.slice(5)}）。`;
    }
    if (Object.hasOwn(REASONS, code)) return REASONS[code];
  }
  return "暂时无法保存。";
}

function staticLinkError(link) {
  if (!link?.url) return link?.error || "invalid_url";
  const checked = validateUrlSyntax(link.raw);
  return checked.ok ? null : checked.code;
}

function sourceMatchesJob(job, link) {
  if (!link || !link.url || typeof link.raw !== "string") return false;
  if (typeof job.url_hash === "string" && job.url_hash) {
    return hashText(link.raw) === job.url_hash;
  }
  return link.raw === job.url || displayUrl(link.url) === job.url;
}

function errorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  if (code.startsWith("http_") && /^\d{3}$/u.test(code.slice(5))) return code;
  if (code && Object.hasOwn(REASONS, code)) return code;
  return "internal_error";
}

function isAbortError(error) {
  return error?.code === "aborted";
}

function raceAbort(promise, signal, isTimedOut) {
  if (signal.aborted) {
    return Promise.reject(new ArchiveFetchError(isTimedOut() ? "timeout" : "aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new ArchiveFetchError(isTimedOut() ? "timeout" : "aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function validBlockLinks(links, textLength) {
  if (!Array.isArray(links) || links.length > 1000) return { ok: false };
  const output = [];
  let previousEnd = 0;
  for (const link of links) {
    if (!link || typeof link !== "object") return { ok: false };
    const { start, end, href } = link;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < previousEnd ||
        start < 0 || end <= start || end > textLength) {
      return { ok: false };
    }
    if (typeof href !== "string" || !href || href.length > 4096) return { ok: false };
    let parsed;
    try {
      parsed = new URL(href);
    } catch {
      return { ok: false };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false };
    if (parsed.username || parsed.password) return { ok: false };
    output.push({ start, end, href });
    previousEnd = end;
  }
  return { ok: true, value: output };
}

function validBlocks(blocks, imageCount) {
  if (!Array.isArray(blocks) || blocks.length > ARCHIVE_LIMITS.maxBlocks) return null;
  const output = [];
  let totalChars = 0;
  for (const block of blocks) {
    if (!block || typeof block !== "object") return null;
    if (block.type === "image") {
      if (!Number.isInteger(block.imageIndex) || block.imageIndex < 0 || block.imageIndex >= imageCount) return null;
      output.push({ type: "image", imageIndex: block.imageIndex });
      continue;
    }
    if (block.type === "table") {
      if (!Array.isArray(block.rows) || block.rows.length < 1 || block.rows.length > 500) return null;
      if (block.caption !== undefined && (typeof block.caption !== "string" || block.caption.length > 500)) return null;
      const rows = [];
      let chars = typeof block.caption === "string" ? block.caption.length : 0;
      for (const row of block.rows) {
        if (!Array.isArray(row) || row.length < 1 || row.length > 50) return null;
        const cells = [];
        for (const cell of row) {
          if (typeof cell !== "string" || cell.length > 10000) return null;
          chars += cell.length;
          cells.push(cell);
        }
        rows.push(cells);
      }
      totalChars += chars;
      if (totalChars > ARCHIVE_LIMITS.maxTextChars) return null;
      let headerRows = 0;
      if (block.headerRows !== undefined) {
        if (!Number.isInteger(block.headerRows) || block.headerRows < 0 || block.headerRows > rows.length) return null;
        headerRows = block.headerRows;
      }
      output.push({
        type: "table",
        rows,
        ...(headerRows ? { headerRows } : {}),
        ...(typeof block.caption === "string" && block.caption ? { caption: block.caption } : {})
      });
      continue;
    }
    if (!["paragraph", "heading", "quote", "list", "code"].includes(block.type)) return null;
    if (typeof block.text !== "string" || !block.text || block.text.length > ARCHIVE_LIMITS.maxTextChars) return null;
    totalChars += block.text.length;
    if (totalChars > ARCHIVE_LIMITS.maxTextChars) return null;
    let links = null;
    if (block.links !== undefined) {
      if (block.type === "code") return null;
      const checked = validBlockLinks(block.links, block.text.length);
      if (!checked.ok) return null;
      if (checked.value.length) links = checked.value;
    }
    if (block.type === "heading") {
      if (!Number.isInteger(block.level) || block.level < 1 || block.level > 6) return null;
      output.push({ type: "heading", level: block.level, text: block.text, ...(links ? { links } : {}) });
    } else if (block.type === "list") {
      if (block.ordered !== undefined && typeof block.ordered !== "boolean") return null;
      output.push({
        type: "list",
        text: block.text,
        ...(block.ordered ? { ordered: true } : {}),
        ...(links ? { links } : {})
      });
    } else {
      output.push({ type: block.type, text: block.text, ...(links ? { links } : {}) });
    }
  }
  return output;
}

function validImages(images) {
  if (!Array.isArray(images) || images.length > ARCHIVE_LIMITS.maxImages) return null;
  const output = [];
  for (const image of images) {
    if (!image || typeof image !== "object") return null;
    const alt = typeof image.alt === "string" ? image.alt.slice(0, 500) : "";
    const caption = typeof image.caption === "string" && image.caption ? image.caption.slice(0, 1000) : "";
    if (image.status === "saved") {
      if (typeof image.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(image.sha256) ||
          typeof image.file !== "string" || !Object.hasOwn(EXTENSIONS, image.type) ||
          image.file !== image.sha256 + "." + EXTENSIONS[image.type] ||
          !Number.isInteger(image.size) || image.size < 1 || image.size > ARCHIVE_LIMITS.maxImageBytes) {
        return null;
      }
      output.push({
        status: "saved", alt, ...(caption ? { caption } : {}),
        type: image.type, size: image.size, sha256: image.sha256, file: image.file
      });
    } else if (image.status === "missing") {
      output.push({
        status: "missing", alt, ...(caption ? { caption } : {}),
        reason: typeof image.reason === "string" ? image.reason : "internal_error"
      });
    } else {
      return null;
    }
  }
  return output;
}

function videoLanguages({ audioLanguage, subtitles }) {
  const fields = {};
  if (typeof audioLanguage === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{1,8}){0,3}$/iu.test(audioLanguage)) {
    fields.audioLanguage = audioLanguage;
  }
  if (Array.isArray(subtitles)) {
    fields.subtitles = [];
    for (const track of subtitles) {
      if (!track || !["zh", "en"].includes(track.lang) || fields.subtitles.some(t => t.lang === track.lang)) continue;
      const vtt = track.vtt;
      if (typeof vtt !== "string" || vtt.length > 1024 * 1024 ||
          !/^\uFEFF?WEBVTT(?:[ \t]|\r?\n)/u.test(vtt) ||
          !/^(?:\d{2,}:)?\d\d:\d\d\.\d{3}[ \t]+-->[ \t]+(?:\d{2,}:)?\d\d:\d\d\.\d{3}/mu.test(vtt) ||
          /^STYLE[ \t]*\r?$/mu.test(vtt) || vtt.includes("\0") ||
          Buffer.byteLength(JSON.stringify(vtt)) > 1536 * 1024) continue;
      fields.subtitles.push({ lang: track.lang, vtt });
    }
  }
  return fields;
}

function validVideoMeta(video) {
  if (!video || typeof video !== "object") return null;
  const { file, sha256, size, durationMs, width, height, hasAudio } = video;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) return null;
  if (typeof file !== "string" || file !== sha256 + ".mp4" || !VIDEO_FILE.test(file)) return null;
  if (!Number.isSafeInteger(size) || size < 1 || size > ARCHIVE_LIMITS.maxVideoBytes) return null;
  if (!Number.isSafeInteger(durationMs) || durationMs < 1) return null;
  if (!Number.isSafeInteger(width) || width < 1 || width > 65535) return null;
  if (!Number.isSafeInteger(height) || height < 1 || height > 65535) return null;
  if (typeof hasAudio !== "boolean") return null;
  if (video.videoCodec !== "h264") return null;
  if (hasAudio ? video.audioCodec !== "aac" : video.audioCodec !== null) return null;
  return {
    file, sha256, size, durationMs, width, height, hasAudio,
    videoCodec: "h264", audioCodec: hasAudio ? "aac" : null,
    ...videoLanguages(video)
  };
}

function parseVideoMeta(serialized) {
  if (typeof serialized !== "string" || !serialized) return null;
  try {
    const parsed = JSON.parse(serialized);
    if (!parsed || typeof parsed !== "object") return null;
    const { size, durationMs, width, height, hasAudio, audioCodec, videoCodec } = parsed;
    if (!Number.isSafeInteger(size) || size < 1 || size > ARCHIVE_LIMITS.maxVideoBytes) return null;
    if (!Number.isSafeInteger(durationMs) || durationMs < 1) return null;
    if (!Number.isSafeInteger(width) || width < 1) return null;
    if (!Number.isSafeInteger(height) || height < 1) return null;
    if (typeof hasAudio !== "boolean") return null;
    if (videoCodec !== undefined && videoCodec !== "h264") return null;
    if (hasAudio ? audioCodec !== "aac" : (audioCodec !== null && audioCodec !== undefined)) return null;
    return {
      size, durationMs, width, height, hasAudio,
      videoCodec: "h264", audioCodec: hasAudio ? "aac" : null
    };
  } catch {
    return null;
  }
}

// Parse a single RFC 9110 byte range. Invalid or multi-range headers are
// ignored (full response); unsatisfiable single ranges report "unsatisfiable".
function parseSingleByteRange(rangeHeader, size) {
  if (typeof rangeHeader !== "string") return { kind: "full" };
  const value = rangeHeader.trim();
  if (!value) return { kind: "full" };
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/iu.exec(value);
  if (!match) return { kind: "full" };
  const [, first, last] = match;
  if (!first && !last) return { kind: "full" };
  if (!Number.isSafeInteger(size) || size < 1) return { kind: "unsatisfiable" };
  if (!first) {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    const start = Math.max(0, size - suffix);
    return { kind: "range", start, end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start)) return { kind: "unsatisfiable" };
  if (start >= size) return { kind: "unsatisfiable" };
  if (!last) return { kind: "range", start, end: size - 1 };
  const endRaw = Number(last);
  if (!Number.isSafeInteger(endRaw)) {
    return { kind: "range", start, end: size - 1 };
  }
  if (endRaw < start) return { kind: "full" };
  return { kind: "range", start, end: Math.min(endRaw, size - 1) };
}

// Compute how many bytes a video may write without invading the free-space
// reserve or the archive quota. The returned limits are absolute totals for
// this staged file; callers must subtract cumulative bytes as chunks arrive.
export function videoStorageBudget({
  freeBytes, usageBytes, minFreeBytes, maxArchiveBytes, declaredBytes
}) {
  const required = Number.isFinite(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0;
  const freeSlack = Number.isFinite(freeBytes) ? freeBytes - minFreeBytes : Number.POSITIVE_INFINITY;
  const archiveSlack = Number.isFinite(maxArchiveBytes) ? maxArchiveBytes - usageBytes : Number.POSITIVE_INFINITY;
  if (freeSlack <= 0 || archiveSlack <= 0) return null;
  if (required > freeSlack || required > archiveSlack) return null;
  return { freeSlack, archiveSlack, required };
}

async function inspectPlatformOutput(stagingPath, file) {
  if (typeof file !== "string" || !file || file.includes("\0")) {
    throw new ArchiveFetchError("platform_invalid_output");
  }
  const root = path.resolve(stagingPath);
  const candidate = path.isAbsolute(file) ? path.resolve(file) : path.resolve(root, file);
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ArchiveFetchError("platform_invalid_output");
  }
  const info = await lstat(candidate).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size < 1) {
    throw new ArchiveFetchError("platform_invalid_output");
  }
  const realRoot = await realpath(root).catch(() => null);
  const realCandidate = await realpath(candidate).catch(() => null);
  if (!realRoot || !realCandidate || realCandidate !== path.join(realRoot, relative)) {
    throw new ArchiveFetchError("platform_invalid_output");
  }
  return { candidate, relative, size: info.size };
}

async function hashStagedFile(filePath, maxBytes) {
  const handle = await open(filePath, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw new ArchiveFetchError("too_large");
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (total < 1) throw new ArchiveFetchError("platform_invalid_output");
    return { sha256: hash.digest("hex"), size: total };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function openArchive({
  vault,
  vaultRoot,
  limits = ARCHIVE_LIMITS,
  fetchArticle = fetchArticlePage,
  fetchImage = fetchImageResource,
  ffmpegPath = process.env.JOURNAL_FFMPEG || "ffmpeg",
  validateVideo = validateVideoFile,
  freeDiskBytes = null,
  platformAdapter = null,
  resolveShortLink = resolveShortLinkUrl,
  now = () => new Date()
} = {}) {
  let store = null;
  let initPromise = null;
  let initError = null;
  let closing = false;
  const activeControllers = new Set();
  const activeTasks = new Set();
  const maxConcurrentJobs = Math.max(1, Number.isFinite(limits.maxConcurrentJobs) ? limits.maxConcurrentJobs : 3);
  const requestTimeoutMs = Number.isFinite(limits.requestTimeoutMs) && limits.requestTimeoutMs > 0
    ? limits.requestTimeoutMs : ARCHIVE_LIMITS.requestTimeoutMs;
  const jobTimeoutMs = Number.isFinite(limits.jobTimeoutMs) && limits.jobTimeoutMs > 0
    ? limits.jobTimeoutMs : ARCHIVE_LIMITS.jobTimeoutMs;
  const videoJobTimeoutMs = Number.isFinite(limits.videoJobTimeoutMs) && limits.videoJobTimeoutMs > 0
    ? limits.videoJobTimeoutMs : jobTimeoutMs;
  const maxArchiveDiskBytes = Number.isFinite(limits.maxArchiveDiskBytes)
    ? limits.maxArchiveDiskBytes : Number.POSITIVE_INFINITY;
  const minFreeDiskBytes = Number.isFinite(limits.minFreeDiskBytes) ? limits.minFreeDiskBytes : 0;
  const maxVideoBytes = Number.isFinite(limits.maxVideoBytes)
    ? limits.maxVideoBytes : ARCHIVE_LIMITS.maxVideoBytes;
  const maxVideoDurationMs = Number.isFinite(limits.maxVideoDurationMs)
    ? limits.maxVideoDurationMs : ARCHIVE_LIMITS.maxVideoDurationMs;
  const maxPlatformTrackBytes = Number.isFinite(limits.maxPlatformTrackBytes)
    ? limits.maxPlatformTrackBytes : ARCHIVE_LIMITS.maxPlatformTrackBytes;
  const maxPlatformMergePeakBytes = Number.isFinite(limits.maxPlatformMergePeakBytes)
    ? limits.maxPlatformMergePeakBytes : ARCHIVE_LIMITS.maxPlatformMergePeakBytes;
  const webQueue = [];
  const videoQueue = [];
  const rerouteCounts = new Map();
  const MAX_TYPE_REROUTES = 2;
  let recognitionActive = 0;
  let webActive = 0;
  let videoActive = 0;
  let pumpScheduled = false;

  const nowIso = () => now().toISOString();

  async function consumeOutbox(messageId) {
    try {
      await vault.consumeArchiveOutbox?.(messageId);
    } catch {}
  }

  async function readCurrentRecord(messageId) {
    try {
      return await vault.readRecord(messageId);
    } catch {
      return null;
    }
  }

  function buildIntents(links) {
    return links.filter(link => !staticLinkError(link)).map(link => ({
      linkIndex: link.linkIndex,
      jobKind: JOB_KIND,
      url: link.raw,
      displayUrl: displayUrl(link.url)
    }));
  }

  async function recoverOutbox(activeStore) {
    if (typeof vault.listArchiveOutbox !== "function") return 0;
    let entries;
    try {
      entries = await vault.listArchiveOutbox();
    } catch {
      return 0;
    }
    let createdTotal = 0;
    for (const entry of entries) {
      try {
        const current = await readCurrentRecord(entry.messageId);
        const matches = Boolean(current) &&
          current.row.created_at === entry.createdAt &&
          messageContentHash(current.row.text, current.row.category) === entry.textHash;
        if (!matches) {
          await consumeOutbox(entry.messageId);
          continue;
        }
        const owner = activeStore.getMessageOwner(entry.messageId);
        const scope = owner?.scope || "local-owner";
        const links = extractMessageLinks(current.row.text);
        if (!links.length) {
          await consumeOutbox(entry.messageId);
          continue;
        }
        const result = activeStore.recordIntents({
          scope,
          messageId: entry.messageId,
          revision: current.revision,
          createdAt: current.row.created_at,
          now: nowIso(),
          intents: buildIntents(links)
        });
        if (result.ok) {
          createdTotal += result.created;
          await consumeOutbox(entry.messageId);
        }
      } catch {}
    }
    return createdTotal;
  }

  function ensureStore() {
    if (closing) return Promise.reject(Object.assign(new Error("closed"), { code: "ARCHIVE_STORE_CLOSED" }));
    if (store) return Promise.resolve(store);
    if (!initPromise) {
      initPromise = (async () => {
        try {
          const opened = await openArchiveStore(vaultRoot);
          let recovered = 0;
          try {
            await opened.cleanStaging();
            await opened.pruneSnapshots(opened.listPublicationSnapshotIds());
            opened.recoverInterrupted(nowIso());
            recovered = await recoverOutbox(opened);
          } catch (error) {
            opened.close();
            throw error;
          }
          store = opened;
          initError = null;
          if (recovered > 0) schedulePump();
          return store;
        } catch (error) {
          initError = error;
          throw error;
        } finally {
          initPromise = null;
        }
      })();
    }
    return initPromise;
  }

  function schedulePump() {
    if (closing || pumpScheduled) return;
    pumpScheduled = true;
    setImmediate(() => {
      pumpScheduled = false;
      if (!closing) pump();
    });
  }

  function pump() {
    if (closing || !store) return;
    scheduleNext("web");
    scheduleNext("video");
    while (!closing && recognitionActive < maxConcurrentJobs) {
      const job = store.claimNextJob(nowIso());
      if (!job) break;
      recognitionActive++;
      const task = runRecognition(job)
        .catch(error => {
          console.error("journal_archive_job_error", job.id, error?.code ?? error?.name ?? "unknown");
        })
        .finally(() => {
          activeTasks.delete(task);
          recognitionActive = Math.max(0, recognitionActive - 1);
          pump();
        });
      activeTasks.add(task);
    }
  }

  function launchWeb(job, recognition, deadline) {
    if (closing || !store) {
      closeRecognition(recognition);
      return false;
    }
    if (webActive >= 1) return false;
    webActive++;
    const task = runQueuedJob("web", job, recognition, deadline)
      .catch(error => {
        console.error("journal_archive_job_error", job.id, error?.code ?? error?.name ?? "unknown");
      })
      .finally(() => {
        activeTasks.delete(task);
        webActive = Math.max(0, webActive - 1);
        scheduleNext("web");
        pump();
      });
    activeTasks.add(task);
    return true;
  }

  function launchVideo(job, recognition, deadline, target = null) {
    if (closing || !store) {
      closeRecognition(recognition);
      return false;
    }
    if (videoActive >= 1) return false;
    videoActive++;
    const task = runQueuedJob("video", job, recognition, deadline, target)
      .catch(error => {
        console.error("journal_archive_job_error", job.id, error?.code ?? error?.name ?? "unknown");
      })
      .finally(() => {
        activeTasks.delete(task);
        videoActive = Math.max(0, videoActive - 1);
        scheduleNext("video");
        pump();
      });
    activeTasks.add(task);
    return true;
  }

  function scheduleNext(type) {
    if (closing || !store) return;
    const queue = type === "web" ? webQueue : videoQueue;
    const isActive = () => (type === "web" ? webActive : videoActive) >= 1;
    while (!isActive() && queue.length) {
      const entry = queue.shift();
      const job = store.getJobById(entry.id);
      if (!job || job.state !== "running" || job.attempt !== entry.attempt) continue;
      const started = type === "web"
        ? launchWeb(job, null, entry.deadline)
        : launchVideo(job, null, entry.deadline, entry.target ?? null);
      if (!started) {
        queue.unshift(entry);
        break;
      }
    }
  }

  function enqueuePlatform(job, target, deadline) {
    if (closing || !store) throw new ArchiveFetchError("aborted");
    if (videoActive >= 1) {
      videoQueue.push({ id: job.id, attempt: job.attempt, deadline, target });
      return;
    }
    if (!launchVideo(job, null, deadline, target)) {
      videoQueue.push({ id: job.id, attempt: job.attempt, deadline, target });
    }
  }

  function routeToQueue(type, job, handle, deadline) {
    if (closing) {
      closeRecognition(handle);
      throw new ArchiveFetchError("aborted");
    }
    if (type === "web") {
      if (webActive >= 1) {
        closeRecognition(handle);
        webQueue.push({ id: job.id, attempt: job.attempt, deadline });
        return;
      }
      if (!launchWeb(job, handle, deadline)) {
        closeRecognition(handle);
        webQueue.push({ id: job.id, attempt: job.attempt, deadline });
      }
      return;
    }
    if (videoActive >= 1) {
      closeRecognition(handle);
      videoQueue.push({ id: job.id, attempt: job.attempt, deadline });
      return;
    }
    if (!launchVideo(job, handle, deadline)) {
      closeRecognition(handle);
      videoQueue.push({ id: job.id, attempt: job.attempt, deadline });
    }
  }

  function resetQueuedEntries() {
    for (const queue of [webQueue, videoQueue]) {
      while (queue.length) {
        const entry = queue.shift();
        try {
          store?.resetJobPending({ id: entry.id, attempt: entry.attempt, now: nowIso() });
        } catch {}
      }
    }
  }

  function createRun(deadline) {
    const controller = new AbortController();
    activeControllers.add(controller);
    let timedOut = false;
    let timer = null;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.max(1, deadline - Date.now()));
    };
    arm();
    return {
      controller,
      signal: controller.signal,
      deadline,
      isTimedOut: () => timedOut,
      remaining: () => Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now())),
      cleanup() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        activeControllers.delete(controller);
      }
    };
  }

  const videoStorageError = error => {
    if (error instanceof ArchiveFetchError) return error;
    const code = typeof error?.code === "string" ? error.code : "";
    if (code === "ENOSPC" || code === "EDQUOT" || code === "ARCHIVE_STORAGE_FULL") {
      return new ArchiveFetchError("storage_full");
    }
    return error;
  };

  function createVideoContext(job, run) {
    let stagingPath = null;
    const cleanup = async () => {
      if (stagingPath) {
        const target = stagingPath;
        stagingPath = null;
        await store?.removeStagingDir(target).catch(() => {});
      }
    };
    const video = {
      async acquire() {
        if (closing || run.signal.aborted) throw new ArchiveFetchError("aborted");
      },
      async openStaging({ declaredBytes } = {}) {
        if (closing) throw new ArchiveFetchError("aborted");
        let free = null;
        try {
          free = typeof freeDiskBytes === "function" ? await freeDiskBytes() : await store.freeDiskBytes();
        } catch {}
        let usage = 0;
        try { usage = await store.archiveUsageBytes(); } catch {}
        const budget = videoStorageBudget({
          freeBytes: free,
          usageBytes: usage,
          minFreeBytes: minFreeDiskBytes,
          maxArchiveBytes: maxArchiveDiskBytes,
          declaredBytes
        });
        if (!budget) throw new ArchiveFetchError("storage_full");
        let directory = null;
        let writer = null;
        try {
          directory = await store.createStagingDir(job.id, job.attempt);
          stagingPath = directory;
          writer = await store.openStagingVideoFile(directory);
        } catch (error) {
          if (directory) await store.removeStagingDir(directory).catch(() => {});
          stagingPath = null;
          throw videoStorageError(error);
        }
        let written = 0;
        return {
          async write(chunk) {
            const next = written + chunk.length;
            if (next > budget.freeSlack || next > budget.archiveSlack) {
              throw new ArchiveFetchError("storage_full");
            }
            try {
              await writer.write(chunk);
            } catch (error) {
              throw videoStorageError(error);
            }
            written = next;
          },
          async finish(sha256) {
            try {
              await writer.finish();
              return await store.finalizeStagingVideo(directory, sha256);
            } catch (error) {
              throw videoStorageError(error);
            }
          },
          async abort() {
            try { await writer.abort(); } catch {}
          }
        };
      },
      async openPlatform() {
        if (closing) throw new ArchiveFetchError("aborted");
        let free = null;
        try {
          free = typeof freeDiskBytes === "function" ? await freeDiskBytes() : await store.freeDiskBytes();
        } catch {}
        let usage = 0;
        try { usage = await store.archiveUsageBytes(); } catch {}
        const budget = videoStorageBudget({
          freeBytes: free,
          usageBytes: usage,
          minFreeBytes: minFreeDiskBytes,
          maxArchiveBytes: maxArchiveDiskBytes,
          declaredBytes: 0
        });
        if (!budget) throw new ArchiveFetchError("storage_full");
        let directory = null;
        try {
          directory = await store.createStagingDir(job.id, job.attempt);
          stagingPath = directory;
        } catch (error) {
          if (directory) await store.removeStagingDir(directory).catch(() => {});
          stagingPath = null;
          throw videoStorageError(error);
        }
        const peakLimit = Math.max(1, Math.min(maxPlatformMergePeakBytes, budget.freeSlack, budget.archiveSlack));
        const byteLimit = Math.max(1, Math.min(maxVideoBytes, peakLimit));
        const trackLimit = Math.max(1, Math.min(maxPlatformTrackBytes, peakLimit));
        return { stagingPath: directory, byteLimit, trackLimit, peakLimit };
      }
    };
    return {
      run,
      get stagingPath() {
        return stagingPath;
      },
      set stagingPath(value) {
        stagingPath = value;
      },
      video,
      cleanup
    };
  }

  function skipPublished(job) {
    const publication = store.getPublicationByKey(jobKey(job));
    if (publication && job.attempt <= publication.attempt) {
      store.markJobDone({
        id: job.id, attempt: job.attempt, snapshotId: publication.snapshot_id, now: nowIso()
      });
      return true;
    }
    const bookmark = store.getBookmarkByKey(jobKey(job));
    if (bookmark && job.attempt <= bookmark.attempt && (!publication || bookmark.attempt >= publication.attempt)) {
      store.markJobDone({
        id: job.id, attempt: job.attempt, snapshotId: bookmark.bookmark_id, now: nowIso()
      });
      return true;
    }
    return false;
  }

  async function routeRecognition(job, handle) {
    rerouteCounts.delete(job.id);
    const deadline = Date.now() + (handle.type === "video" ? videoJobTimeoutMs : jobTimeoutMs);
    try {
      routeToQueue(handle.type, job, handle, deadline);
    } catch (error) {
      closeRecognition(handle);
      throw error;
    }
  }

  async function handleReroute(job, fromType, handle, run) {
    const nextType = handle.type === "web" ? "web" : handle.type === "video" ? "video" : null;
    if (!nextType || nextType === fromType) {
      closeRecognition(handle);
      throw new ArchiveFetchError("internal_error");
    }
    const key = job.id;
    const tracked = rerouteCounts.get(key);
    const count = tracked && tracked.attempt === job.attempt ? tracked.count + 1 : 1;
    if (count > MAX_TYPE_REROUTES) {
      rerouteCounts.delete(key);
      closeRecognition(handle);
      throw new ArchiveFetchError("type_changed");
    }
    rerouteCounts.set(key, { attempt: job.attempt, count });
    const latest = await sourceForJob(job);
    if (!latest) {
      rerouteCounts.delete(key);
      closeRecognition(handle);
      store.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
      return;
    }
    if (run.isTimedOut()) {
      closeRecognition(handle);
      throw new ArchiveFetchError("timeout");
    }
    if (closing) {
      closeRecognition(handle);
      throw new ArchiveFetchError("aborted");
    }
    const deadline = Date.now() + (nextType === "video" ? videoJobTimeoutMs : jobTimeoutMs);
    try {
      routeToQueue(nextType, job, handle, deadline);
    } catch (error) {
      closeRecognition(handle);
      throw error;
    }
  }

  async function sourceForJob(job) {
    const owner = store.getMessageOwner(job.message_id);
    if (owner && owner.scope !== job.scope) return null;
    const current = await readCurrentRecord(job.message_id);
    if (!current || current.revision !== job.revision) return null;
    const links = extractMessageLinks(current.row.text);
    const link = links.find(item => item.linkIndex === job.link_index);
    if (!link || !sourceMatchesJob(job, link)) return null;
    return { current, links, link };
  }

  function jobKey(job) {
    return {
      scope: job.scope, messageId: job.message_id, revision: job.revision,
      linkIndex: job.link_index, jobKind: job.job_kind
    };
  }

  async function recognizePlatform(source, run) {
    const direct = recognizePlatformLink(source.link.raw);
    if (!direct) return null;
    if (direct.kind === "work") {
      return { platform: direct.platform, workId: direct.workId, canonicalUrl: direct.canonicalUrl };
    }
    const timeoutMs = Math.max(1, Math.min(requestTimeoutMs, run.remaining()));
    let resolved;
    try {
      resolved = await raceAbort(
        Promise.resolve().then(() => resolveShortLink(direct.canonicalUrl, {
          limits, signal: run.signal, timeoutMs
        })),
        run.signal,
        () => run.isTimedOut()
      );
    } catch (error) {
      if (error instanceof ArchiveFetchError) throw error;
      if (typeof error?.code === "string" && Object.hasOwn(REASONS, error.code)) throw error;
      throw new ArchiveFetchError("platform_failed");
    }
    const finalRaw = typeof resolved === "string" ? resolved
      : typeof resolved?.finalUrl === "string" ? resolved.finalUrl : "";
    const finalLink = recognizePlatformLink(finalRaw);
    if (!finalLink || finalLink.kind !== "work" || finalLink.platform !== direct.platform) {
      throw new ArchiveFetchError("platform_unsupported_target");
    }
    return { platform: finalLink.platform, workId: finalLink.workId, canonicalUrl: finalLink.canonicalUrl };
  }

  async function runPlatformDownload(job, source, target, run, ctx, deadline) {
    if (!platformAdapter || typeof platformAdapter.download !== "function") {
      throw new ArchiveFetchError("platform_tool_unavailable");
    }
    const staging = await ctx.video.openPlatform();
    let adapterResult;
    try {
      adapterResult = await raceAbort(
        Promise.resolve().then(() => platformAdapter.download({
          jobId: job.id,
          attempt: job.attempt,
          url: target.canonicalUrl,
          originalUrl: source.link.raw,
          platform: target.platform,
          workId: target.workId,
          quality: { targetShortSide: PLATFORM_TARGET_SHORT_SIDE },
          byteLimit: staging.byteLimit,
          trackLimit: staging.trackLimit,
          peakLimit: staging.peakLimit,
          limits: {
            maxVideoBytes, maxVideoDurationMs,
            maxPlatformTrackBytes, maxPlatformMergePeakBytes
          },
          deadline,
          signal: run.signal,
          stagingDir: staging.stagingPath
        })),
        run.signal,
        () => run.isTimedOut()
      );
    } catch (error) {
      if (error instanceof ArchiveFetchError) throw error;
      if (typeof error?.code === "string" && Object.hasOwn(REASONS, error.code)) throw error;
      throw new ArchiveFetchError("platform_failed");
    }
    if (closing) throw new ArchiveFetchError("aborted");
    if (adapterResult && (adapterResult.status === "failed" || adapterResult.kind === "failed" || adapterResult.ok === false)) {
      const rawReason = typeof adapterResult.reason === "string" ? adapterResult.reason
        : typeof adapterResult.code === "string" ? adapterResult.code : "platform_failed";
      const reason = rawReason === "aborted" ? "aborted"
        : rawReason === "timeout" ? "platform_timeout"
        : Object.hasOwn(REASONS, rawReason) ? rawReason : "platform_failed";
      throw new ArchiveFetchError(reason);
    }
    const staged = adapterResult;
    if (!staged || typeof staged !== "object" ||
        (staged.status !== "staged" && staged.kind !== "staged" && staged.ok !== true)) {
      throw new ArchiveFetchError("platform_failed");
    }
    const inspected = await inspectPlatformOutput(staging.stagingPath, staged.file ?? staged.filePath);
    if (inspected.size > maxVideoBytes) throw new ArchiveFetchError("too_large");
    if (inspected.size > staging.byteLimit) throw new ArchiveFetchError("storage_full");
    const digest = await hashStagedFile(inspected.candidate, Math.min(maxVideoBytes, staging.byteLimit));
    if (digest.size !== inspected.size) throw new ArchiveFetchError("platform_invalid_output");
    const metadata = staged.metadata && typeof staged.metadata === "object" ? staged.metadata : {};
    const title = typeof metadata.title === "string" && metadata.title.trim()
      ? metadata.title.trim().slice(0, 300) : "";
    const storedFile = await store.adoptStagingVideo(staging.stagingPath, inspected.relative, digest.sha256)
      .catch(error => {
        if (error?.name === "ArchiveStoreError") throw new ArchiveFetchError("platform_invalid_output");
        throw error;
      });
    return {
      kind: "video",
      sourceUrl: displayUrl(source.link.raw),
      title: title || source.link.url.hostname || "视频",
      file: storedFile,
      sha256: digest.sha256,
      size: digest.size,
      expectAudio: metadata.expectAudio === true,
      audioLanguage: metadata.audioLanguage,
      subtitles: metadata.subtitles
    };
  }

  async function runRecognition(job) {
    let run = null;
    let ctx = null;
    let ownedHandle = null;
    try {
      if (skipPublished(job)) return;
      const source = await sourceForJob(job);
      if (!source) {
        store.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
        return;
      }
      if (closing) throw new ArchiveFetchError("aborted");
      run = createRun(Date.now() + jobTimeoutMs);
      ctx = createVideoContext(job, run);
      const platformTarget = await recognizePlatform(source, run);
      if (platformTarget) {
        if (closing) throw new ArchiveFetchError("aborted");
        enqueuePlatform(job, platformTarget, Date.now() + videoJobTimeoutMs);
        return;
      }
      const forceArticle = job.manual_article === 1;
      const timeoutMs = Math.max(1, Math.min(requestTimeoutMs, run.remaining()));
      const result = await raceAbort(
        fetchArticle(source.link.raw, {
          limits, signal: run.signal, timeoutMs, forceArticle, archivePhase: "recognize"
        }),
        run.signal,
        () => run.isTimedOut()
      );
      if (result?.archiveRecognition) {
        ownedHandle = result;
        if (closing) throw new ArchiveFetchError("aborted");
        await routeRecognition(job, ownedHandle);
        ownedHandle = null;
        return;
      }
      await finalizeResult(job, source, result, ctx);
    } catch (error) {
      if (ownedHandle) {
        closeRecognition(ownedHandle);
        ownedHandle = null;
      }
      await ctx?.cleanup().catch(() => {});
      if (closing && !run?.isTimedOut()) {
        try {
          store?.resetJobPending({ id: job.id, attempt: job.attempt, now: nowIso() });
        } catch {}
        return;
      }
      const code = run?.isTimedOut() ? "timeout" : errorCode(error);
      console.error("journal_archive_job_error", job.id, code);
      try {
        store?.markJobFailed({ id: job.id, attempt: job.attempt, code, now: nowIso() });
      } catch {}
    } finally {
      if (ownedHandle) closeRecognition(ownedHandle);
      run?.cleanup();
      await ctx?.cleanup().catch(() => {});
    }
  }

  async function runQueuedJob(type, job, recognition, deadline, platformTarget = null) {
    let run = null;
    let ctx = null;
    let ownedHandle = recognition;
    let rerouted = false;
    const platformJob = type === "video" && !ownedHandle && Boolean(platformTarget);
    try {
      const latestJob = store.getJobById(job.id);
      if (!latestJob || latestJob.state !== "running" || latestJob.attempt !== job.attempt) {
        closeRecognition(ownedHandle);
        ownedHandle = null;
        return;
      }
      const current = { ...job, ...latestJob };
      if (skipPublished(current)) {
        closeRecognition(ownedHandle);
        ownedHandle = null;
        return;
      }
      const source = await sourceForJob(current);
      if (!source) {
        closeRecognition(ownedHandle);
        ownedHandle = null;
        store.markJobStale({ id: current.id, attempt: current.attempt, code: "source_changed", now: nowIso() });
        return;
      }
      if (closing) throw new ArchiveFetchError("aborted");
      if (Date.now() >= deadline) throw new ArchiveFetchError("timeout");
      run = createRun(deadline);
      ctx = createVideoContext(current, run);
      if (platformJob) {
        const platformResult = await runPlatformDownload(current, source, platformTarget, run, ctx, deadline);
        await finalizeResult(current, source, platformResult, ctx);
        return;
      }
      const forceArticle = current.manual_article === 1;
      const timeoutMs = Math.max(1, Math.min(requestTimeoutMs, run.remaining()));
      const options = {
        limits,
        signal: run.signal,
        timeoutMs,
        forceArticle,
        archivePhase: ownedHandle ? type : (type === "web" ? "web-fetch" : "video-fetch")
      };
      if (ownedHandle) options.recognition = ownedHandle;
      if (type === "video") options.video = ctx.video;
      let result;
      try {
        result = await raceAbort(
          fetchArticle(source.link.raw, options),
          run.signal,
          () => run.isTimedOut()
        );
      } catch (error) {
        if (ownedHandle) {
          closeRecognition(ownedHandle);
          ownedHandle = null;
        }
        throw error;
      }
      if (ownedHandle && result !== ownedHandle) {
        closeRecognition(ownedHandle);
        ownedHandle = null;
      }
      if (result?.archiveRecognition) {
        if (!ownedHandle) ownedHandle = result;
        if (closing) throw new ArchiveFetchError("aborted");
        rerouted = true;
        await handleReroute(current, type, ownedHandle, run);
        ownedHandle = null;
        return;
      }
      await finalizeResult(current, source, result, ctx);
    } catch (error) {
      if (ownedHandle) {
        closeRecognition(ownedHandle);
        ownedHandle = null;
      }
      await ctx?.cleanup().catch(() => {});
      if (closing && !run?.isTimedOut()) {
        try {
          store?.resetJobPending({ id: job.id, attempt: job.attempt, now: nowIso() });
        } catch {}
        return;
      }
      const timedOut = run?.isTimedOut() === true || (platformJob && error?.code === "timeout");
      const code = timedOut ? (platformJob ? "platform_timeout" : "timeout") : errorCode(error);
      console.error("journal_archive_job_error", job.id, code);
      try {
        store?.markJobFailed({ id: job.id, attempt: job.attempt, code, now: nowIso() });
      } catch {}
    } finally {
      if (ownedHandle) closeRecognition(ownedHandle);
      if (!rerouted) rerouteCounts.delete(job.id);
      run?.cleanup();
      await ctx?.cleanup().catch(() => {});
    }
  }

  async function finalizeResult(job, source, result, ctx) {
    const { run } = ctx;
      if (result && result.kind === "uncertain") {
        const latest = await sourceForJob(job);
        if (!latest) {
          store.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
          return;
        }
        const reasonCode = Object.hasOwn(REASONS, result.reasonCode) ? result.reasonCode : "classification_insufficient";
        store.markJobUncertain({
          id: job.id, attempt: job.attempt, code: reasonCode, now: nowIso()
        });
        return;
      }

      if (result && result.kind === "video") {
        if (!ctx.stagingPath) throw new ArchiveFetchError("internal_error");
        if (typeof result.file !== "string" || !VIDEO_FILE.test(result.file) ||
            typeof result.sha256 !== "string" || result.file !== result.sha256 + ".mp4" ||
            !Number.isSafeInteger(result.size) || result.size < 1) {
          throw new ArchiveFetchError("internal_error");
        }
        if (result.size > maxVideoBytes) throw new ArchiveFetchError("too_large");
        const filePath = path.join(ctx.stagingPath, result.file);
        const fileInfo = await lstat(filePath).catch(() => null);
        if (!fileInfo?.isFile() || fileInfo.isSymbolicLink() || fileInfo.size !== result.size) {
          throw new ArchiveFetchError("internal_error");
        }
        const probe = await raceAbort(
          Promise.resolve().then(() => validateVideo(filePath, {
            ffmpegPath, limits, signal: run.signal
          })),
          run.signal,
          () => run.isTimedOut()
        );
        if (!probe || typeof probe !== "object") throw new ArchiveFetchError("video_invalid");
        if (result.expectAudio === true && probe.hasAudio !== true) {
          throw new ArchiveFetchError("platform_audio_missing");
        }
        if (closing) throw new ArchiveFetchError("aborted");
        const latest = await sourceForJob(job);
        if (!latest) {
          await ctx.cleanup();
          store.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
          return;
        }
        const snapshotId = randomUUID();
        const savedAt = nowIso();
        const title = String(result.title ?? "").slice(0, 300) || latest.link.url.hostname || "视频";
        const sourceUrl = displayUrl(result.sourceUrl ?? latest.link.raw);
        const videoMeta = validVideoMeta({
          audioLanguage: result.audioLanguage,
          subtitles: result.subtitles,
          file: result.file,
          sha256: result.sha256,
          size: result.size,
          durationMs: probe.durationMs,
          width: probe.width,
          height: probe.height,
          hasAudio: probe.hasAudio,
          videoCodec: probe.videoCodec ?? "h264",
          audioCodec: probe.hasAudio ? (probe.audioCodec ?? "aac") : null
        });
        if (!videoMeta) throw new ArchiveFetchError("video_invalid");
        const manifest = {
          version: 1,
          kind: "video",
          id: snapshotId,
          savedAt,
          title,
          sourceUrl,
          source: {
            scope: job.scope,
            messageId: job.message_id,
            revision: job.revision,
            linkIndex: job.link_index,
            jobKind: job.job_kind,
            urlHash: hashText(latest.link.raw)
          },
          video: videoMeta
        };
        await store.writeStagingFile(ctx.stagingPath, "manifest.json", Buffer.from(JSON.stringify(manifest), "utf8"));
        if (closing) throw new ArchiveFetchError("aborted");
        const published = await store.publishStagedSnapshot({
          stagingPath: ctx.stagingPath,
          snapshotId,
          jobId: job.id,
          attempt: job.attempt,
          state: "saved",
          title,
          missingImages: 0,
          imageCount: 0,
          publishedAt: savedAt,
          now: nowIso(),
          kind: "video",
          videoMeta: {
            size: videoMeta.size,
            durationMs: videoMeta.durationMs,
            width: videoMeta.width,
            height: videoMeta.height,
            hasAudio: videoMeta.hasAudio,
            videoCodec: "h264",
            audioCodec: videoMeta.audioCodec
          }
        });
        ctx.stagingPath = null;
        if (!published.ok) {
          console.error("journal_archive_publish_skipped", job.id, published.reason);
          try {
            store.markJobStale({
              id: job.id, attempt: job.attempt,
              code: published.reason === "superseded" ? "superseded" : "source_changed",
              now: nowIso()
            });
          } catch {}
        }
        return;
      }

      if (result && result.kind === "bookmark") {
        const latest = await sourceForJob(job);
        if (!latest) {
          store.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
          return;
        }
        const title = String(result.title ?? "").slice(0, 300) || source.link.url.hostname || "未命名入口";
        const description = String(result.description ?? "").slice(0, 500);
        const siteName = String(result.siteName ?? "").slice(0, 200) || source.link.url.hostname;
        const published = store.publishBookmark({
          attempt: job.attempt,
          bookmarkId: randomUUID(),
          title,
          description,
          siteName,
          sourceUrl: displayUrl(result.sourceUrl ?? source.link.raw),
          urlHash: hashText(latest.link.raw),
          jobId: job.id,
          now: nowIso()
        });
        if (!published.ok) {
          console.error("journal_archive_publish_skipped", job.id, published.reason);
          try {
            store.markJobStale({
              id: job.id, attempt: job.attempt,
              code: published.reason === "superseded" ? "superseded" : "source_changed",
              now: nowIso()
            });
          } catch {}
        }
        return;
      }

      const article = result;
      if (!article || typeof article !== "object" || !Array.isArray(article.images) || !Array.isArray(article.blocks)) {
        throw new ArchiveFetchError("internal_error");
      }

      const images = [];
      const unique = new Map();
      let totalImageBytes = 0;
      for (const image of article.images) {
        const alt = typeof image?.alt === "string" ? image.alt.slice(0, 500) : "";
        const caption = typeof image?.caption === "string" && image.caption ? image.caption.slice(0, 1000) : "";
        if (!image?.src) {
          images.push({
            status: "missing", alt, ...(caption ? { caption } : {}),
            reason: typeof image?.reason === "string" ? image.reason : "invalid_url"
          });
          continue;
        }
        let downloaded = unique.get(image.src);
        if (!downloaded) {
          if (totalImageBytes >= limits.maxTotalImageBytes) {
            downloaded = { status: "missing", reason: "too_large" };
          } else if (run.isTimedOut() || run.signal.aborted) {
            downloaded = { status: "missing", reason: closing ? "aborted" : "timeout" };
          } else {
            const maxBytes = Math.min(limits.maxImageBytes, limits.maxTotalImageBytes - totalImageBytes);
            try {
              const fetched = await raceAbort(
                fetchImage(image.src, { limits, signal: run.signal, timeoutMs: run.remaining(), maxBytes }),
                run.signal,
                () => run.isTimedOut()
              );
              totalImageBytes += fetched.size;
              downloaded = {
                status: "saved", type: fetched.type, size: fetched.size, sha256: fetched.sha256, body: fetched.body
              };
            } catch (error) {
              if (closing || isAbortError(error)) throw error;
              if (run.isTimedOut()) downloaded = { status: "missing", reason: "timeout" };
              else downloaded = { status: "missing", reason: errorCode(error) };
            }
          }
          unique.set(image.src, downloaded);
        }
        if (downloaded.status === "saved") {
          const extension = EXTENSIONS[downloaded.type];
          images.push({
            status: "saved", alt, ...(caption ? { caption } : {}), type: downloaded.type, size: downloaded.size,
            sha256: downloaded.sha256, file: downloaded.sha256 + "." + extension, body: downloaded.body
          });
        } else {
          images.push({ status: "missing", alt, ...(caption ? { caption } : {}), reason: downloaded.reason });
        }
      }

      const missingCount = images.filter(image => image.status === "missing").length;
      const omittedImages = Number.isInteger(article.omittedImages) && article.omittedImages > 0 ? article.omittedImages : 0;
      const missingImages = missingCount + omittedImages;
      const imageCount = images.filter(image => image.status === "saved").length;
      const snapshotId = randomUUID();
      const savedAt = nowIso();
      const author = typeof article.author === "string" ? article.author.slice(0, 200) : "";
      const manifestImages = images.map(image => image.status === "saved"
        ? {
            status: "saved", alt: image.alt, ...(image.caption ? { caption: image.caption } : {}),
            type: image.type, size: image.size, sha256: image.sha256, file: image.file
          }
        : {
            status: "missing", alt: image.alt, ...(image.caption ? { caption: image.caption } : {}),
            reason: image.reason
          });
      const manifest = {
        version: 1,
        id: snapshotId,
        savedAt,
        title: String(article.title ?? "未命名文章").slice(0, 500),
        siteName: String(article.siteName ?? "").slice(0, 200),
        ...(author ? { author } : {}),
        ...(typeof article.publishedAt === "string" && article.publishedAt
          ? { publishedAt: article.publishedAt.slice(0, 100) } : {}),
        sourceUrl: displayUrl(article.sourceUrl ?? source.link.raw),
        source: {
          scope: job.scope,
          messageId: job.message_id,
          revision: job.revision,
          linkIndex: job.link_index,
          jobKind: job.job_kind,
          urlHash: hashText(source.link.raw)
        },
        blocks: article.blocks,
        images: manifestImages,
        omittedImages,
        partial: missingImages > 0
      };
      const checkedBlocks = validBlocks(manifest.blocks, manifestImages.length);
      const checkedImages = validImages(manifestImages);
      if (!checkedBlocks || !checkedImages) throw new ArchiveFetchError("internal_error");
      manifest.blocks = checkedBlocks;
      manifest.images = checkedImages;

      ctx.stagingPath = await store.createStagingDir(job.id, job.attempt);
      const written = new Set();
      for (const image of images) {
        if (image.status !== "saved" || written.has(image.file)) continue;
        await store.writeStagingFile(ctx.stagingPath, image.file, image.body);
        written.add(image.file);
      }
      await store.writeStagingFile(ctx.stagingPath, "manifest.json", Buffer.from(JSON.stringify(manifest), "utf8"));

      if (closing) throw new ArchiveFetchError("aborted");
      const latest = await sourceForJob(job);
      if (!latest) {
        await ctx.cleanup();
        store.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
        return;
      }
      const publishState = missingImages > 0 ? "partial" : "saved";
      const published = await store.publishStagedSnapshot({
        stagingPath: ctx.stagingPath,
        snapshotId,
        jobId: job.id,
        attempt: job.attempt,
        state: publishState,
        title: manifest.title,
        missingImages,
        imageCount,
        publishedAt: savedAt,
        now: nowIso()
      });
      ctx.stagingPath = null;
      if (!published.ok) {
        console.error("journal_archive_publish_skipped", job.id, published.reason);
        try {
          store.markJobStale({
            id: job.id, attempt: job.attempt,
            code: published.reason === "superseded" ? "superseded" : "source_changed",
            now: nowIso()
          });
        } catch {}
      }
  }

  function previousSnapshotFields(publication, newerAttempt) {
    if (!publication || !newerAttempt || !(publication.attempt < newerAttempt)) return {};
    const isVideo = publication.kind === "video";
    return {
      previousSnapshotId: publication.snapshot_id,
      previousSnapshotTitle: publication.title,
      previousSnapshotState: publication.state,
      previousSnapshotSavedAt: publication.published_at,
      previousMissingImages: publication.missing_images,
      previousImageCount: publication.image_count,
      ...(isVideo ? {
        previousSnapshotKind: "video",
        previousSnapshotVideo: parseVideoMeta(publication.video_meta)
      } : {})
    };
  }

  function bookmarkEntry(base, bookmark, previous = {}) {
    return {
      ...base,
      ...previous,
      status: "bookmark",
      kind: "bookmark",
      bookmarkId: bookmark.bookmark_id,
      savedAt: bookmark.published_at,
      title: bookmark.title,
      description: bookmark.description,
      siteName: bookmark.site_name,
      canRetry: false,
      canArchive: false,
      canRejudge: false
    };
  }

  function publicationEntry(base, publication) {
    const partial = publication.state === "partial";
    const video = publication.kind === "video" ? parseVideoMeta(publication.video_meta) : null;
    return {
      ...base,
      ...(publication.kind === "video" ? { kind: "video", video } : {}),
      status: partial ? "partial" : "saved",
      snapshotId: publication.snapshot_id,
      savedAt: publication.published_at,
      title: publication.title,
      imageCount: publication.image_count,
      missingImages: publication.missing_images,
      canRetry: partial,
      canArchive: false,
      canRejudge: false
    };
  }

  function buildActivity({ scope, messageId, revision, links }) {
    const jobs = store.listJobsForRevision(scope, messageId, revision);
    const publications = store.listPublicationsForRevision(scope, messageId, revision);
    const jobByIndex = new Map();
    for (const job of jobs) {
      if (job.job_kind === JOB_KIND) jobByIndex.set(job.link_index, job);
    }
    const publicationByIndex = new Map();
    for (const publication of publications) {
      if (publication.job_kind === JOB_KIND) publicationByIndex.set(publication.link_index, publication);
    }
    const entries = [];
    for (const link of links) {
      const base = { linkIndex: link.linkIndex, url: link.raw };
      const staticError = staticLinkError(link);
      if (staticError) {
        entries.push({
          ...base, status: "failed", errorCode: staticError,
          reason: reasonFor(staticError), canRetry: false, canArchive: false, canRejudge: false
        });
        continue;
      }
      const publication = publicationByIndex.get(link.linkIndex);
      const bookmark = store.getBookmarkByKey({
        scope, messageId, revision, linkIndex: link.linkIndex, jobKind: JOB_KIND
      });
      const job = jobByIndex.get(link.linkIndex);
      if (job) {
        const previous = previousSnapshotFields(publication, job.attempt);
        if (job.state === "pending" || job.state === "running") {
          entries.push({
            ...base, ...previous, status: job.state, jobId: job.id, attempt: job.attempt,
            canRetry: false, canArchive: false, canRejudge: false
          });
          continue;
        }
        if (job.state === "failed") {
          entries.push({
            ...base, ...previous, status: "failed", jobId: job.id, attempt: job.attempt,
            errorCode: job.error_code, reason: reasonFor(job.error_code),
            canRetry: true, canArchive: false, canRejudge: false
          });
          continue;
        }
        if (job.state === "uncertain") {
          entries.push({
            ...base, ...previous, status: "uncertain", jobId: job.id, attempt: job.attempt,
            errorCode: job.error_code || "classification_insufficient",
            reason: reasonFor(job.error_code || "classification_insufficient"),
            canRetry: false, canArchive: true, canRejudge: true
          });
          continue;
        }
        if (job.state === "stale") {
          entries.push({
            ...base, ...previous, status: "uncertain", jobId: job.id, attempt: job.attempt,
            errorCode: job.error_code || "source_changed",
            reason: reasonFor(job.error_code || "source_changed"),
            canRetry: false, canArchive: true, canRejudge: true
          });
          continue;
        }
        if (job.state === "done") {
          if (bookmark && bookmark.bookmark_id === job.snapshot_id) {
            entries.push(bookmarkEntry(base, bookmark, previous));
            continue;
          }
          if (publication && publication.snapshot_id === job.snapshot_id) {
            entries.push(publicationEntry(base, publication));
            continue;
          }
          if (bookmark && (!publication || bookmark.attempt >= publication.attempt)) {
            entries.push(bookmarkEntry(base, bookmark, previous));
            continue;
          }
          if (publication) {
            entries.push(publicationEntry(base, publication));
            continue;
          }
        }
      }
      if (bookmark && (!publication || bookmark.attempt >= publication.attempt)) {
        entries.push(bookmarkEntry(base, bookmark, previousSnapshotFields(publication, bookmark.attempt)));
        continue;
      }
      if (publication) {
        entries.push(publicationEntry(base, publication));
        continue;
      }
      entries.push({
        ...base, status: "uncertain", errorCode: "not_classified",
        reason: reasonFor("not_classified"), canRetry: false, canArchive: true, canRejudge: true
      });
    }
    return { messageId, revision, links: entries };
  }

  async function activityResult({ scope, messageId, revision, links }) {
    return { status: 200, activity: buildActivity({ scope, messageId, revision, links }) };
  }

  async function resolveMessageAction({ scope, messageId, revision, linkIndex }) {
    if (typeof scope !== "string" || !scope || typeof messageId !== "string" || !UUID.test(messageId)) {
      return { error: { status: 404, error: "找不到这条消息。" } };
    }
    const activeStore = await ensureStore();
    const owner = activeStore.getMessageOwner(messageId);
    if (owner && owner.scope !== scope) return { error: { status: 404, error: "找不到这条消息。" } };
    const current = await readCurrentRecord(messageId);
    if (!current) return { error: { status: 404, error: "找不到这条消息。" } };
    if (typeof revision !== "string" || revision !== current.revision) {
      return { error: { status: 409, error: "原消息已更新，请刷新后再试。" } };
    }
    const links = extractMessageLinks(current.row.text);
    if (!Number.isInteger(linkIndex) || linkIndex < 0 || linkIndex >= links.length) {
      return { error: { status: 400, error: "链接位置无效。" } };
    }
    const link = links[linkIndex];
    if (!link || link.linkIndex !== linkIndex) return { error: { status: 400, error: "链接格式无效。" } };
    const staticError = staticLinkError(link);
    if (staticError) return { error: { status: 400, error: reasonFor(staticError) } };
    if (!activeStore.claimMessage({
      scope, messageId, revision: current.revision, createdAt: current.row.created_at
    })) {
      return { error: { status: 404, error: "找不到这条消息。" } };
    }
    return { activeStore, current, links, link };
  }

  const capability = {
    async submitMessage({ scope, messageId, message } = {}) {
      try {
        if (typeof scope !== "string" || !scope || typeof messageId !== "string" || !UUID.test(messageId)) {
          return { ok: false, notice: NOTICE_QUEUE_FAILED };
        }
        const current = await readCurrentRecord(messageId);
        if (!current) {
          await consumeOutbox(messageId);
          return { ok: false, notice: NOTICE_QUEUE_FAILED };
        }
        if (message && (current.row.text !== message.text || current.row.category !== message.category ||
            current.row.created_at !== message.createdAt)) {
          await consumeOutbox(messageId);
          return { ok: false, notice: NOTICE_QUEUE_FAILED };
        }
        const links = extractMessageLinks(current.row.text);
        if (!links.length) {
          await consumeOutbox(messageId);
          return { ok: true, queued: 0, links: 0 };
        }
        const activeStore = await ensureStore();
        const result = activeStore.recordIntents({
          scope, messageId, revision: current.revision, createdAt: current.row.created_at,
          now: nowIso(), intents: buildIntents(links)
        });
        if (!result.ok) {
          await consumeOutbox(messageId);
          return { ok: false, notice: NOTICE_QUEUE_FAILED };
        }
        await consumeOutbox(messageId);
        if (result.created > 0) schedulePump();
        return { ok: true, queued: result.created, links: links.length };
      } catch {
        if (typeof messageId === "string" && UUID.test(messageId)) await consumeOutbox(messageId);
        return { ok: false, notice: NOTICE_QUEUE_FAILED };
      }
    },

    async activity({ scope, messageId } = {}) {
      try {
        if (typeof scope !== "string" || !scope || typeof messageId !== "string" || !UUID.test(messageId)) {
          return { status: 404, error: "找不到这条消息的归档状态。" };
        }
        const activeStore = await ensureStore();
        const owner = activeStore.getMessageOwner(messageId);
        if (owner && owner.scope !== scope) {
          return { status: 404, error: "找不到这条消息的归档状态。" };
        }
        const current = await readCurrentRecord(messageId);
        if (!current) return { status: 404, error: "找不到这条消息的归档状态。" };
        return await activityResult({
          scope, messageId, revision: current.revision,
          links: extractMessageLinks(current.row.text)
        });
      } catch {
        return { status: 503, error: NOTICE_ARCHIVE_UNAVAILABLE };
      }
    },

    async requestArchive({ scope, messageId, revision, linkIndex } = {}) {
      try {
        const resolved = await resolveMessageAction({ scope, messageId, revision, linkIndex });
        if (resolved.error) return resolved.error;
        const { activeStore, current, links, link } = resolved;
        const key = { scope, messageId, revision: current.revision, linkIndex, jobKind: JOB_KIND };
        const job = activeStore.getJobByKey(key);
        const publication = activeStore.getPublicationByKey(key);
        const bookmark = activeStore.getBookmarkByKey(key);
        if (job && (job.state === "pending" || job.state === "running")) {
          return await activityResult({ scope, messageId, revision: current.revision, links });
        }
        const currentBookmark = Boolean(bookmark) && (!job || bookmark.attempt > job.attempt ||
          (job.state === "done" && bookmark.attempt === job.attempt));
        const currentSaved = Boolean(publication) && publication.state === "saved" &&
          (!job || (job.state === "done" && publication.attempt === job.attempt));
        if (currentBookmark || currentSaved) {
          return await activityResult({ scope, messageId, revision: current.revision, links });
        }
        const result = activeStore.enqueueManual({
          scope, messageId, revision: current.revision, linkIndex, jobKind: JOB_KIND,
          url: link.raw, displayUrl: displayUrl(link.url), now: nowIso()
        });
        if (result.ownerConflict) return { status: 404, error: "找不到这条消息。" };
        if (result.created || result.reset) schedulePump();
        return await activityResult({ scope, messageId, revision: current.revision, links });
      } catch {
        return { status: 503, error: NOTICE_ARCHIVE_UNAVAILABLE };
      }
    },

    async rejudge({ scope, messageId, revision, linkIndex } = {}) {
      try {
        const resolved = await resolveMessageAction({ scope, messageId, revision, linkIndex });
        if (resolved.error) return resolved.error;
        const { activeStore, current, links, link } = resolved;
        const key = { scope, messageId, revision: current.revision, linkIndex, jobKind: JOB_KIND };
        const job = activeStore.getJobByKey(key);
        const publication = activeStore.getPublicationByKey(key);
        const bookmark = activeStore.getBookmarkByKey(key);
        if (job && (job.state === "pending" || job.state === "running")) {
          return await activityResult({ scope, messageId, revision: current.revision, links });
        }
        if (job && job.state === "done" && (
          (bookmark && bookmark.attempt === job.attempt) ||
          (publication && publication.attempt === job.attempt)
        )) {
          return await activityResult({ scope, messageId, revision: current.revision, links });
        }
        if (!job && (bookmark || (publication && publication.state !== "partial"))) {
          return await activityResult({ scope, messageId, revision: current.revision, links });
        }
        const result = activeStore.resetOrCreateJob({
          scope, messageId, revision: current.revision, linkIndex, jobKind: JOB_KIND,
          url: link.raw, displayUrl: displayUrl(link.url), now: nowIso(), manualArticle: false
        });
        if (result.ownerConflict) return { status: 404, error: "找不到这条消息。" };
        if (result.created || result.reset) schedulePump();
        return await activityResult({ scope, messageId, revision: current.revision, links });
      } catch {
        return { status: 503, error: NOTICE_ARCHIVE_UNAVAILABLE };
      }
    },

    async retryFailed({ scope, messageId, revision, linkIndex } = {}) {
      try {
        if (typeof scope !== "string" || !scope || typeof messageId !== "string" || !UUID.test(messageId)) {
          return { status: 404, error: "找不到这条消息。" };
        }
        const activeStore = await ensureStore();
        const owner = activeStore.getMessageOwner(messageId);
        if (owner && owner.scope !== scope) return { status: 404, error: "找不到这条消息。" };
        const current = await readCurrentRecord(messageId);
        if (!current) return { status: 404, error: "找不到这条消息。" };
        if (typeof revision !== "string" || revision !== current.revision) {
          return { status: 409, error: "原消息已更新，请刷新后再试。" };
        }
        const links = extractMessageLinks(current.row.text);
        if (linkIndex !== undefined) {
          if (!Number.isInteger(linkIndex) || linkIndex < 0 || linkIndex >= links.length) {
            return { status: 400, error: "链接位置无效。" };
          }
          const targetLink = links[linkIndex];
          if (!targetLink || targetLink.linkIndex !== linkIndex) {
            return { status: 400, error: "链接位置无效。" };
          }
        }
        const jobs = activeStore.listJobsForRevision(scope, messageId, current.revision)
          .filter(job => job.job_kind === JOB_KIND && (linkIndex === undefined || job.link_index === linkIndex));
        let resetCount = 0;
        for (const job of jobs) {
          const link = links.find(item => item.linkIndex === job.link_index);
          if (!link || !sourceMatchesJob(job, link)) {
            if (job.state === "running" || job.state === "pending") {
              activeStore.markJobStale({ id: job.id, attempt: job.attempt, code: "source_changed", now: nowIso() });
            }
            continue;
          }
          if (job.state === "failed") {
            if (activeStore.resetFailedJob({ id: job.id, now: nowIso() })) {
              resetCount++;
            }
            continue;
          }
          if (job.state === "done") {
            const publication = activeStore.getPublicationByKey({
              scope, messageId, revision: current.revision, linkIndex: job.link_index, jobKind: JOB_KIND
            });
            if (publication && publication.state === "partial" && publication.attempt === job.attempt) {
              if (activeStore.resetFailedJob({ id: job.id, now: nowIso() })) {
                resetCount++;
              }
            }
          }
        }
        if (resetCount > 0) schedulePump();
        return await activityResult({
          scope, messageId, revision: current.revision, links
        });
      } catch {
        return { status: 503, error: NOTICE_ARCHIVE_UNAVAILABLE };
      }
    },

    async getSnapshot({ scope, snapshotId } = {}) {
      try {
        const verified = await verifyPublication(scope, snapshotId);
        if (!verified) return { status: 404, error: "找不到这份服务器副本。" };
        return { status: 200, snapshot: publicSnapshot(verified.manifest, verified.publication) };
      } catch {
        return { status: 404, error: "找不到这份服务器副本。" };
      }
    },

    async getSnapshotImage({ scope, snapshotId, index } = {}) {
      try {
        if (!Number.isInteger(index) || index < 0) return { status: 404, error: "找不到这张配图。" };
        const verified = await verifyPublication(scope, snapshotId);
        if (!verified) return { status: 404, error: "找不到这份服务器副本。" };
        if (verified.manifest.kind === "video" || !Array.isArray(verified.manifest.images)) {
          return { status: 404, error: "找不到这张配图。" };
        }
        const image = verified.manifest.images[index];
        if (!image || image.status !== "saved") return { status: 404, error: "找不到这张配图。" };
        const body = await store.readSnapshotImage(snapshotId, image.file);
        if (!body || body.length !== image.size || hashBuffer(body) !== image.sha256 ||
            rasterImageType(body.subarray(0, 32)) !== image.type) {
          return { status: 404, error: "找不到这张配图。" };
        }
        return { status: 200, image: { type: image.type, size: image.size, body } };
      } catch {
        return { status: 404, error: "找不到这张配图。" };
      }
    },

    async getVideo({ scope, snapshotId, range = null, method = "GET" } = {}) {
      try {
        const normalizedMethod = method === "HEAD" ? "HEAD" : "GET";
        const verified = await verifyPublication(scope, snapshotId);
        if (!verified || verified.manifest.kind !== "video") {
          return { status: 404, error: "找不到这份服务器副本。" };
        }
        const video = verified.manifest.video;
        const stat = await store.statSnapshotVideo(snapshotId, video.file);
        if (!stat || stat.size !== video.size) {
          return { status: 404, error: "找不到这份服务器副本。" };
        }
        const parsed = parseSingleByteRange(range, video.size);
        if (parsed.kind === "unsatisfiable") {
          return {
            status: 416,
            headers: {
              "content-range": "bytes */" + video.size,
              "accept-ranges": "bytes",
              "content-length": "0",
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff"
            }
          };
        }
        const start = parsed.kind === "range" ? parsed.start : 0;
        const end = parsed.kind === "range" ? parsed.end : video.size - 1;
        const headers = {
          "content-type": MIME_VIDEO,
          "accept-ranges": "bytes",
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff"
        };
        if (parsed.kind === "range") {
          headers["content-range"] = `bytes ${start}-${end}/${video.size}`;
          headers["content-length"] = String(end - start + 1);
        } else {
          headers["content-length"] = String(video.size);
        }
        const status = parsed.kind === "range" ? 206 : 200;
        if (normalizedMethod === "HEAD") return { status, headers };
        const opened = await store.openSnapshotVideoStream(snapshotId, video.file, { start, end });
        if (!opened || opened.size !== video.size) {
          return { status: 404, error: "找不到这份服务器副本。" };
        }
        return { status, headers, body: Readable.toWeb(opened.stream) };
      } catch {
        return { status: 404, error: "找不到这份服务器副本。" };
      }
    }
  };

  function hashBuffer(buffer) {
    return createHash("sha256").update(buffer).digest("hex");
  }

  async function verifyPublication(scope, snapshotId) {
    if (typeof scope !== "string" || !scope || typeof snapshotId !== "string" || !UUID.test(snapshotId)) return null;
    const activeStore = await ensureStore();
    const publication = activeStore.getPublicationBySnapshot(scope, snapshotId);
    if (!publication) return null;
    const owner = activeStore.getMessageOwner(publication.message_id);
    if (owner && owner.scope !== scope) return null;
    const current = await readCurrentRecord(publication.message_id);
    if (!current || current.revision !== publication.revision) return null;
    const links = extractMessageLinks(current.row.text);
    const link = links.find(item => item.linkIndex === publication.link_index);
    if (!link || !link.url) return null;
    const manifest = await activeStore.readSnapshotManifest(snapshotId);
    if (!manifest || typeof manifest !== "object" || manifest.version !== 1 || manifest.id !== snapshotId) return null;
    const source = manifest.source;
    if (!source || typeof source !== "object" || source.scope !== scope ||
        source.messageId !== publication.message_id || source.revision !== publication.revision ||
        source.linkIndex !== publication.link_index || source.jobKind !== publication.job_kind ||
        source.urlHash !== hashText(link.raw)) {
      return null;
    }
    const title = typeof manifest.title === "string" ? manifest.title.slice(0, 500) : publication.title;
    const sourceUrl = typeof manifest.sourceUrl === "string" ? manifest.sourceUrl.slice(0, 500) : "";
    if (manifest.kind === "video") {
      if (publication.kind !== "video") return null;
      const video = validVideoMeta(manifest.video);
      if (!video) return null;
      return {
        publication,
        manifest: { ...manifest, kind: "video", title, sourceUrl, video }
      };
    }
    const images = validImages(manifest.images);
    if (!images) return null;
    const blocks = validBlocks(manifest.blocks, images.length);
    if (!blocks) return null;
    const siteName = typeof manifest.siteName === "string" ? manifest.siteName.slice(0, 200) : "";
    const author = typeof manifest.author === "string" ? manifest.author.slice(0, 200) : "";
    const publishedAt = typeof manifest.publishedAt === "string" ? manifest.publishedAt.slice(0, 100) : "";
    const omittedImages = Number.isInteger(manifest.omittedImages) && manifest.omittedImages > 0 ? manifest.omittedImages : 0;
    return {
      publication,
      manifest: {
        ...manifest,
        title,
        siteName,
        ...(author ? { author } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        sourceUrl,
        blocks,
        images,
        omittedImages
      }
    };
  }

  function publicSnapshot(manifest, publication) {
    if (manifest.kind === "video") {
      const video = manifest.video;
      return {
        id: publication.snapshot_id,
        messageId: publication.message_id,
        linkIndex: publication.link_index,
        kind: "video",
        title: manifest.title,
        savedAt: publication.published_at,
        sourceUrl: manifest.sourceUrl,
        video: {
          url: "/api/archives/" + publication.snapshot_id + "/video",
          ...videoLanguages(video),
          size: video.size,
          sha256: video.sha256,
          durationMs: video.durationMs,
          width: video.width,
          height: video.height,
          hasAudio: video.hasAudio,
          videoCodec: video.videoCodec,
          audioCodec: video.audioCodec
        }
      };
    }
    return {
      id: publication.snapshot_id,
      messageId: publication.message_id,
      linkIndex: publication.link_index,
      title: manifest.title,
      siteName: manifest.siteName,
      ...(manifest.author ? { author: manifest.author } : {}),
      savedAt: publication.published_at,
      ...(manifest.publishedAt ? { publishedAt: manifest.publishedAt } : {}),
      sourceUrl: manifest.sourceUrl,
      blocks: manifest.blocks,
      images: manifest.images.map((image, index) => image.status === "saved"
        ? {
            alt: image.alt, ...(image.caption ? { caption: image.caption } : {}),
            status: "saved", type: image.type, size: image.size,
            url: "/api/archives/" + publication.snapshot_id + "/images/" + index
          }
        : {
            alt: image.alt, ...(image.caption ? { caption: image.caption } : {}),
            status: "missing", reason: image.reason, message: reasonFor(image.reason)
          }),
      omittedImages: manifest.omittedImages,
      missingImages: publication.missing_images,
      imageCount: publication.image_count,
      partial: publication.state === "partial"
    };
  }

  async function close() {
    if (closing) {
      try { await Promise.allSettled([...activeTasks]); } catch {}
      return;
    }
    closing = true;
    resetQueuedEntries();
    for (const controller of activeControllers) {
      try { controller.abort(); } catch {}
    }
    try { await Promise.allSettled([...activeTasks]); } catch {}
    rerouteCounts.clear();
    try { store?.close(); } catch {}
    store = null;
  }

  try {
    await ensureStore();
    schedulePump();
  } catch (error) {
    initError = error;
  }

  return {
    capability,
    close,
    get initError() {
      return initError;
    }
  };
}

export { ExtractError };
