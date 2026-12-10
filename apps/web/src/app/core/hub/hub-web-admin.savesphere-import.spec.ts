import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createHubWebAdmin, type HubWebAdminOptions } from './hub-web-admin.adapter';
import { hubCsrf } from './hub-csrf';
import { dudeImportJob, dudeImportPreview, exportJob, exportPreview, importReport, importRun, runPreview } from '../savesphere/savesphere-import.spec-helper';

/** The import framework and export/import screens of the Hub-web adapter (32-SS3, Milestone 913): routes, owner credential, and step-up before the commit. */
interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }
type Responder = (call: Call) => { status: number; body?: unknown };

function setup(responder: Responder, extra: Partial<HubWebAdminOptions> = {}) {
  hubCsrf.clear();
  hubCsrf.set('csrf-1');
  const calls: Call[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call: Call = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const r = responder(call);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  const admin = createHubWebAdmin({ loadApiClient: () => import('@dude-devtools/api-client'), fetch: fakeFetch, origin: () => 'https://hub.local:47600', ...extra });
  return { admin, calls };
}
const path = (c: Call): string => c.url.split('/api/v1')[1] ?? c.url;
const envelope = (code: string, message: string, reason?: string) => ({ error: { code, message, ...(reason === undefined ? {} : { reason }) } });

describe('Hub web admin adapter: SaveSphere import and export', () => {
  beforeAll(async () => { await import('@dude-devtools/api-client'); }, 30_000);

  it('reads the sources, runs, one run, its preview and its report from the import routes', async () => {
    const { admin, calls } = setup((c) => {
      const p = path(c);
      if (p === '/savesphere/imports/sources') return { status: 200, body: { sources: [{ kind: 'evernote-enex', label: 'Evernote', accepts: ['file'] }] } };
      if (p === '/savesphere/imports') return { status: 200, body: { runs: [importRun()] } };
      if (p === '/savesphere/imports/run_1') return { status: 200, body: importRun() };
      if (p === '/savesphere/imports/run_1/preview') return { status: 200, body: runPreview() };
      if (p === '/savesphere/imports/run_1/report') return { status: 200, body: importReport() };
      return { status: 404, body: envelope('not-found', 'no') };
    });
    await expect(admin.listImportSources!()).resolves.toMatchObject({ sources: [{ kind: 'evernote-enex' }] });
    await expect(admin.listImportRuns!()).resolves.toMatchObject({ runs: [{ id: 'run_1' }] });
    await expect(admin.getImportRun!('run_1')).resolves.toMatchObject({ state: 'previewed' });
    await expect(admin.previewImportRun!('run_1')).resolves.toMatchObject({ digest: 'd'.repeat(64) });
    await expect(admin.getImportReport!('run_1')).resolves.toMatchObject({ runId: 'run_1' });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('stages a run with the upload id and kind, and cancels through POST with the CSRF token', async () => {
    const { admin, calls } = setup((c) => ({ status: 200, body: importRun({ state: path(c).endsWith('/cancel') ? 'cancelled' : 'staged' }) }));
    await admin.stageImportRun!({ uploadId: 'up_1', sourceKind: 'evernote-enex', fileName: 'notes.enex' });
    await admin.cancelImportRun!('run_1');
    expect(calls[0]).toMatchObject({ method: 'POST', body: { uploadId: 'up_1', sourceKind: 'evernote-enex', fileName: 'notes.enex' } });
    expect(path(calls[0]!)).toBe('/savesphere/imports');
    expect(path(calls[1]!)).toBe('/savesphere/imports/run_1/cancel');
    expect(calls[1]!.headers['X-DUDE-CSRF']).toBe('csrf-1');
  });

  it('starts a Microsoft run from a connection id and fetches with the digest, finishNow and the CSRF token, and keeps the Teams refusals as closed codes', async () => {
    const { admin, calls } = setup((c) => {
      if (path(c) === '/savesphere/imports/graph') return c.body && (c.body as { sourceKind: string }).sourceKind === 'teams'
        ? { status: 400, body: envelope('bad-request', 'no', 'teams-not-supported') }
        : { status: 202, body: importRun({ sourceKind: 'onenote', state: 'staged' }) };
      return { status: 202, body: importRun({ state: 'staged' }) };
    });
    await admin.startGraphImportRun!({ connectionId: 'ms1', sourceKind: 'onenote' });
    await admin.fetchImportRun!('run_1', { digest: 'd'.repeat(64), finishNow: true });
    await expect(admin.startGraphImportRun!({ connectionId: 'ms1', sourceKind: 'teams' })).rejects.toMatchObject({ code: 'teams-not-supported' });
    expect(path(calls[0]!)).toBe('/savesphere/imports/graph');
    expect(calls[0]).toMatchObject({ method: 'POST', body: { connectionId: 'ms1', sourceKind: 'onenote' } });
    expect(path(calls[1]!)).toBe('/savesphere/imports/run_1/fetch');
    expect(calls[1]).toMatchObject({ method: 'POST', body: { digest: 'd'.repeat(64), finishNow: true } });
    expect(calls[1]!.headers['X-DUDE-CSRF']).toBe('csrf-1');
  });

  it('commit sends the preview digest, and asks for the owner password once, then retries with the rotated CSRF token', async () => {
    let stepped = false;
    const ask = vi.fn(async (_message?: string) => 'pw' as string | null);
    const { admin, calls } = setup((c) => {
      if (c.url.endsWith('/auth/step-up')) { stepped = true; return { status: 200, body: { ok: true, csrfToken: 'csrf-2', steppedUpUntil: '2099-01-01T00:00:00.000Z' } }; }
      return stepped
        ? { status: 202, body: importRun({ state: 'committing' }) }
        : { status: 403, body: envelope('step-up-required', 'Confirm your password.') };
    }, { requestStepUp: ask });
    await expect(admin.commitImportRun!('run_1', 'd'.repeat(64))).resolves.toMatchObject({ state: 'committing' });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(calls.map(path)).toEqual(['/savesphere/imports/run_1/commit', '/auth/step-up', '/savesphere/imports/run_1/commit']);
    expect(calls[0]!.body).toEqual({ digest: 'd'.repeat(64) });
    expect(calls[2]!.body).toEqual({ digest: 'd'.repeat(64) });
    expect(calls[2]!.headers['X-DUDE-CSRF']).toBe('csrf-2');
  });

  it('a cancelled password prompt fails with step-up-required and commits nothing', async () => {
    const { admin, calls } = setup(() => ({ status: 403, body: envelope('step-up-required', 'Confirm your password.') }), { requestStepUp: async () => null });
    await expect(admin.commitImportRun!('run_1', 'd'.repeat(64))).rejects.toMatchObject({ code: 'step-up-required' });
    expect(calls).toHaveLength(1);
  });

  it('keeps a stale-plan refusal as its own closed code instead of the broad "conflict"', async () => {
    const { admin } = setup(() => ({ status: 409, body: envelope('conflict', 'The plan changed.', 'stale-plan') }));
    await expect(admin.commitImportRun!('run_1', 'x'.repeat(64))).rejects.toMatchObject({ name: 'HubAdminError', code: 'stale-plan' });
  });

  it('reads the DUDE-DevTools export routes and previews and starts an export with the single-use token', async () => {
    const { admin, calls } = setup((c) => {
      const p = path(c);
      if (p === '/savesphere/export/preview') return { status: 200, body: exportPreview() };
      if (p === '/savesphere/export' && c.method === 'POST') return { status: 202, body: exportJob({ status: 'running', finishedAt: null, sha256: null, fileName: null }) };
      if (p === '/savesphere/export/jobs') return { status: 200, body: { jobs: [exportJob()], retainLimit: 5 } };
      if (p === '/savesphere/export/jobs/exp_1' && c.method === 'DELETE') return { status: 200, body: { deleted: true, bytesFreed: 9 } };
      return { status: 404, body: envelope('not-found', 'no') };
    });
    await expect(admin.previewDudeExport!(undefined)).resolves.toMatchObject({ confirmToken: 'ctok' });
    await expect(admin.startDudeExport!({ confirmToken: 'ctok' })).resolves.toMatchObject({ status: 'running' });
    await expect(admin.listDudeExports!()).resolves.toMatchObject({ retainLimit: 5 });
    await expect(admin.deleteDudeExport!('exp_1')).resolves.toMatchObject({ deleted: true });
    expect(calls[1]!.body).toEqual({ confirmToken: 'ctok' });
  });

  it('previews a DUDE-DevTools package by its upload id and starts the import with mode and token', async () => {
    const { admin, calls } = setup((c) => {
      const p = path(c);
      if (p === '/savesphere/import/preview') return { status: 200, body: dudeImportPreview() };
      if (p === '/savesphere/import' && c.method === 'POST') return { status: 202, body: dudeImportJob() };
      return { status: 404, body: envelope('not-found', 'no') };
    });
    await admin.previewDudeImport!('up_1');
    await admin.startDudeImport!({ uploadId: 'up_1', mode: 'into-empty', confirmToken: 'itok' });
    expect(calls[0]!.body).toEqual({ uploadId: 'up_1' });
    expect(calls[1]!.body).toEqual({ uploadId: 'up_1', mode: 'into-empty', confirmToken: 'itok' });
  });
});
