import { rankMessages } from './search.mjs';
import { decideRelatedRecord, listRelatedRecords, suggestRelatedRecord } from './related.mjs';

const MIB = 1024 * 1024;
const MAX_REQUEST = 20 * MIB;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class InvalidRequest extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }
  });
}

async function optionalRelatedRecords(operation, fallback) {
  try {
    return await operation();
  } catch (error) {
    console.error('journal_related_records_error', error instanceof Error ? error.name : 'unknown');
    return fallback;
  }
}

async function parseForm(request) {
  const type = request.headers.get('content-type') || '';
  if (!request.body || !/^multipart\/form-data\s*;/i.test(type)) {
    throw new InvalidRequest(415, '请用消息输入框发送文字或图片。');
  }
  const tooLarge = () => new InvalidRequest(413, '单条消息和图片总大小请控制在 20 MiB 以内。');
  if (Number(request.headers.get('content-length')) > MAX_REQUEST) throw tooLarge();
  let received = 0;
  const body = request.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > MAX_REQUEST) throw tooLarge();
      controller.enqueue(chunk);
    }
  }));
  try {
    return await new Response(body, { headers: { 'content-type': type } }).formData();
  } catch {
    if (received > MAX_REQUEST) throw tooLarge();
    throw new InvalidRequest(400, '未能读取这条消息，请重新发送。');
  }
}

function field(form, key) {
  const value = form.get(key) ?? '';
  if (typeof value !== 'string') throw new InvalidRequest(400, '消息字段格式有误。');
  return value;
}

// Use the bytes for the served MIME type; filenames and client-supplied types
// are not reliable. Only inline raster formats are supported.
async function rasterType(file) {
  const h = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  const ascii = (start, end) => String.fromCharCode(...h.subarray(start, end));
  if (h[0] === 0x89 && ascii(1, 4) === 'PNG' && h[4] === 13 &&
      h[5] === 10 && h[6] === 26 && h[7] === 10 && ascii(12, 16) === 'IHDR') return 'image/png';
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(ascii(12, 16))) return 'image/webp';
  throw new InvalidRequest(415, '支持 PNG、JPEG、GIF 和 WebP 图片。');
}

async function sha256(input) {
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

function draftScopeFor(owner) {
  return sha256(new TextEncoder().encode('journal-drafts/' + owner));
}

async function requireAccountScope(request, owner, message) {
  const expectedScope = request.headers.get('x-journal-draft-scope');
  if (expectedScope !== null && expectedScope !== await draftScopeFor(owner)) {
    throw new InvalidRequest(409, message);
  }
}

async function attachmentsFor(files, owner) {
  if (files.length > 6) throw new InvalidRequest(413, '每条消息最多可附 6 张图片。');
  if (!files.length) return [];
  const prefix = await sha256(new TextEncoder().encode(owner));
  const attachments = [];
  for (const file of files) {
    if (typeof file === 'string' || !file.size) throw new InvalidRequest(400, '图片为空。');
    if (file.size > 8 * MIB) throw new InvalidRequest(413, '每张图片上限为 8 MiB。');
    const type = await rasterType(file);
    const hash = await sha256(await file.arrayBuffer());
    attachments.push({ name: file.name.slice(0, 255) || '图片', type, size: file.size, key: prefix + '/' + hash });
  }
  return attachments;
}

function publicMessage(row) {
  return {
    id: row.id,
    text: row.text,
    category: row.category,
    createdAt: row.created_at,
    ...(row.parent_id && { parentId: row.parent_id }),
    images: JSON.parse(row.attachments).map((image, i) => ({
      name: image.name, url: '/api/images/' + row.id + '/' + i
    }))
  };
}

async function savedMessage(env, owner, row, status) {
  const message = publicMessage(row);
  const relatedRecord = await optionalRelatedRecords(() => suggestRelatedRecord(env.DB, owner, row), null);
  return json(relatedRecord ? { message, relatedRecord } : { message }, status);
}

async function saveMessage(request, env, owner) {
  const form = await parseForm(request);
  const id = field(form, 'id').toLowerCase();
  const text = field(form, 'text').replaceAll('\r\n', '\n');
  const category = field(form, 'category').trim() || '随手聊';
  const parentId = field(form, 'parentId').toLowerCase() || null;
  const images = form.getAll('images');
  if (!UUID.test(id)) throw new InvalidRequest(400, '消息标识无效，请重新打开输入框。');
  if (parentId && (!UUID.test(parentId) || parentId === id)) {
    throw new InvalidRequest(400, '引用的原消息标识无效。');
  }
  if (!text.trim() && !images.length) throw new InvalidRequest(400, '先写点内容或选择一张图片。');
  if (text.length > 100000) throw new InvalidRequest(413, '消息文字超过 10 万字符。');
  if (category.length > 120) throw new InvalidRequest(400, '大类名称最多 120 个字符。');
  const attachments = await attachmentsFor(images, owner);
  const manifest = JSON.stringify(attachments);
  // Reserve the exact input before writing blobs. Retries with the same ID
  // resume this row; simultaneous different inputs cannot replace it.
  await env.DB.prepare(
    'INSERT INTO messages (owner_id,id,created_at,text,category,attachments,parent_id) ' +
    'SELECT ?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (' +
    'SELECT 1 FROM messages WHERE owner_id=? AND id=? AND ready=1) ' +
    'ON CONFLICT(owner_id,id) DO NOTHING'
  ).bind(owner, id, new Date().toISOString(), text, category, manifest, parentId, parentId, owner, parentId).run();
  const row = await env.DB.prepare('SELECT * FROM messages WHERE owner_id=? AND id=?')
    .bind(owner, id).first();
  if (!row) throw new InvalidRequest(404, '找不到可以引用的原消息。');
  if (row.text.replaceAll('\r\n', '\n') !== text || row.category !== category ||
      row.attachments !== manifest || row.parent_id !== parentId) {
    throw new InvalidRequest(409, '这条消息的内容已变化，请作为新消息发送。');
  }
  if (row.ready) return savedMessage(env, owner, row, 200);
  for (let i = 0; i < attachments.length; i++) {
    const attachment = attachments[i];
    await env.BUCKET.put(attachment.key, await images[i].arrayBuffer(), {
      httpMetadata: { contentType: attachment.type }
    });
  }
  // Only complete messages enter timelines and search or expose their images.
  await env.DB.prepare('UPDATE messages SET ready=1 WHERE owner_id=? AND id=?')
    .bind(owner, id).run();
  return savedMessage(env, owner, row, 201);
}

async function serveImage(env, owner, id, position) {
  if (!UUID.test(id) || !/^[0-5]$/.test(position)) throw new InvalidRequest(404, '图片不存在。');
  const row = await env.DB.prepare('SELECT attachments FROM messages WHERE owner_id=? AND id=? AND ready=1')
    .bind(owner, id).first();
  const attachment = row && JSON.parse(row.attachments)[Number(position)];
  if (!attachment) throw new InvalidRequest(404, '图片不存在。');
  const object = await env.BUCKET.get(attachment.key);
  if (!object) throw new InvalidRequest(503, '图片暂时无法读取，请稍后重试。');
  return new Response(object.body, { headers: {
    'content-type': attachment.type,
    'content-length': String(attachment.size),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff'
  } });
}

export async function handleApi(request, env) {
  try {
    const owner = request.headers.get('oai-authenticated-user-id');
    if (!owner) return json({ error: '请先登录，再打开自己的记录。' }, 401);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/api/messages' && request.method === 'POST') {
      await requireAccountScope(request, owner, '当前账号已切换。请切回原账号，再发送这份草稿。');
      return await saveMessage(request, env, owner);
    }
    const pair = pathname.match(/^\/api\/related-records\/([^/]+)\/([^/]+)$/);
    if (pair && request.method === 'PUT') {
      const [, newId, oldId] = pair;
      if (!UUID.test(newId) || !UUID.test(oldId)) throw new InvalidRequest(404, '找不到这条相关记录。');
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      const data = await request.json().catch(() => null);
      if (data?.decision !== 'accepted' && data?.decision !== 'ignored') {
        throw new InvalidRequest(400, '请选择接受或忽略。');
      }
      const relatedRecord = await decideRelatedRecord(env.DB, owner, newId.toLowerCase(), oldId.toLowerCase(), data.decision);
      if (!relatedRecord) throw new InvalidRequest(404, '找不到这条相关记录。');
      return json({ relatedRecord });
    }
    if (request.method === 'GET' && (pathname === '/api/messages' || pathname === '/api/search')) {
      const query = searchParams.get('q')?.trim() || '';
      if (pathname === '/api/search' && !query) return json({ messages: [] });
      if (query.length > 2000) throw new InvalidRequest(400, '搜索文字最多 2000 个字符。');
      const rows = await env.DB.prepare(
        'SELECT id,created_at,text,category,attachments,parent_id FROM messages WHERE owner_id=? AND ready=1 ORDER BY created_at,id'
      ).bind(owner).all();
      const messages = rows.results.map(publicMessage);
      if (pathname === '/api/search') return json({ messages: rankMessages(messages, query) });
      const draftScope = await draftScopeFor(owner);
      const relatedRecords = await optionalRelatedRecords(() => listRelatedRecords(env.DB, owner), []);
      return json({ messages, draftScope, relatedRecords });
    }
    const image = pathname.match(/^\/api\/images\/([^/]+)\/([^/]+)$/);
    if (image && request.method === 'GET') return await serveImage(env, owner, image[1], image[2]);
    return json({ error: '接口不存在。' }, 404);
  } catch (error) {
    if (error instanceof InvalidRequest) return json({ error: error.message }, error.status);
    console.error('journal_api_error', error instanceof Error ? error.name : 'unknown');
    return json({ error: '暂时无法完成请求，请稍后重试。' }, 503);
  }
}
