import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

// 第七阶段补充验收（Orca）：R34–R37 的独立服务端复核。
// 覆盖开发侧用例未覆盖的点：修订后反向链接消失、同一基准版本真并发、
// revisionId 不可跨结论复用、原记录移走后历史引用保留、输入上限边界。
// 浏览器侧见 conclusions.qa.browser.cjs。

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
  return async function start({ vault, data } = {}) {
    const env = { ...process.env, PORT: '0' };
    delete env.JOURNAL_VAULT;
    delete env.JOURNAL_DATA;
    if (vault) env.JOURNAL_VAULT = vault;
    if (data) env.JOURNAL_DATA = data;
    const child = spawn(process.execPath, ['local.mjs'], {
      cwd: new URL('../', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe']
    });
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once('close', resolve));
    procs.push({ child, closed });
    let timer;
    try {
      const base = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Journal did not start: ' + stderr)), 8000);
        child.once('error', reject);
        lines.on('line', line => {
          const url = line.match(/^Journal ready at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
          if (url) resolve(url);
        });
        closed.then(code => reject(new Error('Journal closed before ready (' + code + '): ' + stderr)));
      });
      return { base, stop: async () => { child.kill(); await closed; } };
    } finally {
      clearTimeout(timer);
    }
  };
}

async function post(base, { text, category = '结论QA' } = {}) {
  const body = new FormData();
  body.set('id', crypto.randomUUID());
  body.set('text', text);
  body.set('category', category);
  const response = await fetch(base + '/api/messages', { method: 'POST', body });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload.message;
}

async function getJson(base, route) {
  const response = await fetch(base + route);
  assert.equal(response.status, 200, 'GET ' + route);
  return response.json();
}

function save(base, conclusionId, payload) {
  return fetch(base + '/api/conclusions/' + conclusionId + '/revisions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  }).then(async response => ({ status: response.status, body: await response.json() }));
}

async function conclusionFiles(vault) {
  return (await readdir(path.join(vault, 'conclusions'))).filter(name => name.endsWith('.md')).sort();
}

test('R35/R36 反向链接只反映当前版：修订移除依据后旧来源不再引用，旧版保留原三条依据', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-qa-r35-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const a = await post(server.base, { text: '反向链接依据甲。' });
  const b = await post(server.base, { text: '反向链接依据乙。' });
  const c = await post(server.base, { text: '反向链接依据丙。' });
  const d = await post(server.base, { text: '反向链接第四条反例。' });

  const conclusionId = crypto.randomUUID();
  const v1 = await save(server.base, conclusionId, {
    revisionId: conclusionId, baseVersion: 0,
    text: '第一版判断：依据甲乙丙。', sourceIds: [a.id, b.id, c.id]
  });
  assert.equal(v1.status, 201, JSON.stringify(v1.body));

  // 修订：移除甲、加入丁。反向入口只来自当前版的 sourceIds。
  const v2 = await save(server.base, conclusionId, {
    revisionId: crypto.randomUUID(), baseVersion: 1,
    text: '第二版判断：依据乙丙丁。', sourceIds: [b.id, c.id, d.id]
  });
  assert.equal(v2.status, 201, JSON.stringify(v2.body));

  const { conclusions } = await getJson(server.base, '/api/conclusions');
  assert.equal(conclusions.length, 1);
  assert.deepEqual(conclusions[0].sourceIds, [b.id, c.id, d.id]);
  assert.equal(conclusions[0].text, '第二版判断：依据乙丙丁。');

  const detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail.versions.map(version => version.version), [2, 1]);
  assert.deepEqual(detail.versions[1].sourceIds, [a.id, b.id, c.id], '旧版保留原顺序的三条依据');
  assert.equal(detail.versions[1].text, '第一版判断：依据甲乙丙。');

  // 原记录本身不被改写；四条记录都还在。
  assert.equal((await readdir(path.join(vault, 'records'))).filter(name => name.endsWith('.md')).length, 4);
  assert.match(await readFile(path.join(vault, 'records', a.id + '.md'), 'utf8'), /反向链接依据甲/);

  // 非法与未知结论标识均为 404。
  assert.equal((await fetch(server.base + '/api/conclusions/not-a-uuid')).status, 404);
  assert.equal((await fetch(server.base + '/api/conclusions/' + crypto.randomUUID())).status, 404);
});

test('R37 同一基准版本并发修订仅一方成功，revisionId 不能跨结论复用', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-qa-r37-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const a = await post(server.base, { text: '并发依据甲。' });
  const b = await post(server.base, { text: '并发依据乙。' });
  const conclusionId = crypto.randomUUID();
  const first = await save(server.base, conclusionId, {
    revisionId: conclusionId, baseVersion: 0, text: '并发前的第一版。', sourceIds: [a.id, b.id]
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const left = {
    revisionId: crypto.randomUUID(), baseVersion: 1,
    text: '左端基于第一版的修订。', sourceIds: [a.id]
  };
  const right = {
    revisionId: crypto.randomUUID(), baseVersion: 1,
    text: '右端基于第一版的修订。', sourceIds: [b.id]
  };
  const [leftResult, rightResult] = await Promise.all([
    save(server.base, conclusionId, left),
    save(server.base, conclusionId, right)
  ]);
  assert.deepEqual([leftResult.status, rightResult.status].sort(), [201, 409]);
  const winner = leftResult.status === 201 ? { payload: left, result: leftResult } : { payload: right, result: rightResult };
  const loser = leftResult.status === 201 ? right : left;

  const detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail.versions.map(version => version.version), [2, 1]);
  assert.equal(detail.versions[0].text, winner.payload.text);
  assert.ok(detail.versions.every(version => version.text !== loser.text), '失败的并发修订没有落盘');
  assert.deepEqual(await conclusionFiles(vault), [conclusionId, winner.payload.revisionId].sort().map(id => id + '.md'));

  // 同一 revisionId 换一条结论提交：即使内容完全相同也返回 409，且不覆盖、不新建。
  const otherConclusion = crypto.randomUUID();
  const reused = await save(server.base, otherConclusion, {
    revisionId: winner.payload.revisionId, baseVersion: 0,
    text: winner.payload.text, sourceIds: winner.payload.sourceIds
  });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal((await fetch(server.base + '/api/conclusions/' + otherConclusion)).status, 404);
  assert.deepEqual(await conclusionFiles(vault), [conclusionId, winner.payload.revisionId].sort().map(id => id + '.md'));
});

test('R34/R36 来源记录移走后保留历史引用，修订可改用剩余来源，新引用缺失记录返回 404', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-qa-missing-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const a = await post(server.base, { text: '将被移走的来源记录。' });
  const b = await post(server.base, { text: '仍然存在的来源记录。' });
  const conclusionId = crypto.randomUUID();
  assert.equal((await save(server.base, conclusionId, {
    revisionId: conclusionId, baseVersion: 0, text: '引用两条记录的第一版。', sourceIds: [a.id, b.id]
  })).status, 201);

  await rm(path.join(vault, 'records', a.id + '.md'));

  // 历史引用保留：详情与当前版仍返回两条来源，原记录列表已读不到被移走的那条。
  let detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail.versions[0].sourceIds, [a.id, b.id]);
  const { messages } = await getJson(server.base, '/api/messages');
  assert.ok(!messages.some(message => message.id === a.id));
  assert.ok(messages.some(message => message.id === b.id));

  // 新版本只能引用仍存在的记录；旧版引用保持不变。
  assert.equal((await save(server.base, conclusionId, {
    revisionId: crypto.randomUUID(), baseVersion: 1, text: '仍引用被移走记录的新版本。', sourceIds: [a.id]
  })).status, 404);
  assert.equal((await save(server.base, conclusionId, {
    revisionId: crypto.randomUUID(), baseVersion: 1, text: '改用剩余记录的新版本。', sourceIds: [b.id]
  })).status, 201);
  detail = await getJson(server.base, '/api/conclusions/' + conclusionId);
  assert.deepEqual(detail.versions.map(version => version.version), [2, 1]);
  assert.deepEqual(detail.versions[1].sourceIds, [a.id, b.id]);
});

test('R36 输入边界：十万字符可保存，超过返回 413，正文换行归一为 LF', { timeout: 60000 }, async t => {
  const vault = await tempDir('journal-qa-limit-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const source = await post(server.base, { text: '输入上限依据。' });
  const limitText = '长'.repeat(100000);
  const saved = await save(server.base, crypto.randomUUID(), {
    revisionId: crypto.randomUUID(), baseVersion: 0, text: limitText, sourceIds: [source.id]
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body).slice(0, 200));
  assert.equal(saved.body.version.text.length, 100000);

  const over = await save(server.base, crypto.randomUUID(), {
    revisionId: crypto.randomUUID(), baseVersion: 0, text: '长'.repeat(100001), sourceIds: [source.id]
  });
  assert.equal(over.status, 413);

  const conclusionId = crypto.randomUUID();
  const crlf = await save(server.base, conclusionId, {
    revisionId: conclusionId, baseVersion: 0, text: '第一行\r\n第二行', sourceIds: [source.id]
  });
  assert.equal(crlf.status, 201, JSON.stringify(crlf.body));
  assert.equal(crlf.body.version.text, '第一行\n第二行');
  const note = await readFile(path.join(vault, 'conclusions', conclusionId + '.md'), 'utf8');
  assert.match(note, /第一行\n第二行/);

  const blank = await save(server.base, crypto.randomUUID(), {
    revisionId: crypto.randomUUID(), baseVersion: 0, text: ' \r\n ', sourceIds: [source.id]
  });
  assert.equal(blank.status, 400);
});
