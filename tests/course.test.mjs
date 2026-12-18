import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// 第四阶段「按课程章节记录与复习」服务端验收：R19/R20 章节与顺序、R22 隔离/升级/重启。
const MIGRATIONS = [
  '0000_journal.sql',
  '0001_related_records.sql',
  '0002_continue_record.sql',
  '0003_course_chapters.sql'
].map(file => [file, null]);
for (const entry of MIGRATIONS) {
  entry[1] = await readFile(new URL('../drizzle/' + entry[0], import.meta.url), 'utf8');
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function tempData() {
  return mkdtemp(path.join(tmpdir(), 'journal-course-'));
}

function withServer(t, data) {
  let child;
  let closed;
  t.after(async () => {
    if (child && (child.exitCode === null && child.signalCode === null)) child.kill();
    if (closed) await closed;
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    async start() {
      child = spawn(process.execPath, ['local.mjs'], {
        cwd: new URL('../', import.meta.url),
        env: createServiceEnv({ PORT: '0', JOURNAL_DATA: data }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const lines = createInterface({ input: child.stdout });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      closed = new Promise(resolve => child.once('close', resolve));
      let timer;
      const base = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Journal did not start: ' + stderr)), 5000);
        child.once('error', reject);
        lines.on('line', line => {
          const url = line.match(/^Journal ready at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
          if (url) resolve(url);
        });
        closed.then(code => reject(new Error('Journal closed before startup (' + code + '): ' + stderr)));
      }).finally(() => clearTimeout(timer));
      return { base, stop: async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; } };
    }
  };
}

async function post(base, { text = '', category = '', images = [], id = crypto.randomUUID(), parentId, chapterId } = {}) {
  const body = new FormData();
  body.set('id', id);
  body.set('text', text);
  body.set('category', category);
  if (parentId !== undefined) body.set('parentId', parentId);
  if (chapterId !== undefined) body.set('chapterId', chapterId);
  for (const [name, bytes, type] of images) body.append('images', new Blob([bytes], { type }), name);
  const response = await fetch(base + '/api/messages', { method: 'POST', body });
  return { status: response.status, body: await response.json() };
}

async function getJson(base, route = '/api/messages') {
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  return response.json();
}

async function createCourse(base, title, id = crypto.randomUUID()) {
  const response = await fetch(base + '/api/courses', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, title })
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return { ...JSON.parse(text).course, requestId: id };
}

async function createChapter(base, courseId, title, id = crypto.randomUUID()) {
  const response = await fetch(base + '/api/courses/' + courseId + '/chapters', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, title })
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function createDatabase(data, { version, messages = [], courses = [], chapters = [] }) {
  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  for (let i = 0; i < version; i++) db.exec(MIGRATIONS[i][1]);
  db.exec('PRAGMA user_version = ' + version);
  const hasChapter = version >= 4;
  for (const m of messages) {
    if (hasChapter) {
      db.prepare('INSERT INTO messages (owner_id,id,created_at,text,category,attachments,ready,chapter_id) VALUES (?,?,?,?,?,?,?,?)')
        .run(m.owner || 'local-owner', m.id || crypto.randomUUID(), m.createdAt || new Date().toISOString(), m.text, m.category || '随手聊', '[]', m.ready ?? 1, m.chapterId || null);
    } else {
      db.prepare('INSERT INTO messages (owner_id,id,created_at,text,category,attachments,ready) VALUES (?,?,?,?,?,?,?)')
        .run(m.owner || 'local-owner', m.id || crypto.randomUUID(), m.createdAt || new Date().toISOString(), m.text, m.category || '随手聊', '[]', m.ready ?? 1);
    }
  }
  for (const c of courses) {
    db.prepare('INSERT INTO courses (owner_id,id,title) VALUES (?,?,?)').run(c.owner || 'local-owner', c.id, c.title);
  }
  for (const c of chapters) {
    db.prepare('INSERT INTO chapters (owner_id,id,course_id,title,position) VALUES (?,?,?,?,?)')
      .run(c.owner || 'local-owner', c.id, c.courseId, c.title, c.position);
  }
  db.close();
}

test('R19/R20 服务端：课程章节顺序、章节笔记进入原有大类且同章按时间排列', { timeout: 25000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  const course = await createCourse(base, '经济学');
  const c1 = await createChapter(base, course.id, '第一章 供需');
  const c2 = await createChapter(base, course.id, '第二章 弹性');
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  assert.equal(c2.status, 200, JSON.stringify(c2.body));
  assert.equal(c1.body.chapter.position, 1);
  assert.equal(c2.body.chapter.position, 2);

  // 先写第二章，再往第一章写多条
  const second = await post(base, { text: '第二章先写。', chapterId: c2.body.chapter.id });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.message.chapterId, c2.body.chapter.id);
  assert.equal(second.body.message.category, '随手聊');
  await sleep(5);
  await post(base, { text: '第一章第一条。', chapterId: c1.body.chapter.id });
  await sleep(5);
  await post(base, { text: '第一章第二条。', chapterId: c1.body.chapter.id });

  const listed = await getJson(base);
  const chapter1 = listed.messages.filter(m => m.chapterId === c1.body.chapter.id);
  assert.deepEqual(chapter1.map(m => m.text), ['第一章第一条。', '第一章第二条。']);
  // 笔记是普通消息，进入原有大类聊天
  assert.ok(listed.messages.filter(m => m.category === '随手聊').some(m => m.text === '第二章先写。'));
  // 复习数据按章节创建顺序
  const stored = listed.courses.find(c => c.id === course.id);
  assert.deepEqual(stored.chapters.map(c => c.title), ['第一章 供需', '第二章 弹性']);
  assert.deepEqual(stored.chapters.map(c => c.position), [1, 2]);
});

test('R22 服务端：无效或跨账号章节被拒绝，课程与消息按账号隔离', { timeout: 25000 }, async t => {
  const data = await tempData();
  const otherCourse = crypto.randomUUID();
  const otherChapter = crypto.randomUUID();
  const otherMessage = crypto.randomUUID();
  createDatabase(data, {
    version: 4,
    courses: [{ owner: 'other-owner', id: otherCourse, title: '别人的课程' }],
    chapters: [{ owner: 'other-owner', id: otherChapter, courseId: otherCourse, title: '别人的章节', position: 1 }],
    messages: [{ owner: 'other-owner', id: otherMessage, text: '别人的笔记。', chapterId: otherChapter }]
  });

  const server = withServer(t, data);
  const { base } = await server.start();

  const course = await createCourse(base, '本地课程');
  const chapter = await createChapter(base, course.id, '本地章节');
  assert.equal(chapter.status, 200);

  const baseline = (await getJson(base)).messages.length;
  for (const [label, chapterId, status] of [
    ['跨账号章节', otherChapter, 404],
    ['缺失章节', crypto.randomUUID(), 404],
    ['无效章节标识', 'not-a-uuid', 400]
  ]) {
    const result = await post(base, { text: label + '笔记。', chapterId, id: crypto.randomUUID() });
    assert.equal(result.status, status, label + ': ' + JSON.stringify(result.body));
    assert.equal((await getJson(base)).messages.length, baseline, label + ' 不应留下半成品');
  }

  const crossCourse = await createChapter(base, otherCourse, '往别人课程加章节');
  assert.equal(crossCourse.status, 404, JSON.stringify(crossCourse.body));
  const missingCourse = await createChapter(base, crypto.randomUUID(), '往不存在课程加章节');
  assert.equal(missingCourse.status, 404, JSON.stringify(missingCourse.body));

  const listed = await getJson(base);
  assert.deepEqual(listed.courses.map(c => c.id), [course.id]);
  assert.equal(listed.messages.some(m => m.id === otherMessage), false);
});

test('R22 服务端：旧库升级后原消息可读，旧客户端照常发送，重启后仍可复习', { timeout: 30000 }, async t => {
  const data = await tempData();
  const oldMessage = crypto.randomUUID();
  createDatabase(data, {
    version: 3,
    messages: [{ id: oldMessage, text: '升级前的旧消息。', category: '笔记', createdAt: '2026-11-10T08:00:00.000Z' }]
  });

  const server = withServer(t, data);
  const first = await server.start();

  let listed = await getJson(first.base);
  const old = listed.messages.find(m => m.id === oldMessage);
  assert.ok(old, '升级后旧消息可读');
  assert.equal(old.text, '升级前的旧消息。');
  assert.equal(old.chapterId, undefined);

  // 旧客户端：不带 chapterId 的普通消息照常发送
  const oldClient = await post(first.base, { text: '旧客户端发送。' });
  assert.equal(oldClient.status, 201, JSON.stringify(oldClient.body));
  assert.equal(oldClient.body.message.chapterId, undefined);

  const course = await createCourse(first.base, '升级后课程');
  const chapter = await createChapter(first.base, course.id, '第一章');
  assert.equal(chapter.status, 200);
  const note = await post(first.base, { text: '升级后的章节笔记。', chapterId: chapter.body.chapter.id });
  assert.equal(note.status, 201, JSON.stringify(note.body));
  assert.equal(note.body.message.chapterId, chapter.body.chapter.id);

  await first.stop();
  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
    assert.equal(db.prepare('SELECT chapter_id FROM messages WHERE owner_id=? AND id=?').get('local-owner', note.body.message.id).chapter_id, chapter.body.chapter.id);
  } finally {
    db.close();
  }

  const second = await server.start();
  listed = await getJson(second.base);
  assert.ok(listed.messages.some(m => m.id === oldMessage));
  const restored = listed.courses.find(c => c.id === course.id);
  assert.ok(restored);
  assert.deepEqual(restored.chapters.map(c => c.id), [chapter.body.chapter.id]);
  assert.equal(listed.messages.find(m => m.id === note.body.message.id).chapterId, chapter.body.chapter.id);
});
