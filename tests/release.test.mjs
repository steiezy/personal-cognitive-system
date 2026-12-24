import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { packRelease } from "../scripts/release-package.mjs";
import { readTarGz, writeTarGz } from "../scripts/release-archive.mjs";
import { ReleaseError } from "../scripts/release-error.mjs";
import { MANIFEST_FILE, REVISION_FILE, parseMigrationsModule, sha256Hex } from "../scripts/release-manifest.mjs";
import { createReleaseEnv } from "../scripts/release-runtime.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT_COPY_FILES = new Set(["package.json", "package-lock.json", ".gitignore"]);

let fixtureRoot;
let repoDir;
let revision;
let baseOutput;
let baseResult;
let baseBytes;
let baseEntries;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function isolatedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:JOURNAL_|SHIJI_)/i.test(key)) delete env[key];
  }
  return env;
}

async function prepareFixture() {
  fixtureRoot = await mkdtemp(path.join(tmpdir(), "shiji-release-test-"));
  repoDir = path.join(fixtureRoot, "repo");
  await mkdir(repoDir, { recursive: true });
  const rootEntries = await readdir(projectRoot, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (!entry.isFile()) continue;
    if (!ROOT_COPY_FILES.has(entry.name) && !entry.name.endsWith(".mjs")) continue;
    await copyFile(path.join(projectRoot, entry.name), path.join(repoDir, entry.name));
  }
  await cp(path.join(projectRoot, "client"), path.join(repoDir, "client"), { recursive: true });
  await cp(path.join(projectRoot, "drizzle"), path.join(repoDir, "drizzle"), { recursive: true });
  await mkdir(path.join(repoDir, "scripts"), { recursive: true });
  await copyFile(
    path.join(projectRoot, "scripts", "browser-assets.mjs"),
    path.join(repoDir, "scripts", "browser-assets.mjs")
  );
  const lock = JSON.parse(await readFile(path.join(projectRoot, "package-lock.json"), "utf8"));
  for (const [packagePath, info] of Object.entries(lock.packages ?? {})) {
    if (!packagePath.startsWith("node_modules/") || !info || info.dev || info.devOptional || info.link) continue;
    const destination = path.join(repoDir, ...packagePath.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(projectRoot, ...packagePath.split("/")), destination, { recursive: true });
  }

  const hooksDir = path.join(fixtureRoot, "no-hooks");
  await mkdir(hooksDir, { recursive: true });
  git(repoDir, ["init", "-q"]);
  git(repoDir, ["config", "core.autocrlf", "false"]);
  git(repoDir, ["config", "core.hooksPath", hooksDir.replaceAll("\\", "/")]);
  git(repoDir, ["config", "user.name", "Release Fixture"]);
  git(repoDir, ["config", "user.email", "release-fixture@example.invalid"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "-m", "release fixture"]);
  revision = git(repoDir, ["rev-parse", "HEAD"]).trim();

  baseOutput = path.join(fixtureRoot, "out", "release.tar.gz");
  baseResult = await packRelease({ root: repoDir, output: baseOutput });
  baseBytes = await readFile(baseOutput);
  baseEntries = readTarGz(baseBytes);
}

before(async () => {
  await prepareFixture();
}, { timeout: 120000 });

after(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function cloneEntries(entries = baseEntries) {
  return new Map([...entries.entries()].map(([key, value]) => [key, Buffer.from(value)]));
}

function writeManifest(entries, manifest) {
  entries.set(MANIFEST_FILE, Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"));
}

function updateFile(entries, manifest, relative, data) {
  const buffer = Buffer.from(data);
  entries.set(relative, buffer);
  const entry = manifest.files.find(file => file.path === relative);
  assert.ok(entry, `manifest should list ${relative}`);
  entry.sha256 = sha256Hex(buffer);
  entry.size = buffer.length;
}

async function writeCase(name, entries) {
  const file = path.join(fixtureRoot, "cases", name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, writeTarGz(entries));
  return file;
}

async function writeRawCase(name, buffer) {
  const file = path.join(fixtureRoot, "cases", name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, buffer);
  return file;
}

function runVerifyCli(packagePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(projectRoot, "scripts", "verify-release.mjs"),
      packagePath
    ], {
      cwd: projectRoot,
      env: isolatedEnv(),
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

function assertRejected(result, fragments) {
  const output = result.stdout + "\n" + result.stderr;
  assert.notEqual(result.code, 0, `预期 verify:release 失败，但退出码为 0：\n${output}`);
  assert.ok(!output.includes("verify:release passed"), `失败场景不应输出通过：\n${output}`);
  for (const fragment of fragments) {
    assert.ok(output.includes(fragment), `输出应包含 ${fragment}，实际：\n${output}`);
  }
}

function rawTarGz(specs) {
  const blocks = [];
  for (const spec of specs) {
    const data = Buffer.from(spec.data ?? "", "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(spec.name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "latin1");
    header.write("0000000\0", 108, 8, "latin1");
    header.write("0000000\0", 116, 8, "latin1");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "latin1");
    header.write("00000000000\0", 136, 12, "latin1");
    header.write("        ", 148, 8, "latin1");
    header.write(spec.type ?? "0", 156, 1, "latin1");
    if (spec.linkname) header.write(spec.linkname, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "latin1");
    header.write("00", 263, 2, "latin1");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
    blocks.push(header);
    if (data.length) {
      blocks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding) blocks.push(Buffer.alloc(padding, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

test("R56 打包生成平铺 tar.gz，REVISION 与 git HEAD 一致且只含运行文件", async () => {
  assert.equal(baseResult.revision, revision);
  assert.equal(baseResult.packageSha256, sha256Hex(baseBytes));
  assert.match(baseResult.packageSha256, /^[0-9a-f]{64}$/);
  assert.equal(baseResult.version, "0.1.0");

  const manifest = JSON.parse(baseEntries.get(MANIFEST_FILE).toString("utf8"));
  const required = [
    REVISION_FILE, MANIFEST_FILE, "local.mjs", "archive.mjs", "archive-classify.mjs", "archive-links.mjs", "archive-policy.mjs",
    "archive-extract.mjs", "archive-fetch.mjs", "archive-store.mjs", "archive-video.mjs",
    "archive-platform.mjs", "archive-platform-adapter.mjs", "archive-network-proxy.mjs",
    "migrations.mjs", "vault.mjs",
    "vault-format.mjs", "images.mjs", "search.mjs", "dist/server/index.js", "package.json",
    "package-lock.json", "drizzle/meta/_journal.json", "node_modules/yaml/package.json",
    "node_modules/yaml/dist/index.js", "node_modules/@mozilla/readability/package.json",
    "node_modules/linkedom/package.json"
  ];
  for (const relative of required) assert.ok(baseEntries.has(relative), `包内应包含 ${relative}`);
  for (const relative of baseEntries.keys()) {
    assert.ok(!relative.startsWith("/") && !relative.includes("\\"), `路径应为仓库外平铺相对路径：${relative}`);
    assert.ok(!relative.split("/").includes("..") && !relative.split("/").includes("."), `路径不得含点段：${relative}`);
    assert.ok(!/^(?:tests|scripts|client|docs|deploy)\//.test(relative), `不应打包开发/源码目录：${relative}`);
    assert.notEqual(relative, "README.md");
    if (relative.startsWith("node_modules/")) {
      assert.ok(manifest.dependencies.some(dep => relative.startsWith(dep.path + "/")),
        `不应打包非运行依赖：${relative}`);
    }
  }
  assert.equal(baseEntries.get(REVISION_FILE).toString("utf8").trim(), revision);

  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.name, "shiji-personal-journal");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.revision, revision);
  assert.equal(manifest.node, ">=22.13");
  const lock = JSON.parse(await readFile(path.join(projectRoot, "package-lock.json"), "utf8"));
  const expectedDependencies = [];
  for (const [packagePath, info] of Object.entries(lock.packages ?? {})) {
    if (!packagePath.startsWith("node_modules/") || !info || info.dev || info.devOptional || info.link) continue;
    const metadata = JSON.parse(await readFile(
      path.join(projectRoot, ...packagePath.split("/"), "package.json"), "utf8"
    ));
    expectedDependencies.push([metadata.name, info.version, packagePath]);
  }
  expectedDependencies.sort((left, right) => left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0);
  assert.deepEqual(manifest.dependencies.map(dep => [dep.name, dep.version, dep.path]), expectedDependencies);
  const expectedMigrations = parseMigrationsModule(await readFile(path.join(repoDir, "migrations.mjs"), "utf8"));
  assert.deepEqual(manifest.migrations, expectedMigrations);
  for (const name of manifest.migrations) assert.ok(baseEntries.has(`drizzle/${name}`), `包内应有迁移 ${name}`);
  assert.deepEqual(manifest.staticAssets.map(asset => asset.url), [
    "/", "/style.css", "/app.js",
    "/conclusions/editor-state.js", "/conclusions/save-conclusion.js", "/conclusions/editor-view.js",
    "/drafts.js"
  ]);
  for (const asset of manifest.staticAssets) {
    assert.equal(asset.sha256, sha256Hex(await readFile(path.join(repoDir, "client", asset.file))));
  }
  assert.equal(manifest.files.length, baseEntries.size - 1);
  assert.deepEqual(manifest.files.map(file => file.path), [...manifest.files.map(file => file.path)].sort());
  for (const file of manifest.files) {
    assert.ok(baseEntries.has(file.path), `清单文件应存在于包内：${file.path}`);
    const data = baseEntries.get(file.path);
    assert.equal(file.sha256, sha256Hex(data));
    assert.equal(file.size, data.length);
  }

  const secondOutput = path.join(fixtureRoot, "out", "release-twice.tar.gz");
  const second = await packRelease({ root: repoDir, output: secondOutput });
  assert.equal(second.packageSha256, baseResult.packageSha256, "同一干净提交重复打包应得到相同摘要");
  assert.deepEqual(await readFile(secondOutput), baseBytes);

  await assert.rejects(
    packRelease({ root: repoDir, output: path.join(repoDir, "release.tar.gz") }),
    error => error instanceof ReleaseError && /outside the repository/.test(error.message)
  );
});

test("R56 缺少 drizzle 即使 Vault 可启动仍失败", async () => {
  const entries = cloneEntries();
  const manifest = JSON.parse(entries.get(MANIFEST_FILE).toString("utf8"));
  for (const relative of [...entries.keys()]) {
    if (relative.startsWith("drizzle/")) entries.delete(relative);
  }
  manifest.migrations = [];
  manifest.files = manifest.files.filter(file => !file.path.startsWith("drizzle/"));
  writeManifest(entries, manifest);
  const file = await writeCase("missing-drizzle.tar.gz", entries);
  const result = await runVerifyCli(file);
  assertRejected(result, ["[R56]", "drizzle", "missing drizzle migration metadata"]);
  assert.ok(!result.stdout.includes("sqlite=ok") && !result.stdout.includes("vault=ok"));
});

test("R56 缺失运行依赖失败", async () => {
  const entries = cloneEntries();
  const manifest = JSON.parse(entries.get(MANIFEST_FILE).toString("utf8"));
  for (const relative of [...entries.keys()]) {
    if (relative.startsWith("node_modules/yaml/")) entries.delete(relative);
  }
  manifest.files = manifest.files.filter(file => !file.path.startsWith("node_modules/yaml/"));
  writeManifest(entries, manifest);
  const file = await writeCase("missing-dependency.tar.gz", entries);
  const result = await runVerifyCli(file);
  assertRejected(result, ["[R56]", "missing runtime dependency", "yaml", "node_modules/yaml/package.json"]);
});

test("R56 文件摘要不匹配失败，篡改文件或清单摘要均拒绝", async () => {
  const tamperedFile = cloneEntries();
  tamperedFile.set("images.mjs", Buffer.concat([tamperedFile.get("images.mjs"), Buffer.from("\n// tampered\n")]));
  const fileCase = await writeCase("digest-file.tar.gz", tamperedFile);
  assertRejected(await runVerifyCli(fileCase), ["[R56]", "digest mismatch", "images.mjs"]);

  const tamperedManifest = cloneEntries();
  const manifest = JSON.parse(tamperedManifest.get(MANIFEST_FILE).toString("utf8"));
  const local = manifest.files.find(entry => entry.path === "local.mjs");
  local.sha256 = (local.sha256[0] === "0" ? "1" : "0") + local.sha256.slice(1);
  writeManifest(tamperedManifest, manifest);
  const manifestCase = await writeCase("digest-manifest.tar.gz", tamperedManifest);
  assertRejected(await runVerifyCli(manifestCase), ["[R56]", "digest mismatch", "local.mjs"]);
});

test("R56 版本、REVISION 与清单绑定不一致失败", async () => {
  const badRevision = cloneEntries();
  badRevision.set(REVISION_FILE, Buffer.from("0".repeat(40) + "\n", "utf8"));
  const revisionCase = await writeCase("bad-revision.tar.gz", badRevision);
  assertRejected(await runVerifyCli(revisionCase), ["[R56]", "REVISION", "does not match manifest revision"]);

  const badVersion = cloneEntries();
  const manifest = JSON.parse(badVersion.get(MANIFEST_FILE).toString("utf8"));
  const pkg = JSON.parse(badVersion.get("package.json").toString("utf8"));
  pkg.version = "9.9.9";
  updateFile(badVersion, manifest, "package.json", JSON.stringify(pkg, null, 2) + "\n");
  writeManifest(badVersion, manifest);
  const versionCase = await writeCase("bad-version.tar.gz", badVersion);
  assertRejected(await runVerifyCli(versionCase), ["[R56]", "version metadata mismatch", "package.json"]);
});

test("R56 阻断目录逃逸与符号/硬链接归档", async () => {
  const escapeCase = await writeRawCase("escape.tar.gz", rawTarGz([
    { name: "../escape.txt", data: "evil" }
  ]));
  assertRejected(await runVerifyCli(escapeCase), ["[R56]", "../escape.txt", "escapes or is invalid"]);

  const symlinkCase = await writeRawCase("symlink.tar.gz", rawTarGz([
    { name: "evil-link", type: "2", linkname: "local.mjs" }
  ]));
  assertRejected(await runVerifyCli(symlinkCase), ["[R56]", "symbolic link", "evil-link", "blocked"]);

  const hardlinkCase = await writeRawCase("hardlink.tar.gz", rawTarGz([
    { name: "evil-hard", type: "1", linkname: "local.mjs" }
  ]));
  assertRejected(await runVerifyCli(hardlinkCase), ["[R56]", "hard link", "evil-hard", "blocked"]);

  const backslashCase = await writeRawCase("backslash.tar.gz", rawTarGz([
    { name: "..\\escape.txt", data: "evil" }
  ]));
  assertRejected(await runVerifyCli(backslashCase), ["[R56]", "escape.txt", "not a safe relative path"]);
});

test("R56 只打包必要文件，清单外的额外源码或开发文件被拒绝", async () => {
  const entries = cloneEntries();
  const manifest = JSON.parse(entries.get(MANIFEST_FILE).toString("utf8"));
  const extra = Buffer.from("export const leaked = true;\n", "utf8");
  entries.set("client/app.js", extra);
  manifest.files.push({ path: "client/app.js", sha256: sha256Hex(extra), size: extra.length });
  manifest.files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  writeManifest(entries, manifest);
  const file = await writeCase("extra-source.tar.gz", entries);
  assertRejected(await runVerifyCli(file), ["[R56]", "unexpected release file", "client/app.js"]);
});

test("R57 验收环境清理独立构造的继承配置并保留系统变量", () => {
  const parent = {
    PATH: "/usr/bin",
    SystemRoot: "C:\\Windows",
    HOME: "/tmp/home",
    JOURNAL_DATA: "/fake/data",
    journal_vault: "/fake/vault",
    JOURNAL_ORIGIN: "https://evil.invalid",
    SHIJI_RELEASE: "/fake/release",
    SHIJI_PASSWORD_HASH: "fake",
    PORT: "70001",
    HTTP_PROXY: "http://proxy.invalid:8080",
    NODE_OPTIONS: "--require=/fake/hook.js",
    NODE_PATH: "/fake/node_modules",
    QA_KEEP: "leak"
  };
  const env = createReleaseEnv({ PORT: "0", JOURNAL_DATA: "/tmp/real-data" }, parent);
  assert.equal(env.PORT, "0");
  assert.equal(env.JOURNAL_DATA, "/tmp/real-data");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.SystemRoot, "C:\\Windows");
  assert.equal(env.HOME, "/tmp/home");
  for (const key of ["journal_vault", "JOURNAL_ORIGIN", "SHIJI_RELEASE", "SHIJI_PASSWORD_HASH",
    "HTTP_PROXY", "NODE_OPTIONS", "NODE_PATH", "QA_KEEP"]) {
    assert.equal(key in env, false, `${key} 不应传入发布验证子进程`);
  }
  const vaultEnv = createReleaseEnv({ PORT: "0", JOURNAL_VAULT: "/tmp/real-vault" }, parent);
  assert.equal(vaultEnv.JOURNAL_VAULT, "/tmp/real-vault");
  assert.equal("JOURNAL_DATA" in vaultEnv, false);
});

test("R56 已存在的输出文件不能被重新打包覆盖", async () => {
  const output = path.join(fixtureRoot, "out", "existing.tar.gz");
  await writeFile(output, "preserve");
  await assert.rejects(packRelease({ root: repoDir, output }), /already exists/);
  assert.equal(await readFile(output, "utf8"), "preserve");
});
