// AES-256-GCM link encryption for proxy urls ("data" query parameter).
//
// Wire format (identical across the Cloudflare Worker, the Node server and any
// backend that builds encrypted links):
//
//   token := "v1." base64url(iv) "." base64url(ciphertext || tag)
//
//   - AES-256-GCM, 96-bit (12 byte) random iv per token, 128-bit auth tag
//   - plaintext: compact JSON {"u":"<absolute url>","h":{...headers},"e":"/endpoint"}
//     ("h" is omitted when there are no custom headers; "e" is the proxy
//      endpoint and is present when the token is used as a whole-path link:
//      https://host/<token> — everything after the domain is opaque)
//   - base64url: RFC 4648 §5 alphabet (+/ -> -_), no padding
//
// The key never leaves the server: it lives in PROXY_AES_KEY (hex, 64 chars =
// 32 bytes = AES-256) on the proxy and on whatever backend builds the links.
// Web Crypto (crypto.subtle) is used so the exact same code runs on
// Cloudflare Workers and Node.js 18+ with zero dependencies.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedKey = null;
let cachedKeySource = null;

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(text) {
  let base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) base64 += '=';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** Imports the hex key as an AES-GCM CryptoKey (cached per key value). */
function getKey(secret) {
  if (cachedKey && cachedKeySource === secret) return cachedKey;
  const hex = String(secret || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return Promise.reject(new Error('PROXY_AES_KEY must be 64 hex characters (32 bytes / AES-256).'));
  }
  cachedKeySource = secret;
  cachedKey = crypto.subtle.importKey('raw', hexToBytes(hex), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return cachedKey;
}

/**
 * Encrypts a proxy link payload into an opaque token.
 * @param {string} secret PROXY_AES_KEY (64 hex chars).
 * @param {string} url Absolute target url.
 * @param {Record<string, string>} [headers] Custom upstream headers (may be empty).
 * @param {string} [endpoint] Proxy endpoint path (e.g. "/m3u8-proxy"); embedded
 *   in the payload so the token can be used as a whole-path link.
 * @returns {Promise<string>} "v1.<iv>.<ciphertext+tag>" token.
 */
export async function encryptToken(secret, url, headers, endpoint) {
  const key = await getKey(secret);
  const hasHeaders = headers && typeof headers === 'object' && Object.keys(headers).length > 0;
  const payload = { u: url };
  if (hasHeaders) payload.h = headers;
  if (endpoint) payload.e = endpoint;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(JSON.stringify(payload)),
  );
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

/**
 * Decrypts a token back into { url, headers, endpoint }.
 * `endpoint` is null when the payload did not carry one (e.g. ?data= links).
 * Throws when the token is malformed, was made with a different key, or was
 * tampered with (GCM auth tag mismatch).
 */
export async function decryptToken(secret, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('malformed token');
  const key = await getKey(secret);
  const iv = base64UrlToBytes(parts[1]);
  const encrypted = base64UrlToBytes(parts[2]);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted);
  const payload = JSON.parse(decoder.decode(plain));
  if (!payload || typeof payload.u !== 'string') throw new Error('malformed payload');
  return {
    url: payload.u,
    headers: payload.h && typeof payload.h === 'object' && !Array.isArray(payload.h) ? payload.h : {},
    endpoint: typeof payload.e === 'string' ? payload.e : null,
  };
}
