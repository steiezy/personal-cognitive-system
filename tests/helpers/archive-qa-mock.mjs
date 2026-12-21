// QA-only fixtures: in-memory HTTP/DNS transport for archive tests.
// Production policy stays enabled; only the transport is replaced so no real
// network connection is ever made.
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
  "base64"
);
export const PNG_HASH = createHash("sha256").update(PNG).digest("hex");
export const PUBLIC_LOOKUP_RESULT = Object.freeze([{ address: "93.184.216.34", family: 4 }]);

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function fakeArticle(overrides = {}) {
  return {
    title: "合成文章",
    siteName: "合成站",
    sourceUrl: "https://blog.qatopic.dev/post",
    blocks: [
      { type: "heading", level: 1, text: "合成文章" },
      { type: "paragraph", text: "这是合成文章正文，足够长来通过内容和长度检查，并继续补充内容。" },
      { type: "paragraph", text: "第二段继续补充内容，用于验证本地正文与配图快照。" }
    ],
    images: [],
    omittedImages: 0,
    ...overrides
  };
}

export function htmlArticle({
  title = "合成文章标题",
  paragraphs = [
    "第一段合成正文，包含足够多的文字来通过正文抽取阈值，继续补充内容确保可以独立阅读。",
    "第二段合成正文，用于核对本地副本正文在断开原站后仍然完整可读。"
  ],
  body = "",
  head = ""
} = {}) {
  return "<!doctype html><html><head><meta charset=\"utf-8\"><title>" + title + "</title>" + head +
    "</head><body><article><h1>" + title + "</h1>" +
    paragraphs.map(text => "<p>" + text + "</p>").join("") + body +
    "</article></body></html>";
}

export function createMockTransport(handler) {
  const requests = [];
  const lookups = [];
  const handlerFn = typeof handler === "function" ? handler : () => handler;

  async function lookup(hostname, options) {
    lookups.push({ hostname, options });
    if (handler.lookup) {
      const result = await handler.lookup(hostname, options);
      if (result instanceof Error) throw result;
      return result;
    }
    if (handler.hostRecords && Object.hasOwn(handler.hostRecords, hostname)) {
      const result = handler.hostRecords[hostname];
      if (result instanceof Error) throw result;
      return result;
    }
    return PUBLIC_LOOKUP_RESULT;
  }

  function request(options, callback) {
    requests.push(options);
    const req = new EventEmitter();
    let destroyed = false;
    let timer = null;
    req.destroy = () => {
      destroyed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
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
        if (spec?.error) {
          req.emit("error", spec.error);
          return;
        }
        const delayMs = Number.isFinite(spec?.delay) ? spec.delay : 0;
        const deliver = () => {
          if (destroyed) return;
          if (spec?.errorAfterDelay) {
            req.emit("error", spec.errorAfterDelay);
            return;
          }
          const response = Readable.from([spec?.body ?? Buffer.alloc(0)]);
          response.statusCode = spec?.status ?? 200;
          response.headers = spec?.headers ?? {};
          response.complete = true;
          response.destroy = () => {
            destroyed = true;
            try {
              Readable.prototype.destroy.call(response);
            } catch {}
          };
          callback(response);
        };
        if (delayMs > 0) timer = setTimeout(deliver, delayMs);
        else deliver();
      });
    };
    return req;
  }

  return { requests, lookups, lookup, request };
}
