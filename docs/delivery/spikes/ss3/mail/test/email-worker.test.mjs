import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { extractCloudflareAuthVerdict, verdictHeader } from '../cloudflare/email-worker.mjs';

const enc = (s) => new TextEncoder().encode(s);
const RAW = (ar = 'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass\r\n') => `${ar}From: a@example.org\r\nSubject: hi\r\n\r\nbody\r\n`;
const msg = (raw, extra = {}) => { const b = enc(raw); return { raw: new ReadableStream({ start(c) { c.enqueue(b); c.close(); } }), rawSize: b.length, from: 'bounce@example.org', to: 'save@example.net', setReject: (r) => { msg.rejected = r; }, forward: async (a) => { msg.forwarded = a; }, ...extra }; };
const env = { INGEST_URL: 'https://hub.example.net/api/v1/ingest/mail', INGEST_TOKEN: 'tok' };
const withFetch = async (impl, fn) => { const orig = globalThis.fetch; const calls = []; globalThis.fetch = async (u, i) => { calls.push({ u, i }); return impl(u, i); }; try { await fn(calls); } finally { globalThis.fetch = orig; } };
const reset = () => { msg.rejected = undefined; msg.forwarded = undefined; };

test('verdict: first Authentication-Results with authserv-id mx.cloudflare.net', () => {
  assert.deepEqual(extractCloudflareAuthVerdict(enc(RAW())), { available: true, spf: 'pass', dkim: 'pass', dmarc: 'pass' });
});
test('verdict: a spoofed second field is ignored; a spoofed FIRST field with another authserv-id makes it unavailable', () => {
  const real = 'Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail\r\n';
  const spoof = 'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass\r\n';
  assert.equal(extractCloudflareAuthVerdict(enc(RAW(real + spoof))).dmarc, 'fail');
  assert.deepEqual(extractCloudflareAuthVerdict(enc(RAW('Authentication-Results: evil.example; dmarc=pass\r\n'))), { available: false, reason: 'authserv-id-mismatch' });
  assert.deepEqual(extractCloudflareAuthVerdict(enc('From: a@b\r\n\r\nx')), { available: false, reason: 'missing' });
  assert.equal(verdictHeader({ available: false, reason: 'missing' }), 'unavailable; reason=missing');
});
test('verdict: folded header and body text that looks like a header are handled', () => {
  const raw = 'Authentication-Results: mx.cloudflare.net;\r\n spf=pass;\r\n dkim=pass (ok);\r\n dmarc=pass\r\nSubject: x\r\n\r\nAuthentication-Results: mx.cloudflare.net; dmarc=fail\r\n';
  assert.equal(extractCloudflareAuthVerdict(enc(raw)).dmarc, 'pass');
});
test('2xx: streams raw to the Hub with bearer token, envelope and Cloudflare verdict headers', async () => {
  reset();
  await withFetch(async (u, i) => { assert.equal(await new Response(i.body).text(), RAW()); return new Response('{"ok":true}', { status: 202 }); }, async (calls) => {
    await worker.email(msg(RAW()), env, {});
    const h = calls[0].i.headers;
    assert.equal(calls[0].i.method, 'POST'); assert.equal(calls[0].u, env.INGEST_URL);
    assert.equal(h.authorization, 'Bearer tok'); assert.equal(h['x-dude-cf-auth'], 'spf=pass; dkim=pass; dmarc=pass');
    assert.equal(h['x-dude-envelope-from'], 'bounce@example.org'); assert.equal(h['x-dude-envelope-to'], 'save@example.net');
  });
  assert.equal(msg.rejected, undefined);
});
test('5xx from the Hub throws (=> temporary 4xx at the MTA) and never calls setReject', async () => {
  reset();
  await withFetch(async () => new Response('down', { status: 502 }), async () => {
    await assert.rejects(worker.email(msg(RAW()), env, {}), /hub status 502/);
  });
  assert.equal(msg.rejected, undefined);
});
test('network error / timeout throws', async () => {
  reset();
  await withFetch(async () => { throw new TypeError('fetch failed'); }, async () => { await assert.rejects(worker.email(msg(RAW()), env, {}), /ingest failed/); });
});
test('401/403 from the Hub is treated as a misconfiguration: throws (retry), no bounce', async () => {
  for (const st of [401, 403, 429]) await withFetch(async () => new Response('', { status: st }), async () => { await assert.rejects(worker.email(msg(RAW()), env, {}), new RegExp(String(st))); });
});
test('413 is the only permanent rejection', async () => {
  reset();
  await withFetch(async () => new Response('', { status: 413 }), async () => { await worker.email(msg(RAW()), env, {}); });
  assert.equal(msg.rejected, 'Message too large');
});
test('ON_FAILURE=forward forwards to the fallback mailbox instead of throwing', async () => {
  reset();
  await withFetch(async () => new Response('', { status: 503 }), async () => { await worker.email(msg(RAW()), { ...env, ON_FAILURE: 'forward', FALLBACK_ADDRESS: 'owner@example.org' }, {}); });
  assert.equal(msg.forwarded, 'owner@example.org');
});
test('forward mode without FALLBACK_ADDRESS still throws', async () => {
  await withFetch(async () => new Response('', { status: 503 }), async () => { await assert.rejects(worker.email(msg(RAW()), { ...env, ON_FAILURE: 'forward' }, {}), /ingest failed/); });
});
