import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// 第七阶段补充验收（Orca）：R34–R37 的独立服务端复核。
// 覆盖开发侧用例未覆盖的点：修订后反向链接消失、同一基准版本真并发、
// revisionId 不可跨结论复用、原记录移走后历史引用保留、输入上限边界。
// 浏览器侧见 conclusions.qa.browser.cjs。

async function tempDir(prefix) {
  return mkdtemp(path.join(tmpdir(), prefix));
}

// Windows 的动态端口范围从 1024 起，PORT=0 偶尔会分到 Node fetch 拒绝的端口；
// 拿到这类端口时停掉实例重来，避免无关的基础设施抖动。
const blockedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080
]);
function blockedPort(base) {
  return blockedPorts.has(Number(new URL(base).port));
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
  return async function start({ vault, data, attempt = 0 } = {}) {
    const env = createServiceEnv({
      PORT: '0',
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
      if (blockedPort(base)) {
        child.kill();
        await closed;
        if (attempt >= 4) throw new Error('Journal kept getting a port Node fetch refuses: ' + base);
        return start({ vault, data, attempt: attempt + 1 });
      }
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

  // 同一 revisionId 换一条结论提交：该标识已有文件，即使内容相同也返回 409，不覆盖、不新建。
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
  const limitId = crypto.randomUUID();
  const saved = await save(server.base, limitId, {
    revisionId: limitId, baseVersion: 0, text: limitText, sourceIds: [source.id]
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body).slice(0, 200));
  assert.equal(saved.body.version.text.length, 100000);

  const overId = crypto.randomUUID();
  const over = await save(server.base, overId, {
    revisionId: overId, baseVersion: 0, text: '长'.repeat(100001), sourceIds: [source.id]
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

  const blankId = crypto.randomUUID();
  const blank = await save(server.base, blankId, {
    revisionId: blankId, baseVersion: 0, text: ' \r\n ', sourceIds: [source.id]
  });
  assert.equal(blank.status, 400);
});

test('R38 首版标识校验：不一致 400 不落盘，一致 201；已有首版可重放，旧的不一致文件仍可读', { timeout: 40000 }, async t => {
  const vault = await tempDir('journal-qa-r38-');
  const start = serverFactory(t, [vault]);
  const server = await start({ vault });

  const first = await post(server.base, { text: '首版标识依据甲。' });
  const second = await post(server.base, { text: '首版标识依据乙。' });

  // 全新结论：首版 revisionId 与 conclusionId 不同 → 400，不产生版本或文件。
  const mismatchedId = crypto.randomUUID();
  const mismatched = await save(server.base, mismatchedId, {
    revisionId: crypto.randomUUID(), baseVersion: 0,
    text: '标识不一致的首版。', sourceIds: [first.id]
  });
  assert.equal(mismatched.status, 400, JSON.stringify(mismatched.body));
  assert.deepEqual((await getJson(server.base, '/api/conclusions')).conclusions, []);
  assert.deepEqual(await conclusionFiles(vault), []);

  // 两个 ID 相同 → 201；后续版本用新的 revisionId。
  const conclusionId = crypto.randomUUID();
  const firstPayload = {
    revisionId: conclusionId, baseVersion: 0,
    text: '标识一致的首版。', sourceIds: [first.id, second.id]
  };
  const created = await save(server.base, conclusionId, firstPayload);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.version.revisionId, conclusionId);
  const secondRevision = crypto.randomUUID();
  assert.equal((await save(server.base, conclusionId, {
    revisionId: secondRevision, baseVersion: 1,
    text: '第二版判断。', sourceIds: [second.id]
  })).status, 201);

  // 已有更新版本时重放首版请求仍是 200；同一 revisionId 改内容返回 409。
  const replay = await save(server.base, conclusionId, firstPayload);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body.version, created.body.version);
  assert.equal((await save(server.base, conclusionId, {
    ...firstPayload, text: '同一首版标识的另一段正文。'
  })).status, 409);
  assert.equal((await save(server.base, conclusionId, {
    ...firstPayload, sourceIds: [second.id]
  })).status, 409);

  // 旧数据：首版文件名（revisionId）与 conclusion_id 不同的文件仍可读，服务端不迁移、不删除。
  const legacyConclusion = crypto.randomUUID();
  const legacyRevision = crypto.randomUUID();
  const legacyText = '旧数据中标识不一致的首版。';
  const legacyRecord = await post(server.base, { text: '旧数据来源记录。' });
  assert.equal((await save(server.base, legacyConclusion, {
    revisionId: legacyConclusion, baseVersion: 0, text: legacyText, sourceIds: [legacyRecord.id]
  })).status, 201);
  const original = await readFile(path.join(vault, 'conclusions', legacyConclusion + '.md'), 'utf8');
  await writeFile(path.join(vault, 'conclusions', legacyRevision + '.md'), original);
  await rm(path.join(vault, 'conclusions', legacyConclusion + '.md'));

  const list = await getJson(server.base, '/api/conclusions');
  const legacy = list.conclusions.find(conclusion => conclusion.conclusionId === legacyConclusion);
  assert.ok(legacy, '旧的不一致文件仍出现在列表');
  assert.equal(legacy.revisionId, legacyRevision);
  assert.equal(legacy.text, legacyText);
  const legacyDetail = await getJson(server.base, '/api/conclusions/' + legacyConclusion);
  assert.equal(legacyDetail.versions.length, 1);
  assert.equal(legacyDetail.versions[0].revisionId, legacyRevision);
  const legacyReplay = await save(server.base, legacyConclusion, {
    revisionId: legacyRevision, baseVersion: 0, text: legacyText, sourceIds: [legacyRecord.id]
  });
  assert.equal(legacyReplay.status, 200, JSON.stringify(legacyReplay.body));
  assert.equal((await save(server.base, legacyConclusion, {
    revisionId: crypto.randomUUID(), baseVersion: 1,
    text: '在旧文件上继续修订。', sourceIds: [legacyRecord.id]
  })).status, 201);
  assert.ok(await readFile(path.join(vault, 'conclusions', legacyRevision + '.md'), 'utf8').then(Boolean));
  assert.equal((await getJson(server.base, '/api/conclusions/' + legacyConclusion)).versions[1].text, legacyText);
});
