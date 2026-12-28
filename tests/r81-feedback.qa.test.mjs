// Orca 独立验收：002-A R81 真机反馈补充（YouTube 语言优先选档、WebVTT 字幕、
// 抖音独立 Cookie 与失败原因、部署补丁说明）。只使用临时目录、合成媒体/凭据与
// 受控子进程；不访问真实平台、真实 Cookie、私有库或全局配置。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { handleApi } from "../api.mjs";
import { createPlatformAdapter, parsePlatformMetadataOutput } from "../archive-platform-adapter.mjs";
import {
  normalizePlatformCandidates, selectPlatformFormat, validatePlatformCookieText,
  validateYouTubeCookieText, PLATFORM_COOKIES_MAX_BYTES, YOUTUBE_COOKIES_MAX_BYTES
} from "../archive-platform.mjs";
import { openArchive } from "../archive.mjs";
import { openVault } from "../vault.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256Hex = value => createHash("sha256").update(value).digest("hex");

const cleanupStates = new WeakMap();
function cleanupState(t) {
  let state = cleanupStates.get(t);
  if (!state) {
    state = { dirs: [], closes: [] };
    cleanupStates.set(t, state);
    t.after(async () => {
      for (const close of state.closes.reverse()) {
        try { await close(); } catch {}
      }
      for (const dir of state.dirs) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  }
  return state;
}
async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupState(t).dirs.push(dir);
  return dir;
}
async function openTracked(t, options) {
  const archive = await openArchive(options);
  cleanupState(t).closes.push(() => archive.close());
  return archive;
}

// ---------------------------------------------------------------------------
// 纯函数夹具：语言字段、选档、Cookie 域与上限
// ---------------------------------------------------------------------------
function rawVideo(id, width, height, overrides = {}) {
  return {
    format_id: id, ext: "mp4", vcodec: "avc1.64001f", acodec: "none",
    width, height, fps: 30, tbr: 500, filesize: 100000, protocol: "https", ...overrides
  };
}
function rawAudio(id, overrides = {}) {
  return {
    format_id: id, ext: "m4a", vcodec: "none", acodec: "mp4a.40.2",
    tbr: 128, filesize: 2000, protocol: "https", ...overrides
  };
}
function normalizeAndSelect(metadata, options = {}) {
  const normalized = normalizePlatformCandidates(metadata);
  assert.equal(normalized.isPlaylist, false);
  return {
    normalized,
    selection: selectPlatformFormat({
      formats: normalized.formats,
      durationMs: normalized.durationMs,
      maxDurationMs: 3600000,
      byteLimit: 16 * 1024 * 1024,
      ...options
    })
  };
}
function candidate(normalized, formatId) {
  const item = normalized.formats.find(entry => entry.formatId === formatId);
  assert.ok(item, "missing candidate " + formatId);
  return item;
}

test("R81 语言字段规范化：保留平台语言/偏好/默认标记，缺少语言不猜测，不保留敏感原始字段", () => {
  const metadata = {
    id: "dQw4w9WgXcQ",
    title: "合成多语言作品",
    duration: 12.5,
    formats: [
      rawVideo("v720", 1280, 720),
      rawAudio("140-0", {
        language: "en-US", language_preference: 10, filesize: 5000,
        format_note: "English original (default)", url: "https://signed.example/secret",
        http_headers: { Authorization: "Bearer TOPSECRET" }
      }),
      rawAudio("140-1", { language: "zh_Hans", filesize: 5100, format_note: "中文（自动配音）" }),
      rawAudio("140-2", { language: "zh-Hant", language_preference: 3, filesize: 5200 }),
      rawAudio("140-3", { format_note: "English (original)", filesize: 5300 }),
      rawAudio("140-4", { format_note: "Chinese dubbed", filesize: 5400 }),
      rawAudio("140-5", { language: "", language_preference: "high", format_note: "medium, DRC", filesize: 5500 }),
      rawAudio("140-6", { language: "en; rm -rf /", format_note: "medium, DRC", filesize: 5600 }),
      rawAudio("140-7", { language: "../../etc/passwd", format_note: "Default", filesize: 5700 }),
      rawAudio("140-8", { language: "cmn", format_note: "普通话", filesize: 5800 }),
      rawAudio("140-9", { language: "de", language_preference: 7, format_note: "Deutsch", filesize: 5900 }),
      { format_id: "jpg0", ext: "jpg", vcodec: "mjpeg", acodec: "none", width: 1280, height: 720 }
    ]
  };
  const normalized = normalizePlatformCandidates(metadata);
  assert.ok(normalized);
  const en = candidate(normalized, "140-0");
  assert.equal(en.language, "en-US");
  assert.equal(en.languagePreference, 10);
  assert.equal(en.defaultAudio, true);
  assert.equal(candidate(normalized, "140-1").language, "zh-Hans");
  assert.equal(candidate(normalized, "140-2").language, "zh-Hant");
  assert.equal(candidate(normalized, "140-2").languagePreference, 3);
  assert.equal(candidate(normalized, "140-3").language, "en");
  assert.equal(candidate(normalized, "140-4").language, "zh");
  assert.equal("language" in candidate(normalized, "140-5"), false, "无语言信息的普通备注不猜测语种");
  assert.equal("languagePreference" in candidate(normalized, "140-5"), false);
  assert.equal("language" in candidate(normalized, "140-6"), false, "非法 language 丢弃且不从普通备注猜测");
  assert.equal("language" in candidate(normalized, "140-7"), false);
  assert.equal(candidate(normalized, "140-7").defaultAudio, true);
  assert.equal(candidate(normalized, "140-8").language, "cmn");
  assert.equal(candidate(normalized, "140-9").languagePreference, 7);
  const serialized = JSON.stringify(normalized);
  for (const secret of ["signed.example", "TOPSECRET", "Authorization", "screen"]) {
    assert.equal(serialized.includes(secret), false, "规范化结果不得保留 " + secret);
  }
});

test("R81 YouTube 音轨：英语优先、中文其次、平台默认/语言偏好回退；同档沿用画质；抖音不参与", () => {
  const video = rawVideo("136", 1280, 720);
  const it = rawAudio("140-it", { language: "it", filesize: 9000, tbr: 160 });
  const deDefault = rawAudio("140-de", {
    language: "de", format_note: "Deutsch default", language_preference: -1, filesize: 8000, tbr: 150
  });
  const zh = rawAudio("140-zh", { language: "zh-Hans", filesize: 7000, tbr: 140 });
  const en = rawAudio("140-en", { language: "en-US", language_preference: -2, filesize: 6000, tbr: 120 });

  const four = normalizeAndSelect({ duration: 20, formats: [video, it, deDefault, zh, en] }, { platform: "youtube" });
  assert.equal(four.selection.ok, true, JSON.stringify(four.selection));
  assert.equal(four.selection.audioFormatId, "140-en");
  assert.equal(four.selection.audioLanguage, "en-US");
  assert.equal(four.selection.formatSelector, "136+140-en");
  assert.equal(candidate(four.normalized, "140-en").defaultAudio, undefined, "未标 default 时不伪造默认标记");

  const three = normalizeAndSelect({ duration: 20, formats: [video, it, deDefault, zh] }, { platform: "youtube" });
  assert.equal(three.selection.audioFormatId, "140-zh");
  assert.equal(three.selection.audioLanguage, "zh-Hans");

  const two = normalizeAndSelect({ duration: 20, formats: [video, it, deDefault] }, { platform: "youtube" });
  assert.equal(two.selection.audioFormatId, "140-de", "无英语/中文时优先平台默认标记");
  assert.equal(two.selection.audioLanguage, "de");

  const pref = normalizeAndSelect({
    duration: 20,
    formats: [
      video,
      rawAudio("140-es", { language: "es", language_preference: 20, filesize: 9000 }),
      rawAudio("140-it", { language: "it", language_preference: 1, filesize: 4000 }),
      rawAudio("140-fr", { language: "fr", language_preference: 8, filesize: 3000 }),
      rawAudio("140-de", { language: "de", format_note: "default", language_preference: -5, filesize: 2000 })
    ]
  }, { platform: "youtube" });
  assert.equal(pref.selection.audioFormatId, "140-de", "平台默认标记优先于普通语言偏好");
  const noDefault = normalizeAndSelect({
    duration: 20,
    formats: [
      video,
      rawAudio("140-es", { language: "es", language_preference: 20, filesize: 9000 }),
      rawAudio("140-it", { language: "it", language_preference: 1, filesize: 4000 }),
      rawAudio("140-fr", { language: "fr", language_preference: 8, filesize: 3000 })
    ]
  }, { platform: "youtube" });
  assert.equal(noDefault.selection.audioFormatId, "140-es", "无默认标记时按 language_preference 高者回退");

  const variants = normalizeAndSelect({
    duration: 20,
    formats: [
      video,
      rawAudio("140-tw", { language: "zh-TW", language_preference: 1, filesize: 9000 }),
      rawAudio("140-cn", { language: "zh-CN", language_preference: 9, filesize: 4000 }),
      rawAudio("140-cmn", { language: "cmn", language_preference: 12, filesize: 3000 }),
      rawAudio("140-canto", { language: "yue", language_preference: 12, filesize: 5000 })
    ]
  }, { platform: "youtube" });
  assert.equal(variants.selection.audioFormatId, "140-canto", "中文各种标签同档先按语言偏好，再按音质（字节/码率）");
  const prefOnly = normalizeAndSelect({
    duration: 20,
    formats: [
      video,
      rawAudio("140-cmn", { language: "cmn", language_preference: 13, filesize: 3000 }),
      rawAudio("140-canto", { language: "yue", language_preference: 12, filesize: 5000 })
    ]
  }, { platform: "youtube" });
  assert.equal(prefOnly.selection.audioFormatId, "140-cmn", "同档语言偏好高者优先于更大文件");

  const noLanguage = normalizeAndSelect({
    duration: 20,
    formats: [
      video,
      rawAudio("140-a", { format_note: "medium, DRC", language_preference: 5, filesize: 8000 }),
      rawAudio("140-b", { format_note: "medium, DRC", language_preference: 5, filesize: 4000 }),
      rawAudio("140-c", { language: "en", format_note: "English", filesize: 1000 })
    ]
  }, { platform: "youtube" });
  assert.equal(noLanguage.selection.audioFormatId, "140-c", "真实英语标签优先于未知语种");
  assert.equal(noLanguage.selection.audioLanguage, "en");
  const unknownOnly = normalizeAndSelect({
    duration: 20,
    formats: [
      video,
      rawAudio("140-a", { format_note: "medium, DRC", language_preference: 5, filesize: 8000 }),
      rawAudio("140-b", { format_note: "medium, DRC", language_preference: 5, filesize: 4000 })
    ]
  }, { platform: "youtube" });
  assert.equal(unknownOnly.selection.ok, true);
  assert.equal("audioLanguage" in unknownOnly.selection, false, "缺少语言信息不猜测实际语种");
  assert.equal(unknownOnly.selection.audioFormatId, "140-a", "未知语种按平台偏好与音质回退");

  // 抖音不参与语言排序，也不输出 audioLanguage
  const douyin = normalizeAndSelect({ duration: 20, formats: [video, it, deDefault, zh, en] }, { platform: "douyin" });
  assert.equal(douyin.selection.ok, true);
  assert.equal(douyin.selection.audioFormatId, "140-it", "抖音沿用音质排序（字节/码率最高）");
  assert.equal("audioLanguage" in douyin.selection, false);
  const other = normalizeAndSelect({ duration: 20, formats: [video, it, deDefault, zh, en] }, { platform: "other" });
  assert.equal(other.selection.audioFormatId, "140-it");

  // 同档沿用画质规则：英语音轨与 720p/1080p/480p 视频
  const qualityMeta = formatSet => normalizeAndSelect({
    duration: 20,
    formats: [
      ...formatSet,
      rawAudio("140-it", { language: "it", filesize: 9000 }),
      rawAudio("140-en", { language: "en", filesize: 6000 })
    ]
  }, { platform: "youtube" });
  const q720 = qualityMeta([
    rawVideo("v1080", 1920, 1080, { filesize: 300000 }),
    rawVideo("v720", 1280, 720, { filesize: 100000 }),
    rawVideo("v480", 854, 480, { filesize: 50000 })
  ]);
  assert.equal(q720.selection.videoFormatId, "v720");
  assert.equal(q720.selection.audioFormatId, "140-en");
  assert.equal(q720.selection.width, 1280);
  assert.equal(q720.selection.height, 720);
  const q480 = qualityMeta([
    rawVideo("v1080", 1920, 1080, { filesize: 300000 }),
    rawVideo("v480", 854, 480, { filesize: 50000 })
  ]);
  assert.equal(q480.selection.videoFormatId, "v480");
  const qTie = qualityMeta([
    rawVideo("v360", 640, 360, { filesize: 30000 }),
    rawVideo("v1080", 1920, 1080, { filesize: 300000 })
  ]);
  assert.equal(qTie.selection.videoFormatId, "v1080", "等距取较高清晰度");
  const vertical = qualityMeta([
    rawVideo("vPortrait", 720, 1280, { filesize: 80000 }),
    rawVideo("vLand", 1280, 720, { filesize: 90000 })
  ]);
  assert.equal(vertical.selection.shortSide, 720);
  assert.equal(vertical.selection.distance, 0);

  // 混流候选：英语优先；英语分离音轨优先于中文混流；混流自带音轨语言进入 audioLanguage
  const muxedZh = rawVideo("muxZh", 1280, 720, {
    acodec: "mp4a.40.2", vcodec: "avc1", language: "zh-Hans", filesize: 100000
  });
  const muxedEn = rawVideo("muxEn", 1280, 720, {
    acodec: "mp4a.40.2", vcodec: "avc1", language: "en", filesize: 100000
  });
  const mixed = normalizeAndSelect({
    duration: 20, formats: [muxedZh, muxedEn, rawAudio("140-zh", { language: "zh", filesize: 5000 })]
  }, { platform: "youtube" });
  assert.equal(mixed.selection.videoFormatId, "muxEn");
  assert.equal(mixed.selection.audioFormatId, null);
  assert.equal(mixed.selection.audioLanguage, "en");
  const separateEnWins = normalizeAndSelect({
    duration: 20, formats: [muxedZh, video, rawAudio("140-en", { language: "en", filesize: 5000 })]
  }, { platform: "youtube" });
  assert.equal(separateEnWins.selection.videoFormatId, "136");
  assert.equal(separateEnWins.selection.audioFormatId, "140-en");
  assert.equal(separateEnWins.selection.audioLanguage, "en");

  // 英语音轨超出预算时回退到可负担的中文音轨；只超限时 too_large
  const budgetMeta = {
    duration: 20,
    formats: [
      rawVideo("136", 1280, 720, { filesize: 10000 }),
      rawAudio("140-en", { language: "en", filesize: 6000 }),
      rawAudio("140-zh", { language: "zh", filesize: 1500 })
    ]
  };
  const budgetZh = normalizeAndSelect(budgetMeta, { platform: "youtube", byteLimit: 12000 });
  assert.equal(budgetZh.selection.ok, true);
  assert.equal(budgetZh.selection.audioFormatId, "140-zh");
  const budgetFail = normalizeAndSelect({
    duration: 20,
    formats: [
      rawVideo("136", 1280, 720, { filesize: 10000 }),
      rawAudio("140-en", { language: "en", filesize: 6000 })
    ]
  }, { platform: "youtube", byteLimit: 12000 });
  assert.equal(budgetFail.selection.ok, false);
  assert.equal(budgetFail.selection.code, "too_large");
});

test("R81 平台 Cookie 校验拆分：YouTube 与抖音域隔离、大小/控制字符/格式规则保留", () => {
  assert.equal(PLATFORM_COOKIES_MAX_BYTES, 64 * 1024);
  assert.equal(YOUTUBE_COOKIES_MAX_BYTES, PLATFORM_COOKIES_MAX_BYTES);
  const ytText = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tyt-only\n";
  const dyText = "# Netscape HTTP Cookie File\n.douyin.com\tTRUE\t/\tTRUE\t0\tsessionid\tdy-only\n";
  const mixed = ytText + ".douyin.com\tTRUE\t/\tTRUE\t0\tsessionid\tdy-only\n";
  assert.deepEqual(validatePlatformCookieText(ytText, "youtube"), { ok: true, count: 1 });
  assert.deepEqual(validatePlatformCookieText(dyText, "douyin"), { ok: true, count: 1 });
  assert.equal(validateYouTubeCookieText(dyText).ok, false);
  assert.equal(validatePlatformCookieText(ytText, "douyin").ok, false);
  assert.equal(validatePlatformCookieText(mixed, "youtube").ok, false);
  assert.equal(validatePlatformCookieText(mixed, "douyin").ok, false);
  assert.equal(validatePlatformCookieText("bad", "douyin").ok, false);
  assert.deepEqual(validatePlatformCookieText("x", "unknown"), { ok: false, reason: "domain" });
  assert.equal(validatePlatformCookieText(dyText.replace("dy-only", "a\u0001b"), "douyin").ok, false);
  assert.equal(validatePlatformCookieText(dyText.replace("dy-only", "a\u0085b"), "douyin").ok, false);
  const makeOversized = targetBytes => {
    let text = "# Netscape HTTP Cookie File\n";
    let index = 0;
    while (true) {
      const prefix = `.douyin.com\tTRUE\t/\tTRUE\t0\tc${index}\t`;
      const remaining = targetBytes - Buffer.byteLength(text) - Buffer.byteLength(prefix) - 1;
      if (remaining <= 4096) {
        if (remaining < 1) return text;
        text += prefix + "x".repeat(remaining) + "\n";
        return text;
      }
      text += prefix + "x".repeat(4096) + "\n";
      index++;
    }
  };
  let exact = makeOversized(PLATFORM_COOKIES_MAX_BYTES);
  while (Buffer.byteLength(exact) < PLATFORM_COOKIES_MAX_BYTES) exact += "x";
  assert.equal(Buffer.byteLength(exact), PLATFORM_COOKIES_MAX_BYTES);
  const sizeAccepted = validatePlatformCookieText(exact, "douyin");
  assert.equal(sizeAccepted.ok, true, JSON.stringify(sizeAccepted));
  assert.ok(sizeAccepted.count > 1);
  assert.deepEqual(validatePlatformCookieText(exact + "x", "douyin"), { ok: false, reason: "size" });
  assert.equal(validatePlatformCookieText(dyText.replace("dy-only", "x".repeat(4097)), "douyin").ok, false);
  const dyUpper = validatePlatformCookieText(dyText.replace(".douyin.com", ".DOUYIN.COM"), "douyin");
  assert.equal(dyUpper.ok, true);
  for (const domain of ["douyin.com.evil.test", "evil-douyin.com", ".com", "aweme.snssdk.com", "douyin.com.cn"]) {
    const text = dyText.replace(".douyin.com", domain);
    assert.equal(validatePlatformCookieText(text, "douyin").ok, false, domain);
  }
  for (const domain of ["www.douyin.com", "v.douyin.com", "douyin.com"]) {
    assert.equal(validatePlatformCookieText(dyText.replace(".douyin.com", domain), "douyin").ok, true, domain);
  }
});

test("R81 元数据 CAPS 标记解析与投影模板仅含必要语言/字幕字段", () => {
  const info = JSON.stringify({ _type: "video", title: "t", duration: 3, is_live: false });
  const formats = JSON.stringify([{ format_id: "140-en", language: "en", language_preference: 3 }]);
  for (const [caps, expected] of [["00", false], ["10", true], ["01", true], ["11", true]]) {
    const parsed = parsePlatformMetadataOutput(`INFO\t${info}\tCAPS${caps}\nFORMATS\t${formats}\n`);
    assert.equal(parsed.ok, true, caps);
    assert.equal(parsed.metadata.hasCaptions, expected, caps);
    assert.equal(parsed.metadata.formats[0].language, "en");
  }
  const legacy = parsePlatformMetadataOutput(`INFO\t${info}\nFORMATS\t${formats}\n`);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.metadata.hasCaptions, undefined, "旧版无 CAPS 后缀仍可解析且不声称有字幕");
  assert.equal(parsePlatformMetadataOutput(`INFO\t${info}\tCAPS99\nFORMATS\t${formats}\n`).ok, false);
  assert.equal(parsePlatformMetadataOutput(`INFO\t${info}\tCAPS11\n`).ok, false);
});

// ---------------------------------------------------------------------------
// 适配器：真实子进程 + 真实本地受限代理 + 合成 yt-dlp
// ---------------------------------------------------------------------------
async function writeFakeTool(t) {
  const dir = await tempDir(t, "shiji-r81-fake-tool-");
  const script = path.join(dir, "fake-ytdlp.cjs");
  const log = path.join(dir, "calls.jsonl");
  const config = path.join(dir, "config.json");
  await writeFile(log, "", "utf8");
  const source = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const LOG = ${JSON.stringify(log)};
const CFG = ${JSON.stringify(config)};
function append(entry) { fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n"); }
function readLog() {
  try { return fs.readFileSync(LOG, "utf8").split(/\\r?\\n/u).filter(Boolean).map(line => JSON.parse(line)); }
  catch { return []; }
}
function projectValue(value, fields) {
  const output = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return output;
  for (const key of fields) if (Object.hasOwn(value, key)) output[key] = value[key];
  return output;
}
function renderProjected(data, caps) {
  if (data._type === "playlist" || Array.isArray(data.entries)) {
    return "PLAYLIST\\t" + JSON.stringify(projectValue(data, ["_type", "title", "playlist_count"])) + "\\n";
  }
  const info = projectValue(data, ["_type", "title", "duration", "is_live", "live_status"]);
  const formats = (Array.isArray(data.formats) ? data.formats : []).map(item => projectValue(item, [
    "format_id", "ext", "vcodec", "acodec", "width", "height", "fps", "tbr",
    "filesize", "filesize_approx", "protocol", "format_note", "has_drm",
    "language", "language_preference"
  ]));
  return "INFO\\t" + JSON.stringify(info) + "\\tCAPS" + (caps ?? "00") + "\\nFORMATS\\t" + JSON.stringify(formats) + "\\n";
}
function main() {
  const cfg = JSON.parse(fs.readFileSync(CFG, "utf8"));
  const args = process.argv.slice(2);
  const prior = readLog();
  const phase = args.includes("--write-subs") ? "subs"
    : args.includes("--print") ? "meta"
    : "download";
  const cookieIndex = args.indexOf("--cookies");
  let cookieCopy = null;
  if (cookieIndex >= 0) {
    const cookiePath = args[cookieIndex + 1];
    try {
      const data = fs.readFileSync(cookiePath);
      cookieCopy = {
        arg: cookiePath,
        size: data.length,
        sha256: crypto.createHash("sha256").update(data).digest("hex"),
        mode: fs.statSync(cookiePath).mode & 0o777,
        exists: true
      };
    } catch (error) {
      cookieCopy = { arg: cookiePath, error: error.code || "ERR" };
    }
  }
  const base = {
    phase, args, cwd: process.cwd(), pid: process.pid, cookieCopy,
    env: {
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY, NO_PROXY: process.env.NO_PROXY
    },
    envKeys: Object.keys(process.env)
  };
  const spec = phase === "meta"
    ? cfg.metadata[Math.min(prior.filter(item => item.phase === "meta").length, cfg.metadata.length - 1)]
    : phase === "subs" ? (cfg.subs || {}) : (cfg.download || {});
  if (spec.hang) {
    if (spec.marker) fs.writeFileSync(spec.marker, String(process.pid));
    append({ ...base, hang: true });
    setInterval(() => {}, 1000);
    return;
  }
  if (spec.stderr) process.stderr.write(spec.stderr);
  if (phase === "meta") {
    if (spec.exitCode) {
      append({ ...base, exitCode: spec.exitCode });
      process.exit(spec.exitCode);
    }
    const output = typeof spec.raw === "string"
      ? spec.raw
      : renderProjected(spec.data, spec.caps ?? spec.data._caps);
    append({ ...base, exitCode: 0 });
    process.stdout.write(output, () => process.exit(0));
    return;
  }
  const outputIndex = args.indexOf("-o");
  const template = outputIndex >= 0 ? args[outputIndex + 1] : null;
  const touchCopy = spec.inspectCookie ? spec.inspectCookie : null;
  if (phase === "subs") {
    const outDir = template ? path.dirname(template) : process.cwd();
    for (const item of (spec.files || [])) {
      const target = path.join(outDir, item.name);
      if (item.kind === "symlink") {
        fs.symlinkSync(item.source, target);
      } else if (item.kind === "hardlink") {
        fs.linkSync(item.source, target);
      } else if (item.kind === "mkdir") {
        fs.mkdirSync(target, { recursive: true });
      } else if (item.encoding === "latin1") {
        fs.writeFileSync(target, Buffer.from(item.content, "latin1"));
      } else {
        fs.writeFileSync(target, item.content, "utf8");
      }
    }
    append({ ...base, exitCode: spec.exitCode ?? 0 });
    process.exit(spec.exitCode ?? 0);
    return;
  }
  if (phase === "download") {
    const outputPath = template ? template.replace("%(ext)s", "mp4") : null;
    if (spec.fixturePath && outputPath) fs.copyFileSync(spec.fixturePath, outputPath);
    if (spec.bytes && outputPath) fs.writeFileSync(outputPath, Buffer.alloc(spec.bytes, 0x5a));
    if (spec.mkdirOutput && outputPath) fs.mkdirSync(outputPath, { recursive: true });
    if (touchCopy) fs.writeFileSync(path.join(touchCopy, "touched.txt"), "t");
    append({ ...base, exitCode: spec.exitCode ?? 0 });
    process.exit(spec.exitCode ?? 0);
  }
}
main();
`;
  await writeFile(script, source, "utf8");
  const spawned = [];
  const wrapper = (command, args, options) => {
    spawned.push({ command, args: [...args], options });
    return spawn(process.execPath, [script, ...args], options);
  };
  return {
    dir, script, log, config, wrapper, spawned,
    async configure(cfg) {
      await writeFile(log, "", "utf8");
      await writeFile(config, JSON.stringify(cfg), "utf8");
    },
    async calls() {
      const text = await readFile(log, "utf8");
      return text.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
    }
  };
}

function fakeMp4(tag, size = 4096) {
  const body = Buffer.alloc(size, (tag.codePointAt(0) ?? 65) & 0xff);
  body.writeUInt32BE(20, 0);
  body.write("ftyp", 4, "latin1");
  body.write("isom", 8, "latin1");
  return body;
}
function adapterJob(stagingDir, overrides = {}) {
  return {
    jobId: randomUUID(), attempt: 1,
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    originalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    platform: "youtube", workId: "dQw4w9WgXcQ", quality: { targetShortSide: 720 },
    byteLimit: 8 * 1024 * 1024,
    limits: { maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000 },
    deadline: Date.now() + 30000, signal: new AbortController().signal,
    stagingDir, ...overrides
  };
}
async function platformStaging(t, prefix) {
  const dir = await tempDir(t, prefix);
  const staging = path.join(dir, "staging");
  await mkdir(staging);
  return staging;
}
async function writeCookie(t, text, name = "cookies.txt", mode = 0o600) {
  const dir = await tempDir(t, "shiji-r81-cookie-");
  const file = path.join(dir, name);
  await writeFile(file, text, { encoding: "utf8", mode });
  try { await chmod(file, mode); } catch {}
  return file;
}
const SYNTH_YT_COOKIE = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSYNTH_YT\tyt-test-only\n";
const SYNTH_DY_COOKIE = "# Netscape HTTP Cookie File\n.douyin.com\tTRUE\t/\tTRUE\t0\tSYNTH_DY\tdy-test-only\n";

function mediaMetadata({ audioLanguage = "en-US", caps = "11", audioTracks } = {}) {
  const formats = [
    rawVideo("v720", 1280, 720, { filesize: 20000 }),
    ...(audioTracks ?? [
      rawAudio("a-it", { language: "it", filesize: 3000, tbr: 160 }),
      rawAudio("a-zh", { language: "zh-Hans", filesize: 2500, tbr: 140 }),
      rawAudio("a-en", { language: audioLanguage, language_preference: 10, filesize: 2000, tbr: 128 })
    ])
  ];
  for (const item of formats) item.url = "https://signed.qatopic.invalid/v?token=TOPSECRET";
  return { id: "dQw4w9WgXcQ", title: "合成多语言作品", duration: 3, is_live: false, formats, _caps: caps };
}

const ZH_VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:02.500\n你好，中文字幕\n";
const EN_VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nHello English subtitle\n";

test("R81 适配器字幕独立回归：同代理下载中英 WebVTT、只读 Cookie 副本清理、单轨/缺失/失败/非法/预算/取消", async t => {
  const tool = await writeFakeTool(t);
  const fixturePath = path.join(tool.dir, "media-fixture.mp4");
  const fixture = fakeMp4("A", 4096);
  await writeFile(fixturePath, fixture);
  const ytCookie = await writeCookie(t, SYNTH_YT_COOKIE, "youtube.cookies.txt");

  await t.test("双轨：英语+中文人工/自动字幕保存、首选语言码、同一代理/隔离环境/只读 Cookie 临时副本清理", async t => {
    const staging = await platformStaging(t, "shiji-r81-subs-dual-");
    await tool.configure({
      metadata: [{ data: mediaMetadata({ caps: "11" }) }],
      download: { fixturePath },
      subs: {
        files: [
          { name: "media.zh-TW.vtt", content: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n繁體\n" },
          { name: "media.zh-Hans.vtt", content: ZH_VTT },
          { name: "media.en-orig.vtt", content: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nauto\n" },
          { name: "media.en.vtt", content: EN_VTT },
          { name: "media.fr.vtt", content: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nfr\n" }
        ]
      }
    });
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", ffmpegPath: "C:\\Tools\\ffmpeg.exe", jsRuntime: "node",
      youtubeCookies: ytCookie, spawn: tool.wrapper, monitorIntervalMs: 20
    });
    tool.spawned.length = 0;
    const result = await adapter.download(adapterJob(staging));
    assert.equal(result.status, "staged", JSON.stringify(result));
    assert.equal(result.metadata.selected.audioFormatId, "a-en");
    assert.equal(result.metadata.audioLanguage, "en-US");
    assert.deepEqual(result.metadata.subtitles, [
      { lang: "zh", vtt: ZH_VTT },
      { lang: "en", vtt: EN_VTT }
    ]);
    assert.deepEqual(await readdir(staging), ["platform.mp4"], "只留最终视频，字幕临时目录与 Cookie 副本清理");
    const calls = await tool.calls();
    assert.deepEqual(calls.map(call => call.phase), ["meta", "download", "subs"]);
    const [meta, download, subs] = calls;
    // 模板与投影仅必要字段
    const templates = meta.args.filter((arg, index) => meta.args[index - 1] === "--print");
    assert.equal(templates.length, 3);
    assert.ok(templates[1].includes("CAPS%(subtitles&1|0)s%(automatic_captions&1|0)s"));
    assert.match(templates[2], /language,language_preference/u);
    assert.equal(templates.some(template => /description|thumbnail|url|http_headers/iu.test(template)), false);
    // 字幕子进程参数与隔离
    for (const flag of ["--ignore-config", "--no-playlist", "--no-progress", "--no-cache-dir", "--no-mtime",
      "--skip-download", "--write-subs", "--write-auto-subs", "--ignore-errors"]) {
      assert.ok(subs.args.includes(flag), "字幕参数缺失 " + flag);
    }
    assert.equal(subs.args[subs.args.indexOf("--sub-format") + 1], "vtt");
    const subLangs = subs.args[subs.args.indexOf("--sub-langs") + 1].split(",");
    for (const code of ["zh-Hans", "zh-CN", "zh", "zh-Hant", "zh-TW", "zh-HK", "zh-orig",
      "en", "en-US", "en-GB", "en-orig", "en-CA", "en-AU", "en-IN"]) {
      assert.ok(subLangs.includes(code), "缺少字幕语言码 " + code);
    }
    const proxyOf = call => call.args[call.args.indexOf("--proxy") + 1];
    assert.equal(proxyOf(subs), proxyOf(meta));
    assert.equal(proxyOf(download), proxyOf(meta));
    assert.match(proxyOf(subs), /^http:\/\/127\.0\.0\.1:\d+$/u);
    const cookieOf = call => call.args[call.args.indexOf("--cookies") + 1];
    for (const call of calls) {
      assert.ok(call.args.includes("--cookies"), call.phase + " 应传递 Cookie 副本");
      assert.notEqual(cookieOf(call), ytCookie);
      assert.equal(call.cookieCopy.sha256, sha256Hex(SYNTH_YT_COOKIE));
      if (process.platform !== "win32") assert.equal(call.cookieCopy.mode, 0o600);
      assert.ok(call.cookieCopy.arg.startsWith(path.join(await realpath(staging), "work", "cookies") + path.sep));
      assert.equal(call.args.includes("--js-runtimes"), true);
      assert.equal(call.args[call.args.indexOf("--js-runtimes") + 1], "node");
      for (const key of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME"]) {
        assert.ok(String(call.env[key]).startsWith(path.join(await realpath(staging), "work")), key);
      }
      assert.equal(call.env.HTTPS_PROXY, proxyOf(meta));
      await assert.rejects(lstat(call.cookieCopy.arg), { code: "ENOENT" });
    }
    const subsTemplate = subs.args[subs.args.indexOf("-o") + 1];
    assert.ok(subsTemplate.startsWith(path.join(await realpath(staging), "work", "subs") + path.sep),
      "字幕输出模板位于任务私有 subs 目录: " + subsTemplate);
    assert.ok(subsTemplate.endsWith("media.%(ext)s"));
    assert.equal(await readFile(ytCookie, "utf8"), SYNTH_YT_COOKIE, "源 Cookie 文件保持不变");
    assert.equal(await readlinkIfExists(path.join(await realpath(staging), "work")), null);
    const resultText = JSON.stringify(result);
    assert.equal(resultText.includes("yt-test-only"), false);
    assert.equal(resultText.includes(ytCookie), false);
    assert.equal(resultText.includes("TOPSECRET"), false);
    assert.equal(resultText.includes("signed.qatopic"), false);
  });

  await t.test("单轨缺失与不支持语言：只保存存在的 zh 或 en；仅有其他语言视为无字幕", async t => {
    const cases = [
      { files: [{ name: "media.en.vtt", content: EN_VTT }], expected: [{ lang: "en", vtt: EN_VTT }] },
      { files: [{ name: "media.zh-Hans.vtt", content: ZH_VTT }], expected: [{ lang: "zh", vtt: ZH_VTT }] },
      { files: [{ name: "media.fr.vtt", content: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nbonjour\n" }], expected: [] },
      { files: [], expected: [] }
    ];
    for (const [index, item] of cases.entries()) {
      const staging = await platformStaging(t, "shiji-r81-subs-single-" + index + "-");
      await tool.configure({
        metadata: [{ data: mediaMetadata() }],
        download: { fixturePath },
        subs: { files: item.files, exitCode: index === 3 ? 1 : 0, stderr: index === 3 ? "ERROR: no subtitles TOPSECRET" : "" }
      });
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
        .download(adapterJob(staging));
      assert.equal(result.status, "staged", JSON.stringify(result));
      assert.deepEqual(result.metadata.subtitles, item.expected, "case " + index);
      assert.equal(JSON.stringify(result).includes("TOPSECRET"), false);
      assert.deepEqual(await readdir(staging), ["platform.mp4"]);
      assert.equal((await tool.calls()).some(call => call.phase === "subs"), true);
    }
  });

  await t.test("非法/越界字幕文件跳过：空文件、非 UTF-8、无头/无时间轴、目录、符号链接、硬链接与超 1 MiB", async t => {
    const external = path.join(tool.dir, "external.vtt");
    await writeFile(external, EN_VTT, "utf8");
    const big = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n" + "x".repeat(1024 * 1024);
    const staging = await platformStaging(t, "shiji-r81-subs-invalid-");
    await tool.configure({
      metadata: [{ data: mediaMetadata() }],
      download: { fixturePath },
      subs: {
        files: [
          { name: "media.zh-Hans.vtt", content: "" },
          { name: "media.zh-CN.vtt", content: "not a vtt" },
          { name: "media.zh.vtt", content: "WEBVTT\n\nno timeline here\n" },
          { name: "media.zh-TW.vtt", content: "WEBVTT\n\n\xff\xfe\n", encoding: "latin1" },
          { name: "media.zh-HK.vtt", kind: "mkdir" },
          { name: "media.en.vtt", kind: "symlink", source: external },
          { name: "media.en-US.vtt", kind: "hardlink", source: external },
          { name: "media.en-GB.vtt", content: big }
        ]
      }
    });
    tool.spawned.length = 0;
    const result = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(staging));
    assert.equal(result.status, "staged", JSON.stringify(result));
    assert.deepEqual(result.metadata.subtitles, [], "全部非法/越界文件被跳过，视频仍保存");
    assert.deepEqual(await readdir(staging), ["platform.mp4"]);
  });

  await t.test("无字幕标记 CAPS00 不启动字幕子进程；预算峰值不足时跳过字幕但仍保存视频", async t => {
    const noCapsStaging = await platformStaging(t, "shiji-r81-subs-none-");
    await tool.configure({
      metadata: [{ data: mediaMetadata({ caps: "00" }) }],
      download: { fixturePath },
      subs: { files: [{ name: "media.zh-Hans.vtt", content: ZH_VTT }, { name: "media.en.vtt", content: EN_VTT }] }
    });
    tool.spawned.length = 0;
    const noCaps = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper })
      .download(adapterJob(noCapsStaging));
    assert.equal(noCaps.status, "staged", JSON.stringify(noCaps));
    assert.deepEqual(noCaps.metadata.subtitles, []);
    assert.equal((await tool.calls()).some(call => call.phase === "subs"), false, "无字幕时不额外调用");
    assert.equal(tool.spawned.length, 2);

    // 峰值余量仅容纳小字幕：大 VTT 超出预算被跳过
    const tightStaging = await platformStaging(t, "shiji-r81-subs-budget-");
    const tiny = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nok\n";
    const tooBig = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n" + "中".repeat(400);
    await tool.configure({
      metadata: [{ data: mediaMetadata() }],
      download: { fixturePath },
      subs: {
        files: [
          { name: "media.zh-Hans.vtt", content: tooBig },
          { name: "media.en.vtt", content: tiny }
        ]
      }
    });
    tool.spawned.length = 0;
    const tight = await createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, monitorIntervalMs: 1000 })
      .download(adapterJob(tightStaging, {
        limits: {
          maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000,
          maxPlatformMergePeakBytes: 4096 + 1024, peakLimit: 4096 + 1024, trackLimit: 8 * 1024 * 1024
        }
      }));
    assert.equal(tight.status, "staged", JSON.stringify(tight));
    assert.equal(JSON.stringify(tight.metadata.subtitles).includes("中中"), false, "超预算字幕不保存");
    const savedTiny = tight.metadata.subtitles.find(track => track.lang === "en");
    assert.ok(savedTiny, JSON.stringify(tight.metadata.subtitles));
    assert.equal(savedTiny.vtt, tiny);
    assert.deepEqual(await readdir(tightStaging), ["platform.mp4"]);
  });

  await t.test("字幕子进程挂起时取消立即终止、清理子进程与暂存，返回 aborted", async t => {
    const staging = await platformStaging(t, "shiji-r81-subs-abort-");
    const marker = path.join(tool.dir, "subs-started.marker");
    await tool.configure({
      metadata: [{ data: mediaMetadata() }],
      download: { fixturePath },
      subs: { hang: true, marker }
    });
    const controller = new AbortController();
    const adapter = createPlatformAdapter({ ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper, monitorIntervalMs: 20 });
    const pending = adapter.download(adapterJob(staging, { signal: controller.signal }));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { await lstat(marker); break; } catch { await sleep(15); }
    }
    await lstat(marker);
    const started = Date.now();
    controller.abort();
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "aborted");
    assert.ok(Date.now() - started < 3500, "取消应尽快结束字幕子进程");
    const calls = await tool.calls();
    const subsCall = calls.find(call => call.phase === "subs");
    assert.ok(subsCall);
    // 工作目录（暂存工作区、Cookie 副本、字幕目录）已清理；已改名的成片留给归档调用方清理
    assert.deepEqual(await readdir(staging), ["platform.mp4"]);
    await assert.rejects(lstat(subsCall.cookieCopy?.arg ?? path.join(staging, "no-cookie")), { code: "ENOENT" });
    assert.equal(subsCall.args.includes("--cookies"), false, "匿名任务不传 Cookie");
    // 确认挂起子进程已退出（Windows/Linux 均用 kill(pid,0) 判定）
    assert.equal(isProcessAlive(subsCall.pid), false, "字幕子进程不应残留");
    assert.deepEqual((await readdir(staging).catch(() => [])), ["platform.mp4"]);
  });
});

async function readlinkIfExists(dir) {
  try { await lstat(dir); return await readdir(dir); } catch { return null; }
}
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("R81 抖音独立 Cookie 适配器回归：分平台只读副本、混域/跨平台拒绝、0 调用、登录要求与失败原因不泄露", async t => {
  const tool = await writeFakeTool(t);
  const fixturePath = path.join(tool.dir, "media-fixture.mp4");
  const fixture = fakeMp4("D", 4096);
  await writeFile(fixturePath, fixture);
  const ytCookie = await writeCookie(t, SYNTH_YT_COOKIE, "youtube.cookies.txt");
  const dyCookie = await writeCookie(t, SYNTH_DY_COOKIE, "douyin.cookies.txt");
  const mixedCookie = await writeCookie(t, SYNTH_YT_COOKIE + SYNTH_DY_COOKIE, "mixed.cookies.txt");
  const dyJob = stagingDir => adapterJob(stagingDir, {
    url: "https://www.douyin.com/video/7300000000000000001",
    originalUrl: "https://www.douyin.com/video/7300000000000000001",
    platform: "douyin", workId: "7300000000000000001"
  });

  await t.test("同配置下 YouTube 与抖音各用各的只读副本，互不传递；完成后均清理且源文件不变", async t => {
    const ytStaging = await platformStaging(t, "shiji-r81-dy-yt-");
    const dyStaging = await platformStaging(t, "shiji-r81-dy-dy-");
    const metadata = mediaMetadata({ caps: "00" });
    await tool.configure({ metadata: [{ data: metadata }], download: { fixturePath } });
    const adapter = createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
      youtubeCookies: ytCookie, douyinCookies: dyCookie, monitorIntervalMs: 20
    });
    tool.spawned.length = 0;
    const ytResult = await adapter.download(adapterJob(ytStaging));
    assert.equal(ytResult.status, "staged", JSON.stringify(ytResult));
    const ytCalls = await tool.calls();
    assert.deepEqual(ytCalls.map(call => call.phase), ["meta", "download"]);
    for (const call of ytCalls) {
      assert.equal(call.cookieCopy.sha256, sha256Hex(SYNTH_YT_COOKIE));
      assert.equal(call.cookieCopy.arg.includes("douyin"), false);
      await assert.rejects(lstat(call.cookieCopy.arg), { code: "ENOENT" });
    }
    assert.deepEqual(await readdir(ytStaging), ["platform.mp4"]);

    await tool.configure({ metadata: [{ data: metadata }], download: { fixturePath } });
    tool.spawned.length = 0;
    const dyResult = await adapter.download(dyJob(dyStaging));
    assert.equal(dyResult.status, "staged", JSON.stringify(dyResult));
    assert.equal("audioLanguage" in dyResult.metadata, false, "抖音不输出语言选择");
    assert.equal("subtitles" in dyResult.metadata, false, "抖音不下载字幕");
    const dyCalls = await tool.calls();
    assert.deepEqual(dyCalls.map(call => call.phase), ["meta", "download"]);
    for (const call of dyCalls) {
      assert.equal(call.cookieCopy.sha256, sha256Hex(SYNTH_DY_COOKIE));
      if (process.platform !== "win32") assert.equal(call.cookieCopy.mode, 0o600);
      assert.equal(call.cookieCopy.arg.includes("youtube"), false);
      assert.equal(call.args[call.args.indexOf("--cookies") + 1], call.cookieCopy.arg);
      await assert.rejects(lstat(call.cookieCopy.arg), { code: "ENOENT" });
    }
    assert.deepEqual(await readdir(dyStaging), ["platform.mp4"]);
    assert.equal(await readFile(ytCookie, "utf8"), SYNTH_YT_COOKIE);
    assert.equal(await readFile(dyCookie, "utf8"), SYNTH_DY_COOKIE);
    const serialized = JSON.stringify([ytResult, dyResult]);
    assert.equal(serialized.includes("yt-test-only"), false);
    assert.equal(serialized.includes("dy-test-only"), false);
    assert.equal(serialized.includes(ytCookie), false);
    assert.equal(serialized.includes(dyCookie), false);
  });

  await t.test("跨平台/混域/相对路径/缺失/过大/权限过宽文件在工具调用前安全失败，原因码准确且不泄露", async t => {
    const invalidForDouyin = [ytCookie, mixedCookie, "relative-douyin.cookies.txt", path.join(tool.dir, "missing.txt")];
    const oversized = await writeCookie(t, "# Netscape HTTP Cookie File\n" + ".douyin.com\tTRUE\t/\tTRUE\t0\tc\t" +
      "x".repeat(64 * 1024), "oversized.cookies.txt");
    invalidForDouyin.push(oversized);
    if (process.platform !== "win32") {
      const broadMode = await writeCookie(t, SYNTH_DY_COOKIE, "douyin-open.cookies.txt", 0o644);
      invalidForDouyin.push(broadMode);
    }
    for (const [index, invalid] of invalidForDouyin.entries()) {
      const staging = await platformStaging(t, "shiji-r81-dy-invalid-" + index + "-");
      await tool.configure({ metadata: [{ data: mediaMetadata() }], download: { fixturePath } });
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
        youtubeCookies: ytCookie, douyinCookies: invalid
      }).download(dyJob(staging));
      assert.deepEqual(result, { status: "failed", reason: "douyin_cookies_invalid", retryable: false },
        "invalid#" + index);
      assert.equal(tool.spawned.length, 0, "无效文件不得启动工具 invalid#" + index);
      assert.deepEqual(await readdir(staging), []);
      const text = JSON.stringify(result);
      for (const secret of ["yt-test-only", "dy-test-only", "Netscape", invalid]) {
        assert.equal(text.includes(secret), false);
      }
    }
    // 抖音 Cookie 传给 YouTube 同样以 YouTube 错误码拒绝
    const ytInvalidStaging = await platformStaging(t, "shiji-r81-yt-invalid-");
    await tool.configure({ metadata: [{ data: mediaMetadata() }], download: { fixturePath } });
    tool.spawned.length = 0;
    const ytInvalid = await createPlatformAdapter({
      ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
      youtubeCookies: dyCookie, douyinCookies: dyCookie
    }).download(adapterJob(ytInvalidStaging));
    assert.deepEqual(ytInvalid, { status: "failed", reason: "youtube_cookies_invalid", retryable: false });
    assert.equal(tool.spawned.length, 0);
    assert.deepEqual(await readdir(ytInvalidStaging), []);
  });

  await t.test("元数据/下载阶段平台登录要求与损坏 Cookie 分类：douyin_login_required 可重试、不泄露 stderr/内容", async t => {
    const cases = [
      { name: "metaLogin", cfg: { metadata: [{ exitCode: 1, stderr: "ERROR: HTTP Error 403: Forbidden Fresh cookies (not necessarily logged in) are needed TOPSECRET\n" }] },
        expected: { reason: "douyin_login_required", retryable: true } },
      { name: "downloadLogin", cfg: { metadata: [{ data: mediaMetadata() }], download: { exitCode: 1, stderr: "ERROR: HTTP Error 403: Please log in TOPSECRET" } },
        expected: { reason: "douyin_login_required", retryable: true } },
      { name: "cookieFileBrokenWithCookies", cfg: { metadata: [{ exitCode: 1, stderr: "ERROR: '/private/work/cookies/cookies.txt' does not look like a Netscape format cookies file" }] },
        expected: { reason: "douyin_cookies_invalid", retryable: false }, cookies: true },
      { name: "anonymous403", cfg: { metadata: [{ exitCode: 1, stderr: "ERROR: HTTP Error 403: Forbidden TOPSECRET" }] },
        expected: { reason: "platform_failed", retryable: true }, noCookies: true }
    ];
    for (const item of cases) {
      const staging = await platformStaging(t, "shiji-r81-dy-fail-" + item.name + "-");
      await tool.configure(item.cfg);
      tool.spawned.length = 0;
      const result = await createPlatformAdapter({
        ytdlpPath: "fake-yt-dlp", spawn: tool.wrapper,
        ...(item.noCookies ? {} : { douyinCookies: item.cookies ? dyCookie : "" }),
        youtubeCookies: ytCookie
      }).download(dyJob(staging));
      assert.deepEqual(result, { status: "failed", ...item.expected }, item.name);
      assert.equal(JSON.stringify(result).includes("TOPSECRET"), false, item.name);
      assert.equal(JSON.stringify(result).includes("cookies.txt"), false, item.name);
      assert.equal(JSON.stringify(result).includes(dyCookie), false, item.name);
      assert.deepEqual(await readdir(staging), [], item.name + " 暂存清理");
      const calls = await tool.calls();
      if (item.noCookies) assert.equal(calls[0].args.includes("--cookies"), false, "匿名抖音不传 YouTube Cookie");
      if (item.cookies) assert.equal(calls[0].cookieCopy.sha256, sha256Hex(SYNTH_DY_COOKIE));
    }
  });
});

// ---------------------------------------------------------------------------
// 归档全链路：字幕/语言持久化、历史副本、失败原因、旧件保留、重试、重启
// ---------------------------------------------------------------------------
const syntheticMeta = new Map();
function synthVideo(tag, options = {}) {
  const body = fakeMp4(tag, options.size ?? 2048);
  const meta = {
    container: "mp4", videoCodec: "h264", audioCodec: "aac", hasAudio: true,
    width: options.width ?? 1280, height: options.height ?? 720, durationMs: options.durationMs ?? 3000,
    frameCount: 30
  };
  syntheticMeta.set(sha256Hex(body), meta);
  return { body, sha256: sha256Hex(body), size: body.length, meta };
}
async function validateSynthetic(filePath) {
  const data = await readFile(filePath);
  const meta = syntheticMeta.get(sha256Hex(data));
  if (!meta) throw new Error("video_invalid");
  return { ...meta };
}
async function sendMessage(env, { owner = "local-owner", id = randomUUID(), text, category = "随手聊" }) {
  const form = new FormData();
  form.set("id", id);
  form.set("text", text);
  form.set("category", category);
  const response = await handleApi(new Request("http://127.0.0.1/api/messages", {
    method: "POST", headers: { "oai-authenticated-user-id": owner }, body: form
  }), env);
  return { status: response.status, body: await response.json() };
}
async function apiJson(env, route, { owner = "local-owner", method = "GET", json } = {}) {
  const init = { method, headers: { "oai-authenticated-user-id": owner } };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["content-type"] = "application/json";
  }
  const response = await handleApi(new Request("http://127.0.0.1" + route, init), env);
  const raw = Buffer.from(await response.arrayBuffer());
  let body = null;
  try { body = JSON.parse(raw.toString("utf8")); } catch {}
  return { status: response.status, body, raw };
}
async function apiRaw(env, route, { owner = "local-owner" } = {}) {
  const response = await handleApi(new Request("http://127.0.0.1" + route, {
    headers: { "oai-authenticated-user-id": owner }
  }), env);
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}
async function waitActivity(env, id, predicate, { owner = "local-owner", timeout = 10000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await apiJson(env, `/api/messages/${id}/activity`, { owner });
    if (last.status === 200 && Array.isArray(last.body?.links) && predicate(last.body.links, last.body)) return last.body;
    await sleep(15);
  }
  throw new Error("activity did not settle: " + JSON.stringify(last?.body ?? last));
}
async function stagePlatformFile(job, body, metadata = {}) {
  const target = path.join(job.stagingDir, "platform.mp4");
  await writeFile(target, body);
  return {
    status: "staged", file: target,
    metadata: {
      title: metadata.title ?? "合成平台作品",
      expectAudio: metadata.expectAudio ?? true,
      ...metadata
    }
  };
}
function fakePlatformAdapter(handler) {
  const calls = [];
  return {
    calls,
    async download(job) {
      calls.push({
        jobId: job.jobId, attempt: job.attempt, url: job.url, originalUrl: job.originalUrl,
        platform: job.platform, workId: job.workId, byteLimit: job.byteLimit,
        limits: job.limits, stagingDir: job.stagingDir
      });
      return await handler(job, calls.length);
    }
  };
}
async function openTestArchive(t, { dir, vault: existingVault = null, platformAdapter = null, resolveShortLink }) {
  const vault = existingVault ?? await openVault(dir);
  const archive = await openTracked(t, {
    vault,
    vaultRoot: vault.rootPath(),
    validateVideo: validateSynthetic,
    ...(platformAdapter !== null ? { platformAdapter } : {}),
    ...(resolveShortLink ? { resolveShortLink } : {}),
    fetchArticle: async () => { throw new Error("qa-no-article-network"); },
    fetchImage: async () => { throw new Error("qa-no-image-network"); }
  });
  return { vault, archive, env: { JOURNAL: vault, ARCHIVE: archive.capability } };
}
async function stageEntries(dir) {
  return await readdir(path.join(dir, "archives", "staging")).catch(() => []);
}

test("R81 归档全链路：语言/字幕清洗持久化、单轨/缺失/历史副本可读、重启零下载、跨账户不泄露", async t => {
  const dir = await tempDir(t, "shiji-r81-archive-");
  const bilingual = synthVideo("B", { size: 2048 });
  const single = synthVideo("S", { size: 2048 });
  const none = synthVideo("N", { size: 2048 });
  const legacy = synthVideo("L", { size: 2048 });
  const oversizedVtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n" + "a".repeat(1024 * 1024);
  const styleVtt = "WEBVTT\n\nSTYLE\n::cue { color: red; }\n\n00:00:00.000 --> 00:00:01.000\nhi\n";
  const validZh = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n第一句\n";
  const validEn = "\uFEFFWEBVTT\n\n00:00:00.000 --> 00:00:02.000\nFirst line\n";
  const adapter = fakePlatformAdapter(async job => {
    if (job.workId === "aaaaaaaaaaa") {
      return await stagePlatformFile(job, bilingual.body, {
        title: "双字幕 YouTube 作品", expectAudio: true, audioLanguage: "en-US",
        subtitles: [
          { lang: "zh", vtt: validZh },
          { lang: "en", vtt: validEn },
          { lang: "zh", vtt: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n重复应丢弃\n" },
          { lang: "de", vtt: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nnein\n" },
          { lang: "en", vtt: "not a vtt" },
          { lang: "zh", vtt: styleVtt },
          { lang: "en", vtt: oversizedVtt },
          { lang: "zh", vtt: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nbad\0null\n" },
          { lang: "en", vtt: "WEBVTT\n\nno timing\n" },
          null
        ]
      });
    }
    if (job.workId === "bbbbbbbbbbb") {
      return await stagePlatformFile(job, single.body, {
        title: "仅英文字幕作品", expectAudio: true, audioLanguage: "zh-Hans",
        subtitles: [{ lang: "en", vtt: validEn }]
      });
    }
    if (job.workId === "ccccccccccc") {
      return await stagePlatformFile(job, none.body, {
        title: "无字幕作品", expectAudio: true, audioLanguage: "en-US", subtitles: []
      });
    }
    return await stagePlatformFile(job, legacy.body, { title: "历史无字幕作品", expectAudio: true });
  });
  const { archive, env, vault } = await openTestArchive(t, { dir, platformAdapter: adapter });
  assert.ok(vault);
  const ids = {};
  try {
    const cases = [
      ["bilingual", "双字幕附言 https://www.youtube.com/watch?v=aaaaaaaaaaa&list=PLQA"],
      ["single", "单轨附言 https://www.youtube.com/watch?v=bbbbbbbbbbb"],
      ["none", "无字幕附言 https://www.youtube.com/watch?v=ccccccccccc"],
      ["legacy", "历史附言 https://www.youtube.com/watch?v=ddddddddddd"]
    ];
    for (const [key, text] of cases) {
      const id = randomUUID();
      ids[key] = id;
      assert.equal((await sendMessage(env, { id, text })).status, 201);
      const activity = await waitActivity(env, id, links => links[0]?.status === "saved");
      assert.equal(activity.links[0].kind, "video");
      ids[key + "Snapshot"] = activity.links[0].snapshotId;
    }
    assert.equal(adapter.calls.length, 4);
    assert.deepEqual(await stageEntries(dir), []);
    // 清洗后的双语字幕与语言持久化
    const bi = await apiJson(env, "/api/archives/" + ids.bilingualSnapshot);
    assert.equal(bi.status, 200);
    assert.equal(bi.body.video.audioLanguage, "en-US");
    assert.deepEqual(bi.body.video.subtitles, [
      { lang: "zh", vtt: validZh },
      { lang: "en", vtt: validEn }
    ]);
    const manifest = JSON.parse(await readFile(
      path.join(dir, "archives", "snapshots", ids.bilingualSnapshot, "manifest.json"), "utf8"));
    assert.equal(manifest.video.audioLanguage, "en-US");
    assert.deepEqual(manifest.video.subtitles, bi.body.video.subtitles);
    assert.equal(JSON.stringify(manifest).includes("PLQA"), false, "清单不保存列表参数");
    assert.equal(JSON.stringify(manifest).includes("重复应丢弃"), false);
    assert.equal(JSON.stringify(manifest).includes("nein"), false);
    // 单轨 / 无字幕 / 历史无字段
    const one = await apiJson(env, "/api/archives/" + ids.singleSnapshot);
    assert.equal(one.body.video.audioLanguage, "zh-Hans");
    assert.deepEqual(one.body.video.subtitles, [{ lang: "en", vtt: validEn }]);
    const noSubs = await apiJson(env, "/api/archives/" + ids.noneSnapshot);
    assert.deepEqual(noSubs.body.video.subtitles, []);
    assert.equal(noSubs.body.video.audioLanguage, "en-US");
    const old = await apiJson(env, "/api/archives/" + ids.legacySnapshot);
    assert.equal("subtitles" in old.body.video, false, "历史无字幕副本不伪造字幕字段");
    assert.equal("audioLanguage" in old.body.video, false);
    const oldVideo = await apiRaw(env, "/api/archives/" + ids.legacySnapshot + "/video");
    assert.equal(oldVideo.status, 200);
    assert.deepEqual(oldVideo.body, legacy.body);
    // 副本视频字节不受字幕影响
    assert.deepEqual((await apiRaw(env, "/api/archives/" + ids.bilingualSnapshot + "/video")).body, bilingual.body);
    // 跨账户不泄露字幕/视频
    const other = await apiJson(env, "/api/archives/" + ids.bilingualSnapshot, { owner: "other-owner" });
    assert.equal(other.status, 404);
    assert.equal(JSON.stringify(other.body ?? {}).includes("第一句"), false);
    const otherVideo = await apiRaw(env, "/api/archives/" + ids.bilingualSnapshot + "/video", { owner: "other-owner" });
    assert.equal(otherVideo.status, 404);
    assert.equal(otherVideo.body.includes(bilingual.body), false, "跨账户响应不得包含媒体字节");
    assert.ok(otherVideo.body.length < 512, "跨账户 404 仅错误体");
    assert.equal(otherVideo.headers.get("content-type")?.startsWith("video/") ?? false, false);
    assert.equal(otherVideo.headers.get("accept-ranges"), null);
  } finally {
    await archive.close();
  }
  // 重启后不回源/不下载，字幕和旧副本仍在
  const offlineAdapter = fakePlatformAdapter(async () => { throw new Error("must not download after restart"); });
  const reopened = await openTestArchive(t, { dir, vault, platformAdapter: offlineAdapter });
  try {
    assert.equal(offlineAdapter.calls.length, 0);
    const bi = await apiJson(reopened.env, "/api/archives/" + ids.bilingualSnapshot);
    assert.equal(bi.status, 200);
    assert.equal(bi.body.video.audioLanguage, "en-US");
    assert.equal(bi.body.video.subtitles.length, 2);
    assert.equal(bi.body.video.subtitles[0].vtt, validZh);
    const old = await apiJson(reopened.env, "/api/archives/" + ids.legacySnapshot);
    assert.equal(old.status, 200);
    assert.equal("subtitles" in old.body.video, false);
    assert.deepEqual((await apiRaw(reopened.env, "/api/archives/" + ids.bilingualSnapshot + "/video")).body, bilingual.body);
    const activity = await apiJson(reopened.env, `/api/messages/${ids.bilingual}/activity`);
    assert.equal(activity.body.links[0].status, "saved");
    assert.equal(activity.body.links[0].snapshotId, ids.bilingualSnapshot);
    assert.equal(offlineAdapter.calls.length, 0, "重启读取不触发下载");
    // 同一快照重复读取不重复发布
    const again = await apiJson(reopened.env, "/api/archives/" + ids.bilingualSnapshot);
    assert.deepEqual(again.body.video.subtitles, bi.body.video.subtitles);
  } finally {
    await reopened.archive.close();
  }
});

test("R81 抖音失败原因与重试：douyin_login_required 可重试保留原链接、失败不发布旧件可用、重试成功、无效凭据不可重试", async t => {
  const dir = await tempDir(t, "shiji-r81-retry-");
  const oldVideo = synthVideo("O", { size: 2048 });
  const newVideo = synthVideo("W", { size: 2048 });
  const state = { mode: "ok-old", failNext: true };
  const adapter = fakePlatformAdapter(async job => {
    if (state.mode === "ok-old") {
      return await stagePlatformFile(job, oldVideo.body, { title: "旧抖音副本", expectAudio: true });
    }
    if (state.mode === "login-fail") {
      return { status: "failed", reason: "douyin_login_required", retryable: true };
    }
    if (state.mode === "invalid-cookie") {
      return { status: "failed", reason: "douyin_cookies_invalid", retryable: false };
    }
    return await stagePlatformFile(job, newVideo.body, { title: "重试成功抖音副本", expectAudio: true });
  });
  const resolveShortLink = async url => {
    assert.match(url, /^https:\/\/v\.douyin\.com\//u);
    return { finalUrl: "https://www.douyin.com/video/7300000000000000001" };
  };
  const { archive, env } = await openTestArchive(t, { dir, platformAdapter: adapter, resolveShortLink });
  try {
    // 1. 先保存一份旧抖音副本
    const oldId = randomUUID();
    assert.equal((await sendMessage(env, { id: oldId, text: "旧抖音副本 https://www.douyin.com/video/7300000000000000001" })).status, 201);
    const oldSaved = await waitActivity(env, oldId, links => links[0]?.status === "saved");
    const oldSnapshot = oldSaved.links[0].snapshotId;
    assert.equal(adapter.calls[0].platform, "douyin");
    assert.equal("audioLanguage" in oldSaved.links[0].video, false);
    assert.equal("subtitles" in oldSaved.links[0].video, false);

    // 2. 新的抖音短链先失败为 douyin_login_required
    state.mode = "login-fail";
    const id = randomUUID();
    const linkText = "https://v.douyin.com/qaShortR81/";
    const text = `我的抖音收藏 ${linkText}`;
    assert.equal((await sendMessage(env, { id, text })).status, 201);
    const failed = await waitActivity(env, id, links => links[0]?.status === "failed");
    assert.equal(failed.links[0].errorCode, "douyin_login_required");
    assert.equal(failed.links[0].reason, "抖音未接受当前会话，请更新抖音专用 Cookie 后重试。原链接已保留。");
    assert.equal(failed.links[0].canRetry, true);
    assert.equal("snapshotId" in failed.links[0], false);
    assert.equal(adapter.calls.at(-1).platform, "douyin");
    assert.equal(adapter.calls.at(-1).url, "https://www.douyin.com/video/7300000000000000001");
    assert.equal(adapter.calls.at(-1).originalUrl, "https://v.douyin.com/qaShortR81/");
    assert.deepEqual(await stageEntries(dir), []);
    const message = await apiJson(env, `/api/messages/${id}/activity`);
    assert.equal(JSON.stringify(message.body).includes("my-cookie-value"), false);
    // 原消息、附言和链接保留
    const search = await apiJson(env, "/api/search?q=" + encodeURIComponent("我的抖音收藏"));
    assert.ok(search.body.messages?.some(item => item.id === id));
    const original = search.body.messages.find(item => item.id === id);
    assert.equal(original.text, text);
    // 失败不影响旧副本
    assert.deepEqual((await apiRaw(env, "/api/archives/" + oldSnapshot + "/video")).body, oldVideo.body);

    // 3. 单条重试成功，旧副本仍在，新副本独立
    state.mode = "ok-retry";
    const retried = await apiJson(env, `/api/messages/${id}/archive/retry`, {
      method: "POST", json: { revision: message.body.revision, linkIndex: 0 }
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    const recovered = await waitActivity(env, id, links => links[0]?.status === "saved");
    assert.equal(recovered.links[0].kind, "video");
    assert.notEqual(recovered.links[0].snapshotId, oldSnapshot);
    assert.deepEqual((await apiRaw(env, "/api/archives/" + recovered.links[0].snapshotId + "/video")).body, newVideo.body);
    assert.deepEqual((await apiRaw(env, "/api/archives/" + oldSnapshot + "/video")).body, oldVideo.body);

    // 4. 无效抖音凭据：原因文案准确、原链接保留，用户修好文件后可单条重试
    state.mode = "invalid-cookie";
    const badId = randomUUID();
    assert.equal((await sendMessage(env, { id: badId, text: "坏凭据 https://www.douyin.com/video/7300000000000000002" })).status, 201);
    const bad = await waitActivity(env, badId, links => links[0]?.status === "failed");
    assert.equal(bad.links[0].errorCode, "douyin_cookies_invalid");
    assert.equal(bad.links[0].reason, "抖音专用 Cookie 文件不可用，请检查文件格式、域名和权限后重试。");
    assert.equal(bad.links[0].canRetry, true);
    assert.equal("snapshotId" in bad.links[0], false);
    assert.equal(JSON.stringify(bad).includes("dy-test-only"), false);
    state.mode = "ok-retry";
    const badRetry = await apiJson(env, `/api/messages/${badId}/archive/retry`, {
      method: "POST", json: { revision: bad.revision, linkIndex: 0 }
    });
    assert.equal(badRetry.status, 200, JSON.stringify(badRetry.body));
    const badRecovered = await waitActivity(env, badId, links => links[0]?.status === "saved");
    assert.equal(badRecovered.links[0].kind, "video");
  } finally {
    await archive.close();
  }
});

test("R81 部署文档与 yt-dlp PR #17826 补丁：仅改 tiktok.py、文档记录隔离工具与独立 Cookie 变量", async () => {
  const patch = await readFile(path.join(projectRoot, "deploy", "yt-dlp-pr17826.patch"), "utf8");
  const diffHeaders = patch.split(/\r?\n/u).filter(line => line.startsWith("diff --git ") || line.startsWith("+++ ") || line.startsWith("--- "));
  assert.ok(diffHeaders.length >= 3);
  for (const line of diffHeaders) {
    assert.match(line, /(?:^diff --git a\/yt_dlp\/extractor\/tiktok\.py b\/yt_dlp\/extractor\/tiktok\.py$|^(?:\+\+\+|---) [ab]\/yt_dlp\/extractor\/tiktok\.py$)/u,
      "补丁只允许修改 yt_dlp/extractor/tiktok.py: " + line);
  }
  for (const needle of [
    "class DouyinIE", "_SEC_SALT", "_REQUIRED_COOKIES", "_get_ttwid", "check_and_get_required_cookies",
    "_get_uifid", "_sign_query", "x-secsdk-web-signature", "_get_aweme_detail", "'Referer': self._WEBPAGE_HOST"
  ]) {
    assert.ok(patch.includes(needle), "补丁缺少 " + needle);
  }
  assert.equal(patch.includes("cookies.txt"), false, "补丁不得包含真实 Cookie 文件");
  const deployment = await readFile(path.join(projectRoot, "docs", "deployment.md"), "utf8");
  for (const needle of [
    "deploy/yt-dlp-pr17826.patch", "PR #17826", "2026.12.12-pr17826/yt-dlp", "yt-dlp-ejs 0.9.0",
    "JOURNAL_YTDLP", "JOURNAL_YOUTUBE_COOKIES", "JOURNAL_DOUYIN_COOKIES", "Netscape",
    "youtube.com", "douyin.com", "0600", "64 KiB"
  ]) {
    assert.ok(deployment.includes(needle), "部署文档缺少 " + needle);
  }
  const task = await readFile(path.join(projectRoot, "docs", "tasks", "002-memory-recall.md"), "utf8");
  assert.ok(task.includes("R81 真机反馈补充"));
  assert.ok(task.includes("先选英语，再选中文"));
  assert.ok(task.includes("人工或自动字幕") && task.includes("重启后不回源"));
  assert.ok(task.includes("抖音要求有效访问凭据") && task.includes("不复用 YouTube 登录文件"));
  assert.ok(task.includes("deploy/yt-dlp-pr17826.patch"));
  // 产品运行时未把补丁当作依赖或自动安装入口
  const manifest = await readFile(path.join(projectRoot, "scripts", "release-manifest.mjs"), "utf8");
  assert.equal(/yt-dlp-pr17826|yt_dlp\.ejs/iu.test(manifest), false);
  const pkg = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.equal(JSON.stringify(pkg.dependencies ?? {}).includes("yt-dlp"), false);
});
