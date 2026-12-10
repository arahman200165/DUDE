import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { SaveSphereArchiveSettings, SaveSphereBookmark } from '@dude-devtools/contracts/hub';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import type { EnqueueInput } from '../queue/job-queue.js';
import { fakeLauncher, writeFakeYtDlp } from '../savesphere/archive/archive-fixture.js';
import { ARCHIVE_KIND } from '../savesphere/archive/archive-service.js';
import { PASSWORD, cookieValueOf } from './auth-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * "Archive original" routes (32-SS3, Milestone 897, PD-191): the owner's per-item request and the archive settings, over the real Hub, `savesphere.db` and capture service, with a FAKE
 * `yt-dlp`. The job is specced in `savesphere/archive/archive-service.spec.ts`; here the credentials, the step-up, the validation, the audit and the contract shapes.
 */
const queued: EnqueueInput[] = [];
const scratch = mkdtempSync(path.join(os.tmpdir(), 'ss3-archive-routes-'));
const script = writeFakeYtDlp(path.join(scratch, 'bin'), 'ok101', { bytes: 2048 });
let hub: UploadHub;
let bare: UploadHub;
beforeAll(async () => {
  const enqueue = (input: EnqueueInput): { id: string; created: boolean } => { queued.push(input); return { id: `job-${queued.length}`, created: true }; };
  hub = await startUploadHub({ saveSphere: true, linkFetch: { enqueue }, archive: { enqueue, launch: fakeLauncher, resolveAll: async () => [{ address: '93.184.216.34', family: 4 }] } });
  bare = await startUploadHub({ saveSphere: true });
});
afterAll(async () => { await hub.close(); await bare.close(); rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

let counter = 0;
const as = (h: UploadHub, method: string, path_: string, body?: unknown): Promise<ApiResult> => h.call(method, path_, { cookie: h.owner.cookie, csrf: h.owner.csrf, ...(body === undefined ? {} : { body }) });
/** The owner session of `hub`; replaced by the fresh one a step-up answers with. */
let session: { cookie: string; csrf: string } | undefined;
const owner = (method: string, path_: string, body?: unknown): Promise<ApiResult> => {
  const who = session ?? hub.owner;
  return hub.call(method, path_, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
};
const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const capture = async (h: UploadHub, url: string): Promise<string> => {
  const res = await as(h, 'POST', '/savesphere/captures', { idempotencyKey: `ar${Date.now().toString(36)}${(counter += 1).toString(36)}${'x'.repeat(10)}`, channel: 'quick', url });
  expect(res.status, res.raw.body).toBe(201);
  return res.json.itemId as string;
};
const hubAudit = (h: UploadHub, event: string): Array<{ actor_kind: string; outcome: string; detail_json: string }> =>
  h.hub.hub.db.prepare('SELECT actor_kind, outcome, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;

/** An audit row's detail without the outbox reference the drain adds. */
const detail = (row: { detail_json: string }): Record<string, unknown> => { const { outboxRef: _ref, ...rest } = JSON.parse(row.detail_json) as Record<string, unknown>; return rest; };

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  enabled: true, ytDlpPath: script, jsRuntimePath: process.execPath, ffmpegPath: null, maxBytes: 64 * 1024 * 1024, timeoutSeconds: 600, ...over,
});

describe('GET and PUT /api/v1/savesphere/settings/archive', () => {
  it('defaults to off with nothing installed, and needs the owner', async () => {
    const res = await owner('GET', '/savesphere/settings/archive');
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereArchiveSettings, res.json)).toBe(true);
    expect(res.json).toMatchObject({ enabled: false, ytDlpPath: null, ytDlpVersion: null, jsRuntimePath: null, ffmpegPath: null, updatedAt: null });
    expect((await hub.call('GET', '/savesphere/settings/archive', { noOrigin: true })).status).toBe(401);
    expect((await hub.call('PUT', '/savesphere/settings/archive', { noOrigin: true, body: body() })).status).toBe(401);
  });

  it('needs a recent step-up for the PUT (a lapsed session is refused and nothing changes), then saves and audits flags and numbers only', async () => {
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await owner('PUT', '/savesphere/settings/archive', body());
    expect([lapsed.status, lapsed.json.error.code]).toEqual([403, 'step-up-required']);
    expect((await owner('GET', '/savesphere/settings/archive')).json.ytDlpPath).toBeNull();
    // reading never needs it
    expect((await owner('GET', '/savesphere/settings/archive')).status).toBe(200);
    const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
    expect(stepped.status, stepped.raw.body).toBe(200);
    session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
    const res = await owner('PUT', '/savesphere/settings/archive', body());
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereArchiveSettings, res.json)).toBe(true);
    expect(res.json).toMatchObject({ enabled: true, ytDlpPath: script, ytDlpVersion: '2026.01.01', jsRuntimePath: process.execPath, ffmpegPath: null, maxBytes: 64 * 1024 * 1024, timeoutSeconds: 600 });
    expect((await owner('GET', '/savesphere/settings/archive')).json).toEqual(res.json);
    const rows = hubAudit(hub, 'savesphere.settings-changed').filter((row) => row.detail_json.includes('capture.archive'));
    expect(rows).toHaveLength(1);
    expect(detail(rows[0]!)).toEqual({ setting: 'capture.archive', enabled: true, ytDlp: true, jsRuntime: true, ffmpeg: false, maxBytes: 64 * 1024 * 1024, timeoutSeconds: 600, version: '2026.01.01' });
    expect(rows[0]!.detail_json).not.toContain(path.basename(script));
  });

  it('refuses a malformed body (400), a path that is not an existing absolute file (400 invalid) and a file that does not answer a version (400 invalid)', async () => {
    for (const bad of [{}, body({ extra: 1 }), body({ enabled: 'yes' }), body({ maxBytes: 1 }), body({ maxBytes: 99 * 1024 ** 3 }), body({ timeoutSeconds: 5 }), body({ ytDlpPath: '' }), body({ ytDlpPath: 'x'.repeat(1025) })]) {
      expect((await owner('PUT', '/savesphere/settings/archive', bad)).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    }
    for (const bad of [body({ ytDlpPath: 'yt-dlp' }), body({ ytDlpPath: path.join(scratch, 'missing.exe') }), body({ ytDlpPath: scratch }), body({ jsRuntimePath: script }), body({ ffmpegPath: script })]) {
      const res = await owner('PUT', '/savesphere/settings/archive', bad);
      expect([res.status, reasonOf(res)]).toEqual([400, 'invalid']);
    }
    const wrong = writeFakeYtDlp(path.join(scratch, 'wrong'), 'ok', { version: 'banana' });
    const res = await owner('PUT', '/savesphere/settings/archive', body({ ytDlpPath: wrong }));
    expect([res.status, reasonOf(res)]).toEqual([400, 'invalid']);
    expect((await owner('GET', '/savesphere/settings/archive')).json.ytDlpPath).toBe(script);
  });
});

describe('POST /api/v1/savesphere/bookmarks/:id/archive', () => {
  it('queues the job and answers the bookmark as pending', async () => {
    expect((await owner('PUT', '/savesphere/settings/archive', body())).status).toBe(200);
    const id = await capture(hub, 'https://vimeo.com/route-one');
    queued.length = 0;
    const res = await owner('POST', `/savesphere/bookmarks/${id}/archive`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereBookmark, res.json)).toBe(true);
    expect(res.json).toMatchObject({ itemId: id, archiveState: 'pending', archiveError: null });
    expect(res.raw.headers['cache-control']).toBe('no-store');
    expect(queued.filter((job) => job.kind === ARCHIVE_KIND)).toEqual([{ kind: ARCHIVE_KIND, payload: { itemId: id }, idempotencyKey: `${ARCHIVE_KIND}:${id}`, priority: 1, maxAttempts: 2 }]);
  });

  it('runs end to end through the service: the original is attached, the state is done, and asking again changes nothing', async () => {
    const id = await capture(hub, 'https://vimeo.com/route-two');
    expect((await owner('POST', `/savesphere/bookmarks/${id}/archive`)).json.archiveState).toBe('pending');
    const result = await hub.ss!.archive!.run({ itemId: id }, 1);
    expect(result.data).toMatchObject({ state: 'done', size: 2048 });
    const again = await owner('POST', `/savesphere/bookmarks/${id}/archive`);
    expect(again.json).toMatchObject({ itemId: id, archiveState: 'done', archiveError: null });
    const listed = await owner('GET', `/savesphere/items/${id}/attachments`);
    expect(listed.status, listed.raw.body).toBe(200);
    expect(listed.json.attachments ?? listed.json).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'original', size: 2048 })]));
    const completed = hubAudit(hub, 'savesphere.archive-completed');
    expect(completed.map(detail)).toContainEqual({ itemId: id, size: 2048 });
    expect(JSON.stringify(completed)).not.toContain('vimeo');
  });

  it('records a refusal at once (200 with `refused`) and audits the closed reason', async () => {
    const id = await capture(hub, 'https://example.com/not-a-video');
    const res = await owner('POST', `/savesphere/bookmarks/${id}/archive`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ itemId: id, archiveState: 'refused', archiveError: 'host-not-allowed' });
    const rows = hubAudit(hub, 'savesphere.archive-refused');
    expect(detail(rows.at(-1)!)).toEqual({ itemId: id, reason: 'host-not-allowed' });
    expect(rows.at(-1)).toMatchObject({ actor_kind: 'owner', outcome: 'denied' });
    expect(rows.at(-1)!.detail_json).not.toContain('example.com');
  });

  it('answers 404 for an unknown, trashed or non-bookmark item', async () => {
    const note = await as(hub, 'POST', '/savesphere/captures', { idempotencyKey: `an${Date.now().toString(36)}${'x'.repeat(12)}`, channel: 'quick', text: 'a note' });
    const trashed = await capture(hub, 'https://vimeo.com/route-trashed');
    expect((await owner('POST', `/savesphere/items/${trashed}/trash`)).status).toBe(200);
    for (const id of ['nope', note.json.itemId as string, trashed]) {
      const res = await owner('POST', `/savesphere/bookmarks/${id}/archive`);
      expect([res.status, reasonOf(res)], id).toEqual([404, 'not-found']);
    }
  });

  it('needs the owner: no credential is 401', async () => {
    const id = await capture(hub, 'https://vimeo.com/route-anon');
    expect((await hub.call('POST', `/savesphere/bookmarks/${id}/archive`, { noOrigin: true })).status).toBe(401);
  });

  it('never starts from a capture or a refetch (no incidental triggering), and the toggle is the only way in', async () => {
    queued.length = 0;
    const id = await capture(hub, 'https://vimeo.com/route-incidental');
    expect((await owner('POST', `/savesphere/bookmarks/${id}/refetch`)).status).toBe(200);
    expect(queued.map((job) => job.kind).sort()).toEqual(['capture.fetch-metadata', 'capture.fetch-metadata']);
    expect(hub.rows("SELECT archive_state FROM bookmarks WHERE item_id = ?", id)).toEqual([{ archive_state: 'none' }]);
  });
});

describe('when archiving is not set up', () => {
  it('answers 409 unavailable on all three routes', async () => {
    const id = await capture(bare, 'https://vimeo.com/bare');
    for (const [method, route, payload] of [['GET', '/savesphere/settings/archive', undefined], ['PUT', '/savesphere/settings/archive', body()], ['POST', `/savesphere/bookmarks/${id}/archive`, undefined]] as const) {
      const res = await as(bare, method, route, payload);
      expect([method, res.status, reasonOf(res)], method).toEqual([method, 409, 'unavailable']);
    }
  });
});
