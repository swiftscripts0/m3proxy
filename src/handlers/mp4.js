// GET /mp4-proxy?url=<mp4 file>&headers=<json>
//
// Streams mp4 files (and other progressive media) through the proxy for direct
// playback or download:
//   - follows redirects (an mp4 url that 30x's to a CDN just works)
//   - forwards the client's Range header upstream and passes 206 + Content-Range
//     back, so <video> seeking / scrubbing works
//   - sets Accept-Ranges: bytes and defaults Content-Type to video/mp4 when
//     upstream omits them
//   - edge-caches full-file responses like the other endpoints; Range requests
//     always go upstream so partial responses are exact
import {
  buildUpstreamHeaders,
  cacheMatch,
  cachePut,
  errorResponse,
  fetchUpstream,
  guessContentType,
  parseProxyRequest,
  passthroughHeaders,
  withCors,
} from '../utils.js';

const DEFAULT_CACHE_CONTROL = 'public, max-age=86400';

export async function handleMp4Proxy(request, env, ctx) {
  const parsed = await parseProxyRequest(request, env);
  if (parsed.error) return errorResponse(parsed.error, 400);

  // Range requests always go upstream untouched (no edge cache reads/writes)
  // so partial responses match the requested byte range exactly.
  const hasRange = request.headers.has('range');
  let response = hasRange ? null : await cacheMatch(ctx, request);

  if (!response) {
    const upstream = await fetchUpstream(parsed.target.toString(), {
      method: 'GET',
      headers: buildUpstreamHeaders(parsed.headers, { range: request.headers.get('range') }),
      redirect: 'follow', // follow redirects to CDNs / signed urls
    }, request.signal);

    const headers = passthroughHeaders(upstream.headers);
    if (!headers.has('content-type')) {
      headers.set('content-type', guessContentType(upstream.url || parsed.target.toString()) || 'video/mp4');
    }
    if (upstream.ok && !headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes');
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
