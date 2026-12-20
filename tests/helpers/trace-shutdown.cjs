"use strict";

const { spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

module.exports = async function traceShutdown(child, closed, browser) {
  const stopped = closed.then(() => true);
  const within = ms => Promise.race([stopped, delay(ms, false, { ref: false })]);
  if (await within(4000)) return;
  const sockets = spawnSync("ss", ["-tanp"], { encoding: "utf8", timeout: 2000 });
  const states = (sockets.stdout || "").split("\n")
    .filter(line => line.includes("pid=" + child.pid + ","))
    .map(line => line.trim().split(/\s+/)[0]);
  const contexts = browser.contexts();
  const start = Date.now();
  console.error("[R70] SIGTERM pending after 4s", { states, contexts: contexts.length });
  const watchdog = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 8000);
  try {
    await Promise.all(contexts.map(c => c.close()));
    const done = await within(3000);
    if (!done && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    throw new Error("[R70] child did not exit before context teardown; after closing clients: " +
      JSON.stringify({ elapsedMs: Date.now() - start, code: child.exitCode, signal: child.signalCode, states }));
  } finally {
    clearTimeout(watchdog);
  }
};
