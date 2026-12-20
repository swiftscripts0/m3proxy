// Integration tests for the Node.js HTTP server entrypoint. Run with: node test/node.test.js
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { createNodeServer } from '../src/node.js';

const SEGMENT = Buffer.from('0123456789abcdef'.repeat(4));
const MP4 = Buffer.from('MP4DATA!'.repeat(1024)); // 8 KiB fake mp4 payload
const SUBS = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello from the origin\n';

const MEDIA_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:6',
  '#EXTINF:6.0,',
  'seg-1.ts',
].join('\n');

const MASTER_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
  'media/playlist.m3u8',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="fre",LANGUAGE="fre",URI="subs_fre.vtt"',
].join('\n');

function startOrigin() {
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];

    if (path === '/live/master.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(MASTER_PLAYLIST);
    } else if (path === '/live/media/playlist.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(MEDIA_PLAYLIST);
    } else if (path === '/live/media/seg-1.ts') {
      const range = req.headers.range;
      if (range === 'bytes=0-9') {
        res.writeHead(206, {
          'content-type': 'video/mp2t',
          'content-range': `bytes 0-9/${SEGMENT.length}`,
          'content-length': '10',
        });
        res.end(SEGMENT.subarray(0, 10));
      } else {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(SEGMENT);
      }
    } else if (path === '/live/subs_fre.vtt') {
      res.writeHead(200, { 'content-type': 'text/vtt' });
      res.end(SUBS);
    } else if (path === '/page.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>hello</h1>');
    } else if (path === '/echo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ headers: req.headers }));
    } else if (path === '/gzip.json') {
      const gz = gzipSync(Buffer.from(JSON.stringify({ compressed: true })));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(gz.length),
      });
      res.end(gz);
    } else if (path === '/video/movie.mp4') {
      const range = req.headers.range;
      if (range === 'bytes=0-9') {
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'content-range': `bytes 0-9/${MP4.length}`,
          'content-length': '10',
          'accept-ranges': 'bytes',
        });
        res.end(MP4.subarray(0, 10));
      } else {
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(MP4.length),
          'accept-ranges': 'bytes',
        });
        res.end(MP4);
      }
    } else if (path === '/redirect/movie.mp4') {
      res.writeHead(302, { location: '/video/movie.mp4' });
      res.end();
    } else if (path === '/hidden/movie.mp4') {
      // Requires the custom Referer header and sends no content-type.
      if (req.headers.referer !== 'https://ref.example.com/') {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      res.writeHead(200, { 'content-length': String(MP4.length) });
      res.end(MP4);
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function startProxy(options = {}) {
  const server = createNodeServer(options);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

const origin = await startOrigin();
const proxy = await startProxy();

try {
  // 1. Index endpoint
  const indexRes = await fetch(`${proxy.origin}/`);
  assert.equal(indexRes.status, 200);
  const indexJson = await indexRes.json();
  assert.equal(indexJson.name, 'cfprox');
  assert.ok(indexJson.endpoints['/m3u8-proxy'].startsWith(proxy.origin));

  // 2. CORS preflight, 404, 405, 400
  const optRes = await fetch(`${proxy.origin}/m3u8-proxy`, { method: 'OPTIONS' });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  const notFoundRes = await fetch(`${proxy.origin}/nope`);
  assert.equal(notFoundRes.status, 404);

  const methodRes = await fetch(`${proxy.origin}/fetch`, { method: 'POST' });
  assert.equal(methodRes.status, 405);

  const missingUrlRes = await fetch(`${proxy.origin}/fetch`);
  assert.equal(missingUrlRes.status, 400);

  // 3. /fetch HTML + custom headers echo + gzipped response
  const htmlRes = await fetch(`${proxy.origin}/fetch?url=${encodeURIComponent(`${origin.origin}/page.html`)}`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type'), /text\/html/);
  assert.equal(await htmlRes.text(), '<h1>hello</h1>');

  const customHeaders = JSON.stringify({ Referer: 'https://ref.example.com/', 'X-Custom': 'abc' });
  const echoRes = await fetch(
    `${proxy.origin}/fetch?url=${encodeURIComponent(`${origin.origin}/echo`)}&headers=${encodeURIComponent(customHeaders)}`
  );
  const echoJson = await echoRes.json();
  assert.equal(echoJson.headers.referer, 'https://ref.example.com/');
  assert.equal(echoJson.headers['x-custom'], 'abc');

  const gzRes = await fetch(`${proxy.origin}/fetch?url=${encodeURIComponent(`${origin.origin}/gzip.json`)}`);
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers.get('content-encoding'), null);
  assert.deepEqual(await gzRes.json(), { compressed: true });

  // 4. Full m3u8 chain: master -> media -> segment
  const masterRes = await fetch(
    `${proxy.origin}/m3u8-proxy?url=${encodeURIComponent(`${origin.origin}/live/master.m3u8`)}&headers=${encodeURIComponent(customHeaders)}`
  );
  assert.equal(masterRes.status, 200);
  const masterText = await masterRes.text();
  const mediaLine = masterText.split('\n').find((l) => l.startsWith(proxy.origin));
  assert.ok(mediaLine, 'master playlist rewritten to proxy origin');
  assert.ok(mediaLine.includes('/m3u8-proxy?url='), 'variant points to /m3u8-proxy');
  assert.ok(mediaLine.includes('headers='), 'custom headers carried into rewritten url');

  const mediaRes = await fetch(mediaLine);
  assert.equal(mediaRes.status, 200);
  const mediaText = await mediaRes.text();
  const segLine = mediaText.split('\n').find((l) => l.startsWith(proxy.origin));
  assert.ok(segLine && segLine.includes('/ts-proxy?url='), 'segment points to /ts-proxy');

  const segRes = await fetch(segLine);
  assert.equal(segRes.status, 200);
  assert.deepEqual(Buffer.from(await segRes.arrayBuffer()), SEGMENT);

  // 5. Reverse proxy X-Forwarded-* headers
  const fwdRes = await fetch(
    `${proxy.origin}/m3u8-proxy?url=${encodeURIComponent(`${origin.origin}/live/master.m3u8`)}`,
    {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cdn.example.com',
      },
    }
  );
  const fwdText = await fwdRes.text();
  assert.ok(fwdText.includes('https://cdn.example.com/m3u8-proxy?url='), 'uses X-Forwarded-Proto and X-Forwarded-Host');

  // 6. Range request + HEAD request on /ts-proxy
  const rangeRes = await fetch(
    `${proxy.origin}/ts-proxy?url=${encodeURIComponent(`${origin.origin}/live/media/seg-1.ts`)}`,
    { headers: { range: 'bytes=0-9' } }
  );
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), SEGMENT.subarray(0, 10));

  const headRes = await fetch(
    `${proxy.origin}/ts-proxy?url=${encodeURIComponent(`${origin.origin}/live/media/seg-1.ts`)}`,
    { method: 'HEAD' }
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');

  // 7. /mp4-proxy: full file, Range -> 206, redirect following, custom headers, content-type guessing
  const mp4Url = encodeURIComponent(`${origin.origin}/video/movie.mp4`);

  const mp4Res = await fetch(`${proxy.origin}/mp4-proxy?url=${mp4Url}`);
  assert.equal(mp4Res.status, 200);
  assert.match(mp4Res.headers.get('content-type'), /video\/mp4/);
  assert.equal(mp4Res.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await mp4Res.arrayBuffer()), MP4);

  const mp4RangeRes = await fetch(`${proxy.origin}/mp4-proxy?url=${mp4Url}`, { headers: { range: 'bytes=0-9' } });
  assert.equal(mp4RangeRes.status, 206);
  assert.match(mp4RangeRes.headers.get('content-range'), /^bytes 0-9\//);
  assert.deepEqual(Buffer.from(await mp4RangeRes.arrayBuffer()), MP4.subarray(0, 10));

  const mp4RedirectRes = await fetch(
    `${proxy.origin}/mp4-proxy?url=${encodeURIComponent(`${origin.origin}/redirect/movie.mp4`)}`
  );
  assert.equal(mp4RedirectRes.status, 200, 'redirect is followed');
  assert.deepEqual(Buffer.from(await mp4RedirectRes.arrayBuffer()), MP4);

  const mp4HeaderRes = await fetch(
    `${proxy.origin}/mp4-proxy?url=${encodeURIComponent(`${origin.origin}/hidden/movie.mp4`)}&headers=${encodeURIComponent(customHeaders)}`
  );
  assert.equal(mp4HeaderRes.status, 200, 'custom headers (Referer) forwarded upstream');
  assert.match(mp4HeaderRes.headers.get('content-type'), /video\/mp4/, 'content-type guessed when upstream omits it');
  assert.deepEqual(Buffer.from(await mp4HeaderRes.arrayBuffer()), MP4);

  // 8. Raw .vtt subtitles: direct -> raw text, wrapVtt=1 -> wrapped playlist,
  //    and the full master -> wrapped subtitle playlist -> raw vtt chain.
  const vttUrl = encodeURIComponent(`${origin.origin}/live/subs_fre.vtt`);

  const rawVttRes = await fetch(`${proxy.origin}/m3u8-proxy?url=${vttUrl}`);
  assert.equal(rawVttRes.status, 200);
  assert.match(rawVttRes.headers.get('content-type'), /text\/vtt/);
  assert.match(await rawVttRes.text(), /^WEBVTT/);

  const wrapRes = await fetch(`${proxy.origin}/m3u8-proxy?url=${vttUrl}&wrapVtt=1`);
  assert.equal(wrapRes.status, 200);
  assert.match(wrapRes.headers.get('content-type'), /mpegurl/);
  const wrapText = await wrapRes.text();
  assert.match(wrapText, /^#EXTM3U/);
  assert.ok(wrapText.includes('#EXT-X-ENDLIST'), 'wrapped playlist is a valid VOD');
  const vttSegmentLine = wrapText.split('\n').find((l) => l.startsWith(proxy.origin));
  assert.ok(vttSegmentLine && vttSegmentLine.includes('/m3u8-proxy?url='), 'wrapper segment is proxied');
  assert.ok(!vttSegmentLine.includes('wrapVtt=1'), 'wrapper segment serves the raw subtitle');

  const vttSegmentRes = await fetch(vttSegmentLine);
  assert.equal(vttSegmentRes.status, 200);
  assert.match(await vttSegmentRes.text(), /^WEBVTT/);

  const masterRes2 = await fetch(
    `${proxy.origin}/m3u8-proxy?url=${encodeURIComponent(`${origin.origin}/live/master.m3u8`)}`
  );
  const masterText2 = await masterRes2.text();
  const subsLine = masterText2.split('\n').find((l) => l.includes('wrapVtt=1'));
  assert.ok(subsLine && subsLine.includes('TYPE=SUBTITLES'), 'master subtitles entry rewritten with wrapVtt=1');
  const subsPlaylistRes = await fetch(/URI="([^"]+)"/.exec(subsLine)[1]);
  assert.equal(subsPlaylistRes.status, 200);
  assert.match(await subsPlaylistRes.text(), /^#EXTM3U/);

  // 9. Encrypted links: everything after the domain is one opaque path token
  //    (AES-256-GCM) carrying endpoint + url + headers; children re-encrypted
  //    as their own path tokens.
  const TEST_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
  const { encryptToken, decryptToken } = await import('../src/crypto.js');
  const proxy2 = await startProxy({ env: { PROXY_AES_KEY: TEST_KEY } });
  try {
    const token = await encryptToken(TEST_KEY, `${origin.origin}/live/master.m3u8`, { Referer: 'https://ref.example.com/' }, '/m3u8-proxy');
    assert.match(token, /^v1\./);
    const encRes = await fetch(`${proxy2.origin}/${token}`);
    assert.equal(encRes.status, 200);
    const encText = await encRes.text();
    assert.match(encText, /^#EXTM3U/);
    assert.ok(!encText.includes('/live/'), 'no plaintext upstream urls');
    assert.ok(!encText.includes('ref.example.com'), 'custom headers not leaked');
    assert.ok(!encText.includes('/m3u8-proxy?'), 'endpoints are encrypted too');

    const childLine = encText.split('\n').find((l) => l.includes('/v1.'));
    assert.ok(childLine, 'rewritten urls are encrypted path links');
    const childToken = /\/(v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(childLine)[1];
    const child = await decryptToken(TEST_KEY, childToken);
    assert.equal(child.url, `${origin.origin}/live/media/playlist.m3u8`);
    assert.equal(child.endpoint, '/m3u8-proxy');
    assert.deepEqual(child.headers, { Referer: 'https://ref.example.com/' });

    const childRes = await fetch(`${proxy2.origin}/${childToken}`);
    assert.equal(childRes.status, 200);
    assert.match(await childRes.text(), /^#EXTM3U/);

    const subsLine = encText.split('\n').find((l) => l.includes('wrapVtt=1'));
    assert.ok(subsLine && subsLine.includes('?wrapVtt=1'), 'wrapVtt flag rides along on path links');
    assert.equal((await decryptToken(TEST_KEY, /\/(v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(subsLine)[1])).endpoint, '/m3u8-proxy');

    const tampered = childToken.slice(0, -4) + 'AAAA';
    const badRes = await fetch(`${proxy2.origin}/${tampered}`);
    assert.equal(badRes.status, 400);

    const queryRes = await fetch(`${proxy2.origin}/m3u8-proxy?data=${encodeURIComponent(childToken)}`);
    assert.equal(queryRes.status, 200, '?data= query form still works');

    const plainRes = await fetch(`${proxy2.origin}/fetch?url=${encodeURIComponent(`${origin.origin}/page.html`)}`);
    assert.equal(plainRes.status, 200, 'plain links still work alongside encrypted ones');

    const noKeyRes = await fetch(`${proxy.origin}/${token}`);
    assert.equal(noKeyRes.status, 400, 'encrypted links rejected when PROXY_AES_KEY is not configured');
  } finally {
    await new Promise((r) => proxy2.server.close(r));
  }

  console.log('All Node.js server integration checks passed.');
} finally {
  await Promise.all([
    new Promise((r) => proxy.server.close(r)),
    new Promise((r) => origin.server.close(r)),
  ]);
}
