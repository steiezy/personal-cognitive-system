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

// Explicit parser for the automatic test script syntax this project supports:
// an && chain of simple shell-quoted commands. Other shell operators, grouping
// and command substitution are rejected instead of guessed at or executed.
function splitAutomaticScript(command) {
  const segments = [];
  let tokens = [];
  let token = "";
  let inToken = false;
  let quote = null;
  const flushToken = () => {
    if (inToken) {
      tokens.push(token);
      token = "";
      inToken = false;
    }
  };
  const flushSegment = () => {
    flushToken();
    if (!tokens.length) return false;
    segments.push(tokens);
    tokens = [];
    return true;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && char === "\\" && index + 1 < command.length &&
          ['"', "\\", "$", "`"].includes(command[index + 1])) {
        token += command[++index];
        continue;
      }
      token += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inToken = true;
      continue;
    }
    if (char === "\n" || char === "\r") return { error: "unsupported line break" };
    if (/\s/.test(char)) {
      flushToken();
      continue;
    }
    if (char === "&") {
      if (command[index + 1] === "&") {
        if (!flushSegment()) return { error: "empty command before &&" };
        index++;
        continue;
      }
      return { error: "unsupported shell operator &" };
    }
    if (";|<>`\n\r".includes(char)) return { error: `unsupported shell syntax "${char}"` };
    if (char === "$" && command[index + 1] === "(") return { error: "unsupported command substitution" };
    if (char === "(" || char === ")") return { error: "unsupported shell grouping" };
    if (char === "\\") {
      if (index + 1 >= command.length) return { error: "trailing backslash" };
      // Keep Windows path separators for commandTargetName.
      token += char;
      inToken = true;
      continue;
    }
    token += char;
    inToken = true;
  }
  if (quote) return { error: "unterminated quote" };
  if (!flushSegment()) return { error: "empty command" };
  return { segments };
}

function parseNpmInvocation(tokens, currentDir) {
  const executable = commandTargetName(tokens[0]).toLowerCase();
  if (executable !== "npm" && executable !== "npm.cmd") return null;
  let directory = currentDir;
  let index = 1;
  while (index < tokens.length && tokens[index].startsWith("-")) {
    const option = tokens[index];
    if (option === "--prefix") {
      if (!tokens[index + 1]) return { error: "--prefix requires a directory" };
      directory = path.resolve(currentDir, tokens[index + 1]);
      index += 2;
    } else if (option.startsWith("--prefix=")) {
      const value = option.slice("--prefix=".length);
      if (!value) return { error: "--prefix requires a directory" };
      directory = path.resolve(currentDir, value);
      index++;
    } else {
      return { error: `unsupported npm option ${option}` };
    }
  }
  if (index >= tokens.length) return { error: "missing npm subcommand" };
  const subcommand = tokens[index];
  let scriptName;
  if (subcommand === "run" || subcommand === "run-script") {
    scriptName = tokens[index + 1];
    if (!scriptName) return { error: `${subcommand} requires a script name` };
    if (index + 2 < tokens.length) return { error: `unsupported extra arguments after npm ${subcommand} ${scriptName}` };
  } else if (subcommand === "test") {
    scriptName = "test";
    if (index + 1 < tokens.length) return { error: "unsupported extra arguments after npm test" };
  } else {
    return { error: `unsupported npm subcommand ${subcommand}` };
  }
  return { directory, scriptName };
}

export async function checkTestSuites({ root = repoRoot } = {}) {
  const issues = [];
  const seenIssues = new Set();
  const pushIssue = (file, detail, action) => {
    const key = `${file}\n${detail}`;
    if (seenIssues.has(key)) return;
    seenIssues.add(key);
    issues.push(issue("R44", file, detail, action));
  };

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
  let rootScripts = {};
  try {
    const rootManifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    rootScripts = rootManifest?.scripts ?? {};
  } catch {
    rootScripts = {};
  }

  const testsPackage = { label: "tests/package.json", dir: path.resolve(testsDir), scripts };
  const rootPackage = { label: "package.json", dir: path.resolve(root), scripts: rootScripts };
  const packages = new Map([
    [testsPackage.dir, testsPackage],
    [rootPackage.dir, rootPackage]
  ]);
  const suites = [
    { script: "test:api", label: "API", matches: isApiTest },
    { script: "test:browser", label: "browser", matches: isBrowserTest }
  ];

  const checkRealServerToken = (file, scriptName, token) => {
    const target = commandTargetName(token);
    if (REAL_SERVER_SCRIPTS.includes(target)) {
      pushIssue(
        file,
        `${scriptName} must not auto-run real server script tests/${target} (token ${token})`,
        `Remove ${token} from ${scriptName}; keep real-server checks behind their dedicated manual test:* script.`
      );
    } else if (target === "local.mjs") {
      pushIssue(
        file,
        `${scriptName} must not auto-run local service entry local.mjs (token ${token})`,
        `Remove ${token} from ${scriptName}; keep starting the local service out of automatic test scripts.`
      );
    }
  };

  const inspectScript = (packageInfo, scriptName, state, stack, includeHooks = true) => {
    const key = `${packageInfo.dir}::${scriptName}`;
    if (stack.includes(key)) {
      pushIssue(
        packageInfo.label,
        `automatic npm scripts have a cycle through ${scriptName}`,
        "Keep automatic test script aliases acyclic and explicit."
      );
      return;
    }
    const command = packageInfo.scripts[scriptName];
    if (typeof command !== "string") return;
    // npm run also executes matching lifecycle hooks, but hooks do not spawn their own hooks.
    if (includeHooks) {
      for (const prefix of ["pre", "post"]) {
        inspectScript(packageInfo, prefix + scriptName, state, [...stack, key], false);
      }
    }
    const parsed = splitAutomaticScript(command);
    if (parsed.error) {
      pushIssue(
        packageInfo.label,
        `${scriptName} uses unsupported automatic script syntax (${parsed.error})`,
        `Keep ${scriptName} as a plain && chain of npm run aliases or node commands so verify:quick can inspect it without executing it.`
      );
      return;
    }
    for (const tokens of parsed.segments) {
      if (!tokens.length) continue;
      for (const token of tokens) checkRealServerToken(packageInfo.label, scriptName, token);
      const npm = parseNpmInvocation(tokens, packageInfo.dir);
      if (npm) {
        if (npm.error) {
          pushIssue(
            packageInfo.label,
            `${scriptName} has unsupported npm invocation (${npm.error})`,
            "Use only npm run <script> (optionally with --prefix) in automatic test scripts."
          );
          continue;
        }
        const targetPackage = packages.get(path.resolve(npm.directory));
        if (!targetPackage) {
          pushIssue(
            packageInfo.label,
            `${scriptName} runs npm script ${npm.scriptName} in an unsupported directory ${npm.directory}`,
            "Keep automatic test aliases inside tests/package.json or the repository root package.json."
          );
          continue;
        }
        if (typeof targetPackage.scripts[npm.scriptName] !== "string") {
          pushIssue(
            targetPackage.label,
            `${scriptName} references missing npm script ${npm.scriptName}`,
            `Define "${npm.scriptName}" in ${targetPackage.label} or remove the alias from ${scriptName}.`
          );
          continue;
        }
        state.invoked.add(`${targetPackage.dir}::${npm.scriptName}`);
        inspectScript(targetPackage, npm.scriptName, state, [...stack, key]);
        continue;
      }
      const executable = commandTargetName(tokens[0]).toLowerCase();
      if (executable === "node" || executable === "node.exe") continue;
      pushIssue(
        packageInfo.label,
        `${scriptName} uses unsupported command ${tokens[0]} in an automatic test script`,
        "Keep automatic test scripts limited to npm run aliases and node commands; move manual tools outside test, test:api, and test:browser."
      );
    }
  };

  // Follow both package entry points, including pre/post hooks, without running any scripts.
  const rootEntries = {
    test: ["test:api"],
    "test:browser": ["test:browser"],
    "verify:quick": [],
    verify: ["test:api", "test:browser"]
  };
  for (const [entry, required] of Object.entries(rootEntries)) {
    if (!rootScripts[entry]) {
      pushIssue("package.json", "missing root script " + entry, "Restore the root " + entry + " command.");
      continue;
    }
    const state = { invoked: new Set() };
    inspectScript(rootPackage, entry, state, []);
    for (const suite of required) {
      if (!state.invoked.has(testsPackage.dir + "::" + suite)) {
        pushIssue("package.json", entry + " skips " + suite, "Run npm --prefix tests run " + suite + " from the root entry.");
      }
    }
    if (entry === "verify" && !state.invoked.has(rootPackage.dir + "::verify:quick")) {
      pushIssue("package.json", "verify skips verify:quick", "Start verify with npm run verify:quick.");
    }
  }

  const automaticScripts = ["test", "test:api", "test:browser"];
  let testState = null;
  for (const scriptName of automaticScripts) {
    const state = { invoked: new Set() };
    inspectScript(testsPackage, scriptName, state, []);
    if (scriptName === "test") testState = state;
  }

  if (typeof scripts.test !== "string") {
    pushIssue(
      "tests/package.json",
      "missing test script, so npm test cannot run the API and browser suites",
      'Add "test": "npm run test:api && npm run test:browser" to tests/package.json.'
    );
  } else {
    for (const suite of suites) {
      const suiteKey = `${testsPackage.dir}::${suite.script}`;
      if (!testState.invoked.has(suiteKey)) {
        pushIssue(
          "tests/package.json",
          `test script does not run the ${suite.label} suite (${suite.script}); npm test would skip those test files`,
          'Keep "test": "npm run test:api && npm run test:browser" (or aliases that reach both) in tests/package.json so both suites run.'
        );
      }
    }
  }

  for (const suite of suites) {
    const command = scripts[suite.script];
    if (typeof command !== "string") {
      pushIssue(
        "tests/package.json",
        `missing ${suite.script} script, so ${suite.label} test files cannot be discovered`,
        'Keep "test:api" and "test:browser" commands in tests/package.json.'
      );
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
        pushIssue(
          "tests/package.json",
          `${suite.script} lists ${name} more than once`,
          `Remove the duplicate ${name} entry from tests/package.json ${suite.script}.`
        );
      }
      seen.add(name);
      if (!files.includes(name)) {
        pushIssue(
          `tests/${name}`,
          `${suite.script} lists ${name}, but the file does not exist`,
          `Remove the stale ${name} entry from tests/package.json ${suite.script} or restore tests/${name}.`
        );
      }
    }
    const expected = files.filter(suite.matches).sort();
    for (const name of expected) {
      if (!seen.has(name)) {
        pushIssue(
          `tests/${name}`,
          `test file is not discovered by tests/package.json ${suite.script}`,
          `Add ${name} to the node --test file list in tests/package.json ${suite.script} so it runs automatically or is explicitly reported.`
        );
      }
    }
  }

  for (const file of files) {
    if (file.endsWith(".mjs") && !isApiTest(file) && !REAL_SERVER_SCRIPTS.includes(file)) {
      pushIssue(
        `tests/${file}`,
        "unclassified Node test/helper file; it is neither in the API suite nor an explicit real-server script",
        `Rename tests/${file} to *.test.mjs and add it to tests/package.json test:api, or register it explicitly as a real-server script.`
      );
    }
    if (file.endsWith(".cjs") && !isBrowserTest(file)) {
      pushIssue(
        `tests/${file}`,
        "unclassified browser test/helper file; it is not named browser.cjs or *.browser.cjs",
        `Rename tests/${file} to *.browser.cjs and add it to tests/package.json test:browser.`
      );
    }
  }

  return issues;
}
