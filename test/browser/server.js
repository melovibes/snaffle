/* Fixture server for the browser tests. Two instances run on different ports so
   pages can embed genuinely cross-origin content. Every request is logged, so a
   test can ask "which URL did the extension actually fetch?" instead of
   trusting what the UI claims. */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');

const FIXTURES = path.join(__dirname, 'fixtures');
const MEDIA = path.join(__dirname, 'media');

// Pictures put over other pictures to be in the way of them. All of one
// colour (black); what differs is where they can be seen through.
//   blank  see-through everywhere
//   mark   see-through but for thin slanting stripes at less than half strength
//   frame  an opaque border a seventh of the way in, see-through inside it
//   logo   an opaque block in the middle, see-through around it
function clearPng(w, h, kind) {
  const key = 'clear/' + w + 'x' + h + '/' + kind;
  if (pngCache.has(key)) return pngCache.get(key);
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / w, v = y / h;
      let a = 0;
      if (kind === 'mark') a = (x + y) % 40 < 4 ? 110 : 0;
      else if (kind === 'frame') a = (u < 1 / 7 || u > 6 / 7 || v < 1 / 7 || v > 6 / 7) ? 255 : 0;
      else if (kind === 'logo') a = (u > 0.2 && u < 0.8 && v > 0.2 && v < 0.8) ? 255 : 0;
      png.data[(y * w + x) * 4 + 3] = a;
    }
  }
  const buf = PNG.sync.write(png);
  pngCache.set(key, buf);
  return buf;
}

// The classic spacer: one see-through pixel, as a GIF.
const DOT_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const pngCache = new Map();
function solidPng(w, h, hex) {
  const key = w + 'x' + h + '/' + hex;
  if (pngCache.has(key)) return pngCache.get(key);
  const png = new PNG({ width: w, height: h });
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  for (let i = 0; i < w * h; i++) {
    png.data[i * 4] = r; png.data[i * 4 + 1] = g; png.data[i * 4 + 2] = b; png.data[i * 4 + 3] = 255;
  }
  const buf = PNG.sync.write(png);
  pngCache.set(key, buf);
  return buf;
}

// A small generated landscape, for the demo page: a sky, a sun and two lines
// of hills. Drawn in proportions, so the same number gives the same picture
// at any size - a thumbnail and its full-size original really do match.
const SCENES = [
  ['2b1b4a', 'ff8a5c', 'ffe29a', '5a2d5e', '2a1533'],
  ['7ec8e3', 'fdf6e3', 'ffffff', '5fa777', '2f6b4f'],
  ['0f2042', '4a6fa5', 'f4f1de', '22335a', '0b1630'],
  ['f6c177', 'fbe3b5', 'fff4d6', 'c97b4a', '8a4b2a'],
  ['b8e0d2', 'eaf4f4', 'fefae0', '6a994e', '386641'],
  ['48cae4', 'caf0f8', 'ffffff', '0077b6', '023e8a'],
  ['10002b', '5a189a', 'e0aaff', '3c096c', '1a0033'],
  ['ffb4a2', 'ffe5d9', 'ffffff', 'b5838d', '6d6875'],
  ['90e0ef', 'f1faee', 'fff3b0', 'e09f3e', '9e2a2b']
];
const rgb = (hex) => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (n) => Math.max(0, Math.min(1, n));

function scenePng(w, h, n) {
  const key = 'art' + w + 'x' + h + '/' + n;
  if (pngCache.has(key)) return pngCache.get(key);
  const [top, low, sun, far, near] = SCENES[n % SCENES.length].map(rgb);
  const png = new PNG({ width: w, height: h });
  const sunX = 0.2 + ((n * 37) % 60) / 100, sunY = 0.26 + ((n * 13) % 20) / 100, sunR = 0.085;
  const aspect = w / h;
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      let c = mix(top, low, Math.pow(v, 1.15));
      const d = Math.hypot((u - sunX) * aspect, v - sunY);
      c = mix(c, sun, 0.35 * clamp01(1 - d / (sunR * 3.2)));          // glow
      c = mix(c, sun, clamp01((sunR - d) * h + 0.5));                  // disc
      const farY = 0.62 + 0.06 * Math.sin(u * 8.2 + n) + 0.025 * Math.sin(u * 19.5 + n * 2);
      c = mix(c, mix(far, near, clamp01((v - farY) * 1.2)), clamp01((v - farY) * h + 0.5));
      const nearY = 0.79 + 0.07 * Math.sin(u * 5.7 + n * 1.7) + 0.02 * Math.sin(u * 27 + n);
      c = mix(c, near, clamp01((v - nearY) * h + 0.5));
      const i = (y * w + x) * 4;
      png.data[i] = c[0]; png.data[i + 1] = c[1]; png.data[i + 2] = c[2]; png.data[i + 3] = 255;
    }
  }
  const buf = PNG.sync.write(png);
  pngCache.set(key, buf);
  return buf;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.mp4': 'video/mp4', '.m4s': 'video/iso.segment',
  '.m3u8': 'application/vnd.apple.mpegurl'
};

// Fake HLS streams: the bytes say which stream and rendition they came from,
// so an assembled file can be checked for exactly the right pieces in order.
function fakeHls(vid, file) {
  if (file === 'master.m3u8') {
    return [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180',
      'lo.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      'hi.m3u8'
    ].join('\n');
  }
  if (file === 'master-audio.m3u8') {
    return [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"',
      'hi.m3u8'
    ].join('\n');
  }
  const m = /^(hi|lo|audio)\.m3u8$/.exec(file);
  if (m) {
    return [
      '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2',
      '#EXT-X-MAP:URI="' + m[1] + '-init.mp4"',
      '#EXTINF:2.0,', m[1] + '-seg0.m4s',
      '#EXTINF:2.0,', m[1] + '-seg1.m4s',
      '#EXTINF:2.0,', m[1] + '-seg2.m4s',
      '#EXT-X-ENDLIST'
    ].join('\n');
  }
  const s = /^(hi|lo|audio)-(init\.mp4|seg\d\.m4s)$/.exec(file);
  if (s) return Buffer.from('[' + vid + ':' + s[1] + ':' + s[2] + ']');
  return null;
}

// `secure`, when given, also serves the same pages over HTTPS:
//   { key, cert, port, peerPort }
// Chrome will only speak HTTPS to some well-known names, Instagram's among
// them, so a fixture served under such a name has to be on this side.
function start(port, peerPort, secure) {
  const log = [];
  let slowMs = 0;   // per-segment delay for /real and /guarded, set by a test
  let slowAll = 0;  // delay before the bytes of a /media file, set by a test
  const toStall = []; // patterns: the next request to match each is never answered

  const handler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:' + port);
    const p = url.pathname;
    log.push({ path: p, search: url.search, referer: req.headers.referer || '', range: req.headers.range || '', t: Date.now() });

    const send = (status, type, body, extra) => {
      res.writeHead(status, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store' }, extra || {}));
      res.end(body);
    };
    const CORS = { 'Access-Control-Allow-Origin': '*' };

    // A connection that opens and then says nothing, the way a stuck one does.
    const stuck = toStall.findIndex((re) => re.test(p));
    if (stuck >= 0) { toStall.splice(stuck, 1); return; }

    let m;

    // /img/<w>x<h>/<hex>/<name>.png - a solid PNG whose size identifies it.
    if ((m = /^\/img\/(\d+)x(\d+)\/([0-9a-f]{6})\/[^/]+\.png$/i.exec(p))) {
      return send(200, 'image/png', solidPng(+m[1], +m[2], m[3]));
    }
    // The same picture under a name and a type that say JPEG, which is what
    // most photographs are called.
    if ((m = /^\/img\/(\d+)x(\d+)\/([0-9a-f]{6})\/[^/]+\.jpg$/i.exec(p))) {
      return send(200, 'image/jpeg', solidPng(+m[1], +m[2], m[3]));
    }
    // /clear/dot.gif and /clear/<w>x<h>/<kind>/<name>.png - pictures made to
    // lie over other pictures (see clearPng).
    if (p === '/clear/dot.gif') return send(200, 'image/gif', DOT_GIF);
    if ((m = /^\/clear\/(\d+)x(\d+)\/(blank|mark|frame|logo)\/[^/]+\.png$/i.exec(p))) {
      if (+m[1] > 2400 || +m[2] > 2400) return send(400, 'text/plain', 'too large');
      return send(200, 'image/png', clearPng(+m[1], +m[2], m[3]));
    }
    // /art/<w>x<h>/<n>/<name>.png - a generated landscape, for the demo page.
    if ((m = /^\/art\/(\d+)x(\d+)\/(\d+)\/[^/]+\.png$/i.exec(p))) {
      if (+m[1] > 2400 || +m[2] > 2400) return send(400, 'text/plain', 'too large');
      return send(200, 'image/png', scenePng(+m[1], +m[2], +m[3]));
    }
    // /noext/<w>x<h>/<hex> - same, but no extension and a caller-chosen type.
    if ((m = /^\/noext\/(\d+)x(\d+)\/([0-9a-f]{6})$/i.exec(p))) {
      return send(200, url.searchParams.get('ct') || 'image/png', solidPng(+m[1], +m[2], m[3]));
    }
    // /lie/<name>.<ext> - WebP bytes under another name, sent as whatever
    // ?ct= says (image/png unless told otherwise). What a careless CDN does.
    if (/^\/lie\/[^/]+$/.test(p)) {
      return send(200, url.searchParams.get('ct') || 'image/png', fs.readFileSync(path.join(MEDIA, 'tiny.webp')), CORS);
    }
    // An "image" URL that answers 200 with a web page, like a hotlink landing page.
    if (/^\/htmlimg\//.test(p)) {
      return send(200, 'text/html; charset=utf-8', '<html><body>This is not an image.</body></html>');
    }
    // Hotlink protection: only served when a Referer is present.
    if ((m = /^\/protected\/[^/]+\.png$/.exec(p))) {
      if (!req.headers.referer) return send(403, 'text/plain', 'hotlinking refused');
      return send(200, 'image/png', solidPng(300, 200, '884400'), url.searchParams.has('cors') ? CORS : {});
    }
    if (p === '/article.html') {
      return send(200, 'text/html; charset=utf-8', '<html><body><h1>An article, not an image</h1></body></html>');
    }

    // Fake streams, with and without CORS.
    if ((m = /^\/(hls|hlsnocors)\/([a-z0-9]+)\/(.+)$/.exec(p))) {
      const body = fakeHls(m[2], m[3]);
      if (body == null) return send(404, 'text/plain', 'no such piece');
      const type = /\.m3u8$/.test(m[3]) ? TYPES['.m3u8'] : 'video/mp4';
      return send(200, type, body, m[1] === 'hls' ? CORS : {});
    }

    // Real ffmpeg-made streams: /real/<set>/<file>. `guarded` serves the same
    // files behind a Referer check, the way hotlink-protected CDNs serve video.
    // ?slow=N delays each segment by N ms, to keep a download running.
    if ((m = /^\/(real|guarded)\/([a-z]+)\/([^/]+)$/.exec(p))) {
      if (m[1] === 'guarded' && !/^http:\/\/127\.0\.0\.1:\d+\//.test(req.headers.referer || '')) {
        return send(403, 'text/plain', 'referer required', CORS);
      }
      const file = path.join(MEDIA, m[2], m[3]);
      if (!fs.existsSync(file)) return send(404, 'text/plain', 'missing', CORS);
      const ext = path.extname(file);
      const type = TYPES[ext] || (ext === '.ts' ? 'video/mp2t' : 'application/octet-stream');
      const slow = /\.(m4s|ts)$/.test(file) ? slowMs : 0;
      return setTimeout(() => send(200, type, fs.readFileSync(file), CORS), slow);
    }
    if ((m = /^\/vendor\/([^/]+)$/.exec(p))) {
      const file = path.join(__dirname, '..', '..', 'vendor', m[1]);
      if (fs.existsSync(file)) return send(200, 'text/javascript', fs.readFileSync(file), CORS);
    }

    // A real fMP4 HLS stream under X-shaped paths, so the media id in the
    // poster and in the playlist URL line up the way they do on X.
    if ((m = /^\/ext_tw_video\/(\d+)\/pu\/pl\/(.+)$/.exec(p))) {
      if (m[2] === 'master.m3u8') {
        return send(200, TYPES['.m3u8'],
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240\nmedia.m3u8\n', CORS);
      }
      const file = path.join(MEDIA, path.basename(m[2]));
      if (fs.existsSync(file)) {
        return send(200, TYPES[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file), CORS);
      }
      return send(404, 'text/plain', 'missing');
    }
    if ((m = /^\/ext_tw_video_thumb\/(\d+)\/pu\/img\/[^/]+\.png$/.exec(p))) {
      return send(200, 'image/png', solidPng(320, 240, '334455'));
    }
    if ((m = /^\/media\/([^/]+)$/.exec(p))) {
      const file = path.join(MEDIA, m[1]);
      if (fs.existsSync(file)) {
        const all = fs.readFileSync(file);
        if (!slowAll) return send(200, TYPES[path.extname(file)] || 'application/octet-stream', all);
        // Headers and a first piece at once, the rest after a wait: a
        // download that is under way and not yet finished.
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': all.length, 'Cache-Control': 'no-store' });
        res.write(all.subarray(0, Math.floor(all.length / 2)));
        return setTimeout(() => res.end(all.subarray(Math.floor(all.length / 2))), slowAll);
      }
    }

    // A CDN that serves video the way Instagram's does: each track is one
    // whole file, asked for a byte range at a time through the address.
    //   /o1/v/t2/f2/<set>/<name>.mp4?...&oh=<signature>&bytestart=&byteend=
    // The signature must arrive exactly as the page wrote it. The set
    // `strict` refuses a request for the whole file and hands out at most
    // 50,000 bytes at a time, to exercise the range-by-range route. The set
    // `stall` sends two fifths of a whole file and then goes quiet with the
    // connection open, but serves ranges; `dead` does the same and also
    // goes quiet on any range past the start, so nothing can finish.
    if ((m = /^\/o1\/v\/t2\/f2\/([a-z0-9]+)\/([a-z-]+)\.mp4$/.exec(p))) {
      if (!/[?&]oh=00_Af-x%2By(&|$)/.test(req.url)) return send(403, 'text/plain', 'bad signature', CORS);
      const alias = { 'v-other': 'v-lo', 'a-other': 'a' };
      const file = path.join(MEDIA, 'ig', (alias[m[2]] || m[2]) + '.mp4');
      if (!fs.existsSync(file)) return send(404, 'text/plain', 'missing', CORS);
      const all = fs.readFileSync(file);
      const strict = m[1] === 'strict';
      const stalling = m[1] === 'stall' || m[1] === 'dead';
      if (!url.searchParams.has('bytestart')) {
        if (stalling) {
          res.writeHead(200, Object.assign({ 'Content-Type': 'video/mp4', 'Content-Length': all.length, 'Cache-Control': 'no-store' }, CORS));
          res.write(all.subarray(0, Math.floor(all.length * 0.4)));
          return;                       // and never another byte
        }
        return strict ? send(403, 'text/plain', 'ranges only', CORS) : send(200, 'video/mp4', all, CORS);
      }
      const from = Number(url.searchParams.get('bytestart'));
      if (m[1] === 'dead' && from >= 5000) return;
      let to = Math.min(all.length - 1, Number(url.searchParams.get('byteend')));
      if (!(from >= 0) || from >= all.length) return send(416, 'text/plain', 'past the end', CORS);
      if (strict) to = Math.min(to, from + 49999);
      return send(200, 'video/mp4', all.subarray(from, to + 1), CORS);
    }
    // A page at an Instagram-shaped address, for the naming rules.
    if (/^\/(?:[A-Za-z0-9._]+\/)?(?:reel|p)\/[A-Za-z0-9_-]+\/?$/.test(p)) {
      const html = fs.readFileSync(path.join(FIXTURES, url.searchParams.has('carousel') ? 'ig-carousel.html' : 'ig.html'), 'utf8')
        .replace(/\{\{CDN\}\}/g, secure
          ? 'https://scontent-test-1.cdninstagram.com:' + secure.peerPort
          : 'http://scontent-test-1.cdninstagram.com:' + peerPort);
      return send(200, TYPES['.html'], html);
    }

    // Static fixture pages. {{A}} and {{B}} become the two origins.
    if ((m = /^\/pages\/([a-z0-9-]+\.html)$/.exec(p))) {
      const file = path.join(FIXTURES, m[1]);
      if (fs.existsSync(file)) {
        const html = fs.readFileSync(file, 'utf8')
          .replace(/\{\{A\}\}/g, 'http://127.0.0.1:' + port)
          .replace(/\{\{B\}\}/g, 'http://127.0.0.1:' + peerPort)
          .replace(/\{\{A_ENC\}\}/g, encodeURIComponent('http://127.0.0.1:' + port));
        return send(200, TYPES['.html'], html);
      }
    }
    if (p === '/favicon.ico') return send(204, 'image/x-icon', '');

    send(404, 'text/plain', 'not found: ' + p);
  };

  const server = http.createServer(handler);
  const tls = secure ? https.createServer({ key: secure.key, cert: secure.cert }, handler) : null;
  const listening = (srv, at) => new Promise((r) => srv.listen(at, '127.0.0.1', r));
  const closed = (srv) => new Promise((r) => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });

  return new Promise((resolve) => {
    Promise.all([listening(server, port)].concat(tls ? [listening(tls, secure.port)] : [])).then(() => resolve({
      port,
      origin: 'http://127.0.0.1:' + port,
      log,
      mark: () => log.length,
      slow: (ms) => { slowMs = ms; },
      slowMedia: (ms) => { slowAll = ms; },
      stallNext: (re) => { toStall.push(re); },
      since: (mark) => log.slice(mark),
      close: () => Promise.all([closed(server)].concat(tls ? [closed(tls)] : []))
    }));
  });
}

// A certificate made on the spot and trusted by nobody. The test browser is
// told to accept it; it never leaves this machine.
async function throwawayCert() {
  const made = await require('selfsigned').generate([{ name: 'commonName', value: 'snaffle-test' }], { days: 2, keySize: 2048 });
  return { key: made.private, cert: made.cert };
}

module.exports = { start, solidPng, throwawayCert };
