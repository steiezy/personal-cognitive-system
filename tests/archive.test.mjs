import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { handleApi } from '../api.mjs';
import { extractArticle } from '../archive-extract.mjs';
import { ARCHIVE_LIMITS, fetchArticlePage, fetchImageResource, fetchPublicResource } from '../archive-fetch.mjs';
import { archiveIntent, extractMessageLinks } from '../archive-links.mjs';
import { displayUrl, isPublicAddress, validateUrlSyntax } from '../archive-policy.mjs';
import { openArchive } from '../archive.mjs';
import { openArchiveStore } from '../archive-store.mjs';
import { openVault } from '../vault.mjs';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const pngHash = createHash('sha256').update(png).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function fakeArticle(overrides = {}) {
  return {
    title: '合成文章',
    siteName: '合成站',
    sourceUrl: 'https://blog.qatopic.dev/post',
    blocks: [
      { type: 'heading', level: 1, text: '合成文章' },
      { type: 'paragraph', text: '这是合成文章正文，足够长来通过内容和长度检查。' },
      { type: 'paragraph', text: '第二段继续补充内容。' }
    ],
    images: [],
    omittedImages: 0,
    ...overrides
  };
}

async function sendMessage(env, { owner = 'local-owner', id = crypto.randomUUID(), text, category = '随手聊' }) {
  const form = new FormData();
  form.set('id', id);
  form.set('text', text);
  form.set('category', category);
  const request = new Request('http://127.0.0.1/api/messages', {
    method: 'POST', headers: { 'oai-authenticated-user-id': owner }, body: form
  });
  const response = await handleApi(request, env);
  return { status: response.status, body: await response.json() };
}

async function api(env, route, { owner = 'local-owner', method = 'GET', json, headers = {} } = {}) {
  const init = { method, headers: { 'oai-authenticated-user-id': owner, ...headers } };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers['content-type'] = 'application/json';
  }
  const response = await handleApi(new Request('http://127.0.0.1' + route, init), env);
  const type = response.headers.get('content-type') || '';
  if (type.startsWith('image/')) {
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()), headers: response.headers };
  }
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body, headers: response.headers };
}

async function waitForLink(env, messageId, predicate, timeout = 4000, owner = 'local-owner') {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const result = await api(env, `/api/messages/${messageId}/activity`, { owner });
    last = result;
    if (result.status === 200 && result.body.links.length && result.body.links.every(predicate)) return result.body;
    await sleep(15);
  }
  throw new Error('archive activity did not settle: ' + JSON.stringify(last?.body ?? last));
}

async function startJournal(t, envOverrides) {
  const child = spawn(process.execPath, ['local.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: createServiceEnv({ PORT: '0', ...envOverrides }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const base = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('Journal did not start: ' + stderr)), 8000);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      const match = stdout.match(/Journal ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    closed.then(code => { if (!stdout.includes('Journal ready at')) { clearTimeout(timer); reject(new Error('Journal closed (' + code + '): ' + stderr)); } });
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  return {
    base,
    stderr: () => stderr,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  };
}

test('归档策略：链接提取、保存指令与公网地址限制', () => {
  const links = extractMessageLinks('以后复盘用 https://blog.qatopic.dev/a?x=1，和 https://blog.qatopic.dev/b. 以及 (https://blog.qatopic.dev/c)');
  assert.deepEqual(links.map(link => link.raw), [
    'https://blog.qatopic.dev/a?x=1', 'https://blog.qatopic.dev/b', 'https://blog.qatopic.dev/c'
  ]);
  assert.deepEqual(links.map(link => link.linkIndex), [0, 1, 2]);
  assert.equal(archiveIntent('只留网址 https://blog.qatopic.dev/a').action, 'skip');
  assert.equal(archiveIntent('别打开 https://blog.qatopic.dev/a').action, 'skip');
  assert.equal(archiveIntent('只保存，不分析 https://blog.qatopic.dev/a').action, 'archive');
  assert.equal(archiveIntent('只保存，不分析 https://blog.qatopic.dev/a').reason, 'save_only');
  assert.equal(archiveIntent('要不要打开 https://blog.qatopic.dev/a').action, 'unclear');
  assert.equal(archiveIntent('以后复盘用 https://blog.qatopic.dev/a').action, 'archive');

  for (const blocked of [
    '127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1',
    '192.0.2.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '0.0.0.0',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1',
    '64:ff9b::7f00:1', '2001:db8::1', '2001::1', '2002:7f00:1::'
  ]) {
    assert.equal(isPublicAddress(blocked), false, blocked);
  }
  for (const publicAddress of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(publicAddress), true, publicAddress);
  }
  assert.equal(validateUrlSyntax('https://user:pass@blog.qatopic.dev/x').code, 'credentials_url');
  assert.equal(validateUrlSyntax('http://@blog.qatopic.dev/x').code, 'credentials_url');
  assert.equal(validateUrlSyntax('ftp://blog.qatopic.dev/x').code, 'unsupported_protocol');
  for (const blocked of [
    'http://localhost/x', 'http://foo.localhost/x', 'http://a.local/x', 'http://a.internal/x',
    'http://example.com/x', 'http://sub.example.org/x', 'http://foo.test/x', 'http://foo.invalid/x',
    'http://127.0.0.1/x', 'http://[::1]/x', 'http://100.100.1.1/x', 'http://[::ffff:7f00:1]/x',
    'http://2130706433/x'
  ]) {
    assert.equal(validateUrlSyntax(blocked).ok, false, blocked);
  }
  assert.equal(validateUrlSyntax('https://blog.qatopic.dev/a?x=1#f').ok, true);
  assert.equal(displayUrl(new URL('https://blog.qatopic.dev/a?x=1#f')), 'https://blog.qatopic.dev/a');
});

test('受控下载：只校验公网地址、限制体积与跳转、不执行脚本且不发多余请求', async () => {
  const requests = [];
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const mockRequest = handler => (options, callback) => {
    requests.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        const spec = handler(options);
        const response = Readable.from([spec.body ?? Buffer.alloc(0)]);
        response.statusCode = spec.status ?? 200;
        response.headers = spec.headers ?? {};
        response.complete = true;
        response.destroy = () => {};
        callback(response);
      });
    };
    return req;
  };
  const html = Buffer.from(
    '<!doctype html><html><head><title>合成标题</title></head><body><article><h1>合成标题</h1>' +
    '<p>这是合成文章的第一段正文，包含足够多的文字来通过提取阈值。这里继续补充一些内容，让正文可独立阅读。</p>' +
    '<p>第二段正文，继续说明复盘的方法和例子，长度足够。</p>' +
    '<img src="/pic.png" alt="配图"><p>第三段结尾。</p></article>' +
    '<script>fetch("https://evil.test/beacon")</script><link rel="stylesheet" href="/style.css">' +
    '<iframe src="/frame"></iframe><meta http-equiv="refresh" content="0;url=/next"></body></html>'
  );
  requests.length = 0;
  const article = await fetchArticlePage('https://blog.qatopic.dev/post?token=secret', {
    lookup: publicLookup,
    request: mockRequest(() => ({
      status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' }, body: gzipSync(html)
    }))
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.cookie, undefined);
  assert.equal(requests[0].headers.referer, undefined);
  assert.equal(Object.keys(requests[0].headers).some(key => key.startsWith('x-')), false);
  const pinned = await new Promise((resolve, reject) => {
    requests[0].lookup('blog.qatopic.dev', { all: true }, (error, result) => error ? reject(error) : resolve(result));
  });
  assert.deepEqual(pinned, [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(article.title, '合成标题');
  assert.equal(article.sourceUrl, 'https://blog.qatopic.dev/post');
  assert.equal(article.images[0].src, 'https://blog.qatopic.dev/pic.png');
  assert.ok(article.blocks.some(block => block.type === 'paragraph' && block.text.includes('复盘')));
  assert.equal(article.blocks.some(block => block.text && block.text.includes('evil')), false);

  requests.length = 0;
  await assert.rejects(
    fetchPublicResource('https://blog.qatopic.dev/redirect', {
      lookup: publicLookup,
      request: mockRequest(() => ({ status: 302, headers: { location: 'http://127.0.0.1/secret' } }))
    }),
    error => error.code === 'blocked_address'
  );
  assert.equal(requests.length, 1);

  requests.length = 0;
  await assert.rejects(
    fetchPublicResource('https://blog.qatopic.dev/x', {
      lookup: publicLookup,
      request: mockRequest(() => ({ status: 302, headers: { location: 'https://user:pass@blog.qatopic.dev/y' } }))
    }),
    error => error.code === 'credentials_url'
  );
  assert.equal(requests.length, 1);

  for (const lookupResult of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }]
  ]) {
    requests.length = 0;
    await assert.rejects(
      fetchPublicResource('https://blog.qatopic.dev/x', {
        lookup: async () => lookupResult,
        request: mockRequest(() => ({ status: 200, headers: {}, body: Buffer.from('x') }))
      }),
      error => error.code === 'blocked_address'
    );
    assert.equal(requests.length, 0);
  }

  await assert.rejects(
    fetchPublicResource('https://blog.qatopic.dev/big', {
      maxBytes: 100, lookup: publicLookup,
      request: mockRequest(() => ({ status: 200, headers: {}, body: Buffer.alloc(101) }))
    }),
    error => error.code === 'too_large'
  );
  await assert.rejects(
    fetchPublicResource('https://blog.qatopic.dev/zip', {
      maxBytes: 50, lookup: publicLookup,
      request: mockRequest(() => ({
        status: 200, headers: { 'content-encoding': 'gzip' }, body: gzipSync(Buffer.alloc(500, 'a'))
      }))
    }),
    error => error.code === 'too_large'
  );
  await assert.rejects(
    fetchPublicResource('https://blog.qatopic.dev/slow', {
      timeoutMs: 30, lookup: publicLookup,
      request: () => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {};
        return req;
      }
    }),
    error => error.code === 'timeout'
  );
  await assert.rejects(
    fetchArticlePage('https://blog.qatopic.dev/pdf', {
      lookup: publicLookup,
      request: mockRequest(() => ({ status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('%PDF') }))
    }),
    error => error.code === 'unsupported_format'
  );
  await assert.rejects(
    fetchArticlePage('https://blog.qatopic.dev/login', {
      lookup: publicLookup,
      request: mockRequest(() => ({
        status: 200, headers: { 'content-type': 'text/html' },
        body: Buffer.from('<html><body><form><input type="password"><p>请登录</p></form></body></html>')
      }))
    }),
    error => error.code === 'login_required'
  );
  await assert.rejects(
    fetchArticlePage('https://blog.qatopic.dev/empty', {
      lookup: publicLookup,
      request: mockRequest(() => ({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html><body><p>短</p></body></html>') }))
    }),
    error => error.code === 'no_content'
  );
  const loginParagraph = '登录页面持续正文足够长用于通过抽取阈值检查，并且包含一个真正的密码输入框。';
  for (const markup of [
    '<input type="password" name="pw">',
    '<input type="PASSWORD" name="pw">',
    '<input TYPE="Password" name="pw">',
    '<INPUT TYPE=PASSWORD>',
    '<INPUT TYPE="password">'
  ]) {
    const loginHtml = `<html><body><article><p>${loginParagraph}</p>${markup}</article></body></html>`;
    assert.throws(
      () => extractArticle(loginHtml, { url: 'https://blog.qatopic.dev/login', limits: ARCHIVE_LIMITS }),
      error => error?.code === 'login_required',
      markup
    );
  }

  // 配图重定向到内网同样拒绝；仅拉取页面与允许的配图。
  requests.length = 0;
  await assert.rejects(
    fetchImageResource('https://blog.qatopic.dev/pic.png', {
      lookup: publicLookup,
      request: mockRequest(() => ({ status: 302, headers: { location: 'http://169.254.169.254/latest' } }))
    }),
    error => error.code === 'blocked_address'
  );
  assert.equal(requests.length, 1);
  const image = await fetchImageResource('https://blog.qatopic.dev/pic.png', {
    lookup: publicLookup,
    request: mockRequest(() => ({ status: 200, headers: { 'content-type': 'image/png' }, body: png }))
  });
  assert.equal(image.type, 'image/png');
  assert.equal(image.sha256, pngHash);

  // 真实本地服务不得收到任何连接。
  let hits = 0;
  const local = http.createServer((request, response) => {
    hits++;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<html><body>local</body></html>');
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(
      fetchArticlePage(`http://127.0.0.1:${local.address().port}/article`, {}),
      error => error.code === 'blocked_address'
    );
  } finally {
    await new Promise(resolve => local.close(resolve));
  }
  assert.equal(hits, 0);

  const many = extractArticle(
    '<html><body><article><h1>多图文章</h1><p>合成正文足够长，用于检查配图数量限制与省略计数。继续增加文字来通过阈值要求。</p>' +
    Array.from({ length: ARCHIVE_LIMITS.maxImages + 2 }, (_, i) => `<img src="/i${i}.png" alt="图${i}">`).join('') +
    '</article></body></html>',
    { url: 'https://blog.qatopic.dev/many', limits: ARCHIVE_LIMITS }
  );
  assert.equal(many.images.length, ARCHIVE_LIMITS.maxImages);
  assert.equal(many.omittedImages, 2);
});

test('归档流程：慢站不阻塞回执、关闭重开恢复、快照与配图本地可读', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-flow-');
  const vault = await openVault(vaultDir);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = [];
  const first = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async (url, { signal }) => {
      calls.push(url);
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { code: 'aborted' }));
        signal.addEventListener('abort', onAbort, { once: true });
        pending.then(resolve);
      });
      return fakeArticle();
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: first.capability };
  const messageId = crypto.randomUUID();
  const text = '以后复盘用 https://blog.qatopic.dev/post?token=secret#part';
  const started = Date.now();
  const posted = await sendMessage(env, { id: messageId, text });
  assert.ok(Date.now() - started < 1000, '慢站时发送回执不应等待下载');
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.ok, true);
  assert.equal(posted.body.archive.queued, 1);
  assert.equal(posted.body.message.text, text);
  let activity = await waitForLink(env, messageId, link => link.status === 'running');
  assert.equal(activity.links[0].url, 'https://blog.qatopic.dev/post?token=secret#part');

  // 关闭服务时任务仍在下载：任务回到待处理，重启后继续。
  await first.close();
  release();
  const second = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async () => fakeArticle(),
    fetchImage: async () => ({ type: 'image/png', body: png, size: png.length, sha256: pngHash })
  });
  const env2 = { JOURNAL: vault, ARCHIVE: second.capability };
  activity = await waitForLink(env2, messageId, link => link.status === 'saved');
  const snapshotId = activity.links[0].snapshotId;
  assert.match(snapshotId, /^[0-9a-f-]{36}$/);
  const snapshot = await api(env2, '/api/archives/' + snapshotId);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.title, '合成文章');
  assert.equal(snapshot.body.sourceUrl, 'https://blog.qatopic.dev/post');
  assert.equal(snapshot.body.partial, false);
  assert.match(snapshot.body.savedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(JSON.stringify(snapshot.body).includes('secret'), false);
  const manifestText = await readFile(path.join(vaultDir, 'archives', 'snapshots', snapshotId, 'manifest.json'), 'utf8');
  assert.equal(manifestText.includes('secret'), false);
  assert.equal(manifestText.includes('token='), false);
  const search = await api(env2, '/api/search?' + new URLSearchParams({ q: '以后复盘用' }));
  assert.equal(search.body.messages[0].id, messageId);
  const image = await api(env2, `/api/archives/${snapshotId}/images/0`);
  assert.equal(image.status, 404); // 没有配图的文章

  // 外部改写原记录：旧副本不再展示，新版本不自动抓取。
  const filename = path.join(vaultDir, 'records', messageId + '.md');
  const original = await readFile(filename, 'utf8');
  await writeFile(filename, original.replace(text, text + '\n外部编辑补充'), 'utf8');
  const stale = await api(env2, '/api/archives/' + snapshotId);
  assert.equal(stale.status, 404);
  const editedActivity = await api(env2, `/api/messages/${messageId}/activity`);
  assert.equal(editedActivity.status, 200);
  assert.equal(editedActivity.body.links[0].status, 'not_queued');
  assert.equal(calls.length, 1);
  await second.close();
});

test('归档流程：混合多链接重试只处理失败项，缺图与省略配图标记且保留完整副本', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-mixed-');
  const vault = await openVault(vaultDir);
  const calls = [];
  let flakyAttempts = 0;
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async url => {
      calls.push(url);
      if (url.endsWith('/flaky')) {
        flakyAttempts++;
        if (flakyAttempts === 1) throw Object.assign(new Error('http'), { code: 'http_503' });
      }
      if (url.endsWith('/partial')) {
        return fakeArticle({
          title: '部分配图',
          images: [
            { alt: '好图', src: 'https://blog.qatopic.dev/good.png' },
            { alt: '坏图', src: 'https://blog.qatopic.dev/bad.png' }
          ],
          omittedImages: 1,
          blocks: [
            { type: 'paragraph', text: '这是一篇带有配图缺失与超限的合成正文，足够长来通过检查。' },
            { type: 'image', imageIndex: 0 },
            { type: 'image', imageIndex: 1 }
          ]
        });
      }
      return fakeArticle({ title: '成功文章' });
    },
    fetchImage: async url => {
      if (url.endsWith('/bad.png')) throw Object.assign(new Error('blocked'), { code: 'blocked_address' });
      return { type: 'image/png', body: png, size: png.length, sha256: pngHash };
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const mixedId = crypto.randomUUID();
  const mixedText = '混合 https://blog.qatopic.dev/good?token=secret#f，https://blog.qatopic.dev/flaky';
  const posted = await sendMessage(env, { id: mixedId, text: mixedText });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.queued, 2);
  let activity = await waitForLink(env, mixedId, link => link.status === 'saved' || link.status === 'failed');
  assert.deepEqual(activity.links.map(link => link.status), ['saved', 'failed']);
  assert.equal(activity.links[1].reason, '网站返回错误（HTTP 503）。');
  const goodCalls = calls.filter(url => url.endsWith('/good?token=secret#f')).length;
  assert.equal(goodCalls, 1);
  const goodSnapshot = activity.links[0].snapshotId;
  const retried = await api(env, `/api/messages/${mixedId}/archive/retry`, {
    method: 'POST', json: { revision: activity.revision }
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual(retried.body.links.map(link => link.status), ['saved', 'pending']);
  activity = await waitForLink(env, mixedId, link => link.status === 'saved');
  assert.equal(activity.links[0].snapshotId, goodSnapshot, '成功链接不被重新抓取或覆盖');
  assert.equal(calls.filter(url => url.endsWith('/good?token=secret#f')).length, 1);
  assert.equal(flakyAttempts, 2);
  assert.equal(activity.links[1].snapshotId === goodSnapshot, false);

  const partialId = crypto.randomUUID();
  const partialPosted = await sendMessage(env, {
    id: partialId, text: '缺图标明 https://blog.qatopic.dev/partial'
  });
  assert.equal(partialPosted.status, 201, JSON.stringify(partialPosted.body));
  const partialActivity = await waitForLink(env, partialId, link => link.status === 'partial');
  assert.equal(partialActivity.links[0].missingImages, 2);
  const snapshot = await api(env, '/api/archives/' + partialActivity.links[0].snapshotId);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.partial, true);
  assert.equal(snapshot.body.imageCount, 1);
  assert.equal(snapshot.body.missingImages, 2);
  assert.equal(snapshot.body.omittedImages, 1);
  assert.equal(snapshot.body.images[0].status, 'saved');
  assert.match(snapshot.body.images[0].url, /^\/api\/archives\/[0-9a-f-]+\/images\/0$/);
  assert.equal(snapshot.body.images[1].status, 'missing');
  assert.equal(snapshot.body.images[1].message, '不是可访问的公网地址。');
  const image = await api(env, snapshot.body.images[0].url);
  assert.equal(image.status, 200);
  assert.deepEqual(image.body, png);
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  await archive.close();
});

test('归档指令、手动转存、历史记录、队列故障与账号隔离', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-intent-');
  const vault = await openVault(vaultDir);
  const calls = [];
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async url => {
      calls.push(url);
      return fakeArticle({ title: '手动转存' });
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };

  const optId = crypto.randomUUID();
  const optOut = await sendMessage(env, { id: optId, text: '只留网址 https://blog.qatopic.dev/optout?x=1' });
  assert.equal(optOut.body.archive.intent, 'opted_out');
  assert.equal(optOut.body.archive.queued, 0);
  let activity = (await api(env, `/api/messages/${optId}/activity`)).body;
  assert.equal(activity.links[0].status, 'opted_out');
  assert.equal(activity.links[0].canArchive, true);
  assert.equal(calls.length, 0);
  const manual = await api(env, `/api/messages/${optId}/archive`, {
    method: 'POST', json: { revision: activity.revision, linkIndex: 0 }
  });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.links[0].status, 'pending');
  await waitForLink(env, optId, link => link.status === 'saved');
  assert.equal(calls.length, 1);
  const optSnapshotId = (await api(env, `/api/messages/${optId}/activity`)).body.links[0].snapshotId;
  assert.equal(optSnapshotId.length, 36);

  const noOpenId = crypto.randomUUID();
  const noOpen = await sendMessage(env, { id: noOpenId, text: '别打开 https://blog.qatopic.dev/noopen' });
  assert.equal(noOpen.body.archive.intent, 'opted_out');
  const questionId = crypto.randomUUID();
  const question = await sendMessage(env, { id: questionId, text: '要不要打开 https://blog.qatopic.dev/question' });
  assert.equal(question.body.archive.intent, 'ambiguous_instruction');
  assert.equal((await api(env, `/api/messages/${questionId}/activity`)).body.links[0].status, 'unclear');
  assert.equal(calls.length, 1);

  const saveOnlyId = crypto.randomUUID();
  const saveOnly = await sendMessage(env, { id: saveOnlyId, text: '只保存，不分析 https://blog.qatopic.dev/saveonly' });
  assert.equal(saveOnly.body.archive.intent, 'save_only');
  assert.equal(saveOnly.body.archive.queued, 1);
  await waitForLink(env, saveOnlyId, link => link.status === 'saved');

  // 历史笔记（直接写入 Vault，不经过新消息提交）不触发抓取，只能手动转存。
  const historicalId = crypto.randomUUID();
  const historicalText = '历史笔记 https://blog.qatopic.dev/historical';
  await vault.saveMessage({
    id: historicalId, text: historicalText, category: '随记', parentId: null, chapterId: null,
    attachments: [], images: []
  });
  await vault.consumeArchiveOutbox(historicalId);
  const before = calls.length;
  const historyActivity = await api(env, `/api/messages/${historicalId}/activity`);
  assert.equal(historyActivity.status, 200);
  assert.equal(historyActivity.body.links[0].status, 'not_queued');
  assert.equal(historyActivity.body.links[0].canArchive, true);
  assert.equal(calls.length, before);
  const manualHistory = await api(env, `/api/messages/${historicalId}/archive`, {
    method: 'POST', json: { revision: historyActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(manualHistory.status, 200);
  await waitForLink(env, historicalId, link => link.status === 'saved');
  assert.equal(calls.length, before + 1);

  // 静态非公网/带认证信息的链接不登记任务也不联网。
  const blockedId = crypto.randomUUID();
  const blocked = await sendMessage(env, {
    id: blockedId,
    text: '这些不抓 http://127.0.0.1:9/a，https://user:pass@blog.qatopic.dev/b，https://example.com/c'
  });
  assert.equal(blocked.status, 201);
  assert.equal(blocked.body.archive.queued, 0);
  const blockedActivity = (await api(env, `/api/messages/${blockedId}/activity`)).body;
  assert.deepEqual(blockedActivity.links.map(link => link.status), ['failed', 'failed', 'failed']);
  assert.deepEqual(blockedActivity.links.map(link => link.errorCode), ['blocked_address', 'credentials_url', 'blocked_hostname']);
  assert.deepEqual(blockedActivity.links.map(link => link.canRetry), [false, false, false]);
  assert.equal(calls.length, before + 1);

  // 账号隔离：其他账号看不到状态、副本、配图，也不能重试或手动转存。
  const isolatedId = crypto.randomUUID();
  const isolated = await sendMessage(env, {
    owner: 'owner-a', id: isolatedId, text: '隔离账户 https://blog.qatopic.dev/isolated'
  });
  assert.equal(isolated.status, 201, JSON.stringify(isolated.body));
  const isolatedActivity = await waitForLink(
    { JOURNAL: vault, ARCHIVE: archive.capability }, isolatedId, link => link.status === 'saved', 4000, 'owner-a'
  );
  const isolatedSnapshot = isolatedActivity.links[0].snapshotId;
  assert.equal((await api(env, `/api/messages/${isolatedId}/activity`, { owner: 'owner-b' })).status, 404);
  assert.equal((await api(env, `/api/archives/${isolatedSnapshot}`, { owner: 'owner-b' })).status, 404);
  assert.equal((await api(env, `/api/archives/${isolatedSnapshot}/images/0`, { owner: 'owner-b' })).status, 404);
  assert.equal((await api(env, `/api/messages/${isolatedId}/archive/retry`, {
    owner: 'owner-b', method: 'POST', json: { revision: isolatedActivity.revision }
  })).status, 404);
  assert.equal((await api(env, `/api/messages/${isolatedId}/archive`, {
    owner: 'owner-b', method: 'POST', json: { revision: isolatedActivity.revision, linkIndex: 0 }
  })).status, 404);
  assert.equal((await api(env, `/api/archives/${isolatedSnapshot}`, { owner: 'owner-a' })).status, 200);
  await archive.close();

  // 队列故障：归档目录不可用时不撤销记事，返回单独提示；修复后可手动转存。
  const brokenDir = await tempDir(t, 'shiji-archive-broken-');
  const brokenVault = await openVault(brokenDir);
  await writeFile(path.join(brokenDir, 'archives'), 'blocked');
  const broken = await openArchive({ vault: brokenVault, vaultRoot: brokenVault.rootPath(), fetchArticle: async () => fakeArticle() });
  assert.ok(broken.initError);
  const brokenEnv = { JOURNAL: brokenVault, ARCHIVE: broken.capability };
  const brokenId = crypto.randomUUID();
  const savedMessage = await sendMessage(brokenEnv, { id: brokenId, text: '写一条 https://blog.qatopic.dev/queued' });
  assert.equal(savedMessage.status, 201);
  assert.equal(savedMessage.body.archive.ok, false);
  assert.match(savedMessage.body.archive.notice, /消息已保存.*未能排队/);
  const listed = await api(brokenEnv, '/api/messages');
  assert.ok(listed.body.messages.some(message => message.id === brokenId));
  assert.equal((await api(brokenEnv, `/api/messages/${brokenId}/activity`)).status, 503);
  await rm(path.join(brokenDir, 'archives'), { force: true });
  const recoveredActivity = await api(brokenEnv, `/api/messages/${brokenId}/activity`);
  assert.equal(recoveredActivity.status, 200);
  assert.equal(recoveredActivity.body.links[0].status, 'not_queued');
  const manualRecovered = await api(brokenEnv, `/api/messages/${brokenId}/archive`, {
    method: 'POST', json: { revision: recoveredActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(manualRecovered.status, 200);
  await waitForLink(brokenEnv, brokenId, link => link.status === 'saved');
  await broken.close();
});

test('归档恢复：保存与派发之间中断由提交标记补发，等权重试 200 同样补建且不重复抓取', async t => {
  const crashDir = await tempDir(t, 'shiji-archive-save-dispatch-');
  const crashVault = await openVault(crashDir);
  const crashId = crypto.randomUUID();
  const crashText = '保存后中断 https://blog.qatopic.dev/crash?token=secret#frag';
  await crashVault.saveMessage({
    id: crashId, text: crashText, category: '随手聊', parentId: null, chapterId: null, attachments: [], images: []
  });
  let crashCalls = 0;
  const crashArchive = await openArchive({
    vault: crashVault, vaultRoot: crashVault.rootPath(),
    fetchArticle: async () => {
      crashCalls++;
      return fakeArticle({ title: '恢复文章', sourceUrl: 'https://blog.qatopic.dev/crash' });
    }
  });
  t.after(() => crashArchive.close());
  const crashEnv = { JOURNAL: crashVault, ARCHIVE: crashArchive.capability };
  await sleep(80);
  assert.equal(crashCalls, 1);
  const crashActivity = await waitForLink(crashEnv, crashId, link => link.status === 'saved');
  assert.match(crashActivity.links[0].snapshotId, /^[0-9a-f-]{36}$/);
  await crashArchive.close();

  const retryDir = await tempDir(t, 'shiji-archive-save-retry-');
  const retryVault = await openVault(retryDir);
  const retryId = crypto.randomUUID();
  const retryText = '响应丢失重试 https://blog.qatopic.dev/retry-crash?token=secret';
  const first = await sendMessage({ JOURNAL: retryVault }, { id: retryId, text: retryText });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal('archive' in first.body, false);
  let retryCalls = 0;
  const retryArchive = await openArchive({
    vault: retryVault, vaultRoot: retryVault.rootPath(),
    fetchArticle: async () => {
      retryCalls++;
      return fakeArticle({ title: '重试恢复文章', sourceUrl: 'https://blog.qatopic.dev/retry-crash' });
    }
  });
  t.after(() => retryArchive.close());
  const retryEnv = { JOURNAL: retryVault, ARCHIVE: retryArchive.capability };
  const replay = await sendMessage(retryEnv, { id: retryId, text: retryText });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  await sleep(80);
  assert.equal(retryCalls, 1);
  const retryActivity = await waitForLink(retryEnv, retryId, link => link.status === 'saved');
  assert.match(retryActivity.links[0].snapshotId, /^[0-9a-f-]{36}$/);
  await retryArchive.close();

  // 外部直接写入的历史 Markdown 没有提交标记，启动后不得自动抓取。
  const historyDir = await tempDir(t, 'shiji-archive-history-');
  const historyVault = await openVault(historyDir);
  const historyId = crypto.randomUUID();
  const historyText = '旧笔记 https://blog.qatopic.dev/history';
  await historyVault.saveMessage({
    id: historyId, text: historyText, category: '旧思', parentId: null, chapterId: null, attachments: [], images: []
  });
  await historyVault.consumeArchiveOutbox(historyId);
  let historyCalls = 0;
  const historyArchive = await openArchive({
    vault: historyVault, vaultRoot: historyVault.rootPath(),
    fetchArticle: async () => {
      historyCalls++;
      return fakeArticle({ title: '历史文章' });
    }
  });
  t.after(() => historyArchive.close());
  const historyEnv = { JOURNAL: historyVault, ARCHIVE: historyArchive.capability };
  await sleep(80);
  assert.equal(historyCalls, 0);
  const historyActivity = await api(historyEnv, `/api/messages/${historyId}/activity`);
  assert.equal(historyActivity.body.links[0].status, 'not_queued');
  await historyArchive.close();
});

test('归档恢复：清理暂存与孤儿快照、恢复 running 任务，旧结果不覆盖新版本', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-recover-');
  const vault = await openVault(vaultDir);
  const messageId = crypto.randomUUID();
  await vault.saveMessage({
    id: messageId, text: '恢复测试 https://blog.qatopic.dev/recover', category: '随手聊',
    parentId: null, chapterId: null, attachments: [], images: []
  });
  const current = await vault.readRecord(messageId);
  let first = await openArchive({ vault, vaultRoot: vault.rootPath(), fetchArticle: async () => fakeArticle() });
  const env = { JOURNAL: vault, ARCHIVE: first.capability };
  const form = new FormData();
  form.set('id', messageId);
  form.set('text', '恢复测试 https://blog.qatopic.dev/recover');
  form.set('category', '随手聊');
  await first.capability.submitMessage({
    scope: 'local-owner', messageId,
    message: { id: messageId, text: current.row.text, category: current.row.category, createdAt: current.row.created_at }
  });
  await waitForLink(env, messageId, link => link.status === 'saved');
  await first.close();

  // 模拟下载中崩溃留下的 running 任务、暂存目录与未发布快照。
  const dbFile = path.join(vaultDir, 'archives', 'state.sqlite');
  const db = new DatabaseSync(dbFile);
  db.prepare("UPDATE archive_jobs SET state='running', started_at=?, snapshot_id=NULL WHERE message_id=?").run(new Date().toISOString(), messageId);
  db.prepare("DELETE FROM archive_publications WHERE message_id=?").run(messageId);
  db.close();
  const orphanSnapshot = crypto.randomUUID();
  await mkdir(path.join(vaultDir, 'archives', 'snapshots', orphanSnapshot), { recursive: true });
  await writeFile(path.join(vaultDir, 'archives', 'snapshots', orphanSnapshot, 'manifest.json'), '{}');
  const orphanStaging = `${crypto.randomUUID()}-1-${crypto.randomUUID()}`;
  await mkdir(path.join(vaultDir, 'archives', 'staging', orphanStaging), { recursive: true });
  await writeFile(path.join(vaultDir, 'archives', 'staging', orphanStaging, 'manifest.json'), '{}');

  const recovered = await openArchive({
    vault, vaultRoot: vault.rootPath(), fetchArticle: async () => fakeArticle({ title: '恢复后的标题' })
  });
  const env2 = { JOURNAL: vault, ARCHIVE: recovered.capability };
  const activity = await waitForLink(env2, messageId, link => link.status === 'saved');
  assert.notEqual(activity.links[0].title, undefined);
  const snapshot = await api(env2, '/api/archives/' + activity.links[0].snapshotId);
  assert.equal(snapshot.body.title, '恢复后的标题');
  await assert.rejects(lstat(path.join(vaultDir, 'archives', 'staging', orphanStaging)));
  await assert.rejects(lstat(path.join(vaultDir, 'archives', 'snapshots', orphanSnapshot)));
  await recovered.close();

  // 存储层：尝试用更旧 attempt 发布时不得覆盖较新的快照。
  const store = await openArchiveStore(vault.rootPath());
  try {
    const now = new Date().toISOString();
    const storeMessage = crypto.randomUUID();
    await vault.saveMessage({
      id: storeMessage, text: '存储顺序 https://blog.qatopic.dev/order', category: '随手聊',
      parentId: null, chapterId: null, attachments: [], images: []
    });
    const record = await vault.readRecord(storeMessage);
    store.recordIntents({
      scope: 'local-owner', messageId: storeMessage, revision: record.revision, createdAt: record.row.created_at,
      now, intents: [{ linkIndex: 0, jobKind: 'article', url: 'https://blog.qatopic.dev/order', displayUrl: 'https://blog.qatopic.dev/order' }]
    });
    const job = store.claimNextJob(now);
    const firstSnapshot = crypto.randomUUID();
    const staging1 = await store.createStagingDir(job.id, job.attempt);
    await store.writeStagingFile(staging1, 'manifest.json', Buffer.from(JSON.stringify({ version: 1, id: firstSnapshot })));
    const published = await store.publishStagedSnapshot({
      stagingPath: staging1, snapshotId: firstSnapshot, jobId: job.id, attempt: 1,
      state: 'saved', title: '旧标题', missingImages: 0, imageCount: 0, publishedAt: now, now
    });
    assert.equal(published.ok, true);
    const newerSnapshot = crypto.randomUUID();
    const db2 = new DatabaseSync(dbFile);
    db2.prepare("UPDATE archive_publications SET attempt=2, snapshot_id=?, title='新标题' WHERE message_id=?").run(newerSnapshot, storeMessage);
    db2.prepare("UPDATE archive_jobs SET state='running' WHERE id=?").run(job.id);
    db2.close();
    const staging2 = await store.createStagingDir(job.id, 1);
    await store.writeStagingFile(staging2, 'manifest.json', Buffer.from(JSON.stringify({ version: 1, id: crypto.randomUUID() })));
    const older = await store.publishStagedSnapshot({
      stagingPath: staging2, snapshotId: crypto.randomUUID(), jobId: job.id, attempt: 1,
      state: 'saved', title: '旧结果', missingImages: 0, imageCount: 0, publishedAt: now, now
    });
    assert.equal(older.ok, false);
    assert.equal(older.reason, 'superseded');
    const publication = store.getPublicationByKey({
      scope: 'local-owner', messageId: storeMessage, revision: record.revision, linkIndex: 0, jobKind: 'article'
    });
    assert.equal(publication.snapshot_id, newerSnapshot);
    assert.equal(publication.title, '新标题');
  } finally {
    store.close();
  }
});

test('本机服务：Vault 模式注入归档能力与私有目录，SQLite 模式不受影响，队列故障仍可记事', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-server-');
  const server = await startJournal(t, { JOURNAL_VAULT: vaultDir });
  const send = async text => {
    const form = new FormData();
    form.set('id', crypto.randomUUID());
    form.set('text', text);
    form.set('category', '随手聊');
    const response = await fetch(server.base + '/api/messages', { method: 'POST', body: form });
    return { status: response.status, body: await response.json() };
  };
  const listed = await (await fetch(server.base + '/api/messages')).json();
  assert.equal(listed.capabilities.archive, true);
  assert.equal(listed.capabilities.conclusions, true);
  const posted = await send('以后复盘用 https://example.com/post?token=secret');
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.archive.ok, true);
  assert.equal(posted.body.archive.queued, 0);
  const activity = await (await fetch(server.base + `/api/messages/${posted.body.message.id}/activity`)).json();
  assert.equal(activity.links[0].status, 'failed');
  assert.equal(activity.links[0].reason, '不是可访问的公网地址。');
  const snapshot = await fetch(server.base + '/api/archives/' + crypto.randomUUID());
  assert.equal(snapshot.status, 404);
  assert.equal(server.stderr().includes('token=secret'), false);
  const archives = path.join(vaultDir, 'archives');
  const files = await readdir(archives);
  assert.ok(files.includes('state.sqlite'));
  assert.ok(files.includes('snapshots'));
  if (process.platform !== 'win32') {
    assert.equal((await stat(archives)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(archives, 'snapshots'))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(archives, 'state.sqlite'))).mode & 0o777, 0o600);
  }
  await server.stop();
  const restarted = await startJournal(t, { JOURNAL_VAULT: vaultDir });
  const persisted = await (await fetch(restarted.base + `/api/messages/${posted.body.message.id}/activity`)).json();
  assert.equal(persisted.links[0].status, 'failed');
  await restarted.stop();

  // 归档目录损坏：服务仍启动，记事成功并单独返回排队失败提示。
  const brokenVault = await tempDir(t, 'shiji-archive-server-broken-');
  await mkdir(brokenVault, { recursive: true });
  await writeFile(path.join(brokenVault, 'archives'), 'blocked');
  const broken = await startJournal(t, { JOURNAL_VAULT: brokenVault });
  const form = new FormData();
  form.set('id', crypto.randomUUID());
  form.set('text', '队列失败也要记事 https://blog.qatopic.dev/x');
  form.set('category', '随手聊');
  const response = await fetch(broken.base + '/api/messages', { method: 'POST', body: form });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  assert.equal(payload.archive.ok, false);
  assert.match(payload.archive.notice, /消息已保存.*未能排队/);
  const brokenListed = await (await fetch(broken.base + '/api/messages')).json();
  assert.ok(brokenListed.messages.some(message => message.id === payload.message.id));
  assert.match(broken.stderr(), /journal_archive_init_error/);
  await broken.stop();

  // SQLite 模式：无归档能力，行为保持原样。
  const dataDir = await tempDir(t, 'shiji-archive-sqlite-');
  const sqlite = await startJournal(t, { JOURNAL_DATA: dataDir });
  const sqliteListed = await (await fetch(sqlite.base + '/api/messages')).json();
  assert.equal(sqliteListed.capabilities.archive, false);
  assert.equal((await fetch(sqlite.base + '/api/messages/' + crypto.randomUUID() + '/activity')).status, 404);
  const sqliteForm = new FormData();
  sqliteForm.set('id', crypto.randomUUID());
  sqliteForm.set('text', 'SQLite 记录 https://blog.qatopic.dev/x');
  sqliteForm.set('category', '随手聊');
  const sqliteResponse = await fetch(sqlite.base + '/api/messages', { method: 'POST', body: sqliteForm });
  const sqlitePayload = await sqliteResponse.json();
  assert.equal(sqliteResponse.status, 201, JSON.stringify(sqlitePayload));
  assert.equal('archive' in sqlitePayload, false);
  const sqliteFiles = await readdir(dataDir);
  assert.ok(sqliteFiles.includes('journal.sqlite'));
  assert.equal(sqliteFiles.includes('archives'), false);
  await sqlite.stop();
});
