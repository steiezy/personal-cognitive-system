// QA-only local harness: mirrors local.mjs Vault wiring while injecting an
// in-memory transport so browser tests never touch the real network.
// Usage: node tests/helpers/archive-qa-server.mjs <vaultDir> <mock|offline>
import http from "node:http";
import { appendFileSync } from "node:fs";
import { Readable } from "node:stream";
import worker from "../../dist/server/index.js";
import { openVault } from "../../vault.mjs";
import { openArchive } from "../../archive.mjs";
import { ARCHIVE_LIMITS, fetchArticlePage, fetchImageResource } from "../../archive-fetch.mjs";
import {
  PNG, createMockTransport, fakeArticle, htmlArticle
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

function html(body, title = "合成文章标题") {
  return {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: Buffer.from(htmlArticle({ title, paragraphs: body.paragraphs, body: body.extra || "" }))
  };
}

let flakyAttempts = 0;
const routes = {
  "/saved": html({
    paragraphs: [
      "第一段合成正文，用来验证原站断开并重启服务后仍能打开当时保存的本地副本。",
      "第二段合成正文，继续补充内容以确保正文抽取阈值通过并且可以独立阅读。"
    ],
    extra: "<img src=\"/good.png\" alt=\"合成配图\">"
  }, "本地保存文章"),
  "/slow": {
    delay: 1500,
    ...html({
      paragraphs: [
        "慢站文章正文第一段，用于验证发送回执不等待网络且面板会持续轮询状态。",
        "慢站文章正文第二段，继续补充足够文字以通过正文抽取的长度阈值。"
      ]
    }, "慢站文章")
  },
  "/flaky": () => {
    flakyAttempts++;
    if (flakyAttempts === 1) {
      return {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: Buffer.from("<html><body>service unavailable</body></html>")
      };
    }
    return html({
      paragraphs: [
        "重试成功后的文章正文第一段，用于验证只重试失败的链接并保留其他成功副本。",
        "重试成功后的文章正文第二段，继续补充内容以通过正文抽取阈值检查。"
      ]
    }, "重试成功文章");
  },
  "/good2": html({
    paragraphs: [
      "成功链接文章的第一段正文，用于核对多链接场景中成功副本不被重抓或覆盖。",
      "成功链接文章的第二段正文，继续补充足够文字以通过抽取长度检查。"
    ]
  }, "成功链接文章"),
  "/partial": html({
    paragraphs: [
      "带配图文章第一段正文，用于核对合法配图保存、缺失配图提示与超出上限的省略计数。",
      "带配图文章第二段正文，继续补充足够文字以通过正文抽取阈值检查。"
    ],
    extra: "<img src=\"/good.png\" alt=\"保留配图\"><img src=\"/missing.png\" alt=\"缺失配图\"><img src=\"/omitted.png\" alt=\"超出配图\">"
  }, "部分配图文章"),
  "/evil": html({
    paragraphs: ["这是恶意页面合成正文，页面内嵌脚本和远程资源都不应被请求或执行。"],
    extra: "<img src=\"/good.png\" alt=\"正文配图\"><script>window.__pwn=1;fetch('https://evil.test/beacon')</script>" +
      "<iframe src=\"https://evil.test/frame\"></iframe><link rel=\"stylesheet\" href=\"https://evil.test/style.css\">" +
      "<meta http-equiv=\"refresh\" content=\"0;url=https://evil.test/next\">"
  }, "恶意页面合成"),
  "/good.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
  "/missing.png": { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") }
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
  limits: { ...ARCHIVE_LIMITS, maxImages: 2 },
  fetchArticle: async (url, options) => {
    logCall("article", url);
    const pathname = new URL(url).pathname;
    if (pathname === "/markup") return markupArticle();
    if (mode === "offline") {
      throw Object.assign(new Error("offline"), { code: "network_error" });
    }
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
