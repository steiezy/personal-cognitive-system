import { createHash } from 'node:crypto';
import { Document, isMap, parseDocument } from 'yaml';
import { MAX_IMAGES } from './images.mjs';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const noteLink = /^\[\[(?:(records|courses|chapters)\/)?([0-9a-f-]+)(?:\.md)?(?:[#|][^\]\r\n]*)?\]\]$/i;
const sourceLink = /^\[\[records\/([0-9a-f-]+)(?:\.md)?(?:[#|][^\]\r\n]*)?\]\]$/i;
const imageLink = /^\[\[attachments\/([0-9a-f]{64})\.(png|jpg|gif|webp)(?:\|[^\]\r\n]*)?\]\]$/;
const extensions = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
};
const types = Object.fromEntries(Object.entries(extensions).map(([type, ext]) => [ext, type]));

export function wikiLink(folder, id) {
  return '[[' + folder + '/' + id + ']]';
}

function linkedId(value, folder) {
  const link = typeof value === 'string' && value.match(noteLink);
  if (!link || (link[1] && link[1].toLowerCase() !== folder) || !UUID.test(link[2])) return null;
  return link[2].toLowerCase();
}

export function decodeNote(source) {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!frontmatter) throw new Error('Missing vault note properties');
  const properties = parseDocument(frontmatter[1]);
  if (properties.errors.length || !isMap(properties.contents)) throw new Error('Invalid vault note properties');
  return { source, properties, body: source.slice(frontmatter[0].length) };
}

export function encodeNote(properties, body = '') {
  const document = properties instanceof Document ? properties : new Document(properties);
  return '---\n' + document.toString({ defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN' }) + '---\n' + body;
}

export function imageHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function vaultAttachment(attachment) {
  const hash = attachment.key.split('/')[1];
  return { name: attachment.name, type: attachment.type, hash, filename: hash + '.' + extensions[attachment.type] };
}

function decodeAttachments(properties) {
  const links = properties.get('attachments')?.items ?? [];
  const names = properties.get('attachment_names')?.items ?? [];
  if (links.length > MAX_IMAGES) throw new Error('A vault record has too many attachments');
  return links.map(({ value }, index) => {
    const link = typeof value === 'string' && value.match(imageLink);
    if (!link) throw new Error('Invalid vault attachment link');
    const [, hash, ext] = link;
    const filename = hash + '.' + ext;
    const name = names[index]?.value;
    return { name: typeof name === 'string' ? name : filename, type: types[ext], hash, filename };
  });
}

export function readMessage(id, note) {
  const { properties, body } = note;
  const category = properties.get('category');
  const createdAt = properties.get('created_at');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Invalid vault record date');
  }
  const row = {
    id,
    created_at: new Date(createdAt).toISOString(),
    text: body.replaceAll('\r\n', '\n'),
    category: typeof category === 'string' && category ? category : '随手聊',
    parent_id: linkedId(properties.get('parent'), 'records'),
    chapter_id: linkedId(properties.get('chapter'), 'chapters'),
    attachments: JSON.stringify(decodeAttachments(properties))
  };
  if (row.parent_id === id) row.parent_id = null;
  return row;
}

export function messageProperties(row, attachments) {
  return {
    created_at: row.created_at,
    category: row.category,
    ...(row.parent_id && { parent: wikiLink('records', row.parent_id) }),
    ...(row.chapter_id && { chapter: wikiLink('chapters', row.chapter_id) }),
    ...(attachments.length && {
      attachments: attachments.map(image => wikiLink('attachments', image.filename)),
      attachment_names: attachments.map(image => image.name)
    })
  };
}

export function readCourse(id, note) {
  const title = note.properties.get('title');
  if (typeof title !== 'string' || !title.trim()) throw new Error('Invalid vault course title');
  return { id, title };
}

export function readChapter(id, note) {
  const { properties } = note;
  const chapter = {
    ...readCourse(id, note),
    course_id: linkedId(properties.get('course'), 'courses'),
    position: properties.get('position')
  };
  if (!chapter.course_id || !Number.isSafeInteger(chapter.position) || chapter.position < 1) {
    throw new Error('Invalid vault chapter properties');
  }
  return chapter;
}

export function readConclusionVersion(revisionId, note) {
  const { properties, body } = note;
  const conclusion = properties.get('conclusion_id');
  const version = properties.get('version');
  const createdAt = properties.get('created_at');
  const sourceNode = properties.get('sources');
  const values = sourceNode == null ? []
    : Array.isArray(sourceNode.items) ? sourceNode.items.map(item => item?.value) : [sourceNode.value];
  if (typeof conclusion !== 'string' || !UUID.test(conclusion)) {
    throw new Error('Invalid vault conclusion id');
  }
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid vault conclusion version');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Invalid vault conclusion date');
  }
  const sourceIds = [];
  for (const value of values) {
    const link = typeof value === 'string' && value.match(sourceLink);
    if (!link || !UUID.test(link[1])) throw new Error('Invalid vault conclusion source');
    const source = link[1].toLowerCase();
    if (!sourceIds.includes(source)) sourceIds.push(source);
  }
  if (!sourceIds.length || sourceIds.length > 100) throw new Error('Invalid vault conclusion sources');
  return {
    conclusionId: conclusion.toLowerCase(),
    revisionId,
    version,
    createdAt: new Date(createdAt).toISOString(),
    text: body.replaceAll('\r\n', '\n'),
    sourceIds
  };
}

export function conclusionVersionProperties({ conclusionId, version, createdAt, sourceIds }) {
  return {
    created_at: createdAt,
    conclusion_id: conclusionId,
    version,
    sources: sourceIds.map(source => wikiLink('records', source))
  };
}

export function readRelation(newId, properties) {
  const related = linkedId(properties.get('related'), 'records');
  const candidate = properties.get('related_candidate');
  const decision = related ? 'accepted' : properties.get('related_decision');
  if (!related && decision === 'accepted') return null;
  const oldId = related ?? candidate;
  if (typeof oldId !== 'string' || !UUID.test(oldId) || oldId.toLowerCase() === newId ||
      !['pending', 'accepted', 'ignored'].includes(decision)) return null;
  const stringProperty = name => typeof properties.get(name) === 'string' ? properties.get(name) : '';
  return {
    newId, oldId: oldId.toLowerCase(), decision,
    topic: stringProperty('related_topic'), newClue: stringProperty('related_new_clue'),
    oldClue: stringProperty('related_old_clue')
  };
}
