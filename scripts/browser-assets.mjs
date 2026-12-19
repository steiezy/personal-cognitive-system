import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Single source of truth for browser resources. Both the Worker build and the
// quality checks read this list, so a new path cannot be added in only one place.
export const clientAssets = Object.freeze([
  Object.freeze({ url: "/", file: "index.html", type: "text/html" }),
  Object.freeze({ url: "/style.css", file: "style.css", type: "text/css" }),
  Object.freeze({ url: "/app.js", file: "app.js", type: "application/javascript" }),
  Object.freeze({ url: "/conclusions/editor-state.js", file: "conclusions/editor-state.js", type: "application/javascript" }),
  Object.freeze({ url: "/conclusions/save-conclusion.js", file: "conclusions/save-conclusion.js", type: "application/javascript" }),
  Object.freeze({ url: "/conclusions/editor-view.js", file: "conclusions/editor-view.js", type: "application/javascript" }),
  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" })
]);

export function clientDir(root = repoRoot) {
  return path.join(root, "client");
}

export function clientAssetPath(asset, root = repoRoot) {
  return path.join(clientDir(root), asset.file);
}

// Load the shared definition from the target root so --root synthetic copies
// can add or change asset mappings without reusing this repository's list.
export async function loadClientAssets(root = repoRoot) {
  const target = path.resolve(root);
  if (target === path.resolve(repoRoot)) return clientAssets;
  const definitionFile = path.join(target, "scripts", "browser-assets.mjs");
  const definitionUrl = pathToFileURL(definitionFile).href + "?quality-check=" + Date.now() + "-" + Math.random();
  const definition = await import(definitionUrl);
  if (!Array.isArray(definition.clientAssets)) {
    throw new Error("scripts/browser-assets.mjs must export clientAssets");
  }
  return definition.clientAssets;
}
