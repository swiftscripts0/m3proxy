# cfprox — Cloudflare Worker & Node.js m3u8 proxy

A small, fast, zero-dependency proxy for HLS streams (and any other URL) that runs on both **Cloudflare Workers** and **Node.js (v18+)** for VPS deployments. Three endpoints, one file each:

| Endpoint | File | What it does |
|---|---|---|
| `/fetch` | `src/handlers/fetch.js` | Forwards any response untouched — HTML comes back as `text/html` (renders as the page, not code), JSON as `application/json`, etc. |
| `/m3u8-proxy` | `src/handlers/m3u8.js` | Fetches an m3u8 playlist and rewrites **every** URL inside it back through this proxy |
| `/ts-proxy` | `src/handlers/ts.js` | Streams segments, keys, init sections — any binary — through the proxy |
| `/mp4-proxy` | `src/handlers/mp4.js` | Streams mp4 files for direct playback/downloads — follows redirects, forwards `Range` (seeking), sets `Accept-Ranges`/`video/mp4` |

## Usage

Every endpoint takes the same two query params:

- `url` — the target url, encoded with `encodeURIComponent`
- `headers` — **optional** JSON object of extra headers to send upstream, encoded with `encodeURIComponent` (use it for `Referer` / `User-Agent` / `Origin` to bypass hotlink + CORS blocks)

```js
const headers = { Referer: "https://example.com/", "User-Agent": "Mozilla/5.0" };
const url = "https://example.com/live/master.m3u8";

// playlist (everything inside it gets rewritten automatically)
`https://your-worker.workers.dev/m3u8-proxy?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(headers))}`

// any other file (html stays html, json stays json)
`https://your-worker.workers.dev/fetch?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(headers))}`

// segment / key / init section
`https://your-worker.workers.dev/ts-proxy?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(headers))}`

// mp4 file (progressive playback / download, follows redirects, supports seeking)
`https://your-worker.workers.dev/mp4-proxy?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(headers))}`
```

### Rewriting rules (`/m3u8-proxy`)

- Relative links (`seg-1.ts`, `/abs/seg-2.ts`, `../x.json`) are resolved against the playlist's own url first, so domain-less links get the proxied domain attached.
- `.m3u8` links (variants, audio/subtitle renditions, i-frame playlists) → `/m3u8-proxy`
- `#EXT-X-MEDIA` / `#EXT-X-I-FRAME-STREAM-INF` / `#EXT-X-RENDITION-REPORT` URIs → `/m3u8-proxy`
- `#EXT-X-MEDIA:TYPE=SUBTITLES` entries pointing at a raw subtitle file (`.vtt`/`.srt`/`.ass`…) are rewritten with `&wrapVtt=1`: the proxy then serves a minimal `#EXTM3U` playlist wrapping the proxied subtitle file, so hls.js no longer dies with `levelParsingError: Missing format identifier #EXTM3U`. Direct `.vtt` requests without the flag still return raw WebVTT.
- `#EXT-X-KEY` / `#EXT-X-SESSION-KEY` / `#EXT-X-MAP` / `#EXT-X-PART` URIs → `/ts-proxy`
- `.json` links (e.g. `#EXT-X-SESSION-DATA`, content steering) → `/fetch`
- Everything else → `/ts-proxy`
- `skd://` / `data:` / other non-http schemes are left untouched
- The custom headers you passed in are carried through into every rewritten url, so the whole chain uses them
- Not a playlist after all (raw audio rendition etc.)? The body is passed through untouched.

### MP4 playback (`/mp4-proxy`)

- Same `?url=` / `?headers=` format as every other endpoint
- Follows redirects (30x to CDNs / signed urls)
- Forwards your client's `Range` header upstream and passes `206` + `Content-Range` back so seeking/scrubbing works in `<video>` players
- Sends `Accept-Ranges: bytes` and defaults `Content-Type` to `video/mp4` when upstream omits them
- Full-file (non-Range) responses are edge-cached like the other endpoints; Range responses always go upstream so partial data is exact

### Encrypted links (whole path)

Set a 32-byte AES-256 key on the proxy (`npx wrangler secret put PROXY_AES_KEY` for the worker, `PROXY_AES_KEY` env for the Node server) **and** on the backend that builds links. **Everything after the domain** — including the endpoint — becomes one opaque token:

```
https://proxy.yflix.ru/v1.<iv>.<ciphertext>
```

- The decrypted payload carries the endpoint, target url and headers: `{"u":"<target url>","e":"/m3u8-proxy","h":{...}}` (`h` omitted when empty)
- Algorithm: **AES-256-GCM** via built-in Web Crypto (`crypto.subtle`) — zero dependencies, identical on Workers and Node; 12-byte random IV per link, 128-bit auth tag (tamper detection)
- Token: `v1.` + base64url(iv) + `.` + base64url(ciphertext‖tag) — base64url alphabet, no padding
- The proxy decrypts, routes to the right endpoint internally, and **re-encrypts every rewritten child url as its own path token** — upstream urls, headers, endpoints and the key never appear in plaintext anywhere
- Plaintext behavior flags ride in the query (e.g. `<token>?wrapVtt=1`); client headers like `Range` pass through normally
- Plain `?url=&headers=` links (and the `?data=<token>` query form) keep working for legacy/testing; wrong-key or tampered tokens get a `400`
- `src/proxy.js` (the backend helper) encrypts automatically when its `PROXY_AES_KEY` is set — `proxyM3U8`/`proxyMP4`/`proxyFetch` then emit whole-path tokens

### Caching

Responses are cached on Cloudflare's edge (Cache API) and served with `Cache-Control`:

- playlists default to a few seconds (live-safe), segments to 24h, `/fetch` to 5 min
- upstream `Cache-Control` is respected whenever present
- Range requests bypass the cache so seeking keeps working

## Deploy

### Cloudflare Workers

```bash
npm install
npx wrangler login    # first time only
npm run deploy
```

Local Worker dev: `npm run dev`, then open http://localhost:8787

### Node.js / VPS

Requires Node.js 18+ (no `npm install` needed — zero runtime dependencies).

```bash
PORT=8787 HOST=0.0.0.0 npm start
```

- `PORT` (default `8787`) — port to listen on
- `HOST` (default `0.0.0.0`) — interface to bind to
- When running behind a reverse proxy (Nginx, Caddy, Cloudflare), forward `X-Forwarded-Proto` and `X-Forwarded-Host` so rewritten playlist URLs use your public domain and scheme.

Example with PM2:

```bash
PORT=8787 pm2 start src/node.js --name cfprox
```

Run all checks: `npm test`

## Layout

```
src/index.js            worker router (shared by CF Worker & Node.js)
src/node.js             Node.js HTTP server entrypoint
src/handlers/fetch.js   /fetch
src/handlers/m3u8.js    /m3u8-proxy
src/handlers/ts.js      /ts-proxy
src/handlers/mp4.js     /mp4-proxy
src/rewrite.js          m3u8 rewriting logic
src/utils.js            shared helpers (query parsing, headers, cors, cache)
```
