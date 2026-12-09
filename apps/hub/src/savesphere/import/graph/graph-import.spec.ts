import { afterEach, describe, expect, it } from 'vitest';
import { FAKE_CHAT_ID, FAKE_GRAPH_REFRESH_TOKEN, GRAPH_HOST, LOGIN_HOST } from '../../mail/graph/fake-graph.js';
import type { FakeGraph } from '../../mail/graph/fake-graph.js';
import { HOUR_MS, MINUTE_MS } from './graph-throttle.js';
import { graphRig, populateOneNote } from './graph-fixtures.js';
import type { GraphRig } from './graph-fixtures.js';

/**
 * The OneNote and Teams imports through Microsoft Graph (32-SS3, Milestone 918): the real Graph connector and the fake Graph server of Milestone 908 on a real `savesphere.db`, with a fake clock (sleeping
 * advances it, so nothing waits). Every notebook, page and message is invented.
 */
const rigs: GraphRig[] = [];
const open = (options?: Parameters<typeof graphRig>[0]): GraphRig => { const r = graphRig(options); rigs.push(r); return r; };
afterEach(() => { for (const r of rigs.splice(0)) r.close(); });

const contentRequests = (fake: FakeGraph): string[] => fake.graphRequests().filter((r) => r.path.endsWith('/content')).map((r) => decodeURIComponent(r.path.split('/').slice(-2)[0]!));
const rawRefs = (rig: GraphRig): number => (rig.fx.rows("SELECT COUNT(*) AS n FROM blob_refs WHERE owner_kind = 'import-graph-raw'")[0] as { n: number }).n;
const graphRows = (rig: GraphRig, table: string): number => (rig.fx.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;

/** The most Graph requests in any window of `windowMs`. */
function busiest(times: number[], windowMs: number): number {
  let best = 0;
  for (let i = 0; i < times.length; i += 1) {
    let n = 0;
    for (let j = i; j >= 0 && times[i]! - times[j]! < windowMs; j -= 1) n += 1;
    best = Math.max(best, n);
  }
  return best;
}

describe('OneNote through Graph: the happy path', () => {
  it('lists first (counts, an estimate, no content), then fetches, parses and commits a notebook as notes with nested collections, attachments and tasks', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    expect(rig.run(id)).toMatchObject({ state: 'staged', graph: { phase: 'listing' } });
    await rig.drain();
    const listed = rig.run(id);
    expect(listed).toMatchObject({ state: 'previewed', sourceKind: 'onenote', archiveSha256: null, graph: { phase: 'listed', account: 'work', listed: { notebooks: 1, sections: 3, pages: 3 }, remaining: 3, fetched: 0 } });
    // Three pages and (assumed) two resources each: nine requests, which fit in one minute.
    expect(listed.graph!.estimate).toEqual({ requests: 9, minutes: 1 });
    // Nothing but listings was fetched: no page content yet, and the preview has nothing to commit.
    expect(rig.fake.graphRequests().filter((r) => r.path.endsWith('/content') || r.path.includes('/resources/'))).toHaveLength(0);
    expect(rig.service.preview(id).sample).toHaveLength(0);
    expect(() => rig.service.startCommit(id, rig.service.preview(id).digest, rig.owner)).toThrow();

    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    expect(rig.run(id)).toMatchObject({ state: 'staged', graph: { phase: 'fetching' } });
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'fetched', fetched: 3, remaining: 0 }, staged: { items: 3, attachments: 2 } });
    expect(rawRefs(rig)).toBe(0);
    await rig.commitRun(id);
    expect(rig.run(id)).toMatchObject({ state: 'committed', commit: { created: 3 } });
    expect(rig.collectionNames()).toEqual(expect.arrayContaining(['Work Notes', 'Projects', 'Alpha', 'Inbox']));
    expect(rig.textOf(rig.itemByTitle('Plan')!.id)).toMatch(/^# Plan[^\n]*\n\nThe \*\*first\*\* step is to \*ship\*\.[^\n]*\n\n- \[ \] Write the spec[^\n]*\n- \[x\] Draw the diagram[^\n]*\n\n\[image: diagram\]\(\/api\/v1\/savesphere\/blobs\/[0-9a-f]{64}\)/);
    expect(rig.textOf(rig.itemByTitle('Files')!.id)).toMatch(/\[report\.pdf\]\(\/api\/v1\/savesphere\/blobs\/[0-9a-f]{64}\)/);
    expect(rig.service.report(id).warnings).toEqual([]);
    // The work lists are gone with the run; the version memory is kept.
    expect(graphRows(rig, 'import_graph_items')).toBe(0);
    expect(graphRows(rig, 'import_graph_versions')).toBe(3);
    // Read only: every request to Graph is a GET.
    expect(new Set(rig.fake.graphRequests().map((r) => r.method))).toEqual(new Set(['GET']));
  });

  it('follows @odata.nextLink through notebooks, sections and pages', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    rig.fake.pageSize = 1;
    const connection = await rig.link('work');
    const id = await rig.runToPreview(connection, 'onenote');
    expect(rig.run(id).graph).toMatchObject({ phase: 'fetched', listed: { sections: 3, pages: 3 }, fetched: 3 });
    // Alpha has two pages: its listing took two requests.
    expect(rig.fake.graphRequests().filter((r) => r.path.endsWith('/sections/sec-alpha/pages'))).toHaveLength(2);
    expect(rig.fake.graphRequests().filter((r) => r.path.endsWith('/onenote/notebooks/nb-work/sections') || r.path.endsWith('/onenote/sectionGroups/sg-projects/sections'))).toHaveLength(2);
  });

  it('keeps ink off by default and, when asked, attaches it only where Graph returned it', async () => {
    const off = open();
    populateOneNote(off.fake);
    off.fake.notePages.find((p) => p.id === 'page-notes')!.ink = '<ink>strokes</ink>';
    const connectionOff = await off.link('work');
    await off.runToPreview(connectionOff, 'onenote');
    expect(off.fake.graphRequests().some((r) => r.query.has('includeinkML'))).toBe(false);

    const on = open();
    populateOneNote(on.fake);
    on.fake.notePages.find((p) => p.id === 'page-notes')!.ink = '<ink>strokes</ink>';
    const connectionOn = await on.link('work');
    const id = await on.createRun(connectionOn, 'onenote', true);
    await on.drain();
    on.service.fetchGraph(id, { digest: on.service.preview(id).digest }, on.owner);
    await on.drain();
    expect(on.fake.graphRequests().filter((r) => r.query.get('includeinkML') === 'true')).toHaveLength(3);
    // Two resources and one ink part (only the page that has ink returns it).
    expect(on.run(id).staged.attachments).toBe(3);
  });

  it('turns a resource Graph no longer has into "(attachment missing)" and a warning, not a failed page', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    rig.fake.noteResources.delete('0-res-png-0001');
    const connection = await rig.link('work');
    const id = await rig.runToPreview(connection, 'onenote');
    await rig.commitRun(id);
    expect(rig.textOf(rig.itemByTitle('Plan')!.id)).toContain('(attachment missing)');
    expect(rig.service.report(id).warnings).toEqual([expect.objectContaining({ code: 'attachment-missing', count: 1 })]);
  });
});

describe('OneNote through Graph: throttle, backoff and recovery', () => {
  it('backs off exponentially after a 429 (which carries no Retry-After), on a fake clock, and finishes', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    rig.fake.failures.set('/me/onenote/pages/page-plan/content', [{ status: 429 }, { status: 429 }]);
    const waits: number[] = [];
    // Step slice by slice: record how far ahead each queued slice is.
    for (let guard = 0; guard < 60 && rig.run(id).graph!.phase === 'fetching'; guard += 1) {
      const before = rig.queued.length;
      await rig.drain(1, true);
      for (const job of rig.queued.slice(before)) if (job.kind === 'import.graph-fetch' && job.runAfter !== undefined && job.runAfter - rig.now() >= 10_000) waits.push(job.runAfter - rig.now());
    }
    await rig.drain();
    // Equal jitter at random 0: half of 30 s, then half of 60 s.
    expect(waits.slice(0, 2)).toEqual([15_000, 30_000]);
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'fetched', backoffUntil: null }, staged: { items: 3 } });
    // The page was asked for three times: two refusals and the answer; the others once.
    expect(contentRequests(rig.fake).filter((p) => p === 'page-plan')).toHaveLength(3);
    expect(contentRequests(rig.fake).filter((p) => p === 'page-notes')).toHaveLength(1);
  });

  it('never asks Graph for more than 120 requests in a minute or 400 in an hour', async () => {
    const rig = open();
    const notebook = rig.fake.addNotebook('Big');
    const section = rig.fake.addSection(notebook.id, 'All');
    const png = rig.fake.addNoteResource(Buffer.from('png-bytes'), 'image/png', 'big-res');
    for (let i = 0; i < 205; i += 1) {
      rig.fake.addNotePage(section.id, {
        id: `big-${i}`, title: `Page ${i}`,
        html: `<html><head><title>Page ${i}</title></head><body><p>Text ${i}</p><img src="${rig.fake.resourceUrl(png.id)}" data-fullres-src="${rig.fake.resourceUrl(png.id)}" alt="a"/></body></html>`,
      });
    }
    const connection = await rig.link('work');
    // The connector's own calls at link time are not the importer's: count from the run's start.
    const linked = rig.fake.requests.length;
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain(2000);
    // 205 pages and two assumed resources each, at 400 an hour.
    expect(rig.run(id).graph!.estimate.minutes).toBe(Math.ceil((205 * 3 * 60) / 400));
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    await rig.drain(4000);
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'fetched', fetched: 205 } });
    const times = rig.fake.requests.slice(linked).filter((r) => r.host === GRAPH_HOST).map((r) => r.at);
    expect(times.length).toBeGreaterThan(400);
    expect(busiest(times, MINUTE_MS)).toBeLessThanOrEqual(120);
    expect(busiest(times, HOUR_MS)).toBeLessThanOrEqual(400);
  }, 120_000);

  it('resumes after a restart in the middle of a run: nothing is fetched twice and the throttle ledger survives', async () => {
    const rig = open({ maxRequestsPerSlice: 3 });
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    await rig.drain(1);
    const mid = rig.run(id);
    expect(mid).toMatchObject({ state: 'staged', graph: { phase: 'fetching' } });
    expect(mid.graph!.remaining).toBeGreaterThan(0);
    expect(contentRequests(rig.fake).length).toBeGreaterThan(0);
    // The Hub restarts: a new service over the same database; the old job chain is gone.
    rig.restart();
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'fetched', fetched: 3, remaining: 0 } });
    const content = contentRequests(rig.fake);
    expect(new Set(content).size).toBe(3);
    expect(content).toHaveLength(3);
    // Each of the two resources was fetched once.
    expect(rig.fake.graphRequests().filter((r) => r.path.includes('/resources/'))).toHaveLength(2);
    expect(graphRows(rig, 'import_graph_requests')).toBeGreaterThan(0);
  });

  it('refreshes the access token in the middle of a run and stores the rotated refresh token', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    let seen = 0;
    const refreshes = (): number => rig.fake.requestsTo(LOGIN_HOST).filter((r) => (r.body ?? '').includes('grant_type=refresh_token')).length;
    const baseline = refreshes();
    rig.fake.onRequest = (r) => { if (r.host === GRAPH_HOST) { seen += 1; if (seen === 3) rig.fake.expireAccess(); } };
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'fetched', fetched: 3 } });
    // The 401 asked for a refresh in the middle of the slice; the rotated token is the one stored now.
    expect(refreshes()).toBeGreaterThan(baseline);
    expect(rig.secrets.tokens.get(connection)).toBe(rig.fake.issuedRefreshTokens.at(-1));
    expect(rig.secrets.tokens.get(connection)).not.toBe(FAKE_GRAPH_REFRESH_TOKEN);
  });

  it('pauses with a closed reason when the grant is revoked mid-run, and resumes after the account is linked again', async () => {
    const rig = open({ maxRequestsPerSlice: 2 });
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    await rig.drain(2);
    rig.fake.revokeAll();
    rig.fake.expireAccess();
    await rig.drain();
    const paused = rig.run(id);
    expect(paused).toMatchObject({ state: 'staged', error: null, graph: { phase: 'fetching', paused: 'reauthorize-needed' } });
    expect(paused.graph!.remaining).toBeGreaterThan(0);
    // Nothing is queued while it waits for the owner.
    expect(await rig.drain()).toBe(0);
    // The owner links the same account again and resumes.
    const again = await rig.link('work');
    expect(again).toBe(connection);
    rig.service.fetchGraph(id, { digest: '0'.repeat(64) }, rig.owner);
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'fetched', paused: null, fetched: 3 } });
  });

  it('fails a run closed when its connection is removed', async () => {
    const rig = open({ maxRequestsPerSlice: 2 });
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    await rig.drain(2);
    await rig.connector.remove(connection, { kind: 'owner', id: 'owner-1' });
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'failed', error: 'graph-connection-missing' });
    expect(graphRows(rig, 'import_graph_items')).toBe(0);
    expect(rawRefs(rig)).toBe(0);
  });

  it('cancels at any time: the slice in flight stops, no more requests are made and the raw content is released', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    let seen = 0;
    rig.fake.onRequest = (r) => { if (r.host === GRAPH_HOST) { seen += 1; if (seen === 3) rig.service.cancel(id, rig.owner); } };
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'cancelled' });
    // The request that was in flight finished; the loop did not ask for another.
    expect(seen).toBeLessThanOrEqual(3);
    expect(rawRefs(rig)).toBe(0);
    expect(graphRows(rig, 'import_graph_items')).toBe(0);
    expect(rig.titles()).toEqual([]);
  });

  it('goes on with what was fetched when the owner finishes early, and reports the pages not fetched yet', async () => {
    const rig = open({ maxRequestsPerSlice: 2 });
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    await rig.drain(2);
    const before = rig.run(id).graph!;
    expect(before.remaining).toBeGreaterThan(0);
    rig.service.fetchGraph(id, { digest: '0'.repeat(64), finishNow: true }, rig.owner);
    await rig.drain();
    const done = rig.run(id);
    expect(done).toMatchObject({ state: 'previewed', graph: { phase: 'fetched' } });
    expect(done.staged.items).toBe(before.fetched);
    expect(done.warnings.find((w) => w.code === 'pages-not-fetched')?.count).toBe(before.remaining);
  });
});

describe('OneNote through Graph: the idempotent re-run', () => {
  it('skips pages that did not change and makes a new version of one that did, fetching only that page', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const first = await rig.runToPreview(connection, 'onenote');
    await rig.commitRun(first);
    expect(rig.run(first).commit.created).toBe(3);

    // Nothing changed: the second run fetches nothing.
    const fetchedBefore = contentRequests(rig.fake).length;
    const second = await rig.runToPreview(connection, 'onenote');
    expect(contentRequests(rig.fake)).toHaveLength(fetchedBefore);
    expect(rig.run(second)).toMatchObject({ graph: { unchanged: 3, remaining: 0 }, staged: { items: 0 } });
    await rig.commitRun(second);
    expect(rig.run(second)).toMatchObject({ state: 'committed', commit: { created: 0, versioned: 0 } });

    // The owner edits one page in OneNote: only it is fetched, and it becomes a new version of the same note.
    rig.fake.editNotePage('page-notes', '<html><head><title>Notes</title></head><body><p>Edited in OneNote.</p></body></html>');
    const third = await rig.runToPreview(connection, 'onenote');
    expect(contentRequests(rig.fake).slice(fetchedBefore)).toEqual(['page-notes']);
    expect(rig.run(third)).toMatchObject({ graph: { unchanged: 2, fetched: 1 }, staged: { items: 1 } });
    await rig.commitRun(third);
    expect(rig.run(third).commit).toMatchObject({ created: 0, versioned: 1 });
    expect(rig.textOf(rig.itemByTitle('Notes')!.id)).toContain('Edited in OneNote.');
    expect(rig.titles().filter((t) => t === 'Notes')).toHaveLength(1);
  });

  it('does not make a later run skip a page that a cancelled run had fetched', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const first = await rig.runToPreview(connection, 'onenote');
    rig.service.cancel(first, rig.owner);
    const second = await rig.runToPreview(connection, 'onenote');
    expect(rig.run(second).staged.items).toBe(3);
  });
});

describe('Microsoft Graph sources: who may use them', () => {
  it('offers OneNote as a Graph source only, and Teams as an upload and, with Graph configured, through a connection', async () => {
    const rig = open();
    const sources = rig.service.sources();
    expect(sources.find((s) => s.kind === 'onenote')).toMatchObject({ label: 'OneNote', accepts: ['graph'] });
    expect(sources.find((s) => s.kind === 'teams')).toMatchObject({ label: 'Microsoft Teams', accepts: ['zip', 'file', 'graph'] });
    // OneNote cannot be started from an upload.
    const uploadId = await rig.fx.upload(new Uint8Array([1, 2, 3]), { name: 'x.zip' });
    expect(() => rig.service.stage({ uploadId, sourceKind: 'onenote' }, rig.owner)).toThrow(/not available/);
  });

  it('refuses Teams for a personal account (400) and for a work account linked without Teams (409), and OneNote works for both', async () => {
    const personal = open();
    populateOneNote(personal.fake);
    const connection = await personal.link('personal');
    expect(() => personal.service.createGraph({ connectionId: connection, sourceKind: 'teams' }, personal.owner)).toThrowError(expect.objectContaining({ code: 'teams-not-supported' }));
    const id = await personal.runToPreview(connection, 'onenote');
    expect(personal.run(id).graph).toMatchObject({ account: 'personal', fetched: 3 });

    const noTeams = open();
    const work = await noTeams.link('work', false);
    expect(() => noTeams.service.createGraph({ connectionId: work, sourceKind: 'teams' }, noTeams.owner)).toThrowError(expect.objectContaining({ code: 'teams-consent-needed' }));
    expect(() => noTeams.service.createGraph({ connectionId: 'no-such-connection', sourceKind: 'onenote' }, noTeams.owner)).toThrowError(expect.objectContaining({ code: 'not-found' }));
  });

  it('refuses a fetch with a stale listing digest and a commit before the content is fetched', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'onenote');
    await rig.drain();
    expect(() => rig.service.fetchGraph(id, { digest: '0'.repeat(64) }, rig.owner)).toThrowError(expect.objectContaining({ code: 'stale-plan' }));
    expect(() => rig.service.startCommit(id, rig.service.preview(id).digest, rig.owner)).toThrowError(expect.objectContaining({ code: 'state' }));
  });
});

describe('Teams self-chat through Graph', () => {
  it('reads the self-chat into ONE note, oldest first, with links as bookmarks, and leaves out deleted messages and system events', async () => {
    const rig = open();
    rig.fake.pageSize = 2;
    rig.fake.addChatMessage('first thought', { id: 'm1' });
    rig.fake.addChatMessage('<p>Read <a href="https://example.test/article?utm_source=x">this article</a></p>', { id: 'm2', html: true, attachments: [{ name: 'slides.pdf', url: 'https://files.example.test/slides.pdf' }] });
    rig.fake.addChatMessage('thrown away', { id: 'm3', deleted: true });
    rig.fake.addChatMessage('Alice joined', { id: 'm4', messageType: 'systemEventMessage' });
    rig.fake.addChatMessage('third thought', { id: 'm5' });
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'teams');
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'previewed', graph: { phase: 'listed', listed: { chat: true }, estimate: { requests: null, minutes: null } } });
    rig.service.fetchGraph(id, { digest: rig.service.preview(id).digest }, rig.owner);
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'previewed', staged: { items: 2 }, graph: { phase: 'fetched', fetched: 3 } });
    await rig.commitRun(id);
    expect(rig.run(id).commit).toMatchObject({ created: 2 });
    const note = rig.itemByTitle('Microsoft Teams: notes to self')!;
    const text = rig.textOf(note.id);
    expect(text.indexOf('first thought')).toBeLessThan(text.indexOf('this article'));
    expect(text.indexOf('this article')).toBeLessThan(text.indexOf('third thought'));
    expect(text).not.toContain('thrown away');
    expect(text).not.toContain('Alice joined');
    expect(text).toContain('[slides.pdf](https://files.example.test/slides.pdf)');
    expect((rig.fx.rows('SELECT normalized_url AS url FROM bookmarks') as Array<{ url: string }>).map((r) => r.url)).toEqual(['https://example.test/article']);
    // Read only, and the Teams chat is read at one request a second.
    expect(new Set(rig.fake.graphRequests().map((r) => r.method))).toEqual(new Set(['GET']));
    const chatTimes = rig.fake.graphRequests().filter((r) => r.path.includes(`/chats/${encodeURIComponent(FAKE_CHAT_ID)}/messages`) || r.path.includes(`/chats/${FAKE_CHAT_ID}/messages`)).map((r) => r.at);
    expect(chatTimes.length).toBeGreaterThan(1);
    for (let i = 1; i < chatTimes.length; i += 1) expect(chatTimes[i]! - chatTimes[i - 1]!).toBeGreaterThanOrEqual(1_000);
  });

  it('fails closed when the account has no self-chat', async () => {
    const rig = open();
    rig.fake.chat = 'none';
    const connection = await rig.link('work');
    const id = await rig.createRun(connection, 'teams');
    await rig.drain();
    expect(rig.run(id)).toMatchObject({ state: 'failed', error: 'graph-chat-not-found' });
  });
});

describe('what the audit and the run view never hold', () => {
  it('has no page title, note text, address or token in an audit row or in the run view', async () => {
    const rig = open();
    populateOneNote(rig.fake);
    const connection = await rig.link('work');
    const id = await rig.runToPreview(connection, 'onenote');
    await rig.commitRun(id);
    const everything = JSON.stringify([rig.fx.outbox(), rig.service.list(), rig.service.report(id)]);
    for (const secret of ['Work Notes', 'Edited', 'report.pdf', 'owner@example.test', 'EwB-ACCESS-MARKER', 'M.C500_REFRESH']) expect(everything).not.toContain(secret);
  });
});
