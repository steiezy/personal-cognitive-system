const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { runCleanups, stopService } = require("./helpers/browser-cleanup.cjs");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// 002-A 第一包浏览器自检：Vault 模式下按页面性质显示书签、正文、未存全、
// 待判断与失败；本地正文保留代码缩进、表格、引用、安全链接和图注；断站可读。
const project = path.resolve(__dirname, "..");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
  "base64"
);
const pngHash = createHash("sha256").update(png).digest("hex");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const richCode = "    function demo(a, b) {\n\treturn a + b;\n    }";
const richParagraph = "参考 文档 和后续说明。";
const richLinkStart = richParagraph.indexOf("文档");

let browser;
let server;
let vault;
let url;
let seeded;

async function waitForUrl(child, stderrRef) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Journal failed to start.\n" + stderrRef.value)), 10000);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderrRef.value += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const match = chunk.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Journal exited with status " + code + ".\n" + stderrRef.value));
    });
  });
}

async function seedArchiveVault(directory) {
  const load = name => import(pathToFileURL(path.join(project, name)).href);
  const [{ openVault }, { openArchive }, { handleApi }] = await Promise.all([
    load("vault.mjs"), load("archive.mjs"), load("api.mjs")
  ]);
  const vaultApi = await openVault(directory);
  let flakyCalls = 0;
  let retryToHomeCalls = 0;
  const archive = await openArchive({
    vault: vaultApi,
    vaultRoot: vaultApi.rootPath(),
    fetchArticle: async requestUrl => {
      const pathname = new URL(requestUrl).pathname;
      if (pathname === "/flaky") {
        flakyCalls++;
        throw Object.assign(new Error("http"), { code: "http_503" });
      }
      if (pathname === "/retry-to-home") {
        retryToHomeCalls++;
        if (retryToHomeCalls === 1) {
          return {
            title: "旧的部分正文",
            siteName: "合成站",
            sourceUrl: "https://blog.qatopic.dev/retry-to-home",
            blocks: [
              { type: "heading", level: 1, text: "旧的部分正文" },
              { type: "paragraph", text: "这是第一次保存的部分正文，稍后来源变成目录时仍应能从原消息打开。" },
              { type: "image", imageIndex: 0 }
            ],
            images: [{ alt: "缺图", src: "https://blog.qatopic.dev/bad.png", caption: "缺图图注" }],
            omittedImages: 0
          };
        }
        return {
          kind: "bookmark",
          title: "重试后的目录入口",
          description: "来源已变成目录",
          siteName: "合成站",
          sourceUrl: "https://blog.qatopic.dev/retry-to-home"
        };
      }
      if (pathname === "/home") {
        return {
          kind: "bookmark",
          title: "合成博客首页",
          description: "一个用于验收书签的合成站点首页",
          siteName: "合成站",
          sourceUrl: "https://blog.qatopic.dev/home"
        };
      }
      if (pathname === "/unknown") {
        return {
          kind: "uncertain",
          reasonCode: "classification_conflict",
          title: "未知页面",
          sourceUrl: "https://blog.qatopic.dev/unknown"
        };
      }
      if (pathname === "/partial") {
        return {
          title: "缺配图文章",
          siteName: "合成站",
          author: "合成作者",
          sourceUrl: "https://blog.qatopic.dev/partial",
          blocks: [
            { type: "heading", level: 1, text: "缺配图文章" },
            { type: "paragraph", text: "这篇文章包含一张保存成功的配图和一张暂时超时的配图，用来验证未存全提示与重试入口。" },
            { type: "image", imageIndex: 0 },
            { type: "image", imageIndex: 1 }
          ],
          images: [
            { alt: "正常配图", src: "https://blog.qatopic.dev/ok.png", caption: "正常图注" },
            { alt: "超时配图", src: "https://blog.qatopic.dev/bad.png", caption: "超时图注" }
          ],
          omittedImages: 0
        };
      }
      return {
        title: "合成文章标题",
        siteName: "合成站",
        author: "合成作者",
        publishedAt: "2025-03-01T10:00:00Z",
        sourceUrl: "https://blog.qatopic.dev/saved",
        blocks: [
          { type: "heading", level: 1, text: "合成文章标题" },
          { type: "paragraph", text: "第一段合成正文，用来验证断开原站后仍可在电脑打开本地副本。" },
          { type: "paragraph", text: richParagraph, links: [{ start: richLinkStart, end: richLinkStart + 2, href: "https://blog.qatopic.dev/docs" }] },
          { type: "quote", text: "引用段落保留原意。" },
          { type: "list", text: "第一步先确认问题。", ordered: true },
          { type: "list", text: "第二步阅读原文。", ordered: true },
          { type: "list", text: "第三步保存副本。", ordered: true },
          { type: "code", text: richCode },
          { type: "code", text: richCode },
          { type: "table", rows: [["概念", "说明"], ["组件", "界面单元"]], headerRows: 1, caption: "表：概念速查" },
          { type: "image", imageIndex: 0 },
          { type: "paragraph", text: "第二段正文结尾。" }
        ],
        images: [{ alt: "合成配图", src: "https://blog.qatopic.dev/pic.png", caption: "合成图注：结构" }],
        omittedImages: 0
      };
    },
    fetchImage: async imageUrl => {
      if (imageUrl.includes("/bad.png")) {
        throw Object.assign(new Error("timeout"), { code: "timeout" });
      }
      return { type: "image/png", body: png, size: png.length, sha256: pngHash };
    }
  });
  const env = { JOURNAL: vaultApi, ARCHIVE: archive.capability };
  async function postSeeded(text) {
    const form = new FormData();
    form.set("id", crypto.randomUUID());
    form.set("text", text);
    form.set("category", "随手聊");
    const response = await handleApi(new Request("http://127.0.0.1/api/messages", { method: "POST", headers: { "oai-authenticated-user-id": "local-owner" }, body: form }), env);
    assert.equal(response.status, 201, "seed message " + text);
    return response.json();
  }
  const savedText = "以后复盘用 https://blog.qatopic.dev/saved?token=secret#frag";
  const failedText = "抓取失败 https://blog.qatopic.dev/flaky";
  const bookmarkText = "只留网址 https://blog.qatopic.dev/home";
  const uncertainText = "待判断 https://blog.qatopic.dev/unknown";
  const partialText = "未存全 https://blog.qatopic.dev/partial";
  const retryHomeText = "旧稿重试 https://blog.qatopic.dev/retry-to-home?from=feed#frag";
  const saved = await postSeeded(savedText);
  const failed = await postSeeded(failedText);
  const bookmark = await postSeeded(bookmarkText);
  const uncertain = await postSeeded(uncertainText);
  const partial = await postSeeded(partialText);
  const retryHome = await postSeeded(retryHomeText);
  const expected = new Map([
    [saved.message.id, "saved"],
    [failed.message.id, "failed"],
    [bookmark.message.id, "bookmark"],
    [uncertain.message.id, "uncertain"],
    [partial.message.id, "partial"],
    [retryHome.message.id, "partial"]
  ]);
  for (let attempt = 0; attempt < 200; attempt++) {
    let settled = true;
    for (const [id, status] of expected) {
      const row = await archive.capability.activity({ scope: "local-owner", messageId: id });
      if (row.activity?.links?.[0]?.status !== status) { settled = false; break; }
    }
    if (settled) break;
    await sleep(20);
  }
  for (const [id, status] of expected) {
    const row = await archive.capability.activity({ scope: "local-owner", messageId: id });
    assert.equal(row.activity?.links?.[0]?.status, status, "seed status " + status);
  }
  assert.equal(flakyCalls, 1);
  const retryHomeInitial = await archive.capability.activity({ scope: "local-owner", messageId: retryHome.message.id });
  const oldRetryHomeSnapshotId = retryHomeInitial.activity.links[0].snapshotId;
  const retriedHome = await archive.capability.retryFailed({
    scope: "local-owner", messageId: retryHome.message.id,
    revision: retryHomeInitial.activity.revision, linkIndex: 0
  });
  assert.equal(retriedHome.status, 200, JSON.stringify(retriedHome));
  assert.equal(retriedHome.activity.links[0].status, "pending");
  assert.equal(retriedHome.activity.links[0].previousSnapshotId, oldRetryHomeSnapshotId);
  let retryHomeSettled = false;
  for (let attempt = 0; attempt < 200; attempt++) {
    const row = await archive.capability.activity({ scope: "local-owner", messageId: retryHome.message.id });
    const link = row.activity?.links?.[0];
    if (link?.status === "bookmark") {
      assert.equal(link.previousSnapshotId, oldRetryHomeSnapshotId);
      retryHomeSettled = true;
      break;
    }
    await sleep(20);
  }
  assert.equal(retryHomeSettled, true, "seed retry-to-home should become bookmark");
  await archive.close();
  return {
    savedText, failedText, bookmarkText, uncertainText, partialText, retryHomeText,
    oldRetryHomeSnapshotId,
    savedId: saved.message.id, failedId: failed.message.id,
    bookmarkId: bookmark.message.id, uncertainId: uncertain.message.id, partialId: partial.message.id
  };
}

before(async () => {
  vault = await mkdtemp(path.join(tmpdir(), "shiji-archive-browser-"));
  seeded = await seedArchiveVault(vault);
  server = spawn(process.execPath, ["local.mjs"], {
    cwd: project,
    env: createServiceEnv({ PORT: "0", JOURNAL_VAULT: vault }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  url = await waitForUrl(server, { value: "" });
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  await runCleanups([
    () => browser?.close(),
    () => stopService(server, "archive.browser after hook: Journal"),
    () => vault && rm(vault, { recursive: true, force: true, maxRetries: 5 })
  ]);
});

async function mobilePage(t) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  context.setDefaultTimeout(8000);
  const errors = [];
  const requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(request.url()));
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  return { page, requests };
}

function articleWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

test("002-A Vault 归档：书签、正文结构化副本、搜索找回、失败、待判断与未存全入口", async t => {
  const { page, requests } = await mobilePage(t);
  const originalLink = "https://blog.qatopic.dev/saved?token=secret#frag";
  const savedArticle = articleWith(page, seeded.savedText);
  await savedArticle.waitFor();
  const originalAnchor = savedArticle.getByRole("link", { name: originalLink, exact: true });
  assert.equal(await originalAnchor.getAttribute("href"), originalLink);
  assert.match(await savedArticle.locator(".meta time").getAttribute("datetime"), /^\d{4}-\d{2}-\d{2}T/);
  const savedPanel = savedArticle.locator(".message-archive");
  await savedPanel.locator(".archive-state-saved").waitFor();
  assert.match(await savedPanel.locator(".archive-state").textContent(), /已保存服务器副本 · 保存于/);
  await noHorizontalScroll(page);

  await savedPanel.getByRole("link", { name: "打开本地正文" }).tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: "合成文章标题" }).waitFor();
  const meta = await page.locator(".archive-snapshot-meta").textContent();
  assert.match(meta, /服务器副本 · 保存于/);
  assert.match(meta, /作者：合成作者/);
  assert.match(meta, /发布：2025-03-01T10:00:00Z/);
  assert.equal(await page.locator(".archive-snapshot-body .archive-block-heading").filter({ hasText: "合成文章标题" }).count(), 1);
  const inlineLink = page.locator(".archive-inline-link", { hasText: "文档" });
  assert.equal(await inlineLink.getAttribute("href"), "https://blog.qatopic.dev/docs");
  assert.equal(await inlineLink.getAttribute("target"), "_blank");
  assert.match(await inlineLink.getAttribute("rel"), /noopener/);
  assert.equal(await page.locator(".archive-block-quote").textContent(), "引用段落保留原意。");
  assert.equal(await page.locator("ol.archive-block-list").count(), 1);
  assert.deepEqual(await page.locator("ol.archive-block-list > li").allTextContents(), [
    "第一步先确认问题。", "第二步阅读原文。", "第三步保存副本。"
  ]);
  assert.deepEqual(await page.locator(".archive-block-code code").allTextContents(), [richCode, richCode]);
  assert.equal(await page.locator(".archive-table caption").textContent(), "表：概念速查");
  assert.deepEqual(await page.locator(".archive-table th").allTextContents(), ["概念", "说明"]);
  assert.deepEqual(await page.locator(".archive-table td").allTextContents(), ["组件", "界面单元"]);
  const image = page.locator(".archive-figure img");
  await image.waitFor();
  const src = await image.getAttribute("src");
  assert.equal(new URL(src).origin, new URL(page.url()).origin);
  assert.match(new URL(src).pathname, /^\/api\/archives\/[0-9a-f-]+\/images\/0$/);
  assert.equal(await page.locator(".archive-figcaption").textContent(), "合成图注：结构");
  const imageResponse = await page.request.get(new URL(src, page.url()).href);
  assert.ok(imageResponse.ok());
  assert.deepEqual(await imageResponse.body(), png);
  await noHorizontalScroll(page);
  await page.getByRole("link", { name: "返回原来的记录" }).tap();
  await page.locator("article.message.located").filter({ hasText: seeded.savedText }).waitFor();

  // 搜索附言找回同一条消息并再次打开本地正文。
  await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
  await page.getByRole("searchbox", { name: "搜索聊天" }).fill("以后复盘用");
  await page.getByRole("button", { name: "查找" }).tap();
  const searchArticle = articleWith(page, seeded.savedText);
  await searchArticle.waitFor();
  await searchArticle.locator(".archive-state-saved").waitFor();
  await searchArticle.getByRole("link", { name: "打开本地正文" }).tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: "合成文章标题" }).waitFor();

  // 抓取失败的链接保留原话和原因，只显示重试入口。
  await page.evaluate(() => { location.hash = "#chat?category=随手聊"; });
  const failedArticle = articleWith(page, seeded.failedText);
  await failedArticle.waitFor();
  const failedPanel = failedArticle.locator(".message-archive");
  await failedPanel.locator(".archive-state-failed").waitFor();
  assert.match(await failedPanel.locator(".archive-state").textContent(), /未保存服务器副本：网站返回错误（HTTP 503）。/);
  assert.equal(await failedPanel.getByRole("button", { name: "重试", exact: true }).count(), 1);
  assert.equal(await failedPanel.getByRole("link", { name: "打开本地正文" }).count(), 0);

  // 带「只留网址」附言的首页仍按页面性质显示已收藏，不展示正文入口或转存按钮。
  const bookmarkArticle = articleWith(page, seeded.bookmarkText);
  await bookmarkArticle.waitFor();
  const bookmarkPanel = bookmarkArticle.locator(".message-archive");
  await bookmarkPanel.locator(".archive-state-bookmark").waitFor();
  assert.equal(await bookmarkPanel.locator(".archive-state").textContent(), "已收藏");
  assert.equal(await bookmarkPanel.locator(".archive-bookmark-title").textContent(), "合成博客首页");
  assert.equal(await bookmarkPanel.locator(".archive-bookmark-desc").textContent(), "一个用于验收书签的合成站点首页");
  assert.equal(await bookmarkPanel.getByRole("link", { name: "打开本地正文" }).count(), 0);
  assert.equal(await bookmarkPanel.getByRole("button", { name: "转存正文", exact: true }).count(), 0);
  assert.equal(await bookmarkPanel.getByRole("button", { name: "重新判断", exact: true }).count(), 0);

  // 旧副本重试后来源变成目录：最新状态为已收藏，同时仍可从原消息打开上次保存的正文。
  const previousArticle = articleWith(page, seeded.retryHomeText);
  await previousArticle.waitFor();
  const previousPanel = previousArticle.locator(".message-archive");
  await previousPanel.locator(".archive-state-bookmark").waitFor();
  assert.equal(await previousPanel.locator(".archive-bookmark-title").textContent(), "重试后的目录入口");
  assert.match(await previousPanel.locator(".archive-previous-note").textContent(), /上次保存的正文仍可打开（未存全）/);
  const previousLink = previousPanel.getByRole("link", { name: "打开上一次副本" });
  assert.equal(await previousLink.count(), 1);
  assert.ok((await previousLink.getAttribute("href")).includes(seeded.oldRetryHomeSnapshotId));
  await previousLink.tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: "旧的部分正文" }).waitFor();
  assert.match(await page.locator(".archive-snapshot-warning").textContent(), /未存全，缺少 1 张配图/);
  assert.match(await page.locator(".archive-missing-image").textContent(), /配图未存全：缺图图注/);
  await page.getByRole("link", { name: "返回原来的记录" }).tap();
  await page.locator("article.message.located").filter({ hasText: seeded.retryHomeText }).waitFor();

  // 暂不确定：保留链接与原因，可手动转存或重新判断。
  const uncertainArticle = articleWith(page, seeded.uncertainText);
  await uncertainArticle.waitFor();
  const uncertainPanel = uncertainArticle.locator(".message-archive");
  await uncertainPanel.locator(".archive-state-uncertain").waitFor();
  const uncertainText = await uncertainPanel.locator(".archive-state").textContent();
  assert.match(uncertainText, /待判断：尚未存正文/);
  assert.match(uncertainText, /页面特征不一致/);
  assert.equal(await uncertainPanel.getByRole("button", { name: "转存正文", exact: true }).count(), 1);
  assert.equal(await uncertainPanel.getByRole("button", { name: "重新判断", exact: true }).count(), 1);
  assert.equal(await uncertainPanel.getByRole("link", { name: "打开本地正文" }).count(), 0);

  // 未存全：可打开部分副本，缺图与图注标明，并提供重试入口。
  const partialArticle = articleWith(page, seeded.partialText);
  await partialArticle.waitFor();
  const partialPanel = partialArticle.locator(".message-archive");
  await partialPanel.locator(".archive-state-partial").waitFor();
  const partialState = await partialPanel.locator(".archive-state").textContent();
  assert.match(partialState, /未存全/);
  assert.match(partialState, /缺少 1 张配图/);
  assert.equal(await partialPanel.getByRole("button", { name: "重试", exact: true }).count(), 1);
  await partialPanel.getByRole("link", { name: "打开本地正文" }).tap();
  await page.locator(".archive-snapshot-title").filter({ hasText: "缺配图文章" }).waitFor();
  assert.match(await page.locator(".archive-snapshot-warning").textContent(), /未存全，缺少 1 张配图/);
  assert.equal(await page.locator(".archive-figcaption").first().textContent(), "正常图注");
  assert.match(await page.locator(".archive-missing-image").textContent(), /配图未存全：超时图注/);

  for (const requestUrl of requests) {
    assert.ok(requestUrl.startsWith(url), "不应请求外部资源：" + requestUrl);
  }
  assert.equal(requests.some(requestUrl => requestUrl.includes("blog.qatopic.dev") || requestUrl.includes("example.com")), false);
});
