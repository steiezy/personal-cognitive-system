import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// Orca 补测（服务端）。覆盖 R01 的「纯链接 / 纯图 / 默认大类」、
// R09 的输入边界与有效格式，以及 R11 的本机备份。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==',
  'base64'
);
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEALmk0mk0iIiIiIgBoSygABc6zbAAA', 'base64');

async function fixture(t) {
  const data = await mkdtemp(path.join(tmpdir(), 'journal-supplement-'));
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

async function post(base, { id = crypto.randomUUID(), text = '', category = '', images = [], headers = {} } = {}) {
  const body = new FormData();
  body.set('id', id);
  body.set('text', text);
  body.set('category', category);
  for (const [name, bytes, type] of images) body.append('images', new Blob([bytes], { type }), name);
  const response = await fetch(base + '/api/messages', { method: 'POST', body, headers });
  const json = await response.json();
  return { status: response.status, body: json };
}

async function getJson(base, route = '/api/messages') {
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  return response.json();
}

test('R01 补测：纯链接、纯图与默认大类均可发送并原样保存', { timeout: 20000 }, async t => {
  const store = await fixture(t);
  const { base } = await store.start();
  const scope = (await getJson(base)).draftScope;
  const headers = { 'x-journal-draft-scope': scope };

  // 纯链接，未指定大类
  const linkOnly = await post(base, {
    id: crypto.randomUUID(), text: 'https://example.com/only-a-link?src=journal#手记', headers
  });
  assert.equal(linkOnly.status, 201, JSON.stringify(linkOnly.body));
  assert.equal(linkOnly.body.message.category, '随手聊');
  assert.equal(linkOnly.body.message.text, 'https://example.com/only-a-link?src=journal#手记');
  assert.deepEqual(linkOnly.body.message.images, []);

  // 纯图，未指定大类
  const imageOnly = await post(base, {
    id: crypto.randomUUID(), images: [['仅一张图.png', png, 'image/png']], headers
  });
  assert.equal(imageOnly.status, 201, JSON.stringify(imageOnly.body));
  assert.equal(imageOnly.body.message.category, '随手聊');
  assert.equal(imageOnly.body.message.text, '');
  assert.deepEqual(imageOnly.body.message.images.map(i => i.name), ['仅一张图.png']);
  const imageResponse = await fetch(base + imageOnly.body.message.images[0].url);
  assert.equal(imageResponse.status, 200);
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), png);

  // 默认大类为「随手聊」
  const messages = (await getJson(base)).messages;
  assert.deepEqual(messages.map(m => m.category), ['随手聊', '随手聊']);
});

test('R09 服务端：空消息与超限、非法图片均被拒绝并给出明确反馈', { timeout: 30000 }, async t => {
  const store = await fixture(t);
  const { base } = await store.start();
  const scope = (await getJson(base)).draftScope;
  const headers = { 'x-journal-draft-scope': scope };
  const id = () => crypto.randomUUID();

  // 空消息
  const empty = await post(base, { id: id(), headers });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.match(empty.body.error, /内容|图片/);

  // 7 张图片
  const seven = await post(base, {
    id: id(), images: Array.from({ length: 7 }, (_, i) => [`p${i}.png`, png, 'image/png']), headers
  });
  assert.equal(seven.status, 413, JSON.stringify(seven.body));
  assert.match(seven.body.error, /6 张/);

  // 单张超过 20 MiB
  const big = Buffer.alloc(20 * 1024 * 1024 + 1, 0);
  big.set(png.subarray(0, 32), 0);
  const single = await post(base, { id: id(), images: [['太大.png', big, 'image/png']], headers });
  assert.equal(single.status, 413, JSON.stringify(single.body));
  assert.match(single.body.error, /20 MiB/);

  // 组合超过 80 MiB（4 × 20 MiB + 1 B）
  const twentyMib = Buffer.alloc(20 * 1024 * 1024, 0);
  twentyMib.set(png.subarray(0, 32), 0);
  const oneByte = Buffer.from(png.subarray(0, 1));
  const combined = await post(base, {
    id: id(), images: [
      ['a.png', twentyMib, 'image/png'], ['b.png', twentyMib, 'image/png'],
      ['c.png', twentyMib, 'image/png'], ['d.png', twentyMib, 'image/png'], ['e.png', oneByte, 'image/png']
    ], headers
  });
  assert.equal(combined.status, 413, JSON.stringify(combined.body));
  assert.match(combined.body.error, /80 MiB/);

  // 不支持的格式
  const unsupported = await post(base, { id: id(), images: [['note.txt', Buffer.from('hello'), 'text/plain']], headers });
  assert.equal(unsupported.status, 415, JSON.stringify(unsupported.body));
  assert.match(unsupported.body.error, /PNG|JPEG|GIF|WebP/);

  // 消息数量始终为 0
  assert.deepEqual((await getJson(base)).messages, []);
});

test('R09 服务端：PNG、JPEG、GIF、WebP 均可发送并逐字节读回', { timeout: 20000 }, async t => {
  const store = await fixture(t);
  const { base } = await store.start();
  const scope = (await getJson(base)).draftScope;
  const headers = { 'x-journal-draft-scope': scope };
  const formats = [
    ['照片.png', png, 'image/png'],
    ['照片.jpg', jpeg, 'image/jpeg'],
    ['照片.gif', gif, 'image/gif'],
    ['照片.webp', webp, 'image/webp']
  ];
  const saved = [];
  for (const [name, bytes, type] of formats) {
    const result = await post(base, { id: crypto.randomUUID(), text: name, images: [[name, bytes, type]], headers });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.message.images[0].name, name);
    saved.push({ bytes, type, url: result.body.message.images[0].url });
  }
  for (const { bytes, type, url } of saved) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), type);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
});

test('R11 本机备份：从复制的数据目录单独启动后，搜索可定位同一消息且图片一致', { timeout: 30000 }, async t => {
  const store = await fixture(t);
  const first = await store.start();
  const scope = (await getJson(first.base)).draftScope;
  const headers = { 'x-journal-draft-scope': scope };
  const id = crypto.randomUUID();
  const text = '小的invest不需要每次都正确：寻找输小赢大的牌局';
  const result = await post(first.base, { id, text, category: 'poker & life', images: [['原图.png', png, 'image/png']], headers });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const originalUrl = result.body.message.images[0].url;
  await first.stop();

  // 复制整份数据目录，用副本单独启动
  const backup = await mkdtemp(path.join(tmpdir(), 'journal-backup-'));
  await cp(store.data, backup, { recursive: true });

  const child = spawn(process.execPath, ['local.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: createServiceEnv({ PORT: '0', JOURNAL_DATA: backup }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const base = await new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('Backup did not start: ' + stderr)), 5000);
    child.once('error', reject);
    lines.on('line', line => {
      const url = line.match(/^Journal ready at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
      if (url) resolve(url);
    });
    closed.then(code => reject(new Error('Backup closed before startup (' + code + '): ' + stderr)));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(backup, { recursive: true, force: true, maxRetries: 5 });
  });

  const found = await getJson(base, '/api/search?' + new URLSearchParams({
    q: '即使经常失败，也值得小成本试一下的事'
  }));
  assert.equal(found.messages.length, 1);
  assert.equal(found.messages[0].id, id);
  assert.equal(found.messages[0].text, text);
  assert.equal(found.messages[0].category, 'poker & life');
  assert.equal(found.messages[0].images[0].url, originalUrl);
  const imageResponse = await fetch(base + found.messages[0].images[0].url);
  assert.equal(imageResponse.status, 200);
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), png);
});
