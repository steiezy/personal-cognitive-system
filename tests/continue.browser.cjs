const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 第三阶段「从原话接着记」浏览器验收：R16 接着记与回看、R17 草稿恢复与重试（手机宽度）。
const project = path.resolve(__dirname, "..");
const photo = {
  name: "续记配图.png",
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
  const data = await mkdtemp(path.join(tmpdir(), "shiji-continue-"));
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

async function rawMessages(page) {
  const response = await page.request.get(new URL("/api/messages", page.url()).href);
  assert.ok(response.ok());
  const { messages } = await response.json();
  return messages;
}

test("R16 手机宽度接着记：引用可辨认、取消后再选、发送为独立新消息并可回到原文", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);

  await chooseCategory(page, "笔记");
  await send(page, "前一条：准备好纸笔。");
  await composer(page).fill("原始想法：周末去爬山。");
  await attach(page, [photo]);
  {
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
      sendButton(page).tap(),
    ]);
    assert.ok(response.ok(), await response.text());
  }
  await messageWith(page, "原始想法：周末去爬山。").waitFor();
  await send(page, "后一条：记得带水。");

  // 先写草稿并加图，再选择「接着记」
  const draftText = "接着记：爬山要带登山杖。";
  await composer(page).fill(draftText);
  await attach(page, [photo]);
  const original = messageWith(page, "原始想法：周末去爬山。");
  await original.getByRole("button", { name: "接着记", exact: true }).tap();

  assert.equal(await page.locator("#draft-reference").isHidden(), false);
  assert.match(await page.locator("#draft-reference-preview").textContent(), /原始想法：周末去爬山。/);
  assert.equal(await composer(page).inputValue(), draftText);
  assert.equal(await page.locator("#draft-images img").count(), 1);

  await page.getByRole("button", { name: "取消引用", exact: true }).tap();
  assert.equal(await page.locator("#draft-reference").isHidden(), true);
  assert.equal(await composer(page).inputValue(), draftText);
  assert.equal(await page.locator("#draft-images img").count(), 1);

  await original.getByRole("button", { name: "接着记", exact: true }).tap();
  assert.equal(await page.locator("#draft-reference").isHidden(), false);

  await sendButton(page).tap();
  await messageWith(page, draftText).waitFor();

  const messages = await rawMessages(page);
  const originalRow = messages.find(m => m.text === "原始想法：周末去爬山。");
  const continuations = messages.filter(m => m.text === draftText);
  assert.ok(originalRow);
  assert.equal(continuations.length, 1);
  assert.equal(continuations[0].parentId, originalRow.id);
  const continuation = continuations[0];

  await messageWith(page, draftText).getByRole("link", { name: "查看引用的原文" }).tap();
  const located = page.locator('article.message.located[data-id="' + originalRow.id + '"]');
  await located.waitFor();
  assert.equal(await located.locator(".message-text").textContent(), "原始想法：周末去爬山。");
  const image = located.getByRole("img", { name: photo.name, exact: true });
  await image.waitFor();
  const texts = await page.getByRole("article").locator(".message-text").allTextContents();
  // 原文所在大类里，前后两条上下文可见（续记本身也在同一大类，排在最后）
  assert.deepEqual(texts.slice(0, 3), ["前一条：准备好纸笔。", "原始想法：周末去爬山。", "后一条：记得带水。"]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  await page.getByRole("link", { name: "返回原来的记录" }).tap();
  await page.locator('article.message.located[data-id="' + continuation.id + '"]').waitFor();
});

test("R17 引用随草稿刷新恢复、切换草稿互不串用、服务已保存后重试只有一条", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);

  await chooseCategory(page, "笔记");
  await send(page, "原始想法：整理相册。");
  const originalRow = (await rawMessages(page)).find(m => m.text === "原始想法：整理相册。");
  assert.ok(originalRow);

  const draftText = "续记草稿：先按月分组。";
  await composer(page).fill(draftText);
  await attach(page, [photo]);
  await messageWith(page, "原始想法：整理相册。").getByRole("button", { name: "接着记", exact: true }).tap();
  assert.equal(await page.locator("#draft-reference").isHidden(), false);

  // 刷新后引用、文字与图片一起恢复
  await page.reload();
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await page.locator("#draft-reference").isHidden(), false);
  assert.match(await page.locator("#draft-reference-preview").textContent(), /原始想法：整理相册。/);
  assert.equal(await composer(page).inputValue(), draftText);
  assert.equal(await page.locator("#draft-images img").count(), 1);

  // 切到另一个草稿：互不串用；切回后恢复引用
  await goCategory(page, "别处");
  assert.equal(await page.locator("#draft-reference").isHidden(), true);
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(await page.locator("#draft-images img").count(), 0);
  await goCategory(page, "笔记");
  assert.equal(await page.locator("#draft-reference").isHidden(), false);
  assert.equal(await composer(page).inputValue(), draftText);
  assert.equal(await page.locator("#draft-images img").count(), 1);

  // 服务已保存但响应丢失后，实际点重试：只有一条续记且引用正确
  let dropNext = false;
  let committed = false;
  await page.route("**/api/messages", async route => {
    if (route.request().method() !== "POST") return route.continue();
    if (dropNext) {
      dropNext = false;
      const response = await route.fetch();
      committed = response.ok();
      await route.abort("connectionreset");
      return;
    }
    return route.continue();
  });

  // 第一次发送：服务保存成功，但客户端收不到响应
  dropNext = true;
  await Promise.all([
    page.waitForEvent("requestfailed", request => request.method() === "POST"),
    sendButton(page).tap(),
  ]);
  await page.locator("#send:enabled").waitFor();
  assert.equal(committed, true);

  // 服务端已保存且只有一条，引用正确；客户端草稿仍在
  let saved = (await rawMessages(page)).filter(m => m.text === draftText);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].parentId, originalRow.id);
  assert.equal(await composer(page).inputValue(), draftText);
  assert.equal(await page.locator("#draft-reference").isHidden(), false);

  // 实际点重试（不刷新）：读回已保存结果，仍只有一条且引用正确
  const [retryResponse] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    sendButton(page).tap(),
  ]);
  assert.ok(retryResponse.ok(), await retryResponse.text());
  await messageWith(page, draftText).waitFor();
  await page.unroute("**/api/messages");
  assert.equal(await page.locator("#draft-reference").isHidden(), true);
  assert.equal(await composer(page).inputValue(), "");

  saved = (await rawMessages(page)).filter(m => m.text === draftText);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].parentId, originalRow.id);

  // 普通发送仍可用（不带引用）
  await composer(page).fill("普通发送的一条消息。");
  await sendButton(page).tap();
  await messageWith(page, "普通发送的一条消息。").waitFor();
  const normal = (await rawMessages(page)).filter(m => m.text === "普通发送的一条消息。");
  assert.equal(normal.length, 1);
  assert.equal(normal[0].parentId, undefined);
});

async function holdDraftWritesUntilReload(page) {
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("shiji-drafts");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    // 占用同一对象仓库，让下一次写入排队。刷新会关闭旧页面的连接。
    const tx = db.transaction("drafts", "readwrite");
    const store = tx.objectStore("drafts");
    await new Promise((resolve, reject) => {
      const deadline = performance.now() + 10000;
      const keepBusy = () => {
        if (performance.now() >= deadline) return;
        store.count().onsuccess = keepBusy;
      };
      tx.onabort = () => reject(tx.error);
      store.count().onsuccess = () => { keepBusy(); resolve(); };
    });
    db.close();
  });
}

test("R17 写入排队时刷新，已存图文保留最新引用，取消后不再恢复引用", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);
  const source = "原话：去山里。";
  await send(page, source);
  const text = "准备地图。";
  await composer(page).fill(text);
  await attach(page, [photo]);
  const ref = page.locator("#draft-reference");
  const reload = async () => {
    await page.reload();
    await page.locator("#message-text:not([readonly])").waitFor();
    assert.equal(await composer(page).inputValue(), text);
    assert.equal(await page.locator("#draft-images img").count(), 1);
  };

  await holdDraftWritesUntilReload(page);
  await messageWith(page, source).getByRole("button", { name: "接着记", exact: true }).tap();
  assert.equal(await ref.isVisible(), true);
  await reload();
  assert.equal(await ref.isVisible(), true, "引用尚未写完就刷新，不能丢失引用");
  assert.match(await page.locator("#draft-reference-preview").textContent(), /去山里/);

  await holdDraftWritesUntilReload(page);
  await page.getByRole("button", { name: "取消引用", exact: true }).tap();
  await reload();
  assert.equal(await ref.isHidden(), true, "快速刷新不能撤销取消引用的操作");
  await reload();
  assert.equal(await ref.isHidden(), true);
});

test("R17 空白草稿接连换引用后刷新，标签隔离且取消不复活", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);
  await send(page, "甲原文");
  await send(page, "乙原文");
  const pick = text => messageWith(page, text).getByRole("button", { name: "接着记", exact: true }).tap();
  const reload = async () => {
    await page.reload();
    await page.locator("#message-text:not([readonly])").waitFor();
  };
  const ref = page.locator("#draft-reference");
  await holdDraftWritesUntilReload(page);
  await pick("甲原文");
  await pick("乙原文");
  await reload();
  assert.equal(await ref.isVisible(), true);
  assert.match(await page.locator("#draft-reference-preview").textContent(), /乙原文/);
  await reload();
  assert.match(await page.locator("#draft-reference-preview").textContent(), /乙原文/);
  const tab = await page.context().newPage();
  await tab.goto(base);
  await tab.locator("#message-text:not([readonly])").waitFor();
  assert.equal(await tab.locator("#draft-reference").isHidden(), true);
  await tab.close();
  await holdDraftWritesUntilReload(page);
  await page.getByRole("button", { name: "取消引用", exact: true }).tap();
  await reload();
  assert.equal(await ref.isHidden(), true);
  await reload();
  assert.equal(await ref.isHidden(), true);
});
