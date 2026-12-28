// Pure platform link recognition and R81 format selection. This module holds
// no filesystem, process or network access so every decision can be replayed
// offline with plain data.

export const PLATFORM_TARGET_SHORT_SIDE = 720;
export const PLATFORM_COOKIES_MAX_BYTES = 64 * 1024;
export const YOUTUBE_COOKIES_MAX_BYTES = PLATFORM_COOKIES_MAX_BYTES;

const COOKIE_DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const COOKIE_NAME = /^\S+$/u;

const YOUTUBE_HOSTS = Object.freeze(new Set([
  "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"
]));
const YOUTU_BE_HOSTS = Object.freeze(new Set(["youtu.be"]));
const DOUYIN_WORK_HOSTS = Object.freeze(new Set(["douyin.com", "www.douyin.com"]));
const DOUYIN_SHARE_HOSTS = Object.freeze(new Set(["iesdouyin.com", "www.iesdouyin.com"]));
const DOUYIN_SHORT_HOSTS = Object.freeze(new Set(["v.douyin.com"]));

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/u;
const DOUYIN_ID = /^\d{5,30}$/u;
const DOUYIN_SHORT_CODE = /^[A-Za-z0-9_-]{4,32}$/u;
const FORMAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const FORMAT_SELECTOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\+[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/u;

const IMAGE_EXTENSIONS = Object.freeze(new Set([
  "jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "jxl", "heic"
]));
const USABLE_VIDEO_EXTENSIONS = Object.freeze(new Set(["mp4"]));
const USABLE_AUDIO_EXTENSIONS = Object.freeze(new Set(["m4a", "mp4", "aac"]));

function youtubeWork(id) {
  return {
    platform: "youtube",
    kind: "work",
    workId: id,
    canonicalUrl: "https://www.youtube.com/watch?v=" + id
  };
}

function douyinWork(id) {
  return {
    platform: "douyin",
    kind: "work",
    workId: id,
    canonicalUrl: "https://www.douyin.com/video/" + id
  };
}

// Recognise one single-work link. Anything else returns null so the caller
// keeps the original web classification path (channels, profiles, playlists,
// homepages, extensionless direct links and HTML pages).
export function recognizePlatformLink(input) {
  if (typeof input !== "string" || !input || input.length > 4096) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/iu.test(input)) return null;
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const pathname = url.pathname;

  if (YOUTU_BE_HOSTS.has(host)) {
    const match = /^\/([A-Za-z0-9_-]{11})\/?$/u.exec(pathname);
    return match ? youtubeWork(match[1]) : null;
  }
  if (YOUTUBE_HOSTS.has(host)) {
    if (pathname === "/watch" || pathname === "/watch/") {
      const values = url.searchParams.getAll("v");
      if (values.length !== 1 || !YOUTUBE_ID.test(values[0])) return null;
      return youtubeWork(values[0]);
    }
    const match = /^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})\/?$/u.exec(pathname);
    return match ? youtubeWork(match[1]) : null;
  }
  if (DOUYIN_WORK_HOSTS.has(host)) {
    const match = /^\/video\/(\d+)\/?$/u.exec(pathname);
    return match && DOUYIN_ID.test(match[1]) ? douyinWork(match[1]) : null;
  }
  if (DOUYIN_SHARE_HOSTS.has(host)) {
    const match = /^\/share\/video\/(\d+)\/?$/u.exec(pathname);
    return match && DOUYIN_ID.test(match[1]) ? douyinWork(match[1]) : null;
  }
  if (DOUYIN_SHORT_HOSTS.has(host)) {
    const match = /^\/([^/]+)\/?$/u.exec(pathname);
    if (!match || !DOUYIN_SHORT_CODE.test(match[1])) return null;
    return {
      platform: "douyin",
      kind: "short",
      shortCode: match[1],
      canonicalUrl: "https://v.douyin.com/" + match[1] + "/"
    };
  }
  return null;
}

function text(value) {
  return typeof value === "string" ? value : "";
}

function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function utf8ByteLength(value) {
  let bytes = 0;
  for (const character of value) {
    const code = character.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export function isYoutubeCookieDomain(rawDomain) {
  return matchesCookieDomain(rawDomain, "youtube.com");
}

function matchesCookieDomain(rawDomain, site) {
  if (typeof rawDomain !== "string" || rawDomain !== rawDomain.trim()) return false;
  let domain = rawDomain.toLowerCase();
  if (domain.startsWith("#httponly_")) domain = domain.slice("#httponly_".length);
  if (domain.startsWith(".")) domain = domain.slice(1);
  if (!domain || domain.length > 253 || domain.endsWith(".") || domain.includes("..")) return false;
  const labels = domain.split(".");
  if (!labels.every(label => COOKIE_DOMAIN_LABEL.test(label))) return false;
  return domain === site || domain.endsWith("." + site);
}

function hasControlCharacter(value) {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function validateYouTubeCookieText(textValue) {
  return validatePlatformCookieText(textValue, "youtube");
}

export function validatePlatformCookieText(textValue, platform) {
  const site = platform === "douyin" ? "douyin.com" : platform === "youtube" ? "youtube.com" : null;
  if (!site) return { ok: false, reason: "domain" };
  if (typeof textValue !== "string" || !textValue) return { ok: false, reason: "empty" };
  if (utf8ByteLength(textValue) > PLATFORM_COOKIES_MAX_BYTES) return { ok: false, reason: "size" };
  if (textValue.includes("\u0000")) return { ok: false, reason: "format" };
  let normalized = textValue;
  if (normalized.charCodeAt(0) === 0xfeff) normalized = normalized.slice(1);
  let count = 0;
  for (const rawLine of normalized.split(/\r\n|\n|\r/u)) {
    if (!rawLine.trim()) continue;
    if (rawLine.startsWith("#") && !rawLine.startsWith("#HttpOnly_")) continue;
    const line = rawLine.startsWith("#HttpOnly_") ? rawLine.slice("#HttpOnly_".length) : rawLine;
    if (!line) return { ok: false, reason: "format" };
    const fields = line.split("\t");
    if (fields.length !== 7) return { ok: false, reason: "format" };
    if (fields.some(hasControlCharacter)) return { ok: false, reason: "format" };
    const [domain, flag, cookiePath, secure, expiration, name, value] = fields;
    if (!matchesCookieDomain(domain, site)) return { ok: false, reason: "domain" };
    if (!/^(?:TRUE|FALSE)$/iu.test(flag.trim())) return { ok: false, reason: "format" };
    if (!/^(?:TRUE|FALSE)$/iu.test(secure.trim())) return { ok: false, reason: "format" };
    if (!cookiePath.startsWith("/")) return { ok: false, reason: "format" };
    if (!/^\d+$/u.test(expiration.trim())) return { ok: false, reason: "format" };
    if (!name || name.length > 256 || !COOKIE_NAME.test(name)) return { ok: false, reason: "format" };
    if (value.length > 4096) return { ok: false, reason: "format" };
    count++;
  }
  if (count === 0) return { ok: false, reason: "empty" };
  return { ok: true, count };
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function sanitizeTitle(value) {
  let output = "";
  let pendingSpace = false;
  for (const character of String(value ?? "")) {
    const code = character.codePointAt(0);
    if (code <= 31 || code === 127) continue;
    if (/\s/u.test(character)) {
      if (output.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      output += " ";
      pendingSpace = false;
      if (output.length >= 300) break;
    }
    output += character;
    if (output.length >= 300) break;
  }
  return output.slice(0, 300);
}

function normalizeVideoCodec(value) {
  const codec = boundedText(value, 128).trim().toLowerCase();
  if (!codec || codec === "none") return "none";
  if (codec === "h264" || codec === "avc" || codec.startsWith("avc1") || codec.startsWith("h264")) return "h264";
  return "other";
}

function normalizeAudioCodec(value) {
  const codec = boundedText(value, 128).trim().toLowerCase();
  if (!codec || codec === "none") return "none";
  if (codec === "aac" || codec.startsWith("mp4a") || codec.startsWith("aac")) return "aac";
  return "other";
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.format_id !== "string" || raw.format_id.length > 128) return null;
  const formatId = raw.format_id.trim();
  if (!FORMAT_ID.test(formatId)) return null;
  const ext = boundedText(raw.ext, 32).trim().toLowerCase();
  const protocol = boundedText(raw.protocol, 64).trim().toLowerCase();
  const note = boundedText(raw.format_note, 512).trim().toLowerCase();
  const videoCodec = normalizeVideoCodec(raw.vcodec);
  const audioCodec = normalizeAudioCodec(raw.acodec);
  const width = positiveInt(raw.width);
  const height = positiveInt(raw.height);
  const isImage = IMAGE_EXTENSIONS.has(ext) || note.includes("thumbnail") ||
    note.includes("storyboard") || protocol === "mhtml";
  const bytes = positiveInt(raw.filesize) ?? positiveInt(raw.filesize_approx);
  const language = boundedText(raw.language, 32).trim().replace(/_/gu, "-");
  const inferred = /\benglish\b/u.test(note) ? "en" : /\bchinese\b|中文|普通话/u.test(note) ? "zh" : "";
  const tag = /^[a-z]{2,3}(?:-[a-z0-9]{1,8}){0,3}$/iu.test(language) ? language : inferred;
  // Whitelist safe fields only: never keep signed media URLs or raw tool rows.
  return {
    formatId,
    ...(tag ? { language: tag } : {}),
    ...(Number.isFinite(raw.language_preference) ? { languagePreference: raw.language_preference } : {}),
    ...(/\bdefault\b|默认/u.test(note) ? { defaultAudio: true } : {}),
    ext,
    protocol,
    videoCodec,
    audioCodec,
    width,
    height,
    fps: positiveNumber(raw.fps),
    tbr: positiveNumber(raw.tbr),
    bytes,
    isImage,
    drm: raw.has_drm === true,
    hasVideo: !isImage && videoCodec !== "none",
    hasAudio: audioCodec !== "none"
  };
}

// Normalise one yt-dlp metadata object into safe candidates for the selector.
export function normalizePlatformCandidates(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const isPlaylist = metadata._type === "playlist" || Array.isArray(metadata.entries);
  if (isPlaylist) {
    return { isPlaylist: true, isLive: false, title: sanitizeTitle(metadata.title), durationMs: null, formats: [] };
  }
  const durationSeconds = positiveNumber(metadata.duration);
  const durationMs = durationSeconds === null ? null : Math.round(durationSeconds * 1000);
  const liveStatus = text(metadata.live_status).trim().toLowerCase();
  const isLive = metadata.is_live === true || liveStatus === "is_live" || liveStatus === "is_upcoming";
  const rawFormats = Array.isArray(metadata.formats) ? metadata.formats : [];
  const formats = [];
  const seen = new Set();
  for (const raw of rawFormats) {
    const candidate = normalizeCandidate(raw);
    if (!candidate || seen.has(candidate.formatId)) continue;
    seen.add(candidate.formatId);
    formats.push(candidate);
  }
  if (!formats.length && rawFormats.length === 0) {
    const single = normalizeCandidate(metadata);
    if (single) formats.push(single);
  }
  return {
    isPlaylist: false,
    isLive,
    title: sanitizeTitle(metadata.title),
    durationMs,
    formats
  };
}

function codecOf(item, key, alias, fallback) {
  const value = item?.[key] ?? item?.[alias];
  if (typeof value === "string" && value) {
    const normalized = key === "videoCodec" ? normalizeVideoCodec(value) : normalizeAudioCodec(value);
    return normalized;
  }
  return item?.[fallback] === true ? (key === "videoCodec" ? "h264" : "aac") : "none";
}

function videoCodecOf(item) {
  return codecOf(item, "videoCodec", "vcodec", "hasVideo");
}

function audioCodecOf(item) {
  return codecOf(item, "audioCodec", "acodec", "hasAudio");
}

function hasVideoOf(item) {
  return item?.isImage !== true && videoCodecOf(item) !== "none";
}

function hasAudioOf(item) {
  return item?.isImage !== true && audioCodecOf(item) !== "none";
}

function shortSideOf(item) {
  const width = positiveInt(item?.width);
  const height = positiveInt(item?.height);
  if (width === null || height === null) return null;
  return Math.min(width, height);
}

function bytesOf(item) {
  const bytes = positiveInt(item?.bytes) ?? positiveInt(item?.filesize) ?? positiveInt(item?.filesize_approx);
  return bytes;
}

function addBytes(left, right) {
  if (left === null || left === undefined) return right === null || right === undefined ? null : right;
  if (right === null || right === undefined) return left;
  return Number.isSafeInteger(left + right) ? left + right : null;
}

function qualityOrder(left, right) {
  const leftBytes = bytesOf(left) ?? -1;
  const rightBytes = bytesOf(right) ?? -1;
  if (leftBytes !== rightBytes) return rightBytes - leftBytes;
  const leftTbr = positiveNumber(left.tbr) ?? -1;
  const rightTbr = positiveNumber(right.tbr) ?? -1;
  if (leftTbr !== rightTbr) return rightTbr - leftTbr;
  return String(left.formatId ?? "").localeCompare(String(right.formatId ?? ""));
}

function videoOrder(left, right) {
  if (left.distance !== right.distance) return left.distance - right.distance;
  if (left.shortSide !== right.shortSide) return right.shortSide - left.shortSide;
  const leftMerge = left.audio ? 1 : 0;
  const rightMerge = right.audio ? 1 : 0;
  if (leftMerge !== rightMerge) return leftMerge - rightMerge;
  const leftFps = positiveNumber(left.video.fps) ?? -1;
  const rightFps = positiveNumber(right.video.fps) ?? -1;
  if (leftFps !== rightFps) return rightFps - leftFps;
  const leftTbr = positiveNumber(left.video.tbr) ?? -1;
  const rightTbr = positiveNumber(right.video.tbr) ?? -1;
  if (leftTbr !== rightTbr) return rightTbr - leftTbr;
  const leftBytes = left.totalBytes ?? -1;
  const rightBytes = right.totalBytes ?? -1;
  if (leftBytes !== rightBytes) return rightBytes - leftBytes;
  return String(left.video.formatId).localeCompare(String(right.video.formatId));
}

function languageOrder(left, right) {
  const rank = item => {
    const family = item.language?.toLowerCase().split("-")[0];
    if (family === "en" || family === "eng") return 0;
    if (["zh", "zho", "chi", "cmn", "yue"].includes(family)) return 1;
    return item.defaultAudio ? 2 : 3;
  };
  return rank(left) - rank(right) || (right.languagePreference ?? 0) - (left.languagePreference ?? 0);
}

// R81: choose the playable H.264/AAC MP4 candidate whose short side
// min(width, height) is closest to 720. Any distance is allowed; ties prefer
// the higher short side. Unknown dimensions are excluded from selection so
// they are never treated as 720p; the adapter re-checks metadata once when
// only unknown-size candidates remain.
export function selectPlatformFormat({
  formats, durationMs = null, maxDurationMs = Infinity, byteLimit = Infinity, platform
} = {}) {
  if (!Array.isArray(formats)) return { ok: false, code: "format_unavailable" };
  if (Number.isFinite(durationMs) && durationMs > 0 &&
      Number.isFinite(maxDurationMs) && durationMs > maxDurationMs) {
    return { ok: false, code: "video_too_long" };
  }
  const limit = Number.isFinite(byteLimit) && byteLimit >= 0 ? byteLimit : Infinity;
  const candidates = formats.filter(item => item && typeof item === "object" && item.isImage !== true && item.drm !== true);
  const sourceHasAudio = candidates.some(hasAudioOf);

  const videoCandidates = candidates.filter(item =>
    FORMAT_ID.test(String(item.formatId ?? "")) &&
    hasVideoOf(item) && videoCodecOf(item) === "h264" &&
    USABLE_VIDEO_EXTENSIONS.has(text(item.ext).toLowerCase()));
  const audioCandidates = candidates.filter(item =>
    FORMAT_ID.test(String(item.formatId ?? "")) &&
    !hasVideoOf(item) && hasAudioOf(item) && audioCodecOf(item) === "aac" &&
    USABLE_AUDIO_EXTENSIONS.has(text(item.ext).toLowerCase()));
  const byLanguage = platform === "youtube" ? languageOrder : () => 0;
  audioCandidates.sort((a, b) => byLanguage(a, b) || qualityOrder(a, b));

  const eligible = [];
  let unknownSize = false;
  let tooLarge = false;
  let audioMissing = false;

  for (const video of videoCandidates) {
    const audioCodec = audioCodecOf(video);
    const videoBytes = bytesOf(video);
    if (videoBytes !== null && videoBytes > limit) {
      tooLarge = true;
      continue;
    }
    let audio = null;
    if (audioCodec === "other") {
      audioMissing = true;
      continue;
    }
    if (audioCodec === "none" && sourceHasAudio) {
      if (!audioCandidates.length) {
        audioMissing = true;
        continue;
      }
      audio = audioCandidates.find(candidate => {
        const total = addBytes(videoBytes, bytesOf(candidate));
        return total === null || total <= limit;
      }) ?? null;
      if (!audio) {
        tooLarge = true;
        continue;
      }
    }
    const totalBytes = addBytes(videoBytes, audio ? bytesOf(audio) : null);
    if (totalBytes !== null && totalBytes > limit) {
      tooLarge = true;
      continue;
    }
    const shortSide = shortSideOf(video);
    if (shortSide === null) {
      unknownSize = true;
      continue;
    }
    eligible.push({
      video,
      audio,
      shortSide,
      distance: Math.abs(shortSide - PLATFORM_TARGET_SHORT_SIDE),
      totalBytes,
      hasAudio: audioCodec === "aac" || Boolean(audio)
    });
  }

  if (!eligible.length) {
    if (tooLarge) return { ok: false, code: "too_large" };
    if (unknownSize) return { ok: false, code: "size_unknown" };
    if (audioMissing) return { ok: false, code: "audio_unavailable" };
    return { ok: false, code: "no_video_format" };
  }
  eligible.sort((a, b) => byLanguage(a.audio ?? a.video, b.audio ?? b.video) || videoOrder(a, b));
  const best = eligible[0];
  const audioLanguage = platform === "youtube" && best.hasAudio && (best.audio ?? best.video).language;
  const audioId = best.audio ? best.audio.formatId : null;
  const formatSelector = audioId ? `${best.video.formatId}+${audioId}` : best.video.formatId;
  if (!FORMAT_SELECTOR.test(formatSelector)) return { ok: false, code: "format_unavailable" };
  return {
    ok: true,
    targetShortSide: PLATFORM_TARGET_SHORT_SIDE,
    shortSide: best.shortSide,
    distance: best.distance,
    width: positiveInt(best.video.width),
    height: positiveInt(best.video.height),
    videoFormatId: best.video.formatId,
    audioFormatId: audioId,
    ...(audioLanguage ? { audioLanguage } : {}),
    formatSelector,
    requiresMerge: Boolean(audioId),
    hasAudio: best.hasAudio,
    sourceHasAudio,
    estimatedBytes: best.totalBytes,
    needsSizeRecheck: unknownSize
  };
}

// Merge a metadata re-check into the first normalised result. Known
// dimensions and sizes win over unknown ones for the same format id so a
// successful re-check can replace an unknown candidate without dropping known
// candidates when the second response is partial or still incomplete.
export function mergePlatformCandidates(base, extra) {
  const left = base && typeof base === "object" ? base : null;
  const right = extra && typeof extra === "object" ? extra : null;
  if (!left) return right;
  if (!right) return left;
  const byId = new Map();
  const order = [];
  const put = (candidate, prefer) => {
    if (!candidate || typeof candidate !== "object") return;
    const id = String(candidate.formatId ?? "");
    if (!FORMAT_ID.test(id)) return;
    if (!byId.has(id)) {
      byId.set(id, candidate);
      order.push(id);
      return;
    }
    if (!prefer) return;
    const existing = byId.get(id);
    byId.set(id, {
      ...existing,
      ...candidate,
      width: positiveInt(candidate.width) ?? positiveInt(existing.width),
      height: positiveInt(candidate.height) ?? positiveInt(existing.height),
      fps: positiveNumber(candidate.fps) ?? positiveNumber(existing.fps),
      tbr: positiveNumber(candidate.tbr) ?? positiveNumber(existing.tbr),
      bytes: bytesOf(candidate) ?? bytesOf(existing)
    });
  };
  for (const candidate of Array.isArray(left.formats) ? left.formats : []) put(candidate, false);
  for (const candidate of Array.isArray(right.formats) ? right.formats : []) put(candidate, true);
  return {
    isPlaylist: left.isPlaylist === true || right.isPlaylist === true,
    isLive: left.isLive === true || right.isLive === true,
    title: (typeof right.title === "string" && right.title) || (typeof left.title === "string" ? left.title : ""),
    durationMs: positiveNumber(right.durationMs) ?? positiveNumber(left.durationMs) ?? null,
    formats: order.map(id => byId.get(id))
  };
}
