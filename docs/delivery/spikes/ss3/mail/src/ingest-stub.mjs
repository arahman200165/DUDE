#!/usr/bin/env node
// Stand-in for POST /api/v1/ingest/mail so the owner can run the live Cloudflare check before the Hub route exists.
//   INGEST_TOKEN=... node src/ingest-stub.mjs [port=8787]     (then expose it: cloudflared tunnel --url http://localhost:8787)
// Create the file `FAIL` in the working directory to make it answer 503 (simulates "Hub down"); delete it to recover.
import http from 'node:http';
import { existsSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';

const token = process.env.INGEST_TOKEN ?? (console.error('INGEST_TOKEN env required'), process.exit(2));
const same = (a, b) => { const x = createHash('sha256').update(a).digest(), y = createHash('sha256').update(b).digest(); return timingSafeEqual(x, y); };
export const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/api/v1/ingest/mail') { res.writeHead(404).end(); return; }
  if (!same(req.headers.authorization ?? '', `Bearer ${token}`)) { res.writeHead(401).end(); return; }
  if (existsSync('FAIL')) { req.resume(); res.writeHead(503).end('simulated outage'); console.log(new Date().toISOString(), '503 (FAIL file present)'); return; }
  let n = 0; for await (const c of req) n += c.length;
  const sizeOk = String(n) === req.headers['x-dude-raw-size'];
  console.log(new Date().toISOString(), '202', { bytes: n, sizeMatchesHeader: sizeOk, cfAuth: req.headers['x-dude-cf-auth'], from: req.headers['x-dude-envelope-from'], to: req.headers['x-dude-envelope-to'] });
  res.writeHead(sizeOk ? 202 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: sizeOk }));
});
if (process.argv[1]?.endsWith('ingest-stub.mjs')) server.listen(Number(process.argv[2] ?? 8787), () => console.log('ingest stub listening on', server.address().port));
