// QA-only video fixtures, controlled streaming transport and validation helpers.
// Synthetic media is generated into temporary directories at test time; no
// media or machine-specific FFmpeg path is stored in the repository.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { VideoValidationError } from "../../archive-video.mjs";

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function resolveFfmpeg(explicitPath = process.env.JOURNAL_FFMPEG || "") {
  const candidates = [];
  if (typeof explicitPath === "string" && explicitPath.trim()) candidates.push(explicitPath.trim());
  if (!candidates.includes("ffmpeg")) candidates.push("ffmpeg");
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["-version"], {
      encoding: "utf8", timeout: 8000, windowsHide: true
    });
    if (result.status === 0 && /ffmpeg version/iu.test(result.stdout || "")) return candidate;
  }
  return null;
}

export function ffmpegVersion(executable) {
  const result = spawnSync(executable, ["-version"], { encoding: "utf8", timeout: 8000, windowsHide: true });
  if (result.status !== 0) throw new Error("ffmpeg -version failed: " + (result.stderr || result.error?.message || ""));
  return String(result.stdout || "").split(/\r?\n/u)[0].trim();
}

export function runFfmpeg(executable, args, { timeout = 60000 } = {}) {
  const result = spawnSync(executable, args, {
    windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024, encoding: null
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error("ffmpeg exited " + result.status + ": " + Buffer.from(result.stderr ?? []).toString("utf8").slice(0, 400));
  }
  return {
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? []),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? [])
  };
}

export async function generateVideoFixtures(ffmpegPath, dir) {
  await mkdir(dir, { recursive: true });
  const generate = async (name, args) => {
    const filePath = path.join(dir, name);
    runFfmpeg(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", ...args, filePath]);
    const body = await readFile(filePath);
    return { name, path: filePath, body, sha256: sha256Hex(body), size: body.length };
  };
  const redBlue = [
    "-f", "lavfi", "-i", "color=c=red:s=320x240:d=1.5:r=10",
    "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1.5:r=10"
  ];
  const concatAv = "[0:v][1:v]concat=n=2:v=1:a=0[v]";
  const av = await generate("av.mp4", [
    ...redBlue,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3",
    "-filter_complex", concatAv,
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-c:a", "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart"
  ]);
  const noaudio = await generate("noaudio.mp4", [
    ...redBlue,
    "-filter_complex", concatAv,
    "-map", "[v]",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-an", "-movflags", "+faststart"
  ]);
  const alt = await generate("alt.mp4", [
    "-f", "lavfi", "-i", "color=c=green:s=160x120:d=1:r=10",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=44100:duration=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-c:a", "aac", "-b:a", "48k", "-shortest", "-movflags", "+faststart"
  ]);
  const audioOnly = await generate("audio.m4a", [
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
    "-c:a", "aac", "-b:a", "64k"
  ]);
  const cover = await generate("cover.mp4", [
    "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1:r=10",
    "-frames:v", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an"
  ]);
  const otherCodec = await generate("other-codec.mp4", [
    "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1:r=10",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1",
    "-c:v", "mpeg4", "-q:v", "6", "-c:a", "aac", "-shortest"
  ]);
  const mp3audio = await generate("mp3audio.mp4", [
    "-f", "lavfi", "-i", "color=c=red:s=320x240:d=1.5:r=10",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-c:a", "libmp3lame", "-shortest", "-movflags", "+faststart"
  ]);
  const truncatedBody = av.body.subarray(0, Math.floor(av.body.length * 0.55));
  const truncatedPath = path.join(dir, "truncated.mp4");
  await writeFile(truncatedPath, truncatedBody);
  const truncated = {
    name: "truncated.mp4", path: truncatedPath, body: truncatedBody,
    sha256: sha256Hex(truncatedBody), size: truncatedBody.length
  };
  return { dir, ffmpegPath, av, noaudio, alt, audioOnly, cover, otherCodec, mp3audio, truncated };
}

export function expectedFixtureMeta(fixture) {
  if (fixture.name === "av.mp4") {
    return { container: "mp4", videoCodec: "h264", audioCodec: "aac", hasAudio: true, width: 320, height: 240, durationMs: 3000, frameCount: 30 };
  }
  if (fixture.name === "noaudio.mp4") {
    return { container: "mp4", videoCodec: "h264", audioCodec: null, hasAudio: false, width: 320, height: 240, durationMs: 3000, frameCount: 30 };
  }
  if (fixture.name === "alt.mp4") {
    return { container: "mp4", videoCodec: "h264", audioCodec: "aac", hasAudio: true, width: 160, height: 120, durationMs: 1000, frameCount: 10 };
  }
  if (fixture.name === "cover.mp4") {
    return { container: "mp4", videoCodec: "h264", audioCodec: null, hasAudio: false, width: 160, height: 120, durationMs: 1000, frameCount: 1 };
  }
  return null;
}

// Deterministic validator that derives metadata from the staged bytes so tests
// can exercise archive flows without a local FFmpeg binary.
export function makeFixtureValidator(fixtures, { onValidate } = {}) {
  const bySha = new Map(Object.values(fixtures).filter(item => item?.sha256).map(item => [item.sha256, item]));
  const calls = [];
  async function validateVideo(filePath, options = {}) {
    const entry = { filePath, options };
    calls.push(entry);
    if (onValidate) {
      const handled = await onValidate({ filePath, ...options, calls });
      if (handled !== undefined) return handled;
    }
    const data = await readFile(filePath);
    const fixture = bySha.get(sha256Hex(data));
    if (!fixture) throw new VideoValidationError("video_invalid");
    const meta = fixture.meta ?? expectedFixtureMeta(fixture);
    if (!meta) throw new VideoValidationError("video_invalid");
    return meta;
  }
  validateVideo.calls = calls;
  return validateVideo;
}

function createMockResponse(spec) {
  const body = Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body ?? "");
  const stream = new Readable({ read() {} });
  stream.statusCode = spec.status ?? 200;
  stream.headers = spec.headers ?? {};
  stream.complete = false;
  const state = { bytesSent: 0, completed: false, aborted: false, stalled: false };
  stream.qaState = state;
  let cancelled = false;
  let abortResolve;
  const abortPromise = new Promise(resolve => { abortResolve = resolve; });
  const timers = new Set();
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    state.aborted = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    abortResolve();
    if (!state.completed && typeof spec.onAbort === "function") {
      try { spec.onAbort(state); } catch {}
    }
    if (!stream.destroyed) {
      try { Readable.prototype.destroy.call(stream); } catch {}
    }
  };
  stream._qaCancel = cancel;
  stream.destroy = () => { cancel(); return stream; };
  const waitMs = ms => new Promise(resolve => {
    const timer = setTimeout(() => { timers.delete(timer); resolve(); }, ms);
    timers.add(timer);
  });
  const waitUntil = ms => Promise.race([waitMs(ms), abortPromise]);
  const waitGate = gate => Promise.race([Promise.resolve(gate), abortPromise]);
  const pump = async () => {
    if (spec.holdBefore) await waitGate(spec.holdBefore);
    if (cancelled) return;
    const chunkSize = Number.isInteger(spec.chunkSize) && spec.chunkSize > 0
      ? spec.chunkSize : Math.max(1, body.length);
    let offset = 0;
    let held = false;
    while (!cancelled) {
      if (Number.isInteger(spec.holdAfterBytes) && !held && offset >= spec.holdAfterBytes) {
        held = true;
        if (spec.holdGate) await waitGate(spec.holdGate);
        if (cancelled) return;
      }
      if (Number.isInteger(spec.stallAtBytes) && offset >= spec.stallAtBytes) {
        state.stalled = true;
        return;
      }
      if (offset >= body.length) break;
      const end = Math.min(body.length, offset + chunkSize);
      const chunk = body.subarray(offset, end);
      offset = end;
      state.bytesSent = offset;
      try { stream.push(chunk); } catch { return; }
      if (Number.isFinite(spec.chunkDelayMs) && spec.chunkDelayMs > 0) {
        await waitUntil(spec.chunkDelayMs);
        if (cancelled) return;
      }
    }
    if (cancelled) return;
    stream.complete = true;
    state.completed = true;
    try { spec.onDone?.(state); } catch {}
    try { stream.push(null); } catch {}
  };
  pump().catch(error => {
    if (!cancelled) {
      try { Readable.prototype.destroy.call(stream, error); } catch {}
    }
  });
  return stream;
}

// Minimal streaming HTTP/DNS transport. A route may return:
// { status, headers, body, delayMs, chunkSize, chunkDelayMs, holdBefore,
//   holdAfterBytes, holdGate, stallAtBytes, error, onDone, onAbort }
export function createVideoTransport(handler, { lookup: lookupOverride, hostRecords } = {}) {
  const requests = [];
  const lookups = [];
  const responses = [];
  const handlerFn = typeof handler === "function" ? handler : () => handler;

  async function lookup(hostname, options) {
    lookups.push({ hostname, options });
    if (lookupOverride) {
      const result = await lookupOverride(hostname, options);
      if (result instanceof Error) throw result;
      return result;
    }
    if (hostRecords && Object.hasOwn(hostRecords, hostname)) {
      const result = hostRecords[hostname];
      if (result instanceof Error) throw result;
      return result;
    }
    return [{ address: "93.184.216.34", family: 4 }];
  }

  function request(options, callback) {
    requests.push(options);
    const req = new EventEmitter();
    let destroyed = false;
    let response = null;
    let startTimer = null;
    let releaseResponseGate = null;
    const responseGateAbort = new Promise(resolve => { releaseResponseGate = resolve; });
    req.destroy = () => {
      destroyed = true;
      if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      releaseResponseGate?.();
      response?._qaCancel?.();
    };
    req.end = () => {
      Promise.resolve().then(async () => {
        if (destroyed) return;
        let spec;
        try {
          spec = await handlerFn(options);
        } catch (error) {
          if (!destroyed) req.emit("error", error);
          return;
        }
        if (destroyed) return;
        if (spec instanceof Error) spec = { error: spec };
        if (spec?.error) {
          req.emit("error", spec.error);
          return;
        }
        if (spec?.responseGate) {
          await Promise.race([Promise.resolve(spec.responseGate), responseGateAbort]);
          if (destroyed) return;
        }
        const deliver = () => {
          if (destroyed) return;
          response = createMockResponse(spec ?? {});
          responses.push(response);
          callback(response);
        };
        const delayMs = Number.isFinite(spec?.delayMs) ? spec.delayMs : 0;
        if (delayMs > 0) startTimer = setTimeout(() => { startTimer = null; deliver(); }, delayMs);
        else deliver();
      });
    };
    return req;
  }

  return { requests, lookups, responses, lookup, request };
}

export async function inspectDecodedAv(ffmpegPath, filePath) {
  const frameAt = seconds => {
    const { stdout } = runFfmpeg(ffmpegPath, [
      "-v", "error", "-ss", String(seconds), "-i", filePath,
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"
    ]);
    if (stdout.length < 320 * 240 * 3) throw new Error("decoded frame too small: " + stdout.length);
    const index = ((240 >> 1) * 320 + (320 >> 1)) * 3;
    return { r: stdout[index], g: stdout[index + 1], b: stdout[index + 2] };
  };
  const first = frameAt(0.3);
  const second = frameAt(2.2);
  const { stdout: pcmBuffer } = runFfmpeg(ffmpegPath, [
    "-v", "error", "-i", filePath, "-vn", "-t", "1",
    "-ac", "1", "-ar", "16000", "-f", "f32le", "-"
  ]);
  const copied = pcmBuffer.buffer.slice(pcmBuffer.byteOffset, pcmBuffer.byteOffset + pcmBuffer.length);
  const samples = new Float32Array(copied);
  let sumSquares = 0;
  let crossings = 0;
  let previous = samples[0] ?? 0;
  for (const sample of samples) {
    sumSquares += sample * sample;
    if ((previous < 0 && sample >= 0) || (previous >= 0 && sample < 0)) crossings++;
    previous = sample;
  }
  const seconds = samples.length / 16000;
  return {
    first,
    second,
    rms: Math.sqrt(sumSquares / Math.max(1, samples.length)),
    approxHz: seconds > 0 ? crossings / 2 / seconds : 0,
    samples: samples.length
  };
}
