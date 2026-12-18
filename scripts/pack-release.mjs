import path from "node:path";
import { pathToFileURL } from "node:url";
import { ReleaseError } from "./release-error.mjs";
import { packRelease } from "./release-package.mjs";

async function main() {
  const args = process.argv.slice(2);
  let root;
  let output;
  if (args.length === 3 && args[0] === "--root") {
    root = args[1];
    output = args[2];
  } else if (args.length === 1) {
    output = args[0];
  } else {
    throw new ReleaseError(
      "R56",
      "pack:release expects one output package path outside the repository",
      "Run npm run pack:release -- <external-dir>/shiji-release.tar.gz."
    );
  }
  const result = await packRelease({ ...(root ? { root } : {}), output });
  console.log("pack:release passed");
  console.log("output=" + result.output);
  console.log("packageSha256=" + result.packageSha256);
  console.log("manifestSha256=" + result.manifestSha256);
  console.log("revision=" + result.revision);
  console.log("version=" + result.version);
  console.log("files=" + result.fileCount);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    if (error instanceof ReleaseError) console.error(error.format());
    else console.error(`[R56] pack:release failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  }
}
