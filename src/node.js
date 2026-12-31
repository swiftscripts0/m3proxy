// Node.js HTTP server entrypoint for cfprox (VPS / self-hosted deployments).
// Reuses the exact same Web Fetch router and handlers as the Cloudflare Worker.
import http from 'node:http';
import { Readable, pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import worker from './index.js';

function firstHeaderValue(value) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string') return '';
  return value.split(',')[0].trim();
}

/**
 * Converts a Node.js IncomingMessage into a standard Web Request, preserving
 * X-Forwarded-Proto / X-Forwarded-Host so rewritten playlist URLs use the
 * public origin when running behind a reverse proxy (Nginx, Caddy, etc.).
 */
export function toWebRequest(req, fallbackHost = '127.0.0.1:8787', signal) {
  const proto = firstHeaderValue(req.headers['x-forwarded-proto']) || (req.socket?.encrypted ? 'https' : 'http');
  const host = firstHeaderValue(req.headers['x-forwarded-host']) || req.headers.host || fallbackHost;
  const rawPath = req.url || '/';
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }

  return new Request(`${proto}://${host}${path}`, {
    method: req.method || 'GET',
    headers,
    signal,
  });
}

/** Streams a Web Response back to a Node.js ServerResponse. */
export function sendWebResponse(webResponse, req, res) {
  if (res.destroyed || res.writableEnded) {
    if (webResponse.body) webResponse.body.cancel().catch(() => {});
    return;
  }

  res.statusCode = webResponse.status;
  if (webResponse.statusText) res.statusMessage = webResponse.statusText;

  for (const [name, value] of webResponse.headers.entries()) {
    res.appendHeader(name, value);
  }

  if (req.method === 'HEAD' || !webResponse.body) {
    // Release the upstream connection immediately for HEAD requests.
    if (req.method === 'HEAD' && webResponse.body) webResponse.body.cancel().catch(() => {});
    res.end();
    return;
  }

  pipeline(Readable.fromWeb(webResponse.body), res, () => {});
}

/** Creates a Node.js http.Server backed by the cfprox worker handler. */
export function createNodeServer({ env = process.env, fallbackHost } = {}) {
  const ctx = {
    waitUntil(promise) {
      Promise.resolve(promise).catch(() => {});
    },
  };

  const server = http.createServer(async (req, res) => {
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once('close', onClose);

    try {
      const webRequest = toWebRequest(req, fallbackHost, ac.signal);
      const webResponse = await worker.fetch(webRequest, env, ctx);
      sendWebResponse(webResponse, req, res);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(502, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        });
        res.end(JSON.stringify({ error: `Proxy failed: ${err?.message || String(err)}` }));
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    } finally {
      res.off('close', onClose);
    }
  });

  // Match typical Nginx keep-alive timeouts to avoid premature socket resets.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}

const entryPath = process.env.pm_exec_path || process.argv[1];
const isMain = entryPath && import.meta.url === pathToFileURL(entryPath).href;
if (isMain) {
  const envResult = dotenv.config({ quiet: true });
  const envStatus = envResult.error
    ? (envResult.error.code === 'ENOENT' ? 'no .env file found, using process environment' : `failed to load .env: ${envResult.error.message}`)
    : `.env loaded and read (${Object.keys(envResult.parsed || {}).length} vars)`;

  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '0.0.0.0';
  const server = createNodeServer({ fallbackHost: `${host}:${port}` });

  server.listen(port, host, () => {
    console.log(`cfprox listening on http://${host}:${port} (${envStatus})`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
