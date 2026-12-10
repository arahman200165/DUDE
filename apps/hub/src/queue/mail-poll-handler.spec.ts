import { describe, expect, it } from 'vitest';
import { MAIL_POLL_KIND } from '../savesphere/mail/gmail/gmail-job.js';
import { GRAPH_POLL_INTERVAL_MS } from '../savesphere/mail/graph/graph-job.js';
import { IMAP_POLL_INTERVAL_MS } from '../savesphere/mail/imap/imap-job.js';
import { MAIL_POLL_INTERVAL_MS } from '../savesphere/mail/gmail/gmail-job.js';
import { createDefaultJobHandlers } from './handlers.js';
import { HUB_JOB_IDS } from '@dude-devtools/contracts/hub';

/** The one `mail.poll` sweep (Milestones 907 to 909): Gmail first, then Microsoft Graph, then IMAP, each optional, one provider's failure never skips the other. */
const run = async (deps: Record<string, unknown>) => {
  const handlers = createDefaultJobHandlers(deps as never) as unknown as Record<string, { run: (ctx: { signal: AbortSignal }) => Promise<{ summary: string; data?: { polled: number }; attention?: boolean }> }>;
  return handlers[MAIL_POLL_KIND]!.run({ signal: new AbortController().signal });
};
const provider = (result: { polled: number; attention: boolean } | Error, order: string[], name: string) => () => ({
  pollDue: () => { order.push(name); return result instanceof Error ? Promise.reject(result) : Promise.resolve(result); },
});

describe('the mail.poll sweep', () => {
  it('polls Gmail then Graph, adds their counts and flags attention if either needs it', async () => {
    const order: string[] = [];
    const result = await run({ gmail: provider({ polled: 1, attention: false }, order, 'gmail'), graph: provider({ polled: 2, attention: true }, order, 'graph') });
    expect(order).toEqual(['gmail', 'graph']);
    expect(result).toMatchObject({ summary: 'Polled 3 mail connections.', data: { polled: 3 }, attention: true });
  });

  it('works with only one provider, none, and survives a provider that throws', async () => {
    const order: string[] = [];
    expect(await run({ graph: provider({ polled: 1, attention: false }, order, 'graph') })).toMatchObject({ data: { polled: 1 } });
    expect(await run({})).toEqual({ summary: 'Mail polling is not set up on this Hub.' });
    const both = await run({ gmail: provider(new Error('boom'), order, 'gmail'), graph: provider({ polled: 1, attention: false }, order, 'graph') });
    expect(both).toMatchObject({ data: { polled: 1 }, attention: true });
    expect(order.slice(-2)).toEqual(['gmail', 'graph']);
  });

  it('polls IMAP last, adds its count, and one provider failing never skips the next', async () => {
    const order: string[] = [];
    const result = await run({ gmail: provider({ polled: 1, attention: false }, order, 'gmail'), graph: provider(new Error('boom'), order, 'graph'), imap: provider({ polled: 2, attention: true }, order, 'imap') });
    expect(order).toEqual(['gmail', 'graph', 'imap']);
    expect(result).toMatchObject({ summary: 'Polled 3 mail connections.', data: { polled: 3 }, attention: true });
    expect(await run({ imap: provider({ polled: 1, attention: false }, order, 'imap') })).toMatchObject({ data: { polled: 1 } });
  });

  it('shares the Gmail job and its five-minute cadence: Graph adds no job id or queue kind', () => {
    expect(GRAPH_POLL_INTERVAL_MS).toBe(MAIL_POLL_INTERVAL_MS);
    expect(GRAPH_POLL_INTERVAL_MS).toBe(5 * 60_000);
    expect([...HUB_JOB_IDS].filter((id) => /graph|microsoft/i.test(id))).toEqual([]);
    expect(IMAP_POLL_INTERVAL_MS).toBe(MAIL_POLL_INTERVAL_MS);
    expect([...HUB_JOB_IDS].filter((id) => /imap/i.test(id))).toEqual([]);
  });
});
