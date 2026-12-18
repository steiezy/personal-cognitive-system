// 第五阶段「单用户私有自托管」完整 HTTPS 入口验收：R23 私有入口、R26 启动与两客户端。
// 用真实 Caddy + 临时 CA/证书 + 两个独立客户端（curl 与 Node https）。
// 需要：SHIJI_CADDY 指向 caddy 可执行文件；openssl 在 PATH 或 SHIJI_OPENSSL。
// 仅在环回地址与高端口运行；不改系统信任、不装服务、不部署到公网。
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import serviceEnvModule from './helpers/service-env.cjs';

const { createServiceEnv } = serviceEnvModule;

const here = path.dirname(fileURLToPath(import.meta.url));
const worktree = path.resolve(here, '..');
const caddy = process.env.SHIJI_CADDY;
const openssl = process.env.SHIJI_OPENSSL || 'openssl';
const curl = process.env.SHIJI_CURL || 'curl.exe';
const origin = 'https://journal.test:8443';
const upstreamPort = 4783;
const httpsPort = 8443;
const user = 'owner';
const password = 'qa-' + randomBytes(6).toString('hex');

if (!caddy || !existsSync(caddy)) {
  console.error('BLOCKED: 需要 SHIJI_CADDY 指向真实 Caddy 可执行文件；未设置或不存在。');
  process.exit(2);
}

const tmp = path.join(tmpdir(), 'shiji-private-https-' + randomBytes(4).toString('hex'));
mkdirSync(tmp, { recursive: true });
const caKey = path.join(tmp, 'ca.key');
const caPem = path.join(tmp, 'ca.pem');
const serverKey = path.join(tmp, 'server.key');
const serverCsr = path.join(tmp, 'server.csr');
const serverPem = path.join(tmp, 'server.pem');
const extFile = path.join(tmp, 'ext.cnf');
const caddyfile = path.join(tmp, 'Caddyfile');
const dataDir = path.join(tmp, 'data');
const pngPath = path.join(tmp, 'sample.png');
mkdirSync(dataDir, { recursive: true });

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64'
);
writeFileSync(pngPath, png);
writeFileSync(extFile, 'subjectAltName=DNS:journal.test,IP:127.0.0.1\n');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options });
}

function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

// --- 临时 CA 与服务器证书（只给本次验收使用，不改系统信任） ---
run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caPem, '-days', '2', '-subj', '/CN=Shiji QA Test CA']);
run(openssl, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', serverKey, '-out', serverCsr, '-subj', '/CN=journal.test']);
run(openssl, ['x509', '-req', '-in', serverCsr, '-CA', caPem, '-CAkey', caKey, '-CAcreateserial', '-out', serverPem, '-days', '2', '-extfile', extFile]);
const ca = readFileSync(caPem);
const passwordHash = run(caddy, ['hash-password', '--algorithm', 'bcrypt'], { input: password }).trim();
const token = randomBytes(32).toString('hex');

// 直接从产品的 deploy/Caddyfile 派生临时配置：只注入临时 TLS、环回绑定和关闭 80 重定向，
// 其余指令（strict_sni_host、basic_auth、reverse_proxy 头处理）保持产品原样。
const productCaddyfile = readFileSync(path.join(worktree, 'deploy', 'Caddyfile'), 'utf8').replace(/\r\n/g, '\n');
let testConfig = productCaddyfile.replace('\tpersist_config off\n', () => '\tpersist_config off\n\tauto_https disable_redirects\n');
testConfig = testConfig.replace('{$JOURNAL_ORIGIN} {\n', () => `{$JOURNAL_ORIGIN} {\n\tbind 127.0.0.1\n\ttls ${serverPem} ${serverKey}\n`);
if (testConfig === productCaddyfile ||
    !testConfig.includes('auto_https disable_redirects') ||
    !testConfig.includes('\tbind 127.0.0.1\n') ||
    !testConfig.includes('\ttls ') ||
    !testConfig.includes('strict_sni_host on') ||
    !testConfig.includes('basic_auth {') ||
    !testConfig.includes('header_up X-Shiji-Proxy-Token')) {
  throw new Error('无法从 deploy/Caddyfile 派生测试配置');
}
writeFileSync(caddyfile, testConfig);
console.log('测试 Caddyfile 由 deploy/Caddyfile 派生：仅注入 bind/tls/auto_https disable_redirects。');

const caddyEnv = createServiceEnv({ JOURNAL_ORIGIN: origin, SHIJI_PASSWORD_HASH: passwordHash, JOURNAL_PROXY_TOKEN: token });
const nodeEnv = createServiceEnv({ JOURNAL_ORIGIN: origin, JOURNAL_PROXY_TOKEN: token, JOURNAL_DATA: dataDir, PORT: String(upstreamPort) });

// 认证配置缺失时 Caddy 不应接受这份配置
let validateFailed = false;
try {
  run(caddy, ['validate', '--config', caddyfile, '--adapter', 'caddyfile'], { env: { ...caddyEnv, SHIJI_PASSWORD_HASH: '' } });
} catch {
  validateFailed = true;
}
check('R24 认证配置缺失时 Caddy 拒绝配置（服务不公开）', validateFailed);

const free = await Promise.all([portFree(upstreamPort), portFree(httpsPort)]);
if (!free.every(Boolean)) {
  console.error(`BLOCKED: 端口 ${upstreamPort}/${httpsPort} 被占用。`);
  process.exit(2);
}

let node, caddyProcess;
let nodeOut = '';
let caddyErr = '';
function stopAll() {
  for (const child of [caddyProcess, node]) {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  }
}
process.once('exit', stopAll);

try {
  node = spawn(process.execPath, ['local.mjs', '--private'], { cwd: worktree, env: nodeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  node.stdout.setEncoding('utf8').on('data', chunk => { nodeOut += chunk; });
  node.stderr.setEncoding('utf8').on('data', chunk => { nodeOut += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Node 未就绪: ' + nodeOut)), 8000);
    node.stdout.on('data', () => { if (nodeOut.includes('Journal ready at')) { clearTimeout(timer); resolve(); } });
    node.once('error', reject);
  });

  caddyProcess = spawn(caddy, ['run', '--config', caddyfile, '--adapter', 'caddyfile'], { env: caddyEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  caddyProcess.stderr.setEncoding('utf8').on('data', chunk => { caddyErr += chunk; });
  caddyProcess.stdout.setEncoding('utf8').on('data', chunk => { caddyErr += chunk; });

  let outIndex = 0;
  const outFile = () => path.join(tmp, 'out-' + (outIndex++) + '.bin');

  function curlRequest({ method = 'GET', route = '/', auth = true, originHeader, headers = [], form } = {}) {
    const out = outFile();
    const args = ['-sS', '--resolve', `journal.test:${httpsPort}:127.0.0.1`, '--cacert', caPem, '-o', out, '-w', '%{http_code}', '-X', method, origin + route];
    if (auth) args.push('-u', `${user}:${password}`);
    if (originHeader) args.push('-H', 'Origin: ' + originHeader);
    for (const header of headers) args.push('-H', header);
    if (form) for (const field of form) args.push('-F', field);
    let status = 0;
    try { status = Number(run(curl, args).trim()); } catch { status = 0; }
    return { status, body: existsSync(out) ? readFileSync(out) : Buffer.alloc(0) };
  }

  function nodeRequest({ method = 'GET', route = '/', auth = true, originHeader, body, contentType, headers = {} } = {}) {
    const requestHeaders = { Host: `journal.test:${httpsPort}`, ...headers };
    if (auth) requestHeaders.Authorization = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
    if (originHeader) requestHeaders.Origin = originHeader;
    if (contentType) requestHeaders['Content-Type'] = contentType;
    if (body) requestHeaders['Content-Length'] = body.length;
    return new Promise(resolve => {
      const request = https.request({ host: '127.0.0.1', port: httpsPort, servername: 'journal.test', ca, method, path: route, headers: requestHeaders }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
      });
      request.on('error', () => resolve({ status: 0, body: Buffer.alloc(0) }));
      if (body) request.write(body);
      request.end();
    });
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
    return { contentType: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(parts) };
  }

  // 等待 Caddy 提供 HTTPS（未认证应为 401）
  let ready = false;
  for (let attempt = 0; attempt < 60 && !ready; attempt++) {
    try {
      const probe = await nodeRequest({ auth: false, route: '/' });
      ready = probe.status === 401;
    } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 300));
  }
  check('R26 Caddy HTTPS 入口启动', ready, ready ? '' : (caddyErr.slice(-300) || '未响应'));

  // R23：未认证时页面、接口、已知原图都受保护
  const unauthPage = curlRequest({ route: '/', auth: false });
  check('R23 未认证页面受保护', unauthPage.status === 401, 'status=' + unauthPage.status);
  const unauthApi = curlRequest({ route: '/api/messages', auth: false });
  check('R23 未认证消息接口受保护', unauthApi.status === 401, 'status=' + unauthApi.status);

  // 客户端 A（Node）经 HTTPS 写入
  const firstText = '私有入口第一条图文。';
  const formA = multipart({ id: randomUUID(), category: '随手聊', text: firstText }, [{ field: 'images', name: '原图.png', type: 'image/png', buffer: png }]);
  const writeA = await nodeRequest({ method: 'POST', route: '/api/messages', originHeader: origin, body: formA.body, contentType: formA.contentType });
  check('R23 认证后经 HTTPS 录入', writeA.status === 201, 'status=' + writeA.status);
  const created = writeA.status === 201 ? JSON.parse(writeA.body.toString()).message : null;
  const imageUrl = created?.images?.[0]?.url;

  // 客户端 B（curl）经 HTTPS 查找并打开原图
  const readB = curlRequest({ route: '/api/messages' });
  const parsedB = readB.status === 200 ? JSON.parse(readB.body.toString()) : { messages: [] };
  check('R23 认证后经 HTTPS 查询', readB.status === 200 && parsedB.messages.some(m => m.text === firstText));
  check('R23 未认证已知原图受保护', imageUrl ? curlRequest({ route: imageUrl, auth: false }).status === 401 : false);
  if (imageUrl) {
    const imageB = curlRequest({ route: imageUrl });
    check('R23 认证后打开原图且字节一致', imageB.status === 200 && Buffer.compare(imageB.body, png) === 0);
  }
  check('R23 认证后页面可访问', curlRequest({ route: '/' }).status === 200);

  // 两个独立客户端都写入、都能查找（R26）。curl 经命令行传中文会被系统代码页转码，
  // 这里用 ASCII 文本验证入口；中文正文由 Node 客户端覆盖。
  const secondText = 'curl-client-second-message';
  const secondId = randomUUID();
  const writeBCurl = curlRequest({ method: 'POST', route: '/api/messages', originHeader: origin, form: ['id=' + secondId, 'category=随手聊', 'text=' + secondText] });
  check('R26 curl 客户端经 HTTPS 写入', writeBCurl.status === 201, 'status=' + writeBCurl.status);
  const findByNode = await nodeRequest({ route: '/api/messages' });
  const nodeHits = findByNode.status === 200 ? JSON.parse(findByNode.body.toString()).messages : [];
  check('R26 Node 客户端经 HTTPS 找到 curl 的写入', nodeHits.some(m => m.text === secondText), 'status=' + findByNode.status);
  const findA = curlRequest({ route: '/api/messages' });
  check('R26 curl 客户端经 HTTPS 找到 Node 的写入', findA.status === 200 && JSON.parse(findA.body.toString()).messages.some(m => m.text === firstText), 'status=' + findA.status);

  // R24 over HTTPS：来源与域名边界
  const missingOriginForm = multipart({ id: randomUUID(), category: '随手聊', text: '缺少来源。' });
  const missingOrigin = await nodeRequest({ method: 'POST', route: '/api/messages', body: missingOriginForm.body, contentType: missingOriginForm.contentType });
  check('R24 HTTPS 写入缺失 Origin 被拒绝', missingOrigin.status === 403, 'status=' + missingOrigin.status);
  const wrongOriginForm = multipart({ id: randomUUID(), category: '随手聊', text: '错误来源。' });
  const wrongOrigin = await nodeRequest({ method: 'POST', route: '/api/messages', originHeader: 'https://evil.test', body: wrongOriginForm.body, contentType: wrongOriginForm.contentType });
  check('R24 HTTPS 写入跨站 Origin 被拒绝', wrongOrigin.status === 403, 'status=' + wrongOrigin.status);
  const wrongHost = curlRequest({ route: '/api/messages', headers: ['Host: evil.test'] });
  check('R24 HTTPS 错误域名被拒绝', wrongHost.status !== 200, 'status=' + wrongHost.status);

  const passed = results.filter(r => r.ok).length;
  const failed = results.length - passed;
  console.log(`\nSUMMARY pass=${passed} fail=${failed}`);
  writeFileSync(path.join(tmp, 'summary.json'), JSON.stringify({ origin, results, caddy: caddyErr.slice(-2000) }, null, 2));
  console.log('临时目录：' + tmp);
  if (failed) process.exitCode = 1;
} finally {
  stopAll();
  await new Promise(resolve => setTimeout(resolve, 300));
}
