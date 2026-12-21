const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { runCleanups, stopService } = require("./helpers/browser-cleanup.cjs");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 002-A 第一包浏览器自检：Vault 模式下每条消息的服务器副本面板、本地正文、
// 断站读取、原链接与附言搜索、失败重试入口、只留网址指令。
const project = path.resolve(__dirname, "..");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
  "base64"
);
const pngHash = createHash("sha256").update(png).digest("hex");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let browser;
let server;
let vault;
let url;
let seeded;

async function waitForUrl(child, stderrRef) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Journal failed to start.\n" + stderrRef.value)), 10000);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Journal exited with status " + code + ".\n" + stderrRef.value));
    });
  });
}

async function seedArchiveVault(directory) {
  const load = name => import(pathToFileURL(path.join(project, name)).href);
  const [{ openVault }, { openArchive }, { handleApi }] = await Promise.all([
    load("vault.mjs"), load("archive.mjs"), load("api.mjs")
  ]);
  const vaultApi = await openVault(directory);
  let flakyCalls = 0;
  const archive = await openArchive({
    vault: vaultApi,
    vaultRoot: vaultApi.rootPath(),
    fetchArticle: async requestUrl => {
      if (requestUrl.includes("/flaky")) {
        flakyCalls++;
        throw Object.assign(new Error("http"), { code: "http_503" });
      }
      return {
        title: "合成文章标题",
        siteName: "合成站",
        sourceUrl: "https://blog.qatopic.dev/saved",
        blocks: [
          { type: "heading", level: 1, text: "合成文章标题" },
          { type: "paragraph", text: "第一段合成正文，用来验证断开原站后仍可在电脑打开本地副本。" },
          { type: "image", imageIndex: 0 },
          { type: "paragraph", text: "第二段正文结尾。" }
        ],
        images: [{ alt: "合成配图", src: "https://blog.qatopic.dev/pic.png" }],
        omittedImages: 0
      };
    },
    fetchImage: async () => ({ type: "image/png", body: png, size: png.length, sha256: pngHash })
  });
  const env = { JOURNAL: vaultApi, ARCHIVE: archive.capability };
  async function postSeeded(text) {
    const form = new FormData();
    form.set("id", crypto.randomUUID());
    form.set("text", text);
    form.set("category", "随手聊");
    const response = await handleApi(new Request("http://127.0.0.1/api/messages", { method: "POST", headers: { "oai-authenticated-user-id": "local-owner" }, body: form }), env);
    assert.equal(response.status, 201, "seed message " + text);
    return response.json();
  }
  const savedText = "以后复盘用 https://blog.qatopic.dev/saved?token=secret#frag";
  const failedText = "抓取失败 https://blog.qatopic.dev/flaky";
  const saved = await postSeeded(savedText);
  const failed = await postSeeded(failedText);
  let savedStatus = "";
  let failedStatus = "";
  for (let attempt = 0; attempt < 200; attempt++) {
    const savedActivity = await archive.capability.activity({ scope: "local-owner", messageId: saved.message.id });
    const failedActivity = await archive.capability.activity({ scope: "local-owner", messageId: failed.message.id });
    savedStatus = savedActivity.activity?.links?.[0]?.status || "";
    failedStatus = failedActivity.activity?.links?.[0]?.status || "";
    if (savedStatus === "saved" && failedStatus === "failed") break;
    await sleep(20);
  }
  assert.equal(savedStatus, "saved");
  assert.equal(failedStatus, "failed");
  assert.equal(flakyCalls, 1);
  await archive.close();
  return { savedText, failedText, savedId: saved.message.id, failedId: failed.message.id };
}

before(async () => {
  vault = await mkdtemp(path.join(tmpdir(), "shiji-archive-browser-"));
  seeded = await seedArchiveVault(vault);
  server = spawn(process.execPath, ["local.mjs"], {
    cwd: project,
    env: createServiceEnv({ PORT: "0", JOURNAL_VAULT: vault }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  url = await waitForUrl(server, { value: "" });
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  await runCleanups([
    () => browser?.close(),
    () => stopService(server, "archive.browser after hook: Journal"),
    () => vault && rm(vault, { recursive: true, force: true, maxRetries: 5 })
  ]);
});

async function mobilePage(t) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(8000);
  const errors = [];
  const requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(request.url()));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  return { page, requests };
}

function articleWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

test("002-A Vault 归档：原话与原链接、服务器副本本地打开、搜索找回、失败重试入口与只留网址", async t => {
  const { page, requests } = await mobilePage(t);
  const originalLink = "https://blog.qatopic.dev/saved?token=secret#frag";
  const savedArticle = articleWith(page, seeded.savedText);
  await savedArticle.waitFor();
  const originalAnchor = savedArticle.getByRole("link", { name: originalLink, exact: true });
  assert.equal(await originalAnchor.getAttribute("href"), originalLink);
  assert.match(await savedArticle.locator(".meta time").getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
  const savedPanel = savedArticle.locator(".message-archive");
  await savedPanel.locator(".archive-state-saved").waitFor();
  assert.match(await savedPanel.locator(".archive-state").textContent(), /已保存服务器副本 · 保存于/);
  await noHorizontalScroll(page);

  await savedPanel.getByRole("link", { name: "打开本地正文" }).tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: "合成文章标题" }).waitFor();
  assert.match(await page.locator(".archive-snapshot-meta").textContent(), /服务器副本 · 保存于/);
  assert.equal(await page.locator(".archive-snapshot-body .archive-block").filter({ hasText: "第一段合成正文" }).count(), 1);
  const image = page.locator(".archive-figure img");
  await image.waitFor();
  const src = await image.getAttribute("src");
  assert.equal(new URL(src).origin, new URL(page.url()).origin);
  assert.match(new URL(src).pathname, /^\/api\/archives\/[0-9a-f-]+\/images\/0$/);
  const imageResponse = await page.request.get(new URL(src, page.url()).href);
  assert.ok(imageResponse.ok());
  assert.deepEqual(await imageResponse.body(), png);
  await noHorizontalScroll(page);
  await page.getByRole("link", { name: "返回原来的记录" }).tap();
  await page.locator("article.message.located").filter({ hasText: seeded.savedText }).waitFor();

  // 搜索附言找回同一条消息并再次打开本地正文。
  await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
  await page.getByRole("searchbox", { name: "搜索聊天" }).fill("以后复盘用");
  await page.getByRole("button", { name: "查找" }).tap();
  const searchArticle = articleWith(page, seeded.savedText);
  await searchArticle.waitFor();
  await searchArticle.locator(".archive-state-saved").waitFor();
  await searchArticle.getByRole("link", { name: "打开本地正文" }).tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: "合成文章标题" }).waitFor();

  // 抓取失败的链接保留原话和原因，只显示重试入口。
  await page.evaluate(() => { location.hash = "#chat?category=随手聊"; });
  const failedArticle = articleWith(page, seeded.failedText);
  await failedArticle.waitFor();
  const failedPanel = failedArticle.locator(".message-archive");
  await failedPanel.locator(".archive-state-failed").waitFor();
  assert.match(await failedPanel.locator(".archive-state").textContent(), /未保存服务器副本：网站返回错误（HTTP 503）。/);
  assert.equal(await failedPanel.getByRole("button", { name: "重试", exact: true }).count(), 1);
  assert.equal(await failedPanel.getByRole("link", { name: "打开本地正文" }).count(), 0);

  // 新发送「只留网址」：不联网，保留原话并提供主动转存入口。
  await page.getByRole("textbox", { name: "消息内容" }).fill("只留网址 https://blog.qatopic.dev/optout?x=1");
  await page.getByRole("button", { name: "发送", exact: true }).tap();
  const optArticle = articleWith(page, "只留网址 https://blog.qatopic.dev/optout?x=1");
  await optArticle.waitFor();
  const optPanel = optArticle.locator(".message-archive");
  await optPanel.locator(".archive-state-opted_out").waitFor();
  assert.match(await optPanel.locator(".archive-state").textContent(), /仅保留网址/);
  assert.equal(await optPanel.getByRole("button", { name: "转存正文", exact: true }).count(), 1);

  for (const requestUrl of requests) {
    assert.ok(requestUrl.startsWith(url), "不应请求外部资源：" + requestUrl);
  }
  assert.equal(requests.some(requestUrl => requestUrl.includes("blog.qatopic.dev") || requestUrl.includes("example.com")), false);
});
