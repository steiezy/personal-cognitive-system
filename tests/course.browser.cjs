const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 第四阶段「按课程章节记录与复习」浏览器验收：R19 创建与记录、R20 按章节复习、R21 草稿与重试（手机宽度）。
const project = path.resolve(__dirname, "..");
const photo = {
  name: "课程配图.png",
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
  const data = await mkdtemp(path.join(tmpdir(), "shiji-course-"));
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
  context.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(base);
  assert.equal(response?.status(), 200);
  await waitComposer(page);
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

async function waitTitle(page, title) {
  await page.waitForFunction(t => document.getElementById("page-title").textContent === t, title);
}

async function waitComposer(page) {
  await page.waitForFunction(() => {
    const zone = document.getElementById("compose-zone");
    return zone && !zone.hidden && document.getElementById("message-text").readOnly === false;
  });
}

async function goHash(page, hash) {
  await page.evaluate(value => { location.hash = value; }, hash);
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

async function apiMessages(page) {
  const response = await page.request.get(new URL("/api/messages", page.url()).href);
  assert.ok(response.ok());
  const { messages, courses } = await response.json();
  return { messages, courses };
}

async function createCourse(page, title, chapters) {
  await goHash(page, "#courses");
  await waitTitle(page, "课程");
  await page.locator("#course-entry-title").fill(title);
  await page.getByRole("button", { name: "创建课程", exact: true }).tap();
  await waitTitle(page, title);
  for (const chapter of chapters) {
    await page.locator("#course-entry-title").fill(chapter);
    await page.getByRole("button", { name: "添加章节", exact: true }).tap();
    await page.getByRole("heading", { name: chapter, exact: true }).waitFor();
  }
  const { courses } = await apiMessages(page);
  const course = courses.find(item => item.title === title);
  assert.ok(course, "课程应已创建");
  assert.deepEqual(course.chapters.map(c => c.title), chapters);
  return course;
}

function chapterSection(page, title) {
  return page.locator(".course-chapter").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
}

test("R19 手机宽度创建课程与两章，从指定章节发送笔记，笔记进入原有大类", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);
  const course = await createCourse(page, "学习课程", ["第一章 基础", "第二章 进阶"]);

  await chapterSection(page, "第二章 进阶").getByRole("link", { name: "从本章接着记" }).tap();
  await waitComposer(page);
  await send(page, "第二章的课程笔记。");

  const { messages } = await apiMessages(page);
  const note = messages.find(m => m.text === "第二章的课程笔记。");
  assert.ok(note);
  assert.equal(note.chapterId, course.chapters[1].id);
  assert.equal(note.category, "随手聊");

  // 笔记是普通消息，可在原有大类聊天查看
  await goHash(page, "#chat");
  await waitComposer(page);
  await messageWith(page, "第二章的课程笔记。").waitFor();

  // 课程独立于大类
  await goHash(page, "#categories");
  await waitTitle(page, "大类");
  assert.equal(await page.locator(".category-row").filter({ hasText: "学习课程" }).count(), 0);
  await page.locator(".category-row").filter({ hasText: "随手聊" }).waitFor();
});

test("R20 复习页按章节创建顺序展示，同章从早到晚，可定位原文并继续记录", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);
  const course = await createCourse(page, "复习课程", ["第一章", "第二章"]);
  const [first, second] = course.chapters;

  // 先写第二章，再往第一章写多条
  await goHash(page, "#chat?chapter=" + second.id);
  await waitComposer(page);
  await send(page, "第二章先写。");
  await goHash(page, "#chat?chapter=" + first.id);
  await waitComposer(page);
  await send(page, "第一章第一条。");
  await send(page, "第一章第二条。");
  await send(page, "第一章第三条。");

  await goHash(page, "#course?course=" + course.id);
  await waitTitle(page, "复习课程");

  const headings = await page.locator(".course-chapter .chapter-heading h2").allTextContents();
  assert.deepEqual(headings, ["第一章", "第二章"]);
  assert.deepEqual(await chapterSection(page, "第一章").locator(".message-text").allTextContents(),
    ["第一章第一条。", "第一章第二条。", "第一章第三条。"]);
  assert.deepEqual(await chapterSection(page, "第二章").locator(".message-text").allTextContents(),
    ["第二章先写。"]);

  const middle = messageWith(page, "第一章第二条。");
  await middle.getByRole("link", { name: "定位到这条消息" }).tap();
  await waitTitle(page, "第一章");
  const { messages } = await apiMessages(page);
  const middleId = messages.find(m => m.text === "第一章第二条。").id;
  await page.locator('article.message.located[data-id="' + middleId + '"]').waitFor();
  assert.deepEqual(await page.getByRole("article").locator(".message-text").allTextContents(),
    ["第一章第一条。", "第一章第二条。", "第一章第三条。"]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  // 从该章继续记录
  await goHash(page, "#course?course=" + course.id);
  await waitTitle(page, "复习课程");
  await chapterSection(page, "第一章").getByRole("link", { name: "从本章接着记" }).tap();
  await waitComposer(page);
  await send(page, "第一章第四条。");
  const after = await apiMessages(page);
  assert.deepEqual(
    after.messages.filter(m => m.chapterId === first.id).map(m => m.text),
    ["第一章第一条。", "第一章第二条。", "第一章第三条。", "第一章第四条。"]);
});

test("R21 两章与普通聊天草稿隔离，刷新恢复，服务保存后重试只有一条且正文/图片/引用/章节正确", async t => {
  const base = await withJournal(t);
  const page = await mobilePage(t, base);
  const course = await createCourse(page, "草稿课程", ["甲章", "乙章"]);
  const [alpha, beta] = course.chapters;

  // 三个草稿
  await goHash(page, "#chat?chapter=" + alpha.id);
  await waitComposer(page);
  await composer(page).fill("甲章草稿。");
  await attach(page, [photo]);
  await goHash(page, "#chat?chapter=" + beta.id);
  await waitComposer(page);
  await composer(page).fill("乙章草稿。");
  await goHash(page, "#chat");
  await waitComposer(page);
  await composer(page).fill("普通聊天草稿。");

  await page.reload();
  await waitComposer(page);
  assert.equal(await composer(page).inputValue(), "普通聊天草稿。");
  await goHash(page, "#chat?chapter=" + alpha.id);
  await waitComposer(page);
  assert.equal(await composer(page).inputValue(), "甲章草稿。");
  assert.equal(await page.locator("#draft-images img").count(), 1);
  await goHash(page, "#chat?chapter=" + beta.id);
  await waitComposer(page);
  assert.equal(await composer(page).inputValue(), "乙章草稿。");

  // 章节归属：从甲章草稿发送得到 chapterId=甲章
  await goHash(page, "#chat?chapter=" + alpha.id);
  await waitComposer(page);
  await sendButton(page).tap();
  await messageWith(page, "甲章草稿。").waitFor();
  let data = await apiMessages(page);
  const alphaNote = data.messages.find(m => m.text === "甲章草稿。");
  assert.equal(alphaNote.chapterId, alpha.id);

  // 在甲章内建立引用，准备重试
  await messageWith(page, "甲章草稿。").getByRole("button", { name: "接着记", exact: true }).tap();
  assert.equal(await page.locator("#draft-reference").isHidden(), false);
  await composer(page).fill("重试的章节笔记。");
  await attach(page, [photo]);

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

  dropNext = true;
  await Promise.all([
    page.waitForEvent("requestfailed", request => request.method() === "POST"),
    sendButton(page).tap(),
  ]);
  await page.locator("#send:enabled").waitFor();
  assert.equal(committed, true);

  let saved = (await apiMessages(page)).messages.filter(m => m.text === "重试的章节笔记。");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].chapterId, alpha.id);
  assert.equal(saved[0].parentId, alphaNote.id);
  assert.equal(saved[0].images.length, 1);
  assert.equal(saved[0].images[0].name, photo.name);
  assert.equal(await composer(page).inputValue(), "重试的章节笔记。");

  // 实际点重试
  const [retryResponse] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    sendButton(page).tap(),
  ]);
  assert.ok(retryResponse.ok(), await retryResponse.text());
  await messageWith(page, "重试的章节笔记。").waitFor();
  await page.unroute("**/api/messages");
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(await page.locator("#draft-reference").isHidden(), true);

  saved = (await apiMessages(page)).messages.filter(m => m.text === "重试的章节笔记。");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].chapterId, alpha.id);
  assert.equal(saved[0].parentId, alphaNote.id);
  const imageResponse = await page.request.get(new URL(saved[0].images[0].url, page.url()).href);
  assert.deepEqual(await imageResponse.body(), photo.buffer);
});
