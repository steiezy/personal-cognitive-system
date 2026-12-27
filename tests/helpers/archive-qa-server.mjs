// QA-only local harness: mirrors local.mjs Vault wiring while injecting an
// in-memory transport so browser tests never touch the real network.
// Usage: node tests/helpers/archive-qa-server.mjs <vaultDir> <mock|offline>
import http from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import worker from "../../dist/server/index.js";
import { openVault } from "../../vault.mjs";
import { openArchive } from "../../archive.mjs";
import { ARCHIVE_LIMITS, fetchArticlePage, fetchImageResource } from "../../archive-fetch.mjs";
import {
  AMBIGUOUS_HTML, CODEMIRROR_HTML, DIRECTORY_HTML, EVIL_HTML, GOOD_ONLY_HTML, HOME_HTML, LOGIN_HTML,
  PARTIAL_HTML, PLAIN_ARTICLE_HTML, PNG, PROJECT_HTML, SAVED_HTML, TOOL_HTML, TUTORIAL_HTML,
  UPDATES_DIRECTORY_HTML, createMockTransport, fakeArticle, htmlArticle
} from "./archive-qa-mock.mjs";

const vaultDir = process.argv[2];
const mode = process.argv[3] || "mock";
const callsFile = process.env.QA_CALLS_FILE || "";
if (!vaultDir) throw new Error("vaultDir is required");

function logCall(kind, url) {
  if (!callsFile) return;
  try {
    appendFileSync(callsFile, JSON.stringify({ kind, url }) + "\n", "utf8");
  } catch {}
}

function page(body, extra = {}) {
  return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(body), ...extra };
}

function articleHtml(title, paragraphs, extra = {}) {
  return htmlArticle({
    title,
    head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-04-01T08:00:00Z\">",
    paragraphs,
    body: extra.body || ""
  });
}

const videoDir = process.env.QA_VIDEO_DIR || "";
function loadVideoFixture(name) {
  if (!videoDir) return null;
  try { return readFileSync(path.join(videoDir, name)); } catch { return null; }
}
const videoFixtures = {
  av: loadVideoFixture("av.mp4"),
  noaudio: loadVideoFixture("noaudio.mp4"),
  truncated: loadVideoFixture("truncated.mp4"),
  alt: loadVideoFixture("alt.mp4")
};
function videoResponse(name, extra = {}) {
  const body = videoFixtures[name];
  if (!body) {
    return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing video fixture") };
  }
  return {
    status: 200,
    headers: { "content-type": "video/mp4", "content-length": String(body.length) },
    body,
    ...extra
  };
}
let partialCalls = 0;
let partialQueryCalls = 0;
let flakyAttempts = 0;
let flakyVideoAttempts = 0;
let rejudgeCalls = 0;
const pathCalls = new Map();
function callCount(pathname) {
  const count = (pathCalls.get(pathname) || 0) + 1;
  pathCalls.set(pathname, count);
  return count;
}
function unavailable() {
  return { status: 503, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("<html><body>unavailable</body></html>") };
}
const routes = {
  "/video/av.mp4": () => videoResponse("av"),
  "/video/noaudio.mp4": () => videoResponse("noaudio"),
  "/video/slow.mp4": () => videoResponse("av", { delay: 2200 }),
  "/video/flaky.mp4": () => {
    flakyVideoAttempts++;
    return videoResponse(flakyVideoAttempts === 1 ? "truncated" : "alt");
  },
  "/updates/": page(UPDATES_DIRECTORY_HTML),
  "/learn/codemirror": page(CODEMIRROR_HTML),
  // Browser mixed-retry case retries B only; A must stay partial regardless of
  // whether its recognition response is reused or fetched again after queuing.
  "/mix-a": page(PARTIAL_HTML),
  "/mix-b": () => callCount("/mix-b") === 1 ? unavailable() : page(articleHtml("混合重试成功文章", [
    "混合重试成功后的第一段正文，用于验证只重试失败链接而不影响其他链接，内容足够长用于通过抽取阈值。",
    "混合重试成功后的第二段正文，继续补充内容以通过正文抽取检查并可以独立阅读。"
  ])),
  "/mix-c": page(SAVED_HTML),
  "/mix-d": page(UPDATES_DIRECTORY_HTML),
  "/old-fail": () => callCount("/old-fail") === 1 ? page(PARTIAL_HTML) : unavailable(),
  "/old-bookmark": () => page(callCount("/old-bookmark") === 1 ? PARTIAL_HTML : UPDATES_DIRECTORY_HTML),
  "/old-uncertain": () => page(callCount("/old-uncertain") === 1 ? PARTIAL_HTML : AMBIGUOUS_HTML),
  "/": page(HOME_HTML),
  "/blog/": page(DIRECTORY_HTML),
  "/tools/json": page(TOOL_HTML),
  "/qatopic/demo": page(PROJECT_HTML),
  "/learn/guide": page(TUTORIAL_HTML),
  "/posts/plain": page(PLAIN_ARTICLE_HTML),
  "/saved": page(SAVED_HTML),
  "/good": page(GOOD_ONLY_HTML),
  "/slow": page(articleHtml("慢站文章", [
    "慢站文章正文第一段，用于验证发送回执不等待网络且面板会持续轮询状态，内容足够长用于抽取。",
    "慢站文章正文第二段，继续补充足够文字以通过正文抽取的长度阈值并可以独立阅读。"
  ]), { delay: 1500 }),
  "/flaky": () => {
    flakyAttempts++;
    if (flakyAttempts === 1) {
      return { status: 503, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("<html><body>unavailable</body></html>") };
    }
    return page(articleHtml("重试成功文章", [
      "重试成功后的文章正文第一段，用于验证只重试失败的链接并保留其他成功副本，内容足够长用于抽取。",
      "重试成功后的文章正文第二段，继续补充内容以通过正文抽取阈值检查并可以独立阅读。"
    ]));
  },
  "/good2": page(articleHtml("成功链接文章", [
    "成功链接文章的第一段正文，用于核对多链接场景中成功副本不被重抓或覆盖，内容足够长用于抽取。",
    "成功链接文章的第二段正文，继续补充足够文字以通过抽取长度检查并可以独立阅读。"
  ])),
  "/partial": () => {
    partialCalls++;
    return page(partialCalls === 1 ? PARTIAL_HTML : GOOD_ONLY_HTML);
  },
  "/partial-query": () => {
    partialQueryCalls++;
    return page(partialQueryCalls === 1 ? PARTIAL_HTML : GOOD_ONLY_HTML);
  },
  "/unknown": page(AMBIGUOUS_HTML),
  "/unknown-rejudge": () => {
    rejudgeCalls++;
    if (rejudgeCalls === 1) return page(AMBIGUOUS_HTML);
    return page(htmlArticle({
      title: "重新判断后的文章",
      head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-05-06T08:00:00Z\">",
      paragraphs: [
        "重新判断后的第一段正文，用于验证重新判断走普通页面分类并保存可读副本，内容足够长用于抽取。",
        "重新判断后的第二段正文，继续补充内容以通过正文抽取阈值检查并可以独立阅读。"
      ],
      body: "<figure><img data-src=\"/img/real.png\" alt=\"重新判断配图\"><figcaption>重新判断图注</figcaption></figure>"
    }));
  },
  "/unknown-manual": page(AMBIGUOUS_HTML),
  "/login": page(LOGIN_HTML),
  "/evil": page(EVIL_HTML),
  "/go-doc": { status: 302, headers: { location: "/learn/guide" } },
  "/img/real.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
  "/img/missing.png": { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") },
  "/img/omitted.png": { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") },
  "/img/logo.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG }
};

const transport = createMockTransport(options => {
  const url = new URL(options.path, "https://" + options.hostname);
  if (mode === "offline") {
    return { error: Object.assign(new Error("offline"), { code: "ECONNREFUSED" }) };
  }
  const route = routes[url.pathname];
  if (typeof route === "function") return route(options, url);
  if (route) return route;
  return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("not found") };
});

const markupArticle = () => fakeArticle({
  kind: "article",
  title: "<img src=\"https://evil.test/t.png\" onerror=\"window.__pwn=3\">标记标题",
  siteName: "<b onmouseover=\"window.__pwn=4\">合成站</b>",
  sourceUrl: "https://blog.qatopic.dev/markup?utm=secret#frag",
  blocks: [
    { type: "heading", level: 1, text: "<script>window.__pwn=5</script>标记小标题" },
    { type: "paragraph", text: "正文包含字面量 <img src=\"https://evil.test/x.png\" onerror=\"window.__pwn=1\"> 以及 <script>window.__pwn=2</script> 标签。" },
    { type: "paragraph", text: "第二段正文继续补充内容用于确认所有标记都只作为文本显示。" }
  ],
  images: [],
  omittedImages: 0
});

const vault = await openVault(vaultDir);
const archive = await openArchive({
  vault,
  vaultRoot: vault.rootPath(),
  ffmpegPath: process.env.JOURNAL_FFMPEG || "ffmpeg",
  limits: { ...ARCHIVE_LIMITS, maxImages: 2 },
  fetchArticle: async (url, options) => {
    logCall("article", url);
    const pathname = new URL(url).pathname;
    if (mode === "offline") {
      throw Object.assign(new Error("offline"), { code: "network_error" });
    }
    if (pathname === "/markup") return markupArticle();
    return await fetchArticlePage(url, {
      ...options, lookup: transport.lookup, request: transport.request
    });
  },
  fetchImage: async (url, options) => {
    logCall("image", url);
    if (mode === "offline") {
      throw Object.assign(new Error("offline"), { code: "network_error" });
    }
    return await fetchImageResource(url, {
      ...options, lookup: transport.lookup, request: transport.request
    });
  }
});
const env = { JOURNAL: vault, ARCHIVE: archive.capability };

const server = http.createServer(async (incoming, outgoing) => {
  const host = incoming.headers.host;
  const listeningPort = server.address().port;
  if (!["127.0.0.1:" + listeningPort, "localhost:" + listeningPort].includes(host)) {
    outgoing.writeHead(403).end();
    return;
  }
  if (!incoming.url.startsWith("/")) {
    outgoing.writeHead(400).end();
    return;
  }
  try {
    const headers = new Headers(incoming.headers);
    headers.delete("x-shiji-proxy-token");
    headers.delete("tailscale-user-login");
    headers.set("oai-authenticated-user-id", "local-owner");
    const readOnly = ["HEAD", "GET"].includes(incoming.method);
    const options = { method: incoming.method, headers };
    if (!readOnly) {
      options.body = Readable.toWeb(incoming);
      options.duplex = "half";
    }
    const response = await worker.fetch(new Request("http://" + host + incoming.url, options), env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
    else outgoing.end();
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});

let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  try { await archive.close(); } catch {}
  const timer = setTimeout(() => process.exit(0), 3000);
  timer.unref();
  server.close(() => {
    clearTimeout(timer);
    process.exit(0);
  });
};
process.once("SIGTERM", close);
process.once("SIGINT", close);

server.listen(0, "127.0.0.1", () => {
  console.log("Journal ready at http://127.0.0.1:" + server.address().port);
});
