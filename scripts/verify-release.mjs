import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clientAssets, repoRoot } from "./browser-assets.mjs";
import { MAX_ARCHIVE_BYTES, readTarGz } from "./release-archive.mjs";
import { ReleaseError } from "./release-error.mjs";
import { sha256Hex } from "./release-manifest.mjs";
import { extractReleaseEntries, verifyReleaseRuntime } from "./release-runtime.mjs";
import { validateRelease } from "./release-validate.mjs";

function isWithin(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function verifyRelease({ packagePath, root = repoRoot } = {}) {
  if (typeof packagePath !== "string" || !packagePath.trim()) {
    throw new ReleaseError(
      "R56",
      "missing candidate release package path",
      "Run npm run verify:release -- <package.tar.gz> with the candidate package outside the repository."
    );
  }
  const resolvedPackage = path.resolve(packagePath);
  let info;
  try {
    info = await lstat(resolvedPackage);
  } catch (error) {
    if (error.code === "ENOENT") throw new ReleaseError("R56", `release package does not exist: ${resolvedPackage}`);
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ReleaseError("R56", `release package must be a regular file (not a link or directory): ${resolvedPackage}`);
  }
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw new ReleaseError("R56", `release package is too large (${info.size} bytes, limit ${MAX_ARCHIVE_BYTES})`);
  }
  const archive = await readFile(resolvedPackage);
  const packageSha256 = sha256Hex(archive);
  const entries = readTarGz(archive);
  const validation = validateRelease({ entries, expectedAssets: clientAssets });

  const tempRoot = await mkdtemp(path.join(tmpdir(), "shiji-release-verify-"));
  try {
    const realRepo = await realpath(path.resolve(root));
    const realTemp = await realpath(tempRoot);
    if (isWithin(realRepo, realTemp)) {
      throw new ReleaseError(
        "R57",
        `verification temp directory must stay outside the repository: ${realTemp}`,
        "Point the system temporary directory outside the repository and rerun npm run verify:release."
      );
    }
    const extractedDir = path.join(realTemp, "release");
    await mkdir(extractedDir);
    await extractReleaseEntries(entries, extractedDir);
    const runtime = await verifyReleaseRuntime({
      extractedDir,
      tempRoot: realTemp,
      manifest: validation.manifest,
      repoRoot: realRepo
    });
    if (!runtime.sqlite?.restartVerified || !runtime.vault?.restartVerified ||
        !runtime.vault.r34 || !runtime.vault.r41) {
      throw new ReleaseError("R57", "runtime verification did not complete every required release check");
    }
    return {
      packagePath: resolvedPackage,
      packageSha256,
      manifestSha256: validation.manifestSha256,
      revision: validation.revision,
      version: validation.version,
      sqlite: runtime.sqlite,
      vault: runtime.vault
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    throw new ReleaseError(
      "R56",
      "verify:release expects exactly one candidate package path",
      "Run npm run verify:release -- <package.tar.gz>."
    );
  }
  const result = await verifyRelease({ packagePath: args[0] });
  console.log("verify:release passed");
  console.log("package=" + result.packagePath);
  console.log("packageSha256=" + result.packageSha256);
  console.log("manifestSha256=" + result.manifestSha256);
  console.log("revision=" + result.revision);
  console.log("version=" + result.version);
  console.log("sqlite=ok (journal.sqlite created, synthetic message persisted across restart, page/static assets verified)");
  console.log("vault=ok (synthetic conclusion saved and read across restart, page/static assets verified)");
  console.log("playwright=R34 ok, R41 ok (failure recovery)");
  console.log("notice=verification success is not release authorization; re-run npm run verify:release after repacking.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    if (error instanceof ReleaseError) console.error(error.format());
    else console.error(`[R56] verify:release failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  }
}
