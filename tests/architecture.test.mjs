import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIRS = Object.freeze(['client', 'scripts', 'drizzle']);
const REAL_SERVER_SCRIPTS = Object.freeze([
  'private-https.mjs',
  'serve-live-check.mjs',
  'vault-server-check.mjs'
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

// Mirror the QA copy: only node_modules/globals is copied, so declared packages
// such as yaml are absent from disk. Architecture classification must not depend
// on a complete node_modules tree.
async function syntheticCopy(t, mutate) {
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-architecture-'));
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

function assertFailed(result, fragments) {
  const output = outputOf(result);
  assert.notEqual(result.code, 0, `预期检查失败，但退出码为 0。stdout=${result.stdout}\nstderr=${result.stderr}`);
  for (const fragment of fragments) {
    assert.ok(output.includes(fragment), `预期输出包含 ${fragment}，实际：\n${output}`);
  }
}

function assertPassed(result) {
  assert.equal(result.code, 0, `预期检查通过，实际退出码 ${result.code}。stdout=${result.stdout}\nstderr=${result.stderr}`);
}

test('R45 ARCH-01 正例：客户端嵌套模块只依赖 client 内模块并通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await mkdir(path.join(root, 'client', 'nested'), { recursive: true });
    await writeText(path.join(root, 'client', 'nested', 'leaf.js'), 'export const leafToken = "leaf";\n');
    await writeText(path.join(root, 'client', 'nested', 'branch.js'), [
      'import { leafToken } from "./leaf.js";',
      'export const branchToken = leafToken + "-branch";',
      ''
    ].join('\n'));
  });
  assertPassed(result);
});

test('R45 ARCH-01 反例：客户端经中间模块间接再导出服务端模块', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'bridge.js'), [
      'export { handleApi } from "../api.mjs";',
      'export const bridgeMarker = 1;',
      ''
    ].join('\n'));
    await replaceIn(root, 'client/app.js',
      'import {openDraftStore} from "./drafts.js";',
      'import {openDraftStore} from "./drafts.js";\nimport {bridgeMarker} from "./bridge.js";\nvoid bridgeMarker;');
  });
  assertFailed(result, [
    '[R45 ARCH-01]',
    'client/bridge.js',
    'client/app.js -> client/bridge.js -> api.mjs',
    '../api.mjs',
    '推荐入口'
  ]);
});

test('R45 ARCH-01 反例：未被引用的子目录客户端模块导入服务端', async t => {
  const result = await syntheticCopy(t, async root => {
    await mkdir(path.join(root, 'client', 'unused', 'deep'), { recursive: true });
    await writeText(path.join(root, 'client', 'unused', 'deep', 'leak.js'), 'import "../../../api.mjs";\n');
  });
  assertFailed(result, [
    '[R45 ARCH-01]',
    'client/unused/deep/leak.js',
    'api.mjs',
    '推荐入口'
  ]);
});

test('R45 ARCH-01 反例：可静态解析的动态导入服务端模块', async t => {
  const result = await syntheticCopy(t, root => writeText(path.join(root, 'client', 'lazy.js'),
    'export const loadApi = () => import("../api.mjs");\n'));
  assertFailed(result, [
    '[R45 ARCH-01]',
    'client/lazy.js',
    'api.mjs',
    '推荐入口'
  ]);
});

test('R46 ARCH-02 正例：现有 images/search 不依赖存储并接收调用方数据', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R46 ARCH-02 反例：search 引入 sql-journal 或 images 引入 api', async t => {
  const searchResult = await syntheticCopy(t, root => prependTo(root, 'search.mjs', 'import "./sql-journal.mjs";\n'));
  assertFailed(searchResult, [
    '[R46 ARCH-02]',
    'search.mjs',
    'search.mjs -> sql-journal.mjs',
    '推荐入口'
  ]);
  const imagesResult = await syntheticCopy(t, root => prependTo(root, 'images.mjs', 'import "./api.mjs";\n'));
  assertFailed(imagesResult, [
    '[R46 ARCH-02]',
    'images.mjs',
    'images.mjs -> api.mjs',
    '推荐入口'
  ]);
});

test('R47 ARCH-03 正例：现有 Worker 链使用 journal:assets 且无 Node 模块', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R47 ARCH-03 反例：Worker 经中间文件及动态导入引入 node: 与裸内置', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'worker-helper.mjs'), [
      'import "node:fs";',
      'export const loadFs = () => import("fs/promises");',
      'export const helperToken = 1;',
      ''
    ].join('\n'));
    await replaceIn(root, 'worker.mjs',
      'import {handleApi} from "./api.mjs";',
      'import {handleApi} from "./api.mjs";\nimport {helperToken} from "./worker-helper.mjs";\nvoid helperToken;');
  });
  assertFailed(result, [
    '[R47 ARCH-03]',
    'worker-helper.mjs',
    'worker.mjs -> worker-helper.mjs -> node:fs',
    'worker.mjs -> worker-helper.mjs -> fs/promises',
    '推荐入口'
  ]);
});

test('R48 ARCH-04 正例：vault-format 允许既有 node:crypto 与 yaml', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R48 ARCH-04 反例：vault-format 反向导入 vault.mjs', async t => {
  const result = await syntheticCopy(t, root => prependTo(root, 'vault-format.mjs', 'import "./vault.mjs";\n'));
  assertFailed(result, [
    '[R48 ARCH-04]',
    'vault-format.mjs',
    'vault-format.mjs -> vault.mjs',
    '推荐入口'
  ]);
});

test('R49 ARCH-05 正例：api SQL 回退与 Vault 注入并存且 local 组合根可导入两侧', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R49 ARCH-05 反例：SQL 侧导入 Vault 或 Vault 导入 SQL 侧', async t => {
  const sqlToVault = await syntheticCopy(t, root => prependTo(root, 'api.mjs', 'import "./vault.mjs";\n'));
  assertFailed(sqlToVault, [
    '[R49 ARCH-05]',
    'api.mjs',
    'api.mjs -> vault.mjs',
    '推荐入口'
  ]);
  const vaultToSql = await syntheticCopy(t, root => prependTo(root, 'vault.mjs', 'import "./sql-journal.mjs";\n'));
  assertFailed(vaultToSql, [
    '[R49 ARCH-05]',
    'vault.mjs',
    'vault.mjs -> sql-journal.mjs',
    '推荐入口'
  ]);
});

test('R50 ARCH-06 正例：测试调用产品入口，产品不依赖 tests', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R50 ARCH-06 反例：产品再导出 tests 下的工具', async t => {
  const result = await syntheticCopy(t, root => prependTo(
    root,
    'search.mjs',
    'export { test as helperTest } from "./tests/search.test.mjs";\n'
  ));
  assertFailed(result, [
    '[R50 ARCH-06]',
    'search.mjs',
    'tests/search.test.mjs',
    '推荐入口'
  ]);
});

test('R51 ARCH-07 正例：现有产品依赖图无循环', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R51 ARCH-07 反例：三个产品模块形成环路并报告完整路径', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'cycle-a.mjs'), [
      'import { b } from "./cycle-b.mjs";',
      'export const a = b;',
      ''
    ].join('\n'));
    await writeText(path.join(root, 'cycle-b.mjs'), [
      'import { c } from "./cycle-c.mjs";',
      'export const b = c;',
      ''
    ].join('\n'));
    await writeText(path.join(root, 'cycle-c.mjs'), [
      'import { a } from "./cycle-a.mjs";',
      'export const c = a;',
      ''
    ].join('\n'));
  });
  assertFailed(result, [
    '[R51 ARCH-07]',
    'cycle-a.mjs',
    'cycle-a.mjs -> cycle-b.mjs -> cycle-c.mjs -> cycle-a.mjs',
    '推荐入口'
  ]);
});

test('R52 ARCH-08 正例：当前浏览器依赖存在且由 Worker 提供', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R52 ARCH-08 反例：复用 R43 原检查并保留原错误信息', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'extra-module.js'), 'export const extraModule = 1;\n');
    await prependTo(root, 'client/app.js', 'import "./extra-module.js";\n');
  });
  assertFailed(result, [
    '[R43]',
    '[R52 ARCH-08]',
    'client/app.js',
    '/extra-module.js',
    'client/extra-module.js',
    'scripts/browser-assets.mjs',
    'resolves to client/extra-module.js on disk',
    '推荐入口'
  ]);
});

test('R50 拦截测试依赖后不会通过 Worker 或迁移清单加载测试', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'tests', 'marker.test.mjs'), 'throw new Error("TEST_MODULE_EXECUTED");\n');
    await prependTo(root, 'worker.mjs', 'import "./tests/marker.test.mjs";\n');
    await prependTo(root, 'migrations.mjs', 'import "./tests/marker.test.mjs";\n');
  });
  assertFailed(result, ['[R50 ARCH-06]', 'marker.test.mjs', 'skipped Worker build']);
  assert.ok(!outputOf(result).includes('TEST_MODULE_EXECUTED'));
});

for (const mode of ['file URL', 'encoded', 'dynamic']) {
  test('迁移检查不执行未获允许的模块 ' + mode, async t => {
    const result = await syntheticCopy(t, async root => {
      const target = path.join(root, 'tests', 'search.test.mjs');
      await writeText(target, 'throw new Error("UNEXPECTED_MIGRATION_IMPORT");\n');
      const inputs = {
        'file URL': 'import "' + pathToFileURL(target).href + '?probe";',
        encoded: 'import "./%74ests/search.test.mjs#probe";',
        dynamic: 'const specifier = "./tests/search.test.mjs"; await import(specifier);'
      };
      await prependTo(root, 'migrations.mjs', inputs[mode] + '\n');
    });
    assertFailed(result, mode === 'dynamic'
      ? ['ARCH-00', 'skipped migration loading']
      : ['[R50 ARCH-06]', 'tests/search.test.mjs', 'skipped Worker build']);
    assert.ok(!outputOf(result).includes('UNEXPECTED_MIGRATION_IMPORT'));
  });
}

test('ARCH-00 拒绝未声明的裸 test，允许 node:test 的内置分类', async t => {
  const result = await syntheticCopy(t, root => writeText(
    path.join(root, 'builtin-probe.mjs'), 'import "test";\nimport "node:test";\n'
  ));
  assertFailed(result, ['[R45-R52 ARCH-00]', 'unknown dependency "test"']);
  assert.ok(!outputOf(result).includes('unknown dependency "node:test"'));
});

test('R45 模板中的常量插值仍指向服务端', async t => {
  const result = await syntheticCopy(t, root => writeText(
    path.join(root, 'client', 'interpolated.js'), 'export const load = () => import(`../${"api"}.mjs`);\n'
  ));
  assertFailed(result, ['[R45 ARCH-01]', 'client/interpolated.js -> api.mjs']);
});

test('ARCH-00 外部包按 package.json 声明分类，不依赖副本完整 node_modules', async t => {
  const result = await syntheticCopy(t, root => writeText(
    path.join(root, 'external-probe.mjs'),
    'import { parseDocument } from "yaml";\nexport const probe = parseDocument;\n'
  ));
  assertPassed(result);
});

test('ARCH-00 未声明的未知依赖失败而非静默通过', async t => {
  const result = await syntheticCopy(t, root => writeText(
    path.join(root, 'unknown-probe.mjs'),
    'import "mystery-package";\n'
  ));
  assertFailed(result, [
    '[R45-R52 ARCH-00]',
    'unknown-probe.mjs',
    'unknown dependency "mystery-package"',
    '推荐入口'
  ]);
});

test('ARCH-00 缺失相对依赖与不可静态解析动态导入失败', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'orphan-missing.mjs'), 'import "./missing-target.mjs";\n');
    await writeText(path.join(root, 'client', 'ambiguous-dynamic.js'), 'export const load = name => import(name);\n');
  });
  assertFailed(result, [
    '[R45-R52 ARCH-00]',
    'orphan-missing.mjs',
    'missing-target.mjs',
    'which does not exist',
    'client/ambiguous-dynamic.js',
    'dynamic import cannot be statically resolved',
    '推荐入口'
  ]);
});

test('ARCH-00 journal:assets 与 dist 生成物只在允许的入口使用', async t => {
  const result = await syntheticCopy(t, async root => {
    await prependTo(root, 'vault-format.mjs', 'import "journal:assets";\n');
    await prependTo(root, 'vault.mjs', 'import "./dist/server/index.js";\n');
  });
  assertFailed(result, [
    '[R45-R52 ARCH-00]',
    'vault-format.mjs',
    'journal:assets',
    'vault.mjs',
    'dist/server/index.js',
    'local.mjs',
    '推荐入口'
  ]);
});

test('Worker 构建失败仍报告具体架构错误，且 local 生成物不误报未知', async t => {
  const result = await syntheticCopy(t, async root => {
    await appendTo(root, 'worker.mjs', '\nexport function broken( {\n');
    await prependTo(root, 'search.mjs', 'import "./sql-journal.mjs";\n');
  });
  assertFailed(result, [
    '[R43]',
    'Worker build failed',
    '[R46 ARCH-02]',
    'search.mjs',
    'search.mjs -> sql-journal.mjs',
    '推荐入口'
  ]);
  const output = outputOf(result);
  assert.ok(!output.includes('unknown dependency "./dist/server/index.js"'), `不应把 local 的生成物报成未知依赖：\n${output}`);
  assert.ok(!output.includes('[R45-R52 ARCH-00] local.mjs'), `不应报告 local.mjs 依赖分类错误：\n${output}`);
});

const DRAFTS_ASSET_LINE = '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" })';

test('R63 ARCH-09 正例：编辑状态纯数据与纯本地辅助、注释字符串及局部同名不误报', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'conclusions', 'qa-pure-helper.js'), [
      'export function pureLabel(fetch, document) {',
      '  const window = { localStorage: "local" };',
      '  const probe = { fetch: 1, document: 2, window, navigator: 3 };',
      '  return fetch + document + window.localStorage + probe.fetch + probe.document + probe.navigator;',
      '}',
      ''
    ].join('\n'));
    await replaceIn(root, 'scripts/browser-assets.mjs', DRAFTS_ASSET_LINE, [
      '  Object.freeze({ url: "/conclusions/qa-pure-helper.js", file: "conclusions/qa-pure-helper.js", type: "application/javascript" }),',
      DRAFTS_ASSET_LINE
    ].join('\n'));
    await appendTo(root, 'client/conclusions/editor-state.js', [
      '',
      '// 注释里的 document fetch localStorage window 不是全局访问。',
      'import { pureLabel } from "./qa-pure-helper.js";',
      'export const qaPureText = "document fetch window localStorage indexedDB";',
      'export function qaPureLocals(fetch, document, window, localStorage) {',
      '  const indexedDB = { open: () => 0 };',
      '  const probe = { fetch: 1, document: 2, window: 3, localStorage: 4, navigator: 5 };',
      '  return pureLabel(fetch, document) + window + localStorage + indexedDB.open() +',
      '    probe.fetch + probe.document + probe.window + probe.localStorage + probe.navigator;',
      '}',
      ''
    ].join('\n'));
  });
  assertPassed(result);
  assert.ok(outputOf(result).includes('verify:quick passed'));
});

test('R63 ARCH-09 反例：编辑状态直接访问 DOM、网络和存储全局失败并定位文件', async t => {
  const result = await syntheticCopy(t, root => appendTo(root, 'client/conclusions/editor-state.js', [
    '',
    'export function qaLeakDirect() {',
    '  const title = document.title;',
    '  const response = fetch("/api/qa");',
    '  localStorage.setItem("qa", "1");',
    '  const db = indexedDB;',
    '  const locks = navigator.locks;',
    '  const remote = globalThis.fetch;',
    '  const host = globalThis;',
    '  const width = window.innerWidth;',
    '  return [title, response, localStorage, db, locks, remote, host, width];',
    '}',
    ''
  ].join('\n')));
  assertFailed(result, [
    '[R63 ARCH-09]',
    'client/conclusions/editor-state.js',
    '"document"',
    '"fetch"',
    '"localStorage"',
    '"indexedDB"',
    '"navigator"',
    '"globalThis"',
    '"window"',
    'DOM',
    '网络',
    '存储',
    '推荐入口'
  ]);
  const output = outputOf(result);
  assert.match(output, /line \d+: editor state rules/);
  assert.ok(!output.includes('browser JavaScript failed to compile'), `不应是语法或构建错误：\n${output}`);
});

test('R63 ARCH-09 反例：编辑状态经本地模块访问存储全局时报告完整依赖链', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'conclusions', 'qa-storage-helper.js'), [
      'export function readStored(key) {',
      '  return sessionStorage.getItem(key);',
      '}',
      ''
    ].join('\n'));
    await replaceIn(root, 'scripts/browser-assets.mjs', DRAFTS_ASSET_LINE, [
      '  Object.freeze({ url: "/conclusions/qa-storage-helper.js", file: "conclusions/qa-storage-helper.js", type: "application/javascript" }),',
      DRAFTS_ASSET_LINE
    ].join('\n'));
    await appendTo(root, 'client/conclusions/editor-state.js', [
      '',
      'import { readStored } from "./qa-storage-helper.js";',
      'export const qaReadStored = readStored;',
      ''
    ].join('\n'));
  });
  assertFailed(result, [
    '[R63 ARCH-09]',
    'client/conclusions/qa-storage-helper.js',
    'line 2',
    '"sessionStorage"',
    'client/conclusions/editor-state.js -> client/conclusions/qa-storage-helper.js: sessionStorage',
    '推荐入口'
  ]);
  const output = outputOf(result);
  assert.ok(!output.includes('[R43]'), `已登记本地辅助模块不应触发交付资源错误：\n${output}`);
});

test('R63 ARCH-09 反例：编辑状态直接或经本地模块反向依赖视图与页面失败', async t => {
  const directView = await syntheticCopy(t, root => appendTo(root, 'client/conclusions/editor-state.js', [
    '',
    'import { createConclusionEditorView } from "./editor-view.js";',
    'export const qaViewBridge = createConclusionEditorView;',
    ''
  ].join('\n')));
  assertFailed(directView, [
    '[R63 ARCH-09]',
    'client/conclusions/editor-state.js',
    'reverse-depend',
    'client/conclusions/editor-state.js -> client/conclusions/editor-view.js',
    '推荐入口'
  ]);

  const indirectView = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'client', 'conclusions', 'qa-view-helper.js'),
      'export { createConclusionEditorView } from "./editor-view.js";\n');
    await replaceIn(root, 'scripts/browser-assets.mjs', DRAFTS_ASSET_LINE, [
      '  Object.freeze({ url: "/conclusions/qa-view-helper.js", file: "conclusions/qa-view-helper.js", type: "application/javascript" }),',
      DRAFTS_ASSET_LINE
    ].join('\n'));
    await appendTo(root, 'client/conclusions/editor-state.js', [
      '',
      'import { createConclusionEditorView } from "./qa-view-helper.js";',
      'export const qaViewBridge = createConclusionEditorView;',
      ''
    ].join('\n'));
  });
  assertFailed(indirectView, [
    '[R63 ARCH-09]',
    'client/conclusions/editor-state.js',
    'reverse-depend',
    'client/conclusions/editor-state.js -> client/conclusions/qa-view-helper.js -> client/conclusions/editor-view.js',
    '推荐入口'
  ]);

  const pageDependency = await syntheticCopy(t, root => appendTo(root, 'client/conclusions/editor-state.js', [
    '',
    'import "../app.js";',
    ''
  ].join('\n')));
  assertFailed(pageDependency, [
    '[R63 ARCH-09]',
    'client/conclusions/editor-state.js',
    'reverse-depend',
    'client/conclusions/editor-state.js -> client/app.js',
    '推荐入口'
  ]);
});

test('R63 ARCH-09 R69 编辑状态模块改名并同步资源后，失效的检查入口必须报错', async t => {
  const result = await syntheticCopy(t, async root => {
    const dir = path.join(root, 'client', 'conclusions');
    await rename(path.join(dir, 'editor-state.js'), path.join(dir, 'renamed-state.js'));
    for (const relative of ['client/app.js', 'client/conclusions/save-conclusion.js', 'scripts/browser-assets.mjs']) {
      const file = path.join(root, relative);
      const source = await readText(file);
      await writeText(file, source.replaceAll('editor-state.js', 'renamed-state.js'));
    }
  });
  assertFailed(result, ['[R63 ARCH-09]', 'client/conclusions/editor-state.js', 'missing', 'EDITOR_STATE_MODULE', '推荐入口']);
  assert.doesNotMatch(outputOf(result), /\[R43\]|\[ARCH-00\]/);
});
