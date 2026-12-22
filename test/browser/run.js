/* Browser tests: the real extension, in real Chromium, against local fixtures.
     node test/browser/run.js            run everything
     node test/browser/run.js grab       run one area (grab | stream | ig | shot | list | ui | life)

   Each check states the behaviour a user should get and records what actually
   happened. A failing check is a defect in the extension, not a broken test.
   Exit code is 0 only when nothing unexpected failed: checks listed in
   KNOWN_FAILING are defects that are understood and scheduled, and they are
   reported without failing the run. A check on that list that starts passing
   is reported too, so the list cannot go stale. */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { PNG } = require('pngjs');
const { launch, sleep } = require('./harness');
const { start, throwawayCert } = require('./server');

// Defect id -> the phase that fixes it. See docs/phase0-findings.md.
const KNOWN_FAILING = {};

const only = process.argv[2] || '';
const results = [];

async function check(area, id, item, expect, fn) {
  if (only && only !== area) return;
  const row = { area, id, item, expect, ok: false, observed: '' };
  try {
    const r = await fn();
    row.ok = !!r.ok;
    row.observed = r.observed;
    if (r.untested) row.untested = true;
  } catch (e) {
    row.observed = 'harness error: ' + String((e && e.message) || e).split('\n')[0];
    row.error = true;
  }
  results.push(row);
  const known = !row.ok && !row.untested && KNOWN_FAILING[id];
  const tag = row.untested ? 'SKIP' : row.ok ? ' ok ' : known ? 'KNWN' : 'FAIL';
  console.log('[' + tag + '] ' + id + '  ' + expect + '\n        -> ' + row.observed);
}

const clean = (t) => String(t).replace(/[^ -~]/g, '?').slice(0, 140);
const base = (u) => {
  if (/^data:/i.test(u)) return 'data:' + (/^data:([^;,]+)/i.exec(u) || [])[1];
  if (/^blob:/i.test(u)) return 'blob';
  try { return new URL(u).pathname.split('/').pop(); } catch (_) { return String(u).slice(0, 40); }
};

(async () => {
  const cert = await throwawayCert();
  const A = await start(4701, 4702, { key: cert.key, cert: cert.cert, port: 4711, peerPort: 4712 });
  const B = await start(4702, 4701, { key: cert.key, cert: cert.cert, port: 4712, peerPort: 4711 });
  // Names for the fixture servers, so pages can be served from Instagram-shaped
  // addresses. Nothing here reaches the real site.
  const h = await launch({
    insecure: true,
    args: ['--host-resolver-rules=MAP www.instagram.com 127.0.0.1, MAP *.cdninstagram.com 127.0.0.1', '--ignore-certificate-errors']
  });

  const clearToast = (target) => target.evaluate(() => {
    const host = document.getElementById('__snaffle_ui');
    if (host && host.shadowRoot) host.shadowRoot.querySelectorAll('.toast').forEach((t) => t.remove());
  }).catch(() => {});

  // Every message a page shows from now on, however briefly: a notice that is
  // up for a moment between two polls is still something the user was told.
  const watchToasts = (page) => page.evaluate(() => {
    window.__seen = [];
    if (window.__seenTimer) clearInterval(window.__seenTimer);
    let watching = null;
    const note = () => {
      for (const m of watching.querySelectorAll('.toast .msg')) {
        const t = m.textContent;
        if (t && window.__seen[window.__seen.length - 1] !== t) window.__seen.push(t);
      }
    };
    const attach = () => {
      const host = document.getElementById('__snaffle_ui');
      if (!host || !host.shadowRoot || watching === host.shadowRoot) return;
      watching = host.shadowRoot;
      new MutationObserver(note).observe(watching, { subtree: true, childList: true, characterData: true });
      note();
    };
    attach();
    window.__seenTimer = setInterval(attach, 50);
  });
  const seenToasts = (page) => page.evaluate(() => window.__seen || []).catch(() => []);

  // What a run of the extension left behind, observed three ways.
  async function outcome(hh, page, marks, wait) {
    await sleep(wait || 900);
    const later = await hh.toast(page);
    const api = (await hh.apiDownloads()).filter((d) => !marks.ids.has(d.id));
    const anchors = hh.pageDownloads.slice(marks.pd).map((d) => d.suggestedFilename());
    // Chrome records every download, however it was started; the newest
    // finished one holds the bytes that reached the disk.
    const done = api.filter((d) => d.state === 'complete');
    let bytes = null;
    if (done.length) { try { bytes = fs.readFileSync(done[done.length - 1].filename); } catch (_) {} }
    return { finalToast: later ? later.text : '', api, anchors, bytes };
  }
  const mark = async (hh) => ({ ids: new Set((await hh.apiDownloads()).map((d) => d.id)), pd: hh.pageDownloads.length });

  async function grab(page, selector, o) {
    const opt = Object.assign({ via: 'key', frame: null, settle: 6000 }, o || {});
    const marks = await mark(h);
    const markA = A.mark();
    const pagesBefore = h.context.pages().length;
    await clearToast(page);

    const target = opt.frame ? page.frameLocator(opt.frame).locator(selector) : page.locator(selector);
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x - 8, y - 8);
    await page.mouse.move(x, y);
    await sleep(80);
    if (opt.beforeTrigger) await opt.beforeTrigger();

    if (opt.via === 'key') {
      await page.keyboard.press('Alt+KeyS');
    } else {
      await page.keyboard.down('Alt');
      await page.mouse.click(x, y, { button: 'middle' });
      await page.keyboard.up('Alt');
    }

    const toast = await h.settledToast(page, opt.settle);
    const out = await outcome(h, page, marks, opt.after);
    return Object.assign(out, {
      toast, reqA: A.since(markA),
      newPages: h.context.pages().length - pagesBefore, url: page.url()
    });
  }

  const describe = (r) => {
    const parts = ['toast "' + (r.toast || '(none)') + '"'];
    for (const d of r.api) parts.push('browser fetched ' + base(d.url) + ' [' + (d.mime || 'no type') + ', ' + d.state + (d.error ? ' ' + d.error : '') + ']');
    if (r.anchors.length) parts.push('saved by page anchor, outside the folder: ' + r.anchors.join(', '));
    if (!r.api.length) parts.push('no download');
    return parts.join('; ');
  };
  const gotFile = (r, name) => r.api.some((d) => base(d.url) === name && d.state === 'complete' && /^(image|video)\//.test(d.mime));
  const filed = (r) => /^Saved Snaffle\/127\.0\.0\.1\//.test(r.toast || '') && r.anchors.length === 0;

  /* ================================================================ grab */

  if (!only || only === 'grab') {
    const page = await h.newPage(A.origin + '/pages/grab.html');
    await sleep(600);

    const simple = (id, item, sel, want, expect) => check('grab', id, item, expect, async () => {
      const r = await grab(page, sel);
      return { ok: gotFile(r, want) && filed(r), observed: describe(r) };
    });

    await simple('G01', null, '#plain img', 'plain.png', 'Plain image saves, into the configured folder');
    await simple('G02', null, '#srcset img', 'large.png', 'Largest srcset candidate is chosen over the displayed one');
    await simple('G03', null, '#overlay', 'covered.png', 'Image under a transparent overlay is found');
    await simple('G04', 5, '#overlay-bg', 'cousin.png', 'Image under an overlay wins over a background texture on a container');
    await simple('G05', null, '#linked img', 'full.png', 'Thumbnail linking to the full file saves the full file');
    await simple('G06', 1, '#unwrap img', 'tracked.png', 'A tracking parameter containing an encoded URL does not hijack the download');
    await simple('G07', 3, '#dataattr img', 'real.png', 'A data- attribute holding an id is not mistaken for a better source');
    await simple('G08', null, '#bg', 'backdrop.png', 'CSS background image saves');
    await simple('G11', null, '#video video', 'tiny.mp4', 'Video with a direct file URL saves');
    await simple('G16', null, '#shadow', 'shadowed.png', 'Image inside a shadow root is found');

    await check('grab', 'G09', 8, 'Canvas grab saves a PNG into the configured folder', async () => {
      const r = await grab(page, '#canvas canvas');
      const png = !!r.bytes && r.bytes.slice(1, 4).toString() === 'PNG';
      return { ok: png && filed(r), observed: describe(r) + '; file is ' + (png ? 'a PNG of ' + r.bytes.length + ' bytes' : 'not a PNG') };
    });

    await check('grab', 'G10', 8, 'Inline SVG saves into the configured folder', async () => {
      const r = await grab(page, '#svg svg');
      const svg = !!r.bytes && /<svg/.test(r.bytes.toString());
      return { ok: svg && filed(r), observed: describe(r) + '; file is ' + (svg ? 'SVG markup' : 'not SVG') };
    });

    // Chrome skips an extension's filename hook when downloads are driven
    // through the automation protocol, so the rename cannot be observed here.
    // nameForMime is unit-tested instead, and this stays on the manual list.
    await check('grab', 'G12', null, 'Extension-less image served as WebP is named .webp', async () => ({
      untested: true, ok: false,
      observed: 'not observable here (this library bypasses the filename hook); checked for real by N02 in test/browser/native.js'
    }));

    await check('grab', 'G13', 1, 'A URL that answers with a web page is not reported as a saved image', async () => {
      const r = await grab(page, '#htmlimg', { after: 1500 });
      const lied = /^Saved/.test(r.finalToast || r.toast || '');
      const left = r.api.filter((d) => d.state === 'complete').length;
      return { ok: !lied && left === 0, observed: describe(r) + '; files left behind: ' + left };
    });

    await check('grab', 'G14', null, 'Same-origin hotlink-protected image is recovered and still lands in the folder', async () => {
      const r = await grab(page, '#protected img', { after: 2500 });
      const png = !!r.bytes && r.bytes.slice(1, 4).toString() === 'PNG';
      return { ok: png && filed(r), observed: describe(r) + '; recovered file is ' + (png ? 'a PNG' : 'missing') };
    });

    await check('grab', 'G15', null, 'Unrecoverable download ends with an error, not a standing "Saved"', async () => {
      const r = await grab(page, '#xprotected img', { after: 3000 });
      const anyFile = r.api.some((d) => d.state === 'complete');
      const saysSaved = /^Saved/.test(r.finalToast || '');
      return { ok: !anyFile && !saysSaved && /Could not save/.test(r.finalToast), observed: describe(r) + '; final toast "' + r.finalToast + '"' };
    });

    await check('grab', 'G17', null, 'Mouse trigger on a linked image saves it without navigating or opening a tab', async () => {
      const r = await grab(page, '#navlink img', { via: 'mouse' });
      const stayed = /grab\.html/.test(r.url) && r.newPages === 0;
      return { ok: gotFile(r, 'inlink.png') && stayed, observed: describe(r) + '; new tabs ' + r.newPages + '; still on fixture: ' + stayed };
    });

    await check('grab', 'G18', 6, 'Keyboard trigger reaches an image inside a same-origin iframe', async () => {
      const r = await grab(page, '#framed', { frame: '#frame-same iframe' });
      return { ok: gotFile(r, 'framed.png'), observed: describe(r) };
    });

    await check('grab', 'G19', 6, 'Keyboard trigger reaches an image inside a cross-origin iframe, and the toast shows in the top page', async () => {
      const r = await grab(page, '#framed', { frame: '#frame-cross iframe' });
      return { ok: gotFile(r, 'framed.png') && /^Saved/.test(r.toast || ''), observed: describe(r) };
    });

    await check('grab', 'G20', null, 'Mouse trigger works inside an iframe', async () => {
      const r = await grab(page, '#framed', { frame: '#frame-cross iframe', via: 'mouse' });
      return { ok: gotFile(r, 'framed.png'), observed: describe(r) };
    });

    await check('grab', 'G21', null, 'Empty area reports that nothing is there', async () => {
      const r = await grab(page, '#empty', { settle: 2500 });
      return { ok: /No image or video/.test(r.toast || '') && !r.api.length, observed: describe(r) };
    });

    await check('grab', 'G22', null, 'Trigger is ignored while typing in a field', async () => {
      const r = await grab(page, '#plain img', {
        settle: 1500,
        beforeTrigger: async () => { await page.evaluate(() => document.getElementById('field').focus()); }
      });
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      return { ok: !r.api.length, observed: describe(r) };
    });

    await check('grab', 'G30', null, 'Typing in a text box inside a shadow root also counts as typing', async () => {
      const r = await grab(page, '#plain img', {
        settle: 1500,
        beforeTrigger: async () => { await page.evaluate(() => document.getElementById('shadowfield').shadowRoot.querySelector('input').focus()); }
      });
      await page.evaluate(() => document.getElementById('shadowfield').shadowRoot.querySelector('input').blur());
      return { ok: !r.api.length, observed: describe(r) };
    });

    await check('grab', 'G26', null, 'Master switch off disables the trigger', async () => {
      await h.setCfg({ enabled: false });
      const r = await grab(page, '#plain img', { settle: 1500 });
      await h.setCfg({ enabled: true });
      return { ok: !r.api.length, observed: describe(r) };
    });

    await check('grab', 'G27', null, 'With the pointer outside the page, the key says nothing is there rather than saving a stale target', async () => {
      await h.hover(page, '#plain img');
      // Really move off the page. That fires the mouseout a leaving pointer fires
      // and clears the browser's own hover state, which a made-up event does not
      // (I08 covers the made-up kind, which must not stop a save).
      await page.mouse.move(-10, -10);
      await sleep(200);
      const marks = await mark(h);
      await clearToast(page);
      await page.keyboard.press('Alt+KeyS');
      const toast = await h.settledToast(page, 2500);
      const out = await outcome(h, page, marks, 600);
      return { ok: !out.api.length && /No image or video/.test(toast), observed: 'toast "' + toast + '"; downloads ' + out.api.length };
    });

    await check('grab', 'G28', null, 'A saved file is confirmed with a button to show it in its folder', async () => {
      const r = await grab(page, '#plain img', { after: 200 });
      const t = await h.toast(page);
      // The toast must take clicks; the area around it must not.
      const hits = await page.evaluate(() => {
        const root = document.getElementById('__snaffle_ui').shadowRoot;
        return { toast: getComputedStyle(root.querySelector('.toast')).pointerEvents, list: getComputedStyle(root.querySelector('.toasts')).pointerEvents };
      });
      const pressed = await page.evaluate(() => {
        const b = document.getElementById('__snaffle_ui').shadowRoot.querySelector('.acts button');
        if (b) b.click();
        return !!b;
      });
      await sleep(400);
      const gone = !(await h.toast(page));
      const ok = /^Saved/.test(r.toast) && !!t && t.actions.join() === 'Show in folder' && hits.toast === 'auto' && hits.list === 'none' && pressed && gone;
      return { ok, observed: 'toast "' + r.toast + '" with buttons [' + (t ? t.actions.join(', ') : '') + ']; clickable: toast ' + hits.toast + ', surrounding area ' + hits.list + '; pressing the button dismissed it: ' + gone };
    });

    await check('grab', 'G29', null, 'With confirmations turned off, a saved file is silent but a failure is still shown', async () => {
      await h.setCfg({ toast: false });
      const good = await grab(page, '#plain img', { settle: 1800 });
      const bad = await grab(page, '#xprotected img', { after: 2500 });
      await h.setCfg({ toast: true });
      const ok = gotFile(good, 'plain.png') && !good.toast && /Could not save/.test(bad.toast || bad.finalToast);
      return { ok, observed: 'saved image: file arrived, toast "' + (good.toast || '(none)') + '"; failed image: toast "' + (bad.toast || bad.finalToast) + '"' };
    });

    const scroll = await h.newPage(A.origin + '/pages/scroll.html');
    await sleep(400);
    await check('grab', 'G23', 4, 'After wheel-scrolling without moving the mouse, the image now under the pointer is saved', async () => {
      const r = await grab(scroll, '#first', {
        beforeTrigger: async () => { await scroll.mouse.wheel(0, 300); await sleep(700); }
      });
      const under = await scroll.evaluate(() => { const e = document.elementFromPoint(110, 85); return e && e.id; });
      return { ok: gotFile(r, under + '.png'), observed: describe(r) + '; element under pointer was #' + under };
    });
    await scroll.close();
    await page.close();

    /* ---- a picture laid over another to be in the way of it ---- */

    const shield = await h.newPage(A.origin + '/pages/shield.html');
    await shield.waitForFunction(() => /ready/.test(document.title), null, { timeout: 10000 });
    await sleep(500);
    const BEHIND = / \(from behind an overlay\)$/;
    // Requests the other origin had for one file while something was done.
    const askedB = async (file, fn) => {
      const m = B.mark();
      const out = await fn();
      return { out, n: B.since(m).filter((q) => q.path.endsWith('/' + file)).length };
    };
    const behind = (id, sel, want, expect) => check('grab', id, null, expect, async () => {
      const r = await grab(shield, sel);
      return { ok: gotFile(r, want) && filed(r) && BEHIND.test(r.toast), observed: describe(r) };
    });

    await behind('H01', '#spacer', 'sunset.png', 'A see-through pixel stretched over a photograph is passed over, and the photograph saved, with the message saying so');
    await behind('H02', '#own', 'meadow.png', 'A spacer whose own background is the photograph: the photograph is saved');
    await behind('H06', '#untouchable', 'dunes.png', 'A spacer over a photograph the pointer cannot touch: the photograph is saved');
    await behind('H05', '#frame', 'lake.png', 'A frame that is see-through where the pointer is: the photograph inside it is saved');

    await check('grab', 'H10', null, 'Moving the pointer over a picture that may be in the way fetches nothing; only a save looks at it', async () => {
      await h.setCfg({ outline: true });
      const seen = await askedB('watermark.png', async () => {
        const box = await shield.locator('#mark').boundingBox();
        await shield.mouse.move(box.x + 20, box.y + 20);
        await shield.mouse.move(box.x + 100, box.y + 75);
        await sleep(700);
        return shield.evaluate(() => {
          const b = document.getElementById('__snaffle_ui').shadowRoot.querySelector('.box');
          return b && b.classList.contains('on');
        });
      });
      await h.setCfg({ outline: false });
      return { ok: seen.out === true && seen.n === 0, observed: 'outline showing: ' + seen.out + '; requests for the watermark while hovering: ' + seen.n };
    });

    await check('grab', 'H04', null, 'A watermark from another site, which the page may not read: it is looked at once, by the worker page, and the photograph behind it saved', async () => {
      const got = await askedB('watermark.png', () => grab(shield, '#mark'));
      const r = got.out;
      return { ok: gotFile(r, 'canyon.png') && filed(r) && BEHIND.test(r.toast) && got.n === 1, observed: describe(r) + '; requests for the watermark: ' + got.n };
    });

    await check('grab', 'H03', null, 'A blank sheet laid on as the background of a layer, from another site: the photograph behind it is saved', async () => {
      const got = await askedB('sheet.png', () => grab(shield, '#sheet'));
      const r = got.out;
      return { ok: gotFile(r, 'harbour.png') && filed(r) && BEHIND.test(r.toast) && got.n === 1, observed: describe(r) + '; requests for the sheet: ' + got.n };
    });

    const kept = (id, sel, want, expect) => check('grab', id, null, expect, async () => {
      const r = await grab(shield, sel);
      return { ok: gotFile(r, want) && filed(r) && !BEHIND.test(r.toast), observed: describe(r) };
    });
    await kept('H07', '#backdrop .over', 'sharp.png', 'A sharp picture over a backdrop of the same size is itself what is saved');
    await kept('H08', '#logo .spot', 'logo.png', 'A logo on a textured card is saved even with the pointer on one of its see-through corners');

    await check('grab', 'H09', null, 'A JPEG over another picture cannot be seen through, so it is saved without being fetched an extra time to find out', async () => {
      const got = await askedB('top.jpg', () => grab(shield, '#jpeg'));
      const r = got.out;
      // The fixture's file is PNG bytes under a JPEG name, so it is saved as
      // .png, by the look at its first bytes and one fetch. A third request
      // would be the one this check is here to rule out.
      return { ok: /^Saved Snaffle\/127\.0\.0\.1\/top\.png$/.test(r.toast || '') && got.n === 2, observed: describe(r) + '; requests for it: ' + got.n + ' (the first-bytes probe and the save)' };
    });
    await shield.close();
  }

  /* ============================================================== stream */

  if (!only || only === 'stream') {
    const piecesOf = (r) => (r.bytes ? r.bytes.toString() : '');
    const streamOf = (r) => (/^\[([a-z0-9]+):/.exec(piecesOf(r)) || [])[1] || (r.bytes ? 'something else (' + r.bytes.length + ' bytes)' : 'nothing');

    // What ffprobe makes of a saved file: tracks, frame counts, size, length.
    const probe = (bytes) => {
      const out = path.join(h.work, 'probe-' + Date.now() + '.bin');
      fs.writeFileSync(out, bytes);
      try {
        const raw = execFileSync('ffprobe', ['-v', 'error', '-show_entries',
          'format=duration,format_name:stream=codec_type,width,height,nb_frames', '-of', 'json', out]).toString();
        const j = JSON.parse(raw);
        const v = (j.streams || []).find((s) => s.codec_type === 'video');
        const a = (j.streams || []).find((s) => s.codec_type === 'audio');
        return {
          video: !!v, audio: !!a, height: v ? v.height : 0, frames: v ? parseInt(v.nb_frames || '0', 10) : 0,
          seconds: parseFloat((j.format || {}).duration || '0'), mp4: /mp4/.test((j.format || {}).format_name || ''),
          text: (v ? 'video ' + v.width + 'x' + v.height + ' ' + v.nb_frames + ' frames' : 'no video') + ', ' +
                (a ? 'audio' : 'NO AUDIO') + ', ' + parseFloat((j.format || {}).duration || '0').toFixed(2) + 's'
        };
      } catch (e) { return { video: false, audio: false, text: 'ffprobe could not read it' }; }
    };
    const whole = (p) => p.video && p.audio && p.mp4 && p.frames === 150 && Math.abs(p.seconds - 6) < 0.3;

    const openStream = async (src) => {
      const page = await h.newPage(A.origin + '/pages/one-stream.html?src=' + encodeURIComponent(src));
      await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
      await sleep(500);
      return page;
    };

    const page = await h.newPage(A.origin + '/pages/stream.html');
    await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
    await sleep(500);

    // Runs first, on a fresh page: the only playlists recorded are the page's own.
    await check('stream', 'S02', 7, 'With no media id and several streams on the page, the user is told the result is a guess', async () => {
      const r = await grab(page, '#vb', { settle: 20000 });
      const warned = /best guess/i.test(r.toast || '');
      return { ok: streamOf(r) === 'b' || warned, observed: 'hovered stream b, saved stream ' + streamOf(r) + '; toast "' + r.toast + '"' };
    });

    await check('stream', 'S01', null, 'X-shaped stream is matched by media id and rebuilt into a whole MP4, in the folder', async () => {
      const r = await grab(page, '#vx', { settle: 20000 });
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probe(r.bytes);
      const named = /^Saved Snaffle\/127\.0\.0\.1\/video-111-240p\.mp4 \(/.test(r.toast || '');
      const size = (/\(([\d.]+ [KM]B)\)/.exec(r.toast || '') || [])[1] || '';
      const truthful = size === Math.max(1, Math.round(r.bytes.length / 1024)) + ' KB';
      return { ok: whole(p) && named && truthful && !r.anchors.length, observed: p.text + '; ' + r.bytes.length + ' bytes; toast "' + r.toast + '"' };
    });

    // The extension has now fetched playlists of its own. They must not be
    // mistaken for the page's: c is still the last stream the page asked for.
    // These streams are not real video, so this also exercises the plain
    // joiner that takes over when the library cannot read a stream.
    await check('stream', 'S03', null, 'After earlier stream downloads, an id-less grab still follows the page; unreadable streams fall back to joining', async () => {
      const r = await grab(page, '#vc', { settle: 20000 });
      const want = '[c:hi:init.mp4][c:hi:seg0.m4s][c:hi:seg1.m4s][c:hi:seg2.m4s]';
      return { ok: piecesOf(r) === want && /joined segments/.test(r.toast || ''), observed: r.bytes ? 'file contains ' + clean(piecesOf(r)) + '; toast "' + r.toast + '"' : describe(r) };
    });
    await page.close();

    const split = await openStream(A.origin + '/real/split/master.m3u8');
    await check('stream', 'S04', 9, 'A stream that keeps audio in a separate track is saved as one file with sound', async () => {
      const r = await grab(split, '#v', { settle: 20000 });
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probe(r.bytes);
      return { ok: whole(p), observed: p.text + '; toast "' + r.toast + '"' };
    });

    await check('stream', 'S07', null, 'A page with a single stream is not called a guess', async () => {
      const r = await grab(split, '#v', { settle: 20000 });
      return { ok: !/guess/i.test(r.toast || '') && /^Saved/.test(r.toast || ''), observed: 'toast "' + r.toast + '"' };
    });
    await split.close();

    const multi = await openStream(A.origin + '/real/multi/master.m3u8');
    await check('stream', 'S09', null, 'The higher of two renditions is the one saved', async () => {
      const r = await grab(multi, '#v', { settle: 20000 });
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probe(r.bytes);
      return { ok: whole(p) && p.height === 240 && /-240p\.mp4/.test(r.toast || ''), observed: p.text + '; toast "' + r.toast + '"' };
    });
    await multi.close();

    const tsPage = await openStream(A.origin + '/real/ts/media.m3u8');
    await check('stream', 'S10', null, 'An MPEG-TS stream is saved as an MP4, not a .ts file', async () => {
      const r = await grab(tsPage, '#v', { settle: 20000 });
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probe(r.bytes);
      return { ok: whole(p) && /\.mp4 \(/.test(r.toast || ''), observed: p.text + '; toast "' + r.toast + '"' };
    });
    await tsPage.close();

    const guarded = await openStream(A.origin + '/guarded/multi/master.m3u8');
    await check('stream', 'S11', null, 'A stream that is only served with the page as Referer is still saved', async () => {
      const markA = A.mark();
      const r = await grab(guarded, '#v', { settle: 20000 });
      const refs = A.since(markA).filter((q) => /^\/guarded\//.test(q.path) && /one-stream\.html/.test(q.referer)).length;
      if (!r.bytes) return { ok: false, observed: describe(r) + '; guarded requests carrying the page as Referer: ' + refs };
      const p = probe(r.bytes);
      return { ok: whole(p), observed: p.text + '; ' + refs + ' requests carried the page as Referer; toast "' + r.toast + '"' };
    });
    await guarded.close();

    const fake = await h.newPage(A.origin + '/pages/stream-audio.html');
    await fake.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
    await sleep(400);
    await check('stream', 'S08', null, 'When split audio cannot be merged, nothing is saved rather than a silent file', async () => {
      const r = await grab(fake, '#vd', { settle: 20000 });
      const none = !r.api.some((d) => d.state === 'complete');
      return { ok: none && /Could not save this video/.test(r.toast || ''), observed: describe(r) };
    });
    await fake.close();

    const nocors = await h.newPage(A.origin + '/pages/stream-nocors.html');
    await nocors.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
    await sleep(400);
    await check('stream', 'S05', null, 'Stream on a CDN that refuses cross-origin reads is still rebuilt', async () => {
      const r = await grab(nocors, '#ve', { settle: 20000 });
      return { ok: piecesOf(r) === '[e:hi:init.mp4][e:hi:seg0.m4s][e:hi:seg1.m4s][e:hi:seg2.m4s]', observed: r.bytes ? 'file contains ' + clean(piecesOf(r)) : describe(r) };
    });
    await nocors.close();

    // A stream slowed down at the server, so there is time to do other things.
    A.slow(900);
    const slow = await openStream(A.origin + '/real/multi/master.m3u8');

    await check('stream', 'S12', 10, 'While a video is downloading, another image can be saved, and the video still finishes', async () => {
      const marks = await mark(h);
      await h.hover(slow, '#v');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(700);
      await h.hover(slow, '#pic');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(1500);
      const early = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id) && d.state === 'complete').map((d) => base(d.url));
      const end = Date.now() + 40000;
      let all = [];
      while (Date.now() < end) {
        all = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id) && d.state === 'complete');
        if (all.some((d) => /^blob:/.test(d.url))) break;
        await sleep(300);
      }
      const video = all.find((d) => /^blob:/.test(d.url));
      const p = video ? probe(fs.readFileSync(video.filename)) : { text: 'video never arrived' };
      const imageFirst = early.includes('beside.png') && !early.includes('blob');
      return { ok: imageFirst && !!video && whole(p), observed: 'finished within 1.5s of the second grab: [' + early.join(', ') + ']; later the video: ' + p.text };
    });

    await check('stream', 'S13', null, 'Escape cancels a video download and nothing is saved', async () => {
      const marks = await mark(h);
      await clearToast(slow);
      await h.hover(slow, '#v');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(1200);
      await slow.keyboard.press('Escape');
      const said = await h.settledToast(slow, 5000);
      await sleep(2500);
      const files = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length;
      return { ok: files === 0 && /Cancelled/.test(said), observed: 'toast "' + said + '"; downloads ' + files };
    });

    await check('stream', 'S15', null, 'A running download shows a progress bar and a Cancel button that stops it', async () => {
      const marks = await mark(h);
      await clearToast(slow);
      await h.hover(slow, '#v');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(1500);
      const during = await h.toast(slow);
      // Press the toast's own button, the way a user would.
      const pressed = await slow.evaluate(() => {
        const root = document.getElementById('__snaffle_ui').shadowRoot;
        const b = Array.from(root.querySelectorAll('.acts button')).find((x) => x.textContent === 'Cancel');
        if (b) b.click();
        return !!b;
      });
      const said = await h.settledToast(slow, 5000);
      await sleep(2500);
      const files = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length;
      const ok = pressed && during && during.progress != null && /busy/.test(during.cls) && /Cancelled/.test(said) && files === 0;
      return { ok, observed: 'while running: "' + (during ? during.text : '') + '", bar at ' + (during ? during.progress : 'none') + ', buttons [' + (during ? during.actions.join(', ') : '') + ']; after Cancel: "' + said + '"; downloads ' + files };
    });

    await check('stream', 'S16', null, 'An image saved during a video download gets its own toast beside the progress one', async () => {
      await clearToast(slow);
      await h.hover(slow, '#v');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(900);
      await h.hover(slow, '#pic');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(1200);
      const t = await h.toast(slow);
      const all = t ? t.all : [];
      await slow.keyboard.press('Escape');
      await h.settledToast(slow, 5000);
      const both = all.some((x) => /^(Reading|Downloading)/.test(x)) && all.some((x) => /^Saved .*beside\.png/.test(x));
      return { ok: both && all.length === 2, observed: all.length + ' toasts on screen: ' + JSON.stringify(all) };
    });

    await check('stream', 'S14', 10, 'A video download carries on after its tab navigates away', async () => {
      const marks = await mark(h);
      await h.hover(slow, '#v');
      await slow.keyboard.press('Alt+KeyS');
      await sleep(900);
      await slow.goto(A.origin + '/article.html');
      const end = Date.now() + 40000;
      let video = null;
      while (Date.now() < end && !video) {
        video = (await h.apiDownloads()).find((d) => !marks.ids.has(d.id) && d.state === 'complete' && /^blob:/.test(d.url));
        await sleep(300);
      }
      const p = video ? probe(fs.readFileSync(video.filename)) : { text: 'video never arrived' };
      return { ok: !!video && whole(p), observed: p.text };
    });
    A.slow(0);
    await slow.close();

    await check('stream', 'S17', null, 'A piece of a stream that never arrives is asked for again, and the video is still saved whole', async () => {
      await h.setCfg({ stallSeconds: 2 });
      const pg = await openStream(A.origin + '/real/multi/master.m3u8');
      const marks = await mark(h);
      await clearToast(pg);
      await h.hover(pg, '#v');
      await watchToasts(pg);
      // The next request for this piece is accepted and never answered.
      A.stallNext(/\/real\/multi\/s1_1\.m4s$/);
      const markA = A.mark();
      await pg.keyboard.press('Alt+KeyS');
      const end = Date.now() + 40000;
      let video = null;
      while (Date.now() < end && !video) {
        video = (await h.apiDownloads()).find((d) => !marks.ids.has(d.id) && d.state === 'complete' && /^blob:/.test(d.url));
        await sleep(300);
      }
      const said = await h.settledToast(pg, 5000);
      const seen = (await seenToasts(pg)).filter((t) => /stalled/.test(t));
      const asks = A.since(markA).filter((q) => /s1_1\.m4s$/.test(q.path)).length;
      await pg.close();
      await h.setCfg({ stallSeconds: 15 });
      const p = video ? probe(fs.readFileSync(video.filename)) : { text: 'video never arrived' };
      return { ok: !!video && whole(p) && asks >= 2 && seen.length > 0 && /^Saved /.test(said) && !/joined/.test(said),
        observed: p.text + '; the stuck piece was asked for ' + asks + ' times; said on the way: ' + JSON.stringify(seen.slice(0, 2)) + '; then "' + said + '"' };
    });

    A.slow(500);
    await check('stream', 'S18', null, 'The message that a video was saved survives its page being reloaded straight afterwards', async () => {
      const pg = await openStream(A.origin + '/real/multi/master.m3u8');
      await clearToast(pg);
      await h.hover(pg, '#v');
      await pg.keyboard.press('Alt+KeyS');
      const end = Date.now() + 40000;
      let first = '';
      while (Date.now() < end) {
        const t = await h.toast(pg);
        first = t ? t.text : '';
        if (/^Saved /.test(first)) break;
        await sleep(150);
      }
      await pg.reload({ waitUntil: 'load' });
      await sleep(2500);
      const t = await h.toast(pg);
      const again = t ? t.text : '';
      await pg.close();
      return { ok: /^Saved /.test(first) && again === first && t.actions.includes('Show in folder'),
        observed: 'before the reload "' + first + '"; on the reloaded page "' + (again || '(nothing)') + '"' };
    });

    await check('stream', 'S19', null, 'When the tab that asked for a video is closed before it finishes, the outcome is shown in the tab in front', async () => {
      const other = await h.newPage(A.origin + '/article.html');
      const pg = await openStream(A.origin + '/real/multi/master.m3u8');
      const marks = await mark(h);
      await h.hover(pg, '#v');
      await pg.keyboard.press('Alt+KeyS');
      await sleep(900);
      await pg.close();
      await other.bringToFront();
      const end = Date.now() + 40000;
      let video = null;
      while (Date.now() < end && !video) {
        video = (await h.apiDownloads()).find((d) => !marks.ids.has(d.id) && d.state === 'complete' && /^blob:/.test(d.url));
        await sleep(300);
      }
      let said = '';
      const until = Date.now() + 6000;
      while (Date.now() < until && !/^Saved /.test(said)) { const t = await h.toast(other); said = t ? t.text : ''; await sleep(200); }
      await other.close();
      return { ok: !!video && /^Saved Snaffle\/127\.0\.0\.1\//.test(said), observed: 'video ' + (video ? 'saved' : 'never arrived') + '; the other tab shows "' + (said || '(nothing)') + '"' };
    });

    // The other side of S19. A message that was already on show when its tab
    // was closed has been seen; it must not turn up again in the next tab.
    await check('stream', 'S20', null, 'A message that was on show when its tab was closed is not shown again in the tab that comes to the front', async () => {
      const other = await h.newPage(A.origin + '/article.html');
      const pg = await openStream(A.origin + '/real/multi/master.m3u8');
      await clearToast(pg);
      await h.hover(pg, '#v');
      await pg.keyboard.press('Alt+KeyS');
      const end = Date.now() + 40000;
      let first = '';
      while (Date.now() < end && !/^Saved /.test(first)) { const t = await h.toast(pg); first = t ? t.text : ''; await sleep(150); }
      await pg.close();
      await other.bringToFront();
      // Longer than a message takes to be offered to another tab.
      let stray = '';
      const until = Date.now() + 4000;
      while (Date.now() < until && !stray) { const t = await h.toast(other); stray = t ? t.text : ''; await sleep(200); }
      await other.close();
      return { ok: /^Saved /.test(first) && stray === '', observed: 'shown in its own tab: "' + first + '"; in the other tab after that one was closed: ' + (stray ? '"' + stray + '"' : 'nothing') };
    });

    A.slow(0);
  }

  /* =========================================================== instagram */

  // Instagram serves a video as separate picture and sound files, fetched a
  // byte range at a time. The fixture is a page at an Instagram-shaped
  // address whose player and CDN behave the way the real ones were seen to.
  if (!only || only === 'ig') {
    const IG = 'https://www.instagram.com:4711';
    const probeIg = (bytes) => {
      const out = path.join(h.work, 'ig-' + Date.now() + '.bin');
      fs.writeFileSync(out, bytes);
      try {
        const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
          'format=duration,format_name:stream=codec_type,codec_name,width,height,nb_frames', '-of', 'json', out]).toString());
        const v = (j.streams || []).find((s) => s.codec_type === 'video');
        const a = (j.streams || []).find((s) => s.codec_type === 'audio');
        return {
          height: v ? v.height : 0, frames: v ? parseInt(v.nb_frames || '0', 10) : 0, audio: !!a,
          seconds: parseFloat((j.format || {}).duration || '0'), mp4: /mp4/.test((j.format || {}).format_name || ''),
          text: (v ? v.codec_name + ' ' + v.width + 'x' + v.height + ', ' + v.nb_frames + ' frames' : 'no video') + ', ' +
                (a ? a.codec_name + ' audio' : 'NO AUDIO') + ', ' + parseFloat((j.format || {}).duration || '0').toFixed(2) + 's'
        };
      } catch (e) { return { height: 0, frames: 0, audio: false, text: 'ffprobe could not read it' }; }
    };
    const wholeIg = (p, height) => p.mp4 && p.height === height && p.frames === 120 && p.audio && Math.abs(p.seconds - 4) < 0.3;
    const openIg = async (address) => {
      const page = await h.newPage(IG + address);
      await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 15000 });
      await sleep(500);
      return page;
    };
    // What the CDN was asked for, by the page's player and by the extension alike.
    const cdn = (list) => list.filter((r) => /^\/o1\/v\//.test(r.path))
      .map((r) => ({ file: r.path.split('/').pop(), start: (/bytestart=(\d+)/.exec(r.search) || [])[1], end: (/byteend=(\d+)/.exec(r.search) || [])[1] }));

    let first = null, firstCdn = [];
    const reel = await openIg('/instagram/reel/Df2aGgPtPZQ/');
    await check('ig', 'I01', null, 'Pointing at a playing Instagram video, under its cover picture, saves the video with its sound as one MP4', async () => {
      const state = await reel.evaluate(() => window.__ig);
      const markB = B.mark();
      first = await grab(reel, '#player', { settle: 25000 });
      firstCdn = cdn(B.since(markB));
      if (!first.bytes) return { ok: false, observed: describe(first) + '; player ' + JSON.stringify(state) };
      const p = probeIg(first.bytes);
      const named = /^Saved Snaffle\/instagram\.com\/instagram-Df2aGgPtPZQ-568p\.mp4 \(/.test(first.toast || '');
      return { ok: wholeIg(p, 568) && named && !/best guess|no sound/.test(first.toast) && !first.anchors.length,
        observed: p.text + '; toast "' + first.toast + '"; the page had played ' + (state.mse ? state.duration + 's' : 'nothing (' + state.error + ')') };
    });

    await check('ig', 'I02', null, 'Each track is fetched whole, once, with its signed address untouched; the lower quality is left alone', async () => {
      const wholes = firstCdn.filter((r) => r.start == null).map((r) => r.file).sort();
      const ranged = firstCdn.filter((r) => r.start != null).length;
      // The fixture CDN answers 403 to a signature that is not byte-for-byte right,
      // so two whole files arriving is the proof the address was not rewritten.
      // The one range asked for is the start of the picture file, read for its index.
      const heads = firstCdn.filter((r) => r.start != null).map((r) => r.file + ' ' + r.start + '-' + r.end);
      return { ok: wholes.join() === 'a.mp4,v-hi.mp4' && ranged === 1 && heads[0] === 'v-hi.mp4 0-16383',
        observed: 'whole files asked for: ' + (wholes.join(', ') || 'none') + '; ranges asked for by the extension: ' + (heads.join(', ') || 'none') };
    });
    await reel.close();

    await check('ig', 'I03', null, 'When the CDN refuses the whole file, the ranges are fetched in order and joined', async () => {
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?strict=1');
      const markB = B.mark();
      const r = await grab(page, '#player', { settle: 25000 });
      const asked = cdn(B.since(markB)).filter((x) => x.file === 'v-hi.mp4');
      await page.close();
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probeIg(r.bytes);
      // Leaving out the one look at the start of the file, for its index.
      const starts = asked.filter((x) => x.start != null && x.end !== '16383').map((x) => Number(x.start));
      const inOrder = starts.length >= 4 && starts.every((s, i) => i === 0 ? s === 0 : s === starts[i - 1] + 50000 || s > starts[i - 1]);
      return { ok: wholeIg(p, 568) && inOrder && asked.some((x) => x.start == null),
        observed: p.text + '; picture file asked for whole ' + asked.filter((x) => x.start == null).length + ' time(s) and refused, then from bytes ' + starts.join(', ') };
    });

    await check('ig', 'I04', null, 'With another post loaded afterwards, the video is matched by its length and nothing is called a guess', async () => {
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?second=9');
      const r = await grab(page, '#player', { settle: 25000 });
      await page.close();
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probeIg(r.bytes);
      return { ok: wholeIg(p, 568) && !/best guess/.test(r.toast), observed: 'the 4s post is 568 high, the later 9s post 320: saved ' + p.text + '; toast "' + r.toast + '"' };
    });

    await check('ig', 'I05', null, 'With two posts of the same length, the most recent is saved and the user is told it is a guess', async () => {
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?second=4');
      const r = await grab(page, '#player', { settle: 25000 });
      await page.close();
      if (!r.bytes) return { ok: false, observed: describe(r) };
      const p = probeIg(r.bytes);
      return { ok: wholeIg(p, 320) && /best guess: this page loaded 2 videos/.test(r.toast), observed: 'saved ' + p.text + '; toast "' + r.toast + '"' };
    });

    await check('ig', 'I06', null, 'A video that has not been started yet saves its cover picture, named after the post', async () => {
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?idle=1');
      const r = await grab(page, '#player');
      await page.close();
      return { ok: gotFile(r, 'cover.png') && /^Saved Snaffle\/instagram\.com\/instagram-Df2aGgPtPZQ\.png$/.test(r.toast || ''), observed: describe(r) };
    });

    await check('ig', 'I08', null, 'A page that makes the pointer look as if it had left does not stop a save', async () => {
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?idle=1');
      // What a page rebuilding itself under a still pointer produces: a mouseout with nowhere to go.
      const r = await grab(page, '#photo', { beforeTrigger: () => page.evaluate(() => document.getElementById('photo').dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }))) });
      await page.close();
      return { ok: gotFile(r, '503918273_18044_n.png') && /^Saved /.test(r.toast || ''), observed: describe(r) };
    });

    await check('ig', 'I07', null, 'Pictures are named account-shortcode-number, so a file can be traced to its post', async () => {
      const page = await openIg('/p/ABC_12-3/?img_index=2&canon=some.one&idle=1');
      const r = await grab(page, '#photo');
      await page.close();
      return { ok: gotFile(r, '503918273_18044_n.png') && /^Saved Snaffle\/instagram\.com\/some\.one-ABC_12-3-2\.png$/.test(r.toast || ''), observed: describe(r) };
    });

    /* ---- a download that goes quiet ---- */

    // Start a save and wait for its outcome, keeping every message shown on the way.
    const saveAndWatch = async (page, selector, key, timeout) => {
      const marks = await mark(h);
      await clearToast(page);
      await h.hover(page, selector);
      await watchToasts(page);
      await page.keyboard.press(key);
      const end = Date.now() + timeout;
      let said = '';
      while (Date.now() < end) {
        const t = await h.toast(page);
        said = t ? t.text : '';
        if (/^(Saved |Could not|Cancelled|Stopped|Nothing)/.test(said) && !/still downloading|stalled at/.test(said)) break;
        await sleep(200);
      }
      const out = await outcome(h, page, marks, 900);
      const done = out.api.filter((d) => d.state === 'complete');
      return Object.assign(out, { said, seen: await seenToasts(page), done });
    };

    await check('ig', 'I10', null, 'A video download that goes quiet part-way is said to have stalled, picked up from where it stopped, and saved whole', async () => {
      await h.setCfg({ stallSeconds: 2 });
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?set=stall');
      const markB = B.mark();
      const r = await saveAndWatch(page, '#player', 'Alt+KeyS', 40000);
      const asked = cdn(B.since(markB)).filter((x) => x.file === 'v-hi.mp4');
      await page.close();
      await h.setCfg({ stallSeconds: 15 });
      const stalled = r.seen.filter((t) => /stalled at/.test(t));
      const waiting = stalled.some((t) => /Waiting for the site/.test(t));
      const retried = stalled.some((t) => /Trying again \(1 of 5\)/.test(t));
      // The whole file is 170,118 bytes and the server went quiet after two fifths of it.
      const resumedAt = asked.filter((x) => x.start != null && Number(x.start) > 20000).map((x) => Number(x.start));
      if (!r.bytes) return { ok: false, observed: 'toast "' + r.said + '"; said on the way: ' + JSON.stringify(stalled) };
      const p = probeIg(r.bytes);
      return { ok: wholeIg(p, 568) && waiting && retried && resumedAt[0] === 68047 && /^Saved /.test(r.said) && !/no sound/.test(r.said),
        observed: p.text + '; said on the way: ' + JSON.stringify(stalled.slice(0, 3)) + '; picked up from byte ' + (resumedAt.join(', ') || 'nowhere') + '; then "' + r.said + '"' };
    });

    await check('ig', 'I11', null, 'A download that never gets moving again is given up after five tries, with a reason, and nothing is saved', async () => {
      await h.setCfg({ stallSeconds: 1 });
      const page = await openIg('/instagram/reel/Df2aGgPtPZQ/?set=dead');
      const began = Date.now();
      const r = await saveAndWatch(page, '#player', 'Alt+KeyS', 60000);
      await page.close();
      await h.setCfg({ stallSeconds: 15 });
      const tries = r.seen.filter((t) => /Trying again/.test(t)).map((t) => (/\((\d) of 5\)/.exec(t) || [])[1]);
      return { ok: /^Could not save this video: the download stalled and 5 more tries did not get it moving$/.test(r.said) && r.done.length === 0 && tries.includes('5'),
        observed: 'toast "' + r.said + '" after ' + Math.round((Date.now() - began) / 1000) + 's; tries announced: ' + Array.from(new Set(tries)).join(', ') + '; files saved: ' + r.done.length };
    });

    /* ---- a post with several slides ---- */

    const openCar = async (slide) => {
      const page = await h.newPage(IG + '/someone/p/CAROUSEL7/?carousel=1&start=' + slide);
      await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 20000 });
      await sleep(400);
      return page;
    };
    const carState = (page) => page.evaluate(() => ({ slide: window.__car.index + 1, steps: window.__car.steps, loaded: window.__car.loaded, error: window.__car.error || '' }));

    await check('ig', 'I09', null, 'In a post of several videos the one on show is saved, not the neighbour the page loaded after it, and it is not called a guess', async () => {
      const page = await openCar(2);
      const before = await carState(page);
      const r2 = await grab(page, '#post', { settle: 25000 });
      await page.click('button.step[aria-label="Weiter"]');
      await sleep(700);
      const r3 = await grab(page, '#post', { settle: 25000 });
      await page.close();
      if (!r2.bytes || !r3.bytes) return { ok: false, observed: 'slide 2: ' + describe(r2) + '; slide 3: ' + describe(r3) + '; page ' + JSON.stringify(before) };
      const p2 = probeIg(r2.bytes), p3 = probeIg(r3.bytes);
      const right = p2.frames === 120 && Math.abs(p2.seconds - 4) < 0.2 && p2.audio && p3.frames === 132 && Math.abs(p3.seconds - 4.4) < 0.2 && p3.audio;
      const named = /someone-CAROUSEL7-2-568p\.mp4/.test(r2.toast) && /someone-CAROUSEL7-3-568p\.mp4/.test(r3.toast);
      return { ok: right && named && !/best guess|check this/.test(r2.toast + r3.toast) && before.loaded.join() === '2,3',
        observed: 'the page loaded slide ' + before.loaded.join(' then ') + ' (4.0s and 4.4s, both "4" in their addresses); on slide 2 saved ' + p2.text + ', on slide 3 saved ' + p3.text + '; toasts "' + r2.toast + '" / "' + r3.toast + '"' };
    });

    await check('ig', 'W01', null, 'One key saves every slide of a post, pictures and videos, each the right one, and leaves the post on the slide it was showing', async () => {
      const page = await openCar(2);
      const markA = A.mark();
      const r = await saveAndWatch(page, '#post', 'Alt+KeyA', 90000);
      const state = await carState(page);
      const fetched = A.since(markA).map((q) => q.path.split('/').pop());
      await page.close();
      const pics = r.done.filter((d) => !/^blob:/.test(d.url)).map((d) => base(d.url)).sort();
      const vids = r.done.filter((d) => /^blob:/.test(d.url)).map((d) => { try { return probeIg(fs.readFileSync(d.filename)); } catch (_) { return { frames: 0, audio: false, text: 'unreadable' }; } });
      const frames = vids.map((v) => v.frames).sort((a, b) => a - b);
      const ok = r.said === 'Saved all 5 from this post to Snaffle/instagram.com.' &&
        pics.join() === 'slide-five.png,slide-four.png,slide-one.png' && frames.join() === '120,132' && vids.every((v) => v.audio) &&
        state.slide === 2 && !fetched.includes('other-post.png') && r.anchors.length === 0;
      return { ok, observed: 'toast "' + r.said + '"; pictures ' + (pics.join(', ') || 'none') + '; videos ' + (vids.map((v) => v.text).join(' | ') || 'none') +
        '; the post is back on slide ' + state.slide + ' after ' + state.steps + ' steps; said on the way: ' + JSON.stringify(r.seen.filter((t) => /this post/.test(t)).slice(0, 2)) };
    });

    await check('ig', 'W02', null, 'Escape stops a whole-post save, says so, and still puts the post back where it was', async () => {
      const page = await openCar(3);
      const marks = await mark(h);
      await clearToast(page);
      await h.hover(page, '#post');
      await page.keyboard.press('Alt+KeyA');
      await page.keyboard.press('Escape');
      const said = await h.settledToast(page, 8000);
      await sleep(1500);
      const state = await carState(page);
      const files = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length;
      await page.close();
      return { ok: /^Stopped before anything was saved\.$/.test(said) && files === 0 && state.slide === 3,
        observed: 'toast "' + said + '"; downloads ' + files + '; the post is on slide ' + state.slide };
    });

    await check('ig', 'W03', null, 'On a post without slides the same key saves its own pictures: not the avatar, not a quoted post, not the post next to it', async () => {
      const page = await h.newPage(A.origin + '/pages/post.html');
      await sleep(500);
      const r = await saveAndWatch(page, '#b', 'Alt+KeyA', 20000);
      const pics = r.done.map((d) => base(d.url)).sort();
      await clearToast(page);
      await page.locator('#alone').scrollIntoViewIfNeeded();
      await h.hover(page, '#alone');
      await page.keyboard.press('Alt+KeyA');
      const one = await h.settledToast(page, 6000);
      await page.close();
      return { ok: r.said === 'Saved all 3 from this post to Snaffle/127.0.0.1.' && pics.join() === 'first.png,second.png,third.png' &&
          /^Saved Snaffle\/127\.0\.0\.1\/alone\.png$/.test(one),
        observed: 'toast "' + r.said + '"; saved ' + (pics.join(', ') || 'nothing') + '; a picture in no post at all: "' + one + '"' };
    });
  }

  /* ========================================================== screenshot */

  // Start a capture and wait for what it leaves: the files Chrome recorded,
  // newest last, with their bytes.
  async function shoot(hh, page, o) {
    const opt = Object.assign({ timeout: 40000, files: 1 }, o || {});
    const marks = await mark(hh);
    await clearToast(page);
    await page.keyboard.press('Alt+Shift+KeyS');
    if (opt.during) await opt.during();
    const end = Date.now() + opt.timeout;
    let done = [];
    while (Date.now() < end) {
      done = (await hh.apiDownloads()).filter((d) => !marks.ids.has(d.id) && d.state === 'complete');
      if (done.length >= opt.files) break;
      const t = await hh.toast(page);
      if (t && /could not be taken|cancelled/i.test(t.text)) break;
      await sleep(250);
    }
    await sleep(700);
    done = (await hh.apiDownloads()).filter((d) => !marks.ids.has(d.id) && d.state === 'complete').sort((a, b) => a.id - b.id);
    const toast = await hh.toast(page);
    const said = toast ? toast.text : '';
    const files = done.map((d) => { try { return fs.readFileSync(d.filename); } catch (_) { return null; } });
    const name = (/^Saved (?:\d+ images, starting with )?(.+?\.(?:png|jpg|pdf))/.exec(said) || [])[1] || '';
    return { toast: said, name, bytes: files[files.length - 1] || null, files };
  }
  const px = (png, x, y) => {
    const i = (y * png.width + x) * 4;
    return '#' + [png.data[i], png.data[i + 1], png.data[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('');
  };
  const BANDS = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff'];
  // The centre of each 500px band, read at the image's own scale.
  const bandsOf = (png, n, each) => Array.from({ length: n }, (_, i) =>
    px(png, Math.floor(png.width / 2), Math.min(png.height - 1, Math.floor((i + 0.5) * each * (png.width / 1000)))));

  if (!only || only === 'shot') {
    // Most checks here read the saved file, so save straight away. The page a
    // screenshot normally opens in is checked at the end.
    await h.setCfg({ captureThen: 'save' });

    const tall = await h.newPage(A.origin + '/pages/tall.html');
    await sleep(500);
    await tall.mouse.move(300, 300);

    await check('shot', 'C01', null, 'A 2500px page captures as one 1000x2500 image, every band in place, into the folder', async () => {
      const s = await shoot(h, tall);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const seen = bandsOf(png, 5, 500);
      const ok = png.width === 1000 && png.height === 2500 && seen.join() === BANDS.join() && s.name === 'Snaffle/127.0.0.1/Tall fixture.png';
      return { ok, observed: png.width + 'x' + png.height + ', band colours ' + seen.join(' ') + '; toast "' + s.toast + '"; scroll restored to ' + await tall.evaluate(() => window.scrollY) };
    });

    await check('shot', 'C06', null, 'JPEG and PDF output are valid files', async () => {
      await h.setCfg({ captureFormat: 'jpeg' });
      const j = await shoot(h, tall);
      await h.setCfg({ captureFormat: 'pdf' });
      const p = await shoot(h, tall);
      await h.setCfg({ captureFormat: 'png' });
      const jpegOk = !!j.bytes && j.bytes[0] === 0xff && j.bytes[1] === 0xd8 && /\.jpg$/.test(j.name);
      const text = p.bytes ? p.bytes.toString('latin1') : '';
      const sx = parseInt((/startxref\n(\d+)/.exec(text) || [])[1] || '-1', 10);
      const pdfOk = text.startsWith('%PDF-1.4') && text.slice(sx, sx + 4) === 'xref' && /\.pdf$/.test(p.name);
      const at = text.indexOf('stream\n', text.indexOf('/DCTDecode'));
      const embedded = at > 0 && p.bytes[at + 7] === 0xff && p.bytes[at + 8] === 0xd8;
      return { ok: jpegOk && pdfOk && embedded, observed: 'jpeg ' + (jpegOk ? 'valid (' + j.name + ')' : 'INVALID: got "' + j.name + '", toast "' + j.toast + '"') + '; pdf ' + (pdfOk ? 'structure valid' : 'INVALID') + ', embedded JPEG ' + (embedded ? 'present' : 'MISSING') + ' (' + p.name + ')' };
    });

    await check('shot', 'C05', 11, 'Switching tabs during a capture pauses it; the other tab never gets into the image', async () => {
      const other = await h.context.newPage();
      await other.goto(A.origin + '/pages/lime.html');
      await tall.bringToFront();
      await tall.mouse.move(300, 300);
      // What the tab says, and whether Chrome has it in front, twice a second.
      const heard = [];
      const look = async (tag) => {
        const t = await h.toast(tall);
        const front = await h.probe.evaluate(async () => {
          const tabs = await chrome.tabs.query({});
          const it = tabs.find((x) => /tall\.html/.test(x.url || ''));
          return it ? it.active : null;
        });
        const line = tag + (front ? ' in front' : ' behind') + ': ' + (t ? t.text.split(/[.:]/)[0] : 'nothing');
        if (heard[heard.length - 1] !== line) heard.push(line);
      };
      // Leave the other tab in front for a while, as a user checking something would.
      const s = await shoot(h, tall, {
        during: async () => {
          await sleep(900);
          await look('started,');
          await other.bringToFront();
          for (let i = 0; i < 10; i++) { await sleep(500); await look('away,'); }
          await tall.bringToFront();
        }
      });
      await other.close();
      // Paused, and still saying so for as long as the tab is behind.
      const paused = heard.some((l) => /^away, behind: Paused/.test(l)) && !heard.some((l) => /^away, behind: nothing/.test(l));
      if (!s.bytes) return { ok: false, observed: 'no image produced; ' + heard.join(' | ') + '; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const seen = bandsOf(png, 5, 500);
      const lime = seen.filter((c) => c === '#7fff00').length;
      return { ok: lime === 0 && seen.join() === BANDS.join() && paused, observed: lime + ' of 5 bands show the other tab; band colours ' + seen.join(' ') + '; ' + heard.join(' | ') };
    });

    await check('shot', 'C10', null, 'A capture shows its progress and Escape cancels it, leaving the page as it was', async () => {
      const marks = await mark(h);
      await clearToast(tall);
      await tall.evaluate(() => window.scrollTo(0, 400));
      await tall.keyboard.press('Alt+Shift+KeyS');
      await sleep(1300);
      const during = await h.toast(tall);
      await tall.keyboard.press('Escape');
      const said = await h.settledToast(tall, 6000);
      await sleep(1500);
      const after = await tall.evaluate(() => ({
        y: window.scrollY,
        calm: Array.from(document.querySelectorAll('style')).filter((x) => /animation-duration:0s/.test(x.textContent)).length
      }));
      const files = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length;
      const ok = !!during && /screen \d+ of \d+/.test(during.text) && during.actions.includes('Cancel') && during.progress != null &&
                 /cancelled/i.test(said) && files === 0 && after.y === 400 && after.calm === 0;
      return { ok, observed: 'while running: "' + (during ? during.text : '') + '", buttons [' + (during ? during.actions.join(', ') : '') + ']; after Escape: "' + said + '"; files ' + files + '; scroll back at ' + after.y + '; leftover styles ' + after.calm };
    });
    await tall.close();

    const fixed = await h.newPage(A.origin + '/pages/tall-fixed.html');
    await sleep(500);
    await fixed.mouse.move(300, 300);
    await check('shot', 'C03', 13, 'Fixed header appears once at the top and fixed footer once at the bottom', async () => {
      const s = await shoot(h, fixed);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const top = px(png, 500, 20), mid = px(png, 500, 680), end = px(png, 500, png.height - 20);
      const headerRepeats = [720, 1420, 2120].map((y) => px(png, 500, y)).filter((c) => c === '#000000').length;
      const footerRepeats = [1380, 2080].map((y) => px(png, 500, y)).filter((c) => c === '#ff00ff').length;
      const ok = top === '#000000' && mid !== '#ff00ff' && end === '#ff00ff' && headerRepeats === 0 && footerRepeats === 0;
      const restored = await fixed.evaluate(() => getComputedStyle(document.getElementById('top')).visibility + '/' + getComputedStyle(document.getElementById('bottom')).visibility);
      return { ok, observed: 'y=20 is ' + top + (top === '#000000' ? ' (header)' : ' (header missing)') + ', y=680 is ' + mid + (mid === '#ff00ff' ? ' (footer baked into mid-page)' : '') + ', last 20px ' + end + (end === '#ff00ff' ? ' (footer)' : ' (footer missing)') + '; repeats: header ' + headerRepeats + ', footer ' + footerRepeats + '; both back on the page after: ' + restored };
    });
    await fixed.close();

    const inner = await h.newPage(A.origin + '/pages/innerscroll.html');
    await sleep(500);
    await inner.mouse.move(300, 300);
    await check('shot', 'C04', 12, 'A page that scrolls inside a container is captured in full', async () => {
      const s = await shoot(h, inner);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const seen = bandsOf(png, 5, 500);
      const back = await inner.evaluate(() => document.getElementById('app').scrollTop);
      return { ok: png.width === 1000 && png.height === 2500 && seen.join() === BANDS.join() && back === 0, observed: 'image is ' + png.width + 'x' + png.height + ' of a 2500px scrolling area; band colours ' + seen.join(' ') + '; scroller put back at ' + back };
    });
    await inner.close();

    const app = await h.newPage(A.origin + '/pages/app.html');
    await sleep(500);
    await app.mouse.move(300, 300);
    await check('shot', 'C14', 12, 'In an app layout the bar stays on top, the list is unrolled, and the footer follows it', async () => {
      const s = await shoot(h, app);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      // 60px bar, then the 2500px list, then the 40px footer: 2600px in all.
      const bar = px(png, 500, 30);
      const bands = BANDS.map((_, i) => px(png, 500, 60 + i * 500 + 250));
      const foot = px(png, 500, png.height - 20);
      const strays = [680, 1300, 1900].map((y) => px(png, 500, y)).filter((c) => c === '#ff00ff' || c === '#000000').length;
      const ok = png.height === 2600 && bar === '#000000' && bands.join() === BANDS.join() && foot === '#ff00ff' && strays === 0;
      return { ok, observed: 'image is ' + png.width + 'x' + png.height + '; bar ' + bar + '; list bands ' + bands.join(' ') + '; footer at the very end ' + foot + '; bar or footer repeated mid-image: ' + strays };
    });
    await app.close();

    const wide = await h.newPage(A.origin + '/pages/wide.html');
    await sleep(500);
    await wide.mouse.move(300, 300);
    await check('shot', 'C13', null, 'A page that also scrolls sideways is captured across as well as down', async () => {
      const s = await shoot(h, wide);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const quads = [[550, 300], [1650, 300], [550, 900], [1650, 900]].map(([x, y]) => px(png, x, y));
      // Where screens meet there must be neither a gap nor a doubled strip.
      const joins = [px(png, 1099, 300), px(png, 1100, 300), px(png, 550, 599), px(png, 550, 600)];
      const ok = png.width === 2200 && png.height === 1200 && quads.join() === '#ff0000,#00ff00,#0000ff,#ffff00' && joins.join() === '#ff0000,#00ff00,#ff0000,#0000ff';
      return { ok, observed: 'image is ' + png.width + 'x' + png.height + '; quadrants ' + quads.join(' ') + '; pixels either side of each join ' + joins.join(' ') };
    });
    await wide.close();

    const growing = await h.newPage(A.origin + '/pages/growing.html');
    await sleep(500);
    await growing.mouse.move(300, 300);
    await check('shot', 'C08', 15, 'A page that grows as it is scrolled is followed to its real end', async () => {
      const s = await shoot(h, growing);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const want = BANDS.concat('#ff00ff');
      const seen = bandsOf(png, 6, 500);
      return { ok: png.height === 3000 && seen.join() === want.join(), observed: 'page was 1000px tall at the start; image is ' + png.width + 'x' + png.height + '; band colours ' + seen.join(' ') };
    });
    await growing.close();

    const long = await h.newPage(A.origin + '/pages/long.html');
    await sleep(500);
    await long.mouse.move(300, 300);
    await check('shot', 'C07', 14, 'A 20000px page is saved as two full-size images, not one huge or shrunken one', async () => {
      const s = await shoot(h, long, { files: 2, timeout: 90000 });
      const pngs = s.files.filter(Boolean).map((b) => PNG.sync.read(b));
      if (pngs.length !== 2) return { ok: false, observed: pngs.length + ' file(s); toast "' + s.toast + '"' };
      const colour = (i) => '#' + [10 + 12 * i, 250 - 12 * i, (37 * i) % 256].map((v) => v.toString(16).padStart(2, '0')).join('');
      // Band i is 1000px tall; bands 0-15 are in the first image, 16-19 in the second.
      const first = [0, 7, 15].map((i) => px(pngs[0], 500, i * 1000 + 500) === colour(i));
      const second = [16, 19].map((i) => px(pngs[1], 500, (i - 16) * 1000 + 500) === colour(i));
      // The join between the two files must fall exactly on a pixel row.
      const seam = px(pngs[0], 500, 15999) === colour(15) && px(pngs[1], 500, 0) === colour(16);
      const dims = pngs.map((p) => p.width + 'x' + p.height).join(' and ');
      const ok = dims === '1000x16000 and 1000x4000' && first.concat(second).every(Boolean) && seam && /2 pieces/.test(s.toast);
      return { ok, observed: dims + '; bands correct: ' + first.concat(second).join(',') + '; seam between files clean: ' + seam + '; toast "' + s.toast + '"' };
    });
    await long.close();

    // Device pixel ratio 2 needs its own browser.
    const h2 = await launch({ dpr: 2 });
    await h2.setCfg({ captureThen: 'save' });
    await check('shot', 'C02', null, 'When the reported pixel ratio and the capture disagree, the image is still filled edge to edge', async () => {
      const page = await h2.newPage(A.origin + '/pages/tall.html');
      await sleep(600);
      await page.mouse.move(300, 300);
      const s = await shoot(h2, page);
      if (!s.bytes) return { ok: false, observed: 'no file; toast "' + s.toast + '"' };
      const png = PNG.sync.read(s.bytes);
      const seen = BANDS.map((_, i) => px(png, Math.floor(png.width / 2), Math.floor((i + 0.5) * png.height / 5)));
      const edge = px(png, png.width - 2, png.height - 2);
      const reported = await page.evaluate(() => window.devicePixelRatio);
      return { ok: seen.join() === BANDS.join() && edge === '#00ffff', observed: 'browser reports ratio ' + reported + '; image is ' + png.width + 'x' + png.height + '; band centres ' + seen.join(' ') + '; bottom-right pixel ' + edge };
    });
    await h2.close();

    /* The default: a screenshot opens on its own page first. */
    await h.setCfg({ captureThen: 'review' });
    const src = await h.newPage(A.origin + '/pages/tall.html');
    await sleep(500);
    await src.mouse.move(300, 300);
    let result = null;

    await check('shot', 'C09', null, 'A screenshot opens on a page of its own, and nothing is saved until asked', async () => {
      const marks = await mark(h);
      const opened = h.context.waitForEvent('page', { timeout: 30000 });
      await src.keyboard.press('Alt+Shift+KeyS');
      result = await opened;
      await result.waitForFunction(() => document.querySelector('#shots img') && document.querySelector('#shots img').complete, null, { timeout: 30000 });
      await sleep(500);
      const v = await result.evaluate(() => {
        const img = document.querySelector('#shots img');
        return {
          url: location.pathname, title: document.getElementById('title').textContent, facts: document.getElementById('facts').textContent,
          natural: img.naturalWidth + 'x' + img.naturalHeight, alt: img.alt, name: document.getElementById('name').value,
          primary: Array.from(document.querySelectorAll('.btn.primary')).map((b) => b.dataset.format).join(),
          enabled: Array.from(document.querySelectorAll('[data-format]')).every((b) => !b.disabled),
          front: document.visibilityState
        };
      });
      const saved = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length;
      const srcToast = await h.toast(src);
      const ok = v.url === '/result.html' && v.natural === '1000x2500' && /Tall fixture/.test(v.title) && /1000 x 2500 pixels/.test(v.facts) &&
                 v.name === 'Tall fixture' && v.primary === 'png' && v.enabled && saved === 0 && v.front === 'visible' && !srcToast;
      return { ok, observed: JSON.stringify(v) + '; files saved so far: ' + saved + '; toast left on the page: ' + (srcToast ? '"' + srcToast.text + '"' : 'none') };
    });

    await check('shot', 'C12', null, 'From that page it saves as PNG or PDF into the folder, under the name typed', async () => {
      if (!result) return { ok: false, observed: 'the results page never opened' };
      const marks = await mark(h);
      await result.fill('#name', 'My capture');
      await result.click('[data-format="png"]');
      await result.waitForFunction(() => /^Saved/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
      const pngStatus = await result.evaluate(() => document.getElementById('status').firstChild.textContent);
      const showButton = await result.evaluate(() => !!document.querySelector('#status .link'));
      await result.click('[data-format="pdf"]');
      await result.waitForFunction(() => /\.pdf/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
      const pdfStatus = await result.evaluate(() => document.getElementById('status').firstChild.textContent);
      const done = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id) && d.state === 'complete').sort((a, b) => a.id - b.id);
      const files = done.map((d) => fs.readFileSync(d.filename));
      const png = files[0] ? PNG.sync.read(files[0]) : null;
      const pdf = files[1] ? files[1].toString('latin1') : '';
      const ok = pngStatus === 'Saved Snaffle/127.0.0.1/My capture.png.' && showButton && !!png && png.height === 2500 &&
                 bandsOf(png, 5, 500).join() === BANDS.join() && pdfStatus === 'Saved Snaffle/127.0.0.1/My capture.pdf.' && pdf.startsWith('%PDF-1.4');
      await result.close();
      return { ok, observed: '"' + pngStatus + '" with Show in folder: ' + showButton + '; the PNG is ' + (png ? png.width + 'x' + png.height : 'missing') + '; then "' + pdfStatus + '", a ' + (pdf.startsWith('%PDF') ? 'valid PDF' : 'BAD file') };
    });
    await src.close();
  }

  /* ========================================================== media list */

  if (!only || only === 'list') {
    const page = await h.newPage(A.origin + '/pages/gallery.html');
    await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
    await sleep(900);
    await page.mouse.move(600, 500);

    // The cards a user can see, and where keyboard focus is.
    const panel = () => page.evaluate(() => {
      const host = document.getElementById('__snaffle_gallery');
      if (!host || !host.shadowRoot) return null;
      const r = host.shadowRoot;
      const active = r.activeElement;
      return {
        cards: Array.from(r.querySelectorAll('.card')).filter((c) => !c.hidden).map((c) => ({
          url: c.dataset.url, dims: (c.querySelector('.dims') || {}).textContent || '',
          selected: c.getAttribute('aria-selected') === 'true', tabindex: c.getAttribute('tabindex'),
          role: c.getAttribute('role'), state: c.classList.contains('done') ? 'done' : c.classList.contains('failed') ? 'failed' : ''
        })),
        focus: active ? (active.classList.contains('card') ? 'card:' + active.dataset.url.split('/').pop() : active.tagName.toLowerCase() + (active.dataset.act ? ':' + active.dataset.act : '')) : 'none',
        status: r.querySelector('footer').textContent,
        button: r.querySelector('[data-act="dl"]').textContent,
        dialog: r.querySelector('.wrap').getAttribute('role') + '/' + r.querySelector('.wrap').getAttribute('aria-modal'),
        shade: !!r.querySelector('.shade')
      };
    });
    const names = (cards) => cards.map((c) => base(c.url));

    const markA = A.mark();
    await page.keyboard.press('Alt+Shift+KeyI');
    await sleep(2500);
    const first = await panel();

    await check('list', 'L01', null, 'The panel opens as a dialog and lists the page images, including one inside a cross-origin iframe', async () => {
      if (!first) return { ok: false, observed: 'panel did not open; toast "' + ((await h.toast(page)) || {}).text + '"' };
      const n = names(first.cards);
      const ok = ['one.png', 'two-large.png', 'three-full.png', 'bigbg.png', 'framed.png'].every((f) => n.includes(f)) &&
                 first.dialog === 'dialog/true' && first.shade;
      return { ok, observed: first.cards.length + ' items: ' + n.join(', ') + '; ' + first.dialog + ', page dimmed: ' + first.shade };
    });

    await check('list', 'L04', null, 'A thumbnail that links to its full file is listed once, as the full file', async () => {
      const n = names(first ? first.cards : []);
      return { ok: n.includes('three-full.png') && !n.includes('three-thumb.png'), observed: 'three-full.png ' + (n.includes('three-full.png') ? 'listed' : 'missing') + ', three-thumb.png ' + (n.includes('three-thumb.png') ? 'also listed' : 'not listed separately') };
    });

    await check('list', 'L02', 16, 'Opening the panel does not fetch full-size originals just to draw thumbnails', async () => {
      const big = A.since(markA).map((r) => r.path.split('/').pop()).filter((f) => /two-large|three-full/.test(f));
      return { ok: big.length === 0, observed: big.length ? 'fetched for thumbnails: ' + big.join(', ') : 'no full-size fetches; previews reuse what the page had loaded' };
    });

    await check('list', 'L05', 18, 'A 10x10 background image is hidden by the 80px minimum once its size is known', async () => {
      const tiny = (first ? first.cards : []).find((c) => /tinybg/.test(c.url));
      return { ok: !tiny, observed: tiny ? 'tinybg.png still showing, "' + tiny.dims + '"' : 'not showing' };
    });

    await check('list', 'L06', null, 'Cards can be reached, moved between and selected from the keyboard', async () => {
      const began = first ? first.focus : 'none';
      await page.keyboard.press('ArrowRight');
      const moved = (await panel()).focus;
      await page.keyboard.press('Space');
      const after = await panel();
      const picked = after.cards.filter((c) => c.selected).map((c) => base(c.url));
      await page.keyboard.press('Space');
      const cleared = (await panel()).cards.filter((c) => c.selected).length;
      const ok = /^card:/.test(began) && /^card:/.test(moved) && moved !== began && picked.length === 1 && 'card:' + picked[0] === moved && cleared === 0;
      return { ok, observed: 'focus opens on ' + began + '; Right arrow moves to ' + moved + '; Space selects [' + picked.join(', ') + ']; Space again leaves ' + cleared + ' selected' };
    });

    await check('list', 'L08', null, 'Tab stays inside the dialog', async () => {
      const seen = [];
      for (let i = 0; i < 14; i++) { await page.keyboard.press('Tab'); seen.push((await panel()).focus); }
      const outside = await page.evaluate(() => document.activeElement && document.activeElement.id !== '__snaffle_gallery' && document.activeElement !== document.body ? document.activeElement.tagName : '');
      const stops = Array.from(new Set(seen));
      return { ok: !seen.includes('none') && !outside && stops.length >= 5 && seen.filter((x) => x === stops[0]).length >= 2, observed: stops.length + ' stops, cycling: ' + stops.join(' > ') + (outside ? '; ESCAPED to ' + outside : '') };
    });

    await check('list', 'L09', null, 'Shift-click selects the range between two cards', async () => {
      const boxes = await page.evaluate(() => {
        const r = document.getElementById('__snaffle_gallery').shadowRoot;
        return Array.from(r.querySelectorAll('.card')).filter((c) => !c.hidden).map((c) => { const b = c.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
      });
      await page.mouse.click(boxes[0].x, boxes[0].y);
      await page.keyboard.down('Shift');
      await page.mouse.click(boxes[3].x, boxes[3].y);
      await page.keyboard.up('Shift');
      const p = await panel();
      const n = p.cards.filter((c) => c.selected).length;
      await page.evaluate(() => document.getElementById('__snaffle_gallery').shadowRoot.querySelector('[data-act="none"]').click());
      return { ok: n === 4 && /Download 4/.test(p.button), observed: n + ' selected after clicking card 1 then shift-clicking card 4; button reads "' + p.button + '"' };
    });

    await check('list', 'L10', null, 'Typing in the filter keeps the same cards rather than rebuilding them', async () => {
      await page.evaluate(() => { window.__firstCard = document.getElementById('__snaffle_gallery').shadowRoot.querySelector('.card'); });
      await page.evaluate(() => {
        const input = document.getElementById('__snaffle_gallery').shadowRoot.querySelector('input[type=search]');
        input.value = 'bigbg'; input.dispatchEvent(new Event('input'));
      });
      const narrowed = (await panel()).cards.length;
      const same = await page.evaluate(() => {
        const r = document.getElementById('__snaffle_gallery').shadowRoot;
        const input = r.querySelector('input[type=search]');
        input.value = ''; input.dispatchEvent(new Event('input'));
        return r.querySelector('.card') === window.__firstCard;
      });
      const back = (await panel()).cards.length;
      return { ok: narrowed === 1 && same && back === first.cards.length, observed: 'filter "bigbg" shows ' + narrowed + ' card; cleared shows ' + back + '; first card is the same element: ' + same };
    });

    await check('list', 'L03', 17, 'Select all + Download saves every selected item, reports the true count, and stays open', async () => {
      const marks = await mark(h);
      const count = await page.evaluate(() => {
        const r = document.getElementById('__snaffle_gallery').shadowRoot;
        r.querySelector('[data-act="all"]').click();
        const n = r.querySelectorAll('.card[aria-selected="true"]').length;
        r.querySelector('[data-act="dl"]').click();
        return n;
      });
      const end = Date.now() + 30000;
      let p = await panel();
      while (Date.now() < end && p && !/^Saved \d+ file/.test(p.status)) { await sleep(300); p = await panel(); }
      const api = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id));
      const done = api.filter((d) => d.state === 'complete').length;
      const claimed = parseInt((/Saved (\d+)/.exec(p ? p.status : '') || [])[1] || '-1', 10);
      const marked = p ? p.cards.filter((c) => c.state === 'done').length : 0;
      return { ok: !!p && done === count && claimed === count && marked === count, observed: count + ' selected, ' + done + ' completed [' + api.filter((d) => d.state === 'complete').map((d) => base(d.url)).join(', ') + ']; panel says "' + (p ? p.status : 'closed') + '"; ' + marked + ' cards marked saved' };
    });

    await check('list', 'L07', null, 'Escape closes the panel and gives focus back to the page', async () => {
      await page.keyboard.press('Escape');
      await sleep(300);
      const gone = await page.evaluate(() => !document.getElementById('__snaffle_gallery'));
      return { ok: gone, observed: gone ? 'closed' : 'still open' };
    });
    await page.close();

    // A page where one of the listed files cannot be fetched at all.
    const bad = await h.newPage(A.origin + '/pages/grab.html');
    await sleep(700);
    await bad.mouse.move(900, 600);
    await check('list', 'L11', null, 'A file that cannot be saved is named, counted, and left selected', async () => {
      await bad.keyboard.press('Alt+Shift+KeyI');
      await sleep(2500);
      const picked = await bad.evaluate(() => {
        const r = document.getElementById('__snaffle_gallery').shadowRoot;
        const want = Array.from(r.querySelectorAll('.card')).filter((c) => /plain\.png|far\.png/.test(c.dataset.url));
        want.forEach((c) => c.click());
        r.querySelector('[data-act="dl"]').click();
        return want.length;
      });
      const read = () => bad.evaluate(() => {
        const host = document.getElementById('__snaffle_gallery');
        if (!host) return null;
        const r = host.shadowRoot;
        return { status: r.querySelector('footer').textContent, warn: r.querySelector('footer').className, selected: Array.from(r.querySelectorAll('.card[aria-selected="true"]')).map((c) => c.dataset.url.split('/').pop()) };
      });
      const end = Date.now() + 30000;
      let p = await read();
      while (Date.now() < end && p && !/^Saved \d+ file/.test(p.status)) { await sleep(300); p = await read(); }
      const ok = picked === 2 && !!p && /^Saved 1 file\. Could not save 1: far/.test(p.status) && p.selected.join() === 'far.png' && p.warn === 'warn';
      return { ok, observed: 'picked ' + picked + '; panel says "' + (p ? p.status : 'closed') + '"; still selected: [' + (p ? p.selected.join(', ') : '') + ']' };
    });
    await bad.close();
  }

  /* ================================================================== ui */

  if (!only || only === 'ui') {
    const opt = await h.context.newPage();
    const errors = [];
    opt.on('pageerror', (e) => errors.push(String(e)));
    opt.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await opt.goto('chrome-extension://' + h.extId + '/options.html');
    await sleep(500);

    const text = (id) => opt.evaluate((x) => document.getElementById(x).textContent, id);
    const hint = (id) => opt.evaluate((x) => { const e = document.getElementById(x); return { text: e.textContent, cls: e.className }; }, id);
    const stored = async () => (await h.getCfg()) || {};
    const record = async (id, combo) => { await opt.click('#' + id); await opt.keyboard.press(combo); await sleep(250); };
    const reset = async () => { await opt.click('#reset'); await opt.click('#reset'); await sleep(300); };

    await check('ui', 'P05', 20, 'Defaults are not written into storage at install', async () => {
      const keys = Object.keys(await stored());
      return { ok: keys.length === 0, observed: 'storage holds ' + keys.length + ' keys right after install' + (keys.length ? ' (' + keys.slice(0, 5).join(', ') + ')' : '') };
    });

    await check('ui', 'P01', null, 'Options page loads cleanly with every control populated', async () => {
      const v = await opt.evaluate(() => ({
        key: document.getElementById('keyRec').textContent, mouse: document.getElementById('mouseRec').textContent,
        cap: document.getElementById('captureRec').textContent, gal: document.getElementById('galleryRec').textContent,
        folder: document.getElementById('folder').value, fmt: document.getElementById('captureFormat').value,
        preview: document.getElementById('preview').textContent, status: document.getElementById('status').textContent,
        saveButton: !!document.getElementById('save')
      }));
      return { ok: !errors.length && v.key === 'Alt + S' && v.preview === 'Downloads/Snaffle/example.com/sunset-over-the-bay.jpg' && !v.saveButton, observed: JSON.stringify(v) + (errors.length ? '; errors: ' + errors.join(' | ') : '; no console errors') };
    });

    await check('ui', 'P02', null, 'A recorded shortcut is saved the moment it is recorded', async () => {
      await record('keyRec', 'Control+Shift+KeyK');
      const shown = await text('keyRec');
      const key = (await stored()).key || {};
      const status = await text('status');
      await opt.reload(); await sleep(400);
      const afterReload = await text('keyRec');
      return { ok: key.code === 'KeyK' && key.ctrl === true && afterReload === 'Ctrl + Shift + K', observed: 'box shows "' + shown + '", storage has ' + (key.code || 'nothing') + ', status "' + status + '"; after reload the box reads "' + afterReload + '"' };
    });

    await check('ui', 'P03', null, 'An open page honours the new shortcut straight away', async () => {
      const page = await h.newPage(A.origin + '/pages/grab.html');
      await sleep(400);
      const marks = await mark(h);
      await h.hover(page, '#plain img');
      await page.keyboard.press('Control+Shift+KeyK');
      await sleep(1500);
      const got = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length;
      await page.keyboard.press('Alt+KeyS');
      await sleep(1000);
      const old = (await h.apiDownloads()).filter((d) => !marks.ids.has(d.id)).length - got;
      await page.close();
      return { ok: got === 1 && old === 0, observed: 'new shortcut made ' + got + ' download; the old one made ' + old };
    });

    await check('ui', 'P06', 20, 'Only what was changed is stored, and Reset needs a second press', async () => {
      const saved = Object.keys(await stored()).sort().join(',');
      await opt.click('#reset');
      await sleep(200);
      const armed = await text('reset');
      const stillThere = Object.keys(await stored()).length;
      await opt.click('#reset');
      await sleep(300);
      const after = await h.getCfg();
      const label = await text('keyRec');
      return { ok: saved === 'key,v' && /again/i.test(armed) && stillThere > 0 && after === undefined && label === 'Alt + S', observed: 'storage held [' + saved + ']; first press says "' + armed + '" and keeps it; second press leaves ' + (after === undefined ? 'nothing stored' : JSON.stringify(after)) + ', box back to "' + label + '"' };
    });

    await check('ui', 'P07', null, 'The quality box is hidden only when it could not apply: saving straight away as PNG', async () => {
      const hidden = () => opt.evaluate(() => document.getElementById('qualityRow').hidden);
      const label = () => opt.evaluate(() => document.getElementById('formatLabel').textContent);
      const review = [await hidden(), await label()];
      await opt.selectOption('#captureThen', 'save');
      await sleep(250);
      const savePng = [await hidden(), await label()];
      await opt.selectOption('#captureFormat', 'jpeg');
      await sleep(250);
      const saveJpeg = await hidden();
      const kept = await stored();
      await reset();
      const ok = review[0] === false && review[1] === 'Format offered first' && savePng[0] === true && savePng[1] === 'Format' && saveJpeg === false &&
                 kept.captureThen === 'save' && kept.captureFormat === 'jpeg';
      return { ok, observed: 'opening first: quality hidden ' + review[0] + ', label "' + review[1] + '"; saving straight away as PNG: hidden ' + savePng[0] + ', label "' + savePng[1] + '"; as JPEG: hidden ' + saveJpeg + '; stored ' + kept.captureThen + '/' + kept.captureFormat };
    });

    await check('ui', 'P08', null, 'Shortcuts Chrome uses, keeps, or that clash are flagged as they are recorded', async () => {
      await record('keyRec', 'Alt+KeyD');
      const uses = await hint('keyHint');
      await record('keyRec', 'Control+KeyT');
      const keeps = await hint('keyHint');
      await record('keyRec', 'Alt+Shift+KeyS');   // the screenshot trigger's default
      const clash = await hint('keyHint');
      await record('keyRec', 'Alt+KeyG');
      const fine = await hint('keyHint');
      await reset();
      const ok = /address bar/.test(uses.text) && /warn/.test(uses.cls) && /never passes it/.test(keeps.text) && /bad/.test(keeps.cls) &&
                 /Another trigger/.test(clash.text) && /bad/.test(clash.cls) && fine.text === '';
      return { ok, observed: 'Alt+D: "' + uses.text + '" | Ctrl+T: "' + keeps.text + '" | same as screenshot: "' + clash.text + '" | Alt+G: "' + fine.text + '"' };
    });

    await check('ui', 'P09', null, 'The mouse recorder can be cancelled with Escape, and records a click with modifiers', async () => {
      await opt.click('#mouseRec');
      const armed = await text('mouseRec');
      await opt.keyboard.press('Escape');
      await sleep(150);
      const cancelled = await text('mouseRec');
      const untouched = (await stored()).mouse === undefined;

      await opt.click('#mouseRec');
      const box = await opt.locator('#mouseRec').boundingBox();
      await opt.keyboard.down('Shift');
      await opt.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
      await opt.keyboard.up('Shift');
      await sleep(300);
      const recorded = await text('mouseRec');
      const m = (await stored()).mouse || {};
      const rearmed = await opt.evaluate(() => document.getElementById('mouseRec').classList.contains('listening'));
      await reset();
      return { ok: /Click here/.test(armed) && cancelled === 'Alt + Middle click' && untouched && recorded === 'Shift + Right click' && m.button === 2 && m.shift === true && !rearmed, observed: 'armed: "' + armed + '"; after Escape: "' + cancelled + '" (nothing stored: ' + untouched + '); after Shift+right click: "' + recorded + '", stored button ' + m.button + '; left listening: ' + rearmed };
    });

    await check('ui', 'P10', null, 'Typing a folder updates the preview at once and saves after a pause', async () => {
      await opt.fill('#folder', 'Pictures/{host}');
      const preview = await text('preview');
      const early = (await stored()).folder;
      await sleep(700);
      const late = (await stored()).folder;
      const status = await text('status');
      await reset();
      return { ok: preview === 'Downloads/Pictures/example.com/sunset-over-the-bay.jpg' && late === 'Pictures/{host}' && status === 'All changes saved', observed: 'preview "' + preview + '"; stored straight away: ' + (early || 'not yet') + '; after a pause: ' + late + '; status "' + status + '"' };
    });
    await opt.close();

    await check('ui', 'P04', null, 'Popup loads cleanly, names its triggers, and lists what was saved', async () => {
      const pop = await h.context.newPage();
      const errs = [];
      pop.on('pageerror', (e) => errs.push(String(e)));
      await pop.goto('chrome-extension://' + h.extId + '/popup.html');
      await sleep(700);
      const v = await pop.evaluate(() => ({
        key: document.getElementById('keyLabel').textContent, mouse: document.getElementById('mouseLabel').textContent,
        cap: document.getElementById('captureLabel').textContent, gal: document.getElementById('galleryLabel').textContent,
        dest: document.getElementById('dest').textContent,
        recent: document.querySelectorAll('#recent .file').length
      }));
      await pop.close();
      const ok = !errs.length && v.key === 'Alt + S' && v.mouse === 'Alt + Middle click' && v.cap === 'Alt + Shift + S' && v.dest === 'Downloads/Snaffle/{host}' && v.recent >= 1;
      return { ok, observed: JSON.stringify(v) + (errs.length ? '; errors ' + errs.join('|') : '; no errors') };
    });

    await check('ui', 'P12', null, 'The popup\'s button opens the media list in the tab it was opened over', async () => {
      const page = await h.newPage(A.origin + '/pages/gallery.html');
      await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
      const tabId = await h.probe.evaluate(async () => {
        const t = (await chrome.tabs.query({})).find((x) => /gallery\.html/.test(x.url || ''));
        return t ? t.id : null;
      });
      const pop = await h.context.newPage();
      await pop.goto('chrome-extension://' + h.extId + '/popup.html?tab=' + tabId);
      await sleep(800);
      const before = await pop.evaluate(() => ({ note: document.getElementById('note').hidden, disabled: document.getElementById('gallery').disabled }));
      await pop.click('#gallery');
      await sleep(2200);
      const open = await page.evaluate(() => !!document.getElementById('__snaffle_gallery'));
      await pop.close(); await page.close();
      return { ok: before.note && !before.disabled && open, observed: 'no warning shown: ' + before.note + '; button enabled: ' + !before.disabled + '; list opened in the page: ' + open };
    });

    // Opened as a tab, the popup's "current page" is an extension page: one
    // of the places Snaffle cannot run.
    await check('ui', 'P11', null, 'On a page it cannot work on, the popup says so and disables its page actions', async () => {
      const pop = await h.context.newPage();
      await pop.goto('chrome-extension://' + h.extId + '/popup.html');
      await sleep(900);
      const v = await pop.evaluate(() => ({
        note: document.getElementById('note').hidden ? '' : document.getElementById('note').textContent,
        capture: document.getElementById('capture').disabled, gallery: document.getElementById('gallery').disabled
      }));
      await pop.close();
      return { ok: /cannot run on this page/i.test(v.note) && v.capture && v.gallery, observed: 'note "' + v.note + '"; buttons disabled: ' + v.capture + ', ' + v.gallery };
    });

    /* ---- sites kept active ----
       Whether a page really is kept from knowing needs a tab that is really
       hidden, which this browser does not give; that is checked on disk
       (N15, N16 in native.js). Here: the list, and what Chrome is told. */

    const registered = () => h.probe.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts())
      .map((s) => ({ id: s.id, js: s.js, matches: s.matches, world: s.world, runAt: s.runAt, allFrames: s.allFrames })));

    await check('ui', 'K01', null, 'The settings box takes sites however they are written, stores the bare sites, says which lines are not sites, and tells Chrome which pages to load into', async () => {
      const settings = await h.context.newPage();
      await settings.goto('chrome-extension://' + h.extId + '/options.html');
      await sleep(400);
      const none = await registered();
      await settings.fill('#keepActive', 'https://www.Example.com/watch?v=1\nexample.com\nnot a site\nlocalhost:3000');
      await sleep(250);
      const said = await settings.evaluate(() => ({ text: document.getElementById('keepHint').textContent, cls: document.getElementById('keepHint').className }));
      await settings.click('h1');   // leave the box
      await sleep(700);
      const box = await settings.inputValue('#keepActive');
      const list = ((await h.getCfg()) || {}).keepActive;
      const reg = await registered();
      await h.setCfg({ keepActive: [] });
      await sleep(400);
      const after = await registered();
      const left = Object.keys((await h.getCfg()) || {});
      await settings.close();
      const r = reg[0] || {};
      const ok = none.length === 0 && /not a site/.test(said.text) && /bad/.test(said.cls) &&
        JSON.stringify(list) === '["example.com","localhost"]' && box === 'example.com\nlocalhost\nnot a site' &&
        reg.length === 1 && JSON.stringify(r.js) === '["active.js"]' && JSON.stringify(r.matches) === '["*://*.example.com/*","*://localhost/*"]' &&
        r.world === 'MAIN' && r.runAt === 'document_start' && r.allFrames === true &&
        after.length === 0 && left.length === 0;
      return { ok, observed: 'nothing registered to begin with: ' + (none.length === 0) + '; hint "' + said.text + '"; stored ' + JSON.stringify(list) + '; box tidied to ' + JSON.stringify(box) +
        '; Chrome told ' + JSON.stringify(r.matches) + ' in the ' + r.world + ' world at ' + r.runAt + '; list emptied: ' + after.length + ' registered, ' + left.length + ' keys stored' };
    });

    await check('ui', 'K02', null, 'The popup\'s switch is offered on a web page and not on a browser page; it adds the site and takes it off; and Snaffle switched off keeps nothing active', async () => {
      const page = await h.newPage(A.origin + '/pages/active.html');
      await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
      const tabId = await h.probe.evaluate(async () => {
        const t = (await chrome.tabs.query({})).find((x) => /active\.html/.test(x.url || ''));
        return t ? t.id : null;
      });
      const bare = await h.context.newPage();
      await bare.goto('chrome-extension://' + h.extId + '/popup.html');
      await sleep(800);
      const hiddenThere = await bare.evaluate(() => document.getElementById('keepSection').hidden);
      await bare.close();

      const pop = await h.context.newPage();
      await pop.goto('chrome-extension://' + h.extId + '/popup.html?tab=' + tabId);
      await sleep(800);
      const offered = await pop.evaluate(() => ({ hidden: document.getElementById('keepSection').hidden, host: document.getElementById('keepHost').textContent, on: document.getElementById('keep').checked }));
      await pop.click('.keepRow');
      await sleep(700);
      const on = { list: ((await h.getCfg()) || {}).keepActive, reg: (await registered()).map((s) => s.matches.join()) };
      // The page as it stands, without a reload: what it reads has changed.
      const now = await page.evaluate(() => ({ focus: document.hasFocus(), state: document.visibilityState, own: Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get.toString().includes('native code') }));

      // The main switch, pressed in this same popup, must not lose the list.
      await pop.click('.head .toggle');
      await sleep(600);
      const offCfg = (await h.getCfg()) || {};
      const offReg = await registered();
      await pop.click('.head .toggle');
      await sleep(600);
      const backReg = (await registered()).map((s) => s.matches.join());

      await pop.click('.keepRow');
      await sleep(700);
      const off = { list: ((await h.getCfg()) || {}).keepActive, reg: await registered(), note: await pop.evaluate(() => document.getElementById('keepSaid').textContent) };
      await pop.close(); await page.close();
      const ok = hiddenThere && !offered.hidden && offered.host === '127.0.0.1' && !offered.on &&
        JSON.stringify(on.list) === '["127.0.0.1"]' && on.reg.join() === '*://127.0.0.1/*' &&
        now.focus === true && now.state === 'visible' && now.own === false &&
        offCfg.enabled === false && JSON.stringify(offCfg.keepActive) === '["127.0.0.1"]' && offReg.length === 0 &&
        backReg.join() === '*://127.0.0.1/*' &&
        off.list === undefined && off.reg.length === 0 && /^Off\./.test(off.note);
      return { ok, observed: 'on a browser page the switch is ' + (hiddenThere ? 'not shown' : 'shown') + '; on a web page it names "' + offered.host + '"; switched on: stored ' + JSON.stringify(on.list) + ', Chrome told ' + on.reg.join() +
        ', the open page now reads focused ' + now.focus + '; Snaffle switched off: list kept ' + JSON.stringify(offCfg.keepActive) + ', ' + offReg.length + ' registered; back on: ' + (backReg.join() || 'none') +
        '; switched off for the site: stored ' + JSON.stringify(off.list) + ', ' + off.reg.length + ' registered, note "' + off.note + '"' };
    });
  }

  /* ============================================================ lifecycle */

  if (!only || only === 'life') {
    await check('life', 'X02', 19, 'No message hands fetched bytes back to the caller', async () => {
      const r = await h.probe.evaluate((u) => new Promise((res) => chrome.runtime.sendMessage({ type: 'proxyFetch', url: u }, (x) => { void chrome.runtime.lastError; res(x && x.b64 ? atob(x.b64).slice(0, 60) : 'refused'); })), A.origin + '/article.html');
      const g = await h.probe.evaluate((u) => new Promise((res) => chrome.runtime.sendMessage({ type: 'proxyGrab', url: u, filename: 'x.html' }, (x) => { void chrome.runtime.lastError; res(JSON.stringify(x)); })), A.origin + '/article.html');
      return { ok: r === 'refused' && !/b64|html>/.test(g), observed: 'read-back request: ' + r + '; download-only request for a web page answered ' + g };
    });

    await check('life', 'F01', null, 'The popup route loads a feature into a tab that asks for it', async () => {
      const page = await h.newPage(A.origin + '/pages/gallery.html');
      await page.waitForFunction(() => /ready/.test(document.title), null, { timeout: 8000 });
      const res = await h.probe.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => /gallery\.html/.test(t.url || ''));
        if (!tab) return { ok: false, error: 'tab not found' };
        return new Promise((r) => chrome.runtime.sendMessage({ type: 'feature', name: 'gallery', tabId: tab.id }, r));
      });
      await sleep(2000);
      const open = await page.evaluate(() => !!document.getElementById('__snaffle_gallery'));
      await page.close();
      return { ok: !!(res && res.ok) && open, observed: 'answer ' + JSON.stringify(res) + '; panel open: ' + open };
    });

    await check('life', 'F02', null, 'On a page extensions cannot touch, the popup route says so', async () => {
      const page = await h.context.newPage();
      await page.goto('chrome://version/').catch(() => {});
      const res = await h.probe.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => !t.url);
        if (!tab) return { ok: false, error: 'no restricted tab found' };
        return new Promise((r) => chrome.runtime.sendMessage({ type: 'feature', name: 'capture', tabId: tab.id }, r));
      });
      await page.close();
      return { ok: !!res && res.ok === false && /cannot run on this page/i.test(res.error || ''), observed: 'answer ' + JSON.stringify(res) };
    });

    await check('life', 'X03', 21, 'Loading the content script into a tab that already has it does not double the grab', async () => {
      const page = await h.newPage(A.origin + '/pages/grab.html');
      await sleep(500);
      // What the extension does to every open tab when it is installed or updated.
      const injected = await h.probe.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => /grab\.html/.test(t.url || ''));
        const r = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['shared.js', 'content.js'] });
        return r.length;
      });
      const r = await grab(page, '#plain img');
      const requests = r.reqA.filter((q) => /plain\.png/.test(q.path) && !q.range).length;
      await page.close();
      // A save is one download, plus one look at the file's first bytes to name it by.
      const looks = r.reqA.filter((q) => /plain\.png/.test(q.path) && q.range).length;
      return { ok: requests === 1 && looks <= 1 && r.api.length === 1, observed: 're-injected into ' + injected + ' frames; one key press made ' + requests + ' request(s) for the file, ' + looks + ' for its first bytes, and ' + r.api.length + ' download(s)' };
    });

    // Reloading an unpacked extension under automation removes it for good, so
    // the fresh copy that a real update injects cannot be observed here. What
    // can be: the copy left behind recognises it has been cut off and says so.
    await check('life', 'X01', 21, 'A tab whose extension has gone says to reload, rather than half-working', async () => {
      const page = await h.newPage(A.origin + '/pages/grab.html');
      await sleep(500);
      await h.probe.evaluate(() => chrome.runtime.reload()).catch(() => {});
      await sleep(2500);
      await page.bringToFront();
      const markA = A.mark();
      await clearToast(page);
      await h.hover(page, '#plain img');
      await page.keyboard.press('Alt+KeyS');
      await sleep(2000);
      const t = await h.toast(page);
      const fetched = A.since(markA).filter((q) => /plain\.png/.test(q.path)).length;
      const text = t ? t.text : '';
      return { ok: /Reload this page/.test(text) && fetched === 0, observed: 'toast "' + (text || '(none)') + '"; requests for the image: ' + fetched };
    });
  }

  await h.close().catch(() => {});
  await A.close(); await B.close();

  const run = results.filter((r) => !r.untested);
  const failed = run.filter((r) => !r.ok);
  const unexpected = failed.filter((r) => !KNOWN_FAILING[r.id]);
  const fixedNow = run.filter((r) => r.ok && KNOWN_FAILING[r.id]);
  fs.writeFileSync(path.join(__dirname, 'last-run.json'), JSON.stringify(results, null, 2));

  console.log('\n' + run.length + ' checks: ' + (run.length - failed.length) + ' ok, ' +
              (failed.length - unexpected.length) + ' known defects, ' + unexpected.length + ' unexpected failures' +
              (results.length - run.length ? ', ' + (results.length - run.length) + ' not observable here' : ''));
  if (unexpected.length) console.log('UNEXPECTED: ' + unexpected.map((r) => r.id).join(' '));
  if (fixedNow.length) console.log('Now passing, remove from KNOWN_FAILING: ' + fixedNow.map((r) => r.id).join(' '));
  process.exit(unexpected.length || fixedNow.length ? 1 : 0);
})().catch((e) => { console.error('RUN FAILED', e); process.exit(2); });
