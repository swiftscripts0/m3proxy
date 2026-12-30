'use strict';

const nodeCrypto = require('node:crypto');

/**
 * Proxy helpers — build URLs for the shared proxy worker so any scraper can
 * serve manifests / fetch resources through it instead of hitting origins
 * directly, and hand back proxied stream URLs to clients.
 *
 * The worker exposes three endpoints with identical header handling:
 *
 *   /m3u8-proxy?url=<encoded>&headers=<encoded JSON>   HLS manifest proxy
 *   /mp4-proxy?url=<encoded>&headers=<encoded JSON>    mp4/progressive media proxy
 *   /fetch?url=<encoded>&headers=<encoded JSON>        general fetch proxy
 *   /ts-proxy?url=<encoded>&headers=<encoded JSON>     segment/binary proxy
 *
 * Set PROXY_AES_KEY (64 hex chars = 32 bytes, the SAME key the proxy uses) in
 * this backend's env and every helper returns an encrypted link instead:
 *   <base>/<random-looking letters>
 * Everything after the domain is opaque — the encrypted payload carries the
 * endpoint, the url and the headers in a compact binary format.
 * (AES-256-GCM, 12-byte random iv, Base52 A-Za-z — see encryptDataParam below;
 * it must match src/crypto.js in the proxy.)
 *
 * These helpers are pure URL builders: they never request the destination,
 * and they make no assumptions about how the worker rewrites or serves the
 * response.
 *
 * Usage:
 *   const { proxyM3U8, proxyFetch } = require('../proxy');
 *
 *   proxyM3U8('https://cdn.example.com/master.m3u8', { Referer: 'https://example.com/' });
 *   // -> <base>/m3u8-proxy?url=...&headers=...
 *
 *   proxyMP4('https://cdn.example.com/movie.mp4', { Referer: 'https://example.com/' });
 *   // -> <base>/mp4-proxy?url=...&headers=...
 *
 *   proxyFetch('https://api.example.com/data');
 *   // -> <base>/fetch?url=...&headers=%7B%7D
 */

/**
 * HTTP headers the worker should send when fetching the destination.
 * @typedef {Record<string, string>} ProxyHeaders
 */

/** Default worker origin. */
const DEFAULT_PROXY_BASE_URL = 'https://proxy.yflix.ru';

/**
 * Validate and normalize a proxy base URL: trims surrounding whitespace and
 * trailing slashes so endpoint paths can be appended verbatim.
 * @param {string} raw
 * @returns {string} Base URL without a trailing slash.
 * @throws {TypeError} If the base URL is missing or not http/https.
 */
function normalizeBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError(`proxy: invalid PROXY_BASE_URL: ${JSON.stringify(raw)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`proxy: PROXY_BASE_URL must be http(s) (got "${parsed.protocol}")`);
  }
  return trimmed;
}

/**
 * Central proxy configuration — the single place the worker base URL lives.
 * Override with the `PROXY_BASE_URL` env var if the worker ever moves.
 * @type {string}
 */
const PROXY_BASE_URL = normalizeBaseUrl(process.env.PROXY_BASE_URL || DEFAULT_PROXY_BASE_URL);

/**
 * Validate a destination URL and return it in absolute normalized form.
 * @param {string} url Original destination URL.
 * @returns {string} Absolute http/https URL.
 * @throws {TypeError} If the URL is missing or not a valid http/https URL.
 */
function validateDestination(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? '').trim());
  } catch {
    throw new TypeError(`proxy: invalid destination URL: ${JSON.stringify(url)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`proxy: destination must be an http(s) URL (got "${parsed.protocol}")`);
  }
  return parsed.href;
}

/**
 * Apply header defaults (empty object) and take a shallow copy so callers can
 * safely reuse their object afterwards.
 * @param {ProxyHeaders | undefined} headers
 * @returns {ProxyHeaders}
 */
function normalizeHeaders(headers) {
  return headers && typeof headers === 'object' ? { ...headers } : {};
}

/**
 * Serialize a query string — the single place encoding happens. Keys and
 * values (including the JSON-stringified headers) are encodeURIComponent'd,
 * matching the worker's required URL construction.
 * @param {Record<string, string>} params Raw (unencoded) query values.
 * @returns {string} `?a=1&b=2` — or an empty string when there are no params.
 */
function buildQuery(params) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * Validates the PROXY_AES_KEY env value; returns the key Buffer or null.
 * @returns {Buffer | null}
 */
function aesKey() {
  const hex = String(process.env.PROXY_AES_KEY || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const TOKEN_ENDPOINTS = new Map([
  [null, 0],
  ['/fetch', 1],
  ['/m3u8-proxy', 2],
  ['/mp4-proxy', 3],
  ['/ts-proxy', 4],
]);

function bytesToLetters(buf) {
  let n = 1n;
  for (let i = 0; i < buf.length; i++) {
    n = (n << 8n) | BigInt(buf[i]);
  }
  const chars = [];
  while (n > 0n) {
    chars.push(TOKEN_ALPHABET[Number(n % 52n)]);
    n /= 52n;
  }
  return chars.reverse().join('');
}

function packPayload(url, headers, endpoint) {
  const urlBuf = Buffer.from(url, 'utf8');
  if (urlBuf.length > 0xffff) throw new Error('proxy: url too long');

  const ep = endpoint || null;
  const epCode = TOKEN_ENDPOINTS.has(ep) ? TOKEN_ENDPOINTS.get(ep) : 255;
  const epBuf = epCode === 255 ? Buffer.from(ep, 'utf8') : null;
  if (epBuf && epBuf.length > 0xff) throw new Error('proxy: endpoint too long');

  const entries = headers && typeof headers === 'object' ? Object.entries(headers) : [];
  if (entries.length > 0xff) throw new Error('proxy: too many headers');

  let size = 1 + (epBuf ? 1 + epBuf.length : 0) + 2 + urlBuf.length + 1;
  const encodedHeaders = [];
  for (const [k, v] of entries) {
    const kb = Buffer.from(String(k), 'utf8');
    const vb = Buffer.from(String(v), 'utf8');
    if (kb.length > 0xff || vb.length > 0xffff) throw new Error('proxy: header too large');
    encodedHeaders.push([kb, vb]);
    size += 1 + kb.length + 2 + vb.length;
  }

  const out = Buffer.allocUnsafe(size);
  let o = 0;
  out[o++] = epCode;
  if (epBuf) {
    out[o++] = epBuf.length;
    epBuf.copy(out, o);
    o += epBuf.length;
  }
  out.writeUInt16BE(urlBuf.length, o);
  o += 2;
  urlBuf.copy(out, o);
  o += urlBuf.length;
  out[o++] = encodedHeaders.length;
  for (const [kb, vb] of encodedHeaders) {
    out[o++] = kb.length;
    kb.copy(out, o);
    o += kb.length;
    out.writeUInt16BE(vb.length, o);
    o += 2;
    vb.copy(out, o);
    o += vb.length;
  }
  return out;
}

/**
 * Encrypt a proxy payload into an opaque letter-only whole-path token (AES-256-GCM):
 *   token = base52(12-byte iv || ciphertext || 16-byte tag)
 * Must match src/crypto.js in the proxy exactly.
 * @param {string} url Absolute destination url.
 * @param {ProxyHeaders} headers Headers object (may be empty).
 * @param {string} endpoint Proxy endpoint path (e.g. "/m3u8-proxy").
 * @returns {string | null} Token, or null when PROXY_AES_KEY is not configured.
 */
function encryptDataParam(url, headers, endpoint) {
  const key = aesKey();
  if (!key) return null;
  const normalized = normalizeHeaders(headers);
  const plain = packPayload(url, normalized, endpoint);
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
  const raw = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return bytesToLetters(raw);
}

/**
 * Shared URL assembly for all endpoints — an opaque whole-path token when
 * PROXY_AES_KEY is set, plain url/headers links otherwise.
 * @param {string} endpoint Path with a leading slash (`/m3u8-proxy`, `/mp4-proxy`, `/fetch`).
 * @param {string} url Raw destination url.
 * @param {ProxyHeaders | undefined} headers Optional upstream headers.
 * @returns {string} The complete proxy URL.
 */
function proxyUrl(endpoint, url, headers) {
  const destination = validateDestination(url);
  const token = encryptDataParam(destination, headers, endpoint);
  if (token) return `${PROXY_BASE_URL}/${token}`;
  return `${PROXY_BASE_URL}${endpoint}${buildQuery({
    url: destination,
    headers: JSON.stringify(normalizeHeaders(headers)),
  })}`;
}

/**
 * Build a proxied HLS manifest URL:
 *
 *   `<base>/m3u8-proxy?url=<encoded>&headers=<encoded JSON>`
 *
 * The worker performs the fetch; nothing is requested from the destination here.
 *
 * @param {string} url Original M3U8 URL (http/https).
 * @param {ProxyHeaders} [headers] Optional headers the worker should send.
 * @returns {string} The complete proxy URL.
 * @throws {TypeError} If `url` is missing or not a valid http/https URL.
 */
function proxyM3U8(url, headers) {
  return proxyUrl('/m3u8-proxy', url, headers);
}

/**
 * Build a proxied MP4 URL:
 *
 *   `<base>/mp4-proxy?url=<encoded>&headers=<encoded JSON>`
 *
 * The worker follows redirects and forwards Range requests, so seeking works.
 * Nothing is requested from the destination here.
 *
 * @param {string} url Original MP4 URL (http/https).
 * @param {ProxyHeaders} [headers] Optional headers the worker should send.
 * @returns {string} The complete proxy URL.
 * @throws {TypeError} If `url` is missing or not a valid http/https URL.
 */
function proxyMP4(url, headers) {
  return proxyUrl('/mp4-proxy', url, headers);
}

/**
 * Build a general fetch-proxy URL:
 *
 *   `<base>/fetch?url=<encoded>&headers=<encoded JSON>`
 *
 * The worker performs the fetch; nothing is requested from the destination here.
 *
 * @param {string} url Original URL to fetch (http/https).
 * @param {ProxyHeaders} [headers] Optional headers the worker should send.
 * @returns {string} The complete proxy URL.
 * @throws {TypeError} If `url` is missing or not a valid http/https URL.
 */
function proxyFetch(url, headers) {
  return proxyUrl('/fetch', url, headers);
}

/**
 * Proxy returned stream/embed/subtitle URLs for client playback.
 * Disable with PROXY_STREAMS=0.
 * @type {boolean}
 */
const RETURN_VIA_PROXY = process.env.PROXY_STREAMS !== '0';

/**
 * Route scraper outbound requests through the proxy as well (so signed or
 * IP-locked resources bind to the worker). Disable with PROXY_FETCHES=0.
 * @type {boolean}
 */
const FETCH_VIA_PROXY = process.env.PROXY_FETCHES !== '0';

// startup visibility — one line showing the effective proxy configuration
console.log(`[proxy] base=${PROXY_BASE_URL} | returning=${RETURN_VIA_PROXY} | fetching=${FETCH_VIA_PROXY}`);

/**
 * Wrap an outbound scraper request. Returns the proxy URL, or the original
 * URL when fetch-proxying is disabled.
 * @param {string} url
 * @param {ProxyHeaders} [headers]
 * @returns {string}
 */
function proxiedRequest(url, headers) {
  return FETCH_VIA_PROXY ? proxyFetch(url, headers) : url;
}

/**
 * Wrap a returned media URL for client playback: HLS manifests go through the
 * HLS proxy (which rewrites nested playlist URLs), mp4 files through the mp4
 * proxy (redirects + Range/seek support), everything else (embeds, subtitles)
 * through the general fetch proxy. Returns the original URL when
 * return-proxying is disabled.
 * @param {string} url
 * @param {ProxyHeaders} [headers]
 * @param {boolean} isHls True for m3u8 manifests, false for everything else.
 * @returns {string}
 */
function proxiedStream(url, headers, isHls) {
  if (!RETURN_VIA_PROXY) return url;
  if (isHls) return proxyM3U8(url, headers);
  if (/\.mp4($|[?#])/i.test(url)) return proxyMP4(url, headers);
  return proxyFetch(url, headers);
}

module.exports = {
  proxyM3U8,
  proxyMP4,
  proxyFetch,
  encryptDataParam,
  PROXY_BASE_URL,
  RETURN_VIA_PROXY,
  FETCH_VIA_PROXY,
  proxiedRequest,
  proxiedStream,
};

