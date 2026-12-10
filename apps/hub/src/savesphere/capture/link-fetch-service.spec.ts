import { afterEach, describe, expect, it } from 'vitest';
import { SAVESPHERE_LINK_FETCH_KEY } from '@dude-devtools/contracts/hub';
import { OWNER_PRINCIPAL } from '../attachments-fixture.js';
import { SaveSphereError } from '../context.js';
import { OWNER } from '../notes-fixture.js';
import { SafeFetchError } from '../../net/safe-fetch/index.js';
import type { BlockReason, SafeFetch, SafeFetchOptions, SafeFetchResult } from '../../net/safe-fetch/index.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { nextKey, openCaptureFixture } from './capture-fixture.js';
import type { CaptureFixture } from './capture-fixture.js';
import { FETCH_METADATA_KIND, FETCH_METADATA_MAX_ATTEMPTS, FETCH_SWEEP_LIMIT, createLinkFetchService } from './link-fetch-service.js';
import type { LinkFetchService } from './link-fetch-service.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('icon-bytes-one')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('preview-image-bytes')]);
const PNG_TWO = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('icon-bytes-two')]);

type Reply = Partial<SafeFetchResult> | SafeFetchError | { blocked: BlockReason; host: string; hop: number };
interface Harness {
  fx: CaptureFixture;
  service: LinkFetchService;
  queued: EnqueueInput[];
  /** The URLs the fake fetcher was asked for, in order. */
  asked: string[];
  routes: Map<string, Reply>;
}

const open: CaptureFixture[] = [];
afterEach(() => { while (open.length > 0) open.pop()!.close(); });

const img = (body: Buffer): { contentType: string; body: Buffer } => ({ contentType: 'image/png', body });
const HTML = (head: string): Buffer => Buffer.from(`<!doctype html><html><head>${head}</head><body>x</body></html>`);

function start(options: { blobs?: boolean; enqueue?: boolean } = {}): Harness {
  const queued: EnqueueInput[] = [];
  const holder: { service?: LinkFetchService } = {};
  const fx = openCaptureFixture({ onBookmarkCreated: (itemId) => holder.service?.onBookmarkCreated(itemId) });
  open.push(fx);
  const asked: string[] = [];
  const routes = new Map<string, Reply>();
  const fetch: SafeFetch = async (url: string, fetchOptions: SafeFetchOptions = {}) => {
    asked.push(url);
    const reply = routes.get(url);
    if (reply === undefined) throw new SafeFetchError('dns');
    if (reply instanceof SafeFetchError) { fetchOptions.onBlocked?.({ reason: reply.reason, host: 'unknown.test', hop: 0 }); throw reply; }
    if ('blocked' in reply) { fetchOptions.onBlocked?.({ reason: reply.blocked, host: reply.host, hop: reply.hop }); throw new SafeFetchError(reply.blocked, reply.hop); }
    if (fetchOptions.accept !== undefined && !fetchOptions.accept(reply.contentType ?? 'text/html')) throw new SafeFetchError('content-type');
    return { status: 200, finalUrl: url, contentType: 'text/html', body: Buffer.alloc(0), redirects: 0, hops: [], ...reply };
  };
  const service = createLinkFetchService(fx.ctx, {
    items: fx.items, capture: fx.capture, fetch,
    ...(options.blobs === false ? {} : { blobs: fx.blobs }),
    ...(options.enqueue === false ? {} : { enqueue: (input: EnqueueInput) => { queued.push(input); return { id: `job-${queued.length}`, created: true }; } }),
  });
  holder.service = service;
  return { fx, service, queued, asked, routes };
}

const caller = { actor: OWNER, principal: OWNER_PRINCIPAL };
const save = (h: Harness, url: string, extra: { title?: string; key?: string } = {}): string =>
  h.fx.capture.capture({ idempotencyKey: extra.key ?? nextKey(), channel: 'quick', url, ...(extra.title === undefined ? {} : { title: extra.title }) }, caller).result.itemId;
const bookmark = (h: Harness, itemId: string) => h.service.getBookmark(itemId);
const run = (h: Harness, itemId: string, attempt = 1, manual = false) => h.service.run(manual ? { itemId, manual: true } : { itemId }, attempt);
const titleOf = (h: Harness, itemId: string): string => h.fx.items.get(itemId)!.title;
const audits = (h: Harness, name: string): Array<Record<string, unknown>> => h.fx.outbox().filter((row) => row.event === `savesphere.${name}`).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);

describe('queueing', () => {
  it('queues the fetch job of a new bookmark, once, keyed by the item', () => {
    const h = start();
    const id = save(h, 'https://example.com/a');
    expect(h.queued).toEqual([{ kind: FETCH_METADATA_KIND, payload: { itemId: id }, idempotencyKey: `${FETCH_METADATA_KIND}:${id}`, priority: 0, maxAttempts: FETCH_METADATA_MAX_ATTEMPTS }]);
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'pending', fetchError: null, fetchedAt: null });
    // a repeat of the same link and a replay of the same key queue nothing
    h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', url: 'https://example.com/a?utm_source=x' }, caller);
    expect(h.queued).toHaveLength(1);
  });

  it('does not queue a note, and leaves a bookmark pending when there is no queue', () => {
    const h = start({ enqueue: false });
    h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', text: 'just a note' }, caller);
    expect(h.queued).toHaveLength(0);
    expect(bookmark(h, save(h, 'https://example.com/b')).fetchState).toBe('pending');
  });

  it('with automatic fetching off, marks a new bookmark skipped (disabled) and queues nothing', () => {
    const h = start();
    h.service.updateSettings({ metadata: false }, OWNER);
    const id = save(h, 'https://example.com/c');
    expect(h.queued).toHaveLength(0);
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'skipped', fetchError: 'disabled' });
  });

  it('a failure to queue never fails the capture', () => {
    const fx = openCaptureFixture({ onBookmarkCreated: () => { throw new Error('queue down'); } });
    open.push(fx);
    const outcome = fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', url: 'https://example.com/d' }, caller);
    expect(outcome.result.outcome).toBe('created');
  });

  it('the sweep queues pending bookmarks (up to a limit) and skips them when fetching is off', () => {
    const h = start({ enqueue: false });
    for (let n = 0; n < 3; n += 1) save(h, `https://example.com/p${n}`);
    const queued: EnqueueInput[] = [];
    const swept = createLinkFetchService(h.fx.ctx, { items: h.fx.items, capture: h.fx.capture, enqueue: (input) => { queued.push(input); return { id: 'j', created: true }; } });
    expect(swept.sweep()).toBe(3);
    expect(queued.map((q) => q.kind)).toEqual([FETCH_METADATA_KIND, FETCH_METADATA_KIND, FETCH_METADATA_KIND]);
    swept.updateSettings({ metadata: false }, OWNER);
    expect(swept.sweep()).toBe(3);
    expect(h.fx.count('bookmarks', "fetch_state = 'skipped'")).toBe(3);
    expect(swept.sweep()).toBe(0);
    expect(FETCH_SWEEP_LIMIT).toBeGreaterThan(0);
    // a sweep with no itemId is the scheduled job's payload
    return expect(swept.run({}, 1)).resolves.toMatchObject({ summary: 'No bookmarks waiting for a fetch.' });
  });
});

describe('the settings', () => {
  it('default on, stored as a switch, audited without the value of anything else', () => {
    const h = start();
    expect(h.service.getSettings()).toEqual({ metadata: true, updatedAt: null });
    const updated = h.service.updateSettings({ metadata: false }, OWNER);
    expect(updated).toEqual({ metadata: false, updatedAt: new Date(h.fx.now()).toISOString() });
    expect(JSON.parse((h.fx.rows<{ value: string }>('SELECT value FROM settings WHERE key = ?', SAVESPHERE_LINK_FETCH_KEY)[0] as { value: string }).value)).toEqual({ metadata: false });
    expect(audits(h, 'settings-changed')).toEqual([{ setting: SAVESPHERE_LINK_FETCH_KEY, metadata: false }]);
  });

  it('refuses anything but a boolean switch', () => {
    const h = start();
    for (const body of [{}, { metadata: 'yes' }, null, 'x']) {
      try { h.service.updateSettings(body, OWNER); throw new Error('expected a refusal'); } catch (error) { expect(error).toBeInstanceOf(SaveSphereError); expect((error as SaveSphereError).code).toBe('invalid'); }
    }
  });
});

describe('the fetch job: a page', () => {
  it('reads the metadata, stores the icon and the preview image as bookmark blobs and replaces the placeholder title', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    expect(titleOf(h, id)).toBe('example.com');
    h.routes.set('https://example.com/post', { finalUrl: 'https://example.com/post/', body: HTML('<title>Fallback</title><meta property="og:title" content="A good post"><meta property="og:description" content="About things"><meta property="og:site_name" content="Example"><meta property="og:image" content="/p.jpg"><link rel="icon" href="/i.png">') });
    h.routes.set('https://example.com/i.png', { contentType: 'image/png', body: PNG });
    h.routes.set('https://example.com/p.jpg', { contentType: 'image/jpeg', body: JPEG });

    const result = await run(h, id);
    expect(result.data).toMatchObject({ state: 'done', icon: true, image: true, title: true });
    const b = bookmark(h, id);
    expect(b).toMatchObject({ fetchState: 'done', fetchError: null, finalUrl: 'https://example.com/post/', siteName: 'Example', description: 'About things', fetchedAt: new Date(h.fx.now()).toISOString() });
    expect(b.iconSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b.imageSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(titleOf(h, id)).toBe('A good post');
    expect(h.fx.rows('SELECT owner_kind, owner_id FROM blob_refs WHERE blob_sha256 IN (?, ?) ORDER BY blob_sha256', b.iconSha256!, b.imageSha256!)).toEqual([
      { owner_kind: 'bookmark', owner_id: id }, { owner_kind: 'bookmark', owner_id: id },
    ]);
    expect(await h.fx.blobs.has(b.iconSha256!)).toBe(true);
    // the HTML was fetched as html with the content-type filter, the images as icon and image
    expect(h.asked).toEqual(['https://example.com/post', 'https://example.com/i.png', 'https://example.com/p.jpg']);
    // no feed row for the bookmark row itself, and a second run of a finished bookmark does nothing
    expect((await run(h, id)).data).toEqual({ state: 'done' });
    expect(h.asked).toHaveLength(3);
  });

  it('never replaces a title the capture came with', async () => {
    const h = start();
    const id = save(h, 'https://example.com/own', { title: 'My own title' });
    h.routes.set('https://example.com/own', { body: HTML('<title>Their title</title>') });
    await run(h, id);
    expect(titleOf(h, id)).toBe('My own title');
    expect(bookmark(h, id).fetchState).toBe('done');
  });

  it('is still done when the page has no head, and when the icon and image cannot be had', async () => {
    const h = start();
    const id = save(h, 'https://example.com/bare');
    h.routes.set('https://example.com/bare', { body: Buffer.from('plain text, not markup') });
    expect((await run(h, id)).data).toMatchObject({ state: 'done', icon: false, image: false, title: false });
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'done', siteName: null, iconSha256: null, imageSha256: null });
    expect(titleOf(h, id)).toBe('example.com');
  });

  it('refuses an icon that is not a raster image (SVG, HTML) whatever its content type says, and keeps the page', async () => {
    const h = start();
    const id = save(h, 'https://example.com/svg');
    h.routes.set('https://example.com/svg', { body: HTML('<title>T</title><link rel="icon" href="/i.svg"><meta property="og:image" content="/p.png">') });
    h.routes.set('https://example.com/i.svg', { contentType: 'image/png', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') });
    h.routes.set('https://example.com/favicon.ico', { contentType: 'text/html', body: Buffer.from('<html>not an icon</html>') });
    h.routes.set('https://example.com/p.png', { contentType: 'image/png', body: PNG });
    await run(h, id);
    const b = bookmark(h, id);
    expect(b.iconSha256).toBeNull();
    expect(b.imageSha256).not.toBeNull();
    expect(h.fx.count('blob_refs', "owner_kind = 'bookmark'")).toBe(1);
  });

  it('tries the next icon candidate when the first fails, up to two', async () => {
    const h = start();
    const id = save(h, 'https://example.com/ic');
    h.routes.set('https://example.com/ic', { body: HTML('<link rel="icon" href="/a.png" sizes="32x32"><link rel="icon" href="/b.png" sizes="64x64"><link rel="icon" href="/c.png" sizes="96x96">') });
    h.routes.set('https://example.com/b.png', img(PNG));
    h.routes.set('https://example.com/c.png', img(PNG_TWO));
    await run(h, id);
    expect(bookmark(h, id).iconSha256).not.toBeNull();
    expect(h.asked.filter((u) => u.endsWith('.png'))).toEqual(['https://example.com/a.png', 'https://example.com/b.png']);
  });

  it('skips the images when there is no blob store, and does not touch the blob refs', async () => {
    const h = start({ blobs: false });
    const id = save(h, 'https://example.com/noblobs');
    h.routes.set('https://example.com/noblobs', { body: HTML('<title>T</title><link rel="icon" href="/i.png">') });
    await run(h, id);
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'done', iconSha256: null });
    expect(h.asked).toEqual(['https://example.com/noblobs']);
  });
});

describe('the fetch job: refusals and failures', () => {
  it('records a guard refusal as blocked with its reason, audits the reason, hop and host name, and does not retry', async () => {
    const h = start();
    const id = save(h, 'https://rebind.example.com/x');
    h.routes.set('https://rebind.example.com/x', { blocked: 'address', host: 'rebind.example.com', hop: 2 });
    const result = await run(h, id);
    expect(result.data).toEqual({ state: 'blocked', code: 'address' });
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'blocked', fetchError: 'address' });
    expect(audits(h, 'fetch-blocked')).toEqual([{ itemId: id, reason: 'address', hop: 2, host: 'rebind.example.com' }]);
    const row = h.fx.rows<{ outcome: string }>("SELECT payload_json FROM audit_outbox WHERE event = 'savesphere.fetch-blocked'")[0]!;
    expect(JSON.stringify(row)).not.toContain('/x');
  });

  it('flags a literal IP host without recording it, and audits every guard reason but not a network failure', async () => {
    const h = start();
    const id = save(h, 'http://10.0.0.5/admin');
    h.routes.set('http://10.0.0.5/admin', { blocked: 'address', host: '10.0.0.5', hop: 0 });
    await run(h, id);
    expect(audits(h, 'fetch-blocked')).toEqual([{ itemId: id, reason: 'address', hop: 0, literal: true }]);
    expect(JSON.stringify(h.fx.outbox())).not.toContain('10.0.0.5');
    const other = save(h, 'https://example.com/net');
    h.routes.set('https://example.com/net', new SafeFetchError('network'));
    await expect(run(h, other)).rejects.toThrow(/retried/);
    expect(audits(h, 'fetch-blocked')).toHaveLength(1);
  });

  it('maps every guard reason to blocked', async () => {
    const h = start();
    for (const reason of ['scheme', 'port', 'userinfo', 'host-name', 'address', 'bad-url', 'bad-redirect', 'too-many-redirects'] as const) {
      const url = `https://example.com/${reason}`;
      const id = save(h, url);
      h.routes.set(url, { blocked: reason, host: 'example.com', hop: 1 });
      expect((await run(h, id)).data).toEqual({ state: 'blocked', code: reason });
    }
  });

  it('retries a transient failure and records it as failed only on the last attempt', async () => {
    const h = start();
    const id = save(h, 'https://example.com/flaky');
    h.routes.set('https://example.com/flaky', new SafeFetchError('timeout'));
    for (let attempt = 1; attempt < FETCH_METADATA_MAX_ATTEMPTS; attempt += 1) {
      await expect(run(h, id, attempt)).rejects.toThrow(/will be retried/);
      expect(bookmark(h, id).fetchState).toBe('pending');
    }
    expect((await run(h, id, FETCH_METADATA_MAX_ATTEMPTS)).data).toEqual({ state: 'failed', code: 'timeout' });
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'failed', fetchError: 'timeout' });
  });

  it('treats 5xx and 429 as transient, other 4xx as failed at once, a non-HTML page as skipped, and too-large and compressed as failed', async () => {
    const h = start();
    const make = (path: string, reply: Reply): string => { const url = `https://example.com/${path}`; h.routes.set(url, reply); return save(h, url); };
    const e503 = make('e503', { status: 503 });
    await expect(run(h, e503)).rejects.toThrow();
    expect((await run(h, e503, FETCH_METADATA_MAX_ATTEMPTS)).data).toEqual({ state: 'failed', code: 'http-5xx' });
    const e429 = make('e429', { status: 429 });
    expect((await run(h, e429, FETCH_METADATA_MAX_ATTEMPTS)).data).toEqual({ state: 'failed', code: 'rate-limited' });
    const e404 = make('e404', { status: 404 });
    expect((await run(h, e404)).data).toEqual({ state: 'failed', code: 'http-4xx' });
    const pdf = make('pdf', { contentType: 'application/pdf', body: Buffer.from('%PDF') });
    expect((await run(h, pdf)).data).toEqual({ state: 'skipped', code: 'not-html' });
    const big = make('big', new SafeFetchError('too-large'));
    expect((await run(h, big)).data).toEqual({ state: 'failed', code: 'too-large' });
    const gz = make('gz', new SafeFetchError('content-encoding'));
    expect((await run(h, gz)).data).toEqual({ state: 'failed', code: 'compressed' });
  });

  it('a failure of the icon fetch itself (blocked) is audited but does not fail the bookmark', async () => {
    const h = start();
    const id = save(h, 'https://example.com/ic2');
    h.routes.set('https://example.com/ic2', { body: HTML('<title>T</title><link rel="icon" href="http://169.254.169.254/i.png">') });
    h.routes.set('http://169.254.169.254/i.png', { blocked: 'address', host: '169.254.169.254', hop: 0 });
    expect((await run(h, id)).data).toMatchObject({ state: 'done', icon: false });
    expect(audits(h, 'fetch-blocked')).toEqual([{ itemId: id, reason: 'address', hop: 0, literal: true }]);
  });

  it('ignores a bookmark that is gone, trashed, already processed or off, and rejects a bad payload', async () => {
    const h = start();
    expect((await h.service.run({ itemId: 'nope' }, 1)).data).toEqual({ state: 'gone' });
    const id = save(h, 'https://example.com/trash');
    h.fx.items.trash(id, OWNER);
    expect((await run(h, id)).data).toEqual({ state: 'gone' });
    expect(h.asked).toHaveLength(0);
    await expect(h.service.run('x', 1)).rejects.toThrow(/object/);
    await expect(h.service.run({ itemId: 5 }, 1)).rejects.toThrow(/itemId/);
    const off = save(h, 'https://example.com/off');
    h.service.updateSettings({ metadata: false }, OWNER);
    expect((await run(h, off)).data).toEqual({ state: 'skipped', code: 'disabled' });
    expect(h.asked).toHaveLength(0);
  });

  it('drops the result when the bookmark was trashed while its page was fetched', async () => {
    const h = start();
    const id = save(h, 'https://example.com/race');
    h.routes.set('https://example.com/race', { body: HTML('<title>T</title><link rel="icon" href="/i.png">') });
    h.routes.set('https://example.com/i.png', img(PNG));
    const fetch = h.routes.get('https://example.com/i.png');
    expect(fetch).toBeDefined();
    const original = h.fx.blobs.put.bind(h.fx.blobs);
    h.fx.blobs.put = async (...args: Parameters<typeof original>) => { h.fx.items.trash(id, OWNER); return original(...args); };
    expect((await run(h, id)).data).toEqual({ state: 'gone' });
    expect(h.fx.count('blob_refs', "owner_kind = 'bookmark'")).toBe(0);
  });
});

describe('short links (PD-185)', () => {
  it('folds a bookmark whose short link resolves to an existing bookmark into it: seen again, back in the inbox, the new item in the trash', async () => {
    const h = start();
    const original = save(h, 'https://example.com/long/article');
    h.fx.advance();
    const shortKey = nextKey();
    const second = save(h, 'https://bit.ly/abc123', { key: shortKey });
    h.routes.set('https://bit.ly/abc123', { finalUrl: 'https://example.com/long/article?utm_source=tw#frag', body: HTML('<title>T</title>') });
    h.fx.items.update(original, { basedOnRevision: h.fx.items.get(original)!.revision, patch: { archived: false } }, OWNER);
    const result = await run(h, second);
    expect(result.data).toEqual({ state: 'done', folded: true });

    expect(h.fx.items.get(second)!.trashedAt).not.toBeNull();
    expect(h.fx.items.get(original)).toMatchObject({ inboxReason: 'duplicate', trashedAt: null });
    expect(h.fx.rows("SELECT kind, channel FROM capture_events WHERE item_id = ? ORDER BY at, kind", original)).toEqual(expect.arrayContaining([{ kind: 'seen-again', channel: 'quick' }]));
    // the retry of the short link's key now answers with the original
    const replay = h.fx.capture.capture({ idempotencyKey: shortKey, channel: 'quick', url: 'https://bit.ly/abc123' }, caller);
    expect(replay.result).toMatchObject({ itemId: original, outcome: 'seen-again', duplicate: true });
    expect(audits(h, 'capture-duplicate')).toEqual([expect.objectContaining({ itemId: original, via: 'final-url' })]);
    // and no icon or page work was done for the folded item
    expect(h.asked).toEqual(['https://bit.ly/abc123']);
  });

  it('re-keys a bookmark on its final URL when nothing matches, so a later capture of the final URL finds it', async () => {
    const h = start();
    const id = save(h, 'https://youtu.be/xyz');
    h.routes.set('https://youtu.be/xyz', { finalUrl: 'https://www.youtube.com/watch?v=xyz&utm_medium=s', body: HTML('<title>Video</title>') });
    h.routes.set('https://www.youtube.com/favicon.ico', img(PNG));
    await run(h, id);
    expect(bookmark(h, id)).toMatchObject({ fetchState: 'done', normalizedUrl: 'https://www.youtube.com/watch?v=xyz' });
    const again = h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', url: 'https://www.youtube.com/watch?v=xyz&si=abc' }, caller);
    expect(again.result).toMatchObject({ itemId: id, outcome: 'seen-again' });
  });

  it('does not fold a bookmark that is not on a short-link host, even when it redirects somewhere that already has one', async () => {
    const h = start();
    const original = save(h, 'https://example.com/landing');
    const other = save(h, 'https://example.com/old-path');
    h.routes.set('https://example.com/old-path', { finalUrl: 'https://example.com/landing', body: HTML('<title>T</title>') });
    await run(h, other);
    expect(h.fx.items.get(other)!.trashedAt).toBeNull();
    expect(h.fx.items.get(original)!.inboxReason).toBe('capture');
  });

  it('does not fold into a trashed original', async () => {
    const h = start();
    const original = save(h, 'https://example.com/gone');
    h.fx.items.trash(original, OWNER);
    const second = save(h, 'https://t.co/q');
    h.routes.set('https://t.co/q', { finalUrl: 'https://example.com/gone', body: HTML('<title>T</title>') });
    await run(h, second);
    expect(h.fx.items.get(second)!.trashedAt).toBeNull();
  });
});

describe('refetch', () => {
  it('goes back to pending, queues a manual job at a higher priority, runs even when automatic fetching is off, and releases a replaced icon', async () => {
    const h = start();
    const id = save(h, 'https://example.com/again');
    h.routes.set('https://example.com/again', { body: HTML('<title>One</title><link rel="icon" href="/i.png">') });
    h.routes.set('https://example.com/i.png', img(PNG));
    await run(h, id);
    const first = bookmark(h, id).iconSha256!;

    h.service.updateSettings({ metadata: false }, OWNER);
    h.queued.length = 0;
    expect(h.service.refetch(id, OWNER)).toMatchObject({ fetchState: 'pending', fetchError: null });
    expect(h.queued).toEqual([{ kind: FETCH_METADATA_KIND, payload: { itemId: id, manual: true }, idempotencyKey: `${FETCH_METADATA_KIND}:${id}`, priority: 1, maxAttempts: FETCH_METADATA_MAX_ATTEMPTS }]);
    expect(audits(h, 'item-updated').at(-1)).toEqual({ itemId: id, refetch: true });

    h.routes.set('https://example.com/i.png', img(PNG_TWO));
    expect((await run(h, id, 1, true)).data).toMatchObject({ state: 'done', icon: true });
    const second = bookmark(h, id).iconSha256!;
    expect(second).not.toBe(first);
    expect(h.fx.count('blob_refs', 'blob_sha256 = ?', first)).toBe(0);
    expect(h.fx.count('blob_refs', "blob_sha256 = ? AND owner_kind = 'bookmark'", second)).toBe(1);
    // a refetch that finds no new icon keeps the old one
    h.service.refetch(id, OWNER);
    h.routes.delete('https://example.com/i.png');
    await run(h, id, 1, true);
    expect(bookmark(h, id).iconSha256).toBe(second);
  });

  it('refuses a missing, trashed or non-bookmark item', () => {
    const h = start();
    const note = h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', text: 'a note' }, caller).result.itemId;
    const gone = save(h, 'https://example.com/trashed');
    h.fx.items.trash(gone, OWNER);
    for (const id of ['missing', note, gone]) {
      try { h.service.refetch(id, OWNER); throw new Error('expected a refusal'); } catch (error) { expect((error as SaveSphereError).code).toBe('not-found'); }
    }
  });
});
