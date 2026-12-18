import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { decodeNote, readConclusionVersion } from '../vault-format.mjs';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// 第七阶段「从多条原始记录整理一条结论」服务端验收：
// R34 创建与找回、R35 反向查看、R36 修订与追溯、R37 持久性与重试。
// 浏览器交互见 conclusions.browser.cjs。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);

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

async function post(base, { id = crypto.randomUUID(), text = '', category = '', images = [] } = {}) {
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
  assert.equal(response.status, 200, 'GET ' + route);
  return response.json();
}

async function postJson(base, route, payload) {
  const response = await fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  return { status: response.status, body: await response.json() };
}

function saveConclusion(base, conclusionId, payload) {
  return postJson(base, '/api/conclusions/' + conclusionId + '/revisions', payload);
}

function splitNote(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  assert.ok(match, 'Markdown 应以 YAML 属性块开头');
  return { properties: match[1], body: source.slice(match[0].length) };
}

async function readNote(vault, folder, id) {
  return readFile(path.join(vault, folder, id + '.md'), 'utf8');
}

async function conclusionFiles(vault) {
  return (await readdir(path.join(vault, 'conclusions'))).filter(name => name.endsWith('.md')).sort();
}

test('R34 创建与找回：三条依据保存为不可变 Markdown，列表只返回当前版，详情可恢复', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r34-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const first = await post(server.base, {
    text: '聊天里的第一条依据：单局输赢。', category: '牌局',
    images: [['原图 截图.png', png, 'image/png']]
  });
  const second = await post(server.base, { text: '聊天里的第二条依据：翻牌记录。', category: '牌局' });
  const third = await post(server.base, { text: '搜索补选的第三条依据：复盘笔记。', category: '复盘' });
  assert.deepEqual([first.status, second.status, third.status], [201, 201, 201]);
  assert.equal(first.body.message.images[0].name, '原图 截图.png');

  const conclusionId = crypto.randomUUID();
  const text = '我容易用单局输赢评价决策。';
  const sourceIds = [first.body.message.id, second.body.message.id, third.body.message.id];
  const created = await saveConclusion(server.base, conclusionId, {
    revisionId: conclusionId, baseVersion: 0, text, sourceIds
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const version = created.body.version;
  assert.equal(version.conclusionId, conclusionId);
  assert.equal(version.revisionId, conclusionId, '首版用同一个 UUID 作为两个 ID');
  assert.equal(version.version, 1);
  assert.equal(version.text, text);
  assert.deepEqual(version.sourceIds, sourceIds);
  assert.ok(Number.isFinite(Date.parse(version.createdAt)));

  // Markdown 原件：UTF-8 属性与正文，来源按顺序保存为 records wikilink。
  const raw = await readNote(vault, 'conclusions', conclusionId);
  const { properties, body } = splitNote(raw);
  assert.match(properties, new RegExp('conclusion_id: "' + conclusionId + '"'));
  assert.match(properties, /version: 1/);
  assert.match(properties, /created_at:/);
  assert.match(properties, /sources:/);
  assert.deepEqual(
    [...properties.matchAll(/\[\[records\/([0-9a-f-]+)\]\]/gi)].map(match => match[1]),
    sourceIds
  );
  assert.equal(body, text);
  const parsed = readConclusionVersion(conclusionId, decodeNote(raw));
  assert.deepEqual(parsed, version);

  // 能力标记与列表/详情接口。
  const listed = await getJson(server.base);
  assert.equal(listed.capabilities?.conclusions, true);
  assert.equal('conclusionsEnabled' in listed, false);
  assert.equal('conclusions' in listed, false);
  const list = await getJson(server.base, '/api/conclusions');
  assert.deepEqual(list.conclusions, [version]);
  const detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail, { conclusionId, versions: [version] });
  assert.equal((await fetch(server.base + '/api/conclusions/' + crypto.randomUUID())).status, 404);

  // 带图来源的原图仍按原记录读取，字节一致。
  const stored = listed.messages.find(message => message.id === first.body.message.id);
  const image = await fetch(server.base + stored.images[0].url);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.deepEqual(await conclusionFiles(vault), [conclusionId + '.md']);
});

test('R35 反向查看：同一来源被两条结论引用，无关记录不出现在任一条', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r35-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const shared = await post(server.base, { text: '被两条结论共同引用的记录。', category: '证据' });
  const left = await post(server.base, { text: '第一条结论的补充依据。', category: '证据' });
  const right = await post(server.base, { text: '第二条结论的补充依据。', category: '证据' });
  const unrelated = await post(server.base, { text: '没有被任何结论引用的记录。', category: '证据' });
  for (const saved of [shared, left, right, unrelated]) assert.equal(saved.status, 201);

  const firstId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  const first = await saveConclusion(server.base, firstId, {
    revisionId: firstId, baseVersion: 0, text: '第一条判断。',
    sourceIds: [shared.body.message.id, left.body.message.id]
  });
  const second = await saveConclusion(server.base, secondId, {
    revisionId: secondId, baseVersion: 0, text: '第二条判断。',
    sourceIds: [shared.body.message.id, right.body.message.id]
  });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);

  const { conclusions } = await getJson(server.base, '/api/conclusions');
  assert.equal(conclusions.length, 2);
  const referencingShared = conclusions.filter(conclusion =>
    conclusion.sourceIds.includes(shared.body.message.id));
  assert.deepEqual(referencingShared.map(conclusion => conclusion.text).sort(), ['第一条判断。', '第二条判断。']);
  assert.ok(conclusions.every(conclusion => !conclusion.sourceIds.includes(unrelated.body.message.id)));

  for (const [id, expectedSources] of [
    [firstId, [shared.body.message.id, left.body.message.id]],
    [secondId, [shared.body.message.id, right.body.message.id]]
  ]) {
    const detail = await getJson(server.base, '/api/conclusions/' + id);
    assert.deepEqual(detail.versions[0].sourceIds, expectedSources);
  }
});

test('R36 修订与追溯：新版本替换当前依据，旧版保留原判断与三来源', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r36-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const records = [];
  for (const text of ['依据甲。', '依据乙。', '依据丙。', '第四条反例。']) {
    const saved = await post(server.base, { text, category: '决策' });
    assert.equal(saved.status, 201);
    records.push(saved.body.message.id);
  }
  const [a, b, c, d] = records;

  const conclusionId = crypto.randomUUID();
  const firstText = '最初的判断：只看单局结果。';
  const first = await saveConclusion(server.base, conclusionId, {
    revisionId: conclusionId, baseVersion: 0, text: firstText, sourceIds: [a, b, c]
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const firstRaw = await readNote(vault, 'conclusions', conclusionId);

  const secondRevision = crypto.randomUUID();
  const secondText = '修正后的判断：看长期决策质量。';
  const second = await saveConclusion(server.base, conclusionId, {
    revisionId: secondRevision, baseVersion: 1, text: secondText, sourceIds: [b, c, d]
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.version.version, 2);
  assert.equal(second.body.version.revisionId, secondRevision);

  // 当前列表只含第二版；详情保留两版，版本号倒序。
  const list = await getJson(server.base, '/api/conclusions');
  assert.equal(list.conclusions.length, 1);
  assert.equal(list.conclusions[0].conclusionId, conclusionId);
  assert.equal(list.conclusions[0].version, 2);
  assert.equal(list.conclusions[0].text, secondText);
  assert.deepEqual(list.conclusions[0].sourceIds, [b, c, d]);

  const detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail.versions.map(version => version.version), [2, 1]);
  assert.equal(detail.versions[0].text, secondText);
  assert.deepEqual(detail.versions[0].sourceIds, [b, c, d]);
  assert.equal(detail.versions[1].text, firstText);
  assert.deepEqual(detail.versions[1].sourceIds, [a, b, c]);

  // 旧版文件保持原样，两版各占一份文件。
  assert.equal(await readNote(vault, 'conclusions', conclusionId), firstRaw);
  assert.deepEqual(await conclusionFiles(vault), [conclusionId, secondRevision].sort().map(id => id + '.md'));
  const secondRaw = splitNote(await readNote(vault, 'conclusions', secondRevision));
  assert.match(secondRaw.properties, /version: 2/);
  assert.deepEqual(
    [...secondRaw.properties.matchAll(/\[\[records\/([0-9a-f-]+)\]\]/gi)].map(match => match[1]),
    [b, c, d]
  );
});

test('R37 持久性与重试：重启可读，重试只保存一次，冲突与非法输入被拒绝', { timeout: 60000 }, async t => {
  const vault = await tempDir('journal-vault-r37-');
  const data = await tempDir('journal-vault-r37-sqlite-');
  const start = serverFactory(t, [vault, data]);
  let server = await start({ vault });

  const records = [];
  for (const text of ['重试依据一。', '重试依据二。', '重试依据三。']) {
    const saved = await post(server.base, { text, category: '重试' });
    records.push(saved.body.message.id);
  }
  const [a, b, c] = records;
  const conclusionId = crypto.randomUUID();
  const firstPayload = {
    revisionId: conclusionId, baseVersion: 0,
    text: '第一版判断。', sourceIds: [a, b, c]
  };
  const first = await saveConclusion(server.base, conclusionId, firstPayload);
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const secondRevision = crypto.randomUUID();
  const secondPayload = {
    revisionId: secondRevision, baseVersion: 1,
    text: '第二版判断。', sourceIds: [b, c]
  };
  const second = await saveConclusion(server.base, conclusionId, secondPayload);
  assert.equal(second.status, 201, JSON.stringify(second.body));

  // 已保存请求重放：返回原版本 200，即使已有更新版本；版本数和当前判断不变。
  const replay = await saveConclusion(server.base, conclusionId, firstPayload);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body.version, first.body.version);
  let detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.equal(detail.versions.length, 2);
  let list = await getJson(server.base, '/api/conclusions');
  assert.equal(list.conclusions[0].version, 2);
  assert.equal(list.conclusions[0].text, '第二版判断。');

  // 基准版本过期返回 409，且不新增版本。
  const stale = await saveConclusion(server.base, conclusionId, {
    revisionId: crypto.randomUUID(), baseVersion: 1,
    text: '基于旧版的修订。', sourceIds: [a, b]
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));

  // 同一 revisionId 携带不同正文或来源返回 409。
  const changedText = await saveConclusion(server.base, conclusionId, {
    ...secondPayload, text: '同一修订号的另一段正文。'
  });
  assert.equal(changedText.status, 409, JSON.stringify(changedText.body));
  const changedSources = await saveConclusion(server.base, conclusionId, {
    ...secondPayload, sourceIds: [c, b]
  });
  assert.equal(changedSources.status, 409, JSON.stringify(changedSources.body));

  // 引用不存在的记录返回 404，不留下新版本。
  const missing = await saveConclusion(server.base, conclusionId, {
    revisionId: crypto.randomUUID(), baseVersion: 2,
    text: '引用已不存在的记录。', sourceIds: [crypto.randomUUID()]
  });
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
  detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.equal(detail.versions.length, 2);

  // 非法输入返回 400。
  const invalid = [
    { ...secondPayload, revisionId: 'not-a-uuid', baseVersion: 2, text: '新判断。' },
    { revisionId: crypto.randomUUID(), baseVersion: -1, text: '新判断。', sourceIds: [a] },
    { revisionId: crypto.randomUUID(), baseVersion: 2, text: '   ', sourceIds: [a] },
    { revisionId: crypto.randomUUID(), baseVersion: 2, text: '新判断。', sourceIds: [] },
    { revisionId: crypto.randomUUID(), baseVersion: 2, text: '新判断。', sourceIds: [a, a] },
    { revisionId: crypto.randomUUID(), baseVersion: 2, text: '新判断。', sourceIds: ['bad'] },
    { revisionId: crypto.randomUUID(), baseVersion: 2, text: '新判断。',
      sourceIds: Array.from({ length: 101 }, (_, index) => index % 2 ? a : b) }
  ];
  for (const payload of invalid) {
    const response = await saveConclusion(server.base, conclusionId, payload);
    assert.equal(response.status, 400, JSON.stringify(payload) + ' -> ' + JSON.stringify(response.body));
  }
  const malformed = await fetch(server.base + '/api/conclusions/' + conclusionId + '/revisions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json'
  });
  assert.equal(malformed.status, 400);
  const unknown = await saveConclusion(server.base, crypto.randomUUID(), {
    revisionId: crypto.randomUUID(), baseVersion: 1, text: '找不到的结论。', sourceIds: [a]
  });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));

  // 重启后当前版与历史版仍可读。
  await server.stop();
  server = await start({ vault });
  detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail.versions.map(version => version.version), [2, 1]);
  assert.equal(detail.versions[1].text, '第一版判断。');
  assert.deepEqual(detail.versions[1].sourceIds, [a, b, c]);
  list = await getJson(server.base, '/api/conclusions');
  assert.equal(list.conclusions[0].text, '第二版判断。');
  assert.deepEqual(list.conclusions[0].sourceIds, [b, c]);

  // SQLite 模式：能力为 false，结论接口均为 404，原有记录仍可读。
  await server.stop();
  server = await start({ data });
  const legacy = await post(server.base, { text: 'SQLite 模式的原有记录。', category: '本机' });
  assert.equal(legacy.status, 201);
  const messages = await getJson(server.base);
  assert.equal(messages.capabilities?.conclusions, false);
  assert.equal('conclusionsEnabled' in messages, false);
  assert.equal('conclusions' in messages, false);
  assert.ok(messages.messages.some(message => message.id === legacy.body.message.id));
  assert.equal((await fetch(server.base + '/api/conclusions')).status, 404);
  assert.equal((await fetch(server.base + '/api/conclusions/' + crypto.randomUUID())).status, 404);
  const sqliteWrite = await saveConclusion(server.base, crypto.randomUUID(), {
    revisionId: crypto.randomUUID(), baseVersion: 0, text: 'SQLite 不支持结论。', sourceIds: [legacy.body.message.id]
  });
  assert.equal(sqliteWrite.status, 404, JSON.stringify(sqliteWrite.body));
  assert.deepEqual(await conclusionFiles(vault), [conclusionId, secondRevision].sort().map(id => id + '.md'));
});

test('R38 首版标识校验：修订标识与结论标识不同返回 400，已保存首版仍可重放', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-vault-r38-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const source = await post(server.base, { text: '首版标识校验的依据。', category: '校验' });
  assert.equal(source.status, 201);
  const sourceId = source.body.message.id;
  const conclusionId = crypto.randomUUID();
  const text = '首版标识校验的判断。';

  const mismatched = await saveConclusion(server.base, conclusionId, {
    revisionId: crypto.randomUUID(), baseVersion: 0, text, sourceIds: [sourceId]
  });
  assert.equal(mismatched.status, 400, JSON.stringify(mismatched.body));
  assert.deepEqual((await getJson(server.base, '/api/conclusions')).conclusions, []);
  assert.deepEqual(await conclusionFiles(vault), []);

  const firstPayload = { revisionId: conclusionId, baseVersion: 0, text, sourceIds: [sourceId] };
  const first = await saveConclusion(server.base, conclusionId, firstPayload);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.version.revisionId, conclusionId);

  const secondRevision = crypto.randomUUID();
  const second = await saveConclusion(server.base, conclusionId, {
    revisionId: secondRevision, baseVersion: 1, text: '第二版判断。', sourceIds: [sourceId]
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));

  const replay = await saveConclusion(server.base, conclusionId, firstPayload);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body.version, first.body.version);
  const changed = await saveConclusion(server.base, conclusionId, {
    ...firstPayload, text: '同一首版标识的另一段正文。'
  });
  assert.equal(changed.status, 409, JSON.stringify(changed.body));
});
