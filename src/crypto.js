// Lightweight AES-256-GCM link encryption for proxy urls.
//
// Wire format (identical across the Cloudflare Worker, the Node server and any
// backend that builds encrypted links):
//
//   token := base52(iv[12] || ciphertext || tag[16])
//
//   - Pure letters only ([A-Za-z]+): no version prefix, no dots, no symbols.
//   - AES-256-GCM with a random 96-bit (12-byte) IV and 128-bit (16-byte) tag.
//   - Compact binary plaintext:
//       [endpointCode:1][?customEndpoint][urlLen:2][urlBytes][hdrCount:1]([nameLen:1][name][valLen:2][val])*
//   - Base52 alphabet: A-Za-z (with a 0x01 sentinel byte to preserve leading zeros).
//
// The key lives in PROXY_AES_KEY (64 hex chars = 32 bytes = AES-256) on the
// proxy and on whatever backend builds the links. Web Crypto (crypto.subtle) is
// used so the exact same code runs on Cloudflare Workers and Node.js 18+.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const CHAR_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < 52; i++) CHAR_MAP[ALPHABET.charCodeAt(i)] = i;

const ENDPOINTS = [null, '/fetch', '/m3u8-proxy', '/mp4-proxy', '/ts-proxy'];
const ENDPOINT_TO_CODE = new Map(ENDPOINTS.map((ep, idx) => [ep, idx]));

let cachedKey = null;
let cachedKeySource = null;

function bytesToLetters(bytes) {
  let n = 1n;
  for (let i = 0; i < bytes.length; i++) {
    n = (n << 8n) | BigInt(bytes[i]);
  }
  const chars = [];
  while (n > 0n) {
    chars.push(ALPHABET[Number(n % 52n)]);
    n /= 52n;
  }
  return chars.reverse().join('');
}

function lettersToBytes(str) {
  if (typeof str !== 'string' || str.length < 40) throw new Error('malformed token');
  let n = 0n;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const idx = code < 128 ? CHAR_MAP[code] : -1;
    if (idx === -1) throw new Error('malformed token');
    n = n * 52n + BigInt(idx);
  }
  const rev = [];
  while (n > 1n) {
    rev.push(Number(n & 0xffn));
    n >>= 8n;
  }
  if (n !== 1n) throw new Error('malformed token');
  rev.reverse();
  return new Uint8Array(rev);
}

function packPayload(url, headers, endpoint) {
  const urlBytes = encoder.encode(url);
  if (urlBytes.length > 0xffff) throw new Error('url too long');

  const ep = endpoint || null;
  const epCode = ENDPOINT_TO_CODE.has(ep) ? ENDPOINT_TO_CODE.get(ep) : 255;
  const epBytes = epCode === 255 ? encoder.encode(ep) : null;
  if (epBytes && epBytes.length > 0xff) throw new Error('endpoint too long');

  const entries = headers && typeof headers === 'object' ? Object.entries(headers) : [];
  if (entries.length > 0xff) throw new Error('too many headers');

  let size = 1 + (epBytes ? 1 + epBytes.length : 0) + 2 + urlBytes.length + 1;
  const encodedHeaders = [];
  for (const [k, v] of entries) {
    const kb = encoder.encode(String(k));
    const vb = encoder.encode(String(v));
    if (kb.length > 0xff || vb.length > 0xffff) throw new Error('header too large');
    encodedHeaders.push([kb, vb]);
    size += 1 + kb.length + 2 + vb.length;
  }

  const buf = new Uint8Array(size);
  let o = 0;
  buf[o++] = epCode;
  if (epBytes) {
    buf[o++] = epBytes.length;
    buf.set(epBytes, o);
    o += epBytes.length;
  }
  buf[o++] = (urlBytes.length >>> 8) & 0xff;
  buf[o++] = urlBytes.length & 0xff;
  buf.set(urlBytes, o);
  o += urlBytes.length;
  buf[o++] = encodedHeaders.length;
  for (const [kb, vb] of encodedHeaders) {
    buf[o++] = kb.length;
    buf.set(kb, o);
    o += kb.length;
    buf[o++] = (vb.length >>> 8) & 0xff;
    buf[o++] = vb.length & 0xff;
    buf.set(vb, o);
    o += vb.length;
  }
  return buf;
}

function unpackPayload(buf) {
  let o = 0;
  if (buf.length < 4) throw new Error('malformed payload');
  const epCode = buf[o++];
  let endpoint;
  if (epCode === 255) {
    const epLen = buf[o++];
    if (o + epLen > buf.length) throw new Error('malformed payload');
    endpoint = decoder.decode(buf.subarray(o, o + epLen));
    o += epLen;
  } else if (epCode < ENDPOINTS.length) {
    endpoint = ENDPOINTS[epCode];
  } else {
    throw new Error('malformed payload');
  }

  if (o + 2 > buf.length) throw new Error('malformed payload');
  const urlLen = (buf[o++] << 8) | buf[o++];
  if (o + urlLen + 1 > buf.length) throw new Error('malformed payload');
  const url = decoder.decode(buf.subarray(o, o + urlLen));
  o += urlLen;

  const hdrCount = buf[o++];
  const headers = {};
  for (let i = 0; i < hdrCount; i++) {
    if (o + 1 > buf.length) throw new Error('malformed payload');
    const kLen = buf[o++];
    if (o + kLen + 2 > buf.length) throw new Error('malformed payload');
    const k = decoder.decode(buf.subarray(o, o + kLen));
    o += kLen;
    const vLen = (buf[o++] << 8) | buf[o++];
    if (o + vLen > buf.length) throw new Error('malformed payload');
    headers[k] = decoder.decode(buf.subarray(o, o + vLen));
    o += vLen;
  }
  if (o !== buf.length) throw new Error('malformed payload');
  return { url, headers, endpoint };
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
 * Encrypts a proxy link payload into an opaque letter-only token.
 * @param {string} secret PROXY_AES_KEY (64 hex chars).
 * @param {string} url Absolute target url.
 * @param {Record<string, string>} [headers] Custom upstream headers (may be empty).
 * @param {string} [endpoint] Proxy endpoint path (e.g. "/m3u8-proxy"); embedded
 *   in the payload so the token can be used as a whole-path link.
 * @returns {Promise<string>} Pure [A-Za-z]+ token.
 */
export async function encryptToken(secret, url, headers, endpoint) {
  const key = await getKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = packPayload(url, headers, endpoint);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const raw = new Uint8Array(12 + encrypted.length);
  raw.set(iv, 0);
  raw.set(encrypted, 12);
  return bytesToLetters(raw);
}

/**
 * Decrypts a token back into { url, headers, endpoint }.
 * `endpoint` is null when the payload did not carry one (e.g. ?data= links).
 * Throws when the token is malformed, was made with a different key, or was
 * tampered with (GCM auth tag mismatch).
 */
export async function decryptToken(secret, token) {
  const raw = lettersToBytes(String(token || ''));
  if (raw.length < 29) throw new Error('malformed token');
  const key = await getKey(secret);
  const iv = raw.subarray(0, 12);
  const encrypted = raw.subarray(12);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted);
  return unpackPayload(new Uint8Array(plain));
}
