// Rewrites m3u8 playlists so that every resource they reference goes back
// through this proxy, carrying the same custom headers along the way.
import { buildProxiedUrl, guessEndpoint, resolveUrl } from './utils.js';

// Matches URI="..." / URI='...' attributes in HLS tags (also SERVER-URI etc).
const URI_ATTRIBUTE = /\bURI\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function endpointForTag(tag, uri) {
  switch (tag) {
    // Tags whose URI points at another playlist.
    case '#EXT-X-MEDIA':
    case '#EXT-X-I-FRAME-STREAM-INF':
    case '#EXT-X-RENDITION-REPORT':
      return '/m3u8-proxy';
    // Plain data files (usually .json) -> forwarded untouched by /fetch.
    case '#EXT-X-SESSION-DATA':
      return '/fetch';
    // Segments, init sections and encryption keys -> binary passthrough.
    case '#EXT-X-KEY':
    case '#EXT-X-SESSION-KEY':
    case '#EXT-X-MAP':
    case '#EXT-X-PART':
    case '#EXT-X-PRELOAD-HINT':
      return '/ts-proxy';
    default:
      // Unknown tag: fall back to the file extension.
      return guessEndpoint(uri);
  }
}

/** Absolute http(s) url for a playlist reference, or null to leave it alone. */
function absoluteUrl(baseUrl, value) {
  const link = value.trim();
  if (!link) return null;
  // Leave non-http schemes (skd://, data:, blob:, ...) untouched.
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(link);
  if (scheme && !/^https?:/i.test(scheme[0])) return null;
  return resolveUrl(baseUrl, link);
}

// Raw subtitle file extensions that cannot be served as an #EXT-X-MEDIA playlist.
const SUBTITLE_FILE = /\.(?:vtt|srt|ass|ssa|ttml)($|[?#])/i;

async function rewriteTagLine(line, baseUrl, link, origin) {
  const colon = line.indexOf(':');
  const tag = (colon === -1 ? line : line.slice(0, colon)).toUpperCase();
  // #EXT-X-MEDIA:TYPE=SUBTITLES entries whose URI is a raw subtitle file get
  // rewritten with &wrapVtt=1 so /m3u8-proxy serves them wrapped in a minimal
  // #EXTM3U playlist — hls.js otherwise fails fatally with
  // "levelParsingError: Missing format identifier #EXTM3U".
  const wrapSubtitles = tag === '#EXT-X-MEDIA' && /TYPE=SUBTITLES/i.test(line);
  const matches = [...line.matchAll(URI_ATTRIBUTE)];
  if (matches.length === 0) return line;

  // URIs are rewritten (and encrypted) concurrently, then stitched back in order.
  const parts = await Promise.all(matches.map(async (match) => {
    const value = match[1] !== undefined ? match[1] : match[2];
    const absolute = absoluteUrl(baseUrl, value);
    if (!absolute) return match[0];
    const extraQuery = wrapSubtitles && SUBTITLE_FILE.test(value) ? 'wrapVtt=1' : null;
    const proxied = await buildProxiedUrl(origin, endpointForTag(tag, value), absolute, link, extraQuery);
    return `URI="${proxied}"`;
  }));

  let out = '';
  let last = 0;
  for (let i = 0; i < matches.length; i++) {
    out += line.slice(last, matches[i].index);
    last = matches[i].index + matches[i][0].length;
    out += parts[i];
  }
  return out + line.slice(last);
}

/**
 * Rewrites a playlist:
 * - relative links (`seg-1.ts`, `/abs/seg-2.ts`, `../x.json`) are resolved
 *   against `baseUrl` (the url the playlist was fetched from)
 * - `.m3u8` links -> /m3u8-proxy, `.json` links -> /fetch, everything else -> /ts-proxy
 * - the original `headers` query param is carried into every rewritten url
 */
/**
 * Rewrites a playlist:
 * - relative links (`seg-1.ts`, `/abs/seg-2.ts`, `../x.json`) are resolved
 *   against `baseUrl` (the url the playlist was fetched from)
 * - `.m3u8` links -> /m3u8-proxy, `.json` links -> /fetch, everything else -> /ts-proxy
 * - `link` carries the request's link mode: plain (`rawHeaders`) or encrypted
 *   (`seal` -> every rewritten url becomes an opaque ?data= token)
 */
export async function rewritePlaylist({ baseUrl, link, origin, playlist }) {
  // Lines are independent — rewrite (and encrypt) them concurrently.
  const rewritten = await Promise.all(
    playlist.split(/\r?\n/).map((rawLine) => rewriteLine(rawLine, baseUrl, link, origin)),
  );
  return rewritten.join('\n');
}

async function rewriteLine(rawLine, baseUrl, link, origin) {
  const line = rawLine.trim();
  if (!line) return '';
  if (line.startsWith('#')) return rewriteTagLine(line, baseUrl, link, origin);
  // Bare lines are segments or sub-playlists; the extension decides the endpoint.
  const absolute = absoluteUrl(baseUrl, line);
  return absolute ? buildProxiedUrl(origin, guessEndpoint(line), absolute, link) : line;
}
