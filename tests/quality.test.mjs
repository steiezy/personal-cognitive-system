import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_SOURCE_FILES = Object.freeze([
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
const SOURCE_DIRECTORIES = Object.freeze(['client', 'scripts', 'drizzle']);
const REAL_SERVER_SCRIPTS = Object.freeze([
  'private-https.mjs',
  'serve-live-check.mjs',
  'vault-server-check.mjs'
]);

function safeCopyName(name) {
  return !name.startsWith('.') && name !== 'node_modules' && name !== 'data';
}

async function copySafeTree(source, destination) {
  await cp(source, destination, {
    recursive: true,
    filter(sourcePath) {
      return safeCopyName(path.basename(sourcePath));
    }
  });
}

async function copyTestFixtures(destinationRoot) {
  const sourceTests = path.join(projectRoot, 'tests');
  const destinationTests = path.join(destinationRoot, 'tests');
  await mkdir(destinationTests, { recursive: true });
  for (const entry of await readdir(sourceTests, { withFileTypes: true })) {
    if (!entry.isFile() || !safeCopyName(entry.name)) continue;
    const name = entry.name;
    const needed = name === 'package.json' || name === 'package-lock.json' ||
      name.endsWith('.test.mjs') || name.endsWith('.cjs') || REAL_SERVER_SCRIPTS.includes(name);
    if (!needed) continue;
    await copyFile(path.join(sourceTests, name), path.join(destinationTests, name));
  }
}

function runVerifyQuick(root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(projectRoot, 'scripts', 'verify-quick.mjs'),
      '--root', root
    ], {
      cwd: projectRoot,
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
  const root = await mkdtemp(path.join(tmpdir(), 'shiji-quality-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const file of ROOT_SOURCE_FILES) {
    await copyFile(path.join(projectRoot, file), path.join(root, file));
  }
  for (const directory of SOURCE_DIRECTORIES) {
    await copySafeTree(path.join(projectRoot, directory), path.join(root, directory));
  }
  await copyTestFixtures(root);
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await copySafeTree(path.join(projectRoot, 'node_modules', 'globals'), path.join(root, 'node_modules', 'globals'));
  if (mutate) await mutate(root);
  return runVerifyQuick(root);
}

function normalizeText(text) {
  return text.replace(/\r\n/g, '\n');
}

async function appendText(root, relative, text) {
  const file = path.join(root, relative);
  const source = normalizeText(await readFile(file, 'utf8'));
  await writeFile(file, source + normalizeText(text));
}

async function prependText(root, relative, text) {
  const file = path.join(root, relative);
  const source = normalizeText(await readFile(file, 'utf8'));
  await writeFile(file, normalizeText(text) + source);
}

async function replaceText(root, relative, before, after) {
  const file = path.join(root, relative);
  const source = normalizeText(await readFile(file, 'utf8'));
  const target = normalizeText(before);
  if (!source.includes(target)) throw new Error(`fixture text not found in ${relative}: ${before}`);
  await writeFile(file, source.replace(target, normalizeText(after)));
}

function assertFailed(result, fragments) {
  assert.notEqual(result.code, 0, `预期检查失败，但退出码为 0。stdout=${result.stdout}\nstderr=${result.stderr}`);
  const output = result.stdout + '\n' + result.stderr;
  for (const fragment of fragments) {
    assert.ok(output.includes(fragment), `预期输出包含 ${fragment}，实际：\n${output}`);
  }
}

function assertPassed(result) {
  assert.equal(result.code, 0, `预期检查通过，实际退出码 ${result.code}。stdout=${result.stdout}\nstderr=${result.stderr}`);
}

test('R42 合法的浏览器全局与测试 CJS 全局通过', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeFile(path.join(root, 'client', 'globals-check.js'), [
      'export function checkBrowserGlobals() {',
      '  return document.querySelector("main") && window.location.href &&',
      '    localStorage.getItem("x") && indexedDB;',
      '}',
      ''
    ].join('\n'));
    await appendText(root, 'tests/browser.cjs', '\nmodule.exports = { cjsProbe: [typeof require, __dirname, __filename] };\n');
  });
  assertPassed(result);
});

test('R42 浏览器与 Worker 环境不共享 Node 全局', async t => {
  const result = await syntheticCopy(t, async root => {
    await appendText(root, 'client/app.js', '\nprocess.exitCode;\n');
    await appendText(root, 'worker.mjs', '\nprocess.exitCode;\n');
  });
  assertFailed(result, ['[R42]', 'client/app.js', '[R42]', 'worker.mjs', 'no-undef', '推荐入口']);
});

test('R42 Node ESM 中 require 不被当作全局', async t => {
  const result = await syntheticCopy(t, root => appendText(root, 'local.mjs', '\nrequire("fs");\n'));
  assertFailed(result, ['[R42]', 'local.mjs', 'no-undef', 'require', '推荐入口']);
});

test('R43 有效的嵌套模块 app.js → drafts.js 通过并校验实际 URL', async t => {
  const result = await syntheticCopy(t);
  assertPassed(result);
});

test('R43 真正嵌套子目录模块通过并实际构建、由 Worker 提供', async t => {
  const result = await syntheticCopy(t, async root => {
    await mkdir(path.join(root, 'client', 'lib'), { recursive: true });
    await writeFile(path.join(root, 'client', 'lib', 'util.js'), 'export const label = "ok";\n');
    await writeFile(path.join(root, 'client', 'lib', 'nested.js'), [
      'import { label } from "./util.js";',
      'export const nestedLabel = "nested:" + label;',
      ''
    ].join('\n'));
    await replaceText(
      root,
      'scripts/browser-assets.mjs',
      'type: "application/javascript" })\n]);',
      [
        'type: "application/javascript" }),',
        '  Object.freeze({ url: "/lib/nested.js", file: "lib/nested.js", type: "application/javascript" }),',
        '  Object.freeze({ url: "/lib/util.js", file: "lib/util.js", type: "application/javascript" })',
        ']);'
      ].join('\n')
    );
    await prependText(root, 'client/app.js', 'import { nestedLabel } from "./lib/nested.js";\nvoid nestedLabel;\n');
  });
  assertPassed(result);
});

test('R43 扩展名省略的 ./drafts 浏览器解析到 404 URL 时失败', async t => {
  const result = await syntheticCopy(t, root => replaceText(root, 'client/app.js', 'from "./drafts.js"', 'from "./drafts"'));
  assertFailed(result, ['[R43]', 'client/app.js', 'import "./drafts"', '/drafts', 'scripts/browser-assets.mjs', '推荐入口']);
});

test('R43 裸模块或别名无浏览器 URL 映射时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const packageDir = path.join(root, 'node_modules', 'bare-helper');
    await mkdir(packageDir, { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name: 'bare-helper',
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
      exports: './index.js'
    }));
    await writeFile(path.join(packageDir, 'index.js'), 'export const helper = 1;\n');
    await prependText(root, 'client/app.js', 'import "bare-helper";\n');
  });
  assertFailed(result, ['[R43]', 'client/app.js', 'bare or aliased module specifier "bare-helper"', 'scripts/browser-assets.mjs', '推荐入口']);
});

test('R43 JS 资源声明类型错误时失败', async t => {
  const result = await syntheticCopy(t, root => replaceText(
    root,
    'scripts/browser-assets.mjs',
    'url: "/drafts.js", file: "drafts.js", type: "application/javascript"',
    'url: "/drafts.js", file: "drafts.js", type: "text/plain"'
  ));
  assertFailed(result, ['[R43]', 'scripts/browser-assets.mjs', '/drafts.js', 'text/plain', 'application/javascript', '推荐入口']);
});

test('R42 未定义变量失败', async t => {
  const result = await syntheticCopy(t, root => appendText(root, 'client/app.js', '\nmissingBrowserGlobalForTest();\n'));
  assertFailed(result, ['[R42]', 'client/app.js', 'no-undef', '推荐入口']);
});

test('R42 重复键失败', async t => {
  const result = await syntheticCopy(t, root => appendText(root, 'client/app.js',
    '\nconst duplicateKeyProbe = { key: 1, key: 2 };\nvoid duplicateKeyProbe;\n'));
  assertFailed(result, ['[R42]', 'client/app.js', 'no-dupe-keys', '推荐入口']);
});

test('R42 不可达语句失败', async t => {
  const result = await syntheticCopy(t, root => appendText(root, 'client/app.js',
    '\nfunction unreachableProbe() {\n  return 1;\n  void 2;\n}\nvoid unreachableProbe;\n'));
  assertFailed(result, ['[R42]', 'client/app.js', 'no-unreachable', '推荐入口']);
});

test('R43 入口引用不存在的文件失败', async t => {
  const result = await syntheticCopy(t, root => prependText(root, 'client/app.js', 'import "./missing-browser-module.js";\n'));
  assertFailed(result, ['[R43]', 'client/app.js', 'missing-browser-module.js', '推荐入口']);
});

test('R43 文件在磁盘存在但未随 Worker 提供时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    await writeFile(path.join(root, 'client', 'extra-module.js'), 'export const extraModule = 1;\n');
    await prependText(root, 'client/app.js', 'import "./extra-module.js";\n');
  });
  assertFailed(result, ['[R43]', 'extra-module.js', '/extra-module.js', 'scripts/browser-assets.mjs', '推荐入口']);
});

test('R43 浏览器脚本语法错误失败', async t => {
  const result = await syntheticCopy(t, root => appendText(root, 'client/drafts.js', '\nexport function broken( {\n'));
  assertFailed(result, ['[R43]', 'client/drafts.js', 'failed to compile', '推荐入口']);
});

test('R44 漏列迁移文件失败', async t => {
  const result = await syntheticCopy(t, root => writeFile(path.join(root, 'drizzle', '0004_orphan.sql'), 'SELECT 1;\n'));
  assertFailed(result, ['[R44]', '0004_orphan.sql', '_journal.json', 'local migration order', '推荐入口']);
});

test('R44 迁移顺序颠倒失败', async t => {
  const result = await syntheticCopy(t, root => writeFile(path.join(root, 'migrations.mjs'), [
    '// Swapped order for quality counterexample.',
    'export const migrations = Object.freeze([',
    '  "0000_journal.sql",',
    '  "0002_continue_record.sql",',
    '  "0001_related_records.sql",',
    '  "0003_course_chapters.sql"',
    ']);',
    ''
  ].join('\n')));
  assertFailed(result, ['[R44]', 'migrations.mjs', 'does not match drizzle file order', '推荐入口']);
});

test('R44 迁移重复编号失败', async t => {
  const result = await syntheticCopy(t, root => writeFile(path.join(root, 'drizzle', '0002_duplicate.sql'), 'SELECT 1;\n'));
  assertFailed(result, ['[R44]', '0002_duplicate.sql', 'duplicate migration number 0002', '推荐入口']);
});

test('R44 新增 API 用例未登记到套件时失败', async t => {
  const result = await syntheticCopy(t, root => writeFile(path.join(root, 'tests', 'new-case.test.mjs'), [
    'import { test } from "node:test";',
    'test("new case", () => {});',
    ''
  ].join('\n')));
  assertFailed(result, ['[R44]', 'new-case.test.mjs', 'test:api', '推荐入口']);
});

test('R44 浏览器套件漏掉 browser.cjs 或新增 browser 用例时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readFile(file, 'utf8'));
    packageJson.scripts['test:browser'] = packageJson.scripts['test:browser'].replace('node --test --test-concurrency=4 browser.cjs ', 'node --test --test-concurrency=4 ');
    await writeFile(file, JSON.stringify(packageJson, null, 2) + '\n');
    await writeFile(path.join(root, 'tests', 'new-case.browser.cjs'), 'module.exports = {};\n');
  });
  assertFailed(result, ['[R44]', 'browser.cjs', 'new-case.browser.cjs', 'test:browser', '推荐入口']);
});

test('R44 真实服务器脚本不会被自动加入套件', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readFile(file, 'utf8'));
    packageJson.scripts['test:api'] += ' serve-live-check.mjs';
    await writeFile(file, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'serve-live-check.mjs', 'must not auto-run', '推荐入口']);
});

test('R44 真实服务器脚本的路径前缀、引号、反斜杠不会绕过识别', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readFile(file, 'utf8'));
    packageJson.scripts['test:api'] += ' "./serve-live-check.mjs" "tests\\vault-server-check.mjs" \'.\\private-https.mjs\' "../tests/serve-live-check.mjs"';
    await writeFile(file, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'serve-live-check.mjs', 'vault-server-check.mjs', 'private-https.mjs', 'must not auto-run', '推荐入口']);
});

for (const [name, change] of [
  ['Windows 路径', scripts => { scripts.test += ' && node .\\serve-live-check.mjs'; }],
  ['pretest 钩子', scripts => { scripts.pretest = 'npm run test:live'; }]
]) {
  test('R44 自动套件拒绝真实服务脚本入口 ' + name, async t => {
    const result = await syntheticCopy(t, async root => {
      const file = path.join(root, 'tests', 'package.json');
      const pkg = JSON.parse(await readFile(file, 'utf8'));
      change(pkg.scripts);
      await writeFile(file, JSON.stringify(pkg));
    });
    assertFailed(result, ['[R44]', 'serve-live-check.mjs', 'must not auto-run']);
  });
}

test('R43 夹具多行替换兼容 CRLF 检出', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'scripts', 'browser-assets.mjs');
    await writeFile(file, normalizeText(await readFile(file, 'utf8')).replace(/\n/g, '\r\n'));
    await replaceText(
      root,
      'scripts/browser-assets.mjs',
      'export const clientAssets = Object.freeze([\n  Object.freeze({ url: "/", file: "index.html", type: "text/html" }),',
      'export const clientAssets = Object.freeze([\n  // CRLF fixture replacement.\n  Object.freeze({ url: "/", file: "index.html", type: "text/html" }),'
    );
  });
  assertPassed(result);
});

test('R43 首页未加引号的合法属性引用不存在脚本时失败', async t => {
  const result = await syntheticCopy(t, root => replaceText(
    root,
    'client/index.html',
    '<script type="module" src="/app.js"></script>',
    '<script type="module" src=/qa-missing-entry.js></script>'
  ));
  assertFailed(result, ['[R43]', 'client/index.html', '/qa-missing-entry.js', '推荐入口']);
});

test('R43 data-src 与 data-href 属性不当作真实入口', async t => {
  const result = await syntheticCopy(t, async root => {
    await replaceText(
      root,
      'client/index.html',
      '<link rel="stylesheet" href="/style.css">',
      '<link rel="stylesheet" data-href="/qa-missing-data.css" href="/style.css">'
    );
    await replaceText(
      root,
      'client/index.html',
      '<script type="module" src="/app.js"></script>',
      '<script type="module" data-src="/qa-missing-data.js" src="/app.js"></script>'
    );
  });
  assertPassed(result);
});

test('R44 local.mjs 导入保留但改用另一份迁移数组时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    await replaceText(root, 'local.mjs',
      'const here = path.dirname(fileURLToPath(import.meta.url));',
      [
        'const here = path.dirname(fileURLToPath(import.meta.url));',
        'const alternateMigrations = ["0003_course_chapters.sql", "0000_journal.sql", "0001_related_records.sql", "0002_continue_record.sql"];'
      ].join('\n'));
    await replaceText(root, 'local.mjs',
      'for (const [index, filename] of migrations.entries()) {',
      'for (const [index, filename] of alternateMigrations.entries()) {');
  });
  assertFailed(result, ['[R44]', 'local.mjs', 'openSqlite', '推荐入口']);
});

test('R44 local.mjs openSqlite 反向迭代迁移列表时失败', async t => {
  const result = await syntheticCopy(t, root => replaceText(
    root,
    'local.mjs',
    'for (const [index, filename] of migrations.entries()) {',
    'for (const [index, filename] of [...migrations].reverse().entries()) {'
  ));
  assertFailed(result, ['[R44]', 'local.mjs', 'openSqlite', '推荐入口']);
});

test('R44 总入口 test 脚本遗漏浏览器套件时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readFile(file, 'utf8'));
    packageJson.scripts.test = 'npm run test:api';
    await writeFile(file, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'tests/package.json', 'test:browser', '推荐入口']);
});

test('R44 总入口 test 脚本经 npm 别名间接引入真实服务脚本时失败', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'tests', 'package.json');
    const packageJson = JSON.parse(await readFile(file, 'utf8'));
    packageJson.scripts.test += ' && npm run test:live';
    await writeFile(file, JSON.stringify(packageJson, null, 2) + '\n');
  });
  assertFailed(result, ['[R44]', 'tests/package.json', 'serve-live-check.mjs', 'must not auto-run', '推荐入口']);
});

test('R42 被忽略的产品源码文件报告未覆盖', async t => {
  const result = await syntheticCopy(t, async root => {
    await replaceText(root, 'eslint.config.js', '"data/**",', '"data/**",\n      "vault.mjs",');
    await appendText(root, 'vault.mjs', '\nmissingVaultGlobalForProbe();\n');
  });
  assertFailed(result, ['[R42]', 'vault.mjs', 'not covered', '推荐入口']);
});

test('R44 根包 npm test 与生命周期钩子不得间接启动真实服务', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'package.json');
    const pkg = JSON.parse(await readFile(file, 'utf8'));
    pkg.scripts.test += ' && npm --prefix tests run test:live';
    pkg.scripts.pretest = 'npm --prefix tests run test:server';
    pkg.scripts['posttest:browser'] = 'node tests/private-https.mjs';
    await writeFile(file, JSON.stringify(pkg));
  });
  assertFailed(result, ['[R44]', 'serve-live-check.mjs', 'vault-server-check.mjs', 'private-https.mjs']);
});

test('R54 根包 verify 必须运行静态检查和两套回归', async t => {
  const result = await syntheticCopy(t, async root => {
    const file = path.join(root, 'package.json');
    const pkg = JSON.parse(await readFile(file, 'utf8'));
    pkg.scripts.verify = 'npm test';
    await writeFile(file, JSON.stringify(pkg));
  });
  assertFailed(result, ['[R44] package.json', 'verify skips verify:quick', 'verify skips test:browser']);
});
