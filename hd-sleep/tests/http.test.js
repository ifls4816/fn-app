'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { createHandler } = require('../app/service/lib/http');
const { ConfigError } = require('../app/service/lib/config');

async function serve(t, controller) {
  const handler = createHandler({
    controller,
    publicDir: path.join(__dirname, '../app/service/public'),
  });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return (pathname, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const admin = { 'X-Trim-Isadmin': 'true' };
const write = { ...admin, 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };

test('static files revalidate with ETag instead of a versioned URL', async (t) => {
  const fetch = await serve(t, {});
  const first = await fetch('/app/fnhdsleep/app.js');
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-cache');
  assert.match(first.headers['content-type'], /javascript/);
  assert.ok(first.headers.etag);

  const again = await fetch('/app/fnhdsleep/app.js', { headers: { 'If-None-Match': first.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.body, '');

  const head = await fetch('/app/fnhdsleep/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.ok(Number(head.headers['content-length']) > 0);

  // 入口有无结尾斜杠都直接返回页面，不跳转；页面引用的绝对路径资源在网关和开发模式下都能加载。
  for (const entry of ['/app/fnhdsleep', '/app/fnhdsleep/', '/app/fnhdsleep?from=app', '/']) {
    const page = await fetch(entry);
    assert.equal(page.status, 200, entry);
    assert.equal(page.headers.location, undefined, entry);
    assert.match(page.headers['content-type'], /text\/html/, entry);
    for (const [, asset] of page.body.matchAll(/(?:href|src)="(\/app\/fnhdsleep\/[^"]+)"/g)) {
      assert.equal((await fetch(asset)).status, 200, asset);
    }
  }

  // 页面引用的 css/js 带内容版本号并长期缓存；不带或版本号不对时仍需重新校验。
  const page = await fetch('/app/fnhdsleep/');
  const refs = [...page.body.matchAll(/(?:href|src)="([^"]+)"/g)].map(([, ref]) => ref)
    .filter((ref) => /\.(?:css|js)\?/.test(ref));
  assert.equal(refs.length, 2);
  for (const ref of refs) {
    const pinned = await fetch(ref);
    assert.equal(pinned.status, 200, ref);
    assert.equal(pinned.headers['cache-control'], 'public, max-age=31536000, immutable', ref);
    assert.equal((await fetch(ref.replace(/v=[^&]+/, 'v=stale'))).headers['cache-control'], 'no-cache', ref);
  }
  assert.equal(page.headers['cache-control'], 'no-cache');

  assert.equal((await fetch('/app/fnhdsleep/missing.js')).status, 404);
  // 编码的斜杠在解码后才变成 ../，必须被越界检查拦住（service/server.js 真实存在）。
  assert.equal((await fetch('/app/fnhdsleep/..%2fserver.js')).status, 403);
});

test('API handlers await asynchronous controller results and errors', async (t) => {
  const fetch = await serve(t, {
    getStatus: async ({ summary }) => ({ state: 'DAY', summary }),
    updateConfig: async () => {
      throw new ConfigError('开始时间和结束时间不能相同');
    },
  });
  const status = await fetch('/app/fnhdsleep/api/status?summary=1', { headers: admin });
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.body).data, { state: 'DAY', summary: true });

  const rejected = await fetch('/api/config', { method: 'PUT', headers: write, body: '{}' });
  assert.equal(rejected.status, 400);
  assert.equal(JSON.parse(rejected.body).error.message, '开始时间和结束时间不能相同');

  assert.equal((await fetch('/api/status')).status, 403);
  const noCsrf = await fetch('/api/config', { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noCsrf.status, 403);
});

test('diagnostics are an admin-only dated view with a CSRF-protected clear action', async (t) => {
  let cleared = false;
  const fetch = await serve(t, {
    getDiagnostics: async (day) => ({ day, cleared }),
    clearDiagnostics: async () => ({ cleared: (cleared = true) }),
  });
  const route = '/app/fnhdsleep/api/diagnostics';
  assert.equal((await fetch(route)).status, 403);
  assert.equal((await fetch(`${route}?day=7`, { headers: admin })).status, 400);
  assert.deepEqual(JSON.parse((await fetch(`${route}?day=6`, { headers: admin })).body).data, { day: 6, cleared: false });
  assert.equal((await fetch(route, { method: 'DELETE', headers: admin })).status, 415);
  assert.equal((await fetch(route, { method: 'DELETE', headers: write })).status, 200);
  assert.deepEqual(JSON.parse((await fetch(route, { headers: admin })).body).data, { day: 0, cleared: true });
});
