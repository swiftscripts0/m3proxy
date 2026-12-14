// Shared helpers used by every proxy endpoint.

// Headers that are never forwarded to the upstream server.
// accept-encoding is dropped on purpose: the Workers runtime then decompresses
// upstream gzip/br responses for us, keeping body and headers consistent.
const SKIPPED_REQUEST_HEADERS = new Set([
  'host',
  'accept-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'expect',
]);

// Headers stripped from upstream responses before they are returned to the
// client. Security headers are dropped so pages/images can be embedded anywhere.
const SKIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'set-cookie',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
]);

// Encodings the Workers runtime decompresses automatically before we ever see
// the body (so Content-Encoding/Content-Length no longer describe the bytes).
const AUTO_DECODED_ENCODINGS = /^(?:gzip|deflate|br)$/i;

// Fallback content types for responses that arrive without a Content-Type.
const EXTENSION_TYPES = {
  json: 'application/json',
  m3u8: 'application/vnd.apple.mpegurl',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xml: 'application/xml',
  txt: 'text/plain; charset=utf-8',
  vtt: 'text/vtt',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/**
 * Parses `?url=<target>&headers=<json>` from the incoming request.
 * Returns `{ target, headers, rawHeaders }` or `{ error }`.
 * `rawHeaders` is the original headers query param (or null) — it is what gets
 * embedded into every rewritten playlist url so the whole chain uses the same
 * upstream headers.
 */
export function parseProxyRequest(request) {
  const { searchParams } = new URL(request.url);

  const rawUrl = searchParams.get('url');
  if (!rawUrl) return { error: 'Missing required "url" query parameter.' };

  // Tolerate protocol-relative urls like //host/path.
  const normalized = rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl;

  let target;
  try {
    target = new URL(normalized);
  } catch {
    return { error: 'Invalid "url" query parameter.' };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { error: 'Only http and https urls can be proxied.' };
  }

  const rawHeaders = searchParams.get('headers') || null;
  let headers = {};
  if (rawHeaders) {
    try {
      const parsed = JSON.parse(rawHeaders);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) headers = parsed;
    } catch {
      // Bad json -> just proxy without the custom headers.
    }
  }

  return { target, headers, rawHeaders };
}

/**
 * Turns the json headers from the url into an upstream Headers object.
 * `extra` (optional) merges additional single-value headers on top (e.g. Range).
 */
export function buildUpstreamHeaders(headerObj, extra) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(headerObj || {})) {
    if (!name || !name.trim() || SKIPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item != null) headers.append(name, String(item));
    } else if (value != null) {
      headers.set(name, String(value));
    }
  }
  for (const [name, value] of Object.entries(extra || {})) {
    if (value != null) headers.set(name, String(value));
  }
  return headers;
}

/** True if the runtime decompresses this content-encoding automatically. */
export function isAutoDecodedEncoding(encoding) {
  return AUTO_DECODED_ENCODINGS.test(encoding || '');
}

/** Resolves a link from a playlist/response against the url it came from. */
export function resolveUrl(baseUrl, link) {
  try {
    return new URL(link, baseUrl).toString();
  } catch {
    return null;
  }
}

/** Picks which proxy endpoint a referenced file should go through. */
export function guessEndpoint(link) {
  const path = link.split('#')[0].split('?')[0].toLowerCase();
  if (path.endsWith('.m3u8')) return '/m3u8-proxy';
  if (path.endsWith('.json')) return '/fetch';
  return '/ts-proxy';
}

/**
 * Builds a url pointing back at this proxy, in the format:
 * <origin><endpoint>?url=<encodeURIComponent(target)>&headers=<encodeURIComponent(json)>
 * `extraQuery` (optional) appends extra raw query params, e.g. "wrapVtt=1".
 */
export function buildProxyUrl(origin, endpoint, targetUrl, rawHeaders, extraQuery) {
  let proxied = `${origin}${endpoint}?url=${encodeURIComponent(targetUrl)}`;
  if (rawHeaders) proxied += `&headers=${encodeURIComponent(rawHeaders)}`;
  if (extraQuery) proxied += `&${extraQuery}`;
  return proxied;
}

/** Copies upstream response headers, dropping hop-by-hop/security ones. */
export function passthroughHeaders(upstreamHeaders) {
  const headers = new Headers();
  for (const [name, value] of upstreamHeaders.entries()) {
    if (!SKIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
  }
  // If the runtime decompressed the body for us, these no longer describe it.
  if (isAutoDecodedEncoding(upstreamHeaders.get('content-encoding'))) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  return headers;
}

/** Guesses a content type from the url when upstream did not send one. */
export function guessContentType(url) {
  const match = /\.([a-z0-9]+)$/i.exec(url.split('#')[0].split('?')[0]);
  return match ? EXTENSION_TYPES[match[1].toLowerCase()] || null : null;
}

/** Adds permissive CORS headers to a response (in place) and returns it. */
export function withCors(response) {
  response.headers.set('access-control-allow-origin', '*');
  response.headers.set('access-control-allow-methods', 'GET, HEAD, OPTIONS');
  response.headers.set('access-control-allow-headers', '*');
  response.headers.set('access-control-expose-headers', '*');
  return response;
}

export function corsPreflight() {
  return withCors(new Response(null, { status: 204, headers: { 'access-control-max-age': '86400' } }));
}

export function errorResponse(message, status = 400) {
  return withCors(new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  }));
}

// Edge caching via the Cloudflare Cache API. No-ops outside the Workers runtime
// (local unit tests) and never lets cache failures break the proxy.
export async function cacheMatch(ctx, request) {
  try {
    if (!ctx || typeof caches === 'undefined') return null;
    return await caches.default.match(request);
  } catch {
    return null;
  }
}

export function cachePut(ctx, request, response) {
  try {
    if (!ctx || typeof ctx.waitUntil !== 'function' || typeof caches === 'undefined') return;
    ctx.waitUntil(caches.default.put(request, response.clone()));
  } catch {
    // Cache failures must never break the proxy.
  }
}
