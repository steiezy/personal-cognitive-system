import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import {
  attributeValue, extractPageMetadata, hasPasswordInput, isAuxiliarySection, normalizeText
} from "./archive-classify.mjs";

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
  "P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE",
  "FIGCAPTION", "TD", "TH", "DL", "DT", "DD", "ADDRESS", "DETAILS", "SUMMARY"
]);

function elementTag(node) {
  return node?.tagName ? String(node.tagName).toUpperCase() : "";
}

function safeHref(raw, baseUrl) {
  const value = String(raw ?? "").trim();
  if (!value || value.startsWith("#")) return null;
  try {
    const resolved = new URL(value, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (resolved.username || resolved.password) return null;
    if (resolved.href.length > 4096) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function isUsableImageValue(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return false;
  return !/^(?:data|javascript|blob|file|about):/iu.test(trimmed);
}

function parseSrcset(value) {
  const entries = [];
  for (const part of String(value ?? "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const pieces = trimmed.split(/\s+/u);
    const url = pieces[0];
    if (!isUsableImageValue(url)) continue;
    const descriptor = pieces.slice(1).join(" ");
    let weight = 1;
    const width = /(\d+)w/u.exec(descriptor);
    const scale = /([\d.]+)x/u.exec(descriptor);
    if (width) weight = Number(width[1]);
    else if (scale) weight = Number(scale[1]) * 1000;
    entries.push({ url, weight });
  }
  return entries;
}

function chooseImageSource(element) {
  for (const name of [
    "data-src", "data-original", "data-lazy-src", "data-original-src", "data-lazy", "data-url",
    "data-echo", "data-actualsrc", "data-lazyload", "data-original-url"
  ]) {
    const value = attributeValue(element, name);
    if (isUsableImageValue(value)) return { value: String(value).trim() };
  }
  const src = attributeValue(element, "src");
  if (isUsableImageValue(src)) return { value: String(src).trim() };
  for (const name of ["data-srcset", "srcset"]) {
    const candidates = parseSrcset(attributeValue(element, name));
    if (candidates.length) return { value: candidates[0].url };
  }
  if (src) return { value: String(src).trim(), reason: "unsupported_format" };
  return { value: "", reason: "invalid_url" };
}

function buildInline(parts) {
  let text = "";
  const links = [];
  let pendingSpace = false;
  for (const part of parts) {
    const href = part?.href || null;
    const raw = String(part?.text ?? "");
    for (const match of raw.matchAll(/\s+|\S+/gu)) {
      const token = match[0];
      if (/^\s+$/u.test(token)) {
        if (text.length > 0) pendingSpace = true;
        continue;
      }
      if (pendingSpace && text.length > 0) text += " ";
      pendingSpace = false;
      const start = text.length;
      text += token;
      const end = text.length;
      if (href) {
        const last = links[links.length - 1];
        if (last && last.href === href && last.end === start) last.end = end;
        else links.push({ start, end, href });
      }
    }
  }
  return { text, links };
}

function collectInline(node, baseUrl, href, state) {
  for (const child of Array.from(node?.childNodes ?? [])) {
    if (child.nodeType === 3) {
      state.parts.push({ text: child.textContent ?? "", href });
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = elementTag(child);
    if (!tag || SKIP_TAGS.has(tag)) continue;
    if (tag === "BR") {
      state.parts.push({ text: "\n", href: null });
      continue;
    }
    if (tag === "A") {
      const link = safeHref(attributeValue(child, "href"), baseUrl) ?? href;
      collectInline(child, baseUrl, link, state);
      continue;
    }
    collectInline(child, baseUrl, href, state);
  }
}

function inlineFromNode(node, baseUrl, href = null) {
  const state = { parts: [] };
  collectInline(node, baseUrl, href, state);
  return buildInline(state.parts);
}

function tableCaption(table) {
  for (const child of Array.from(table.children ?? [])) {
    if (elementTag(child) === "CAPTION") return normalizeText(inlineFromNode(child).text);
  }
  return "";
}

function extractTableBlock(table, baseUrl) {
  const rows = [];
  function visit(node, isRoot) {
    for (const child of Array.from(node?.children ?? [])) {
      const tag = elementTag(child);
      if (tag === "TABLE" && !isRoot) continue;
      if (tag === "TR") {
        const cells = [];
        let hasHeader = false;
        for (const cell of Array.from(child.children ?? [])) {
          const cellTag = elementTag(cell);
          if (cellTag !== "TD" && cellTag !== "TH") continue;
          if (cellTag === "TH") hasHeader = true;
          cells.push(normalizeText(inlineFromNode(cell, baseUrl).text));
        }
        if (cells.some(Boolean)) rows.push({ cells, hasHeader });
        continue;
      }
      if (["THEAD", "TBODY", "TFOOT"].includes(tag)) visit(child, false);
    }
  }
  visit(table, true);
  if (!rows.length) return null;
  if (rows.length > 500) throw new ExtractError("too_large");
  if (rows.some(row => row.cells.length > 50)) throw new ExtractError("too_large");
  let headerRows = 0;
  while (headerRows < rows.length && rows[headerRows].hasHeader) headerRows++;
  const caption = tableCaption(table);
  return {
    type: "table",
    rows: rows.map(row => row.cells),
    ...(headerRows ? { headerRows } : {}),
    ...(caption ? { caption: caption.slice(0, 500) } : {})
  };
}

const PRE_LINE_BLOCKS = new Set(["DIV", "P", "LI", "TR"]);
const PRE_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

function serializePreLine(node) {
  let output = "";
  const children = Array.from(node?.childNodes ?? []);
  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    if (child.nodeType === 3) {
      output += child.textContent ?? "";
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = elementTag(child);
    if (PRE_SKIP_TAGS.has(tag)) continue;
    if (tag === "BR") {
      let trailing = true;
      for (let next = index + 1; next < children.length; next++) {
        const sibling = children[next];
        if (sibling.nodeType === 3 && !String(sibling.textContent ?? "").trim()) continue;
        trailing = false;
        break;
      }
      if (!trailing) output += "\n";
      continue;
    }
    output += serializePreLine(child);
  }
  return output;
}

function hasPreLineBlocks(node) {
  for (const child of Array.from(node?.children ?? [])) {
    const tag = elementTag(child);
    if (PRE_LINE_BLOCKS.has(tag)) return true;
    if ((tag === "CODE" || tag === "SPAN") && hasPreLineBlocks(child)) return true;
  }
  return false;
}

function extractStructuredPreText(pre) {
  if (!hasPreLineBlocks(pre)) return null;
  const lines = [];
  function collect(node) {
    for (const child of Array.from(node?.childNodes ?? [])) {
      if (child.nodeType === 3) {
        const text = String(child.textContent ?? "").replace(/\r\n?/gu, "\n");
        if (text.trim()) lines.push(text);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = elementTag(child);
      if (PRE_SKIP_TAGS.has(tag)) continue;
      if (tag === "BR") {
        lines.push("");
        continue;
      }
      if (PRE_LINE_BLOCKS.has(tag)) {
        lines.push(serializePreLine(child).replace(/\r\n?/gu, "\n"));
        continue;
      }
      collect(child);
    }
  }
  collect(pre);
  return lines.join("\n");
}

function normalizePreBlocks(document) {
  for (const pre of Array.from(document.querySelectorAll("pre"))) {
    const structured = extractStructuredPreText(pre);
    if (structured !== null) pre.textContent = structured;
  }
}

const AUXILIARY_CONTAINER_TAGS = new Set(["ASIDE", "NAV", "SECTION", "DIV", "FOOTER", "UL", "OL"]);

function isInsideCodeSubtree(element) {
  for (let current = element; current; current = current.parentNode) {
    const tag = elementTag(current);
    if (tag === "PRE" || tag === "CODE") return true;
  }
  return false;
}

function isProtectedContentContainer(element) {
  if (element.querySelector("article, main, h1, pre")) return true;
  return Boolean(element.querySelector("code")) &&
    !element.querySelector("p, h1, h2, h3, h4, h5, h6");
}

function removeAuxiliarySections(document) {
  const candidates = Array.from(document.querySelectorAll("aside, [class], [id], [role]"));
  for (const element of candidates) {
    if (!element.parentNode || !AUXILIARY_CONTAINER_TAGS.has(elementTag(element))) continue;
    if (isInsideCodeSubtree(element)) continue;
    if (!isAuxiliarySection(element)) continue;
    if (isProtectedContentContainer(element)) continue;
    element.remove();
  }
}

export function extractArticle(html, { url, limits }) {
  const sourceDocument = parseHTML(String(html ?? "")).document;
  if (hasPasswordInput(sourceDocument)) throw new ExtractError("login_required");
  const rawMetadata = extractPageMetadata(sourceDocument);
  removeAuxiliarySections(sourceDocument);
  normalizePreBlocks(sourceDocument);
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

  function pushBlock(block) {
    if (blocks.length >= limits.maxBlocks) throw new ExtractError("too_large");
    if (block.type === "image") {
      blocks.push(block);
      return;
    }
    let chars = 0;
    if (block.type === "table") {
      chars = block.rows.flat().join("").length + String(block.caption ?? "").length;
    } else if (block.type === "code") {
      chars = block.text.length;
    } else {
      chars = block.text.length;
    }
    if (totalChars + chars > limits.maxTextChars) throw new ExtractError("too_large");
    totalChars += chars;
    blocks.push(block);
  }

  function flush(state, style) {
    const { text, links } = buildInline(state.parts);
    state.parts = [];
    if (!text) return;
    let type = "paragraph";
    if (style === "quote") type = "quote";
    else if (style === "list" || style === "ordered-list") type = "list";
    const block = { type, text };
    if (type === "list" && style === "ordered-list") block.ordered = true;
    if (links.length) block.links = links;
    pushBlock(block);
  }

  function addImage(element, state, style, figure) {
    flush(state, style);
    const alt = String(attributeValue(element, "alt") ?? "").trim().slice(0, 500);
    if (images.length >= limits.maxImages) {
      omittedImages++;
      return;
    }
    const index = images.length;
    const chosen = chooseImageSource(element);
    let src = null;
    let reason = chosen.reason ?? null;
    if (chosen.value && !reason) {
      if (/^(?:data|javascript|blob|file):/iu.test(chosen.value)) reason = "unsupported_format";
      else {
        try {
          const resolved = new URL(chosen.value, baseUrl);
          if (resolved.protocol === "http:" || resolved.protocol === "https:") src = resolved.href;
          else reason = "unsupported_format";
        } catch {
          reason = "invalid_url";
        }
      }
    }
    images.push(src ? { alt, src } : { alt, src: null, reason: reason ?? "invalid_url" });
    if (figure) figure.imageIndexes.push(index);
    pushBlock({ type: "image", imageIndex: index });
  }

  function walk(parent, style, state, href = null, figure = null) {
    for (const child of Array.from(parent?.childNodes ?? [])) {
      if (child.nodeType === 3) {
        state.parts.push({ text: child.textContent ?? "", href });
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = elementTag(child);
      if (!tag || SKIP_TAGS.has(tag)) continue;
      if (tag === "FIGCAPTION" && figure) {
        const caption = normalizeText(inlineFromNode(child, baseUrl, href).text);
        if (caption && !figure.caption) figure.caption = caption.slice(0, 1000);
        continue;
      }
      if (tag === "A") {
        const link = safeHref(attributeValue(child, "href"), baseUrl) ?? href;
        walk(child, style, state, link, figure);
        continue;
      }
      if (tag === "IMG") {
        addImage(child, state, style, figure);
        continue;
      }
      if (tag === "BR") {
        state.parts.push({ text: "\n", href: null });
        continue;
      }
      if (tag === "PRE") {
        flush(state, style);
        const text = String(child.textContent ?? "").replace(/\r\n?/gu, "\n");
        if (text) pushBlock({ type: "code", text });
        continue;
      }
      if (HEADING_TAGS[tag]) {
        flush(state, style);
        const { text, links } = inlineFromNode(child, baseUrl, href);
        if (text) {
          pushBlock({
            type: "heading", level: HEADING_TAGS[tag], text,
            ...(links.length ? { links } : {})
          });
        }
        continue;
      }
      if (tag === "TABLE") {
        flush(state, style);
        const table = extractTableBlock(child, baseUrl);
        if (table) pushBlock(table);
        continue;
      }
      if (tag === "FIGURE") {
        flush(state, style);
        const context = { caption: "", imageIndexes: [] };
        const nested = { parts: [] };
        walk(child, style, nested, href, context);
        flush(nested, style);
        if (context.caption && context.imageIndexes.length) {
          const target = images[context.imageIndexes[0]];
          if (target) target.caption = context.caption;
          if (context.imageIndexes.length > 1) {
            pushBlock({ type: "paragraph", text: context.caption });
          }
        } else if (context.caption) {
          pushBlock({ type: "paragraph", text: context.caption });
        }
        continue;
      }
      if (tag === "UL" || tag === "OL") {
        flush(state, style);
        const listStyle = tag === "OL" ? "ordered-list" : "list";
        const nested = { parts: [] };
        walk(child, listStyle, nested, href, figure);
        flush(nested, listStyle);
        continue;
      }
      if (tag === "LI") {
        const itemStyle = style === "quote" ? "quote" : style === "ordered-list" ? "ordered-list" : "list";
        const nested = { parts: [] };
        walk(child, itemStyle, nested, href, figure);
        flush(nested, itemStyle);
        continue;
      }
      if (tag === "BLOCKQUOTE") {
        flush(state, style);
        const nested = { parts: [] };
        walk(child, "quote", nested, href, figure);
        flush(nested, "quote");
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        flush(state, style);
        const nested = { parts: [] };
        walk(child, style, nested, href, figure);
        flush(nested, style);
        continue;
      }
      walk(child, style, state, href, figure);
    }
  }

  const rootState = { parts: [] };
  walk(contentDocument.body, "paragraph", rootState);
  flush(rootState, "paragraph");

  if (!totalChars || totalChars < limits.minTextChars) throw new ExtractError("no_content");

  const firstHeading = blocks.find(block => block.type === "heading")?.text;
  const pageTitle = sourceDocument.title ? normalizeText(sourceDocument.title) : "";
  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {}
  const title = (normalizeText(parsed.title) || rawMetadata.title || firstHeading || pageTitle ||
    hostname || "未命名文章").slice(0, 500);
  const siteName = (normalizeText(parsed.siteName) || rawMetadata.siteName || hostname).slice(0, 200);
  const author = normalizeText(parsed.byline || rawMetadata.author).slice(0, 200);
  const publishedAt = normalizeText(parsed.publishedTime || rawMetadata.publishedAt).slice(0, 100);
  return {
    title,
    siteName,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    blocks,
    images,
    omittedImages
  };
}
