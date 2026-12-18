import eslint from "eslint";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { repoRoot } from "./browser-assets.mjs";
import { issue } from "./quality-error.mjs";

const { ESLint } = eslint;

const LINT_PATTERNS = [
  "*.js",
  "*.mjs",
  "client/**/*.js",
  "scripts/**/*.mjs",
  "tests/**/*.mjs",
  "tests/**/*.cjs"
];

const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "data"]);

function isExpectedLintFile(relative) {
  if (!relative.includes("/")) return /\.(?:js|mjs)$/.test(relative);
  if (relative.startsWith("client/")) return relative.endsWith(".js");
  if (relative.startsWith("scripts/")) return relative.endsWith(".mjs");
  if (relative.startsWith("tests/")) return relative.endsWith(".mjs") || relative.endsWith(".cjs");
  return false;
}

async function collectExpectedFiles(root) {
  const files = new Set([
    "client/app.js", "client/drafts.js", "worker.mjs", "local.mjs",
    "build.mjs", "migrations.mjs", "tests/browser.cjs"
  ]);
  async function walk(directory, relativeDirectory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!relativeDirectory && !["client", "scripts", "tests"].includes(entry.name)) continue;
        if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
        await walk(path.join(directory, entry.name), relative);
      } else if (entry.isFile() && isExpectedLintFile(relative)) {
        files.add(relative);
      }
    }
  }
  await walk(root, "");
  return [...files].sort();
}

export async function checkLint({ root = repoRoot } = {}) {
  const issues = [];
  const eslintEngine = new ESLint({ cwd: root, errorOnUnmatchedPattern: true });
  let results;
  let expectedFiles;
  try {
    results = await eslintEngine.lintFiles(LINT_PATTERNS);
    expectedFiles = await collectExpectedFiles(root);
  } catch (error) {
    return [issue(
      "R42",
      "eslint.config.js",
      `ESLint could not run (${error?.message ?? error})`,
      "Fix eslint.config.js and the installed eslint/globals devDependencies, then rerun npm run verify:quick."
    )];
  }
  const linted = new Map();
  for (const result of results) {
    const relative = path.relative(root, result.filePath).split(path.sep).join("/");
    linted.set(relative, result);
    for (const message of result.messages) {
      if (message.severity < 2) continue;
      const location = `${relative}:${message.line ?? 1}:${message.column ?? 1}`;
      issues.push(issue(
        "R42",
        location,
        `${message.ruleId ?? "parse-error"}: ${message.message}`,
        `Fix ${relative} or its environment/global definition in eslint.config.js, then rerun npm run verify:quick.`
      ));
    }
  }
  for (const required of expectedFiles) {
    if (!linted.has(required) || await eslintEngine.isPathIgnored(path.join(root, required))) {
      issues.push(issue(
        "R42",
        required,
        "required product, build, or test file was not covered by ESLint",
        "Check LINT_PATTERNS in scripts/check-lint.mjs and ignores in eslint.config.js."
      ));
    }
  }
  return issues;
}
