import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

// 第二轮「相关旧记录」服务端验收：R12 发现旧记录、R14 接受或忽略、R15 旧库升级与账号隔离。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const MIGRATION_0000 = await readFile(new URL('../drizzle/0000_journal.sql', import.meta.url), 'utf8');
const MIGRATION_0001 = await readFile(new URL('../drizzle/0001_related_records.sql', import.meta.url), 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function tempData() {
  return mkdtemp(path.join(tmpdir(), 'journal-related-'));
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
        env: { ...process.env, PORT: '0', JOURNAL_DATA: data },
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

async function post(base, { text = '', category = '', images = [], id = crypto.randomUUID() } = {}) {
  const body = new FormData();
  body.set('id', id);
  body.set('text', text);
  body.set('category', category);
  for (const [name, bytes, type] of images) body.append('images', new Blob([bytes], { type }), name);
  const response = await fetch(base + '/api/messages', { method: 'POST', body });
  return { status: response.status, body: await response.json() };
}

async function getJson(base, route = '/api/messages') {
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  return response.json();
}

async function decide(base, newId, oldId, decision) {
  const response = await fetch(base + '/api/related-records/' + newId + '/' + oldId, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision })
  });
  return { status: response.status, body: await response.json() };
}

function insertMessage(db, { owner = 'local-owner', id = crypto.randomUUID(), text, category, createdAt = new Date().toISOString(), attachments = [], ready = 1 }) {
  db.prepare('INSERT INTO messages (owner_id,id,created_at,text,category,attachments,ready) VALUES (?,?,?,?,?,?,?)')
    .run(owner, id, createdAt, text, category, JSON.stringify(attachments), ready);
  return id;
}

test('R12 跨大类建议：正文近义线索生成一条带理由的建议', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  const old = await post(base, { text: '打牌时寻找输小赢大的牌局。', category: '牌局' });
  assert.equal(old.status, 201, JSON.stringify(old.body));
  assert.equal(old.body.relatedRecord, undefined);

  const fresh = await post(base, { text: '追求收益不对称的机会。', category: '投资' });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  const record = fresh.body.relatedRecord;
  assert.ok(record, '应生成建议');
  assert.equal(record.oldId, old.body.message.id);
  assert.equal(record.newId, fresh.body.message.id);
  assert.equal(record.topic, '输小赢大');
  assert.equal(record.newClue, '收益不对称');
  assert.equal(record.oldClue, '输小赢大');
  assert.equal(record.decision, 'pending');

  const listed = await getJson(base);
  const forNew = listed.relatedRecords.filter(r => r.newId === fresh.body.message.id);
  assert.equal(forNew.length, 1, '同一新消息最多一条建议');
  assert.deepEqual(forNew[0], record);
});

test('R12 多候选仍只有一条建议，且保留最接近的旧记录', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  const first = await post(base, { text: '寻找输小赢大的牌局。', category: '牌局' });
  const second = await post(base, { text: '收益不对称的机会值得做。', category: '投资' });
  const fresh = await post(base, { text: '再谈收益不对称。', category: '决策' });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal(fresh.body.relatedRecord.oldId, second.body.message.id);
  const listed = await getJson(base);
  assert.equal(listed.relatedRecords.filter(r => r.newId === fresh.body.message.id).length, 1);
  assert.ok(first.body.message);
});

test('R12 无关旧记录或仅大类相同：照常保存且不出建议', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  // 同大类、正文无共同线索
  await post(base, { text: '数据库偶尔断开。', category: '日常' });
  const unrelated = await post(base, { text: '整理一下书架。', category: '日常' });
  assert.equal(unrelated.status, 201, JSON.stringify(unrelated.body));
  assert.equal(unrelated.body.relatedRecord, undefined);

  // 有线索但此前没有可匹配的旧记录
  const firstWithClue = await post(base, { text: '收益不对称的机会。', category: '投资' });
  assert.equal(firstWithClue.status, 201);
  assert.equal(firstWithClue.body.relatedRecord, undefined);

  const listed = await getJson(base);
  assert.deepEqual(listed.relatedRecords, []);
});

test('R12 建议生成失败时主保存仍成功', { timeout: 20000 }, async t => {
  const data = await tempData();
  // 模拟 related_records 生成失败：把库标成已升级，但不建相关表。
  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  db.exec(MIGRATION_0000);
  db.exec('PRAGMA user_version = 2');
  db.close();

  const server = withServer(t, data);
  const { base } = await server.start();
  const saved = await post(base, { text: '追求收益不对称的机会。', category: '投资' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal(saved.body.message.text, '追求收益不对称的机会。');
  assert.equal(saved.body.relatedRecord, undefined);

  const listed = await getJson(base);
  assert.deepEqual(listed.relatedRecords, []);
  assert.equal(listed.messages.length, 1);
});

test('R14 接受后两端可查、刷新与重启持久，重复提交只有一条关系', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const first = await server.start();

  const old = await post(first.base, { text: '寻找输小赢大的牌局。', category: '牌局' });
  const fresh = await post(first.base, { text: '收益不对称的机会。', category: '投资' });
  const { newId, oldId } = fresh.body.relatedRecord;

  const accepted = await decide(first.base, newId, oldId, 'accepted');
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.relatedRecord.decision, 'accepted');

  const again = await decide(first.base, newId, oldId, 'accepted');
  assert.equal(again.status, 200);
  assert.equal(again.body.relatedRecord.decision, 'accepted');

  let listed = await getJson(first.base);
  let records = listed.relatedRecords.filter(r => r.newId === newId);
  assert.equal(records.length, 1);
  assert.equal(records[0].decision, 'accepted');

  // 服务重启后仍可查看
  await first.stop();
  const second = await server.start();
  listed = await getJson(second.base);
  records = listed.relatedRecords.filter(r => r.newId === newId);
  assert.equal(records.length, 1);
  assert.equal(records[0].decision, 'accepted');
  assert.equal(records[0].oldId, oldId);
  assert.ok(listed.messages.some(m => m.id === newId));
  assert.ok(listed.messages.some(m => m.id === oldId));
});

test('R14 忽略后不再推荐，原消息保留', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const first = await server.start();

  const old = await post(first.base, { text: '寻找输小赢大的牌局。', category: '牌局' });
  const fresh = await post(first.base, { text: '收益不对称的机会。', category: '投资' });
  const { newId, oldId } = fresh.body.relatedRecord;

  const ignored = await decide(first.base, newId, oldId, 'ignored');
  assert.equal(ignored.status, 200, JSON.stringify(ignored.body));
  assert.equal(ignored.body.relatedRecord.decision, 'ignored');

  let listed = await getJson(first.base);
  assert.equal(listed.relatedRecords.filter(r => r.newId === newId).length, 0);
  assert.ok(listed.messages.some(m => m.id === newId));
  assert.ok(listed.messages.some(m => m.id === oldId));

  await first.stop();
  const second = await server.start();
  listed = await getJson(second.base);
  assert.equal(listed.relatedRecords.filter(r => r.newId === newId).length, 0);
  assert.ok(listed.messages.some(m => m.id === newId));
});

test('R14 并发决定读回首次决定', { timeout: 20000 }, async t => {
  const data = await tempData();
  const server = withServer(t, data);
  const { base } = await server.start();

  await post(base, { text: '寻找输小赢大的牌局。', category: '牌局' });
  const fresh = await post(base, { text: '收益不对称的机会。', category: '投资' });
  const { newId, oldId } = fresh.body.relatedRecord;

  const [a, b] = await Promise.all([
    decide(base, newId, oldId, 'accepted'),
    decide(base, newId, oldId, 'ignored')
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(a.body.relatedRecord.decision, b.body.relatedRecord.decision);
  assert.ok(['accepted', 'ignored'].includes(a.body.relatedRecord.decision));

  const listed = await getJson(base);
  const records = listed.relatedRecords.filter(r => r.newId === newId);
  assert.equal(records.length, 1);
  assert.equal(records[0].decision, a.body.relatedRecord.decision);
});

test('R15 旧库升级：旧消息与原图可读，旧消息可成为候选', { timeout: 25000 }, async t => {
  const data = await tempData();
  const oldId = crypto.randomUUID();
  const key = sha256('local-owner') + '/' + sha256(png);
  const createdAt = '2026-11-20T08:00:00.000Z';

  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  db.exec(MIGRATION_0000);
  db.exec('PRAGMA user_version = 1');
  db.prepare('INSERT INTO messages (owner_id,id,created_at,text,category,attachments,ready) VALUES (?,?,?,?,?,?,?)')
    .run('local-owner', oldId, createdAt, '打牌寻找输小赢大的牌局。', '牌局',
      JSON.stringify([{ name: '旧图.png', type: 'image/png', size: png.length, key }]), 1);
  db.close();
  await mkdir(path.join(data, 'images', path.dirname(key)), { recursive: true });
  await writeFile(path.join(data, 'images', key), png);

  const server = withServer(t, data);
  const { base } = await server.start();

  const listed = await getJson(base);
  const restored = listed.messages.find(m => m.id === oldId);
  assert.ok(restored, '旧消息升级后可读');
  assert.equal(restored.text, '打牌寻找输小赢大的牌局。');
  assert.equal(restored.category, '牌局');
  assert.equal(restored.images[0].name, '旧图.png');

  const image = await fetch(base + restored.images[0].url);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  const fresh = await post(base, { text: '追求收益不对称的机会。', category: '投资' });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal(fresh.body.relatedRecord.oldId, oldId, '旧消息可作为候选');
});

test('R15 账号隔离：他账号记录不进入候选或已接受关系，也无法用其 ID 建立或修改关系', { timeout: 25000 }, async t => {
  const data = await tempData();
  const otherNew = crypto.randomUUID();
  const otherOld = crypto.randomUUID();
  const localOld = crypto.randomUUID();

  const db = new DatabaseSync(path.join(data, 'journal.sqlite'));
  db.exec(MIGRATION_0000);
  db.exec(MIGRATION_0001);
  db.exec('PRAGMA user_version = 2');
  const insert = db.prepare('INSERT INTO messages (owner_id,id,created_at,text,category,attachments,ready) VALUES (?,?,?,?,?,?,?)');
  insert.run('other-owner', otherOld, '2026-11-20T08:00:00.000Z', '寻找输小赢大的牌局。', '牌局', '[]', 1);
  insert.run('other-owner', otherNew, '2026-11-21T08:00:00.000Z', '收益不对称的机会。', '投资', '[]', 1);
  insert.run('local-owner', localOld, '2026-11-22T08:00:00.000Z', '输小赢大也值得留意。', '牌局', '[]', 1);
  db.prepare('INSERT INTO related_records (owner_id,new_id,old_id,topic,new_clue,old_clue,decision) VALUES (?,?,?,?,?,?,?)')
    .run('other-owner', otherNew, otherOld, '输小赢大', '收益不对称', '输小赢大', 'accepted');
  db.close();

  const server = withServer(t, data);
  const { base } = await server.start();

  const listed = await getJson(base);
  assert.deepEqual(listed.messages.map(m => m.id), [localOld], '只读取本账号消息');
  assert.equal(listed.relatedRecords.filter(r => r.newId === otherNew).length, 0, '他账号已接受关系不可见');

  const fresh = await post(base, { text: '追求收益不对称的机会。', category: '投资' });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal(fresh.body.relatedRecord.oldId, localOld, '候选只来自本账号');

  // 用他账号的消息 ID 尝试建立或修改关系
  const crossDecide = await decide(base, otherNew, otherOld, 'accepted');
  assert.equal(crossDecide.status, 404, JSON.stringify(crossDecide.body));
  const crossNew = await decide(base, fresh.body.message.id, otherOld, 'accepted');
  assert.equal(crossNew.status, 404, JSON.stringify(crossNew.body));

  // 停服后核对数据库：他账号关系保持原决定，未新增本账号的跨账号关系
  const check = new DatabaseSync(path.join(data, 'journal.sqlite'));
  try {
    const other = check.prepare('SELECT decision FROM related_records WHERE owner_id=? AND new_id=?').get('other-owner', otherNew);
    assert.equal(other.decision, 'accepted');
    const cross = check.prepare('SELECT COUNT(*) AS n FROM related_records WHERE owner_id=? AND (old_id=? OR old_id=?)').get('local-owner', otherOld, otherOld);
    assert.equal(cross.n, 0);
    const local = check.prepare('SELECT old_id,decision FROM related_records WHERE owner_id=? AND new_id=?').get('local-owner', fresh.body.message.id);
    assert.equal(local.old_id, localOld);
    assert.equal(local.decision, 'pending');
  } finally {
    check.close();
  }
});
