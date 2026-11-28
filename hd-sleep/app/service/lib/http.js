'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SettingsError } = require('./settings');
const { ConfigError } = require('./config');
const { DAYS } = require('./diagnostics');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details || null;
  }
}

function contentVersion(body) {
  return crypto.createHash('sha1').update(body).digest('base64url').slice(0, 16);
}

function sendJson(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendOk(res, data) {
  sendJson(res, 200, { ok: true, data });
}

function sendError(res, error) {
  const status = error.status || 500;
  sendJson(res, status, {
    ok: false,
    error: {
      code: error.code || 'E_INTERNAL',
      message: error.message || '内部错误',
      details: error.details || null,
    },
  });
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ApiError(413, 'E_BODY_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (error) => reject(new ApiError(400, 'E_BODY', error.message)));
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'E_JSON', '请求体不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'E_JSON', '请求体必须是 JSON 对象');
  }
  return parsed;
}

function createHandler(options) {
  const {
    controller,
    publicDir,
    gatewayPrefix = '/app/fnhdsleep',
    devMode = false,
  } = options;

  const root = path.resolve(publicDir);

  function isAdmin(req) {
    const value = String(req.headers['x-trim-isadmin'] || '').toLowerCase();
    if (value === 'true' || value === '1') return true;
    if (devMode && String(req.headers['x-debug-admin'] || '') === 'true') return true;
    return false;
  }

  function requireAdmin(req) {
    if (!isAdmin(req)) {
      throw new ApiError(403, 'E_FORBIDDEN', '需要管理员权限');
    }
  }

  function checkCsrf(req) {
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.toLowerCase().includes('application/json')) {
      throw new ApiError(415, 'E_CONTENT_TYPE', '只接受 application/json');
    }
    const requestedWith = String(req.headers['x-requested-with'] || '');
    if (requestedWith !== 'XMLHttpRequest') {
      throw new ApiError(403, 'E_CSRF', '缺少 X-Requested-With');
    }
    const origin = req.headers.origin;
    const gatewayUser = req.headers['x-trim-userid'];
    if (origin && !gatewayUser) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = '';
      }
      if (originHost && originHost !== req.headers.host) {
        throw new ApiError(403, 'E_CSRF', 'Origin 不匹配');
      }
    }
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/api/health' && req.method === 'GET') {
      const isBun = typeof Bun !== 'undefined';
      sendOk(res, {
        ok: true,
        pid: process.pid,
        runtime: isBun ? 'bun' : 'node',
        runtimeVersion: isBun ? Bun.version : process.version,
      });
      return;
    }
    requireAdmin(req);
    if (req.method !== 'GET' && req.method !== 'HEAD') checkCsrf(req);

    if (pathname === '/api/status' && req.method === 'GET') {
      sendOk(res, await controller.getStatus({ summary: url.searchParams.get('summary') === '1' }));
      return;
    }
    if (pathname === '/api/config' && req.method === 'GET') {
      sendOk(res, await controller.getConfig());
      return;
    }
    if (pathname === '/api/config' && (req.method === 'PUT' || req.method === 'POST')) {
      sendOk(res, await controller.updateConfig(await readJson(req)));
      return;
    }
    if (pathname === '/api/sync' && req.method === 'POST') {
      sendOk(res, await controller.refreshSettings());
      return;
    }
    if (pathname === '/api/apply' && req.method === 'POST') {
      sendOk(res, await controller.applyNow());
      return;
    }
    if (pathname === '/api/pause' && req.method === 'POST') {
      sendOk(res, await controller.setPaused(true));
      return;
    }
    if (pathname === '/api/resume' && req.method === 'POST') {
      sendOk(res, await controller.setPaused(false));
      return;
    }
    if (pathname === '/api/diagnostics' && req.method === 'GET') {
      const day = url.searchParams.get('day') ?? '0';
      if (!/^\d$/.test(day) || Number(day) >= DAYS) {
        throw new ApiError(400, 'E_DIAGNOSTIC_DAY', '只能查询最近 7 天的日志');
      }
      sendOk(res, await controller.getDiagnostics(Number(day)));
      return;
    }
    if (pathname === '/api/diagnostics' && req.method === 'DELETE') {
      sendOk(res, await controller.clearDiagnostics());
      return;
    }
    throw new ApiError(404, 'E_NOT_FOUND', `未知接口: ${pathname}`);
  }

  function resolvePublic(pathname) {
    if (pathname.includes('\0')) throw new ApiError(400, 'E_PATH', '非法路径');
    const target = path.resolve(root, `.${pathname}`);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new ApiError(403, 'E_PATH', '路径越界');
    }
    return target;
  }

  // 前端文件很小：进程存活期间按修改时间缓存内容和内容版本号。
  const assets = new Map();
  function loadAsset(target) {
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    const cached = assets.get(target);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    let body;
    try {
      body = fs.readFileSync(target);
    } catch {
      return null;
    }
    const asset = { mtimeMs: stat.mtimeMs, size: stat.size, body, version: contentVersion(body) };
    assets.set(target, asset);
    return asset;
  }

  // 页面里引用的 css/js 加上内容版本号：这两个文件因此可以长期缓存，打开页面只需重新校验 HTML；
  // 文件内容一变地址就跟着变，升级后浏览器立刻拿到新版本。
  function versionedPage(body) {
    const html = body.toString('utf8').replace(/(href|src)="([^"?#]+\.(?:css|js))"/g, (match, attr, ref) => {
      const local = ref.startsWith(`${gatewayPrefix}/`) ? ref.slice(gatewayPrefix.length) : ref;
      const asset = local.startsWith('/') && loadAsset(resolvePublic(local));
      return asset ? `${attr}="${ref}?v=${asset.version}"` : match;
    });
    return Buffer.from(html);
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new ApiError(405, 'E_METHOD', '只支持 GET/HEAD');
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new ApiError(400, 'E_PATH', '非法路径');
    }
    if (pathname === '/') pathname = '/index.html';
    const target = resolvePublic(pathname);
    // 不存在、是目录或不可读都按 404 处理。
    const asset = loadAsset(target);
    if (!asset) throw new ApiError(404, 'E_NOT_FOUND', '文件不存在');
    const ext = path.extname(target).toLowerCase();
    const page = ext === '.html';
    const body = page ? versionedPage(asset.body) : asset.body;
    const version = page ? contentVersion(body) : asset.version;
    const etag = `"${version}"`;
    const pinned = !page && url.searchParams.get('v') === asset.version;
    const headers = {
      'Cache-Control': pinned ? 'public, max-age=31536000, immutable' : 'no-cache',
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    headers['Content-Type'] = MIME[ext] || 'application/octet-stream';
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  return async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    // 统一网关会转发完整前缀（/app/fnhdsleep/...），路由前先剥掉。
    // 入口 /app/fnhdsleep 也直接返回页面、不做跳转：飞牛 App 跟随跳转时可能丢失网关登录态
    // （表现为 invalid token）。页面资源用带前缀的绝对路径，有没有结尾斜杠都能加载。
    if (url.pathname === gatewayPrefix || url.pathname.startsWith(`${gatewayPrefix}/`)) {
      url.pathname = url.pathname.slice(gatewayPrefix.length) || '/';
    }
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch (error) {
      if (error instanceof ApiError) {
        sendError(res, error);
        return;
      }
      if (error instanceof SettingsError) {
        sendError(res, new ApiError(400, error.code, error.message, error.details));
        return;
      }
      if (error instanceof ConfigError) {
        sendError(res, new ApiError(400, error.code, error.message, error.details));
        return;
      }
      sendError(res, new ApiError(500, 'E_INTERNAL', error.message || '内部错误'));
    }
  };
}

module.exports = { createHandler };
