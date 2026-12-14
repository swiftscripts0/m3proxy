// Minimal origin server used to exercise the worker locally (wrangler dev).
// Serves a tiny master -> media playlist chain plus segments, html, json and a
// header-echo endpoint. Run with: node test/e2e-origin.mjs
import http from 'node:http';

const PORT = 9911;
const SEGMENT = Buffer.alloc(1024, 0x42); // fake ts bytes
const MP4 = Buffer.alloc(4096, 0x24); // fake mp4 bytes
const SUBS = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello from the origin\n';

const MEDIA_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:6',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:6.0,',
  'seg-1.ts',
  '#EXTINF:6.0,',
  '/abs/seg-2.ts',
].join('\n');

const MASTER_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720',
  'media/playlist.m3u8',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",URI="audio/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="fre",LANGUAGE="fre",URI="subs_fre.vtt"',
].join('\n');

http.createServer((req, res) => {
  const path = req.url.split('?')[0];

  if (path === '/live/master.m3u8') {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    res.end(MASTER_PLAYLIST);
  } else if (path === '/live/media/playlist.m3u8' || path === '/live/media/audio/en.m3u8') {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    res.end(MEDIA_PLAYLIST);
  } else if (path === '/page.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>hello from the origin</h1></body></html>');
  } else if (path === '/data.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path }));
  } else if (path === '/echo') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ headers: req.headers }));
  } else if (path === '/live/subs_fre.vtt') {
    res.writeHead(200, { 'content-type': 'text/vtt' });
    res.end(SUBS);
  } else if (path === '/live/movie.mp4') {
    const range = req.headers.range;
    if (range === 'bytes=0-9') {
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-range': `bytes 0-9/${MP4.length}`,
        'content-length': '10',
      });
      res.end(MP4.subarray(0, 10));
    } else {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(MP4.length) });
      res.end(MP4);
    }
  } else if (path === '/live/redirect.mp4') {
    res.writeHead(302, { location: '/live/movie.mp4' });
    res.end();
  } else if (path.startsWith('/live/') || path.startsWith('/abs/')) {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    res.end(SEGMENT);
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
}).listen(PORT, '127.0.0.1', () => console.log(`origin listening on http://127.0.0.1:${PORT}`));
