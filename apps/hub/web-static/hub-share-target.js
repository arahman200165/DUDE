/*
 * The PWA share target of the Hub build (32-SS3, Milestone 900, PD-184, PD-187). Loaded by hub-worker.js with importScripts (it attaches `DudeDevToolsHubShareTarget` to the worker global) and by the specs
 * (`server/hub-share-target.spec.ts` and the web app's capture-queue specs evaluate this file and call it with a fake IndexedDB). No DOM, no Angular, no network.
 *
 * The Hub manifest (`manifest.hub.webmanifest`) declares a POST multipart `share_target` whose action is /savesphere/share-target. The browser sends the shared title, text, link and files there as a
 * form post; the worker answers it itself and the request NEVER reaches the network and is never forwarded anywhere. What it does:
 *
 *   1. parse the form entirely in the worker, with hostile-input rules (size and count caps, only strings in the text fields, control and bidirectional characters removed, a link only if it is http or https);
 *   2. write one capture into the capture queue's database (`dude-devtools:v1:savesphere-capture`, the same schema and the same encryption as the page's queue: the per-browser non-extractable AES-GCM key lives in
 *      that database, so the worker can hold it too; a record is written encrypted, never in the clear, with no owner yet: the page claims it for the signed-in owner);
 *   3. answer 303 to /savesphere/capture?shared=<key> (or ?share-error=<code> when nothing could be kept), so the page opens, takes the queue over and uploads when it can.
 *
 * It writes no cache and no other database. The page's queue (apps/web core/savesphere/savesphere-capture-queue-store.ts) reads exactly this record shape; a web spec writes through this file and reads
 * through the queue to keep the two in step.
 */
(function (root) {
  'use strict';

  var DB_NAME = 'dude-devtools:v1:savesphere-capture';
  var DB_VERSION = 1;
  var SHARE_PATH = '/savesphere/share-target';
  var CAPTURE_PATH = '/savesphere/capture';
  var KEY_ID = 'queue';
  var CHANNEL = 'share-pwa';
  var MIB = 1024 * 1024;
  /** Mirrors CAPTURE_LIMITS in the web app (text 256 KiB, title 300, url 8192, 50 files) and adds the queue's own byte caps. */
  var LIMITS = { text: 256 * 1024, title: 300, url: 8192, files: 50, fileBytes: 100 * MIB, totalBytes: 100 * MIB, entries: 200, name: 255 };
  /** What a form post may add beyond the files: a request whose declared length is above this is refused without reading it. */
  var BODY_OVERHEAD = MIB;
  var CODES = ['empty', 'too-large', 'too-many', 'invalid', 'unreadable', 'storage', 'failed'];

  /** The one request this file answers: a same-origin POST to the share-target path. */
  function isShareTargetRequest(request, origin) {
    if (!request || request.method !== 'POST') return false;
    var url;
    try { url = new URL(request.url); } catch (e) { return false; }
    return url.origin === origin && url.pathname === SHARE_PATH;
  }

  /** Same cleaning as the page's `cleanCaptureText`: line breaks to \n, control characters (except tab and newline) and bidirectional overrides removed. */
  function cleanText(raw) {
    return String(raw).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‪-‮⁦-⁩]/g, '');
  }

  /** The link rule of the page's `safeExternalUrl`: http or https, no userinfo, within the length cap, no whitespace. */
  function safeLink(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > LIMITS.url || /\s/.test(raw)) return null;
    try {
      var url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (url.username !== '' || url.password !== '') return null;
      return raw;
    } catch (e) { return null; }
  }

  function cleanFileName(raw, fallback) {
    var name = cleanText(typeof raw === 'string' ? raw : '').replace(/[\\/]+/g, '_').replace(/\s+/g, ' ').trim();
    if (name.length > LIMITS.name) name = name.slice(0, LIMITS.name);
    return name === '' || name === '.' || name === '..' ? fallback : name;
  }

  function cleanMime(raw) {
    var mime = String(raw || '').toLowerCase().split(';')[0].trim();
    return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(mime) ? mime : 'application/octet-stream';
  }

  function isFileLike(value) {
    return value !== null && typeof value === 'object' && typeof value.size === 'number' && typeof value.arrayBuffer === 'function';
  }

  /**
   * Turns the form's entries into one share, or a refusal code. `entries` is an array of [name, value] (a FormData iterates to exactly that). Only the fields `title`, `text`, `url` and `files` are read; any
   * other field is ignored. A text field that arrives as a file, an empty share, too many files or bytes and too long a text are refused; nothing is cut (a silent cut would lose content).
   */
  function parseShare(entries) {
    if (entries.length > LIMITS.entries) return { ok: false, code: 'invalid' };
    var title = ''; var text = ''; var link = ''; var files = [];
    for (var i = 0; i < entries.length; i += 1) {
      var name = entries[i][0]; var value = entries[i][1];
      if (name === 'files') {
        if (!isFileLike(value)) return { ok: false, code: 'invalid' };
        if (value.size > 0) files.push(value);
      } else if (name === 'title' || name === 'text' || name === 'url') {
        if (typeof value !== 'string') return { ok: false, code: 'invalid' };
        if (name === 'title' && title === '') title = value;
        else if (name === 'text' && text === '') text = value;
        else if (name === 'url' && link === '') link = value;
      }
    }
    if (files.length > LIMITS.files) return { ok: false, code: 'too-many' };
    var total = 0;
    for (var f = 0; f < files.length; f += 1) {
      if (files[f].size > LIMITS.fileBytes) return { ok: false, code: 'too-large' };
      total += files[f].size;
    }
    if (total > LIMITS.totalBytes) return { ok: false, code: 'too-large' };

    title = cleanText(title).replace(/\s+/g, ' ').trim();
    if (title.length > LIMITS.title) title = title.slice(0, LIMITS.title); // a title is only a label: it is cut, like the page's
    text = cleanText(text).trim();
    link = cleanText(link).trim();
    if (text.length > LIMITS.text) return { ok: false, code: 'too-large' };
    var url = safeLink(link);
    if (url === null && text !== '') {
      // Android apps put the link in the text field: a text that is one link is the link, and a text that ENDS in a link keeps what came before it.
      var tokens = text.split(/\s+/);
      var last = tokens[tokens.length - 1];
      if (safeLink(last) !== null) {
        url = last;
        text = text.slice(0, text.length - last.length).trim();
      }
    }
    if (url === null && text === '' && files.length === 0) return { ok: false, code: 'empty' };
    return { ok: true, share: { title: title, text: text, url: url, files: files } };
  }

  /** A UUIDv7 (RFC 9562), the same layout as the page's `newIdempotencyKey`. */
  function uuidv7(now, random) {
    var bytes = new Uint8Array(16);
    random(bytes);
    var stamp = Math.max(0, Math.floor(now));
    for (var i = 5; i >= 0; i -= 1) { bytes[i] = stamp % 256; stamp = Math.floor(stamp / 256); }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = '';
    for (var j = 0; j < 16; j += 1) hex += (bytes[j] < 16 ? '0' : '') + bytes[j].toString(16);
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function request(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function done(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
  }

  /** The capture database with the schema the page's queue uses (version 1): keys (the AES key), captures (metadata plus the encrypted payload) and files (encrypted bytes). */
  function openCaptureDb(factory) {
    return new Promise(function (resolve, reject) {
      var req = factory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('captures')) db.createObjectStore('captures', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: ['key', 'index'] });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  /** The per-browser, non-extractable AES-GCM key kept in the database. Created if absent in a transaction that re-checks, so the page and the worker never end up with two. */
  async function getOrCreateKey(db, subtle) {
    var existing = await request(db.transaction('keys', 'readonly').objectStore('keys').get(KEY_ID));
    if (existing && existing.key) return existing.key;
    var generated = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    var tx = db.transaction('keys', 'readwrite');
    var store = tx.objectStore('keys');
    var current = await request(store.get(KEY_ID));
    if (current && current.key) { await done(tx); return current.key; }
    store.put({ id: KEY_ID, key: generated, createdAt: Date.now() });
    await done(tx);
    return generated;
  }

  async function seal(subtle, key, bytes, aad, random) {
    var iv = new Uint8Array(12);
    random(iv);
    var sealed = await subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: new TextEncoder().encode(aad) }, key, bytes);
    return { iv: iv, data: sealed };
  }

  /** Writes one share into the queue, encrypted. Resolves with its key; rejects with the storage error (a quota error is told apart by the caller). */
  async function storeShare(share, deps) {
    var d = deps || {};
    var factory = d.indexedDB || root.indexedDB;
    var subtle = (d.crypto || root.crypto).subtle;
    var random = d.getRandomValues || function (array) { (d.crypto || root.crypto).getRandomValues(array); };
    var now = (d.now || Date.now)();
    var key = uuidv7(now, random);
    var db = await openCaptureDb(factory);
    try {
      var aesKey = await getOrCreateKey(db, subtle);
      var encoder = new TextEncoder();
      var meta = [];
      var sealedFiles = [];
      var bytes = 0;
      for (var i = 0; i < share.files.length; i += 1) {
        var file = share.files[i];
        var buffer = await file.arrayBuffer();
        bytes += buffer.byteLength;
        meta.push({ name: cleanFileName(file.name, 'shared-file-' + (i + 1)), type: cleanMime(file.type), size: buffer.byteLength, lastModified: typeof file.lastModified === 'number' ? file.lastModified : now });
        var sealedFile = await seal(subtle, aesKey, buffer, 'capture:' + key + ':file:' + i, random);
        sealedFiles.push({ key: key, index: i, iv: sealedFile.iv, data: sealedFile.data });
      }
      var draft = { idempotencyKey: key, channel: CHANNEL, clientAt: new Date(now).toISOString() };
      if (share.title !== '') draft.title = share.title;
      if (share.text !== '') draft.text = share.text;
      if (share.url !== null) draft.url = share.url;
      var payload = { v: 1, draft: draft, files: meta, uploads: meta.map(function () { return null; }) };
      var sealedPayload = await seal(subtle, aesKey, encoder.encode(JSON.stringify(payload)), 'capture:' + key + ':payload', random);
      var record = {
        key: key, v: 1, channel: CHANNEL, state: 'locally-saved', owner: null, createdAt: now, updatedAt: now,
        attempts: 0, nextAttemptAt: null, failure: null, fileCount: meta.length, bytes: bytes, iv: sealedPayload.iv, data: sealedPayload.data,
      };
      var tx = db.transaction(['captures', 'files'], 'readwrite');
      tx.objectStore('captures').put(record);
      for (var s = 0; s < sealedFiles.length; s += 1) tx.objectStore('files').put(sealedFiles[s]);
      await done(tx);
      return key;
    } finally {
      db.close();
    }
  }

  function codeOf(error) {
    var name = error && error.name;
    if (name === 'QuotaExceededError') return 'storage';
    if (name === 'TypeError') return 'unreadable';
    return 'failed';
  }

  /** `/savesphere/capture?shared=<key>` for a kept share, `?share-error=<code>` for a refused one (a closed set the page words; nothing the sender wrote is in the address). */
  function redirectPath(outcome) {
    if (outcome.ok) return CAPTURE_PATH + '?shared=' + encodeURIComponent(outcome.key);
    return CAPTURE_PATH + '?share-error=' + (CODES.indexOf(outcome.code) === -1 ? 'failed' : outcome.code);
  }

  /**
   * Answers a share-target POST. Never rejects, never touches the network and never forwards the body: every outcome, including a failure, is a 303 to the capture page.
   * `deps` is injectable for specs: `indexedDB`, `crypto`, `getRandomValues`, `now`.
   */
  async function receiveShare(req, deps) {
    var outcome;
    try {
      var declared = Number(req.headers && req.headers.get && req.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > LIMITS.totalBytes + BODY_OVERHEAD) {
        outcome = { ok: false, code: 'too-large' };
      } else {
        var form = await req.formData();
        var entries = [];
        form.forEach(function (value, name) { entries.push([name, value]); });
        var parsed = parseShare(entries);
        outcome = parsed.ok ? { ok: true, key: await storeShare(parsed.share, deps) } : parsed;
      }
    } catch (error) {
      outcome = { ok: false, code: codeOf(error) };
    }
    var origin;
    try { origin = new URL(req.url).origin; } catch (e) { origin = (root.location && root.location.origin) || ''; }
    return Response.redirect(origin + redirectPath(outcome), 303);
  }

  root.DudeDevToolsHubShareTarget = {
    DB_NAME: DB_NAME, DB_VERSION: DB_VERSION, SHARE_PATH: SHARE_PATH, CAPTURE_PATH: CAPTURE_PATH, CHANNEL: CHANNEL, LIMITS: LIMITS, CODES: CODES,
    isShareTargetRequest: isShareTargetRequest, parseShare: parseShare, uuidv7: uuidv7, storeShare: storeShare, receiveShare: receiveShare, redirectPath: redirectPath,
  };
})(typeof self !== 'undefined' ? self : globalThis);
