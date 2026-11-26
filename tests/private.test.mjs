import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

// 第五阶段「单用户私有自托管」：R24 信任边界与配置校验、R25 持久目录与恢复。
// 这两项直接对 Node 私有模式验证；完整 Caddy HTTPS 入口见 private-https.mjs。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
const ORIGIN = 'https://journal.test:8443';
const TOKEN = randomBytes(32).toString('hex');

async function tempData() {
  return mkdtemp(path.join(tmpdir(), 'journal-private-'));
}

// 统一的清理：一个 after 钩子先停掉本测试里的所有服务，再删临时目录，避免 Windows 上
// 数据库文件仍被占用（EBUSY）。
function journalFactory(t, dirs) {
  const procs = [];
  t.after(async () => {
    for (const { child } of procs) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(procs.map(proc => proc.closed));
    for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return async function start({ data, port, privateEnv }) {
    const env = { ...process.env, PORT: String(port), JOURNAL_DATA: data };
    const args = ['local.mjs'];
    if (privateEnv) {
      Object.assign(env, privateEnv);
      args.push('--private');
    }
    const child = spawn(process.execPath, args, {
      cwd: new URL('../', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe']
    });
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once('close', resolve));
    procs.push({ child, closed });
    let timer;
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Journal did not start: ' + stderr)), 6000);
      child.once('error', reject);
      lines.on('line', line => { if (line.startsWith('Journal ready at ')) resolve(); });
      closed.then(code => reject(new Error('Journal closed before ready (' + code + '): ' + stderr)));
    }).finally(() => clearTimeout(timer));
    return { stop: async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; } };
  };
}

async function expectStartFailure(env) {
  const child = spawn(process.execPath, ['local.mjs', '--private'], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.notEqual(code, 0, '配置无效时进程应失败退出');
  assert.ok(stderr.length > 0);
  return stderr;
}

function multipart(fields, files = []) {
  const boundary = '----shiji' + randomBytes(8).toString('hex');
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  for (const file of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.buffer, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { type: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(parts) };
}

function request(port, { method = 'GET', path: route = '/api/messages', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { ...(body ? { 'content-length': body.length } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function privateRequest(port, { token = TOKEN, host = 'journal.test:8443', origin, method, path: route, extraHeaders = {}, body, contentType } = {}) {
  const headers = { host, 'x-shiji-proxy-token': token, ...extraHeaders };
  if (origin !== undefined) headers.origin = origin;
  if (contentType) headers['content-type'] = contentType;
  return request(port, { method, path: route, headers, body });
}

async function localPost(port, fields, files = []) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (const [name, bytes, type] of files) form.append('images', new Blob([bytes], { type }), name);
  const response = await fetch(`http://127.0.0.1:${port}/api/messages`, { method: 'POST', body: form });
  return { status: response.status, body: await response.json() };
}

async function localJson(port, route = '/api/messages') {
  const response = await fetch(`http://127.0.0.1:${port}${route}`);
  return { status: response.status, body: await response.json() };
}

test('R24 配置无效或认证配置缺失时服务不公开', { timeout: 30000 }, async t => {
  const data = await tempData();
  journalFactory(t, [data]);
  const good = { JOURNAL_ORIGIN: ORIGIN, JOURNAL_PROXY_TOKEN: TOKEN, JOURNAL_DATA: data };
  const cases = [
    ['缺少 origin', { JOURNAL_PROXY_TOKEN: TOKEN, JOURNAL_DATA: data }],
    ['非 HTTPS origin', { ...good, JOURNAL_ORIGIN: 'http://journal.test:8443' }],
    ['带末尾斜杠', { ...good, JOURNAL_ORIGIN: 'https://journal.test:8443/' }],
    ['缺少代理凭据', { ...good, JOURNAL_PROXY_TOKEN: undefined }],
    ['短代理凭据', { ...good, JOURNAL_PROXY_TOKEN: 'abc' }],
    ['大写代理凭据', { ...good, JOURNAL_PROXY_TOKEN: TOKEN.toUpperCase() }],
    ['相对数据目录', { ...good, JOURNAL_DATA: 'relative/data' }]
  ];
  for (const [label, env] of cases) {
    const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined));
    const stderr = await expectStartFailure(clean);
    assert.ok(/JOURNAL_|absolute/i.test(stderr), label + ': ' + stderr);
  }
});

test('R24 信任边界：固定域名、代理凭据与来源，转发头不能改变边界', { timeout: 30000 }, async t => {
  const data = await tempData();
  const start = journalFactory(t, [data]);
  await start({ data, port: 4790, privateEnv: { JOURNAL_ORIGIN: ORIGIN, JOURNAL_PROXY_TOKEN: TOKEN } });

  // 读取：域名与代理凭据必须都正确
  assert.equal((await privateRequest(4790)).status, 200);
  assert.equal((await privateRequest(4790, { host: 'evil.test:8443' })).status, 403);
  assert.equal((await request(4790, { path: '/api/messages' })).status, 403);
  assert.equal((await privateRequest(4790, { token: '0'.repeat(64) })).status, 403);
  assert.equal((await privateRequest(4790, { token: 'abc' })).status, 403);

  const post = (overrides) => {
    const form = multipart({ id: randomUUID(), category: '随手聊', text: '私有写入。' });
    return privateRequest(4790, { method: 'POST', path: '/api/messages', ...overrides, body: form.body, contentType: form.type });
  };
  // 写入：Origin 必须与固定 origin 完全一致
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ origin: 'https://evil.test' })).status, 403);
  assert.equal((await post({ origin: 'http://journal.test:8443' })).status, 403);
  assert.equal((await post({ origin: ORIGIN })).status, 201);

  // 转发头不能改变信任边界
  assert.equal((await privateRequest(4790, { host: 'evil.test:8443', extraHeaders: { 'x-forwarded-host': 'journal.test:8443' } })).status, 403);
  const wrongOrigin = multipart({ id: randomUUID(), category: '随手聊', text: '伪造转发头。' });
  assert.equal((await privateRequest(4790, {
    method: 'POST', path: '/api/messages', origin: 'https://evil.test',
    extraHeaders: { 'x-forwarded-host': 'journal.test:8443', 'x-forwarded-proto': 'https', forwarded: 'host=journal.test:8443;proto=https' },
    body: wrongOrigin.body, contentType: wrongOrigin.type
  })).status, 403);
  const spoofed = multipart({ id: randomUUID(), category: '随手聊', text: '正确来源携带伪造转发头。' });
  assert.equal((await privateRequest(4790, {
    method: 'POST', path: '/api/messages', origin: ORIGIN,
    extraHeaders: { 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'http' },
    body: spoofed.body, contentType: spoofed.type
  })).status, 201);
});

test('R25 持久目录与恢复：旧库可读，重启、备份与独立副本恢复后仍一致', { timeout: 40000 }, async t => {
  const data = await tempData();
  const backup = await tempData();
  const start = journalFactory(t, [data, backup]);

  // 用本机模式写入一份「旧库」
  const local = await start({ data, port: 4791 });
  const courseId = randomUUID();
  const chapterId = randomUUID();
  assert.equal((await fetch('http://127.0.0.1:4791/api/courses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: courseId, title: '私有课程' })
  })).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:4791/api/courses/${courseId}/chapters`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: chapterId, title: '第一章' })
  })).status, 200);
  const messageId = randomUUID();
  const saved = await localPost(4791, { id: messageId, category: '随手聊', text: '私有旧库里的原话。', chapterId }, [['旧图.png', png, 'image/png']]);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const imageUrl = saved.body.message.images[0].url;
  await local.stop();

  async function verify(port) {
    const listed = await privateRequest(port, { path: '/api/messages' });
    assert.equal(listed.status, 200);
    const parsed = JSON.parse(listed.body);
    const message = parsed.messages.find(m => m.id === messageId);
    assert.ok(message, '固定单用户应能读取原有消息');
    assert.equal(message.text, '私有旧库里的原话。');
    assert.equal(message.chapterId, chapterId);
    const image = await privateRequest(port, { path: imageUrl });
    assert.equal(image.status, 200);
    assert.deepEqual(image.body, png);
    const course = parsed.courses.find(c => c.id === courseId);
    assert.ok(course);
    assert.deepEqual(course.chapters.map(c => c.id), [chapterId]);
  }

  const privateEnv = { JOURNAL_ORIGIN: ORIGIN, JOURNAL_PROXY_TOKEN: TOKEN };
  const first = await start({ data, port: 4792, privateEnv });
  await verify(4792);
  await first.stop();

  // 同一数据目录重启
  const second = await start({ data, port: 4792, privateEnv });
  await verify(4792);
  await second.stop();

  // 停服备份，从独立副本恢复
  await cp(data, backup, { recursive: true });
  await start({ data: backup, port: 4793, privateEnv });
  await verify(4793);
});
