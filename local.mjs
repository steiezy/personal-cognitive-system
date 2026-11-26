import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import worker from "./dist/server/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const proxyHeader = "x-shiji-proxy-token";

function privateConfig(env) {
  const url = URL.parse(env.JOURNAL_ORIGIN ?? "");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!url || url.protocol !== "https:" || url.origin !== env.JOURNAL_ORIGIN ||
      url.port === "0" || url.hostname.length > 253 || !url.hostname.split(".").every(name => label.test(name))) {
    throw new Error("JOURNAL_ORIGIN must be a canonical HTTPS origin, e.g. https://journal.example.com");
  }
  if (!/^[0-9a-f]{64}$/.test(env.JOURNAL_PROXY_TOKEN ?? "")) {
    throw new Error("JOURNAL_PROXY_TOKEN must contain 64 lowercase hex characters");
  }
  if (!path.isAbsolute(env.JOURNAL_DATA ?? "")) {
    throw new Error("JOURNAL_DATA must be an absolute directory in private mode");
  }
  return {
    origin: url.origin,
    hosts: url.port ? [url.host] : [url.host, url.host + ":443"],
    token: Buffer.from(env.JOURNAL_PROXY_TOKEN)
  };
}

const privateSite = process.argv.includes("--private") ? privateConfig(process.env) : null;
const data = process.env.JOURNAL_DATA || path.join(here, "data");
await mkdir(data, {recursive: true});
const sqlite = new DatabaseSync(path.join(data, "journal.sqlite"));
sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
const migrations = ["0000_journal.sql", "0001_related_records.sql", "0002_continue_record.sql", "0003_course_chapters.sql"];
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
      await writeFile(temp, Buffer.from(await new Response(body).arrayBuffer()), {flag:"wx"});
      await rename(temp, target);
    } finally { await rm(temp,{force:true}); }
  },
  async get(key) {
    try { return {body:await readFile(path.join(data,"images",key))}; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
};
const port = Number(process.env.PORT || 4783);
const server = http.createServer(async (incoming,outgoing) => {
  const host = incoming.headers.host;
  const listeningPort = server.address().port;
  const readOnly = ["HEAD", "GET"].includes(incoming.method);
  if (privateSite) {
    const token = Buffer.from(incoming.headers[proxyHeader] ?? "");
    if (!privateSite.hosts.includes(host?.toLowerCase()) ||
        token.length !== privateSite.token.length || !timingSafeEqual(token, privateSite.token) ||
        (!readOnly && incoming.headers.origin !== privateSite.origin)) {
      outgoing.writeHead(403).end(); return;
    }
  } else if (!["127.0.0.1:"+listeningPort,"localhost:"+listeningPort].includes(host)) {
    outgoing.writeHead(403).end(); return;
  }
  if (!incoming.url.startsWith("/")) {
    outgoing.writeHead(400).end(); return;
  }
  try {
    const headers = new Headers(incoming.headers);
    headers.delete(proxyHeader);
    headers.set("oai-authenticated-user-id","local-owner");
    const options = {method:incoming.method,headers};
    if (!readOnly) {
      options.body = Readable.toWeb(incoming); options.duplex = "half";
    }
    const origin = privateSite?.origin ?? "http://" + host;
    const response = await worker.fetch(new Request(origin + incoming.url, options), {DB,BUCKET});
    if (privateSite) response.headers.set("Cache-Control", "private, no-store");
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing); else outgoing.end();
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});
server.listen(port,"127.0.0.1",() => console.log("Journal ready at " + (privateSite?.origin ?? "http://127.0.0.1:" + server.address().port)));
process.once("SIGTERM", () => server.close(() => sqlite.close()));
