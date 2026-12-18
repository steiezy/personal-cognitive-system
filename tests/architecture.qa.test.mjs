import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Orca 003 Q02 独立用例：在临时合成副本中验证 R45–R52（ARCH-01..08）与
// ARCH-00 分类的正反例、规则编号、依赖路径与跳过执行边界。
// 不执行改过的产品/测试脚本（仅调用 verify:quick，并用合成哨兵确认未加载），
// 不启动用户服务，不读写真实 Vault、个人数据或凭据。
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIRS = Object.freeze(['client', 'scripts', 'drizzle']);
const REAL_SERVER_SCRIPTS = Object.freeze([
  'private-https.mjs',
  'serve-live-check.mjs',
  'vault-server-check.mjs'
]);
const PARSE_ERROR_FRAGMENTS = Object.freeze([
  'cannot parse product module for static architecture analysis',
  'browser JavaScript failed to compile'
]);

function isolatedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:JOURNAL_|SHIJI_)/.test(key)) delete env[key];
  }
  return env;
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
      REAL_SERVER_SCRIPTS.includes(entry.name);
    if (!needed) continue;
    await copyFile(path.join(sourceTests, entry.name), path.join(targetTests, entry.name));
  }
}

async function readText(file) {
  return (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
}

async function writeText(file, text) {
  await writeFile(file, text.replace(/\r\n/g, '\n'));
}

async function replaceIn(root, relative, before, after) {
  const file = path.join(root, relative);
  const source = await readText(file);
  const anchor = before.replace(/\r\n/g, '\n');
  assert.ok(source.includes(anchor), `fixture text not found in ${relative}: ${before}`);
  await writeText(file, source.replace(anchor, after));
}

async function appendTo(root, relative, text) {
  const file = path.join(root, relative);
  await writeText(file, await readText(file) + text);
}

async function prependTo(root, relative, text) {
  const file = path.join(root, relative);
  await writeText(file, text + await readText(file));
}

function runVerify(root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(projectRoot, 'scripts', 'verify-quick.mjs'),
      '--root', root
    ], {
      cwd: projectRoot,
      env: isolatedEnv(),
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

// 仅复制 node_modules/globals，副本不含 yaml 等已声明外部包的实体，
// 用来验证分类不依赖完整 node_modules。
async function syntheticCopy(t, mutate) {
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-qa-architecture-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await copyRootFiles(root);
  for (const dir of SOURCE_DIRS) {
    await copySafeTree(path.join(projectRoot, dir), path.join(root, dir));
  }
  await copyTestFixtures(root);
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await copySafeTree(path.join(projectRoot, 'node_modules', 'globals'), path.join(root, 'node_modules', 'globals'));
  if (mutate) await mutate(root);
  return runVerify(root);
}

function outputOf(result) {
  return result.stdout + '\n' + result.stderr;
}

function assertArchitectureFailed(result, fragments, options = {}) {
  const output = outputOf(result);
  assert.notEqual(result.code, 0, `预期架构检查失败，但退出码为 0。stdout=${result.stdout}\nstderr=${result.stderr}`);
  for (const fragment of fragments) {
    assert.ok(output.includes(fragment), `预期输出包含 ${fragment}，实际：\n${output}`);
  }
  assert.ok(output.includes('推荐入口'), `失败输出必须包含推荐入口，实际：\n${output}`);
  for (const forbidden of options.forbidden ?? []) {
    assert.ok(!output.includes(forbidden), `失败原因不应包含无关信息 ${forbidden}，实际：\n${output}`);
  }
  for (const parseFragment of PARSE_ERROR_FRAGMENTS) {
    assert.ok(!output.includes(parseFragment), `不应把语法/构建错误当成架构规则失败：${parseFragment}\n${output}`);
  }
}

function assertPassed(result) {
  const output = outputOf(result);
  assert.equal(result.code, 0, `预期检查通过，实际退出码 ${result.code}。stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.ok(output.includes('verify:quick passed'), `通过输出缺少成功标记：\n${output}`);
}

test('R45 ARCH-01 正例：客户端模块仅经 HTTP 调用且不导入服务端时通过', async t => {
  const result = await syntheticCopy(t, root => writeText(path.join(root, 'client', 'qa-http-client.js'), [
    'export function qaLoadMessages() {',
    '  return fetch("/api/messages").then(response => response.json());',
    '}',
    ''
  ].join('\n')));
  assertPassed(result);
});

test('R45 ARCH-01 反例：未被引用的客户端经两层模块和模板动态导入间接引入 api.mjs', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'qa-entry.js'), 'import { qaLayer } from "./qa-layer.js";\nexport const qaEntry = qaLayer;\n');
    await writeText(path.join(root, 'client', 'qa-layer.js'), 'export const qaLayer = () => import(`./qa-relay${".js"}`);\n');
    await writeText(path.join(root, 'client', 'qa-relay.js'), 'import { handleApi } from "../api.mjs";\nexport const qaRelay = handleApi;\n');
  });
  assertArchitectureFailed(result, [
    '[R45 ARCH-01]',
    'client/qa-relay.js',
    'line 1',
    'client imports "../api.mjs" (server/product module outside client/)',
    'client/qa-entry.js -> client/qa-layer.js -> client/qa-relay.js -> api.mjs'
  ], { forbidden: ['[R43]', '[R52'] });
});

test('R45 ARCH-01 反例：客户端导入 Node 内置模块和已声明外部包均拒绝', async t => {
  const result = await syntheticCopy(t, root => writeText(path.join(root, 'client', 'qa-boundary.js'), [
    'import path from "node:path";',
    'import { parseDocument } from "yaml";',
    'export const qaBoundary = path.sep + typeof parseDocument;',
    ''
  ].join('\n')));
  assertArchitectureFailed(result, [
    '[R45 ARCH-01]',
    'client/qa-boundary.js',
    'client imports "node:path" (Node built-in module)',
    'client imports "yaml" (external package)',
    'client/qa-boundary.js -> node:path',
    'client/qa-boundary.js -> yaml'
  ], { forbidden: ['[R43]', '[R52'] });
});

test('R46 ARCH-02 正例：基础计算模块可依赖调用方传入数据的纯辅助模块', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-search-pure.mjs'), 'export function qaNormalize(value) { return String(value).trim(); }\n');
    await prependTo(root, 'search.mjs', 'import { qaNormalize } from "./qa-search-pure.mjs";\n');
    await appendTo(root, 'search.mjs', '\nexport const qaSearchNormalized = value => qaNormalize(value);\n');
  });
  assertPassed(result);
});

test('R46 ARCH-02 反例：search 和 images 经中间文件间接到达存储模块并报告完整链', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-store-facade.mjs'), 'import "./sql-journal.mjs";\nexport const qaStoreFacade = 1;\n');
    await writeText(path.join(root, 'qa-api-facade.mjs'), 'import "./api.mjs";\nexport const qaApiFacade = 1;\n');
    await prependTo(root, 'search.mjs', 'import "./qa-store-facade.mjs";\n');
    await prependTo(root, 'images.mjs', 'import "./qa-api-facade.mjs";\n');
  });
  assertArchitectureFailed(result, [
    '[R46 ARCH-02]',
    'search.mjs',
    'foundation module reaches storage/IO module through search.mjs -> qa-store-facade.mjs -> sql-journal.mjs',
    'images.mjs',
    'foundation module reaches storage/IO module through images.mjs -> qa-api-facade.mjs -> api.mjs'
  ]);
});

test('R47 ARCH-03 正例：Worker 链新增无 Node 依赖的纯模块并保留 journal:assets 时通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-worker-pure.mjs'), 'export const qaWorkerPure = "pure";\n');
    await prependTo(root, 'api.mjs', 'import { qaWorkerPure } from "./qa-worker-pure.mjs";\n');
    await appendTo(root, 'api.mjs', '\nexport const qaWorkerPureEcho = qaWorkerPure;\n');
  });
  assertPassed(result);
});

test('R47 ARCH-03 反例：Worker 经组合根与中间模块导入 node: 静态和模板动态内置模块', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-worker-bridge.mjs'), [
      'import { createHash } from "node:crypto";',
      'export const qaHash = createHash;',
      'export const qaLoadFs = () => import(`node:${"fs/promises"}`);',
      ''
    ].join('\n'));
    await writeText(path.join(root, 'qa-worker-facade.mjs'), 'export { qaHash, qaLoadFs } from "./qa-worker-bridge.mjs";\n');
    await prependTo(root, 'api.mjs', 'import { qaHash, qaLoadFs } from "./qa-worker-facade.mjs";\n');
    await appendTo(root, 'api.mjs', '\nexport const qaWorkerNodeProbe = [qaHash, qaLoadFs];\n');
  });
  assertArchitectureFailed(result, [
    '[R47 ARCH-03]',
    'qa-worker-bridge.mjs',
    'line 1',
    'Worker dependency chain imports Node-only module "node:crypto"',
    'worker.mjs -> api.mjs -> qa-worker-facade.mjs -> qa-worker-bridge.mjs -> node:crypto',
    'line 3',
    'Worker dependency chain imports Node-only module "node:fs/promises"',
    'worker.mjs -> api.mjs -> qa-worker-facade.mjs -> qa-worker-bridge.mjs -> node:fs/promises'
  ]);
});

test('R48 ARCH-04 正例：现有 vault-format 保留 node:crypto 与 yaml 且不依赖 Vault 时通过', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R48 ARCH-04 反例：vault-format 经中间再导出模块间接依赖 vault.mjs', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-format-bridge.mjs'), 'export { openVault } from "./vault.mjs";\n');
    await prependTo(root, 'vault-format.mjs', 'import "./qa-format-bridge.mjs";\n');
  });
  assertArchitectureFailed(result, [
    '[R48 ARCH-04]',
    'vault-format.mjs',
    'format module depends on Vault operations through vault-format.mjs -> qa-format-bridge.mjs -> vault.mjs'
  ]);
});

test('R49 ARCH-05 正例：api 保留 SQL 回退、local 组合根同时选择两套存储时通过', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R49 ARCH-05 反例：SQL 侧 related 经中间模块导入 Vault 并沿 SQL 侧传播', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-sql-vault-bridge.mjs'), 'export { openVault } from "./vault.mjs";\n');
    await prependTo(root, 'related.mjs', 'import "./qa-sql-vault-bridge.mjs";\n');
  });
  assertArchitectureFailed(result, [
    '[R49 ARCH-05]',
    'related.mjs',
    'SQL storage module depends on Vault implementation through related.mjs -> qa-sql-vault-bridge.mjs -> vault.mjs',
    'api.mjs',
    'SQL storage module depends on Vault implementation through api.mjs -> sql-journal.mjs -> related.mjs -> qa-sql-vault-bridge.mjs -> vault.mjs'
  ], { forbidden: ['[R48 ARCH-04]', '[R51 ARCH-07]'] });
});

test('R49 ARCH-05 反例：vault 经中间模块反向导入 SQL 侧 related', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-vault-sql-bridge.mjs'), 'export { listRelatedRecords } from "./related.mjs";\n');
    await prependTo(root, 'vault.mjs', 'import "./qa-vault-sql-bridge.mjs";\n');
  });
  assertArchitectureFailed(result, [
    '[R49 ARCH-05]',
    'vault.mjs',
    'Vault implementation depends on SQL storage module through vault.mjs -> qa-vault-sql-bridge.mjs -> related.mjs'
  ], { forbidden: ['[R48 ARCH-04]', '[R51 ARCH-07]'] });
});

test('R50 ARCH-06 正例：产品公开入口不依赖测试时通过', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R50 ARCH-06 反例：产品 vault.mjs 再导出测试工具并跳过 Worker/迁移加载', async t => {
  const result = await syntheticCopy(t, root => prependTo(
    root,
    'vault.mjs',
    'export { test as qaTestHelper } from "./tests/search.test.mjs";\n'
  ));
  assertArchitectureFailed(result, [
    '[R50 ARCH-06]',
    'vault.mjs',
    'line 1',
    'product module imports test file tests/search.test.mjs (vault.mjs -> tests/search.test.mjs)',
    'R50: skipped Worker build and migration loading'
  ], { forbidden: ['Worker build failed', '[R43]'] });
});

test('R50 ARCH-06 反例：migrations 依赖测试时哨兵测试模块不会被执行', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = path.join(root, 'tests', 'qa-executed-sentinel.txt');
    await prependTo(root, 'tests/search.test.mjs', [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(sentinel)}, "TEST_MODULE_EXECUTED");`,
      ''
    ].join('\n'));
    await prependTo(root, 'migrations.mjs', 'import "./tests/search.test.mjs";\n');
  });
  assertArchitectureFailed(result, [
    '[R50 ARCH-06]',
    'migrations.mjs',
    'product module imports test file tests/search.test.mjs (migrations.mjs -> tests/search.test.mjs)',
    'R50: skipped Worker build and migration loading'
  ], { forbidden: ['TEST_MODULE_EXECUTED'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('R51 ARCH-07 正例：新增无环菱形产品模块依赖时通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-dag-a.mjs'), 'import { qaB } from "./qa-dag-b.mjs";\nimport { qaC } from "./qa-dag-c.mjs";\nexport const qaA = qaB + qaC;\n');
    await writeText(path.join(root, 'qa-dag-b.mjs'), 'import { qaD } from "./qa-dag-d.mjs";\nexport const qaB = "b" + qaD;\n');
    await writeText(path.join(root, 'qa-dag-c.mjs'), 'import { qaD } from "./qa-dag-d.mjs";\nexport const qaC = "c" + qaD;\n');
    await writeText(path.join(root, 'qa-dag-d.mjs'), 'export const qaD = "d";\n');
  });
  assertPassed(result);
});

test('R51 ARCH-07 反例：四模块经再导出与模板动态导入形成完整环路', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-ring-a.mjs'), 'import { qaB } from "./qa-ring-b.mjs";\nexport const qaA = qaB;\n');
    await writeText(path.join(root, 'qa-ring-b.mjs'), 'export { qaC as qaB } from "./qa-ring-c.mjs";\n');
    await writeText(path.join(root, 'qa-ring-c.mjs'), 'import { qaD } from "./qa-ring-d.mjs";\nexport const qaC = qaD;\n');
    await writeText(path.join(root, 'qa-ring-d.mjs'), 'import { qaA } from "./qa-ring-a.mjs";\nexport const qaD = qaA;\nexport const qaLoadRingA = () => import(`./qa-ring${"-a"}.mjs`);\n');
  });
  assertArchitectureFailed(result, [
    '[R51 ARCH-07]',
    'qa-ring-a.mjs',
    'circular product dependency: qa-ring-a.mjs -> qa-ring-b.mjs -> qa-ring-c.mjs -> qa-ring-d.mjs -> qa-ring-a.mjs'
  ], { forbidden: ['[R43]', '[R52'] });
});

test('R52 ARCH-08 正例：新增客户端模块登记浏览器资源后通过并由 Worker 提供', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'qa-extra.js'), 'export const qaExtra = "qa-extra";\n');
    await replaceIn(root, 'scripts/browser-assets.mjs',
      '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" })\n]);',
      [
        '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" }),',
        '  Object.freeze({ url: "/qa-extra.js", file: "qa-extra.js", type: "application/javascript" })',
        ']);'
      ].join('\n'));
    await replaceIn(root, 'client/app.js',
      'import {openDraftStore} from "./drafts.js";',
      'import {openDraftStore} from "./drafts.js";\nimport {qaExtra} from "./qa-extra.js";\nvoid qaExtra;');
  });
  assertPassed(result);
});

test('R52 ARCH-08 反例：客户端动态导入磁盘存在但未登记的模块保留 R43 原因并附 R52 标签', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'qa-lazy.js'), 'export const qaLazy = "lazy";\n');
    await appendTo(root, 'client/app.js', '\nexport const qaLoadLazy = () => import("./qa-lazy.js");\n');
  });
  assertArchitectureFailed(result, [
    '[R43] [R52 ARCH-08]',
    'client/app.js',
    'client/qa-lazy.js',
    '/qa-lazy.js',
    'resolves to client/qa-lazy.js on disk',
    'is not in scripts/browser-assets.mjs, so the Worker will return 404'
  ], { forbidden: ['[R45 ARCH-01]', 'Worker build failed'] });
});

test('ARCH-00 正例：未引用产品模块导入 node: 与裸写内置模块均明确分类通过', async t => {
  const result = await syntheticCopy(t, root => writeText(path.join(root, 'qa-builtins-probe.mjs'), [
    'import path from "node:path";',
    'import { readFile } from "fs/promises";',
    'export const qaBuiltinProbe = [path.sep, typeof readFile];',
    ''
  ].join('\n')));
  assertPassed(result);
});

test('ARCH-00 反例：未声明作用域包、裸 test 与非产品文件均拒绝而非静默通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-scope-probe.mjs'), 'import "@qa-scope/unknown-pkg/sub";\n');
    await writeText(path.join(root, 'qa-bare-test-probe.mjs'), 'import "node:test";\nimport "test";\n');
    await writeText(path.join(root, 'qa-nonproduct-probe.mjs'), 'import "./package.json";\n');
  });
  const output = outputOf(result);
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'qa-scope-probe.mjs',
    'unknown dependency "@qa-scope/unknown-pkg/sub"',
    'qa-bare-test-probe.mjs',
    'unknown dependency "test"',
    'qa-nonproduct-probe.mjs',
    'resolves to non-product file package.json'
  ]);
  assert.ok(!output.includes('unknown dependency "node:test"'), `node:test 是内置模块，不应报未知依赖：\n${output}`);
});

test('ARCH-00 反例：模板含变量而无法静态解析的动态导入拒绝', async t => {
  const result = await syntheticCopy(t, root => writeText(path.join(root, 'client', 'qa-dynamic-var.js'), [
    'export function qaLoadByName(name) {',
    '  return import(`./${name}.js`);',
    '}',
    ''
  ].join('\n')));
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'client/qa-dynamic-var.js',
    'dynamic import cannot be statically resolved'
  ], { forbidden: ['[R45 ARCH-01]', '[R43]', '[R52'] });
});

test('ARCH-00 反例：local 使用 journal:assets 或 api 使用 dist 生成物均拒绝', async t => {
  const result = await syntheticCopy(t, async root => {
    await prependTo(root, 'local.mjs', 'import "journal:assets";\n');
    await prependTo(root, 'api.mjs', 'import "./dist/server/index.js";\n');
  });
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'local.mjs',
    'virtual module "journal:assets" is only provided by the Worker build',
    'api.mjs',
    'generated Worker artifact "dist/server/index.js" may only be imported by local.mjs'
  ]);
});

async function addExecutionSentinel(root) {
  const sentinel = path.join(root, 'tests', 'qa-o4-executed-sentinel.txt');
  await prependTo(root, 'tests/search.test.mjs', [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(sentinel)}, "TEST_MODULE_EXECUTED");`,
    ''
  ].join('\n'));
  return sentinel;
}

test('O4 复验：migrations 经带查询串与片段的文件 URL 导入测试按 R50 拒绝且不执行', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    const target = path.join(root, 'tests', 'search.test.mjs');
    const specifier = pathToFileURL(target).href + '?qa=1#probe';
    await prependTo(root, 'migrations.mjs', `import ${JSON.stringify(specifier)};\n`);
  });
  assertArchitectureFailed(result, [
    '[R50 ARCH-06]',
    'migrations.mjs',
    'line 1',
    'product module imports test file tests/search.test.mjs (migrations.mjs -> tests/search.test.mjs)',
    'R50: skipped Worker build and migration loading'
  ], { forbidden: ['TEST_MODULE_EXECUTED'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('O4 复验：百分号编码的测试路径（含查询串与片段）按 R50 拒绝且不执行', async t => {
  for (const encodedSpecifier of [
    './tests/%73earch.test.mjs?qa=1#probe',
    './%74ests/search.test.mjs#fragment'
  ]) {
    let sentinel = '';
    const result = await syntheticCopy(t, async root => {
      sentinel = await addExecutionSentinel(root);
      await prependTo(root, 'migrations.mjs', `import ${JSON.stringify(encodedSpecifier)};\n`);
    });
    assertArchitectureFailed(result, [
      '[R50 ARCH-06]',
      'migrations.mjs',
      'product module imports test file tests/search.test.mjs (migrations.mjs -> tests/search.test.mjs)',
      'R50: skipped Worker build and migration loading'
    ], { forbidden: ['TEST_MODULE_EXECUTED'] });
    await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
  }
});

test('O4 复验：绝对路径指向测试模块按 R50 拒绝且不执行', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    const absoluteTestPath = path.join(root, 'tests', 'search.test.mjs');
    await prependTo(root, 'migrations.mjs', `import ${JSON.stringify(absoluteTestPath)};\n`);
  });
  assertArchitectureFailed(result, [
    '[R50 ARCH-06]',
    'migrations.mjs',
    'product module imports test file tests/search.test.mjs (migrations.mjs -> tests/search.test.mjs)',
    'R50: skipped Worker build and migration loading'
  ], { forbidden: ['TEST_MODULE_EXECUTED'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('O4 复验：Worker 链经文件 URL 导入测试按 R50 跳过构建且不执行', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    const specifier = pathToFileURL(path.join(root, 'tests', 'search.test.mjs')).href + '?worker=1';
    await prependTo(root, 'api.mjs', `import ${JSON.stringify(specifier)};\n`);
  });
  assertArchitectureFailed(result, [
    '[R50 ARCH-06]',
    'api.mjs',
    'product module imports test file tests/search.test.mjs (api.mjs -> tests/search.test.mjs)',
    'R50: skipped Worker build and migration loading'
  ], { forbidden: ['TEST_MODULE_EXECUTED', 'Worker build failed', '[R43]'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('O4 复验：不可静态解析的动态导入报 ARCH-00 并跳过迁移加载且不执行测试', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    await prependTo(root, 'migrations.mjs', [
      'const qaDynamicTarget = "./tests/search.test.mjs";',
      'await import(qaDynamicTarget);',
      ''
    ].join('\n'));
  });
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'migrations.mjs',
    'line 2',
    'dynamic import cannot be statically resolved',
    'skipped migration loading until dependencies can be classified'
  ], { forbidden: ['TEST_MODULE_EXECUTED', '[R50 ARCH-06]'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('O4 复验：中间产品模块含不可静态解析动态导入时跳过迁移加载且不执行测试', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    await writeText(path.join(root, 'qa-migrate-helper.mjs'), [
      'const qaDynamicTarget = "./tests/search.test.mjs";',
      'await import(qaDynamicTarget);',
      ''
    ].join('\n'));
    await prependTo(root, 'migrations.mjs', 'import "./qa-migrate-helper.mjs";\n');
  });
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'qa-migrate-helper.mjs',
    'line 2',
    'dynamic import cannot be statically resolved',
    'skipped migration loading until dependencies can be classified'
  ], { forbidden: ['TEST_MODULE_EXECUTED', '[R50 ARCH-06]'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('O4 复验：Worker 链不可静态解析的动态导入仍拒绝且构建验证不执行测试', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    await prependTo(root, 'api.mjs', [
      'const qaDynamicTarget = "./tests/search.test.mjs";',
      'export const qaLoadDynamicTarget = () => import(qaDynamicTarget);',
      ''
    ].join('\n'));
  });
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'api.mjs',
    'line 2',
    'dynamic import cannot be statically resolved'
  ], { forbidden: ['TEST_MODULE_EXECUTED'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});

test('O4 复验：合法产品的查询串、片段与百分号编码相对依赖通过且不跳过迁移检查', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'qa-query-target.mjs'), 'export const qaQueryTarget = "ok";\n');
    await writeText(path.join(root, 'qa-encoded-probe.mjs'), [
      'import { qaQueryTarget } from "./qa-query-%74arget.mjs?qa=1#frag";',
      'export const qaEncodedEcho = qaQueryTarget;',
      ''
    ].join('\n'));
  });
  assertPassed(result);
  const output = outputOf(result);
  assert.ok(!output.includes('skipped migration loading'), `合法产品依赖不应跳过迁移检查：\n${output}`);
});

test('O4 复验：文件 URL 指向非测试产品模块仍按 ARCH-00 拒绝并跳过迁移加载', async t => {
  let sentinel = '';
  const result = await syntheticCopy(t, async root => {
    sentinel = await addExecutionSentinel(root);
    const specifier = pathToFileURL(path.join(root, 'search.mjs')).href;
    await writeText(path.join(root, 'qa-file-url-product.mjs'), `import ${JSON.stringify(specifier)};\n`);
  });
  assertArchitectureFailed(result, [
    '[R45-R52 ARCH-00]',
    'qa-file-url-product.mjs',
    'unknown dependency "file:///',
    'is not a Node built-in, declared external package',
    'skipped migration loading until dependencies can be classified'
  ], { forbidden: ['TEST_MODULE_EXECUTED'] });
  await assert.rejects(access(sentinel), error => error.code === 'ENOENT');
});
