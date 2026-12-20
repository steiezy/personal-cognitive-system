import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import browserCleanupModule from './helpers/browser-cleanup.cjs';
import serviceEnvModule from './helpers/service-env.cjs';

const { cleanupContext, cleanupDirectory, cleanupService, stopService } = browserCleanupModule;
const { createServiceEnv, isInheritedServiceEnvKey } = serviceEnvModule;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function snapshotTree(root) {
  const entries = [];
  async function walk(directory, relative) {
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of children) {
      const childRelative = relative ? relative + '/' + entry.name : entry.name;
      const childPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        entries.push('d ' + childRelative);
        await walk(childPath, childRelative);
      } else if (entry.isFile()) {
        const bytes = await readFile(childPath);
        entries.push('f ' + childRelative + ' ' + createHash('sha256').update(bytes).digest('hex'));
      } else {
        entries.push('o ' + childRelative);
      }
    }
  }
  await walk(root, '');
  return entries;
}

async function makeTempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'journal-isolation-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

async function makeMarkerDir(parent, label) {
  const directory = await mkdtemp(path.join(parent, label + ' '));
  await mkdir(path.join(directory, 'nested'), { recursive: true });
  await writeFile(path.join(directory, 'marker.txt'), 'marker:' + label + '\n');
  await writeFile(path.join(directory, 'nested', 'keep.md'), 'keep:' + label + '\n');
  return directory;
}

function forgedParentEnv(fakeVault, fakeData) {
  return {
    ...createServiceEnv(),
    JOURNAL_VAULT: fakeVault,
    JOURNAL_DATA: fakeData,
    JOURNAL_ORIGIN: 'https://journal.test:8443',
    JOURNAL_PROXY_TOKEN: 'f'.repeat(64),
    JOURNAL_TAILSCALE_LOGIN: 'owner@example.com',
    JOURNAL_SOCKET: path.join(fakeVault, 'serve.sock'),
    SHIJI_RELEASE: path.join(fakeVault, 'release'),
    SHIJI_LIVE_ORIGIN: 'https://journal.test:8443',
    SHIJI_CADDY: path.join(fakeVault, 'missing-caddy'),
    SHIJI_OPENSSL: path.join(fakeVault, 'missing-openssl'),
    SHIJI_CURL: path.join(fakeVault, 'missing-curl'),
    SHIJI_PASSWORD_HASH: 'marker-password-hash',
    PORT: '70000',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'socks5://127.0.0.1:9',
    NO_PROXY: 'localhost,127.0.0.1',
    NPM_CONFIG_PROXY: 'http://127.0.0.1:9',
    NPM_CONFIG_HTTPS_PROXY: 'http://127.0.0.1:9'
  };
}

function startLocalService(env, args = ['local.mjs']) {
  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  let spawnError = null;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise(resolve => {
    child.once('close', code => resolve(code));
    child.once('error', error => {
      spawnError = error;
      if (child.pid === undefined) resolve(-1);
    });
  });
  let started = false;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!started) reject(new Error('Journal did not start: ' + stderr));
    }, 15000);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    lines.on('line', line => {
      const match = /^Journal ready at (.+)$/.exec(line);
      if (match && !started) {
        started = true;
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    closed.then(code => {
      if (!started) {
        clearTimeout(timer);
        reject(new Error('Journal exited before ready (' + code + '): ' + stderr +
          (spawnError ? ' (' + spawnError.message + ')' : '')));
      }
    });
  });
  return ready.then(
    url => ({
      url,
      async stop() {
        lines.close();
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      }
    }),
    async error => {
      lines.close();
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2000))]);
      throw error;
    }
  );
}

async function expectStartFailure(env, args = ['local.mjs', '--private']) {
  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
  }, 5000);
  const code = await new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', () => resolve(-1));
  });
  clearTimeout(timer);
  return { code, stderr };
}

async function postMessage(base, text) {
  const body = new FormData();
  body.set('id', randomUUID());
  body.set('text', text);
  body.set('category', '隔离测试');
  const response = await fetch(base + '/api/messages', { method: 'POST', body });
  assert.equal(response.status, 201, await response.text());
}

async function runNodeTestFile(name, env) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^NODE_TEST_/i.test(key)) delete childEnv[key];
  }
  const child = spawn(process.execPath, ['--test', path.join(projectRoot, 'tests', name)], {
    cwd: projectRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
  }, 110000);
  const code = await new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', () => resolve(-1));
  });
  clearTimeout(timer);
  return { code, stdout, stderr };
}

function suiteTestFiles(packageJson) {
  const commands = [packageJson.scripts?.['test:api'], packageJson.scripts?.['test:browser']].join(' ');
  const names = new Set();
  for (const token of commands.split(/\s+/)) {
    const name = token.replaceAll('\\', '/').split('/').pop();
    if (name === 'browser.cjs' || name.endsWith('.browser.cjs') || name.endsWith('.test.mjs')) {
      names.add(name);
    }
  }
  return [...names].sort();
}

test('隔离辅助：清除继承的存储、代理、身份、服务路径与端口并保留系统变量（含 Windows 大小写）', () => {
  const parent = {
    PATH: '/fake/bin',
    SystemRoot: 'C:\\Windows',
    HOME: '/home/tester',
    TEMP: '/tmp',
    KEEP_ME: 'preserved',
    JOURNAL_DATA: '/parent/data',
    journal_vault: '/parent/vault',
    Journal_Origin: 'https://parent.test',
    JOURNAL_PROXY_TOKEN: 'a'.repeat(64),
    journal_tailscale_login: 'parent@example.com',
    JOURNAL_SOCKET: '/parent/sock',
    SHIJI_RELEASE: '/parent/release',
    shiji_live_origin: 'https://parent.test',
    Shiji_Password_Hash: 'hash',
    shiji_caddy: '/parent/caddy',
    PORT: '4783',
    port: '4784',
    Port: '4785',
    HTTP_PROXY: 'http://proxy',
    https_proxy: 'http://proxy',
    ALL_PROXY: 'socks5://proxy',
    NO_PROXY: 'localhost',
    no_proxy: 'localhost',
    NPM_CONFIG_PROXY: 'http://proxy',
    npm_config_https_proxy: 'http://proxy',
    NODE_USE_ENV_PROXY: '1',
    GLOBAL_AGENT_HTTP_PROXY: 'http://proxy',
    NODE_EXTRA_CA_CERTS: '/parent/ca.pem',
    SSL_CERT_FILE: '/parent/ca.pem'
  };
  const env = createServiceEnv({}, parent);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'KEEP_ME', 'PATH', 'SystemRoot', 'TEMP'].sort());
  assert.equal(env.PATH, '/fake/bin');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.KEEP_ME, 'preserved');
  for (const key of ['journal_vault', 'Journal_Origin', 'Shiji_Password_Hash', 'port', 'http_proxy', 'no_proxy', 'npm_config_https_proxy', 'NODE_USE_ENV_PROXY']) {
    assert.equal(isInheritedServiceEnvKey(key), true, key);
  }
  for (const key of ['PATH', 'TEMP', 'HOME', 'SystemRoot', 'KEEP_ME']) {
    assert.equal(isInheritedServiceEnvKey(key), false, key);
  }
});

test('隔离辅助：显式配置优先，故意错误输入和未设置项原样保留且不修改输入对象', () => {
  const parent = {
    PATH: '/parent/bin',
    JOURNAL_ORIGIN: 'https://good.test',
    JOURNAL_PROXY_TOKEN: 'b'.repeat(64),
    JOURNAL_DATA: '/parent/data',
    JOURNAL_VAULT: '/parent/vault',
    SHIJI_RELEASE: '/parent/release',
    SHIJI_PASSWORD_HASH: 'parent-hash',
    PORT: '4783',
    HTTPS_PROXY: 'http://parent-proxy',
    KEEP_ME: 'keep'
  };
  const parentCopy = { ...parent };
  const env = createServiceEnv({
    JOURNAL_ORIGIN: 'http://journal.test:8443',
    JOURNAL_DATA: 'relative/data',
    JOURNAL_PROXY_TOKEN: undefined,
    JOURNAL_VAULT: '/explicit/vault',
    SHIJI_RELEASE: '/tmp/shiji release with spaces',
    SHIJI_PASSWORD_HASH: '',
    PORT: 0,
    HTTPS_PROXY: 'http://explicit-proxy:8080',
    KEEP_ME: 'explicit'
  }, parent);
  assert.equal(env.JOURNAL_ORIGIN, 'http://journal.test:8443');
  assert.equal(env.JOURNAL_DATA, 'relative/data');
  assert.equal('JOURNAL_PROXY_TOKEN' in env, false);
  assert.equal(env.JOURNAL_VAULT, '/explicit/vault');
  assert.equal(env.SHIJI_RELEASE, '/tmp/shiji release with spaces');
  assert.equal(env.SHIJI_PASSWORD_HASH, '');
  assert.equal(env.PORT, '0');
  assert.equal(env.HTTPS_PROXY, 'http://explicit-proxy:8080');
  assert.equal(env.KEEP_ME, 'explicit');
  assert.deepEqual(parent, parentCopy);

  const tailnetEnv = createServiceEnv({
    JOURNAL_ORIGIN: undefined,
    JOURNAL_TAILSCALE_LOGIN: 'owner example.com',
    JOURNAL_VAULT: 'relative/vault',
    JOURNAL_SOCKET: 'run/serve.sock'
  }, {
    PATH: '/bin',
    JOURNAL_ORIGIN: 'https://parent.test',
    JOURNAL_TAILSCALE_LOGIN: 'owner@example.com',
    JOURNAL_VAULT: '/parent/vault',
    JOURNAL_SOCKET: '/parent/serve.sock'
  });
  assert.equal('JOURNAL_ORIGIN' in tailnetEnv, false);
  assert.equal(tailnetEnv.JOURNAL_TAILSCALE_LOGIN, 'owner example.com');
  assert.equal(tailnetEnv.JOURNAL_VAULT, 'relative/vault');
  assert.equal(tailnetEnv.JOURNAL_SOCKET, 'run/serve.sock');
  assert.equal(tailnetEnv.PATH, '/bin');

  const windowsEnv = createServiceEnv({ PATH: 'C:\\explicit\\bin', PORT: '0' }, {
    Path: 'C:\\Windows\\System32',
    port: '4783',
    journal_data: '/parent/data',
    Keep_Me: 'yes'
  });
  assert.equal(windowsEnv.PATH, 'C:\\explicit\\bin');
  assert.equal('Path' in windowsEnv, false);
  assert.equal(windowsEnv.PORT, '0');
  assert.equal('port' in windowsEnv, false);
  assert.equal('journal_data' in windowsEnv, false);
  assert.equal(windowsEnv.Keep_Me, 'yes');
});

test('伪造父进程环境时 SQLite 用例只写临时 SQLite，假 Vault 与父数据目录不变', { timeout: 30000 }, async t => {
  const root = await makeTempRoot(t);
  const fakeVault = await makeMarkerDir(root, 'fake vault');
  const fakeData = await makeMarkerDir(root, 'fake data');
  const ownData = await mkdtemp(path.join(root, 'own data '));
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const parent = forgedParentEnv(fakeVault, fakeData);
  const env = createServiceEnv({ PORT: '0', JOURNAL_DATA: ownData }, parent);
  assert.equal(env.JOURNAL_DATA, ownData);
  assert.equal('JOURNAL_VAULT' in env, false);
  assert.equal('SHIJI_RELEASE' in env, false);
  assert.equal(env.PORT, '0');
  assert.equal(Object.values(env).includes(fakeVault), false);

  const server = await startLocalService(env);
  try {
    await postMessage(server.url, 'SQLite 隔离验证。');
  } finally {
    await server.stop();
  }

  const database = path.join(ownData, 'journal.sqlite');
  const databaseStat = await stat(database);
  assert.ok(databaseStat.isFile(), '临时数据目录应创建 journal.sqlite');
  const sqlite = new DatabaseSync(database);
  try {
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 1);
  } finally {
    sqlite.close();
  }
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore);
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore);
});

test('伪造父进程环境时 Vault 用例只写显式临时 Vault，假 Vault 与父数据目录不变', { timeout: 30000 }, async t => {
  const root = await makeTempRoot(t);
  const fakeVault = await makeMarkerDir(root, 'fake vault');
  const fakeData = await makeMarkerDir(root, 'fake data');
  const ownVault = await mkdtemp(path.join(root, 'own vault '));
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const parent = forgedParentEnv(fakeVault, fakeData);
  const env = createServiceEnv({ PORT: '0', JOURNAL_VAULT: ownVault }, parent);
  assert.equal(env.JOURNAL_VAULT, ownVault);
  assert.equal('JOURNAL_DATA' in env, false);
  assert.equal('SHIJI_RELEASE' in env, false);
  assert.equal(env.PORT, '0');
  assert.equal(Object.values(env).includes(fakeVault), false);

  const server = await startLocalService(env);
  try {
    await postMessage(server.url, 'Vault 隔离验证。');
  } finally {
    await server.stop();
  }

  const entries = await snapshotTree(ownVault);
  assert.ok(entries.some(entry => entry.startsWith('f records/') && entry.includes('.md ')), '显式临时 Vault 应写入记录');
  assert.ok(!entries.some(entry => entry.includes('journal.sqlite')), 'Vault 模式不应创建 SQLite 文件');
  const recordNames = (await readdir(path.join(ownVault, 'records'))).filter(name => name.endsWith('.md'));
  assert.equal(recordNames.length, 1);
  const record = await readFile(path.join(ownVault, 'records', recordNames[0]), 'utf8');
  assert.ok(record.includes('Vault 隔离验证。'));
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore);
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore);
});

test('伪造父进程环境时 private 故意错误配置仍失败，显式配置仍可启动', { timeout: 30000 }, async t => {
  const root = await makeTempRoot(t);
  const fakeVault = await makeMarkerDir(root, 'fake vault');
  const fakeData = await makeMarkerDir(root, 'fake data');
  const ownData = await mkdtemp(path.join(root, 'own private data '));
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const parent = forgedParentEnv(fakeVault, fakeData);
  const origin = 'https://journal.test:8443';
  const token = 'a'.repeat(64);
  const failures = [
    ['缺少 origin', { JOURNAL_PROXY_TOKEN: token, JOURNAL_DATA: ownData }, /JOURNAL_ORIGIN|canonical HTTPS origin/i],
    ['缺少代理凭据', { JOURNAL_ORIGIN: origin, JOURNAL_DATA: ownData }, /JOURNAL_PROXY_TOKEN/i],
    ['相对数据目录', { JOURNAL_ORIGIN: origin, JOURNAL_PROXY_TOKEN: token, JOURNAL_DATA: 'relative/data' }, /JOURNAL_DATA|absolute/i]
  ];
  for (const [label, overrides, pattern] of failures) {
    const env = createServiceEnv(overrides, parent);
    assert.equal('SHIJI_PASSWORD_HASH' in env, false, label);
    assert.equal('PORT' in env, false, label);
    const result = await expectStartFailure(env);
    assert.notEqual(result.code, 0, label + ': 配置无效时进程应失败退出');
    assert.match(result.stderr, pattern, label + ': ' + result.stderr);
  }

  const env = createServiceEnv({
    PORT: '0',
    JOURNAL_ORIGIN: origin,
    JOURNAL_PROXY_TOKEN: token,
    JOURNAL_DATA: ownData
  }, parent);
  const server = await startLocalService(env, ['local.mjs', '--private']);
  try {
    assert.equal(server.url, origin);
  } finally {
    await server.stop();
  }
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore);
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore);
});

test('现有 SQLite 用例在伪造父环境下通过且假 Vault 标记与清单不变', { timeout: 130000 }, async t => {
  const root = await makeTempRoot(t);
  const fakeVault = await makeMarkerDir(root, 'fake vault');
  const fakeData = await makeMarkerDir(root, 'fake data');
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const result = await runNodeTestFile('local.test.mjs', forgedParentEnv(fakeVault, fakeData));
  assert.equal(result.code, 0, 'local.test.mjs 应通过：\n' + result.stdout + '\n' + result.stderr);
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore);
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore);
});

test('现有 Vault 用例在伪造父环境下通过且假 Vault 标记与清单不变', { timeout: 130000 }, async t => {
  const root = await makeTempRoot(t);
  const fakeVault = await makeMarkerDir(root, 'fake vault');
  const fakeData = await makeMarkerDir(root, 'fake data');
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const result = await runNodeTestFile('vault.test.mjs', forgedParentEnv(fakeVault, fakeData));
  assert.equal(result.code, 0, 'vault.test.mjs 应通过：\n' + result.stdout + '\n' + result.stderr);
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore);
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore);
});

test('防回归：所有自动启动 local.mjs 的用例都通过共享辅助构造环境并保留 Linux 路径处理', async () => {
  const packageJson = JSON.parse(await readFile(path.join(projectRoot, 'tests', 'package.json'), 'utf8'));
  assert.match(packageJson.scripts['test:api'], /(?:^|\s)isolation\.test\.mjs(?:\s|$)/);
  const files = suiteTestFiles(packageJson);
  const spawnLocal = /spawn\s*\(\s*process\.execPath\s*,\s*[^;]{0,400}?['"]local\.mjs['"]/s;
  const expected = [
    'browser.cjs',
    'conclusions.browser.cjs',
    'conclusions.qa.browser.cjs',
    'conclusions.qa.test.mjs',
    'conclusions.test.mjs',
    'continue.browser.cjs',
    'continue.test.mjs',
    'course.browser.cjs',
    'course.test.mjs',
    'local.test.mjs',
    'private.test.mjs',
    'quality.qa.browser.cjs',
    'related.browser.cjs',
    'related.test.mjs',
    'supplement.browser.cjs',
    'supplement.test.mjs',
    'vault-tailnet.test.mjs',
    'vault.browser.cjs',
    'vault.test.mjs'
  ];
  const discovered = [];
  for (const name of files) {
    const source = await readFile(path.join(projectRoot, 'tests', name), 'utf8');
    assert.ok(!/new URL\([^)]*import\.meta\.url[^)]*\)\.pathname/.test(source),
      `${name} 不应通过 URL.pathname 处理可能含空格的本地路径`);
    if (!spawnLocal.test(source)) continue;
    discovered.push(name);
    assert.ok(source.includes('helpers/service-env.cjs'), `${name} 应使用共享启动环境辅助`);
    assert.match(source, /createServiceEnv\s*\(/, `${name} 应通过 createServiceEnv 构造服务环境`);
    assert.ok(!/\.\.\.\s*process\.env/.test(source), `${name} 不应展开继承的 process.env`);
    assert.ok(!/env\s*:\s*process\.env\b/.test(source), `${name} 不应直接使用 process.env 作为子进程 env`);
  }
  for (const name of expected) {
    assert.ok(discovered.includes(name), `${name} 应被识别为启动 local.mjs 的自动用例`);
  }

  const isolationSource = await readFile(path.join(projectRoot, 'tests', 'isolation.test.mjs'), 'utf8');
  assert.ok(isolationSource.includes('helpers/service-env.cjs'));
  assert.match(isolationSource, /createServiceEnv\s*\(/);
  assert.ok(!/\.\.\.\s*process\.env/.test(isolationSource));

  const helperPath = path.join(projectRoot, 'tests', 'helpers', 'service-env.cjs');
  assert.ok((await stat(helperPath)).isFile(), '共享辅助应位于 tests/helpers 目录');
  const helperSource = await readFile(helperPath, 'utf8');
  assert.match(helperSource, /exports\.createServiceEnv\s*=/);
  assert.match(helperSource, /exports\.isInheritedServiceEnvKey\s*=/);

  const tailnet = await readFile(path.join(projectRoot, 'tests', 'vault-tailnet.test.mjs'), 'utf8');
  assert.match(tailnet, /path\.resolve\(process\.env\.SHIJI_RELEASE\)/);
  assert.match(tailnet, /fileURLToPath\(new URL\(['"]\.\.['"], import\.meta\.url\)\)/);
  assert.ok(!tailnet.includes('.pathname'));
});

function syntheticService(kill) {
  return Object.assign(new EventEmitter(), { pid: 5151, exitCode: null, signalCode: null, kill });
}

test('R70 先关闭本用例的全部浏览器上下文，再停临时服务，最后删目录', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'journal-cleanup-order-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  cleanupContext(t, { close: async () => calls.push('parent') });
  await t.test('子用例只清理自己的资源', async childTest => {
    cleanupDirectory(childTest, directory);
    cleanupService(childTest, syntheticService(function () {
      assert.ok(existsSync(directory));
      calls.push('service');
      this.emit('close');
    }));
    for (const page of ['a', 'b']) {
      cleanupContext(childTest, { close: async () => {
        await new Promise(resolve => setImmediate(resolve));
        calls.push(page);
      } });
    }
  });
  assert.deepEqual(calls.slice(0, 2).sort(), ['a', 'b']);
  assert.equal(calls[2], 'service');
  assert.equal(existsSync(directory), false);
});

test('R70 关闭页面报错仍清理其他资源，所有错误均可见', async () => {
  const calls = [];
  const t = { name: '合成用例', after(fn) { this.cleanup = fn; } };
  cleanupService(t, syntheticService(() => { throw new Error('signal failed'); }));
  cleanupContext(t, { close: async () => { throw new Error('context failed'); } });
  cleanupContext(t, { close: async () => calls.push('second') });
  await assert.rejects(t.cleanup(), error => {
    assert.deepEqual(error.errors.map(e => e.message), ['context failed', 'signal failed']);
    return true;
  });
  assert.deepEqual(calls, ['second']);
});

test('R70 服务超时只强制结束仍存活的子进程，强制退出仍须报告用例和 PID', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  const child = syntheticService(function (signal = 'SIGTERM') {
    signals.push(signal);
    if (signal === 'SIGKILL') this.emit('close');
  });
  const stopped = stopService(child, '合成超时');
  t.mock.timers.tick(4999);
  assert.deepEqual(signals, ['SIGTERM']);
  t.mock.timers.tick(1);
  await assert.rejects(stopped, /合成超时.*5151.*5000ms/);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(child.listenerCount('close'), 0);
});

test('R70 等待期间进程已退出却缺少 close 时，限时失败且不再发信号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = syntheticService(function (signal) {
    assert.equal(signal, undefined);
    this.exitCode = 0;
  });
  const stopped = stopService(child, '已退出');
  t.mock.timers.tick(5000);
  t.mock.timers.tick(1000);
  await assert.rejects(stopped, /已退出.*5151.*5000ms/);
  await stopService(child, '重复清理');
  assert.equal(child.listenerCount('close'), 0);
});
