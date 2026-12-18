import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { decodeNote, readMessage } from '../vault-format.mjs';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// 第六阶段「Markdown Vault 与 Tailscale 手机入口」本机部分：
// R27 原件与外部编辑、R28 原图/重启/检索、R29 重试与并发、
// R30 课程/续记/关联写入 vault、R31 备份恢复与 SQLite 回归。
// Tailscale Serve 身份与 systemd 生命周期见 vault-tailnet.test.mjs 与服务端脚本。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRof' +
  'Hh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAAB' +
  'AAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
  'base64'
);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function tempDir(prefix) {
  return mkdtemp(path.join(tmpdir(), prefix));
}

function serverFactory(t, dirs) {
  const procs = [];
  t.after(async () => {
    for (const { child } of procs) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(procs.map(proc => proc.closed));
    for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return async function start({ vault, data, extraEnv = {} } = {}) {
    const env = createServiceEnv({
      PORT: '0',
      ...extraEnv,
      ...(vault ? { JOURNAL_VAULT: vault } : {}),
      ...(data ? { JOURNAL_DATA: data } : {})
    });
    const child = spawn(process.execPath, ['local.mjs'], {
      cwd: new URL('../', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe']
    });
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once('close', resolve));
    procs.push({ child, closed });
    let timer;
    const base = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Journal did not start: ' + stderr)), 8000);
      child.once('error', reject);
      lines.on('line', line => {
        const url = line.match(/^Journal ready at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
        if (url) resolve(url);
      });
      closed.then(code => reject(new Error('Journal closed before ready (' + code + '): ' + stderr)));
    }).finally(() => clearTimeout(timer));
    return {
      base,
      stop: async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      }
    };
  };
}

async function post(base, { id = crypto.randomUUID(), text = '', category = '', images = [], parentId, chapterId } = {}) {
  const body = new FormData();
  body.set('id', id);
  body.set('text', text);
  body.set('category', category);
  if (parentId) body.set('parentId', parentId);
  if (chapterId) body.set('chapterId', chapterId);
  for (const [name, bytes, type] of images) body.append('images', new Blob([bytes], { type }), name);
  const response = await fetch(base + '/api/messages', { method: 'POST', body });
  return { status: response.status, body: await response.json() };
}

async function getJson(base, route = '/api/messages') {
  const response = await fetch(base + route);
  assert.equal(response.status, 200, 'GET ' + route);
  return response.json();
}

async function postJson(base, route, payload) {
  const response = await fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  return { status: response.status, body: await response.json() };
}

async function decide(base, newId, oldId, decision) {
  const response = await fetch(base + '/api/related-records/' + newId + '/' + oldId, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision })
  });
  return { status: response.status, body: await response.json() };
}

function splitNote(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  assert.ok(match, 'Markdown 应以 YAML 属性块开头');
  return { properties: match[1], body: source.slice(match[0].length) };
}

async function readNote(vault, folder, id) {
  return readFile(path.join(vault, folder, id + '.md'), 'utf8');
}

// 编辑器改写正文时保留文件开头的属性块与文件名。
async function editBody(vault, folder, id, transform) {
  const filename = path.join(vault, folder, id + '.md');
  const original = await readFile(filename, 'utf8');
  const { properties, body } = splitNote(original);
  const next = transform(body);
  assert.notEqual(next, body, '改写后正文应发生变化');
  await writeFile(filename, '---\n' + properties + '\n---\n' + next, 'utf8');
  return original;
}

test('R27 Markdown 原件：正文、链接、图片与稳定 ID，外部编辑后网页与搜索读到修改', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r27-');
  const start = serverFactory(t, [vault]);
  const first = await start({ vault });
  const id = crypto.randomUUID();
  const text = '第一行：想法开头。\n\n第二行带链接 https://example.com/notes?a=1&b=2#片段\n第三行结尾。';
  const sent = await post(first.base, {
    id, text, category: '学习笔记', images: [['原图 截图.png', png, 'image/png']]
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.id, id);
  assert.equal(sent.body.message.text, text);

  const note = await readNote(vault, 'records', id);
  assert.match(note, /^---\n/);
  const { properties, body } = splitNote(note);
  assert.match(properties, /created_at:/);
  assert.match(properties, /category: "学习笔记"/);
  assert.match(properties, /attachments:/);
  // 附件写在 YAML 属性里；长行会被 yaml 折行转义，按解码后的链接核对。
  const decoded = readMessage(id, decodeNote(note));
  assert.equal(JSON.parse(decoded.attachments)[0].filename, sha256(png) + '.png');
  assert.match(note, /attachments\//);
  assert.equal(body, text, '正文应以 UTF-8 原样保存，换行与链接保持可读');
  assert.ok(note.includes('https://example.com/notes?a=1&b=2#片段'));

  const attachments = await readdir(path.join(vault, 'attachments'));
  assert.deepEqual(attachments, [sha256(png) + '.png']);
  assert.deepEqual(await readFile(path.join(vault, 'attachments', attachments[0])), png);

  // 模拟用 Obsidian 等外部编辑器改写正文，元数据与文件名保持不动。
  const edited = '第一行：想法开头。\n\n第二行带链接 https://example.com/notes?a=1&b=2#片段\n第三行：外部编辑器补充。';
  await editBody(vault, 'records', id, () => edited);

  const listed = await getJson(first.base);
  const message = listed.messages.find(m => m.id === id);
  assert.ok(message);
  assert.equal(message.text, edited);
  assert.equal(message.category, '学习笔记');
  const found = await getJson(first.base, '/api/search?' + new URLSearchParams({ q: '外部编辑器补充' }));
  assert.deepEqual(found.messages.map(m => m.id), [id]);
  const byLink = await getJson(first.base, '/api/search?' + new URLSearchParams({ q: 'example.com/notes' }));
  assert.ok(byLink.messages.some(m => m.id === id), '编辑后仍可按正文链接检索');
  assert.equal((await readNote(vault, 'records', id)).includes('created_at:'), true);
});

test('R28 原图、顺序与重启：字节一致，编辑后检索定位同一 ID 与上下文', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r28-');
  const start = serverFactory(t, [vault]);
  let server = await start({ vault });

  const before = await post(server.base, { text: '前一条：热身记录。', category: '实验' });
  assert.equal(before.status, 201);
  await sleep(5);
  const id = crypto.randomUUID();
  const images = [['一.png', png, 'image/png'], ['二.gif', gif, 'image/gif'], ['三.jpg', jpeg, 'image/jpeg']];
  const sent = await post(server.base, {
    id, text: '带三张图片的记录。\nhttps://example.com/three', category: '实验', images
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  await sleep(5);
  const after = await post(server.base, { text: '后一条：收尾记录。', category: '实验' });
  assert.equal(after.status, 201);

  assert.deepEqual(sent.body.message.images.map(image => image.name), images.map(([name]) => name));
  assert.deepEqual((await readdir(path.join(vault, 'attachments'))).sort(),
    images.map(([, bytes]) => sha256(bytes) + (bytes === png ? '.png' : bytes === gif ? '.gif' : '.jpg')).sort());
  for (const [index, image] of sent.body.message.images.entries()) {
    const response = await fetch(server.base + image.url);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), images[index][1]);
  }

  const edited = '带三张图片的记录（外部修订）。\nhttps://example.com/three';
  await editBody(vault, 'records', id, () => edited);
  await server.stop();
  server = await start({ vault });

  const listed = await getJson(server.base);
  const index = listed.messages.findIndex(m => m.id === id);
  assert.ok(index > 0);
  assert.equal(listed.messages[index].text, edited);
  assert.ok(listed.messages[index - 1].text.includes('前一条'));
  assert.ok(listed.messages[index + 1].text.includes('后一条'));
  for (const [position, image] of listed.messages[index].images.entries()) {
    const response = await fetch(server.base + image.url);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), images[position][1]);
  }
  const byEdited = await getJson(server.base, '/api/search?' + new URLSearchParams({ q: '外部修订' }));
  assert.equal(byEdited.messages[0].id, id);
  const byLink = await getJson(server.base, '/api/search?' + new URLSearchParams({ q: 'example.com/three' }));
  assert.equal(byLink.messages[0].id, id);
});

test('R29 重试与并发：中断无残留，等权重试只有一条，冲突 409，并发互不丢失', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r29-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });
  const id = crypto.randomUUID();
  const text = '重试用的记录。\nhttps://example.com/retry';

  // 让附件写入中断：同名附件位置被一个目录占住，保存失败且不留下记录。
  const target = path.join(vault, 'attachments', sha256(png) + '.png');
  await mkdir(target);
  const failed = await post(server.base, { id, text, category: '重试', images: [['图.png', png, 'image/png']] });
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.deepEqual((await getJson(server.base)).messages, []);
  assert.equal((await fetch(server.base + '/api/images/' + id + '/0')).status, 404);
  await rm(target, { recursive: true, force: true });

  // 成功重试后只有一条完整记录。
  const saved = await post(server.base, { id, text, category: '重试', images: [['图.png', png, 'image/png']] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal((await readdir(path.join(vault, 'records'))).filter(name => name === id + '.md').length, 1);
  const image = await fetch(server.base + saved.body.message.images[0].url);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  // 服务已保存但客户端丢失响应：等价重试返回 200，不重复写入。
  const retry = await post(server.base, { id, text, category: '重试', images: [['图.png', png, 'image/png']] });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.message.id, id);
  assert.equal((await getJson(server.base)).messages.filter(m => m.id === id).length, 1);

  // 同一 ID 换正文视为冲突，原记录保持不变。
  const conflict = await post(server.base, { id, text: '换了正文。', category: '重试' });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal((await getJson(server.base)).messages.find(m => m.id === id).text, text);

  // 同 ID 并发 + 其他并发发送：同 ID 仅一条，其他记录不丢失。
  const concurrentId = crypto.randomUUID();
  const sameId = await Promise.all(Array.from({ length: 4 }, () =>
    post(server.base, { id: concurrentId, text: '并发同 ID。', category: '并发' })));
  assert.deepEqual(sameId.map(r => r.status).sort(), [200, 200, 200, 201]);
  assert.equal((await getJson(server.base)).messages.filter(m => m.id === concurrentId).length, 1);
  const others = await Promise.all(Array.from({ length: 4 }, (_, i) =>
    post(server.base, { text: '并发记录 ' + i, category: '并发' })));
  assert.ok(others.every(r => r.status === 201), JSON.stringify(others.map(r => r.status)));
  const all = (await getJson(server.base)).messages;
  assert.equal(all.filter(m => m.id === id).length, 1);
  for (const [i, other] of others.entries()) {
    assert.equal(all.filter(m => m.id === other.body.message.id).length, 1);
    assert.ok(all.some(m => m.text === '并发记录 ' + i));
  }
  assert.equal((await readdir(path.join(vault, 'attachments'))).length, 1);
});

test('R30 课程、续记与关联：引用写入 Markdown，重启后顺序与两端仍可定位', { timeout: 50000 }, async t => {
  const vault = await tempDir('journal-vault-r30-');
  const start = serverFactory(t, [vault]);
  let server = await start({ vault });

  const course = await postJson(server.base, '/api/courses', { id: crypto.randomUUID(), title: '认知课' });
  assert.equal(course.status, 200, JSON.stringify(course.body));
  const chapter1 = await postJson(server.base, '/api/courses/' + course.body.course.id + '/chapters', {
    id: crypto.randomUUID(), title: '第一章 基础'
  });
  assert.equal(chapter1.status, 200);
  const chapter2 = await postJson(server.base, '/api/courses/' + course.body.course.id + '/chapters', {
    id: crypto.randomUUID(), title: '第二章 进阶'
  });
  assert.equal(chapter2.status, 200);
  assert.deepEqual([chapter1.body.chapter.position, chapter2.body.chapter.position], [1, 2]);

  const old = await post(server.base, { text: '打牌时寻找输小赢大的牌局。', category: '牌局' });
  assert.equal(old.status, 201);
  await sleep(5);
  const note = await post(server.base, {
    text: '追求收益不对称的机会。\nhttps://example.com/asymmetry',
    category: '投资', parentId: old.body.message.id, chapterId: chapter2.body.chapter.id
  });
  assert.equal(note.status, 201, JSON.stringify(note.body));
  const relation = note.body.relatedRecord;
  assert.ok(relation, '新章节笔记应带一条相关建议');
  assert.equal(relation.oldId, old.body.message.id);
  assert.equal(relation.decision, 'pending');

  const chapterNote = splitNote(await readNote(vault, 'chapters', chapter2.body.chapter.id));
  assert.match(chapterNote.properties, new RegExp('course: "\\[\\[courses/' + course.body.course.id + '\\]\\]"'));
  assert.match(chapterNote.properties, /position: 2/);
  const noteSource = splitNote(await readNote(vault, 'records', note.body.message.id));
  assert.match(noteSource.properties, new RegExp('parent: "\\[\\[records/' + old.body.message.id + '\\]\\]"'));
  assert.match(noteSource.properties, new RegExp('chapter: "\\[\\[chapters/' + chapter2.body.chapter.id + '\\]\\]"'));
  assert.match(noteSource.properties, new RegExp('related_candidate: "' + old.body.message.id + '"'));
  assert.equal(noteSource.body, '追求收益不对称的机会。\nhttps://example.com/asymmetry');
  await sleep(5);
  const followUp = await post(server.base, {
    text: '第二章的第二条笔记。', category: '投资', chapterId: chapter2.body.chapter.id
  });
  assert.equal(followUp.status, 201);

  const accepted = await decide(server.base, note.body.message.id, old.body.message.id, 'accepted');
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const acceptedSource = splitNote(await readNote(vault, 'records', note.body.message.id));
  assert.match(acceptedSource.properties, new RegExp('related: "\\[\\[records/' + old.body.message.id + '\\]\\]"'));
  assert.doesNotMatch(acceptedSource.properties, /related_candidate/);
  assert.doesNotMatch(acceptedSource.properties, /related_decision/);
  assert.match(acceptedSource.properties, new RegExp('parent: "\\[\\[records/' + old.body.message.id + '\\]\\]"'));

  await server.stop();
  server = await start({ vault });
  const listed = await getJson(server.base);
  const savedCourse = listed.courses.find(c => c.id === course.body.course.id);
  assert.ok(savedCourse);
  assert.deepEqual(savedCourse.chapters.map(c => c.title), ['第一章 基础', '第二章 进阶']);
  const chapterNotes = listed.messages.filter(m => m.chapterId === chapter2.body.chapter.id);
  assert.deepEqual(chapterNotes.map(m => m.text), ['追求收益不对称的机会。\nhttps://example.com/asymmetry', '第二章的第二条笔记。']);
  const stored = listed.messages.find(m => m.id === note.body.message.id);
  assert.equal(stored.parentId, old.body.message.id);
  assert.equal(stored.chapterId, chapter2.body.chapter.id);
  assert.ok(listed.relatedRecords.some(r => r.newId === note.body.message.id && r.oldId === old.body.message.id && r.decision === 'accepted'));
  assert.ok(listed.messages.some(m => m.id === old.body.message.id && m.text.includes('example.com') === false));
  // 两端仍能定位到原消息及上下文：新记录紧邻其前一条记录。
  const order = listed.messages.map(m => m.id);
  assert.ok(order.indexOf(note.body.message.id) > order.indexOf(old.body.message.id));
});

test('R31 备份与恢复：停服复制整个 vault，独立副本保留正文、原图、ID、续记、章节与关联', { timeout: 50000 }, async t => {
  const vault = await tempDir('journal-vault-r31-');
  const backup = await tempDir('journal-vault-r31-copy-');
  const start = serverFactory(t, [vault, backup]);
  let server = await start({ vault });

  const course = await postJson(server.base, '/api/courses', { id: crypto.randomUUID(), title: '备份课' });
  const chapter = await postJson(server.base, '/api/courses/' + course.body.course.id + '/chapters', {
    id: crypto.randomUUID(), title: '备份章'
  });
  const old = await post(server.base, { text: '打牌时寻找输小赢大的牌局。\nhttps://example.com/bet', category: '牌局' });
  await sleep(5);
  const note = await post(server.base, {
    text: '追求收益不对称的机会。', category: '投资',
    parentId: old.body.message.id, chapterId: chapter.body.chapter.id,
    images: [['备份图.png', png, 'image/png']]
  });
  assert.equal(note.status, 201, JSON.stringify(note.body));
  assert.equal((await decide(server.base, note.body.message.id, old.body.message.id, 'accepted')).status, 200);
  await server.stop();

  await cp(vault, backup, { recursive: true });
  server = await start({ vault: backup });
  const listed = await getJson(server.base);
  const oldStored = listed.messages.find(m => m.id === old.body.message.id);
  const noteStored = listed.messages.find(m => m.id === note.body.message.id);
  assert.equal(oldStored.text, '打牌时寻找输小赢大的牌局。\nhttps://example.com/bet');
  assert.equal(noteStored.text, '追求收益不对称的机会。');
  assert.equal(noteStored.parentId, old.body.message.id);
  assert.equal(noteStored.chapterId, chapter.body.chapter.id);
  assert.deepEqual(noteStored.images.map(i => i.name), ['备份图.png']);
  const image = await fetch(server.base + noteStored.images[0].url);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.deepEqual(listed.courses.find(c => c.id === course.body.course.id).chapters.map(c => c.title), ['备份章']);
  assert.ok(listed.relatedRecords.some(r => r.newId === note.body.message.id && r.oldId === old.body.message.id && r.decision === 'accepted'));
  const backupNote = await readNote(backup, 'records', note.body.message.id);
  const decodedNote = readMessage(note.body.message.id, decodeNote(backupNote));
  assert.equal(JSON.parse(decodedNote.attachments)[0].filename, sha256(png) + '.png');
  assert.match(backupNote, /attachments\//);
  await server.stop();

  // SQLite 默认本机模式回归：同一套接口在 JOURNAL_DATA 下仍可保存并读回原图。
  const data = await tempDir('journal-vault-r31-sqlite-');
  t.after(async () => { await rm(data, { recursive: true, force: true, maxRetries: 5 }); });
  server = await start({ data });
  const legacy = await post(server.base, { text: 'SQLite 模式回归。', category: '本机', images: [['本机.png', png, 'image/png']] });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  await server.stop();
  server = await start({ data });
  const legacyListed = await getJson(server.base);
  assert.ok(legacyListed.messages.some(m => m.id === legacy.body.message.id && m.text === 'SQLite 模式回归。'));
  const legacyImage = await fetch(server.base + legacy.body.message.images[0].url);
  assert.deepEqual(Buffer.from(await legacyImage.arrayBuffer()), png);
});
