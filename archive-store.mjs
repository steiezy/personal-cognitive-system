import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rasterImageType } from "./images.mjs";

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SNAPSHOT_FILE = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/u;
const SNAPSHOT_VIDEO_FILE = /^[0-9a-f]{64}\.mp4$/u;
const STAGING_VIDEO_PART = "video.part";
const STAGING_FILE = /^(?:manifest\.json|[0-9a-f]{64}\.(?:png|jpg|gif|webp|mp4)|video\.part)$/u;
const STAGING_NAME = /^[0-9a-f-]{36}-\d+-[0-9a-f-]{36}$/u;
const MAX_IMAGE_FILE = 8 * 1024 * 1024;
const MAX_MANIFEST_FILE = 4 * 1024 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS archive_messages (
  message_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  revision TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_jobs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  message_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  link_index INTEGER NOT NULL,
  job_kind TEXT NOT NULL,
  url TEXT NOT NULL,
  display_url TEXT NOT NULL,
  url_hash TEXT,
  state TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  manual_article INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_detail TEXT,
  snapshot_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (scope, message_id, revision, link_index, job_kind)
);
CREATE INDEX IF NOT EXISTS archive_jobs_state ON archive_jobs (state, created_at);
CREATE TABLE IF NOT EXISTS archive_publications (
  scope TEXT NOT NULL,
  message_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  link_index INTEGER NOT NULL,
  job_kind TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  snapshot_id TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  missing_images INTEGER NOT NULL,
  image_count INTEGER NOT NULL,
  published_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'article',
  video_meta TEXT,
  PRIMARY KEY (scope, message_id, revision, link_index, job_kind)
);
CREATE INDEX IF NOT EXISTS archive_publications_snapshot ON archive_publications (scope, snapshot_id);
CREATE TABLE IF NOT EXISTS archive_publication_history (
  scope TEXT NOT NULL,
  message_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  link_index INTEGER NOT NULL,
  job_kind TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  snapshot_id TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  missing_images INTEGER NOT NULL,
  image_count INTEGER NOT NULL,
  published_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'article',
  video_meta TEXT,
  PRIMARY KEY (scope, message_id, revision, link_index, job_kind, snapshot_id)
);
CREATE INDEX IF NOT EXISTS archive_publication_history_snapshot ON archive_publication_history (scope, snapshot_id);
CREATE TABLE IF NOT EXISTS archive_bookmarks (
  scope TEXT NOT NULL,
  message_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  link_index INTEGER NOT NULL,
  job_kind TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  bookmark_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  site_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  published_at TEXT NOT NULL,
  PRIMARY KEY (scope, message_id, revision, link_index, job_kind)
);
CREATE INDEX IF NOT EXISTS archive_bookmarks_snapshot ON archive_bookmarks (scope, bookmark_id);
`;

function urlHash(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function storeError(code, cause) {
  const error = new Error(code);
  error.name = "ArchiveStoreError";
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

async function enforceDirMode(directory) {
  try {
    await chmod(directory, 0o700);
  } catch (error) {
    if (process.platform !== "win32") throw storeError("ARCHIVE_PERMISSIONS", error);
  }
}

async function enforceFileMode(filename) {
  try {
    await chmod(filename, 0o600);
  } catch (error) {
    if (process.platform !== "win32") throw storeError("ARCHIVE_PERMISSIONS", error);
  }
}

async function ensurePrivateDirectory(directory) {
  let info = await lstat(directory).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    info = await lstat(directory);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw storeError("INVALID_ARCHIVE_DIR");
  if (await realpath(directory) !== directory) throw storeError("INVALID_ARCHIVE_DIR");
  await enforceDirMode(directory);
  return directory;
}

async function ensurePrivateFile(filename) {
  let info = await lstat(filename).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) {
    let handle = null;
    try {
      handle = await open(filename, "wx", 0o600);
      await handle.sync?.();
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
    info = await lstat(filename).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  }
  if (!info || !info.isFile() || info.isSymbolicLink()) throw storeError("INVALID_ARCHIVE_STORE");
  await enforceFileMode(filename);
}

async function writePrivateFile(filename, data) {
  const handle = await open(filename, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await enforceFileMode(filename);
}

async function readPrivateFile(filename, limit) {
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    const handle = await open(
      filename,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limit) return null;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function treeBytes(directory) {
  let total = 0;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) total += await treeBytes(full);
    else if (info.isFile()) total += info.size;
  }
  return total;
}

export async function openArchiveStore(vaultRoot) {
  if (typeof vaultRoot !== "string" || !path.isAbsolute(vaultRoot)) throw storeError("INVALID_ARCHIVE_DIR");
  const rootInfo = await lstat(vaultRoot).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw storeError("INVALID_ARCHIVE_DIR");
  const realRoot = await realpath(vaultRoot);
  const archiveDir = path.join(realRoot, "archives");
  await ensurePrivateDirectory(archiveDir);
  const snapshotsDir = await ensurePrivateDirectory(path.join(archiveDir, "snapshots"));
  const stagingDir = await ensurePrivateDirectory(path.join(archiveDir, "staging"));
  const dbFile = path.join(archiveDir, "state.sqlite");
  await ensurePrivateFile(dbFile);

  let db;
  try {
    db = new DatabaseSync(dbFile);
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    await enforceFileMode(dbFile);
    db.exec(SCHEMA);
    const jobColumns = db.prepare("PRAGMA table_info(archive_jobs)").all().map(row => row.name);
    if (!jobColumns.includes("manual_article")) {
      db.exec("ALTER TABLE archive_jobs ADD COLUMN manual_article INTEGER NOT NULL DEFAULT 0");
    }
    if (!jobColumns.includes("url_hash")) {
      db.exec("ALTER TABLE archive_jobs ADD COLUMN url_hash TEXT");
    }
    for (const table of ["archive_publications", "archive_publication_history"]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
      if (!columns.includes("kind")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN kind TEXT NOT NULL DEFAULT 'article'`);
      }
      if (!columns.includes("video_meta")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN video_meta TEXT`);
      }
    }
    db.exec(
      "INSERT OR IGNORE INTO archive_publication_history " +
      "(scope, message_id, revision, link_index, job_kind, attempt, snapshot_id, state, title, missing_images, image_count, published_at, kind, video_meta) " +
      "SELECT scope, message_id, revision, link_index, job_kind, attempt, snapshot_id, state, title, missing_images, image_count, published_at, kind, video_meta " +
      "FROM archive_publications"
    );
  } catch (error) {
    try { db?.close(); } catch {}
    throw storeError("ARCHIVE_STORE_UNAVAILABLE", error);
  }

  let closed = false;
  function checkOpen() {
    if (closed) throw storeError("ARCHIVE_STORE_CLOSED");
  }
  function transaction(operation) {
    checkOpen();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
  function all(sql, ...args) {
    checkOpen();
    return db.prepare(sql).all(...args);
  }
  function get(sql, ...args) {
    checkOpen();
    return db.prepare(sql).get(...args);
  }
  function run(sql, ...args) {
    checkOpen();
    return db.prepare(sql).run(...args);
  }

  const store = {
    archiveDir,
    snapshotsDir,
    stagingDir,

    close() {
      if (closed) return;
      closed = true;
      try { db.close(); } catch {}
    },

    getMessageOwner(messageId) {
      return get("SELECT scope, revision FROM archive_messages WHERE message_id=?", messageId) ?? null;
    },

    claimMessage({ scope, messageId, revision, createdAt }) {
      return transaction(() => {
        const existing = get("SELECT scope FROM archive_messages WHERE message_id=?", messageId);
        if (existing && existing.scope !== scope) return false;
        if (existing) {
          run("UPDATE archive_messages SET revision=? WHERE message_id=?", revision, messageId);
        } else {
          run(
            "INSERT INTO archive_messages (message_id, scope, revision, created_at) VALUES (?,?,?,?)",
            messageId, scope, revision, createdAt
          );
        }
        return true;
      });
    },

    recordIntents({ scope, messageId, revision, createdAt, now, intents }) {
      return transaction(() => {
        const existing = get("SELECT scope FROM archive_messages WHERE message_id=?", messageId);
        if (existing && existing.scope !== scope) return { ok: false, ownerConflict: true, created: 0, createdIds: [] };
        if (existing) {
          run("UPDATE archive_messages SET revision=? WHERE message_id=?", revision, messageId);
        } else {
          run(
            "INSERT INTO archive_messages (message_id, scope, revision, created_at) VALUES (?,?,?,?)",
            messageId, scope, revision, createdAt
          );
        }
        let created = 0;
        const createdIds = [];
        for (const intent of intents) {
          const id = randomUUID();
          const result = run(
            "INSERT OR IGNORE INTO archive_jobs " +
            "(id, scope, message_id, revision, link_index, job_kind, url, display_url, url_hash, state, attempt, created_at, updated_at) " +
            "VALUES (?,?,?,?,?,?,?,?,?,'pending',1,?,?)",
            id, scope, messageId, revision, intent.linkIndex, intent.jobKind,
            intent.url, intent.displayUrl, urlHash(intent.url), now, now
          );
          if (Number(result.changes) > 0) {
            created++;
            createdIds.push(id);
          }
        }
        return { ok: true, created, createdIds };
      });
    },

    resetOrCreateJob({
      scope, messageId, revision, linkIndex, jobKind, url, displayUrl, now, manualArticle = false
    }) {
      return transaction(() => {
        const existingMessage = get("SELECT scope FROM archive_messages WHERE message_id=?", messageId);
        if (existingMessage && existingMessage.scope !== scope) return { ownerConflict: true };
        if (!existingMessage) {
          run(
            "INSERT INTO archive_messages (message_id, scope, revision, created_at) VALUES (?,?,?,?)",
            messageId, scope, revision, now
          );
        } else {
          run("UPDATE archive_messages SET revision=? WHERE message_id=?", revision, messageId);
        }
        const existingJob = get(
          "SELECT * FROM archive_jobs WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
          scope, messageId, revision, linkIndex, jobKind
        );
        if (existingJob) {
          if (existingJob.state === "pending" || existingJob.state === "running") {
            return { created: false, reset: false, job: existingJob };
          }
          run(
            "UPDATE archive_jobs SET state='pending', attempt=attempt+1, manual_article=?, error_code=NULL, " +
            "error_detail=NULL, snapshot_id=NULL, url=?, display_url=?, url_hash=?, started_at=NULL, finished_at=NULL, " +
            "updated_at=? WHERE id=?",
            manualArticle ? 1 : 0, url, displayUrl, urlHash(url), now, existingJob.id
          );
          return { created: false, reset: true, job: get("SELECT * FROM archive_jobs WHERE id=?", existingJob.id) };
        }
        const id = randomUUID();
        run(
          "INSERT INTO archive_jobs " +
          "(id, scope, message_id, revision, link_index, job_kind, url, display_url, url_hash, state, attempt, manual_article, " +
          "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',1,?,?,?)",
          id, scope, messageId, revision, linkIndex, jobKind, url, displayUrl, urlHash(url),
          manualArticle ? 1 : 0, now, now
        );
        return { created: true, reset: false, job: get("SELECT * FROM archive_jobs WHERE id=?", id) };
      });
    },

    enqueueManual(input) {
      return store.resetOrCreateJob({ ...input, manualArticle: true });
    },

    getJobByKey({ scope, messageId, revision, linkIndex, jobKind }) {
      return get(
        "SELECT * FROM archive_jobs WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
        scope, messageId, revision, linkIndex, jobKind
      ) ?? null;
    },

    getJobById(id) {
      if (typeof id !== "string" || !UUID_TEXT.test(id)) return null;
      return get("SELECT * FROM archive_jobs WHERE id=?", id) ?? null;
    },

    listJobsForRevision(scope, messageId, revision) {
      return all(
        "SELECT * FROM archive_jobs WHERE scope=? AND message_id=? AND revision=? ORDER BY link_index, job_kind",
        scope, messageId, revision
      );
    },

    listPublicationsForRevision(scope, messageId, revision) {
      return all(
        "SELECT * FROM archive_publications WHERE scope=? AND message_id=? AND revision=? ORDER BY link_index, job_kind",
        scope, messageId, revision
      );
    },

    getPublicationByKey({ scope, messageId, revision, linkIndex, jobKind }) {
      return get(
        "SELECT * FROM archive_publications WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
        scope, messageId, revision, linkIndex, jobKind
      ) ?? null;
    },

    getPublicationBySnapshot(scope, snapshotId) {
      return get(
        "SELECT * FROM archive_publication_history WHERE scope=? AND snapshot_id=?",
        scope, snapshotId
      ) ?? get(
        "SELECT * FROM archive_publications WHERE scope=? AND snapshot_id=?",
        scope, snapshotId
      ) ?? null;
    },

    listPublicationSnapshotIds() {
      const rows = all(
        "SELECT snapshot_id FROM archive_publications UNION SELECT snapshot_id FROM archive_publication_history"
      );
      return rows.map(row => row.snapshot_id);
    },

    getBookmarkByKey({ scope, messageId, revision, linkIndex, jobKind }) {
      return get(
        "SELECT * FROM archive_bookmarks WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
        scope, messageId, revision, linkIndex, jobKind
      ) ?? null;
    },

    getBookmarkBySnapshot(scope, bookmarkId) {
      return get(
        "SELECT * FROM archive_bookmarks WHERE scope=? AND bookmark_id=?",
        scope, bookmarkId
      ) ?? null;
    },

    publishBookmark({
      attempt, bookmarkId, title, description, siteName, sourceUrl, urlHash, jobId, now
    }) {
      return transaction(() => {
        const job = get("SELECT * FROM archive_jobs WHERE id=?", jobId);
        const expectedAttempt = attempt;
        if (!job || job.state !== "running" || job.attempt !== expectedAttempt) {
          return { ok: false, reason: "job_changed" };
        }
        const existing = get(
          "SELECT * FROM archive_bookmarks WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
          job.scope, job.message_id, job.revision, job.link_index, job.job_kind
        );
        if (existing && existing.attempt > expectedAttempt) return { ok: false, reason: "superseded" };
        run(
          "INSERT INTO archive_bookmarks " +
          "(scope, message_id, revision, link_index, job_kind, attempt, bookmark_id, title, description, site_name, source_url, url_hash, published_at) " +
          "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(scope, message_id, revision, link_index, job_kind) DO UPDATE SET " +
          "attempt=excluded.attempt, bookmark_id=excluded.bookmark_id, title=excluded.title, description=excluded.description, " +
          "site_name=excluded.site_name, source_url=excluded.source_url, url_hash=excluded.url_hash, published_at=excluded.published_at",
          job.scope, job.message_id, job.revision, job.link_index, job.job_kind, expectedAttempt,
          bookmarkId, title, description, siteName, sourceUrl, urlHash, now
        );
        const done = run(
          "UPDATE archive_jobs SET state='done', error_code=NULL, error_detail=NULL, snapshot_id=?, " +
          "url=display_url, finished_at=?, updated_at=? WHERE id=? AND attempt=? AND state='running'",
          bookmarkId, now, now, jobId, expectedAttempt
        );
        if (Number(done.changes) !== 1) throw storeError("ARCHIVE_STORE_CONFLICT");
        return {
          ok: true,
          bookmark: get(
            "SELECT * FROM archive_bookmarks WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
            job.scope, job.message_id, job.revision, job.link_index, job.job_kind
          )
        };
      });
    },

    claimNextJob(now, excludeIds = []) {
      return transaction(() => {
        const excluded = Array.isArray(excludeIds) ? excludeIds.filter(id => typeof id === "string" && id) : [];
        const filter = excluded.length
          ? " AND id NOT IN (" + excluded.map(() => "?").join(",") + ")"
          : "";
        const job = get(
          "SELECT * FROM archive_jobs WHERE state='pending'" + filter + " ORDER BY created_at, rowid LIMIT 1",
          ...excluded
        );
        if (!job) return null;
        const result = run(
          "UPDATE archive_jobs SET state='running', started_at=?, updated_at=? WHERE id=? AND state='pending'",
          now, now, job.id
        );
        if (Number(result.changes) !== 1) return null;
        return { ...job, state: "running", started_at: now, updated_at: now };
      });
    },

    claimJobById(id, now) {
      if (typeof id !== "string" || !UUID_TEXT.test(id)) return null;
      return transaction(() => {
        const job = get("SELECT * FROM archive_jobs WHERE id=? AND state='pending'", id);
        if (!job) return null;
        const result = run(
          "UPDATE archive_jobs SET state='running', started_at=?, updated_at=? WHERE id=? AND state='pending'",
          now, now, id
        );
        if (Number(result.changes) !== 1) return null;
        return { ...job, state: "running", started_at: now, updated_at: now };
      });
    },

    recoverInterrupted(now) {
      return Number(run(
        "UPDATE archive_jobs SET state='pending', started_at=NULL, updated_at=? WHERE state='running'",
        now
      ).changes);
    },

    resetJobPending({ id, attempt, now }) {
      return Number(run(
        "UPDATE archive_jobs SET state='pending', started_at=NULL, updated_at=? " +
        "WHERE id=? AND attempt=? AND state='running'",
        now, id, attempt
      ).changes);
    },

    markJobFailed({ id, attempt, code, detail = null, now }) {
      return Number(run(
        "UPDATE archive_jobs SET state='failed', error_code=?, error_detail=?, snapshot_id=NULL, " +
        "finished_at=?, updated_at=? WHERE id=? AND attempt=? AND state='running'",
        code, detail, now, now, id, attempt
      ).changes);
    },

    markJobStale({ id, attempt, code = "source_changed", detail = null, now }) {
      return Number(run(
        "UPDATE archive_jobs SET state='stale', error_code=?, error_detail=?, snapshot_id=NULL, " +
        "finished_at=?, updated_at=? WHERE id=? AND attempt=? AND state='running'",
        code, detail, now, now, id, attempt
      ).changes);
    },

    markJobUncertain({ id, attempt, code = "classification_uncertain", detail = null, now }) {
      return Number(run(
        "UPDATE archive_jobs SET state='uncertain', error_code=?, error_detail=?, snapshot_id=NULL, " +
        "url=display_url, finished_at=?, updated_at=? WHERE id=? AND attempt=? AND state='running'",
        code, detail, now, now, id, attempt
      ).changes);
    },

    markJobDone({ id, attempt, snapshotId, now }) {
      return Number(run(
        "UPDATE archive_jobs SET state='done', error_code=NULL, error_detail=NULL, snapshot_id=?, " +
        "url=display_url, finished_at=?, updated_at=? WHERE id=? AND attempt=? AND state='running'",
        snapshotId, now, now, id, attempt
      ).changes);
    },

    resetFailedJob({ id, manualArticle, now }) {
      const keepManual = manualArticle === undefined ? null : (manualArticle ? 1 : 0);
      return Number(run(
        "UPDATE archive_jobs SET state='pending', attempt=attempt+1, error_code=NULL, error_detail=NULL, " +
        "snapshot_id=NULL, started_at=NULL, finished_at=NULL, updated_at=?, " +
        "manual_article=COALESCE(?, manual_article) WHERE id=? AND state IN ('failed', 'done')",
        now, keepManual, id
      ).changes) === 1;
    },

    async createStagingDir(jobId, attempt) {
      checkOpen();
      const name = `${jobId}-${attempt}-${randomUUID()}`;
      const directory = path.join(stagingDir, name);
      await mkdir(directory, { mode: 0o700 });
      await enforceDirMode(directory);
      return directory;
    },

    async writeStagingFile(stagingPath, filename, data) {
      if (!STAGING_NAME.test(path.basename(stagingPath)) ||
          path.dirname(path.resolve(stagingPath)) !== path.resolve(stagingDir)) {
        throw storeError("INVALID_STAGING_PATH");
      }
      if (!STAGING_FILE.test(filename)) {
        throw storeError("INVALID_STAGING_FILE");
      }
      await writePrivateFile(path.join(stagingPath, filename), data);
    },

    async openStagingVideoFile(stagingPath) {
      checkOpen();
      if (!STAGING_NAME.test(path.basename(stagingPath)) ||
          path.dirname(path.resolve(stagingPath)) !== path.resolve(stagingDir)) {
        throw storeError("INVALID_STAGING_PATH");
      }
      const filename = path.join(stagingPath, STAGING_VIDEO_PART);
      const handle = await open(filename, "wx", 0o600);
      let closed = false;
      const closeHandle = async () => {
        if (closed) return;
        closed = true;
        try { await handle.close(); } catch {}
      };
      return {
        async write(buffer) {
          if (closed) throw storeError("INVALID_STAGING_FILE");
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
            if (!bytesWritten) throw storeError("ARCHIVE_STORE_CONFLICT");
            offset += bytesWritten;
          }
        },
        async finish() {
          if (closed) throw storeError("INVALID_STAGING_FILE");
          try {
            await handle.sync();
          } finally {
            await closeHandle();
          }
          await enforceFileMode(filename);
        },
        async abort() {
          await closeHandle();
          await rm(filename, { force: true }).catch(() => {});
        }
      };
    },

    async finalizeStagingVideo(stagingPath, sha256) {
      checkOpen();
      if (!STAGING_NAME.test(path.basename(stagingPath)) ||
          path.dirname(path.resolve(stagingPath)) !== path.resolve(stagingDir)) {
        throw storeError("INVALID_STAGING_PATH");
      }
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) {
        throw storeError("INVALID_STAGING_FILE");
      }
      const from = path.join(stagingPath, STAGING_VIDEO_PART);
      const info = await lstat(from).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info?.isFile() || info.isSymbolicLink()) throw storeError("INVALID_STAGING_FILE");
      const filename = sha256 + ".mp4";
      const target = path.join(stagingPath, filename);
      await rename(from, target);
      await enforceFileMode(target);
      return filename;
    },

    async adoptStagingVideo(stagingPath, sourceRelative, sha256) {
      checkOpen();
      if (!STAGING_NAME.test(path.basename(stagingPath)) ||
          path.dirname(path.resolve(stagingPath)) !== path.resolve(stagingDir)) {
        throw storeError("INVALID_STAGING_PATH");
      }
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) {
        throw storeError("INVALID_STAGING_FILE");
      }
      if (typeof sourceRelative !== "string" || !sourceRelative || sourceRelative.includes("\0") ||
          path.isAbsolute(sourceRelative)) {
        throw storeError("INVALID_STAGING_FILE");
      }
      const root = path.resolve(stagingPath);
      const source = path.resolve(root, sourceRelative);
      const relative = path.relative(root, source);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw storeError("INVALID_STAGING_FILE");
      }
      const sourceInfo = await lstat(source).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.size < 1) {
        throw storeError("INVALID_STAGING_FILE");
      }
      const realRoot = await realpath(root);
      const realSource = await realpath(source).catch(() => null);
      if (!realSource || realSource !== path.join(realRoot, relative)) {
        throw storeError("INVALID_STAGING_FILE");
      }
      const filename = sha256 + ".mp4";
      const target = path.join(root, filename);
      if (source !== target) {
        const existing = await lstat(target).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (existing) throw storeError("INVALID_STAGING_FILE");
        await rename(source, target);
      }
      await enforceFileMode(target);
      const entries = await readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === filename) continue;
        await rm(path.join(root, entry.name), { recursive: true, force: true, maxRetries: 3 });
      }
      return filename;
    },

    async removeStagingDir(stagingPath) {
      if (typeof stagingPath !== "string" || !STAGING_NAME.test(path.basename(stagingPath)) ||
          path.dirname(path.resolve(stagingPath)) !== path.resolve(stagingDir)) return;
      await rm(stagingPath, { recursive: true, force: true, maxRetries: 3 });
    },

    async publishStagedSnapshot({
      stagingPath, snapshotId, jobId, attempt, state, title, missingImages, imageCount, publishedAt, now,
      kind = "article", videoMeta = null
    }) {
      checkOpen();
      if (!UUID_TEXT.test(snapshotId) || !STAGING_NAME.test(path.basename(stagingPath)) ||
          path.dirname(path.resolve(stagingPath)) !== path.resolve(stagingDir)) {
        throw storeError("INVALID_SNAPSHOT");
      }
      const snapshotKind = kind === "video" ? "video" : "article";
      const serializedVideoMeta = snapshotKind === "video" && videoMeta && typeof videoMeta === "object"
        ? JSON.stringify(videoMeta) : null;
      const target = path.join(snapshotsDir, snapshotId);
      const existingTarget = await lstat(target).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (existingTarget) throw storeError("INVALID_SNAPSHOT");
      await rename(stagingPath, target);
      try {
        await enforceDirMode(target);
        const result = transaction(() => {
          const job = get("SELECT * FROM archive_jobs WHERE id=?", jobId);
          if (!job || job.state !== "running" || job.attempt !== attempt) return { ok: false, reason: "job_changed" };
          const existing = get(
            "SELECT * FROM archive_publications WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
            job.scope, job.message_id, job.revision, job.link_index, job.job_kind
          );
          if (existing && existing.attempt > attempt) return { ok: false, reason: "superseded" };
          run(
            "INSERT INTO archive_publications " +
            "(scope, message_id, revision, link_index, job_kind, attempt, snapshot_id, state, title, missing_images, image_count, published_at, kind, video_meta) " +
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) " +
            "ON CONFLICT(scope, message_id, revision, link_index, job_kind) DO UPDATE SET " +
            "attempt=excluded.attempt, snapshot_id=excluded.snapshot_id, state=excluded.state, title=excluded.title, " +
            "missing_images=excluded.missing_images, image_count=excluded.image_count, published_at=excluded.published_at, " +
            "kind=excluded.kind, video_meta=excluded.video_meta",
            job.scope, job.message_id, job.revision, job.link_index, job.job_kind, attempt, snapshotId,
            state, title, missingImages, imageCount, publishedAt, snapshotKind, serializedVideoMeta
          );
          run(
            "INSERT OR REPLACE INTO archive_publication_history " +
            "(scope, message_id, revision, link_index, job_kind, attempt, snapshot_id, state, title, missing_images, image_count, published_at, kind, video_meta) " +
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            job.scope, job.message_id, job.revision, job.link_index, job.job_kind, attempt, snapshotId,
            state, title, missingImages, imageCount, publishedAt, snapshotKind, serializedVideoMeta
          );
          const done = run(
            "UPDATE archive_jobs SET state='done', error_code=NULL, error_detail=NULL, snapshot_id=?, " +
            "url=display_url, finished_at=?, updated_at=? WHERE id=? AND attempt=? AND state='running'",
            snapshotId, now, now, jobId, attempt
          );
          if (Number(done.changes) !== 1) throw storeError("ARCHIVE_STORE_CONFLICT");
          return {
            ok: true,
            publication: get(
              "SELECT * FROM archive_publications WHERE scope=? AND message_id=? AND revision=? AND link_index=? AND job_kind=?",
              job.scope, job.message_id, job.revision, job.link_index, job.job_kind
            )
          };
        });
        if (!result.ok) await rm(target, { recursive: true, force: true, maxRetries: 3 });
        return result;
      } catch (error) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        throw error;
      }
    },

    async readSnapshotManifest(snapshotId) {
      if (!UUID_TEXT.test(snapshotId)) return null;
      const directory = path.join(snapshotsDir, snapshotId);
      let info;
      try {
        info = await lstat(directory);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) return null;
      const buffer = await readPrivateFile(path.join(directory, "manifest.json"), MAX_MANIFEST_FILE);
      if (!buffer) return null;
      try {
        return JSON.parse(buffer.toString("utf8"));
      } catch {
        return null;
      }
    },

    async readSnapshotImage(snapshotId, filename) {
      if (!UUID_TEXT.test(snapshotId) || typeof filename !== "string" || !SNAPSHOT_FILE.test(filename)) return null;
      const directory = path.join(snapshotsDir, snapshotId);
      const info = await lstat(directory).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info?.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) return null;
      const buffer = await readPrivateFile(path.join(directory, filename), MAX_IMAGE_FILE);
      if (!buffer) return null;
      const type = rasterImageType(buffer.subarray(0, 32));
      const expected = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[filename.split(".")[1]];
      if (!type || type !== expected) return null;
      if (createHash("sha256").update(buffer).digest("hex") !== filename.split(".")[0]) return null;
      return buffer;
    },

    async statSnapshotVideo(snapshotId, filename) {
      if (!UUID_TEXT.test(snapshotId) || typeof filename !== "string" || !SNAPSHOT_VIDEO_FILE.test(filename)) return null;
      const directory = path.join(snapshotsDir, snapshotId);
      const directoryInfo = await lstat(directory).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!directoryInfo?.isDirectory() || directoryInfo.isSymbolicLink() ||
          await realpath(directory) !== directory) return null;
      const file = path.join(directory, filename);
      const fileInfo = await lstat(file).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!fileInfo?.isFile() || fileInfo.isSymbolicLink()) return null;
      return { size: fileInfo.size };
    },

    async openSnapshotVideoStream(snapshotId, filename, { start, end } = {}) {
      if (!UUID_TEXT.test(snapshotId) || typeof filename !== "string" || !SNAPSHOT_VIDEO_FILE.test(filename)) return null;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return null;
      const directory = path.join(snapshotsDir, snapshotId);
      const directoryInfo = await lstat(directory).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!directoryInfo?.isDirectory() || directoryInfo.isSymbolicLink() ||
          await realpath(directory) !== directory) return null;
      let handle = null;
      try {
        handle = await open(
          path.join(directory, filename),
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
        );
        const info = await handle.stat();
        if (!info.isFile() || info.size < 1 || end >= info.size) {
          await handle.close().catch(() => {});
          return null;
        }
        const stream = handle.createReadStream({ start, end, autoClose: true });
        return { size: info.size, stream };
      } catch {
        await handle?.close().catch(() => {});
        return null;
      }
    },

    async freeDiskBytes() {
      try {
        const stats = await statfs(archiveDir);
        const available = Number(stats.bavail) * Number(stats.bsize);
        return Number.isFinite(available) ? available : null;
      } catch {
        return null;
      }
    },

    async archiveUsageBytes() {
      return await treeBytes(archiveDir);
    },

    async cleanStaging() {
      const entries = await readdir(stagingDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!STAGING_NAME.test(entry.name)) continue;
        const full = path.join(stagingDir, entry.name);
        const info = await lstat(full).catch(() => null);
        if (info?.isDirectory() && !info.isSymbolicLink()) {
          await rm(full, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    },

    async pruneSnapshots(keepIds) {
      const keep = new Set(keepIds);
      const entries = await readdir(snapshotsDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!UUID_TEXT.test(entry.name) || keep.has(entry.name)) continue;
        const full = path.join(snapshotsDir, entry.name);
        const info = await lstat(full).catch(() => null);
        if (info?.isDirectory() && !info.isSymbolicLink()) {
          await rm(full, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    }
  };
  return store;
}
