import { isIP } from "node:net";

const BLOCKED_HOST_SUFFIXES = Object.freeze([
  ".localhost", ".local", ".internal", ".invalid", ".test", ".example", ".home.arpa"
]);
const RESERVED_DOMAINS = Object.freeze(["example.com", "example.net", "example.org"]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function ipv4Number(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function inIPv4Range(value, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((value & mask) >>> 0) === ((base & mask) >>> 0);
}

const BLOCKED_IPV4 = Object.freeze([
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
].map(([base, bits]) => ({ base: ipv4Number(base), bits })));

function publicIPv4(ip) {
  const value = ipv4Number(ip);
  if (value === null) return false;
  return !BLOCKED_IPV4.some(range => inIPv4Range(value, range.base, range.bits));
}

function ipv6Groups(ip) {
  if (ip.includes("%")) return null;
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const parsePart = part => {
    if (!part) return [];
    const groups = [];
    const pieces = part.split(":");
    for (let index = 0; index < pieces.length; index++) {
      const piece = pieces[index];
      if (piece.includes(".")) {
        if (index !== pieces.length - 1 || ipv4Number(piece) === null) return null;
        const value = ipv4Number(piece);
        groups.push((value >>> 16) & 0xffff, value & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(piece)) return null;
        groups.push(Number.parseInt(piece, 16));
      }
    }
    return groups;
  };
  const left = parsePart(parts[0]);
  const right = parts.length === 2 ? parsePart(parts[1]) : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  if (left.length + right.length >= 8) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

function publicIPv6(ip) {
  const groups = ipv6Groups(ip);
  if (!groups) return false;
  // Only global unicast 2000::/3 is considered public. This rejects loopback,
  // unspecified, IPv4-mapped, NAT64, unique-local, link-local and multicast.
  if ((groups[0] & 0xe000) !== 0x2000) return false;
  if (groups[0] === 0x2001 && (groups[1] & 0xfe00) === 0) return false; // 2001::/23 special-purpose
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false; // documentation
  if (groups[0] === 0x2002) return false; // 6to4
  if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0) return false; // 3fff::/20 documentation
  return true;
}

export function isPublicAddress(address) {
  if (typeof address !== "string") return false;
  const family = isIP(address);
  if (family === 4) return publicIPv4(address);
  if (family === 6) return publicIPv6(address);
  return false;
}

function fail(code) {
  return { ok: false, code };
}

export function validateUrlSyntax(input, base) {
  let raw = String(input ?? "");
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/iu.test(raw)) return fail("credentials_url");
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    return fail("invalid_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return fail("unsupported_protocol");
  if (url.username || url.password) return fail("credentials_url");
  if (url.href.length > 4096) return fail("invalid_url");
  const rawHost = url.hostname;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!host || host.includes("%") || /\s/u.test(host)) return fail("invalid_url");
  const family = isIP(host);
  if (family) {
    if (!isPublicAddress(host)) return fail("blocked_address");
    return { ok: true, url, host, hostKind: family === 4 ? "ipv4" : "ipv6" };
  }
  const normalized = host.toLowerCase().replace(/\.$/u, "");
  if (!normalized || normalized.length > 253 || normalized === "localhost" ||
      BLOCKED_HOST_SUFFIXES.some(suffix => normalized === suffix.slice(1) || normalized.endsWith(suffix)) ||
      RESERVED_DOMAINS.some(domain => normalized === domain || normalized.endsWith("." + domain))) {
    return fail("blocked_hostname");
  }
  const labels = normalized.split(".");
  if (labels.length < 2 || labels.some(label => !LABEL.test(label))) return fail("blocked_hostname");
  return { ok: true, url, host: normalized, hostKind: "domain" };
}

export function displayUrl(input) {
  let value = input;
  try {
    const url = input instanceof URL ? input : new URL(String(input));
    value = url.origin + url.pathname;
  } catch {
    value = String(input ?? "").split(/[?#]/u)[0];
  }
  return value.slice(0, 500);
}
