import { spawn as nodeSpawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { createRestrictedProxy } from "./archive-network-proxy.mjs";
import {
  mergePlatformCandidates, normalizePlatformCandidates, recognizePlatformLink, selectPlatformFormat,
  validateYouTubeCookieText, PLATFORM_TARGET_SHORT_SIDE, YOUTUBE_COOKIES_MAX_BYTES
} from "./archive-platform.mjs";

export const PLATFORM_ADAPTER_LIMITS = Object.freeze({
  metadataTimeoutMs: 60000,
  metadataStdoutLimitBytes: 32 * 1024 * 1024,
  stderrLimitBytes: 64 * 1024,
  downloadOutputLimitBytes: 64 * 1024
});

const DENIAL_PASSTHROUGH = Object.freeze(new Set([
  "blocked_address", "blocked_hostname", "credentials_url", "invalid_url",
  "unsupported_protocol", "dns_failed"
]));
// A metadata re-check may fall back to an already valid known-size selection
// only for transient query failures. Cancellation, safety blocks, explicit
// unavailability and limit results must stop before downloading.
const RECHECK_FALLBACK_REASONS = Object.freeze(new Set([
  "platform_failed", "platform_timeout", "dns_failed"
]));

function failed(reason, retryable = true) {
  return { status: "failed", reason, retryable };
}

function toolEnvironment(workDir, proxyUrl) {
  const home = path.join(workDir, "home");
  const tmp = path.join(workDir, "tmp");
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: "",
    no_proxy: ""
  };
  const pathValue = process.env.PATH ?? process.env.Path ?? "";
  if (pathValue) env.PATH = pathValue;
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = process.env[key];
    if (typeof value === "string" && value) env[key] = value;
  }
  return env;
}

const JS_RUNTIME_NAMES = Object.freeze(new Set(["node", "deno", "bun", "quickjs"]));

function isAbsoluteRuntimePath(value) {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}

function jsRuntimeArgs(jsRuntime) {
  const value = typeof jsRuntime === "string" ? jsRuntime.trim() : "";
  if (!value) return [];
  if (JS_RUNTIME_NAMES.has(value)) return ["--js-runtimes", value];
  const explicit = /^(node|deno|bun|quickjs):(.+)$/u.exec(value);
  if (explicit) {
    const pathValue = explicit[2];
    if (!/\s/u.test(pathValue) && isAbsoluteRuntimePath(pathValue)) {
      return ["--js-runtimes", value];
    }
    return [];
  }
  if (!value.startsWith("-") && !/\s/u.test(value) && isAbsoluteRuntimePath(value)) {
    return ["--js-runtimes", "node:" + value];
  }
  return [];
}

function metadataArgs(url, proxyUrl, jsRuntime, cookiesFile) {
  return [
    "--ignore-config",
    "--no-playlist",
    "--no-progress",
    "--no-cache-dir",
    "--no-mtime",
    "--skip-download",
    "--dump-single-json",
    "--proxy", proxyUrl,
    "--socket-timeout", "15",
    "--retries", "2",
    "--fragment-retries", "2",
    ...(cookiesFile ? ["--cookies", cookiesFile] : []),
    ...jsRuntimeArgs(jsRuntime),
    url
  ];
}

function downloadArgs({ url, proxyUrl, formatSelector, outputTemplate, byteLimit, ffmpegPath, jsRuntime, cookiesFile }) {
  const args = [
    "--ignore-config",
    "--no-playlist",
    "--no-progress",
    "--no-cache-dir",
    "--no-mtime",
    "--proxy", proxyUrl,
    "--socket-timeout", "15",
    "--retries", "2",
    "--fragment-retries", "2",
    "--max-filesize", String(byteLimit),
    "--merge-output-format", "mp4",
    "-f", formatSelector,
    "-o", outputTemplate
  ];
  if (typeof ffmpegPath === "string" && ffmpegPath.trim() && ffmpegPath.trim() !== "ffmpeg") {
    args.push("--ffmpeg-location", ffmpegPath.trim());
  }
  if (cookiesFile) args.push("--cookies", cookiesFile);
  args.push(...jsRuntimeArgs(jsRuntime));
  args.push(url);
  return args;
}

async function prepareYoutubeCookies(sourcePath, workDir) {
  if (typeof sourcePath !== "string" || !sourcePath || sourcePath.includes("\0") || !path.isAbsolute(sourcePath)) {
    return null;
  }
  const sourceInfo = await lstat(sourcePath).catch(() => null);
  if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink()) return null;
  if (process.platform !== "win32") {
    if ((sourceInfo.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && sourceInfo.uid !== process.getuid()) return null;
  }
  if (sourceInfo.size < 1 || sourceInfo.size > YOUTUBE_COOKIES_MAX_BYTES) return null;
  let handle = null;
  let outHandle = null;
  try {
    handle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size < 1 || info.size > YOUTUBE_COOKIES_MAX_BYTES) return null;
    if (process.platform !== "win32") {
      if ((info.mode & 0o077) !== 0) return null;
      if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
    }
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, Math.min(buffer.length - offset, 16384), null);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset > YOUTUBE_COOKIES_MAX_BYTES) return null;
    }
    const data = buffer.subarray(0, offset);
    let cookieText;
    try {
      cookieText = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      return null;
    }
    if (!validateYouTubeCookieText(cookieText).ok) return null;
    const cookieDir = path.join(workDir, "cookies");
    await mkdir(cookieDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(cookieDir, 0o700).catch(() => {});
    const cookieFile = path.join(cookieDir, "cookies.txt");
    outHandle = await open(cookieFile, "wx", 0o600);
    await outHandle.writeFile(data);
    await outHandle.sync?.();
    await outHandle.close();
    outHandle = null;
    if (process.platform !== "win32") await chmod(cookieFile, 0o600).catch(() => {});
    return cookieFile;
  } catch {
    return null;
  } finally {
    await outHandle?.close().catch(() => {});
    await handle?.close().catch(() => {});
  }
}

async function treeBytes(directory) {
  let total = 0;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) total += await treeBytes(full);
    else if (info.isFile()) total += info.size;
  }
  return total;
}

function mapSelectionFailure(code, byteLimit, maxVideoBytes) {
  if (code === "video_too_long") return failed("video_too_long", false);
  if (code === "too_large") {
    return byteLimit < maxVideoBytes ? failed("storage_full", true) : failed("too_large", false);
  }
  if (code === "size_unknown") return failed("platform_format_unavailable", false);
  return failed("platform_format_unavailable", false);
}

function looksLikeCookieFileError(text) {
  return /does not look like (?:a )?netscape|cookies? (?:file|jar)[^\n]{0,80}(?:invalid|failed to load|unable to|could not|no such file)|failed to (?:load|read|open)[^\n]{0,40}cookies?|invalid cookies? file|netscape format cookies file/iu.test(text);
}

function looksLikeYoutubeLoginRequired(text) {
  return /(?:sign in to confirm|please sign in|sign[- ]in required|login required|authentication (?:is )?required|use --cookies(?:-from-browser)?|members[- ]only|confirm your age|not a bot)/iu.test(text);
}

function classifyToolFailure(stderr, proxy, { platform = "", cookiesConfigured = false } = {}) {
  const denials = typeof proxy?.denials === "function" ? proxy.denials() : [];
  if (denials.length) {
    for (const code of denials) {
      if (code === "mihomo_unavailable") return failed("platform_isolation_unavailable", true);
      if (DENIAL_PASSTHROUGH.has(code)) return failed(code, false);
    }
    return failed("blocked_address", false);
  }
  const text = String(stderr ?? "");
  if (/ffmpeg[^\n]{0,120}(?:not found|not installed|no such file|not recognized|cannot find)|(?:no such file|not found)[^\n]{0,120}ffmpeg/iu.test(text)) {
    return failed("platform_tool_unavailable", true);
  }
  if (cookiesConfigured && looksLikeCookieFileError(text)) {
    return failed("youtube_cookies_invalid", false);
  }
  if (platform === "youtube" && looksLikeYoutubeLoginRequired(text)) {
    return failed("youtube_login_required", true);
  }
  if (/(?:requested )?formats? (?:is |are )?not available|format .* not available/iu.test(text)) {
    return failed("platform_format_unavailable", false);
  }
  return failed("platform_failed", true);
}

// Real yt-dlp adapter. It receives one recognised canonical work URL, runs the
// tool with fixed arguments inside the task staging directory through a
// restricted public-only proxy, selects the exact format with the pure R81
// selector, and returns Staged(file, metadata) or Failed(reason, retryable).
export function createPlatformAdapter({
  ytdlpPath = process.env.JOURNAL_YTDLP || "yt-dlp",
  ffmpegPath = process.env.JOURNAL_FFMPEG || "ffmpeg",
  jsRuntime = process.env.JOURNAL_JS_RUNTIME || "",
  videoMihomo = process.env.JOURNAL_VIDEO_MIHOMO === "1",
  youtubeCookies = process.env.JOURNAL_YOUTUBE_COOKIES || "",
  spawn = nodeSpawn,
  lookup,
  connect,
  createProxy = createRestrictedProxy,
  metadataTimeoutMs = PLATFORM_ADAPTER_LIMITS.metadataTimeoutMs,
  metadataStdoutLimitBytes = PLATFORM_ADAPTER_LIMITS.metadataStdoutLimitBytes,
  monitorIntervalMs = 75,
  now = Date.now
} = {}) {
  const executable = typeof ytdlpPath === "string" && ytdlpPath.trim() ? ytdlpPath.trim() : "yt-dlp";
  const ffmpeg = typeof ffmpegPath === "string" && ffmpegPath.trim() ? ffmpegPath.trim() : "ffmpeg";
  const metadataStdoutLimit = Number.isFinite(metadataStdoutLimitBytes) && metadataStdoutLimitBytes > 0
    ? Math.floor(metadataStdoutLimitBytes)
    : PLATFORM_ADAPTER_LIMITS.metadataStdoutLimitBytes;
  const realToolProcess = spawn === nodeSpawn;

  function killTree(child) {
    if (!child) return;
    try {
      if (realToolProcess && process.platform === "win32" && Number.isInteger(child.pid)) {
        const killer = nodeSpawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true, stdio: "ignore", shell: false
        });
        killer.on?.("error", () => {});
        return;
      }
      if (realToolProcess && process.platform !== "win32" && Number.isInteger(child.pid)) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
        return;
      }
      child.kill?.("SIGKILL");
    } catch {
      try { child.kill?.(); } catch {}
    }
  }

  function runChild(command, args, {
    env, cwd, signal, timeoutMs, stdoutLimit, stderrLimit, enforceStdoutLimit = false, onControl
  }) {
    return new Promise(resolve => {
      let settled = false;
      let child = null;
      let timer = null;
      let killTimer = null;
      let killedReason = null;
      let stdoutBytes = 0;
      let stdoutOverflow = false;
      const stdoutChunks = [];
      let stderrBytes = 0;
      const stderrChunks = [];
      const decodeChunks = (chunks, bytes, fatal) => {
        if (bytes < 1) return "";
        const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes);
        try {
          return new TextDecoder("utf-8", { fatal }).decode(combined);
        } catch {
          return null;
        }
      };
      const finish = outcome => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener?.("abort", onAbort);
        onControl?.(null);
        resolve(outcome);
      };
      const terminate = reason => {
        if (settled || killedReason) return;
        killedReason = reason;
        try { killTree(child); } catch {}
        killTimer = setTimeout(() => {
          if (reason === "timeout") finish({ kind: "timeout" });
          else if (reason === "aborted") finish({ kind: "aborted" });
          else if (reason === "output_limit") finish({ kind: "output_limit" });
          else finish({ kind: "budget" });
        }, 3000);
        killTimer.unref?.();
      };
      const onAbort = () => terminate("aborted");
      if (signal?.aborted) {
        resolve({ kind: "aborted" });
        return;
      }
      if (Number.isFinite(timeoutMs)) {
        if (timeoutMs <= 0) {
          resolve({ kind: "timeout" });
          return;
        }
        timer = setTimeout(() => terminate("timeout"), Math.max(1, timeoutMs));
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
      onControl?.({ kill: terminate });
      try {
        child = spawn(command, args, {
          shell: false,
          windowsHide: true,
          cwd,
          env,
          detached: realToolProcess && process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch (error) {
        finish({ kind: "error", code: error?.code });
        return;
      }
      const collect = (stream, onChunk) => {
        if (!stream || typeof stream.on !== "function") return;
        stream.on("data", chunk => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          onChunk(buffer);
        });
      };
      collect(child.stdout, buffer => {
        if (settled || killedReason || stdoutOverflow) return;
        if (stdoutBytes + buffer.length > stdoutLimit) {
          stdoutOverflow = true;
          if (enforceStdoutLimit) terminate("output_limit");
          return;
        }
        stdoutChunks.push(buffer);
        stdoutBytes += buffer.length;
      });
      collect(child.stderr, buffer => {
        if (settled || killedReason || stderrBytes >= stderrLimit) return;
        const remaining = stderrLimit - stderrBytes;
        if (buffer.length > remaining) {
          if (remaining > 0) {
            stderrChunks.push(buffer.subarray(0, remaining));
            stderrBytes += remaining;
          }
          return;
        }
        stderrChunks.push(buffer);
        stderrBytes += buffer.length;
      });
      child.once?.("error", error => finish({ kind: "error", code: error?.code }));
      child.once?.("close", (code, childSignal) => {
        if (killedReason === "timeout") finish({ kind: "timeout" });
        else if (killedReason === "aborted") finish({ kind: "aborted" });
        else if (killedReason === "output_limit") finish({ kind: "output_limit" });
        else if (killedReason === "budget") finish({ kind: "budget" });
        else {
          finish({
            kind: "exit",
            code: code ?? -1,
            signal: childSignal ?? null,
            stdout: stdoutOverflow ? null : decodeChunks(stdoutChunks, stdoutBytes, true),
            stderr: decodeChunks(stderrChunks, stderrBytes, false)
          });
        }
      });
    });
  }

  async function runDownload(job) {
    const url = typeof job?.url === "string" ? job.url : "";
    const recognized = recognizePlatformLink(url);
    if (!recognized || recognized.kind !== "work") return failed("platform_unsupported_target", false);
    if (job.platform && recognized.platform !== job.platform) return failed("platform_unsupported_target", false);
    if (typeof job.stagingDir !== "string" || !path.isAbsolute(job.stagingDir)) {
      return failed("platform_invalid_output", false);
    }
    if (!Number.isSafeInteger(job.byteLimit) || job.byteLimit < 1) return failed("platform_format_unavailable", false);
    const stagingInfo = await lstat(job.stagingDir).catch(() => null);
    if (!stagingInfo?.isDirectory() || stagingInfo.isSymbolicLink()) return failed("platform_invalid_output", false);
    const stagingRoot = await realpath(job.stagingDir).catch(() => null);
    if (!stagingRoot) return failed("platform_invalid_output", false);
    const signal = job.signal;
    if (signal?.aborted) return failed("aborted", true);
    const deadline = Number.isFinite(job.deadline) ? job.deadline : now() + 10 * 60 * 1000;
    if (deadline <= now()) return failed("platform_timeout", true);
    const maxVideoBytes = Number.isFinite(job.limits?.maxVideoBytes)
      ? job.limits.maxVideoBytes : Number.POSITIVE_INFINITY;
    const maxDurationMs = Number.isFinite(job.limits?.maxVideoDurationMs)
      ? job.limits.maxVideoDurationMs : Infinity;
    const byteLimit = Math.min(job.byteLimit, maxVideoBytes);
    const remainingMs = () => deadline - now();

    let proxy = null;
    let workDir = null;
    let cookieDir = null;
    try {
      try {
        proxy = await createProxy({
          ...(lookup ? { lookup } : {}),
          ...(connect ? { connect } : {}),
          ...(videoMihomo ? { mihomo: true } : {})
        });
      } catch {
        return failed("platform_isolation_unavailable", true);
      }
      workDir = path.join(stagingRoot, "work");
      await mkdir(path.join(workDir, "home"), { recursive: true, mode: 0o700 });
      await mkdir(path.join(workDir, "tmp"), { recursive: true, mode: 0o700 });
      const env = toolEnvironment(workDir, proxy.url);
      let cookiesFile = null;
      if (recognized.platform === "youtube" && typeof youtubeCookies === "string" && youtubeCookies) {
        cookiesFile = await prepareYoutubeCookies(youtubeCookies, workDir);
        if (!cookiesFile) return failed("youtube_cookies_invalid", false);
        cookieDir = path.dirname(cookiesFile);
      }
      const failureContext = { platform: recognized.platform, cookiesConfigured: Boolean(cookiesFile) };

      const fetchMetadata = async () => {
        const timeoutMs = Math.min(remainingMs(), metadataTimeoutMs);
        if (timeoutMs <= 0) return { failure: failed("platform_timeout", true) };
        const outcome = await runChild(executable, metadataArgs(url, proxy.url, jsRuntime, cookiesFile), {
          env, cwd: workDir, signal, timeoutMs,
          stdoutLimit: metadataStdoutLimit,
          stderrLimit: PLATFORM_ADAPTER_LIMITS.stderrLimitBytes,
          enforceStdoutLimit: true
        });
        if (outcome.kind === "aborted") return { failure: failed("aborted", true) };
        if (outcome.kind === "timeout") return { failure: failed("platform_timeout", true) };
        if (outcome.kind === "output_limit") return { failure: failed("platform_metadata_too_large", false) };
        if (outcome.kind === "error") {
          return outcome.code === "ENOENT" || outcome.code === "ENOTDIR"
            ? { failure: failed("platform_tool_unavailable", true) }
            : { failure: failed("platform_failed", true) };
        }
        if (outcome.kind !== "exit" || outcome.code !== 0) {
          return { failure: classifyToolFailure(outcome.stderr, proxy, failureContext) };
        }
        let metadata;
        try {
          metadata = JSON.parse(String(outcome.stdout ?? "").trim());
        } catch {
          if (recognized.platform === "youtube" && looksLikeYoutubeLoginRequired(outcome.stderr)) {
            return { failure: failed("youtube_login_required", true) };
          }
          if (failureContext.cookiesConfigured && looksLikeCookieFileError(outcome.stderr)) {
            return { failure: failed("youtube_cookies_invalid", false) };
          }
          return { failure: failed("platform_invalid_metadata", false) };
        }
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
          return { failure: failed("platform_invalid_metadata", false) };
        }
        if (metadata._type === "playlist" || Array.isArray(metadata.entries)) {
          return { failure: failed("platform_unsupported_target", false) };
        }
        const liveStatus = String(metadata.live_status ?? "").toLowerCase();
        if (metadata.is_live === true || liveStatus === "is_live" || liveStatus === "is_upcoming") {
          return { failure: failed("platform_live_unsupported", false) };
        }
        const normalized = normalizePlatformCandidates(metadata);
        if (!normalized) return { failure: failed("platform_invalid_metadata", false) };
        return { metadata: normalized };
      };

      const first = await fetchMetadata();
      if (first.failure) return first.failure;
      let normalized = first.metadata;
      const selectFor = metadata => selectPlatformFormat({
        formats: metadata.formats,
        durationMs: metadata.durationMs,
        maxDurationMs,
        byteLimit
      });
      let selection = selectFor(normalized);
      const needsRecheck = selection.ok
        ? selection.needsSizeRecheck === true
        : selection.code === "size_unknown";
      if (needsRecheck) {
        const recheck = await fetchMetadata();
        if (recheck.failure) {
          const fallbackAllowed = selection.ok && RECHECK_FALLBACK_REASONS.has(recheck.failure.reason);
          if (!fallbackAllowed) return recheck.failure;
        } else {
          const merged = mergePlatformCandidates(normalized, recheck.metadata);
          normalized = merged;
          selection = selectFor(merged);
        }
      }
      if (!selection.ok) return mapSelectionFailure(selection.code, byteLimit, maxVideoBytes);

      const formatSelector = selection.formatSelector;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\+[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/u.test(formatSelector)) {
        return failed("platform_format_unavailable", false);
      }
      const outputTemplate = path.join(workDir, "media.%(ext)s");
      const args = downloadArgs({
        url, proxyUrl: proxy.url, formatSelector, outputTemplate, byteLimit, ffmpegPath: ffmpeg, jsRuntime, cookiesFile
      });

      let activeControl = null;
      let budgetExceeded = null;
      let checking = false;
      const monitor = setInterval(async () => {
        if (checking || budgetExceeded || !activeControl) return;
        checking = true;
        try {
          const total = await treeBytes(workDir);
          if (Number.isFinite(maxVideoBytes) && total > maxVideoBytes) {
            budgetExceeded = "too_large";
            activeControl?.kill("budget");
          } else if (total > byteLimit) {
            budgetExceeded = "storage_full";
            activeControl?.kill("budget");
          }
        } finally {
          checking = false;
        }
      }, Math.max(10, monitorIntervalMs));
      monitor.unref?.();
      const timeoutMs = remainingMs();
      let outcome;
      try {
        if (timeoutMs <= 0) return failed("platform_timeout", true);
        outcome = await runChild(executable, args, {
          env, cwd: workDir, signal, timeoutMs,
          stdoutLimit: PLATFORM_ADAPTER_LIMITS.downloadOutputLimitBytes,
          stderrLimit: PLATFORM_ADAPTER_LIMITS.stderrLimitBytes,
          onControl: control => { activeControl = control; }
        });
      } finally {
        clearInterval(monitor);
      }
      if (budgetExceeded) return failed(budgetExceeded, budgetExceeded === "storage_full");
      if (outcome.kind === "aborted") return failed("aborted", true);
      if (outcome.kind === "timeout") return failed("platform_timeout", true);
      if (outcome.kind === "error") {
        return outcome.code === "ENOENT" || outcome.code === "ENOTDIR"
          ? failed("platform_tool_unavailable", true)
          : failed("platform_failed", true);
      }
      if (outcome.kind !== "exit" || outcome.code !== 0) {
        return classifyToolFailure(outcome.stderr, proxy, failureContext);
      }

      const outputPath = path.join(workDir, "media.mp4");
      const outputInfo = await lstat(outputPath).catch(() => null);
      if (!outputInfo?.isFile() || outputInfo.isSymbolicLink() || outputInfo.size < 1) {
        return failed("platform_invalid_output", false);
      }
      if (outputInfo.size > maxVideoBytes) return failed("too_large", false);
      if (outputInfo.size > byteLimit) return failed("storage_full", true);
      const totalWork = await treeBytes(workDir);
      if (totalWork > maxVideoBytes) return failed("too_large", false);
      if (totalWork > byteLimit) return failed("storage_full", true);
      const realWork = await realpath(workDir).catch(() => null);
      const realOutput = await realpath(outputPath).catch(() => null);
      if (!realWork || !realWork.startsWith(stagingRoot + path.sep) ||
          !realOutput || realOutput !== path.join(realWork, "media.mp4")) {
        return failed("platform_invalid_output", false);
      }
      const target = path.join(stagingRoot, "platform.mp4");
      const existing = await lstat(target).catch(error => error?.code === "ENOENT" ? null : error);
      if (existing) return failed("platform_invalid_output", false);
      await rename(outputPath, target);
      try { await chmod(target, 0o600); } catch {}
      return {
        status: "staged",
        file: target,
        metadata: {
          title: normalized.title,
          platform: recognized.platform,
          workId: recognized.workId,
          expectAudio: selection.hasAudio === true,
          durationMs: normalized.durationMs ?? null,
          selected: {
            targetShortSide: PLATFORM_TARGET_SHORT_SIDE,
            shortSide: selection.shortSide,
            width: selection.width,
            height: selection.height,
            videoFormatId: selection.videoFormatId,
            audioFormatId: selection.audioFormatId,
            formatSelector: selection.formatSelector,
            requiresMerge: selection.requiresMerge,
            hasAudio: selection.hasAudio,
            estimatedBytes: selection.estimatedBytes
          }
        }
      };
    } finally {
      if (proxy) await Promise.resolve(proxy.close?.()).catch(() => {});
      if (cookieDir) await rm(cookieDir, { recursive: true, force: true }).catch(() => {});
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    async download(job = {}) {
      try {
        return await runDownload(job);
      } catch (error) {
        if (error?.code === "ENOSPC" || error?.code === "EDQUOT") return failed("storage_full", true);
        return failed("platform_failed", true);
      }
    }
  };
}
