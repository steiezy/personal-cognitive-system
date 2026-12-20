"use strict";

const { rm } = require("node:fs/promises");

async function runCleanups(steps) {
  const failures = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, failures.map(e => e.message).join("\n"));
}

// node:test 按注册顺序执行 t.after。服务通常先创建，等它退出前须先释放浏览器连接。
const byTest = new WeakMap();
function cleanupFor(t) {
  if (!byTest.has(t)) {
    const resources = { contexts: [], services: [], directories: [] };
    byTest.set(t, resources);
    t.after(() => runCleanups([...resources.contexts, ...resources.services, ...resources.directories]));
  }
  return byTest.get(t);
}

function cleanupContext(t, context) {
  cleanupFor(t).contexts.push(() => context.close());
}

function cleanupService(t, child) {
  cleanupFor(t).services.push(() => stopService(child, t.name));
}

function cleanupDirectory(t, directory, options = {}) {
  cleanupFor(t).directories.push(() => rm(directory, {
    recursive: true, force: true, maxRetries: 5, ...options
  }));
}

async function stopService(child, name) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  let timer;
  let onClose;
  try {
    await new Promise((resolve, reject) => {
      let timeout;
      onClose = () => timeout ? reject(timeout) : resolve();
      child.once("close", onClose);
      timer = setTimeout(() => {
        timeout = new Error(`${name}: service PID ${child.pid} did not close within 5000ms after SIGTERM`);
        // 强制结束也算失败。给 close 事件留出时间，再清理临时数据。
        timer = setTimeout(() => reject(timeout), 1000);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch (error) {
            timeout.cause = error;
            reject(timeout);
          }
        }
      }, 5000);
      child.kill();
    });
  } finally {
    clearTimeout(timer);
    child.removeListener("close", onClose);
  }
}

module.exports = { cleanupContext, cleanupDirectory, cleanupService, runCleanups, stopService };
