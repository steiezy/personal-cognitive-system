const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 第六阶段浏览器补测：R27/R28 在 vault 模式下，外部编辑器改写 Markdown 后，
// 网页、搜索和定位仍读到同一 ID 的修改后正文、可点击链接与原图。
const project = path.resolve(__dirname, "..");
const photos = [
  {
    name: "橙色.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGN412UHRAwQCgAytgbZMlS/zQAAAABJRU5ErkJggg==", "base64"),
  },
  {
    name: "蓝色.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNwy18ARAwQCgAj8gVVGUlNEgAAAABJRU5ErkJggg==", "base64"),
  },
];

let browser, server, vault, url;

async function waitForUrl(child, stderrRef) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Journal failed to start.\n" + stderrRef.value)), 10000);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); reject(new Error("Journal exited with status " + code + ".\n" + stderrRef.value)); });
  });
}

before(async () => {
  vault = await mkdtemp(path.join(tmpdir(), "shiji-vault-browser-"));
  const env = createServiceEnv({ JOURNAL_VAULT: vault, PORT: "0" });
  server = spawn(process.execPath, ["local.mjs"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  url = await waitForUrl(server, { value: "" });
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, "close");
      server.kill();
      await closed;
    }
    if (vault) await rm(vault, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function mobilePage(t) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  return page;
}

function messageWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function seed() {
  const post = async (text, category, images = []) => {
    const body = new FormData();
    body.set("id", crypto.randomUUID());
    body.set("text", text);
    body.set("category", category);
    for (const photo of images) {
      body.append("images", new Blob([photo.buffer], { type: photo.mimeType }), photo.name);
    }
    const response = await fetch(url + "/api/messages", { method: "POST", body });
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload));
    return payload.message;
  };
  const previous = await post("上一条：外部编辑前。", "随手聊");
  await new Promise(resolve => setTimeout(resolve, 10));
  const targetText = "外部编辑器会改写这条。\nhttps://example.com/vault?x=1#片段";
  const target = await post(targetText, "随手聊", photos);
  await new Promise(resolve => setTimeout(resolve, 10));
  const next = await post("下一条：收尾。", "随手聊");
  return { previous, target, next };
}

test("R27/R28 vault 外部编辑后网页、搜索与定位读到修改，原图仍可读", async t => {
  const { previous, target, next } = await seed();

  const filename = path.join(vault, "records", target.id + ".md");
  const note = await readFile(filename, "utf8");
  assert.match(note, /^---\r?\n/);
  const edited = "外部编辑器改写后的正文。\nhttps://example.com/vault?x=1#片段";
  const rewritten = note.replace(target.text, edited);
  assert.notEqual(rewritten, note);
  await writeFile(filename, rewritten, "utf8");

  const page = await mobilePage(t);
  await messageWith(page, "外部编辑器改写后的正文。").waitFor();
  const article = messageWith(page, "外部编辑器改写后的正文。");
  assert.equal(await article.locator(".message-text").textContent(), edited);
  assert.equal(decodeURI(await article.getByRole("link", { name: "https://example.com/vault?x=1#片段", exact: true }).getAttribute("href")),
    "https://example.com/vault?x=1#片段");
  assert.deepEqual(await page.getByRole("article").locator(".message-text").allTextContents(),
    [previous.text, edited, next.text]);

  const images = article.getByRole("img");
  assert.equal(await images.count(), photos.length);
  for (const [index, photo] of photos.entries()) {
    const src = await images.nth(index).getAttribute("src");
    const response = await page.request.get(new URL(src, page.url()).href);
    assert.ok(response.ok(), await response.text());
    assert.deepEqual(await response.body(), photo.buffer);
    assert.equal(await images.nth(index).getAttribute("alt"), photo.name);
  }

  await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
  await page.getByRole("searchbox", { name: "搜索聊天" }).fill("外部编辑器改写后的正文");
  await page.getByRole("button", { name: "查找" }).tap();
  const result = messageWith(page, "外部编辑器改写后的正文。");
  const jump = result.getByRole("link", { name: "定位到这条消息" });
  await jump.waitFor();
  const anchor = await jump.getAttribute("href");
  await jump.tap();
  const located = messageWith(page, "外部编辑器改写后的正文。");
  await located.getByText("已定位", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, anchor);
  assert.equal(await located.locator(".message-text").textContent(), edited);
  assert.deepEqual(await page.getByRole("article").locator(".message-text").allTextContents(),
    [previous.text, edited, next.text]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  await page.reload();
  await located.getByText("已定位", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, anchor);
  const response = await page.request.get(new URL("/api/search?q=" + encodeURIComponent("example.com/vault"), page.url()).href);
  const found = await response.json();
  assert.equal(found.messages[0].id, target.id);
});
