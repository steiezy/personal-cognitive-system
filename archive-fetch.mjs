import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { urlToHttpOptions } from "node:url";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { displayUrl, isPublicAddress, validateUrlSyntax } from "./archive-policy.mjs";
import { extractArticle } from "./archive-extract.mjs";
import { decidePageKind, hasPasswordInput, inspectPageSignals, parsePageDocument } from "./archive-classify.mjs";
import { isIsoBmffMp4 } from "./archive-video.mjs";
import { rasterImageType } from "./images.mjs";

export const ARCHIVE_LIMITS = Object.freeze({
  maxRedirects: 5,
  requestTimeoutMs: 15000,
  jobTimeoutMs: 25000,
  maxHtmlBytes: 2 * 1024 * 1024,
  maxImageBytes: 20 * 1024 * 1024,
  maxTotalImageBytes: 80 * 1024 * 1024,
  maxImages: 12,
  maxTextChars: 200000,
  maxBlocks: 5000,
  minTextChars: 30,
  maxVideoBytes: 2 * 1024 * 1024 * 1024,
  maxVideoDurationMs: 2 * 60 * 60 * 1000,
  videoJobTimeoutMs: 60 * 60 * 1000,
  videoProbeTimeoutMs: 30 * 1000,
  videoValidationTimeoutMs: 20 * 60 * 1000,
  maxArchiveDiskBytes: 32 * 1024 * 1024 * 1024,
  minFreeDiskBytes: 2 * 1024 * 1024 * 1024,
  maxPlatformTrackBytes: 2 * 1024 * 1024 * 1024,
  maxPlatformMergePeakBytes: 4 * 1024 * 1024 * 1024,
  maxConcurrentJobs: 3,
  maxConcurrentVideos: 1
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const VIDEO_CANDIDATE_TYPES = new Set(["application/mp4", "application/binary"]);
const GENERIC_BINARY_TYPES = new Set(["application/octet-stream", "binary/octet-stream"]);
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

export class ArchiveFetchError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = "ArchiveFetchError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

function defaultRequest(options, callback) {
  return (options.protocol === "https:" ? https : http).request(options, callback);
}

function pinnedLookup(address, family) {
  return (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

function mappedError(error) {
  if (error instanceof ArchiveFetchError) return error;
  const code = typeof error?.code === "string" ? error.code : "";
  if (code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") || code.includes("CERT") ||
      code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
    return new ArchiveFetchError("tls_error");
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_FAIL") return new ArchiveFetchError("dns_failed");
  return new ArchiveFetchError("network_error");
}

function normalizeHeaders(headers) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    normalized[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
  }
  return normalized;
}

function baseContentType(value) {
  return String(value ?? "").split(";")[0].trim().toLowerCase();
}

function isHtmlContentType(type) {
  return HTML_TYPES.has(type);
}

function isVideoCandidateType(type) {
  return type.startsWith("video/") || VIDEO_CANDIDATE_TYPES.has(type) || GENERIC_BINARY_TYPES.has(type) || type === "";
}

function videoTitleFromUrl(url) {
  let name = "";
  try {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length) name = decodeURIComponent(segments[segments.length - 1]);
  } catch {
    name = "";
  }
  name = Array.from(name)
    .filter(character => {
      const code = character.codePointAt(0);
      return code > 31 && code !== 127;
    })
    .join("")
    .trim()
    .slice(0, 200);
  return name || "视频";
}

async function resolvePublicHost(syntax, lookup, deadline, signal) {
  if (syntax.hostKind === "domain") {
    let records;
    let lookupTimer = null;
    const lookupBudget = deadline - Date.now();
    if (lookupBudget <= 0) throw new ArchiveFetchError("timeout");
    try {
      records = await Promise.race([
        Promise.resolve(lookup(syntax.host, { all: true, verbatim: true })),
        new Promise((_, reject) => {
          lookupTimer = setTimeout(() => reject(new ArchiveFetchError("timeout")), lookupBudget);
        })
      ]);
    } catch (error) {
      if (error instanceof ArchiveFetchError) throw error;
      throw new ArchiveFetchError("dns_failed");
    } finally {
      if (lookupTimer) clearTimeout(lookupTimer);
    }
    if (signal?.aborted) throw new ArchiveFetchError("aborted");
    const list = Array.isArray(records) ? records : records ? [records] : [];
    if (!list.length) throw new ArchiveFetchError("dns_failed");
    for (const record of list) {
      const candidate = record?.address;
      const candidateFamily = record?.family ?? (typeof candidate === "string" && candidate.includes(":") ? 6 : 4);
      if (typeof candidate !== "string" || !isPublicAddress(candidate) ||
          (candidateFamily !== 4 && candidateFamily !== 6)) {
        throw new ArchiveFetchError("blocked_address");
      }
    }
    const first = list[0];
    return {
      address: first.address,
      family: first.family ?? (first.address.includes(":") ? 6 : 4)
    };
  }
  if (!isPublicAddress(syntax.host)) throw new ArchiveFetchError("blocked_address");
  return { address: syntax.host, family: syntax.hostKind === "ipv6" ? 6 : 4 };
}

function performRequest(url, { address, family, maxBytes, timeoutMs, signal, accept, request }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let res = null;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        try { res?.destroy?.(); } catch {}
        try { req?.destroy?.(); } catch {}
        reject(error);
        return;
      }
      resolve(value);
    };
    const onAbort = () => finish(new ArchiveFetchError("aborted"));
    if (signal?.aborted) {
      finish(new ArchiveFetchError("aborted"));
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(new ArchiveFetchError("timeout")), Math.max(1, timeoutMs));

    const base = urlToHttpOptions(url);
    const headers = {
      "user-agent": "ShijiArchive/1.0",
      "accept": accept,
      "accept-encoding": "gzip, deflate, br",
      "connection": "close"
    };
    const options = {
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port,
      path: url.pathname + url.search,
      method: "GET",
      headers,
      lookup: pinnedLookup(address, family),
      agent: false,
      ...(url.protocol === "https:" && base.servername ? { servername: base.servername } : {})
    };
    try {
      req = request(options, response => {
        res = response;
        handleResponse(response);
      });
    } catch (error) {
      finish(mappedError(error));
      return;
    }
    req.on?.("error", error => {
      if (!settled) finish(mappedError(error));
    });
    req.end?.();

    function handleResponse(response) {
      const status = Number(response.statusCode ?? 0);
      const headers = normalizeHeaders(response.headers);
      if (REDIRECT_STATUSES.has(status)) {
        try { response.destroy?.(); } catch {}
        finish(null, { status, headers, body: Buffer.alloc(0), redirectLocation: headers.location ?? null });
        return;
      }
      const rawLimit = maxBytes * 2;
      const declared = Number(headers["content-length"]);
      if (Number.isFinite(declared) && declared > rawLimit) {
        finish(new ArchiveFetchError("too_large"));
        return;
      }
      let stream = response;
      const encoding = String(headers["content-encoding"] ?? "").trim().toLowerCase();
      if (encoding && encoding !== "identity") {
        if (encoding === "gzip" || encoding === "x-gzip") stream = response.pipe(createGunzip());
        else if (encoding === "deflate") stream = response.pipe(createInflate());
        else if (encoding === "br") stream = response.pipe(createBrotliDecompress());
        else {
          finish(new ArchiveFetchError("unsupported_encoding"));
          return;
        }
        stream.on("error", error => finish(mappedError(error)));
      }
      const chunks = [];
      let total = 0;
      stream.on("data", chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > maxBytes) {
          finish(new ArchiveFetchError("too_large"));
          return;
        }
        chunks.push(buffer);
      });
      stream.on("end", () => finish(null, { status, headers, body: Buffer.concat(chunks) }));
      stream.on("error", error => finish(mappedError(error)));
      response.on?.("error", error => finish(mappedError(error)));
      response.on?.("aborted", () => finish(new ArchiveFetchError("network_error")));
      response.on?.("close", () => {
        if (!settled && response.complete === false) finish(new ArchiveFetchError("network_error"));
      });
    }
  });
}

export async function fetchPublicResource(input, options = {}) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const maxBytes = options.maxBytes ?? limits.maxHtmlBytes;
  const maxRedirects = options.maxRedirects ?? limits.maxRedirects;
  const timeoutMs = options.timeoutMs ?? limits.requestTimeoutMs;
  const lookup = options.lookup ?? dnsLookup;
  const request = options.request ?? defaultRequest;
  const signal = options.signal;
  const accept = options.accept ?? "*/*";
  const deadline = Date.now() + timeoutMs;
  let current = String(input ?? "");

  for (let redirects = 0; ; redirects++) {
    if (signal?.aborted) throw new ArchiveFetchError("aborted");
    const syntax = validateUrlSyntax(current);
    if (!syntax.ok) throw new ArchiveFetchError(syntax.code);
    const { address, family } = await resolvePublicHost(syntax, lookup, deadline, signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ArchiveFetchError("timeout");
    const response = await performRequest(syntax.url, {
      address, family, maxBytes, timeoutMs: remaining, signal, accept, request
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      if (!response.redirectLocation) throw new ArchiveFetchError(`http_${response.status}`);
      if (redirects >= maxRedirects) throw new ArchiveFetchError("too_many_redirects");
      try {
        current = new URL(response.redirectLocation, syntax.url).href;
      } catch {
        throw new ArchiveFetchError("invalid_url");
      }
      continue;
    }
    return {
      status: response.status,
      headers: response.headers,
      body: response.body,
      finalUrl: syntax.url
    };
  }
}

function requestStreamResponse(url, { address, family, timeoutMs, signal, accept, request }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let res = null;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const destroyBoth = () => {
      try { res?.destroy?.(); } catch {}
      try { req?.destroy?.(); } catch {}
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        destroyBoth();
        reject(error);
        return;
      }
      resolve(value);
    };
    const onAbort = () => finish(new ArchiveFetchError("aborted"));
    if (signal?.aborted) {
      finish(new ArchiveFetchError("aborted"));
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(new ArchiveFetchError("timeout")), Math.max(1, timeoutMs));

    const base = urlToHttpOptions(url);
    const headers = {
      "user-agent": "ShijiArchive/1.0",
      "accept": accept,
      "accept-encoding": "gzip, deflate, br",
      "connection": "close"
    };
    const options = {
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port,
      path: url.pathname + url.search,
      method: "GET",
      headers,
      lookup: pinnedLookup(address, family),
      agent: false,
      ...(url.protocol === "https:" && base.servername ? { servername: base.servername } : {})
    };
    try {
      req = request(options, response => {
        res = response;
        if (settled) {
          try { response.destroy?.(); } catch {}
          return;
        }
        const status = Number(response.statusCode ?? 0);
        const normalized = normalizeHeaders(response.headers);
        if (REDIRECT_STATUSES.has(status)) {
          try { response.destroy?.(); } catch {}
          finish(null, { redirect: true, status, location: normalized.location ?? null });
          return;
        }
        finish(null, { status, headers: normalized, response, destroy: destroyBoth });
      });
    } catch (error) {
      finish(mappedError(error));
      return;
    }
    req.on?.("error", error => finish(mappedError(error)));
    req.end?.();
  });
}

function pumpStream(source, options) {
  const {
    signal, destroy, totalTimeoutMs = 0, idleTimeoutMs = 0, initialTimeoutMs = 0, watch = [], onChunk
  } = options;
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    let ended = false;
    let processing = false;
    const listeners = [];
    const listen = (emitter, event, handler) => {
      if (typeof emitter?.on !== "function") return;
      emitter.on(event, handler);
      listeners.push([emitter, event, handler]);
    };
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const [emitter, event, handler] of listeners) {
        try { emitter?.removeListener?.(event, handler); } catch {}
      }
      listeners.length = 0;
    };
    const finish = (error) => {
      if (done) return;
      done = true;
      cleanup();
      if (error) {
        try { destroy?.(); } catch {}
        reject(error);
        return;
      }
      resolve();
    };
    const arm = ms => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(new ArchiveFetchError("timeout")), Math.max(1, ms));
    };
    const onAbort = () => finish(new ArchiveFetchError("aborted"));
    if (signal?.aborted) {
      finish(new ArchiveFetchError("aborted"));
      return;
    }
    if (typeof signal?.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
      listeners.push([signal, "abort", onAbort]);
    }
    const drain = async () => {
      if (processing || done) return;
      processing = true;
      try {
        while (!done) {
          const chunk = typeof source.read === "function" ? source.read() : null;
          if (chunk === null) break;
          if (idleTimeoutMs && timer) {
            clearTimeout(timer);
            timer = null;
          }
          await onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          if (idleTimeoutMs && !done) arm(idleTimeoutMs);
        }
      } catch (error) {
        finish(error);
        return;
      }
      processing = false;
      if (ended && !done) finish(null);
    };
    const onError = error => finish(mappedError(error));
    const onAborted = () => finish(new ArchiveFetchError("network_error"));
    const onClose = eventSource => () => {
      if (!done && eventSource.complete === false) finish(new ArchiveFetchError("network_error"));
    };
    listen(source, "readable", () => { void drain(); });
    listen(source, "end", () => {
      ended = true;
      if (!processing) finish(null);
    });
    listen(source, "error", onError);
    listen(source, "aborted", onAborted);
    listen(source, "close", onClose(source));
    for (const extra of watch) {
      if (!extra || extra === source) continue;
      listen(extra, "error", onError);
      listen(extra, "aborted", onAborted);
      listen(extra, "close", onClose(extra));
    }
    if (initialTimeoutMs) arm(initialTimeoutMs);
    else if (totalTimeoutMs) arm(totalTimeoutMs);
    if (typeof source.readableEnded === "boolean" && source.readableEnded) ended = true;
    void drain();
  });
}

async function readHtmlBody(hop, { maxBytes, timeoutMs, signal }) {
  const { headers, response, destroy } = hop;
  const rawLimit = maxBytes * 2;
  const declared = Number(headers["content-length"]);
  if (Number.isFinite(declared) && declared > rawLimit) throw new ArchiveFetchError("too_large");
  const encoding = String(headers["content-encoding"] ?? "").trim().toLowerCase();
  let stream = response;
  const watch = [];
  if (encoding && encoding !== "identity") {
    if (encoding === "gzip" || encoding === "x-gzip") stream = response.pipe(createGunzip());
    else if (encoding === "deflate") stream = response.pipe(createInflate());
    else if (encoding === "br") stream = response.pipe(createBrotliDecompress());
    else throw new ArchiveFetchError("unsupported_encoding");
    watch.push(response);
  }
  const chunks = [];
  let total = 0;
  await pumpStream(stream, {
    signal,
    destroy,
    totalTimeoutMs: timeoutMs,
    watch,
    onChunk: async chunk => {
      total += chunk.length;
      if (total > maxBytes) throw new ArchiveFetchError("too_large");
      chunks.push(chunk);
    }
  });
  return Buffer.concat(chunks);
}

function readResponsePrefix(hop, { timeoutMs, signal }) {
  const { response, destroy } = hop;
  const maxBytes = 64;
  const step = 12;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let ended = false;
    let processing = false;
    const chunks = [];
    let total = 0;
    const listeners = [];
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const [emitter, event, handler] of listeners) {
        try { emitter?.removeListener?.(event, handler); } catch {}
      }
      listeners.length = 0;
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        try { destroy?.(); } catch {}
        reject(error);
        return;
      }
      resolve(value);
    };
    const onAbort = () => finish(new ArchiveFetchError("aborted"));
    if (signal?.aborted) {
      finish(new ArchiveFetchError("aborted"));
      return;
    }
    if (typeof signal?.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
      listeners.push([signal, "abort", onAbort]);
    }
    timer = setTimeout(() => finish(new ArchiveFetchError("timeout")), Math.max(1, timeoutMs));
    const prefix = () => Buffer.concat(chunks);
    const firstBoxReady = buffer => {
      if (buffer.length < 12) return false;
      const size = buffer.readUInt32BE(0);
      const type = buffer.toString("latin1", 4, 8);
      if (type !== "ftyp") return buffer.length >= maxBytes;
      if (size < 12) return true;
      const needed = Math.min(Math.max(size, 16), maxBytes);
      return buffer.length >= needed || buffer.length >= maxBytes;
    };
    const drain = async () => {
      if (processing || settled) return;
      processing = true;
      try {
        while (!settled) {
          const room = maxBytes - total;
          if (room <= 0) {
            finish(null, prefix());
            return;
          }
          const chunk = typeof response.read === "function" ? response.read(Math.min(step, room)) : null;
          if (chunk === null) break;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!buffer.length) break;
          chunks.push(buffer);
          total += buffer.length;
          const head = prefix();
          if (firstBoxReady(head)) {
            finish(null, head);
            return;
          }
        }
      } catch (error) {
        finish(mappedError(error));
        return;
      }
      processing = false;
      if (ended && !settled) finish(null, prefix());
    };
    const onReadable = () => { void drain(); };
    const onEnd = () => {
      ended = true;
      void drain();
    };
    const onError = error => finish(mappedError(error));
    const onAborted = () => finish(new ArchiveFetchError("network_error"));
    const onClose = () => {
      if (!settled && response.complete === false) finish(new ArchiveFetchError("network_error"));
    };
    const listen = (emitter, event, handler) => {
      if (typeof emitter?.on !== "function") return;
      emitter.on(event, handler);
      listeners.push([emitter, event, handler]);
    };
    listen(response, "readable", onReadable);
    listen(response, "end", onEnd);
    listen(response, "error", onError);
    listen(response, "aborted", onAborted);
    listen(response, "close", onClose);
    if (typeof response.readableEnded === "boolean" && response.readableEnded) ended = true;
    if (response.destroyed && !ended) {
      finish(new ArchiveFetchError("network_error"));
      return;
    }
    void drain();
  });
}

export function closeRecognition(handle) {
  if (!handle || !handle.archiveRecognition || handle.closed) return;
  handle.closed = true;
  try { handle.hop?.destroy?.(); } catch {}
  try { handle.hop?.response?.destroy?.(); } catch {}
  handle.prefix = null;
  handle.hop = null;
}

async function inspectFinalHop(hop, finalUrl, options, limits, deadline, signal) {
  const contentType = hop.headers["content-type"] ?? "";
  const baseType = baseContentType(contentType);
  if (isHtmlContentType(baseType)) {
    return {
      archiveRecognition: true,
      type: "web",
      finalUrl,
      contentType,
      headers: hop.headers,
      prefix: null,
      declaredBytes: null,
      hop,
      closed: false
    };
  }
  if (!isVideoCandidateType(baseType)) throw new ArchiveFetchError("unsupported_format");
  const encoding = String(hop.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") throw new ArchiveFetchError("unsupported_encoding");
  const maxVideoBytes = Number.isFinite(limits.maxVideoBytes) ? limits.maxVideoBytes : ARCHIVE_LIMITS.maxVideoBytes;
  const rawLength = hop.headers["content-length"];
  let declared = Number.NaN;
  if (typeof rawLength === "string" && /^\d+$/u.test(rawLength.trim())) {
    declared = Number(rawLength.trim());
  }
  if (Number.isFinite(declared) && declared > maxVideoBytes) {
    throw new ArchiveFetchError("too_large");
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ArchiveFetchError("timeout");
  const prefix = await readResponsePrefix(hop, { timeoutMs: remaining, signal });
  if (!isIsoBmffMp4(prefix.subarray(0, Math.min(prefix.length, 64)))) {
    throw new ArchiveFetchError("unsupported_format");
  }
  return {
    archiveRecognition: true,
    type: "video",
    finalUrl,
    contentType,
    headers: hop.headers,
    prefix,
    declaredBytes: Number.isFinite(declared) ? declared : null,
    hop,
    closed: false
  };
}

async function streamVideoBody(hop, finalUrl, options, limits, deadline, signal, pre = null) {
  const { headers, response, destroy } = hop;
  const encoding = String(headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") throw new ArchiveFetchError("unsupported_encoding");
  const maxVideoBytes = Number.isFinite(limits.maxVideoBytes) ? limits.maxVideoBytes : ARCHIVE_LIMITS.maxVideoBytes;
  const fallbackTimeout = Number.isFinite(limits.requestTimeoutMs)
    ? limits.requestTimeoutMs : ARCHIVE_LIMITS.requestTimeoutMs;
  const rawLength = headers["content-length"];
  let declared = Number.NaN;
  if (typeof rawLength === "string" && /^\d+$/u.test(rawLength.trim())) {
    declared = Number(rawLength.trim());
  }
  if (Number.isFinite(declared) && declared > maxVideoBytes) {
    throw new ArchiveFetchError("too_large");
  }
  const videoHooks = options.video;
  if (!videoHooks || typeof videoHooks.openStaging !== "function") {
    throw new ArchiveFetchError("internal_error");
  }
  const acquire = typeof videoHooks.acquire === "function"
    ? () => videoHooks.acquire()
    : async () => {};
  const hasher = createHash("sha256");
  let received = 0;
  let headChunks = [];
  let headLength = 0;
  let classified = false;
  let sink = null;
  let finished = false;
  const idleLimit = Number.isFinite(limits.videoIdleTimeoutMs) && limits.videoIdleTimeoutMs > 0
    ? limits.videoIdleTimeoutMs
    : fallbackTimeout;
  const initialTimeoutMs = Math.max(1, Math.min(idleLimit, deadline - Date.now()));
  try {
    const prefix = pre && Buffer.isBuffer(pre.prefix) && pre.prefix.length > 0 ? pre.prefix : null;
    if (pre && !prefix) throw new ArchiveFetchError("unsupported_format");
    if (prefix) {
      received += prefix.length;
      if (received > maxVideoBytes) throw new ArchiveFetchError("too_large");
      if (!isIsoBmffMp4(prefix.subarray(0, Math.min(prefix.length, 64)))) {
        throw new ArchiveFetchError("unsupported_format");
      }
      await acquire();
      sink = await videoHooks.openStaging({ declaredBytes: Number.isFinite(declared) ? declared : null });
      hasher.update(prefix);
      await sink.write(prefix);
      classified = true;
    }
    await pumpStream(response, {
      signal,
      destroy,
      initialTimeoutMs,
      idleTimeoutMs: idleLimit,
      onChunk: async chunk => {
        received += chunk.length;
        if (received > maxVideoBytes) throw new ArchiveFetchError("too_large");
        if (!classified) {
          headChunks.push(chunk);
          headLength += chunk.length;
          if (headLength < 12) return;
          const head = Buffer.concat(headChunks);
          if (!isIsoBmffMp4(head.subarray(0, Math.min(head.length, 64)))) {
            throw new ArchiveFetchError("unsupported_format");
          }
          classified = true;
          await acquire();
          sink = await videoHooks.openStaging({ declaredBytes: Number.isFinite(declared) ? declared : null });
          for (const buffered of headChunks) {
            hasher.update(buffered);
            await sink.write(buffered);
          }
          headChunks = [];
          return;
        }
        hasher.update(chunk);
        await sink.write(chunk);
      }
    });
    if (!classified || !sink) throw new ArchiveFetchError("unsupported_format");
    if (Number.isFinite(declared) && received !== declared) throw new ArchiveFetchError("incomplete_transfer");
    const sha256 = hasher.digest("hex");
    const file = await sink.finish(sha256);
    finished = true;
    return {
      kind: "video",
      sourceUrl: displayUrl(finalUrl),
      title: videoTitleFromUrl(finalUrl),
      file,
      sha256,
      size: received
    };
  } catch (error) {
    if (!finished && sink) {
      try { await sink.abort(); } catch {}
    }
    throw error;
  }
}

function decodeHtml(body, contentType) {
  let charset = "";
  const headerMatch = /charset\s*=\s*"?([^";\s]+)/iu.exec(contentType ?? "");
  if (headerMatch) charset = headerMatch[1];
  if (!charset) {
    const head = body.subarray(0, 4096).toString("latin1");
    const meta = /<meta[^>]+charset\s*=\s*["']?\s*([^"'\s/>;]+)/iu.exec(head);
    if (meta) charset = meta[1];
  }
  if (charset) {
    try {
      return new TextDecoder(charset).decode(body);
    } catch {}
  }
  return new TextDecoder("utf-8").decode(body);
}

function bookmarkResult(signals, finalUrl) {
  const meta = signals.metadata;
  const title = (meta.title || finalUrl.hostname || "未命名入口").slice(0, 300);
  const description = String(meta.description || "").slice(0, 500);
  const siteName = (meta.siteName || finalUrl.hostname).slice(0, 200);
  return {
    kind: "bookmark",
    title,
    description,
    siteName,
    sourceUrl: displayUrl(finalUrl)
  };
}

async function interpretHtmlPage(html, contentType, finalUrl, options) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const forceArticle = options.forceArticle === true;
  const sourceDocument = parsePageDocument(html);
  if (hasPasswordInput(sourceDocument)) throw new ArchiveFetchError("login_required");
  const signals = inspectPageSignals(sourceDocument, finalUrl.href);
  const early = decidePageKind(signals, { extracted: null, extractionError: null, forceArticle });
  if (!forceArticle && early.kind === "bookmark") return bookmarkResult(signals, finalUrl);

  let extracted = null;
  let extractionError = null;
  try {
    extracted = extractArticle(html, { url: finalUrl.href, limits });
  } catch (error) {
    extractionError = error;
    if (error?.code === "login_required") throw new ArchiveFetchError("login_required");
    if (error?.code === "too_large") throw new ArchiveFetchError("too_large");
  }
  const decision = decidePageKind(signals, { extracted, extractionError, forceArticle });
  if (decision.kind === "bookmark") return bookmarkResult(signals, finalUrl);
  if (decision.kind === "uncertain" || !extracted) {
    return {
      kind: "uncertain",
      reasonCode: decision.kind === "uncertain" ? decision.reasonCode : "extraction_unreliable",
      title: signals.metadata.title || "",
      sourceUrl: displayUrl(finalUrl)
    };
  }
  return {
    ...extracted,
    kind: "article",
    sourceUrl: displayUrl(finalUrl)
  };
}

async function openFinalHop(urlString, options, { deadline, signal }) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const maxRedirects = options.maxRedirects ?? limits.maxRedirects;
  const lookup = options.lookup ?? dnsLookup;
  const request = options.request ?? defaultRequest;
  const accept = "text/html,application/xhtml+xml;q=0.9,video/mp4;q=0.8,application/octet-stream;q=0.7,*/*;q=0.5";
  let current = String(urlString ?? "");

  for (let redirects = 0; ; redirects++) {
    if (signal?.aborted) throw new ArchiveFetchError("aborted");
    const syntax = validateUrlSyntax(current);
    if (!syntax.ok) throw new ArchiveFetchError(syntax.code);
    const { address, family } = await resolvePublicHost(syntax, lookup, deadline, signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ArchiveFetchError("timeout");
    const hop = await requestStreamResponse(syntax.url, {
      address, family, timeoutMs: remaining, signal, accept, request
    });
    if (hop.redirect) {
      if (!hop.location) throw new ArchiveFetchError(`http_${hop.status}`);
      if (redirects >= maxRedirects) throw new ArchiveFetchError("too_many_redirects");
      try {
        current = new URL(hop.location, syntax.url).href;
      } catch {
        throw new ArchiveFetchError("invalid_url");
      }
      continue;
    }
    if (hop.status !== 200) {
      try { hop.destroy?.(); } catch {}
      throw new ArchiveFetchError(`http_${hop.status}`);
    }
    return { hop, finalUrl: syntax.url };
  }
}

// Follow each redirect of a platform short link with the same public-address,
// credential and hop checks as article fetching, then stop after the final
// response headers without reading a body.
export async function resolveShortLinkUrl(urlString, options = {}) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const timeoutMs = options.timeoutMs ?? limits.requestTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  const { hop, finalUrl } = await openFinalHop(urlString, options, {
    deadline, signal: options.signal
  });
  try { hop.destroy?.(); } catch {}
  try { hop.response?.destroy?.(); } catch {}
  return { finalUrl: finalUrl.href };
}

async function consumeHandle(handle, expectedType, options, limits, deadline, signal) {
  const hop = handle.hop;
  try {
    if (expectedType === "web") {
      const body = await readHtmlBody(hop, {
        maxBytes: limits.maxHtmlBytes,
        timeoutMs: Math.max(1, deadline - Date.now()),
        signal
      });
      return await interpretHtmlPage(decodeHtml(body, handle.contentType), handle.contentType, handle.finalUrl, options);
    }
    return await streamVideoBody(hop, handle.finalUrl, options, limits, deadline, signal, {
      prefix: handle.prefix,
      declaredBytes: handle.declaredBytes
    });
  } finally {
    closeRecognition(handle);
  }
}

async function recognizeLink(urlString, options, limits) {
  const timeoutMs = options.timeoutMs ?? limits.requestTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  const signal = options.signal;
  const { hop, finalUrl } = await openFinalHop(urlString, options, { deadline, signal });
  try {
    return await inspectFinalHop(hop, finalUrl, options, limits, deadline, signal);
  } catch (error) {
    try { hop.destroy?.(); } catch {}
    try { hop.response?.destroy?.(); } catch {}
    throw error;
  }
}

async function consumeHandoff(options, limits, expectedType) {
  const handle = options.recognition;
  if (!handle || !handle.archiveRecognition || handle.closed) {
    throw new ArchiveFetchError("internal_error");
  }
  if (handle.type !== expectedType) return handle;
  const timeoutMs = options.timeoutMs ?? limits.requestTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  return await consumeHandle(handle, expectedType, options, limits, deadline, options.signal);
}

async function fetchFormal(urlString, options, limits, expectedType) {
  const timeoutMs = options.timeoutMs ?? limits.requestTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  const signal = options.signal;
  const { hop, finalUrl } = await openFinalHop(urlString, options, { deadline, signal });
  let handle;
  try {
    handle = await inspectFinalHop(hop, finalUrl, options, limits, deadline, signal);
  } catch (error) {
    try { hop.destroy?.(); } catch {}
    try { hop.response?.destroy?.(); } catch {}
    throw error;
  }
  if (handle.type !== expectedType) return handle;
  return await consumeHandle(handle, expectedType, options, limits, deadline, signal);
}

async function fetchLegacy(urlString, options, limits) {
  const timeoutMs = options.timeoutMs ?? limits.requestTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  const signal = options.signal;
  const { hop, finalUrl } = await openFinalHop(urlString, options, { deadline, signal });
  let handle;
  try {
    handle = await inspectFinalHop(hop, finalUrl, options, limits, deadline, signal);
  } catch (error) {
    try { hop.destroy?.(); } catch {}
    try { hop.response?.destroy?.(); } catch {}
    throw error;
  }
  return await consumeHandle(handle, handle.type, options, limits, deadline, signal);
}

export async function fetchArticlePage(urlString, options = {}) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const phase = options.archivePhase;
  if (phase === "recognize") return await recognizeLink(urlString, options, limits);
  if (phase === "web" || phase === "video") return await consumeHandoff(options, limits, phase);
  if (phase === "web-fetch") return await fetchFormal(urlString, options, limits, "web");
  if (phase === "video-fetch") return await fetchFormal(urlString, options, limits, "video");
  return await fetchLegacy(urlString, options, limits);
}

export async function fetchImageResource(urlString, options = {}) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const maxBytes = Math.min(limits.maxImageBytes, options.maxBytes ?? limits.maxImageBytes);
  const response = await fetchPublicResource(urlString, {
    limits,
    maxBytes,
    maxRedirects: limits.maxRedirects,
    timeoutMs: options.timeoutMs ?? limits.requestTimeoutMs,
    signal: options.signal,
    accept: "image/png,image/jpeg,image/gif,image/webp;q=0.9",
    lookup: options.lookup,
    request: options.request
  });
  if (response.status !== 200) throw new ArchiveFetchError(`http_${response.status}`);
  const type = rasterImageType(response.body.subarray(0, 32));
  if (!type) throw new ArchiveFetchError("unsupported_format");
  return {
    type,
    body: response.body,
    size: response.body.length,
    sha256: createHash("sha256").update(response.body).digest("hex")
  };
}
