import eslint from "eslint";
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

const REQUIRED_FILES = [
  "client/app.js",
  "client/drafts.js",
  "worker.mjs",
  "local.mjs",
  "build.mjs",
  "migrations.mjs",
  "tests/browser.cjs"
];

export async function checkLint({ root = repoRoot } = {}) {
  const issues = [];
  const eslintEngine = new ESLint({ cwd: root, errorOnUnmatchedPattern: true });
  let results;
  try {
    results = await eslintEngine.lintFiles(LINT_PATTERNS);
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
  for (const required of REQUIRED_FILES) {
    if (!linted.has(required)) {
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
