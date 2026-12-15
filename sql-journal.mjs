import { decideRelatedRecord, listRelatedRecords, suggestRelatedRecord } from './related.mjs';

async function saveMessage(db, bucket, owner, { id, text, category, parentId, chapterId, attachments, images }) {
  const manifest = JSON.stringify(attachments);
  // Reserve the exact input before writing blobs. Retries with the same ID
  // resume this row; simultaneous different inputs cannot replace it.
  await db.prepare(
    'INSERT INTO messages (owner_id,id,created_at,text,category,attachments,parent_id,chapter_id) ' +
    'SELECT ?,?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (' +
    'SELECT 1 FROM messages WHERE owner_id=? AND id=? AND ready=1) ' +
    'ON CONFLICT(owner_id,id) DO NOTHING'
  ).bind(owner, id, new Date().toISOString(), text, category, manifest, parentId, chapterId, parentId, owner, parentId).run();
  const row = await db.prepare('SELECT * FROM messages WHERE owner_id=? AND id=?')
    .bind(owner, id).first();
  if (!row) return { status: 404 };
  if (row.text.replaceAll('\r\n', '\n') !== text || row.category !== category ||
      row.attachments !== manifest || row.parent_id !== parentId || row.chapter_id !== chapterId) {
    return { status: 409 };
  }
  if (row.ready) return { row, status: 200 };
  for (let i = 0; i < attachments.length; i++) {
    const attachment = attachments[i];
    await bucket.put(attachment.key, await images[i].arrayBuffer(), {
      httpMetadata: { contentType: attachment.type }
    });
  }
  // Only complete messages enter timelines and search or expose their images.
  await db.prepare('UPDATE messages SET ready=1 WHERE owner_id=? AND id=?')
    .bind(owner, id).run();
  return { row, status: 201 };
}

async function listCourses(db, owner) {
  const { results } = await db.prepare(
    'SELECT c.id, c.title, h.id AS chapter_id, h.title AS chapter_title, h.position FROM courses c ' +
    'LEFT JOIN chapters h ON h.owner_id=c.owner_id AND h.course_id=c.id ' +
    'WHERE c.owner_id=? ORDER BY c.title,c.id,h.position'
  ).bind(owner).all();
  const courses = new Map();
  for (const row of results) {
    if (!courses.has(row.id)) courses.set(row.id, { id: row.id, title: row.title, chapters: [] });
    if (row.chapter_id) courses.get(row.id).chapters.push({
      id: row.chapter_id, title: row.chapter_title, position: row.position
    });
  }
  return [...courses.values()];
}

async function createCourseEntry(db, owner, id, title, courseId) {
  if (courseId) {
    await db.prepare(
      'INSERT INTO chapters (owner_id,id,course_id,title,position) ' +
      'SELECT c.owner_id,?,c.id,?,COALESCE((' +
      'SELECT MAX(position) FROM chapters WHERE owner_id=c.owner_id AND course_id=c.id),0)+1 ' +
      'FROM courses c WHERE c.owner_id=? AND c.id=? ON CONFLICT(owner_id,id) DO NOTHING'
    ).bind(id, title, owner, courseId).run();
  } else {
    await db.prepare('INSERT INTO courses (owner_id,id,title) VALUES (?,?,?) ON CONFLICT(owner_id,id) DO NOTHING')
      .bind(owner, id, title).run();
  }
  return db.prepare(courseId
    ? 'SELECT title,course_id,position FROM chapters WHERE owner_id=? AND id=?'
    : 'SELECT title FROM courses WHERE owner_id=? AND id=?'
  ).bind(owner, id).first();
}

export function sqlJournal(db, bucket, owner) {
  return {
    saveMessage: input => saveMessage(db, bucket, owner, input),
    listCourses: () => listCourses(db, owner),
    createCourseEntry: (id, title, courseId) => createCourseEntry(db, owner, id, title, courseId),
    suggestRelatedRecord: row => suggestRelatedRecord(db, owner, row),
    listRelatedRecords: () => listRelatedRecords(db, owner),
    decideRelatedRecord: (newId, oldId, decision) => decideRelatedRecord(db, owner, newId, oldId, decision),
    hasChapter(chapterId) {
      return db.prepare('SELECT id FROM chapters WHERE owner_id=? AND id=?').bind(owner, chapterId).first();
    },
    async listMessages() {
      const { results } = await db.prepare(
        'SELECT id,created_at,text,category,attachments,parent_id,chapter_id FROM messages WHERE owner_id=? AND ready=1 ORDER BY created_at,id'
      ).bind(owner).all();
      return results;
    },
    async getImage(id, position) {
      const row = await db.prepare('SELECT attachments FROM messages WHERE owner_id=? AND id=? AND ready=1')
        .bind(owner, id).first();
      const attachment = row && JSON.parse(row.attachments)[position];
      if (!attachment) return null;
      const object = await bucket.get(attachment.key);
      return { attachment, body: object?.body };
    }
  };
}
