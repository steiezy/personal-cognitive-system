import path from "node:path";
import { buildProject } from "../build.mjs";
import { repoRoot } from "./browser-assets.mjs";
import { checkArchitecture, hasTestDependency, hasUnknownDependency } from "./check-architecture.mjs";
import { checkLint } from "./check-lint.mjs";
import { checkMigrations } from "./check-migrations.mjs";
import { checkTestSuites } from "./check-test-suites.mjs";
import { formatIssue, issue, QualityError } from "./quality-error.mjs";

const rootIndex = process.argv.indexOf("--root");
const root = rootIndex >= 0 && process.argv[rootIndex + 1]
  ? path.resolve(process.argv[rootIndex + 1])
  : repoRoot;
const failures = [];

async function collect(run) {
  try {
    const issues = await run();
    failures.push(...issues);
  } catch (error) {
    if (error instanceof QualityError) failures.push(...error.issues);
    else throw error;
  }
}

await collect(() => checkLint({ root }));
const architecture = await checkArchitecture({ root });
failures.push(...architecture);

// Both checks import product modules. Never load a test via a forbidden product edge.
if (!hasTestDependency(architecture)) {
  await collect(async () => {
    try {
      await buildProject({ root });
      return [];
    } catch (error) {
      if (error instanceof QualityError) throw error;
      return [issue(
        "R43",
        "build.mjs",
        `build failed while verifying browser resources (${error?.message ?? error})`,
        "Fix the build or client resource error reported above, then rerun npm run verify:quick."
      )];
    }
  });
  if (hasUnknownDependency(architecture)) {
    console.error("ARCH-00: skipped migration loading until dependencies can be classified.");
  } else {
    await collect(() => checkMigrations({ root }));
  }
} else {
  console.error("R50: skipped Worker build and migration loading until the test dependency is removed.");
}
await collect(() => checkTestSuites({ root }));

if (failures.length) {
  for (const failure of failures) console.error(formatIssue(failure));
  console.error(`verify:quick failed with ${failures.length} issue(s). 推荐入口: fix the reported files, then rerun npm run verify:quick.`);
  process.exitCode = 1;
} else {
  console.log("verify:quick passed: R42 lint, R43 built browser assets and served URLs, R44 migrations and test suite discovery, R45-R52/R63 architecture rules.");
}
