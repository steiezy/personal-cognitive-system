import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";

const DEFAULT_FFMPEG = "ffmpeg";
const PROBE_OUTPUT_LIMIT = 256 * 1024;
const PROGRESS_OUTPUT_LIMIT = 1024 * 1024;
const ERROR_OUTPUT_LIMIT = 64 * 1024;

export class VideoValidationError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = "VideoValidationError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

function isBoxType(type) {
  return /^[a-zA-Z0-9 ]{4}$/u.test(type);
}

// Check the first bytes of an ISO BMFF/MP4 file and make sure it is not a
// QuickTime/3GP variant. The download layer uses this before staging a stream.
export function isIsoBmffMp4(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  let offset = 0;
  for (let boxes = 0; boxes < 4 && offset + 8 <= buffer.length; boxes++) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    if (!isBoxType(type)) return false;
    if (type === "ftyp") {
      if (offset + 12 > buffer.length) return false;
      const majorBrand = buffer.toString("latin1", offset + 8, offset + 12);
      const body = buffer.subarray(offset + 8, Math.min(buffer.length, offset + Math.max(16, Math.min(size, 64))));
      const brands = [majorBrand];
      for (let index = 8; index + 4 <= body.length; index += 4) {
        brands.push(body.toString("latin1", index, index + 4));
      }
      if (brands.some(brand => /^(?:qt {2}|3gp\d|3g2\d|3gr\d|3gs\d|3ge\d|3gg\d)/u.test(brand))) return false;
      return true;
    }
    if (!["moov", "mdat", "free", "skip", "wide", "styp"].includes(type)) return false;
    if (type === "mdat") return false;
    if (size < 8 || offset + size > buffer.length) return false;
    offset += size;
  }
  return false;
}

export function parseVideoProbe(stderr) {
  const text = String(stderr ?? "");
  const input = /^Input #0, (.+?), from '/mu.exec(text);
  if (!input) return null;
  const format = input[1].trim();
  let durationMs = null;
  const duration = /^\s*Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/mu.exec(text);
  if (duration) {
    const milliseconds = (Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000;
    if (Number.isFinite(milliseconds)) durationMs = Math.round(milliseconds);
  }
  const streams = [];
  const pattern = /^\s*Stream #0:(\d+)[^:]*: (Video|Audio): ([A-Za-z0-9_]+)(.*)$/gmu;
  for (const match of text.matchAll(pattern)) {
    const kind = match[2].toLowerCase();
    const rest = match[4];
    const attachedPic = /\(attached pic\)/u.test(rest);
    let width = null;
    let height = null;
    if (kind === "video" && !attachedPic) {
      const dimensions = /(?:^|[,\s])(\d{2,5})x(\d{2,5})(?=[,\s]|\[|$)/u.exec(rest);
      if (dimensions) {
        width = Number(dimensions[1]);
        height = Number(dimensions[2]);
      }
    }
    streams.push({ index: Number(match[1]), kind, codec: match[3].toLowerCase(), attachedPic, width, height });
  }
  return { format, durationMs, streams };
}

export function parseVideoProgress(stdout) {
  let frame = null;
  let outTimeUs = null;
  let ended = false;
  for (const rawLine of String(stdout ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    let match;
    if ((match = /^frame=(\d+)$/u.exec(line))) frame = Number(match[1]);
    else if ((match = /^out_time_us=(-?\d+)$/u.exec(line))) outTimeUs = Number(match[1]);
    else if (line === "progress=end") ended = true;
  }
  return { frame, outTimeUs, ended };
}

function spawnFailure(error) {
  return new VideoValidationError("video_tool_unavailable", error?.code);
}

function runFfmpeg(executable, args, { signal, timeoutMs, stdoutLimit, stderrLimit }) {
  return new Promise((resolve, reject) => {
    let done = false;
    let child = null;
    let timer = null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdout = "";
    let stderr = "";
    const finish = (error, value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if (error) {
        try { child?.kill?.(); } catch {}
        reject(error);
        return;
      }
      resolve(value);
    };
    const onAbort = () => finish(new VideoValidationError("aborted"));
    if (signal?.aborted) {
      finish(new VideoValidationError("aborted"));
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(new VideoValidationError("video_timeout")), Math.max(1, timeoutMs));
    try {
      child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish(spawnFailure(error));
      return;
    }
    child.once("error", error => finish(spawnFailure(error)));
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", chunk => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes <= stdoutLimit) stdout += chunk;
    });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", chunk => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes <= stderrLimit) stderr += chunk;
    });
    child.once("close", (code, childSignal) => {
      finish(null, { code: code ?? -1, signal: childSignal ?? null, stdout, stderr });
    });
  });
}

// Validate the staged file with the local FFmpeg binary. Input is restricted to
// a local absolute path, the MP4/MOV demuxer and a null output; no URLs,
// credentials or user text are passed to the process.
export async function validateVideoFile(filePath, { ffmpegPath, limits, signal } = {}) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || filePath.includes("\0")) {
    throw new VideoValidationError("video_invalid");
  }
  const executable = typeof ffmpegPath === "string" && ffmpegPath.trim() ? ffmpegPath.trim() : DEFAULT_FFMPEG;
  const info = await lstat(filePath).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) throw new VideoValidationError("video_invalid");
  const maxVideoBytes = Number.isFinite(limits?.maxVideoBytes) ? limits.maxVideoBytes : Number.MAX_SAFE_INTEGER;
  if (info.size < 1) throw new VideoValidationError("video_invalid");
  if (info.size > maxVideoBytes) throw new VideoValidationError("too_large");
  const maxVideoDurationMs = Number.isFinite(limits?.maxVideoDurationMs)
    ? limits.maxVideoDurationMs : Number.MAX_SAFE_INTEGER;

  const probe = await runFfmpeg(executable, [
    "-nostdin", "-hide_banner", "-nostats", "-f", "mov", "-i", filePath
  ], {
    signal,
    timeoutMs: limits?.videoProbeTimeoutMs ?? 30000,
    stdoutLimit: 1024,
    stderrLimit: PROBE_OUTPUT_LIMIT
  });
  const parsed = parseVideoProbe(probe.stderr);
  if (!parsed || !parsed.format.split(",").some(part => part.trim() === "mp4" || part.trim() === "mov")) {
    throw new VideoValidationError("video_invalid");
  }
  const videoStreams = parsed.streams.filter(stream => stream.kind === "video" && !stream.attachedPic);
  const attachedPicture = parsed.streams.some(stream => stream.kind === "video" && stream.attachedPic);
  const audioStreams = parsed.streams.filter(stream => stream.kind === "audio");
  if (!videoStreams.length) {
    if (attachedPicture && !audioStreams.length) throw new VideoValidationError("video_cover_only");
    if (audioStreams.length) throw new VideoValidationError("video_audio_only");
    if (attachedPicture) throw new VideoValidationError("video_cover_only");
    throw new VideoValidationError("video_invalid");
  }
  if (videoStreams.some(stream => stream.codec !== "h264")) {
    throw new VideoValidationError("video_codec_unsupported");
  }
  if (audioStreams.some(stream => stream.codec !== "aac")) {
    throw new VideoValidationError("video_audio_unsupported");
  }
  if (!Number.isFinite(parsed.durationMs) || parsed.durationMs <= 0) {
    throw new VideoValidationError("video_invalid");
  }
  if (parsed.durationMs > maxVideoDurationMs) throw new VideoValidationError("video_too_long");
  const width = videoStreams[0].width;
  const height = videoStreams[0].height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new VideoValidationError("video_invalid");
  }

  const mapArgs = [];
  for (const stream of parsed.streams) {
    if (stream.kind === "audio" || (stream.kind === "video" && !stream.attachedPic)) {
      mapArgs.push("-map", `0:${stream.index}`);
    }
  }
  const decode = await runFfmpeg(executable, [
    "-nostdin", "-hide_banner", "-v", "error", "-xerror", "-progress", "pipe:1", "-nostats",
    "-f", "mov", "-i", filePath,
    ...mapArgs,
    "-f", "null", "-"
  ], {
    signal,
    timeoutMs: limits?.videoValidationTimeoutMs ?? 20 * 60 * 1000,
    stdoutLimit: PROGRESS_OUTPUT_LIMIT,
    stderrLimit: ERROR_OUTPUT_LIMIT
  });
  if (decode.code !== 0 || decode.stderr.trim()) {
    throw new VideoValidationError("video_incomplete");
  }
  const progress = parseVideoProgress(decode.stdout);
  if (!progress.ended || !Number.isFinite(progress.outTimeUs) || progress.outTimeUs <= 0) {
    throw new VideoValidationError("video_incomplete");
  }
  if (progress.frame === null || progress.frame <= 0) throw new VideoValidationError("video_no_picture");
  if (progress.frame < 2) throw new VideoValidationError("video_cover_only");
  const decodedMs = Math.round(progress.outTimeUs / 1000);
  const slack = Math.max(250, parsed.durationMs * 0.1);
  if (decodedMs + slack < parsed.durationMs) throw new VideoValidationError("video_incomplete");
  const hasAudio = audioStreams.length > 0;
  return {
    container: "mp4",
    videoCodec: "h264",
    audioCodec: hasAudio ? "aac" : null,
    hasAudio,
    width,
    height,
    durationMs: parsed.durationMs,
    frameCount: progress.frame
  };
}
