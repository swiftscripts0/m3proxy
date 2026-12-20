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
      return errorResponse(`Unknown endpoint "${url.pathname}". Use /fetch, /m3u8-proxy, /mp4-proxy or /ts-proxy.`, 404);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return errorResponse('Only GET and HEAD requests are supported.', 405);
    }

    try {
      const response = await route(request, env, ctx);
      if (request.method === 'HEAD') {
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
  },
};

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
      'encrypted links: use ?data=<token> (AES-256-GCM, PROXY_AES_KEY) instead of url/headers — rewritten urls are re-encrypted automatically',
    ],
  }, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8' } }));
}
