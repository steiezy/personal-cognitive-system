import { build } from "esbuild";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clientAssetPath, clientDir, loadClientAssets, repoRoot } from "./browser-assets.mjs";
import { issue as baseIssue, QualityError } from "./quality-error.mjs";

// R52 (ARCH-08) reuses this single R43 browser asset deliverability check.
// Keep the original R43 message unchanged and add the architecture tag.
function issue(rule, file, detail, action) {
  return baseIssue(rule, file, detail, action, { architecture: "R52 ARCH-08" });
}

const BROWSER_ORIGIN = "http://journal.local";

function posix(value) {
  return value.split(path.sep).join("/");
}

function baseContentType(value) {
  return String(value ?? "").split(";")[0].trim().toLowerCase();
}

function isJavaScriptType(value) {
  const type = baseContentType(value);
  return type === "application/javascript" || type === "text/javascript";
}

function extensionExpectation(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".html" || ext === ".htm") return { label: "text/html", matches: type => type === "text/html" };
  if (ext === ".css") return { label: "text/css", matches: type => type === "text/css" };
  if (ext === ".js" || ext === ".mjs") {
    return { label: "application/javascript", matches: isJavaScriptType };
  }
  if (ext === ".json") return { label: "application/json", matches: type => type === "application/json" };
  if (ext === ".svg") return { label: "image/svg+xml", matches: type => type === "image/svg+xml" };
  if (ext === ".png") return { label: "image/png", matches: type => type === "image/png" };
  if (ext === ".jpg" || ext === ".jpeg") return { label: "image/jpeg", matches: type => type === "image/jpeg" };
  if (ext === ".gif") return { label: "image/gif", matches: type => type === "image/gif" };
  if (ext === ".webp") return { label: "image/webp", matches: type => type === "image/webp" };
  return null;
}

function parseAttributes(source) {
  const attributes = [];
  let index = 0;
  while (index < source.length) {
    while (index < source.length && /\s/.test(source[index])) index++;
    if (index >= source.length) break;
    if (source[index] === "/") {
      index++;
      continue;
    }
    const nameStart = index;
    while (index < source.length && !/[\s=/>]/.test(source[index])) index++;
    if (index === nameStart) {
      index++;
      continue;
    }
    const name = source.slice(nameStart, index).toLowerCase();
    while (index < source.length && /\s/.test(source[index])) index++;
    let value = "";
    if (source[index] === "=") {
      index++;
      while (index < source.length && /\s/.test(source[index])) index++;
      const quote = source[index];
      if (quote === '"' || quote === "'") {
        index++;
        const valueStart = index;
        while (index < source.length && source[index] !== quote) index++;
        value = source.slice(valueStart, index);
        if (source[index] === quote) index++;
      } else {
        const valueStart = index;
        while (index < source.length && !/[\s"'`=<>]/.test(source[index])) index++;
        value = source.slice(valueStart, index);
      }
    }
    attributes.push({ name, value });
  }
  return attributes;
}

function referencedAssets(html) {
  const references = [];
  const tagPattern = /<(script|link)\b([^>]*)>/gi;
  for (const match of html.matchAll(tagPattern)) {
    const tag = match[1].toLowerCase();
    for (const attribute of parseAttributes(match[2])) {
      if (attribute.name !== "src" && attribute.name !== "href") continue;
      const ref = attribute.value;
      if (!ref || ref.startsWith("#") || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) continue;
      const url = new URL(ref, "http://journal.local/");
      if (url.origin !== "http://journal.local") continue;
      references.push({ tag, ref, url: url.pathname });
    }
  }
  return references;
}

function graphImporters(metafile, target) {
  const importers = [];
  for (const [source, meta] of Object.entries(metafile.inputs)) {
    for (const item of meta.imports ?? []) {
      if (posix(item.path) === target) {
        importers.push({ source: posix(source), original: item.original ?? item.path });
      }
    }
  }
  return importers;
}

async function resolveAssetsForCheck(root, supplied) {
  if (supplied) return supplied;
  try {
    return await loadClientAssets(root);
  } catch (error) {
    throw new QualityError([issue(
      "R43",
      "scripts/browser-assets.mjs",
      `cannot load shared browser asset definition from ${root}: ${error?.message ?? error}`,
      "Keep scripts/browser-assets.mjs side-effect-free with an exported clientAssets list, then rerun npm run verify:quick."
    )]);
  }
}

export async function checkClientGraph({ root = repoRoot, assets: suppliedAssets } = {}) {
  const issues = [];
  let assets;
  try {
    assets = await resolveAssetsForCheck(root, suppliedAssets);
  } catch (error) {
    if (error instanceof QualityError) return { issues: error.issues, graph: null };
    throw error;
  }
  if (!Array.isArray(assets)) {
    return {
      issues: [issue(
        "R43",
        "scripts/browser-assets.mjs",
        "clientAssets must be an array of {url, file, type} resource definitions",
        "Export clientAssets as an array from scripts/browser-assets.mjs and rerun npm run verify:quick."
      )],
      graph: null
    };
  }

  const byUrl = new Map();
  const directory = clientDir(root);
  for (const asset of assets) {
    if (!asset || typeof asset.url !== "string" || typeof asset.file !== "string" || typeof asset.type !== "string") {
      issues.push(issue(
        "R43",
        "scripts/browser-assets.mjs",
        "each clientAssets entry must define string url, file, and type fields",
        "Fix the malformed resource entry in scripts/browser-assets.mjs."
      ));
      continue;
    }
    if (byUrl.has(asset.url)) {
      issues.push(issue(
        "R43",
        "scripts/browser-assets.mjs",
        `duplicate browser asset URL ${asset.url}`,
        "Keep exactly one clientAssets entry per URL in scripts/browser-assets.mjs."
      ));
      continue;
    }
    byUrl.set(asset.url, asset);
    if (asset.url !== "/" && asset.url !== "/" + posix(asset.file)) {
      issues.push(issue(
        "R43",
        "scripts/browser-assets.mjs",
        `asset ${asset.url} maps to ${asset.file}, so the URL does not match client/${posix(asset.file)}`,
        `Serve client/${posix(asset.file)} at the URL the browser actually requests, or rename the file and update clientAssets.`
      ));
    }
    const expectation = extensionExpectation(asset.file);
    if (expectation && !expectation.matches(baseContentType(asset.type))) {
      issues.push(issue(
        "R43",
        "scripts/browser-assets.mjs",
        `asset ${asset.url} (${asset.file}) is declared as ${asset.type || "(missing type)"}, but that file must be served as ${expectation.label}`,
        `Set type to "${expectation.label}" for ${asset.url} in clientAssets (scripts/browser-assets.mjs).`
      ));
    }
    try {
      const info = await stat(clientAssetPath(asset, root));
      if (!info.isFile()) throw Object.assign(new Error("not a regular file"), { code: "EISDIR" });
    } catch (error) {
      issues.push(issue(
        "R43",
        `client/${posix(asset.file)}`,
        `asset ${asset.url} is defined in scripts/browser-assets.mjs, but the file does not exist (${error.code ?? error.message})`,
        `Create client/${posix(asset.file)} or fix the ${asset.url} entry in scripts/browser-assets.mjs.`
      ));
    }
  }

  if (issues.length) return { issues, graph: null };

  const htmlAsset = assets.find(asset => asset.type === "text/html");
  if (!htmlAsset) {
    issues.push(issue(
      "R43",
      "scripts/browser-assets.mjs",
      "no text/html asset is defined, so browser entry references cannot be checked",
      "Add the homepage resource to clientAssets in scripts/browser-assets.mjs."
    ));
  } else {
    const html = await readFile(clientAssetPath(htmlAsset, root), "utf8");
    for (const reference of referencedAssets(html)) {
      const asset = byUrl.get(reference.url);
      if (!asset) {
        issues.push(issue(
          "R43",
          `client/${htmlAsset.file}`,
          `references ${reference.ref} (URL ${reference.url}), but ${reference.url} is not in scripts/browser-assets.mjs and the Worker will return 404`,
          `Add {url: "${reference.url}", file: "${reference.url.replace(/^\//, "")}", type: "..."} to clientAssets in scripts/browser-assets.mjs or fix the ${reference.tag} reference.`
        ));
      } else if (reference.tag === "script" && !isJavaScriptType(asset.type)) {
        issues.push(issue(
          "R43",
          `client/${htmlAsset.file}`,
          `script ${reference.ref} resolves to ${reference.url}, but that asset is served as ${asset.type} instead of JavaScript`,
          `Serve ${reference.url} as application/javascript in scripts/browser-assets.mjs or fix the script reference.`
        ));
      }
    }
  }

  const jsAssets = assets.filter(asset => isJavaScriptType(asset.type));
  if (!jsAssets.length) {
    issues.push(issue(
      "R43",
      "scripts/browser-assets.mjs",
      "no browser JavaScript entry is defined for esbuild to resolve",
      "Add the browser module entry (application/javascript) to clientAssets in scripts/browser-assets.mjs."
    ));
    return { issues, graph: null };
  }

  const entryPoints = jsAssets.map(asset => posix(path.join("client", asset.file)));
  let result;
  try {
    result = await build({
      absWorkingDir: root,
      entryPoints,
      outdir: path.join(root, "dist", ".client-check"),
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      metafile: true,
      logLevel: "silent"
    });
  } catch (error) {
    const details = Array.isArray(error?.errors) && error.errors.length
      ? error.errors
      : [{ text: error?.message ?? String(error) }];
    for (const detail of details) {
      const file = detail.location?.file ? posix(detail.location.file) : entryPoints.join(", ");
      const location = detail.location
        ? `:${detail.location.line}:${(detail.location.column ?? 0) + 1}`
        : "";
      const text = detail.text ?? String(detail);
      if (/Could not resolve/i.test(text)) {
        const specifier = /Could not resolve "([^"]+)"/i.exec(text)?.[1] ?? "dependency";
        issues.push(issue(
          "R43",
          `${file}${location}`,
          `entry dependency ${specifier} cannot be resolved on disk (${text})`,
          `Create the missing file referenced by ${specifier} under client/ and register its URL in scripts/browser-assets.mjs, or fix the import in ${file}.`
        ));
      } else {
        issues.push(issue(
          "R43",
          `${file}${location}`,
          `browser JavaScript failed to compile: ${text}`,
          `Fix the syntax or module error in ${file}; every browser entry must parse before the Worker build.`
        ));
      }
    }
    return { issues, graph: null };
  }

  const inputs = Object.keys(result.metafile.inputs).map(posix);
  const inputRelative = new Map();
  for (const input of inputs) {
    const absolute = path.resolve(root, input);
    const relative = posix(path.relative(directory, absolute));
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      issues.push(issue(
        "R43",
        input,
        `browser dependency resolves outside client/ as ${relative} and cannot be delivered by the Worker`,
        "Move the module under client/ and import it with a relative browser URL, or remove the dependency."
      ));
      continue;
    }
    inputRelative.set(input, relative);
    const url = "/" + relative;
    if (!byUrl.has(url)) {
      const importers = graphImporters(result.metafile, input);
      const source = importers.map(item => `${item.source} imports "${item.original}"`).join(", ");
      issues.push(issue(
        "R43",
        importers[0]?.source ?? input,
        `${source || input} resolves to client/${relative} on disk, but URL ${url} is not in scripts/browser-assets.mjs, so the Worker will return 404`,
        `Add {url: "${url}", file: "${relative}", type: "application/javascript"} to clientAssets in scripts/browser-assets.mjs or remove the import in ${importers[0]?.source ?? input}.`
      ));
    }
  }

  // Validate every original import specifier with browser URL resolution rather
  // than substituting esbuild's resolved disk path (which hides extension or
  // alias specifiers that the browser cannot load).
  for (const [rawInput, meta] of Object.entries(result.metafile.inputs)) {
    const input = posix(rawInput);
    const relative = inputRelative.get(input);
    const importerUrl = relative && !relative.startsWith("..") ? "/" + relative : "/" + input;
    for (const item of meta.imports ?? []) {
      const specifier = item.original;
      if (typeof specifier !== "string" || !specifier) {
        issues.push(issue(
          "R43",
          input,
          `cannot determine the original browser specifier for resolved dependency ${item.path}`,
          "Keep static browser imports so esbuild reports the original specifier for URL checking."
        ));
        continue;
      }
      const isRelativeSpecifier = specifier === "." || specifier === ".." ||
        specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/");
      if (!isRelativeSpecifier) {
        issues.push(issue(
          "R43",
          input,
          `bare or aliased module specifier "${specifier}" has no browser URL mapping`,
          `Replace "${specifier}" with a relative or root-relative served URL import, or add an explicit asset mapping for it in scripts/browser-assets.mjs; browsers do not load bare specifiers from the Worker.`
        ));
        continue;
      }
      let resolved;
      try {
        resolved = new URL(specifier, BROWSER_ORIGIN + importerUrl);
      } catch (error) {
        issues.push(issue(
          "R43",
          input,
          `import specifier "${specifier}" is not a valid browser URL reference (${error?.message ?? error})`,
          `Fix the import in ${input} to use a valid relative or root-relative URL.`
        ));
        continue;
      }
      if (resolved.origin !== BROWSER_ORIGIN) {
        issues.push(issue(
          "R43",
          input,
          `import specifier "${specifier}" resolves outside the local origin as ${resolved.href}`,
          "Use a local browser URL served by the Worker instead of an external module URL."
        ));
        continue;
      }
      const targetUrl = resolved.pathname;
      const targetAsset = byUrl.get(targetUrl);
      if (!targetAsset) {
        issues.push(issue(
          "R43",
          input,
          `import "${specifier}" resolves in the browser from ${importerUrl} to ${targetUrl}, but ${targetUrl} is not in scripts/browser-assets.mjs and the Worker will return 404`,
          `Fix the import in ${input} to use the served URL (for example "./drafts.js" instead of "./drafts") or add {url: "${targetUrl}", file: "${targetUrl.replace(/^\//, "")}", type: "application/javascript"} to clientAssets in scripts/browser-assets.mjs.`
        ));
        continue;
      }
      if (!isJavaScriptType(targetAsset.type)) {
        issues.push(issue(
          "R43",
          input,
          `import "${specifier}" resolves to ${targetUrl}, but that asset is served as ${targetAsset.type} instead of JavaScript`,
          `Serve ${targetUrl} as application/javascript in scripts/browser-assets.mjs or import the correct module.`
        ));
        continue;
      }
      const resolvedPath = path.resolve(root, item.path);
      const mappedPath = path.resolve(clientAssetPath(targetAsset, root));
      if (resolvedPath !== mappedPath) {
        issues.push(issue(
          "R43",
          input,
          `esbuild resolved import "${specifier}" to ${posix(path.relative(root, resolvedPath))}, but browser URL ${targetUrl} is mapped to client/${posix(targetAsset.file)}`,
          `Point the import at the file served at ${targetUrl} or update the mapping in scripts/browser-assets.mjs.`
        ));
      }
    }
  }

  return { issues, graph: { inputs, metafile: result.metafile } };
}

export async function verifyWorkerAssets({ root = repoRoot, assets: suppliedAssets } = {}) {
  const issues = [];
  let assets;
  try {
    assets = await resolveAssetsForCheck(root, suppliedAssets);
  } catch (error) {
    if (error instanceof QualityError) return error.issues;
    throw error;
  }
  const workerFile = path.join(root, "dist", "server", "index.js");
  let worker;
  try {
    const workerUrl = pathToFileURL(workerFile).href + "?quality-check=" + Date.now() + "-" + Math.random();
    worker = (await import(workerUrl)).default;
  } catch (error) {
    return [issue(
      "R43",
      "dist/server/index.js",
      `built Worker could not be loaded for resource verification: ${error?.message ?? error}`,
      "Fix the Worker build in build.mjs or worker.mjs, then rerun npm run verify:quick."
    )];
  }
  if (!worker || typeof worker.fetch !== "function") {
    return [issue(
      "R43",
      "dist/server/index.js",
      "built Worker does not export fetch(request, env), so served URLs cannot be verified",
      "Restore the default Worker export in worker.mjs and rerun npm run verify:quick."
    )];
  }

  for (const asset of assets) {
    let expected;
    try {
      expected = await readFile(clientAssetPath(asset, root), "utf8");
    } catch {
      expected = null;
    }
    let response;
    try {
      response = await worker.fetch(new Request(BROWSER_ORIGIN + asset.url), {});
    } catch (error) {
      issues.push(issue(
        "R43",
        "dist/server/index.js",
        `GET ${asset.url} threw while serving browser assets: ${error?.message ?? error}`,
        "Register the resource in scripts/browser-assets.mjs and rebuild with node build.mjs."
      ));
      continue;
    }
    if (response.status !== 200) {
      issues.push(issue(
        "R43",
        "dist/server/index.js",
        `GET ${asset.url} returned ${response.status}; the built Worker does not serve this URL`,
        `Add {url: "${asset.url}", file: "${asset.file}", type: "${asset.type}"} to scripts/browser-assets.mjs and rebuild with node build.mjs.`
      ));
      continue;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const baseType = baseContentType(contentType);
    const expectation = extensionExpectation(asset.file);
    const typeMatchesDeclared = contentType.toLowerCase().startsWith(asset.type.toLowerCase());
    const typeMatchesFile = !expectation || expectation.matches(baseType);
    if (!typeMatchesDeclared || !typeMatchesFile) {
      issues.push(issue(
        "R43",
        "dist/server/index.js",
        `GET ${asset.url} returned content-type ${contentType || "(missing)"}, expected ${asset.type}${expectation ? ` (${expectation.label} for ${asset.file})` : ""}`,
        `Fix the type for ${asset.url} in clientAssets inside scripts/browser-assets.mjs and rebuild the Worker.`
      ));
    }
    const body = await response.text();
    if (expected !== null && body !== expected) {
      issues.push(issue(
        "R43",
        `client/${posix(asset.file)}`,
        `GET ${asset.url} returned different content from client/${posix(asset.file)}`,
        "Rebuild the Worker with node build.mjs and ensure clientAssets reads the same file that is served."
      ));
    }
  }
  return issues;
}

export async function assertClientAssets(options) {
  const { issues } = await checkClientGraph(options);
  if (issues.length) throw new QualityError(issues);
}
