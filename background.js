/* Snaffle - service worker. Decides what gets downloaded and where, and
   coordinates the pieces that do the work: the downloads API, the offscreen
   document (large files and streamed video), and the content scripts. */

importScripts('shared.js', 'tracks.js');
const S = SnaffleShared;
const T = SnaffleTracks;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getCfg() {
  const s = await chrome.storage.sync.get('cfg');
  return S.effective(s.cfg);
}

async function nextIndex() {
  const s = await chrome.storage.local.get('counter');
  const n = (s.counter || 0) + 1;
  await chrome.storage.local.set({ counter: n });
  return n;
}

async function buildFilename(tok, cfg, index) {
  return S.buildPath(tok, cfg || await getCfg(), index || await nextIndex());
}

// A message for a tab. A progress update is replaced by the next one, so a
// lost one does not matter. A verdict - saved, failed, cancelled - is said
// once, so it has to arrive: if the tab cannot hear it just now (it is
// reloading, or on its way to another page) it is offered again until the
// page is back, and if the tab has gone it is shown in the tab the user is
// looking at instead. `ownTabOnly` is for a message that has been on show
// already: it follows its tab through a reload, and if the tab was closed
// it has been seen and is let go.
function toastTab(tabId, text, kind, opts, ownTabOnly) {
  if (tabId == null || tabId < 0) return;
  const msg = { type: 'toast', text, kind, opts };
  const send = (id) => new Promise((res) => {
    chrome.tabs.sendMessage(id, msg, { frameId: 0 }, (r) => res(!chrome.runtime.lastError && !!(r && r.ok)));
  });
  send(tabId).then(async (heard) => {
    if (heard || (opts && opts.sticky)) return;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      let tab = null;
      try { tab = await chrome.tabs.get(tabId); } catch (_) {}
      if (!tab) break;
      if (await send(tabId)) return;
    }
    if (ownTabOnly) return;
    const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (front && front.id != null && front.id !== tabId) await send(front.id);
  }).catch(() => {});
}

// News of a video that is being saved as part of a whole post. The page that
// asked for the post keeps one running message for all of it, so it is
// offered the news first; if nobody there takes it (the page was reloaded
// since), `otherwise` shows it the ordinary way.
function jobNews(tabId, batch, news, otherwise) {
  if (!batch || tabId == null || tabId < 0) { otherwise(); return; }
  chrome.tabs.sendMessage(tabId, Object.assign({ type: 'batchNews', batch }, news), (r) => {
    void chrome.runtime.lastError;
    if (!(r && r.taken)) otherwise();
  });
}

// The button a toast carries once its file is on disk.
const showAction = (id) => (id != null ? [{ label: 'Show in folder', send: { type: 'showDownload', id } }] : []);

/* ------------------------------------------------------------- downloads */

function startDownload(opts) {
  return new Promise((resolve) => {
    chrome.downloads.download(opts, (id) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve({ ok: true, id });
    });
  });
}

const findDownload = (id) => new Promise((res) => chrome.downloads.search({ id }, (items) => res(items && items[0])));

// Take a rejected download back out of the browser: stop it, delete whatever
// reached the disk, and drop it from the downloads list.
async function discard(id) {
  const quiet = (fn) => new Promise((res) => {
    try { fn(() => { void chrome.runtime.lastError; res(); }); } catch (_) { res(); }
  });
  await quiet((cb) => chrome.downloads.cancel(id, cb));
  await quiet((cb) => chrome.downloads.removeFile(id, cb));
  await quiet((cb) => chrome.downloads.erase({ id }, cb));
}

const WHY = {
  SERVER_FORBIDDEN: 'the site refused the download',
  SERVER_UNAUTHORIZED: 'the site wants a sign-in',
  SERVER_BAD_CONTENT: 'the file is not there (404)',
  SERVER_FAILED: 'the site had an error',
  NETWORK_FAILED: 'the connection failed',
  NETWORK_TIMEOUT: 'the connection timed out',
  FILE_ACCESS_DENIED: 'the folder could not be written to',
  FILE_NAME_TOO_LONG: 'the file name is too long'
};

// The name every download of ours was asked for, keyed by address.
//
// Because this extension listens for onDeterminingFilename, the name passed
// to downloads.download() counts for nothing on its own: Chrome uses what
// the listener suggests, and with no suggestion falls back to a name made
// from the address. For a file held in memory that is a random id, saved
// loose in Downloads. So every download is entered here before it starts,
// and the listener suggests its name back.
const wanted = new Map();

// A name is expected for a download that is about to start. `exact` means
// the name is already right (we made the file ourselves); otherwise the
// extension is corrected once the server has said what the file really is.
function expectName(url, filename, exact) {
  const w = { filename, exact: !!exact, real: '' };
  wanted.set(url, w);
  return w;
}

// What a file at an address really is, from its first few bytes, beside what
// its server calls it. A server's word is sometimes wrong (WebP served as
// image/png) or no help at all (application/octet-stream), and a file should
// be named for what it holds. Only the start is asked for, and the request is
// dropped as soon as those bytes are in, whatever the server chose to send.
// Answers { real, declared }, either of which may be ''.
async function sniffUrl(url) {
  const nothing = { real: '', declared: '' };
  if (!/^https?:\/\//i.test(url || '')) return nothing;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 2500);
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-63' }, credentials: 'include', signal: stop.signal });
    if (!r.ok || !r.body) return nothing;
    const reader = r.body.getReader();
    let have = new Uint8Array(0);
    while (have.length < 16) {
      const { done, value } = await reader.read();
      if (done) break;
      const next = new Uint8Array(have.length + value.length);
      next.set(have, 0); next.set(value, have.length);
      have = next;
    }
    return { real: S.sniffType(have), declared: S.cleanMime(r.headers.get('content-type')) };
  } catch (_) {
    return nothing;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

// Runs for every download in the browser once its headers are in. Ours are
// the only ones touched; anything else is left to Chrome and other extensions.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const w = item.byExtensionId === chrome.runtime.id ? wanted.get(item.url) : null;
  if (!w) return;
  // `real` is what the file's first bytes said it is, read before the
  // download began. Chrome may still change the extension to agree with the
  // type the server declares; the name reported afterwards is the one the
  // file really got.
  w.finalName = w.exact ? w.filename : S.nameForKind(w.filename, w.real || '', item.mime);
  suggest({ filename: w.finalName, conflictAction: 'uniquify' });
});

// Wait until a download has shown what it is. Resolves as soon as the outcome
// is certain: failed, the wrong kind of content, finished, or bytes of the
// right kind arriving.
async function verdict(id, waitForDialog) {
  const deadline = Date.now() + (waitForDialog ? 120000 : 20000);
  while (Date.now() < deadline) {
    const item = await findDownload(id);
    if (!item) return { ok: false, error: 'the download disappeared' };
    if (item.state === 'interrupted') {
      if (item.error === 'USER_CANCELED') return { ok: false, cancelled: true, error: 'cancelled' };
      return { ok: false, error: WHY[item.error] || String(item.error || 'the download was interrupted').toLowerCase() };
    }
    if (item.mime && S.notMedia(item.mime)) return { ok: false, error: 'the site sent a web page instead of a file' };
    if (item.state === 'complete') return { ok: true };
    if (item.bytesReceived > 0 && item.mime) return { ok: true, running: true };
    await sleep(120);
  }
  return { ok: true, running: true };
}

// Downloads that passed their first check but are still arriving. Kept in
// session storage because the service worker can be stopped before they end.
async function remember(id, info) {
  const s = await chrome.storage.session.get('pending');
  const all = s.pending || {};
  all[id] = info;
  await chrome.storage.session.set({ pending: all });
}

async function recall(id) {
  const s = await chrome.storage.session.get('pending');
  const all = s.pending || {};
  const info = all[id];
  if (info) { delete all[id]; await chrome.storage.session.set({ pending: all }); }
  return info || null;
}

async function tryDownload(url, filename, cfg, sender) {
  const probe = await sniffUrl(url);
  // A picture sent as one type that is really another. Chrome names a
  // download to agree with the type its server declares, so the browser's
  // own downloader would save it under the wrong extension whatever name it
  // was asked for. It is fetched here instead and saved as what it is.
  // Pictures only: a mislabelled video is not worth holding in memory for.
  const declared = S.MIME_EXT[probe.declared] ? probe.declared : '';
  if (/^image\//.test(probe.real) && declared && declared !== probe.real) {
    const got = await toOffscreen({ type: 'os:fetch', url, include: true });
    if (got && got.ok) {
      const res = await saveBlobUrl(got.url, S.nameForKind(filename, probe.real, ''), cfg);
      if (res.ok || res.cancelled) return res;
    } else {
      closeOffscreenIfIdle();
    }
  }
  expectName(url, filename, false).real = probe.real;
  try {
    const res = await startDownload({ url, filename, conflictAction: 'uniquify', saveAs: !!cfg.saveAs });
    if (!res.ok) return { ok: false, error: res.error, filename };
    const v = await verdict(res.id, !!cfg.saveAs);
    // By now Chrome has settled on where the file goes, which is not always
    // where it was asked to: a name already taken gets a number added.
    const landed = await findDownload(res.id);
    const finalName = S.landedName((wanted.get(url) || {}).finalName || filename, landed && landed.filename);
    if (!v.ok) {
      if (!v.cancelled) await discard(res.id);
      return { ok: false, error: v.error, cancelled: !!v.cancelled, filename: finalName };
    }
    // Still arriving: keep watching, so a late failure is reported too.
    if (v.running) {
      await remember(res.id, { tabId: sender.tab ? sender.tab.id : null, frameId: sender.frameId, url, filename: finalName });
    }
    return { ok: true, id: res.id, filename: finalName };
  } finally {
    wanted.delete(url);
  }
}

// A download that passed its first check can still die part-way. Tell the tab,
// which retries with the page's own credentials and reports the real outcome.
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || delta.state.current === 'in_progress') return;
  const info = await recall(delta.id);
  if (!info || delta.state.current !== 'interrupted') return;
  const err = (delta.error && delta.error.current) || '';
  if (err === 'USER_CANCELED' || info.tabId == null) return;
  const msg = { type: 'downloadFailed', url: info.url, filename: info.filename, error: WHY[err] || '' };
  const done = () => void chrome.runtime.lastError;
  if (info.frameId != null) chrome.tabs.sendMessage(info.tabId, msg, { frameId: info.frameId }, done);
  else chrome.tabs.sendMessage(info.tabId, msg, done);
});

// Candidates arrive best first, ending with the address the page itself
// loaded. The first one that turns out to be a real file wins.
async function handleGrab(msg, sender) {
  const cfg = await getCfg();
  const candidates = msg.candidates || [{ url: msg.url, tokens: msg.tokens }];
  const idx = await nextIndex();
  let last = { ok: false, error: 'there was nothing to download' };
  for (const c of candidates) {
    const filename = await buildFilename(c.tokens, cfg, idx);
    last = await tryDownload(c.url, filename, cfg, sender);
    if (last.ok || last.cancelled) return last;
  }
  return last;
}

/* ---------------------------------------------------- offscreen document */

// One hidden extension page does the work a service worker cannot: it can
// hold a blob URL, and it stays alive for a download that takes minutes.
let opening = null;

async function ensureOffscreen() {
  const url = chrome.runtime.getURL('offscreen.html');
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (existing.length) return;
  if (!opening) {
    opening = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Assemble streamed video and hold large files as blobs so they can be saved into the chosen folder.'
    }).finally(() => { opening = null; });
  }
  await opening;
}

async function toOffscreen(msg) {
  await ensureOffscreen();
  return new Promise((res) => {
    chrome.runtime.sendMessage(msg, (r) => {
      if (chrome.runtime.lastError) res({ ok: false, error: 'the worker page did not answer' });
      else res(r);
    });
  });
}

// Close the worker page once it holds nothing, so it does not sit in memory.
async function closeOffscreenIfIdle() {
  try {
    const url = chrome.runtime.getURL('offscreen.html');
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (!existing.length) return;
    const state = await new Promise((res) => chrome.runtime.sendMessage({ type: 'os:busy' }, (r) => { void chrome.runtime.lastError; res(r); }));
    if (state && !state.busy) await chrome.offscreen.closeDocument();
  } catch (_) {}
}

// Download a blob the worker page is holding, then let it go.
async function saveBlobUrl(url, filename, cfg) {
  expectName(url, filename, true);
  try {
    const res = await startDownload({ url, filename, conflictAction: 'uniquify', saveAs: !!cfg.saveAs });
    if (!res.ok) return { ok: false, error: res.error };
    const deadline = Date.now() + (cfg.saveAs ? 10 * 60000 : 5 * 60000);
    while (Date.now() < deadline) {
      const item = await findDownload(res.id);
      if (!item) return { ok: false, error: 'the download disappeared' };
      if (item.state === 'interrupted') {
        return { ok: false, cancelled: item.error === 'USER_CANCELED', error: WHY[item.error] || 'the browser would not save it' };
      }
      if (item.state === 'complete') return { ok: true, filename: S.landedName(filename, item.filename), id: res.id };
      await sleep(100);
    }
    return { ok: false, error: 'saving took too long' };
  } finally {
    wanted.delete(url);
    await toOffscreen({ type: 'os:revoke', url });
    closeOffscreenIfIdle();
  }
}

// Bytes a page pushed to the worker page in chunks: a canvas, a screenshot, a
// file the page fetched with its own credentials.
async function blobSave(msg) {
  const cfg = await getCfg();
  const filename = msg.filename
    ? String(msg.filename).split('/').map(S.sanitizeSegment).filter(Boolean).join('/')
    : await buildFilename(msg.tokens, cfg);
  const sealed = await toOffscreen({ type: 'os:seal', id: msg.id, mime: msg.mime });
  if (!sealed || !sealed.ok) return { ok: false, error: (sealed && sealed.error) || 'the file could not be assembled' };
  // Named for what the bytes are, where they are of a kind that can be told.
  return saveBlobUrl(sealed.url, sealed.real ? S.nameForKind(filename, sealed.real, '') : filename, cfg);
}

// Last resort for a file the browser's downloader and the page were both
// refused: fetch it from the worker page, which sends no page cookies, and
// save it. The bytes go to disk only; nothing is returned to the page.
async function proxyGrab(msg) {
  if (!/^https?:\/\//i.test(msg.url || '')) return { ok: false, error: 'not a web address' };
  const cfg = await getCfg();
  const got = await toOffscreen({ type: 'os:fetch', url: msg.url });
  if (!got || !got.ok) { closeOffscreenIfIdle(); return { ok: false, error: (got && got.error) || 'the site could not be reached' }; }
  const asked = String(msg.filename || 'download').split('/').map(S.sanitizeSegment).filter(Boolean).join('/');
  return saveBlobUrl(got.url, S.nameForKind(asked, got.real, got.mime), cfg);
}

/* ----------------------------------------------- streamed video (sniffer) */

// MSE video has no file URL - the playlist the player fetched is the only
// handle on it, so record those per tab. storage.session survives the service
// worker going idle, which it will long before the user hits the trigger.
const STREAMS_KEY = 'streams';
const MAX_STREAMS = 120;
const STREAM_TTL = 2 * 60 * 60 * 1000;
let streams = null;

const X_MEDIA_ID = /\/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)\//;

async function loadStreams() {
  if (!streams) {
    const s = await chrome.storage.session.get(STREAMS_KEY);
    streams = s[STREAMS_KEY] || { list: [] };
    if (!streams.tracks) streams.tracks = [];
  }
  return streams;
}

async function recordStream(d) {
  const s = await loadStreams();
  const cutoff = Date.now() - STREAM_TTL;
  // No reason to keep a record of what was watched hours ago.
  s.list = s.list.filter((e) => e.url !== d.url && e.ts > cutoff);
  s.list.push({
    url: d.url,
    id: (X_MEDIA_ID.exec(d.url) || [])[1] || '',
    tabId: d.tabId,
    playlist: /\.m3u8$/i.test(new URL(d.url).pathname),
    ts: Date.now()
  });
  if (s.list.length > MAX_STREAMS) s.list = s.list.slice(-MAX_STREAMS);
  await chrome.storage.session.set({ [STREAMS_KEY]: s });
}

// Some sites have no playlist at all: each track of a video is one whole
// file, which the player asks for a byte range at a time (see tracks.js).
// Every range request names the track, so one record per track is kept and
// its time refreshed. That happens many times a second while a video
// plays, so it is written to storage at most every couple of seconds.
const MAX_TRACKS = 400;
let tracksSavedAt = 0;

async function recordTrack(d) {
  const s = await loadStreams();
  const info = T.describe(d.url);
  const now = Date.now();
  let e = s.tracks.find((x) => x.key === info.key && x.tabId === d.tabId);
  const fresh = !e;
  if (fresh) {
    const cutoff = now - STREAM_TTL;
    s.tracks = s.tracks.filter((x) => x.ts > cutoff);
    e = Object.assign(info, { tabId: d.tabId });
    s.tracks.push(e);
    if (s.tracks.length > MAX_TRACKS) s.tracks = s.tracks.slice(-MAX_TRACKS);
  }
  // The newest address wins: its signature is the one least likely to have expired.
  e.url = info.url;
  e.ts = now;
  if (fresh || now - tracksSavedAt > 2000) {
    tracksSavedAt = now;
    await chrome.storage.session.set({ [STREAMS_KEY]: s });
  }
}

chrome.webRequest.onBeforeRequest.addListener((d) => {
  // Playlists and whole files only - never the thousands of segment requests.
  // Judged on the path: a page address that merely mentions a playlist in its
  // query string is not one, and neither is a navigation.
  if (d.type === 'main_frame' || d.type === 'sub_frame') return;
  let file = '';
  try { file = new URL(d.url).pathname; } catch (_) { return; }
  if (!/\.(m3u8|mp4)$/i.test(file)) return;
  // A request with no tab is the extension's own, from the worker page while
  // it rebuilds a stream. Only what pages ask for is evidence of a video.
  if (d.tabId < 0) return;
  if (T.isTrack(d.url)) { recordTrack(d).catch(() => {}); return; }
  // Anything else from the track hosts is not a video Snaffle can use.
  try { if (T.HOSTS.test(new URL(d.url).hostname)) return; } catch (_) { return; }
  recordStream(d).catch(() => {});
}, { urls: ['*://*/*.m3u8*', '*://video.twimg.com/*', '*://*.cdninstagram.com/*', '*://*.fbcdn.net/*'] });

// A player asks for a master playlist and then its variants, so several
// recorded playlists can be one video. Two belong together when one sits in
// the other's directory tree. Each group is represented by its shallowest
// playlist, which is the master.
function streamGroups(entries) {
  const dir = (u) => { try { const p = new URL(u); return p.origin + p.pathname.replace(/[^/]*$/, ''); } catch (_) { return u; } };
  const groups = [];
  for (const e of entries) {
    const d = dir(e.url);
    const g = groups.find((x) => d.startsWith(x.dir) || x.dir.startsWith(d));
    if (!g) { groups.push({ dir: d, url: e.url, ts: e.ts }); continue; }
    if (d.length < g.dir.length) { g.dir = d; g.url = e.url; }
    g.ts = Math.max(g.ts, e.ts);
  }
  return groups.sort((x, y) => x.ts - y.ts);
}

async function findStream(mediaId, tabId) {
  const s = await loadStreams();
  const inTab = s.list.filter((e) => e.tabId === tabId);

  // X repeats the same media id in the poster and in the video URL, so this is
  // an exact match even with a dozen videos in one timeline.
  if (mediaId) {
    const hits = (inTab.length ? inTab : s.list).filter((e) => e.id === mediaId);
    const group = streamGroups(hits.filter((e) => e.playlist)).pop();
    const best = group || hits[hits.length - 1];
    return best ? { url: best.url, exact: true, ts: best.ts } : { url: '' };
  }
  // No id to match on: the most recent stream this tab asked for. With more
  // than one stream on the page that is a guess, and the user is told so.
  const groups = streamGroups(inTab.filter((e) => e.playlist));
  const recent = groups[groups.length - 1];
  return recent ? { url: recent.url, guessed: true, streams: groups.length, ts: recent.ts } : { url: '' };
}

// The same question for a site that serves whole tracks: which of the
// tracks this tab has asked for belong to the video being pointed at.
async function findTracks(tabId, duration) {
  const s = await loadStreams();
  const cutoff = Date.now() - STREAM_TTL;
  const inTab = s.tracks.filter((e) => e.tabId === tabId && e.ts > cutoff);
  const found = T.pick(inTab, { duration });
  if (!found) return null;
  found.ts = inTab.reduce((n, e) => Math.max(n, e.ts), 0);
  return found;
}

/* ------------------------------------------------- streamed video (jobs) */

// Some CDNs only serve video to requests that carry the page's address. The
// worker page cannot set a Referer itself, so a session rule adds it to the
// extension's own requests to that site for the length of the job.
async function setReferer(playlistUrl, pageUrl) {
  try {
    const host = new URL(playlistUrl).hostname;
    const site = /^[\d.]+$/.test(host) || !host.includes('.') ? host : host.split('.').slice(-2).join('.');
    const id = 1 + (Date.now() % 1000000000);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id, priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: new URL(pageUrl).href }] },
        condition: { requestDomains: [site], initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'media', 'other'] }
      }]
    });
    return id;
  } catch (_) {
    return 0;
  }
}

const clearReferer = (id) => {
  if (id) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
};

async function grabStream(msg, sender) {
  if (!sender.tab) return { found: false };
  const tabId = sender.tab.id;
  const found = await findStream(msg.mediaId || '', tabId);
  const tracks = await findTracks(tabId, Number(msg.duration) || 0);
  // A playlist matched by id is certain. Otherwise whichever the tab asked
  // for more recently is what is playing in it now.
  if (tracks && !found.exact && (!found.url || tracks.ts >= (found.ts || 0))) return grabTracks(tracks, msg, sender);
  if (!found.url) return { found: false };

  const guess = found.guessed && found.streams > 1
    ? ' - best guess: this page loaded ' + found.streams + ' streams and none could be matched to this video'
    : '';

  // A whole file was served after all: the ordinary download path.
  if (/\.mp4(\?|$)/i.test(found.url)) {
    const tokens = Object.assign({}, msg.tokens, { ext: 'mp4' });
    const res = await handleGrab({ candidates: [{ url: found.url, tokens }] }, sender);
    return Object.assign({ found: true, direct: true, url: found.url, guess }, res);
  }

  const id = 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const ruleId = await setReferer(found.url, msg.pageUrl || sender.tab.url || found.url);
  const cfg = await getCfg();
  // Everything needed to finish the job travels with it, because this service
  // worker may have been stopped and restarted by the time it is done.
  const job = { id, url: found.url, tabId, stallSeconds: cfg.stallSeconds, meta: { tokens: msg.tokens, guess, ruleId, batch: msg.batch || null } };
  const ack = await toOffscreen({ type: 'os:stream', job });
  if (!ack || !ack.ok) { clearReferer(ruleId); return { found: true, started: false, error: 'the worker page did not start' }; }
  // Every frame, so Escape cancels from wherever keyboard focus happens to be.
  chrome.tabs.sendMessage(tabId, { type: 'streamStarted' }, () => void chrome.runtime.lastError);
  return { found: true, started: true, id };
}

// A video made of separate picture and sound files: the worker page fetches
// each whole and merges them into one MP4. When the tab has loaded more than
// one video the worker page is given them all, with what the page says of
// the one being pointed at, and settles which it is by reading the files.
async function grabTracks(tracks, msg, sender) {
  const tabId = sender.tab.id;
  const id = 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const ruleId = await setReferer(tracks.video, msg.pageUrl || sender.tab.url || tracks.video);
  const cfg = await getCfg();
  const job = {
    id, kind: 'tracks', video: tracks.video, audio: tracks.audio, choices: tracks.choices,
    want: { duration: Number(msg.duration) || 0, width: Number(msg.width) || 0, height: Number(msg.height) || 0 },
    stallSeconds: cfg.stallSeconds, tabId,
    meta: { tokens: msg.tokens, ruleId, batch: msg.batch || null }
  };
  const ack = await toOffscreen({ type: 'os:stream', job });
  if (!ack || !ack.ok) { clearReferer(ruleId); return { found: true, started: false, error: 'the worker page did not start' }; }
  chrome.tabs.sendMessage(tabId, { type: 'streamStarted' }, () => void chrome.runtime.lastError);
  return { found: true, started: true, id };
}

// What the user is told when the video saved may not be the one they meant.
function guessNote(msg, meta) {
  if (meta.guess) return meta.guess;      // a playlist: settled when the job began
  const n = msg.tied || msg.posts || 0;
  switch (msg.guess) {
    case 'tied': return ' - best guess: this page loaded ' + n + ' videos of exactly this length and nothing else told them apart';
    case 'unmatched': return ' - best guess: this page loaded ' + n + ' videos and none could be matched to this one';
    case 'untyped': return ' - best guess: the site did not say which of its files belong to this video';
    case 'length': return ' - check this is the right video: the one this page was seen loading runs a different length';
  }
  return '';
}

// Progress of a job, from the worker page.
function jobProgress(msg) {
  let text = 'Downloading video: ' + msg.pct + '%', kind = 'busy';
  if (msg.state === 'queued') text = 'Waiting for the videos ahead of this one...';
  if (msg.state === 'stalled') {
    // Said in so many words, so a bar that has stopped is never a mystery.
    text = 'Video download stalled at ' + msg.pct + '%. ' +
      (msg.attempt ? 'Trying again (' + msg.attempt + ' of ' + msg.of + ')...' : 'Waiting for the site...');
    kind = 'warn';
  }
  jobNews(msg.tabId, msg.batch, { id: msg.id, pct: msg.pct, state: msg.state || '', attempt: msg.attempt || 0, of: msg.of || 0 },
    () => toastTab(msg.tabId, text, kind, {
      id: msg.id, sticky: true, progress: msg.pct,
      actions: [{ label: 'Cancel', send: { type: 'cancelStreams', id: msg.id }, close: false }]
    }));
}

async function finishStream(msg) {
  const meta = msg.meta || {};
  const tabId = msg.tabId;
  clearReferer(meta.ruleId);
  const ended = () => {
    if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'streamEnded' }, () => void chrome.runtime.lastError);
    closeOffscreenIfIdle();
  };

  // Each verdict replaces the job's own progress toast, and is the one
  // message that must not be missed: it is delivered even to a page that is
  // reloading, and it stays up longer than a passing note.
  const conclude = (text, kind, outcome, actions) => {
    jobNews(tabId, meta.batch, Object.assign({ id: msg.id, done: true, text }, outcome),
      () => toastTab(tabId, text, kind, { id: msg.id, linger: true, actions: actions || [] }));
    ended();
  };

  if (msg.cancelled) { conclude('Cancelled.', 'warn', { cancelled: true }); return; }
  if (!msg.ok) {
    const why = String(msg.error || 'the stream could not be read');
    conclude(/^[A-Z]/.test(why) ? why : 'Could not save this video: ' + why, 'err', { ok: false, error: why });
    return;
  }

  const cfg = await getCfg();
  const tok = Object.assign({}, meta.tokens, {
    name: ((meta.tokens && meta.tokens.name) || 'video') + (msg.height ? '-' + msg.height + 'p' : ''),
    ext: msg.ext || 'mp4'
  });
  const filename = await buildFilename(tok, cfg);
  const res = await saveBlobUrl(msg.url, filename, cfg);
  if (!res.ok) {
    if (res.cancelled) conclude('Cancelled.', 'warn', { cancelled: true });
    else conclude('Could not save this video: ' + res.error, 'err', { ok: false, error: res.error });
    return;
  }

  const notes =
    (msg.silent ? ' - no sound: the audio track could not be included' : '') +
    (msg.joined ? ' - saved as joined segments, so some players may show the wrong length' : '') +
    guessNote(msg, meta);
  conclude('Saved ' + res.filename + ' (' + S.sizeText(msg.size) + ')' + notes, notes ? 'warn' : 'ok',
    { ok: true, filename: res.filename, note: notes, downloadId: res.id }, showAction(res.id));
}

/* ------------------------------------------------- screenshots and bulk ops */

// captureVisibleTab shoots whichever tab is in front of the window, not the
// tab that asked. If the user has switched away, say so instead of handing
// back a picture of some other page. It is also quota-limited to a couple of
// calls per second, and that error is retryable.
async function captureViewport(sender) {
  if (!sender.tab) return { ok: false, error: 'no tab' };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const tab = await chrome.tabs.get(sender.tab.id);
      if (!tab.active) return { ok: false, inactive: true };
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      // Switching tabs while the shot was being taken would also be wrong.
      const still = await chrome.tabs.get(sender.tab.id);
      if (!still.active) return { ok: false, inactive: true };
      if (dataUrl) return { ok: true, dataUrl };
    } catch (e) {
      const m = String((e && e.message) || e);
      if (!/exceed|quota|rate/i.test(m) || attempt === 4) return { ok: false, error: m };
      await sleep(600);
    }
  }
  return { ok: false, error: 'the capture did not return an image' };
}

// The page a screenshot is shown on before it is saved. It is opened behind
// the current tab and brings itself forward once it has the image. The capture
// script is told to start sending only when the page says it is listening.
const resultWaiters = new Map();

async function openResult(sender) {
  const id = 'shot-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const ready = new Promise((res) => {
    resultWaiters.set(id, res);
    setTimeout(() => { if (resultWaiters.delete(id)) res(false); }, 10000);
  });
  try {
    await chrome.tabs.create({
      url: chrome.runtime.getURL('result.html?id=' + id),
      active: false,
      index: sender.tab ? sender.tab.index + 1 : undefined,
      openerTabId: sender.tab ? sender.tab.id : undefined
    });
  } catch (_) {
    resultWaiters.delete(id);
    return { ok: false };
  }
  return { ok: await ready, id };
}

// Media lives in every frame, but tabs.sendMessage only hands back one reply.
// Each frame pushes its own list instead, and we gather them for a moment.
const mediaBuckets = new Map();

async function collectMedia(sender) {
  if (!sender.tab) return { ok: false, items: [] };
  const token = Date.now() + ':' + sender.tab.id;
  mediaBuckets.set(token, []);
  try {
    chrome.tabs.sendMessage(sender.tab.id, { type: 'collectMediaFrame', token }, () => void chrome.runtime.lastError);
    await sleep(700);
    const seen = new Set();
    const items = [];
    for (const it of mediaBuckets.get(token) || []) {
      if (!it || !it.url || seen.has(it.url)) continue;
      seen.add(it.url);
      items.push(it);
    }
    return { ok: true, items };
  } finally {
    mediaBuckets.delete(token);
  }
}

/* ----------------------------------------------------- injecting scripts */

const CORE = ['shared.js', 'content.js'];

// Put the content script into a tab that does not have a working one: a tab
// opened before the extension was installed, or one left with a dead copy by
// an update. A tab that already has a live copy ignores this.
async function injectCore(tabId) {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: CORE });
}

async function injectEverywhere() {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.id == null || t.discarded) continue;
    injectCore(t.id).catch(() => {});   // chrome:// pages and the like refuse
  }
}

// The screenshot and media-list code is only loaded into a tab when asked
// for, rather than into every frame of every page.
async function runFeature(name, tabId) {
  if (name !== 'capture' && name !== 'gallery') return { ok: false, error: 'unknown feature' };
  if (tabId == null) return { ok: false, error: 'no tab' };
  try {
    await injectCore(tabId);
    await chrome.scripting.executeScript({
      target: name === 'gallery' ? { tabId, allFrames: true } : { tabId, frameIds: [0] },
      files: name === 'capture' ? ['pdf.js', 'capture.js'] : [name + '.js']
    });
  } catch (_) {
    return { ok: false, error: 'Snaffle cannot run on this page.' };
  }
  await new Promise((res) => chrome.tabs.sendMessage(tabId, { type: name + 'Now' }, { frameId: 0 }, () => { void chrome.runtime.lastError; res(); }));
  return { ok: true };
}

/* ------------------------------------------------- keeping sites active */

// The sites on the user's list get one more script, in the page's own world
// and ahead of the page's scripts (active.js). Chrome holds the registration
// and keeps it across restarts; this brings it into line with the settings.
const KEEP_ID = 'keep-active';

async function applyKeepActive() {
  const cfg = await getCfg();
  const matches = cfg.enabled ? S.keepPatterns(cfg.keepActive) : [];
  const have = await chrome.scripting.getRegisteredContentScripts({ ids: [KEEP_ID] });
  if (!matches.length) {
    if (have.length) await chrome.scripting.unregisterContentScripts({ ids: [KEEP_ID] });
    return;
  }
  const script = {
    id: KEEP_ID, js: ['active.js'], matches,
    runAt: 'document_start', world: 'MAIN', allFrames: true, matchOriginAsFallback: true
  };
  if (have.length) await chrome.scripting.updateContentScripts([script]);
  else await chrome.scripting.registerContentScripts([script]);
}

// One change at a time, in the order they were asked for.
let keepChain = Promise.resolve();
function syncKeepActive() {
  keepChain = keepChain.then(applyKeepActive).catch((e) => console.warn('Snaffle: could not set which sites are kept active', e));
  return keepChain;
}

// The site a tab is showing, and whether it is on the list.
async function keepState(tabId) {
  let url = '';
  try { url = (await chrome.tabs.get(tabId)).url || ''; } catch (_) {}
  const host = /^https?:/i.test(url) ? S.cleanHost(url) : '';
  if (!host) return { ok: false };
  const cfg = await getCfg();
  const entry = S.hostKept(cfg.keepActive, host);
  return { ok: true, host, on: !!entry, entry, enabled: !!cfg.enabled };
}

// The popup's switch: put the tab's site on the list, or take off whichever
// entry covers it. Turning it on also starts it in the page as it stands;
// a page already running may have listeners that hear before ours does, so
// it is only certain from the next load.
async function keepSet(tabId, on) {
  const was = await keepState(tabId);
  if (!was.ok) return was;
  const cfg = await getCfg();
  const list = S.keepList(cfg.keepActive);
  const next = on
    ? (was.on ? list : list.concat(was.host))
    : list.filter((h) => h !== was.entry);
  await chrome.storage.sync.set({ cfg: S.toStore(Object.assign({}, cfg, { keepActive: next })) });
  await syncKeepActive();
  if (on && cfg.enabled) {
    try {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['active.js'], world: 'MAIN', injectImmediately: true });
    } catch (_) {}
  }
  return keepState(tabId);
}

/* -------------------------------------------------------------- messages */

const fromWorkerPage = (sender) => !sender.tab && sender.id === chrome.runtime.id;

// One of the extension's own pages (the popup, the options page), as opposed
// to a content script speaking from inside a web page.
const fromOwnPage = (sender) => sender.id === chrome.runtime.id &&
  String(sender.url || '').startsWith(chrome.runtime.getURL(''));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  // The popup names the tab it wants acted on. A content script cannot: it
  // only ever speaks for the tab it is in.
  const tabId = fromOwnPage(sender) && msg.tabId != null ? msg.tabId : (sender.tab ? sender.tab.id : null);

  switch (msg.type) {
    case 'grab': handleGrab(msg, sender).then(sendResponse); return true;
    case 'grabStream': grabStream(msg, sender).then(sendResponse); return true;
    case 'blobOpen': ensureOffscreen().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false })); return true;
    case 'blobSave': blobSave(msg).then(sendResponse); return true;
    case 'proxyGrab': proxyGrab(msg).then(sendResponse); return true;
    case 'captureViewport': captureViewport(sender).then(sendResponse); return true;
    case 'openResult': openResult(sender).then(sendResponse); return true;
    case 'resultReady': {
      const waiting = resultWaiters.get(msg.id);
      if (waiting) { resultWaiters.delete(msg.id); waiting(true); }
      sendResponse({ ok: true });
      return false;
    }
    // One of our own pages is about to download a file it made itself (the
    // screenshot page). It says what the file should be called, because the
    // naming listener lives here and would otherwise have nothing to suggest.
    case 'expectName':
      if (fromOwnPage(sender) && /^blob:chrome-extension:/.test(msg.url || '') && msg.filename) {
        const clean = String(msg.filename).split('/').map(S.sanitizeSegment).filter(Boolean).join('/');
        expectName(msg.url, clean, true);
        // The page says when it is done; this is for one that closed first.
        setTimeout(() => wanted.delete(msg.url), 10 * 60 * 1000);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    case 'forgetName':
      if (fromOwnPage(sender)) wanted.delete(msg.url);
      sendResponse({ ok: true });
      return false;
    case 'collectMedia': collectMedia(sender).then(sendResponse); return true;
    case 'feature': runFeature(msg.name, tabId).then(sendResponse); return true;
    case 'canRun':
      // Asked by the popup: is this a page Snaffle can work on? Finding out
      // also loads it into a tab that was open before it was installed.
      if (tabId == null) { sendResponse({ ok: false }); return false; }
      injectCore(tabId).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    case 'look':
      // How see-through a picture is, for one lying over another. Asked at
      // the moment of a save, never while the pointer merely moves.
      if (!/^(https?|data):/i.test(msg.url || '')) { sendResponse({ ok: false }); return false; }
      toOffscreen({ type: 'os:look', url: msg.url }).then((r) => { closeOffscreenIfIdle(); sendResponse(r || { ok: false }); });
      return true;
    case 'keepState':
    case 'keepSet':
      // Only the extension's own pages may read or change the list.
      if (!fromOwnPage(sender) || tabId == null) { sendResponse({ ok: false }); return false; }
      (msg.type === 'keepSet' ? keepSet(tabId, !!msg.on) : keepState(tabId))
        .then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    case 'buildName':
      buildFilename(msg.tokens).then((f) => sendResponse({ ok: true, filename: f.split('/').pop(), path: f }));
      return true;

    case 'toastsLost':
      // A page that was showing the outcome of a job is going away (it is
      // being reloaded, or the tab is moving on). The message goes to
      // whatever the tab shows next. If the tab was closed there is no next,
      // and the message, which was on show when it went, is not passed on
      // to some other tab.
      if (sender.tab && sender.frameId === 0) {
        for (const t of (msg.toasts || []).slice(0, 6)) {
          toastTab(sender.tab.id, String(t.text || ''), t.kind, Object.assign({}, t.opts, { sticky: false, linger: true }), true);
        }
      }
      sendResponse({ ok: true });
      return false;

    case 'cancelStreams':
      // One job when its toast's Cancel is pressed; all of the tab's on Escape.
      if (sender.tab) toOffscreen({ type: 'os:cancel', tabId: sender.tab.id, id: msg.id || null });
      sendResponse({ ok: true });
      return false;

    case 'showDownload':
      try { chrome.downloads.show(msg.id); } catch (_) {}
      sendResponse({ ok: true });
      return false;

    case 'mediaFound': {
      const bucket = mediaBuckets.get(msg.token);
      if (bucket) bucket.push.apply(bucket, msg.items || []);
      sendResponse({ ok: true });
      return false;
    }
    case 'relayTop':
      if (sender.tab) {
        chrome.tabs.sendMessage(sender.tab.id, { type: msg.action, text: msg.text, kind: msg.kind, opts: msg.opts }, { frameId: 0 },
          () => void chrome.runtime.lastError);
      }
      sendResponse({ ok: true });
      return false;

    case 'relayGrab':
      // Every frame hears this; only the one the pointer is in answers.
      if (!sender.tab) { sendResponse({ handled: false }); return false; }
      chrome.tabs.sendMessage(sender.tab.id, { type: 'grabNow', what: msg.what || '' }, (r) => {
        void chrome.runtime.lastError;
        sendResponse({ handled: !!(r && r.handled) });
      });
      return true;

    // From the worker page. A tab cannot forge these: its messages carry a tab.
    case 'os:progress':
      if (fromWorkerPage(sender)) jobProgress(msg);
      return false;
    case 'os:done':
      if (fromWorkerPage(sender)) finishStream(msg);
      return false;
  }
  return false;
});

/* ---------------------------------------------------------- context menu */

async function buildMenus() {
  await chrome.contextMenus.removeAll();
  const cfg = await getCfg();
  if (!cfg.contextMenu) return;
  chrome.contextMenus.create({
    id: 'snaffle-save',
    title: 'Save with Snaffle',
    contexts: ['image', 'video', 'audio']
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'snaffle-save') return;
  const url = info.srcUrl;
  if (!url) return;

  let name = 'media', ext = '';
  try {
    const p = new URL(url);
    const seg = decodeURIComponent(p.pathname.split('/').filter(Boolean).pop() || '');
    const dot = seg.lastIndexOf('.');
    if (dot > 0) { name = seg.slice(0, dot); ext = seg.slice(dot + 1); } else if (seg) { name = seg; }
  } catch (_) {}
  ext = ext.split(/[?#]/)[0].toLowerCase();
  if (!/^[a-z0-9]{1,5}$/.test(ext)) ext = info.mediaType === 'video' ? 'mp4' : 'jpg';

  let host = '';
  try { host = new URL(info.pageUrl || (tab && tab.url) || url).hostname.replace(/^www\./, ''); } catch (_) {}

  const res = await handleGrab({
    url,
    tokens: { name, ext, host, title: (tab && tab.title) || '', alt: '', kind: info.mediaType || 'image' }
  }, { tab, frameId: info.frameId });

  if (tab && tab.id != null && !res.cancelled) {
    toastTab(tab.id, res.ok ? 'Saved ' + res.filename : 'Could not save this: ' + res.error, res.ok ? 'ok' : 'err',
      { actions: res.ok ? showAction(res.id) : [] });
  }
});

/* -------------------------------------------------------------- lifecycle */

chrome.runtime.onInstalled.addListener(async () => {
  // Early versions wrote every default into storage. Keep only what the user
  // actually changed, so defaults can move on without them.
  const s = await chrome.storage.sync.get('cfg');
  if (s.cfg && s.cfg.v !== S.CFG_VERSION) await chrome.storage.sync.set({ cfg: S.toStore(s.cfg) });
  buildMenus();
  syncKeepActive();
  // Tabs that were already open have no content script, or a dead one.
  injectEverywhere();
});

chrome.runtime.onStartup.addListener(() => { buildMenus(); syncKeepActive(); });

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'sync' && ch.cfg) { buildMenus(); syncKeepActive(); }
});
