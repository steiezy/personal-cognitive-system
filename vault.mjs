import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { MAX_IMAGE_SIZE, rasterImageType } from './images.mjs';
import { findRelatedRecord, relatedTopics } from './search.mjs';
import {
  UUID, conclusionVersionProperties, decodeNote, encodeNote, imageHash, messageProperties,
  readChapter, readConclusionVersion, readCourse, readMessage, readRelation, vaultAttachment,
  wikiLink
} from './vault-format.mjs';

const folders = ['records', 'courses', 'chapters', 'conclusions', 'attachments'];
const outboxFolder = 'archive-outbox';

function compare(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function mapConclusionVersion(version) {
  return {
    conclusionId: version.conclusionId,
    revisionId: version.revisionId,
    version: version.version,
    createdAt: version.createdAt,
    text: version.text,
    sourceIds: version.sourceIds
  };
}

function sortedConclusionVersions(versions) {
  return [...versions].sort((a, b) => b.version - a.version ||
    compare(b.createdAt, a.createdAt) || compare(a.revisionId, b.revisionId));
}

function sameConclusionRevision(saved, { conclusionId, baseVersion, text, sourceIds }) {
  return saved.conclusionId === conclusionId && baseVersion === saved.version - 1 &&
    saved.text === text && saved.sourceIds.length === sourceIds.length &&
    saved.sourceIds.every((source, index) => source === sourceIds[index]);
}

async function readRegularFile(filename, limit = Infinity) {
  try {
    if (!(await lstat(filename)).isFile()) throw new Error('Vault entry is not a regular file');
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > limit) throw new Error('Invalid vault file');
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeAtomic(directory, filename, data, publish) {
  const temp = path.join(directory, '.' + randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    return await publish(temp, path.join(directory, filename));
  } finally {
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

// Publish the complete file atomically without replacing an existing entry.
async function publishNew(temp, target) {
  try {
    await link(temp, target);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

function isId(value) {
  return UUID.test(value) && value.toLowerCase() === value;
}

export async function openVault(directory) {
  if (!path.isAbsolute(directory)) throw new Error('JOURNAL_VAULT must be an absolute directory');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);

  async function checkedDirectory(folder) {
    const location = path.join(root, folder);
    if (!(await lstat(location)).isDirectory() || await realpath(location) !== location) {
      throw new Error('Invalid vault directory');
    }
    return location;
  }

  async function outboxDirectory(create) {
    const location = path.join(root, outboxFolder);
    let info = await lstat(location).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) {
      if (!create) return null;
      try {
        await mkdir(location, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      info = await lstat(location).catch(() => null);
    }
    if (!info?.isDirectory() || info.isSymbolicLink() || await realpath(location) !== location) {
      throw new Error('Invalid vault outbox directory');
    }
    try { await chmod(location, 0o700); } catch (error) { if (process.platform !== 'win32') throw error; }
    return location;
  }

  function outboxHash(text, category) {
    return imageHash(Buffer.from(String(text) + '\0' + String(category), 'utf8'));
  }

  async function writeOutboxMarker(id, text, category, createdAt) {
    try {
      const location = await outboxDirectory(true);
      const data = JSON.stringify({ version: 1, messageId: id, textHash: outboxHash(text, category), createdAt });
      return await writeAtomic(location, id + '.json', data, publishNew);
    } catch {
      return false;
    }
  }

  async function removeOutboxMarker(id) {
    if (!isId(id)) return false;
    let location;
    try { location = await outboxDirectory(false); } catch { return false; }
    if (!location) return false;
    const filename = path.join(location, id + '.json');
    let info;
    try { info = await lstat(filename); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (!info.isFile() || info.isSymbolicLink()) return false;
    try {
      await unlink(filename);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  for (const folder of folders) {
    await mkdir(path.join(root, folder), { recursive: true, mode: 0o700 });
    await checkedDirectory(folder);
  }

  // Order mutations in the single local server, including chapter positions.
  let pending = Promise.resolve();
  function mutate(operation) {
    const next = pending.then(operation);
    pending = next.catch(() => {});
    return next;
  }

  async function readNote(location, id) {
    const contents = await readRegularFile(path.join(location, id + '.md'));
    return contents ? decodeNote(new TextDecoder('utf-8', { fatal: true }).decode(contents)) : null;
  }

  async function openNote(folder, id) {
    return isId(id) ? readNote(await checkedDirectory(folder), id) : null;
  }

  async function allNotes(folder, read) {
    const location = await checkedDirectory(folder);
    const names = (await readdir(location)).filter(name => name.endsWith('.md') && isId(name.slice(0, -3)));
    const notes = [];
    for (let start = 0; start < names.length; start += 16) {
      const batch = await Promise.all(names.slice(start, start + 16).map(async name => {
        const id = name.slice(0, -3);
        const note = await readNote(location, id);
        return note ? read(id, note) : null;
      }));
      notes.push(...batch.filter(Boolean));
    }
    return notes;
  }

  async function createNote(folder, id, properties, body) {
    const location = await checkedDirectory(folder);
    return writeAtomic(location, id + '.md', encodeNote(properties, body), publishNew);
  }

  async function lookupRecord(id) {
    const note = await openNote('records', id);
    return note ? readMessage(id, note) : null;
  }

  async function saveAttachment(attachment, image) {
    const location = await checkedDirectory('attachments');
    const target = path.join(location, attachment.filename);
    const existing = await readRegularFile(target, MAX_IMAGE_SIZE);
    if (existing) {
      if (imageHash(existing) !== attachment.hash) throw new Error('Vault attachment integrity check failed');
      return;
    }
    if (!await writeAtomic(location, attachment.filename, Buffer.from(await image.arrayBuffer()), publishNew)) {
      const current = await readRegularFile(target, MAX_IMAGE_SIZE);
      if (!current || imageHash(current) !== attachment.hash) throw new Error('Vault attachment integrity check failed');
    }
  }

  function resultForExisting(saved, row) {
    return saved.text === row.text && saved.category === row.category && saved.parent_id === row.parent_id &&
      saved.chapter_id === row.chapter_id && saved.attachments === row.attachments
      ? { row: saved, status: 200 }
      : { status: 409 };
  }

  async function suggestForNewMessage(row) {
    const topics = relatedTopics(row.text);
    if (!topics.length) return null;
    const candidates = await allNotes('records', readMessage);
    candidates.sort((a, b) => compare(b.created_at, a.created_at) || compare(b.id, a.id));
    return findRelatedRecord(topics, candidates.filter(candidate => candidate.created_at <= row.created_at));
  }

  const vault = {
    rootPath() {
      return root;
    },
    async checkReady() {
      for (const folder of folders) await checkedDirectory(folder);
    },
    async listArchiveOutbox() {
      let location;
      try { location = await outboxDirectory(false); } catch { return []; }
      if (!location) return [];
      const names = await readdir(location).catch(() => []);
      const entries = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!isId(id)) continue;
        const filename = path.join(location, name);
        const info = await lstat(filename).catch(() => null);
        if (!info?.isFile() || info.isSymbolicLink()) continue;
        const contents = await readRegularFile(filename, 4096).catch(() => null);
        if (!contents) continue;
        try {
          const parsed = JSON.parse(contents.toString('utf8'));
          if (parsed?.version !== 1 || parsed.messageId !== id ||
              typeof parsed.textHash !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.textHash) ||
              typeof parsed.createdAt !== 'string') continue;
          entries.push({ messageId: id, textHash: parsed.textHash, createdAt: parsed.createdAt });
        } catch {}
      }
      return entries;
    },
    async consumeArchiveOutbox(id) {
      try { return await removeOutboxMarker(id); } catch { return false; }
    },
    async readRecord(id) {
      if (!isId(id)) return null;
      const location = await checkedDirectory('records');
      const contents = await readRegularFile(path.join(location, id + '.md'));
      if (!contents) return null;
      const note = decodeNote(new TextDecoder('utf-8', { fatal: true }).decode(contents));
      const row = readMessage(id, note);
      // Revision follows the message content and relationships shown to users,
      // not unrelated frontmatter rewrites such as accepting a related record.
      const revision = imageHash(Buffer.from(JSON.stringify({
        id: row.id, created_at: row.created_at, text: row.text, category: row.category,
        parent_id: row.parent_id, chapter_id: row.chapter_id, attachments: JSON.parse(row.attachments)
      }), 'utf8'));
      return { row, revision };
    },
    async listMessages() {
      const rows = await allNotes('records', readMessage);
      return rows.sort((a, b) => compare(a.created_at, b.created_at) || compare(a.id, b.id));
    },
    saveMessage({ id, text, category, parentId, chapterId, attachments, images }) {
      return mutate(async () => {
        const imagePaths = attachments.map(vaultAttachment);
        const row = {
          id, text, category, created_at: new Date().toISOString(),
          parent_id: parentId, chapter_id: chapterId, attachments: JSON.stringify(imagePaths)
        };
        const existing = await lookupRecord(id);
        if (existing) return resultForExisting(existing, row);
        if (parentId && !await lookupRecord(parentId)) return { status: 404 };
        if (chapterId && !await vault.hasChapter(chapterId)) return { status: 404, missingChapter: true };
        const properties = messageProperties(row, imagePaths);
        try {
          const suggested = await suggestForNewMessage(row);
          if (suggested) Object.assign(properties, {
            related_candidate: suggested.oldId, related_decision: 'pending',
            related_topic: suggested.topic, related_new_clue: suggested.newClue,
            related_old_clue: suggested.oldClue
          });
        } catch (error) {
          console.error('journal_related_records_error', error instanceof Error ? error.name : 'unknown');
        }
        for (const [index, attachment] of imagePaths.entries()) {
          await saveAttachment(attachment, images[index]);
        }
        // Persist the archive submission marker before publishing the record.
        // Historical notes and external edits never write this marker.
        const outboxWritten = await writeOutboxMarker(id, text, category, row.created_at);
        try {
          if (!await createNote('records', id, properties, text)) {
            if (outboxWritten) await removeOutboxMarker(id).catch(() => {});
            const saved = await lookupRecord(id);
            if (!saved) throw new Error('Vault record changed during save');
            return resultForExisting(saved, row);
          }
        } catch (error) {
          if (outboxWritten) await removeOutboxMarker(id).catch(() => {});
          throw error;
        }
        return { row, status: 201 };
      });
    },
    async getImage(id, position) {
      const row = await lookupRecord(id);
      const attachment = row && JSON.parse(row.attachments)[position];
      if (!attachment) return null;
      const location = await checkedDirectory('attachments');
      const body = await readRegularFile(path.join(location, attachment.filename), MAX_IMAGE_SIZE);
      if (!body || rasterImageType(body) !== attachment.type || imageHash(body) !== attachment.hash) {
        return { attachment, body: null };
      }
      return { attachment: { ...attachment, size: body.length }, body };
    },
    async hasChapter(id) {
      const note = await openNote('chapters', id);
      return Boolean(note && await openNote('courses', readChapter(id, note).course_id));
    },
    async listCourses() {
      const courses = await allNotes('courses', readCourse);
      courses.sort((a, b) => compare(a.title, b.title) || compare(a.id, b.id));
      const byCourse = new Map(courses.map(course => [course.id, { ...course, chapters: [] }]));
      const chapters = await allNotes('chapters', readChapter);
      chapters.sort((a, b) => a.position - b.position || compare(a.id, b.id));
      for (const { course_id, ...chapter } of chapters) byCourse.get(course_id)?.chapters.push(chapter);
      return [...byCourse.values()];
    },
    createCourseEntry(id, title, courseId) {
      return mutate(async () => {
        if (!courseId) {
          const existing = await openNote('courses', id);
          if (existing) return readCourse(id, existing);
          await createNote('courses', id, { title });
          const note = await openNote('courses', id);
          return note && readCourse(id, note);
        }
        if (!await openNote('courses', courseId)) return null;
        const existing = await openNote('chapters', id);
        if (existing) return readChapter(id, existing);
        const chapters = await allNotes('chapters', readChapter);
        const lastPosition = chapters.reduce((max, chapter) =>
          chapter.course_id === courseId ? Math.max(max, chapter.position) : max, 0);
        if (lastPosition === Number.MAX_SAFE_INTEGER) throw new Error('Vault chapter order is out of range');
        await createNote('chapters', id, {
          title, course: wikiLink('courses', courseId), position: lastPosition + 1
        });
        const note = await openNote('chapters', id);
        return note && readChapter(id, note);
      });
    },
    async suggestRelatedRecord(row) {
      const note = await openNote('records', row.id);
      const record = note && readRelation(row.id, note.properties);
      return record && await lookupRecord(record.oldId) ? record : null;
    },
    async listRelatedRecords() {
      const rows = await allNotes('records', (id, note) => ({
        row: readMessage(id, note), record: readRelation(id, note.properties)
      }));
      const ids = new Set(rows.map(({ row }) => row.id));
      return rows.sort((a, b) => compare(b.row.created_at, a.row.created_at) || compare(a.row.id, b.row.id))
        .flatMap(({ record }) => record && record.decision !== 'ignored' && ids.has(record.oldId) ? [record] : []);
    },
    async listConclusions() {
      const current = new Map();
      for (const version of await allNotes('conclusions', readConclusionVersion)) {
        const saved = current.get(version.conclusionId);
        if (!saved || version.version > saved.version ||
            (version.version === saved.version && compare(version.createdAt, saved.createdAt) > 0)) {
          current.set(version.conclusionId, version);
        }
      }
      return [...current.values()].map(mapConclusionVersion)
        .sort((a, b) => compare(b.createdAt, a.createdAt) || compare(a.conclusionId, b.conclusionId));
    },
    async getConclusion(conclusionId) {
      const versions = (await allNotes('conclusions', readConclusionVersion))
        .filter(version => version.conclusionId === conclusionId);
      return versions.length
        ? { conclusionId, versions: sortedConclusionVersions(versions).map(mapConclusionVersion) }
        : null;
    },
    saveConclusionRevision({ conclusionId, revisionId, baseVersion, text, sourceIds }) {
      return mutate(async () => {
        const stableId = conclusionId.toLowerCase();
        const revision = revisionId.toLowerCase();
        const ordered = sourceIds.map(source => source.toLowerCase());
        const existingRevision = await openNote('conclusions', revision);
        if (existingRevision) {
          const saved = readConclusionVersion(revision, existingRevision);
          return sameConclusionRevision(saved, { conclusionId: stableId, baseVersion, text, sourceIds: ordered })
            ? { version: mapConclusionVersion(saved), status: 200 }
            : { status: 409 };
        }
        const existing = (await allNotes('conclusions', readConclusionVersion))
          .filter(version => version.conclusionId === stableId);
        if (!existing.length) {
          if (baseVersion !== 0) return { status: 404 };
          if (revision !== stableId) return { status: 400 };
        } else {
          const current = Math.max(...existing.map(version => version.version));
          if (baseVersion !== current) return { status: 409 };
        }
        for (const source of ordered) {
          if (!await lookupRecord(source)) return { status: 404, missingSource: true };
        }
        const version = baseVersion + 1;
        if (version > Number.MAX_SAFE_INTEGER) throw new Error('Vault conclusion version is out of range');
        const properties = conclusionVersionProperties({
          conclusionId: stableId, version, createdAt: new Date().toISOString(), sourceIds: ordered
        });
        if (!await createNote('conclusions', revision, properties, text)) {
          const raced = await openNote('conclusions', revision);
          if (!raced) throw new Error('Vault conclusion changed during save');
          const saved = readConclusionVersion(revision, raced);
          return sameConclusionRevision(saved, { conclusionId: stableId, baseVersion, text, sourceIds: ordered })
            ? { version: mapConclusionVersion(saved), status: 200 }
            : { status: 409 };
        }
        const savedNote = await openNote('conclusions', revision);
        if (!savedNote) throw new Error('Vault conclusion changed during save');
        return { version: mapConclusionVersion(readConclusionVersion(revision, savedNote)), status: 201 };
      });
    },
    decideRelatedRecord(newId, oldId, decision) {
      return mutate(async () => {
        const note = await openNote('records', newId);
        const record = note && readRelation(newId, note.properties);
        if (!record || record.oldId !== oldId || !await lookupRecord(oldId)) return null;
        if (record.decision !== 'pending') return record;
        if (decision === 'accepted') {
          note.properties.set('related', wikiLink('records', oldId));
          note.properties.delete('related_candidate');
          note.properties.delete('related_decision');
        } else {
          note.properties.set('related_decision', decision);
        }
        const location = await checkedDirectory('records');
        await writeAtomic(location, newId + '.md', encodeNote(note.properties, note.body), async (temp, target) => {
          const latest = await openNote('records', newId);
          if (latest?.source !== note.source) throw new Error('Vault record changed during relationship update');
          await rename(temp, target);
        });
        return { ...record, decision };
      });
    }
  };
  return vault;
}
