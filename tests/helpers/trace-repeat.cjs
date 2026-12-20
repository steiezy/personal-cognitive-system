"use strict";
const { spawnSync } = require("node:child_process");
for (let n = 1; n <= 8; n++) {
  console.log("[R70] diagnostic round", n);
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=4", "conclusions.browser.cjs", "conclusions.qa.browser.cjs", "continue.browser.cjs", "course.browser.cjs", "related.browser.cjs"], { stdio: "inherit", timeout: 75000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("[R70] failed in diagnostic round " + n);
}
