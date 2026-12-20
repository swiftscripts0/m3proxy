// cfprox — a small m3u8 / generic proxy for Cloudflare Workers.
//
// Endpoints (all take ?url=<target>&headers=<json object with extra upstream headers>):
//   /fetch       — forwards any response untouched (html renders as a page, json as json, ...)
//   /m3u8-proxy  — fetches a playlist and rewrites every url inside it back through this proxy
//   /mp4-proxy   — streams mp4 files (follows redirects, Range/seek support)
//   /ts-proxy    — streams segments / keys / init sections / any binary through the proxy
import { handleFetchProxy } from './handlers/fetch.js';
import { handleM3u8Proxy } from './handlers/m3u8.js';
import { handleMp4Proxy } from './handlers/mp4.js';
import { handleTsProxy } from './handlers/ts.js';
import { decryptToken } from './crypto.js';
import { corsPreflight, errorResponse, withCors } from './utils.js';

const ROUTES = {
  '/fetch': handleFetchProxy,
  '/m3u8-proxy': handleM3u8Proxy,
  '/mp4-proxy': handleMp4Proxy,
  '/ts-proxy': handleTsProxy,
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return corsPreflight();

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || url.pathname;
    const route = ROUTES[pathname];

    if (!route) {
      if (pathname === '/' && request.method === 'GET') return indexResponse(url.origin);

      // Not a known route: treat the whole path as an encrypted link token
      // (/v1.<iv>.<ciphertext>) whose payload carries the endpoint, url and
      // headers — everything after the domain is opaque.
      const sealed = await unwrapSealedPath(request, url, pathname, env);
      if (sealed.error) return errorResponse(sealed.error, sealed.status);
      if (!sealed.request) {
        return errorResponse(`Unknown endpoint "${url.pathname}". Use /fetch, /m3u8-proxy, /mp4-proxy, /ts-proxy or an encrypted link.`, 404);
      }
      return runRoute(sealed.request, sealed.route, request.method, env, ctx);
    }

    return runRoute(request, route, request.method, env, ctx);
  },
};

/** Shared dispatch: method check, HEAD conversion and error wrapping. */
async function runRoute(request, route, method, env, ctx) {
  if (method !== 'GET' && method !== 'HEAD') {
    return errorResponse('Only GET and HEAD requests are supported.', 405);
  }
  try {
    const response = await route(request, env, ctx);
    if (method === 'HEAD') {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    return response;
  } catch (err) {
    return errorResponse(`Proxy failed: ${err && err.message ? err.message : String(err)}`, 502);
  }
}

/**
 * Decrypts an encrypted path link. The whole path after the domain is one
 * opaque token: /v1.<iv>.<ciphertext> -> { endpoint, url, headers }.
 *
 * Returns { request, route } where the internal request points at the real
 * endpoint with the token kept in ?data= (so handlers know the link was
 * encrypted and re-encrypt every rewritten child url). Plaintext query flags
 * (e.g. wrapVtt=1) and the original request headers (e.g. Range) ride along.
 *
 * Returns { error, status } on decrypt/dispatch failure, or { request: null }
 * when the path is not token-shaped at all.
 */
async function unwrapSealedPath(request, url, pathname, env) {
  const token = pathname.replace(/^\/+/, '');
  if (!/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return { request: null };

  const secret = env && env.PROXY_AES_KEY;
  if (!secret) {
    return { error: 'Encrypted link received but PROXY_AES_KEY is not configured on this proxy.', status: 400 };
  }

  let payload;
  try {
    payload = await decryptToken(secret, token);
  } catch {
    return { error: 'Could not decrypt the encrypted link (wrong key or tampered token).', status: 400 };
  }

  const route = ROUTES[payload.endpoint];
  if (!route) {
    return { error: `Encrypted link points at unknown endpoint "${payload.endpoint}".`, status: 400 };
  }

  const inner = new URL(payload.endpoint, url.origin);
  inner.searchParams.set('data', token);
  for (const [name, value] of url.searchParams) inner.searchParams.append(name, value);

  return {
    route,
    request: new Request(inner.toString(), { method: request.method, headers: request.headers }),
  };
}

// Tiny usage helper served on the root path.
function indexResponse(origin) {
  const headers = encodeURIComponent(JSON.stringify({ Referer: 'https://example.com/' }));
  return withCors(new Response(JSON.stringify({
    name: 'cfprox',
    endpoints: {
      '/fetch': `${origin}/fetch?url=${encodeURIComponent('https://example.com/video/page.html')}&headers=${headers}`,
      '/m3u8-proxy': `${origin}/m3u8-proxy?url=${encodeURIComponent('https://example.com/video/master.m3u8')}&headers=${headers}`,
      '/mp4-proxy': `${origin}/mp4-proxy?url=${encodeURIComponent('https://example.com/video/movie.mp4')}&headers=${headers}`,
      '/ts-proxy': `${origin}/ts-proxy?url=${encodeURIComponent('https://example.com/video/seg-1.ts')}&headers=${headers}`,
    },
    notes: [
      'headers is optional: encodeURIComponent(JSON.stringify({ "Referer": "...", "User-Agent": "..." }))',
      'custom headers are forwarded upstream and carried into every rewritten playlist url',
      'encrypted links: everything after the domain is one opaque /v1.<iv>.<ciphertext> path token (AES-256-GCM, PROXY_AES_KEY) — endpoint, url and headers all live inside; rewritten child urls are re-encrypted automatically',
    ],
  }, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8' } }));
}
