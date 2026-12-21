import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";

export class ExtractError extends Error {
  constructor(code) {
    super(code);
    this.name = "ExtractError";
    this.code = code;
  }
}

const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "FRAME", "FRAMESET",
  "OBJECT", "EMBED", "SVG", "MATH", "CANVAS", "FORM", "BUTTON", "SELECT",
  "TEXTAREA", "INPUT", "VIDEO", "AUDIO", "SOURCE", "TRACK", "LINK", "META", "BASE"
]);
const HEADING_TAGS = Object.freeze({ H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 });
const BLOCK_TAGS = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "FIGURE",
  "FIGCAPTION", "TD", "TH", "DL", "DT", "DD", "ADDRESS", "DETAILS", "SUMMARY"
]);

function elementTag(node) {
  return node?.tagName ? String(node.tagName).toUpperCase() : "";
}

function normalizeInline(text) {
  return String(text ?? "").replace(/\s+/gu, " ").trim();
}

function normalizeCode(text) {
  return String(text ?? "").replace(/\r\n?/gu, "\n").replace(/[ \t]+$/gmu, "").trim();
}

function attributeValue(element, name) {
  const target = String(name).toLowerCase();
  for (const attribute of Array.from(element?.attributes ?? [])) {
    if (String(attribute.name ?? "").toLowerCase() === target) return attribute.value;
  }
  return null;
}

function hasPasswordInput(document) {
  for (const input of document.querySelectorAll("input")) {
    if (String(attributeValue(input, "type") ?? "").trim().toLowerCase() === "password") return true;
  }
  return false;
}

function chooseImageSource(element) {
  const candidates = [
    attributeValue(element, "src"),
    attributeValue(element, "data-src"),
    attributeValue(element, "data-original"),
    attributeValue(element, "data-lazy-src")
  ];
  const srcset = attributeValue(element, "srcset");
  if (srcset) candidates.push(String(srcset).split(",")[0]?.trim().split(/\s+/u)[0]);
  const value = candidates.map(item => String(item ?? "").trim()).find(Boolean) ?? "";
  return value;
}

export function extractArticle(html, { url, limits }) {
  const { document: sourceDocument } = parseHTML(String(html ?? ""));
  if (hasPasswordInput(sourceDocument)) throw new ExtractError("login_required");
  const reader = new Readability(sourceDocument, { charThreshold: 20, keepClasses: false });
  let parsed;
  try {
    parsed = reader.parse();
  } catch {
    throw new ExtractError("no_content");
  }
  if (!parsed || typeof parsed.content !== "string" || !parsed.content.trim()) {
    throw new ExtractError("no_content");
  }

  const baseUrl = url || undefined;
  const { document: contentDocument } = parseHTML(
    "<!doctype html><html><body>" + parsed.content + "</body></html>"
  );
  const blocks = [];
  const images = [];
  let omittedImages = 0;
  let totalChars = 0;

  function pushTextBlock(block) {
    if (!block.text) return;
    if (blocks.length >= limits.maxBlocks || totalChars + block.text.length > limits.maxTextChars) {
      throw new ExtractError("too_large");
    }
    totalChars += block.text.length;
    blocks.push(block);
  }

  function flush(state, style) {
    const text = normalizeInline(state.buffer);
    state.buffer = "";
    if (!text) return;
    const type = style === "quote" ? "quote" : style === "list" ? "list" : "paragraph";
    pushTextBlock({ type, text });
  }

  function addImage(element, state, style) {
    flush(state, style);
    const alt = String(attributeValue(element, "alt") ?? "").trim().slice(0, 500);
    if (images.length >= limits.maxImages) {
      omittedImages++;
      return;
    }
    const index = images.length;
    const chosen = chooseImageSource(element);
    let src = null;
    let reason = null;
    if (!chosen) reason = "invalid_url";
    else if (/^(?:data|javascript|blob|file):/iu.test(chosen)) reason = "unsupported_format";
    else {
      try {
        const resolved = new URL(chosen, baseUrl);
        if (resolved.protocol === "http:" || resolved.protocol === "https:") src = resolved.href;
        else reason = "unsupported_format";
      } catch {
        reason = "invalid_url";
      }
    }
    images.push(src ? { alt, src } : { alt, src: null, reason: reason ?? "invalid_url" });
    if (blocks.length >= limits.maxBlocks) throw new ExtractError("too_large");
    blocks.push({ type: "image", imageIndex: index });
  }

  function walk(parent, style, state) {
    for (const child of Array.from(parent?.childNodes ?? [])) {
      if (child.nodeType === 3) {
        state.buffer += child.textContent ?? "";
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = elementTag(child);
      if (!tag || SKIP_TAGS.has(tag)) continue;
      if (tag === "IMG") {
        addImage(child, state, style);
        continue;
      }
      if (tag === "BR") {
        state.buffer += "\n";
        continue;
      }
      if (tag === "PRE") {
        flush(state, style);
        const text = normalizeCode(child.textContent);
        if (text) pushTextBlock({ type: "code", text });
        continue;
      }
      if (HEADING_TAGS[tag]) {
        flush(state, style);
        const text = normalizeInline(child.textContent);
        if (text) pushTextBlock({ type: "heading", level: HEADING_TAGS[tag], text });
        continue;
      }
      if (tag === "UL" || tag === "OL") {
        flush(state, style);
        const nested = { buffer: "" };
        walk(child, "list", nested);
        flush(nested, "list");
        continue;
      }
      if (tag === "LI") {
        const nested = { buffer: "" };
        walk(child, style === "quote" ? "quote" : "list", nested);
        flush(nested, style === "quote" ? "quote" : "list");
        continue;
      }
      if (tag === "BLOCKQUOTE") {
        flush(state, style);
        const nested = { buffer: "" };
        walk(child, "quote", nested);
        flush(nested, "quote");
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        flush(state, style);
        const nested = { buffer: "" };
        walk(child, style, nested);
        flush(nested, style);
        continue;
      }
      walk(child, style, state);
    }
  }

  const rootState = { buffer: "" };
  walk(contentDocument.body, "paragraph", rootState);
  flush(rootState, "paragraph");

  const textLength = blocks
    .filter(block => block.type !== "image")
    .map(block => block.text)
    .join(" ")
    .replace(/\s+/gu, "");
  if (!textLength || textLength.length < limits.minTextChars) throw new ExtractError("no_content");

  const firstHeading = blocks.find(block => block.type === "heading")?.text;
  const pageTitle = sourceDocument.title ? normalizeInline(sourceDocument.title) : "";
  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {}
  const title = (normalizeInline(parsed.title) || firstHeading || pageTitle || hostname || "未命名文章").slice(0, 500);
  const siteName = (normalizeInline(parsed.siteName) || hostname).slice(0, 200);
  const publishedAt = typeof parsed.publishedTime === "string" ? normalizeInline(parsed.publishedTime).slice(0, 100) : "";
  return {
    title,
    siteName,
    ...(publishedAt ? { publishedAt } : {}),
    blocks,
    images,
    omittedImages
  };
}
