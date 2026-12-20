import { parse } from "acorn";
import { Linter } from "eslint";
import globals from "globals";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isBuiltin } from "node:module";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { repoRoot } from "./browser-assets.mjs";
import { issue } from "./quality-error.mjs";

const RULE = Object.freeze({
  dependency: "R45-R52 ARCH-00",
  clientServer: "R45 ARCH-01",
  foundationStorage: "R46 ARCH-02",
  workerNode: "R47 ARCH-03",
  formatVault: "R48 ARCH-04",
  storageSeparation: "R49 ARCH-05",
  productTests: "R50 ARCH-06",
  cycles: "R51 ARCH-07",
  editorStatePurity: "R63 ARCH-09"
});

const PRODUCT_EXTENSIONS = new Set([".js", ".mjs"]);
const ROOT_EXCLUDED_FILES = new Set(["build.mjs", "eslint.config.js"]);
const ROOT_EXCLUDED_DIRS = new Set([
  "node_modules", "dist", "data", "tests", "scripts", "drizzle", "deploy", "docs"
]);
const SKIPPED_DIRS = new Set(["node_modules", "dist", "data"]);
const VIRTUAL_ASSETS = "journal:assets";
const GENERATED_WORKER = "dist/server/index.js";
const WORKER_ENTRY = "worker.mjs";
const LOCAL_ENTRY = "local.mjs";
const FOUNDATION_MODULES = Object.freeze(["images.mjs", "search.mjs"]);
const STORAGE_MODULES = new Set([
  "api.mjs", "sql-journal.mjs", "related.mjs", "vault.mjs", "worker.mjs", "local.mjs"
]);
const SQL_MODULES = new Set(["api.mjs", "sql-journal.mjs", "related.mjs"]);
const VAULT_MODULES = new Set(["vault.mjs"]);
const FORMAT_MODULE = "vault-format.mjs";
const VAULT_MODULE = "vault.mjs";
const EDITOR_STATE_MODULE = "client/conclusions/editor-state.js";
const EDITOR_STATE_FORBIDDEN_TARGETS = new Set([
  "client/app.js",
  "client/conclusions/editor-view.js"
]);
const FORBIDDEN_GLOBAL_GROUPS = Object.freeze([
  ["DOM", [
    "document", "window", "self", "frames", "parent", "top", "opener", "frameElement",
    "Node", "Element", "HTMLElement", "Document", "DocumentFragment", "ShadowRoot", "Text", "Comment",
    "Range", "Selection", "NodeList", "HTMLCollection", "NamedNodeMap", "DOMTokenList", "DOMRect",
    "DOMMatrix", "DOMParser", "XMLSerializer", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent",
    "InputEvent", "PointerEvent", "FocusEvent", "SubmitEvent", "DragEvent", "ClipboardEvent",
    "FormData", "File", "FileList", "FileReader", "Blob", "Image", "Option", "Audio",
    "MutationObserver", "ResizeObserver", "IntersectionObserver", "PerformanceObserver",
    "ReportingObserver", "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback",
    "cancelIdleCallback", "getComputedStyle", "matchMedia", "getSelection", "alert", "confirm", "prompt",
    "scrollTo", "scrollBy", "scroll", "open", "close", "print", "postMessage", "addEventListener",
    "removeEventListener", "dispatchEvent", "customElements", "visualViewport", "location", "history",
    "screen", "performance"
  ]],
  ["网络", [
    "fetch", "fetchLater", "XMLHttpRequest", "XMLHttpRequestEventTarget", "XMLHttpRequestUpload",
    "WebSocket", "WebSocketStream", "EventSource", "WebTransport", "Request", "Response", "Headers",
    "navigator", "BroadcastChannel", "MessageChannel", "MessagePort", "Worker", "SharedWorker",
    "RTCPeerConnection", "RTCDataChannel", "RTCDtlsTransport", "RTCRtpSender", "RTCRtpReceiver",
    "RTCSessionDescription", "RTCIceCandidate"
  ]],
  ["存储", [
    "localStorage", "sessionStorage", "indexedDB", "IDBFactory", "IDBDatabase", "IDBObjectStore",
    "IDBTransaction", "IDBRequest", "IDBOpenDBRequest", "IDBKeyRange", "IDBCursor", "IDBCursorWithValue",
    "IDBIndex", "IDBVersionChangeEvent", "caches", "CacheStorage", "Cache", "cookieStore", "Storage",
    "StorageManager", "FileSystem", "FileSystemDirectoryHandle", "FileSystemFileHandle",
    "FileSystemHandle", "showDirectoryPicker", "showOpenFilePicker", "showSaveFilePicker", "openDatabase",
    "navigator"
  ]],
  ["浏览器全局", ["globalThis"]]
]);
const FORBIDDEN_GLOBALS = new Map();
for (const [category, names] of FORBIDDEN_GLOBAL_GROUPS) {
  for (const name of names) {
    const existing = FORBIDDEN_GLOBALS.get(name);
    FORBIDDEN_GLOBALS.set(name, existing && existing !== category ? existing + "/" + category : category);
  }
}
const ES_GLOBALS = new Set(Object.keys(globals.es2026 ?? globals.es2025 ?? globals.es2022 ?? {}));
for (const name of Object.keys(globals.browser)) {
  if (ES_GLOBALS.has(name) || FORBIDDEN_GLOBALS.has(name)) continue;
  FORBIDDEN_GLOBALS.set(name, "浏览器全局");
}

function staticMemberName(node) {
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (node.computed && node.property?.type === "Literal" && typeof node.property.value === "string") {
    return node.property.value;
  }
  return null;
}

// 每个文件单独收集作用域信息，避免上一次检查的引用泄漏到下一个文件。
function collectGlobalReferences(rel, source, issues) {
  const references = [];
  const rule = {
    meta: { schema: [] },
    create(context) {
      return {
        "Program:exit"() {
          const scope = context.sourceCode.scopeManager.globalScope;
          for (const { identifier } of scope.through) {
            references.push({ name: identifier.name, line: identifier.loc.start.line });
          }
          // globalThis 是 ECMAScript 内置变量，引用已在全局作用域解析。
          for (const { identifier } of scope.set.get("globalThis")?.references ?? []) {
            const parent = identifier.parent;
            const property = parent.type === "MemberExpression" && parent.object === identifier
              ? staticMemberName(parent) : null;
            references.push({
              name: FORBIDDEN_GLOBALS.has(property) ? property : "globalThis",
              line: identifier.loc.start.line
            });
          }
        }
      };
    }
  };
  const messages = new Linter().verify(source, [{
    languageOptions: { ecmaVersion: "latest", sourceType: "module" },
    plugins: { architecturePurity: { rules: { "collect-globals": rule } } },
    rules: { "architecturePurity/collect-globals": "error" }
  }], { filename: rel, allowInlineConfig: false });
  const failure = messages.find(message => message.fatal || !message.ruleId);
  if (failure) {
    issues.push(issue(RULE.editorStatePurity, rel,
      `cannot analyze editor state references: ${failure.message}`,
      "修复模块语法或检查配置，确保编辑状态及其依赖都能完成作用域分析。"));
  }
  return references;
}

function isRelativeSpecifier(specifier) {
  return specifier === "." || specifier === ".." ||
    specifier.startsWith("./") || specifier.startsWith("../");
}

function packageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 && parts[0].length > 1 && parts[1].length > 0
      ? parts[0] + "/" + parts[1]
      : null;
  }
  const first = specifier.split("/")[0];
  return first || null;
}

function staticString(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    let text = node.quasis[0].value.cooked;
    for (const [index, expression] of node.expressions.entries()) {
      const part = staticString(expression);
      if (part === null) return null;
      text += part + node.quasis[index + 1].value.cooked;
    }
    return text;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = staticString(node.left);
    const right = staticString(node.right);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function collectDependencies(ast, rel, issues) {
  const deps = [];
  const add = (specifier, node) => {
    deps.push({ specifier, line: node.loc?.start?.line ?? 1 });
  };
  function visit(node) {
    if (!node || typeof node.type !== "string") return;
    const isStaticSource = node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source);
    if (isStaticSource) {
      if (node.source?.type === "Literal" && typeof node.source.value === "string") {
        add(node.source.value, node);
      }
    } else if (node.type === "ImportExpression") {
      const value = staticString(node.source);
      if (value !== null) {
        add(value, node);
      } else {
        issues.push(issue(
          RULE.dependency,
          rel,
          `line ${node.loc?.start?.line ?? 1}: dynamic import cannot be statically resolved`,
          "Use a string literal or static template literal for dynamic imports so architecture rules can follow the dependency without executing product code."
        ));
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "range" || key === "start" || key === "end") continue;
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child.type === "string") visit(child);
        }
      } else if (value && typeof value.type === "string") {
        visit(value);
      }
    }
  }
  visit(ast);
  return deps;
}

async function discoverProductModules(root, issues) {
  const files = [];
  async function walk(directory, relativeDirectory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      issues.push(issue(
        RULE.dependency, relativeDirectory || ".",
        "cannot scan product directory (" + (error.code ?? error.message) + ")",
        "Restore read access before running the architecture check."
      ));
      return;
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const relative = relativeDirectory ? relativeDirectory + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        if (depth === 0 && ROOT_EXCLUDED_DIRS.has(entry.name)) continue;
        await walk(path.join(directory, entry.name), relative, depth + 1);
      } else if (entry.isFile()) {
        if (depth === 0 && ROOT_EXCLUDED_FILES.has(entry.name)) continue;
        if (PRODUCT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) files.push(relative);
      }
    }
  }
  await walk(root, "", 0);
  return files.sort();
}

export function hasTestDependency(issues) {
  return issues.some(item => item.rule === RULE.productTests);
}

export function hasUnknownDependency(issues) {
  return issues.some(item => item.rule === RULE.dependency);
}

async function readDeclaredPackages(root, issues) {
  const declared = new Set();
  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  } catch (error) {
    issues.push(issue(
      RULE.dependency,
      "package.json",
      `cannot read package.json to classify external packages (${error.code ?? error.message})`,
      "Restore a valid package.json so declared external packages can be distinguished from unknown dependencies."
    ));
    return declared;
  }
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const entries = packageJson?.[section];
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      for (const name of Object.keys(entries)) declared.add(name);
    }
  }
  return declared;
}

async function fileExists(filename) {
  try {
    return (await stat(filename)).isFile();
  } catch {
    return false;
  }
}

async function classifyDependency(specifier, sourceRel, root, productSet, declaredPackages) {
  if (specifier === VIRTUAL_ASSETS) return { kind: "virtual", target: specifier };
  // Node resolves ESM imports as URLs, including percent escapes and query strings.
  // Recognize test paths before rejecting non-portable absolute module addresses.
  const relativeImport = isRelativeSpecifier(specifier);
  if (relativeImport || path.isAbsolute(specifier) || /^file:/i.test(specifier)) {
    const base = pathToFileURL(path.join(root, sourceRel));
    let resolved;
    try {
      resolved = path.isAbsolute(specifier) && !specifier.startsWith("/")
        ? path.resolve(specifier)
        : fileURLToPath(new URL(specifier, base));
    } catch {
      return { kind: "unknown", target: specifier };
    }
    const testPath = path.relative(path.join(root, "tests"), resolved);
    if (testPath !== ".." && !testPath.startsWith(".." + path.sep) && !path.isAbsolute(testPath)) {
      return { kind: "test", target: testPath ? "tests/" + testPath.split(path.sep).join("/") : "tests" };
    }
    if (!relativeImport) return { kind: "unknown", target: specifier };

    const targetFile = resolved;
    const relative = path.relative(root, targetFile);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      return { kind: "outside", target: relative.split(path.sep).join("/") || ".." };
    }
    const rel = relative.split(path.sep).join("/");
    if (!rel) return { kind: "nonProduct", target: "." };
    if (rel === GENERATED_WORKER) return { kind: "generated", target: rel };
    if (productSet.has(rel)) return { kind: "product", target: rel };
    if (await fileExists(targetFile)) return { kind: "nonProduct", target: rel };
    return { kind: "missing", target: rel };
  }
  if (isBuiltin(specifier)) return { kind: "builtin", target: specifier };
  const pkg = packageName(specifier);
  if (pkg && declaredPackages.has(pkg)) return { kind: "external", target: pkg };
  return { kind: "unknown", target: specifier };
}

function describeDependency(kind, specifier, target) {
  switch (kind) {
    case "missing":
      return `unknown dependency "${specifier}" resolves to ${target}, which does not exist`;
    case "nonProduct":
      return `unknown dependency "${specifier}" resolves to non-product file ${target}`;
    case "outside":
      return `unknown dependency "${specifier}" resolves outside the repository root (${target})`;
    default:
      return `unknown dependency "${specifier}" is not a Node built-in, declared external package, journal:assets, generated dist/server/index.js, or product module`;
  }
}

function buildWorkerPaths(modules, adjacency) {
  const paths = new Map();
  if (!modules.has(WORKER_ENTRY)) return paths;
  paths.set(WORKER_ENTRY, [WORKER_ENTRY]);
  const queue = [WORKER_ENTRY];
  while (queue.length) {
    const current = queue.shift();
    for (const next of adjacency.get(current) ?? []) {
      if (paths.has(next)) continue;
      paths.set(next, [...paths.get(current), next]);
      queue.push(next);
    }
  }
  return paths;
}

function validateDependencyClassifications(modules, workerPaths, issues) {
  for (const entry of modules.values()) {
    for (const dep of entry.deps) {
      const classification = dep.classification;
      const where = `line ${dep.line}: `;
      if (["unknown", "missing", "nonProduct", "outside"].includes(classification.kind)) {
        issues.push(issue(
          RULE.dependency,
          entry.rel,
          `${where}${describeDependency(classification.kind, dep.specifier, classification.target)}`,
          "依赖必须明确分类：使用已存在的产品模块相对路径、在 package.json 声明的外部包、Node 内置模块、journal:assets（仅 Worker 依赖链）或 local.mjs 的 dist/server/index.js；不要静默放过未知依赖。"
        ));
      } else if (classification.kind === "virtual" && !workerPaths.has(entry.rel)) {
        issues.push(issue(
          RULE.dependency,
          entry.rel,
          `${where}virtual module "${dep.specifier}" is only provided by the Worker build and may only be imported from the Worker dependency chain`,
          "把 journal:assets 的导入限制在 worker.mjs 依赖链内；Node 侧入口通过 local.mjs 注入的 env.JOURNAL 使用 Vault。"
        ));
      } else if (classification.kind === "generated" && entry.rel !== LOCAL_ENTRY && !entry.rel.startsWith("client/")) {
        issues.push(issue(
          RULE.dependency,
          entry.rel,
          `${where}generated Worker artifact "${classification.target}" may only be imported by ${LOCAL_ENTRY}`,
          `仅允许 ${LOCAL_ENTRY} 导入构建生成的 dist/server/index.js；其他产品模块应导入对应源模块。`
        ));
      }
    }
  }
}

function clientChainFinder(clientModules, adjacency) {
  const incoming = new Map(clientModules.map(rel => [rel, new Set()]));
  for (const rel of clientModules) {
    for (const next of adjacency.get(rel) ?? []) {
      if (next.startsWith("client/")) incoming.get(next)?.add(rel);
    }
  }
  const roots = clientModules.filter(rel => incoming.get(rel).size === 0);
  const cache = new Map();
  return targetRel => {
    if (cache.has(targetRel)) return cache.get(targetRel);
    const queue = roots.map(rootRel => [rootRel]);
    const visited = new Set(roots);
    let found = [targetRel];
    while (queue.length) {
      const current = queue.shift();
      const last = current[current.length - 1];
      if (last === targetRel) {
        found = current;
        break;
      }
      for (const next of adjacency.get(last) ?? []) {
        if (!next.startsWith("client/") || visited.has(next)) continue;
        visited.add(next);
        queue.push([...current, next]);
      }
    }
    cache.set(targetRel, found);
    return found;
  };
}

function checkClientDependencies(modules, adjacency, issues) {
  const clientModules = [...modules.keys()].filter(rel => rel.startsWith("client/")).sort();
  if (!clientModules.length) return;
  const chainFor = clientChainFinder(clientModules, adjacency);
  const boundaryReason = kind => {
    switch (kind) {
      case "product": return "server/product module outside client/";
      case "builtin": return "Node built-in module";
      case "external": return "external package";
      case "generated": return "generated Worker artifact";
      default: return kind;
    }
  };
  for (const rel of clientModules) {
    for (const dep of modules.get(rel).deps) {
      const classification = dep.classification;
      const crossesBoundary = (classification.kind === "product" && !classification.target.startsWith("client/")) ||
        classification.kind === "builtin" || classification.kind === "external" ||
        classification.kind === "generated";
      if (!crossesBoundary) continue;
      const chain = [...chainFor(rel), classification.target].join(" -> ");
      issues.push(issue(
        RULE.clientServer,
        rel,
        `line ${dep.line}: client imports "${dep.specifier}" (${boundaryReason(classification.kind)}): ${chain}; client modules must stay under client/ and call server APIs over HTTP`,
        "保持客户端模块位于 client/ 并通过 HTTP 调用服务端接口；移除对服务端、Node 内置模块或外部包的直接导入，改用浏览器资源映射中的本地模块。"
      ));
    }
  }
}

function findPathsToTargets(start, adjacency, targets) {
  const results = [];
  const foundTargets = new Set();
  const visited = new Set([start]);
  const queue = [[start]];
  while (queue.length) {
    const pathSoFar = queue.shift();
    const current = pathSoFar[pathSoFar.length - 1];
    for (const next of adjacency.get(current) ?? []) {
      if (targets.has(next)) {
        if (!foundTargets.has(next)) {
          foundTargets.add(next);
          results.push([...pathSoFar, next]);
        }
        continue;
      }
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push([...pathSoFar, next]);
    }
  }
  return results;
}

function checkFoundationStorage(modules, adjacency, issues) {
  for (const source of FOUNDATION_MODULES) {
    if (!modules.has(source)) continue;
    for (const pathFound of findPathsToTargets(source, adjacency, STORAGE_MODULES)) {
      issues.push(issue(
        RULE.foundationStorage,
        source,
        `foundation module reaches storage/IO module through ${pathFound.join(" -> ")}`,
        `调用方传数据：由调用方读取或写入存储后把数据传给 ${source}，移除 ${source} 对 ${pathFound[pathFound.length - 1]} 的依赖；基础计算模块不得导入存储、API 或启动入口。`
      ));
    }
  }
}

function checkWorkerNode(modules, workerPaths, issues) {
  const sortedEntries = [...workerPaths.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  for (const [rel, workerPath] of sortedEntries) {
    const entry = modules.get(rel);
    if (!entry) continue;
    for (const dep of entry.deps) {
      if (dep.classification.kind !== "builtin") continue;
      const chain = [...workerPath, dep.classification.target].join(" -> ");
      issues.push(issue(
        RULE.workerNode,
        rel,
        `line ${dep.line}: Worker dependency chain imports Node-only module "${dep.specifier}" (${chain})`,
        "Worker 依赖链不得包含 Node 专属模块；把 Node 操作移到 local.mjs，通过 env 注入（例如 env.JOURNAL），并保留 journal:assets 作为构建期虚拟资源入口。"
      ));
    }
  }
}

function checkFormatVault(modules, adjacency, issues) {
  if (!modules.has(FORMAT_MODULE)) return;
  const paths = findPathsToTargets(FORMAT_MODULE, adjacency, new Set([VAULT_MODULE]));
  for (const pathFound of paths) {
    issues.push(issue(
      RULE.formatVault,
      FORMAT_MODULE,
      `format module depends on Vault operations through ${pathFound.join(" -> ")}`,
      "格式层只接收和返回值，不得反向导入 vault.mjs；保留纯格式转换及既有 node:crypto 和 yaml 依赖。"
    ));
  }
}

function checkStorageSeparation(modules, adjacency, issues) {
  for (const source of [...modules.keys()].sort()) {
    if (SQL_MODULES.has(source)) {
      for (const pathFound of findPathsToTargets(source, adjacency, VAULT_MODULES)) {
        issues.push(issue(
          RULE.storageSeparation,
          source,
          `SQL storage module depends on Vault implementation through ${pathFound.join(" -> ")}`,
          "SQL 与 Vault 两套实现互不导入；保留 api.mjs 的 SQL 回退与 Vault 注入，由 local.mjs/worker 在组合根选择存储实现。"
        ));
      }
    } else if (VAULT_MODULES.has(source)) {
      for (const pathFound of findPathsToTargets(source, adjacency, SQL_MODULES)) {
        issues.push(issue(
          RULE.storageSeparation,
          source,
          `Vault implementation depends on SQL storage module through ${pathFound.join(" -> ")}`,
          "SQL 与 Vault 两套实现互不导入；Vault 侧保持独立不导入 api/sql-journal/related，SQL 回退由 api.mjs 根据 env 注入选择。"
        ));
      }
    }
  }
}

function checkProductTests(modules, issues) {
  for (const entry of modules.values()) {
    for (const dep of entry.deps) {
      if (dep.classification.kind !== "test") continue;
      issues.push(issue(
        RULE.productTests,
        entry.rel,
        `line ${dep.line}: product module imports test file ${dep.classification.target} (${entry.rel} -> ${dep.classification.target})`,
        "产品不得依赖测试；让测试通过产品公开入口调用，并移除产品中的测试导入或再导出。"
      ));
    }
  }
}

function canonicalCycle(nodes) {
  let best = null;
  let bestKey = null;
  for (let index = 0; index < nodes.length; index++) {
    const rotated = [...nodes.slice(index), ...nodes.slice(0, index)];
    const key = rotated.join(" -> ");
    if (bestKey === null || key < bestKey) {
      best = rotated;
      bestKey = key;
    }
  }
  return [...best, best[0]];
}

function findCycles(adjacency) {
  const color = new Map();
  const stack = [];
  const cycles = new Map();
  const visit = node => {
    color.set(node, 1);
    stack.push(node);
    const neighbors = [...new Set(adjacency.get(node) ?? [])].sort();
    for (const next of neighbors) {
      const state = color.get(next) ?? 0;
      if (state === 0) {
        visit(next);
      } else if (state === 1) {
        const start = stack.indexOf(next);
        if (start >= 0) {
          const cycle = canonicalCycle(stack.slice(start));
          const key = cycle.join(" -> ");
          if (!cycles.has(key)) cycles.set(key, cycle);
        }
      }
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const node of [...adjacency.keys()].sort()) {
    if ((color.get(node) ?? 0) !== 0) continue;
    visit(node);
  }
  return [...cycles.values()].sort((a, b) => a.join(" -> ") < b.join(" -> ") ? -1 : 1);
}

function checkCycles(adjacency, issues) {
  for (const cycle of findCycles(adjacency)) {
    issues.push(issue(
      RULE.cycles,
      cycle[0],
      `circular product dependency: ${cycle.join(" -> ")}`,
      "提取共同逻辑或反转依赖以打破循环；产品模块依赖图必须保持无环。"
    ));
  }
}

function reachableModulePaths(start, adjacency) {
  const paths = new Map([[start, [start]]]);
  const queue = [start];
  while (queue.length) {
    const current = queue.shift();
    for (const next of adjacency.get(current) ?? []) {
      if (paths.has(next)) continue;
      paths.set(next, [...paths.get(current), next]);
      queue.push(next);
    }
  }
  return paths;
}

function checkEditorStatePurity(modules, adjacency, issues) {
  if (!modules.has(EDITOR_STATE_MODULE)) {
    issues.push(issue(
      RULE.editorStatePurity,
      EDITOR_STATE_MODULE,
      `missing editor state entry module "${EDITOR_STATE_MODULE}"; ARCH-09 purity check is inactive for this path`,
      "恢复缺失的编辑状态模块。若已迁移，请更新 scripts/check-architecture.mjs 中的 EDITOR_STATE_MODULE，并在新路径复核正反例。"
    ));
    return;
  }
  for (const pathFound of findPathsToTargets(EDITOR_STATE_MODULE, adjacency, EDITOR_STATE_FORBIDDEN_TARGETS)) {
    issues.push(issue(
      RULE.editorStatePurity,
      EDITOR_STATE_MODULE,
      `editor state rules reverse-depend on page/view module through ${pathFound.join(" -> ")}`,
      "编辑状态规则只接收和返回普通数据，不得直接或经本地模块导入页面或视图（client/app.js、client/conclusions/editor-view.js）；导航和 DOM 由 app.js/editor-view.js 组装。"
    ));
  }
  const paths = reachableModulePaths(EDITOR_STATE_MODULE, adjacency);
  const entries = [...paths.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  for (const [rel, chain] of entries) {
    if (!rel.startsWith("client/") || EDITOR_STATE_FORBIDDEN_TARGETS.has(rel)) continue;
    const entry = modules.get(rel);
    if (!entry?.source || !entry.parsed) continue;
    const reported = new Set();
    for (const reference of collectGlobalReferences(rel, entry.source, issues)) {
      const category = FORBIDDEN_GLOBALS.get(reference.name);
      if (!category || reported.has(reference.name)) continue;
      reported.add(reference.name);
      issues.push(issue(
        RULE.editorStatePurity,
        rel,
        `line ${reference.line}: editor state rules reach forbidden ${category} global "${reference.name}" (${chain.join(" -> ")}: ${reference.name})`,
        `编辑状态规则只接收和返回普通数据：从 ${EDITOR_STATE_MODULE} 及其本地依赖中移除 DOM/网络/存储全局访问，把 DOM 留在 client/conclusions/editor-view.js、请求和导航留在 client/app.js，并通过显式注入的能力调用。`
      ));
    }
  }
}

export async function checkArchitecture({ root = repoRoot } = {}) {
  const rootAbs = path.resolve(root);
  const issues = [];
  const moduleFiles = await discoverProductModules(rootAbs, issues);
  const productSet = new Set(moduleFiles);
  const declaredPackages = await readDeclaredPackages(rootAbs, issues);
  const modules = new Map();
  for (const rel of moduleFiles) {
    const entry = { rel, deps: [], source: null, parsed: false };
    modules.set(rel, entry);
    let source;
    try {
      source = await readFile(path.join(rootAbs, rel), "utf8");
    } catch (error) {
      issues.push(issue(
        RULE.dependency,
        rel,
        `cannot read product module (${error.code ?? error.message})`,
        "Restore readable product source so architecture dependencies can be analyzed."
      ));
      continue;
    }
    entry.source = source;
    let ast;
    try {
      ast = parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true });
    } catch (error) {
      issues.push(issue(
        RULE.dependency,
        rel,
        `cannot parse product module for static architecture analysis (${error.message})`,
        `Fix the syntax error in ${rel}; architecture checks analyze source statically and never execute product code.`
      ));
      continue;
    }
    entry.parsed = true;
    entry.deps = collectDependencies(ast, rel, issues);
  }
  for (const entry of modules.values()) {
    for (const dep of entry.deps) {
      dep.classification = await classifyDependency(
        dep.specifier,
        entry.rel,
        rootAbs,
        productSet,
        declaredPackages
      );
    }
  }
  const adjacency = new Map();
  for (const rel of modules.keys()) adjacency.set(rel, []);
  for (const entry of modules.values()) {
    for (const dep of entry.deps) {
      if (dep.classification.kind === "product") {
        adjacency.get(entry.rel).push(dep.classification.target);
      }
    }
  }
  const workerPaths = buildWorkerPaths(modules, adjacency);
  validateDependencyClassifications(modules, workerPaths, issues);
  checkClientDependencies(modules, adjacency, issues);
  checkFoundationStorage(modules, adjacency, issues);
  checkWorkerNode(modules, workerPaths, issues);
  checkFormatVault(modules, adjacency, issues);
  checkStorageSeparation(modules, adjacency, issues);
  checkProductTests(modules, issues);
  checkEditorStatePurity(modules, adjacency, issues);
  checkCycles(adjacency, issues);
  return issues;
}
