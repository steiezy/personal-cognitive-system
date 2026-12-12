const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");

// 第七阶段浏览器验收：R34 创建与找回、R35 反向查看、R36 修订与追溯、
// R37 重启持久性与冲突保留输入；另验 SQLite 模式隐藏入口。
const project = path.resolve(__dirname, "..");
const image = {
  name: "结论原图.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGN412UHRAwQCgAytgbZMlS/zQAAAABJRU5ErkJggg==",
    "base64"
  ),
};

let browser, server, vault, url;

function waitForUrl(child, stderrRef) {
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

async function startJournal(overrides) {
  const env = { ...process.env, ...overrides, PORT: "0" };
  delete env.JOURNAL_DATA;
  delete env.JOURNAL_VAULT;
  Object.assign(env, overrides);
  const child = spawn(process.execPath, ["local.mjs"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  return { child, base: await waitForUrl(child, { value: "" }) };
}

async function stopJournal(target) {
  if (!target?.child?.pid || target.child.exitCode !== null || target.child.signalCode !== null) return;
  const closed = once(target.child, "close");
  target.child.kill();
  await closed;
}

before(async () => {
  vault = await mkdtemp(path.join(tmpdir(), "shiji-conclusions-browser-"));
  server = await startJournal({ JOURNAL_VAULT: vault });
  url = server.base;
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    await stopJournal(server);
    if (vault) await rm(vault, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function mobilePage(t, target = url) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(target);
  assert.equal(response?.status(), 200);
  return page;
}

function messageWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function apiMessage(target, text, category, images = []) {
  const body = new FormData();
  body.set("id", crypto.randomUUID());
  body.set("text", text);
  body.set("category", category);
  for (const photo of images) {
    body.append("images", new Blob([photo.buffer], { type: photo.mimeType }), photo.name);
  }
  const response = await fetch(target + "/api/messages", { method: "POST", body });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload.message;
}

async function apiConclusion(target, { conclusionId = crypto.randomUUID(), revisionId = crypto.randomUUID(), baseVersion, text, sourceIds }) {
  const response = await fetch(target + "/api/conclusions/" + conclusionId + "/revisions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revisionId, baseVersion, text, sourceIds }),
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload.version;
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

test("R34 从聊天选两条、搜索补选一条，保存后回到三条原话与带图来源；SQLite 隐藏入口", async t => {
  const firstText = "依据一：复盘时看到单局输赢影响判断。";
  const secondText = "依据二：连续记录里出现过同样模式。";
  const thirdText = "依据三：搜索补选的反例。";
  const first = await apiMessage(url, firstText, "随手聊", [image]);
  const second = await apiMessage(url, secondText, "随手聊");
  const third = await apiMessage(url, thirdText, "复盘");

  const page = await mobilePage(t);
  await messageWith(page, firstText).waitFor();
  await messageWith(page, firstText).getByRole("button", { name: "选为依据" }).tap();
  await messageWith(page, secondText).getByRole("button", { name: "选为依据" }).tap();
  await page.locator("#selection-tray").waitFor({ state: "visible" });
  assert.equal(await page.locator("#selection-count").textContent(), "已选 2 条依据");

  await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
  await page.getByRole("searchbox", { name: "搜索聊天" }).fill("搜索补选的反例");
  await page.getByRole("button", { name: "查找" }).tap();
  await messageWith(page, thirdText).getByRole("button", { name: "选为依据" }).tap();
  assert.equal(await page.locator("#selection-count").textContent(), "已选 3 条依据");
  assert.equal(await page.locator("#selection-previews > li").count(), 3);

  // 从托盘移除一条预览，数量与再次进入聊天后的按钮状态同步；重新选回。
  await page.locator(".selection-preview").filter({ hasText: secondText }).getByRole("button").tap();
  assert.equal(await page.locator("#selection-count").textContent(), "已选 2 条依据");
  assert.equal(await page.locator("#selection-previews > li").count(), 2);
  await page.getByRole("navigation").getByRole("link", { name: "随手聊" }).tap();
  const secondToggle = messageWith(page, secondText).getByRole("button", { name: "选为依据" });
  await secondToggle.waitFor();
  await secondToggle.tap();
  assert.equal(await page.locator("#selection-count").textContent(), "已选 3 条依据");

  await page.getByRole("link", { name: "整理结论" }).tap();
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  assert.equal(await page.locator(".editor-source").count(), 3);
  const conclusionText = "我容易用单局输赢评价决策。";
  await judgment.fill(conclusionText);
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
  assert.equal(await page.locator(".conclusion-source").count(), 3);
  assert.match(await page.locator(".conclusion-meta").textContent(), /版本 1/);
  await noHorizontalScroll(page);

  // 带图来源打开原图，字节与原上传一致。
  const imageSource = page.locator(".conclusion-source").filter({ hasText: firstText });
  await imageSource.getByRole("img").tap();
  const fullPhoto = page.locator("#full-photo");
  await fullPhoto.waitFor({ state: "visible" });
  const src = await fullPhoto.getAttribute("src");
  const photoResponse = await page.request.get(new URL(src, page.url()).href);
  assert.deepEqual(await photoResponse.body(), image.buffer);
  await page.getByRole("button", { name: "关闭照片" }).tap();

  // 刷新后仍可打开，并从列表再次进入。
  await page.reload();
  await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
  await page.getByRole("navigation").getByRole("link", { name: "结论" }).tap();
  const row = page.locator(".conclusion-row").filter({ hasText: conclusionText });
  await row.waitFor();
  assert.match(await row.textContent(), /3 条依据/);
  await row.tap();
  await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();

  // 三条依据分别定位回原话，再返回这条结论。
  for (const text of [firstText, secondText, thirdText]) {
    const source = page.locator(".conclusion-source").filter({ hasText: text });
    await source.getByRole("link", { name: "定位到这条消息" }).tap();
    const located = messageWith(page, text);
    await located.getByText("已定位", { exact: true }).waitFor();
    await page.getByRole("link", { name: "返回结论" }).tap();
    await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
  }

  // SQLite 模式：结论入口隐藏，原有记录可读。
  const data = await mkdtemp(path.join(tmpdir(), "shiji-conclusions-sqlite-"));
  const sqlite = await startJournal({ JOURNAL_DATA: data });
  t.after(async () => {
    await stopJournal(sqlite);
    await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const legacyText = "SQLite 模式的原有记录仍可读。";
  await apiMessage(sqlite.base, legacyText, "随手聊");
  const sqlitePage = await mobilePage(t, sqlite.base);
  await messageWith(sqlitePage, legacyText).waitFor();
  assert.equal(await sqlitePage.getByRole("navigation").getByRole("link", { name: "结论" }).count(), 0);
  const capabilities = await (await sqlitePage.request.get(sqlite.base + "/api/messages")).json();
  assert.equal(capabilities.capabilities?.conclusions, false);
});

test("R35 同一来源显示两条结论，无关记录不显示反向入口", async t => {
  const sharedText = "共同来源：这条被两条结论引用。";
  const leftText = "第一条结论的补充依据。";
  const rightText = "第二条结论的补充依据。";
  const unrelatedText = "无关记录：没有结论引用。";
  const shared = await apiMessage(url, sharedText, "随手聊");
  const left = await apiMessage(url, leftText, "随手聊");
  const right = await apiMessage(url, rightText, "随手聊");
  await apiMessage(url, unrelatedText, "随手聊");
  const firstText = "第一条判断：关注长期。";
  const secondText = "第二条判断：关注过程。";
  await apiConclusion(url, {
    baseVersion: 0, text: firstText, sourceIds: [shared.id, left.id],
  });
  await apiConclusion(url, {
    baseVersion: 0, text: secondText, sourceIds: [shared.id, right.id],
  });

  const page = await mobilePage(t);
  const sharedArticle = messageWith(page, sharedText);
  await sharedArticle.waitFor();
  const panel = sharedArticle.locator(".conclusion-references");
  await panel.waitFor();
  assert.equal(await panel.getByRole("link").count(), 2);
  assert.match(await panel.textContent(), new RegExp(firstText));
  assert.match(await panel.textContent(), new RegExp(secondText));
  assert.equal(await messageWith(page, unrelatedText).locator(".conclusion-references").count(), 0);

  await panel.getByRole("link").filter({ hasText: firstText }).tap();
  await page.locator(".conclusion-text").filter({ hasText: firstText }).waitFor();
  await noHorizontalScroll(page);
});

test("R36 修订时移除旧依据并加入新反例，旧版保留原判断与三条来源", async t => {
  const aText = "修订依据甲。";
  const bText = "修订依据乙。";
  const cText = "修订依据丙。";
  const dText = "第四条反例。";
  const a = await apiMessage(url, aText, "修订");
  const b = await apiMessage(url, bText, "修订");
  const c = await apiMessage(url, cText, "修订");
  const d = await apiMessage(url, dText, "修订");
  const conclusionId = crypto.randomUUID();
  const originalText = "原来的判断：依据甲乙丙。";
  await apiConclusion(url, {
    conclusionId, revisionId: conclusionId, baseVersion: 0,
    text: originalText, sourceIds: [a.id, b.id, c.id],
  });

  const page = await mobilePage(t, url + "/#conclusion?id=" + conclusionId);
  await page.locator(".conclusion-text").filter({ hasText: originalText }).waitFor();
  await page.getByRole("link", { name: "修订这条结论" }).tap();
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  assert.equal(await judgment.inputValue(), originalText);
  assert.equal(await page.locator(".editor-source").count(), 3);

  await page.locator(".editor-source").filter({ hasText: bText })
    .getByRole("button", { name: /^移除依据/ }).tap();
  await page.getByRole("button", { name: "添加依据" }).tap();
  const dialog = page.locator("#source-dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("checkbox", { name: dText }).check();
  await page.getByRole("button", { name: "使用这些依据" }).tap();
  assert.equal(await page.locator(".editor-source").count(), 3);

  const revisedText = "修正后的判断：依据甲丙与第四条反例。";
  await judgment.fill(revisedText);
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: revisedText }).waitFor();
  const sourcesText = await page.locator(".conclusion-sources").textContent();
  assert.match(sourcesText, new RegExp(aText));
  assert.match(sourcesText, new RegExp(cText));
  assert.match(sourcesText, new RegExp(dText));
  assert.doesNotMatch(sourcesText, new RegExp(bText));
  assert.equal(await page.locator(".conclusion-source").count(), 3);

  await page.getByRole("link", { name: /^版本 1 · / }).tap();
  await page.getByText("旧版本", { exact: true }).waitFor();
  assert.equal(await page.locator(".conclusion-text").textContent(), originalText);
  const oldSources = await page.locator(".conclusion-sources").textContent();
  assert.match(oldSources, new RegExp(aText));
  assert.match(oldSources, new RegExp(bText));
  assert.match(oldSources, new RegExp(cText));
  assert.equal(await page.locator(".conclusion-source").count(), 3);
  await page.getByRole("link", { name: "回到当前版本" }).waitFor();
  await noHorizontalScroll(page);
});

test("R37 重启后可读当前版与历史版，另一端修订后冲突保留输入", async t => {
  const aText = "重启依据甲。";
  const bText = "重启依据乙。";
  const cText = "重启依据丙。";
  const a = await apiMessage(url, aText, "重启");
  const b = await apiMessage(url, bText, "重启");
  const c = await apiMessage(url, cText, "重启");
  const conclusionId = crypto.randomUUID();
  const firstText = "重启前的第一版。";
  await apiConclusion(url, {
    conclusionId, revisionId: conclusionId, baseVersion: 0,
    text: firstText, sourceIds: [a.id, b.id, c.id],
  });
  const secondText = "重启前的第二版。";
  await apiConclusion(url, {
    conclusionId, baseVersion: 1, text: secondText, sourceIds: [b.id, c.id],
  });

  await stopJournal(server);
  server = await startJournal({ JOURNAL_VAULT: vault });
  url = server.base;

  const page = await mobilePage(t, url + "/#conclusion?id=" + conclusionId);
  await page.locator(".conclusion-text").filter({ hasText: secondText }).waitFor();
  await page.getByRole("link", { name: /^版本 1 · / }).waitFor();
  assert.equal(await page.locator(".conclusion-version-list li").count(), 2);

  await page.getByRole("link", { name: "修订这条结论" }).tap();
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  assert.equal(await judgment.inputValue(), secondText);

  // 另一端基于同一版本先保存，当前编辑器提交时基准版本已过期。
  const otherText = "另一端的更新：更看重长期。";
  await apiConclusion(url, {
    conclusionId, baseVersion: 2, text: otherText, sourceIds: [a.id, b.id],
  });
  const typedText = "本端修改：保留这段输入。";
  await judgment.fill(typedText);
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-status")
    .filter({ hasText: "这条结论已有更新，请打开最新版后再修订。" }).waitFor();
  assert.equal(await judgment.inputValue(), typedText);
  const latest = page.getByRole("link", { name: "打开最新版" });
  await latest.waitFor();
  await latest.tap();
  await page.locator(".conclusion-text").filter({ hasText: otherText }).waitFor();
  assert.match(await page.locator(".conclusion-meta").textContent(), /版本 3/);
  await noHorizontalScroll(page);
});
