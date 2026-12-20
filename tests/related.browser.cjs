const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 第二轮「相关旧记录」浏览器验收：R12 建议、R13 回看原文、R14 接受或忽略（手机宽度）。
const project = path.resolve(__dirname, "..");
const photo = {
  name: "旧图.png",
  mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGN412UHRAwQCgAytgbZMlS/zQAAAABJRU5ErkJggg==", "base64"),
};

let browser;

before(async () => {
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  await browser?.close();
});

async function withJournal(t) {
  const data = await mkdtemp(path.join(tmpdir(), "shiji-related-"));
  const child = spawn(process.execPath, ["local.mjs"], {
    cwd: project,
    env: createServiceEnv({ JOURNAL_DATA: data, PORT: "0" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once("close", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await require("./helpers/trace-shutdown.cjs")(child, closed, browser);
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  });
  const base = await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error("Journal failed to start.\n" + stderr)), 10000);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      const match = stdout.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); reject(new Error("Journal exited with status " + code + ".\n" + stderr)); });
  });
  return base;
}

async function mobilePage(t, base) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(base);
  assert.equal(response?.status(), 200);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  return page;
}

function composer(page) {
  return page.getByRole("textbox", { name: "消息内容" });
}

function sendButton(page) {
  return page.getByRole("button", { name: "发送", exact: true });
}

function messageWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function chooseCategory(page, name) {
  await page.locator("#choose-category").tap();
  await page.getByRole("textbox", { name: "已有大类或新名称" }).fill(name);
  await page.getByRole("button", { name: "使用这个大类" }).tap();
}

async function attach(page, files) {
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "添加照片" }).tap(),
  ]);
  await picker.setFiles(files);
}

async function send(page, text) {
  await composer(page).fill(text);
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    sendButton(page).tap(),
  ]);
  assert.ok(response.ok(), await response.text());
  await messageWith(page, text).waitFor();
}

async function goCategory(page, name) {
  await page.evaluate(category => { location.hash = "#chat?category=" + encodeURIComponent(category); }, name);
  await page.getByRole("heading", { name, exact: true }).waitFor();
}

async function idsByText(page) {
  const response = await page.request.get(new URL("/api/messages", page.url()).href);
  assert.ok(response.ok());
  const { messages } = await response.json();
  return new Map(messages.map(message => [message.text, message.id]));
}

test("R12 建议出现时最多一条，并写清两条原文共有的线索；无关时不出建议", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);

  await chooseCategory(page, "牌局");
  await send(page, "打牌时寻找输小赢大的牌局。");

  await chooseCategory(page, "投资");
  await send(page, "追求收益不对称的机会。");

  const fresh = messageWith(page, "追求收益不对称的机会。");
  const cards = fresh.locator(".related-card");
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.first().locator(".related-title").textContent(), "相关旧记录建议");
  const clue = await cards.first().locator(".related-clue").textContent();
  assert.match(clue, /输小赢大/);
  assert.match(clue, /收益不对称/);
  assert.equal(await page.locator(".related-card").count(), 1);

  await chooseCategory(page, "日常");
  await send(page, "整理一下书架。");
  assert.equal(await messageWith(page, "整理一下书架。").locator(".related-card").count(), 0);
});

test("R13 手机宽度下从建议打开新旧两端，核对 ID、原话、附件与上下文", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);

  await chooseCategory(page, "牌局");
  await send(page, "上一条：准备资料。");
  await composer(page).fill("打牌寻找输小赢大的牌局。");
  await attach(page, [photo]);
  {
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
      sendButton(page).tap(),
    ]);
    assert.ok(response.ok(), await response.text());
  }
  await messageWith(page, "打牌寻找输小赢大的牌局。").waitFor();
  await send(page, "下一条：收拾桌面。");

  await chooseCategory(page, "投资");
  await send(page, "上一条投资笔记。");
  await send(page, "追求收益不对称的机会。");

  const ids = await idsByText(page);
  const oldId = ids.get("打牌寻找输小赢大的牌局。");
  const newId = ids.get("追求收益不对称的机会。");
  assert.ok(oldId && newId);

  const fresh = messageWith(page, "追求收益不对称的机会。");
  await fresh.getByRole("link", { name: "查看新记录原文" }).tap();
  const newLocated = page.locator('article.message.located[data-id="' + newId + '"]');
  await newLocated.waitFor();
  assert.equal(await newLocated.locator(".message-text").textContent(), "追求收益不对称的机会。");

  await newLocated.getByRole("link", { name: "查看旧记录原文" }).tap();
  const oldLocated = page.locator('article.message.located[data-id="' + oldId + '"]');
  await oldLocated.waitFor();
  assert.equal(await oldLocated.locator(".message-text").textContent(), "打牌寻找输小赢大的牌局。");
  const image = oldLocated.getByRole("img", { name: photo.name, exact: true });
  await image.waitFor();
  assert.ok(await image.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
  const imageResponse = await page.request.get(new URL(await image.getAttribute("src"), page.url()).href);
  assert.deepEqual(await imageResponse.body(), photo.buffer);

  const texts = await page.getByRole("article").locator(".message-text").allTextContents();
  assert.deepEqual(texts, ["上一条：准备资料。", "打牌寻找输小赢大的牌局。", "下一条：收拾桌面。"]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  await page.getByRole("link", { name: "返回原来的记录" }).tap();
  await page.locator('article.message.located[data-id="' + newId + '"]').waitFor();
});

test("R14 接受后两端可见且刷新保留；忽略后不再推荐；均保留原消息", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);

  await chooseCategory(page, "牌局");
  await send(page, "寻找输小赢大的牌局。");
  await chooseCategory(page, "投资");
  await send(page, "收益不对称的机会。");

  const acceptedNew = messageWith(page, "收益不对称的机会。");
  await acceptedNew.getByRole("button", { name: "接受", exact: true }).tap();
  await page.waitForFunction(() => document.getElementById("notice").textContent.includes("已接受"));
  await acceptedNew.locator(".related-title").filter({ hasText: "相关记录" }).waitFor();
  assert.equal(await acceptedNew.locator(".related-card").count(), 1);

  await page.reload();
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  await goCategory(page, "投资");
  const reloadedNew = messageWith(page, "收益不对称的机会。");
  await reloadedNew.locator(".related-title").filter({ hasText: "相关记录" }).waitFor();
  await reloadedNew.getByRole("link", { name: "查看旧记录原文" }).waitFor();

  await goCategory(page, "牌局");
  const reloadedOld = messageWith(page, "寻找输小赢大的牌局。");
  await reloadedOld.locator(".related-title").filter({ hasText: "相关记录" }).waitFor();
  await reloadedOld.getByRole("link", { name: "查看新记录原文" }).waitFor();

  // 忽略另一组（用不同措辞，避免与上一组混淆）
  await chooseCategory(page, "学习");
  await send(page, "学习桌上的输小赢大牌局。");
  await chooseCategory(page, "工作");
  await send(page, "工作中的收益不对称机会。");
  const ids = await idsByText(page);
  const workNewId = ids.get("工作中的收益不对称机会。");
  assert.ok(workNewId);
  const ignoredNew = messageWith(page, "工作中的收益不对称机会。");
  await ignoredNew.getByRole("button", { name: "忽略", exact: true }).tap();
  await page.waitForFunction(() => document.getElementById("notice").textContent.includes("已忽略"));
  assert.equal(await ignoredNew.locator(".related-card").count(), 0);

  await page.reload();
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  await goCategory(page, "工作");
  assert.equal(await messageWith(page, "工作中的收益不对称机会。").locator(".related-card").count(), 0);
  assert.equal(await messageWith(page, "工作中的收益不对称机会。").count(), 1);
  // 学习旧记录可能有它自己的另一条建议，但不应再出现与「工作新记录」的这一对
  await goCategory(page, "学习");
  const hrefs = await messageWith(page, "学习桌上的输小赢大牌局。").locator(".related-links a")
    .evaluateAll(links => links.map(link => link.getAttribute("href")));
  assert.ok(hrefs.every(href => !href.includes(workNewId)));
});
