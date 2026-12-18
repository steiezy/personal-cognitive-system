import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildProject } from "../build.mjs";
import { clientAssetPath, loadClientAssets, repoRoot } from "./browser-assets.mjs";
import { writeTarGz } from "./release-archive.mjs";
import { ReleaseError } from "./release-error.mjs";
import {
  MANIFEST_FILE, MANIFEST_VERSION, parseJournal, parseMigrationsModule, REVISION_FILE,
  RUNTIME_ROOT_FILES, sha256Hex
} from "./release-manifest.mjs";

const GIT_MAX_BUFFER = 4 * 1024 * 1024;

function isWithin(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function assertOutsideRepository(root, output) {
  const rootPath = path.resolve(root);
  const outputPath = path.resolve(output);
  if (isWithin(rootPath, outputPath)) {
    throw new ReleaseError(
      "R56",
      `release output must stay outside the repository: ${outputPath}`,
      "Choose an output path outside the repository, e.g. npm run pack:release -- <external-dir>/shiji-release.tar.gz."
    );
  }
  let existing = path.dirname(outputPath);
  while (true) {
    try {
      await lstat(existing);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const next = path.dirname(existing);
      if (next === existing) break;
      existing = next;
    }
  }
  const realRoot = await realpath(rootPath);
  const realExisting = await realpath(existing);
  const realOutput = path.resolve(realExisting, path.relative(existing, outputPath));
  if (isWithin(realRoot, realOutput)) {
    throw new ReleaseError("R56", `release output resolves inside the repository: ${realOutput}`);
  }
  try {
    await lstat(outputPath);
    throw new ReleaseError("R56", `release output already exists: ${outputPath}`, "Choose a new output file.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function gitOutput(root, args) {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    const stderr = String(error?.stderr ?? "").trim();
    throw new ReleaseError(
      "R56",
      `cannot inspect git state for release packing${stderr ? `: ${stderr}` : ` (${error?.message ?? error})`}`,
      "Pack from a clean committed Git worktree with git available on PATH."
    );
  }
}

function readRevisionAndRequireCleanWorktree(root) {
  const revision = gitOutput(root, ["rev-parse", "HEAD"]).trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new ReleaseError("R56", `git HEAD is not a full commit SHA: ${revision || "(empty)"}`);
  }
  const status = gitOutput(root, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.trim()) {
    const lines = status.replace(/\r\n/g, "\n").trim().split("\n").slice(0, 5);
    throw new ReleaseError(
      "R56",
      `release source worktree is dirty; commit changes so REVISION matches the packaged files: ${lines.join("; ")}`,
      "Commit or discard working tree changes (including untracked files) before running npm run pack:release."
    );
  }
  return revision;
}

function toPosix(relative) {
  return relative.split(path.sep).join("/");
}

async function collectTree(sourceDir, relativeDir, target, { skipNestedNodeModules = false } = {}) {
  const directory = path.join(sourceDir, relativeDir);
  const info = await lstat(directory).catch(() => null);
  if (!info?.isDirectory()) {
    throw new ReleaseError("R56", `missing release source directory: ${toPosix(relativeDir)}`);
  }
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    const relative = path.posix.join(toPosix(relativeDir), entry.name);
    const absolute = path.join(directory, entry.name);
    const entryInfo = await lstat(absolute);
    if (entryInfo.isSymbolicLink()) {
      throw new ReleaseError("R56", `refusing to pack symbolic link: ${relative}`);
    }
    if (entryInfo.isDirectory()) {
      if (skipNestedNodeModules && entry.name === "node_modules") continue;
      await collectTree(sourceDir, relative, target, { skipNestedNodeModules });
    } else if (entryInfo.isFile()) {
      const data = await readFile(absolute);
      if (target.has(relative)) throw new ReleaseError("R56", `duplicate release file: ${relative}`);
      target.set(relative, data);
    } else {
      throw new ReleaseError("R56", `refusing to pack non-regular file: ${relative}`);
    }
  }
}

async function addRuntimeRootFiles(root, target) {
  for (const relative of [...RUNTIME_ROOT_FILES, "package.json", "package-lock.json"]) {
    const absolute = path.join(root, relative);
    const info = await lstat(absolute).catch(() => null);
    if (!info?.isFile()) {
      throw new ReleaseError("R56", `missing runtime source file: ${relative}`);
    }
    const data = await readFile(absolute);
    if (target.has(relative)) throw new ReleaseError("R56", `duplicate release file: ${relative}`);
    target.set(relative, data);
  }
}

function collectMigrations(entries, drizzleFiles) {
  const migrations = parseMigrationsModule(entries.get("migrations.mjs").toString("utf8"));
  const expected = new Set([...migrations.map(name => `drizzle/${name}`), "drizzle/meta/_journal.json"]);
  for (const name of expected) {
    if (!drizzleFiles.has(name)) {
      throw new ReleaseError("R56", `missing drizzle file while packing: ${name}`);
    }
  }
  for (const name of drizzleFiles.keys()) {
    if (!expected.has(name)) {
      throw new ReleaseError("R56", `unexpected file under drizzle/: ${name}`);
    }
    if (name.endsWith(".sql") && drizzleFiles.get(name).length === 0) {
      throw new ReleaseError("R56", `empty drizzle migration file: ${name}`);
    }
  }
  const journal = parseJournal(drizzleFiles.get("drizzle/meta/_journal.json").toString("utf8"));
  if (journal.length !== migrations.length) {
    throw new ReleaseError("R56", "drizzle/meta/_journal.json entry count does not match migrations.mjs");
  }
  journal.forEach((entry, index) => {
    const expectedTag = migrations[index].slice(0, -4);
    if (entry?.tag !== expectedTag || entry?.idx !== index) {
      throw new ReleaseError(
        "R56",
        `drizzle/meta/_journal.json order does not match migrations.mjs at index ${index} (expected ${expectedTag}, found ${entry?.tag})`
      );
    }
  });
  return migrations;
}

function sortedRecord(value) {
  return JSON.stringify(Object.fromEntries(Object.entries(value ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

async function collectDependencies(root, pkg, lock, entries) {
  const lockPackages = lock?.packages ?? {};
  const rootLock = lockPackages[""] ?? {};
  const declared = pkg?.dependencies ?? {};
  if (sortedRecord(rootLock.dependencies) !== sortedRecord(declared)) {
    throw new ReleaseError("R56", "package-lock.json root dependencies do not match package.json dependencies");
  }
  const prodPackages = Object.entries(lockPackages)
    .filter(([packagePath, info]) => packagePath.startsWith("node_modules/") && info && !info.dev && !info.devOptional && !info.link)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const dependencies = [];
  const names = new Map();
  for (const [packagePath, info] of prodPackages) {
    const packageDir = path.join(root, ...packagePath.split("/"));
    const packageJsonFile = path.join(packageDir, "package.json");
    const packageInfo = await lstat(packageJsonFile).catch(() => null);
    if (!packageInfo?.isFile()) {
      throw new ReleaseError("R56", `missing runtime dependency package metadata: ${packagePath}/package.json`);
    }
    const packageJson = JSON.parse(await readFile(packageJsonFile, "utf8"));
    if (packageJson.version !== info.version) {
      throw new ReleaseError(
        "R56",
        `installed runtime dependency ${packageJson.name}@${packageJson.version} does not match lockfile version ${info.version}`
      );
    }
    if (typeof packageJson.name !== "string" || !packageJson.name) {
      throw new ReleaseError("R56", `runtime dependency at ${packagePath} has no package name`);
    }
    names.set(packageJson.name, info.version);
    dependencies.push({
      name: packageJson.name,
      version: info.version,
      integrity: info.integrity ?? "",
      path: packagePath
    });
    await collectTree(root, packagePath, entries, { skipNestedNodeModules: true });
  }
  for (const [name, version] of Object.entries(declared)) {
    if (typeof version !== "string" || names.get(name) !== version) {
      throw new ReleaseError(
        "R56",
        `declared runtime dependency ${name}@${version} is not installed at its exact locked version`
      );
    }
  }
  dependencies.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return dependencies;
}

async function collectStaticAssets(root) {
  const assets = await loadClientAssets(root);
  const staticAssets = [];
  const seen = new Set();
  for (const asset of assets) {
    if (!asset || typeof asset.url !== "string" || typeof asset.file !== "string" || typeof asset.type !== "string") {
      throw new ReleaseError("R56", "client asset definition is invalid");
    }
    if (seen.has(asset.url)) throw new ReleaseError("R56", `duplicate static asset URL: ${asset.url}`);
    seen.add(asset.url);
    const abs = clientAssetPath(asset, root);
    const info = await lstat(abs).catch(() => null);
    if (!info?.isFile()) throw new ReleaseError("R56", `missing static asset source file: client/${asset.file}`);
    const data = await readFile(abs);
    staticAssets.push({
      url: asset.url,
      file: asset.file,
      type: asset.type,
      sha256: sha256Hex(data),
      size: data.length
    });
  }
  return staticAssets;
}

export async function packRelease({ root = repoRoot, output } = {}) {
  const rootPath = path.resolve(root);
  if (typeof output !== "string" || !output.trim()) {
    throw new ReleaseError(
      "R56",
      "missing release output path",
      "Run npm run pack:release -- <output.tar.gz> with an output path outside the repository."
    );
  }
  const outputPath = path.resolve(output);
  await assertOutsideRepository(rootPath, outputPath);
  const revision = readRevisionAndRequireCleanWorktree(rootPath);
  try {
    await buildProject({ root: rootPath });
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError("R56", `release build failed: ${error?.message ?? error}`);
  }

  const entries = new Map();
  await addRuntimeRootFiles(rootPath, entries);
  const pkg = JSON.parse(entries.get("package.json").toString("utf8"));
  const lock = JSON.parse(entries.get("package-lock.json").toString("utf8"));
  if (typeof pkg.name !== "string" || !pkg.name || typeof pkg.version !== "string" || !pkg.version) {
    throw new ReleaseError("R56", "package.json must contain a name and version before packing");
  }
  if (pkg.type !== "module" || typeof pkg.engines?.node !== "string" || !pkg.engines.node) {
    throw new ReleaseError("R56", "package.json must declare type module and engines.node before packing");
  }

  const drizzleFiles = new Map();
  await collectTree(rootPath, "drizzle", drizzleFiles);
  const migrations = collectMigrations(entries, drizzleFiles);
  for (const [relative, data] of drizzleFiles) entries.set(relative, data);

  const dependencies = await collectDependencies(rootPath, pkg, lock, entries);
  const staticAssets = await collectStaticAssets(rootPath);
  entries.set(REVISION_FILE, Buffer.from(revision + "\n", "utf8"));

  const files = [...entries.keys()]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map(relative => {
      const data = entries.get(relative);
      return { path: relative, sha256: sha256Hex(data), size: data.length };
    });
  const manifest = {
    manifestVersion: MANIFEST_VERSION,
    name: pkg.name,
    version: pkg.version,
    revision,
    node: pkg.engines.node,
    dependencies,
    migrations,
    staticAssets,
    files
  };
  const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  entries.set(MANIFEST_FILE, manifestBuffer);
  const archive = writeTarGz(entries);

  await mkdir(path.dirname(outputPath), { recursive: true });
  await assertOutsideRepository(rootPath, outputPath);
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, archive, { flag: "wx" });
    await link(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }

  return {
    output: outputPath,
    packageSha256: sha256Hex(archive),
    manifestSha256: sha256Hex(manifestBuffer),
    revision,
    version: pkg.version,
    fileCount: entries.size
  };
}
