import { gzipSync, gunzipSync } from "node:zlib";
import { ReleaseError } from "./release-error.mjs";

// Minimal deterministic ustar writer and strict reader for flat release archives.
// Only regular files (and plain directory entries in foreign archives) are
// accepted; links, path escapes and excessive payloads are rejected before any
// file is written to disk.

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;
export const MAX_ENTRIES = 5000;
const BLOCK = 512;

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function hasUnsafePathChar(value) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[\\:*?"<>|]/.test(value);
}

export function validateEntryPath(raw, { directory = false } = {}) {
  let value = raw;
  if (typeof value !== "string" || !value) {
    throw new ReleaseError("R56", "release archive contains an empty entry name");
  }
  if (value.endsWith("/")) {
    if (!directory) {
      throw new ReleaseError("R56", `release archive file entry "${value}" must not end with a slash`);
    }
    value = value.slice(0, -1);
  }
  if (!value || value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.includes("\\") ||
      value.includes("//") || hasUnsafePathChar(value)) {
    throw new ReleaseError(
      "R56",
      `release archive entry "${raw}" is not a safe relative path`,
      "Pack releases with npm run pack:release so entries are flat, relative, forward-slash paths."
    );
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.endsWith(".") ||
        segment.endsWith(" ") || WINDOWS_RESERVED.test(segment)) {
      throw new ReleaseError(
        "R56",
        `release archive entry "${raw}" escapes or is invalid as a relative path`,
        "Remove traversal, dot segments and platform-unsafe names from the archive; repack with npm run pack:release."
      );
    }
  }
  if (Buffer.byteLength(value, "utf8") > 255) {
    throw new ReleaseError("R56", `release archive entry "${raw}" is too long for the release format`);
  }
  return value;
}

function encodeOctal(value, length) {
  const digits = Math.max(0, length - 1);
  const text = value.toString(8);
  if (text.length > digits) throw new ReleaseError("R56", `tar field overflow for value ${value}`);
  return text.padStart(digits, "0") + "\0";
}

function parseOctal(field, label) {
  const text = field.toString("latin1").replace(/\0/g, " ").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new ReleaseError("R56", `release archive has an invalid ${label} field`);
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ReleaseError("R56", `release archive has an out-of-range ${label} field`);
  }
  return value;
}

function splitUstarPath(name) {
  if (Buffer.byteLength(name, "utf8") <= 100) return { name, prefix: "" };
  for (let index = name.lastIndexOf("/"); index > 0; index = name.lastIndexOf("/", index - 1)) {
    const prefix = name.slice(0, index);
    const rest = name.slice(index + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(rest, "utf8") <= 100) {
      return { name: rest, prefix };
    }
  }
  throw new ReleaseError("R56", `release archive path is too long for ustar format: ${name}`);
}

function headerFor(name, size) {
  const { name: shortName, prefix } = splitUstarPath(name);
  const header = Buffer.alloc(BLOCK, 0);
  header.write(shortName, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "latin1");
  header.write("0000000\0", 108, 8, "latin1");
  header.write("0000000\0", 116, 8, "latin1");
  header.write(encodeOctal(size, 12), 124, 12, "latin1");
  header.write("00000000000\0", 136, 12, "latin1");
  header.write("        ", 148, 8, "latin1");
  header.write("0", 156, 1, "latin1");
  header.write("ustar\0", 257, 6, "latin1");
  header.write("00", 263, 2, "latin1");
  header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
  return header;
}

export function writeTarGz(entries) {
  const list = entries instanceof Map ? [...entries.entries()] : [...entries];
  const seen = new Map();
  const prepared = [];
  for (const [rawPath, value] of list) {
    const entryPath = validateEntryPath(rawPath);
    const folded = entryPath.toLowerCase();
    if (seen.has(folded)) {
      throw new ReleaseError("R56", `duplicate release archive entry "${entryPath}" (conflicts with "${seen.get(folded)}")`);
    }
    seen.set(folded, entryPath);
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (data.length > MAX_EXTRACTED_BYTES) throw new ReleaseError("R56", `release archive entry "${entryPath}" is too large`);
    prepared.push([entryPath, data]);
  }
  prepared.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const filePaths = new Set(prepared.map(([entryPath]) => entryPath));
  for (const [entryPath] of prepared) {
    const parts = entryPath.split("/");
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join("/");
      if (filePaths.has(parent)) {
        throw new ReleaseError("R56", `release archive entry "${entryPath}" conflicts with file "${parent}"`);
      }
    }
  }
  const chunks = [];
  let total = 0;
  for (const [entryPath, data] of prepared) {
    chunks.push(headerFor(entryPath, data.length));
    chunks.push(data);
    total += data.length;
    if (total > MAX_EXTRACTED_BYTES) throw new ReleaseError("R56", "release archive payload exceeds the size limit");
    const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (padding) chunks.push(Buffer.alloc(padding, 0));
  }
  chunks.push(Buffer.alloc(BLOCK * 2, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function readString(header, start, length) {
  const slice = header.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

export function readTarGz(compressed, { maxOutputLength = MAX_EXTRACTED_BYTES } = {}) {
  if (!Buffer.isBuffer(compressed)) compressed = Buffer.from(compressed);
  if (compressed.length > MAX_ARCHIVE_BYTES) {
    throw new ReleaseError("R56", `release archive is too large (${compressed.length} bytes, limit ${MAX_ARCHIVE_BYTES})`);
  }
  if (compressed.length < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new ReleaseError("R56", "release package is not a gzip-compressed tar archive");
  }
  let tar;
  try {
    tar = gunzipSync(compressed, { maxOutputLength });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|output length/i.test(error?.message ?? "")) {
      throw new ReleaseError("R56", `release archive expands beyond the ${maxOutputLength} byte safety limit`);
    }
    throw new ReleaseError("R56", `release archive is not valid gzip data (${error?.message ?? error})`);
  }
  const entries = new Map();
  const folded = new Map();
  let offset = 0;
  let totalBytes = 0;
  let headerCount = 0;
  let reachedEnd = false;
  while (offset < tar.length) {
    if (offset + BLOCK > tar.length) throw new ReleaseError("R56", "release archive is truncated inside a tar header");
    headerCount++;
    if (headerCount > MAX_ENTRIES * 2) {
      throw new ReleaseError("R56", `release archive has too many tar headers (limit ${MAX_ENTRIES * 2})`);
    }
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every(byte => byte === 0)) {
      if (!tar.subarray(offset).every(byte => byte === 0)) {
        throw new ReleaseError("R56", "release archive contains non-zero data after the tar end marker");
      }
      reachedEnd = true;
      break;
    }
    if (entries.size >= MAX_ENTRIES) {
      throw new ReleaseError("R56", `release archive has too many entries (limit ${MAX_ENTRIES})`);
    }
    const storedChecksum = parseOctal(header.subarray(148, 156), "checksum");
    let computed = 0;
    for (let index = 0; index < BLOCK; index++) {
      computed += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    if (storedChecksum !== computed) {
      throw new ReleaseError("R56", "release archive contains a tar header with a bad checksum");
    }
    const magic = header.subarray(257, 263).toString("latin1");
    if (magic !== "ustar\0" && magic !== "ustar ") {
      throw new ReleaseError("R56", "release archive uses an unsupported tar header format; use npm run pack:release");
    }
    const type = String.fromCharCode(header[156] || 0x30);
    if (type === "1") {
      throw new ReleaseError("R56", `release archive hard link entry "${readString(header, 0, 100)}" is blocked`);
    }
    if (type === "2") {
      throw new ReleaseError("R56", `release archive symbolic link entry "${readString(header, 0, 100)}" is blocked`);
    }
    if (type !== "0" && type !== "\0" && type !== "5") {
      throw new ReleaseError("R56", `release archive entry uses unsupported tar type "${type}"; only regular files are allowed`);
    }
    const shortName = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const combined = prefix ? `${prefix}/${shortName}` : shortName;
    if (type === "5" && (combined === "." || combined === "./")) continue;
    let entryName = combined;
    while (entryName.startsWith("./")) entryName = entryName.slice(2);
    const entryPath = validateEntryPath(entryName, { directory: type === "5" });
    const size = parseOctal(header.subarray(124, 136), "size");
    if (type === "5") {
      if (size !== 0) throw new ReleaseError("R56", `release archive directory entry "${entryPath}" carries data`);
      continue;
    }
    if (offset + size > tar.length) throw new ReleaseError("R56", `release archive entry "${entryPath}" is truncated`);
    totalBytes += size;
    if (totalBytes > maxOutputLength) {
      throw new ReleaseError("R56", `release archive expands beyond the ${maxOutputLength} byte safety limit`);
    }
    const data = Buffer.from(tar.subarray(offset, offset + size));
    offset += size;
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (offset + padding > tar.length) throw new ReleaseError("R56", `release archive entry "${entryPath}" is truncated`);
    offset += padding;
    const key = entryPath.toLowerCase();
    if (folded.has(key)) {
      throw new ReleaseError("R56", `duplicate release archive entry "${entryPath}" (conflicts with "${folded.get(key)}")`);
    }
    folded.set(key, entryPath);
    entries.set(entryPath, data);
  }
  if (!reachedEnd) throw new ReleaseError("R56", "release archive is missing the tar end marker");
  if (!entries.size) throw new ReleaseError("R56", "release archive contains no files");
  const filePaths = new Set(entries.keys());
  for (const entryPath of entries.keys()) {
    const parts = entryPath.split("/");
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join("/");
      if (filePaths.has(parent)) {
        throw new ReleaseError("R56", `release archive entry "${entryPath}" conflicts with file "${parent}"`);
      }
    }
  }
  return entries;
}
