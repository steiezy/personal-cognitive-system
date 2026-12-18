import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";

// The verifier sets cwd to the extracted application before launching Node.
const root = process.cwd();

function check(result) {
  if (result.url.startsWith("node:")) return result;
  if (result.url.startsWith("file:")) {
    const relative = path.relative(root, fileURLToPath(result.url));
    if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
      return result;
    }
  }
  throw new Error("[R56] module outside extracted release: " + result.url);
}

// Node 22.13–22.14 run asynchronous hooks on a separate loader thread.
export async function resolve(specifier, context, nextResolve) {
  return check(await nextResolve(specifier, context));
}

if (isMainThread) {
  if (module.registerHooks) {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        return check(nextResolve(specifier, context));
      }
    });
  } else {
    module.register(import.meta.url);
  }
}
