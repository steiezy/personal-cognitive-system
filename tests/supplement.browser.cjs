const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// Orca 补测（浏览器）。覆盖 R09 的输入边界与有效格式，以及 R10 的草稿存储。
const project = path.resolve(__dirname, "..");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGN412UHRAwQCgAytgbZMlS/zQAAAABJRU5ErkJggg==",
  "base64"
);
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==",
  "base64"
);
const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEALmk0mk0iIiIiIgBoSygABc6zbAAA", "base64");

let browser, server, data, url;

before(async () => {
  data = await mkdtemp(path.join(tmpdir(), "shiji-supplement-"));
  server = spawn(process.execPath, ["local.mjs"], {
    cwd: project,
    env: createServiceEnv({ JOURNAL_DATA: data, PORT: "0" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  url = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Journal failed to start.\n" + stderr)), 10000);
    server.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    server.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      const match = stdout.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    server.once("error", error => { clearTimeout(timer); reject(error); });
    server.once("close", code => { clearTimeout(timer); reject(new Error("Journal exited with status " + code + ".\n" + stderr)); });
  });
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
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
    if (data) await rm(data, { recursive: true, force: true });
  }
});

async function mobilePage(t) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  return page;
}

function composer(page) {
  return page.getByRole("textbox", { name: "消息内容" });
}

async function attach(page, files) {
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "添加照片" }).tap(),
  ]);
  await picker.setFiles(files);
}

function file(name, mimeType, buffer) {
  return { name, mimeType, buffer };
}

function statusText(page) {
  return page.locator("#draft-status").textContent();
}

test("R09 输入边界：草稿在超限/格式错误后保留，改正后可实际发送", async t => {
  const page = await mobilePage(t);
  const sendButton = page.getByRole("button", { name: "发送", exact: true });

  // 空编辑框无法发送
  assert.equal(await sendButton.isDisabled(), true);

  // 先写下草稿，后续每次被拒绝后都核对原文未丢失
  const original = "边界检查：原文不能丢。\n第二行也要保留。";
  await composer(page).fill(original);
  assert.equal(await composer(page).inputValue(), original);

  // 7 张图片
  const seven = Array.from({ length: 7 }, (_, i) => file(`p${i}.png`, "image/png", png));
  await attach(page, seven);
  assert.match(await statusText(page), /6 张照片/);
  assert.equal(await composer(page).inputValue(), original);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  // 单张超过 20 MiB 与 20 MiB 含边界
  const big = Buffer.alloc(20 * 1024 * 1024 + 1, 0);
  big.set(png.subarray(0, 32), 0);
  await attach(page, [file("太大.png", "image/png", big)]);
  assert.match(await statusText(page), /20 MB/);
  assert.equal(await composer(page).inputValue(), original);
  assert.equal(await page.locator("#draft-images img").count(), 0);
  const twentyMib = Buffer.alloc(20 * 1024 * 1024, 0);
  twentyMib.set(png.subarray(0, 32), 0);
  await attach(page, [file("刚好.png", "image/png", twentyMib)]);
  await page.locator("#draft-images img").waitFor({ state: "visible", timeout: 10000 });
  assert.equal(await page.locator("#draft-images img").count(), 1);
  await page.locator("#draft-images button.remove-photo").click();
  await page.waitForFunction(() => document.querySelectorAll("#draft-images img").length === 0);

  // 超过 80 MiB 的组合（4 × 20 MiB + 1 B；用磁盘路径避免 Playwright 单次 50 MB 缓冲上限）
  const limitDir = await mkdtemp(path.join(tmpdir(), "shiji-image-limits-"));
  t.after(() => rm(limitDir, { recursive: true, force: true }));
  const limitPaths = [];
  for (const name of ["a.png", "b.png", "c.png", "d.png"]) {
    const target = path.join(limitDir, name);
    await writeFile(target, twentyMib);
    limitPaths.push(target);
  }
  const tinyPath = path.join(limitDir, "e.png");
  await writeFile(tinyPath, png.subarray(0, 1));
  limitPaths.push(tinyPath);
  await attach(page, limitPaths);
  assert.match(await statusText(page), /80 MB/);
  assert.equal(await composer(page).inputValue(), original);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  // 不支持的格式
  await attach(page, [file("note.txt", "text/plain", Buffer.from("hello"))]);
  assert.match(await statusText(page), /JPG|PNG|WebP|GIF/);
  assert.equal(await composer(page).inputValue(), original);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  // 在保留的草稿上继续编辑，然后实际发送
  const edited = original + " 已修正。";
  await composer(page).fill(edited);
  assert.equal(await sendButton.isEnabled(), true);
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    sendButton.tap(),
  ]);
  assert.ok(response.ok(), await response.text());

  // 核对界面上与保存结果中的原文一致，且没有混入被拒绝的照片
  const article = page.getByRole("article").filter({ hasText: "边界检查：原文不能丢。" });
  await article.waitFor();
  assert.equal(await article.locator(".message-text").textContent(), edited);
  const listed = await page.request.get(new URL("/api/messages", page.url()).href);
  assert.ok(listed.ok(), await listed.text());
  const { messages } = await listed.json();
  const stored = messages.filter(message => message.text === edited);
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].images, []);
});

test("R09 输入边界：有效 PNG、JPEG、GIF、WebP 均可发送并查看", async t => {
  const page = await mobilePage(t);
  const formats = [
    file("照片.png", "image/png", png),
    file("照片.jpg", "image/jpeg", jpeg),
    file("照片.gif", "image/gif", gif),
    file("照片.webp", "image/webp", webp),
  ];
  await composer(page).fill("四种格式的原图。");
  await attach(page, formats);
  for (const f of formats) {
    await page.getByRole("img", { name: f.name, exact: true }).waitFor();
  }

  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    page.getByRole("button", { name: "发送", exact: true }).tap(),
  ]);
  assert.ok(response.ok(), await response.text());

  const message = page.getByRole("article").filter({ hasText: "四种格式的原图。" });
  await message.waitFor();
  for (const f of formats) {
    const image = message.getByRole("img", { name: f.name, exact: true });
    await image.waitFor();
    assert.ok(await image.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
  }
});

test("R10 草稿存储不可用：提示刷新风险，仍可发送", async t => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get() { throw new Error("storage blocked"); } });
  });
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);

  await composer(page).fill("存储不可用时仍要能发送。");
  assert.match(await statusText(page), /无法保存草稿|刷新后可能丢失/);

  const [saved] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    page.getByRole("button", { name: "发送", exact: true }).tap(),
  ]);
  assert.ok(saved.ok(), await saved.text());
  await page.getByRole("article").filter({ hasText: "存储不可用时仍要能发送。" }).waitFor();
});

test("R10 过期草稿：满 30 天的草稿被清理，新草稿与已发送记录保留", async t => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  await page.clock.install({ time: Date.UTC(2026, 10, 1) });
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);

  async function waitForDraft(text) {
    await page.waitForFunction(async expected => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open("shiji-drafts", 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        const all = await new Promise((resolve, reject) => {
          const tx = db.transaction("drafts", "readonly");
          const req = tx.objectStore("drafts").getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        return all.some(draft => draft.text === expected);
      } finally {
        db.close();
      }
    }, text);
  }

  // 旧草稿（之后会过期）
  await page.evaluate(() => { location.hash = "#chat?category=旧草稿"; });
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  await composer(page).fill("这是旧草稿。");
  await waitForDraft("这是旧草稿。");

  // 推进 31 天
  await page.clock.fastForward(31 * 24 * 60 * 60 * 1000);

  // 新草稿
  await page.evaluate(() => { location.hash = "#chat?category=新草稿"; });
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  await composer(page).fill("这是新草稿。");
  await waitForDraft("这是新草稿。");

  // 已发送记录（第三个大类）
  await page.evaluate(() => { location.hash = "#chat?category=已发送"; });
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  await composer(page).fill("已发送的记录。");
  const [saved] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/messages" && res.request().method() === "POST"),
    page.getByRole("button", { name: "发送", exact: true }).tap(),
  ]);
  assert.ok(saved.ok(), await saved.text());

  // 重新打开：过期草稿清理，新草稿与已发送记录保留
  await page.reload();
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);

  await page.evaluate(() => { location.hash = "#chat?category=旧草稿"; });
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), "");

  await page.evaluate(() => { location.hash = "#chat?category=新草稿"; });
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), "这是新草稿。");

  await page.evaluate(() => { location.hash = "#chat?category=已发送"; });
  await page.getByRole("article").filter({ hasText: "已发送的记录。" }).waitFor();
});
