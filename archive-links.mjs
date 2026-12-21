// Pure helpers for recognising article links in a message and deciding
// whether a newly submitted message asked for archiving.
const URL_PATTERN = /https?:\/\/[^\s<>“”‘’"，。！？，；、（）【】《》]+/giu;
const TRAILING_PUNCTUATION = /[.,;!?]+$/u;

const UNCLEAR_PATTERNS = Object.freeze([
  /(?:要不要|该不该|能不能|可不可以|是否(?:要|该)?)\s*(?:打开|点开|看|读|访问|抓取?|下载|保存|转存|存档)/u,
  /(?:回头|以后|改天|稍后|待会)\s*再\s*(?:打开|看|读|保存|转存|存档)/u
]);

const OPT_OUT_PATTERNS = Object.freeze([
  /只留网址/u, /只留链接/u, /只存网址/u, /只存链接/u, /只保留网址/u, /只保留链接/u,
  /只要网址/u, /只要链接/u, /仅留网址/u, /仅留链接/u, /仅保留网址/u, /仅保留链接/u,
  /(?:别|不要|不用|无需|不必|先别|先不要|先不用|先不|暂不|暂时不|暂时别|暂时不要|暂时不用)\s*(?:打开|点开|看|读|访问|抓取?|下载|联网|保存|转存|存档)/u
]);

const SAVE_ONLY_PATTERNS = Object.freeze([
  /只保存/u, /仅保存/u, /只存档/u, /仅存档/u, /只转存/u, /仅转存/u,
  /不分析/u, /不用分析/u, /无需分析/u
]);

function trimCandidate(value) {
  let raw = value.replace(TRAILING_PUNCTUATION, "");
  while (raw.endsWith(")") && (raw.match(/\)/gu)?.length ?? 0) > (raw.match(/\(/gu)?.length ?? 0)) {
    raw = raw.slice(0, -1).replace(TRAILING_PUNCTUATION, "");
  }
  return raw;
}

export function extractMessageLinks(text) {
  const links = [];
  let linkIndex = 0;
  for (const match of String(text ?? "").matchAll(URL_PATTERN)) {
    const raw = trimCandidate(match[0]);
    if (!/^https?:\/\/./u.test(raw)) continue;
    let url = null;
    let error = null;
    try {
      url = new URL(raw);
    } catch {
      error = "invalid_url";
    }
    if (url && url.protocol !== "http:" && url.protocol !== "https:") {
      url = null;
      error = "unsupported_protocol";
    }
    links.push({ linkIndex, raw, url, error: url ? null : (error ?? "invalid_url") });
    linkIndex++;
  }
  return links;
}

export function archiveIntent(text) {
  const normalized = String(text ?? "").normalize("NFKC")
    .replace(/https?:\/\/[^\s<>“”‘’"，。！？，；、（）【】《》]+/giu, " ");
  if (UNCLEAR_PATTERNS.some(pattern => pattern.test(normalized))) {
    return { action: "unclear", reason: "ambiguous_instruction" };
  }
  if (OPT_OUT_PATTERNS.some(pattern => pattern.test(normalized))) {
    return { action: "skip", reason: "opted_out" };
  }
  if (SAVE_ONLY_PATTERNS.some(pattern => pattern.test(normalized))) {
    return { action: "archive", reason: "save_only" };
  }
  return { action: "archive", reason: "default" };
}
