const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const projectRoot = path.resolve(__dirname, "..");
const ROOT_COPY_FILES = new Set(["package.json", "package-lock.json", ".gitignore"]);

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function makeSyntheticRepo(root) {
  const repo = path.join(root, "repo");
  await mkdir(repo, { recursive: true });
  for (const entry of await readdir(projectRoot, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!ROOT_COPY_FILES.has(entry.name) && !entry.name.endsWith(".mjs")) continue;
    await copyFile(path.join(projectRoot, entry.name), path.join(repo, entry.name));
  }
  await cp(path.join(projectRoot, "client"), path.join(repo, "client"), { recursive: true });
  await cp(path.join(projectRoot, "drizzle"), path.join(repo, "drizzle"), { recursive: true });
  await mkdir(path.join(repo, "scripts"), { recursive: true });
  await copyFile(
    path.join(projectRoot, "scripts", "browser-assets.mjs"),
    path.join(repo, "scripts", "browser-assets.mjs")
  );
  const lock = JSON.parse(await readFile(path.join(projectRoot, "package-lock.json"), "utf8"));
  for (const [packagePath, info] of Object.entries(lock.packages ?? {})) {
    if (!packagePath.startsWith("node_modules/") || !info || info.dev || info.devOptional || info.link) continue;
    const destination = path.join(repo, ...packagePath.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(projectRoot, ...packagePath.split("/")), destination, { recursive: true });
  }
  const hooks = path.join(root, "no-hooks");
  await mkdir(hooks, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "core.hooksPath", hooks.replaceAll("\\", "/")]);
  git(repo, ["config", "user.name", "Release Browser Fixture"]);
  git(repo, ["config", "user.email", "release-browser@example.invalid"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "release fixture"]);
  return { repo, revision: git(repo, ["rev-parse", "HEAD"]).trim() };
}

async function makeMarkerDir(root, name) {
  const directory = path.join(root, name);
  await mkdir(path.join(directory, "nested"), { recursive: true });
  await writeFile(path.join(directory, "marker.txt"), "marker " + name + "\n");
  await writeFile(path.join(directory, "nested", "keep.md"), "keep " + name + "\n");
  return directory;
}

async function snapshotDir(root) {
  const rows = [];
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await walk(absolute, relative);
      else rows.push([relative, await readFile(absolute, "utf8")]);
    }
  }
  await walk(root, "");
  return rows;
}

function runNodeScript(script, args, env) {
  return new Promise((resolve, reject) => {
    const child = require("node:child_process").spawn(process.execPath, [
      path.join(projectRoot, "scripts", script),
      ...args
    ], {
      cwd: projectRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}

function runVerify(packagePath, env) {
  return runNodeScript("verify-release.mjs", [packagePath], env);
}

function fieldValue(output, name) {
  const line = output.split(/\r?\n/).find(item => item.startsWith(name + "="));
  return line ? line.slice(name.length + 1) : null;
}

test("R56/R57 发布包端到端验证：双存储、重启、静态资源、R34/R41 与伪造继承环境隔离", { timeout: 240000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "shiji-release-browser-"));
  try {
    const { repo, revision } = await makeSyntheticRepo(root);
    const output = path.join(root, "out", "release.tar.gz");
    const packEnv = { ...process.env };
    for (const key of Object.keys(packEnv)) {
      if (/^(?:JOURNAL_|SHIJI_)/i.test(key)) delete packEnv[key];
    }
    const packedRun = await runNodeScript("pack-release.mjs", ["--root", repo, output], packEnv);
    const packOutput = packedRun.stdout + "\n" + packedRun.stderr;
    assert.equal(packedRun.code, 0, "pack:release 应通过：\n" + packOutput);
    assert.ok(packOutput.includes("pack:release passed"), packOutput);
    assert.equal(fieldValue(packOutput, "revision"), revision);
    const packedSha = fieldValue(packOutput, "packageSha256");
    assert.match(packedSha ?? "", /^[0-9a-f]{64}$/);

    const fakeVault = await makeMarkerDir(root, "fake vault " + randomUUID().slice(0, 8));
    const fakeData = await makeMarkerDir(root, "fake data " + randomUUID().slice(0, 8));
    const fakeRelease = await makeMarkerDir(root, "fake release " + randomUUID().slice(0, 8));
    const vaultBefore = await snapshotDir(fakeVault);
    const dataBefore = await snapshotDir(fakeData);
    const releaseBefore = await snapshotDir(fakeRelease);

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(?:JOURNAL_|SHIJI_)/i.test(key)) delete env[key];
    }
    Object.assign(env, {
      JOURNAL_VAULT: fakeVault,
      JOURNAL_DATA: fakeData,
      JOURNAL_ORIGIN: "https://forged.invalid",
      SHIJI_RELEASE: fakeRelease,
      SHIJI_PASSWORD_HASH: "forged",
      PORT: "70001"
    });

    const result = await runVerify(output, env);
    const combined = result.stdout + "\n" + result.stderr;
    assert.equal(result.code, 0, "verify:release 应通过：\n" + combined);
    for (const fragment of [
      "verify:release passed",
      "packageSha256=" + packedSha,
      "revision=" + revision,
      "sqlite=ok",
      "vault=ok",
      "playwright=R34 ok, R41 ok"
    ]) {
      assert.ok(combined.includes(fragment), `输出应包含 ${fragment}：\n${combined}`);
    }
    assert.deepEqual(await snapshotDir(fakeVault), vaultBefore, "验证不应写入继承的假 Vault");
    assert.deepEqual(await snapshotDir(fakeData), dataBefore, "验证不应写入继承的假数据目录");
    assert.deepEqual(await snapshotDir(fakeRelease), releaseBefore, "验证不应写入或借用继承的 SHIJI_RELEASE");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R56 验证时应用不能从包外加载源码", { timeout: 90000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "shiji-release-source-"));
  try {
    const { repo } = await makeSyntheticRepo(root);
    const source = path.join(repo, "outside.mjs");
    await writeFile(source, "export default 42;");
    const entry = path.join(repo, "local.mjs");
    const url = require("node:url").pathToFileURL(source).href;
    await writeFile(entry, "import " + JSON.stringify(url) + ";\n" + await readFile(entry, "utf8"));
    git(repo, ["add", "local.mjs", "outside.mjs"]);
    git(repo, ["commit", "-q", "-m", "fixture referencing unpackaged source"]);
    const output = path.join(root, "candidate.tar.gz");
    const packed = await runNodeScript("pack-release.mjs", ["--root", repo, output], process.env);
    assert.equal(packed.code, 0, packed.stderr);
    const result = await runVerify(output, process.env);
    assert.notEqual(result.code, 0, "不能借用源目录文件");
    assert.match(result.stderr, /module outside extracted release/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
