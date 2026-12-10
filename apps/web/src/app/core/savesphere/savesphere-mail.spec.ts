import { describe, expect, it } from 'vitest';
import { MAIL_ALLOWLIST_MAX, MAIL_DROP_REASONS, MAIL_WORKER_STEPS, type MailSettingsResponse, type MailWorkerDeployResponse } from '@dude-devtools/contracts/hub';
import {
  ALLOWLIST_EMPTY_BANNER, CLOUDFLARE_TOKEN_PERMISSIONS, MAIL_DEPLOY_CONSEQUENCE_CLASS, MAIL_DROP_REASON_LABELS, checkAllowlistToAdd, defaultHubUrl, describeDeployPreview, isPublicHubHost, sortAllowlist,
  splitAllowlistInput, toDeployDetails, toDeployResultView, toMailStatusView, tokenShape, validateDeployForm, validateDomain, validateForwardTo, validateHubUrl,
} from './savesphere-mail';

const settings = (over: Partial<MailSettingsResponse> = {}): MailSettingsResponse => ({
  allowlistSize: 1, accepted: 3, duplicates: 1,
  dropped: { unauthenticated: 2, 'sender-not-allowed': 4, unparseable: 1, 'too-large': 0, 'no-sender': 0 },
  unparseable: 1, lastReceivedAt: '2026-12-01T10:00:00.000Z', lastAcceptedAt: null, ...over,
});

describe('mail counters', () => {
  it('has a plain-language label for every closed drop reason', () => {
    for (const reason of MAIL_DROP_REASONS) expect(MAIL_DROP_REASON_LABELS[reason]).toMatch(/\S/);
  });

  it('turns the response into totals and one row per reason, in the closed order', () => {
    const view = toMailStatusView(settings());
    expect(view.accepted).toBe(3);
    expect(view.duplicates).toBe(1);
    expect(view.droppedTotal).toBe(7);
    expect(view.reasons.map((row) => row.key)).toEqual([...MAIL_DROP_REASONS]);
    expect(view.reasons.find((row) => row.key === 'sender-not-allowed')).toMatchObject({ count: 4, label: 'Sender is not on your allowlist' });
    expect(view.lastAccepted).toBe('never');
    expect(view.nothingYet).toBe(false);
  });

  it('says nothing has arrived only when every counter and the time are empty', () => {
    const none = settings({ accepted: 0, duplicates: 0, dropped: { unauthenticated: 0, 'sender-not-allowed': 0, unparseable: 0, 'too-large': 0, 'no-sender': 0 }, unparseable: 0, lastReceivedAt: null });
    expect(toMailStatusView(none).nothingYet).toBe(true);
    expect(toMailStatusView({ ...none, lastReceivedAt: '2026-12-01T10:00:00.000Z' }).nothingYet).toBe(false);
  });

  it('shows an unreadable time as unknown rather than a raw string', () => {
    expect(toMailStatusView(settings({ lastReceivedAt: 'garbage' })).lastReceived).toBe('unknown');
  });
});

describe('sender allowlist editing', () => {
  it('lower-cases and trims exact addresses and @domain entries', () => {
    expect(checkAllowlistToAdd('  Alice@Example.COM ', [])).toEqual({ ok: true, entries: ['alice@example.com'] });
    expect(checkAllowlistToAdd('@Example.org', ['a@example.com'])).toEqual({ ok: true, entries: ['a@example.com', '@example.org'] });
  });

  it('accepts several entries pasted at once, or none of them', () => {
    expect(splitAllowlistInput('a@x.com, b@x.com;\n@y.org')).toEqual(['a@x.com', 'b@x.com', '@y.org']);
    expect(checkAllowlistToAdd('a@x.com, b@x.com', ['c@x.com'])).toEqual({ ok: true, entries: ['c@x.com', 'a@x.com', 'b@x.com'] });
    const bad = checkAllowlistToAdd('a@x.com nope', []);
    expect(bad.ok).toBe(false);
  });

  it.each(['*@example.com', '*.example.com', 'alice', 'Alice <a@x.com>', '@com', 'a@b', 'a b@x.com', 'ünï@example.com'])('refuses %s as the Hub does', (value) => {
    const result = checkAllowlistToAdd(value, []);
    expect(result.ok).toBe(false);
  });

  it('refuses an empty input, a duplicate (also within the input) and a list over the limit, atomically', () => {
    expect(checkAllowlistToAdd('  ', [])).toMatchObject({ ok: false });
    expect(checkAllowlistToAdd('A@x.com', ['a@x.com'])).toMatchObject({ ok: false, message: 'a@x.com is already on the list.' });
    expect(checkAllowlistToAdd('a@x.com, A@X.com', [])).toMatchObject({ ok: false });
    const full = Array.from({ length: MAIL_ALLOWLIST_MAX }, (_, i) => `u${i}@x.com`);
    expect(checkAllowlistToAdd('new@x.com', full)).toMatchObject({ ok: false });
    expect(checkAllowlistToAdd('new@x.com', full.slice(1))).toMatchObject({ ok: true });
  });

  it('has a banner that says no mail is accepted while the list is empty', () => {
    expect(ALLOWLIST_EMPTY_BANNER).toMatch(/No mail is accepted/);
  });

  it('sorts like the Hub without mutating', () => {
    const list = ['b@x.com', '@a.org', 'a@x.com'];
    expect(sortAllowlist(list)).toEqual(['@a.org', 'a@x.com', 'b@x.com']);
    expect(list[0]).toBe('b@x.com');
  });
});

describe('Cloudflare setup form', () => {
  it('lists the four exact permissions', () => {
    expect(CLOUDFLARE_TOKEN_PERMISSIONS.map((p) => `${p.scope}: ${p.permission}`)).toEqual([
      'Account: Workers Scripts: Write', 'Zone: Email Routing Rules: Write', 'Zone: Zone: Read', 'Zone: Zone Settings: Read',
    ]);
  });

  it('pre-fills the Hub address only from a public https origin', () => {
    expect(defaultHubUrl('https://hub.example.com')).toBe('https://hub.example.com');
    expect(defaultHubUrl('https://hub.example.com:8443')).toBe('https://hub.example.com:8443');
    for (const origin of ['http://hub.example.com', 'https://localhost:8443', 'https://192.168.1.5', 'https://10.0.0.2:8443', 'https://hub.local', 'https://hub', 'https://[::1]', 'not a url', undefined]) expect(defaultHubUrl(origin)).toBe('');
  });

  it('recognises hosts a Cloudflare Worker could not reach', () => {
    for (const host of ['localhost', 'a.localhost', 'hub.local', 'hub', '127.0.0.1', '172.16.0.1', '169.254.1.1', '[::1]']) expect(isPublicHubHost(host)).toBe(false);
    expect(isPublicHubHost('hub.example.com')).toBe(true);
    expect(isPublicHubHost('172.32.0.1')).toBe(true);
  });

  it('checks the Hub address the way the Hub does', () => {
    expect(validateHubUrl('https://hub.example.com')).toBeNull();
    expect(validateHubUrl('https://hub.example.com/')).toBeNull();
    for (const bad of ['', 'hub.example.com', 'http://hub.example.com', 'https://u:p@hub.example.com', 'https://hub.example.com/path', 'https://hub.example.com/?q=1', 'https://localhost']) expect(validateHubUrl(bad)).not.toBeNull();
  });

  it('checks the domain and the optional forward-to address', () => {
    expect(validateDomain(' Example.COM ')).toBeNull();
    for (const bad of ['', 'example', 'save@example.com', 'https://example.com', 'example.com/path', 'exa mple.com']) expect(validateDomain(bad)).not.toBeNull();
    expect(validateForwardTo('')).toBeNull();
    expect(validateForwardTo(' Me@Example.net ')).toBeNull();
    expect(validateForwardTo('@example.net')).not.toBeNull();
    expect(validateForwardTo('nope')).not.toBeNull();
  });

  it('judges only the shape of the API token', () => {
    expect(tokenShape('')).toBe('empty');
    expect(tokenShape('A'.repeat(40))).toBe('ok');
    expect(tokenShape('short')).toBe('invalid');
    expect(tokenShape(`${'A'.repeat(40)} `)).toBe('invalid');
    expect(tokenShape('A'.repeat(129))).toBe('invalid');
  });

  it('builds the request details without the token, normalised', () => {
    const form = { domain: ' Example.COM ', hubUrl: ' https://hub.example.com/ ', forwardTo: ' Me@Example.net ' };
    expect(validateDeployForm(form)).toBeNull();
    expect(toDeployDetails(form)).toEqual({ domain: 'example.com', hubUrl: 'https://hub.example.com', forwardTo: 'me@example.net' });
    expect(toDeployDetails({ ...form, forwardTo: '' })).toEqual({ domain: 'example.com', hubUrl: 'https://hub.example.com' });
    expect('apiToken' in toDeployDetails(form)).toBe(false);
  });

  it('previews the address, the steps and the fallback without any token', () => {
    const preview = describeDeployPreview({ domain: 'example.com', hubUrl: 'https://hub.example.com', forwardTo: 'me@example.net' });
    expect(preview.address).toBe('save@example.com');
    expect(preview.forwardTo).toBe('me@example.net');
    expect(preview.lines.join(' ')).toMatch(/Email Routing is on/);
    expect(preview.lines.at(-1)).toMatch(/forwarded/);
    expect(describeDeployPreview({ domain: 'example.com', hubUrl: 'https://hub.example.com' }).lines.at(-1)).toMatch(/retry/);
  });

  it('declares its consequence classes', () => {
    expect([...MAIL_DEPLOY_CONSEQUENCE_CLASS]).toEqual(['remote-write', 'secret-management']);
  });
});

describe('deploy result', () => {
  const steps = (outcomes: Partial<Record<(typeof MAIL_WORKER_STEPS)[number], string>>) =>
    MAIL_WORKER_STEPS.map((step) => ({ step, outcome: (outcomes[step] ?? 'skipped') as MailWorkerDeployResponse['steps'][number]['outcome'] }));

  it('lists the five steps in order with plain outcome words', () => {
    const view = toDeployResultView({ result: 'deployed', steps: steps({ zone: 'ok', 'email-routing': 'ok', worker: 'created', secret: 'ok', rule: 'updated' }), rotated: true });
    expect(view.success).toBe(true);
    expect(view.instruction).toBeNull();
    expect(view.rotated).toBe(true);
    expect(view.steps.map((s) => s.step)).toEqual([...MAIL_WORKER_STEPS]);
    expect(view.steps.map((s) => s.outcomeLabel)).toEqual(['Done', 'Done', 'Created', 'Done', 'Updated']);
  });

  it('tells the owner to enable Email Routing and shows what was not reached', () => {
    const view = toDeployResultView({ result: 'email-routing-off', steps: steps({ zone: 'ok', 'email-routing': 'failed' }), rotated: false });
    expect(view.success).toBe(false);
    expect(view.headline).toMatch(/Email Routing is not turned on/);
    expect(view.instruction).toMatch(/Enable Email Routing once in the Cloudflare dashboard/);
    expect(view.steps.map((s) => s.outcomeLabel)).toEqual(['Done', 'Failed', 'Not reached', 'Not reached', 'Not reached']);
  });

  it('has a headline for every closed result and an instruction for every failure', () => {
    for (const result of ['deployed', 'email-routing-off', 'zone-not-found', 'token-rejected', 'permission-denied', 'cloudflare-rate-limited', 'cloudflare-unavailable', 'cloudflare-refused', 'ingest-token-limit'] as const) {
      const view = toDeployResultView({ result, steps: steps({}), rotated: false });
      expect(view.headline).toMatch(/\S/);
      if (result !== 'deployed') expect(view.instruction).toMatch(/\S/);
    }
  });

  it('copes with a result a newer Hub might send, and a step list in another order', () => {
    const view = toDeployResultView({ result: 'something-new' as never, steps: [...steps({ rule: 'ok' })].reverse(), rotated: false });
    expect(view.success).toBe(false);
    expect(view.headline).toMatch(/does not know/);
    expect(view.steps.at(-1)).toMatchObject({ step: 'rule', outcome: 'ok' });
  });
});
