import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ReleaseError } from "./release-error.mjs";
import { sha256Hex } from "./release-manifest.mjs";

const ENV_ALLOWLIST = new Set([
  "PATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "LANG", "LC_ALL"
]);

// Windows and Chromium reserve a set of ports; retry if PORT=0 picks one of them.
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080
]);

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGN412UHRAwQCgAytgbZMlS/zQAAAABJRU5ErkJggg==",
  "base64"
);

export function createReleaseEnv(overrides = {}, baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    if (ENV_ALLOWLIST.has(key.toUpperCase())) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === key.toUpperCase()) delete env[existing];
    }
    env[key] = String(value);
  }
  return env;
}

function isInside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export async function extractReleaseEntries(entries, targetDir) {
  await mkdir(targetDir, { recursive: true });
  const existing = await readdir(targetDir);
  if (existing.length) {
    throw new ReleaseError("R56", `release extraction directory is not empty: ${targetDir}`);
  }
  const root = path.resolve(targetDir);
  for (const relative of [...entries.keys()].sort()) {
    const parts = relative.split("/");
    if (!parts.length || parts.some(part => !part || part === "." || part === "..")) {
      throw new ReleaseError("R56", `release archive entry escapes extraction root: ${relative}`);
    }
    const destination = path.resolve(root, ...parts);
    if (!isInside(root, destination)) {
      throw new ReleaseError("R56", `release archive entry escapes extraction root: ${relative}`);
    }
    const parent = path.dirname(destination);
    await mkdir(parent, { recursive: true });
    const parentInfo = await lstat(parent);
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new ReleaseError("R56", `release extraction parent is not a real directory: ${relative}`);
    }
    await writeFile(destination, entries.get(relative), { flag: "wx", mode: 0o644 });
  }
}

export async function snapshotTree(root) {
  const rows = [];
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        throw new ReleaseError("R57", `extracted release contains a symbolic link: ${relative}`);
      }
      if (info.isDirectory()) {
        await walk(absolute, relative);
      } else if (info.isFile()) {
        const data = await readFile(absolute);
        rows.push(`${relative}\t${data.length}\t${sha256Hex(data)}`);
      } else {
        throw new ReleaseError("R57", `extracted release contains a non-regular file: ${relative}`);
      }
    }
  }
  await walk(root, "");
  return rows;
}

function runNode(args, { cwd, env, timeout = 15000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      reject(new ReleaseError("R57", `node probe timed out: ${args.join(" ")}`));
    }, timeout);
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export async function assertDependencyResolution(extractedDir, dependencies) {
  const root = path.resolve(extractedDir);
  for (const dep of dependencies) {
    const expectedRoot = path.resolve(root, ...dep.path.split("/"));
    // Nested dependencies are only visible from the package directory that owns them.
    const segments = dep.path.split("/");
    const probeDir = path.resolve(root, ...segments.slice(0, segments.lastIndexOf("node_modules")));
    const code = `console.log(import.meta.resolve(${JSON.stringify(dep.name)}))`;
    let result;
    try {
      result = await runNode(["--input-type=module", "--eval", code], { cwd: probeDir, env: createReleaseEnv() });
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new ReleaseError("R56", `cannot probe runtime dependency ${dep.name} inside extracted release: ${error?.message ?? error}`);
    }
    if (result.code !== 0) {
      throw new ReleaseError(
        "R56",
        `runtime dependency ${dep.name} cannot be resolved inside extracted release: ${(result.stderr || result.stdout).trim()}`
      );
    }
    const resolvedUrl = result.stdout.trim().split(/\r?\n/).pop();
    let resolvedPath;
    try {
      resolvedPath = fileURLToPath(resolvedUrl);
    } catch {
      throw new ReleaseError("R56", `runtime dependency ${dep.name} resolved to an invalid URL: ${resolvedUrl}`);
    }
    if (!isInside(expectedRoot, resolvedPath)) {
      throw new ReleaseError(
        "R56",
        `runtime dependency ${dep.name} resolved outside the extracted release (${resolvedPath}); borrowing parent node_modules or source is blocked`
      );
    }
  }
}

function blockedPort(base) {
  return BLOCKED_PORTS.has(Number(new URL(base).port));
}

async function stopServer(server) {
  if (!server?.child) return;
  const { child } = server;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve("timeout"), 5000);
  });
  const result = await Promise.race([closed, timeout]);
  clearTimeout(timer);
  if (result === "timeout" && child.exitCode === null && child.signalCode === null) {
    const forced = once(child, "close");
    child.kill("SIGKILL");
    await forced;
  } else if (result !== "timeout") {
    await closed;
  }
}

function waitForReady(child, getStderr) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let settled = false;
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("error", onError);
      child.off("close", onClose);
      if (error) reject(error);
      else resolve(url);
    };
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      const match = /Journal ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(stdout);
      if (match) finish(null, match[1]);
    });
    const timer = setTimeout(() => {
      finish(new ReleaseError("R57", `release service did not start within 15s: ${getStderr().trim()}`));
    }, 15000);
    const onError = error => finish(new ReleaseError("R57", `release service failed to spawn: ${error?.message ?? error}`));
    const onClose = code => finish(new ReleaseError("R57", `release service exited before ready (code ${code}): ${getStderr().trim()}`));
    child.once("error", onError);
    child.once("close", onClose);
  });
}

async function startReleaseServer({ extractedDir, overrides }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const guard = new URL("./release-imports.mjs", import.meta.url);
    const child = spawn(process.execPath, ["--import", guard.href, "local.mjs"], {
      cwd: extractedDir,
      env: createReleaseEnv({ PORT: "0", ...overrides }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    let base;
    try {
      base = await waitForReady(child, () => stderr);
    } catch (error) {
      await stopServer({ child });
      throw error;
    }
    if (blockedPort(base)) {
      await stopServer({ child });
      continue;
    }
    return { child, base };
  }
  throw new ReleaseError("R57", "release service repeatedly bound a blocked test port");
}

async function httpFetch(base, route, options = {}) {
  try {
    return await fetch(base + route, { ...options, signal: AbortSignal.timeout(20000) });
  } catch (error) {
    throw new ReleaseError("R57", `HTTP ${options.method ?? "GET"} ${route} failed against release service: ${error?.message ?? error}`);
  }
}

async function readJsonResponse(response, label, expectedStatus) {
  const text = await response.text();
  if (response.status !== expectedStatus) {
    throw new ReleaseError("R57", `${label} returned HTTP ${response.status} (expected ${expectedStatus}): ${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ReleaseError("R57", `${label} returned invalid JSON (${error.message})`);
  }
}

async function checkHealth(base) {
  const response = await httpFetch(base, "/api/health");
  const payload = await readJsonResponse(response, "GET /api/health", 200);
  if (payload?.ready !== true) throw new ReleaseError("R57", "GET /api/health did not report ready: true");
}

async function checkStaticAssets(base, assets) {
  for (const asset of assets) {
    const response = await httpFetch(base, asset.url);
    const data = Buffer.from(await response.arrayBuffer());
    if (response.status !== 200) {
      throw new ReleaseError("R57", `static asset ${asset.url} returned HTTP ${response.status}`);
    }
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== asset.type.toLowerCase()) {
      throw new ReleaseError("R57", `static asset ${asset.url} content-type "${contentType}" does not match manifest "${asset.type}"`);
    }
    const actualSha = sha256Hex(data);
    if (data.length !== asset.size || actualSha !== asset.sha256) {
      throw new ReleaseError(
        "R57",
        `static asset ${asset.url} digest mismatch: manifest ${asset.sha256} (${asset.size} bytes), served ${actualSha} (${data.length} bytes)`
      );
    }
  }
}

async function getJson(base, route) {
  const response = await httpFetch(base, route);
  return readJsonResponse(response, `GET ${route}`, 200);
}

async function postMessage(base, { text, category, images = [] }) {
  const id = randomUUID();
  const body = new FormData();
  body.set("id", id);
  body.set("text", text);
  body.set("category", category);
  for (const image of images) {
    body.append("images", new Blob([image.buffer], { type: image.type }), image.name);
  }
  const response = await httpFetch(base, "/api/messages", { method: "POST", body });
  const payload = await readJsonResponse(response, "POST /api/messages", 201);
  if (payload?.message?.id !== id || payload.message.text !== text) {
    throw new ReleaseError("R57", "POST /api/messages returned an unexpected synthetic message");
  }
  return payload.message;
}

async function postConclusion(base, { conclusionId = randomUUID(), revisionId, baseVersion, text, sourceIds }) {
  const response = await httpFetch(base, `/api/conclusions/${conclusionId}/revisions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      revisionId: revisionId ?? (baseVersion === 0 ? conclusionId : randomUUID()),
      baseVersion,
      text,
      sourceIds
    })
  });
  const payload = await readJsonResponse(response, "POST /api/conclusions/<id>/revisions", 201);
  if (!payload?.version) throw new ReleaseError("R57", "conclusion revision response is missing version");
  return payload.version;
}

async function inspectSqlite(dbFile, expectedVersion) {
  const info = await lstat(dbFile).catch(() => null);
  if (!info?.isFile() || info.size === 0) {
    throw new ReleaseError("R57", `SQLite release did not create ${path.basename(dbFile)} in the explicit data directory`);
  }
  const db = new DatabaseSync(dbFile);
  try {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version !== expectedVersion) {
      throw new ReleaseError("R57", `SQLite user_version ${version} does not match ${expectedVersion} release migrations`);
    }
    const row = db.prepare("SELECT COUNT(*) AS count FROM messages").get();
    return Number(row.count);
  } finally {
    db.close();
  }
}

function messageWith(page, text) {
  return page.getByRole("article").filter({ hasText: text });
}

async function noHorizontalScroll(page) {
  assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"));
}

async function openMobilePage(browser, base, { route } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    if (route) await route(page);
    const response = await page.goto(base);
    assert.equal(response?.status(), 200);
    return {
      page,
      assertClean() {
        assert.deepEqual(errors, []);
      },
      async close() {
        await context.close();
      }
    };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

async function playwrightR34(browser, base, suffix) {
  const image = { name: "Q05结论原图.png", mimeType: "image/png", buffer: PNG };
  const firstText = `Q05抽查依据一 ${suffix}：复盘时看到单局输赢影响判断。`;
  const secondText = `Q05抽查依据二 ${suffix}：连续记录里出现过同样模式。`;
  const thirdToken = `Q05搜索补选${suffix}`;
  const thirdText = `依据三 ${suffix}：${thirdToken} 搜索补选的反例。`;
  const conclusionText = `Q05抽查判断 ${suffix}：我容易用单局输赢评价决策。`;
  await postMessage(base, { text: firstText, category: "随手聊", images: [image] });
  await postMessage(base, { text: secondText, category: "随手聊" });
  await postMessage(base, { text: thirdText, category: "复盘" });

  const opened = await openMobilePage(browser, base);
  try {
    const { page } = opened;
    await messageWith(page, firstText).waitFor();
    await messageWith(page, firstText).getByRole("button", { name: "选为依据" }).tap();
    await messageWith(page, secondText).getByRole("button", { name: "选为依据" }).tap();
    await page.locator("#selection-tray").waitFor({ state: "visible" });
    assert.equal(await page.locator("#selection-count").textContent(), "已选 2 条依据");

    await page.getByRole("navigation").getByRole("link", { name: "搜索聊天" }).tap();
    await page.getByRole("searchbox", { name: "搜索聊天" }).fill(thirdToken);
    await page.getByRole("button", { name: "查找" }).tap();
    await messageWith(page, thirdText).getByRole("button", { name: "选为依据" }).tap();
    assert.equal(await page.locator("#selection-count").textContent(), "已选 3 条依据");

    await page.getByRole("link", { name: "整理结论" }).tap();
    const judgment = page.getByRole("textbox", { name: "判断", exact: true });
    await judgment.waitFor();
    assert.equal(await page.locator(".editor-source").count(), 3);
    await judgment.fill(conclusionText);
    await page.getByRole("button", { name: "保存结论" }).tap();
    await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
    assert.equal(await page.locator(".conclusion-source").count(), 3);
    assert.match(await page.locator(".conclusion-meta").textContent(), /版本 1/);
    await noHorizontalScroll(page);

    const imageSource = page.locator(".conclusion-source").filter({ hasText: firstText });
    await imageSource.getByRole("img").tap();
    const fullPhoto = page.locator("#full-photo");
    await fullPhoto.waitFor({ state: "visible" });
    const src = await fullPhoto.getAttribute("src");
    const photoResponse = await page.request.get(new URL(src, page.url()).href);
    assert.ok(photoResponse.ok());
    assert.deepEqual(await photoResponse.body(), image.buffer);
    await page.getByRole("button", { name: "关闭照片" }).tap();

    await page.reload();
    await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
    await page.getByRole("navigation").getByRole("link", { name: "结论" }).tap();
    const row = page.locator(".conclusion-row").filter({ hasText: conclusionText });
    await row.waitFor();
    assert.match(await row.textContent(), /3 条依据/);
    await row.tap();
    await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
    for (const text of [firstText, secondText, thirdText]) {
      const source = page.locator(".conclusion-source").filter({ hasText: text });
      await source.getByRole("link", { name: "定位到这条消息" }).tap();
      await messageWith(page, text).getByText("已定位", { exact: true }).waitFor();
      await page.getByRole("link", { name: "返回结论" }).tap();
      await page.locator(".conclusion-text").filter({ hasText: conclusionText }).waitFor();
    }
    opened.assertClean();
  } finally {
    await opened.close();
  }
}

async function playwrightR41(browser, base, suffix) {
  const sourceText = `Q05列表恢复依据 ${suffix}`;
  const seedText = `Q05列表恢复已有结论 ${suffix}`;
  const newText = `Q05列表恢复新结论 ${suffix}`;
  const source = await postMessage(base, { text: sourceText, category: "列表恢复" });
  await postConclusion(base, { baseVersion: 0, text: seedText, sourceIds: [source.id] });

  let failList = true;
  const opened = await openMobilePage(browser, base, {
    route: page => page.route("**/api/conclusions", async route => {
      if (route.request().method() === "GET" && failList) {
        await route.abort("failed");
        return;
      }
      await route.continue();
    })
  });
  try {
    const { page } = opened;
    await page.getByRole("navigation").getByRole("link", { name: "结论" }).tap();
    await page.getByText("结论暂时无法读取", { exact: true }).waitFor();
    assert.equal(await page.getByText("还没有结论", { exact: true }).count(), 0);
    failList = false;
    await page.locator("#content").getByRole("button", { name: "重试" }).tap();
    await page.locator(".conclusion-row").filter({ hasText: seedText }).waitFor();

    failList = true;
    await page.evaluate("location.hash = '#chat?category=列表恢复'");
    const article = messageWith(page, sourceText);
    await article.waitFor();
    await article.getByRole("button", { name: "选为依据" }).tap();
    await page.getByRole("link", { name: "整理结论" }).tap();
    const judgment = page.getByRole("textbox", { name: "判断", exact: true });
    await judgment.waitFor();
    await judgment.fill(newText);
    await page.getByRole("button", { name: "保存结论" }).tap();
    await page.locator(".conclusion-text").filter({ hasText: newText }).waitFor();

    const banner = page.locator(".conclusion-load-error");
    await banner.waitFor();
    assert.match(await banner.textContent(), /暂时无法更新/);
    failList = false;
    await banner.getByRole("button", { name: "重试" }).tap();
    await banner.waitFor({ state: "detached" });

    await page.evaluate("location.hash = '#chat?category=列表恢复'");
    const references = messageWith(page, sourceText).locator(".conclusion-references");
    await references.waitFor();
    assert.match(await references.textContent(), new RegExp(newText));
    await noHorizontalScroll(page);
    opened.assertClean();
  } finally {
    await opened.close();
  }
}

async function launchBrowser(repoRoot) {
  let playwright;
  try {
    const requireFromTests = createRequire(path.join(repoRoot, "tests", "package.json"));
    playwright = requireFromTests("playwright");
  } catch (error) {
    throw new ReleaseError(
      "R57",
      `Playwright is required for the R57 browser spot-check (${error?.message ?? error})`,
      "Install locked test dev dependencies with npm --prefix tests ci and a Chromium/Edge browser before running npm run verify:release."
    );
  }
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  try {
    return await playwright.chromium.launch(executablePath ? { executablePath } : channel ? { channel } : {});
  } catch (error) {
    throw new ReleaseError(
      "R57",
      `cannot launch Playwright browser for the R57 spot-check (${error?.message ?? error})`,
      "Install the locked Playwright browser or set PLAYWRIGHT_EXECUTABLE_PATH, then rerun npm run verify:release."
    );
  }
}

async function verifySqlite({ extractedDir, tempRoot, manifest, browser }) {
  const dataDir = path.join(tempRoot, "sqlite-data");
  await mkdir(dataDir, { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const text = `Q05 SQLite 合成记录 ${suffix}`;
  const dbFile = path.join(dataDir, "journal.sqlite");
  let server = null;
  try {
    server = await startReleaseServer({ extractedDir, overrides: { JOURNAL_DATA: dataDir } });
    await checkHealth(server.base);
    await checkStaticAssets(server.base, manifest.staticAssets);
    const initialCount = await inspectSqlite(dbFile, manifest.migrations.length);
    if (initialCount !== 0) {
      throw new ReleaseError("R57", `empty SQLite release database should start empty (found ${initialCount} messages)`);
    }
    const message = await postMessage(server.base, { text, category: "随手聊" });
    const listed = await getJson(server.base, "/api/messages");
    if (listed?.capabilities?.conclusions !== false) {
      throw new ReleaseError("R57", "SQLite release must hide the conclusions capability");
    }
    if (!listed.messages?.some(item => item.id === message.id && item.text === text)) {
      throw new ReleaseError("R57", "SQLite release did not return the synthetic message it accepted");
    }
    if (await inspectSqlite(dbFile, manifest.migrations.length) !== 1) {
      throw new ReleaseError("R57", "SQLite release did not persist the synthetic message in journal.sqlite");
    }
    if (browser) {
      const opened = await openMobilePage(browser, server.base);
      try {
        const { page } = opened;
        await messageWith(page, text).waitFor();
        assert.equal(await page.getByRole("navigation").getByRole("link", { name: "结论" }).count(), 0,
          "R34 SQLite spot-check: conclusions entry should stay hidden");
        opened.assertClean();
      } finally {
        await opened.close();
      }
    }
    await stopServer(server);
    server = null;

    server = await startReleaseServer({ extractedDir, overrides: { JOURNAL_DATA: dataDir } });
    await checkHealth(server.base);
    await checkStaticAssets(server.base, manifest.staticAssets);
    const afterRestart = await getJson(server.base, "/api/messages");
    if (!afterRestart.messages?.some(item => item.id === message.id && item.text === text)) {
      throw new ReleaseError("R57", "SQLite synthetic message did not survive a service restart");
    }
    if (await inspectSqlite(dbFile, manifest.migrations.length) !== 1) {
      throw new ReleaseError("R57", "SQLite database content changed unexpectedly after restart");
    }
    await stopServer(server);
    server = null;
    return { messageId: message.id, restartVerified: true, hiddenEntryVerified: Boolean(browser) };
  } finally {
    if (server) await stopServer(server);
  }
}

async function verifyVault({ extractedDir, tempRoot, manifest, browser, suffix }) {
  const vaultDir = path.join(tempRoot, "vault-data");
  await mkdir(vaultDir, { recursive: true });
  const conclusionId = randomUUID();
  const conclusionText = `Q05 Vault 合成结论 ${suffix}`;
  let server = null;
  try {
    server = await startReleaseServer({ extractedDir, overrides: { JOURNAL_VAULT: vaultDir } });
    await checkHealth(server.base);
    await checkStaticAssets(server.base, manifest.staticAssets);
    const first = await postMessage(server.base, { text: `Q05 Vault 依据甲 ${suffix}`, category: "随手聊" });
    const second = await postMessage(server.base, { text: `Q05 Vault 依据乙 ${suffix}`, category: "随手聊" });
    const third = await postMessage(server.base, { text: `Q05 Vault 依据丙 ${suffix}`, category: "复盘" });
    const listedForCapabilities = await getJson(server.base, "/api/messages");
    const records = await readdir(path.join(vaultDir, "records")).catch(() => []);
    if (!records.some(name => name.endsWith(".md"))) {
      throw new ReleaseError("R57", "Vault release did not write Markdown records into the explicit vault directory");
    }
    if (listedForCapabilities?.capabilities?.archive !== true) {
      throw new ReleaseError("R57", "Vault release did not expose the archive capability");
    }
    const sourceIds = [first.id, second.id];
    const version = await postConclusion(server.base, {
      conclusionId, revisionId: conclusionId, baseVersion: 0, text: conclusionText, sourceIds
    });
    assert.equal(version.conclusionId, conclusionId);
    assert.equal(version.revisionId, conclusionId);
    assert.equal(version.version, 1);
    assert.equal(version.text, conclusionText);
    assert.deepEqual(version.sourceIds, sourceIds);
    const listed = await getJson(server.base, "/api/conclusions");
    if (!listed.conclusions?.some(item => item.conclusionId === conclusionId &&
        item.text === conclusionText && item.version === 1)) {
      throw new ReleaseError("R57", "Vault conclusion was not listed after saving");
    }
    const detail = await getJson(server.base, `/api/conclusions/${conclusionId}`);
    if (!Array.isArray(detail.versions) || detail.versions.length !== 1 || detail.versions[0].text !== conclusionText) {
      throw new ReleaseError("R57", "Vault conclusion detail did not return the saved version");
    }
    const markdown = await lstat(path.join(vaultDir, "conclusions", `${conclusionId}.md`)).catch(() => null);
    if (!markdown?.isFile()) {
      throw new ReleaseError("R57", "Vault conclusion did not write an immutable Markdown version file");
    }
    await stopServer(server);
    server = null;

    server = await startReleaseServer({ extractedDir, overrides: { JOURNAL_VAULT: vaultDir } });
    await checkHealth(server.base);
    await checkStaticAssets(server.base, manifest.staticAssets);
    const persistedList = await getJson(server.base, "/api/conclusions");
    if (!persistedList.conclusions?.some(item => item.conclusionId === conclusionId &&
        item.text === conclusionText && item.version === 1)) {
      throw new ReleaseError("R57", "Vault conclusion did not survive a service restart");
    }
    const persistedDetail = await getJson(server.base, `/api/conclusions/${conclusionId}`);
    if (persistedDetail.versions?.length !== 1 || persistedDetail.versions[0].text !== conclusionText ||
        JSON.stringify(persistedDetail.versions[0].sourceIds) !== JSON.stringify(sourceIds)) {
      throw new ReleaseError("R57", "Vault conclusion versions or sources changed after restart");
    }
    const persistedMessages = await getJson(server.base, "/api/messages");
    for (const message of [first, second, third]) {
      if (!persistedMessages.messages?.some(item => item.id === message.id)) {
        throw new ReleaseError("R57", "Vault source message did not survive a service restart");
      }
    }
    if (!browser) throw new ReleaseError("R57", "Playwright browser is required for the R34/R41 spot-check");

    try {
      await playwrightR34(browser, server.base, suffix);
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new ReleaseError("R57", `Playwright R34 spot-check failed: ${error?.message ?? error}`);
    }
    try {
      await playwrightR41(browser, server.base, suffix);
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new ReleaseError("R57", `Playwright R41 spot-check failed: ${error?.message ?? error}`);
    }
    await stopServer(server);
    server = null;
    return { conclusionId, restartVerified: true, r34: true, r41: true };
  } finally {
    if (server) await stopServer(server);
  }
}

export async function verifyReleaseRuntime({ extractedDir, tempRoot, manifest, repoRoot }) {
  const root = path.resolve(extractedDir);
  const before = await snapshotTree(root);
  await assertDependencyResolution(root, manifest.dependencies);
  const browser = await launchBrowser(repoRoot);
  try {
    const suffix = randomUUID().slice(0, 8);
    const sqlite = await verifySqlite({ extractedDir: root, tempRoot, manifest, browser });
    const vault = await verifyVault({ extractedDir: root, tempRoot, manifest, browser, suffix });
    const after = await snapshotTree(root);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new ReleaseError("R57", "extracted release directory changed during verification; default storage or package self-writes are blocked");
    }
    return { sqlite, vault };
  } finally {
    await browser.close().catch(() => {});
  }
}
