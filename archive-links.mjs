// Pure helpers for recognising links in a message. User annotations never
// decide whether a link is classified, bookmarked or archived.
const URL_PATTERN = /https?:\/\/[^\s<>“”‘’「」『』"，。！？，；：、（）【】《》…]+/giu;
const TRAILING_PUNCTUATION = /[.,;!?]+$/u;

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
