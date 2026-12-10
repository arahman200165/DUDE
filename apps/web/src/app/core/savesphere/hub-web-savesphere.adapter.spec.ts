import { beforeAll, describe, expect, it } from 'vitest';
import { hubCsrf } from '../hub/hub-csrf';
import { createHubWebSaveSphere } from './hub-web-savesphere.adapter';
import { SaveSphereError } from './savesphere.port';
import { item } from './testing/fake-savesphere-port';

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown; credentials: RequestCredentials | undefined }
type Responder = (call: Call) => { status: number; body?: unknown };

function setup(responder: Responder, loadApiClient: () => Promise<typeof import('@dude-devtools/api-client')> = () => import('@dude-devtools/api-client'), requestStepUp?: (message?: string) => Promise<string | null>) {
  hubCsrf.clear();
  const calls: Call[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call: Call = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, credentials: init.credentials };
    calls.push(call);
    const r = responder(call);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { port: createHubWebSaveSphere({ loadApiClient, fetch: fakeFetch, requestStepUp }), calls };
}

const envelope = (code: string, message: string, reason?: string) => ({ error: { code, message, ...(reason ? { reason } : {}) } });

describe('Hub web SaveSphere adapter', () => {
  beforeAll(async () => { await import('@dude-devtools/api-client'); }, 30_000);

  it('reads over the same-origin cookie session without a CSRF header', async () => {
    const { port, calls } = setup(() => ({ status: 200, body: { items: [item('a')], nextCursor: 'c1' } }));
    await expect(port.listItems({ limit: 10, tag: 'x' })).resolves.toMatchObject({ items: [{ id: 'a' }], nextCursor: 'c1' });
    expect(calls[0]).toMatchObject({ method: 'GET', credentials: 'same-origin' });
    expect(calls[0].url).toBe('/api/v1/savesphere/items?limit=10&tag=x');
    expect(calls[0].headers['X-DUDE-CSRF']).toBeUndefined();
    expect(port).toMatchObject({ kind: 'hub-web', available: true });
  });

  it('labels a capture with the source account `work` only while the Work device mode is on (PD-193)', async () => {
    const bodies: unknown[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ itemId: '0198a6b2-0c3d-7e4f-8a9b-0c1d2e3f4a5b', key: 'key-12345678', channel: 'quick', outcome: 'created', duplicate: false }), { status: 201 });
    }) as unknown as typeof fetch;
    let work = true;
    hubCsrf.set('c');
    const port = createHubWebSaveSphere({ loadApiClient: () => import('@dude-devtools/api-client'), fetch: fakeFetch, workDevice: () => work });
    await port.capture({ idempotencyKey: 'key-12345678', channel: 'quick', text: 'a', source: { url: 'https://example.test/' } });
    work = false;
    await port.capture({ idempotencyKey: 'key-87654321', channel: 'quick', text: 'b' });
    expect(bodies[0]).toMatchObject({ source: { url: 'https://example.test/', account: 'work' } });
    expect(bodies[1]).not.toHaveProperty('source');
  });

  it('honors CSRF on every write, using the token the boot learned', async () => {
    const { port, calls } = setup((call) => (call.method === 'PATCH' ? { status: 200, body: { status: 'applied', item: item('a', { revision: 2, title: 'T' }) } } : { status: 200, body: item('a', { revision: 3 }) }));
    hubCsrf.set('csrf-1');
    await port.updateItem('a', { basedOnRevision: 1, patch: { title: 'T' } });
    await port.trashItem('a');
    await port.createItem({ type: 'note' });
    expect(calls.map((c) => [c.method, c.headers['X-DUDE-CSRF']])).toEqual([['PATCH', 'csrf-1'], ['POST', 'csrf-1'], ['POST', 'csrf-1']]);
    expect(calls[0]).toMatchObject({ url: '/api/v1/savesphere/items/a', body: { basedOnRevision: 1, patch: { title: 'T' } } });
  });

  it('returns the committed outcome of a conflict-copied edit instead of failing', async () => {
    const outcome = { status: 'conflict-copied', item: item('a', { revision: 4 }), conflictCopyId: 'copy-1' };
    const { port } = setup(() => ({ status: 409, body: { ...envelope('conflict', 'merged into a copy', 'revision-conflict'), outcome } }));
    hubCsrf.set('c');
    await expect(port.updateItem('a', { basedOnRevision: 1, patch: { tags: ['a'] } })).resolves.toMatchObject({ status: 'conflict-copied', conflictCopyId: 'copy-1' });
  });

  it('maps failures to SaveSphereError kinds', async () => {
    const answers: [number, unknown, string][] = [
      [401, envelope('unauthorized', 'no'), 'unauthorized'],
      [404, envelope('not-found', 'gone', 'not-found'), 'not-found'],
      [503, envelope('hub-transferred', 'moved'), 'transferred'],
      [500, envelope('internal', 'oops'), 'unreachable'],
      [409, envelope('conflict', 'stale', 'stale-revision'), 'conflict'],
    ];
    for (const [status, body, kind] of answers) {
      const { port } = setup(() => ({ status, body }));
      await expect(port.getItem('a')).rejects.toMatchObject({ name: 'SaveSphereError', kind });
    }
    const { port } = setup(() => { throw new TypeError('Failed to fetch'); });
    await expect(port.getItem('a')).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('sends the collection, tag and link writes with CSRF to the Hub routes and maps their refusals (Milestone 872)', async () => {
    const coll = { id: 'c1', kind: 'notebook', name: 'N', parentId: null, sort: 0, revision: 1, createdAt: 'x', updatedAt: 'x', trashedAt: null };
    const tagRow = { id: 't1', name: 'x', createdAt: 'x', itemCount: 1 };
    const linkRow = { id: 'l1', kind: 'related', source: 'manual', fromItemId: 'a', fromBlockId: null, toItemId: 'b', toBlockId: null, targetText: null, label: 'see', createdAt: 'x' };
    const { port, calls } = setup((call) => {
      if (call.url.includes('/tags/') && call.url.endsWith('/merge')) return { status: 200, body: { moved: 3, tag: tagRow } };
      if (call.url.includes('/tags/')) return { status: 200, body: tagRow };
      if (call.url.endsWith('/collections/reorder')) return { status: 200, body: { collections: [coll] } };
      if (call.url.includes('/collections')) return { status: 200, body: coll };
      if (call.url.endsWith('/links') || call.url.includes('/links/')) return call.method === 'DELETE' ? { status: 200, body: { ok: true } } : { status: 200, body: linkRow };
      return { status: 200, body: {} };
    });
    hubCsrf.set('csrf-2');
    await port.createCollection({ name: 'N', parentId: null });
    await port.updateCollection('c1', { parentId: 'c2' });
    await port.reorderCollections({ parentId: null, orderedIds: ['c1'] });
    await port.trashCollection('c1');
    await port.restoreCollection('c1');
    await port.renameTag('t1', 'y');
    await expect(port.mergeTags('t1', 't2')).resolves.toMatchObject({ moved: 3 });
    await port.createLink({ fromItemId: 'a', toItemId: 'b', kind: 'related', label: 'see' });
    await port.updateLinkLabel('l1', null);
    await expect(port.deleteLink('l1')).resolves.toBeUndefined();
    expect(calls.map((c) => [c.method, c.url.replace('/api/v1/savesphere', '')])).toEqual([
      ['POST', '/collections'], ['PATCH', '/collections/c1'], ['POST', '/collections/reorder'], ['POST', '/collections/c1/trash'], ['POST', '/collections/c1/restore'],
      ['PATCH', '/tags/t1'], ['POST', '/tags/t1/merge'], ['POST', '/links'], ['PATCH', '/links/l1'], ['DELETE', '/links/l1'],
    ]);
    expect(calls.every((c) => c.headers['X-DUDE-CSRF'] === 'csrf-2')).toBe(true);
    expect(calls[1]!.body).toEqual({ parentId: 'c2' });
    expect(calls[6]!.body).toEqual({ targetId: 't2' });
    expect(calls[8]!.body).toEqual({ label: null });
  });

  it('reads collections including trashed ones and searches by query without CSRF (Milestone 872)', async () => {
    const { port, calls } = setup((call) => (call.url.includes('/search') ? { status: 200, body: { results: [], nextOffset: null } } : { status: 200, body: { collections: [] } }));
    await port.listCollections({ includeTrashed: true });
    await port.search('road map', { limit: 9 });
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/savesphere/collections?includeTrashed=true', '/api/v1/savesphere/search?q=road+map&limit=9']);
    expect(calls.every((c) => c.headers['X-DUDE-CSRF'] === undefined)).toBe(true);
  });

  it('turns a cycle, a depth refusal and a tag clash into fixed sentences with their reasons (Milestone 872)', async () => {
    const cases: [number, string, string, string][] = [
      [409, 'conflict', 'cycle', 'cannot be moved into itself'],
      [400, 'bad-request', 'depth-exceeded', 'limit of 8 levels'],
      [409, 'conflict', 'tag-exists', 'Merge the two tags'],
    ];
    for (const [status, code, reason, sentence] of cases) {
      const { port } = setup(() => ({ status, body: envelope(code, 'Hub words', reason) }));
      hubCsrf.set('c');
      await expect(port.updateCollection('c1', { parentId: 'c2' })).rejects.toMatchObject({ name: 'SaveSphereError', reason, message: expect.stringContaining(sentence) });
    }
  });

  it('treats a client chunk that will not load as an unreachable Hub and loads it again on the next call', async () => {
    let attempts = 0;
    const { port } = setup(() => ({ status: 200, body: { tags: [] } }), () => {
      attempts++;
      return attempts === 1 ? Promise.reject(new Error('chunk failed')) : import('@dude-devtools/api-client');
    });
    await expect(port.listTags()).rejects.toBeInstanceOf(SaveSphereError);
    await expect(port.listTags()).resolves.toEqual({ tags: [] });
    expect(attempts).toBe(2);
  });

  it('trashes, restores and adds attachments with CSRF to the Hub routes (Milestone 872, chunk B)', async () => {
    const att = { id: 'att1', itemId: 'a', sha256: 'b'.repeat(64), name: 'x.png', mediaType: 'image/png', size: 5, role: 'attachment', trashedAt: null, revision: 1, createdAt: 'x' };
    const { port, calls } = setup(() => ({ status: 200, body: att }));
    hubCsrf.set('csrf-9');
    await port.addAttachment('a', { uploadId: 'u1' });
    await port.trashAttachment('a', 'att1');
    await port.restoreAttachment('a', 'att1');
    expect(calls.map((c) => [c.method, c.url, c.headers['X-DUDE-CSRF']])).toEqual([
      ['POST', '/api/v1/savesphere/items/a/attachments', 'csrf-9'],
      ['POST', '/api/v1/savesphere/items/a/attachments/att1/trash', 'csrf-9'],
      ['POST', '/api/v1/savesphere/items/a/attachments/att1/restore', 'csrf-9'],
    ]);
    expect(calls[0].body).toEqual({ uploadId: 'u1' });
  });

  it('reads the search route with the filters and no CSRF (Milestone 872, chunk B)', async () => {
    const { port, calls } = setup(() => ({ status: 200, body: { results: [], nextOffset: null } }));
    await port.search('budget plan', { limit: 20, archived: false, tag: 'x', offset: 20 });
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toContain('/api/v1/savesphere/search?');
    expect(calls[0].url).toContain('q=budget+plan');
    expect(calls[0].url).toContain('offset=20');
    expect(calls[0].headers['X-DUDE-CSRF']).toBeUndefined();
  });

  it('uploads a file through the resumable flow, reports the session and progress, and completes (Milestone 872, chunk B)', async () => {
    const session = {
      uploadId: 'up-1', state: 'open', size: 5, sha256: null, chunkSize: 1048576, chunkCount: 1, received: [], receivedChunks: 0, receivedBytes: 0, createdAt: 'x', expiresAt: 'x', mime: 'text/plain', name: 'a.txt', blob: null, failure: null,
    };
    const { port, calls } = setup((call) => {
      if (call.url === '/api/v1/uploads') return { status: 200, body: session };
      if (call.url.endsWith('/chunks/0')) return { status: 200, body: { uploadId: 'up-1', index: 0, size: 5, sha256: 'c'.repeat(64), duplicate: false, receivedChunks: 1, receivedBytes: 5, expiresAt: 'x' } };
      return { status: 200, body: { uploadId: 'up-1', state: 'complete', sha256: 'd'.repeat(64), size: 5, blobRef: 'upload:up-1', expiresAt: 'x' } };
    });
    hubCsrf.set('csrf-2');
    const sessions: string[] = [];
    const progress: number[] = [];
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    await expect(port.uploadFile(file, { onSession: (id) => sessions.push(id), onProgress: (p) => progress.push(p.receivedBytes) })).resolves.toEqual({ uploadId: 'up-1', sha256: 'd'.repeat(64), size: 5 });
    expect(sessions).toEqual(['up-1']);
    expect(progress.at(-1)).toBe(5);
    expect(calls.map((c) => [c.method, c.url])).toEqual([['POST', '/api/v1/uploads'], ['PUT', '/api/v1/uploads/up-1/chunks/0'], ['POST', '/api/v1/uploads/up-1/complete']]);
    expect(calls[0].body).toMatchObject({ size: 5, name: 'a.txt', mime: 'text/plain' });
    expect(calls.every((c) => c.headers['X-DUDE-CSRF'] === 'csrf-2')).toBe(true);
    expect(calls[1].headers['x-chunk-sha256']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('maps a full disk during an upload to a refusal, not an unreachable Hub (Milestone 872, chunk B)', async () => {
    const { port } = setup(() => ({ status: 507, body: envelope('storage-full', 'No space') }));
    await expect(port.uploadFile(new File(['hello'], 'a.txt'))).rejects.toMatchObject({ kind: 'rejected', reason: 'storage-full' });
  });

  it('abandons an upload session with a DELETE (Milestone 872, chunk B)', async () => {
    const { port, calls } = setup(() => ({ status: 200, body: { ok: true } }));
    hubCsrf.set('c3');
    await port.abortUpload('up-1');
    expect([calls[0].method, calls[0].url, calls[0].headers['X-DUDE-CSRF']]).toEqual(['DELETE', '/api/v1/uploads/up-1', 'c3']);
  });

  it('reads history, compares and reads the setting over GET without CSRF, and restores and saves the setting with it (Milestone 873)', async () => {
    const settings = { tiers: { keepAllDays: 90, dailyUntilDays: 365 }, defaults: { keepAllDays: 90, dailyUntilDays: 365 }, limits: { keepAllDays: { min: 14, max: 3650 }, dailyUntilDays: { min: 90, max: 3650 }, minDailySpanDays: 30 }, updatedAt: null };
    const compare = { itemId: 'a', from: { id: 'doc.1', source: 'document', kind: 'idle', createdAt: '2026-12-01T10:00:00.000Z', label: null, text: 'x', truncated: false }, to: { id: 'current', source: 'document', kind: 'current', createdAt: null, label: null, text: 'y', truncated: false }, lines: [{ op: 'remove', text: 'x' }, { op: 'add', text: 'y' }], added: 1, removed: 1, approximate: false };
    const { port, calls } = setup((call) => {
      if (call.url.startsWith('/api/v1/savesphere/items/a/history/compare')) return { status: 200, body: compare };
      if (call.url.endsWith('/restore')) return { status: 200, body: { itemId: 'a', restoredVersionId: 'doc.1', preRestoreVersionId: 'doc.pre', changed: true, seq: 9 } };
      if (call.url.startsWith('/api/v1/savesphere/items/a/history')) return { status: 200, body: { itemId: 'a', versions: [{ id: 'doc.1', source: 'document', kind: 'idle', createdAt: '2026-12-01T10:00:00.000Z', label: null, seq: 3, revision: null, bytes: 10 }], nextCursor: 'n1' } };
      return { status: 200, body: settings };
    });
    hubCsrf.set('csrf-h');
    await expect(port.history('a', { limit: 50, cursor: 'c0' })).resolves.toMatchObject({ nextCursor: 'n1', versions: [{ id: 'doc.1' }] });
    await expect(port.compareVersions('a', 'doc.1', 'current')).resolves.toMatchObject({ added: 1, removed: 1 });
    await expect(port.getHistorySettings()).resolves.toMatchObject({ tiers: { keepAllDays: 90 } });
    await expect(port.restoreVersion('a', 'doc.1')).resolves.toMatchObject({ changed: true, preRestoreVersionId: 'doc.pre' });
    await expect(port.setHistorySettings({ keepAllDays: 30, dailyUntilDays: 200 })).resolves.toMatchObject({ limits: { minDailySpanDays: 30 } });
    expect(calls.map((c) => [c.method, c.url, c.headers['X-DUDE-CSRF']])).toEqual([
      ['GET', '/api/v1/savesphere/items/a/history?limit=50&cursor=c0', undefined],
      ['GET', '/api/v1/savesphere/items/a/history/compare?from=doc.1&to=current', undefined],
      ['GET', '/api/v1/savesphere/settings/history', undefined],
      ['POST', '/api/v1/savesphere/items/a/history/doc.1/restore', 'csrf-h'],
      ['PUT', '/api/v1/savesphere/settings/history', 'csrf-h'],
    ]);
    expect(calls[4].body).toEqual({ keepAllDays: 30, dailyUntilDays: 200 });
  });

  it('shows the Hub sentence of a refused setting and maps a missing version to not-found (Milestone 873)', async () => {
    const { port } = setup((call) => (call.method === 'PUT'
      ? { status: 400, body: envelope('invalid-request', 'keepAllDays must be 14 to 3650', 'invalid') }
      : { status: 404, body: envelope('not-found', 'No such version', 'not-found') }));
    hubCsrf.set('c');
    await expect(port.setHistorySettings({ keepAllDays: 1, dailyUntilDays: 1 })).rejects.toMatchObject({ kind: 'rejected', message: 'keepAllDays must be 14 to 3650' });
    await expect(port.restoreVersion('a', 'doc.gone')).rejects.toMatchObject({ kind: 'not-found' });
  });

  describe('trash and purge (Milestone 874)', () => {
    const summary = { trashed: 3, purgeEligible: 2, oldestTrashedAt: '2026-10-20T10:00:00.000Z', retentionDays: 30 };
    const preview = {
      confirmToken: 'tok', expiresAt: '2026-12-06T10:01:00.000Z', consequenceClass: ['database-write', 'filesystem-write'],
      summary: { action: 'savesphere.purge', mode: 'items', items: 1, attachments: 0, docBytes: 10, blobCount: 0, blobBytes: 0, blobs: [], linksDemoted: 0, linksRemoved: 0, eligibleTotal: 0, truncated: false },
    };
    const purged = { purged: 1, attachments: 0, linksDemoted: 0, linksRemoved: 0, blobsDeleted: 0, bytesFreed: 0, blobsDeferred: 0 };

    it('reads the summary without CSRF and posts the preview and the apply with it, sending the selection and the token', async () => {
      const { port, calls } = setup((call) => {
        if (call.url.endsWith('/trash')) return { status: 200, body: summary };
        if (call.url.endsWith('/purge/preview')) return { status: 200, body: preview };
        return { status: 200, body: purged };
      });
      hubCsrf.set('csrf-p');
      await expect(port.trashSummary()).resolves.toMatchObject({ purgeEligible: 2 });
      await expect(port.previewPurge(['a'])).resolves.toMatchObject({ confirmToken: 'tok' });
      await expect(port.previewPurge()).resolves.toMatchObject({ confirmToken: 'tok' });
      await expect(port.purge({ itemIds: ['a'], confirmToken: 'tok' })).resolves.toMatchObject({ purged: 1 });
      await port.purge({ confirmToken: 'tok' });
      expect(calls.map((c) => [c.method, c.url, c.headers['X-DUDE-CSRF'], c.body])).toEqual([
        ['GET', '/api/v1/savesphere/trash', undefined, undefined],
        ['POST', '/api/v1/savesphere/purge/preview', 'csrf-p', { itemIds: ['a'] }],
        ['POST', '/api/v1/savesphere/purge/preview', 'csrf-p', {}],
        ['POST', '/api/v1/savesphere/purge', 'csrf-p', { itemIds: ['a'], confirmToken: 'tok' }],
        ['POST', '/api/v1/savesphere/purge', 'csrf-p', { confirmToken: 'tok' }],
      ]);
    });

    it('asks for the password on step-up-required, confirms it, adopts the new CSRF token and retries once', async () => {
      let stepped = false;
      const asked: (string | undefined)[] = [];
      const { port, calls } = setup((call) => {
        if (call.url.endsWith('/auth/step-up')) {
          const wrong = (call.body as { password: string }).password === 'wrong';
          if (wrong) return { status: 403, body: envelope('forbidden', 'The password is incorrect.') };
          stepped = true;
          return { status: 200, body: { ok: true, csrfToken: 'csrf-new', steppedUpUntil: '2026-12-06T10:05:00.000Z' } };
        }
        return stepped ? { status: 200, body: preview } : { status: 403, body: envelope('step-up-required', 'Confirm your password to continue.') };
      }, undefined, async (message) => { asked.push(message); return asked.length === 1 ? 'wrong' : 'right'; });
      hubCsrf.set('csrf-old');
      await expect(port.previewPurge(['a'])).resolves.toMatchObject({ confirmToken: 'tok' });
      expect(asked).toEqual([undefined, 'The password is incorrect.']);
      expect(calls.filter((c) => c.url.endsWith('/purge/preview')).map((c) => c.headers['X-DUDE-CSRF'])).toEqual(['csrf-old', 'csrf-new']);
      expect(hubCsrf.get()).toBe('csrf-new');
    });

    it('reports a cancelled password prompt as step-up-required and never retries', async () => {
      const { port, calls } = setup(() => ({ status: 403, body: envelope('step-up-required', 'Confirm your password to continue.') }), undefined, async () => null);
      hubCsrf.set('c');
      await expect(port.purge({ confirmToken: 'tok' })).rejects.toMatchObject({ kind: 'rejected', reason: 'step-up-required' });
      expect(calls).toHaveLength(1);
      const none = setup(() => ({ status: 403, body: envelope('step-up-required', 'Confirm your password to continue.') }));
      await expect(none.port.previewPurge()).rejects.toMatchObject({ reason: 'step-up-required' });
    });

    it('words a spent or expired confirmation and a moved trash with fixed sentences on the apply only', async () => {
      hubCsrf.set('c');
      const forbidden = setup(() => ({ status: 403, body: envelope('forbidden', 'Hub words about tokens') }));
      await expect(forbidden.port.purge({ confirmToken: 't' })).rejects.toMatchObject({ kind: 'rejected', reason: 'confirmation-expired' });
      const moved = setup(() => ({ status: 409, body: envelope('conflict', 'Hub words about the trash') }));
      const error = await moved.port.purge({ confirmToken: 't' }).catch((e: unknown) => e as SaveSphereError);
      expect(error).toMatchObject({ kind: 'conflict', reason: 'selection-changed' });
      expect((error as SaveSphereError).message).not.toContain('Hub words');
      await expect(moved.port.previewPurge()).rejects.toMatchObject({ kind: 'conflict' });
      const live = setup(() => ({ status: 400, body: envelope('invalid-request', 'A live item cannot be purged.', 'invalid') }));
      await expect(live.port.previewPurge(['a'])).rejects.toMatchObject({ kind: 'rejected', message: 'A live item cannot be purged.' });
    });
  });
});
