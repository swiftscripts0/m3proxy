// AES-256-GCM link encryption checks. Run with: node test/crypto.test.js
import assert from 'node:assert/strict';

const KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const OTHER_KEY = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';

const { encryptToken, decryptToken } = await import('../src/crypto.js');
const { rewritePlaylist } = await import('../src/rewrite.js');

// 1. Roundtrip with headers + endpoint (whole-path links carry the endpoint inside).
const token = await encryptToken(KEY, 'https://up.example.com/live/master.m3u8', { Referer: 'https://up.example.com/' }, '/m3u8-proxy');
assert.match(token, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'token shape: v1.<iv>.<ciphertext>');
const back = await decryptToken(KEY, token);
assert.equal(back.url, 'https://up.example.com/live/master.m3u8');
assert.deepEqual(back.headers, { Referer: 'https://up.example.com/' });
assert.equal(back.endpoint, '/m3u8-proxy');

// 2. No headers -> "h" omitted from the payload, decrypts to empty headers.
const bare = await encryptToken(KEY, 'https://up.example.com/video.mp4');
const bareBack = await decryptToken(KEY, bare);
assert.equal(bareBack.url, 'https://up.example.com/video.mp4');
assert.deepEqual(bareBack.headers, {});
assert.equal(bareBack.endpoint, null);

// 3. Random iv -> same input yields different tokens, both decrypt the same.
const token2 = await encryptToken(KEY, 'https://up.example.com/live/master.m3u8', { Referer: 'https://up.example.com/' });
assert.notEqual(token, token2);
assert.equal((await decryptToken(KEY, token2)).url, 'https://up.example.com/live/master.m3u8');

// 4. Wrong key / tampered token / garbage all reject.
await assert.rejects(decryptToken(OTHER_KEY, token), undefined, 'wrong key rejected');
await assert.rejects(decryptToken(KEY, token.slice(0, -4) + 'AAAA'), undefined, 'tampered token rejected');
await assert.rejects(decryptToken(KEY, 'garbage'), undefined, 'malformed token rejected');
await assert.rejects(decryptToken(KEY, 'v1.onlyonepart'), undefined, 'bad shape rejected');

// 5. The rewriter emits whole-path ?-less tokens that decrypt back to the
//    right resource AND the right endpoint.
const playlist = [
  '#EXTM3U',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
  '#EXTINF:6.0,',
  'seg-1.ts',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="fre",URI="subs_fre.vtt"',
].join('\n');
const out = await rewritePlaylist({
  baseUrl: 'https://up.example.com/live/720/playlist.m3u8',
  link: { rawHeaders: null, seal: { secret: KEY } },
  origin: 'https://proxy.example.com',
  playlist,
});
assert.ok(!out.includes('up.example.com'), 'no plaintext upstream urls in the rewritten playlist');
assert.ok(!out.includes('url='), 'no plain url params in the rewritten playlist');
assert.ok(!out.includes('/m3u8-proxy') && !out.includes('/ts-proxy') && !out.includes('/fetch'), 'endpoints are encrypted too');

const lines = out.split('\n');
const extractToken = (line) => /\/(v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(line)[1];

const keyBack = await decryptToken(KEY, extractToken(lines.find((l) => l.includes('URI='))));
assert.equal(keyBack.url, 'https://up.example.com/live/720/key.key');
assert.equal(keyBack.endpoint, '/ts-proxy');

const subsLine = lines.find((l) => l.includes('TYPE=SUBTITLES'));
assert.ok(subsLine.includes('?wrapVtt=1'), 'wrapVtt flag rides along on encrypted path links');
const subsBack = await decryptToken(KEY, extractToken(subsLine));
assert.equal(subsBack.url, 'https://up.example.com/live/720/subs_fre.vtt');
assert.equal(subsBack.endpoint, '/m3u8-proxy');

const segLine = lines.find((l) => l.startsWith('https://proxy.example.com/') && !l.includes('URI='));
const segBack = await decryptToken(KEY, extractToken(segLine));
assert.equal(segBack.url, 'https://up.example.com/live/720/seg-1.ts');
assert.equal(segBack.endpoint, '/ts-proxy');

console.log('All encryption checks passed.');
