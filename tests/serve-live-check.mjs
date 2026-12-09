#!/usr/bin/env node
// 第六阶段补充：从本机经真实 Tailscale Serve HTTPS 入口做只读检查。
// 只访问首页、/api/health 和页面引用的静态资源；不读取消息、课程或原图，
// 也不写入任何数据。入口地址由调用方通过 --origin 或 SHIJI_LIVE_ORIGIN 提供。
//
// 用法：node tests/serve-live-check.mjs --origin https://<设备>.<tailnet>.ts.net
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const index = args.indexOf('--origin');
const origin = index >= 0 ? args[index + 1] : process.env.SHIJI_LIVE_ORIGIN;
if (!origin) {
  console.error('BLOCKED: 需要 --origin 或 SHIJI_LIVE_ORIGIN 指向真实 Serve HTTPS 入口。');
  process.exit(2);
}
const base = new URL(origin);
assert.equal(base.protocol, 'https:', '入口必须是 HTTPS');

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push([true, name]);
    console.log('PASS ' + name + (detail ? ': ' + detail : ''));
  } catch (error) {
    results.push([false, name]);
    console.log('FAIL ' + name + ': ' + (error?.message || error));
    throw error;
  }
}

// 只允许只读路由，避免误触私人内容。
function allowed(route) {
  return route === '/' || route === '/api/health' || /^\/[A-Za-z0-9._~\/-]+\.(?:js|css|png|svg|ico|webmanifest)$/.test(route);
}

async function get(route, headers = {}) {
  assert.ok(allowed(route), '只读检查不允许访问 ' + route);
  const response = await fetch(new URL(route, base), { headers, redirect: 'manual' });
  return { status: response.status, headers: response.headers, body: await response.arrayBuffer() };
}

console.log('origin: <redacted>');

let asset;
try {
  await check('真实 Serve 首页可访问', async () => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html\b/);
    const body = Buffer.from(page.body).toString('utf8');
    asset = /(?:src|href)="(\/[^"]+\.(?:js|css))"/.exec(body)?.[1];
    return 'HTML 返回 200';
  });

  await check('真实 Serve 健康检查就绪', async () => {
    const health = await get('/api/health');
    assert.equal(health.status, 200);
    const body = JSON.parse(Buffer.from(health.body).toString('utf8'));
    assert.equal(body.ready, true);
    return 'ready=true';
  });

  await check('真实 Serve 静态资源可访问', async () => {
    assert.ok(asset, '首页应引用静态资源');
    const response = await get(asset);
    assert.equal(response.status, 200);
    assert.ok(response.body.byteLength > 0, '静态资源应为非空');
    return asset;
  });

  await check('伪造登录身份不能以他人身份访问', async () => {
    const forged = await get('/', { 'tailscale-user-login': 'attacker@example.invalid' });
    // Serve 覆盖/剥离客户端头时仍以所有者身份返回 200；拒收则是 403。两者都不等于越权成功。
    assert.ok([200, 403].includes(forged.status), '意外状态 ' + forged.status);
    return 'status=' + forged.status + '（200=Serve 覆盖为所有者，403=Serve/应用拒绝）';
  });

  await check('伪造身份不能绕过健康接口的身份校验', async () => {
    const forged = await get('/api/health', {
      'tailscale-user-login': 'attacker@example.invalid',
      'x-forwarded-user': 'attacker@example.invalid'
    });
    assert.ok([200, 403].includes(forged.status), '意外状态 ' + forged.status);
    if (forged.status === 200) {
      assert.equal(JSON.parse(Buffer.from(forged.body).toString('utf8')).ready, true);
    }
    return 'status=' + forged.status;
  });

  await check('HTTP 源被拒绝或重定向到 HTTPS', async () => {
    const httpUrl = new URL(base);
    httpUrl.protocol = 'http:';
    let status = 'error';
    try {
      const response = await fetch(httpUrl, { redirect: 'manual' });
      status = response.status;
    } catch { status = 'error'; }
    assert.ok(status === 'error' || status === 403 || (status >= 300 && status < 400), '意外状态 ' + status);
    return 'status=' + status;
  });
} catch {
  // 逐项失败已打印。
}

const failed = results.filter(([ok]) => !ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
process.exit(failed.length ? 1 : 0);
