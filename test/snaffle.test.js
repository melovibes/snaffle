/* Snaffle offline checks.  Run: node test/snaffle.test.js
   Covers the pure logic that is easy to break and hard to notice in a browser:
   URL rewriting, srcset and HLS playlist parsing, file-name building, the PDF
   writer's byte offsets, and whether the UI scripts reach for element ids that
   actually exist in their HTML. */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const S = require('../shared.js');
const H = require('../hls.js');
const T = require('../tracks.js');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

let fails = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails++;
  console.log((ok ? 'PASS ' : 'FAIL ') + label +
    (ok ? '' : '\n   got:  ' + JSON.stringify(got) + '\n   want: ' + JSON.stringify(want)));
}

// Pull a function out of a content script without running its IIFE.
function lift(file, startMarker, endMarker, names, scope) {
  const src = read(file);
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  if (a < 0 || b < 0) throw new Error('marker missing in ' + file + ': ' + startMarker);
  const body = src.slice(a, b);
  const keys = Object.keys(scope || {});
  const fn = new Function(...keys, body + '\nreturn {' + names.join(',') + '};');
  return fn(...keys.map((k) => scope[k]));
}

/* ------------------------------------------------ the name a file really got */

eq('a file saved where it was asked keeps its path',
  S.landedName('Snaffle/x.com/pic.png', 'C:\\Users\\me\\Downloads\\Snaffle\\x.com\\pic.png'), 'Snaffle/x.com/pic.png');
eq('a name already taken reports the numbered name Chrome gave it',
  S.landedName('Snaffle/x.com/pic.png', 'C:\\Users\\me\\Downloads\\Snaffle\\x.com\\pic (2).png'), 'Snaffle/x.com/pic (2).png');
eq('...on a path with forward slashes too',
  S.landedName('Snaffle/a/Tall fixture.png', '/home/me/Downloads/Snaffle/a/Tall fixture (1).png'), 'Snaffle/a/Tall fixture (1).png');
eq('...and with no extension', S.landedName('Snaffle/a/file', '/d/Snaffle/a/file (3)'), 'Snaffle/a/file (3)');
eq('a file that was already called "x (1)" is not mistaken for a renamed "x"',
  S.landedName('Snaffle/a/x (1).png', '/d/Snaffle/a/x (1).png'), 'Snaffle/a/x (1).png');
eq('the extension Chrome settled on is reported too',
  [S.landedName('Snaffle/a/pic.png', '/d/Snaffle/a/pic.webp'), S.landedName('Snaffle/a/pic.png', '/d/Snaffle/a/pic (2).webp'), S.landedName('Snaffle/a/My.capture.png', '/d/My.capture (1).png')],
  ['Snaffle/a/pic.webp', 'Snaffle/a/pic (2).webp', 'Snaffle/a/My.capture (1).png']);
eq('any other name on disk is not believed (a test browser saves under ids)',
  [S.landedName('Snaffle/a/pic.png', '/tmp/dl/3f2a9c1e-77aa'), S.landedName('Snaffle/a/pic.png', '/d/pic (x).png'), S.landedName('Snaffle/a/pic.png', '')],
  ['Snaffle/a/pic.png', 'Snaffle/a/pic.png', 'Snaffle/a/pic.png']);

/* ------------------------------------------- video in separate whole files */

{
  const efg = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const CDN = 'https://scontent-sjc3-1.cdninstagram.com/o1/v/t2/f2/';
  const sig = '&_nc_ht=scontent-sjc3-1.cdninstagram.com&oh=00_Af-x%2By&oe=6A1B2C3D';
  const track = (file, o, range) => CDN + file + '.mp4?_nc_cat=1&efg=' + efg(o) + sig + (range || '');
  const hi = { vencode_tag: 'ig-xpvds.clips.dash_r2evevp9-r1gen2vp9_q90', bitrate: 2418700, duration_s: 38, xpv_asset_id: 111 };
  const lo = { vencode_tag: 'ig-xpvds.clips.dash_r2evevp9-r1gen2vp9_q20', bitrate: 210367, duration_s: 38, xpv_asset_id: 111 };
  const au = { vencode_tag: 'ig-xpvds.clips.dash_ln_heaac_vbr3_audio', bitrate: 64211, duration_s: 38, xpv_asset_id: 111 };

  eq('a ranged MP4 request to the video CDN is a track', T.isTrack(track('m367/aaa', hi, '&bytestart=0&byteend=833')), true);
  eq('...and so is one on the other CDN host', T.isTrack('https://instagram.fsjc1-1.fna.fbcdn.net/o1/v/x.mp4?bytestart=5&byteend=9'), true);
  eq('the same file asked for whole is not', T.isTrack(track('m367/aaa', hi)), false);
  eq('a picture from that host is not', T.isTrack(CDN + 'pic.jpg?bytestart=0&byteend=5'), false);
  eq('a ranged MP4 from some other host is not', T.isTrack('https://notcdninstagram.com/a.mp4?bytestart=0&byteend=5'), false);

  const base = track('m367/aaa', hi);
  eq('the byte range is taken out and nothing else is touched, at the end',
    T.whole(base + '&bytestart=834&byteend=961'), base);
  eq('...in the middle',
    T.whole(CDN + 'a.mp4?x=1&bytestart=0&byteend=9&oh=00_Af-x%2By'), CDN + 'a.mp4?x=1&oh=00_Af-x%2By');
  eq('...at the start',
    T.whole(CDN + 'a.mp4?bytestart=0&byteend=9&oh=00_Af-x%2By'), CDN + 'a.mp4?oh=00_Af-x%2By');
  eq('...and when it is all there is', T.whole(CDN + 'a.mp4?bytestart=0&byteend=9'), CDN + 'a.mp4');
  eq('a range is asked for the way the player asks', T.ranged(base + '&bytestart=1&byteend=2', 100, 199), base + '&bytestart=100&byteend=199');

  const d = T.describe(track('m78/snd', au, '&bytestart=0&byteend=823'));
  eq('an address says which post, what kind, how good and how long',
    [d.asset, d.audio, d.bitrate, d.duration, d.known, d.key], ['111', true, 64211, 38, true, CDN + 'm78/snd.mp4']);
  eq('...and one that says nothing is described as unknown, not as video',
    [T.describe(CDN + 'x.mp4?bytestart=0&byteend=1').known, T.describe(CDN + 'x.mp4?efg=%%%').known], [false, false]);

  const rec = (file, o, ts) => Object.assign(T.describe(track(file, o, '&bytestart=0&byteend=9')), { ts });
  const post1 = [rec('m367/lo', lo, 10), rec('m367/hi', hi, 11), rec('m78/snd', au, 12)];
  const one = T.pick(post1, { duration: 38.33 });
  eq('one post: the best picture, its sound, and no guessing',
    [one.video, one.audio, one.guessed], [track('m367/hi', hi), track('m78/snd', au), false]);

  const other = (o, id, secs) => Object.assign({}, o, { xpv_asset_id: id, duration_s: secs });
  const post2 = [rec('m367/hi2', other(hi, 222, 9), 50), rec('m78/snd2', other(au, 222, 9), 51)];
  const byLength = T.pick(post1.concat(post2), { duration: 38.33 });
  eq('two posts: the one whose length matches wins, even if the other was asked for later',
    [byLength.video, byLength.guessed], [track('m367/hi', hi), false]);

  const twin = [rec('m367/hi3', other(hi, 333, 38), 60), rec('m78/snd3', other(au, 333, 38), 61)];
  const tied = T.pick(post1.concat(twin), { duration: 38.33 });
  eq('two posts of the same length: the most recent, and it is called a guess',
    [tied.video, tied.guessed, tied.posts], [track('m367/hi3', other(hi, 333, 38)), true, 2]);
  const blind = T.pick(post1.concat(post2), {});
  eq('no length to go on: the most recent, and it is called a guess',
    [blind.video, blind.guessed], [track('m367/hi2', other(hi, 222, 9)), true]);

  eq('sound alone is not a video', T.pick([rec('m78/snd', au, 1)], {}), null);
  eq('nothing recorded is nothing to save', T.pick([], { duration: 5 }), null);
  const bare = (file, ts) => Object.assign(T.describe(CDN + file + '.mp4?oh=1&bytestart=0&byteend=9'), { ts });
  const untyped = T.pick([bare('a', 1), bare('b', 2), bare('c', 3)], {});
  eq('files that do not say what they are: the two most recent, as a guess',
    [untyped.video, untyped.audio, untyped.guessed, untyped.typed], [CDN + 'c.mp4?oh=1', CDN + 'b.mp4?oh=1', true, false]);
}

/* ------------------------------------- telling one loaded video from another */

{
  const start = (f) => new Uint8Array(fs.readFileSync(path.join(ROOT, 'test/browser/media/ig', f)).subarray(0, 16384));
  const size = (f) => fs.statSync(path.join(ROOT, 'test/browser/media/ig', f)).size;
  const hi = T.head(start('v-hi.mp4')), lo = T.head(start('v-lo.mp4')), au = T.head(start('a.mp4')), b = T.head(start('v-b.mp4'));
  eq('the start of a picture file gives its exact length and its shape',
    [hi.duration, hi.width, hi.height, hi.audio], [4, 320, 568, false]);
  eq('...and of a sound file, its length, and that it is sound', [Math.round(au.duration * 1000), au.audio, au.width], [4023, true, 0]);
  eq('...and never claims more bytes than the file has',
    [hi.size > 160000 && hi.size <= size('v-hi.mp4'), lo.size > 30000 && lo.size <= size('v-lo.mp4')], [true, true]);
  eq('a second clip of the same whole seconds runs a different exact length', [Math.round(b.duration * 10) / 10, b.width, b.height], [4.4, 320, 568]);
  eq('a start cut off before its index ends is not added up wrongly',
    T.head(start('v-hi.mp4').subarray(0, 800)).size, 0);
  eq('bytes that are not a video say nothing', [T.head(new Uint8Array(64)), T.head(new Uint8Array(4))], [null, null]);

  const m = (heads, want) => { const r = T.match(heads, want); return [r.index, r.exact, r.matched]; };
  eq('of three loaded videos, the one of exactly the right length is it',
    m([{ duration: 12.48 }, { duration: 12.012 }, { duration: 11.6 }], { duration: 12.012 }), [1, true, true]);
  eq('...however recently the others were asked for', m([b, hi], { duration: 4 }), [1, true, true]);
  eq('sound that runs a shade longer than the picture still matches', m([{ duration: 63.4635 }], { duration: 63.4667 }), [0, true, true]);
  eq('two clips of the very same length are told apart by shape',
    m([{ duration: 10, width: 1080, height: 1080 }, { duration: 10, width: 1080, height: 1920 }], { duration: 10, width: 540, height: 960 }), [1, true, true]);
  eq('...and when the shape is the same too, it is a guess, and says so',
    m([hi, { duration: 4, width: 640, height: 1136 }], { duration: 4, width: 320, height: 568 }), [0, false, true]);
  eq('nothing of the right length is a guess at the most recent', m([{ duration: 30 }, { duration: 9 }], { duration: 4 }), [0, false, false]);
  eq('a page that does not know the length cannot be matched', m([hi, b], { duration: 0 }), [0, false, false]);
  eq('files that could not be read do not count as a match', m([null, hi], { duration: 4 }), [1, true, true]);
}

/* -------------------------------------------- what a file is, by its bytes */

{
  const bytes = (text) => Uint8Array.from(Buffer.from(text, 'latin1'));
  const webp = bytes('RIFF\x24\x00\x00\x00WEBPVP8 '), png = bytes('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'), jpg = bytes('\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01');
  const box = (brand) => bytes('\x00\x00\x00\x20ftyp' + brand + '\x00\x00\x00\x00');
  eq('the first bytes say what a file is',
    [webp, png, jpg, bytes('GIF89a\x01\x00\x01\x00\x00\x00'), box('avif'), box('heic'), box('isom'), bytes('\x1a\x45\xdf\xa3\x00\x00\x00\x00\x00\x00\x00\x00')].map(S.sniffType),
    ['image/webp', 'image/png', 'image/jpeg', 'image/gif', 'image/avif', 'image/heic', 'video/mp4', 'video/webm']);
  eq('...and nothing, when they are not a kind known here', [bytes('%PDF-1.7 and so on'), bytes('<svg xmlns="x">'), bytes('abc')].map(S.sniffType), ['', '', '']);
  eq('WebP that the address and the server both call PNG is saved as .webp',
    S.nameForBytes('Snaffle/a/pic.png', webp, 'image/png'), 'Snaffle/a/pic.webp');
  eq('...and a file with no extension gets the right one', S.nameForBytes('Snaffle/a/pic', jpg, 'application/octet-stream'), 'Snaffle/a/pic.jpg');
  eq('a name that already matches is left alone', [S.nameForBytes('a/p.jpeg', jpg, ''), S.nameForBytes('a/p.png', png, 'image/webp')], ['a/p.jpeg', 'a/p.png']);
  eq('one kind of MP4 file is never renamed to another',
    ['clip.mov', 'clip.m4v', 'song.m4a'].map((n) => S.nameForBytes(n, box('isom'), 'video/mp4')), ['clip.mov', 'clip.m4v', 'song.m4a']);
  eq('...but a picture named as a video is put right', S.nameForBytes('clip.mp4', webp, 'video/mp4'), 'clip.webp');
  eq('bytes that say nothing leave it to what the server said',
    [S.nameForBytes('doc.png', bytes('%PDF-1.7 and so on'), 'image/webp'), S.nameForKind('pic.jpg', '', 'image/png')], ['doc.webp', 'pic.png']);
}

/* ------------------------------------------------- naming Instagram files */

{
  const link = (href) => ({ getAttribute: (k) => (k === 'href' ? href : null) });
  const page = (address, tags, links, car) => ({
    // The row of slides the picture sits in, when the page has one.
    carouselOf: () => car || null,
    location: new URL(address),
    document: {
      querySelector: (sel) => (tags || {})[sel] || null,
      querySelectorAll: () => links || []
    }
  });
  const info = (p, el) => lift('content.js', '  const IG_POST = ', '  const hostToken = ', ['instagramInfo'], p).instagramInfo(el || {});

  eq('a reel page names the account and the post',
    info(page('https://www.instagram.com/instagram/reel/Df2aGgPtPZQ/')).name, 'instagram-Df2aGgPtPZQ');
  eq('a post page takes the account from the canonical address, and the picture number from its own',
    info(page('https://www.instagram.com/p/ABC_12-3/?img_index=2', {
      'link[rel="canonical"]': { getAttribute: (k) => (k === 'href' ? 'https://www.instagram.com/someone/p/ABC_12-3/' : null) }
    })).name, 'someone-ABC_12-3-2');
  eq('a canonical address left over from another post is not believed',
    info(page('https://www.instagram.com/p/NEW/', {
      'link[rel="canonical"]': { getAttribute: (k) => (k === 'href' ? 'https://www.instagram.com/someone/p/OLD/' : null) }
    }, [link('/explore/'), link('/alice.b/')])).name, 'alice.b-NEW');

  // A feed: the picture sits inside a post that links to itself and its author.
  const post = { querySelectorAll: () => [link('/bob_1/'), link('/p/FEED9/')], parentElement: null };
  const inner = { querySelectorAll: () => [], parentElement: post };
  eq('in a feed the nearest enclosing post is the one',
    info(page('https://www.instagram.com/'), { parentElement: inner }).name, 'bob_1-FEED9');
  eq('...and the address of the feed adds no picture number',
    info(page('https://www.instagram.com/?img_index=4'), { parentElement: inner }).index, '');
  eq('any other site is left alone', info(page('https://example.com/p/ABC/')), null);

  // A post with several slides: the number comes from where the slide sits
  // in its row, which is there in a feed too, where the address says nothing.
  const third = { indexOf: () => 2, slide: {} };
  eq('a slide is numbered from its place in the row of slides',
    info(page('https://www.instagram.com/', null, null, third), { parentElement: inner }).name, 'bob_1-FEED9-3');
  eq('...and whoever is stepping through a post says which slide it is on',
    lift('content.js', '  const IG_POST = ', '  const hostToken = ', ['instagramInfo'], page('https://www.instagram.com/nasa/p/CODE/?img_index=2'))
      .instagramInfo({}, 5).name, 'nasa-CODE-5');
}

/* ------------------------------------------------------------- url rewriting */

const { upgrade } = lift('content.js', 'function upgrade(url)',
  '/* ------------------------------------------------------ media resolver */',
  ['upgrade'], { cfg: { upgrade: true } });

eq('x/twitter name=orig',
  upgrade('https://pbs.twimg.com/media/ABC123?format=jpg&name=small'),
  'https://pbs.twimg.com/media/ABC123?format=jpg&name=orig');
eq('x/twitter :large suffix',
  upgrade('https://pbs.twimg.com/media/ABC123.jpg:large'),
  'https://pbs.twimg.com/media/ABC123.jpg:orig');
eq('reddit preview to i.redd.it',
  upgrade('https://preview.redd.it/abc123.jpg?width=640&crop=smart'),
  'https://i.redd.it/abc123.jpg');
eq('imgur thumbnail suffix',
  upgrade('https://i.imgur.com/aBcDeF1m.jpg'), 'https://i.imgur.com/aBcDeF1.jpg');
eq('imgur non-thumbnail untouched',
  upgrade('https://i.imgur.com/aBcDeF1.jpg'), 'https://i.imgur.com/aBcDeF1.jpg');
eq('wikimedia thumb path',
  upgrade('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Cat.jpg/800px-Cat.jpg'),
  'https://upload.wikimedia.org/wikipedia/commons/a/ab/Cat.jpg');
eq('substack proxy unwrapped',
  upgrade('https://substackcdn.com/image/fetch/w_1456,c_limit/https%3A%2F%2Fbucket.s3.amazonaws.com%2Freal.png'),
  'https://bucket.s3.amazonaws.com/real.png');
eq('weserv url= proxy',
  upgrade('https://images.weserv.nl/?url=https://example.com/photo.jpg&w=300'),
  'https://example.com/photo.jpg');
eq('resize params stripped',
  upgrade('https://cdn.example.com/photo.jpg?width=400&height=300&quality=70&v=9'),
  'https://cdn.example.com/photo.jpg?v=9');
eq('signed url left alone',
  upgrade('https://cdn.example.com/photo.jpg?w=400&X-Amz-Signature=deadbeef'),
  'https://cdn.example.com/photo.jpg?w=400&X-Amz-Signature=deadbeef');
eq('instagram cdn left alone',
  upgrade('https://scontent.cdninstagram.com/v/t51.png?w=320&stp=dst-jpg'),
  'https://scontent.cdninstagram.com/v/t51.png?w=320&stp=dst-jpg');
eq('shopify size suffix',
  upgrade('https://cdn.shopify.com/s/files/1/0/shirt_1024x1024.jpg'),
  'https://cdn.shopify.com/s/files/1/0/shirt.jpg');
eq('squarespace format',
  upgrade('https://images.squarespace-cdn.com/content/abc/photo?format=750w'),
  'https://images.squarespace-cdn.com/content/abc/photo?format=original');
eq('data url passthrough', upgrade('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');

// Rewrites that used to turn an image into something else.
eq('tracking parameter with an encoded page url is not unwrapped',
  upgrade('https://cdn.example.com/a.png?ref=https%3A%2F%2Fexample.com%2Farticle.html'),
  'https://cdn.example.com/a.png?ref=https%3A%2F%2Fexample.com%2Farticle.html');
eq('url= parameter pointing at a page is not followed',
  upgrade('https://cdn.example.com/a.png?url=https://example.com/landing'),
  'https://cdn.example.com/a.png?url=https://example.com/landing');
eq('reddit external-preview is left alone (signed, no i.redd.it copy)',
  upgrade('https://external-preview.redd.it/abc.jpg?width=640&s=sig'),
  'https://external-preview.redd.it/abc.jpg?width=640&s=sig');

/* ------------------------------------------------------------------ srcset */

const { parseSrcset } = lift('content.js', 'function parseSrcset(input)',
  '/* ------------------------------------------------- full-res "upgrades" */',
  ['parseSrcset']);

const set1 = parseSrcset('small.jpg 320w, medium.jpg 640w, large.jpg 1280w');
eq('srcset count', set1.length, 3);
eq('srcset widest url', set1[2].url, 'large.jpg');
eq('srcset widest descriptor', set1[2].desc, '1280w');
const set2 = parseSrcset('a.jpg, b.jpg 2x');
eq('srcset bare comma', [set2.length, set2[0].url, set2[1].desc], [2, 'a.jpg', '2x']);
const set3 = parseSrcset('https://x.com/i.jpg?a=1,b=2 1000w');
eq('srcset comma inside query', [set3.length, set3[0].url], [1, 'https://x.com/i.jpg?a=1,b=2']);

/* -------------------------------------------------------------- hls playlists */

const { parseMaster, parseMedia, playlistBlocker, bestVariant, hasSplitAudio } = H;

const MASTER_URL = 'https://video.twimg.com/ext_tw_video/1234567890/pu/pl/aBcDeF.m3u8';
const master = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=288000,RESOLUTION=320x568',
  '/ext_tw_video/1234567890/pu/pl/320x568/low.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=720x1280',
  '/ext_tw_video/1234567890/pu/pl/720x1280/high.m3u8'
].join('\n');
const variants = parseMaster(master, MASTER_URL);
eq('master variant count', variants.length, 2);
eq('tallest variant wins', bestVariant(variants).url,
  'https://video.twimg.com/ext_tw_video/1234567890/pu/pl/720x1280/high.m3u8');
eq('variant height recorded', bestVariant(variants).height, 1280);
eq('a muxed master has no split audio', hasSplitAudio(master), false);
eq('a separate audio rendition is recognised',
  hasSplitAudio('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8'), true);
eq('an audio rendition muxed into the video (no URI) is not split audio',
  hasSplitAudio('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8'), false);
eq('comment between tag and uri',
  parseMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9\n# note\nv/360.m3u8',
    'https://cdn.example.com/a/master.m3u8')[0].url,
  'https://cdn.example.com/a/v/360.m3u8');

const MEDIA_URL = 'https://video.twimg.com/ext_tw_video/1/pu/pl/720x1280/high.m3u8';
const fmp4 = ['#EXTM3U', '#EXT-X-VERSION:7',
  '#EXT-X-MAP:URI="/ext_tw_video/1/pu/vid/init.mp4"',
  '#EXTINF:3.000,', '/ext_tw_video/1/pu/vid/seg1.m4s',
  '#EXTINF:3.000,', '/ext_tw_video/1/pu/vid/seg2.m4s', '#EXT-X-ENDLIST'].join('\n');
const parsed = parseMedia(fmp4, MEDIA_URL);
eq('init segment resolved', parsed.init, 'https://video.twimg.com/ext_tw_video/1/pu/vid/init.mp4');
eq('segment count', parsed.segs.length, 2);
eq('segment resolved', parsed.segs[1], 'https://video.twimg.com/ext_tw_video/1/pu/vid/seg2.m4s');

const ts = parseMedia('#EXTM3U\n#EXTINF:10.0,\nseg0.ts\n#EXTINF:10.0,\nseg1.ts\n#EXT-X-ENDLIST',
  'https://cdn.example.com/v/720/index.m3u8');
eq('ts playlist has no init', ts.init, '');
eq('ts relative segment resolved', ts.segs[0], 'https://cdn.example.com/v/720/seg0.ts');

eq('clean playlist allowed', playlistBlocker(fmp4), '');
eq('aes key refused',
  playlistBlocker('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\nseg0.ts').length > 0, true);
eq('method none allowed', playlistBlocker('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\nseg0.ts'), '');
eq('byterange refused',
  playlistBlocker('#EXTM3U\n#EXT-X-BYTERANGE:75232@0\nseg0.ts').length > 0, true);

/* ----------------------------------------------------------- file names */

const nameHelpers = S;

eq('spaces and dashes kept', nameHelpers.sanitizeSegment('my photo-01.jpg'), 'my photo-01.jpg');
eq('illegal characters replaced', nameHelpers.sanitizeSegment('a/b:c*d?e"f<g>h|i'), 'a_b_c_d_e_f_g_h_i');
eq('trailing dot trimmed', nameHelpers.sanitizeSegment('  name.  '), 'name');
eq('template filled',
  nameHelpers.applyTemplate('{host}-{name}.{ext}', { host: 'example.com', name: 'pic', ext: 'jpg' }, 1),
  'example.com-pic.jpg');
eq('unknown token kept verbatim',
  nameHelpers.applyTemplate('{name}-{bogus}.{ext}', { name: 'pic', ext: 'jpg' }, 1), 'pic-{bogus}.jpg');
eq('index zero padded', nameHelpers.applyTemplate('{index}', {}, 42), '0042');

/* ----------------------------------------------------------------- config */

eq('nothing stored means the defaults', S.effective(undefined).folder, 'Snaffle/{host}');
eq('unchanged settings store nothing but the version', S.toStore(S.effective(null)), { v: S.CFG_VERSION });
eq('only the changed setting is stored',
  S.toStore(Object.assign(S.effective(null), { saveAs: true })), { v: S.CFG_VERSION, saveAs: true });

// What version 1.0 wrote at install: every default, including ones since changed.
const frozen = {
  enabled: true,
  key: { enabled: true, code: 'KeyD', label: 'Alt + D', ctrl: false, alt: true, shift: false, meta: false },
  mouse: { enabled: true, button: 1, label: 'Alt + Middle click', ctrl: false, alt: true, shift: false, meta: false },
  folder: 'HoverGrab/{host}', template: '{name}.{ext}', upgrade: true, toast: true
};
eq('an install-time copy of old defaults is not treated as a choice', S.toStore(frozen), { v: S.CFG_VERSION });
eq('so the old default folder gives way to the new one', S.effective(frozen).folder, 'Snaffle/{host}');
eq('and the old default shortcut gives way to the new one', S.keyLabel(S.effective(frozen).key), 'Alt + S');
eq('a real choice inside an old config survives',
  S.toStore(Object.assign({}, frozen, { folder: 'Pictures/{date}', key: Object.assign({}, frozen.key, { code: 'KeyG' }) })),
  { v: S.CFG_VERSION, key: { enabled: true, code: 'KeyG', ctrl: false, alt: true, shift: false, meta: false }, folder: 'Pictures/{date}' });
eq('a partly-set binding is completed from the defaults', S.effective({ mouse: { button: 2 } }).mouse,
  { enabled: true, button: 2, ctrl: false, alt: true, shift: false, meta: false });
eq('unknown keys are dropped', S.toStore({ nonsense: 1 }), { v: S.CFG_VERSION });

/* ---- a picture laid over another ---- */

{
  // A grid as the pixel-reader hands it back: `fn(u, v)` says how opaque.
  const grid = (w, h, fn) => {
    const cols = Math.min(48, w), rows = Math.min(48, h), alpha = [];
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) alpha.push(fn((x + 0.5) / cols, (y + 0.5) / rows));
    return { ok: true, w, h, cols, rows, alpha };
  };
  const mid = { u: 0.5, v: 0.5 }, corner = { u: 0.03, v: 0.03 };
  const opaque = grid(800, 600, () => 255);
  const blank = grid(800, 600, () => 0);
  const frame = grid(800, 600, (u, v) => (u < 1 / 7 || u > 6 / 7 || v < 1 / 7 || v > 6 / 7 ? 255 : 0));
  const logo = grid(800, 600, (u, v) => (u > 0.2 && u < 0.8 && v > 0.2 && v < 0.8 ? 255 : 0));
  const faint = grid(800, 600, (u) => (Math.floor(u * 48) % 10 === 0 ? 110 : 0));

  eq('an opaque picture is a picture', S.shieldSign(opaque, mid, false), '');
  eq('a few pixels stretched out are in the way, opaque or not', [S.shieldSign(grid(1, 1, () => 0), mid, false), S.shieldSign(grid(8, 8, () => 255), mid, false)], ['tiny', 'tiny']);
  eq('nine by nine is a small picture, not a spacer', S.shieldSign(grid(9, 9, () => 255), mid, false), '');
  eq('a blank sheet is in the way', S.shieldSign(blank, mid, false), 'clear');
  eq('a faint watermark is in the way', S.shieldSign(faint, mid, false), 'clear');
  eq('a frame is in the way where it is see-through, and a picture where it is not',
    [S.shieldSign(frame, mid, false), S.shieldSign(frame, corner, false)], ['clear-here', '']);
  eq('a logo is a picture where it is solid, and gives way at its see-through corner',
    [S.shieldSign(logo, mid, false), S.shieldSign(logo, corner, false)], ['', 'clear-here']);
  eq('with only a background behind it, a logo is a picture wherever the pointer is',
    [S.shieldSign(logo, corner, true), S.shieldSign(frame, mid, true)], ['', '']);
  eq('with only a background behind it, a blank sheet and a spacer are still in the way',
    [S.shieldSign(blank, null, true), S.shieldSign(grid(1, 1, () => 0), null, true)], ['clear', 'tiny']);
  eq('a watermark strong enough to be a picture is left alone when only a background is behind it',
    S.shieldSign(grid(800, 600, () => 30), null, true), '');
  eq('a pointer outside the picture decides nothing', S.shieldSign(frame, { u: 1.4, v: 0.5 }, false), '');
  eq('a picture that could not be read decides nothing', [S.shieldSign({ ok: false }, mid, false), S.shieldSign(null, mid, false)], ['', '']);

  // The reader itself, with a stand-in for the canvas.
  const fake = (px) => (w, h) => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: px(w, h) }) }) });
  const half = S.alphaGrid({}, 4, 2, fake((w, h) => { const d = new Uint8Array(w * h * 4); for (let i = 0; i < w * h; i++) d[i * 4 + 3] = i < w ? 255 : 0; return d; }));
  eq('the reader keeps each cell\'s opacity and the picture\'s real size', [half.ok, half.w, half.h, half.cols, half.rows, half.alpha.join()], [true, 4, 2, 4, 2, '255,255,255,255,0,0,0,0']);
  eq('a large picture is read on a small grid', (({ cols, rows }) => [cols, rows])(S.alphaGrid({}, 4000, 3000, fake((w, h) => new Uint8Array(w * h * 4)))), [48, 48]);
  eq('a picture with no size is not read', S.alphaGrid({}, 0, 0, fake(() => new Uint8Array(0))).ok, false);
}

/* ---- sites kept active ---- */

eq('an empty list of sites is a default, and is not stored', S.toStore(Object.assign(S.effective(null), { keepActive: [] })), { v: S.CFG_VERSION });
eq('a list of sites is stored and read back',
  S.effective(S.toStore(Object.assign(S.effective(null), { keepActive: ['example.com'] }))).keepActive, ['example.com']);
eq('a site is the bare host however it is written',
  ['example.com', 'https://www.Example.com/watch?v=1', 'http://example.com:8080/', '*.example.com', ' example.com. ', 'www.example.com'].map(S.cleanHost),
  ['example.com', 'example.com', 'example.com', 'example.com', 'example.com', 'example.com']);
eq('a name in another alphabet is kept in the form Chrome uses', S.cleanHost('https://m\u00fcnchen.de/'), 'xn--mnchen-3ya.de');
eq('what is not a site is refused',
  ['', '   ', 'two words', 'https://', 'exa_mple.com', '-bad.com', '[::1]', '*', 'a..b'].map(S.cleanHost),
  ['', '', '', '', '', '', '', '', '']);
eq('localhost and number addresses are sites', ['localhost:3000', '192.168.1.20'].map(S.cleanHost), ['localhost', '192.168.1.20']);
eq('the list is cleaned, with each site once and what is not a site left out',
  S.keepList('example.com\nhttps://www.example.com/a\n\nnot a site\nvideo.test, other.test'), ['example.com', 'video.test', 'other.test']);
eq('a stored list is cleaned the same way', S.keepList(['Example.com', 'example.com', 42, null]), ['example.com']);
eq('a site covers itself and everything under it, and nothing else',
  ['example.com', 'www.example.com', 'video.cdn.example.com', 'notexample.com', 'example.com.evil.test', 'example.org']
    .map((h) => S.hostKept(['example.com'], h)),
  ['example.com', 'example.com', 'example.com', '', '', '']);
eq('naming a part of a site does not cover the rest of it', S.hostKept(['video.example.com'], 'example.com'), '');
eq('Chrome is told the site and everything under it',
  S.keepPatterns(['example.com', 'localhost', '192.168.1.20']), ['*://*.example.com/*', '*://localhost/*', '*://192.168.1.20/*']);
eq('an empty list names no pages', S.keepPatterns([]), []);
eq('labels', [S.keyLabel(S.DEFAULTS.captureKey), S.mouseLabel(S.DEFAULTS.mouse), S.keyLabel(S.DEFAULTS.key, true)],
  ['Alt + Shift + S', 'Alt + Middle click', 'Option + S']);
eq('path building', S.buildPath({ name: 'pic', ext: 'jpg', host: 'example.com' }, { folder: 'Snaffle/{host}', template: '{name}.{ext}' }, 7),
  'Snaffle/example.com/pic.jpg');
eq('an empty name falls back to the host', S.buildPath({ name: '', ext: 'png', host: 'example.com' }, { folder: '', template: '{name}.{ext}' }, 7),
  'example.com.png');

/* --------------------------------------------------- shortcut warnings */

const bind = (code, mods) => Object.assign({ code, ctrl: false, alt: false, shift: false, meta: false }, mods || {});
const click = (button, mods) => Object.assign({ button, ctrl: false, alt: false, shift: false, meta: false }, mods || {});

eq('the default shortcuts raise no warning',
  ['key', 'captureKey', 'galleryKey', 'postKey'].map((k) => S.keyWarning(S.DEFAULTS[k]).text).concat(S.mouseWarning(S.DEFAULTS.mouse).text), ['', '', '', '', '']);
eq('alt+d is flagged as the address bar, but allowed',
  [/address bar/.test(S.keyWarning(bind('KeyD', { alt: true })).text), S.keyWarning(bind('KeyD', { alt: true })).blocked], [true, false]);
eq('ctrl+t is flagged as something Chrome never passes on',
  [/never passes it/.test(S.keyWarning(bind('KeyT', { ctrl: true })).text), S.keyWarning(bind('KeyT', { ctrl: true })).blocked], [true, true]);
eq('a bare letter is flagged', /single keys/.test(S.keyWarning(bind('KeyS')).text), true);
eq('a bare function key is not', S.keyWarning(bind('F8')).text, '');
eq('plain left click is refused', S.mouseWarning(click(0)).blocked, true);
eq('ctrl+alt+left click is flagged as split view', /split view/.test(S.mouseWarning(click(0, { ctrl: true, alt: true })).text), true);
eq('plain right click is flagged as replacing the menu', /right-click menu/.test(S.mouseWarning(click(2)).text), true);
eq('back button is flagged as unreliable', /may not work/.test(S.mouseWarning(click(3, { alt: true })).text), true);
eq('shift+middle click is fine', S.mouseWarning(click(1, { shift: true })).text, '');

/* ------------------------------------------------- download verdict helpers */

const dl = S;

eq('extension-less name takes the served type', dl.nameForMime('Snaffle/x/808080.jpg', 'image/webp'), 'Snaffle/x/808080.webp');
eq('jpg address serving webp is renamed', dl.nameForMime('photo.jpg', 'image/webp; charset=binary'), 'photo.webp');
eq('jpeg and jpg are the same type', dl.nameForMime('photo.jpeg', 'image/jpeg'), 'photo.jpeg');
eq('matching type is untouched', dl.nameForMime('a/b/clip.mp4', 'video/mp4'), 'a/b/clip.mp4');
eq('unknown type is untouched', dl.nameForMime('file.bin', 'application/octet-stream'), 'file.bin');
eq('name with no extension gains one', dl.nameForMime('folder/key', 'image/png'), 'folder/key.png');

eq('html is not media', dl.notMedia('text/html; charset=utf-8'), true);
eq('json is not media', dl.notMedia('application/json'), true);
eq('svg is media despite being xml', dl.notMedia('image/svg+xml'), false);
eq('octet-stream is given the benefit of the doubt', dl.notMedia('application/octet-stream'), false);
eq('missing type is given the benefit of the doubt', dl.notMedia(''), false);

const { streamGroups } = lift('background.js', 'function streamGroups(entries)', 'async function findStream(',
  ['streamGroups']);

// One video is a master playlist plus the variants the player then asks for.
const oneVideo = streamGroups([
  { url: 'https://v.example.com/ext_tw_video/9/pu/pl/master.m3u8', ts: 1 },
  { url: 'https://v.example.com/ext_tw_video/9/pu/pl/avc1/720x1280/v.m3u8', ts: 2 },
  { url: 'https://v.example.com/ext_tw_video/9/pu/pl/mp4a/128000/a.m3u8', ts: 3 }
]);
eq('master and its variants count as one stream', oneVideo.length, 1);
eq('the group is represented by its master', oneVideo[0].url, 'https://v.example.com/ext_tw_video/9/pu/pl/master.m3u8');
const twoVideos = streamGroups([
  { url: 'https://v.example.com/hls/b/master.m3u8', ts: 5 },
  { url: 'https://v.example.com/hls/c/master.m3u8', ts: 2 },
  { url: 'https://v.example.com/hls/c/hi.m3u8', ts: 3 }
]);
eq('separate directories are separate streams', twoVideos.length, 2);
eq('groups are ordered by most recent activity', twoVideos[twoVideos.length - 1].url, 'https://v.example.com/hls/b/master.m3u8');

/* ------------------------------------------------------------------- PDF */

const Pdf = require('../pdf.js');

(async () => {
  // Not a real JPEG - the writer only embeds the bytes, it does not parse them.
  const jpeg = new Uint8Array(512).fill(0x5a);
  const text = Buffer.concat(Pdf.build([{ jpeg, width: 1200, height: 9000 }]).map((c) => Buffer.from(c))).toString('latin1');

  eq('pdf header', text.slice(0, 8), '%PDF-1.4');
  eq('pdf trailer present', /startxref\n(\d+)\n%%EOF\n$/.test(text), true);

  const startxref = parseInt(/startxref\n(\d+)\n%%EOF/.exec(text)[1], 10);
  eq('startxref points at the xref table', text.slice(startxref, startxref + 4), 'xref');

  // Every offset in the table must land exactly on its object header.
  const table = text.slice(startxref);
  const entries = table.match(/^(\d{10}) 00000 n $/gm) || [];
  eq('xref lists five objects', entries.length, 5);
  let offsetsOk = true;
  entries.forEach((line, i) => {
    const off = parseInt(line.slice(0, 10), 10);
    if (!text.startsWith(String(i + 1) + ' 0 obj', off)) offsetsOk = false;
  });
  eq('every xref offset lands on its object', offsetsOk, true);

  eq('image stream length declared correctly',
    parseInt(/\/Filter \/DCTDecode \/Length (\d+)/.exec(text)[1], 10), jpeg.length);
  eq('jpeg bytes embedded', text.indexOf('ZZZZZZZZ') > 0, true);

  // A 1200x9000 capture is taller than the 14400pt page limit allows at 612pt
  // wide, so the page must be clamped and the width scaled to match.
  const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(text);
  const ptW = parseFloat(box[1]);
  const ptH = parseFloat(box[2]);
  eq('page height within the pdf limit', ptH <= 14400, true);
  eq('page keeps the image aspect ratio', Math.abs((ptW / ptH) - (1200 / 9000)) < 0.01, true);

  // A capture too tall for one image is several, and so several pages.
  const three = Buffer.concat(Pdf.build([
    { jpeg: new Uint8Array(100).fill(0x41), width: 1000, height: 16000 },
    { jpeg: new Uint8Array(200).fill(0x42), width: 1000, height: 16000 },
    { jpeg: new Uint8Array(300).fill(0x43), width: 1000, height: 4000 }
  ]).map((c) => Buffer.from(c))).toString('latin1');
  eq('three images make three pages', [/\/Count 3 /.test(three), (three.match(/\/Type \/Page /g) || []).length], [true, 3]);
  const sx3 = parseInt(/startxref\n(\d+)\n%%EOF/.exec(three)[1], 10);
  const rows3 = three.slice(sx3).match(/^(\d{10}) 00000 n $/gm) || [];
  eq('eleven objects: catalog, page tree, and three per page', rows3.length, 11);
  eq('every offset in the multi-page file lands on its object',
    rows3.every((line, i) => three.startsWith(String(i + 1) + ' 0 obj', parseInt(line.slice(0, 10), 10))), true);
  eq('each page points at its own image and content',
    [/\/Im0 4 0 R[^\n]*\/Contents 5 0 R/.test(three), /\/Im0 7 0 R[^\n]*\/Contents 8 0 R/.test(three), /\/Im0 10 0 R[^\n]*\/Contents 11 0 R/.test(three)], [true, true, true]);
  eq('the page tree lists all three pages', /\/Kids \[3 0 R 6 0 R 9 0 R\]/.test(three), true);

  /* -------------------------------------------------- html / script wiring */

  // A typo in an id throws on page load and the whole options page dies, so
  // check that every id these scripts reach for is actually in the markup.
  for (const [js, html] of [['options.js', 'options.html'], ['popup.js', 'popup.html'], ['result.js', 'result.html']]) {
    const ids = new Set();
    for (const m of read(html).matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
    const wanted = new Set();
    for (const m of read(js).matchAll(/\$\('([^']+)'\)/g)) wanted.add(m[1]);
    const missing = [...wanted].filter((id) => !ids.has(id));
    eq(js + ' references only ids present in ' + html, missing, []);
  }

  // Every id the options page collects must exist as a default, or Save writes
  // a key nothing reads.
  const flags = /const FLAGS = \[([\s\S]*?)\];/.exec(read('options.js'))[1]
    .match(/'([^']+)'/g).map((x) => x.replace(/'/g, ''));
  eq('every options flag has a default', flags.filter((k) => !(k in S.DEFAULTS)), []);

  // The three key bindings must not ship colliding defaults.
  const sigs = ['key', 'captureKey', 'galleryKey', 'postKey'].map((k) => {
    const b = S.DEFAULTS[k];
    return [b.code, b.ctrl, b.alt, b.shift, b.meta].join('|');
  });
  eq('default key bindings are distinct', new Set(sigs).size, sigs.length);

  /* ------------------------------------------------------- accessibility */

  // Found by a design review; kept from coming back.
  const uiCss = ['options.css', 'popup.css', 'result.css', 'gallery.js', 'content.js'].map((x) => [x, read(x)]);
  eq('no focus outline is removed without a replacement in the same rule',
    uiCss.flatMap(([file, src]) => (src.match(/[^{}]*\{[^{}]*outline:\s*none[^{}]*\}/g) || [])
      .filter((rule) => !/outline:\s*\d/.test(rule) && !/box-shadow|background/.test(rule.replace(/outline:\s*none/, '')))
      .map(() => file)), []);
  eq('no text is set smaller than 12px',
    uiCss.flatMap(([file, src]) => (src.match(/font(?:-size)?:[^;}]*?\b(\d+(?:\.\d+)?)px/g) || [])
      .filter((decl) => parseFloat(/(\d+(?:\.\d+)?)px/.exec(decl)[1]) < 12).map((decl) => file + ': ' + decl.trim())), []);

  const optionsHtml = read('options.html');
  for (const id of ['key', 'mouse', 'capture', 'gallery']) {
    // The button's text is the current shortcut, so its name must add what the
    // shortcut is for rather than replace the text.
    eq(id + ' recorder is named by its trigger title plus its own text',
      new RegExp('id="' + id + 'Rec"[^>]*aria-labelledby="' + id + 'Name ' + id + 'Rec"').test(optionsHtml) &&
      new RegExp('id="' + id + 'Name"').test(optionsHtml) && !new RegExp('id="' + id + 'Rec"[^>]*aria-label=').test(optionsHtml), true);
    eq(id + ' recorder hint is announced when it changes',
      new RegExp('id="' + id + 'Hint"[^>]*aria-live="polite"').test(optionsHtml), true);
  }
  const popupHtml = read('popup.html');
  eq('the popup switch has a name that does not assert a state',
    [/id="enabled"/.test(popupHtml), /role="switch"[^>]*id="enabled"[^>]*aria-label="Snaffle"/.test(popupHtml), /is on"/.test(popupHtml)], [true, true, false]);
  eq('recent-file buttons say what they do', /setAttribute\('aria-label', 'Show ' \+ name/.test(read('popup.js')), true);
  eq('theme-coloured buttons take their text colour from the theme',
    /button\.ghost\.danger\s*\{[^}]*color:\s*var\(--card\)/.test(read('options.css')), true);

  // Only the core is in every frame of every page. The screenshot and media
  // list code is loaded into a tab when asked for.
  const manifest = JSON.parse(read('manifest.json'));
  eq('always-on content scripts are the shared module and the core, in that order',
    manifest.content_scripts[0].js, ['shared.js', 'content.js']);

  // Every file the extension loads at run time must exist.
  const wantedFiles = ['shared.js', 'hls.js', 'tracks.js', 'pdf.js', 'offscreen.html', 'offscreen.js', 'capture.js', 'gallery.js',
    'result.html', 'result.js', 'result.css',
    'vendor/mediabunny.min.mjs', 'vendor/mediabunny.LICENSE.txt', manifest.background.service_worker, manifest.options_page];
  eq('every file loaded at run time is present', wantedFiles.filter((x) => !fs.existsSync(path.join(ROOT, x))), []);
  // The list the tests load and the release zip is built from must cover
  // everything the extension reaches for, and name nothing that is not there.
  const shipped = require('../tools/shipped.js');
  eq('the shipped-file list covers every file loaded at run time', wantedFiles.filter((x) => !shipped.FILES.includes(x)), []);
  eq('every shipped file exists', shipped.FILES.concat(shipped.DOCS).filter((x) => !fs.existsSync(path.join(ROOT, x))), []);
  eq('every icon the manifest names is shipped', Object.values(manifest.icons).filter((x) => !shipped.FILES.includes(x)), []);
  eq('the licence is MIT and travels with the release', [/^MIT License/.test(read('LICENSE')), shipped.DOCS.includes('LICENSE')], [true, true]);
  eq('the worker page loads its scripts in dependency order',
    [...read('offscreen.html').matchAll(/src="([^"]+)"/g)].map((m) => m[1]), ['shared.js', 'hls.js', 'tracks.js', 'offscreen.js']);
  eq('the service worker loads the track module before it is used',
    /importScripts\('shared\.js', 'tracks\.js'\)/.test(read('background.js')), true);
  for (const html of ['options.html', 'popup.html', 'result.html']) {
    eq(html + ' loads the shared module before its own script',
      [...read(html).matchAll(/<script src="([^"]+)"/g)].map((m) => m[1])[0], 'shared.js');
  }
  eq('permissions cover what the service worker calls',
    ['scripting', 'offscreen', 'declarativeNetRequestWithHostAccess', 'downloads', 'webRequest', 'storage', 'contextMenus']
      .filter((p) => !manifest.permissions.includes(p)), []);
  eq('manifest description fits the store limit', manifest.description.length <= 132, true);
  const api = /const api = \{([\s\S]*?)\n {2}\};/.exec(read('content.js'))[1];
  const used = new Set();
  for (const f of ['capture.js', 'gallery.js']) {
    for (const m of read(f).matchAll(/\bapi\.([A-Za-z_$][\w$]*)/g)) used.add(m[1]);
  }
  const notExported = [...used].filter((n) => !new RegExp('\\b' + n + '\\b').test(api));
  eq('capture.js and gallery.js only use exported helpers', notExported, []);

  console.log(fails ? '\n' + fails + ' FAILURE(S)' : '\nAll ' + 'checks passed.');
  process.exit(fails ? 1 : 0);
})();
