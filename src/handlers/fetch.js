// GET /fetch?url=<anything>&headers=<json>
//
// Forwards the upstream response untouched: html documents come back as
// text/html (so the browser renders the page, not the code), json comes back
// as application/json, etc. The body is never modified — only CORS/security
// headers are adjusted on the way out.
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

const DEFAULT_CACHE_CONTROL = 'public, max-age=300';

export async function handleFetchProxy(request, env, ctx) {
  const parsed = await parseProxyRequest(request, env);
  if (parsed.error) return errorResponse(parsed.error, 400);

  // Range requests always go upstream untouched (no edge cache reads/writes).
  const hasRange = request.headers.has('range');
  let response = hasRange ? null : await cacheMatch(ctx, request);

  if (!response) {
    const upstream = await fetchUpstream(parsed.target.toString(), {
      method: 'GET',
      headers: buildUpstreamHeaders(parsed.headers, { range: request.headers.get('range') }),
      redirect: 'follow',
    }, request.signal);

    const headers = passthroughHeaders(upstream.headers);
    if (!headers.has('content-type')) {
      const guessed = guessContentType(upstream.url || parsed.target.toString());
      if (guessed) headers.set('content-type', guessed);
    }
    if (!headers.has('cache-control')) headers.set('cache-control', DEFAULT_CACHE_CONTROL);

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
