import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const entry = {
  id: 'e61eabad-ba58-496a-9200-a9a4d7ceee01',
  text: '小的invest不需要每次都正确：寻找输小赢大的牌局\nhttps://example.com/a?x=1&y=2#手记',
  category: 'poker & life',
  images: [['原图.png', png, 'image/png'], ['second.gif', gif, 'image/gif']]
};

async function fixture(t) {
  const data = await mkdtemp(path.join(tmpdir(), 'journal-test-'));
  let active;
  t.after(async () => {
    await active?.stop();
    await rm(data, { recursive: true, force: true, maxRetries: 3 });
  });

  return {
    data,
    async start() {
      const child = spawn(process.execPath, ['local.mjs'], {
        cwd: new URL('../', import.meta.url),
        env: createServiceEnv({ PORT: '0', JOURNAL_DATA: data }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const lines = createInterface({ input: child.stdout });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const closed = new Promise(resolve => child.once('close', resolve));
      active = {
        async stop() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await closed;
        }
      };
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
      return { base, stop: active.stop };
    }
  };
}

async function send(base, item, status, headers) {
  const body = new FormData();
  body.set('id', item.id);
  body.set('text', item.text);
  body.set('category', item.category);
  for (const [name, bytes, type] of item.images || []) {
    body.append('images', new Blob([bytes], { type }), name);
  }
  const response = await fetch(base + '/api/messages', { method: 'POST', body, headers });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  return json.message;
}

async function read(base, route = '/api/messages') {
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  return response.json();
}

test('serves the journal and preserves text, links and exact original images after restart', { timeout: 15000 }, async t => {
  const store = await fixture(t);
  const first = await store.start();
  const page = await fetch(first.base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html\b/);
  await page.text();

  const { draftScope } = await read(first.base);
  assert.match(draftScope, /^[a-f0-9]{64}$/);
  const headers = { 'x-journal-draft-scope': draftScope };
  const saved = await send(first.base, entry, 201, headers);
  assert.equal(saved.id, entry.id);
  assert.equal(saved.text, entry.text);
  assert.equal(saved.category, entry.category);
  assert.deepEqual(saved.images.map(image => image.name), entry.images.map(([name]) => name));

  await first.stop();
  const second = await store.start();
  assert.deepEqual((await read(second.base)).messages, [saved]);
  assert.deepEqual(await send(second.base, entry, 200), saved);
  await send(second.base, { ...entry, text: '更改后的内容' }, 409, headers);
  assert.deepEqual((await read(second.base)).messages, [saved]);
  const result = await read(second.base, '/api/search?' + new URLSearchParams({
    q: '有没有什么事，即使经常失败，也值得小成本试一下？'
  }));
  assert.deepEqual(result.messages, [saved]);

  for (const [index, image] of saved.images.entries()) {
    const [, bytes, type] = entry.images[index];
    const response = await fetch(second.base + image.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), type);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  const files = (await readdir(path.join(store.data, 'images'), {
    recursive: true,
    withFileTypes: true
  })).filter(item => item.isFile());
  assert.equal(files.length, entry.images.length);
  const originals = await Promise.all(files.map(file => readFile(path.join(file.parentPath, file.name))));
  assert.deepEqual(originals.map(bytes => bytes.toString('hex')).sort(),
    entry.images.map(([, bytes]) => bytes.toString('hex')).sort());
});

test('retries a message interrupted by an image write failure after restart', { timeout: 15000 }, async t => {
  const store = await fixture(t);
  const images = path.join(store.data, 'images');
  await writeFile(images, 'block creation of the image directory');
  const first = await store.start();
  await send(first.base, entry, 503);
  assert.deepEqual((await read(first.base)).messages, []);
  assert.equal((await fetch(first.base + '/api/images/' + entry.id + '/0')).status, 404);

  await first.stop();
  await rm(images);
  const second = await store.start();
  const saved = await send(second.base, entry, 201);
  assert.deepEqual(await send(second.base, entry, 200), saved);
  assert.deepEqual((await read(second.base)).messages, [saved]);
  const image = await fetch(second.base + saved.images[0].url);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
});

test('rejects a stale draft owner without reserving its request ID', { timeout: 15000 }, async t => {
  const store = await fixture(t);
  const { base } = await store.start();
  await send(base, entry, 409, { 'x-journal-draft-scope': 'stale-owner' });
  assert.deepEqual((await read(base)).messages, []);
  const textOnly = { ...entry, text: '不带图片的记录。', images: [] };
  const saved = await send(base, textOnly, 201);
  assert.equal(saved.text, textOnly.text);
  assert.deepEqual(saved.images, []);
  assert.deepEqual((await read(base)).messages, [saved]);
});

test('accepts equivalent multiline retries for stored CRLF messages', { timeout: 15000 }, async t => {
  const store = await fixture(t);
  const first = await store.start();
  const textOnly = { ...entry, images: [] };
  const saved = await send(first.base, textOnly, 201);
  await first.stop();

  const legacyText = entry.text.replaceAll('\n', '\r\n');
  const db = new DatabaseSync(path.join(store.data, 'journal.sqlite'));
  try {
    db.prepare('UPDATE messages SET text=? WHERE id=?').run(legacyText, entry.id);
  } finally {
    db.close();
  }

  const second = await store.start();
  const legacy = { ...saved, text: legacyText };
  assert.deepEqual(await send(second.base, textOnly, 200), legacy);
  assert.deepEqual((await read(second.base)).messages, [legacy]);
});
