const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, readdir, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 第七阶段补充验收（Orca）：R34–R37 的独立浏览器复核。
// 覆盖开发侧用例未覆盖的点：修订后旧来源的反向入口消失、旧版来源顺序与定位、
// 服务已保存但响应丢失后实际点重试只保存一次、原记录移走后的「原记录不可用」、
// SQLite 模式直接打开结论路由的提示。
const project = path.resolve(__dirname, "..");

// Windows 的动态端口范围从 1024 起，PORT=0 偶尔会分到 Node fetch 拒绝的端口；拿到时重试。
const blockedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080
]);
function blockedPort(base) {
  return blockedPorts.has(Number(new URL(base).port));
}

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
  const env = createServiceEnv({ PORT: "0", ...overrides });
  const child = spawn(process.execPath, ["local.mjs"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  const base = await waitForUrl(child, { value: "" });
  if (blockedPort(base)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await once(child, "close");
    return startJournal(overrides);
  }
  return { child, base };
}

async function stopJournal(target) {
  if (!target?.child?.pid || target.child.exitCode !== null || target.child.signalCode !== null) return;
  const closed = once(target.child, "close");
  target.child.kill();
  await require("./helpers/trace-shutdown.cjs")(target.child, closed, browser);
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
    body: JSON.stringify({
      revisionId: revisionId || (baseVersion === 0 ? conclusionId : crypto.randomUUID()),
      baseVersion, text, sourceIds,
    }),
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
  // “正在保存…” 也是非空提示。等首次响应被丢弃、页面恢复可重试后再查服务端。
  const failed = page.waitForEvent("requestfailed", {
    predicate: request => request.method() === "POST" &&
      /^\/api\/conclusions\/[^/]+\/revisions$/.test(new URL(request.url()).pathname)
  });
  const save = page.getByRole("button", { name: "保存结论" });
  await save.tap();
  await failed;
  await save.and(page.locator(":enabled")).waitFor();
  const status = page.locator(".conclusion-status");
  assert.equal(await judgment.inputValue(), text, "失败后保留输入");
  assert.ok(await status.textContent(), "失败后有提示");

  // 服务实际已保存第一版。
  const { conclusions } = await (await page.request.get(url + "/api/conclusions")).json();
  const saved = conclusions.find(conclusion => conclusion.text === text);
  assert.ok(saved, "第一次提交已达服务端");
  assert.equal(saved.version, 1);

  await save.tap();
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

// 审查修复复验（R38–R41）：编辑器状态、首版标识与列表失败重试。
function holdRoute(route) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const done = (async () => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  })();
  return { release: () => { release(); return done; }, done };
}

test("R38 保存 A 后切到 B，A 晚到的 201 不清空也不阻断 B 保存", async t => {
  const a1Text = "迟到响应依据甲一。";
  const a2Text = "迟到响应依据甲二。";
  const b1Text = "迟到响应依据乙一。";
  const b2Text = "迟到响应依据乙二。";
  const a1 = await apiMessage(url, a1Text, "随手聊");
  const a2 = await apiMessage(url, a2Text, "随手聊");
  const b1 = await apiMessage(url, b1Text, "随手聊");
  const b2 = await apiMessage(url, b2Text, "随手聊");

  const page = await mobilePage(t, url + "/#conclusion?ids=" + a1.id + "," + a2.id);
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  const aText = "A 的迟到保存判断。";
  await judgment.fill(aText);

  let held;
  await page.route("**/api/conclusions/*/revisions", async route => {
    if (!held) {
      held = holdRoute(route);
      await held.done;
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-status").filter({ hasText: "正在保存" }).waitFor();

  // 保存未返回时切到 B 编辑器并输入。
  await page.evaluate(ids => { location.hash = "#conclusion?ids=" + ids; }, b1.id + "," + b2.id);
  const bJudgment = page.getByRole("textbox", { name: "判断", exact: true });
  await bJudgment.waitFor();
  const bText = "B 在 A 迟到期间写下的判断。";
  await bJudgment.fill(bText);
  assert.equal(await page.locator(".editor-source").count(), 2);

  const listLoaded = page.waitForResponse(response =>
    response.request().method() === "GET" && response.url().endsWith("/api/conclusions") && response.status() === 200);
  held.release();
  await held.done;
  await listLoaded;

  // A 的迟到响应只刷新列表，不清空 B 的编辑器。
  assert.equal(await bJudgment.inputValue(), bText);
  assert.equal(await page.locator(".editor-source").count(), 2);

  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: bText }).waitFor();
  assert.match(await page.locator(".conclusion-meta").textContent(), /版本 1/);
  const { conclusions } = await (await page.request.get(url + "/api/conclusions")).json();
  assert.ok(conclusions.some(conclusion => conclusion.text === aText), "A 已保存且列表刷新后可见");
  assert.ok(conclusions.some(conclusion => conclusion.text === bText), "B 也保存成功");
  await noHorizontalScroll(page);
});

test("R39 保存未返回时改正文并移除依据，201 后保留修改并保存为第二版", async t => {
  const keepText = "编辑中保留的依据。";
  const dropText = "编辑中移除的依据。";
  const keep = await apiMessage(url, keepText, "随手聊");
  const drop = await apiMessage(url, dropText, "随手聊");

  const page = await mobilePage(t, url + "/#conclusion?ids=" + keep.id + "," + drop.id);
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  const firstText = "保存中修改前的判断。";
  await judgment.fill(firstText);

  let held;
  await page.route("**/api/conclusions/*/revisions", async route => {
    if (!held) {
      held = holdRoute(route);
      await held.done;
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-status").filter({ hasText: "正在保存" }).waitFor();

  const secondText = "保存中修改后的判断。";
  await judgment.fill(secondText);
  await page.locator(".editor-source").filter({ hasText: dropText })
    .getByRole("button", { name: /^移除依据/ }).tap();
  assert.equal(await page.locator(".editor-source").count(), 1);

  held.release();
  await held.done;
  await page.locator(".conclusion-status")
    .filter({ hasText: "版本 1 已保存；还有未保存的修改，请再次保存。" }).waitFor();
  assert.equal(await judgment.inputValue(), secondText, "已保存版本不覆盖输入");
  assert.equal(await page.locator(".editor-source").count(), 1, "已移除的依据不被恢复");

  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: secondText }).waitFor();
  assert.match(await page.locator(".conclusion-meta").textContent(), /版本 2/);
  assert.equal(await page.locator(".conclusion-source").count(), 1);
  assert.match(await page.locator(".conclusion-sources").textContent(), new RegExp(keepText));
  assert.doesNotMatch(await page.locator(".conclusion-sources").textContent(), new RegExp(dropText));

  const conclusionId = await page.evaluate(() => location.hash.match(/id=([0-9a-f-]+)/)[1]);
  const detail = await (await page.request.get(url + "/api/conclusions/" + conclusionId)).json();
  assert.deepEqual(detail.versions.map(version => version.version), [2, 1]);
  assert.equal(detail.versions[1].text, firstText);
  assert.deepEqual(detail.versions[1].sourceIds, [keep.id, drop.id]);
  assert.equal(detail.versions[0].text, secondText);
  assert.deepEqual(detail.versions[0].sourceIds, [keep.id]);
  await noHorizontalScroll(page);
});

test("R40 首版提交失败后修改正文再保存，只有一个版本且两个 ID 相同", async t => {
  const aText = "首版失败依据甲。";
  const bText = "首版失败依据乙。";
  const a = await apiMessage(url, aText, "随手聊");
  const b = await apiMessage(url, bText, "随手聊");

  const page = await mobilePage(t, url + "/#conclusion?ids=" + a.id + "," + b.id);
  const judgment = page.getByRole("textbox", { name: "判断", exact: true });
  await judgment.waitFor();
  const failedText = "第一次提交失败的判断。";
  await judgment.fill(failedText);

  let failed = false;
  await page.route("**/api/conclusions/*/revisions", async route => {
    if (!failed) {
      failed = true;
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.waitForFunction(() => document.querySelector(".conclusion-status")?.textContent);
  assert.equal(await judgment.inputValue(), failedText, "失败后保留输入");

  const retryText = "失败后修改再提交的判断。";
  await judgment.fill(retryText);
  await page.getByRole("button", { name: "保存结论" }).tap();
  await page.locator(".conclusion-text").filter({ hasText: retryText }).waitFor();
  assert.match(await page.locator(".conclusion-meta").textContent(), /版本 1/);
  assert.equal(await page.locator(".conclusion-version-list li").count(), 1);

  const conclusionId = await page.evaluate(() => location.hash.match(/id=([0-9a-f-]+)/)[1]);
  const detail = await (await page.request.get(url + "/api/conclusions/" + conclusionId)).json();
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.versions[0].text, retryText);
  assert.equal(detail.versions[0].revisionId, conclusionId);
  assert.equal(detail.versions[0].conclusionId, conclusionId);
  await noHorizontalScroll(page);
});

test("R41 结论列表加载失败显示错误与重试，恢复后结论与反向入口可用", async t => {
  const sourceText = "列表故障依据记录。";
  const conclusionText = "列表故障判断。";
  const source = await apiMessage(url, sourceText, "随手聊");
  await apiConclusion(url, { baseVersion: 0, text: conclusionText, sourceIds: [source.id] });

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route("**/api/conclusions", route => route.abort());
  assert.equal((await page.goto(url))?.status(), 200);

  // 聊天页显示列表更新失败横幅与重试。
  const banner = page.locator(".conclusion-load-error");
  await banner.waitFor();
  assert.match(await banner.textContent(), /反向链接可能不完整/);
  await banner.getByRole("button", { name: "重试" }).waitFor();

  // 列表页显示读取失败与重试，而不是空列表。
  await page.evaluate(() => { location.hash = "#conclusions"; });
  await page.getByText("结论暂时无法读取", { exact: true }).waitFor();
  assert.equal(await page.getByText("还没有结论", { exact: true }).count(), 0);

  await page.unroute("**/api/conclusions");
  await page.getByRole("button", { name: "重试" }).tap();
  await page.locator(".conclusion-row").filter({ hasText: conclusionText }).waitFor();
  assert.equal(await page.locator(".conclusion-load-error").count(), 0);
  await noHorizontalScroll(page);
});
