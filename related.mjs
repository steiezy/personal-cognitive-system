import { findRelatedRecord, relatedTopics } from './search.mjs';

const selectRecords = `
  SELECT r.new_id AS newId, r.old_id AS oldId, r.topic,
         r.new_clue AS newClue, r.old_clue AS oldClue, r.decision
  FROM related_records r
  JOIN messages newer ON newer.owner_id=r.owner_id AND newer.id=r.new_id AND newer.ready=1
  JOIN messages older ON older.owner_id=r.owner_id AND older.id=r.old_id AND older.ready=1
  WHERE r.owner_id=?
`;

export async function listRelatedRecords(db, owner) {
  return (await db.prepare(selectRecords + " AND r.decision<>'ignored' ORDER BY newer.created_at DESC, r.new_id")
    .bind(owner).all()).results;
}

async function recordFor(db, owner, newId) {
  return await db.prepare(selectRecords + ' AND r.new_id=?').bind(owner, newId).first();
}

export async function suggestRelatedRecord(db, owner, row) {
  const existing = await recordFor(db, owner, row.id);
  if (existing) return existing;
  const topics = relatedTopics(row.text);
  if (!topics.length) return null;

  const { results } = await db.prepare(`
    SELECT older.id, older.text
    FROM messages newer
    JOIN messages older ON older.owner_id=newer.owner_id AND older.ready=1
    WHERE newer.owner_id=? AND newer.id=?
      AND (older.created_at, older.rowid)<(newer.created_at, newer.rowid)
    ORDER BY older.created_at DESC, older.rowid DESC
  `).bind(owner, row.id).all();
  const match = findRelatedRecord(topics, results);
  if (!match) return null;

  await db.prepare(
    'INSERT INTO related_records (owner_id,new_id,old_id,topic,new_clue,old_clue) VALUES (?,?,?,?,?,?) ' +
    'ON CONFLICT(owner_id,new_id) DO NOTHING'
  ).bind(owner, row.id, match.oldId, match.topic, match.newClue, match.oldClue).run();
  return await recordFor(db, owner, row.id);
}

export async function decideRelatedRecord(db, owner, newId, oldId, decision) {
  await db.prepare(
    "UPDATE related_records SET decision=? WHERE owner_id=? AND new_id=? AND old_id=? AND decision='pending'"
  ).bind(decision, owner, newId, oldId).run();
  return await db.prepare(selectRecords + ' AND r.new_id=? AND r.old_id=?')
    .bind(owner, newId, oldId).first();
}
