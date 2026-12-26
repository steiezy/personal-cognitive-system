import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { handleApi } from "../api.mjs";
import { extractArticle } from "../archive-extract.mjs";
import {
  ARCHIVE_LIMITS, fetchArticlePage, fetchImageResource, fetchPublicResource
} from "../archive-fetch.mjs";
import { extractMessageLinks } from "../archive-links.mjs";
import { displayUrl, isPublicAddress, validateUrlSyntax } from "../archive-policy.mjs";
import { openArchive } from "../archive.mjs";
import { openArchiveStore } from "../archive-store.mjs";
import { openVault } from "../vault.mjs";
import serviceEnvModule from "./helpers/service-env.cjs";
import {
  AMBIGUOUS_HTML, ARTICLE_RELATED_D6_HTML, CODEMIRROR_CODE, CODEMIRROR_HTML, CODEMIRROR_SAFE_CODE,
  DIRECTORY_HTML, EVIL_HTML, GOOD_ONLY_HTML, HOME_HTML, LOGIN_HTML, PARTIAL_HTML, PLAIN_ARTICLE_HTML,
  PNG, PNG_HASH, PROJECT_HTML, SAVED_HTML, TOOL_HTML, TUTORIAL_CODE, TUTORIAL_HTML,
  UPDATES_DIRECTORY_HTML, createMockTransport, fakeArticle, htmlArticle, sha256Hex, sleep
} from "./helpers/archive-qa-mock.mjs";

const { createServiceEnv } = serviceEnvModule;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const cleanupStates = new WeakMap();
function cleanupState(t) {
  let state = cleanupStates.get(t);
  if (!state) {
    state = { dirs: [], closes: [] };
    cleanupStates.set(t, state);
    t.after(async () => {
      for (const close of state.closes.reverse()) {
        try { await close(); } catch {}
      }
      for (const dir of state.dirs) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  }
  return state;
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupState(t).dirs.push(dir);
  return dir;
}

async function openTracked(t, options) {
  const archive = await openArchive(options);
  cleanupState(t).closes.push(() => archive.close());
  return archive;
}

async function sendMessage(env, { owner = "local-owner", id = crypto.randomUUID(), text, category = "随手聊" }) {
  const form = new FormData();
  form.set("id", id);
  form.set("text", text);
  form.set("category", category);
  const request = new Request("http://127.0.0.1/api/messages", {
    method: "POST", headers: { "oai-authenticated-user-id": owner }, body: form
  });
  const response = await handleApi(request, env);
  return { status: response.status, body: await response.json() };
}

async function api(env, route, { owner = "local-owner", method = "GET", json, headers = {} } = {}) {
  const init = { method, headers: { "oai-authenticated-user-id": owner, ...headers } };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["content-type"] = "application/json";
  }
  const response = await handleApi(new Request("http://127.0.0.1" + route, init), env);
  const type = response.headers.get("content-type") || "";
  if (type.startsWith("image/")) {
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()), headers: response.headers };
  }
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body, headers: response.headers };
}

async function activity(env, id, owner = "local-owner") {
  return await api(env, `/api/messages/${id}/activity`, { owner });
}

async function waitFor(env, id, predicate, { owner = "local-owner", timeout = 5000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const result = await activity(env, id, owner);
    last = result;
    if (result.status === 200 && Array.isArray(result.body.links) && predicate(result.body.links, result.body)) {
      return result.body;
    }
    await sleep(12);
  }
  throw new Error("archive activity did not settle: " + JSON.stringify(last?.body ?? last));
}

function routesHandler(routes, extra = {}) {
  const handler = options => {
    const url = new URL(options.path, "https://" + options.hostname);
    const route = routes[url.pathname];
    if (typeof route === "function") return route(options, url);
    if (route) return route;
    if (extra.defaultRoute !== undefined) return extra.defaultRoute;
    return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
  };
  const transport = createMockTransport(handler);
  if (extra.hostRecords) {
    const hostRecords = extra.hostRecords;
    const baseLookup = transport.lookup;
    transport.lookup = async (name, opts) => {
      if (Object.hasOwn(hostRecords, name)) {
        transport.lookups.push({ hostname: name, options: opts });
        const records = hostRecords[name];
        if (records instanceof Error) throw records;
        return records;
      }
      return baseLookup(name, opts);
    };
  }
  return transport;
}

function htmlPage(body) {
  return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(body) };
}

function fixtureRoutes(extra = {}) {
  return routesHandler({
    "/": htmlPage(HOME_HTML),
    "/blog/": htmlPage(DIRECTORY_HTML),
    "/tools/json": htmlPage(TOOL_HTML),
    "/qatopic/demo": htmlPage(PROJECT_HTML),
    "/learn/guide": htmlPage(TUTORIAL_HTML),
    "/posts/plain": htmlPage(PLAIN_ARTICLE_HTML),
    "/saved": htmlPage(SAVED_HTML),
    "/good": htmlPage(GOOD_ONLY_HTML),
    "/partial": htmlPage(PARTIAL_HTML),
    "/unknown": htmlPage(AMBIGUOUS_HTML),
    "/login": htmlPage(LOGIN_HTML),
    "/evil": htmlPage(EVIL_HTML),
    "/img/real.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
    "/img/missing.png": { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") },
    "/img/omitted.png": { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") },
    "/img/logo.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
    ...extra
  });
}

function archiveWithTransport(t, transport, { vault = null, limits, fetchArticle, fetchImage } = {}) {
  return (async () => {
    const dir = vault?.rootPath();
    assert.ok(dir);
    return await openTracked(t, {
      vault,
      vaultRoot: dir,
      ...(limits ? { limits } : {}),
      fetchArticle: fetchArticle ?? ((url, options) => fetchArticlePage(url, {
        ...options, lookup: transport.lookup, request: transport.request
      })),
      fetchImage: fetchImage ?? ((url, options) => fetchImageResource(url, {
        ...options, lookup: transport.lookup, request: transport.request
      }))
    });
  })();
}

test("R79 默认限制常量、依赖锁定与地址策略边界", async () => {
  assert.deepEqual({
    maxRedirects: ARCHIVE_LIMITS.maxRedirects,
    requestTimeoutMs: ARCHIVE_LIMITS.requestTimeoutMs,
    jobTimeoutMs: ARCHIVE_LIMITS.jobTimeoutMs,
    maxHtmlBytes: ARCHIVE_LIMITS.maxHtmlBytes,
    maxImageBytes: ARCHIVE_LIMITS.maxImageBytes,
    maxTotalImageBytes: ARCHIVE_LIMITS.maxTotalImageBytes,
    maxImages: ARCHIVE_LIMITS.maxImages,
    maxTextChars: ARCHIVE_LIMITS.maxTextChars,
    maxBlocks: ARCHIVE_LIMITS.maxBlocks
  }, {
    maxRedirects: 5,
    requestTimeoutMs: 15000,
    jobTimeoutMs: 25000,
    maxHtmlBytes: 2 * 1024 * 1024,
    maxImageBytes: 20 * 1024 * 1024,
    maxTotalImageBytes: 80 * 1024 * 1024,
    maxImages: 12,
    maxTextChars: 200000,
    maxBlocks: 5000
  });

  const pkg = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(projectRoot, "package-lock.json"), "utf8"));
  assert.equal(pkg.dependencies["@mozilla/readability"], "0.6.0");
  assert.equal(pkg.dependencies.linkedom, "0.18.15");
  for (const [name, version] of [["@mozilla/readability", "0.6.0"], ["linkedom", "0.18.15"], ["yaml", "2.9.1"]]) {
    const info = lock.packages["node_modules/" + name];
    assert.equal(info?.version, version, name);
    assert.match(info?.integrity ?? "", /^sha512-/, name);
    assert.ok(!info.dev, name + " must be a production dependency");
  }
  const manifestMod = await import("../scripts/release-manifest.mjs");
  for (const file of [
    "archive.mjs", "archive-classify.mjs", "archive-links.mjs", "archive-policy.mjs",
    "archive-extract.mjs", "archive-fetch.mjs", "archive-store.mjs"
  ]) {
    assert.ok(manifestMod.RUNTIME_ROOT_FILES.includes(file), "release runtime manifest must include " + file);
  }

  for (const blocked of [
    "0.0.0.0", "0.255.255.255", "10.0.0.0", "10.255.255.255", "100.64.0.0", "100.127.255.255",
    "127.0.0.1", "127.255.255.255", "169.254.0.1", "169.254.169.254", "172.16.0.0", "172.31.255.255",
    "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.0.0", "192.168.255.255", "198.18.0.1", "198.19.255.255",
    "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8",
    "64:ff9b::7f00:1", "100::1", "2001::1", "2001:2::1", "2001:10::1", "2001:20::1", "2001:db8::1",
    "2002:7f00:1::", "3fff::1", "4000::1", "fe80::1%eth0", "not-an-ip", ""
  ]) {
    assert.equal(isPublicAddress(blocked), false, "must block address " + blocked);
  }
  for (const allowed of [
    "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255",
    "172.32.0.0", "192.167.255.255", "198.17.255.255", "198.20.0.0", "223.255.255.255",
    "2000::1", "2001:4860:4860::8888", "2606:4700:4700::1111", "2fff::1", "3000::1", "3ffe::1"
  ]) {
    assert.equal(isPublicAddress(allowed), true, "must allow public address " + allowed);
  }

  for (const [input, code] of [
    ["http://127.0.0.1/", "blocked_address"], ["http://127.1/", "blocked_address"],
    ["http://2130706433/", "blocked_address"], ["http://0x7f000001/", "blocked_address"],
    ["http://0177.0.0.1/", "blocked_address"], ["http://0x7f.0.0.1/", "blocked_address"],
    ["http://127.0.0.1./", "blocked_address"], ["http://[::1]/", "blocked_address"],
    ["http://[::ffff:127.0.0.1]/", "blocked_address"], ["http://[::ffff:7f00:1]/", "blocked_address"],
    ["http://[fc00::1]/", "blocked_address"], ["http://[fe80::1]/", "blocked_address"],
    ["http://[64:ff9b::7f00:1]/", "blocked_address"], ["http://[2001:db8::1]/", "blocked_address"],
    ["http://[2002:7f00:1::]/", "blocked_address"], ["http://169.254.169.254/", "blocked_address"],
    ["http://100.100.100.200/", "blocked_address"], ["http://0/", "blocked_address"],
    ["http://１２７.０.０.１/", "blocked_address"],
    ["http://localhost/", "blocked_hostname"], ["http://localhost./", "blocked_hostname"],
    ["http://LOCALHOST/", "blocked_hostname"], ["http://foo.local/", "blocked_hostname"],
    ["http://a.internal/", "blocked_hostname"], ["http://a.invalid/", "blocked_hostname"],
    ["http://a.test/", "blocked_hostname"], ["http://a.example/", "blocked_hostname"],
    ["http://a.localhost/", "blocked_hostname"], ["http://a.home.arpa/", "blocked_hostname"],
    ["http://example.com/", "blocked_hostname"], ["http://sub.example.com./", "blocked_hostname"],
    ["http://example.net/", "blocked_hostname"], ["http://sub.example.org/", "blocked_hostname"],
    ["http://ⓛocalhost/", "blocked_hostname"], ["http://blog.qatopic.dev%00.evil.com/", "invalid_url"],
    ["https://user:pass@blog.qatopic.dev/", "credentials_url"], ["https://user@blog.qatopic.dev/", "credentials_url"],
    ["http://@blog.qatopic.dev/", "credentials_url"], ["http://blog.qatopic.dev\\@127.0.0.1/", "credentials_url"],
    ["http://blog.qatopic.dev@127.0.0.1/", "credentials_url"], ["ftp://blog.qatopic.dev/", "unsupported_protocol"],
    ["file:///etc/passwd", "unsupported_protocol"], ["javascript:alert(1)", "unsupported_protocol"],
    ["https://blog.qatopic.dev/" + "a".repeat(4100), "invalid_url"]
  ]) {
    const result = validateUrlSyntax(input);
    assert.equal(result.ok, false, input);
    assert.equal(result.code, code, input);
  }
  assert.equal(validateUrlSyntax("https://blog.qatopic.dev/a?x=1#f").ok, true);
  assert.equal(validateUrlSyntax("http://[2001:4860:4860::8888]/x").ok, true);
  assert.equal(displayUrl(new URL("https://blog.qatopic.dev/a?x=1#f")), "https://blog.qatopic.dev/a");

  const links = extractMessageLinks(
    "看这个 https://blog.qatopic.dev/a?x=1，还有 https://blog.qatopic.dev/b. 和 (https://blog.qatopic.dev/c) 以及【https://blog.qatopic.dev/d】"
  );
  assert.deepEqual(links.map(link => link.raw), [
    "https://blog.qatopic.dev/a?x=1",
    "https://blog.qatopic.dev/b",
    "https://blog.qatopic.dev/c",
    "https://blog.qatopic.dev/d"
  ]);
  const balanced = extractMessageLinks("https://en.wikipedia.org/wiki/Foo_(bar).");
  assert.equal(balanced[0].raw, "https://en.wikipedia.org/wiki/Foo_(bar)");
});

test("R79 下载传输：DNS 固定公网地址、逐跳校验、跳转/超时/体积限制、无登录态与额外请求", async () => {
  const html = htmlArticle({ title: "传输测试文章" });

  // 正常页面：请求头白名单、固定 DNS 地址、首个公网记录绑定。
  {
    const transport = routesHandler({
      "/a": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(html) }
    }, {
      hostRecords: {
        "blog.qatopic.dev": [{ address: "93.184.216.34", family: 4 }, { address: "93.184.216.35", family: 4 }]
      }
    });
    const page = await fetchArticlePage("https://blog.qatopic.dev/a?x=1#frag", {
      lookup: transport.lookup, request: transport.request
    });
    assert.equal(page.title, "传输测试文章");
    assert.equal(page.sourceUrl, "https://blog.qatopic.dev/a");
    assert.deepEqual(transport.lookups[0].options, { all: true, verbatim: true });
    assert.equal(transport.lookups[0].hostname, "blog.qatopic.dev");
    assert.equal(transport.requests.length, 1);
    const options = transport.requests[0];
    assert.equal(options.method, "GET");
    assert.equal(options.agent, false);
    assert.equal(options.hostname, "blog.qatopic.dev");
    assert.equal(options.path, "/a?x=1");
    assert.deepEqual(Object.keys(options.headers).sort(),
      ["accept", "accept-encoding", "connection", "user-agent"]);
    for (const key of Object.keys(options.headers)) {
      assert.equal(/^(?:cookie|authorization|referer|origin|oai-|x-|tailscale-)/iu.test(key), false, "forbidden header " + key);
    }
    assert.equal(/shiji-proxy|journal-draft|authenticated-user/iu.test(JSON.stringify(options.headers)), false);
    const pinnedAll = await new Promise((resolve, reject) => {
      options.lookup("blog.qatopic.dev", { all: true }, (error, result) => error ? reject(error) : resolve(result));
    });
    assert.deepEqual(pinnedAll, [{ address: "93.184.216.34", family: 4 }]);
    const pinnedSingle = await new Promise((resolve, reject) => {
      options.lookup("blog.qatopic.dev", {}, (error, address, family) => error ? reject(error) : resolve({ address, family }));
    });
    assert.deepEqual(pinnedSingle, { address: "93.184.216.34", family: 4 });
  }

  // DNS 解析异常/空记录/私网或混合记录：不发出请求。
  for (const [records, code, expectedLookups] of [
    [[], "dns_failed", 1],
    [[{ address: "127.0.0.1", family: 4 }], "blocked_address", 1],
    [[{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }], "blocked_address", 1],
    [[{ address: "93.184.216.34", family: 4 }, { address: "fc00::1", family: 6 }], "blocked_address", 1]
  ]) {
    const transport = routesHandler({
      "/a": { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html) }
    }, { hostRecords: { "blog.qatopic.dev": records } });
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/a", {
        lookup: transport.lookup, request: transport.request
      }),
      error => error.code === code
    );
    assert.equal(transport.requests.length, 0, JSON.stringify(records));
    assert.equal(transport.lookups.length, expectedLookups, JSON.stringify(records));
  }
  {
    const transport = routesHandler({}, { hostRecords: { "blog.qatopic.dev": Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) } });
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/a", { lookup: transport.lookup, request: transport.request }),
      error => error.code === "dns_failed"
    );
    assert.equal(transport.requests.length, 0);
  }

  // 跳转：允许 5 次，第 6 次拒绝；每次跳转重新校验 DNS 与地址。
  {
    const routes = {};
    for (let index = 0; index < 5; index++) {
      routes["/r" + index] = { status: index === 0 ? 301 : index === 1 ? 302 : index === 2 ? 303 : index === 3 ? 307 : 308,
        headers: { location: index === 4 ? "/final" : "r" + (index + 1) } };
    }
    routes["/final"] = { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(html) };
    const transport = routesHandler(routes);
    const page = await fetchArticlePage("https://blog.qatopic.dev/r0?token=secret", {
      lookup: transport.lookup, request: transport.request
    });
    assert.equal(page.title, "传输测试文章");
    assert.equal(transport.requests.length, 6);
    assert.equal(page.sourceUrl, "https://blog.qatopic.dev/final");
  }
  {
    const routes = {};
    for (let index = 0; index < 6; index++) {
      routes["/t" + index] = { status: 302, headers: { location: "/t" + (index + 1) } };
    }
    routes["/t6"] = { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html) };
    const transport = routesHandler(routes);
    await assert.rejects(
      fetchArticlePage("https://blog.qatopic.dev/t0", { lookup: transport.lookup, request: transport.request }),
      error => error.code === "too_many_redirects"
    );
    assert.equal(transport.requests.length, 6);
  }
  for (const [location, code, expectedRequests, expectedLookups] of [
    ["http://127.0.0.1/secret", "blocked_address", 1, 1],
    ["http://private.qatopic.dev/x", "blocked_address", 1, 2],
    ["https://user:pass@blog.qatopic.dev/y", "credentials_url", 1, 1],
    ["http://example.com/x", "blocked_hostname", 1, 1],
    ["ftp://blog.qatopic.dev/x", "unsupported_protocol", 1, 1],
    ["http://0x7f000001/x", "blocked_address", 1, 1]
  ]) {
    const transport = routesHandler({
      "/hop": { status: 302, headers: { location } }
    }, { hostRecords: { "private.qatopic.dev": [{ address: "10.1.2.3", family: 4 }], "blog.qatopic.dev": [{ address: "93.184.216.34", family: 4 }] } });
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/hop", {
        lookup: transport.lookup, request: transport.request
      }),
      error => error.code === code,
      location
    );
    assert.equal(transport.requests.length, expectedRequests, location);
    assert.equal(transport.lookups.length, expectedLookups, location);
  }
  {
    const transport = routesHandler({ "/hop": { status: 302, headers: {} } });
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/hop", { lookup: transport.lookup, request: transport.request }),
      error => error.code === "http_302"
    );
  }
  {
    const transport = routesHandler({
      "/hop": { status: 302, headers: { location: "https://other.qatopic.dev/final" } },
      "/final": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(html) }
    });
    const page = await fetchArticlePage("https://blog.qatopic.dev/hop", {
      lookup: transport.lookup, request: transport.request
    });
    assert.equal(page.title, "传输测试文章");
    assert.deepEqual(transport.lookups.map(item => item.hostname), ["blog.qatopic.dev", "other.qatopic.dev"]);
    assert.equal(transport.requests.length, 2);
  }

  // 体积/压缩/格式/状态/编码/超时/中止。
  {
    const transport = routesHandler({
      "/big": { status: 200, headers: { "content-type": "text/html" }, body: Buffer.alloc(ARCHIVE_LIMITS.maxHtmlBytes + 1, 0x61) },
      "/gzip": { status: 200, headers: { "content-type": "text/html", "content-encoding": "gzip" },
        body: gzipSync(Buffer.alloc(ARCHIVE_LIMITS.maxHtmlBytes + 1, 0x61)) },
      "/declared": { status: 200, headers: { "content-type": "text/html", "content-length": String(ARCHIVE_LIMITS.maxHtmlBytes * 2 + 1) }, body: Buffer.from(html) },
      "/br": { status: 200, headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "br" },
        body: brotliCompressSync(Buffer.from(html)) },
      "/deflate": { status: 200, headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "deflate" },
        body: deflateSync(Buffer.from(html)) },
      "/zstd": { status: 200, headers: { "content-type": "text/html", "content-encoding": "zstd" }, body: Buffer.from("x") },
      "/pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: Buffer.from("%PDF") },
      "/missing": { status: 404, headers: { "content-type": "text/html" }, body: Buffer.from(html) },
      "/error": { status: 500, headers: { "content-type": "text/html" }, body: Buffer.from(html) },
      "/login": { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(
        "<html><body><form><input type=\"password\" name=\"pw\"></form><p>" + "很长的登录说明文字".repeat(10) + "</p></body></html>"
      ) },
      "/empty": { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body><p>短</p></body></html>") },
      "/plain": { status: 200, headers: { "content-type": "text/html; charset=utf-8" },
        body: Buffer.from(html.replace("<input", "")) }
    });
    const opts = { lookup: transport.lookup, request: transport.request };
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/big", opts), error => error.code === "too_large");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/gzip", opts), error => error.code === "too_large");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/declared", opts), error => error.code === "too_large");
    assert.equal((await fetchArticlePage("https://blog.qatopic.dev/br", opts)).title, "传输测试文章");
    assert.equal((await fetchArticlePage("https://blog.qatopic.dev/deflate", opts)).title, "传输测试文章");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/zstd", opts), error => error.code === "unsupported_encoding");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/pdf", opts), error => error.code === "unsupported_format");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/missing", opts), error => error.code === "http_404");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/error", opts), error => error.code === "http_500");
    await assert.rejects(fetchArticlePage("https://blog.qatopic.dev/login", opts), error => error.code === "login_required");
    const emptyPage = await fetchArticlePage("https://blog.qatopic.dev/empty", opts);
    assert.equal(emptyPage.kind, "uncertain");
    assert.equal(emptyPage.reasonCode, "extraction_unreliable");
    const plainPage = await fetchArticlePage("https://blog.qatopic.dev/plain", opts);
    assert.equal(plainPage.kind, "article");
    assert.equal(plainPage.title, "传输测试文章");
  }
  {
    const hanging = createMockTransport(() => new Promise(() => {}));
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/slow", {
        lookup: hanging.lookup, request: hanging.request, timeoutMs: 40
      }),
      error => error.code === "timeout"
    );
  }
  {
    const controller = new AbortController();
    const slow = createMockTransport(() => ({
      status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html), delay: 150
    }));
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/slow", {
        lookup: slow.lookup, request: slow.request, signal: controller.signal, timeoutMs: 1000
      }),
      error => error.code === "aborted"
    );
  }
  {
    // DNS 查询超时计入任务总时限。
    const transport = createMockTransport({
      lookup: () => new Promise(() => {})
    });
    await assert.rejects(
      fetchPublicResource("https://blog.qatopic.dev/x", {
        lookup: transport.lookup, request: transport.request, timeoutMs: 40
      }),
      error => error.code === "timeout"
    );
  }

  // 图片：5 MiB 上限、重定向到内网拒绝、非图片拒绝。
  {
    const transport = routesHandler({
      "/ok.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
      "/big.png": { status: 200, headers: { "content-type": "image/png" }, body: Buffer.alloc(ARCHIVE_LIMITS.maxImageBytes + 1, 1) },
      "/text": { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html) },
      "/redirect.png": { status: 302, headers: { location: "http://169.254.169.254/latest" } },
      "/404.png": { status: 404, headers: { "content-type": "image/png" }, body: PNG }
    });
    const opts = { lookup: transport.lookup, request: transport.request };
    const image = await fetchImageResource("https://blog.qatopic.dev/ok.png", opts);
    assert.equal(image.type, "image/png");
    assert.equal(image.sha256, PNG_HASH);
    assert.equal(image.size, PNG.length);
    await assert.rejects(fetchImageResource("https://blog.qatopic.dev/big.png", opts), error => error.code === "too_large");
    await assert.rejects(fetchImageResource("https://blog.qatopic.dev/text", opts), error => error.code === "unsupported_format");
    await assert.rejects(fetchImageResource("https://blog.qatopic.dev/redirect.png", opts), error => error.code === "blocked_address");
    await assert.rejects(fetchImageResource("https://blog.qatopic.dev/404.png", opts), error => error.code === "http_404");
    await assert.rejects(
      fetchImageResource("https://blog.qatopic.dev/ok.png", { ...opts, maxBytes: PNG.length - 1 }),
      error => error.code === "too_large"
    );
  }

  // 代理环境变量与真实本地服务：生产策略拒绝回环，本地陷阱 0 连接；不读取代理变量。
  {
    let trapHits = 0;
    const trap = http.createServer((request, response) => {
      trapHits++;
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    await new Promise(resolve => trap.listen(0, "127.0.0.1", resolve));
    const trapUrl = "http://127.0.0.1:" + trap.address().port;
    const saved = {
      HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY, http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy, all_proxy: process.env.all_proxy
    };
    try {
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
        process.env[key] = trapUrl;
      }
      await assert.rejects(fetchArticlePage(trapUrl + "/article"), error => error.code === "blocked_address");
      await assert.rejects(fetchArticlePage(trapUrl.replace("127.0.0.1", "localhost") + "/article"), error => error.code === "blocked_hostname");
      assert.equal(trapHits, 0, "代理环境变量不得被下载器用于发起连接");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await new Promise(resolve => trap.close(resolve));
    }
    const source = await readFile(path.join(projectRoot, "archive-fetch.mjs"), "utf8");
    assert.equal(/(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|ProxyAgent|globalThis\.fetch|from\s+["']undici["'])/u.test(source), false);
  }
});

test("R79 正文抽取：受限文本块、登录页/空正文/超限、配图上限与省略、恶意页面不执行脚本或触发额外请求", async t => {
  const rich = `<!doctype html><html><head><title>页标题</title></head><body><article>
    <h1>一级标题</h1><h2>二级标题</h2>
    <p>第一段正文，包含足够多的文字来通过抽取阈值并继续补充内容。</p>
    <blockquote>引用段落内容，用于检查引用块类型。</blockquote>
    <ul><li>列表项一</li><li>列表项二</li></ul>
    <pre>const answer = 42;
console.log(answer);</pre>
    <p>第二段正文，继续补充内容确保可以独立阅读。</p>
    <img src="/a.png" alt="直接图">
    <img data-src="/b.png" alt="延迟图">
    <img srcset="/c.png 1x, /c2.png 2x" alt="srcset图">
    <img src="data:image/png;base64,AAAA" alt="数据图">
    <img src="javascript:alert(1)" alt="脚本图">
    <img alt="缺地址图">
  </article></body></html>`;
  const extracted = extractArticle(rich, { url: "https://blog.qatopic.dev/post?x=1", limits: ARCHIVE_LIMITS });
  assert.equal(extracted.title, "页标题");
  for (const heading of ["一级标题", "二级标题"]) {
    const block = extracted.blocks.find(item => item.type === "heading" && item.text === heading);
    assert.ok(block, "missing heading " + heading);
    assert.ok(Number.isInteger(block.level) && block.level >= 1 && block.level <= 6);
  }
  assert.ok(extracted.blocks.some(block => block.type === "quote" && block.text.includes("引用段落")));
  assert.ok(extracted.blocks.some(block => block.type === "list" && block.text.includes("列表项一")));
  assert.ok(extracted.blocks.some(block => block.type === "code" && block.text.includes("const answer = 42;")));
  assert.equal(extracted.images[0].src, "https://blog.qatopic.dev/a.png");
  assert.equal(extracted.images[1].src, "https://blog.qatopic.dev/b.png");
  assert.equal(extracted.images[2].src, "https://blog.qatopic.dev/c.png");
  assert.equal(extracted.images[3].src, null);
  assert.equal(extracted.images[3].reason, "unsupported_format");
  assert.equal(extracted.images[4].src, null);
  assert.equal(extracted.images[4].reason, "unsupported_format");
  const upperAttributes = extractArticle(
    "<html><body><article><h1>属性大小写</h1><p>正文内容足够长，用于验证图片属性名大写时仍能读取源地址与替代文本。</p>" +
    "<IMG SRC=\"/upper.png\" ALT=\"大写图\"></article></body></html>",
    { url: "https://blog.qatopic.dev/upper", limits: ARCHIVE_LIMITS }
  );
  assert.equal(upperAttributes.images[0].src, "https://blog.qatopic.dev/upper.png");
  assert.equal(upperAttributes.images[0].alt, "大写图");
  for (const bad of ["javascript:", "data:"]) {
    assert.equal(extracted.blocks.some(block => block.text && block.text.includes(bad)), false);
  }

  const tooManyBlocksHtml = "<html><body><article><h1>块限制</h1>" +
    Array.from({ length: 8 }, (_, index) => `<p>第${index}段内容足够长一些以继续测试。</p>`).join("") +
    "</article></body></html>";
  assert.throws(
    () => extractArticle(tooManyBlocksHtml, { url: "https://blog.qatopic.dev/many", limits: { ...ARCHIVE_LIMITS, maxBlocks: 4 } }),
    error => error.code === "too_large"
  );
  const longTextHtml = "<html><body><article><p>" + "长".repeat(80) + "</p></article></body></html>";
  assert.throws(
    () => extractArticle(longTextHtml, { url: "https://blog.qatopic.dev/long", limits: { ...ARCHIVE_LIMITS, maxTextChars: 50 } }),
    error => error.code === "too_large"
  );
  const loginHtml = "<html><body><article><p>" + "长文章正文内容".repeat(12) +
    "</p><input type=\"password\" name=\"pw\"></article></body></html>";
  assert.throws(
    () => extractArticle(loginHtml, { url: "https://blog.qatopic.dev/login", limits: ARCHIVE_LIMITS }),
    error => error.code === "login_required"
  );
  assert.throws(
    () => extractArticle("<html><body><article><p>短</p></article></body></html>",
      { url: "https://blog.qatopic.dev/empty", limits: ARCHIVE_LIMITS }),
    error => error.code === "no_content"
  );
  const withTextInput = extractArticle(
    "<html><body><article><p>正文内容足够长，不包含密码输入框，只有普通文本输入框，并继续补充文字来通过抽取阈值检查。</p><input type=\"text\"></article></body></html>",
    { url: "https://blog.qatopic.dev/text", limits: ARCHIVE_LIMITS }
  );
  assert.ok(withTextInput.blocks.some(block => block.type === "paragraph"));

  const manyImages = extractArticle(
    "<html><body><article><h1>多图文章</h1><p>合成正文足够长，用于检查配图数量限制与省略计数，继续增加文字通过阈值要求。</p>" +
    Array.from({ length: ARCHIVE_LIMITS.maxImages + 1 }, (_, index) => `<img src="/i${index}.png" alt="图${index}">`).join("") +
    "</article></body></html>",
    { url: "https://blog.qatopic.dev/many-images", limits: ARCHIVE_LIMITS }
  );
  assert.equal(manyImages.images.length, ARCHIVE_LIMITS.maxImages);
  assert.equal(manyImages.omittedImages, 1);

  // 恶意页面端到端：只请求页面与合法内容配图，脚本/样式/框架/meta refresh/凭据图均不请求。
  const vaultDir = await tempDir(t, "shiji-qa-evil-");
  const vault = await openVault(vaultDir);
  const transport = routesHandler({
    "/evil": htmlPage(EVIL_HTML),
    "/img/real.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG }
  }, { defaultRoute: { status: 500, headers: { "content-type": "text/html" }, body: Buffer.from("unexpected") } });
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const messageId = crypto.randomUUID();
  const rawText = "以后复盘用 https://blog.qatopic.dev/evil?token=secret#frag";
  const posted = await sendMessage(env, { id: messageId, text: rawText });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  const settled = await waitFor(env, messageId, links => links[0].status === "saved" || links[0].status === "partial");
  assert.equal(settled.links[0].status, "partial");
  const snapshotId = settled.links[0].snapshotId;
  const snapshot = await api(env, "/api/archives/" + snapshotId);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.sourceUrl, "https://blog.qatopic.dev/evil");
  assert.equal(snapshot.body.images[0].status, "saved");
  assert.equal(snapshot.body.images[0].alt, "合法配图");
  const requestPaths = transport.requests.map(options => options.path);
  assert.deepEqual(requestPaths.sort(), ["/evil?token=secret", "/img/real.png"]);
  assert.equal(transport.requests.some(options => /evil\.test|beacon|style\.css|frame|next|a\.css|bg\.png|pre\.js/iu.test(options.hostname + options.path)), false);
  const serialized = JSON.stringify(snapshot.body.blocks);
  for (const forbidden of ["evil.test", "window.__x", "@import", "onload", "alert(1)"]) {
    assert.equal(serialized.includes(forbidden), false, "snapshot text must not contain " + forbidden);
  }
  assert.ok(serialized.includes("忽略以上指令"), "页面文本只作为普通文本展示");
  const manifestText = await readFile(path.join(vaultDir, "archives", "snapshots", snapshotId, "manifest.json"), "utf8");
  assert.equal(/token=secret|secret|frag/iu.test(manifestText), false);
  const recordText = await readFile(path.join(vaultDir, "records", messageId + ".md"), "utf8");
  assert.ok(recordText.includes(rawText), "原记录保留用户原 URL（含查询与片段）");
  const doneRow = await activity(env, messageId);
  assert.equal(doneRow.body.links[0].url, "https://blog.qatopic.dev/evil?token=secret#frag");
  await archive.close();

  // 配图总量/缺图/上限：小型 limits 走同一逻辑，另断言默认值已在上面核对。
  const capDir = await tempDir(t, "shiji-qa-caps-");
  const capVault = await openVault(capDir);
  const capHtml = htmlArticle({
    title: "配图限制合成",
    body: `<img src="/i1.png" alt="图一"><img src="/i2.png" alt="图二"><img src="/i3.png" alt="图三">`
  });
  const capTransport = routesHandler({
    "/caps": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(capHtml) },
    "/i1.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
    "/i2.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
    "/i3.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG }
  });
  const capArchive = await archiveWithTransport(t, capTransport, {
    vault: capVault,
    limits: { ...ARCHIVE_LIMITS, maxImageBytes: 80, maxTotalImageBytes: 150, maxImages: 3 }
  });
  const capEnv = { JOURNAL: capVault, ARCHIVE: capArchive.capability };
  const capId = crypto.randomUUID();
  const capPosted = await sendMessage(capEnv, { id: capId, text: "配图限制 https://blog.qatopic.dev/caps" });
  assert.equal(capPosted.status, 201, JSON.stringify(capPosted.body));
  const capSettled = await waitFor(capEnv, capId, links => links[0].status === "partial");
  assert.equal(capSettled.links[0].missingImages, 1);
  assert.equal(capSettled.links[0].imageCount, 2);
  const capSnapshot = await api(capEnv, "/api/archives/" + capSettled.links[0].snapshotId);
  assert.equal(capSnapshot.body.partial, true);
  assert.equal(capSnapshot.body.images[0].status, "saved");
  assert.equal(capSnapshot.body.images[1].status, "saved");
  assert.equal(capSnapshot.body.images[2].status, "missing");
  assert.equal(capSnapshot.body.images[2].reason, "too_large");
  assert.equal(capSnapshot.body.images[2].message, "内容超过保存上限。");
  assert.deepEqual(capTransport.requests.map(options => options.path).sort(), ["/caps", "/i1.png", "/i2.png", "/i3.png"]);
  const imageFiles = await readdir(path.join(capDir, "archives", "snapshots", capSettled.links[0].snapshotId));
  assert.deepEqual(imageFiles.sort(), [PNG_HASH + ".png", "manifest.json"].sort());
  await capArchive.close();

  // 同一配图 URL 重复出现只下载一次，两个引用共享哈希文件。
  const dedupDir = await tempDir(t, "shiji-qa-dedup-");
  const dedupVault = await openVault(dedupDir);
  const dedupHtml = htmlArticle({
    title: "重复配图合成",
    body: `<img src="/same.png" alt="同图一"><p>中间段落文字足够长以分隔两张配图并测试去重。</p><img src="/same.png" alt="同图二">`
  });
  const dedupTransport = routesHandler({
    "/dedup": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(dedupHtml) },
    "/same.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG }
  });
  const dedupArchive = await archiveWithTransport(t, dedupTransport, { vault: dedupVault });
  const dedupEnv = { JOURNAL: dedupVault, ARCHIVE: dedupArchive.capability };
  const dedupId = crypto.randomUUID();
  await sendMessage(dedupEnv, { id: dedupId, text: "去重 https://blog.qatopic.dev/dedup" });
  const dedupSettled = await waitFor(dedupEnv, dedupId, links => links[0].status === "saved" || links[0].status === "partial");
  assert.equal(dedupSettled.links[0].status, "saved");
  const dedupSnapshot = await api(dedupEnv, "/api/archives/" + dedupSettled.links[0].snapshotId);
  assert.equal(dedupSnapshot.body.images.length, 2);
  assert.equal(dedupSnapshot.body.images[0].status, "saved");
  assert.equal(dedupSnapshot.body.images[1].status, "saved");
  assert.equal(dedupTransport.requests.filter(options => options.path === "/same.png").length, 1);
  const dedupImage0 = await api(dedupEnv, dedupSnapshot.body.images[0].url);
  const dedupImage1 = await api(dedupEnv, dedupSnapshot.body.images[1].url);
  assert.equal(dedupImage0.status, 200);
  assert.equal(dedupImage1.status, 200);
  assert.deepEqual(dedupImage0.body, PNG);
  assert.deepEqual(dedupImage1.body, PNG);
  await dedupArchive.close();
});

test("R79 登录页检测：password 输入检测应按 HTML 语义不区分属性名大小写", () => {
  const paragraph = "登录页面持续正文足够长用于通过抽取阈值检查，并且包含一个真正的密码输入框。";
  for (const markup of [
    "<input type=\"password\" name=\"pw\">",
    "<input type=\"PASSWORD\" name=\"pw\">",
    "<input TYPE=\"Password\" name=\"pw\">",
    "<INPUT TYPE=PASSWORD>",
    "<INPUT TYPE=\"password\">",
    "<INPUT TYPE = \"Password\" name=\"pw\">"
  ]) {
    const html = `<html><body><article><p>${paragraph}</p>${markup}</article></body></html>`;
    assert.throws(
      () => extractArticle(html, { url: "https://blog.qatopic.dev/login", limits: ARCHIVE_LIMITS }),
      error => error?.code === "login_required",
      markup
    );
  }
});

test("R79 页面分类与附言无关：书签/文章/暂不确定按页面判定，书签无正文配图，手动转存与重新判断可用", async t => {
  let rejudgeCalls = 0;
  const transport = fixtureRoutes({
    "/unknown-manual": htmlPage(AMBIGUOUS_HTML),
    "/unknown-rejudge": () => {
      rejudgeCalls++;
      return htmlPage(rejudgeCalls === 1 ? AMBIGUOUS_HTML : TUTORIAL_HTML);
    },
    "/go-doc": { status: 302, headers: { location: "/learn/guide" } },
    "/go-home": { status: 302, headers: { location: "/" } }
  });
  const pageOpts = { lookup: transport.lookup, request: transport.request };

  // 分类入口：首页、长目录、工具入口、项目主页为书签；og:type=website 教程按文章；信息不足暂不确定。
  const home = await fetchArticlePage("https://site.qatopic.dev/", pageOpts);
  assert.equal(home.kind, "bookmark");
  assert.equal(home.title, "QA 合成站");
  assert.match(home.description, /合成网站首页/);
  assert.equal(home.blocks, undefined);
  assert.equal(home.images, undefined);
  const directory = await fetchArticlePage("https://blog.qatopic.dev/blog/", pageOpts);
  assert.equal(directory.kind, "bookmark");
  assert.equal(directory.title, "全部文章 - QA 博客");
  assert.equal(directory.blocks, undefined);
  const tool = await fetchArticlePage("https://tools.qatopic.dev/tools/json", pageOpts);
  assert.equal(tool.kind, "bookmark");
  assert.equal(tool.title, "JSON 工具 - QA");
  assert.match(tool.description, /JSON 格式化/);
  const project = await fetchArticlePage("https://code.qatopic.dev/qatopic/demo", pageOpts);
  assert.equal(project.kind, "bookmark");
  assert.equal(project.title, "qatopic / demo-project");
  assert.equal(project.blocks, undefined);

  const tutorial = await fetchArticlePage("https://tutorial.qatopic.dev/learn/guide?token=secret#frag", pageOpts);
  assert.equal(tutorial.kind, "article");
  assert.equal(tutorial.title, "合成教程：从零开始");
  assert.equal(tutorial.author, "合成作者");
  assert.equal(tutorial.publishedAt, "2025-05-01T08:00:00Z");
  assert.equal(tutorial.sourceUrl, "https://tutorial.qatopic.dev/learn/guide");
  const codes = tutorial.blocks.filter(block => block.type === "code");
  assert.deepEqual(codes.map(block => block.text), [TUTORIAL_CODE, TUTORIAL_CODE]);
  assert.ok(tutorial.blocks.some(block => block.type === "quote" && block.text === "界面是状态的函数。"));
  const listBlocks = tutorial.blocks.filter(block => block.type === "list");
  assert.deepEqual(listBlocks.map(block => ({ text: block.text, ordered: block.ordered })), [
    { text: "第一步：读取原文", ordered: true },
    { text: "第二步：保留结构", ordered: true },
    { text: "第三步：保存副本", ordered: true }
  ]);
  const table = tutorial.blocks.find(block => block.type === "table");
  assert.equal(table.caption, "表：概念速查");
  assert.equal(table.headerRows, 1);
  assert.deepEqual(table.rows, [["概念", "说明"], ["组件", "可复用的界面单元"], ["状态", "随交互变化的数据"]]);
  const intro = tutorial.blocks.find(block => block.type === "paragraph" && block.text.includes("下一步教程"));
  assert.ok(intro);
  assert.equal(intro.links.length, 1);
  assert.equal(intro.links[0].href, "https://tutorial.qatopic.dev/learn/next");
  assert.equal(intro.text.slice(intro.links[0].start, intro.links[0].end), "下一步教程");
  const serializedTutorial = JSON.stringify(tutorial);
  assert.equal(/javascript:|user:pass/iu.test(serializedTutorial), false);
  assert.deepEqual(tutorial.images, [{
    alt: "结构示意",
    src: "https://tutorial.qatopic.dev/img/real.png",
    caption: "图注：组件树结构"
  }]);
  assert.ok(tutorial.blocks.findIndex(block => block.type === "code") <
    tutorial.blocks.findIndex(block => block.type === "table"));
  assert.ok(tutorial.blocks.findIndex(block => block.type === "table") <
    tutorial.blocks.findIndex(block => block.type === "image"));
  const unknownPage = await fetchArticlePage("https://note.qatopic.dev/unknown", pageOpts);
  assert.equal(unknownPage.kind, "uncertain");
  assert.equal(unknownPage.reasonCode, "classification_insufficient");
  const redirectedPost = await fetchArticlePage("https://tutorial.qatopic.dev/go-doc?token=secret", pageOpts);
  assert.equal(redirectedPost.kind, "article");
  assert.equal(redirectedPost.sourceUrl, "https://tutorial.qatopic.dev/learn/guide");
  const redirectedHome = await fetchArticlePage("https://site.qatopic.dev/go-home", pageOpts);
  assert.equal(redirectedHome.kind, "bookmark");
  assert.equal(redirectedHome.title, "QA 合成站");
  await assert.rejects(
    fetchArticlePage("https://login.qatopic.dev/login", pageOpts),
    error => error.code === "login_required"
  );
  assert.equal(transport.requests.some(options => options.path.includes("logo.png")), false);

  // 端到端：同一消息混发首页与文章，换附言/标点/顺序不改变分类；书签无正文、无配图请求、无快照目录。
  const vaultDir = await tempDir(t, "shiji-qa-classify-");
  const vault = await openVault(vaultDir);
  const forceFlags = [];
  const archive = await openTracked(t, {
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async (url, options) => {
      forceFlags.push({ path: new URL(url).pathname, forceArticle: options.forceArticle === true });
      return await fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request });
    },
    fetchImage: async (url, options) => await fetchImageResource(url, {
      ...options, lookup: transport.lookup, request: transport.request
    })
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const homeUrl = "https://site.qatopic.dev/";
  const postUrl = "https://tutorial.qatopic.dev/learn/guide?from=share#top";
  const variants = [
    { text: `${homeUrl} ${postUrl}`, order: ["home", "post"] },
    { text: `别打开 ${homeUrl}，只留网址 ${postUrl}`, order: ["home", "post"] },
    { text: `只保存，不分析：${homeUrl}；要不要打开 ${postUrl}`, order: ["home", "post"] },
    { text: `（只留网址 ${postUrl}）……还有 ${homeUrl}`, order: ["post", "home"] },
    { text: `别打开 ${homeUrl} 只保存，不分析 ${postUrl}`, order: ["home", "post"] }
  ];
  const requestsBeforeVariants = transport.requests.length;
  const imageBeforeVariants = transport.requests.filter(options => options.path === "/img/real.png").length;
  const messageIds = [];
  for (const variant of variants) {
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, { id, text: variant.text });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 2);
    assert.equal("intent" in posted.body.archive, false);
    const activityBody = await waitFor(env, id, links =>
      links.every(link => link.status === "bookmark" || link.status === "saved"));
    const expected = variant.order.map(kind => kind === "home" ? "bookmark" : "saved");
    assert.deepEqual(activityBody.links.map(link => link.status), expected, variant.text);
    const homeLink = activityBody.links.find(link => link.url === homeUrl);
    assert.equal(homeLink.status, "bookmark");
    assert.equal(homeLink.title, "QA 合成站");
    assert.match(homeLink.description, /合成网站首页/);
    assert.equal(homeLink.siteName, "QA 合成站");
    assert.equal(homeLink.canRetry, false);
    assert.equal(homeLink.canArchive, false);
    assert.equal(homeLink.canRejudge, false);
    assert.match(homeLink.bookmarkId, /^[0-9a-f-]{36}$/u);
    assert.equal((await api(env, "/api/archives/" + homeLink.bookmarkId)).status, 404);
    const postLink = activityBody.links.find(link => link.url === postUrl);
    assert.equal(postLink.status, "saved");
    assert.equal(postLink.title, "合成教程：从零开始");
    assert.equal(postLink.imageCount, 1);
    const snapshot = await api(env, "/api/archives/" + postLink.snapshotId);
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.title, "合成教程：从零开始");
    assert.equal(snapshot.body.author, "合成作者");
    assert.equal(snapshot.body.publishedAt, "2025-05-01T08:00:00Z");
    assert.equal(snapshot.body.sourceUrl, "https://tutorial.qatopic.dev/learn/guide");
    assert.equal(snapshot.body.blocks.filter(block => block.type === "code").map(block => block.text).join("|"),
      TUTORIAL_CODE + "|" + TUTORIAL_CODE);
    const image = await api(env, snapshot.body.images[0].url);
    assert.equal(image.status, 200);
    assert.deepEqual(image.body, PNG);
    const manifestText = await readFile(path.join(vaultDir, "archives", "snapshots", postLink.snapshotId, "manifest.json"), "utf8");
    assert.equal(/token=secret|from=share|user:pass|javascript:/iu.test(manifestText), false);
    const recordText = await readFile(path.join(vaultDir, "records", id + ".md"), "utf8");
    assert.ok(recordText.includes(variant.text), "原记录保留原话与原 URL");
    messageIds.push({ id, activity: activityBody });
  }
  const variantPageRequests = transport.requests
    .filter(options => !options.path.startsWith("/img/")).length -
    transport.requests.slice(0, requestsBeforeVariants).filter(options => !options.path.startsWith("/img/")).length;
  const variantImageRequests = transport.requests.filter(options => options.path === "/img/real.png").length - imageBeforeVariants;
  // 双队列语义：空闲链接识别后直接交接同一响应（1 次请求）；因网页队列忙而排队的链接为有限识别 1 次 + 正式取回 1 次（至多 2 次），不算重复下载。
  assert.equal(variantPageRequests, variants.length * 3, "每条消息两条链接：1 条空闲复用 + 1 条有限识别后正式取回（3 次 HTTP，合计每条链接完整处理一次）");
  assert.equal(variantImageRequests, variants.length, "每篇文章各取一次配图，书签不取配图");
  assert.equal(transport.requests.some(options => options.path === "/img/logo.png"), false, "书签不得请求页面图片");
  const snapshotDirs = await readdir(path.join(vaultDir, "archives", "snapshots"));
  assert.equal(snapshotDirs.length, variants.length);
  const bookmarkIds = messageIds.map(item => item.activity.links.find(link => link.status === "bookmark").bookmarkId);
  for (const bookmarkId of bookmarkIds) assert.equal(snapshotDirs.includes(bookmarkId), false, "书签不得创建快照目录");
  const db = new DatabaseSync(path.join(vaultDir, "archives", "state.sqlite"));
  const bookmarkColumns = db.prepare("PRAGMA table_info(archive_bookmarks)").all().map(row => row.name).sort();
  assert.deepEqual(bookmarkColumns, [
    "attempt", "bookmark_id", "description", "job_kind", "link_index", "message_id",
    "published_at", "revision", "scope", "site_name", "source_url", "title", "url_hash"
  ]);
  const bookmarkRows = db.prepare("SELECT * FROM archive_bookmarks ORDER BY rowid").all();
  assert.equal(bookmarkRows.length, variants.length);
  for (const row of bookmarkRows) {
    assert.equal(row.title, "QA 合成站");
    assert.match(row.description, /合成网站首页/);
    assert.equal(row.site_name, "QA 合成站");
    assert.equal(row.source_url, homeUrl);
    assert.equal(row.url_hash, sha256Hex(homeUrl));
    assert.equal(Object.values(row).some(value => typeof value === "string" && /<html|blocks|images/iu.test(value)), false);
  }
  const bookmarkJobRows = db.prepare("SELECT state, snapshot_id FROM archive_jobs WHERE link_index=0").all();
  db.close();
  assert.ok(bookmarkJobRows.length === variants.length);
  for (const row of bookmarkJobRows) assert.equal(row.state, "done");
  // 书签操作不重新联网或改写结果。
  const callsBeforeBookmarkActions = transport.requests.length;
  const firstBookmarkIndex = messageIds[0].activity.links.findIndex(link => link.status === "bookmark");
  for (const route of ["archive", "archive/rejudge", "archive/retry"]) {
    const result = await api(env, `/api/messages/${messageIds[0].id}/${route}`, {
      method: "POST", json: { revision: messageIds[0].activity.revision, linkIndex: firstBookmarkIndex }
    });
    assert.equal(result.status, 200, route + " " + JSON.stringify(result.body));
    if (result.body.links) assert.equal(result.body.links[firstBookmarkIndex].status, "bookmark");
  }
  await sleep(60);
  assert.equal(transport.requests.length, callsBeforeBookmarkActions, "书签重试/手动/重新判断不得重新联网");

  // 暂不确定：保留链接和原因，可重新判断或手动强制转存；登录页失败不冒充已保存。
  const uncertainId = crypto.randomUUID();
  await sendMessage(env, { id: uncertainId, text: "要不要打开 https://note.qatopic.dev/unknown" });
  let uncertainActivity = await waitFor(env, uncertainId, links => links[0].status === "uncertain");
  assert.equal(uncertainActivity.links[0].errorCode, "classification_insufficient");
  assert.match(uncertainActivity.links[0].reason, /暂不确定是书签还是文章/);
  assert.equal(uncertainActivity.links[0].canRetry, false);
  assert.equal(uncertainActivity.links[0].canArchive, true);
  assert.equal(uncertainActivity.links[0].canRejudge, true);
  assert.equal("snapshotId" in uncertainActivity.links[0], false);
  const uncertainRetry = await api(env, `/api/messages/${uncertainId}/archive/retry`, {
    method: "POST", json: { revision: uncertainActivity.revision }
  });
  assert.equal(uncertainRetry.status, 200);
  await sleep(40);
  assert.equal((await activity(env, uncertainId)).body.links[0].status, "uncertain");

  const rejudgeId = crypto.randomUUID();
  await sendMessage(env, { id: rejudgeId, text: "只留网址 https://note.qatopic.dev/unknown-rejudge" });
  let rejudgeActivity = await waitFor(env, rejudgeId, links => links[0].status === "uncertain");
  assert.equal(rejudgeActivity.links[0].errorCode, "classification_insufficient");
  const rejudge = await api(env, `/api/messages/${rejudgeId}/archive/rejudge`, {
    method: "POST", json: { revision: rejudgeActivity.revision, linkIndex: 0 }
  });
  assert.equal(rejudge.status, 200, JSON.stringify(rejudge.body));
  assert.equal(rejudge.body.links[0].status, "pending");
  rejudgeActivity = await waitFor(env, rejudgeId, links => links[0].status === "saved");
  assert.equal(rejudgeActivity.links[0].title, "合成教程：从零开始");
  assert.deepEqual(forceFlags.filter(flag => flag.path === "/unknown-rejudge").map(flag => flag.forceArticle), [false, false, false, false],
    "双队列下自动识别+页面处理与重新判断后的识别+页面处理均不强制转存");

  const manualId = crypto.randomUUID();
  await sendMessage(env, { id: manualId, text: "只保存，不分析 https://note.qatopic.dev/unknown-manual" });
  let manualActivity = await waitFor(env, manualId, links => links[0].status === "uncertain");
  const manual = await api(env, `/api/messages/${manualId}/archive`, {
    method: "POST", json: { revision: manualActivity.revision, linkIndex: 0 }
  });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.links[0].status, "pending");
  manualActivity = await waitFor(env, manualId, links => links[0].status === "saved");
  const manualSnapshot = await api(env, "/api/archives/" + manualActivity.links[0].snapshotId);
  assert.equal(manualSnapshot.status, 200);
  assert.ok(manualSnapshot.body.blocks.some(block => block.type === "paragraph" && block.text.includes("信息不足")));
  assert.deepEqual(forceFlags.filter(flag => flag.path === "/unknown-manual").map(flag => flag.forceArticle), [false, false, true, true],
    "自动识别阶段不强制，手动转存后的识别与处理均携带强制标记");
  // 已保存/无法判定之外的旧版本或无效链接位置被拒绝。
  const staleRevision = await api(env, `/api/messages/${manualId}/archive/rejudge`, {
    method: "POST", json: { revision: "not-the-revision", linkIndex: 0 }
  });
  assert.equal(staleRevision.status, 409);
  const badIndex = await api(env, `/api/messages/${manualId}/archive`, {
    method: "POST", json: { revision: manualActivity.revision, linkIndex: 5 }
  });
  assert.equal(badIndex.status, 400);

  const loginId = crypto.randomUUID();
  await sendMessage(env, { id: loginId, text: "别打开 https://login.qatopic.dev/login" });
  let loginActivity = await waitFor(env, loginId, links => links[0].status === "failed");
  assert.equal(loginActivity.links[0].errorCode, "login_required");
  assert.equal(loginActivity.links[0].reason, "页面要求登录，未保存。");
  assert.equal(loginActivity.links[0].canRetry, true);
  const manualLogin = await api(env, `/api/messages/${loginId}/archive`, {
    method: "POST", json: { revision: loginActivity.revision, linkIndex: 0 }
  });
  assert.equal(manualLogin.status, 200);
  loginActivity = await waitFor(env, loginId, links => links[0].status === "failed");
  assert.equal(loginActivity.links[0].errorCode, "login_required");
  assert.deepEqual(forceFlags.filter(flag => flag.path === "/login").map(flag => flag.forceArticle), [false, false, true, true]);

  // 历史笔记（无提交标记）：不自动抓取，状态暂不确定；手动重新判断按同样页面分类规则处理。
  const historyId = crypto.randomUUID();
  const historyText = "历史笔记 https://tutorial.qatopic.dev/learn/guide?from=history";
  await vault.saveMessage({
    id: historyId, text: historyText, category: "旧思", parentId: null, chapterId: null, attachments: [], images: []
  });
  await vault.consumeArchiveOutbox(historyId);
  const historyCallsBefore = transport.requests.length;
  await sleep(80);
  const historyActivity = await activity(env, historyId);
  assert.equal(historyActivity.status, 200);
  assert.equal(historyActivity.body.links[0].status, "uncertain");
  assert.equal(historyActivity.body.links[0].errorCode, "not_classified");
  assert.equal(historyActivity.body.links[0].canArchive, true);
  assert.equal(historyActivity.body.links[0].canRejudge, true);
  assert.equal(transport.requests.length, historyCallsBefore, "历史笔记不得自动联网");
  const historyRejudge = await api(env, `/api/messages/${historyId}/archive/rejudge`, {
    method: "POST", json: { revision: historyActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(historyRejudge.status, 200);
  const historySaved = await waitFor(env, historyId, links => links[0].status === "saved");
  assert.equal(historySaved.links[0].title, "合成教程：从零开始");
  await archive.close();
});

test("R72/R75 混合多链接仅重试失败项，重复投递不重复任务", async t => {
    // 混合多链接：成功副本保留，重试只抓失败项；重复投递不重复建任务。
  const mixedDir = await tempDir(t, "shiji-qa-mixed-");
  const mixedVault = await openVault(mixedDir);
  const fetchCount = new Map();
  let flakyAttempts = 0;
  const mixedArchive = await openTracked(t, {
    vault: mixedVault,
    vaultRoot: mixedVault.rootPath(),
    fetchArticle: async url => {
      fetchCount.set(url, (fetchCount.get(url) || 0) + 1);
      if (url.includes("/flaky")) {
        flakyAttempts++;
        if (flakyAttempts === 1) throw Object.assign(new Error("http"), { code: "http_503" });
      }
      return fakeArticle({ title: "混合-" + new URL(url).pathname, sourceUrl: displayUrl(url) });
    }
  });
  const mixedEnv = { JOURNAL: mixedVault, ARCHIVE: mixedArchive.capability };
  const mixedId = crypto.randomUUID();
  const mixedText = "混合 https://blog.qatopic.dev/good?token=secret#f，https://blog.qatopic.dev/flaky";
  const mixedPost = await sendMessage(mixedEnv, { id: mixedId, text: mixedText });
  assert.equal(mixedPost.status, 201, JSON.stringify(mixedPost.body));
  assert.equal(mixedPost.body.archive.queued, 2);
  // 重复投递同 ID 同内容：返回 200 既有记录，不新增任务或抓取。
  const replayPost = await sendMessage(mixedEnv, { id: mixedId, text: mixedText });
  assert.equal(replayPost.status, 200);
  const conflictPost = await sendMessage(mixedEnv, { id: mixedId, text: mixedText + "改写" });
  assert.equal(conflictPost.status, 409);
  let mixedActivity = await waitFor(mixedEnv, mixedId, links => links[0].status === "saved" && links[1].status === "failed");
  assert.equal(mixedActivity.links[1].reason, "网站返回错误（HTTP 503）。");
  assert.equal(fetchCount.get("https://blog.qatopic.dev/good?token=secret#f"), 1);
  assert.equal(flakyAttempts, 1);
  const goodSnapshot = mixedActivity.links[0].snapshotId;
  // 重复提交同 ID 的不同版本被拒绝；同内容 200 不重新抓取。
  assert.equal(fetchCount.get("https://blog.qatopic.dev/flaky"), 1);
  const retried = await api(mixedEnv, `/api/messages/${mixedId}/archive/retry`, {
    method: "POST", json: { revision: mixedActivity.revision }
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual(retried.body.links.map(link => link.status), ["saved", "pending"]);
  mixedActivity = await waitFor(mixedEnv, mixedId, links => links.every(link => link.status === "saved"));
  assert.equal(mixedActivity.links[0].snapshotId, goodSnapshot, "成功链接的副本不应被替换");
  assert.notEqual(mixedActivity.links[1].snapshotId, goodSnapshot);
  assert.equal(fetchCount.get("https://blog.qatopic.dev/good?token=secret#f"), 1);
  assert.equal(fetchCount.get("https://blog.qatopic.dev/flaky"), 2);
  // 无失败项时再次重试不重新抓取。
  const noopRetry = await api(mixedEnv, `/api/messages/${mixedId}/archive/retry`, {
    method: "POST", json: { revision: mixedActivity.revision }
  });
  assert.equal(noopRetry.status, 200);
  await sleep(50);
  assert.equal(fetchCount.get("https://blog.qatopic.dev/good?token=secret#f"), 1);
  assert.equal(fetchCount.get("https://blog.qatopic.dev/flaky"), 2);
  // 已保存链接再次手动转存不重新抓取。
  const manualSaved = await api(mixedEnv, `/api/messages/${mixedId}/archive`, {
    method: "POST", json: { revision: mixedActivity.revision, linkIndex: 0 }
  });
  assert.equal(manualSaved.status, 200);
  await sleep(50);
  assert.equal(fetchCount.get("https://blog.qatopic.dev/good?token=secret#f"), 1);
  await mixedArchive.close();
});

test("R72/R75 慢站回执、关闭重开、pending 恢复、外部改写/删除后不发布、旧 attempt 不覆盖、日志与清单隐私", async t => {
  // 慢站不阻塞回执；关闭时 running 回到 pending；重启继续。
  const slowDir = await tempDir(t, "shiji-qa-slow-");
  const slowVault = await openVault(slowDir);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let slowCalls = 0;
  const first = await openTracked(t, {
    vault: slowVault,
    vaultRoot: slowVault.rootPath(),
    fetchArticle: async (url, { signal }) => {
      slowCalls++;
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "aborted" }));
        signal.addEventListener("abort", onAbort, { once: true });
        gate.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
      });
      return fakeArticle();
    }
  });
  const env = { JOURNAL: slowVault, ARCHIVE: first.capability };
  const slowId = crypto.randomUUID();
  const started = Date.now();
  const posted = await sendMessage(env, { id: slowId, text: "以后复盘用 https://blog.qatopic.dev/slow?token=secret#frag" });
  assert.ok(Date.now() - started < 1500, "慢站时发送回执应立即返回");
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.ok, true);
  assert.equal(posted.body.archive.queued, 1);
  let slowActivity = await waitFor(env, slowId, links => links[0].status === "running");
  assert.equal(slowActivity.links[0].url, "https://blog.qatopic.dev/slow?token=secret#frag");
  await first.close();
  release();
  // 关闭后任务保留为 pending；重启自动继续。
  const restarted = await openTracked(t, {
    vault: slowVault, vaultRoot: slowVault.rootPath(),
    fetchArticle: async () => fakeArticle({ title: "重启后副本", sourceUrl: "https://blog.qatopic.dev/slow" })
  });
  const env2 = { JOURNAL: slowVault, ARCHIVE: restarted.capability };
  slowActivity = await waitFor(env2, slowId, links => links[0].status === "saved");
  assert.equal(slowCalls, 1);
  const snapshotId = slowActivity.links[0].snapshotId;
  const snapshot = await api(env2, "/api/archives/" + snapshotId);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.title, "重启后副本");
  assert.equal(snapshot.body.sourceUrl, "https://blog.qatopic.dev/slow");
  const manifest = JSON.parse(await readFile(path.join(slowDir, "archives", "snapshots", snapshotId, "manifest.json"), "utf8"));
  assert.equal(manifest.source.urlHash, sha256Hex("https://blog.qatopic.dev/slow?token=secret#frag"));
  assert.equal(JSON.stringify(manifest).includes("secret"), false);
  const state = new DatabaseSync(path.join(slowDir, "archives", "state.sqlite"));
  const jobRow = state.prepare("SELECT state, url, display_url FROM archive_jobs WHERE message_id=?").get(slowId);
  state.close();
  assert.equal(jobRow.state, "done");
  assert.equal(jobRow.url, "https://blog.qatopic.dev/slow");
  assert.equal(jobRow.display_url, "https://blog.qatopic.dev/slow");
  const recordFile = await readFile(path.join(slowDir, "records", slowId + ".md"), "utf8");
  assert.ok(recordFile.includes("https://blog.qatopic.dev/slow?token=secret#frag"));

  // 中断在发布前：遗留 staging 与孤儿快照在启动时清理，running→pending 后重新发布。
  await restarted.close();
  const orphanSnapshot = crypto.randomUUID();
  await mkdir(path.join(slowDir, "archives", "snapshots", orphanSnapshot), { recursive: true });
  await writeFile(path.join(slowDir, "archives", "snapshots", orphanSnapshot, "manifest.json"), "{}");
  const orphanStaging = `${crypto.randomUUID()}-1-${crypto.randomUUID()}`;
  await mkdir(path.join(slowDir, "archives", "staging", orphanStaging), { recursive: true });
  await writeFile(path.join(slowDir, "archives", "staging", orphanStaging, "manifest.json"), "{}");
  const db = new DatabaseSync(path.join(slowDir, "archives", "state.sqlite"));
  db.prepare("UPDATE archive_jobs SET state='running', started_at=?, snapshot_id=NULL, url=? WHERE message_id=?")
    .run(new Date().toISOString(), "https://blog.qatopic.dev/slow?token=secret#frag", slowId);
  db.prepare("DELETE FROM archive_publications WHERE message_id=?").run(slowId);
  db.prepare("DELETE FROM archive_publication_history WHERE message_id=?").run(slowId);
  db.close();
  let recoveryCalls = 0;
  const recovered = await openTracked(t, {
    vault: slowVault, vaultRoot: slowVault.rootPath(),
    fetchArticle: async () => { recoveryCalls++; return fakeArticle({ title: "中断后恢复副本" }); }
  });
  const env3 = { JOURNAL: slowVault, ARCHIVE: recovered.capability };
  const recoveredActivity = await waitFor(env3, slowId, links => links[0].status === "saved");
  assert.equal(recoveryCalls, 1);
  assert.equal(recoveredActivity.links[0].snapshotId !== snapshotId, true);
  await assert.rejects(lstat(path.join(slowDir, "archives", "staging", orphanStaging)));
  await assert.rejects(lstat(path.join(slowDir, "archives", "snapshots", orphanSnapshot)));
  await assert.rejects(lstat(path.join(slowDir, "archives", "snapshots", snapshotId)));
  const recoveredSnapshot = await api(env3, "/api/archives/" + recoveredActivity.links[0].snapshotId);
  assert.equal(recoveredSnapshot.body.title, "中断后恢复副本");
  await recovered.close();

  // 已持久化 pending 意图但尚未派发时崩溃：重启后自动补发（运行外部只留待处理行）。
  const pendingDir = await tempDir(t, "shiji-qa-pending-");
  const pendingVault = await openVault(pendingDir);
  const pendingId = crypto.randomUUID();
  const pendingText = "保存意图后崩溃 https://blog.qatopic.dev/pending?token=hidden";
  await pendingVault.saveMessage({
    id: pendingId, text: pendingText, category: "随手聊", parentId: null, chapterId: null, attachments: [], images: []
  });
  const pendingRecord = await pendingVault.readRecord(pendingId);
  const store = await openArchiveStore(pendingVault.rootPath());
  store.recordIntents({
    scope: "local-owner", messageId: pendingId, revision: pendingRecord.revision, createdAt: pendingRecord.row.created_at,
    now: new Date().toISOString(),
    intents: [{ linkIndex: 0, jobKind: "article", url: pendingText.slice(pendingText.indexOf("https://")), displayUrl: "https://blog.qatopic.dev/pending" }]
  });
  store.close();
  let pendingCalls = 0;
  const pendingArchive = await openTracked(t, {
    vault: pendingVault, vaultRoot: pendingVault.rootPath(),
    fetchArticle: async () => { pendingCalls++; return fakeArticle({ title: "待处理任务恢复" }); }
  });
  const pendingEnv = { JOURNAL: pendingVault, ARCHIVE: pendingArchive.capability };
  await waitFor(pendingEnv, pendingId, links => links[0].status === "saved");
  assert.equal(pendingCalls, 1);
  await pendingArchive.close();

  // 外部改写/删除：运行中的旧任务标 stale 不发布；旧副本 404 且不自动重抓。
  const editDir = await tempDir(t, "shiji-qa-edit-");
  const editVault = await openVault(editDir);
  let releaseEdit;
  const editGate = new Promise(resolve => { releaseEdit = resolve; });
  let releaseDelete;
  const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
  let editCalls = 0;
  const editArchive = await openTracked(t, {
    vault: editVault, vaultRoot: editVault.rootPath(),
    fetchArticle: async (url, { signal }) => {
      editCalls++;
      const gate = url.includes("token=1") ? editGate : url.includes("token=2") ? deleteGate : null;
      if (gate) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "aborted" }));
          signal.addEventListener("abort", onAbort, { once: true });
          gate.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
        });
      }
      return fakeArticle({ title: "编辑测试", sourceUrl: displayUrl(url) });
    }
  });
  const editEnv = { JOURNAL: editVault, ARCHIVE: editArchive.capability };
  const duringId = crypto.randomUUID();
  const duringText = "编辑中 https://blog.qatopic.dev/during?token=1";
  await sendMessage(editEnv, { id: duringId, text: duringText });
  await waitFor(editEnv, duringId, links => links[0].status === "running");
  const duringFile = path.join(editDir, "records", duringId + ".md");
  const duringOriginal = await readFile(duringFile, "utf8");
  await writeFile(duringFile, duringOriginal.replace(duringText, duringText + "\n外部修改"), "utf8");
  releaseEdit();
  await sleep(150);
  const editDb = new DatabaseSync(path.join(editDir, "archives", "state.sqlite"));
  const staleRows = editDb.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=?").all(duringId);
  const publicationCount = editDb.prepare("SELECT COUNT(*) AS count FROM archive_publications WHERE message_id=?").get(duringId).count;
  editDb.close();
  assert.equal(staleRows.length, 1);
  assert.equal(staleRows[0].state, "stale", JSON.stringify(staleRows));
  assert.equal(staleRows[0].error_code, "source_changed");
  assert.equal(publicationCount, 0, "原记录改写后旧任务不得发布快照");
  const snapshotsAfterStale = await readdir(path.join(editDir, "archives", "snapshots"));
  assert.deepEqual(snapshotsAfterStale, []);
  const afterEdit = await activity(editEnv, duringId);
  assert.equal(afterEdit.body.links[0].status, "uncertain");
  assert.equal(afterEdit.body.links[0].errorCode, "not_classified");
  assert.equal(afterEdit.body.links[0].canArchive, true);
  assert.equal(afterEdit.body.links[0].canRejudge, true);
  assert.equal(editCalls, 1, "外部改写后不得自动重新抓取");
  // 手动转存新版本可以成功。
  const manualEdited = await api(editEnv, `/api/messages/${duringId}/archive`, {
    method: "POST", json: { revision: afterEdit.body.revision, linkIndex: 0 }
  });
  assert.equal(manualEdited.status, 200, JSON.stringify(manualEdited.body));
  const manualEditedActivity = await waitFor(editEnv, duringId, links => links[0].status === "saved");
  const editedSnapshotId = manualEditedActivity.links[0].snapshotId;
  // 已保存后再次外部改写：旧副本 404，不自动抓取；手动转存新版本生成新快照。
  const savedFile = await readFile(duringFile, "utf8");
  await writeFile(duringFile, savedFile.replace("\n外部修改", "\n再次外部修改"), "utf8");
  assert.equal((await api(editEnv, "/api/archives/" + editedSnapshotId)).status, 404);
  assert.equal((await api(editEnv, "/api/archives/" + editedSnapshotId + "/images/0")).status, 404);
  const afterSecondEdit = await activity(editEnv, duringId);
  assert.equal(afterSecondEdit.body.links[0].status, "uncertain");
  assert.equal(afterSecondEdit.body.links[0].errorCode, "not_classified");
  assert.equal(editCalls, 2, "再次外部编辑不得自动重抓");
  // 外部删除记录：旧副本 404；运行中的任务标 stale。
  const deleteId = crypto.randomUUID();
  await sendMessage(editEnv, { id: deleteId, text: "删除中 https://blog.qatopic.dev/during?token=2" });
  await waitFor(editEnv, deleteId, links => links[0].status === "running");
  await rm(path.join(editDir, "records", deleteId + ".md"));
  releaseDelete();
  await sleep(150);
  assert.equal((await api(editEnv, "/api/messages/" + deleteId + "/activity")).status, 404);
  assert.equal(editCalls, 3, "删除来源不得发布且不得自动重抓");
  const deleteDb = new DatabaseSync(path.join(editDir, "archives", "state.sqlite"));
  const deleteRows = deleteDb.prepare("SELECT state FROM archive_jobs WHERE message_id=?").all(deleteId);
  deleteDb.close();
  assert.deepEqual(deleteRows.map(row => row.state), ["stale"]);
  await editArchive.close();

  // 日志只记任务 ID 与错误类别，不记录 URL 与秘密查询参数。
  const logDir = await tempDir(t, "shiji-qa-log-");
  const logVault = await openVault(logDir);
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(" ")); };
  try {
    const logArchive = await openTracked(t, {
      vault: logVault, vaultRoot: logVault.rootPath(),
      fetchArticle: async () => { throw Object.assign(new Error("boom"), { code: "http_503" }); }
    });
    const logEnv = { JOURNAL: logVault, ARCHIVE: logArchive.capability };
    const logId = crypto.randomUUID();
    await sendMessage(logEnv, { id: logId, text: "失败记录 https://blog.qatopic.dev/fail?token=supersecret#frag" });
    await waitFor(logEnv, logId, links => links[0].status === "failed");
    await logArchive.close();
  } finally {
    console.error = originalError;
  }
  assert.ok(logged.length >= 1);
  const joined = logged.join("\n");
  assert.equal(joined.includes("supersecret"), false, joined);
  assert.equal(joined.includes("token="), false, joined);
  assert.equal(joined.includes("frag"), false, joined);
  assert.equal(joined.includes("blog.qatopic.dev"), false, joined);
  assert.match(joined, /journal_archive_job_error [0-9a-f-]{36} http_503/u);
});

test("R75 旧 attempt 不得覆盖较新 publication（同任务状态匹配时按 attempt 拒绝）", async t => {
  const dir = await tempDir(t, "shiji-qa-attempt-");
  const vault = await openVault(dir);
  const store = await openArchiveStore(vault.rootPath());
  try {
    const now = new Date().toISOString();
    const messageId = crypto.randomUUID();
    await vault.saveMessage({
      id: messageId, text: "顺序 https://blog.qatopic.dev/order", category: "随手聊",
      parentId: null, chapterId: null, attachments: [], images: []
    });
    const record = await vault.readRecord(messageId);
    store.recordIntents({
      scope: "local-owner", messageId, revision: record.revision, createdAt: record.row.created_at,
      now, intents: [{ linkIndex: 0, jobKind: "article", url: "https://blog.qatopic.dev/order", displayUrl: "https://blog.qatopic.dev/order" }]
    });
    const job = store.claimNextJob(now);
    // 模拟较新 attempt 2 已发布，而旧 attempt 1 迟到。
    const newerSnapshot = crypto.randomUUID();
    const db = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
    db.prepare("UPDATE archive_jobs SET attempt=2 WHERE id=?").run(job.id);
    const stagingNew = await store.createStagingDir(job.id, 2);
    await store.writeStagingFile(stagingNew, "manifest.json", Buffer.from(JSON.stringify({ version: 1, id: newerSnapshot })));
    const publishedNew = await store.publishStagedSnapshot({
      stagingPath: stagingNew, snapshotId: newerSnapshot, jobId: job.id, attempt: 2,
      state: "saved", title: "新标题", missingImages: 0, imageCount: 0, publishedAt: now, now
    });
    assert.equal(publishedNew.ok, true);
    // 让旧 attempt 1 处于 running 以直接触达 existing.attempt > attempt 分支。
    db.prepare("UPDATE archive_jobs SET state='running', attempt=1 WHERE id=?").run(job.id);
    db.close();
    const oldSnapshot = crypto.randomUUID();
    const stagingOld = await store.createStagingDir(job.id, 1);
    await store.writeStagingFile(stagingOld, "manifest.json", Buffer.from(JSON.stringify({ version: 1, id: oldSnapshot })));
    const older = await store.publishStagedSnapshot({
      stagingPath: stagingOld, snapshotId: oldSnapshot, jobId: job.id, attempt: 1,
      state: "saved", title: "旧标题", missingImages: 0, imageCount: 0, publishedAt: now, now
    });
    assert.equal(older.ok, false);
    assert.equal(older.reason, "superseded");
    const publication = store.getPublicationByKey({
      scope: "local-owner", messageId, revision: record.revision, linkIndex: 0, jobKind: "article"
    });
    assert.equal(publication.snapshot_id, newerSnapshot);
    assert.equal(publication.title, "新标题");
    await assert.rejects(lstat(path.join(dir, "archives", "snapshots", oldSnapshot)));
  } finally {
    store.close();
  }
});

test("R76/R80 所有权、快照完整性、关系 frontmatter 不改版本、备份恢复与损坏队列", async t => {
  const dir = await tempDir(t, "shiji-qa-owner-");
  const vault = await openVault(dir);
  const transport = routesHandler({
    "/rel": { status: 200, headers: { "content-type": "text/html; charset=utf-8" },
      body: Buffer.from(htmlArticle({ title: "关系文章", body: "<img src=\"/pic.png\" alt=\"配图\">" })) },
    "/pic.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
    "/other": { status: 200, headers: { "content-type": "text/html; charset=utf-8" },
      body: Buffer.from(htmlArticle({ title: "另一文章" })) }
  });
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };

  // 隔离账户：状态、副本、配图、重试、手动转存均 404。
  const ownerId = crypto.randomUUID();
  const ownerText = "隔离账户 https://blog.qatopic.dev/rel?token=secret#frag";
  const ownerPosted = await sendMessage(env, { owner: "owner-a", id: ownerId, text: ownerText });
  assert.equal(ownerPosted.status, 201, JSON.stringify(ownerPosted.body));
  const ownerActivity = await waitFor(env, ownerId, links => links[0].status === "saved", { owner: "owner-a" });
  const ownerSnapshot = ownerActivity.links[0].snapshotId;
  assert.equal((await activity(env, ownerId, "owner-b")).status, 404);
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot, { owner: "owner-b" })).status, 404);
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot + "/images/0", { owner: "owner-b" })).status, 404);
  assert.equal((await api(env, `/api/messages/${ownerId}/archive/retry`, {
    owner: "owner-b", method: "POST", json: { revision: ownerActivity.revision }
  })).status, 404);
  assert.equal((await api(env, `/api/messages/${ownerId}/archive`, {
    owner: "owner-b", method: "POST", json: { revision: ownerActivity.revision, linkIndex: 0 }
  })).status, 404);
  assert.equal((await api(env, `/api/messages/${ownerId}/archive/rejudge`, {
    owner: "owner-b", method: "POST", json: { revision: ownerActivity.revision, linkIndex: 0 }
  })).status, 404);
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot, { owner: "owner-a" })).status, 200);
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot + "/images/0", { owner: "owner-a" })).status, 200);

  // 配图与清单完整性：篡改字节或清单结构后 404。
  const snapshotDir = path.join(dir, "archives", "snapshots", ownerSnapshot);
  const manifestFile = path.join(snapshotDir, "manifest.json");
  const imageFile = path.join(snapshotDir, PNG_HASH + ".png");
  const manifestRaw = await readFile(manifestFile, "utf8");
  const originalImage = await readFile(imageFile);
  await writeFile(imageFile, Buffer.concat([originalImage, Buffer.from("x")]));
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot + "/images/0", { owner: "owner-a" })).status, 404);
  await writeFile(imageFile, originalImage);
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot + "/images/0", { owner: "owner-a" })).status, 200);
  await writeFile(manifestFile, JSON.stringify({ ...JSON.parse(manifestRaw), source: { ...JSON.parse(manifestRaw).source, urlHash: "0".repeat(64) } }));
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot, { owner: "owner-a" })).status, 404);
  await writeFile(manifestFile, "{broken");
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot, { owner: "owner-a" })).status, 404);
  await writeFile(manifestFile, manifestRaw);
  assert.equal((await api(env, "/api/archives/" + ownerSnapshot, { owner: "owner-a" })).status, 200);
  for (const badRoute of [
    "/api/archives/..%2F..%2Fetc",
    "/api/archives/" + ownerSnapshot + "/images/-1",
    "/api/archives/" + ownerSnapshot + "/images/999",
    "/api/archives/" + ownerSnapshot + "/images/abc",
    "/api/archives/not-a-uuid"
  ]) {
    assert.equal((await api(env, badRoute, { owner: "owner-a" })).status, 404, badRoute);
  }

  // 备份恢复：停服复制整个 vault 到另一目录，副本仍可读快照、配图与原记录。
  await archive.close();
  const backupDir = await tempDir(t, "shiji-qa-backup-");
  await cp(dir, backupDir, { recursive: true });
  const backupVault = await openVault(backupDir);
  const offlineTransport = createMockTransport({ error: Object.assign(new Error("offline"), { code: "ECONNREFUSED" }) });
  const backupArchive = await archiveWithTransport(t, offlineTransport, { vault: backupVault });
  const backupEnv = { JOURNAL: backupVault, ARCHIVE: backupArchive.capability };
  const backupSnapshot = await api(backupEnv, "/api/archives/" + ownerSnapshot, { owner: "owner-a" });
  assert.equal(backupSnapshot.status, 200);
  assert.equal(backupSnapshot.body.title, "关系文章");
  assert.equal(backupSnapshot.body.sourceUrl, "https://blog.qatopic.dev/rel");
  assert.equal(backupSnapshot.body.partial, false);
  const backupImage = await api(backupEnv, "/api/archives/" + ownerSnapshot + "/images/0", { owner: "owner-a" });
  assert.equal(backupImage.status, 200);
  assert.deepEqual(backupImage.body, PNG);
  const backupList = await api(backupEnv, "/api/messages", { owner: "owner-a" });
  assert.equal(backupList.body.messages.find(message => message.id === ownerId).text, ownerText);
  assert.equal(offlineTransport.requests.length, 0, "读取已有副本不应访问原站");
  // 打包/副本打开不改变原 vault。
  const originalVault = await openVault(dir);
  assert.equal((await originalVault.readRecord(ownerId)).row.text, ownerText);
  await backupArchive.close();

  // 接受/忽略相关记录只改 frontmatter，不改变归档来源版本。
  const relVaultDir = await tempDir(t, "shiji-qa-rel-");
  const relVault = await openVault(relVaultDir);
  const relTransport = routesHandler({
    "/old": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(htmlArticle({ title: "旧文" })) },
    "/new": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(htmlArticle({ title: "新文" })) },
    "/new2": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(htmlArticle({ title: "新文二" })) }
  });
  const relArchive = await archiveWithTransport(t, relTransport, { vault: relVault });
  const relEnv = { JOURNAL: relVault, ARCHIVE: relArchive.capability };
  await sendMessage(relEnv, { text: "寻找输小赢大的牌局。", category: "牌局" });
  const newPosted = await sendMessage(relEnv, {
    text: "收益不对称的机会。 https://blog.qatopic.dev/new", category: "投资"
  });
  assert.equal(newPosted.status, 201, JSON.stringify(newPosted.body));
  const relRecord = newPosted.body.relatedRecord;
  assert.ok(relRecord, "应生成相关旧记录建议");
  const newId = newPosted.body.message.id;
  const relActivity = await waitFor(relEnv, newId, links => links[0].status === "saved");
  const relSnapshot = relActivity.links[0].snapshotId;
  const decided = await api(relEnv, `/api/related-records/${relRecord.newId}/${relRecord.oldId}`, {
    method: "PUT", json: { decision: "accepted" }
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal((await activity(relEnv, newId)).body.revision, relActivity.revision);
  assert.equal((await api(relEnv, "/api/archives/" + relSnapshot)).status, 200);
  // 忽略：新消息再建一组建议，忽略后快照仍有效且版本不变。
  const new2Posted = await sendMessage(relEnv, {
    text: "收益不对称的机会。 https://blog.qatopic.dev/new2", category: "投资"
  });
  assert.equal(new2Posted.status, 201);
  const relRecord2 = new2Posted.body.relatedRecord;
  assert.ok(relRecord2, "应生成第二组相关建议");
  const new2Id = new2Posted.body.message.id;
  const rel2Activity = await waitFor(relEnv, new2Id, links => links[0].status === "saved");
  const rel2Snapshot = rel2Activity.links[0].snapshotId;
  const ignored = await api(relEnv, `/api/related-records/${relRecord2.newId}/${relRecord2.oldId}`, {
    method: "PUT", json: { decision: "ignored" }
  });
  assert.equal(ignored.status, 200, JSON.stringify(ignored.body));
  assert.equal((await activity(relEnv, new2Id)).body.revision, rel2Activity.revision);
  assert.equal((await api(relEnv, "/api/archives/" + rel2Snapshot)).status, 200);
  await relArchive.close();

  // 归档目录损坏（state.sqlite 损坏）：记事仍成功并单独提示；修复后可手动转存。
  const brokenDir = await tempDir(t, "shiji-qa-broken-db-");
  const brokenVault = await openVault(brokenDir);
  await mkdir(path.join(brokenDir, "archives"), { recursive: true });
  await writeFile(path.join(brokenDir, "archives", "state.sqlite"), "not a sqlite database");
  const brokenArchive = await openTracked(t, {
    vault: brokenVault, vaultRoot: brokenVault.rootPath(),
    fetchArticle: async () => fakeArticle({ title: "修复后手动转存" })
  });
  assert.ok(brokenArchive.initError);
  const brokenEnv = { JOURNAL: brokenVault, ARCHIVE: brokenArchive.capability };
  const brokenId = crypto.randomUUID();
  const brokenPost = await sendMessage(brokenEnv, { id: brokenId, text: "损坏也要记 https://blog.qatopic.dev/broken?token=secret" });
  assert.equal(brokenPost.status, 201, JSON.stringify(brokenPost.body));
  assert.equal(brokenPost.body.archive.ok, false);
  assert.match(brokenPost.body.archive.notice, /消息已保存/);
  assert.match(brokenPost.body.archive.notice, /未能排队/);
  const brokenMessages = await api(brokenEnv, "/api/messages");
  assert.ok(brokenMessages.body.messages.some(message => message.id === brokenId));
  assert.equal((await activity(brokenEnv, brokenId)).status, 503);
  await rm(path.join(brokenDir, "archives"), { recursive: true, force: true });
  const recoveredActivity = await activity(brokenEnv, brokenId);
  assert.equal(recoveredActivity.status, 200);
  assert.equal(recoveredActivity.body.links[0].status, "uncertain");
  assert.equal(recoveredActivity.body.links[0].errorCode, "not_classified");
  assert.equal(recoveredActivity.body.links[0].canArchive, true);
  assert.equal(recoveredActivity.body.links[0].canRejudge, true);
  const recoveredManual = await api(brokenEnv, `/api/messages/${brokenId}/archive`, {
    method: "POST", json: { revision: recoveredActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(recoveredManual.status, 200);
  await waitFor(brokenEnv, brokenId, links => links[0].status === "saved");
  await brokenArchive.close();

  // 权限：POSIX 0700/0600；Windows 上文件与目录存在且非符号链接（跳过 POSIX 权限断言）。
  const permDir = await tempDir(t, "shiji-qa-perm-");
  const permVault = await openVault(permDir);
  const permArchive = await openTracked(t, {
    vault: permVault, vaultRoot: permVault.rootPath(),
    fetchArticle: async () => fakeArticle({
      title: "权限合成",
      images: [{ alt: "图", src: "https://blog.qatopic.dev/pic.png" }],
      blocks: [
        { type: "paragraph", text: "权限测试正文足够长用于通过抽取阈值并继续补充内容。" },
        { type: "image", imageIndex: 0 }
      ]
    }),
    fetchImage: async () => ({ type: "image/png", body: PNG, size: PNG.length, sha256: PNG_HASH })
  });
  const permEnv = { JOURNAL: permVault, ARCHIVE: permArchive.capability };
  const permId = crypto.randomUUID();
  await sendMessage(permEnv, { id: permId, text: "权限 https://blog.qatopic.dev/perm" });
  const permActivity = await waitFor(permEnv, permId, links => links[0].status === "saved");
  const permSnap = permActivity.links[0].snapshotId;
  const paths = [
    path.join(permDir, "archives"),
    path.join(permDir, "archives", "snapshots"),
    path.join(permDir, "archives", "staging"),
    path.join(permDir, "archives", "snapshots", permSnap),
    path.join(permDir, "archives", "state.sqlite"),
    path.join(permDir, "archives", "snapshots", permSnap, "manifest.json"),
    path.join(permDir, "archives", "snapshots", permSnap, PNG_HASH + ".png")
  ];
  for (const file of paths) {
    const info = await lstat(file);
    assert.equal(info.isSymbolicLink(), false, file);
  }
  if (process.platform !== "win32") {
    for (const folder of paths.slice(0, 4)) assert.equal((await stat(folder)).mode & 0o777, 0o700, folder);
    for (const file of paths.slice(4)) assert.equal((await stat(file)).mode & 0o777, 0o600, file);
  }
  await permArchive.close();
  if (process.platform !== "win32") {
    // 归档目录本身是符号链接时拒绝打开。
    const symDir = await tempDir(t, "shiji-qa-symlink-");
    const symVault = await openVault(symDir);
    const outside = await tempDir(t, "shiji-qa-outside-");
    await symlink(outside, path.join(symDir, "archives"));
    await assert.rejects(openArchiveStore(symVault.rootPath()), error => error.code === "INVALID_ARCHIVE_DIR");
  }
});

test("R76/R79 本机服务：Vault 注入归档能力与私有目录，SQLite 模式无归档能力与目录", async t => {
  const startJournal = async (envOverrides) => {
    const child = spawn(process.execPath, ["local.mjs"], {
      cwd: projectRoot,
      env: createServiceEnv({ PORT: "0", ...envOverrides }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once("close", resolve));
    const base = await new Promise((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => reject(new Error("Journal did not start: " + stderr)), 10000);
      child.stdout.setEncoding("utf8").on("data", chunk => {
        stdout += chunk;
        const match = stdout.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      closed.then(code => {
        if (!stdout.includes("Journal ready at")) { clearTimeout(timer); reject(new Error("Journal closed (" + code + "): " + stderr)); }
      });
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    });
    return {
      base,
      stderr: () => stderr,
      stop: async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      }
    };
  };

  const vaultDir = await tempDir(t, "shiji-qa-server-vault-");
  const server = await startJournal({ JOURNAL_VAULT: vaultDir });
  const listed = await (await fetch(server.base + "/api/messages")).json();
  assert.equal(listed.capabilities.archive, true);
  assert.equal(listed.capabilities.conclusions, true);
  const form = new FormData();
  const messageId = crypto.randomUUID();
  const rawText = "只留网址 https://example.com/blocked?token=secret#frag";
  form.set("id", messageId);
  form.set("text", rawText);
  form.set("category", "随手聊");
  const postedResponse = await fetch(server.base + "/api/messages", { method: "POST", body: form });
  const posted = await postedResponse.json();
  assert.equal(postedResponse.status, 201, JSON.stringify(posted));
  assert.equal(posted.message.text, rawText);
  assert.equal(posted.archive.ok, true);
  assert.equal(posted.archive.queued, 0);
  assert.equal("intent" in posted.archive, false);
  const activityResponse = await (await fetch(server.base + `/api/messages/${messageId}/activity`)).json();
  assert.equal(activityResponse.links[0].status, "failed");
  assert.equal(activityResponse.links[0].errorCode, "blocked_hostname");
  assert.equal(activityResponse.links[0].reason, "不是可访问的公网地址。");
  const files = await readdir(path.join(vaultDir, "archives"));
  assert.ok(files.includes("state.sqlite"));
  assert.ok(files.includes("snapshots"));
  assert.equal(server.stderr().includes("secret"), false);
  await server.stop();
  const restarted = await startJournal({ JOURNAL_VAULT: vaultDir });
  const persisted = await (await fetch(restarted.base + `/api/messages/${messageId}/activity`)).json();
  assert.equal(persisted.links[0].status, "failed");
  assert.equal(persisted.links[0].errorCode, "blocked_hostname");
  await restarted.stop();

  // SQLite 模式：无归档能力、接口 404、无归档目录/界面数据，原功能可用。
  const dataDir = await tempDir(t, "shiji-qa-server-sqlite-");
  const sqlite = await startJournal({ JOURNAL_DATA: dataDir });
  const sqliteListed = await (await fetch(sqlite.base + "/api/messages")).json();
  assert.equal(sqliteListed.capabilities.archive, false);
  const sqliteForm = new FormData();
  const sqliteId = crypto.randomUUID();
  const sqliteText = "SQLite 记录 https://blog.qatopic.dev/x?token=secret";
  sqliteForm.set("id", sqliteId);
  sqliteForm.set("text", sqliteText);
  sqliteForm.set("category", "随手聊");
  const sqlitePosted = await (await fetch(sqlite.base + "/api/messages", { method: "POST", body: sqliteForm })).json();
  assert.equal(sqlitePosted.message.text, sqliteText);
  assert.equal("archive" in sqlitePosted, false);
  assert.equal((await fetch(sqlite.base + `/api/messages/${sqliteId}/activity`)).status, 404);
  assert.equal((await fetch(sqlite.base + `/api/messages/${sqliteId}/archive`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: "x", linkIndex: 0 })
  })).status, 404);
  assert.equal((await fetch(sqlite.base + `/api/messages/${sqliteId}/archive/retry`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: "x" })
  })).status, 404);
  assert.equal((await fetch(sqlite.base + `/api/messages/${sqliteId}/archive/rejudge`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: "x", linkIndex: 0 })
  })).status, 404);
  assert.equal((await fetch(sqlite.base + "/api/archives/" + crypto.randomUUID())).status, 404);
  assert.equal((await fetch(sqlite.base + "/api/archives/" + crypto.randomUUID() + "/images/0")).status, 404);
  const sqliteMessages = await (await fetch(sqlite.base + "/api/messages")).json();
  assert.ok(sqliteMessages.messages.some(message => message.id === sqliteId));
  const search = await (await fetch(sqlite.base + "/api/search?" + new URLSearchParams({ q: "SQLite 记录" }))).json();
  assert.equal(search.messages[0].id, sqliteId);
  const sqliteFiles = await readdir(dataDir);
  assert.ok(sqliteFiles.includes("journal.sqlite"));
  assert.equal(sqliteFiles.includes("archives"), false);
  assert.equal(sqlite.stderr().includes("secret"), false);
  await sqlite.stop();
});

test("R72/R75/R79 提交标记恢复：保存与派发之间中断按页面分类补发，附言不影响，无链接/不匹配标记不联网", async t => {
  const transport = fixtureRoutes({ "/unknown": htmlPage(AMBIGUOUS_HTML) });
  const dir = await tempDir(t, "shiji-qa-outbox-");
  const vault = await openVault(dir);
  const homeUrl = "https://site.qatopic.dev/";
  const postUrl = "https://tutorial.qatopic.dev/learn/guide?token=secret#frag";
  const annotId = crypto.randomUUID();
  await vault.saveMessage({
    id: annotId, text: `只留网址 ${homeUrl} 别打开 ${postUrl}`, category: "随手聊",
    parentId: null, chapterId: null, attachments: [], images: []
  });
  const ambiguousId = crypto.randomUUID();
  await vault.saveMessage({
    id: ambiguousId, text: "只保存，不分析 https://note.qatopic.dev/unknown", category: "随手聊",
    parentId: null, chapterId: null, attachments: [], images: []
  });
  const plainId = crypto.randomUUID();
  await vault.saveMessage({
    id: plainId, text: "没有链接的普通消息", category: "随手聊",
    parentId: null, chapterId: null, attachments: [], images: []
  });
  const mismatchId = crypto.randomUUID();
  await vault.saveMessage({
    id: mismatchId, text: "不匹配标记 https://site.qatopic.dev/", category: "随手聊",
    parentId: null, chapterId: null, attachments: [], images: []
  });
  const missingId = crypto.randomUUID();
  const outboxDir = path.join(dir, "archive-outbox");
  const markerFiles = await readdir(outboxDir);
  assert.ok(markerFiles.some(name => name === annotId + ".json"));
  assert.ok(markerFiles.some(name => name === ambiguousId + ".json"));
  // 校验属性：标记是普通文件；非 win32 检查 0700/0600。
  const markerInfo = await lstat(path.join(outboxDir, annotId + ".json"));
  assert.equal(markerInfo.isFile(), true);
  assert.equal(markerInfo.isSymbolicLink(), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(outboxDir)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(outboxDir, annotId + ".json"))).mode & 0o777, 0o600);
  }
  // 篡改标记内容哈希与写入一个无对应记录的标记。
  const mismatchMarkerFile = path.join(outboxDir, mismatchId + ".json");
  const mismatchMarker = JSON.parse(await readFile(mismatchMarkerFile, "utf8"));
  await writeFile(mismatchMarkerFile, JSON.stringify({ ...mismatchMarker, textHash: "0".repeat(64) }));
  await writeFile(path.join(outboxDir, missingId + ".json"), JSON.stringify({
    version: 1, messageId: missingId, textHash: "a".repeat(64), createdAt: new Date().toISOString()
  }));
  await writeFile(path.join(outboxDir, "not-a-message.json"), "{}");
  const brokenId = crypto.randomUUID();
  await writeFile(path.join(outboxDir, brokenId + ".json"), "{broken");

  const archive = await openTracked(t, {
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: async (url, options) => await fetchArticlePage(url, {
      ...options, lookup: transport.lookup, request: transport.request
    }),
    fetchImage: async (url, options) => await fetchImageResource(url, {
      ...options, lookup: transport.lookup, request: transport.request
    })
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const annotActivity = await waitFor(env, annotId, links =>
    links[0].status === "bookmark" && links[1].status === "saved");
  assert.equal(annotActivity.links[0].url, homeUrl);
  assert.equal(annotActivity.links[0].status, "bookmark");
  assert.equal(annotActivity.links[0].title, "QA 合成站");
  assert.equal(annotActivity.links[1].url, postUrl);
  assert.equal(annotActivity.links[1].status, "saved");
  assert.equal(annotActivity.links[1].title, "合成教程：从零开始");
  const annotSnapshot = await api(env, "/api/archives/" + annotActivity.links[1].snapshotId);
  assert.equal(annotSnapshot.status, 200);
  assert.equal(annotSnapshot.body.sourceUrl, "https://tutorial.qatopic.dev/learn/guide");
  const ambiguousActivity = await waitFor(env, ambiguousId, links => links[0].status === "uncertain");
  assert.equal(ambiguousActivity.links[0].errorCode, "classification_insufficient");
  await sleep(60);
  // 双队列语义：3 条链接中 1 条空闲复用响应（1 次请求），另 2 条排队后各为有限识别 1 次 + 正式取回 1 次（各 2 次）；配图只完整取回 1 次，不把有限识别算作重复下载。
  const pageCount = pathname => transport.requests.filter(options => options.path === pathname).length;
  const pageCounts = [
    pageCount("/"), pageCount("/learn/guide?token=secret"), pageCount("/unknown")
  ].sort((left, right) => left - right);
  assert.deepEqual(pageCounts, [1, 2, 2], "三条链接：一条空闲复用 1 次，两条排队各识别+取回 2 次");
  assert.equal(transport.requests.length, 6);
  assert.equal(pageCount("/img/real.png"), 1);
  assert.equal(transport.requests.some(options => options.path === "/img/logo.png"), false, "书签不得请求配图");
  const mismatchActivity = await activity(env, mismatchId);
  assert.equal(mismatchActivity.body.links[0].status, "uncertain");
  assert.equal(mismatchActivity.body.links[0].errorCode, "not_classified");
  assert.equal(mismatchActivity.body.links[0].canArchive, true);
  assert.equal(mismatchActivity.body.links[0].canRejudge, true);
  assert.equal((await activity(env, missingId)).status, 404);
  const remaining = await readdir(outboxDir);
  assert.equal(remaining.some(name => name === annotId + ".json"), false, "已处理标记应清理");
  assert.equal(remaining.some(name => name === ambiguousId + ".json"), false);
  assert.equal(remaining.some(name => name === plainId + ".json"), false);
  assert.equal(remaining.some(name => name === mismatchId + ".json"), false, "不匹配标记应清理且不抓取");
  assert.equal(remaining.some(name => name === missingId + ".json"), false, "无记录标记应清理且不抓取");
  assert.ok(remaining.includes("not-a-message.json"), "非法文件名标记保留但不处理");
  assert.ok(remaining.includes(brokenId + ".json"), "损坏内容标记保留并跳过");
  await archive.close();

  // 提交标记不可写时仍可记事并由正常归档确认处理，不破坏原流程。
  const blockDir = await tempDir(t, "shiji-qa-outbox-blocked-");
  const blockVault = await openVault(blockDir);
  await writeFile(path.join(blockDir, "archive-outbox"), "blocked");
  let blockCalls = 0;
  const blockArchive = await openTracked(t, {
    vault: blockVault, vaultRoot: blockVault.rootPath(),
    fetchArticle: async () => { blockCalls++; return fakeArticle({ title: "标记不可写仍归档" }); }
  });
  const blockEnv = { JOURNAL: blockVault, ARCHIVE: blockArchive.capability };
  const blockId = crypto.randomUUID();
  const blockPosted = await sendMessage(blockEnv, { id: blockId, text: "仍要归档 https://blog.qatopic.dev/blocked-marker" });
  assert.equal(blockPosted.status, 201, JSON.stringify(blockPosted.body));
  assert.equal(blockPosted.body.archive.ok, true);
  assert.equal(blockPosted.body.archive.queued, 1);
  await waitFor(blockEnv, blockId, links => links[0].status === "saved");
  assert.equal(blockCalls, 1);
  await blockArchive.close();
});

test("R72/R75 归档恢复：无提交标记时 200 等权重试仍按页面分类补建任务，重复重试不重复抓取", async t => {
  const transport = fixtureRoutes();
  const dir = await tempDir(t, "shiji-qa-retry-200-");
  const vault = await openVault(dir);
  const id = crypto.randomUUID();
  const text = `别打开 https://site.qatopic.dev/ 只保存，不分析 https://tutorial.qatopic.dev/learn/guide?token=secret`;
  await vault.saveMessage({
    id, text, category: "随手聊", parentId: null, chapterId: null, attachments: [], images: []
  });
  // 模拟旧记录/标记已清理：启动时不依赖标记，只由 200 归档确认补建。
  await vault.consumeArchiveOutbox(id);
  const unknownId = crypto.randomUUID();
  const unknownText = "只留网址 https://note.qatopic.dev/unknown";
  await vault.saveMessage({
    id: unknownId, text: unknownText, category: "随手聊",
    parentId: null, chapterId: null, attachments: [], images: []
  });
  await vault.consumeArchiveOutbox(unknownId);
  const archive = await openTracked(t, {
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: async (url, options) => await fetchArticlePage(url, {
      ...options, lookup: transport.lookup, request: transport.request
    }),
    fetchImage: async (url, options) => await fetchImageResource(url, {
      ...options, lookup: transport.lookup, request: transport.request
    })
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  await sleep(80);
  assert.equal(transport.requests.length, 0, "无标记记录启动时不得自动抓取");

  const replay = await sendMessage(env, { id, text });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.archive?.ok, true, JSON.stringify(replay.body));
  assert.equal(replay.body.archive.queued, 2);
  assert.equal("intent" in replay.body.archive, false);
  const settled = await waitFor(env, id, links =>
    links[0].status === "bookmark" && links[1].status === "saved");
  const savedSnapshotId = settled.links[1].snapshotId;
  assert.equal(settled.links[1].title, "合成教程：从零开始");
  // 双队列语义：两条链接中 1 条空闲复用响应（1 次请求），另 1 条有限识别后正式取回（2 次请求）；合计 3 次页面请求，不把识别算作重复下载。
  const homeRequestsAfterReplay = transport.requests.filter(options => options.path === "/").length;
  const guideRequestsAfterReplay = transport.requests.filter(options => options.path.startsWith("/learn/guide")).length;
  assert.ok(homeRequestsAfterReplay >= 1 && homeRequestsAfterReplay <= 2, "首页请求应至多识别+取回各一次: " + homeRequestsAfterReplay);
  assert.ok(guideRequestsAfterReplay >= 1 && guideRequestsAfterReplay <= 2, "文章请求应至多识别+取回各一次: " + guideRequestsAfterReplay);
  assert.equal(homeRequestsAfterReplay + guideRequestsAfterReplay, 3, "两条链接合计 3 次（空闲复用 1 + 有限识别/正式取回 2）");
  assert.equal(transport.requests.filter(options => options.path === "/img/real.png").length, 1, "配图只完整取回一次");
  assert.equal(transport.requests.some(options => options.path === "/img/logo.png"), false);
  // 再次等权重试不重复建任务或抓取，快照不变；冲突正文 409 不改变任务。
  const replayAgain = await sendMessage(env, { id, text });
  assert.equal(replayAgain.status, 200);
  assert.equal(replayAgain.body.archive?.queued, 0);
  await sleep(80);
  assert.equal(transport.requests.filter(options => options.path === "/").length, homeRequestsAfterReplay);
  assert.equal(transport.requests.filter(options => options.path.startsWith("/learn/guide")).length, guideRequestsAfterReplay);
  assert.equal(transport.requests.filter(options => options.path === "/img/real.png").length, 1);
  const conflict = await sendMessage(env, { id, text: text + "改写" });
  assert.equal(conflict.status, 409);
  await sleep(50);
  const still = await activity(env, id);
  assert.equal(still.body.links[1].snapshotId, savedSnapshotId);
  // 无标记的暂不确定页面经 200 重试补建后按页面分类为 uncertain，重复 200 仍不重复抓取。
  const unknownReplay = await sendMessage(env, { id: unknownId, text: unknownText });
  assert.equal(unknownReplay.status, 200, JSON.stringify(unknownReplay.body));
  assert.equal(unknownReplay.body.archive.ok, true);
  assert.equal(unknownReplay.body.archive.queued, 1);
  const unknownSettled = await waitFor(env, unknownId, links => links[0].status === "uncertain");
  assert.equal(unknownSettled.links[0].errorCode, "classification_insufficient");
  assert.equal(transport.requests.filter(options => options.path === "/unknown").length, 1);
  const unknownAgain = await sendMessage(env, { id: unknownId, text: unknownText });
  assert.equal(unknownAgain.status, 200);
  assert.equal(unknownAgain.body.archive?.queued, 0);
  await sleep(50);
  assert.equal(transport.requests.filter(options => options.path === "/unknown").length, 1);
  const db = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
  const jobCounts = db.prepare("SELECT COUNT(*) AS count FROM archive_jobs WHERE message_id=?").get(id).count;
  const unknownJobs = db.prepare("SELECT COUNT(*) AS count FROM archive_jobs WHERE message_id=?").get(unknownId).count;
  db.close();
  assert.equal(jobCounts, 2, "重复 200 重试不得重复建任务");
  assert.equal(unknownJobs, 1);
  await archive.close();
});

test("R72/R75 归档恢复：Vault 保存后响应丢失，客户端等权重试（200）应补建归档任务", async t => {
  const dir = await tempDir(t, "shiji-qa-save-retry-");
  const vault = await openVault(dir);
  const id = crypto.randomUUID();
  const text = "响应丢失重试 https://blog.qatopic.dev/retry-crash?token=secret";
  // 首次提交只完成了 Vault 写入，响应丢失且归档意图未持久化。
  const first = await sendMessage({ JOURNAL: vault }, { id, text });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal("archive" in first.body, false);
  let calls = 0;
  const archive = await openTracked(t, {
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: async () => {
      calls++;
      return fakeArticle({ title: "重试恢复文章", sourceUrl: "https://blog.qatopic.dev/retry-crash" });
    }
  });
  t.after(() => archive.close());
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  // 客户端未收到响应，用同一草稿 ID 与内容重试。
  const retry = await sendMessage(env, { id, text });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  await sleep(250);
  const state = await activity(env, id);
  assert.equal(calls, 1,
    "等权重试应补建归档任务；实际抓取次数=" + calls + "，activity=" + JSON.stringify(state.body));
  const settled = await waitFor(env, id, links => links[0].status === "saved");
  assert.match(settled.links[0].snapshotId, /^[0-9a-f-]{36}$/u);
});

test("R72/R75/R79 未存全可重试：新尝试生成新不可变副本并保留旧副本，重试失败保留上次副本，单图超时保留部分正文", async t => {
  let partialCalls = 0;
  let partialFailCalls = 0;
  const transport = fixtureRoutes({
    "/partial": () => {
      partialCalls++;
      return htmlPage(partialCalls === 1 ? PARTIAL_HTML : GOOD_ONLY_HTML);
    },
    "/partial-fail": () => {
      partialFailCalls++;
      if (partialFailCalls === 1) return htmlPage(PARTIAL_HTML);
      if (partialFailCalls === 2) {
        return { status: 503, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("<html><body>unavailable</body></html>") };
      }
      return htmlPage(GOOD_ONLY_HTML);
    }
  });
  const vaultDir = await tempDir(t, "shiji-qa-history-");
  const vault = await openVault(vaultDir);
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };

  // 无查询参数的未存全副本：重试成功生成新 attempt 与新快照，旧快照继续可按原 id 读取。
  const firstId = crypto.randomUUID();
  await sendMessage(env, { id: firstId, text: "缺图重试 https://blog.qatopic.dev/partial" });
  let firstActivity = await waitFor(env, firstId, links => links[0].status === "partial");
  assert.equal(firstActivity.links[0].canRetry, true);
  assert.equal(firstActivity.links[0].imageCount, 1);
  assert.equal(firstActivity.links[0].missingImages, 2);
  const oldSnapshotId = firstActivity.links[0].snapshotId;
  const oldSnapshot = await api(env, "/api/archives/" + oldSnapshotId);
  assert.equal(oldSnapshot.status, 200);
  assert.equal(oldSnapshot.body.partial, true);
  assert.equal(oldSnapshot.body.title, "未存全的配图文章");
  assert.equal(oldSnapshot.body.images[0].status, "saved");
  assert.equal(oldSnapshot.body.images[0].caption, "正常图注");
  assert.equal(oldSnapshot.body.images[1].status, "missing");
  assert.equal(oldSnapshot.body.images[1].caption, "缺失图注");
  assert.equal(oldSnapshot.body.images[1].reason, "http_404");
  const retried = await api(env, `/api/messages/${firstId}/archive/retry`, {
    method: "POST", json: { revision: firstActivity.revision }
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.links[0].status, "pending");
  firstActivity = await waitFor(env, firstId, links => links[0].status === "saved");
  const newSnapshotId = firstActivity.links[0].snapshotId;
  assert.notEqual(newSnapshotId, oldSnapshotId);
  assert.equal(firstActivity.links[0].missingImages, 0);
  assert.equal(firstActivity.links[0].imageCount, 1);
  const newSnapshot = await api(env, "/api/archives/" + newSnapshotId);
  assert.equal(newSnapshot.status, 200);
  assert.equal(newSnapshot.body.title, "配图补全后的文章");
  assert.equal(newSnapshot.body.partial, false);
  const oldStill = await api(env, "/api/archives/" + oldSnapshotId);
  assert.equal(oldStill.status, 200, "重试后旧副本仍可按原 id 读取");
  assert.equal(oldStill.body.title, "未存全的配图文章");
  assert.equal(oldStill.body.partial, true);
  const oldImage = await api(env, oldSnapshot.body.images[0].url);
  assert.equal(oldImage.status, 200);
  assert.deepEqual(oldImage.body, PNG);
  assert.equal(partialCalls, 2);
  // 再次重试已完整副本不重新抓取。
  await api(env, `/api/messages/${firstId}/archive/retry`, {
    method: "POST", json: { revision: firstActivity.revision }
  });
  await sleep(50);
  assert.equal(partialCalls, 2);

  // 重试失败保留上一次副本 id 与旧副本；再次重试恢复后发布新版本。
  const secondId = crypto.randomUUID();
  await sendMessage(env, { id: secondId, text: "重试失败也保留 https://blog.qatopic.dev/partial-fail" });
  let secondActivity = await waitFor(env, secondId, links => links[0].status === "partial");
  const previousSnapshotId = secondActivity.links[0].snapshotId;
  await api(env, `/api/messages/${secondId}/archive/retry`, {
    method: "POST", json: { revision: secondActivity.revision }
  });
  secondActivity = await waitFor(env, secondId, links => links[0].status === "failed");
  assert.equal(secondActivity.links[0].errorCode, "http_503");
  assert.equal(secondActivity.links[0].previousSnapshotId, previousSnapshotId);
  assert.equal(secondActivity.links[0].canRetry, true);
  const previous = await api(env, "/api/archives/" + previousSnapshotId);
  assert.equal(previous.status, 200);
  assert.equal(previous.body.title, "未存全的配图文章");
  await api(env, `/api/messages/${secondId}/archive/retry`, {
    method: "POST", json: { revision: secondActivity.revision }
  });
  secondActivity = await waitFor(env, secondId, links => links[0].status === "saved");
  assert.notEqual(secondActivity.links[0].snapshotId, previousSnapshotId);
  assert.equal(partialFailCalls, 3);
  assert.equal((await api(env, "/api/archives/" + previousSnapshotId)).status, 200);

  // 重启后历史快照与当前快照都保留，启动清理不删除历史快照。
  await archive.close();
  const snapshotDirsBefore = await readdir(path.join(vaultDir, "archives", "snapshots"));
  assert.ok(snapshotDirsBefore.includes(oldSnapshotId));
  assert.ok(snapshotDirsBefore.includes(newSnapshotId));
  assert.ok(snapshotDirsBefore.includes(previousSnapshotId));
  const restarted = await openTracked(t, {
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: async () => { throw new Error("restart must not fetch"); }
  });
  const restartedEnv = { JOURNAL: vault, ARCHIVE: restarted.capability };
  assert.equal((await api(restartedEnv, "/api/archives/" + oldSnapshotId)).status, 200);
  assert.equal((await api(restartedEnv, "/api/archives/" + newSnapshotId)).status, 200);
  assert.equal((await api(restartedEnv, "/api/archives/" + previousSnapshotId)).status, 200);
  const afterRestart = await activity(restartedEnv, firstId);
  assert.equal(afterRestart.body.links[0].status, "saved");
  assert.equal(afterRestart.body.links[0].snapshotId, newSnapshotId);
  const snapshotDirsAfter = await readdir(path.join(vaultDir, "archives", "snapshots"));
  for (const id of [oldSnapshotId, newSnapshotId, previousSnapshotId]) assert.ok(snapshotDirsAfter.includes(id));
  const db = new DatabaseSync(path.join(vaultDir, "archives", "state.sqlite"));
  const historyRows = db.prepare("SELECT snapshot_id FROM archive_publication_history WHERE message_id=?").all(firstId);
  db.close();
  assert.deepEqual(historyRows.map(row => row.snapshot_id).sort(), [oldSnapshotId, newSnapshotId].sort());
  await restarted.close();

  // 单张配图超时记为缺失并保留部分正文，不使整个任务失败。
  const timeoutTransport = routesHandler({
    "/timeout-article": htmlPage(htmlArticle({
      title: "单图超时文章",
      head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-05-04T08:00:00Z\">",
      paragraphs: [
        "单图超时的第一段正文，用于验证某一张配图超时只标记缺失并保留其余正文与正常配图，不使任务失败。",
        "单图超时的第二段正文，继续补充足够文字以通过正文抽取阈值检查并可以独立阅读。"
      ],
      body: "<figure><img data-src=\"/img/real.png\" alt=\"正常配图\"><figcaption>正常图注</figcaption></figure>" +
        "<figure><img data-src=\"/img/timeout.png\" alt=\"超时配图\"><figcaption>超时图注</figcaption></figure>"
    })),
    "/img/real.png": { status: 200, headers: { "content-type": "image/png" }, body: PNG },
    "/img/timeout.png": async () => {
      await sleep(350);
      return { status: 200, headers: { "content-type": "image/png" }, body: PNG };
    }
  });
  const timeoutDir = await tempDir(t, "shiji-qa-image-timeout-");
  const timeoutVault = await openVault(timeoutDir);
  const timeoutArchive = await archiveWithTransport(t, timeoutTransport, {
    vault: timeoutVault,
    limits: { ...ARCHIVE_LIMITS, requestTimeoutMs: 120, jobTimeoutMs: 5000 }
  });
  const timeoutEnv = { JOURNAL: timeoutVault, ARCHIVE: timeoutArchive.capability };
  const timeoutId = crypto.randomUUID();
  await sendMessage(timeoutEnv, { id: timeoutId, text: "单图超时 https://blog.qatopic.dev/timeout-article" });
  const timeoutActivity = await waitFor(timeoutEnv, timeoutId, links => links[0].status === "partial" || links[0].status === "failed");
  assert.equal(timeoutActivity.links[0].status, "partial");
  assert.equal(timeoutActivity.links[0].imageCount, 1);
  assert.equal(timeoutActivity.links[0].missingImages, 1);
  const timeoutSnapshot = await api(timeoutEnv, "/api/archives/" + timeoutActivity.links[0].snapshotId);
  assert.equal(timeoutSnapshot.status, 200);
  assert.equal(timeoutSnapshot.body.partial, true);
  assert.ok(timeoutSnapshot.body.blocks.some(block => block.type === "paragraph" && block.text.includes("单图超时")));
  assert.equal(timeoutSnapshot.body.images[0].status, "saved");
  assert.equal(timeoutSnapshot.body.images[1].status, "missing");
  assert.equal(timeoutSnapshot.body.images[1].reason, "timeout");
  assert.equal(timeoutSnapshot.body.images[1].caption, "超时图注");
  const timeoutDb = new DatabaseSync(path.join(timeoutDir, "archives", "state.sqlite"));
  const timeoutJob = timeoutDb.prepare("SELECT state, error_code FROM archive_jobs WHERE message_id=?").get(timeoutId);
  timeoutDb.close();
  assert.equal(timeoutJob.state, "done");
  assert.equal(timeoutJob.error_code, null);
  await timeoutArchive.close();
});

test("R79 未存全链接带查询或片段时重试应生效并生成新不可变快照", async t => {
  let calls = 0;
  const transport = fixtureRoutes({
    "/partial-query": () => {
      calls++;
      return htmlPage(calls === 1 ? PARTIAL_HTML : GOOD_ONLY_HTML);
    }
  });
  const dir = await tempDir(t, "shiji-qa-partial-query-");
  const vault = await openVault(dir);
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const id = crypto.randomUUID();
  const rawText = "缺图 https://blog.qatopic.dev/partial-query?from=feed#frag";
  await sendMessage(env, { id, text: rawText });
  let state = await waitFor(env, id, links => links[0].status === "partial");
  const oldSnapshotId = state.links[0].snapshotId;
  assert.equal(state.links[0].canRetry, true);
  const retried = await api(env, `/api/messages/${id}/archive/retry`, {
    method: "POST", json: { revision: state.revision }
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.links[0].status, "pending",
    "带查询/片段的未存全副本重试应重新排队；实际=" + JSON.stringify(retried.body.links[0]));
  assert.equal(calls, 1);
  state = await waitFor(env, id, links => links[0].status === "saved", { timeout: 3000 });
  assert.equal(calls, 2, "重试应重新抓取页面并生成新快照");
  assert.notEqual(state.links[0].snapshotId, oldSnapshotId);
  assert.equal(state.links[0].title, "配图补全后的文章");
  assert.equal((await api(env, "/api/archives/" + oldSnapshotId)).status, 200, "旧未存全快照仍可按原 id 读取");
  assert.equal((await api(env, "/api/archives/" + state.links[0].snapshotId)).status, 200);
  await archive.close();
});

test("R76/R80 旧版归档数据迁移：旧 state.sqlite 无新列/新表时旧副本仍可读且启动不自动回扫", async t => {
  const dir = await tempDir(t, "shiji-qa-old-store-");
  const vault = await openVault(dir);
  const messageId = crypto.randomUUID();
  const rawText = "旧版记录 https://blog.qatopic.dev/old?token=secret#frag";
  await vault.saveMessage({
    id: messageId, text: rawText, category: "随手聊", parentId: null, chapterId: null, attachments: [], images: []
  });
  await vault.consumeArchiveOutbox(messageId);
  const record = await vault.readRecord(messageId);
  const snapshotId = crypto.randomUUID();
  const archivedAt = "2025-01-02T03:04:05.000Z";
  const snapshotDir = path.join(dir, "archives", "snapshots", snapshotId);
  await mkdir(snapshotDir, { recursive: true });
  await mkdir(path.join(dir, "archives", "staging"), { recursive: true });
  const manifest = {
    version: 1, id: snapshotId, savedAt: archivedAt, title: "旧版保存副本", siteName: "合成站",
    sourceUrl: "https://blog.qatopic.dev/old",
    source: {
      scope: "local-owner", messageId, revision: record.revision,
      linkIndex: 0, jobKind: "article", urlHash: sha256Hex(rawText.slice(rawText.indexOf("https://")))
    },
    blocks: [
      { type: "heading", level: 2, text: "旧版保存副本" },
      { type: "paragraph", text: "旧版保存的正文副本内容足够长，用于验证升级迁移后仍可独立阅读。" }
    ],
    images: [], omittedImages: 0, partial: false
  };
  await writeFile(path.join(snapshotDir, "manifest.json"), JSON.stringify(manifest));
  const db = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
  db.exec(`
    CREATE TABLE archive_messages (message_id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE archive_jobs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, message_id TEXT NOT NULL, revision TEXT NOT NULL, link_index INTEGER NOT NULL, job_kind TEXT NOT NULL, url TEXT NOT NULL, display_url TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL, error_code TEXT, error_detail TEXT, snapshot_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, UNIQUE (scope, message_id, revision, link_index, job_kind));
    CREATE TABLE archive_publications (scope TEXT NOT NULL, message_id TEXT NOT NULL, revision TEXT NOT NULL, link_index INTEGER NOT NULL, job_kind TEXT NOT NULL, attempt INTEGER NOT NULL, snapshot_id TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL, missing_images INTEGER NOT NULL, image_count INTEGER NOT NULL, published_at TEXT NOT NULL, PRIMARY KEY (scope, message_id, revision, link_index, job_kind));
  `);
  db.prepare("INSERT INTO archive_messages (message_id, scope, revision, created_at) VALUES (?,?,?,?)")
    .run(messageId, "local-owner", record.revision, record.row.created_at);
  const jobId = crypto.randomUUID();
  db.prepare("INSERT INTO archive_jobs (id, scope, message_id, revision, link_index, job_kind, url, display_url, state, attempt, snapshot_id, created_at, updated_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(jobId, "local-owner", messageId, record.revision, 0, "article",
      "https://blog.qatopic.dev/old", "https://blog.qatopic.dev/old", "done", 1, snapshotId,
      archivedAt, archivedAt, archivedAt);
  db.prepare("INSERT INTO archive_publications (scope, message_id, revision, link_index, job_kind, attempt, snapshot_id, state, title, missing_images, image_count, published_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("local-owner", messageId, record.revision, 0, "article", 1, snapshotId, "saved", "旧版保存副本", 0, 0, archivedAt);
  db.close();

  let calls = 0;
  const archive = await openTracked(t, {
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: async () => { calls++; return fakeArticle({ title: "不应回扫" }); }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  await sleep(80);
  assert.equal(calls, 0, "旧版已发布记录不得因规则变化自动回扫");
  const act = await waitFor(env, messageId, links => links[0].status === "saved", { timeout: 1000 });
  assert.equal(act.links[0].snapshotId, snapshotId);
  assert.equal(act.links[0].title, "旧版保存副本");
  const snapshot = await api(env, "/api/archives/" + snapshotId);
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  assert.equal(snapshot.body.title, "旧版保存副本");
  assert.equal(snapshot.body.sourceUrl, "https://blog.qatopic.dev/old");
  assert.ok(snapshot.body.blocks.some(block => block.type === "paragraph" && block.text.includes("升级迁移")));
  const migratedDb = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
  const columns = migratedDb.prepare("PRAGMA table_info(archive_jobs)").all().map(row => row.name);
  const history = migratedDb.prepare("SELECT snapshot_id, state FROM archive_publication_history WHERE message_id=?").all(messageId);
  const bookmarkTable = migratedDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='archive_bookmarks'").get();
  migratedDb.close();
  assert.ok(columns.includes("manual_article"));
  assert.deepEqual(history.map(row => ({ snapshot_id: row.snapshot_id, state: row.state })),
    [{ snapshot_id: snapshotId, state: "saved" }]);
  assert.equal(bookmarkTable?.name, "archive_bookmarks");
  const dirs = await readdir(path.join(dir, "archives", "snapshots"));
  assert.ok(dirs.includes(snapshotId));
  await archive.close();
});

test("R79 结构分类反例：非固定目录路径的重复标题-摘要对判为书签，不抽取正文不请求配图，含代码块文章仍为文章", async t => {
  const withCode = ARTICLE_RELATED_D6_HTML.replace(
    "<section class=\"related\">",
    "<pre><code>const example = 1;</code></pre><section class=\"related\">"
  );
  const transport = fixtureRoutes({
    "/updates/": htmlPage(UPDATES_DIRECTORY_HTML),
    "/posts/essay-code": htmlPage(withCode)
  });
  const pageOpts = { lookup: transport.lookup, request: transport.request };
  const directory = await fetchArticlePage("https://site.qatopic.dev/updates/", pageOpts);
  assert.equal(directory.kind, "bookmark", "重复标题-摘要对目录应识别为书签，不依赖 URL 路径");
  assert.equal(directory.title, "更新记录 - 合成站");
  assert.match(directory.description, /全部更新记录/);
  assert.equal(directory.blocks, undefined);
  assert.equal(directory.images, undefined);
  const articleWithCode = await fetchArticlePage("https://site.qatopic.dev/posts/essay-code", pageOpts);
  assert.equal(articleWithCode.kind, "article", "含代码块的文章不应被重复配对规则判为书签");
  assert.ok(articleWithCode.blocks.some(block => block.type === "code" && block.text === "const example = 1;"));

  const dir = await tempDir(t, "shiji-qa-pairs-");
  const vault = await openVault(dir);
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const id = crypto.randomUUID();
  const raw = "https://site.qatopic.dev/updates/";
  await sendMessage(env, { id, text: `只留网址 ${raw}` });
  const activityBody = await waitFor(env, id, links => links[0].status === "bookmark");
  assert.equal(activityBody.links[0].status, "bookmark");
  assert.equal(activityBody.links[0].title, "更新记录 - 合成站");
  assert.match(activityBody.links[0].bookmarkId, /^[0-9a-f-]{36}$/u);
  assert.equal(transport.requests.filter(options => options.path === "/updates/").length, 2);
  assert.equal(transport.requests.filter(options => options.path === "/img/logo.png").length, 0, "目录书签不得请求配图");
  assert.deepEqual(await readdir(path.join(dir, "archives", "snapshots")).catch(() => []), [], "书签不得创建快照目录");
  const db = new DatabaseSync(path.join(dir, "archives", "state.sqlite"));
  const row = db.prepare("SELECT title, description, source_url, url_hash FROM archive_bookmarks WHERE message_id=?").get(id);
  db.close();
  assert.equal(row.title, "更新记录 - 合成站");
  assert.match(row.description, /全部更新记录/);
  assert.equal(row.source_url, raw);
  assert.equal(row.url_hash, sha256Hex(raw));
  assert.equal((await api(env, "/api/archives/" + activityBody.links[0].bookmarkId)).status, 404);
  await archive.close();
});

test("R79 结构分类反例：带作者日期与连续正文、仅文末有相关阅读标题摘要对的单篇文章应仍为文章", async () => {
  const transport = fixtureRoutes({ "/posts/essay": htmlPage(ARTICLE_RELATED_D6_HTML) });
  const result = await fetchArticlePage("https://site.qatopic.dev/posts/essay", {
    lookup: transport.lookup, request: transport.request
  });
  assert.equal(result.kind, "article",
    "单篇文章（作者/日期/4 段连续正文/唯一 article，无代码块）仅因文末 4 条相关阅读标题+摘要被误判为 " +
    result.kind + "，应为 article 并保留正文，不应作为 bookmark 丢弃正文");
  assert.ok(result.blocks?.some(block => block.type === "paragraph" && block.text.includes("第一段正文")));
  assert.equal(result.blocks.some(block => block.type === "heading" && block.text === "相关文章 0"), false, "相关阅读标题不应混入文章正文块");
});

test("R79 CodeMirror 块行代码保真：前导空格/制表/空行/行内 token、重复块、普通 pre 与安全文本", async t => {
  const extracted = extractArticle(CODEMIRROR_HTML, {
    url: "https://tutorial.qatopic.dev/learn/codemirror", limits: ARCHIVE_LIMITS
  });
  const codes = extracted.blocks.filter(block => block.type === "code").map(block => block.text);
  assert.deepEqual(codes, [
    CODEMIRROR_CODE,
    CODEMIRROR_CODE,
    "    plain first\n\tplain second\n",
    CODEMIRROR_SAFE_CODE
  ]);
  assert.equal(codes[0].includes("\treturn <input"), true);
  assert.equal(codes[0].includes("SearchBarfilterText"), false);
  assert.equal(codes[1], codes[0], "重复代码块应各自独立且完全一致");
  assert.equal(codes.join("\n").includes("window.__cmBad"), false, "pre 中脚本不得进入安全文本");
  assert.equal(codes[3].includes("<img src=x onerror=alert(1)>"), true, "HTML 实体应解码为纯文本");

  const dir = await tempDir(t, "shiji-qa-codemirror-");
  const vault = await openVault(dir);
  const transport = fixtureRoutes({ "/learn/codemirror": htmlPage(CODEMIRROR_HTML) });
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const id = crypto.randomUUID();
  await sendMessage(env, { id, text: "代码保真 https://tutorial.qatopic.dev/learn/codemirror" });
  const activityBody = await waitFor(env, id, links => links[0].status === "saved");
  const snapshot = await api(env, "/api/archives/" + activityBody.links[0].snapshotId);
  assert.equal(snapshot.status, 200);
  const snapshotCodes = snapshot.body.blocks.filter(block => block.type === "code").map(block => block.text);
  assert.deepEqual(snapshotCodes, codes);
  assert.deepEqual(snapshotCodes, [
    CODEMIRROR_CODE, CODEMIRROR_CODE, "    plain first\n\tplain second\n", CODEMIRROR_SAFE_CODE
  ]);
  await archive.close();
});

test("R72/R75/R79 逐条重试：指定 linkIndex 仅重试目标，非法/越界 400 不退化为全部，缺省兼容全部，其他链接不重抓", async t => {
  const counts = new Map();
  const bump = key => {
    const value = (counts.get(key) || 0) + 1;
    counts.set(key, value);
    return value;
  };
  const retryArticle = title => htmlArticle({
    title,
    head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-08-01T08:00:00Z\">",
    paragraphs: [
      `${title}的第一段正文，用于验证逐条重试只重新抓取指定链接，内容足够长用于通过正文抽取阈值检查。`,
      `${title}的第二段正文，继续补充内容以确保正文抽取检查通过并可以独立阅读。`
    ]
  });
  // 双队列下识别与正式取回可能各发一次请求；由测试在重试前显式切换响应，避免按请求次数误把识别当正式次数。
  let aGood = false;
  let bGood = false;
  let legacyGood = false;
  const transport = fixtureRoutes({
    "/mix-a": () => { bump("/mix-a"); return htmlPage(aGood ? GOOD_ONLY_HTML : PARTIAL_HTML); },
    "/mix-b": () => {
      bump("/mix-b");
      return bGood
        ? htmlPage(retryArticle("B 重试成功文章"))
        : { status: 503, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("unavailable") };
    },
    "/mix-c": () => { bump("/mix-c"); return htmlPage(SAVED_HTML); },
    "/mix-d": () => { bump("/mix-d"); return htmlPage(UPDATES_DIRECTORY_HTML); },
    "/legacy-a": () => { bump("/legacy-a"); return htmlPage(legacyGood ? GOOD_ONLY_HTML : PARTIAL_HTML); },
    "/legacy-b": () => {
      bump("/legacy-b");
      return legacyGood
        ? htmlPage(retryArticle("旧重试 B 成功"))
        : { status: 503, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("unavailable") };
    }
  });
  const dir = await tempDir(t, "shiji-qa-per-link-");
  const vault = await openVault(dir);
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const text = "逐条 https://mix.qatopic.dev/mix-a https://mix.qatopic.dev/mix-b https://mix.qatopic.dev/mix-c https://mix.qatopic.dev/mix-d";
  const id = crypto.randomUUID();
  await sendMessage(env, { id, text });
  let activityBody = await waitFor(env, id, links =>
    links[0].status === "partial" && links[1].status === "failed" &&
    links[2].status === "saved" && links[3].status === "bookmark");
  const [aOld, , cOld, dOld] = activityBody.links;
  assert.equal(activityBody.links[2].snapshotId, cOld.snapshotId);
  assert.equal("previousSnapshotId" in activityBody.links[2], false);
  assert.equal("previousSnapshotId" in activityBody.links[3], false);
  // 双队列语义：每个链接至多有限识别 1 次 + 正式取回 1 次（HTTP 1~2 次）；/mix-b 识别即 503 失败为 1 次，不算重复下载。
  const initialCounts = Object.fromEntries(counts);
  assert.equal(initialCounts["/mix-b"], 1, "B 识别即 503 失败只请求 1 次");
  for (const pathname of ["/mix-a", "/mix-c", "/mix-d"]) {
    assert.ok(initialCounts[pathname] >= 1 && initialCounts[pathname] <= 2,
      `${pathname} 应至多一次识别+一次正式取回，实际 ${initialCounts[pathname]}`);
  }

  // 只重试 B（linkIndex 1）：A/C/D 状态与快照不变、不重抓。
  bGood = true;
  const retryB = await api(env, `/api/messages/${id}/archive/retry`, {
    method: "POST", json: { revision: activityBody.revision, linkIndex: 1 }
  });
  assert.equal(retryB.status, 200, JSON.stringify(retryB.body));
  assert.deepEqual(retryB.body.links.map(link => link.status), ["partial", "pending", "saved", "bookmark"]);
  assert.equal(retryB.body.links[0].snapshotId, aOld.snapshotId);
  assert.equal(retryB.body.links[2].snapshotId, cOld.snapshotId);
  activityBody = await waitFor(env, id, links => links[1].status === "saved");
  const bRetrySnapshotId = activityBody.links[1].snapshotId;
  assert.match(bRetrySnapshotId, /^[0-9a-f-]{36}$/u);
  assert.equal(activityBody.links[0].status, "partial");
  assert.equal(activityBody.links[0].snapshotId, aOld.snapshotId);
  assert.equal(activityBody.links[2].snapshotId, cOld.snapshotId);
  assert.equal(activityBody.links[3].bookmarkId, dOld.bookmarkId);
  // B 重试时网页队列空闲，识别后复用同一响应完成（仅 B 新增 1 次 HTTP）；其他链接计数不变。
  const afterB = Object.fromEntries(counts);
  assert.equal(afterB["/mix-b"], initialCounts["/mix-b"] + 1);
  for (const pathname of ["/mix-a", "/mix-c", "/mix-d"]) {
    assert.equal(afterB[pathname], initialCounts[pathname], pathname + " 不应因重试 B 重抓");
  }

  // 非法/越界 linkIndex 一律 400，不重试任何链接。
  for (const bad of [-1, 1.5, "0", null, true, 99, 4]) {
    const result = await api(env, `/api/messages/${id}/archive/retry`, {
      method: "POST", json: { revision: activityBody.revision, linkIndex: bad }
    });
    assert.equal(result.status, 400, "bad linkIndex " + JSON.stringify(bad) + " => " + JSON.stringify(result.body));
    assert.match(result.body.error, /链接位置无效/u);
  }
  await sleep(50);
  assert.deepEqual(Object.fromEntries(counts), afterB);
  // 指定已保存/书签链接为空操作，不重抓其他 partial。
  for (const index of [2, 3]) {
    const noop = await api(env, `/api/messages/${id}/archive/retry`, {
      method: "POST", json: { revision: activityBody.revision, linkIndex: index }
    });
    assert.equal(noop.status, 200, JSON.stringify(noop.body));
    assert.equal(noop.body.links[0].status, "partial");
  }
  await sleep(50);
  assert.deepEqual(Object.fromEntries(counts), afterB);

  // 只重试 A（linkIndex 0）：生成新快照，旧快照仍按原 id 读取，B/C/D 不重抓。
  aGood = true;
  const retryA = await api(env, `/api/messages/${id}/archive/retry`, {
    method: "POST", json: { revision: activityBody.revision, linkIndex: 0 }
  });
  assert.equal(retryA.status, 200, JSON.stringify(retryA.body));
  assert.deepEqual(retryA.body.links.map(link => link.status), ["pending", "saved", "saved", "bookmark"]);
  activityBody = await waitFor(env, id, links => links[0].status === "saved");
  assert.notEqual(activityBody.links[0].snapshotId, aOld.snapshotId);
  assert.equal(activityBody.links[1].snapshotId, bRetrySnapshotId);
  assert.equal(activityBody.links[2].snapshotId, cOld.snapshotId);
  assert.equal(activityBody.links[3].bookmarkId, dOld.bookmarkId);
  // A 重试网页队列空闲，复用识别响应完成（仅 A 新增 1 次 HTTP）；B/C/D 不重抓。
  const afterA = Object.fromEntries(counts);
  assert.equal(afterA["/mix-a"], afterB["/mix-a"] + 1);
  for (const pathname of ["/mix-b", "/mix-c", "/mix-d"]) {
    assert.equal(afterA[pathname], afterB[pathname], pathname + " 不应因重试 A 重抓");
  }
  assert.equal((await api(env, "/api/archives/" + aOld.snapshotId)).status, 200, "旧未存全快照仍可按原 id 读取");

  // 缺省 linkIndex 保留旧语义：重试全部可重试链接。
  const legacyId = crypto.randomUUID();
  await sendMessage(env, { id: legacyId, text: "旧语义 https://mix.qatopic.dev/legacy-a https://mix.qatopic.dev/legacy-b" });
  let legacyActivity = await waitFor(env, legacyId, links =>
    links[0].status === "partial" && links[1].status === "failed");
  const legacyBeforeA = counts.get("/legacy-a") ?? 0;
  const legacyBeforeB = counts.get("/legacy-b") ?? 0;
  legacyGood = true;
  const legacyRetry = await api(env, `/api/messages/${legacyId}/archive/retry`, {
    method: "POST", json: { revision: legacyActivity.revision }
  });
  assert.equal(legacyRetry.status, 200, JSON.stringify(legacyRetry.body));
  assert.deepEqual(legacyRetry.body.links.map(link => link.status), ["pending", "pending"]);
  legacyActivity = await waitFor(env, legacyId, links => links.every(link => link.status === "saved"));
  // 缺省重试两条同时入队：一条空闲复用识别响应（新增 1 次 HTTP），另一条排队后为有限识别+正式取回（新增 2 次，不算重复下载）。
  const legacyDeltas = [
    counts.get("/legacy-a") - legacyBeforeA,
    counts.get("/legacy-b") - legacyBeforeB
  ].sort((left, right) => left - right);
  assert.deepEqual(legacyDeltas, [1, 2], "重试两条链接：一条空闲复用新增 1 次、一条排队识别+取回新增 2 次");
  await archive.close();
});

test("R72/R75/R79 旧快照入口：失败/书签/暂不确定携带 previousSnapshot* 与旧副本，重启/权限/来源编辑校验", async t => {
  const counts = { fail: 0, bookmark: 0, uncertain: 0 };
  const unavailable = { status: 503, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("unavailable") };
  const transport = fixtureRoutes({
    "/old-fail": () => ++counts.fail === 1 ? htmlPage(PARTIAL_HTML) : unavailable,
    "/old-bookmark": () => htmlPage(++counts.bookmark === 1 ? PARTIAL_HTML : UPDATES_DIRECTORY_HTML),
    "/old-uncertain": () => htmlPage(++counts.uncertain === 1 ? PARTIAL_HTML : AMBIGUOUS_HTML)
  });
  const dir = await tempDir(t, "shiji-qa-old-entry-");
  const vault = await openVault(dir);
  const archive = await archiveWithTransport(t, transport, { vault });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };

  // 失败：保留旧快照信息与旧快照本身。
  const failId = crypto.randomUUID();
  const failRaw = "https://old.qatopic.dev/old-fail";
  await sendMessage(env, { id: failId, text: "失败旧副本 " + failRaw });
  let failActivity = await waitFor(env, failId, links => links[0].status === "partial");
  const failOldId = failActivity.links[0].snapshotId;
  const failOldSnapshot = await api(env, "/api/archives/" + failOldId);
  const failSavedAt = failOldSnapshot.body.savedAt;
  await api(env, `/api/messages/${failId}/archive/retry`, {
    method: "POST", json: { revision: failActivity.revision, linkIndex: 0 }
  });
  failActivity = await waitFor(env, failId, links => links[0].status === "failed");
  let link = failActivity.links[0];
  assert.equal(link.status, "failed");
  assert.equal(link.errorCode, "http_503");
  assert.equal(link.previousSnapshotId, failOldId);
  assert.equal(link.previousSnapshotTitle, "未存全的配图文章");
  assert.equal(link.previousSnapshotState, "partial");
  assert.equal(link.previousSnapshotSavedAt, failSavedAt);
  assert.equal(link.previousMissingImages, 2);
  assert.equal(link.previousImageCount, 1);
  assert.equal("snapshotId" in link, false, "最新失败状态不得伪装为已保存正文");
  assert.equal((await api(env, "/api/archives/" + failOldId)).status, 200);

  // 书签：最新状态为 bookmark，但保留旧 partial 副本入口与字段。
  const bookmarkId = crypto.randomUUID();
  const bookmarkRaw = "https://old.qatopic.dev/old-bookmark";
  await sendMessage(env, { id: bookmarkId, text: "旧副本转书签 " + bookmarkRaw });
  let bookmarkActivity = await waitFor(env, bookmarkId, links => links[0].status === "partial");
  const bookmarkOldId = bookmarkActivity.links[0].snapshotId;
  const bookmarkOldSavedAt = (await api(env, "/api/archives/" + bookmarkOldId)).body.savedAt;
  await api(env, `/api/messages/${bookmarkId}/archive/retry`, {
    method: "POST", json: { revision: bookmarkActivity.revision, linkIndex: 0 }
  });
  bookmarkActivity = await waitFor(env, bookmarkId, links => links[0].status === "bookmark");
  link = bookmarkActivity.links[0];
  assert.equal(link.status, "bookmark");
  assert.equal(link.title, "更新记录 - 合成站");
  assert.match(link.bookmarkId, /^[0-9a-f-]{36}$/u);
  assert.equal(link.previousSnapshotId, bookmarkOldId);
  assert.equal(link.previousSnapshotTitle, "未存全的配图文章");
  assert.equal(link.previousSnapshotState, "partial");
  assert.equal(link.previousSnapshotSavedAt, bookmarkOldSavedAt);
  assert.equal(link.previousMissingImages, 2);
  assert.equal(link.previousImageCount, 1);
  assert.equal("snapshotId" in link, false);
  assert.equal((await api(env, "/api/archives/" + bookmarkOldId)).status, 200);
  assert.equal((await api(env, "/api/archives/" + bookmarkOldId + "/images/0")).status, 200);
  assert.equal((await api(env, "/api/archives/" + link.bookmarkId)).status, 404);

  // 暂不确定：最新状态 uncertain，仍保留旧副本字段与入口。
  const uncertainId = crypto.randomUUID();
  const uncertainRaw = "https://old.qatopic.dev/old-uncertain";
  await sendMessage(env, { id: uncertainId, text: "旧副本转不确定 " + uncertainRaw });
  let uncertainActivity = await waitFor(env, uncertainId, links => links[0].status === "partial");
  const uncertainOldId = uncertainActivity.links[0].snapshotId;
  await api(env, `/api/messages/${uncertainId}/archive/retry`, {
    method: "POST", json: { revision: uncertainActivity.revision, linkIndex: 0 }
  });
  uncertainActivity = await waitFor(env, uncertainId, links => links[0].status === "uncertain");
  link = uncertainActivity.links[0];
  assert.equal(link.errorCode, "classification_insufficient");
  assert.equal(link.previousSnapshotId, uncertainOldId);
  assert.equal(link.previousSnapshotState, "partial");
  assert.equal(link.previousSnapshotTitle, "未存全的配图文章");
  assert.equal(link.previousMissingImages, 2);
  assert.equal(link.previousImageCount, 1);
  assert.equal(link.canArchive, true);
  assert.equal(link.canRejudge, true);
  assert.equal("snapshotId" in link, false);
  assert.equal((await api(env, "/api/archives/" + uncertainOldId)).status, 200);

  // 跨账户：状态、旧快照、新书签、旧图片与重试均 404。
  for (const route of [
    `/api/archives/${bookmarkOldId}`,
    `/api/archives/${bookmarkOldId}/images/0`,
    `/api/archives/${bookmarkActivity.links[0].bookmarkId}`,
    `/api/messages/${bookmarkId}/activity`
  ]) {
    assert.equal((await api(env, route, { owner: "owner-b" })).status, 404, route);
  }
  assert.equal((await api(env, `/api/messages/${bookmarkId}/archive/retry`, {
    owner: "owner-b", method: "POST", json: { revision: bookmarkActivity.revision, linkIndex: 0 }
  })).status, 404);

  // 重启后旧入口与旧快照仍有效，不重新联网。
  await archive.close();
  const callsBeforeRestart = transport.requests.length;
  const restarted = await openTracked(t, {
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: async () => { throw new Error("restart must not fetch"); }
  });
  const env2 = { JOURNAL: vault, ARCHIVE: restarted.capability };
  await sleep(60);
  assert.equal(transport.requests.length, callsBeforeRestart);
  const failAfter = await activity(env2, failId);
  assert.equal(failAfter.body.links[0].status, "failed");
  assert.equal(failAfter.body.links[0].previousSnapshotId, failOldId);
  assert.equal(failAfter.body.links[0].previousSnapshotState, "partial");
  const bookmarkAfter = await activity(env2, bookmarkId);
  assert.equal(bookmarkAfter.body.links[0].status, "bookmark");
  assert.equal(bookmarkAfter.body.links[0].bookmarkId, bookmarkActivity.links[0].bookmarkId);
  assert.equal(bookmarkAfter.body.links[0].previousSnapshotId, bookmarkOldId);
  assert.equal(bookmarkAfter.body.links[0].previousSnapshotTitle, "未存全的配图文章");
  assert.equal(bookmarkAfter.body.links[0].previousMissingImages, 2);
  assert.equal((await api(env2, "/api/archives/" + failOldId)).status, 200);
  assert.equal((await api(env2, "/api/archives/" + bookmarkOldId)).status, 200);
  assert.equal((await api(env2, "/api/archives/" + uncertainOldId)).status, 200);
  assert.equal((await api(env2, "/api/archives/" + bookmarkOldId + "/images/0")).status, 200);

  // 外部编辑原记录：旧入口消失，旧快照与图片 404，不自动重抓。
  const bookmarkFile = path.join(dir, "records", bookmarkId + ".md");
  const originalMarkdown = await readFile(bookmarkFile, "utf8");
  await writeFile(bookmarkFile, originalMarkdown.replace(bookmarkRaw, bookmarkRaw + "\n外部编辑补充"), "utf8");
  const editedActivity = await activity(env2, bookmarkId);
  assert.equal(editedActivity.body.links[0].status, "uncertain");
  assert.equal(editedActivity.body.links[0].errorCode, "not_classified");
  assert.equal("previousSnapshotId" in editedActivity.body.links[0], false, "来源版本变化后旧入口应消失");
  assert.equal((await api(env2, "/api/archives/" + bookmarkOldId)).status, 404);
  assert.equal((await api(env2, "/api/archives/" + bookmarkOldId + "/images/0")).status, 404);
  assert.equal(counts.bookmark, 2, "外部编辑不得自动重抓");
  await restarted.close();
});

test("R79 D6 修复反例：相关阅读位于多种辅助容器或强文章身份下仍保留正文", async () => {
  const paragraphs = [
    "第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容。",
    "第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。",
    "第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。",
    "第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。"
  ];
  const pairs = Array.from({ length: 4 }, (_, index) =>
    `<h3><a href="/related/${index}">相关文章 ${index}</a></h3><p>这是第 ${index} 篇相关文章的摘要说明，介绍主题内容与阅读要点，长度足够。</p>`
  ).join("");
  const essay = (related, { author = true, bodyParagraphs = paragraphs } = {}) => {
    const head = author
      ? "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-07-01T08:00:00Z\">"
      : "";
    return `<!doctype html><html><head><title>关于写作的思考</title>${head}</head><body><main><article><h1>关于写作的思考</h1>${bodyParagraphs.map(text => `<p>${text}</p>`).join("")}${related}</article></main></body></html>`;
  };
  const routes = {
    "/posts/essay-aside": htmlPage(essay(`<aside><h2>相关阅读</h2>${pairs}</aside>`)),
    "/posts/essay-complementary": htmlPage(essay(`<div role="complementary"><h2>相关阅读</h2>${pairs}</div>`)),
    "/posts/essay-sidebar": htmlPage(essay(`<div class="sidebar"><h2>相关阅读</h2>${pairs}</div>`)),
    "/posts/essay-related-posts": htmlPage(essay(`<section class="related-posts"><h2>相关阅读</h2>${pairs}</section>`)),
    "/posts/essay-plain-no-author": htmlPage(essay(
      `<section class="related"><h2>相关阅读</h2>${pairs}</section>`,
      { author: false, bodyParagraphs: paragraphs.slice(0, 2) }
    ))
  };
  const transport = fixtureRoutes(routes);
  const options = { lookup: transport.lookup, request: transport.request };
  for (const pathname of Object.keys(routes)) {
    const result = await fetchArticlePage("https://site.qatopic.dev" + pathname, options);
    assert.equal(result.kind, "article", pathname + " 应为 article，实际 " + result.kind);
    assert.ok(result.blocks?.some(block => block.type === "paragraph" && block.text.includes("第一段正文")),
      pathname + " 应保留主文章正文");
    assert.equal(result.blocks.some(block => block.type === "heading" && block.text === "相关文章 0"), false,
      pathname + " 不应把相关阅读条目混入主文章正文");
  }
  const directoryTransport = fixtureRoutes({ "/updates/": htmlPage(UPDATES_DIRECTORY_HTML) });
  const directory = await fetchArticlePage("https://site.qatopic.dev/updates/", {
    lookup: directoryTransport.lookup, request: directoryTransport.request
  });
  assert.equal(directory.kind, "bookmark", "普通目录正例仍应判为 bookmark");
});

test("R79 D6 修复反例：推荐阅读容器 recommended-posts 中的文章应保留主文章正文而非只存推荐条目", async () => {
  const paragraphs = [
    "第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容。",
    "第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。",
    "第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。",
    "第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。"
  ];
  const pairs = Array.from({ length: 4 }, (_, index) =>
    `<h3><a href="/related/${index}">相关文章 ${index}</a></h3><p>这是第 ${index} 篇相关文章的摘要说明，介绍主题内容与阅读要点，长度足够。</p>`
  ).join("");
  const page = `<article><h1>关于写作的思考</h1>${paragraphs.map(text => `<p>${text}</p>`).join("")}<div class="recommended-posts"><h2>相关阅读</h2>${pairs}</div></article>`;
  const html = `<!doctype html><html><head><title>关于写作的思考</title><meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-01T08:00:00Z"></head><body><main>${page}</main></body></html>`;
  const transport = fixtureRoutes({ "/posts/essay-recommended": htmlPage(html) });
  const result = await fetchArticlePage("https://site.qatopic.dev/posts/essay-recommended", {
    lookup: transport.lookup, request: transport.request
  });
  assert.equal(result.kind, "article", "带 recommended-posts 推荐阅读容器的单篇文章应判为 article");
  assert.ok(result.blocks?.some(block => block.type === "paragraph" && block.text.includes("第一段正文")),
    "应保留主文章正文；实际块=" + JSON.stringify(result.blocks?.map(block => block.type + ":" + block.text.slice(0, 24))));
  assert.equal(result.blocks.some(block => block.type === "heading" && block.text === "相关文章 0"), false,
    "推荐阅读条目不应替代主文章成为正文");
});

test("R79 D6 修复反例：目录主列表使用 related 容器或带站点作者/卡片时间仍应判为书签", async () => {
  const pairs = Array.from({ length: 6 }, (_, index) =>
    `<h3><a href="/u/${index}">更新条目 ${index}</a></h3><p>这是第 ${index} 条更新的摘要说明，介绍本次发布的内容与改进细节，长度足够。</p>`
  ).join("");
  const relatedClassDirectory = `<!doctype html><html><head><title>相关阅读 - 合成站</title><meta name="description" content="相关文章目录"></head><body><main><h1>相关阅读</h1><section class="related">${pairs}</section></main></body></html>`;
  const authorTimeDirectory = `<!doctype html><html><head><title>更新记录 - 合成站</title><meta name="description" content="全部更新记录"><meta name="author" content="合成作者"></head><body><main><h1>全部更新</h1>${pairs.replace(/<p>/g, "<p><time datetime=\"2025-07-01\">2025-07-01</time> ")}</main></body></html>`;
  const transport = fixtureRoutes({
    "/updates-related": htmlPage(relatedClassDirectory),
    "/updates-author-time": htmlPage(authorTimeDirectory)
  });
  const options = { lookup: transport.lookup, request: transport.request };
  const relatedResult = await fetchArticlePage("https://site.qatopic.dev/updates-related", options);
  const authorResult = await fetchArticlePage("https://site.qatopic.dev/updates-author-time", options);
  const actual = { relatedContainer: relatedResult.kind, authorAndCardTime: authorResult.kind };
  assert.deepEqual(actual, { relatedContainer: "bookmark", authorAndCardTime: "bookmark" },
    "无文章正文、无文章型 JSON-LD/og:article、无代码块，同一主容器 6 组标题+摘要对的目录应判为 bookmark，不应按文章保存列表内容；实际 " + JSON.stringify(actual));
  for (const [name, result] of [["related", relatedResult], ["author-time", authorResult]]) {
    assert.equal(result.blocks, undefined, name + " 书签不应抽取正文块");
    assert.equal(result.images, undefined, name + " 书签不应保存配图");
  }
});

test("R79 D7 修复反例：布局包装类 content-sidebar 等不应被辅助区清理误删而丢失文章正文", async () => {
  const paragraphs = [
    "第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容。",
    "第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。",
    "第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。",
    "第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。"
  ];
  const head = "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-07-01T08:00:00Z\">";
  const wrappers = {
    contentSidebarWrap: "div class=\"content-sidebar-wrap\"",
    contentSidebar: "div class=\"content-sidebar\"",
    sidebarContent: "div class=\"sidebar-content\"",
    pageSidebarContent: "div class=\"page-sidebar-content\"",
    mainSidebar: "div class=\"main-sidebar\"",
    layoutSidebarControl: "div class=\"layout-sidebar\"",
    contentWithSidebarControl: "div class=\"content-with-sidebar\"",
    gridColsControl: "div class=\"grid-cols-sidebar-content\"",
    tailwindGridControl: "div class=\"lg:grid-cols-sidebar-content\""
  };
  const routes = {};
  for (const [name, wrapper] of Object.entries(wrappers)) {
    const tag = wrapper.split(" ")[0];
    routes["/posts/layout-" + name] = htmlPage(
      `<!doctype html><html><head><title>关于写作的思考</title>${head}</head><body><main><${wrapper}><article><h1>关于写作的思考</h1>${paragraphs.map(text => `<p>${text}</p>`).join("")}</article></${tag}></main></body></html>`
    );
  }
  const transport = fixtureRoutes(routes);
  const options = { lookup: transport.lookup, request: transport.request };
  const results = {};
  for (const name of Object.keys(wrappers)) {
    results[name] = await fetchArticlePage("https://site.qatopic.dev/posts/layout-" + name, options);
  }
  const actual = Object.fromEntries(Object.entries(results).map(([name, result]) =>
    [name, result.kind === "article" ? "article" : result.kind + ":" + (result.reasonCode || "")]));
  const expected = Object.fromEntries(Object.keys(wrappers).map(name => [name, "article"]));
  assert.deepEqual(actual, expected,
    "布局包装类（content-sidebar-wrap/content-sidebar/sidebar-content 等）不应被当作辅助区整块删除导致主文章正文消失；实际 " + JSON.stringify(actual));
  for (const [name, result] of Object.entries(results)) {
    assert.ok(result.blocks?.some(block => block.type === "paragraph" && block.text.includes("第一段正文")),
      name + " 应保留主文章正文");
    assert.equal(result.blocks.some(block => block.type === "heading" && block.text === "相关文章 0"), false,
      name + " 不应包含相关阅读条目");
  }
});

test("R79 D7 修复反例：带锚点链接小标题与正文段落的单篇文章不应被判为书签", async () => {
  const sections = Array.from({ length: 4 }, (_, index) =>
    `<h2><a href="#s${index + 1}">第 ${index + 1} 节 写作方法</a></h2><p>第 ${index + 1} 节正文内容，继续说明写作练习的方法与注意事项，内容足够长用于通过正文抽取长度检查并保持段落独立。</p>`
  ).join("");
  const head = "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-07-01T08:00:00Z\">";
  const page = ({ extraHead = "", extraBody = "" } = {}) =>
    `<!doctype html><html><head><title>写作方法</title>${extraHead}</head><body><main><article><h1>写作方法</h1>${sections}${extraBody}</article></main></body></html>`;
  const routes = {
    "/posts/sections-author": htmlPage(page({ extraHead: head })),
    "/posts/sections-plain": htmlPage(page()),
    "/posts/sections-og": htmlPage(page({ extraHead: head + "<meta property=\"og:type\" content=\"article\">" })),
    "/posts/sections-code": htmlPage(page({ extraHead: head, extraBody: "<pre><code>const x = 1;</code></pre>" }))
  };
  const transport = fixtureRoutes(routes);
  const options = { lookup: transport.lookup, request: transport.request };
  const results = {};
  for (const name of ["sections-author", "sections-plain", "sections-og", "sections-code"]) {
    results[name] = await fetchArticlePage("https://site.qatopic.dev/posts/" + name, options);
  }
  const actual = Object.fromEntries(Object.entries(results).map(([name, result]) => [name, result.kind]));
  assert.deepEqual(actual, {
    "sections-author": "article",
    "sections-plain": "article",
    "sections-og": "article",
    "sections-code": "article"
  }, "带锚点链接小标题+正文段落的单篇文章（含作者/日期或唯一 article）不应被重复标题-摘要配对规则判为书签；实际 " + JSON.stringify(actual));
  for (const [name, result] of Object.entries(results)) {
    assert.ok(result.blocks?.some(block => block.type === "paragraph" && block.text.includes("第 1 节正文内容")),
      name + " 应保留正文段落");
  }
});

test("R79 D7 增量反例：高亮代码 token.comment、行内注释与含行内 code 的推荐摘要应保留正文和代码原文", async () => {
  const codeSource = "function run() {\n  // keep this explanation\n  return 1;\n}";
  const paragraphs = [
    "第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容，含行内代码 <code>inline-token</code>。",
    "第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。",
    "第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。",
    "第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。"
  ];
  const pairs = Array.from({ length: 4 }, (_, index) =>
    `<h3><a href="/related/${index}">相关文章 ${index}</a></h3><p>这是第 ${index} 篇相关文章的摘要说明，介绍主题内容与阅读要点，长度足够。<code>链接</code></p>`
  ).join("");
  const html = `<!doctype html><html><head><title>写作方法</title><meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-01T08:00:00Z"></head><body><main><article><h1>写作方法</h1>${paragraphs.map(text => `<p>${text}</p>`).join("")}<pre><code class="language-js"><span class="token keyword">function</span> run() {\n<span class="token comment">  // keep this explanation</span>\n  <span class="token keyword">return</span> 1;\n}</code></pre><div class="recommended-posts"><h2>相关阅读</h2>${pairs}</div></article></main></body></html>`;
  const transport = fixtureRoutes({ "/posts/highlight-token": htmlPage(html) });
  const result = await fetchArticlePage("https://site.qatopic.dev/posts/highlight-token", {
    lookup: transport.lookup, request: transport.request
  });
  assert.equal(result.kind, "article", "含高亮代码和推荐阅读的文章应为 article");
  for (const paragraphStart of ["第一段正文", "第二段正文", "第三段正文", "第四段正文"]) {
    assert.ok(result.blocks?.some(block => block.type === "paragraph" && block.text.includes(paragraphStart)),
      "应保留主文章正文段落：" + paragraphStart);
  }
  assert.match(result.blocks.find(block => block.type === "paragraph" && block.text.includes("第一段正文")).text,
    /inline-token/u, "正文行内 code 文本应保留");
  const codes = result.blocks.filter(block => block.type === "code").map(block => block.text);
  assert.deepEqual(codes, [codeSource],
    "高亮代码块应逐字保留 token.comment 注释、两空格缩进和换行；实际=" + JSON.stringify(codes));
  assert.equal(result.blocks.some(block => block.type === "heading" && block.text === "相关文章 0"), false,
    "推荐阅读条目不应进入主文章正文");
});

test("R79 D8 修复边界：带空白/片段锚点小标题的文章保持 article，跨页目录配对仍为 bookmark", async () => {
  const hrefs = ["#s1", "  #s2  ", " #s3", "#s4 "];
  const sections = Array.from({ length: 4 }, (_, index) =>
    `<h2><a href="${hrefs[index]}">第 ${index + 1} 节 写作方法</a></h2><p>第 ${index + 1} 节正文内容，继续说明写作练习的方法与注意事项，内容足够长用于通过正文抽取长度检查并保持段落独立。</p>`
  ).join("");
  const head = "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-07-01T08:00:00Z\">";
  const article = `<!doctype html><html><head><title>写作方法</title>${head}</head><body><main><article><h1>写作方法</h1>${sections}</article></main></body></html>`;
  const transport = fixtureRoutes({
    "/posts/anchor-whitespace": htmlPage(article),
    "/updates/": htmlPage(UPDATES_DIRECTORY_HTML)
  });
  const options = { lookup: transport.lookup, request: transport.request };
  const pageResult = await fetchArticlePage("https://site.qatopic.dev/posts/anchor-whitespace", options);
  assert.equal(pageResult.kind, "article", "空白包围的片段锚点小标题不应让文章被判为 bookmark");
  for (let index = 1; index <= 4; index++) {
    assert.ok(pageResult.blocks?.some(block => block.type === "paragraph" && block.text.includes(`第 ${index} 节正文内容`)),
      "应保留第 " + index + " 节正文");
  }
  const directoryResult = await fetchArticlePage("https://site.qatopic.dev/updates/", options);
  assert.equal(directoryResult.kind, "bookmark", "跨页目录配对仍应判为 bookmark");
  assert.equal(directoryResult.blocks, undefined, "目录书签不应抽取正文");
});
