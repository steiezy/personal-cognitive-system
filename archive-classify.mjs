import { parseHTML } from "linkedom";

const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "FRAME", "FRAMESET",
  "OBJECT", "EMBED", "SVG", "MATH", "CANVAS", "VIDEO", "AUDIO", "SOURCE",
  "TRACK", "LINK", "META", "BASE", "HEAD"
]);
const CHROME_TAGS = new Set(["NAV", "HEADER", "FOOTER", "ASIDE", "FORM"]);
const CARD_TAGS = new Set(["LI", "ARTICLE", "DIV", "SECTION"]);
const INTERACTIVE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function parsePageDocument(html) {
  return parseHTML(String(html ?? "")).document;
}

export function elementTag(node) {
  return node?.tagName ? String(node.tagName).toUpperCase() : "";
}

export function attributeValue(element, name) {
  const target = String(name).toLowerCase();
  for (const attribute of Array.from(element?.attributes ?? [])) {
    if (String(attribute.name ?? "").toLowerCase() === target) return attribute.value;
  }
  return null;
}

function isHidden(element) {
  if (!element || element.nodeType !== 1) return false;
  if (attributeValue(element, "hidden") !== null) return true;
  const style = String(attributeValue(element, "style") ?? "").toLowerCase();
  return /display\s*:\s*none|visibility\s*:\s*hidden/u.test(style);
}

export function normalizeText(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

export function hasPasswordInput(document) {
  for (const input of Array.from(document.querySelectorAll("input"))) {
    if (String(attributeValue(input, "type") ?? "").trim().toLowerCase() === "password") return true;
  }
  return false;
}

function compactLength(value) {
  return String(value ?? "").replace(/\s+/gu, "").length;
}

function textContentSafe(node, { skipChrome = false } = {}) {
  if (!node) return "";
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1) return "";
  const tag = elementTag(node);
  if (SKIP_TAGS.has(tag) || isHidden(node)) return "";
  if (skipChrome && CHROME_TAGS.has(tag)) return "";
  let text = "";
  for (const child of Array.from(node.childNodes ?? [])) text += textContentSafe(child, { skipChrome });
  return text;
}

export function metaContent(document, names) {
  const wanted = new Set(names.map(name => String(name).toLowerCase()));
  for (const meta of Array.from(document.querySelectorAll("meta"))) {
    const key = String(attributeValue(meta, "property") ?? attributeValue(meta, "name") ?? "")
      .trim().toLowerCase();
    if (!wanted.has(key)) continue;
    const content = normalizeText(attributeValue(meta, "content"));
    if (content) return content;
  }
  return "";
}

export function readJsonLd(document) {
  const types = [];
  let author = "";
  let datePublished = "";
  function absorb(value) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) absorb(item);
      return;
    }
    const addType = item => {
      if (typeof item !== "string") return;
      const name = item.split("/").filter(Boolean).pop() || item;
      types.push(name.toLowerCase());
    };
    const type = value["@type"];
    if (typeof type === "string") addType(type);
    if (Array.isArray(type)) for (const item of type) addType(item);
    if (!author) {
      const rawAuthor = value.author;
      if (typeof rawAuthor === "string") author = normalizeText(rawAuthor);
      else if (Array.isArray(rawAuthor)) {
        const first = rawAuthor.map(item => typeof item === "string" ? item : item?.name).find(Boolean);
        if (first) author = normalizeText(first);
      } else if (rawAuthor && typeof rawAuthor.name === "string") author = normalizeText(rawAuthor.name);
    }
    if (!datePublished && typeof value.datePublished === "string") datePublished = normalizeText(value.datePublished);
    if (value["@graph"]) absorb(value["@graph"]);
    if (value.mainEntity) absorb(value.mainEntity);
  }
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    const raw = script.textContent ?? "";
    if (!raw.trim()) continue;
    try {
      absorb(JSON.parse(raw));
    } catch {}
  }
  return { types, author, datePublished };
}

export function extractPageMetadata(document) {
  const jsonLd = readJsonLd(document);
  const h1 = document.querySelector("h1");
  const h1Text = normalizeText(textContentSafe(h1));
  const title = (normalizeText(document.title) ||
    metaContent(document, ["og:title", "twitter:title"]) || h1Text).slice(0, 500);
  let description = metaContent(document, [
    "description", "og:description", "twitter:description"
  ]).slice(0, 500);
  if (!description) {
    for (const node of Array.from(document.querySelectorAll("p"))) {
      if (isHidden(node)) continue;
      const text = normalizeText(textContentSafe(node));
      if (text.length >= 20) {
        description = text.slice(0, 240);
        break;
      }
    }
  }
  let siteName = metaContent(document, ["og:site_name", "application-name"]).slice(0, 200);
  if (!siteName) {
    try { siteName = new URL(document.baseURI ?? "").hostname; } catch {}
  }
  const ogType = metaContent(document, ["og:type"]).toLowerCase();
  let author = metaContent(document, ["author", "article:author", "twitter:creator"]) || jsonLd.author;
  if (!author) {
    for (const element of Array.from(document.querySelectorAll('[rel="author"]'))) {
      author = normalizeText(textContentSafe(element));
      if (author) break;
    }
  }
  if (!author) {
    for (const element of Array.from(document.querySelectorAll("[class]"))) {
      const classes = String(attributeValue(element, "class") ?? "").toLowerCase();
      if (!/\b(?:author|byline)\b/u.test(classes)) continue;
      const text = normalizeText(textContentSafe(element));
      if (text && text.length <= 120) { author = text; break; }
    }
  }
  let publishedAt = metaContent(document, [
    "article:published_time", "og:published_time", "date", "pubdate", "publishdate"
  ]) || jsonLd.datePublished;
  if (!publishedAt) {
    for (const element of Array.from(document.querySelectorAll("time"))) {
      const value = normalizeText(attributeValue(element, "datetime"));
      if (value && /\d{4}/u.test(value)) { publishedAt = value; break; }
    }
  }
  return {
    title,
    description,
    siteName: siteName.slice(0, 200),
    author: author.slice(0, 200),
    publishedAt: publishedAt.slice(0, 100),
    ogType,
    jsonLdTypes: jsonLd.types
  };
}

function collectLinkStats(root) {
  let total = 0;
  let linkChars = 0;
  let linkCount = 0;
  let paragraphCount = 0;
  let longParagraphCount = 0;
  let longestParagraph = 0;
  let headingCount = 0;
  let codeBlockCount = 0;
  let tableCount = 0;
  let quoteCount = 0;
  let listItemCount = 0;
  let imageCount = 0;
  let linkedHeadingCount = 0;
  let anchoredListItemCount = 0;

  function walkRoot(node, skipChrome, inLink = false) {
    if (!node) return;
    if (node.nodeType === 3) {
      const len = compactLength(node.textContent);
      total += len;
      if (inLink) linkChars += len;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = elementTag(node);
    if (SKIP_TAGS.has(tag) || isHidden(node)) return;
    if (skipChrome && CHROME_TAGS.has(tag)) return;
    if (tag === "A") {
      const href = attributeValue(node, "href");
      const linked = typeof href === "string" && href.trim() !== "" && !/^javascript:/iu.test(href.trim());
      if (linked) linkCount++;
      for (const child of Array.from(node.childNodes ?? [])) walkRoot(child, skipChrome, linked);
      return;
    }
    if (tag === "P") {
      const len = compactLength(textContentSafe(node, { skipChrome }));
      if (len >= 1) {
        if (len >= 20) paragraphCount++;
        if (len >= 60) longParagraphCount++;
        longestParagraph = Math.max(longestParagraph, len);
      }
    } else if (/^H[1-6]$/u.test(tag)) {
      headingCount++;
      if (Array.from(node.querySelectorAll("a")).length > 0) linkedHeadingCount++;
    } else if (tag === "PRE") codeBlockCount++;
    else if (tag === "TABLE") tableCount++;
    else if (tag === "BLOCKQUOTE") quoteCount++;
    else if (tag === "LI") {
      listItemCount++;
      if (Array.from(node.querySelectorAll("a")).length > 0) anchoredListItemCount++;
    } else if (tag === "IMG") imageCount++;
    for (const child of Array.from(node.childNodes ?? [])) walkRoot(child, skipChrome, inLink);
  }

  walkRoot(root, true, false);
  const totalChars = total;
  return {
    totalChars,
    linkChars,
    linkCount,
    linkDensity: totalChars > 0 ? linkChars / totalChars : 0,
    paragraphCount,
    longParagraphCount,
    longestParagraph,
    headingCount,
    linkedHeadingCount,
    codeBlockCount,
    tableCount,
    quoteCount,
    listItemCount,
    anchoredListItemCount,
    imageCount
  };
}

function countInteractiveControls(root) {
  let controls = 0;
  let formControls = 0;
  let hasForm = false;
  function walk(node, inChrome) {
    if (!node || node.nodeType !== 1) return;
    const tag = elementTag(node);
    if (SKIP_TAGS.has(tag) || isHidden(node)) return;
    const chrome = inChrome || CHROME_TAGS.has(tag);
    if (!chrome) {
      if (INTERACTIVE_TAGS.has(tag)) {
        const type = String(attributeValue(node, "type") ?? "text").trim().toLowerCase();
        const ignored = tag === "INPUT" && ["hidden", "submit", "reset", "button", "image"].includes(type);
        if (!ignored) controls++;
      }
    }
    for (const child of Array.from(node.childNodes ?? [])) walk(child, chrome);
  }
  walk(root, false);
  const forms = Array.from(root.querySelectorAll("form")).filter(form => !isHidden(form));
  hasForm = forms.length > 0;
  let formButtons = 0;
  for (const form of forms) {
    formControls += Array.from(form.querySelectorAll("input, textarea, select"))
      .filter(element => {
        const type = String(attributeValue(element, "type") ?? "text").trim().toLowerCase();
        return elementTag(element) !== "INPUT" || !["hidden", "submit", "reset", "button", "image"].includes(type);
      }).length;
    formButtons += Array.from(form.querySelectorAll("button, input")).filter(element => {
      if (elementTag(element) === "BUTTON") return true;
      const type = String(attributeValue(element, "type") ?? "").trim().toLowerCase();
      return ["submit", "button", "reset", "image"].includes(type);
    }).length;
  }
  return { controls, hasForm, formControls, formButtons };
}

function findRepeatedGroupCount(root) {
  let best = 0;
  function inspect(parent, depth) {
    if (!parent || depth > 7) return;
    const children = Array.from(parent.children ?? []).filter(element =>
      !SKIP_TAGS.has(elementTag(element)) && !CHROME_TAGS.has(elementTag(element)) && !isHidden(element));
    const groups = new Map();
    for (const child of children) {
      const tag = elementTag(child);
      if (!CARD_TAGS.has(tag)) continue;
      const links = Array.from(child.querySelectorAll("a")).length;
      if (links < 1 || links > 5) continue;
      const len = compactLength(textContentSafe(child, { skipChrome: true }));
      if (len < 8 || len > 1600) continue;
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push({ links, len });
    }
    for (const items of groups.values()) {
      if (items.length < 4) continue;
      const avg = items.reduce((sum, item) => sum + item.len, 0) / items.length;
      if (avg > 600) continue;
      if (items.length > best) best = items.length;
    }
    for (const child of children) {
      const tag = elementTag(child);
      if (["DIV", "SECTION", "MAIN", "ARTICLE", "UL", "OL"].includes(tag)) inspect(child, depth + 1);
    }
  }
  inspect(root, 0);
  return best;
}

function linkCountOf(element) {
  return Array.from(element.querySelectorAll("a")).filter(anchor => {
    const href = attributeValue(anchor, "href");
    const value = typeof href === "string" ? href.trim() : "";
    return value !== "" && !value.startsWith("#") && !/^javascript:/iu.test(value);
  }).length;
}

const AUXILIARY_SECTION_PATTERN = /(?:^|[\s_-])(?:related|recommend(?:ed|ation)?s?|more-articles|read-more|further-reading|see-also|popular-posts|trending|suggest(?:ed|ion)?s?|similar|share|comments?|sidebar)(?:$|[\s_-])/iu;
const NON_AUXILIARY_TAGS = new Set([
  "ARTICLE", "MAIN", "BODY", "HTML", "SPAN", "A", "CODE", "PRE", "EM", "STRONG", "B", "I", "U",
  "S", "SMALL", "MARK", "ABBR", "TIME", "SUB", "SUP", "KBD", "SAMP", "VAR", "BDI", "BDO", "WBR",
  "BR", "IMG", "PICTURE", "VIDEO", "AUDIO", "CANVAS", "SVG"
]);

function hasAuxiliaryLabel(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return false;
  for (const token of raw.split(/\s+/u)) {
    if (!token) continue;
    if (/^[a-z0-9-]+:/u.test(token)) continue;
    if (/(?:grid-cols|grid-rows|layout|with-sidebar|no-sidebar|has-sidebar)/u.test(token)) continue;
    if (AUXILIARY_SECTION_PATTERN.test(token)) return true;
  }
  return false;
}

export function isAuxiliarySection(element) {
  const tag = elementTag(element);
  if (NON_AUXILIARY_TAGS.has(tag)) return false;
  if (tag === "ASIDE") return true;
  const role = String(attributeValue(element, "role") ?? "").trim().toLowerCase();
  if (role === "complementary" || role === "navigation") return true;
  return hasAuxiliaryLabel(attributeValue(element, "id")) ||
    hasAuxiliaryLabel(attributeValue(element, "class"));
}

function isDescendantOf(node, ancestor) {
  for (let current = node; current; current = current.parentNode) {
    if (current === ancestor) return true;
  }
  return false;
}

function createAuxiliarySkipper(root) {
  const cache = new WeakMap();
  function hasArticleContext(element) {
    if (elementTag(root) === "ARTICLE") return true;
    for (let current = element; current && current !== root; current = current.parentNode) {
      if (elementTag(current) === "ARTICLE") return true;
    }
    return false;
  }
  function hasOutsideProse(element) {
    let count = 0;
    for (const paragraph of Array.from(root.querySelectorAll("p"))) {
      if (isHidden(paragraph) || isDescendantOf(paragraph, element)) continue;
      if (compactLength(textContentSafe(paragraph, { skipChrome: true })) < 20) continue;
      count++;
      if (count >= 2) return true;
    }
    return false;
  }
  return function shouldSkip(element) {
    if (!isAuxiliarySection(element)) return false;
    if (cache.has(element)) return cache.get(element);
    const skip = hasArticleContext(element) || hasOutsideProse(element);
    cache.set(element, skip);
    return skip;
  };
}

function analyzeTitleSummaryPairs(root) {
  const shouldSkipAuxiliary = createAuxiliarySkipper(root);
  let best = { count: 0, coverage: 0, paired: new Set() };
  function inspect(parent, depth) {
    if (!parent || depth > 8 || SKIP_TAGS.has(elementTag(parent)) ||
        CHROME_TAGS.has(elementTag(parent)) || isHidden(parent)) return;
    if (parent !== root && shouldSkipAuxiliary(parent)) return;
    const children = Array.from(parent.children ?? []).filter(element =>
      !SKIP_TAGS.has(elementTag(element)) && !CHROME_TAGS.has(elementTag(element)) &&
      !isHidden(element) && !shouldSkipAuxiliary(element));
    const pairs = [];
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      if (linkCountOf(child) !== 1) continue;
      const len = compactLength(textContentSafe(child, { skipChrome: true }));
      if (len < 4 || len > 400) continue;
      const next = children[index + 1];
      if (!next || linkCountOf(next) !== 0) continue;
      const nextLen = compactLength(textContentSafe(next, { skipChrome: true }));
      if (nextLen < 8 || nextLen > 600) continue;
      pairs.push([child, next]);
    }
    if (pairs.length >= 2) {
      const contentChildren = children.filter(child =>
        compactLength(textContentSafe(child, { skipChrome: true })) > 0).length;
      const coverage = contentChildren > 0 ? Math.min(1, (pairs.length * 2) / contentChildren) : 0;
      if (pairs.length > best.count || (pairs.length === best.count && coverage > best.coverage)) {
        const paired = new Set();
        for (const [title, summary] of pairs) {
          paired.add(title);
          paired.add(summary);
        }
        best = { count: pairs.length, coverage, paired };
      }
    }
    for (const child of children) inspect(child, depth + 1);
  }
  inspect(root, 0);
  return best;
}

function countPrimaryProseParagraphs(root, pairedElements) {
  let count = 0;
  function walk(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      const tag = elementTag(node);
      if (SKIP_TAGS.has(tag) || CHROME_TAGS.has(tag) || isHidden(node) || isAuxiliarySection(node)) return;
      if (pairedElements?.has(node)) return;
      if (tag === "P") {
        if (compactLength(textContentSafe(node, { skipChrome: true })) >= 20) count++;
        return;
      }
    }
    for (const child of Array.from(node.childNodes ?? [])) walk(child);
  }
  walk(root);
  return count;
}

function resolveUrlPath(urlString) {
  try {
    const url = new URL(urlString);
    const rawPath = url.pathname || "/";
    let decoded = rawPath;
    try { decoded = decodeURIComponent(rawPath); } catch {}
    const path = decoded.toLowerCase();
    const segments = path.split("/").filter(Boolean);
    const rootPath = path === "/" || /^\/index\.(?:html?|php?)$/u.test(path);
    const directoryNames = new Set([
      "blog", "blogs", "posts", "articles", "news", "archive", "archives", "tags", "tag",
      "categories", "category", "topics", "topic", "tools", "projects", "notes", "essays",
      "collections", "docs", "documentation", "guide", "guides", "tutorial", "tutorials",
      "learn", "reference", "manual", "handbook", "writing", "column", "columns", "journal"
    ]);
    const last = segments.length ? segments[segments.length - 1] : "";
    const previous = segments.length >= 2 ? segments[segments.length - 2] : "";
    const directoryPath = !rootPath && (
      (segments.length === 1 && directoryNames.has(last)) ||
      (segments.length === 2 && directoryNames.has(previous) && /^(?:page|index|\d+)$/u.test(last)) ||
      (segments.length === 2 && previous === "tags") ||
      /\/page\/\d+\/?$/u.test(path) ||
      (segments.length >= 2 && (previous === "tag" || previous === "category")) ||
      /\/category\/[^/]+\/?$/u.test(path)
    );
    const datePath = /\/(?:19|20)\d{2}(?:\/\d{1,2})?(?:\/|$)/u.test(path) ||
      /(?:19|20)\d{2}[-_]\d{2}/u.test(last);
    const docsChapterPath = segments.length >= 2 &&
      /^(?:docs?|documentation|guide|guides|tutorial|tutorials|learn|reference|manual|handbook|blog|posts?|articles?|notes?)$/u.test(previous) ||
      segments.length >= 2 && /^(?:docs?|guide|tutorial|learn)$/u.test(segments[0]);
    const slugLike = segments.length >= 2 && last.length >= 3 && /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(last) &&
      !directoryNames.has(last);
    return {
      rootPath,
      directoryPath,
      datePath,
      docsChapterPath,
      slugLike,
      segmentCount: segments.length
    };
  } catch {
    return { rootPath: false, directoryPath: false, datePath: false, docsChapterPath: false, slugLike: false, segmentCount: 0 };
  }
}

export function inspectPageSignals(document, url) {
  const metadata = extractPageMetadata(document);
  const urlSignals = resolveUrlPath(url);
  const allArticles = Array.from(document.querySelectorAll("article")).filter(element =>
    !isHidden(element) && !SKIP_TAGS.has(elementTag(element)));
  const mainElement = document.querySelector("main");
  const body = document.body ?? document.documentElement;
  const contentRoot = allArticles.length === 1 ? allArticles[0] : (mainElement ?? body);
  const stats = collectLinkStats(contentRoot);
  const rawStats = collectLinkStats(body);
  const interactive = countInteractiveControls(contentRoot);
  const repeatedGroupCount = findRepeatedGroupCount(contentRoot);
  const pairAnalysis = analyzeTitleSummaryPairs(contentRoot);
  const repeatedPairs = { count: pairAnalysis.count, coverage: pairAnalysis.coverage };
  const primaryParagraphCount = countPrimaryProseParagraphs(contentRoot, pairAnalysis.paired);
  const jsonLd = metadata.jsonLdTypes;
  const jsonLdArticle = jsonLd.some(type => [
    "article", "blogposting", "techarticle", "newsarticle", "scholarlyarticle", "report", "howto", "recipe"
  ].includes(type));
  const jsonLdCollection = jsonLd.some(type => [
    "collectionpage", "itemlist", "searchresultspage", "profilepage"
  ].includes(type));
  const hasCode = stats.codeBlockCount > 0;
  const hasStructure = stats.tableCount > 0 || stats.quoteCount > 0;
  const articleElementCount = allArticles.length;
  const h1 = document.querySelector("h1");
  const h1Text = normalizeText(textContentSafe(h1));
  const titleMatchesH1 = Boolean(h1Text && metadata.title && normalizeText(metadata.title).includes(h1Text.slice(0, 40)));
  const projectNav = Array.from(document.querySelectorAll("a")).some(element => {
    const href = String(attributeValue(element, "href") ?? "").toLowerCase();
    const label = normalizeText(textContentSafe(element)).toLowerCase();
    return /\/(?:issues|pulls|releases|stargazers)(?:\/|$)/u.test(href) ||
      /^(?:issues|pull requests|releases|contribute|代码仓库)$/u.test(label);
  });

  return {
    url: urlSignals,
    metadata,
    rawStats,
    stats,
    interactive,
    repeatedGroupCount,
    repeatedPairs,
    primaryParagraphCount,
    jsonLdArticle,
    jsonLdCollection,
    hasCode,
    hasStructure,
    articleElementCount,
    titleMatchesH1,
    projectNav
  };
}

export function decidePageKind(signals, { extracted = null, extractionError = null, forceArticle = false } = {}) {
  if (forceArticle) {
    if (extracted) return { kind: "article" };
    return { kind: "uncertain", reasonCode: extractionError?.code === "too_large" ? "too_large" : "extraction_unreliable" };
  }
  const { url, metadata, stats, interactive, repeatedGroupCount, rawStats } = signals;
  const repeatedPairs = signals.repeatedPairs ?? { count: 0, coverage: 0 };
  const repeated = Math.max(repeatedGroupCount, stats.anchoredListItemCount >= 4 ? stats.anchoredListItemCount : 0);
  const strongEntryByLinks =
    (url.rootPath && (repeated >= 4 || (stats.linkCount >= 8 && stats.linkDensity >= 0.18) ||
      (rawStats.linkCount >= 10 && rawStats.linkDensity >= 0.2))) ||
    (url.directoryPath && (repeated >= 4 || stats.linkedHeadingCount >= 4)) ||
    (repeated >= 6 && stats.paragraphCount <= 3);
  const hasToolForm = interactive.controls >= 2 || interactive.formControls >= 2 ||
    (interactive.formControls >= 1 && interactive.formButtons >= 1 &&
      stats.paragraphCount <= 3 && stats.totalChars < 1500);
  const toolEntry = hasToolForm &&
    stats.codeBlockCount === 0 && stats.tableCount === 0 &&
    !metadata.author && !metadata.publishedAt && !signals.jsonLdArticle && metadata.ogType !== "article" &&
    stats.totalChars < 2500;
  const homepageEntry = url.rootPath && !metadata.author && !metadata.publishedAt &&
    !signals.jsonLdArticle && metadata.ogType !== "article" && signals.articleElementCount === 0 &&
    stats.codeBlockCount === 0 && stats.quoteCount === 0 && stats.tableCount === 0 &&
    (interactive.controls + interactive.formControls) < 2;
  const projectEntry = !metadata.author && !metadata.publishedAt && !signals.jsonLdArticle &&
    metadata.ogType !== "article" && signals.articleElementCount === 0 &&
    !url.rootPath && !url.directoryPath && !url.docsChapterPath && url.slugLike && url.segmentCount >= 2 &&
    (metadata.title.includes("/") || signals.projectNav || /contribute to/iu.test(metadata.description)) &&
    stats.paragraphCount <= 2 && stats.quoteCount === 0 && stats.tableCount === 0 &&
    stats.imageCount === 0 && stats.codeBlockCount >= 1 && stats.totalChars <= 800;
  const cardCollectionEntry = repeated >= 4 && !metadata.author && !metadata.publishedAt &&
    !signals.jsonLdArticle && metadata.ogType !== "article" && signals.articleElementCount !== 1;
  const primaryParagraphCount = Number.isInteger(signals.primaryParagraphCount)
    ? signals.primaryParagraphCount : stats.paragraphCount;
  const hasArticleIdentity = signals.jsonLdArticle || metadata.ogType === "article" ||
    (signals.articleElementCount === 1 && primaryParagraphCount >= 1) ||
    primaryParagraphCount >= 2;
  const repeatedPairEntry = repeatedPairs.count >= 4 && repeatedPairs.coverage >= 0.5 &&
    !hasArticleIdentity && stats.codeBlockCount === 0;
  if (strongEntryByLinks || toolEntry || homepageEntry || projectEntry || cardCollectionEntry || repeatedPairEntry) {
    return { kind: "bookmark" };
  }
  let article = 0;
  let bookmark = 0;
  if (signals.jsonLdArticle) article += 3;
  if (metadata.ogType === "article") article += 2;
  if (metadata.author) article += 2;
  if (metadata.publishedAt) article += 2;
  if (signals.articleElementCount === 1 && stats.totalChars >= 40) article += 2;
  if (stats.paragraphCount >= 3) article += 2;
  else if (stats.paragraphCount === 2) article += 1;
  if (stats.longParagraphCount >= 2) article += 1;
  if (stats.headingCount >= 2) article += 1;
  if (stats.codeBlockCount >= 1) article += 2;
  if (stats.codeBlockCount >= 3) article += 1;
  if (stats.tableCount >= 1 || stats.quoteCount >= 1) article += 1;
  if (stats.totalChars >= 300) article += 1;
  else if (stats.totalChars >= 60) article += 0.5;
  if (!url.rootPath && !url.directoryPath && (url.slugLike || url.docsChapterPath || url.datePath)) article += 1;
  if (stats.linkCount > 0 && stats.linkDensity <= 0.15) article += 1;
  if (extracted) article += 1;
  if (signals.titleMatchesH1) article += 0.5;

  if (url.rootPath) bookmark += 3;
  if (url.directoryPath) bookmark += 2;
  if (signals.jsonLdCollection) bookmark += 2;
  if (repeated >= 4) bookmark += 3;
  if (repeated >= 8) bookmark += 1;
  if (stats.linkedHeadingCount >= 4) bookmark += 2;
  if (stats.linkCount >= 8 && stats.linkDensity >= 0.2) bookmark += 2;
  if (stats.linkDensity >= 0.35 && stats.linkCount >= 4) bookmark += 1;
  if (interactive.controls >= 2 || interactive.formControls >= 2) bookmark += 3;
  else if (interactive.hasForm && interactive.controls >= 1 && signals.stats.paragraphCount === 0) bookmark += 1;
  if (signals.articleElementCount >= 2) bookmark += 2;
  if (!metadata.author && !metadata.publishedAt && repeated >= 4) bookmark += 1;
  if (!extracted && stats.totalChars < 80 && stats.linkCount >= 4) bookmark += 2;

  if (bookmark >= 4 && bookmark >= article + 2) return { kind: "bookmark" };
  if (article >= 4 && article >= bookmark + 2) return { kind: "article" };
  if (bookmark >= 4 && article < 4) return { kind: "bookmark" };
  if (article >= 4 && bookmark < 4) return { kind: "article" };
  if (bookmark >= 4 && article >= 4) {
    if (article - bookmark >= 3) return { kind: "article" };
    if (bookmark - article >= 3) return { kind: "bookmark" };
    return { kind: "uncertain", reasonCode: "classification_conflict" };
  }
  if (!extracted) {
    if (extractionError?.code === "too_large") return { kind: "uncertain", reasonCode: "too_large" };
    return { kind: "uncertain", reasonCode: "extraction_unreliable" };
  }
  return { kind: "uncertain", reasonCode: "classification_insufficient" };
}
