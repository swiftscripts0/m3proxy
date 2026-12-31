// GET /m3u8-proxy?url=<playlist>&headers=<json>[&wrapVtt=1]
//
// Fetches an m3u8 playlist, rewrites every resource inside it so it comes back
// through this proxy (segments -> /ts-proxy, sub-playlists and audio renditions
// -> /m3u8-proxy, json/data files -> /fetch) and returns the rewritten playlist.
// If the url turns out not to be a playlist (e.g. a raw audio file used as a
// rendition), the body is passed through untouched instead.
// With &wrapVtt=1, a raw subtitle file (.vtt/.srt/...) is wrapped in a minimal
// #EXTM3U playlist so hls.js can load it as a subtitle track instead of failing
// with "levelParsingError: Missing format identifier #EXTM3U".
import {
  buildProxiedUrl,
  buildUpstreamHeaders,
  cacheMatch,
  cachePut,
  errorResponse,
  fetchUpstream,
  guessContentType,
  isAutoDecodedEncoding,
  parseProxyRequest,
  passthroughHeaders,
  withCors,
} from '../utils.js';
import { rewritePlaylist } from '../rewrite.js';

const PLAYLIST_SNIFF = /^\uFEFF?\s*#EXTM3U/i;
const PLAYLIST_CONTENT_TYPE = 'application/vnd.apple.mpegurl';

// Live playlists change constantly, so only cache briefly unless upstream says otherwise.
const DEFAULT_CACHE_CONTROL = 'public, max-age=6';

export async function handleM3u8Proxy(request, env, ctx) {
  const { origin, searchParams } = new URL(request.url);
  const parsed = await parseProxyRequest(request, env);
  if (parsed.error) return errorResponse(parsed.error, 400);
  // &wrapVtt=1 -> serve a raw subtitle file as a wrapped HLS playlist (see header).
  const wrapSubtitles = searchParams.get('wrapVtt') === '1';

  const cached = await cacheMatch(ctx, request);
  if (cached) return withCors(cached);

  const upstream = await fetchUpstream(parsed.target.toString(), {
    method: 'GET',
    headers: buildUpstreamHeaders(parsed.headers),
    redirect: 'follow',
  }, request.signal);

  if (!upstream.ok) {
    const headers = passthroughHeaders(upstream.headers);
    headers.set('cache-control', 'no-store');
    return withCors(new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    }));
  }

  const cacheControl = upstream.headers.get('cache-control') || DEFAULT_CACHE_CONTROL;
  const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
  const contentEncoding = (upstream.headers.get('content-encoding') || '').toLowerCase();

  // If upstream used an encoding we cannot read as text, just stream the bytes.
  if (contentEncoding && !isAutoDecodedEncoding(contentEncoding)) {
    const headers = passthroughHeaders(upstream.headers);
    if (!headers.has('cache-control')) headers.set('cache-control', cacheControl);
    return withCors(new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    }));
  }

  const text = await upstream.text();
  const baseUrl = upstream.url || parsed.target.toString();

  let response;
  if (PLAYLIST_SNIFF.test(text) || contentType.includes('mpegurl')) {
    const body = await rewritePlaylist({ baseUrl, link: parsed, origin, playlist: text });
    response = new Response(body, {
      status: 200,
      headers: { 'content-type': PLAYLIST_CONTENT_TYPE, 'cache-control': cacheControl },
    });
  } else if (wrapSubtitles) {
    // Raw subtitle file requested as a subtitle playlist: wrap it in a minimal
    // single-segment VOD playlist whose only segment is the proxied raw
    // subtitle (no wrapVtt flag -> served as plain WebVTT/SRT text).
    const segmentUrl = await buildProxiedUrl(origin, '/m3u8-proxy', baseUrl, parsed);
    response = new Response(subtitlePlaylistFor(segmentUrl), {
      status: 200,
      headers: { 'content-type': PLAYLIST_CONTENT_TYPE, 'cache-control': cacheControl },
    });
  } else {
    // Not actually a playlist: hand the body back exactly as we got it.
    const headers = passthroughHeaders(upstream.headers);
    if (!headers.has('content-type')) {
      headers.set('content-type', guessContentType(baseUrl) || 'application/octet-stream');
    }
    headers.set('cache-control', cacheControl);
    response = new Response(text, { status: 200, headers });
  }

  withCors(response);
  cachePut(ctx, request, response);
  return response;
}

// Minimal valid HLS subtitle playlist wrapping a raw subtitle file: a VOD with
// a single 99999s segment. Exactly the shape hls.js expects from
// #EXT-X-MEDIA:TYPE=SUBTITLES tracks.
function subtitlePlaylistFor(segmentUrl) {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:99999',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:99999.0,',
    segmentUrl,
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
}
