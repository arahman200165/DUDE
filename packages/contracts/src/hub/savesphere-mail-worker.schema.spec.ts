import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import { HUB_SAVESPHERE_PATH } from './savesphere-notes.schema.js';
import {
  HUB_SAVESPHERE_MAIL_WORKER_DEPLOY_PATH, MAIL_WORKER_RESULTS, MAIL_WORKER_STEPS, MAIL_WORKER_STEP_OUTCOMES, MailWorkerDeployRequest, MailWorkerDeployResponse,
} from './savesphere-mail-worker.schema.js';

describe('SaveSphere mail Worker deploy contract (Milestone 906)', () => {
  const ok = { apiToken: 'a'.repeat(40), domain: 'example.net', hubUrl: 'https://hub.example.net' };

  it('has a fixed path under the SaveSphere prefix, closed step and result sets and its own audit event', () => {
    expect(HUB_SAVESPHERE_MAIL_WORKER_DEPLOY_PATH).toBe(`${HUB_SAVESPHERE_PATH}/mail/worker/deploy`);
    expect([...MAIL_WORKER_STEPS]).toEqual(['zone', 'email-routing', 'worker', 'secret', 'rule']);
    expect([...MAIL_WORKER_STEP_OUTCOMES]).toEqual(['ok', 'created', 'updated', 'failed', 'skipped']);
    expect(MAIL_WORKER_RESULTS).toContain('email-routing-off');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-worker-deployed');
  });

  it('checks the request: a URL-safe API token, a lower-case dotted domain, an https hub URL, and no extra field', () => {
    expect(Value.Check(MailWorkerDeployRequest, ok)).toBe(true);
    expect(Value.Check(MailWorkerDeployRequest, { ...ok, forwardTo: 'me@example.org' })).toBe(true);
    for (const bad of [
      { ...ok, apiToken: 'short' }, { ...ok, apiToken: `${'a'.repeat(39)} ` }, { ...ok, apiToken: 'a'.repeat(129) }, { ...ok, domain: 'nodots' }, { ...ok, domain: 'Example.net' },
      { ...ok, domain: 'a b.example' }, { ...ok, domain: '-a.example' }, { ...ok, hubUrl: 'http://hub.example.net' }, { ...ok, extra: true }, { domain: ok.domain, hubUrl: ok.hubUrl },
    ]) expect(Value.Check(MailWorkerDeployRequest, bad), JSON.stringify(bad)).toBe(false);
  });

  it('answers with closed words only: five steps in a closed outcome set, no extra field', () => {
    const steps = MAIL_WORKER_STEPS.map((step) => ({ step, outcome: 'ok' }));
    expect(Value.Check(MailWorkerDeployResponse, { result: 'deployed', steps, rotated: true })).toBe(true);
    expect(Value.Check(MailWorkerDeployResponse, { result: 'deployed', steps: steps.slice(1), rotated: true })).toBe(false);
    expect(Value.Check(MailWorkerDeployResponse, { result: 'who knows', steps, rotated: true })).toBe(false);
    expect(Value.Check(MailWorkerDeployResponse, { result: 'deployed', steps: steps.map((s) => ({ ...s, outcome: 'ok!' })), rotated: true })).toBe(false);
    expect(Value.Check(MailWorkerDeployResponse, { result: 'deployed', steps, rotated: true, zoneId: 'z' })).toBe(false);
  });
});
