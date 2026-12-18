"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createServiceEnv } = require("./helpers/service-env.cjs");

// Orca 003 Q03 独立浏览器验收：在伪造父环境下运行实际浏览器用例，确认只写
// 用例自身临时目录且不触碰继承的假 Vault/父数据。本文件登记在 test:browser，
// 不进入 test:api，GitHub api-linux 任务不需要安装 Chromium。
const projectRoot = path.resolve(__dirname, "..");

async function snapshotTree(root) {
  const lines = [];
  async function walk(directory, relative) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const childRelative = relative ? relative + "/" + entry.name : entry.name;
      const childPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        lines.push("d " + childRelative);
        await walk(childPath, childRelative);
      } else if (entry.isFile()) {
        const bytes = await readFile(childPath);
        lines.push("f " + childRelative + " " + createHash("sha256").update(bytes).digest("hex"));
      } else {
        lines.push("o " + childRelative);
      }
    }
  }
  await walk(root, "");
  return lines;
}

async function makeMarkerDirectory(parent, label) {
  const directory = await mkdtemp(path.join(parent, label + " "));
  await mkdir(path.join(directory, "nested"), { recursive: true });
  await writeFile(path.join(directory, "marker.txt"), "qa-marker:" + label + "\n");
  await writeFile(path.join(directory, "nested", "keep.md"), "# qa keep " + label + "\n");
  return directory;
}

function forgedParentEnv(fakeVault, fakeData) {
  return {
    ...createServiceEnv({}, process.env),
    JOURNAL_VAULT: fakeVault,
    JOURNAL_DATA: fakeData,
    JOURNAL_ORIGIN: "https://qa-forged.test:9443",
    JOURNAL_PROXY_TOKEN: "e".repeat(64),
    JOURNAL_TAILSCALE_LOGIN: "qa-forged-owner@example.test",
    JOURNAL_SOCKET: path.join(fakeVault, "qa-serve.sock"),
    SHIJI_RELEASE: path.join(fakeVault, "qa-release"),
    SHIJI_LIVE_ORIGIN: "https://qa-forged.test:9443",
    SHIJI_CADDY: path.join(fakeVault, "qa-caddy"),
    SHIJI_PASSWORD_HASH: "qa-forged-hash",
    PORT: "70001"
  };
}

function runNodeTestFile(name, env, { timeout = 120000 } = {}) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^NODE_TEST_/i.test(key)) delete childEnv[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test", path.join(projectRoot, "tests", name)], {
      cwd: projectRoot,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    }, timeout);
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test("R53 伪造父环境下实际浏览器用例通过且假 Vault 与父数据清单不变", { timeout: 150000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "shiji-qa-forged-browser-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const fakeVault = await makeMarkerDirectory(root, "fake vault");
  const fakeData = await makeMarkerDirectory(root, "fake data");
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const result = await runNodeTestFile("conclusions.browser.cjs", forgedParentEnv(fakeVault, fakeData));
  assert.equal(result.code, 0, "conclusions.browser.cjs 在伪造父环境下应通过：\n" + result.stdout + "\n" + result.stderr);
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore, "浏览器用例不应改写继承的假 Vault");
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore, "浏览器用例不应改写继承的父数据目录");
});
