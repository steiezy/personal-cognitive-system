import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { repoRoot } from "./browser-assets.mjs";
import { issue } from "./quality-error.mjs";

const REAL_SERVER_SCRIPTS = Object.freeze([
  "private-https.mjs",
  "serve-live-check.mjs",
  "vault-server-check.mjs"
]);

function isApiTest(name) {
  return name.endsWith(".test.mjs");
}

function isBrowserTest(name) {
  return name === "browser.cjs" || name.endsWith(".browser.cjs");
}

// Strip shell quotes, normalize Windows separators and relative prefixes, then
// identify the target file name. This only parses command strings; scripts are
// never executed by the quality check.
function commandTargetName(raw) {
  let value = raw.replace(/["']/g, "").trim().replaceAll("\\", "/");
  while (value.startsWith("./")) value = value.slice(2);
  value = path.posix.normalize(value).replace(/\/+$/, "");
  return path.posix.basename(value);
}

export async function checkTestSuites({ root = repoRoot } = {}) {
  const issues = [];
  const testsDir = path.join(root, "tests");
  let files;
  let packageJson;
  try {
    files = (await readdir(testsDir, { withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => entry.name);
    packageJson = JSON.parse(await readFile(path.join(testsDir, "package.json"), "utf8"));
  } catch (error) {
    return [issue(
      "R44",
      "tests/package.json",
      `cannot read test suite layout (${error.code ?? error.message})`,
      "Restore tests/package.json and the tests directory, then rerun npm run verify:quick."
    )];
  }
  const scripts = packageJson?.scripts ?? {};

  const automaticScripts = ["test", "test:api", "test:browser"];
  for (const scriptName of automaticScripts) {
    const command = scripts[scriptName];
    if (typeof command !== "string") continue;
    const tokens = command.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      const target = commandTargetName(token);
      if (REAL_SERVER_SCRIPTS.includes(target)) {
        issues.push(issue(
          "R44",
          "tests/package.json",
          `${scriptName} must not auto-run real server script tests/${target} (token ${token})`,
          `Remove ${token} from ${scriptName}; keep real-server checks behind their dedicated manual test:* script.`
        ));
      }
    }
  }

  const suites = [
    { script: "test:api", label: "API", matches: isApiTest },
    { script: "test:browser", label: "browser", matches: isBrowserTest }
  ];

  for (const suite of suites) {
    const command = scripts[suite.script];
    if (typeof command !== "string") {
      issues.push(issue(
        "R44",
        "tests/package.json",
        `missing ${suite.script} script, so ${suite.label} test files cannot be discovered`,
        `Keep "test:api" and "test:browser" commands in tests/package.json.`
      ));
      continue;
    }
    const tokens = command.split(/\s+/).filter(Boolean);
    const listed = [];
    for (const token of tokens) {
      const target = commandTargetName(token);
      if (suite.matches(target)) listed.push(target);
    }
    const seen = new Set();
    for (const name of listed) {
      if (seen.has(name)) {
        issues.push(issue(
          "R44",
          "tests/package.json",
          `${suite.script} lists ${name} more than once`,
          `Remove the duplicate ${name} entry from tests/package.json ${suite.script}.`
        ));
      }
      seen.add(name);
      if (!files.includes(name)) {
        issues.push(issue(
          "R44",
          `tests/${name}`,
          `${suite.script} lists ${name}, but the file does not exist`,
          `Remove the stale ${name} entry from tests/package.json ${suite.script} or restore tests/${name}.`
        ));
      }
    }
    const expected = files.filter(suite.matches).sort();
    for (const name of expected) {
      if (!seen.has(name)) {
        issues.push(issue(
          "R44",
          `tests/${name}`,
          `test file is not discovered by tests/package.json ${suite.script}`,
          `Add ${name} to the node --test file list in tests/package.json ${suite.script} so it runs automatically or is explicitly reported.`
        ));
      }
    }
  }

  for (const file of files) {
    if (file.endsWith(".mjs") && !isApiTest(file) && !REAL_SERVER_SCRIPTS.includes(file)) {
      issues.push(issue(
        "R44",
        `tests/${file}`,
        "unclassified Node test/helper file; it is neither in the API suite nor an explicit real-server script",
        `Rename tests/${file} to *.test.mjs and add it to tests/package.json test:api, or register it explicitly as a real-server script.`
      ));
    }
    if (file.endsWith(".cjs") && !isBrowserTest(file)) {
      issues.push(issue(
        "R44",
        `tests/${file}`,
        "unclassified browser test/helper file; it is not named browser.cjs or *.browser.cjs",
        `Rename tests/${file} to *.browser.cjs and add it to tests/package.json test:browser.`
      ));
    }
  }

  return issues;
}
