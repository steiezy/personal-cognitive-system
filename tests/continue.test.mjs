import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// 第三阶段「从原话接着记」服务端验收：R17 重试/旧客户端、R18 校验与旧库升级。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const MIGRATION_0000 = await readFile(new URL('../drizzle/0000_journal.sql', import.meta.url), 'utf8');
const MIGRATION_0001 = await readFile(new URL('../drizzle/0001_related_records.sql', import.meta.url), 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function tempData() {
  return mkdtemp(path.join(tmpdir(), 'journal-continue-'));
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

async function post(base, { text = '', category = '', images = [], id = crypto.randomUUID(), parentId } = {}) {
  const body = new FormData();
  body.set('id', id);
  body.set('text', text);
  body.set('category', category);
  if (parentId !== undefined) body.set('parentId', parentId);
  for (const [name, bytes, type] of images) body.append('images', new Blob([bytes], { type }), name);
  const response = await fetch(base + '/api/messages', { method: 'POST', body });
  return { status: response.status, body: await response.json() };
}

async function getJson(base, route = '/api/messages') {
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  return response.json();
}

function createLegacyDatabase(data, { messages = [] } = {}) {
  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  db.exec(MIGRATION_0000);
  db.exec(MIGRATION_0001);
  db.exec('PRAGMA user_version = 2');
  for (const { owner = 'local-owner', id = crypto.randomUUID(), text, category, createdAt = new Date().toISOString(), attachments = [], ready = 1 } of messages) {
    db.prepare('INSERT INTO messages (owner_id,id,created_at,text,category,attachments,ready) VALUES (?,?,?,?,?,?,?)')
      .run(owner, id, createdAt, text, category, JSON.stringify(attachments), ready);
  }
  db.close();
}

test('R18 校验：跨账号、缺失、未完成与自引用均被拒绝且不留半成品', { timeout: 25000 }, async t => {
  const data = await tempData();
  const original = crypto.randomUUID();
  const unready = crypto.randomUUID();
  const otherAccount = crypto.randomUUID();
  createLegacyDatabase(data, {
    messages: [
      { id: original, text: '原始想法：周末去爬山。', category: '笔记', createdAt: '2026-11-20T08:00:00.000Z' },
      { id: unready, text: '未完成的记录。', category: '笔记', createdAt: '2026-11-20T09:00:00.000Z', ready: 0 },
      { owner: 'other-owner', id: otherAccount, text: '别人的记录。', category: '笔记', createdAt: '2026-11-20T10:00:00.000Z' }
    ]
  });

  const server = withServer(t, data);
  const { base } = await server.start();

  const accepted = await post(base, { text: '接着记：带登山杖。', category: '笔记', parentId: original });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.equal(accepted.body.message.parentId, original);
  const baseline = (await getJson(base)).messages.length;

  const rejected = [
    ['跨账号', otherAccount, 404],
    ['缺失', crypto.randomUUID(), 404],
    ['未完成', unready, 404],
    ['自引用', 'SELF', 400],
    ['无效标识', 'not-a-uuid', 400]
  ];
  for (const [label, parentId, status] of rejected) {
    const id = crypto.randomUUID();
    const result = await post(base, { text: label + '续记', category: '笔记', id, parentId: parentId === 'SELF' ? id : parentId });
    assert.equal(result.status, status, label + ': ' + JSON.stringify(result.body));
    const listed = await getJson(base);
    assert.equal(listed.messages.length, baseline, label + ' 不应留下半成品');
    assert.equal(listed.messages.some(m => m.id === id), false, label + ' 不应出现新消息');
  }
});

test('R17 服务端：同一续记重试只有一条且引用正确，改引用返回 409', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  const original = await post(base, { text: '原始想法：整理书桌。', category: '笔记' });
  const id = crypto.randomUUID();
  const first = await post(base, { id, text: '接着记：先清理抽屉。', category: '笔记', parentId: original.body.message.id });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.message.parentId, original.body.message.id);

  const retry = await post(base, { id, text: '接着记：先清理抽屉。', category: '笔记', parentId: original.body.message.id });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.message.id, id);
  assert.equal(retry.body.message.parentId, original.body.message.id);
  assert.equal((await getJson(base)).messages.filter(m => m.id === id).length, 1);

  const changed = await post(base, { id, text: '接着记：先清理抽屉。', category: '笔记', parentId: crypto.randomUUID() });
  assert.equal(changed.status, 409, JSON.stringify(changed.body));
});

test('R17 服务端：旧客户端不带 parentId 仍可正常保存', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  const id = crypto.randomUUID();
  const first = await post(base, { id, text: '旧客户端发送的普通消息。', category: '日常' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.message.parentId, undefined);
  const retry = await post(base, { id, text: '旧客户端发送的普通消息。', category: '日常' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  const listed = await getJson(base);
  assert.equal(listed.messages.filter(m => m.id === id).length, 1);
});

test('R18 旧库升级：旧消息与图片可读并可作为原文，重启后仍能定位', { timeout: 30000 }, async t => {
  const data = await tempData();
  const oldId = crypto.randomUUID();
  const key = sha256('local-owner') + '/' + sha256(png);
  createLegacyDatabase(data, {
    messages: [{
      id: oldId, text: '旧库里的爬山记录。', category: '笔记', createdAt: '2026-11-18T08:00:00.000Z',
      attachments: [{ name: '旧图.png', type: 'image/png', size: png.length, key }]
    }]
  });
  await mkdir(path.join(data, 'images', path.dirname(key)), { recursive: true });
  await writeFile(path.join(data, 'images', key), png);

  const server = withServer(t, data);
  const first = await server.start();

  const upgraded = await getJson(first.base);
  const old = upgraded.messages.find(m => m.id === oldId);
  assert.ok(old, '旧消息升级后可读');
  assert.equal(old.text, '旧库里的爬山记录。');
  assert.equal(old.parentId, undefined);
  const image = await fetch(first.base + old.images[0].url);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  const continuation = await post(first.base, { text: '接着记：下次带相机。', category: '笔记', parentId: oldId });
  assert.equal(continuation.status, 201, JSON.stringify(continuation.body));
  const continuationId = continuation.body.message.id;
  assert.equal(continuation.body.message.parentId, oldId);

  // 停服后核对迁移版本与写入
  await first.stop();
  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  try {
    // 第四阶段新增 0003_course_chapters.sql，升级目标版本随之变为 4。
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
    const row = db.prepare('SELECT parent_id FROM messages WHERE owner_id=? AND id=?').get('local-owner', continuationId);
    assert.equal(row.parent_id, oldId);
  } finally {
    db.close();
  }

  // 重启续记仍能定位原文
  const second = await server.start();
  const restarted = await getJson(second.base);
  const row = restarted.messages.find(m => m.id === continuationId);
  assert.ok(row, '重启后仍可读续记');
  assert.equal(row.parentId, oldId);
  assert.ok(restarted.messages.some(m => m.id === oldId));
});
