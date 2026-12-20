// Sanity checks for the m3u8 rewriter. Run with: node test/rewrite.test.js
import assert from 'node:assert/strict';

// Importing the worker entry point as well, so the whole module graph gets parsed.
await import('../src/index.js');
const { rewritePlaylist } = await import('../src/rewrite.js');

const origin = 'https://proxy.example.com';
// This is what parseProxyRequest hands to the rewriter: the *decoded* json
// string from the query param (buildProxyUrl encodes it exactly once).
const headers = JSON.stringify({ Referer: 'https://up.example.com/' });
const encodedHeaders = encodeURIComponent(headers);

// ---- master playlist -------------------------------------------------------
const master = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
  '720/playlist.m3u8',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=YES,URI="audio/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="fre",LANGUAGE="fre",DEFAULT=NO,AUTOSELECT=YES,URI="subs_fre.vtt"',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=60000,URI="iframes.m3u8"',
  '#EXT-X-SESSION-DATA:DATA-ID="com.example.tracking",URI="/meta/tracking.json"',
  '#EXT-X-CONTENT-STEERING:SERVER-URI="/steering.json"',
].join('\n');

const masterOut = await rewritePlaylist({
  baseUrl: 'https://up.example.com/live/master.m3u8',
  link: { rawHeaders: headers, seal: null },
  origin,
  playlist: master,
});
console.log('--- master playlist ---\n' + masterOut + '\n');

assert.ok(masterOut.includes(`${origin}/m3u8-proxy?url=${encodeURIComponent('https://up.example.com/live/720/playlist.m3u8')}&headers=${encodedHeaders}`), 'variant playlist rewritten');
assert.ok(masterOut.includes(`${origin}/m3u8-proxy?url=${encodeURIComponent('https://up.example.com/live/audio/en.m3u8')}`), 'audio rendition rewritten');
assert.ok(masterOut.includes(`${origin}/m3u8-proxy?url=${encodeURIComponent('https://up.example.com/live/subs_fre.vtt')}&headers=${encodedHeaders}&wrapVtt=1`), 'raw .vtt subtitle entry wrapped with wrapVtt=1');
assert.ok(!/TYPE=AUDIO[^\n]*wrapVtt/i.test(masterOut), 'audio media entries are not subtitle-wrapped');
assert.ok(masterOut.includes(`${origin}/m3u8-proxy?url=${encodeURIComponent('https://up.example.com/live/iframes.m3u8')}`), 'i-frame playlist rewritten');
assert.ok(masterOut.includes(`${origin}/fetch?url=${encodeURIComponent('https://up.example.com/meta/tracking.json')}`), 'session-data json -> /fetch');
assert.ok(masterOut.includes(`${origin}/fetch?url=${encodeURIComponent('https://up.example.com/steering.json')}`), 'content-steering json -> /fetch');

// ---- media playlist --------------------------------------------------------
const media = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:6',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:6.0,',
  'seg-1.ts',
  '#EXTINF:6.0,',
  'https://othercdn.example.com/videos/seg-2.ts',
  '#EXT-X-PART:DURATION=2.0,URI="part-1.mp4"',
  "#EXT-X-KEY:METHOD=FAIRPLAY,URI='skd://keyserver/123'",
].join('\n');

const mediaOut = await rewritePlaylist({
  baseUrl: 'https://up.example.com/live/720/playlist.m3u8',
  link: { rawHeaders: null, seal: null },
  origin,
  playlist: media,
});
console.log('--- media playlist ---\n' + mediaOut + '\n');

assert.ok(mediaOut.includes(`${origin}/ts-proxy?url=${encodeURIComponent('https://up.example.com/live/720/seg-1.ts')}`), 'relative segment rewritten');
assert.ok(mediaOut.includes(`${origin}/ts-proxy?url=${encodeURIComponent('https://othercdn.example.com/videos/seg-2.ts')}`), 'absolute segment rewritten');
assert.ok(mediaOut.includes(`${origin}/ts-proxy?url=${encodeURIComponent('https://up.example.com/live/720/key.key')}`), 'encryption key rewritten');
assert.ok(mediaOut.includes(`${origin}/ts-proxy?url=${encodeURIComponent('https://up.example.com/live/720/init.mp4')}`), 'init segment rewritten');
assert.ok(mediaOut.includes(`${origin}/ts-proxy?url=${encodeURIComponent('https://up.example.com/live/720/part-1.mp4')}`), 'part segment rewritten');
assert.ok(mediaOut.includes("URI='skd://keyserver/123'"), 'non-http key scheme left untouched');
assert.ok(!mediaOut.includes('headers='), 'no headers param when none was provided');

console.log('\nAll rewrite checks passed.');
