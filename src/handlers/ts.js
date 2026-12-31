// GET /ts-proxy?url=<segment|key|init|any media file>&headers=<json>
//
// Streams binary media through the proxy (ts segments, mp4 init sections,
// keys, images, ...). As a safety net, if the response turns out to be another
// playlist (e.g. a variant without a .m3u8 extension) it is rewritten exactly
// like /m3u8-proxy would do instead of being passed through raw.
import {
  buildUpstreamHeaders,
  cacheMatch,
  cachePut,
  errorResponse,
  fetchUpstream,
  parseProxyRequest,
  passthroughHeaders,
  withCors,
} from '../utils.js';
import { rewritePlaylist } from '../rewrite.js';

const PLAYLIST_CONTENT_TYPE = 'application/vnd.apple.mpegurl';
const DEFAULT_CACHE_CONTROL = 'public, max-age=86400';

export async function handleTsProxy(request, env, ctx) {
  const { origin } = new URL(request.url);
  const parsed = await parseProxyRequest(request, env);
  if (parsed.error) return errorResponse(parsed.error, 400);

  // Range requests always go upstream untouched (no edge cache reads/writes)
  // so byte-range playback and seeking keep working.
  const hasRange = request.headers.has('range');
  let response = hasRange ? null : await cacheMatch(ctx, request);

  if (!response) {
    const upstream = await fetchUpstream(parsed.target.toString(), {
      method: 'GET',
      headers: buildUpstreamHeaders(parsed.headers, { range: request.headers.get('range') }),
      redirect: 'follow',
    }, request.signal);

    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();

    if (upstream.ok && contentType.includes('mpegurl')) {
      // A playlist reached the segment proxy: rewrite it before returning.
      const text = await upstream.text();
      const body = await rewritePlaylist({
        baseUrl: upstream.url || parsed.target.toString(),
        link: parsed,
        origin,
        playlist: text,
      });
      response = new Response(body, {
        status: 200,
        headers: {
          'content-type': PLAYLIST_CONTENT_TYPE,
          'cache-control': upstream.headers.get('cache-control') || 'public, max-age=6',
        },
      });
      withCors(response);
      cachePut(ctx, request, response);
      return response;
    }

    const headers = passthroughHeaders(upstream.headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
    if (!headers.has('cache-control')) {
      headers.set('cache-control', upstream.ok ? DEFAULT_CACHE_CONTROL : 'no-store');
    }

    response = new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });

    withCors(response);
    if (!hasRange && upstream.status === 200) cachePut(ctx, request, response);
  }

  return response;
}
