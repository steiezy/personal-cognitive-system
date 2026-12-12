const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, readdir, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");

// 第七阶段补充验收（Orca）：R34–R37 的独立浏览器复核。
// 覆盖开发侧用例未覆盖的点：修订后旧来源的反向入口消失、旧版来源顺序与定位、
// 服务已保存但响应丢失后实际点重试只保存一次、原记录移走后的「原记录不可用」、
// SQLite 模式直接打开结论路由的提示。
const project = path.resolve(__dirname, "..");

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
  vault = await mkdtemp(path.join(tmpdir(), "shiji-conclusions-qa-"));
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

async function apiMessage(target, text, category) {
  const body = new FormData();
  body.set("id", crypto.randomUUID());
  body.set("text", text);
  body.set("category", category);
  const response = await fetch(target + "/api/messages", { method: "POST", body });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload.message;
}

async function apiConclusion(target, { conclusionId = crypto.randomUUID(), revisionId, baseVersion, text, sourceIds }) {
  const response = await fetch(target + "/api/conclusions/" + conclusionId + "/revisions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revisionId: revisionId || crypto.randomUUID(), baseVersion, text, sourceIds }),
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload.version;
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

test("R35/R36 修订后旧来源不再显示反向入口，旧版按原顺序展示三条依据并可逐条定位", async t => {
  const aText = "补充验收依据甲：最早的原话。";
  const bText = "补充验收依据乙：第二条原话。";
  const cText = "补充验收依据丙：第三条原话。";
  const dText = "补充验收反例丁：后加入的记录。";
  const unrelatedText = "补充验收无关记录：没有结论引用。";
  const a = await apiMessage(url, aText, "随手聊");
  const b = await apiMessage(url, bText, "随手聊");
  const c = await apiMessage(url, cText, "随手聊");
  const d = await apiMessage(url, dText, "随手聊");
  await apiMessage(url, unrelatedText, "随手聊");

  const conclusionId = crypto.randomUUID();
  const firstText = "补充验收第一版判断：甲乙丙。";
  await apiConclusion(url, { conclusionId, revisionId: conclusionId, baseVersion: 0, text: firstText, sourceIds: [a.id, b.id, c.id] });
  const secondText = "补充验收第二版判断：乙丙丁。";
  await apiConclusion(url, { conclusionId, baseVersion: 1, text: secondText, sourceIds: [b.id, c.id, d.id] });

  const page = await mobilePage(t);
  await messageWith(page, aText).waitFor();
  // 被移除的依据甲不再反向引用这条结论；当前依据与无关记录的表现符合预期。
  assert.equal(await messageWith(page, aText).locator(".conclusion-references").count(), 0);
  for (const text of [bText, cText, dText]) {
    const panel = messageWith(page, text).locator(".conclusion-references");
    await panel.waitFor();
    assert.equal(await panel.getByRole("link").count(), 1);
    assert.match(await panel.textContent(), new RegExp(secondText));
  }
  assert.equal(await messageWith(page, unrelatedText).locator(".conclusion-references").count(), 0);

  // 当前版来源顺序为乙、丙、丁。
  await page.getByRole("navigation").getByRole("link", { name: "结论" }).tap();
  await page.locator(".conclusion-row").filter({ hasText: secondText }).tap();
  await page.locator(".conclusion-text").filter({ hasText: secondText }).waitFor();
  assert.deepEqual(await page.locator(".conclusion-source .source-excerpt").allTextContents(), [bText, cText, dText]);

  // 旧版仍按原顺序展示甲、乙、丙，并能逐条定位回原话。
  await page.getByRole("link", { name: /^版本 1 · / }).tap();
  await page.getByText("旧版本", { exact: true }).waitFor();
  assert.equal(await page.locator(".conclusion-text").textContent(), firstText);
  assert.deepEqual(await page.locator(".conclusion-source .source-excerpt").allTextContents(), [aText, bText, cText]);
  for (const text of [aText, bText, cText]) {
    await page.locator(".conclusion-source").filter({ hasText: text }).getByRole("link", { name: "定位到这条消息" }).tap();
    await messageWith(page, text).getByText("已定位", { exact: true }).waitFor();
    await page.getByRole("link", { name: "返回结论" }).tap();
    await page.locator(".conclusion-text").filter({ hasText: secondText }).waitFor();
    await page.getByRole("link", { name: /^版本 1 · / }).tap();
    await page.getByText("旧版本", { exact: true }).waitFor();
    assert.deepEqual(await page.locator(".conclusion-source .source-excerpt").allTextContents(), [aText, bText, cText]);
  }
  await page.getByRole("link", { name: "回到当前版本" }).waitFor();
  await noHorizontalScroll(page);
});

test("R37 服务已保存但响应丢失后重试，只保存一版并进入详情", async t => {
  const aText = "重试补充依据甲。";
  const bText = "重试补充依据乙。";
  const a = await apiMessage(url, aText, "随手聊");
  const b = await apiMessage(url, bText, "随手聊");

  const page = await mobilePage(t, url + "/#conclusion?ids=" + a.id + "," + b.id);
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  assert.equal(await page.locator(".editor-source").count(), 2);
  const text = "响应丢失后重试只应保存一次的判断。";
  await judgment.fill(text);

  let dropped = false;
  await page.route("**/api/conclusions/*/revisions", async route => {
    if (dropped) return route.continue();
    dropped = true;
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: "保存结论" }).tap();
  const status = page.locator(".conclusion-status");
  await page.waitForFunction(() => document.querySelector(".conclusion-status")?.textContent);
  assert.equal(await judgment.inputValue(), text, "失败后保留输入");
  assert.ok(await status.textContent(), "失败后有提示");

  // 服务实际已保存第一版。
  const { conclusions } = await (await page.request.get(url + "/api/conclusions")).json();
  const saved = conclusions.find(conclusion => conclusion.text === text);
  assert.ok(saved, "第一次提交已达服务端");
  assert.equal(saved.version, 1);

  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: text }).waitFor();
  assert.match(await page.locator(".conclusion-meta").textContent(), /版本 1/);
  assert.equal(await page.locator(".conclusion-version-list li").count(), 1);
  const detail = await (await page.request.get(url + "/api/conclusions/" + saved.conclusionId)).json();
  assert.equal(detail.versions.length, 1);
  assert.deepEqual(detail.versions[0].sourceIds, [a.id, b.id]);
  const files = (await readdir(path.join(vault, "conclusions"))).filter(name => name.endsWith(".md"));
  assert.equal(files.filter(name => name === saved.conclusionId + ".md").length, 1);
  await noHorizontalScroll(page);
});

test("R34/R36 来源记录被移走后显示「原记录不可用」，历史引用与其余来源仍可读", async t => {
  const goneText = "随后被移走的来源记录。";
  const keptText = "仍然存在的来源记录。";
  const gone = await apiMessage(url, goneText, "随手聊");
  const kept = await apiMessage(url, keptText, "随手聊");
  const conclusionId = crypto.randomUUID();
  const text = "引用两条记录、随后丢失一条来源的判断。";
  await apiConclusion(url, { conclusionId, revisionId: conclusionId, baseVersion: 0, text, sourceIds: [gone.id, kept.id] });

  await rm(path.join(vault, "records", gone.id + ".md"));

  const page = await mobilePage(t, url + "/#conclusion?id=" + conclusionId);
  await page.locator(".conclusion-text").filter({ hasText: text }).waitFor();
  const cards = page.locator(".conclusion-source");
  assert.equal(await cards.count(), 2);
  assert.match(await cards.nth(0).textContent(), /原记录不可用/);
  assert.equal(await cards.nth(0).getByRole("link", { name: "定位到这条消息" }).count(), 0);
  assert.match(await cards.nth(1).textContent(), new RegExp(keptText));
  await cards.nth(1).getByRole("link", { name: "定位到这条消息" }).tap();
  await messageWith(page, keptText).getByText("已定位", { exact: true }).waitFor();
  await page.getByRole("link", { name: "返回结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: text }).waitFor();
  assert.equal(await page.locator(".conclusion-version-list li").count(), 1);
});

test("R34 SQLite 模式：结论入口隐藏，直接打开结论路由提示不支持，原有记录可读", async t => {
  const data = await mkdtemp(path.join(tmpdir(), "shiji-conclusions-qa-sqlite-"));
  const sqlite = await startJournal({ JOURNAL_DATA: data });
  t.after(async () => {
    await stopJournal(sqlite);
    await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const legacyText = "SQLite 补充验收记录仍可读。";
  await apiMessage(sqlite.base, legacyText, "随手聊");
  assert.equal((await fetch(sqlite.base + "/api/conclusions")).status, 404);

  const page = await mobilePage(t, sqlite.base);
  await messageWith(page, legacyText).waitFor();
  assert.equal(await page.getByRole("navigation").getByRole("link", { name: "结论" }).count(), 0);
  await page.evaluate(() => { location.hash = "#conclusions"; });
  await page.getByText("当前模式暂不支持结论", { exact: true }).waitFor();
  await noHorizontalScroll(page);
});
