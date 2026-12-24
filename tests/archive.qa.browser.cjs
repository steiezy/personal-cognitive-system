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
const TUTORIAL_CODE = "    function demo(a, b) {\n\treturn a + b;\n    }";
const CODEMIRROR_CODE = "function SearchBar(props) {\n    const [filterText, setFilterText] = useState(\"\");\n\n\treturn <input value={filterText} />;\n}";
const CODEMIRROR_SAFE_CODE = "const hint = \"<img src=x onerror=alert(1)>\";\nsafe  text";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let browser;
let rootDir;
let openVaultModule;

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

async function newCallsFile(tag) {
  const file = path.join(rootDir, `calls-${tag}-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "", "utf8");
  return file;
}

async function readCalls(file) {
  const text = await readFile(file, "utf8");
  return text.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
}

function countCalls(calls, kind, url) {
  return calls.filter(call => call.kind === kind && call.url === url).length;
}

async function startHarness(t, vaultDir, mode, callsFile, tag) {
  const stderrRef = { value: "" };
  const child = spawn(process.execPath, [path.join(project, "tests", "helpers", "archive-qa-server.mjs"), vaultDir, mode], {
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

async function newVault(t, { historyText = "" } = {}) {
  const dir = await mkdtemp(path.join(rootDir, "vault-"));
  const vault = await openVaultModule(dir);
  let historyId = null;
  if (historyText) {
    historyId = crypto.randomUUID();
    await vault.saveMessage({
      id: historyId, text: historyText, category: "随记", parentId: null,
      chapterId: null, attachments: [], images: []
    });
    // 模拟升级前/外部写入的历史笔记：不留下新的提交标记。
    await vault.consumeArchiveOutbox(historyId);
  }
  return { dir, vault, historyId };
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

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

async function backToChat(page) {
  await page.getByRole("link", { name: "返回原来的记录" }).click();
  await page.getByRole("textbox", { name: "消息内容" }).waitFor();
}

async function assertLocalImage(page, base, expectedCaption = "") {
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
  if (expectedCaption) {
    assert.equal(await page.locator(".archive-figcaption").first().textContent(), expectedCaption);
  }
  return resolved.href;
}

function snapshotIdFromHref(href) {
  return new URLSearchParams(href.slice(href.indexOf("?") + 1)).get("id");
}

async function waitRowState(row, state, options = {}) {
  await row.locator(`.archive-state-${state}`).waitFor(options);
}

before(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "shiji-archive-qa-browser-"));
  ({ openVault: openVaultModule } = await import(pathToFileURL(path.join(project, "vault.mjs")).href));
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

test("R79/R76 页面分类与附言无关：书签、文章结构化副本、暂不确定、手动转存/重新判断、登录失败与慢站轮询", async t => {
  const callsFile = await newCallsFile("classify");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "classify");
  const base = server.base;
  const { page, requests, activityRequests } = await openPage(t, base, { width: 390, height: 844, mobile: true });

  // 同一消息混发首页与教程，附言带「别打开」「只留网址」也不影响按页面分类。
  const homeUrl = "https://site.qatopic.dev/";
  const guideRaw = "https://tutorial.qatopic.dev/learn/guide?from=share#top";
  const mixedText = `别打开 ${homeUrl} 只留网址 ${guideRaw}`;
  const mixed = await sendText(page, mixedText);
  const panel = mixed.article.locator(".message-archive");
  const bookmarkRow = panel.locator(".archive-link").filter({ hasText: homeUrl });
  const articleRow = panel.locator(".archive-link").filter({ hasText: guideRaw });
  await waitRowState(bookmarkRow, "bookmark");
  await waitRowState(articleRow, "saved");
  assert.equal(await bookmarkRow.locator(".archive-state").textContent(), "已收藏");
  assert.equal(await bookmarkRow.locator(".archive-bookmark-title").textContent(), "QA 合成站");
  assert.match(await bookmarkRow.locator(".archive-bookmark-desc").textContent(), /合成网站首页/);
  assert.equal(await bookmarkRow.getByRole("link", { name: "打开本地正文" }).count(), 0);
  assert.equal(await bookmarkRow.getByRole("button", { name: "转存正文", exact: true }).count(), 0);
  assert.equal(await bookmarkRow.getByRole("button", { name: "重新判断", exact: true }).count(), 0);
  assert.match(await articleRow.locator(".archive-state").textContent(), /已保存服务器副本 · 保存于/);
  assert.equal(await mixed.article.getByRole("link", { name: homeUrl, exact: true }).getAttribute("href"), homeUrl);
  assert.equal(await mixed.article.getByRole("link", { name: guideRaw, exact: true }).getAttribute("href"), guideRaw);
  assert.match(await mixed.article.locator(".meta time").getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
  await noHorizontalScroll(page);
  let calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", homeUrl), 2);
  assert.equal(countCalls(calls, "article", guideRaw), 2);
  assert.equal(countCalls(calls, "image", "https://tutorial.qatopic.dev/img/real.png"), 1);
  assert.equal(calls.some(call => call.url.includes("logo.png")), false, "书签不得请求配图");

  // 打开本地正文：结构化内容、安全链接、本地配图与元数据。
  await articleRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "合成教程：从零开始" }).waitFor();
  const meta = await page.locator(".archive-snapshot-meta").textContent();
  assert.match(meta, /服务器副本 · 保存于/);
  assert.match(meta, /作者：合成作者/);
  assert.match(meta, /发布：2025-05-01T08:00:00Z/);
  assert.equal(await page.locator(".archive-snapshot-source").textContent(), "https://tutorial.qatopic.dev/learn/guide");
  assert.equal(await page.locator(".archive-block-quote").textContent(), "界面是状态的函数。");
  const codes = await page.locator(".archive-block-code code").allTextContents();
  assert.deepEqual(codes, [TUTORIAL_CODE, TUTORIAL_CODE]);
  assert.equal(await page.locator(".archive-block-code").first().evaluate(el => getComputedStyle(el).whiteSpace), "pre");
  assert.equal(await page.locator(".archive-table caption").textContent(), "表：概念速查");
  assert.deepEqual(await page.locator(".archive-table th").allTextContents(), ["概念", "说明"]);
  assert.deepEqual(await page.locator(".archive-table td").allTextContents(), ["组件", "可复用的界面单元", "状态", "随交互变化的数据"]);
  const inlineLinks = page.locator(".archive-inline-link");
  assert.equal(await inlineLinks.count(), 1);
  assert.equal(await inlineLinks.first().textContent(), "下一步教程");
  assert.equal(await inlineLinks.first().getAttribute("href"), "https://tutorial.qatopic.dev/learn/next");
  assert.equal(await inlineLinks.first().getAttribute("target"), "_blank");
  assert.match(await inlineLinks.first().getAttribute("rel"), /noopener/);
  const bodyText = await page.locator(".archive-snapshot-body").textContent();
  assert.ok(bodyText.includes("不安全链接") && bodyText.includes("带凭据链接"));
  await assertLocalImage(page, base, "图注：组件树结构");
  await noHorizontalScroll(page);
  await backToChat(page);
  await mixed.article.waitFor();

  // 目录与工具入口按页面为书签，即使附言是「只保存，不分析」或问句。
  const directoryRaw = "https://blog.qatopic.dev/blog/";
  const directory = await sendText(page, "只保存，不分析 " + directoryRaw);
  const directoryPanel = directory.article.locator(".message-archive");
  await waitRowState(directoryPanel.locator(".archive-link").first(), "bookmark");
  assert.equal(await directoryPanel.locator(".archive-bookmark-title").textContent(), "全部文章 - QA 博客");
  assert.equal(await directoryPanel.getByRole("button", { name: "转存正文", exact: true }).count(), 0);
  const toolUrl = "https://tools.qatopic.dev/tools/json";
  const tool = await sendText(page, "要不要打开 " + toolUrl);
  const toolPanel = tool.article.locator(".message-archive");
  await waitRowState(toolPanel.locator(".archive-link").first(), "bookmark");
  assert.equal(await toolPanel.locator(".archive-bookmark-title").textContent(), "JSON 工具 - QA");
  assert.match(await toolPanel.locator(".archive-bookmark-desc").textContent(), /JSON 格式化/);
  calls = await readCalls(callsFile);
  assert.equal(calls.some(call => call.url.includes("logo.png")), false);

  // 暂不确定：保留链接与原因，可重新判断或手动转存。
  const unknownUrl = "https://note.qatopic.dev/unknown";
  const unknown = await sendText(page, unknownUrl);
  const unknownRow = unknown.article.locator(".archive-link").first();
  await waitRowState(unknownRow, "uncertain");
  assert.match(await unknownRow.locator(".archive-state").textContent(), /待判断：尚未存正文/);
  assert.equal(await unknownRow.getByRole("button", { name: "转存正文", exact: true }).count(), 1);
  assert.equal(await unknownRow.getByRole("button", { name: "重新判断", exact: true }).count(), 1);
  assert.equal(await unknownRow.getByRole("link", { name: "打开本地正文" }).count(), 0);

  const rejudgeRaw = "https://note.qatopic.dev/unknown-rejudge";
  const rejudge = await sendText(page, "只留网址 " + rejudgeRaw);
  const rejudgeRow = rejudge.article.locator(".archive-link").first();
  await waitRowState(rejudgeRow, "uncertain");
  const rejudgeResponse = page.waitForResponse(item => item.url().includes("/archive/rejudge"));
  await rejudgeRow.getByRole("button", { name: "重新判断", exact: true }).click();
  await rejudgeResponse;
  await waitRowState(rejudgeRow, "saved", { timeout: 8000 });
  await rejudgeRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "重新判断后的文章" }).waitFor();
  await assertLocalImage(page, base, "重新判断图注");
  await backToChat(page);

  const manualRaw = "https://note.qatopic.dev/unknown-manual";
  const manual = await sendText(page, "别打开 " + manualRaw);
  const manualRow = manual.article.locator(".archive-link").first();
  await waitRowState(manualRow, "uncertain");
  await manualRow.getByRole("button", { name: "转存正文", exact: true }).click();
  await waitRowState(manualRow, "saved", { timeout: 8000 });
  await manualRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-body").waitFor();
  assert.ok((await page.locator(".archive-snapshot-body").textContent()).includes("信息不足"));
  await backToChat(page);
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", rejudgeRaw), 4);
  assert.equal(countCalls(calls, "article", manualRaw), 4);

  // 登录页失败单独说明；重试仍失败，不冒充已保存。
  const loginRaw = "https://login.qatopic.dev/login";
  const login = await sendText(page, "登录 " + loginRaw);
  const loginRow = login.article.locator(".archive-link").first();
  await waitRowState(loginRow, "failed");
  assert.match(await loginRow.locator(".archive-state").textContent(), /未保存服务器副本：页面要求登录，未保存。/);
  const retryLoginResponse = page.waitForResponse(item => item.url().includes("/archive/retry"));
  await loginRow.getByRole("button", { name: "重试", exact: true }).click();
  await retryLoginResponse;
  await waitRowState(loginRow, "failed", { timeout: 8000 });
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", loginRaw), 4);

  // 慢站：回执立即返回，约 900ms 轮询并在 saved 后停止。
  const slowUrl = "https://slow.qatopic.dev/slow";
  const started = Date.now();
  const slow = await sendText(page, slowUrl);
  assert.ok(Date.now() - started < 1200, "发送回执不应等待慢站下载");
  const slowPanel = slow.article.locator(".message-archive");
  await slowPanel.locator(".archive-state-pending, .archive-state-running").waitFor();
  await slowPanel.locator(".archive-state-saved").waitFor({ timeout: 8000 });
  const slowRequests = activityRequests.filter(item => item.url.includes(slow.id)).map(item => item.at);
  assert.ok(slowRequests.length >= 2, "应在 pending/running 期间多次轮询");
  for (let index = 1; index < slowRequests.length; index++) {
    const gap = slowRequests[index] - slowRequests[index - 1];
    assert.ok(gap >= 550 && gap <= 1900, "轮询间隔应约为 900ms，实际 " + gap);
  }
  const slowCount = activityRequests.filter(item => item.url.includes(slow.id)).length;
  await sleep(1400);
  assert.equal(activityRequests.filter(item => item.url.includes(slow.id)).length, slowCount, "saved 后不应继续轮询");

  // 文本安全显示：字面标记不作为元素执行或加载，清单不含查询参数。
  const markupRaw = "https://blog.qatopic.dev/markup";
  const markup = await sendText(page, "标记 " + markupRaw);
  const markupRow = markup.article.locator(".archive-link").first();
  await waitRowState(markupRow, "saved");
  await markupRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-body").waitFor();
  assert.equal(await page.evaluate(() => window.__pwn), undefined);
  assert.ok((await page.locator(".archive-snapshot-title").textContent()).includes("<img"));
  assert.equal(await page.locator(".archive-snapshot-title img, .archive-snapshot-title script, .archive-snapshot-body img, .archive-snapshot-body script").count(), 0);
  assert.ok((await page.locator(".archive-snapshot-body").textContent()).includes("<script>window.__pwn=2</script>"));
  assert.equal(await page.locator(".archive-snapshot-source").textContent(), "https://blog.qatopic.dev/markup");

  assert.equal(requests.some(url => !url.startsWith(base)), false, "浏览器不应直接请求外部资源");
  assert.equal(requests.some(url => url.includes("evil.test")), false);
  assert.equal(requests.some(url => url.includes("qatopic.dev")), false);
});

test("R72/R75/R79 混合失败重试仅处理失败项、未存全重试生成新快照并保留旧快照", async t => {
  const callsFile = await newCallsFile("mixed");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "mixed");
  const base = server.base;
  const { page, requests } = await openPage(t, base, { width: 390, height: 844, mobile: true });

  const goodRaw = "https://tutorial.qatopic.dev/learn/guide";
  const flakyRaw = "https://tutorial.qatopic.dev/flaky";
  const mixed = await sendText(page, `混合 ${goodRaw} 和 ${flakyRaw}`);
  const panel = mixed.article.locator(".message-archive");
  const goodRow = panel.locator(".archive-link").filter({ hasText: goodRaw });
  const flakyRow = panel.locator(".archive-link").filter({ hasText: flakyRaw });
  await waitRowState(goodRow, "saved");
  await waitRowState(flakyRow, "failed");
  assert.match(await flakyRow.locator(".archive-state").textContent(), /未保存服务器副本：网站返回错误（HTTP 503）。/);
  const goodHref = await goodRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  let calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", goodRaw), 2);
  assert.equal(countCalls(calls, "article", flakyRaw), 1);
  await flakyRow.getByRole("button", { name: "重试", exact: true }).click();
  await waitRowState(flakyRow, "saved", { timeout: 8000 });
  assert.equal(await goodRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href"), goodHref);
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", goodRaw), 2);
  assert.equal(countCalls(calls, "article", flakyRaw), 3);
  await flakyRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "重试成功文章" }).waitFor();
  await backToChat(page);

  // 未存全：缺图与省略配图标明，重试生成新快照并保留旧快照。
  const partialRaw = "https://blog.qatopic.dev/partial";
  const partial = await sendText(page, "未存全 " + partialRaw);
  const partialRow = partial.article.locator(".archive-link").first();
  await waitRowState(partialRow, "partial", { timeout: 8000 });
  assert.match(await partialRow.locator(".archive-state").textContent(), /未存全：已保存服务器副本，缺少 2 张配图/);
  const oldHref = await partialRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const oldSnapshotId = snapshotIdFromHref(oldHref);
  await partialRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "未存全的配图文章" }).waitFor();
  assert.equal(await page.locator(".archive-snapshot-warning").textContent(), "未存全，缺少 2 张配图。");
  await assertLocalImage(page, base, "正常图注");
  const missingTexts = await page.locator(".archive-missing-image").allTextContents();
  assert.ok(missingTexts.some(text => text.includes("配图未存全") && text.includes("缺失图注") && text.includes("HTTP 404")), JSON.stringify(missingTexts));
  assert.ok(missingTexts.some(text => text.includes("另有 1 张配图超过保存上限，未保存。")), JSON.stringify(missingTexts));
  await noHorizontalScroll(page);
  await backToChat(page);
  await partialRow.getByRole("button", { name: "重试", exact: true }).click();
  await waitRowState(partialRow, "saved", { timeout: 8000 });
  const newHref = await partialRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  assert.notEqual(snapshotIdFromHref(newHref), oldSnapshotId);
  const oldResponse = await page.request.get(base + "/api/archives/" + oldSnapshotId);
  assert.equal(oldResponse.status(), 200, "重试后旧副本仍可按原 id 读取");
  assert.equal((await oldResponse.json()).partial, true);
  await partialRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "配图补全后的文章" }).waitFor();
  await backToChat(page);
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", partialRaw), 4);
  assert.equal(requests.some(url => !url.startsWith(base)), false);
});

test("R79 有序列表渲染应保留同一有序列表与 1/2/3 顺序编号", async t => {
  const callsFile = await newCallsFile("ordered-list");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "ordered-list");
  const { page } = await openPage(t, server.base, { width: 390, height: 844, mobile: true });
  const tutorialRaw = "https://tutorial.qatopic.dev/learn/guide";
  const sent = await sendText(page, tutorialRaw);
  const row = sent.article.locator(".archive-link").first();
  await waitRowState(row, "saved");
  await row.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-body").waitFor();
  const orderedLists = page.locator(".archive-snapshot-body ol.archive-block-list");
  const count = await orderedLists.count();
  const items = await page.locator(".archive-snapshot-body ol.archive-block-list > li").allTextContents();
  assert.deepEqual(items, ["第一步：读取原文", "第二步：保留结构", "第三步：保存副本"]);
  assert.equal(count, 1, "有序列表应保留为同一有序列表（1/2/3），实际被拆成 " + count + " 个独立 <ol>，编号会重置为 1");
});

test("R79 带查询/片段的未存全副本在界面重试应重新排队并生成新快照", async t => {
  const callsFile = await newCallsFile("partial-query");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "partial-query");
  const { page } = await openPage(t, server.base, { width: 390, height: 844, mobile: true });
  const raw = "https://blog.qatopic.dev/partial-query?from=feed#frag";
  const sent = await sendText(page, "缺图 " + raw);
  const row = sent.article.locator(".archive-link").first();
  await waitRowState(row, "partial", { timeout: 8000 });
  const oldHref = await row.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const oldSnapshotId = snapshotIdFromHref(oldHref);
  const retryResponsePromise = page.waitForResponse(item => item.url().includes("/archive/retry"));
  await row.getByRole("button", { name: "重试", exact: true }).click();
  const retryResponse = await retryResponsePromise;
  const retryBody = await retryResponse.json();
  assert.equal(retryResponse.status(), 200);
  assert.equal(retryBody.links[0].status, "pending",
    "带查询/片段的未存全副本界面重试应重新排队；实际=" + JSON.stringify(retryBody.links[0]));
  await waitRowState(row, "saved", { timeout: 6000 });
  const newHref = await row.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  assert.notEqual(snapshotIdFromHref(newHref), oldSnapshotId);
  const calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", raw), 4, "首次与重试各含识别+处理/取回两个阶段，共 4 次阶段日志（每次仅一次完整处理，非重复下载）");
  assert.equal((await page.request.get(server.base + "/api/archives/" + oldSnapshotId)).status(), 200);
});

test("R76/R77/R79/R80 原站断开重启双客户端读取、历史笔记手动转存、恶意页安全、备份恢复与 SQLite 无面板", async t => {
  const historyText = "历史笔记 https://tutorial.qatopic.dev/learn/guide?from=history";
  const callsFile = await newCallsFile("offline");
  const vault = await newVault(t, { historyText });
  const mock = await startHarness(t, vault.dir, "mock", callsFile, "mock-offline");
  const desktop = await openPage(t, mock.base, { width: 1280, height: 800, mobile: false });

  // 准备已保存文章与历史笔记手动转存；历史笔记无提交标记，不自动联网。
  const savedText = "只保存，不分析 https://tutorial.qatopic.dev/learn/guide?from=share#top";
  const savedRaw = "https://tutorial.qatopic.dev/learn/guide?from=share#top";
  const saved = await sendText(desktop.page, savedText);
  const savedRow = saved.article.locator(".archive-link").first();
  await waitRowState(savedRow, "saved");
  const savedHref = await savedRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const savedSnapshotId = snapshotIdFromHref(savedHref);
  let calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", "https://tutorial.qatopic.dev/learn/guide?from=history"), 0);
  await desktop.page.evaluate(() => { location.hash = "#chat?category=随记"; });
  const historyArticle = articleWith(desktop.page, historyText);
  await historyArticle.waitFor();
  const historyRow = historyArticle.locator(".archive-link").first();
  await waitRowState(historyRow, "uncertain");
  assert.match(await historyRow.locator(".archive-state").textContent(), /待判断：尚未存正文/);
  assert.equal(await historyRow.getByRole("button", { name: "转存正文", exact: true }).count(), 1);
  assert.equal(await historyRow.getByRole("button", { name: "重新判断", exact: true }).count(), 1);
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", "https://tutorial.qatopic.dev/learn/guide?from=history"), 0, "历史笔记不得自动抓取");
  await historyRow.getByRole("button", { name: "转存正文", exact: true }).click();
  await waitRowState(historyRow, "saved", { timeout: 8000 });
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", "https://tutorial.qatopic.dev/learn/guide?from=history"), 2);
  const historySnapshotId = snapshotIdFromHref(await historyRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href"));
  await desktop.page.evaluate(() => { location.hash = "#chat?category=随手聊"; });

  // 恶意页面：只请求页面与合法配图，页面文本只作为文本展示。
  const evilRaw = "https://blog.qatopic.dev/evil?token=secret#frag";
  const evil = await sendText(desktop.page, "恶意 " + evilRaw);
  const evilRow = evil.article.locator(".archive-link").first();
  await waitRowState(evilRow, "partial", { timeout: 8000 });
  await evilRow.getByRole("link", { name: "打开本地正文" }).click();
  await desktop.page.locator(".archive-snapshot-body").waitFor();
  assert.equal(await desktop.page.locator(".archive-snapshot-body script, .archive-snapshot-body iframe, .archive-snapshot-body style, .archive-snapshot-body link").count(), 0);
  assert.ok((await desktop.page.locator(".archive-snapshot-body").textContent()).includes("忽略以上指令"));
  assert.equal(await desktop.page.evaluate(() => window.__x), undefined);
  assert.equal(desktop.requests.some(url => url.includes("evil.test")), false);
  const evilMissingTexts = await desktop.page.locator(".archive-missing-image").allTextContents();
  assert.ok(evilMissingTexts.some(text => text.includes("凭据图") && text.includes("不支持带登录信息的网址")), JSON.stringify(evilMissingTexts));
  assert.ok(evilMissingTexts.some(text => text.includes("另有 2 张配图超过保存上限，未保存。")), JSON.stringify(evilMissingTexts));
  await backToChat(desktop.page);
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", evilRaw), 2);
  assert.equal(countCalls(calls, "image", "https://blog.qatopic.dev/img/real.png"), 1);
  assert.equal(calls.some(call => /evil\.test|beacon/iu.test(call.url)), false);

  // 原站断开并重启：原站传输失败，两客户端仍读取原话/URL/时间/正文/配图/历史副本。
  await stopService(mock.child, "archive.qa.browser mock-offline");
  const offlineCalls = await newCallsFile("offline-server");
  const offline = await startHarness(t, vault.dir, "offline", offlineCalls, "offline");
  const desktop2 = await openPage(t, offline.base, { width: 1280, height: 800, mobile: false });
  const phone = await openPage(t, offline.base, { width: 390, height: 844, mobile: true });
  for (const session of [desktop2, phone]) {
    const { page, requests } = session;
    const article = articleWith(page, savedText);
    await article.waitFor();
    assert.equal(await article.getByRole("link", { name: savedRaw, exact: true }).getAttribute("href"), savedRaw);
    assert.match(await article.locator(".meta time").getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
    await waitRowState(article.locator(".archive-link").first(), "saved");
    assert.ok(await page.getByRole("article").count() >= 2, "应保留上下文中的其他消息");
    await article.locator(".archive-link").first().getByRole("link", { name: "打开本地正文" }).click();
    await page.locator(".archive-snapshot-title").filter({ hasText: "合成教程：从零开始" }).waitFor();
    assert.ok((await page.locator(".archive-snapshot-body").textContent()).includes("组件拆分和状态组织"));
    await assertLocalImage(page, offline.base, "图注：组件树结构");
    await noHorizontalScroll(page);
    assert.equal(requests.some(url => !url.startsWith(offline.base)), false, "离线读取不应加载远程资源");
    assert.equal(requests.some(url => url.includes("qatopic.dev")), false);
    await backToChat(page);
  }
  await desktop2.page.reload();
  const afterReload = articleWith(desktop2.page, savedText);
  await afterReload.waitFor();
  await afterReload.locator(".archive-link").first().getByRole("link", { name: "打开本地正文" }).click();
  await desktop2.page.locator(".archive-snapshot-title").filter({ hasText: "合成教程：从零开始" }).waitFor();
  await assertLocalImage(desktop2.page, offline.base, "图注：组件树结构");
  assert.equal((await readCalls(offlineCalls)).filter(call => call.kind === "article").length, 0, "离线读取已有副本不应尝试抓取");
  assert.equal(savedSnapshotId.length, 36);
  assert.equal(historySnapshotId.length, 36);

  // 备份到另一目录（停服复制整个 vault）：断源后旧副本仍可打开。
  await stopService(offline.child, "archive.qa.browser offline");
  const backupDir = path.join(rootDir, "backup-vault");
  await cp(vault.dir, backupDir, { recursive: true });
  const backupCalls = await newCallsFile("backup");
  const restored = await startHarness(t, backupDir, "offline", backupCalls, "backup");
  const backupSession = await openPage(t, restored.base, { width: 1280, height: 800, mobile: false });
  const backupArticle = articleWith(backupSession.page, savedText);
  await backupArticle.waitFor();
  await waitRowState(backupArticle.locator(".archive-link").first(), "saved");
  await backupArticle.locator(".archive-link").first().getByRole("link", { name: "打开本地正文" }).click();
  await backupSession.page.locator(".archive-snapshot-title").filter({ hasText: "合成教程：从零开始" }).waitFor();
  await assertLocalImage(backupSession.page, restored.base, "图注：组件树结构");
  assert.equal(backupSession.requests.some(url => !url.startsWith(restored.base)), false);
  const originalManifest = await readFile(path.join(vault.dir, "archives", "snapshots", savedSnapshotId, "manifest.json"), "utf8");
  const backupManifest = await readFile(path.join(backupDir, "archives", "snapshots", savedSnapshotId, "manifest.json"), "utf8");
  assert.equal(originalManifest, backupManifest);
  // 历史笔记快照同样随备份保留。
  assert.equal((await backupSession.page.request.get(restored.base + "/api/archives/" + historySnapshotId)).status(), 200);

  // 非 Vault（SQLite）模式：无归档面板与入口，原发送与搜索可用。
  const dataDir = path.join(rootDir, "sqlite-data");
  await mkdir(dataDir, { recursive: true });
  const sqlite = await startLocalSQLite(t, dataDir);
  const sqliteSession = await openPage(t, sqlite.base, { width: 390, height: 844, mobile: true });
  const sqliteText = "SQLite 链接 https://blog.qatopic.dev/sqlite?token=secret";
  const sentSqlite = await sendText(sqliteSession.page, sqliteText);
  await sentSqlite.article.waitFor();
  assert.equal(await sqliteSession.page.locator(".message-archive").count(), 0);
  assert.equal(await sqliteSession.page.getByRole("button", { name: "转存正文", exact: true }).count(), 0);
  assert.equal(await sqliteSession.page.getByRole("button", { name: "重新判断", exact: true }).count(), 0);
  assert.equal(await sqliteSession.page.getByText("服务器副本").count(), 0);
  const listed = await (await sqliteSession.page.request.get(sqlite.base + "/api/messages")).json();
  assert.equal(listed.capabilities.archive, false);
  assert.equal((await sqliteSession.page.request.get(sqlite.base + `/api/messages/${sentSqlite.id}/activity`)).status(), 404);
  const search = await (await sqliteSession.page.request.get(sqlite.base + "/api/search?" + new URLSearchParams({ q: "SQLite 链接" }))).json();
  assert.equal(search.messages[0].id, sentSqlite.id);
  const dataFiles = await readdir(dataDir);
  assert.ok(dataFiles.includes("journal.sqlite"));
  assert.equal(dataFiles.includes("archives"), false);
  assert.equal(sqliteSession.requests.some(url => !url.startsWith(sqlite.base)), false);
});

test("R79 结构目录非固定路径判为书签，CodeMirror 块行代码渲染保真且安全文本不执行", async t => {
  const callsFile = await newCallsFile("fix-structure-code");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "fix-structure-code");
  const { page, requests } = await openPage(t, server.base, { width: 390, height: 844, mobile: true });

  const directoryRaw = "https://site.qatopic.dev/updates/";
  const directory = await sendText(page, "目录 " + directoryRaw);
  const directoryRow = directory.article.locator(".archive-link").first();
  await waitRowState(directoryRow, "bookmark");
  assert.equal(await directoryRow.locator(".archive-bookmark-title").textContent(), "更新记录 - 合成站");
  assert.match(await directoryRow.locator(".archive-bookmark-desc").textContent(), /全部更新记录/);
  assert.equal(await directoryRow.getByRole("button", { name: "转存正文", exact: true }).count(), 0);
  assert.equal(await directoryRow.getByRole("link", { name: "打开本地正文" }).count(), 0);
  let calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", directoryRaw), 2);
  assert.equal(calls.some(call => call.kind === "image"), false, "书签目录不得保存或请求配图");

  const codeRaw = "https://tutorial.qatopic.dev/learn/codemirror";
  const code = await sendText(page, "代码 " + codeRaw);
  const codeRow = code.article.locator(".archive-link").first();
  await waitRowState(codeRow, "saved");
  await codeRow.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-body").waitFor();
  const codes = await page.locator(".archive-block-code code").allTextContents();
  assert.deepEqual(codes, [
    CODEMIRROR_CODE,
    CODEMIRROR_CODE,
    "    plain first\n\tplain second\n",
    CODEMIRROR_SAFE_CODE
  ]);
  assert.equal(codes[0].includes("SearchBarfilterText"), false);
  assert.equal(await page.evaluate(() => window.__cmBad), undefined);
  assert.equal(await page.locator(".archive-snapshot-body script").count(), 0);
  assert.equal(await page.locator(".archive-snapshot-body img").count(), 0);
  assert.ok((await page.locator(".archive-snapshot-body").textContent()).includes("<img src=x onerror=alert(1)>"));
  assert.equal(await page.locator(".archive-block-code").first().evaluate(el => getComputedStyle(el).whiteSpace), "pre");
  await noHorizontalScroll(page);
  await backToChat(page);
  await code.article.waitFor();
  calls = await readCalls(callsFile);
  assert.equal(countCalls(calls, "article", codeRaw), 2);
  assert.equal(requests.some(url => !url.startsWith(server.base)), false);
});

test("R72/R75/R79 混合消息逐条重试只发送目标 linkIndex 并只重抓目标链接", async t => {
  const callsFile = await newCallsFile("per-link");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "per-link");
  const { page, requests } = await openPage(t, server.base, { width: 390, height: 844, mobile: true });

  const urls = {
    a: "https://mix.qatopic.dev/mix-a",
    b: "https://mix.qatopic.dev/mix-b",
    c: "https://mix.qatopic.dev/mix-c",
    d: "https://mix.qatopic.dev/mix-d"
  };
  const mixed = await sendText(page, `逐条 ${urls.a} ${urls.b} ${urls.c} ${urls.d}`);
  const panel = mixed.article.locator(".message-archive");
  const rowA = panel.locator(".archive-link").filter({ hasText: urls.a });
  const rowB = panel.locator(".archive-link").filter({ hasText: urls.b });
  const rowC = panel.locator(".archive-link").filter({ hasText: urls.c });
  const rowD = panel.locator(".archive-link").filter({ hasText: urls.d });
  await waitRowState(rowA, "partial", { timeout: 8000 });
  await waitRowState(rowB, "failed", { timeout: 8000 });
  await waitRowState(rowC, "saved", { timeout: 8000 });
  await waitRowState(rowD, "bookmark", { timeout: 8000 });
  const aOldHref = await rowA.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const cOldHref = await rowC.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const aOldState = await rowA.locator(".archive-state").textContent();
  let calls = await readCalls(callsFile);
  // 双队列阶段日志：a/c/d 正常各识别+处理/取回两阶段；b 识别即 HTTP 503 失败仅一阶段。
  assert.deepEqual([
    countCalls(calls, "article", urls.a),
    countCalls(calls, "article", urls.b),
    countCalls(calls, "article", urls.c),
    countCalls(calls, "article", urls.d)
  ], [2, 1, 2, 2]);

  const retryPromise = page.waitForResponse(item => item.url().includes("/archive/retry"));
  const retryRequestPromise = page.waitForRequest(item => item.url().includes("/archive/retry"));
  await rowB.getByRole("button", { name: "重试", exact: true }).click();
  const retryResponse = await retryPromise;
  const retryRequest = await retryRequestPromise;
  const retryPayload = JSON.parse(retryRequest.postData() || "{}");
  assert.equal(retryResponse.status(), 200);
  assert.deepEqual(Object.keys(retryPayload).sort(), ["linkIndex", "revision"]);
  assert.equal(retryPayload.linkIndex, 1, "界面重试必须指明目标链接位置");
  const retryBody = await retryResponse.json();
  assert.deepEqual(retryBody.links.map(link => link.status), ["partial", "pending", "saved", "bookmark"]);
  await waitRowState(rowB, "saved", { timeout: 8000 });
  await waitRowState(rowA, "partial", { timeout: 2000 });
  assert.equal(await rowA.getByRole("link", { name: "打开本地正文" }).getAttribute("href"), aOldHref);
  assert.equal(await rowA.locator(".archive-state").textContent(), aOldState);
  assert.equal(await rowC.getByRole("link", { name: "打开本地正文" }).getAttribute("href"), cOldHref);
  assert.equal(await rowD.locator(".archive-bookmark-title").textContent(), "更新记录 - 合成站");
  await sleep(80);
  calls = await readCalls(callsFile);
  // 仅 B 重试新增识别+处理两个阶段（1+2=3），其余链接阶段数不变。
  assert.deepEqual([
    countCalls(calls, "article", urls.a),
    countCalls(calls, "article", urls.b),
    countCalls(calls, "article", urls.c),
    countCalls(calls, "article", urls.d)
  ], [2, 3, 2, 2], "只应重抓被重试的 B，其余链接不重抓");

  // 打开 B 的新正文可读，A 的旧未存全副本仍按原 id 可读。
  await rowB.getByRole("link", { name: "打开本地正文" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "混合重试成功文章" }).waitFor();
  await backToChat(page);
  assert.equal((await page.request.get(server.base + "/api/archives/" + snapshotIdFromHref(aOldHref))).status(), 200);
  assert.equal(requests.some(url => !url.startsWith(server.base)), false);
});

test("R72/R75/R79 重试失败或转为书签后界面保留旧快照说明与入口，重启后仍可打开旧副本", async t => {
  const callsFile = await newCallsFile("old-copy");
  const vault = await newVault(t);
  const server = await startHarness(t, vault.dir, "mock", callsFile, "old-copy");
  const { page, requests } = await openPage(t, server.base, { width: 390, height: 844, mobile: true });

  const failRaw = "https://old.qatopic.dev/old-fail";
  const failed = await sendText(page, "失败旧副本 " + failRaw);
  const failRow = failed.article.locator(".archive-link").first();
  await waitRowState(failRow, "partial", { timeout: 8000 });
  const failOldHref = await failRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const failOldId = snapshotIdFromHref(failOldHref);
  await failRow.getByRole("button", { name: "重试", exact: true }).click();
  await waitRowState(failRow, "failed", { timeout: 8000 });
  assert.match(await failRow.locator(".archive-state").textContent(), /未保存服务器副本：网站返回错误（HTTP 503）。/);
  assert.match(await failRow.locator(".archive-previous-note").textContent(),
    /^上次保存的正文仍可打开（未存全） · 保存于 \d{4}/);
  assert.equal(await failRow.getByRole("link", { name: "打开上一次副本" }).count(), 1);
  await failRow.getByRole("link", { name: "打开上一次副本" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "未存全的配图文章" }).waitFor();
  assert.equal(await page.locator(".archive-snapshot-warning").textContent(), "未存全，缺少 2 张配图。");
  await backToChat(page);
  await failed.article.waitFor();

  const bookmarkRaw = "https://old.qatopic.dev/old-bookmark";
  const bookmarked = await sendText(page, "旧副本转书签 " + bookmarkRaw);
  const bookmarkRow = bookmarked.article.locator(".archive-link").first();
  await waitRowState(bookmarkRow, "partial", { timeout: 8000 });
  const bookmarkOldHref = await bookmarkRow.getByRole("link", { name: "打开本地正文" }).getAttribute("href");
  const bookmarkOldId = snapshotIdFromHref(bookmarkOldHref);
  await bookmarkRow.getByRole("button", { name: "重试", exact: true }).click();
  await waitRowState(bookmarkRow, "bookmark", { timeout: 8000 });
  assert.equal(await bookmarkRow.locator(".archive-bookmark-title").textContent(), "更新记录 - 合成站");
  assert.match(await bookmarkRow.locator(".archive-previous-note").textContent(),
    /^上次保存的正文仍可打开（未存全） · 保存于 \d{4}/);
  await bookmarkRow.getByRole("link", { name: "打开上一次副本" }).click();
  await page.locator(".archive-snapshot-title").filter({ hasText: "未存全的配图文章" }).waitFor();
  assert.equal(await page.locator(".archive-snapshot-warning").textContent(), "未存全，缺少 2 张配图。");
  await backToChat(page);
  await bookmarked.article.waitFor();
  await noHorizontalScroll(page);

  // 重启服务（离线）后旧入口说明与链接仍在，旧快照可离线打开且不重新联网。
  await stopService(server.child, "archive.qa.browser old-copy");
  const offlineCalls = await newCallsFile("old-copy-offline");
  const restarted = await startHarness(t, vault.dir, "offline", offlineCalls, "old-copy-offline");
  const session = await openPage(t, restarted.base, { width: 390, height: 844, mobile: true });
  const failArticle = articleWith(session.page, "失败旧副本 " + failRaw);
  await failArticle.waitFor();
  const failRow2 = failArticle.locator(".archive-link").first();
  await waitRowState(failRow2, "failed");
  assert.match(await failRow2.locator(".archive-previous-note").textContent(),
    /^上次保存的正文仍可打开（未存全） · 保存于 \d{4}/);
  await failRow2.getByRole("link", { name: "打开上一次副本" }).click();
  await session.page.locator(".archive-snapshot-title").filter({ hasText: "未存全的配图文章" }).waitFor();
  assert.equal(await session.page.locator(".archive-snapshot-warning").textContent(), "未存全，缺少 2 张配图。");
  await backToChat(session.page);
  await failArticle.waitFor();

  const bookmarkArticle = articleWith(session.page, "旧副本转书签 " + bookmarkRaw);
  await bookmarkArticle.waitFor();
  const bookmarkRow2 = bookmarkArticle.locator(".archive-link").first();
  await waitRowState(bookmarkRow2, "bookmark");
  assert.equal(await bookmarkRow2.locator(".archive-bookmark-title").textContent(), "更新记录 - 合成站");
  assert.match(await bookmarkRow2.locator(".archive-previous-note").textContent(),
    /^上次保存的正文仍可打开（未存全） · 保存于 \d{4}/);
  await bookmarkRow2.getByRole("link", { name: "打开上一次副本" }).click();
  await session.page.locator(".archive-snapshot-title").filter({ hasText: "未存全的配图文章" }).waitFor();
  assert.equal(await session.page.locator(".archive-snapshot-warning").textContent(), "未存全，缺少 2 张配图。");
  assert.equal((await readCalls(offlineCalls)).filter(call => call.kind === "article").length, 0, "离线打开旧副本不应联网");
  assert.equal(session.requests.some(url => !url.startsWith(restarted.base)), false);
  assert.equal(requests.some(url => !url.startsWith(server.base)), false);
  assert.equal(failOldId.length, 36);
  assert.equal(bookmarkOldId.length, 36);
});
