#!/usr/bin/env node
// Deploy the save@ Email Worker with the Cloudflare REST API only (fetch). Usage:
//   node src/cf-deploy.mjs --dry-run --account-id <id> --domain example.net [--zone-id <id>] [--address save@example.net]
//        [--script dude-save-mail] [--ingest-url https://hub.example.net/api/v1/ingest/mail] [--on-failure retry|forward] [--fallback you@example.org]
//   live: CF_API_TOKEN=... INGEST_TOKEN=... node src/cf-deploy.mjs --account-id ... --domain ... (token + ingest token only via env, never argv, never written to disk)
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildListZones, buildGetEmailRouting, buildListRules, buildUploadWorker, buildPutSecret, buildCreateRule, buildUpdateRule, redact, toFetchInit } from './cf-requests.mjs';

const { values: a } = parseArgs({ options: {
  'dry-run': { type: 'boolean', default: false }, 'account-id': { type: 'string' }, domain: { type: 'string' }, 'zone-id': { type: 'string' }, address: { type: 'string' },
  script: { type: 'string', default: 'dude-save-mail' }, 'ingest-url': { type: 'string' }, 'on-failure': { type: 'string', default: 'retry' }, fallback: { type: 'string' },
} });
const need = (k) => { if (!a[k]) { console.error(`missing --${k}`); process.exit(2); } return a[k]; };
const accountId = need('account-id'), domain = need('domain');
const address = a.address ?? `save@${domain}`;
const ingestUrl = a['ingest-url'] ?? `https://hub.${domain}/api/v1/ingest/mail`;
const dry = a['dry-run'];
const token = process.env.CF_API_TOKEN ?? (dry ? 'DRY_RUN_TOKEN' : (console.error('CF_API_TOKEN env required'), process.exit(2)));
const ingestSecret = process.env.INGEST_TOKEN ?? (dry ? 'DRY_RUN_INGEST_TOKEN' : (console.error('INGEST_TOKEN env required'), process.exit(2)));
const moduleSource = readFileSync(fileURLToPath(new URL('../cloudflare/email-worker.mjs', import.meta.url)), 'utf8');

async function call(req, label) {
  if (dry) { console.log(`\n# ${label}\n${JSON.stringify(redact(req), null, 2)}`); return { success: true, result: [] }; }
  const res = await fetch(req.url, toFetchInit(req));
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) throw new Error(`${label} failed: HTTP ${res.status} ${JSON.stringify(json.errors ?? [])}`);
  console.log(`ok  ${label}`);
  return json;
}

let zoneId = a['zone-id'];
if (!zoneId) { const z = await call(buildListZones({ token, domain }), '1. resolve zone id'); zoneId = dry ? '<ZONE_ID resolved from step 1>' : z.result?.[0]?.id; if (!zoneId) throw new Error(`zone ${domain} not found / token cannot read it`); }
const routing = await call(buildGetEmailRouting({ token, zoneId }), '2. confirm Email Routing is enabled');
if (!dry && routing.result?.enabled !== true) throw new Error('Email Routing is not enabled on this zone: enable it once in the dashboard (adds the MX/SPF records), then re-run');
await call(buildUploadWorker({ token, accountId, scriptName: a.script, moduleSource, ingestUrl, onFailure: a['on-failure'], fallbackAddress: a.fallback }), '3. upload Worker (ES module + plain_text bindings; secret bindings kept)');
await call(buildPutSecret({ token, accountId, scriptName: a.script, secretValue: ingestSecret }), '4. set INGEST_TOKEN secret binding');
const rules = await call(buildListRules({ token, zoneId }), '5. list rules (idempotent re-run)');
const existing = dry ? null : rules.result?.find((r) => r.matchers?.some((m) => m.value === address));
await call(existing ? buildUpdateRule({ token, zoneId, ruleId: existing.id, address, scriptName: a.script }) : buildCreateRule({ token, zoneId, address, scriptName: a.script }), `6. ${existing ? 'update' : 'create'} routing rule ${address} -> worker ${a.script}`);
console.log(dry ? '\n(dry run: nothing sent)' : '\ndone');
