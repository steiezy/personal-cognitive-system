import { validateEntryPath } from "./release-archive.mjs";
import { ReleaseError } from "./release-error.mjs";
import {
  MANIFEST_FILE, MANIFEST_VERSION, parseJournal, parseMigrationsModule, REVISION_FILE,
  RUNTIME_ROOT_FILES, assertNodeEngine, sha256Hex
} from "./release-manifest.mjs";

const MANIFEST_KEYS = Object.freeze([
  "manifestVersion", "name", "version", "revision", "node", "dependencies", "migrations",
  "staticAssets", "files"
]);
const DEPENDENCY_KEYS = Object.freeze(["name", "version", "integrity", "path"]);
const ASSET_KEYS = Object.freeze(["url", "file", "type", "sha256", "size"]);
const FILE_KEYS = Object.freeze(["path", "sha256", "size"]);

function fail(detail, action = "Repack with npm run pack:release and rerun npm run verify:release.") {
  throw new ReleaseError("R56", detail, action);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isPlainObject(value)) fail(`${label} must be a JSON object`);
  return value;
}

function requireOnlyKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label} contains unexpected field "${key}"`);
  }
  for (const key of allowed) {
    if (!(key in value)) fail(`${label} is missing field "${key}"`);
  }
}

function sortedRecord(value) {
  return JSON.stringify(Object.fromEntries(Object.entries(value ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

function parseJsonEntry(entries, relative, label) {
  try {
    return JSON.parse(entries.get(relative).toString("utf8"));
  } catch (error) {
    fail(`${label} is not valid JSON (${error.message})`);
  }
}

function validateManifestShape(entries) {
  if (!entries.has(MANIFEST_FILE)) {
    fail(`missing independent integrity manifest ${MANIFEST_FILE}`);
  }
  const manifestBuffer = entries.get(MANIFEST_FILE);
  let manifest;
  try {
    manifest = JSON.parse(manifestBuffer.toString("utf8"));
  } catch (error) {
    fail(`${MANIFEST_FILE} is not valid JSON (${error.message})`);
  }
  requireObject(manifest, MANIFEST_FILE);
  requireOnlyKeys(manifest, MANIFEST_KEYS, MANIFEST_FILE);
  if (manifest.manifestVersion !== MANIFEST_VERSION) {
    fail(`unsupported manifestVersion ${manifest.manifestVersion}; expected ${MANIFEST_VERSION}`);
  }
  if (typeof manifest.name !== "string" || !manifest.name) fail("manifest name must be a non-empty string");
  if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    fail(`manifest version is invalid: ${manifest.version}`);
  }
  if (typeof manifest.revision !== "string" || !/^[0-9a-f]{40}$/.test(manifest.revision)) {
    fail("manifest revision must be a full 40-character lowercase git SHA");
  }
  if (typeof manifest.node !== "string" || !manifest.node) fail("manifest node engine requirement is missing");
  for (const field of ["dependencies", "migrations", "staticAssets", "files"]) {
    if (!Array.isArray(manifest[field])) fail(`manifest ${field} must be an array`);
  }
  return { manifest, manifestBuffer };
}

function validateCoreFiles(entries) {
  for (const relative of [...RUNTIME_ROOT_FILES, "package.json", "package-lock.json"]) {
    if (!entries.has(relative)) fail(`missing runtime file: ${relative}`);
  }
  if (!entries.has(REVISION_FILE)) fail(`missing ${REVISION_FILE} file`);
}

function validateRevision(entries, manifest) {
  const raw = entries.get(REVISION_FILE).toString("utf8");
  const revision = raw.replace(/\r?\n$/, "");
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    fail(`${REVISION_FILE} must contain one full 40-character lowercase git SHA (found ${JSON.stringify(raw.slice(0, 80))})`);
  }
  if (revision !== manifest.revision) {
    fail(`${REVISION_FILE} ${revision} does not match manifest revision ${manifest.revision}`);
  }
  return revision;
}

function validateVersion(entries, manifest) {
  const pkg = requireObject(parseJsonEntry(entries, "package.json", "package.json"), "package.json");
  const lock = requireObject(parseJsonEntry(entries, "package-lock.json", "package-lock.json"), "package-lock.json");
  if (pkg.name !== manifest.name) {
    fail(`version metadata mismatch: manifest name ${manifest.name} does not match package.json name ${pkg.name}`);
  }
  if (pkg.version !== manifest.version) {
    fail(`version metadata mismatch: manifest version ${manifest.version} does not match package.json version ${pkg.version}`);
  }
  if (pkg.type !== "module") fail("package.json must declare type module for the release runtime");
  if (pkg.engines?.node !== manifest.node) {
    fail(`version metadata mismatch: manifest node ${manifest.node} does not match package.json engines.node ${pkg.engines?.node}`);
  }
  assertNodeEngine(manifest.node);
  if (lock.name !== undefined && lock.name !== pkg.name) {
    fail(`version metadata mismatch: package-lock.json name ${lock.name} does not match package.json name ${pkg.name}`);
  }
  if (lock.version !== undefined && lock.version !== pkg.version) {
    fail(`version metadata mismatch: package-lock.json version ${lock.version} does not match package.json version ${pkg.version}`);
  }
  const rootLock = lock.packages?.[""];
  if (rootLock?.version !== pkg.version) {
    fail(`version metadata mismatch: package-lock.json root version ${rootLock?.version} does not match package.json version ${pkg.version}`);
  }
  if (sortedRecord(rootLock?.dependencies) !== sortedRecord(pkg.dependencies)) {
    fail("version metadata mismatch: package-lock.json root dependencies do not match package.json dependencies");
  }
  return { pkg, lock };
}

function validateMigrations(entries, manifest) {
  const parsed = parseMigrationsModule(entries.get("migrations.mjs").toString("utf8"));
  const drizzlePaths = [...entries.keys()].filter(relative => relative.startsWith("drizzle/"));
  const allowed = new Set([...parsed.map(name => `drizzle/${name}`), "drizzle/meta/_journal.json"]);
  if (!entries.has("drizzle/meta/_journal.json")) {
    fail("missing drizzle migration metadata: drizzle/meta/_journal.json is absent");
  }
  const missing = parsed.filter(name => !entries.has(`drizzle/${name}`));
  if (missing.length) {
    fail(`missing drizzle migration file(s): ${missing.map(name => `drizzle/${name}`).join(", ")}`);
  }
  const extra = drizzlePaths.filter(relative => !allowed.has(relative));
  if (extra.length) {
    fail(`unexpected drizzle file(s): ${extra.join(", ")}`);
  }
  for (const name of parsed) {
    if (entries.get(`drizzle/${name}`).length === 0) {
      fail(`empty drizzle migration file: drizzle/${name}`);
    }
  }
  const journal = parseJournal(entries.get("drizzle/meta/_journal.json").toString("utf8"));
  if (journal.length !== parsed.length) {
    fail(`drizzle/meta/_journal.json has ${journal.length} entries but migrations.mjs lists ${parsed.length}`);
  }
  journal.forEach((entry, index) => {
    const expectedTag = parsed[index].slice(0, -4);
    if (entry?.idx !== index || entry?.tag !== expectedTag) {
      fail(`drizzle/meta/_journal.json order does not match migrations.mjs at index ${index} (expected ${expectedTag}, found ${entry?.tag})`);
    }
  });
  if (manifest.migrations.length !== parsed.length || manifest.migrations.some((name, index) => name !== parsed[index])) {
    fail("release manifest drizzle migrations do not match migrations.mjs");
  }
  return { parsed, allowedPaths: allowed };
}

function validateDependencies(entries, manifest, pkg, lock) {
  const deps = manifest.dependencies;
  const names = new Set();
  const paths = new Set();
  for (const [index, dep] of deps.entries()) {
    const label = `manifest dependencies[${index}]`;
    requireObject(dep, label);
    requireOnlyKeys(dep, DEPENDENCY_KEYS, label);
    if (typeof dep.name !== "string" || !dep.name) fail(`${label} name is invalid`);
    if (typeof dep.version !== "string" || !dep.version) fail(`${label} version is invalid`);
    if (typeof dep.integrity !== "string") fail(`${label} integrity is invalid`);
    if (typeof dep.path !== "string" || !dep.path.startsWith("node_modules/")) {
      fail(`${label} path must be a node_modules package path`);
    }
    validateEntryPath(dep.path, { directory: true });
    if (names.has(dep.name)) fail(`duplicate manifest dependency ${dep.name}`);
    if (paths.has(dep.path)) fail(`duplicate manifest dependency path ${dep.path}`);
    names.add(dep.name);
    paths.add(dep.path);
  }

  const lockPackages = lock.packages ?? {};
  const declared = requireObject(pkg.dependencies ?? {}, "package.json dependencies");
  for (const [name, spec] of Object.entries(declared)) {
    if (typeof spec !== "string") fail(`package.json dependency ${name} must pin one exact version`);
    const dep = deps.find(item => item.name === name);
    if (!dep) fail(`release manifest is missing runtime dependency ${name}@${spec}`);
    if (dep.version !== spec) {
      fail(`runtime dependency version mismatch for ${name}: package.json requires ${spec}, manifest has ${dep.version}`);
    }
  }
  for (const dep of deps) {
    const lockInfo = lockPackages[dep.path];
    if (!lockInfo) fail(`manifest dependency ${dep.name}@${dep.version} is not present in package-lock.json (${dep.path})`);
    if (lockInfo.dev || lockInfo.devOptional || lockInfo.link) {
      fail(`manifest dependency ${dep.name}@${dep.version} is not a production lockfile dependency`);
    }
    if (lockInfo.version !== dep.version) {
      fail(`runtime dependency version mismatch for ${dep.name}: manifest has ${dep.version}, lockfile has ${lockInfo.version}`);
    }
    if ((lockInfo.integrity ?? "") !== dep.integrity) {
      fail(`runtime dependency integrity mismatch for ${dep.name}@${dep.version}`);
    }
    if (!declared[dep.name]) {
      const rootPath = `node_modules/${dep.name}`;
      if (dep.path === rootPath) fail(`release manifest lists undeclared dependency ${dep.name}`);
    }
    const metadataPath = `${dep.path}/package.json`;
    if (!entries.has(metadataPath)) {
      fail(`missing runtime dependency ${dep.name}@${dep.version}: ${metadataPath} is absent`);
    }
  }

  const prodPaths = Object.entries(lockPackages)
    .filter(([packagePath, info]) => packagePath.startsWith("node_modules/") && info &&
      !info.dev && !info.devOptional && !info.link)
    .map(([packagePath]) => packagePath)
    .sort();
  const manifestPaths = deps.map(dep => dep.path).sort();
  for (const packagePath of prodPaths) {
    if (!paths.has(packagePath)) {
      fail(`release manifest is missing runtime dependency ${packagePath.replace(/^node_modules\//, "")} (${packagePath})`);
    }
  }
  for (const packagePath of manifestPaths) {
    if (!prodPaths.includes(packagePath)) fail(`manifest lists non-production dependency path ${packagePath}`);
  }

  for (const dep of deps) {
    const metadata = requireObject(
      parseJsonEntry(entries, `${dep.path}/package.json`, `${dep.path}/package.json`),
      `${dep.path}/package.json`
    );
    if (metadata.name !== dep.name || metadata.version !== dep.version) {
      fail(`runtime dependency version mismatch: ${dep.path} contains ${metadata.name}@${metadata.version}, expected ${dep.name}@${dep.version}`);
    }
  }

  for (const relative of entries.keys()) {
    if (!relative.startsWith("node_modules/")) continue;
    if (!deps.some(dep => relative.startsWith(dep.path + "/"))) {
      fail(`unexpected release file ${relative} (not a locked runtime dependency)`);
    }
  }
  return deps;
}

function validateFileManifest(entries, manifest, extraAllowed) {
  const allowed = new Set([
    ...RUNTIME_ROOT_FILES, "package.json", "package-lock.json", REVISION_FILE, MANIFEST_FILE,
    ...extraAllowed
  ]);
  for (const relative of entries.keys()) {
    if (relative === MANIFEST_FILE) continue;
    const runtimeAllowed = allowed.has(relative) ||
      manifest.dependencies.some(dep => relative.startsWith(dep.path + "/"));
    if (!runtimeAllowed) {
      fail(`unexpected release file ${relative} (only runtime files belong in the release package)`);
    }
  }

  const seen = new Map();
  for (const [index, file] of manifest.files.entries()) {
    const label = `manifest files[${index}]`;
    requireObject(file, label);
    requireOnlyKeys(file, FILE_KEYS, label);
    if (typeof file.path !== "string" || !file.path) fail(`${label} path is invalid`);
    try {
      validateEntryPath(file.path);
    } catch (error) {
      if (error instanceof ReleaseError) fail(`manifest files[${index}] path is unsafe: ${file.path}`);
      throw error;
    }
    if (file.path === MANIFEST_FILE) fail(`${MANIFEST_FILE} must not list itself in files`);
    if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      fail(`${label} sha256 is invalid for ${file.path}`);
    }
    if (!Number.isSafeInteger(file.size) || file.size < 0) fail(`${label} size is invalid for ${file.path}`);
    if (seen.has(file.path.toLowerCase())) fail(`duplicate manifest file entry ${file.path}`);
    seen.set(file.path.toLowerCase(), file);
  }

  for (const relative of entries.keys()) {
    if (relative === MANIFEST_FILE) continue;
    if (!seen.has(relative.toLowerCase())) {
      fail(`unexpected release file ${relative} (missing from ${MANIFEST_FILE})`);
    }
  }
  for (const file of manifest.files) {
    if (!entries.has(file.path)) {
      fail(`missing release file listed in ${MANIFEST_FILE}: ${file.path}`);
    }
    const actual = entries.get(file.path);
    const actualSha = sha256Hex(actual);
    if (actual.length !== file.size || actualSha !== file.sha256) {
      fail(
        `digest mismatch for ${file.path}: manifest sha256 ${file.sha256} (${file.size} bytes), ` +
        `actual ${actualSha} (${actual.length} bytes)`
      );
    }
  }
}

function validateStaticAssets(manifest, expectedAssets) {
  const seenUrls = new Set();
  for (const [index, asset] of manifest.staticAssets.entries()) {
    const label = `manifest staticAssets[${index}]`;
    requireObject(asset, label);
    requireOnlyKeys(asset, ASSET_KEYS, label);
    if (typeof asset.url !== "string" || !asset.url.startsWith("/")) fail(`${label} url is invalid`);
    if (typeof asset.file !== "string" || !asset.file) fail(`${label} file is invalid`);
    if (typeof asset.type !== "string" || !asset.type) fail(`${label} type is invalid`);
    if (typeof asset.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(asset.sha256)) fail(`${label} sha256 is invalid`);
    if (!Number.isSafeInteger(asset.size) || asset.size < 0) fail(`${label} size is invalid`);
    if (seenUrls.has(asset.url)) fail(`duplicate static asset URL in manifest: ${asset.url}`);
    seenUrls.add(asset.url);
  }
  const expectedUrls = new Set(expectedAssets.map(asset => asset.url));
  for (const expected of expectedAssets) {
    const actual = manifest.staticAssets.find(asset => asset.url === expected.url);
    if (!actual) fail(`release manifest is missing static asset ${expected.url}`);
    if (actual.file !== expected.file || actual.type !== expected.type) {
      fail(`static asset mismatch for ${expected.url}: manifest has ${actual.file} (${actual.type}), expected ${expected.file} (${expected.type})`);
    }
  }
  for (const asset of manifest.staticAssets) {
    if (!expectedUrls.has(asset.url)) fail(`release manifest lists unexpected static asset ${asset.url}`);
  }
  return manifest.staticAssets;
}

export function validateRelease({ entries, expectedAssets }) {
  const { manifest, manifestBuffer } = validateManifestShape(entries);
  validateCoreFiles(entries);
  const revision = validateRevision(entries, manifest);
  const { pkg, lock } = validateVersion(entries, manifest);
  const migrations = validateMigrations(entries, manifest);
  const dependencies = validateDependencies(entries, manifest, pkg, lock);
  validateFileManifest(entries, manifest, migrations.allowedPaths);
  const staticAssets = validateStaticAssets(manifest, expectedAssets);
  return {
    manifest,
    manifestSha256: sha256Hex(manifestBuffer),
    revision,
    version: pkg.version,
    dependencies,
    staticAssets
  };
}
