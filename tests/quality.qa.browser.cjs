const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// Orca 003 Q01 独立浏览器验证：现有首页、样式与脚本由实际 Worker 提供；
// 另在临时副本加入两级嵌套模块，用真实 Edge 加载并确认模块实际执行。
const project = path.resolve(__dirname, "..");
const ROOT_FILES = [
  "package.json",
  "package-lock.json",
  "eslint.config.js",
  "build.mjs",
  "migrations.mjs",
  "local.mjs",
  "worker.mjs",
  "api.mjs",
  "images.mjs",
  "related.mjs",
  "search.mjs",
  "sql-journal.mjs",
  "vault.mjs",
  "vault-format.mjs",
  "archive.mjs",
  "archive-classify.mjs",
  "archive-links.mjs",
  "archive-policy.mjs",
  "archive-extract.mjs",
  "archive-fetch.mjs",
  "archive-store.mjs",
  "archive-video.mjs",
  "archive-platform.mjs",
  "archive-platform-adapter.mjs",
  "archive-network-proxy.mjs"
];
const SOURCE_DIRS = ["client", "scripts", "drizzle"];
const REAL_SERVER_SCRIPTS = ["private-https.mjs", "serve-live-check.mjs", "vault-server-check.mjs"];

let browser;

function isolatedEnv(extra = {}) {
  return createServiceEnv(extra);
}

async function readText(file) {
  return (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
}

async function writeText(file, text) {
  await writeFile(file, text.replace(/\r\n/g, "\n"));
}

async function copySafeTree(source, destination) {
  await cp(source, destination, {
    recursive: true,
    filter: sourcePath => {
      const name = path.basename(sourcePath);
      return !name.startsWith(".") && name !== "node_modules" && name !== "data" && name !== "dist";
    }
  });
}

async function startServer(cwd) {
  const data = await mkdtemp(path.join(tmpdir(), "shiji-qa-browser-data-"));
  const child = spawn(process.execPath, ["local.mjs"], {
    cwd,
    env: isolatedEnv({ JOURNAL_DATA: data, PORT: "0" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const url = await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error("Journal failed to start.\n" + stderr)), 15000);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      const match = stdout.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error("Journal exited with status " + code + ".\n" + stderr));
    });
  });
  return {
    url,
    async stop() {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 1500))]);
      }
      await rm(data, { recursive: true, force: true, maxRetries: 5 });
    }
  };
}

async function openPage(url) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  context.setDefaultTimeout(8000);
  const pageErrors = [];
  const failedResponses = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && !response.url().endsWith("/favicon.ico")) {
      failedResponses.push(response.status() + " " + response.url());
    }
  });
  const response = await page.goto(url);
  assert.equal(response?.status(), 200);
  return { context, page, pageErrors, failedResponses };
}

async function makeSyntheticCopy() {
  const root = await mkdtemp(path.join(tmpdir(), "shiji-qa-nested-"));
  for (const file of ROOT_FILES) await copyFile(path.join(project, file), path.join(root, file));
  for (const dir of SOURCE_DIRS) await copySafeTree(path.join(project, dir), path.join(root, dir));
  const targetTests = path.join(root, "tests");
  await mkdir(targetTests, { recursive: true });
  for (const entry of await readdir(path.join(project, "tests"), { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name.startsWith(".")) continue;
    const needed = name === "package.json" || name.endsWith(".test.mjs") ||
      name.endsWith(".cjs") || REAL_SERVER_SCRIPTS.includes(name);
    if (needed) await copyFile(path.join(project, "tests", name), path.join(targetTests, name));
  }
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  await cp(path.join(project, "node_modules", "globals"), path.join(root, "node_modules", "globals"), { recursive: true });
  const lock = JSON.parse(await readFile(path.join(project, "package-lock.json"), "utf8"));
  for (const [packagePath, info] of Object.entries(lock.packages ?? {})) {
    if (!packagePath.startsWith("node_modules/") || !info || info.dev || info.devOptional || info.link) continue;
    const destination = path.join(root, ...packagePath.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(project, ...packagePath.split("/")), destination, { recursive: true });
  }
  return root;
}

before(async () => {
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
  browser = await chromium.launch(executablePath ? { executablePath } : { channel });
});

after(async () => {
  await browser?.close();
});

test("R43 QA：实际构建的 Worker 提供首页、样式、app.js 与 drafts.js，Edge 原页无脚本错误", async t => {
  const server = await startServer(project);
  let context;
  t.after(async () => {
    await context?.close();
    await server.stop();
  });
  const expected = [
    ["/", "client/index.html", "text/html"],
    ["/style.css", "client/style.css", "text/css"],
    ["/app.js", "client/app.js", "application/javascript"],
    ["/drafts.js", "client/drafts.js", "application/javascript"]
  ];
  for (const [urlPath, file, type] of expected) {
    const response = await fetch(server.url + urlPath);
    assert.equal(response.status, 200, urlPath);
    assert.ok((response.headers.get("content-type") || "").startsWith(type), urlPath);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(path.join(project, file)), urlPath);
  }
  const opened = await openPage(server.url);
  context = opened.context;
  const { page, pageErrors, failedResponses } = opened;
  await page.getByRole("heading", { name: "随手聊" }).waitFor();
  await page.getByText("此刻有什么想留下？").waitFor();
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failedResponses, []);
});

test("R43 QA：两级嵌套模块构建后由 Worker 提供并在 Edge 页面实际执行", async t => {
  const root = await makeSyntheticCopy();
  let server;
  let context;
  t.after(async () => {
    await context?.close();
    if (server) await server.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(path.join(root, "client", "features"), { recursive: true });
  await writeText(path.join(root, "client", "features", "leaf.js"), "export const leafToken = 'leaf-qa';\n");
  await writeText(path.join(root, "client", "features", "branch.js"), [
    "import { leafToken } from './leaf.js';",
    "export const branchToken = 'branch:' + leafToken;",
    ""
  ].join("\n"));
  const assetsFile = path.join(root, "scripts", "browser-assets.mjs");
  const assets = await readText(assetsFile);
  const marker = '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" })\n]);';
  assert.ok(assets.includes(marker), "browser-assets fixture marker missing");
  await writeText(assetsFile, assets.replace(marker, [
    '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" }),',
    '  Object.freeze({ url: "/features/branch.js", file: "features/branch.js", type: "application/javascript" }),',
    '  Object.freeze({ url: "/features/leaf.js", file: "features/leaf.js", type: "application/javascript" })',
    ']);'
  ].join("\n")));
  const appFile = path.join(root, "client", "app.js");
  const app = await readText(appFile);
  const appMarker = 'import {openDraftStore} from "./drafts.js";';
  assert.ok(app.includes(appMarker), "app fixture marker missing");
  await writeText(appFile, app.replace(appMarker, [
    appMarker,
    'import {branchToken} from "./features/branch.js";',
    'window.__shijiQaNestedToken = branchToken;'
  ].join("\n")));
  const build = spawnSync(process.execPath, [
    path.join(project, "scripts", "verify-quick.mjs"),
    "--root", root
  ], {
    cwd: project,
    env: isolatedEnv(),
    encoding: "utf8",
    timeout: 60000
  });
  assert.equal(build.status, 0, `verify:quick failed for nested fixture:\n${build.stdout}\n${build.stderr}`);
  server = await startServer(root);
  for (const assetPath of ["/features/branch.js", "/features/leaf.js"]) {
    const response = await fetch(server.url + assetPath);
    assert.equal(response.status, 200, assetPath);
  }
  const opened = await openPage(server.url);
  context = opened.context;
  const { page, pageErrors, failedResponses } = opened;
  assert.equal(await page.evaluate(() => window.__shijiQaNestedToken), "branch:leaf-qa");
  await page.getByRole("heading", { name: "随手聊" }).waitFor();
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failedResponses, []);
});
