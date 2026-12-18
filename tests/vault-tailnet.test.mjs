import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

// 第六阶段「Markdown Vault 与 Tailscale 手机入口」服务端部分（仅 Linux）：
// R32 配置校验与信任边界。真实 Serve 与手机真机另行记录；这里直接对 Unix socket
// 按 Serve 的转发形态发请求，验证 Node 侧的固定 origin、Host、Origin 与单一登录标识。
// 用法：在已构建的发布目录运行 `node --test tests/vault-tailnet.test.mjs`，
// 或用 SHIJI_RELEASE 指向发布目录。
// Only the standalone release check may select a different server checkout.
const RELEASE = process.env.npm_lifecycle_event !== "test:api" && process.env.SHIJI_RELEASE
  ? path.resolve(process.env.SHIJI_RELEASE)
  : path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const linux = process.platform === 'linux';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);

async function tempRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-tailnet-'));
  await chmod(root, 0o700);
  return root;
}

function startTailnet({ env, root }) {
  const child = spawn(process.execPath, ['local.mjs', '--tailscale'], {
    cwd: RELEASE, env: createServiceEnv(env), stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  let stdout = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Tailnet journal did not start: ' + stderr)), 8000);
    const check = setInterval(() => {
      if (stdout.includes('Journal ready at ')) {
        clearInterval(check);
        clearTimeout(timer);
        resolve();
      }
    }, 50);
    closed.then(code => {
      clearInterval(check);
      clearTimeout(timer);
      if (!stdout.includes('Journal ready at ')) reject(new Error('Tailnet journal exited (' + code + '): ' + stderr));
    });
  });
  return {
    root,
    ready,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
    get stderr() { return stderr; }
  };
}

async function expectStartFailure(env, label) {
  const child = spawn(process.execPath, ['local.mjs', '--tailscale'], {
    cwd: RELEASE, env: createServiceEnv(env), stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.notEqual(code, 0, label + ' 应拒绝启动');
  assert.ok(/JOURNAL_|Choose either|requires --tailscale/i.test(stderr), label + ': ' + stderr);
  return stderr;
}

function socketRequest(socket, { method = 'GET', route = '/api/messages', headers = {}, body, contentType } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: socket, method, path: route,
      headers: {
        host: 'journal.test',
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(body ? { 'content-length': body.length } : {}),
        ...headers
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function rawRequest(socket, head) {
  return new Promise((resolve, reject) => {
    const client = net.connect(socket);
    let data = Buffer.alloc(0);
    client.once('connect', () => client.write(head));
    client.on('data', chunk => { data = Buffer.concat([data, chunk]); });
    client.once('end', () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(data.toString('latin1'))?.[1]);
      resolve({ status, body: data });
    });
    client.once('error', reject);
    client.setTimeout(5000, () => client.destroy(new Error('raw request timeout')));
  });
}

function multipart(fields, files = []) {
  const boundary = '----shiji' + randomUUID();
  const parts = Object.entries(fields).map(([name, value]) =>
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  for (const file of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.buffer, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { type: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(parts) };
}

test('R32 配置缺项、非私有 socket 目录与模式冲突时拒绝启动', { skip: !linux && 'Tailscale 模式仅支持 Linux', timeout: 60000 }, async t => {
  const roots = [await tempRoot(), await tempRoot(), await tempRoot()];
  t.after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const [good, open, other] = roots;
  const vault = path.join(good, 'vault');
  const socket = path.join(good, 'run', 'serve.sock');
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  const base = {
    PATH: process.env.PATH,
    JOURNAL_ORIGIN: 'https://journal.test',
    JOURNAL_TAILSCALE_LOGIN: 'owner@example.com',
    JOURNAL_VAULT: vault,
    JOURNAL_SOCKET: socket
  };
  const openDir = path.join(open, 'run');
  await mkdir(openDir, { recursive: true, mode: 0o755 });
  await chmod(openDir, 0o755);
  const cases = [
    ['缺少 origin', { ...base, JOURNAL_ORIGIN: undefined }],
    ['非 HTTPS origin', { ...base, JOURNAL_ORIGIN: 'http://journal.test' }],
    ['带末尾斜杠', { ...base, JOURNAL_ORIGIN: 'https://journal.test/' }],
    ['缺少登录名', { ...base, JOURNAL_TAILSCALE_LOGIN: undefined }],
    ['登录名含逗号', { ...base, JOURNAL_TAILSCALE_LOGIN: 'owner@example.com,other@example.com' }],
    ['登录名含空格', { ...base, JOURNAL_TAILSCALE_LOGIN: 'owner example.com' }],
    ['缺少 vault 与 data', { ...base, JOURNAL_VAULT: undefined }],
    ['相对 vault 路径', { ...base, JOURNAL_VAULT: 'relative/vault' }],
    ['相对 data 路径', { ...base, JOURNAL_VAULT: undefined, JOURNAL_DATA: 'relative/data' }],
    ['相对 socket 路径', { ...base, JOURNAL_SOCKET: 'run/serve.sock' }],
    ['socket 目录不存在', { ...base, JOURNAL_SOCKET: path.join(other, 'missing', 'serve.sock') }],
    ['socket 目录权限过宽', { ...base, JOURNAL_SOCKET: path.join(openDir, 'serve.sock') }],
    ['socket 路径过长', { ...base, JOURNAL_SOCKET: path.join(good, 'x'.repeat(120), 'serve.sock') }]
  ];
  for (const [label, env] of cases) {
    const clean = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
    await expectStartFailure(clean, label);
  }

  // 模式冲突与仅恢复参数。
  for (const [label, args] of [['--private 与 --tailscale 冲突', ['local.mjs', '--private', '--tailscale']],
    ['--recover-stale-socket 缺少 --tailscale', ['local.mjs', '--recover-stale-socket']]]) {
    const child = spawn(process.execPath, args, { cwd: RELEASE, env: createServiceEnv(base), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const code = await new Promise(resolve => child.once('close', resolve));
    assert.notEqual(code, 0, label + ' 应拒绝启动');
    assert.ok(stderr.length > 0, label);
  }
});

test('R32 信任边界：固定 Host、Origin、代理凭据与单一登录标识，转发头不能越界', { skip: !linux && 'Tailscale 模式仅支持 Linux', timeout: 60000 }, async t => {
  const root = await tempRoot();
  const vault = path.join(root, 'vault');
  const socket = path.join(root, 'run', 'serve.sock');
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH,
    JOURNAL_ORIGIN: 'https://journal.test',
    JOURNAL_TAILSCALE_LOGIN: 'owner@example.com',
    JOURNAL_VAULT: vault,
    JOURNAL_SOCKET: socket
  };
  const server = startTailnet({ env, root });
  t.after(async () => {
    await server.stop().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await server.ready;
  const info = await stat(socket);
  assert.ok(info.isSocket());
  assert.equal(info.mode & 0o077, 0, 'socket 不应允许同组或其他用户访问');
  const dir = await stat(path.dirname(socket));
  assert.equal(dir.mode & 0o777, 0o700, 'socket 目录权限应为 0700');

  const login = 'owner@example.com';
  const host = 'journal.test';
  const origin = 'https://journal.test';
  const withLogin = loginValue => loginValue === null ? {} : { 'tailscale-user-login': loginValue };

  // 未认证、错误与重复登录标识均被拒绝。
  assert.equal((await socketRequest(socket, { route: '/' })).status, 403);
  assert.equal((await socketRequest(socket, { route: '/', headers: withLogin('other@example.com') })).status, 403);
  assert.equal((await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': [login, login] } })).status, 403);
  assert.equal((await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': [login, 'other@example.com'] } })).status, 403);

  // 所有者可以读取页面、消息和原图。
  const page = await socketRequest(socket, { route: '/', headers: withLogin(login) });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html\b/);
  assert.equal((await socketRequest(socket, { headers: withLogin(login) })).status, 200);

  // 固定 Host；客户端伪造的转发头不改变信任边界。
  assert.equal((await socketRequest(socket, { headers: { ...withLogin(login), host: 'evil.test' } })).status, 403);
  assert.equal((await socketRequest(socket, {
    headers: { ...withLogin(login), host: 'evil.test', 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }
  })).status, 403);
  assert.equal((await socketRequest(socket, { headers: { ...withLogin(login), host } })).status, 200);

  // 客户端提供的身份头不能覆盖 Serve 验证的登录名。
  assert.equal((await socketRequest(socket, {
    route: '/', headers: { ...withLogin('other@example.com'), 'x-forwarded-user': login, 'x-auth-request-user': login }
  })).status, 403);
  assert.equal((await socketRequest(socket, {
    route: '/', headers: { ...withLogin(login), 'x-forwarded-user': 'other@example.com' }
  })).status, 200);

  // 写入必须带与固定 origin 完全一致的 Origin。
  const form = () => multipart({ id: randomUUID(), category: '随手聊', text: 'Tailscale 写入。' });
  const write = (headers) => {
    const { type, body } = form();
    return socketRequest(socket, { method: 'POST', route: '/api/messages', headers, body, contentType: type });
  };
  assert.equal((await write(withLogin(login))).status, 403);
  assert.equal((await write({ ...withLogin(login), origin: 'https://evil.test' })).status, 403);
  assert.equal((await write({ ...withLogin(login), origin: 'http://journal.test' })).status, 403);
  const written = await write({ ...withLogin(login), origin, host });
  assert.equal(written.status, 201);
  const saved = JSON.parse(written.body).message;
  assert.equal(saved.text, 'Tailscale 写入。');
  const listed = JSON.parse((await socketRequest(socket, { headers: withLogin(login) })).body);
  assert.ok(listed.messages.some(message => message.id === saved.id));

  // 正确 Origin 带伪造转发头仍按固定 origin 处理。
  const spoofed = multipart({ id: randomUUID(), category: '随手聊', text: '正确来源携带伪造转发头。' });
  assert.equal((await socketRequest(socket, {
    method: 'POST', route: '/api/messages', headers: { ...withLogin(login), origin, 'x-forwarded-host': 'evil.test' },
    body: spoofed.body, contentType: spoofed.type
  })).status, 201);

  // 原图经同一信任边界读取。
  const imageId = randomUUID();
  const image = multipart({ id: imageId, category: '随手聊', text: '带图。' },
    [{ field: 'images', name: 't.png', type: 'image/png', buffer: png }]);
  const imageMessage = await socketRequest(socket, {
    method: 'POST', route: '/api/messages', headers: { ...withLogin(login), origin, host },
    body: image.body, contentType: image.type
  });
  assert.equal(imageMessage.status, 201, imageMessage.body.toString());
  const imageUrl = JSON.parse(imageMessage.body).message.images[0].url;
  const fetched = await socketRequest(socket, { route: imageUrl, headers: withLogin(login) });
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.body, png);
  assert.equal((await socketRequest(socket, { route: imageUrl })).status, 403);
});

test('R32 Tailscale Serve Unix socket 转发：localhost + 单一 X-Forwarded-Host 才通过', { skip: !linux && 'Tailscale 模式仅支持 Linux', timeout: 60000 }, async t => {
  const root = await tempRoot();
  const vault = path.join(root, 'vault');
  const socket = path.join(root, 'run', 'serve.sock');
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH,
    JOURNAL_ORIGIN: 'https://journal.test',
    JOURNAL_TAILSCALE_LOGIN: 'owner@example.com',
    JOURNAL_VAULT: vault,
    JOURNAL_SOCKET: socket
  };
  const server = startTailnet({ env, root });
  t.after(async () => {
    await server.stop().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await server.ready;

  const login = 'owner@example.com';
  const host = 'journal.test';
  const origin = 'https://journal.test';
  // Tailscale Serve 1.106.4 经 Unix socket 转发时的实际形态。
  const forward = extra => ({
    host: 'localhost', 'x-forwarded-host': host, 'tailscale-user-login': login, ...extra
  });

  // 所有者页面、接口与静态资源可通过该形态读取。
  const page = await socketRequest(socket, { route: '/', headers: forward() });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html\b/);
  const asset = /(?:src|href)="(\/[^"]+\.(?:js|css))"/.exec(page.body.toString('utf8'))?.[1];
  assert.ok(asset, '页面应引用静态资源');
  const staticAsset = await socketRequest(socket, { route: asset, headers: forward() });
  assert.equal(staticAsset.status, 200);
  assert.equal((await socketRequest(socket, { headers: forward() })).status, 200);

  // 缺失、错误、重复的转发域名都被拒绝。
  assert.equal((await socketRequest(socket, {
    route: '/', headers: { host: 'localhost', 'tailscale-user-login': login }
  })).status, 403);
  assert.equal((await socketRequest(socket, {
    route: '/', headers: { host: 'localhost', 'x-forwarded-host': 'evil.test', 'tailscale-user-login': login }
  })).status, 403);
  assert.equal((await socketRequest(socket, {
    route: '/', headers: { host: 'localhost', 'x-forwarded-host': [host, 'evil.test'], 'tailscale-user-login': login }
  })).status, 403);
  // 重复 Host 头不能借 localhost 绕过。
  const duplicateHost = await rawRequest(socket,
    `GET / HTTP/1.1\r\nHost: localhost\r\nHost: localhost\r\nX-Forwarded-Host: ${host}\r\n` +
    `tailscale-user-login: ${login}\r\nConnection: close\r\n\r\n`);
  assert.equal(duplicateHost.status, 403);

  // 身份仍只接受 Serve 传入的单一登录名。
  for (const headers of [
    { host: 'localhost', 'x-forwarded-host': host },
    { host: 'localhost', 'x-forwarded-host': host, 'tailscale-user-login': 'other@example.com' },
    { host: 'localhost', 'x-forwarded-host': host, 'tailscale-user-login': [login, login] },
    { host: 'localhost', 'x-forwarded-host': host, 'tailscale-user-login': 'other@example.com', 'x-forwarded-user': login }
  ]) {
    assert.equal((await socketRequest(socket, { route: '/', headers })).status, 403, JSON.stringify(headers));
  }

  // 写入仍需固定 Origin；图片写入与读回走同一转发形态。
  const form = () => multipart({ id: randomUUID(), category: '随手聊', text: 'Serve 转发写入。' });
  const write = headers => {
    const { type, body } = form();
    return socketRequest(socket, { method: 'POST', route: '/api/messages', headers, body, contentType: type });
  };
  assert.equal((await write(forward())).status, 403);
  assert.equal((await write(forward({ origin: 'https://evil.test' }))).status, 403);
  assert.equal((await write(forward({ origin: 'http://journal.test' }))).status, 403);
  const created = await write(forward({ origin }));
  assert.equal(created.status, 201, created.body.toString());

  const imageId = randomUUID();
  const image = multipart({ id: imageId, category: '随手聊', text: '转发原图。' },
    [{ field: 'images', name: 'serve.png', type: 'image/png', buffer: png }]);
  const uploaded = await socketRequest(socket, {
    method: 'POST', route: '/api/messages', headers: forward({ origin }), body: image.body, contentType: image.type
  });
  assert.equal(uploaded.status, 201, uploaded.body.toString());
  const imageUrl = JSON.parse(uploaded.body).message.images[0].url;
  const fetched = await socketRequest(socket, { route: imageUrl, headers: forward() });
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.body, png);
  assert.equal((await socketRequest(socket, { route: imageUrl })).status, 403);

  // 直接对后端的原域名 Host 仍可用（回归）。
  assert.equal((await socketRequest(socket, { headers: { host, 'tailscale-user-login': login } })).status, 200);
});
