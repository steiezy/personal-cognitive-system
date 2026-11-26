// Run the same Worker on loopback, using SQLite and a directory of original images.
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import worker from "./dist/server/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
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
  if (!["127.0.0.1:"+listeningPort,"localhost:"+listeningPort].includes(host)) {
    outgoing.writeHead(403).end(); return;
  }
  try {
    const headers = new Headers(incoming.headers);
    headers.set("oai-authenticated-user-id","local-owner");
    const options = {method:incoming.method,headers};
    if (!["HEAD","GET"].includes(incoming.method)) {
      options.body = Readable.toWeb(incoming); options.duplex = "half";
    }
    const response = await worker.fetch(new Request(new URL(incoming.url,"http://"+host),options), {DB,BUCKET});
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing); else outgoing.end();
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});
server.listen(port,"127.0.0.1",() => console.log("Journal ready at http://127.0.0.1:"+server.address().port));
