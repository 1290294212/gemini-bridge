import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fault, json, publicError, readJson } from './host.mjs';
import { createNetworkCheck } from './network.mjs';
import { createUpdateChecker } from './updates.mjs';
const ROUTES = new Map([
  ['/api/mapping/sync', 'syncContext'], ['/api/mapping/reset', 'resetMapping'], ['/api/state', 'state'], ['/api/mode', 'mode'], ['/api/select', 'select'],
  ['/api/mapping/check', 'checkContext'], ['/api/mapping/catch-up', 'syncContext'],
  ['/api/mapping/initialize', 'initializeContext'],
  ['/api/default', 'setDefault'], ['/api/retry', 'retry'], ['/api/cancel', 'cancel'],
  ['/api/account/login', 'startLogin'], ['/api/account/login-status', 'loginStatus'],
  ['/api/account/callback', 'completeLogin'], ['/api/account/cancel-login', 'cancelLogin'],
  ['/api/account/rename', 'rename'], ['/api/account/remove', 'remove'], ['/api/account/quota', 'quota'],
]);
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
  ['/format.mjs', ['format.mjs', 'application/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
export function resolvePreload() {
  // Resolve the dependency from the host's configured module search path. Never
  // embed a machine-specific application install or developer checkout path.
  const require = createRequire(import.meta.url);
  try { return require.resolve('sidecar_sdk/preload.js'); }
  catch { throw fault('ADMIN_PRELOAD_UNAVAILABLE', 503); }
}
function allowedOrigin(origin, ownOrigin) {
  if (origin === undefined || origin === 'null' || origin === ownOrigin) return true;
  try {
    const url = new URL(origin);
    const hostnames = ['gemini-bridge-for-antigravity', 'gemini-bridge-for-antigravity--bridge-' + new URL(ownOrigin).port];
    return url.protocol === 'plugin:' && hostnames.includes(url.hostname)
      && !url.username && !url.password && !url.port && !url.search && !url.hash
      && (url.pathname === '' || url.pathname === '/');
  } catch { return false; }
}
/** No agent SDK routes are registered: this server has only this explicit map. */
export async function createAdmin({
  host, token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
  port = 0, staticDir = fileURLToPath(new URL('../panel/', import.meta.url)),
  preloadPath, checkUpdates = createUpdateChecker(), checkNetwork = createNetworkCheck({ nativeUrl: host?.nativeUrl }),
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw fault('ADMIN_TOKEN_REQUIRED', 503);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw fault('ADMIN_CONFIG_INVALID', 503);
  }
  preloadPath ??= resolvePreload();
  const expected = Buffer.from(token);
  let ownOrigin;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, ownOrigin);
      if (!allowedOrigin(req.headers.origin, ownOrigin)) {
        throw fault('ORIGIN_FORBIDDEN', 403);
      }
      const method = ROUTES.get(url.pathname);
      const updates = url.pathname === '/api/updates/check';
      const network = url.pathname === '/api/network/check';
      const metadata = url.pathname === '/_sidecar/get-conversation-metadata';
      if (method || metadata || updates || network) {
        if (req.method !== 'POST') throw fault('METHOD_NOT_ALLOWED', 405);
        const supplied = typeof req.headers['x-sidecar-token'] === 'string'
          ? Buffer.from(req.headers['x-sidecar-token']) : Buffer.alloc(0);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          throw fault('UNAUTHORIZED', 401);
        }
        const body = await readJson(req);
        const result = metadata
          ? { response: { conversationMetadata: { metadata: {} } } }
          : network ? await checkNetwork(body) : updates ? await checkUpdates(body) : await host[method](body);
        json(res, 200, result);
        return;
      }
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_sidecar/')) {
        throw fault('NOT_FOUND', 404);
      }
      if (req.method !== 'GET') throw fault('METHOD_NOT_ALLOWED', 405);
      if (url.pathname === '/bundle.js') {
        // Native plugin:// views do not reliably evaluate module scripts on all
        // hosts. Bundle our two fixed local sources into a classic async script.
        const [format, app] = await Promise.all([
          fs.readFile(path.join(staticDir, 'format.mjs'), 'utf8'),
          fs.readFile(path.join(staticDir, 'app.js'), 'utf8'),
        ]);
        const source = '(async function(){\n' + format.replace(/^export /gm, '') + '\n' +
          app.replace(/^import .*?;\s*/, '') + '\n})();\n';
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(source);
        return;
      }
      const asset = ASSETS.get(url.pathname);
      let file, contentType;
      if (url.pathname === '/preload.js') {
        file = preloadPath;
        contentType = 'application/javascript; charset=utf-8';
      } else if (url.pathname === '/logo.svg') {
        file = fileURLToPath(new URL('../assets/gemini.svg', import.meta.url));
        contentType = 'image/svg+xml; charset=utf-8';
      } else if (asset) {
        file = path.join(staticDir, asset[0]);
        contentType = asset[1];
      } else throw fault('NOT_FOUND', 404);
      let contents;
      try { contents = await fs.readFile(file); }
      catch { throw fault('NOT_FOUND', 404); }
      res.writeHead(200, {
        'content-type': contentType, 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      });
      res.end(contents);
    } catch (error) {
      const safe = publicError(error);
      if (!res.headersSent && !res.destroyed) json(res, safe.status, safe.body);
      else if (!res.destroyed) res.end();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  ownOrigin = 'http://127.0.0.1:' + server.address().port;
  let closePromise;
  return Object.freeze({
    url: ownOrigin,
    close() {
      closePromise ??= new Promise(resolve => {
        server.close(resolve);
        server.closeIdleConnections?.();
        const timeout = setTimeout(() => server.closeAllConnections?.(), 100);
        timeout.unref();
      });
      return closePromise;
    },
  });
}
