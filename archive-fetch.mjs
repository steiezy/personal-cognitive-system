import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { urlToHttpOptions } from "node:url";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { displayUrl, isPublicAddress, validateUrlSyntax } from "./archive-policy.mjs";
import { extractArticle } from "./archive-extract.mjs";
import { decidePageKind, hasPasswordInput, inspectPageSignals, parsePageDocument } from "./archive-classify.mjs";
import { rasterImageType } from "./images.mjs";

export const ARCHIVE_LIMITS = Object.freeze({
  maxRedirects: 5,
  requestTimeoutMs: 15000,
  jobTimeoutMs: 25000,
  maxHtmlBytes: 2 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalImageBytes: 20 * 1024 * 1024,
  maxImages: 12,
  maxTextChars: 200000,
  maxBlocks: 5000,
  minTextChars: 30
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
    let address;
    let family;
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
      address = first.address;
      family = first.family ?? (address.includes(":") ? 6 : 4);
    } else {
      address = syntax.host;
      family = syntax.hostKind === "ipv6" ? 6 : 4;
      if (!isPublicAddress(address)) throw new ArchiveFetchError("blocked_address");
    }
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

export async function fetchArticlePage(urlString, options = {}) {
  const limits = options.limits ?? ARCHIVE_LIMITS;
  const response = await fetchPublicResource(urlString, {
    limits,
    maxBytes: limits.maxHtmlBytes,
    maxRedirects: limits.maxRedirects,
    timeoutMs: options.timeoutMs ?? limits.requestTimeoutMs,
    signal: options.signal,
    accept: "text/html,application/xhtml+xml;q=0.9",
    lookup: options.lookup,
    request: options.request
  });
  if (response.status !== 200) throw new ArchiveFetchError(`http_${response.status}`);
  const contentType = response.headers["content-type"] ?? "";
  const baseType = contentType.split(";")[0].trim().toLowerCase();
  if (baseType !== "text/html" && baseType !== "application/xhtml+xml") {
    throw new ArchiveFetchError("unsupported_format");
  }
  const html = decodeHtml(response.body, contentType);
  const forceArticle = options.forceArticle === true;
  const sourceDocument = parsePageDocument(html);
  if (hasPasswordInput(sourceDocument)) throw new ArchiveFetchError("login_required");
  const signals = inspectPageSignals(sourceDocument, response.finalUrl.href);
  const early = decidePageKind(signals, { extracted: null, extractionError: null, forceArticle });
  if (!forceArticle && early.kind === "bookmark") return bookmarkResult(signals, response.finalUrl);

  let extracted = null;
  let extractionError = null;
  try {
    extracted = extractArticle(html, { url: response.finalUrl.href, limits });
  } catch (error) {
    extractionError = error;
    if (error?.code === "login_required") throw new ArchiveFetchError("login_required");
    if (error?.code === "too_large") throw new ArchiveFetchError("too_large");
  }
  const decision = decidePageKind(signals, { extracted, extractionError, forceArticle });
  if (decision.kind === "bookmark") return bookmarkResult(signals, response.finalUrl);
  if (decision.kind === "uncertain" || !extracted) {
    return {
      kind: "uncertain",
      reasonCode: decision.kind === "uncertain" ? decision.reasonCode : "extraction_unreliable",
      title: signals.metadata.title || "",
      sourceUrl: displayUrl(response.finalUrl)
    };
  }
  return {
    ...extracted,
    kind: "article",
    sourceUrl: displayUrl(response.finalUrl)
  };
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
