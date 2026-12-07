import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as R from '../src/cf-requests.mjs';

const T = 'cf-secret-token-123', S = 'ingest-secret-456';
test('upload is multipart with JSON metadata main_module and a module part; keeps secret bindings', () => {
  const r = R.buildUploadWorker({ token: T, accountId: 'acc', scriptName: 'w', moduleSource: 'export default {}', ingestUrl: 'https://h/api/v1/ingest/mail' });
  assert.equal(r.method, 'PUT'); assert.equal(r.url, `${R.CF_API}/accounts/acc/workers/scripts/w`);
  assert.equal(r.body.kind, 'multipart');
  const meta = JSON.parse(r.body.parts.find((p) => p.name === 'metadata').content);
  assert.equal(meta.main_module, 'email-worker.mjs');
  assert.deepEqual(meta.keep_bindings, ['secret_text']);
  assert.ok(meta.bindings.every((b) => b.type === 'plain_text'), 'no secret in the upload metadata');
  assert.equal(r.body.parts.find((p) => p.name === 'email-worker.mjs').contentType, 'application/javascript+module');
});
test('secret goes to the secrets endpoint as secret_text', () => {
  const r = R.buildPutSecret({ token: T, accountId: 'acc', scriptName: 'w', secretValue: S });
  assert.equal(r.url, `${R.CF_API}/accounts/acc/workers/scripts/w/secrets`);
  assert.deepEqual(r.body.json, { name: 'INGEST_TOKEN', text: S, type: 'secret_text' });
});
test('routing rule: one literal `to` matcher and one worker action', () => {
  const r = R.buildCreateRule({ token: T, zoneId: 'z', address: 'save@example.net', scriptName: 'w' });
  assert.equal(r.url, `${R.CF_API}/zones/z/email/routing/rules`);
  assert.deepEqual(r.body.json.matchers, [{ type: 'literal', field: 'to', value: 'save@example.net' }]);
  assert.deepEqual(r.body.json.actions, [{ type: 'worker', value: ['w'] }]);
  assert.equal(R.buildUpdateRule({ token: T, zoneId: 'z', ruleId: 'r1', address: 'a@b.c', scriptName: 'w' }).method, 'PUT');
});
test('redact masks the API token and the secret value everywhere', () => {
  for (const r of [R.buildPutSecret({ token: T, accountId: 'a', scriptName: 'w', secretValue: S }), R.buildListZones({ token: T, domain: 'x.y' }), R.buildUploadWorker({ token: T, accountId: 'a', scriptName: 'w', moduleSource: 'x', ingestUrl: 'u' })]) {
    const s = JSON.stringify(R.redact(r)); assert.ok(!s.includes(T) && !s.includes(S), s);
  }
});
test('CLI --dry-run prints requests, never the tokens, and sends nothing', () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../src/cf-deploy.mjs', import.meta.url)), '--dry-run', '--account-id', 'acc', '--domain', 'example.net'], { env: { ...process.env, CF_API_TOKEN: T, INGEST_TOKEN: S }, encoding: 'utf8' });
  assert.ok(!out.includes(T) && !out.includes(S)); assert.match(out, /dry run: nothing sent/); assert.match(out, /"type": "worker"/);
});
test('toFetchInit builds FormData for multipart', () => {
  const init = R.toFetchInit(R.buildUploadWorker({ token: T, accountId: 'a', scriptName: 'w', moduleSource: 'export default {}', ingestUrl: 'u' }));
  assert.ok(init.body instanceof FormData); assert.ok(init.body.has('metadata')); assert.ok(init.body.has('email-worker.mjs'));
});
