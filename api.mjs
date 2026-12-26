import { rankMessages } from './search.mjs';
import { sqlJournal } from './sql-journal.mjs';
import {
  imageBatchError, MAX_IMAGES, MAX_IMAGE_REQUEST_OVERHEAD, MAX_TOTAL_IMAGE_SIZE, rasterImageType, sha256
} from './images.mjs';

const MIB = 1024 * 1024;
const MAX_REQUEST = 20 * MIB;
const MAX_IMAGE_REQUEST = MAX_TOTAL_IMAGE_SIZE + MAX_IMAGE_REQUEST_OVERHEAD;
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
  const imagesTooLarge = () => new InvalidRequest(413, '单条消息中的图片总大小请控制在 80 MiB 以内。');
  const declared = Number(request.headers.get('content-length'));
  // Only image-bearing messages may exceed the unchanged 20 MiB text limit,
  // and their multipart overhead stays within a fixed 512 KiB allowance.
  if (Number.isFinite(declared) && declared > MAX_IMAGE_REQUEST) throw imagesTooLarge();
  let received = 0;
  const body = request.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > MAX_IMAGE_REQUEST) throw imagesTooLarge();
      controller.enqueue(chunk);
    }
  }));
  let form;
  try {
    form = await new Response(body, { headers: { 'content-type': type } }).formData();
  } catch {
    if (received > MAX_IMAGE_REQUEST) throw imagesTooLarge();
    throw new InvalidRequest(400, '未能读取这条消息，请重新发送。');
  }
  if (form.getAll('images').length === 0 &&
      (received > MAX_REQUEST || (Number.isFinite(declared) && declared > MAX_REQUEST))) {
    throw tooLarge();
  }
  return form;
}

function field(form, key) {
  const value = form.get(key) ?? '';
  if (typeof value !== 'string') throw new InvalidRequest(400, '消息字段格式有误。');
  return value;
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
  if (files.length > MAX_IMAGES) throw new InvalidRequest(413, '每条消息最多可附 6 张图片。');
  if (!files.length) return [];
  const batchError = imageBatchError(files.map(file => typeof file === 'string' ? 0 : file.size));
  if (batchError === 'too_many') throw new InvalidRequest(413, '每条消息最多可附 6 张图片。');
  if (batchError === 'empty') throw new InvalidRequest(400, '图片为空。');
  if (batchError === 'too_large') throw new InvalidRequest(413, '每张图片上限为 20 MiB。');
  if (batchError === 'total_too_large') throw new InvalidRequest(413, '每条消息的图片总大小上限为 80 MiB。');
  const prefix = await sha256(new TextEncoder().encode(owner));
  const attachments = [];
  for (const file of files) {
    const type = rasterImageType(new Uint8Array(await file.slice(0, 32).arrayBuffer()));
    if (!type) throw new InvalidRequest(415, '支持 PNG、JPEG、GIF 和 WebP 图片。');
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
    ...(row.chapter_id && { chapterId: row.chapter_id }),
    images: JSON.parse(row.attachments).map((image, i) => ({
      name: image.name, url: '/api/images/' + row.id + '/' + i
    }))
  };
}

async function savedMessage(journal, row, status, archiveResult) {
  const message = publicMessage(row);
  const relatedRecord = await optionalRelatedRecords(() => journal.suggestRelatedRecord(row), null);
  const payload = relatedRecord ? { message, relatedRecord } : { message };
  if (archiveResult && (archiveResult.links > 0 || archiveResult.ok === false)) payload.archive = archiveResult;
  return json(payload, status);
}

async function saveMessage(request, journal, owner, archive) {
  const form = await parseForm(request);
  const id = field(form, 'id').toLowerCase();
  const text = field(form, 'text').replaceAll('\r\n', '\n');
  const category = field(form, 'category').trim() || '随手聊';
  const parentId = field(form, 'parentId').toLowerCase() || null;
  const chapterId = field(form, 'chapterId').toLowerCase() || null;
  const images = form.getAll('images');
  if (!UUID.test(id)) throw new InvalidRequest(400, '消息标识无效，请重新打开输入框。');
  if (parentId && (!UUID.test(parentId) || parentId === id)) {
    throw new InvalidRequest(400, '引用的原消息标识无效。');
  }
  if (form.has('chapterId') && !UUID.test(chapterId ?? '')) throw new InvalidRequest(400, '章节标识无效。');
  if (!text.trim() && !images.length) throw new InvalidRequest(400, '先写点内容或选择一张图片。');
  if (text.length > 100000) throw new InvalidRequest(413, '消息文字超过 10 万字符。');
  if (category.length > 120) throw new InvalidRequest(400, '大类名称最多 120 个字符。');
  if (chapterId && !await journal.hasChapter(chapterId)) throw new InvalidRequest(404, '找不到这个章节。');
  const attachments = await attachmentsFor(images, owner);
  const { row, status, missingChapter } = await journal.saveMessage({ id, text, category, parentId, chapterId, attachments, images });
  if (missingChapter) throw new InvalidRequest(404, '找不到这个章节。');
  if (status === 404) throw new InvalidRequest(404, '找不到可以引用的原消息。');
  if (status === 409) throw new InvalidRequest(409, '这条消息的内容已变化，请作为新消息发送。');
  let archiveResult = null;
  if ((status === 201 || status === 200) && archive && typeof archive.submitMessage === 'function') {
    try {
      archiveResult = await archive.submitMessage({
        scope: owner,
        messageId: row.id,
        message: { id: row.id, text: row.text, category: row.category, createdAt: row.created_at }
      });
    } catch (error) {
      console.error('journal_archive_submit_error', error instanceof Error ? error.name : 'unknown');
      archiveResult = { ok: false, notice: '消息已保存，但后台转存暂时未能排队。' };
    }
  }
  return savedMessage(journal, row, status, archiveResult);
}

async function serveImage(journal, id, position) {
  if (!UUID.test(id) || !/^[0-5]$/.test(position)) throw new InvalidRequest(404, '图片不存在。');
  const image = await journal.getImage(id, Number(position));
  if (!image) throw new InvalidRequest(404, '图片不存在。');
  if (!image.body) throw new InvalidRequest(503, '图片暂时无法读取，请稍后重试。');
  return new Response(image.body, { headers: {
    'content-type': image.attachment.type,
    'content-length': String(image.attachment.size),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff'
  } });
}

function archiveSupported(env) {
  return Boolean(env.ARCHIVE) &&
    typeof env.ARCHIVE.submitMessage === 'function' &&
    typeof env.ARCHIVE.activity === 'function' &&
    typeof env.ARCHIVE.requestArchive === 'function' &&
    typeof env.ARCHIVE.rejudge === 'function' &&
    typeof env.ARCHIVE.retryFailed === 'function' &&
    typeof env.ARCHIVE.getSnapshot === 'function' &&
    typeof env.ARCHIVE.getSnapshotImage === 'function' &&
    typeof env.ARCHIVE.getVideo === 'function';
}

function requireArchive(env) {
  if (!archiveSupported(env)) throw new InvalidRequest(404, '当前模式暂不支持归档。');
}

async function archiveActivity(env, owner, messageId) {
  requireArchive(env);
  if (!UUID.test(messageId)) throw new InvalidRequest(404, '找不到这条消息的归档状态。');
  const result = await env.ARCHIVE.activity({ scope: owner, messageId: messageId.toLowerCase() });
  if (result.status !== 200) {
    throw new InvalidRequest(result.status, result.error || '找不到这条消息的归档状态。');
  }
  return json(result.activity);
}

async function archiveAction(env, owner, operation, payload, messageId) {
  requireArchive(env);
  if (!UUID.test(messageId)) throw new InvalidRequest(404, '找不到这条消息。');
  const result = await env.ARCHIVE[operation]({ scope: owner, messageId: messageId.toLowerCase(), ...payload });
  if (result.status !== 200) {
    throw new InvalidRequest(result.status, result.error || '暂时无法完成请求，请稍后重试。');
  }
  return json(result.activity);
}

function archiveSnapshotHeaders(image) {
  return {
    'content-type': image.type,
    'content-length': String(image.size),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff'
  };
}

function conclusionsSupported(journal) {
  return typeof journal.listConclusions === 'function' &&
    typeof journal.getConclusion === 'function' &&
    typeof journal.saveConclusionRevision === 'function';
}

function requireConclusions(journal) {
  if (!conclusionsSupported(journal)) throw new InvalidRequest(404, '当前模式暂不支持结论。');
}

async function listConclusions(journal) {
  requireConclusions(journal);
  return json({ conclusions: await journal.listConclusions() });
}

async function getConclusion(journal, conclusionId) {
  requireConclusions(journal);
  const conclusion = UUID.test(conclusionId)
    ? await journal.getConclusion(conclusionId.toLowerCase())
    : null;
  if (!conclusion) throw new InvalidRequest(404, '找不到这条结论。');
  return json(conclusion);
}

async function saveConclusionRevision(request, journal, conclusionId) {
  requireConclusions(journal);
  const data = await request.json().catch(() => null);
  const revisionId = typeof data?.revisionId === 'string' ? data.revisionId.toLowerCase() : '';
  const baseVersion = data?.baseVersion;
  const text = typeof data?.text === 'string' ? data.text.replaceAll('\r\n', '\n') : '';
  const rawSources = Array.isArray(data?.sourceIds) ? data.sourceIds : null;
  if (!UUID.test(conclusionId)) throw new InvalidRequest(400, '结论标识无效，请重新打开编辑器。');
  if (!UUID.test(revisionId)) throw new InvalidRequest(400, '修订标识无效，请重新打开编辑器。');
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
    throw new InvalidRequest(400, '基准版本无效，请重新打开编辑器。');
  }
  if (!text.trim()) throw new InvalidRequest(400, '请写下判断。');
  if (text.length > 100000) throw new InvalidRequest(413, '结论文字超过 10 万字符。');
  if (!rawSources?.length) throw new InvalidRequest(400, '请至少选择一条依据。');
  if (rawSources.length > 100) throw new InvalidRequest(400, '一条结论最多引用 100 条依据。');
  const sourceIds = rawSources.map(source => {
    if (typeof source !== 'string' || !UUID.test(source)) {
      throw new InvalidRequest(400, '依据标识无效，请重新选择。');
    }
    return source.toLowerCase();
  });
  if (new Set(sourceIds).size !== sourceIds.length) {
    throw new InvalidRequest(400, '依据不能重复，请重新选择。');
  }
  const { version, status, missingSource } = await journal.saveConclusionRevision({
    conclusionId: conclusionId.toLowerCase(), revisionId, baseVersion, text, sourceIds
  });
  if (status === 400) throw new InvalidRequest(400, '首版修订标识必须与结论标识相同。');
  if (status === 404 && missingSource) throw new InvalidRequest(404, '找不到所选依据中的记录。');
  if (status === 404) throw new InvalidRequest(404, '找不到这条结论。');
  if (status === 409) throw new InvalidRequest(409, '这条结论已有更新，请打开最新版后再修订。');
  return json({ version }, status);
}

async function createCourseEntry(request, journal, courseId) {
  const data = await request.json().catch(() => null);
  const id = typeof data?.id === 'string' ? data.id.toLowerCase() : '';
  const title = typeof data?.title === 'string' ? data.title.trim() : '';
  if (!UUID.test(id)) throw new InvalidRequest(400, '标识无效，请重新打开表单。');
  if (!title || title.length > 120) throw new InvalidRequest(400, '标题须有 1 到 120 个字符。');
  if (courseId && !UUID.test(courseId)) throw new InvalidRequest(404, '找不到这门课程。');
  const entry = await journal.createCourseEntry(id, title, courseId);
  if (!entry || (courseId && entry.course_id !== courseId)) throw new InvalidRequest(404, '找不到这门课程。');
  if (entry.title !== title) throw new InvalidRequest(409, '这份表单已用于保存另一个标题。');
  return json(courseId
    ? { chapter: { id, title, position: entry.position } }
    : { course: { id, title, chapters: [] } });
}

export async function handleApi(request, env) {
  try {
    const owner = request.headers.get('oai-authenticated-user-id');
    if (!owner) return json({ error: '请先登录，再打开自己的记录。' }, 401);
    const journal = env.JOURNAL ?? sqlJournal(env.DB, env.BUCKET, owner);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/api/messages' && request.method === 'POST') {
      await requireAccountScope(request, owner, '当前账号已切换。请切回原账号，再发送这份草稿。');
      return await saveMessage(request, journal, owner, archiveSupported(env) ? env.ARCHIVE : null);
    }
    const activityRoute = pathname.match(/^\/api\/messages\/([^/]+)\/activity$/);
    if (activityRoute && request.method === 'GET') {
      return await archiveActivity(env, owner, activityRoute[1]);
    }
    const retryRoute = pathname.match(/^\/api\/messages\/([^/]+)\/archive\/retry$/);
    if (retryRoute && request.method === 'POST') {
      requireArchive(env);
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      const data = await request.json().catch(() => null);
      const revision = typeof data?.revision === 'string' ? data.revision : '';
      if (!revision) throw new InvalidRequest(400, '缺少原消息版本，请刷新后再试。');
      const hasLinkIndex = data !== null && typeof data === 'object' && Object.hasOwn(data, 'linkIndex');
      if (hasLinkIndex && (!Number.isInteger(data.linkIndex) || data.linkIndex < 0)) {
        throw new InvalidRequest(400, '链接位置无效。');
      }
      const payload = hasLinkIndex ? { revision, linkIndex: data.linkIndex } : { revision };
      return await archiveAction(env, owner, 'retryFailed', payload, retryRoute[1]);
    }
    const rejudgeRoute = pathname.match(/^\/api\/messages\/([^/]+)\/archive\/rejudge$/);
    if (rejudgeRoute && request.method === 'POST') {
      requireArchive(env);
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      const data = await request.json().catch(() => null);
      const revision = typeof data?.revision === 'string' ? data.revision : '';
      if (!revision) throw new InvalidRequest(400, '缺少原消息版本，请刷新后再试。');
      if (!Number.isInteger(data?.linkIndex) || data.linkIndex < 0) {
        throw new InvalidRequest(400, '链接位置无效。');
      }
      return await archiveAction(env, owner, 'rejudge', { revision, linkIndex: data.linkIndex }, rejudgeRoute[1]);
    }
    const archiveRoute = pathname.match(/^\/api\/messages\/([^/]+)\/archive$/);
    if (archiveRoute && request.method === 'POST') {
      requireArchive(env);
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      const data = await request.json().catch(() => null);
      const revision = typeof data?.revision === 'string' ? data.revision : '';
      if (!revision) throw new InvalidRequest(400, '缺少原消息版本，请刷新后再试。');
      if (!Number.isInteger(data?.linkIndex) || data.linkIndex < 0) {
        throw new InvalidRequest(400, '链接位置无效。');
      }
      return await archiveAction(env, owner, 'requestArchive', { revision, linkIndex: data.linkIndex }, archiveRoute[1]);
    }
    const archiveVideoRoute = pathname.match(/^\/api\/archives\/([^/]+)\/video$/);
    if (archiveVideoRoute && (request.method === 'GET' || request.method === 'HEAD')) {
      const head = request.method === 'HEAD';
      const headHeaders = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
      if (!archiveSupported(env)) {
        if (head) return new Response(null, { status: 404, headers: headHeaders });
        throw new InvalidRequest(404, '当前模式暂不支持归档。');
      }
      const snapshotId = archiveVideoRoute[1].toLowerCase();
      if (!UUID.test(snapshotId)) {
        if (head) return new Response(null, { status: 404, headers: headHeaders });
        throw new InvalidRequest(404, '找不到这份服务器副本。');
      }
      const result = await env.ARCHIVE.getVideo({
        scope: owner,
        snapshotId,
        range: request.headers.get('range'),
        method: request.method
      });
      if (result.status === 416) {
        return new Response(null, { status: 416, headers: result.headers });
      }
      if (result.status !== 200 && result.status !== 206) {
        if (head) return new Response(null, { status: result.status, headers: headHeaders });
        throw new InvalidRequest(result.status, result.error || '找不到这份服务器副本。');
      }
      return new Response(head ? null : (result.body ?? null), { status: result.status, headers: result.headers });
    }
    const archiveImageRoute = pathname.match(/^\/api\/archives\/([^/]+)\/images\/([^/]+)$/);
    if (archiveImageRoute && request.method === 'GET') {
      requireArchive(env);
      const snapshotId = archiveImageRoute[1].toLowerCase();
      if (!UUID.test(snapshotId) || !/^\d{1,3}$/.test(archiveImageRoute[2])) {
        throw new InvalidRequest(404, '找不到这张配图。');
      }
      const result = await env.ARCHIVE.getSnapshotImage({
        scope: owner, snapshotId, index: Number(archiveImageRoute[2])
      });
      if (result.status !== 200) throw new InvalidRequest(result.status, result.error || '找不到这张配图。');
      return new Response(result.image.body, { headers: archiveSnapshotHeaders(result.image) });
    }
    const archiveSnapshotRoute = pathname.match(/^\/api\/archives\/([^/]+)$/);
    if (archiveSnapshotRoute && request.method === 'GET') {
      requireArchive(env);
      const snapshotId = archiveSnapshotRoute[1].toLowerCase();
      if (!UUID.test(snapshotId)) throw new InvalidRequest(404, '找不到这份服务器副本。');
      const result = await env.ARCHIVE.getSnapshot({ scope: owner, snapshotId });
      if (result.status !== 200) throw new InvalidRequest(result.status, result.error || '找不到这份服务器副本。');
      return json(result.snapshot);
    }
    const course = pathname.match(/^\/api\/courses\/([^/]+)\/chapters$/);
    if (request.method === 'POST' && (pathname === '/api/courses' || course)) {
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      return await createCourseEntry(request, journal, course?.[1].toLowerCase());
    }
    const revision = pathname.match(/^\/api\/conclusions\/([^/]+)\/revisions$/);
    if (revision && request.method === 'POST') {
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      return await saveConclusionRevision(request, journal, revision[1].toLowerCase());
    }
    const conclusion = pathname.match(/^\/api\/conclusions\/([^/]+)$/);
    if (conclusion && request.method === 'GET') return await getConclusion(journal, conclusion[1]);
    if (pathname === '/api/conclusions' && request.method === 'GET') return await listConclusions(journal);
    const pair = pathname.match(/^\/api\/related-records\/([^/]+)\/([^/]+)$/);
    if (pair && request.method === 'PUT') {
      const [, newId, oldId] = pair;
      if (!UUID.test(newId) || !UUID.test(oldId)) throw new InvalidRequest(404, '找不到这条相关记录。');
      await requireAccountScope(request, owner, '当前账号已切换。请刷新后再操作。');
      const data = await request.json().catch(() => null);
      if (data?.decision !== 'accepted' && data?.decision !== 'ignored') {
        throw new InvalidRequest(400, '请选择接受或忽略。');
      }
      const relatedRecord = await journal.decideRelatedRecord(newId.toLowerCase(), oldId.toLowerCase(), data.decision);
      if (!relatedRecord) throw new InvalidRequest(404, '找不到这条相关记录。');
      return json({ relatedRecord });
    }
    if (request.method === 'GET' && (pathname === '/api/messages' || pathname === '/api/search')) {
      const query = searchParams.get('q')?.trim() || '';
      if (pathname === '/api/search' && !query) return json({ messages: [] });
      if (query.length > 2000) throw new InvalidRequest(400, '搜索文字最多 2000 个字符。');
      const messages = (await journal.listMessages()).map(publicMessage);
      if (pathname === '/api/search') return json({ messages: rankMessages(messages, query) });
      const draftScope = await draftScopeFor(owner);
      const relatedRecords = await optionalRelatedRecords(() => journal.listRelatedRecords(), []);
      return json({
        messages, draftScope, relatedRecords, courses: await journal.listCourses(),
        capabilities: { conclusions: conclusionsSupported(journal), archive: archiveSupported(env) }
      });
    }
    const image = pathname.match(/^\/api\/images\/([^/]+)\/([^/]+)$/);
    if (image && request.method === 'GET') return await serveImage(journal, image[1], image[2]);
    return json({ error: '接口不存在。' }, 404);
  } catch (error) {
    if (error instanceof InvalidRequest) return json({ error: error.message }, error.status);
    console.error('journal_api_error', error instanceof Error ? error.name : 'unknown');
    return json({ error: '暂时无法完成请求，请稍后重试。' }, 503);
  }
}
