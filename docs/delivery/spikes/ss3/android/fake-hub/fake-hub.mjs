// SPIKE ONLY (32-SS3 part B). A protocol-faithful FAKE Hub for the Android upload proofs. It is not the real Hub.
//
// Real contracts mirrored (packages/contracts/src/hub):
//   GET  /api/v1/hello                      hello.schema.ts            (only the fields the Android worker reads)
//   POST /api/v1/auth/device/challenge      devices.schema.ts          { deviceId } -> { nonce, expiresAt }, 60 s, single use
//   POST /api/v1/auth/device/token          devices.schema.ts          Ed25519 over `dude-device-auth:v1|<hubInstanceId>|<nonce>|<deviceId>` -> ddt_ token (15 min)
//   POST /api/v1/uploads                    uploads.schema.ts          create (size, sha256, chunkSize negotiated 1..32 MiB, default 8 MiB)
//   GET  /api/v1/uploads/:id                uploads.schema.ts          status with `received` ranges
//   PUT  /api/v1/uploads/:id/chunks/:index  uploads.schema.ts          raw octet-stream, Content-Length required (411 otherwise), x-chunk-sha256 verified, idempotent by index
//   POST /api/v1/uploads/:id/complete       uploads.schema.ts          assembles in order, verifies size and declared sha256
// NOT in the real Hub yet (PD-184), mirrored from the plan text:
//   POST /api/v1/savesphere/captures        idempotency key -> capture_receipts; a replay returns the first answer (200, duplicate:true)
//   device principal on /api/v1/uploads/*   today a device token is 403 there; PD-184 widens UploadPrincipal to owner | device | ingest and the device needs the `savesphere` category
//
// Admin (plain HTTP on 127.0.0.1 only):  POST /_admin/device {deviceId,publicKey,hubInstanceId}, POST /_admin/fault {...}, GET /_admin/stats, POST /_admin/reset
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const PORT = Number(arg('port', '8443'));
const ALT_PORT = Number(arg('alt-port', '8444'));
const ADMIN_PORT = Number(arg('admin-port', '8099'));
const DATA = path.resolve(arg('data', './fake-hub-data'));
const cert = (name) => ({ key: fs.readFileSync(arg(`${name}-key`)), cert: fs.readFileSync(arg(`${name}-cert`)) });
fs.mkdirSync(DATA, { recursive: true });

const MIB = 1024 * 1024;
const state = {
  devices: new Map(),          // deviceId -> { publicKey (KeyObject), hubInstanceId }
  challenges: new Map(),       // nonce -> { deviceId, expires }
  tokens: new Map(),           // token -> { deviceId, expires }
  uploads: new Map(),          // id -> session
  receipts: new Map(),         // idempotency key -> { itemId }
  items: [],                   // created items
  stats: { requests: 0, byRoute: {}, chunkPuts: 0, chunkDuplicates: 0, capturePosts: 0, captureReplays: 0, auth401: 0, tokensIssued: 0, tlsClientErrors: 0, altRequests: 0, unauthenticatedChunkPuts: 0 },
  fault: { delayPerChunkMs: 0, dropOnChunkIndex: null, dropAfterBytes: 0, rejectCaptureWith: null },
  log: [],
};
const hubInstanceIdOf = (deviceId) => state.devices.get(deviceId)?.hubInstanceId ?? defaultHub;
let defaultHub = arg('hub-instance-id', '11111111-2222-4333-8444-555555555555');

const b64u = (b) => Buffer.from(b).toString('base64url');
const note = (line) => { state.log.push(`${new Date().toISOString()} ${line}`); if (state.log.length > 2000) state.log.shift(); };
const json = (res, status, body, extra = {}) => { const text = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text), ...extra }); res.end(text); };
const envelope = (code, message) => ({ error: { code, message } });
const readJson = (req, limit = 64 * 1024) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
  req.on('error', reject);
});

function principal(req) {
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer (ddt_[A-Za-z0-9_-]{43})$/.exec(h) : null;
  const t = m && state.tokens.get(m[1]);
  return t && t.expires > Date.now() ? t : null;
}

const sessionView = (u) => {
  const have = [...u.chunks.keys()].sort((a, b) => a - b);
  const ranges = [];
  for (const i of have) { const last = ranges[ranges.length - 1]; if (last && last[1] === i - 1) last[1] = i; else ranges.push([i, i]); }
  const done = u.state === 'complete';
  return { uploadId: u.id, state: u.state, size: u.size, sha256: u.sha256 ?? null, chunkSize: u.chunkSize, chunkCount: u.chunkCount, received: done ? [] : ranges,
    receivedChunks: u.chunks.size, receivedBytes: [...u.chunks.values()].reduce((a, c) => a + c.size, 0), createdAt: u.createdAt, expiresAt: u.expiresAt, mime: u.mime ?? null, name: u.name ?? null,
    blob: done ? { sha256: u.blobSha, size: u.size, blobRef: `upload:${u.id}` } : null, failure: u.failure ?? null };
};

async function handle(req, res, alt) {
  state.stats.requests++;
  if (alt) state.stats.altRequests++;
  const url = new URL(req.url, 'https://x');
  const route = `${req.method} ${url.pathname.replace(/\/uploads\/[^/]+/, '/uploads/:id').replace(/\/chunks\/\d+/, '/chunks/:i')}`;
  state.stats.byRoute[route] = (state.stats.byRoute[route] ?? 0) + 1;
  const authed = principal(req);
  note(`${route} auth=${req.headers.authorization ? (authed ? 'valid' : 'invalid') : 'none'} alt=${alt}`);
  try {
    if (route === 'GET /api/v1/hello') {
      return json(res, 200, { service: 'dude-hub', protocolVersion: 3, minClientProtocol: 1, hubVersion: 'fake-spike', hubInstanceId: defaultHub, environmentId: '66666666-7777-4888-8999-aaaaaaaaaaaa', bootstrapped: true, syncCategoryFiltering: true, authorityEpoch: 1, authorityState: 'active', tls: { spkiSha256: 'x'.repeat(43), nextSpkiSha256: null } });
    }
    if (route === 'POST /api/v1/auth/device/challenge') {
      const body = await readJson(req);
      if (!state.devices.has(body.deviceId)) { state.stats.auth401++; return json(res, 401, envelope('unauthorized', 'Unknown device.')); }
      const nonce = b64u(crypto.randomBytes(32));
      state.challenges.set(nonce, { deviceId: body.deviceId, expires: Date.now() + 60_000 });
      return json(res, 200, { nonce, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }
    if (route === 'POST /api/v1/auth/device/token') {
      const body = await readJson(req);
      const ch = state.challenges.get(body.nonce); state.challenges.delete(body.nonce);
      const device = state.devices.get(body.deviceId);
      const message = `dude-device-auth:v1|${device?.hubInstanceId ?? defaultHub}|${body.nonce}|${body.deviceId}`;
      const ok = ch && device && ch.deviceId === body.deviceId && ch.expires > Date.now() && crypto.verify(null, Buffer.from(message, 'utf8'), device.publicKey, Buffer.from(String(body.signature), 'base64url'));
      if (!ok) { state.stats.auth401++; return json(res, 401, envelope('unauthorized', 'The device proof was refused.')); }
      const token = `ddt_${b64u(crypto.randomBytes(32))}`;
      const ttl = state.fault.tokenTtlMs ?? 15 * 60_000;
      state.tokens.set(token, { deviceId: body.deviceId, expires: Date.now() + ttl });
      state.stats.tokensIssued++;
      return json(res, 200, { accessToken: token, expiresAt: new Date(Date.now() + ttl).toISOString(), authorityEpoch: 1 });
    }
    if (!authed && url.pathname.startsWith('/api/v1/')) {
      state.stats.auth401++;
      if (req.method === 'PUT') { state.stats.unauthenticatedChunkPuts++; req.resume(); }
      return json(res, 401, envelope('unauthorized', 'Authentication required.'), req.method === 'PUT' ? { connection: 'close' } : {});
    }
    if (route === 'POST /api/v1/uploads') {
      const body = await readJson(req);
      const size = Number(body.size);
      if (!Number.isSafeInteger(size) || size < 1) return json(res, 400, envelope('bad-request', 'size'));
      const chunkSize = Math.min(32 * MIB, Math.max(1 * MIB, Number.isInteger(body.chunkSize) ? body.chunkSize : 8 * MIB));
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
      const u = { id, principal: authed.deviceId, state: 'open', size, sha256: body.sha256, chunkSize, chunkCount: Math.ceil(size / chunkSize), chunks: new Map(), mime: body.mime, name: body.name, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString() };
      fs.mkdirSync(path.join(DATA, 'uploads', id), { recursive: true });
      state.uploads.set(id, u);
      return json(res, 201, sessionView(u));
    }
    const m = /^\/api\/v1\/uploads\/([A-Za-z0-9_-]{1,64})(?:\/(complete)|\/chunks\/(\d{1,9}))?$/.exec(url.pathname);
    if (m) {
      const u = state.uploads.get(m[1]);
      // An upload is consumable only by the principal that created it; anything else is a 404.
      if (!u || u.principal !== authed.deviceId) return json(res, 404, envelope('not-found', 'No such upload.'));
      if (req.method === 'GET' && !m[2] && m[3] === undefined) return json(res, 200, sessionView(u));
      if (req.method === 'PUT' && m[3] !== undefined) return chunk(req, res, u, Number(m[3]));
      if (req.method === 'POST' && m[2]) return complete(res, u);
    }
    if (route === 'POST /api/v1/savesphere/captures') {
      const body = await readJson(req, 512 * 1024);
      state.stats.capturePosts++;
      if (state.fault.rejectCaptureWith) return json(res, state.fault.rejectCaptureWith, envelope('bad-request', 'fault injection'));
      const key = body.idempotencyKey;
      if (typeof key !== 'string' || !/^[0-9a-f-]{36}$/.test(key)) return json(res, 400, envelope('bad-request', 'idempotencyKey'));
      const first = state.receipts.get(key);
      if (first) { state.stats.captureReplays++; return json(res, 200, { ...first, duplicate: true }); }
      const files = [];
      for (const id of body.files ?? []) {
        const u = state.uploads.get(id);
        if (!u || u.principal !== authed.deviceId || u.state !== 'complete') return json(res, 400, envelope('bad-request', 'files must be completed uploads of this device'));
        files.push({ uploadId: id, sha256: u.blobSha, size: u.size, name: u.name });
      }
      const receipt = { itemId: `item-${state.items.length + 1}`, key, channel: body.channel, outcome: 'created' };
      state.receipts.set(key, receipt);
      state.items.push({ ...receipt, text: body.text ?? null, url: body.url ?? null, title: body.title ?? null, files, deviceId: authed.deviceId, at: new Date().toISOString() });
      // Fault: the item is recorded, the answer is lost (the receipt-lost-on-the-wire case an idempotency key exists for).
      if (state.fault.dropCaptureResponseOnce) { state.fault.dropCaptureResponseOnce = false; note('FAULT: capture recorded, response dropped'); req.socket.destroy(); return; }
      return json(res, 201, { ...receipt, duplicate: false });
    }
    return json(res, 404, envelope('not-found', 'No such route.'));
  } catch (error) {
    note(`handler error ${error.message}`);
    if (!res.headersSent) json(res, 400, envelope('bad-request', 'bad request'));
  }
}

async function chunk(req, res, u, index) {
  state.stats.chunkPuts++;
  const length = req.headers['content-length'];
  if (typeof length !== 'string' || !/^[0-9]{1,15}$/.test(length) || req.headers['transfer-encoding'] !== undefined) { req.resume(); return json(res, 411, envelope('bad-request', 'Content-Length required'), { connection: 'close' }); }
  const expected = index === u.chunkCount - 1 ? u.size - (u.chunkCount - 1) * u.chunkSize : u.chunkSize;
  if (index >= u.chunkCount || Number(length) !== expected) { req.resume(); return json(res, 400, envelope('bad-request', 'Chunk has the wrong length.')); }
  if ((req.headers['content-type'] ?? '') !== 'application/octet-stream') { req.resume(); return json(res, 400, envelope('bad-request', 'octet-stream required')); }
  if (u.state !== 'open') { req.resume(); return json(res, 409, envelope('conflict', 'Upload is not open.')); }
  if (state.fault.delayPerChunkMs) await new Promise((r) => setTimeout(r, state.fault.delayPerChunkMs));
  const hash = crypto.createHash('sha256');
  const file = path.join(DATA, 'uploads', u.id, String(index));
  const part = `${file}.part`;
  const out = fs.createWriteStream(part);
  out.on('error', () => {}); // a killed client destroys the request mid-write
  let n = 0;
  const drop = state.fault.dropOnChunkIndex === index;
  await new Promise((resolve, reject) => {
    req.on('data', (c) => {
      n += c.length; hash.update(c); out.write(c);
      if (drop && n >= (state.fault.dropAfterBytes || 1)) { state.fault.dropOnChunkIndex = null; note(`FAULT: dropping connection during chunk ${index} after ${n} bytes`); req.socket.destroy(); }
    });
    req.on('end', resolve); req.on('error', reject); req.on('close', () => { if (!req.complete) reject(new Error('aborted')); });
  }).catch(() => { out.destroy(); fs.rmSync(part, { force: true }); });
  if (!req.complete) return; // the socket is gone
  await new Promise((r) => out.end(r));
  const digest = hash.digest('hex');
  const claimed = req.headers['x-chunk-sha256'];
  if (claimed !== undefined && String(claimed).toLowerCase() !== digest) { fs.rmSync(part, { force: true }); return json(res, 400, envelope('bad-request', 'Chunk hash mismatch.')); }
  const have = u.chunks.get(index);
  if (have) { state.stats.chunkDuplicates++; fs.rmSync(part, { force: true }); return json(res, 200, { uploadId: u.id, index, size: n, sha256: digest, duplicate: true, receivedChunks: u.chunks.size, receivedBytes: [...u.chunks.values()].reduce((a, c) => a + c.size, 0), expiresAt: u.expiresAt }); }
  fs.renameSync(part, file);
  u.chunks.set(index, { size: n, sha256: digest });
  return json(res, 200, { uploadId: u.id, index, size: n, sha256: digest, duplicate: false, receivedChunks: u.chunks.size, receivedBytes: [...u.chunks.values()].reduce((a, c) => a + c.size, 0), expiresAt: u.expiresAt });
}

async function complete(res, u) {
  if (u.state === 'complete') return json(res, 200, { uploadId: u.id, state: 'complete', sha256: u.blobSha, size: u.size, blobRef: `upload:${u.id}`, expiresAt: u.expiresAt });
  if (u.chunks.size !== u.chunkCount) return json(res, 409, envelope('conflict', 'Chunks are missing.'));
  const hash = crypto.createHash('sha256');
  for (let i = 0; i < u.chunkCount; i += 1) for await (const c of fs.createReadStream(path.join(DATA, 'uploads', u.id, String(i)))) hash.update(c);
  const blobSha = hash.digest('hex');
  if (u.sha256 && u.sha256 !== blobSha) { u.state = 'failed'; u.failure = 'sha256-mismatch'; return json(res, 409, envelope('conflict', 'sha256 mismatch')); }
  u.state = 'complete'; u.blobSha = blobSha;
  return json(res, 200, { uploadId: u.id, state: 'complete', sha256: blobSha, size: u.size, blobRef: `upload:${u.id}`, expiresAt: u.expiresAt });
}

function serve(port, files, alt) {
  const server = https.createServer({ ...files, minVersion: 'TLSv1.2' }, (req, res) => { handle(req, res, alt); });
  server.on('tlsClientError', (error) => { state.stats.tlsClientErrors++; note(`tlsClientError alt=${alt}: ${error.code ?? error.message}`); });
  server.requestTimeout = 0;
  server.listen(port, '0.0.0.0', () => console.log(`fake hub ${alt ? '(wrong-cert)' : ''} listening on https :${port}`));
}
serve(PORT, cert('main'), false);
serve(ALT_PORT, cert('alt'), true);

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/_admin/device') {
    const b = await readJson(req);
    state.devices.set(b.deviceId, { publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b.publicKey }, format: 'jwk' }), hubInstanceId: b.hubInstanceId });
    defaultHub = b.hubInstanceId;
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/_admin/fault') { Object.assign(state.fault, await readJson(req)); return json(res, 200, state.fault); }
  if (req.method === 'POST' && url.pathname === '/_admin/reset') { state.receipts.clear(); state.items.length = 0; state.uploads.clear(); state.tokens.clear(); Object.assign(state.stats, { requests: 0, byRoute: {}, chunkPuts: 0, chunkDuplicates: 0, capturePosts: 0, captureReplays: 0, auth401: 0, tokensIssued: 0, altRequests: 0, tlsClientErrors: 0, unauthenticatedChunkPuts: 0 }); state.log.length = 0; return json(res, 200, { ok: true }); }
  if (url.pathname === '/_admin/stats') {
    return json(res, 200, { stats: state.stats, items: state.items, uploads: [...state.uploads.values()].map((u) => ({ id: u.id, state: u.state, size: u.size, name: u.name, chunks: u.chunks.size, of: u.chunkCount, blobSha: u.blobSha ?? null })), fault: state.fault, log: url.searchParams.has('log') ? state.log.slice(-Number(url.searchParams.get('log') || 50)) : undefined });
  }
  json(res, 404, {});
}).listen(ADMIN_PORT, '127.0.0.1', () => console.log(`admin on http://127.0.0.1:${ADMIN_PORT}`));
