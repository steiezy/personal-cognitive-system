import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { handleApi } from '../api.mjs';
import { extractArticle } from '../archive-extract.mjs';
import {
  ARCHIVE_LIMITS, ArchiveFetchError, fetchArticlePage, fetchImageResource, fetchPublicResource, resolveShortLinkUrl
} from '../archive-fetch.mjs';
import { extractMessageLinks } from '../archive-links.mjs';
import {
  MIHOMO_DNS_SERVERS, MIHOMO_UPSTREAM, createRestrictedProxy
} from '../archive-network-proxy.mjs';
import {
  classifyPlatformWorkFiles, createPlatformAdapter, parsePlatformMetadataOutput,
  PLATFORM_ADAPTER_LIMITS, platformUsageViolation
} from '../archive-platform-adapter.mjs';
import {
  imageBatchError, MAX_IMAGE_REQUEST_OVERHEAD, MAX_IMAGE_SIZE, MAX_TOTAL_IMAGE_SIZE
} from '../images.mjs';
import {
  isYoutubeCookieDomain, normalizePlatformCandidates, recognizePlatformLink, selectPlatformFormat,
  validateYouTubeCookieText, YOUTUBE_COOKIES_MAX_BYTES
} from '../archive-platform.mjs';
import { displayUrl, isPublicAddress, validateUrlSyntax } from '../archive-policy.mjs';
import { openArchive, videoStorageBudget } from '../archive.mjs';
import { openArchiveStore } from '../archive-store.mjs';
import { isIsoBmffMp4, parseVideoProbe, parseVideoProgress } from '../archive-video.mjs';
import { createMockTransport } from './helpers/archive-qa-mock.mjs';
import { createVideoTransport } from './helpers/archive-qa-video.mjs';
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
  if (type.startsWith('image/') || type.startsWith('video/')) {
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

const RICH_CODE = '    function Profile() {\n\treturn <img src="/avatar.png" />;\n    }';
function richTutorialHtml({ title = 'React 教程：思考方式', heading = 'React 教程：思考方式' } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<meta property="og:type" content="website">
<meta name="description" content="一篇中文 React 教程，介绍组件拆分与状态组织。">
<meta name="author" content="教程作者"><meta property="article:published_time" content="2025-03-01T10:00:00Z"></head>
<body><header><nav><a href="/">首页</a><a href="/learn/">教程</a></nav></header>
<main><article>
<h1>${heading}</h1>
<p>这是一篇中文教程的引言段落，介绍如何从设计稿拆分组件并组织界面状态。可以阅读<a href="/learn/next">下一步教程</a>，也可以参考<a href="javascript:alert(1)">不安全的链接</a>，以及<a href="https://user:pass@blog.qatopic.dev/private">带凭据链接</a>。</p>
<h2>从设计稿开始</h2>
<p>组件是界面的一部分，每个组件有自己的结构和行为。拆分成更小的部分能帮助你逐步建立清晰的状态模型，并让每一部分都更容易测试和维护。</p>
<blockquote><p>界面是状态的函数。</p></blockquote>
<pre><code>${RICH_CODE.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</code></pre>
<pre><code>${RICH_CODE.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</code></pre>
<h2>数据流与表格</h2>
<ol><li>先列出所有视觉状态</li><li>再确定状态由谁持有</li></ol>
<table><caption>表：概念速查</caption><thead><tr><th>概念</th><th>说明</th></tr></thead><tbody><tr><td>组件</td><td>可复用的界面单元</td></tr><tr><td>状态</td><td>随交互变化的数据</td></tr></tbody></table>
<figure><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/real.png" alt="组件示意图"><figcaption>图注：组件树结构</figcaption></figure>
<p>结尾段落继续说明练习步骤和注意事项，内容足够长用于通过正文长度检查并保持段落顺序。</p>
</article></main></body></html>`;
}
const GO_HOME_HTML = `<!doctype html><html><head><title>The Go Programming Language</title>
<meta name="description" content="Go is an open source programming language that makes it easy to build simple, reliable, and efficient software."></head>
<body><header><nav><a href="/">Home</a><a href="/doc/">Docs</a><a href="/pkg/">Packages</a></nav></header>
<main><section><h1>The Go Programming Language</h1><p>Go is an open source programming language that makes it easy to build simple, reliable, and efficient software. It is expressive, concise, clean, and efficient. Its concurrency mechanisms make it easy to write programs that get the most out of multicore machines, while its novel type system enables flexible and modular program construction.</p><a href="/learn/">Get Started</a><a href="/doc/install/">Download</a></section>
<ul class="Home-cards"><li><a href="/learn/"><h3>Learn</h3><p>Get started with Go.</p></a></li><li><a href="/doc/"><h3>Docs</h3><p>Documentation.</p></a></li><li><a href="/pkg/"><h3>Packages</h3><p>Libraries.</p></a></li><li><a href="/play/"><h3>Playground</h3><p>Run Go code.</p></a></li><li><a href="/blog/"><h3>Blog</h3><p>News.</p></a></li><li><a href="/talks/"><h3>Talks</h3><p>Videos.</p></a></li></ul>
<section><h2>Why Go</h2><div class="feature"><h3>Fast</h3><p>Fast is a core reason teams choose Go for backend services and command line tools.</p></div><div class="feature"><h3>Simple</h3><p>Simple is a core reason teams choose Go for backend services and command line tools.</p></div><div class="feature"><h3>Concurrent</h3><p>Concurrent is a core reason teams choose Go for backend services and command line tools.</p></div><div class="feature"><h3>Safe</h3><p>Safe is a core reason teams choose Go for backend services and command line tools.</p></div></section></main></body></html>`;
const DIRECTORY_HTML = `<!doctype html><html><head><title>文章目录 - 技术笔记</title><meta name="description" content="全部文章"></head>
<body><header><nav><a href="/">首页</a><a href="/blog/">博客</a></nav></header><main><h1>文章目录</h1><section class="posts">${Array.from({ length: 12 }, (_, i) => `<article class="post-card"><h2><a href="/posts/${i}">用 Go 构建第 ${i} 个服务</a></h2><time datetime="2025-01-${String(i + 1).padStart(2, '0')}">2025-01-${String(i + 1).padStart(2, '0')}</time><p>这篇较长的摘要介绍工程实践的细节和步骤，帮助读者理解第 ${i} 篇文章的核心内容与背景。</p><a href="/posts/${i}">阅读全文</a></article>`).join('')}</section></main></body></html>`;
const TOOL_HTML = `<!doctype html><html><head><title>JSON 格式化工具</title><meta name="description" content="在线 JSON 格式化与校验"></head>
<body><main><h1>JSON 格式化工具</h1><p>这是一个在线 JSON 格式化与校验工具，支持格式化、压缩、转义和校验等常用操作，适合开发者在浏览器中快速处理接口返回的数据内容。</p><p>所有处理都在本地浏览器完成，不会上传你的数据。你可以粘贴任意 JSON 文本然后选择需要的操作。</p><p>如果遇到语法错误，工具会提示所在行号和原因，方便你定位问题并修正。</p><form><textarea name="input" placeholder="输入 JSON"></textarea><select name="mode"><option>格式化</option><option>压缩</option></select><button type="button">执行</button></form></main></body></html>`;
const AMBIGUOUS_HTML = `<!doctype html><html><head><title>页面说明</title></head><body><main><h1>页面说明</h1><p>这是一段足够长的页面说明文字，用于验证信息不足时暂不确定页面性质，不会自动存成文章或书签。</p><p>第二段继续补充说明，但整体没有足够信号判断这是单篇文章还是其他页面。</p></main></body></html>`;
const PAIR_DIRECTORY_HTML = `<!doctype html><html><head><title>更新列表 - 合成站</title><meta name="description" content="全部更新"></head><body><header><nav><a href="/">首页</a></nav></header><main><div class="entries">${Array.from({ length: 6 }, (_, i) => `<p class="entry-title"><a href="/updates/item-${i}">第 ${i + 1} 篇更新标题</a>，<span class="date">2025-06-0${i + 1}</span><br><span class="byline">合成作者</span></p>\n<p class="entry-summary">这是第 ${i + 1} 篇更新的简短摘要，说明文章主题和主要内容。</p>`).join('')}</div></main></body></html>`;

function relatedEssayHtml({ extra = '', head = '', author = true, auxTag = 'section', auxAttrs = 'class="related"', inlineCodeSummary = false } = {}) {
  const tail = inlineCodeSummary ? '<code>链接</code>' : '链接';
  return `<!doctype html><html><head><title>关于写作的思考</title>${head}${author ? '<meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-01T08:00:00Z">' : ''}</head><body><main><article><h1>关于写作的思考</h1>
<p>第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容。</p>
<p>第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。</p>
<p>第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。</p>
<p>第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。</p>
${extra}<${auxTag} ${auxAttrs}><h2>相关阅读</h2>${Array.from({ length: 4 }, (_, i) => `<h3><a href="/related/${i}">相关文章 ${i}</a></h3><p>这是第 ${i} 篇相关文章的摘要说明，介绍主题内容与阅读要点，长度足够。${tail}</p>`).join('')}</${auxTag}>
</article></main></body></html>`;
}

function updatesDirectoryHtml({ wrapper = '', head = '', cardTime = false } = {}) {
  const pairs = Array.from({ length: 6 }, (_, i) =>
    `<h3><a href="/u/${i}">更新条目 ${i}</a></h3><p>${cardTime ? '<time datetime="2025-07-01">2025-07-01</time> ' : ''}这是第 ${i} 条更新的摘要说明，介绍本次发布的内容与改进细节，长度足够。</p>`).join('');
  const list = wrapper ? `<${wrapper}>${pairs}</${wrapper.split(' ')[0]}>` : pairs;
  return `<!doctype html><html><head>${head || '<title>更新记录 - 合成站</title><meta name="description" content="全部更新记录">'}</head><body><main><h1>全部更新</h1>${list}</main></body></html>`;
}

function layoutWrapperEssayHtml(wrapper) {
  const tag = wrapper.split(' ')[0];
  return `<!doctype html><html><head><title>关于写作的思考</title><meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-01T08:00:00Z"></head><body><main><${wrapper}><article><h1>关于写作的思考</h1>
<p>第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容。</p>
<p>第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。</p>
<p>第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。</p>
<p>第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。</p>
</article></${tag}></main></body></html>`;
}

function linkedSectionsEssayHtml({ author = true } = {}) {
  const head = author ? '<meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-01T08:00:00Z">' : '';
  const sections = Array.from({ length: 4 }, (_, i) =>
    `<h2><a href="#s${i + 1}">第 ${i + 1} 节 写作方法</a></h2><p>第 ${i + 1} 节正文内容，继续说明写作练习的方法与注意事项，内容足够长用于通过正文抽取长度检查并保持段落独立。</p>`).join('');
  return `<!doctype html><html><head><title>写作方法</title>${head}</head><body><main><article><h1>写作方法</h1>${sections}</article></main></body></html>`;
}

function createTransport(routes, { delayMs = 0 } = {}) {
  const requests = [];
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const request = (options, callback) => {
    requests.push(options);
    const req = new EventEmitter();
    let destroyed = false;
    let timer = null;
    req.destroy = () => {
      destroyed = true;
      if (timer) { clearTimeout(timer); timer = null; }
    };
    req.end = () => {
      setImmediate(() => {
        if (destroyed) return;
        const url = new URL(options.path, 'https://' + options.hostname);
        const entry = routes[url.pathname];
        const route = typeof entry === 'function' ? entry(url) : entry;
        if (!route) {
          const response = Readable.from([Buffer.from('missing')]);
          response.statusCode = 404;
          response.headers = { 'content-type': 'text/plain' };
          response.complete = true;
          response.destroy = () => {};
          callback(response);
          return;
        }
        if (route.hang) return;
        const deliver = () => {
          if (destroyed) return;
          const response = Readable.from([route.body ?? Buffer.alloc(0)]);
          response.statusCode = route.status ?? 200;
          response.headers = route.headers ?? { 'content-type': 'text/html; charset=utf-8' };
          response.complete = true;
          response.destroy = () => { destroyed = true; };
          callback(response);
        };
        const wait = route.delay ?? delayMs;
        if (wait > 0) timer = setTimeout(deliver, wait);
        else deliver();
      });
    };
    return req;
  };
  return { requests, lookup, request };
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

test('归档策略：链接提取与公网地址限制', () => {
  const links = extractMessageLinks('以后复盘用 https://blog.qatopic.dev/a?x=1，和 https://blog.qatopic.dev/b. 以及 (https://blog.qatopic.dev/c)');
  assert.deepEqual(links.map(link => link.raw), [
    'https://blog.qatopic.dev/a?x=1', 'https://blog.qatopic.dev/b', 'https://blog.qatopic.dev/c'
  ]);
  assert.deepEqual(links.map(link => link.linkIndex), [0, 1, 2]);
  const annotated = extractMessageLinks('只留网址：「https://blog.qatopic.dev/a」；别打开（https://blog.qatopic.dev/b）…要不要看 https://blog.qatopic.dev/c？');
  assert.deepEqual(annotated.map(link => link.raw), [
    'https://blog.qatopic.dev/a', 'https://blog.qatopic.dev/b', 'https://blog.qatopic.dev/c'
  ]);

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
  const emptyPage = await fetchArticlePage('https://blog.qatopic.dev/empty', {
    lookup: publicLookup,
    request: mockRequest(() => ({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html><body><p>短</p></body></html>') }))
  });
  assert.equal(emptyPage.kind, 'uncertain');
  assert.equal(emptyPage.reasonCode, 'extraction_unreliable');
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
  assert.equal(editedActivity.body.links[0].status, 'uncertain');
  assert.equal(editedActivity.body.links[0].errorCode, 'not_classified');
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

  // 附言不再影响归档：所有明确要求不转存、只留网址、问句、只保存的写法都正常排队。
  for (const text of [
    '只留网址 https://blog.qatopic.dev/plain?x=1',
    '别打开 https://blog.qatopic.dev/plain?x=2',
    '要不要打开 https://blog.qatopic.dev/plain?x=3',
    '只保存，不分析 https://blog.qatopic.dev/plain?x=4',
    '（https://blog.qatopic.dev/plain?x=5）'
  ]) {
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, { id, text });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal('intent' in posted.body.archive, false);
    assert.equal(posted.body.archive.queued, 1);
    await waitForLink(env, id, link => link.status === 'saved');
  }
  assert.equal(calls.length, 5);

  // 历史笔记（直接写入 Vault，不经过新消息提交）不触发抓取，可手动转存或重新判断。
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
  assert.equal(historyActivity.body.links[0].status, 'uncertain');
  assert.equal(historyActivity.body.links[0].errorCode, 'not_classified');
  assert.equal(historyActivity.body.links[0].canArchive, true);
  assert.equal(historyActivity.body.links[0].canRejudge, true);
  assert.equal(calls.length, before);
  const manualHistory = await api(env, `/api/messages/${historicalId}/archive`, {
    method: 'POST', json: { revision: historyActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(manualHistory.status, 200);
  await waitForLink(env, historicalId, link => link.status === 'saved');
  assert.equal(calls.length, before + 1);
  // 已保存链接再次手动转存或重新判断不重新抓取或覆盖。
  const savedAgain = await api(env, `/api/messages/${historicalId}/archive`, {
    method: 'POST', json: { revision: historyActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(savedAgain.status, 200);
  const rejudgeSaved = await api(env, `/api/messages/${historicalId}/archive/rejudge`, {
    method: 'POST', json: { revision: historyActivity.body.revision, linkIndex: 0 }
  });
  assert.equal(rejudgeSaved.status, 200);
  await sleep(30);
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
  assert.equal((await api(env, `/api/messages/${isolatedId}/archive/rejudge`, {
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
  assert.equal(recoveredActivity.body.links[0].status, 'uncertain');
  assert.equal(recoveredActivity.body.links[0].errorCode, 'not_classified');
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
  const crashText = '别打开，只留网址 https://blog.qatopic.dev/crash?token=secret#frag';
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
  const retryText = '只保存，不分析 https://blog.qatopic.dev/retry-crash?token=secret';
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
  assert.equal(historyActivity.body.links[0].status, 'uncertain');
  assert.equal(historyActivity.body.links[0].errorCode, 'not_classified');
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
  db.prepare("DELETE FROM archive_publication_history WHERE message_id=?").run(messageId);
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

test('页面分类：首页、长目录和工具入口为书签，og:type=website 教程为文章，证据不足暂不确定', async () => {
  const transport = createTransport({
    '/': { body: Buffer.from(GO_HOME_HTML) },
    '/blog/': { body: Buffer.from(DIRECTORY_HTML) },
    '/tools/json': { body: Buffer.from(TOOL_HTML) },
    '/learn/thinking-in-react': { body: Buffer.from(richTutorialHtml()) },
    '/updates/': { body: Buffer.from(PAIR_DIRECTORY_HTML) },
    '/posts/essay-related': { body: Buffer.from(relatedEssayHtml()) },
    '/posts/essay-related-code': { body: Buffer.from(relatedEssayHtml({ extra: '<pre><code>const example = 1;</code></pre>' })) },
    '/posts/essay-related-og': { body: Buffer.from(relatedEssayHtml({ head: '<meta property="og:type" content="article">' })) },
    '/posts/essay-related-plain': { body: Buffer.from(relatedEssayHtml({ author: false })) },
    '/posts/essay-recommended': { body: Buffer.from(relatedEssayHtml({ auxTag: 'div', auxAttrs: 'class="recommended-posts"' })) },
    '/posts/essay-recommended-id': { body: Buffer.from(relatedEssayHtml({ auxTag: 'div', auxAttrs: 'id="recommended-posts"' })) },
    '/posts/essay-highlight': { body: Buffer.from(relatedEssayHtml({
      extra: '<pre><code class="language-js"><span class="token keyword">function</span> run() {\n<span class="token comment">  // keep this explanation</span>\n  <span class="token keyword">return</span> 1;\n}</code></pre>',
      auxTag: 'div', auxAttrs: 'class="recommended-posts"'
    })) },
    '/posts/essay-highlight-inline-code': { body: Buffer.from(relatedEssayHtml({
      extra: '<pre><code class="language-js"><span class="token keyword">function</span> run() {\n<span class="token comment">  // keep this explanation</span>\n  <span class="token keyword">return</span> 1;\n}</code></pre>',
      auxTag: 'div', auxAttrs: 'class="recommended-posts"', inlineCodeSummary: true
    })) },
    '/updates-related-dir': { body: Buffer.from(updatesDirectoryHtml({ wrapper: 'section class="related"', head: '<title>相关阅读 - 合成站</title><meta name="description" content="相关文章目录">' })) },
    '/updates-related-id-dir': { body: Buffer.from(updatesDirectoryHtml({ wrapper: 'section id="related-posts"', head: '<title>相关阅读 - 合成站</title><meta name="description" content="相关文章目录">' })) },
    '/updates-author-time-dir': { body: Buffer.from(updatesDirectoryHtml({ head: '<title>更新记录 - 合成站</title><meta name="description" content="全部更新记录"><meta name="author" content="合成作者">', cardTime: true })) },
    '/posts/layout-content-sidebar-wrap': { body: Buffer.from(layoutWrapperEssayHtml('div class="content-sidebar-wrap"')) },
    '/posts/layout-content-sidebar': { body: Buffer.from(layoutWrapperEssayHtml('div class="content-sidebar"')) },
    '/posts/layout-sidebar-content': { body: Buffer.from(layoutWrapperEssayHtml('div class="sidebar-content"')) },
    '/posts/sections-author': { body: Buffer.from(linkedSectionsEssayHtml({ author: true })) },
    '/posts/sections-plain': { body: Buffer.from(linkedSectionsEssayHtml({ author: false })) },
    '/unknown': { body: Buffer.from(AMBIGUOUS_HTML) },
    '/plain-post': { body: Buffer.from('<!doctype html><html><head><title>合成单篇</title></head><body><article><h1>合成单篇</h1><p>第一段合成正文，包含足够多的文字来通过正文抽取阈值，继续补充内容确保可以独立阅读。</p><p>第二段合成正文，用于核对本地副本正文在断开原站后仍然完整可读。</p></article></body></html>') }
  });
  const opts = { lookup: transport.lookup, request: transport.request };
  const home = await fetchArticlePage('https://go.qatopic.dev/', opts);
  assert.equal(home.kind, 'bookmark');
  assert.equal(home.title, 'The Go Programming Language');
  assert.match(home.description, /open source programming language/);
  assert.equal(home.blocks, undefined);
  assert.equal(home.images, undefined);
  const directory = await fetchArticlePage('https://blog.qatopic.dev/blog/', opts);
  assert.equal(directory.kind, 'bookmark');
  assert.equal(directory.title, '文章目录 - 技术笔记');
  assert.equal(directory.blocks, undefined);
  const tool = await fetchArticlePage('https://tools.qatopic.dev/tools/json', opts);
  assert.equal(tool.kind, 'bookmark');
  assert.equal(tool.title, 'JSON 格式化工具');
  assert.equal(tool.description, '在线 JSON 格式化与校验');
  const pairDirectory = await fetchArticlePage('https://site.qatopic.dev/updates/', opts);
  assert.equal(pairDirectory.kind, 'bookmark');
  assert.equal(pairDirectory.title, '更新列表 - 合成站');
  assert.equal(pairDirectory.description, '全部更新');
  assert.equal(pairDirectory.blocks, undefined);
  assert.equal(pairDirectory.images, undefined);
  for (const route of [
    '/posts/essay-related', '/posts/essay-related-code', '/posts/essay-related-og',
    '/posts/essay-related-plain', '/posts/essay-recommended', '/posts/essay-recommended-id'
  ]) {
    const essay = await fetchArticlePage('https://site.qatopic.dev' + route, opts);
    assert.equal(essay.kind, 'article', route);
    assert.ok(essay.blocks.some(block => block.type === 'paragraph' && block.text.includes('第一段正文')), route);
    assert.equal(essay.blocks.some(block => block.type === 'heading' && block.text === '相关文章 0'), false, route);
  }
  for (const route of ['/posts/essay-highlight', '/posts/essay-highlight-inline-code']) {
    const highlightEssay = await fetchArticlePage('https://site.qatopic.dev' + route, opts);
    assert.equal(highlightEssay.kind, 'article', route);
    for (const paragraphStart of ['第一段正文', '第二段正文', '第三段正文', '第四段正文']) {
      assert.ok(
        highlightEssay.blocks.some(block => block.type === 'paragraph' && block.text.includes(paragraphStart)),
        route + ' missing ' + paragraphStart
      );
    }
    assert.deepEqual(highlightEssay.blocks.filter(block => block.type === 'code').map(block => block.text), [
      'function run() {\n  // keep this explanation\n  return 1;\n}'
    ], route);
    assert.equal(highlightEssay.blocks.some(block => block.type === 'heading' && block.text === '相关文章 0'), false, route);
  }
  for (const route of ['/updates-related-dir', '/updates-related-id-dir', '/updates-author-time-dir']) {
    const listPage = await fetchArticlePage('https://site.qatopic.dev' + route, opts);
    assert.equal(listPage.kind, 'bookmark', route);
    assert.equal(listPage.blocks, undefined, route);
    assert.equal(listPage.images, undefined, route);
  }
  for (const route of ['/posts/layout-content-sidebar-wrap', '/posts/layout-content-sidebar', '/posts/layout-sidebar-content']) {
    const wrapped = await fetchArticlePage('https://site.qatopic.dev' + route, opts);
    assert.equal(wrapped.kind, 'article', route);
    assert.ok(wrapped.blocks.some(block => block.type === 'paragraph' && block.text.includes('第一段正文')), route);
  }
  for (const route of ['/posts/sections-author', '/posts/sections-plain']) {
    const sectioned = await fetchArticlePage('https://site.qatopic.dev' + route, opts);
    assert.equal(sectioned.kind, 'article', route);
    for (let i = 1; i <= 4; i++) {
      assert.ok(sectioned.blocks.some(block => block.type === 'paragraph' && block.text.includes(`第 ${i} 节正文内容`)), route + ' section ' + i);
    }
  }

  const article = await fetchArticlePage('https://tutorial.qatopic.dev/learn/thinking-in-react?token=secret#frag', opts);
  assert.equal(article.kind, 'article');
  assert.equal(article.title, 'React 教程：思考方式');
  assert.equal(article.author, '教程作者');
  assert.equal(article.publishedAt, '2025-03-01T10:00:00Z');
  assert.equal(article.sourceUrl, 'https://tutorial.qatopic.dev/learn/thinking-in-react');
  const codes = article.blocks.filter(block => block.type === 'code');
  assert.deepEqual(codes.map(block => block.text), [RICH_CODE, RICH_CODE]);
  const lead = article.blocks.find(block => block.type === 'paragraph' && block.text.includes('引言段落'));
  assert.ok(lead);
  assert.equal(lead.text.includes('下一步教程'), true);
  assert.deepEqual(lead.links, [{
    start: lead.text.indexOf('下一步教程'), end: lead.text.indexOf('下一步教程') + 5,
    href: 'https://tutorial.qatopic.dev/learn/next'
  }]);
  assert.equal(lead.text.includes('javascript'), false);
  assert.equal(lead.text.includes('user:pass'), false);
  assert.ok(article.blocks.some(block => block.type === 'quote' && block.text === '界面是状态的函数。'));
  assert.deepEqual(article.blocks.filter(block => block.type === 'list').map(block => ({ text: block.text, ordered: block.ordered })), [
    { text: '先列出所有视觉状态', ordered: true },
    { text: '再确定状态由谁持有', ordered: true }
  ]);
  const table = article.blocks.find(block => block.type === 'table');
  assert.equal(table.caption, '表：概念速查');
  assert.equal(table.headerRows, 1);
  assert.deepEqual(table.rows, [['概念', '说明'], ['组件', '可复用的界面单元'], ['状态', '随交互变化的数据']]);
  assert.deepEqual(article.images, [{
    alt: '组件示意图', src: 'https://tutorial.qatopic.dev/real.png', caption: '图注：组件树结构'
  }]);
  const imageBlock = article.blocks.find(block => block.type === 'image');
  assert.equal(imageBlock.imageIndex, 0);
  assert.ok(article.blocks.findIndex(block => block.type === 'code') < article.blocks.findIndex(block => block.type === 'table'));
  assert.ok(article.blocks.findIndex(block => block.type === 'table') < article.blocks.findIndex(block => block.type === 'image'));

  const unknown = await fetchArticlePage('https://unknown.qatopic.dev/unknown', opts);
  assert.equal(unknown.kind, 'uncertain');
  assert.equal(unknown.reasonCode, 'classification_insufficient');
  const plain = await fetchArticlePage('https://blog.qatopic.dev/plain-post', opts);
  assert.equal(plain.kind, 'article');
  assert.equal(transport.requests.length, 23);

  const extracted = extractArticle(
    '<!doctype html><html><body><article><h1>代码结构</h1>' +
    '<p>这是一篇用于验证代码块行结构与重复块保真的合成文章，正文长度足够通过抽取阈值。</p>' +
    '<pre class="syntax"><code>' +
    '<div class="cm-line"><span>function</span> <span>SearchBar</span>() {<br></div>' +
    '<div class="cm-line">  <span>return</span> (<br></div>' +
    '<div class="cm-line">    <span>&lt;div&gt;</span>{filterText}<span>&lt;/div&gt;</span><br></div>' +
    '<div class="cm-line">  );<br></div>' +
    '<div class="cm-line">}</div>' +
    '</code></pre>' +
    '<pre class="syntax"><code>' +
    '<div class="cm-line"><span>function</span> <span>SearchBar</span>() {<br></div>' +
    '<div class="cm-line">  <span>return</span> (<br></div>' +
    '<div class="cm-line">    <span>&lt;div&gt;</span>{filterText}<span>&lt;/div&gt;</span><br></div>' +
    '<div class="cm-line">  );<br></div>' +
    '<div class="cm-line">}</div>' +
    '</code></pre>' +
    '<pre><code>    if (a) {\n\treturn 1;\n    }\n</code></pre>' +
    '<pre class="syntax"><code>' +
    '<div class="cm-line"><span>function</span> <span>Demo</span>() {<br></div>' +
    '<div class="cm-line"><br></div>' +
    '<div class="cm-line">  <span>const</span> value = "&lt;img src=x onerror=alert(1)&gt;";<br></div>' +
    '<div class="cm-line">}</div>' +
    '</code></pre>' +
    '<p>结尾段落继续补充内容，确保文章可以独立阅读。</p></article></body></html>',
    { url: 'https://tutorial.qatopic.dev/learn/code', limits: ARCHIVE_LIMITS }
  );
  const expectedSearchBar = [
    'function SearchBar() {',
    '  return (',
    '    <div>{filterText}</div>',
    '  );',
    '}'
  ].join('\n');
  const expectedDemo = [
    'function Demo() {',
    '',
    '  const value = "<img src=x onerror=alert(1)>";',
    '}'
  ].join('\n');
  assert.deepEqual(extracted.blocks.filter(block => block.type === 'code').map(block => block.text), [
    expectedSearchBar,
    expectedSearchBar,
    '    if (a) {\n\treturn 1;\n    }\n',
    expectedDemo
  ]);
  assert.equal(extracted.blocks.some(block => block.text && block.text.includes('SearchBarreturn')), false);
  assert.equal(extracted.images.length, 0);
});

test('归档书签、文章与暂不确定：各链接独立、附言不影响分类、正文结构化保留、可手动转存和重新判断', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-classify-');
  const vault = await openVault(vaultDir);
  const homeRequests = [];
  const imageRequests = [];
  const forceFlags = [];
  let rejudgePageCalls = 0;
  const transport = createTransport({
    '/mixed-home': url => {
      homeRequests.push(url.pathname);
      return { body: Buffer.from(GO_HOME_HTML) };
    },
    '/mixed-post': { body: Buffer.from(richTutorialHtml()) },
    '/real.png': { headers: { 'content-type': 'image/png' }, body: png },
    '/unknown-rejudge': () => {
      rejudgePageCalls++;
      return { body: Buffer.from(rejudgePageCalls === 1 ? AMBIGUOUS_HTML : richTutorialHtml({ title: '重新判断后的文章', heading: '重新判断后的文章' })) };
    },
    '/unknown-manual': { body: Buffer.from(AMBIGUOUS_HTML) },
    '/login-page': { body: Buffer.from('<!doctype html><html><body><article><p>登录页面持续正文足够长用于验证手动转存也必须遵守登录限制与安全边界。</p><form><input type="PASSWORD" name="pw"></form></article></body></html>') }
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async (url, options) => {
      forceFlags.push({ path: new URL(url).pathname, forceArticle: options.forceArticle === true });
      return await fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request });
    },
    fetchImage: async (url, options) => {
      imageRequests.push(new URL(url).pathname);
      return await fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request });
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const settle = (id, predicate) => waitForLink(env, id, predicate, 5000);
  const allSettled = link => ['bookmark', 'saved', 'partial'].includes(link.status);

  // 同一消息混发首页与文章；换附言、中文标点、顺序，结果必须一致。
  const variants = [
    { text: 'https://go.qatopic.dev/mixed-home https://tutorial.qatopic.dev/mixed-post?token=secret#frag', order: ['home', 'post'] },
    { text: '别打开 https://go.qatopic.dev/mixed-home，只留网址 https://tutorial.qatopic.dev/mixed-post', order: ['home', 'post'] },
    { text: '只保存，不分析：https://go.qatopic.dev/mixed-home；要不要打开 https://tutorial.qatopic.dev/mixed-post？', order: ['home', 'post'] },
    { text: '（只留网址 https://tutorial.qatopic.dev/mixed-post）…还有 https://go.qatopic.dev/mixed-home', order: ['post', 'home'] }
  ];
  const messageIds = [];
  for (const variant of variants) {
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, { id, text: variant.text });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 2);
    assert.equal('intent' in posted.body.archive, false);
    const activity = await settle(id, allSettled);
    const expected = variant.order.map(kind => kind === 'home' ? 'bookmark' : 'saved');
    assert.deepEqual(activity.links.map(link => link.status), expected, variant.text);
    const homeLink = activity.links.find(link => link.url.includes('/mixed-home'));
    assert.equal(homeLink.title, 'The Go Programming Language');
    assert.match(homeLink.description, /open source programming language/);
    assert.equal(homeLink.canRetry, false);
    assert.equal(homeLink.canArchive, false);
    assert.equal(homeLink.canRejudge, false);
    assert.match(homeLink.bookmarkId, /^[0-9a-f-]{36}$/);
    assert.equal((await api(env, '/api/archives/' + homeLink.bookmarkId)).status, 404);
    const postLink = activity.links.find(link => link.url.includes('/mixed-post'));
    assert.equal(postLink.title, 'React 教程：思考方式');
    const snapshot = await api(env, '/api/archives/' + postLink.snapshotId);
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.author, '教程作者');
    assert.equal(snapshot.body.publishedAt, '2025-03-01T10:00:00Z');
    assert.equal(snapshot.body.sourceUrl, 'https://tutorial.qatopic.dev/mixed-post');
    const snapCodes = snapshot.body.blocks.filter(block => block.type === 'code');
    assert.deepEqual(snapCodes.map(block => block.text), [RICH_CODE, RICH_CODE]);
    assert.equal(snapshot.body.blocks.find(block => block.type === 'table').caption, '表：概念速查');
    assert.equal(snapshot.body.blocks.find(block => block.type === 'quote').text, '界面是状态的函数。');
    assert.equal(snapshot.body.blocks.find(block => block.text && block.text.includes('下一步教程')).links[0].href, 'https://tutorial.qatopic.dev/learn/next');
    assert.equal(snapshot.body.images[0].caption, '图注：组件树结构');
    assert.match(snapshot.body.images[0].url, /\/images\/0$/);
    const image = await api(env, snapshot.body.images[0].url);
    assert.equal(image.status, 200);
    assert.deepEqual(image.body, png);
    const manifestText = await readFile(path.join(vaultDir, 'archives', 'snapshots', postLink.snapshotId, 'manifest.json'), 'utf8');
    assert.equal(/token=secret|javascript:|user:pass/iu.test(manifestText), false);
    messageIds.push({ id, activity });
  }
  const homeTotal = transport.requests.filter(options => options.path.startsWith('/mixed-home')).length;
  const postTotal = transport.requests.filter(options => options.path.startsWith('/mixed-post')).length;
  assert.ok(homeTotal >= messageIds.length && homeTotal <= messageIds.length * 2, '网页忙时排队项至多一次识别和一次正式取回');
  assert.ok(postTotal >= messageIds.length && postTotal <= messageIds.length * 2, '网页忙时排队项至多一次识别和一次正式取回');
  assert.ok(homeTotal + postTotal >= messageIds.length * 2 && homeTotal + postTotal <= messageIds.length * 3);
  assert.equal(imageRequests.length, 4, '每篇文章各取一次配图，书签不取配图');
  assert.equal(homeRequests.length, homeTotal);
  const snapshotDirs = await readdir(path.join(vaultDir, 'archives', 'snapshots'));
  assert.equal(snapshotDirs.length, 4);
  for (const { activity } of messageIds) {
    const bookmarkId = activity.links.find(link => link.status === 'bookmark').bookmarkId;
    assert.equal(snapshotDirs.includes(bookmarkId), false, '书签不得创建快照目录');
  }
  const firstActivity = messageIds[0].activity;
  const firstBookmarkIndex = firstActivity.links.findIndex(link => link.status === 'bookmark');
  const callsBefore = transport.requests.length + imageRequests.length;
  assert.equal((await api(env, `/api/messages/${messageIds[0].id}/archive`, {
    method: 'POST', json: { revision: firstActivity.revision, linkIndex: firstBookmarkIndex }
  })).status, 200);
  assert.equal((await api(env, `/api/messages/${messageIds[0].id}/archive/rejudge`, {
    method: 'POST', json: { revision: firstActivity.revision, linkIndex: firstBookmarkIndex }
  })).status, 200);
  assert.equal((await api(env, `/api/messages/${messageIds[0].id}/archive/retry`, {
    method: 'POST', json: { revision: firstActivity.revision }
  })).status, 200);
  await sleep(40);
  assert.equal(transport.requests.length + imageRequests.length, callsBefore, '书签重试或手动操作不得重新联网');
  const homeFlags = forceFlags.filter(flag => flag.path === '/mixed-home');
  assert.ok(homeFlags.length >= 4 && homeFlags.length <= 8);
  assert.ok(homeFlags.every(flag => flag.forceArticle === false));

  // 暂不确定：保留链接和原因，可重新判断；重新判断沿用普通分类，不强制转存。
  const rejudgeId = crypto.randomUUID();
  const rejudgePosted = await sendMessage(env, { id: rejudgeId, text: '重新判断 https://unknown.qatopic.dev/unknown-rejudge' });
  assert.equal(rejudgePosted.status, 201);
  let rejudgeActivity = await settle(rejudgeId, link => link.status === 'uncertain');
  assert.equal(rejudgeActivity.links[0].errorCode, 'classification_insufficient');
  assert.match(rejudgeActivity.links[0].reason, /暂不确定是书签还是文章/);
  assert.equal(rejudgeActivity.links[0].canArchive, true);
  assert.equal(rejudgeActivity.links[0].canRejudge, true);
  assert.equal(rejudgeActivity.links[0].canRetry, false);
  assert.equal((await api(env, '/api/archives/' + crypto.randomUUID())).status, 404);
  const rejudge = await api(env, `/api/messages/${rejudgeId}/archive/rejudge`, {
    method: 'POST', json: { revision: rejudgeActivity.revision, linkIndex: 0 }
  });
  assert.equal(rejudge.status, 200, JSON.stringify(rejudge.body));
  assert.equal(rejudge.body.links[0].status, 'pending');
  rejudgeActivity = await settle(rejudgeId, link => link.status === 'saved');
  assert.equal(rejudgeActivity.links[0].title, '重新判断后的文章');
  const rejudgeFlags = forceFlags.filter(flag => flag.path === '/unknown-rejudge').map(flag => flag.forceArticle);
  assert.equal(rejudgeFlags.length, 4);
  assert.ok(rejudgeFlags.every(value => value === false));

  // 暂不确定：手动转存强制按正文保存，仍沿用登录与访问限制。
  const manualId = crypto.randomUUID();
  await sendMessage(env, { id: manualId, text: '手动转存 https://unknown.qatopic.dev/unknown-manual' });
  let manualActivity = await settle(manualId, link => link.status === 'uncertain');
  const manual = await api(env, `/api/messages/${manualId}/archive`, {
    method: 'POST', json: { revision: manualActivity.revision, linkIndex: 0 }
  });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.links[0].status, 'pending');
  manualActivity = await settle(manualId, link => link.status === 'saved');
  assert.equal(manualActivity.links[0].title, '页面说明');
  const manualSnapshot = await api(env, '/api/archives/' + manualActivity.links[0].snapshotId);
  assert.equal(manualSnapshot.body.blocks.some(block => block.type === 'paragraph' && block.text.includes('信息不足')), true);
  assert.deepEqual(forceFlags.filter(flag => flag.path === '/unknown-manual').map(flag => flag.forceArticle), [false, false, true, true]);

  const loginId = crypto.randomUUID();
  await sendMessage(env, { id: loginId, text: '登录页面 https://login.qatopic.dev/login-page' });
  let loginActivity = await settle(loginId, link => link.status === 'failed');
  assert.equal(loginActivity.links[0].errorCode, 'login_required');
  assert.equal(loginActivity.links[0].reason, '页面要求登录，未保存。');
  assert.equal(loginActivity.links[0].canRetry, true);
  const manualLogin = await api(env, `/api/messages/${loginId}/archive`, {
    method: 'POST', json: { revision: loginActivity.revision, linkIndex: 0 }
  });
  assert.equal(manualLogin.status, 200);
  loginActivity = await settle(loginId, link => link.status === 'failed');
  assert.equal(loginActivity.links[0].errorCode, 'login_required');
  assert.deepEqual(forceFlags.filter(flag => flag.path === '/login-page').map(flag => flag.forceArticle), [false, false, true, true]);
  await archive.close();
});

test('归档恢复：缺图快照未存全可重试，新快照不覆盖旧副本，重复失败仍保留旧副本', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-history-');
  const vault = await openVault(vaultDir);
  const articleCalls = { '/partial-a': 0, '/partial-c': 0 };
  const imageCalls = new Map();
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async url => {
      const pathname = new URL(url).pathname;
      articleCalls[pathname]++;
      if (pathname === '/partial-c' && articleCalls[pathname] === 2) {
        throw Object.assign(new Error('http'), { code: 'http_503' });
      }
      const title = pathname === '/partial-a'
        ? (articleCalls[pathname] === 1 ? '第一次标题' : '第二次标题')
        : (articleCalls[pathname] === 1 ? '缺图初稿' : '补全标题');
      return fakeArticle({
        title,
        sourceUrl: displayUrl(url),
        images: [
          { alt: '好图', src: 'https://blog.qatopic.dev/good.png', caption: '图注：好图' },
          { alt: '坏图', src: `https://blog.qatopic.dev/bad-${pathname === '/partial-a' ? 'a' : 'c'}.png`, caption: '图注：坏图' }
        ],
        omittedImages: 0,
        blocks: [
          { type: 'paragraph', text: '这是一篇带有配图的合成正文，足够长来通过检查并测试缺图恢复与历史副本保留。' },
          { type: 'image', imageIndex: 0 },
          { type: 'image', imageIndex: 1 },
          { type: 'heading', level: 2, text: '小标题' },
          { type: 'quote', text: '引用内容保留。' },
          { type: 'table', rows: [['列一', '列二'], ['值一', '值二']], headerRows: 1, caption: '表格说明' },
          { type: 'code', text: '  const x = 1;\n\tconst y = 2;' },
          { type: 'paragraph', text: '带链接的段落', links: [{ start: 1, end: 3, href: 'https://blog.qatopic.dev/ref' }] }
        ]
      });
    },
    fetchImage: async url => {
      const pathname = new URL(url).pathname;
      const count = (imageCalls.get(pathname) || 0) + 1;
      imageCalls.set(pathname, count);
      const badA = pathname === '/bad-a.png';
      const badC = pathname === '/bad-c.png';
      if ((badA && count === 1) || (badC && count === 1)) {
        throw Object.assign(new Error('timeout'), { code: 'timeout' });
      }
      return { type: 'image/png', body: png, size: png.length, sha256: pngHash };
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };

  const firstId = crypto.randomUUID();
  await sendMessage(env, { id: firstId, text: '先缺图 https://blog.qatopic.dev/partial-a?from=feed#frag' });
  let activity = await waitForLink(env, firstId, link => link.status === 'partial');
  assert.equal(activity.links[0].canRetry, true);
  assert.equal(activity.links[0].missingImages, 1);
  const oldSnapshotId = activity.links[0].snapshotId;
  const oldSnapshot = await api(env, '/api/archives/' + oldSnapshotId);
  assert.equal(oldSnapshot.status, 200);
  assert.equal(oldSnapshot.body.title, '第一次标题');
  assert.equal(oldSnapshot.body.partial, true);
  assert.equal(oldSnapshot.body.images[0].caption, '图注：好图');
  assert.equal(oldSnapshot.body.images[1].status, 'missing');
  assert.equal(oldSnapshot.body.images[1].reason, 'timeout');
  assert.equal(oldSnapshot.body.images[1].caption, '图注：坏图');
  const retried = await api(env, `/api/messages/${firstId}/archive/retry`, {
    method: 'POST', json: { revision: activity.revision }
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.links[0].status, 'pending');
  activity = await waitForLink(env, firstId, link => link.status === 'saved');
  const newSnapshotId = activity.links[0].snapshotId;
  assert.notEqual(newSnapshotId, oldSnapshotId);
  assert.equal(activity.links[0].missingImages, 0);
  const newSnapshot = await api(env, '/api/archives/' + newSnapshotId);
  assert.equal(newSnapshot.status, 200);
  assert.equal(newSnapshot.body.title, '第二次标题');
  assert.equal(newSnapshot.body.partial, false);
  assert.equal(newSnapshot.body.imageCount, 2);
  assert.equal(newSnapshot.body.images[1].status, 'saved');
  assert.equal(newSnapshot.body.images[1].caption, '图注：坏图');
  assert.equal((await api(env, newSnapshot.body.images[1].url)).status, 200);
  const preserved = await api(env, '/api/archives/' + oldSnapshotId);
  assert.equal(preserved.status, 200, '重试生成新副本后旧副本仍可读');
  assert.equal(preserved.body.title, '第一次标题');
  assert.equal(preserved.body.partial, true);
  assert.equal((await api(env, oldSnapshot.body.images[0].url)).status, 200);
  const both = await readdir(path.join(vaultDir, 'archives', 'snapshots'));
  assert.ok(both.includes(oldSnapshotId) && both.includes(newSnapshotId));
  assert.equal(articleCalls['/partial-a'], 2);
  // 保存完整后再次重试不会重新抓取。
  await api(env, `/api/messages/${firstId}/archive/retry`, {
    method: 'POST', json: { revision: activity.revision }
  });
  await sleep(30);
  assert.equal(articleCalls['/partial-a'], 2);

  // 缺图重试遇到新失败：保留上一次副本与重试入口，恢复后再次发布新快照。
  const secondId = crypto.randomUUID();
  await sendMessage(env, { id: secondId, text: '重试失败也保留 https://blog.qatopic.dev/partial-c?from=retry#frag' });
  let secondActivity = await waitForLink(env, secondId, link => link.status === 'partial');
  const previousSnapshotId = secondActivity.links[0].snapshotId;
  assert.equal(secondActivity.links[0].canRetry, true);
  await api(env, `/api/messages/${secondId}/archive/retry`, {
    method: 'POST', json: { revision: secondActivity.revision }
  });
  secondActivity = await waitForLink(env, secondId, link => link.status === 'failed');
  assert.equal(secondActivity.links[0].errorCode, 'http_503');
  assert.equal(secondActivity.links[0].previousSnapshotId, previousSnapshotId);
  assert.equal(secondActivity.links[0].canRetry, true);
  const previous = await api(env, '/api/archives/' + previousSnapshotId);
  assert.equal(previous.status, 200);
  assert.equal(previous.body.title, '缺图初稿');
  assert.equal(previous.body.partial, true);
  const retriedAgain = await api(env, `/api/messages/${secondId}/archive/retry`, {
    method: 'POST', json: { revision: secondActivity.revision }
  });
  assert.equal(retriedAgain.status, 200);
  secondActivity = await waitForLink(env, secondId, link => link.status === 'saved');
  assert.notEqual(secondActivity.links[0].snapshotId, previousSnapshotId);
  const finalSnapshot = await api(env, '/api/archives/' + secondActivity.links[0].snapshotId);
  assert.equal(finalSnapshot.body.title, '补全标题');
  assert.equal(finalSnapshot.body.partial, false);
  assert.equal(finalSnapshot.body.imageCount, 2);
  assert.equal((await api(env, '/api/archives/' + previousSnapshotId)).status, 200);
  assert.equal(articleCalls['/partial-c'], 3);
  await archive.close();
});

test('归档重试：指定 linkIndex 只重试该链接，非法或越界索引报错且不扩大为全部，省略索引兼容全部', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-targeted-retry-');
  const vault = await openVault(vaultDir);
  const articleCalls = new Map();
  let missingImageCalls = 0;
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async url => {
      const pathname = new URL(url).pathname;
      articleCalls.set(pathname, (articleCalls.get(pathname) || 0) + 1);
      if (pathname === '/b-failed') {
        if (articleCalls.get(pathname) === 1) throw Object.assign(new Error('http'), { code: 'http_503' });
        return fakeArticle({ title: 'B 恢复', sourceUrl: displayUrl(url) });
      }
      if (pathname === '/a-partial') {
        return fakeArticle({
          title: 'A 正文',
          sourceUrl: displayUrl(url),
          images: [{ alt: '缺图', src: 'https://blog.qatopic.dev/missing.png' }],
          blocks: [
            { type: 'paragraph', text: 'A 链接的正文内容足够长，用于测试逐条重试与部分副本恢复。' },
            { type: 'image', imageIndex: 0 }
          ]
        });
      }
      if (pathname === '/c-saved') return fakeArticle({ title: 'C 完整', sourceUrl: displayUrl(url) });
      if (pathname === '/d-bookmark') {
        return {
          kind: 'bookmark', title: 'D 首页', description: '书签入口描述',
          siteName: '合成站', sourceUrl: displayUrl(url)
        };
      }
      throw Object.assign(new Error('missing'), { code: 'http_404' });
    },
    fetchImage: async url => {
      if (url.endsWith('/missing.png')) {
        missingImageCalls++;
        if (missingImageCalls === 1) throw Object.assign(new Error('timeout'), { code: 'timeout' });
        return { type: 'image/png', body: png, size: png.length, sha256: pngHash };
      }
      throw Object.assign(new Error('bad image'), { code: 'unsupported_format' });
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const id = crypto.randomUUID();
  await sendMessage(env, {
    id,
    text: 'A https://blog.qatopic.dev/a-partial?from=x#f B https://blog.qatopic.dev/b-failed C https://blog.qatopic.dev/c-saved D https://blog.qatopic.dev/d-bookmark'
  });
  const initial = await waitForLink(
    env, id, link => ['partial', 'failed', 'saved', 'bookmark'].includes(link.status), 5000
  );
  assert.deepEqual(initial.links.map(link => link.status), ['partial', 'failed', 'saved', 'bookmark']);
  const revision = initial.revision;
  const oldSnapshotId = initial.links[0].snapshotId;
  const callCounts = () => ({
    a: articleCalls.get('/a-partial') || 0,
    b: articleCalls.get('/b-failed') || 0,
    c: articleCalls.get('/c-saved') || 0,
    d: articleCalls.get('/d-bookmark') || 0
  });
  assert.deepEqual(callCounts(), { a: 1, b: 1, c: 1, d: 1 });

  // 只重试 B：A 保持原 partial 与旧快照，C/D 不变。
  const retriedB = await api(env, `/api/messages/${id}/archive/retry`, {
    method: 'POST', json: { revision, linkIndex: 1 }
  });
  assert.equal(retriedB.status, 200, JSON.stringify(retriedB.body));
  assert.equal(retriedB.body.links[1].status, 'pending');
  assert.equal(retriedB.body.links[0].status, 'partial');
  assert.equal(retriedB.body.links[0].snapshotId, oldSnapshotId);
  assert.equal(retriedB.body.links[2].status, 'saved');
  assert.equal(retriedB.body.links[3].status, 'bookmark');
  let activity = await waitForLink(env, id, link => link.linkIndex !== 1 || link.status === 'saved');
  assert.deepEqual(activity.links.map(link => link.status), ['partial', 'saved', 'saved', 'bookmark']);
  assert.deepEqual(callCounts(), { a: 1, b: 2, c: 1, d: 1 });
  assert.equal(activity.links[0].snapshotId, oldSnapshotId);
  assert.equal((await api(env, '/api/archives/' + oldSnapshotId)).status, 200);

  // 非法或越界索引必须报错，不能退化为重试全部链接。
  for (const bad of [4, -1, '1', 1.5, null]) {
    const response = await api(env, `/api/messages/${id}/archive/retry`, {
      method: 'POST', json: { revision, linkIndex: bad }
    });
    assert.equal(response.status, 400, 'bad linkIndex ' + JSON.stringify(bad));
    assert.equal(response.body.error, '链接位置无效。');
    const direct = await archive.capability.retryFailed({
      scope: 'local-owner', messageId: id, revision, linkIndex: bad
    });
    assert.equal(direct.status, 400, 'direct bad linkIndex ' + JSON.stringify(bad));
  }
  // 指向无需重试的完整链接或书签时只做空操作，不扩大范围。
  for (const index of [2, 3]) {
    const noop = await api(env, `/api/messages/${id}/archive/retry`, {
      method: 'POST', json: { revision, linkIndex: index }
    });
    assert.equal(noop.status, 200, JSON.stringify(noop.body));
    assert.deepEqual(noop.body.links.map(link => link.status), ['partial', 'saved', 'saved', 'bookmark']);
  }
  await sleep(30);
  assert.deepEqual(callCounts(), { a: 1, b: 2, c: 1, d: 1 });
  activity = await api(env, `/api/messages/${id}/activity`);
  assert.deepEqual(activity.body.links.map(link => link.status), ['partial', 'saved', 'saved', 'bookmark']);
  assert.equal(activity.body.links[0].snapshotId, oldSnapshotId);

  // 兼容未传 linkIndex 的旧语义：重试所有可重试项，A 被重新抓取，其余保持。
  const legacy = await api(env, `/api/messages/${id}/archive/retry`, {
    method: 'POST', json: { revision }
  });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.equal(legacy.body.links[0].status, 'pending');
  assert.equal(legacy.body.links[1].status, 'saved');
  const final = await waitForLink(env, id, link => link.status === 'saved' || link.status === 'bookmark');
  assert.deepEqual(final.links.map(link => link.status), ['saved', 'saved', 'saved', 'bookmark']);
  assert.deepEqual(callCounts(), { a: 2, b: 2, c: 1, d: 1 });
  assert.notEqual(final.links[0].snapshotId, oldSnapshotId);
  assert.equal((await api(env, '/api/archives/' + oldSnapshotId)).status, 200);
  await archive.close();
});

test('归档重试：最新结果变为书签或暂不确定时，原消息保留旧快照入口并经重启与权限校验', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-previous-entry-');
  const vault = await openVault(vaultDir);
  const calls = new Map();
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async url => {
      const pathname = new URL(url).pathname;
      const count = (calls.get(pathname) || 0) + 1;
      calls.set(pathname, count);
      if (pathname === '/becomes-bookmark') {
        if (count === 1) {
          return fakeArticle({
            title: '旧的部分正文',
            sourceUrl: displayUrl(url),
            images: [{ alt: '缺图', src: 'https://blog.qatopic.dev/bad.png' }],
            blocks: [
              { type: 'paragraph', text: '这是第一次保存的部分正文，内容足够长，用于测试来源变成目录后仍可读。' },
              { type: 'image', imageIndex: 0 }
            ]
          });
        }
        return {
          kind: 'bookmark', title: '现在的目录', description: '页面已变为目录入口',
          siteName: '合成站', sourceUrl: displayUrl(url)
        };
      }
      if (pathname === '/becomes-uncertain') {
        if (count === 1) {
          return fakeArticle({
            title: '旧的部分正文二',
            sourceUrl: displayUrl(url),
            images: [{ alt: '缺图二', src: 'https://blog.qatopic.dev/bad2.png' }],
            blocks: [
              { type: 'paragraph', text: '这是另一条第一次保存的部分正文，足够长以通过正文检查。' },
              { type: 'image', imageIndex: 0 }
            ]
          });
        }
        return {
          kind: 'uncertain', reasonCode: 'classification_conflict',
          title: '无法判断', sourceUrl: displayUrl(url)
        };
      }
      throw Object.assign(new Error('missing'), { code: 'http_404' });
    },
    fetchImage: async () => {
      throw Object.assign(new Error('timeout'), { code: 'timeout' });
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const bookmarkId = crypto.randomUUID();
  const uncertainId = crypto.randomUUID();
  const bookmarkText = '旧稿变成目录 https://blog.qatopic.dev/becomes-bookmark?from=feed#frag';
  const uncertainText = '旧稿变不确定 https://blog.qatopic.dev/becomes-uncertain?from=feed#frag';
  await sendMessage(env, { id: bookmarkId, text: bookmarkText });
  await sendMessage(env, { id: uncertainId, text: uncertainText });
  let bookmarkActivity = await waitForLink(env, bookmarkId, link => link.status === 'partial');
  let uncertainActivity = await waitForLink(env, uncertainId, link => link.status === 'partial');
  const oldBookmarkSnapshot = bookmarkActivity.links[0].snapshotId;
  const oldUncertainSnapshot = uncertainActivity.links[0].snapshotId;
  assert.equal(bookmarkActivity.links[0].canRetry, true);
  assert.equal(uncertainActivity.links[0].canRetry, true);

  const retriedBookmark = await api(env, `/api/messages/${bookmarkId}/archive/retry`, {
    method: 'POST', json: { revision: bookmarkActivity.revision, linkIndex: 0 }
  });
  assert.equal(retriedBookmark.status, 200, JSON.stringify(retriedBookmark.body));
  assert.equal(retriedBookmark.body.links[0].status, 'pending');
  assert.equal(retriedBookmark.body.links[0].previousSnapshotId, oldBookmarkSnapshot);
  bookmarkActivity = await waitForLink(env, bookmarkId, link => link.status === 'bookmark');
  const bookmarkLink = bookmarkActivity.links[0];
  assert.equal(bookmarkLink.title, '现在的目录');
  assert.equal(bookmarkLink.description, '页面已变为目录入口');
  assert.equal(bookmarkLink.previousSnapshotId, oldBookmarkSnapshot);
  assert.equal(bookmarkLink.previousSnapshotState, 'partial');
  assert.equal(bookmarkLink.previousSnapshotTitle, '旧的部分正文');
  assert.match(bookmarkLink.previousSnapshotSavedAt, /^\d{4}-\d{2}-\d{2}T/);
  const oldBookmark = await api(env, '/api/archives/' + oldBookmarkSnapshot);
  assert.equal(oldBookmark.status, 200);
  assert.equal(oldBookmark.body.title, '旧的部分正文');
  assert.equal(oldBookmark.body.partial, true);
  assert.equal((await api(env, '/api/archives/' + bookmarkLink.bookmarkId)).status, 404);

  const retriedUncertain = await api(env, `/api/messages/${uncertainId}/archive/retry`, {
    method: 'POST', json: { revision: uncertainActivity.revision, linkIndex: 0 }
  });
  assert.equal(retriedUncertain.status, 200, JSON.stringify(retriedUncertain.body));
  assert.equal(retriedUncertain.body.links[0].status, 'pending');
  assert.equal(retriedUncertain.body.links[0].previousSnapshotId, oldUncertainSnapshot);
  uncertainActivity = await waitForLink(env, uncertainId, link => link.status === 'uncertain');
  const uncertainLink = uncertainActivity.links[0];
  assert.equal(uncertainLink.errorCode, 'classification_conflict');
  assert.equal(uncertainLink.canArchive, true);
  assert.equal(uncertainLink.canRejudge, true);
  assert.equal(uncertainLink.previousSnapshotId, oldUncertainSnapshot);
  assert.equal(uncertainLink.previousSnapshotState, 'partial');
  const oldUncertain = await api(env, '/api/archives/' + oldUncertainSnapshot);
  assert.equal(oldUncertain.status, 200);
  assert.equal(oldUncertain.body.title, '旧的部分正文二');
  assert.equal(oldUncertain.body.partial, true);

  // 重启后仍从原消息返回旧快照入口，且不重新抓取。
  const callsBeforeRestart = JSON.stringify([...calls.entries()].sort());
  await archive.close();
  const restarted = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: async () => { throw new Error('restart must not fetch'); },
    fetchImage: async () => { throw new Error('restart must not fetch'); }
  });
  const env2 = { JOURNAL: vault, ARCHIVE: restarted.capability };
  await sleep(80);
  const restartedBookmark = await api(env2, `/api/messages/${bookmarkId}/activity`);
  assert.equal(restartedBookmark.status, 200);
  assert.equal(restartedBookmark.body.links[0].status, 'bookmark');
  assert.equal(restartedBookmark.body.links[0].previousSnapshotId, oldBookmarkSnapshot);
  const restartedUncertain = await api(env2, `/api/messages/${uncertainId}/activity`);
  assert.equal(restartedUncertain.status, 200);
  assert.equal(restartedUncertain.body.links[0].status, 'uncertain');
  assert.equal(restartedUncertain.body.links[0].previousSnapshotId, oldUncertainSnapshot);
  assert.equal((await api(env2, '/api/archives/' + oldBookmarkSnapshot)).status, 200);
  assert.equal((await api(env2, '/api/archives/' + oldUncertainSnapshot)).status, 200);
  assert.equal(JSON.stringify([...calls.entries()].sort()), callsBeforeRestart);

  // 权限隔离：其他账户无法读取状态或旧快照。
  assert.equal((await api(env2, `/api/messages/${bookmarkId}/activity`, { owner: 'owner-b' })).status, 404);
  assert.equal((await api(env2, '/api/archives/' + oldBookmarkSnapshot, { owner: 'owner-b' })).status, 404);
  assert.equal((await api(env2, '/api/archives/' + oldUncertainSnapshot, { owner: 'owner-b' })).status, 404);

  // 来源版本变化后旧入口与旧快照都失效，不自动重抓。
  const filename = path.join(vaultDir, 'records', bookmarkId + '.md');
  const original = await readFile(filename, 'utf8');
  await writeFile(filename, original.replace(bookmarkText, bookmarkText + '\n外部编辑'), 'utf8');
  const edited = await api(env2, `/api/messages/${bookmarkId}/activity`);
  assert.equal(edited.status, 200);
  assert.equal(edited.body.links[0].status, 'uncertain');
  assert.equal(edited.body.links[0].errorCode, 'not_classified');
  assert.equal(edited.body.links[0].previousSnapshotId, undefined);
  assert.equal((await api(env2, '/api/archives/' + oldBookmarkSnapshot)).status, 404);
  assert.equal(JSON.stringify([...calls.entries()].sort()), callsBeforeRestart);
  await restarted.close();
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

test('视频校验解析：MP4 文件头、FFmpeg 输入探测与解码进度', () => {
  const ftyp = Buffer.concat([
    Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'),
    Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2avc1mp41', 'latin1'), Buffer.alloc(64, 7)
  ]);
  assert.equal(isIsoBmffMp4(ftyp), true);
  assert.equal(isIsoBmffMp4(Buffer.from('<html>not a video</html>')), false);
  assert.equal(isIsoBmffMp4(png), false);
  const quicktime = Buffer.concat([
    Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  ', 'latin1'),
    Buffer.from([0, 0, 0, 0]), Buffer.from('qt  ', 'latin1')
  ]);
  assert.equal(isIsoBmffMp4(quicktime), false);
  const probeText = [
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'sample.mp4':",
    '  Duration: 00:00:02.00, start: 0.000000, bitrate: 121 kb/s',
    '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], 41 kb/s, 15 fps (default)',
    '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 69 kb/s (default)',
    '  Stream #0:2[0x0]: Video: png, rgb24(pc), 8x8, 90k tbr (attached pic)',
    'At least one output file must be specified'
  ].join('\n');
  const parsed = parseVideoProbe(probeText);
  assert.equal(parsed.format, 'mov,mp4,m4a,3gp,3g2,mj2');
  assert.equal(parsed.durationMs, 2000);
  assert.deepEqual(parsed.streams.map(stream => [stream.index, stream.kind, stream.codec, stream.width, stream.height, stream.attachedPic]), [
    [0, 'video', 'h264', 320, 240, false],
    [1, 'audio', 'aac', null, null, false],
    [2, 'video', 'png', null, null, true]
  ]);
  assert.equal(parseVideoProbe('Invalid data found when processing input'), null);
  assert.deepEqual(parseVideoProgress('frame=30\nout_time_us=2000000\nprogress=end\n'), { frame: 30, outTimeUs: 2000000, ended: true });
  assert.deepEqual(parseVideoProgress('frame=1\nout_time_us=40000\nprogress=continue\n'), { frame: 1, outTimeUs: 40000, ended: false });
});

test('视频直链归档：按响应分流、校验后发布、范围播放、失败重试与来源校验', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-video-');
  const vault = await openVault(vaultDir);
  const fakeVideo = Buffer.concat([
    Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'),
    Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2avc1mp41', 'latin1'), Buffer.alloc(300, 9)
  ]);
  const fakeHash = createHash('sha256').update(fakeVideo).digest('hex');
  const fakeNoAudio = Buffer.concat([
    Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'),
    Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2avc1mp41', 'latin1'), Buffer.alloc(120, 3)
  ]);
  const fakeHashNoAudio = createHash('sha256').update(fakeNoAudio).digest('hex');
  let retryCalls = 0;
  const transport = createMockTransport(options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.pathname === '/stream') return { status: 200, headers: { 'content-type': 'video/mp4' }, body: fakeVideo };
    if (url.pathname === '/noaudio') return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: fakeNoAudio };
    if (url.pathname === '/retry') {
      retryCalls++;
      if (retryCalls === 1) return { status: 503, headers: { 'content-type': 'text/plain' }, body: Buffer.from('busy') };
      return { status: 200, headers: { 'content-type': 'video/mp4' }, body: fakeVideo };
    }
    if (url.pathname === '/page.mp4') return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(GO_HOME_HTML) };
    if (url.pathname === '/fake.mp4') return { status: 200, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('<html>not a video</html>') };
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const validated = [];
  let toolMissing = false;
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: async (filePath, options) => {
      if (toolMissing) throw Object.assign(new Error('video_tool_unavailable'), { code: 'video_tool_unavailable' });
      const data = await readFile(filePath);
      const hash = createHash('sha256').update(data).digest('hex');
      validated.push({ hash, size: data.length, hasSignal: Boolean(options.signal), hasLimits: Boolean(options.limits) });
      const hasAudio = hash !== fakeHashNoAudio;
      return {
        container: 'mp4', videoCodec: 'h264', audioCodec: hasAudio ? 'aac' : null, hasAudio,
        width: 320, height: 240, durationMs: 2000, frameCount: 30
      };
    }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const messageId = crypto.randomUUID();
  const text = '视频 https://video.qatopic.dev/stream?token=secret#frag 和页面 https://blog.qatopic.dev/page.mp4';
  const posted = await sendMessage(env, { id: messageId, text });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  let activity = await waitForLink(env, messageId, link => link.status === 'saved' || link.status === 'bookmark');
  assert.equal(activity.links[0].kind, 'video');
  assert.equal(activity.links[0].video.hasAudio, true);
  assert.equal(activity.links[0].video.width, 320);
  assert.equal(activity.links[0].video.durationMs, 2000);
  assert.equal(activity.links[0].url, 'https://video.qatopic.dev/stream?token=secret#frag');
  assert.equal(activity.links[1].status, 'bookmark');
  assert.equal(activity.links[1].kind, 'bookmark');
  assert.equal(validated.length, 1);
  assert.equal(validated[0].hash, fakeHash);
  assert.equal(validated[0].size, fakeVideo.length);
  assert.equal(validated[0].hasSignal, true);
  assert.equal(validated[0].hasLimits, true);
  const snapshotId = activity.links[0].snapshotId;
  const manifest = JSON.parse(await readFile(path.join(vaultDir, 'archives', 'snapshots', snapshotId, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.kind, 'video');
  assert.equal(manifest.video.file, fakeHash + '.mp4');
  assert.equal(manifest.video.sha256, fakeHash);
  assert.equal(manifest.video.size, fakeVideo.length);
  assert.equal(manifest.video.videoCodec, 'h264');
  assert.equal(manifest.video.audioCodec, 'aac');
  assert.equal(manifest.source.urlHash, createHash('sha256').update('https://video.qatopic.dev/stream?token=secret#frag').digest('hex'));
  assert.equal(JSON.stringify(manifest).includes('secret'), false);
  const stored = await readFile(path.join(vaultDir, 'archives', 'snapshots', snapshotId, fakeHash + '.mp4'));
  assert.deepEqual(stored, fakeVideo);
  const snapshot = await api(env, '/api/archives/' + snapshotId);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.kind, 'video');
  assert.equal(snapshot.body.blocks, undefined);
  assert.equal(snapshot.body.images, undefined);
  assert.equal(snapshot.body.video.url, '/api/archives/' + snapshotId + '/video');
  assert.equal(snapshot.body.video.hasAudio, true);
  assert.equal(snapshot.body.video.size, fakeVideo.length);
  assert.equal(snapshot.body.video.durationMs, 2000);
  const videoUrl = '/api/archives/' + snapshotId + '/video';
  const full = await api(env, videoUrl);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-length'), String(fakeVideo.length));
  assert.equal(full.headers.get('content-range'), null);
  assert.deepEqual(full.body, fakeVideo);
  const head = await api(env, videoUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers.get('content-length'), String(fakeVideo.length));
  const prefix = await api(env, videoUrl, { headers: { range: 'bytes=0-9' } });
  assert.equal(prefix.status, 206);
  assert.equal(prefix.headers.get('content-range'), `bytes 0-9/${fakeVideo.length}`);
  assert.equal(prefix.headers.get('content-length'), '10');
  assert.deepEqual(prefix.body, fakeVideo.subarray(0, 10));
  const suffix = await api(env, videoUrl, { headers: { range: 'bytes=-16' } });
  assert.equal(suffix.status, 206);
  assert.deepEqual(suffix.body, fakeVideo.subarray(fakeVideo.length - 16));
  const open = await api(env, videoUrl, { headers: { range: 'bytes=100-' } });
  assert.equal(open.status, 206);
  assert.deepEqual(open.body, fakeVideo.subarray(100));
  const out = await api(env, videoUrl, { headers: { range: `bytes=${fakeVideo.length}-` } });
  assert.equal(out.status, 416);
  assert.equal(out.headers.get('content-range'), `bytes */${fakeVideo.length}`);
  const multi = await api(env, videoUrl, { headers: { range: 'bytes=0-1,4-5' } });
  assert.equal(multi.status, 200);
  assert.deepEqual(multi.body, fakeVideo);
  const cross = await api(env, videoUrl, { owner: 'other-owner' });
  assert.equal(cross.status, 404);
  assert.equal(String(cross.headers.get('content-type')).startsWith('video/'), false);
  assert.equal(cross.headers.get('content-range'), null);
  const crossHead = await api(env, videoUrl, { owner: 'other-owner', method: 'HEAD' });
  assert.equal(crossHead.status, 404);
  const noAudioId = crypto.randomUUID();
  await sendMessage(env, { id: noAudioId, text: '无音轨 https://video.qatopic.dev/noaudio' });
  const noAudioActivity = await waitForLink(env, noAudioId, link => link.status === 'saved');
  assert.equal(noAudioActivity.links[0].kind, 'video');
  assert.equal(noAudioActivity.links[0].video.hasAudio, false);
  assert.equal(noAudioActivity.links[0].video.audioCodec, null);
  const noAudioSnap = await api(env, '/api/archives/' + noAudioActivity.links[0].snapshotId);
  assert.equal(noAudioSnap.body.video.hasAudio, false);
  const failId = crypto.randomUUID();
  await sendMessage(env, { id: failId, text: '伪装 https://video.qatopic.dev/fake.mp4 重试 https://video.qatopic.dev/retry' });
  let failActivity = await waitForLink(env, failId, link => link.status === 'failed' || link.status === 'saved');
  assert.equal(failActivity.links[0].errorCode, 'unsupported_format');
  assert.equal(failActivity.links[1].errorCode, 'http_503');
  assert.equal(validated.length, 2);
  const retried = await api(env, `/api/messages/${failId}/archive/retry`, { method: 'POST', json: { revision: failActivity.revision, linkIndex: 1 } });
  assert.equal(retried.status, 200);
  failActivity = await waitForLink(env, failId, link => link.linkIndex === 0 ? link.status === 'failed' : link.status === 'saved');
  assert.equal(failActivity.links[1].kind, 'video');
  assert.equal(failActivity.links[0].status, 'failed');
  assert.equal(retryCalls, 2);
  assert.equal(validated.length, 3);
  toolMissing = true;
  const missingId = crypto.randomUUID();
  await sendMessage(env, { id: missingId, text: '工具缺失 https://video.qatopic.dev/stream' });
  const missingActivity = await waitForLink(env, missingId, link => link.status === 'failed');
  assert.equal(missingActivity.links[0].errorCode, 'video_tool_unavailable');
  assert.match(missingActivity.links[0].reason, /校验工具不可用/);
  assert.equal((await api(env, videoUrl, { headers: { range: 'bytes=0-3' } })).status, 206);
  await archive.close();
  const recordPath = path.join(vaultDir, 'records', messageId + '.md');
  const raw = await readFile(recordPath, 'utf8');
  await writeFile(recordPath, raw.replace('https://video.qatopic.dev/stream?token=secret#frag', 'https://video.qatopic.dev/changed'));
  const reopened = await openArchive({ vault, vaultRoot: vault.rootPath(), validateVideo: async () => { throw new Error('must not fetch'); } });
  const env2 = { JOURNAL: vault, ARCHIVE: reopened.capability };
  assert.equal((await api(env2, videoUrl)).status, 404);
  assert.equal((await api(env2, '/api/archives/' + snapshotId)).status, 404);
  await reopened.close();
});

test('归档调度：慢视频未完成时新消息与后续文章任务不被阻塞', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-schedule-');
  const vault = await openVault(vaultDir);
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  let slowStarted = false;
  const transport = createMockTransport(options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.pathname === '/slow.mp4') {
      slowStarted = true;
      return slowGate.then(() => ({
        status: 200, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('<html>not mp4</html>')
      }));
    }
    if (url.pathname === '/plain') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(GO_HOME_HTML) };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: async () => { throw new Error('slow video must not reach validation'); }
  });
  const env = { JOURNAL: vault, ARCHIVE: archive.capability };
  const slowId = crypto.randomUUID();
  const first = await sendMessage(env, { id: slowId, text: '慢视频 https://video.qatopic.dev/slow.mp4' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const startDeadline = Date.now() + 2000;
  while (!slowStarted && Date.now() < startDeadline) await sleep(10);
  assert.equal(slowStarted, true);
  const slowRunning = await waitForLink(env, slowId, link => link.status === 'running', 2000);
  assert.equal(slowRunning.links[0].status, 'running');
  const laterId = crypto.randomUUID();
  const second = await sendMessage(env, { id: laterId, text: '后续文章 https://blog.qatopic.dev/plain' });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const later = await waitForLink(env, laterId, link => link.status === 'bookmark', 1500);
  assert.equal(later.links[0].status, 'bookmark');
  const stillRunning = await api(env, `/api/messages/${slowId}/activity`);
  assert.equal(stillRunning.body.links[0].status, 'running');
  releaseSlow();
  const failed = await waitForLink(env, slowId, link => link.status === 'failed', 3000);
  assert.equal(failed.links[0].errorCode, 'unsupported_format');
  await archive.close();
});

function fakeMp4Bytes(tag, size = 4096) {
  const body = Buffer.alloc(Math.max(64, size), (tag.codePointAt(0) ?? 65) & 0xff);
  const head = Buffer.alloc(24);
  head.writeUInt32BE(20, 0);
  head.write('ftyp', 4, 'latin1');
  head.write('isom', 8, 'latin1');
  head.writeUInt32BE(512, 12);
  head.write('isommp42', 16, 'latin1');
  head.copy(body, 0);
  return body;
}

test('归档调度：多条慢视频占满视频通道时文章仍能保存且不重复下载', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-video-queue-');
  const vault = await openVault(vaultDir);
  const videos = ['Q', 'R', 'S'].map(tag => ({ tag, path: '/slow-' + tag + '.mp4', body: fakeMp4Bytes(tag, 4096) }));
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const completed = new Map();
  const routes = new Map(videos.map(video => [video.path, {
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(video.body.length) },
    body: video.body,
    chunkSize: 512,
    holdAfterBytes: 512,
    holdGate: gate,
    onDone: () => completed.set(video.path, (completed.get(video.path) || 0) + 1)
  }]));
  routes.set('/plain', {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(GO_HOME_HTML)
  });
  const transport = createVideoTransport(options => {
    const pathname = new URL(options.path, 'https://' + options.hostname).pathname;
    return routes.get(pathname) ?? { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: async () => ({
      container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
      width: 320, height: 240, durationMs: 3000, frameCount: 30
    })
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const videoMsg = crypto.randomUUID();
    const posted = await sendMessage(env, {
      id: videoMsg, text: '慢视频 ' + videos.map(video => 'https://media.qatopic.dev' + video.path).join(' ')
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 3);
    await waitForLink(env, videoMsg, link => link.status === 'running');
    const activeHeld = () => transport.responses.filter(response =>
      response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted).length;
    const abortedResponses = () => transport.responses.filter(response => response.qaState.aborted).length;
    const heldDeadline = Date.now() + 3000;
    while (Date.now() < heldDeadline) {
      if (activeHeld() === 1 && abortedResponses() >= 2) break;
      await sleep(10);
    }
    assert.equal(activeHeld(), 1, '视频下载占一个名额，只保留当前视频连接');
    assert.ok(abortedResponses() >= 2, '排队视频只做有限识别并释放连接');
    const articleMsg = crypto.randomUUID();
    const articlePosted = await sendMessage(env, { id: articleMsg, text: '慢视频旁边继续发文章 https://blog.qatopic.dev/plain' });
    assert.equal(articlePosted.status, 201, JSON.stringify(articlePosted.body));
    const articleSaved = await waitForLink(env, articleMsg, link => link.status === 'bookmark', 2500);
    assert.equal(articleSaved.links[0].status, 'bookmark');
    assert.equal(transport.requests.filter(request => request.path === '/plain').length, 1);
    const stillRunning = await api(env, `/api/messages/${videoMsg}/activity`);
    assert.ok(stillRunning.body.links.every(link => link.status === 'running' || link.status === 'pending'));
    releaseGate();
    const saved = await waitForLink(env, videoMsg, link => link.status === 'saved', 8000);
    assert.equal(new Set(saved.links.map(link => link.snapshotId)).size, 3);
    for (const video of videos) {
      const attempts = transport.requests.filter(request => request.path === video.path).length;
      assert.ok(attempts >= 1 && attempts <= 2, '排队视频最多一次有限识别和一次正式取回');
      assert.equal(completed.get(video.path), 1, '每个视频只完整下载一次');
    }
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
  } finally {
    releaseGate();
    await archive.close();
  }
});

test('归档调度：同条三条慢视频后的文章在视频放行前保存', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-video-mixed-queue-');
  const vault = await openVault(vaultDir);
  const videos = ['Q', 'R', 'S'].map(tag => ({ tag, path: '/mixed-' + tag + '.mp4', body: fakeMp4Bytes(tag, 4096) }));
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const completed = new Map();
  const routes = new Map(videos.map(video => [video.path, {
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(video.body.length) },
    body: video.body,
    chunkSize: 512,
    holdAfterBytes: 512,
    holdGate: gate,
    onDone: () => completed.set(video.path, (completed.get(video.path) || 0) + 1)
  }]));
  routes.set('/mixed-post', {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(richTutorialHtml())
  });
  routes.set('/real.png', { status: 200, headers: { 'content-type': 'image/png' }, body: png });
  const transport = createVideoTransport(options => {
    const pathname = new URL(options.path, 'https://' + options.hostname).pathname;
    return routes.get(pathname) ?? { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: async () => ({
      container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
      width: 320, height: 240, durationMs: 3000, frameCount: 30
    })
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const messageId = crypto.randomUUID();
    const posted = await sendMessage(env, {
      id: messageId,
      text: '同条混发 ' + videos.map(video => 'https://media.qatopic.dev' + video.path).join(' ') +
        ' https://blog.qatopic.dev/mixed-post'
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.archive.queued, 4);
    const activeHeld = () => transport.responses.filter(response =>
      response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted).length;
    const abortedResponses = () => transport.responses.filter(response => response.qaState.aborted).length;
    const heldDeadline = Date.now() + 3000;
    while (Date.now() < heldDeadline) {
      if (activeHeld() === 1 && abortedResponses() >= 2) break;
      await sleep(10);
    }
    const mixed = await waitForLink(env, messageId,
      link => link.linkIndex < 3 ? link.status === 'running' : link.status === 'saved', 1500);
    assert.equal(mixed.links[3].status, 'saved');
    assert.equal(mixed.links[3].title, 'React 教程：思考方式');
    assert.equal(transport.requests.filter(request => request.path === '/mixed-post').length, 1);
    assert.equal(activeHeld(), 1, '视频放行前仅当前视频持有下载连接');
    releaseGate();
    const saved = await waitForLink(env, messageId, link => link.status === 'saved', 8000);
    assert.equal(new Set(saved.links.map(link => link.snapshotId)).size, 4);
    for (const video of videos) {
      const attempts = transport.requests.filter(request => request.path === video.path).length;
      assert.ok(attempts >= 1 && attempts <= 2, '排队视频最多一次有限识别和一次正式取回');
      assert.equal(completed.get(video.path), 1, '每个视频只完整下载一次');
    }
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
  } finally {
    releaseGate();
    await archive.close();
  }
});

test('归档调度：三条慢视频未返回响应头时另发的文章在视频放行前保存', async t => {
  const vaultDir = await tempDir(t, 'shiji-archive-video-headers-queue-');
  const vault = await openVault(vaultDir);
  const videos = ['U', 'V', 'W'].map(tag => ({ tag, path: '/header-' + tag + '.mp4', body: fakeMp4Bytes(tag, 4096) }));
  let releaseHeaders;
  const headersGate = new Promise(resolve => { releaseHeaders = resolve; });
  let releasePause;
  const pauseGate = new Promise(resolve => { releasePause = resolve; });
  const completed = new Map();
  const videoRoutes = new Map(videos.map(video => [video.path, async () => {
    await headersGate;
    return {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(video.body.length) },
      body: video.body,
      chunkSize: 512,
      holdAfterBytes: 512,
      holdGate: pauseGate,
      onDone: () => completed.set(video.path, (completed.get(video.path) || 0) + 1)
    };
  }]));
  const transport = createVideoTransport(async options => {
    const pathname = new URL(options.path, 'https://' + options.hostname).pathname;
    if (videoRoutes.has(pathname)) return await videoRoutes.get(pathname)();
    if (pathname === '/header-post') {
      return {
        status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(richTutorialHtml())
      };
    }
    if (pathname === '/real.png') {
      return { status: 200, headers: { 'content-type': 'image/png' }, body: png };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: async () => ({
      container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
      width: 320, height: 240, durationMs: 3000, frameCount: 30
    })
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const videoId = crypto.randomUUID();
    const videoPosted = await sendMessage(env, {
      id: videoId,
      text: '响应头前 ' + videos.map(video => 'https://media.qatopic.dev' + video.path).join(' ')
    });
    assert.equal(videoPosted.status, 201, JSON.stringify(videoPosted.body));
    assert.equal(videoPosted.body.archive.queued, 3);
    const requestDeadline = Date.now() + 3000;
    while (Date.now() < requestDeadline) {
      const requested = transport.requests.filter(request =>
        videos.some(video => request.path === video.path)).length;
      if (requested === 3 && transport.responses.length === 0) break;
      await sleep(10);
    }
    const articleId = crypto.randomUUID();
    const articlePosted = await sendMessage(env, {
      id: articleId, text: '响应头前另发文章 https://blog.qatopic.dev/header-post'
    });
    assert.equal(articlePosted.status, 201, JSON.stringify(articlePosted.body));
    assert.equal(articlePosted.body.archive.queued, 1);
    releaseHeaders();
    const activeHeld = () => transport.responses.filter(response =>
      response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted).length;
    const abortedResponses = () => transport.responses.filter(response => response.qaState.aborted).length;
    const heldDeadline = Date.now() + 3000;
    while (Date.now() < heldDeadline) {
      if (activeHeld() === 1 && abortedResponses() >= 2) break;
      await sleep(10);
    }
    const articleSaved = await waitForLink(env, articleId, link => link.status === 'saved', 1500);
    assert.equal(articleSaved.links[0].title, 'React 教程：思考方式');
    assert.equal(transport.requests.filter(request => request.path === '/header-post').length, 1);
    const videosStillRunning = await api(env, `/api/messages/${videoId}/activity`);
    assert.deepEqual(videosStillRunning.body.links.map(link => link.status), ['running', 'running', 'running']);
    assert.equal(activeHeld(), 1, '视频放行前仅当前视频持有下载连接');
    releasePause();
    const videosSaved = await waitForLink(env, videoId, link => link.status === 'saved', 8000);
    assert.equal(new Set(videosSaved.links.map(link => link.snapshotId)).size, 3);
    for (const video of videos) {
      const attempts = transport.requests.filter(request => request.path === video.path).length;
      assert.ok(attempts >= 1 && attempts <= 2, '排队视频最多一次有限识别和一次正式取回');
      assert.equal(completed.get(video.path), 1, '每个视频只完整下载一次');
    }
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
  } finally {
    releaseHeaders();
    releasePause();
    await archive.close();
  }
});

test('视频存储预算：未知长度流式写入不侵占磁盘预留空间并可重试', async t => {
  const GiB = 1024 * 1024 * 1024;
  const minFree = ARCHIVE_LIMITS.minFreeDiskBytes;
  const maxArchive = 1024 * 1024 * 1024;
  assert.equal(ARCHIVE_LIMITS.maxVideoBytes, 2 * GiB);
  assert.equal(ARCHIVE_LIMITS.maxPlatformTrackBytes, 2 * GiB);
  assert.equal(ARCHIVE_LIMITS.maxPlatformMergePeakBytes, 4 * GiB);
  assert.equal(ARCHIVE_LIMITS.maxArchiveDiskBytes, 32 * GiB);
  assert.equal(ARCHIVE_LIMITS.minFreeDiskBytes, 2 * GiB);
  assert.equal(ARCHIVE_LIMITS.maxImageBytes, 20 * 1024 * 1024);
  assert.equal(ARCHIVE_LIMITS.maxTotalImageBytes, 80 * 1024 * 1024);
  assert.ok(videoStorageBudget({
    freeBytes: minFree + 2 * GiB, usageBytes: 0,
    minFreeBytes: minFree, maxArchiveBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes, declaredBytes: 2 * GiB
  }));
  assert.equal(videoStorageBudget({
    freeBytes: minFree + 2 * GiB, usageBytes: 0,
    minFreeBytes: minFree, maxArchiveBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes, declaredBytes: 2 * GiB + 1
  }), null);
  assert.ok(videoStorageBudget({
    freeBytes: minFree + 2 * GiB, usageBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes - 2 * GiB,
    minFreeBytes: minFree, maxArchiveBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes, declaredBytes: 2 * GiB
  }));
  assert.equal(videoStorageBudget({
    freeBytes: minFree + 2 * GiB, usageBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes - 2 * GiB,
    minFreeBytes: minFree, maxArchiveBytes: ARCHIVE_LIMITS.maxArchiveDiskBytes, declaredBytes: 2 * GiB + 1
  }), null);
  assert.deepEqual(
    videoStorageBudget({ freeBytes: minFree + 1024, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 0 }),
    { freeSlack: 1024, archiveSlack: maxArchive, required: 0 }
  );
  assert.equal(
    videoStorageBudget({ freeBytes: minFree + 1024, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 16671 }),
    null
  );
  assert.equal(
    videoStorageBudget({ freeBytes: minFree, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 0 }),
    null
  );
  assert.equal(
    videoStorageBudget({ freeBytes: minFree + 1024, usageBytes: 0, minFreeBytes: minFree, maxArchiveBytes: maxArchive, declaredBytes: 1024 }).freeSlack,
    1024
  );
  assert.equal(
    videoStorageBudget({ freeBytes: null, usageBytes: 20, minFreeBytes: minFree, maxArchiveBytes: 100, declaredBytes: 0 }).archiveSlack,
    80
  );
  const body = fakeMp4Bytes('D', 16671);
  for (const withLength of [true, false]) {
    const headers = { 'content-type': 'video/mp4' };
    if (withLength) headers['content-length'] = String(body.length);
    const transport = createVideoTransport(options => {
      const pathname = new URL(options.path, 'https://' + options.hostname).pathname;
      if (pathname !== '/disk.mp4') return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
      return { status: 200, headers, body, chunkSize: 512 };
    });
    const dir = await tempDir(t, withLength ? 'shiji-archive-disk-declared-' : 'shiji-archive-disk-unknown-');
    const vault = await openVault(dir);
    let free = minFree + 1024;
    const archive = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      freeDiskBytes: async () => free,
      fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
      fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
      validateVideo: async () => ({
        container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
        width: 320, height: 240, durationMs: 3000, frameCount: 30
      })
    });
    try {
      const env = { JOURNAL: vault, ARCHIVE: archive.capability };
      const id = crypto.randomUUID();
      const posted = await sendMessage(env, { id, text: '磁盘预留 https://media.qatopic.dev/disk.mp4' });
      assert.equal(posted.status, 201, JSON.stringify(posted.body));
      const failed = await waitForLink(env, id, link => link.status === 'failed', 5000);
      assert.equal(failed.links[0].errorCode, 'storage_full');
      assert.equal(failed.links[0].canRetry, true);
      assert.deepEqual(await readdir(path.join(dir, 'archives', 'staging')), []);
      assert.deepEqual(await readdir(path.join(dir, 'archives', 'snapshots')), []);
      free = minFree + 512 * 1024 * 1024;
      const retried = await api(env, `/api/messages/${id}/archive/retry`, {
        method: 'POST', json: { revision: failed.revision, linkIndex: 0 }
      });
      assert.equal(retried.status, 200, JSON.stringify(retried.body));
      const saved = await waitForLink(env, id, link => link.status === 'saved', 5000);
      assert.equal(saved.links[0].kind, 'video');
      assert.deepEqual(await readdir(path.join(dir, 'archives', 'staging')), []);
      const snapshot = await api(env, '/api/archives/' + saved.links[0].snapshotId);
      assert.equal(snapshot.body.video.size, body.length);
    } finally {
      await archive.close();
    }
  }
});

function platformFormatInfo(id, width, height, overrides = {}) {
  return {
    format_id: id,
    ext: 'mp4',
    vcodec: 'avc1.64001F',
    acodec: 'none',
    width,
    height,
    fps: 30,
    tbr: 100,
    filesize: 4096,
    protocol: 'https',
    ...overrides
  };
}

function platformFormatsFor(shortSides, { vertical = false, muxed = false } = {}) {
  const formats = shortSides.map(side => {
    const [width, height] = vertical ? [side, Math.round(side * 16 / 9)] : [Math.round(side * 16 / 9), side];
    return platformFormatInfo('v' + side, width, height, {
      acodec: muxed ? 'mp4a.40.2' : 'none',
      tbr: side,
      filesize: 4096 + side
    });
  });
  if (!muxed) {
    formats.push({ format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, filesize: 512, protocol: 'https' });
  }
  formats.push({ format_id: 'sb0', ext: 'mhtml', vcodec: 'none', acodec: 'none', format_note: 'storyboard', protocol: 'mhtml' });
  return formats;
}

function platformMetadataFor(overrides = {}) {
  return {
    id: 'dQw4w9WgXcQ',
    title: '合成平台作品',
    duration: 12.5,
    is_live: false,
    formats: platformFormatsFor([360, 720, 1080]),
    ...overrides
  };
}

function selectFromMetadata(metadata, options = {}) {
  const normalized = normalizePlatformCandidates(metadata);
  return selectPlatformFormat({
    formats: normalized.formats,
    durationMs: normalized.durationMs,
    maxDurationMs: 3600000,
    byteLimit: 8 * 1024 * 1024,
    ...options
  });
}

test('YouTube 音轨按英语、中文、平台默认选择，抖音沿用音质排序', () => {
  const [video, audio] = platformFormatsFor([720]);
  const tracks = [
    { ...audio, format_id: 'it', language: 'it', filesize: 900 },
    { ...audio, format_id: 'de', language: 'de', filesize: 800, language_preference: 10 },
    { ...audio, format_id: 'zh', language: 'zh-Hans', filesize: 700 },
    { ...audio, format_id: 'en', language: 'en-US', filesize: 600 }
  ];
  for (const [count, expected] of [[4, 'en'], [3, 'zh'], [2, 'de']]) {
    const formats = [video, ...tracks.slice(0, count)];
    const result = selectFromMetadata({ formats }, { platform: 'youtube' });
    assert.equal(result.audioFormatId, expected);
    assert.equal(selectFromMetadata({ formats }, { platform: 'douyin' }).audioFormatId, 'it');
  }
  const muxed = { ...video, format_id: 'it720', acodec: 'mp4a.40.2', language: 'it' };
  assert.equal(selectFromMetadata({ formats: [muxed, video, ...tracks] }, { platform: 'youtube' }).audioFormatId, 'en');
});

function createFakePlatformAdapter(handler) {
  const calls = [];
  return {
    calls,
    async download(job) {
      calls.push({
        jobId: job.jobId,
        attempt: job.attempt,
        url: job.url,
        originalUrl: job.originalUrl,
        platform: job.platform,
        workId: job.workId,
        quality: job.quality,
        byteLimit: job.byteLimit,
        trackLimit: job.trackLimit,
        peakLimit: job.peakLimit,
        limits: job.limits,
        deadline: job.deadline,
        stagingDir: job.stagingDir,
        signal: job.signal
      });
      return await handler(job, calls.length);
    }
  };
}

async function stagePlatformBody(job, body, metadata = {}) {
  const target = path.join(job.stagingDir, 'platform.mp4');
  await writeFile(target, body);
  return {
    status: 'staged',
    file: target,
    metadata: {
      title: metadata.title ?? '合成平台视频',
      expectAudio: metadata.expectAudio ?? true,
      ...metadata
    }
  };
}

function projectPlatformMetadata(metadata) {
  if (metadata && typeof metadata === 'object' &&
      (metadata._type === 'playlist' || Array.isArray(metadata.entries))) {
    return 'PLAYLIST\t' + JSON.stringify({
      _type: 'playlist', title: metadata.title ?? '',
      playlist_count: Array.isArray(metadata.entries) ? metadata.entries.length : 0
    }) + '\n';
  }
  const info = {};
  for (const key of ['_type', 'title', 'duration', 'is_live', 'live_status']) {
    if (metadata?.[key] !== undefined) info[key] = metadata[key];
  }
  if (!('_type' in info)) info._type = 'video';
  const formats = Array.isArray(metadata?.formats) ? metadata.formats.map(format => {
    const projected = {};
    for (const key of [
      'format_id', 'ext', 'vcodec', 'acodec', 'width', 'height', 'fps', 'tbr',
      'filesize', 'filesize_approx', 'protocol', 'format_note', 'has_drm', 'language', 'language_preference'
    ]) {
      if (format && Object.hasOwn(format, key)) projected[key] = format[key];
    }
    return projected;
  }) : [];
  return 'INFO\t' + JSON.stringify(info) + '\nFORMATS\t' + JSON.stringify(formats) + '\n';
}

function createFakePlatformTool({ metadata = null, metadataSequence = null, download = null } = {}) {
  const invocations = [];
  let metadataCalls = 0;
  const spawnFake = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 9000 + invocations.length;
    child.killed = false;
    let closed = false;
    const close = (code = 0, signal = null) => {
      if (closed) return;
      closed = true;
      child.emit('close', code, signal);
    };
    child.kill = () => {
      child.killed = true;
      setImmediate(() => close(null, 'SIGKILL'));
    };
    const invocation = { command, args: [...args], options, child };
    invocations.push(invocation);
    setImmediate(async () => {
      try {
        if (args.includes('--print') || args.includes('--dump-single-json')) {
          const index = metadataCalls++;
          const raw = metadataSequence
            ? metadataSequence[Math.min(index, metadataSequence.length - 1)]
            : metadata;
          const spec = typeof raw === 'function' ? await raw({ invocation, index }) : raw;
          if (spec?.hang) return;
          if (spec?.exitCode !== undefined && spec.exitCode !== 0) {
            if (spec.stderr) child.stderr.emit('data', Buffer.from(spec.stderr));
            close(spec.exitCode, null);
            return;
          }
          if (spec?.chunks) {
            for (const chunk of spec.chunks) {
              if (spec.stopWhenKilled && child.killed) break;
              child.stdout.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            if (spec.stopWhenKilled && child.killed) return;
            close(0, null);
            return;
          }
          const text = typeof spec === 'string'
            ? spec
            : args.includes('--print') ? projectPlatformMetadata(spec) : JSON.stringify(spec);
          if (text) child.stdout.emit('data', Buffer.from(text));
          close(0, null);
          return;
        }
        const outputIndex = args.indexOf('-o');
        const template = outputIndex >= 0 ? args[outputIndex + 1] : null;
        if (download) {
          await download({
            invocation,
            template: template ? template.replace('%(ext)s', 'mp4') : null,
            child,
            close
          });
          return;
        }
        close(1, null);
      } catch (error) {
        child.stderr.emit('data', Buffer.from(String(error?.message ?? error)));
        close(1, null);
      }
    });
    return child;
  };
  return { spawn: spawnFake, invocations };
}

function platformAdapterJob(stagingDir, overrides = {}) {
  return {
    jobId: crypto.randomUUID(),
    attempt: 1,
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    originalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123',
    platform: 'youtube',
    workId: 'dQw4w9WgXcQ',
    quality: { targetShortSide: 720 },
    byteLimit: 8 * 1024 * 1024,
    limits: { maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000 },
    deadline: Date.now() + 30000,
    signal: new AbortController().signal,
    stagingDir,
    ...overrides
  };
}

async function makePlatformStaging(t, prefix) {
  const dir = await tempDir(t, prefix);
  const staging = path.join(dir, 'staging');
  await mkdir(staging);
  return staging;
}

test('平台识别与 R81 选档：单作品主机路径、六组清晰度、竖屏、缺尺寸、分离音轨与无可用格式', () => {
  assert.deepEqual(recognizePlatformLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=4'), {
    platform: 'youtube', kind: 'work', workId: 'dQw4w9WgXcQ',
    canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  });
  assert.deepEqual(recognizePlatformLink('https://youtu.be/dQw4w9WgXcQ?si=track'), {
    platform: 'youtube', kind: 'work', workId: 'dQw4w9WgXcQ',
    canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  });
  assert.equal(recognizePlatformLink('https://m.youtube.com/shorts/dQw4w9WgXcQ')?.workId, 'dQw4w9WgXcQ');
  assert.equal(recognizePlatformLink('https://www.youtube.com/live/dQw4w9WgXcQ')?.canonicalUrl,
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.deepEqual(recognizePlatformLink('https://www.douyin.com/video/7300000000000000000?previous_page=app'), {
    platform: 'douyin', kind: 'work', workId: '7300000000000000000',
    canonicalUrl: 'https://www.douyin.com/video/7300000000000000000'
  });
  assert.equal(recognizePlatformLink('https://www.iesdouyin.com/share/video/7300000000000000000/?region=CN')?.canonicalUrl,
    'https://www.douyin.com/video/7300000000000000000');
  assert.deepEqual(recognizePlatformLink('https://v.douyin.com/iRNBho6/?share=1'), {
    platform: 'douyin', kind: 'short', shortCode: 'iRNBho6',
    canonicalUrl: 'https://v.douyin.com/iRNBho6/'
  });
  for (const rejected of [
    'https://www.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/watch?list=PL123',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=aaaaaaaaaaa',
    'https://www.youtube.com/@somechannel',
    'https://www.youtube.com/channel/UC123',
    'https://www.youtube.com/results?search_query=test',
    'https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com.evil.test/watch?v=dQw4w9WgXcQ',
    'https://www.douyin.com/',
    'https://www.douyin.com/user/abc',
    'https://www.douyin.com/note/7300000000000000000',
    'https://v.douyin.com.evil.test/iRNBho6',
    'https://v.douyin.com/a/extra'
  ]) {
    assert.equal(recognizePlatformLink(rejected), null, rejected);
  }

  const signed = platformFormatsFor([720]).map(format => ({
    ...format, url: 'https://signed.qatopic.dev/media?token=secret'
  }));
  const normalized = normalizePlatformCandidates(platformMetadataFor({ formats: signed }));
  assert.equal(normalized.title, '合成平台作品');
  assert.equal(normalized.durationMs, 12500);
  assert.equal(JSON.stringify(normalized).includes('secret'), false);
  assert.equal(Object.hasOwn(normalized.formats[0], 'url'), false);
  assert.equal(normalized.formats.find(format => format.formatId === 'sb0').isImage, true);

  for (const [sides, expected] of [
    [[360, 720, 1080], 720],
    [[480, 1080], 480],
    [[360, 1440], 360],
    [[1440, 2160], 1440],
    [[360, 1080], 1080],
    [[2160], 2160]
  ]) {
    const selected = selectFromMetadata(platformMetadataFor({ formats: platformFormatsFor(sides) }));
    assert.equal(selected.ok, true, JSON.stringify({ sides, selected }));
    assert.equal(selected.shortSide, expected);
    assert.equal(selected.videoFormatId, 'v' + expected);
    assert.equal(selected.audioFormatId, 'a140');
    assert.equal(selected.formatSelector, 'v' + expected + '+a140');
    assert.equal(selected.requiresMerge, true);
    assert.equal(selected.hasAudio, true);
  }

  const vertical = selectFromMetadata(platformMetadataFor({ formats: platformFormatsFor([720], { vertical: true }) }));
  assert.equal(vertical.ok, true);
  assert.equal(vertical.shortSide, 720);
  assert.equal(vertical.width, 720);
  assert.equal(vertical.height, 1280);
  assert.equal(vertical.formatSelector, 'v720+a140');

  const muxed = selectFromMetadata(platformMetadataFor({ formats: platformFormatsFor([2160], { muxed: true }) }));
  assert.equal(muxed.ok, true);
  assert.equal(muxed.shortSide, 2160);
  assert.equal(muxed.audioFormatId, null);
  assert.equal(muxed.requiresMerge, false);
  assert.equal(muxed.hasAudio, true);

  const silentFormats = platformFormatsFor([720]).filter(format => format.format_id !== 'a140');
  const silent = selectFromMetadata(platformMetadataFor({ formats: silentFormats }));
  assert.equal(silent.ok, true);
  assert.equal(silent.hasAudio, false);
  assert.equal(silent.requiresMerge, false);

  const missingSizes = platformMetadataFor({
    formats: [
      { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 5000 },
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
    ]
  });
  assert.deepEqual(selectFromMetadata(missingSizes), { ok: false, code: 'size_unknown' });
  const mixedUnknown = platformMetadataFor({
    formats: [
      platformFormatInfo('v720', 1280, 720, { filesize: 5000 }),
      { format_id: 'v1080', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 9000 },
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
    ]
  });
  const mixedSelected = selectFromMetadata(mixedUnknown);
  assert.equal(mixedSelected.ok, true);
  assert.equal(mixedSelected.videoFormatId, 'v720');
  assert.equal(mixedSelected.needsSizeRecheck, true);
  const inapplicableUnknown = selectFromMetadata(platformMetadataFor({
    formats: [
      platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 },
      { format_id: 'vp9unknown', ext: 'mp4', vcodec: 'vp9', acodec: 'none', filesize: 6000 },
      { format_id: 'coverunknown', ext: 'jpg', vcodec: 'mjpeg', acodec: 'none', filesize: 10 },
      { format_id: 'drmunknown', ext: 'mp4', vcodec: 'avc1', acodec: 'none', has_drm: true, filesize: 7000 }
    ]
  }));
  assert.equal(inapplicableUnknown.ok, true);
  assert.equal(inapplicableUnknown.videoFormatId, 'v360');
  assert.equal(inapplicableUnknown.needsSizeRecheck, false);
  const mixedKnown360 = selectFromMetadata(platformMetadataFor({
    formats: [
      platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
      { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 7000 },
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
    ]
  }));
  assert.equal(mixedKnown360.ok, true);
  assert.equal(mixedKnown360.videoFormatId, 'v360');
  assert.equal(mixedKnown360.needsSizeRecheck, true);
  const overLimitMixed = selectFromMetadata(platformMetadataFor({
    formats: [
      platformFormatInfo('v360', 640, 360, { filesize: 9000 }),
      { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 1000 },
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
    ]
  }), { byteLimit: 5000 });
  assert.equal(overLimitMixed.code, 'too_large');

  assert.equal(selectFromMetadata({
    formats: [
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 100 },
      { format_id: 'cover', ext: 'jpg', vcodec: 'mjpeg', acodec: 'none', width: 1280, height: 720, filesize: 10 }
    ]
  }).code, 'no_video_format');
  assert.equal(selectFromMetadata({
    formats: [
      platformFormatInfo('v720', 1280, 720, { vcodec: 'vp9' }),
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 100 }
    ]
  }).code, 'no_video_format');
  assert.equal(selectFromMetadata({
    formats: [
      platformFormatInfo('v720', 1280, 720),
      { format_id: 'a251', ext: 'm4a', vcodec: 'none', acodec: 'opus', filesize: 100 }
    ]
  }).code, 'audio_unavailable');
  assert.equal(selectFromMetadata({
    formats: [platformFormatInfo('v720', 1280, 720, { acodec: 'mp4a.40.2', has_drm: true })]
  }).code, 'no_video_format');
  assert.equal(selectFromMetadata(platformMetadataFor(), { maxDurationMs: 10000 }).code, 'video_too_long');
  assert.equal(selectFromMetadata(platformMetadataFor({ formats: platformFormatsFor([720]) }), { byteLimit: 100 }).code, 'too_large');
});

test('平台受限网络：代理拒绝回环私网与受限端口并钉住公网地址；短链逐跳校验解析', async t => {
  const calls = [];
  const lookups = {
    'allowed.qatopic.dev': [{ address: '93.184.216.34', family: 4 }],
    'private.qatopic.dev': [{ address: '10.0.0.5', family: 4 }]
  };
  const proxy = await createRestrictedProxy({
    lookup: async host => {
      if (host === 'dnsfail.qatopic.dev') throw new Error('dns down');
      return lookups[host] ?? [{ address: '93.184.216.34', family: 4 }];
    },
    connect: options => {
      calls.push(options);
      const socket = new PassThrough();
      setImmediate(() => socket.emit('connect'));
      return socket;
    }
  });
  const proxyPort = Number(new URL(proxy.url).port);
  const connectRequest = authority => new Promise(resolve => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let text = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(text.split('\r\n')[0] || '');
    };
    socket.on('data', chunk => {
      text += chunk.toString('utf8');
      if (text.includes('\r\n\r\n')) finish();
    });
    socket.on('error', finish);
    socket.on('close', finish);
    setTimeout(finish, 1500).unref?.();
  });
  t.after(() => proxy.close());
  assert.equal(await connectRequest('127.0.0.1:443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('localhost:443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('[::1]:443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('private.qatopic.dev:443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('allowed.qatopic.dev:8443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('user@allowed.qatopic.dev:443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('dnsfail.qatopic.dev:443'), 'HTTP/1.1 403 Forbidden');
  assert.equal(await connectRequest('allowed.qatopic.dev:443'), 'HTTP/1.1 200 Connection Established');
  assert.equal(await connectRequest('example.com:443'), 'HTTP/1.1 403 Forbidden');
  assert.deepEqual(calls, [{ host: '93.184.216.34', port: 443, family: 4 }]);
  const denials = proxy.denials();
  assert.ok(denials.includes('blocked_address'));
  assert.ok(denials.includes('blocked_hostname'));
  assert.ok(denials.includes('credentials_url'));
  assert.ok(denials.includes('dns_failed'));
  const plainStatus = await new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: proxyPort, method: 'GET', path: 'http://private.qatopic.dev/x',
      headers: { host: 'private.qatopic.dev' }
    }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(plainStatus, 403);

  const redirectTransport = createMockTransport(options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.hostname === 'v.douyin.com' && url.pathname === '/okCode/') {
      return { status: 302, headers: { location: 'https://www.douyin.com/video/7300000000000000002' } };
    }
    if (url.hostname === 'www.douyin.com' && url.pathname === '/video/7300000000000000002') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from('<html></html>') };
    }
    if (url.hostname === 'v.douyin.com' && url.pathname === '/private/') {
      return { status: 302, headers: { location: 'http://127.0.0.1/secret' } };
    }
    if (url.hostname === 'v.douyin.com' && url.pathname === '/loop/') {
      return { status: 302, headers: { location: 'https://v.douyin.com/loop/' } };
    }
    if (url.hostname === 'v.douyin.com' && url.pathname === '/creds/') {
      return { status: 302, headers: { location: 'https://user:pass@www.douyin.com/video/1' } };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const resolveOptions = {
    lookup: redirectTransport.lookup,
    request: redirectTransport.request,
    limits: ARCHIVE_LIMITS,
    timeoutMs: 2000
  };
  const resolved = await resolveShortLinkUrl('https://v.douyin.com/okCode/', resolveOptions);
  assert.equal(resolved.finalUrl, 'https://www.douyin.com/video/7300000000000000002');
  await assert.rejects(resolveShortLinkUrl('https://v.douyin.com/private/', resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === 'blocked_address');
  await assert.rejects(resolveShortLinkUrl('https://v.douyin.com/loop/', resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === 'too_many_redirects');
  await assert.rejects(resolveShortLinkUrl('https://v.douyin.com/creds/', resolveOptions),
    error => error instanceof ArchiveFetchError && error.code === 'credentials_url');
  assert.equal(redirectTransport.requests.some(request => request.hostname === '127.0.0.1'), false);
});

test('平台适配器：固定参数与隔离环境、R81 精确格式下载、缺尺寸补查、工具缺失、取消与超时', async t => {
  await t.test('同一代理下载中英文字幕，字幕缺失时保留视频', async t => {
    for (const available of [true, false]) {
      const staging = await makePlatformStaging(t, 'shiji-caption-');
      const formats = platformFormatsFor([720]);
      formats[1].language = 'en-US';
      const metadata = projectPlatformMetadata(platformMetadataFor({ formats })).replace('\nFORMATS', '\tCAPS11\nFORMATS');
      const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n';
      const tool = createFakePlatformTool({ metadata, download: async ({ invocation, template, close }) => {
        if (invocation.args.includes('--write-subs')) {
          if (!available) return close(1);
          await writeFile(template.replace(/\.mp4$/, '.zh-Hans.vtt'), vtt + '你好\n');
          await writeFile(template.replace(/\.mp4$/, '.en.vtt'), vtt + 'Hello\n');
        } else {
          await writeFile(template, fakeMp4Bytes('P', 4096));
        }
        close(0);
      } });
      const adapter = createPlatformAdapter({ spawn: tool.spawn });
      const result = await adapter.download(platformAdapterJob(staging));
      assert.equal(result.status, 'staged');
      assert.equal(result.metadata.audioLanguage, 'en-US');
      assert.deepEqual(result.metadata.subtitles, available
        ? [{ lang: 'zh', vtt: vtt + '你好\n' }, { lang: 'en', vtt: vtt + 'Hello\n' }] : []);
      const [first, , subs] = tool.invocations.map(call => call.args);
      assert.equal(subs[subs.indexOf('--proxy') + 1], first[first.indexOf('--proxy') + 1]);
      assert.ok(subs.includes('--write-auto-subs') && subs.includes('--skip-download'));
      assert.deepEqual(await readdir(staging), ['platform.mp4']);
    }
  });
  await t.test('抖音要求有效 Cookie 时给出专门原因且不传递凭据', async t => {
    const staging = await makePlatformStaging(t, 'shiji-douyin-access-');
    const tool = createFakePlatformTool({ metadata: { exitCode: 1, stderr: 'HTTP Error 403: Fresh cookies (not necessarily logged in) are needed' } });
    const adapter = createPlatformAdapter({ spawn: tool.spawn, youtubeCookies: 'unused' });
    const result = await adapter.download(platformAdapterJob(staging, {
      platform: 'douyin', url: 'https://www.douyin.com/video/7300000000000000002'
    }));
    assert.equal(result.reason, 'douyin_login_required');
    assert.equal(tool.invocations[0].args.includes('--cookies'), false);
  });
  await t.test('固定参数、隔离环境、选档后按精确格式下载并只留暂存产物', async t => {
    const staging = await makePlatformStaging(t, 'shiji-platform-adapter-ok-');
    const stagingReal = await realpath(staging);
    const fakeBody = fakeMp4Bytes('P', 4096);
    const tool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ template, close }) => {
        await writeFile(template, fakeBody);
        close(0, null);
      }
    });
    const adapter = createPlatformAdapter({
      ytdlpPath: 'fake-yt-dlp',
      ffmpegPath: '/opt/tools/ffmpeg',
      spawn: tool.spawn
    });
    const result = await adapter.download(platformAdapterJob(staging));
    assert.equal(result.status, 'staged', JSON.stringify(result));
    assert.equal(result.file, path.join(stagingReal, 'platform.mp4'));
    assert.deepEqual(await readFile(result.file), fakeBody);
    assert.equal(result.metadata.title, '合成平台作品');
    assert.equal(result.metadata.expectAudio, true);
    assert.equal(result.metadata.selected.formatSelector, 'v720+a140');
    assert.equal(result.metadata.selected.shortSide, 720);
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.deepEqual(await readdir(staging), ['platform.mp4']);
    assert.equal(tool.invocations.length, 2);
    const metadataCall = tool.invocations[0];
    assert.equal(metadataCall.command, 'fake-yt-dlp');
    for (const flag of ['--ignore-config', '--no-playlist', '--skip-download', '--proxy']) {
      assert.ok(metadataCall.args.includes(flag), flag);
    }
    assert.equal(metadataCall.args.includes('--dump-single-json'), false);
    const printValues = metadataCall.args.filter((arg, index) => metadataCall.args[index - 1] === '--print');
    assert.equal(printValues.length, 3);
    assert.ok(printValues.some(value => value.startsWith('playlist:PLAYLIST\t')));
    assert.ok(printValues.some(value => value.startsWith('video:INFO\t')));
    assert.ok(printValues.some(value => value.startsWith('video:FORMATS\t')));
    const formatTemplate = printValues.find(value => value.startsWith('video:FORMATS\t'));
    for (const field of ['format_id', 'ext', 'vcodec', 'acodec', 'width', 'height', 'fps', 'tbr', 'filesize', 'filesize_approx', 'protocol', 'format_note', 'has_drm']) {
      assert.ok(formatTemplate.includes(field), field);
    }
    for (const excluded of ['description', 'thumbnail', 'url', 'http_headers']) {
      assert.equal(printValues.some(value => value.includes(excluded)), false, excluded);
    }
    const metadataProxyIndex = metadataCall.args.indexOf('--proxy');
    const metadataProxy = metadataCall.args[metadataProxyIndex + 1];
    assert.match(metadataProxy, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(metadataCall.args.at(-1), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(metadataCall.args.some(arg => arg.includes('PL123')), false);
    assert.equal(metadataCall.args.includes('--js-runtimes'), false);
    assert.equal(metadataCall.options.shell, false);
    assert.equal(metadataCall.options.cwd, path.join(stagingReal, 'work'));
    assert.ok(metadataCall.options.env.HOME.startsWith(stagingReal));
    assert.ok(metadataCall.options.env.USERPROFILE.startsWith(stagingReal));
    assert.ok(metadataCall.options.env.TEMP.startsWith(stagingReal));
    assert.equal(metadataCall.options.env.HTTPS_PROXY, metadataProxy);
    assert.equal(metadataCall.options.env.HTTP_PROXY, metadataProxy);
    assert.equal(metadataCall.options.env.NO_PROXY, '');
    assert.equal(Object.keys(metadataCall.options.env).some(key => /^(?:JOURNAL_|.*(?:COOKIE|SECRET|TOKEN).*)$/iu.test(key)), false);
    const downloadCall = tool.invocations[1];
    const formatIndex = downloadCall.args.indexOf('-f');
    assert.equal(downloadCall.args[formatIndex + 1], 'v720+a140');
    assert.ok(downloadCall.args.includes('--merge-output-format'));
    assert.equal(downloadCall.args[downloadCall.args.indexOf('--merge-output-format') + 1], 'mp4');
    assert.equal(downloadCall.args[downloadCall.args.indexOf('--max-filesize') + 1], String(8 * 1024 * 1024));
    assert.equal(downloadCall.args[downloadCall.args.indexOf('--ffmpeg-location') + 1], '/opt/tools/ffmpeg');
    assert.equal(downloadCall.args.at(-1), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  });

  await t.test('JS 运行时参数：裸名称原样、显式绝对路径原样、裸绝对路径按 node 传入，拒绝未知值与相对路径', async t => {
    let sequence = 0;
    const runWithRuntime = async jsRuntime => {
      const staging = await makePlatformStaging(t, `shiji-platform-adapter-jsruntime-${sequence++}-`);
      const tool = createFakePlatformTool({
        metadataSequence: [platformMetadataFor()],
        download: async ({ template, close }) => {
          await writeFile(template, fakeMp4Bytes('J', 2048));
          close(0, null);
        }
      });
      const result = await createPlatformAdapter({
        ytdlpPath: 'fake-yt-dlp', jsRuntime, spawn: tool.spawn
      }).download(platformAdapterJob(staging));
      assert.equal(result.status, 'staged', JSON.stringify(result));
      return tool.invocations.map(call => {
        const index = call.args.indexOf('--js-runtimes');
        return index >= 0 ? call.args[index + 1] : null;
      });
    };
    for (const bare of ['node', 'deno', 'bun', 'quickjs']) {
      assert.deepEqual(await runWithRuntime(bare), [bare, bare], bare);
    }
    assert.deepEqual(await runWithRuntime('/home/lxy/.local/share/shiji/runtime/bin/node'),
      ['node:/home/lxy/.local/share/shiji/runtime/bin/node', 'node:/home/lxy/.local/share/shiji/runtime/bin/node']);
    assert.deepEqual(await runWithRuntime('node:/opt/node24/bin/node'),
      ['node:/opt/node24/bin/node', 'node:/opt/node24/bin/node']);
    assert.deepEqual(await runWithRuntime('deno:/opt/deno/bin/deno'),
      ['deno:/opt/deno/bin/deno', 'deno:/opt/deno/bin/deno']);
    for (const invalid of [
      '--config-locations=/tmp/x', './node', '../bin/node', 'node:./node', 'node:../node',
      'runtimes/node', 'node/bin/node', 'python3', ''
    ]) {
      assert.deepEqual(await runWithRuntime(invalid), [null, null], invalid);
    }
  });

  await t.test('尺寸缺失时补查一次元数据，仍缺失则失败且不下载', async t => {
    const missing = platformMetadataFor({
      formats: [
        { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 5000 },
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
      ]
    });
    const staging = await makePlatformStaging(t, 'shiji-platform-adapter-recheck-');
    const recheckTool = createFakePlatformTool({
      metadataSequence: [missing, platformMetadataFor()],
      download: async ({ template, close }) => {
        await writeFile(template, fakeMp4Bytes('R', 2048));
        close(0, null);
      }
    });
    const recheck = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: recheckTool.spawn })
      .download(platformAdapterJob(staging));
    assert.equal(recheck.status, 'staged', JSON.stringify(recheck));
    assert.equal(recheck.metadata.selected.formatSelector, 'v720+a140');
    assert.equal(recheckTool.invocations.length, 3);
    const missingStaging = await makePlatformStaging(t, 'shiji-platform-adapter-missing-');
    const missingTool = createFakePlatformTool({ metadataSequence: [missing, missing] });
    const failedMissing = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: missingTool.spawn })
      .download(platformAdapterJob(missingStaging));
    assert.deepEqual(failedMissing, { status: 'failed', reason: 'platform_format_unavailable', retryable: false });
    assert.equal(missingTool.invocations.length, 2);
    assert.deepEqual(await readdir(missingStaging), []);
  });

  await t.test('混合已知与未知尺寸时补查一次：补齐 720 选 720，仍未知取最优已知，不选未知，补查失败保留已知', async t => {
    const mixedMetadata = platformMetadataFor({
      formats: [
        platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
        { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 7000 },
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
      ]
    });
    const filledMetadata = platformMetadataFor({
      formats: [
        platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
        platformFormatInfo('v720', 1280, 720, { filesize: 7000 }),
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
      ]
    });
    const runCase = async (prefix, metadataSequence) => {
      const staging = await makePlatformStaging(t, prefix);
      const tool = createFakePlatformTool({
        metadataSequence,
        download: async ({ template, close }) => {
          await writeFile(template, fakeMp4Bytes('M', 2048));
          close(0, null);
        }
      });
      const result = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: tool.spawn })
        .download(platformAdapterJob(staging));
      return { result, tool };
    };

    const filled = await runCase('shiji-platform-adapter-mixed-filled-', [mixedMetadata, filledMetadata]);
    assert.equal(filled.result.status, 'staged', JSON.stringify(filled.result));
    assert.equal(filled.result.metadata.selected.formatSelector, 'v720+a140');
    assert.equal(filled.result.metadata.selected.shortSide, 720);
    assert.equal(filled.tool.invocations.length, 3);
    const filledDownload = filled.tool.invocations[2];
    assert.equal(filledDownload.args[filledDownload.args.indexOf('-f') + 1], 'v720+a140');

    const stillUnknown = await runCase('shiji-platform-adapter-mixed-unknown-', [mixedMetadata, mixedMetadata]);
    assert.equal(stillUnknown.result.status, 'staged', JSON.stringify(stillUnknown.result));
    assert.equal(stillUnknown.result.metadata.selected.formatSelector, 'v360+a140');
    assert.equal(stillUnknown.result.metadata.selected.shortSide, 360);
    assert.equal(stillUnknown.tool.invocations.length, 3);

    const recheckFailed = await runCase('shiji-platform-adapter-mixed-recheck-failed-', [
      mixedMetadata,
      { exitCode: 1, stderr: 'ERROR: network down' }
    ]);
    assert.equal(recheckFailed.result.status, 'staged', JSON.stringify(recheckFailed.result));
    assert.equal(recheckFailed.result.metadata.selected.formatSelector, 'v360+a140');
    assert.equal(recheckFailed.tool.invocations.length, 3);

    const unknownOnlyMetadata = platformMetadataFor({
      formats: [
        { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 7000 },
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 },
        platformFormatInfo('cover', 1280, 720, { ext: 'jpg', vcodec: 'mjpeg' })
      ]
    });
    const unknownOnlyRecheckFailed = await runCase('shiji-platform-adapter-unknown-recheck-failed-', [
      unknownOnlyMetadata,
      { exitCode: 1, stderr: 'ERROR: network down' }
    ]);
    assert.equal(unknownOnlyRecheckFailed.result.status, 'failed');
    assert.equal(unknownOnlyRecheckFailed.result.reason, 'platform_failed');
    assert.equal(unknownOnlyRecheckFailed.tool.invocations.length, 2);

    const inapplicableMetadata = platformMetadataFor({
      formats: [
        platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
        { format_id: 'vp9unknown', ext: 'mp4', vcodec: 'vp9', acodec: 'none', filesize: 6000 },
        { format_id: 'drmunknown', ext: 'mp4', vcodec: 'avc1', acodec: 'none', has_drm: true, filesize: 7000 },
        { format_id: 'coverunknown', ext: 'jpg', vcodec: 'mjpeg', acodec: 'none', filesize: 10 },
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
      ]
    });
    const noRecheck = await runCase('shiji-platform-adapter-inapplicable-no-recheck-', [inapplicableMetadata]);
    assert.equal(noRecheck.result.status, 'staged', JSON.stringify(noRecheck.result));
    assert.equal(noRecheck.result.metadata.selected.formatSelector, 'v360+a140');
    assert.equal(noRecheck.tool.invocations.length, 2);
  });

  await t.test('混合已知未知补查失败时保留取消安全阻断与明确不可用超限结果，禁止继续下载', async t => {
    const mixedMetadata = platformMetadataFor({
      formats: [
        platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
        { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 7000 },
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
      ]
    });
    const runCase = async (prefix, metadataSequence, { jobOverrides = {}, adapterOptions = {} } = {}) => {
      const staging = await makePlatformStaging(t, prefix);
      const tool = createFakePlatformTool({
        metadataSequence,
        download: async ({ template, close }) => {
          await writeFile(template, fakeMp4Bytes('N', 2048));
          close(0, null);
        }
      });
      const result = await createPlatformAdapter({
        ytdlpPath: 'fake-yt-dlp',
        spawn: tool.spawn,
        ...adapterOptions
      }).download(platformAdapterJob(staging, jobOverrides));
      return { result, tool, staging };
    };

    const playlist = await runCase('shiji-platform-adapter-recheck-playlist-', [
      mixedMetadata,
      { _type: 'playlist', entries: [platformMetadataFor()] }
    ]);
    assert.deepEqual(playlist.result, { status: 'failed', reason: 'platform_unsupported_target', retryable: false });
    assert.equal(playlist.tool.invocations.length, 2);
    assert.deepEqual(await readdir(playlist.staging), []);

    const live = await runCase('shiji-platform-adapter-recheck-live-', [
      mixedMetadata,
      platformMetadataFor({ is_live: true })
    ]);
    assert.deepEqual(live.result, { status: 'failed', reason: 'platform_live_unsupported', retryable: false });
    assert.equal(live.tool.invocations.length, 2);
    assert.deepEqual(await readdir(live.staging), []);

    const tooLong = await runCase('shiji-platform-adapter-recheck-toolong-', [
      mixedMetadata,
      platformMetadataFor({ duration: 999999 })
    ]);
    assert.deepEqual(tooLong.result, { status: 'failed', reason: 'video_too_long', retryable: false });
    assert.equal(tooLong.tool.invocations.length, 2);
    assert.deepEqual(await readdir(tooLong.staging), []);

    const overBytes = await runCase('shiji-platform-adapter-recheck-overbytes-', [
      mixedMetadata,
      platformMetadataFor({
        formats: [
          platformFormatInfo('v360', 640, 360, { filesize: 9 * 1024 * 1024 }),
          { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 7000 },
          { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
        ]
      })
    ]);
    assert.deepEqual(overBytes.result, { status: 'failed', reason: 'too_large', retryable: false });
    assert.equal(overBytes.tool.invocations.length, 2);
    assert.deepEqual(await readdir(overBytes.staging), []);

    const diskMixedMetadata = platformMetadataFor({
      formats: [
        platformFormatInfo('v360', 640, 360, { filesize: 5000 }),
        { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 5500 },
        { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
      ]
    });
    const diskLimited = await runCase('shiji-platform-adapter-recheck-disk-limited-', [
      diskMixedMetadata,
      platformMetadataFor({
        formats: [
          platformFormatInfo('v360', 640, 360, { filesize: 9000 }),
          { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 5500 },
          { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
        ]
      })
    ], { jobOverrides: { byteLimit: 6000, limits: { maxVideoBytes: 8 * 1024 * 1024, maxVideoDurationMs: 3600000 } } });
    assert.deepEqual(diskLimited.result, { status: 'failed', reason: 'storage_full', retryable: true });
    assert.equal(diskLimited.tool.invocations.length, 2);
    assert.deepEqual(await readdir(diskLimited.staging), []);

    const unavailable = await runCase('shiji-platform-adapter-recheck-unavailable-', [
      mixedMetadata,
      platformMetadataFor({
        formats: [
          platformFormatInfo('v360', 640, 360, { filesize: 5000, has_drm: true }),
          { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 7000 },
          { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 500 }
        ]
      })
    ]);
    assert.deepEqual(unavailable.result, { status: 'failed', reason: 'platform_format_unavailable', retryable: false });
    assert.equal(unavailable.tool.invocations.length, 2);
    assert.deepEqual(await readdir(unavailable.staging), []);

    const blocked = await runCase('shiji-platform-adapter-recheck-blocked-', [
      mixedMetadata,
      { exitCode: 1, stderr: 'ERROR: network blocked' }
    ], {
      adapterOptions: {
        createProxy: async () => ({
          url: 'http://127.0.0.1:1',
          denials: () => ['blocked_address'],
          close: async () => {}
        })
      }
    });
    assert.deepEqual(blocked.result, { status: 'failed', reason: 'blocked_address', retryable: false });
    assert.equal(blocked.tool.invocations.length, 2);
    assert.deepEqual(await readdir(blocked.staging), []);

    const cancelStaging = await makePlatformStaging(t, 'shiji-platform-adapter-recheck-cancel-');
    const cancelTool = createFakePlatformTool({ metadataSequence: [mixedMetadata, { hang: true }] });
    const controller = new AbortController();
    const cancelPromise = createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: cancelTool.spawn })
      .download(platformAdapterJob(cancelStaging, { signal: controller.signal }));
    const recheckDeadline = Date.now() + 2000;
    while (cancelTool.invocations.length < 2 && Date.now() < recheckDeadline) await sleep(10);
    assert.equal(cancelTool.invocations.length, 2);
    controller.abort();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.status, 'failed');
    assert.equal(cancelled.reason, 'aborted');
    assert.equal(cancelTool.invocations.length, 2);
    assert.equal(cancelTool.invocations[1].child.killed, true);
    assert.deepEqual(await readdir(cancelStaging), []);
  });

  await t.test('工具缺失、取消、超时、退出失败、缺失产物与超限均明确失败并清理暂存', async t => {
    const missingStaging = await makePlatformStaging(t, 'shiji-platform-adapter-nomissing-');
    const missingToolAdapter = createPlatformAdapter({
      ytdlpPath: path.join(path.dirname(missingStaging), 'no-such-yt-dlp'),
      ffmpegPath: 'ffmpeg'
    });
    const noTool = await missingToolAdapter.download(platformAdapterJob(missingStaging, { deadline: Date.now() + 15000 }));
    assert.deepEqual(noTool, { status: 'failed', reason: 'platform_tool_unavailable', retryable: true });
    assert.deepEqual(await readdir(missingStaging), []);

    const cancelStaging = await makePlatformStaging(t, 'shiji-platform-adapter-cancel-');
    const cancelTool = createFakePlatformTool({ metadataSequence: [{ hang: true }] });
    const controller = new AbortController();
    const cancelPromise = createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: cancelTool.spawn })
      .download(platformAdapterJob(cancelStaging, { signal: controller.signal }));
    await sleep(20);
    controller.abort();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.status, 'failed');
    assert.equal(cancelled.reason, 'aborted');
    assert.equal(cancelTool.invocations.length, 1);
    assert.equal(cancelTool.invocations[0].child.killed, true);
    assert.deepEqual(await readdir(cancelStaging), []);

    const timeoutStaging = await makePlatformStaging(t, 'shiji-platform-adapter-timeout-');
    const timeoutTool = createFakePlatformTool({ metadataSequence: [{ hang: true }] });
    const timedOut = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: timeoutTool.spawn })
      .download(platformAdapterJob(timeoutStaging, { deadline: Date.now() + 40 }));
    assert.equal(timedOut.status, 'failed');
    assert.equal(timedOut.reason, 'platform_timeout');
    assert.equal(timeoutTool.invocations[0].child.killed, true);
    assert.deepEqual(await readdir(timeoutStaging), []);

    const exitStaging = await makePlatformStaging(t, 'shiji-platform-adapter-exit-');
    const exitTool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ child, close }) => {
        child.stderr.emit('data', Buffer.from('ERROR: HTTP Error 403: Forbidden'));
        close(4, null);
      }
    });
    const exitFailed = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: exitTool.spawn })
      .download(platformAdapterJob(exitStaging));
    assert.equal(exitFailed.status, 'failed');
    assert.equal(exitFailed.reason, 'platform_failed');
    assert.deepEqual(await readdir(exitStaging), []);

    const missingOutputStaging = await makePlatformStaging(t, 'shiji-platform-adapter-nooutput-');
    const missingOutputTool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ close }) => close(0, null)
    });
    const missingOutput = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: missingOutputTool.spawn })
      .download(platformAdapterJob(missingOutputStaging));
    assert.equal(missingOutput.status, 'failed');
    assert.equal(missingOutput.reason, 'platform_invalid_output');
    assert.deepEqual(await readdir(missingOutputStaging), []);

    const oversizeStaging = await makePlatformStaging(t, 'shiji-platform-adapter-oversize-');
    const oversizeTool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ template, close }) => {
        await writeFile(template, fakeMp4Bytes('Z', 4096));
        close(0, null);
      }
    });
    const oversize = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: oversizeTool.spawn })
      .download(platformAdapterJob(oversizeStaging, {
        byteLimit: 2048, limits: { maxVideoBytes: 1024 * 1024, maxVideoDurationMs: 3600000 }
      }));
    assert.deepEqual(oversize, { status: 'failed', reason: 'storage_full', retryable: true });
    assert.deepEqual(await readdir(oversizeStaging), []);

    const selectionLimitStaging = await makePlatformStaging(t, 'shiji-platform-adapter-selectlimit-');
    const selectionLimitTool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor({
        formats: [
          platformFormatInfo('v720', 1280, 720, { filesize: 100000 }),
          { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 1000 }
        ]
      })]
    });
    const selectionLimit = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: selectionLimitTool.spawn })
      .download(platformAdapterJob(selectionLimitStaging, {
        byteLimit: 2048, limits: { maxVideoBytes: 1024 * 1024, maxVideoDurationMs: 3600000 }
      }));
    assert.deepEqual(selectionLimit, { status: 'failed', reason: 'storage_full', retryable: true });
    assert.equal(selectionLimitTool.invocations.length, 1);
    assert.deepEqual(await readdir(selectionLimitStaging), []);

    const playlistStaging = await makePlatformStaging(t, 'shiji-platform-adapter-playlist-');
    const playlistTool = createFakePlatformTool({
      metadataSequence: [{ _type: 'playlist', entries: [platformMetadataFor()] }]
    });
    const playlistResult = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: playlistTool.spawn })
      .download(platformAdapterJob(playlistStaging));
    assert.deepEqual(playlistResult, { status: 'failed', reason: 'platform_unsupported_target', retryable: false });
    assert.equal(playlistTool.invocations.length, 1);
    assert.deepEqual(await readdir(playlistStaging), []);

    const isolationStaging = await makePlatformStaging(t, 'shiji-platform-adapter-isolation-');
    const isolationTool = createFakePlatformTool({ metadataSequence: [platformMetadataFor()] });
    const isolationResult = await createPlatformAdapter({
      ytdlpPath: 'fake-yt-dlp',
      spawn: isolationTool.spawn,
      createProxy: async () => { throw new Error('proxy listen failed'); }
    }).download(platformAdapterJob(isolationStaging));
    assert.deepEqual(isolationResult, { status: 'failed', reason: 'platform_isolation_unavailable', retryable: true });
    assert.equal(isolationTool.invocations.length, 0);
    assert.deepEqual(await readdir(isolationStaging), []);

    const mergeMissingStaging = await makePlatformStaging(t, 'shiji-platform-adapter-merge-missing-');
    const mergeMissingTool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ child, close }) => {
        child.stderr.emit('data', Buffer.from('ERROR: ffmpeg is not installed. Aborting due to --abort-on-error'));
        close(1, null);
      }
    });
    const mergeMissing = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: mergeMissingTool.spawn })
      .download(platformAdapterJob(mergeMissingStaging));
    assert.deepEqual(mergeMissing, { status: 'failed', reason: 'platform_tool_unavailable', retryable: true });
    assert.deepEqual(await readdir(mergeMissingStaging), []);

    const liveStaging = await makePlatformStaging(t, 'shiji-platform-adapter-live-');
    const liveTool = createFakePlatformTool({ metadataSequence: [platformMetadataFor({ is_live: true })] });
    const liveResult = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: liveTool.spawn })
      .download(platformAdapterJob(liveStaging));
    assert.deepEqual(liveResult, { status: 'failed', reason: 'platform_live_unsupported', retryable: false });
    assert.deepEqual(await readdir(liveStaging), []);

    const invalidStaging = await makePlatformStaging(t, 'shiji-platform-adapter-invalid-');
    const invalidTool = createFakePlatformTool({ metadataSequence: ['not json'] });
    const invalidResult = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: invalidTool.spawn })
      .download(platformAdapterJob(invalidStaging));
    assert.deepEqual(invalidResult, { status: 'failed', reason: 'platform_invalid_metadata', retryable: false });
    assert.deepEqual(await readdir(invalidStaging), []);
  });
});

const validatePlatformVideo = async filePath => {
  const data = await readFile(filePath);
  const hasAudio = data[64] !== 0x4d;
  return {
    container: 'mp4', videoCodec: 'h264', audioCodec: hasAudio ? 'aac' : null, hasAudio,
    width: 1280, height: 720, durationMs: 3000, frameCount: 60
  };
};

test('平台视频归档：YouTube 单作品全路径、混发文章与直链共享视频名额', async t => {
  const vaultDir = await tempDir(t, 'shiji-platform-mixed-');
  const vault = await openVault(vaultDir);
  const directBody = fakeMp4Bytes('D', 4096);
  const platformBody = fakeMp4Bytes('P', 4096);
  let releaseDirect;
  const directGate = new Promise(resolve => { releaseDirect = resolve; });
  let releasePlatform;
  const platformGate = new Promise(resolve => { releasePlatform = resolve; });
  const directRequests = [];
  const transport = createVideoTransport(async options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.pathname === '/direct.mp4') {
      directRequests.push(options.path);
      return {
        responseGate: directGate,
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(directBody.length) },
        body: directBody
      };
    }
    if (url.pathname === '/watch-post') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(richTutorialHtml()) };
    }
    if (url.pathname === '/real.png') {
      return { status: 200, headers: { 'content-type': 'image/png' }, body: png };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const adapter = createFakePlatformAdapter(async job => {
    await platformGate;
    return await stagePlatformBody(job, platformBody, { title: '合成 YouTube 720p 作品', expectAudio: true });
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: validatePlatformVideo,
    platformAdapter: adapter
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const messageId = crypto.randomUUID();
    const posted = await sendMessage(env, {
      id: messageId,
      text: '平台 https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123 直链 https://media.qatopic.dev/direct.mp4 文章 https://blog.qatopic.dev/watch-post'
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const deadline = Date.now() + 4000;
    let activity = null;
    while (Date.now() < deadline) {
      const response = await api(env, `/api/messages/${messageId}/activity`);
      activity = response.body;
      if (adapter.calls.length === 1 && activity?.links?.[2]?.status === 'saved') break;
      await sleep(15);
    }
    assert.equal(adapter.calls.length, 1);
    assert.equal(activity.links[2].status, 'saved');
    assert.equal(activity.links[0].status, 'running');
    assert.ok(['running', 'pending'].includes(activity.links[1].status));
    assert.equal(adapter.calls[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(adapter.calls[0].originalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123');
    assert.equal(adapter.calls[0].platform, 'youtube');
    assert.equal(adapter.calls[0].quality.targetShortSide, 720);
    const stagingRoot = path.join(await realpath(vault.rootPath()), 'archives', 'staging');
    assert.ok(adapter.calls[0].stagingDir.startsWith(stagingRoot + path.sep));
    assert.equal(directRequests.length, 1);
    releaseDirect();
    await sleep(120);
    const during = await api(env, `/api/messages/${messageId}/activity`);
    assert.equal(during.body.links[1].status, 'running');
    assert.equal(during.body.links[1].snapshotId, undefined);
    assert.equal(adapter.calls.length, 1);
    releasePlatform();
    const saved = await waitForLink(env, messageId, link => link.status === 'saved', 8000);
    assert.equal(saved.links[0].kind, 'video');
    assert.equal(saved.links[1].kind, 'video');
    assert.equal(saved.links[2].title, 'React 教程：思考方式');
    assert.equal(directRequests.length, 2);
    assert.equal(adapter.calls.length, 1);
    const platformSnap = saved.links[0].snapshotId;
    const snapshot = await api(env, '/api/archives/' + platformSnap);
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.kind, 'video');
    assert.equal(snapshot.body.title, '合成 YouTube 720p 作品');
    assert.equal(snapshot.body.video.width, 1280);
    assert.equal(snapshot.body.video.height, 720);
    assert.equal(snapshot.body.video.hasAudio, true);
    assert.equal(snapshot.body.video.audioCodec, 'aac');
    const videoResponse = await api(env, snapshot.body.video.url);
    assert.equal(videoResponse.status, 200);
    assert.deepEqual(videoResponse.body, platformBody);
    const rangeResponse = await api(env, snapshot.body.video.url, { headers: { range: 'bytes=10-19' } });
    assert.equal(rangeResponse.status, 206);
    assert.deepEqual(rangeResponse.body, platformBody.subarray(10, 20));
    const manifestFile = path.join(vaultDir, 'archives', 'snapshots', platformSnap, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    assert.equal(manifest.kind, 'video');
    assert.equal(manifest.sourceUrl, 'https://www.youtube.com/watch');
    assert.equal(JSON.stringify(manifest).includes('PL123'), false);
    assert.equal(manifest.video.width, 1280);
    assert.equal(manifest.video.height, 720);
    assert.equal(manifest.video.hasAudio, true);
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
    const snapshots = await readdir(path.join(vaultDir, 'archives', 'snapshots'));
    assert.equal(snapshots.length, 3);
  } finally {
    releaseDirect();
    releasePlatform();
    await archive.close();
  }
});

test('平台视频：短链解析、未指向单作品、失败原因与单条重试、越界输出拒绝、音轨缺失与参数校验', async t => {
  const vaultDir = await tempDir(t, 'shiji-platform-failures-');
  const vault = await openVault(vaultDir);
  const outsidePath = path.join(vaultDir, 'outside.mp4');
  const outsideBytes = fakeMp4Bytes('O', 1024);
  await writeFile(outsidePath, outsideBytes);
  const workTags = new Map([
    ['7300000000000000001', 'A'],
    ['aaaaaaaaaaa', 'B'],
    ['ccccccccccc', 'M']
  ]);
  let failOnceCalls = 0;
  const adapter = createFakePlatformAdapter(async job => {
    if (job.workId === 'aaaaaaaaaaa') {
      failOnceCalls++;
      if (failOnceCalls === 1) return { status: 'failed', reason: 'platform_failed', retryable: true };
    }
    if (job.workId === 'bbbbbbbbbbb') {
      return { status: 'staged', file: outsidePath, metadata: { title: '越界输出', expectAudio: true } };
    }
    const tag = workTags.get(job.workId) ?? 'X';
    return await stagePlatformBody(job, fakeMp4Bytes(tag, 2048), {
      title: '合成作品 ' + job.workId.slice(0, 4),
      expectAudio: true
    });
  });
  const shortLinks = new Map([
    ['https://v.douyin.com/okCode/', async () => ({ finalUrl: 'https://www.douyin.com/video/7300000000000000001' })],
    ['https://v.douyin.com/homeCode/', async () => ({ finalUrl: 'https://www.douyin.com/' })],
    ['https://v.douyin.com/blockedCode/', async () => { throw new ArchiveFetchError('blocked_address'); }]
  ]);
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    validateVideo: validatePlatformVideo,
    platformAdapter: adapter,
    resolveShortLink: async url => {
      const handler = shortLinks.get(url);
      if (!handler) throw new Error('unexpected short link ' + url);
      return await handler();
    }
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const sendAndWait = async (text, predicate, timeout = 5000) => {
      const id = crypto.randomUUID();
      const posted = await sendMessage(env, { id, text });
      assert.equal(posted.status, 201, JSON.stringify(posted.body));
      const activity = await waitForLink(env, id, predicate, timeout);
      return { id, activity };
    };

    const okShort = await sendAndWait('短链 https://v.douyin.com/okCode/?from=share', link => link.status === 'saved');
    assert.equal(okShort.activity.links[0].kind, 'video');
    assert.equal(okShort.activity.links[0].url, 'https://v.douyin.com/okCode/?from=share');
    assert.equal(adapter.calls.at(-1).url, 'https://www.douyin.com/video/7300000000000000001');
    assert.equal(adapter.calls.at(-1).platform, 'douyin');
    const firstSnapshot = okShort.activity.links[0].snapshotId;
    assert.equal((await api(env, '/api/archives/' + firstSnapshot)).status, 200);
    const firstRange = await api(env, '/api/archives/' + firstSnapshot + '/video', { headers: { range: 'bytes=0-3' } });
    assert.equal(firstRange.status, 206);

    const callsBeforeHome = adapter.calls.length;
    const homeShort = await sendAndWait('短链主页 https://v.douyin.com/homeCode/', link => link.status === 'failed');
    assert.equal(homeShort.activity.links[0].errorCode, 'platform_unsupported_target');
    assert.equal(homeShort.activity.links[0].canRetry, true);
    assert.equal(adapter.calls.length, callsBeforeHome);

    const blockedShort = await sendAndWait('短链私网 https://v.douyin.com/blockedCode/', link => link.status === 'failed');
    assert.equal(blockedShort.activity.links[0].errorCode, 'blocked_address');
    assert.equal(adapter.calls.length, callsBeforeHome);

    const failOnce = await sendAndWait('重试 https://www.youtube.com/watch?v=aaaaaaaaaaa', link => link.status === 'failed');
    assert.equal(failOnce.activity.links[0].errorCode, 'platform_failed');
    assert.match(failOnce.activity.links[0].reason, /平台视频下载失败/);
    assert.equal(failOnce.activity.links[0].canRetry, true);
    assert.equal(adapter.calls.length, callsBeforeHome + 1);
    assert.equal((await api(env, '/api/archives/' + firstSnapshot)).status, 200);
    const retried = await api(env, `/api/messages/${failOnce.id}/archive/retry`, {
      method: 'POST', json: { revision: failOnce.activity.revision, linkIndex: 0 }
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    const recovered = await waitForLink(env, failOnce.id, link => link.status === 'saved');
    assert.equal(recovered.links[0].kind, 'video');
    assert.notEqual(recovered.links[0].snapshotId, firstSnapshot);
    assert.equal(adapter.calls.length, callsBeforeHome + 2);
    assert.equal((await api(env, '/api/archives/' + firstSnapshot)).status, 200);
    assert.equal((await api(env, '/api/archives/' + recovered.links[0].snapshotId)).status, 200);

    const outside = await sendAndWait('越界 https://www.youtube.com/watch?v=bbbbbbbbbbb', link => link.status === 'failed');
    assert.equal(outside.activity.links[0].errorCode, 'platform_invalid_output');
    assert.match(outside.activity.links[0].reason, /平台下载结果无效/);
    assert.equal(outside.activity.links[0].canRetry, true);
    assert.deepEqual(await readFile(outsidePath), outsideBytes);
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);

    const missingAudio = await sendAndWait('无音轨 https://www.youtube.com/watch?v=ccccccccccc', link => link.status === 'failed');
    assert.equal(missingAudio.activity.links[0].errorCode, 'platform_audio_missing');
    assert.match(missingAudio.activity.links[0].reason, /缺少原声音轨/);
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
    const snapshots = await readdir(path.join(vaultDir, 'archives', 'snapshots'));
    assert.equal(snapshots.length, 2);
  } finally {
    await archive.close();
  }
});

test('平台视频：未注入适配器时明确工具不可用，文章与直链不受影响', async t => {
  const vaultDir = await tempDir(t, 'shiji-platform-noadapter-');
  const vault = await openVault(vaultDir);
  const transport = createMockTransport(options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.pathname === '/watch-post') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(richTutorialHtml()) };
    }
    if (url.pathname === '/real.png') {
      return { status: 200, headers: { 'content-type': 'image/png' }, body: png };
    }
    if (url.pathname === '/direct.mp4') {
      return { status: 200, headers: { 'content-type': 'video/mp4' }, body: fakeMp4Bytes('L', 2048) };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: validatePlatformVideo
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, {
      id,
      text: '平台 https://www.youtube.com/watch?v=hhhhhhhhhhh 直链 https://media.qatopic.dev/direct.mp4 文章 https://blog.qatopic.dev/watch-post'
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const activity = await waitForLink(env, id,
      link => link.status === 'saved' || link.status === 'failed' || link.status === 'bookmark', 5000);
    assert.equal(activity.links[0].status, 'failed');
    assert.equal(activity.links[0].errorCode, 'platform_tool_unavailable');
    assert.equal(activity.links[0].reason, '平台下载工具不可用，未保存服务器副本。');
    assert.equal(activity.links[0].canRetry, true);
    assert.equal(activity.links[1].kind, 'video');
    assert.equal(activity.links[1].status, 'saved');
    assert.equal(activity.links[2].status, 'saved');
  } finally {
    await archive.close();
  }
});

test('平台视频：空间不足、任务超时、关闭取消后重启恢复、发布后不重复下载与来源改写迟到拒绝', async t => {
  await t.test('空间不足在调用工具前失败并清理', async t => {
    const vaultDir = await tempDir(t, 'shiji-platform-storage-');
    const vault = await openVault(vaultDir);
    const adapter = createFakePlatformAdapter(async () => {
      throw new Error('adapter must not run without disk headroom');
    });
    const archive = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      freeDiskBytes: async () => ARCHIVE_LIMITS.minFreeDiskBytes,
      validateVideo: validatePlatformVideo,
      platformAdapter: adapter
    });
    try {
      const env = { JOURNAL: vault, ARCHIVE: archive.capability };
      const id = crypto.randomUUID();
      const posted = await sendMessage(env, { id, text: '空间不足 https://www.youtube.com/watch?v=iiiiiiiiiii' });
      assert.equal(posted.status, 201, JSON.stringify(posted.body));
      const failed = await waitForLink(env, id, link => link.status === 'failed', 4000);
      assert.equal(failed.links[0].errorCode, 'storage_full');
      assert.equal(failed.links[0].reason, '存储空间不足，暂时无法保存视频。');
      assert.equal(failed.links[0].canRetry, true);
      assert.equal(adapter.calls.length, 0);
      assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
    } finally {
      await archive.close();
    }
  });

  await t.test('任务超时终止平台下载并标记 platform_timeout', async t => {
    const vaultDir = await tempDir(t, 'shiji-platform-timeout-');
    const vault = await openVault(vaultDir);
    let aborted = false;
    const adapter = createFakePlatformAdapter(job => new Promise(resolve => {
      job.signal.addEventListener('abort', () => {
        aborted = true;
        resolve({ status: 'failed', reason: 'aborted', retryable: true });
      }, { once: true });
    }));
    const archive = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      limits: { ...ARCHIVE_LIMITS, videoJobTimeoutMs: 150 },
      validateVideo: validatePlatformVideo,
      platformAdapter: adapter
    });
    try {
      const env = { JOURNAL: vault, ARCHIVE: archive.capability };
      const id = crypto.randomUUID();
      const posted = await sendMessage(env, { id, text: '超时 https://www.youtube.com/watch?v=jjjjjjjjjjj' });
      assert.equal(posted.status, 201, JSON.stringify(posted.body));
      const failed = await waitForLink(env, id, link => link.status === 'failed', 4000);
      assert.equal(failed.links[0].errorCode, 'platform_timeout');
      assert.equal(failed.links[0].reason, '平台视频下载超时，未保存服务器副本。');
      assert.equal(failed.links[0].canRetry, true);
      assert.equal(aborted, true);
      assert.equal(adapter.calls.length, 1);
      assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
    } finally {
      await archive.close();
    }
  });

  await t.test('关闭取消在途平台下载、重启恢复发布一次且已发布副本不再下载', async t => {
    const vaultDir = await tempDir(t, 'shiji-platform-restart-');
    const vault = await openVault(vaultDir);
    let firstSignal = null;
    const firstAdapter = createFakePlatformAdapter(job => new Promise(resolve => {
      firstSignal = job.signal;
      job.signal.addEventListener('abort', () => {
        resolve({ status: 'failed', reason: 'aborted', retryable: true });
      }, { once: true });
    }));
    const archive = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      validateVideo: validatePlatformVideo,
      platformAdapter: firstAdapter
    });
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, { id, text: '平台重启 https://www.youtube.com/watch?v=eeeeeeeeeee' });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const startedDeadline = Date.now() + 3000;
    while (firstAdapter.calls.length === 0 && Date.now() < startedDeadline) await sleep(10);
    assert.equal(firstAdapter.calls.length, 1);
    await archive.close();
    assert.equal(firstSignal.aborted, true);
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);

    const body = fakeMp4Bytes('E', 2048);
    const subtitles = ['zh', 'en'].map(lang => ({
      lang, vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:01.500\n' + lang + '\n'
    }));
    const secondAdapter = createFakePlatformAdapter(async job =>
      await stagePlatformBody(job, body, { title: '重启恢复', expectAudio: true, audioLanguage: 'en-US',
        subtitles: [...subtitles, subtitles[0], { lang: 'de', vtt: 'invalid' }] }));
    const reopened = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      validateVideo: validatePlatformVideo,
      platformAdapter: secondAdapter
    });
    let snapshotUrl = null;
    try {
      const env2 = { JOURNAL: vault, ARCHIVE: reopened.capability };
      const saved = await waitForLink(env2, id, link => link.status === 'saved', 5000);
      assert.equal(saved.links[0].kind, 'video');
      assert.equal(secondAdapter.calls.length, 1);
      assert.equal(secondAdapter.calls[0].url, 'https://www.youtube.com/watch?v=eeeeeeeeeee');
      const snapshotId = saved.links[0].snapshotId;
      const snapshot = await api(env2, '/api/archives/' + snapshotId);
      assert.equal(snapshot.status, 200);
      snapshotUrl = snapshot.body.video.url;
      const video = await api(env2, snapshotUrl);
      assert.deepEqual(video.body, body);
    } finally {
      await reopened.close();
    }
    const thirdAdapter = createFakePlatformAdapter(async () => {
      throw new Error('published copy must not download again');
    });
    const third = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      validateVideo: validatePlatformVideo,
      platformAdapter: thirdAdapter
    });
    try {
      const env3 = { JOURNAL: vault, ARCHIVE: third.capability };
      const activity = await api(env3, `/api/messages/${id}/activity`);
      assert.equal(activity.body.links[0].status, 'saved');
      await sleep(120);
      assert.equal(thirdAdapter.calls.length, 0);
      const copy = await api(env3, '/api/archives/' + activity.body.links[0].snapshotId);
      assert.equal(copy.body.video.audioLanguage, 'en-US');
      assert.deepEqual(copy.body.video.subtitles, subtitles);
      const again = await api(env3, snapshotUrl);
      assert.deepEqual(again.body, body);
    } finally {
      await third.close();
    }
  });

  await t.test('下载中改写来源，迟到结果不发布并清理暂存', async t => {
    const vaultDir = await tempDir(t, 'shiji-platform-stale-');
    const vault = await openVault(vaultDir);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const adapter = createFakePlatformAdapter(async job => {
      await gate;
      return await stagePlatformBody(job, fakeMp4Bytes('S', 2048), { title: '迟到结果', expectAudio: true });
    });
    const archive = await openArchive({
      vault,
      vaultRoot: vault.rootPath(),
      validateVideo: validatePlatformVideo,
      platformAdapter: adapter
    });
    try {
      const env = { JOURNAL: vault, ARCHIVE: archive.capability };
      const id = crypto.randomUUID();
      const url = 'https://www.youtube.com/watch?v=fffffffffff';
      const posted = await sendMessage(env, { id, text: '平台改写 ' + url });
      assert.equal(posted.status, 201, JSON.stringify(posted.body));
      const startedDeadline = Date.now() + 3000;
      while (adapter.calls.length === 0 && Date.now() < startedDeadline) await sleep(10);
      assert.equal(adapter.calls.length, 1);
      const recordPath = path.join(vaultDir, 'records', id + '.md');
      const raw = await readFile(recordPath, 'utf8');
      await writeFile(recordPath, raw.replace(url, 'https://www.youtube.com/watch?v=ggggggggggg'));
      release();
      let jobState = null;
      let jobCode = null;
      const staleDeadline = Date.now() + 3000;
      while (Date.now() < staleDeadline) {
        try {
          const db = new DatabaseSync(path.join(vaultDir, 'archives', 'state.sqlite'));
          const row = db.prepare('SELECT state, error_code FROM archive_jobs').get();
          db.close();
          jobState = row?.state ?? null;
          jobCode = row?.error_code ?? null;
          if (jobState === 'stale' && jobCode === 'source_changed') break;
        } catch {}
        await sleep(20);
      }
      assert.equal(jobState, 'stale');
      assert.equal(jobCode, 'source_changed');
      assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
      assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'snapshots')), []);
    } finally {
      release();
      await archive.close();
    }
  });
});

test('平台视频：直链占用视频名额时平台作品排队等待，取得名额后才调用工具', async t => {
  const vaultDir = await tempDir(t, 'shiji-platform-reverse-');
  const vault = await openVault(vaultDir);
  const directBody = fakeMp4Bytes('Q', 2048);
  const platformBody = fakeMp4Bytes('P', 2048);
  let releaseDirect;
  const gate = new Promise(resolve => { releaseDirect = resolve; });
  const order = [];
  const transport = createVideoTransport(options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.pathname === '/direct.mp4') {
      return {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(directBody.length) },
        body: directBody,
        chunkSize: 512,
        holdAfterBytes: 512,
        holdGate: gate,
        onDone: () => order.push('direct-done')
      };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  const adapter = createFakePlatformAdapter(async job => {
    order.push('platform-adapter');
    return await stagePlatformBody(job, platformBody, { title: '排队后的平台视频', expectAudio: true });
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    fetchArticle: (url, options) => fetchArticlePage(url, { ...options, lookup: transport.lookup, request: transport.request }),
    fetchImage: (url, options) => fetchImageResource(url, { ...options, lookup: transport.lookup, request: transport.request }),
    validateVideo: validatePlatformVideo,
    platformAdapter: adapter
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const directId = crypto.randomUUID();
    const directPosted = await sendMessage(env, { id: directId, text: '直链 https://media.qatopic.dev/direct.mp4' });
    assert.equal(directPosted.status, 201, JSON.stringify(directPosted.body));
    const heldDeadline = Date.now() + 3000;
    while (Date.now() < heldDeadline) {
      const held = transport.responses.some(response =>
        response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted);
      if (held) break;
      await sleep(10);
    }
    assert.ok(transport.responses.some(response =>
      response.qaState.bytesSent >= 512 && !response.qaState.completed && !response.qaState.aborted));
    const platformId = crypto.randomUUID();
    const platformPosted = await sendMessage(env, {
      id: platformId, text: '平台 https://www.youtube.com/watch?v=kkkkkkkkkkk'
    });
    assert.equal(platformPosted.status, 201, JSON.stringify(platformPosted.body));
    await sleep(120);
    assert.equal(adapter.calls.length, 0, '视频名额被直链占用时不得调用平台工具');
    const waiting = await api(env, `/api/messages/${platformId}/activity`);
    assert.ok(['running', 'pending'].includes(waiting.body.links[0].status));
    assert.equal(waiting.body.links[0].snapshotId, undefined);
    releaseDirect();
    const saved = await waitForLink(env, platformId, link => link.status === 'saved', 5000);
    assert.equal(saved.links[0].kind, 'video');
    const directSaved = await waitForLink(env, directId, link => link.status === 'saved', 5000);
    assert.equal(directSaved.links[0].kind, 'video');
    assert.equal(adapter.calls.length, 1);
    assert.deepEqual(order, ['direct-done', 'platform-adapter']);
    assert.equal(transport.requests.filter(request => request.path === '/direct.mp4').length, 1);
    assert.deepEqual(await readdir(path.join(vaultDir, 'archives', 'staging')), []);
  } finally {
    releaseDirect();
    await archive.close();
  }
});

function startFakeConnectUpstream(onConnect) {
  const sockets = new Set();
  const connects = [];
  const ends = [];
  const closes = [];
  const server = http.createServer();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (request, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.once('close', () => {
      sockets.delete(clientSocket);
      closes.push(request.url);
    });
    clientSocket.once('end', () => ends.push(request.url));
    clientSocket.once('error', () => {});
    connects.push({ authority: request.url, headers: request.headers });
    onConnect?.({ request, clientSocket, head, connects });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        connects,
        ends,
        closes,
        sockets,
        async close() {
          for (const socket of sockets) {
            try { socket.destroy(); } catch {}
          }
          sockets.clear();
          await new Promise(done => {
            try { server.close(() => done()); } catch { done(); }
          });
        }
      });
    });
  });
}

function openProxyConnect(proxyUrl, authority) {
  return new Promise((resolve, reject) => {
    const port = Number(new URL(proxyUrl).port);
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('proxy connect timeout'));
    }, 3000);
    timer.unref?.();
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      const header = buffer.subarray(0, end).toString('latin1');
      resolve({
        socket,
        header,
        statusLine: header.split('\r\n')[0] ?? '',
        rest: buffer.subarray(end + 4)
      });
    };
    socket.on('data', onData);
    socket.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function expectProxyStatus(proxyUrl, authority, statusLine) {
  const result = await openProxyConnect(proxyUrl, authority);
  result.socket.destroy();
  assert.equal(result.statusLine, statusLine);
}

function startMockDns(handler) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.on('message', (message, rinfo) => {
      try {
        const id = message.subarray(0, 2);
        let offset = 12;
        const labels = [];
        while (offset < message.length && message[offset] !== 0) {
          const length = message[offset];
          labels.push(message.subarray(offset + 1, offset + 1 + length).toString('ascii'));
          offset += 1 + length;
        }
        offset += 1;
        const qtype = message.readUInt16BE(offset);
        const question = message.subarray(12, offset + 4);
        const host = labels.join('.').toLowerCase();
        const result = handler(host, qtype) ?? {};
        const rcode = Number.isInteger(result.rcode) ? result.rcode : 0;
        const header = Buffer.alloc(12);
        id.copy(header, 0);
        header.writeUInt16BE(0x8180 | rcode, 2);
        header.writeUInt16BE(1, 4);
        const answers = qtype === 1 && Array.isArray(result.addresses) ? result.addresses : [];
        const encoded = [];
        for (const address of answers) {
          const octets = String(address).split('.').map(Number);
          if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) continue;
          const answer = Buffer.alloc(16);
          answer.writeUInt16BE(0xc00c, 0);
          answer.writeUInt16BE(1, 2);
          answer.writeUInt16BE(1, 4);
          answer.writeUInt32BE(60, 6);
          answer.writeUInt16BE(4, 10);
          for (let index = 0; index < 4; index++) answer[12 + index] = octets[index];
          encoded.push(answer);
        }
        header.writeUInt16BE(encoded.length, 6);
        socket.send(Buffer.concat([header, question, ...encoded]), rinfo.port, rinfo.address);
      } catch {}
    });
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve({
      port: socket.address().port,
      close: () => new Promise(done => {
        try { socket.close(() => done()); } catch { done(); }
      })
    }));
  });
}

test('平台受限代理 mihomo 模式：固定回环 DNS 与上游 CONNECT、校验全部地址、保留 Host/SNI、失败不降级与清理', async t => {
  assert.deepEqual([...MIHOMO_DNS_SERVERS], ['127.0.0.1:1053']);
  assert.deepEqual({ ...MIHOMO_UPSTREAM }, { host: '127.0.0.1', port: 7890 });
  assert.equal(JSON.stringify({ MIHOMO_DNS_SERVERS, MIHOMO_UPSTREAM }).includes('9090'), false);

  await t.test('HTTPS 与 HTTP 均经上游 CONNECT 且仅发送校验 IP:port，保留 SNI 与 Host，不触发直连', async t => {
    const rawRequests = [];
    const upstream = await startFakeConnectUpstream(({ request, clientSocket, head }) => {
      if (request.url.endsWith(':80')) {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        let data = head?.length ? head.toString('latin1') : '';
        const maybeRespond = () => {
          if (!data.includes('\r\n\r\n')) return;
          rawRequests.push(data);
          clientSocket.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
          clientSocket.end();
        };
        clientSocket.on('data', chunk => {
          data += chunk.toString('latin1');
          maybeRespond();
        });
        maybeRespond();
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) clientSocket.write(head);
      clientSocket.on('data', chunk => clientSocket.write(chunk));
    });
    t.after(() => upstream.close());
    const lookups = [];
    const directConnects = [];
    const proxy = await createRestrictedProxy({
      lookup: async () => { throw new Error('system lookup must not run'); },
      connect: () => { directConnects.push('direct'); throw new Error('direct connect must not run'); },
      timeoutMs: 1000,
      mihomo: {
        resolve: async host => {
          lookups.push(host);
          if (host === 'allowed.qatopic.dev' || host === 'www.youtube.com') {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          return [];
        },
        upstream: { host: '127.0.0.1', port: upstream.port }
      }
    });
    t.after(() => proxy.close());

    const tunnel = await openProxyConnect(proxy.url, 'allowed.qatopic.dev:443');
    assert.equal(tunnel.statusLine, 'HTTP/1.1 200 Connection Established');
    tunnel.socket.write(Buffer.from('TLS-CLIENT-HELLO-SNI', 'latin1'));
    const echoed = await new Promise((resolve, reject) => {
      let data = '';
      const timer = setTimeout(() => reject(new Error('echo timeout')), 1500);
      tunnel.socket.on('data', chunk => {
        data += chunk.toString('latin1');
        if (data.includes('TLS-CLIENT-HELLO-SNI')) {
          clearTimeout(timer);
          resolve(data);
        }
      });
      tunnel.socket.once('error', error => {
        clearTimeout(timer);
        reject(error);
      });
    });
    assert.equal(echoed, 'TLS-CLIENT-HELLO-SNI');
    tunnel.socket.destroy();
    assert.equal(upstream.connects[0].authority, '93.184.216.34:443');
    assert.equal(upstream.connects[0].headers.host, '93.184.216.34:443');

    const httpResponse = await new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1',
        port: Number(new URL(proxy.url).port),
        method: 'GET',
        path: 'http://www.youtube.com/watch?v=abc',
        headers: { host: 'www.youtube.com' }
      }, response => {
        let body = '';
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body }));
      });
      request.on('error', reject);
      request.end();
    });
    assert.deepEqual(httpResponse, { status: 200, body: 'ok' });
    assert.ok(upstream.connects.some(item => item.authority === '93.184.216.34:80'));
    assert.equal(rawRequests.length, 1);
    assert.match(rawRequests[0], /^GET \/watch\?v=abc HTTP\/1\.1\r\n/u);
    assert.match(rawRequests[0], /\r\nhost: www\.youtube\.com\r\n/iu);
    assert.deepEqual(lookups, ['allowed.qatopic.dev', 'www.youtube.com']);
    assert.deepEqual(directConnects, []);
  });

  await t.test('校验失败、上游拒绝、超时与客户端取消均失败不降级并收干净', async t => {
    const echo = await startFakeConnectUpstream(({ clientSocket }) => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.on('data', chunk => clientSocket.write(chunk));
    });
    t.after(() => echo.close());
    const directLookups = [];
    const directConnects = [];
    const proxy = await createRestrictedProxy({
      lookup: async () => { directLookups.push('lookup'); return [{ address: '93.184.216.34', family: 4 }]; },
      connect: () => { directConnects.push('connect'); return new PassThrough(); },
      timeoutMs: 600,
      mihomo: {
        resolve: async host => {
          if (host === 'mixed.qatopic.dev') return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
          if (host === 'private.qatopic.dev') return [{ address: '10.0.0.5', family: 4 }];
          if (host === 'empty.qatopic.dev') return [];
          if (host === 'nxdomain.qatopic.dev') throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
          if (host === 'dnsdown.qatopic.dev') throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
          return [{ address: '93.184.216.34', family: 4 }];
        },
        upstream: { host: '127.0.0.1', port: echo.port }
      }
    });
    t.after(() => proxy.close());
    await expectProxyStatus(proxy.url, 'mixed.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    await expectProxyStatus(proxy.url, 'private.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    await expectProxyStatus(proxy.url, 'empty.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    await expectProxyStatus(proxy.url, 'nxdomain.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    await expectProxyStatus(proxy.url, 'dnsdown.qatopic.dev:443', 'HTTP/1.1 502 Bad Gateway');
    assert.equal(echo.connects.length, 0);
    const denials = proxy.denials();
    assert.ok(denials.includes('blocked_address'));
    assert.ok(denials.includes('dns_failed'));
    assert.ok(denials.includes('mihomo_unavailable'));
    assert.deepEqual(directLookups, []);
    assert.deepEqual(directConnects, []);

    const reject = await startFakeConnectUpstream(({ clientSocket }) => {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    t.after(() => reject.close());
    const rejectProxy = await createRestrictedProxy({
      timeoutMs: 600,
      mihomo: {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        upstream: { host: '127.0.0.1', port: reject.port }
      }
    });
    t.after(() => rejectProxy.close());
    await expectProxyStatus(rejectProxy.url, 'www.youtube.com:443', 'HTTP/1.1 502 Bad Gateway');
    assert.ok(rejectProxy.denials().includes('mihomo_unavailable'));
    const failedHttp = await new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port: Number(new URL(rejectProxy.url).port), method: 'GET',
        path: 'http://www.youtube.com/x', headers: { host: 'www.youtube.com' }
      }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(failedHttp, 502);

    const hang = await startFakeConnectUpstream(({ clientSocket }) => { clientSocket.resume(); });
    t.after(() => hang.close());
    const hangProxy = await createRestrictedProxy({
      timeoutMs: 120,
      mihomo: {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        upstream: { host: '127.0.0.1', port: hang.port }
      }
    });
    t.after(() => hangProxy.close());
    await expectProxyStatus(hangProxy.url, 'www.youtube.com:443', 'HTTP/1.1 502 Bad Gateway');
    assert.ok(hangProxy.denials().includes('mihomo_unavailable'));
    const hangEndDeadline = Date.now() + 1000;
    while (hang.ends.length + hang.closes.length === 0 && Date.now() < hangEndDeadline) await sleep(10);
    assert.equal(hang.ends.length + hang.closes.length, 1);

    const cancelHang = await startFakeConnectUpstream(({ clientSocket }) => { clientSocket.resume(); });
    t.after(() => cancelHang.close());
    const cancelProxy = await createRestrictedProxy({
      timeoutMs: 1500,
      mihomo: {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        upstream: { host: '127.0.0.1', port: cancelHang.port }
      }
    });
    t.after(() => cancelProxy.close());
    const port = Number(new URL(cancelProxy.url).port);
    await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('CONNECT www.youtube.com:443 HTTP/1.1\r\nHost: www.youtube.com:443\r\n\r\n');
      });
      const deadline = Date.now() + 1500;
      const timer = setInterval(() => {
        if (cancelHang.connects.length > 0) {
          clearInterval(timer);
          socket.destroy();
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          socket.destroy();
          reject(new Error('upstream connect not observed'));
        }
      }, 10);
      socket.on('error', () => {});
    });
    await sleep(80);
    const cancelEndDeadline = Date.now() + 1000;
    while (cancelHang.ends.length + cancelHang.closes.length === 0 && Date.now() < cancelEndDeadline) await sleep(10);
    assert.equal(cancelHang.ends.length + cancelHang.closes.length, 1);
    assert.equal(cancelProxy.denials().length, 0);
  });

  await t.test('未注入解析器时使用指定回环 DNS 服务器查询 A/AAAA 并校验全部地址', async t => {
    const answers = new Map([
      ['allowed.qatopic.dev', ['93.184.216.34']],
      ['private.qatopic.dev', ['10.0.0.5']],
      ['mixed.qatopic.dev', ['93.184.216.34', '10.0.0.5']]
    ]);
    const dns = await startMockDns(host => {
      if (host === 'missing.qatopic.dev') return { rcode: 3 };
      return { addresses: answers.get(host) ?? [] };
    });
    t.after(() => dns.close());
    const upstream = await startFakeConnectUpstream(({ clientSocket }) => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
    t.after(() => upstream.close());
    const proxy = await createRestrictedProxy({
      lookup: async () => { throw new Error('system lookup must not run'); },
      connect: () => { throw new Error('direct connect must not run'); },
      timeoutMs: 800,
      mihomo: {
        dnsServers: [`127.0.0.1:${dns.port}`],
        upstream: { host: '127.0.0.1', port: upstream.port }
      }
    });
    t.after(() => proxy.close());
    const tunnel = await openProxyConnect(proxy.url, 'allowed.qatopic.dev:443');
    assert.equal(tunnel.statusLine, 'HTTP/1.1 200 Connection Established');
    tunnel.socket.destroy();
    assert.equal(upstream.connects[0].authority, '93.184.216.34:443');
    await expectProxyStatus(proxy.url, 'private.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    await expectProxyStatus(proxy.url, 'mixed.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    await expectProxyStatus(proxy.url, 'missing.qatopic.dev:443', 'HTTP/1.1 403 Forbidden');
    assert.ok(proxy.denials().includes('blocked_address'));
    assert.ok(proxy.denials().includes('dns_failed'));

    await dns.close();
    const downProxy = await createRestrictedProxy({
      timeoutMs: 220,
      mihomo: {
        dnsServers: [`127.0.0.1:${dns.port}`],
        upstream: { host: '127.0.0.1', port: upstream.port }
      }
    });
    t.after(() => downProxy.close());
    await expectProxyStatus(downProxy.url, 'allowed.qatopic.dev:443', 'HTTP/1.1 502 Bad Gateway');
    assert.ok(downProxy.denials().includes('mihomo_unavailable'));
  });
});

const SYNTH_COOKIE_TEXT = [
  '# Netscape HTTP Cookie File',
  '.youtube.com\tTRUE\t/\tTRUE\t1800000000\tSYNTH_SID\tSYNTH_VALUE_123',
  '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t__Secure-1PSID\tSYNTH_VALUE_456',
  ''
].join('\n');

async function writeCookieSource(t, content, { mode = 0o600 } = {}) {
  const dir = await tempDir(t, 'shiji-cookie-source-');
  const file = path.join(dir, 'cookies.txt');
  await writeFile(file, content, { mode });
  try { await chmod(file, mode); } catch {}
  return { dir, file };
}

test('YouTube 登录文件纯校验：Netscape 格式、域范围、大小与拒绝任意域/过宽域', () => {
  assert.equal(YOUTUBE_COOKIES_MAX_BYTES, 64 * 1024);
  assert.equal(isYoutubeCookieDomain('youtube.com'), true);
  assert.equal(isYoutubeCookieDomain('.youtube.com'), true);
  assert.equal(isYoutubeCookieDomain('www.youtube.com'), true);
  assert.equal(isYoutubeCookieDomain('.m.youtube.com'), true);
  assert.equal(isYoutubeCookieDomain('#HttpOnly_.youtube.com'), true);
  for (const rejected of [
    '.google.com', '.com', 'com', 'youtube.com.evil.com', 'evil-youtube.com', 'notyoutube.com',
    'youtu.be', '*.youtube.com', '127.0.0.1', '[::1]', '', '.', '..youtube.com', 'youtube..com',
    'youtube.com.', ' youtube.com ', '.youtube.com.evil', '#HttpOnly_evil.com'
  ]) {
    assert.equal(isYoutubeCookieDomain(rejected), false, rejected);
  }
  assert.deepEqual(validateYouTubeCookieText(SYNTH_COOKIE_TEXT), { ok: true, count: 2 });
  const bomAndCrlf = '﻿# Netscape HTTP Cookie File\r\n\r\n# comment\r\nwww.youtube.com\tTRUE\t/\tFALSE\t0\tA\t1\r\nm.youtube.com\tfalse\t/feed\tfalse\t123\tB\t2\r\n';
  assert.deepEqual(validateYouTubeCookieText(bomAndCrlf), { ok: true, count: 2 });
  assert.deepEqual(validateYouTubeCookieText(''), { ok: false, reason: 'empty' });
  assert.deepEqual(validateYouTubeCookieText('# Netscape HTTP Cookie File\n# only comment\n\n'), { ok: false, reason: 'empty' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tvalue\textra\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tTRUE\t0\tSID\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tYES\t/\tTRUE\t0\tSID\tvalue\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tYES\t0\tSID\tvalue\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\tfeed\tTRUE\t0\tSID\tvalue\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tTRUE\t-1\tSID\tvalue\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tTRUE\t0\t\tvalue\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tTRUE\t0\tBAD NAME\tvalue\n'), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText(`.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${'a'.repeat(4097)}\n`), { ok: false, reason: 'format' });
  assert.deepEqual(validateYouTubeCookieText('.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0000ue\n'), { ok: false, reason: 'format' });
  for (const controlSample of [
    '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0001ue\n',
    '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u001fue\n',
    '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u007fue\n',
    '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0085ue\n',
    '.youtube.com\tTRUE\t/\tTRUE\t0\tSI\u0001D\tvalue\n',
    '.youtube.com\tTRUE\t/\u0001\tTRUE\t0\tSID\tvalue\n'
  ]) {
    assert.deepEqual(validateYouTubeCookieText(controlSample), { ok: false, reason: 'format' }, JSON.stringify(controlSample));
  }
  assert.deepEqual(validateYouTubeCookieText(`.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${'a'.repeat(YOUTUBE_COOKIES_MAX_BYTES)}\n`), { ok: false, reason: 'size' });
  assert.deepEqual(validateYouTubeCookieText('.google.com\tTRUE\t/\tTRUE\t0\tSID\tx\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\ty\n'), { ok: false, reason: 'domain' });
  assert.deepEqual(validateYouTubeCookieText('.com\tTRUE\t/\tTRUE\t0\tSID\tx\n'), { ok: false, reason: 'domain' });
});

test('YouTube 专用登录文件：合成有效文件只读复制到私有临时目录并清理，非 YouTube 不读取', async t => {
  const source = await writeCookieSource(t, SYNTH_COOKIE_TEXT);
  const staging = await makePlatformStaging(t, 'shiji-platform-cookie-ok-');
  const stagingReal = await realpath(staging);
  const fakeBody = fakeMp4Bytes('C', 2048);
  const observed = [];
  const tool = createFakePlatformTool({
    metadataSequence: [async ({ invocation }) => {
      observed.push({ phase: 'metadata', args: [...invocation.args] });
      return platformMetadataFor();
    }],
    download: async ({ invocation, template, close }) => {
      observed.push({ phase: 'download', args: [...invocation.args] });
      const cookieIndex = invocation.args.indexOf('--cookies');
      assert.ok(cookieIndex >= 0);
      const copyPath = invocation.args[cookieIndex + 1];
      assert.notEqual(copyPath, source.file);
      assert.ok(copyPath.startsWith(path.join(stagingReal, 'work') + path.sep));
      assert.equal(await readFile(copyPath, 'utf8'), SYNTH_COOKIE_TEXT);
      await writeFile(template, fakeBody);
      close(0, null);
    }
  });
  const result = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: tool.spawn, youtubeCookies: source.file
  }).download(platformAdapterJob(staging));
  assert.equal(result.status, 'staged', JSON.stringify(result));
  assert.equal(observed.length, 2);
  for (const call of observed) {
    const cookieIndex = call.args.indexOf('--cookies');
    assert.ok(cookieIndex >= 0);
    assert.ok(call.args[cookieIndex + 1].startsWith(path.join(stagingReal, 'work') + path.sep));
    assert.equal(call.args.includes(source.file), false);
  }
  const copyPath = observed[0].args[observed[0].args.indexOf('--cookies') + 1];
  assert.equal(await lstat(copyPath).catch(() => null), null);
  assert.equal(JSON.stringify(result).includes(source.file), false);
  assert.equal(JSON.stringify(result).includes('SYNTH_VALUE'), false);
  assert.equal(JSON.stringify(result).includes('Netscape'), false);
  assert.equal(await readFile(source.file, 'utf8'), SYNTH_COOKIE_TEXT);
  assert.deepEqual(await readdir(staging), ['platform.mp4']);

  const douyinStaging = await makePlatformStaging(t, 'shiji-platform-cookie-douyin-');
  const douyinTool = createFakePlatformTool({
    metadataSequence: [platformMetadataFor()],
    download: async ({ invocation, template, close }) => {
      assert.equal(invocation.args.includes('--cookies'), false);
      await writeFile(template, fakeMp4Bytes('Y', 1024));
      close(0, null);
    }
  });
  const douyinResult = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp',
    spawn: douyinTool.spawn,
    youtubeCookies: path.join(stagingReal, 'missing-cookies.txt')
  }).download(platformAdapterJob(douyinStaging, {
    url: 'https://www.douyin.com/video/7300000000000000001',
    platform: 'douyin',
    workId: '7300000000000000001',
    originalUrl: 'https://www.douyin.com/video/7300000000000000001'
  }));
  assert.equal(douyinResult.status, 'staged', JSON.stringify(douyinResult));
  for (const call of douyinTool.invocations) assert.equal(call.args.includes('--cookies'), false);
  assert.deepEqual(await readdir(douyinStaging), ['platform.mp4']);
});

test('抖音专用会话：分平台选择、拒绝混域、临时文件清理和匿名回退边界', async t => {
  const text = '# Netscape HTTP Cookie File\n.douyin.com\tTRUE\t/\tTRUE\t0\tSYNTH_DY\ttest-only\n';
  const dy = await writeCookieSource(t, text);
  const yt = await writeCookieSource(t, SYNTH_COOKIE_TEXT);
  const both = await writeCookieSource(t, text + SYNTH_COOKIE_TEXT);
  const staging = await makePlatformStaging(t, 'shiji-dy-session-');
  const job = platformAdapterJob(staging, { platform: 'douyin', url: 'https://www.douyin.com/video/7300000000000000001' });
  const tool = createFakePlatformTool({
    metadata: platformMetadataFor(),
    download: async ({ invocation, template, close }) => {
      const args = invocation.args;
      const file = args[args.indexOf('--cookies') + 1];
      assert.notEqual(file, dy.file);
      assert.equal(await readFile(file, 'utf8'), text);
      await writeFile(template, fakeMp4Bytes('Y', 1024));
      close(0);
    }
  });
  for (const invalid of [yt.file, both.file, 'relative.txt']) {
    const result = await createPlatformAdapter({ spawn: tool.spawn, douyinCookies: invalid }).download(job);
    assert.equal(result.reason, 'douyin_cookies_invalid');
    assert.equal(tool.invocations.length, 0);
  }
  const adapter = createPlatformAdapter({ spawn: tool.spawn, youtubeCookies: yt.file, douyinCookies: dy.file });
  const result = await adapter.download(job);
  assert.equal(result.status, 'staged');
  assert.equal(tool.invocations.length, 2);
  for (const {args} of tool.invocations) {
    assert.ok(args.includes('--cookies'));
    await assert.rejects(lstat(args[args.indexOf('--cookies') + 1]), { code: 'ENOENT' });
  }
  assert.equal(await readFile(dy.file, 'utf8'), text);
  assert.deepEqual(await readdir(staging), ['platform.mp4']);
});

test('YouTube 登录文件校验失败安全失败：路径、缺失、目录、权限、大小、符号链接、格式与域范围', async t => {
  const valid = await writeCookieSource(t, SYNTH_COOKIE_TEXT);
  const invalidCases = [
    { name: 'relative', value: 'cookies.txt' },
    { name: 'missing', value: path.join(await tempDir(t, 'shiji-cookie-missing-'), 'nope.txt') },
    { name: 'directory', value: await tempDir(t, 'shiji-cookie-dir-') },
    { name: 'format', value: (await writeCookieSource(t, 'not a netscape cookie file\n')).file },
    { name: 'foreign', value: (await writeCookieSource(t, '.google.com\tTRUE\t/\tTRUE\t0\tSID\tx\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\ty\n')).file },
    { name: 'broad', value: (await writeCookieSource(t, '.com\tTRUE\t/\tTRUE\t0\tSID\tx\n')).file },
    { name: 'oversize', value: (await writeCookieSource(t, `.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${'a'.repeat(YOUTUBE_COOKIES_MAX_BYTES)}\n`)).file },
    { name: 'nul', value: (await writeCookieSource(t, '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0000ue\n')).file },
    { name: 'control-value', value: (await writeCookieSource(t, '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tval\u0001ue\n')).file },
    { name: 'control-name', value: (await writeCookieSource(t, '.youtube.com\tTRUE\t/\tTRUE\t0\tSI\u0001D\tvalue\n')).file },
    { name: 'control-path', value: (await writeCookieSource(t, '.youtube.com\tTRUE\t/\u0001\tTRUE\t0\tSID\tvalue\n')).file }
  ];
  const linkPath = path.join(await tempDir(t, 'shiji-cookie-link-'), 'link.txt');
  try {
    await symlink(valid.file, linkPath);
    invalidCases.push({ name: 'symlink', value: linkPath });
  } catch {}
  if (process.platform !== 'win32') {
    const open = await writeCookieSource(t, SYNTH_COOKIE_TEXT, { mode: 0o644 });
    invalidCases.push({ name: 'permissions', value: open.file });
  }
  for (const item of invalidCases) {
    const staging = await makePlatformStaging(t, `shiji-platform-cookie-invalid-${item.name}-`);
    const tool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ template, close }) => {
        await writeFile(template, fakeMp4Bytes('I', 1024));
        close(0, null);
      }
    });
    const result = await createPlatformAdapter({
      ytdlpPath: 'fake-yt-dlp', spawn: tool.spawn, youtubeCookies: item.value
    }).download(platformAdapterJob(staging));
    assert.deepEqual(result, { status: 'failed', reason: 'youtube_cookies_invalid', retryable: false }, item.name);
    assert.equal(tool.invocations.length, 0, item.name);
    assert.deepEqual(await readdir(staging), [], item.name);
    assert.equal(JSON.stringify(result).includes(item.value), false, item.name);
  }
});

test('YouTube 登录验证与登录文件错误分类：匿名可重试提示、无效安全失败、不泄露路径与 stderr', async t => {
  const loginStderr = 'ERROR: [youtube] abc: Sign in to confirm you\'re not a bot. Use --cookies-from-browser or --cookies for the authentication.\n';
  const stagingAnon = await makePlatformStaging(t, 'shiji-platform-login-anon-');
  const toolAnon = createFakePlatformTool({ metadataSequence: [{ exitCode: 1, stderr: loginStderr }] });
  const anonymous = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: toolAnon.spawn })
    .download(platformAdapterJob(stagingAnon));
  assert.deepEqual(anonymous, { status: 'failed', reason: 'youtube_login_required', retryable: true });
  assert.equal(JSON.stringify(anonymous).includes('Sign in'), false);
  assert.equal(JSON.stringify(anonymous).includes('cookies-from-browser'), false);
  assert.equal(toolAnon.invocations.length, 1);
  assert.deepEqual(await readdir(stagingAnon), []);

  const source = await writeCookieSource(t, SYNTH_COOKIE_TEXT);
  const stagingExpired = await makePlatformStaging(t, 'shiji-platform-login-expired-');
  const toolExpired = createFakePlatformTool({ metadataSequence: [{ exitCode: 1, stderr: loginStderr }] });
  const expired = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: toolExpired.spawn, youtubeCookies: source.file
  }).download(platformAdapterJob(stagingExpired));
  assert.deepEqual(expired, { status: 'failed', reason: 'youtube_login_required', retryable: true });
  assert.equal(JSON.stringify(expired).includes(source.file), false);
  assert.equal(JSON.stringify(expired).includes('SYNTH_VALUE'), false);
  assert.equal(toolExpired.invocations.length, 1);
  assert.deepEqual(await readdir(stagingExpired), []);

  const stagingDownload = await makePlatformStaging(t, 'shiji-platform-login-download-');
  const toolDownload = createFakePlatformTool({
    metadataSequence: [platformMetadataFor()],
    download: async ({ child, close }) => {
      child.stderr.emit('data', Buffer.from(loginStderr));
      close(1, null);
    }
  });
  const downloadLogin = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: toolDownload.spawn })
    .download(platformAdapterJob(stagingDownload));
  assert.deepEqual(downloadLogin, { status: 'failed', reason: 'youtube_login_required', retryable: true });
  assert.equal(toolDownload.invocations.length, 2);
  assert.deepEqual(await readdir(stagingDownload), []);

  const stagingCookieError = await makePlatformStaging(t, 'shiji-platform-cookie-tool-error-');
  const cookieErrorStderr = 'ERROR: does not look like a Netscape format cookies file\n';
  const toolCookieError = createFakePlatformTool({ metadataSequence: [{ exitCode: 1, stderr: cookieErrorStderr }] });
  const cookieError = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: toolCookieError.spawn, youtubeCookies: source.file
  }).download(platformAdapterJob(stagingCookieError));
  assert.deepEqual(cookieError, { status: 'failed', reason: 'youtube_cookies_invalid', retryable: false });
  assert.equal(JSON.stringify(cookieError).includes(source.file), false);
  assert.equal(JSON.stringify(cookieError).includes('Netscape'), false);
  assert.deepEqual(await readdir(stagingCookieError), []);

  const stagingDouyin = await makePlatformStaging(t, 'shiji-platform-login-douyin-');
  const toolDouyin = createFakePlatformTool({ metadataSequence: [{ exitCode: 1, stderr: loginStderr }] });
  const douyinLogin = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: toolDouyin.spawn })
    .download(platformAdapterJob(stagingDouyin, {
      url: 'https://www.douyin.com/video/7300000000000000001',
      platform: 'douyin',
      workId: '7300000000000000001',
      originalUrl: 'https://www.douyin.com/video/7300000000000000001'
    }));
  assert.deepEqual(douyinLogin, { status: 'failed', reason: 'platform_failed', retryable: true });
  assert.deepEqual(await readdir(stagingDouyin), []);
});

test('平台适配器视频出口开关：仅显式开启时向受限代理传递 mihomo，默认不变', async t => {
  const captured = [];
  const fakeProxy = { url: 'http://127.0.0.1:1', denials: () => [], close: async () => {} };
  const runWith = async (videoMihomo, prefix) => {
    const staging = await makePlatformStaging(t, prefix);
    const tool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download: async ({ template, close }) => {
        await writeFile(template, fakeMp4Bytes('M', 1024));
        close(0, null);
      }
    });
    const result = await createPlatformAdapter({
      ytdlpPath: 'fake-yt-dlp',
      spawn: tool.spawn,
      videoMihomo,
      createProxy: async options => {
        captured.push(options);
        return fakeProxy;
      }
    }).download(platformAdapterJob(staging));
    assert.equal(result.status, 'staged', JSON.stringify(result));
  };
  await runWith(true, 'shiji-platform-mihomo-on-');
  assert.equal(captured.at(-1).mihomo, true);
  await runWith(false, 'shiji-platform-mihomo-off-');
  assert.equal(Object.hasOwn(captured.at(-1), 'mihomo'), false);
  const previous = process.env.JOURNAL_VIDEO_MIHOMO;
  process.env.JOURNAL_VIDEO_MIHOMO = '1';
  try {
    await runWith(undefined, 'shiji-platform-mihomo-env-');
    assert.equal(captured.at(-1).mihomo, true);
  } finally {
    if (previous === undefined) delete process.env.JOURNAL_VIDEO_MIHOMO;
    else process.env.JOURNAL_VIDEO_MIHOMO = previous;
  }
});

test('平台视频：YouTube 登录相关失败原因码经活动接口准确返回且不泄露路径或内容', async t => {
  const vaultDir = await tempDir(t, 'shiji-platform-login-reason-');
  const vault = await openVault(vaultDir);
  const adapter = createFakePlatformAdapter(async job => {
    if (job.workId === 'yyyyyyyyyyy') return { status: 'failed', reason: 'youtube_login_required', retryable: true };
    if (job.workId === 'zzzzzzzzzzz') return { status: 'failed', reason: 'youtube_cookies_invalid', retryable: false };
    return { status: 'failed', reason: 'platform_metadata_too_large', retryable: false };
  });
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    validateVideo: validatePlatformVideo,
    platformAdapter: adapter
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, {
      id,
      text: '登录 https://www.youtube.com/watch?v=yyyyyyyyyyy 文件 https://www.youtube.com/watch?v=zzzzzzzzzzz 上限 https://www.youtube.com/watch?v=xxxxxxxxxxx'
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const failed = await waitForLink(env, id, link => link.status === 'failed', 5000);
    const login = failed.links.find(link => link.linkIndex === 0);
    const invalid = failed.links.find(link => link.linkIndex === 1);
    const tooLarge = failed.links.find(link => link.linkIndex === 2);
    assert.equal(login.errorCode, 'youtube_login_required');
    assert.match(login.reason, /登录验证/u);
    assert.match(login.reason, /重试/u);
    assert.equal(login.canRetry, true);
    assert.equal(invalid.errorCode, 'youtube_cookies_invalid');
    assert.match(invalid.reason, /登录文件不可用/u);
    assert.equal(tooLarge.errorCode, 'platform_metadata_too_large');
    assert.match(tooLarge.reason, /元数据/u);
    assert.match(tooLarge.reason, /上限/u);
    assert.equal(JSON.stringify(failed).includes('/home/'), false);
    assert.equal(JSON.stringify(failed).includes('cookies.txt'), false);
  } finally {
    await archive.close();
  }
});

test('平台元数据选择性输出与 128 MiB 有界处理：仅必要字段、投影解析、安全分类、严格边界和注入测试', async t => {
  const MIB = 1024 * 1024;
  assert.equal(PLATFORM_ADAPTER_LIMITS.metadataStdoutLimitBytes, 128 * MIB);
  assert.equal(PLATFORM_ADAPTER_LIMITS.downloadOutputLimitBytes, 64 * 1024);
  assert.equal(PLATFORM_ADAPTER_LIMITS.stderrLimitBytes, 64 * 1024);
  assert.equal(Object.hasOwn(PLATFORM_ADAPTER_LIMITS, 'stdoutLimitBytes'), false);

  assert.deepEqual(parsePlatformMetadataOutput('PLAYLIST\t{"_type":"playlist"}\n'),
    { ok: false, code: 'unsupported_target' });
  assert.deepEqual(
    parsePlatformMetadataOutput('INFO\t{"_type":"video","title":"A"}\nFORMATS\t[]\nINFO\t{"_type":"video","title":"B"}\nFORMATS\t[]\n'),
    { ok: false, code: 'unsupported_target' }
  );
  assert.deepEqual(parsePlatformMetadataOutput('INFO\t{"_type":"playlist","entries":[]}\nFORMATS\t[]\n'),
    { ok: false, code: 'unsupported_target' });
  assert.deepEqual(parsePlatformMetadataOutput('INFO\t{"title":"A"}\nFORMATS\t['),
    { ok: false, code: 'invalid' });
  const parsedCompact = parsePlatformMetadataOutput(
    'INFO\t{"_type":"video","title":"A","duration":3}\nFORMATS\t[{"format_id":"v720","width":1280,"height":720}]\n'
  );
  assert.equal(parsedCompact.ok, true);
  assert.equal(parsedCompact.metadata.title, 'A');
  assert.equal(parsedCompact.metadata.formats.length, 1);

  const largeTitle = '合成标题🎬 ' + '中'.repeat(5000) + ' 尾部';
  const metadataWithUnused = platformMetadataFor({
    title: largeTitle,
    description: 'secret-description-' + 'x'.repeat(2 * MIB),
    thumbnail: 'secret-thumbnail',
    formats: platformFormatsFor([720]).map(format => ({
      ...format, url: 'https://signed.qatopic.dev/?token=secret-token',
      http_headers: { Authorization: 'secret-header' }
    }))
  });
  const projected = projectPlatformMetadata(metadataWithUnused);
  const largeBuffer = Buffer.from(projected, 'utf8');
  assert.ok(largeBuffer.length < 64 * 1024 && largeBuffer.length > 1024);
  assert.equal(projected.includes('secret'), false);
  const limit = largeBuffer.length;
  const splitAt = largeBuffer.indexOf(Buffer.from('中', 'utf8')) + 1;
  assert.ok(splitAt > 0);
  const largeChunks = [largeBuffer.subarray(0, splitAt), largeBuffer.subarray(splitAt, splitAt + 777)];
  for (let offset = splitAt + 777; offset < largeBuffer.length; offset += 4096) {
    largeChunks.push(largeBuffer.subarray(offset, Math.min(largeBuffer.length, offset + 4096)));
  }
  const largeStaging = await makePlatformStaging(t, 'shiji-platform-large-metadata-');
  const largeTool = createFakePlatformTool({
    metadataSequence: [{ chunks: largeChunks, stopWhenKilled: true }],
    download: async ({ template, close }) => {
      await writeFile(template, fakeMp4Bytes('L', 1024));
      close(0, null);
    }
  });
  const largeResult = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: largeTool.spawn, metadataStdoutLimitBytes: limit
  }).download(platformAdapterJob(largeStaging));
  assert.equal(largeResult.status, 'staged', JSON.stringify(largeResult));
  assert.ok(largeResult.metadata.title.startsWith('合成标题🎬'));
  assert.equal(largeResult.metadata.selected.formatSelector, 'v720+a140');
  assert.equal(largeTool.invocations.length, 2);
  assert.equal(largeTool.invocations[0].args.includes('--dump-single-json'), false);
  assert.deepEqual(await readdir(largeStaging), ['platform.mp4']);

  const overshootStaging = await makePlatformStaging(t, 'shiji-platform-overshoot-metadata-');
  const overshootTool = createFakePlatformTool({
    metadataSequence: [{ chunks: [...largeChunks, Buffer.from(' ')], stopWhenKilled: true }],
    download: async ({ template, close }) => {
      await writeFile(template, fakeMp4Bytes('X', 1024));
      close(0, null);
    }
  });
  const overshootResult = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: overshootTool.spawn, metadataStdoutLimitBytes: limit
  }).download(platformAdapterJob(overshootStaging));
  assert.deepEqual(overshootResult, { status: 'failed', reason: 'platform_metadata_too_large', retryable: false });
  assert.equal(overshootTool.invocations.length, 1);
  assert.equal(overshootTool.invocations[0].child.killed, true);
  assert.deepEqual(await readdir(overshootStaging), []);

  // Injected small limit exercises termination without allocating a 128 MiB payload in CI.
  const block = Buffer.alloc(1024, 0x20);
  const overflowStaging = await makePlatformStaging(t, 'shiji-platform-overflow-metadata-');
  const overflowTool = createFakePlatformTool({
    metadataSequence: [{ chunks: [block, block], stopWhenKilled: true }],
    download: async ({ template, close }) => {
      await writeFile(template, fakeMp4Bytes('Z', 1024));
      close(0, null);
    }
  });
  const overflowResult = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: overflowTool.spawn, metadataStdoutLimitBytes: 1024
  }).download(platformAdapterJob(overflowStaging));
  assert.deepEqual(overflowResult, { status: 'failed', reason: 'platform_metadata_too_large', retryable: false });
  assert.equal(overflowTool.invocations.length, 1);
  assert.equal(overflowTool.invocations[0].child.killed, true);
  assert.deepEqual(await readdir(overflowStaging), []);

  const invalidStaging = await makePlatformStaging(t, 'shiji-platform-invalid-json-');
  const invalidTool = createFakePlatformTool({
    metadataSequence: ['INFO\t{"secret_raw_output":"do-not-leak"'],
    download: async ({ template, close }) => {
      await writeFile(template, fakeMp4Bytes('I', 1024));
      close(0, null);
    }
  });
  const invalidResult = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: invalidTool.spawn })
    .download(platformAdapterJob(invalidStaging));
  assert.deepEqual(invalidResult, { status: 'failed', reason: 'platform_invalid_metadata', retryable: false });
  assert.equal(invalidTool.invocations.length, 1);
  assert.equal(JSON.stringify(invalidResult).includes('do-not-leak'), false);
  assert.deepEqual(await readdir(invalidStaging), []);

  const utf8Staging = await makePlatformStaging(t, 'shiji-platform-invalid-utf8-');
  const utf8Tool = createFakePlatformTool({
    metadataSequence: [{ chunks: [Buffer.from([0x49, 0x4e, 0x46, 0x4f, 0x09, 0xff, 0xfe])], stopWhenKilled: true }]
  });
  const utf8Result = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: utf8Tool.spawn })
    .download(platformAdapterJob(utf8Staging));
  assert.deepEqual(utf8Result, { status: 'failed', reason: 'platform_invalid_metadata', retryable: false });
  assert.equal(utf8Tool.invocations.length, 1);
  assert.deepEqual(await readdir(utf8Staging), []);

  const duplicateStaging = await makePlatformStaging(t, 'shiji-platform-duplicate-metadata-');
  const duplicateTool = createFakePlatformTool({
    metadataSequence: [{
      chunks: [
        'INFO\t{"_type":"video","title":"A"}\nFORMATS\t[]\n' +
        'INFO\t{"_type":"video","title":"B"}\nFORMATS\t[]\n'
      ],
      stopWhenKilled: true
    }]
  });
  const duplicateResult = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: duplicateTool.spawn })
    .download(platformAdapterJob(duplicateStaging));
  assert.deepEqual(duplicateResult, { status: 'failed', reason: 'platform_unsupported_target', retryable: false });
  assert.equal(duplicateTool.invocations.length, 1);
  assert.deepEqual(await readdir(duplicateStaging), []);

  const drmStaging = await makePlatformStaging(t, 'shiji-platform-drm-metadata-');
  const drmTool = createFakePlatformTool({
    metadataSequence: [{ exitCode: 1, stderr: 'ERROR: [generic] x: This video is DRM protected\n' }]
  });
  const drmResult = await createPlatformAdapter({ ytdlpPath: 'fake-yt-dlp', spawn: drmTool.spawn })
    .download(platformAdapterJob(drmStaging));
  assert.deepEqual(drmResult, { status: 'failed', reason: 'platform_format_unavailable', retryable: false });
  assert.equal(drmTool.invocations.length, 1);
  assert.deepEqual(await readdir(drmStaging), []);

  const downloadStdoutStaging = await makePlatformStaging(t, 'shiji-platform-download-stdout-');
  const downloadStdoutTool = createFakePlatformTool({
    metadataSequence: [platformMetadataFor()],
    download: async ({ child, template, close }) => {
      for (let index = 0; index < 100; index++) {
        child.stdout.emit('data', Buffer.alloc(1024, 0x78));
      }
      await writeFile(template, fakeMp4Bytes('O', 1024));
      close(0, null);
    }
  });
  const downloadStdoutResult = await createPlatformAdapter({
    ytdlpPath: 'fake-yt-dlp', spawn: downloadStdoutTool.spawn
  }).download(platformAdapterJob(downloadStdoutStaging));
  assert.equal(downloadStdoutResult.status, 'staged', JSON.stringify(downloadStdoutResult));
  assert.deepEqual(await readdir(downloadStdoutStaging), ['platform.mp4']);
});

test('视频 2 GiB 边界与平台分轨/合并峰值核算：默认常量、纯函数边界与注入自测', async t => {
  const GiB = 1024 * 1024 * 1024;
  const defaults = {
    maxVideoBytes: 2 * GiB,
    maxPlatformTrackBytes: 2 * GiB,
    maxPlatformMergePeakBytes: 4 * GiB,
    byteLimit: 2 * GiB,
    trackLimit: 2 * GiB,
    peakLimit: 4 * GiB
  };
  const usage = files => classifyPlatformWorkFiles(files);
  assert.equal(platformUsageViolation(usage([
    { relative: 'media.f137.mp4', size: 2 * GiB - 1024 },
    { relative: 'media.f140.m4a', size: 1024 }
  ]), defaults), null);
  assert.equal(platformUsageViolation(usage([
    { relative: 'media.f137.mp4', size: 2 * GiB - 1023 },
    { relative: 'media.f140.m4a', size: 1024 }
  ]), defaults), 'too_large');
  assert.equal(platformUsageViolation(usage([{ relative: 'media.mp4', size: 2 * GiB }]), defaults), null);
  assert.equal(platformUsageViolation(usage([{ relative: 'media.mp4', size: 2 * GiB + 1 }]), defaults), 'too_large');
  assert.equal(platformUsageViolation(usage([
    { relative: 'media.f137.mp4', size: 2 * GiB },
    { relative: 'media.temp.mp4', size: 2 * GiB }
  ]), defaults), null);
  assert.equal(platformUsageViolation(usage([
    { relative: 'media.f137.mp4', size: 2 * GiB },
    { relative: 'media.temp.mp4', size: 2 * GiB + 1 }
  ]), defaults), 'too_large');
  const tight = { ...defaults, peakLimit: 3 * GiB };
  assert.equal(platformUsageViolation({ trackBytes: 2 * GiB, outputBytes: GiB, peakBytes: 3 * GiB }, tight), null);
  assert.equal(platformUsageViolation({ trackBytes: 2 * GiB, outputBytes: GiB + 1, peakBytes: 3 * GiB + 1 }, tight), 'storage_full');

  const boundaryMetadata = duration => normalizePlatformCandidates(platformMetadataFor({
    duration,
    formats: [
      platformFormatInfo('v720', 1280, 720, { filesize: 2 * GiB - 512 }),
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 512, protocol: 'https' }
    ]
  }));
  const exactDuration = boundaryMetadata(7200);
  assert.equal(selectPlatformFormat({
    formats: exactDuration.formats, durationMs: exactDuration.durationMs,
    maxDurationMs: ARCHIVE_LIMITS.maxVideoDurationMs, byteLimit: ARCHIVE_LIMITS.maxVideoBytes
  }).ok, true);
  const overDuration = boundaryMetadata(7200.001);
  assert.equal(selectPlatformFormat({
    formats: overDuration.formats, durationMs: overDuration.durationMs,
    maxDurationMs: ARCHIVE_LIMITS.maxVideoDurationMs, byteLimit: ARCHIVE_LIMITS.maxVideoBytes
  }).code, 'video_too_long');
  const overVideoBytes = normalizePlatformCandidates(platformMetadataFor({
    duration: 12,
    formats: [
      platformFormatInfo('v720', 1280, 720, { filesize: 2 * GiB - 511 }),
      { format_id: 'a140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 512, protocol: 'https' }
    ]
  }));
  assert.equal(selectPlatformFormat({
    formats: overVideoBytes.formats, durationMs: overVideoBytes.durationMs,
    maxDurationMs: ARCHIVE_LIMITS.maxVideoDurationMs, byteLimit: ARCHIVE_LIMITS.maxVideoBytes
  }).code, 'too_large');

  const transport = createVideoTransport(options => {
    const url = new URL(options.path, 'https://' + options.hostname);
    if (url.pathname === '/over.mp4') {
      return {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(ARCHIVE_LIMITS.maxVideoBytes + 1) },
        body: Buffer.from('x')
      };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
  });
  await assert.rejects(
    fetchArticlePage('https://video.qatopic.dev/over.mp4', {
      lookup: transport.lookup, request: transport.request
    }),
    error => error instanceof ArchiveFetchError && error.code === 'too_large'
  );

  const runDownloadCase = async (prefix, jobOverrides, download) => {
    const staging = await makePlatformStaging(t, prefix);
    const tool = createFakePlatformTool({
      metadataSequence: [platformMetadataFor()],
      download
    });
    const result = await createPlatformAdapter({
      ytdlpPath: 'fake-yt-dlp', spawn: tool.spawn, monitorIntervalMs: 10
    }).download(platformAdapterJob(staging, jobOverrides));
    return { result, tool, staging };
  };
  const waitForClose = child => new Promise(resolve => {
    if (child.killed) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 400);
    timer.unref?.();
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const smallLimits = {
    maxVideoBytes: 8000,
    maxPlatformTrackBytes: 8000,
    maxPlatformMergePeakBytes: 16000,
    maxVideoDurationMs: 3600000
  };

  let peakObserved = false;
  const mergeOk = await runDownloadCase('shiji-platform-merge-peak-ok-', {
    byteLimit: 6000, trackLimit: 6000, peakLimit: 12000, limits: smallLimits
  }, async ({ template, child, close }) => {
    const work = path.dirname(template);
    await writeFile(path.join(work, 'media.f137.mp4'), fakeMp4Bytes('T', 4500));
    await writeFile(path.join(work, 'media.temp.mp4'), fakeMp4Bytes('U', 4500));
    await sleep(80);
    if (child.killed) return;
    peakObserved = true;
    await rm(path.join(work, 'media.f137.mp4'), { force: true });
    await rm(path.join(work, 'media.temp.mp4'), { force: true });
    await writeFile(path.join(work, 'media.mp4'), fakeMp4Bytes('M', 4500));
    close(0, null);
  });
  assert.equal(mergeOk.result.status, 'staged', JSON.stringify(mergeOk.result));
  assert.equal(peakObserved, true);
  assert.equal(mergeOk.tool.invocations[1].child.killed, false);

  const trackOver = await runDownloadCase('shiji-platform-track-over-', {
    byteLimit: 6000, trackLimit: 6000, peakLimit: 12000, limits: smallLimits
  }, async ({ template, child }) => {
    const work = path.dirname(template);
    await writeFile(path.join(work, 'media.f137.mp4'), fakeMp4Bytes('A', 3500));
    await writeFile(path.join(work, 'media.f140.m4a'), fakeMp4Bytes('B', 3500));
    await waitForClose(child);
  });
  assert.deepEqual(trackOver.result, { status: 'failed', reason: 'storage_full', retryable: true });
  assert.equal(trackOver.tool.invocations[1].child.killed, true);
  assert.deepEqual(await readdir(trackOver.staging), []);

  const peakOver = await runDownloadCase('shiji-platform-peak-over-', {
    byteLimit: 6000, trackLimit: 6000, peakLimit: 8000, limits: smallLimits
  }, async ({ template, child }) => {
    const work = path.dirname(template);
    await writeFile(path.join(work, 'media.f137.mp4'), fakeMp4Bytes('C', 4500));
    await writeFile(path.join(work, 'media.temp.mp4'), fakeMp4Bytes('D', 4500));
    await waitForClose(child);
  });
  assert.deepEqual(peakOver.result, { status: 'failed', reason: 'storage_full', retryable: true });
  assert.deepEqual(await readdir(peakOver.staging), []);

  const hardTrackOver = await runDownloadCase('shiji-platform-hard-track-over-', {
    byteLimit: 6000, trackLimit: 6000, peakLimit: 12000,
    limits: { ...smallLimits, maxPlatformTrackBytes: 4000 }
  }, async ({ template, child }) => {
    const work = path.dirname(template);
    await writeFile(path.join(work, 'media.f137.mp4'), fakeMp4Bytes('E', 4500));
    await waitForClose(child);
  });
  assert.deepEqual(hardTrackOver.result, { status: 'failed', reason: 'too_large', retryable: false });
  assert.deepEqual(await readdir(hardTrackOver.staging), []);

  const vaultDir = await tempDir(t, 'shiji-platform-budget-job-');
  const vault = await openVault(vaultDir);
  const adapter = createFakePlatformAdapter(async job =>
    await stagePlatformBody(job, fakeMp4Bytes('F', 2048), { title: '预算字段', expectAudio: true }));
  const archive = await openArchive({
    vault,
    vaultRoot: vault.rootPath(),
    limits: {
      ...ARCHIVE_LIMITS,
      maxVideoBytes: 8000,
      maxPlatformTrackBytes: 8000,
      maxPlatformMergePeakBytes: 16000,
      maxArchiveDiskBytes: 100000000,
      minFreeDiskBytes: 0
    },
    freeDiskBytes: async () => 12000,
    validateVideo: validatePlatformVideo,
    platformAdapter: adapter
  });
  try {
    const env = { JOURNAL: vault, ARCHIVE: archive.capability };
    const id = crypto.randomUUID();
    const posted = await sendMessage(env, { id, text: '预算 https://www.youtube.com/watch?v=mmmmmmmmmmm' });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const saved = await waitForLink(env, id, link => link.status === 'saved', 5000);
    assert.equal(saved.links[0].kind, 'video');
    assert.equal(adapter.calls.length, 1);
    assert.equal(adapter.calls[0].byteLimit, 8000);
    assert.equal(adapter.calls[0].trackLimit, 8000);
    assert.equal(adapter.calls[0].peakLimit, 12000);
    assert.equal(adapter.calls[0].limits.maxPlatformTrackBytes, 8000);
    assert.equal(adapter.calls[0].limits.maxPlatformMergePeakBytes, 16000);
  } finally {
    await archive.close();
  }
});

test('图片上限：单张 20 MiB、总计 80 MiB，纯文字请求仍 20 MiB 且不分配大负载', async () => {
  const MiB = 1024 * 1024;
  assert.equal(MAX_IMAGE_SIZE, 20 * MiB);
  assert.equal(MAX_TOTAL_IMAGE_SIZE, 80 * MiB);
  assert.equal(MAX_IMAGE_REQUEST_OVERHEAD, 512 * 1024);
  assert.equal(imageBatchError([20 * MiB]), null);
  assert.equal(imageBatchError([20 * MiB + 1]), 'too_large');
  assert.equal(imageBatchError([20 * MiB, 20 * MiB, 20 * MiB, 20 * MiB]), null);
  assert.equal(imageBatchError([20 * MiB, 20 * MiB, 20 * MiB, 20 * MiB, 1]), 'total_too_large');
  assert.equal(imageBatchError(Array.from({ length: 7 }, () => 1)), 'too_many');
  assert.equal(imageBatchError([0]), 'empty');

  const makeRequest = async contentLength => {
    const form = new FormData();
    form.set('id', crypto.randomUUID());
    form.set('text', '纯文字消息');
    form.set('category', '随手聊');
    const base = new Request('http://127.0.0.1/api/messages', { method: 'POST', body: form });
    const headers = new Headers(base.headers);
    headers.set('oai-authenticated-user-id', 'owner');
    headers.set('content-length', String(contentLength));
    return { method: 'POST', url: base.url, headers, body: base.body };
  };
  const tooMuchText = await handleApi(await makeRequest(20 * MiB + 1), {});
  assert.equal(tooMuchText.status, 413);
  assert.match((await tooMuchText.json()).error, /20 MiB/);
  const tooMuchBody = await handleApi(await makeRequest(MAX_TOTAL_IMAGE_SIZE + MAX_IMAGE_REQUEST_OVERHEAD + 1), {});
  assert.equal(tooMuchBody.status, 413);
  assert.match((await tooMuchBody.json()).error, /80 MiB/);
});
