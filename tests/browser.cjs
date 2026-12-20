const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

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

let browser, server, data, url;

before(async () => {
  data = await mkdtemp(path.join(tmpdir(), "shiji-browser-"));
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
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    server.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    server.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Journal exited with status " + code + ".\n" + stderr));
    });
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

async function mobilePage(t, initScript) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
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

function messagePost(request) {
  return new URL(request.url()).pathname === "/api/messages" && request.method() === "POST";
}

async function send(page) {
  const [response] = await Promise.all([
    page.waitForResponse(response => messagePost(response.request())),
    sendButton(page).tap(),
  ]);
  assert.ok(response.ok(), await response.text());
}

async function checkSavedPhotoAsOriginal(page, message, file) {
  const image = message.getByRole("img", { name: file.name, exact: true });
  await image.waitFor();
  await image.scrollIntoViewIfNeeded();
  assert.ok(await image.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
  const src = await image.getAttribute("src");
  const response = await page.request.get(new URL(src, page.url()).href);
  assert.ok(response.ok(), await response.text());
  assert.deepEqual(await response.body(), file.buffer);
}

async function checkOnlyOneSavedMessage(page, text, category) {
  const response = await page.request.get(new URL("/api/messages", page.url()).href);
  assert.ok(response.ok(), await response.text());
  const { messages } = await response.json();
  const matches = messages.filter(message => message.text === text);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].category, category);
}

async function assertDecodedImage(locator) {
  await locator.waitFor();
  assert.ok(await locator.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
}

async function waitForSavedDraft(page, { text, category, files }) {
  await page.waitForFunction(async expected => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("shiji-drafts");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction("drafts", "readonly");
        const request = tx.objectStore("drafts").getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return rows.some(row => row.text === expected.text && row.category === expected.category &&
        (expected.files === undefined || row.files.length === expected.files));
    } finally {
      db.close();
    }
  }, { text, category, files });
}

// 在同一对象仓库保持写事务，释放前后都由用例控制，支持两个事务交错。
async function holdDraftWrites(page) {
  const gate = await page.evaluateHandle(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("shiji-drafts");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction("drafts", "readwrite");
    const store = tx.objectStore("drafts");
    let released = false;
    function keepBusy() {
      if (!released) store.count().onsuccess = keepBusy;
    }
    keepBusy();
    db.close();
    return () => { released = true; };
  });
  return { release: () => gate.evaluate(release => release()) };
}

async function reloadAndDismissBeforeUnload(page) {
  const pending = page.waitForEvent("dialog");
  await page.evaluate(() => {
    window.stillHere = true;
    requestAnimationFrame(() => location.reload());
  });
  const dialog = await pending;
  await dialog.dismiss();
  assert.equal(dialog.type(), "beforeunload");
  assert.equal(await page.evaluate(() => window.stillHere), true);
}

async function reloadWithoutDialog(page) {
  const dialogs = [];
  const onDialog = dialog => {
    dialogs.push(dialog.type());
    return dialog.accept();
  };
  page.on("dialog", onDialog);
  try {
    await page.reload();
    assert.deepEqual(dialogs, [], "刷新时不应弹出离开确认");
  } finally {
    page.off("dialog", onDialog);
  }
}

async function goCategory(page, name) {
  await page.evaluate(category => { location.hash = "#chat?category=" + encodeURIComponent(category); }, name);
  await page.getByRole("heading", { name, exact: true }).waitFor();
}


test("mobile capture recalls and locates the original message with its neighbors", async t => {
  const page = await mobilePage(t);
  const category = "决策随想";
  const originalLink = "https://example.org/idea?source=journal#notes";
  const original = originalLink + "\n小的invest不需要每次都正确，甚至不需要大多数时候正确：寻找输小赢大的牌局";
  const previous = "上一条是准备明早的材料。";
  const next = "下一条是整理写字台。";

  await chooseCategory(page, category);
  await composer(page).fill(previous);
  await send(page);
  await messageWith(page, previous).waitFor();

  await composer(page).fill(original);
  await attach(page, [photos[0]]);
  await send(page);
  await messageWith(page, originalLink).waitFor();

  await composer(page).fill(next);
  await send(page);
  await messageWith(page, next).waitFor();

  await page.reload();
  await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
  const query = "即使经常失败，也值得小成本试一下的事";
  await page.getByRole("searchbox", { name: "搜索聊天" }).fill(query);
  await page.getByRole("button", { name: "查找" }).tap();

  const result = messageWith(page, originalLink);
  const jump = result.getByRole("link", { name: "定位到这条消息" });
  await jump.waitFor();
  assert.equal(await page.getByRole("article").first().innerText(), await result.innerText());
  const anchor = await jump.getAttribute("href");
  await jump.tap();
  const located = messageWith(page, originalLink);
  await located.getByText("已定位", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, anchor);
  assert.deepEqual(await page.getByRole("article").locator(".message-text").allTextContents(), [previous, original, next]);
  assert.equal(await located.getByRole("link", { name: originalLink, exact: true }).getAttribute("href"), originalLink);
  assert.equal(await located.locator(".message-text").textContent(), original);
  await checkSavedPhotoAsOriginal(page, located, photos[0]);

  await page.reload();
  await located.getByText("已定位", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, anchor);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  await page.getByRole("navigation").getByRole("link", { name: "大类" }).tap();
  await page.getByRole("link", { name: new RegExp(category) }).tap();
  const timeline = page.getByRole("article");
  await timeline.first().waitFor();
  assert.deepEqual(await timeline.locator(".message-text").allTextContents(), [next, original, previous]);
  await timeline.nth(1).getByRole("link", { name: "定位到这条消息" }).tap();
  await located.getByText("已定位", { exact: true }).waitFor();
  await page.getByRole("link", { name: "返回时间线" }).waitFor();
});

test("same-tab reload restores unsent text, category and photos, then clears the sent draft", async t => {
  const page = await mobilePage(t);
  const category = "尚未发出的手记";
  const text = "原话要保留  两个空格。\n第二行附两张图。\n";
  await composer(page).fill(text);
  await chooseCategory(page, category);
  await attach(page, photos);
  for (const photo of photos) {
    await page.getByRole("img", { name: photo.name, exact: true }).waitFor();
  }

  await page.reload();
  for (const photo of photos) {
    const thumbnail = page.getByRole("img", { name: photo.name, exact: true });
    await thumbnail.waitFor();
    assert.ok(await thumbnail.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
  }
  assert.equal(await composer(page).inputValue(), text);
  assert.equal(await page.locator("#choose-category").innerText(), category);
  assert.equal(await messageWith(page, "原话要保留").count(), 0);

  const [otherTab] = await Promise.all([
    page.waitForEvent("popup"),
    page.evaluate(() => { window.open(location.origin, "_blank"); }),
  ]);
  await otherTab.getByRole("heading", { name: "此刻有什么想留下？" }).waitFor();
  assert.equal(await composer(otherTab).inputValue(), "");
  assert.equal(await otherTab.getByRole("img").count(), 0);
  await otherTab.close();

  await send(page);
  const saved = messageWith(page, "原话要保留");
  await saved.waitFor();
  assert.equal(await saved.locator(".message-text").textContent(), text);
  for (const photo of photos) await checkSavedPhotoAsOriginal(page, saved, photo);

  await page.reload();
  await saved.waitFor();
  assert.equal(await composer(page).inputValue(), "");
  assert.ok(await sendButton(page).isDisabled());
  assert.equal(await page.locator("#draft-images img").count(), 0);
  await page.getByRole("navigation").getByRole("link", { name: "随手聊" }).tap();
  await page.getByRole("heading", { name: "随手聊", exact: true }).waitFor();
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(await page.locator("#draft-images img").count(), 0);
  await checkOnlyOneSavedMessage(page, text, category);
});

test("reload restores an interrupted send and clears it after the server commits", async t => {
  const page = await mobilePage(t);
  const category = "重开页面时找回保存结果";
  const text = "服务端已经收到了这条消息。";
  let deliver = false;
  let committed = false;
  await page.route("**/api/messages", async route => {
    if (!messagePost(route.request())) return route.continue();
    if (deliver) {
      const response = await route.fetch();
      committed = response.ok();
    }
    await route.abort("connectionreset");
  });

  async function sendWithoutResponse() {
    await Promise.all([
      page.waitForEvent("requestfailed", messagePost),
      sendButton(page).tap(),
    ]);
    await page.locator("#send:enabled").waitFor();
  }

  await composer(page).fill(text);
  await chooseCategory(page, category);
  await sendWithoutResponse();
  await page.reload();
  await page.locator("#send:enabled").waitFor();
  assert.equal(await composer(page).inputValue(), text);
  assert.equal(await page.locator("#choose-category").innerText(), category);

  deliver = true;
  await sendWithoutResponse();
  assert.equal(committed, true);
  await page.reload();
  await page.getByRole("heading", { name: "此刻有什么想留下？" }).waitFor();
  assert.equal(await composer(page).inputValue(), "");
  assert.ok(await sendButton(page).isDisabled());
  await checkOnlyOneSavedMessage(page, text, category);
  await page.getByRole("navigation").getByRole("link", { name: "大类" }).tap();
  await page.getByRole("link", { name: new RegExp(category) }).tap();
  await messageWith(page, text).waitFor();
  assert.equal(await messageWith(page, text).count(), 1);
});

test("R71 图片写入排队时提示保存、取消刷新留在页面，释放后预览并在刷新后恢复", async t => {
  const page = await mobilePage(t);
  const category = "等待写入的相册";
  const text = "排队写入的照片草稿。\n第二行也要保留。";
  await composer(page).fill(text);
  await chooseCategory(page, category);
  await waitForSavedDraft(page, { text, category, files: 0 });

  const hold = await holdDraftWrites(page);
  await attach(page, photos);
  assert.match(await page.locator("#draft-status").textContent(), /正在保存图片，请稍后刷新/);
  assert.equal(await page.locator("#draft-images img").count(), 0, "写入完成前不应显示新图缩略图");

  await reloadAndDismissBeforeUnload(page);
  assert.equal(await composer(page).inputValue(), text);
  assert.equal(await page.locator("#choose-category").innerText(), category);
  assert.match(await page.locator("#draft-status").textContent(), /正在保存图片，请稍后刷新/);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  await hold.release();
  for (const photo of photos) {
    await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photo.name, exact: true }));
  }
  assert.equal(await page.locator("#draft-status").textContent(), "");

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), text);
  assert.equal(await page.locator("#choose-category").innerText(), category);
  for (const photo of photos) {
    await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photo.name, exact: true }));
  }

  await send(page);
  const saved = messageWith(page, "排队写入的照片草稿");
  await saved.waitFor();
  for (const photo of photos) await checkSavedPhotoAsOriginal(page, saved, photo);

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(await page.locator("#draft-images img").count(), 0);
  await messageWith(page, "排队写入的照片草稿").waitFor();
  await checkOnlyOneSavedMessage(page, text, category);
});

test("R71 较早的保存先完成时不解除后加图片的刷新保护", async t => {
  const page = await mobilePage(t);
  const text = "先后添加的照片草稿。";
  await composer(page).fill(text);
  await waitForSavedDraft(page, { text, category: "随手聊", files: 0 });

  const firstHold = await holdDraftWrites(page);
  await attach(page, [photos[0]]);
  assert.match(await page.locator("#draft-status").textContent(), /正在保存图片，请稍后刷新/);
  assert.equal(await page.locator("#draft-images img").count(), 0);
  const secondHold = await holdDraftWrites(page);
  await attach(page, [photos[1]]);
  assert.match(await page.locator("#draft-status").textContent(), /正在保存图片，请稍后刷新/);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  await firstHold.release();
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[0].name, exact: true }));
  assert.equal(await page.locator("#draft-images").getByRole("img", { name: photos[1].name, exact: true }).count(), 0);
  assert.match(await page.locator("#draft-status").textContent(), /正在保存图片，请稍后刷新/);

  await reloadAndDismissBeforeUnload(page);
  assert.equal(await composer(page).inputValue(), text);
  assert.equal(await page.locator("#draft-images").getByRole("img", { name: photos[1].name, exact: true }).count(), 0);

  await secondHold.release();
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[1].name, exact: true }));
  assert.equal(await page.locator("#draft-status").textContent(), "");

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), text);
  for (const photo of photos) {
    await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photo.name, exact: true }));
  }
});

test("R71 文字与引用写入排队时不触发离开确认", async t => {
  const page = await mobilePage(t);
  const source = "引用来源：整理书架。";
  await composer(page).fill(source);
  await send(page);
  await messageWith(page, source).waitFor();

  const text = "只留下文字和引用的草稿。";
  await composer(page).fill(text);
  await waitForSavedDraft(page, { text, category: "随手聊", files: 0 });

  await holdDraftWrites(page);
  await messageWith(page, source).getByRole("button", { name: "接着记", exact: true }).tap();
  assert.equal(await page.locator("#draft-reference").isVisible(), true);
  await composer(page).fill(text + "尚未写入。");
  assert.equal(await page.locator("#draft-status").textContent(), "");

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await page.locator("#draft-reference").isVisible(), true);
  assert.match(await page.locator("#draft-reference-preview").textContent(), /整理书架/);
  assert.equal(await composer(page).inputValue(), text);
});

test("R71 切换草稿路由后仍按全部草稿拦截未保存图片的刷新", async t => {
  const page = await mobilePage(t);
  const category = "跨路由草稿";
  const text = "切换路由前添加的照片。";
  await goCategory(page, category);
  await composer(page).fill(text);
  await waitForSavedDraft(page, { text, category, files: 0 });

  const hold = await holdDraftWrites(page);
  await attach(page, [photos[0]]);
  assert.match(await page.locator("#draft-status").textContent(), /正在保存图片，请稍后刷新/);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  await goCategory(page, "别的草稿");
  assert.equal(await composer(page).inputValue(), "");
  await reloadAndDismissBeforeUnload(page);
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(new URL(page.url()).hash, "#chat?category=" + encodeURIComponent("别的草稿"));

  await hold.release();
  await goCategory(page, category);
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[0].name, exact: true }));
  assert.equal(await page.locator("#draft-status").textContent(), "");

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), text);
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[0].name, exact: true }));
});

function failDraftWritesScript() {
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function(...args) {
    if (window.__failDraftWrites) {
      const error = new DOMException("模拟草稿写入失败", "QuotaExceededError");
      try { this.transaction.abort(); } catch {}
      throw error;
    }
    return put.apply(this, args);
  };
}

test("R71 草稿写入失败时保留图片预览、风险提示、移除与发送", async t => {
  const page = await mobilePage(t, failDraftWritesScript);
  const text = "写入失败仍保留照片。";
  await composer(page).fill(text);
  await waitForSavedDraft(page, { text, category: "随手聊", files: 0 });
  await page.evaluate(() => { window.__failDraftWrites = true; });
  await attach(page, photos);

  assert.match(await page.locator("#draft-status").textContent(), /无法保存草稿.*刷新后可能丢失/);
  for (const photo of photos) {
    await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photo.name, exact: true }));
  }

  await page.getByRole("button", { name: "移除 " + photos[0].name, exact: true }).tap();
  assert.equal(await page.locator("#draft-images img").count(), 1);
  assert.match(await page.locator("#draft-status").textContent(), /无法保存草稿.*刷新后可能丢失/);
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[1].name, exact: true }));

  await send(page);
  const saved = messageWith(page, "写入失败仍保留照片。");
  await saved.waitFor();
  await checkSavedPhotoAsOriginal(page, saved, photos[1]);
  assert.equal(await saved.locator("img").count(), 1);
  assert.equal(await page.locator("#draft-images img").count(), 0);

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  await messageWith(page, "写入失败仍保留照片。").waitFor();
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(await page.locator("#draft-images img").count(), 0);
});

test("R71 草稿存储不可用时保留图片预览、风险提示、移除与发送", async t => {
  const page = await mobilePage(t, () => {
    Object.defineProperty(window, "indexedDB", { get() { throw new Error("storage blocked"); } });
  });
  const text = "存储不可用仍保留照片。";
  await composer(page).fill(text);
  await attach(page, photos);

  assert.match(await page.locator("#draft-status").textContent(), /无法保存草稿|刷新后可能丢失/);
  for (const photo of photos) {
    await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photo.name, exact: true }));
  }

  await page.getByRole("button", { name: "移除 " + photos[0].name, exact: true }).tap();
  assert.equal(await page.locator("#draft-images img").count(), 1);
  assert.match(await page.locator("#draft-status").textContent(), /无法保存草稿|刷新后可能丢失/);
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[1].name, exact: true }));

  await send(page);
  const saved = messageWith(page, "存储不可用仍保留照片。");
  await saved.waitFor();
  await checkSavedPhotoAsOriginal(page, saved, photos[1]);
  assert.equal(await saved.locator("img").count(), 1);
});

test("R71 切换草稿作用域后清理未保存图片的刷新保护", async t => {
  const page = await mobilePage(t, failDraftWritesScript);
  const text = "切换作用域前未保存的照片。";
  await composer(page).fill(text);
  await waitForSavedDraft(page, { text, category: "随手聊", files: 0 });
  await page.evaluate(() => { window.__failDraftWrites = true; });
  await attach(page, [photos[0]]);
  assert.match(await page.locator("#draft-status").textContent(), /无法保存草稿.*刷新后可能丢失/);
  await assertDecodedImage(page.locator("#draft-images").getByRole("img", { name: photos[0].name, exact: true }));

  await page.route("**/api/messages", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    data.draftScope = "f".repeat(64);
    await route.fulfill({ response, json: data });
  });
  await page.evaluate(() => document.getElementById("retry-load").click());
  await page.waitForFunction(() => document.getElementById("message-text").value === "" &&
    !document.getElementById("draft-images").querySelector("img"));
  assert.equal(await page.locator("#draft-images img").count(), 0);
  assert.equal(await page.locator("#draft-status").textContent(), "");

  await reloadWithoutDialog(page);
  await page.waitForFunction(() => document.getElementById("message-text").readOnly === false);
  assert.equal(await composer(page).inputValue(), "");
  assert.equal(await page.locator("#draft-images img").count(), 0);
  await page.unroute("**/api/messages");
});
