#!/usr/bin/env node
// 第六阶段服务端实测脚本：R32（真实 QA 服务上的 Tailscale 信任边界）与 R33（服务生命周期）。
// 只在专用 QA 实例上运行：读取 ~/.config/shiji/qa.env，操作 shiji-qa.service，
// 不会触碰 shiji-tailnet.service、正式 vault 或其他服务。
//
// 用法（在服务器上，使用发布目录的 Node）：
//   node tests/vault-server-check.mjs --release ~/.local/share/shiji/releases/<sha> \
//        --env ~/.config/shiji/qa.env --service shiji-qa.service
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf('--' + name);
  return index >= 0 ? args[index + 1] : fallback;
}
const release = path.resolve(option('release', path.join(os.homedir(), '.local/share/shiji/current')));
const envFile = path.resolve(option('env', path.join(os.homedir(), '.config/shiji/qa.env')));
const service = option('service', 'shiji-qa.service');
const node = process.execPath;

const results = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    results.push([true, name]);
    console.log('PASS ' + name);
  }, error => {
    results.push([false, name]);
    console.log('FAIL ' + name + ': ' + (error?.message || error));
    throw error;
  });
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseEnv(source) {
  const env = {};
  for (const line of source.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) env[match[1]] = match[2];
  }
  return env;
}

function systemctl(...argv) {
  try {
    return execFileSync('systemctl', ['--user', ...argv], { encoding: 'utf8' }).trim();
  } catch (error) {
    return String(error.stdout ?? '').trim();
  }
}

async function waitFor(predicate, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { last = error; }
    await sleep(200);
  }
  throw new Error('等待超时：' + label + (last ? '（' + last.message + '）' : ''));
}

function socketRequest(socket, { method = 'GET', route = '/api/messages', headers = {}, body, contentType } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: socket, method, path: route,
      headers: {
        host: envHost,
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

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);

const fileEnv = parseEnv(await readFile(envFile, 'utf8'));
const required = ['JOURNAL_ORIGIN', 'JOURNAL_TAILSCALE_LOGIN', 'JOURNAL_VAULT', 'JOURNAL_SOCKET'];
for (const key of required) assert.ok(fileEnv[key], envFile + ' 缺少 ' + key);
const origin = fileEnv.JOURNAL_ORIGIN;
const login = fileEnv.JOURNAL_TAILSCALE_LOGIN;
const socket = fileEnv.JOURNAL_SOCKET;
const envHost = new URL(origin).host;
const socketDir = path.dirname(socket);
const env = { ...fileEnv, PATH: process.env.PATH };

console.log('release=' + release);
console.log('service=' + service);
console.log('origin=' + origin);
console.log('login=' + login);
console.log('socket=' + socket);

async function servicePid() {
  const pid = Number(systemctl('show', '-p', 'MainPID', '--value', service));
  return pid || 0;
}

async function socketReady() {
  const info = await stat(socket).catch(() => null);
  return info?.isSocket() ? info : null;
}

async function ownerAccess() {
  const response = await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': login } }).catch(() => null);
  return response?.status === 200;
}

const checks = {
  'r32-owner-page': () => check('r32 owner 可访问页面', async () => {
    const page = await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': login } });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html\b/);
    assert.match(page.headers['cache-control'], /^private, no-/);
  }),
  'r32-identity': () => check('r32 缺失/不同/重复登录标识均被拒绝', async () => {
    assert.equal((await socketRequest(socket, { route: '/' })).status, 403);
    assert.equal((await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': 'someone@example.com' } })).status, 403);
    assert.equal((await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': [login, login] } })).status, 403);
    assert.equal((await socketRequest(socket, {
      route: '/', headers: { 'tailscale-user-login': ['someone@example.com', login] }
    })).status, 403);
    // 客户端伪造的身份头不能替代 Serve 验证的登录名。
    assert.equal((await socketRequest(socket, {
      route: '/', headers: { 'tailscale-user-login': 'someone@example.com', 'x-forwarded-user': login }
    })).status, 403);
  }),
  'r32-boundary': () => check('r32 Host、Origin 与转发头不能改变信任边界', async () => {
    assert.equal((await socketRequest(socket, { headers: { 'tailscale-user-login': login, host: 'evil.example' } })).status, 403);
    assert.equal((await socketRequest(socket, {
      headers: { 'tailscale-user-login': login, host: 'evil.example', 'x-forwarded-host': envHost }
    })).status, 403);
    const form = () => multipart({ id: randomUUID(), category: '随手聊', text: '服务端边界写入。' });
    const write = headers => {
      const { type, body } = form();
      return socketRequest(socket, { method: 'POST', route: '/api/messages', headers, body, contentType: type });
    };
    assert.equal((await write({ 'tailscale-user-login': login })).status, 403);
    assert.equal((await write({ 'tailscale-user-login': login, origin: 'https://evil.example' })).status, 403);
    assert.equal((await write({ 'tailscale-user-login': login, origin: 'http://' + envHost })).status, 403);
    const created = await write({ 'tailscale-user-login': login, origin, 'x-forwarded-host': 'evil.example' });
    assert.equal(created.status, 201, created.body.toString());
  }),
  'r32-roundtrip': () => check('r32 认证后可写入、检索并打开原图', async () => {
    const id = randomUUID();
    const form = multipart({ id, category: '随手聊', text: '服务端往返记录。\nhttps://example.com/server' },
      [{ field: 'images', name: '服务端.png', type: 'image/png', buffer: png }]);
    const created = await socketRequest(socket, {
      method: 'POST', route: '/api/messages', headers: { 'tailscale-user-login': login, origin }, body: form.body, contentType: form.type
    });
    assert.equal(created.status, 201, created.body.toString());
    const message = JSON.parse(created.body).message;
    const listed = await socketRequest(socket, { headers: { 'tailscale-user-login': login } });
    assert.equal(listed.status, 200);
    assert.ok(JSON.parse(listed.body).messages.some(item => item.id === message.id));
    const search = await socketRequest(socket, {
      route: '/api/search?' + new URLSearchParams({ q: '服务端往返记录' }), headers: { 'tailscale-user-login': login }
    });
    assert.ok(JSON.parse(search.body).messages.some(item => item.id === message.id));
    const image = await socketRequest(socket, { route: message.images[0].url, headers: { 'tailscale-user-login': login } });
    assert.equal(image.status, 200);
    assert.deepEqual(image.body, png);
    assert.equal((await socketRequest(socket, { route: message.images[0].url })).status, 403);
  }),
  'r32-serve-forward': () => check('r32 Serve Unix socket 转发：localhost + 单一 X-Forwarded-Host', async () => {
    const forward = extra => ({ host: 'localhost', 'x-forwarded-host': envHost, 'tailscale-user-login': login, ...extra });
    const page = await socketRequest(socket, { route: '/', headers: forward() });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html\b/);
    assert.equal((await socketRequest(socket, { headers: forward() })).status, 200);

    // 缺失、错误、重复的转发域名被拒绝；重复 Host 不能借 localhost 绕过。
    assert.equal((await socketRequest(socket, { route: '/', headers: { host: 'localhost', 'tailscale-user-login': login } })).status, 403);
    assert.equal((await socketRequest(socket, { route: '/', headers: forward({ 'x-forwarded-host': 'evil.example' }) })).status, 403);
    assert.equal((await socketRequest(socket, {
      route: '/', headers: forward({ 'x-forwarded-host': [envHost, 'evil.example'] })
    })).status, 403);
    const duplicateHost = await rawRequest(socket,
      `GET / HTTP/1.1\r\nHost: localhost\r\nHost: localhost\r\nX-Forwarded-Host: ${envHost}\r\n` +
      `tailscale-user-login: ${login}\r\nConnection: close\r\n\r\n`);
    assert.equal(duplicateHost.status, 403);

    // 身份只认 Serve 传入的单一登录名。
    for (const headers of [
      { host: 'localhost', 'x-forwarded-host': envHost },
      forward({ 'tailscale-user-login': 'someone@example.com' }),
      forward({ 'tailscale-user-login': [login, login] }),
      forward({ 'tailscale-user-login': 'someone@example.com', 'x-forwarded-user': login })
    ]) {
      assert.equal((await socketRequest(socket, { route: '/', headers })).status, 403, JSON.stringify(headers));
    }

    // 写入仍需固定 Origin；图片读写走同一转发形态。
    const form = () => multipart({ id: randomUUID(), category: '随手聊', text: 'Serve 转发写入。' });
    const write = headers => {
      const { type, body } = form();
      return socketRequest(socket, { method: 'POST', route: '/api/messages', headers, body, contentType: type });
    };
    assert.equal((await write(forward())).status, 403);
    assert.equal((await write(forward({ origin: 'https://evil.example' }))).status, 403);
    assert.equal((await write(forward({ origin }))).status, 201);
    const image = multipart({ id: randomUUID(), category: '随手聊', text: '转发原图。' },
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
  }),
  'r33-socket': () => check('r33 Node 只监听 Unix socket，socket 不对其他用户开放', async () => {
    const pid = await servicePid();
    assert.ok(pid > 0, 'QA 服务应在运行');
    const info = await socketReady();
    assert.ok(info, 'Unix socket 应存在');
    assert.ok(info.isSocket());
    assert.equal(info.mode & 0o077, 0, 'socket 不应允许同组或其他用户访问');
    assert.equal(info.uid, process.getuid(), 'socket 应属于服务用户');
    const dir = await stat(socketDir);
    assert.equal(dir.mode & 0o777, 0o700, 'socket 目录权限应为 0700');
    assert.equal(dir.uid, process.getuid());
    const tcp = execFileSync('ss', ['-ltnp'], { encoding: 'utf8' });
    assert.ok(!new RegExp('pid=' + pid + '\\b').test(tcp), '不应有 TCP 监听：' + tcp);
    const unix = execFileSync('ss', ['-lxp'], { encoding: 'utf8' });
    assert.ok(unix.includes(socket), '应只在该 socket 上监听');
    console.log('  tmpfs-owner=' + process.env.USER + ' home-mode=' + ((await stat(os.homedir())).mode & 0o777).toString(8));
  }),
  'service-pid': () => check('r33 记录 QA 服务进程与初始数据', async () => {
    const pid = await servicePid();
    assert.ok(pid > 0);
    assert.equal(systemctl('is-active', service), 'active');
  })
};

try {
  await check('QA 服务运行中且使用隔离配置', async () => {
    assert.ok(release.includes('releases') || args.includes('--release'), '发布目录应显式指定');
    assert.equal(systemctl('is-active', service), 'active');
    assert.ok(fileEnv.JOURNAL_VAULT.includes('qa-'), 'vault 应是 QA 专用目录：' + fileEnv.JOURNAL_VAULT);
    assert.ok(fileEnv.JOURNAL_SOCKET.includes('qa-'), 'socket 应是 QA 专用路径：' + fileEnv.JOURNAL_SOCKET);
  });
  await socketReady();
  await ownerAccess();
  for (const fn of Object.values(checks)) await fn();

  // 正常启停：同一数据在重启后仍可读。
  await check('r33 正常停止与启动后 socket 相同、数据仍可读', async () => {
    const before = JSON.parse((await socketRequest(socket, { headers: { 'tailscale-user-login': login } })).body);
    assert.ok(before.messages.length > 0);
    const sample = before.messages.at(-1).id;
    systemctl('stop', service);
    await waitFor(async () => systemctl('is-active', service) === 'inactive', '服务停止');
    systemctl('start', service);
    await waitFor(ownerAccess, '服务重启后可访问');
    const after = JSON.parse((await socketRequest(socket, { headers: { 'tailscale-user-login': login } })).body);
    assert.ok(after.messages.some(message => message.id === sample), '重启后原数据仍可读');
    assert.ok(await socketReady());
  });

  // 异常终止：systemd 在原路径恢复监听。
  await check('r33 异常终止后 systemd 在原路径恢复监听且数据仍可读', async () => {
    const before = JSON.parse((await socketRequest(socket, { headers: { 'tailscale-user-login': login } })).body);
    const sample = before.messages.at(-1).id;
    const pid = await servicePid();
    process.kill(pid, 'SIGKILL');
    await waitFor(async () => {
      const active = systemctl('is-active', service);
      const next = await servicePid();
      return active === 'active' && next > 0 && next !== pid;
    }, 'systemd 重启服务');
    await waitFor(socketReady, 'socket 恢复');
    await waitFor(ownerAccess, '恢复后页面可访问');
    const after = JSON.parse((await socketRequest(socket, { headers: { 'tailscale-user-login': login } })).body);
    assert.ok(after.messages.some(message => message.id === sample), '异常恢复后数据仍可读');
  });

  // 同一路径启动第二实例应失败，第一实例保持可用。
  await check('r33 同一路径第二实例失败而第一实例仍可用', async () => {
    const command = ['/usr/bin/flock', '--nonblock', '--no-fork', path.join(socketDir, 'serve.lock'), node, 'local.mjs', '--tailscale', '--recover-stale-socket'];
    const second = spawn(command[0], command.slice(1), { cwd: release, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    second.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const code = await new Promise(resolve => {
      const timer = setTimeout(() => { second.kill(); resolve('timeout'); }, 10000);
      second.once('close', value => { clearTimeout(timer); resolve(value); });
    });
    assert.notEqual(code, 0, '第二实例应退出：' + stderr);
    assert.equal(systemctl('is-active', service), 'active');
    assert.equal((await socketRequest(socket, { route: '/', headers: { 'tailscale-user-login': login } })).status, 200);
  });
} catch {
  // 具体失败已逐项打印。
}

const failed = results.filter(([ok]) => !ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
process.exit(failed.length ? 1 : 0);
