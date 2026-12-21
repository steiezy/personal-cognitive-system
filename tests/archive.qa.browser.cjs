const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { runCleanups, stopService } = require("./helpers/browser-cleanup.cjs");
const { createServiceEnv } = require("./helpers/service-env.cjs");

const project = path.resolve(__dirname, "..");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
  "base64"
);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let browser;
let rootDir;
let vaultDir;
let callsFile;
let historyId;
let mockServer;

async function waitForReady(child, stderrRef, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Service failed to start.\n" + stderrRef.value)), timeout);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Service exited with status " + code + ".\n" + stderrRef.value));
    });
  });
}

async function startHarness(t, vault, mode, tag) {
  const stderrRef = { value: "" };
  const child = spawn(process.execPath, [path.join(project, "tests", "helpers", "archive-qa-server.mjs"), vault, mode], {
    cwd: project,
    env: createServiceEnv({ QA_CALLS_FILE: callsFile }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const base = await waitForReady(child, stderrRef);
  t.after(() => stopService(child, "archive.qa.browser " + tag).catch(() => {}));
  return { child, base, stderr: stderrRef };
}

async function startLocalSQLite(t, dataDir) {
  const stderrRef = { value: "" };
  const child = spawn(process.execPath, ["local.mjs"], {
    cwd: project,
    env: createServiceEnv({ PORT: "0", JOURNAL_DATA: dataDir }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const base = await waitForReady(child, stderrRef);
  t.after(() => stopService(child, "archive.qa.browser sqlite").catch(() => {}));
  return { child, base, stderr: stderrRef };
}

async function openPage(t, base, { width, height, mobile }) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: Boolean(mobile), hasTouch: Boolean(mobile) });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(12000);
  const errors = [];
  const requests = [];
  const activityRequests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    const url = request.url();
    requests.push(url);
    if (url.includes("/activity")) activityRequests.push({ url, at: Date.now() });
  });
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(base);
  assert.equal(response?.status(), 200);
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
  return { context, page, requests, activityRequests, errors };
}

function articleWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function sendText(page, text) {
  const box = page.getByRole("textbox", { name: "消息内容" });
  await box.fill(text);
  const [response] = await Promise.all([
    page.waitForResponse(item => item.url().endsWith("/api/messages") && item.request().method() === "POST"),
    page.getByRole("button", { name: "发送", exact: true }).click()
  ]);
  const payload = await response.json();
  assert.equal(response.status(), 201, JSON.stringify(payload));
  const article = articleWith(page, text);
  await article.waitFor();
  return { id: payload.message.id, payload, article };
}

async function readCalls() {
  const text = await readFile(callsFile, "utf8");
  return text.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
}

function countCalls(calls, kind, url) {
  return calls.filter(call => call.kind === kind && call.url === url).length;
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

async function backToChat(page) {
  await page.getByRole("link", { name: "返回原来的记录" }).click();
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
}

async function openSnapshotFromRow(page, row) {
  await row.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-body").waitFor();
}

async function assertLocalImage(page, base) {
  const img = page.locator(".archive-figure img").first();
  await img.waitFor();
  const src = await img.getAttribute("src");
  assert.ok(src, "snapshot image src must exist");
  const resolved = new URL(src, page.url());
  assert.equal(resolved.origin, new URL(base).origin, "snapshot image must be same-origin");
  assert.match(resolved.pathname, /^\/api\/archives\/[0-9a-f-]+\/images\/\d+$/u);
  await img.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const element = document.querySelector(".archive-figure img");
    return Boolean(element && element.complete && element.naturalWidth > 0);
  });
  const imageResponse = await page.request.get(resolved.href);
  assert.ok(imageResponse.ok());
  assert.deepEqual(await imageResponse.body(), png);
  return resolved.href;
}

before(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "shiji-archive-qa-browser-"));
  vaultDir = path.join(rootDir, "vault");
  await mkdir(vaultDir, { recursive: true });
  callsFile = path.join(rootDir, "calls.jsonl");
  await writeFile(callsFile, "", "utf8");
  const { openVault } = await import(pathToFileURL(path.join(project, "vault.mjs")).href);
  const vault = await openVault(vaultDir);
  historyId = crypto.randomUUID();
  await vault.saveMessage({
    id: historyId,
    text: "历史笔记 https://blog.qatopic.dev/saved?from=history",
    category: "随记",
    parentId: null,
    chapterId: null,
    attachments: [],
    images: []
  });
  // 模拟升级前/外部写入的历史笔记：没有新的提交标记。
  await vault.consumeArchiveOutbox(historyId);
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  await runCleanups([
    () => browser?.close(),
    () => rootDir && rm(rootDir, { recursive: true, force: true, maxRetries: 5 })
  ]);
});

test("R72/R75/R79/R76 客户端：慢站回执与轮询、混合重试、手动转存、部分配图、本地正文与安全显示", async t => {
  mockServer = await startHarness(t, vaultDir, "mock", "mock");
  const base = mockServer.base;
  const { page, requests, activityRequests } = await openPage(t, base, { width: 390, height: 844, mobile: true });

  // 慢站：发送立即成功，面板轮询约 900ms，直到 saved 后停止轮询。
  const slowText = "慢站链接 https://blog.qatopic.dev/slow";
  const slowStart = Date.now();
  const slow = await sendText(page, slowText);
  assert.ok(Date.now() - slowStart < 1200, "发送回执不应等待慢站下载");
  const slowPanel = slow.article.locator(".message-archive");
  await slowPanel.locator(".archive-state-pending, .archive-state-running").waitFor();
  await slowPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  assert.match(await slowPanel.locator(".archive-state").textContent(), /已保存服务器副本 · 保存于/);
  await noHorizontalScroll(page);
  const slowRequests = activityRequests.filter(item => item.url.includes(slow.id)).map(item => item.at);
  assert.ok(slowRequests.length >= 2, "应在 pending/running 期间多次轮询: " + JSON.stringify(slowRequests));
  for (let index = 1; index < slowRequests.length; index++) {
    const gap = slowRequests[index] - slowRequests[index - 1];
    assert.ok(gap >= 550 && gap <= 1900, "轮询间隔应约为 900ms，实际 " + gap);
  }
  const settledCount = activityRequests.filter(item => item.url.includes(slow.id)).length;
  await sleep(1400);
  assert.equal(activityRequests.filter(item => item.url.includes(slow.id)).length, settledCount, "saved 后不应继续轮询");

  // 混合多链接：失败行可重试，成功副本保留且不被重新抓取。
  const mixedText = "混合 https://blog.qatopic.dev/good2 和 https://blog.qatopic.dev/flaky";
  const mixedStartCalls = await readCalls();
  assert.equal(countCalls(mixedStartCalls, "article", "https://blog.qatopic.dev/good2"), 0);
  assert.equal(countCalls(mixedStartCalls, "article", "https://blog.qatopic.dev/flaky"), 0);
  const mixed = await sendText(page, mixedText);
  const mixedPanel = mixed.article.locator(".message-archive");
  const goodRow = mixedPanel.locator(".archive-link").filter({ hasText: "https://blog.qatopic.dev/good2" });
  const flakyRow = mixedPanel.locator(".archive-link").filter({ hasText: "https://blog.qatopic.dev/flaky" });
  await goodRow.locator(".archive-state-saved").waitFor();
  await flakyRow.locator(".archive-state-failed").waitFor();
  assert.match(await flakyRow.locator(".archive-state").textContent(), /未保存服务器副本：网站返回错误（HTTP 503）。/);
  assert.equal(await flakyRow.getByRole("button", { name: "重试", exact: true }).count(), 1);
  assert.equal(await goodRow.getByRole("button", { name: "重试", exact: true }).count(), 0);
  const goodHrefBefore = await goodRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const callsAfterFail = await readCalls();
  assert.equal(countCalls(callsAfterFail, "article", "https://blog.qatopic.dev/good2"), 1);
  assert.equal(countCalls(callsAfterFail, "article", "https://blog.qatopic.dev/flaky"), 1);
  await flakyRow.getByRole("button", { name: "重试", exact: true }).click();
  await flakyRow.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  assert.equal(await goodRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href"), goodHrefBefore, "成功链接的副本不应改变");
  const callsAfterRetry = await readCalls();
  assert.equal(countCalls(callsAfterRetry, "article", "https://blog.qatopic.dev/good2"), 1, "成功链接不应被重新抓取");
  assert.equal(countCalls(callsAfterRetry, "article", "https://blog.qatopic.dev/flaky"), 2, "只应重试失败链接");
  await openSnapshotFromRow(page, flakyRow);
  await page.locator(".archive-snapshot-title").filter({ hasText: "重试成功文章" }).waitFor();
  assert.match(await page.locator(".archive-snapshot-meta").textContent(), /服务器副本 · 保存于/);
  await noHorizontalScroll(page);
  await backToChat(page);
  await mixed.article.waitFor();

  // 部分配图：缺图与超出上限标注；图片只读本地副本。
  const partialText = "配图 https://blog.qatopic.dev/partial";
  const partial = await sendText(page, partialText);
  const partialPanel = partial.article.locator(".message-archive");
  await partialPanel.locator(".archive-state-partial").waitFor({ timeout: 8000 });
  assert.match(await partialPanel.locator(".archive-state").textContent(), /配图不全，缺 2 张/);
  await partialPanel.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "部分配图文章" }).waitFor();
  assert.equal(await page.locator(".archive-snapshot-warning").textContent(), "配图不全，缺少 2 张。");
  await assertLocalImage(page, base);
  const missingText = await page.locator(".archive-missing-image").allTextContents();
  assert.ok(missingText.some(text => text.includes("配图缺失") && text.includes("缺失配图") && text.includes("HTTP 404")), JSON.stringify(missingText));
  assert.ok(missingText.some(text => text.includes("另有 1 张配图超过保存上限，未保存。")), JSON.stringify(missingText));
  await noHorizontalScroll(page);
  await backToChat(page);

  // 只留网址：不联网、保留原链接，可手动转存。
  const optText = "只留网址 https://blog.qatopic.dev/good2?opt=1";
  const optRaw = "https://blog.qatopic.dev/good2?opt=1";
  const opt = await sendText(page, optText);
  const optPanel = opt.article.locator(".message-archive");
  await optPanel.locator(".archive-state-opted_out").waitFor();
  assert.match(await optPanel.locator(".archive-state").textContent(), /仅保留网址：按你的要求未联网转存/);
  const originalAnchor = opt.article.getByRole("link", { name: optRaw, exact: true });
  assert.equal(await originalAnchor.getAttribute("href"), optRaw);
  assert.match(await opt.article.locator(".meta time").getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
  const callsOptBefore = await readCalls();
  assert.equal(countCalls(callsOptBefore, "article", optRaw), 0, "只留网址不得联网");
  assert.equal(await optPanel.getByRole("button", { name: "转存正文", exact: true }).count(), 1);
  await optPanel.getByRole("button", { name: "转存正文", exact: true }).click();
  await optPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  const callsOptAfter = await readCalls();
  assert.equal(countCalls(callsOptAfter, "article", optRaw), 1);
  await openSnapshotFromRow(page, optPanel.locator(".archive-link").first());
  await page.locator(".archive-snapshot-title").filter({ hasText: "成功链接文章" }).waitFor();
  await backToChat(page);

  // 不明确指令：不自动抓取，可手动转存。
  const unclearRaw = "https://blog.qatopic.dev/good2?unclear=1";
  const unclearText = "要不要打开 " + unclearRaw;
  const unclear = await sendText(page, unclearText);
  const unclearPanel = unclear.article.locator(".message-archive");
  await unclearPanel.locator(".archive-state-unclear").waitFor();
  assert.match(await unclearPanel.locator(".archive-state").textContent(), /未自动转存：保存指令不明确，可手动转存/);
  const callsUnclearBefore = await readCalls();
  assert.equal(countCalls(callsUnclearBefore, "article", unclearRaw), 0);
  assert.equal(await unclearPanel.getByRole("button", { name: "转存正文", exact: true }).count(), 1);
  await unclearPanel.getByRole("button", { name: "转存正文", exact: true }).click();
  await unclearPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  assert.equal(countCalls(await readCalls(), "article", unclearRaw), 1);

  // 历史笔记（直接写入 Vault）：不自动抓取；显示手动转存并可成功。
  await page.evaluate(() => { location.hash = "#chat?category=随记"; });
  const historyText = "历史笔记 https://blog.qatopic.dev/saved?from=history";
  const historyArticle = articleWith(page, historyText);
  await historyArticle.waitFor();
  const historyPanel = historyArticle.locator(".message-archive");
  await historyPanel.locator(".archive-state-not_queued").waitFor();
  assert.match(await historyPanel.locator(".archive-state").textContent(), /尚未转存服务器副本，可手动转存/);
  assert.equal(countCalls(await readCalls(), "article", "https://blog.qatopic.dev/saved?from=history"), 0);
  await historyPanel.getByRole("button", { name: "转存正文", exact: true }).click();
  await historyPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  assert.equal(countCalls(await readCalls(), "article", "https://blog.qatopic.dev/saved?from=history"), 1);
  await openSnapshotFromRow(page, historyPanel.locator(".archive-link").first());
  await page.locator(".archive-snapshot-title").filter({ hasText: "本地保存文章" }).waitFor();
  await assertLocalImage(page, base);
  await backToChat(page);

  // 只保存，不分析：正常自动归档；并保留给重启/备份用例复核。
  await page.evaluate(() => { location.hash = "#chat?category=随手聊"; });
  const saveOnlyRaw = "https://blog.qatopic.dev/saved";
  const saveOnlyText = "只保存，不分析 " + saveOnlyRaw;
  const saveOnly = await sendText(page, saveOnlyText);
  const saveOnlyPanel = saveOnly.article.locator(".message-archive");
  await saveOnlyPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  assert.equal(countCalls(await readCalls(), "article", saveOnlyRaw), 1);

  // 清单文本安全显示：字面量标记不作为元素执行，不请求远程资源，清单不泄露查询参数。
  const markupText = "标记 https://blog.qatopic.dev/markup";
  const markup = await sendText(page, markupText);
  const markupPanel = markup.article.locator(".message-archive");
  await markupPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  await markupPanel.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-body").waitFor();
  assert.equal(await page.evaluate(() => window.__pwn), undefined);
  const titleText = await page.locator(".archive-snapshot-title").textContent();
  assert.ok(titleText.includes("<img"), titleText);
  assert.equal(await page.locator(".archive-snapshot-title img, .archive-snapshot-title script, .archive-snapshot-body img, .archive-snapshot-body script").count(), 0);
  const bodyText = await page.locator(".archive-snapshot-body").textContent();
  assert.ok(bodyText.includes("<script>window.__pwn=2</script>"), bodyText);
  assert.ok(bodyText.includes("<img src=\"https://evil.test/x.png\""), bodyText);
  assert.equal(await page.locator(".archive-snapshot-source").textContent(), "https://blog.qatopic.dev/markup");
  await noHorizontalScroll(page);

  assert.equal(requests.some(url => !url.startsWith(base)), false, "浏览器不应直接请求外部资源：" + JSON.stringify(requests.filter(url => !url.startsWith(base))));
  assert.equal(requests.some(url => url.includes("evil.test")), false);
  assert.equal(requests.some(url => url.includes("blog.qatopic.dev")), false);
});

test("R76/R77/R80 原站断开并重启后双客户端读取本地副本；备份副本仍可打开", async t => {
  await stopService(mockServer.child, "archive.qa.browser mock");
  const offline = await startHarness(t, vaultDir, "offline", "offline");
  const desktop = await openPage(t, offline.base, { width: 1280, height: 800, mobile: false });
  const phone = await openPage(t, offline.base, { width: 390, height: 844, mobile: true });
  const saveOnlyRaw = "https://blog.qatopic.dev/saved";
  const saveOnlyText = "只保存，不分析 " + saveOnlyRaw;

  for (const session of [desktop, phone]) {
    const { page, requests } = session;
    const article = articleWith(page, saveOnlyText);
    await article.waitFor();
    assert.equal(await article.getByRole("link", { name: saveOnlyRaw, exact: true }).getAttribute("href"), saveOnlyRaw);
    assert.match(await article.locator(".meta time").getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
    const panel = article.locator(".message-archive");
    await panel.locator(".archive-state-saved").waitFor();
    assert.ok(await page.getByRole("article").count() >= 2, "应保留上下文中的其他消息");
    await panel.getByRole("link", { name: "打开本地正文" }).click();
    await page.locator(".archive-snapshot-title").filter({ hasText: "本地保存文章" }).waitFor();
    const bodyText = await page.locator(".archive-snapshot-body").textContent();
    assert.ok(bodyText.includes("第一段合成正文"));
    assert.ok(bodyText.includes("第二段合成正文"));
    await assertLocalImage(page, offline.base);
    await noHorizontalScroll(page);
    assert.equal(requests.some(url => !url.startsWith(offline.base)), false, "不应加载远程资源");
    assert.equal(requests.some(url => url.includes("blog.qatopic.dev")), false);
    await backToChat(page);
  }
  // 刷新后仍能读取保存的本地正文。
  await desktop.page.reload();
  const articleAfterReload = articleWith(desktop.page, saveOnlyText);
  await articleAfterReload.waitFor();
  await articleAfterReload.locator(".archive-state-saved").waitFor();
  await articleAfterReload.getByRole("link", { name: "打开本地正文" }).click();
  await desktop.page.locator(".archive-snapshot-title").filter({ hasText: "本地保存文章" }).waitFor();
  await assertLocalImage(desktop.page, offline.base);
  assert.equal(desktop.requests.some(url => url.includes("blog.qatopic.dev")), false);

  // 备份到另一个目录（停服复制整个 vault）：断开原站后旧副本仍可打开。
  await stopService(offline.child, "archive.qa.browser offline");
  const backupDir = path.join(rootDir, "backup-vault");
  await cp(vaultDir, backupDir, { recursive: true });
  const restored = await startHarness(t, backupDir, "offline", "backup");
  const backupSession = await openPage(t, restored.base, { width: 1280, height: 800, mobile: false });
  const backupArticle = articleWith(backupSession.page, saveOnlyText);
  await backupArticle.waitFor();
  const backupPanel = backupArticle.locator(".message-archive");
  await backupPanel.locator(".archive-state-saved").waitFor();
  const snapshotHref = await backupPanel.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  await backupPanel.getByRole("link", { name: "打开本地正文" }).click();
  await backupSession.page.locator(".archive-snapshot-title").filter({ hasText: "本地保存文章" }).waitFor();
  await assertLocalImage(backupSession.page, restored.base);
  assert.equal(backupSession.requests.some(url => !url.startsWith(restored.base)), false);
  // 原目录仍保留同一副本，备份副本独立可读。
  const snapshotId = new URLSearchParams(snapshotHref.slice(snapshotHref.indexOf("?") + 1)).get("id");
  assert.match(snapshotId, /^[0-9a-f-]{36}$/u);
  const originalSnapshot = path.join(vaultDir, "archives", "snapshots", snapshotId, "manifest.json");
  const backupSnapshot = path.join(backupDir, "archives", "snapshots", snapshotId, "manifest.json");
  assert.equal(await readFile(originalSnapshot, "utf8"), await readFile(backupSnapshot, "utf8"));
});

test("R76 非 Vault（SQLite）模式浏览器：无归档面板与入口，原发送与搜索可用", async t => {
  const dataDir = path.join(rootDir, "sqlite-data");
  await mkdir(dataDir, { recursive: true });
  const server = await startLocalSQLite(t, dataDir);
  const { page, requests } = await openPage(t, server.base, { width: 390, height: 844, mobile: true });
  const text = "SQLite 链接 https://blog.qatopic.dev/sqlite?token=secret";
  const sent = await sendText(page, text);
  await sent.article.waitFor();
  assert.equal(await sent.article.locator(".message-archive").count(), 0);
  assert.equal(await page.locator(".message-archive").count(), 0);
  assert.equal(await page.getByRole("button", { name: "转存正文", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "打开本地正文" }).count(), 0);
  assert.equal(await page.getByText("服务器副本").count(), 0);
  const listed = await (await page.request.get(server.base + "/api/messages")).json();
  assert.equal(listed.capabilities.archive, false);
  assert.ok(listed.messages.some(message => message.id === sent.id && message.text === text));
  assert.equal((await page.request.get(server.base + `/api/messages/${sent.id}/activity`)).status(), 404);
  assert.equal((await page.request.get(server.base + `/api/archives/${crypto.randomUUID()}`)).status(), 404);
  const search = await (await page.request.get(server.base + "/api/search?" + new URLSearchParams({ q: "SQLite 链接" }))).json();
  assert.equal(search.messages[0].id, sent.id);
  const files = await readdir(dataDir);
  assert.ok(files.includes("journal.sqlite"));
  assert.equal(files.includes("archives"), false);
  assert.equal(requests.some(url => !url.startsWith(server.base)), false);
  assert.equal(requests.some(url => url.includes("blog.qatopic.dev")), false);
});
