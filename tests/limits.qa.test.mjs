// Orca 独立验收：9715979 图片 20/80 MiB、Vault/SQLite/归档快照读回与 API 边界。
// 仅使用临时目录、合成 PNG 与受控本地服务；不访问公网或真实用户数据。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { handleApi } from "../api.mjs";
import {
  imageBatchError, MAX_IMAGES, MAX_IMAGE_REQUEST_OVERHEAD, MAX_IMAGE_SIZE, MAX_TOTAL_IMAGE_SIZE
} from "../images.mjs";
import { openVault } from "../vault.mjs";
import { openArchive } from "../archive.mjs";
import { fetchArticlePage, fetchImageResource } from "../archive-fetch.mjs";
import { SAVED_HTML } from "./helpers/archive-qa-mock.mjs";
import { createVideoTransport, sleep } from "./helpers/archive-qa-video.mjs";
import serviceEnvModule from "./helpers/service-env.cjs";

const { createServiceEnv } = serviceEnvModule;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIB = 1024 * 1024;

function pngBytes(size) {
  assert.ok(Number.isSafeInteger(size) && size >= 32);
  const buffer = Buffer.alloc(size, 0);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(buffer, 0);
  return buffer;
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function apiJson(env, route, { owner = "local-owner", method = "GET", json, headers = {} } = {}) {
  return (async () => {
    const init = { method, headers: { "oai-authenticated-user-id": owner, ...headers } };
    if (json !== undefined) {
      init.body = JSON.stringify(json);
      init.headers["content-type"] = "application/json";
    }
    const response = await handleApi(new Request("http://127.0.0.1" + route, init), env);
    const raw = Buffer.from(await response.arrayBuffer());
    let body = null;
    try { body = JSON.parse(raw.toString("utf8")); } catch {}
    return { status: response.status, body, headers: response.headers, raw };
  })();
}

async function apiRaw(env, route, { owner = "local-owner" } = {}) {
  const response = await handleApi(new Request("http://127.0.0.1" + route, {
    method: "GET", headers: { "oai-authenticated-user-id": owner }
  }), env);
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

async function waitForLink(env, id, predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const current = await apiJson(env, `/api/messages/${id}/activity`);
    last = current;
    if (current.status === 200 && predicate(current.body?.links ?? [], current.body)) return current.body;
    await sleep(15);
  }
  throw new Error("archive activity did not settle: " + JSON.stringify(last?.body ?? last));
}

test("R09 9715979 图片上限纯函数与 API 请求边界：单张 20 MiB / 合计 80 MiB 含边界、非图片仍 20 MiB", async () => {
  assert.equal(MAX_IMAGE_SIZE, 20 * MIB);
  assert.equal(MAX_TOTAL_IMAGE_SIZE, 80 * MIB);
  assert.equal(MAX_IMAGE_REQUEST_OVERHEAD, 512 * 1024);
  assert.equal(MAX_IMAGES, 6);
  assert.equal(imageBatchError([]), null);
  assert.equal(imageBatchError([20 * MIB]), null);
  assert.equal(imageBatchError([20 * MIB + 1]), "too_large");
  assert.equal(imageBatchError([20 * MIB, 20 * MIB, 20 * MIB, 20 * MIB]), null);
  assert.equal(imageBatchError([20 * MIB, 20 * MIB, 20 * MIB, 20 * MIB, 1]), "total_too_large");
  assert.equal(imageBatchError(Array.from({ length: 7 }, () => 1)), "too_many");
  assert.equal(imageBatchError([0]), "empty");
  assert.equal(imageBatchError([1.5]), "empty");
  assert.equal(imageBatchError("not-array"), "too_many");

  const makeRequest = async ({ contentLength, withImage = false, text = "纯文字消息" }) => {
    const form = new FormData();
    form.set("id", randomUUID());
    form.set("text", text);
    form.set("category", "随手聊");
    if (withImage) form.append("images", new Blob([pngBytes(64)], { type: "image/png" }), "小图.png");
    const base = new Request("http://127.0.0.1/api/messages", { method: "POST", body: form });
    const headers = new Headers(base.headers);
    headers.set("oai-authenticated-user-id", "owner");
    headers.set("content-length", String(contentLength));
    return { method: "POST", url: base.url, headers, body: base.body };
  };
  const env = { JOURNAL: {} };

  const textTooLarge = await handleApi(await makeRequest({ contentLength: 20 * MIB + 1 }), env);
  assert.equal(textTooLarge.status, 413);
  assert.match((await textTooLarge.json()).error, /20 MiB/);

  const requestTooLarge = await handleApi(await makeRequest({
    contentLength: MAX_TOTAL_IMAGE_SIZE + MAX_IMAGE_REQUEST_OVERHEAD + 1
  }), env);
  assert.equal(requestTooLarge.status, 413);
  assert.match((await requestTooLarge.json()).error, /80 MiB/);

  const imageBodyTooLarge = await handleApi(await makeRequest({
    contentLength: MAX_TOTAL_IMAGE_SIZE + MAX_IMAGE_REQUEST_OVERHEAD + 1, withImage: true
  }), env);
  assert.equal(imageBodyTooLarge.status, 413);
  assert.match((await imageBodyTooLarge.json()).error, /80 MiB/);
});

test("R09 9715979 图片 20 MiB 边界与 SQLite 本机模式真实上传/读回：20 MiB 含边界成功，+1 拒绝，4×20 MiB 成功且逐字节一致", { timeout: 120000 }, async t => {
  const data = await mkdtemp(path.join(tmpdir(), "shiji-limits-qa-sqlite-"));
  let child = null;
  let closed = null;
  t.after(async () => {
    if (child?.exitCode === null && child?.signalCode === null) {
      closed ??= new Promise(resolve => child.once("close", resolve));
      child.kill();
      await closed;
    }
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  });
  child = spawn(process.execPath, ["local.mjs"], {
    cwd: projectRoot,
    env: createServiceEnv({ PORT: "0", JOURNAL_DATA: data }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  closed = new Promise(resolve => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Journal did not start: " + stderr)), 10000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    lines.on("line", line => {
      const url = line.match(/^Journal ready at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
      if (url) { clearTimeout(timer); resolve(url); }
    });
    closed.then(code => { clearTimeout(timer); reject(new Error("Journal closed before startup (" + code + "): " + stderr)); });
  });
  const scope = (await (await fetch(base + "/api/messages")).json()).draftScope;
  const headers = { "x-journal-draft-scope": scope };
  const post = async images => {
    const body = new FormData();
    body.set("id", randomUUID());
    body.set("text", "图片边界");
    body.set("category", "随手聊");
    for (const [name, bytes] of images) body.append("images", new Blob([bytes], { type: "image/png" }), name);
    const response = await fetch(base + "/api/messages", { method: "POST", body, headers });
    return { status: response.status, body: await response.json() };
  };
  const big = pngBytes(20 * MIB);
  const bigHash = sha256Hex(big);

  // 20 MiB 含边界成功并可逐字节读回（旧 8 MiB 上限已提高）。
  const savedOne = await post([["刚好.png", big]]);
  assert.equal(savedOne.status, 201, JSON.stringify(savedOne.body));
  assert.equal(savedOne.body.message.images.length, 1);
  const oneImage = await fetch(base + savedOne.body.message.images[0].url);
  assert.equal(oneImage.status, 200);
  assert.equal(oneImage.headers.get("content-length"), String(20 * MIB));
  const oneBytes = Buffer.from(await oneImage.arrayBuffer());
  assert.equal(oneBytes.length, 20 * MIB);
  assert.equal(sha256Hex(oneBytes), bigHash);

  // 20 MiB + 1 拒绝。
  const tooBig = await post([["太大.png", pngBytes(20 * MIB + 1)]]);
  assert.equal(tooBig.status, 413, JSON.stringify(tooBig.body));
  assert.match(tooBig.body.error, /20 MiB/);

  // 4 × 20 MiB = 80 MiB 含边界成功，SQLite 图片读取逐字节一致。
  const savedFour = await post([
    ["a.png", big], ["b.png", big], ["c.png", big], ["d.png", big]
  ]);
  assert.equal(savedFour.status, 201, JSON.stringify(savedFour.body));
  assert.equal(savedFour.body.message.images.length, 4);
  for (const image of savedFour.body.message.images) {
    const response = await fetch(base + image.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), String(20 * MIB));
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, 20 * MIB);
    assert.equal(sha256Hex(bytes), bigHash);
  }
  const listed = await (await fetch(base + "/api/messages")).json();
  assert.equal(listed.messages.length, 2);
});

test("R09 9715979 Vault 20 MiB 图片直接读回：含边界保存成功，旧 8 MiB 限制已解除", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "shiji-limits-qa-vault-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const vault = await openVault(dir);
  const big = pngBytes(20 * MIB);
  const hash = sha256Hex(big);
  const id = randomUUID();
  const saved = await vault.saveMessage({
    id, text: "Vault 大图", category: "随手聊", parentId: null, chapterId: null,
    attachments: [{ name: "大图.png", type: "image/png", size: big.length, key: "local-owner/" + hash }],
    images: [new Blob([big], { type: "image/png" })]
  });
  assert.equal(saved.status, 201);
  const stored = await vault.getImage(id, 0);
  assert.ok(stored?.body);
  assert.equal(stored.attachment.size, 20 * MIB);
  assert.equal(stored.body.length, 20 * MIB);
  assert.equal(sha256Hex(stored.body), hash);
});

test("R81/R76 9715979 正文 20 MiB 配图归档与快照读回：抓取、存储与 API 读回不受旧 8 MiB 限制", { timeout: 60000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "shiji-limits-qa-archive-image-"));
  const big = pngBytes(20 * MIB);
  const hash = sha256Hex(big);
  const transport = createVideoTransport(options => {
    const url = new URL(options.path, "https://" + options.hostname);
    if (url.pathname === "/saved") {
      return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(SAVED_HTML, "utf8") };
    }
    if (url.pathname === "/img/real.png") {
      return { status: 200, headers: { "content-type": "image/png", "content-length": String(big.length) }, body: big };
    }
    return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("missing") };
  });
  const vault = await openVault(dir);
  const archive = await openArchive({
    vault, vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request })
  });
  t.after(async () => {
    await archive.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const id = randomUUID();
  const form = new FormData();
  form.set("id", id);
  form.set("text", "20 MiB 配图归档 https://blog.qatopic.dev/saved");
  form.set("category", "随手聊");
  const posted = await handleApi(new Request("http://127.0.0.1/api/messages", {
    method: "POST", headers: { "oai-authenticated-user-id": "local-owner" }, body: form
  }), env);
  assert.equal(posted.status, 201, await posted.text());
  const activity = await waitForLink(env, id, links => links[0]?.status === "saved", 15000);
  const snapshotId = activity.links[0].snapshotId;
  const snapshot = await apiJson(env, "/api/archives/" + snapshotId);
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  assert.equal(snapshot.body.images.length, 1);
  assert.equal(snapshot.body.images[0].status, "saved");
  const image = await apiRaw(env, snapshot.body.images[0].url);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-length"), String(20 * MIB));
  assert.equal(image.body.length, 20 * MIB);
  assert.equal(sha256Hex(image.body), hash);
});
