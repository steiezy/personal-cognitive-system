import { createHash } from "node:crypto";
import { parse } from "acorn";
import { ReleaseError } from "./release-error.mjs";

export const MANIFEST_FILE = "RELEASE-MANIFEST.json";
export const REVISION_FILE = "REVISION";
export const MANIFEST_VERSION = 1;

export const RUNTIME_ROOT_FILES = Object.freeze([
  "local.mjs",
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
  "archive-network-proxy.mjs",
  "migrations.mjs",
  "vault.mjs",
  "vault-format.mjs",
  "images.mjs",
  "search.mjs",
  "dist/server/index.js"
]);

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function parseMigrationsModule(source) {
  let ast;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    throw new ReleaseError("R56", `cannot parse migrations.mjs in the release package (${error.message})`);
  }
  let init = null;
  for (const statement of ast.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declaration.declarations) {
      if (declarator.id?.type === "Identifier" && declarator.id.name === "migrations") init = declarator.init;
    }
  }
  if (init?.type === "CallExpression" && init.callee?.type === "MemberExpression" &&
      init.callee.object?.type === "Identifier" && init.callee.object.name === "Object" &&
      !init.callee.computed && init.callee.property?.type === "Identifier" &&
      init.callee.property.name === "freeze" && init.arguments?.length === 1) {
    init = init.arguments[0];
  }
  if (init?.type !== "ArrayExpression" || !init.elements.length) {
    throw new ReleaseError(
      "R56",
      "migrations.mjs must export a non-empty ordered array of migration file names",
      "Keep export const migrations = Object.freeze([...]) side-effect free and ordered like drizzle/meta/_journal.json."
    );
  }
  const names = [];
  for (const element of init.elements) {
    if (element?.type !== "Literal" || typeof element.value !== "string" || !/^[0-9]{4}_[a-z0-9_]+\.sql$/.test(element.value)) {
      throw new ReleaseError("R56", "migrations.mjs contains an invalid migration file name in its exported array");
    }
    names.push(element.value);
  }
  if (new Set(names).size !== names.length) {
    throw new ReleaseError("R56", "migrations.mjs lists a migration file more than once");
  }
  return names;
}

export function parseJournal(text) {
  let journal;
  try {
    journal = JSON.parse(text);
  } catch (error) {
    throw new ReleaseError("R56", `drizzle/meta/_journal.json is not valid JSON (${error.message})`);
  }
  if (!Array.isArray(journal?.entries)) {
    throw new ReleaseError("R56", "drizzle/meta/_journal.json must contain an entries array");
  }
  return journal.entries;
}

export function assertNodeEngine(engine, current = process.versions.node) {
  const match = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(engine ?? "").trim());
  if (!match) {
    throw new ReleaseError("R56", `unsupported Node engine requirement in release manifest: "${engine}"`);
  }
  const required = [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
  const actual = current.split(".").map(part => Number.parseInt(part, 10));
  for (let index = 0; index < 3; index++) {
    const left = actual[index] ?? 0;
    const right = required[index];
    if (left > right) return;
    if (left < right) {
      throw new ReleaseError("R56", `Node ${current} does not satisfy the release engine requirement ${engine}`);
    }
  }
}
