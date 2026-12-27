import http from "node:http";
import { createConnection } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lstat, mkdir, readFile, realpath, writeFile, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import worker from "./dist/server/index.js";
import { migrations } from "./migrations.mjs";
import { openVault } from "./vault.mjs";
import { openArchive } from "./archive.mjs";
import { createPlatformAdapter } from "./archive-platform-adapter.mjs";
import { MAX_IMAGE_SIZE } from "./images.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const proxyHeader = "x-shiji-proxy-token";
const loginHeader = "tailscale-user-login";

async function statIfPresent(filename) {
  try { return await lstat(filename); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// The user service holds its flock for the whole process lifetime.
async function recoverStaleSocket(socket) {
  const original = await statIfPresent(socket);
  if (!original?.isSocket() || original.uid !== process.getuid()) return;
  const refused = await new Promise(resolve => {
    const client = createConnection(socket);
    client.once("connect", () => { client.destroy(); resolve(false); });
    client.once("error", error => resolve(error.code === "ECONNREFUSED"));
    client.setTimeout(1000, () => { client.destroy(); resolve(false); });
  });
  if (!refused) return;
  const current = await statIfPresent(socket);
  if (current?.isSocket() && current.dev === original.dev && current.ino === original.ino &&
      current.uid === original.uid) await unlink(socket);
}

function httpsConfig(env) {
  const url = URL.parse(env.JOURNAL_ORIGIN ?? "");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!url || url.protocol !== "https:" || url.origin !== env.JOURNAL_ORIGIN ||
      url.port === "0" || url.hostname.length > 253 || !url.hostname.split(".").every(name => label.test(name))) {
    throw new Error("JOURNAL_ORIGIN must be a canonical HTTPS origin, e.g. https://journal.example.com");
  }
  return {origin: url.origin, hosts: url.port ? [url.host] : [url.host, url.host + ":443"]};
}

function privateConfig(env) {
  const site = httpsConfig(env);
  if (!/^[0-9a-f]{64}$/.test(env.JOURNAL_PROXY_TOKEN ?? "")) {
    throw new Error("JOURNAL_PROXY_TOKEN must contain 64 lowercase hex characters");
  }
  if (!path.isAbsolute(env.JOURNAL_DATA ?? "")) {
    throw new Error("JOURNAL_DATA must be an absolute directory in private mode");
  }
  return {...site, token: Buffer.from(env.JOURNAL_PROXY_TOKEN)};
}

async function tailscaleConfig(env) {
  const site = httpsConfig(env);
  const {JOURNAL_TAILSCALE_LOGIN: login, JOURNAL_SOCKET: socket} = env;
  if (!login || /[^!-~]|,/.test(login)) {
    throw new Error("JOURNAL_TAILSCALE_LOGIN must contain one exact Tailscale login");
  }
  if (!path.isAbsolute(env.JOURNAL_VAULT ?? env.JOURNAL_DATA ?? "") ||
      (env.JOURNAL_DATA !== undefined && !path.isAbsolute(env.JOURNAL_DATA))) {
    throw new Error("--tailscale requires an absolute JOURNAL_VAULT or JOURNAL_DATA directory");
  }
  if (process.platform !== "linux" || !path.isAbsolute(socket ?? "") ||
      socket.endsWith("/") || socket.includes("\0") || Buffer.byteLength(socket) > 107) {
    throw new Error("--tailscale requires JOURNAL_SOCKET set to an absolute Linux socket path of at most 107 bytes");
  }
  const directory = path.dirname(socket);
  const info = await statIfPresent(directory);
  if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700 ||
      path.join(await realpath(directory), path.basename(socket)) !== socket) {
    throw new Error("JOURNAL_SOCKET must be in a real, service-user-owned directory with mode 0700");
  }
  process.umask(0o077);
  return {...site, login, socket};
}

const privateMode = process.argv.includes("--private");
const tailscaleMode = process.argv.includes("--tailscale");
const recoverSocket = process.argv.includes("--recover-stale-socket");
if (privateMode && tailscaleMode) throw new Error("Choose either --private or --tailscale");
if (recoverSocket && !tailscaleMode) throw new Error("--recover-stale-socket requires --tailscale");
const privateSite = privateMode ? privateConfig(process.env) : null;
const tailscaleSite = tailscaleMode ? await tailscaleConfig(process.env) : null;
const httpsSite = privateSite ?? tailscaleSite;
const data = process.env.JOURNAL_DATA || path.join(here, "data");
async function openSqlite(data) {
  await mkdir(data, {recursive: true});
  const sqlite = new DatabaseSync(path.join(data, "journal.sqlite"));
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  for (const [index, filename] of migrations.entries()) {
    const version = index + 1;
    if (sqlite.prepare("PRAGMA user_version").get().user_version >= version) continue;
    const migration = await readFile(path.join(here, "drizzle", filename), "utf8");
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      if (sqlite.prepare("PRAGMA user_version").get().user_version < version) {
        sqlite.exec(migration);
        sqlite.exec("PRAGMA user_version = " + version);
      }
      sqlite.exec("COMMIT");
    } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  }
  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {all: () => ({results:statement.all()}), bind(...args) {
        return {run: () => statement.run(...args), first: () => statement.get(...args), all: () => ({results:statement.all(...args)})};
      }};
    }
  };
  const BUCKET = {
    async put(key, body) {
      const target = path.join(data, "images", key);
      await mkdir(path.dirname(target), {recursive:true});
      const temp = target + "." + crypto.randomUUID() + ".tmp";
      try {
        const data = body instanceof ArrayBuffer
          ? Buffer.from(body)
          : ArrayBuffer.isView(body)
            ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
            : Buffer.from(await new Response(body).arrayBuffer());
        await writeFile(temp, data, {flag:"wx"});
        await rename(temp, target);
      } finally { await rm(temp,{force:true}); }
    },
    async get(key) {
      try {
        const target = path.join(data,"images",key);
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_IMAGE_SIZE) return null;
        return {body:await readFile(target)};
      }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }
  };
  return { DB, BUCKET, close: () => sqlite.close() };
}
const env = process.env.JOURNAL_VAULT === undefined
  ? await openSqlite(data)
  : { JOURNAL: await openVault(process.env.JOURNAL_VAULT) };
let archive = null;
if (env.JOURNAL) {
  const ffmpegPath = process.env.JOURNAL_FFMPEG || "ffmpeg";
  archive = await openArchive({
    vault: env.JOURNAL,
    vaultRoot: env.JOURNAL.rootPath(),
    ffmpegPath,
    platformAdapter: createPlatformAdapter({
      ytdlpPath: process.env.JOURNAL_YTDLP || "yt-dlp",
      ffmpegPath,
      jsRuntime: process.env.JOURNAL_JS_RUNTIME || "",
      videoMihomo: process.env.JOURNAL_VIDEO_MIHOMO === "1",
      youtubeCookies: process.env.JOURNAL_YOUTUBE_COOKIES || "",
      douyinCookies: process.env.JOURNAL_DOUYIN_COOKIES || ""
    })
  });
  env.ARCHIVE = archive.capability;
  if (archive.initError) {
    console.error("journal_archive_init_error", archive.initError.code ?? archive.initError.name ?? "unknown");
  }
}
const port = Number(process.env.PORT || 4783);
const server = http.createServer(async (incoming,outgoing) => {
  const host = incoming.headers.host;
  const readOnly = ["HEAD", "GET"].includes(incoming.method);
  if (httpsSite) {
    let siteHost = host?.toLowerCase();
    if (tailscaleSite && siteHost === "localhost") {
      // Tailscale Serve uses localhost for the Unix socket backend.
      const hosts = incoming.headersDistinct.host;
      const forwardedHosts = incoming.headersDistinct["x-forwarded-host"];
      siteHost = hosts?.length === 1 && forwardedHosts?.length === 1
        ? forwardedHosts[0].toLowerCase()
        : undefined;
    }
    if (!httpsSite.hosts.includes(siteHost) ||
        (!readOnly && incoming.headers.origin !== httpsSite.origin)) {
      outgoing.writeHead(403).end(); return;
    }
    if (privateSite) {
      const token = Buffer.from(incoming.headers[proxyHeader] ?? "");
      if (token.length !== privateSite.token.length || !timingSafeEqual(token, privateSite.token)) {
        outgoing.writeHead(403).end(); return;
      }
    } else {
      const logins = incoming.headersDistinct[loginHeader];
      if (logins?.length !== 1 || logins[0] !== tailscaleSite.login) {
        outgoing.writeHead(403).end(); return;
      }
    }
  } else {
    const listeningPort = server.address().port;
    if (!["127.0.0.1:"+listeningPort,"localhost:"+listeningPort].includes(host)) {
      outgoing.writeHead(403).end(); return;
    }
  }
  if (!incoming.url.startsWith("/")) {
    outgoing.writeHead(400).end(); return;
  }
  try {
    const headers = new Headers(incoming.headers);
    headers.delete(proxyHeader);
    headers.delete(loginHeader);
    headers.set("oai-authenticated-user-id","local-owner");
    const options = {method:incoming.method,headers};
    if (!readOnly) {
      options.body = Readable.toWeb(incoming); options.duplex = "half";
    }
    const origin = httpsSite?.origin ?? "http://" + host;
    const response = await worker.fetch(new Request(origin + incoming.url, options), env);
    if (httpsSite) response.headers.set("Cache-Control", "private, no-store");
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) { outgoing.end(); return; }
    const body = Readable.fromWeb(response.body);
    body.on("error", () => outgoing.destroy());
    outgoing.once("close", () => {
      if (!outgoing.writableFinished) body.destroy();
    });
    body.pipe(outgoing);
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});
const ready = () => console.log("Journal ready at " + (httpsSite?.origin ?? "http://127.0.0.1:" + server.address().port));
if (tailscaleSite) {
  if (recoverSocket) await recoverStaleSocket(tailscaleSite.socket);
  server.listen(tailscaleSite.socket, ready);
} else server.listen(port, "127.0.0.1", ready);
const close = () => {
  const archived = Promise.resolve(archive?.close?.()).catch(() => {});
  server.close(() => { void archived.finally(() => env.close?.()); });
};
process.once("SIGTERM", close);
if (tailscaleSite) process.once("SIGINT", close);
