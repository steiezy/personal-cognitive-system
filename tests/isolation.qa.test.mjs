import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import serviceEnvModule from './helpers/service-env.cjs';

// Orca 003 Q03 独立验收用例：隔离辅助的独立继承配置、伪造父环境下的实际
// API/浏览器用例、CI 工作流与包脚本同源，以及合成副本中的 R55 故障/恢复与
// O2 根脚本钩子反例。仅使用临时目录与合成文件，不读写真实 Vault、凭据或服务。

const { createServiceEnv, isInheritedServiceEnvKey } = serviceEnvModule;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIRECTORIES = Object.freeze(['client', 'scripts', 'drizzle']);

async function snapshotTree(root) {
  const lines = [];
  async function walk(directory, relative) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const childRelative = relative ? relative + '/' + entry.name : entry.name;
      const childPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        lines.push('d ' + childRelative);
        await walk(childPath, childRelative);
      } else if (entry.isFile()) {
        const bytes = await readFile(childPath);
        lines.push('f ' + childRelative + ' ' + createHash('sha256').update(bytes).digest('hex'));
      } else {
        lines.push('o ' + childRelative);
      }
    }
  }
  await walk(root, '');
  return lines;
}

async function makeMarkerDirectory(parent, label) {
  const directory = await mkdtemp(path.join(parent, label + ' '));
  await mkdir(path.join(directory, 'nested'), { recursive: true });
  await writeFile(path.join(directory, 'marker.txt'), 'qa-marker:' + label + '\n');
  await writeFile(path.join(directory, 'nested', 'keep.md'), '# qa keep ' + label + '\n');
  return directory;
}

function forgedParentEnv(fakeVault, fakeData, { proxies }) {
  const env = {
    ...createServiceEnv({}, process.env),
    JOURNAL_VAULT: fakeVault,
    JOURNAL_DATA: fakeData,
    JOURNAL_ORIGIN: 'https://qa-forged.test:9443',
    JOURNAL_PROXY_TOKEN: 'e'.repeat(64),
    JOURNAL_TAILSCALE_LOGIN: 'qa-forged-owner@example.test',
    JOURNAL_SOCKET: path.join(fakeVault, 'qa-serve.sock'),
    SHIJI_RELEASE: path.join(fakeVault, 'qa-release'),
    SHIJI_LIVE_ORIGIN: 'https://qa-forged.test:9443',
    SHIJI_CADDY: path.join(fakeVault, 'qa-caddy'),
    SHIJI_PASSWORD_HASH: 'qa-forged-hash',
    PORT: '70001'
  };
  if (proxies) {
    env.HTTP_PROXY = 'http://127.0.0.1:9';
    env.HTTPS_PROXY = 'http://127.0.0.1:9';
    env.ALL_PROXY = 'socks5://127.0.0.1:9';
    env.NO_PROXY = 'localhost,127.0.0.1';
    env.npm_config_proxy = 'http://127.0.0.1:9';
    env.NODE_USE_ENV_PROXY = '1';
  }
  return env;
}

function runNodeTestFile(name, env, { timeout = 120000 } = {}) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^NODE_TEST_/i.test(key)) delete childEnv[key];
  }
  return new Promise((resolve, reject) => {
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
    }, timeout);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function runNodeTestFileStable(name, env, options) {
  let result = await runNodeTestFile(name, env, options);
  // Node fetch rejects a few ephemeral ports assigned by Windows (bad port).
  // Retry once only for that unrelated platform fluctuation.
  if (result.code !== 0 && /\bbad port\b/i.test(outputOf(result))) {
    result = await runNodeTestFile(name, env, options);
  }
  return result;
}

function runVerifyQuick(root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(projectRoot, 'scripts', 'verify-quick.mjs'),
      '--root', root
    ], {
      cwd: projectRoot,
      env: createServiceEnv({}, process.env),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

function outputOf(result) {
  return result.stdout + '\n' + result.stderr;
}

function safeCopyName(name) {
  return !name.startsWith('.') && name !== 'node_modules' && name !== 'data' && name !== 'dist';
}

async function copySafeTree(source, destination) {
  await cp(source, destination, {
    recursive: true,
    filter: sourcePath => safeCopyName(path.basename(sourcePath))
  });
}

async function copyRootFiles(root) {
  const entries = await readdir(projectRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !safeCopyName(entry.name)) continue;
    const needed = entry.name === 'package.json' || entry.name === 'package-lock.json' ||
      entry.name === 'eslint.config.js' || /\.(?:js|mjs)$/.test(entry.name);
    if (!needed) continue;
    await copyFile(path.join(projectRoot, entry.name), path.join(root, entry.name));
  }
}

async function copyTestFixtures(root) {
  const sourceTests = path.join(projectRoot, 'tests');
  const targetTests = path.join(root, 'tests');
  await mkdir(targetTests, { recursive: true });
  for (const entry of await readdir(sourceTests, { withFileTypes: true })) {
    if (!entry.isFile() || !safeCopyName(entry.name)) continue;
    const needed = entry.name === 'package.json' || entry.name === 'package-lock.json' ||
      entry.name.endsWith('.test.mjs') || entry.name.endsWith('.cjs') ||
      entry.name === 'private-https.mjs' || entry.name === 'serve-live-check.mjs' ||
      entry.name === 'vault-server-check.mjs';
    if (!needed) continue;
    await copyFile(path.join(sourceTests, entry.name), path.join(targetTests, entry.name));
  }
  await copySafeTree(path.join(sourceTests, 'helpers'), path.join(targetTests, 'helpers'));
}

async function syntheticCopy(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-qa-q03-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await copyRootFiles(root);
  for (const directory of SOURCE_DIRECTORIES) {
    await copySafeTree(path.join(projectRoot, directory), path.join(root, directory));
  }
  await copyTestFixtures(root);
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await copySafeTree(path.join(projectRoot, 'node_modules', 'globals'), path.join(root, 'node_modules', 'globals'));
  return root;
}

test('R53 隔离辅助清除独立构造的继承存储、代理、身份与服务路径并保留系统变量', () => {
  const parent = {
    PATH: '/qa/bin',
    SystemRoot: 'C:\\Windows',
    TEMP: '/qa/tmp',
    HOME: '/qa/home',
    QA_KEEP: 'preserved',
    JOURNAL_DATA: '/parent/data',
    Journal_Vault: '/parent/vault',
    journal_origin: 'https://parent.test',
    JOURNAL_PROXY_TOKEN: 'c'.repeat(64),
    JOURNAL_TAILSCALE_LOGIN: 'parent@example.test',
    JOURNAL_SOCKET: '/parent/serve.sock',
    SHIJI_RELEASE: '/parent/release',
    shiji_live_origin: 'https://parent.test',
    SHIJI_PASSWORD_HASH: 'parent-hash',
    SHIJI_CADDY: '/parent/caddy',
    SHIJI_OPENSSL: '/parent/openssl',
    SHIJI_CURL: '/parent/curl',
    PORT: '4783',
    port: '4784',
    HTTP_PROXY: 'http://proxy.invalid:1',
    HTTPS_PROXY: 'http://proxy.invalid:1',
    ALL_PROXY: 'socks5://proxy.invalid:1',
    NO_PROXY: 'localhost',
    all_proxy: 'socks5://proxy.invalid:2',
    npm_config_proxy: 'http://proxy.invalid:3',
    NPM_CONFIG_HTTPS_PROXY: 'http://proxy.invalid:4',
    NODE_USE_ENV_PROXY: '1',
    GLOBAL_AGENT_HTTPS_PROXY: 'http://proxy.invalid:5',
    NODE_EXTRA_CA_CERTS: '/parent/ca.pem',
    SSL_CERT_FILE: '/parent/ca.pem',
    SSL_CERT_DIR: '/parent/certs',
    CURL_CA_BUNDLE: '/parent/ca.pem',
    REQUESTS_CA_BUNDLE: '/parent/ca.pem'
  };
  const parentSnapshot = { ...parent };
  const env = createServiceEnv({}, parent);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'QA_KEEP', 'SystemRoot', 'TEMP'].sort());
  assert.equal(env.QA_KEEP, 'preserved');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  for (const key of ['JOURNAL_DATA', 'Journal_Vault', 'journal_origin', 'SHIJI_RELEASE', 'shiji_live_origin',
    'SHIJI_CADDY', 'SHIJI_OPENSSL', 'SHIJI_CURL', 'SHIJI_PASSWORD_HASH', 'PORT', 'port',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'all_proxy', 'npm_config_proxy',
    'NPM_CONFIG_HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'GLOBAL_AGENT_HTTPS_PROXY',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE']) {
    assert.equal(isInheritedServiceEnvKey(key), true, key);
  }
  for (const key of ['PATH', 'SystemRoot', 'TEMP', 'HOME', 'QA_KEEP']) {
    assert.equal(isInheritedServiceEnvKey(key), false, key);
  }
  assert.deepEqual(parent, parentSnapshot, 'createServiceEnv 不应修改父进程环境对象');

  const explicit = createServiceEnv({
    JOURNAL_ORIGIN: 'http://deliberately-invalid.test:9443',
    JOURNAL_PROXY_TOKEN: undefined,
    JOURNAL_VAULT: '/explicit/qa-vault',
    JOURNAL_DATA: 'relative/qa-data',
    SHIJI_RELEASE: '/tmp/qa release with spaces',
    SHIJI_PASSWORD_HASH: '',
    PORT: 0,
    HTTPS_PROXY: 'http://explicit-proxy.invalid:8080',
    QA_KEEP: 'overridden'
  }, parent);
  assert.equal(explicit.JOURNAL_ORIGIN, 'http://deliberately-invalid.test:9443');
  assert.equal('journal_origin' in explicit, false, '显式覆盖应清除大小写不同的继承键');
  assert.equal('JOURNAL_PROXY_TOKEN' in explicit, false);
  assert.equal(explicit.JOURNAL_VAULT, '/explicit/qa-vault');
  assert.equal(explicit.JOURNAL_DATA, 'relative/qa-data');
  assert.equal(explicit.SHIJI_RELEASE, '/tmp/qa release with spaces');
  assert.equal(explicit.SHIJI_PASSWORD_HASH, '');
  assert.equal(explicit.PORT, '0');
  assert.equal('port' in explicit, false);
  assert.equal(explicit.HTTPS_PROXY, 'http://explicit-proxy.invalid:8080');
  assert.equal(explicit.QA_KEEP, 'overridden');
  assert.equal('JOURNAL_SOCKET' in explicit, false);
});

test('R53 伪造父环境下实际 SQLite/Vault API 与浏览器用例通过且假 Vault 文件清单不变', { timeout: 240000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-qa-forged-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const fakeVault = await makeMarkerDirectory(root, 'fake vault');
  const fakeData = await makeMarkerDirectory(root, 'fake data');
  const fakeVaultBefore = await snapshotTree(fakeVault);
  const fakeDataBefore = await snapshotTree(fakeData);
  const forgedWithProxies = forgedParentEnv(fakeVault, fakeData, { proxies: true });

  for (const name of ['related.test.mjs', 'private.test.mjs', 'conclusions.qa.test.mjs']) {
    const result = await runNodeTestFileStable(name, forgedWithProxies, { timeout: 120000 });
    assert.equal(result.code, 0, `${name} 在伪造父环境下应通过：\n${outputOf(result)}`);
    assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore, `${name} 不应改写真假 Vault`);
    assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore, `${name} 不应改写继承的父数据目录`);
  }

  const forgedBrowser = forgedParentEnv(fakeVault, fakeData, { proxies: false });
  const browserResult = await runNodeTestFileStable('conclusions.browser.cjs', forgedBrowser, { timeout: 120000 });
  assert.equal(browserResult.code, 0, `conclusions.browser.cjs 在伪造父环境下应通过：\n${outputOf(browserResult)}`);
  assert.deepEqual(await snapshotTree(fakeVault), fakeVaultBefore, '浏览器用例不应改写继承的假 Vault');
  assert.deepEqual(await snapshotTree(fakeData), fakeDataBefore, '浏览器用例不应改写继承的父数据目录');
});

test('R54 工作流与根/tests 包脚本同源、锁定 Chromium、接入隔离用例且只读隔离', async () => {
  const workflow = (await readFile(path.join(projectRoot, '.github', 'workflows', 'quality.yml'), 'utf8'))
    .replace(/\r\n/g, '\n');
  const rootPackage = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const testsPackage = JSON.parse(await readFile(path.join(projectRoot, 'tests', 'package.json'), 'utf8'));
  const testsLock = JSON.parse(await readFile(path.join(projectRoot, 'tests', 'package-lock.json'), 'utf8'));

  assert.equal(rootPackage.scripts.verify, 'npm run verify:quick && npm test && npm run test:browser');
  assert.equal(testsPackage.scripts.test, 'npm run test:api && npm run test:browser');
  assert.match(testsPackage.scripts['test:api'], /--test-reporter=tap\b/);
  assert.match(testsPackage.scripts['test:api'], /(?:^|\s)isolation\.test\.mjs(?:\s|$)/);
  assert.match(testsPackage.scripts['test:api'], /(?:^|\s)isolation\.qa\.test\.mjs(?:\s|$)/);

  assert.match(workflow, /on:\s*\n\s*pull_request:\s*\n\s*branches:\s*\[main\]\s*\n\s*push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(workflow, /permissions:\s*\n\s*contents:\s*read\s*(?:\n|$)/);
  assert.ok(!/\bwrite-all\b|:\s*write\s*(?:\n|$)/i.test(workflow), '工作流不应申请写权限');
  assert.match(workflow, /runs-on:\s*ubuntu-24\.04\b/);
  assert.ok(!/self-hosted/i.test(workflow), '应使用隔离的托管运行器');
  assert.match(workflow, /check:\s*\[\s*static-quality\s*,\s*api-linux\s*,\s*browser\s*\]/);
  assert.match(workflow, /- run:\s*npm ci\b/);
  assert.match(workflow, /- run:\s*npm --prefix tests ci\b/);
  assert.match(workflow, /if:\s*matrix\.check ==\s*'static-quality'\s*\n\s*run:\s*npm run verify:quick\b/);
  assert.match(workflow, /if:\s*matrix\.check ==\s*'api-linux'\s*\n\s*shell:\s*bash\s*\n\s*run:\s*\|\s*\n\s*set -euo pipefail[\s\S]*?npm test \| tee/);
  assert.ok(workflow.includes("grep -Ec '^ok [0-9]+ - R32 '"), 'Linux API 任务应统计 R32 通过项');
  assert.ok(workflow.includes('-ge 3'), 'Linux API 任务应要求三项 R32 均通过');
  assert.ok(workflow.includes("grep -qx '# skipped 0'"), 'Linux API 任务应拒绝任何跳过');
  assert.match(workflow, /working-directory:\s*tests\s*\n\s*run:\s*\.\/node_modules\/\.bin\/playwright install --with-deps chromium\b/);
  assert.match(workflow, /if:\s*matrix\.check ==\s*'browser'\s*\n\s*run:\s*npm run test:browser\b/);

  const playwright = testsPackage.devDependencies.playwright;
  assert.match(playwright, /^\d+\.\d+\.\d+$/, 'Playwright 版本应精确锁定');
  assert.equal(testsLock.packages['node_modules/playwright'].version, playwright);
  assert.equal(testsLock.packages[''].devDependencies.playwright, playwright);

  const entries = await readdir(path.join(projectRoot, 'tests'), { withFileTypes: true });
  const apiSuite = testsPackage.scripts['test:api'].split(/\s+/);
  const browserSuite = testsPackage.scripts['test:browser'].split(/\s+/);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.test.mjs')) {
      assert.ok(apiSuite.includes(entry.name), `test:api 应发现 ${entry.name}`);
    }
    if (entry.name === 'browser.cjs' || entry.name.endsWith('.browser.cjs')) {
      assert.ok(browserSuite.includes(entry.name), `test:browser 应发现 ${entry.name}`);
    }
  }
});

test('R55/R54 合成副本注入双模块循环按 R51 ARCH-07 失败，移除后恢复通过', { timeout: 90000 }, async t => {
  const root = await syntheticCopy(t);
  const baseline = await runVerifyQuick(root);
  assert.equal(baseline.code, 0, `合成副本基线应通过：\n${outputOf(baseline)}`);

  const alpha = path.join(root, 'qa-probe-alpha.mjs');
  const beta = path.join(root, 'qa-probe-beta.mjs');
  await writeFile(alpha, [
    'import { betaValue } from "./qa-probe-beta.mjs";',
    'export const alphaValue = betaValue + 1;',
    ''
  ].join('\n'));
  await writeFile(beta, [
    'import { alphaValue } from "./qa-probe-alpha.mjs";',
    'export const betaValue = alphaValue + 1;',
    ''
  ].join('\n'));
  const failed = await runVerifyQuick(root);
  const failedOutput = outputOf(failed);
  assert.notEqual(failed.code, 0, `注入循环后应失败：\n${failedOutput}`);
  for (const fragment of ['[R51 ARCH-07]', 'qa-probe-alpha.mjs', 'qa-probe-beta.mjs',
    'qa-probe-alpha.mjs -> qa-probe-beta.mjs -> qa-probe-alpha.mjs', '推荐入口']) {
    assert.ok(failedOutput.includes(fragment), `失败输出应包含 ${fragment}：\n${failedOutput}`);
  }
  assert.ok(!/SyntaxError|Unexpected token|cannot parse product module/i.test(failedOutput),
    `失败原因不应是无关语法错误：\n${failedOutput}`);

  await rm(alpha);
  await rm(beta);
  const restored = await runVerifyQuick(root);
  assert.equal(restored.code, 0, `移除违规后应恢复通过：\n${outputOf(restored)}`);
  assert.ok(outputOf(restored).includes('verify:quick passed'));
});

test('R54/O2 合成副本根钩子与入口违规被 R44 拒绝，恢复后通过', { timeout: 90000 }, async t => {
  const root = await syntheticCopy(t);
  const packageFile = path.join(root, 'package.json');
  const original = await readFile(packageFile, 'utf8');

  const withHook = JSON.parse(original);
  withHook.scripts.preverify = 'node tests/vault-server-check.mjs';
  await writeFile(packageFile, JSON.stringify(withHook, null, 2) + '\n');
  const hookFailed = await runVerifyQuick(root);
  const hookOutput = outputOf(hookFailed);
  assert.notEqual(hookFailed.code, 0, `根 preverify 钩子引用真实脚本应失败：\n${hookOutput}`);
  for (const fragment of ['[R44] package.json', 'preverify must not auto-run real server script tests/vault-server-check.mjs',
    '推荐入口']) {
    assert.ok(hookOutput.includes(fragment), `输出应包含 ${fragment}：\n${hookOutput}`);
  }

  await writeFile(packageFile, original);
  const testEntryRemoved = JSON.parse(original);
  testEntryRemoved.scripts.test = 'npm run verify:quick';
  await writeFile(packageFile, JSON.stringify(testEntryRemoved, null, 2) + '\n');
  const entryFailed = await runVerifyQuick(root);
  const entryOutput = outputOf(entryFailed);
  assert.notEqual(entryFailed.code, 0, `根 test 漏掉 test:api 应失败：\n${entryOutput}`);
  for (const fragment of ['[R44] package.json', 'test skips test:api', '推荐入口']) {
    assert.ok(entryOutput.includes(fragment), `输出应包含 ${fragment}：\n${entryOutput}`);
  }

  await writeFile(packageFile, original);
  const restored = await runVerifyQuick(root);
  assert.equal(restored.code, 0, `恢复根 package.json 后应通过：\n${outputOf(restored)}`);
});
