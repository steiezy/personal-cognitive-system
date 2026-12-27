import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Orca 003 Q01 独立用例：通过临时副本验证快速检查的正例、反例与边界，
// 不启动用户服务，不读写真实 Vault 或数据目录。
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'eslint.config.js',
  'build.mjs',
  'migrations.mjs',
  'local.mjs',
  'worker.mjs',
  'api.mjs',
  'images.mjs',
  'related.mjs',
  'search.mjs',
  'sql-journal.mjs',
  'vault.mjs',
  'vault-format.mjs',
  'archive.mjs',
  'archive-classify.mjs',
  'archive-links.mjs',
  'archive-policy.mjs',
  'archive-extract.mjs',
  'archive-fetch.mjs',
  'archive-store.mjs',
  'archive-video.mjs',
  'archive-platform.mjs',
  'archive-platform-adapter.mjs',
  'archive-network-proxy.mjs'
]);
const SOURCE_DIRS = Object.freeze(['client', 'scripts', 'drizzle']);
const REAL_SERVER_SCRIPTS = Object.freeze([
  'private-https.mjs',
  'serve-live-check.mjs',
  'vault-server-check.mjs'
]);

function isolatedEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:JOURNAL_|SHIJI_)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

function safeCopy(name) {
  return !name.startsWith('.') && name !== 'node_modules' && name !== 'data' && name !== 'dist';
}

async function copySafeTree(source, destination) {
  await cp(source, destination, { recursive: true, filter: sourcePath => safeCopy(path.basename(sourcePath)) });
}

async function copyTestFixtures(root) {
  const sourceTests = path.join(projectRoot, 'tests');
  const targetTests = path.join(root, 'tests');
  await mkdir(targetTests, { recursive: true });
  for (const entry of await readdir(sourceTests, { withFileTypes: true })) {
    if (!entry.isFile() || !safeCopy(entry.name)) continue;
    const needed = entry.name === 'package.json' || entry.name.endsWith('.test.mjs') ||
      entry.name.endsWith('.cjs') || REAL_SERVER_SCRIPTS.includes(entry.name);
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

async function syntheticCopy(t, mutate) {
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-qa-quality-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const file of ROOT_FILES) {
    await copyFile(path.join(projectRoot, file), path.join(root, file));
  }
  for (const dir of SOURCE_DIRS) {
    await copySafeTree(path.join(projectRoot, dir), path.join(root, dir));
  }
  await copyTestFixtures(root);
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await copySafeTree(path.join(projectRoot, 'node_modules', 'globals'), path.join(root, 'node_modules', 'globals'));
  if (mutate) await mutate(root);
  return runVerify(root);
}

function assertFailed(result, fragments) {
  const output = result.stdout + '\n' + result.stderr;
  assert.notEqual(result.code, 0, `预期检查失败，但退出码为 0。stdout=${result.stdout}\nstderr=${result.stderr}`);
  for (const fragment of fragments) {
    assert.ok(output.includes(fragment), `预期输出包含 ${fragment}，实际：\n${output}`);
  }
}

function assertPassed(result) {
  assert.equal(result.code, 0, `预期检查通过，实际退出码 ${result.code}。stdout=${result.stdout}\nstderr=${result.stderr}`);
}

test('R42 QA：Node ESM 误用浏览器全局失败', async t => {
  const result = await syntheticCopy(t, root => appendTo(root, 'vault.mjs', '\nwindow.localStorage.getItem("x");\n'));
  assertFailed(result, ['[R42]', 'vault.mjs', 'no-undef', '推荐入口']);
});

test('R42 QA：Worker 误用 document 全局失败', async t => {
  const result = await syntheticCopy(t, root => appendTo(root, 'worker.mjs', '\ndocument.title;\n'));
  assertFailed(result, ['[R42]', 'worker.mjs', 'no-undef', 'document', '推荐入口']);
});

test('R42 QA：测试 CJS 合法全局通过，未定义标识符失败', async t => {
  const valid = await syntheticCopy(t, root => appendTo(root, 'tests/browser.cjs',
    '\nmodule.exports = [typeof require, typeof module, __dirname, __filename, typeof Buffer];\n'));
  assertPassed(valid);
  const invalid = await syntheticCopy(t, root => appendTo(root, 'tests/browser.cjs', '\nmissingQaCjsGlobal();\n'));
  assertFailed(invalid, ['[R42]', 'tests/browser.cjs', 'no-undef', 'missingQaCjsGlobal', '推荐入口']);
});

test('R42 QA：浏览器脚本误用 CommonJS require 失败', async t => {
  const result = await syntheticCopy(t, root => appendTo(root, 'client/app.js', '\nrequire("node:fs");\n'));
  assertFailed(result, ['[R42]', 'client/app.js', 'no-undef', 'require', '推荐入口']);
});

test('R43 QA：新增两级嵌套子目录模块并登记后通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await mkdir(path.join(root, 'client', 'features'), { recursive: true });
    await writeText(path.join(root, 'client', 'features', 'leaf.js'), 'export const leafToken = "leaf-qa";\n');
    await writeText(path.join(root, 'client', 'features', 'branch.js'), [
      'import { leafToken } from "./leaf.js";',
      'export const branchToken = "branch:" + leafToken;',
      ''
    ].join('\n'));
    await replaceIn(root, 'scripts/browser-assets.mjs',
      '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" })\n]);',
      [
        '  Object.freeze({ url: "/drafts.js", file: "drafts.js", type: "application/javascript" }),',
        '  Object.freeze({ url: "/features/branch.js", file: "features/branch.js", type: "application/javascript" }),',
        '  Object.freeze({ url: "/features/leaf.js", file: "features/leaf.js", type: "application/javascript" })',
        ']);'
      ].join('\n'));
    await replaceIn(root, 'client/app.js',
      'import {openDraftStore} from "./drafts.js";',
      'import {openDraftStore} from "./drafts.js";\nimport {branchToken} from "./features/branch.js";\nvoid branchToken;');
  });
  assertPassed(result);
});

test('R43 QA：首页样式引用不存在的文件失败', async t => {
  const result = await syntheticCopy(t, root => replaceIn(root, 'client/index.html',
    '<link rel="stylesheet" href="/style.css">',
    '<link rel="stylesheet" href="/qa-missing-style.css">'));
  assertFailed(result, ['[R43]', 'client/index.html', '/qa-missing-style.css', '推荐入口']);
});

test('R43 QA：首页未加引号的合法属性引用不存在脚本也失败', async t => {
  const result = await syntheticCopy(t, root => replaceIn(root, 'client/index.html',
    '<script type="module" src="/app.js"></script>',
    '<script type="module" src=/qa-missing-entry.js></script>'));
  assertFailed(result, ['[R43]', 'client/index.html', '/qa-missing-entry.js', '推荐入口']);
});

test('R43 QA：浏览器依赖落到 client 目录之外失败', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'shared-outside.js'), 'export const outsideProbe = 1;\n');
    await replaceIn(root, 'client/app.js',
      'import {openDraftStore} from "./drafts.js";',
      'import {openDraftStore} from "./drafts.js";\nimport {outsideProbe} from "../shared-outside.js";\nvoid outsideProbe;');
  });
  assertFailed(result, ['[R43]', 'outside client', '推荐入口']);
});

test('R43 QA：Worker 入口语法错误导致快速检查失败', async t => {
  const result = await syntheticCopy(t, root => appendTo(root, 'worker.mjs', '\nexport function broken( {\n'));
  assertFailed(result, ['[R43]', 'Worker build failed', '推荐入口']);
});

test('R44 QA：新增迁移、API 用例与浏览器用例正确登记后通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeText(path.join(root, 'drizzle', '0004_qa_probe.sql'), 'SELECT 1;\n');
    const journalFile = path.join(root, 'drizzle', 'meta', '_journal.json');
    const journal = JSON.parse(await readText(journalFile));
    journal.entries.push({ idx: 4, version: '6', when: 1795910400000, tag: '0004_qa_probe', breakpoints: true });
    await writeText(journalFile, JSON.stringify(journal, null, 2) + '\n');
    await replaceIn(root, 'migrations.mjs',
      '  "0003_course_chapters.sql"\n]);',
      '  "0003_course_chapters.sql",\n  "0004_qa_probe.sql"\n]);');
    await writeText(path.join(root, 'tests', 'qa-probe.test.mjs'), 'import { test } from "node:test";\ntest("qa probe", () => {});\n');
    await writeText(path.join(root, 'tests', 'qa-probe.browser.cjs'), 'module.exports = {};\n');
    const packageFile = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readText(packageFile));
    packageJson.scripts['test:api'] += ' qa-probe.test.mjs';
    packageJson.scripts['test:browser'] += ' qa-probe.browser.cjs';
    await writeText(packageFile, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertPassed(result);
});

test('R44 QA：_journal.json 顺序颠倒失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const journalFile = path.join(root, 'drizzle', 'meta', '_journal.json');
    const journal = JSON.parse(await readText(journalFile));
    [journal.entries[1], journal.entries[2]] = [journal.entries[2], journal.entries[1]];
    journal.entries.forEach((entry, index) => { entry.idx = index; });
    await writeText(journalFile, JSON.stringify(journal, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'drizzle/meta/_journal.json', 'journal order', '推荐入口']);
});

test('R44 QA：迁移编号跳号失败', async t => {
  const result = await syntheticCopy(t, root => writeText(path.join(root, 'drizzle', '0005_gap.sql'), 'SELECT 1;\n'));
  assertFailed(result, ['[R44]', 'not contiguous', '0005_gap.sql', '推荐入口']);
});

test('R44 QA：套件遗漏已存在的 quality.test.mjs 失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const packageFile = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readText(packageFile));
    packageJson.scripts['test:api'] = packageJson.scripts['test:api'].replace(' quality.test.mjs', '');
    await writeText(packageFile, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'quality.test.mjs', 'test:api', '推荐入口']);
});

test('R44 QA：local.mjs 保留导入但实际使用另一份乱序迁移清单时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    await replaceIn(root, 'local.mjs',
      'const here = path.dirname(fileURLToPath(import.meta.url));',
      [
        'const here = path.dirname(fileURLToPath(import.meta.url));',
        'const actualMigrations = ["0003_course_chapters.sql", "0000_journal.sql", "0001_related_records.sql", "0002_continue_record.sql"];',
        'void migrations;'
      ].join('\n'));
    await replaceIn(root, 'local.mjs',
      'for (const [index, filename] of migrations.entries()) {',
      'for (const [index, filename] of actualMigrations.entries()) {');
  });
  assertFailed(result, ['[R44]', 'local.mjs', '推荐入口']);
});

test('R44 QA：tests/package.json 的 test 脚本遗漏浏览器套件时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const packageFile = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readText(packageFile));
    packageJson.scripts.test = 'npm run test:api';
    await writeText(packageFile, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'tests/package.json', '推荐入口']);
});

test('R44 QA：tests/package.json 的 test 脚本间接追加真实服务脚本时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const packageFile = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readText(packageFile));
    packageJson.scripts.test += ' && npm run test:live';
    await writeText(packageFile, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'tests/package.json', '推荐入口']);
});

test('R42 QA：ESLint 忽略其它产品源码文件时报告未覆盖', async t => {
  const result = await syntheticCopy(t, async root => {
    await replaceIn(root, 'eslint.config.js', '"data/**",', '"data/**",\n      "api.mjs",');
    await appendTo(root, 'api.mjs', '\nmissingApiGlobalForProbe();\n');
  });
  assertFailed(result, ['[R42]', 'api.mjs', 'not covered', '推荐入口']);
});

test('R43 QA：未加引号且带空格的大写入口属性引用不存在脚本失败', async t => {
  const result = await syntheticCopy(t, root => replaceIn(root, 'client/index.html',
    '<script type="module" src="/app.js"></script>',
    '<script type="module" SRC = /qa-missing-entry.js></script>'));
  assertFailed(result, ['[R43]', 'client/index.html', '/qa-missing-entry.js', '推荐入口']);
});

test('R44 QA：local.mjs 经中间别名反向迭代迁移清单时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    await replaceIn(root, 'local.mjs',
      'const here = path.dirname(fileURLToPath(import.meta.url));',
      'const here = path.dirname(fileURLToPath(import.meta.url));\nconst reversedMigrations = [...migrations].reverse();');
    await replaceIn(root, 'local.mjs',
      'for (const [index, filename] of migrations.entries()) {',
      'for (const [index, filename] of reversedMigrations.entries()) {');
  });
  assertFailed(result, ['[R44]', 'local.mjs', 'openSqlite', '推荐入口']);
});

test('R44 QA：tests/package.json 的 posttest 钩子间接运行真实服务脚本时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const packageFile = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readText(packageFile));
    packageJson.scripts.posttest = 'npm run test:live';
    await writeText(packageFile, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'tests/package.json', 'serve-live-check.mjs', 'must not auto-run', '推荐入口']);
});
