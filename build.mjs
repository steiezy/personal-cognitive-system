import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clientAssetPath, loadClientAssets, repoRoot } from "./scripts/browser-assets.mjs";
import { checkClientGraph, verifyWorkerAssets } from "./scripts/check-browser-assets.mjs";
import { issue, QualityError } from "./scripts/quality-error.mjs";

export async function buildProject({ root = repoRoot } = {}) {
  let assets;
  try {
    assets = await loadClientAssets(root);
  } catch (error) {
    throw new QualityError([issue(
      "R43",
      "scripts/browser-assets.mjs",
      `cannot load shared browser asset definition from ${root}: ${error?.message ?? error}`,
      "Keep scripts/browser-assets.mjs side-effect-free with an exported clientAssets list, then rerun npm run verify:quick."
    )]);
  }
  const { issues } = await checkClientGraph({ root, assets });
  if (issues.length) throw new QualityError(issues);

  const outfile = path.join(root, "dist", "server", "index.js");
  try {
    await build({
      absWorkingDir: root,
      entryPoints: ["worker.mjs"],
      outfile,
      bundle: true,
      format: "esm",
      target: "es2022",
      platform: "browser",
      logLevel: "silent",
      plugins: [{ name: "browser-assets", setup(builder) {
        builder.onResolve({ filter: /^journal:assets$/ }, () => ({ path: "assets", namespace: "journal" }));
        builder.onLoad({ filter: /.*/, namespace: "journal" }, async () => {
          const embedded = {};
          for (const asset of assets) {
            embedded[asset.url] = [asset.type, await readFile(clientAssetPath(asset, root), "utf8")];
          }
          return { contents: "export default " + JSON.stringify(embedded), loader: "js" };
        });
      }}]
    });
  } catch (error) {
    const details = Array.isArray(error?.errors) ? error.errors : [];
    if (details.length) {
      throw new QualityError(details.map(detail => {
        const file = detail.location?.file ?? "worker.mjs";
        const location = detail.location ? `:${detail.location.line}:${(detail.location.column ?? 0) + 1}` : "";
        return issue(
          "R43",
          file + location,
          `Worker build failed: ${detail.text ?? String(detail)}`,
          "Fix the reported Worker build error, then rerun npm run verify:quick."
        );
      }));
    }
    throw error;
  }

  const servedIssues = await verifyWorkerAssets({ root, assets });
  if (servedIssues.length) throw new QualityError(servedIssues);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await buildProject();
  } catch (error) {
    console.error(error instanceof QualityError ? error.message : error?.stack ?? String(error));
    process.exitCode = 1;
  }
}
